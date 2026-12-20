/**
 * Claude settings are also loaded by Cursor, by Grok, and, in self mode, by Copilot CLI.
 * Grok can also run Cursor's own hook entries when that feature is on.
 * Skip that copy only when the other host's own teamai hooks are on disk.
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
import { toolOf } from './tool-registry.js';

const CURSOR_MARKER = '--tool cursor';
const COPILOT_MARKER = '--tool copilot';
const GROK_MARKER = '--tool grok';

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

/** Quote a value for a PowerShell single-quoted string. */
function powershellQuoteValue(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

/** PowerShell equivalent of the Cursor/Copilot guard for native Windows hooks. */
const POWERSHELL_CURSOR_HOOK_SKIP =
  'if ($env:CURSOR_VERSION) { $teamaiHome = if ($env:HOME) { $env:HOME } else { $env:USERPROFILE }; $files = @(); if ($teamaiHome) { $files += Join-Path (Join-Path $teamaiHome ".cursor") "hooks.json" }; if ($env:CURSOR_PROJECT_DIR) { $files += Join-Path (Join-Path $env:CURSOR_PROJECT_DIR ".cursor") "hooks.json" }; foreach ($file in $files) { if (Select-String -LiteralPath $file -SimpleMatch "--tool cursor" -Quiet -ErrorAction SilentlyContinue) { exit 0 } } }; ';

/** PowerShell equivalent of the Grok guard: GROK_COPY_CHECK over hooks/teamai.json, under GROK_HOME or ~/.grok, and the workspace's. */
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
    `$teamaiEntries = @($teamaiFile.hooks.PSObject.Properties | Where-Object { $_.Name -ceq ${powershellQuoteValue(event)} } | ForEach-Object { if ($_.Value -is [array]) { $_.Value } });`,
    'foreach ($teamaiEntry in $teamaiEntries) {',
    '$teamaiMatcher = if ($null -eq $teamaiEntry.matcher -or $teamaiEntry.matcher -ceq "*") { "" } else { [string]$teamaiEntry.matcher };',
    `if ($teamaiMatcher -ceq ${powershellQuoteValue(expectedMatcher)}) { foreach ($teamaiHook in @($teamaiEntry.hooks)) { if ($teamaiHook.command -is [string] -and $teamaiHook.command.Contains(${powershellQuoteValue(command)})) { exit 0 } } }`,
    '}',
    '}',
    '}; ',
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

// Grok's hook files are Claude-shaped. argv: the event, the matcher ('' for every tool), the command, then the files.
// Only an entry of that event and matcher that runs the command replaces the Claude copy.
const GROK_COPY_CHECK = [
  'const fs = require("node:fs");',
  'const [event, matcher, command, ...files] = process.argv.slice(1);',
  'const runs = (entry) => (typeof entry?.matcher === "string" && entry.matcher !== "*" ? entry.matcher : "") === matcher',
  '&& Array.isArray(entry?.hooks) && entry.hooks.some((hook) => typeof hook?.command === "string" && hook.command.includes(command));',
  'process.exit(files.some((file) => { try { const list = JSON.parse(fs.readFileSync(file, "utf8"))?.hooks?.[event];',
  'return Array.isArray(list) && list.some(runs); } catch { return false; } }) ? 0 : 1);',
].join(' ');

function grokHookSkip(event: string, matcher: string | undefined, command: string): string {
  return 'if [ -n "$GROK_HOOK_EVENT" ] && { home="${HOME:-$USERPROFILE}"; grok_home="${GROK_HOME:-}"; '
    + 'if [ -z "$grok_home" ] && [ -n "$home" ]; then grok_home="$home/.grok"; fi; '
    + `node -e ${shellQuoteValue(GROK_COPY_CHECK)} ${shellQuoteValue(event)} ${shellQuoteValue(matcher && matcher !== '*' ? matcher : '')} ${shellQuoteValue(command)} `
    + '"${grok_home:+$grok_home/hooks/teamai.json}" "${GROK_WORKSPACE_ROOT:+$GROK_WORKSPACE_ROOT/.grok/hooks/teamai.json}" 2>/dev/null; }; then exit 0; fi; ';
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
export function claudeHookOtherHostSkip(
  copilotEvent: string | undefined,
  copilotMatcher: string | undefined,
  command: string,
  platform: NodeJS.Platform = process.platform,
  gitBashPath: string | null | undefined = platform === 'win32' ? findGitBashWindows() : null,
): string {
  // Copilot's event names are Claude's, which Grok's Claude-shaped hook files use too.
  if (!claudeHookUsesPowerShell(platform, gitBashPath)) {
    if (!copilotEvent) return CURSOR_HOOK_SKIP;

    return CURSOR_HOOK_SKIP + grokHookSkip(copilotEvent, copilotMatcher, command) + 'if [ -n "$COPILOT_PROJECT_DIR" ] && node -e ' + shellQuoteValue(PROJECT_COPILOT_COPY_CHECK) + ' '
      + `"$COPILOT_PROJECT_DIR/.github/hooks" ${copilotCopyKey(copilotEvent, copilotMatcher, command)} 2>/dev/null; then exit 0; fi; `;
  }

  if (!copilotEvent) return POWERSHELL_CURSOR_HOOK_SKIP;

  return POWERSHELL_CURSOR_HOOK_SKIP + powershellGrokHookSkip(copilotEvent, copilotMatcher, command) + 'if ($env:COPILOT_PROJECT_DIR) { '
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

const GrokHookFileSchema = z.object({ hooks: z.record(z.string(), z.array(JsonValueSchema)) });

const GrokHookEntrySchema = z.object({ hooks: z.array(JsonValueSchema) });

const GrokHookCommandSchema = z.object({ command: z.string() });

/** The commands a Claude-shaped Grok hook file runs, or none when it does not parse. */
function grokHookCommands(file: string): string[] {
  try {
    const { hooks } = GrokHookFileSchema.parse(JSON.parse(readRegularFileSync(file, 'utf8')));

    return Object.values(hooks).flat().flatMap((entry) => GrokHookEntrySchema.safeParse(entry).data?.hooks ?? [])
      .flatMap((hook) => GrokHookCommandSchema.safeParse(hook).data?.command ?? []);
  } catch {
    return [];
  }
}

/**
 * Whether Grok's own teamai hooks dispatch `event`: in `$GROK_HOME/hooks/teamai.json`, or `~/.grok` when that
 * variable is unset, or the workspace copy. A Grok file for other events replaces nothing of this one.
 */
function grokCopyInstalled(env: NodeJS.ProcessEnv, event: string): boolean {
  const home = homeDir(env);
  const grokHome = env.GROK_HOME?.trim() || (home ? path.join(home, '.grok') : undefined);
  const workspace = env.GROK_WORKSPACE_ROOT?.trim();
  const dispatch = `hook-dispatch ${event} ${GROK_MARKER}`;

  return [grokHome && path.join(grokHome, 'hooks', 'teamai.json'), workspace && path.join(workspace, '.grok', 'hooks', 'teamai.json')]
    .some((file) => !!file && grokHookCommands(file).some((command) => command.includes(dispatch)));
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
 * Whether Cursor, Copilot, or Grok, with teamai hooks of its own, runs the `tool` hook this process dispatches, delivered
 * at `place`. Grok's copy replaces only the `event` it dispatches; without `event` nothing is judged replaced by Grok.
 */
export function claudeHookRunsInAnotherHost(tool: string, env: NodeJS.ProcessEnv = process.env, includeGlobalCopilot = true, place?: DeliveryPlace, event?: string): boolean {
  // Grok loads Claude settings and, when cursor hook entries are on, Cursor's hooks.
  // Those copies step aside only once Grok's own teamai hooks dispatch the same event.
  if (event && env.GROK_HOOK_EVENT?.trim() && (toolOf(tool)?.base ?? tool) !== 'grok' && grokCopyInstalled(env, event)) return true;

  if (!readsClaudeSettings(tool, { place })) return false;

  if (env.CURSOR_VERSION && cursorCopyInstalled(env)) return true;

  if (env.COPILOT_PROJECT_DIR && copilotCopyInstalled(env, includeGlobalCopilot)) return true;

  return false;
}
