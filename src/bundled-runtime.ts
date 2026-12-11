// Bundled-runtime resolution: where GUI tools (WorkBuddy, CodeBuddy) ship
// their own Node and shell, and which of them provide a shell their hook
// commands can execute with. WorkBuddy provides bundled MSYS sh; CodeBuddy
// provides the Git Bash needed by its CLI and by the explicit Windows launcher
// used for its IDE hooks. All layout knowledge for these runtimes lives here so
// hook injection can stay tool-agnostic.
// Not a workflow step runtime (src/workflow/runtimes/), which is where a step runs.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { getUserHome } from '@teamai/shared/home';
import { findOnPath, isOnPath, pathDirs } from '@teamai/shared/lookpath';
import { log } from '@teamai/shared/log';
import { type ToolId } from './tools.js';
import { descriptorOf, toolOf, type DescriptorOf } from './tool-registry.js';

/**
 * WorkBuddy 5.6.2 and 5.7.6 (`VENDOR_ASSETS` in main/index.js) unpack each
 * runtime into `<data root>/binaries/<name>/versions/<version>[-<variant>]`.
 * The data root is `WORKBUDDY_CONFIG_DIR` when the app was started with it,
 * else `~/.workbuddy` (WorkBuddy) or `~/.workbuddy-ai` (WorkBuddy AI, the
 * international edition); teamai looks in each.
 */
type WorkbuddyRuntime = 'node' | 'PortableGit';

let _wbShellCache: string | null | undefined;
let _cbShellCache: string | null | undefined;

/** Reset cached bundled-runtime lookups. Test-only. */
export function resetBundledRuntimeCache(): void {
  _wbShellCache = undefined;
  _cbShellCache = undefined;
}

/**
 * Compare two semver-like version strings numerically (segment by segment).
 * Returns negative if a < b, 0 if equal, positive if a > b.
 * Local copy rather than version.ts's compareVersions: this module sits on the
 * hook-injection fast path and must not drag in update's import graph.
 */
function compareSemver(a: string, b: string): number {
  // WorkBuddy's `<version>-<variant>` dirs: the variant counts as one more segment.
  const aParts = a.split(/[.-]/).map(s => parseInt(s, 10) || 0);
  const bParts = b.split(/[.-]/).map(s => parseInt(s, 10) || 0);
  const len = Math.max(aParts.length, bParts.length);

  for (let i = 0; i < len; i++) {
    const diff = (aParts[i] ?? 0) - (bParts[i] ?? 0);

    if (diff !== 0) return diff;
  }

  return 0;
}

/** Beside the version dirs sit a `current` file and unfinished unpacks (`.installing.`, `.extracting.`). */
const VERSION_DIR = /^\d+(?:\.\d+)*(?:-\d+)?$/;

/**
 * Every version dir of a WorkBuddy runtime, per data root, newest first
 * (numeric semver comparison: '9.0.0' sorts below '10.11.0'). Empty when none
 * is there or readable.
 */
function workbuddyVersionDirs(runtime: WorkbuddyRuntime): string[] {
  const home = getUserHome();
  const roots = [process.env.WORKBUDDY_CONFIG_DIR, path.join(home, '.workbuddy'), path.join(home, '.workbuddy-ai'), path.join(home, '.workbuddypro')];

  return roots.flatMap((root) => {
    if (!root) return [];
    const versionsDir = path.join(root, 'binaries', runtime, 'versions');

    try {
      return fs.readdirSync(versionsDir)
        .filter(d => VERSION_DIR.test(d))
        .sort((a, b) => compareSemver(b, a))
        .map(v => path.join(versionsDir, v));
    } catch {
      return [];
    }
  });
}

/** WorkBuddy's bundled Node: the newest unpacked version that holds the binary. */
export function resolveWorkbuddyNode(platform: NodeJS.Platform = process.platform): string | null {
  const binary = platform === 'win32' ? 'node.exe' : path.join('bin', 'node');

  return workbuddyVersionDirs('node').map(dir => path.join(dir, binary)).find(file => fs.existsSync(file)) ?? null;
}

/**
 * Find CodeBuddy's bundled Node binary. CodeBuddy ships its own Node under
 * ~/.codebuddy-server-<variant>/bin/stable-<version>/node (prefix may vary).
 */
export function resolveCodebuddyNode(): string | null {
  const home = getUserHome();

  try {
    const entries = fs.readdirSync(home);

    for (const entry of entries) {
      if (!entry.startsWith('.codebuddy-server')) continue;

      try {
        const binDir = path.join(home, entry, 'bin');
        const stableDirs = fs.readdirSync(binDir).filter(d => d.startsWith('stable-'));

        for (const stable of stableDirs) {
          const nodeBin = path.join(binDir, stable, 'node');

          if (fs.existsSync(nodeBin)) return nodeBin;
        }
      } catch { /* skip unreadable dirs */ }
    }
  } catch { /* home not readable */ }

  return null;
}

/**
 * Find the sh binary inside WorkBuddy's bundled PortableGit runtime
 * (`<data root>/binaries/PortableGit/versions/<ver>/`, either bin/sh.exe or
 * usr/bin/sh.exe). Windows builds of WorkBuddy ship this MSYS shell, so hook
 * commands are executable there even though /bin/sh does not exist. Memoized
 * — the bundled runtime cannot change mid-process. Returns null when not
 * found.
 */
function resolveWorkbuddyShell(): string | null {
  if (_wbShellCache === undefined) {
    _wbShellCache = null;

    if (process.platform === 'win32') {
      // Newest first, but a version dir whose sh has not been unpacked yet holds
      // no shell: keep looking past it, as the Node resolver does for its binary.
      for (const dir of workbuddyVersionDirs('PortableGit')) {
        const shBin = ['bin', path.join('usr', 'bin')]
          .map(rel => path.join(dir, rel, 'sh.exe'))
          .find(file => fs.existsSync(file));

        if (shBin !== undefined) {
          _wbShellCache = shBin;
          break;
        }
      }
    }
  }

  return _wbShellCache;
}

/**
 * Read the machine-wide InstallPath the Git for Windows installer records
 * in HKLM. Exported so tests stub it at the module boundary instead of
 * shelling out to a real reg.exe. Returns null on any failure — an
 * unreadable registry just means "no extra candidate".
 */
export function queryGitInstallPath(): string | null {
  try {
    const out = execFileSync(
      'reg.exe',
      ['query', 'HKLM\\SOFTWARE\\GitForWindows', '/v', 'InstallPath'],
      // A missing key is legitimate — the git may ship with an agent — and
      // execFileSync would otherwise inherit reg.exe's complaint.
      { timeout: 5000, windowsHide: true, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    );

    const match = out.match(/InstallPath\s+REG_SZ\s+(.+)/);

    return match?.[1]?.trim() || null;
  } catch {
    return null;
  }
}

function gitRootFromPathDir(dir: string): string | null {
  const leaf = path.basename(dir).toLowerCase();

  if (leaf === 'cmd') return path.dirname(dir);

  if (leaf === 'bin') {
    const parent = path.dirname(dir);
    const parentLeaf = path.basename(parent).toLowerCase();

    return parentLeaf === 'mingw64' || parentLeaf === 'mingw32' ? path.dirname(parent) : parent;
  }

  return null;
}

/**
 * Locate Git Bash on Windows. CreateProcess resolves a bare `bash` to
 * System32's WSL launcher before any PATH entry (the rationale already
 * documented for ZCode in hooks.ts), and the ZCode cmd fallback is not
 * available to rendered shell-string commands, so on Windows the
 * interpreter has to be an absolute path. Standard install locations
 * first; the HKLM `GitForWindows` key covers custom InstallPath;
 * `git.exe` on PATH covers portable/custom installs.
 * Returns the exe path, or null when Git is not found.
 */
export function findGitBashWindows(
  env: NodeJS.ProcessEnv = process.env,
  home: string = getUserHome(),
  readInstallPath: () => string | null = queryGitInstallPath,
): string | null {
  const candidates: string[] = [];

  if (env.ProgramFiles) candidates.push(path.join(env.ProgramFiles, 'Git', 'bin', 'bash.exe'));

  if (env['ProgramFiles(x86)']) candidates.push(path.join(env['ProgramFiles(x86)'], 'Git', 'bin', 'bash.exe'));

  if (env.LOCALAPPDATA) candidates.push(path.join(env.LOCALAPPDATA, 'Programs', 'Git', 'bin', 'bash.exe'));
  candidates.push(path.join(home, 'AppData', 'Local', 'Programs', 'Git', 'bin', 'bash.exe'));

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }

  const installPath = readInstallPath();

  if (installPath) {
    const candidate = path.join(installPath, 'bin', 'bash.exe');

    if (fs.existsSync(candidate)) return candidate;
  }

  const pathKey = Object.keys(env).find(key => key.toUpperCase() === 'PATH');
  const pathValue = pathKey ? env[pathKey] : undefined;

  if (pathValue) {
    for (const dir of pathDirs({ pathEnv: pathValue })) {
      if (!fs.existsSync(path.join(dir, 'git.exe'))) continue;

      const root = gitRootFromPathDir(dir);

      if (!root) continue;

      const candidate = path.join(root, 'bin', 'bash.exe');

      if (fs.existsSync(candidate)) return candidate;
    }
  }

  return null;
}

/** PortableGit has no registry entry. Use the git.exe on the command's PATH to
 * find Bash in the same install, without selecting WSL's bare bash.exe. */
export function findPortableGitBashWindows(env: NodeJS.ProcessEnv): string | null {
  const git = findOnPath('git.exe', { platform: 'win32', delimiter: ';', pathEnv: env.PATH ?? env.Path ?? '' });

  if (!git || !path.isAbsolute(git)) return null;
  const dir = path.dirname(git);

  if (!['cmd', 'bin'].includes(path.basename(dir).toLowerCase())) return null;
  const root = path.dirname(dir);
  const bash = path.join(root, 'bin', 'bash.exe');

  return fs.existsSync(path.join(root, 'cmd', 'git.exe')) && fs.existsSync(bash) ? bash : null;
}

/**
 * Git Bash CodeBuddy needs on Windows. The CodeBuddy CLI uses it directly;
 * CodeBuddy IDE starts the shared settings entry through cmd.exe, so teamai's
 * Windows project-hook launcher starts this shell explicitly. Null when Git
 * Bash is absent, which correctly skips injection rather than gating the tool
 * on /bin/sh — a false negative on Windows, because the CLI's Node build has
 * no /bin/sh. Memoized like its WorkBuddy sibling.
 */
function resolveCodebuddyShell(): string | null {
  if (_cbShellCache === undefined) {
    _cbShellCache = process.platform === 'win32' ? findGitBashWindows() : null;
  }

  return _cbShellCache;
}

/**
 * Dirs a bundled git contributes to PATH, in the order they belong there:
 * `<root>/cmd` holds the executable itself and goes first, the msys dirs hold
 * what git shells out to (a credential helper, ssh) and go last. Git-for-
 * Windows layout, i.e. the same for any host that bundles one.
 */
function gitPathDirs(root: string) {
  return {
    first: [path.join(root, 'cmd')],
    last: [path.join(root, 'usr', 'bin'), path.join(root, 'mingw64', 'bin')],
  };
}

/**
 * Where the GUI hosts keep their bundled git, one resolver per host — the git
 * counterpart of BUNDLED_SHELLS. Each resolver returns that host's version
 * dirs newest first, so a half-extracted latest version falls back to the
 * previous complete one. An array, not a keyed table: nothing selects a
 * host here (PATH is process-global and the CLI does not know which host
 * spawned it), so a key would only invite a per-host lookup that never happens.
 */
const BUNDLED_GIT_RESOLVERS: Array<() => string[]> = [
  () => workbuddyVersionDirs('PortableGit'), // workbuddy
];

/**
 * Put the bundled gits on PATH, so bare-name lookups keep working in a process
 * the GUI host created without our environment.
 *
 * Windows is the case that matters: the session-start pull is spawned through
 * the WMI service to escape the host's job object (see hook-dispatch-cli.ts),
 * and a WMI-created process inherits the provider's env, not the caller's — so
 * the PATH that ran `teamai` never reaches the pull. simple-git then fails with
 * `spawn git ENOENT` and the pull silently does nothing, while the postPull
 * script (spawned by absolute path) keeps deploying the stale tree. Bare-name
 * `git` is not one call site: providers, mr-hint and simple-git all spawn it,
 * which is why this is a PATH fix rather than a resolver inside createGit
 * (createGit's gitBinary keeps the bare name on Windows and reads PATH anyway).
 *
 * A machine that already resolves `git` is left alone, helpers included. Else
 * the `<cmd>` dirs go first — exactly what WorkBuddy's own teamai.cmd shim puts
 * on PATH — and the msys dirs are appended, so Windows' own binaries keep
 * winning.
 */
export function ensureBundledRuntimeOnPath(platform: NodeJS.Platform = process.platform): void {
  if (platform !== 'win32') return;

  if (isOnPath('git', { platform })) {
    log.debug('bundled runtime: git already resolves on PATH; leaving it alone');

    return;
  }

  const roots = BUNDLED_GIT_RESOLVERS
    .flatMap(resolve => resolve().find(root => fs.existsSync(path.join(root, 'cmd', 'git.exe'))) ?? []);

  if (roots.length === 0) {
    log.debug('bundled runtime: no bundled git to add to PATH');

    return;
  }

  const entries = pathDirs();
  const seen = new Set(entries);
  const fresh = (dir: string) => !seen.has(dir) && fs.existsSync(dir);
  const dirs = roots.map(gitPathDirs);
  const prepend = dirs.flatMap(d => d.first).filter(fresh);
  const append = dirs.flatMap(d => d.last).filter(fresh);

  if (prepend.length === 0 && append.length === 0) return;
  process.env.PATH = [...prepend, ...entries, ...append].join(path.delimiter);
  log.debug(`bundled runtime: PATH now leads with [${prepend.join('; ')}] and ends with [${append.join('; ')}]`);
}

/** The tools whose hook commands run through a shell of their own (`hooks.shell: 'bundled'`). */
type BundledShellTool = { [T in ToolId]: DescriptorOf<T>['hooks']['shell'] extends 'bundled' ? T : never }[ToolId];

/** How each tool with a bundled shell finds it. Every other tool falls back to the conservative /bin/sh gate. */
const BUNDLED_SHELLS: Record<BundledShellTool, () => string | null> = {
  workbuddy: resolveWorkbuddyShell,
  workbuddypro: resolveWorkbuddyShell,
  codebuddy: resolveCodebuddyShell,
};

function isBundledShellTool(tool: ToolId): tool is BundledShellTool {
  return descriptorOf(tool).hooks.shell === 'bundled';
}

/**
 * Return the shell a tool provides for hook commands, or null when it provides
 * none (the caller should then fall back to the /bin/sh check).
 */
export function bundledShellFor(tool: string): string | null {
  const base = toolOf(tool)?.base;

  return base !== undefined && isBundledShellTool(base) ? BUNDLED_SHELLS[base]() : null;
}
