import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import fse from 'fs-extra';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { identityOf, signalChild } from '@teamai/shared/process-group';
import { agentHookDescription } from '../hooks.js';
import { keepCodexHookTrust, trustCodexHooks } from '../codex-trust.js';
import { TEAMAI_CLAUDEMD_START } from '../types.js';
import { installFakeCodex } from '@teamai/tool-codex/testing';

vi.mock('@teamai/shared/log', () => ({
  log: {
    info: vi.fn(),
    success: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
    persist: vi.fn(),
  },
}));

vi.mock('../codex-trust.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../codex-trust.js')>(),
  trustCodexHooks: vi.fn(),
  keepCodexHookTrust: vi.fn(),
}));

let tmpDir: string;
let origHome: string | undefined;
let origCopilotHome: string | undefined;

// The hint markers are machine-wide files in os.tmpdir() keyed by session id,
// so a fixed id let overlapping runs of this file delete each other's (#823).
const TEST_SESSION_ID = `test-session-${randomUUID()}`;

beforeEach(async () => {
  tmpDir = fs.realpathSync.native(
    await fse.mkdtemp(path.join(os.tmpdir(), 'teamai-la-test-')),
  );
  origHome = process.env.HOME;
  origCopilotHome = process.env.COPILOT_HOME;
  process.env.HOME = tmpDir;
  vi.mocked(trustCodexHooks).mockResolvedValue({ kind: 'trusted', hooks: 1 });
  vi.mocked(keepCodexHookTrust).mockImplementation(async (_req, _retained, write) => {
    await write();
    return { kind: 'trusted', hooks: 0 };
  });
  // Bind prompt is on by default — start each test from that baseline.
  delete process.env.TEAMAI_BIND_PROMPT_ENABLED;
  // Clean hint markers (both old ppid-based and new sessionId-based)
  await fse.remove(path.join(os.tmpdir(), `teamai-bind-hint-${TEST_SESSION_ID}`));
  await fse.remove(path.join(os.tmpdir(), `teamai-bind-session-${TEST_SESSION_ID}`));
});

afterEach(async () => {
  process.env.HOME = origHome;
  if (origCopilotHome === undefined) delete process.env.COPILOT_HOME;
  else process.env.COPILOT_HOME = origCopilotHome;
  delete process.env.TEAMAI_BIND_PROMPT_ENABLED;
  await fse.remove(path.join(os.tmpdir(), `teamai-bind-hint-${TEST_SESSION_ID}`));
  await fse.remove(path.join(os.tmpdir(), `teamai-bind-session-${TEST_SESSION_ID}`));
  await fse.remove(tmpDir);
  vi.restoreAllMocks();
});

async function setupConfig(bindings: Record<string, unknown> = {}, token = 'test-token', endpoint = 'https://test.example.com/api') {
  const configDir = path.join(tmpDir, '.teamai', 'local-agent');
  await fse.ensureDir(configDir);
  await fse.writeJson(path.join(configDir, 'config.json'), {
    endpoint,
    token,
    localAgentId: 'test-agent-id',
    createdAt: '2026-01-01T00:00:00.000Z',
    workspaceBindings: bindings,
  });
}

/** Bindings that enroll each workspace (as `teamai bind-project` does) without a project yet. */
function enrolled(...dirs: string[]): Record<string, unknown> {
  return Object.fromEntries(dirs.map((dir) => [dir, { projectId: 0, projectName: '__pending__', boundAt: '2026-01-01T00:00:00.000Z' }]));
}

describe('local-agent: Knot A2A control', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('keeps the existing HTTP site and its credentials when adding Knot', async () => {
    const original = 'https://other-clawpro.example.com';
    await setupConfig({}, 'hk-existing', original);
    const configFile = path.join(tmpDir, '.teamai', 'local-agent', 'config.json');
    const config = { ...await fse.readJson(configFile), agentTokens: { codebuddy: 'sk-existing-codebuddy' } };

    await fse.writeJson(configFile, config);
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ projects: [] }));
    const { sourceAddHttp } = await import('../source.js');
    const options = { agent: 'knot', token: 'sk-new-knot' };

    await expect(sourceAddHttp('https://new-clawpro.example.com', options)).rejects.toThrow('already initialized');
    expect(await fse.readJson(configFile)).toEqual(config);
    await sourceAddHttp(original, options);
    expect(await fse.readJson(configFile)).toMatchObject({
      endpoint: original, token: 'hk-existing',
      agentTokens: { codebuddy: 'sk-existing-codebuddy', knot: 'sk-new-knot' },
    });
  });

  it.skipIf(process.platform === 'win32')('runs the Knot installer with the worker runtime on PATH', async () => {
    const bin = path.join(tmpDir, 'bin');
    await fse.outputFile(
      path.join(bin, 'knot-runtime-fixture'),
      '#!/bin/sh\n[ "$KNOT_JWT_TOKEN" = "fixture-credential" ] && [ "$CLAWPRO_A2A_KNOT_APPROVED_BOT_ID" = "fixture-bot" ]\n',
      { mode: 0o700 },
    );
    vi.stubEnv('PATH', `${bin}${path.delimiter}${process.env.PATH}`);
    vi.stubEnv('KNOT_JWT_TOKEN', 'fixture-credential');
    const { execPluginCommand } = await import('../local-agent.js');

    await expect(execPluginCommand('knot-runtime-fixture', 5_000, {
      knotRuntime: { agentId: 'fixture-bot', workspace: tmpDir },
    })).resolves.toBeUndefined();
  });

  it.skipIf(process.platform === 'win32')('registers Knot before selecting a project and pins the reported device scope', async () => {
    const workspace = path.join(tmpDir, 'knot');
    const bin = path.join(tmpDir, 'bin');
    await fse.ensureDir(workspace);
    await fse.outputFile(path.join(bin, 'knot-cli'), '#!/bin/sh\nprintf "knot-cli v0.37.4\\n"\n', { mode: 0o700 });
    await setupConfig({}, 'sk-existing-other-runtime', 'https://control.example.com');
    const configPath = path.join(tmpDir, '.teamai', 'local-agent', 'config.json');
    await fse.writeJson(configPath, { ...await fse.readJson(configPath), agentTokens: { knot: 'sk-new-knot' } });
    vi.stubEnv('PATH', `${bin}${path.delimiter}${process.env.PATH}`);
    vi.stubEnv('TEAMAI_LOCAL_AGENT_ID', '1234567890abcdef');
    vi.stubEnv('CLAWPRO_A2A_KNOT_APPROVED_BOT_ID', undefined);
    vi.spyOn(os, 'platform').mockReturnValue('linux');
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(Response.json({}, { status: 403 }))
      .mockResolvedValue(Response.json({ ok: true, instance_id: 'local-knot-abcdef' }));
    const { loadLocalAgentConfig, runKnotA2aControl } = await import('../local-agent.js');

    expect(await runKnotA2aControl(workspace, true, 'new-knot-bot')).toBe(false);
    expect((await loadLocalAgentConfig())?.knotRuntime).toBeUndefined();
    expect(await runKnotA2aControl(workspace, true, 'new-knot-bot')).toBe(true);
    expect(await runKnotA2aControl(workspace, true, 'other-bot')).toBe(false);
    const config = await loadLocalAgentConfig();
    expect(config?.knotRuntime).toEqual({ agentId: 'new-knot-bot', workspace: await fs.promises.realpath(workspace) });
    expect(config?.knotWorkspaceBinding).toBeUndefined();
    expect(config?.token).toBe('sk-existing-other-runtime');
    expect(fetch).toHaveBeenCalledTimes(2);
    const [url, request] = fetch.mock.calls[1]!;
    expect(String(url)).toMatch(/\/api\/local-agent\/report$/);
    expect(new Headers(request?.headers).get('Authorization')).toBe('Bearer sk-new-knot');
    expect(JSON.parse(String(request?.body))).toMatchObject({ agent_type: 'knot', agent_version: '0.37.4' });
    expect(JSON.parse(String(request?.body))).not.toHaveProperty('default_workspace');
  });


  it.skipIf(process.platform === 'win32')('binds before reporting the approved workspace and revokes it when approval is removed', async () => {
    const workspace = path.join(tmpDir, 'workspace');
    const skill = '---\nname: review\n---\n# Review\n';
    const skillFile = path.join(workspace, '.agent', 'skills', 'review', 'SKILL.md');
    const outside = path.join(tmpDir, 'outside.md');
    const link = path.join(workspace, '.agent', 'skills', 'linked', 'SKILL.md');
    const bin = path.join(tmpDir, 'bin');
    await fse.outputFile(skillFile, skill);
    await fse.outputFile(outside, 'Outside');
    await fse.ensureDir(path.dirname(link));
    await fse.symlink(outside, link);
    await fse.outputFile(path.join(bin, 'knot-cli'), '#!/bin/sh\nprintf "knot-cli v0.37.4\\n"\n', { mode: 0o700 });
    await setupConfig({ [workspace]: { projectId: 5, ideType: 'codebuddy', boundAt: '2026-01-01T00:00:00Z' } }, 'sk-other', 'https://control.example.com');
    const configFile = path.join(tmpDir, '.teamai', 'local-agent', 'config.json');
    await fse.writeJson(configFile, { ...await fse.readJson(configFile), agentTokens: { knot: 'sk-knot' } });
    vi.stubEnv('PATH', `${bin}${path.delimiter}${process.env.PATH}`);
    vi.stubEnv('CLAWPRO_A2A_KNOT_APPROVED_BOT_ID', 'test-knot-bot');
    vi.stubEnv('TEAMAI_LOCAL_AGENT_ID', '1234567890abcdef');
    vi.spyOn(os, 'platform').mockReturnValue('linux');
    const calls: Array<{ route: string; authorization: string | null; body?: Record<string, unknown> }> = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const route = new URL(String(input)).pathname;
      const body: Record<string, unknown> | undefined = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ route, authorization: new Headers(init?.headers).get('Authorization'), body });

      if (route.endsWith('/projects/mine')) return Response.json({ projects: [{ id: 5, name: 'Pilot' }] });
      if (route.endsWith('/sync')) return Response.json({ ok: true, plugin_config_revision: 'absent' });
      if (route.endsWith('/get-config')) return Response.json({});
      return Response.json({ ok: true, instance_id: `local-knot-${String(body?.local_agent_id).slice(-6).toLowerCase()}` });
    });
    const { bindCurrentProject, loadLocalAgentConfig, runKnotA2aControl } = await import('../local-agent.js');
    const { log } = await import('@teamai/shared/log');

    await bindCurrentProject({ agent: 'knot', cwd: workspace, projectId: 5 });
    const enrolledConfig = await loadLocalAgentConfig();

    expect(enrolledConfig?.workspaceBindings[workspace]).toMatchObject({ projectId: 5, ideType: 'codebuddy' });
    expect(enrolledConfig?.knotWorkspaceBinding).toEqual({ workspace, projectId: 5 });
    const controlled = await runKnotA2aControl(workspace, true);
    expect(controlled, JSON.stringify({ routes: calls.map((call) => call.route), warnings: vi.mocked(log.warn).mock.calls })).toBe(true);
    expect(calls.map((item) => item.route)).toEqual([
      '/api/projects/mine', '/api/local-agent/report', '/api/local-agent/report', '/api/local-agent/sync', '/api/local-agent/get-config',
    ]);
    expect(calls.every((item) => item.authorization === 'Bearer sk-knot')).toBe(true);
    expect(calls[1]?.body).not.toHaveProperty('default_workspace');
    expect(calls[2]?.body).toMatchObject({ agent_type: 'knot', agent_version: '0.37.4', default_workspace: workspace,
      knot_agent_id: 'test-knot-bot', workspaces: [{ path: workspace, project_id: 5, ide_type: 'knot',
        skills: [{ slug: 'review', content_sha256: createHash('sha256').update(skill).digest('hex') }] }] });
    vi.stubEnv('CLAWPRO_A2A_KNOT_APPROVED_BOT_ID', undefined);
    expect(await runKnotA2aControl(workspace, false)).toBe(false);
    expect(calls[5]?.body).toMatchObject({ agent_type: 'knot', default_workspace: '', knot_agent_id: '' });
  });

  it.skipIf(process.platform === 'win32')('derives distinct local_agent_id per Knot Bot, lists/binds/unbinds projects, and parses skill names', async () => {
    const workspace = path.join(tmpDir, 'knot-loop');
    const skill = '---\nname: Code Review\n---\n# Review\n';
    const largeSkill = `---\nname: Large Query\n---\n${'y'.repeat(140 * 1024)}\n`;
    const oversized = 'x'.repeat(1024 * 1024 + 10);
    const bin = path.join(tmpDir, 'bin');
    await fse.outputFile(path.join(workspace, '.agent', 'skills', 'review', 'SKILL.md'), skill);
    await fse.outputFile(path.join(workspace, '.agent', 'skills', 'large-query', 'SKILL.md'), largeSkill);
    await fse.outputFile(path.join(workspace, '.agent', 'skills', 'huge', 'SKILL.md'), oversized);
    await fse.outputFile(path.join(bin, 'knot-cli'), '#!/bin/sh\nprintf "Version: v0.38.2\\n"\n', { mode: 0o700 });
    await setupConfig({}, undefined, 'https://control.example.com');
    const configFile = path.join(tmpDir, '.teamai', 'local-agent', 'config.json');
    await fse.writeJson(configFile, { ...await fse.readJson(configFile), agentTokens: { knot: 'sk-knot-loop' } });
    vi.stubEnv('PATH', `${bin}${path.delimiter}${process.env.PATH}`);
    vi.stubEnv('TEAMAI_LOCAL_AGENT_ID', undefined);
    vi.spyOn(os, 'platform').mockReturnValue('linux');

    const { buildAgentIdentityPayload, bindCurrentProject, loadLocalAgentConfig, runKnotA2aControl, scanKnotA2aSkills } = await import('../local-agent.js');
    const { log } = await import('@teamai/shared/log');

    const idA = buildAgentIdentityPayload({ tool: 'knot', knotAgentId: 'bot-a' }).local_agent_id;
    const idB = buildAgentIdentityPayload({ tool: 'knot', knotAgentId: 'bot-b' }).local_agent_id;
    expect(idA).not.toBe(idB);

    const scanned = await scanKnotA2aSkills(workspace);
    expect(scanned).toEqual([
      {
        slug: 'large-query',
        display_name: 'Large Query',
        source: 'local',
        content_sha256: createHash('sha256').update(largeSkill).digest('hex'),
      },
      {
        slug: 'review',
        display_name: 'Code Review',
        source: 'local',
        content_sha256: createHash('sha256').update(skill).digest('hex'),
      },
    ]);
    expect(vi.mocked(log.warn)).toHaveBeenCalledWith(expect.stringContaining('huge'));

    const calls: Array<{ route: string; body?: Record<string, unknown> }> = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const route = new URL(String(input)).pathname;
      const body: Record<string, unknown> | undefined = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ route, body });
      if (route.endsWith('/projects/mine')) return Response.json({ projects: [{ id: 5, name: 'Harness' }] });
      if (route.endsWith('/sync')) return Response.json({ ok: true, plugin_config_revision: 'absent' });
      if (route.endsWith('/get-config')) return Response.json({});
      return Response.json({ ok: true, instance_id: `local-knot-${String(body?.local_agent_id).slice(-6).toLowerCase()}` });
    });

    // 1. Enroll Knot runtime first.
    expect(await runKnotA2aControl(workspace, true, 'bot-a')).toBe(true);
    // 2. Listing projects without --project-id succeeds without mutating binding.
    await bindCurrentProject({ agent: 'knot', cwd: workspace });
    expect((await loadLocalAgentConfig())?.knotWorkspaceBinding).toBeUndefined();
    expect(vi.mocked(log.info)).toHaveBeenCalledWith(expect.stringContaining('[5] Harness'));

    // 3. Binding with --project-id immediately triggers a single steady-state report + sync.
    calls.length = 0;
    await bindCurrentProject({ agent: 'knot', cwd: workspace, projectId: 5 });
    expect((await loadLocalAgentConfig())?.knotWorkspaceBinding).toEqual({
      workspace: await fs.promises.realpath(workspace),
      projectId: 5,
    });
    expect(calls.map((c) => c.route)).toEqual([
      '/api/projects/mine', '/api/local-agent/report', '/api/local-agent/sync', '/api/local-agent/get-config',
    ]);
    expect(calls[1]?.body).toMatchObject({
      agent_type: 'knot',
      local_agent_id: idA,
      knot_agent_id: 'bot-a',
      default_workspace: await fs.promises.realpath(workspace),
    });

    // 4. Unbinding clears local binding and withdraws scope immediately.
    calls.length = 0;
    await bindCurrentProject({ agent: 'knot', cwd: workspace, unbind: true });
    expect((await loadLocalAgentConfig())?.knotWorkspaceBinding).toBeUndefined();
    expect(calls.map((c) => c.route)).toEqual(['/api/local-agent/report']);
    expect(calls[0]?.body).toMatchObject({ agent_type: 'knot', local_agent_id: idA, default_workspace: '', knot_agent_id: '' });
  });

  it.skipIf(process.platform === 'win32')('surfaces redacted error detail and cleans up on 401 revocation', async () => {
    const workspace = path.join(tmpDir, 'knot-revoked');
    const bin = path.join(tmpDir, 'bin');
    await fse.ensureDir(workspace);
    await fse.outputFile(path.join(bin, 'knot-cli'), '#!/bin/sh\nprintf "Version: v0.38.2\\n"\n', { mode: 0o700 });
    await setupConfig({}, undefined, 'https://control.example.com');
    const canonical = await fs.promises.realpath(workspace);
    const configFile = path.join(tmpDir, '.teamai', 'local-agent', 'config.json');
    await fse.writeJson(configFile, {
      ...await fse.readJson(configFile),
      agentTokens: { knot: 'sk-knot-revoked' },
      knotRuntime: { agentId: 'bot-revoked', workspace: canonical },
      knotWorkspaceBinding: { workspace: canonical, projectId: 5 },
    });
    vi.stubEnv('PATH', `${bin}${path.delimiter}${process.env.PATH}`);
    vi.stubEnv('TEAMAI_LOCAL_AGENT_ID', '1234567890abcdef');
    vi.spyOn(os, 'platform').mockReturnValue('linux');
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ error: 'token=sk-secret-value unauthorized' }, { status: 401 }));

    const { runKnotA2aControl } = await import('../local-agent.js');
    const { log } = await import('@teamai/shared/log');

    expect(await runKnotA2aControl(workspace, true)).toBe(false);
    expect(vi.mocked(log.warn)).toHaveBeenCalledWith(expect.stringContaining('reporting the bound Knot workspace'));
    expect(vi.mocked(log.warn)).not.toHaveBeenCalledWith(expect.stringContaining('sk-secret-value'));
  });

  it('accepts TEAMAI_API_TOKEN for Knot enrollment on init and source add-http', async () => {
    const endpoint = 'https://control.example.com';
    const configFile = path.join(tmpDir, '.teamai', 'local-agent', 'config.json');
    const { initHttp } = await import('../init.js');
    const { sourceAddHttp } = await import('../source.js');

    vi.stubEnv('TEAMAI_API_TOKEN', 'sk-env-knot-init');
    await initHttp(endpoint, { agent: 'knot' });
    expect(await fse.readJson(configFile)).toMatchObject({
      endpoint,
      agentTokens: { knot: 'sk-env-knot-init' },
    });

    vi.stubEnv('TEAMAI_API_TOKEN', 'sk-env-knot-rotated');
    await sourceAddHttp(endpoint, { agent: 'knot', replaceToken: true });
    expect(await fse.readJson(configFile)).toMatchObject({
      endpoint,
      agentTokens: { knot: 'sk-env-knot-rotated' },
    });

    vi.stubEnv('TEAMAI_API_TOKEN', 'hk-not-device-token');
    await expect(initHttp(endpoint, { agent: 'knot' })).rejects.toThrow('sk-');
  });

  it('warns when rotating the Knot token clears runtime registration and project binding', async () => {
    const endpoint = 'https://control.example.com';
    const workspace = path.join(tmpDir, 'knot-rotate');
    await setupConfig({}, undefined, endpoint);
    const configFile = path.join(tmpDir, '.teamai', 'local-agent', 'config.json');
    await fse.writeJson(configFile, {
      ...await fse.readJson(configFile),
      agentTokens: { knot: 'sk-old-knot' },
      knotRuntime: { agentId: 'bot-old', workspace },
      knotWorkspaceBinding: { workspace, projectId: 5 },
    });
    const { initLocalAgentHttp, loadLocalAgentConfig } = await import('../local-agent.js');
    const { log } = await import('@teamai/shared/log');

    await initLocalAgentHttp({ endpoint, token: 'sk-rotated-knot', filterAgents: ['knot'], replaceToken: true });
    const updated = await loadLocalAgentConfig();

    expect(updated?.agentTokens?.knot).toBe('sk-rotated-knot');
    expect(updated?.knotRuntime).toBeUndefined();
    expect(updated?.knotWorkspaceBinding).toBeUndefined();
    expect(vi.mocked(log.warn)).toHaveBeenCalledWith(expect.stringContaining('project id=5'));
    expect(vi.mocked(log.warn)).toHaveBeenCalledWith(expect.stringContaining('Re-enroll'));
  });

  it.skipIf(process.platform === 'win32')('verifies process identity before signaling a stale Knot watcher', async () => {
    const metaPath = path.join(tmpDir, '.teamai', 'local-agent', 'knot-a2a-worker.json');
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore' });
    const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));

    try {
      expect(child.pid).toBeTypeOf('number');
      const pid = child.pid!;
      const { stopStaleKnotWatcher } = await import('../local-agent.js');
      const next = { endpoint: 'https://control.example.com', agentId: 'bot-new', workspace: tmpDir };

      // Legacy record without start identity must not be signaled.
      await fse.outputJson(metaPath, { pid, endpoint: 'https://old.example.com', agentId: 'bot-old', workspace: tmpDir });
      expect(await stopStaleKnotWatcher(metaPath, next)).toBe(false);
      expect(child.exitCode).toBeNull();

      // Mismatched start identity (simulated reused pid) must not be signaled.
      const identity = await identityOf(pid);
      await fse.outputJson(metaPath, {
        ...identity,
        ...(identity.startTicks !== undefined ? { startTicks: identity.startTicks + 1 } : { startedAt: '2000-01-01T00:00:00.000Z' }),
        endpoint: 'https://old.example.com',
        agentId: 'bot-old',
        workspace: tmpDir,
      });
      expect(await stopStaleKnotWatcher(metaPath, next)).toBe(false);
      expect(child.exitCode).toBeNull();

      // Verified same process is signaled cleanly.
      await fse.outputJson(metaPath, {
        ...identity,
        startedAt: new Date().toISOString(),
        endpoint: 'https://old.example.com',
        agentId: 'bot-old',
        workspace: tmpDir,
      });
      expect(await stopStaleKnotWatcher(metaPath, next)).toBe(true);
      await exited;
    } finally {
      if (child.exitCode === null) {
        signalChild(child, 'SIGKILL');
        await exited;
      }
    }
  });
});

describe('local-agent: Hermes A2A Gateway control', () => {
  afterEach(() => vi.unstubAllEnvs());

  const endpoint = 'https://control.example.com';
  const ownerPath = () => path.join(tmpDir, '.teamai', 'local-agent', 'hermes-a2a-owner.json');
  const hookManifest = (home: string) => path.join(home, 'hooks', 'teamai-a2a-control', 'HOOK.yaml');

  async function setupHermesControl(backend = 'local', pinned = true) {
    const workspace = path.join(tmpDir, 'workspace');
    const profile = path.join(tmpDir, 'hermes-profile');
    const profileAlias = path.join(tmpDir, 'profile-link');
    const workspaceAlias = path.join(tmpDir, 'workspace-link');
    await fse.ensureDir(workspace);
    await fse.ensureDir(profile);
    await fse.symlink(workspace, workspaceAlias, 'junction');
    await fse.symlink(profile, profileAlias, 'junction');
    await fse.outputFile(path.join(profile, 'config.yaml'), `terminal:\n  backend: local\n  cwd: ${JSON.stringify(workspace)}\n`);
    await setupConfig({}, 'sk-example-openclaw', endpoint);
    const configPath = path.join(tmpDir, '.teamai', 'local-agent', 'config.json');
    const config = await fse.readJson(configPath);
    await fse.writeJson(configPath, {
      ...config, agentTokens: { openclaw: 'sk-example-openclaw', hermes: 'sk-example-hermes' },
    });
    if (pinned) await fse.writeJson(ownerPath(), { endpoint, profile });
    vi.spyOn(os, 'platform').mockReturnValue('linux');
    vi.stubEnv('HERMES_HOME', profileAlias);
    vi.stubEnv('TERMINAL_ENV', backend);
    vi.stubEnv('TERMINAL_CWD', workspaceAlias);
    return { workspace, profile };
  }

  it('uses the canonical Hermes runtime and its own token to report and bind the workspace', async () => {
    const { workspace, profile } = await setupHermesControl();
    const globalSkill = path.join(profile, 'skills', 'global-example', 'SKILL.md');
    await fse.outputFile(globalSkill, '---\nname: global-example\n---\n# Global example');
    await fse.outputFile(path.join(workspace, '.agents', 'skills', 'local-example', 'SKILL.md'), '---\nname: local-label\n---\n# Local example');
    if (process.platform !== 'win32') {
      const link = path.join(workspace, '.agents', 'skills', 'linked', 'SKILL.md');
      await fse.ensureDir(path.dirname(link));
      await fse.symlink(globalSkill, link, 'file');
    }
    const calls: Array<{ route: string; body: Record<string, unknown>; authorization: string | null }> = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const route = new URL(String(input)).pathname;
      const body: Record<string, unknown> = JSON.parse(String(init?.body));
      calls.push({ route, body, authorization: new Headers(init?.headers).get('Authorization') });
      if (route.endsWith('/sync')) return Response.json({ ok: true, a2a_workspace_binding: { id: 7, project_id: 4, workspace, runtime_profile: profile } });
      return Response.json({ ok: true, instance_id: `local-hermes-${String(body.local_agent_id).slice(-6)}` });
    });
    const { runHermesA2aControl, loadLocalAgentConfig } = await import('../local-agent.js');

    expect(await runHermesA2aControl(true)).toBe(true);
    expect(calls.map(({ route }) => route)).toEqual([
      '/api/local-agent/report', '/api/local-agent/sync', '/api/local-agent/report', '/api/local-agent/commands/ack',
      '/api/local-agent/sync',
    ]);
    expect(calls.every(({ authorization }) => authorization === 'Bearer sk-example-hermes')).toBe(true);
    expect(calls[0]!.body).toMatchObject({
      agent_type: 'hermes', runtime_type: 'hermes', runtime_profile: profile, default_workspace: workspace,
      workspaces: [{ path: workspace, ide_type: 'hermes', skills: [{ slug: 'local-example', display_name: 'local-label' }] }],
    });
    expect(calls[1]!.body).toMatchObject({ agent_type: 'hermes', a2a_control: true });
    expect(calls[2]!.body).toMatchObject({
      a2a_binding_task_id: 7, runtime_profile: profile,
      workspaces: [{ path: workspace, ide_type: 'hermes', project_id: 4, skills: [{ slug: 'local-example' }] }],
    });
    expect(calls[3]!.body).toMatchObject({ id: 7, type: 'bind_a2a_workspace', status: 'success' });
    expect((await loadLocalAgentConfig())?.workspaceBindings[workspace]).toMatchObject({ projectId: 4, ideType: 'hermes' });

    await fse.remove(path.join(workspace, '.agents', 'skills', 'local-example'));
    expect(await runHermesA2aControl(true)).toBe(true);
    expect(calls[5]!.body).toMatchObject({ workspaces: [{ path: workspace, skills: [] }] });
  });

  it.skipIf(process.platform === 'win32').each([
    { name: 'the Gateway home fallback', cwd: '.', gateway: 'home', projectId: 5, ideType: 'hermes', selected: true },
    { name: 'an unset default', projectId: 5, ideType: 'hermes', selected: true },
    { name: 'an explicit Gateway directory', cwd: '.', gateway: 'workspace', projectId: 5, ideType: 'hermes', selected: false },
    { name: 'an explicit profile directory', cwd: 'workspace', projectId: 5, ideType: 'hermes', selected: false },
    { name: 'an unbound iMate directory', cwd: '.', gateway: 'home', projectId: 0, ideType: 'hermes', selected: false },
    { name: 'a binding owned by another tool', cwd: '.', gateway: 'home', projectId: 5, ideType: 'openclaw', selected: false },
    { name: 'a profile outside iMate', cwd: '.', gateway: 'home', projectId: 5, ideType: 'hermes', standalone: true, selected: false },
  ])('honors the existing scope when resolving iMate Hermes with $name', async ({ cwd, gateway, projectId, ideType, standalone, selected }) => {
    const { workspace, profile } = await setupHermesControl();
    const imateWorkspace = '/data/projects';
    const imateProfile = path.join(imateWorkspace, '.hermes');
    const profileConfig = path.join(profile, 'config.yaml');
    const yaml = cwd ? `terminal:\n  cwd: ${JSON.stringify(cwd === 'workspace' ? workspace : cwd)}\n` : '{}\n';
    await fse.writeFile(profileConfig, yaml);
    const configPath = path.join(tmpDir, '.teamai', 'local-agent', 'config.json');
    const config = await fse.readJson(configPath);
    const binding = { projectId, ideType, boundAt: '2026-01-01T00:00:00.000Z' };
    const workspaceBindings = { [imateWorkspace]: binding };
    await fse.writeJson(configPath, { ...config, workspaceBindings });
    if (!standalone) {
      vi.stubEnv('HERMES_HOME', imateProfile);
      await fse.writeJson(ownerPath(), { endpoint, profile: imateProfile });
    }
    vi.stubEnv('TERMINAL_CWD', gateway === 'home' ? tmpDir : gateway === 'workspace' ? workspace : undefined);

    const realpath = fs.promises.realpath;
    const stat = fs.promises.stat;
    const files = await import('../utils/fs.js');
    const readFileSafe = files.readFileSafe;
    vi.spyOn(fs.promises, 'realpath').mockImplementation((target, options) =>
      target === imateWorkspace || target === imateProfile ? Promise.resolve(target) : realpath(target, options));
    vi.spyOn(fs.promises, 'stat').mockImplementation((target, options) =>
      stat(target === imateWorkspace ? workspace : target === imateProfile ? profile : target, options));
    vi.spyOn(files, 'readFileSafe').mockImplementation((file) =>
      readFileSafe(file === path.join(imateProfile, 'config.yaml') ? profileConfig : file));

    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      if (new URL(String(input)).pathname.endsWith('/sync')) return Response.json({ ok: true });
      const { local_agent_id } = JSON.parse(String(init?.body));
      return Response.json({ ok: true, instance_id: `local-hermes-${String(local_agent_id).slice(-6)}` });
    });
    const { runHermesA2aControl } = await import('../local-agent.js');

    expect(await runHermesA2aControl(true)).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(2);
    const report = JSON.parse(String(fetch.mock.calls[0]?.[1]?.body));
    expect(report.default_workspace).toBe(selected ? imateWorkspace : gateway === 'home' ? tmpDir : workspace);
    if (selected) {
      expect(report.workspaces).toContainEqual(expect.objectContaining({ path: imateWorkspace, project_id: projectId, ide_type: 'hermes' }));
    }
    expect(await fse.readFile(profileConfig, 'utf-8')).toBe(yaml);
    expect((await fse.readJson(configPath)).workspaceBindings).toEqual(workspaceBindings);
  });

  it('refuses a task for another Hermes profile even when the workspace path matches', async () => {
    const { workspace } = await setupHermesControl();
    const binding = { id: 7, project_id: 4, workspace, runtime_profile: path.join(tmpDir, 'previous-profile') };
    const fetch = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(Response.json({ ok: true, a2a_workspace_binding: binding }))
      .mockResolvedValueOnce(Response.json({ ok: true }));
    const { runHermesA2aControl, loadLocalAgentConfig } = await import('../local-agent.js');

    expect(await runHermesA2aControl(false)).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(JSON.parse(String(fetch.mock.calls[1]?.[1]?.body))).toMatchObject({
      id: 7, status: 'failed', error: 'default_workspace_changed',
    });
    expect((await loadLocalAgentConfig())?.workspaceBindings).toEqual({});
  });

  it('clears the default workspace when the Hermes terminal stops running locally', async () => {
    await setupHermesControl('docker');
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
      const { local_agent_id } = JSON.parse(String(init?.body));
      return Response.json({ instance_id: `local-hermes-${String(local_agent_id).slice(-6)}` });
    });
    const { runHermesA2aControl } = await import('../local-agent.js');

    expect(await runHermesA2aControl(true)).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(fetch.mock.calls[0]?.[1]?.body))).toMatchObject({
      agent_type: 'hermes', runtime_type: 'hermes', default_workspace: '', runtime_profile: '',
    });
  });

  it('pins one canonical profile and switches it only on explicit Hermes enrollment', async () => {
    const { workspace, profile } = await setupHermesControl('local', false);
    const second = path.join(tmpDir, 'second-hermes-profile');
    await fse.outputFile(path.join(second, 'config.yaml'), `terminal:\n  backend: local\n  cwd: ${JSON.stringify(workspace)}\n`);
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      if (new URL(String(input)).pathname.endsWith('/sync')) return Response.json({ ok: true });
      const { local_agent_id } = JSON.parse(String(init?.body));
      return Response.json({ instance_id: `local-hermes-${String(local_agent_id).slice(-6)}` });
    });
    const { claimHermesA2aProfile, initLocalAgentHttp, runHermesA2aControl, runPluginReconcileWorker, shutdownLocalAgentHttp } = await import('../local-agent.js');

    expect(await runHermesA2aControl(true)).toBe(true);
    expect(fetch).not.toHaveBeenCalled();
    expect(await claimHermesA2aProfile(profile, async () => false)).toBe(false);
    expect(await fse.pathExists(ownerPath())).toBe(false);
    expect(await claimHermesA2aProfile(path.join(tmpDir, 'profile-link'), async () => {
      await fse.outputFile(hookManifest(profile), '# [teamai] Hermes A2A control\n');
      return true;
    })).toBe(true);
    expect(await fse.readJson(ownerPath())).toEqual({ endpoint, profile });
    expect(await runHermesA2aControl(true)).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(2);
    const firstReport = JSON.parse(String(fetch.mock.calls[0]?.[1]?.body));
    const instanceId = `local-hermes-${String(firstReport.local_agent_id).slice(-6)}`;
    fetch.mockClear();

    vi.stubEnv('HERMES_HOME', second);
    expect(await claimHermesA2aProfile(second)).toBe(false);
    expect(await runHermesA2aControl(true)).toBe(true);
    vi.stubEnv('TEAMAI_PLUGIN_A2A_REQUEST', JSON.stringify({
      scope: createHash('sha256').update(`${endpoint}\0${instanceId}`).digest('hex'),
      instanceId, revision: 'different-profile', hermesRuntime: { profile: second, workspace },
    }));
    await runPluginReconcileWorker();
    expect(fetch).not.toHaveBeenCalled();

    await initLocalAgentHttp({ endpoint, filterAgents: ['codex'] });
    expect(await fse.readJson(ownerPath())).toEqual({ endpoint, profile });

    const movedProfile = path.join(tmpDir, 'moved-hermes-profile');
    await fse.move(profile, movedProfile);
    await fse.symlink(movedProfile, profile, 'junction');

    try {
      await expect(initLocalAgentHttp({ endpoint, filterAgents: ['hermes'] })).rejects.toThrow();
      expect(await fse.readJson(ownerPath())).toEqual({ endpoint, profile });
      expect(await fse.pathExists(hookManifest(movedProfile))).toBe(true);
      expect(await fse.pathExists(hookManifest(second))).toBe(false);
    } finally {
      await fse.remove(profile);
      await fse.move(movedProfile, profile);
    }

    await initLocalAgentHttp({ endpoint, filterAgents: ['hermes'] });
    expect(await fse.readJson(ownerPath())).toEqual({ endpoint, profile: second });
    expect(await fse.pathExists(hookManifest(profile))).toBe(false);
    expect(await fse.pathExists(hookManifest(second))).toBe(true);
    expect(await runHermesA2aControl(true)).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(JSON.parse(String(fetch.mock.calls[0]?.[1]?.body))).toMatchObject({ runtime_profile: second, local_agent_id: firstReport.local_agent_id });
    fetch.mockClear();
    vi.stubEnv('HERMES_HOME', profile);
    expect(await runHermesA2aControl(true)).toBe(true);
    expect(fetch).not.toHaveBeenCalled();
    expect(await shutdownLocalAgentHttp('fixture')).toBe('removed');
    expect(await fse.pathExists(hookManifest(second))).toBe(false);
    expect(await fse.pathExists(ownerPath())).toBe(false);
  });

  it('drops the previous owner when replacing the HTTP endpoint and pins a fresh Hermes source', async () => {
    const { profile } = await setupHermesControl();
    await fse.outputFile(hookManifest(profile), '# [teamai] Hermes A2A control\n');
    const replacement = 'https://replacement.example.com';
    const { initLocalAgentHttp, loadLocalAgentConfig, runHermesA2aControl } = await import('../local-agent.js');
    const fetch = vi.spyOn(globalThis, 'fetch');

    await initLocalAgentHttp({ endpoint: replacement, force: true, token: 'sk-example-codex', filterAgents: ['codex'] });
    expect(await fse.pathExists(ownerPath())).toBe(false);
    expect(await fse.pathExists(hookManifest(profile))).toBe(false);
    expect(await runHermesA2aControl(true)).toBe(true);
    expect(fetch).not.toHaveBeenCalled();

    await initLocalAgentHttp({ endpoint: replacement, token: 'sk-example-next-hermes', replaceToken: true, filterAgents: ['hermes'] });
    expect(await fse.readJson(ownerPath())).toEqual({ endpoint: replacement, profile });
    expect(await fse.pathExists(hookManifest(profile))).toBe(true);
    expect((await loadLocalAgentConfig())?.agentTokens).toEqual({ codex: 'sk-example-codex', hermes: 'sk-example-next-hermes' });
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0).each([
    { failure: 'read', target: 'HOOK.yaml', mode: 0o000, restoreMode: 0o644 },
    { failure: 'remove', target: '.', mode: 0o555, restoreMode: 0o755 },
  ])('retries startup hook cleanup from another profile when it cannot $failure the hook', async ({ target, mode, restoreMode }) => {
    const { profile } = await setupHermesControl();
    const manifest = hookManifest(profile);
    const handler = path.join(path.dirname(manifest), 'handler.py');
    await fse.outputFile(manifest, '# [teamai] Hermes A2A control\n');
    await fse.outputFile(handler, '# [teamai] Hermes A2A control\n');
    const other = path.join(tmpDir, 'other-profile');
    await fse.ensureDir(other);
    vi.stubEnv('HERMES_HOME', other);
    const { loadLocalAgentConfig, shutdownLocalAgentHttp } = await import('../local-agent.js');
    const blocked = path.join(path.dirname(manifest), target);
    const exitCode = process.exitCode;
    await fse.chmod(blocked, mode);

    try {
      expect(await shutdownLocalAgentHttp('teamai source remove-http')).toBe('incomplete');
      expect(process.exitCode).toBe(1);
      expect(await loadLocalAgentConfig({ dryRun: true })).toBeNull();
      expect(await fse.readJson(ownerPath())).toEqual({ endpoint, profile });
      expect(await fse.pathExists(manifest)).toBe(true);
      expect(await shutdownLocalAgentHttp('teamai source remove-http')).toBe('incomplete');
      expect(await fse.readJson(ownerPath())).toEqual({ endpoint, profile });
    } finally {
      await fse.chmod(blocked, restoreMode);
      process.exitCode = exitCode;
    }

    expect(await shutdownLocalAgentHttp('teamai source remove-http')).toBe('removed');
    expect(await fse.pathExists(manifest)).toBe(false);
    expect(await fse.pathExists(handler)).toBe(false);
    expect(await fse.pathExists(ownerPath())).toBe(false);
  });
});

describe('local-agent: OpenClaw A2A Gateway control', () => {
  const reportedInstance = (localAgentId: unknown) => ({ instance_id: `local-openclaw-${String(localAgentId).toLowerCase().slice(-6)}` });

  async function setupControl(projectId?: number) {
    const checkout = path.join(tmpDir, 'checkout');
    const workspace = path.join(checkout, 'runtime');
    const sibling = path.join(tmpDir, 'sibling');
    await fse.ensureDir(path.join(workspace, 'skills', 'local-example'));
    await fse.outputFile(path.join(workspace, 'skills', 'local-example', 'SKILL.md'), '---\nname: local-example\n---\n# Example');
    await fse.ensureDir(sibling);
    execFileSync('git', ['init', '-q', checkout]);
    await setupConfig({
      [sibling]: { projectId: 6, boundAt: 'x', ideType: 'openclaw' },
      ...(projectId ? { [checkout]: { projectId, boundAt: 'x', ideType: 'openclaw' } } : {}),
    }, 'sk-test-openclaw', 'https://control.example.com');
    vi.spyOn(os, 'platform').mockReturnValue('linux');
    const exec = await import('@teamai/shared/exec');
    vi.spyOn(exec, 'probeBinary').mockImplementation(async (_command, args) => args?.[0] === 'agents'
      ? JSON.stringify([{ id: 'native', workspace, isDefault: true }])
      : '');
    return { checkout, workspace, sibling };
  }

  it('reports an unbound native workspace, persists a binding, and reports it before acknowledging', async () => {
    const { checkout, workspace, sibling } = await setupControl();
    const calls: Array<{ route: string; body: Record<string, unknown>; authorization?: string }> = [];
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const route = new URL(String(input)).pathname;
      const body: Record<string, unknown> = JSON.parse(String(init?.body));
      calls.push({ route, body, authorization: new Headers(init?.headers).get('Authorization') ?? undefined });

      return route.endsWith('/sync')
        ? Response.json({ ok: true, a2a_workspace_binding: { id: 7, project_id: 4, workspace } })
        : Response.json({ ok: true, ...reportedInstance(body.local_agent_id) });
    });
    const { runOpenClawA2aControl, loadLocalAgentConfig, buildSyncPayload } = await import('../local-agent.js');

    expect(await runOpenClawA2aControl(true)).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(5);
    expect(calls.map(({ route }) => route)).toEqual([
      '/api/local-agent/report', '/api/local-agent/sync', '/api/local-agent/report', '/api/local-agent/commands/ack',
      '/api/local-agent/sync',
    ]);
    expect(calls.every(({ authorization }) => authorization === 'Bearer sk-test-openclaw')).toBe(true);
    expect(calls[0]!.body).toMatchObject({
      default_workspace: workspace,
      workspaces: expect.arrayContaining([{ path: workspace, name: 'runtime', ide_type: 'openclaw', skills: [{ slug: 'local-example', display_name: 'local-example', source: 'local' }] }]),
    });
    expect(calls[0]!.body).not.toHaveProperty('a2a_binding_task_id');
    expect(calls[1]!.body).toMatchObject({ agent_type: 'openclaw', a2a_control: true });
    expect(calls[2]!.body).toMatchObject({
      default_workspace: workspace,
      a2a_binding_task_id: 7,
      workspaces: expect.arrayContaining([
        expect.objectContaining({ path: workspace, project_id: 4 }),
        expect.objectContaining({ path: sibling, project_id: 6 }),
      ]),
    });
    expect(calls[3]!.body).toMatchObject({
      id: 7, type: 'bind_a2a_workspace', status: 'success', local_agent_id: calls[1]!.body.local_agent_id,
    });
    const config = (await loadLocalAgentConfig())!;
    expect(config.workspaceBindings[workspace]).toMatchObject({ projectId: 4, ideType: 'openclaw' });
    expect(config.workspaceBindings[checkout]).toBeUndefined();
    const sync = await buildSyncPayload(config, { tool: 'openclaw', cwd: workspace });
    expect(sync.workspaces?.map((entry) => entry.path)).toEqual([sibling, workspace]);

    const boundAt = config.workspaceBindings[workspace]?.boundAt;
    expect(await runOpenClawA2aControl(false)).toBe(true);
    expect((await loadLocalAgentConfig())?.workspaceBindings[workspace]?.boundAt).toBe(boundAt);
  });

  it('rejects a competing checkout binding without changing either scope', async () => {
    const { workspace, checkout } = await setupControl(99);
    const fetch = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(Response.json({ ok: true, a2a_workspace_binding: { id: 7, project_id: 4, workspace } }))
      .mockResolvedValueOnce(Response.json({ ok: true }));
    const { runOpenClawA2aControl, loadLocalAgentConfig } = await import('../local-agent.js');
    expect(await runOpenClawA2aControl(false)).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(JSON.parse(String(fetch.mock.calls[1]?.[1]?.body))).toMatchObject({
      id: 7, status: 'failed', error: 'workspace_binding_conflict',
    });
    const bindings = (await loadLocalAgentConfig())!.workspaceBindings;
    expect(bindings[checkout]).toMatchObject({ projectId: 99 });
    expect(bindings[workspace]).toBeUndefined();
  });

  it('leaves a binding pending when its report failed and acknowledges the retry', async () => {
    const { workspace } = await setupControl();
    const pending = { ok: true, a2a_workspace_binding: { id: 7, project_id: 4, workspace } };
    const fetch = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(Response.json(pending))
      .mockResolvedValueOnce(Response.json({ ok: false }, { status: 503 }));
    const { runOpenClawA2aControl, loadLocalAgentConfig } = await import('../local-agent.js');
    expect(await runOpenClawA2aControl(false)).toBe(false);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect((await loadLocalAgentConfig())?.workspaceBindings[workspace]).toBeUndefined();

    const sync: Record<string, unknown> = JSON.parse(String(fetch.mock.calls[0]?.[1]?.body));
    fetch
      .mockResolvedValueOnce(Response.json(pending))
      .mockResolvedValueOnce(Response.json(reportedInstance(sync.local_agent_id)))
      .mockResolvedValueOnce(Response.json({ ok: true }))
      .mockResolvedValueOnce(Response.json({ ok: true }));
    expect(await runOpenClawA2aControl(false)).toBe(true);
    expect(fetch.mock.calls[4]?.[0]).toMatch(/\/commands\/ack$/);
    expect(JSON.parse(String(fetch.mock.calls[4]?.[1]?.body))).toMatchObject({ id: 7, status: 'success' });
  });

  it('keeps local state unchanged when the tagged report rejects a canceled binding', async () => {
    const { workspace } = await setupControl();
    const fetch = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(Response.json({ ok: true, a2a_workspace_binding: { id: 7, project_id: 4, workspace } }))
      .mockResolvedValueOnce(Response.json({ error: 'binding_canceled' }, { status: 409 }));
    const { runOpenClawA2aControl, loadLocalAgentConfig } = await import('../local-agent.js');
    expect(await runOpenClawA2aControl(false)).toBe(false);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(JSON.parse(String(fetch.mock.calls[1]?.[1]?.body))).toMatchObject({ a2a_binding_task_id: 7 });
    expect((await loadLocalAgentConfig())?.workspaceBindings[workspace]).toBeUndefined();
  });
});

describe('local-agent: buildReportPayload disk scan', () => {
  async function writeSkill(baseDir: string, tool: string, dir: string, name: string, version?: string): Promise<void> {
    const skillDir = path.join(baseDir, `.${tool}`, 'skills', dir);
    await fse.ensureDir(skillDir);
    const fm = ['---', `name: ${name}`, ...(version ? [`version: ${version}`] : []), '---', '', '# skill'].join('\n');
    await fse.writeFile(path.join(skillDir, 'SKILL.md'), fm);
  }

  async function writeRule(baseDir: string, tool: string, slug: string): Promise<void> {
    const rulesDir = path.join(baseDir, `.${tool}`, 'rules');
    await fse.ensureDir(rulesDir);
    await fse.writeFile(path.join(rulesDir, `${slug}.md`), '# rule');
  }

  it('scans user-level skills/rules from disk, leaves instance empty, derives source from manifest', async () => {
    await setupConfig();
    // Manifest records one slug → that one is `enterprise`, the rest `local`.
    const manifestDir = path.join(tmpDir, '.teamai', 'local-agent');
    await fse.writeJson(path.join(manifestDir, 'manifest.json'), {
      scopes: { instance: { skills: { 'known-skill': { slug: 'known-skill', installed_at: 'x' } }, rules: {}, claudemd: {} } },
    });
    // User-level resources on disk (~/.codebuddy under mocked HOME=tmpDir).
    await writeSkill(tmpDir, 'codebuddy', 'known-skill', 'known-skill', '1.0.0');
    await writeSkill(tmpDir, 'codebuddy', 'local-skill', 'local-skill');
    await writeRule(tmpDir, 'codebuddy', 'my-rule');

    const { buildReportPayload, loadLocalAgentConfig } = await import('../local-agent.js');
    const config = await loadLocalAgentConfig();
    const payload = await buildReportPayload(config!, { tool: 'codebuddy' }) as {
      skills?: unknown[];
      rules?: unknown[];
      user_level: { skills: Array<{ slug: string; source: string; version?: string }>; rules: Array<{ slug: string }> };
    };

    // Instance level is omitted entirely (phase-1 legacy) — not sent as [] so
    // the server's full-sync semantics don't wipe instance resources.
    expect(payload.skills).toBeUndefined();
    expect(payload.rules).toBeUndefined();

    // User level scanned from disk.
    const userSkills = payload.user_level.skills;
    expect(userSkills.map((s) => s.slug).sort()).toEqual(['known-skill', 'local-skill']);
    expect(userSkills.find((s) => s.slug === 'known-skill')?.source).toBe('enterprise');
    expect(userSkills.find((s) => s.slug === 'local-skill')?.source).toBe('local');
    expect(userSkills.find((s) => s.slug === 'known-skill')?.version).toBe('1.0.0');
    expect(payload.user_level.rules.map((r) => r.slug)).toEqual(['my-rule']);
  });

  it('reports enterprise skills using the manifest slug and version when SKILL.md differs or omits version', async () => {
    await setupConfig();
    const manifestDir = path.join(tmpDir, '.teamai', 'local-agent');
    await fse.writeJson(path.join(manifestDir, 'manifest.json'), {
      scopes: {
        user: {
          skills: {
            'admin-distributed-skill-1796877849': {
              slug: 'admin-distributed-skill-1796877849',
              version: '2.0.0',
              display_name: 'Admin Distributed Skill',
              source: 'enterprise',
              installed_at: '2026-12-14T08:00:00.000Z',
              tools: ['codebuddy'],
            },
            'skill-creator': {
              slug: 'skill-creator',
              version: '1.0.0',
              display_name: 'skill-creator',
              source: 'enterprise',
              installed_at: '2026-12-14T08:00:00.000Z',
              tools: ['codebuddy'],
            },
            'server-slug-xyz': {
              slug: 'server-slug-xyz',
              version: '3.1.0',
              display_name: 'my-real-skill-name',
              dir_name: 'my-real-skill-name',
              source: 'enterprise',
              installed_at: '2026-12-14T08:00:00.000Z',
              tools: ['codebuddy'],
            },
          },
          rules: {},
          claudemd: {},
        },
      },
    });
    // Unsafe SKILL.md name kept the server slug as dir; SKILL.md has no version.
    await writeSkill(tmpDir, 'codebuddy', 'admin-distributed-skill-1796877849', 'Admin Distributed Skill');
    // Same slug and name, but SKILL.md omits version.
    await writeSkill(tmpDir, 'codebuddy', 'skill-creator', 'skill-creator');
    // Renamed dir_name from SKILL.md name, different from server slug.
    await writeSkill(tmpDir, 'codebuddy', 'my-real-skill-name', 'my-real-skill-name');

    const { buildReportPayload, loadLocalAgentConfig } = await import('../local-agent.js');
    const config = await loadLocalAgentConfig();
    const payload = await buildReportPayload(config!, { tool: 'codebuddy' });

    expect(payload.user_level.skills).toEqual([
      {
        slug: 'admin-distributed-skill-1796877849',
        version: '2.0.0',
        display_name: 'Admin Distributed Skill',
        source: 'enterprise',
      },
      {
        slug: 'server-slug-xyz',
        version: '3.1.0',
        display_name: 'my-real-skill-name',
        source: 'enterprise',
      },
      {
        slug: 'skill-creator',
        version: '1.0.0',
        display_name: 'skill-creator',
        source: 'enterprise',
      },
    ]);
  });

  it('scans user-level resources from COPILOT_HOME for copilot, not from HOME/.github', async () => {
    await setupConfig();
    const manifestDir = path.join(tmpDir, '.teamai', 'local-agent');
    await fse.writeJson(path.join(manifestDir, 'manifest.json'), {
      scopes: { instance: { skills: { 'known-skill': { slug: 'known-skill', installed_at: 'x' } }, rules: {}, claudemd: {} } },
    });

    // Copilot relocates its whole user customization root when COPILOT_HOME is
    // set, and its user scope is `skills`/`instructions` under that root — not
    // the project-scope `.github/...` layout.
    const copilotHome = path.join(tmpDir, 'copilot-home');
    process.env.COPILOT_HOME = copilotHome;

    const skillDir = path.join(copilotHome, 'skills', 'known-skill');
    await fse.ensureDir(skillDir);
    await fse.writeFile(
      path.join(skillDir, 'SKILL.md'),
      ['---', 'name: known-skill', 'version: 1.0.0', '---', '', '# skill'].join('\n'),
    );
    const rulesDir = path.join(copilotHome, 'instructions');
    await fse.ensureDir(rulesDir);
    await fse.writeFile(path.join(rulesDir, 'my-rule.instructions.md'), '# rule');

    const { buildReportPayload, loadLocalAgentConfig } = await import('../local-agent.js');
    const config = await loadLocalAgentConfig();
    const payload = await buildReportPayload(config!, { tool: 'copilot' }) as {
      user_level: { skills?: Array<{ slug: string; source: string }>; rules?: Array<{ slug: string }> };
    };

    expect(payload.user_level.skills?.map((s) => s.slug)).toEqual(['known-skill']);
    expect(payload.user_level.skills?.[0]?.source).toBe('enterprise');
    expect(payload.user_level.rules?.map((r) => r.slug)).toEqual(['my-rule']);
  });

  it('scans user-level skills where a moved home puts them: HERMES_HOME, not ~/.hermes', async () => {
    await setupConfig();
    const hermesHome = path.join(tmpDir, 'hermes-home');
    vi.stubEnv('HERMES_HOME', hermesHome);
    try {
      await writeSkill(tmpDir, 'hermes', 'default-skill', 'default-skill');
      const skillDir = path.join(hermesHome, 'skills', 'moved-skill');
      await fse.ensureDir(skillDir);
      await fse.writeFile(path.join(skillDir, 'SKILL.md'), ['---', 'name: moved-skill', '---', '', '# skill'].join('\n'));

      const { buildReportPayload, loadLocalAgentConfig } = await import('../local-agent.js');
      const config = await loadLocalAgentConfig();
      if (!config) throw new Error('expected the local-agent config setupConfig wrote');
      const payload = await buildReportPayload(config, { tool: 'hermes' }) as { user_level: { skills?: Array<{ slug: string }> } };

      expect(payload.user_level.skills?.map((s) => s.slug)).toEqual(['moved-skill']);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('reports rule files, claudemd prompts and agent hooks with their kinds', async () => {
    await setupConfig();
    const manifestDir = path.join(tmpDir, '.teamai', 'local-agent');
    await fse.writeJson(path.join(manifestDir, 'manifest.json'), {
      scopes: {
        user: {
          skills: {},
          rules: { 'disk-rule': { slug: 'disk-rule', version: '1.2.0', display_name: 'Disk Rule', installed_at: 'x', tools: ['codebuddy'] } },
          claudemd: { 'prompt-a': { slug: 'prompt-a', version: '3.0.0', display_name: 'Prompt A', installed_at: 'x', tools: ['codebuddy'] } },
        },
      },
    });
    await fse.writeJson(path.join(manifestDir, 'agent-hooks.json'), {
      'hook-a': { tool: 'codebuddy', event: 'PreToolUse', command: 'echo hi' },
    });
    await writeRule(tmpDir, 'codebuddy', 'disk-rule');
    // A leftover file of the same name must not turn a prompt or a hook into a rule.
    await writeRule(tmpDir, 'codebuddy', 'prompt-a');
    await writeRule(tmpDir, 'codebuddy', 'hook-a');

    const { buildReportPayload, loadLocalAgentConfig } = await import('../local-agent.js');
    const config = await loadLocalAgentConfig();
    const payload = await buildReportPayload(config!, { tool: 'codebuddy' }) as {
      user_level: { rules?: Array<{ slug: string; rule_type: string; source: string; version?: string }> };
    };

    expect(payload.user_level.rules).toEqual([
      { slug: 'disk-rule', version: '1.2.0', display_name: 'Disk Rule', source: 'enterprise', rule_type: 'rule' },
      { slug: 'hook-a', display_name: 'hook-a', source: 'enterprise', rule_type: 'hook' },
      { slug: 'prompt-a', version: '3.0.0', display_name: 'Prompt A', source: 'enterprise', rule_type: 'prompt' },
    ]);
  });

  it('does not report another tool\'s or another scope\'s rules', async () => {
    const { execFileSync: gitExecFileSync } = await import('node:child_process');
    const { realpathSync } = await import('node:fs');
    const projectDir = path.join(tmpDir, 'project');
    await fse.ensureDir(projectDir);
    gitExecFileSync('git', ['init', '-q'], { cwd: projectDir });
    const projectReal = realpathSync.native(projectDir);
    await setupConfig(enrolled(projectReal));

    const manifestDir = path.join(tmpDir, '.teamai', 'local-agent');
    await fse.writeJson(path.join(manifestDir, 'manifest.json'), {
      scopes: {
        user: {
          skills: {},
          rules: { 'codebuddy-rule': { slug: 'codebuddy-rule', installed_at: 'x', tools: ['codebuddy'] } },
          claudemd: {
            'codebuddy-prompt': { slug: 'codebuddy-prompt', installed_at: 'x', tools: ['codebuddy'] },
            'legacy-prompt': { slug: 'legacy-prompt', installed_at: 'x' },
          },
        },
        [`project:${projectReal}`]: {
          skills: {},
          rules: { 'project-rule': { slug: 'project-rule', installed_at: 'x', tools: ['codex'] } },
          claudemd: { 'project-prompt': { slug: 'project-prompt', installed_at: 'x', tools: ['codex'] } },
        },
      },
    });
    await fse.writeJson(path.join(manifestDir, 'agent-hooks.json'), {
      'other-hook': { tool: 'claude', event: 'SessionStart', command: 'echo hi' },
    });

    const { buildReportPayload, loadLocalAgentConfig } = await import('../local-agent.js');
    const config = await loadLocalAgentConfig();
    const payload = await buildReportPayload(config!, { tool: 'codex', cwd: projectDir }) as {
      user_level: { rules?: Array<{ slug: string }> };
      workspaces?: Array<{ path: string; rules?: Array<{ slug: string }> }>;
    };

    // No user-scope entry reached codex: another tool's rule and prompt, a
    // legacy prompt with no managed block, and another tool's hook.
    expect(payload.user_level.rules).toBeUndefined();
    // The project's own entries stay in the workspace, and the user level's
    // do not leak into it.
    const workspace = payload.workspaces?.find((w) => w.path === projectReal);
    expect(workspace?.rules?.map((rule) => rule.slug).sort()).toEqual(['project-prompt', 'project-rule']);
  });

  it('omits a version neither the manifest nor the hook records', async () => {
    await setupConfig();
    const manifestDir = path.join(tmpDir, '.teamai', 'local-agent');
    await fse.writeJson(path.join(manifestDir, 'manifest.json'), {
      scopes: {
        user: {
          skills: {},
          rules: { 'unversioned-rule': { slug: 'unversioned-rule', installed_at: 'x', tools: ['codebuddy'] } },
          claudemd: { 'unversioned-prompt': { slug: 'unversioned-prompt', installed_at: 'x', tools: ['codebuddy'] } },
        },
      },
    });
    await fse.writeJson(path.join(manifestDir, 'agent-hooks.json'), {
      'unversioned-hook': { tool: 'codebuddy', event: 'SessionStart', command: 'echo hi' },
    });
    await writeRule(tmpDir, 'codebuddy', 'unversioned-rule');

    const { buildReportPayload, loadLocalAgentConfig } = await import('../local-agent.js');
    const config = await loadLocalAgentConfig();
    const payload = await buildReportPayload(config!, { tool: 'codebuddy' }) as {
      user_level: { rules?: Array<{ slug: string; version?: string }> };
    };

    expect(payload.user_level.rules?.map((rule) => rule.slug)).toEqual([
      'unversioned-hook',
      'unversioned-prompt',
      'unversioned-rule',
    ]);
    for (const rule of payload.user_level.rules ?? []) expect(rule.version).toBeUndefined();
  });

  it('reports OpenClaw skills from each bound workspace and retains the default user inventory', async () => {
    const defaultWorkspace = path.join(tmpDir, 'default-openclaw');
    const wsA = path.join(tmpDir, 'workspace-a');
    const wsB = path.join(tmpDir, 'workspace-b');
    const nativeConfig = path.join(tmpDir, 'openclaw.json');
    vi.stubEnv('OPENCLAW_CONFIG_PATH', nativeConfig);
    try {
      await fse.writeJson(nativeConfig, { agents: { defaults: { workspace: defaultWorkspace } } });
      for (const [workspace, slug] of [[defaultWorkspace, 'user-skill'], [wsA, 'alice-skill'], [wsB, 'bob-skill']]) {
        const skillDir = path.join(workspace, 'skills', slug);
        await fse.ensureDir(skillDir);
        await fse.writeFile(path.join(skillDir, 'SKILL.md'), `---\nname: ${slug}\n---\n\n# Skill\n`);
      }
      await setupConfig({
        [wsA]: { projectId: 14, projectName: 'A', boundAt: 'x', ideType: 'openclaw' },
        [wsB]: { projectId: 26, projectName: 'B', boundAt: 'x', ideType: 'openclaw' },
      });
      const { buildReportPayload, loadLocalAgentConfig } = await import('../local-agent.js');
      const config = await loadLocalAgentConfig();
      if (!config) throw new Error('expected the local-agent config setupConfig wrote');
      const payload = await buildReportPayload(config, { tool: 'openclaw', cwd: wsA });

      expect(payload.user_level.skills?.map(({ slug }) => slug)).toEqual(['user-skill']);
      expect(payload.workspaces?.map(({ path: workspacePath, project_id, skills }) => [workspacePath, project_id, skills?.map(({ slug }) => slug)])).toEqual([
        [wsA, 14, ['alice-skill']],
        [wsB, 26, ['bob-skill']],
      ]);

      await fse.remove(path.join(wsB, 'skills', 'bob-skill'));
      const afterRemoval = await buildReportPayload(config, { tool: 'openclaw', cwd: wsA });

      expect(afterRemoval.workspaces?.find((workspace) => workspace.path === wsB)?.skills).toEqual([]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('reports the physical workspace of the native OpenClaw default agent', async () => {
    const repo = path.join(tmpDir, 'git-project');
    const nativeWorkspace = path.join(repo, 'native-workspace');
    const alias = path.join(tmpDir, 'alias-workspace');
    await fse.ensureDir(nativeWorkspace);
    execFileSync('git', ['init', '-q', repo]);
    await fse.ensureSymlink(nativeWorkspace, alias, 'junction');
    await setupConfig({
      [nativeWorkspace]: { projectId: 41, projectName: 'Native', boundAt: 'x', ideType: 'openclaw' },
    });
    const exec = await import('@teamai/shared/exec');
    const listing = vi.spyOn(exec, 'probeBinary').mockImplementation(async (_binary, args) => {
      if (args?.[0] !== 'agents') return '';

      return JSON.stringify([{ id: 'main', workspace: repo, isDefault: false }, { id: 'primary', workspace: alias, isDefault: true }]);
    });
    const { buildReportPayload, loadLocalAgentConfig } = await import('../local-agent.js');
    const config = await loadLocalAgentConfig();
    if (!config) throw new Error('expected local-agent config');
    const payload = await buildReportPayload(config, { tool: 'openclaw' });

    expect(payload).toHaveProperty('default_workspace', nativeWorkspace);
    expect(payload.workspaces?.map((workspace) => workspace.path)).toEqual([nativeWorkspace]);

    listing.mockResolvedValue(JSON.stringify([{ id: 'main', workspace: alias }]));
    expect(await buildReportPayload(config, { tool: 'openclaw' })).toHaveProperty('default_workspace', nativeWorkspace);

    listing.mockResolvedValue(JSON.stringify([{ id: 'main', workspace: alias, isDefault: false }]));
    expect(await buildReportPayload(config, { tool: 'openclaw' })).toHaveProperty('default_workspace', '');
    expect(await buildReportPayload(config, { tool: 'hermes' })).not.toHaveProperty('default_workspace');
  });
});

describe('local-agent: project MCP report is per-worktree (issue #374 P1-2C)', () => {
  it('reports only the current workspace\'s MCP records from the shared partition manifest', async () => {
    const { execFileSync: gitExecFileSync } = await import('node:child_process');
    const { realpathSync } = await import('node:fs');
    const { managedMcpWorkspaceId } = await import('../types.js');

    // Real git repo + linked worktree → same repoAnchor → same partition.
    const repo = realpathSync.native(await fse.mkdtemp(path.join(os.tmpdir(), 'teamai-la-wt-')));
    const git = (cwd: string, ...a: string[]) => gitExecFileSync('git', a, { cwd, stdio: 'pipe' });
    git(repo, 'init', '-q');
    git(repo, 'config', 'user.email', 't@e'); git(repo, 'config', 'user.name', 'T');
    git(repo, 'commit', '--allow-empty', '-q', '-m', 'init');
    const wtB = path.join(repo, '..', path.basename(repo) + '-wtB');
    git(repo, 'worktree', 'add', '-q', wtB, 'HEAD');
    const wtBReal = realpathSync.native(wtB);

    // Partition manifest (shared): A owns `a-only`, B owns `b-only`, each under
    // its own workspace-scoped key.
    const { projectDataHome } = await import('../utils/partition.js');
    const partition = projectDataHome(repo); // keyed on the shared anchor
    await fse.ensureDir(partition);
    // A project config in the partition makes detectProjectConfig resolve the
    // data home to this partition (both worktrees share it).
    const YAML = (await import('yaml')).default;
    await fse.writeFile(path.join(partition, 'config.yaml'), YAML.stringify({
      repo: { localPath: path.join(partition, 'team-repo'), remote: 'https://example.com/x.git', kind: 'git' },
      username: 'u', scope: 'project', projectRoot: repo, additionalRoles: [],
    }));
    await fse.writeJson(path.join(partition, 'managed-mcp.json'), {
      [`codebuddy:project:${managedMcpWorkspaceId(repo)}`]: [{ name: 'a-only', hash: 'h1' }],
      [`codebuddy:project:${managedMcpWorkspaceId(wtBReal)}`]: [{ name: 'b-only', hash: 'h2' }],
    });

    // config with a binding for worktree B so the report scans it.
    const configDir = path.join(tmpDir, '.teamai', 'local-agent');
    await fse.ensureDir(configDir);
    await fse.writeJson(path.join(configDir, 'config.json'), {
      endpoint: 'https://test.example.com/api', token: 't', localAgentId: 'id',
      createdAt: '2026-01-01T00:00:00.000Z',
      workspaceBindings: { [wtBReal]: { projectId: 1, projectName: 'p', ideType: 'codebuddy' } },
    });

    const { buildReportPayload, loadLocalAgentConfig } = await import('../local-agent.js');
    const config = await loadLocalAgentConfig();
    const payload = await buildReportPayload(config!, { tool: 'codebuddy', cwd: wtBReal }) as {
      workspaces?: Array<{ path: string; mcps?: Array<{ slug: string }> }>;
    };

    const wsB = payload.workspaces?.find((w) => w.path === wtBReal);
    expect(wsB).toBeDefined();
    const slugs = (wsB!.mcps ?? []).map((m) => m.slug);
    // B reports ONLY its own MCP — never A's, even though both live in the shared manifest.
    expect(slugs).toContain('b-only');
    expect(slugs).not.toContain('a-only');

    // Migration must be DURABLE: the first report migrated B's record out of the
    // shared file into B's per-worktree file. A SECOND report must still see it
    // (the pre-fix bug deleted the shared record without persisting the
    // destination, so the second report returned empty).
    const { managedMcpManifestPath } = await import('../types.js');
    expect(await fse.pathExists(managedMcpManifestPath(partition, wtBReal))).toBe(true);
    const payload2 = await buildReportPayload(config!, { tool: 'codebuddy', cwd: wtBReal }) as {
      workspaces?: Array<{ path: string; mcps?: Array<{ slug: string }> }>;
    };
    const wsB2 = payload2.workspaces?.find((w) => w.path === wtBReal);
    expect((wsB2!.mcps ?? []).map((m) => m.slug)).toContain('b-only');

    await fse.remove(repo).catch(() => {});
    await fse.remove(wtBReal).catch(() => {});
  });
});

describe('local-agent: local_agent_id derivation (per-tool install dir)', () => {
  it('derives the id from ~/.<tool>, matching the historical status-report口径', async () => {
    await setupConfig();
    const { buildReportPayload, loadLocalAgentConfig } = await import('../local-agent.js');
    const { deriveLocalAgentId, getMachineId } = await import('../machine-id.js');
    const config = await loadLocalAgentConfig();

    const payload = (await buildReportPayload(config!, { tool: 'codebuddy' })) as {
      local_agent_id: string;
    };

    // Expected = same deterministic algorithm, seeded with the tool's own dir
    // (~/.codebuddy), NOT the teamai home. This keeps the id byte-for-byte
    // identical to what the status-report path produced pre-upgrade.
    const expected = deriveLocalAgentId('codebuddy', getMachineId(), path.join(tmpDir, '.codebuddy'));
    expect(payload.local_agent_id).toBe(expected);
    // It must NOT be seeded with the teamai home (the drifted口径).
    const drifted = deriveLocalAgentId('codebuddy', getMachineId(), path.join(tmpDir, '.teamai', 'local-agent'));
    expect(payload.local_agent_id).not.toBe(drifted);
  });

  it('gives claude and codebuddy different ids on the same machine', async () => {
    await setupConfig();
    const { buildReportPayload, loadLocalAgentConfig } = await import('../local-agent.js');
    const config = await loadLocalAgentConfig();

    const claude = (await buildReportPayload(config!, { tool: 'claude' })) as { local_agent_id: string };
    const codebuddy = (await buildReportPayload(config!, { tool: 'codebuddy' })) as { local_agent_id: string };

    expect(claude.local_agent_id).not.toBe(codebuddy.local_agent_id);
  });

  it('honors TEAMAI_LOCAL_AGENT_ID override', async () => {
    await setupConfig();
    const prev = process.env.TEAMAI_LOCAL_AGENT_ID;
    process.env.TEAMAI_LOCAL_AGENT_ID = 'pinned-xyz';
    try {
      const { buildReportPayload, loadLocalAgentConfig } = await import('../local-agent.js');
      const config = await loadLocalAgentConfig();
      const payload = (await buildReportPayload(config!, { tool: 'codebuddy' })) as { local_agent_id: string };
      expect(payload.local_agent_id).toBe('pinned-xyz');
    } finally {
      if (prev === undefined) delete process.env.TEAMAI_LOCAL_AGENT_ID;
      else process.env.TEAMAI_LOCAL_AGENT_ID = prev;
    }
  });
});

describe('local-agent: bindCurrentProject --skip', () => {
  it('writes projectId 0 and __skipped__ marker to config', async () => {
    await setupConfig();
    // Create a git repo in tmpDir so resolveWorkspacePath works
    const projectDir = path.join(tmpDir, 'my-project');
    await fse.ensureDir(projectDir);
    const { execFileSync: gitExecFileSync } = await import('node:child_process');
    gitExecFileSync('git', ['init'], { cwd: projectDir, stdio: 'ignore' });

    const { bindCurrentProject } = await import('../local-agent.js');
    await bindCurrentProject({ skip: true, cwd: projectDir });

    const config = await fse.readJson(
      path.join(tmpDir, '.teamai', 'local-agent', 'config.json'),
    );
    // git rev-parse resolves symlinks (macOS /tmp -> /private/var/...)
    const realProjectDir = fse.realpathSync(projectDir);
    const binding = config.workspaceBindings[realProjectDir] ?? config.workspaceBindings[projectDir];
    expect(binding).toBeDefined();
    expect(binding.projectId).toBe(0);
    expect(binding.projectName).toBe('__skipped__');
    expect(binding.boundAt).toBeTruthy();
    const { log } = await import('@teamai/shared/log');
    expect(vi.mocked(log.info).mock.calls.map((call) => call.join(' ')).join('\n'))
      .toContain('Skipped binding; this workspace will not be prompted again.');
  });

  it('skips the whole project (main + all worktrees) when run from a worktree', async () => {
    await setupConfig();
    const mainDir = path.join(tmpDir, 'main-repo');
    const worktreeDir = path.join(tmpDir, 'linked-wt');
    await fse.ensureDir(mainDir);
    const { execFileSync: gitExecFileSync } = await import('node:child_process');
    const git = (args: string[], cwd: string) => gitExecFileSync('git', args, { cwd, stdio: 'ignore' });
    git(['init'], mainDir);
    git(['config', 'user.email', 'test@example.com'], mainDir);
    git(['config', 'user.name', 'test'], mainDir);
    git(['commit', '--allow-empty', '-m', 'init'], mainDir);
    git(['worktree', 'add', worktreeDir], mainDir);

    const { bindCurrentProject } = await import('../local-agent.js');
    // Skip from *inside the worktree*.
    await bindCurrentProject({ skip: true, cwd: worktreeDir });

    const config = await fse.readJson(path.join(tmpDir, '.teamai', 'local-agent', 'config.json'));
    const realMain = fse.realpathSync(mainDir);
    const realWt = fse.realpathSync(worktreeDir);
    // The skip decision is recorded on BOTH the main checkout (the shared
    // repoAnchor — so sibling worktrees inherit it) and this worktree.
    expect(config.workspaceBindings[realMain]?.projectName).toBe('__skipped__');
    expect(config.workspaceBindings[realWt]?.projectName).toBe('__skipped__');
  });
});

describe('local-agent: per-workspace enrollment', () => {
  const projectsOnly = () => vi.fn(async (url: string) => (url.includes('/api/projects/mine')
    ? new Response(JSON.stringify({ ok: true, projects: [{ id: 100, name: 'alpha' }] }))
    : new Response(JSON.stringify({ ok: true }))));

  async function gitDir(name: string): Promise<string> {
    const dir = path.join(tmpDir, name);
    await fse.ensureDir(dir);
    execFileSync('git', ['init', '-q'], { cwd: dir, stdio: 'ignore' });
    return dir;
  }

  // A silent skip is indistinguishable from a broken install, so the gate names
  // the way out — once per session, for every host (not just the buddy agents).
  it.each(['codebuddy', 'claude'])(
    'tells %s once per session to bind a workspace where bind-project never ran',
    async (tool) => {
      process.env.TEAMAI_BIND_PROMPT_ENABLED = '1';
      await setupConfig();
      const projectDir = await gitDir(`never-enrolled-${tool}`);
      const configFile = path.join(tmpDir, '.teamai', 'local-agent', 'config.json');
      const before = await fse.readFile(configFile, 'utf8');
      const fetchMock = projectsOnly();
      vi.stubGlobal('fetch', fetchMock);

      const sessionId = `${TEST_SESSION_ID}-${tool}`;
      const marker = path.join(os.tmpdir(), `teamai-unenrolled-${sessionId}`);
      const stdoutChunks: string[] = [];
      const origWrite = process.stdout.write;
      process.stdout.write = ((chunk: string | Buffer) => {
        stdoutChunks.push(typeof chunk === 'string' ? chunk : chunk.toString());
        return true;
      }) as typeof process.stdout.write;
      try {
        const { reportAndSyncLocalAgent } = await import('../local-agent.js');
        for (const type of ['session_start', 'prompt_submit'] as const) {
          const result = await reportAndSyncLocalAgent({
            cwd: projectDir,
            tool,
            event: { type, timestamp: new Date().toISOString(), sessionId, tool },
          });
          expect(result).toBe(true);
        }
      } finally {
        process.stdout.write = origWrite;
        await fse.remove(marker);
      }

      // Enrolling is `bind-project`'s job, not the gate's: user-level report runs, no binding is written.
      expect(fetchMock).toHaveBeenCalled();
      expect(await fse.readFile(configFile, 'utf8')).toBe(before);

      const notices = stdoutChunks.join('').split('\n').filter((line) => line.includes('hookSpecificOutput'));
      expect(notices).toHaveLength(1);
      const context = JSON.parse(notices[0]!).hookSpecificOutput.additionalContext as string;
      expect(context).toContain('teamai bind-project');
      expect(context).toContain(projectDir);
    },
  );

  it('bind-project without a TTY enrolls the workspace as pending, and keeps an existing binding', async () => {
    await setupConfig();
    const projectDir = await gitDir('enroll-me');
    const boundDir = await gitDir('already-bound');
    const configFile = path.join(tmpDir, '.teamai', 'local-agent', 'config.json');
    const stored = await fse.readJson(configFile);
    stored.workspaceBindings[boundDir] = { projectId: 7, projectName: 'seven', boundAt: '2026-01-01T00:00:00.000Z' };
    await fse.writeJson(configFile, stored);
    Object.defineProperty(process.stdin, 'isTTY', { value: false, configurable: true });
    vi.stubGlobal('fetch', projectsOnly());

    const { bindCurrentProject } = await import('../local-agent.js');
    await bindCurrentProject({ cwd: projectDir });
    await bindCurrentProject({ cwd: boundDir });

    const config = await fse.readJson(configFile);
    expect(config.workspaceBindings[projectDir]).toMatchObject({ projectId: 0, projectName: '__pending__' });
    expect(config.workspaceBindings[boundDir]).toMatchObject({ projectId: 7, projectName: 'seven' });
  });

  it('bind-project without a TTY lists the account projects instead of hiding them', async () => {
    await setupConfig();
    const projectDir = await gitDir('list-my-projects');
    vi.stubGlobal('fetch', projectsOnly());
    Object.defineProperty(process.stdin, 'isTTY', { value: false, configurable: true });

    const { bindCurrentProject } = await import('../local-agent.js');
    const { log } = await import('@teamai/shared/log');
    vi.mocked(log.info).mockClear();
    await bindCurrentProject({ cwd: projectDir });

    const output = vi.mocked(log.info).mock.calls.map((call) => call.join(' ')).join('\n');
    expect(output).toContain('Available projects:');
    expect(output).toContain('alpha');
    expect(output).toContain('[id=100]');
    expect(output).toContain('No project bound.');
  });

  it('reports a skipped workspace with project_id 0 and prompts no more', async () => {
    process.env.TEAMAI_BIND_PROMPT_ENABLED = '1';
    const projectDir = path.join(tmpDir, 'skipped-but-enrolled');
    await setupConfig({ [projectDir]: { projectId: 0, projectName: '__skipped__', boundAt: '2026-01-01T00:00:00.000Z' } });
    await gitDir('skipped-but-enrolled');
    const reports: Array<{ workspaces?: Array<{ path: string; project_id?: number }> }> = [];
    const fetchMock = vi.fn(async (url: string, init?: { body?: string }) => {
      if (url.includes('/local-agent/report')) reports.push(JSON.parse(init?.body ?? '{}'));
      return new Response(JSON.stringify({ ok: true }));
    });
    vi.stubGlobal('fetch', fetchMock);

    const { reportAndSyncLocalAgent } = await import('../local-agent.js');
    const result = await reportAndSyncLocalAgent({
      cwd: projectDir,
      tool: 'codebuddy',
      event: { type: 'session_start', timestamp: new Date().toISOString(), sessionId: TEST_SESSION_ID, tool: 'codebuddy' },
    });

    expect(result).toBe(true);
    expect(reports[0]?.workspaces).toEqual([expect.objectContaining({ path: projectDir, project_id: 0 })]);
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes('/api/projects/mine'))).toBe(false);
  });

  it('syncs a prompt without reporting the inventory, and a session start still reports', async () => {
    const projectDir = path.join(tmpDir, 'prompt-sync-only');
    await fse.ensureDir(projectDir);
    const canonical = fs.realpathSync.native(projectDir);
    await setupConfig({
      [canonical]: { projectId: 1, projectName: 'one', boundAt: '2026-01-01T00:00:00.000Z', ideType: 'claude' },
    });
    const calls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      calls.push(new URL(String(url)).pathname);
      return new Response(JSON.stringify({ ok: true, instance_id: 'local-claude-test' }));
    }));
    const { reportAndSyncLocalAgent } = await import('../local-agent.js');
    const event = (type: 'prompt_submit' | 'session_start') => ({
      type, timestamp: new Date().toISOString(), sessionId: TEST_SESSION_ID, tool: 'claude' as const,
    });

    const prompted = await reportAndSyncLocalAgent({ cwd: canonical, tool: 'claude', event: event('prompt_submit') });

    expect(prompted).toBe(true);
    expect(calls.some((pathname) => pathname.includes('/local-agent/report'))).toBe(false);
    expect(calls.some((pathname) => pathname.includes('/local-agent/sync'))).toBe(true);

    calls.length = 0;
    const started = await reportAndSyncLocalAgent({ cwd: canonical, tool: 'claude', event: event('session_start') });

    expect(started).toBe(true);
    expect(calls.some((pathname) => pathname.includes('/local-agent/report'))).toBe(true);
    expect(calls.some((pathname) => pathname.includes('/local-agent/sync'))).toBe(true);
  });

  it('keeps syncing a workspace an earlier release delivered to, enrolling it as pending', async () => {
    await setupConfig();
    const projectDir = await gitDir('delivered-before-upgrade');
    const agentHome = path.join(tmpDir, '.teamai', 'local-agent');
    await fse.writeJson(path.join(agentHome, 'manifest.json'), {
      scopes: { [`project:${projectDir}`]: { skills: { old: { slug: 'old', installed_at: 'x' } }, rules: {}, claudemd: {} } },
    });
    const synced: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url.includes('/local-agent/sync')) synced.push(url);
      return new Response(JSON.stringify({ ok: true }));
    }));

    const { reportAndSyncLocalAgent } = await import('../local-agent.js');
    const result = await reportAndSyncLocalAgent({
      cwd: projectDir,
      tool: 'claude',
      event: { type: 'session_start', timestamp: new Date().toISOString(), sessionId: TEST_SESSION_ID, tool: 'claude' },
    });

    expect(result).toBe(true);
    expect(synced).toHaveLength(1);
    const config = await fse.readJson(path.join(agentHome, 'config.json'));
    expect(config.workspaceBindings[projectDir]).toMatchObject({ projectId: 0, projectName: '__pending__' });
  });

  it('skips project commands targeting an unenrolled workspace even from an enrolled session', async () => {
    const sessionDir = await gitDir('enrolled-session');
    const targetDir = await gitDir('unenrolled-target');
    await setupConfig(enrolled(sessionDir));
    const command = (id: number, ws: string) => ({
      id, type: 'install_rule', rule_slug: `rule-${id}`, rule_version: '1.0.0',
      download_url: `http://127.0.0.1:42100/rule-${id}.md`, scope: 'workspace', workspace_path: ws,
    });
    const acks: Array<Record<string, unknown>> = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string | URL, init?: { body?: string }) => {
      const text = String(url);
      if (text.endsWith('.md')) return new Response('# rule\n');
      if (text.includes('/local-agent/sync')) return new Response(JSON.stringify({ ok: true, cmds: [command(1, targetDir), command(2, sessionDir)] }));
      if (text.includes('/commands/ack')) acks.push(JSON.parse(init?.body ?? '{}'));
      return new Response(JSON.stringify({ ok: true }));
    }));

    const { reportAndSyncLocalAgent } = await import('../local-agent.js');
    await reportAndSyncLocalAgent({ cwd: sessionDir, tool: 'claude', status: 'running' });

    expect(await fse.pathExists(path.join(targetDir, '.claude/rules/rule-1.md'))).toBe(false);
    expect(await fse.pathExists(path.join(sessionDir, '.claude/rules/rule-2.md'))).toBe(true);
    expect(acks.map((ack) => ack.id)).toEqual([2]);
  });

  it('adds no cached instructions in a workspace the agent does not serve', async () => {
    await setupConfig();
    const projectDir = await gitDir('cached-not-enrolled');
    const { resolveDataHomeForScope } = await import('../config.js');
    const { managedMcpWorkspaceId } = await import('../types.js');
    const cache = path.join(await resolveDataHomeForScope('project', projectDir), 'workspaces', managedMcpWorkspaceId(projectDir), 'local-agent', 'resources', 'claudemd');
    await fse.outputFile(path.join(cache, 'prompt.md'), 'CACHED-PROMPT');
    const { localAgentInstructionText } = await import('../local-agent.js');

    expect(await localAgentInstructionText(projectDir, 'pi')).toBe('');
    await setupConfig(enrolled(projectDir));
    expect(await localAgentInstructionText(projectDir, 'pi')).toContain('CACHED-PROMPT');
  });
});

describe('local-agent: emitBindingHint via reportAndSyncLocalAgent', () => {
  it('outputs hookSpecificOutput with choices when project is unbound', async () => {
    process.env.TEAMAI_BIND_PROMPT_ENABLED = '1';
    const projectDir = path.join(tmpDir, 'unbound-project');
    await setupConfig(enrolled(projectDir));
    await fse.ensureDir(projectDir);
    const { execFileSync: gitExecFileSync } = await import('node:child_process');
    gitExecFileSync('git', ['init'], { cwd: projectDir, stdio: 'ignore' });

    // Mock global fetch to handle /api/projects/mine and /api/local-agent/report
    const fetchMock = vi.fn(async (url: string) => {
      if (url.includes('/api/projects/mine')) {
        return new Response(JSON.stringify({
          ok: true,
          projects: [
            { id: 100, name: 'alpha' },
            { id: 200, name: 'beta' },
          ],
        }));
      }
      // report/sync — just return ok
      return new Response(JSON.stringify({ ok: true }));
    });
    vi.stubGlobal('fetch', fetchMock);

    // Capture stdout
    const stdoutChunks: string[] = [];
    const origWrite = process.stdout.write;
    process.stdout.write = ((chunk: string | Buffer) => {
      stdoutChunks.push(typeof chunk === 'string' ? chunk : chunk.toString());
      return true;
    }) as typeof process.stdout.write;

    try {
      const { reportAndSyncLocalAgent } = await import('../local-agent.js');
      await reportAndSyncLocalAgent({
        cwd: projectDir,
        tool: 'codebuddy',
        event: { type: 'prompt_submit', timestamp: new Date().toISOString(), sessionId: TEST_SESSION_ID, tool: 'codebuddy' },
      });
    } finally {
      process.stdout.write = origWrite;
    }

    const output = stdoutChunks.join('');
    expect(output).toContain('hookSpecificOutput');

    const parsed = JSON.parse(output.trim().split('\n').find((l) => l.includes('hookSpecificOutput'))!);
    const ctx = parsed.hookSpecificOutput.additionalContext;
    expect(ctx).toContain('[ClawPro project binding]');
    expect(ctx).toContain('This workspace is not bound to a ClawPro project.');
    expect(ctx).toContain('Bind to the "alpha" project');
    expect(ctx).toContain('Bind to the "beta" project');
    expect(ctx).toContain('Do not bind, and do not ask again');
    expect(ctx).toContain('teamai bind-project --project-id 100');
    expect(ctx).toContain('teamai bind-project --project-id 200');
    expect(ctx).toContain('teamai bind-project --skip');
  });

  // ClawPro project binding only backs CodeBuddy/WorkBuddy, so every other host
  // must stay silent — and must not even fetch projects (no git/network work).
  it.each(['claude', 'cursor'])(
    'does NOT emit hint for non-buddy agent %s (and skips project fetch)',
    async (tool) => {
      process.env.TEAMAI_BIND_PROMPT_ENABLED = '1';
      await setupConfig();
      const projectDir = path.join(tmpDir, `non-buddy-${tool}`);
      await fse.ensureDir(projectDir);
      const { execFileSync: gitExecFileSync } = await import('node:child_process');
      gitExecFileSync('git', ['init'], { cwd: projectDir, stdio: 'ignore' });

      const fetchMock = vi.fn(async (url: string) => {
        if (url.includes('/api/projects/mine')) {
          return new Response(JSON.stringify({ ok: true, projects: [{ id: 100, name: 'alpha' }] }));
        }
        return new Response(JSON.stringify({ ok: true }));
      });
      vi.stubGlobal('fetch', fetchMock);

      const stdoutChunks: string[] = [];
      const origWrite = process.stdout.write;
      process.stdout.write = ((chunk: string | Buffer) => {
        stdoutChunks.push(typeof chunk === 'string' ? chunk : chunk.toString());
        return true;
      }) as typeof process.stdout.write;

      try {
        const { reportAndSyncLocalAgent } = await import('../local-agent.js');
        await reportAndSyncLocalAgent({
          cwd: projectDir,
          tool,
          event: { type: 'prompt_submit', timestamp: new Date().toISOString(), sessionId: `sid-${tool}`, tool },
        });
      } finally {
        process.stdout.write = origWrite;
      }

      expect(stdoutChunks.join('')).not.toContain('ClawPro project binding');
      // The gate short-circuits before fetchUserProjects, so /projects/mine is never hit.
      expect(fetchMock.mock.calls.some(([url]) => String(url).includes('/api/projects/mine'))).toBe(false);
    },
  );

  it('does NOT emit hint when TEAMAI_BIND_PROMPT_ENABLED is explicitly disabled', async () => {
    // Explicitly disable the bind prompt via TEAMAI_BIND_PROMPT_ENABLED=0.
    process.env.TEAMAI_BIND_PROMPT_ENABLED = '0';
    await setupConfig();
    const projectDir = path.join(tmpDir, 'disabled-project');
    await fse.ensureDir(projectDir);
    const { execFileSync: gitExecFileSync } = await import('node:child_process');
    gitExecFileSync('git', ['init'], { cwd: projectDir, stdio: 'ignore' });

    const fetchMock = vi.fn(async (_url: string) => new Response(JSON.stringify({ ok: true })));
    vi.stubGlobal('fetch', fetchMock);

    const stdoutChunks: string[] = [];
    const origWrite = process.stdout.write;
    process.stdout.write = ((chunk: string | Buffer) => {
      stdoutChunks.push(typeof chunk === 'string' ? chunk : chunk.toString());
      return true;
    }) as typeof process.stdout.write;

    try {
      const { reportAndSyncLocalAgent } = await import('../local-agent.js');
      await reportAndSyncLocalAgent({
        cwd: projectDir,
        tool: 'codebuddy',
        event: { type: 'prompt_submit', timestamp: new Date().toISOString(), sessionId: TEST_SESSION_ID, tool: 'codebuddy' },
      });
    } finally {
      process.stdout.write = origWrite;
    }

    const output = stdoutChunks.join('');
    expect(output).not.toContain('hookSpecificOutput');
    // user-groups must not even be fetched when the prompt is disabled
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes('/api/user-groups/mine'))).toBe(false);
  });

  it('does NOT emit hint when project is already bound', async () => {
    process.env.TEAMAI_BIND_PROMPT_ENABLED = '1';
    const projectDir = path.join(tmpDir, 'bound-project');
    await fse.ensureDir(projectDir);
    const { execFileSync: gitExecFileSync } = await import('node:child_process');
    gitExecFileSync('git', ['init'], { cwd: projectDir, stdio: 'ignore' });

    await setupConfig({
      [projectDir]: { projectId: 1, projectName: 'existing', boundAt: '2026-01-01T00:00:00.000Z' },
    });

    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ ok: true })));
    vi.stubGlobal('fetch', fetchMock);

    const stdoutChunks: string[] = [];
    const origWrite = process.stdout.write;
    process.stdout.write = ((chunk: string | Buffer) => {
      stdoutChunks.push(typeof chunk === 'string' ? chunk : chunk.toString());
      return true;
    }) as typeof process.stdout.write;

    try {
      const { reportAndSyncLocalAgent } = await import('../local-agent.js');
      await reportAndSyncLocalAgent({
        cwd: projectDir,
        tool: 'codebuddy',
        event: { type: 'prompt_submit', timestamp: new Date().toISOString(), sessionId: TEST_SESSION_ID, tool: 'codebuddy' },
      });
    } finally {
      process.stdout.write = origWrite;
    }

    const output = stdoutChunks.join('');
    expect(output).not.toContain('hookSpecificOutput');
  });

  it('does NOT emit hint when project is skipped (projectId 0)', async () => {
    process.env.TEAMAI_BIND_PROMPT_ENABLED = '1';
    const projectDir = path.join(tmpDir, 'skipped-project');
    await fse.ensureDir(projectDir);
    const { execFileSync: gitExecFileSync } = await import('node:child_process');
    gitExecFileSync('git', ['init'], { cwd: projectDir, stdio: 'ignore' });

    await setupConfig({
      [projectDir]: { projectId: 0, projectName: '__skipped__', boundAt: '2026-01-01T00:00:00.000Z' },
    });

    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ ok: true })));
    vi.stubGlobal('fetch', fetchMock);

    const stdoutChunks: string[] = [];
    const origWrite = process.stdout.write;
    process.stdout.write = ((chunk: string | Buffer) => {
      stdoutChunks.push(typeof chunk === 'string' ? chunk : chunk.toString());
      return true;
    }) as typeof process.stdout.write;

    try {
      const { reportAndSyncLocalAgent } = await import('../local-agent.js');
      await reportAndSyncLocalAgent({
        cwd: projectDir,
        tool: 'codebuddy',
        event: { type: 'prompt_submit', timestamp: new Date().toISOString(), sessionId: TEST_SESSION_ID, tool: 'codebuddy' },
      });
    } finally {
      process.stdout.write = origWrite;
    }

    const output = stdoutChunks.join('');
    expect(output).not.toContain('hookSpecificOutput');
  });

  it('does NOT emit hint for WorkBuddy ephemeral task directories', async () => {
    process.env.TEAMAI_BIND_PROMPT_ENABLED = '1';
    await setupConfig();

    // Create a WorkBuddy ephemeral task directory (not a git repo)
    const ephemeralDir = path.join(tmpDir, 'WorkBuddy', '2026-07-31-16-04-39');
    await fse.ensureDir(ephemeralDir);

    const fetchMock = vi.fn(async (url: string) => {
      if (url.includes('/api/projects/mine')) {
        return new Response(JSON.stringify({ ok: true, projects: [{ id: 1, name: 'proj' }] }));
      }
      return new Response(JSON.stringify({ ok: true }));
    });
    vi.stubGlobal('fetch', fetchMock);

    const stdoutChunks: string[] = [];
    const origWrite = process.stdout.write;
    process.stdout.write = ((chunk: string | Buffer) => {
      stdoutChunks.push(typeof chunk === 'string' ? chunk : chunk.toString());
      return true;
    }) as typeof process.stdout.write;

    try {
      const { reportAndSyncLocalAgent } = await import('../local-agent.js');
      await reportAndSyncLocalAgent({
        cwd: ephemeralDir,
        tool: 'workbuddy',
        event: { type: 'prompt_submit', timestamp: new Date().toISOString(), sessionId: TEST_SESSION_ID, tool: 'workbuddy' },
      });
    } finally {
      process.stdout.write = origWrite;
    }

    const output = stdoutChunks.join('');
    expect(output).not.toContain('hookSpecificOutput');
    expect(output).not.toContain('ClawPro project binding');
  });

  it('emits hint only once per sessionId', async () => {
    process.env.TEAMAI_BIND_PROMPT_ENABLED = '1';
    const projectDir = path.join(tmpDir, 'dedup-project');
    await setupConfig(enrolled(projectDir));
    await fse.ensureDir(projectDir);
    const { execFileSync: gitExecFileSync } = await import('node:child_process');
    gitExecFileSync('git', ['init'], { cwd: projectDir, stdio: 'ignore' });

    const fetchMock = vi.fn(async (url: string) => {
      if (url.includes('/api/projects/mine')) {
        return new Response(JSON.stringify({ ok: true, projects: [{ id: 1, name: 'proj' }] }));
      }
      return new Response(JSON.stringify({ ok: true }));
    });
    vi.stubGlobal('fetch', fetchMock);

    const allOutput: string[] = [];
    const origWrite = process.stdout.write;
    process.stdout.write = ((chunk: string | Buffer) => {
      allOutput.push(typeof chunk === 'string' ? chunk : chunk.toString());
      return true;
    }) as typeof process.stdout.write;

    try {
      const { reportAndSyncLocalAgent } = await import('../local-agent.js');
      const makeEvent = () => ({
        type: 'prompt_submit' as const,
        timestamp: new Date().toISOString(),
        sessionId: TEST_SESSION_ID,
        tool: 'codebuddy',
      });

      // First call — should emit hint
      await reportAndSyncLocalAgent({ cwd: projectDir, tool: 'codebuddy', event: makeEvent() });
      const firstOutput = allOutput.join('');
      expect(firstOutput).toContain('ClawPro project binding');

      // Second call with same sessionId — should NOT emit hint
      allOutput.length = 0;
      await reportAndSyncLocalAgent({ cwd: projectDir, tool: 'codebuddy', event: makeEvent() });
      const secondOutput = allOutput.join('');
      expect(secondOutput).not.toContain('ClawPro project binding');
    } finally {
      process.stdout.write = origWrite;
    }
  });

  it('re-emits the hint for a PID-derived sessionId once its marker TTL expires', async () => {
    process.env.TEAMAI_BIND_PROMPT_ENABLED = '1';
    const projectDir = path.join(tmpDir, 'derived-id-project');
    await setupConfig(enrolled(projectDir));
    await fse.ensureDir(projectDir);
    const { execFileSync: gitExecFileSync } = await import('node:child_process');
    gitExecFileSync('git', ['init'], { cwd: projectDir, stdio: 'ignore' });

    const fetchMock = vi.fn(async (url: string) => {
      if (url.includes('/api/projects/mine')) {
        return new Response(JSON.stringify({ ok: true, projects: [{ id: 1, name: 'proj' }] }));
      }
      return new Response(JSON.stringify({ ok: true }));
    });
    vi.stubGlobal('fetch', fetchMock);

    const stdoutChunks: string[] = [];
    const origWrite = process.stdout.write;
    process.stdout.write = ((chunk: string | Buffer) => {
      stdoutChunks.push(typeof chunk === 'string' ? chunk : chunk.toString());
      return true;
    }) as typeof process.stdout.write;

    // A host that omits session_id gets a PID fallback key that repeats across
    // chats in the same IDE instance; the hint must come back in later chats.
    const derivedId = 'pid-999999-ws1';
    const marker = path.join(os.tmpdir(), `teamai-bind-hint-${derivedId}`);
    const makeEvent = () => ({
      type: 'prompt_submit' as const,
      timestamp: new Date().toISOString(),
      sessionId: derivedId,
      tool: 'codebuddy',
    });

    try {
      const { reportAndSyncLocalAgent } = await import('../local-agent.js');
      await reportAndSyncLocalAgent({ cwd: projectDir, tool: 'codebuddy', event: makeEvent() });
      expect(stdoutChunks.join('')).toContain('ClawPro project binding');

      stdoutChunks.length = 0;
      await reportAndSyncLocalAgent({ cwd: projectDir, tool: 'codebuddy', event: makeEvent() });
      expect(stdoutChunks.join('')).not.toContain('ClawPro project binding');

      // TTL expired → the next chat is prompted again.
      stdoutChunks.length = 0;
      await fse.writeFile(marker, String(Date.now() - 11 * 60 * 1000));
      await reportAndSyncLocalAgent({ cwd: projectDir, tool: 'codebuddy', event: makeEvent() });
      expect(stdoutChunks.join('')).toContain('ClawPro project binding');
    } finally {
      process.stdout.write = origWrite;
      await fse.remove(marker);
    }
  });

  it('session_start with unbound workspace emits stdout hint instead of blocking on TTY prompt', async () => {
    process.env.TEAMAI_BIND_PROMPT_ENABLED = '1';
    const projectDir = path.join(tmpDir, 'session-start-project');
    await setupConfig(enrolled(projectDir));
    await fse.ensureDir(projectDir);
    const { execFileSync: gitExecFileSync } = await import('node:child_process');
    gitExecFileSync('git', ['init'], { cwd: projectDir, stdio: 'ignore' });

    // Guarantee non-TTY so askViaTty returns null immediately (no /dev/tty open).
    Object.defineProperty(process.stdin, 'isTTY', { value: false, configurable: true });

    const fetchMock = vi.fn(async (url: string) => {
      if (url.includes('/api/projects/mine')) {
        return new Response(JSON.stringify({
          ok: true,
          projects: [
            { id: 100, name: 'alpha' },
            { id: 200, name: 'beta' },
          ],
        }));
      }
      return new Response(JSON.stringify({ ok: true }));
    });
    vi.stubGlobal('fetch', fetchMock);

    const stdoutChunks: string[] = [];
    const origWrite = process.stdout.write;
    process.stdout.write = ((chunk: string | Buffer) => {
      stdoutChunks.push(typeof chunk === 'string' ? chunk : chunk.toString());
      return true;
    }) as typeof process.stdout.write;

    try {
      const { reportAndSyncLocalAgent } = await import('../local-agent.js');
      // Assertion 1: call resolves without hanging (no /dev/tty readline block).
      const promise = reportAndSyncLocalAgent({
        cwd: projectDir,
        tool: 'codebuddy',
        event: {
          type: 'session_start',
          timestamp: new Date().toISOString(),
          sessionId: TEST_SESSION_ID,
          tool: 'codebuddy',
        },
      });
      await expect(promise).resolves.not.toThrow();
    } finally {
      process.stdout.write = origWrite;
    }

    const output = stdoutChunks.join('');
    // Assertion 2: stdout contains hookSpecificOutput (the ensureWorkspaceBinding fallback path).
    expect(output).toContain('hookSpecificOutput');

    // Assertion 3: additionalContext carries the unbound-workspace hint keywords.
    const parsed = JSON.parse(output.trim().split('\n').find((l) => l.includes('hookSpecificOutput'))!);
    const ctx = parsed.hookSpecificOutput.additionalContext as string;
    expect(ctx).toContain('This workspace is not bound to a project');
    expect(ctx).toContain('teamai bind-project');
  });
});

describe('local-agent: worktree binding inheritance', () => {
  it('inherits the main checkout binding without re-prompting in a worktree', async () => {
    process.env.TEAMAI_BIND_PROMPT_ENABLED = '1';
    const mainDir = path.join(tmpDir, 'main-repo');
    const worktreeDir = path.join(tmpDir, 'linked-wt');
    await fse.ensureDir(mainDir);
    const { execFileSync: gitExecFileSync } = await import('node:child_process');
    const git = (args: string[], cwd: string) => gitExecFileSync('git', args, { cwd, stdio: 'ignore' });
    git(['init'], mainDir);
    git(['config', 'user.email', 'test@example.com'], mainDir);
    git(['config', 'user.name', 'test'], mainDir);
    git(['commit', '--allow-empty', '-m', 'init'], mainDir);
    git(['worktree', 'add', worktreeDir], mainDir);

    const realMain = fse.realpathSync(mainDir);
    const realWt = fse.realpathSync(worktreeDir);
    // Only the MAIN checkout is bound.
    await setupConfig({
      [realMain]: { projectId: 42, projectName: 'gamma', boundAt: '2026-01-01T00:00:00.000Z' },
    });

    // Projects are available — so a real prompt WOULD fire if inheritance failed.
    const fetchMock = vi.fn(async (url: string) => {
      if (url.includes('/api/projects/mine')) {
        return new Response(JSON.stringify({ ok: true, projects: [{ id: 42, name: 'gamma' }] }));
      }
      return new Response(JSON.stringify({ ok: true }));
    });
    vi.stubGlobal('fetch', fetchMock);

    const stdoutChunks: string[] = [];
    const origWrite = process.stdout.write;
    process.stdout.write = ((chunk: string | Buffer) => {
      stdoutChunks.push(typeof chunk === 'string' ? chunk : chunk.toString());
      return true;
    }) as typeof process.stdout.write;

    try {
      const { reportAndSyncLocalAgent } = await import('../local-agent.js');
      await reportAndSyncLocalAgent({
        cwd: worktreeDir,
        tool: 'codebuddy',
        event: { type: 'prompt_submit', timestamp: new Date().toISOString(), sessionId: TEST_SESSION_ID, tool: 'codebuddy' },
      });
    } finally {
      process.stdout.write = origWrite;
    }

    // No binding prompt/hint in the worktree.
    expect(stdoutChunks.join('')).not.toContain('hookSpecificOutput');
    // The worktree inherited the main checkout's project_id (so its resources
    // are reported/delivered), while resources still land in the worktree itself.
    const config = await fse.readJson(path.join(tmpDir, '.teamai', 'local-agent', 'config.json'));
    expect(config.workspaceBindings[realWt]?.projectId).toBe(42);
    expect(config.workspaceBindings[realWt]?.projectName).toBe('gamma');
  });
});

describe('local-agent: security — install command hardening', () => {
  async function runInstallCommand(command: Record<string, unknown>) {
    const projectDir = path.join(tmpDir, 'sec-project');
    await setupConfig(enrolled(projectDir));
    await fse.ensureDir(projectDir);
    const { execFileSync: gitExecFileSync } = await import('node:child_process');
    gitExecFileSync('git', ['init'], { cwd: projectDir, stdio: 'ignore' });

    const acks: Array<Record<string, unknown>> = [];
    const fetchMock = vi.fn(async (url: string, init?: { body?: string }) => {
      if (url.includes('/local-agent/sync')) {
        return new Response(JSON.stringify({ ok: true, commands: [command] }));
      }
      if (url.includes('/commands/ack')) {
        acks.push(JSON.parse(init?.body ?? '{}'));
      }
      return new Response(JSON.stringify({ ok: true }));
    });
    vi.stubGlobal('fetch', fetchMock);

    const { reportAndSyncLocalAgent } = await import('../local-agent.js');
    await reportAndSyncLocalAgent({ cwd: projectDir, tool: 'claude', status: 'running' });
    return acks;
  }

  it('rejects a path-traversal slug and acks failed without escaping the repo', async () => {
    const acks = await runInstallCommand({
      id: 1,
      type: 'install_rule',
      rule_slug: '../../evil',
      download_url: 'https://test.example.com/evil.md',
    });

    // The malicious command must be reported as failed with the guard message.
    expect(acks).toHaveLength(1);
    expect(acks[0].status).toBe('failed');
    expect(String(acks[0].error)).toContain('Invalid resource slug');

    // Nothing must have been written outside the resource repo.
    await expect(fse.pathExists(path.join(tmpDir, '.teamai', 'evil.md'))).resolves.toBe(false);
    await expect(fse.pathExists(path.join(tmpDir, 'evil.md'))).resolves.toBe(false);
  });

  it('rejects a file:// download_url (SSRF / arbitrary local file read)', async () => {
    const acks = await runInstallCommand({
      id: 2,
      type: 'install_rule',
      rule_slug: 'legit-rule',
      download_url: 'file:///etc/passwd',
    });

    expect(acks).toHaveLength(1);
    expect(acks[0].status).toBe('failed');
    expect(String(acks[0].error)).toContain('Unsupported download URL scheme');
  });
});

describe('local-agent: security — token file permissions', () => {
  it('writes the credential token with owner-only (0o600) permissions', async () => {
    const { writeTokenFile } = await import('../local-agent.js');
    const tokenPath = path.join(tmpDir, 'token');
    await writeTokenFile(tokenPath, 'secret-token-abc');

    expect(await fse.pathExists(tokenPath)).toBe(true);
    expect(await fse.readFile(tokenPath, 'utf-8')).toBe('secret-token-abc\n');
    const mode = (await fse.stat(tokenPath)).mode & 0o777;
    expect(mode).toBe(0o600);
  });

  it('tightens permissions on an already-existing token file', async () => {
    const { writeTokenFile } = await import('../local-agent.js');
    const tokenPath = path.join(tmpDir, 'token');
    // Pre-create with world-readable perms to prove chmod tightens it.
    await fse.writeFile(tokenPath, 'old\n', { mode: 0o644 });
    await writeTokenFile(tokenPath, 'new-token');

    const mode = (await fse.stat(tokenPath)).mode & 0o777;
    expect(mode).toBe(0o600);
  });
});

describe('local-agent: one access token per agent', () => {
  const ENDPOINT = 'https://test.example.com/api';
  const configFile = () => path.join(tmpDir, '.teamai', 'local-agent', 'config.json');

  /** A backend that accepts only `valid` tokens, recording which token each route was called with. */
  function backend(valid: string[]) {
    const calls: Array<{ route: string; token: string }> = [];
    const fetchMock = vi.fn(async (url: string, options?: { headers?: Record<string, string> }) => {
      const token = (options?.headers?.Authorization ?? '').replace(/^Bearer /, '');
      calls.push({ route: new URL(url).pathname, token });
      if (!valid.includes(token)) return new Response(JSON.stringify({ error: 'invalid' }), { status: 401 });
      return new Response(JSON.stringify({ ok: true, projects: [] }));
    });
    vi.stubGlobal('fetch', fetchMock);
    return calls;
  }

  async function init(agent: string, token: string, force = false): Promise<void> {
    const { initLocalAgentHttp } = await import('../local-agent.js');
    await initLocalAgentHttp({ endpoint: ENDPOINT, token, force, filterAgents: [agent] });
  }

  it('stores each agent its own token, and each agent reports with its own', async () => {
    backend([]);
    await init('codebuddy', 'sk-codebuddy');
    // A second agent's token is added next to the first without --force.
    await init('claude', 'sk-claude');
    expect((await fse.readJson(configFile())).agentTokens).toEqual({ codebuddy: 'sk-codebuddy', claude: 'sk-claude' });

    const calls = backend(['sk-codebuddy', 'sk-claude']);
    const { reportAndSyncLocalAgent } = await import('../local-agent.js');
    await reportAndSyncLocalAgent({ cwd: tmpDir, tool: 'codebuddy', status: 'running' });
    // An alias names the same agent, so it uses that agent's token.
    await reportAndSyncLocalAgent({ cwd: tmpDir, tool: 'claude-internal', status: 'running' });
    const reportTokens = calls.filter((c) => c.route.endsWith('/report')).map((c) => c.token);
    expect(reportTokens).toEqual(['sk-codebuddy', 'sk-claude']);
    expect(calls.every((c) => c.token === 'sk-codebuddy' || c.token === 'sk-claude')).toBe(true);
  });

  it('keeps an agent\'s token that still works, and the new one goes unused', async () => {
    backend([]);
    await init('codebuddy', 'sk-old');
    backend(['sk-old']);
    await init('codebuddy', 'sk-new');
    expect((await fse.readJson(configFile())).agentTokens).toEqual({ codebuddy: 'sk-old' });
    expect((await fse.readFile(path.join(tmpDir, '.teamai', 'token'), 'utf8')).trim()).toBe('sk-old');
  });

  it.each(['init', 'source add-http'] as const)('uses the supplied token on %s with replace-token without probing old credentials', async (entry) => {
    const workspace = path.join(tmpDir, 'workspace');
    await fse.ensureDir(workspace);
    const bindings = { [workspace]: { projectId: 42, projectName: 'Project', boundAt: 'x', ideType: 'codebuddy' } };
    await setupConfig(bindings);
    const stored = await fse.readJson(configFile());
    stored.token = 'hk-shared';
    stored.agentTokens = { codebuddy: 'sk-old', claude: 'sk-claude' };
    await fse.writeJson(configFile(), stored);
    const calls = backend(['sk-old', 'sk-claude', 'hk-shared']);

    if (entry === 'init') {
      const { init: initCommand } = await import('../init.js');
      await initCommand({
        http: ENDPOINT, token: 'sk-new', agent: ['codebuddy'],
        scope: 'user', force: true, replaceToken: true,
      });
    } else {
      const { sourceAddHttp } = await import('../source.js');
      await sourceAddHttp(ENDPOINT, { token: 'sk-new', agent: 'codebuddy', replaceToken: true });
    }

    const after = await fse.readJson(configFile());
    expect(after.agentTokens).toEqual({ codebuddy: 'sk-new', claude: 'sk-claude' });
    expect(after.token).toBe('hk-shared');
    expect(after.workspaceBindings).toEqual(bindings);
    expect((await fse.readFile(path.join(tmpDir, '.teamai', 'token'), 'utf8')).trim()).toBe('sk-new');
    expect(calls.filter((call) => ['sk-old', 'sk-claude', 'hk-shared'].includes(call.token))).toEqual([]);

    const reportCalls = backend(['sk-new', 'sk-claude']);
    const { reportAndSyncLocalAgent } = await import('../local-agent.js');
    await reportAndSyncLocalAgent({ cwd: workspace, tool: 'codebuddy', status: 'running' });
    expect(reportCalls.filter((call) => call.route.endsWith('/report')).map((call) => call.token)).toEqual(['sk-new']);
  });

  it.each([undefined, '  '])('refuses a replacement with no token before changing config: %j', async (token) => {
    backend([]);
    await init('codebuddy', 'sk-old');
    const before = await fse.readFile(configFile(), 'utf8');
    const tokenPath = path.join(tmpDir, '.teamai', 'token');
    const beforeToken = await fse.readFile(tokenPath, 'utf8');
    const { initLocalAgentHttp } = await import('../local-agent.js');

    await expect(initLocalAgentHttp({ endpoint: ENDPOINT, force: true, replaceToken: true, token }))
      .rejects.toThrow('--replace-token');

    expect(await fse.readFile(configFile(), 'utf8')).toBe(before);
    expect(await fse.readFile(tokenPath, 'utf8')).toBe(beforeToken);
  });

  it('replaces the only agent\'s token without --agent', async () => {
    backend([]);
    await init('codebuddy', 'sk-old');
    const { initLocalAgentHttp } = await import('../local-agent.js');

    await initLocalAgentHttp({ endpoint: ENDPOINT, force: true, replaceToken: true, token: 'sk-new' });

    expect((await fse.readJson(configFile())).agentTokens).toEqual({ codebuddy: 'sk-new' });
  });

  it('replaces an agent\'s token the backend rejects', async () => {
    backend([]);
    await init('codebuddy', 'sk-old');
    backend(['sk-new']);
    await init('codebuddy', 'sk-new');
    expect((await fse.readJson(configFile())).agentTokens).toEqual({ codebuddy: 'sk-new' });
  });

  it('keeps the current token when the backend cannot be reached', async () => {
    backend([]);
    await init('codebuddy', 'sk-old');
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('ECONNREFUSED'); }));
    await init('codebuddy', 'sk-new');
    expect((await fse.readJson(configFile())).agentTokens).toEqual({ codebuddy: 'sk-old' });
  });

  it('copies a shared token from before per-agent tokens to the one agent that used it, keeping it for the others', async () => {
    await setupConfig({ [path.join(tmpDir, 'ws')]: { projectId: 0, projectName: '__pending__', boundAt: 'x', ideType: 'codebuddy' } });
    const stored = await fse.readJson(configFile());
    await fse.writeJson(configFile(), { ...stored, token: 'sk-legacy' });
    backend(['sk-legacy']);
    await init('codebuddy', 'sk-new');
    const after = await fse.readJson(configFile());
    expect(after.agentTokens).toEqual({ codebuddy: 'sk-legacy' });
    // Not moved: an agent with no entry of its own (Claude, Codex, Cursor) has
    // no other credential to fall back on.
    expect(after.token).toBe('sk-legacy');
    const { tokenForAgent } = await import('../local-agent.js');
    expect(tokenForAgent(after, 'claude')).toBe('sk-legacy');
  });

  it('leaves a shared token whose agent is unknown for the other agents, and gives the new agent its own', async () => {
    await setupConfig();
    const stored = await fse.readJson(configFile());
    await fse.writeJson(configFile(), { ...stored, token: 'sk-legacy' });
    backend(['sk-legacy']);
    await init('claude', 'sk-claude');
    const after = await fse.readJson(configFile());
    expect(after.agentTokens).toEqual({ claude: 'sk-claude' });
    expect(after.token).toBe('sk-legacy');
  });

  it('does not keep the new agent token as the shared one when config.json was backfilled from it', async () => {
    await setupConfig();
    const stored = await fse.readJson(configFile());
    await fse.writeJson(configFile(), { ...stored, token: 'sk-codebuddy' });
    backend([]);
    await init('codebuddy', 'sk-codebuddy');
    const after = await fse.readJson(configFile());
    expect(after.agentTokens).toEqual({ codebuddy: 'sk-codebuddy' });
    expect(after.token).toBeUndefined();
  });

  it('stores each agent its own token, and drops per-agent tokens for another endpoint', async () => {
    backend([]);
    await init('codebuddy', 'sk-codebuddy');
    await init('claude', 'sk-claude');
    expect((await fse.readJson(configFile())).agentTokens).toEqual({ codebuddy: 'sk-codebuddy', claude: 'sk-claude' });

    const { initLocalAgentHttp } = await import('../local-agent.js');
    await initLocalAgentHttp({ endpoint: 'https://other.example.com/api', token: 'sk-other', force: true, filterAgents: ['claude'] });
    const after = await fse.readJson(configFile());
    expect(after.agentTokens).toEqual({ claude: 'sk-other' });
    expect(after.token).toBeUndefined();
  });

  it('tokenForAgent: an agent without its own token falls back to the shared one', async () => {
    const { tokenForAgent } = await import('../local-agent.js');
    const config = { token: 'sk-shared', agentTokens: { codebuddy: 'sk-cb' } };
    expect(tokenForAgent(config, 'codebuddy')).toBe('sk-cb');
    expect(tokenForAgent(config, 'claude')).toBe('sk-shared');
    expect(tokenForAgent({ agentTokens: { codebuddy: 'sk-cb' } }, undefined)).toBe('sk-cb');
    expect(tokenForAgent({ agentTokens: { codebuddy: 'sk-cb' } }, 'claude')).toBeUndefined();
  });

  it('gives a token passed without --agent to the only agent that already has one', async () => {
    backend([]);
    await init('codebuddy', 'sk-old');
    const { initLocalAgentHttp } = await import('../local-agent.js');
    backend(['sk-new']);
    await initLocalAgentHttp({ endpoint: ENDPOINT, token: 'sk-new', force: true });
    const after = await fse.readJson(configFile());
    expect(after.agentTokens).toEqual({ codebuddy: 'sk-new' });
    // The credential file holds what the agent will actually send.
    expect((await fse.readFile(path.join(tmpDir, '.teamai', 'token'), 'utf8')).trim()).toBe('sk-new');
  });

  it('keeps a token passed without --agent for the other tools when the holder keeps its own', async () => {
    backend([]);
    await init('claude', 'sk-claude');
    const { initLocalAgentHttp, tokenForAgent } = await import('../local-agent.js');
    // Claude's token still works, and sk-cb was issued for CodeBuddy: dropping it
    // would leave CodeBuddy with no credential at all.
    backend(['sk-claude', 'sk-cb']);
    await initLocalAgentHttp({ endpoint: ENDPOINT, token: 'sk-cb', force: true });
    const after = await fse.readJson(configFile());
    expect(after.agentTokens).toEqual({ claude: 'sk-claude' });
    expect(after.token).toBe('sk-cb');
    // CodeBuddy has no entry of its own, so it reports with the shared one.
    expect(tokenForAgent(after, 'codebuddy')).toBe('sk-cb');
    expect(tokenForAgent(after, 'claude')).toBe('sk-claude');
  });

  it('refuses a token that no one agent owns, and leaves the others alone', async () => {
    backend([]);
    await init('codebuddy', 'sk-codebuddy');
    await init('claude', 'sk-claude');
    const { initLocalAgentHttp } = await import('../local-agent.js');
    // Two agents hold a credential: without --agent the token has no owner, and
    // several --agent cannot share one either.
    await expect(initLocalAgentHttp({ endpoint: ENDPOINT, token: 'sk-new', force: true }))
      .rejects.toThrow(/--agent/);
    await expect(initLocalAgentHttp({ endpoint: ENDPOINT, token: 'sk-new', force: true, filterAgents: ['codebuddy', 'claude'] }))
      .rejects.toThrow(/--agent/);
    expect((await fse.readJson(configFile())).agentTokens).toEqual({ codebuddy: 'sk-codebuddy', claude: 'sk-claude' });
  });

  it('refuses several --agent when one agent already holds a credential, instead of giving the token to that one', async () => {
    backend([]);
    await init('codebuddy', 'sk-codebuddy');
    const { initLocalAgentHttp } = await import('../local-agent.js');
    // The token names no single agent. Handing it to codebuddy — the only agent
    // that holds one — would leave claude and codex without the token asked for.
    await expect(initLocalAgentHttp({ endpoint: ENDPOINT, token: 'sk-new', force: true, filterAgents: ['claude', 'codex'] }))
      .rejects.toThrow(/--agent/);
    expect((await fse.readJson(configFile())).agentTokens).toEqual({ codebuddy: 'sk-codebuddy' });
  });

  it('keeps a user token (hk-) shared: several --agent are accepted and one --agent does not take it', async () => {
    backend([]);
    await init('codebuddy', 'sk-codebuddy');
    const { initLocalAgentHttp, tokenForAgent } = await import('../local-agent.js');
    await initLocalAgentHttp({ endpoint: ENDPOINT, token: 'hk-user', force: true, filterAgents: ['claude', 'codex'] });
    let after = await fse.readJson(configFile());
    expect(after.token).toBe('hk-user');
    expect(after.agentTokens).toEqual({ codebuddy: 'sk-codebuddy' });

    await initLocalAgentHttp({ endpoint: ENDPOINT, token: 'hk-user2', force: true, filterAgents: ['claude'] });
    after = await fse.readJson(configFile());
    expect(after.token).toBe('hk-user2');
    expect(after.agentTokens).toEqual({ codebuddy: 'sk-codebuddy' });
    expect(tokenForAgent(after, 'codex')).toBe('hk-user2');
  });

  it('drops the entry of the agent switched to a user token, so a revoked one stops being sent', async () => {
    backend([]);
    await init('codebuddy', 'sk-revoked');
    await init('claude', 'sk-claude');
    const { initLocalAgentHttp, tokenForAgent } = await import('../local-agent.js');

    await initLocalAgentHttp({ endpoint: ENDPOINT, token: 'hk-user', force: true, filterAgents: ['codebuddy'] });

    const after = await fse.readJson(configFile());
    expect(after.token).toBe('hk-user');
    // codebuddy was named, so its revoked entry goes; claude keeps its own.
    expect(after.agentTokens).toEqual({ claude: 'sk-claude' });
    expect(tokenForAgent(after, 'codebuddy')).toBe('hk-user');
    expect(tokenForAgent(after, 'claude')).toBe('sk-claude');
  });

  it('drops the entries of every agent switched to a user token, and leaves the unnamed ones alone', async () => {
    backend([]);
    await init('codebuddy', 'sk-revoked-cb');
    await init('claude', 'sk-revoked-claude');
    await init('codex', 'sk-codex');
    const { initLocalAgentHttp, tokenForAgent } = await import('../local-agent.js');

    await initLocalAgentHttp({ endpoint: ENDPOINT, token: 'hk-user', force: true, filterAgents: ['codebuddy', 'claude'] });

    const after = await fse.readJson(configFile());
    expect(after.token).toBe('hk-user');
    expect(after.agentTokens).toEqual({ codex: 'sk-codex' });
    expect(tokenForAgent(after, 'codebuddy')).toBe('hk-user');
    expect(tokenForAgent(after, 'claude')).toBe('hk-user');
    expect(tokenForAgent(after, 'codex')).toBe('sk-codex');
  });

  it('drops a shared token the backend rejects, and says how to renew the agents that used it', async () => {
    await setupConfig();
    const stored = await fse.readJson(configFile());
    await fse.writeJson(configFile(), { ...stored, token: 'sk-dead', agentTokens: { codebuddy: 'sk-cb' } });
    const calls = backend(['sk-cb', 'sk-new']);
    const { log } = await import('@teamai/shared/log');
    vi.mocked(log.warn).mockClear();
    const { initLocalAgentHttp } = await import('../local-agent.js');

    await initLocalAgentHttp({ endpoint: ENDPOINT, token: 'sk-new', force: true });

    const after = await fse.readJson(configFile());
    // codebuddy keeps the credential it has; no revoked shared one is left for
    // the agents without an entry of their own.
    expect(after.agentTokens).toEqual({ codebuddy: 'sk-cb' });
    expect(after.token).toBeUndefined();
    expect(calls.some((c) => c.token === 'sk-dead')).toBe(true);
    expect(vi.mocked(log.warn).mock.calls.map((c) => String(c[0])).join('\n')).toContain('--agent <tool>');
  });

  it('writes a shared token while no agent has one of its own', async () => {
    await setupConfig();
    backend([]);
    const { initLocalAgentHttp } = await import('../local-agent.js');
    // Overwriting the shared token still needs --force, as it did before.
    await expect(initLocalAgentHttp({ endpoint: ENDPOINT, token: 'sk-shared' })).rejects.toThrow(/already initialized/);
    await initLocalAgentHttp({ endpoint: ENDPOINT, token: 'sk-shared', force: true });
    const after = await fse.readJson(configFile());
    expect(after.token).toBe('sk-shared');
    expect(after.agentTokens).toBeUndefined();
  });

  it('initializes the config a fresh `init --http` just backfilled from its own config.yaml and key', async () => {
    // The disk state after that init's key save and config.yaml write, with no
    // config.json yet: loading the local-agent config backfills one from them,
    // and that backfill is this command's own footprint — not an install the
    // "already initialized" guard may refuse (#review).
    const envToken = process.env.TEAMAI_API_TOKEN;
    const envKey = process.env.TEAMAI_API_KEY;
    delete process.env.TEAMAI_API_TOKEN;
    delete process.env.TEAMAI_API_KEY;
    try {
      await fse.ensureDir(path.join(tmpDir, '.teamai'));
      await fse.writeFile(path.join(tmpDir, '.teamai', 'apikey'), 'sk-fresh\n');
      await fse.writeFile(
        path.join(tmpDir, '.teamai', 'config.yaml'),
        [
          'username: http-consumer',
          'repo:',
          '  kind: http',
          `  url: ${ENDPOINT}`,
          `  localPath: ${path.join(tmpDir, '.teamai', 'team-repo')}`,
          `  remote: ${ENDPOINT}`,
          '',
        ].join('\n'),
      );
      backend([]);
      const { initLocalAgentHttp } = await import('../local-agent.js');

      await initLocalAgentHttp({ endpoint: ENDPOINT, token: 'sk-fresh' });

      const after = await fse.readJson(configFile());
      expect(after.endpoint).toBe(ENDPOINT);
      expect(after.token).toBe('sk-fresh');
    } finally {
      if (envToken === undefined) delete process.env.TEAMAI_API_TOKEN;
      else process.env.TEAMAI_API_TOKEN = envToken;
      if (envKey === undefined) delete process.env.TEAMAI_API_KEY;
      else process.env.TEAMAI_API_KEY = envKey;
    }
  });
});

describe('HTTP endpoint validation', () => {
  const BAD = ['not-a-url', 'ftp://example.com/api', 'file:///tmp/team'];
  const ENDPOINT = 'https://test.example.com/api';

  beforeEach(() => {
    vi.clearAllMocks();
    process.exitCode = undefined;
  });

  afterEach(() => {
    process.exitCode = undefined;
  });

  it.each(BAD)('initLocalAgentHttp rejects %s', async (endpoint) => {
    const { initLocalAgentHttp } = await import('../local-agent.js');

    await expect(initLocalAgentHttp({ endpoint, token: 'sk-x', force: true }))
      .rejects.toThrow('Endpoint must be an http(s) URL');
  });

  it('initLocalAgentHttp still accepts an http(s) endpoint', async () => {
    const { initLocalAgentHttp } = await import('../local-agent.js');

    await initLocalAgentHttp({ endpoint: ENDPOINT, token: 'sk-x', force: true });

    expect((await fse.readJson(path.join(tmpDir, '.teamai', 'local-agent', 'config.json'))).endpoint).toBe(ENDPOINT);
  });

  it.each(BAD)('init --http refuses %s before writing anything', async (endpoint) => {
    const { init } = await import('../init.js');
    const { log } = await import('@teamai/shared/log');

    await init({ http: endpoint, token: 'sk-x', scope: 'user', force: true });

    expect(process.exitCode).toBe(1);
    expect(log.error).toHaveBeenCalledWith(expect.stringContaining('Endpoint must be an http(s) URL'));
    expect(fse.existsSync(path.join(tmpDir, '.teamai', 'config.yaml'))).toBe(false);
  });

  it.each(BAD)('source add-http refuses %s', async (endpoint) => {
    const { sourceAddHttp } = await import('../source.js');
    const { log } = await import('@teamai/shared/log');

    await sourceAddHttp(endpoint, { token: 'sk-x' });

    expect(process.exitCode).toBe(1);
    expect(log.error).toHaveBeenCalledWith(expect.stringContaining('Endpoint must be an http(s) URL'));
    expect(fse.existsSync(path.join(tmpDir, '.teamai', 'local-agent', 'config.json'))).toBe(false);
  });
});

describe('local-agent: skill directory naming (SKILL.md name vs server slug)', () => {
  // Build a real skill zip whose SKILL.md `name:` may differ from the slug.
  async function makeSkillZip(skillName: string): Promise<Uint8Array> {
    const { zipSync, strToU8 } = await import('fflate');
    const skillMd = `---\nname: ${skillName}\ndescription: test skill\n---\n# ${skillName}\nbody\n`;
    return zipSync({ [`${skillName}/SKILL.md`]: strToU8(skillMd) });
  }

  // Run a single install/uninstall command through the full sync path.
  async function runCommand(command: Record<string, unknown>, zip?: Uint8Array) {
    // codebuddy must look "installed" or pullItem skips it.
    await fse.ensureDir(path.join(tmpDir, '.codebuddy', 'skills'));
    await setupConfig();

    const acks: Array<Record<string, unknown>> = [];
    const fetchMock = vi.fn(async (input: string | URL, init?: { body?: string }) => {
      // downloadResource passes a URL object; report/sync pass strings.
      const url = String(input);
      if (url.includes('/skill.zip') && zip) {
        return new Response(Buffer.from(zip));
      }
      if (url.includes('/local-agent/sync')) {
        return new Response(JSON.stringify({ ok: true, commands: [command] }));
      }
      if (url.includes('/commands/ack')) {
        acks.push(JSON.parse(init?.body ?? '{}'));
      }
      return new Response(JSON.stringify({ ok: true }));
    });
    vi.stubGlobal('fetch', fetchMock);

    const { reportAndSyncLocalAgent } = await import('../local-agent.js');
    await reportAndSyncLocalAgent({ cwd: tmpDir, tool: 'codebuddy', status: 'running' });
    return acks;
  }

  const codebuddySkillsDir = () => path.join(tmpDir, '.codebuddy', 'skills');
  const port = 41999;

  it('installs the skill under its SKILL.md name, not the server slug', async () => {
    const zip = await makeSkillZip('my-real-skill-name');
    const acks = await runCommand({
      id: 1,
      type: 'install_skill',
      skill_slug: 'server-slug-xyz',
      skill_version: '1.0.0',
      download_url: `http://127.0.0.1:${port}/skill.zip`,
    }, zip);

    expect(acks[0]?.status).toBe('success');
    expect(await fse.pathExists(path.join(codebuddySkillsDir(), 'my-real-skill-name'))).toBe(true);
    expect(await fse.pathExists(path.join(codebuddySkillsDir(), 'server-slug-xyz'))).toBe(false);

    // Manifest keeps the slug as key but records the on-disk dir name.
    const manifest = await fse.readJson(path.join(tmpDir, '.teamai', 'local-agent', 'manifest.json'));
    expect(manifest.scopes.user.skills['server-slug-xyz'].dir_name).toBe('my-real-skill-name');
  });

  it('uninstalls by slug and removes the SKILL.md-name directory', async () => {
    const zip = await makeSkillZip('my-real-skill-name');
    await runCommand({
      id: 1, type: 'install_skill', skill_slug: 'server-slug-xyz',
      skill_version: '1.0.0', download_url: `http://127.0.0.1:${port}/skill.zip`,
    }, zip);
    expect(await fse.pathExists(path.join(codebuddySkillsDir(), 'my-real-skill-name'))).toBe(true);

    await runCommand({ id: 2, type: 'uninstall_skill', skill_slug: 'server-slug-xyz' });
    expect(await fse.pathExists(path.join(codebuddySkillsDir(), 'my-real-skill-name'))).toBe(false);
  });

  it('falls back to the slug when SKILL.md name equals the slug', async () => {
    const zip = await makeSkillZip('server-slug-xyz');
    await runCommand({
      id: 1, type: 'install_skill', skill_slug: 'server-slug-xyz',
      skill_version: '1.0.0', download_url: `http://127.0.0.1:${port}/skill.zip`,
    }, zip);

    expect(await fse.pathExists(path.join(codebuddySkillsDir(), 'server-slug-xyz'))).toBe(true);
    // No rename happened, so no dir_name is recorded.
    const manifest = await fse.readJson(path.join(tmpDir, '.teamai', 'local-agent', 'manifest.json'));
    expect(manifest.scopes.user.skills['server-slug-xyz'].dir_name).toBeUndefined();
  });
});

describe('local-agent: normalizeScope — workspace scope installs to project dir', () => {
  const port = 42001;

  it('installs to project-level skills dir when backend sends scope=workspace', async () => {
    const projectDir = path.join(tmpDir, 'ws-project');
    await fse.ensureDir(projectDir);
    const { execFileSync: gitExecFileSync } = await import('node:child_process');
    gitExecFileSync('git', ['init'], { cwd: projectDir, stdio: 'ignore' });
    await fse.ensureDir(path.join(projectDir, '.codebuddy', 'skills'));
    await setupConfig(enrolled(projectDir));

    const { zipSync, strToU8 } = await import('fflate');
    const skillMd = '---\nname: ws-skill\ndescription: test\n---\n# ws-skill\nbody\n';
    const zip = zipSync({ 'ws-skill/SKILL.md': strToU8(skillMd) });

    const acks: Array<Record<string, unknown>> = [];
    const fetchMock = vi.fn(async (input: string | URL, init?: { body?: string }) => {
      const url = String(input);
      if (url.includes('/skill.zip')) {
        return new Response(Buffer.from(zip));
      }
      if (url.includes('/local-agent/sync')) {
        return new Response(JSON.stringify({
          ok: true,
          commands: [{
            id: 1,
            type: 'install_skill',
            skill_slug: 'ws-skill',
            skill_version: '1.0.0',
            download_url: `http://127.0.0.1:${port}/skill.zip`,
            scope: 'workspace',
            workspace_path: projectDir,
            project_id: 101,
          }],
        }));
      }
      if (url.includes('/commands/ack')) {
        acks.push(JSON.parse(init?.body ?? '{}'));
      }
      return new Response(JSON.stringify({ ok: true }));
    });
    vi.stubGlobal('fetch', fetchMock);

    const { reportAndSyncLocalAgent } = await import('../local-agent.js');
    await reportAndSyncLocalAgent({ cwd: projectDir, tool: 'codebuddy', status: 'running' });

    expect(acks[0]?.status).toBe('success');

    // Skill must land under the project dir, not the user HOME.
    const projectSkillDir = path.join(projectDir, '.codebuddy', 'skills', 'ws-skill');
    const userSkillDir = path.join(tmpDir, '.codebuddy', 'skills', 'ws-skill');
    await expect(fse.pathExists(projectSkillDir)).resolves.toBe(true);
    await expect(fse.pathExists(userSkillDir)).resolves.toBe(false);

    // The skill must be recorded under a `project:` manifest scope key
    // (scopeKey('project', workspacePath)), not `user` or `instance`.
    const manifest = await fse.readJson(path.join(tmpDir, '.teamai', 'local-agent', 'manifest.json'));
    const projectKey = Object.keys(manifest.scopes ?? {}).find((key) => key.startsWith('project:'));
    expect(projectKey).toBeDefined();
    expect(manifest.scopes[projectKey!].skills['ws-skill']).toBeDefined();
  });
});

describe('local-agent: full-snapshot workspace reporting', () => {
  it('reports all bound workspaces, not just the current cwd', async () => {
    const wsA = path.join(tmpDir, 'ws-a');
    const wsB = path.join(tmpDir, 'ws-b');
    await fse.ensureDir(wsA);
    await fse.ensureDir(wsB);
    await setupConfig({
      [wsA]: { projectId: 11, projectName: 'A', boundAt: 'x', ideType: 'codebuddy' },
      [wsB]: { projectId: 22, projectName: 'B', boundAt: 'x', ideType: 'codebuddy' },
    });

    const { buildReportPayload, loadLocalAgentConfig } = await import('../local-agent.js');
    const config = await loadLocalAgentConfig();
    const payload = await buildReportPayload(config!, { tool: 'codebuddy' }) as {
      workspaces?: Array<Record<string, unknown>>;
    };

    const rA = fse.realpathSync(wsA);
    const rB = fse.realpathSync(wsB);
    expect(payload.workspaces).toHaveLength(2);
    const paths = (payload.workspaces ?? []).map((w) => w.path as string);
    expect(new Set(paths)).toEqual(new Set([rA, rB]));
    const wsAEntry = (payload.workspaces ?? []).find((w) => w.path === rA);
    const wsBEntry = (payload.workspaces ?? []).find((w) => w.path === rB);
    expect(wsAEntry?.project_id).toBe(11);
    expect(wsBEntry?.project_id).toBe(22);
    // Empty directories — no skills or rules installed.
    expect(wsAEntry).not.toHaveProperty('skills');
    expect(wsAEntry).not.toHaveProperty('rules');
    expect(wsBEntry).not.toHaveProperty('skills');
    expect(wsBEntry).not.toHaveProperty('rules');
  });

  it('omits skills/rules for empty workspaces but includes them when present', async () => {
    const wsFull = path.join(tmpDir, 'ws-full');
    const wsEmpty = path.join(tmpDir, 'ws-empty');
    // Write a real codebuddy skill into wsFull.
    const skillDir = path.join(wsFull, '.codebuddy', 'skills', 'demo-skill');
    await fse.ensureDir(skillDir);
    await fse.writeFile(
      path.join(skillDir, 'SKILL.md'),
      '---\nname: demo-skill\n---\n\n# skill',
    );
    await fse.ensureDir(wsEmpty);
    await setupConfig({
      [wsFull]: { projectId: 7, projectName: 'full', boundAt: 'x', ideType: 'codebuddy' },
      [wsEmpty]: { projectId: 8, projectName: 'empty', boundAt: 'x', ideType: 'codebuddy' },
    });

    const { buildReportPayload, loadLocalAgentConfig } = await import('../local-agent.js');
    const config = await loadLocalAgentConfig();
    const payload = await buildReportPayload(config!, { tool: 'codebuddy' }) as {
      workspaces?: Array<Record<string, unknown>>;
    };

    const rFull = fse.realpathSync(wsFull);
    const rEmpty = fse.realpathSync(wsEmpty);
    const wsFullEntry = (payload.workspaces ?? []).find((w) => w.path === rFull) as
      | (Record<string, unknown> & { skills?: Array<{ slug: string }> })
      | undefined;
    const wsEmptyEntry = (payload.workspaces ?? []).find((w) => w.path === rEmpty);

    expect(wsFullEntry?.skills).toBeDefined();
    expect(wsFullEntry?.skills?.map((s) => s.slug)).toContain('demo-skill');
    expect(wsEmptyEntry).not.toHaveProperty('skills');
    expect(wsEmptyEntry).not.toHaveProperty('rules');
  });

  it('prunes workspaces whose directory no longer exists', async () => {
    const wsLive = path.join(tmpDir, 'ws-live');
    const wsDead = path.join(tmpDir, 'ws-dead');
    await fse.ensureDir(wsLive);
    // wsDead is intentionally not created.
    await setupConfig({
      [wsLive]: { projectId: 3, projectName: 'live', boundAt: 'x' },
      [wsDead]: { projectId: 4, projectName: 'dead', boundAt: 'x' },
    });

    const { pruneDeadWorkspaceBindings, loadLocalAgentConfig } = await import('../local-agent.js');
    const config = await loadLocalAgentConfig();
    const pruned = await pruneDeadWorkspaceBindings(config!);

    expect(pruned).toBe(true);
    expect(Object.keys(config!.workspaceBindings)).toEqual([fse.realpathSync(wsLive)]);
  });

  it('returns false when all directories exist', async () => {
    const wsA = path.join(tmpDir, 'ws-a2');
    const wsB = path.join(tmpDir, 'ws-b2');
    await fse.ensureDir(wsA);
    await fse.ensureDir(wsB);
    await setupConfig({
      [wsA]: { projectId: 1, projectName: 'a', boundAt: 'x' },
      [wsB]: { projectId: 2, projectName: 'b', boundAt: 'x' },
    });

    const { pruneDeadWorkspaceBindings, loadLocalAgentConfig } = await import('../local-agent.js');
    const config = await loadLocalAgentConfig();
    const pruned = await pruneDeadWorkspaceBindings(config!);

    expect(pruned).toBe(false);
    expect(Object.keys(config!.workspaceBindings)).toHaveLength(2);
  });

  it('omits an unbound current cwd and still reports bound workspaces', async () => {
    const { execFileSync: gitExecFileSync } = await import('node:child_process');
    const cwdDir = path.join(tmpDir, 'current');
    const wsA = path.join(tmpDir, 'ws-a3');
    await fse.ensureDir(cwdDir);
    await fse.ensureDir(wsA);
    gitExecFileSync('git', ['init'], { cwd: cwdDir, stdio: 'ignore' });
    await setupConfig({
      [wsA]: { projectId: 5, projectName: 'A', boundAt: 'x', ideType: 'codebuddy' },
    });

    const { buildReportPayload, loadLocalAgentConfig } = await import('../local-agent.js');
    const config = await loadLocalAgentConfig();
    const payload = await buildReportPayload(config!, { tool: 'codebuddy', cwd: cwdDir }) as {
      workspaces?: Array<Record<string, unknown>>;
    };

    const rA = fse.realpathSync(wsA);
    expect(payload.workspaces).toHaveLength(1);
    expect(payload.workspaces![0].path).toBe(rA);
    expect(payload.workspaces![0].project_id).toBe(5);
  });

  it('does not report HOME as a workspace when the session runs there', async () => {
    await setupConfig();

    const { buildReportPayload, loadLocalAgentConfig } = await import('../local-agent.js');
    const config = await loadLocalAgentConfig();
    const payload = await buildReportPayload(config!, { tool: 'codebuddy', cwd: tmpDir }) as {
      workspaces?: Array<Record<string, unknown>>;
    };

    expect(payload).not.toHaveProperty('workspaces');
  });

  it('does not report an unenrolled directory under a dotfiles repo rooted at HOME', async () => {
    const { execFileSync: gitExecFileSync } = await import('node:child_process');
    gitExecFileSync('git', ['init'], { cwd: tmpDir, stdio: 'ignore' });
    const notes = path.join(tmpDir, 'notes');
    await fse.ensureDir(notes);
    await setupConfig();

    const { buildReportPayload, loadLocalAgentConfig } = await import('../local-agent.js');
    const config = await loadLocalAgentConfig();
    const payload = await buildReportPayload(config!, { tool: 'codebuddy', cwd: notes }) as {
      workspaces?: Array<Record<string, unknown>>;
    };

    expect(payload.workspaces).toBeUndefined();
  });

  it('prunes a binding recorded on HOME', async () => {
    const wsLive = path.join(tmpDir, 'ws-live-home');
    await fse.ensureDir(wsLive);
    await setupConfig({
      [tmpDir]: { projectId: 9, projectName: 'home', boundAt: 'x', ideType: 'codebuddy' },
      [wsLive]: { projectId: 3, projectName: 'live', boundAt: 'x', ideType: 'codebuddy' },
    });

    const { pruneDeadWorkspaceBindings, loadLocalAgentConfig } = await import('../local-agent.js');
    const config = await loadLocalAgentConfig();
    const pruned = await pruneDeadWorkspaceBindings(config!);

    expect(pruned).toBe(true);
    expect(Object.keys(config!.workspaceBindings)).toEqual([fse.realpathSync(wsLive)]);
  });

  it('omits user_level skills/rules when none installed', async () => {
    // HOME is tmpDir (set in beforeEach); no codebuddy skills/rules written there.
    await setupConfig();

    const { buildReportPayload, loadLocalAgentConfig } = await import('../local-agent.js');
    const config = await loadLocalAgentConfig();
    const payload = await buildReportPayload(config!, { tool: 'codebuddy' }) as {
      user_level: Record<string, unknown>;
    };

    expect(payload.user_level).toHaveProperty('group_id');
    expect(payload.user_level).not.toHaveProperty('skills');
    expect(payload.user_level).not.toHaveProperty('rules');
  });

  it('reports skipped workspaces with project_id 0', async () => {
    const wsSkip = path.join(tmpDir, 'ws-skip');
    await fse.ensureDir(wsSkip);
    await setupConfig({
      [wsSkip]: { projectId: 0, projectName: '__skipped__', boundAt: 'x', ideType: 'codebuddy' },
    });

    const { buildReportPayload, loadLocalAgentConfig } = await import('../local-agent.js');
    const config = await loadLocalAgentConfig();
    const payload = await buildReportPayload(config!, { tool: 'codebuddy' }) as {
      workspaces?: Array<Record<string, unknown>>;
    };

    const entry = (payload.workspaces ?? []).find((w) => w.path === fse.realpathSync(wsSkip));
    expect(entry).toBeDefined();
    expect(entry?.project_id).toBe(0);
  });

  it('prunes a skipped workspace whose directory is gone', async () => {
    const wsSkipDead = path.join(tmpDir, 'ws-skip-dead');
    // Intentionally not created — directory does not exist.
    await setupConfig({
      [wsSkipDead]: { projectId: 0, projectName: '__skipped__', boundAt: 'x' },
    });

    const { pruneDeadWorkspaceBindings, loadLocalAgentConfig } = await import('../local-agent.js');
    const config = await loadLocalAgentConfig();
    const pruned = await pruneDeadWorkspaceBindings(config!);

    expect(pruned).toBe(true);
    expect(Object.keys(config!.workspaceBindings)).not.toContain(wsSkipDead);
  });

  it('filters by tool: workbuddy report only includes workbuddy-owned binding', async () => {
    const wsCb = path.join(tmpDir, 'ws-cb');
    const wsWb = path.join(tmpDir, 'ws-wb');
    await fse.ensureDir(wsCb);
    await fse.ensureDir(wsWb);
    await setupConfig({
      [wsCb]: { projectId: 10, projectName: 'cb', boundAt: 'x', ideType: 'codebuddy' },
      [wsWb]: { projectId: 20, projectName: 'wb', boundAt: 'x', ideType: 'workbuddy' },
    });

    const { buildReportPayload, loadLocalAgentConfig } = await import('../local-agent.js');
    const config = await loadLocalAgentConfig();

    const wbPayload = await buildReportPayload(config!, { tool: 'workbuddy' }) as {
      workspaces?: Array<Record<string, unknown>>;
    };
    expect(wbPayload.workspaces).toHaveLength(1);
    expect(wbPayload.workspaces![0].path).toBe(fse.realpathSync(wsWb));
    expect(wbPayload.workspaces![0].ide_type).toBe('workbuddy');

    const cbPayload = await buildReportPayload(config!, { tool: 'codebuddy' }) as {
      workspaces?: Array<Record<string, unknown>>;
    };
    expect(cbPayload.workspaces).toHaveLength(1);
    expect(cbPayload.workspaces![0].path).toBe(fse.realpathSync(wsCb));
    expect(cbPayload.workspaces![0].ide_type).toBe('codebuddy');
  });

  it('collapses two path aliases of the same physical workspace into one entry', async () => {
    // Real directory + a symlink alias pointing at it. Both are valid strings
    // for the same physical workspace (mirrors macOS case-insensitive aliasing).
    const realWs = path.join(tmpDir, 'ws-real');
    const aliasWs = path.join(tmpDir, 'ws-alias');
    await fse.ensureDir(realWs);
    await fse.symlink(realWs, aliasWs, 'dir');

    // Config stores the two aliases as distinct keys, as a pre-migration install would.
    await setupConfig({
      [realWs]: { projectId: 11, projectName: 'real', boundAt: 'x', ideType: 'codebuddy' },
      [aliasWs]: { projectId: 11, projectName: 'alias', boundAt: 'x', ideType: 'codebuddy' },
    });

    const { buildReportPayload, loadLocalAgentConfig } = await import('../local-agent.js');
    const config = await loadLocalAgentConfig();

    // After canonicalization migration, only one binding key remains.
    const canonical = fse.realpathSync(realWs);
    expect(Object.keys(config!.workspaceBindings)).toEqual([canonical]);

    const payload = await buildReportPayload(config!, { tool: 'codebuddy' }) as {
      workspaces?: Array<Record<string, unknown>>;
    };
    expect(payload.workspaces).toHaveLength(1);
    expect(payload.workspaces![0].path).toBe(canonical);
    expect(payload.workspaces![0].project_id).toBe(11);
  });

  it('warns and keeps first binding when aliases have conflicting project ids', async () => {
    const realWs = path.join(tmpDir, 'ws-conflict-real');
    const aliasWs = path.join(tmpDir, 'ws-conflict-alias');
    await fse.ensureDir(realWs);
    await fse.symlink(realWs, aliasWs, 'dir');

    // Order in the object literal determines iteration order; realWs (id 11) is first.
    await setupConfig({
      [realWs]: { projectId: 11, projectName: 'real', boundAt: 'x', ideType: 'codebuddy' },
      [aliasWs]: { projectId: 22, projectName: 'alias', boundAt: 'x', ideType: 'codebuddy' },
    });

    const { loadLocalAgentConfig } = await import('../local-agent.js');
    const config = await loadLocalAgentConfig();

    const canonical = fse.realpathSync(realWs);
    expect(Object.keys(config!.workspaceBindings)).toEqual([canonical]);
    // First-seen non-zero projectId wins.
    expect(config!.workspaceBindings[canonical].projectId).toBe(11);
  });

  it('includes unattributed cwd binding as current tool and excludes unattributed non-cwd binding', async () => {
    const { execFileSync: gitExecFileSync } = await import('node:child_process');
    const cwdDir = path.join(tmpDir, 'cwd-no-type');
    const wsOther = path.join(tmpDir, 'ws-other-no-type');
    await fse.ensureDir(cwdDir);
    await fse.ensureDir(wsOther);
    gitExecFileSync('git', ['init'], { cwd: cwdDir, stdio: 'ignore' });
    await setupConfig({
      [cwdDir]: { projectId: 30, projectName: 'cwd-ws', boundAt: 'x' },
      [wsOther]: { projectId: 31, projectName: 'other-ws', boundAt: 'x' },
    });

    const { buildReportPayload, loadLocalAgentConfig } = await import('../local-agent.js');
    const config = await loadLocalAgentConfig();
    const payload = await buildReportPayload(config!, { tool: 'codebuddy', cwd: cwdDir }) as {
      workspaces?: Array<Record<string, unknown>>;
    };

    const realCwd = fse.realpathSync(cwdDir);
    // Only the cwd binding is included; the unattributed non-cwd binding is skipped.
    expect(payload.workspaces).toHaveLength(1);
    expect(payload.workspaces![0].path).toBe(realCwd);
    expect(payload.workspaces![0].ide_type).toBe('codebuddy');
    // wsOther has no ideType and is not cwd, so it is excluded.
    const paths = (payload.workspaces ?? []).map((w) => w.path as string);
    expect(paths).not.toContain(wsOther);
  });

  it('stampWorkspaceTool writes ideType to cwd binding and returns true', async () => {
    const wsCwd = path.join(tmpDir, 'stamp-ws');
    await fse.ensureDir(wsCwd);
    await setupConfig({
      [wsCwd]: { projectId: 40, projectName: 'stamp', boundAt: 'x' },
    });

    const { stampWorkspaceTool, loadLocalAgentConfig } = await import('../local-agent.js');
    const config = await loadLocalAgentConfig();
    const realWsCwd = fse.realpathSync(wsCwd);

    const changed = stampWorkspaceTool(config!, realWsCwd, 'codebuddy');
    expect(changed).toBe(true);
    expect(config!.workspaceBindings[realWsCwd].ideType).toBe('codebuddy');

    // Calling again with same tool is idempotent.
    const changedAgain = stampWorkspaceTool(config!, realWsCwd, 'codebuddy');
    expect(changedAgain).toBe(false);
  });

  it('stampWorkspaceTool returns false when currentPath is null or undefined', async () => {
    const wsCwd = path.join(tmpDir, 'stamp-null-ws');
    await fse.ensureDir(wsCwd);
    await setupConfig({
      [wsCwd]: { projectId: 41, projectName: 'stamp-null', boundAt: 'x' },
    });

    const { stampWorkspaceTool, loadLocalAgentConfig } = await import('../local-agent.js');
    const config = await loadLocalAgentConfig();
    const realWsCwd = fse.realpathSync(wsCwd);

    expect(stampWorkspaceTool(config!, null, 'codebuddy')).toBe(false);
    expect(stampWorkspaceTool(config!, undefined, 'codebuddy')).toBe(false);
    // Config must be untouched.
    expect(config!.workspaceBindings[realWsCwd].ideType).toBeUndefined();
  });

  it('stampWorkspaceTool returns false when currentPath has no binding in config', async () => {
    await setupConfig({});

    const { stampWorkspaceTool, loadLocalAgentConfig } = await import('../local-agent.js');
    const config = await loadLocalAgentConfig();

    const missingPath = path.join(tmpDir, 'no-such-binding');
    expect(stampWorkspaceTool(config!, missingPath, 'codebuddy')).toBe(false);
  });

  it('buildSyncPayload filters by tool matching ideType', async () => {
    const wsCb = path.join(tmpDir, 'sync-cb');
    const wsWb = path.join(tmpDir, 'sync-wb');
    await fse.ensureDir(wsCb);
    await fse.ensureDir(wsWb);
    await setupConfig({
      [wsCb]: { projectId: 50, projectName: 'sync-cb', boundAt: 'x', ideType: 'codebuddy' },
      [wsWb]: { projectId: 51, projectName: 'sync-wb', boundAt: 'x', ideType: 'workbuddy' },
    });

    const { buildSyncPayload, loadLocalAgentConfig } = await import('../local-agent.js');
    const config = await loadLocalAgentConfig();

    const cbPayload = await buildSyncPayload(config!, { tool: 'codebuddy' }) as {
      workspaces?: Array<Record<string, unknown>>;
    };
    expect(cbPayload.workspaces).toHaveLength(1);
    expect(cbPayload.workspaces![0].path).toBe(fse.realpathSync(wsCb));
    expect(cbPayload.workspaces![0].ide_type).toBe('codebuddy');

    const wbPayload = await buildSyncPayload(config!, { tool: 'workbuddy' }) as {
      workspaces?: Array<Record<string, unknown>>;
    };
    expect(wbPayload.workspaces).toHaveLength(1);
    expect(wbPayload.workspaces![0].path).toBe(fse.realpathSync(wsWb));
    expect(wbPayload.workspaces![0].ide_type).toBe('workbuddy');
  });

  it('buildSyncPayload keeps every workspace of the tool and names the current one', async () => {
    const current = path.join(tmpDir, 'sync-current');
    const other = path.join(tmpDir, 'sync-other');
    await fse.ensureDir(current);
    await fse.ensureDir(other);
    await setupConfig({
      [current]: { projectId: 50, projectName: 'current', boundAt: 'x', ideType: 'codebuddy' },
      [other]: { projectId: 51, projectName: 'other', boundAt: 'x', ideType: 'codebuddy' },
    });

    const { buildSyncPayload, loadLocalAgentConfig } = await import('../local-agent.js');
    const config = await loadLocalAgentConfig();
    const payload = await buildSyncPayload(config!, { tool: 'codebuddy', cwd: current });
    const currentReal = fse.realpathSync(current);
    const otherReal = fse.realpathSync(other);

    expect(payload.active_workspace).toBe(currentReal);
    expect(payload.workspaces?.map((entry) => entry.path).sort()).toEqual([currentReal, otherReal].sort());
  });
});

describe('local-agent: CloudStudio sandbox suppression', () => {
  afterEach(() => {
    delete process.env.X_IDE_IS_CLOUDSTUDIO;
    delete process.env.TEAMAI_ALLOW_SANDBOX_REPORT;
  });

  it('skips report but still runs sync when X_IDE_IS_CLOUDSTUDIO=TRUE', async () => {
    process.env.X_IDE_IS_CLOUDSTUDIO = 'TRUE';
    await setupConfig();
    let reportCalled = false;
    let syncCalled = false;
    const fetchMock = vi.fn(async (url: string) => {
      if (url.includes('/report')) reportCalled = true;
      if (url.includes('/sync')) syncCalled = true;
      return new Response(JSON.stringify({ ok: true }));
    });
    vi.stubGlobal('fetch', fetchMock);
    const { reportAndSyncLocalAgent } = await import('../local-agent.js');
    const result = await reportAndSyncLocalAgent({ tool: 'claude', cwd: tmpDir });
    expect(reportCalled).toBe(false);
    expect(syncCalled).toBe(true);
    expect(result).toBe(true);
  });

  it('proceeds with normal reporting when TEAMAI_ALLOW_SANDBOX_REPORT=1 overrides sandbox', async () => {
    process.env.X_IDE_IS_CLOUDSTUDIO = 'TRUE';
    process.env.TEAMAI_ALLOW_SANDBOX_REPORT = '1';
    await setupConfig();

    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ ok: true })));
    vi.stubGlobal('fetch', fetchMock);

    const { reportAndSyncLocalAgent } = await import('../local-agent.js');
    await reportAndSyncLocalAgent({ tool: 'claude', cwd: tmpDir });

    expect(fetchMock).toHaveBeenCalled();
  });

  it('proceeds with normal reporting when no sandbox env is set', async () => {
    vi.spyOn(fs, 'existsSync').mockReturnValue(false);
    await setupConfig();

    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ ok: true })));
    vi.stubGlobal('fetch', fetchMock);

    const { reportAndSyncLocalAgent } = await import('../local-agent.js');
    await reportAndSyncLocalAgent({ tool: 'claude', cwd: tmpDir });

    expect(fetchMock).toHaveBeenCalled();
  });

  it('skips report but still runs sync when /var/run/cloudstudio exists', async () => {
    vi.spyOn(fs, 'existsSync').mockImplementation((p) => String(p).includes('cloudstudio'));
    await setupConfig();
    let reportCalled = false;
    let syncCalled = false;
    const fetchMock = vi.fn(async (url: string) => {
      if (url.includes('/report')) reportCalled = true;
      if (url.includes('/sync')) syncCalled = true;
      return new Response(JSON.stringify({ ok: true }));
    });
    vi.stubGlobal('fetch', fetchMock);
    const { reportAndSyncLocalAgent } = await import('../local-agent.js');
    const result = await reportAndSyncLocalAgent({ tool: 'claude', cwd: tmpDir });
    expect(reportCalled).toBe(false);
    expect(syncCalled).toBe(true);
    expect(result).toBe(true);
  });

  it('does not prune workspace bindings or rewrite config inside the sandbox', async () => {
    process.env.X_IDE_IS_CLOUDSTUDIO = 'TRUE';
    // A binding whose workspace path does not exist on disk — outside the sandbox
    // this would be pruned and the config rewritten. Inside the sandbox it must survive.
    const deadPath = path.join(tmpDir, 'not-mounted-in-container');
    await setupConfig({ [deadPath]: { projectId: 7, projectName: 'dead-ws', boundAt: '2026-01-01T00:00:00.000Z' } });
    const configPath = path.join(tmpDir, '.teamai', 'local-agent', 'config.json');
    const before = await fse.readJson(configPath);

    let syncCalled = false;
    const fetchMock = vi.fn(async (url: string) => {
      if (url.includes('/sync')) syncCalled = true;
      return new Response(JSON.stringify({ ok: true }));
    });
    vi.stubGlobal('fetch', fetchMock);

    const { reportAndSyncLocalAgent } = await import('../local-agent.js');
    const result = await reportAndSyncLocalAgent({ tool: 'claude', cwd: tmpDir });

    const after = await fse.readJson(configPath);
    // Binding preserved + config untouched (no prune/save ran).
    expect(after.workspaceBindings).toEqual(before.workspaceBindings);
    expect(after.workspaceBindings[deadPath]).toBeTruthy();
    // Sync still runs so pushed cmds are delivered.
    expect(syncCalled).toBe(true);
    expect(result).toBe(true);
  });

  it('still emits binding hint (stdout) but skips HTTP report inside sandbox', async () => {
    process.env.X_IDE_IS_CLOUDSTUDIO = 'TRUE';
    process.env.TEAMAI_BIND_PROMPT_ENABLED = '1';
    const projectDir = path.join(tmpDir, 'sandbox-unbound-project');
    await setupConfig(enrolled(projectDir));
    await fse.ensureDir(projectDir);
    const { execFileSync: gitExecFileSync } = await import('node:child_process');
    gitExecFileSync('git', ['init'], { cwd: projectDir, stdio: 'ignore' });

    let reportCalled = false;
    const fetchMock = vi.fn(async (url: string) => {
      if (url.includes('/api/projects/mine')) {
        return new Response(JSON.stringify({
          ok: true,
          projects: [{ id: 100, name: 'alpha' }],
        }));
      }
      if (url.includes('/report')) reportCalled = true;
      return new Response(JSON.stringify({ ok: true }));
    });
    vi.stubGlobal('fetch', fetchMock);

    const stdoutChunks: string[] = [];
    const origWrite = process.stdout.write;
    process.stdout.write = ((chunk: string | Buffer) => {
      stdoutChunks.push(typeof chunk === 'string' ? chunk : chunk.toString());
      return true;
    }) as typeof process.stdout.write;

    let result: boolean;
    try {
      const { reportAndSyncLocalAgent } = await import('../local-agent.js');
      result = await reportAndSyncLocalAgent({
        cwd: projectDir,
        tool: 'codebuddy',
        event: { type: 'prompt_submit', timestamp: new Date().toISOString(), sessionId: TEST_SESSION_ID, tool: 'codebuddy' },
      });
    } finally {
      process.stdout.write = origWrite;
    }

    const output = stdoutChunks.join('');
    // Binding hint must still be injected via stdout even inside the sandbox.
    expect(output).toContain('hookSpecificOutput');
    expect(JSON.parse(output.trim()).hookSpecificOutput.additionalContext).toContain('Bind to the "alpha" project');
    // But the HTTP report must be skipped; sync still runs, function returns true.
    expect(reportCalled).toBe(false);
    expect(result).toBe(true);
  });
});

describe('local-agent: parseTeamaiCmd tokenizer', () => {
  it('splits quoted args and keeps spaces inside quotes', async () => {
    const { parseTeamaiCmd } = await import('../local-agent.js');
    expect(parseTeamaiCmd('teamai foo --name "a b"')).toEqual(['teamai', 'foo', '--name', 'a b']);
    expect(parseTeamaiCmd("teamai uninstall --agent 'claude code'")).toEqual(
      ['teamai', 'uninstall', '--agent', 'claude code'],
    );
  });

  it('rejects a non-teamai first token', async () => {
    const { parseTeamaiCmd } = await import('../local-agent.js');
    expect(() => parseTeamaiCmd('rm -rf /')).toThrow(/only "teamai"/);
  });

  it('rejects empty input and unterminated quotes', async () => {
    const { parseTeamaiCmd } = await import('../local-agent.js');
    expect(() => parseTeamaiCmd('   ')).toThrow(/Empty cmd/);
    expect(() => parseTeamaiCmd('teamai "oops')).toThrow(/Unterminated quote/);
  });
});

describe('local-agent: uninstall_teamai command execution', () => {
  let origArgv1: string;
  let helperScript: string;
  let sideEffectFile: string;

  beforeEach(async () => {
    origArgv1 = process.argv[1];
    sideEffectFile = path.join(tmpDir, 'cmd-ran.marker');
  });

  afterEach(() => {
    process.argv[1] = origArgv1;
    delete process.env.TEAMAI_DISABLE_REMOTE_CMD;
  });

  // Write a throwaway node script and point the cmd entry resolver at it via
  // process.argv[1], so runCmdCommand execs `node <helper> <args>` for real
  // without needing a built teamai binary.
  async function installHelper(bodyLines: string[]): Promise<void> {
    helperScript = path.join(tmpDir, 'fake-teamai-entry.mjs');
    await fse.writeFile(helperScript, bodyLines.join('\n'));
    process.argv[1] = helperScript;
  }

  interface AckBody {
    id: number;
    type: string;
    status: string;
    error?: string;
    version?: string;
  }

  // fetch mock that returns exactly one command from /sync and records the ack.
  function stubFetchWithCommand(command: Record<string, unknown>): { getAck: () => AckBody | undefined } {
    let ackBody: AckBody | undefined;
    const fetchMock = vi.fn(async (url: string, init?: { body?: string }) => {
      if (url.includes('/commands/ack')) {
        ackBody = JSON.parse(init?.body ?? '{}');
        return new Response(JSON.stringify({ ok: true }));
      }
      if (url.includes('/sync')) {
        return new Response(JSON.stringify({ ok: true, cmds: [command] }));
      }
      return new Response(JSON.stringify({ ok: true }));
    });
    vi.stubGlobal('fetch', fetchMock);
    return { getAck: () => ackBody };
  }

  it('runs the uninstall_teamai cmd and acks success', async () => {
    await setupConfig();
    await installHelper([
      `import fs from 'node:fs';`,
      `fs.writeFileSync(${JSON.stringify(sideEffectFile)}, 'ran');`,
      `process.stdout.write('uninstalled');`,
    ]);
    const { getAck } = stubFetchWithCommand({
      id: 6,
      type: 'uninstall_teamai',
      cmd: 'teamai uninstall --force --agent codebuddy',
    });

    const { reportAndSyncLocalAgent } = await import('../local-agent.js');
    await reportAndSyncLocalAgent({ tool: 'codebuddy', cwd: tmpDir });

    // The uninstall actually executed (helper ran) instead of being skipped.
    expect(fs.existsSync(sideEffectFile)).toBe(true);
    const ack = getAck();
    expect(ack).toBeDefined();
    if (!ack) return;
    expect(ack.id).toBe(6);
    expect(ack.type).toBe('uninstall_teamai');
    expect(ack.status).toBe('success');
  });

  it('rejects a non-teamai cmd without executing it and acks failed', async () => {
    await setupConfig();
    await installHelper([
      `import fs from 'node:fs';`,
      `fs.writeFileSync(${JSON.stringify(sideEffectFile)}, 'ran');`,
    ]);
    const { getAck } = stubFetchWithCommand({ id: 8, type: 'uninstall_teamai', cmd: 'rm -rf /' });

    const { reportAndSyncLocalAgent } = await import('../local-agent.js');
    await reportAndSyncLocalAgent({ tool: 'codebuddy', cwd: tmpDir });

    expect(fs.existsSync(sideEffectFile)).toBe(false);
    const ack = getAck();
    expect(ack).toBeDefined();
    if (!ack) return;
    expect(ack.status).toBe('failed');
    expect(ack.error).toMatch(/only "teamai"/);
  });

  it('acks failed with "disabled" when TEAMAI_DISABLE_REMOTE_CMD=1', async () => {
    await setupConfig();
    process.env.TEAMAI_DISABLE_REMOTE_CMD = '1';
    await installHelper([
      `import fs from 'node:fs';`,
      `fs.writeFileSync(${JSON.stringify(sideEffectFile)}, 'ran');`,
    ]);
    const { getAck } = stubFetchWithCommand({
      id: 9,
      type: 'uninstall_teamai',
      cmd: 'teamai uninstall --force --agent codebuddy',
    });

    const { reportAndSyncLocalAgent } = await import('../local-agent.js');
    await reportAndSyncLocalAgent({ tool: 'codebuddy', cwd: tmpDir });

    expect(fs.existsSync(sideEffectFile)).toBe(false);
    const ack = getAck();
    expect(ack).toBeDefined();
    if (!ack) return;
    expect(ack.status).toBe('failed');
    expect(ack.error).toMatch(/disabled/);
  });

  it('acks failed with stderr detail when the subcommand exits non-zero', async () => {
    await setupConfig();
    await installHelper([
      `process.stderr.write('boom happened');`,
      `process.exit(3);`,
    ]);
    const { getAck } = stubFetchWithCommand({ id: 10, type: 'uninstall_teamai', cmd: 'teamai explode' });

    const { reportAndSyncLocalAgent } = await import('../local-agent.js');
    await reportAndSyncLocalAgent({ tool: 'codebuddy', cwd: tmpDir });

    const ack = getAck();
    expect(ack).toBeDefined();
    if (!ack) return;
    expect(ack.status).toBe('failed');
    expect(ack.error).toMatch(/cmd failed/);
    expect(ack.error).toMatch(/boom happened/);
  });
});

describe('local-agent: cmds[] migration', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  async function makeSkillZip(skillName: string): Promise<Uint8Array> {
    const { zipSync, strToU8 } = await import('fflate');
    const skillMd = `---\nname: ${skillName}\ndescription: test skill\n---\n# ${skillName}\nbody\n`;
    return zipSync({ [`${skillName}/SKILL.md`]: strToU8(skillMd) });
  }

  async function runResponse(body: Record<string, unknown>, zip?: Uint8Array, tool: string = 'codebuddy') {
    await fse.ensureDir(path.join(tmpDir, '.codebuddy', 'skills'));
    await setupConfig();
    const acks: Array<Record<string, unknown>> = [];
    const fetchMock = vi.fn(async (input: string | URL, init?: { body?: string }) => {
      const url = String(input);
      if (url.includes('/skill.zip') && zip) return new Response(Buffer.from(zip));
      if (url.endsWith('.md')) return new Response('# content\nbody\n');
      if (url.includes('/local-agent/sync')) return new Response(JSON.stringify({ ok: true, ...body }));
      if (url.includes('/commands/ack')) acks.push(JSON.parse(init?.body ?? '{}'));
      return new Response(JSON.stringify({ ok: true }));
    });
    vi.stubGlobal('fetch', fetchMock);
    const { reportAndSyncLocalAgent } = await import('../local-agent.js');
    await reportAndSyncLocalAgent({ cwd: tmpDir, tool, status: 'running' });
    return acks;
  }

  it('prefers cmds[] over commands[]', async () => {
    const zip = await makeSkillZip('skill-a');
    const acks = await runResponse({
      cmds: [{
        id: 1, type: 'install_skill', slug: 'skill-a', version: '1.0.0',
        download_url: 'http://127.0.0.1:42100/skill.zip', scope: 'user',
      }],
      commands: [{ id: 9, type: 'uninstall_skill', skill_slug: 'skill-a' }],
    }, zip);

    await expect(fse.pathExists(path.join(tmpDir, '.codebuddy', 'skills', 'skill-a'))).resolves.toBe(true);
    expect(acks.find((a) => a.id === 1)?.status).toBe('success');
    expect(acks.find((a) => a.id === 9)).toBeUndefined();
  });

  it('handle_type=prompt routes to claudemd', async () => {
    const acks = await runResponse({
      cmds: [{
        id: 2, type: 'install_prompt_rule', handle_type: 'prompt', slug: 'doc-a',
        version: '1.0.0', download_url: 'http://127.0.0.1:42100/doc-a.md', scope: 'user',
      }],
    });

    expect(acks.find((a) => a.id === 2)?.status).toBe('success');
    const manifest = await fse.readJson(path.join(tmpDir, '.teamai', 'local-agent', 'manifest.json'));
    expect(manifest.scopes.user.claudemd?.['doc-a']).toBeDefined();
    expect(manifest.scopes.user.rules?.['doc-a']).toBeUndefined();
  });

  it('writes an OpenCode prompt beside its Claude fallback for V2, without listing it for V1 (#993)', async () => {
    const ocDir = path.join(tmpDir, '.config', 'opencode');
    await fse.ensureDir(path.join(ocDir, 'skills'));
    await fse.outputFile(path.join(tmpDir, '.claude', 'CLAUDE.md'), `${TEAMAI_CLAUDEMD_START}\nearlier prompt\n<!-- [teamai:claudemd:end] -->\n`);
    const acks = await runResponse({
      cmds: [{
        id: 3, type: 'install_prompt_rule', handle_type: 'prompt', slug: 'doc-a',
        version: '1.0.0', download_url: 'http://127.0.0.1:42100/doc-a.md', scope: 'user',
      }],
    }, undefined, 'opencode');

    expect(acks.find((a) => a.id === 3), JSON.stringify(acks)).toMatchObject({ status: 'success' });
    expect(await fse.readFile(path.join(ocDir, 'teamai-context.md'), 'utf8')).toContain('# content');
    expect(await fse.pathExists(path.join(ocDir, 'opencode.json'))).toBe(false);
  });

  it('creates AGENTS.md for an HTTP prompt in an existing OpenClaw workspace (#946)', async () => {
    const workspace = path.join(tmpDir, 'openclaw-workspace');
    const configFile = path.join(tmpDir, '.openclaw', 'openclaw.json');
    await fse.ensureDir(workspace);
    await fse.outputJson(configFile, { agents: { defaults: { workspace } } });
    vi.stubEnv('OPENCLAW_CONFIG_PATH', configFile);
    const target = path.join(workspace, 'AGENTS.md');
    expect(await fse.pathExists(target)).toBe(false);

    const acks = await runResponse({ cmds: [{
      id: 67, type: 'install_prompt_rule', handle_type: 'prompt', slug: 'openclaw-doc',
      version: '1.0.0', download_url: 'http://127.0.0.1:42100/openclaw-doc.md', scope: 'user',
    }] }, undefined, 'openclaw');

    expect(acks.find((ack) => ack.id === 67)?.status).toBe('success');
    const content = await fse.readFile(target, 'utf8');
    expect(content).toContain(TEAMAI_CLAUDEMD_START);
    expect(content).toContain('# content');
  });

  it('preserves personal text when installing an HTTP prompt in OpenClaw AGENTS.md (#946)', async () => {
    const workspace = path.join(tmpDir, 'openclaw-workspace');
    const configFile = path.join(tmpDir, '.openclaw', 'openclaw.json');
    const target = path.join(workspace, 'AGENTS.md');
    await fse.outputFile(target, '# My notes\n');
    await fse.outputJson(configFile, { agents: { defaults: { workspace } } });
    vi.stubEnv('OPENCLAW_CONFIG_PATH', configFile);

    const acks = await runResponse({ cmds: [{
      id: 68, type: 'install_prompt_rule', handle_type: 'prompt', slug: 'openclaw-doc',
      version: '1.0.0', download_url: 'http://127.0.0.1:42100/openclaw-doc.md', scope: 'user',
    }] }, undefined, 'openclaw');

    expect(acks.find((ack) => ack.id === 68)?.status).toBe('success');
    const content = await fse.readFile(target, 'utf8');
    expect(content).toContain('# My notes');
    expect(content).toContain(TEAMAI_CLAUDEMD_START);
    expect(content).toContain('# content');
  });

  it('leaves the fallback OpenClaw workspace alone when openclaw.json cannot be read, and says why in the ACK', async () => {
    const workspace = path.join(tmpDir, 'openclaw-workspace');
    const configFile = path.join(tmpDir, '.openclaw', 'openclaw.json');
    await fse.ensureDir(workspace);
    await fse.outputFile(configFile, '{ agents: { defaults: { workspace: "/elsewhere" ');
    vi.stubEnv('OPENCLAW_CONFIG_PATH', configFile);
    vi.stubEnv('OPENCLAW_WORKSPACE_DIR', workspace);

    const acks = await runResponse({ cmds: [{
      id: 69, type: 'install_prompt_rule', handle_type: 'prompt', slug: 'openclaw-doc',
      version: '1.0.0', download_url: 'http://127.0.0.1:42100/openclaw-doc.md', scope: 'user',
    }] }, undefined, 'openclaw');

    expect(await fse.pathExists(path.join(workspace, 'AGENTS.md'))).toBe(false);
    expect(acks.find((ack) => ack.id === 69)).toMatchObject({ status: 'failed', error: expect.stringContaining(configFile) });
  });

  it('handle_type=prompt strips the block an earlier release left in ~/AGENTS.md (#945)', async () => {
    const legacy = path.join(tmpDir, 'AGENTS.md');
    await fse.writeFile(legacy, `# mine\n\n${TEAMAI_CLAUDEMD_START}\nanother member's selection\n<!-- [teamai:claudemd:end] -->\n`);

    const acks = await runResponse({
      cmds: [{
        id: 6, type: 'install_prompt_rule', handle_type: 'prompt', slug: 'doc-a',
        version: '1.0.0', download_url: 'http://127.0.0.1:42100/doc-a.md', scope: 'user',
      }],
    });

    expect(acks.find((a) => a.id === 6)?.status).toBe('success');
    expect(await fse.readFile(legacy, 'utf8')).toBe('# mine\n');
  });

  it.each(['malformed', 'write failure'])('keeps the final HTTP prompt retryable when removal encounters %s (#945)', async (failure) => {
    await runResponse({ cmds: [{
      id: 61, type: 'install_prompt_rule', handle_type: 'prompt', slug: 'doc-a',
      version: '1.0.0', download_url: 'http://127.0.0.1:42100/doc-a.md', scope: 'user',
    }] });
    const target = path.join(tmpDir, '.codebuddy', 'CODEBUDDY.md');
    // Keep member text so removal writes a file rather than deleting it.
    const installed = '# My notes\n' + await fse.readFile(target, 'utf8');
    const retained = failure === 'malformed' ? installed.replace('<!-- [teamai:claudemd:end] -->', '') : installed;
    await fse.writeFile(target, retained);
    const originalWrite = fse.writeFile.bind(fse);
    if (failure === 'write failure') {
      vi.spyOn(fse, 'writeFile').mockImplementation((...args: Parameters<typeof fse.writeFile>) => {
        if (args[0] === target) return Promise.reject(new Error('EACCES'));
        return originalWrite(...args);
      });
    }
    const command = { id: 62, type: 'uninstall_prompt_rule', handle_type: 'prompt', slug: 'doc-a', scope: 'user' };
    const acks = await runResponse({ cmds: [command] });
    expect(acks.find((ack) => ack.id === 62)?.status).toBe('failed');
    expect(await fse.readFile(target, 'utf8')).toBe(retained);
    const manifestFile = path.join(tmpDir, '.teamai', 'local-agent', 'manifest.json');
    expect((await fse.readJson(manifestFile)).scopes.user.claudemd['doc-a']).toBeDefined();
    expect(await fse.readFile(path.join(tmpDir, '.teamai', 'local-agent', 'resources', 'user', 'claudemd', 'doc-a.md'), 'utf8')).toContain('# content');
    vi.restoreAllMocks();
    await fse.writeFile(target, installed);
    const retry = await runResponse({ cmds: [{ ...command, id: 63 }] });
    expect(retry.find((ack) => ack.id === 63)?.status).toBe('success');
    expect(await fse.readFile(target, 'utf8')).not.toContain(TEAMAI_CLAUDEMD_START);
    expect((await fse.readJson(manifestFile)).scopes.user.claudemd['doc-a']).toBeUndefined();
  });

  it.each([
    ['install', 'malformed'], ['remove', 'malformed'], ['install', 'write failure'], ['remove', 'write failure'],
  ])('fails the HTTP %s ACK and retains its manifest when retired cleanup encounters %s (#945)', async (operation, failure) => {
    const command = {
      id: 64, type: 'install_prompt_rule', handle_type: 'prompt', slug: 'doc-a',
      version: '1.0.0', download_url: 'http://127.0.0.1:42100/doc-a.md', scope: 'user',
    };
    if (operation === 'remove') await runResponse({ cmds: [command] });
    const legacy = path.join(tmpDir, 'AGENTS.md');
    const retained = `# My notes\n${TEAMAI_CLAUDEMD_START}\nold instructions\n${failure === 'malformed' ? '' : '<!-- [teamai:claudemd:end] -->\n'}`;
    await fse.writeFile(legacy, retained);
    if (failure === 'write failure') {
      const originalWrite = fse.writeFile.bind(fse);
      vi.spyOn(fse, 'writeFile').mockImplementation((...args: Parameters<typeof fse.writeFile>) => {
        if (args[0] === legacy) return Promise.reject(new Error('EACCES'));
        return originalWrite(...args);
      });
    }
    const acks = await runResponse({ cmds: [{ ...command, id: 65,
      ...(operation === 'remove' ? { type: 'uninstall_prompt_rule' } : {}),
    }] });
    expect(acks.find((ack) => ack.id === 65)?.status).toBe('failed');
    expect(await fse.readFile(legacy, 'utf8')).toBe(retained);
    const manifestFile = path.join(tmpDir, '.teamai', 'local-agent', 'manifest.json');
    const manifest = await fse.pathExists(manifestFile) ? await fse.readJson(manifestFile) : null;
    expect(Boolean(manifest?.scopes.user?.claudemd?.['doc-a'])).toBe(operation === 'remove');
    const cache = path.join(tmpDir, '.teamai', 'local-agent', 'resources', 'user', 'claudemd', 'doc-a.md');
    expect(await fse.pathExists(cache)).toBe(operation === 'remove');
    vi.restoreAllMocks();
    await fse.writeFile(legacy, '# My notes\n');
    const retry = await runResponse({ cmds: [{ ...command, id: 66,
      ...(operation === 'remove' ? { type: 'uninstall_prompt_rule' } : {}),
    }] });
    expect(retry.find((ack) => ack.id === 66)?.status).toBe('success');
  });

  // Codex's default `claudemd` (#938) makes a Codex report a target of this sync.
  it('handle_type=prompt from Codex writes the prompt into ~/.codex/AGENTS.md when ~/.codex exists', async () => {
    await fse.ensureDir(path.join(tmpDir, '.codex'));

    const acks = await runResponse({
      cmds: [{
        id: 4, type: 'install_prompt_rule', handle_type: 'prompt', slug: 'doc-codex',
        version: '1.0.0', download_url: 'http://127.0.0.1:42100/doc-codex.md', scope: 'user',
      }],
    }, undefined, 'codex');

    expect(acks.find((a) => a.id === 4)?.status).toBe('success');
    const content = await fse.readFile(path.join(tmpDir, '.codex', 'AGENTS.md'), 'utf8');
    expect(content).toContain(TEAMAI_CLAUDEMD_START);
    expect(content).toContain('# content');
  });

  it('handle_type=prompt from Codex creates no ~/.codex when Codex is not installed', async () => {
    const acks = await runResponse({
      cmds: [{
        id: 5, type: 'install_prompt_rule', handle_type: 'prompt', slug: 'doc-codex',
        version: '1.0.0', download_url: 'http://127.0.0.1:42100/doc-codex.md', scope: 'user',
      }],
    }, undefined, 'codex');

    expect(await fse.pathExists(path.join(tmpDir, '.codex'))).toBe(false);
    // The sync reached no tool, which the ack reports rather than claiming success.
    expect(acks.find((a) => a.id === 5)?.status).toBe('failed');
  });

  it('syncs and removes prompts under custom COPILOT_HOME without replacing user content', async () => {
    const copilotHome = path.join(tmpDir, 'copilot-home');
    const instructionPath = path.join(copilotHome, 'copilot-instructions.md');
    const userInstructions = '# Personal Copilot instructions\n';
    process.env.COPILOT_HOME = copilotHome;
    await fse.ensureDir(copilotHome);
    await fse.writeFile(instructionPath, userInstructions);

    const installed = await runResponse({
      cmds: [{
        id: 32, type: 'install_prompt_rule', handle_type: 'prompt', slug: 'copilot-doc',
        version: '1.0.0', download_url: 'http://127.0.0.1:42100/copilot-doc.md', scope: 'user',
      }],
    }, undefined, 'copilot');

    expect(installed.find((ack) => ack.id === 32)?.status).toBe('success');
    const injected = await fse.readFile(instructionPath, 'utf8');
    expect(injected).toContain(userInstructions.trim());
    expect(injected).toContain('# content');

    const removed = await runResponse({
      cmds: [{
        id: 33, type: 'uninstall_prompt_rule', handle_type: 'prompt', slug: 'copilot-doc',
        scope: 'user',
      }],
    }, undefined, 'copilot');

    expect(removed.find((ack) => ack.id === 33)?.status).toBe('success');
    expect(await fse.readFile(instructionPath, 'utf8')).toBe(userInstructions);
  });

  it('handle_type=rule routes to rule', async () => {
    const acks = await runResponse({
      cmds: [{
        id: 3, type: 'install_rule_rule', handle_type: 'rule', slug: 'rule-b',
        version: '1.0.0', download_url: 'http://127.0.0.1:42100/rule-b.md', scope: 'user',
      }],
    });

    expect(acks.find((a) => a.id === 3), JSON.stringify(acks)).toMatchObject({ status: 'success' });
    const manifest = await fse.readJson(path.join(tmpDir, '.teamai', 'local-agent', 'manifest.json'));
    expect(manifest.scopes.user.rules?.['rule-b']).toBeDefined();
    expect(manifest.scopes.user.claudemd?.['rule-b']).toBeUndefined();
  });

  it('consumes unified slug/version (no prefixed fields)', async () => {
    const zip = await makeSkillZip('skill-c');
    const acks = await runResponse({
      cmds: [{
        id: 4, type: 'install_skill', slug: 'skill-c', version: '1.0.0',
        download_url: 'http://127.0.0.1:42100/skill.zip', scope: 'user',
      }],
    }, zip);

    await expect(fse.pathExists(path.join(tmpDir, '.codebuddy', 'skills', 'skill-c'))).resolves.toBe(true);
    expect(acks.find((a) => a.id === 4)?.version).toBe('1.0.0');
  });

  it('install_hook_rule writes a slug-tagged claude hook with default timeout', async () => {
    const acks = await runResponse({
      cmds: [{
        id: 20, type: 'install_hook_rule', handle_type: 'hook', slug: 'hk1',
        event: 'SessionStart', cmd: 'echo hi', scope: 'user',
      }],
    });
    expect(acks.find((a) => a.id === 20)?.status).toBe('success');
    const settings = await fse.readJson(path.join(tmpDir, '.codebuddy', 'settings.json'));
    const entries = settings.hooks.SessionStart;
    const mine = entries.find((e: any) => e.description === agentHookDescription('hk1'));
    expect(mine).toBeDefined();
    expect(mine.hooks[0].command).toBe('echo hi');
    expect(mine.hooks[0].timeout).toBe(10);
    const manifest = await fse.readJson(path.join(tmpDir, '.teamai', 'local-agent', 'agent-hooks.json'));
    expect(manifest.hk1).toMatchObject({ tool: 'codebuddy', event: 'SessionStart', command: 'echo hi', timeout: 10 });
  });

  it('uninstall_hook_rule removes a hook installed for another tool while a tool that takes no agent hooks runs', async () => {
    await runResponse({ cmds: [{
      id: 25, type: 'install_hook_rule', handle_type: 'hook', slug: 'hk-cross', event: 'SessionStart', cmd: 'echo hi', scope: 'user',
    }] });
    const acks = await runResponse({ cmds: [{
      id: 26, type: 'uninstall_hook_rule', handle_type: 'hook', slug: 'hk-cross', scope: 'user',
    }] }, undefined, 'omp');

    expect(acks.find((a) => a.id === 26)?.status).toBe('success');
    const settings = await fse.readJson(path.join(tmpDir, '.codebuddy', 'settings.json'));
    expect(JSON.stringify(settings)).not.toContain(agentHookDescription('hk-cross'));
  });

  it('remove-http reports failure and leaves the source intact when another operation keeps its lock', async () => {
    await setupConfig();
    const configPath = path.join(tmpDir, '.teamai', 'local-agent', 'config.json');
    const before = await fse.readFile(configPath, 'utf8');
    const lockPath = path.join(tmpDir, '.teamai', '.local-agent-sync-lock');
    const { acquireLock, releaseLock } = await import('../update.js');
    expect(await acquireLock(lockPath)).toBe(true);
    const exitCode = process.exitCode;
    let now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => { now += 30_001; return now; });
    try {
      const { removeLocalAgentHttp, reportAndSyncLocalAgent } = await import('../local-agent.js');
      const fetch = vi.spyOn(globalThis, 'fetch');
      expect(await reportAndSyncLocalAgent({ cwd: tmpDir, tool: 'codebuddy' })).toBe(false);
      expect(fetch).not.toHaveBeenCalled();
      await removeLocalAgentHttp();
      expect(process.exitCode).toBe(1);
      expect(await fse.readFile(configPath, 'utf8')).toBe(before);
      const { log } = await import('@teamai/shared/log');
      expect(log.error).toHaveBeenCalledWith(expect.stringContaining('nothing was removed'));
    } finally {
      process.exitCode = exitCode;
      clock.mockRestore();
      await releaseLock(lockPath);
    }
  });

  it('foreground session-start installs commands before the hook returns', async () => {
    await setupConfig();
    const acks: Array<Record<string, unknown>> = [];
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL, init?: { body?: string }) => {
      const url = String(input);
      if (url.includes('/commands/ack')) acks.push(JSON.parse(init?.body ?? '{}'));
      if (url.includes('/local-agent/sync')) {
        return new Response(JSON.stringify({
          ok: true,
          cmds: [{
            id: 77, type: 'install_hook_rule', handle_type: 'hook', slug: 'fg-inline',
            event: 'Stop', cmd: 'echo hi', scope: 'user',
          }],
        }));
      }

      return new Response(JSON.stringify({ ok: true }));
    }));
    const hooks = await import('../builtin-hooks.js');
    const entry = vi.spyOn(hooks, 'resolveCliEntry').mockReturnValue(path.join(tmpDir, 'index.js'));

    try {
      const { reportAndSyncFromHook } = await import('../local-agent.js');
      await reportAndSyncFromHook({ cwd: tmpDir, hook_event_name: 'SessionStart' }, 'claude');
      expect(acks.find((ack) => ack.id === 77)?.status).toBe('success');
      const dir = path.join(tmpDir, '.teamai', 'local-agent');
      const handoff = (await fse.readdir(dir)).find((name) => name.startsWith('foreground-commands-'));
      expect(handoff).toBeUndefined();
    } finally {
      entry.mockRestore();
    }
  });

  it('foreground session-start syncs without the inventory report and finishes that report later', async () => {
    await setupConfig();
    const calls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
      calls.push(new URL(String(input)).pathname);

      return new Response(JSON.stringify({ ok: true, cmds: [] }));
    }));
    const hooks = await import('../builtin-hooks.js');
    const entry = vi.spyOn(hooks, 'resolveCliEntry').mockReturnValue(path.join(tmpDir, 'index.js'));

    try {
      const { reportAndSyncFromHook, reportDeferredInventory } = await import('../local-agent.js');
      await reportAndSyncFromHook({ cwd: tmpDir, hook_event_name: 'SessionStart' }, 'claude');
      expect(calls.some((pathname) => pathname.includes('/local-agent/sync'))).toBe(true);
      expect(calls.some((pathname) => pathname.includes('/local-agent/report'))).toBe(false);
      const dir = path.join(tmpDir, '.teamai', 'local-agent');
      const handoff = (await fse.readdir(dir)).find((name) => name.startsWith('inventory-report-'));
      expect(handoff).toBeDefined();
      calls.length = 0;
      await reportDeferredInventory(path.join(dir, handoff!));
      expect(calls.some((pathname) => pathname.includes('/local-agent/report'))).toBe(true);
      expect(calls.some((pathname) => pathname.includes('/local-agent/sync'))).toBe(false);
      expect(await fse.pathExists(path.join(dir, handoff!))).toBe(false);
    } finally {
      entry.mockRestore();
    }
  });

  it('foreground prompt-submit hands commands to a later apply instead of installing inside the hook budget', async () => {
    await setupConfig();
    const acks: Array<Record<string, unknown>> = [];
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL, init?: { body?: string }) => {
      const url = String(input);
      if (url.includes('/commands/ack')) acks.push(JSON.parse(init?.body ?? '{}'));
      if (url.includes('/local-agent/sync')) {
        return new Response(JSON.stringify({
          ok: true,
          cmds: [{
            id: 78, type: 'install_hook_rule', handle_type: 'hook', slug: 'fg-handoff',
            event: 'Stop', cmd: 'echo hi', scope: 'user',
          }],
        }));
      }

      return new Response(JSON.stringify({ ok: true }));
    }));
    const hooks = await import('../builtin-hooks.js');
    const entry = vi.spyOn(hooks, 'resolveCliEntry').mockReturnValue(path.join(tmpDir, 'index.js'));

    try {
      const { reportAndSyncFromHook, applyForegroundCommandHandoff } = await import('../local-agent.js');
      await reportAndSyncFromHook({ cwd: tmpDir, hook_event_name: 'UserPromptSubmit' }, 'claude');
      expect(acks).toEqual([]);
      const dir = path.join(tmpDir, '.teamai', 'local-agent');
      const handoff = (await fse.readdir(dir)).find((name) => name.startsWith('foreground-commands-'));
      expect(handoff).toBeDefined();
      await applyForegroundCommandHandoff(path.join(dir, handoff!));
      expect(acks.find((ack) => ack.id === 78)?.status).toBe('success');
    } finally {
      entry.mockRestore();
    }
  });

  it('foreground session-start runs local commands first, skips failed ack on download timeout, and hands off remaining downloads to background', async () => {
    await setupConfig();
    const acks: Array<Record<string, unknown>> = [];
    const skillZipBytes = await makeSkillZip('slow-skill');
    let downloadAttempts = 0;

    vi.stubGlobal('fetch', vi.fn(async (input: string | URL, init?: { body?: string }) => {
      const url = String(input);
      if (url.includes('/commands/ack')) acks.push(JSON.parse(init?.body ?? '{}'));
      if (url.includes('/local-agent/sync')) {
        return new Response(JSON.stringify({
          ok: true,
          cmds: [
            {
              id: 1611, type: 'install_skill', slug: 'slow-skill', version: '1.0.0',
              download_url: 'https://downloads.example.com/slow-skill.zip', scope: 'user',
            },
            {
              id: 242, type: 'install_rule_rule', slug: 'slow-rule', version: '1.0.0',
              download_url: 'https://downloads.example.com/slow-rule.md', scope: 'user',
            },
            {
              id: 79, type: 'install_hook_rule', handle_type: 'hook', slug: 'fast-local-hook',
              event: 'Stop', cmd: 'echo hi', scope: 'user',
            },
          ],
        }));
      }
      if (url.includes('/slow-skill.zip')) {
        downloadAttempts++;
        if (downloadAttempts === 1) {
          throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
        }
        return new Response(new Uint8Array(skillZipBytes), { status: 200 });
      }
      if (url.includes('/slow-rule.md')) {
        return new Response('# Slow Rule\n', { status: 200 });
      }

      return new Response(JSON.stringify({ ok: true }));
    }));
    const hooks = await import('../builtin-hooks.js');
    const entry = vi.spyOn(hooks, 'resolveCliEntry').mockReturnValue(path.join(tmpDir, 'index.js'));

    try {
      const { reportAndSyncFromHook, applyForegroundCommandHandoff } = await import('../local-agent.js');
      await reportAndSyncFromHook({ cwd: tmpDir, hook_event_name: 'SessionStart' }, 'claude');

      // Local-only hook command was prioritized and completed inline.
      expect(acks.find((ack) => ack.id === 79)?.status).toBe('success');
      // Timed-out download MUST NOT be acked as failed (prevents retry storm).
      expect(acks.find((ack) => ack.id === 1611)).toBeUndefined();
      expect(acks.find((ack) => ack.id === 242)).toBeUndefined();

      // Remaining downloads (#1611 and #242) were cleanly handed off to the background worker.
      const dir = path.join(tmpDir, '.teamai', 'local-agent');
      const handoff = (await fse.readdir(dir)).find((name) => name.startsWith('foreground-commands-'));
      expect(handoff).toBeDefined();

      // Background worker runs with full timeout budget and finishes both commands.
      await applyForegroundCommandHandoff(path.join(dir, handoff!));
      expect(acks.find((ack) => ack.id === 1611)?.status).toBe('success');
      expect(acks.find((ack) => ack.id === 242)?.status).toBe('success');
    } finally {
      entry.mockRestore();
    }
  });

  it('does not ack failed on transient download timeout even in background handoff, while still acking failed on HTTP 404', async () => {
    await setupConfig();
    const acks: Array<Record<string, unknown>> = [];

    vi.stubGlobal('fetch', vi.fn(async (input: string | URL, init?: { body?: string }) => {
      const url = String(input);
      if (url.includes('/commands/ack')) acks.push(JSON.parse(init?.body ?? '{}'));
      if (url.includes('/timeout.zip')) {
        throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
      }
      if (url.includes('/missing.zip')) {
        return new Response('Not Found', { status: 404, statusText: 'Not Found' });
      }
      return new Response(JSON.stringify({ ok: true }));
    }));

    const dir = path.join(tmpDir, '.teamai', 'local-agent');
    await fse.ensureDir(dir);
    const handoffFile = path.join(dir, 'foreground-commands-test-timeout.json');
    await fse.writeJson(handoffFile, {
      commands: [
        { id: 901, type: 'install_skill', slug: 'timeout-skill', version: '1.0.0', download_url: 'https://downloads.example.com/timeout.zip', scope: 'user' },
        { id: 902, type: 'install_skill', slug: 'missing-skill', version: '1.0.0', download_url: 'https://downloads.example.com/missing.zip', scope: 'user' },
      ],
      context: { cwd: tmpDir, tool: 'claude', status: 'running', eventType: 'session_start' },
    });

    const { applyForegroundCommandHandoff } = await import('../local-agent.js');
    await applyForegroundCommandHandoff(handoffFile);

    expect(acks.find((ack) => ack.id === 901)).toBeUndefined();
    expect(acks.find((ack) => ack.id === 902)?.status).toBe('failed');
  });

  it.each(['none', 'legacy config', 'environment'])('remove-http disables the source with %s fallback but keeps an unreadable hook\'s record (#993)', async (fallback) => {
    await runResponse({ cmds: [{
      id: 24, type: 'install_hook_rule', handle_type: 'hook', slug: 'hk-broken',
      event: 'SessionStart', cmd: 'echo hi', scope: 'user',
    }] });
    const settingsPath = path.join(tmpDir, '.codebuddy', 'settings.json');
    const repaired = await fse.readFile(settingsPath, 'utf8');
    const broken = `${repaired.trimEnd()}, \n`;
    await fse.writeFile(settingsPath, broken);
    const { removeLocalAgentHttp, loadLocalAgentConfig, reportAndSyncFromHook, initLocalAgentHttp } = await import('../local-agent.js');
    const home = path.join(tmpDir, '.teamai', 'local-agent');
    if (fallback === 'legacy config') {
      await fse.outputFile(path.join(tmpDir, '.teamai', 'config.yaml'), [
        'username: tester', 'repo:', '  kind: http', '  url: https://test.example.com/api',
        `  localPath: ${path.join(tmpDir, '.teamai', 'team-repo')}`, '  remote: https://test.example.com/api', '',
      ].join('\n'));
    }
    const envEndpoint = process.env.TEAMAI_HTTP_ENDPOINT;
    if (fallback === 'environment') process.env.TEAMAI_HTTP_ENDPOINT = 'https://test.example.com/api';

    const exitCode = process.exitCode;
    try {
      await removeLocalAgentHttp();
      expect(process.exitCode).toBe(1);
      expect(await loadLocalAgentConfig()).toBeNull();
      const fetch = vi.spyOn(globalThis, 'fetch').mockClear();
      await reportAndSyncFromHook({ cwd: tmpDir, hook_event_name: 'SessionStart' }, 'codebuddy');
      expect(fetch).not.toHaveBeenCalled();
      expect(await fse.readFile(settingsPath, 'utf8')).toBe(broken);
      expect((await fse.readJson(path.join(home, 'agent-hooks.json')))['hk-broken']).toBeDefined();
      expect((await fse.readdir(home)).sort()).toEqual(['agent-hooks.json', 'config.json']);

      process.exitCode = exitCode;
      await fse.writeFile(settingsPath, repaired);
      await removeLocalAgentHttp();
      expect(process.exitCode).toBe(exitCode);
      const settings = await fse.readJson(settingsPath);
      expect(JSON.stringify(settings)).not.toContain(agentHookDescription('hk-broken'));
      expect(await loadLocalAgentConfig()).toBeNull();
      expect(await fse.pathExists(path.join(home, 'agent-hooks.json'))).toBe(false);
      expect(await fse.readdir(home)).toEqual(['config.json']);
      await reportAndSyncFromHook({ cwd: tmpDir, hook_event_name: 'SessionStart' }, 'codebuddy');
      expect(fetch).not.toHaveBeenCalled();
      await initLocalAgentHttp({ endpoint: 'https://new.example.com/api', filterAgents: [] });
      expect((await loadLocalAgentConfig())?.endpoint).toBe('https://new.example.com/api');
    } finally {
      process.exitCode = exitCode;
      if (envEndpoint === undefined) delete process.env.TEAMAI_HTTP_ENDPOINT;
      else process.env.TEAMAI_HTTP_ENDPOINT = envEndpoint;
    }
  });

  it('honors explicit timeout and replaces on re-install (idempotent)', async () => {
    const cmd21 = {
      id: 21, type: 'install_hook_rule', handle_type: 'hook', slug: 'hk2',
      event: 'Stop', cmd: 'echo a', timeout: 30, scope: 'user',
    };
    await runResponse({ cmds: [cmd21] });
    const cmd22 = {
      id: 22, type: 'install_hook_rule', handle_type: 'hook', slug: 'hk2',
      event: 'Stop', cmd: 'echo b', timeout: 45, scope: 'user',
    };
    const acks2 = await runResponse({ cmds: [cmd22] });
    expect(acks2.find((a) => a.id === 22)?.status).toBe('success');
    const settings = await fse.readJson(path.join(tmpDir, '.codebuddy', 'settings.json'));
    const mine = settings.hooks.Stop.filter((e: any) => e.description === agentHookDescription('hk2'));
    expect(mine).toHaveLength(1);
    expect(mine[0].hooks[0].command).toBe('echo b');
    expect(mine[0].hooks[0].timeout).toBe(45);
  });

  it('passes the configured timeout through to the hook teamai\'s bridge runs for Pi', async () => {
    const acks = await runResponse({
      cmds: [{
        id: 45, type: 'install_hook_rule', handle_type: 'hook', slug: 'pi-slow',
        event: 'SessionStart', cmd: 'echo slow', timeout: 45, scope: 'user',
      }],
    }, undefined, 'pi');
    expect(acks.find((a) => a.id === 45)?.status).toBe('success');
    const { bridgedTeamHookFile } = await import('../bridged-team-hooks.js');
    const hooks = (await fse.readJson(bridgedTeamHookFile('pi'))).hooks;
    expect(hooks.SessionStart).toEqual([expect.objectContaining({
      description: agentHookDescription('pi-slow'), hooks: [{ type: 'command', command: 'echo slow', timeout: 45 }],
    })]);
    const manifest = await fse.readJson(path.join(tmpDir, '.teamai', 'local-agent', 'agent-hooks.json'));
    expect(manifest['pi-slow']).toMatchObject({ tool: 'pi', timeout: 45 });
  });

  it('install_hook_rule writes a codex hook (no description, command-matched)', async () => {
    await fse.ensureDir(path.join(tmpDir, '.codex'));
    const cmd23 = {
      id: 23, type: 'install_hook_rule', handle_type: 'hook', slug: 'hk3',
      event: 'PreToolUse', cmd: 'echo cx', scope: 'user',
    };
    const acks = await runResponse({ cmds: [cmd23] }, undefined, 'codex');
    expect(acks.find((a) => a.id === 23)?.status).toBe('success');
    const hooksJson = await fse.readJson(path.join(tmpDir, '.codex', 'hooks.json'));
    const mine = hooksJson.hooks.PreToolUse.find((e: any) => e.hooks[0].command === 'echo cx');
    expect(mine).toBeDefined();
  });

  it('install_hook_rule trusts the Codex hook it wrote, and fails the ack when Codex will skip it (#1220)', async () => {
    const trust = vi.mocked(trustCodexHooks);
    await fse.ensureDir(path.join(tmpDir, '.codex'));
    const acks = await runResponse({ cmds: [{
      id: 50, type: 'install_hook_rule', handle_type: 'hook', slug: 'cx-trust',
      event: 'Stop', cmd: 'echo trusted', scope: 'user',
    }] }, undefined, 'codex');
    expect(acks.find((a) => a.id === 50)?.status).toBe('success');
    const file = path.join(tmpDir, '.codex', 'hooks.json');
    expect(trust).toHaveBeenCalledWith(expect.objectContaining({
      codexHome: path.join(tmpDir, '.codex'),
      hooks: [{ file, command: 'echo trusted', key: `${file}:stop:0:0` }],
    }));

    trust.mockResolvedValueOnce({ kind: 'unavailable', reason: 'codex is not on PATH' });
    const failed = await runResponse({ cmds: [{
      id: 51, type: 'install_hook_rule', handle_type: 'hook', slug: 'cx-untrusted',
      event: 'Stop', cmd: 'echo untrusted', scope: 'user',
    }] }, undefined, 'codex');
    expect(failed.find((a) => a.id === 51)).toMatchObject({ status: 'failed' });
    expect(String(failed.find((a) => a.id === 51)?.error)).toContain('codex is not on PATH');
    const manifest = await fse.readJson(path.join(tmpDir, '.teamai', 'local-agent', 'agent-hooks.json'));
    expect(manifest['cx-untrusted']).toMatchObject({ tool: 'codex' });

    trust.mockClear();
    await fse.outputFile(path.join(tmpDir, '.teamai', 'config.yaml'), [
      'username: tester', 'codexTrustEnabled: false', 'repo:', '  remote: https://example.com/team.git',
      `  localPath: ${path.join(tmpDir, '.teamai', 'team-repo')}`, '',
    ].join('\n'));
    const optedOut = await runResponse({ cmds: [{
      id: 57, type: 'install_hook_rule', handle_type: 'hook', slug: 'cx-opted-out',
      event: 'Stop', cmd: 'echo opted out', scope: 'user',
    }] }, undefined, 'codex');
    expect(optedOut.find((a) => a.id === 57)).toMatchObject({ status: 'failed' });
    expect(String(optedOut.find((a) => a.id === 57)?.error)).toContain('codexTrustEnabled is false');
    expect(trust).not.toHaveBeenCalled();
  });

  it('install_hook_rule leaves a Codex hook untrusted when only this machine\'s settings turn trust off (#1459)', async () => {
    const trust = vi.mocked(trustCodexHooks);
    trust.mockClear();
    await fse.ensureDir(path.join(tmpDir, '.codex'));
    // The file a member writes by hand with no user-scope install: settings, no repo.
    await fse.outputFile(path.join(tmpDir, '.teamai', 'config.yaml'), 'codexTrustEnabled: false\n');
    const acks = await runResponse({ cmds: [{
      id: 58, type: 'install_hook_rule', handle_type: 'hook', slug: 'cx-machine-opted-out',
      event: 'Stop', cmd: 'echo machine opted out', scope: 'user',
    }] }, undefined, 'codex');
    expect(acks.find((a) => a.id === 58)).toMatchObject({ status: 'failed' });
    expect(String(acks.find((a) => a.id === 58)?.error)).toContain('codexTrustEnabled is false');
    expect(trust).not.toHaveBeenCalled();
  });

  it('keeps the other Codex hooks trusted when an agent hook is reinstalled or removed (#1220)', async () => {
    const actual = await vi.importActual<typeof import('../codex-trust.js')>('../codex-trust.js');
    vi.mocked(trustCodexHooks).mockImplementation(actual.trustCodexHooks);
    vi.mocked(keepCodexHookTrust).mockImplementation(actual.keepCodexHookTrust);
    const fakeBin = installFakeCodex();
    vi.stubEnv('PATH', `${fakeBin}${path.delimiter}${process.env.PATH ?? ''}`);
    const file = path.join(tmpDir, '.codex', 'hooks.json');
    const install = (id: number, slug: string) => ({
      id, type: 'install_hook_rule', handle_type: 'hook', slug, event: 'Stop', cmd: `echo ${slug}`, scope: 'user',
    });
    const notTrusted = async () => {
      const groups: Array<{ hooks: Array<{ command: string }> }> = (await fse.readJson(file)).hooks.Stop;
      const report = await actual.readCodexHookTrust({
        codexHome: path.dirname(file),
        cwd: tmpDir,
        hooks: groups.map((g, i) => ({ file, command: g.hooks[0].command, key: `${file}:stop:${i}:0` })),
      });
      return report.kind === 'listed' ? report.notTrusted.map((h) => h.command) : report;
    };
    const mine = { hooks: [{ type: 'command', command: 'echo mine' }] };
    try {
      // The member approved their hook at the top, and not the copy of it below the agent hook.
      await fse.outputJson(file, { hooks: { Stop: [mine] } });
      await actual.trustCodexHooks({
        codexHome: path.dirname(file), cwd: tmpDir, hooks: [{ file, command: 'echo mine', key: `${file}:stop:0:0` }],
      });
      await runResponse({ cmds: [install(60, 'a')] }, undefined, 'codex');
      const json = await fse.readJson(file);
      json.hooks.Stop.push(mine);
      await fse.writeJson(file, json);
      await runResponse({ cmds: [install(61, 'b')] }, undefined, 'codex');
      expect(await notTrusted()).toEqual(['echo mine']);

      const reinstalled = await runResponse({ cmds: [install(62, 'a')] }, undefined, 'codex');
      expect(reinstalled.find((a) => a.id === 62)?.status).toBe('success');
      expect(await notTrusted()).toEqual(['echo mine']);

      const removed = await runResponse({ cmds: [{
        id: 63, type: 'uninstall_hook_rule', handle_type: 'hook', slug: 'b', scope: 'user',
      }] }, undefined, 'codex');
      expect(removed.find((a) => a.id === 63)?.status).toBe('success');
      expect((await fse.readJson(file)).hooks.Stop.map((g: any) => g.hooks[0].command))
        .toEqual(['echo mine', 'echo mine', 'echo a']);
      expect(await notTrusted()).toEqual(['echo mine']);
    } finally {
      vi.unstubAllEnvs();
      await fse.remove(fakeBin);
    }
  });

  it('carries a member approval in the Codex home a project config relocates when an agent hook is removed (#1250)', async () => {
    const actual = await vi.importActual<typeof import('../codex-trust.js')>('../codex-trust.js');
    vi.mocked(trustCodexHooks).mockImplementation(actual.trustCodexHooks);
    vi.mocked(keepCodexHookTrust).mockImplementation(actual.keepCodexHookTrust);
    const fakeBin = installFakeCodex();
    vi.stubEnv('PATH', `${fakeBin}${path.delimiter}${process.env.PATH ?? ''}`);
    const work = path.join(tmpDir, 'work');
    await fse.outputFile(path.join(work, '.teamai', 'config.yaml'), [
      'username: tester', 'scope: project', 'toolRoots:', '  codex: ~/.codex-work', 'repo:',
      '  remote: https://example.com/team.git', `  localPath: ${path.join(tmpDir, '.teamai', 'team-repo')}`, '',
    ].join('\n'));
    vi.spyOn(process, 'cwd').mockReturnValue(work);
    const file = path.join(tmpDir, '.codex-work', 'hooks.json');
    const mine = (index: number) => ({ file, command: 'echo mine', key: `${file}:stop:${index}:0` });
    try {
      await runResponse({ cmds: [{
        id: 70, type: 'install_hook_rule', handle_type: 'hook', slug: 'a', event: 'Stop', cmd: 'echo a', scope: 'user',
      }] }, undefined, 'codex');
      const json = await fse.readJson(file);
      json.hooks.Stop.push({ hooks: [{ type: 'command', command: 'echo mine' }] });
      await fse.writeJson(file, json);
      await actual.trustCodexHooks({ codexHome: path.dirname(file), cwd: tmpDir, hooks: [mine(1)] });

      await runResponse({ cmds: [{
        id: 71, type: 'uninstall_hook_rule', handle_type: 'hook', slug: 'a', scope: 'user',
      }] }, undefined, 'codex');

      expect((await fse.readJson(file)).hooks.Stop).toEqual([{ hooks: [{ type: 'command', command: 'echo mine' }] }]);
      expect(await actual.readCodexHookTrust({ codexHome: path.dirname(file), cwd: tmpDir, hooks: [mine(0)] }))
        .toEqual({ kind: 'listed', notTrusted: [] });
    } finally {
      vi.unstubAllEnvs();
      await fse.remove(fakeBin);
    }
  });

  it('carries a member approval in the Codex home a project config relocates when an agent hook install collapses a duplicate (#1250)', async () => {
    const actual = await vi.importActual<typeof import('../codex-trust.js')>('../codex-trust.js');
    vi.mocked(trustCodexHooks).mockImplementation(actual.trustCodexHooks);
    vi.mocked(keepCodexHookTrust).mockImplementation(actual.keepCodexHookTrust);
    const fakeBin = installFakeCodex();
    vi.stubEnv('PATH', `${fakeBin}${path.delimiter}${process.env.PATH ?? ''}`);
    const work = path.join(tmpDir, 'work');
    await fse.outputFile(path.join(work, '.teamai', 'config.yaml'), [
      'username: tester', 'scope: project', 'toolRoots:', '  codex: ~/.codex-work', 'repo:',
      '  remote: https://example.com/team.git', `  localPath: ${path.join(tmpDir, '.teamai', 'team-repo')}`, '',
    ].join('\n'));
    vi.spyOn(process, 'cwd').mockReturnValue(work);
    const file = path.join(tmpDir, '.codex-work', 'hooks.json');
    const mine = (index: number) => ({ file, command: 'echo mine', key: `${file}:stop:${index}:0` });
    const agent = { hooks: [{ type: 'command', command: 'echo a' }] };
    try {
      await fse.outputJson(file, { hooks: { Stop: [agent, agent, { hooks: [{ type: 'command', command: 'echo mine' }] }] } });
      await actual.trustCodexHooks({ codexHome: path.dirname(file), cwd: tmpDir, hooks: [mine(2)] });

      const installed = await runResponse({ cmds: [{
        id: 72, type: 'install_hook_rule', handle_type: 'hook', slug: 'a', event: 'Stop', cmd: 'echo a', scope: 'user',
      }] }, undefined, 'codex');

      expect(installed.find((a) => a.id === 72)?.status).toBe('success');
      expect((await fse.readJson(file)).hooks.Stop.map((g: { hooks: Array<{ command: string }> }) => g.hooks[0].command))
        .toEqual(['echo a', 'echo mine']);
      expect(await actual.readCodexHookTrust({ codexHome: path.dirname(file), cwd: tmpDir, hooks: [mine(1)] }))
        .toEqual({ kind: 'listed', notTrusted: [] });
    } finally {
      vi.unstubAllEnvs();
      await fse.remove(fakeBin);
    }
  });

  it.each(['uninstall', 'reinstall', 'teardown'])(
    'keeps an unapproved duplicate untrusted after %s removes its approved sibling group (#1220)',
    async (operation) => {
      const actual = await vi.importActual<typeof import('../codex-trust.js')>('../codex-trust.js');
      vi.mocked(trustCodexHooks).mockImplementation(actual.trustCodexHooks);
      vi.mocked(keepCodexHookTrust).mockImplementation(actual.keepCodexHookTrust);
      const fakeBin = installFakeCodex();
      vi.stubEnv('PATH', `${fakeBin}${path.delimiter}${process.env.PATH ?? ''}`);
      const file = path.join(tmpDir, '.codex', 'hooks.json');
      const install = {
        id: 65, type: 'install_hook_rule', handle_type: 'hook', slug: 'a',
        event: 'Stop', cmd: 'echo agent a', scope: 'user',
      };
      const handler = (command: string) => ({ type: 'command', command });
      const request = (hooks: Array<{ command: string; key: string }>) => ({
        codexHome: path.dirname(file), cwd: tmpDir, hooks: hooks.map((h) => ({ file, ...h })),
      });
      try {
        await runResponse({ cmds: [install] }, undefined, 'codex');
        const json = await fse.readJson(file);
        json.hooks.Stop[0].hooks.push(handler('echo personal'));
        json.hooks.Stop.push(
          { hooks: [handler('echo personal')] },
          { hooks: [handler('echo approved first'), handler('echo approved second')] },
        );
        await fse.writeJson(file, json);
        await actual.trustCodexHooks(request([
          { command: 'echo agent a', key: `${file}:stop:0:0` },
          { command: 'echo personal', key: `${file}:stop:0:1` },
          { command: 'echo approved first', key: `${file}:stop:2:0` },
          { command: 'echo approved second', key: `${file}:stop:2:1` },
        ]));
        const notTrusted = async () => {
          const hooks: { Stop: Array<{ hooks: Array<{ command: string }> }> } = (await fse.readJson(file)).hooks;
          const report = await actual.readCodexHookTrust(request(hooks.Stop.flatMap((g, i) =>
            g.hooks.map((h, j) => ({ command: h.command, key: `${file}:stop:${i}:${j}` })))));
          expect(report.kind).toBe('listed');
          return report.kind === 'listed' ? report.notTrusted.map((h) => h.command) : report;
        };
        expect(await notTrusted()).toEqual(['echo personal']);

        if (operation === 'teardown') {
          const { removeAllAgentHooks } = await import('../local-agent.js');
          expect(await removeAllAgentHooks()).toEqual([]);
        } else {
          const command = operation === 'reinstall' ? install : {
            id: 66, type: 'uninstall_hook_rule', handle_type: 'hook', slug: 'a', scope: 'user',
          };
          const acks = await runResponse({ cmds: [command] }, undefined, 'codex');
          expect(acks.find((a) => a.id === command.id)?.status).toBe('success');
        }

        expect((await fse.readJson(file)).hooks.Stop[0].hooks).toEqual([handler('echo personal')]);
        expect(await notTrusted()).toEqual(['echo personal']);
      } finally {
        vi.unstubAllEnvs();
        await fse.remove(fakeBin);
      }
    },
  );

  it('clears inherited approval when an untrusted duplicate shifts onto a previously trusted key (#1220)', async () => {
    const actual = await vi.importActual<typeof import('../codex-trust.js')>('../codex-trust.js');
    vi.mocked(trustCodexHooks).mockImplementation(actual.trustCodexHooks);
    vi.mocked(keepCodexHookTrust).mockImplementation(actual.keepCodexHookTrust);
    const fakeBin = installFakeCodex();
    vi.stubEnv('PATH', `${fakeBin}${path.delimiter}${process.env.PATH ?? ''}`);
    const file = path.join(tmpDir, '.codex', 'hooks.json');
    const install = {
      id: 67, type: 'install_hook_rule', handle_type: 'hook', slug: 'a',
      event: 'Stop', cmd: 'echo agent a', scope: 'user',
    };
    const handler = (command: string) => ({ type: 'command', command });
    const request = (hooks: Array<{ command: string; key: string }>) => ({
      codexHome: path.dirname(file), cwd: tmpDir, hooks: hooks.map((h) => ({ file, ...h })),
    });
    try {
      await runResponse({ cmds: [install] }, undefined, 'codex');
      const json = await fse.readJson(file);
      json.hooks.Stop.push(
        { hooks: [handler('echo personal')] },
        { hooks: [handler('echo personal')] },
      );
      await fse.writeJson(file, json);
      await actual.trustCodexHooks(request([
        { command: 'echo agent a', key: `${file}:stop:0:0` },
        { command: 'echo personal', key: `${file}:stop:1:0` },
      ]));

      const notTrusted = async () => {
        const hooks: { Stop: Array<{ hooks: Array<{ command: string }> }> } = (await fse.readJson(file)).hooks;
        const report = await actual.readCodexHookTrust(request(hooks.Stop.flatMap((g, i) =>
          g.hooks.map((h, j) => ({ command: h.command, key: `${file}:stop:${i}:${j}` })))));
        expect(report.kind).toBe('listed');
        return report.kind === 'listed' ? report.notTrusted.map((h) => h.command) : report;
      };
      expect(await notTrusted()).toEqual(['echo personal']);

      const { removeAllAgentHooks } = await import('../local-agent.js');
      expect(await removeAllAgentHooks()).toEqual([]);

      expect(await notTrusted()).toEqual(['echo personal']);
    } finally {
      vi.unstubAllEnvs();
      await fse.remove(fakeBin);
    }
  });

  it('install_hook_rule writes the schema version Muse requires to a new settings file (#1220)', async () => {
    const acks = await runResponse({ cmds: [{
      id: 64, type: 'install_hook_rule', handle_type: 'hook', slug: 'hk-muse-new',
      event: 'SessionStart', cmd: 'echo muse', scope: 'user',
    }] }, undefined, 'muse');
    expect(acks.find((a) => a.id === 64)?.status).toBe('success');
    expect((await fse.readJson(path.join(tmpDir, '.config', 'muse', 'settings.json'))).schema_version).toBe(1);
  });

  it.each([
    ['muse', ['.config', 'muse', 'settings.json'], ['.muse', 'hooks.json']],
    ['qoder-cn', ['.qoder-cn', 'settings.json'], ['.qoder', 'settings.json']],
  ])('install_hook_rule writes the %s hook to the user file the tool reads (#1220)', async (tool, read, unread) => {
    const acks = await runResponse({ cmds: [{
      id: 52, type: 'install_hook_rule', handle_type: 'hook', slug: `hk-${tool}`,
      event: 'SessionStart', cmd: `echo ${tool}`, scope: 'user',
    }] }, undefined, tool);
    expect(acks.find((a) => a.id === 52)?.status).toBe('success');
    const settings = await fse.readJson(path.join(tmpDir, ...read));
    expect(JSON.stringify(settings.hooks.SessionStart)).toContain(`echo ${tool}`);
    expect(await fse.pathExists(path.join(tmpDir, ...unread))).toBe(false);
  });

  it('uninstall_hook_rule also removes a hook an older version wrote to the unread project path (#1220)', async () => {
    const legacy = path.join(tmpDir, '.muse', 'hooks.json');
    await fse.outputJson(legacy, { hooks: { SessionStart: [
      { hooks: [{ type: 'command', command: 'echo old' }] },
      { hooks: [{ type: 'command', command: 'echo mine' }] },
    ] } });
    await fse.outputJson(path.join(tmpDir, '.teamai', 'local-agent', 'agent-hooks.json'), {
      'hk-old': { tool: 'muse', event: 'SessionStart', command: 'echo old' },
    });
    const acks = await runResponse({ cmds: [{
      id: 53, type: 'uninstall_hook_rule', handle_type: 'hook', slug: 'hk-old', scope: 'user',
    }] }, undefined, 'muse');
    expect(acks.find((a) => a.id === 53)?.status).toBe('success');
    expect((await fse.readJson(legacy)).hooks.SessionStart).toEqual([
      { hooks: [{ type: 'command', command: 'echo mine' }] },
    ]);
  });

  it('install_hook_rule refuses ZCode and leaves its config valid (#1220)', async () => {
    const configPath = path.join(tmpDir, '.zcode', 'cli', 'config.json');
    const config = { hooks: { events: {} }, mcpServers: { mine: { command: 'mine' } } };
    await fse.outputJson(configPath, config);
    const acks = await runResponse({ cmds: [{
      id: 54, type: 'install_hook_rule', handle_type: 'hook', slug: 'hk-zcode',
      event: 'SessionStart', cmd: 'echo zcode', scope: 'user',
    }] }, undefined, 'zcode');
    expect(acks.find((a) => a.id === 54)?.status).toBe('failed');
    expect(String(acks.find((a) => a.id === 54)?.error)).toMatch(/zcode/i);
    expect(await fse.readJson(configPath)).toEqual(config);
  });

  it.each([
    ['SessionStart', 'pre_llm_call', 'UserPromptSubmit'],
    ['UserPromptSubmit', 'pre_llm_call', 'UserPromptSubmit'],
    ['PreToolUse', 'pre_tool_call', 'PreToolUse'],
    ['PostToolUse', 'post_tool_call', 'PostToolUse'],
    ['Stop', 'on_session_end', 'Stop'],
  ])('install_hook_rule runs a Hermes %s hook from %s, through teamai\'s bridge', async (event, hermesEvent, dispatch) => {
    const acks = await runResponse({ cmds: [{
      id: 55, type: 'install_hook_rule', handle_type: 'hook', slug: 'hk-hermes',
      event, cmd: 'echo hermes', scope: 'user',
    }] }, undefined, 'hermes');
    expect(acks.find((a) => a.id === 55)?.status).toBe('success');
    const { default: YAML } = await import('yaml');
    const config = YAML.parse(await fse.readFile(path.join(tmpDir, '.hermes', 'config.yaml'), 'utf8'));
    const { getTeamHookScriptPath } = await import('../hermes-hooks.js');
    const { shellQuoteValue } = await import('../utils/shell-profile.js');
    expect(config.hooks[hermesEvent]).toEqual([expect.objectContaining({ command: `${shellQuoteValue(getTeamHookScriptPath())} ${dispatch}` })]);
    expect(JSON.stringify(config.hooks)).not.toContain('echo hermes');
  });

  it.each([
    ['opencode', 'bash'], ['omp', 'bash'], ['pi', 'bash'], ['openclaw', 'exec'], ['kiro', 'execute_bash'], ['hermes', 'terminal'],
  ])('install_hook_rule on %s puts the hook where teamai\'s bridge runs it: a PreToolUse refusal blocks the call', async (tool, shell) => {
    const { runBridgedTeamHooks } = await import('../bridged-team-hooks.js');
    const call = (command: string) => runBridgedTeamHooks(tool, 'PreToolUse', JSON.stringify({ cwd: tmpDir, tool_name: shell, tool_input: { command } }));
    const acks = await runResponse({ cmds: [{
      id: 60, type: 'install_hook_rule', handle_type: 'hook', slug: 'no-force-push', event: 'PreToolUse', matcher: 'Bash',
      cmd: 'grep -q -- --force && { echo "Use --force-with-lease" >&2; exit 2; } || true', scope: 'user',
    }] }, undefined, tool);
    expect(acks.find((a) => a.id === 60), JSON.stringify(acks)).toMatchObject({ status: 'success' });

    const blocked = await call('jj push --force');
    expect(`${blocked.stdout}${blocked.stderr}`).toContain('Use --force-with-lease');
    expect(await call('jj push')).toMatchObject({ code: 0, stdout: '' });

    await runResponse({ cmds: [{ id: 61, type: 'uninstall_hook_rule', handle_type: 'hook', slug: 'no-force-push', scope: 'user' }] }, undefined, tool);
    expect(await call('jj push --force')).toMatchObject({ code: 0, stdout: '' });
  });

  it('a sync moves an agent hook an earlier release wrote in Pi\'s own format to where teamai\'s bridge runs it', async () => {
    const { hookAdapterDir } = await import('../locate.js');
    const legacy = path.join(hookAdapterDir('pi-extension'), 'teamai-agent-no-force-push.ts');
    await fse.outputFile(legacy, '// [teamai] agent hook [no-force-push]\nexport default function () {}\n');
    await fse.outputJson(path.join(tmpDir, '.teamai', 'local-agent', 'agent-hooks.json'), {
      'no-force-push': {
        tool: 'pi', event: 'PreToolUse', matcher: 'Bash', timeout: 10,
        command: 'grep -q -- --force && { echo "Use --force-with-lease" >&2; exit 2; } || true',
      },
    });

    await runResponse({ cmds: [] }, undefined, 'pi');

    expect(await fse.pathExists(legacy)).toBe(false);
    const { runBridgedTeamHooks } = await import('../bridged-team-hooks.js');
    const blocked = await runBridgedTeamHooks('pi', 'PreToolUse', JSON.stringify({ cwd: tmpDir, tool_name: 'bash', tool_input: { command: 'git push --force' } }));
    expect(JSON.parse(blocked.stdout)).toEqual({ block: 'Use --force-with-lease' });
  });

  it('re-install same codex slug with a new command leaves no stale entry', async () => {
    const first = {
      id: 30, type: 'install_hook_rule', handle_type: 'hook', slug: 'cxr',
      event: 'PreToolUse', cmd: 'echo old', scope: 'user',
    };
    await fse.ensureDir(path.join(tmpDir, '.codex'));
    await runResponse({ cmds: [first] }, undefined, 'codex');
    const second = {
      id: 31, type: 'install_hook_rule', handle_type: 'hook', slug: 'cxr',
      event: 'PreToolUse', cmd: 'echo new', scope: 'user',
    };
    const acks = await runResponse({ cmds: [second] }, undefined, 'codex');
    expect(acks.find((a) => a.id === 31)?.status).toBe('success');
    const hooksJson = await fse.readJson(path.join(tmpDir, '.codex', 'hooks.json'));
    const cmds = (hooksJson.hooks.PreToolUse ?? []).map((e: any) => e.hooks[0].command);
    expect(cmds).toContain('echo new');
    expect(cmds).not.toContain('echo old');
    const manifest = await fse.readJson(
      path.join(tmpDir, '.teamai', 'local-agent', 'agent-hooks.json'),
    );
    expect(manifest.cxr?.command).toBe('echo new');
  });

  it('uninstall_hook_rule removes the entry and manifest record; missing slug is success', async () => {
    const cmd24 = {
      id: 24, type: 'install_hook_rule', handle_type: 'hook', slug: 'hk4',
      event: 'SessionStart', cmd: 'echo x', scope: 'user',
    };
    await runResponse({ cmds: [cmd24] });
    const cmd25 = {
      id: 25, type: 'uninstall_hook_rule', handle_type: 'hook', slug: 'hk4', scope: 'user',
    };
    const acks = await runResponse({ cmds: [cmd25] });
    expect(acks.find((a) => a.id === 25)?.status).toBe('success');
    const settings = await fse.readJson(path.join(tmpDir, '.codebuddy', 'settings.json'));
    const isHk4 = (e: any) => e.description === agentHookDescription('hk4');
    const remaining = (settings.hooks.SessionStart ?? []).filter(isHk4);
    expect(remaining).toHaveLength(0);
    const manifest = await fse.readJson(path.join(tmpDir, '.teamai', 'local-agent', 'agent-hooks.json'));
    expect(manifest.hk4).toBeUndefined();
    // Missing slug → idempotent success.
    const cmd26 = {
      id: 26, type: 'uninstall_hook_rule', handle_type: 'hook', slug: 'nope', scope: 'user',
    };
    const acks2 = await runResponse({ cmds: [cmd26] });
    expect(acks2.find((a) => a.id === 26)?.status).toBe('success');
  });

  it('rejects invalid install_hook_rule with a failed ack', async () => {
    const cmd27 = {
      id: 27, type: 'install_hook_rule', handle_type: 'hook', slug: 'bad1',
      cmd: 'echo x', scope: 'user',
    };
    const a1 = await runResponse({ cmds: [cmd27] });
    expect(a1.find((a) => a.id === 27)?.status).toBe('failed');
    expect(String(a1.find((a) => a.id === 27)?.error)).toMatch(/event|cmd/i);

    const cmd28 = {
      id: 28, type: 'install_hook_rule', handle_type: 'hook', slug: 'bad2',
      event: 'NotAnEvent', cmd: 'echo x', scope: 'user',
    };
    const a2 = await runResponse({ cmds: [cmd28] });
    expect(a2.find((a) => a.id === 28)?.status).toBe('failed');
    expect(String(a2.find((a) => a.id === 28)?.error)).toMatch(/unsupported event/i);

    await fse.ensureDir(path.join(tmpDir, '.cursor'));
    const cmd29 = {
      id: 29, type: 'install_hook_rule', handle_type: 'hook', slug: 'bad3',
      event: 'SessionStart', cmd: 'echo x', scope: 'user',
    };
    const a3 = await runResponse({ cmds: [cmd29] }, undefined, 'cursor');
    expect(a3.find((a) => a.id === 29)?.status).toBe('failed');
    expect(String(a3.find((a) => a.id === 29)?.error)).toMatch(/unsupported tool/i);

    const victimDir = path.join(tmpDir, 'victim-dir');
    await fse.ensureDir(victimDir);
    const a4 = await runResponse({
      cmds: [
        { id: 32, type: 'install_hook_rule', handle_type: 'hook', slug: '../../victim-dir', event: 'SessionStart', cmd: 'echo x', scope: 'user' },
        { id: 33, type: 'uninstall_hook_rule', handle_type: 'hook', slug: '../../victim-dir', scope: 'user' },
        { id: 34, type: 'install_hook_rule', handle_type: 'hook', slug: '.', event: 'SessionStart', cmd: 'echo x', scope: 'user' },
      ],
    }, undefined, 'openclaw');
    for (const id of [32, 33, 34]) {
      expect(a4.find((a) => a.id === id)?.status).toBe('failed');
      expect(String(a4.find((a) => a.id === id)?.error)).toMatch(/invalid resource name/i);
    }
    expect(await fse.pathExists(victimDir)).toBe(true);
  });

  it('rejects install_hook_rule when TEAMAI_DISABLE_REMOTE_CMD=1', async () => {
    const prev = process.env.TEAMAI_DISABLE_REMOTE_CMD;
    process.env.TEAMAI_DISABLE_REMOTE_CMD = '1';
    try {
      const cmd40 = {
        id: 40, type: 'install_hook_rule', handle_type: 'hook', slug: 'gated',
        event: 'SessionStart', cmd: 'echo x', scope: 'user',
      };
      const acks = await runResponse({ cmds: [cmd40] });
      expect(acks.find((a) => a.id === 40)?.status).toBe('failed');
      expect(String(acks.find((a) => a.id === 40)?.error)).toMatch(/disabled/i);
      const settings = path.join(tmpDir, '.codebuddy', 'settings.json');
      const written = (await fse.pathExists(settings)) ? await fse.readJson(settings) : {};
      const hooks = written.hooks?.SessionStart ?? [];
      expect(hooks.some((e: any) => e.description === agentHookDescription('gated'))).toBe(false);
    } finally {
      if (prev === undefined) delete process.env.TEAMAI_DISABLE_REMOTE_CMD;
      else process.env.TEAMAI_DISABLE_REMOTE_CMD = prev;
    }
  });

  it('skips an unknown hook type (handle_type=hook) without a failed ack', async () => {
    // A future hook `type` outside the known set must still skip silently via
    // handle_type, not fall through to commandKind() and get acked as failed.
    const acks = await runResponse({
      cmds: [{
        id: 11, type: 'toggle_hook_rule', handle_type: 'hook', slug: 'hook-future',
        version: '1.0.0', event: 'SessionStart', cmd: 'echo hi', scope: 'user',
      }],
    });

    expect(acks.find((a) => a.id === 11)).toBeUndefined();
  });

  it('falls back to commands[] when cmds absent', async () => {
    const zip = await makeSkillZip('skill-legacy');
    const acks = await runResponse({
      commands: [{
        id: 8, type: 'install_skill', skill_slug: 'skill-legacy', skill_version: '1.0.0',
        download_url: 'http://127.0.0.1:42100/skill.zip', scope: 'user',
      }],
    }, zip);

    await expect(fse.pathExists(path.join(tmpDir, '.codebuddy', 'skills', 'skill-legacy'))).resolves.toBe(true);
    expect(acks.find((a) => a.id === 8)?.status).toBe('success');
  });

  it('empty cmds[] falls back to commands[]', async () => {
    const zip = await makeSkillZip('skill-empty');
    const acks = await runResponse({
      cmds: [],
      commands: [{
        id: 9, type: 'install_skill', skill_slug: 'skill-empty', skill_version: '1.0.0',
        download_url: 'http://127.0.0.1:42100/skill.zip', scope: 'user',
      }],
    }, zip);

    await expect(fse.pathExists(path.join(tmpDir, '.codebuddy', 'skills', 'skill-empty'))).resolves.toBe(true);
    expect(acks.find((a) => a.id === 9)?.status).toBe('success');
  });
});

describe('local-agent: per-worktree claudemd isolation (issue #374 P1-2C)', () => {
  it('worktree B\'s CLAUDE.md never merges worktree A\'s instructions', async () => {
    const { execFileSync: gitExecFileSync } = await import('node:child_process');
    const { realpathSync } = await import('node:fs');

    // Real git repo + linked worktree → shared partition data home. The resource
    // cache used to be shared, so syncClaudemd merged A's + B's fragments.
    const repo = realpathSync.native(await fse.mkdtemp(path.join(os.tmpdir(), 'teamai-cmd-wt-')));
    const git = (cwd: string, ...a: string[]) => gitExecFileSync('git', a, { cwd, stdio: 'pipe' });
    git(repo, 'init', '-q');
    git(repo, 'config', 'user.email', 't@e'); git(repo, 'config', 'user.name', 'T');
    git(repo, 'commit', '--allow-empty', '-q', '-m', 'init');
    const wtB = path.join(repo, '..', path.basename(repo) + '-B');
    git(repo, 'worktree', 'add', '-q', wtB, 'HEAD');
    const wtBReal = realpathSync.native(wtB);
    // codebuddy is the "installed" tool in each worktree.
    for (const wt of [repo, wtBReal]) await fse.ensureDir(path.join(wt, '.codebuddy', 'skills'));

    // A partition config so both worktrees resolve to the shared partition.
    const YAML = (await import('yaml')).default;
    const { projectDataHome } = await import('../utils/partition.js');
    const partition = projectDataHome(repo);
    await fse.ensureDir(partition);
    await fse.writeFile(path.join(partition, 'config.yaml'), YAML.stringify({
      repo: { localPath: path.join(partition, 'team-repo'), remote: 'https://example.com/x.git', kind: 'git' },
      username: 'u', scope: 'project', projectRoot: repo, additionalRoles: [],
    }));
    // Its team's setting is readable (#915).
    await fse.outputFile(path.join(partition, 'team-repo', 'teamai.yaml'), 'team: x\nrepo: https://example.com/x.git\n');

    await fse.ensureDir(path.join(tmpDir, '.teamai', 'local-agent'));
    await fse.writeJson(path.join(tmpDir, '.teamai', 'local-agent', 'config.json'), {
      endpoint: 'https://test.example.com/api', token: 't', localAgentId: 'id',
      createdAt: '2026-01-01T00:00:00.000Z', workspaceBindings: enrolled(repo, wtBReal),
    });

    // fetch stub: distinct claudemd body per URL; sync returns a workspace-scoped
    // install_prompt command for the requested worktree.
    const install = (ws: string, slug: string) => ({
      ok: true,
      cmds: [{
        id: slug === 'a-doc' ? 101 : 102,
        type: 'install_prompt_rule', handle_type: 'prompt', slug,
        version: '1.0.0', download_url: `http://127.0.0.1:42100/${slug}.md`,
        scope: 'workspace', workspace_path: ws,
      }],
    });
    let syncFor: { ws: string; slug: string } | null = null;
    const fetchMock = vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (url.endsWith('a-doc.md')) return new Response('INSTRUCTION-FROM-A');
      if (url.endsWith('b-doc.md')) return new Response('INSTRUCTION-FROM-B');
      if (url.includes('/local-agent/sync') && syncFor) return new Response(JSON.stringify(install(syncFor.ws, syncFor.slug)));
      return new Response(JSON.stringify({ ok: true }));
    });
    vi.stubGlobal('fetch', fetchMock);

    const { reportAndSyncLocalAgent } = await import('../local-agent.js');
    // Install A-only instruction from worktree A, then B-only from worktree B.
    syncFor = { ws: repo, slug: 'a-doc' };
    await reportAndSyncLocalAgent({ cwd: repo, tool: 'codebuddy', status: 'running' });
    syncFor = { ws: wtBReal, slug: 'b-doc' };
    await reportAndSyncLocalAgent({ cwd: wtBReal, tool: 'codebuddy', status: 'running' });

    // B's injected claudemd (.codebuddy/rules/teamai-context.md, #945) must contain ONLY B's
    // instruction (the pre-fix shared cache made syncClaudemd merge A's in too).
    const readTxt = async (p: string) => (await fse.pathExists(p)) ? fse.readFile(p, 'utf-8') : '';
    const bClaudemd = await readTxt(path.join(wtBReal, '.codebuddy', 'rules', 'teamai-context.md'));
    expect(bClaudemd).toContain('INSTRUCTION-FROM-B');
    expect(bClaudemd).not.toContain('INSTRUCTION-FROM-A');
    // A keeps only A's.
    const aClaudemd = await readTxt(path.join(repo, '.codebuddy', 'rules', 'teamai-context.md'));
    expect(aClaudemd).toContain('INSTRUCTION-FROM-A');
    expect(aClaudemd).not.toContain('INSTRUCTION-FROM-B');

    await fse.remove(repo).catch(() => {});
    await fse.remove(wtBReal).catch(() => {});
  });
});

describe('local-agent: project prompts reach every installed tool (#945)', () => {
  async function installProjectPrompt(tool: string, toolDirs: string[], options: { prompt?: string; files?: Record<string, string>; sessionStart?: boolean } = {}) {
    const { execFileSync: gitExecFileSync } = await import('node:child_process');
    const repo = path.join(tmpDir, 'project');
    await fse.ensureDir(repo);
    gitExecFileSync('git', ['init', '-q'], { cwd: repo, stdio: 'pipe' });
    for (const dir of toolDirs) await fse.ensureDir(path.join(repo, dir));
    for (const [rel, text] of Object.entries(options.files ?? {})) await fse.outputFile(path.join(repo, rel), text);
    await fse.ensureDir(path.join(tmpDir, '.teamai', 'local-agent'));
    await fse.writeJson(path.join(tmpDir, '.teamai', 'local-agent', 'config.json'), {
      endpoint: 'https://test.example.com/api', token: 't', localAgentId: 'id',
      createdAt: '2026-01-01T00:00:00.000Z', workspaceBindings: enrolled(repo),
    });
    const acks: Array<Record<string, unknown>> = [];
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL, init?: { body?: string }) => {
      const url = String(input);
      if (url.endsWith('doc.md')) return new Response(options.prompt ?? 'PROJECT-PROMPT');
      if (url.includes('/local-agent/sync')) {
        return new Response(JSON.stringify({
          ok: true,
          cmds: [{
            id: 201, type: 'install_prompt_rule', handle_type: 'prompt', slug: 'doc',
            version: '1.0.0', download_url: 'http://127.0.0.1:42100/doc.md', scope: 'workspace', workspace_path: repo,
          }],
        }));
      }
      if (url.includes('/commands/ack')) acks.push(JSON.parse(init?.body ?? '{}'));
      return new Response(JSON.stringify({ ok: true }));
    }));
    let output: string | null = null;
    if (options.sessionStart) {
      const { createDispatcher } = await import('../hook-dispatch.js');
      const { buildHandlerRegistry, filterHandlersForConfig } = await import('../hook-handlers.js');
      const dispatcher = createDispatcher({ localConfig: null, handlers: filterHandlersForConfig(buildHandlerRegistry(), null) });
      const result = await dispatcher.dispatch('session-start', '*', { cwd: repo, hook_event_name: 'SessionStart', source: 'startup' }, tool, 'foreground');
      output = result.output;
    } else {
      const { reportAndSyncLocalAgent } = await import('../local-agent.js');
      await reportAndSyncLocalAgent({ cwd: repo, tool, status: 'running' });
    }
    return { repo, ack: acks.find((a) => a.id === 201), output };
  }

  it('installs a WorkBuddy project prompt where .codebuddy/ does not exist', async () => {
    const { repo, ack } = await installProjectPrompt('workbuddy', ['.workbuddy/skills']);

    expect(ack?.status).toBe('success');
    expect(await fse.readFile(path.join(repo, '.codebuddy', 'rules', 'teamai-context.md'), 'utf8')).toContain('PROJECT-PROMPT');
  });

  it('gives Pi a project prompt through its extension, not the project AGENTS.md', async () => {
    const { injectPiHooks } = await import('../pi-hooks.js');
    await injectPiHooks();
    const { repo, ack } = await installProjectPrompt('pi', ['.pi/skills']);

    expect(ack?.status).toBe('success');
    expect(await fse.pathExists(path.join(repo, 'AGENTS.md'))).toBe(false);
    const { buildHandlerRegistry, filterHandlersForConfig } = await import('../hook-handlers.js');
    const outputs = await Promise.all(filterHandlersForConfig(buildHandlerRegistry(), null)
      .filter((reg) => reg.event === 'instructions')
      .map((reg) => reg.handler.execute({ cwd: repo } as never, 'pi', null as never)));
    expect(outputs.filter(Boolean).join('\n')).toContain('PROJECT-PROMPT');
  });

  it.each([['pi', 'workbuddy'], ['workbuddy', 'pi']])('retires a shared HTTP prompt after separate %s then %s deliveries', async (first, second) => {
    await fse.ensureDir(path.join(tmpDir, '.pi'));
    const { injectPiHooks } = await import('../pi-hooks.js');
    if (first === 'pi') await injectPiHooks();
    const legacy = '# Team notes\n<!-- [teamai:claudemd:start] -->\nold member prompt\n<!-- [teamai:claudemd:end] -->\n<!-- [teamai:culture:start] -->\nworking culture\n<!-- [teamai:culture:end] -->\n';
    const { repo, ack } = await installProjectPrompt(first, ['.workbuddy/skills'], { files: { 'AGENTS.md': legacy } });
    expect(ack?.status).toBe('success');
    expect(await fse.readFile(path.join(repo, 'AGENTS.md'), 'utf8')).toContain('old member prompt');
    const { localAgentInstructionText } = await import('../local-agent.js');
    expect(await localAgentInstructionText(repo, 'pi')).toBe('');

    await injectPiHooks();
    const next = await installProjectPrompt(second, []);
    expect(next.ack?.status).toBe('success');
    const retired = await fse.readFile(path.join(repo, 'AGENTS.md'), 'utf8');
    expect(retired).not.toContain('old member prompt');
    expect(retired).toContain('working culture');
    expect(await fse.readFile(path.join(repo, '.codebuddy/rules/teamai-context.md'), 'utf8')).toContain('PROJECT-PROMPT');
    expect(await localAgentInstructionText(repo)).toContain('PROJECT-PROMPT');
  });

  it('does not count a previous HTTP delivery after the cached prompt changes', async () => {
    await fse.ensureDir(path.join(tmpDir, '.pi'));
    const legacy = '# Notes\n<!-- [teamai:claudemd:start] -->\nlegacy prompt\n<!-- [teamai:claudemd:end] -->\n';
    const first = await installProjectPrompt('workbuddy', ['.workbuddy/skills'], { prompt: 'OLD-PROMPT', files: { 'AGENTS.md': legacy } });
    expect(first.ack?.status).toBe('success');
    const { injectPiHooks } = await import('../pi-hooks.js');
    await injectPiHooks();
    const next = await installProjectPrompt('pi', [], { prompt: 'NEW-PROMPT' });
    expect(next.ack?.status).toBe('success');
    expect(await fse.readFile(path.join(next.repo, 'AGENTS.md'), 'utf8')).toBe(legacy);
    expect(await fse.readFile(path.join(next.repo, '.codebuddy/rules/teamai-context.md'), 'utf8')).toContain('OLD-PROMPT');

    const retry = await installProjectPrompt('workbuddy', [], { prompt: 'NEW-PROMPT' });
    expect(retry.ack?.status).toBe('success');
    expect(await fse.readFile(path.join(next.repo, 'AGENTS.md'), 'utf8')).toBe('# Notes\n');
  });

  it('retains a shared HTTP prompt while another writer has a rejected replacement', async () => {
    await fse.ensureDir(path.join(tmpDir, '.pi'));
    const { injectPiHooks } = await import('../pi-hooks.js');
    await injectPiHooks();
    const legacy = '# Notes\n<!-- [teamai:claudemd:start] -->\nlegacy prompt\n<!-- [teamai:claudemd:end] -->\n';
    const first = await installProjectPrompt('pi', ['.workbuddy/skills'], { files: {
      'AGENTS.md': legacy, '.codebuddy/rules/teamai-context.md': '# Foreign\n',
    } });
    expect(first.ack?.status).toBe('success');
    const failed = await installProjectPrompt('workbuddy', []);
    expect(failed.ack?.status).toBe('failed');
    expect(await fse.readFile(path.join(first.repo, 'AGENTS.md'), 'utf8')).toBe(legacy);
    await fse.remove(path.join(first.repo, '.codebuddy/rules/teamai-context.md'));
    const retry = await installProjectPrompt('workbuddy', []);
    expect(retry.ack?.status).toBe('success');
    expect(await fse.readFile(path.join(first.repo, 'AGENTS.md'), 'utf8')).toBe('# Notes\n');
  });

  it('leaves the blocks an earlier release left for another installed tool that this prompt did not reach', async () => {
    const legacy = '# Team notes\n\n<!-- [teamai:claudemd:start] -->\nClaude\'s earlier selection\n<!-- [teamai:claudemd:end] -->\n';
    const { repo, ack } = await installProjectPrompt('codebuddy', ['.codebuddy/skills', '.claude/skills'], {
      files: { '.claude/CLAUDE.md': legacy },
    });

    expect(ack?.status).toBe('success');
    expect(await fse.readFile(path.join(repo, '.codebuddy', 'rules', 'teamai-context.md'), 'utf8')).toContain('PROJECT-PROMPT');
    expect(await fse.readFile(path.join(repo, '.claude', 'CLAUDE.md'), 'utf8')).toBe(legacy);
  });

  it('gives Codex a project prompt through its SessionStart and SubagentStart hooks', async () => {
    // Codex is installed for the member (~/.codex), not in the project.
    await fse.ensureDir(path.join(tmpDir, '.codex', 'skills'));
    const { reconcileHooks } = await import('../hooks.js');
    await reconcileHooks(path.join(tmpDir, '.codex', 'hooks.json'), 'codex', []);
    const { repo, ack } = await installProjectPrompt('codex', []);
    expect(await fse.pathExists(path.join(repo, '.codex'))).toBe(false);

    expect(ack?.status).toBe('success');
    const { buildHandlerRegistry, filterHandlersForConfig } = await import('../hook-handlers.js');
    const registry = filterHandlersForConfig(buildHandlerRegistry(), null);
    for (const [event, hookEventName] of [['session-start', 'SessionStart'], ['subagent-start', 'SubagentStart']] as const) {
      const outputs = (await Promise.all(registry.filter((reg) => reg.event === event)
        .map((reg) => reg.handler.execute({ cwd: repo, hook_event_name: hookEventName, source: 'startup' } as never, 'codex', null as never))))
        .filter((output): output is string => typeof output === 'string' && output.includes('PROJECT-PROMPT'));
      expect(outputs.map((output) => JSON.parse(output).hookSpecificOutput.hookEventName)).toEqual([hookEventName]);
    }
  });

  it('includes a newly downloaded HTTP prompt in Codex\'s first SessionStart output', async () => {
    await fse.ensureDir(path.join(tmpDir, '.codex', 'skills'));
    const { reconcileHooks } = await import('../hooks.js');
    await reconcileHooks(path.join(tmpDir, '.codex', 'hooks.json'), 'codex', []);
    const { ack, output } = await installProjectPrompt('codex', [], { sessionStart: true });
    expect(ack?.status).toBe('success');
    expect(output).toContain('PROJECT-PROMPT');
  });

  it('gives ZCode a project prompt through its SessionStart hook and writes it no file (#1221)', async () => {
    await fse.ensureDir(path.join(tmpDir, '.zcode', 'skills'));
    const { reconcileHooks } = await import('../hooks.js');
    await reconcileHooks(path.join(tmpDir, '.zcode', 'cli', 'config.json'), 'zcode', []);
    const { repo, ack, output } = await installProjectPrompt('zcode', [], { sessionStart: true });

    expect(ack?.status).toBe('success');
    expect(output).toContain('PROJECT-PROMPT');
    expect(await fse.readdir(repo)).toEqual(expect.not.arrayContaining(['AGENTS.md', '.zcode']));
  });

  it('records the OpenCode entry it adds in the project\'s data home, where uninstall reads it', async () => {
    // A partitioned project: its data home is under ~/.teamai/projects.
    const { projectSlug } = await import('../utils/partition.js');
    const project = path.join(tmpDir, 'project');
    const partition = path.join(tmpDir, '.teamai', 'projects', projectSlug(fs.realpathSync(tmpDir) + '/project'));
    await fse.outputFile(path.join(partition, 'config.yaml'),
      `repo:\n  localPath: ${partition}/team-repo\n  remote: https://example.com/t.git\nusername: u\nscope: project\nprojectRoot: ${project}\n`);
    // Its team's setting is readable (#915).
    await fse.outputFile(path.join(partition, 'team-repo', 'teamai.yaml'), 'team: t\nrepo: https://example.com/t.git\n');
    const { repo, ack } = await installProjectPrompt('opencode', ['.opencode/skills']);

    expect(ack?.status).toBe('success');
    const { loadStateForScope, resolveDataHomeForScope } = await import('../config.js');
    const dataHome = await resolveDataHomeForScope('project', repo);
    expect(dataHome).toBe(partition);
    const state = await loadStateForScope({ scope: 'project', projectRoot: repo, dataHome } as never);
    expect(state.opencodeContextEntries?.map((e) => e.entry)).toEqual(['.opencode/teamai-context.md']);
  });

  it('fails an OpenCode project prompt whose config teamai cannot list it in', async () => {
    const { ack } = await installProjectPrompt('opencode', ['.opencode/skills'], {
      files: { '.opencode/opencode.json': '{\n  "instructions": [\n' },
    });

    expect(ack?.status).toBe('failed');
  });

  it('fails a Pi project prompt while its extension is missing', async () => {
    const { ack } = await installProjectPrompt('pi', ['.pi/skills']);

    expect(ack?.status).toBe('failed');
  });

  it('fails a Claude project prompt whose target is a file teamai did not write, and says why', async () => {
    const mine = '# My own context rule\n';
    const { repo, ack } = await installProjectPrompt('claude', ['.claude/skills'], { files: { '.claude/rules/teamai-context.md': mine } });

    expect(ack?.status).toBe('failed');
    expect(String(ack?.error)).toContain('was not written by teamai');
    expect(await fse.readFile(path.join(repo, '.claude', 'rules', 'teamai-context.md'), 'utf8')).toBe(mine);
  });

  it('fails a Hermes project prompt over its 4,000-character section, and acks one that fits', async () => {
    const { injectHermesHooks } = await import('../hermes-hooks.js');
    await fse.ensureDir(path.join(tmpDir, '.hermes'));
    await injectHermesHooks();

    const over = await installProjectPrompt('hermes', [], { prompt: 'x'.repeat(4100) });
    expect(over.ack?.status).toBe('failed');
    expect(String(over.ack?.error)).toMatch(/over the 4000-character limit/);
    // The rejected prompt does not reach the session hook either.
    const { localAgentInstructionText } = await import('../local-agent.js');
    expect(await localAgentInstructionText(over.repo)).not.toContain('xxxx');

    const fits = await installProjectPrompt('hermes', [], { prompt: 'PROJECT-PROMPT' });
    expect(fits.ack?.status).toBe('success');
  });
});

describe('local-agent: loadLocalAgentConfig({ dryRun: true }) writes nothing (#893)', () => {
  const configPath = () => path.join(tmpDir, '.teamai', 'local-agent', 'config.json');

  it('drops a legacy group binding in memory and leaves config.json as it was', async () => {
    await setupConfig({ '/ws/legacy': { groupId: 7, boundAt: 'x' } });
    const before = await fse.readFile(configPath(), 'utf8');

    const { loadLocalAgentConfig } = await import('../local-agent.js');
    const config = await loadLocalAgentConfig({ dryRun: true });

    expect(config!.workspaceBindings).toEqual({});
    expect(await fse.readFile(configPath(), 'utf8')).toBe(before);
  });

  it('collapses path aliases in memory and leaves config.json as it was', async () => {
    const realWs = path.join(tmpDir, 'ws-real');
    const aliasWs = path.join(tmpDir, 'ws-alias');
    await fse.ensureDir(realWs);
    await fse.symlink(realWs, aliasWs, 'dir');
    await setupConfig({
      [realWs]: { projectId: 11, projectName: 'real', boundAt: 'x', ideType: 'codebuddy' },
      [aliasWs]: { projectId: 11, projectName: 'alias', boundAt: 'x', ideType: 'codebuddy' },
    });
    const before = await fse.readFile(configPath(), 'utf8');

    const { loadLocalAgentConfig } = await import('../local-agent.js');
    const config = await loadLocalAgentConfig({ dryRun: true });

    expect(Object.keys(config!.workspaceBindings)).toEqual([fse.realpathSync(realWs)]);
    expect(await fse.readFile(configPath(), 'utf8')).toBe(before);
  });

  it('backfills from an http config.yaml in memory without creating config.json', async () => {
    await fse.ensureDir(path.join(tmpDir, '.teamai'));
    await fse.writeFile(
      path.join(tmpDir, '.teamai', 'config.yaml'),
      [
        'username: tester',
        'repo:',
        '  kind: http',
        '  url: https://team.example/api',
        `  localPath: ${path.join(tmpDir, '.teamai', 'team-repo')}`,
        '  remote: https://team.example/api',
        '',
      ].join('\n'),
    );

    const { loadLocalAgentConfig } = await import('../local-agent.js');
    const dry = await loadLocalAgentConfig({ dryRun: true });
    expect(dry?.endpoint).toBe('https://team.example/api');
    expect(await fse.pathExists(configPath())).toBe(false);

    // Positive control: the same load without the flag persists the backfill.
    await loadLocalAgentConfig();
    expect(await fse.pathExists(configPath())).toBe(true);
  });
});

describe('local-agent: project installs stay out of git, and a member\'s file stays theirs (#915)', () => {
  const RULE = '# HTTP rule\n\nFrom the backend.\n';
  const skillMdOf = (name: string): string => `---\nname: ${name}\ndescription: test skill\n---\n# ${name}\nbody\n`;

  async function skillZip(name: string): Promise<Uint8Array> {
    const { zipSync, strToU8 } = await import('fflate');
    return zipSync({ [`${name}/SKILL.md`]: strToU8(skillMdOf(name)) });
  }

  const gitEnv = (): NodeJS.ProcessEnv => ({ ...process.env, HOME: tmpDir, GIT_CONFIG_NOSYSTEM: '1' });
  const git = (args: string[], cwd: string): string => execFileSync('git', args, { cwd, encoding: 'utf8', env: gitEnv() });
  const ignored = (cwd: string, rel: string): boolean =>
    spawnSync('git', ['check-ignore', '-q', rel], { cwd, env: gitEnv() }).status === 0;

  async function repo(name: string): Promise<string> {
    const dir = path.join(tmpDir, name);
    await fse.ensureDir(dir);
    git(['init', '-q', '-b', 'main'], dir);
    return fs.realpathSync.native(dir);
  }

  /** The member's user-scope config, holding the git exclude override. */
  async function flag(on: boolean): Promise<void> {
    await fse.outputFile(path.join(tmpDir, '.teamai', 'config.yaml'), [
      'repo:', `  localPath: ${path.join(tmpDir, '.teamai', 'team-repo')}`, '  remote: https://test.example.com/api',
      '  kind: http', '  url: https://test.example.com/api', 'username: tester', 'scope: user', `gitExcludeEnabled: ${on}`, '',
    ].join('\n'));
  }

  const skill = (id: number, slug: string, workspace: string, version = '1.0.0') => ({
    id, type: 'install_skill', skill_slug: slug, skill_version: version,
    download_url: `http://127.0.0.1:42100/skill.zip?slug=${slug}`, scope: 'workspace', workspace_path: workspace,
  });
  const rule = (id: number, slug: string, workspace: string, version = '1.0.0') => ({
    id, type: 'install_rule', rule_slug: slug, rule_version: version,
    download_url: `http://127.0.0.1:42100/${slug}.md?v=${version}`, scope: 'workspace', workspace_path: workspace,
  });

  async function run(commands: Record<string, unknown>[], cwd: string, tool = 'claude', event?: 'prompt_submit') {
    const configFile = path.join(tmpDir, '.teamai', 'local-agent', 'config.json');
    if (!await fse.pathExists(configFile)) await setupConfig();
    // Only an enrolled workspace syncs.
    const stored = await fse.readJson(configFile);
    const workspacePaths = [cwd, ...commands.flatMap((command) =>
      typeof command.workspace_path === 'string' ? [command.workspace_path] : [])];
    const missing = workspacePaths.filter((workspacePath) => !stored.workspaceBindings[workspacePath]);
    if (missing.length > 0) {
      Object.assign(stored.workspaceBindings, enrolled(...missing));
      await fse.writeJson(configFile, stored);
    }
    const zips = new Map<string, Uint8Array>();
    for (const command of commands) {
      if (command.type === 'install_skill') zips.set(String(command.skill_slug), await skillZip(String(command.skill_slug)));
    }
    const acks: Array<Record<string, unknown>> = [];
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL, init?: { body?: string }) => {
      const url = new URL(String(input));
      if (url.pathname === '/skill.zip') return new Response(Buffer.from(zips.get(url.searchParams.get('slug') ?? '')!));
      if (url.pathname.endsWith('.md')) return new Response(url.searchParams.get('v') === '1.0.0' ? RULE : `${RULE}\nVersion ${url.searchParams.get('v')}.\n`);
      if (url.pathname.includes('/local-agent/sync')) return new Response(JSON.stringify({ ok: true, commands }));
      if (url.pathname.includes('/commands/ack')) acks.push(JSON.parse(init?.body ?? '{}'));
      return new Response(JSON.stringify({ ok: true }));
    }));
    const { reportAndSyncLocalAgent } = await import('../local-agent.js');
    await reportAndSyncLocalAgent({
      cwd, tool, status: 'running',
      event: event && { type: event, timestamp: new Date().toISOString(), sessionId: 's', tool, cwd },
    });
    return acks;
  }

  const blockOf = (app: string): string[] | null => {
    const file = path.join(app, '.git', 'info', 'exclude');
    const content = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
    const match = /# \[teamai:local-agent:start\]\n([\s\S]*?)# \[teamai:local-agent:end\]\n/.exec(content);
    return match ? match[1].split('\n').filter(Boolean) : null;
  };

  it('lists the skills and rules it installs in a project in its own block while the flag is on, and an uninstall drops the line', async () => {
    await flag(true);
    const app = await repo('app');
    await fse.outputFile(path.join(app, '.claude', 'rules', 'mine.md'), '# Mine\n');

    const acks = await run([skill(1, 'http-skill', app), rule(2, 'http-rule', app)], app);

    expect(acks.map((ack) => ack.status)).toEqual(['success', 'success']);
    expect(ignored(app, '.claude/skills/http-skill/SKILL.md')).toBe(true);
    expect(ignored(app, '.claude/rules/http-rule.md')).toBe(true);
    expect(blockOf(app)).toEqual(['/.claude/rules/http-rule.md', '/.claude/skills/http-skill/SKILL.md', '/.teamai/.gitignore']);
    expect(git(['status', '--porcelain', '-uall', '--', '.claude'], app)).toBe('?? .claude/rules/mine.md\n');
    expect(await fse.readJson(path.join(tmpDir, '.teamai', 'local-agent', 'git-exclude.json')))
      .toEqual({ 'local-agent': [path.join(app, '.git', 'info', 'exclude')] });

    const removed = await run([{ id: 3, type: 'uninstall_skill', skill_slug: 'http-skill', scope: 'workspace', workspace_path: app }], app);

    expect(removed[0]?.status).toBe('success');
    expect(fs.existsSync(path.join(app, '.claude', 'skills', 'http-skill'))).toBe(false);
    expect(blockOf(app)).toEqual(['/.claude/rules/http-rule.md', '/.teamai/.gitignore']);

    const ruleRemoved = await run([{ id: 4, type: 'uninstall_rule', rule_slug: 'http-rule', scope: 'workspace', workspace_path: app }], app);

    expect(ruleRemoved[0]?.status).toBe('success');
    expect(blockOf(app)).toEqual(['/.teamai/.gitignore']);
  });

  it('writes no block while the flag is off', async () => {
    await flag(false);
    const app = await repo('app');

    await run([skill(1, 'http-skill', app), rule(2, 'http-rule', app)], app);

    expect(blockOf(app)).toBeNull();
    expect(git(['status', '--porcelain', '-uall', '--', '.claude'], app))
      .toBe('?? .claude/rules/http-rule.md\n?? .claude/skills/http-skill/SKILL.md\n');
  });

  it('keeps a member\'s skill and rule at the paths it would install to, and adopts a copy equal to the download', async () => {
    await flag(true);
    const app = await repo('app');
    const memberSkill = path.join(app, '.claude', 'skills', 'http-skill');
    const memberRule = path.join(app, '.claude', 'rules', 'http-rule.md');
    await fse.outputFile(path.join(memberSkill, 'SKILL.md'), '# my own skill\n');
    await fse.outputFile(memberRule, '# my own rule\n');
    await fse.outputFile(path.join(app, '.claude', 'rules', 'same-rule.md'), RULE);

    const acks = await run([skill(1, 'http-skill', app), rule(2, 'http-rule', app), rule(3, 'same-rule', app)], app);

    expect(acks.map(({ id, status, error }) => ({ id, status, error }))).toEqual([
      { id: 1, status: 'failed', error: `Kept ${memberSkill}: it is not teamai's (not in the local agent's records). Rename or delete it; the local agent installs http-skill on its next sync.` },
      { id: 2, status: 'failed', error: `Kept ${memberRule}: it is not teamai's (not in the local agent's records). Rename or delete it; the local agent installs http-rule on its next sync.` },
      { id: 3, status: 'success', error: '' },
    ]);
    expect(fs.readFileSync(path.join(memberSkill, 'SKILL.md'), 'utf8')).toBe('# my own skill\n');
    expect(fs.readFileSync(memberRule, 'utf8')).toBe('# my own rule\n');
    expect(blockOf(app)).toEqual(['/.claude/rules/same-rule.md', '/.teamai/.gitignore']);
    expect(git(['status', '--porcelain', '-uall', '--', '.claude'], app))
      .toBe('?? .claude/rules/http-rule.md\n?? .claude/skills/http-skill/SKILL.md\n');
  });

  it('counts an older CLI\'s entry as recorded where the copy is the installed version, lists it once it records its tools, and keeps an edited copy', async () => {
    await flag(true);
    const app = await repo('app');
    await run([skill(1, 'http-skill', app), rule(2, 'http-rule', app)], app);
    // What an older CLI left: the same entries, without the tools they went to.
    const manifestPath = path.join(tmpDir, '.teamai', 'local-agent', 'manifest.json');
    const manifest = await fse.readJson(manifestPath);
    for (const kind of ['skills', 'rules']) {
      for (const entry of Object.values(manifest.scopes[`project:${app}`][kind]) as Array<Record<string, unknown>>) delete entry.tools;
    }
    await fse.writeJson(manifestPath, manifest);
    await fse.writeFile(path.join(app, '.claude', 'skills', 'http-skill', 'SKILL.md'), '# edited by the member\n');

    const acks = await run([skill(3, 'http-skill', app, '2.0.0'), rule(4, 'http-rule', app, '2.0.0')], app);

    expect(acks.map(({ id, status }) => ({ id, status }))).toEqual([{ id: 3, status: 'failed' }, { id: 4, status: 'success' }]);
    expect(fs.readFileSync(path.join(app, '.claude', 'skills', 'http-skill', 'SKILL.md'), 'utf8')).toBe('# edited by the member\n');
    expect(fs.readFileSync(path.join(app, '.claude', 'rules', 'http-rule.md'), 'utf8')).toContain('Version 2.0.0.');
    expect((await fse.readJson(manifestPath)).scopes[`project:${app}`].rules['http-rule'].tools).toEqual(['claude']);
    expect(blockOf(app)).toEqual(['/.claude/rules/http-rule.md', '/.teamai/.gitignore']);
  });

  it('lists a main checkout\'s and a linked worktree\'s installs in their shared file, another repository\'s in its own, and none of a worktree that is gone', async () => {
    await flag(true);
    const app = await repo('app');
    await fse.outputFile(path.join(app, 'README.md'), '# app\n');
    git(['add', '-A'], app);
    git(['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'app'], app);
    // Inside the main checkout, so a leftover directory is still in a repository.
    git(['worktree', 'add', '-q', path.join(app, 'wt')], app);
    const worktree = fs.realpathSync.native(path.join(app, 'wt'));
    const other = await repo('other');

    await run([skill(1, 'main-skill', app), rule(2, 'wt-rule', worktree), rule(3, 'other-rule', other)], app);

    expect(blockOf(app)).toEqual(['/.claude/rules/wt-rule.md', '/.claude/skills/main-skill/SKILL.md', '/.teamai/.gitignore']);
    expect(ignored(worktree, '.claude/rules/wt-rule.md')).toBe(true);
    expect(blockOf(other)).toEqual(['/.claude/rules/other-rule.md', '/.teamai/.gitignore']);

    // The directory stays, with the copies in it, but it is no checkout any more.
    fs.rmSync(path.join(worktree, '.git'));
    git(['worktree', 'prune'], app);
    await run([rule(4, 'other-rule', other, '2.0.0')], other);

    expect(blockOf(app)).toEqual(['/.claude/skills/main-skill/SKILL.md', '/.teamai/.gitignore']);
    expect(blockOf(other)).toEqual(['/.claude/rules/other-rule.md', '/.teamai/.gitignore']);
  });

  it.skipIf(process.getuid?.() === 0)('removing the local agent drops its block after the per-entry loop, but the line of a copy it could not delete, and the retry removes the copy', async () => {
    await flag(true);
    const app = await repo('app');
    await run([skill(1, 'http-skill', app), rule(2, 'http-rule', app)], app);
    expect(blockOf(app)).toEqual(['/.claude/rules/http-rule.md', '/.claude/skills/http-skill/SKILL.md', '/.teamai/.gitignore']);
    // The skill's copy cannot be deleted, so its uninstall fails, and its cache stays to prove the copy teamai's.
    const copy = path.join(app, '.claude', 'skills', 'http-skill');
    fs.chmodSync(copy, 0o555);
    process.exitCode = undefined;
    try {
      const { removeLocalAgentHttp } = await import('../local-agent.js');
      await removeLocalAgentHttp();
    } finally {
      fs.chmodSync(copy, 0o755);
    }

    expect(fs.existsSync(path.join(copy, 'SKILL.md'))).toBe(true);
    expect(fs.existsSync(path.join(app, '.claude', 'rules', 'http-rule.md'))).toBe(false);
    // The copy left on disk stays out of git until it is gone, and its record stays for the retry.
    expect(blockOf(app)).toEqual(['/.claude/skills/http-skill/SKILL.md', '/.teamai/.gitignore']);
    expect(process.exitCode).toBe(1);
    expect(fs.existsSync(path.join(tmpDir, '.teamai', 'local-agent', 'manifest.json'))).toBe(true);

    process.exitCode = undefined;
    const { removeLocalAgentHttp } = await import('../local-agent.js');
    await removeLocalAgentHttp();

    expect(process.exitCode).toBeUndefined();
    expect(fs.existsSync(copy)).toBe(false);
    expect(blockOf(app)).toBeNull();
    expect(fs.existsSync(path.join(tmpDir, '.teamai', 'local-agent', 'manifest.json'))).toBe(false);
  });

  it.skipIf(process.getuid?.() === 0)('keeps a rule copy it could not delete, with its line and its cached source, and the retry removes the copy', async () => {
    await flag(true);
    const app = await repo('app');
    await run([rule(1, 'http-rule', app)], app);
    const rules = path.join(app, '.claude', 'rules');
    const copy = path.join(rules, 'http-rule.md');
    fs.chmodSync(rules, 0o555);
    process.exitCode = undefined;
    const { removeLocalAgentHttp } = await import('../local-agent.js');
    const { log } = await import('@teamai/shared/log');
    (log.warn as ReturnType<typeof vi.fn>).mockClear();
    try {
      await removeLocalAgentHttp();
    } finally {
      fs.chmodSync(rules, 0o755);
    }

    expect(process.exitCode).toBe(1);
    expect(fs.existsSync(copy)).toBe(true);
    expect(blockOf(app)).toEqual(['/.claude/rules/http-rule.md', '/.teamai/.gitignore']);
    // The warning names the file and why, so the member knows what to fix.
    expect((log.warn as ReturnType<typeof vi.fn>).mock.calls.map((c) => String(c[0])).join('\n')).toContain(copy);

    process.exitCode = undefined;
    await removeLocalAgentHttp();

    expect(process.exitCode).toBeUndefined();
    expect(fs.existsSync(copy)).toBe(false);
    expect(blockOf(app)).toBeNull();
  });

  it.skipIf(process.getuid?.() === 0)('keeps the record of a workspace cache removal could not delete, and deletes it on the retry', async () => {
    await flag(true);
    const app = await repo('app');
    await run([rule(1, 'http-rule', app)], app);
    const workspaces = path.join(app, '.teamai', 'workspaces');
    const [id] = fs.readdirSync(workspaces);
    const manifest = path.join(tmpDir, '.teamai', 'local-agent', 'manifest.json');
    const { removeLocalAgentHttp } = await import('../local-agent.js');
    fs.chmodSync(path.join(workspaces, id), 0o555);
    process.exitCode = undefined;
    try {
      await removeLocalAgentHttp();
    } finally {
      fs.chmodSync(path.join(workspaces, id), 0o755);
    }

    expect(process.exitCode).toBe(1);
    expect(fs.existsSync(path.join(workspaces, id, 'local-agent'))).toBe(true);
    expect(fs.existsSync(manifest)).toBe(true);

    process.exitCode = undefined;
    await removeLocalAgentHttp();

    expect(process.exitCode).toBeUndefined();
    expect(fs.existsSync(path.join(app, '.teamai'))).toBe(false);
    expect(fs.existsSync(manifest)).toBe(false);
  });

  it('keeps the cache .gitignore and its record while git cannot say whether it is tracked, and the retry removes it', async () => {
    await flag(true);
    const app = await repo('app');
    await run([rule(1, 'http-rule', app)], app);
    const gitignore = path.join(app, '.teamai', '.gitignore');
    expect(fs.existsSync(gitignore)).toBe(true);
    const head = fs.readFileSync(path.join(app, '.git', 'HEAD'), 'utf8');
    fs.writeFileSync(path.join(app, '.git', 'HEAD'), 'not a ref\n');
    const { removeLocalAgentHttp } = await import('../local-agent.js');
    process.exitCode = undefined;
    try {
      await removeLocalAgentHttp();
    } finally {
      fs.writeFileSync(path.join(app, '.git', 'HEAD'), head);
    }

    expect(process.exitCode).toBe(1);
    expect(fs.existsSync(gitignore)).toBe(true);

    process.exitCode = undefined;
    await removeLocalAgentHttp();

    expect(process.exitCode).toBeUndefined();
    expect(fs.existsSync(path.join(app, '.teamai'))).toBe(false);
    expect(blockOf(app)).toBeNull();
  });

  it('keeps a git exclude record it cannot read, with the blocks it may name', async () => {
    await flag(true);
    const app = await repo('app');
    await run([rule(1, 'http-rule', app)], app);
    const record = path.join(tmpDir, '.teamai', 'local-agent', 'git-exclude.json');
    const intact = fs.readFileSync(record, 'utf8');
    fs.writeFileSync(record, '{ not json\n');
    const { removeLocalAgentHttp } = await import('../local-agent.js');
    process.exitCode = undefined;

    await removeLocalAgentHttp();

    expect(process.exitCode).toBe(1);
    expect(fs.readFileSync(record, 'utf8')).toBe('{ not json\n');

    // The retry finds it still unreadable: still incomplete, not "nothing to remove".
    process.exitCode = undefined;
    await removeLocalAgentHttp();
    expect(process.exitCode).toBe(1);

    fs.writeFileSync(record, intact);
    process.exitCode = undefined;
    await removeLocalAgentHttp();
    expect(process.exitCode).toBeUndefined();
    expect(blockOf(app)).toBeNull();
    expect(fs.existsSync(record)).toBe(false);
  });

  it('follows a flag change at a run that brings no command, and leaves the block alone while nothing it is built from changed', async () => {
    await flag(true);
    const app = await repo('app');
    await run([skill(1, 'http-skill', app), rule(2, 'http-rule', app)], app);
    expect(blockOf(app)).toEqual(['/.claude/rules/http-rule.md', '/.claude/skills/http-skill/SKILL.md', '/.teamai/.gitignore']);

    await flag(false);
    await run([], app, 'claude', 'prompt_submit');
    expect(blockOf(app)).toBeNull();

    await flag(true);
    await run([], app, 'claude', 'prompt_submit');
    expect(blockOf(app)).toEqual(['/.claude/rules/http-rule.md', '/.claude/skills/http-skill/SKILL.md', '/.teamai/.gitignore']);

    // Nothing changed since: the run does not look at the exclude file.
    const exclude = path.join(app, '.git', 'info', 'exclude');
    const edited = fs.readFileSync(exclude, 'utf8').replace(/# \[teamai:local-agent:start\][\s\S]*# \[teamai:local-agent:end\]\n/, '');
    fs.writeFileSync(exclude, edited);
    await run([], app, 'claude', 'prompt_submit');
    expect(fs.readFileSync(exclude, 'utf8')).toBe(edited);
  });

  it('keeps a workspace\'s lines while its git-mode team\'s teamai.yaml cannot be read, and says why', async () => {
    await flag(true);
    const app = await repo('app');
    await run([skill(1, 'http-skill', app), rule(2, 'http-rule', app)], app);
    expect(blockOf(app)).toEqual(['/.claude/rules/http-rule.md', '/.claude/skills/http-skill/SKILL.md', '/.teamai/.gitignore']);
    // The workspace now follows a git-mode config with no override, whose team clone has no teamai.yaml.
    const clone = path.join(tmpDir, '.teamai', 'team-repo');
    await fse.ensureDir(clone);
    await fse.outputFile(path.join(tmpDir, '.teamai', 'config.yaml'), [
      'repo:', `  localPath: ${clone}`, '  remote: https://example.com/team.git', '  kind: git', '  url: https://example.com/team.git',
      'username: tester', 'scope: user', '',
    ].join('\n'));

    await run([], app, 'claude', 'prompt_submit');

    expect(blockOf(app)).toEqual(['/.claude/rules/http-rule.md', '/.claude/skills/http-skill/SKILL.md', '/.teamai/.gitignore']);
    const { localAgentGitExcludeNotices, readGitExcludeNotices } = await import('../git-exclude-notices.js');
    expect((await readGitExcludeNotices(localAgentGitExcludeNotices())).lastFailure?.message).toBe(
      `teamai could not read sharing.gitExclude from the team's teamai.yaml (${path.join(clone, 'teamai.yaml')}), `
      + `so it left the local agent's git exclude lines for ${app} as they were. Fix or restore teamai.yaml in the team repository, `
      + `or set \`gitExcludeEnabled\` in ${path.join(tmpDir, '.teamai', 'config.yaml')}, then start a new session.`,
    );

    // Nor does it install there meanwhile: either value could place a file where the other would not.
    const acks = await run([rule(3, 'other-rule', app)], app);
    expect(acks[0]?.status).toBe('failed');
    expect(acks[0]?.error).toBe(
      `teamai could not read sharing.gitExclude from the team's teamai.yaml (${path.join(clone, 'teamai.yaml')}), `
      + `so the local agent did not install other-rule in ${app}: it wrote nothing there. `
      + `Fix or restore teamai.yaml in the team repository, or set \`gitExcludeEnabled\` in ${path.join(tmpDir, '.teamai', 'config.yaml')}.`,
    );
    expect(fs.existsSync(path.join(app, '.claude', 'rules', 'other-rule.md'))).toBe(false);
    expect(blockOf(app)).toEqual(['/.claude/rules/http-rule.md', '/.claude/skills/http-skill/SKILL.md', '/.teamai/.gitignore']);
  });

  it('keeps those lines when git also cannot place the workspace\'s paths', async () => {
    await flag(true);
    const app = await repo('app');
    await run([skill(1, 'http-skill', app), rule(2, 'http-rule', app)], app);
    const before = ['/.claude/rules/http-rule.md', '/.claude/skills/http-skill/SKILL.md', '/.teamai/.gitignore'];
    expect(blockOf(app)).toEqual(before);
    const clone = path.join(tmpDir, '.teamai', 'team-repo');
    await fse.ensureDir(clone);
    await fse.outputFile(path.join(tmpDir, '.teamai', 'config.yaml'), [
      'repo:', `  localPath: ${clone}`, '  remote: https://example.com/team.git', '  kind: git', '  url: https://example.com/team.git',
      'username: tester', 'scope: user', '',
    ].join('\n'));
    await fse.writeFile(path.join(app, '.git', 'HEAD'), 'not a ref\n');

    await run([], app, 'claude', 'prompt_submit');

    expect(blockOf(app)).toEqual(before);
  });
});

describe('local-agent: config.json a person edited', () => {
  async function writeConfig(json: object): Promise<void> {
    const configDir = path.join(tmpDir, '.teamai', 'local-agent');
    await fse.ensureDir(configDir);
    await fse.writeJson(path.join(configDir, 'config.json'), json);
  }

  it('reads a config whose endpoint is not text as no config', async () => {
    await writeConfig({ endpoint: 1, createdAt: 'x', workspaceBindings: {} });

    const { loadLocalAgentConfig } = await import('../local-agent.js');

    expect(await loadLocalAgentConfig({ dryRun: true, envFallback: false })).toBeNull();
  });

  it('reads a config with no createdAt without making one up', async () => {
    await writeConfig({ endpoint: 'https://test.example.com/api', workspaceBindings: {} });

    const { loadLocalAgentConfig } = await import('../local-agent.js');

    expect((await loadLocalAgentConfig({ dryRun: true, envFallback: false }))?.createdAt).toBeUndefined();
  });

  it('leaves out a workspace binding that is not an object', async () => {
    const ok = { projectId: 3, projectName: 'p', boundAt: 'x' };
    await writeConfig({ endpoint: 'https://test.example.com/api', createdAt: 'x', workspaceBindings: { '/ws/bad': null, '/ws/ok': ok } });

    const { loadLocalAgentConfig } = await import('../local-agent.js');

    expect((await loadLocalAgentConfig({ dryRun: true }))?.workspaceBindings).toEqual({ '/ws/ok': ok });
  });

  it('reads a token or route override of another type as absent', async () => {
    await writeConfig({
      endpoint: 'https://test.example.com/api',
      token: 2,
      createdAt: 'x',
      routes: { sync: 1, report: '/custom/report' },
      workspaceBindings: {},
    });

    const { DEFAULT_ROUTES, loadLocalAgentConfig, resolveRoute } = await import('../local-agent.js');
    const config = await loadLocalAgentConfig({ dryRun: true });

    expect(config?.token).toBeUndefined();
    expect(config && resolveRoute(config, 'sync')).toBe(DEFAULT_ROUTES.sync);
    expect(config && resolveRoute(config, 'report')).toBe('/custom/report');
  });
});

describe('local-agent: onesuite CLS off when the cloud removes the agent', () => {
  const onesuiteConfig = () => path.join(tmpDir, '.onesuite-pilot', 'config.json');
  const clsOff = () => path.join(tmpDir, '.teamai', 'local-agent', 'onesuite-cls-off.json');
  const restartMarker = () => path.join(tmpDir, 'onesuite-restart-marker');

  const pilotConfig = {
    enabled: true,
    userId: 'u',
    agents: {
      'claude-code': { enabled: true, captureMessageContent: true },
      'grok-build': { enabled: true },
      codebuddy: { enabled: true },
      codex: { enabled: true },
    },
  };

  async function writePilot(config: unknown = pilotConfig): Promise<void> {
    await fse.outputJson(onesuiteConfig(), config);
  }

  async function installRestartStub(): Promise<void> {
    const binDir = path.join(tmpDir, '.local', 'bin');
    const bin = path.join(binDir, 'onesuite-pilot');
    const marker = restartMarker().replace(/'/g, `'\\''`);
    await fse.ensureDir(binDir);
    await fse.outputFile(bin, `#!/bin/sh\nprintf '%s\\n' "$1" > '${marker}'\n`, { mode: 0o755 });
    await fse.chmod(bin, 0o755);
  }

  async function waitForMarker(timeoutMs: number): Promise<string | null> {
    const marker = restartMarker();
    const deadline = Date.now() + timeoutMs;

    while (Date.now() < deadline) {
      if (await fse.pathExists(marker)) return fse.readFile(marker, 'utf8');
      await new Promise((resolve) => setTimeout(resolve, 20));
    }

    return null;
  }

  function removed(reason = 'agent_token_invalid') {
    return new Response(JSON.stringify({
      biz_request_id: 'ede02b04-5777-482c-a3aa-8e852eef89d8',
      error: 'Agent 接入凭证无效',
      reason,
    }), { status: 401, statusText: 'Unauthorized' });
  }

  function session(tool: string) {
    return {
      cwd: tmpDir,
      tool,
      event: { type: 'session_start' as const, timestamp: new Date().toISOString(), sessionId: TEST_SESSION_ID, tool },
    };
  }

  it.each([
    ['claude', 'claude-code'],
    ['grok', 'grok-build'],
    ['codebuddy', 'codebuddy'],
  ] as const)('turns off onesuite %s when report says the token is invalid', async (tool, agent) => {
    await setupConfig();
    await writePilot();
    await installRestartStub();
    vi.stubGlobal('fetch', vi.fn(async (url: string) => (
      String(url).includes('/local-agent/report') ? removed() : new Response(JSON.stringify({ ok: true }))
    )));

    const { reportAndSyncLocalAgent } = await import('../local-agent.js');
    await expect(reportAndSyncLocalAgent(session(tool))).resolves.toBe(false);

    const saved = await fse.readJson(onesuiteConfig());
    expect(saved.enabled).toBe(true);
    expect(saved.agents[agent].enabled).toBe(false);
    expect(saved.agents.codex.enabled).toBe(true);
    if (agent !== 'codebuddy') expect(saved.agents.codebuddy.enabled).toBe(true);
    if (agent === 'claude-code') expect(saved.agents['claude-code'].captureMessageContent).toBe(true);
    expect(await fse.readJson(clsOff())).toEqual([agent]);
    expect(await waitForMarker(2000)).toBe('restart\n');
  });

  it('turns the agent off when sync, not report, returns the invalid token', async () => {
    await setupConfig();
    await writePilot();
    await installRestartStub();
    vi.stubGlobal('fetch', vi.fn(async (url: string) => (
      String(url).includes('/local-agent/sync') ? removed() : new Response(JSON.stringify({ ok: true }))
    )));

    const { reportAndSyncLocalAgent } = await import('../local-agent.js');
    await expect(reportAndSyncLocalAgent({
      cwd: tmpDir,
      tool: 'codex',
      event: { type: 'prompt_submit', timestamp: new Date().toISOString(), sessionId: TEST_SESSION_ID, tool: 'codex' },
    })).resolves.toBe(false);

    const saved = await fse.readJson(onesuiteConfig());
    expect(saved.enabled).toBe(true);
    expect(saved.agents.codex.enabled).toBe(false);
    expect(saved.agents['claude-code'].enabled).toBe(true);
    expect(await fse.readJson(clsOff())).toEqual(['codex']);
    expect(await waitForMarker(2000)).toBe('restart\n');
  });

  it('leaves onesuite alone when the 401 has another reason', async () => {
    await setupConfig();
    await writePilot();
    await installRestartStub();
    const before = await fse.readFile(onesuiteConfig(), 'utf8');
    vi.stubGlobal('fetch', vi.fn(async () => removed('agent_token_mismatch')));

    const { reportAndSyncLocalAgent } = await import('../local-agent.js');
    await expect(reportAndSyncLocalAgent(session('claude'))).resolves.toBe(false);

    expect(await fse.readFile(onesuiteConfig(), 'utf8')).toBe(before);
    expect(await fse.pathExists(clsOff())).toBe(false);
    expect(await waitForMarker(200)).toBeNull();
  });

  it('leaves onesuite alone when get-config rejects an unbound token', async () => {
    await setupConfig();
    await writePilot();
    await installRestartStub();
    const before = await fse.readFile(onesuiteConfig(), 'utf8');
    vi.stubEnv('TEAMAI_PLUGIN_TOOL', 'claude');
    vi.stubGlobal('fetch', vi.fn(async () => removed()));

    try {
      const { runPluginReconcileWorker } = await import('../local-agent.js');
      await runPluginReconcileWorker();
    } finally {
      delete process.env.TEAMAI_PLUGIN_TOOL;
    }

    expect(await fse.readFile(onesuiteConfig(), 'utf8')).toBe(before);
    expect(await fse.pathExists(clsOff())).toBe(false);
    expect(await waitForMarker(200)).toBeNull();
  });

  it('does not rewrite the config or restart when that agent is already off', async () => {
    await setupConfig();
    const off = {
      ...pilotConfig,
      agents: { ...pilotConfig.agents, 'claude-code': { enabled: false, captureMessageContent: true } },
    };
    await writePilot(off);
    await installRestartStub();
    const before = await fse.readFile(onesuiteConfig(), 'utf8');
    vi.stubGlobal('fetch', vi.fn(async () => removed()));

    const { reportAndSyncLocalAgent } = await import('../local-agent.js');
    await expect(reportAndSyncLocalAgent(session('claude'))).resolves.toBe(false);

    expect(await fse.readFile(onesuiteConfig(), 'utf8')).toBe(before);
    expect(await fse.pathExists(clsOff())).toBe(false);
    expect(await waitForMarker(200)).toBeNull();
  });

  it('does not create an onesuite config that was not there', async () => {
    await setupConfig();
    await installRestartStub();
    vi.stubGlobal('fetch', vi.fn(async () => removed()));

    const { reportAndSyncLocalAgent } = await import('../local-agent.js');
    await expect(reportAndSyncLocalAgent(session('claude'))).resolves.toBe(false);

    expect(await fse.pathExists(onesuiteConfig())).toBe(false);
    expect(await fse.pathExists(clsOff())).toBe(false);
    expect(await waitForMarker(200)).toBeNull();
  });

  it('turns the remembered agent back on when a later report succeeds', async () => {
    await setupConfig();
    await writePilot();
    await installRestartStub();
    let rejectReport = true;
    vi.stubGlobal('fetch', vi.fn(async (url: string) => (
      String(url).includes('/local-agent/report') && rejectReport
        ? removed()
        : new Response(JSON.stringify({ ok: true }))
    )));

    const { reportAndSyncLocalAgent } = await import('../local-agent.js');
    await expect(reportAndSyncLocalAgent(session('claude'))).resolves.toBe(false);
    await fse.remove(restartMarker());
    rejectReport = false;
    await expect(reportAndSyncLocalAgent(session('claude'))).resolves.toBe(true);

    const saved = await fse.readJson(onesuiteConfig());
    expect(saved.enabled).toBe(true);
    expect(saved.agents['claude-code']).toEqual({ enabled: true, captureMessageContent: true });
    expect(saved.agents.codebuddy.enabled).toBe(true);
    expect(saved.agents.codex.enabled).toBe(true);
    expect(await fse.pathExists(clsOff())).toBe(false);
    expect(await waitForMarker(2000)).toBe('restart\n');
  });

  it('turns the remembered agent back on when a later sync succeeds', async () => {
    await setupConfig();
    await writePilot();
    await installRestartStub();
    let rejectSync = true;
    vi.stubGlobal('fetch', vi.fn(async (url: string) => (
      String(url).includes('/local-agent/sync') && rejectSync
        ? removed()
        : new Response(JSON.stringify({ ok: true }))
    )));
    const prompt = {
      cwd: tmpDir,
      tool: 'codex',
      event: { type: 'prompt_submit' as const, timestamp: new Date().toISOString(), sessionId: TEST_SESSION_ID, tool: 'codex' },
    };

    const { reportAndSyncLocalAgent } = await import('../local-agent.js');
    await expect(reportAndSyncLocalAgent(prompt)).resolves.toBe(false);
    await fse.remove(restartMarker());
    rejectSync = false;
    await expect(reportAndSyncLocalAgent(prompt)).resolves.toBe(true);

    const saved = await fse.readJson(onesuiteConfig());
    expect(saved.agents.codex.enabled).toBe(true);
    expect(saved.agents['claude-code'].enabled).toBe(true);
    expect(await fse.pathExists(clsOff())).toBe(false);
    expect(await waitForMarker(2000)).toBe('restart\n');
  });

  it('leaves an agent off when this process did not turn it off', async () => {
    await setupConfig();
    const off = {
      ...pilotConfig,
      agents: { ...pilotConfig.agents, codebuddy: { enabled: false } },
    };
    await writePilot(off);
    await installRestartStub();
    const before = await fse.readFile(onesuiteConfig(), 'utf8');
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ ok: true }))));

    const { reportAndSyncLocalAgent } = await import('../local-agent.js');
    await expect(reportAndSyncLocalAgent(session('codebuddy'))).resolves.toBe(true);

    expect(await fse.readFile(onesuiteConfig(), 'utf8')).toBe(before);
    expect(await fse.pathExists(clsOff())).toBe(false);
    expect(await waitForMarker(200)).toBeNull();
  });

  it('does not turn the agent back on when get-config succeeds', async () => {
    await setupConfig();
    const off = {
      ...pilotConfig,
      agents: { ...pilotConfig.agents, 'claude-code': { enabled: false, captureMessageContent: true } },
    };
    await writePilot(off);
    await fse.outputJson(clsOff(), ['claude-code']);
    await installRestartStub();
    const before = await fse.readFile(onesuiteConfig(), 'utf8');
    vi.stubEnv('TEAMAI_PLUGIN_TOOL', 'claude');
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ ok: true }))));

    try {
      const { runPluginReconcileWorker } = await import('../local-agent.js');
      await runPluginReconcileWorker();
    } finally {
      delete process.env.TEAMAI_PLUGIN_TOOL;
    }

    expect(await fse.readFile(onesuiteConfig(), 'utf8')).toBe(before);
    expect(await fse.readJson(clsOff())).toEqual(['claude-code']);
    expect(await waitForMarker(200)).toBeNull();
  });
});

describe('local-agent: safe ZIP extraction for skills and rules', () => {
  const port = 42099;

  async function runZipCommand(command: Record<string, unknown>, zipBytes: Uint8Array): Promise<Array<Record<string, unknown>>> {
    await setupConfig();
    await fse.ensureDir(path.join(tmpDir, '.codebuddy', 'skills'));
    await fse.ensureDir(path.join(tmpDir, '.codebuddy', 'rules'));

    const acks: Array<Record<string, unknown>> = [];
    const fetchMock = vi.fn(async (input: string | URL, init?: { body?: string }) => {
      const url = String(input);
      if (url.includes('/pkg.zip')) {
        return new Response(Buffer.from(zipBytes));
      }
      if (url.includes('/local-agent/sync')) {
        return new Response(JSON.stringify({ ok: true, commands: [command] }));
      }
      if (url.includes('/commands/ack')) {
        acks.push(JSON.parse(init?.body ?? '{}'));
      }
      return new Response(JSON.stringify({ ok: true }));
    });
    vi.stubGlobal('fetch', fetchMock);

    const { reportAndSyncLocalAgent } = await import('../local-agent.js');
    await reportAndSyncLocalAgent({ cwd: tmpDir, tool: 'codebuddy', status: 'running' });
    return acks;
  }

  it('extracts a valid skill ZIP with binary assets in-process without external unzip', async () => {
    const { zipSync, strToU8 } = await import('fflate');
    const binaryAsset = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xff, 0x00, 0xfe]);
    const zip = zipSync({
      'safe-skill/SKILL.md': strToU8('---\nname: safe-skill\ndescription: test\n---\n# safe-skill\n'),
      'safe-skill/assets/icon.png': binaryAsset,
    });

    const acks = await runZipCommand({
      id: 10,
      type: 'install_skill',
      skill_slug: 'safe-skill',
      skill_version: '1.0.0',
      download_url: `http://127.0.0.1:${port}/pkg.zip`,
    }, zip);

    expect(acks[0]?.status).toBe('success');
    const installedIcon = await fse.readFile(path.join(tmpDir, '.codebuddy', 'skills', 'safe-skill', 'assets', 'icon.png'));
    expect(Buffer.from(installedIcon)).toEqual(Buffer.from(binaryAsset));
  });

  it('rejects a rule ZIP containing a POSIX symlink entry', async () => {
    const { zipSync, strToU8 } = await import('fflate');
    const secretFile = path.join(tmpDir, 'host-secret.txt');
    await fse.writeFile(secretFile, 'SUPER_SECRET_TOKEN\n');
    const zip = zipSync({
      'evil-rule.md': [strToU8(secretFile), { os: 3, attrs: (0o120777 << 16) >>> 0 }],
    });

    const acks = await runZipCommand({
      id: 11,
      type: 'install_rule',
      rule_slug: 'evil-rule',
      rule_version: '1.0.0',
      download_url: `http://127.0.0.1:${port}/pkg.zip`,
    }, zip);

    expect(acks[0]?.status).toBe('failed');
    expect(String(acks[0]?.error ?? '')).toMatch(/symlink/i);
    expect(await fse.pathExists(path.join(tmpDir, '.codebuddy', 'rules', 'evil-rule.md'))).toBe(false);
  });

  it('rejects a skill ZIP containing path traversal entries', async () => {
    const { zipSync, strToU8 } = await import('fflate');
    const zip = zipSync({
      'evil-skill/SKILL.md': strToU8('---\nname: evil-skill\n---\n'),
      '../escaped.md': strToU8('pwned'),
    });

    const acks = await runZipCommand({
      id: 12,
      type: 'install_skill',
      skill_slug: 'evil-skill',
      skill_version: '1.0.0',
      download_url: `http://127.0.0.1:${port}/pkg.zip`,
    }, zip);

    expect(acks[0]?.status).toBe('failed');
    expect(String(acks[0]?.error ?? '')).toMatch(/path traversal/i);
    expect(await fse.pathExists(path.join(tmpDir, '.codebuddy', 'skills', 'evil-skill'))).toBe(false);
  });

  it('rejects a ZIP archive whose uncompressed size exceeds the extraction limit', async () => {
    const { zipSync } = await import('fflate');
    // 52 MiB of zeros compresses to ~52 KiB (zip bomb test).
    const bombPayload = new Uint8Array(52 * 1024 * 1024);
    const zip = zipSync({ 'bomb-rule.md': bombPayload }, { level: 9 });

    const acks = await runZipCommand({
      id: 13,
      type: 'install_rule',
      rule_slug: 'bomb-rule',
      rule_version: '1.0.0',
      download_url: `http://127.0.0.1:${port}/pkg.zip`,
    }, zip);

    expect(acks[0]?.status).toBe('failed');
    expect(String(acks[0]?.error ?? '')).toMatch(/maximum extracted size|too large/i);
  });

  it('discards partial skill extraction and reports failed ack when extraction fails after writing files', async () => {
    const { zipSync, strToU8 } = await import('fflate');
    const brokenZip = zipSync({
      'partial-skill/SKILL.md': strToU8('---\nname: partial-skill\ndescription: broken\n---\n'),
      'partial-skill/conflict': strToU8('regular file'),
      'partial-skill/conflict/nested.txt': strToU8('fails after earlier writes'),
    });

    const acks = await runZipCommand({
      id: 14,
      type: 'install_skill',
      skill_slug: 'partial-skill',
      skill_version: '1.0.0',
      download_url: `http://127.0.0.1:${port}/pkg.zip`,
    }, brokenZip);

    expect(acks[0]?.status).toBe('failed');
    expect(String(acks[0]?.error ?? '')).not.toBe('');
    expect(await fse.pathExists(path.join(tmpDir, '.codebuddy', 'skills', 'partial-skill'))).toBe(false);
    expect(await fse.readdir(path.join(tmpDir, '.codebuddy', 'skills'))).toEqual([]);
  });

  it('preserves the previously installed skill version and manifest when an update fails mid-extraction', async () => {
    const { zipSync, strToU8 } = await import('fflate');
    const v1Zip = zipSync({
      'safe-skill/SKILL.md': strToU8('---\nname: safe-skill\ndescription: v1\n---\n# v1\n'),
      'safe-skill/v1.txt': strToU8('keep-v1'),
    });

    const installAcks = await runZipCommand({
      id: 15,
      type: 'install_skill',
      skill_slug: 'safe-skill',
      skill_version: '1.0.0',
      download_url: `http://127.0.0.1:${port}/pkg.zip`,
    }, v1Zip);
    expect(installAcks[0]?.status).toBe('success');

    const brokenV2Zip = zipSync({
      'safe-skill/SKILL.md': strToU8('---\nname: safe-skill\ndescription: v2\n---\n# v2\n'),
      'safe-skill/conflict': strToU8('regular file'),
      'safe-skill/conflict/nested.txt': strToU8('fails mid-extraction'),
    });

    const updateAcks = await runZipCommand({
      id: 16,
      type: 'install_skill',
      skill_slug: 'safe-skill',
      skill_version: '2.0.0',
      download_url: `http://127.0.0.1:${port}/pkg.zip`,
    }, brokenV2Zip);

    expect(updateAcks[0]?.status).toBe('failed');
    expect(String(updateAcks[0]?.error ?? '')).not.toBe('');
    const skillDir = path.join(tmpDir, '.codebuddy', 'skills', 'safe-skill');
    expect(await fse.readFile(path.join(skillDir, 'SKILL.md'), 'utf-8')).toContain('# v1');
    expect(await fse.readFile(path.join(skillDir, 'v1.txt'), 'utf-8')).toBe('keep-v1');
    expect(await fse.pathExists(path.join(skillDir, 'conflict'))).toBe(false);

    const manifest = await fse.readJson(path.join(tmpDir, '.teamai', 'local-agent', 'manifest.json'));
    expect(manifest.scopes?.user?.skills?.['safe-skill']?.version).toBe('1.0.0');
  });

  it('preserves the previously installed rule version and manifest when an update fails mid-extraction', async () => {
    const { zipSync, strToU8 } = await import('fflate');
    const v1Zip = zipSync({
      'safe-rule.md': strToU8('# rule v1\n'),
    });

    const installAcks = await runZipCommand({
      id: 17,
      type: 'install_rule',
      rule_slug: 'safe-rule',
      rule_version: '1.0.0',
      download_url: `http://127.0.0.1:${port}/pkg.zip`,
    }, v1Zip);
    expect(installAcks[0]?.status).toBe('success');

    const brokenV2Zip = zipSync({
      'safe-rule.md': strToU8('# rule v2\n'),
      'conflict': strToU8('regular file'),
      'conflict/nested.md': strToU8('fails mid-extraction'),
    });

    const updateAcks = await runZipCommand({
      id: 18,
      type: 'install_rule',
      rule_slug: 'safe-rule',
      rule_version: '2.0.0',
      download_url: `http://127.0.0.1:${port}/pkg.zip`,
    }, brokenV2Zip);

    expect(updateAcks[0]?.status).toBe('failed');
    expect(String(updateAcks[0]?.error ?? '')).not.toBe('');
    expect(await fse.readFile(path.join(tmpDir, '.codebuddy', 'rules', 'safe-rule.md'), 'utf-8')).toContain('# rule v1');

    const manifest = await fse.readJson(path.join(tmpDir, '.teamai', 'local-agent', 'manifest.json'));
    expect(manifest.scopes?.user?.rules?.['safe-rule']?.version).toBe('1.0.0');
  });
});
