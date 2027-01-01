import { findInstalledGitBashWindows, findPortableGitBashWindows } from './bundled-runtime.js';
import { log } from '@teamai/shared/log';

let installedBash: string | null | undefined;
let warned = false;

/**
 * The shell a team's commands run in: workflow `command` steps, checks and place setup, which are written for a POSIX
 * shell (`"$NAME"` reads a step's `env`). On Windows that is Git Bash, found by its install path so a `bash` on PATH
 * that is WSL's launcher is never used. Without Git Bash, the platform shell (cmd.exe), with a warning, since
 * `"$NAME"` stays literal there.
 */
export function commandShell(env: NodeJS.ProcessEnv) {
  if (process.platform !== 'win32') return { shell: true, env };

  // The installed shell is shared, but each command can supply a different PATH.
  if (installedBash === undefined) installedBash = findInstalledGitBashWindows();
  const gitBash = installedBash ?? findPortableGitBashWindows(env);

  if (gitBash === null && !warned) {
    warned = true;
    log.warn('Git Bash was not found, so workflow commands run in cmd.exe, where "$NAME" is not expanded. Install Git for Windows to run them as written.');
  }

  // Git's file:// transport needs MSYS path conversion in the shell it starts.
  return { shell: gitBash ?? true, env };
}
