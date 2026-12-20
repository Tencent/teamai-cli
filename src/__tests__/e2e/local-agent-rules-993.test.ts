import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Real-CLI coverage for #993: the local agent of an HTTP-mode team removes the
// rule copy it installed, whose resource cache has no history and whose pull
// keeps no record, and keeps a member's file at that path.

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..', '..', '..');
const CLI = path.join(ROOT, 'dist', 'index.js');

function runCLI(args: string[], env: Record<string, string>, cwd: string, stdin = '', onOutput?: (output: string) => void): Promise<{ code: number | null; output: string }> {
  return new Promise((resolve) => {
    const child = spawn('node', [CLI, ...args], {
      env: { ...process.env, FORCE_COLOR: '0', ...env },
      stdio: ['pipe', 'pipe', 'pipe'],
      cwd,
    });
    let output = '';
    const append = (data: Buffer) => { output += data.toString(); onOutput?.(output); };
    child.stdout.on('data', append);
    child.stderr.on('data', append);
    child.stdin.end(stdin);
    child.on('close', (code) => resolve({ code, output }));
  });
}

/** Bindings enrolling `dir`, as `teamai bind-project` there does: the local agent stays silent in a workspace without one. */
const enrolled = (dir: string) => ({ [dir]: { projectId: 0, projectName: '__pending__', boundAt: '2026-01-01T00:00:00.000Z' } });

function fixtureCertificate(sandbox: string) {
  const cert = path.join(sandbox, 'cert.pem');
  const key = path.join(sandbox, 'key.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=127.0.0.1',
    '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', key, '-out', cert], { stdio: 'ignore' });

  return { cert, tls: { cert: fs.readFileSync(cert), key: fs.readFileSync(key) } };
}

describe('local-agent rules (#993)', () => {
  const sandboxes: string[] = [];
  beforeAll(() => {
    if (!fs.existsSync(CLI)) execFileSync('npm', ['run', 'build'], { cwd: ROOT, stdio: 'pipe' });
  });
  afterEach(() => {
    for (const sandbox of sandboxes.splice(0)) fs.rmSync(sandbox, { recursive: true, force: true });
  });

  it.skipIf(process.platform === 'win32')('reconciles scoped ClawPro A2A through a real CLI sync', async () => {
    const sandbox = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'teamai-a2a-')));
    sandboxes.push(sandbox);
    const home = path.join(sandbox, 'home');
    const agentDir = path.join(home, '.teamai', 'local-agent');
    const { cert, tls } = fixtureCertificate(sandbox);
    fs.mkdirSync(agentDir, { recursive: true });
    const token = 'sk-a2a-fixture-openclaw';
    const tokenHash = createHash('sha256').update(token).digest('hex');
    const instanceId = 'local-openclaw-ddeeff';
    const marker = path.join(sandbox, 'a2a-lifecycle.log');
    const pluginState = path.join(agentDir, 'plugins.json');
    const reports: string[] = [];
    const scopedRequests: Array<{ instanceId: string | null; token: string | undefined }> = [];
    let revision = 'initial';
    let fail = false;
    let desired = true;
    const cliEnv = { HOME: home, NODE_EXTRA_CA_CERTS: cert, TEAMAI_LOCAL_AGENT_ID: '0011223344DDEEFF' };
    const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
    const command = (action: string) => {
      const script = `
        const token = process.env.TEAMAI_CLAWPRO_A2A_DEVICE_TOKEN;
        if (require('node:crypto').createHash('sha256').update(token || '').digest('hex') !== ${JSON.stringify(tokenHash)}) {
          console.error(token);
          process.exit(1);
        }
        require('node:fs').appendFileSync(${JSON.stringify(marker)}, ${JSON.stringify(action + '\n')});
      `;

      return `node --eval ${quote(script)}`;
    };
    const server = createHttpsServer(tls, (req, res) => {
      const url = new URL(req.url ?? '/', 'https://127.0.0.1');
      res.setHeader('content-type', 'application/json');

      switch (url.pathname) {
        case '/api/local-agent/report':
          reports.push(req.headers.authorization ?? '');
          res.end(JSON.stringify({ instance_id: instanceId }));
          break;
        case '/api/local-agent/sync':
          res.end(JSON.stringify({ ok: true, plugin_config_revision: revision, cmds: [] }));
          break;
        case '/api/local-agent/get-config':
          if (url.searchParams.get('config_type') !== 'a2a') {
            res.end('{}');
            break;
          }
          scopedRequests.push({ instanceId: url.searchParams.get('instance_id'), token: req.headers.authorization });

          if (fail) res.statusCode = 503;
          res.end(JSON.stringify(fail ? { error: token } : desired ? { 'a2a-12': {
            version: '1', install_cmd: command('install'), run_cmd: command('run'), uninstall_cmd: command('uninstall'),
          } } : {}));
          break;
        default:
          res.end('{}');
      }
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const endpoint = `https://127.0.0.1:${(server.address() as { port: number }).port}`;
    const scope = createHash('sha256').update(endpoint + '\0' + instanceId).digest('hex');
    const pullState = path.join(agentDir, `plugin-pull-a2a-${scope}.json`);
    const runHook = async () => {
      const result = await runCLI(['hook-dispatch', 'session-start', '--tool', 'openclaw'], cliEnv, home, JSON.stringify({
        cwd: home, hook_event_name: 'SessionStart', session_id: 'a2a-fixture',
      }));
      expect(result.code, result.output).toBe(0);
      await expect.poll(() => {
        if (!fs.existsSync(pullState)) return undefined;

        return JSON.parse(fs.readFileSync(pullState, 'utf8')).observedRevision;
      }, { timeout: 6000 }).toBe(revision);
    };

    try {
      fs.writeFileSync(path.join(agentDir, 'config.json'), JSON.stringify({
        endpoint, token: 'sk-unused-shared-fixture', agentTokens: { openclaw: token, hermes: 'sk-other-tool' }, workspaceBindings: {},
      }));
      fs.writeFileSync(path.join(agentDir, 'plugin-pull.json'), JSON.stringify({ lastPullAt: Date.now() }));
      fs.writeFileSync(pluginState, JSON.stringify({ cls: { slug: 'cls', ready: true, uninstallCmd: 'exit 9' } }));

      await runHook();
      expect(fs.readFileSync(marker, 'utf8')).toBe('install\nrun\n');
      // A foreground session-start hands its inventory report to a detached process
      // that reports once the hook released the lock, so it arrives after the hook.
      await expect.poll(() => reports, { timeout: 6000 }).toContain(`Bearer ${token}`);
      expect(scopedRequests).toEqual([{ instanceId, token: `Bearer ${token}` }]);

      fail = true;
      revision = 'failed-pull';
      await runHook();
      expect(fs.readFileSync(marker, 'utf8')).toBe('install\nrun\n');
      expect(fs.readFileSync(pluginState, 'utf8')).toContain('clawpro-a2a-');
      expect(fs.readFileSync(path.join(home, '.teamai', 'debug.log'), 'utf8')).not.toContain(token);

      fail = false;
      revision = 'restart';
      await runHook();
      expect(fs.readFileSync(marker, 'utf8')).toBe('install\nrun\nrun\n');

      desired = false;
      revision = 'removed';
      await runHook();
      expect(fs.readFileSync(marker, 'utf8')).toBe('install\nrun\nrun\nuninstall\n');
      expect(JSON.parse(fs.readFileSync(pluginState, 'utf8'))).toEqual({ cls: { slug: 'cls', ready: true, uninstallCmd: 'exit 9' } });
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  }, 40_000);

  it.skipIf(process.platform === 'win32').each([
    { change: 'recorded', name: 'retries removal with recorded runtime and the original credential' },
    { change: 'legacy', name: 'retries removal with legacy runtime and the original credential' },
    { change: 'backend', name: 'retries cleanup when Hermes switches to a non-local terminal' },
    { change: 'workspace', name: 'uninstalls in the old workspace before installing in a new one at the same revision' },
    { change: 'endpoint', name: 'rejects a failed endpoint replacement and retries teardown with the original source' },
    { change: 'primary', name: 'keeps HTTP init config and key on failed endpoint replacement' },
  ])('Hermes A2A $name', async ({ change }) => {
    const sandbox = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'teamai-a2a-remove-')));
    sandboxes.push(sandbox);
    const home = path.join(sandbox, 'home');
    const agentDir = path.join(home, '.teamai', 'local-agent');
    const profile = path.join(sandbox, 'hermes-profile');
    const workspace = path.join(sandbox, 'hermes-workspace');
    const token = 'sk-a2a-fixture-hermes';
    const tokenHash = createHash('sha256').update(token).digest('hex');
    const instanceId = 'local-hermes-ddeeff';
    const configPath = path.join(agentDir, 'config.json');
    const ownerPath = path.join(agentDir, 'hermes-a2a-owner.json');
    const pluginState = path.join(agentDir, 'plugins.json');
    const marker = path.join(sandbox, 'uninstall-attempts');
    const lifecycle = path.join(sandbox, 'lifecycle');
    const diagnostics = path.join(sandbox, 'uninstall-context.json');
    const allowTeardown = path.join(sandbox, 'allow-teardown');
    const preload = path.join(sandbox, 'linux.cjs');
    const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";

    for (const dir of [agentDir, profile, workspace]) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(profile, 'config.yaml'), `terminal:\n  backend: local\n  cwd: ${JSON.stringify(workspace)}\n`);
    fs.writeFileSync(preload, "require('node:os').platform = () => 'linux'; require('node:module').syncBuiltinESMExports();\n");
    const install = `require('node:fs').appendFileSync(${JSON.stringify(lifecycle)}, 'install ' + process.env.TERMINAL_CWD + '\\n');`;
    const uninstall = `
      const fs = require('node:fs');
      const token = process.env.TEAMAI_CLAWPRO_A2A_DEVICE_TOKEN;
      const context = {
        token: require('node:crypto').createHash('sha256').update(token || '').digest('hex') === ${JSON.stringify(tokenHash)},
        profile: process.env.HERMES_HOME === ${JSON.stringify(profile)},
        backend: process.env.TERMINAL_ENV === 'local',
        workspace: process.env.TERMINAL_CWD === ${JSON.stringify(workspace)},
      };
      fs.writeFileSync(${JSON.stringify(diagnostics)}, JSON.stringify(context));
      if (!Object.values(context).every(Boolean)) process.exit(7);
      fs.appendFileSync(${JSON.stringify(marker)}, 'attempt\\n');
      if (!fs.existsSync(${JSON.stringify(allowTeardown)})) process.exit(8);
      fs.appendFileSync(${JSON.stringify(lifecycle)}, 'uninstall ' + process.env.TERMINAL_CWD + '\\n');
    `;
    const server = createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      res.setHeader('content-type', 'application/json');

      if (req.headers.authorization !== `Bearer ${token}`) {
        res.statusCode = 401;
        res.end('{}');
      } else if (url.pathname.endsWith('/report')) {
        res.end(JSON.stringify({ instance_id: instanceId }));
      } else if (url.pathname.endsWith('/sync')) {
        res.end(JSON.stringify({ ok: true, plugin_config_revision: 'installed' }));
      } else if (url.pathname.endsWith('/get-config') && url.searchParams.get('instance_id') === instanceId) {
        res.end(JSON.stringify({ 'a2a-12': {
          version: '1', install_cmd: `${quote(process.execPath)} --eval ${quote(install)}`, run_cmd: 'true',
          uninstall_cmd: `${quote(process.execPath)} --eval ${quote(uninstall)}`,
        } }));
      } else {
        res.statusCode = 404;
        res.end('{}');
      }
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const endpoint = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const scope = createHash('sha256').update(endpoint + '\0' + instanceId).digest('hex');
    const slug = `clawpro-a2a-${scope}`;
    const pullState = path.join(agentDir, `plugin-pull-a2a-${scope}.json`);
    const cliEnv = { HOME: home, HERMES_HOME: profile, NODE_OPTIONS: `--require=${preload}`, TEAMAI_LOCAL_AGENT_ID: '0011223344ddeeff' };
    const control = ['source', 'a2a-control', '--agent', 'hermes', '--report'];
    const init = (url: string, key: string) => ['init', '--http', url, '--scope', 'user', '--force', '--agent', 'hermes', '--token', key];

    try {
      if (change === 'primary') {
        const initialized = await runCLI(init(endpoint, token), cliEnv, home);
        expect(initialized.code, initialized.output).toBe(0);
      } else {
        fs.writeFileSync(configPath, JSON.stringify({
          endpoint, agentTokens: { hermes: token, openclaw: 'sk-a2a-other-tool' }, workspaceBindings: {},
        }));
        fs.writeFileSync(ownerPath, JSON.stringify({ endpoint, profile }));
      }

      const installed = await runCLI(control, cliEnv, home);
      expect(installed.code, installed.output).toBe(0);
      await expect.poll(() => fs.existsSync(pullState), { timeout: 6000 }).toBe(true);
      const installedState = fs.readFileSync(pluginState, 'utf8');
      const plugins = JSON.parse(installedState);
      expect(plugins[slug]?.ready).toBe(true);
      expect(installedState).not.toContain(token);

      if (change === 'backend') {
        const remoteEnv = { ...cliEnv, TERMINAL_ENV: 'docker', TERMINAL_CWD: home };
        const stopped = await runCLI(control, remoteEnv, home);

        expect(stopped.code, stopped.output).toBe(1);
        expect(fs.readFileSync(marker, 'utf8')).toBe('attempt\n');
        expect(JSON.parse(fs.readFileSync(pluginState, 'utf8'))).toHaveProperty(slug);

        fs.writeFileSync(allowTeardown, '');
        const retried = await runCLI(control.slice(0, -1), remoteEnv, home);

        expect(retried.code, retried.output).toBe(0);
        expect(fs.readFileSync(marker, 'utf8')).toBe('attempt\nattempt\n');
        expect(fs.readFileSync(lifecycle, 'utf8')).toBe(`install ${workspace}\nuninstall ${workspace}\n`);
        expect(JSON.parse(fs.readFileSync(pluginState, 'utf8'))).not.toHaveProperty(slug);
        expect(fs.existsSync(pullState)).toBe(false);

        const resumed = await runCLI(control, cliEnv, home);

        expect(resumed.code, resumed.output).toBe(0);
        await expect.poll(() => fs.readFileSync(lifecycle, 'utf8'), { timeout: 6000 })
          .toBe(`install ${workspace}\nuninstall ${workspace}\ninstall ${workspace}\n`);

        return;
      }

      if (change === 'workspace') {
        const nextWorkspace = path.join(sandbox, 'next-workspace');
        fs.mkdirSync(nextWorkspace);
        fs.writeFileSync(allowTeardown, '');
        fs.writeFileSync(path.join(profile, 'config.yaml'), `terminal:\n  backend: local\n  cwd: ${JSON.stringify(nextWorkspace)}\n`);
        const moved = await runCLI(control, cliEnv, home);

        expect(moved.code, moved.output).toBe(0);
        await expect.poll(() => fs.readFileSync(lifecycle, 'utf8'), { timeout: 6000 })
          .toBe(`install ${workspace}\nuninstall ${workspace}\ninstall ${nextWorkspace}\n`);
        await expect.poll(() => JSON.parse(fs.readFileSync(pluginState, 'utf8'))[slug], { timeout: 6000 })
          .toMatchObject({ ready: true, a2a: { instanceId, hermesRuntime: { profile, workspace: nextWorkspace } } });

        return;
      }

      if (change === 'endpoint' || change === 'primary') {
        const nextEndpoint = `${endpoint}/replacement`;
        const nextToken = 'sk-a2a-fixture-replacement';
        const replace = change === 'primary' ? init(nextEndpoint, nextToken)
          : ['source', 'add-http', nextEndpoint, '--agent', 'hermes', '--token', nextToken, '--force'];
        const originalConfig = fs.readFileSync(configPath, 'utf8');
        const mainConfigPath = path.join(home, '.teamai', 'config.yaml');
        const apiKeyPath = path.join(home, '.teamai', 'apikey');
        const originalMainConfig = change === 'primary' ? fs.readFileSync(mainConfigPath, 'utf8') : undefined;
        const blocked = await runCLI(replace, cliEnv, home);

        expect(blocked.code, blocked.output).toBe(1);
        expect(blocked.output).not.toContain(token);
        expect(blocked.output).not.toContain(nextToken);
        expect(fs.readFileSync(configPath, 'utf8')).toBe(originalConfig);
        expect(JSON.parse(fs.readFileSync(ownerPath, 'utf8'))).toEqual({ endpoint, profile });
        expect(JSON.parse(fs.readFileSync(diagnostics, 'utf8'))).toEqual({ token: true, profile: true, backend: true, workspace: true });
        expect(JSON.parse(fs.readFileSync(pluginState, 'utf8'))).toHaveProperty(slug);

        if (change === 'primary') {
          expect(fs.readFileSync(mainConfigPath, 'utf8')).toBe(originalMainConfig);
          expect(fs.readFileSync(apiKeyPath, 'utf8').trim()).toBe(token);
        }

        fs.writeFileSync(allowTeardown, '');
        const retried = await runCLI(replace, cliEnv, home);

        expect(retried.code, retried.output).toBe(0);
        expect(fs.readFileSync(marker, 'utf8')).toBe('attempt\nattempt\n');
        expect(JSON.parse(fs.readFileSync(configPath, 'utf8'))).toMatchObject({ endpoint: nextEndpoint, agentTokens: { hermes: nextToken } });
        expect(JSON.parse(fs.readFileSync(ownerPath, 'utf8'))).toEqual({ endpoint: nextEndpoint, profile });
        expect(fs.existsSync(pluginState) && JSON.parse(fs.readFileSync(pluginState, 'utf8'))[slug]).toBeFalsy();

        if (change === 'primary') {
          expect(fs.readFileSync(mainConfigPath, 'utf8')).toContain(nextEndpoint);
          expect(fs.readFileSync(apiKeyPath, 'utf8').trim()).toBe(nextToken);
        }

        return;
      }

      if (change === 'legacy') {
        delete plugins[slug].a2a;
        fs.writeFileSync(pluginState, JSON.stringify(plugins));
      }

      const removeEnv = { ...cliEnv, HERMES_HOME: path.join(sandbox, 'another-profile'), TERMINAL_ENV: 'docker', TERMINAL_CWD: home };
      const removed = await runCLI(['source', 'remove-http'], removeEnv, home);
      expect(removed.code, removed.output).toBe(1);
      expect(removed.output).toContain('HTTP source disabled, but removal is incomplete');
      expect(removed.output).not.toContain(token);
      expect(fs.existsSync(diagnostics), removed.output).toBe(true);
      expect(JSON.parse(fs.readFileSync(diagnostics, 'utf8'))).toEqual({ token: true, profile: true, backend: true, workspace: true });
      expect(fs.readFileSync(marker, 'utf8')).toBe('attempt\n');
      expect(JSON.parse(fs.readFileSync(configPath, 'utf8'))).toMatchObject({ disabled: true });
      expect(JSON.parse(fs.readFileSync(pluginState, 'utf8'))).toHaveProperty(slug);

      fs.writeFileSync(allowTeardown, '');
      const retried = await runCLI(['source', 'remove-http'], removeEnv, home);
      expect(retried.code, retried.output).toBe(0);
      expect(fs.readFileSync(marker, 'utf8')).toBe('attempt\nattempt\n');
      expect(fs.existsSync(pluginState)).toBe(false);
      expect(JSON.parse(fs.readFileSync(configPath, 'utf8'))).toEqual({ disabled: true });
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  }, 25_000);

  it.skipIf(process.platform === 'win32').each(['http', 'https'])('binds and installs A2A over %s through the Gateway worker CLI without a session', async (scheme) => {
    const sandbox = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'teamai-a2a-control-')));
    sandboxes.push(sandbox);
    const home = path.join(sandbox, 'home');
    const agentDir = path.join(home, '.teamai', 'local-agent');
    const checkout = path.join(sandbox, 'checkout');
    const workspace = path.join(checkout, 'runtime');
    const bin = path.join(sandbox, 'bin');
    const preload = path.join(sandbox, 'platform.cjs');
    const marker = path.join(sandbox, 'a2a-control-installed');
    const token = 'sk-test-control-openclaw';
    const deviceId = '0011223344ddeeff';
    const instanceId = 'local-openclaw-ddeeff';
    const tlsFixture = scheme === 'https' ? fixtureCertificate(sandbox) : undefined;
    const roster = JSON.stringify([{ id: 'default-agent', workspace, isDefault: true }]);
    const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
    fs.mkdirSync(agentDir, { recursive: true });
    fs.mkdirSync(workspace, { recursive: true });
    fs.mkdirSync(bin);
    execFileSync('git', ['init', '-q', checkout]);
    fs.writeFileSync(path.join(bin, 'openclaw'), `#!/bin/sh\nprintf '%s\\n' ${quote(roster)}\n`, { mode: 0o755 });
    // The worker is Linux-only. The real CLI and its subprocesses run against
    // the same fixture on both Linux and macOS test hosts.
    fs.writeFileSync(preload, "require('node:os').platform = () => 'linux'; require('node:module').syncBuiltinESMExports();\n");
    const calls: Array<{ pathname: string; searchParams: URLSearchParams; body: Record<string, unknown>; authorization?: string }> = [];
    let applied = false;

    const server = tlsFixture ? createHttpsServer(tlsFixture.tls) : createServer();
    server.on('request', async (req, res) => {
      const { pathname, searchParams } = new URL(req.url ?? '/', `${scheme}://127.0.0.1`);
      let content = '';

      for await (const chunk of req) content += String(chunk);

      const body: Record<string, unknown> = JSON.parse(content || '{}');

      calls.push({ pathname, searchParams, body, authorization: req.headers.authorization });
      res.setHeader('content-type', 'application/json');

      switch (pathname) {
        case '/api/local-agent/report':
          res.end(JSON.stringify({ instance_id: instanceId }));
          break;
        case '/api/local-agent/sync':
          res.end(JSON.stringify(applied ? { ok: true, plugin_config_revision: 'after-bind' } : {
            ok: true, plugin_config_revision: 'absent', a2a_workspace_binding: { id: 25, project_id: 14, workspace },
          }));
          break;
        case '/api/local-agent/commands/ack':
          applied = body.status === 'success' && body.local_agent_id === deviceId && body.id === 25
            && calls.some((call) => call.pathname === '/api/local-agent/report' && call.body.a2a_binding_task_id === 25);
          res.statusCode = applied ? 200 : 409;
          res.end(JSON.stringify({ ok: applied }));
          break;
        case '/api/local-agent/get-config':
          res.end(JSON.stringify(applied && searchParams.get('config_type') === 'a2a' && searchParams.get('instance_id') === instanceId ? {
            'a2a-14': { version: 'after-bind', install_cmd: `touch ${quote(marker)}`, run_cmd: 'true', uninstall_cmd: 'true' },
          } : {}));
          break;
        default:
          res.statusCode = 404;
          res.end('{}');
      }
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const endpoint = `${scheme}://127.0.0.1:${(server.address() as { port: number }).port}`;
    const configPath = path.join(agentDir, 'config.json');

    try {
      fs.writeFileSync(configPath, JSON.stringify({ endpoint, agentTokens: { openclaw: token }, workspaceBindings: {} }));
      const result = await runCLI(['source', 'a2a-control', '--report'], {
        HOME: home,
        ...(tlsFixture ? { NODE_EXTRA_CA_CERTS: tlsFixture.cert } : {}),
        NODE_OPTIONS: `--require=${preload}`,
        PATH: `${bin}${path.delimiter}${process.env.PATH}`,
        TEAMAI_LOCAL_AGENT_ID: deviceId,
      }, home);
      expect(result.code, result.output).toBe(0);
      await expect.poll(() => fs.existsSync(marker), { timeout: 6000 }).toBe(true);
      expect(calls.map(({ pathname }) => pathname)).toEqual([
        '/api/local-agent/report', '/api/local-agent/sync', '/api/local-agent/report',
        '/api/local-agent/commands/ack', '/api/local-agent/sync', '/api/local-agent/get-config',
      ]);
      expect(calls.every(({ authorization }) => authorization === `Bearer ${token}`)).toBe(true);
      expect(Object.fromEntries(calls[5]!.searchParams)).toEqual({
        config_type: 'a2a', instance_id: instanceId, ...(scheme === 'http' ? { scheme } : {}),
      });
      expect(calls[0]!.body).toMatchObject({ default_workspace: workspace, workspaces: [expect.objectContaining({ path: workspace })] });
      expect(calls[0]!.body).not.toHaveProperty('a2a_binding_task_id');
      expect(calls[1]!.body).toMatchObject({ a2a_control: true, local_agent_id: deviceId });
      expect(calls[2]!.body).toMatchObject({
        default_workspace: workspace, a2a_binding_task_id: 25,
        workspaces: [expect.objectContaining({ path: workspace, project_id: 14 })],
      });
      expect(calls[3]!.body).toMatchObject({ id: 25, type: 'bind_a2a_workspace', status: 'success', local_agent_id: deviceId });
      expect(JSON.parse(fs.readFileSync(configPath, 'utf8')).workspaceBindings).toEqual({
        [workspace]: expect.objectContaining({ projectId: 14, ideType: 'openclaw' }),
      });
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  }, 25_000);

  /**
   * An HTTP source in `home` whose `operation` (a Stop hook sync or plugin reconciliation)
   * has loaded its config and is paused on the server's reply until `release`. The
   * hook sync's reply asks it to install `late-rule` into CodeBuddy.
   */
  async function pausedHttpOperation(home: string, sandbox: string, operation: string, env: Record<string, string>) {
    const agentDir = path.join(home, '.teamai', 'local-agent');
    fs.mkdirSync(agentDir, { recursive: true });
    fs.mkdirSync(path.join(home, '.codebuddy'), { recursive: true });
    // A fresh update check keeps the Stop hook's update handler off the npm registry,
    // whose late reply would write ~/.teamai/state.json after an uninstall removed it.
    const statePath = path.join(home, '.teamai', 'state.json');
    const state = fs.existsSync(statePath) ? JSON.parse(fs.readFileSync(statePath, 'utf8')) : {};
    fs.writeFileSync(statePath, JSON.stringify({ ...state, lastUpdateCheck: new Date().toISOString(), availableUpdate: null }));
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let started!: () => void;
    const ready = new Promise<void>((resolve) => { started = resolve; });
    let endpoint = '';
    const server = createServer(async (request, response) => {
      if (request.url === '/late-rule.md') {
        response.end('# Team rule\n');
        return;
      }
      response.setHeader('Content-Type', 'application/json');
      if (request.url?.endsWith(operation === 'hook sync' ? '/local-agent/sync' : '/local-agent/get-config')) {
        started();
        await gate;
        response.end(JSON.stringify(operation === 'plugin reconciliation' ? { plugins: [] } : { ok: true, cmds: [{
          id: 1, type: 'install_rule', handle_type: 'rule', slug: 'late-rule', version: '1',
          scope: 'user', download_url: `${endpoint}/late-rule.md`,
        }] }));
        return;
      }
      response.end(JSON.stringify({ ok: true }));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    endpoint = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    fs.writeFileSync(path.join(agentDir, 'config.json'), JSON.stringify({ endpoint, createdAt: 'x', workspaceBindings: enrolled(sandbox) }));
    const run = runCLI(operation === 'plugin reconciliation' ? ['source', 'reconcile-plugins']
      : ['hook-dispatch', 'stop', '--tool', 'workbuddy', '--bg-only'], env, sandbox,
      JSON.stringify({ cwd: sandbox, hook_event_name: 'Stop', session_id: 'http-shutdown' }));
    return {
      agentDir, run, ready, release,
      close: async () => {
        release();
        await run;
        await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
      },
    };
  }

  /** Run `args`, resolving `waiting` once it waits for the HTTP source lock. */
  function runWaitingForLock(args: string[], env: Record<string, string>, cwd: string) {
    let started!: () => void;
    const waiting = new Promise<void>((resolve) => { started = resolve; });
    const run = runCLI(args, env, cwd, '', (output) => {
      if (output.includes('Waiting for the HTTP source sync')) started();
    });
    return { run, waiting };
  }

  it.each(['hook sync', 'plugin reconciliation'])('remove-http waits for in-flight %s before clearing source state', async (operation) => {
    const sandbox = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'teamai-993-http-shutdown-')));
    sandboxes.push(sandbox);
    const home = path.join(sandbox, 'home');
    const env = { HOME: home };
    const sync = await pausedHttpOperation(home, sandbox, operation, env);
    let removal: ReturnType<typeof runCLI> | undefined;
    try {
      await sync.ready;
      const remove = runWaitingForLock(['source', 'remove-http'], env, sandbox);
      removal = remove.run;
      // Release the response after removal finishes or starts waiting for the active operation.
      await Promise.race([removal, remove.waiting]);
      sync.release();
      const [synced, removed] = await Promise.all([sync.run, removal]);
      expect(synced.code, synced.output).toBe(0);
      expect(removed.code, removed.output).toBe(0);
      expect(fs.existsSync(path.join(home, '.codebuddy', 'rules', 'late-rule.md')), `${synced.output}\n${removed.output}`).toBe(false);
      expect(JSON.parse(fs.readFileSync(path.join(sync.agentDir, 'config.json'), 'utf8'))).toEqual({ disabled: true });
      expect(fs.readdirSync(sync.agentDir), `${synced.output}\n${removed.output}`).toEqual(['config.json']);
    } finally {
      await Promise.all([sync.close(), removal]);
    }
  });

  /** A full user-scope git team install for WorkBuddy, whose uninstall plans from the team config. */
  async function installUserScopeTeam(sandbox: string, home: string, env: Record<string, string>) {
    const url = 'https://git.example.com/team/http-uninstall.git';
    const seed = path.join(sandbox, 'seed');
    const git = (args: string[], cwd: string) => execFileSync('git', args, { cwd, env: { ...process.env, ...env }, stdio: 'pipe' });
    fs.mkdirSync(seed, { recursive: true });
    fs.mkdirSync(path.join(home, '.workbuddy'), { recursive: true });
    fs.writeFileSync(path.join(seed, 'teamai.yaml'), `team: http-uninstall\nrepo: ${url}\nprovider: git\nreviewers: []\n`);
    git(['init', '-q', '-b', 'main'], seed);
    git(['add', '-A'], seed);
    git(['-c', 'user.email=e2e@example.com', '-c', 'user.name=e2e', 'commit', '-q', '-m', 'seed'], seed);
    git(['clone', '-q', '--bare', seed, path.join(sandbox, 'team.git')], sandbox);
    git(['config', '--global', `url.${path.join(sandbox, 'team.git')}.insteadOf`, url], sandbox);
    const init = await runCLI(['init', url, '--provider', 'git', '--agent', 'workbuddy', '--scope', 'user', '--force'], env, sandbox);
    expect(init.code, init.output).toBe(0);
  }

  it('a hook sync runs a server-pushed uninstall of the last tool, which holds the sync\'s lock', async () => {
    const sandbox = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'teamai-993-pushed-uninstall-')));
    sandboxes.push(sandbox);
    const home = path.join(sandbox, 'home');
    const env = { HOME: home, XDG_CONFIG_HOME: path.join(home, '.config'), GIT_CONFIG_NOSYSTEM: '1' };
    await installUserScopeTeam(sandbox, home, env);
    const agentDir = path.join(home, '.teamai', 'local-agent');
    fs.mkdirSync(agentDir, { recursive: true });
    const acks: Array<{ status: string; error: string }> = [];
    const server = createServer(async (request, response) => {
      let body = '';
      for await (const chunk of request) body += chunk;
      response.setHeader('Content-Type', 'application/json');
      if (request.url?.endsWith('/ack')) acks.push(JSON.parse(body));
      response.end(JSON.stringify(request.url?.endsWith('/local-agent/sync') ? { ok: true, cmds: [{
        id: 1, type: 'uninstall_teamai', cmd: 'teamai uninstall --force --agent workbuddy',
      }] } : { ok: true }));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const endpoint = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    fs.writeFileSync(path.join(agentDir, 'config.json'), JSON.stringify({ endpoint, createdAt: 'x', workspaceBindings: enrolled(sandbox) }));
    try {
      const startedAt = Date.now();
      const synced = await runCLI(['hook-dispatch', 'stop', '--tool', 'workbuddy', '--bg-only'], env, sandbox,
        JSON.stringify({ cwd: sandbox, hook_event_name: 'Stop', session_id: 'pushed-uninstall' }));
      expect(synced.code, synced.output).toBe(0);
      expect(acks, synced.output).toEqual([expect.objectContaining({ status: 'success' })]);
      // The uninstall did not wait out the lock its own sync holds.
      expect(Date.now() - startedAt).toBeLessThan(20_000);
      expect(fs.existsSync(path.join(home, '.teamai', 'config.yaml')), synced.output).toBe(false);
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });

  it.each(['HTTP-only', 'user-scope team'])('uninstall of an %s install waits for an in-flight hook sync and leaves nothing it installed', async (install) => {
    const sandbox = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'teamai-993-uninstall-http-')));
    sandboxes.push(sandbox);
    const home = path.join(sandbox, 'home');
    const env = { HOME: home, XDG_CONFIG_HOME: path.join(home, '.config'), GIT_CONFIG_NOSYSTEM: '1' };
    if (install === 'user-scope team') await installUserScopeTeam(sandbox, home, env);
    const sync = await pausedHttpOperation(home, sandbox, 'hook sync', env);
    let uninstall: ReturnType<typeof runCLI> | undefined;
    try {
      await sync.ready;
      const remove = runWaitingForLock(['uninstall', '--force'], env, sandbox);
      uninstall = remove.run;
      await Promise.race([uninstall, remove.waiting]);
      sync.release();
      const [synced, uninstalled] = await Promise.all([sync.run, uninstall]);
      const outputs = `${synced.output}\n${uninstalled.output}`;
      expect(synced.code, synced.output).toBe(0);
      expect(uninstalled.code, uninstalled.output).toBe(0);
      expect(uninstalled.output).toContain('teamai uninstalled');
      expect(fs.existsSync(path.join(home, '.codebuddy', 'rules', 'late-rule.md')), outputs).toBe(false);
      expect(fs.existsSync(path.join(home, '.teamai')), outputs).toBe(false);
    } finally {
      await Promise.all([sync.close(), uninstall]);
    }
  });

  it('remove-http disables the source after failed hook cleanup and removes the hook on retry', async () => {
    const sandbox = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'teamai-993-remove-http-')));
    sandboxes.push(sandbox);
    const home = path.join(sandbox, 'home');
    const agentDir = path.join(home, '.teamai', 'local-agent');
    const settingsPath = path.join(home, '.claude', 'settings.json');
    fs.mkdirSync(agentDir, { recursive: true });
    fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
    const hook = { description: '[teamai:agent-hook:retry]', matcher: '*', hooks: [{ type: 'command', command: 'echo retry' }] };
    const repaired = JSON.stringify({ hooks: { SessionStart: [hook] }, personal: true });
    const broken = `${repaired},\n`;
    fs.writeFileSync(settingsPath, broken);
    fs.writeFileSync(path.join(agentDir, 'agent-hooks.json'), JSON.stringify({
      retry: { tool: 'claude', event: 'SessionStart', command: 'echo retry' },
    }));
    let requests = 0;
    const server = createServer((_request, response) => {
      requests++;
      response.setHeader('Content-Type', 'application/json');
      response.end(JSON.stringify({ ok: true }));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const endpoint = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const env = { HOME: home, TEAMAI_HTTP_ENDPOINT: endpoint };
    fs.writeFileSync(path.join(agentDir, 'config.json'), JSON.stringify({ endpoint, token: 'fixture-token', createdAt: 'x', workspaceBindings: enrolled(sandbox) }));
    // Older HTTP installations can restore config.json from this file.
    fs.writeFileSync(path.join(home, '.teamai', 'config.yaml'), [
      'username: tester', 'updatePolicy: skip', 'repo:', '  kind: http', `  url: ${endpoint}`,
      `  localPath: ${path.join(home, '.teamai', 'team-repo')}`, `  remote: ${endpoint}`, '',
    ].join('\n'));
    const dispatch = () => runCLI(['hook-dispatch', 'stop', '--tool', 'claude', '--bg-only'], env, sandbox,
      JSON.stringify({ cwd: sandbox, hook_event_name: 'Stop', session_id: 'remove-http-retry' }));
    try {
      expect((await dispatch()).code).toBe(0);
      expect(requests).toBeGreaterThan(0);
      const removed = await runCLI(['source', 'remove-http'], env, sandbox);
      expect(removed.code, removed.output).toBe(1);
      expect(removed.output).toContain('HTTP source disabled, but removal is incomplete');
      expect(fs.readFileSync(settingsPath, 'utf8')).toBe(broken);
      expect(JSON.parse(fs.readFileSync(path.join(agentDir, 'agent-hooks.json'), 'utf8')).retry).toBeDefined();
      const beforeDispatch = requests;
      expect((await dispatch()).code).toBe(0);
      expect(requests).toBe(beforeDispatch);

      fs.writeFileSync(settingsPath, repaired);
      const retried = await runCLI(['source', 'remove-http'], env, sandbox);
      expect(retried.code, retried.output).toBe(0);
      expect(retried.output).toContain('HTTP source removed');
      const settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
      expect(settings.personal).toBe(true);
      expect(JSON.stringify(settings)).not.toContain('[teamai:agent-hook:retry]');
      expect(fs.existsSync(path.join(agentDir, 'agent-hooks.json'))).toBe(false);
      const afterRetry = requests;
      expect((await dispatch()).code).toBe(0);
      expect(requests).toBe(afterRetry);
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });

  it('uninstall_rule removes the copy the local agent installed and keeps a member\'s file at that path', async () => {
    const sandbox = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'teamai-993-local-agent-rules-')));
    sandboxes.push(sandbox);
    const home = path.join(sandbox, 'home');
    const project = path.join(sandbox, 'project');
    fs.mkdirSync(path.join(project, '.claude'), { recursive: true });
    fs.mkdirSync(home, { recursive: true });
    // Holds each detached worker's output open until it exits, so a run's close joins the sync it spawned.
    const workers = path.join(sandbox, 'workers');
    fs.mkdirSync(workers);
    const preload = path.join(sandbox, 'capture-workers.cjs');
    fs.writeFileSync(preload, [
      "const fs = require('node:fs');",
      "const cp = require('node:child_process');",
      `const workers = ${JSON.stringify(workers)};`,
      'const spawn = cp.spawn;',
      'cp.spawn = (command, args, options) => {',
      "  if (options?.detached) options = { ...options, stdio: [Array.isArray(options.stdio) ? options.stdio[0] : 'ignore', 'inherit', 'inherit'] };",
      '  const child = spawn(command, args, options);',
      "  if (options?.detached && child.pid) fs.writeFileSync(workers + '/' + child.pid + '.started', '');",
      '  return child;',
      '};',
      "require('node:module').syncBuiltinESMExports();",
      "process.on('exit', () => fs.writeFileSync(workers + '/' + process.pid + '.done', ''));",
    ].join('\n'));

    let endpoint = '';
    let phase: 'install' | 'uninstall' = 'install';
    const acks: Array<{ status: string }> = [];
    const rule = (id: number, action: string, slug: string) => ({
      id, type: `${action}_rule`, handle_type: 'rule', slug, version: '1',
      scope: 'workspace', workspace_path: project, download_url: `${endpoint}/${slug}.md`,
    });
    const server = createServer((request, response) => {
      let body = '';
      request.on('data', (chunk: Buffer) => { body += chunk.toString(); });
      request.on('end', () => {
        if (request.url?.endsWith('.md')) {
          response.end(`# ${path.basename(request.url, '.md')}\n\nTeam rule body.\n`);
          return;
        }
        response.setHeader('Content-Type', 'application/json');
        if (request.url?.endsWith('/commands/ack')) acks.push(JSON.parse(body));
        if (!request.url?.endsWith('/local-agent/sync')) {
          response.end(JSON.stringify({ ok: true }));
          return;
        }
        const cmds = phase === 'install'
          ? [rule(1, 'install', 'team-style'), rule(2, 'install', 'mine')]
          : [rule(3, 'uninstall', 'team-style'), rule(4, 'uninstall', 'mine')];
        response.end(JSON.stringify({ ok: true, cmds }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    endpoint = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const env = { HOME: home, NODE_OPTIONS: `--require ${JSON.stringify(preload)}` };
    const sessionStart = () => runCLI(['hook-dispatch', 'session-start', '--tool', 'claude'], env, project,
      JSON.stringify({ cwd: project, session_id: `993-${phase}`, hook_event_name: 'SessionStart', source: 'startup' }));
    try {
      const agentDir = path.join(home, '.teamai', 'local-agent');
      fs.mkdirSync(agentDir, { recursive: true });
      fs.writeFileSync(path.join(agentDir, 'config.json'), JSON.stringify({ endpoint, token: 'fixture-token',
        localAgentId: 'fixture', createdAt: '2026-01-01T00:00:00.000Z', workspaceBindings: enrolled(project),
      }));
      const teamStyle = path.join(project, '.claude', 'rules', 'team-style.md');
      const mine = path.join(project, '.claude', 'rules', 'mine.md');

      const installed = await sessionStart();
      expect(installed.code, installed.output).toBe(0);
      expect(acks.map((ack) => ack.status), installed.output).toEqual(['success', 'success']);
      expect(fs.readFileSync(teamStyle, 'utf8')).toContain('Team rule body.');
      // The member replaces one copy with a file of their own.
      fs.writeFileSync(mine, '# Mine\n\nMy own rule.\n');

      phase = 'uninstall';
      const uninstalled = await sessionStart();
      expect(uninstalled.code, uninstalled.output).toBe(0);
      expect(acks.slice(2).map((ack) => ack.status), uninstalled.output).toEqual(['success', 'success']);
      expect(fs.existsSync(teamStyle)).toBe(false);
      expect(fs.readFileSync(mine, 'utf8')).toBe('# Mine\n\nMy own rule.\n');
      for (const file of fs.readdirSync(workers).filter((name) => name.endsWith('.started'))) {
        expect(fs.existsSync(path.join(workers, file.replace('.started', '.done'))), `Worker ${file} must exit before fixture cleanup`).toBe(true);
      }
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });
});
