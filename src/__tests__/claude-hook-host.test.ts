import { describe, it, expect } from 'vitest';
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { COPILOT_RUNS_ENTRIES_SOURCE, GROK_COPY_CHECK, claudeHookOtherHostSkip, claudeHookUsesPowerShell, copilotRunsEntries, grokRunsEntries } from '../claude-hook-host.js';
import type { JsonValue } from '@teamai/shared/json';

// The shell guard runs COPILOT_RUNS_ENTRIES_SOURCE; the CLI runs copilotRunsEntries.
const guardRuns = new Function(`return ${COPILOT_RUNS_ENTRIES_SOURCE};`)() as (data: unknown) => unknown;

const hook = (fields: { [key: string]: JsonValue }) => ({ type: 'command', ...fields });

const FILES: Array<[string, JsonValue]> = [
  ['null', null],
  ['a non-object', 'hooks'],
  ['version 2', { version: 2, hooks: { sessionStart: [hook({ bash: 'a' })] } }],
  ['a version string', { version: '1', hooks: { sessionStart: [hook({ bash: 'a' })] } }],
  ['disableAllHooks', { version: 1, disableAllHooks: true, hooks: { sessionStart: [hook({ bash: 'a' })] } }],
  ['no hooks', { version: 1 }],
  ['hooks that are not an object', { version: 1, hooks: 'a' }],
  ['an event that is not an array', { version: 1, hooks: { sessionStart: { bash: 'a' } } }],
  ['a hook that is not a command', { version: 1, hooks: { sessionStart: [{ type: 'prompt', bash: 'a' }] } }],
  ['a null hook', { version: 1, hooks: { sessionStart: [null, hook({ bash: 'a' })] } }],
  ['every command field', { version: 1, hooks: { preToolUse: [hook({ bash: 'b', powershell: 'p', command: 'c', matcher: 'Bash' })] } }],
  ['a non-string command', { version: 1, hooks: { sessionStart: [hook({ bash: 1, command: 'c' })] } }],
  ['a non-string matcher', { version: 1, hooks: { preToolUse: [hook({ bash: 'b', matcher: 5 })] } }],
  ['several events', {
    version: 1,
    hooks: { sessionStart: [hook({ bash: 'a' })], stop: [hook({ command: 'b', matcher: '*' }), hook({ powershell: 'c' })] },
  }],
];

describe('COPILOT_RUNS_ENTRIES_SOURCE', () => {
  it.each(FILES)('reads %s as copilotRunsEntries does', (_name, file) => {
    expect(guardRuns(file)).toEqual(copilotRunsEntries(file));
  });
});

describe('GROK_COPY_CHECK', () => {
  const files: Array<[string, JsonValue]> = [
    ['no matcher', { hooks: { PreToolUse: [{ hooks: [{ command: 'echo RAN' }] }] } }],
    ['a star matcher', { hooks: { PreToolUse: [{ matcher: '*', hooks: [{ command: 'echo RAN' }] }] } }],
    ['a tool matcher', { hooks: { PreToolUse: [{ matcher: 'Edit', hooks: [{ command: 'echo RAN' }] }] } }],
    ['a non-string matcher', { hooks: { PreToolUse: [{ matcher: 5, hooks: [{ command: 'echo RAN' }] }] } }],
    ['an event that is not an array', { hooks: { PreToolUse: { hooks: [{ command: 'echo RAN' }] } } }],
    ['a hook that is not an object', { hooks: { PreToolUse: [{ hooks: ['echo RAN'] }] } }],
    ['no hooks', {}],
    ['not JSON', null],
  ];
  const probes: Array<[string, string, string]> = [
    ['PreToolUse', '', 'echo RAN'], ['PreToolUse', 'Edit', 'echo RAN'], ['PreToolUse', 'Bash', 'echo RAN'],
    ['Stop', '', 'echo RAN'], ['PreToolUse', '', 'echo OTHER'],
  ];
  const key = (event: string, matcher: string, command: string): string => createHash('sha256').update(JSON.stringify([event, matcher, command])).digest('hex');

  it.each(files)('finds in %s what grokRunsEntries finds', (_name, file) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'teamai-hook-grok-'));

    try {
      const hookFile = path.join(dir, 'teamai.json');

      fs.writeFileSync(hookFile, JSON.stringify(file));
      const runs = grokRunsEntries(file);

      for (const [event, matcher, command] of probes) {
        const guard = spawnSync(process.execPath, ['-e', GROK_COPY_CHECK, event, key(event, matcher, command), matcher, hookFile]);
        const expected = runs.some(([runsEvent, runsMatcher, runsCommand]) => [event, matcher, command].join('\0') === [runsEvent, runsMatcher, runsCommand].join('\0'));

        expect(guard.status, `${_name}: ${event} ${matcher} ${command}: ${guard.stderr}`).toBe(expected ? 0 : 1);
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});


describe('claudeHookOtherHostSkip on native Windows shells', () => {
  it('selects the shell Claude will use on Windows', () => {
    expect(claudeHookUsesPowerShell('win32', 'C:/Program Files/Git/bin/bash.exe')).toBe(false);
    expect(claudeHookUsesPowerShell('win32', null)).toBe(true);
    expect(claudeHookUsesPowerShell('linux', null)).toBe(false);
  });

  it('uses PowerShell guards instead of bash syntax for native PowerShell', () => {
    const guard = claudeHookOtherHostSkip('Stop', undefined, 'echo RAN', 'win32', null);
    expect(guard).toContain('$env:CURSOR_VERSION');
    expect(guard).toContain('$env:GROK_HOOK_EVENT');
    expect(guard).toContain('Select-String');
    expect(guard).toContain('-Encoding UTF8');
    expect(guard).not.toContain('grep -q');
    expect(guard).not.toContain('2>/dev/null');
  });

  it('keeps the POSIX guard off Windows', () => {
    const guard = claudeHookOtherHostSkip('Stop', undefined, 'echo RAN', 'linux', null);
    expect(guard).toContain('grep -q');
    expect(guard).toContain('2>/dev/null');
    expect(guard).toContain('$GROK_HOOK_EVENT');
    expect(guard).not.toContain('$env:CURSOR_VERSION');
  });

  const runNativeGuard = (shell: string) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'teamai-hook-powershell-'));
    try {
      const home = path.join(root, 'home');
      const project = path.join(root, 'project');
      fs.mkdirSync(path.join(home, '.cursor'), { recursive: true });
      fs.mkdirSync(path.join(project, '.github', 'hooks'), { recursive: true });
      fs.writeFileSync(path.join(home, '.cursor', 'hooks.json'), JSON.stringify({ hooks: { stop: [{ command: '--tool cursor' }] } }));
      const env = { ...process.env, HOME: home, USERPROFILE: home, CURSOR_VERSION: '1', COPILOT_PROJECT_DIR: project };
      const run = (event: string | undefined, extra: Record<string, string> = {}) => execFileSync(shell, ['-NoLogo', '-NoProfile', '-Command', `${claudeHookOtherHostSkip(event, undefined, 'Write-Output RAN', 'win32', null)}Write-Output RAN`], { env: { ...env, ...extra }, encoding: 'utf8' });
      expect(run('Stop')).toBe('');
      fs.rmSync(path.join(home, '.cursor', 'hooks.json'));
      expect(run(undefined)).toBe('RAN\r\n');

      // Match the CLI predicate: malformed version and non-array event values
      // must not suppress Claude's hook.
      fs.writeFileSync(path.join(project, '.github', 'hooks', 'teamai.json'), JSON.stringify({ version: '1', hooks: { Stop: { type: 'command', powershell: 'Write-Output RAN' } } }));
      expect(run('Stop', { CURSOR_VERSION: '' })).toBe('RAN\r\n');
      fs.writeFileSync(path.join(project, '.github', 'hooks', 'teamai.json'), JSON.stringify({ version: 1, hooks: { Stop: [{ type: 'command', powershell: 'Write-Output RAN' }] } }));
      expect(run('Stop', { CURSOR_VERSION: '' })).toBe('');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  };

  for (const shell of ['powershell.exe', 'pwsh.exe']) {
    it.skipIf(spawnSync(shell, ['-NoLogo', '-NoProfile', '-Command', 'exit 0'], { stdio: 'ignore' }).status !== 0)(
      `runs the native ${shell} guard when available`,
      () => runNativeGuard(shell),
    );
  }
});
