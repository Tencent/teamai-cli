/**
 * Claude settings are also loaded by Cursor, by Grok, and, in self mode, by Copilot CLI.
 * Grok can also run Cursor's own hook entries when that feature is on.
 * Cursor's copy steps aside when its own teamai hooks are on disk.
 * A Grok team command steps aside only when Grok's own file already runs that event, matcher and command.
 * Copilot's copy steps aside for the same event, matcher, and command.
 * A claude-only setup has no replacement, so those hooks must still run.
 *
 * The shell prefix guards team commands; claudeHookRunsInAnotherHost guards
 * built-ins, which Copilot also runs from its user hook files.
 * COPILOT_CLI is not a signal: Copilot sets it on every subprocess.
 * An empty value does not count.
 */
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { z } from 'zod';
import { JsonValueSchema, type JsonValue, JsonObjectSchema } from '@teamai/shared/json';
import { DEFAULT_CLAUDE_ROOT } from './types.js';
import { effectivePathsOf } from './tool-instances.js';
import type { DeliveryPlace } from './locate.js';
import { shellQuoteValue } from './utils/shell-profile.js';
import { findGitBashWindows } from './bundled-runtime.js';
import { readRegularFileSync } from '@teamai/shared/regular-file';
import { spawnCommandSync } from '@teamai/shared/exec';
import { toolOf } from './tool-registry.js';
import { recognisedBuiltinHookDefs, TEAMAI_BIN_DIR } from './builtin-hooks.js';

const CURSOR_MARKER = '--tool cursor';
const COPILOT_MARKER = '--tool copilot';

/**
 * The [event, matcher, command] entries Copilot runs from a parsed hook file.
 * Copilot loads only version 1 files and runs none of a file's hooks under
 * `disableAllHooks`, so any other file yields nothing. Every check of what
 * Copilot runs goes through this one predicate. The shell guard runs the same
 * logic from COPILOT_RUNS_ENTRIES_SOURCE; claude-hook-host.test.ts runs both.
 */
export function copilotRunsEntries(data: JsonValue): Array<[string, JsonValue | undefined, string]> {
  const file = CopilotRunsFileSchema.safeParse(data);

  if (!file.success || file.data.disableAllHooks) return [];

  return Object.entries(file.data.hooks).flatMap(([event, entries]) => {
    const list = z.array(JsonValueSchema).safeParse(entries);

    return !list.success ? [] : list.data.flatMap((value) => {
      const entry = CopilotRunsEntrySchema.safeParse(value);

      if (!entry.success) return [];
      const { bash, powershell, command, matcher } = entry.data;

      return [bash, powershell, command].flatMap((run): Array<[string, JsonValue | undefined, string]> => (run === undefined ? [] : [[event, matcher, run]]));
    });
  });
}

/** A file Copilot loads hooks from: version 1, with an object (or list) of events. */
const CopilotRunsFileSchema = z.object({
  version: z.literal(1),
  disableAllHooks: JsonValueSchema.optional(),
  hooks: z.union([JsonObjectSchema, z.array(JsonValueSchema)]),
});

/** A command field Copilot runs; one that is not text runs nothing. */
const CopilotRunsCommandSchema = z.string().optional().catch(undefined);

/** A hook entry Copilot runs. Its matcher is kept as written, as the shell guard reads it. */
const CopilotRunsEntrySchema = z.object({
  type: z.literal('command'),
  matcher: JsonValueSchema.optional(),
  bash: CopilotRunsCommandSchema,
  powershell: CopilotRunsCommandSchema,
  command: CopilotRunsCommandSchema,
});

// copilotRunsEntries as plain JavaScript, for the shell guard. A fixed string,
// not copilotRunsEntries.toString(): the bundler may rename the function's
// locals, which would change every Claude team hook command and its hash.
// The text is what earlier releases emitted, so existing hooks stay unchanged.
export const COPILOT_RUNS_ENTRIES_SOURCE = [
  'function copilotRunsEntries(data) {',
  '  const file = data;',
  '  if (file?.version !== 1 || file.disableAllHooks || !file.hooks || typeof file.hooks !== "object") return [];',
  '  return Object.entries(file.hooks).flatMap(([event, entries]) => !Array.isArray(entries) ? [] : entries.filter((entry) => entry?.type === "command").flatMap((entry) => [entry.bash, entry.powershell, entry.command].filter((command) => typeof command === "string").map((command) => [event, entry.matcher, command])));',
  '}',
].join('\n');

// Shell guards run outside the CLI, so read Copilot's project hook files with Node.
// argv[2] is copilotCopyKey of the team hook; a file Copilot runs must hold it.
const PROJECT_COPILOT_COPY_CHECK = [
  'const fs = require("node:fs"), path = require("node:path"), crypto = require("node:crypto");',
  `const runs = ${COPILOT_RUNS_ENTRIES_SOURCE};`,
  'const key = (event, matcher, command) => crypto.createHash("sha256")',
  '.update(JSON.stringify([event, matcher && matcher !== "*" ? matcher : "", command])).digest("hex");',
  'try { process.exit(fs.readdirSync(process.argv[1]).some(name => {',
  'if (!name.endsWith(".json")) return false;',
  'try { return runs(JSON.parse(fs.readFileSync(path.join(process.argv[1], name), "utf8")))',
  '.some(([event, matcher, command]) => key(event, matcher, command) === process.argv[2]);',
  '} catch { return false; } }) ? 0 : 1); } catch { process.exit(1); }',
].join(' ');

/** The key PROJECT_COPILOT_COPY_CHECK computes for each entry of a Copilot hook file. */
function copilotCopyKey(event: string, matcher: string | undefined, command: string): string {
  return createHash('sha256').update(JSON.stringify([event, matcher && matcher !== '*' ? matcher : '', command])).digest('hex');
}

/** Identity of a Grok hook, with `*` and no matcher equivalent. */
export function grokCopyKey(event: string, matcher: string | undefined, command: string): string {
  return createHash('sha256').update(JSON.stringify([event, matcher && matcher !== '*' ? matcher : '', command])).digest('hex');
}

// Historical shell guard source, kept byte-for-byte for ownership recovery.
const GROK_COPY_CHECK = [
  'const fs = require("node:fs"), crypto = require("node:crypto");',
  'const key = (event, matcher, command) => crypto.createHash("sha256").update(JSON.stringify([event, matcher, command])).digest("hex");',
  'const hit = (file) => { let data; try { data = JSON.parse(fs.readFileSync(file, "utf8")); } catch { return false; }',
  'const entries = data && data.hooks && data.hooks[process.argv[1]]; if (!Array.isArray(entries)) return false;',
  'return entries.some((entry) => { const hooks = entry && entry.hooks; const matcher = entry && typeof entry.matcher === "string" && entry.matcher !== "*" ? entry.matcher : ""; return matcher === process.argv[3] && Array.isArray(hooks) && hooks.some((hook) => hook && typeof hook.command === "string" && key(process.argv[1], matcher, hook.command) === process.argv[2]); }); };',
  'process.exit(process.argv.slice(4).some(hit) ? 0 : 1);',
].join(' ');

const GrokCommandSchema = z.object({
  type: z.literal('command'),
  command: z.string().min(1),
  args: z.never().optional(),
  env: z.never().optional(),
});

const GrokRunsEntrySchema = z.object({
  matcher: z.string().optional(),
  hooks: z.array(JsonValueSchema),
});

/** Candidate command entries on disk, not evidence that Grok loaded them. */
export function grokRunsEntries(data: JsonValue): Array<[string, string, string]> {
  const file = z.object({ hooks: z.record(z.string(), JsonValueSchema).optional() }).safeParse(data);

  if (!file.success || file.data.hooks === undefined) return [];

  return Object.entries(file.data.hooks).flatMap(([event, entries]) => {
    const list = z.array(JsonValueSchema).safeParse(entries);

    return list.success ? list.data.flatMap((entry) => {
      const group = GrokRunsEntrySchema.safeParse(entry);

      if (!group.success) return [];
      const { matcher, hooks } = group.data;

      return hooks.flatMap((hook) => {
        const command = GrokCommandSchema.safeParse(hook);

        return command.success ? [[event, matcher ?? '*', command.data.command] as const] : [];
      });
    }) : [];
  });
}

/** Quote a value for a PowerShell single-quoted string. */
function powershellQuoteValue(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

/** PowerShell equivalent of the Cursor/Copilot guard for native Windows hooks. */
const POWERSHELL_CURSOR_HOOK_SKIP =
  'if ($env:CURSOR_VERSION) { $teamaiHome = if ($env:HOME) { $env:HOME } else { $env:USERPROFILE }; $files = @(); if ($teamaiHome) { $files += Join-Path (Join-Path $teamaiHome ".cursor") "hooks.json" }; if ($env:CURSOR_PROJECT_DIR) { $files += Join-Path (Join-Path $env:CURSOR_PROJECT_DIR ".cursor") "hooks.json" }; foreach ($file in $files) { if (Select-String -LiteralPath $file -SimpleMatch "--tool cursor" -Quiet -ErrorAction SilentlyContinue) { exit 0 } } }; ';

/** Historical PowerShell guard, rendered only to recover ownership. */
function powershellGrokHookSkip(event: string, matcher: string | undefined, command: string): string {
  const expectedMatcher = matcher && matcher !== '*' ? matcher : '';

  return [
    'if ($env:GROK_HOOK_EVENT) {',
    '$teamaiHome = if ($env:HOME) { $env:HOME } else { $env:USERPROFILE };',
    '$grokHome = if ($env:GROK_HOME) { $env:GROK_HOME } elseif ($teamaiHome) { Join-Path $teamaiHome ".grok" } else { $null };',
    '$files = @(); if ($grokHome) { $files += Join-Path (Join-Path $grokHome "hooks") "teamai.json" };',
    'if ($env:GROK_WORKSPACE_ROOT) { $files += Join-Path (Join-Path $env:GROK_WORKSPACE_ROOT ".grok") (Join-Path "hooks" "teamai.json") };',
    'foreach ($file in $files) {',
    'try { $teamaiFile = Get-Content -LiteralPath $file -Raw -Encoding UTF8 -ErrorAction Stop | ConvertFrom-Json -ErrorAction Stop } catch { continue };',
    'if ($null -eq $teamaiFile.hooks -or $teamaiFile.hooks -is [array] -or $teamaiFile.hooks -is [string]) { continue };',
    `$teamaiEntries = @($teamaiFile.hooks.PSObject.Properties | Where-Object { $_.Name -ceq ${powershellQuoteValue(event)} } | ForEach-Object { if ($_.Value -is [array]) { $_.Value } });`,
    'foreach ($teamaiEntry in $teamaiEntries) {',
    '$teamaiMatcher = if ($null -eq $teamaiEntry.matcher -or $teamaiEntry.matcher -ceq "*") { "" } else { [string]$teamaiEntry.matcher };',
    `$teamaiCommands = @($teamaiEntry.hooks | ForEach-Object { $_.command }); if ($teamaiMatcher -ceq ${powershellQuoteValue(expectedMatcher)} -and $teamaiCommands -ccontains ${powershellQuoteValue(command)}) { exit 0 }`,
    '} } }; ',
  ].join(' ');
}

function powershellProjectCopilotCopyCheck(event: string, matcher: string | undefined, command: string): string {
  const expectedMatcher = matcher && matcher !== '*' ? matcher : '';

  return [
    '$teamaiHooks = Join-Path (Join-Path $env:COPILOT_PROJECT_DIR ".github") "hooks";',
    'Get-ChildItem -LiteralPath $teamaiHooks -Filter "*.json" -File -ErrorAction SilentlyContinue | ForEach-Object {',
    'try { $teamaiFile = Get-Content -LiteralPath $_.FullName -Raw -Encoding UTF8 -ErrorAction Stop | ConvertFrom-Json -ErrorAction Stop } catch { return };',
    '$teamaiVersion = $teamaiFile.version;',
    'if ($null -eq $teamaiVersion -or $teamaiVersion -is [string] -or $teamaiVersion -is [bool] -or $teamaiVersion -ne 1 -or $teamaiFile.disableAllHooks -or $null -eq $teamaiFile.hooks -or $teamaiFile.hooks -is [array] -or $teamaiFile.hooks -is [string]) { return };',
    `$teamaiEntries = @($teamaiFile.hooks.PSObject.Properties | Where-Object { $_.Name -ceq ${powershellQuoteValue(event)} } | ForEach-Object { if ($_.Value -is [array]) { $_.Value } });`,
    'foreach ($teamaiEntry in $teamaiEntries) {',
    '$teamaiMatcher = if ($null -eq $teamaiEntry.matcher -or $teamaiEntry.matcher -ceq "*") { "" } else { [string]$teamaiEntry.matcher };',
    `$teamaiCommands = @($teamaiEntry.bash, $teamaiEntry.powershell, $teamaiEntry.command); if ($teamaiEntry.type -ceq "command" -and $teamaiMatcher -ceq ${powershellQuoteValue(expectedMatcher)} -and $teamaiCommands -ccontains ${powershellQuoteValue(command)}) { exit 0 }`,
    '}',
    '}; ',
  ].join(' ');
}

/**
 * A native Windows Claude entry declares PowerShell explicitly, so it stays
 * runnable regardless of which shell invokes `teamai` or later reads a shared
 * settings file. Git Bash entries keep the POSIX command and need no override.
 */
export function claudeHookUsesPowerShell(
  platform: NodeJS.Platform = process.platform,
  gitBashPath: string | null | undefined = platform === 'win32' ? findGitBashWindows() : null,
): boolean {
  return platform === 'win32' && !gitBashPath;
}

const CURSOR_HOOK_SKIP =
  'if [ -n "$CURSOR_VERSION" ] && { home="${HOME:-$USERPROFILE}"; [ -n "$home" ] && { grep -q -- \'--tool cursor\' "$home/.cursor/hooks.json" 2>/dev/null || { [ -n "$CURSOR_PROJECT_DIR" ] && grep -q -- \'--tool cursor\' "$CURSOR_PROJECT_DIR/.cursor/hooks.json" 2>/dev/null; }; }; }; then exit 0; fi; ';

/** Historical POSIX guard, rendered only to recover ownership. */
function posixGrokHookSkip(event: string, matcher: string | undefined, command: string): string {
  return 'if [ -n "$GROK_HOOK_EVENT" ]; then home="${HOME:-$USERPROFILE}"; grok_home="${GROK_HOME:-}"; if [ -z "$grok_home" ] && [ -n "$home" ]; then grok_home="$home/.grok"; fi; '
    + 'if node -e ' + shellQuoteValue(GROK_COPY_CHECK) + ' ' + shellQuoteValue(event) + ' ' + grokCopyKey(event, matcher, command)
    + ' ' + shellQuoteValue(matcher && matcher !== '*' ? matcher : '')
    + ' ${grok_home:+"$grok_home/hooks/teamai.json"} ${GROK_WORKSPACE_ROOT:+"$GROK_WORKSPACE_ROOT/.grok/hooks/teamai.json"} 2>/dev/null; then exit 0; fi; fi; ';
}

/** Exact prefix emitted before Copilot built-ins moved to user scope. */
const LEGACY_POSIX_CLAUDE_HOOK_OTHER_HOST_SKIP = CURSOR_HOOK_SKIP
  + 'if [ -n "$COPILOT_PROJECT_DIR" ] && grep -q -- \'--tool copilot\' "$COPILOT_PROJECT_DIR/.github/hooks/teamai.json" 2>/dev/null; then exit 0; fi; ';

/**
 * The legacy form is intentionally always POSIX: releases before #1498 wrote
 * only this command, including on Windows. Keeping it recognisable lets a
 * current pull replace the old teamai entry rather than leaving a duplicate.
 */
export const LEGACY_CLAUDE_HOOK_OTHER_HOST_SKIP = LEGACY_POSIX_CLAUDE_HOOK_OTHER_HOST_SKIP;

/**
 * Prefix for a Claude team command. The generated command must use the shell
 * that Claude invokes on the member's machine: PowerShell on native Windows,
 * POSIX shell elsewhere (including Git Bash on Windows).
 */
export interface GrokHookCopy {
  event: string;
  matcher: string | undefined;
  command: string;
}

export function claudeHookOtherHostSkip(
  copilotEvent: string | undefined,
  copilotMatcher: string | undefined,
  command: string,
  platform: NodeJS.Platform = process.platform,
  gitBashPath: string | null | undefined = platform === 'win32' ? findGitBashWindows() : null,
  grokCopy: GrokHookCopy | null = copilotEvent ? { event: copilotEvent, matcher: copilotMatcher, command } : null,
  previous = false,
): string {
  const powershell = claudeHookUsesPowerShell(platform, gitBashPath);

  if (!previous) {
    const args = grokCopy && /^[A-Z][A-Za-z]+$/.test(grokCopy.event)
      ? `${grokCopy.event} ${grokCopyKey(grokCopy.event, grokCopy.matcher, grokCopy.command)}` : '';

    if (powershell) {
      // Do not feed the event payload to the probe; the actual hook still owns stdin.
      const grok = args ? `if ($env:GROK_HOOK_EVENT) { $teamaiHome = if ($env:HOME) { $env:HOME } else { $env:USERPROFILE }; $teamaiPrevPath = $env:PATH; $teamaiBin = if ($teamaiHome) { Join-Path $teamaiHome "${TEAMAI_BIN_DIR}" } else { $null }; try { if ($teamaiBin) { $env:PATH = "$teamaiBin;$env:PATH" }; & teamai grok-hook-copy-check ${args} 2>$null | Out-Null; if ($LASTEXITCODE -eq 0) { exit 0 } } catch {} finally { $env:PATH = $teamaiPrevPath } }; ` : '';

      const others = POWERSHELL_CURSOR_HOOK_SKIP + (copilotEvent
        ? 'if ($env:COPILOT_PROJECT_DIR) { ' + powershellProjectCopilotCopyCheck(copilotEvent, copilotMatcher, command) + '}; ' : '');

      return grok + `if (-not $env:GROK_HOOK_EVENT) { ${others}}; `;
    }

    const grok = args ? `if [ -n "$GROK_HOOK_EVENT" ] && PATH="\${HOME:-$USERPROFILE}/${TEAMAI_BIN_DIR}:$PATH" teamai grok-hook-copy-check ${args} </dev/null >/dev/null 2>&1; then exit 0; fi; ` : '';

    const others = CURSOR_HOOK_SKIP + (copilotEvent
      ? 'if [ -n "$COPILOT_PROJECT_DIR" ] && node -e ' + shellQuoteValue(PROJECT_COPILOT_COPY_CHECK) + ' '
        + `"$COPILOT_PROJECT_DIR/.github/hooks" ${copilotCopyKey(copilotEvent, copilotMatcher, command)} 2>/dev/null; then exit 0; fi; ` : '');

    return grok + `if [ -z "$GROK_HOOK_EVENT" ]; then ${others}fi; `;
  }

  // Historical rendering only: a match of this exact prefix proves ownership during reconciliation.
  if (!powershell) {
    if (!copilotEvent) return CURSOR_HOOK_SKIP;

    const grok = posixGrokHookSkip(copilotEvent, copilotMatcher, command);

    return CURSOR_HOOK_SKIP + grok + 'if [ -n "$COPILOT_PROJECT_DIR" ] && node -e ' + shellQuoteValue(PROJECT_COPILOT_COPY_CHECK) + ' '
      + `"$COPILOT_PROJECT_DIR/.github/hooks" ${copilotCopyKey(copilotEvent, copilotMatcher, command)} 2>/dev/null; then exit 0; fi; `;
  }

  if (!copilotEvent) return POWERSHELL_CURSOR_HOOK_SKIP;

  const grok = powershellGrokHookSkip(copilotEvent, copilotMatcher, command);

  return POWERSHELL_CURSOR_HOOK_SKIP + grok + 'if ($env:COPILOT_PROJECT_DIR) { '
    + powershellProjectCopilotCopyCheck(copilotEvent, copilotMatcher, command)
    + '}; ';
}

function homeDir(env: NodeJS.ProcessEnv): string | undefined {
  const home = env.HOME?.trim() || env.USERPROFILE?.trim();

  return home || undefined;
}

function fileHasMarker(file: string, marker: string): boolean {
  try {
    return readRegularFileSync(file, 'utf8').includes(marker);
  } catch {
    return false;
  }
}

function cursorCopyInstalled(env: NodeJS.ProcessEnv): boolean {
  const home = homeDir(env);

  if (home && fileHasMarker(path.join(home, '.cursor', 'hooks.json'), CURSOR_MARKER)) return true;
  const project = env.CURSOR_PROJECT_DIR?.trim();

  if (project && fileHasMarker(path.join(project, '.cursor', 'hooks.json'), CURSOR_MARKER)) return true;

  return false;
}

const GrokInspectionSchema = z.object({
  projectTrusted: z.boolean(),
  hooks: z.array(JsonValueSchema),
});

const GrokInspectedHookSchema = z.object({
  event: z.string(),
  hookType: z.literal('command'),
  target: z.string(),
  matcher: z.string().nullish(),
  disabled: z.literal(false).optional(),
  enabled: z.literal(true).optional(),
  source: z.object({ type: z.enum(['user', 'project']), path: z.string() }),
});

function grokEventName(event: string): string {
  return event.replace(/([a-z])([A-Z])/g, '$1_$2').replaceAll('-', '_').toLowerCase();
}

function canonicalDir(dir: string): string {
  const resolved = path.resolve(dir);

  try {
    return fs.realpathSync.native(resolved);
  } catch {
    return resolved;
  }
}

/**
 * Ask Grok's own loader which candidates are eligible for this workspace.
 * `inspect` discovers the current configuration; it cannot query a running
 * session's older snapshot if hooks changed on disk without a reload.
 */
export function grokLoadedHookMatches(event: string, keys: readonly string[], env: NodeJS.ProcessEnv = process.env): boolean {
  const workspace = env.GROK_WORKSPACE_ROOT?.trim();

  if (!keys.length || !workspace || !path.isAbsolute(workspace) || grokEventName(env.GROK_HOOK_EVENT?.trim() ?? '') !== grokEventName(event)) return false;

  const home = homeDir(env);
  const grokHome = env.GROK_HOME?.trim() || (home ? path.join(home, '.grok') : undefined);

  if (!grokHome || !path.isAbsolute(grokHome)) return false;

  // Older inspectors omit disabled state. A nonempty store is ambiguous;
  // in that case preserve the inherited hook rather than guess.
  try {
    if (fs.statSync(path.join(grokHome, 'disabled-hooks'), { throwIfNoEntry: false })?.size) return false;
  } catch {
    return false;
  }

  const directories = {
    user: canonicalDir(path.join(grokHome, 'hooks')),
    project: canonicalDir(path.join(workspace, '.grok', 'hooks')),
  };

  const containsCandidate = (dir: string) => {
    try {
      const entries = grokRunsEntries(JSON.parse(readRegularFileSync(path.join(dir, 'teamai.json'), 'utf8')));

      return entries.some((entry) => keys.includes(grokCopyKey(...entry)));
    } catch {
      return false;
    }
  };

  const candidates = { user: containsCandidate(directories.user), project: containsCandidate(directories.project) };

  if (!candidates.user && !candidates.project) return false;

  try {
    // Let Grok inspect the workspace without searching it for the executable.
    const result = spawnCommandSync('grok', ['--cwd', workspace, 'inspect', '--json'], {
      cwd: path.dirname(process.execPath), env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 1_500, killSignal: 'SIGKILL', windowsHide: true,
    });

    if (result.error || result.status !== 0) return false;

    const inspection = GrokInspectionSchema.safeParse(JSON.parse(z.string().parse(result.stdout)));

    return inspection.success && inspection.data.hooks.some((value) => {
      const row = GrokInspectedHookSchema.safeParse(value);

      if (!row.success) return false;
      const { source, target, matcher } = row.data;

      return candidates[source.type] && (source.type !== 'project' || inspection.data.projectTrusted)
        && row.data.event === grokEventName(event) && path.isAbsolute(source.path) && canonicalDir(source.path) === directories[source.type]
        && keys.includes(grokCopyKey(event, matcher ?? undefined, target));
    });
  } catch {
    return false;
  }
}

function grokBuiltinRuns(env: NodeJS.ProcessEnv, hook: { event: string; matcher: string }): boolean {
  const builtins = recognisedBuiltinHookDefs('grok').filter((def) =>
    def.command.includes(`hook-dispatch ${hook.event} --tool grok`) && (def.matcher ?? '*') === hook.matcher);

  const event = builtins[0]?.event;

  return event !== undefined && grokLoadedHookMatches(event, builtins.map((def) => grokCopyKey(def.event, def.matcher, def.command)), env);
}

/** Copilot loads every JSON hook file in these directories, including configured filenames. */
function copilotHooksInstalled(dir: string): boolean {
  try {
    return fs.readdirSync(dir).some(name => {
      if (!name.endsWith('.json')) return false;

      try {
        return copilotRunsEntries(JSON.parse(readRegularFileSync(path.join(dir, name), 'utf8')))
          .some(([, , command]) => command.includes(COPILOT_MARKER));
      } catch {
        return false;
      }
    });
  } catch {
    return false;
  }
}

function copilotCopyInstalled(env: NodeJS.ProcessEnv, includeGlobal: boolean): boolean {
  const project = env.COPILOT_PROJECT_DIR?.trim();

  if (!project) return false;
  const home = homeDir(env);
  const copilotHome = env.COPILOT_HOME?.trim() || (home ? path.join(home, '.copilot') : undefined);

  return (includeGlobal && copilotHome !== undefined && copilotHooksInstalled(path.join(copilotHome, 'hooks')))
    || copilotHooksInstalled(path.join(project, '.github', 'hooks'));
}

/** Whether Cursor and Copilot load `file`: a settings file in a `.claude` folder, a project's or your home's. */
function loadedAsClaudeSettings(file: string): boolean {
  return path.basename(path.dirname(file)) === DEFAULT_CLAUDE_ROOT;
}

/**
 * Whether `tool`'s hooks in `where` sit in a Claude Code settings file, which Cursor and Copilot load too: always for
 * Claude and an instance on Claude's home; for an instance with a home or a settings path of its own, `where.file`, or
 * else the file it writes at `where.place` under the team's tool paths (a project's `.claude/settings.json` for one on
 * Claude's command, its own home's in user scope). With no place known yet, such an instance's hooks are not in one.
 */
export function readsClaudeSettings(tool: string, where: { readonly file: string } | { readonly place: DeliveryPlace | undefined }): boolean {
  const resolved = toolOf(tool);
  const instance = resolved?.instance;

  if (resolved?.base !== 'claude') return false;

  if (instance === undefined || instance.kind === 'adjustment' || (instance.home === undefined && instance.paths?.settings === undefined)) return true;

  if ('file' in where) return loadedAsClaudeSettings(where.file);

  if (where.place === undefined) return false;
  const paths = effectivePathsOf(instance, where.place.toolPaths);
  const settings = where.place.scope === 'user' ? paths?.userScope?.settings ?? paths?.settings : paths?.settings;

  return settings !== undefined && loadedAsClaudeSettings(settings);
}

/**
 * Whether Cursor, Copilot, or Grok, with teamai hooks of its own, runs the `tool` hook this process dispatches, delivered at
 * `place`. A built-in dispatch names its `hook`, and Grok replaces it only with the built-in of that event and matcher.
 */
export function claudeHookRunsInAnotherHost(
  tool: string, env: NodeJS.ProcessEnv = process.env, includeGlobalCopilot = true, place?: DeliveryPlace, hook?: { event: string; matcher: string },
): boolean {
  if (env.GROK_HOOK_EVENT?.trim()) {
    // Grok also injects CURSOR_VERSION for Cursor entries; it is not Cursor.
    const inherited = (tool === 'cursor' && !!env.CURSOR_PROJECT_DIR?.trim()) || readsClaudeSettings(tool, { place });

    return inherited && hook !== undefined && grokBuiltinRuns(env, hook);
  }

  if (!readsClaudeSettings(tool, { place })) return false;

  if (env.CURSOR_VERSION && cursorCopyInstalled(env)) return true;

  if (env.COPILOT_PROJECT_DIR && copilotCopyInstalled(env, includeGlobalCopilot)) return true;

  return false;
}
