import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest';

// ─── Mocks ────────────────────────────────────────────────────────────────
// The resolver shells out (`where` on Windows, `bash -lc` / `which` elsewhere)
// and then checks that the result exists. Both are mocked so the cases behave
// identically on every runner — CI only runs ubuntu / macos, which is exactly
// how this class of defect stays invisible.

vi.mock('node:child_process', () => ({
  execFileSync: vi.fn(),
  spawnSync: vi.fn(),
}));

// Partial: the launcher's module graph reads fs as it loads.
vi.mock('node:fs', async (importOriginal) => ({
  ...await importOriginal<typeof import('node:fs')>(),
  existsSync: vi.fn(),
}));

// Both wrappers launch through cross-spawn: a resolved `.cmd` shim (npm's only
// Windows entry point for cnb) cannot be spawned directly. gh normally ships as
// a native `gh.exe`, but `pickWindowsCommand` accepts `.cmd` as well, so the
// launcher has to be able to run what the resolver may return.
vi.mock('cross-spawn', () => ({
  default: Object.assign(vi.fn(), { sync: vi.fn() }),
}));

vi.mock('@teamai/shared/log', () => ({
  log: { info: vi.fn(), success: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), dim: vi.fn() },
  spinner: () => ({
    start: vi.fn().mockReturnThis(),
    succeed: vi.fn().mockReturnThis(),
    fail: vi.fn().mockReturnThis(),
    info: vi.fn().mockReturnThis(),
    warn: vi.fn().mockReturnThis(),
  }),
}));

import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crossSpawn from 'cross-spawn';
import { pickWindowsCommand, resolveCliPath, resolvePathCommand } from '@teamai/shared/cli-path';
import { ghExec, isGhInstalled } from '../providers/github/gh-cli.js';
import { cnbExec, isCnbInstalled } from '../providers/cnb/cnb-cli.js';

const mockedExecFileSync = execFileSync as Mock;
const mockedNodeSpawnSync = spawnSync as Mock;
const mockedExistsSync = existsSync as Mock;
const mockedCrossSpawnSync = crossSpawn.sync as unknown as Mock;

const GH_EXE = 'C:\\Program Files\\GitHub CLI\\gh.exe';
const CNB_SHIM = 'C:\\Users\\me\\AppData\\Roaming\\npm\\cnb.cmd';

/**
 * Every CLI wrapper must launch the path `resolveCliPath` returns instead of the
 * bare command name. On Windows `which <cmd>` prints an MSYS path
 * (`/c/Program Files/GitHub CLI/gh`) which Node turns into
 * `C:\c\Program Files\...` — spawn answers ENOENT, and a bare name is no better
 * for npm-installed tools, whose only launchable entry is a `.cmd` shim.
 */
describe('resolveCliPath', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockedExistsSync.mockReturnValue(true);
  });

  it('uses `where` on Windows and returns a launchable path', () => {
    mockedExecFileSync.mockReturnValue(`${GH_EXE}\r\n`);
    expect(resolveCliPath('gh', 'win32')).toBe(GH_EXE);
    expect(mockedExecFileSync).toHaveBeenCalledWith('where', ['$PATH:gh'], expect.anything());
  });

  it('searches only PATH on Windows, so a claude.cmd in the working directory is not picked', () => {
    // `where claude` lists the working directory first; `where $PATH:claude` lists only PATH entries.
    const installed = 'C:\\Users\\me\\AppData\\Roaming\\npm\\claude.cmd';
    mockedExecFileSync.mockReturnValue(`${installed}\r\n`);
    expect(resolveCliPath('claude', 'win32')).toBe(installed);
    expect(mockedExecFileSync).toHaveBeenCalledTimes(1);
    expect(mockedExecFileSync).toHaveBeenCalledWith('where', ['$PATH:claude'], expect.anything());
  });

  it.each(['.:claude', 'C:claude', '$PATH:claude', 'claude*', 'claude?'])(
    'returns null on Windows without running `where` for the pattern %s',
    (name) => {
      mockedExecFileSync.mockReturnValue('C:\\checkout\\claude.cmd\r\n');
      expect(resolveCliPath(name, 'win32')).toBeNull();
      expect(mockedExecFileSync).not.toHaveBeenCalled();
    },
  );

  it('recovers the selected shim from PATH when the Windows code page corrupts its directory', ({ onTestFinished }) => {
    const dir = path.join(os.tmpdir(), '工具 bin');
    const shim = path.join(dir, 'claude.cmd');
    mkdirSync(dir);
    writeFileSync(shim, '');
    vi.stubEnv('PATH', `${dir};C:\\later`);
    onTestFinished(() => { vi.unstubAllEnvs(); });
    mockedExecFileSync.mockReturnValue('C:\\\uFFFD bin\\claude\r\nC:\\\uFFFD bin\\claude.cmd\r\nC:\\later\\claude.exe\r\n');
    mockedExistsSync.mockImplementation((file) => file === shim);

    expect(resolveCliPath('claude', 'win32')).toBe(shim);
  });

  it('rejects the MSYS path `which` prints on Windows', () => {
    // The exact string the old `execSync('which gh')` handed to spawnSync.
    expect(pickWindowsCommand('/c/Program Files/GitHub CLI/gh')).toBeNull();
  });

  it('prefers a real executable over the extension-less shim listed first', () => {
    const out = 'C:\\npm\\gh\r\nC:\\npm\\gh.cmd\r\nC:\\npm\\gh.ps1\r\n';
    expect(pickWindowsCommand(out)).toBe('C:\\npm\\gh.cmd');
  });

  it('keeps PATH directory precedence before executable extension precedence', () => {
    expect(pickWindowsCommand('C:\\tools\\claude.cmd\r\nC:\\Program Files\\Claude\\claude.exe\r\n')).toBe('C:\\tools\\claude.cmd');
    expect(pickWindowsCommand('C:\\tools\\claude.bat\nC:\\other\\claude.cmd\n')).toBe('C:\\tools\\claude.bat');
  });

  it('prefers a native .exe over a .cmd or .bat in the same directory', () => {
    expect(pickWindowsCommand('C:\\tools\\claude.bat\nC:\\tools\\claude.exe\n')).toBe('C:\\tools\\claude.exe');
    expect(pickWindowsCommand('C:\\TOOLS\\claude.cmd\nC:/tools/claude.exe\n')).toBe('C:/tools/claude.exe');
  });

  it('resolves a first-directory shim ahead of a later native executable', () => {
    mockedExecFileSync.mockReturnValue('C:\\first\\gh\nC:\\first\\gh.cmd\nC:\\later\\gh.exe\n');
    expect(resolveCliPath('gh', 'win32')).toBe('C:\\first\\gh.cmd');
  });

  it('trims the `where` lines and matches the extension case-insensitively', () => {
    expect(pickWindowsCommand('  C:\\npm\\CLAUDE.CMD  \r\n')).toBe('C:\\npm\\CLAUDE.CMD');
  });

  it('returns null when `where` finds only the extension-less shim, or nothing', () => {
    expect(pickWindowsCommand('C:\\npm\\claude\r\n')).toBeNull();
    expect(pickWindowsCommand('')).toBeNull();
    expect(pickWindowsCommand('\r\n \r\n')).toBeNull();
  });

  it('asks only `where` on Windows, never bash, zsh or which', () => {
    mockedExecFileSync.mockImplementation(() => { throw new Error('Command failed: where claude'); });
    expect(resolveCliPath('claude', 'win32')).toBeNull();
    expect(mockedExecFileSync.mock.calls.map((call) => call[0])).toEqual(['where']);
  });

  it('uses the current PATH on POSIX without a login shell overriding it', () => {
    mockedExecFileSync.mockReturnValue('/fixture/bin/gh\n');
    expect(resolveCliPath('gh', 'darwin')).toBe('/fixture/bin/gh');
    expect(mockedExecFileSync.mock.calls.map((call) => call[0])).toEqual(['which']);
  });

  it('falls back to a login shell when the current PATH misses the tool', () => {
    mockedExecFileSync.mockImplementation((command: string) => {
      if (command === 'which') throw new Error('not found');
      return '/login/bin/gh\n';
    });
    expect(resolveCliPath('gh', 'darwin')).toBe('/login/bin/gh');
    expect(mockedExecFileSync.mock.calls.map((call) => call[0])).toEqual(['which', 'bash']);
  });

  it('tries zsh when bash cannot find the tool', () => {
    mockedExecFileSync.mockImplementation((command: string) => {
      if (command !== 'zsh') throw new Error('not found');
      return '/login/bin/gh\n';
    });
    expect(resolveCliPath('gh', 'darwin')).toBe('/login/bin/gh');
    expect(mockedExecFileSync.mock.calls.map((call) => call[0])).toEqual(['which', 'bash', 'zsh']);
  });

  it('returns null when the tool is absent', () => {
    mockedExecFileSync.mockImplementation(() => { throw new Error('not found'); });
    expect(resolveCliPath('gh', 'win32')).toBeNull();
    expect(resolveCliPath('gh', 'linux')).toBeNull();
  });

  it('returns null when the resolved path does not exist', () => {
    mockedExecFileSync.mockReturnValue('/usr/local/bin/gh\n');
    mockedExistsSync.mockReturnValue(false);
    expect(resolveCliPath('gh', 'linux')).toBeNull();
  });
});

/**
 * A command a config file names, such as a team tool instance's, must be the program installed on PATH. On Windows,
 * `where <name>` searches the current directory first, and the current directory is the project checkout.
 */
describe('resolvePathCommand', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockedExistsSync.mockReturnValue(true);
  });

  it('asks `where` on Windows for the PATH directories alone, so a file in the checkout does not shadow the installed one', () => {
    mockedExecFileSync.mockReturnValue('C:\\Tools\\acme\\acme-claude.cmd\r\n');
    expect(resolvePathCommand('acme-claude', 'win32')).toBe('C:\\Tools\\acme\\acme-claude.cmd');
    expect(mockedExecFileSync).toHaveBeenCalledWith('where', ['$PATH:acme-claude'], expect.anything());
  });

  it('looks the name up on PATH on POSIX, as resolveCliPath does', () => {
    mockedExecFileSync.mockReturnValue('/opt/acme/bin/acme-claude\n');
    expect(resolvePathCommand('acme-claude', 'linux')).toBe('/opt/acme/bin/acme-claude');
    expect(mockedExecFileSync).toHaveBeenCalledWith('which', ['acme-claude'], expect.anything());
  });

  it.each(['./acme-claude', 'bin/acme-claude', String.raw`tools\acme-claude`, 'C:acme-claude', '.:acme-claude', '$PATH:acme-claude', 'acme*', 'acme-claude?', 'acme claude'])(
    'finds nothing for %s, a path or a pattern `where` reads as a place or a wildcard, and runs no lookup',
    (command) => {
      expect(resolvePathCommand(command, 'win32')).toBeNull();
      expect(resolvePathCommand(command, 'linux')).toBeNull();
      expect(mockedExecFileSync).not.toHaveBeenCalled();
    },
  );
});

describe('gh-cli launches the resolved executable', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockedExistsSync.mockReturnValue(true);
    mockedCrossSpawnSync.mockReturnValue({ status: 0, stdout: 'gh version 2.0.0\n', stderr: '' });
  });

  it('starts the resolved path through cross-spawn', () => {
    mockedExecFileSync.mockReturnValue(`${GH_EXE}\r\n`);
    const r = ghExec(['--version']);
    expect(mockedCrossSpawnSync).toHaveBeenCalledWith(GH_EXE, ['--version'], expect.anything());
    expect(r.status).toBe(0);
    expect(r.stdout).toBe('gh version 2.0.0');
  });

  it('returns a successful run when cross-spawn reports error: null', () => {
    mockedExecFileSync.mockReturnValue(`${GH_EXE}\r\n`);
    mockedCrossSpawnSync.mockReturnValue({ status: 0, stdout: 'gh version 2.0.0\n', stderr: '', error: null });

    const r = ghExec(['--version'], { timeoutMs: 30_000 });

    expect(r.status).toBe(0);
    expect(r.stdout).toBe('gh version 2.0.0');
    expect(r.timedOut).toBeUndefined();
  });

  it('forwards inheritStdio through cross-spawn', () => {
    mockedExecFileSync.mockReturnValue(`${GH_EXE}\r\n`);
    ghExec(['auth', 'status'], { inheritStdio: true });
    expect(mockedCrossSpawnSync).toHaveBeenCalledWith(
      GH_EXE, ['auth', 'status'], expect.objectContaining({ stdio: 'inherit' }),
    );
  });

  it('reports a deadline instead of a silent non-zero exit', () => {
    mockedExecFileSync.mockReturnValue(`${GH_EXE}\r\n`);
    // `spawnSync` reports a killed child as `status: null` plus ETIMEDOUT, with
    // both streams empty — the shape that was indistinguishable from `gh`
    // exiting non-zero while printing nothing.
    mockedCrossSpawnSync.mockReturnValue({
      status: null,
      stdout: '',
      stderr: '',
      error: Object.assign(new Error('spawnSync gh ETIMEDOUT'), { code: 'ETIMEDOUT' }),
    });

    const r = ghExec(['api', '/orgs/example/repos'], { timeoutMs: 30_000 });

    expect(r.timedOut).toBe(true);
    expect(r.status).toBe(1);
    expect(r.stderr).toBe('');
  });

  it('does not report a plain non-zero exit as a deadline', () => {
    mockedExecFileSync.mockReturnValue(`${GH_EXE}\r\n`);
    mockedCrossSpawnSync.mockReturnValue({
      status: 1,
      stdout: '',
      stderr: 'gh: Not Found (HTTP 404)',
      error: new Error('Command failed'),
    });

    const r = ghExec(['api', '/orgs/missing/repos'], { timeoutMs: 30_000 });

    expect(r.timedOut).toBeUndefined();
    expect(r.status).toBe(1);
  });

  it('reports gh as installed exactly when the resolver finds it', () => {
    mockedExecFileSync.mockImplementation(() => { throw new Error('missing'); });
    expect(isGhInstalled()).toBe(false);

    mockedExecFileSync.mockReturnValue(`${GH_EXE}\r\n`);
    expect(isGhInstalled()).toBe(true);
  });
});

describe('cnb-cli launches the resolved executable', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockedExistsSync.mockReturnValue(true);
    mockedCrossSpawnSync.mockReturnValue({ status: 0, stdout: '', stderr: '' });
    // A `.cmd` shim is a batch file, which Windows starts under cmd.exe through
    // node:child_process.spawnSync instead of cross-spawn (spawnCommandSync), so that launcher needs a result too.
    mockedNodeSpawnSync.mockReturnValue({ status: 0, stdout: '', stderr: '' });
  });

  // The shim is npm's only Windows entry point for cnb, and a batch file cannot be spawned: spawnCommandSync hands it
  // to cmd.exe with its arguments escaped for the shim's own `%*` line. Everywhere else it is an ordinary file and
  // cross-spawn starts it, which is the path CI (ubuntu/macos) has always exercised.
  it('starts the resolved .cmd shim through the launcher that can run a batch file', () => {
    mockedExecFileSync.mockReturnValue(`${CNB_SHIM}\r\n`);
    cnbExec(['status']);

    if (process.platform === 'win32') {
      expect(mockedNodeSpawnSync).toHaveBeenCalledWith(
        expect.stringMatching(/cmd\.exe$/i),
        expect.arrayContaining([expect.stringContaining(CNB_SHIM.split('/').join('\\'))]),
        expect.objectContaining({ windowsVerbatimArguments: true }),
      );
      expect(mockedCrossSpawnSync).not.toHaveBeenCalled();
    } else {
      expect(mockedCrossSpawnSync).toHaveBeenCalledWith(CNB_SHIM, ['status'], expect.anything());
    }
  });

  it('forwards inheritStdio to the launcher that starts the shim', () => {
    mockedExecFileSync.mockReturnValue(`${CNB_SHIM}\r\n`);
    cnbExec(['login'], { inheritStdio: true });

    if (process.platform === 'win32') {
      expect(mockedNodeSpawnSync).toHaveBeenCalledWith(
        expect.stringMatching(/cmd\.exe$/i),
        expect.any(Array),
        expect.objectContaining({ stdio: 'inherit', windowsVerbatimArguments: true }),
      );
    } else {
      expect(mockedCrossSpawnSync).toHaveBeenCalledWith(
        CNB_SHIM, ['login'], expect.objectContaining({ stdio: 'inherit' }),
      );
    }
  });

  it('returns 127 with an explicit message rather than a bare status 1', () => {
    mockedExecFileSync.mockImplementation(() => { throw new Error('missing'); });
    const r = cnbExec(['status']);
    expect(r.status).toBe(127);
    expect(r.stderr).toMatch(/not found on PATH/);
    expect(mockedCrossSpawnSync).not.toHaveBeenCalled();
  });

  it('isCnbInstalled follows the resolver', () => {
    mockedExecFileSync.mockImplementation(() => { throw new Error('missing'); });
    expect(isCnbInstalled()).toBe(false);

    mockedExecFileSync.mockReturnValue(`${CNB_SHIM}\r\n`);
    expect(isCnbInstalled()).toBe(true);
  });
});
