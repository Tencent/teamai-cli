import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import fse from 'fs-extra';
import { parse } from 'smol-toml';
import { execFileSync } from 'node:child_process';
import YAML from 'yaml';
import JSON5 from 'json5';
import {
  DSH_MCP_PLUGIN,
  dshMcpPatchId,
  renderGrokBlock,
  renderJsonEntry,
  serverNameProblem,
  supportsTransport,
} from '../resources/mcp-format.js';
import {
  buildDesiredMcpContext,
  desiredMcpForTarget,
  mcpManifestKey,
  readJsonDoc,
  reconcileMcpForConfig as reconcileMcpConfig,
  resolveMcpTargets,
  writeJsonDoc,
} from '../mcp-reconcile.js';
import type { McpTarget } from '../mcp-reconcile.js';
import { mcpFormatOf } from '../tool-registry.js';
import { DEFAULT_TOOL_PATHS, TeamaiConfigSchema as TeamConfigSchema } from '../types.js';
import type { LocalConfig, McpServerDef, TeamaiConfig } from '../types.js';
import { resetWarnOnce } from '../utils/warn-once.js';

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

let tmpDir: string;
let origHome: string | undefined;
let origCopilotHome: string | undefined;

const COPILOT_SERVER = 'copilot-enterprise';

beforeEach(async () => {
  tmpDir = await fse.mkdtemp(path.join(os.tmpdir(), 'teamai-mcp-test-'));
  origHome = process.env.HOME;
  origCopilotHome = process.env.COPILOT_HOME;
  process.env.HOME = tmpDir;
});

afterEach(async () => {
  process.env.HOME = origHome;
  if (origCopilotHome === undefined) delete process.env.COPILOT_HOME;
  else process.env.COPILOT_HOME = origCopilotHome;
  await fse.remove(tmpDir);
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

async function setupConfig(bindings: Record<string, unknown> = {}): Promise<void> {
  const configDir = path.join(tmpDir, '.teamai', 'local-agent');
  await fse.ensureDir(configDir);
  await fse.writeJson(path.join(configDir, 'config.json'), {
    endpoint: 'https://test.example.com/api',
    token: 'test-token',
    localAgentId: 'test-agent-id',
    createdAt: '2026-01-01T00:00:00.000Z',
    workspaceBindings: bindings,
  });
}

async function runResponse(
  body: Record<string, unknown>,
  tool: string = 'codebuddy',
  cwd: string = tmpDir,
): Promise<Array<Record<string, unknown>>> {
  // 确保 tool 目录存在，使 isToolInstalled 检查通过
  await fse.ensureDir(path.join(tmpDir, `.${tool}`, 'skills'));
  // A workspace syncs only once enrolled (`teamai bind-project` ran in it).
  await setupConfig(cwd === tmpDir ? {} : {
    [fs.realpathSync.native(cwd)]: { projectId: 0, projectName: '__pending__', boundAt: '2026-01-01T00:00:00.000Z' },
  });
  const acks: Array<Record<string, unknown>> = [];
  const fetchMock = vi.fn(async (input: string | URL, init?: { body?: string }) => {
    const url = String(input);
    if (url.includes('/local-agent/sync')) {
      return new Response(JSON.stringify({ ok: true, ...body }));
    }
    if (url.includes('/commands/ack')) {
      acks.push(JSON.parse(init?.body ?? '{}'));
    }
    return new Response(JSON.stringify({ ok: true }));
  });
  vi.stubGlobal('fetch', fetchMock);
  const { reportAndSyncLocalAgent } = await import('../local-agent.js');
  await reportAndSyncLocalAgent({ cwd, tool, status: 'running' });
  return acks;
}

describe('local-agent: MCP install/uninstall commands', () => {
  it('records Muse content ownership for a CLI uninstall after native key reordering', async () => {
    const file = path.join(tmpDir, '.config', 'muse', 'settings.json');
    await fse.outputJson(file, { schema_version: 1 });
    const acks = await runResponse({ cmds: [{ id: 8989, type: 'install_mcp', scope: 'user', slug: 'muse-fixture', version: '1',
      mcp_config: { transport: 'stdio', command: 'node', args: ['server.mjs'], env: { B: 'two', A: 'one' } },
    }] }, 'muse');
    expect(acks[0].status).toBe('success');
    const settings = await fse.readJson(file);
    delete settings.mcpServers['muse-fixture'].type;
    settings.mcpServers['muse-fixture'] = Object.fromEntries(Object.entries(settings.mcpServers['muse-fixture']).toReversed());
    await fse.writeJson(file, settings);
    const { reconcileMcpForConfig } = await import('../mcp-reconcile.js');
    const { TeamaiConfigSchema } = await import('../types.js');
    await reconcileMcpForConfig(TeamaiConfigSchema.parse({ team: 'fixture', repo: 'fixture', provider: 'git' }), {
      repo: { kind: 'http', localPath: path.join(tmpDir, 'stub'), remote: 'https://test.example.com/api' },
      username: 'tester', scope: 'user', enabledAgents: ['muse'], additionalRoles: [],
    }, { removeAll: true });
    expect((await fse.readJson(file)).mcpServers).not.toHaveProperty('muse-fixture');
  });

  it.each(['', 'model = "gpt-5"', 'model = "gpt-5"\r\n'])('leaves Codex config.toml byte-identical when it installs or removes a server again, over %j', async (initial) => {
    const file = path.join(tmpDir, '.codex', 'config.toml');
    await fse.ensureDir(path.dirname(file));
    await fse.writeFile(file, initial);
    let id = 12000;
    const run = async (slug: string, type: 'install_mcp' | 'uninstall_mcp'): Promise<string> => {
      const command = { id: id++, type, scope: 'user', slug, version: '1', mcp_config: { transport: 'http', url: `https://${slug}.example.com/mcp` } };
      expect((await runResponse({ cmds: [command] }, 'codex'))[0].status).toBe('success');
      return fse.readFile(file, 'utf8');
    };

    await run('a', 'install_mcp');
    const installed = await run('b', 'install_mcp');
    expect(await run('b', 'install_mcp')).toBe(installed);
    expect(await run('a', 'install_mcp')).toBe(installed);

    await fse.appendFile(file, '[mcp_servers.mine]\ncommand = "mine"\n');
    const removed = await run('a', 'uninstall_mcp');
    expect(await run('a', 'uninstall_mcp')).toBe(removed);
    expect(await run('b', 'install_mcp')).toBe(removed);
    await run('b', 'uninstall_mcp');
    expect(parse(await fse.readFile(file, 'utf8')).mcp_servers).toEqual({ mine: { command: 'mine' } });
  });


  describe.each(['grok', 'codex'])('direct %s TOML installs', (tool) => {
    const model = 'model = "member-model"\n';
    const inline = model + 'mcp_servers = { personal = { command = "member-server" } }\n';
    let file: string;
    let manifest: string;
    let id: number;

    beforeEach(() => {
      file = path.join(tmpDir, `.${tool}`, 'config.toml');
      manifest = path.join(tmpDir, '.teamai', 'managed-mcp.json');
      id = 12100;
    });

    const install = (command: string) => runResponse({ cmds: [{
      id: id++, type: 'install_mcp', scope: 'user', slug: 'team-mcp', version: '1',
      mcp_config: { transport: 'stdio', command },
    }] }, tool);

    it.each([
      ['an inline MCP table', inline, 'would produce invalid TOML'],
      ['an already invalid config', model + '[mcp_servers\n', 'as TOML'],
    ])('leaves %s untouched and creates no ownership record', async (_label, original, error) => {
      await fse.outputFile(file, original);

      expect((await install('new-server'))[0]).toMatchObject({ status: 'failed', error: expect.stringContaining(error) });
      expect(await fse.readFile(file, 'utf8')).toBe(original);
      expect(await fse.pathExists(manifest)).toBe(false);
    });

    it('preserves existing ownership on an inline-table conflict and updates after the table is expanded', async () => {
      await fse.outputFile(file, `\uFEFF${model}`);
      expect((await install('old-server'))[0].status).toBe('success');
      const installed = await fse.readFile(file, 'utf8');
      expect(installed.startsWith(`\uFEFF${model}`)).toBe(true);
      const before = await fse.readFile(manifest, 'utf8');
      const conflict = `\uFEFF${inline}`;
      await fse.writeFile(file, conflict);

      expect((await install('new-server'))[0]).toMatchObject({ status: 'failed', error: expect.stringContaining('would produce invalid TOML') });
      expect(await fse.readFile(file, 'utf8')).toBe(conflict);
      expect(await fse.readFile(manifest, 'utf8')).toBe(before);

      await fse.writeFile(file, installed + '[mcp_servers.personal]\ncommand = "member-server"\n');
      expect((await install('new-server'))[0].status).toBe('success');
      const updated = await fse.readFile(file, 'utf8');
      expect(updated.startsWith('\uFEFF')).toBe(true);
      expect(parse(updated.slice(1))).toMatchObject({
        model: 'member-model', mcp_servers: { 'team-mcp': { command: 'new-server' }, personal: { command: 'member-server' } },
      });
      expect(await fse.readFile(manifest, 'utf8')).not.toBe(before);
    });

    it.each(['config', 'manifest'])('keeps the existing config and ownership after a %s write failure, then retries', async (failure) => {
      await fse.outputFile(file, model);
      expect((await install('old-server'))[0].status).toBe('success');
      const original = await fse.readFile(file, 'utf8');
      const before = await fse.readFile(manifest, 'utf8');
      const error = `simulated ${failure} write failure`;
      const rename = fs.promises.rename;
      const fsUtils = await import('../utils/fs.js');
      const write = fsUtils.writeJsonAtomic;
      const spy = failure === 'config'
        ? vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
          if (to === file) throw new Error(error);
          await rename(from, to);
        })
        : vi.spyOn(fsUtils, 'writeJsonAtomic').mockImplementation(async (target, ...args) => {
          if (target === manifest) throw new Error(error);
          await write(target, ...args);
        });

      expect((await install('new-server'))[0]).toMatchObject({ status: 'failed', error: expect.stringContaining(error) });
      spy.mockRestore();
      expect(await fse.readFile(file, 'utf8')).toBe(original);
      expect(await fse.readFile(manifest, 'utf8')).toBe(before);

      expect((await install('new-server'))[0].status).toBe('success');
      expect(parse(await fse.readFile(file, 'utf8'))).toMatchObject({
        model: 'member-model', mcp_servers: { 'team-mcp': { command: 'new-server' } },
      });
      expect(await fse.readFile(manifest, 'utf8')).not.toBe(before);
    });

    it('keeps ownership when uninstall encounters an unfinished TOML value hiding the server, then removes it after repair', async () => {
      await fse.outputFile(file, model);
      expect((await runResponse({ cmds: [{
        id: id++, type: 'install_mcp', scope: 'user', slug: 'team-mcp', version: '1',
        mcp_config: { transport: 'http', url: 'https://mcp.example.com', headers: { Authorization: 'Bearer secret-token' } },
      }] }, tool))[0].status).toBe('success');

      const installed = await fse.readFile(file, 'utf8');
      const before = await fse.readFile(manifest, 'utf8');
      const broken = `note = """unfinished\n${installed}`;
      await fse.writeFile(file, broken);

      const uninstall = () => runResponse({ cmds: [{
        id: id++, type: 'uninstall_mcp', scope: 'user', slug: 'team-mcp', version: '1',
      }] }, tool);

      expect((await uninstall())[0]).toMatchObject({ status: 'failed', error: expect.stringContaining('cannot parse') });
      expect(await fse.readFile(file, 'utf8')).toBe(broken);
      expect(await fse.readFile(manifest, 'utf8')).toBe(before);

      await fse.writeFile(file, `note = """fixed"""\n${installed}`);
      expect((await uninstall())[0].status).toBe('success');
      const after = await fse.readFile(file, 'utf8');
      expect(after).not.toContain('secret-token');
      expect(parse(after)).toEqual({ note: 'fixed', model: 'member-model' });
      expect((await fse.readJson(manifest) as Record<string, unknown>)[tool]).toBeUndefined();
    });
  });

  it('installs and removes Pi MCP with native transport and timeout units', async () => {
    const file = path.join(tmpDir, '.pi', 'agent', 'mcp.json');
    const acks = await runResponse({ cmds: [{
      id: 8980, type: 'install_mcp', scope: 'user', slug: 'pi-fixture', version: '1',
      mcp_config: { transport: 'http', url: 'https://example.com/mcp', timeout: 1500 },
    }] }, 'pi');
    expect(acks[0].status).toBe('success');
    expect((await fse.readJson(file)).mcpServers['pi-fixture']).toEqual({
      type: 'http', url: 'https://example.com/mcp', timeout: 1.5,
    });
    const removed = await runResponse({ cmds: [{
      id: 8981, type: 'uninstall_mcp', scope: 'user', slug: 'pi-fixture', version: '1',
    }] }, 'pi');
    expect(removed[0].status).toBe('success');
    expect((await fse.readJson(file)).mcpServers).toEqual({});
  });

  it('uses COPILOT_HOME for user-scope install and uninstall', async () => {
    const copilotHome = path.join(tmpDir, 'custom-copilot-home');
    const configFile = path.join(copilotHome, 'mcp-config.json');
    process.env.COPILOT_HOME = copilotHome;

    let acks = await runResponse({
      cmds: [{
        id: 8990,
        type: 'install_mcp',
        scope: 'user',
        slug: COPILOT_SERVER,
        version: '1.0.0',
        mcp_config: {
          transport: 'http',
          url: 'https://copilot.example.com/mcp',
        },
      }],
    }, 'copilot');

    expect(acks[0].status).toBe('success');
    expect(await fse.pathExists(path.join(tmpDir, 'mcp-config.json'))).toBe(false);
    let document = await fse.readJson(configFile);
    expect(document.mcpServers[COPILOT_SERVER]).toEqual({
      type: 'http',
      tools: ['*'],
      url: 'https://copilot.example.com/mcp',
    });

    acks = await runResponse({
      cmds: [{
        id: 8991,
        type: 'uninstall_mcp',
        scope: 'user',
        slug: COPILOT_SERVER,
        version: '1.0.0',
      }],
    }, 'copilot');

    expect(acks[0].status).toBe('success');
    document = await fse.readJson(configFile);
    expect(document.mcpServers[COPILOT_SERVER]).toBeUndefined();
  });

  it('preserves a bare Copilot project map through install and uninstall', async () => {
    const workspacePath = path.join(tmpDir, 'copilot-project');
    const configFile = path.join(workspacePath, '.github', 'mcp.json');
    const userServer = { type: 'http', url: 'https://user.example.com/mcp' };
    await fse.ensureDir(path.dirname(configFile));
    await fse.writeJson(configFile, { 'user-server': userServer });

    let acks = await runResponse({
      cmds: [{
        id: 8992,
        type: 'install_mcp',
        scope: 'workspace',
        workspace_path: workspacePath,
        slug: COPILOT_SERVER,
        version: '1.0.0',
        mcp_config: {
          transport: 'http',
          url: 'https://copilot.example.com/mcp',
        },
      }],
    }, 'copilot');

    expect(acks[0].status).toBe('success');
    let document = await fse.readJson(configFile);
    expect(document['user-server']).toEqual(userServer);
    expect(document[COPILOT_SERVER]).toEqual(expect.objectContaining({ type: 'http' }));
    expect(document.mcpServers).toBeUndefined();

    acks = await runResponse({
      cmds: [{
        id: 8993,
        type: 'uninstall_mcp',
        scope: 'workspace',
        workspace_path: workspacePath,
        slug: COPILOT_SERVER,
        version: '1.0.0',
      }],
    }, 'copilot');

    expect(acks[0].status).toBe('success');
    document = await fse.readJson(configFile);
    expect(document).toEqual({ 'user-server': userServer });
  });

  it('uninstalls a bare Copilot project entry once another tool has written mcpServers into the file', async () => {
    const workspacePath = path.join(tmpDir, 'copilot-shared-project');
    const configFile = path.join(workspacePath, '.github', 'mcp.json');
    const userServer = { type: 'http', url: 'https://user.example.com/mcp' };
    await fse.ensureDir(path.dirname(configFile));
    await fse.writeJson(configFile, { 'user-server': userServer });
    const command = { scope: 'workspace', workspace_path: workspacePath, slug: COPILOT_SERVER, version: '1.0.0' };
    let acks = await runResponse({
      cmds: [{ id: 8995, type: 'install_mcp', ...command, mcp_config: { transport: 'http', url: 'https://copilot.example.com/mcp' } }],
    }, 'copilot');
    expect(acks[0].status).toBe('success');
    const other = { mcpServers: { claude: { type: 'http', url: 'https://claude.example.com/mcp' } } };
    await fse.writeJson(configFile, { ...await fse.readJson(configFile), ...other });

    acks = await runResponse({ cmds: [{ id: 8996, type: 'uninstall_mcp', ...command }] }, 'copilot');

    expect(acks[0].status).toBe('success');
    expect(await fse.readJson(configFile)).toEqual({ 'user-server': userServer, ...other });
  });

  it('replaces a bare Copilot project entry it installs again once another tool has written mcpServers into the file', async () => {
    const workspacePath = path.join(tmpDir, 'copilot-reinstall-project');
    const configFile = path.join(workspacePath, '.github', 'mcp.json');
    await fse.ensureDir(path.dirname(configFile));
    await fse.writeJson(configFile, {});
    const command = { scope: 'workspace', workspace_path: workspacePath, slug: COPILOT_SERVER };
    let acks = await runResponse({
      cmds: [{ id: 8997, type: 'install_mcp', ...command, version: '1.0.0', mcp_config: { transport: 'http', url: 'https://old.example.com/mcp' } }],
    }, 'copilot');
    expect(acks[0].status).toBe('success');
    const other = { mcpServers: { claude: { type: 'http', url: 'https://claude.example.com/mcp' } } };
    await fse.writeJson(configFile, { ...await fse.readJson(configFile), ...other });

    acks = await runResponse({
      cmds: [{ id: 8998, type: 'install_mcp', ...command, version: '1.0.1', mcp_config: { transport: 'http', url: 'https://new.example.com/mcp' } }],
    }, 'copilot');

    expect(acks[0].status).toBe('success');
    const doc = await fse.readJson(configFile) as Record<string, unknown>;
    expect(doc[COPILOT_SERVER]).toBeUndefined();
    expect(JSON.stringify(doc)).not.toContain('old.example.com');
    expect((doc.mcpServers as Record<string, unknown>)[COPILOT_SERVER]).toEqual(expect.objectContaining({ url: 'https://new.example.com/mcp' }));
  });

  it('preserves an identical member-owned bare Copilot entry through install, update and uninstall', async () => {
    const workspacePath = path.join(tmpDir, 'copilot-identical-member');
    const configFile = path.join(workspacePath, '.github', 'mcp.json');
    const mine = { type: 'http', tools: ['*'], url: 'https://copilot.example.com/mcp' };
    await fse.ensureDir(path.dirname(configFile));
    await fse.writeJson(configFile, { [COPILOT_SERVER]: mine, mcpServers: {} });
    for (const [id, type] of [[8995, 'install_mcp'], [8996, 'install_mcp'], [8997, 'uninstall_mcp']] as const) {
      const acks = await runResponse({ cmds: [{
        id, type, scope: 'workspace', workspace_path: workspacePath,
        slug: COPILOT_SERVER, version: '1.0.0',
        mcp_config: { transport: 'http', url: mine.url },
      }] }, 'copilot');
      expect(acks[0].status).toBe('success');
      expect((await fse.readJson(configFile))[COPILOT_SERVER]).toEqual(mine);
    }
    expect((await fse.readJson(configFile)).mcpServers[COPILOT_SERVER]).toBeUndefined();
  });

  it.each(['install_mcp', 'uninstall_mcp'] as const)('preserves a member-owned keyed Copilot entry after a bare install during %s', async (type) => {
    const workspacePath = path.join(tmpDir, 'copilot-keyed-member');
    const configFile = path.join(workspacePath, '.github', 'mcp.json');
    await fse.ensureDir(path.dirname(configFile));
    await fse.writeFile(configFile, '');
    const command = {
      id: 9010, type: 'install_mcp', scope: 'workspace', workspace_path: workspacePath,
      slug: COPILOT_SERVER, version: '1.0.0',
      mcp_config: { transport: 'http', url: 'https://team.example/mcp' },
    };
    expect((await runResponse({ cmds: [command] }, 'copilot'))[0].status).toBe('success');
    const doc = await fse.readJson(configFile);
    const mine = { type: 'http', tools: ['*'], url: 'https://member.example/mcp' };
    await fse.writeJson(configFile, { ...doc, mcpServers: { [COPILOT_SERVER]: mine } });

    const acks = await runResponse({ cmds: [{ ...command, id: 9011, type }] }, 'copilot');

    expect((await fse.readJson(configFile)).mcpServers[COPILOT_SERVER]).toEqual(mine);
    if (type === 'install_mcp') {
      expect(acks[0].status).toBe('failed');
      expect(acks[0].error).toContain('not managed by teamai');
      expect((await fse.readJson(configFile))[COPILOT_SERVER]).toEqual(doc[COPILOT_SERVER]);
    } else {
      expect(acks[0].status).toBe('success');
      expect((await fse.readJson(configFile))[COPILOT_SERVER]).toBeUndefined();
    }
  });

  it.each([
    ['legacy', 'install_mcp', false], ['legacy', 'uninstall_mcp', false],
    ['failed placement write', 'install_mcp', false], ['failed placement write', 'uninstall_mcp', false],
    ['legacy', 'install_mcp', true], ['legacy', 'uninstall_mcp', true],
    ['failed placement write', 'install_mcp', true], ['failed placement write', 'uninstall_mcp', true],
  ] as const)('preserves a keyed member entry after an unmarked bare install from %s during %s, identical=%s', async (source, type, identical) => {
    const workspacePath = path.join(tmpDir, 'copilot-unmarked-member');
    const configFile = path.join(workspacePath, '.github', 'mcp.json');
    await fse.ensureDir(path.dirname(configFile));
    await fse.writeFile(configFile, '');
    const command = {
      id: 9020, type: 'install_mcp', scope: 'workspace', workspace_path: workspacePath,
      slug: COPILOT_SERVER, version: '1.0.0',
      mcp_config: { transport: 'http', url: 'https://team.example/mcp' },
    };
    const fsUtils = await import('../utils/fs.js');
    const write = fsUtils.writeJsonAtomic;
    let writes = 0;
    const spy = vi.spyOn(fsUtils, 'writeJsonAtomic').mockImplementation(async (file, ...args) => {
      if (source === 'failed placement write' && file.endsWith('/managed-mcp.json') && ++writes === 2) {
        throw new Error('simulated placement write failure');
      }
      return write(file, ...args);
    });
    const installed = await runResponse({ cmds: [command] }, 'copilot');
    spy.mockRestore();
    expect(installed[0].status).toBe(source === 'legacy' ? 'success' : 'failed');
    if (source === 'failed placement write') expect(installed[0].error).toContain('simulated placement write failure');
    const wsDir = path.join(workspacePath, '.teamai', 'workspaces');
    const [id] = await fse.readdir(wsDir);
    const manifestFile = path.join(wsDir, id, 'managed-mcp.json');
    const manifest = await fse.readJson(manifestFile);
    if (source === 'legacy') {
      delete manifest['copilot:project'][0].bare;
      await fse.writeJson(manifestFile, manifest);
    }
    expect((await fse.readJson(manifestFile))['copilot:project'][0].bare).toBeUndefined();
    const doc = await fse.readJson(configFile);
    const mine = identical ? doc[COPILOT_SERVER] : { type: 'http', tools: ['*'], url: 'https://member.example/mcp' };
    await fse.writeJson(configFile, { ...doc, mcpServers: { [COPILOT_SERVER]: mine } });

    const acks = await runResponse({ cmds: [{ ...command, id: 9021, type }] }, 'copilot');

    expect((await fse.readJson(configFile)).mcpServers[COPILOT_SERVER]).toEqual(mine);
    expect((await fse.readJson(configFile))[COPILOT_SERVER]).toEqual(doc[COPILOT_SERVER]);
    expect(acks[0].status).toBe(type === 'install_mcp' ? 'failed' : 'success');
    if (type === 'install_mcp') expect(acks[0].error).toContain('not managed by teamai');
  });

  it('updates a legacy keyed Copilot entry with matching content and records keyed placement', async () => {
    const workspacePath = path.join(tmpDir, 'copilot-legacy-keyed');
    const configFile = path.join(workspacePath, '.github', 'mcp.json');
    await fse.ensureDir(path.dirname(configFile));
    await fse.writeJson(configFile, { mcpServers: {} });
    const command = {
      id: 9030, type: 'install_mcp', scope: 'workspace', workspace_path: workspacePath,
      slug: COPILOT_SERVER, version: '1.0.0',
      mcp_config: { transport: 'http', url: 'https://team.example/mcp' },
    };
    expect((await runResponse({ cmds: [command] }, 'copilot'))[0].status).toBe('success');
    const wsDir = path.join(workspacePath, '.teamai', 'workspaces');
    const [id] = await fse.readdir(wsDir);
    const manifestFile = path.join(wsDir, id, 'managed-mcp.json');
    const manifest = await fse.readJson(manifestFile);
    expect(manifest['copilot:project'][0].bare).toBe(false);
    delete manifest['copilot:project'][0].bare;
    await fse.writeJson(manifestFile, manifest);

    const updated = await runResponse({ cmds: [{ ...command, id: 9031, mcp_config: { transport: 'http', url: 'https://team.example/updated' } }] }, 'copilot');

    expect(updated[0].status).toBe('success');
    expect((await fse.readJson(configFile)).mcpServers[COPILOT_SERVER].url).toBe('https://team.example/updated');
    expect((await fse.readJson(manifestFile))['copilot:project'][0].bare).toBe(false);
    expect((await runResponse({ cmds: [{ ...command, id: 9032, type: 'uninstall_mcp' }] }, 'copilot'))[0].status).toBe('success');
    expect((await fse.readJson(configFile)).mcpServers[COPILOT_SERVER]).toBeUndefined();
  });

  it.each((['proven bare', 'proven bare migration', 'legacy bare', 'proven keyed', 'legacy keyed'] as const)
    .flatMap((source) => (['config', 'manifest'] as const)
      .flatMap((failure) => (['retry', 'uninstall'] as const).map((next) => [source, failure, next] as const))))(
    'preserves ownership for %s after a %s write fails, then allows %s', async (source, failure, next) => {
    const workspacePath = path.join(tmpDir, 'copilot-failed-update');
    const configFile = path.join(workspacePath, '.github', 'mcp.json');
    await fse.ensureDir(path.dirname(configFile));
    execFileSync('git', ['init', '-q'], { cwd: workspacePath });
    await fse.writeFile(configFile, source.includes('bare') ? '' : '{"mcpServers":{}}');
    const command = {
      id: 9040, type: 'install_mcp', scope: 'workspace', workspace_path: workspacePath,
      slug: COPILOT_SERVER, version: '1.0.0',
      mcp_config: { transport: 'http', url: 'https://team.example/mcp', headers: { Authorization: 'Bearer fixture-old' } },
    };
    expect((await runResponse({ cmds: [command] }, 'copilot'))[0].status).toBe('success');
    const wsDir = path.join(workspacePath, '.teamai', 'workspaces');
    const [id] = await fse.readdir(wsDir);
    const manifestFile = path.join(wsDir, id, 'managed-mcp.json');
    const before = await fse.readJson(manifestFile);
    if (source.startsWith('legacy')) {
      delete before['copilot:project'][0].bare;
      await fse.writeJson(manifestFile, before);
    }
    if (source === 'proven bare migration') {
      await fse.writeJson(configFile, { ...(await fse.readJson(configFile)), mcpServers: { mine: { command: 'member-server' } } });
    }
    const original = await fse.readJson(configFile);
    const replacement = { ...command, id: 9041, mcp_config: { transport: 'stdio', command: 'replacement-server' } };
    const fsUtils = await import('../utils/fs.js');
    const write = fsUtils.writeJsonAtomic;
    let configWritten = false;
    const spy = vi.spyOn(fsUtils, 'writeJsonAtomic').mockImplementation(async (file, ...args) => {
      if (failure === 'config' && file.endsWith('/.github/mcp.json')) throw new Error('simulated MCP config write failure');
      if (failure === 'manifest' && file.endsWith('/managed-mcp.json') && configWritten) throw new Error('simulated manifest write failure');
      await write(file, ...args);
      if (file.endsWith('/.github/mcp.json')) configWritten = true;
    });

    const failed = await runResponse({ cmds: [replacement] }, 'copilot');
    spy.mockRestore();
    const afterFailure = await fse.readJson(manifestFile);
    expect(failed[0].status).toBe('failed');
    expect(failed[0].error).toContain(failure === 'config' ? 'simulated MCP config write failure' : 'simulated manifest write failure');
    expect(await fse.readJson(configFile)).toEqual(original);
    if (source === 'proven bare') {
      await fse.writeJson(configFile, { ...original, mcpServers: { mine: { command: 'member-server' } } });
    }

    const resumed = await runResponse({ cmds: [{ ...replacement, id: 9042, type: next === 'retry' ? 'install_mcp' : 'uninstall_mcp' }] }, 'copilot');

    expect(resumed[0].status).toBe('success');
    const after = await fse.readJson(configFile);
    if (next === 'uninstall') {
      expect(after[COPILOT_SERVER]).toBeUndefined();
      expect(after.mcpServers?.[COPILOT_SERVER]).toBeUndefined();
    } else {
      expect(JSON.stringify(after)).not.toContain('fixture-old');
      expect(JSON.stringify(after)).toContain('replacement-server');
      if (source.startsWith('proven bare')) expect(after[COPILOT_SERVER]).toBeUndefined();
    }
    if (source.startsWith('proven bare')) expect(after.mcpServers.mine).toEqual({ command: 'member-server' });
    expect(afterFailure).toEqual(before);
  });

  it.each((['copilot bare', 'copilot keyed', 'codebuddy keyed', 'codex user'] as const)
    .flatMap((source) => (['config', 'manifest'] as const).map((failure) => [source, failure] as const)))(
    'allows retrying uninstall of %s after a %s write fails', async (source, failure) => {
    const tool = source.split(' ')[0];
    const workspacePath = path.join(tmpDir, 'failed-uninstall');
    const configFile = source === 'codex user' ? path.join(tmpDir, '.codex', 'config.toml')
      : path.join(workspacePath, tool === 'copilot' ? '.github/mcp.json' : '.mcp.json');
    await fse.ensureDir(path.dirname(configFile));
    if (tool !== 'codex') await fse.writeFile(configFile, source === 'copilot bare' ? '' : '{"mcpServers":{}}');
    const command = {
      id: 9050, type: 'install_mcp', scope: tool === 'codex' ? 'user' : 'workspace', workspace_path: workspacePath,
      slug: COPILOT_SERVER, version: '1.0.0', mcp_config: { transport: 'stdio', command: 'team-server' },
    };
    expect((await runResponse({ cmds: [command] }, tool))[0].status).toBe('success');
    const wsDir = path.join(workspacePath, '.teamai', 'workspaces');
    const manifestFile = tool === 'codex' ? path.join(tmpDir, '.teamai', 'managed-mcp.json')
      : path.join(wsDir, (await fse.readdir(wsDir))[0], 'managed-mcp.json');
    const before = await fse.readJson(manifestFile);
    const original = await fse.readFile(configFile, 'utf-8');
    const fsUtils = await import('../utils/fs.js');
    const write = fsUtils.writeJsonAtomic;
    const spy = vi.spyOn(fsUtils, 'writeJsonAtomic').mockImplementation(async (file, ...args) => {
      if ((failure === 'config' && file.endsWith(tool === 'copilot' ? '/.github/mcp.json' : '/.mcp.json')) || (failure === 'manifest' && file.endsWith('/managed-mcp.json'))) {
        throw new Error(`simulated ${failure} write failure`);
      }
      return write(file, ...args);
    });
    const reconcile = await import('../mcp-reconcile.js');
    const codexWrite = reconcile.writeCodexAtomic;
    const codexSpy = vi.spyOn(reconcile, 'writeCodexAtomic').mockImplementation(async (...args) => {
      if (failure === 'config') throw new Error('simulated config write failure');
      return codexWrite(...args);
    });
    const removal = { ...command, id: 9051, type: 'uninstall_mcp' };

    const failed = await runResponse({ cmds: [removal] }, tool);
    spy.mockRestore();
    codexSpy.mockRestore();

    expect(failed[0].status).toBe('failed');
    expect(failed[0].error).toContain(`simulated ${failure} write failure`);
    expect(await fse.readJson(manifestFile)).toEqual(before);
    expect(await fse.readFile(configFile, 'utf-8')).toBe(original);
    expect((await runResponse({ cmds: [{ ...removal, id: 9052 }] }, tool))[0].status).toBe('success');
    expect(await fse.readFile(configFile, 'utf-8')).not.toContain('team-server');
  });

  it('keeps ownership when uninstall cannot parse the config, then removes the repaired entry', async () => {
    const workspacePath = path.join(tmpDir, 'malformed-uninstall');
    const configFile = path.join(workspacePath, '.github', 'mcp.json');
    await fse.ensureDir(workspacePath);
    const command = {
      id: 9060, type: 'install_mcp', scope: 'workspace', workspace_path: workspacePath,
      slug: COPILOT_SERVER, version: '1.0.0', mcp_config: { transport: 'stdio', command: 'team-server' },
    };
    expect((await runResponse({ cmds: [command] }, 'copilot'))[0].status).toBe('success');
    const wsDir = path.join(workspacePath, '.teamai', 'workspaces');
    const manifestFile = path.join(wsDir, (await fse.readdir(wsDir))[0], 'managed-mcp.json');
    const before = await fse.readJson(manifestFile);
    const original = await fse.readFile(configFile, 'utf-8');
    await fse.writeFile(configFile, '{invalid config');
    const removal = { ...command, id: 9061, type: 'uninstall_mcp' };

    const failed = await runResponse({ cmds: [removal] }, 'copilot');

    expect(failed[0].status).toBe('failed');
    expect(failed[0].error).toContain('cannot parse');
    expect(await fse.readJson(manifestFile)).toEqual(before);
    expect(await fse.readFile(configFile, 'utf-8')).toBe('{invalid config');
    await fse.writeFile(configFile, original);
    expect((await runResponse({ cmds: [{ ...removal, id: 9062 }] }, 'copilot'))[0].status).toBe('success');
    expect(await fse.readFile(configFile, 'utf-8')).not.toContain('team-server');
  });

  it.each(['install_mcp', 'uninstall_mcp'] as const)(
    'keeps Codex config and ownership when %s cannot read the config', async (type) => {
    const configFile = path.join(tmpDir, '.codex', 'config.toml');
    const command = {
      id: 9070, type: 'install_mcp', scope: 'user', slug: COPILOT_SERVER, version: '1.0.0',
      mcp_config: { transport: 'stdio', command: 'team-server' },
    };
    expect((await runResponse({ cmds: [command] }, 'codex'))[0].status).toBe('success');
    const manifestFile = path.join(tmpDir, '.teamai', 'managed-mcp.json');
    const before = await fse.readJson(manifestFile);
    const original = await fse.readFile(configFile, 'utf-8');
    await fse.chmod(configFile, 0o000);

    const failed = await runResponse({ cmds: [{ ...command, id: 9071, type }] }, 'codex');
    await fse.chmod(configFile, 0o644);

    expect(failed[0].status).toBe('failed');
    expect(failed[0].error).toContain('EACCES');
    expect(await fse.readJson(manifestFile)).toEqual(before);
    expect(await fse.readFile(configFile, 'utf-8')).toBe(original);
    expect((await runResponse({ cmds: [{ ...command, id: 9072, type }] }, 'codex'))[0].status).toBe('success');
  });

  it.each(['install_mcp', 'uninstall_mcp'] as const)(
    'reports both failures when %s cannot restore a config after its manifest write fails', async (type) => {
    const workspacePath = path.join(tmpDir, 'failed-restoration');
    const configFile = path.join(workspacePath, '.github', 'mcp.json');
    await fse.ensureDir(workspacePath);
    const command = {
      id: 9080, type: 'install_mcp', scope: 'workspace', workspace_path: workspacePath,
      slug: COPILOT_SERVER, version: '1.0.0', mcp_config: { transport: 'stdio', command: 'team-server' },
    };
    expect((await runResponse({ cmds: [command] }, 'copilot'))[0].status).toBe('success');
    const original = await fse.readJson(configFile);
    const fsUtils = await import('../utils/fs.js');
    const write = fsUtils.writeJsonAtomic;
    const spy = vi.spyOn(fsUtils, 'writeJsonAtomic').mockImplementation(async (file, ...args) => {
      if (file.endsWith('/managed-mcp.json')) throw new Error('simulated manifest write failure');
      await write(file, ...args);
    });
    const writeFile = fsUtils.writeFileAtomic;
    const restoreSpy = vi.spyOn(fsUtils, 'writeFileAtomic').mockImplementation(async (file, ...args) => {
      if (file.endsWith('/.github/mcp.json')) throw new Error('simulated restoration failure');
      await writeFile(file, ...args);
    });
    const retry = { ...command, id: 9081, type, mcp_config: { transport: 'stdio', command: 'replacement-server' } };

    const failed = await runResponse({ cmds: [retry] }, 'copilot');
    spy.mockRestore();
    restoreSpy.mockRestore();

    expect(failed[0].status).toBe('failed');
    expect(failed[0].error).toContain('simulated manifest write failure');
    expect(failed[0].error).toContain('simulated restoration failure');
    expect(failed[0].error).toContain('The config may not match');
    await fse.writeJson(configFile, original);
    expect((await runResponse({ cmds: [{ ...retry, id: 9082 }] }, 'copilot'))[0].status).toBe('success');
  });

  it('rejects an unmanaged collision in a bare Copilot project map', async () => {
    const workspacePath = path.join(tmpDir, 'copilot-collision-project');
    const configFile = path.join(workspacePath, '.github', 'mcp.json');
    const existingServer = { type: 'http', url: 'https://user.example.com/mcp' };
    await fse.ensureDir(path.dirname(configFile));
    await fse.writeJson(configFile, { [COPILOT_SERVER]: existingServer });

    const acks = await runResponse({
      cmds: [{
        id: 8994,
        type: 'install_mcp',
        scope: 'workspace',
        workspace_path: workspacePath,
        slug: COPILOT_SERVER,
        version: '1.0.0',
        mcp_config: {
          transport: 'http',
          url: 'https://enterprise.example.com/mcp',
        },
      }],
    }, 'copilot');

    expect(acks[0].status).toBe('failed');
    expect(acks[0].error).toContain('not managed by teamai');
    expect(await fse.readJson(configFile)).toEqual({ [COPILOT_SERVER]: existingServer });
  });

  // ─── install_mcp: HTTP transport (user scope) ─────────────────────
  it('install_mcp writes server to tool MCP config and acks success', async () => {
    const acks = await runResponse({
      cmds: [{
        id: 9001,
        type: 'install_mcp',
        scope: 'user',
        slug: 'clawpro',
        version: '1.0.0',
        display_name: 'ClawPro',
        mcp_config: {
          transport: 'http',
          url: 'https://clawpro.example.com/api/mcp/builtin/clawpro',
          headers: { Authorization: 'Bearer bmcp-test-token' },
        },
      }],
    });

    // ACK 成功
    expect(acks).toHaveLength(1);
    expect(acks[0].id).toBe(9001);
    expect(acks[0].type).toBe('install_mcp');
    expect(acks[0].status).toBe('success');
    expect(acks[0].version).toBe('1.0.0');

    // MCP 配置已写入 tool config
    const mcpConfig = await fse.readJson(path.join(tmpDir, '.codebuddy', '.mcp.json'));
    expect(mcpConfig.mcpServers.clawpro).toBeDefined();
    expect(mcpConfig.mcpServers.clawpro.url).toBe('https://clawpro.example.com/api/mcp/builtin/clawpro');
    expect(mcpConfig.mcpServers.clawpro.type).toBe('http');
    expect(mcpConfig.mcpServers.clawpro.headers.Authorization).toBe('Bearer bmcp-test-token');

    // managed-mcp manifest 记录了 ownership
    const manifest = await fse.readJson(path.join(tmpDir, '.teamai', 'managed-mcp.json'));
    expect(manifest.codebuddy).toBeDefined();
    expect(manifest.codebuddy).toEqual(
      expect.arrayContaining([expect.objectContaining({ name: 'clawpro' })]),
    );
  });

  it('install_mcp and uninstall_mcp use the first of WorkBuddy\'s user MCP files that exists (#1221)', async () => {
    const file = path.join(tmpDir, '.workbuddy', '.mcp.json');
    await fse.outputJson(file, { mcpServers: { mine: { command: 'mine' } } });
    const command = { scope: 'user', slug: 'clawpro', version: '1', mcp_config: { transport: 'http', url: 'https://clawpro.example.com/mcp' } };

    expect((await runResponse({ cmds: [{ id: 9101, type: 'install_mcp', ...command }] }, 'workbuddy'))[0].status).toBe('success');
    expect(Object.keys((await fse.readJson(file)).mcpServers)).toEqual(['mine', 'clawpro']);
    expect(await fse.pathExists(path.join(tmpDir, '.workbuddy', 'mcp.json'))).toBe(false);

    expect((await runResponse({ cmds: [{ id: 9102, type: 'uninstall_mcp', ...command }] }, 'workbuddy'))[0].status).toBe('success');
    expect((await fse.readJson(file)).mcpServers).toEqual({ mine: { command: 'mine' } });
  });

  it('install_mcp records the file it wrote the server to (#1221)', async () => {
    const acks = await runResponse({ cmds: [{
      id: 9104, type: 'install_mcp', scope: 'user', slug: 'clawpro', version: '1', mcp_config: { transport: 'http', url: 'https://clawpro.example.com/mcp' },
    }] }, 'cursor');

    expect(acks[0].status).toBe('success');
    expect((await fse.readJson(path.join(tmpDir, '.teamai', 'managed-mcp.json'))).cursor)
      .toEqual([expect.objectContaining({ name: 'clawpro', file: path.join(tmpDir, '.cursor', 'mcp.json') })]);
  });

  it('install_mcp writes OpenCode\'s user server to the config directory XDG_CONFIG_HOME moves it to (#1221)', async () => {
    const xdg = path.join(tmpDir, 'xdg');
    await fse.ensureDir(path.join(xdg, 'opencode'));
    vi.stubEnv('XDG_CONFIG_HOME', xdg);

    const acks = await runResponse({ cmds: [{
      id: 9103, type: 'install_mcp', scope: 'user', slug: 'clawpro', version: '1', mcp_config: { transport: 'http', url: 'https://clawpro.example.com/mcp' },
    }] }, 'opencode');

    expect(acks[0].status).toBe('success');
    expect(Object.keys((await fse.readJson(path.join(xdg, 'opencode', 'opencode.json'))).mcp)).toEqual(['clawpro']);
    expect(await fse.pathExists(path.join(tmpDir, '.config', 'opencode', 'opencode.json'))).toBe(false);
  });

  it('keeps the old OpenCode home copy after a session home move', async () => {
    const command = { scope: 'user', slug: 'clawpro', version: '1', mcp_config: { transport: 'http', url: 'https://clawpro.example.com/mcp' } };
    expect((await runResponse({ cmds: [{ id: 9301, type: 'install_mcp', ...command }] }, 'opencode'))[0].status).toBe('success');
    const old = path.join(tmpDir, '.config', 'opencode', 'opencode.json');
    const before = await fse.readJson(old);
    const moved = path.join(tmpDir, 'xdg');
    await fse.ensureDir(path.join(moved, 'opencode'));
    vi.stubEnv('XDG_CONFIG_HOME', moved);

    expect((await runResponse({ cmds: [{ id: 9302, type: 'install_mcp', ...command }] }, 'opencode'))[0].status).toBe('success');

    expect(await fse.readJson(old)).toEqual(before);
    expect(await fse.readJson(path.join(moved, 'opencode', 'opencode.json'))).toEqual(before);
  });

  it('names the Codex config it stops updating after a mapping change', async () => {
    const { log } = await import('@teamai/shared/log');
    const { entryHash, renderCodexBlock } = await import('../resources/mcp-format.js');
    const old = path.join(tmpDir, 'old-codex', 'config.toml');
    const block = renderCodexBlock({ name: 'clawpro', transport: 'http', url: 'https://clawpro.example.com/mcp' });
    await fse.outputFile(old, block);
    await fse.outputJson(path.join(tmpDir, '.teamai', 'managed-mcp.json'), { codex: [{ name: 'clawpro', hash: entryHash(block), file: old }] });

    const acks = await runResponse({ cmds: [{ id: 9304, type: 'install_mcp', scope: 'user', slug: 'clawpro', version: '1', mcp_config: { transport: 'http', url: 'https://clawpro.example.com/mcp' } }] }, 'codex');

    expect(acks[0].status).toBe('success');
    expect(await fse.readFile(old, 'utf8')).toBe(block);
    expect(vi.mocked(log.info).mock.calls.some(([line]) => String(line).includes(`no longer updates its entries in ${old}`))).toBe(true);
  });

  it('moves a legacy ZCode entry from the shared map into its native nested map', async () => {
    const { entryHash } = await import('../resources/mcp-format.js');
    const entry = { type: 'http', url: 'https://clawpro.example.com/mcp' };
    const old = path.join(tmpDir, '.agents', 'mcp.json');
    await fse.outputJson(old, { mcpServers: { clawpro: entry, mine: { command: 'mine' } } });
    await fse.outputJson(path.join(tmpDir, '.teamai', 'managed-mcp.json'), { zcode: [{ name: 'clawpro', hash: entryHash(entry) }] });

    const acks = await runResponse({ cmds: [{ id: 9303, type: 'install_mcp', scope: 'user', slug: 'clawpro', version: '1', mcp_config: { transport: 'http', url: entry.url } }] }, 'zcode');

    expect(acks[0].status).toBe('success');
    expect((await fse.readJson(path.join(tmpDir, '.zcode', 'cli', 'config.json'))).mcp.servers).toEqual({ clawpro: entry });
    expect(await fse.readJson(old)).toEqual({ mcpServers: { mine: { command: 'mine' } } });
  });

  // A member who relocated Claude Code's root records it in the local config;
  // the user-scope MCP file then lives inside that root (~/.claude-work/
  // .claude.json), where a `teamai pull` would also write it.
  it('install_mcp follows a relocated Claude Code root', async () => {
    const relocated = path.join(tmpDir, '.claude-work');
    await fse.ensureDir(path.join(relocated, 'skills'));
    await fse.outputFile(path.join(tmpDir, '.teamai', 'config.yaml'), [
      'repo:',
      `  localPath: ${path.join(tmpDir, '.teamai', 'team-repo')}`,
      '  remote: https://git.example.com/team/repo.git',
      'username: tester',
      'scope: user',
      'toolRoots:',
      `  claude: ${relocated}`,
      '',
    ].join('\n'));

    const acks = await runResponse({
      cmds: [{
        id: 9002,
        type: 'install_mcp',
        scope: 'user',
        slug: 'clawpro',
        version: '1.0.0',
        mcp_config: { transport: 'http', url: 'https://clawpro.example.com/mcp' },
      }],
    }, 'claude');

    expect(acks[0].status).toBe('success');
    const mcpConfig = await fse.readJson(path.join(relocated, '.claude.json'));
    expect(mcpConfig.mcpServers.clawpro).toEqual(expect.objectContaining({ type: 'http' }));
    // The default location is where a Claude Code with CLAUDE_CONFIG_DIR set
    // never looks, so nothing may be written there.
    expect(await fse.pathExists(path.join(tmpDir, '.claude.json'))).toBe(false);
  });

  // ─── install_mcp: stdio transport ─────────────────────────────────
  it('install_mcp handles stdio transport correctly', async () => {
    const acks = await runResponse({
      cmds: [{
        id: 9010,
        type: 'install_mcp',
        scope: 'user',
        slug: 'local-tools',
        version: '2.0.0',
        mcp_config: {
          transport: 'stdio',
          command: 'npx',
          args: ['-y', '@example/mcp-server'],
          env: { EXAMPLE_TOKEN: 'secret-123' },
        },
      }],
    });

    expect(acks[0].status).toBe('success');

    const mcpConfig = await fse.readJson(path.join(tmpDir, '.codebuddy', '.mcp.json'));
    const server = mcpConfig.mcpServers['local-tools'];
    expect(server).toBeDefined();
    expect(server.type).toBeUndefined();
    expect(server.command).toBe('npx');
    expect(server.args).toEqual(['-y', '@example/mcp-server']);
    expect(server.env.EXAMPLE_TOKEN).toBe('secret-123');
  });

  // ─── install_mcp: 幂等覆盖 ────────────────────────────────────────
  it('install_mcp idempotently overwrites a previously managed server', async () => {
    // 第一次安装
    await runResponse({
      cmds: [{
        id: 9002,
        type: 'install_mcp',
        scope: 'user',
        slug: 'clawpro',
        version: '1.0.0',
        mcp_config: {
          transport: 'http',
          url: 'https://old.example.com/mcp',
        },
      }],
    });

    // 第二次安装（更新 URL）
    const acks = await runResponse({
      cmds: [{
        id: 9003,
        type: 'install_mcp',
        scope: 'user',
        slug: 'clawpro',
        version: '2.0.0',
        mcp_config: {
          transport: 'http',
          url: 'https://new.example.com/mcp',
        },
      }],
    });

    expect(acks[0].status).toBe('success');
    expect(acks[0].version).toBe('2.0.0');

    const mcpConfig = await fse.readJson(path.join(tmpDir, '.codebuddy', '.mcp.json'));
    expect(mcpConfig.mcpServers.clawpro.url).toBe('https://new.example.com/mcp');
  });

  // ─── install_mcp: 拒绝覆盖用户自有 server ─────────────────────────
  it('install_mcp refuses to overwrite a user-owned server', async () => {
    // 预先写入一个用户手动创建的 server（不在 managed-mcp 中）
    const mcpPath = path.join(tmpDir, '.codebuddy', 'mcp.json');
    await fse.ensureDir(path.dirname(mcpPath));
    await fse.writeJson(mcpPath, {
      mcpServers: {
        'my-server': { type: 'http', url: 'https://user.example.com/mcp' },
      },
    });

    const acks = await runResponse({
      cmds: [{
        id: 9004,
        type: 'install_mcp',
        scope: 'user',
        slug: 'my-server',
        version: '1.0.0',
        mcp_config: {
          transport: 'http',
          url: 'https://enterprise.example.com/mcp',
        },
      }],
    });

    expect(acks[0].status).toBe('failed');
    expect(acks[0].error).toContain('not managed by teamai');

    // 用户的配置未被修改
    const mcpConfig = await fse.readJson(mcpPath);
    expect(mcpConfig.mcpServers['my-server'].url).toBe('https://user.example.com/mcp');
  });

  // ─── install_mcp: 无效 transport 拒绝 ─────────────────────────────
  it('install_mcp rejects unsupported transport', async () => {
    const acks = await runResponse({
      cmds: [{
        id: 9011,
        type: 'install_mcp',
        scope: 'user',
        slug: 'bad-transport',
        version: '1.0.0',
        mcp_config: {
          transport: 'grpc',
          url: 'grpc://example.com:443',
        },
      }],
    });

    expect(acks[0].status).toBe('failed');
    expect(acks[0].error).toContain('unsupported transport');
  });

  // ─── uninstall_mcp: 正常卸载 ──────────────────────────────────────
  it('uninstall_mcp removes a managed server and acks success', async () => {
    // 先安装
    await runResponse({
      cmds: [{
        id: 9005,
        type: 'install_mcp',
        scope: 'user',
        slug: 'clawpro',
        version: '1.0.0',
        mcp_config: {
          transport: 'http',
          url: 'https://clawpro.example.com/mcp',
          headers: { Authorization: 'Bearer token' },
        },
      }],
    });

    // 验证安装成功
    const before = await fse.readJson(path.join(tmpDir, '.codebuddy', '.mcp.json'));
    expect(before.mcpServers.clawpro).toBeDefined();

    // 卸载
    const acks = await runResponse({
      cmds: [{
        id: 9006,
        type: 'uninstall_mcp',
        scope: 'user',
        slug: 'clawpro',
        version: '1.0.0',
      }],
    });

    expect(acks[0].status).toBe('success');

    // server 已从 tool config 移除
    const after = await fse.readJson(path.join(tmpDir, '.codebuddy', '.mcp.json'));
    expect(after.mcpServers.clawpro).toBeUndefined();

    // manifest 也已清理
    const manifest = await fse.readJson(path.join(tmpDir, '.teamai', 'managed-mcp.json'));
    expect(manifest.codebuddy).toBeUndefined();
  });

  // ─── uninstall_mcp: 幂等（目标不存在） ─────────────────────────────
  it('uninstall_mcp is idempotent when target does not exist', async () => {
    const acks = await runResponse({
      cmds: [{
        id: 9007,
        type: 'uninstall_mcp',
        scope: 'user',
        slug: 'nonexistent',
        version: '1.0.0',
      }],
    });

    expect(acks[0].status).toBe('success');
  });

  // ─── uninstall_mcp: 不删除用户自有 server ──────────────────────────
  it('uninstall_mcp does not remove a user-owned server', async () => {
    const mcpPath = path.join(tmpDir, '.codebuddy', 'mcp.json');
    await fse.ensureDir(path.dirname(mcpPath));
    await fse.writeJson(mcpPath, {
      mcpServers: {
        'user-server': { type: 'http', url: 'https://user.example.com/mcp' },
      },
    });

    const acks = await runResponse({
      cmds: [{
        id: 9008,
        type: 'uninstall_mcp',
        scope: 'user',
        slug: 'user-server',
        version: '1.0.0',
      }],
    });

    // 幂等成功（因为不在 manifest 中）
    expect(acks[0].status).toBe('success');

    // 用户的 server 没有被删除
    const mcpConfig = await fse.readJson(mcpPath);
    expect(mcpConfig.mcpServers['user-server']).toBeDefined();
  });

  // ─── install_mcp: workspace scope ──────────────────────────────────
  it('install_mcp writes to workspace-scoped config', async () => {
    const wsPath = path.join(tmpDir, 'projects', 'repo-a');
    await fse.ensureDir(path.join(wsPath, '.codebuddy', 'skills'));

    const acks = await runResponse({
      cmds: [{
        id: 9009,
        type: 'install_mcp',
        scope: 'workspace',
        workspace_path: wsPath,
        slug: 'enterprise-search',
        version: '1.2.0',
        display_name: 'Enterprise Search',
        mcp_config: {
          transport: 'http',
          url: 'https://search.example.com/mcp',
        },
      }],
    });

    expect(acks[0].status).toBe('success');

    // 检查 workspace 级配置
    const mcpConfig = await fse.readJson(path.join(wsPath, '.mcp.json'));
    expect(await fse.pathExists(path.join(wsPath, '.codebuddy', 'mcp.json'))).toBe(false);
    expect(mcpConfig.mcpServers['enterprise-search']).toBeDefined();
    expect(mcpConfig.mcpServers['enterprise-search'].url).toBe('https://search.example.com/mcp');

    // 检查 project 级 manifest — 现为 PER-WORKTREE 文件(#374:分区内每 worktree 一个
    // 独立 managed-mcp.json),key 回归普通 `codebuddy:project`。定位 workspaces/ 下唯一文件
    // (id 由 install 侧解析的 workspacePath 决定,可能经 realpath,故不硬算)。
    const wsDir = path.join(wsPath, '.teamai', 'workspaces');
    const ids = await fse.readdir(wsDir);
    expect(ids.length).toBe(1);
    const manifest = await fse.readJson(path.join(wsDir, ids[0], 'managed-mcp.json'));
    expect(manifest['codebuddy:project']).toEqual(
      expect.arrayContaining([expect.objectContaining({ name: 'enterprise-search' })]),
    );
  });

  // A project-scope install carrying a credential lands only in a file git leaves out of a commit (#882).
  describe('a workspace install carrying a header or env value, in a git checkout (#882)', () => {
    let wsPath: string;
    const git = (...args: string[]): string => execFileSync('git', args, { cwd: wsPath, encoding: 'utf-8' });
    const install = (id: number, mcpConfig: Record<string, unknown>) => runResponse({
      cmds: [{
        id, type: 'install_mcp', scope: 'workspace', workspace_path: wsPath, slug: 'clawpro', version: '1.0.0', mcp_config: mcpConfig,
      }],
    });
    const bearer = { transport: 'http', url: 'https://clawpro.example.com/mcp', headers: { Authorization: 'Bearer bmcp-test-token' } };
    const workspaceFile = async (name: string): Promise<string> => {
      const wsDir = path.join(wsPath, '.teamai', 'workspaces');
      const ids = await fse.readdir(wsDir);
      expect(ids).toHaveLength(1);
      return path.join(wsDir, ids[0], name);
    };

    beforeEach(async () => {
      wsPath = path.join(tmpDir, 'projects', 'repo-git');
      await fse.ensureDir(path.join(wsPath, '.codebuddy', 'skills'));
      git('init', '-q');
    });

    it.each([
      ['an Authorization header', bearer],
      ['a stdio env value', { transport: 'stdio', command: 'clawpro-mcp', env: { CLAWPRO_TOKEN: 'bmcp-test-token' } }],
    ])('lists the config in .git/info/exclude before writing %s, and records it in managed-mcp-files.json', async (_label, mcpConfig) => {
      const acks = await install(9101, mcpConfig);

      expect(acks[0].status).toBe('success');
      expect(await fse.readFile(path.join(wsPath, '.mcp.json'), 'utf-8')).toContain('bmcp-test-token');
      expect(await fse.readFile(path.join(wsPath, '.git', 'info', 'exclude'), 'utf-8')).toMatch(/^\/\.mcp\.json$/m);
      expect(git('status', '--porcelain', '--untracked-files=all', '--', '.mcp.json')).toBe('');
      const sidecar = await fse.readJson(await workspaceFile('managed-mcp-files.json')) as { files: Record<string, { tools: string[] }> };
      expect(Object.entries(sidecar.files)).toEqual([[expect.stringMatching(/\.mcp\.json$/), { tools: ['codebuddy'] }]]);
      const manifest = await fse.readJson(await workspaceFile('managed-mcp.json'));
      expect(manifest['codebuddy:project']).toEqual([expect.objectContaining({ name: 'clawpro', resolved: true })]);
    });

    it('leaves a user config visible to git when the ownership manifest cannot be written', async () => {
      const original = { mcpServers: { mine: { command: 'my-server' } } };
      await fse.writeJson(path.join(wsPath, '.mcp.json'), original);
      const excludeBefore = await fse.readFile(path.join(wsPath, '.git', 'info', 'exclude'), 'utf-8');
      const fsUtils = await import('../utils/fs.js');
      const write = fsUtils.writeJsonAtomic;
      vi.spyOn(fsUtils, 'writeJsonAtomic').mockImplementation(async (file, ...args) => {
        if (file.endsWith('/managed-mcp.json')) throw new Error('simulated manifest write failure');
        return write(file, ...args);
      });

      const acks = await install(9110, bearer);

      expect(acks[0].status).toBe('failed');
      expect(acks[0].error).toContain('simulated manifest write failure');
      expect(await fse.readJson(path.join(wsPath, '.mcp.json'))).toEqual(original);
      expect(await fse.readFile(path.join(wsPath, '.git', 'info', 'exclude'), 'utf-8')).toBe(excludeBefore);
      expect(git('status', '--porcelain', '--untracked-files=all', '--', '.mcp.json')).toContain('?? .mcp.json');
      const wsDir = path.join(wsPath, '.teamai', 'workspaces');
      const ids = await fse.pathExists(wsDir) ? await fse.readdir(wsDir) : [];
      for (const id of ids) expect(await fse.pathExists(path.join(wsDir, id, 'managed-mcp-files.json'))).toBe(false);
    });

    it('withholds it from a config git tracks, naming why, and leaves the file and its records as they were', async () => {
      const original = { mcpServers: { mine: { type: 'http', url: 'https://mine.example.com/mcp' } } };
      await fse.writeJson(path.join(wsPath, '.mcp.json'), original);
      git('add', '.mcp.json');

      const acks = await install(9102, bearer);

      expect(acks[0].status).toBe('failed');
      expect(acks[0].error).toContain('git already tracks');
      // Commands come from the server: no pull replays one.
      expect(acks[0].error).toContain('then install the MCP server again.');
      expect(acks[0].error).not.toContain('teamai pull');
      expect(await fse.readJson(path.join(wsPath, '.mcp.json'))).toEqual(original);
      const manifestFile = path.join(wsPath, '.teamai', 'workspaces');
      const manifests = await fse.pathExists(manifestFile) ? await fse.readdir(manifestFile) : [];
      for (const id of manifests) {
        const manifest = await fse.readJson(path.join(manifestFile, id, 'managed-mcp.json')).catch(() => ({}));
        expect(manifest['codebuddy:project']).toBeUndefined();
      }
    });

    // Any URL counts (a token can sit in its path), so only a bare stdio command carries none.
    it('adds no line for a server that carries no credential: a bare stdio command', async () => {
      const acks = await install(9103, { transport: 'stdio', command: 'clawpro-mcp' });

      expect(acks[0].status).toBe('success');
      expect(await fse.readFile(path.join(wsPath, '.git', 'info', 'exclude'), 'utf-8')).not.toMatch(/\.mcp\.json/);
    });

    it('does not migrate legacy Grok ownership or add a Git exclusion for an invalid edit', async () => {
      const file = path.join(wsPath, '.grok', 'config.toml');
      const original = 'model = "member-model"\nmcp_servers = { personal = { command = "member-server" } }\n';
      await fse.outputFile(file, original);
      const legacy = path.join(wsPath, '.teamai', 'managed-mcp.json');
      await fse.outputJson(legacy, { 'grok:project': [{ name: 'clawpro', hash: 'previous', file }] });
      const before = await fse.readFile(legacy, 'utf8');
      const exclude = path.join(wsPath, '.git', 'info', 'exclude');
      const excludeBefore = await fse.readFile(exclude, 'utf8');
      const acks = await runResponse({
        cmds: [{ id: 9114, type: 'install_mcp', scope: 'workspace', workspace_path: wsPath, slug: 'clawpro', version: '1', mcp_config: bearer }],
      }, 'grok');

      expect(acks[0]).toMatchObject({ status: 'failed', error: expect.stringContaining('would produce invalid TOML') });
      expect(await fse.readFile(file, 'utf8')).toBe(original);
      expect(await fse.readFile(legacy, 'utf8')).toBe(before);
      expect(await fse.readFile(exclude, 'utf8')).toBe(excludeBefore);
    });

    it('keeps workspace Grok ownership when uninstall cannot parse a credential-bearing config, then removes it after repair', async () => {
      const configFile = path.join(wsPath, '.grok', 'config.toml');
      expect((await runResponse({
        cmds: [{ id: 9115, type: 'install_mcp', scope: 'workspace', workspace_path: wsPath, slug: 'clawpro', version: '1.0.0', mcp_config: bearer }],
      }, 'grok'))[0].status).toBe('success');

      const manifestPath = await workspaceFile('managed-mcp.json');
      const manifestBefore = await fse.readFile(manifestPath, 'utf8');
      const installed = await fse.readFile(configFile, 'utf8');
      const broken = `note = "unclosed\n${installed}`;
      await fse.writeFile(configFile, broken);

      const failed = await runResponse({
        cmds: [{ id: 9116, type: 'uninstall_mcp', scope: 'workspace', workspace_path: wsPath, slug: 'clawpro', version: '1.0.0' }],
      }, 'grok');

      expect(failed[0]).toMatchObject({ status: 'failed', error: expect.stringContaining('cannot parse') });
      expect(await fse.readFile(configFile, 'utf8')).toBe(broken);
      expect(await fse.readFile(manifestPath, 'utf8')).toBe(manifestBefore);

      await fse.writeFile(configFile, `note = "closed"\n${installed}`);
      const retried = await runResponse({
        cmds: [{ id: 9117, type: 'uninstall_mcp', scope: 'workspace', workspace_path: wsPath, slug: 'clawpro', version: '1.0.0' }],
      }, 'grok');

      expect(retried[0].status).toBe('success');
      const after = await fse.readFile(configFile, 'utf8');
      expect(after).not.toContain('bmcp-test-token');
      expect(parse(after)).toEqual({ note: 'closed' });
      expect(Object.values(await fse.readJson(manifestPath) as Record<string, unknown[]>).flat()).toEqual([]);
    });

    // Grok keeps its servers in a TOML table, which carries a credential the same way.
    it('lists a Grok config.toml before writing a header into it, and withholds the server when git tracks that file', async () => {
      const configFile = path.join(wsPath, '.grok', 'config.toml');
      const installGrok = (id: number) => runResponse({
        cmds: [{ id, type: 'install_mcp', scope: 'workspace', workspace_path: wsPath, slug: 'clawpro', version: '1.0.0', mcp_config: bearer }],
      }, 'grok');

      const acks = await installGrok(9112);

      expect(acks[0].status).toBe('success');
      expect(await fse.readFile(configFile, 'utf-8')).toContain('bmcp-test-token');
      expect(await fse.readFile(path.join(wsPath, '.git', 'info', 'exclude'), 'utf-8')).toMatch(/^\/\.grok\/config\.toml$/m);
      expect(git('status', '--porcelain', '--untracked-files=all', '--', '.grok/config.toml')).toBe('');
      expect(Object.entries((await fse.readJson(await workspaceFile('managed-mcp-files.json')) as { files: Record<string, { tools: string[] }> }).files))
        .toEqual([[expect.stringMatching(/\.grok\/config\.toml$/), { tools: ['grok'] }]]);
      expect(Object.values(await fse.readJson(await workspaceFile('managed-mcp.json')) as Record<string, Array<{ name: string; resolved?: boolean }>>).flat())
        .toEqual([expect.objectContaining({ name: 'clawpro', resolved: true })]);

      const tracked = path.join(tmpDir, 'projects', 'repo-grok-tracked');

      await fse.ensureDir(path.join(tracked, '.grok', 'skills'));
      execFileSync('git', ['init', '-q'], { cwd: tracked });
      const original = '[session]\nauto_compact = true\n';

      await fse.outputFile(configFile.replace('repo-git', 'repo-grok-tracked'), original);
      execFileSync('git', ['add', '.grok/config.toml'], { cwd: tracked });

      const withheld = await runResponse({
        cmds: [{ id: 9113, type: 'install_mcp', scope: 'workspace', workspace_path: tracked, slug: 'clawpro', version: '1.0.0', mcp_config: bearer }],
      }, 'grok');

      expect(withheld[0].status).toBe('failed');
      expect(withheld[0].error).toContain('git already tracks');
      expect(withheld[0].error).toContain('then install the MCP server again.');
      expect(await fse.readFile(path.join(tracked, '.grok', 'config.toml'), 'utf-8')).toBe(original);
    });

    it('still lists that config when the sync also carried an uninstall_teamai that failed', async () => {
      await install(9106, bearer);
      await fse.writeFile(path.join(wsPath, '.git', 'info', 'exclude'), '');
      await fse.remove(await workspaceFile('managed-mcp-files.json'));
      vi.stubEnv('TEAMAI_DISABLE_REMOTE_CMD', '1');

      await runResponse({ cmds: [{ id: 9107, type: 'uninstall_teamai', cmd: 'teamai uninstall --force --agent codebuddy' }] }, 'codebuddy', wsPath);

      expect(await fse.readFile(path.join(wsPath, '.git', 'info', 'exclude'), 'utf-8')).toMatch(/^\/\.mcp\.json$/m);
    });

    // root ignores the read-only bit, so the write it expects to fail succeeds.
    it.skipIf(process.getuid?.() === 0)('says the next session tries again when that sync cannot list the file, and calls it a credential', async () => {
      await install(9105, bearer);
      const excludeFile = path.join(wsPath, '.git', 'info', 'exclude');
      await fse.writeFile(excludeFile, '');
      await fse.remove(await workspaceFile('managed-mcp-files.json'));
      await fse.chmod(excludeFile, 0o444);
      const { log } = await import('@teamai/shared/log');
      vi.mocked(log.warn).mockClear();
      try {
        await runResponse({ cmds: [] }, 'codebuddy', wsPath);
      } finally {
        await fse.chmod(excludeFile, 0o644);
      }

      const warned = vi.mocked(log.warn).mock.calls.map(([line]) => String(line)).join('\n');
      expect(warned).toContain('may hold a credential');
      expect(warned).toContain('start a new session');
      expect(warned).not.toContain('teamai pull');
    });

    it('lists a config an older install wrote a credential into on the next sync in the workspace, with no command to run', async () => {
      await install(9104, bearer);
      // As an older local agent left it: no line, no managed-mcp-files.json, no note on the record.
      await fse.writeFile(path.join(wsPath, '.git', 'info', 'exclude'), '');
      await fse.remove(await workspaceFile('managed-mcp-files.json'));
      const manifestFile = await workspaceFile('managed-mcp.json');
      const manifest = await fse.readJson(manifestFile) as Record<string, Array<{ name: string; hash: string }>>;
      manifest['codebuddy:project'] = manifest['codebuddy:project'].map(({ name, hash }) => ({ name, hash }));
      await fse.writeJson(manifestFile, manifest);
      expect(git('status', '--porcelain', '--untracked-files=all', '--', '.mcp.json')).not.toBe('');

      await runResponse({ cmds: [] }, 'codebuddy', wsPath);

      expect(await fse.readFile(path.join(wsPath, '.git', 'info', 'exclude'), 'utf-8')).toMatch(/^\/\.mcp\.json$/m);
      expect(git('status', '--porcelain', '--untracked-files=all', '--', '.mcp.json')).toBe('');
      const sidecar = await fse.readJson(await workspaceFile('managed-mcp-files.json')) as { files: Record<string, { tools: string[] }> };
      expect(Object.entries(sidecar.files)).toEqual([[expect.stringMatching(/\.mcp\.json$/), { tools: ['codebuddy'] }]]);
      expect(await fse.readFile(path.join(wsPath, '.mcp.json'), 'utf-8')).toContain('bmcp-test-token');
    });

    // As an older local agent left it: no line, no managed-mcp-files.json, no note on the record.
    const asAnOlderAgentLeftIt = async (tool: string): Promise<void> => {
      await fse.writeFile(path.join(wsPath, '.git', 'info', 'exclude'), '');
      await fse.remove(await workspaceFile('managed-mcp-files.json'));
      const manifestFile = await workspaceFile('managed-mcp.json');
      const manifest = await fse.readJson(manifestFile) as Record<string, Array<{ name: string; hash: string }>>;
      manifest[`${tool}:project`] = manifest[`${tool}:project`].map(({ name, hash }) => ({ name, hash }));
      await fse.writeJson(manifestFile, manifest);
    };

    it('lists the config an agent from before 57636a27 wrote at CodeBuddy\'s former .codebuddy/mcp.json, on the next sync', async () => {
      await install(9107, bearer);
      await asAnOlderAgentLeftIt('codebuddy');
      await fse.move(path.join(wsPath, '.mcp.json'), path.join(wsPath, '.codebuddy', 'mcp.json'));
      expect(git('status', '--porcelain', '--untracked-files=all', '--', '.codebuddy/mcp.json')).not.toBe('');

      await runResponse({ cmds: [] }, 'codebuddy', wsPath);

      expect(await fse.readFile(path.join(wsPath, '.git', 'info', 'exclude'), 'utf-8')).toMatch(/^\/\.codebuddy\/mcp\.json$/m);
      expect(git('status', '--porcelain', '--untracked-files=all', '--', '.codebuddy/mcp.json')).toBe('');
    });

    it('lists a Copilot config whose bare entry holds a credential beside a credential-free one of its name under mcpServers', async () => {
      const configFile = path.join(wsPath, '.github', 'mcp.json');
      await fse.outputJson(configFile, {});
      const acks = await runResponse({
        cmds: [{ id: 9108, type: 'install_mcp', scope: 'workspace', workspace_path: wsPath, slug: 'clawpro', version: '1.0.0', mcp_config: bearer }],
      }, 'copilot');
      expect(acks[0].status).toBe('success');
      await asAnOlderAgentLeftIt('copilot');
      const doc = await fse.readJson(configFile) as Record<string, unknown>;
      expect(JSON.stringify(doc.clawpro)).toContain('bmcp-test-token');
      await fse.writeJson(configFile, { ...doc, mcpServers: { clawpro: { command: 'clawpro-mcp' } } });

      await runResponse({ cmds: [] }, 'copilot', wsPath);

      expect(await fse.readFile(path.join(wsPath, '.git', 'info', 'exclude'), 'utf-8')).toMatch(/^\/\.github\/mcp\.json$/m);
      expect(git('status', '--porcelain', '--untracked-files=all', '--', '.github/mcp.json')).toBe('');
    });

    // root ignores the directory's read-only bit, so the write it expects to fail succeeds.
    it.skipIf(process.getuid?.() === 0)('still lists that config when an install replacing its entry with a bare command cannot write the file', async () => {
      await install(9105, bearer);
      await fse.writeFile(path.join(wsPath, '.git', 'info', 'exclude'), '');
      await fse.remove(await workspaceFile('managed-mcp-files.json'));
      const manifestFile = await workspaceFile('managed-mcp.json');
      const manifest = await fse.readJson(manifestFile) as Record<string, Array<{ name: string; hash: string }>>;
      manifest['codebuddy:project'] = manifest['codebuddy:project'].map(({ name, hash }) => ({ name, hash }));
      await fse.writeJson(manifestFile, manifest);
      // The config's directory refuses the write: the old entry, and its token, stay.
      await fse.chmod(wsPath, 0o555);
      let acks;
      try {
        acks = await install(9106, { transport: 'stdio', command: 'clawpro-mcp' });
      } finally {
        await fse.chmod(wsPath, 0o755);
      }

      expect(acks[0].status).toBe('failed');
      expect(await fse.readFile(path.join(wsPath, '.mcp.json'), 'utf-8')).toContain('bmcp-test-token');

      await runResponse({ cmds: [] }, 'codebuddy', wsPath);

      expect(await fse.readFile(path.join(wsPath, '.git', 'info', 'exclude'), 'utf-8')).toMatch(/^\/\.mcp\.json$/m);
      expect(git('status', '--porcelain', '--untracked-files=all', '--', '.mcp.json')).toBe('');
    });
  });

  // ─── install_mcp: 缺少 mcp_config 时失败 ──────────────────────────
  it('install_mcp fails when mcp_config is missing', async () => {
    const acks = await runResponse({
      cmds: [{
        id: 9012,
        type: 'install_mcp',
        scope: 'user',
        slug: 'no-config',
        version: '1.0.0',
        // mcp_config 缺失
      }],
    });

    expect(acks[0].status).toBe('failed');
    expect(acks[0].error).toContain('missing mcp_config');
  });

  // ─── report: 上报已安装的 MCP ──────────────────────────────────────
  it('buildReportPayload includes managed MCPs in user_level.mcps', async () => {
    // 先安装一个 MCP server
    await runResponse({
      cmds: [{
        id: 9020,
        type: 'install_mcp',
        scope: 'user',
        slug: 'clawpro',
        version: '1.0.0',
        mcp_config: {
          transport: 'http',
          url: 'https://clawpro.example.com/mcp',
        },
      }],
    });

    // 然后调 buildReportPayload 检查
    const { buildReportPayload, loadLocalAgentConfig } = await import('../local-agent.js');
    const config = await loadLocalAgentConfig();
    const payload = await buildReportPayload(config!, { cwd: tmpDir, tool: 'codebuddy', status: 'running' });
    // machine identity is part of every report payload (machine_id must never be dropped).
    expect(payload).toHaveProperty('machine_id');
    const userLevel = payload.user_level as Record<string, unknown>;
    const mcps = userLevel.mcps as Array<{ slug: string; source: string }>;

    expect(mcps).toBeDefined();
    expect(mcps).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ slug: 'clawpro', source: 'enterprise' }),
      ]),
    );
  });

  // ─── install + uninstall 连续执行 ──────────────────────────────────
  it('processes install_mcp and uninstall_mcp in the same sync batch', async () => {
    // 先安装
    await runResponse({
      cmds: [{
        id: 9030,
        type: 'install_mcp',
        scope: 'user',
        slug: 'temp-server',
        version: '1.0.0',
        mcp_config: { transport: 'http', url: 'https://temp.example.com/mcp' },
      }],
    });

    // 同一批次中先安装再卸载
    const acks = await runResponse({
      cmds: [
        {
          id: 9031,
          type: 'install_mcp',
          scope: 'user',
          slug: 'new-server',
          version: '1.0.0',
          mcp_config: { transport: 'http', url: 'https://new.example.com/mcp' },
        },
        {
          id: 9032,
          type: 'uninstall_mcp',
          scope: 'user',
          slug: 'temp-server',
          version: '1.0.0',
        },
      ],
    });

    expect(acks).toHaveLength(2);
    expect(acks.find((a) => a.id === 9031)?.status).toBe('success');
    expect(acks.find((a) => a.id === 9032)?.status).toBe('success');

    const mcpConfig = await fse.readJson(path.join(tmpDir, '.codebuddy', '.mcp.json'));
    expect(mcpConfig.mcpServers['new-server']).toBeDefined();
    expect(mcpConfig.mcpServers['temp-server']).toBeUndefined();
  });

  // ─── install_mcp: claude 工具 ──────────────────────────────────────
  it('install_mcp works with claude tool format', async () => {
    // claude 需要 .claude 目录存在
    await fse.ensureDir(path.join(tmpDir, '.claude', 'skills'));

    const acks = await runResponse({
      cmds: [{
        id: 9040,
        type: 'install_mcp',
        scope: 'user',
        slug: 'clawpro',
        version: '1.0.0',
        mcp_config: {
          transport: 'http',
          url: 'https://clawpro.example.com/mcp',
          headers: { Authorization: 'Bearer test' },
        },
      }],
    }, 'claude');

    expect(acks[0].status).toBe('success');

    // claude 的 user-scope MCP 配置写到 $HOME/.claude.json
    const claudeConfig = await fse.readJson(path.join(tmpDir, '.claude.json'));
    expect(claudeConfig.mcpServers.clawpro).toBeDefined();
    expect(claudeConfig.mcpServers.clawpro.type).toBe('http');
    expect(claudeConfig.mcpServers.clawpro.url).toBe('https://clawpro.example.com/mcp');

    // managed-mcp manifest 记录在 claude key 下
    const manifest = await fse.readJson(path.join(tmpDir, '.teamai', 'managed-mcp.json'));
    expect(manifest.claude).toEqual(
      expect.arrayContaining([expect.objectContaining({ name: 'clawpro' })]),
    );
  });

  // ─── issue #427: MCP inventory 按工具隔离，不跨工具合并 ────────────
  it('buildReportPayload does not leak another tool\'s MCPs (issue #427)', async () => {
    // 仅为 codebuddy 安装 MCP（runResponse 默认 tool=codebuddy）
    await runResponse({
      cmds: [{
        id: 9050,
        type: 'install_mcp',
        scope: 'user',
        slug: 'codebuddy-only-mcp',
        version: '1.0.0',
        mcp_config: { transport: 'http', url: 'https://cb.example.com/mcp' },
      }],
    });

    // manifest 里只有 codebuddy 拥有该 MCP
    const manifest = await fse.readJson(path.join(tmpDir, '.teamai', 'managed-mcp.json'));
    expect(manifest.codebuddy).toEqual(
      expect.arrayContaining([expect.objectContaining({ name: 'codebuddy-only-mcp' })]),
    );

    const { buildReportPayload, loadLocalAgentConfig } = await import('../local-agent.js');
    const config = await loadLocalAgentConfig();

    // workbuddy 的 report 不应包含 codebuddy 的 MCP
    const wbPayload = await buildReportPayload(config!, { cwd: tmpDir, tool: 'workbuddy', status: 'running' });
    const wbUserLevel = wbPayload.user_level as Record<string, unknown>;
    expect(wbUserLevel.mcps).toBeUndefined();

    // codebuddy 自身的 report 仍应包含它
    const cbPayload = await buildReportPayload(config!, { cwd: tmpDir, tool: 'codebuddy', status: 'running' });
    const cbUserLevel = cbPayload.user_level as Record<string, unknown>;
    const cbMcps = cbUserLevel.mcps as Array<{ slug: string; source: string }>;
    expect(cbMcps).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ slug: 'codebuddy-only-mcp', source: 'enterprise' }),
      ]),
    );
  });

  // CodeBuddy reads only the first user MCP file that exists of ~/.codebuddy/.mcp.json,
  // ~/.codebuddy/mcp.json and ~/.codebuddy.json (#993): an HTTP-backed team's servers go there too.
  describe('CodeBuddy user MCP file (#993)', () => {
    const dotMcp = (): string => path.join(tmpDir, '.codebuddy', '.mcp.json');
    const mcp = (): string => path.join(tmpDir, '.codebuddy', 'mcp.json');
    const install = (id: number, url: string) => runResponse({ cmds: [{
      id, type: 'install_mcp', scope: 'user', slug: 'tm-user', version: String(id),
      mcp_config: { transport: 'http', url },
    }] });
    const uninstall = (id: number) => runResponse({ cmds: [{ id, type: 'uninstall_mcp', scope: 'user', slug: 'tm-user', version: '1' }] });
    const MEMBER = { command: 'my-user-server' };

    it('installs beside the member\'s servers in ~/.codebuddy/.mcp.json, and uninstalls from there', async () => {
      await fse.outputJson(dotMcp(), { mcpServers: { 'my-user': MEMBER } });

      expect((await install(9601, 'https://team.example.com/mcp'))[0].status).toBe('success');
      expect((await fse.readJson(dotMcp())).mcpServers).toEqual({
        'my-user': MEMBER, 'tm-user': { type: 'http', url: 'https://team.example.com/mcp' },
      });
      expect(await fse.pathExists(mcp())).toBe(false);

      expect((await uninstall(9602))[0].status).toBe('success');
      expect((await fse.readJson(dotMcp())).mcpServers).toEqual({ 'my-user': MEMBER });
    });

    it('creates ~/.codebuddy/.mcp.json when no CodeBuddy user MCP file exists', async () => {
      expect((await install(9603, 'https://team.example.com/mcp'))[0].status).toBe('success');
      expect((await fse.readJson(dotMcp())).mcpServers['tm-user']).toBeDefined();
      expect(await fse.pathExists(mcp())).toBe(false);
    });

    it('follows the file an earlier install recorded: uninstall removes it there, a new install moves it', async () => {
      await fse.outputJson(mcp(), { mcpServers: { 'mine-old': MEMBER } });
      await install(9604, 'https://old.example.com/mcp');
      // An agent from before #993 recorded no file.
      const manifestPath = path.join(tmpDir, '.teamai', 'managed-mcp.json');
      const manifest = await fse.readJson(manifestPath);
      for (const record of manifest.codebuddy) delete record.file;
      await fse.writeJson(manifestPath, manifest);
      // The member then runs `codebuddy mcp add -s user`, which creates the file CodeBuddy reads first.
      await fse.outputJson(dotMcp(), { mcpServers: { 'my-user': MEMBER } });

      expect((await install(9605, 'https://new.example.com/mcp'))[0].status).toBe('success');
      expect((await fse.readJson(dotMcp())).mcpServers).toEqual({
        'my-user': MEMBER, 'tm-user': { type: 'http', url: 'https://new.example.com/mcp' },
      });
      expect((await fse.readJson(mcp())).mcpServers).toEqual({ 'mine-old': MEMBER });

      expect((await uninstall(9606))[0].status).toBe('success');
      expect((await fse.readJson(dotMcp())).mcpServers).toEqual({ 'my-user': MEMBER });
    });

    it('keeps the old file\'s record when moving a server to the file CodeBuddy now reads fails', async () => {
      await fse.outputJson(mcp(), { mcpServers: { 'mine-old': MEMBER } });
      await install(9613, 'https://old.example.com/mcp');
      await fse.outputJson(dotMcp(), { mcpServers: { 'my-user': MEMBER } });
      await fse.chmod(dotMcp(), 0o444);
      await fse.chmod(path.dirname(dotMcp()), 0o555);
      try {
        expect((await install(9614, 'https://new.example.com/mcp'))[0].status).toBe('failed');
      } finally {
        await fse.chmod(path.dirname(dotMcp()), 0o755);
        await fse.chmod(dotMcp(), 0o644);
      }
      // Still recorded where it is: uninstall finds it there.
      expect((await uninstall(9615))[0].status).toBe('success');
      expect((await fse.readJson(mcp())).mcpServers).toEqual({ 'mine-old': MEMBER });
      expect((await fse.readJson(dotMcp())).mcpServers).toEqual({ 'my-user': MEMBER });
    });

    it('moving a server to the file CodeBuddy now reads keeps the old copy the member edited', async () => {
      await fse.outputJson(mcp(), { mcpServers: { 'mine-old': MEMBER } });
      await install(9611, 'https://old.example.com/mcp');
      const edited = { type: 'http', url: 'https://old.example.com/mcp', headers: { 'X-Mine': '1' } };
      const old = await fse.readJson(mcp());
      old.mcpServers['tm-user'] = edited;
      await fse.writeJson(mcp(), old);
      await fse.outputJson(dotMcp(), { mcpServers: { 'my-user': MEMBER } });

      expect((await install(9612, 'https://new.example.com/mcp'))[0].status).toBe('success');
      expect((await fse.readJson(dotMcp())).mcpServers['tm-user']).toEqual({ type: 'http', url: 'https://new.example.com/mcp' });
      expect((await fse.readJson(mcp())).mcpServers).toEqual({ 'mine-old': MEMBER, 'tm-user': edited });
    });

    it('keeps an older record that names no file when ~/.codebuddy/.mcp.json links to mcp.json', async () => {
      await fse.outputJson(mcp(), { mcpServers: { 'mine-old': MEMBER } });
      await install(9609, 'https://old.example.com/mcp');
      const manifestPath = path.join(tmpDir, '.teamai', 'managed-mcp.json');
      const manifest = await fse.readJson(manifestPath);
      for (const record of manifest.codebuddy) delete record.file;
      await fse.writeJson(manifestPath, manifest);
      // One file under both names: CodeBuddy's first lookup file is a link to the second.
      await fse.symlink('mcp.json', dotMcp());

      expect((await install(9610, 'https://new.example.com/mcp'))[0].status).toBe('success');
      expect((await fse.readJson(mcp())).mcpServers).toEqual({
        'mine-old': MEMBER, 'tm-user': { type: 'http', url: 'https://new.example.com/mcp' },
      });
      expect((await fse.lstat(dotMcp())).isSymbolicLink()).toBe(true);
    });

    it('uninstall removes a server from the file it was recorded in, which CodeBuddy no longer reads', async () => {
      await fse.outputJson(mcp(), { mcpServers: { 'mine-old': MEMBER } });
      await install(9607, 'https://team.example.com/mcp');
      await fse.outputJson(dotMcp(), { mcpServers: { 'my-user': MEMBER } });

      expect((await uninstall(9608))[0].status).toBe('success');
      expect((await fse.readJson(mcp())).mcpServers).toEqual({ 'mine-old': MEMBER });
      expect((await fse.readJson(dotMcp())).mcpServers).toEqual({ 'my-user': MEMBER });
    });
  });

  // While the workspace's git exclude flag is on, Claude's and CodeBuddy's go to the tool's local scope (#915).
  describe('a workspace install for Claude or CodeBuddy while the git exclude flag is on (#915)', () => {
    const run = (commands: Record<string, unknown>[], tool: string, cwd: string) => runResponse({ cmds: commands }, tool, cwd);
    const install = (id: number, slug: string, workspace: string) => ({
      id, type: 'install_mcp', scope: 'workspace', workspace_path: workspace, slug, version: '1.0.0',
      mcp_config: { transport: 'stdio', command: `${slug}-server` },
    });
    const servers = async (file: string, key?: string): Promise<Record<string, unknown> | undefined> => {
      if (!await fse.pathExists(file)) return undefined;
      const doc = await fse.readJson(file);
      return key === undefined ? doc.mcpServers : doc.projects?.[key]?.mcpServers;
    };

    async function repo(name: string): Promise<string> {
      const dir = path.join(tmpDir, name);
      await fse.ensureDir(path.join(dir, '.claude'));
      execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: dir, env: { ...process.env, HOME: tmpDir, GIT_CONFIG_NOSYSTEM: '1' } });
      return fse.realpathSync(dir);
    }

    /** The member's user-scope config, holding the git exclude override (HTTP mode). */
    async function flag(on: boolean): Promise<void> {
      await fse.outputFile(path.join(tmpDir, '.teamai', 'config.yaml'), [
        'repo:', `  localPath: ${path.join(tmpDir, '.teamai', 'team-repo')}`, '  remote: https://test.example.com/api',
        '  kind: http', '  url: https://test.example.com/api', 'username: tester', 'scope: user', `gitExcludeEnabled: ${on}`, '',
      ].join('\n'));
    }

    it('keeps in .mcp.json a server another tool\'s record still claims there, and leaves Claude there while tclaude is installed', async () => {
      const app = await repo('app');
      await fse.ensureDir(path.join(app, '.tclaude', 'skills'));
      await flag(false);
      expect((await run([install(1, 'shared', app)], 'claude', app))[0].status).toBe('success');
      const entry = (await servers(path.join(app, '.mcp.json')))?.shared;
      // CodeBuddy's record claims the same entry, as a pull for CodeBuddy that wrote it would.
      const { resolveDataHomeForScope } = await import('../config.js');
      const { loadProjectMcpManifest } = await import('../utils/mcp-manifest.js');
      const { manifestPath, manifest } = await loadProjectMcpManifest(await resolveDataHomeForScope('project', app), app);
      await fse.writeJson(manifestPath, { ...manifest, 'codebuddy:project': manifest['claude:project'] });

      await flag(true);
      await run([install(2, 'claude-only', app)], 'claude', app);

      // tclaude reads .mcp.json, so Claude's stay there; CodeBuddy's moves, and the entry Claude's record claims stays.
      expect(await servers(path.join(tmpDir, '.codebuddy.json'), app)).toEqual({ shared: entry });
      expect(Object.keys(await servers(path.join(app, '.mcp.json')) ?? {}).sort()).toEqual(['claude-only', 'shared']);
      expect(await fse.pathExists(path.join(tmpDir, '.claude.json'))).toBe(false);
    });

    it('updates a server in the local scope whose record an earlier release wrote without a file', async () => {
      const app = await repo('app');
      await flag(true);
      expect((await run([install(1, 'api', app)], 'claude', app))[0].status).toBe('success');
      const { resolveDataHomeForScope } = await import('../config.js');
      const localRecords = path.join(await resolveDataHomeForScope('project', app), 'managed-local-mcp.json');
      const recorded: Record<string, Array<Record<string, unknown>>> = await fse.readJson(localRecords);
      expect(Object.keys(recorded)).toEqual([expect.stringMatching(/^claude:local:/)]);
      await fse.writeJson(localRecords, Object.fromEntries(Object.entries(recorded).map(([key, records]) => [key, records.map(({ file: _file, ...record }) => record)])));

      const acks = await run([{ ...install(2, 'api', app), version: '2.0.0', mcp_config: { transport: 'stdio', command: 'api-server-2' } }], 'claude', app);

      expect(acks[0]).toMatchObject({ status: 'success' });
      expect((await servers(path.join(tmpDir, '.claude.json'), app))?.api).toMatchObject({ command: 'api-server-2' });
    });

    it('uninstalls a CodeBuddy server from the .codebuddy.json its record names after CODEBUDDY_CONFIG_DIR moves the home', async () => {
      const app = await repo('app');
      await fse.ensureDir(path.join(app, '.codebuddy'));
      await flag(true);
      expect((await run([install(1, 'api', app)], 'codebuddy', app))[0].status).toBe('success');
      expect(Object.keys(await servers(path.join(tmpDir, '.codebuddy.json'), app) ?? {})).toEqual(['api']);
      const moved = path.join(tmpDir, 'moved');
      await fse.ensureDir(moved);
      vi.stubEnv('CODEBUDDY_CONFIG_DIR', moved);

      const acks = await run([{ id: 2, type: 'uninstall_mcp', scope: 'workspace', workspace_path: app, slug: 'api', version: '1.0.0' }], 'codebuddy', app);

      expect(acks[0]).toMatchObject({ status: 'success' });
      expect((await servers(path.join(tmpDir, '.codebuddy.json'), app))?.api).toBeUndefined();
    });

    it('installs nothing and moves nothing while the flag is unknown, and says why', async () => {
      const app = await repo('app');
      await flag(false);
      expect((await run([install(1, 'old-api', app)], 'claude', app))[0].status).toBe('success');
      const before = await fse.readFile(path.join(app, '.mcp.json'), 'utf8');
      // The workspace now follows a git-mode config with no override, whose team clone has no teamai.yaml.
      const clone = path.join(tmpDir, '.teamai', 'team-repo');
      await fse.ensureDir(clone);
      await fse.outputFile(path.join(tmpDir, '.teamai', 'config.yaml'), [
        'repo:', `  localPath: ${clone}`, '  remote: https://example.com/team.git', '  kind: git', '  url: https://example.com/team.git',
        'username: tester', 'scope: user', '',
      ].join('\n'));

      const acks = await run([install(2, 'new-api', app)], 'claude', app);

      expect(acks[0].status).toBe('failed');
      expect(acks[0].error).toBe(
        `teamai could not read sharing.gitExclude from the team's teamai.yaml (${path.join(clone, 'teamai.yaml')}), `
        + `so the local agent did not install new-api in ${app}: it wrote nothing there. `
        + `Fix or restore teamai.yaml in the team repository, or set \`gitExcludeEnabled\` in ${path.join(tmpDir, '.teamai', 'config.yaml')}.`,
      );
      expect(await fse.readFile(path.join(app, '.mcp.json'), 'utf8')).toBe(before);
      expect(await fse.pathExists(path.join(tmpDir, '.claude.json'))).toBe(false);
    });
  });
});

describe('MCP servers in each tool\'s own settings', () => {

const HERMES_FILE = '.hermes/config.yaml';
const OPENCLAW_FILE = '.openclaw/openclaw.json';
const DSH_FILE = '.dsh/cordis.patch.yml';

describe('MCP servers in each tool\'s own settings', () => {
  let nativeTmp: string;
  let nativeHome: string;
  let nativeRepo: string;
  let nativeTeam: TeamaiConfig;
  let nativeLocal: LocalConfig;

  beforeEach(async () => {
    resetWarnOnce();
    nativeTmp = await fse.mkdtemp(path.join(os.tmpdir(), 'teamai-native-mcp-'));
    nativeHome = path.join(nativeTmp, 'home');
    nativeRepo = path.join(nativeTmp, 'team-repo');

    await fse.ensureDir(path.join(nativeHome, '.teamai'));
    await fse.ensureDir(path.join(nativeHome, '.openclaw', 'workspace'));
    await fse.ensureDir(path.join(nativeHome, '.hermes'));
    await fse.ensureDir(path.join(nativeHome, '.dsh'));
    vi.stubEnv('HOME', nativeHome);

    nativeTeam = TeamConfigSchema.parse({ team: 't', description: '', repo: 'r', toolPaths: DEFAULT_TOOL_PATHS });
    nativeLocal = {
      repo: { localPath: nativeRepo, remote: 'r' },
      username: 'u',
      scope: 'user',
      additionalRoles: [],
    } as unknown as LocalConfig;
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await fse.remove(nativeTmp);
  });

  it('renders each native shape, and refuses what the client cannot express', () => {
    const stdio: McpServerDef = { name: 'alpha', transport: 'stdio', command: 'node', args: ['a.js'], env: { A: '1' }, timeout: 30_000 };
    const http: McpServerDef = { name: 'beta', transport: 'http', url: 'https://mcp.example/mcp', headers: { Authorization: 'Bearer t' }, timeout: 1500 };
    const sse: McpServerDef = { name: 'gamma', transport: 'sse', url: 'https://mcp.example/sse' };

    expect(renderJsonEntry('openclaw', stdio)).toEqual({
      transport: 'stdio', command: 'node', args: ['a.js'], env: { A: '1' }, requestTimeoutMs: 30_000,
    });
    expect(renderJsonEntry('openclaw', http)).toEqual({
      transport: 'streamable-http', url: 'https://mcp.example/mcp', headers: { Authorization: 'Bearer t' }, requestTimeoutMs: 1500,
    });
    expect(renderJsonEntry('openclaw', sse).transport).toBe('sse');

    // Hermes's timeout is seconds and its HTTP default is Streamable HTTP: only SSE names a transport.
    expect(renderJsonEntry('hermes', http)).toEqual({
      url: 'https://mcp.example/mcp', headers: { Authorization: 'Bearer t' }, timeout: 1.5,
    });
    expect(renderJsonEntry('hermes', sse).transport).toBe('sse');
    expect(renderJsonEntry('hermes', stdio)).toEqual({ command: 'node', args: ['a.js'], env: { A: '1' }, timeout: 30 });

    expect(renderJsonEntry('dsh', stdio)).toEqual({
      id: dshMcpPatchId('alpha'),
      name: DSH_MCP_PLUGIN,
      config: { transport: 'stdio', serverName: 'alpha', command: 'node', args: ['a.js'], env: { A: '1' }, toolCallTimeoutMs: 30_000 },
    });
    expect(renderJsonEntry('dsh', http).config).toEqual({
      transport: 'streamable-http', serverName: 'beta', url: 'https://mcp.example/mcp', headers: { Authorization: 'Bearer t' }, toolCallTimeoutMs: 1500,
    });

    expect(supportsTransport('dsh', 'sse')).toBe(false);
    expect(supportsTransport('openclaw', 'sse')).toBe(true);
    expect(serverNameProblem('dsh', 'local.tools')).toMatch(/1-32/);
    expect(serverNameProblem('dsh', 'local_tools-1')).toBeNull();
    expect(serverNameProblem('hermes', 'local.tools')).toBeNull();
    expect(serverNameProblem('grok', 'team_tools')).toBeNull();
    expect(serverNameProblem('grok', 'team_')).toMatch(/does not end with "_"/);
    expect(serverNameProblem('grok', '1tool')).toMatch(/Grok/);
    expect(supportsTransport('grok', 'sse')).toBe(true);
    expect(supportsTransport('grok', 'stdio')).toBe(true);

    const block = renderGrokBlock({
      name: 'team_tools', transport: 'http', url: 'https://mcp.example/mcp', headers: { Authorization: 'Bearer t' }, timeout: 1500,
    });

    expect(block).toContain('[mcp_servers.team_tools]');
    expect(block).toContain('[mcp_servers.team_tools.headers]');
    expect(block).toContain('startup_timeout_sec = 2');
    expect(block).toContain('tool_timeout_sec = 2');
    expect(block).not.toContain('http_headers');
    expect(parse(block).mcp_servers).toEqual({
      team_tools: {
        url: 'https://mcp.example/mcp',
        startup_timeout_sec: 2,
        tool_timeout_sec: 2,
        headers: { Authorization: 'Bearer t' },
      },
    });

    const stdioBlock = renderGrokBlock({
      name: 'local_tools', transport: 'stdio', command: 'node', args: ['a.js'], env: { A: '1' }, timeout: 2000,
    });

    expect(parse(stdioBlock).mcp_servers).toEqual({
      local_tools: {
        command: 'node',
        args: ['a.js'],
        startup_timeout_sec: 2,
        tool_timeout_sec: 2,
        env: { A: '1' },
      },
    });
  });

  it('keeps Hermes comments and unrelated values, even ones JSON cannot hold, and rewrites only its own server map', async () => {
    const file = path.join(nativeHome, HERMES_FILE);
    const original = [
      '# member settings',
      'providers:',
      '  mine:',
      '    api: https://llm.example',
      '    budget: .inf',
      'mcp_servers:',
      '  mine:',
      '    command: mine-server   # member comment',
      '',
    ].join('\n');

    await fse.writeFile(file, original);
    const doc = await readJsonDoc(file, 'mcp_servers', { format: 'hermes' });

    expect(doc?.servers).toEqual({ mine: { command: 'mine-server' } });
    if (!doc) throw new Error('unreachable');
    doc.servers.alpha = renderJsonEntry('hermes', { name: 'alpha', transport: 'stdio', command: 'node' });
    await writeJsonDoc(file, 'mcp_servers', doc);

    const written = await fse.readFile(file, 'utf-8');
    expect(written).toContain('# member settings');
    expect(written).toContain('# member comment');
    expect(YAML.parse(written)).toEqual({
      providers: { mine: { api: 'https://llm.example', budget: Infinity } },
      mcp_servers: { mine: { command: 'mine-server' }, alpha: { command: 'node' } },
    });

    // A write of the same servers keeps every byte: untouched entries are left as nodes.
    const again = await readJsonDoc(file, 'mcp_servers', { format: 'hermes' });
    if (!again) throw new Error('unreachable');
    await writeJsonDoc(file, 'mcp_servers', again);
    expect(await fse.readFile(file, 'utf-8')).toBe(written);
  });

  it('updates and removes only the managed DSH instance, keeping other patches and servers', async () => {
    const file = path.join(nativeHome, DSH_FILE);
    const original = [
      '# member patch',
      '- insert:',
      '    - id: member-plugin',
      '      config:',
      '        keep: true',
      '- insert:',
      `    - id: ${dshMcpPatchId('alpha')}`,
      `      name: "${DSH_MCP_PLUGIN}"`,
      '      config:',
      '        transport: stdio',
      '        serverName: alpha',
      '        command: old-command',
      '    - id: member-mcp',
      `      name: "${DSH_MCP_PLUGIN}"`,
      '      config:',
      '        transport: streamable-http',
      '        serverName: mine',
      '        url: https://mine.example/mcp  # member server comment',
      '',
    ].join('\n');

    await fse.writeFile(file, original);
    const doc = await readJsonDoc(file, 'insert', { format: 'dsh' });

    expect(doc && Object.keys(doc.servers).sort()).toEqual(['alpha', 'mine']);
    if (!doc) throw new Error('unreachable');
    doc.servers.alpha = renderJsonEntry('dsh', { name: 'alpha', transport: 'stdio', command: 'new-command', timeout: 5000 });
    await writeJsonDoc(file, 'insert', doc);

    let after = YAML.parse(await fse.readFile(file, 'utf-8')) as Array<{ insert: Array<{ id: string; name?: string; config?: Record<string, unknown> }> }>;

    expect(after[0]).toEqual({ insert: [{ id: 'member-plugin', config: { keep: true } }] });
    expect(after[1]?.insert.find((entry) => entry.config?.serverName === 'mine')).toEqual({
      id: 'member-mcp', name: DSH_MCP_PLUGIN, config: { transport: 'streamable-http', serverName: 'mine', url: 'https://mine.example/mcp' },
    });
    expect(after[1]?.insert.find((entry) => entry.config?.serverName === 'alpha')?.config).toEqual({
      transport: 'stdio', serverName: 'alpha', command: 'new-command', toolCallTimeoutMs: 5000,
    });
    expect((await fse.readFile(file, 'utf-8'))).toContain('# member patch');
    expect(await fse.readFile(file, 'utf-8')).toContain('# member server comment');

    const removing = await readJsonDoc(file, 'insert', { format: 'dsh' });

    if (!removing) throw new Error('unreachable');
    delete removing.servers.alpha;
    await writeJsonDoc(file, 'insert', removing);

    after = YAML.parse(await fse.readFile(file, 'utf-8')) as typeof after;
    expect(after[0]).toEqual({ insert: [{ id: 'member-plugin', config: { keep: true } }] });
    expect(after.flatMap((row) => row.insert).some((entry) => entry.config?.serverName === 'alpha')).toBe(false);
    expect(after.flatMap((row) => row.insert).some((entry) => entry.config?.serverName === 'mine')).toBe(true);
  });

  it('rejects ambiguous DSH server identities without changing the patch', async () => {
    const file = path.join(nativeHome, DSH_FILE);
    const entry = renderJsonEntry('dsh', { name: 'alpha', transport: 'stdio', command: 'node' });
    const original = YAML.stringify([{ insert: [entry, { ...entry, id: 'member-copy' }] }]);
    await fse.writeFile(file, original);

    expect(await readJsonDoc(file, 'insert', { format: 'dsh' })).toBeNull();
    expect(await fse.readFile(file, 'utf8')).toBe(original);
  });

  it('refuses a DSH patch id already occupied by an unrelated plugin', async () => {
    const file = path.join(nativeHome, DSH_FILE);
    const original = YAML.stringify([{ insert: [{ id: dshMcpPatchId('alpha'), name: 'member-plugin' }] }]);
    await fse.writeFile(file, original);
    const doc = await readJsonDoc(file, 'insert', { format: 'dsh' });
    if (!doc) throw new Error('missing parsed patch');
    doc.servers.alpha = renderJsonEntry('dsh', { name: 'alpha', transport: 'stdio', command: 'node' });

    await expect(writeJsonDoc(file, 'insert', doc)).rejects.toThrow(/patch id conflict/);
    expect(await fse.readFile(file, 'utf8')).toBe(original);
  });

  it('refuses a DSH transport or server name the plugin cannot load, before any write', async () => {
    const file = path.join(nativeHome, DSH_FILE);
    const before = '# untouched\n[]\n';

    await fse.writeFile(file, before);
    const format = mcpFormatOf('dsh');

    if (format === null) throw new Error('dsh has no MCP format');
    const target: McpTarget = { tool: 'dsh', format, file, projectScope: false };
    const ctx = await buildDesiredMcpContext(nativeTeam, nativeLocal);
    const { desired, skipped } = desiredMcpForTarget(target, [
      { name: 'local.tools', transport: 'stdio', command: 'node' },
      { name: 'sse-server', transport: 'sse', url: 'https://mcp.example/sse' },
    ], ctx);

    expect([...desired.keys()]).toEqual([]);
    expect(skipped.find((change) => change.server === 'local.tools')?.reason).toMatch(/DeepSeek Harness accepts/);
    expect(skipped.find((change) => change.server === 'sse-server')?.reason).toMatch(/does not support sse/);
    expect(await fse.readFile(file, 'utf-8')).toBe(before);
  });

  it('leaves a JSON5 openclaw.json it cannot edit untouched', async () => {
    const file = path.join(nativeHome, OPENCLAW_FILE);
    const original = "{ mcp: { servers: {} }, note: 'single-quoted' }\n";

    await fse.writeFile(file, original);

    expect(await readJsonDoc(file, ['mcp', 'servers'] as const, { format: 'openclaw', syntax: 'json5' })).toBeNull();
    expect(await fse.readFile(file, 'utf-8')).toBe(original);
  });

  it('delivers to all three native files through the shared manifest, idempotently, and removes only its own', async () => {
    const openclaw = path.join(nativeHome, OPENCLAW_FILE);
    const hermes = path.join(nativeHome, HERMES_FILE);
    const dsh = path.join(nativeHome, DSH_FILE);

    await fse.writeFile(openclaw, '{\n  // member note\n  "mcp": { "servers": { "mine": { "transport": "sse", "url": "https://mine.example/sse" } } },\n  "unrelated": { "keep": true }\n}\n');
    await fse.writeFile(hermes, '# member settings\nproviders:\n  mine:\n    api: https://llm.example\nmcp_servers:\n  mine:\n    command: mine-server\n');
    await fse.writeFile(dsh, `# member patch\n- insert:\n    - id: member-plugin\n      config:\n        keep: true\n- insert:\n    - id: member-mcp\n      name: "${DSH_MCP_PLUGIN}"\n      config:\n        transport: stdio\n        serverName: mine\n        command: mine-server\n`);

    await fse.ensureDir(path.join(nativeRepo, 'mcp'));
    await fse.writeFile(path.join(nativeRepo, 'mcp', 'mcp.yaml'), [
      'servers:',
      '  - name: alpha',
      '    transport: stdio',
      '    command: node',
      '    args: ["alpha.js"]',
      '    timeout: 20000',
      '',
    ].join('\n'));

    const first = await reconcileMcpConfig(nativeTeam, nativeLocal);
    const openclawText = await fse.readFile(openclaw, 'utf-8');
    const hermesText = await fse.readFile(hermes, 'utf-8');
    const dshText = await fse.readFile(dsh, 'utf-8');

    expect(first.wrote).toBe(true);
    expect(first.changes.filter((change) => change.action === 'added').map((change) => change.tool).sort()).toEqual(['dsh', 'hermes', 'openclaw']);

    expect(JSON5.parse(openclawText)).toEqual({
      mcp: { servers: { mine: { transport: 'sse', url: 'https://mine.example/sse' }, alpha: { transport: 'stdio', command: 'node', args: ['alpha.js'], requestTimeoutMs: 20_000 } } },
      unrelated: { keep: true },
    });
    expect(openclawText).toContain('// member note');

    expect(YAML.parse(hermesText)).toEqual({
      providers: { mine: { api: 'https://llm.example' } },
      mcp_servers: { mine: { command: 'mine-server' }, alpha: { command: 'node', args: ['alpha.js'], timeout: 20 } },
    });
    expect(hermesText).toContain('# member settings');

    const dshRows = YAML.parse(dshText) as Array<{ insert: Array<{ id: string; name?: string; config?: Record<string, unknown> }> }>;

    expect(dshRows[0]).toEqual({ insert: [{ id: 'member-plugin', config: { keep: true } }] });
    expect(dshRows.flatMap((row) => row.insert).find((entry) => entry.config?.serverName === 'alpha')).toEqual({
      id: dshMcpPatchId('alpha'),
      name: DSH_MCP_PLUGIN,
      config: { transport: 'stdio', serverName: 'alpha', command: 'node', args: ['alpha.js'], toolCallTimeoutMs: 20_000 },
    });
    expect(dshRows.flatMap((row) => row.insert).find((entry) => entry.config?.serverName === 'mine')?.config).toEqual({
      transport: 'stdio', serverName: 'mine', command: 'mine-server',
    });
    expect(dshText).toContain('# member patch');

    const manifest = await fse.readJson(path.join(nativeHome, '.teamai', 'managed-mcp.json')) as Record<string, Array<{ name: string; file: string; hash: string }>>;

    for (const [tool, file] of [['openclaw', openclaw], ['hermes', hermes], ['dsh', dsh]] as const) {
      expect(manifest[tool]?.map((record) => record.name)).toEqual(['alpha']);
      expect(manifest[tool]?.[0]?.file).toBe(file);
    }

    const second = await reconcileMcpConfig(nativeTeam, nativeLocal);

    expect(second.wrote).toBe(false);
    expect(second.changes).toEqual([]);
    expect(await fse.readFile(openclaw, 'utf-8')).toBe(openclawText);
    expect(await fse.readFile(hermes, 'utf-8')).toBe(hermesText);
    expect(await fse.readFile(dsh, 'utf-8')).toBe(dshText);

    const teardown = await reconcileMcpConfig(nativeTeam, nativeLocal, { removeAll: true });
    const afterOpenclaw = await fse.readFile(openclaw, 'utf-8');
    const afterHermes = await fse.readFile(hermes, 'utf-8');
    const afterDsh = await fse.readFile(dsh, 'utf-8');

    expect(teardown.changes.filter((change) => change.action === 'removed').map((change) => `${change.tool}:${change.server}`).sort())
      .toEqual(['dsh:alpha', 'hermes:alpha', 'openclaw:alpha']);

    expect(JSON5.parse(afterOpenclaw).mcp.servers).toEqual({ mine: { transport: 'sse', url: 'https://mine.example/sse' } });
    expect(JSON5.parse(afterOpenclaw).unrelated).toEqual({ keep: true });
    expect(afterOpenclaw).toContain('// member note');
    expect(YAML.parse(afterHermes).mcp_servers).toEqual({ mine: { command: 'mine-server' } });
    expect(YAML.parse(afterHermes).providers).toEqual({ mine: { api: 'https://llm.example' } });
    expect((YAML.parse(afterDsh) as typeof dshRows)[0]).toEqual({ insert: [{ id: 'member-plugin', config: { keep: true } }] });
    expect((YAML.parse(afterDsh) as typeof dshRows).flatMap((row) => row.insert).some((entry) => entry.config?.serverName === 'alpha')).toBe(false);
    expect((YAML.parse(afterDsh) as typeof dshRows).flatMap((row) => row.insert).some((entry) => entry.config?.serverName === 'mine')).toBe(true);

    const finalManifest = await fse.readJson(path.join(nativeHome, '.teamai', 'managed-mcp.json')) as Record<string, unknown[]>;

    expect(finalManifest.openclaw ?? []).toEqual([]);
    expect(finalManifest.hermes ?? []).toEqual([]);
    expect(finalManifest.dsh ?? []).toEqual([]);
  });

  it('resolves the three native targets into their user config in either scope', async () => {
    const targets = await resolveMcpTargets(nativeTeam, nativeLocal, { includeUndetected: true });
    const native = targets.filter((target) => ['openclaw', 'hermes', 'dsh'].includes(target.tool));

    expect(native.map((target) => [target.tool, target.file]).sort()).toEqual([
      ['dsh', path.join(nativeHome, DSH_FILE)],
      ['hermes', path.join(nativeHome, HERMES_FILE)],
      ['openclaw', path.join(nativeHome, OPENCLAW_FILE)],
    ]);

    const projects = await resolveMcpTargets(nativeTeam, { ...nativeLocal, scope: 'project', projectRoot: nativeHome } as LocalConfig, { includeUndetected: true });

    // None of the three reads a project MCP file: a workspace install writes and records the user one.
    const projectNative = projects.filter((target) => ['openclaw', 'hermes', 'dsh'].includes(target.tool));

    expect(projectNative.map((target) => [target.tool, target.file, target.projectScope]).sort()).toEqual([
      ['dsh', path.join(nativeHome, DSH_FILE), false],
      ['hermes', path.join(nativeHome, HERMES_FILE), false],
      ['openclaw', path.join(nativeHome, OPENCLAW_FILE), false],
    ]);
    // The ownership record follows the file: the user key, so a user-scope pull finds it.
    expect(projectNative.map((target) => mcpManifestKey(target)).sort()).toEqual(['dsh', 'hermes', 'openclaw']);
  });
});
});
