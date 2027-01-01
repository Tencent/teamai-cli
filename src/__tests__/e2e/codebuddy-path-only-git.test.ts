import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { findGitBashWindows } from '../../bundled-runtime.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const CLI = path.join(ROOT, 'dist', 'index.js');
const ON_WINDOWS = process.platform === 'win32';

/**
 * The Windows node that runs the built CLI. On a Windows host that is this
 * process; on WSL it is the Windows install, so the lookup really is win32.
 */
function windowsNode(): string | null {
  if (ON_WINDOWS) return process.execPath;

  const candidate = '/mnt/c/Program Files/nodejs/node.exe';

  return fs.existsSync(candidate) ? candidate : null;
}

/** Host path → path a Windows process can open. */
function toWindows(hostPath: string): string {
  if (ON_WINDOWS) return hostPath;

  const drive = hostPath.match(/^\/mnt\/([a-z])\/(.*)$/i);

  if (drive) return `${drive[1].toUpperCase()}:\\${drive[2].replaceAll('/', '\\')}`;

  const converted = spawnSync('wslpath', ['-w', hostPath], { encoding: 'utf8' });

  if (converted.status !== 0) throw new Error(converted.stderr || `wslpath failed for ${hostPath}`);

  return converted.stdout.trim();
}

function fromWindows(winPath: string): string {
  if (ON_WINDOWS) return winPath;

  const drive = winPath.match(/^([a-z]):\\(.*)$/i);

  if (!drive) return winPath;

  return `/mnt/${drive[1].toLowerCase()}/${drive[2].replaceAll('\\', '/')}`;
}

function windowsEnvValue(name: string): string {
  if (ON_WINDOWS) return process.env[name] ?? '';

  const read = spawnSync('/mnt/c/Windows/System32/cmd.exe', ['/c', `echo %${name}%`], { encoding: 'utf8' });
  const line = read.stdout.split(/\r?\n/).map(part => part.trim()).find(part => part && part !== `%${name}%`);

  return line ?? '';
}

/** Git Bash installed on this Windows machine, as a host path. Null when there is none. */
function installedGitBash(): string | null {
  if (ON_WINDOWS) return findGitBashWindows();

  const local = windowsEnvValue('LOCALAPPDATA');
  const program = windowsEnvValue('ProgramFiles');
  const candidates = [local && path.win32.join(local, 'Programs', 'Git', 'bin', 'bash.exe'), program && path.win32.join(program, 'Git', 'bin', 'bash.exe')];

  for (const candidate of candidates) {
    if (candidate && fs.existsSync(fromWindows(candidate))) return fromWindows(candidate);
  }

  return null;
}

/**
 * `reg.exe` that fails, so HKLM GitForWindows InstallPath cannot win over PATH.
 * Compiled with the framework csc that ships with Windows; nothing is downloaded.
 */
function writeFailingReg(dirHost: string): void {
  const systemRoot = windowsEnvValue('SystemRoot') || 'C:\\Windows';
  const cscHost = fromWindows(`${systemRoot}\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe`);
  const sourceHost = path.join(dirHost, 'reg.cs');
  const exeWin = `${toWindows(dirHost)}\\reg.exe`;

  fs.writeFileSync(sourceHost, 'class R { static int Main() { return 1; } }\n');

  const compiled = spawnSync(cscHost, ['/nologo', '/t:exe', `/out:${exeWin}`, toWindows(sourceHost)], { encoding: 'utf8' });

  if (compiled.status !== 0 || !fs.existsSync(path.join(dirHost, 'reg.exe'))) {
    throw new Error(`could not build a failing reg.exe: ${compiled.stdout ?? ''}${compiled.stderr ?? ''}`);
  }
}

const RUNNER = path.join(path.dirname(fileURLToPath(import.meta.url)), 'codebuddy-path-only-git.runner.cjs');

/** Drop a sandbox a Windows process may still have open for a moment. */
function removeTree(dir: string): void {
  for (let attempt = 0; attempt < 25; attempt += 1) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
      return;
    } catch (error) {
      const code = typeof error === 'object' && error !== null && 'code' in error ? String(error.code) : '';

      if (code !== 'EACCES' && code !== 'EPERM' && code !== 'EBUSY' && code !== 'ENOTEMPTY') throw error;

      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
    }
  }

  fs.rmSync(dir, { recursive: true, force: true });
}

describe.skipIf(windowsNode() === null || installedGitBash() === null)('CodeBuddy hook when Git Bash is only on PATH', () => {
  it('runs the injected hook instead of only reporting success', () => {
    if (!fs.existsSync(CLI)) throw new Error('Run npm run build before e2e tests');

    const gitBashHost = installedGitBash();

    if (gitBashHost === null) throw new Error('Git Bash is not installed on this runner');

    const gitBashWin = toWindows(gitBashHost);
    const gitRootWin = path.win32.dirname(path.win32.dirname(gitBashWin));
    const gitCmdWin = path.win32.join(gitRootWin, 'cmd');

    if (!fs.existsSync(fromWindows(path.win32.join(gitCmdWin, 'git.exe')))) {
      throw new Error(`Git layout has no cmd\\\\git.exe beside ${gitBashWin}`);
    }

    const tempRoot = ON_WINDOWS ? os.tmpdir() : fromWindows(windowsEnvValue('TEMP'));
    const scratch = fs.realpathSync.native(fs.mkdtempSync(path.join(tempRoot, 'teamai-path-only-')));
    const home = path.join(scratch, 'home');
    const repo = path.join(scratch, 'team-repo');
    const regDir = path.join(scratch, 'reg');
    const empty = path.join(scratch, 'empty');

    fs.mkdirSync(path.join(home, '.codebuddy'), { recursive: true });
    fs.mkdirSync(path.join(home, '.teamai'), { recursive: true });
    fs.mkdirSync(repo, { recursive: true });
    fs.mkdirSync(path.join(repo, 'hooks'), { recursive: true });
    fs.mkdirSync(regDir, { recursive: true });
    fs.mkdirSync(empty, { recursive: true });
    writeFailingReg(regDir);

    const homeWin = toWindows(home);
    const repoWin = toWindows(repo).replaceAll('\\', '/');
    const systemRoot = windowsEnvValue('SystemRoot') || 'C:\\Windows';
    const nodeWin = toWindows(windowsNode()!);
    const pathEnv = [toWindows(regDir), gitCmdWin, `${systemRoot}\\System32`, path.win32.dirname(nodeWin)].join(';');
    // The detached background pass keeps the payload cwd after the hook returns,
    // and Windows will not remove a process's working directory
    // (hook-shells-windows.test.ts). Point it at the parent of the temp dir.
    const tempWin = toWindows(tempRoot);
    const outsideWin = path.win32.dirname(tempWin);
    const env = {
      HOME: homeWin,
      USERPROFILE: homeWin,
      APPDATA: `${homeWin}\\AppData\\Roaming`,
      LOCALAPPDATA: toWindows(empty),
      ProgramFiles: toWindows(empty),
      'ProgramFiles(x86)': toWindows(empty),
      PATH: pathEnv,
      Path: pathEnv,
      SystemRoot: systemRoot,
      WINDIR: systemRoot,
      COMSPEC: `${systemRoot}\\System32\\cmd.exe`,
      PATHEXT: '.COM;.EXE;.BAT;.CMD',
      TEMP: tempWin,
      TMP: tempWin,
      TMPDIR: tempWin,
      FORCE_COLOR: '0',
      GIT_CONFIG_NOSYSTEM: '1',
    };

    fs.writeFileSync(path.join(home, '.teamai', 'config.yaml'), [
      'repo:',
      `  localPath: ${repoWin}`,
      '  remote: https://example.test/team.git',
      'username: e2e',
      'scope: user',
      'codexTrustEnabled: false',
      'enabledAgents:',
      '  - codebuddy',
      '',
    ].join('\n'));
    fs.writeFileSync(path.join(repo, 'teamai.yaml'), 'team: e2e-team\nrepo: https://example.test/team.git\n');
    fs.writeFileSync(path.join(repo, 'hooks', 'hooks.yaml'), 'hooks: []\n');

    const configPath = path.join(scratch, 'runner.json');

    fs.writeFileSync(configPath, JSON.stringify({
      node: nodeWin,
      cli: toWindows(CLI),
      home: homeWin,
      env,
      settings: `${homeWin}\\.codebuddy\\settings.json`,
      debugLog: `${homeWin}\\.teamai\\debug.log`,
      bashForward: `"${gitBashWin.replaceAll('\\', '/')}"`,
      input: JSON.stringify({ cwd: outsideWin, session_id: 'path-only-git' }),
    }));

    try {
      const run = spawnSync(windowsNode()!, [toWindows(RUNNER), toWindows(configPath)], {
        cwd: scratch,
        encoding: 'utf8',
      });

      expect(run.status, `${run.stdout ?? ''}${run.stderr ?? ''}`).toBe(0);
      expect(run.stdout).toContain('PATH-ONLY-OK');
    } finally {
      removeTree(scratch);
    }
  }, 180_000);
});
