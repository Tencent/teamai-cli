import path from 'node:path';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { existsSync, realpathSync } from 'node:fs';
import { lstat, readdir, realpath, rm } from 'node:fs/promises';
import { z } from 'zod';
import { readJson, readJsonObject, writeJson, writeJsonKeepingComments, readFileSafe, writeFile, ensureDir, pathExists } from './utils/fs.js';
import { log } from '@teamai/shared/log';
import { mapStrings, type JsonSyntax, isJsonObject, JsonValueSchema, type JsonValue } from '@teamai/shared/json';
import {
  COPILOT_TOOL_ID,
  TEAMAI_HOOK_DESCRIPTION_PREFIX,
  TEAMAI_CUSTOM_HOOK_PREFIX,
  TEAMAI_AGENT_HOOK_PREFIX,
  getManagedHooksPath,
  legacyManagedHooksPath,
  resolveBaseDir,
  resolveHookScope,
  resolveLegacyProjectHookScope,
  scopedToolPaths,
  hookToolPathsForConfig,
  toolGateRoot,
} from './types.js';
import type { HookDef, TeamaiConfig, LocalConfig, ManagedMcpManifest, Scope } from './types.js';
import type { ToolId } from './tools.js';
import {
  CODEX_TOOL_ID,
  DEFAULT_CODEX_ROOT,
  MUSE_TOOL_ID,
  getDataHome,
  isGitExcludeEnabled,
  getTeamaiHome,
  isAgentExcluded,
  isSelfMode,
  managedMcpManifestKey,
  managedMcpManifestPath,
  managedMcpWorkspaceId,
  recordedToolRootDir,
  resolveGitExclude,
  resolveToolRootDir,
} from './types.js';
import { BUILTIN_HOOK_FORMS, builtinHookDefs, builtinHookForm, applyBuiltinOverride, getCodebuddyTeamHookDispatchCommand, getRawDispatchCommand, getTeamHookDispatchCommand, getTeamHookDispatchCommandWindows, recognisedBuiltinHookDefs, skipToolsWithoutShell, WAITED_LOGIN_FORM } from './builtin-hooks.js';
import { codebuddyTeamHookPayload, encodeCodebuddyProjectGate, isCodebuddyTeamGateForProject, parseCodebuddyTeamGate, regateCodebuddyTeamHookCommand } from './codebuddy-team-hooks.js';
import type { BuiltinHookForm, BuiltinHookOverride } from './builtin-hooks.js';
import { DeliveredFolders } from './resources/delivered-folders.js';
import { deliverHookFolders, historicalFolderHookDef, pruneHookFolders, parseTeamHooks, readBuiltinOverride, resolveTeamHooks, teamHookToDef } from './resources/hooks.js';
import { entryLayout } from './namespaced-entries.js';
import { historicalContents } from './utils/team-history.js';
import { getUserHome, expandHome } from '@teamai/shared/home';
import { LEGACY_CLAUDE_HOOK_OTHER_HOST_SKIP, claudeHookOtherHostSkip, claudeHookUsesPowerShell, copilotRunsEntries, readsClaudeSettings } from './claude-hook-host.js';
import { gitCommonDir, listWorktrees, resolveAnchors } from './utils/git.js';
import { staleWorkspaces } from './utils/partition.js';
import { warnOnce } from './utils/warn-once.js';
import {
  codexBuildSkewMessage, codexBuildsIdentity, keepCodexHookTrust, readCodexHookTrust, removeOwnedCodexProjectTrust, trustCodexHooks,
  type CodexAt, type CodexHookTrustReport, type CodexTrust,
} from './codex-trust.js';
import { codexDispatcherCheckouts, codexDispatcherProjects, dispatchedCodexHooks, isCodexTeamHookDispatcher, reconcileCodexDispatchers, runsFromCodexDispatcher, setCodexDispatcherHooks } from './codex-team-hooks.js';
import type { CodexTeamHook } from './codex-team-hooks.js';
import { TOOL_IDS } from './tools.js';
import { type HookFormat } from '@teamai/tool-core/definition';
import { baseToolOf, channelsOf, hookFormatOf, hookSettingsFormatOf, hookSyntaxOf, selfLocalSettingsOf, toolInstancesFor, descriptorOf, toolOf, type DescriptorOf } from './tool-registry.js';
import { acceptedCommandOf, acceptToolCommand } from './tool-instances.js';
import { BRIDGED_TEAM_HOOK_EVENTS, bridgedTeamHookFile, isBridgedTeamHookTool } from './bridged-team-hooks.js';
import { earlierHookAdapterDir, hookSettingsFile, installOf, locate, openclawWorkspaceDir, ownOf, toolPathUnder, workspaceHooksOf } from './locate.js';
import { realHost, toolHome, toolHomeOf } from './tool-home.js';
import { isWithin } from './utils/agent-path.js';

export { claudeHookOtherHostSkip };

/**
 * Lobster-family agents (OpenClaw engine) that use HOOK.md + handler.ts instead
 * of settings.json (issue #1, 方案二 §四).
 *
 * WorkBuddy is intentionally NOT here: it reads Claude-format hooks from
 * ~/.workbuddy/settings.json (verified on 5.2.0), so it routes through the
 * settings-based injection path like codebuddy. The remaining claw variants
 * stay on the OpenClaw HOOK.md path pending real-device confirmation.
 */
export const OPENCLAW_TOOLS = new Set(['openclaw', 'qclaw', 'easyclaw', 'autoclaw']);

/** Subcommands expected in each tool settings file (for `teamai doctor`). */
export const TEAMAI_HOOK_SUBCOMMANDS = ['hook-dispatch'] as const;

/** Legacy subcommands that are cleaned up during migration. */
export const TEAMAI_LEGACY_HOOK_SUBCOMMANDS = ['pull', 'update', 'track', 'track-slash', 'dashboard-report', 'contribute-check', 'auto-recall', 'todowrite-hint', 'mr-hint'] as const;

/** The name another host gives each Claude hook event it supports. */
export interface HookEventNames {
  [claudeEvent: string]: string;
}

/** Claude PascalCase event → Cursor camelCase event (for tests / docs). */
export const CLAUDE_TO_CURSOR_EVENTS: HookEventNames = {
  SessionStart: 'sessionStart',
  PreToolUse: 'preToolUse',
  Stop: 'stop',
  PostToolUse: 'postToolUse',
  UserPromptSubmit: 'beforeSubmitPrompt',
};

/**
 * TeamAI hook events supported by Copilot's Claude-compatible schema. Keeping
 * PascalCase also keeps Copilot's stdin payload snake_case, which is the
 * contract consumed by hook-dispatch.
 */
export const CLAUDE_TO_COPILOT_EVENTS: HookEventNames = {
  SessionStart: 'SessionStart',
  SessionEnd: 'SessionEnd',
  Stop: 'Stop',
  UserPromptSubmit: 'UserPromptSubmit',
  PreToolUse: 'PreToolUse',
  PostToolUse: 'PostToolUse',
};

// ─── On-disk shapes ─────────────────────────────────────────

type HookEntry = {
  type: string;
  command: string;
  /** Explicit shell for a command that differs from Claude's detected default. */
  shell?: 'powershell';
  /** Per-hook timeout in seconds. Falls back to the tool default if omitted. */
  timeout?: number;
  /** Claude Code starts the hook and does not wait for it. */
  async?: true;
};

type HookMatcher = {
  matcher: string;
  hooks: HookEntry[];
  description?: string;
};

interface ClaudeSettingsJson {
  hooks?: Record<string, JsonValue[]>;
  [key: string]: JsonValue | undefined;
}

type CursorHookEntry = {
  command: string;
  timeout?: number;
  matcher?: string;
};

interface CursorHooksJson {
  version: number;
  hooks: Record<string, JsonValue[]>;
}

type CodexHookEntry = {
  type: string;
  command: string;
  statusMessage?: string;
  /** The command Codex runs instead on Windows, where its hook shell is PowerShell. */
  commandWindows?: string;
  timeout?: number;
  additionalContextLimit?: number;
  /** Codex starts the hook and does not wait for it. */
  async?: true;
};

type CodexHookMatcher = {
  matcher?: string;
  hooks: CodexHookEntry[];
};

interface CodexHooksJson {
  hooks?: Record<string, CodexHookMatcher[]>;
  [key: string]: JsonValue | Record<string, CodexHookMatcher[]> | undefined;
}

type CopilotHookEntry = {
  type: 'command';
  bash: string;
  powershell: string;
  command: string;
  matcher?: string;
  timeoutSec?: number;
};

interface CopilotHooksJson {
  version: number;
  hooks: Record<string, JsonValue[]>;
}

const COPILOT_HOOK_SCHEMA_VERSION = 1;

// ZCode (~/.zcode/cli/config.json): Claude-shaped hooks nested under
// `hooks.events`, gated by `hooks.enabled` (config-file hooks are disabled by
// default — the writer must force it on). The file is shared with ZCode's own
// plugin state, so reconcile merges keys and never replaces the document.
// Hook entries use the `process` type (argv vector, no shell): spawning the
// bare string `bash -lc "..."` through ZCode's command-type shell is
// unreliable on Windows, where PATH order can resolve `bash` to the WSL
// launcher instead of Git Bash.
type ZcodeHookEntry = {
  type: string;
  command: string;
  args?: string[];
  timeoutMs?: number;
};

type ZcodeHookMatcher = {
  matcher?: string;
  hooks: ZcodeHookEntry[];
};

interface ZcodeHooksBlock {
  enabled?: boolean;
  events?: Record<string, JsonValue[]>;
  [key: string]: JsonValue | undefined;
}

interface ZcodeHooksJson {
  hooks?: ZcodeHooksBlock;
  [key: string]: JsonValue | ZcodeHooksBlock | undefined;
}

// ─── Unified reconcile engine (issue #19) ───────────────────
//
//  A single engine injects BOTH built-in operational hooks (source: 'builtin',
//  from builtinHookDefs) and team-declared hooks (source: 'team', from
//  hooks/hooks.yaml). They coexist in the same settings file, isolated by
//  marker namespaces:
//    - built-in:  description starts with "[teamai] " / command matches a marker
//    - team:      description starts with "[teamai:hook:<id>]"
//  Cursor and Codex hook files carry no description, so team hooks there are
//  tracked via the managed-hooks manifest (see ManagedHooksManifest).
//
//  Reconcile is idempotent and only writes when content actually changes, so an
//  upgraded CLI re-running over an already-injected file produces a zero-diff.

export type HookStatus = 'installed' | 'missing';

/**
 * Tools that enforce a user trust gate on non-managed hooks. Only the public
 * Codex (the OpenAI / ChatGPT Codex app, tool id `codex`) does: it skips a hook
 * whose hash is not recorded as trusted in its `config.toml`, so after every
 * write teamai trusts the hooks it wrote through `codex app-server`
 * (codex-trust.ts, #955). The internal variants (`codex-internal`, `tcodex`)
 * share the codex hooks.json *format* but not this trust gate, so they are
 * intentionally excluded.
 */
const CODEX_TRUST_GATE_TOOLS = new Set(['codex']);

/**
 * True for a tool that gates hooks behind an explicit user trust step (only the
 * public `codex`, and an instance of it). Exported so `hooks inject` / `doctor` can surface it.
 */
export function isCodexTrustGatedTool(tool: string): boolean {
  return CODEX_TRUST_GATE_TOOLS.has(baseToolOf(tool));
}

/**
 * The Codex that trusts what teamai writes for `tool`: for an instance, its own home and, when it sets one, its own
 * command once accepted, which hashes the hooks as that build does; else Codex's own builds in `codexHome`. A team
 * instance's command no one accepted runs no build, so nothing trusts its hooks yet.
 */
function codexTrustAt(tool: string, codexHome: string, { justAccepted = false } = {}): CodexAt | { kind: 'unavailable'; reason: string } {
  const instance = toolOf(tool)?.instance;

  if (instance === undefined) return { codexHome };
  const home = instance.home === undefined ? codexHome : toolHomeOf(tool)?.dir ?? codexHome;

  if (instance.command === undefined) return { codexHome: home };
  // A yes this run gave holds even when the trust file stayed locked and did not record it.
  const accepted = justAccepted ? instance.command : acceptedCommandOf(instance);

  if (accepted === undefined) {
    return { kind: 'unavailable', reason: `${tool}: its command is not accepted on this machine yet, so no Codex build of it runs; run teamai pull in a terminal to review and accept it` };
  }

  return { codexHome: home, commands: [accepted], tool };
}

/**
 * Whether teamai keeps Codex hook trust, and in which Codex home, as the
 * active config says: a workspace or project `config.yaml` can turn it off or
 * move the home without the member's user config showing it.
 */
export type CodexTrustPolicy = { kind: 'enabled'; codexHome: string } | { kind: 'disabled' };

export function codexTrustPolicy(localConfig: Pick<LocalConfig, 'codexTrustEnabled' | 'toolRoots'>): CodexTrustPolicy {
  return localConfig.codexTrustEnabled === false
    ? { kind: 'disabled' }
    : { kind: 'enabled', codexHome: resolveToolRootDir(CODEX_TOOL_ID, DEFAULT_CODEX_ROOT, localConfig.toolRoots) };
}

/**
 * One-line reminder that Codex may require the user to trust newly written
 * hooks before they run, for when teamai could not trust them itself (no
 * `codex` on PATH, a failure, or the member's `codexTrustEnabled: false`).
 * Shared with `doctor` (installed-hooks note) so the wording stays identical.
 */
export function codexTrustReminder(): string {
  return 'Codex hooks written, but Codex may require you to review/trust them before they run — open /hooks or Settings → Hooks in Codex to trust them. '
    + 'Until you do, a project\'s team rules do not reach Codex: they come through those hooks.';
}

/**
 * Report what trusting the written Codex hooks did. `all` is for commands that
 * write hooks on request (`init`, `hooks inject`); `problems` is for an
 * interactive pull, which only speaks up when trusting failed or Codex keeps a
 * project untrusted.
 */
export function reportCodexTrust(trust: CodexTrust | undefined, mode: 'all' | 'problems'): void {
  if (!trust) return;

  if (trust.skew) log.warn(codexBuildSkewMessage(trust.skew));

  switch (trust.kind) {
    case 'trusted':
      if (trust.hooks > 0 && mode === 'all') log.success(`Trusted ${trust.hooks} teamai hook(s) in Codex`);
      else log.debug(`Codex: trusted ${trust.hooks} teamai hook(s)`);

      return;
    case 'project-untrusted':
      log.warn(`Codex marks ${trust.project} as untrusted, so it does not load teamai's project hooks or MCP configuration. `
        + 'teamai leaves that choice to you: trust the project in Codex to load its configuration.');

      return;
    case 'unaccepted':
      warnOnce(`Did not trust the teamai hooks of ${trust.tool} in Codex: only its own command trusts them, and no one has accepted that command on this machine. `
        + 'Run `teamai pull` in a terminal to review and accept it; until then Codex may skip those hooks.');

      return;
    case 'disabled':
    case 'unavailable':
      if (mode === 'all') log.warn(codexTrustReminder());
      else log.debug(`Codex hooks not trusted: ${trust.kind === 'disabled' ? 'codexTrustEnabled is false' : trust.reason}`);

      return;
    case 'failed':
      log.warn(`Could not trust the teamai hooks in Codex (${trust.reason}). ${codexTrustReminder()}`);

      return;
    default: {
      const unhandled: never = trust;

      return unhandled;
    }
  }
}

/** Known teamai command substrings used to identify built-in / legacy hooks. */
const TEAMAI_COMMAND_MARKERS = [
  'teamai pull', 'teamai update', 'teamai track', 'teamai dashboard', 'teamai contribute-check',
  'teamai auto-recall', 'teamai todowrite-hint', 'teamai mr-hint', 'teamai hook-dispatch',
];

/**
 * Whether `command` is one of the built-in or legacy teamai hook commands.
 * This is how teamai recognizes its own entries in every hook format except
 * Claude's description prefix. A command that merely invokes teamai is not
 * one: a member or team hook can run `teamai env exec`, `teamai recall` and
 * so on.
 */
function isMarkedTeamaiHookCommand(command: string): boolean {
  return TEAMAI_COMMAND_MARKERS.some((marker) => command.includes(marker));
}

/** A Cursor dispatcher entry, which a built-ins-only pass must leave for its bridge. */
function isCursorTeamDispatcherCommand(command: string): boolean {
  return command.includes('hook-dispatch') && command.includes('--tool cursor') && command.includes('--team-hooks');
}

/**
 * Whether `command` invokes any teamai subcommand. A conservative probe for
 * uninstall deciding a hook file may hold teamai's entries, never proof that
 * an entry is teamai's: only {@link isMarkedTeamaiHookCommand} and a managed
 * record say that, and reconciliation must not delete a member or team hook
 * just because it runs teamai.
 */
function isTeamaiHookCommand(command: string): boolean {
  return /(?:^|"|\s)teamai\s/.test(command);
}

/** Filter team defs down to those that apply to the given tool. */
function teamDefsForTool(teamDefs: HookDef[], tool: string): HookDef[] {
  return teamDefs.filter((d) => !d.tools || d.tools.includes(tool));
}

/**
 * Whether `settingsPath` is `tool`'s hook file in the member's own tool home, the root `toolRoots` records included, or
 * a project file a repository may commit.
 */
function hookFileDestination(tool: string, settingsPath: string, toolRoots: LocalConfig['toolRoots']): 'user' | 'project' {
  const file = path.resolve(expandHome(settingsPath));
  const homes = [toolHomeOf(tool)?.dir, recordedToolRootDir(tool, toolRoots) ?? undefined];

  return homes.some((home) => home !== undefined && isWithin(file, home)) ? 'user' : 'project';
}

/**
 * Build the per-tool desired HookDef set: built-in (A) followed by team (B).
 * `teamOnly` leaves the built-ins out, for a file that holds team hooks only
 * (the main checkout's, see MAIN_CHECKOUT_TEAM_HOOK_TOOLS).
 */
function desiredDefs(
  tool: string,
  teamDefs: HookDef[],
  opts: { builtinOverride?: BuiltinHookOverride; teamOnly?: boolean; builtinForm?: BuiltinHookForm },
): HookDef[] {
  // A bridged tool's file holds its team hooks alone: its bridge dispatches the built-ins itself.
  const builtins = opts.teamOnly || (isBridgedTeamHookTool(tool) && tool !== 'cursor')
    ? [] : applyBuiltinOverride(builtinHookDefs(tool, opts.builtinForm), opts.builtinOverride);

  return [...builtins, ...teamDefsForTool(teamDefs, tool)];
}

// ─── Reconcile options & manifest ───────────────────────────

export interface ReconcileHooksOptions {
  /** Remove all teamai-managed hooks instead of injecting the desired set. */
  removeAll?: boolean;
  /** Mark Copilot user built-ins so legacy project copies yield during migration. */
  copilotGlobal?: string;
  /**
   * Path to the managed-hooks manifest (~/.teamai/managed-hooks.json). Required
   * to track Cursor team hooks (their commands carry no teamai marker). When
   * omitted, only built-in (A) hooks are managed — used by the legacy
   * builtin-only public API.
   */
  manifestPath?: string;
  /** Legacy ownership of the same project file, transferred after reconciliation. */
  legacyManifestPath?: string;
  /** §4.8 team override of built-in hooks (disabled / timeout). */
  builtinOverride?: BuiltinHookOverride;
  /** The form of the built-ins in this file: `reconcileHooks` sets it (`builtinHookFormOf`). */
  builtinForm?: BuiltinHookForm;
  /** Where `reconcileHooks` reads that form from; `version` when unset. */
  builtinFormFrom?: BuiltinHookFormSource;
  /** The member's recorded roots, so a hook file under one is read as theirs (`hookFileDestination`). */
  toolRoots?: LocalConfig['toolRoots'];
  /** Project root used to gate non-self project-scope team hooks. */
  teamHookProjectRoot?: string;
  /** The roots of a workspace's children, which the gate leaves out (#913). */
  teamHookChildRoots?: readonly string[];
  /**
   * The team hook ids a workspace holds back (#913): this tool's entries for
   * them stay as installed, and so do their records. None is added.
   */
  heldTeamHookIds?: readonly string[];
  /**
   * Write the team hooks alone: the built-ins are not desired here, and any
   * built-in entry found in the file is removed. Team entries are owned only
   * when the manifest records them, or when they equal a render of a team hook
   * from `teamHookHistory`; a matching command alone is not ownership.
   */
  teamOnly?: boolean;
  /** Render CodeBuddy project hooks through its Windows IDE/CLI dual-runner dispatcher. */
  codebuddyDualRunner?: boolean;
  /** The on-disk format to reconcile, when a bridge file differs from the tool's native format. */
  hookFormatOverride?: HookFormat;
  /** The manifest key to own, when one tool also has a separate bridge file. */
  manifestKey?: string;
  /**
   * With `removeAll`, leave the built-in entries: another install runs them
   * from the same file. Read by the settings.json format, the one a
   * workspace shares with the user scope in HOME.
   */
  keepBuiltins?: boolean;
  /** Shared main-checkout ownership to reconcile before changing this file. */
  mainCheckout?: MainCheckoutHooks;
  /** The team's hooks at every revision, to recognize entries the manifest does not record (#993). */
  teamHookHistory?: TeamHookHistory;
  /**
   * Without a manifest, still treat every entry carrying a team hook's marker
   * as teamai's: the pass removes them and records nothing. For self mode's
   * tracked settings while the team hooks live in `settings.local.json` (#915).
   */
  dropTeamEntries?: boolean;
  /** The active config's Codex trust; without it, a write that moves a Codex group writes no trust and starts no Codex. */
  codexTrust?: CodexTrustPolicy;
  /**
   * Judge the file by the manifest's records and leave them as they are. For a
   * copy of the hooks an earlier release wrote elsewhere, cleaned before the
   * file the records describe, whose own pass then consumes them (#1221).
   */
  keepRecords?: boolean;
}

/** Every team hook any revision of the team repo's hook files declares, read once. */
export type TeamHookHistory = () => Promise<HookDef[]>;

/** `TeamHookHistory` of `localConfig`'s team repo: empty when git cannot read it, or for an HTTP-backed team. */
export function teamHookHistory(localConfig: LocalConfig): TeamHookHistory {
  let defs: Promise<HookDef[]> | undefined;

  return () => defs ??= (async () => {
    if (localConfig.repo.kind === 'http') return [];
    const layout = entryLayout('hooks');
    const versions = await historicalContents(localConfig.repo.localPath, layout.dir) ?? [];
    const unique = new Map<string, HookDef>();

    for (const version of versions) {
      const content = version.content.toString('utf8');

      if (path.posix.basename(version.path) !== layout.file) {
        // A hook folder's HOOK.yaml (#1787).
        const def = historicalFolderHookDef(localConfig, version.path, content);

        if (def) unique.set(JSON.stringify(def), def);
        continue;
      }

      for (const hook of parseTeamHooks(content) ?? []) {
        const def = teamHookToDef(hook);
        unique.set(JSON.stringify(def), def);
      }
    }

    return [...unique.values()];
  })();
}

/**
 * The lines a pull prints for the entries of this checkout's main-checkout
 * hook files it keeps as the member's (#993), for `doctor`. Read-only.
 */
export async function keptTeamHookEntries(teamConfig: TeamaiConfig, localConfig: LocalConfig): Promise<string[]> {
  const mainCheckout = await resolveMainCheckoutHooks(localConfig, teamConfig.toolPaths);

  if (!mainCheckout) return [];
  const manifest = await readManifest(mainCheckout.manifestPath);
  const legacy = await readManifest(legacyManagedHooksPath(mainCheckout.root));
  const history = teamHookHistory(localConfig);
  const kept: string[] = [];

  for (const [tool, file] of Object.entries(mainCheckout.files)) {
    if (!await pathExists(file)) continue;
    const recorded = [...manifest[tool] ?? [], ...tool === CODEX_TOOL_ID ? legacy[tool] ?? [] : []];
    kept.push(...(await judgeUnrecordedTeamEntries(file, tool, [], recorded, { teamOnly: true, teamHookHistory: history })).kept);
  }

  return kept;
}

/**
 * Whether a hook file holds an entry no record claims that equals the render of
 * exactly one team hook (#993): teamai's, for uninstall to find a file whose
 * records are lost. Read-only.
 */
export async function hasUnrecordedTeamHooks(
  settingsPath: string,
  tool: string,
  opts: Pick<ReconcileHooksOptions, 'teamHookHistory' | 'teamHookProjectRoot' | 'teamOnly'>,
): Promise<boolean> {
  return (await judgeUnrecordedTeamEntries(settingsPath, tool, [], [], opts)).adopted.length > 0;
}

const OptionalTextSchema = z.string().optional().catch(undefined);

/** One hook of a hook file entry, as teamai reads it: a field of another type reads as absent. */
const FileHookSchema = z.object({
  type: OptionalTextSchema,
  command: OptionalTextSchema,
  commandWindows: OptionalTextSchema,
  args: z.array(z.unknown()).optional().catch(undefined),
  timeout: z.number().optional().catch(undefined),
  additionalContextLimit: z.int().nonnegative().optional().catch(undefined),
  async: z.boolean().optional().catch(undefined),
}).catch({});

/**
 * An entry of a hook file, in any tool's format, as teamai reads it. The member may
 * have edited it: a field of another type reads as absent, but `matcher` stays as
 * written, so one that is not a string still matches no hook.
 */
const HookFileEntrySchema = z.object({
  type: OptionalTextSchema,
  matcher: JsonValueSchema.optional(),
  description: OptionalTextSchema,
  command: OptionalTextSchema,
  bash: OptionalTextSchema,
  powershell: OptionalTextSchema,
  hooks: z.array(FileHookSchema).optional().catch(undefined),
});

type HookFileEntry = z.infer<typeof HookFileEntrySchema>;

/** The fields teamai reads from a hook file entry, or null for an entry that is not a JSON object. */
function hookFileEntryOf(entry: JsonValue | undefined): HookFileEntry | null {
  const parsed = HookFileEntrySchema.safeParse(entry);

  return parsed.success ? parsed.data : null;
}

/**
 * The events of a hook file in `format`, each with its entries as written, or
 * null when the file holds no events object. The member may have edited it: an
 * event that is not a list holds no entries.
 */
function hookEventsOf(json: JsonValue | null, format: HookFormat): Map<string, JsonValue[]> | null {
  const block = isJsonObject(json) ? json.hooks : undefined;
  const events = format === 'zcode' ? (isJsonObject(block) ? block.events : undefined) : block;

  if (!isJsonObject(events)) return null;

  return new Map(Object.entries(events).map(([event, entries]) => [event, Array.isArray(entries) ? entries : []]));
}

/** The first handler's command of a Codex hook group as the member's file holds it, or '' when it has none. */
export function codexGroupCommand(group: JsonValue | undefined): string {
  return hookFileEntryOf(group)?.hooks?.[0]?.command ?? '';
}

/** The event key and entry a reconciler writes for a hook. */
interface HookRender {
  event?: string;
  entry: JsonValue;
}

/** A team hook's render. */
interface TeamHookRender extends HookRender {
  def: HookDef;
}

/**
 * Whether a parsed value is JSON, checked without copying it: a copy would drop
 * a `__proto__` key the file holds, and the value is written back.
 */
function isJsonValue(value: unknown): value is JsonValue {
  return JsonValueSchema.safeParse(value).success;
}

/** What `judgeUnrecordedTeamEntries` found in a hook file. */
interface UnrecordedTeamEntries {
  /** Records for the entries that equal exactly one team hook's render: teamai's, handled as recorded ones. */
  adopted: ManagedHookRecord[];
  /** A line naming each entry kept as the member's. */
  kept: string[];
}

/**
 * The entries of a hook file that no record in `recorded` owns, judged against
 * teamai's render of every team hook for `tool` in the file's own format, as
 * its reconciler writes it: today's (`scopedDefs`) and at every revision in the
 * team repo's history (#993). One equal to the render of exactly one hook is
 * adopted. In a team-only file (the main checkout's) a Claude entry carrying a
 * team hook's marker that equals none is the member's, and named; so is an
 * entry, in any file, equal to the renders of more than one hook. Other entries
 * are the member's own hooks, left alone as always; entries teamai's built-in
 * markers already claim are not judged. Read-only.
 */
async function judgeUnrecordedTeamEntries(
  settingsPath: string,
  tool: string,
  scopedDefs: HookDef[],
  recorded: ManagedHookRecord[],
  opts: ReconcileHooksOptions,
): Promise<UnrecordedTeamEntries> {
  const result: UnrecordedTeamEntries = { adopted: [], kept: [] };
  const format = hookFormatOf(tool, opts.hookFormatOverride);

  // A Claude file outside a project is swept by marker: every marked entry is teamai's already.
  if (!opts.teamHookHistory || (format === 'claude' && !opts.teamOnly && !opts.teamHookProjectRoot)) return result;
  const file = expandHome(settingsPath);
  const json = await readJson<JsonValue>(file);
  const block = isJsonObject(json) ? json.hooks : undefined;
  const hooks = format === 'zcode' ? (isJsonObject(block) ? block.events : undefined) : block;

  if (!isJsonObject(hooks)) return result;

  const zcodeLauncher = zcodeLauncherPath(file);

  // The event key and entry each reconciler writes for a hook.
  const render = (def: HookDef): HookRender => {
    switch (format) {
      case 'cursor': return { event: CLAUDE_TO_CURSOR_EVENTS[def.event], entry: toCursorEntry(def) };
      case 'copilot': return { event: CLAUDE_TO_COPILOT_EVENTS[def.event], entry: toCopilotEntry(def) };
      case 'zcode': return { event: def.event, entry: toZcodeEntry(def, zcodeLauncher) };
      case 'codex': return { event: def.event, entry: toCodexEntry(def) };
      default: return { event: def.event, entry: toClaudeEntry(def) };
    }
  };

  let renders: TeamHookRender[] | undefined;

  const loadRenders = async () => {
    if (renders) return renders;
    const history = await opts.teamHookHistory!();
    const historicalDefs = scopedTeamDefs(history, opts.teamHookProjectRoot, { tool, file }, false, opts.teamHookChildRoots);

    // A render under the previous host guard still proves ownership.
    if (format === 'claude' && tool === 'claude') historicalDefs.push(...scopedTeamDefs(history, opts.teamHookProjectRoot, { tool, file }, true, opts.teamHookChildRoots));

    return renders = [...teamDefsForTool(scopedDefs, tool), ...teamDefsForTool(historicalDefs, tool)]
      .flatMap((def) => {
        const current = { def, ...render(def) };

        if (format !== 'codex') return [current];
        // Older Codex entries have no label; only their exact render proves ownership.
        const legacy = toCodexEntry(def);
        delete legacy.hooks[0].statusMessage;

        return [current, { def, event: def.event, entry: legacy }];
      });
  };

  const marked = isMarkedTeamaiHookCommand;
  // A held hook's entry (#913) is judged even where the format's built-in handling would claim it.
  const held = new Set(opts.removeAll ? [] : opts.heldTeamHookIds ?? []);

  // Whether the format's built-in handling claims an entry by its command.
  const builtinClaims = (commands: string[]): boolean =>
    (format === 'cursor' || format === 'copilot' || format === 'zcode') && commands.some(marked);

  // The commands each reconciler owns an entry by; none for an entry its built-in handling claims while nothing is held.
  const commandsOf = (event: string, entry: HookFileEntry | null): string[] => {
    if (!entry) return [];
    const unlessBuiltin = (commands: string[]): string[] => held.size === 0 && builtinClaims(commands) ? [] : commands;

    switch (format) {
      case 'cursor': {
        const { command } = entry;

        return command === undefined ? [] : unlessBuiltin([command]);
      }

      case 'copilot': return unlessBuiltin(copilotEntryCommands(entry));
      case 'zcode': {
        const command = zcodeEntryCommand(entry);

        return command ? unlessBuiltin([command]) : [];
      }

      default: {
        const command = entry.hooks?.length === 1 && entry.hooks[0].type === 'command' ? entry.hooks[0].command : undefined;

        return command !== undefined && !isExactBuiltinEntry(event, tool, entry) ? [command] : [];
      }
    }
  };

  for (const [event, entries] of Object.entries(hooks)) {
    if (!Array.isArray(entries)) continue;

    for (const [index, entry] of entries.entries()) {
      const read = hookFileEntryOf(entry);
      const commands = commandsOf(event, read);

      if (!read || commands.length === 0) continue;
      const command = commands[0];
      const marker = format === 'claude' ? teamHookIdOf(read.description) : null;

      // Only a marked entry can equal a Claude render, whose description carries the marker.
      if (format === 'claude' && marker === null) continue;

      const owned = recorded.some((record) => format === 'claude'
        ? record.event === event && (record.matcher ?? '*') === (read.matcher ?? '*') && record.command === command && record.id === marker
        : format === 'codex' && tool === CODEX_TOOL_ID
          ? ownsCodexEntry(record, event, index, entries)
          : commands.includes(record.command));

      if (owned) continue;
      // A hook folder's earlier revision renders its folder at any version (#1787).
      const anyVersion = (value: JsonValue): JsonValue => mapStrings(value, DeliveredFolders.withoutVersions);
      const sameAnyVersion = (rendered: JsonValue, installed: JsonValue): boolean => isDeepStrictEqual(anyVersion(rendered), anyVersion(installed));
      let matches = (await loadRenders()).filter((r) => r.event === event && sameAnyVersion(r.entry, entry));
      // A held entry installed before a child was set up carries that day's gate (#913): with only
      // this workspace's gate rendered for today's children, it equals the render of the one held
      // hook it is. It is adopted as installed; the held pass then gates it again.
      let installedCommand: ((def: HookDef) => string) | undefined;

      if (matches.length === 0 && held.size > 0 && opts.teamHookProjectRoot) {
        const root = opts.teamHookProjectRoot;
        const childRoots = opts.teamHookChildRoots ?? [];
        const regated = mapStrings(entry, (value) => regateTeamHookCommand(value, root, childRoots) ?? value);
        const candidates = (await loadRenders()).filter((r) => r.event === event && sameAnyVersion(r.entry, regated));
        const candidateIds = new Set(candidates.map((r) => r.def.key));

        if (candidateIds.size === 1 && held.has(candidates[0].def.key)) {
          matches = candidates;
          installedCommand = (def) => commands.find((c) => regateTeamHookCommand(c, root, childRoots) === def.command) ?? def.command;
        }
      }

      const ids = [...new Set(matches.map((r) => r.def.key))];

      if (builtinClaims(commands) && !(ids.length === 1 && held.has(ids[0]))) continue;

      if (ids.length === 1) {
        const { def } = matches[0];
        // The command as installed: a folder's version is the entry's, not the render's.
        const asInstalled = commands.find((installed) => DeliveredFolders.withoutVersions(installed) === DeliveredFolders.withoutVersions(def.command)) ?? def.command;
        const adopted: ManagedHookRecord = { id: ids[0], event: def.event, command: installedCommand?.(def) ?? asInstalled };

        if (def.matcher && def.matcher !== '*') adopted.matcher = def.matcher;

        if (format === 'codex' && tool === CODEX_TOOL_ID) {
          adopted.codexEntryIndex = index;
          // SAFETY: the entry equals a Codex render (toCodexEntry's CodexHookMatcher), or does once
          // mapStrings regates it, which swaps strings for strings and keeps every field's place.
          adopted.codexEntry = entry as CodexHookMatcher;
        }

        result.adopted.push(adopted);
      } else if (ids.length > 1) {
        result.kept.push(`Kept the ${event} hook entry in ${settingsPath}: it matches more than one team hook (${ids.join(', ')}), `
          + 'so teamai cannot tell which one it is. Delete it if it is a copy teamai wrote.');
      } else if (marker !== null && opts.teamOnly) {
        result.kept.push(`Kept the ${event} hook entry ${marker} in ${settingsPath}: it is not teamai's (no delivery record, `
          + `and it matches no team version of hook ${marker}). Delete it if you no longer need it.`);
      }
    }
  }

  return result;
}

/** One injected team hook recorded in the manifest. */
export type ManagedHookRecord = {
  id: string;
  event: string;
  matcher?: string;
  command: string;
  /** Codex matcher-group position and complete definition written by reconciliation. */
  codexEntryIndex?: number;
  codexEntry?: CodexHookMatcher;
};

/** ~/.teamai/managed-hooks.json — team hooks injected per tool. */
export type ManagedHooksManifest = Record<string, ManagedHookRecord[]>;

/** Remove the records owned by `tool`'s Claude-format bridge, and the manifest once nothing else needs it. */
export async function forgetBridgedTeamHookManifest(manifestPath: string, tool: string): Promise<void> {
  const manifest = await readManifest(manifestPath);
  const manifestKey = tool === 'cursor' ? `${tool}:bridge` : tool;

  if (!Object.hasOwn(manifest, manifestKey)) return;
  delete manifest[manifestKey];

  if (Object.keys(manifest).length === 0) await rm(expandHome(manifestPath), { force: true });
  else await writeJson(expandHome(manifestPath), manifest);
}

/**
 * Install the built-in hooks alone, for a team set that did not resolve:
 * `with-overrides` in each tool missing one of them, applying the given
 * overrides; `defaults-where-none` only in a tool with no teamai hook at all,
 * for when hooks/hooks.yaml does not parse and the overrides are unknown.
 */
export type BuiltinsOnly = 'with-overrides' | 'defaults-where-none';

async function readManifest(manifestPath: string): Promise<ManagedHooksManifest> {
  const data = await readJson<ManagedHooksManifest>(expandHome(manifestPath));

  return isJsonObject(data) ? data : {};
}

/** ~/.teamai/managed-main-checkout-hooks.json — team hooks injected into the main checkout, with checkout tracking. */
export interface SharedHooksManifest {
  checkouts?: Record<string, string[]> | string[];
  [tool: string]: ManagedHookRecord[] | Record<string, string[]> | string[] | undefined;
}

export function getToolCheckouts(manifest: SharedHooksManifest, tool: string): string[] {
  if (Array.isArray(manifest.checkouts)) {
    return manifest.checkouts;
  }

  const list = manifest.checkouts?.[tool];

  return Array.isArray(list) ? list : [];
}

export function setToolCheckouts(manifest: SharedHooksManifest, tool: string, checkouts: string[]): void {
  const existing = manifest.checkouts;

  const byTool = Array.isArray(existing)
    ? Object.fromEntries(MAIN_CHECKOUT_TEAM_HOOK_TOOLS.map((t) => [t, [...existing]]))
    : existing || {};

  byTool[tool] = checkouts;
  manifest.checkouts = byTool;
}

/** Release registration even when the checkout's hook file was already deleted. */
export async function unregisterCheckoutFromSharedManifest(
  manifestPath: string,
  checkout: string,
  tools: readonly string[],
): Promise<void> {
  const manifest = await readJson<SharedHooksManifest>(expandHome(manifestPath));

  if (!manifest) return;
  const canonical = canonicalProjectRoot(checkout);
  let changed = false;

  for (const tool of MAIN_CHECKOUT_TEAM_HOOK_TOOLS) {
    if (!tools.includes(tool)) continue;
    const registered = getToolCheckouts(manifest, tool);
    const remaining = registered.filter((root) => canonicalProjectRoot(root) !== canonical);

    if (remaining.length === registered.length) continue;
    setToolCheckouts(manifest, tool, remaining);
    changed = true;
  }

  if (changed) await writeJson(expandHome(manifestPath), manifest);
}

/**
 * Move what a release before #993 recorded in `<root>/.teamai/managed-hooks.json`
 * into this checkout's manifest in the data home: the Copilot records in a
 * project scope, every record in self mode. The other records stay there for
 * the pre-#370 Codex import and the legacy hook sweep. The file is deleted
 * once empty, unless git tracks it: doctor names a tracked one. Idempotent;
 * an unreadable file is left alone.
 */
export async function migrateLegacyManagedHooks(localConfig: LocalConfig): Promise<void> {
  if (localConfig.scope !== 'project' || !localConfig.projectRoot) return;
  const legacyPath = legacyManagedHooksPath(localConfig.projectRoot);
  const legacy = await readJson<ManagedHooksManifest>(legacyPath);

  if (!isJsonObject(legacy)) return;
  const moving = Object.keys(legacy).filter((tool) => isSelfMode(localConfig) || tool === COPILOT_TOOL_ID);

  if (moving.length > 0) {
    const manifestPath = getManagedHooksPath(localConfig);
    const manifest = await readManifest(manifestPath);

    for (const tool of moving) {
      const records = manifest[tool] ?? [];

      for (const record of legacy[tool] ?? []) {
        if (!records.some((r) => isDeepStrictEqual(r, record))) records.push(record);
      }

      if (records.length > 0) manifest[tool] = records;
      delete legacy[tool];
    }

    await writeJson(manifestPath, manifest);
  }

  if (Object.keys(legacy).length === 0) {
    const { gitTracks } = await import('./git-exclude.js');

    if ((await gitTracks(legacyPath)).kind === 'untracked') {
      await rm(legacyPath, { force: true });

      return;
    }
  }

  if (moving.length > 0) await writeJson(legacyPath, legacy);
}

/** Team hooks to record in the manifest for a tool (empty when removing). */
function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'"'"'`)}'`;
}

/** Quote a value for a PowerShell single-quoted string. */
function powershellQuote(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

function powershellPathPrefix(root: string): string {
  return /[\\/]$/.test(root) ? root : `${root}\\`;
}

function powershellPathCondition(root: string): string {
  const quoted = powershellQuote(root);
  const prefix = powershellQuote(powershellPathPrefix(root));

  return `($teamaiPwd.Equals(${quoted}, [StringComparison]::OrdinalIgnoreCase) -or $teamaiPwd.StartsWith(${prefix}, [StringComparison]::OrdinalIgnoreCase))`;
}

function powershellProjectGate(command: string, projectRoot: string, childRoots: readonly string[]): string {
  const rootCondition = powershellPathCondition(projectRoot);
  const childCondition = childRoots.map((child) => powershellPathCondition(canonicalProjectRoot(child))).map((condition) => `-not (${condition})`).join(' -and ');
  const run = childCondition ? `if (${childCondition}) { ${command} }` : command;

  return `$teamaiPwd = $PWD.Path; if (${rootCondition}) { ${run} }`;
}

export function canonicalProjectRoot(projectRoot: string): string {
  try { return realpathSync.native(projectRoot); } catch { return path.resolve(projectRoot); }
}

/**
 * The same project root as the shell that runs the hook names its cwd.
 *
 * On Windows every hook runner is an MSYS shell — CodeBuddy's required Git
 * Bash, WorkBuddy's bundled PortableGit — and MSYS exposes a drive-letter path
 * as `/c/proj`, never as the `C:\proj` a Windows path resolves to. A gate that
 * compares `$PWD` against the Windows spelling therefore never matches, and the
 * project's team hooks silently never run: `canonicalProjectRoot()` returns the
 * native form, so the comparison has to be made in the form the shell uses.
 *
 * Drive roots lose their trailing separator (`C:\` → `/c`), which is how MSYS
 * spells them. A path that already has no drive letter (Linux, macOS) is
 * returned unchanged, and so is a UNC path (`\\server\share`), whose MSYS form
 * this does not attempt.
 */
function msysProjectRoot(root: string): string {
  const drive = /^([A-Za-z]):[\\/]*(.*)$/.exec(root);

  if (!drive) return root;

  return `/${drive[1].toLowerCase()}/${drive[2].replace(/\\/g, '/')}`.replace(/\/+$/, '') || '/';
}

/**
 * Embed a Windows path in a cmd.exe command line so the child receives it
 * byte-for-byte.
 *
 * A path interpolated into cmd text is re-parsed: `%…%` expands and
 * `& ^ ( ) | < >` act on the line even inside double quotes, so a project at
 * `C:\src\x&whoami&` would run part of its own name every time a hook fires.
 * Caret escapes stop that during cmd's parsing, but cmd consumes them before
 * CreateProcess and the child then re-splits the line, where a caret cannot
 * keep a space in one token. Emitting the quotes as `^"` covers both: cmd
 * consumes the caret and hands over a real quote, so the value reaches the
 * child literally and spaces stay inside one argument.
 */
function cmdLiteral(value: string): string {
  return `^"${value.replace(/[%^&()<>|,;=]/g, (ch) => `^${ch}`)}^"`;
}

/**
 * cmd.exe equivalent of the POSIX project gate, as a prefix that resolves to
 * true only inside `root`.
 *
 * Read-only: this gate is only ever matched against (isGatedForProject), never
 * rendered. 0.26.0 wrote it for CodeBuddy on Windows; those entries are still
 * on disk, and recognising them is what lets a re-render replace the gate
 * instead of stacking a second one.
 *
 * The cwd is read with a bare `cd`, whose output goes straight into the pipe:
 * unlike `echo %CD%`, the directory name is never part of a parsed command, so
 * `&`, `%` and `^` in it cannot be re-interpreted. `cd` prints no trailing
 * separator, so the root itself needs its own end-anchored test. The
 * separator-suffixed `/b` form covers everything below the root while a
 * sibling that merely shares the prefix (`C:\a\proj` vs `C:\a\proj-2`) does
 * not; `/e` accepts the root's own `C:\a\proj`, and a longer line ending in it
 * is not a valid absolute Windows path. `/l` keeps the pattern literal and
 * `/i` matches the case-insensitive Windows path. The pattern ends in `\\`
 * because findstr's CRT argument parser consumes one backslash.
 */
function cmdProjectGate(root: string): string {
  // A root that ends in a separator (a drive root, `C:\`) would end the quoted
  // literal with a backslash and escape its closing quote, unbalancing the
  // whole command line. Stripping it also leaves the `/b` form matching the
  // drive root's own `C:\` cwd.
  const literal = cmdLiteral(root.replace(/[\\/]+$/, ''));

  return `cd| findstr /i /b /l /c:${literal}\\\\ >nul || cd| findstr /i /e /l /c:${literal} >nul`;
}

/**
 * Keep a project-scope team hook from firing in every project on the machine.
 *
 * Most tools run the gate through a POSIX shell (WorkBuddy's bundled MSYS sh,
 * `bash -lc` for the rest), so their gate is the POSIX form. CodeBuddy's
 * Windows project hooks use their dedicated dispatcher instead because the IDE
 * and CLI parse the same settings entry with different shells. Outside the
 * project a gate is a no-op that exits 0; inside it the payload's own status
 * is passed through.
 *
 * A Windows root is tested in both spellings. The shell names its cwd the MSYS
 * way (`/c/proj`); the native form is kept because it is what previous versions
 * wrote, so a re-render recognises and replaces those entries instead of
 * stacking a second gate beside them. On a non-Windows root the two forms are
 * identical and the gate carries one test.
 *
 * Legacy cmd.exe gates are still recognised on read by isGatedForProject(), so
 * a re-render replaces 0.26.0's cmd gate instead of stacking a second one.
 */
function gateTeamHookCommand(
  command: string,
  projectRoot: string | undefined,
  childRoots: readonly string[] = [],
  shell?: HookDef['shell'],
): string {
  if (!projectRoot) return command;
  const root = canonicalProjectRoot(projectRoot);

  if (shell === 'powershell') return powershellProjectGate(command, root, childRoots);
  const msys = msysProjectRoot(root);
  const quoted = shellQuote(root);

  // In a workspace, a child's folders are the child's own scope (#913): the
  // gate passes there as it does outside the workspace, and the prefix
  // isGatedForProject() reads stays the same.
  const childPatterns = childRoots.flatMap((child) => {
    const canonical = canonicalProjectRoot(child);
    const forms = [...new Set([canonical, msysProjectRoot(canonical)])].map(shellQuote);

    return forms.flatMap((form) => [form, `${form}/*`]);
  });

  const run = childPatterns.length > 0 ? `case "$PWD" in ${childPatterns.join('|')}) ;; *) (${command});; esac` : `(${command})`;

  if (msys === root) {
    return `if [ "$PWD" = ${quoted} ] || case "$PWD" in ${quoted}/*) true;; *) false;; esac; then ${run}; fi`;
  }

  const shellQuoted = shellQuote(msys);

  return `if [ "$PWD" = ${quoted} ] || [ "$PWD" = ${shellQuoted} ]`
    + ` || case "$PWD" in ${quoted}/*|${shellQuoted}/*) true;; *) false;; esac; then ${run}; fi`;
}

/**
 * `command`, a team hook gated for `projectRoot`, gated again with today's
 * `childRoots` (#913); null when it carries no gate this renderer writes.
 */
function regateTeamHookCommand(command: string, projectRoot: string, childRoots: readonly string[]): string | null {
  const codebuddy = regateCodebuddyTeamHookCommand(command, projectRoot, childRoots);

  if (codebuddy !== null) return codebuddy;

  // PowerShell gates are intentionally recognised by their stable assignment
  // prefix. The payload may itself contain braces, so the final `} }` is the
  // delimiter emitted by powershellProjectGate rather than a shallow parser.
  const powershellPrefix = '$teamaiPwd = $PWD.Path; if (';
  const powershellSuffix = ' }';

  if (command.startsWith(powershellPrefix) && command.endsWith(powershellSuffix)) {
    const bodyStart = command.indexOf(') { ', powershellPrefix.length);

    if (bodyStart >= 0) {
      let payload = command.slice(bodyStart + 4, -powershellSuffix.length);
      const childPrefix = 'if (-not (';

      if (payload.startsWith(childPrefix)) {
        const childBody = payload.indexOf(') { ');

        if (childBody >= 0 && payload.endsWith(' }')) payload = payload.slice(childBody + 4, -2);
      }

      return gateTeamHookCommand(payload, projectRoot, childRoots, 'powershell');
    }
  }

  const [head, tail] = gateTeamHookCommand('\0', projectRoot).split('(\0)');

  if (!command.startsWith(head) || !command.endsWith(tail)) return null;
  const run = command.slice(head.length, command.length - tail.length);
  const payload = /^case "\$PWD" in .*?\) ;; \*\) \(([\s\S]*)\);; esac$/.exec(run)?.[1] ?? /^\(([\s\S]*)\)$/.exec(run)?.[1];

  return payload === undefined ? null : gateTeamHookCommand(payload, projectRoot, childRoots);
}

/**
 * The held team hooks' records (#913), each entry in `settingsPath` gated
 * again for today's children: a held hook keeps what it runs, and a child set
 * up while it is held is left out of it like the others. The file is written
 * only when a gate changed; one that does not parse is left to the reconcile.
 */
async function regateHeldTeamHooks(
  settingsPath: string,
  tool: string,
  held: ManagedHookRecord[],
  projectRoot: string,
  childRoots: readonly string[],
): Promise<ManagedHookRecord[]> {
  const regated = new Map<string, string>();

  for (const { command } of held) {
    const next = regateTeamHookCommand(command, projectRoot, childRoots);

    if (next !== null && next !== command) regated.set(command, next);
  }

  if (regated.size === 0) return held;
  const swap = (value: JsonValue): JsonValue => mapStrings(value, (command) => regated.get(command) ?? command);
  const file = expandHome(settingsPath);
  const contents = await readJsonObject(file, hookSyntaxOf(tool));

  if (contents.kind !== 'ok' || !isJsonValue(contents.value)) return held;
  await writeHookFile(file, swap(contents.value));

  // SAFETY: mapStrings keeps every field of a record in place with its JSON type, and swaps only a
  // held command for its regated form, so each result is the record with its commands regated.
  return held.map((record) => swap(record) as ManagedHookRecord);
}

/** Whether `entries[index]` of a hook file's `event` is a held hook's entry (#913). */
type HeldEntryCheck = (event: string, entries: readonly JsonValue[], index: number) => boolean;

/**
 * The check each format makes before any other claim on an entry: one that
 * equals a `held` record (event, matcher, command, and the marker's id in
 * Claude's format) stays as installed, whatever its command runs. In a Claude
 * file of one installation (`byMarker`: no project gate), the marker's id
 * names the entry, so one whose command the member edited stays too. A record
 * keeps one entry. `found` maps each record whose entry the file still holds
 * to the command that entry runs.
 */
function heldEntryCheck(
  tool: string,
  held: readonly ManagedHookRecord[],
  found: Map<ManagedHookRecord, string>,
  byMarker: boolean,
  formatOverride?: HookFormat,
): HeldEntryCheck {
  const format = hookFormatOf(tool, formatOverride);

  const fileEvent = (event: string): string | undefined => format === 'cursor' ? CLAUDE_TO_CURSOR_EVENTS[event]
    : format === 'copilot' ? CLAUDE_TO_COPILOT_EVENTS[event] : event;

  const commandsOf = (entry: HookFileEntry): string[] => {
    switch (format) {
      case 'cursor': return entry.command === undefined ? [] : [entry.command];
      case 'copilot': return copilotEntryCommands(entry);
      case 'zcode': return [zcodeEntryCommand(entry)];
      default: {
        const command = entry.hooks?.length === 1 ? entry.hooks[0].command : undefined;

        return command === undefined ? [] : [command];
      }
    }
  };

  return (event, entries, index) => {
    const entry = hookFileEntryOf(entries[index]);

    if (held.length === 0 || !entry) return false;
    const commands = commandsOf(entry);

    const record = held.find((r) => !found.has(r) && fileEvent(r.event) === event
      && (format === 'codex' && tool === CODEX_TOOL_ID
        ? ownsCodexEntry(r, event, index, entries)
        : (r.matcher ?? '*') === (entry.matcher ?? '*')
          && (format === 'claude' && byMarker || commands.includes(r.command))
          && (format !== 'claude' || teamHookIdOf(entry.description) === r.id)));

    if (record) found.set(record, commands.length === 1 ? commands[0] : record.command);

    return record !== undefined;
  };
}

/** Recognise a project gate written by either renderer (entries outlive a platform switch). */
function isGatedForProject(command: string, projectRoot: string): boolean {
  const root = canonicalProjectRoot(projectRoot);
  const powershellPrefix = powershellProjectGate('\0', root, []).split('\0')[0];

  return isCodebuddyTeamGateForProject(command, root)
    || command.startsWith(powershellPrefix)
    || command.startsWith(`if [ "$PWD" = ${shellQuote(root)} ]`)
    || command.startsWith(cmdProjectGate(root));
}

function isProjectGatedCommand(command: string): boolean {
  return parseCodebuddyTeamGate(command) !== null
    || command.startsWith('$teamaiPwd = $PWD.Path; if (')
    || command.startsWith('if [ "$PWD" = ') || command.startsWith('cd| findstr ');
}

/**
 * Team commands written for `claude` exit when Cursor runs them and its own
 * teamai hooks are installed, or when Copilot CLI runs them and the project
 * delivers the same command to Copilot for the same event and matcher. A
 * claude-only setup is not skipped.
 * Built-in hooks exit inside hook-dispatch instead of here.
 *
 * `tool` here keys the cursor/copilot wrapper, which is orthogonal to the
 * project gate: the gate lost its per-tool form once every render became POSIX
 * (CodeBuddy's Windows hooks run through Git Bash), but this wrapper still
 * needs to know which tool it is rendering for, and `file` which file it
 * renders into: an instance's hooks are in a Claude settings file in a project
 * and in a home of its own in user scope.
 */
function skipWhenAnotherHostLoadsClaudeSettings(def: HookDef, { tool, file }: HookFileTarget, legacyGuard = false): string {
  if (!readsClaudeSettings(tool, { file })) return def.command;

  const guard = legacyGuard ? LEGACY_CLAUDE_HOOK_OTHER_HOST_SKIP
    : claudeHookOtherHostSkip(CLAUDE_TO_COPILOT_EVENTS[def.event], toCopilotEntry(def).matcher, def.command);

  return `${guard}${def.command}`;
}

/**
 * Matches a POSIX gate and captures its *first* quoted root, which is always
 * the native spelling: on Windows the MSYS spelling follows as an optional
 * second test, on a non-Windows root the two are the same and only one is
 * written. Reading the native form back keeps the root comparable with the
 * Windows paths the callers hold.
 */
const POSIX_GATE_ROOT_RE = /^if \[ "\$PWD" = ('(?:[^']|'"'"')*') \](?: \|\| \[ "\$PWD" = '(?:[^']|'"'"')*' \])? \|\| case "\$PWD" in /;

/**
 * The project root a POSIX gate was rendered for, or null for an ungated or
 * cmd.exe-gated command. Only the POSIX form is read: it is the one the tools
 * that moved to the main checkout (MAIN_CHECKOUT_TEAM_HOOK_TOOLS) ever wrote.
 */
function gatedProjectRoot(command: string): string | null {
  const quoted = POSIX_GATE_ROOT_RE.exec(command)?.[1];

  return quoted ? quoted.slice(1, -1).split(`'"'"'`).join("'") : null;
}

/**
 * The project-scope team hook file, relative to the main checkout, of each
 * tool that reads it from every linked worktree of the repository (#955):
 * Claude Code reads `<main>/.claude/settings.local.json` in a worktree without
 * a `.claude/` of its own, and Codex reads `<main>/.codex/hooks.json` (under
 * the main checkout's trust) once the worktree has a `.codex/` directory, which
 * its SessionStart creates (seedProjectAgentRoot). A non-self project scope
 * writes these tools' team hooks there, ungated, so every checkout shares one
 * set of entries and Codex one set of trust keys; their built-in hooks stay in
 * HOME, which every worktree reads from its first session. Every other tool
 * keeps its team hooks in HOME behind a `$PWD` gate.
 */
type MainCheckoutTeamHookTool = { [T in ToolId]: DescriptorOf<T>['hooks']['teamHooks'] extends 'main-checkout' ? T : never }[ToolId];

const MAIN_CHECKOUT_TEAM_HOOK_TOOLS = TOOL_IDS.filter((tool): tool is MainCheckoutTeamHookTool => descriptorOf(tool).hooks.teamHooks === 'main-checkout');

/** Where a non-self project scope keeps Claude/Codex team hooks. */
export interface MainCheckoutHooks {
  /** The main checkout (realpath), or the current workspace when Git cannot locate a main checkout. */
  root: string;
  /** The current checkout's projectRoot. */
  current?: string;
  /** Without a main checkout each workspace keeps its own files. */
  worktreeScoped: boolean;
  /** Manifest of the team hooks written in this target root. */
  manifestPath: string;
  /**
   * The manifest an older CLI kept for this target in the current checkout's
   * own data home, when that differs from `manifestPath` (#373). Its records
   * are adopted so the entries it appended are reconciled once.
   */
  checkoutManifestPath?: string;
  /**
   * Another checkout's install also uses the entries in `manifestPath`, so
   * removal from this one takes back only `checkoutManifestPath`'s records.
   */
  sharedWithOtherInstall?: boolean;
  /** Configured project-scope targets; Claude uses settings.local.json beside its settings file. */
  files: Readonly<Record<string, string>>;
}

/**
 * The main checkout a non-self project scope writes its Claude and Codex team
 * hooks into, or null when its hooks do not go there: user scope, self mode
 * (which writes every hook into its own checkout), or a project rooted at HOME,
 * whose "main checkout" files are the HOME files themselves.
 */
export async function resolveMainCheckoutHooks(
  localConfig: LocalConfig,
  toolPaths: Record<string, { settings?: string }>,
): Promise<MainCheckoutHooks | null> {
  if (localConfig.scope !== 'project' || !localConfig.projectRoot || isSelfMode(localConfig)) return null;
  const { root, worktreeScoped } = await mainCheckoutOf(localConfig.projectRoot);

  if (root === canonicalProjectRoot(getUserHome())) return null;

  const files = Object.fromEntries(MAIN_CHECKOUT_TEAM_HOOK_TOOLS.flatMap((tool) => {
    const settings = toolPaths[tool]?.settings;

    if (!settings) return [];
    const relative = tool === 'claude' ? path.join(path.dirname(settings), 'settings.local.json') : settings;

    return [[tool, path.join(root, relative)]];
  }));

  const manifestName = 'managed-main-checkout-hooks.json';
  const checkoutHome = getDataHome(localConfig);
  const partitioned = checkoutHome !== getTeamaiHome('project', localConfig.projectRoot);

  if (worktreeScoped || partitioned) {
    const manifestRoot = path.join(getDataHome(localConfig), 'workspaces', managedMcpWorkspaceId(root));
    const anchors = await resolveAnchors(root);

    const original = anchors?.repoAnchor === await gitCommonDir(root)
      || anchors?.repoAnchor === root;

    const hooks: MainCheckoutHooks = {
      root, current: canonicalProjectRoot(localConfig.projectRoot), worktreeScoped,
      manifestPath: path.join(manifestRoot, manifestName), files,
    };

    if (!worktreeScoped && original) hooks.checkoutManifestPath = path.join(checkoutHome, manifestName);

    return hooks;
  }

  // Every checkout shares the main checkout's files, so their ownership lives
  // in the main checkout's data home. An un-migrated linked worktree has a data
  // home of its own, in the checkout, where a separate record would append the
  // entries again. A main checkout without a config of its own still has one
  // data home: the in-checkout one its config would use.
  const current = canonicalProjectRoot(localConfig.projectRoot);
  const checkoutManifestPath = path.join(checkoutHome, manifestName);

  if (root === current || checkoutHome !== getTeamaiHome('project', localConfig.projectRoot)) {
    const sharedWithOtherInstall = await isSharedWithOtherInstall(root, current, checkoutManifestPath, true);

    return { root, current, worktreeScoped, manifestPath: checkoutManifestPath, sharedWithOtherInstall, files };
  }

  const { detectProjectConfig } = await import('./config.js');
  const mainConfig = await pathExists(root) ? await detectProjectConfig(root).catch(() => null) : null;
  const sharedHome = mainConfig ? getDataHome(mainConfig) : getTeamaiHome('project', root);
  const sharedManifestPath = path.join(sharedHome, manifestName);

  if (sharedHome === checkoutHome) {
    const sharedWithOtherInstall = await isSharedWithOtherInstall(root, current, checkoutManifestPath, mainConfig !== null);

    return { root, current, worktreeScoped, manifestPath: checkoutManifestPath, sharedWithOtherInstall, files };
  }

  return {
    root,
    current,
    worktreeScoped,
    manifestPath: sharedManifestPath,
    checkoutManifestPath,
    sharedWithOtherInstall: await isSharedWithOtherInstall(root, current, sharedManifestPath, mainConfig !== null),
    files,
  };
}

/**
 * Every checkout of `root`'s repository but `root`. Git registers each linked
 * worktree under `<common dir>/worktrees`: with none there, `root` is the only
 * checkout, and no `git worktree list` is spawned.
 */
async function worktreesBesideRoot(root: string): Promise<string[]> {
  const commonDir = await gitCommonDir(root);
  const linked = commonDir && await readdir(path.join(commonDir, 'worktrees')).catch((e: NodeJS.ErrnoException) => e.code === 'ENOENT' ? [] : null);

  if (linked && linked.length === 0) return [];
  const canonicalRoot = canonicalProjectRoot(root);

  return (await listWorktrees(root)).filter((worktree) => canonicalProjectRoot(worktree) !== canonicalRoot);
}

/**
 * Whether a linked worktree of `root` other than `current` has an un-migrated
 * install of its own (a migrated one would have made the main checkout's
 * config resolvable).
 */
async function otherWorktreeInstalled(root: string, current: string): Promise<boolean> {
  const canonicalCurrent = canonicalProjectRoot(current);

  for (const worktree of await worktreesBesideRoot(root)) {
    if (canonicalProjectRoot(worktree) === canonicalCurrent) continue;

    if (await pathExists(path.join(getTeamaiHome('project', worktree), 'config.yaml'))) return true;
  }

  return false;
}

async function otherWorktreeHasOwnManifest(root: string, current: string, tool: string): Promise<boolean> {
  const canonicalCurrent = canonicalProjectRoot(current);

  for (const worktree of await worktreesBesideRoot(root)) {
    if (canonicalProjectRoot(worktree) === canonicalCurrent) continue;
    const manifest = await readManifest(path.join(getTeamaiHome('project', worktree), 'managed-main-checkout-hooks.json'));

    if (manifest[tool]?.length) return true;
  }

  return false;
}

async function discoverInstalledCheckouts(root: string, tool: string): Promise<string[]> {
  const result: string[] = [];
  const canonicalRoot = canonicalProjectRoot(root);
  const { detectProjectConfig, readConfigFrom } = await import('./config.js');
  const mainConfig = await pathExists(root) ? await detectProjectConfig(root, undefined, { dryRun: true }).catch(() => null) : null;

  const sharedPartition = mainConfig
    && path.resolve(getDataHome(mainConfig)) !== path.resolve(getTeamaiHome('project', canonicalRoot));

  if (mainConfig && !isAgentExcluded(mainConfig, tool)) result.push(canonicalRoot);

  for (const worktree of await worktreesBesideRoot(root)) {
    const canonical = canonicalProjectRoot(worktree);

    // A partition config governs every linked worktree, without local configs.
    if (sharedPartition) {
      if (!isAgentExcluded(mainConfig, tool)) result.push(canonical);
      continue;
    }

    const home = getTeamaiHome('project', worktree);

    if (await pathExists(path.join(home, 'config.yaml'))) {
      const config = await readConfigFrom(home, worktree);

      // An unreadable installed config cannot prove that its tool was excluded.
      if (!config || !isAgentExcluded(config, tool)) result.push(canonical);
    }
  }

  return result;
}

async function isSharedWithOtherInstall(
  root: string,
  current: string,
  manifestPath: string,
  mainConfigExists: boolean,
): Promise<boolean> {
  const canonicalCurrent = canonicalProjectRoot(current);
  const canonicalRoot = canonicalProjectRoot(root);
  const manifest = await readJson<SharedHooksManifest>(expandHome(manifestPath));

  if (manifest) {
    const allCheckouts = new Set<string>();

    if (Array.isArray(manifest.checkouts)) {
      for (const c of manifest.checkouts) allCheckouts.add(canonicalProjectRoot(c));
    } else if (manifest.checkouts) {
      for (const list of Object.values(manifest.checkouts)) {
        if (Array.isArray(list)) {
          for (const c of list) allCheckouts.add(canonicalProjectRoot(c));
        }
      }
    }

    allCheckouts.delete(canonicalCurrent);

    if (allCheckouts.size > 0) {
      const liveWorktrees = new Set((await listWorktrees(root)).map(canonicalProjectRoot));

      for (const c of allCheckouts) {
        if (c === canonicalRoot || liveWorktrees.has(c)) return true;
      }
    }
  }

  if (canonicalCurrent !== canonicalRoot && mainConfigExists) return true;

  return await otherWorktreeInstalled(root, current);
}

async function mainCheckoutOf(projectRoot: string): Promise<{ root: string; worktreeScoped: boolean }> {
  const anchors = await resolveAnchors(projectRoot);

  return {
    root: anchors?.mainCheckout
      ?? canonicalProjectRoot(projectRoot),
    worktreeScoped: anchors?.mainCheckout === null,
  };
}

/** The main checkout's team hook file of `tool`, when the tool keeps one there. */
export function mainCheckoutHookFile(mainCheckout: MainCheckoutHooks | null | undefined, tool: string): string | null {
  return mainCheckout?.files[tool] ?? null;
}

/**
 * The project whose Codex team hooks a dispatcher entry runs for a checkout
 * (#915): the main checkout, whose `.codex/hooks.json` every worktree reads, or
 * in self mode the checkout itself, which keeps its own hook files. Null
 * outside a project scope.
 */
export async function codexTeamHookProject(localConfig: LocalConfig): Promise<string | null> {
  if (localConfig.scope !== 'project' || !localConfig.projectRoot) return null;

  if (isSelfMode(localConfig)) return canonicalProjectRoot(localConfig.projectRoot);
  const anchors = await resolveAnchors(localConfig.projectRoot);

  const root = anchors?.mainCheckout === null ? anchors.workspaceRoot
    : anchors?.repoAnchor ?? canonicalProjectRoot(localConfig.projectRoot);

  return root === canonicalProjectRoot(getUserHome()) ? null : root;
}

/** The checkout key shared by Codex team-hook placement, dispatch and uninstall. */
export async function codexTeamHookCheckout(localConfig: LocalConfig): Promise<string | null> {
  if (localConfig.scope !== 'project' || !localConfig.projectRoot) return null;

  if (isSelfMode(localConfig)) return canonicalProjectRoot(localConfig.projectRoot);
  const anchors = await resolveAnchors(localConfig.projectRoot);

  return canonicalProjectRoot(anchors?.workspaceRoot ?? localConfig.projectRoot);
}

/** Codex's user hook file, `~/.codex/hooks.json` in the Codex home the member recorded, or null. */
function codexHomeHooksFile(teamConfig: TeamaiConfig, localConfig: LocalConfig): string | null {
  const settings = scopedToolPaths(teamConfig, { ...localConfig, scope: 'user' })[CODEX_TOOL_ID]?.settings;
  const home = canonicalProjectRoot(getUserHome());

  return settings ? toolPathUnder(CODEX_TOOL_ID, home, settings, realHost({ home })) : null;
}

/**
 * The dispatcher index keys holding registrations of `localConfig`'s project
 * identity (its `repoAnchor`). A checkout registers under:
 * - its main checkout, for a plain repository and its linked worktrees;
 * - the Git directory, for a `--separate-git-dir` repository's main checkout,
 *   and for its linked worktrees when `core.worktree` names a main checkout;
 * - its own path, for such a linked worktree without `core.worktree`, and in self mode;
 * - the original submodule's Git directory, for a submodule clone in a superproject worktree.
 * So a key belongs when it is the identity itself, or a checkout that resolves to it.
 */
async function codexDispatcherKeysOf(localConfig: LocalConfig, project: string): Promise<string[]> {
  const identity = (await resolveAnchors(localConfig.projectRoot))?.repoAnchor;
  const keys: string[] = [];

  for (const key of await codexDispatcherProjects()) {
    if (key === project || (identity && (key === identity
      || (await pathExists(path.join(key, '.git')) && (await resolveAnchors(key))?.repoAnchor === identity)))) keys.push(key);
  }

  return keys;
}

/**
 * Stop running this project's Codex team hooks from the dispatcher, and drop
 * the dispatcher entries no other project needs (#915). For `uninstall`, whose
 * hook removal does not go through the reconcile that does this on pull.
 * `retireIdentity` stops them for every checkout of the project identity,
 * whatever key each registered under; otherwise for the current checkout only.
 * Returns the file it could not update, which keeps them running, or null.
 */
export async function stopCodexTeamHookDispatch(
  teamConfig: TeamaiConfig,
  localConfig: LocalConfig,
  retireIdentity = false,
): Promise<string | null> {
  const project = await codexTeamHookProject(localConfig);
  const checkout = await codexTeamHookCheckout(localConfig);
  const homeFile = codexHomeHooksFile(teamConfig, localConfig);

  if (!project) return null;
  const keys = retireIdentity ? await codexDispatcherKeysOf(localConfig, project) : [project];
  // What each key ran, to put back when the dispatcher entries cannot be removed.
  const retired: { key: string; hooks: CodexTeamHook[]; checkouts?: Record<string, CodexTeamHook[]> }[] = [];

  for (const key of keys) {
    const hooks = await dispatchedCodexHooks(key, retireIdentity ? undefined : checkout ?? undefined);

    if (hooks) retired.push({ key, hooks, checkouts: await codexDispatcherCheckouts(key) });
  }

  if (retired.length === 0) return null;
  const index = path.join('~', '.teamai', 'codex-team-hooks.json');

  for (const { key } of retired) {
    if (!await setCodexDispatcherHooks(key, null, retireIdentity ? undefined : checkout ?? undefined)) {
      log.warn(`Could not update ${index}: another teamai process held it, so the Codex team hooks of ${key} still run.`);

      return index;
    }
  }

  if (!homeFile) return null;

  try {
    await reconcileCodexDispatchers(homeFile, codexTrustPolicy(localConfig));

    return null;
  } catch (e) {
    // The entries come back, each checkout with its own hooks, so the retry still finds the dispatcher entries to remove.
    for (const { key, hooks, checkouts } of retired) {
      if (retireIdentity && checkouts) {
        for (const [root, defs] of Object.entries(checkouts)) await setCodexDispatcherHooks(key, defs, root);
      } else if (checkouts && checkout) await setCodexDispatcherHooks(key, hooks, checkout);
      else await setCodexDispatcherHooks(key, hooks);
    }

    log.warn(`Could not remove the Codex team-hook dispatchers from ${homeFile}: ${e instanceof Error ? e.message : String(e)}. The Codex team hooks of ${project} still run.`);

    return homeFile;
  }
}

/** Where a project scope's Codex team hooks go (#915); see placeCodexTeamHooks. */
interface CodexTeamHookPlacement {
  project: string;
  checkout: string;
  /** The resolved `sharing.gitExclude`; undefined leaves the hooks where they are. */
  gitExclude: boolean | undefined;
  /** Self mode: the committed file holds the built-ins, so it is never teamai's alone. */
  self: boolean;
  /** `~/.codex/hooks.json`, which holds the dispatcher entries; null when Codex has none here. */
  homeFile: string | null;
}

/**
 * Whether the project's Codex hook file holds anything teamai does not own:
 * git tracks it, it is not a plain JSON file of hooks, or an entry is neither
 * recorded in `recorded`, nor equal to teamai's render of a team hook (#993),
 * nor an exact built-in. Read-only.
 */
async function holdsForeignCodexHooks(
  file: string,
  teamDefs: HookDef[],
  recorded: ManagedHookRecord[],
  history: TeamHookHistory | undefined,
): Promise<boolean> {
  const stats = await lstat(file).catch(() => null);

  if (!stats) return false;

  if (!stats.isFile()) return true;
  const { gitUntracked } = await import('./git-exclude.js');

  // A file git cannot judge inside a repository may be tracked.
  if (!await gitUntracked(file, 'entry')) return true;
  const raw = await readFileSafe(file);

  if (raw === null || raw.trim() === '') return false;
  let json: JsonValue;

  try {
    json = JSON.parse(raw);
  } catch {
    return true;
  }

  if (!isJsonObject(json)) return true;
  const { hooks, ...others } = json;

  if (Object.keys(others).length > 0) return true;

  if (hooks === undefined) return false;

  if (!isJsonObject(hooks)) return true;
  const owners = [...recorded, ...(await judgeUnrecordedTeamEntries(file, CODEX_TOOL_ID, teamDefs, recorded, { teamOnly: true, teamHookHistory: history })).adopted];

  for (const [event, entries] of Object.entries(hooks)) {
    if (!Array.isArray(entries)) return true;

    for (let index = 0; index < entries.length; index++) {
      const entry = hookFileEntryOf(entries[index]);

      if (!entry) return true;

      if (isExactBuiltinEntry(event, CODEX_TOOL_ID, entry)) continue;

      if (!owners.some((record) => ownsCodexEntry(record, event, index, entries))) return true;
    }
  }

  return false;
}

/** Where `placeCodexTeamHooks` put a project's Codex team hooks. */
interface CodexTeamHookPlace {
  /** Whether they run from the dispatcher. */
  dispatched: boolean;
  /** Held hooks (#913) the file takes over from the dispatcher, as the dispatcher ran them. */
  heldIntoFile: HookDef[];
  /** Held hooks the dispatcher took over from the file, which no longer keeps them. */
  heldOutOfFile: string[];
}

/** The held hooks (#913) `file` holds as its `recorded` entries say teamai wrote them, as the dispatcher runs them. */
async function heldCodexFileHooks(file: string, recorded: readonly ManagedHookRecord[], held: ReadonlySet<string>): Promise<CodexTeamHook[]> {
  const records = recorded.filter((record) => held.has(record.id));

  if (records.length === 0) return [];
  const hooks = (await readHookFile<CodexHooksJson>(expandHome(file), {}, 'codex', 'json')).hooks ?? {};
  const found: CodexTeamHook[] = [];

  for (const record of records) {
    const entries = hooks[record.event] ?? [];
    const entry = hookFileEntryOf(entries.find((_, index) => ownsCodexEntry(record, record.event, index, entries)));
    const hook = entry?.hooks?.length === 1 ? entry.hooks[0] : undefined;

    if (!entry || hook?.command === undefined || found.some((f) => f.id === record.id)) continue;
    const fileHook: CodexTeamHook = { id: record.id, event: record.event, command: hook.command };
    const matcher = OptionalTextSchema.parse(entry.matcher);

    if (matcher && matcher !== '*') fileHook.matcher = matcher;

    if (hook.timeout !== undefined) fileHook.timeout = hook.timeout;

    if (hook.additionalContextLimit !== undefined) fileHook.additionalContextLimit = hook.additionalContextLimit;
    found.push(fileHook);
  }

  return found;
}

/**
 * Decide, on this run, whether the project's Codex team hooks run from the
 * dispatcher (#915), and record that: while `sharing.gitExclude` is on and
 * `file` holds anything teamai does not own (always in self mode). A held
 * hook (#913) goes where the others go, as installed: into the dispatcher
 * from the file, or back. When the index cannot be updated, they stay where
 * they are.
 */
async function placeCodexTeamHooks(
  placement: CodexTeamHookPlacement,
  file: string,
  teamDefs: HookDef[],
  recorded: ManagedHookRecord[],
  opts: { removeAll?: boolean; teamHookHistory?: TeamHookHistory; heldTeamHookIds?: readonly string[]; codexTrust?: CodexTrustPolicy },
): Promise<CodexTeamHookPlace> {
  const current = await runsFromCodexDispatcher(placement.project, placement.checkout);
  const held = new Set(opts.removeAll ? [] : opts.heldTeamHookIds ?? []);

  const heldHooks = held.size > 0
    ? (await dispatchedCodexHooks(placement.project, placement.checkout) ?? []).filter((hook) => held.has(hook.id))
    : [];

  const heldInFile = (await heldCodexFileHooks(file, recorded, held)).filter((hook) => !heldHooks.some((h) => h.id === hook.id));

  const dispatch = opts.removeAll ? false
    : placement.gitExclude === undefined ? current
      : placement.gitExclude && (placement.self || await holdsForeignCodexHooks(file, teamDefs, recorded, opts.teamHookHistory));

  const inFile = (hooks: CodexTeamHook[]): HookDef[] => hooks.map((hook) => {
    const def: HookDef = {
      source: 'team', key: hook.id, event: hook.event, command: hook.command, description: `[teamai:hook:${hook.id}]`, tools: [CODEX_TOOL_ID],
    };

    if (hook.matcher) def.matcher = hook.matcher;

    if (hook.timeout !== undefined) def.timeout = hook.timeout;

    if (hook.additionalContextLimit !== undefined) def.additionalContextLimit = hook.additionalContextLimit;

    return def;
  });

  const stay: CodexTeamHookPlace = { dispatched: current, heldIntoFile: [], heldOutOfFile: [] };

  const hooks: CodexTeamHook[] = [...teamDefsForTool(teamDefs, CODEX_TOOL_ID).map((def) => {
    const hook: CodexTeamHook = { id: def.key, event: def.event, command: def.command };

    if (def.matcher && def.matcher !== '*') hook.matcher = def.matcher;

    if (def.timeout !== undefined) hook.timeout = def.timeout;

    if (def.additionalContextLimit !== undefined) hook.additionalContextLimit = def.additionalContextLimit;

    return hook;
  }), ...heldHooks, ...heldInFile];

  if (!await setCodexDispatcherHooks(placement.project, dispatch && hooks.length > 0 ? hooks : null, placement.checkout)) {
    log.warn(`Could not update ${path.join('~', '.teamai', 'codex-team-hooks.json')}: another teamai process held it. `
      + 'The Codex team hooks stay where they are; the next pull places them.');

    return stay;
  }

  if (!dispatch || hooks.length === 0) return { dispatched: dispatch, heldIntoFile: inFile(heldHooks), heldOutOfFile: [] };

  // The project file gives up the team hooks only once the dispatcher entries that run them are in place.
  try {
    if (!placement.homeFile) throw new Error('Codex has no user hook file here');
    await reconcileCodexDispatchers(placement.homeFile, opts.codexTrust ?? { kind: 'disabled' });

    return { dispatched: true, heldIntoFile: [], heldOutOfFile: heldInFile.map((hook) => hook.id) };
  } catch (e) {
    await setCodexDispatcherHooks(placement.project, null, placement.checkout);
    log.warn(`Could not add the Codex team-hook dispatchers to ${placement.homeFile ?? '~/.codex/hooks.json'}: ${e instanceof Error ? e.message : String(e)}. `
      + `The team hooks stay in ${file}; fix the cause above, then run \`teamai pull\`.`);

    return { dispatched: false, heldIntoFile: inFile(heldHooks), heldOutOfFile: [] };
  }
}

/**
 * Self mode (#915): a tool with a `selfLocalSettingsOf` takes the team hooks
 * in that file of the checkout while `sharing.gitExclude` is on. Its
 * built-ins stay committed, so a fresh clone still has them.
 */
function selfLocalHookFile(baseDir: string, tool: string, settings: string): string | null {
  return selfLocalSettingsOf(tool) === null ? null : path.join(baseDir, path.dirname(settings), 'settings.local.json');
}

/** This self-mode checkout's `settings.local.json` that can hold `tool`'s team hooks, or null. */
export function selfLocalTeamHookFile(
  localConfig: LocalConfig,
  toolPaths: Record<string, { settings?: string }>,
  tool: string,
): string | null {
  if (localConfig.scope !== 'project' || !localConfig.projectRoot || !isSelfMode(localConfig)) return null;
  const settings = toolPaths[tool]?.settings;

  return settings ? selfLocalHookFile(resolveHookScope(localConfig).baseDir, tool, settings) : null;
}

/**
 * Reconcile one self-mode tool whose team hooks can live in `localFile`. The
 * per-checkout manifest keys records by tool, so its records for `tool`
 * describe one file at a time: the one holding the team hooks.
 *
 * - `relocate` (the resolved `sharing.gitExclude` on): the local file is
 *   reconciled team-only from those records first; then the tracked file
 *   keeps the built-ins and drops every team entry by its marker, without
 *   reading or writing the records.
 * - otherwise: the local file gives up the entries the records name (and is
 *   deleted when nothing else is left in it), then the tracked file gets the
 *   built-ins and team hooks as before #915, and its pass records them.
 */
async function reconcileSelfLocalTeamHooks(
  settingsPath: string,
  localFile: string,
  tool: string,
  teamDefs: HookDef[],
  manifestPath: string,
  opts: { relocate: boolean; removeAll?: boolean; builtinOverride?: BuiltinHookOverride; teamHookHistory?: TeamHookHistory; heldTeamHookIds?: readonly string[]; codexTrust?: CodexTrustPolicy },
): Promise<void> {
  const relocate = opts.relocate && !opts.removeAll;

  if (relocate || await hasTeamaiHooks(localFile, tool, manifestPath)) {
    await reconcileMainCheckoutTeamHooks(localFile, tool, relocate ? teamDefs : [], {
      manifestPath,
      removeAll: !relocate,
      teamHookHistory: opts.teamHookHistory,
      heldTeamHookIds: opts.heldTeamHookIds,
      codexTrust: opts.codexTrust,
    });

    if (!relocate) await removeEmptyHookFile(localFile);
  }

  await reconcileHooks(settingsPath, tool, relocate ? [] : teamDefs, relocate
    ? { builtinOverride: opts.builtinOverride, dropTeamEntries: true, codexTrust: opts.codexTrust }
    : { manifestPath, removeAll: opts.removeAll, builtinOverride: opts.builtinOverride, teamHookHistory: opts.teamHookHistory, heldTeamHookIds: opts.heldTeamHookIds, codexTrust: opts.codexTrust });
}

/** Delete a hook file no commit can take that holds nothing but empty hook lists. */
export async function removeEmptyHookFile(file: string): Promise<void> {
  const json = await readJson<JsonValue>(file);

  if (!isJsonObject(json)) return;
  const hooks = json.hooks;

  const empty = Object.keys(json).every((key) => key === 'hooks')
    && (hooks === undefined || ((isJsonObject(hooks) || Array.isArray(hooks))
      && Object.values(hooks).every((entries) => Array.isArray(entries) && entries.length === 0)));

  if (!empty) return;
  const { gitUntracked } = await import('./git-exclude.js');

  if (await gitUntracked(file, 'entry')) await rm(file, { force: true });
}

/**
 * The project roots whose gated team entries a pass over HOME removes for
 * `tool`: this checkout's, and the ones an older CLI wrote for the main
 * checkout, a live worktree of it, or a directory that no longer exists (a
 * removed worktree). Another project's live entries are left alone.
 */
async function staleCheckoutGateRoots(
  manifestPath: string | undefined,
  tool: string,
  current: string,
  mainCheckout: MainCheckoutHooks,
): Promise<string[]> {
  const roots = new Set([canonicalProjectRoot(current)]);

  if (!manifestPath) return [...roots];
  const records = (await readManifest(manifestPath))[tool] ?? [];
  const gated = [...new Set(records.map((r) => gatedProjectRoot(r.command)).filter((r): r is string => r !== null))];

  if (gated.length === 0) return [...roots];
  const ours = new Set([mainCheckout.root, ...await listWorktrees(mainCheckout.root)]);

  for (const root of gated) {
    if (ours.has(root) || !await pathExists(root)) roots.add(root);
  }

  return [...roots];
}

/**
 * A removed checkout's root as its gate was rendered while it existed (canonicalProjectRoot): its nearest existing
 * ancestor's realpath, then the rest of the path.
 */
async function canonicalRemovedRoot(root: string): Promise<string> {
  const parent = path.dirname(root);

  return realpath(root).catch(async () => parent === root ? root : path.join(await canonicalRemovedRoot(parent), path.basename(root)));
}

/**
 * Take back the team hooks a removed checkout of this repository wrote in HOME behind its `$PWD` gate: a project
 * install of ZCode or a bridged tool. A self-mode worktree's entries there run the hook folders it delivered in its
 * own `.teamai/delivered/` (#1787). They are recorded in the checkout's `workspaces/<id>/managed-hooks.json`, which
 * pull prunes with the rest of that directory. So pull calls this once per run, just before that prune, and
 * `doctor --fix` calls it too; nothing else does.
 */
export async function releaseRemovedCheckoutHooks(teamConfig: TeamaiConfig, localConfig: LocalConfig): Promise<void> {
  if (localConfig.scope !== 'project' || !localConfig.projectRoot) return;
  const toolPaths = hookToolPathsForConfig(teamConfig, localConfig);

  for (const { root } of await staleWorkspaces(getDataHome(localConfig), localConfig.projectRoot)) {
    if (root === null) continue;
    const manifestPath = getManagedHooksPath({ ...localConfig, projectRoot: root });
    const gateRoot = await canonicalRemovedRoot(root);

    for (const manifestKey of Object.keys(await readManifest(manifestPath))) {
      const bridge = manifestKey.endsWith(':bridge');
      const tool = bridge ? manifestKey.slice(0, -':bridge'.length) : manifestKey;
      const settings = toolPaths[tool]?.settings;

      const file = bridge || (isBridgedTeamHookTool(tool) && tool !== 'cursor') ? bridgedTeamHookFile(tool)
        : tool === 'cursor' ? hookSettingsFile(tool, getUserHome(), settings ?? '.cursor/hooks.json')
        : channelsOf(tool).hooks.self === 'user' && hookSettingsFormatOf(tool) !== null && settings !== undefined
          ? hookSettingsFile(tool, getUserHome(), settings) : null;

      if (file !== null && await pathExists(file)) {
        const options: ReconcileHooksOptions = { manifestPath, removeAll: true, teamOnly: true, teamHookProjectRoot: gateRoot };

        if (bridge) {
          options.hookFormatOverride = 'claude';
          options.manifestKey = manifestKey;
        }

        await reconcileHooks(file, tool, [], options);
      }
    }
  }
}

/**
 * A self-mode hook folder's command as `tool` runs it from a project file: the folder's path relative to the tool's
 * project-directory variable, when `TOOLS` records one (#1787, common rule 10), referenced as the hook's shell reads an
 * environment variable. Any other command is left as rendered.
 */
function projectFolderCommand(def: HookDef, tool: string, powershell: boolean): string {
  const variable = channelsOf(tool).hooks.projectDirVariable;

  if (!def.folder || def.folder.projectRoot === null || variable === undefined) return def.command;

  return DeliveredFolders.render(def.folder.command, {
    type: 'hooks',
    dest: def.folder.dest,
    project: { root: def.folder.projectRoot, variable: powershell ? `$env:${variable}` : `$${variable}` },
  });
}

/** The tool a team hook is rendered for, and the settings file it is rendered into. */
interface HookFileTarget {
  readonly tool: string;
  readonly file: string;
}

function scopedTeamDefs(
  teamDefs: HookDef[],
  projectRoot: string | undefined,
  { tool, file }: HookFileTarget,
  legacyGuard = false,
  childRoots: readonly string[] = [],
  codebuddyDualRunner = false,
): HookDef[] {
  const prepared = teamDefs.map((def) => {
    const powershell = baseToolOf(tool) === 'claude' && def.source === 'team' && process.platform === 'win32' && !legacyGuard
      && claudeHookUsesPowerShell();

    const rendered: HookDef = { ...def, command: projectFolderCommand(def, tool, powershell) };
    const next: HookDef = { ...rendered, command: skipWhenAnotherHostLoadsClaudeSettings(rendered, { tool, file }, legacyGuard) };

    if (powershell) next.shell = 'powershell';

    return next;
  });

  if (!projectRoot) return prepared;

  if (tool === 'codebuddy' && process.platform === 'win32' && codebuddyDualRunner) {
    const encodedGate = encodeCodebuddyProjectGate(canonicalProjectRoot(projectRoot), childRoots.map(canonicalProjectRoot));

    return prepared.map((def) => ({
      ...def,
      command: getCodebuddyTeamHookDispatchCommand(
        def.event,
        def.key,
        encodedGate,
        Buffer.from(def.command, 'utf8').toString('base64url'),
        def.timeout,
      ),
    }));
  }

  return prepared.map((def) => ({ ...def, command: gateTeamHookCommand(def.command, projectRoot, childRoots, def.shell) }));
}

function manifestRecordsForTool(
  teamDefs: HookDef[],
  { tool, file }: HookFileTarget,
  removeAll: boolean,
  projectRoot?: string,
  childRoots: readonly string[] = [],
  codebuddyDualRunner = false,
): ManagedHookRecord[] {
  if (removeAll) return [];

  // The command as the file holds it, the children's gate included (#913).
  return teamDefsForTool(scopedTeamDefs(teamDefs, projectRoot, { tool, file }, false, childRoots, codebuddyDualRunner), tool).map((d) => (
    d.matcher && d.matcher !== '*'
      ? { id: d.key, event: d.event, matcher: d.matcher, command: d.command }
      : { id: d.key, event: d.event, command: d.command }
  ));
}

// ─── Render helpers (HookDef → on-disk entry) ───────────────

function toClaudeEntry(def: HookDef): HookMatcher {
  const hook: HookEntry = { type: 'command', command: def.command };

  if (def.shell) hook.shell = def.shell;

  if (def.timeout !== undefined) hook.timeout = def.timeout;

  if (def.async) hook.async = true;

  return { matcher: def.matcher ?? '*', hooks: [hook], description: def.description };
}

function toCursorEntry(def: HookDef): CursorHookEntry {
  // Cursor stores one `command` and, on Windows, runs it through PowerShell.
  // Inbox Windows PowerShell rejects `||`; every PowerShell also needs `&` before
  // a quoted Git Bash path. The per-machine hooks.json gets the same rewrite
  // Copilot puts in its `powershell` field. POSIX injects keep `bash -lc … || true`.
  // A team-authored command does not match the builtin wrapper and is left as written.
  const entry: CursorHookEntry = {
    command: process.platform === 'win32' ? copilotPowershellCommand(def.command) : def.command,
  };

  if (def.timeout !== undefined) entry.timeout = def.timeout;

  if (def.matcher && def.matcher !== '*') entry.matcher = def.matcher;

  return entry;
}

function toCodexEntry(def: HookDef): CodexHookMatcher {
  const commandWindows = codexWindowsCommand(def.command);

  const hook: CodexHookEntry = {
    type: 'command',
    command: def.command,
    statusMessage: def.source === 'team' ? def.key : `teamai-${def.event}`,
  };

  if (commandWindows !== undefined) hook.commandWindows = commandWindows;

  if (def.timeout !== undefined) hook.timeout = def.timeout;

  if (def.additionalContextLimit !== undefined) hook.additionalContextLimit = def.additionalContextLimit;

  if (def.async) hook.async = true;
  const entry: CodexHookMatcher = { hooks: [hook] };

  if (def.matcher && def.matcher !== '*') entry.matcher = def.matcher;

  return entry;
}

// getDispatchCommand() prefixes the launcher with a quoted, forward-slash Git
// Bash path on Windows and keeps bare `bash` everywhere else (and on Windows
// machines where Git Bash cannot be found, and for the Codex tools, which get
// their Windows form through `commandWindows`).
const BUILTIN_DISPATCH_COMMAND_RE = /^("[^"]+"|bash) -lc "(teamai hook-dispatch [^"]+) 2>\/dev\/null" \|\| true$/;

/** A login-deferred built-in (`getLoginDeferredDispatchCommand`): its `else` branch is today's command without `|| true`. */
const LOGIN_DEFERRED_COMMAND_RE = /^if \[ -x [^\]]+ \]; then [^;]+; else (.+); fi \|\| true$/;

/**
 * The launcher and the `teamai hook-dispatch …` text of a built-in command in either form, from which each Windows
 * form is derived; undefined for any other command.
 */
function builtinDispatchOf(command: string): { launcher: string; dispatch: string } | undefined {
  const deferred = LOGIN_DEFERRED_COMMAND_RE.exec(command);
  const match = BUILTIN_DISPATCH_COMMAND_RE.exec(deferred ? `${deferred[1]} || true` : command);

  return match ? { launcher: match[1], dispatch: match[2] } : undefined;
}

/**
 * The `commandWindows` of a built-in Codex entry. `commandWindows` selects the
 * Windows command text, not necessarily its outer shell: Codex can run it from
 * an explicitly configured PowerShell session as well as its cmd.exe fallback.
 * Keep the cmd-specific redirect and fail-open separator inside an explicit
 * cmd.exe invocation so PowerShell never interprets its `&` as a background
 * operator and writes job-table output into the hook response.
 *
 * Carrying this shell-neutral wrapper in Codex's Windows-only override keeps
 * `command` in POSIX form on every platform, so a committed project
 * `.codex/hooks.json` remains stable after Windows and Linux pulls. A team hook
 * keeps the single command its author wrote because its exit status can block.
 */
function codexWindowsCommand(command: string): string | undefined {
  const builtin = builtinDispatchOf(command);

  if (!builtin) return undefined;

  return `cmd.exe /d /s /c "${builtin.dispatch} 2>nul & exit /b 0"`;
}

/** Render a valid PowerShell equivalent for TeamAI's generated bash wrapper. */
function copilotPowershellCommand(command: string): string {
  const builtin = builtinDispatchOf(command);

  if (!builtin) return command;

  // PowerShell needs the call operator before a quoted executable path, and
  // `|| true` maps to `; exit 0`. The dispatch command inside is
  // builtin-generated (no `$`, backticks or double quotes), so echoing it
  // inside a double-quoted PowerShell string is interpolation-safe.
  return builtin.launcher === 'bash'
    ? `${builtin.dispatch} 2>$null; exit 0`
    : `& ${builtin.launcher} -lc "${builtin.dispatch} 2>/dev/null"; exit 0`;
}

function copilotGlobalSource(file: string): string {
  return createHash('sha256').update(path.resolve(file)).digest('hex');
}

function toCopilotEntry(def: HookDef, globalSource?: string): CopilotHookEntry {
  const command = globalSource && def.source === 'builtin'
    ? def.command.replace('--tool copilot', `--tool copilot --copilot-global ${copilotGlobalSource(globalSource)}`)
    : def.command;

  const entry: CopilotHookEntry = { type: 'command', bash: command, powershell: copilotPowershellCommand(command), command };

  if (def.matcher && def.matcher !== '*') entry.matcher = def.matcher;

  if (def.timeout !== undefined) entry.timeoutSec = def.timeout;

  return entry;
}

function toZcodeEntry(def: HookDef, launcherPath: string): ZcodeHookMatcher {
  // ZCode sessions run hooks inline: a session-start dispatch carries a network
  // pull (SSH to the team host), which on slower links exceeds the 10–15s
  // builtin defaults and gets killed mid-pull — so the timeouts here are
  // network-scale, not the shell-hook defaults.
  const ZCODE_TIMEOUT_MS = new Map([
    ['SessionStart', 180000],
    ['Stop', 60000],
    ['PostToolUse', 30000],
    ['UserPromptSubmit', 60000],
  ]);

  // A Windows entry points at a launcher rather than at the dispatch itself,
  // and that launcher is a Node script. ZCode talks to a `process` hook over
  // stdio — one JSON line in, the reply on stdout — and no WSH host can carry
  // those bytes: WScript.StdIn/StdOut exist only under cscript, WshShell.Run
  // drops the child's streams outright, and cscript writes redirected stdout in
  // the OEM code page, which mangles non-ASCII JSON. Node inherits both handles
  // unchanged, so the dispatch's reply reaches ZCode byte for byte, and the
  // dispatch tail is spawned cmd-level quoted so team-declared commands survive
  // cmd's operator parsing. The payload travels verbatim as a single argument
  // so managed-entry detection and the manifest keep one command
  // representation.
  // The table is ZCode's DEFAULT, not an override: a timeout the team stated in
  // hooks.yaml (per-hook `timeout`, or `builtin.overrides.<key>.timeout`) is the
  // one the user asked for and still wins, as it does on every other tool.
  // `def.timeout` is in seconds; ZCode entries are in milliseconds.
  const timeoutMs =
    def.timeout !== undefined ? def.timeout * 1000 : ZCODE_TIMEOUT_MS.get(def.event) ?? 60000;

  const entry: ZcodeHookEntry =
    process.platform === 'win32'
      ? {
          // `node` is on PATH wherever the teamai CLI is, and ZCode documents
          // `command: "node"` as the form to prefer for a process hook. The
          // launcher — written next to ZCode's config.json and rewritten
          // whenever its content differs — inherits ZCode's stdio so the
          // dispatch's reply survives, and hides the dispatch's console so a
          // hook run never flashes a window.
          type: 'process',
          command: 'node',
          args: [launcherPath, def.command],
          timeoutMs,
        }
      : {
          // A login profile may print banners, corrupting the JSON reply.
          // Inherit the host environment without sourcing startup files.
          type: 'process',
          command: 'bash',
          // Stored verbatim: the shell payload must equal `def.command` exactly
          // so managed-entry detection and the managed-hooks manifest share one
          // command representation (the same invariant the Codex format keeps).
          args: ['-c', def.command],
          timeoutMs,
        };

  const group: ZcodeHookMatcher = { hooks: [entry] };

  // ZCode's matcher is a case-sensitive regex on the match value; '*' is an
  // invalid pattern that would never match. Omitted matcher matches everything.
  if (def.matcher && def.matcher !== '*') group.matcher = def.matcher;

  return group;
}

/** Shell payload of a ZCode hook entry, for managed-entry matching. */
function zcodeEntryCommand(entry: HookFileEntry): string {
  const hook = entry.hooks?.[0];

  // The launcher carries the command tail as its LAST argument —
  // [launcherPath, tail] today; an earlier generation used a mode slot
  // ([launcherPath, 'wait', tail]). Reading the last slot recognizes both shapes
  // (and team commands, which carry no teamai marker and are matched against
  // the managed-hooks manifest) so they get replaced or removed, not duplicated.
  if (hook?.args && hook.args.length > 0) {
    return OptionalTextSchema.parse(hook.args[hook.args.length - 1]) ?? '';
  }

  return hook?.command ?? '';
}

/** Ordered, de-duplicated list of events appearing in the desired defs. */
function desiredEventOrder(defs: HookDef[], mapEvent: (e: string) => string | undefined): string[] {
  const seen = new Set<string>();
  const order: string[] = [];

  for (const d of defs) {
    const mapped = mapEvent(d.event);

    if (!mapped || seen.has(mapped)) continue;
    seen.add(mapped);
    order.push(mapped);
  }

  return order;
}

// ─── Claude / CodeBuddy (settings.json) reconcile ───────────

/** True if a settings entry is a teamai built-in (A) hook. */
function isBuiltinClaudeEntry(entry: Pick<HookFileEntry, 'description' | 'hooks'>): boolean {
  const desc = entry.description ?? '';

  if (desc.startsWith(TEAMAI_HOOK_DESCRIPTION_PREFIX + ' ') || desc === TEAMAI_HOOK_DESCRIPTION_PREFIX) return true;
  const cmd = entry.hooks?.[0]?.command ?? '';

  return TEAMAI_COMMAND_MARKERS.some((marker) => cmd.includes(marker));
}

/** Match standard built-ins exactly, current or retired, when cleaning a project team-only file. */
function isExactBuiltinEntry(event: string, tool: string, entry: HookFileEntry): boolean {
  if (entry.hooks?.length !== 1 || entry.hooks[0].type !== 'command') return false;
  const command = entry.hooks[0].command;

  return recognisedBuiltinHookDefs(tool).some((def) => {
    if (def.event !== event || (entry.matcher ?? '*') !== (def.matcher ?? '*')) return false;
    const dispatch = /\bhook-dispatch ([a-z-]+)/.exec(def.command)?.[1];

    return command === def.command
      || (dispatch !== undefined && command === getRawDispatchCommand(dispatch, tool, def.matcher));
  });
}

/** True if a settings entry is a teamai team (B) hook. */
function isTeamClaudeEntry(entry: Pick<HookFileEntry, 'description'>): boolean {
  return (entry.description ?? '').startsWith(TEAMAI_CUSTOM_HOOK_PREFIX);
}

/** The hook id carried by a team entry's marker, `[teamai:hook:<id>] …`. */
function teamHookIdOf(description: string | undefined): string | null {
  const marker = description ?? '';

  if (!marker.startsWith(TEAMAI_CUSTOM_HOOK_PREFIX)) return null;
  const end = marker.indexOf(']');

  return end > TEAMAI_CUSTOM_HOOK_PREFIX.length
    ? marker.slice(TEAMAI_CUSTOM_HOOK_PREFIX.length, end)
    : null;
}

async function reconcileClaudeFormat(
  settingsPath: string,
  tool: string,
  teamDefs: HookDef[],
  opts: ReconcileHooksOptions,
  teamActive: boolean,
  desiredTeamCommands: Set<string>,
  priorTeamCommands: Set<string>,
  priorRecords: ManagedHookRecord[],
  isHeld: HeldEntryCheck,
): Promise<void> {
  // Built-in management never removes team hooks; team hooks are reconciled only
  // when a team pass is active (manifest present). This keeps the builtin-only
  // refresh path (injectHooks / autoMigrate) non-destructive to team hooks (§5).
  // Hook ids this reconcile declares for the tool, used to recognise our own
  // entries even when an older CLI rendered them differently.
  const desiredTeamIds = new Set(
    teamDefs.flatMap((d) => !d.tools || d.tools.includes(tool) ? [d.key] : []),
  );

  // Removal releases one entry per record, as Codex does by position: an older
  // CLI could append an identical entry that another checkout records (#373).
  // Reconciling keeps matching every copy, since it writes the desired one back.
  const unreleased = opts.removeAll ? [...priorRecords] : priorRecords;

  const isManaged = (event: string, e: HookFileEntry | null): boolean => {
    if (!e) return false;

    if (opts.teamOnly) {
      if (isExactBuiltinEntry(event, tool, e)) return true;

      const only = e.hooks?.length === 1 ? e.hooks[0] : undefined;

      const index = only ? unreleased.findIndex((r) =>
        r.event === event && (r.matcher ?? '*') === (e.matcher ?? '*') && r.command === only.command
        && teamHookIdOf(e.description) === r.id) : -1;

      if (index >= 0 && opts.removeAll) unreleased.splice(index, 1);

      return index >= 0;
    }

    if ((!opts.keepBuiltins && isBuiltinClaudeEntry(e)) || (!!opts.removeAll && isAgentClaudeEntry(e))) return true;

    if (!teamActive || !isTeamClaudeEntry(e)) return false;

    // Project-scope hooks share HOME with other projects. Only remove entries
    // recorded for this project (or desired by this reconcile); otherwise a
    // project B pull must not delete project A's hooks.
    if (opts.teamHookProjectRoot) {
      const command = e.hooks?.[0]?.command ?? '';

      // An entry gated for this project belongs to this project even when an
      // older CLI rendered the gate in another syntax (or the payload changed):
      // replace it instead of leaving a dead duplicate that removal can no
      // longer match.
      if (isGatedForProject(command, opts.teamHookProjectRoot)) {
        if (opts.removeAll) return true;
        const id = teamHookIdOf(e.description);

        if (id !== null && desiredTeamIds.has(id)) return true;
      }

      return desiredTeamCommands.has(command) || priorTeamCommands.has(command);
    }

    return true;
  };

  const expanded = expandHome(settingsPath);
  await ensureDir(path.dirname(expanded));
  const settings: ClaudeSettingsJson = await readHookFile<ClaudeSettingsJson>(expanded, {}, 'claude', hookSyntaxOf(tool));

  if (!settings.hooks) settings.hooks = {};

  let changed = false;

  // Clean up empty camelCase keys left by a previous incorrect injection.
  for (const key of ['sessionStart', 'stop', 'postToolUse', 'beforeSubmitPrompt', 'userPromptSubmit']) {
    if (settings.hooks[key] && settings.hooks[key].length === 0) {
      delete settings.hooks[key];
      changed = true;
    }
  }

  const defs = opts.removeAll ? [] : desiredDefs(tool, teamDefs, opts);
  const eventOrder = desiredEventOrder(defs, (e) => e);
  const events = [...eventOrder, ...Object.keys(settings.hooks).filter((e) => !eventOrder.includes(e))];

  // Only pull owns the generated project file. HOME, DSH and explicit
  // removal (including uninstall's own cleanup) retain their file lifecycle.
  const projectPull = opts.teamOnly && !opts.removeAll && selfLocalSettingsOf(tool) !== null
    && path.basename(expanded) === 'settings.local.json';

  const legacyShell = projectPull && Object.keys(settings).every((key) => key === 'hooks')
    && Object.values(settings.hooks).every((entries) => Array.isArray(entries) && entries.length === 0);

  // The camelCase cleanup above can remove the last event before this loop.
  let emptiedEvent = Boolean(projectPull && changed);

  for (const event of events) {
    const existing = settings.hooks[event] ?? [];
    const untouched = existing.filter((e, index) => isHeld(event, existing, index) || !isManaged(event, hookFileEntryOf(e)));
    const desiredEntries = defs.filter((d) => d.event === event).map(toClaudeEntry);
    const newArr = [...untouched, ...desiredEntries];

    // Older pulls left empty event arrays. Reconcile those even when
    // the team still has no hooks, without claiming a bare empty file.
    if (projectPull && newArr.length === 0 && (existing.length > 0 || legacyShell)) {
      delete settings.hooks[event];
      emptiedEvent = true;
      changed = true;
    } else if (JSON.stringify(existing) !== JSON.stringify(newArr)) {
      settings.hooks[event] = newArr;
      changed = true;
    }
  }

  if (changed) {
    await writeHookFile(expanded, settings);

    if (emptiedEvent) {
      await removeEmptyHookFile(expanded);

      if (!await pathExists(expanded)) {
        log.success(`Removed ${settingsPath}: no hooks left in it`);

        return;
      }
    }

    log.success(`${opts.removeAll ? 'Removed' : 'Updated'} teamai hooks in ${settingsPath}`);
  } else {
    log.debug(`teamai hooks already up-to-date in ${settingsPath}`);
  }
}

// ─── Cursor (hooks.json) reconcile ──────────────────────────

async function reconcileCursorFormat(
  hooksPath: string,
  tool: string,
  teamDefs: HookDef[],
  opts: ReconcileHooksOptions,
  teamActive: boolean,
  priorTeamCommands: Set<string>,
  isHeld: HeldEntryCheck,
): Promise<void> {
  const expanded = expandHome(hooksPath);
  await ensureDir(path.dirname(expanded));
  const hooksJson: CursorHooksJson = await readHookFile<CursorHooksJson>(expanded, { version: 1, hooks: {} }, 'cursor', hookSyntaxOf(tool));

  if (!hooksJson.version) hooksJson.version = 1;

  if (!hooksJson.hooks) hooksJson.hooks = {};

  const isManaged = (entry: JsonValue): boolean => {
    const command = hookFileEntryOf(entry)?.command;

    if (command === undefined) return false;

    if (!teamActive && !opts.removeAll && isCursorTeamDispatcherCommand(command)) return false;

    if (opts.teamHookProjectRoot && isCursorTeamDispatcherCommand(command)) {
      return isGatedForProject(command, opts.teamHookProjectRoot) || priorTeamCommands.has(command);
    }

    return isMarkedTeamaiHookCommand(command) || priorTeamCommands.has(command);
  };

  const defs = opts.removeAll ? [] : desiredDefs(tool, teamDefs, opts);
  const desiredByEvent: Record<string, CursorHookEntry[]> = {};

  for (const def of defs) {
    const cursorEvent = CLAUDE_TO_CURSOR_EVENTS[def.event];

    if (!cursorEvent) continue; // event Cursor doesn't support → skip
    (desiredByEvent[cursorEvent] ??= []).push(toCursorEntry(def));
  }

  let changed = false;

  // Phase A: reconcile events already present in the file.
  for (const event of Object.keys(hooksJson.hooks)) {
    const existing = hooksJson.hooks[event];
    const untouched = existing.filter((e, index) => isHeld(event, existing, index) || !isManaged(e));
    let newArr: JsonValue[];

    if (desiredByEvent[event]) {
      newArr = [...untouched, ...desiredByEvent[event]];
    } else if (opts.removeAll) {
      newArr = untouched; // keep emptied desired events as [] (matches legacy remove)
    } else {
      // Stale teamai event key (e.g. userPromptSubmit → beforeSubmitPrompt).
      newArr = untouched;

      if (newArr.length === 0) {
        if (existing.length !== 0) changed = true;
        delete hooksJson.hooks[event];
        continue;
      }
    }

    if (JSON.stringify(existing) !== JSON.stringify(newArr)) {
      hooksJson.hooks[event] = newArr;
      changed = true;
    }
  }

  // Phase B: create desired events not yet present, in canonical order.
  for (const event of desiredEventOrder(defs, (e) => CLAUDE_TO_CURSOR_EVENTS[e])) {
    if (hooksJson.hooks[event]) continue;
    hooksJson.hooks[event] = desiredByEvent[event];
    changed = true;
  }

  if (changed) {
    await writeHookFile(expanded, hooksJson);
    log.success(`${opts.removeAll ? 'Removed' : 'Updated'} teamai hooks in ${hooksPath}`);
  } else {
    log.debug(`teamai hooks already up-to-date in ${hooksPath}`);
  }
}

// ─── GitHub Copilot CLI (standalone hooks/*.json) reconcile ──

function copilotEntryCommands(entry: HookFileEntry): string[] {
  return [entry.bash, entry.powershell, entry.command].flatMap((command) => command ? [command] : []);
}

function unmarkCopilotGlobal(command: string): string {
  return command.replace(/ --copilot-global [^ "\r\n]+/, '');
}

function copilotBuiltinDef(event: string, matcher: string): HookDef | undefined {
  return builtinHookDefs(COPILOT_TOOL_ID).find(def =>
    def.command.includes(`teamai hook-dispatch ${event} --tool copilot `) && (def.matcher ?? '*') === matcher,
  );
}

/**
 * The shared user file holds every built-in, so the event's project applies its
 * own `builtin.disabled`. A root hooks file that does not parse disables nothing.
 */
export async function copilotBuiltinDisabled(localConfig: LocalConfig | null, event: string, matcher: string): Promise<boolean> {
  const def = copilotBuiltinDef(event, matcher);

  if (!localConfig || !def) return false;
  const builtin = await readBuiltinOverride(localConfig);

  return builtin.known && (builtin.override?.disabled ?? []).includes(def.key);
}

/**
 * True while a hook file Copilot runs still holds this built-in, under any
 * filename: a user hook file, or for a copy from a project file (no
 * `--copilot-global`), also the `.github/hooks` of the project Copilot loaded
 * (`COPILOT_PROJECT_DIR`, else the event's project), where an upgrade moved it
 * from. A copy cached from a file whose built-ins were removed then stops; it
 * never defers to another copy, which the session may not have loaded.
 */
export async function copilotBuiltinInstalled(event: string, matcher: string, projectConfig: LocalConfig | null): Promise<boolean> {
  const def = copilotBuiltinDef(event, matcher);

  if (!def) return false;
  const expected = toCopilotEntry(def);
  const dirs = [path.join(toolHome(COPILOT_TOOL_ID), 'hooks')];

  const project = projectConfig && (process.env.COPILOT_PROJECT_DIR?.trim()
    || (projectConfig.scope === 'project' ? resolveBaseDir(projectConfig) : undefined));

  if (project) dirs.push(path.join(project, '.github', 'hooks'));

  for (const dir of dirs) {
    for (const name of await readdir(dir).catch((): string[] => [])) {
      if (!name.endsWith('.json')) continue;
      const json = await readJson<JsonValue>(path.join(dir, name));

      if (copilotRunsEntries(json).some(([entryEvent, entryMatcher, command]) => entryEvent === CLAUDE_TO_COPILOT_EVENTS[def.event]
        && entryMatcher === expected.matcher && [expected.bash, expected.powershell].includes(unmarkCopilotGlobal(command)))) return true;
    }
  }

  return false;
}

/**
 * Remove the built-ins from every native JSON hook file in the user hooks
 * directory, whichever project configured its filename.
 */
export async function removeCopilotGlobalBuiltins(): Promise<void> {
  const dir = path.join(toolHome(COPILOT_TOOL_ID), 'hooks');
  const files = await readdir(dir).catch((): string[] => []);

  for (const name of files.filter(f => f.endsWith('.json')).sort()) {
    const file = path.resolve(dir, name);
    const json = await readJson<JsonValue>(file);

    if (isJsonObject(json) && json.version === COPILOT_HOOK_SCHEMA_VERSION && json.hooks) {
      await reconcileHooks(file, COPILOT_TOOL_ID, [], { removeAll: true, copilotGlobal: file });
    }
  }
}

/** Upgrade only the source marker when unresolved team hooks require retaining the installed set. */
async function markCopilotGlobalBuiltins(file: string): Promise<void> {
  const json = await readHookFile<CopilotHooksJson>(file, { version: COPILOT_HOOK_SCHEMA_VERSION, hooks: {} }, 'copilot', hookSyntaxOf(COPILOT_TOOL_ID));
  const commands = new Set(builtinHookDefs(COPILOT_TOOL_ID).flatMap(def => copilotEntryCommands(toCopilotEntry(def))));
  let changed = false;

  for (const entries of Object.values(json.hooks ?? {})) {
    for (const entry of entries) {
      if (!isJsonObject(entry)) continue;
      const read = hookFileEntryOf(entry);

      for (const field of ['bash', 'powershell', 'command'] as const) {
        const current = read?.[field];
        const command = current && unmarkCopilotGlobal(current);

        if (command && commands.has(command)) {
          const marked = command.replace('--tool copilot', `--tool copilot --copilot-global ${copilotGlobalSource(file)}`);

          if (current === marked) continue;
          entry[field] = marked;
          changed = true;
        }
      }
    }
  }

  if (changed) await writeHookFile(file, json);
}

async function reconcileCopilotFormat(
  hooksPath: string,
  tool: string,
  teamDefs: HookDef[],
  opts: ReconcileHooksOptions,
  priorTeamCommands: Set<string>,
  isHeld: HeldEntryCheck,
): Promise<void> {
  const expanded = expandHome(hooksPath);
  const existed = await pathExists(expanded);

  if (opts.removeAll && !existed) {
    log.debug(`No teamai hooks to remove from ${hooksPath}`);

    return;
  }

  const hooksJson: CopilotHooksJson = await readHookFile<CopilotHooksJson>(expanded, {
    version: COPILOT_HOOK_SCHEMA_VERSION,
    hooks: {},
  }, 'copilot', hookSyntaxOf(tool));

  let changed = hooksJson.version !== COPILOT_HOOK_SCHEMA_VERSION;
  hooksJson.version = COPILOT_HOOK_SCHEMA_VERSION;

  if (!hooksJson.hooks) hooksJson.hooks = {};

  const builtinCommands = new Set(builtinHookDefs(tool).flatMap(def =>
    copilotEntryCommands(toCopilotEntry(def)),
  ));

  const isManaged = (entry: JsonValue): boolean => {
    const read = hookFileEntryOf(entry);

    return read !== null && copilotEntryCommands(read).some(command =>
      priorTeamCommands.has(command) || (opts.teamOnly || opts.copilotGlobal
        ? builtinCommands.has(unmarkCopilotGlobal(command))
        : TEAMAI_COMMAND_MARKERS.some(marker => command.includes(marker))),
    );
  };

  const defs = opts.removeAll ? [] : desiredDefs(tool, teamDefs, opts);
  const desiredByEvent: Record<string, CopilotHookEntry[]> = {};

  for (const def of defs) {
    const event = CLAUDE_TO_COPILOT_EVENTS[def.event];

    if (!event) continue;
    (desiredByEvent[event] ??= []).push(toCopilotEntry(def, opts.copilotGlobal));
  }

  for (const event of Object.keys(hooksJson.hooks)) {
    const existing = hooksJson.hooks[event] ?? [];
    const untouched = existing.filter((entry, index) => isHeld(event, existing, index) || !isManaged(entry));
    const desired = desiredByEvent[event] ?? [];
    const next = [...untouched, ...desired];

    if (next.length === 0 && !opts.removeAll) {
      if (existing.length > 0) changed = true;
      delete hooksJson.hooks[event];
      continue;
    }

    if (JSON.stringify(existing) !== JSON.stringify(next)) {
      hooksJson.hooks[event] = next;
      changed = true;
    }
  }

  for (const event of desiredEventOrder(defs, (value) => CLAUDE_TO_COPILOT_EVENTS[value])) {
    if (hooksJson.hooks[event]) continue;
    hooksJson.hooks[event] = desiredByEvent[event];
    changed = true;
  }

  // A file left holding no hooks and nothing else does nothing in Copilot:
  // never create one, and delete one git does not track. Not on a removal: it
  // keeps the events it empties, so an empty file it finds was already empty
  // and may be the member's (removeCopilotGlobalBuiltins visits every file).
  const holdsNothing = Object.keys(hooksJson.hooks).length === 0
    && Object.keys(hooksJson).every((key) => key === 'version' || key === 'hooks');

  const { gitUntracked } = await import('./git-exclude.js');

  if (holdsNothing && !existed) {
    log.debug(`No teamai hooks to write to ${hooksPath}`);
  } else if (holdsNothing && !opts.removeAll && await gitUntracked(expanded, 'entry')) {
    await rm(expanded, { force: true });
    log.success(`Removed ${hooksPath}: no hooks left in it`);
  } else if (changed || !existed) {
    await writeHookFile(expanded, hooksJson);
    log.success(`${opts.removeAll ? 'Removed' : 'Updated'} teamai hooks in ${hooksPath}`);
  } else {
    log.debug(`teamai hooks already up-to-date in ${hooksPath}`);
  }
}

// ─── Codex (hooks.json) reconcile ───────────────────────────

/** A Codex-format hooks document as `tool` loads it: Muse Code refuses a settings.json without `schema_version: 1`. */
function codexFormatDocument(tool: string, hooksJson: CodexHooksJson): CodexHooksJson {
  return tool === MUSE_TOOL_ID && hooksJson.schema_version === undefined
    ? { schema_version: 1, ...hooksJson }
    : hooksJson;
}

/**
 * One group of an event after an edit of a Codex-format hooks file: `keep`
 * names a group of the file as it was read, by its index there; `write` is
 * content teamai renders. Only a `keep` carries a member's approval to a new
 * position, so a copy of a group's content never inherits one.
 */
export type CodexGroupSlot = { keep: number } | { write: CodexHookMatcher };

/** The groups of each event an edit changes, in their new order; null deletes the event. */
type CodexHookPlan = Record<string, CodexGroupSlot[] | null>;

/**
 * Write a Codex-format hooks file (Codex, its internal variants, Muse) as
 * `plan` lays out the events it changes; one that does not parse is left
 * byte-identical (#993). Codex keys a member's approval of a group by its
 * position (#1250), so a write that moves a kept group in the public Codex's
 * file carries the approvals of the groups that moved to their new keys, unless
 * `codexTrust` is disabled. `withdrawsDroppedTrust` also takes the approvals of
 * the handlers the write drops out of Codex's config; no other write starts
 * Codex. True when the file was written.
 */
export async function editCodexHookFile(
  file: string,
  tool: string,
  plan: (hooks: Readonly<Record<string, readonly JsonValue[]>>) => CodexHookPlan,
  codexTrust: CodexTrustPolicy,
  { withdrawsDroppedTrust = false } = {},
): Promise<boolean> {
  const doc = await readHookFile<CodexHooksJson>(file, {}, 'codex', hookSyntaxOf(tool));
  // readHookFile refused a file whose hooks are not an object of lists.
  const hooks = doc.hooks ?? {};
  const next = { ...hooks };
  const planned = plan(hooks);
  const retained = new Map<string, string>();

  for (const [event, groups] of Object.entries(hooks)) {
    if (Object.hasOwn(planned, event)) continue;
    groups.forEach((group, index) => hookFileEntryOf(group)?.hooks?.forEach((_, handler) => {
      const key = codexHookKey(file, event, index, handler);
      retained.set(key, key);
    }));
  }

  let changed = false;

  for (const [event, slots] of Object.entries(planned)) {
    const before = hooks[event] ?? [];

    if (slots === null) {
      changed ||= Object.hasOwn(hooks, event);
      delete next[event];
      continue;
    }

    const groups = slots.map((slot, index) => {
      const from = 'keep' in slot ? slot.keep : isDeepStrictEqual(slot.write, before[index]) ? index : undefined;
      const group = 'keep' in slot ? before[slot.keep] : slot.write;

      if (from !== undefined) {
        hookFileEntryOf(group)?.hooks?.forEach((_, handler) => retained.set(codexHookKey(file, event, index, handler), codexHookKey(file, event, from, handler)));
      }

      return group;
    });

    if (JSON.stringify(groups) === JSON.stringify(before)) continue;
    next[event] = groups;
    changed = true;
  }

  if (!changed) return false;

  const write = async (): Promise<void> => {
    await ensureDir(path.dirname(file));
    await writeHookFile(file, codexFormatDocument(tool, { ...doc, hooks: next }));
  };

  const keptFrom = new Set(retained.values());

  const dropsHandlers = Object.entries(hooks).some(([event, groups]) => groups.some((group, index) =>
    hookFileEntryOf(group)?.hooks?.some((_, handler) => !keptFrom.has(codexHookKey(file, event, index, handler)))));

  if (codexTrust.kind === 'disabled' || !isCodexTrustGatedTool(tool)
    || ([...retained].every(([to, from]) => to === from) && !(withdrawsDroppedTrust && dropsHandlers))) {
    await write();

    return true;
  }

  const at = codexTrustAt(tool, codexTrust.codexHome);

  if ('kind' in at) {
    await write();
    log.warn(`Codex may skip the hooks that moved in ${file} until you approve them in /hooks: ${at.reason}`);

    return true;
  }

  const dir = path.dirname(file);
  const inHome = canonicalProjectRoot(dir) === canonicalProjectRoot(at.codexHome);
  const cwd = inHome ? getUserHome() : path.dirname(dir);

  // A project's file is read by Codex at the home of each tool that trusts the project, so each keeps its approvals. A
  // home that does not exist holds none, and Codex started there would make it.
  const homes = inHome ? [at] : [...new Map([at, ...codexTrustTools().flatMap((other) => {
    const reads = codexTrustAt(other, codexTrust.codexHome);

    return 'kind' in reads || !existsSync(reads.codexHome) ? [] : [reads];
  })].map((one) => [canonicalProjectRoot(one.codexHome), one])).values()];

  const kept = homes.reduceRight<() => Promise<void>>((inner, home) => async () => {
    const trust = await keepCodexHookTrust({ ...home, cwd, file }, retained, inner);

    if (trust.kind === 'failed') {
      log.warn(`Codex may skip the hooks that moved in ${file} until you approve them in /hooks: ${trust.reason}`);
    }
  }, write);

  await kept();

  return true;
}

/** Codex and each instance of it this process knows: the tools whose homes a Codex trust pass covers. */
function codexTrustTools(): string[] {
  return [CODEX_TOOL_ID, ...toolInstancesFor('use').flatMap(({ kind, name }) => kind === 'instance' && baseToolOf(name) === CODEX_TOOL_ID ? [name] : [])];
}

async function reconcileCodexFormat(
  hooksPath: string,
  tool: string,
  teamDefs: HookDef[],
  opts: ReconcileHooksOptions,
  priorRecords: ManagedHookRecord[],
  isHeld: HeldEntryCheck,
): Promise<{ records: ManagedHookRecord[]; newIndexByOld: Map<string, Map<number, number>> }> {
  const expanded = expandHome(hooksPath);
  await ensureDir(path.dirname(expanded));

  const isManaged = (event: string, index: number, entries: readonly JsonValue[]): boolean => {
    const entry = hookFileEntryOf(entries[index]);

    if (!entry) return false;
    const cmd = codexGroupCommand(entries[index]);

    // The team-hook dispatchers have their own pass (reconcileCodexDispatchers).
    if (!opts.removeAll && isCodexTeamHookDispatcher(cmd)) return false;

    return (opts.teamOnly
      ? isExactBuiltinEntry(event, tool, entry)
      : TEAMAI_COMMAND_MARKERS.some((marker) => cmd.includes(marker)))
      || priorRecords.some((record) => tool === CODEX_TOOL_ID
        ? ownsCodexEntry(record, event, index, entries)
        : record.command === cmd);
  };

  const defs = opts.removeAll ? [] : desiredDefs(tool, teamDefs, opts);
  const eventOrder = desiredEventOrder(defs, (e) => e);

  const records: ManagedHookRecord[] = [];
  const newIndexByOld = new Map<string, Map<number, number>>();

  const changed = await editCodexHookFile(expanded, tool, (hooks) => Object.fromEntries(
    [...eventOrder, ...Object.keys(hooks).filter((e) => !eventOrder.includes(e))].map((event) => {
      const existing = hooks[event] ?? [];
      const eventDefs = defs.filter((d) => d.event === event);
      const desiredEntries = eventDefs.map(toCodexEntry);
      const slots: CodexGroupSlot[] = [];
      const shifts = new Map<number, number>();
      const placedAt: number[] = [];

      const place = (write: CodexHookMatcher): void => {
        placedAt.push(slots.length);
        slots.push({ write });
      };

      existing.forEach((_, index) => {
        if (isHeld(event, existing, index) || !isManaged(event, index, existing)) {
          if (index !== slots.length) shifts.set(index, slots.length);
          slots.push({ keep: index });
        } else if (placedAt.length < desiredEntries.length) {
          place(desiredEntries[placedAt.length]);
        }
      });
      desiredEntries.slice(placedAt.length).forEach(place);

      if (shifts.size > 0) newIndexByOld.set(event, shifts);
      eventDefs.forEach((def, index) => {
        if (def.source !== 'team') return;
        const record: ManagedHookRecord = { id: def.key, event, command: def.command };

        if (def.matcher && def.matcher !== '*') record.matcher = def.matcher;

        if (tool === CODEX_TOOL_ID) {
          record.codexEntryIndex = placedAt[index];
          record.codexEntry = desiredEntries[index];
        }

        records.push(record);
      });

      return [event, slots];
    })), opts.codexTrust ?? { kind: 'disabled' }, { withdrawsDroppedTrust: opts.removeAll === true });

  if (changed) {
    log.success(`${opts.removeAll ? 'Removed' : 'Updated'} teamai hooks in ${hooksPath}`);
  } else {
    log.debug(`teamai hooks already up-to-date in ${hooksPath}`);
  }

  return { records, newIndexByOld };
}

/** Recover only a unique match on the definition or fields the manifest recorded. */
function ownsCodexEntry(record: ManagedHookRecord, event: string, index: number, entries: readonly JsonValue[]): boolean {
  if (record.event !== event) return false;
  const entry = entries[index];

  if (record.codexEntry && record.codexEntryIndex === index && isDeepStrictEqual(entry, record.codexEntry)) return true;

  // Legacy manifests omitted timeout and additionalContextLimit. Requiring
  // those unrecorded options to be absent would orphan hooks on upgrade.
  const matches = record.codexEntry
    ? (candidate: JsonValue) => isDeepStrictEqual(candidate, record.codexEntry)
    : (candidate: JsonValue) => {
      const read = hookFileEntryOf(candidate);

      return read !== null
        && read.matcher === record.matcher
        && read.hooks?.length === 1
        && read.hooks[0].type === 'command'
        && read.hooks[0].command === record.command;
    };

  return matches(entry) && entries.filter(matches).length === 1;
}

// ─── ZCode (~/.zcode/cli/config.json) reconcile ─────────────

/** The launcher this build writes beside ZCode's config, and the WSH one it replaced. */
const ZCODE_LAUNCHER = 'teamai-hook-dispatch.mjs';
const ZCODE_LEGACY_LAUNCHER = 'teamai-hook-dispatch.vbs';

/** Absolute path of the ZCode launcher — it must sit next to the config file. */
function zcodeLauncherPath(settingsFile: string): string {
  return path.join(path.dirname(expandHome(settingsFile)), ZCODE_LAUNCHER);
}

/** The pre-fix WSH launcher, kept as a name so inject can delete what it left behind. */
function zcodeLegacyLauncherPath(settingsFile: string): string {
  return path.join(path.dirname(expandHome(settingsFile)), ZCODE_LEGACY_LAUNCHER);
}

async function reconcileZcodeFormat(
  settingsPath: string,
  tool: string,
  teamDefs: HookDef[],
  opts: ReconcileHooksOptions,
  priorTeamCommands: Set<string>,
  isHeld: HeldEntryCheck,
): Promise<void> {
  const expanded = expandHome(settingsPath);
  await ensureDir(path.dirname(expanded));
  const launcherPath = zcodeLauncherPath(expanded);

  // The launcher carries ZCode's stdin and stdout to the dispatch and the
  // dispatch's exit code back to ZCode, and keeps the dispatch from opening a
  // console window. It is a Node script because no WSH host can do any of that
  // (see toZcodeEntry).
  const launcherScript = [
    '// TeamAI hook dispatcher: argv-preserving, invisible, exit-code transparent.',
    "import { spawnSync } from 'node:child_process';",
    '',
    'const tail = process.argv[2];',
    'if (!tail) process.exit(1);',
    '',
    "const { status } = spawnSync(tail, { shell: true, stdio: 'inherit', windowsHide: true });",
    'process.exit(status ?? 1);',
    '',
  ].join('\n');

  if (opts.removeAll && !opts.teamOnly) {
    // Unconditional: after a normal inject the file equals the template, so a
    // content-diff gate never fires and the script would be left behind.
    await rm(launcherPath, { force: true });
  } else if (!opts.removeAll && process.platform === 'win32') {
    // POSIX never runs the launcher — writing it there would litter ~/.zcode
    // with a script no entry references.
    const existingLauncher = await readFileSafe(launcherPath);

    if (existingLauncher !== launcherScript) {
      await writeFile(launcherPath, launcherScript);
    }
  }

  // The pre-fix WSH launcher is dead weight now that the entries point at the
  // .mjs, and only Windows ever wrote one — drop it everywhere so a stale copy
  // cannot sit in ~/.zcode forever.
  await rm(zcodeLegacyLauncherPath(expanded), { force: true });
  const cfg: ZcodeHooksJson = await readHookFile<ZcodeHooksJson>(expanded, {}, 'zcode', hookSyntaxOf(tool));

  if (!cfg.hooks) cfg.hooks = {};
  let changed = false;
  // ZCode validates the hooks block against a strict schema and REJECTS THE
  // WHOLE BLOCK on any unrecognized key (observed: `config_file_invalid —
  // hooks: Unrecognized key: "description"` → hookCount 0 → nothing fires).
  // Heal the config by keeping only the keys the schema documents. The
  // documented root-level set is enabled, events, timeoutMs and maxOutputBytes
  // (https://zcode.z.ai/en/docs/hooks, Configuration Sources example, accessed
  // 2026-10-13; documented defaults 60000 ms and 32768 bytes). We only ever
  // write `enabled` and `events` ourselves, so a timeoutMs/maxOutputBytes
  // value present in the file was put there by the user against the documented
  // schema. Every published zcode-app-cli accepts both keys: the oldest
  // package, 3.3.5-1 (2026-07-14), already validates the hooks block with
  // timeoutMs and maxOutputBytes as optional positive integers
  // (number().int().positive(), vendor/zcode.cjs) next to enabled and events,
  // and teamai's ZCode support landed on 2026-09-09, after 3.10.2. So a value
  // that passes that schema is kept silently — stripping it would silently
  // lose the user's tuning on every reconcile (#1049's failure mode). A value
  // that fails it (zero, negative, non-integer) would make ZCode reject the
  // whole hooks block, so it takes the same strip-and-warn path as an
  // unrecognized key (#1059's value check).
  const knownHookKeys = new Set(['enabled', 'events', 'timeoutMs', 'maxOutputBytes']);
  const unknownHookKeys = Object.keys(cfg.hooks).filter((k) => !knownHookKeys.has(k));

  if (unknownHookKeys.length > 0) {
    for (const k of unknownHookKeys) delete cfg.hooks[k];
    changed = true;
    log.warn(
      `Removed unrecognized ZCode hooks key(s) ${unknownHookKeys.map((k) => `"${k}"`).join(', ')} from ${expanded}. ` +
        `ZCode's strict schema would reject the whole hooks block otherwise; if your ZCode version ` +
        `documents these keys, tell us so the keep-list can be widened.`,
    );
  }

  for (const k of ['timeoutMs', 'maxOutputBytes'] as const) {
    const v = cfg.hooks[k];

    if (v === undefined) continue;

    // Mirror zcode-app-cli's own schema (number().int().positive(),
    // vendor/zcode.cjs): a failing value would drop the whole hooks block.
    if (!z.number().int().positive().safeParse(v).success) {
      delete cfg.hooks[k];
      changed = true;
      log.warn(
        `Removed invalid ZCode hooks value for "${k}" (${JSON.stringify(v)}) from ${expanded}: ` +
        `ZCode requires a positive integer there and would reject the whole hooks block otherwise.`,
      );
    }
  }

  // Config-file hooks are disabled by default in ZCode; entries we write would
  // never fire unless the runner is explicitly enabled. Persist the flip even
  // when the event arrays are already up to date — but only when installing.
  // Removal must preserve the runner state the user chose: re-enabling during
  // uninstall would switch hooks the user explicitly disabled back on.
  if (!opts.removeAll && cfg.hooks.enabled !== true) {
    cfg.hooks.enabled = true;
    changed = true;
  }

  if (!cfg.hooks.events) cfg.hooks.events = {};

  // ZCode hook entries carry no description field, so managed-entry detection
  // relies on the teamai command markers plus the managed-hooks manifest —
  // same strategy as the Codex format.
  const isManaged = (entry: JsonValue): boolean => {
    const read = hookFileEntryOf(entry);

    if (!read) return false;
    const cmd = zcodeEntryCommand(read);

    if (opts.teamOnly) return priorTeamCommands.has(cmd);

    if (opts.teamHookProjectRoot && isProjectGatedCommand(cmd)) {
      return isGatedForProject(cmd, opts.teamHookProjectRoot) || priorTeamCommands.has(cmd);
    }

    return TEAMAI_COMMAND_MARKERS.some((marker) => cmd.includes(marker)) || priorTeamCommands.has(cmd);
  };

  const defs = opts.removeAll ? [] : desiredDefs(tool, teamDefs, opts);
  const eventOrder = desiredEventOrder(defs, (e) => e);
  const eventsMap = cfg.hooks.events;
  const events = [...eventOrder, ...Object.keys(eventsMap).filter((e) => !eventOrder.includes(e))];

  for (const event of events) {
    const existing = eventsMap[event] ?? [];
    const untouched = existing.filter((e, index) => isHeld(event, existing, index) || !isManaged(e));
    const desiredEntries = defs.filter((d) => d.event === event).map((d) => toZcodeEntry(d, launcherPath));
    const newArr = [...untouched, ...desiredEntries];

    if (JSON.stringify(existing) !== JSON.stringify(newArr)) {
      eventsMap[event] = newArr;
      changed = true;
    }
  }

  if (changed) {
    await writeHookFile(expanded, cfg);
    log.success(`${opts.removeAll ? 'Removed' : 'Updated'} teamai hooks in ${settingsPath}`);
  } else {
    log.debug(`teamai hooks already up-to-date in ${settingsPath}`);
  }
}

// ─── Agent hooks (HTTP-source, issue #238) ──────────────────

/**
 * Whitelisted hook events for HTTP-source agent hooks
 * (Claude PascalCase, native in both claude & codex formats).
 */
export const AGENT_HOOK_EVENTS = new Set<string>([
  'SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'Stop',
]);

/** One HTTP-source agent hook to install. */
export interface AgentHookDef {
  slug: string;
  event: string;
  command: string;
  matcher?: string;
  timeout?: number;
}

/** Which hook settings formats an agent hook is written in: a new format is refused until it is decided here. */
const AGENT_HOOK_FORMATS: Readonly<Record<HookFormat, boolean>> = { claude: true, codex: true, cursor: false, copilot: false, zcode: false };

/** Whether teamai installs an agent hook for `tool`, from its user-scope hook channel. */
export function isAgentHookSupportedTool(tool: string): boolean {
  const channel = channelsOf(tool).hooks.user;

  if (channel === 'none' || channel === 'unknown') return false;

  switch (channel.channel) {
    case 'settings': return AGENT_HOOK_FORMATS[channel.format];
    // Beside the team's hooks, in the file teamai's bridge runs them from.
    case 'adapter': return isBridgedTeamHookTool(tool);
    default: {
      const unhandled: never = channel;

      return unhandled;
    }
  }
}

/**
 * Whether `tool` runs a team hook on the Claude `event`, from what teamai
 * writes for it: a Cursor or Copilot file has no entry for some events, and a
 * bridge runs BRIDGED_TEAM_HOOK_EVENTS only.
 */
export function runsTeamHookOn(tool: string, event: string): boolean {
  const channel = channelsOf(tool).hooks.user;

  if (channel === 'none' || channel === 'unknown') return false;

  switch (channel.channel) {
    case 'settings':
      switch (channel.format) {
        case 'cursor': return Object.hasOwn(CLAUDE_TO_CURSOR_EVENTS, event);
        case 'copilot': return Object.hasOwn(CLAUDE_TO_COPILOT_EVENTS, event);
        case 'claude': case 'codex': case 'zcode': return true;
        default: {
          const unhandled: never = channel.format;

          return unhandled;
        }
      }

    case 'adapter': return !isBridgedTeamHookTool(tool) || BRIDGED_TEAM_HOOK_EVENTS.has(event);
    default: {
      const unhandled: never = channel;

      return unhandled;
    }
  }
}

/**
 * Return true if the event is in the whitelisted agent hook event set.
 */
export function isAgentHookEvent(event: string): boolean {
  return AGENT_HOOK_EVENTS.has(event);
}

/**
 * Generate the description marker for an agent hook entry.
 * Produces: `[teamai:agent-hook:<slug>]`
 */
export function agentHookDescription(slug: string): string {
  return `${TEAMAI_AGENT_HOOK_PREFIX}${slug}]`;
}

/** True if a hook file entry is a teamai agent hook (optionally scoped to a slug). */
function isAgentClaudeEntry(entry: Pick<HookFileEntry, 'description'> | null, slug?: string): boolean {
  const desc = entry?.description ?? '';

  if (slug !== undefined) {
    return desc === agentHookDescription(slug);
  }

  return desc.startsWith(TEAMAI_AGENT_HOOK_PREFIX);
}

/**
 * Idempotently install or replace a single HTTP-source agent hook into a tool's
 * settings file. Claude format uses the marker description for precise replacement;
 * codex format uses the command for precise replacement. Only writes when content
 * has actually changed.
 */
export async function applyAgentHook(
  settingsPath: string,
  tool: string,
  def: AgentHookDef,
  codexTrust: CodexTrustPolicy,
): Promise<void> {
  const format = hookFormatOf(tool);

  // ZCode's strict schema rejects its whole config over a Claude-shaped `hooks` key (#1220).
  if (format === 'zcode') {
    throw new Error(`unsupported tool: ${tool} (agent hooks are not written in ZCode's hooks.events format)`);
  }

  const expanded = expandHome(settingsPath);
  await ensureDir(path.dirname(expanded));

  const hookDef: HookDef = {
    source: 'team',
    key: def.slug,
    event: def.event,
    matcher: def.matcher ?? '*',
    command: def.command,
    description: agentHookDescription(def.slug),
  };

  if (def.timeout !== undefined) hookDef.timeout = def.timeout;

  // Codex entries carry no description field, so agent hooks are matched by
  // their exact command string (and tracked in the local-agent agent-hook
  // manifest, the authoritative record for codex teardown). Backends must use
  // a unique command per codex agent-hook slug so replace/remove stay precise.
  if (format === 'codex') {
    const entry = toCodexEntry(hookDef);
    const isAgent = (group: JsonValue): boolean => codexGroupCommand(group) === def.command;

    const written = await editCodexHookFile(expanded, tool, (hooks) => {
      const existing = hooks[def.event] ?? [];
      const at = existing.findIndex(isAgent);

      const slots = existing.flatMap((group, index): CodexGroupSlot[] =>
        !isAgent(group) ? [{ keep: index }] : index === at ? [{ write: entry }] : []);

      if (at < 0) slots.push({ write: entry });

      return { [def.event]: slots };
    }, codexTrust);

    if (written) {
      log.success(`Installed agent hook [${def.slug}] in ${settingsPath}`);
    } else {
      log.debug(`agent hook [${def.slug}] already up-to-date in ${settingsPath}`);
    }
  } else {
    const settings: ClaudeSettingsJson = await readHookFile<ClaudeSettingsJson>(expanded, {}, format, hookSyntaxOf(tool));

    if (!settings.hooks) settings.hooks = {};
    const existing = settings.hooks[def.event] ?? [];
    const untouched = existing.filter((e) => !isAgentClaudeEntry(hookFileEntryOf(e), def.slug));
    const newArr = [...untouched, toClaudeEntry(hookDef)];

    if (JSON.stringify(existing) !== JSON.stringify(newArr)) {
      settings.hooks[def.event] = newArr;
      await writeHookFile(expanded, settings);
      log.success(`Installed agent hook [${def.slug}] in ${settingsPath}`);
    } else {
      log.debug(`agent hook [${def.slug}] already up-to-date in ${settingsPath}`);
    }
  }
}

/**
 * Remove a single agent hook from a tool's settings file by slug (claude) or
 * command (codex). Silent if the file does not exist or there is no matching entry.
 * Only writes when content has actually changed.
 */
export async function removeAgentHook(
  settingsPath: string,
  tool: string,
  opts: { slug: string; command?: string },
  codexTrust: CodexTrustPolicy,
): Promise<void> {
  const expanded = expandHome(settingsPath);

  if (!(await pathExists(expanded))) return;
  const format = hookFormatOf(tool);

  // Codex removal matches by command (no marker in the file); callers pass the
  // command recorded in the agent-hook manifest, which is the source of truth
  // for codex teardown.
  if (format === 'codex') {
    if (!opts.command) return;

    const written = await editCodexHookFile(expanded, tool, (hooks) => Object.fromEntries(
      Object.entries(hooks).flatMap(([event, groups]): Array<[string, CodexGroupSlot[] | null]> => {
        const kept = groups.flatMap((group, index) => codexGroupCommand(group) === opts.command ? [] : [{ keep: index }]);

        return kept.length === groups.length ? [] : [[event, kept.length > 0 ? kept : null]];
      })), codexTrust);

    if (written) log.success(`Removed agent hook [${opts.slug}] from ${settingsPath}`);
  } else {
    const settings: ClaudeSettingsJson = await readHookFile<ClaudeSettingsJson>(expanded, {}, format, hookSyntaxOf(tool));

    if (!settings.hooks) return;
    let changed = false;

    for (const event of Object.keys(settings.hooks)) {
      const before = settings.hooks[event];
      const after = before.filter((e) => !isAgentClaudeEntry(hookFileEntryOf(e), opts.slug));

      if (after.length !== before.length) {
        changed = true;

        if (after.length === 0) {
          delete settings.hooks[event];
        } else {
          settings.hooks[event] = after;
        }
      }
    }

    if (changed) {
      await writeHookFile(expanded, settings);
      log.success(`Removed agent hook [${opts.slug}] from ${settingsPath}`);
    }
  }
}

/**
 * Install an agent hook for a tool whose hooks teamai's bridge runs: in its
 * bridged file, beside the team's, so it blocks, matches and adds context as
 * in Claude Code. Then rewire the hosts that register one entry per event.
 */
export async function applyBridgedAgentHook(tool: string, def: AgentHookDef): Promise<void> {
  await applyAgentHook(bridgedTeamHookFile(tool), tool, def, { kind: 'disabled' });
  await rewireBridgedTeamHooks(tool);
}

/** Whether `tool`'s bridged file holds the agent hook `slug`. */
export async function hasBridgedAgentHook(tool: string, slug: string): Promise<boolean> {
  const settings = await readHookFile<ClaudeSettingsJson>(bridgedTeamHookFile(tool), {}, 'claude', 'json');

  return Object.values(settings.hooks ?? {}).some((entries) => entries.some((entry) => isAgentClaudeEntry(hookFileEntryOf(entry), slug)));
}

/** Remove an agent hook `applyBridgedAgentHook` installed. */
export async function removeBridgedAgentHook(tool: string, slug: string): Promise<void> {
  await removeAgentHook(bridgedTeamHookFile(tool), tool, { slug }, { kind: 'disabled' });
  await rewireBridgedTeamHooks(tool);
}

/**
 * Kiro, Hermes and OpenClaw register an entry for each event the bridged file has hooks on; the others read the file as they run.
 * Only those entries change: teamai's own hooks there stay as they are, removed by an uninstall included.
 */
async function rewireBridgedTeamHooks(tool: string): Promise<void> {
  const channel = channelsOf(tool).hooks.user;

  if (channel === 'none' || channel === 'unknown' || channel.channel !== 'adapter') return;

  switch (channel.adapter) {
    case 'kiro-hooks': {
      const { reconcileKiroTeamHooks } = await import('./kiro-hooks.js');
      await reconcileKiroTeamHooks();

      return;
    }

    case 'hermes-plugin': {
      const { refreshHermesTeamHooks } = await import('./hermes-hooks.js');
      await refreshHermesTeamHooks();

      return;
    }

    case 'openclaw-hook': {
      const { refreshOpenClawTeamHooks } = await import('./openclaw-hooks.js');
      await refreshOpenClawTeamHooks();

      return;
    }

    // PreToolUse is in agy's hooks.json only while a hook needs it. Only a pull installs teamai's hook there, so an
    // uninstall that removes it before the agent hooks does not get it back.
    case 'agy-hooks': {
      const { hasAgyHooks, reconcileAgyHooks } = await import('./agy-hooks.js');

      if (await hasAgyHooks()) await reconcileAgyHooks();

      return;
    }

    case 'opencode-plugin':
    case 'omp-extension':
    case 'pi-extension':
    case 'dsh-hooks':
      return;
    default: {
      const unhandled: never = channel.adapter;

      return unhandled;
    }
  }
}

// ─── Public reconcile API ───────────────────────────────────

/**
 * What keeps a hook file in `format` from holding its events as an object of lists, or null when
 * nothing does: a missing `hooks` (or ZCode's `hooks.events`) holds no events.
 */
function hookEventsProblem(json: JsonValue, format: HookFormat): string | null {
  if (!isJsonObject(json)) return 'the file is not a JSON object';
  const block = json.hooks;

  if (block === undefined) return null;

  if (!isJsonObject(block)) return 'hooks is not an object';
  const [key, events] = format === 'zcode' ? ['hooks.events', block.events] : ['hooks', block];

  if (events === undefined) return null;

  if (!isJsonObject(events)) return `${key} is not an object`;
  const event = Object.keys(events).find((name) => !Array.isArray(events[name]));

  return event === undefined ? null : `${key}.${event} is not a list`;
}

/**
 * A hook settings file teamai writes back, or `fallback` when there is none. One that does not
 * parse, is not a JSON object, or does not hold its events as an object of lists is the member's
 * to repair (#993): writing it would replace what teamai cannot read, so the hook pass for it
 * stops here, the file left byte-identical and nothing recorded, and the first pull after the
 * repair writes it. The entries in each list are as the member wrote them.
 */
export async function readHookFile<T>(file: string, fallback: T, format: HookFormat, syntax: JsonSyntax): Promise<T> {
  const read = await readJsonObject(file, syntax);

  if (read.kind === 'invalid') {
    throw new Error(`${file} does not parse (${read.error}), so teamai left it as it is. Fix it, then run the command again.`);
  }

  if (read.kind !== 'ok') return fallback;
  const problem = hookEventsProblem(isJsonValue(read.value) ? read.value : null, format);

  if (problem !== null) {
    throw new Error(`${file}: ${problem}, so teamai left the file as it is. Fix it, then run the command again.`);
  }

  // SAFETY: hookEventsProblem checked that the file holds a JSON object whose events are an object of
  // lists, the shape of every T a caller names; the entries in those lists are as the member wrote them.
  return read.value as T;
}

/** A hook file `readHookFile` read, written back: a file holding the member's comments keeps them. */
async function writeHookFile<T>(file: string, data: T): Promise<void> {
  await writeJsonKeepingComments(file, data, () => writeJson(file, data));
}

/**
 * Reconcile a single tool settings/hooks file to the desired teamai hook set
 * (built-in A + supplied team B defs). Idempotent; only writes on change.
 */
export async function reconcileHooks(
  settingsPath: string,
  tool: string,
  teamDefs: HookDef[] = [],
  given: ReconcileHooksOptions = {},
): Promise<void> {
  const opts = { ...given, builtinForm: given.removeAll ? WAITED_LOGIN_FORM : await builtinHookFormOf({ tool, settingsPath, from: given.builtinFormFrom ?? 'version', toolRoots: given.toolRoots }) };
  const manifestKey = opts.manifestKey ?? tool;

  if (opts.mainCheckout) {
    const target = opts.mainCheckout;

    return reconcileMainCheckoutTeamHooks(settingsPath, tool, teamDefs, {
      manifestPath: target.manifestPath,
      legacyManifestPath: legacyManagedHooksPath(target.root),
      checkoutManifestPath: target.checkoutManifestPath,
      sharedWithOtherInstall: target.sharedWithOtherInstall,
      current: target.worktreeScoped ? undefined : target.current,
      root: target.worktreeScoped ? undefined : target.root,
      removeAll: opts.removeAll,
      teamHookHistory: opts.teamHookHistory,
      codexTrust: opts.codexTrust,
    });
  }

  const teamActive = !!opts.manifestPath || !!opts.dropTeamEntries;
  const manifest = opts.manifestPath ? await readManifest(opts.manifestPath) : null;

  // Pre-#370 Codex hooks used this same file. Persist their authority in the
  // new manifest before touching the file; retire the old records only on success.
  const legacy = opts.teamOnly && tool === CODEX_TOOL_ID && opts.legacyManifestPath && manifest
    ? await readManifest(opts.legacyManifestPath) : null;

  if (legacy?.[tool]?.length && manifest && opts.manifestPath) {
    manifest[manifestKey] = [...(manifest[manifestKey] ?? []), ...legacy[tool]];
    await writeJson(expandHome(opts.manifestPath), manifest);
  }

  const allPriorRecords = manifest?.[manifestKey] ?? [];
  const renderCodebuddyWindows = tool === 'codebuddy' && process.platform === 'win32' && opts.codebuddyDualRunner === true;
  const scopedDefs = scopedTeamDefs(teamDefs, opts.teamHookProjectRoot, { tool, file: settingsPath }, false, opts.teamHookChildRoots, renderCodebuddyWindows);

  const projectRecords = opts.teamHookProjectRoot
    ? allPriorRecords.filter((r) => isGatedForProject(r.command, opts.teamHookProjectRoot!))
    : allPriorRecords;

  // A held hook's record is set aside (#913): each format leaves the entry it
  // names before anything else can claim it, and the manifest carries the
  // record over while that entry is there.
  const heldIds = new Set(opts.removeAll ? [] : opts.heldTeamHookIds ?? []);

  // An entry a lost record leaves is teamai's when it equals a team render, and is adopted (#993):
  // replaced by today's render, or removed when nothing is desired. A held one is left, as a recorded one is.
  const unrecorded = manifest && opts.teamHookHistory
    ? await judgeUnrecordedTeamEntries(settingsPath, tool, scopedDefs, projectRecords, opts)
    : null;

  for (const message of unrecorded?.kept ?? []) log.warn(message);
  const adopted = unrecorded?.adopted ?? [];
  const held = [...projectRecords, ...adopted].filter((r) => heldIds.has(r.id));

  const heldRecords = opts.teamHookProjectRoot
    ? await regateHeldTeamHooks(settingsPath, tool, held, opts.teamHookProjectRoot, opts.teamHookChildRoots ?? [])
    : held;

  const keptHeld = new Map<ManagedHookRecord, string>();
  const isHeld = heldEntryCheck(tool, heldRecords, keptHeld, !opts.teamHookProjectRoot, opts.hookFormatOverride);
  const recorded = projectRecords.filter((r) => !heldIds.has(r.id));
  const priorRecords = [...recorded, ...adopted.filter((r) => !heldIds.has(r.id))];
  const desiredTeamCommands = new Set(scopedDefs.filter((d) => !d.tools || d.tools.includes(tool)).map((d) => d.command));
  const priorTeamCommands = new Set(priorRecords.map((r) => r.command));

  const format = hookFormatOf(tool, opts.hookFormatOverride);
  let codex: Awaited<ReturnType<typeof reconcileCodexFormat>> | undefined;

  if (format === 'cursor') {
    await reconcileCursorFormat(settingsPath, tool, scopedDefs, opts, teamActive, priorTeamCommands, isHeld);
  } else if (format === 'copilot') {
    await reconcileCopilotFormat(settingsPath, tool, scopedDefs, opts, priorTeamCommands, isHeld);
  } else if (format === 'codex') {
    codex = await reconcileCodexFormat(settingsPath, tool, scopedDefs, opts, priorRecords, isHeld);
  } else if (format === 'zcode') {
    await reconcileZcodeFormat(settingsPath, tool, scopedDefs, opts, priorTeamCommands, isHeld);
  } else {
    await reconcileClaudeFormat(settingsPath, tool, scopedDefs, {
      ...opts,
      // In a shared HOME settings file, only remove team entries belonging to
      // this project. User-scope installs retain the historical marker sweep.
      teamHookProjectRoot: opts.teamHookProjectRoot,
    }, teamActive, desiredTeamCommands, priorTeamCommands, priorRecords, isHeld);
  }

  // Update the manifest's team-hook index for this tool (when manifest is active).
  if (opts.manifestPath && manifest && !opts.keepRecords) {
    const followCodexMove = (record: ManagedHookRecord): ManagedHookRecord => {
      const index = record.codexEntryIndex === undefined ? undefined : codex?.newIndexByOld.get(record.event)?.get(record.codexEntryIndex);

      return index === undefined ? record : { ...record, codexEntryIndex: index };
    };

    const records = [
      ...codex?.records ?? manifestRecordsForTool(teamDefs, { tool, file: settingsPath }, !!opts.removeAll, opts.teamHookProjectRoot, opts.teamHookChildRoots, renderCodebuddyWindows),
      ...heldRecords.filter((r) => keptHeld.has(r)).map((r) => followCodexMove({ ...r, command: keptHeld.get(r)! })),
    ];

    const prev = manifest[manifestKey] ?? [];

    // Main-checkout team-only files belong to one project; their old gated
    // records are consumed on migration. HOME retains the other projects.
    const retained = (opts.teamHookProjectRoot
      ? prev.filter((r) => !isGatedForProject(r.command, opts.teamHookProjectRoot!))
      : prev.filter((r) => !opts.teamOnly && isProjectGatedCommand(r.command))).map(followCodexMove);

    const nextRecords = [...retained, ...records];
    const sameAsPrev = JSON.stringify(prev) === JSON.stringify(nextRecords);
    const hadEntry = Object.prototype.hasOwnProperty.call(manifest, manifestKey);

    if (nextRecords.length === 0) {
      if (hadEntry) {
        delete manifest[manifestKey];
        await writeJson(expandHome(opts.manifestPath), manifest);
      }
    } else if (!sameAsPrev) {
      manifest[manifestKey] = nextRecords;
      await writeJson(expandHome(opts.manifestPath), manifest);
    }
  }

  if (legacy?.[tool]?.length && opts.legacyManifestPath) {
    delete legacy[tool];
    await writeJson(expandHome(opts.legacyManifestPath), legacy);
  }
}

// ─── Back-compatible public API (built-in A only) ───────────

/** Inject teamai built-in hooks into a tool's settings/hooks file. */
export async function injectHooks(settingsPath: string, tool?: string, codexTrust?: CodexTrustPolicy): Promise<void> {
  await reconcileHooks(settingsPath, tool ?? 'claude', [], { codexTrust });
}

/** Remove all teamai hooks from a tool's settings/hooks file. */
export async function removeHooks(settingsPath: string, tool?: string): Promise<void> {
  await reconcileHooks(settingsPath, tool ?? 'claude', [], { removeAll: true });
}

/**
 * Where the form of a hook file's built-ins is read from. `version`: the installed tool's version
 * (`builtinHookForm`), which may start the tool. `installed`: the file's own teamai built-ins, which starts nothing,
 * and the version only when the file holds none. A full pull asks the version and an inline pull keeps the file's
 * form, so a tool upgrade or downgrade across a floor changes the file at the next full pull.
 */
export type BuiltinHookFormSource = 'installed' | 'version';

/**
 * The form of `tool`'s built-ins in the hook file at `settingsPath`, read `from` the version or the file. A file
 * whose built-ins show one form is read as that form, whole: an entry of another form in it is then not current.
 */
export async function builtinHookFormOf({ tool, settingsPath, from, toolRoots }: {
  tool: string; settingsPath: string; from: BuiltinHookFormSource; toolRoots?: LocalConfig['toolRoots'];
}): Promise<BuiltinHookForm> {
  const destination = hookFileDestination(tool, settingsPath, toolRoots);

  if (from === 'installed' && destination === 'user') {
    const held = await heldBuiltins(tool, settingsPath);
    const all = BUILTIN_HOOK_FORMS.flatMap((form) => builtinHookDefs(tool, form));

    if (held && all.some(held)) {
      // A form shows in an entry that only a form with its flag set renders.
      const shows = (flag: keyof BuiltinHookForm): boolean => {
        const without = BUILTIN_HOOK_FORMS.filter((form) => !form[flag]).flatMap((form) => builtinHookDefs(tool, form));

        return BUILTIN_HOOK_FORMS.filter((form) => form[flag]).flatMap((form) => builtinHookDefs(tool, form))
          .some((def) => held(def) && !without.some((other) => sameBuiltinEntry(other, def)));
      };

      return { unwaited: shows('unwaited'), loginDeferred: shows('loginDeferred') };
    }
  }

  return builtinHookForm(tool, destination);
}

function sameBuiltinEntry(a: HookDef, b: HookDef): boolean {
  return a.event === b.event && a.matcher === b.matcher && a.command === b.command && a.async === b.async;
}

/**
 * Whether the hook file at `settingsPath` holds a built-in as `tool`'s writer renders it, or null when the file holds
 * no hooks teamai can read.
 */
async function heldBuiltins(tool: string, settingsPath: string): Promise<((def: HookDef) => boolean) | null> {
  const expanded = expandHome(settingsPath);
  const format = hookFormatOf(tool);
  const json = await readJson<JsonValue>(expanded);
  const events = hookEventsOf(json, format);

  if (!events || (format === 'copilot' && !(isJsonObject(json) && json.version === COPILOT_HOOK_SCHEMA_VERSION))) return null;

  // The file is the member's: an entry that is not an object holds no hook.
  const entriesOf = (event: string): HookFileEntry[] => (events.get(event) ?? []).flatMap((entry) => {
    const read = hookFileEntryOf(entry);

    return read ? [read] : [];
  });

  if (format === 'cursor') {
    return (def) => {
      const cursorEvent = CLAUDE_TO_CURSOR_EVENTS[def.event];

      if (!cursorEvent) return true;
      const want = toCursorEntry(def);

      return entriesOf(cursorEvent).some((e) => e.command === want.command && e.matcher === want.matcher);
    };
  }

  if (format === 'copilot') {
    return (def) => {
      const event = CLAUDE_TO_COPILOT_EVENTS[def.event];

      if (!event) return true;
      const want = toCopilotEntry(def);

      return entriesOf(event).some((entry) =>
        entry.type === want.type
        && (entry.bash && unmarkCopilotGlobal(entry.bash)) === want.bash
        && (entry.powershell && unmarkCopilotGlobal(entry.powershell)) === want.powershell
        && (entry.command && unmarkCopilotGlobal(entry.command)) === want.command
        && entry.matcher === want.matcher,
      );
    };
  }

  if (format === 'codex') {
    return (def) => {
      const want = toCodexEntry(def);

      return entriesOf(def.event).some((e) => e.matcher === want.matcher && e.hooks?.[0]?.command === want.hooks[0].command
        && (e.hooks[0].async === true) === (want.hooks[0].async === true));
    };
  }

  if (format === 'zcode') {
    const launcherPath = zcodeLauncherPath(expanded);

    // On Windows the entries are dead without the launcher — a deleted, stale,
    // or AV-quarantined script must not be reported as installed.
    if (process.platform === 'win32' && !(await readFileSafe(launcherPath))) return null;

    return (def) => {
      const want = toZcodeEntry(def, launcherPath);
      const wantCmd = zcodeEntryCommand(want);

      return entriesOf(def.event).some((e) => e.matcher === want.matcher && zcodeEntryCommand(e) === wantCmd);
    };
  }

  return (def) => {
    const want = toClaudeEntry(def);

    return entriesOf(def.event).some((e) => e.matcher === want.matcher && e.hooks?.[0]?.command === want.hooks[0].command
      && (e.hooks[0].async === true) === (want.hooks[0].async === true));
  };
}

/**
 * Report whether the current built-in (A) hook set is present in a tool settings
 * file. Computed against the unified HookDef model: every built-in entry for the
 * tool must already exist on disk, in the form read `from` the version or the file.
 *
 * `builtinOverride` is the team's §4.8 override. Reconciliation applies it when
 * writing, so the status check must apply it too — otherwise a hook the team
 * disabled is still expected on disk and every tool reads as `missing`.
 */
export async function getHookStatus(
  settingsPath: string,
  { tool = 'claude', from, builtinOverride, toolRoots }: { tool?: string; from: BuiltinHookFormSource; builtinOverride?: BuiltinHookOverride; toolRoots?: LocalConfig['toolRoots'] },
): Promise<HookStatus> {
  const held = await heldBuiltins(tool, settingsPath);

  if (!held) return 'missing';
  const defs = applyBuiltinOverride(builtinHookDefs(tool, await builtinHookFormOf({ tool, settingsPath, from, toolRoots })), builtinOverride);

  return defs.every(held) ? 'installed' : 'missing';
}

/**
 * Report whether a tool settings/hooks file currently holds ANY teamai-managed
 * hook entry (built-in A or team B). Unlike getHookStatus (which checks the full
 * built-in set is present), this returns true if even one teamai entry remains.
 * Used by `uninstall --agent` to decide whether a tool still has teamai hooks.
 * Manifest records must still exist in the file to count — stale manifest entries
 * (user hand-stripped the hook) are ignored.
 */
export async function hasTeamaiHooks(
  settingsPath: string,
  tool: string,
  manifestPath?: string,
): Promise<boolean> {
  const manifest = manifestPath ? await readManifest(manifestPath) : null;
  const bridgeFile = path.resolve(expandHome(settingsPath)) === path.resolve(bridgedTeamHookFile(tool));
  const manifestKey = bridgeFile && tool === 'cursor' ? `${tool}:bridge` : tool;
  // Manifest records are only a signal when the recorded command still exists in
  // the settings file. A stale manifest entry (user hand-stripped the hook) must
  // NOT count as "still using teamai" — intersect manifest with actual content.
  const priorTeamCommands = new Set((manifest?.[manifestKey] ?? []).map((r) => r.command));

  const format = bridgeFile ? 'claude' : hookFormatOf(tool);
  const settings = await readJsonObject(expandHome(settingsPath), hookSyntaxOf(tool));
  const events = hookEventsOf(settings.kind === 'ok' && isJsonValue(settings.value) ? settings.value : null, format);

  if (!events) return false;

  // The file is the member's: an entry that is not an object holds no hook.
  const entries = [...events.values()].flat().flatMap((entry) => {
    const read = hookFileEntryOf(entry);

    return read ? [read] : [];
  });

  const isTeamaiCommand = (command: string) => TEAMAI_COMMAND_MARKERS.some((m) => command.includes(m)) || priorTeamCommands.has(command);

  switch (format) {
    case 'cursor':
      return entries.some((e) => e.command !== undefined && (isTeamaiHookCommand(e.command) || priorTeamCommands.has(e.command)));
    case 'copilot':
      return entries.some((entry) => copilotEntryCommands(entry).some(isTeamaiCommand));
    case 'codex':
      return entries.some((e) => isTeamaiCommand(e.hooks?.[0]?.command ?? ''));
    case 'zcode':
      return entries.some((e) => isTeamaiCommand(zcodeEntryCommand(e)));
    case 'claude':
      return entries.some((e) => isBuiltinClaudeEntry(e) || isTeamClaudeEntry(e) || priorTeamCommands.has(e.hooks?.[0]?.command ?? ''));
    default: {
      const unhandled: never = format;

      return unhandled;
    }
  }
}

/**
 * Reconcile the single teamai OpenCode plugin.
 *
 * OpenCode auto-loads plugins from BOTH `~/.config/opencode/plugin` and
 * `<project>/.opencode/plugin`, so a project-scope copy living next to a
 * user-scope one makes OpenCode load two identical plugins and dispatch every
 * event twice. teamai therefore keeps exactly one copy, in the user plugin dir —
 * matching the settings.json hooks of every other tool, which also live in HOME
 * and gate on the `cwd` fed to `hook-dispatch`. Any project-scope copy left by
 * an earlier layout is deleted on the way through, and so is the copy earlier
 * releases left in the default home once the home moved: OpenCode 1.x loads that
 * directory's plugins beside `OPENCODE_CONFIG_DIR`'s, deduping by file URL only.
 */
async function reconcileOpencodePlugin(baseDir: string, removeAll = false, installedBaseDir?: string): Promise<void> {
  const home = getUserHome();
  const { injectOpencodeHooks, removeOpencodeHooks, removeOpencodePlugin } = await import('./opencode-hooks.js');

  if (path.resolve(baseDir) !== path.resolve(home)) {
    await removeOpencodeHooks(baseDir, 'project');
  }

  if (removeAll) {
    await removeOpencodeHooks(home, 'user');

    return;
  }

  if (!await isBridgedToolInstalled('opencode', baseDir, installedBaseDir)) return;
  await injectOpencodeHooks(home, 'user');
  const earlier = await earlierHookAdapterDir('opencode-plugin');

  if (earlier) await removeOpencodePlugin(earlier);
}

/** Whether `tool`'s hook adapter is installed here: the gate its reconcile applies, and the bridged file follows. */
async function isBridgedToolInstalled(
  tool: string,
  baseDir: string,
  installedBaseDir: string | undefined,
  settingsPath?: string,
): Promise<boolean> {
  if (tool === 'cursor') {
    const roots = [toolHome('cursor'), path.join(baseDir, '.cursor')];

    if (installedBaseDir) {
      roots.push(path.join(installedBaseDir, '.cursor'));
    }

    if (settingsPath) {
      roots.push(path.dirname(expandHome(settingsPath)));
    }

    return (await Promise.all(roots.map(pathExists))).some(Boolean);
  }

  const channel = channelsOf(tool).hooks.user;

  if (channel === 'none' || channel === 'unknown' || channel.channel !== 'adapter') return false;

  switch (channel.adapter) {
    case 'opencode-plugin':
      return await pathExists(toolHome('opencode')) || (!!installedBaseDir && await pathExists(path.join(installedBaseDir, '.opencode')));
    case 'omp-extension': return await pathExists(path.join(getUserHome(), '.omp')) || await pathExists(toolHome('omp'));
    case 'pi-extension': return isPiInstalled(baseDir, installedBaseDir);
    case 'kiro-hooks': return pathExists(path.join(getUserHome(), '.kiro'));
    case 'hermes-plugin': return pathExists(toolHome('hermes'));
    case 'openclaw-hook': return await openclawWorkspaceDir() !== null;
    case 'agy-hooks': return pathExists(toolHome('agy'));
    case 'dsh-hooks': return false;
    default: {
      const unhandled: never = channel.adapter;

      return unhandled;
    }
  }
}

/**
 * Remove teamai's hooks from the copy earlier releases wrote under `tool`'s
 * default home, once its hooks have moved to `current` (#1221). It goes before
 * the moved file's pass, judged by the records that pass then replaces: a team
 * hook with no marker (Muse) whose record was replaced while the copy stayed
 * would be left there with nothing to name it. A copy that is the same file
 * through a link is left alone. A copy that cannot be cleaned throws, so the
 * moved file's pass does not run either and the records stay for the retry.
 */
async function clearEarlierHomeHooks(target: {
  baseDir: string; settings: string; current: string; tool: string; manifestPath: string;
  teamHookProjectRoot?: string; teamHookHistory?: TeamHookHistory;
}): Promise<void> {
  // oxlint-disable-next-line teamai/configured-tool-paths -- the copy earlier releases wrote under the default home (#1221); the guard below runs only when baseDir is the user home and the file is not `current`
  const earlier = path.join(target.baseDir, target.settings);

  if (earlier === target.current || path.resolve(target.baseDir) !== path.resolve(getUserHome()) || !await pathExists(earlier)) return;

  if (await realpath(earlier).catch(() => earlier) === await realpath(target.current).catch(() => target.current)) return;

  const options: ReconcileHooksOptions = {
    manifestPath: target.manifestPath, removeAll: true, keepRecords: true, teamHookHistory: target.teamHookHistory,
  };

  if (target.teamHookProjectRoot) options.teamHookProjectRoot = target.teamHookProjectRoot;
  await reconcileHooks(earlier, target.tool, [], options);
}

/**
 * The team hooks `tool` would get on an event its bridge does not run, said
 * aloud. A reconcile leaves them out; a dry run, which stops before it, repeats
 * the report so its "Would apply" line promises no hook a tool will not run.
 */
function reportUnbridgedTeamHooks(tool: string, defs: HookDef[]): HookDef[] {
  const unbridged = teamDefsForTool(defs, tool).filter((d) => !BRIDGED_TEAM_HOOK_EVENTS.has(d.event));

  if (unbridged.length > 0) {
    log.warn(`${tool} runs team hooks on ${[...BRIDGED_TEAM_HOOK_EVENTS].join(', ')} only; skipping `
      + `${unbridged.map((d) => `${d.key} (${d.event})`).join(', ')} from hooks/hooks.yaml`);
  }

  return unbridged;
}

/**
 * Reconcile the team hooks `tool`'s bridge runs (bridged-team-hooks.ts) in
 * their own file, with the records and project gates of a settings file. A
 * team hook on an event no bridge runs is reported and left out.
 */
async function reconcileBridgedTeamHooks(
  tool: string,
  defs: HookDef[],
  opts: Pick<ReconcileHooksOptions, 'manifestPath' | 'removeAll' | 'teamHookProjectRoot' | 'teamHookChildRoots' | 'heldTeamHookIds' | 'teamHookHistory' | 'keepRecords' | 'teamOnly'>,
): Promise<void> {
  const unbridged = opts.removeAll ? [] : reportUnbridgedTeamHooks(tool, defs);

  const options: ReconcileHooksOptions = {
    ...opts,
    hookFormatOverride: 'claude',
  };

  // Cursor's native file and bridge share a tool id, so keep their records apart.
  // A bridge that existed before this split keeps its original manifest key.
  if (tool === 'cursor') {
    options.manifestKey = `${tool}:bridge`;
    options.teamOnly = true;
  }

  await reconcileHooks(bridgedTeamHookFile(tool), tool, defs.filter((d) => !unbridged.includes(d)), options);
}

/** One Cursor-native entry per event: all team hooks for that event run in teamai's bridge. */
async function cursorTeamDispatcherDefs(defs: HookDef[]): Promise<HookDef[]> {
  const timeouts = new Map<string, number>();

  for (const def of teamDefsForTool(defs, 'cursor')) {
    if (!BRIDGED_TEAM_HOOK_EVENTS.has(def.event)) continue;
    timeouts.set(def.event, Math.max(timeouts.get(def.event) ?? 0, def.timeout ?? 60));
  }

  // A held hook can stay in the bridge file after it leaves the current defs.
  const bridge = await readJsonObject(bridgedTeamHookFile('cursor'));

  if (bridge.kind === 'ok' && isJsonValue(bridge.value)) {
    for (const [event, entries] of hookEventsOf(bridge.value, 'claude') ?? []) {
      if (!BRIDGED_TEAM_HOOK_EVENTS.has(event)) continue;

      for (const entry of entries) {
        for (const hook of hookFileEntryOf(entry)?.hooks ?? []) {
          if (hook.command === undefined) continue;
          const timeout = hook.timeout !== undefined && hook.timeout > 0 ? hook.timeout : 60;

          timeouts.set(event, Math.max(timeouts.get(event) ?? 0, timeout));
        }
      }
    }
  }

  return [...timeouts].map(([event, timeout]) => ({
    source: 'team',
    key: `cursor-team-hooks-${event}`,
    event,
    command: process.platform === 'win32'
      ? getTeamHookDispatchCommandWindows(event, 'cursor')
      : getTeamHookDispatchCommand(event, 'cursor'),
    timeout,
    description: `[teamai:hook:cursor-team-hooks-${event}] Run Cursor team hooks through teamai`,
  }));
}

/**
 * Reconcile the single teamai OMP extension.
 *
 * OMP auto-loads extensions from BOTH ~/.omp/agent/extensions (user) and
 * <cwd>/.omp/extensions (project), and dedups by absolute path — two copies
 * of the teamai file would dispatch every event twice. teamai therefore
 * writes exactly one copy, in the user agent dir, matching the OpenCode
 * plugin policy and the settings.json hooks of every other tool (which also
 * live in HOME and gate on the `cwd` fed to hook-dispatch). Install only when
 * ~/.omp or OMP's moved agent dir exists, so a machine without OMP never grows a config dir.
 */
async function reconcileOmpExtension(removeAll = false): Promise<void> {
  const { injectOmpHooks, removeOmpHooks } = await import('./omp-hooks.js');

  if (removeAll) {
    await removeOmpHooks();

    return;
  }

  if (await isBridgedToolInstalled('omp', getUserHome(), undefined)) await injectOmpHooks();
}

/** True when Pi looks installed at the user root, its moved agent directory, or the resolved project root. */
async function isPiInstalled(baseDir: string, installedBaseDir?: string): Promise<boolean> {
  return await pathExists(path.join(getUserHome(), '.pi')) || await pathExists(toolHome('pi'))
    || await pathExists(path.join(installedBaseDir ?? baseDir, '.pi'));
}

/**
 * Pi's extension dispatches the built-in hooks as it was generated, so the
 * team's `builtin:` overrides are skipped there, and a real reconcile says so.
 * Extracted from the reconcile loop so a dry run, which stops before the
 * per-tool stage, prints the same report without writing anything.
 *
 * Only warns when Pi is actually installed: Pi is in every team's default
 * toolPaths, so without this gate teammates who never use Pi see this warning
 * on every reconcile.
 */
async function reportPiSkippedBuiltinOverrides(
  baseDir: string,
  installedBaseDir: string | undefined,
  builtinOverride: BuiltinHookOverride | undefined,
): Promise<void> {
  if (!await isPiInstalled(baseDir, installedBaseDir)) return;

  const builtinOverrideCount = (builtinOverride?.disabled?.length ?? 0)
    + Object.keys(builtinOverride?.overrides ?? {}).length;

  if (builtinOverrideCount > 0) {
    log.warn(
      `Pi runs teamai's built-in hooks as generated; skipping ${builtinOverrideCount} built-in hook override(s) from hooks/hooks.yaml`,
    );
  }
}

/**
 * Reconcile the single TeamAI Pi extension in the user agent directory. Pi
 * also auto-loads a project extensions dir with absolute-path dedup, so
 * writing a second copy there would dispatch every event twice (the same
 * single-copy policy as the OMP adapter) — only the user-scope copy is ever
 * written. A TeamAI-marked project copy left by an earlier revision is
 * cleaned up when reconciling that project. Mirrors the OMP adapter on
 * removal too: any `removeAll` pass — a scoped `uninstall --agent pi` or the
 * explicit `hooks remove` command — deletes the single global copy outright.
 * Pi has no way to scope a shared file to one project, so a "preserve for
 * other projects" guarantee was never actually enforceable at dispatch time
 * anyway (the generated extension fires for every Pi session regardless of
 * which project asked to be excluded).
 */
async function reconcilePiExtension(
  baseDir: string,
  removeAll = false,
  installedBaseDir?: string,
): Promise<void> {
  const home = getUserHome();
  const { injectPiHooks, removePiHooks, removePiProjectHooks } = await import('./pi-hooks.js');
  const inferredProjectScope = path.resolve(baseDir) !== path.resolve(home);
  const projectRoot = installedBaseDir ?? (inferredProjectScope ? baseDir : undefined);

  if (projectRoot && path.resolve(projectRoot) !== path.resolve(home)) {
    await removePiProjectHooks(projectRoot);
  }

  if (removeAll) {
    await removePiHooks();

    return;
  }

  if (!await isPiInstalled(baseDir, installedBaseDir)) return;
  await injectPiHooks();
  // And the extension earlier releases left under the default home (#1221).
  const earlier = await earlierHookAdapterDir('pi-extension');

  if (earlier) await removePiHooks(earlier);
}

/**
 * Inject teamai built-in hooks into all AI tool settings.
 * Only writes to tools whose root directory already exists on disk,
 * preventing creation of config dirs for tools the user hasn't installed.
 */
export async function injectHooksToAllTools(toolPaths: Record<string, { settings?: string }>, baseDir?: string, filterAgents?: string[], toolRoots?: Record<string, string>, codexTrust?: CodexTrustPolicy): Promise<void> {
  const resolvedBaseDir = baseDir ?? getUserHome();

  const skipped = skipToolsWithoutShell(
    Object.keys(toolPaths).filter(t => !filterAgents || filterAgents.includes(t)),
  );

  for (const [tool, paths] of Object.entries(toolPaths)) {
    if (filterAgents && !filterAgents.includes(tool)) continue;

    if (skipped.has(tool)) continue;

    if (tool === 'kiro') {
      try {
        const { injectKiroHooks } = await import('./kiro-hooks.js');
        await injectKiroHooks(resolvedBaseDir);
      } catch (e) {
        log.warn(`Failed to inject Kiro hooks: ${e instanceof Error ? e.message : String(e)}`);
      }
    } else if (tool === 'agy') {
      try {
        const { reconcileAgyHooks } = await import('./agy-hooks.js');

        if (await pathExists(toolHome('agy'))) await reconcileAgyHooks();
      } catch (e) {
        log.warn(`Failed to inject Antigravity hooks: ${e instanceof Error ? e.message : String(e)}`);
      }
    } else if (tool === 'pi') {
      try {
        await reconcilePiExtension(resolvedBaseDir);
      } catch (e) {
        log.warn(`Failed to inject Pi hook: ${e instanceof Error ? e.message : String(e)}`);
      }
    } else if (paths.settings && hookSettingsFormatOf(tool) !== null) {
      const toolRoot = hookSettingsFile(tool, resolvedBaseDir, toolGateRoot(tool, paths.settings, toolRoots));

      if (!await pathExists(toolRoot)) continue;
      const settingsPath = hookSettingsFile(tool, resolvedBaseDir, paths.settings);

      try {
        await injectHooks(settingsPath, tool, codexTrust);
      } catch (e) {
        log.warn(`Failed to inject hook into ${tool}: ${e instanceof Error ? e.message : String(e)}`);
      }
    } else if (tool === 'openclaw') {
      // Only OpenClaw itself, as in reconcileHooksToAllTools: a claw variant here would overwrite OpenClaw's handler with its own --tool.
      try {
        const { injectOpenClawHooks } = await import('./openclaw-hooks.js');
        await injectOpenClawHooks(tool);
      } catch (e) {
        log.warn(`Failed to inject OpenClaw hook into ${tool}: ${e instanceof Error ? e.message : String(e)}`);
      }
    } else if (tool === 'hermes') {
      try {
        const { injectHermesHooks } = await import('./hermes-hooks.js');
        await injectHermesHooks();
      } catch (e) {
        log.warn(`Failed to inject Hermes hook: ${e instanceof Error ? e.message : String(e)}`);
      }
    } else if (tool === 'opencode') {
      try {
        await reconcileOpencodePlugin(resolvedBaseDir);
      } catch (e) {
        log.warn(`Failed to inject OpenCode hook into ${tool}: ${e instanceof Error ? e.message : String(e)}`);
      }
    } else if (tool === 'omp') {
      try {
        await reconcileOmpExtension();
      } catch (e) {
        log.warn(`Failed to inject OMP hook into ${tool}: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
  }
}

/**
 * True when a `builtinsOnly` pass has nothing to install in this tool file, so
 * it is left byte-for-byte as it is. False for a normal reconcile.
 */
async function builtinsInstalled(
  builtinsOnly: BuiltinsOnly | undefined,
  settingsPath: string,
  tool: string,
  manifestPath: string,
  builtinOverride: BuiltinHookOverride | undefined,
  from: BuiltinHookFormSource,
  toolRoots: LocalConfig['toolRoots'],
): Promise<boolean> {
  switch (builtinsOnly) {
    case undefined:
      return false;
    case 'with-overrides':
      return await getHookStatus(settingsPath, { tool, from, builtinOverride, toolRoots }) === 'installed';
    case 'defaults-where-none':
      return hasTeamaiHooks(settingsPath, tool, manifestPath);
    default: {
      const unhandled: never = builtinsOnly;

      return unhandled;
    }
  }
}

/**
 * Reconcile built-in (A) + team (B) hooks across every tool that has a settings
 * path, using a shared managed-hooks manifest. This is the authoritative
 * injection path used by `teamai pull` / `init` / `hooks inject`.
 *
 * `settingsOnly` restricts the pass to tools reconciled through their settings
 * file, skipping Hermes, OpenCode, and OMP. Those three go through global
 * adapters that ignore `baseDir` — `removeHermesHooks()` takes none, and the
 * OpenCode / OMP adapters' removeAll branches always target HOME — so a caller
 * sweeping a secondary location (the legacy `<projectRoot>` copy) must opt out,
 * or it deletes the hooks the primary pass just installed.
 *
 * `builtinsOnly` (see BuiltinsOnly) installs the built-in hooks where they are
 * missing and leaves every installed team hook and the manifest as they are.
 */
export async function reconcileHooksToAllTools(
  toolPaths: Record<string, { settings?: string }>,
  baseDir: string,
  teamDefs: HookDef[],
  manifestPath: string,
  opts: {
    removeAll?: boolean; builtinOverride?: BuiltinHookOverride; builtinFormFrom?: BuiltinHookFormSource; filterAgents?: string[]; settingsOnly?: boolean; installedBaseDir?: string; teamHookProjectRoot?: string; teamHookChildRoots?: readonly string[]; heldTeamHookIds?: readonly string[]; scope?: Scope; builtinsOnly?: BuiltinsOnly; mainCheckout?: MainCheckoutHooks | null; teamHookHistory?: TeamHookHistory; codebuddyDualRunner?: boolean;
    /**
     * The active config's `toolRoots`, so the gate probes a member's recorded
     * root rather than the path's two-segment shape (see `toolGateRoot`).
     */
    toolRoots?: Record<string, string>;
    /** Self mode: team hooks of a tool with a `selfLocalSettingsOf` go to `settings.local.json` while `relocate` (#915). */
    selfLocalTeamHooks?: { relocate: boolean };
    /** Project scope: Codex team hooks may run from the dispatcher instead of the project's file (#915). */
    codexTeamHooks?: CodexTeamHookPlacement;
    /** Collects the tools whose hook files a write failure left as they were. */
    unwritten?: string[];
    codexTrust?: CodexTrustPolicy;
    /** The tools whose records stay: another copy of their hooks could not be cleaned, and a retry needs them (#1221). */
    keepRecordsFor?: ReadonlySet<string>;
  } = {},
): Promise<Set<string>> {
  // Without the manifest, reconcileHooks manages the built-in entries only.
  const teamManifestPath = opts.builtinsOnly ? undefined : manifestPath;
  const defs = opts.builtinsOnly ? [] : teamDefs;

  const skipInstalled = async (settingsPath: string, tool: string): Promise<boolean> =>
    builtinsInstalled(opts.builtinsOnly, settingsPath, tool, manifestPath, opts.builtinOverride, opts.builtinFormFrom ?? 'version', opts.toolRoots);

  // Removal is JSON editing and needs no shell, so the gate only applies to
  // injection passes — otherwise tools without a shell could never clean up
  // their injected entries.
  const skipped = opts.removeAll
    ? new Set<string>()
    : skipToolsWithoutShell(
        Object.keys(toolPaths).filter(t => !opts.filterAgents || opts.filterAgents.includes(t)),
      );

  // One settings file is one install. Two targets can resolve to the same file —
  // Qoder CN's project scope IS Qoder's `<root>/.qoder/settings.json` — and this
  // pass is per tool, so a second pass over the file re-renders every built-in
  // entry with the *other* tool's dispatch identity (`teamai hook-dispatch …
  // --tool <tool>`) and drops the team hooks scoped to the first one. Reconcile
  // each file once, for the first target that reaches it.
  //
  // The owner is the first *enabled* target, not the first in the shipped table:
  // `filterAgents` is applied above, so a tool the user excluded is skipped before
  // it can claim a file, and an install that enabled Qoder CN without Qoder gets
  // `--tool qoder-cn` built-ins plus its `tools: [qoder-cn]` team hooks in the
  // shared project file instead of Qoder's identity (and Qoder's team hooks).
  //
  // With both editions enabled (the default: no whitelist) `qoder` comes first in
  // the table and keeps ownership, so a `tools: [qoder-cn]` team hook has no file
  // to land in and is dropped silently by the per-tool filter in reconcileHooks.
  // One physical file can carry only one dispatch identity; this is the documented
  // limit of sharing a project scope, not a bug this pass can fix.
  const claimedSettingsFiles = new Set<string>();
  const reconciledMainTools = new Set<string>();

  // A bridged tool keeps its user hooks in HOME, so a project install gates its team hooks there, as for ZCode.
  // Before the adapter: Kiro's and Hermes's hook entries are written from this file.
  const reconcileBridged = async (tool: string, settingsPath?: string): Promise<void> => {
    if (!opts.removeAll && !await isBridgedToolInstalled(tool, baseDir, opts.installedBaseDir, settingsPath)) return;
    const homeHooks = opts.scope === 'project';

    const options: ReconcileHooksOptions = {
      manifestPath: teamManifestPath,
      removeAll: opts.removeAll,
      teamHookProjectRoot: homeHooks ? opts.installedBaseDir ?? baseDir : opts.teamHookProjectRoot,
      heldTeamHookIds: opts.heldTeamHookIds,
      teamHookHistory: opts.teamHookHistory,
      keepRecords: opts.keepRecordsFor?.has(tool),
    };

    if (homeHooks && opts.removeAll) options.teamOnly = true;

    if (opts.teamHookChildRoots) options.teamHookChildRoots = opts.teamHookChildRoots;
    await reconcileBridgedTeamHooks(tool, defs, options);
  };

  for (const [tool, paths] of Object.entries(toolPaths)) {
    if (opts.filterAgents && !opts.filterAgents.includes(tool)) continue;

    if (skipped.has(tool)) continue;

    if (tool === 'kiro') {
      if (opts.settingsOnly) continue;

      try {
        const { injectKiroHooks, removeKiroHooks } = await import('./kiro-hooks.js');
        await reconcileBridged(tool);

        if (opts.removeAll) await removeKiroHooks();
        else await injectKiroHooks(opts.installedBaseDir ?? baseDir);
      } catch (e) {
        log.warn(`Failed to reconcile Kiro hooks: ${e instanceof Error ? e.message : String(e)}`);
        opts.unwritten?.push(tool);
      }

      continue;
    }

    // Hermes uses config.yaml (YAML) + a script dir + allowlist instead of a
    // JSON settings file, so it bypasses the settings-based reconcile path.
    // Install when the .hermes home exists; removeAll clears the teamai hook.
    if (tool === 'hermes') {
      if (opts.settingsOnly) continue;

      try {
        const hermesRoot = toolHome('hermes');
        await reconcileBridged(tool);

        if (opts.removeAll) {
          const { removeHermesHooks } = await import('./hermes-hooks.js');
          await removeHermesHooks();
        } else if (await pathExists(hermesRoot)) {
          const { injectHermesHooks } = await import('./hermes-hooks.js');
          await injectHermesHooks();
        }
      } catch (e) {
        log.warn(`Failed to reconcile Hermes hooks: ${e instanceof Error ? e.message : String(e)}`);
        opts.unwritten?.push(tool);
      }

      continue;
    }

    // OpenClaw has no settings hook list either: its hook is a HOOK.md +
    // handler.ts pair under the resolved workspace dir. Route it to that
    // adapter, which no-ops when the workspace cannot be resolved, so an
    // uninstalled OpenClaw never grows a config dir. Only `openclaw` itself:
    // `openclawWorkspaceDir` resolves the OpenClaw workspace, so routing
    // the other claw variants here would make them overwrite that one handler
    // with each other's --tool value.
    if (tool === 'openclaw') {
      if (opts.settingsOnly) continue;

      try {
        await reconcileBridged(tool);

        if (opts.removeAll) {
          const { removeOpenClawA2aControl, removeOpenClawHooks, removeOpenClawHookEntry, removeOpenClawTeamHooks } = await import('./openclaw-hooks.js');
          const wsDir = await openclawWorkspaceDir();

          if (wsDir) await removeOpenClawHooks(path.join(wsDir, 'hooks'));
          await removeOpenClawHookEntry();
          await removeOpenClawTeamHooks();
          await removeOpenClawA2aControl();
        } else {
          const { injectOpenClawHooks } = await import('./openclaw-hooks.js');
          await injectOpenClawHooks(tool);
        }
      } catch (e) {
        log.warn(`Failed to reconcile OpenClaw hooks for ${tool}: ${e instanceof Error ? e.message : String(e)}`);
        opts.unwritten?.push(tool);
      }

      continue;
    }

    // OpenCode has no settings.json hook list; it auto-loads JS/TS plugins from
    // its config dirs. Route it to the plugin-file adapter instead of the
    // settings-based path.
    if (tool === 'opencode') {
      if (opts.settingsOnly) continue;

      try {
        await reconcileBridged(tool);
        await reconcileOpencodePlugin(baseDir, opts.removeAll, opts.installedBaseDir);
      } catch (e) {
        log.warn(`Failed to reconcile OpenCode hooks: ${e instanceof Error ? e.message : String(e)}`);
        opts.unwritten?.push(tool);
      }

      continue;
    }

    // OMP likewise has no settings hook list: it auto-loads TS extensions from
    // the agent dir. Route it to the extension adapter.
    if (tool === 'omp') {
      if (opts.settingsOnly) continue;

      try {
        await reconcileBridged(tool);
        await reconcileOmpExtension(opts.removeAll);
      } catch (e) {
        log.warn(`Failed to reconcile OMP hooks: ${e instanceof Error ? e.message : String(e)}`);
        opts.unwritten?.push(tool);
      }

      continue;
    }

    // Antigravity CLI keeps every hook in one user-wide hooks.json: one entry per event runs the
    // dispatcher, which runs the team's hooks through teamai's bridge.
    if (tool === 'agy') {
      if (opts.settingsOnly) continue;

      try {
        // A team's own `toolPaths.agy`, from before agy was built in, took Claude-format hooks in its `settings`
        // file, most often hooks.json, where agy runs a "hooks" key as one more named hook. Clear teamai's from it,
        // and from hooks.json after the team drops that key. The records stay: they are the bridge's now.
        const { agyHookFile, reconcileAgyHooks } = await import('./agy-hooks.js');
        const legacy = new Set([agyHookFile(), ...paths.settings ? [hookSettingsFile(tool, baseDir, paths.settings)] : []].map((file) => path.resolve(file)));

        for (const file of legacy) {
          if (await pathExists(file)) await reconcileHooks(file, tool, [], { removeAll: true, manifestPath, keepRecords: true });
        }

        await reconcileBridged(tool);

        if (opts.removeAll || await pathExists(toolHome('agy'))) await reconcileAgyHooks({ removeAll: opts.removeAll });
      } catch (e) {
        log.warn(`Failed to reconcile Antigravity hooks: ${e instanceof Error ? e.message : String(e)}`);
        opts.unwritten?.push(tool);
      }

      continue;
    }

    if (tool === 'pi') {
      if (opts.settingsOnly) continue;

      try {
        if (!opts.removeAll) {
          await reportPiSkippedBuiltinOverrides(baseDir, opts.installedBaseDir, opts.builtinOverride);
        }

        await reconcileBridged(tool);
        await reconcilePiExtension(baseDir, opts.removeAll, opts.installedBaseDir);
      } catch (e) {
        log.warn(`Failed to reconcile Pi hooks: ${e instanceof Error ? e.message : String(e)}`);
        opts.unwritten?.push(tool);
      }

      continue;
    }

    // DeepSeek Harness has no settings-file hook surface. Its official
    // Claude-hook bridge is a Cordis plugin loaded through a user-supplied
    // profile patch, so keep the generated config and patch in ~/.teamai.
    if (tool === 'dsh') {
      if (opts.settingsOnly) continue;

      try {
        const { isDshInstalled, reconcileDshHooks, resolveDshHookConfigPath } = await import('./dsh-hooks.js');

        if (opts.removeAll || await isDshInstalled()) {
          if (await skipInstalled(resolveDshHookConfigPath(), 'dsh')) continue;
          await reconcileDshHooks(defs, {
            manifestPath: teamManifestPath,
            removeAll: opts.removeAll,
            builtinOverride: opts.builtinOverride,
            heldTeamHookIds: opts.heldTeamHookIds,
          });
        }
      } catch (e) {
        log.warn(`Failed to reconcile DeepSeek Harness hooks: ${e instanceof Error ? e.message : String(e)}`);
        opts.unwritten?.push(tool);
      }

      continue;
    }

    // A tool that reads no hook settings file gets none, whatever toolPaths names (#1221);
    // removal still clears what an earlier release wrote there.
    if (!paths.settings || (!opts.removeAll && hookSettingsFormatOf(tool) === null)) continue;
    // Only reconcile hooks for tools the user actually has installed. Without
    // this gate, `hooks inject`/`remove` would create root directories for
    // every configured tool (e.g. ~/.tclaude, ~/.tcodex) via reconcileHooks's
    // ensureDir — making uninstalled tools look installed and pulling skills
    // into them on later `pull`s.
    const gateRoot = toolGateRoot(tool, paths.settings, opts.toolRoots);
    const toolRoot = opts.settingsOnly ? path.join(baseDir, gateRoot) : hookSettingsFile(tool, baseDir, gateRoot);

    const installedRoot = opts.installedBaseDir
      ? path.join(opts.installedBaseDir, gateRoot)
      : toolRoot;

    const mainFile = mainCheckoutHookFile(opts.mainCheckout, tool);
    const localFile = opts.selfLocalTeamHooks ? selfLocalHookFile(baseDir, tool, paths.settings) : null;

    const installed = await pathExists(toolRoot) || await pathExists(installedRoot)
      || (!opts.removeAll && mainFile !== null && await pathExists(mainFile));

    // Existing main-checkout hooks can be removed after HOME was deleted or
    // relocated. Do not recreate the missing HOME root just to remove them.
    if (!installed && !(opts.removeAll && mainFile)) continue;
    // A legacy-project sweep deliberately edits the old project file.
    // oxlint-disable-next-line teamai/configured-tool-paths -- settingsOnly comes only from the legacy sweep, whose baseDir is resolveLegacyProjectHookScope's projectRoot, never the user home
    const settingsPath = opts.settingsOnly ? path.join(baseDir, paths.settings) : hookSettingsFile(tool, baseDir, paths.settings);
    // A project install of a tool that keeps its user hooks (ZCode) shares the HOME file: it owns only its gated team hooks.
    const homeHooks = channelsOf(tool).hooks.self === 'user' && opts.scope === 'project';
    const settingsFileKey = path.resolve(settingsPath);

    if (claimedSettingsFiles.has(settingsFileKey)) continue;
    claimedSettingsFiles.add(settingsFileKey);

    try {
      if (installed && await skipInstalled(settingsPath, tool)) continue;

      // The file the project's Codex team hooks would go to: the main checkout's, or self mode's own.
      const codexFile = tool === CODEX_TOOL_ID && opts.codexTeamHooks && !opts.builtinsOnly
        ? mainFile ?? (opts.codexTeamHooks.self ? settingsPath : null) : null;

      const placed = codexFile === null ? null : await placeCodexTeamHooks(opts.codexTeamHooks!, codexFile, defs, [
        ...(await readManifest(opts.mainCheckout && mainFile ? opts.mainCheckout.manifestPath : manifestPath))[tool] ?? [],
        ...(opts.mainCheckout && mainFile ? (await readManifest(legacyManagedHooksPath(opts.mainCheckout.root)))[tool] ?? [] : []),
      ], { removeAll: opts.removeAll, teamHookHistory: opts.teamHookHistory, heldTeamHookIds: opts.heldTeamHookIds, codexTrust: opts.codexTrust });

      // Dispatched: teamai's entries leave the file, through its manifest, a held one the dispatcher took over included.
      let fileDefs = placed?.dispatched ? [] : [...defs, ...placed?.heldIntoFile ?? []];

      if (tool === 'cursor' && !opts.builtinsOnly && !opts.settingsOnly) {
        await reconcileBridged(tool, settingsPath);
        fileDefs = await cursorTeamDispatcherDefs(defs);
      }

      const heldTeamHookIds = placed?.heldOutOfFile.length
        ? opts.heldTeamHookIds?.filter((id) => !placed.heldOutOfFile.includes(id)) : opts.heldTeamHookIds;

      if (installed) {
        if (mainFile && opts.mainCheckout && opts.teamHookProjectRoot && !opts.removeAll) {
          // HOME keeps this tool's built-ins only: the project's team hooks live
          // in the main checkout, and the gated copies of them are removed.
          for (const root of await staleCheckoutGateRoots(teamManifestPath, tool, opts.teamHookProjectRoot, opts.mainCheckout)) {
            await reconcileHooks(settingsPath, tool, [], {
              manifestPath: teamManifestPath,
              builtinOverride: opts.builtinOverride,
              builtinFormFrom: opts.builtinFormFrom,
              toolRoots: opts.toolRoots,
              teamHookProjectRoot: root,
              teamHookHistory: opts.teamHookHistory,
              codexTrust: opts.codexTrust,
            });
          }
        } else if (localFile && !opts.builtinsOnly) {
          await reconcileSelfLocalTeamHooks(settingsPath, localFile, tool, defs, manifestPath, {
            relocate: opts.selfLocalTeamHooks?.relocate ?? false,
            removeAll: opts.removeAll,
            builtinOverride: opts.builtinOverride,
            teamHookHistory: opts.teamHookHistory,
            heldTeamHookIds,
            codexTrust: opts.codexTrust,
          });
        } else {
          if (!opts.removeAll && !opts.builtinsOnly && !opts.settingsOnly && teamManifestPath) {
            await clearEarlierHomeHooks({ baseDir, settings: paths.settings, current: settingsPath, tool, manifestPath: teamManifestPath,
              teamHookProjectRoot: opts.teamHookProjectRoot, teamHookHistory: opts.teamHookHistory });
          }

          const options: ReconcileHooksOptions = {
            manifestPath: teamManifestPath,
            removeAll: opts.removeAll,
            builtinOverride: opts.builtinOverride,
            builtinFormFrom: opts.builtinFormFrom,
            toolRoots: opts.toolRoots,
            teamHookProjectRoot: homeHooks ? opts.installedBaseDir ?? baseDir : opts.teamHookProjectRoot,
            heldTeamHookIds,
            teamHookHistory: opts.teamHookHistory,
            codexTrust: opts.codexTrust,
            keepRecords: opts.keepRecordsFor?.has(tool),
            codebuddyDualRunner: opts.codebuddyDualRunner,
          };

          if (homeHooks && opts.removeAll) options.teamOnly = true;

          if (opts.teamHookChildRoots) options.teamHookChildRoots = opts.teamHookChildRoots;
          await reconcileHooks(settingsPath, tool, fileDefs, options);
        }

        reconciledMainTools.add(tool);
      }

      // With the team hooks unresolved, the ones installed there are kept.
      if (mainFile && opts.mainCheckout && !opts.builtinsOnly) {
        await reconcileMainCheckoutTeamHooks(mainFile, tool, fileDefs, {
          manifestPath: opts.mainCheckout.manifestPath,
          legacyManifestPath: legacyManagedHooksPath(opts.mainCheckout.root),
          checkoutManifestPath: opts.mainCheckout.checkoutManifestPath,
          sharedWithOtherInstall: opts.mainCheckout.sharedWithOtherInstall,
          current: opts.mainCheckout.worktreeScoped ? undefined : opts.mainCheckout.current,
          root: opts.mainCheckout.worktreeScoped ? undefined : opts.mainCheckout.root,
          removeAll: opts.removeAll,
          teamHookHistory: opts.teamHookHistory,
          heldTeamHookIds,
          codexTrust: opts.codexTrust,
        });
        reconciledMainTools.add(tool);
      }
    } catch (e) {
      log.warn(`Failed to reconcile hooks for ${tool}: ${e instanceof Error ? e.message : String(e)}`);
      opts.unwritten?.push(tool);
    }
  }

  return reconciledMainTools;
}

/**
 * Reconcile the team hooks of one tool's main-checkout file
 * (MAIN_CHECKOUT_TEAM_HOOK_TOOLS). Nothing is created for a tool without team
 * hooks: a business repo that never had any gets no `.claude/settings.local.json`
 * or `.codex/` from teamai.
 */
async function reconcileMainCheckoutTeamHooks(
  file: string,
  tool: string,
  teamDefs: HookDef[],
  opts: {
    manifestPath: string;
    legacyManifestPath?: string;
    checkoutManifestPath?: string;
    sharedWithOtherInstall?: boolean;
    current?: string;
    root?: string;
    removeAll?: boolean;
    teamHookHistory?: TeamHookHistory;
    heldTeamHookIds?: readonly string[];
    codexTrust?: CodexTrustPolicy;
  },
): Promise<void> {
  const { checkoutManifestPath, sharedWithOtherInstall, current, root, ...reconcileOpts } = opts;
  const wanted = opts.removeAll ? [] : teamDefsForTool(teamDefs, tool);

  if (wanted.length === 0 && !await pathExists(file) && !opts.removeAll) return;

  const manifest = await readJson<SharedHooksManifest>(expandHome(opts.manifestPath)) ?? {};
  const canonicalCurrent = current ? canonicalProjectRoot(current) : null;
  const canonicalRoot = root ? canonicalProjectRoot(root) : null;

  if (opts.removeAll) {
    let othersUsingHook = false;

    if (canonicalCurrent && canonicalRoot) {
      let checkouts = getToolCheckouts(manifest, tool);
      const tracked = Array.isArray(manifest.checkouts) || Object.hasOwn(manifest.checkouts ?? {}, tool);

      if (!tracked && manifest[tool]) {
        checkouts = await discoverInstalledCheckouts(canonicalRoot, tool);
      }

      const liveWorktrees = new Set((await listWorktrees(canonicalRoot)).map(canonicalProjectRoot));

      const remaining = checkouts
        .map(canonicalProjectRoot)
        .filter((c) => c !== canonicalCurrent && (c === canonicalRoot || liveWorktrees.has(c)));

      setToolCheckouts(manifest, tool, remaining);

      if (remaining.length > 0) {
        othersUsingHook = true;
      }
    } else if (sharedWithOtherInstall) {
      othersUsingHook = true;
    }

    if (othersUsingHook) {
      const otherHasOwnManifest = canonicalRoot
        ? await otherWorktreeHasOwnManifest(canonicalRoot, canonicalCurrent ?? canonicalRoot, tool)
        : false;

      await writeJson(expandHome(opts.manifestPath), manifest);
      const ownerManifestPath = checkoutManifestPath ?? (otherHasOwnManifest ? opts.manifestPath : undefined);

      if (ownerManifestPath) {
        await removeCheckoutTeamHooks(file, tool, ownerManifestPath, opts.manifestPath, canonicalRoot ?? undefined, opts.codexTrust);
      }

      return;
    }

    if (isJsonObject(manifest.checkouts)) {
      delete manifest.checkouts[tool];

      if (Object.keys(manifest.checkouts).length === 0) {
        delete manifest.checkouts;
      }

      await writeJson(expandHome(opts.manifestPath), manifest);
    }
  }

  // Injection consolidates every checkout's old ownership before deduplicating.
  // Leaving one old record behind would let a later removal take the shared copy.
  // Direct removal still consumes only this checkout's records.
  const checkoutPaths = new Set(checkoutManifestPath ? [checkoutManifestPath] : []);

  if (!opts.removeAll && canonicalRoot) {
    for (const worktree of await listWorktrees(canonicalRoot)) {
      if (canonicalProjectRoot(worktree) === canonicalRoot) continue;
      checkoutPaths.add(path.join(getTeamaiHome('project', worktree), 'managed-main-checkout-hooks.json'));
    }
  }

  checkoutPaths.delete(opts.manifestPath);
  const adopted: Array<{ path: string; manifest: ManagedHooksManifest }> = [];

  for (const checkoutPath of checkoutPaths) {
    const checkout = await readManifest(checkoutPath);

    if (!checkout[tool]?.length) continue;
    // SAFETY: a tool id is never `checkouts`, the one key of the shared manifest that holds no tool's records.
    manifest[tool] = [...((manifest[tool] as ManagedHookRecord[]) ?? []), ...checkout[tool]];
    adopted.push({ path: checkoutPath, manifest: checkout });
  }

  if (adopted.length > 0) await writeJson(expandHome(opts.manifestPath), manifest);
  await reconcileHooks(file, tool, teamDefs, { ...reconcileOpts, teamOnly: true });

  for (const checkout of adopted) {
    delete checkout.manifest[tool];
    await writeJson(expandHome(checkout.path), checkout.manifest);
  }

  if (!opts.removeAll && canonicalCurrent) {
    const updated = await readJson<SharedHooksManifest>(expandHome(opts.manifestPath)) ?? {};

    if (updated[tool]?.length) {
      const existing = getToolCheckouts(updated, tool);
      let checkouts: string[];

      if (existing.length === 0) {
        const discovered = canonicalRoot ? await discoverInstalledCheckouts(canonicalRoot, tool) : [];
        checkouts = Array.from(new Set([...discovered, canonicalCurrent]));
      } else {
        checkouts = Array.from(new Set([...existing.map(canonicalProjectRoot), canonicalCurrent]));
      }

      setToolCheckouts(updated, tool, checkouts);
    } else {
      if (isJsonObject(updated.checkouts)) {
        delete updated.checkouts[tool];

        if (Object.keys(updated.checkouts).length === 0) {
          delete updated.checkouts;
        }
      }
    }

    await writeJson(expandHome(opts.manifestPath), updated);
  }
}

/** Keep surviving legacy ownership positions aligned when a shared file shrinks. */
async function removeCheckoutTeamHooks(
  file: string, tool: string, manifestPath: string, sharedManifestPath: string, root?: string, codexTrust?: CodexTrustPolicy,
): Promise<void> {
  const before = tool === CODEX_TOOL_ID && root ? hookEventsOf(await readJson<JsonValue>(file), 'codex') : null;
  const owned = before ? (await readManifest(manifestPath))[tool] ?? [] : [];
  const surviving = new Map<string, number[]>();

  for (const [event, entries] of before ?? []) {
    surviving.set(event, entries.flatMap((entry, index) => {
      const read = hookFileEntryOf(entry);

      return (read && isExactBuiltinEntry(event, tool, read)) || owned.some((record) => ownsCodexEntry(record, event, index, entries))
        ? [] : [index];
    }));
  }

  await reconcileHooks(file, tool, [], { manifestPath, removeAll: true, teamOnly: true, codexTrust });

  if (!before || !root) return;
  const after = hookEventsOf(await readJson<JsonValue>(file), 'codex');

  const siblingPaths = new Set([sharedManifestPath, ...(await listWorktrees(root))
    .map((worktree) => path.join(getTeamaiHome('project', worktree), 'managed-main-checkout-hooks.json'))]);

  for (const siblingPath of siblingPaths) {
    if (siblingPath === manifestPath) continue;
    const sibling = await readManifest(siblingPath);
    let changed = false;

    for (const record of sibling[tool] ?? []) {
      const index = record.codexEntryIndex;

      if (index === undefined || !record.codexEntry
        || !isDeepStrictEqual(before.get(record.event)?.[index], record.codexEntry)) continue;
      const shifted = surviving.get(record.event)?.indexOf(index) ?? -1;

      if (shifted < 0 || shifted === index
        || !isDeepStrictEqual(after?.get(record.event)?.[shifted], record.codexEntry)) continue;
      record.codexEntryIndex = shifted;
      changed = true;
    }

    if (changed) await writeJson(expandHome(siblingPath), sibling);
  }
}

/** What a Codex trust pass for one tool in one scope works on: Codex, or an instance of it. */
interface CodexTrustTargets {
  tool: string;
  /** The Codex home teamai writes to (the member's `toolRoots.codex`, else `~/.codex`, or an instance's own). */
  codexHome: string;
  /** An instance's accepted command (`codexTrustAt`). */
  commands?: readonly string[];
  /** Why no build trusts this instance's hooks yet: its command is not accepted. */
  unaccepted?: string;
  /** The checkout whose hook layers are listed (HOME in user scope). */
  cwd: string;
  /** Exact generated Codex entries, including Codex's file/event/position key. */
  hooks: Array<{ file: string; command: string; commandWindows?: string; key: string }>;
  /** The main checkout, when Codex has to read its `.codex/` layer. */
  project?: string;
  /** The files whose bytes a trust pass depends on. */
  inputs: string[];
  /** The Codex project MCP servers teamai wrote for this checkout. */
  mcpRecords: unknown[];
}

/** Select recorded team entries, not every occurrence of a managed command. */
async function teamaiCodexHooks(file: string, manifestPath: string, tool: string): Promise<CodexTrustTargets['hooks']> {
  const events = hookEventsOf(await readJson<JsonValue>(file), 'codex');

  if (!events) return [];
  const records = (await readManifest(manifestPath))[tool] ?? [];
  const builtins = recognisedBuiltinHookDefs(tool);

  return [...events].flatMap(([event, groups]) => groups.flatMap((entry, index) => {
    // The file is the member's: an entry that is not an object, or a command that is not a string, is no hook of teamai's.
    const group = hookFileEntryOf(entry);

    if (!group) return [];
    const command = group.hooks?.[0]?.command;

    const builtin = group.hooks?.length === 1 && (isCodexTeamHookDispatcher(command ?? '') || builtins.some((def) =>
      def.event === event && def.command === command && toCodexEntry(def).matcher === group.matcher));

    if (command === undefined || !(builtin || records.some((r) => ownsCodexEntry(r, event, index, groups)))) return [];

    return [codexTrustHook(file, event, index, group)];
  }));
}

function codexHookKey(file: string, event: string, group: number, handler: number): string {
  const snake = event.replace(/([a-z])([A-Z])/g, '$1_$2').toLowerCase();

  return `${canonicalProjectRoot(file)}:${snake}:${group}:${handler}`;
}

/** One Codex hooks.json entry as a trust pass names it, with Codex's file/event/position key. */
function codexTrustHook(file: string, event: string, index: number, group: HookFileEntry): CodexTrustTargets['hooks'][number] {
  const commandWindows = group.hooks?.[0]?.commandWindows;

  const command = group.hooks?.[0]?.command ?? '';
  const key = codexHookKey(file, event, index, 0);

  return commandWindows === undefined ? { file, command, key } : { file, command, commandWindows, key };
}

/**
 * Trust in Codex the user-scope agent hook `applyAgentHook` wrote to
 * `settingsPath` (#1220). A pull's trust pass covers only the hooks a pull
 * records, so without this Codex skips every server-pushed hook.
 */
export async function trustCodexAgentHook(settingsPath: string, event: string, command: string): Promise<CodexTrust> {
  const file = expandHome(settingsPath);
  const groups = (hookEventsOf(await readJson<JsonValue>(file), 'codex')?.get(event) ?? []).map(hookFileEntryOf);
  const index = groups.findIndex((group) => group?.hooks?.[0]?.command === command);
  const group = groups[index];

  if (!group) return { kind: 'failed', reason: `${command} is not in ${file}` };

  return trustCodexHooks({
    codexHome: path.dirname(file),
    cwd: getUserHome(),
    hooks: [codexTrustHook(file, event, index, group)],
  });
}

/**
 * What a Codex trust pass covers in this scope, or null when teamai wrote
 * nothing for the public Codex here (not a configured or enabled tool, no hook
 * and no project MCP server written). The project is the main checkout: in self
 * mode always, and in a non-self project scope when its `.codex/` holds team
 * hooks or the checkout's Codex project MCP servers (#954), since Codex reads
 * neither from an untrusted project.
 */
async function codexTrustTargets(
  teamConfig: TeamaiConfig,
  localConfig: LocalConfig,
  selectedAgents: string[] | undefined,
  tool: string,
  codexTools: readonly string[],
): Promise<CodexTrustTargets | null> {
  const { baseDir, manifestPath, scope: hookScope } = resolveHookScope(localConfig);
  const paths = scopedToolPaths(teamConfig, { ...localConfig, scope: hookScope })[tool];

  if (!paths?.settings) return null;
  const agents = hookFilterAgents(teamConfig, localConfig, selectedAgents);

  if (agents && !agents.includes(tool)) return null;

  // The file the hook pass wrote: in user scope in the tool's home, which an instance's own variable may move elsewhere.
  const written = hookSettingsFile(tool, baseDir, paths.settings);
  const underBase = path.relative(baseDir, written);

  const primary = underBase.startsWith('..') || path.isAbsolute(underBase)
    ? path.join(canonicalProjectRoot(path.dirname(written)), path.basename(written))
    : path.join(canonicalProjectRoot(baseDir), underBase);

  const sources = [{ file: primary, manifestPath }];
  let anchor: string | undefined;
  let mainFile: string | null = null;

  if (localConfig.scope === 'project' && localConfig.projectRoot) {
    anchor = (await mainCheckoutOf(localConfig.projectRoot)).root;
    const mainCheckout = await resolveMainCheckoutHooks(localConfig, teamConfig.toolPaths);
    mainFile = mainCheckoutHookFile(mainCheckout, tool);

    if (mainCheckout && mainFile) {
      sources.push({ file: mainFile, manifestPath: mainCheckout.manifestPath });
    // oxlint-disable-next-line teamai/configured-tool-paths -- anchor is the main checkout of a project-scope config (the scope check above), never the user home
    } else if (isSelfMode(localConfig) && path.join(anchor, paths.settings) !== primary) {
      // A linked worktree of a repo in self mode: Codex reads the main checkout's file.
      // oxlint-disable-next-line teamai/configured-tool-paths -- anchor is the main checkout of a project-scope config (the scope check above), never the user home
      sources[0] = { file: path.join(anchor, paths.settings), manifestPath };
    }

    // Self mode: Codex's team-hook dispatchers live in HOME, beside the project's file.
    const home = tool === CODEX_TOOL_ID ? codexHomeHooksFile(teamConfig, localConfig) : null;

    if (isSelfMode(localConfig) && home && !sources.some((s) => s.file === home)) sources.push({ file: home, manifestPath });
  }

  // A project's hooks file an instance shares with Codex holds the hooks of one of them, and the Codex of each runs them all.
  const found = (await Promise.all(sources.flatMap((s) => codexTools.map((writer) => teamaiCodexHooks(s.file, s.manifestPath, writer))))).flat();
  const hooks = [...new Map(found.map((hook) => [hook.key, hook])).values()];

  const mcpRecords = localConfig.scope === 'project'
    ? (await readJson<ManagedMcpManifest>(expandHome(managedMcpManifestPath(getDataHome(localConfig), localConfig.projectRoot))))
      ?.[managedMcpManifestKey(tool, true)] ?? []
    : [];

  if (hooks.length === 0 && mcpRecords.length === 0) return null;

  const projectLayer = isSelfMode(localConfig)
    || hooks.some((h) => h.file === mainFile)
    || mcpRecords.length > 0;

  const at = codexTrustAt(tool, resolveToolRootDir(CODEX_TOOL_ID, DEFAULT_CODEX_ROOT, localConfig.toolRoots));
  const build = 'kind' in at ? { codexHome: resolveToolRootDir(CODEX_TOOL_ID, DEFAULT_CODEX_ROOT, localConfig.toolRoots), unaccepted: at.reason } : at;

  const cwd = anchor ?? baseDir;
  const inputs = [...sources.map((s) => s.file), path.join(build.codexHome, 'config.toml')];

  // The key order is part of the trust fingerprint.
  return anchor && projectLayer
    ? { tool, ...build, cwd, hooks, project: anchor, inputs, mcpRecords }
    : { tool, ...build, cwd, hooks, inputs, mcpRecords };
}

/** What a trust pass of this scope covers, for Codex and each instance of it this process knows; empty when teamai wrote nothing for them. */
async function codexTrustTargetsOfScope(
  teamConfig: TeamaiConfig,
  localConfig: LocalConfig,
  selectedAgents?: string[],
): Promise<CodexTrustTargets[]> {
  const tools = codexTrustTools();
  const targets = await Promise.all(tools.map((tool) => codexTrustTargets(teamConfig, localConfig, selectedAgents, tool, tools)));

  return targets.filter((target) => target !== null);
}

/**
 * One outcome for the passes of several tools: the first that failed, else the first Codex could not run for, else a
 * project the member keeps untrusted, else every hook trusted. A reason names the instance it is about.
 */
function combinedCodexTrust(passes: ReadonlyArray<{ tool: string; trust: CodexTrust }>): CodexTrust | undefined {
  if (passes.length <= 1) return passes[0]?.trust;

  const named = ({ tool, trust }: { tool: string; trust: CodexTrust }): CodexTrust =>
    (trust.kind === 'failed' || trust.kind === 'unavailable') && tool !== CODEX_TOOL_ID && !trust.reason.startsWith(`${tool}: `)
      ? { ...trust, reason: `${tool}: ${trust.reason}` } : trust;

  for (const kind of ['failed', 'unavailable', 'unaccepted', 'project-untrusted'] as const) {
    const pass = passes.find(({ trust }) => trust.kind === kind);

    if (pass) return named(pass);
  }

  const trusted = passes.flatMap(({ trust }) => (trust.kind === 'trusted' ? [trust] : []));
  const combined: CodexTrust = { kind: 'trusted', hooks: trusted.reduce((sum, trust) => sum + trust.hooks, 0) };
  const project = trusted.find((trust) => trust.project !== undefined)?.project;
  const skew = trusted.find((trust) => trust.skew !== undefined)?.skew;
  const uncompared = trusted.flatMap((trust) => trust.uncompared ?? []);

  if (project !== undefined) combined.project = project;

  if (skew !== undefined) combined.skew = skew;

  if (uncompared.length > 0) combined.uncompared = uncompared;

  return combined;
}

/**
 * Everything a trust pass's outcome depends on: what teamai wrote, the bytes of
 * the hook files and of Codex's `config.toml`, and which Codex builds exist —
 * an upgrade can change how Codex hashes a hook without touching any file here.
 */
async function codexTrustFingerprint(targets: readonly CodexTrustTargets[]): Promise<string> {
  const hash = createHash('sha256').update(JSON.stringify(targets.map((target) => ({ ...target, inputs: undefined }))));

  for (const target of targets) {
    for (const file of target.inputs) hash.update(`\0${file}\0${await readFileSafe(file) ?? ''}`);
    hash.update(`\0${await codexBuildsIdentity(target.commands)}`);
  }

  return hash.digest('hex');
}

/**
 * Trust in Codex what teamai wrote for it in this scope (#955): the hooks in
 * its hook files and, when Codex has to read the main checkout's `.codex/`,
 * that project. Run after every write of a Codex hooks file and, in a pull,
 * after the MCP reconcile too, so a project whose only Codex content is its MCP
 * servers is trusted by the same pull.
 *
 * Skips the `codex app-server` spawn when the last pass ended `trusted`, every
 * Codex build listed the hooks or the same builds failed to list them in the
 * pass before too, and none of its inputs changed since (see
 * State.codexTrustFingerprint), and then reports the build skew that pass
 * found; `force` runs it anyway. Undefined when there is nothing of teamai's to
 * trust.
 */
export async function trustCodexForScope(
  teamConfig: TeamaiConfig,
  localConfig: LocalConfig,
  opts: { filterAgents?: string[]; force?: boolean; ask?: (question: string) => Promise<string | undefined> } = {},
): Promise<CodexTrust | undefined> {
  const targets = await codexTrustTargetsOfScope(teamConfig, localConfig, opts.filterAgents);

  if (targets.length === 0) return undefined;

  if (localConfig.codexTrustEnabled === false) return { kind: 'disabled' };
  const { loadStateForScope, saveStateForScope } = await import('./config.js');
  const last = await loadStateForScope(localConfig);

  if (!opts.force && last.codexTrustFingerprint === await codexTrustFingerprint(targets)) {
    const trusted: CodexTrust = { kind: 'trusted', hooks: 0 };
    const project = targets.find((target) => target.project !== undefined)?.project;

    if (project !== undefined) trusted.project = project;

    if (last.codexBuildSkew) trusted.skew = last.codexBuildSkew;

    return trusted;
  }

  const passes: Array<{ tool: string; trust: CodexTrust }> = [];

  for (const listed of targets) {
    // A person at a terminal answers the question a workflow step asks; once they accept, the instance's command trusts.
    const target = listed.unaccepted !== undefined && opts.ask ? await acceptedCodexTarget(listed, opts.ask) : listed;

    const trust: CodexTrust = target.unaccepted !== undefined ? { kind: 'unaccepted', tool: target.tool } : await trustCodexHooks({ ...target, onProjectTrusted: async (project) => {
      const state = await loadStateForScope(localConfig);
      state.codexProjectTrust = [...state.codexProjectTrust ?? []];

      if (!state.codexProjectTrust.some((entry) => entry.home === target.codexHome && entry.project === project)) {
        state.codexProjectTrust.push({ home: target.codexHome, project });
        await saveStateForScope(state, localConfig);
      }
    } });

    passes.push({ tool: target.tool, trust });
  }

  const trust = combinedCodexTrust(passes) ?? { kind: 'trusted', hooks: 0 };

  const cacheable = trust.kind === 'trusted' && (!trust.uncompared || isDeepStrictEqual(trust.uncompared, last.codexBuildUncompared));
  const fingerprint = cacheable ? await codexTrustFingerprint(targets) : undefined;
  const skew = cacheable ? trust.skew : undefined;
  const uncompared = cacheable ? undefined : trust.uncompared;
  const state = await loadStateForScope(localConfig);

  if (state.codexTrustFingerprint !== fingerprint || !isDeepStrictEqual(state.codexBuildSkew, skew)
    || !isDeepStrictEqual(state.codexBuildUncompared, uncompared)) {
    state.codexTrustFingerprint = fingerprint;
    state.codexBuildSkew = skew;
    state.codexBuildUncompared = uncompared;
    await saveStateForScope(state, localConfig);
  }

  return trust;
}

/** `listed` once `ask` accepts its instance's command, trusting in the instance's home through that command; else `listed`. */
async function acceptedCodexTarget(listed: CodexTrustTargets, ask: (question: string) => Promise<string | undefined>): Promise<CodexTrustTargets> {
  const instance = toolOf(listed.tool)?.instance;

  if (instance === undefined || !(await acceptToolCommand(instance, { ask })).ok) return listed;
  const at = codexTrustAt(listed.tool, listed.codexHome, { justAccepted: true });

  if ('kind' in at) return listed;
  const { unaccepted: _, ...target } = listed;
  const config = path.join(listed.codexHome, 'config.toml');

  return { ...target, ...at, inputs: listed.inputs.map((file) => file === config ? path.join(at.codexHome, 'config.toml') : file) };
}

/**
 * Read-only, for `doctor`: which teamai hooks Codex will not run in this scope.
 * Null when teamai wrote no Codex hook here.
 */
export async function readCodexHookTrustForScope(
  teamConfig: TeamaiConfig,
  localConfig: LocalConfig,
): Promise<CodexHookTrustReport | null> {
  const targets = (await codexTrustTargetsOfScope(teamConfig, localConfig)).filter((target) => target.hooks.length > 0);
  const reports: CodexHookTrustReport[] = [];

  for (const target of targets) {
    reports.push(target.unaccepted !== undefined
      ? { kind: 'unavailable', reason: target.unaccepted }
      : await readCodexHookTrust({ ...target, cwd: localConfig.projectRoot ?? target.cwd }));
  }

  const unlisted = reports.find((report) => report.kind !== 'listed');

  if (reports.length <= 1 || unlisted) return unlisted ?? reports[0] ?? null;
  const report: CodexHookTrustReport = { kind: 'listed', notTrusted: reports.flatMap((one) => (one.kind === 'listed' ? one.notTrusted : [])) };
  const skew = reports.find((one) => one.skew !== undefined)?.skew;

  if (skew !== undefined) report.skew = skew;

  return report;
}

/**
 * Sweep the legacy `<projectRoot>` hook copy a pre-#370 CLI wrote alongside
 * HOME for a non-self project scope. Without it both copies stay live after an
 * upgrade and every session start fires hook-dispatch twice (two concurrent
 * background pulls), and the auto-migrate guard never converges.
 *
 * Shared by the inject path (`init`/`pull`/`bootstrap`), `hooks inject`, and
 * `hooks remove` so all three sweep identically. Two rules this encodes:
 *
 * - `settingsOnly` — Hermes and OpenCode reconcile through global adapters that
 *   ignore `baseDir` (removeHermesHooks() takes none; the OpenCode adapter's
 *   removeAll branch always targets HOME), so letting a secondary-location
 *   sweep reach them deletes the hooks the primary pass just installed. The
 *   project-scope OpenCode plugin is instead removed directly below, which is
 *   the only OpenCode copy this legacy location can own.
 * - No `filterAgents` — cleanup of a legacy location must be unconditional. A
 *   tool disabled today may well be the one that wrote the stale copy back when
 *   it was enabled; filtering it out would leave that copy firing forever.
 */
export async function sweepLegacyProjectHooks(
  toolPaths: Record<string, { settings?: string }>,
  localConfig: LocalConfig,
  reconciledMainTools: ReadonlySet<string> = new Set(),
  /** Collects the tools whose legacy hooks a failure left in place. */
  unwritten?: string[],
): Promise<void> {
  const legacy = resolveLegacyProjectHookScope(localConfig);

  if (!legacy) return;
  const codexTrust = codexTrustPolicy(localConfig);
  // A coincident main file is handled by the main pass only when that tool
  // actually ran. Excluded tools still need legacy cleanup, without claiming
  // current-generation or member entries in the same file.
  const mainCheckout = await resolveMainCheckoutHooks(localConfig, toolPaths);
  const legacyToolPaths: typeof toolPaths = {};

  for (const [tool, paths] of Object.entries(toolPaths)) {
    const mainFile = mainCheckoutHookFile(mainCheckout, tool);

    // oxlint-disable-next-line teamai/configured-tool-paths -- legacy.baseDir is resolveLegacyProjectHookScope's projectRoot, never the user home
    if (mainFile && paths.settings && path.join(canonicalProjectRoot(legacy.baseDir), paths.settings) === mainFile) {
      if (!reconciledMainTools.has(tool) && await pathExists(mainFile)) {
        await reconcileHooks(mainFile, tool, [], { removeAll: true, teamOnly: true, manifestPath: legacy.manifestPath, codexTrust });
      }
    } else {
      legacyToolPaths[tool] = paths;
    }
  }

  await reconcileHooksToAllTools(legacyToolPaths, legacy.baseDir, [], legacy.manifestPath, {
    removeAll: true,
    settingsOnly: true,
    codexTrust,
    unwritten,
  });

  if (toolPaths.opencode) {
    try {
      const { removeOpencodeHooks } = await import('./opencode-hooks.js');
      await removeOpencodeHooks(legacy.baseDir, 'project');
    } catch (e) {
      log.warn(`Failed to remove legacy OpenCode project plugin: ${e instanceof Error ? e.message : String(e)}`);
      unwritten?.push('opencode');
    }
  }

  if (toolPaths.pi) {
    try {
      const { removePiProjectHooks } = await import('./pi-hooks.js');
      await removePiProjectHooks(legacy.baseDir);
    } catch (e) {
      log.warn(`Failed to remove legacy Pi project extension: ${e instanceof Error ? e.message : String(e)}`);
      unwritten?.push('pi');
    }
  }
}

/**
 * What a team-hooks reconcile did. When the team hooks do not resolve, every
 * installed team hook is kept and the built-in hooks, the session-start pull
 * among them, are still installed where missing: with the root file's
 * overrides when hooks/hooks.yaml parses, and otherwise with their defaults,
 * only in a tool that has no teamai hook yet (a first install).
 */
export type TeamHooksReconcile = {
  /** The tools whose hook files a write failure left as they were; absent when none. */
  unwritten?: string[];
  /** The tools the reconcile actually reached and applied hooks to, so a caller can report what it wrote instead of "all". */
  reconciled?: string[];
} & (
  | { ok: true; defs: HookDef[] }
  | { ok: false; builtins: BuiltinsOnly }
);

/**
 * The tools a hook pass reaches: the explicit selection (or the config's
 * `enabledAgents` whitelist) minus `disabledAgents`, which always applies —
 * with no whitelist, starting from the full configured tool set. Undefined
 * means every tool.
 */
function hookFilterAgents(
  teamConfig: TeamaiConfig,
  localConfig: LocalConfig,
  selected?: string[],
): string[] | undefined {
  const filterAgents = selected ?? localConfig.enabledAgents;
  const disabled = localConfig.disabledAgents;

  if (!disabled || disabled.length === 0) return filterAgents;

  return (filterAgents ?? Object.keys(teamConfig.toolPaths)).filter((t) => !disabled.includes(t));
}

/** Retire only proven team entries from the old Git-directory delivery target. */
async function cleanGitDirectoryHooks(localConfig: LocalConfig, toolPaths: TeamaiConfig['toolPaths']): Promise<void> {
  if (localConfig.scope !== 'project' || !localConfig.projectRoot || isSelfMode(localConfig)) return;
  const common = await gitCommonDir(localConfig.projectRoot);

  if (!common) return;
  const { loadStateForScope, saveStateForScope } = await import('./config.js');
  const state = await loadStateForScope(localConfig);

  for (const receipt of state.codexProjectTrust ?? []) {
    if (receipt.project !== common) continue;
    const result = await removeOwnedCodexProjectTrust({ codexHome: receipt.home, project: receipt.project });

    if (result.kind === 'failed' || result.kind === 'unavailable') {
      log.warn(`Could not clean the recorded Codex trust for ${common}: ${result.reason}. Run teamai pull again after fixing Codex.`);
      continue;
    }

    state.codexProjectTrust = state.codexProjectTrust?.filter((entry) => entry !== receipt);
    await saveStateForScope(state, localConfig);
  }

  const manifestPath = path.join(getDataHome(localConfig), 'managed-main-checkout-hooks.json');

  for (const tool of MAIN_CHECKOUT_TEAM_HOOK_TOOLS) {
    const settings = toolPaths[tool]?.settings;

    if (!settings) continue;
    const relative = tool === 'claude' ? path.join(path.dirname(settings), 'settings.local.json') : settings;
    const file = path.join(common, relative);

    if (!await pathExists(file)) continue;

    // An empty file holds nothing to clean, and is kept: teamai cannot prove it created it.
    if ((await readFileSafe(file))?.trim() === '') continue;
    const contents = await readJsonObject(file);

    if (contents.kind === 'invalid') {
      log.warn(`Kept ${file}: ${contents.error}. Fix the JSON, then run teamai pull to clean the old Git-directory hooks.`);
      continue;
    }

    try {
      await reconcileHooks(file, tool, [], {
        manifestPath, legacyManifestPath: legacyManagedHooksPath(common), removeAll: true, teamOnly: true,
        teamHookHistory: teamHookHistory(localConfig), codexTrust: codexTrustPolicy(localConfig),
      });
    } catch (error) {
      // The old copy is cleanup only: it must not stop this pull from delivering the hooks every tool runs.
      log.warn(`Kept the old Git-directory hooks: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

/**
 * Reconcile built-in (A) + team (B) hooks for a single scope's tools.
 * Resolves the scope's team hooks, the scope base dir + manifest, and
 * reconciles every tool. Returns the team defs that were applied (for
 * logging/transparency), or `ok: false` when the team hooks could not be
 * resolved (see TeamHooksReconcile). Used by `pull`, `init`, and `hooks inject`.
 */
export async function reconcileTeamHooksForConfig(
  teamConfig: TeamaiConfig,
  localConfig: LocalConfig,
  opts: {
    removeAll?: boolean; auto?: boolean; silent?: boolean; filterAgents?: string[]; dryRun?: boolean;
    /** `installed` on an inline pull, which keeps the form each hook file has (`BuiltinHookFormSource`). */
    builtinFormFrom?: BuiltinHookFormSource;
  } = {},
): Promise<TeamHooksReconcile> {
  const resolved: Awaited<ReturnType<typeof resolveTeamHooks>> = opts.removeAll
    ? { ok: true, defs: [], folders: [], builtin: undefined }
    : await resolveTeamHooks(teamConfig, localConfig, {
        auto: opts.auto,
        silent: opts.silent,
        // Resolve and report, then stop: a dry run must show the entry warnings
        // and the hooks it would apply without touching any tool's settings
        // (#822).
        preview: opts.dryRun,
      });

  // The team's hooks could not be resolved (reported by resolveTeamHooks).
  // Reconciling the team set now would remove every installed team hook, so
  // only the built-in hooks are reconciled.
  let builtinsOnly: BuiltinsOnly | undefined = resolved.ok ? undefined
    : resolved.builtin.known ? 'with-overrides' : 'defaults-where-none';

  let teamDefs = resolved.ok ? resolved.defs : [];
  const heldTeamHookIds = resolved.ok ? resolved.held : undefined;

  const builtin = resolved.ok ? resolved.builtin
    : resolved.builtin.known ? resolved.builtin.override : undefined;

  const { baseDir, manifestPath, scope: hookScope } = resolveHookScope(localConfig);
  const explicitlySelectedAgents = opts.filterAgents ?? localConfig.enabledAgents;
  const disabled = localConfig.disabledAgents;
  const filterAgents = hookFilterAgents(teamConfig, localConfig, opts.filterAgents);
  // Resolve the tool paths at the scope hooks actually live in, not at the
  // config's scope: a non-self project scope puts hooks in HOME, so its paths
  // must be the user-scope ones.
  //
  // A dry run stops here. The resolution above already reported the entry
  // warnings and the hooks it would apply; everything below writes a tool's
  // settings or the managed-hooks manifest. The result mirrors what a real
  // reconcile would report, so a caller cannot tell them apart by the shape.
  //
  // One report happens below the stop point and a dry run must still make it:
  // a tool that cannot run team hooks says so during the per-tool pass, and
  // the preview is only honest when the dry run repeats it — for the tools the
  // pass would actually reach, which is what hookToolPaths decides below too.
  const hookToolPaths = hookToolPathsForConfig(teamConfig, localConfig);

  if (opts.dryRun) {
    if (!opts.removeAll) await installProjectGitHook(localConfig, { dryRun: true });

    if (!opts.removeAll && 'pi' in hookToolPaths && (!filterAgents || filterAgents.includes('pi'))) {
      await reportPiSkippedBuiltinOverrides(baseDir, localConfig.scope === 'project' ? (localConfig.projectRoot ?? baseDir) : undefined, builtin);
    }

    for (const tool of Object.keys(hookToolPaths)) {
      if (opts.removeAll || !isBridgedTeamHookTool(tool) || (filterAgents && !filterAgents.includes(tool))) continue;

      if (await isBridgedToolInstalled(tool, baseDir, localConfig.scope === 'project' ? (localConfig.projectRoot ?? baseDir) : undefined)) {
        reportUnbridgedTeamHooks(tool, teamDefs);
      }
    }

    return resolved.ok ? { ok: true, defs: teamDefs } : { ok: false, builtins: builtinsOnly ?? 'with-overrides' };
  }

  // The folders team hooks run from, before any entry names them (#1787). A workspace that holds a hook back keeps
  // what it has installed, so its folders stay too. A folder that cannot be written keeps the installed team hooks.
  // The folders no entry runs from go once every tool's entries are written (below).
  let pruneFolders = resolved.ok && !heldTeamHookIds?.length;

  if (resolved.ok) {
    try {
      await deliverHookFolders(localConfig, resolved.folders);
    } catch (e) {
      pruneFolders = false;
      log.warn(`Team hook folders could not be delivered: ${e instanceof Error ? e.message : String(e)}. `
        + 'Team hooks were not applied this run, so your installed team hooks are unchanged. Run teamai pull again.');
      builtinsOnly = 'with-overrides';
      teamDefs = [];
    }
  }

  // Before any reconcile reads this checkout's manifest (#993).
  await migrateLegacyManagedHooks(localConfig);
  await cleanGitDirectoryHooks(localConfig, teamConfig.toolPaths);
  const history = teamHookHistory(localConfig);
  const codexProject = await codexTeamHookProject(localConfig);
  const codexHome = codexHomeHooksFile(teamConfig, localConfig);
  const mainCheckout = await resolveMainCheckoutHooks(localConfig, teamConfig.toolPaths);
  const unwritten: string[] = [];
  const codexTrust = codexTrustPolicy(localConfig);
  // Retire only teamai-owned entries from the unread self-scope config before
  // the same manifest starts recording the HOME commands (which are gated).
  const oldZcodeSettings = scopedToolPaths(teamConfig, localConfig).zcode?.settings;

  if (isSelfMode(localConfig) && !builtinsOnly && oldZcodeSettings
    && (!filterAgents || filterAgents.includes('zcode'))) {
    // oxlint-disable-next-line teamai/configured-tool-paths -- the unread self-scope copy earlier releases wrote, compared with the one hookSettingsFile gives
    const legacyFile = path.join(baseDir, oldZcodeSettings);
    const homeSettings = hookToolPaths.zcode?.settings;

    if (homeSettings && legacyFile !== hookSettingsFile('zcode', baseDir, homeSettings) && await pathExists(legacyFile)) {
      await reconcileHooks(legacyFile, 'zcode', [], { manifestPath, removeAll: true, teamHookHistory: history });
    }
  }

  const reconcileOptions: Parameters<typeof reconcileHooksToAllTools>[4] = {
    removeAll: opts.removeAll,
    builtinOverride: builtin,
    builtinFormFrom: opts.builtinFormFrom,
    filterAgents,
    teamHookProjectRoot: localConfig.scope === 'project' && !isSelfMode(localConfig)
      ? localConfig.projectRoot
      : undefined,
    installedBaseDir: localConfig.scope === 'project' ? (localConfig.projectRoot ?? baseDir) : undefined,
    scope: localConfig.scope,
    toolRoots: localConfig.toolRoots,
    builtinsOnly,
    codebuddyDualRunner: process.platform === 'win32',
    mainCheckout,
    teamHookHistory: history,
    unwritten,
    codexTrust,
  };

  if (localConfig.children) reconcileOptions.teamHookChildRoots = localConfig.children.roots;

  if (heldTeamHookIds) reconcileOptions.heldTeamHookIds = heldTeamHookIds;

  if (isSelfMode(localConfig) && localConfig.scope === 'project' && localConfig.projectRoot) {
    reconcileOptions.selfLocalTeamHooks = { relocate: isGitExcludeEnabled(localConfig, teamConfig) };
  }

  if (codexProject) {
    reconcileOptions.codexTeamHooks = { project: codexProject, checkout: (await codexTeamHookCheckout(localConfig)) ?? canonicalProjectRoot(localConfig.projectRoot!), gitExclude: resolveGitExclude(localConfig, teamConfig), self: isSelfMode(localConfig), homeFile: codexHome };
  }

  const reconciledMainTools = await reconcileHooksToAllTools(hookToolPaths, baseDir, teamDefs, manifestPath, reconcileOptions);

  // The dispatcher entries follow every project's choice, this one's included.
  if (codexProject && codexHome && !builtinsOnly && (!filterAgents || filterAgents.includes(CODEX_TOOL_ID))) {
    try {
      await reconcileCodexDispatchers(codexHome, codexTrust);
    } catch (e) {
      log.warn(`Failed to reconcile the Codex team-hook dispatchers in ${codexHome}: ${e instanceof Error ? e.message : String(e)}`);
      unwritten.push(CODEX_TOOL_ID);
    }
  }

  const copilotExcluded = disabled?.includes(COPILOT_TOOL_ID) ?? false;

  const copilotSelected = !copilotExcluded
    && (explicitlySelectedAgents?.includes(COPILOT_TOOL_ID) ?? false);

  const copilotEnabled = !copilotExcluded && (
    copilotSelected
    || (explicitlySelectedAgents === undefined && await pathExists(toolHome(COPILOT_TOOL_ID)))
  );

  const copilotHooks = await locate(COPILOT_TOOL_ID, 'hooks', installOf(teamConfig, localConfig));
  const copilotHooksPath = hookToolPaths[COPILOT_TOOL_ID]?.hooks === undefined ? undefined : ownOf(copilotHooks)?.path;

  if (copilotEnabled && copilotHooksPath !== undefined) {
    const splitCopilotHooks = localConfig.scope === 'project' && hookScope === 'user';
    const copilotManifestPath = splitCopilotHooks ? undefined : getManagedHooksPath(localConfig);
    // The user file is shared by every project; dispatch applies each project's `builtin.disabled`.
    const copilotBuiltin = hookScope === 'user' ? undefined : builtin;

    const copilotInstalled = await builtinsInstalled(
      builtinsOnly, copilotHooksPath, COPILOT_TOOL_ID, copilotManifestPath ?? manifestPath, copilotBuiltin, opts.builtinFormFrom ?? 'version', localConfig.toolRoots);

    if (copilotInstalled && hookScope === 'user') await markCopilotGlobalBuiltins(copilotHooksPath);

    if (!copilotInstalled && (copilotSelected || await pathExists(toolHome(COPILOT_TOOL_ID)))) {
      await reconcileHooks(copilotHooksPath, COPILOT_TOOL_ID, splitCopilotHooks ? [] : teamDefs, {
        manifestPath: builtinsOnly ? undefined : copilotManifestPath,
        removeAll: opts.removeAll,
        heldTeamHookIds,
        builtinOverride: copilotBuiltin,
        teamHookHistory: splitCopilotHooks ? undefined : history,
        copilotGlobal: hookScope === 'user' ? copilotHooksPath : undefined,
      });
    }

    if (splitCopilotHooks && !builtinsOnly) {
      const projectFile = workspaceHooksOf(copilotHooks)?.path;

      if (projectFile !== undefined) {
        if (await pathExists(projectFile) || teamDefsForTool(teamDefs, COPILOT_TOOL_ID).length > 0) {
          await reconcileHooks(projectFile, COPILOT_TOOL_ID, teamDefs, {
            manifestPath: getManagedHooksPath(localConfig),
            removeAll: opts.removeAll,
            teamOnly: true,
            heldTeamHookIds,
            teamHookHistory: history,
          });
        }
      }
    }
  }

  if (!builtinsOnly) await sweepLegacyProjectHooks(teamConfig.toolPaths, localConfig, reconciledMainTools);
  // The pre-#370 import and the sweep above may have emptied the old index.
  await migrateLegacyManagedHooks(localConfig);

  if (pruneFolders) {
    try {
      await pruneHookFolders(localConfig, resolved.ok ? resolved.folders : [], await installedTeamHookCommands(localConfig, manifestPath, mainCheckout));
    } catch (e) {
      log.warn(`Team hook folders no hook runs from any more could not be removed: ${e instanceof Error ? e.message : String(e)}. `
        + 'Your team hooks are applied; the next teamai pull removes those folders.');
    }
  }

  // Last, so a repository whose hooks cannot be written still gets the agent
  // hooks above; the error then reaches the caller.
  if (!opts.removeAll) await installProjectGitHook(localConfig);
  const failed = unwritten.length > 0 ? { unwritten } : {};

  const applied = [...reconciledMainTools];
  const appliedField = applied.length > 0 ? { reconciled: applied } : {};

  if (builtinsOnly) return { ok: false, builtins: builtinsOnly, ...failed, ...appliedField };

  return { ok: true, defs: teamDefs, ...failed, ...appliedField };
}

/**
 * Gate the team hooks of every workspace this checkout sits in, so the workspace's gate leaves
 * this nested checkout out (#15): a `git worktree` of a workspace's repo has no config of its own,
 * registers as a scope of its own, and would otherwise run the workspace's team hooks as well as
 * its own. The workspace is reconciled again on its own config, whose children now name this
 * checkout (`readWorkspaceChildren`), which re-renders its gate with this checkout excluded.
 * Returns the workspaces regated; one that cannot be read or resolved is skipped, as its next pull
 * regates it again. Nothing runs in the user scope, in self mode, or outside a workspace's root.
 */
export async function regateEnclosingWorkspaceHooks(
  teamConfig: TeamaiConfig,
  localConfig: LocalConfig,
  opts: { silent?: boolean } = {},
): Promise<string[]> {
  if (localConfig.scope !== 'project' || !localConfig.projectRoot || isSelfMode(localConfig)) return [];
  const { detectProjectConfig } = await import('./config.js');
  const { readWorkspaceChildren } = await import('./workspace-children.js');
  const { registeredWorkspaceRoots } = await import('./utils/partition.js');
  const root = path.resolve(localConfig.projectRoot);
  const regated: string[] = [];

  const enclosingRoots = (await registeredWorkspaceRoots(getDataHome(localConfig)))
    .filter((enclosing) => path.resolve(enclosing) !== root)
    .filter((enclosing) => isWithin(root, enclosing) || isWithin(enclosing, root));

  for (const enclosing of enclosingRoots) {
    try {
      const workspace = await detectProjectConfig(enclosing, undefined, { dryRun: true, selfHeal: false });

      if (!workspace || workspace.scope !== 'project' || !workspace.projectRoot) continue;
      const children = await readWorkspaceChildren(workspace);

      if (!children.children?.roots.some((child) => path.resolve(child) === root)) continue;
      await reconcileTeamHooksForConfig(teamConfig, children, { auto: true, silent: opts.silent ?? true });
      regated.push(enclosing);
    } catch (e) {
      log.debug(`[workspace] Could not keep the team hooks of ${enclosing} out of ${root}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  return regated;
}

/**
 * The commands of the team hooks installed after a reconcile: every record of the manifests `localConfig`'s tools keep
 * their team hooks in, `manifestPath` and the main checkout's (`mainCheckout`, as the reconcile resolved it) among them.
 * A tool the member excluded, or one whose file could not be written, keeps its records with its entries.
 */
async function installedTeamHookCommands(localConfig: LocalConfig, manifestPath: string, mainCheckout: MainCheckoutHooks | null): Promise<string[]> {
  const manifests = new Set([manifestPath, ...mainCheckout ? [mainCheckout.manifestPath, mainCheckout.checkoutManifestPath ?? mainCheckout.manifestPath] : []]);

  if (localConfig.scope !== 'project' || localConfig.projectRoot) manifests.add(getManagedHooksPath(localConfig));
  const commands: string[] = [];

  for (const file of manifests) {
    // The main checkout's manifest also lists its checkouts, under `checkouts`.
    for (const [key, records] of Object.entries(await readManifest(file))) {
      if (key === 'checkouts' || !Array.isArray(records)) continue;

      for (const record of records) {
        // CodeBuddy's Windows project gate carries the command it runs base64-encoded.
        const payload = codebuddyTeamHookPayload(record.command);

        commands.push(record.command, ...payload === null ? [] : [payload]);
      }
    }
  }

  return commands;
}

/**
 * The project files holding teamai's hook entries, as a pull delivered them
 * (#915): the main checkout's `.claude/settings.local.json` while its manifest
 * records team hooks there, and Copilot's hook file while it holds teamai's
 * entries. Read from disk after the reconcile, so a file the pass left as it
 * was (team hooks unresolved, built-ins already installed) counts too. In self
 * mode, this checkout's `.claude/settings.local.json` while its manifest records
 * team hooks there; never the tracked settings or `.codex/hooks.json`.
 */
export async function deliveredHookFiles(teamConfig: TeamaiConfig, localConfig: LocalConfig): Promise<string[]> {
  const files: string[] = [];

  for (const { file, tool, manifestPath } of await projectHookFiles(teamConfig, localConfig)) {
    if (!files.includes(file) && await hasTeamaiHooks(file, tool, manifestPath)) files.push(file);
  }

  return files;
}

/**
 * The files of deliveredHookFiles' candidates that do not parse or whose events are not lists (#915). The
 * hook pass leaves such a file as it is, so whether it still holds teamai's
 * entries is unknown until the member repairs it.
 */
export async function unreadableHookFiles(teamConfig: TeamaiConfig, localConfig: LocalConfig): Promise<string[]> {
  const files: string[] = [];

  for (const { file, tool } of await projectHookFiles(teamConfig, localConfig)) {
    if (files.includes(file)) continue;
    const read = await readJsonObject(file, hookSyntaxOf(tool));

    if (read.kind === 'invalid' || (read.kind === 'ok' && hookEventsProblem(isJsonValue(read.value) ? read.value : null, hookFormatOf(tool)) !== null)) files.push(file);
  }

  return files;
}

/** The project files that may hold teamai's hook entries, each with the manifest recording them. */
async function projectHookFiles(
  teamConfig: TeamaiConfig,
  localConfig: LocalConfig,
): Promise<Array<{ file: string; tool: string; manifestPath: string }>> {
  if (localConfig.scope !== 'project') return [];
  const files: Array<{ file: string; tool: string; manifestPath: string }> = [];
  const main = await resolveMainCheckoutHooks(localConfig, teamConfig.toolPaths);
  const claudeFile = mainCheckoutHookFile(main, 'claude');

  if (main && claudeFile && ((await readManifest(main.manifestPath)).claude?.length ?? 0) > 0) {
    files.push({ file: claudeFile, tool: 'claude', manifestPath: main.manifestPath });
  }

  // Self mode: this checkout's own settings.local.json while its manifest records team hooks there.
  const selfToolPaths = scopedToolPaths(teamConfig, localConfig);
  const selfManifest = getManagedHooksPath(localConfig);
  const selfRecords = await readManifest(selfManifest);

  // Qoder and Qoder CN share one file: each tool's records are tested against it.
  for (const tool of Object.keys(selfToolPaths)) {
    const selfLocal = selfLocalTeamHookFile(localConfig, selfToolPaths, tool);

    if (selfLocal !== null && (selfRecords[tool]?.length ?? 0) > 0) files.push({ file: selfLocal, tool, manifestPath: selfManifest });
  }

  const copilotHooks = await locate(COPILOT_TOOL_ID, 'hooks', installOf(teamConfig, localConfig));
  const copilotFile = (workspaceHooksOf(copilotHooks) ?? ownOf(copilotHooks))?.path;

  if (copilotFile !== undefined) {
    files.push({
      file: copilotFile,
      tool: COPILOT_TOOL_ID,
      manifestPath: getManagedHooksPath(localConfig),
    });
  }

  return files;
}

/**
 * The project's `.codex/hooks.json`, and each Codex instance's hooks file in its
 * folder, when it exists and holds anything, and whether it holds only teamai's
 * team hooks (#915): no top-level key but `hooks`, and every handler one that
 * teamai's hook manifest for that file records (the main checkout's
 * `managed-main-checkout-hooks.json`, or this checkout's `managed-hooks.json` in
 * self mode), at least one. Run after the reconcile, which records the
 * unrecorded entries that equal a team render (#993). A symlink is the member's
 * and is not judged. Read-only.
 */
export async function judgeTeamaiOnlyCodexHooks(
  teamConfig: TeamaiConfig,
  localConfig: LocalConfig,
): Promise<Array<{ file: string; teamaiOnly: boolean }>> {
  const tools = [CODEX_TOOL_ID, ...toolInstancesFor('use').flatMap(({ kind, name }) => kind === 'instance' && baseToolOf(name) === CODEX_TOOL_ID ? [name] : [])];
  const verdicts = await Promise.all(tools.map((tool) => judgeTeamaiOnlyCodexHooksOf(teamConfig, localConfig, tool)));

  return verdicts.filter((verdict) => verdict !== null);
}

/** `judgeTeamaiOnlyCodexHooks` for one Codex-format tool's file. */
async function judgeTeamaiOnlyCodexHooksOf(
  teamConfig: TeamaiConfig,
  localConfig: LocalConfig,
  tool: string,
): Promise<{ file: string; teamaiOnly: boolean } | null> {
  if (localConfig.scope !== 'project' || !localConfig.projectRoot) return null;
  let file: string | null;
  let manifestPath: string;

  if (isSelfMode(localConfig)) {
    const settings = scopedToolPaths(teamConfig, localConfig)[tool]?.settings;
    // oxlint-disable-next-line teamai/configured-tool-paths -- in self mode resolveHookScope's baseDir is the project root, never the user home
    file = settings ? path.join(resolveHookScope(localConfig).baseDir, settings) : null;
    manifestPath = getManagedHooksPath(localConfig);
  } else {
    const main = await resolveMainCheckoutHooks(localConfig, teamConfig.toolPaths);
    file = mainCheckoutHookFile(main, tool);
    manifestPath = main?.manifestPath ?? '';
  }

  if (!file || !(await lstat(file).catch(() => null))?.isFile()) return null;
  const raw = await readFileSafe(file);

  if (raw === null || raw.trim() === '') return null;
  let json: JsonValue;

  try {
    json = JSON.parse(raw);
  } catch {
    return { file, teamaiOnly: false };
  }

  if (!isJsonObject(json)) return { file, teamaiOnly: false };

  if (Object.keys(json).length === 0) return null;
  const { hooks, ...others } = json;

  if (Object.keys(others).length > 0 || !isJsonObject(hooks)) return { file, teamaiOnly: false };
  const records = (await readManifest(manifestPath))[tool] ?? [];
  let owned = 0;

  for (const [event, entries] of Object.entries(hooks)) {
    if (!Array.isArray(entries)) return { file, teamaiOnly: false };

    for (let index = 0; index < entries.length; index++) {
      if (!records.some((record) => ownsCodexEntry(record, event, index, entries))) return { file, teamaiOnly: false };
      owned++;
    }
  }

  return { file, teamaiOnly: owned > 0 };
}

/**
 * Project scope: install teamai's git hook (git-hook.ts) in the repository, so
 * a new worktree gets the team's resources before `git worktree add` returns.
 * User scope installs none: its resources live in HOME, which a new worktree
 * does not change. Installation errors propagate to the caller.
 */
async function installProjectGitHook(localConfig: LocalConfig, opts: { dryRun?: boolean } = {}): Promise<void> {
  if (localConfig.scope !== 'project' || !localConfig.projectRoot) return;
  const { installGitHook } = await import('./git-hook.js');
  let result: Awaited<ReturnType<typeof installGitHook>>;

  try {
    result = await installGitHook(localConfig.projectRoot, opts);
  } catch (e) {
    throw new Error(`Could not install the teamai git hook in ${localConfig.projectRoot}: ${e instanceof Error ? e.message : String(e)}. `
      + 'New worktrees and `git pull` get the team\'s resources only at the next session. '
      + 'Fix the cause, then run `teamai pull` to install it.', { cause: e });
  }

  if (opts.dryRun && result.installed && result.changed) {
    log.info(`Would install or update the teamai git hook (post-checkout, post-merge, post-rewrite) in ${localConfig.projectRoot}`);
  }

  if (!result.installed) log.debug(`git hook: not installed in ${localConfig.projectRoot} (${result.reason})`);
}

/**
 * The line `init` and bootstrap print when the team hooks did not resolve. The
 * reason, naming the file, was already reported by the resolution.
 */
export function describeUnappliedTeamHooks(result: { builtins: BuiltinsOnly }): string {
  switch (result.builtins) {
    case 'with-overrides':
      return 'Team hooks were not installed (see the warning above); the built-in hooks were. '
        + 'Once the team repo is fixed, the next pull installs the team hooks.';
    case 'defaults-where-none':
      return 'Team hooks were not installed: hooks/hooks.yaml in the team repo does not parse, so its built-in '
        + 'hook overrides are unknown, and the built-in hooks were installed with their defaults where none were '
        + 'installed yet. Fix hooks/hooks.yaml in the team repo and push; the next pull then applies both.';
    default: {
      const unhandled: never = result.builtins;

      return String(unhandled);
    }
  }
}
