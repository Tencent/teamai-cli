import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { findPortableGitBashWindows } from '../bundled-runtime.js';
import { runShellCommand, startGroupedCommand } from '../workflow/shell-command.js';

const dirs: string[] = [];
const VALUE = 'quoted "words" & echo injected > marker | %PATH% $HOME `id`';
const PRINT_VALUE = `"${process.execPath}" -e "process.stdout.write(process.argv[1])" "$VALUE"`;

function workdir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'teamai-command-shell-'));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('portable Git for Windows', () => {
  function portableGit(root: string) {
    const install = path.join(root, 'Portable Git');
    for (const entry of ['cmd', 'bin']) {
      fs.mkdirSync(path.join(install, entry), { recursive: true });
      fs.writeFileSync(path.join(install, entry, 'git.exe'), '');
    }
    const bash = path.join(install, 'bin', 'bash.exe');
    fs.writeFileSync(bash, '');
    return { install, bash };
  }

  it.runIf(process.platform === 'win32')('chooses PortableGit separately for each child PATH', async () => {
    vi.resetModules();
    const runtime = await import('../bundled-runtime.js');
    const installed = vi.spyOn(runtime, 'findInstalledGitBashWindows').mockReturnValue(null);

    try {
      const { commandShell } = await import('../command-shell.js');
      for (const root of [workdir(), workdir()]) {
        const { install, bash } = portableGit(root);
        expect(commandShell({ PATH: path.join(install, 'cmd') }).shell).toBe(bash);
      }
    } finally {
      installed.mockRestore();
    }
  });

  it('uses the PortableGit on the command PATH, not the one on teamai\'s own PATH', async () => {
    vi.resetModules();
    const runtime = await import('../bundled-runtime.js');
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
    vi.spyOn(runtime, 'findInstalledGitBashWindows').mockReturnValue(null);
    vi.stubEnv('PATH', path.join(portableGit(workdir()).install, 'cmd'));

    try {
      const { commandShell } = await import('../command-shell.js');
      const { install, bash } = portableGit(workdir());
      expect(commandShell({ PATH: path.join(install, 'cmd') }).shell).toBe(bash);
    } finally {
      vi.unstubAllEnvs();
      vi.restoreAllMocks();
    }
  });

  it.each(['cmd', 'bin'])('finds Bash when the portable %s directory is on PATH', (dir) => {
    const root = workdir();
    const { install, bash } = portableGit(root);
    fs.writeFileSync(path.join(root, 'bash.exe'), '');
    expect(findPortableGitBashWindows({ Path: `${root};"${path.join(install, dir)}"` })).toBe(bash);
  });

  it('ignores an unrelated bash on PATH when Git does not include Bash', () => {
    const root = workdir();
    const cmd = path.join(root, 'Git', 'cmd');
    fs.mkdirSync(cmd, { recursive: true });
    fs.writeFileSync(path.join(cmd, 'git.exe'), '');
    fs.writeFileSync(path.join(root, 'bash.exe'), '');
    expect(findPortableGitBashWindows({ PATH: `${root};${cmd}` })).toBeNull();
  });
});

describe('a team command reads "$NAME" from its env, on Windows too', () => {
  it('lets Git access a local file URL from a team command', async () => {
    const cwd = workdir();
    const repo = path.join(cwd, 'team repo.git');
    execFileSync('git', ['init', '--bare', '--quiet', repo]);
    const ran = await runShellCommand({ command: `git ls-remote "${pathToFileURL(repo).href}"`, cwd, env: { ...process.env } });

    expect(ran.exit, ran.output).toEqual({ kind: 'exited', code: 0 });
  });

  it('in a check or benchmark judge', async () => {
    const cwd = workdir();
    const ran = await runShellCommand({ command: PRINT_VALUE, cwd, env: { ...process.env, VALUE } });

    expect(ran.exit).toEqual({ kind: 'exited', code: 0 });
    expect(ran.output).toBe(VALUE);
    expect(fs.existsSync(path.join(cwd, 'marker'))).toBe(false);
  });

  it('in a workflow command step', async () => {
    const cwd = workdir();
    const ran = await startGroupedCommand({ command: PRINT_VALUE, cwd, env: { ...process.env, VALUE }, detached: false, group: path.join(cwd, 'group') }).exit;

    expect(ran.exitCode).toBe(0);
    expect(ran.stdout).toBe(VALUE);
    expect(fs.existsSync(path.join(cwd, 'marker'))).toBe(false);
  });
});
