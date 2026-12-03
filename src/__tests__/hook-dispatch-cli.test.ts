import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import type { HookDef, LocalConfig } from '../types.js';

const { mockSpawn, mockDispatcher, mockGrokInspect } = vi.hoisted(() => ({
  mockSpawn: vi.fn(),
  mockGrokInspect: vi.fn(),
  mockDispatcher: {
    hasBackground: vi.fn(() => true),
    dispatch: vi.fn(async () => ({ errors: [], output: null })),
  },
}));
vi.mock('../hook-dispatch.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../hook-dispatch.js')>()),
  createDispatcher: vi.fn(() => mockDispatcher),
}));
vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  spawn: mockSpawn,
}));
vi.mock('@teamai/shared/exec', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@teamai/shared/exec')>();

  return {
    ...actual,
    spawnCommandSync: (...args: Parameters<typeof actual.spawnCommandSync>) => args[0] === 'grok'
      ? { status: 0, stdout: mockGrokInspect(...args) } : actual.spawnCommandSync(...args),
  };
});
vi.mock('@teamai/shared/regular-file', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@teamai/shared/regular-file')>();

  return { ...actual, readRegularFileSync: vi.fn(actual.readRegularFileSync) };
});

const { runHookFastPath } = await import('../hook-fast-path.js');
const { readStdin } = await import('../utils/hook-stdin.js');
const { parseStdin, trySpawnDetachedViaWmi, deriveDispatchSessionId, hookDispatchCli, claudeHookRunsInAnotherHost, sweepStalePayloads } =
  await import('../hook-dispatch-cli.js');
const { claudeHookOtherHostSkip, grokCopyKey } = await import('../claude-hook-host.js');
const { reconcileHooks } = await import('../hooks.js');
const { log, setSilent } = await import('@teamai/shared/log');
const { _resetState, _setLogFilePath } = await import('@teamai/shared/debug-log');
const { commitFile, initRepo, recordDelivery } = await import('./helpers/delivered-checkout.js');
const { readRegularFileSync } = await import('@teamai/shared/regular-file');

describe('readStdin', () => {
  it('closes a pipe after the EOF timeout so the hook process can exit', async () => {
    const stdin = new PassThrough();
    const pending = readStdin(stdin, 100);
    stdin.write('{"session_id":"open-pipe"}');

    await expect(pending).resolves.toBe('{"session_id":"open-pipe"}');
    expect(stdin.destroyed).toBe(true);
  });
});

describe('deriveDispatchSessionId', () => {
  it('keeps a Copilot background fallback ID free of workspace paths', () => {
    const cwd = path.join(os.tmpdir(), 'private-customer-project');
    const originalClaudeSessionId = process.env.CLAUDE_SESSION_ID;
    delete process.env.CLAUDE_SESSION_ID;
    try {
      const copilotId = deriveDispatchSessionId({ cwd }, 'copilot');
      expect(copilotId).toMatch(/^pid-\d+$/);
      expect(copilotId).not.toContain(cwd);

      // Other providers retain the existing fallback used to distinguish projects.
      expect(deriveDispatchSessionId({ cwd }, 'claude')).toContain(cwd);
    } finally {
      if (originalClaudeSessionId === undefined) delete process.env.CLAUDE_SESSION_ID;
      else process.env.CLAUDE_SESSION_ID = originalClaudeSessionId;
    }
  });
});

describe('hookDispatchCli', () => {
  it.each(['scorer', 'recall-promote', 'codebase'])('skips the hooks of a session teamai launched for %s before reading stdin or resolving config, including background children', async (launchedBy) => {
    const resolveScope = vi.spyOn(await import('../dashboard-collector.js'), 'resolveHookScopeFor');
    vi.mocked(readRegularFileSync).mockClear();
    vi.stubEnv('TEAMAI_LAUNCHED_BY', launchedBy);
    try {
      for (const bgOnly of [false, true]) await hookDispatchCli('SessionStart', 'claude', '*', { bgOnly, stdinFile: '/missing-judge-payload' });
      expect(resolveScope).not.toHaveBeenCalled();
      expect(readRegularFileSync).not.toHaveBeenCalledWith('/missing-judge-payload', expect.anything());
    } finally { resolveScope.mockRestore(); vi.unstubAllEnvs(); }
  });

  // The payload file is a child's to remove, and an early return used to skip
  // that: every dispatch became another full hook payload left in %TEMP% (#1812).
  it('removes the payload file on a path that returns before reading it', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'payload-exit-'));
    const file = path.join(dir, 'payload.json');
    fs.writeFileSync(file, '{"session_id":"abc"}');
    vi.stubEnv('TEAMAI_LAUNCHED_BY', 'judge');
    try {
      await hookDispatchCli('post-tool-use', 'claude', '*', { bgOnly: true, stdinFile: file });
      expect(fs.existsSync(file)).toBe(false);
    } finally {
      vi.unstubAllEnvs();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  // A pass runs its handlers for seconds; the payload holds tool input and
  // output, so it goes the moment it is read, not when the pass ends (#1813).
  it('removes the payload file as soon as it has read it', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'payload-read-'));
    const file = path.join(dir, 'payload.json');
    fs.writeFileSync(file, JSON.stringify({ session_id: 's', cwd: dir, tool_name: 'Read' }));
    let presentWhileDispatching: boolean | null = null;
    mockDispatcher.dispatch.mockImplementationOnce(async () => {
      presentWhileDispatching = fs.existsSync(file);

      return { errors: [], output: null };
    });
    try {
      await hookDispatchCli('post-tool-use', 'claude', '*', { stdinFile: file });
      expect(presentWhileDispatching).toBe(false);
      expect(fs.existsSync(file)).toBe(false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  // The fast path read stdin before it found the payload had no session id, so the pipe is drained (#1788).
  it('dispatches the payload the fast path read before it fell through to the full dispatch', async () => {
    const stdin = new PassThrough();
    stdin.end(JSON.stringify({ tool_name: 'Read', cwd: os.tmpdir() }));
    const fastPath = await runHookFastPath(['hook-dispatch', 'post-tool-use', '--tool', 'claude'], { env: {}, platform: 'darwin', stdin: () => stdin, entry: 'unused' });
    mockDispatcher.dispatch.mockClear();

    await hookDispatchCli('post-tool-use', 'claude', '*');

    expect(fastPath).toBe('full');
    expect(mockDispatcher.dispatch).toHaveBeenCalledWith('post-tool-use', '*', expect.objectContaining({ tool_name: 'Read' }), 'claude', 'foreground');
  });

  it('records why a Git hook cannot sync an unreadable project config, without dispatching', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'git-hook-broken-config-'));
    const previousCwd = process.cwd();
    const persist = vi.spyOn(log, 'persist').mockImplementation(() => {});
    try {
      execFileSync('git', ['init', '-q'], { cwd: root });
      fs.mkdirSync(path.join(root, '.teamai'));
      fs.writeFileSync(path.join(root, '.teamai', 'config.yaml'), 'repo: [invalid');
      process.chdir(root);
      mockDispatcher.dispatch.mockClear();
      await hookDispatchCli('post-merge', 'git', '*');
      expect(mockDispatcher.dispatch).not.toHaveBeenCalled();
      expect(persist).toHaveBeenCalledWith(expect.stringMatching(/Nothing was synced:.*config.yaml/s));
    } finally {
      process.chdir(previousCwd);
      fs.rmSync(root, { recursive: true, force: true });
      persist.mockRestore();
    }
  });

  // Outside any scope, the only handler a tool call or prompt has left is the HTTP local agent's (#1788).
  describe('a background pass outside any teamai scope', () => {
    let root: string;
    let previousCwd: string;
    let stdinFile: string;

    beforeEach(() => {
      root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hook-no-scope-')));
      previousCwd = process.cwd();
      stdinFile = path.join(root, 'payload.json');
      fs.mkdirSync(path.join(root, 'home'));
      fs.mkdirSync(path.join(root, 'elsewhere'));
      vi.stubEnv('HOME', path.join(root, 'home'));
      for (const name of ['TEAMAI_HTTP_ENDPOINT', 'TEAMAI_ENDPOINT', 'TEAMAI_API_BASE_URL']) vi.stubEnv(name, '');
      mockDispatcher.dispatch.mockClear();
    });

    afterEach(() => {
      process.chdir(previousCwd);
      vi.unstubAllEnvs();
      fs.rmSync(root, { recursive: true, force: true });
    });

    const dispatchInBackground = async (event: string) => {
      fs.writeFileSync(stdinFile, JSON.stringify({ session_id: 's', cwd: path.join(root, 'elsewhere'), tool_name: 'Read' }));
      await hookDispatchCli(event, 'claude', '*', { stdinFile, bgOnly: true });
    };

    it.each(['post-tool-use', 'prompt-submit'])('runs no handler for %s on a machine that does not sync over HTTP', async (event) => {
      await dispatchInBackground(event);

      expect(mockDispatcher.dispatch).not.toHaveBeenCalled();
      expect(log.debug).toHaveBeenCalledWith(`[hook-dispatch] ${event}/claude no scope`);
      // The payload file is this child's to remove, read or not (#1812).
      expect(fs.existsSync(stdinFile)).toBe(false);
    });
  });

  it('records an unexpected dispatch failure in debug.log while a silent hook prints nothing', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hook-dispatch-failure-'));
    const logFile = path.join(root, 'debug.log');
    const resolveScope = vi.spyOn(await import('../dashboard-collector.js'), 'resolveHookScopeFor')
      .mockRejectedValue(new Error('scope lookup failed'));
    const printed = vi.spyOn(console, 'error').mockImplementation(() => {});
    _setLogFilePath(logFile);
    try {
      await expect(hookDispatchCli('post-merge', 'git', '*')).resolves.toBeUndefined();
      expect(fs.readFileSync(logFile, 'utf8')).toContain('hook-dispatch: unexpected error: scope lookup failed');
      expect(printed).not.toHaveBeenCalled();
    } finally {
      _resetState();
      setSilent(false);
      printed.mockRestore();
      resolveScope.mockRestore();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
  it('steps a project team hook in Claude settings aside under Grok, whose own project file holds it gated', async () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'grok-gated-')));
    const project = path.join(root, 'project');
    const body = 'echo hook-ran >> "$MARKER"; printf "%s\\n" "${TEAMAI_HOOK_DIR}"';
    const dest = path.join(project, '.teamai', 'delivered', 'hooks', 'gated');
    const def: HookDef = {
      source: 'team', key: 'gated', event: 'Stop', command: 'echo hook-ran >> "$MARKER"',
      description: '[teamai:hook:gated] gated', folder: { command: body, dest, projectRoot: project },
    };
    const commands = async (file: string): Promise<string[]> => {
      const strings = (value: unknown): string[] => typeof value === 'string' ? [value]
        : value && typeof value === 'object' ? Object.values(value).flatMap(strings) : [];
      return strings(JSON.parse(fs.readFileSync(file, 'utf8'))).filter((value) => value.includes('hook-ran'));
    };

    await reconcileHooks(path.join(project, '.claude', 'settings.json'), 'claude', [def], { manifestPath: path.join(root, 'managed-hooks.json'), teamHookProjectRoot: project });
    await reconcileHooks(path.join(project, '.grok', 'hooks', 'teamai.json'), 'grok', [def], { manifestPath: path.join(root, 'grok-managed-hooks.json'), teamHookProjectRoot: project });

    const marker = path.join(root, 'marker');
    const env = {
      PATH: process.env.PATH ?? '', HOME: root, MARKER: marker, PWD: project,
      GROK_HOOK_EVENT: 'stop', GROK_WORKSPACE_ROOT: project, CLAUDE_PROJECT_DIR: project,
    };
    const [native] = await commands(path.join(project, '.grok', 'hooks', 'teamai.json'));
    const [inherited] = await commands(path.join(project, '.claude', 'settings.json'));
    expect(native).toContain('$GROK_WORKSPACE_ROOT');
    expect(inherited).toContain('$CLAUDE_PROJECT_DIR');
    const key = grokCopyKey('Stop', '*', native);
    const bin = path.join(root, '.teamai', 'bin');

    fs.mkdirSync(bin, { recursive: true });
    fs.writeFileSync(path.join(bin, 'teamai'), '#!/bin/sh\n[ "$1:$2:$3" = "grok-hook-copy-check:Stop:$LOADED_KEY" ]\n', { mode: 0o755 });
    const run = (command: string, extra: NodeJS.ProcessEnv = {}) =>
      execFileSync('sh', ['-c', command], { cwd: project, env: { ...env, ...extra }, encoding: 'utf8' });

    expect(run(inherited)).toBe(`${dest}\n`);
    expect(run(native)).toBe(`${dest}\n`);
    expect(run(inherited, { LOADED_KEY: key })).toBe('');
    expect(fs.readFileSync(marker, 'utf8')).toBe('hook-ran\nhook-ran\n');

    // Copilot's own project file holds the same gated command, in each of its command fields.
    const copilotFile = path.join(project, '.github', 'hooks', 'teamai.json');
    const plainDef = { ...def, folder: undefined };
    await reconcileHooks(copilotFile, 'copilot', [plainDef], { manifestPath: path.join(root, 'copilot-managed-hooks.json'), teamHookProjectRoot: project });
    await reconcileHooks(path.join(project, '.claude', 'settings.json'), 'claude', [plainDef], { manifestPath: path.join(root, 'managed-hooks.json'), teamHookProjectRoot: project });

    for (const command of new Set(await commands(copilotFile))) execFileSync('sh', ['-c', command], { cwd: project, encoding: 'utf8', env: { ...env, GROK_HOOK_EVENT: '' } });
    expect(fs.readFileSync(marker, 'utf8')).toBe('hook-ran\nhook-ran\nhook-ran\n');

    for (const command of await commands(path.join(project, '.claude', 'settings.json'))) {
      execFileSync('sh', ['-c', command], { cwd: project, encoding: 'utf8', env: { ...env, GROK_HOOK_EVENT: '', COPILOT_PROJECT_DIR: project } });
    }
    expect(fs.readFileSync(marker, 'utf8')).toBe('hook-ran\nhook-ran\nhook-ran\n');
  });

  it('skips claude hooks only when the other host has its own teamai hooks', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'host-hooks-'));
    const home = path.join(root, 'home');
    const project = path.join(root, 'project');
    fs.mkdirSync(path.join(home, '.cursor'), { recursive: true });
    fs.mkdirSync(path.join(project, '.cursor'), { recursive: true });
    fs.mkdirSync(path.join(project, '.github', 'hooks'), { recursive: true });
    const cursorHooks = path.join(home, '.cursor', 'hooks.json');
    const projectCursorHooks = path.join(project, '.cursor', 'hooks.json');
    const copilotHooks = path.join(project, '.github', 'hooks', 'teamai.json');
    fs.writeFileSync(cursorHooks, '{"hooks":{"stop":[{"command":"teamai hook-dispatch stop --tool cursor"}]}}');
    fs.writeFileSync(projectCursorHooks, '{"hooks":{"stop":[{"command":"teamai hook-dispatch stop --tool cursor"}]}}');
    fs.writeFileSync(copilotHooks, '{"version":1,"hooks":{"sessionStart":[{"type":"command","bash":"teamai hook-dispatch session-start --tool copilot"}]}}');

    const bare = path.join(root, 'bare-home');
    fs.mkdirSync(bare);
    expect(claudeHookRunsInAnotherHost('claude', { CURSOR_VERSION: '1.2.3', HOME: bare })).toBe(false);
    expect(claudeHookRunsInAnotherHost('claude', { CURSOR_VERSION: '1.2.3', HOME: home })).toBe(true);
    expect(claudeHookRunsInAnotherHost('claude', { CURSOR_VERSION: '1.2.3', HOME: bare, CURSOR_PROJECT_DIR: project })).toBe(true);
    expect(claudeHookRunsInAnotherHost('claude', { COPILOT_PROJECT_DIR: project, COPILOT_CLI: '1' })).toBe(true);
    // A claude session started from Copilot's bash tool: COPILOT_CLI only.
    expect(claudeHookRunsInAnotherHost('claude', { COPILOT_CLI: '1', HOME: home })).toBe(false);
    expect(claudeHookRunsInAnotherHost('claude', { COPILOT_PROJECT_DIR: project, HOME: home })).toBe(true);
    fs.writeFileSync(copilotHooks, '{}');
    expect(claudeHookRunsInAnotherHost('claude', { COPILOT_PROJECT_DIR: project })).toBe(false);
    fs.writeFileSync(copilotHooks, '{"version":1,"hooks":{"sessionStart":[{"type":"command","bash":"teamai hook-dispatch session-start --tool copilot"}]}}');
    expect(claudeHookRunsInAnotherHost('claude', {})).toBe(false);
    expect(claudeHookRunsInAnotherHost('claude', { CURSOR_VERSION: '', COPILOT_PROJECT_DIR: '', HOME: home })).toBe(false);
    expect(claudeHookRunsInAnotherHost('cursor', { CURSOR_VERSION: '1.2.3', HOME: home })).toBe(false);
    expect(claudeHookRunsInAnotherHost('copilot', { COPILOT_PROJECT_DIR: project })).toBe(false);

    const grokHooks = path.join(home, '.grok', 'hooks', 'teamai.json');
    const projectGrokHooks = path.join(project, '.grok', 'hooks', 'teamai.json');
    fs.mkdirSync(path.dirname(grokHooks), { recursive: true });
    fs.mkdirSync(path.dirname(projectGrokHooks), { recursive: true });
    const { builtinHookDefs } = await import('../builtin-hooks.js');
    const grokBuiltinFile = (event: 'Stop' | 'SessionStart'): string => JSON.stringify({
      hooks: { [event]: [{ hooks: [{ type: 'command', command: builtinHookDefs('grok').find((def) => def.event === event)?.command }] }] },
    });
    const stopTarget = builtinHookDefs('grok').find((def) => def.event === 'Stop')?.command;
    const report = (type: 'user' | 'project', projectTrusted: boolean, extra = {}) => JSON.stringify({
      projectTrusted,
      hooks: [{
        hookType: 'command', event: 'stop', target: stopTarget, matcher: null, ...extra,
        source: { type, path: path.dirname(type === 'user' ? grokHooks : projectGrokHooks) },
      }],
    });

    fs.writeFileSync(grokHooks, grokBuiltinFile('Stop'));
    fs.writeFileSync(projectGrokHooks, grokBuiltinFile('Stop'));
    // A compatible copy only steps aside for a matching native command in Grok's loader report.
    const stop = { event: 'stop', matcher: '*' };
    const grokEnv = { GROK_HOOK_EVENT: 'stop', GROK_WORKSPACE_ROOT: project, HOME: home };
    const projectOnly = { ...grokEnv, HOME: bare };

    mockGrokInspect.mockReturnValue(report('project', false));
    expect(claudeHookRunsInAnotherHost('claude', projectOnly, true, undefined, stop)).toBe(false);
    mockGrokInspect.mockReturnValue(report('project', true));
    expect(claudeHookRunsInAnotherHost('claude', projectOnly, true, undefined, stop)).toBe(true);
    mockGrokInspect.mockReturnValue(report('project', true, {
      source: { type: 'project', path: `${path.dirname(projectGrokHooks)}${path.sep}` },
    }));
    expect(claudeHookRunsInAnotherHost('claude', projectOnly, true, undefined, stop)).toBe(true);
    const linkedProject = path.join(root, 'project-link');
    fs.symlinkSync(project, linkedProject, 'dir');
    mockGrokInspect.mockReturnValue(report('project', true, {
      source: { type: 'project', path: fs.realpathSync.native(path.dirname(projectGrokHooks)) },
    }));
    expect(claudeHookRunsInAnotherHost('claude', { ...projectOnly, GROK_WORKSPACE_ROOT: linkedProject }, true, undefined, stop)).toBe(true);
    mockGrokInspect.mockReturnValue(report('project', false, {
      source: { type: 'project', path: fs.realpathSync.native(path.dirname(projectGrokHooks)) },
    }));
    expect(claudeHookRunsInAnotherHost('claude', { ...projectOnly, GROK_WORKSPACE_ROOT: linkedProject }, true, undefined, stop)).toBe(false);
    mockGrokInspect.mockReturnValue(report('project', true, { matcher: 'Other' }));
    expect(claudeHookRunsInAnotherHost('claude', projectOnly, true, undefined, stop)).toBe(false);
    mockGrokInspect.mockReturnValue(report('project', true, { target: 'echo different' }));
    expect(claudeHookRunsInAnotherHost('claude', projectOnly, true, undefined, stop)).toBe(false);
    mockGrokInspect.mockReturnValue(report('user', false));
    expect(claudeHookRunsInAnotherHost('claude', grokEnv, true, undefined, stop)).toBe(true);
    expect(claudeHookRunsInAnotherHost('claude', { ...projectOnly, GROK_HOME: path.join(home, '.grok') }, true, undefined, stop)).toBe(true);
    expect(claudeHookRunsInAnotherHost('cursor', { ...grokEnv, CURSOR_PROJECT_DIR: project }, true, undefined, stop)).toBe(true);
    expect(claudeHookRunsInAnotherHost('cursor', grokEnv, true, undefined, stop)).toBe(false);
    for (const other of ['grok', 'git', 'copilot', 'codex']) {
      expect(claudeHookRunsInAnotherHost(other, grokEnv, true, undefined, stop)).toBe(false);
    }
    mockGrokInspect.mockReturnValue(report('user', false, { disabled: true }));
    expect(claudeHookRunsInAnotherHost('claude', { ...grokEnv, CURSOR_VERSION: '1.2.3' }, true, undefined, stop)).toBe(false);
    mockGrokInspect.mockReturnValue('broken JSON');
    expect(claudeHookRunsInAnotherHost('claude', grokEnv, true, undefined, stop)).toBe(false);
    mockGrokInspect.mockImplementationOnce(() => { throw new Error('grok not available'); });
    expect(claudeHookRunsInAnotherHost('claude', grokEnv, true, undefined, stop)).toBe(false);
    mockGrokInspect.mockReturnValue(report('user', false));
    fs.writeFileSync(path.join(home, '.grok', 'disabled-hooks'), 'some-disabled-hook\n');
    expect(claudeHookRunsInAnotherHost('claude', grokEnv, true, undefined, stop)).toBe(false);
    fs.rmSync(path.join(home, '.grok', 'disabled-hooks'));
    expect(claudeHookRunsInAnotherHost('claude', { GROK_HOOK_EVENT: ' ', HOME: home }, true, undefined, stop)).toBe(false);
    // A built-in steps aside only for the Grok built-in of its own event and matcher: a Stop entry is no replacement for a
    // SessionStart or a PostToolUse one.
    expect(claudeHookRunsInAnotherHost('claude', { GROK_HOOK_EVENT: 'stop', HOME: home }, true, undefined, { event: 'session-start', matcher: '*' })).toBe(false);
    expect(claudeHookRunsInAnotherHost('claude', { GROK_HOOK_EVENT: 'stop', HOME: home }, true, undefined, { event: 'post-tool-use', matcher: 'Bash' })).toBe(false);
    fs.writeFileSync(grokHooks, '{}');
    expect(claudeHookRunsInAnotherHost('claude', { GROK_HOOK_EVENT: 'stop', HOME: home, GROK_HOME: path.join(home, '.grok') })).toBe(false);
    fs.writeFileSync(grokHooks, grokBuiltinFile('Stop'));

    const runPrefix = (extra: NodeJS.ProcessEnv, event?: string, matcher?: string): string => execFileSync(
      'sh',
      ['-c', `${claudeHookOtherHostSkip(event, matcher, 'echo RAN', 'linux')}echo RAN`],
      { env: { PATH: process.env.PATH ?? '', HOME: bare, ...extra }, encoding: 'utf8' },
    );
    expect(runPrefix({ CURSOR_VERSION: '1.2.3' }, 'Stop')).toBe('RAN\n');
    expect(runPrefix({ CURSOR_VERSION: '1.2.3', HOME: home }, 'Stop')).toBe('');
    expect(runPrefix({ CURSOR_VERSION: '1.2.3', CURSOR_PROJECT_DIR: project }, 'Stop')).toBe('');
    expect(runPrefix({ GROK_HOOK_EVENT: 'stop' }, 'Stop')).toBe('RAN\n');
    // A native Stop hook is not a replacement for another command or for PreToolUse.
    expect(runPrefix({ GROK_HOOK_EVENT: 'stop', HOME: home }, 'Stop')).toBe('RAN\n');
    expect(runPrefix({ GROK_HOOK_EVENT: 'PreToolUse', HOME: home }, 'PreToolUse')).toBe('RAN\n');
    expect(runPrefix({ GROK_HOOK_EVENT: 'stop', GROK_WORKSPACE_ROOT: project }, 'Stop')).toBe('RAN\n');
    expect(runPrefix({ GROK_HOOK_EVENT: 'stop', CURSOR_VERSION: '1.2.3', HOME: home }, 'Stop')).toBe('RAN\n');
    // Copilot runs the team command itself only when the project's hook file delivers it.
    expect(runPrefix({ COPILOT_PROJECT_DIR: project }, 'Stop')).toBe('RAN\n');
    const builtinCopilotHooks = fs.readFileSync(copilotHooks, 'utf8');
    // Only the same command for the same Copilot event and matcher replaces the Claude copy.
    const rows: Array<[string | undefined, string | undefined, string, string]> = [
      ['Stop', undefined, '{"Stop":[{"type":"command","bash":"echo RAN"}]}', ''],
      ['Stop', '*', '{"Stop":[{"type":"command","command":"echo RAN"}]}', ''],
      ['Stop', undefined, '{"SessionStart":[{"type":"command","bash":"echo RAN"}]}', 'RAN\n'],
      ['Stop', undefined, '{"Stop":[{"type":"command","bash":"echo RAN","matcher":"Bash"}]}', 'RAN\n'],
      ['PostToolUse', 'Bash', '{"PostToolUse":[{"type":"command","bash":"echo RAN","matcher":"Bash"}]}', ''],
      ['PostToolUse', 'Bash', '{"PostToolUse":[{"type":"command","bash":"echo RAN","matcher":"Edit"}]}', 'RAN\n'],
      ['PostToolUse', 'Bash', '{"PostToolUse":[{"type":"command","bash":"echo RAN"}]}', 'RAN\n'],
      [undefined, undefined, '{"Stop":[{"type":"command","bash":"echo RAN"}]}', 'RAN\n'],
    ];
    for (const [event, matcher, hooks, output] of rows) {
      fs.writeFileSync(copilotHooks, `{"version":1,"hooks":${hooks}}`);
      expect(runPrefix({ COPILOT_PROJECT_DIR: project }, event, matcher), `${event} ${matcher} ${hooks}`).toBe(output);
    }
    fs.writeFileSync(copilotHooks, builtinCopilotHooks);
    expect(runPrefix({ COPILOT_CLI: '1' }, 'Stop')).toBe('RAN\n');
    expect(runPrefix({}, 'Stop')).toBe('RAN\n');

    const previousCursor = process.env.CURSOR_VERSION;
    const previousProjectDir = process.env.CURSOR_PROJECT_DIR;
    const previousCopilotDir = process.env.COPILOT_PROJECT_DIR;
    const previousCopilotCli = process.env.COPILOT_CLI;
    const previousHome = process.env.HOME;
    const stdinFile = path.join(os.tmpdir(), `host-hook-${process.pid}-${Date.now()}.json`);
    fs.writeFileSync(stdinFile, JSON.stringify({ hook_event_name: 'Stop', session_id: 's', cwd: process.cwd() }));
    const child = {
      on: vi.fn(),
      stdin: { on: vi.fn(), end: vi.fn((_: string, done: () => void) => done()) },
      unref: vi.fn(),
    };
    mockDispatcher.dispatch.mockClear();
    mockSpawn.mockClear();
    mockSpawn.mockReturnValue(child);
    delete process.env.COPILOT_CLI;
    delete process.env.CURSOR_PROJECT_DIR;
    try {
      process.env.HOME = home;
      process.env.CURSOR_VERSION = '1.2.3';
      delete process.env.COPILOT_PROJECT_DIR;
      await hookDispatchCli('stop', 'claude', '*');
      expect(mockDispatcher.dispatch).not.toHaveBeenCalled();

      process.env.HOME = bare;
      await hookDispatchCli('stop', 'claude', '*', { stdinFile });
      expect(mockDispatcher.dispatch).toHaveBeenCalledTimes(1);

      mockDispatcher.dispatch.mockClear();
      delete process.env.CURSOR_VERSION;
      process.env.COPILOT_PROJECT_DIR = project;
      await hookDispatchCli('stop', 'claude', '*');
      expect(mockDispatcher.dispatch).not.toHaveBeenCalled();

      fs.writeFileSync(copilotHooks, '{}');
      await hookDispatchCli('stop', 'claude', '*', { stdinFile });
      expect(mockDispatcher.dispatch).toHaveBeenCalledTimes(1);

      mockDispatcher.dispatch.mockClear();
      delete process.env.COPILOT_PROJECT_DIR;
      process.env.COPILOT_CLI = '1';
      await hookDispatchCli('stop', 'claude', '*', { stdinFile });
      expect(mockDispatcher.dispatch).toHaveBeenCalledTimes(1);

      mockDispatcher.dispatch.mockClear();
      fs.writeFileSync(copilotHooks, '{"version":1,"hooks":{"sessionStart":[{"type":"command","bash":"teamai hook-dispatch session-start --tool copilot"}]}}');
      process.env.COPILOT_PROJECT_DIR = project;
      await reconcileHooks(path.join(bare, '.copilot', 'hooks', 'teamai.json'), 'copilot');
      await hookDispatchCli('stop', 'copilot', '*', { stdinFile });
      expect(mockDispatcher.dispatch).toHaveBeenCalledTimes(1);

      // A Grok built-in of another event is no replacement: only its own event and matcher makes the copy step aside.
      mockDispatcher.dispatch.mockClear();
      delete process.env.COPILOT_PROJECT_DIR;
      process.env.HOME = home;
      process.env.GROK_HOOK_EVENT = 'stop';
      process.env.GROK_WORKSPACE_ROOT = project;
      await hookDispatchCli('stop', 'claude', '*', { stdinFile });
      expect(mockDispatcher.dispatch).not.toHaveBeenCalled();
      fs.writeFileSync(grokHooks, grokBuiltinFile('SessionStart'));
      await hookDispatchCli('stop', 'claude', '*', { stdinFile });
      expect(mockDispatcher.dispatch).toHaveBeenCalledTimes(1);
    } finally {
      fs.rmSync(stdinFile, { force: true });
      fs.rmSync(root, { recursive: true, force: true });
      delete process.env.GROK_HOOK_EVENT;
      delete process.env.GROK_WORKSPACE_ROOT;
      if (previousCursor === undefined) delete process.env.CURSOR_VERSION;
      else process.env.CURSOR_VERSION = previousCursor;
      if (previousProjectDir === undefined) delete process.env.CURSOR_PROJECT_DIR;
      else process.env.CURSOR_PROJECT_DIR = previousProjectDir;
      if (previousCopilotDir === undefined) delete process.env.COPILOT_PROJECT_DIR;
      else process.env.COPILOT_PROJECT_DIR = previousCopilotDir;
      if (previousCopilotCli === undefined) delete process.env.COPILOT_CLI;
      else process.env.COPILOT_CLI = previousCopilotCli;
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
    }
  });

  it('skips Grok\'s foreground Stop reply when the session is already closing', async () => {
    const stdinFile = path.join(os.tmpdir(), `grok-stop-${process.pid}-${Date.now()}.json`);
    const child = {
      on: vi.fn(),
      stdin: { on: vi.fn(), end: vi.fn((_: string, done: () => void) => done()) },
      unref: vi.fn(),
    };
    mockSpawn.mockReturnValue(child);
    mockDispatcher.dispatch.mockClear();
    mockSpawn.mockClear();
    try {
      for (const reason of ['channel_closed', 'shutdown']) {
        fs.writeFileSync(stdinFile, JSON.stringify({ reason, session_id: 's', cwd: os.tmpdir() }));
        mockDispatcher.dispatch.mockClear();
        await hookDispatchCli('stop', 'grok', '*', { stdinFile });
        expect(mockDispatcher.dispatch, reason).not.toHaveBeenCalled();
      }

      fs.writeFileSync(stdinFile, JSON.stringify({ reason: 'end_turn', session_id: 's', cwd: os.tmpdir() }));
      await hookDispatchCli('stop', 'grok', '*', { stdinFile });
      expect(mockDispatcher.dispatch).toHaveBeenCalled();
    } finally {
      fs.rmSync(stdinFile, { force: true });
    }
  });

  it('steps Claude aside only for a Copilot hook file Copilot loads and runs', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'host-hooks-active-'));
    const project = path.join(root, 'project');
    const copilotHome = path.join(root, 'copilot');
    const projectFile = path.join(project, '.github', 'hooks', 'teamai.json');
    const globalFile = path.join(copilotHome, 'hooks', 'teamai.json');
    fs.mkdirSync(path.dirname(projectFile), { recursive: true });
    fs.mkdirSync(path.dirname(globalFile), { recursive: true });
    const file = (entry: object, extra: object = {}) => JSON.stringify({ version: 1, ...extra, hooks: { Stop: [entry] } });
    const builtin = { type: 'command', bash: 'teamai hook-dispatch stop --tool copilot' };
    const team = { type: 'command', bash: 'echo RAN' };
    // [case, builtin file, team file, Copilot runs it]
    const rows: Array<[string, string, string, boolean]> = [
      ['active', file(builtin), file(team), true],
      ['powershell only', file({ type: 'command', powershell: builtin.bash }), file({ type: 'command', powershell: 'echo RAN' }), true],
      ['disableAllHooks', file(builtin, { disableAllHooks: true }), file(team, { disableAllHooks: true }), false],
      ['malformed', `${file(builtin)},`, `${file(team)},`, false],
      ['no version', JSON.stringify({ hooks: { Stop: [builtin] } }), JSON.stringify({ hooks: { Stop: [team] } }), false],
      ['version 2', file(builtin, { version: 2 }), file(team, { version: 2 }), false],
      ['entry not a command', file({ ...builtin, type: 'prompt' }), file({ ...team, type: 'prompt' }), false],
    ];
    const env = { COPILOT_PROJECT_DIR: project, COPILOT_HOME: copilotHome, HOME: root };
    const guard = (): string => execFileSync('sh', ['-c', `${claudeHookOtherHostSkip('Stop', undefined, 'echo RAN', 'linux')}echo RAN`],
      { env: { PATH: process.env.PATH ?? '', ...env }, encoding: 'utf8' });
    try {
      for (const [name, builtinFile, teamFile, runs] of rows) {
        fs.writeFileSync(projectFile, builtinFile);
        expect(claudeHookRunsInAnotherHost('claude', env, false), `project, self mode: ${name}`).toBe(runs);
        expect(claudeHookRunsInAnotherHost('claude', env, true), `project: ${name}`).toBe(runs);
        fs.rmSync(projectFile);
        fs.writeFileSync(globalFile, builtinFile);
        expect(claudeHookRunsInAnotherHost('claude', env, true), `global: ${name}`).toBe(runs);
        expect(claudeHookRunsInAnotherHost('claude', env, false), `global, self mode: ${name}`).toBe(false);
        fs.rmSync(globalFile);
        fs.writeFileSync(projectFile, teamFile);
        expect(guard(), `team guard: ${name}`).toBe(runs ? '' : 'RAN\n');
        fs.rmSync(projectFile);
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it.each(['linux', 'win32'] as const)('starts the background pass hidden on %s when the payload cwd no longer exists', async (platform) => {
    const platformSpy = vi.spyOn(process, 'platform', 'get').mockReturnValue(platform);
    // spawn() fails on a missing cwd, and that error is swallowed: no background
    // handler (session-start pull, webhook, update check) would run at all.
    const stdinFile = path.join(os.tmpdir(), `gone-cwd-hook-${process.pid}-${Date.now()}.json`);
    const gone = path.join(os.tmpdir(), `teamai-deleted-worktree-${process.pid}-${Date.now()}`);
    fs.writeFileSync(stdinFile, JSON.stringify({ hook_event_name: 'Stop', session_id: 's', cwd: gone }));
    const originalCwd = process.cwd();
    mockSpawn.mockClear();
    mockSpawn.mockReturnValue({
      on: vi.fn(),
      stdin: { on: vi.fn(), end: vi.fn((_: string, done: () => void) => done()) },
      unref: vi.fn(),
    });
    if (platform === 'win32') mockSpawn.mockReturnValueOnce(fakePowerShell(3, undefined, 'ReturnValue=21'));

    try {
      await hookDispatchCli('stop', 'claude', '*', { stdinFile });
      expect(mockSpawn).toHaveBeenCalledTimes(platform === 'win32' ? 2 : 1);
      const plainOptions = mockSpawn.mock.calls.at(-1)![2];
      expect(plainOptions).toMatchObject({ detached: platform !== 'win32', windowsHide: true });
      // The same fallback the Windows WMI launch uses: a directory that exists
      // and belongs to no project, so a handler still reading the process cwd
      // (the session-start pull) cannot land in the launcher's project.
      expect(plainOptions).toMatchObject({ cwd: os.tmpdir() });
    } finally {
      platformSpy.mockRestore();
      process.chdir(originalCwd);
      fs.rmSync(stdinFile, { force: true });
    }
  });

  it.each([
    ['forwards the workflow launch its environment carries', { TEAMAI_LAUNCHED_BY: 'workflow', TEAMAI_LAUNCHED_TOOL: 'claude', TEAMAI_LAUNCHED_CHECKOUT: 'checkout-1' }],
    ['drops a workflow launch only the host payload names', {}],
  ])('%s to the detached pull (#1176)', async (_case, env) => {
    const stdinFile = path.join(os.tmpdir(), `launch-hook-${process.pid}-${Date.now()}.json`);
    const sent = { TEAMAI_LAUNCHED_BY: 'workflow', TEAMAI_LAUNCHED_TOOL: 'claude', TEAMAI_LAUNCHED_CHECKOUT: 'from-host' };
    fs.writeFileSync(stdinFile, JSON.stringify({ hook_event_name: 'SessionStart', session_id: 's', cwd: process.cwd(), teamai_launch: sent }));
    let detachedPayload = '';
    mockSpawn.mockReturnValue({
      on: vi.fn(),
      stdin: { on: vi.fn(), end: vi.fn((raw: string, done: () => void) => {
        detachedPayload = raw;
        done();
      }) },
      unref: vi.fn(),
    });
    const saved = { ...process.env };
    Object.assign(process.env, env);

    try {
      await hookDispatchCli('session-start', 'codex', '*', { stdinFile });
      // null: this process carries no launch, so the child must not read one from its own environment either.
      expect(JSON.parse(detachedPayload).teamai_launch).toEqual('TEAMAI_LAUNCHED_BY' in env ? env : null);
    } finally {
      for (const key of Object.keys(env)) {
        if (saved[key] === undefined) delete process.env[key];
        else process.env[key] = saved[key];
      }
      fs.rmSync(stdinFile, { force: true });
    }
  });

  it.each([
    [{ CI: 'true', TEAMAI_WORKFLOW_ATTEMPT: 'r0123456789abcdef/a0000000a' }, { runMode: 'unattended', launchedBy: 'workflow' }],
    [{}, { runMode: 'attended' }],
  ])('forwards the run mode and launcher of %o to the detached pass, never the ones the host payload names (#1384)', async (env, forwarded) => {
    const stdinFile = path.join(os.tmpdir(), `run-hook-${process.pid}-${Date.now()}.json`);
    fs.writeFileSync(stdinFile, JSON.stringify({ hook_event_name: 'Stop', session_id: 's', cwd: process.cwd(), teamai_run: { runMode: 'unattended', launchedBy: 'host' } }));
    let detachedPayload = '';
    mockSpawn.mockReturnValue({
      on: vi.fn(),
      stdin: { on: vi.fn(), end: vi.fn((raw: string, done: () => void) => {
        detachedPayload = raw;
        done();
      }) },
      unref: vi.fn(),
    });
    for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);

    try {
      await hookDispatchCli('stop', 'claude', '*', { stdinFile });
      expect(JSON.parse(detachedPayload).teamai_run).toEqual(forwarded);
    } finally {
      vi.unstubAllEnvs();
      fs.rmSync(stdinFile, { force: true });
    }
  });

  // The fast path forwards the host's payload as it came (#1788); the POSIX child inherits the session's environment.
  it('reads the run and the launch from its own environment in a background pass whose payload forwards neither', async () => {
    const stdinFile = path.join(os.tmpdir(), `fast-hook-${process.pid}-${Date.now()}.json`);
    fs.writeFileSync(stdinFile, JSON.stringify({ hook_event_name: 'PostToolUse', session_id: 's', cwd: process.cwd(), tool_name: 'Read' }));
    const launch = { TEAMAI_LAUNCHED_BY: 'workflow', TEAMAI_LAUNCHED_TOOL: 'claude', TEAMAI_LAUNCHED_CHECKOUT: 'checkout-1' };
    // An HTTP enrolment keeps the pass running where its cwd has no teamai scope; the dispatcher here contacts nothing.
    for (const [key, value] of Object.entries({ CI: 'true', TEAMAI_HTTP_ENDPOINT: 'http://127.0.0.1:9', ...launch })) vi.stubEnv(key, value);
    mockDispatcher.dispatch.mockClear();

    try {
      await hookDispatchCli('post-tool-use', 'claude', '*', { stdinFile, bgOnly: true });
      expect(mockDispatcher.dispatch).toHaveBeenCalledWith('post-tool-use', '*', expect.objectContaining({
        teamai_run: { runMode: 'unattended', launchedBy: 'workflow' },
        teamai_launch: launch,
      }), 'claude', 'background');
    } finally {
      vi.unstubAllEnvs();
      fs.rmSync(stdinFile, { force: true });
    }
  });

  it.each([
    { tool: 'claude', platform: 'claude-code', withCwd: true },
    { tool: 'codebuddy', platform: 'codebuddy', withCwd: false },
  ])('captures $tool before the detached pull starts (payload cwd: $withCwd)', async ({ tool, platform, withCwd }) => {
    const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'capture-hook-')));
    const team = path.join(root, 'team');
    const project = path.join(root, 'project');
    initRepo(team);
    initRepo(project);
    commitFile(project, 'README.md');
    const skillText = '---\nname: review\ndescription: Review a change\n---\nCheck the diff.\n';
    const rev = commitFile(team, 'skills/review/SKILL.md', skillText);
    const skill = path.join(project, '.agents', 'skills', 'review', 'SKILL.md');
    fs.mkdirSync(path.dirname(skill), { recursive: true });
    fs.writeFileSync(skill, skillText);
    const config: LocalConfig = {
      repo: { localPath: team, remote: 'local', kind: 'git' },
      username: 'tester', scope: 'project', additionalRoles: [], projectRoot: project, dataHome: path.join(root, 'data'),
    };
    await recordDelivery(config, { rev, targets: [tool], files: [skill] });
    const stdinFile = path.join(root, 'payload.json');
    const dir = withCwd ? project : undefined;
    fs.writeFileSync(stdinFile, JSON.stringify({ hook_event_name: 'SessionStart', session_id: 'c1', cwd: dir, source: 'startup', teamai_capture: 'from-host' }));
    const resolveConfig = vi.spyOn(await import('../dashboard-collector.js'), 'resolveHookScopeFor').mockResolvedValue({ config, dir });
    const capturesDir = path.join(root, 'data', 'sessions', 'captures', platform, 'c1');
    let detachedPayload = '';
    let capturedFirst: string[] = [];
    mockSpawn.mockImplementation(() => {
      capturedFirst = fs.existsSync(capturesDir) ? fs.readdirSync(capturesDir) : [];
      return { on: vi.fn(), stdin: { on: vi.fn(), end: vi.fn((raw: string, done: () => void) => { detachedPayload = raw; done(); }) }, unref: vi.fn() };
    });
    if (process.platform === 'win32') mockSpawn.mockReturnValueOnce(fakePowerShell(3, undefined, 'ReturnValue=21'));
    const originalCwd = process.cwd();
    vi.stubEnv('HOME', path.join(root, 'home'));
    vi.stubEnv('TEAMAI_LAUNCHED_BY', undefined);
    vi.stubEnv('TEAMAI_WORKFLOW_ATTEMPT', undefined);

    try {
      if (!withCwd) process.chdir(project);
      await hookDispatchCli('session-start', tool, '*', { stdinFile });
      const forwarded = JSON.parse(detachedPayload);
      expect(capturedFirst).toEqual([`${forwarded.teamai_capture}.json`]);
      const capture = JSON.parse(fs.readFileSync(path.join(capturesDir, capturedFirst[0] ?? ''), 'utf8'));
      expect(capture).toMatchObject({
        agent: { team: { revision: rev, localChanges: false } },
        teamSkills: { review: [skill] },
        teamSkillInfo: { review: { description: 'Review a change' } },
      });
      expect(forwarded.cwd).toBe(project);
      expect(forwarded.teamai_git_at_start).toEqual({ head: capture.agent.project.commit, dirty: capture.agent.project.dirty });
    } finally {
      process.chdir(originalCwd);
      vi.unstubAllEnvs();
      resolveConfig.mockRestore();
      mockSpawn.mockReset();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('passes a path-free fallback session ID to a Copilot detached handler', async () => {
    const stdinFile = path.join(os.tmpdir(), `copilot-hook-${process.pid}-${Date.now()}.json`);
    const cwd = process.cwd();
    const previousClaudeId = process.env.CLAUDE_SESSION_ID;
    delete process.env.CLAUDE_SESSION_ID;
    fs.writeFileSync(stdinFile, JSON.stringify({
      hook_event_name: 'SessionStart', cwd,
    }));
    let detachedPayload = '';
    const child = {
      on: vi.fn(),
      stdin: { on: vi.fn(), end: vi.fn((raw: string, done: () => void) => {
        detachedPayload = raw;
        done();
      }) },
      unref: vi.fn(),
    };
    mockSpawn.mockReturnValue(child);

    const previousCopilotHome = process.env.COPILOT_HOME;
    process.env.COPILOT_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'copilot-home-'));
    await reconcileHooks(path.join(process.env.COPILOT_HOME, 'hooks', 'teamai.json'), 'copilot');
    try {
      await hookDispatchCli('session-start', 'copilot', '*', { stdinFile });
      expect(mockSpawn).toHaveBeenCalled();
      expect(JSON.parse(detachedPayload).session_id).toMatch(/^pid-\d+$/);
      expect(JSON.parse(detachedPayload).session_id).not.toContain(cwd);
    } finally {
      fs.rmSync(stdinFile, { force: true });
      fs.rmSync(process.env.COPILOT_HOME, { recursive: true, force: true });
      if (previousCopilotHome === undefined) delete process.env.COPILOT_HOME;
      else process.env.COPILOT_HOME = previousCopilotHome;
      if (previousClaudeId === undefined) delete process.env.CLAUDE_SESSION_ID;
      else process.env.CLAUDE_SESSION_ID = previousClaudeId;
    }
  });
});

describe('parseStdin', () => {
  it('degrades malformed JSON to an empty object instead of null', () => {
    // RED BASELINE: before the fix this returns null (short-circuiting all
    // dispatch). After the fix it degrades to {} so non-stdin-dependent
    // background handlers still run, and records diagnostics to debug.log.
    const result = parseStdin('{broken', 'stop');
    expect(result).not.toBeNull();
    expect(result).toBeTypeOf('object');
    expect(result.hook_event_name).toBe('Stop');
  });

  it('never writes malformed hook body fragments to debug logs', () => {
    const secret = 'ghp_sensitive_hook_fragment';
    parseStdin(`{"prompt":"${secret}`, 'user-prompt-submit');

    const debugOutput = vi.mocked(log.debug).mock.calls.flat().join('\n');
    expect(debugOutput).toContain('failed to parse STDIN JSON');
    expect(debugOutput).not.toContain(secret);
    expect(debugOutput).not.toContain('body=');
  });

  it('returns an empty object (plus event name) for blank STDIN', () => {
    const result = parseStdin('', 'stop');
    expect(result).toEqual({ hook_event_name: 'Stop' });
  });

  it('parses well-formed JSON and keeps its fields (regression)', () => {
    const result = parseStdin('{"transcript_path":"/x"}', 'stop');
    expect(result.transcript_path).toBe('/x');
    expect(result.hook_event_name).toBe('Stop');
  });

  it('maps lower-case event aliases to their canonical hook names', () => {
    const result = parseStdin('', 'session-start');
    expect(result.hook_event_name).toBe('SessionStart');
  });

  it('maps the Copilot lifecycle alias to SessionEnd', () => {
    const result = parseStdin('', 'session-end');
    expect(result.hook_event_name).toBe('SessionEnd');
  });

  it('degrades JSON `null` to {} instead of throwing', () => {
    // RED BASELINE: before the fix, JSON.parse('null') returns null, and the
    // subsequent `stdin.hook_event_name` access throws TypeError in ESM strict
    // mode, short-circuiting all dispatch (the very failure mode the original
    // malformed-JSON fix was meant to prevent).
    const result = parseStdin('null', 'stop');
    expect(Array.isArray(result)).toBe(false);
    expect(result.hook_event_name).toBe('Stop');
  });

  it('degrades JSON number to {} instead of throwing', () => {
    // RED BASELINE: before the fix, JSON.parse('123') returns 123, and
    // assigning a property on a number primitive throws TypeError in ESM
    // strict mode.
    const result = parseStdin('123', 'stop');
    expect(Array.isArray(result)).toBe(false);
    expect(result.hook_event_name).toBe('Stop');
  });

  it('degrades JSON array to a plain object (arrays are not records)', () => {
    // RED BASELINE: before the fix, JSON.parse('[1,2]') returns an array,
    // which is typeof 'object' but not a plain record — downstream handlers
    // indexing string keys would misbehave.
    const result = parseStdin('[1,2]', 'stop');
    expect(Array.isArray(result)).toBe(false);
    expect(result).toEqual({ hook_event_name: 'Stop' });
  });

  it('salvages identity fields from a payload mangled at its multi-byte section', () => {
    // Simulates the Windows VBS launcher's ANSI-codepage round trip: the UTF-8
    // payload breaks at the first multi-byte sequence (quote swallowed, tail
    // lost), but the ASCII head is intact. The degraded dispatch must still be
    // linked to the right session and tool.
    const mangled =
      '{"cwd":"D:\\\\proj","hookEventName":"PostToolUse","sessionId":"sess_abc-123"' +
      ',"toolName":"Bash","tool_response":{"content":"经验';
    const result = parseStdin(mangled, 'post-tool-use');
    expect(result.sessionId).toBe('sess_abc-123');
    expect(result.toolName).toBe('Bash');
    expect(result.cwd).toBe('D:\\proj');
    expect(result.hook_event_name).toBe('PostToolUse');
  });

  it('skips salvage fields whose value itself was truncated mid-string', () => {
    // The quote that closes transcript_path was swallowed by the codepage
    // round trip, so no intact value exists — the field must be absent rather
    // than garbage.
    const mangled = '{"sessionId":"sess_ok","transcript_path":"C:\\\\logs\\u4e2d';
    const result = parseStdin(mangled, 'stop');
    expect(result.sessionId).toBe('sess_ok');
    expect(result.transcript_path).toBeUndefined();
    expect(result.hook_event_name).toBe('Stop');
  });
});
/** A child that reports the given outcome once its listeners are attached. */
function fakePowerShell(code: number | null, error?: Error, output = '') {
  const handlers = new Map<string, ((...args: unknown[]) => void)[]>();
  let scheduled = false;
  const fire = (event: string, arg: unknown) => handlers.get(event)?.forEach((cb) => cb(arg));
  const stream = {
    on(event: string, cb: (chunk: Buffer) => void) {
      if (event === 'data' && output) setTimeout(() => cb(Buffer.from(output)), 0);
      return stream;
    },
  };
  const child = {
    stdout: stream,
    stderr: stream,
    on(event: string, cb: (...args: unknown[]) => void) {
      handlers.set(event, [...(handlers.get(event) ?? []), cb]);
      if (!scheduled) {
        scheduled = true;
        setTimeout(() => (error ? fire('error', error) : fire('close', code)), 5);
      }
      return child;
    },
  };
  return child;
}

/** Pull the payload path the helper appended to the WMI command line. */
function payloadFileOf(script: string): string | undefined {
  return /--stdin-file ([^',\s]+)/.exec(script)?.[1];
}

beforeEach(() => {
  mockSpawn.mockReset().mockReturnValue(fakePowerShell(0));
  // keep the shared debug.log free of test noise
  vi.spyOn(log, 'debug').mockImplementation(() => {});
});

/** Payload files this test created, so cleanup never touches anyone else's. */
const createdPayloads: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  for (const f of createdPayloads.splice(0)) fs.rmSync(f, { force: true });
});

describe('sweepStalePayloads', () => {
  let dir: string;
  let stale: string;
  let fresh: string;
  let other: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hook-sweep-'));
    stale = path.join(dir, 'teamai-hook-123-1700000000000.json');
    fresh = path.join(dir, 'teamai-hook-456-1700000000001.json');
    other = path.join(dir, 'settings.json');
    for (const file of [stale, fresh, other]) fs.writeFileSync(file, '{}');
    const anHourAgo = new Date(Date.now() - 60 * 60 * 1000);
    fs.utimesSync(stale, anHourAgo, anHourAgo);
    fs.utimesSync(other, anHourAgo, anHourAgo);
  });

  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('removes payload files no live child can still be reading, and nothing else', () => {
    expect(sweepStalePayloads(dir, Date.now(), 'win32')).toBe(1);

    expect(fs.existsSync(stale)).toBe(false);
    expect(fs.existsSync(fresh)).toBe(true);
    expect(fs.existsSync(other)).toBe(true);
  });

  it('leaves the temp directory alone on a platform whose spawn paths pipe the payload', () => {
    expect(sweepStalePayloads(dir, Date.now(), 'darwin')).toBe(0);
    expect(fs.existsSync(stale)).toBe(true);
  });
});

describe('trySpawnDetachedViaWmi', () => {
  it('creates the child through Win32_Process, hidden, with the payload as a file', async () => {
    await expect(trySpawnDetachedViaWmi(
      'C:\\node\\node.exe',
      ['C:\\cli\\index.js', 'hook-dispatch', '--matcher', 'a b'],
      { cwd: process.cwd(), stdin: '{"session_id":"abc"}', platform: 'win32' },
    )).resolves.toBe(true);

    const [command, argv, options] = mockSpawn.mock.calls[0] as [string, string[], { windowsHide?: boolean }];
    // absolute when the filesystem has one: the hook's PATH is the host's, not ours
    expect(command).toMatch(/powershell\.exe$/);
    expect(options.windowsHide).toBe(true);

    const script = argv[argv.length - 1];
    expect(script).toContain("[wmiclass]'Win32_Process'");
    expect(script).toContain('ShowWindow = [uint16]0');
    expect(script).toContain(`${path.win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'conhost.exe')} --headless`);
    // the command line is one string, so args with spaces are quoted for CreateProcess…
    expect(script).toContain('"a b"');
    // …while the working directory is a plain (PowerShell-literal) path argument
    expect(script).toContain(`'${process.cwd()}'`);

    const file = payloadFileOf(script);
    expect(file).toBeTruthy();
    createdPayloads.push(file!);
    expect(fs.readFileSync(file!, 'utf8')).toBe('{"session_id":"abc"}');
  });

  it('substitutes a working directory when the payload has none', async () => {
    // An empty CurrentDirectory is ReturnValue 21 at the provider, and a
    // session-start payload often carries no cwd at all.
    await expect(trySpawnDetachedViaWmi('node', ['cli.js'], { platform: 'win32' })).resolves.toBe(true);

    const script = (mockSpawn.mock.calls[0][1] as string[]).at(-1)!;
    expect(script).toContain(`'${os.tmpdir()}'`);
  });

  it('reports failure and cleans up when the provider refuses (caller then falls back)', async () => {
    // Exit 3 is the provider refusing the call, which is definitive: no second attempt.
    mockSpawn.mockReturnValue(fakePowerShell(3, undefined, 'ReturnValue=21'));

    await expect(trySpawnDetachedViaWmi('node', ['cli.js'], { platform: 'win32', stdin: '{}' })).resolves.toBe(false);

    expect(mockSpawn).toHaveBeenCalledTimes(1);
    const script = (mockSpawn.mock.calls[0][1] as string[]).at(-1)!;
    const file = payloadFileOf(script);
    expect(file).toBeTruthy();
    createdPayloads.push(file!);
    expect(fs.existsSync(file!)).toBe(false);
  });

  it('retries with the cmdlet form when the script never reached the provider', async () => {
    // No ReturnValue in the output = the accelerator itself was rejected, which
    // is what a locked-down host looks like. The retry succeeds.
    mockSpawn
      .mockReturnValueOnce(fakePowerShell(1, undefined, "'[wmiclass]' is not recognized"))
      .mockReturnValueOnce(fakePowerShell(0));

    await expect(trySpawnDetachedViaWmi('node', ['cli.js'], { platform: 'win32' })).resolves.toBe(true);

    expect(mockSpawn).toHaveBeenCalledTimes(2);
    expect((mockSpawn.mock.calls[1][1] as string[]).at(-1)).toContain('Invoke-CimMethod');
  });

  it('reports failure when PowerShell itself cannot be started', async () => {
    // The realistic shape of a missing binary: an 'error' event, not a throw.
    // Fresh instance per attempt — each one reports its outcome exactly once.
    mockSpawn.mockImplementation(() => fakePowerShell(null, new Error('spawn powershell.exe ENOENT')));

    await expect(trySpawnDetachedViaWmi('node', ['cli.js'], { platform: 'win32' })).resolves.toBe(false);

    expect(mockSpawn).toHaveBeenCalledTimes(2); // both attempts tried
  });
});
