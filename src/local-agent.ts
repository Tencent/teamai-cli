import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { promisify } from 'node:util';
import fse from 'fs-extra';
import { copyRegularFile, copyRegularTree, openRegularFile, openRegularFileNoLink, readRegularFile, readRegularFileSync } from '@teamai/shared/regular-file';
import { z } from 'zod';
import { log } from '@teamai/shared/log';
import { detachChild, probeBinary } from '@teamai/shared/exec';
import { identityOf, isSameProcess, ProcessIdentitySchema, signalPid } from '@teamai/shared/process-group';
import { parseFrontmatter } from './utils/frontmatter.js';
import {
  ensureDir,
  errnoCode,
  fileHash,
  listDirs,
  listFilesRecursive,
  pruneEmptyDirs,
  pathExists,
  readFileSafe,
  readFileIfExists,
  readJson,
  remove,
  writeFile,
  writeFileAtomic,
  writeJson,
  writeJsonAtomic,
} from './utils/fs.js';
import { RulesHandler, SkillsHandler } from './resources/index.js';
import { isBridgedTeamHookTool } from './bridged-team-hooks.js';
import { injectHooksToAllTools, applyAgentHook, applyBridgedAgentHook, hasBridgedAgentHook, removeAgentHook, removeBridgedAgentHook, isAgentHookSupportedTool, isAgentHookEvent, isCodexTrustGatedTool, trustCodexAgentHook, OPENCLAW_TOOLS, codexTrustPolicy, type CodexTrustPolicy } from './hooks.js';
import { parseHookEvent } from './dashboard-collector.js';
import { resolveHookCwd } from './utils/hook-cwd.js';
import { isInteractive } from './utils/prompt.js';
import { getAgentVersion } from './agent-version.js';
import { getMachineId, deriveInstanceId, deriveLocalAgentId } from './machine-id.js';
import { EXCLUDED_RULE_NAMES } from './builtin-rules.js';
import { getsRulesFromExtension, getsRulesFromSessionHook, ruleStemFromFilename } from './resources/rule-format.js';
import { inlineRulesLocationOf, unreadableConfigOf } from './resources/rules.js';
import { resolveCliEntry, resolveTeamaiEntryScript } from './builtin-hooks.js';
import { assertSafeResourceName } from './utils/path-safety.js';
import { extractSafeZipToDir, MAX_ZIP_BYTES } from './utils/safe-zip.js';
import { grokModelOf, isGrokModelKey, readGrokConfig, setGrokDefault, spliceGrokModel, type GrokConfig, type GrokModel } from './grok-models.js';
import {
  supportsTransport,
  renderJsonEntry,
  isTomlMcp,
  renderTomlMcpBlock,
  entryHash,
  museEntryHash,
  serverNameProblem,
  type McpJsonEntry,
} from './resources/mcp-format.js';
import {
  readJsonDoc,
  isTeamaiBareCopy,
  ownsJsonMcpEntry,
  writeJsonDoc,
  withMcpLock,
  restoreMcpDoc,
  writeCodexAtomic,
  spliceCodexBlock,
  codexServerNames,
  codexBlockIn,
  recordedFileOf,
  sameMcpFile,
  claimedByOtherTools,
  adoptMcpEntriesForOwners,
  deleteEmptiedMcpFile,
  describeMcpLocation,
  loadMcpManifest,
  mcpKeyOf,
  mcpOwnersOf,
  recordedMcpTarget,
  sameMcpPlace,
  logLeftMcpFiles,
  mcpManifestKey,
  mcpRelocated,
  projectMcpLocations,
  resolveMcpTargets,
  saveMcpManifest,
  type McpKey,
  type McpOwners,
  type McpTarget,
} from './mcp-reconcile.js';
import { normalizeAgentType } from './utils/tool-names.js';
import { logHttpRequest, logHttpResponse } from './utils/http-log.js';
import {
  applyInstructionPlan, channelReadiness, deliversInstructionsByHook, holdsInstructionBlocks, instructionHookText, instructionHookTextFor,
  instructionTargetOf, planInstructionFiles, registerOpencodeContext, resolveInstructionTargets,
  retiredFilesOfReached, nativeProjectInstructions,
} from './instruction-targets.js';
import { opencodeV1ClaudeFile } from './resources/opencode-config.js';
import { commandFingerprint, PluginCommandError, pluginReconcileNeedsBackoff, reconcilePlugins, teardownAllPlugins, parseGetConfig, substituteVars, unresolvedPlaceholders, type PluginReconcileResult, type ReconcileDeps, type PluginState } from './plugin-lifecycle.js';
import {
  resolveBaseDir,
  scopedToolPaths,
  applyToolRoots,
  getDataHome,
  isGitExcludeEnabled,
  isUnmigratedDataHome,
  resolveGitExclude,
  resolveToolRootDir,
  CLAUDE_TOOL_ID,
  CODEX_TOOL_ID,
  DEFAULT_CLAUDE_ROOT,
  RELOCATABLE_TOOLS,
  getTokenPath,
  TEAMAI_CLAUDEMD_START,
  TEAMAI_CLAUDEMD_END,
  TEAMAI_RULES_START,
  TEAMAI_RULES_END,
  TEAMAI_TEAM_RULES_START,
  TEAMAI_TEAM_RULES_END,
  TeamaiConfigSchema,
  managedMcpManifestPath,
  managedMcpManifestKey,
  managedMcpWorkspaceId,
  type DashboardEvent,
  type DeliveryTarget,
  type LocalConfig,
  type ManagedMcpManifest,
  type ManagedMcpRecord,
  type McpServerDef,
  type McpTransport,
  type ResourceItem,
  type TeamaiConfig,
} from './types.js';
import { getUserHome } from '@teamai/shared/home';
import { checkoutForRepoAnchor, gitCommonDir, isLiveCheckout, listWorktrees, resolveAnchors } from './utils/git.js';
import {
  ensure as ensureGitExclude, gitExcludeFile, gitTracks, gitUntracked, remove as removeGitExclude, report as reportGitExclude, stateHomeRecord,
  sync as syncGitExclude, type GitExcludeOwner,
} from './git-exclude.js';
import {
  clearGitExcludeFailure, localAgentGitExcludeNotices, noticeGitExclude, recordGitExcludeFailure,
} from './git-exclude-notices.js';
import { blockingEntries, contentHash, deliveredSkillFiles, describeMembersDirLeft, isLink, keepsTrackedCopy, ownsSkillDir } from './resources/delivered-copies.js';
import { skillOrigin, withSkillFrontmatter } from './resources/skills.js';
import { hookSettingsFile, installOf, locate, ownOf, writable, type FilePlace, type Install } from './locate.js';
import { DELIVERED_MODEL_TOOLS, mcpFormatOf, mcpScopeFor, type DeliveredModelTool } from './tool-registry.js';
import { acquireLock, releaseLock } from './update.js';
import { parseJson, JsonValueSchema, type JsonValue, isJsonObject, JsonObjectSchema, type JsonObject } from '@teamai/shared/json';
import { editJsonText, parseJsonAs } from './utils/json.js';
import { parseYaml } from '@teamai/shared/yaml';
import { getHermesConfigPath } from './hermes-config.js';
import { resolveOpenclawConfigPath } from './openclaw-home.js';
import { realHost, toolHome } from './tool-home.js';
import {
  codexContainerHash,
  codexManagedContainer,
  codexProviderBaseUrl,
  codexString,
  hasInlineModelProviders,
  parseCodex,
  renderTeamaiProviderBlock,
  setCodexProviderBlock,
  setTopLevelString,
  teamaiProviderTable,
} from './models/codex-config.js';
import { CODEX_BASE_INSTRUCTIONS } from './models/codex-instructions.js';
import YAML from 'yaml';
import { signalChild } from '@teamai/shared/process-group';

const execFileAsync = promisify(execFile);

const LOCAL_AGENT_DIR = 'local-agent';
const CONFIG_FILE = 'config.json';
const MANIFEST_FILE = 'manifest.json';
const MODEL_MANIFEST_FILE = 'model-manifest.json';
const REPORTER_ERROR_LOG = 'reporter/errors.jsonl';

/**
 * Abort timeout for local-agent network calls.
 *
 * Prevents a fetch from hanging indefinitely when the endpoint is unreachable,
 * which would otherwise keep a socket pending on the event loop and stall the
 * hook subprocess until the host IDE's default hook timeout fires.
 */
const LOCAL_AGENT_FETCH_TIMEOUT_MS = 15_000;

/**
 * Per-fetch timeout to use while running inside a *foreground* hook. Foreground
 * hooks block the host IDE and must finish under its per-event hook timeout
 * (UserPromptSubmit/PostToolUse = 10s). Kept under 5s — and safely below the
 * foreground handler's dispatch budget (LOCAL_AGENT_FG_TIMEOUT_MS = 4.5s) — so a
 * slow/unreachable endpoint fails fast and the whole handler returns before the
 * host aborts it. Healthy endpoints answer in well under a second, so this is
 * invisible in normal use and never degrades the experience.
 */
const LOCAL_AGENT_HOOK_FETCH_TIMEOUT_MS = 3_000;

/**
 * Soft total budget for foreground session-start sync + inline command execution.
 * Kept safely below the 8s handler timeout and 9s hard exit so remaining commands
 * are handed off cleanly to the detached worker instead of being killed mid-flight.
 */
const SESSION_START_SOFT_BUDGET_MS = 5_500;

/** Minimum remaining foreground budget required before starting a network download. */
const MIN_FOREGROUND_DOWNLOAD_BUDGET_MS = 1_500;

/** Active per-fetch timeout; overridden to the hook value inside foreground hooks. */
let activeFetchTimeoutMs = LOCAL_AGENT_FETCH_TIMEOUT_MS;

/** Commands a foreground hook wrote aside; spawned after this process releases the sync lock. */
let deferredApplyFile: string | undefined;

/** Inventory a foreground session-start wrote aside; reported after this process releases the sync lock. */
let deferredInventoryFile: string | undefined;

type LocalAgentScope = 'instance' | 'user' | 'project';

type ResourceKind = 'skills' | 'rules' | 'claudemd';

type CommandResourceKind = 'skill' | 'rule' | 'claudemd';

// Command types recognized but not yet implemented by this reporter. Skipped
// silently (see isUnimplementedCommand) so the suffix logic in commandKind()
// cannot misfire (e.g. uninstall_hook_rule ends in _rule and would otherwise be
// treated as a destructive rule uninstall). uninstall_teamai is NOT here — it
// carries a `cmd` and is executed by runCmdCommand (see executeCommand), so the
// local agent actually uninstalls itself and acks.
// install_hook_rule / uninstall_hook_rule are now implemented (see runHookRuleCommand) and are NOT skipped.
const UNIMPLEMENTED_COMMAND_TYPES = new Set<string>([]);

/** Hook commands this reporter implements (see runHookRuleCommand). Excluded from
 *  the handle_type==='hook' skip so they dispatch instead of being silently dropped. */
const IMPLEMENTED_HOOK_COMMAND_TYPES = new Set<string>(['install_hook_rule', 'uninstall_hook_rule']);

interface WorkspaceBinding {
  projectId: number;
  projectName?: string;
  boundAt: string;
  /** Normalized owning tool (via normalizeAgentType). Optional for back-compat with existing config.json;
   * absent means "not yet attributed". */
  ideType?: string;
}

/**
 * projectName of a workspace that is enrolled (`teamai bind-project` ran in it)
 * but has no ClawPro project yet. Like `__skipped__` it reports project_id 0;
 * only this state prompts for a project. A workspace with no binding entry at
 * all is not enrolled: project skills, rules, and MCP stay out of that
 * directory, while user-level report, sync, and plugins still run. The notice
 * says so once (see unenrolledNotice).
 */
const PENDING_BINDING_NAME = '__pending__';

export interface LocalAgentConfig {
  endpoint: string;
  /** Token for an agent with no entry in `agentTokens` (one set before per-agent tokens). */
  token?: string;
  /**
   * The backend binds an agent access token (`sk-`) to the first agent instance
   * that reports with it, and an instance is one agent type on one machine. So
   * each agent needs its own token: keyed by normalized agent type.
   */
  agentTokens?: Record<string, string>;
  /**
   * @deprecated No longer the id source. local_agent_id is now derived at
   * runtime per detected tool via resolveLocalAgentId(). Kept optional so
   * older config.json files still load without a rewrite.
   */
  localAgentId?: string;
  /** When `teamai local-agent` first set this up; a hand-written file may leave it out. */
  createdAt?: string;
  userGroupId?: number;
  userGroupName?: string;
  workspaceBindings: Record<string, WorkspaceBinding>;
  /** Knot keeps its device runtime and project binding separate from other tools. */
  knotRuntime?: KnotA2aRuntime;
  knotWorkspaceBinding?: { workspace: string; projectId: number };
  /**
   * Optional per-endpoint path overrides. Maps a logical route name to a custom
   * path so a backend that does not use the default `/api/local-agent/*` layout
   * can be pointed at its own routes. Unspecified routes fall back to DEFAULT_ROUTES.
   * Example: { "getConfig": "/api/plugins/config", "sync": "/v2/agent/sync" }
   */
  routes?: Partial<Record<RouteName, string>>;
}

/**
 * Logical names for every backend endpoint the local agent talks to, mapped to
 * their default paths. A deployment can override any of these via config.routes
 * (see LocalAgentConfig.routes) without touching call sites.
 */
export const DEFAULT_ROUTES = {
  projects: '/api/projects/mine',
  report: '/api/local-agent/report',
  sync: '/api/local-agent/sync',
  ack: '/api/local-agent/commands/ack',
  getConfig: '/api/local-agent/get-config',
  pluginReport: '/api/local-agent/plugin-report',
} as const;

export type RouteName = keyof typeof DEFAULT_ROUTES;

interface LocalAgentProject {
  id: number;
  name: string;
  description?: string;
}

interface ManifestResource {
  slug: string;
  version?: string;
  display_name?: string;
  source?: string;
  installed_at: string;
  /**
   * Actual on-disk directory name for skills. Equals the SKILL.md `name:` when
   * it differs from the server slug, else the slug. Used at uninstall time to
   * locate the directory by slug (the manifest key stays the slug).
   */
  dir_name?: string;
  /**
   * The tools this entry was written to (#915). An entry an older CLI wrote
   * has none: it counts as recorded for a tool whose copy equals the installed
   * version or sits under `dir_name`, and gains the field on its next install.
   * For a claudemd entry, the tools the compiled block reached.
   */
  tools?: string[];
}

interface ManifestScope {
  skills: Record<string, ManifestResource>;
  rules: Record<string, ManifestResource>;
  claudemd: Record<string, ManifestResource>;
}

interface LocalAgentManifest {
  scopes: Record<string, ManifestScope>;
}

interface LocalAgentCommand {
  id: number;
  type?: string;
  scope?: string;
  workspace_path?: string;
  download_url?: string;
  skill_slug?: string;
  skill_version?: string;
  rule_slug?: string;
  rule_version?: string;
  rule_type?: string;
  handle_type?: string;
  claudemd_slug?: string;
  claudemd_version?: string;
  resource_slug?: string;
  resource_version?: string;
  slug?: string;
  name?: string;
  version?: string;
  display_name?: string;
  cmd?: string;
  event?: string;
  matcher?: string;
  timeout?: number;
  mcp_config?: {
    transport: string;
    url?: string;
    headers?: Record<string, string>;
    command?: string;
    args?: string[];
    env?: Record<string, string>;
    timeout?: number;
    requires?: string[];
  };
}

type ModelConfigTool = DeliveredModelTool;

type CodexModelTool = 'codex' | 'codex-internal' | 'tcodex';

type DeliveredModelRecordTool = ModelConfigTool | CodexModelTool;

// SAFETY: DELIVERED_MODEL_TOOLS holds exactly the DeliveredModelTool ids; zod only needs the non-empty tuple type.
const ModelConfigToolSchema = z.enum(DELIVERED_MODEL_TOOLS as [ModelConfigTool, ...ModelConfigTool[]]);

const DeliveredModelRecordToolSchema = z.union([
  ModelConfigToolSchema,
  z.literal('codex-internal'),
  z.literal('tcodex'),
]);

/** The provider container every delivered candidate shares, checked before use. */
const MANAGED_PROVIDER = 'teamai';

/** The DSH credential-store reference the managed provider names. */
const DSH_CREDENTIAL_REF = 'TEAMAI_MODEL_API_KEY';

export type ModelDeliveryCommit = (record: ModelDeliveryRecord) => Promise<void>;

type FileRecord = ModelDeliveryRecord['files'][string];

type EntryRecord = FileRecord['entries'];

type CredentialRecord = NonNullable<ModelDeliveryRecord['credentials']>[string];

const DSH_LLM_ROW_ID = 'llm-pi-ai';
const DSH_LLM_ROW_NAME = '@deepseek-ai/dsh-llm-pi-ai';
const DSH_BASE_BUNDLE = '@deepseek-ai/dsh-base';

/** The provider fields teamai authors; any other provider key is the member's. */
const OPENCLAW_CONTAINER_KEYS = ['api', 'apiKey', 'baseUrl'];
const HERMES_CONTAINER_KEYS = ['api', 'api_key', 'discover_models', 'transport'];
const DSH_CONTAINER_KEYS = ['api', 'apiKeyEnv', 'baseURL'];

const ModelDeliveryEntryRecordSchema = z.object({
  provider: z.string().min(1),
  name: z.string().optional(),
  hash: z.string().min(1),
}).catchall(JsonValueSchema);

const CodexTopLevelBackupSchema = z.object({
  model: z.string().nullable(),
  model_provider: z.string().nullable(),
  model_catalog_json: z.string().nullable(),
});

const CodexTopLevelRecordSchema = z.object({
  owned: z.boolean(),
  previous: CodexTopLevelBackupSchema.optional(),
  writtenHashes: z.record(z.string(), z.string()).optional(),
});

const ModelDeliveryFileRecordSchema = z.object({
  agent: ModelConfigToolSchema,
  provider: z.string().min(1),
  entries: z.record(z.string(), ModelDeliveryEntryRecordSchema),
  /** Hash of the provider fields teamai authored, excluding models; absence means unproven ownership. */
  containerHash: z.string().min(1).optional(),
  /** The DSH llm-pi-ai row did not exist before teamai wrote it. */
  rowCreated: z.boolean().optional(),
  /** The DSH llm-pi-ai row already carried a config before teamai wrote it. */
  rowHadConfig: z.boolean().optional(),
  /** Grok: the `[models] default` teamai set; any other value there is the member's choice. */
  defaultModel: z.string().min(1).optional(),
  /** Codex candidate file named by `model_catalog_json`. */
  catalogFile: z.string().optional(),
  /** Whether teamai owns Codex's top-level model selection, and what it replaced. */
  codexTopLevel: CodexTopLevelRecordSchema.optional(),
}).catchall(JsonValueSchema);

const ModelDeliveryCredentialRecordSchema = z.object({
  ref: z.string().min(1),
  hash: z.string().min(1),
  created: z.boolean().optional(),
  /** False when the same-named reference already existed, so cleanup leaves it alone. */
  refOwned: z.boolean().optional(),
}).catchall(JsonValueSchema);

/** teamai's record of the delivered model files it wrote; no secret is stored here. */
export const ModelDeliveryRecordSchema = z.object({
  version: z.literal(1),
  files: z.record(z.string(), ModelDeliveryFileRecordSchema),
  credentials: z.record(z.string(), ModelDeliveryCredentialRecordSchema).optional(),
}).catchall(JsonValueSchema);

export type ModelDeliveryRecord = z.infer<typeof ModelDeliveryRecordSchema>;

export interface DeliveredModel {
  provider: string;
  model_id: string;
  name: string;
  base_url: string;
  api_key: string;
  max_tokens?: number;
  context_window?: number;
  input_types?: string[];
  /** Catalog protocol. Absent on commands from an older control plane. */
  model_type?: 'openai-completions' | 'openai-responses' | 'anthropic-messages';
}

interface BuddyModelManifest {
  codebuddy?: Record<string, string>;
  workbuddy?: Record<string, string>;
  providersByAgent?: Record<string, Record<string, string>>;
  /** Project scope: teamai created the project's models file, so it deletes it once nothing is left in it (#915). */
  createdModelsFile?: boolean;
}

interface ModelConfigManifest extends BuddyModelManifest {
  claudeEnv?: Record<string, string>;
  /**
   * model_id → provider for every model this reporter has applied. Claude
   * stores its gateway as plain ANTHROPIC_* env vars that carry no provider,
   * so this is the only way to report back the provider the server sent.
   */
  providers?: Record<string, string>;
  workspaceModels?: Record<string, BuddyModelManifest>;
  deliveredModels?: Partial<Record<DeliveredModelRecordTool, ModelDeliveryRecord>>;
}

const ManagedModelIdsSchema = z.record(z.string(), z.string());

const BuddyModelManifestSchema = z.looseObject({
  codebuddy: ManagedModelIdsSchema.optional(),
  workbuddy: ManagedModelIdsSchema.optional(),
  providersByAgent: z.record(z.string(), ManagedModelIdsSchema).optional(),
  createdModelsFile: z.boolean().optional(),
});

/** teamai's model record, `model-manifest.json`; unknown keys are kept for a newer version. */
const ModelConfigManifestSchema = BuddyModelManifestSchema.extend({
  claudeEnv: ManagedModelIdsSchema.optional(),
  providers: ManagedModelIdsSchema.optional(),
  workspaceModels: z.record(z.string(), BuddyModelManifestSchema).optional(),
  deliveredModels: z.partialRecord(DeliveredModelRecordToolSchema, ModelDeliveryRecordSchema).optional(),
}) satisfies z.ZodType<ModelConfigManifest>;

type ModelAgentKind = 'codebuddy' | 'workbuddy' | 'claude' | ModelConfigTool;

type BuddyAgentKind = 'codebuddy' | 'workbuddy';

/** A string field of a file another tool owns, absent when it holds anything else. */
const OptionalText = z.string().optional().catch(undefined);

/** The SKILL.md frontmatter fields the local agent reads. */
const SkillFrontmatterSchema = z.object({ name: OptionalText, version: JsonValueSchema.optional().catch(undefined) });

/** The fields of a failed `execFile` the local agent reports; each is absent when it holds something else. */
const ExecFailureSchema = z.object({
  stderr: OptionalText,
  message: OptionalText,
  killed: z.boolean().optional().catch(undefined),
  code: OptionalText,
});

/** The message of a caught error; a thrown non-Error reads as its string form. */
function messageOf(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

function codexModelTool(tool: string | undefined): CodexModelTool {
  return tool === 'codex-internal' || tool === 'tcodex' ? tool : 'codex';
}

function isCodexModelTool(tool: string): tool is CodexModelTool {
  return codexModelTool(tool) === tool;
}

function modelAgentKind(tool: string | undefined): ModelAgentKind | undefined {
  // codex-internal and tcodex report as codex, but each keeps its own Codex home.
  const normalized = normalizeAgentType(tool ?? '');

  if (normalized === 'codex') return 'codex';

  if (normalized === 'codebuddy' || normalized === 'codebuddy-internal') return 'codebuddy';

  if (normalized === 'workbuddy') return 'workbuddy';

  if (normalized === 'claude') return 'claude';

  if (normalized === 'openclaw' || normalized === 'hermes' || normalized === 'dsh' || normalized === 'grok') return normalized;

  return undefined;
}

/**
 * Whether a sync command is recognized-but-unimplemented and must be skipped
 * before dispatch. Matches both the known unimplemented type strings and any
 * hook command (handle_type === 'hook'), so a future hook `type` outside
 * UNIMPLEMENTED_COMMAND_TYPES still skips silently instead of falling through
 * to commandKind() and being acked as a failure.
 */
function isUnimplementedCommand(command: LocalAgentCommand): boolean {
  const type = command.type ?? '';

  if (IMPLEMENTED_HOOK_COMMAND_TYPES.has(type)) return false;

  return UNIMPLEMENTED_COMMAND_TYPES.has(type) || command.handle_type === 'hook';
}

interface LocalAgentContext {
  cwd?: string;
  tool?: string;
  status?: string;
  event?: DashboardEvent;
  knotAgentId?: string;
}

function getTeamaiHomePath(): string {
  return path.join(getUserHome(), '.teamai');
}

function getLocalAgentHome(): string {
  return path.join(getTeamaiHomePath(), LOCAL_AGENT_DIR);
}

function localAgentLockPath(): string {
  // Source cleanup removes the local-agent directory's contents, so keep its lock outside it.
  return path.join(getTeamaiHomePath(), '.local-agent-sync-lock');
}

/** Set on a command a sync runs while it holds the lock: the pid of that sync. */
const LOCK_HOLDER_ENV = 'TEAMAI_LOCAL_AGENT_LOCK_HOLDER';

/** Whether this process runs as a command of the sync that holds the lock, so holds it too. */
async function holdsParentLocalAgentLock(): Promise<boolean> {
  if (process.env[LOCK_HOLDER_ENV] !== String(process.ppid)) return false;

  return (await readJson<{ pid?: number }>(localAgentLockPath()))?.pid === process.ppid;
}

async function acquireLocalAgentLock(waitMs = 0): Promise<boolean> {
  if (await acquireLock(localAgentLockPath())) return true;
  const deadline = Date.now() + waitMs;

  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 100));

    if (await acquireLock(localAgentLockPath())) return true;
  }

  return false;
}

function getConfigPath(): string {
  return path.join(getLocalAgentHome(), CONFIG_FILE);
}

function getHermesA2aOwnerPath(): string {
  return path.join(getLocalAgentHome(), 'hermes-a2a-owner.json');
}

function getManifestPath(): string {
  return path.join(getLocalAgentHome(), MANIFEST_FILE);
}

function getModelManifestPath(): string {
  return path.join(getLocalAgentHome(), MODEL_MANIFEST_FILE);
}

function getErrorLogPath(): string {
  return path.join(getTeamaiHomePath(), REPORTER_ERROR_LOG);
}

function compileClaudemdBlock(contents: string[]): string | null {
  const parts = contents.flatMap((content) => {
    const trimmed = content.trim();

    return trimmed ? [trimmed] : [];
  });

  if (parts.length === 0) return null;

  return [
    TEAMAI_CLAUDEMD_START,
    '<!-- DO NOT EDIT: This section is auto-managed by teamai -->',
    '',
    parts.join('\n\n'),
    '',
    TEAMAI_CLAUDEMD_END,
  ].join('\n');
}

function normalizeEndpoint(endpoint: string): string {
  return endpoint.trim().replace(/\/+$/, '');
}

/**
 * Only an http(s) URL can be a teamai endpoint. Anything else would be stored
 * and reported as configured, then fail on every report and sync.
 */
export function assertHttpEndpoint(endpoint: string): void {
  let parsed: URL;

  try {
    parsed = new URL(endpoint.trim());
  } catch {
    throw new Error(`Endpoint must be an http(s) URL: ${endpoint}`);
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Endpoint must be an http(s) URL: ${endpoint}`);
  }
}

/** Normalize a route override so it is a leading-slash path (endpoint has no trailing slash). */
function normalizeRoute(route: string): string {
  const trimmed = route.trim();

  return trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
}

/**
 * Resolve a logical route name to its path, applying config.routes overrides
 * over DEFAULT_ROUTES. A blank/whitespace override is ignored (falls back to default).
 */
export function resolveRoute(config: Pick<LocalAgentConfig, 'routes'>, name: RouteName): string {
  const override = config.routes?.[name];

  if (override && override.trim()) return normalizeRoute(override);

  return DEFAULT_ROUTES[name];
}

/**
 * Resolve the per-tool install directory that seeds the local_agent_id hash.
 *
 * This must match the historical status-report convention — `~/.<tool>` — so that a
 * machine upgrading from the status-report era keeps the same id instead of
 * drifting. It is derived from the same toolPaths map buildReportPayload uses:
 * `~/<dirname(skills)>` (e.g. `.codebuddy/skills` → `~/.codebuddy`). Unknown
 * tools fall back to `~/.<tool>`, still deterministic and distinct per tool.
 * Note: install_path only feeds the local hash — it never leaves the machine.
 */
function resolveAgentInstallPath(agentType: string): string {
  const home = getUserHome();
  const skillsRel = createLocalAgentTeamConfig('').toolPaths[agentType]?.skills;
  const rel = skillsRel ? path.dirname(skillsRel) : `.${agentType}`;

  return path.join(home, rel);
}

/**
 * Resolve the local_agent_id for the current invocation.
 *
 * Deterministic per (detected tool + machine + install dir) — same tool on the
 * same machine always yields the same id, so the backend sees a stable agent
 * instead of a fresh random one every hook fire. The tool is auto-detected from
 * the hook's --tool flag (context.tool); different tools (claude / codebuddy /
 * workbuddy) get different ids because agent_type AND the per-tool install dir
 * (~/.<tool>) both feed the hash. install_path uses the tool's own dir (not the
 * teamai home) to stay byte-for-byte identical to the historical status-report
 * derivation, avoiding an id change on upgrade. TEAMAI_LOCAL_AGENT_ID still
 * overrides for explicit pinning.
 */
function resolveLocalAgentId(context: LocalAgentContext): string {
  const envOverride = process.env.TEAMAI_LOCAL_AGENT_ID;

  if (envOverride) return envOverride;
  const agentType = context.tool ?? 'workbuddy';

  const installPath = agentType === 'knot' && context.knotAgentId
    ? path.join(resolveAgentInstallPath(agentType), context.knotAgentId)
    : resolveAgentInstallPath(agentType);

  return deriveLocalAgentId(agentType, getMachineId(), installPath);
}

/**
 * Detect whether we are running inside a CloudStudio container sandbox.
 *
 * WorkBuddy can spawn a CloudStudio Linux container that runs its own teamai
 * hooks. That container has a different machine_id than the macOS host, so it
 * derives a second local_agent_id and reports a duplicate agent card. Both
 * signals below are absent on a normal Linux user machine, so this never
 * suppresses reporting for legitimate standalone Linux users.
 */
function isCloudStudioSandbox(): boolean {
  if (process.env.X_IDE_IS_CLOUDSTUDIO === 'TRUE') return true;

  try {
    return fs.existsSync('/var/run/cloudstudio');
  } catch {
    return false;
  }
}

/**
 * Build the unified log tag for local-agent debug output: `[<id6>] [<tool>]` —
 * the last 6 chars of the derived agent id plus the agent name (tool), so every
 * line (HTTP request/response, report/sync, command ack) reads the same way.
 */
function localAgentTag(context: LocalAgentContext): string {
  const tool = context.tool ?? 'workbuddy';

  return `[${resolveLocalAgentId(context).slice(-6)}] [${tool}]`;
}

function scopeKey(scope: LocalAgentScope, workspacePath?: string): string {
  return scope === 'project' ? `project:${workspacePath ?? ''}` : scope;
}

function emptyManifestScope(): ManifestScope {
  return { skills: {}, rules: {}, claudemd: {} };
}

/** A manifest scope as a JSON object; a hand edit can leave one null. */
const ManifestScopeObjectSchema = z.looseObject({});

async function loadManifest(): Promise<LocalAgentManifest> {
  const manifest = await readJson<LocalAgentManifest>(getManifestPath());

  if (!manifest) return { scopes: {} };
  // A scope that is not an object records nothing to update or remove; the others stay as written.
  const scopes = Object.entries(manifest.scopes ?? {}).filter(([, scope]) => ManifestScopeObjectSchema.safeParse(scope).success);

  return { ...manifest, scopes: Object.fromEntries(scopes) };
}

async function saveManifest(manifest: LocalAgentManifest): Promise<void> {
  await writeJson(getManifestPath(), manifest);
}

/** One HTTP-source agent hook recorded locally so teardown can find & remove it
 *  across all formats (codex has no in-file marker, so its command is stored). */
interface AgentHookRecord {
  tool: string;
  event: string;
  command: string;
  matcher?: string;
  timeout?: number;
}

/** slug → record. Kept separate from the resource manifest and from the team
 *  managed-hooks.json so a team pull never treats agent hooks as stale. */
type AgentHookManifest = Record<string, AgentHookRecord>;

function getAgentHookManifestPath(): string {
  return path.join(getLocalAgentHome(), 'agent-hooks.json');
}

async function loadAgentHookManifest(): Promise<AgentHookManifest> {
  const data = await readJson<AgentHookManifest>(getAgentHookManifestPath());

  // A file that holds no JSON object or array reads as empty, as it always has.
  return data instanceof Object ? data : {};
}

async function saveAgentHookManifest(manifest: AgentHookManifest): Promise<void> {
  await writeJsonAtomic(getAgentHookManifestPath(), manifest);
}

/**
 * The member's per-machine tool roots, from the teamai config that governs this
 * directory: the project one when there is one, else the user-scope one.
 *
 * The local agent carries no LocalConfig — it addresses tool roots under $HOME
 * directly — but it writes the same files `teamai pull` does, so a root the
 * member relocated (CLAUDE_CONFIG_DIR, recorded by `teamai init`) has to reach
 * them too. No config, or no entry, leaves the paths exactly as they were.
 */
async function memberToolRoots(workspacePath?: string): Promise<Record<string, string> | undefined> {
  const { resolveMemberToolRoots } = await import('./config.js');

  return resolveMemberToolRoots(workspacePath ?? process.cwd());
}

/** Claude Code's user root on this machine, honoring a relocated CLAUDE_CONFIG_DIR. */
async function claudeUserRoot(): Promise<string> {
  return resolveToolRootDir(CLAUDE_TOOL_ID, DEFAULT_CLAUDE_ROOT, await memberToolRoots());
}

/** Codex's user root: CODEX_HOME, else recorded root, else ~/.codex. Variants stay in their own home. */
async function codexUserRoot(tool: CodexModelTool = 'codex'): Promise<string> {
  if (tool === 'codex-internal' || tool === 'tcodex') return path.join(getUserHome(), `.${tool}`);

  const { envVar, defaultRoot } = RELOCATABLE_TOOLS[CODEX_TOOL_ID];
  const fromEnv = envVar ? process.env[envVar]?.trim() : undefined;

  if (fromEnv) return fromEnv;

  return resolveToolRootDir(CODEX_TOOL_ID, defaultRoot, await memberToolRoots());
}

/**
 * The settings files an agent hook for `tool` can sit in, absolute: first the
 * user-scope file `teamai pull` writes and the tool reads, in its home a
 * recorded or env move relocates, then the project-scope path that versions
 * before #1220 wrote under $HOME, and the default home's file, when they
 * differ. Installs write the first; removals clear them all.
 */
async function agentHookSettingsPaths(config: LocalAgentConfig | null, tool: string): Promise<string[]> {
  // Hook cleanup also runs after the source configuration has been cleared.
  const teamConfig = createLocalAgentTeamConfig(config?.endpoint ?? 'local-agent');
  const toolRoots = await memberToolRoots();
  const settings = scopedToolPaths(teamConfig, { scope: 'user', toolRoots })[tool]?.settings;

  if (!settings) {
    throw new Error(`unsupported tool: ${tool} (no settings path)`);
  }

  const legacy = applyToolRoots(teamConfig.toolPaths, toolRoots)[tool]?.settings;
  const home = getUserHome();

  return [...new Set([hookSettingsFile(tool, home, settings), ...[settings, legacy ?? settings].map((rel) => path.join(home, rel))])];
}

async function memberCodexTrust(): Promise<CodexTrustPolicy> {
  const { loadLocalConfig, loadMemberSettings } = await import('./config.js');
  // oxlint-disable-next-line teamai/config-load-options -- Codex trust reconciliation retains normal config migration and has no preview option
  const local = await loadLocalConfig();
  const settings = local?.scope === 'user' ? local : { ...(await loadMemberSettings()), ...local };

  return codexTrustPolicy(settings);
}

/** The member turned off teamai's Codex trust writes (`codexTrustEnabled: false`). */
async function codexTrustDisabled(): Promise<boolean> {
  const { loadLocalConfig, loadMemberSettings } = await import('./config.js');
  // oxlint-disable-next-line teamai/config-load-options -- Codex trust reconciliation retains normal config migration and has no preview option
  const local = await loadLocalConfig();
  const settings = local?.scope === 'user' ? local : { ...(await loadMemberSettings()), ...local };

  return settings.codexTrustEnabled === false;
}

function agentHookCodexTrust(disabled: boolean, settingsPath: string): CodexTrustPolicy {
  return disabled ? { kind: 'disabled' } : { kind: 'enabled', codexHome: path.dirname(settingsPath) };
}

/**
 * Remove an installed agent hook from where its tool keeps it, and from the
 * file an earlier release generated for an adapter tool (a Hermes entry, an
 * OpenClaw-family hook, an OpenCode plugin, a Pi extension).
 */
async function removeInstalledAgentHook(config: LocalAgentConfig | null, slug: string, rec: AgentHookRecord): Promise<void> {
  if (isBridgedTeamHookTool(rec.tool)) await removeBridgedAgentHook(rec.tool, slug);
  else if (!OPENCLAW_TOOLS.has(rec.tool)) await removeSettingsAgentHook(config, rec.tool, { slug, command: rec.command });

  if (rec.tool === 'hermes') {
    const { removeHermesAgentHook } = await import('./hermes-hooks.js');
    await removeHermesAgentHook({ slug, event: rec.event, command: rec.command });
  } else if (OPENCLAW_TOOLS.has(rec.tool)) {
    const { removeOpenClawAgentHook } = await import('./openclaw-hooks.js');
    await removeOpenClawAgentHook({ slug, tool: rec.tool });
  } else if (rec.tool === 'opencode') {
    const { removeOpencodeAgentHook } = await import('./opencode-hooks.js');
    await removeOpencodeAgentHook({ slug, baseDir: getUserHome(), scope: 'user' });
  } else if (rec.tool === 'pi') {
    const { removePiAgentHook } = await import('./pi-hooks.js');
    await removePiAgentHook(slug);
  }
}

/** Remove a settings-file agent hook from every file it can sit in. */
/**
 * Move each agent hook an earlier release wrote in a bridged tool's own format
 * (a Hermes config entry, an OpenClaw handler, an OpenCode plugin, a Pi
 * extension) into the tool's bridged file, where it blocks and matches as in
 * Claude Code. The server sends no install again for a hook already in place.
 */
async function moveAgentHooksToBridge(config: LocalAgentConfig): Promise<void> {
  for (const [slug, rec] of Object.entries(await loadAgentHookManifest())) {
    if (!isBridgedTeamHookTool(rec.tool) || await hasBridgedAgentHook(rec.tool, slug)) continue;

    try {
      await removeInstalledAgentHook(config, slug, rec);
      await applyBridgedAgentHook(rec.tool, { slug, event: rec.event, command: rec.command, matcher: rec.matcher, timeout: rec.timeout ?? 10 });
    } catch (e) {
      log.warn(`Could not move agent hook ${slug} for ${rec.tool} to teamai's hook bridge: ${e instanceof Error ? e.message : String(e)}. The next session tries again.`);
    }
  }
}

async function removeSettingsAgentHook(
  config: LocalAgentConfig | null,
  tool: string,
  opts: { slug: string; command?: string },
): Promise<void> {
  const disabled = await codexTrustDisabled();

  for (const settingsPath of await agentHookSettingsPaths(config, tool)) {
    await removeAgentHook(settingsPath, tool, opts, agentHookCodexTrust(disabled, settingsPath));
  }
}

function getPluginStatePath(): string {
  return path.join(getLocalAgentHome(), 'plugins.json');
}

type LocalAgentPluginState = PluginState & { a2a?: A2aPluginRuntime };

async function readPluginState(): Promise<Record<string, LocalAgentPluginState>> {
  return (await readJson<Record<string, LocalAgentPluginState>>(getPluginStatePath())) ?? {};
}

/**
 * Atomically mutate the plugin-state file under an exclusive lock. If the lock
 * cannot be acquired within the timeout, throws (the caller skips this cycle
 * rather than writing without the lock — reconcile is throttled, so skipping is safe).
 */
async function withPluginStateLock(mutate: (m: Record<string, LocalAgentPluginState>) => void): Promise<void> {
  const statePath = getPluginStatePath();
  const lockPath = `${statePath}.lock`;
  await ensureDir(path.dirname(lockPath));
  const deadline = Date.now() + 5000;
  let acquired = false;

  while (Date.now() <= deadline) {
    try { const fd = await fs.promises.open(lockPath, 'wx'); await fd.close(); acquired = true; break; }
    catch (e) {
      if (!(e instanceof Error && 'code' in e && e.code === 'EEXIST')) throw e;

      try {
        const st = await fs.promises.stat(lockPath);

        if (Date.now() - st.mtimeMs > 30_000) { await fs.promises.rm(lockPath, { force: true }); continue; }
      } catch { /* lock vanished */ }

      await new Promise((r) => setTimeout(r, 50));
    }
  }

  if (!acquired) throw new Error('could not acquire plugin-state lock');

  try {
    const m = await readPluginState();
    mutate(m);
    await writeJsonAtomic(statePath, m);
  } finally {
    await fs.promises.rm(lockPath, { force: true });
  }
}

function getManifestScope(
  manifest: LocalAgentManifest,
  scope: LocalAgentScope,
  workspacePath?: string,
): ManifestScope {
  const key = scopeKey(scope, workspacePath);
  manifest.scopes[key] ??= emptyManifestScope();

  return manifest.scopes[key];
}

/**
 * Canonicalize a workspace path to its physical on-disk form via realpath.
 * On case-insensitive filesystems (macOS) this collapses casing variants of the
 * same physical directory to one identity; it also resolves symlinks. Falls back
 * to the resolved absolute path when the target does not exist (dead binding) or
 * realpath fails for any other reason.
 */
async function canonicalizeWorkspacePath(value: string): Promise<string> {
  const absolute = path.resolve(value);

  try {
    return await fs.promises.realpath(absolute);
  } catch {
    return absolute;
  }
}

function mergeWorkspaceBindings(
  existing: WorkspaceBinding | undefined,
  incoming: WorkspaceBinding,
  canonicalKey: string,
): WorkspaceBinding {
  if (!existing) return incoming;
  // pick base = whichever has a non-zero projectId; prefer existing on tie
  const existingReal = existing.projectId !== 0;
  const incomingReal = incoming.projectId !== 0;

  if (existingReal && incomingReal && existing.projectId !== incoming.projectId) {
    log.warn(
      `local-agent: workspace ${canonicalKey} has conflicting project bindings ` +
        `(${existing.projectId} vs ${incoming.projectId}); keeping ${existing.projectId}`,
    );
  }

  const base = existingReal || !incomingReal ? { ...existing } : { ...incoming };

  // A physical workspace tracks one owning tool (same single-owner model as
  // stampWorkspaceTool). Only backfill ideType when the base lacks one; if two
  // aliases were stamped by different tools, the base's ideType wins — the
  // other tool re-stamps itself on its next report from the canonical path.
  if (!base.ideType) base.ideType = existing.ideType ?? incoming.ideType;

  return base;
}

/** A string map of config.json: an entry that is not text is left out. */
const TextMapSchema = z.record(z.string(), JsonValueSchema).transform((map) => Object.fromEntries(
  Object.entries(map).flatMap(([key, value]): Array<[string, string]> => {
    const text = z.string().safeParse(value);

    return text.success ? [[key, text.data]] : [];
  })));

const A2aRuntimePathSchema = z.string().max(512).refine((value) => path.isAbsolute(value) && !/[\0\r\n]/.test(value));

const KnotA2aRuntimeSchema = z.strictObject({
  agentId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
  workspace: A2aRuntimePathSchema,
});

/**
 * config.json as teamai reads it. A person edits it too (`routes` is set by
 * hand only), so a field of another type reads as absent and a map entry that
 * is not text is left out; the workspace bindings stay as written for the load
 * to read one by one. Unknown keys are kept for the write back, after the
 * known ones, which are listed in the order teamai writes them.
 */
const StoredLocalAgentConfigSchema = z.looseObject({
  endpoint: z.string(),
  token: OptionalText,
  agentTokens: TextMapSchema.optional().catch(undefined),
  localAgentId: OptionalText,
  createdAt: OptionalText,
  workspaceBindings: z.record(z.string(), JsonValueSchema).catch({}),
  knotRuntime: KnotA2aRuntimeSchema.optional().catch(undefined),
  knotWorkspaceBinding: z.object({ workspace: z.string(), projectId: z.number().int().positive() }).optional().catch(undefined),
  userGroupId: z.number().optional().catch(undefined),
  userGroupName: OptionalText,
  routes: TextMapSchema.optional().catch(undefined),
});

/** A workspace binding of config.json; one whose projectId is not a number binds nothing. */
const WorkspaceBindingSchema = z.looseObject({
  projectId: z.number(),
  projectName: OptionalText,
  boundAt: z.string().catch(''),
  ideType: OptionalText,
});

/**
 * The config a config.json value stores, or null when it names no endpoint,
 * with the paths of the legacy group-based bindings (groupId without
 * projectId) it leaves out.
 */
function storedLocalAgentConfig(json: JsonValue | undefined): { config: LocalAgentConfig; removedLegacyPaths: string[] } | null {
  const stored = StoredLocalAgentConfigSchema.safeParse(json);

  if (!stored.success || !stored.data.endpoint) return null;
  const removedLegacyPaths: string[] = [];
  const workspaceBindings: Record<string, WorkspaceBinding> = {};

  for (const [wsPath, raw] of Object.entries(stored.data.workspaceBindings)) {
    const binding = WorkspaceBindingSchema.safeParse(raw);

    if (binding.success) {
      workspaceBindings[wsPath] = binding.data;
    } else if (isJsonObject(raw) && 'groupId' in raw && !('projectId' in raw)) {
      removedLegacyPaths.push(wsPath);
    }
  }

  return { config: { ...stored.data, endpoint: normalizeEndpoint(stored.data.endpoint), workspaceBindings }, removedLegacyPaths };
}

/** `envFallback: false` reads only what is stored: config.json or a legacy config.yaml. */
export async function loadLocalAgentConfig(
  options: { dryRun?: boolean; envFallback?: boolean } = {},
): Promise<LocalAgentConfig | null> {
  const fileConfig = await readJson<JsonValue>(getConfigPath());

  // A removed source must not reconnect through legacy config or environment fallback.
  if (isJsonObject(fileConfig) && fileConfig.disabled === true) return null;

  const stored = storedLocalAgentConfig(fileConfig);

  if (stored) {
    // Migrate: the legacy group-based bindings are cleared.
    const { config, removedLegacyPaths } = stored;

    if (removedLegacyPaths.length > 0 && options.dryRun) {
      log.info(`[dry-run] Would remove ${removedLegacyPaths.length} legacy group-based workspace binding(s).`);
    } else if (removedLegacyPaths.length > 0) {
      log.warn(
        `Removed ${removedLegacyPaths.length} legacy group-based workspace binding(s); ` +
          `you will be prompted to re-bind on the next session.`,
      );

      try {
        await saveLocalAgentConfig(config);
      } catch (e) {
        log.debug(`local-agent: failed to persist binding cleanup: ${messageOf(e)}`);
      }
    }

    // Migrate: canonicalize binding keys to their physical on-disk path so
    // case-only / symlink aliases of the same workspace collapse to one entry.
    const migrated: Record<string, WorkspaceBinding> = {};
    let migrationChanged = false;

    for (const [wsPath, binding] of Object.entries(config.workspaceBindings)) {
      const canonicalKey = await canonicalizeWorkspacePath(wsPath);

      if (canonicalKey !== wsPath) migrationChanged = true;

      if (migrated[canonicalKey]) migrationChanged = true;
      migrated[canonicalKey] = mergeWorkspaceBindings(migrated[canonicalKey], binding, canonicalKey);
    }

    config.workspaceBindings = migrated;

    if (migrationChanged && !options.dryRun) {
      await saveLocalAgentConfig(config);
    }

    return config;
  }

  // Backfill: if config.json is missing but a legacy ~/.teamai/config.yaml has
  // an HTTP team repo, auto-create config.json so v0.17.x upgraders keep capability.
  const { loadLocalConfig } = await import('./config.js');
  const { resolveApiKey } = await import('./api-key.js');
  // Under `dryRun` the migrations above and this backfill stay in memory: nothing is written.
  const legacy = await loadLocalConfig(options);

  if (legacy?.repo?.kind === 'http' && legacy.repo.url) {
    const endpoint = normalizeEndpoint(legacy.repo.url);
    const token = resolveApiKey() ?? undefined;

    const backfilled: LocalAgentConfig = {
      endpoint,
      token,
      createdAt: new Date().toISOString(),
      workspaceBindings: {},
    };

    if (options.dryRun) return backfilled;

    try {
      await saveLocalAgentConfig(backfilled);
      log.debug('local-agent: backfilled config.json from legacy ~/.teamai/config.yaml (http repo)');
    } catch (e) {
      log.debug(`local-agent: backfill persist failed, using in-memory config: ${messageOf(e)}`);
    }

    return backfilled;
  }

  if (options.envFallback === false) return null;

  const envEndpoint =
    process.env.TEAMAI_HTTP_ENDPOINT ??
    process.env.TEAMAI_ENDPOINT ??
    process.env.TEAMAI_API_BASE_URL;

  if (!envEndpoint) return null;

  return {
    endpoint: normalizeEndpoint(envEndpoint),
    token: process.env.TEAMAI_API_TOKEN ?? process.env.TEAMAI_TOKEN,
    createdAt: new Date().toISOString(),
    workspaceBindings: {},
  };
}

async function saveLocalAgentConfig(config: LocalAgentConfig): Promise<void> {
  await writeJsonAtomic(getConfigPath(), {
    ...config,
    endpoint: normalizeEndpoint(config.endpoint),
    workspaceBindings: config.workspaceBindings ?? {},
  });
}

function createLocalAgentTeamConfig(endpoint: string): TeamaiConfig {
  return TeamaiConfigSchema.parse({
    team: 'local-agent',
    repo: endpoint,
    description: 'HTTP local agent resource cache',
  });
}

/**
 * Whether the member keeps what teamai delivers into `workspacePath` out of
 * git (#915): the resolved flag of the config governing it, its project's,
 * else the user scope's. Unknown when that config, or the git-mode team's
 * teamai.yaml with no override in the config, cannot be read: `cause` says
 * which, `fix` what to do (`resolveGitExclude`).
 */
async function gitExcludeEnabledFor(workspacePath: string): Promise<boolean | { cause: string; fix: string }> {
  const { loadTeamConfig, resolveConfigForDir } = await import('./config.js');
  let unreadable: { cause: string; fix: string } | undefined;

  const config = await resolveConfigForDir(workspacePath, (configPath, error) => {
    unreadable = { cause: `teamai could not read ${configPath} (${error})`, fix: `Fix ${configPath}` };
  });

  if (unreadable) return unreadable;

  if (!config) return false;
  const enabled = resolveGitExclude(config, await loadTeamConfig(config.repo.localPath, config));

  if (enabled !== undefined) return enabled;
  const override = isUnmigratedDataHome(config) ? '' : `, or set \`gitExcludeEnabled\` in ${path.join(getDataHome(config), 'config.yaml')}`;

  return {
    cause: `teamai could not read sharing.gitExclude from the team's teamai.yaml (${path.join(config.repo.localPath, 'teamai.yaml')})`,
    fix: `Fix or restore teamai.yaml in the team repository${override}`,
  };
}

/**
 * The resource cache's team config for one install, carrying the workspace's
 * git exclude flag so every writer and the instruction targets read the same
 * value (#915). While the flag is unknown nothing is written: either value
 * could move a file the other placed. `change` names what was refused
 * ("install <slug>", "uninstall <slug>").
 */
async function localAgentTeamConfig(endpoint: string, scope: LocalAgentScope, workspacePath: string | undefined, change: string): Promise<TeamaiConfig> {
  const teamConfig = createLocalAgentTeamConfig(endpoint);

  if (scope !== 'project' || !workspacePath) return teamConfig;
  const enabled = await gitExcludeEnabledFor(workspacePath);

  if (enabled !== true && enabled !== false) {
    throw new Error(`${enabled.cause}, so the local agent did not ${change} in ${workspacePath}: it wrote nothing there. ${enabled.fix}.`);
  }

  if (!enabled) return teamConfig;

  return { ...teamConfig, sharing: { ...teamConfig.sharing, gitExclude: { enabled: true } } };
}

/** The block of the skills and rules this agent installs in projects, its exclude files recorded in its state home (#915). */
function localAgentGitExcludeOwner(): GitExcludeOwner {
  return { name: 'local-agent', record: stateHomeRecord(getLocalAgentHome(), 'local-agent') };
}

/**
 * Whether `entry` records `tool`'s copy at `dest` (#915): by its `tools`, or,
 * for an entry an older CLI wrote without them, by its `dir_name` naming the
 * path or by a copy equal to the installed version.
 */
async function recordsCopy(
  entry: ManifestResource | undefined, tool: string, dest: string, equalsInstalled: () => Promise<boolean>,
): Promise<boolean> {
  if (!entry) return false;

  if (entry.tools) return entry.tools.includes(tool);

  if (entry.dir_name !== undefined && path.basename(dest) === entry.dir_name) return true;

  return equalsInstalled();
}

/** Why the local agent did not install `slug` at `dest`: the file there is the member's (#915). */
function keptMembersFile(dest: string, slug: string): string {
  return `Kept ${dest}: it is not teamai's (not in the local agent's records). `
    + `Rename or delete it; the local agent installs ${slug} on its next sync.`;
}

/** The tools an older CLI's `entry` counts as written to, by `recordsCopy` (#915). */
async function legacyTools(
  entry: ManifestResource,
  fullTeamConfig: TeamaiConfig,
  targetsFor: (teamConfig: TeamaiConfig) => Promise<DeliveryTarget[]>,
  equalsInstalled: (target: DeliveryTarget) => Promise<boolean>,
): Promise<string[]> {
  const tools: string[] = [];

  for (const [tool, toolPath] of Object.entries(fullTeamConfig.toolPaths)) {
    for (const target of await targetsFor({ ...fullTeamConfig, toolPaths: { [tool]: toolPath } })) {
      if (await pathExists(target.dest) && await recordsCopy(entry, tool, target.dest, () => equalsInstalled(target))) {
        tools.push(tool);
        break;
      }
    }
  }

  return tools;
}

/** `tools`, with `tool` when every one of its `targets` is on disk after the write. */
async function withToolIfWritten(tools: string[], tool: string, targets: DeliveryTarget[]): Promise<string[]> {
  const written = targets.length > 0 && (await Promise.all(targets.map(({ dest }) => pathExists(dest)))).every(Boolean);

  return [...new Set(written ? [...tools, tool] : tools)].sort();
}

/**
 * The first destination of `item` for the one tool of `teamConfig` that holds
 * the member's rule (#915): a file that is neither the render of `item` nor
 * recorded in `entry` (for a legacy entry, equal to the render of `installed`,
 * the version in the cache).
 */
async function membersRuleCopy(
  teamConfig: TeamaiConfig, localConfig: LocalConfig, item: ResourceItem, entry: ManifestResource | undefined,
  tool: string, installed: ResourceItem | undefined,
): Promise<string | null> {
  const handler = new RulesHandler();

  for (const { dest, content } of await handler.deliveryTargets(teamConfig, localConfig, item)) {
    const disk = await fileHash(dest);

    if (disk === null || (content !== undefined && disk === contentHash(content))) continue;

    const equalsInstalled = async (): Promise<boolean> => {
      if (!installed || !await pathExists(installed.sourcePath)) return false;
      const render = (await handler.deliveryTargets(teamConfig, localConfig, installed)).find((target) => target.dest === dest)?.content;

      return render !== undefined && disk === contentHash(render);
    };

    if (await recordsCopy(entry, tool, dest, equalsInstalled)) continue;

    return dest;
  }

  return null;
}

/**
 * Which files of `dest`, a tool's copy of the local agent's skill or rule
 * `name` (a skill: its directory name), are teamai's (#915). Null when no
 * manifest entry records that copy for `tool`; an entry an older CLI wrote,
 * without tools, counts for every tool. Otherwise `teamais` are the files
 * equal to what the agent writes there today from its cached source, and
 * `members` every other entry (a file the member added or edited, a link, a
 * repository). Read-only; judge before the cache is deleted. `config`: the
 * source's, when a teardown already disabled it.
 */
export async function localAgentCopyFiles(
  kind: 'skill' | 'rule', name: string, tool: string, dest: string, config?: LocalAgentConfig,
): Promise<{ teamais: string[]; members: string[] } | null> {
  config ??= await loadLocalAgentConfig({ dryRun: true }) ?? undefined;

  if (!config) return null;
  const fullTeamConfig = createLocalAgentTeamConfig(config.endpoint);
  const toolPath = fullTeamConfig.toolPaths[tool];

  if (!toolPath) return null;
  const real = async (file: string): Promise<string> => fs.promises.realpath(file).catch(() => path.resolve(file));
  const at = await real(dest);

  for (const [key, scopeManifest] of Object.entries((await loadManifest()).scopes)) {
    const entries = Object.entries((kind === 'skill' ? scopeManifest.skills : scopeManifest.rules) ?? {});
    const entry = entries.find(([slug, e]) => (kind === 'skill' ? e.dir_name ?? slug : slug) === name)?.[1];

    if (!entry || (entry.tools && !entry.tools.includes(tool))) continue;
    const { scope, workspacePath } = parseScopeKey(key);
    const repoPath = await getResourceRepoPath(scope, workspacePath);
    const localConfig = await createResourceLocalConfig(config, scope, repoPath, workspacePath);
    const teamConfig = { ...fullTeamConfig, toolPaths: { [tool]: toolPath } };
    const sourcePath = path.join(repoPath, kind === 'skill' ? 'skills' : 'rules', kind === 'skill' ? name : `${name}.md`);
    const item: ResourceItem = { name, type: kind === 'skill' ? 'skills' : 'rules', sourcePath, relativePath: path.relative(repoPath, sourcePath).split(path.sep).join('/') };
    const handler = kind === 'skill' ? new SkillsHandler() : new RulesHandler();
    let target: DeliveryTarget | undefined;

    for (const candidate of await handler.deliveryTargets(teamConfig, localConfig, item)) {
      if (await real(candidate.dest) === at) target = candidate;
    }

    if (!target) continue;

    if (kind === 'rule') {
      const disk = await fileHash(dest);
      const teamais = disk !== null && ((target.content !== undefined && disk === contentHash(target.content)) || disk === await fileHash(sourcePath));

      return teamais ? { teamais: [dest], members: [] } : { teamais: [], members: [dest] };
    }

    if (await isLink(dest)) return { teamais: [], members: [dest] };
    // What the agent writes there today: each cached file, SKILL.md with its frontmatter repaired.
    const expected = new Map<string, string>();

    for (const rel of await pathExists(sourcePath) ? await listFilesRecursive(sourcePath) : []) {
      const bytes = await readRegularFile(path.join(sourcePath, rel));
      const text = bytes.toString('utf-8');
      const written = rel === 'SKILL.md' ? withSkillFrontmatter(text, name) : text;
      expected.set(rel.split(path.sep).join('/'), contentHash(written === text ? bytes : written));
    }

    const result = { teamais: new Array<string>(), members: new Array<string>() };

    const walk = async (dir: string, rel: string): Promise<void> => {
      for (const dirEntry of await fse.readdir(dir, { withFileTypes: true }).catch(() => [])) {
        const file = path.join(dir, dirEntry.name);
        const entryRel = rel ? `${rel}/${dirEntry.name}` : dirEntry.name;

        if (dirEntry.isDirectory()) await walk(file, entryRel);
        else if (dirEntry.isFile() && expected.get(entryRel) === await fileHash(file)) result.teamais.push(file);
        else result.members.push(file);
      }
    };

    await walk(dest, '');

    return result;
  }

  return null;
}

async function createResourceLocalConfig(
  config: LocalAgentConfig,
  scope: LocalAgentScope,
  repoPath: string,
  workspacePath?: string,
): Promise<LocalConfig> {
  const projectScope = scope === 'project';

  const localConfig: LocalConfig = {
    repo: { localPath: repoPath, remote: config.endpoint },
    username: os.userInfo().username,
    scope: projectScope ? 'project' : 'user',
    projectRoot: projectScope ? workspacePath : undefined,
    additionalRoles: [],
  };

  // User-scope paths resolve under $HOME here, so a tool the member relocated
  // must be addressed at its recorded root — the same one `teamai pull` uses.
  if (!projectScope) localConfig.toolRoots = await memberToolRoots(workspacePath);

  // State a sync records (OpenCode's instructions entry) goes to the
  // project's data home, where uninstall reads it.
  if (projectScope && workspacePath) localConfig.dataHome = await (await import('./config.js')).resolveDataHomeForScope('project', workspacePath);

  return localConfig;
}

async function getResourceRepoPath(scope: LocalAgentScope, workspacePath?: string): Promise<string> {
  if (scope === 'project' && workspacePath) {
    // Project resource cache is A1 (per-project) AND per-worktree: the resource
    // cache (claudemd/skills/rules fragments) is what each worktree installs
    // independently, and syncClaudemd merges EVERY file in this dir. The partition
    // data home is shared by all linked worktrees, so the cache must live in a
    // per-worktree subdir — otherwise worktree B's CLAUDE.md would merge in
    // worktree A's instructions. Mirror managed-mcp's per-worktree layout.
    const { resolveDataHomeForScope } = await import('./config.js');
    const dataHome = await resolveDataHomeForScope('project', workspacePath);

    return path.join(dataHome, 'workspaces', managedMcpWorkspaceId(workspacePath), LOCAL_AGENT_DIR, 'resources');
  }

  return path.join(getLocalAgentHome(), 'resources', scope);
}

const WORKSPACE_CACHE_GITIGNORE = ['# teamai local state', 'local-agent/', ''].join('\n');

async function ensureProjectGitignore(workspacePath: string): Promise<void> {
  const teamaiDir = path.join(workspacePath, '.teamai');
  await ensureDir(teamaiDir);
  const gitignorePath = path.join(teamaiDir, '.gitignore');
  const existing = await readFileSafe(gitignorePath);

  if (!existing) {
    await writeFile(gitignorePath, WORKSPACE_CACHE_GITIGNORE);

    return;
  }

  if (!existing.split('\n').some((line) => line.trim() === 'local-agent/')) {
    await writeFile(gitignorePath, existing.trimEnd() + '\nlocal-agent/\n');
  }
}

/**
 * The `.gitignore` that hides the cache the agent keeps inside a workspace
 * with no project config of its own, while the cache lives there and the file
 * is as the agent wrote it (#915). A `.gitignore` the member had, which the
 * agent only appended to, is theirs.
 */
async function workspaceCacheGitignore(workspacePath: string, repoPath: string): Promise<string | null> {
  const teamaiDir = path.join(workspacePath, '.teamai');

  if (!repoPath.startsWith(teamaiDir + path.sep)) return null;
  const file = path.join(teamaiDir, '.gitignore');

  return await readFileSafe(file) === WORKSPACE_CACHE_GITIGNORE ? file : null;
}

/**
 * The token a request on behalf of `tool` sends: that agent's own token, else
 * the shared one. A request with no agent (`teamai bind-project` listing the
 * user's projects) takes any configured token: each one names the same user.
 */
export function tokenForAgent(config: Pick<LocalAgentConfig, 'token' | 'agentTokens'>, tool?: string): string | undefined {
  if (tool) return config.agentTokens?.[normalizeAgentType(tool)] ?? config.token;

  return config.token ?? Object.values(config.agentTokens ?? {})[0];
}

function a2aEndpointScheme(endpoint: string): 'http' | 'https' | undefined {
  if (endpoint.startsWith('http://')) return 'http';

  if (endpoint.startsWith('https://')) return 'https';

  return undefined;
}

type A2aTool = 'openclaw' | 'hermes' | 'knot';

function a2aToken(config: LocalAgentConfig, tool: A2aTool): string | undefined {
  if (tool === 'knot') {
    const token = config.agentTokens?.knot;

    return token?.startsWith('sk-') ? token : undefined;
  }

  if (tool === 'hermes' && !config.agentTokens?.hermes && legacyTokenAgent(config) !== 'hermes') return undefined;

  const token = tokenForAgent(config, tool);

  return token?.startsWith('sk-') ? token : undefined;
}

function canRunA2aControl(config: LocalAgentConfig, tool: A2aTool): boolean {
  return os.platform() === 'linux' && a2aEndpointScheme(config.endpoint) !== undefined
    && a2aToken(config, tool) !== undefined
    && (!isCloudStudioSandbox() || process.env.TEAMAI_ALLOW_SANDBOX_REPORT === '1');
}

export function canRunOpenClawA2aControl(config: LocalAgentConfig): boolean {
  return canRunA2aControl(config, 'openclaw');
}

/** Serialize OpenClaw service registration with HTTP source shutdown. */
export async function withOpenClawA2aControlLock(install: () => Promise<void>): Promise<void> {
  if (!await acquireLocalAgentLock(5_000)) return;

  try {
    await install();
  } finally {
    await releaseLock(localAgentLockPath());
  }
}

export function canRunHermesA2aControl(config: LocalAgentConfig): boolean {
  return process.env.HERMES_SAFE_MODE !== '1' && canRunA2aControl(config, 'hermes');
}

/** The first qualifying Gateway hook pins the profile without rotating its device identity. */
export async function claimHermesA2aProfile(home: string, install?: () => Promise<boolean>): Promise<boolean> {
  const config = await loadLocalAgentConfig({ dryRun: true, envFallback: false });

  if (!config || !canRunHermesA2aControl(config)) return false;
  const profile = await canonicalHermesA2aProfile(home);

  if (!profile || !await acquireLocalAgentLock(5_000)) return false;

  try {
    const current = await loadLocalAgentConfig({ envFallback: false });

    if (!current || !canRunHermesA2aControl(current)) return false;
    const owner = await readHermesA2aOwner();

    if (owner?.endpoint === current.endpoint && owner.profile !== profile) return false;

    if (await canonicalHermesA2aProfile(home) !== profile) return false;

    if (owner && owner.profile !== profile && await removeHermesA2aProfileHook(owner.profile)) return false;

    if (install && !await install()) return false;

    if (owner?.endpoint !== current.endpoint) {
      await writeJsonAtomic(getHermesA2aOwnerPath(), { endpoint: current.endpoint, profile });
    }

    return true;
  } finally {
    await releaseLock(localAgentLockPath());
  }
}

/** Request headers by name. */
interface HttpHeaders {
  [name: string]: string;
}

function authHeaders(token: string | undefined, json = true): HttpHeaders {
  const headers: HttpHeaders = {};

  if (json) headers['Content-Type'] = 'application/json';

  if (token) {
    headers.Authorization = `Bearer ${token}`;
    headers['X-API-Token'] = token;
  }

  return headers;
}

class LocalAgentHttpError extends Error {
  readonly status: number;
  readonly reason?: string;

  constructor(status: number, message: string, reason?: string) {
    super(message);
    this.name = 'LocalAgentHttpError';
    this.status = status;
    this.reason = reason;
  }
}

/** onesuite-pilot names that differ from the tool teamai reports. Anything else is the tool name. */
const ONESUITE_AGENT_NAMES = new Map<string, string>([
  ['claude', 'claude-code'],
  ['grok', 'grok-build'],
]);

function onesuiteAgentName(tool: string): string {
  const key = tool.trim().toLowerCase();

  return ONESUITE_AGENT_NAMES.get(key) ?? key;
}

function onesuitePilotConfigPath(): string {
  return path.join(getUserHome(), '.onesuite-pilot', 'config.json');
}

/** Agents this process turned off after the cloud removed them. Not onesuite's own `enabled: false`. */
const OnesuiteClsOffSchema = z.array(z.string());

function onesuiteClsOffPath(): string {
  return path.join(getLocalAgentHome(), 'onesuite-cls-off.json');
}

async function onesuiteClsOffNames(): Promise<Set<string>> {
  const parsed = OnesuiteClsOffSchema.safeParse(await readJson(onesuiteClsOffPath()));

  return new Set(parsed.success ? parsed.data : []);
}

async function saveOnesuiteClsOff(names: Set<string>): Promise<void> {
  const file = onesuiteClsOffPath();

  if (names.size === 0) {
    await remove(file);

    return;
  }

  await writeJsonAtomic(file, [...names].sort());
}

/**
 * The cloud removed this agent. Turn off its onesuite collector and restart
 * the pilot so a process that already read the config stops flushing it.
 * A missing config is left alone: this does not install onesuite.
 * An agent that is already off is left alone, and the pilot is not restarted.
 */
async function disableRemovedAgentCls(tag: string, tool: string | undefined): Promise<void> {
  const trimmed = tool?.trim();

  if (!trimmed) {
    log.debug(`${tag} agent token rejected, but this request names no tool`);

    return;
  }

  const name = onesuiteAgentName(trimmed);
  const configPath = onesuitePilotConfigPath();
  const parsed = JsonObjectSchema.safeParse(await readJson(configPath));

  if (!parsed.success) return;

  const config = parsed.data;
  const agents = isJsonObject(config.agents) ? config.agents : undefined;
  const existing = agents?.[name];

  if (isJsonObject(existing) && existing.enabled === false) return;

  const nextAgents = agents ?? {};
  const current = nextAgents[name];
  nextAgents[name] = isJsonObject(current) ? { ...current, enabled: false } : { enabled: false };
  config.agents = nextAgents;
  await writeJsonAtomic(configPath, config);

  try {
    const off = await onesuiteClsOffNames();
    off.add(name);
    await saveOnesuiteClsOff(off);
  } catch (error) {
    log.debug(`${tag} could not remember the onesuite CLS disable: ${messageOf(error)}`);
  }

  log.warn(`${tag} disabled onesuite CLS for ${name}: the cloud removed this agent`);
  restartOnesuitePilot();
}

/**
 * A later report or sync succeeded, so the cloud accepted this agent again.
 * Turn its collector back on only when this process is the one that turned it off.
 */
async function restoreRemovedAgentCls(tag: string, tool: string | undefined): Promise<void> {
  const trimmed = tool?.trim();

  if (!trimmed) return;

  const name = onesuiteAgentName(trimmed);
  const off = await onesuiteClsOffNames();

  if (!off.has(name)) return;

  const configPath = onesuitePilotConfigPath();
  const parsed = JsonObjectSchema.safeParse(await readJson(configPath));

  if (!parsed.success) return;

  const config = parsed.data;
  const agents = isJsonObject(config.agents) ? config.agents : {};
  const current = agents[name];

  if (!(isJsonObject(current) && current.enabled === true)) {
    agents[name] = isJsonObject(current) ? { ...current, enabled: true } : { enabled: true };
    config.agents = agents;
    await writeJsonAtomic(configPath, config);
    log.warn(`${tag} enabled onesuite CLS for ${name}: this agent connected again`);
    restartOnesuitePilot();
  }

  off.delete(name);
  await saveOnesuiteClsOff(off);
}

/** `~/.local/bin/onesuite-pilot restart`, or the same command on PATH. The hook does not wait. */
function restartOnesuitePilot(): void {
  const localBin = path.join(getUserHome(), '.local', 'bin', 'onesuite-pilot');

  void pathExists(localBin).then((found) => {
    const bin = found ? localBin : 'onesuite-pilot';

    const child = spawn(bin, ['restart'], {
      detached: process.platform !== 'win32',
      windowsHide: true,
      stdio: 'ignore',
    });

    child.on('error', (error) => {
      log.debug(`[local-agent] onesuite-pilot restart failed to start: ${messageOf(error)}`);
    });
    child.unref();
  }).catch((error) => {
    log.debug(`[local-agent] onesuite-pilot restart failed to start: ${messageOf(error)}`);
  });
}

async function localAgentFetch<T = JsonValue>(
  config: LocalAgentConfig,
  tag: string,
  route: RouteName,
  init?: Omit<RequestInit, 'headers'> & { headers?: HttpHeaders },
  opts?: { redactResponseLog?: boolean; tool?: string },
): Promise<T> {
  const method = init?.method ?? 'GET';
  const url = `${config.endpoint}${resolveRoute(config, route)}`;

  const headers: HttpHeaders = {
    ...authHeaders(tokenForAgent(config, opts?.tool), init?.body !== undefined),
    ...init?.headers,
  };

  logHttpRequest(tag, method, url, headers, init?.body);

  const response = await fetch(url, {
    ...init,
    headers,
    signal: init?.signal ?? AbortSignal.timeout(activeFetchTimeoutMs),
  });

  const text = await response.text();
  let body: JsonValue = null;

  if (text.trim()) {
    try {
      body = parseJson(text);
    } catch {
      body = text;
    }
  }

  logHttpResponse(tag, method, url, response.status, response.statusText, opts?.redactResponseLog ? '<redacted>' : body);

  if (!response.ok) {
    const message = isJsonObject(body) && 'error' in body
      ? String(body.error)
      : text || `${response.status} ${response.statusText}`;

    const reason = z.string().safeParse(isJsonObject(body) ? body.reason : undefined).data;

    // get-config answers this reason for a token that is not bound yet. Only
    // report and sync mean the cloud has removed the agent.
    if (response.status === 401 && reason === 'agent_token_invalid' && (route === 'report' || route === 'sync')) {
      try {
        await disableRemovedAgentCls(tag, opts?.tool);
      } catch (error) {
        log.debug(`${tag} could not disable onesuite CLS: ${messageOf(error)}`);
      }
    }

    throw new LocalAgentHttpError(response.status, message, reason);
  }

  if (route === 'report' || route === 'sync') {
    try {
      await restoreRemovedAgentCls(tag, opts?.tool);
    } catch (error) {
      log.debug(`${tag} could not restore onesuite CLS: ${messageOf(error)}`);
    }
  }

  // SAFETY: not checked here. T is the response body the caller names for `route`, as the backend
  // documents it; the only check is that the body is JSON, or the text when it is not.
  return body as T;
}

/** A line of the reporter's error log. */
type ErrorLogEntry =
  | { error: string; context: LocalAgentContext }
  | { apply_model_config: string; conflicts: string[] };

async function appendErrorLog(entry: ErrorLogEntry): Promise<void> {
  try {
    await ensureDir(path.dirname(getErrorLogPath()));
    await fs.promises.appendFile(
      getErrorLogPath(),
      JSON.stringify({ at: new Date().toISOString(), entry }) + '\n',
      'utf-8',
    );
  } catch {
    // Best-effort; hook execution must not fail on I/O.
  }
}

export async function fetchUserProjects(config: LocalAgentConfig, tool?: string): Promise<LocalAgentProject[]> {
  const response = await localAgentFetch<{ ok?: boolean; projects?: LocalAgentProject[] }>(
    config,
    localAgentTag({}),
    'projects',
    { method: 'GET' },
    { tool },
  );

  return response.projects ?? [];
}

/** Mask secret values (CLI flags / key=value / URL credentials / auth tokens) so they don't reach logs. */
function redactSecrets(s: string): string {
  // Secret-bearing identifiers, matched case-insensitively in flag and key=value forms.
  const names = 'secret[_-]?(?:key|id)|api[_-]?key|access[_-]?token|token|password|passwd|pwd';

  return s
    .replace(/([a-z][a-z0-9+.-]*:\/\/)([^/\s@]+)@/gi, '$1***@')
    .replace(new RegExp(`(--(?:${names})[= ]+)\\S+`, 'gi'), '$1***')
    .replace(new RegExp(`((?:${names})"?\\s*[:=]\\s*"?)[^"\\s,}]+`, 'gi'), '$1***')
    .replace(/((?:bearer|basic)\s+)[\w.+/=-]+/gi, '$1***');
}

/**
 * Execute a shell command string with a timeout.
 *
 * Completion is gated on the process 'exit' event, NOT 'close': a setup command that
 * daemonizes and leaves the inherited stderr pipe open in a background process would never
 * emit 'close', producing a false timeout even though the command itself finished.
 * Rejects on non-zero exit, termination by signal, or timeout.
 */
export async function execPluginCommand(
  cmd: string,
  timeoutMs: number,
  a2a?: { deviceToken?: string; hermesRuntime?: HermesA2aRuntime; knotRuntime?: KnotA2aRuntime },
): Promise<void> {
  const hermesRuntime = a2a?.hermesRuntime;
  const knotRuntime = a2a?.knotRuntime;
  let hermesEnv: NodeJS.ProcessEnv | undefined;

  if (hermesRuntime) {
    const { toolCommandEnv } = await import('./launch-registry.js');
    hermesEnv = toolCommandEnv('hermes', { kind: 'at', dir: hermesRuntime.profile });
  }

  await new Promise<void>((resolve, reject) => {
    const env = a2a ? {
      ...process.env,
      TEAMAI_CLAWPRO_A2A_DEVICE_TOKEN: a2a.deviceToken,
      ...(hermesRuntime && {
        ...hermesEnv,
        TERMINAL_ENV: 'local',
        TERMINAL_CWD: hermesRuntime.workspace,
      }),
      ...(knotRuntime && {
        CLAWPRO_A2A_KNOT_APPROVED_BOT_ID: knotRuntime.agentId,
        TEAMAI_KNOT_AGENT_ID: knotRuntime.agentId,
        TEAMAI_KNOT_WORKSPACE: knotRuntime.workspace,
      }),
    } : undefined;

    const stdio = ['ignore', 'ignore', a2a ? 'ignore' : 'pipe'] as const;

    // Knot needs the worker's runtime environment, including its knot-cli on PATH.
    const child = process.platform === 'win32'
      ? spawn('cmd', ['/c', cmd], { windowsHide: true, stdio: [...stdio], env })
      : spawn('bash', [knotRuntime ? '-c' : '-lc', cmd], { stdio: [...stdio], env });

    let stderr = '';
    let settled = false;
    let timer: ReturnType<typeof setTimeout>;
    child.stderr?.on('data', (d) => {
      stderr += d.toString();

      if (stderr.length > 8192) stderr = stderr.slice(-8192);
    });

    const finish = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      detachChild(child);
      fn();
    };

    timer = setTimeout(() => {
      signalChild(child, 'SIGKILL');
      finish(() => reject(new PluginCommandError(`command timed out after ${timeoutMs}ms`, { kind: 'timeout' })));
    }, timeoutMs);
    child.on('error', (e) => {
      const errno = 'code' in e ? z.string().safeParse(e.code).data : undefined;
      finish(() => reject(new PluginCommandError(e.message, { kind: 'spawn', errno })));
    });
    child.on('exit', (code, signal) =>
      finish(() => {
        if (signal) return reject(new PluginCommandError(`command killed by ${signal}`, { kind: 'signal', signal }));

        if (code === 0) return resolve();
        const tail = stderr ? ' :: ' + redactSecrets(stderr.slice(0, 200).trim()) : '';
        reject(new PluginCommandError(`command failed (exit ${code})${tail}`, { kind: 'exit', exitCode: code ?? undefined }));
      }),
    );
  });
}

/**
 * Fetch backend plugin config.
 * Route = 'getConfig' (default path /api/local-agent/get-config, overridable via config.routes).
 * localAgentFetch builds `url = config.endpoint + resolveRoute(...)`, matching report/sync pattern.
 */
async function fetchPluginConfig(config: LocalAgentConfig, tag: string, tool?: string): Promise<JsonValue> {
  return localAgentFetch(config, tag, 'getConfig', { method: 'GET' }, { redactResponseLog: true, tool });
}

const PLUGIN_PULL_INTERVAL_MS = 60 * 60 * 1000;
const PLUGIN_FAIL_BACKOFF_MS = 5 * 60 * 1000;
const REPORTABLE_PLUGIN_SLUGS = new Set(['cls', 'tokenlint']);

function getPluginPullStatePath(): string {
  return path.join(getLocalAgentHome(), 'plugin-pull.json');
}

function buildReconcileDeps(tag: string): ReconcileDeps {
  return {
    readPlugins: () => readPluginState(),
    mutatePlugins: (fn) => withPluginStateLock(fn),
    execCommand: (cmd, t) => execPluginCommand(cmd, t),
    now: () => Date.now(),
    log: {
      debug: (msg) => log.debug(`${tag} ${msg}`),
      // The reconcile worker runs detached (stdio: 'ignore'), so console-only log.warn
      // output is discarded. Mirror warnings to debug.log so failures are traceable.
      warn: (msg) => {
        log.warn(`${tag} ${msg}`);
        log.debug(`${tag} WARN: ${msg}`);
      },
    },
  };
}

const A2A_PLUGIN_PREFIX = 'clawpro-a2a-';
const A2A_PLUGIN_RETRY_MS = 60_000;
const A2A_PLUGIN_RUN_TIMEOUT_MS = 180_000;
const A2aPluginRevisionSchema = z.string().min(1).max(256);
const HermesA2aRuntimeSchema = z.strictObject({ profile: A2aRuntimePathSchema, workspace: A2aRuntimePathSchema });
const HermesA2aOwnerSchema = z.strictObject({ endpoint: z.string(), profile: A2aRuntimePathSchema });

type HermesA2aRuntime = z.infer<typeof HermesA2aRuntimeSchema>;

type KnotA2aRuntime = z.infer<typeof KnotA2aRuntimeSchema>;

/** Only source enrollment and hook installation write this record, while holding the lifecycle lock. */
async function readHermesA2aOwner() {
  return HermesA2aOwnerSchema.safeParse(await readJson<JsonValue>(getHermesA2aOwnerPath())).data;
}

async function isHermesA2aOwner(endpoint: string, profile: string): Promise<boolean> {
  const owner = await readHermesA2aOwner();

  return owner?.endpoint === endpoint && owner.profile === profile;
}

const A2aPluginRuntimeFields = {
  instanceId: z.string().regex(/^local-(?:openclaw|hermes|knot)-[a-f0-9]{6}$/),
  hermesRuntime: HermesA2aRuntimeSchema.optional(),
  knotRuntime: KnotA2aRuntimeSchema.optional(),
};

function matchesA2aRuntime({ instanceId, hermesRuntime, knotRuntime }: z.infer<z.ZodObject<typeof A2aPluginRuntimeFields>>): boolean {
  return instanceId.startsWith('local-hermes-') === Boolean(hermesRuntime)
    && instanceId.startsWith('local-knot-') === Boolean(knotRuntime);
}

const A2aPluginRuntimeSchema = z.strictObject(A2aPluginRuntimeFields).refine(matchesA2aRuntime);

const A2aPluginRequestSchema = z.strictObject({
  ...A2aPluginRuntimeFields,
  scope: z.string().regex(/^[a-f0-9]{64}$/),
  revision: A2aPluginRevisionSchema,
}).refine(matchesA2aRuntime);

type A2aPluginRuntime = z.infer<typeof A2aPluginRuntimeSchema>;

type A2aPluginRequest = z.infer<typeof A2aPluginRequestSchema>;

type A2aPullState = { observedRevision: string; nextCheckAt: number; hermesRuntime?: HermesA2aRuntime; knotRuntime?: KnotA2aRuntime };

function sameHermesA2aRuntime(a?: HermesA2aRuntime, b?: HermesA2aRuntime): boolean {
  return a?.profile === b?.profile && a?.workspace === b?.workspace;
}

function sameKnotA2aRuntime(a?: KnotA2aRuntime, b?: KnotA2aRuntime): boolean {
  return a?.agentId === b?.agentId && a?.workspace === b?.workspace;
}

function a2aToolForRuntime(runtime: A2aPluginRuntime): A2aTool {
  if (runtime.knotRuntime) return 'knot';

  return runtime.hermesRuntime ? 'hermes' : 'openclaw';
}

function localA2aInstanceId(tool: A2aTool, knotAgentId?: string): string {
  return deriveInstanceId(tool, resolveLocalAgentId({ tool, knotAgentId }).toLowerCase());
}

function a2aPluginScope(endpoint: string, instanceId: string): string {
  return createHash('sha256').update(endpoint + '\0' + instanceId).digest('hex');
}

function a2aPullStatePath(scope: string): string {
  return path.join(getLocalAgentHome(), `plugin-pull-a2a-${scope}.json`);
}

async function a2aPullDue(request: A2aPluginRequest): Promise<boolean> {
  const state = await readJson<A2aPullState>(a2aPullStatePath(request.scope));

  return state?.observedRevision !== request.revision || !sameHermesA2aRuntime(state.hermesRuntime, request.hermesRuntime)
    || !sameKnotA2aRuntime(state.knotRuntime, request.knotRuntime)
    || state.nextCheckAt <= Date.now();
}

async function scheduleA2aPlugins(
  config: LocalAgentConfig,
  identity: AgentIdentityPayload,
  revision: string,
  reportedInstanceId?: string,
  hermesRuntime?: HermesA2aRuntime,
): Promise<void> {
  const tool = hermesRuntime ? 'hermes' : 'openclaw';

  if (identity.agent_type !== tool || !a2aEndpointScheme(config.endpoint) || !a2aToken(config, tool)) return;
  const instanceId = deriveInstanceId(tool, identity.local_agent_id.toLowerCase());

  if (reportedInstanceId !== undefined && reportedInstanceId !== instanceId) return;
  const request = A2aPluginRequestSchema.safeParse({ scope: a2aPluginScope(config.endpoint, instanceId), instanceId, revision, hermesRuntime });

  if (!request.success) return;

  try {
    if (!await a2aPullDue(request.data)) return;
    await spawnPluginReconcile({ TEAMAI_PLUGIN_A2A_REQUEST: JSON.stringify(request.data) });
  } catch (error) {
    log.debug(`[local-agent] A2A plugin reconcile spawn skipped: ${messageOf(error)}`);
  }
}

async function spawnPluginReconcile(env: Record<string, string>): Promise<void> {
  if (!process.argv[1]) return;

  const child = spawn(process.execPath, [process.argv[1], 'source', 'reconcile-plugins'], {
    detached: process.platform !== 'win32',
    windowsHide: true,
    stdio: 'ignore',
    env: { ...process.env, ...env },
  });

  child.on('error', (error) => log.debug(`[local-agent] plugin worker failed to start: ${messageOf(error)}`));
  child.unref();
}

async function reconcileA2aPlugins(config: LocalAgentConfig, tag: string, request: A2aPluginRequest): Promise<boolean> {
  const tool = a2aToolForRuntime(request);
  const token = a2aToken(config, tool);
  const scheme = a2aEndpointScheme(config.endpoint);

  if (!token || !scheme || request.scope !== a2aPluginScope(config.endpoint, request.instanceId)) return false;

  if (!await a2aPullDue(request)) return true;

  if (request.knotRuntime) {
    const current = config.knotRuntime ?? KnotA2aRuntimeSchema.safeParse({
      agentId: process.env.CLAWPRO_A2A_KNOT_APPROVED_BOT_ID,
      workspace: config.knotWorkspaceBinding?.workspace,
    }).data;

    if (request.knotRuntime.agentId !== current?.agentId || request.knotRuntime.workspace !== current.workspace
      || request.instanceId !== localA2aInstanceId(tool, request.knotRuntime.agentId)) return false;
  }

  if (request.hermesRuntime) {
    const profile = await canonicalHermesA2aProfile();

    if (!canRunHermesA2aControl(config) || !profile || !await isHermesA2aOwner(config.endpoint, profile)) return false;
    const current = await resolveHermesA2aRuntime(profile, config.workspaceBindings);

    if (current?.profile !== request.hermesRuntime.profile || current.workspace !== request.hermesRuntime.workspace
      || request.instanceId !== localA2aInstanceId(tool)) return false;
  }

  const slug = A2A_PLUGIN_PREFIX + request.scope;
  const statePath = a2aPullStatePath(request.scope);
  const deps = buildReconcileDeps(tag);
  const runtime: A2aPluginRuntime = { instanceId: request.instanceId, hermesRuntime: request.hermesRuntime, knotRuntime: request.knotRuntime };

  const scopedDeps: ReconcileDeps = {
    ...deps,
    readPlugins: async () => {
      const state = (await readPluginState())[slug];

      // The instance pull stamp controls retries, including after a new revision.
      return state ? { [slug]: { ...state, lastAttemptAt: undefined } } : {};
    },
    mutatePlugins: (mutate) => withPluginStateLock((states) => {
      mutate(states);
      const state = states[slug];

      if (state && !state.a2a) state.a2a = runtime;
    }),
    execCommand: (command, timeout) => execPluginCommand(command, timeout, { deviceToken: token, ...runtime }),
    runTimeoutMs: A2A_PLUGIN_RUN_TIMEOUT_MS,
  };

  try {
    const route = resolveRoute(config, 'getConfig');
    const query = new URLSearchParams({ config_type: 'a2a', instance_id: request.instanceId });

    if (scheme === 'http') query.set('scheme', scheme);
    const getConfig = route + (route.includes('?') ? '&' : '?') + query.toString();

    const response = await localAgentFetch({ ...config, routes: { ...config.routes, getConfig } }, tag, 'getConfig',
      { method: 'GET', redirect: 'error' }, { redactResponseLog: true, tool });

    if (!isJsonObject(response)) throw new Error('Invalid A2A plugin configuration');
    const keys = Object.keys(response);
    const desired = parseGetConfig(response).plugins.map((p) => ({ ...p, slug }));

    if (keys.length > 1 || desired.length !== keys.length || keys.some((key) => !/^a2a-[1-9][0-9]*$/.test(key))) {
      throw new Error('Invalid A2A plugin configuration');
    }

    const plugin = desired[0];
    let previous: LocalAgentPluginState | undefined = (await readPluginState())[slug];

    const isCurrent = (state: PluginState | undefined) =>
      plugin && state?.ready && state.version === plugin.version && state.cmdFingerprint === commandFingerprint(plugin);

    if (plugin) {
      const commands = [plugin.installCmd, plugin.updateCmd, plugin.runCmd, plugin.uninstallCmd];

      if (plugin.version?.includes(token) || commands.some((command) => command !== undefined && (command.trim() === '' || command.includes(token)))) {
        throw new Error('Invalid A2A lifecycle command');
      }
    }

    const installedRuntime = A2aPluginRuntimeSchema.safeParse(previous?.a2a).data;

    if (installedRuntime && (!sameHermesA2aRuntime(installedRuntime.hermesRuntime, request.hermesRuntime)
      || !sameKnotA2aRuntime(installedRuntime.knotRuntime, request.knotRuntime))) {
      await removeA2aPluginsBeforeHandoff(config, slug);
      previous = undefined;
    }

    // Keep the cleanup command even if the worker is interrupted during first install.
    if (plugin && !previous) {
      await scopedDeps.mutatePlugins((states) => {
        const recovering: LocalAgentPluginState = { slug, ready: false, uninstallCmd: plugin.uninstallCmd, a2a: runtime };
        states[slug] = recovering;
      });
    }

    await reconcilePlugins(desired, scopedDeps);
    const current = (await readPluginState())[slug];

    if (plugin ? !isCurrent(current) : current !== undefined) throw new Error('A2A plugin did not converge');

    if (plugin && isCurrent(previous)) {
      if (current && !current.a2a) {
        await withPluginStateLock((states) => { if (states[slug]) states[slug].a2a ??= runtime; });
      }

      await scopedDeps.execCommand(plugin.runCmd, A2A_PLUGIN_RUN_TIMEOUT_MS, slug);
    }

    await writeJsonAtomic<A2aPullState>(statePath, {
      observedRevision: request.revision,
      nextCheckAt: Date.now() + (plugin ? A2A_PLUGIN_RETRY_MS : PLUGIN_PULL_INTERVAL_MS),
      hermesRuntime: request.hermesRuntime,
      knotRuntime: request.knotRuntime,
    });

    return true;
  } catch {
    // Responses and process errors may contain sensitive data.
    deps.log.warn('A2A plugin reconciliation failed and will retry');
    await writeJsonAtomic<A2aPullState>(statePath, {
      observedRevision: request.revision, nextCheckAt: Date.now() + A2A_PLUGIN_RETRY_MS,
      hermesRuntime: request.hermesRuntime, knotRuntime: request.knotRuntime,
    });

    return false;
  }
}

/** On session start, throttle-check and spawn a detached worker for plugin reconcile. Never blocks. */
async function maybeReconcilePlugins(context: LocalAgentContext): Promise<void> {
  try {
    const state = (await readJson<{ lastPullAt?: number; lastFailAt?: number }>(getPluginPullStatePath())) ?? {};
    const now = Date.now();

    if (state.lastPullAt && now - state.lastPullAt < PLUGIN_PULL_INTERVAL_MS) return;

    if (state.lastFailAt && now - state.lastFailAt < PLUGIN_FAIL_BACKOFF_MS) return;
    const tool = context.tool ?? 'workbuddy';
    const localAgentId = `${tool}-${resolveLocalAgentId(context)}`;
    await spawnPluginReconcile({ TEAMAI_PLUGIN_LOCAL_AGENT_ID: localAgentId, TEAMAI_PLUGIN_TOOL: tool });
  } catch (e) { log.debug(`[local-agent] plugin reconcile spawn skipped: ${messageOf(e)}`); }
}

/** POST install/update/uninstall results for cls and tokenlint. A failed post does not move the pull stamps. */
async function reportPluginResults(
  config: LocalAgentConfig,
  tag: string,
  results: PluginReconcileResult[],
): Promise<void> {
  const reportable = results.filter((result) =>
    (result.action === 'install' || result.action === 'update' || result.action === 'uninstall')
    && REPORTABLE_PLUGIN_SLUGS.has(result.slug));

  if (reportable.length === 0) return;

  try {
    await localAgentFetch(config, tag, 'pluginReport', {
      method: 'POST',
      body: JSON.stringify({
        results: reportable.map((result) => ({
          slug: result.slug,
          version: result.version ?? '',
          status: result.status === 'failed' ? 'failed' : 'success',
          message: result.status === 'failed' ? (result.reportMessage ?? 'command failed') : '',
        })),
      }),
    }, { tool: process.env.TEAMAI_PLUGIN_TOOL });
  } catch (error) {
    log.debug(`${tag} plugin report skipped: ${messageOf(error)}`);
  }
}

/** Detached worker: reconcile plugins while sharing the HTTP source lifecycle lock. */
export async function runPluginReconcileWorker(): Promise<void> {
  if (!await loadLocalAgentConfig({ dryRun: true })) return;

  // A session-start sync spawns this worker while holding the same lifecycle lock.
  if (!await acquireLocalAgentLock(30_000)) return;

  try {
    const config = await loadLocalAgentConfig();

    if (!config) return;
    const tag = '[local-agent] [plugin-reconcile]';
    const a2aRequest = process.env.TEAMAI_PLUGIN_A2A_REQUEST;

    if (a2aRequest) {
      try {
        const request = A2aPluginRequestSchema.safeParse(parseJson(a2aRequest));

        if (request.success) await reconcileA2aPlugins(config, tag, request.data);
      } catch {
        log.debug(`${tag} A2A plugin worker failed`);
      }

      return;
    }

    const statePath = getPluginPullStatePath();

    try {
      const resp = await fetchPluginConfig(config, tag, process.env.TEAMAI_PLUGIN_TOOL);
      const { vars, plugins } = parseGetConfig(resp);
      const declaredSlugs = plugins.length ? ` [${plugins.map((p) => p.slug).join(', ')}]` : '';
      log.debug(`${tag} get-config: ${plugins.length} plugin(s) declared${declaredSlugs}`);
      const laid = process.env.TEAMAI_PLUGIN_LOCAL_AGENT_ID;

      if (!laid) log.debug(tag + ' no local_agent_id in env; plugins needing it will be skipped');
      const allVars = laid ? { ...vars, local_agent_id: laid } : vars;
      const resolved: typeof plugins = [];

      for (const p of plugins) {
        const rp = {
          ...p,
          installCmd: substituteVars(p.installCmd, allVars),
          updateCmd: p.updateCmd ? substituteVars(p.updateCmd, allVars) : undefined,
          uninstallCmd: substituteVars(p.uninstallCmd, allVars),
          runCmd: substituteVars(p.runCmd, allVars),
        };

        const missing = [...new Set([
          ...unresolvedPlaceholders(rp.installCmd),
          ...unresolvedPlaceholders(rp.runCmd),
          ...unresolvedPlaceholders(rp.uninstallCmd),
          ...(rp.updateCmd ? unresolvedPlaceholders(rp.updateCmd) : []),
        ])];

        if (missing.length) {
          log.warn(`${tag} plugin ${p.slug}: unresolved placeholders [${missing.join(',')}], skipping`);
          log.debug(`${tag} WARN: plugin ${p.slug}: unresolved placeholders [${missing.join(',')}], skipping`);
          continue;
        }

        resolved.push(rp);
      }

      const deps = buildReconcileDeps(tag);
      const legacy = (slug: string) => !slug.startsWith(A2A_PLUGIN_PREFIX);

      const results = await reconcilePlugins(resolved.filter((p) => legacy(p.slug)), {
        ...deps,
        readPlugins: async () => Object.fromEntries(Object.entries(await readPluginState()).filter(([slug]) => legacy(slug))),
      });

      if (pluginReconcileNeedsBackoff(results)) {
        const prev = (await readJson<{ lastPullAt?: number; lastFailAt?: number }>(statePath)) ?? {};
        await writeJson(statePath, { ...prev, lastFailAt: Date.now() });
        log.debug(`${tag} plugin command failed; next pull waits for the failure backoff`);
      } else {
        log.debug(`${tag} reconcile complete (${resolved.length} plugin(s) processed)`);
        await writeJson(statePath, { lastPullAt: Date.now() });
      }

      await reportPluginResults(config, tag, results);
    } catch (e) {
      // 401/403 means the backend has not registered this agent (or rejected the
      // token), which the next session fixes: do not hide plugin config behind
      // the failure backoff.
      if (e instanceof LocalAgentHttpError && (e.status === 401 || e.status === 403)) {
        log.debug(`${tag} get-config unauthorized (${e.status}); keeping plugin backoff unarmed for the next session`);

        return;
      }

      const prev = (await readJson<{ lastPullAt?: number; lastFailAt?: number }>(statePath)) ?? {};
      await writeJson(statePath, { ...prev, lastFailAt: Date.now() });
      log.debug(`${tag} reconcile failed: ${messageOf(e)}`);
    }
  } finally {
    await releaseLock(localAgentLockPath());
  }
}

async function askViaTty(prompt: string): Promise<string | null> {
  // Only prompt on a real interactive terminal (e.g. the user running
  // `teamai bind-project` directly). In non-interactive contexts such as an
  // IDE-invoked hook, stdin is piped; opening /dev/tty there succeeds when the
  // host GUI keeps a controlling terminal, and readline then blocks forever
  // waiting for input that never comes — hanging the hook until the host's
  // timeout and stalling the IDE. Callers fall back to injecting a stdout
  // binding hint when this returns null, so degrade to that instead.
  // The decline stays synchronous — this runs on the hook path, where loading
  // the prompt module only to say no is work nobody asked for.
  if (!isInteractive()) return null;
  const { askQuestion } = await import('./utils/prompt.js');

  return askQuestion(prompt, '');
}

async function promptForProjectBinding(
  workspacePath: string,
  projects: LocalAgentProject[],
): Promise<LocalAgentProject | null> {
  if (projects.length === 0) return null;

  // Non-interactive run (`teamai bind-project` from a setup script or an IDE
  // hook): no answer is possible, so list the projects before giving up —
  // hiding them made the caller believe the account had none.
  if (!isInteractive()) {
    log.info('Available projects:');
    projects.forEach((project, index) => {
      const desc = project.description ? ` - ${project.description}` : '';
      log.info(`  ${index + 1}. ${project.name}${desc} [id=${project.id}]`);
    });

    return null;
  }

  log.debug(`local-agent: workspace not bound: ${workspacePath}`);
  const answer = await askViaTty('Bind to a project? [y/N] ');

  if (!answer || answer.toLowerCase() !== 'y') return null;

  if (projects.length === 1) return projects[0];

  log.info('Available projects:');
  projects.forEach((project, index) => {
    const desc = project.description ? ` - ${project.description}` : '';
    log.info(`  ${index + 1}. ${project.name}${desc} [id=${project.id}]`);
  });

  const selection = await askViaTty(`Select a project number (1-${projects.length}, 0 to skip): `);

  if (selection === null || selection === '0') return null;
  const index = selection ? Number.parseInt(selection, 10) : 0;

  if (Number.isNaN(index) || index < 1 || index > projects.length) return null;

  return projects[index - 1];
}

/**
 * Persist a ClawPro binding decision for the current checkout.
 *
 * Binding is a per-project decision, so it is recorded on the `repoAnchor`
 * (the repository identity, shared by a repo and all of its git worktrees — issue
 * #374 / #387). It is ALSO stamped on the current `workspaceRoot` so this
 * checkout is reported with the project_id immediately and its resources land
 * in the current worktree (#387's workspaceRoot model — every AI tool discovers
 * resources by scanning up from the launch dir, never via git-common-dir). For a
 * plain repo the two anchors coincide and this writes a single entry. Falls back
 * to `resolvedPath` when `cwd` is not inside a git repo.
 *
 * Existing fields (e.g. a stamped `ideType`) on any touched entry are preserved.
 */
async function persistWorkspaceBinding(
  config: LocalAgentConfig,
  cwd: string | undefined,
  resolvedPath: string,
  projectId: number,
  projectName: string,
): Promise<void> {
  const anchors = await resolveAnchors(cwd);
  const keys = new Set<string>([resolvedPath]);

  if (anchors) {
    keys.add(anchors.repoAnchor);
    keys.add(anchors.workspaceRoot);
  }

  const boundAt = new Date().toISOString();

  for (const key of keys) {
    config.workspaceBindings[key] = {
      ...config.workspaceBindings[key],
      projectId,
      projectName,
      boundAt,
    };
  }

  await saveLocalAgentConfig(config);
}

/**
 * If the current checkout is unbound and its project identity
 * (`repoAnchor`) is already bound or skipped, copy that decision onto the
 * current `workspaceRoot` and report success — so a repo is never re-prompted
 * for binding once per new worktree (a `--skip` on the main checkout silences
 * all of them too). Returns true when the worktree inherited a binding.
 */
async function inheritWorktreeBinding(
  config: LocalAgentConfig,
  cwd: string | undefined,
  resolvedPath: string,
): Promise<boolean> {
  const anchors = await resolveAnchors(cwd);

  if (!anchors || anchors.repoAnchor === anchors.workspaceRoot) return false;
  const anchorBinding = config.workspaceBindings[anchors.repoAnchor];

  if (!anchorBinding) return false;
  config.workspaceBindings[resolvedPath] = {
    ...config.workspaceBindings[resolvedPath],
    projectId: anchorBinding.projectId,
    projectName: anchorBinding.projectName,
    boundAt: new Date().toISOString(),
  };
  await saveLocalAgentConfig(config);

  return true;
}

/**
 * Whether an earlier release delivered to `workspacePath` before enrollment
 * was per workspace: skills, rules or claudemd in the manifest, or models in
 * the model manifest. Such a workspace counts as enrolled, so an upgrade
 * keeps what it holds in sync.
 */
async function deliveredToWorkspace(workspacePath: string): Promise<boolean> {
  if ((await loadManifest()).scopes[scopeKey('project', workspacePath)]) return true;
  const models = await readJson<ModelConfigManifest>(getModelManifestPath());

  return Boolean(models?.workspaceModels?.[workspacePath]);
}

/**
 * Whether the local agent serves `workspacePath`: it has a binding entry, a
 * worktree inherits its main checkout's, or it was delivered to before
 * enrollment was per workspace (recorded now as pending a project).
 */
async function enrollWorkspace(config: LocalAgentConfig, cwd: string | undefined, workspacePath: string): Promise<boolean> {
  if (config.workspaceBindings[workspacePath]) return true;

  if (await inheritWorktreeBinding(config, cwd, workspacePath)) return true;

  if (!await deliveredToWorkspace(workspacePath)) return false;
  await persistWorkspaceBinding(config, cwd, workspacePath, 0, PENDING_BINDING_NAME);
  log.debug(`[local-agent] enrolled a workspace an earlier release delivered to: ${workspacePath}`);

  return true;
}

export async function bindWorkspaceToProject(
  workspacePath: string,
  projectId?: number,
): Promise<WorkspaceBinding | null> {
  const config = await loadLocalAgentConfig();

  if (!config) {
    throw new Error('HTTP local agent is not initialized. Run `teamai init --http <ENDPOINT> --token <API_TOKEN>` first.');
  }

  const projects = await fetchUserProjects(config);

  const project = projectId
    ? projects.find((item) => item.id === projectId)
    : await promptForProjectBinding(workspacePath, projects);

  if (!project) return null;

  const binding: WorkspaceBinding = {
    projectId: project.id,
    projectName: project.name,
    boundAt: new Date().toISOString(),
  };

  // Record on the repoAnchor (shared across the repo's worktrees) and the
  // current workspaceRoot; workspacePath is already the resolved checkout root.
  await persistWorkspaceBinding(config, workspacePath, workspacePath, project.id, project.name);
  log.success(`Workspace bound to project: ${project.name} [id=${project.id}]`);

  return binding;
}

/**
 * Binding-hint markers dedupe the prompt per session. Two defects made a
 * pending workspace stop asking to be bound:
 *
 * 1. A marker keyed by a derived fallback id (`pid-<ppid>-<cwd>` for hosts
 *    that omit session_id) embeds path separators, so the marker path pointed
 *    into a nonexistent tmpdir subdirectory — the write failed silently and
 *    dedup never engaged; and a host whose id is stable across chats (an IDE
 *    process-level id) made even a working marker outlive the chat that wrote
 *    it, silencing every later session.
 *
 * So marker keys are flattened into a safe filename, and markers carry a
 * timestamp and expire: a workspace still pending a project is prompted again
 * in each new chat (at the latest after the TTL) until it is bound or skipped.
 */
const BINDING_MARKER_TTL_MS = 10 * 60 * 1000;

/** Marker file for a hint key; a derived `pid-<ppid>-<cwd>` id contains path separators, so flatten it. */
function hintMarkerPath(prefix: string, key: string): string {
  const flat = key.replace(/[^A-Za-z0-9._-]/g, '_');

  return path.join(os.tmpdir(), `${prefix}-${flat}`);
}

/** Whether the marker still suppresses the hint (written within the TTL). */
function bindingHintMarkerFresh(marker: string): boolean {
  try {
    const stamp = Number(readRegularFileSync(marker, 'utf8'));

    return Number.isFinite(stamp) && Date.now() - stamp < BINDING_MARKER_TTL_MS;
  } catch {
    return false;
  }
}

async function ensureWorkspaceBinding(
  config: LocalAgentConfig,
  workspacePath: string,
  sessionId?: string,
  cwd?: string,
  tool?: string,
): Promise<void> {
  // Only an enrolled workspace still pending a project is prompted; a bound or
  // skipped one is not, and an unenrolled one never reaches here.
  if (config.workspaceBindings[workspacePath]?.projectName !== PENDING_BINDING_NAME) return;

  // Only hint once per session — use a temp marker file keyed by sessionId
  const hintMarker = hintMarkerPath('teamai-bind-session', sessionId || `ppid-${process.ppid}`);

  if (bindingHintMarkerFresh(hintMarker)) return;

  let projects: LocalAgentProject[];

  try {
    projects = await fetchUserProjects(config, tool);
  } catch (e) {
    log.debug(`local-agent: failed to load user projects: ${messageOf(e)}`);

    return;
  }

  if (projects.length === 0) return;

  const project = await promptForProjectBinding(workspacePath, projects);

  if (project) {
    await persistWorkspaceBinding(config, cwd, workspacePath, project.id, project.name);

    return;
  }

  // TTY prompt failed (running as hook in background) — output context for AI to prompt user
  const projectList = projects.map((p) => `${p.name} (id=${p.id})`).join(', ');

  const context = [
    '[teamai] This workspace is not bound to a project and cannot receive project skills/rules/claudemd resources.',
    `Available projects: ${projectList}`,
    `Ask the user to run: teamai bind-project`,
    `Or specify a project: teamai bind-project --project-id <id>`,
  ].join('\n');

  const hookOutput = JSON.stringify({
    hookSpecificOutput: {
      hookEventName: 'SessionStart',
      additionalContext: context,
    },
  });

  // Consume the hint only once it was actually emitted — a failed project
  // fetch or an empty account must not eat this session's prompt.
  try { fs.writeFileSync(hintMarker, String(Date.now())); } catch {}

  process.stdout.write(hookOutput + '\n');
}

/**
 * The organization-binding prompt (TTY prompt + injected hook context) and the
 * unenrolled-workspace notice are on by default. Disable both explicitly with
 * `TEAMAI_BIND_PROMPT_ENABLED=0` (or `false`). The manual `teamai bind-project`
 * command is always available regardless.
 */
function isBindPromptEnabled(): boolean {
  const flag = process.env.TEAMAI_BIND_PROMPT_ENABLED;

  if (flag === undefined) return true;
  const normalized = flag.toLowerCase();

  return normalized !== '0' && normalized !== 'false';
}

/**
 * ClawPro project binding only backs CodeBuddy/WorkBuddy (the ClawPro-native
 * agents); the prompt is noise for every other host (Claude, Cursor, Codex, …),
 * which drove the poor UX. Gate the whole prompt — both the SessionStart TTY
 * prompt and the UserPromptSubmit hint — on the current tool being a buddy
 * agent. Reuses `modelAgentKind` so tool-name variants like `codebuddy-internal`
 * still match (a raw Set would miss them).
 */
function isBindPromptTool(tool: string | undefined): boolean {
  const kind = modelAgentKind(tool);

  return kind === 'codebuddy' || kind === 'workbuddy';
}

async function emitBindingHint(
  config: LocalAgentConfig,
  workspacePath: string,
  sessionId?: string,
  tool?: string,
): Promise<void> {
  if (config.workspaceBindings[workspacePath]?.projectName !== PENDING_BINDING_NAME) return;

  // Only hint once per session — use a temp marker file keyed by sessionId
  const hintMarker = hintMarkerPath('teamai-bind-hint', sessionId || `ppid-${process.ppid}`);

  if (bindingHintMarkerFresh(hintMarker)) return;

  let projects: LocalAgentProject[];

  try {
    projects = await fetchUserProjects(config, tool);
  } catch {
    return;
  }

  if (projects.length === 0) return;

  const skipNum = projects.length + 1;
  const choices = projects.map((p, i) => `${i + 1}. Bind to the "${p.name}" project`);
  const actions = projects.map((p, i) => `- User replies ${i + 1} → run \`teamai bind-project --project-id ${p.id}\`, then reply "Bound. Start a new session for it to take effect."`);

  const context = [
    '[ClawPro project binding] Show the list below to the user exactly as written; do not change the numbers or the text. Wait for the user to reply with a number, then run the matching command.',
    '',
    '---',
    "This workspace is not bound to a ClawPro project. Binding it syncs the team's skills and rules. Reply with a number:",
    '',
    ...choices,
    `${skipNum}. Do not bind, and do not ask again`,
    '---',
    '',
    'Rules (do not show to the user):',
    ...actions,
    `- User replies ${skipNum} → run \`teamai bind-project --skip\`, then reply "Skipped. You will not be asked again."`,
  ].join('\n');

  const hookOutput = JSON.stringify({
    hookSpecificOutput: {
      hookEventName: 'UserPromptSubmit',
      additionalContext: context,
    },
  });

  // Consume the hint only once it was actually emitted — a failed project
  // fetch or an empty account must not eat this session's hint.
  try { fs.writeFileSync(hintMarker, String(Date.now())); } catch {}

  process.stdout.write(hookOutput + '\n');
}

/**
 * A silent skip is indistinguishable from a broken install, so the gate names
 * the way out of an unenrolled workspace — once per session, for every host
 * (the project prompt above is buddy-only; this one is not). Gated by
 * TEAMAI_BIND_PROMPT_ENABLED like that prompt.
 */
function unenrolledNotice(context: LocalAgentContext, workspacePath: string): void {
  // Only notice once per session — use a temp marker file keyed by sessionId
  const marker = hintMarkerPath('teamai-unenrolled', context.event?.sessionId || `ppid-${process.ppid}`);

  if (bindingHintMarkerFresh(marker)) return;

  const text = [
    `[teamai] This workspace is not enrolled, so project skills, rules, and MCP servers are not synced here: ${workspacePath}`,
    'User-level registration and plugins still run. Run `teamai bind-project` once in it to enroll — bind a ClawPro project, or `--skip` to enroll without one.',
  ].join('\n');

  const hookOutput = JSON.stringify({
    hookSpecificOutput: {
      hookEventName: context.event?.type === 'prompt_submit' ? 'UserPromptSubmit' : 'SessionStart',
      additionalContext: text,
    },
  });

  try { fs.writeFileSync(marker, String(Date.now())); } catch {}

  process.stdout.write(hookOutput + '\n');
}

function isEphemeralTaskDir(dir: string): boolean {
  const segments = dir.split(path.sep);
  const wbIdx = segments.lastIndexOf('WorkBuddy');

  if (wbIdx < 0 || wbIdx >= segments.length - 1) return false;

  return /^\d{4}-\d{2}-\d{2}/.test(segments[wbIdx + 1]);
}

async function isUserHomeDir(dir: string): Promise<boolean> {
  return await canonicalizeWorkspacePath(dir) === await canonicalizeWorkspacePath(getUserHome());
}

/**
 * HOME is never a workspace: it is the user scope's root, so a project scope
 * there would scan and deliver into the same tool dirs as the user scope. A
 * session opened in HOME has no workspace; under a dotfiles repo rooted at
 * HOME, a subdirectory is its own workspace rather than HOME.
 */
async function resolveWorkspacePath(cwd?: string): Promise<string | undefined> {
  if (!cwd) return undefined;
  const absolute = path.resolve(cwd);

  if (isEphemeralTaskDir(absolute)) return undefined;

  if (await isUserHomeDir(absolute)) return undefined;

  try {
    const { stdout } = await execFileAsync('git', ['-C', absolute, 'rev-parse', '--show-toplevel']);
    const root = stdout.trim();

    if (root && !await isUserHomeDir(root)) return await canonicalizeWorkspacePath(root);
  } catch {
    // not inside a git repo
  }

  return await canonicalizeWorkspacePath(absolute);
}

async function resolveAgentWorkspacePath(config: LocalAgentConfig, tool?: string, cwd?: string): Promise<string | undefined> {
  if ((tool === 'openclaw' || tool === 'hermes') && cwd) {
    const exact = await canonicalizeWorkspacePath(path.resolve(cwd));

    if (config.workspaceBindings[exact]?.ideType === tool) return exact;
  }

  return resolveWorkspacePath(cwd);
}

interface ReportedResource {
  slug: string;
  version?: string;
  display_name?: string;
  source: string;
}

/** The rule kinds the backend stores: a rules file, an inlined prompt, a runtime hook. */
type ReportedRuleType = 'rule' | 'prompt' | 'hook';

/** A rule as the report sends it: its inventory entry plus the delivery kind. */
interface ReportedRule extends ReportedResource {
  rule_type: ReportedRuleType;
}

/**
 * Scan a tool's on-disk skills directory. Enterprise skills matched by on-disk
 * directory name keep the manifest's server slug and version so report matches
 * sync's catalog; local skills fall back to SKILL.md front-matter and dir name.
 */
async function scanSkillsFromDisk(
  skillsDir: string,
  manifestSkillsByDir: Map<string, { slug: string; entry: ManifestResource }>,
  workspaceOnly = false,
): Promise<ReportedResource[]> {
  if (!(await pathExists(skillsDir))) return [];

  if (workspaceOnly && await fs.promises.realpath(skillsDir) !== skillsDir) return [];

  const dirs = (await listDirs(skillsDir)).filter((name) => !name.startsWith('.') && !name.startsWith('_'));
  const results: ReportedResource[] = [];

  for (const dir of dirs) {
    const skillMd = path.join(skillsDir, dir, 'SKILL.md');

    const exists = workspaceOnly
      ? await fs.promises.lstat(skillMd).then((stat) => stat.isFile(), () => false)
      : await pathExists(skillMd);

    if (!exists) continue;
    const fm = await readFrontmatter(skillMd);
    const displayName = fm.name || dir;
    const diskVersion = fm.version != null ? String(fm.version) : undefined;
    const owned = manifestSkillsByDir.get(dir);
    results.push(owned
      ? {
          slug: owned.slug,
          version: owned.entry.version ?? diskVersion,
          display_name: displayName,
          source: 'enterprise',
        }
      : {
          slug: workspaceOnly ? dir : displayName,
          version: diskVersion,
          display_name: displayName,
          source: 'local',
        });
  }

  return results.sort((a, b) => a.slug.localeCompare(b.slug));
}

/**
 * Scan a tool's on-disk rules directory. Every `.md` file (recursively) is one
 * installed rule; the slug is its path relative to the rules dir without the
 * `.md` extension.
 */
async function scanRulesFromDisk(rulesDir: string): Promise<ReportedRule[]> {
  if (!(await pathExists(rulesDir))) return [];
  // Cursor stores rules as `.mdc`, every other tool as `.md`; match by stem so
  // a Cursor agent still reports its installed rules.
  const files = await listFilesRecursive(rulesDir);
  const results: ReportedRule[] = [];
  const seen = new Set<string>();

  for (const file of files) {
    const slug = ruleStemFromFilename(file);

    if (slug === null) continue;

    if (seen.has(slug)) continue; // Same rule under both extensions
    seen.add(slug);

    // Skip CLI built-in / legacy rules (e.g. teamai-recall) so they are not
    // reported as user-installed resources — mirrors the pull/uninstall filter.
    if (EXCLUDED_RULE_NAMES.has(path.basename(slug)) || EXCLUDED_RULE_NAMES.has(slug)) continue;
    results.push({
      slug,
      display_name: slug,
      source: 'local',
      rule_type: 'rule',
    });
  }

  return results.sort((a, b) => a.slug.localeCompare(b.slug));
}

/** Index manifest skill entries for one scope and tool by their on-disk directory name. */
function collectManifestSkillsByDir(
  manifest: LocalAgentManifest,
  scope: LocalAgentScope,
  workspacePath: string | undefined,
  tool: string,
): Map<string, { slug: string; entry: ManifestResource }> {
  const byDir = new Map<string, { slug: string; entry: ManifestResource }>();

  for (const manifestScope of reportManifestScopes(manifest, scope, workspacePath)) {
    for (const [slug, entry] of Object.entries(manifestScope.skills ?? {})) {
      if (!manifestEntryReachesTool(entry, tool)) continue;
      const dirName = entry.dir_name ?? slug;
      const existing = byDir.get(dirName);

      if (!existing || (entry.installed_at ?? '') > (existing.entry.installed_at ?? '')) {
        byDir.set(dirName, { slug, entry });
      }
    }
  }

  return byDir;
}

/** The manifest scopes whose entries own a report scope; `instance` is the pre-2 user key. */
function reportManifestScopes(
  manifest: LocalAgentManifest,
  scope: LocalAgentScope,
  workspacePath?: string,
): ManifestScope[] {
  const keys = scope === 'project' ? [scopeKey('project', workspacePath)] : ['user', 'instance'];

  return keys.flatMap((key) => manifest.scopes[key] ? [manifest.scopes[key]] : []);
}

/** Whether a manifest entry names this tool; an older entry records no tools, so its copy on disk decides. */
function manifestEntryReachesTool(entry: ManifestResource, tool: string): boolean {
  return entry.tools === undefined || entry.tools.length === 0
    || entry.tools.some((name) => normalizeAgentType(name) === normalizeAgentType(tool));
}

async function fileHoldsBlock(file: string | null | undefined, start: string, end: string): Promise<boolean> {
  if (!file) return false;
  const content = await readFileSafe(file);

  return content !== null && content.includes(start) && content.includes(end);
}

/** Whether this tool's user-scope file now holds the team-rules block the rules sync writes. */
async function holdsInlineRulesBlock(tool: string, install: Install): Promise<boolean> {
  const location = await inlineRulesLocationOf(tool, install);
  const own = location === null ? null : ownOf(location);
  const file = own?.kind === 'file' ? own.path : null;

  // Hermes keeps its block under the legacy `rules` markers; every other
  // inline tool uses the team-rules pair.
  return await fileHoldsBlock(file, TEAMAI_TEAM_RULES_START, TEAMAI_TEAM_RULES_END)
    || await fileHoldsBlock(file, TEAMAI_RULES_START, TEAMAI_RULES_END);
}

/** Whether this tool's instruction file now holds the claudemd block the prompt sync writes. */
async function holdsPromptBlock(tool: string, install: Install): Promise<boolean> {
  const own = ownOf(await locate(tool, 'blocks', install));

  return await fileHoldsBlock(own?.kind === 'file' ? own.path : null, TEAMAI_CLAUDEMD_START, TEAMAI_CLAUDEMD_END);
}

async function collectReportedRules(input: {
  manifest: LocalAgentManifest;
  scope: LocalAgentScope;
  workspacePath?: string;
  tool: string;
  install: Install;
  diskRules: ReportedRule[];
}): Promise<ReportedRule[]> {
  const scopes = reportManifestScopes(input.manifest, input.scope, input.workspacePath);
  const entries = new Map<string, ManifestResource>();

  for (const scope of scopes) {
    for (const [slug, entry] of Object.entries(scope.rules ?? {})) if (!entries.has(slug)) entries.set(slug, entry);
  }

  const rules = new Map<string, ReportedRule>();

  for (const disk of input.diskRules) {
    const entry = entries.get(disk.slug);
    const owned = entry !== undefined && manifestEntryReachesTool(entry, input.tool);
    rules.set(disk.slug, owned
      ? { ...disk, version: entry.version, display_name: entry.display_name ?? disk.display_name, source: 'enterprise' }
      : disk);
  }

  const inline = input.scope === 'user' && await holdsInlineRulesBlock(input.tool, input.install);

  const runtime = input.scope === 'project'
    && (getsRulesFromSessionHook(input.tool) || getsRulesFromExtension(input.tool));

  if (inline || runtime) {
    for (const [slug, entry] of entries) {
      if (!manifestEntryReachesTool(entry, input.tool)) continue;

      if (rules.has(slug)) continue;
      rules.set(slug, {
        slug,
        version: entry.version,
        display_name: entry.display_name ?? slug,
        source: 'enterprise',
        rule_type: 'rule',
      });
    }
  }

  let promptsHeld: boolean | undefined;
  const holdsPrompt = async (): Promise<boolean> => (promptsHeld ??= await holdsPromptBlock(input.tool, input.install));

  for (const scope of scopes) {
    for (const [slug, entry] of Object.entries(scope.claudemd ?? {})) {
      // A manifest rules entry names this slug's delivery as a rule; a disk file
      // alone is the leftover a prompt replaces.
      if (rules.get(slug)?.source === 'enterprise') continue;

      const reached = entry.tools === undefined || entry.tools.length === 0
        ? await holdsPrompt()
        : manifestEntryReachesTool(entry, input.tool);

      if (!reached) continue;
      rules.set(slug, {
        slug,
        version: entry.version,
        display_name: entry.display_name ?? slug,
        source: 'enterprise',
        rule_type: 'prompt',
      });
    }
  }

  return [...rules.values()].sort((a, b) => a.slug.localeCompare(b.slug));
}

/**
 * Scan the managed-mcp manifest for a given scope and return MCP servers as
 * ReportedResource entries. Only servers tracked in managed-mcp.json (i.e.
 * installed via HTTP distribution) are reported with source = 'enterprise'.
 *
 * Results are scoped to the current `tool` so a report never leaks another
 * tool's MCP inventory. The manifest is keyed by the same key the installer
 * writes under (see `installMcpServer`): the key of the file the server lands
 * in, `${tool}:project` for a tool with a project MCP file and `tool` for a tool
 * that keeps every scope's servers in its user config (`mcpScopeFor`), as a pull
 * keys it. `tool` is the raw hook-context value (not run through
 * normalizeAgentType), matching how the installer keys the manifest.
 */
async function scanMcpFromManifest(
  scope: 'user' | 'project',
  tool: string,
  projectRoot?: string,
): Promise<ReportedResource[]> {
  const { resolveDataHomeForScope } = await import('./config.js');
  const dataHome = await resolveDataHomeForScope(scope, projectRoot);

  // Project scope reads THIS worktree's own manifest file (per-worktree under the
  // partition; migrates legacy shared records on first read). User scope reads the
  // single global file. Either way every record in the loaded file belongs to this
  // scope, so no key filtering is needed.
  let manifest: ManagedMcpManifest;

  if (scope === 'project' && projectRoot) {
    const { loadProjectMcpManifest } = await import('./utils/mcp-manifest.js');
    ({ manifest } = await loadProjectMcpManifest(dataHome, projectRoot));
  } else {
    manifest = (await readJson<ManagedMcpManifest>(managedMcpManifestPath(dataHome))) ?? {};
  }

  // The installer keys a record by where it writes, which for a tool with no project MCP file is the user config.
  const manifestScope = mcpScopeFor(tool, scope);
  const keys = [managedMcpManifestKey(tool, manifestScope === 'project')];

  // A workspace record written before that key followed the place is still this workspace's server.
  if (manifestScope !== scope) keys.push(managedMcpManifestKey(tool, scope === 'project'));
  const records = keys.flatMap((key) => manifest[key] ?? []);

  if (records.length === 0) return [];

  const seen = new Set<string>();
  const results: ReportedResource[] = [];

  for (const rec of records) {
    if (!rec.name || seen.has(rec.name)) continue;
    seen.add(rec.name);
    results.push({ slug: rec.name, source: 'enterprise' });
  }

  return results.sort((a, b) => a.slug.localeCompare(b.slug));
}

interface ReportedModel {
  provider: string;
  model_id: string;
  name?: string;
  source: string;
}

/**
 * Scan the models a tool can currently use, as configured on disk. The server
 * requires both `provider` and `model_id`, so entries that cannot supply them
 * are dropped rather than reported as incomplete. `source` is derived from the
 * model manifest, mirroring how skills/rules classify enterprise vs local.
 *
 * Only CodeBuddy, WorkBuddy, and Claude keep a discoverable model config;
 * every other tool reports nothing. User-owned models are omitted: the
 * backend cannot resolve them, so only entries still matching a TeamAI
 * delivery are reported.
 */
function buddyModelsPath(agentKind: BuddyAgentKind, workspacePath?: string): string {
  return workspacePath
    ? path.join(workspacePath, '.codebuddy', 'models.json')
    : path.join(getUserHome(), `.${agentKind}`, 'models.json');
}

function modelConfigDisplayPath(filePath: string): string {
  if (filePath.endsWith(`${path.sep}.codebuddy${path.sep}models.json`)) {
    return '.codebuddy/models.json';
  }

  if (filePath.endsWith(`${path.sep}.workbuddy${path.sep}models.json`)) {
    return '~/.workbuddy/models.json';
  }

  return path.basename(filePath);
}

/** A CodeBuddy or WorkBuddy models.json: an array of entries, or an object holding them under `models`. */
const BuddyModelsFileSchema = z.union([z.array(z.unknown()), z.object({ models: z.array(z.unknown()) })]);

/** The fields of a Buddy model entry a report reads. */
const ReportedBuddyEntrySchema = z.object({ id: OptionalText, vendor: OptionalText, name: OptionalText });

/** The custom model option TeamAI sets in Claude's settings.json `env`. */
const ClaudeCustomModelSettingsSchema = z.object({
  env: z.object({ ANTHROPIC_CUSTOM_MODEL_OPTION: OptionalText, ANTHROPIC_CUSTOM_MODEL_OPTION_NAME: OptionalText }),
});

async function scanModelsFromDisk(tool: string, workspacePath?: string): Promise<ReportedModel[]> {
  const manifest = (await readJson<ModelConfigManifest>(getModelManifestPath())) ?? {};
  const agentKind = modelAgentKind(tool);

  if (agentKind !== undefined && (agentKind === 'openclaw' || agentKind === 'hermes' || agentKind === 'dsh' || agentKind === 'grok' || agentKind === 'codex')) {
    if (workspacePath) return [];
    const key = tool === 'codex-internal' || tool === 'tcodex' ? tool : agentKind;
    const record = manifest.deliveredModels?.[key];

    return record ? scanDeliveredModels(agentKind, record) : [];
  }

  if (agentKind === 'codebuddy' || agentKind === 'workbuddy') {
    const scopeManifest = workspacePath ? manifest.workspaceModels?.[workspacePath] : manifest;

    const providers = scopeManifest?.providersByAgent?.[agentKind]
      ?? (!workspacePath && agentKind !== 'workbuddy' ? manifest.providers : undefined)
      ?? {};

    const file = BuddyModelsFileSchema.safeParse(await readJson(buddyModelsPath(agentKind, workspacePath)));
    const entries = !file.success ? [] : Array.isArray(file.data) ? file.data : file.data.models;

    const owned = (agentKind === 'codebuddy'
      ? scopeManifest?.codebuddy
      : scopeManifest?.workbuddy) ?? {};

    const results: ReportedModel[] = [];

    for (const candidate of entries) {
      const entry = ReportedBuddyEntrySchema.safeParse(candidate);

      if (!entry.success) continue;
      const { id, vendor, name } = entry.data;

      if (!id) continue;

      if (!vendor) continue;

      // CodeBuddy / WorkBuddy may normalize a model entry by adding capability
      // metadata. The manifest's model id is the durable proof that TeamAI
      // delivered it; requiring an exact object hash would hide such entries.
      if (owned[id] === undefined || providers[id] !== vendor) continue;
      results.push(name ? { provider: vendor, model_id: id, name, source: 'enterprise' } : { provider: vendor, model_id: id, source: 'enterprise' });
    }

    return results;
  }

  if (agentKind === 'claude' && !workspacePath) {
    const providers = manifest.providersByAgent?.claude ?? manifest.providers ?? {};

    const settings = ClaudeCustomModelSettingsSchema.safeParse(await readJson(path.join(await claudeUserRoot(), 'settings.json')));
    const env = settings.data?.env;

    if (!env) return [];

    const { ANTHROPIC_CUSTOM_MODEL_OPTION: modelId, ANTHROPIC_CUSTOM_MODEL_OPTION_NAME: name } = env;

    if (!modelId) return [];
    const managed = manifest.claudeEnv?.ANTHROPIC_CUSTOM_MODEL_OPTION;

    if (managed === undefined || entryHash(modelId) !== managed) return [];
    const provider = providers[modelId];

    if (!provider) return [];

    return [name ? { provider, model_id: modelId, name, source: 'enterprise' } : { provider, model_id: modelId, source: 'enterprise' }];
  }

  return [];
}

/**
 * Remove workspace bindings whose directory no longer exists on disk.
 *
 * Workspace bindings are only ever added, never removed, so a deleted
 * project directory would otherwise be reported forever and the server
 * (full-sync snapshot) could never drop it. This prunes such stale
 * entries in place. Applies to skipped ('__skipped__') and pending
 * ('__pending__') entries (projectId 0) too — a deleted directory should not leave a permanent sentinel.
 * A binding on HOME, which earlier releases could record, is pruned as well:
 * HOME is never a workspace (see resolveWorkspacePath).
 *
 * @param config - Loaded local-agent config; its workspaceBindings map is mutated in place.
 * @returns True if at least one binding was removed.
 */
export async function pruneDeadWorkspaceBindings(config: LocalAgentConfig): Promise<boolean> {
  let changed = false;

  for (const workspacePath of Object.keys(config.workspaceBindings)) {
    if (await isUserHomeDir(workspacePath)) {
      delete config.workspaceBindings[workspacePath];
      changed = true;
      continue;
    }

    try {
      await fs.promises.stat(workspacePath);
    } catch (error) {
      // Only prune when the directory is confirmed gone (ENOENT). Transient
      // failures — permission errors, unreachable network mounts — must NOT
      // delete a still-valid binding, or the server's full-sync snapshot
      // would drop that workspace's resources.
      if (errnoCode(error) === 'ENOENT') {
        delete config.workspaceBindings[workspacePath];
        changed = true;
      } else {
        log.debug(
          `local-agent: keeping workspace binding ${workspacePath} despite stat error: ${messageOf(error)}`,
        );
      }
    }
  }

  return changed;
}

/**
 * Stamps the workspace binding's owning tool when the hook fires from that tool's own process.
 * Because hooks are invoked from within the tool's process, cwd === binding.path is the
 * authoritative signal that this binding belongs to the triggering tool.
 *
 * Returns true if the binding was modified (caller should persist config), false otherwise.
 */
export function stampWorkspaceTool(
  config: LocalAgentConfig,
  currentPath: string | null | undefined,
  tool: string,
): boolean {
  if (!currentPath) return false;
  const binding = config.workspaceBindings[currentPath];

  if (!binding) return false;
  const normalized = normalizeAgentType(tool);

  if (binding.ideType === normalized) return false;
  binding.ideType = normalized;

  return true;
}

/**
 * Select the workspace paths that belong to the current tool for reporting.
 *
 * A binding belongs to the current tool when its stamped ideType matches, or —
 * for the not-yet-attributed current cwd — when it is the workspace the hook
 * fired from. An empty/absent ideType on a non-cwd binding is treated as
 * unattributed and excluded (it self-heals once its owning tool reports from it).
 */
function selectToolWorkspaces(
  config: LocalAgentConfig,
  currentPath: string | null | undefined,
  currentTool: string,
): string[] {
  const paths = new Set<string>(Object.keys(config.workspaceBindings));

  if (currentPath) paths.add(currentPath);

  return Array.from(paths).filter((wsPath) => {
    const b = config.workspaceBindings[wsPath];
    const wsTool = (b?.ideType || undefined) ?? (wsPath === currentPath ? currentTool : undefined);

    return wsTool === currentTool;
  });
}

/**
 * Paths this tool reports. The hook's own directory is included only when it
 * is enrolled, so an unbound checkout does not become a project_id 0 binding.
 */
async function selectEnrolledToolWorkspaces(
  config: LocalAgentConfig,
  context: { cwd?: string; tool?: string },
  sessionPath: string | null | undefined,
): Promise<{ enrolled: boolean; paths: string[] }> {
  const enrolled = !sessionPath || await enrollWorkspace(config, context.cwd, sessionPath);
  const currentTool = normalizeAgentType(context.tool ?? 'workbuddy');

  return {
    enrolled,
    paths: selectToolWorkspaces(config, enrolled ? sessionPath : undefined, currentTool),
  };
}

/** Identity fields shared by the local-agent report/sync payloads. */
export type AgentIdentityPayload = { agent_type: string; local_agent_id: string; machine_id: string };

/**
 * What a report sends for one scope. A list is left out when empty: the
 * server reads a present list as the scope's full snapshot.
 */
type ReportedScopeResources = {
  skills?: ReportedResource[];
  rules?: ReportedRule[];
  mcps?: ReportedResource[];
  models?: ReportedModel[];
};

/** A workspace bound to this agent, as the report and sync payloads name it. */
type ReportedWorkspace = { path: string; name: string; ide_type: string; project_id: number | undefined };

/** The body of a local-agent report. */
export type ReportPayload = AgentIdentityPayload & {
  agent_version: string;
  host_name: string;
  os: string;
  default_workspace?: string;
  runtime_type?: 'hermes';
  runtime_profile?: string;
  started_at?: string;
  last_status: string;
  user_level: { group_id: number | undefined } & ReportedScopeResources;
  workspaces?: Array<ReportedWorkspace & ReportedScopeResources>;
};

/** The body of a local-agent sync. `workspaces` stays the full list; `active_workspace` is the hook's cwd. */
export type SyncPayload = AgentIdentityPayload & {
  status: string;
  active_workspace?: string;
  workspaces?: ReportedWorkspace[];
};

/**
 * Identity fields shared by the local-agent report/sync payloads.
 * Centralised so a new identity field only changes one place.
 */
export function buildAgentIdentityPayload(
  context: LocalAgentContext,
  tool?: string,
): AgentIdentityPayload {
  return {
    agent_type: normalizeAgentType(tool ?? context.tool ?? 'workbuddy'),
    local_agent_id: resolveLocalAgentId(context),
    machine_id: getMachineId(),
  };
}

const OpenclawAgentListSchema = z.array(z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/),
  workspace: z.string(),
  isDefault: z.boolean().optional(),
}));

async function openclawDefaultWorkspace(): Promise<string> {
  try {
    // oxlint-disable-next-line teamai/launch-through-workflows -- This command reads the native roster without running an agent.
    const listing = await probeBinary('openclaw', ['agents', 'list', '--json']);
    const agents = OpenclawAgentListSchema.parse(parseJson(listing));
    const defaults = agents.filter((agent) => agent.isDefault === true);
    const main = agents[0];
    const legacyMain = agents.length === 1 && main?.id === 'main' && main.isDefault === undefined ? main : undefined;
    const selected = defaults.length === 1 ? defaults[0] : legacyMain;

    if (!selected || !path.isAbsolute(selected.workspace)) return '';

    // Match the recorded workspace identity without promoting an agent inside a checkout to its Git root.
    const canonical = await fs.promises.realpath(selected.workspace);

    return (await fs.promises.stat(canonical)).isDirectory() ? canonical : '';
  } catch {
    return '';
  }
}

const HermesTerminalConfigSchema = z.object({
  terminal: z.object({ backend: z.string().optional(), cwd: z.string().optional() }).optional(),
});

const IMATE_HERMES_WORKSPACE = '/data/projects';

async function canonicalHermesA2aProfile(home = process.env.HERMES_HOME?.trim() || toolHome('hermes')): Promise<string | undefined> {
  if (!A2aRuntimePathSchema.safeParse(home).success) return undefined;

  try {
    const profile = await fs.promises.realpath(home);

    return A2aRuntimePathSchema.safeParse(profile).success && (await fs.promises.stat(profile)).isDirectory() ? profile : undefined;
  } catch {
    return undefined;
  }
}

async function resolveHermesA2aRuntime(
  profile: string, bindings: LocalAgentConfig['workspaceBindings'], env = process.env,
): Promise<HermesA2aRuntime | null | undefined> {
  try {
    const raw = await readFileSafe(getHermesConfigPath(profile));

    if (raw === null) return undefined;
    const { terminal } = HermesTerminalConfigSchema.parse(parseYaml(raw) ?? {});
    const backend = env.TERMINAL_ENV?.trim() || terminal?.backend?.trim() || 'local';

    if (backend !== 'local') return null;
    const configuredCwd = terminal?.cwd?.trim();
    const gatewayCwd = env.TERMINAL_CWD?.trim();
    const binding = bindings[IMATE_HERMES_WORKSPACE];

    // Hermes substitutes the Gateway user's home for an implicit terminal cwd.
    const useImateWorkspace = profile === path.join(IMATE_HERMES_WORKSPACE, '.hermes')
      && (!configuredCwd || terminal?.cwd === '.') && binding?.ideType === 'hermes' && binding.projectId > 0
      && (!gatewayCwd || (path.isAbsolute(gatewayCwd) && await isUserHomeDir(gatewayCwd)));

    const cwd = useImateWorkspace ? IMATE_HERMES_WORKSPACE : gatewayCwd || configuredCwd;

    if (!cwd || !A2aRuntimePathSchema.safeParse(cwd).success) return null;

    const workspace = await fs.promises.realpath(cwd).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;

      throw error;
    });

    if (!workspace || (useImateWorkspace && workspace !== IMATE_HERMES_WORKSPACE)
      || !(await fs.promises.stat(workspace)).isDirectory()) return null;

    return HermesA2aRuntimeSchema.safeParse({ profile, workspace }).data ?? null;
  } catch {
    return undefined;
  }
}

const A2aWorkspaceBindingSchema = z.object({
  id: z.number().int().positive(),
  project_id: z.number().int().positive(),
  workspace: z.string().min(1).max(512),
  runtime_profile: A2aRuntimePathSchema.optional(),
});

async function reportA2aWorkspace(
  config: LocalAgentConfig,
  tag: string,
  context: LocalAgentContext & { tool: A2aTool },
  workspace: string,
  instanceId: string,
  bindingTaskId?: number,
  hermesRuntime?: HermesA2aRuntime,
): Promise<void> {
  const body = await buildReportPayload(config, context, workspace || undefined);

  if (context.tool === 'hermes') {
    body.runtime_type = 'hermes';
    body.default_workspace = workspace;
    body.runtime_profile = hermesRuntime?.profile ?? '';
  }

  const response = await localAgentFetch<{ instance_id?: string }>(config, tag, 'report', {
    method: 'POST', body: JSON.stringify({ ...body, a2a_binding_task_id: bindingTaskId }), redirect: 'error',
  }, { tool: context.tool });

  if (response?.instance_id !== instanceId) throw new Error(`${context.tool === 'openclaw' ? 'OpenClaw' : 'Hermes'} A2A report returned a different instance`);
}

async function readA2aControl(config: LocalAgentConfig, tag: string, identity: AgentIdentityPayload, tool: A2aTool) {
  return localAgentFetch<{
    ok?: boolean;
    plugin_config_revision?: unknown;
    a2a_workspace_binding?: unknown;
  }>(config, tag, 'sync', {
    method: 'POST',
    body: JSON.stringify({ ...identity, status: 'running', a2a_control: true }),
    redirect: 'error',
  }, { redactResponseLog: true, tool });
}

/** One Gateway tick, independent of per-workspace/session enrollment. */
async function runA2aControl(tool: A2aTool, refreshReport: boolean): Promise<boolean> {
  const eligible = tool === 'openclaw' ? canRunOpenClawA2aControl : canRunHermesA2aControl;
  const stored = await loadLocalAgentConfig({ dryRun: true, envFallback: false });

  if (!stored || !eligible(stored)) return true;

  if (!await acquireLocalAgentLock()) return false;

  try {
    const config = await loadLocalAgentConfig({ envFallback: false });

    if (!config || !eligible(config)) return true;

    const context = { tool };
    const tag = localAgentTag(context);
    const identity = buildAgentIdentityPayload(context);
    const instanceId = deriveInstanceId(tool, identity.local_agent_id.toLowerCase());
    let resolvedHermes: HermesA2aRuntime | null | undefined;

    if (tool === 'hermes') {
      const profile = await canonicalHermesA2aProfile();

      if (!profile || !await isHermesA2aOwner(config.endpoint, profile)) return true;
      resolvedHermes = await resolveHermesA2aRuntime(profile, config.workspaceBindings);
    }

    if (tool === 'hermes' && !resolvedHermes) {
      if (resolvedHermes === undefined) return false;

      try {
        if (refreshReport) await reportA2aWorkspace(config, tag, context, '', instanceId);
      } finally {
        const slug = A2A_PLUGIN_PREFIX + a2aPluginScope(config.endpoint, instanceId);

        await removeA2aPluginsBeforeHandoff(config, slug);
      }

      return true;
    }

    const hermesRuntime = resolvedHermes ?? undefined;
    let workspace = hermesRuntime?.workspace ?? (refreshReport ? await openclawDefaultWorkspace() : undefined);

    if (refreshReport && workspace) await reportA2aWorkspace(config, tag, context, workspace, instanceId, undefined, hermesRuntime);

    let response = await readA2aControl(config, tag, identity, tool);

    if (response?.ok !== true) return false;

    const binding = A2aWorkspaceBindingSchema.safeParse(response.a2a_workspace_binding).data;

    if (binding) {
      workspace ??= await openclawDefaultWorkspace();

      // Native discovery can transiently fail while the Gateway is changing.
      if (!workspace) return false;

      const { projected, error } = await prepareA2aWorkspaceBinding(config, binding, workspace, tool, hermesRuntime);

      if (projected) {
        // Let the server verify the intent is still current before changing
        // local state. The acknowledgement attests that it reached disk.
        await reportA2aWorkspace(projected, tag, context, workspace, instanceId, binding.id, hermesRuntime);

        if (projected !== config) await saveLocalAgentConfig(projected);
      }

      await localAgentFetch(config, tag, 'ack', {
        method: 'POST',
        body: JSON.stringify({
          id: binding.id, type: 'bind_a2a_workspace', local_agent_id: identity.local_agent_id,
          status: error ? 'failed' : 'success', error,
        }),
        redirect: 'error',
      }, { tool });

      // Read the revision created by a successful acknowledgement, since
      // the previous revision could still be 'absent'.
      if (!error) response = await readA2aControl(config, tag, identity, tool);
    }

    const revision = A2aPluginRevisionSchema.safeParse(response?.plugin_config_revision).data;

    if (response?.ok === true && revision) await scheduleA2aPlugins(config, identity, revision, instanceId, hermesRuntime);

    return response?.ok === true && (!refreshReport || Boolean(workspace));
  } catch (error) {
    const name = tool === 'openclaw' ? 'OpenClaw' : 'Hermes';
    log.debug(`[local-agent] ${name} A2A control tick failed: ${messageOf(error)}`);

    return false;
  } finally {
    await releaseLock(localAgentLockPath());
  }
}

export async function runOpenClawA2aControl(refreshReport: boolean): Promise<boolean> {
  return runA2aControl('openclaw', refreshReport);
}

export async function runHermesA2aControl(refreshReport: boolean): Promise<boolean> {
  return runA2aControl('hermes', refreshReport);
}

function parseKnotSkillDisplayName(content: string, fallback: string): string {
  const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);

  if (!match) return fallback;
  const nameLine = match[1]?.match(/^name\s*:\s*(.+)$/m)?.[1]?.trim();

  if (!nameLine) return fallback;
  const unquoted = nameLine.replace(/^(['"])([\s\S]*)\1$/, '$2').trim();

  return unquoted && unquoted.length <= 64 && !/[\0\r\n]/.test(unquoted) ? unquoted : fallback;
}

export async function scanKnotA2aSkills(workspace: string): Promise<Array<ReportedResource & { content_sha256: string }>> {
  const root = path.join(workspace, '.agent', 'skills');
  const maxSkillBytes = 1024 * 1024;

  if (await fs.promises.realpath(root).catch(() => null) !== root) return [];

  const skills: Array<ReportedResource & { content_sha256: string }> = [];

  for (const slug of (await listDirs(root)).sort()) {
    if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(slug)) continue;
    const file = path.join(root, slug, 'SKILL.md');
    const info = await fs.promises.lstat(file).catch(() => null);

    if (!info?.isFile() || info.size === 0 || await fs.promises.realpath(file).catch(() => null) !== file) continue;

    if (info.size > maxSkillBytes) {
      log.warn(`Skipping Knot skill "${slug}": SKILL.md (${info.size} bytes) exceeds the ${maxSkillBytes}-byte A2A limit.`);
      continue;
    }

    const handle = await openRegularFileNoLink(file).catch(() => null);

    if (!handle) continue;
    let bytes: Buffer;

    try {
      const opened = await handle.stat();

      if (opened.dev !== info.dev || opened.ino !== info.ino) continue;
      const limit = info.size + 1;
      const buffer = Buffer.alloc(limit);
      let total = 0;

      while (total < limit) {
        const { bytesRead } = await handle.read(buffer, total, limit - total, total);

        if (bytesRead === 0) break;
        total += bytesRead;
      }

      bytes = buffer.subarray(0, total);
    } finally {
      await handle.close();
    }

    if (bytes.length !== info.size) continue;
    const displayName = parseKnotSkillDisplayName(bytes.toString('utf8'), slug);
    skills.push({ slug, display_name: displayName, source: 'local', content_sha256: createHash('sha256').update(bytes).digest('hex') });
  }

  return skills;
}

type KnotControlOutcome = 'ok' | 'failed' | 'revoked';

async function runKnotA2aControlDetailed(workspacePath: string, refreshReport: boolean, enrollAgentId?: string): Promise<KnotControlOutcome> {
  const tool = 'knot';
  const workspace = await fs.promises.realpath(workspacePath).catch(() => undefined);

  if (!await acquireLocalAgentLock(5_000)) {
    log.warn('Knot A2A control skipped because the local agent lock is busy.');

    return 'failed';
  }

  let stage = 'checking device enrollment';
  let pendingReconcile: { config: LocalAgentConfig; tag: string; request: A2aPluginRequest } | undefined;
  let revokeCleanup: { config: LocalAgentConfig; scope: string } | undefined;

  try {
    const config = await loadLocalAgentConfig({ envFallback: false });

    if (!config || !canRunA2aControl(config, tool)) throw new Error('Knot requires Linux and its own ClawPro access token.');
    const binding = config.knotWorkspaceBinding;
    const legacyAgentId = process.env.CLAWPRO_A2A_KNOT_APPROVED_BOT_ID;
    const persisted = config.knotRuntime;

    const runtime = KnotA2aRuntimeSchema.safeParse({
      agentId: enrollAgentId ?? persisted?.agentId ?? legacyAgentId,
      workspace,
    }).data;

    const context: LocalAgentContext = { tool, knotAgentId: runtime?.agentId ?? persisted?.agentId };
    const identity = buildAgentIdentityPayload(context);
    const tag = localAgentTag(context);
    const instanceId = deriveInstanceId(tool, identity.local_agent_id.toLowerCase());
    const scope = a2aPluginScope(config.endpoint, instanceId);
    revokeCleanup = { config, scope };

    if (enrollAgentId !== undefined && (!refreshReport || !runtime || await isUserHomeDir(runtime.workspace))) {
      throw new Error('Knot enrollment requires a verified Agent ID and its actual workspace.');
    }

    if (persisted && (persisted.agentId !== runtime?.agentId || persisted.workspace !== workspace)) {
      throw new Error('The Knot device is already registered to a different Bot or workspace.');
    }

    if (enrollAgentId !== undefined && binding && binding.workspace !== workspace) {
      throw new Error('The Knot device already has a project binding in a different workspace.');
    }

    const base = { ...identity, host_name: os.hostname(), os: os.platform(), last_status: 'running' };

    const report = async (body: Partial<ReportPayload> & { knot_agent_id?: string }) => {
      const result = await localAgentFetch<{ instance_id?: string }>(config, tag, 'report', {
        method: 'POST', body: JSON.stringify(body), redirect: 'error',
      }, { tool });

      if (result?.instance_id !== instanceId) throw new Error('Knot A2A report returned a different instance.');
    };

    if (!runtime || (binding && binding.workspace !== runtime.workspace)) {
      stage = 'withdrawing the approved workspace';

      try {
        await report({ ...base, default_workspace: '', knot_agent_id: '' });
      } finally {
        await removeA2aPluginsBeforeHandoff(config, A2A_PLUGIN_PREFIX + scope);
      }

      return 'failed';
    }

    if (refreshReport) {
      stage = 'checking Knot CLI';
      const { stdout } = await execFileAsync('knot-cli', ['--version'], { timeout: 5_000, maxBuffer: 4_096, cwd: runtime.workspace });
      const version = stdout.match(/\bv?(\d+\.\d+\.\d+)\b/)?.[1];

      if (!version) throw new Error('Could not detect the Knot CLI version.');

      // Bind an unbound token (or heartbeat before project binding) with a basic report.
      // Once enrolled and bound, report the full workspace scope directly in one request.
      if (!persisted || !binding) {
        stage = 'reporting the Knot device';
        await report({ ...base, agent_version: version });

        if (!persisted && enrollAgentId !== undefined) {
          await saveLocalAgentConfig({ ...config, knotRuntime: runtime });
          config.knotRuntime = runtime;
        }

        if (!binding) {
          log.success(`Knot device enrolled: ${instanceId}`);

          return 'ok';
        }
      }

      stage = 'reporting the bound Knot workspace';
      await report({
        ...base, agent_version: version, default_workspace: runtime.workspace, knot_agent_id: runtime.agentId,
        workspaces: [{ path: runtime.workspace, name: path.basename(runtime.workspace), ide_type: tool,
          project_id: binding.projectId, skills: await scanKnotA2aSkills(runtime.workspace) }],
      });
    }

    if (!binding) return 'ok';

    stage = 'reading A2A configuration';
    const response = await readA2aControl(config, tag, identity, tool);
    const revision = A2aPluginRevisionSchema.safeParse(response?.plugin_config_revision).data;

    if (response?.ok !== true || !revision) return 'failed';

    pendingReconcile = { config, tag, request: { instanceId, scope, revision, knotRuntime: runtime } };
  } catch (error) {
    const detail = redactSecrets(messageOf(error));
    log.warn(`Knot A2A control failed while ${stage}: ${detail}`);

    if (error instanceof LocalAgentHttpError && error.status === 401 && revokeCleanup) {
      try {
        await removeA2aPluginsBeforeHandoff(revokeCleanup.config, A2A_PLUGIN_PREFIX + revokeCleanup.scope);
      } catch {
        // Best-effort cleanup when the platform has revoked this device token.
      }

      return 'revoked';
    }

    return 'failed';
  } finally {
    await releaseLock(localAgentLockPath());
  }

  if (!pendingReconcile) return 'ok';

  // Run the potentially long-running sidecar installation/health check under a
  // Knot-dedicated lock so other local tools are never blocked for up to 180s.
  const reconcileLock = path.join(getLocalAgentHome(), 'knot-a2a-reconcile.lock');

  if (!await acquireLock(reconcileLock)) {
    log.info('Knot A2A plugin reconciliation is already in progress.');

    return 'ok';
  }

  try {
    const ok = await reconcileA2aPlugins(pendingReconcile.config, pendingReconcile.tag, pendingReconcile.request);

    return ok ? 'ok' : 'failed';
  } finally {
    await releaseLock(reconcileLock);
  }
}

/** A tick run by the Knot host's managed worker (or crond) under the enrolled user. */
export async function runKnotA2aControl(workspacePath: string, refreshReport: boolean, enrollAgentId?: string): Promise<boolean> {
  return (await runKnotA2aControlDetailed(workspacePath, refreshReport, enrollAgentId)) === 'ok';
}

const KnotWatcherRecordSchema = ProcessIdentitySchema.extend({
  endpoint: z.string(),
  agentId: z.string(),
  workspace: z.string(),
});

export async function stopStaleKnotWatcher(metaPath: string, expected: { endpoint: string; agentId: string; workspace: string }): Promise<boolean> {
  const existing = KnotWatcherRecordSchema.safeParse(await readJson<JsonValue>(metaPath)).data;

  if (!existing || existing.pid <= 1 || existing.pid === process.pid) return false;

  if (existing.endpoint === expected.endpoint && existing.agentId === expected.agentId && existing.workspace === expected.workspace) {
    return false;
  }

  if (await isSameProcess(existing) !== 'same') return false;

  return signalPid(existing.pid, 'SIGTERM') === 'sent';
}

/** One controller per enrolled host device. Prefer crond single-tick; --watch is fallback when crond is unavailable. */
export async function watchKnotA2aControl(workspacePath: string): Promise<boolean> {
  const workspace = await fs.promises.realpath(workspacePath).catch(() => undefined);
  const config = await loadLocalAgentConfig({ envFallback: false, dryRun: true });
  const runtime = config?.knotRuntime;

  if (!config || !runtime || runtime.workspace !== workspace || !canRunA2aControl(config, 'knot')) {
    log.warn('Register the Knot Bot and run the controller from its workspace.');

    return false;
  }

  const lock = path.join(getLocalAgentHome(), 'knot-a2a-worker.lock');
  const metaPath = path.join(getLocalAgentHome(), 'knot-a2a-worker.json');
  const expected = { endpoint: config.endpoint, agentId: runtime.agentId, workspace: runtime.workspace };

  let acquired = await acquireLock(lock);

  if (!acquired && await stopStaleKnotWatcher(metaPath, expected)) {
    const deadline = Date.now() + 3_000;

    while (!acquired && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 150));
      acquired = await acquireLock(lock);
    }
  }

  if (!acquired) {
    log.info('Knot workspace controller is already running.');

    return true;
  }

  const stopController = new AbortController();
  let wakeTimer: ReturnType<typeof setTimeout> | undefined;
  let wakeResolve: (() => void) | undefined;

  const onStop = () => {
    stopController.abort();

    if (wakeTimer) clearTimeout(wakeTimer);
    wakeResolve?.();
  };

  process.once('SIGTERM', onStop);
  process.once('SIGINT', onStop);

  try {
    await writeJsonAtomic(metaPath, { ...(await identityOf(process.pid)), startedAt: new Date().toISOString(), ...expected });
    log.info('Knot workspace controller is running.');

    while (!stopController.signal.aborted) {
      const current = await loadLocalAgentConfig({ envFallback: false, dryRun: true });

      if (!current || current.endpoint !== config.endpoint || current.agentTokens?.knot !== config.agentTokens?.knot
        || !sameKnotA2aRuntime(current.knotRuntime, runtime)) return true;

      if (current.knotWorkspaceBinding) {
        const outcome = await runKnotA2aControlDetailed(runtime.workspace, true);

        if (outcome === 'revoked') {
          log.warn('Knot device credential was revoked; stopping workspace controller.');

          return false;
        }
      }

      if (stopController.signal.aborted) break;
      await new Promise<void>((resolve) => {
        wakeResolve = resolve;
        wakeTimer = setTimeout(resolve, 60_000);
      });
      wakeTimer = undefined;
      wakeResolve = undefined;
    }

    return true;
  } finally {
    process.off('SIGTERM', onStop);
    process.off('SIGINT', onStop);
    await remove(metaPath).catch(() => undefined);
    await releaseLock(lock);
  }
}

async function prepareA2aWorkspaceBinding(
  config: LocalAgentConfig,
  binding: z.infer<typeof A2aWorkspaceBindingSchema>,
  workspace: string,
  tool: A2aTool,
  hermesRuntime?: HermesA2aRuntime,
): Promise<
  { projected: LocalAgentConfig; error?: undefined }
  | { projected?: undefined; error: 'default_workspace_changed' | 'workspace_binding_conflict' }
> {
  if (binding.workspace !== workspace || (hermesRuntime && binding.runtime_profile !== hermesRuntime.profile)) {
    return { error: 'default_workspace_changed' };
  }

  const existing = config.workspaceBindings[workspace];
  const checkout = await resolveWorkspacePath(workspace);
  const checkoutBinding = checkout ? config.workspaceBindings[checkout] : undefined;
  const conflictingProject = [existing, checkoutBinding].some((row) => row && row.projectId > 0 && row.projectId !== binding.project_id);

  if (conflictingProject || (existing?.ideType && existing.ideType !== tool)) return { error: 'workspace_binding_conflict' };

  if (existing?.projectId === binding.project_id && existing.ideType === tool) return { projected: config };

  // The default agent executes in this physical directory even when it sits
  // inside a checkout. Leave the checkout's general TeamAI binding as written.
  const workspaceBinding: WorkspaceBinding = {
    projectId: binding.project_id, ideType: tool, boundAt: new Date().toISOString(),
    projectName: existing?.projectId === binding.project_id ? existing.projectName : undefined,
  };

  return { projected: { ...config, workspaceBindings: { ...config.workspaceBindings, [workspace]: workspaceBinding } } };
}

export async function buildReportPayload(
  config: LocalAgentConfig,
  context: LocalAgentContext,
  a2aDefaultWorkspace?: string,
): Promise<ReportPayload> {
  const manifest = await loadManifest();

  // Resource discovery scans the tool's on-disk skills/rules directories rather
  // than the manifest, so locally-installed resources (not just HTTP-distributed
  // ones) are reported. `source` is derived from the manifest: slugs recorded
  // there are `enterprise`, the rest `local`.
  const tool = context.tool ?? 'workbuddy';
  const teamConfig = createLocalAgentTeamConfig(config.endpoint);

  // Resolve paths through the same user-scope seam the installers use: tools
  // that relocate their user customization root (copilot via $COPILOT_HOME) or
  // lay user scope out differently from project scope declare a `userScope`
  // block. Reading the raw toolPaths map against $HOME would scan the project
  // layout under the wrong base — e.g. ~/.github/skills for copilot, a path
  // teamai never writes to — and silently report nothing.
  const scanScope = async (workspacePath?: string): Promise<{ skills: ReportedResource[]; rules: ReportedRule[] }> => {
    const scope: LocalAgentScope = workspacePath ? 'project' : 'user';
    const localConfig = await createResourceLocalConfig(config, scope, workspacePath ?? getUserHome(), workspacePath);
    const toolPath = scopedToolPaths(teamConfig, localConfig)[tool];

    if (!toolPath) return { skills: [], rules: [] };
    const install = installOf(teamConfig, localConfig);

    const hermesA2aWorkspace = tool === 'hermes' && workspacePath !== undefined && workspacePath === a2aDefaultWorkspace;

    // OpenClaw's default workspace may belong to a different native agent.
    const skillsDir = tool === 'openclaw' && workspacePath
      ? path.join(workspacePath, 'skills')
      : hermesA2aWorkspace
        ? path.join(workspacePath, '.agents', 'skills')
        : ownOf(await locate(tool, 'skills', install))?.path ?? null;

    const manifestSkillsByDir = collectManifestSkillsByDir(manifest, scope, workspacePath, tool);
    const skills = skillsDir === null ? [] : await scanSkillsFromDisk(skillsDir, manifestSkillsByDir, hermesA2aWorkspace);
    const rulesDir = ownOf(await locate(tool, 'rules', install));
    const diskRules = rulesDir?.kind === 'dir' ? await scanRulesFromDisk(rulesDir.path) : [];

    const rules = await collectReportedRules({
      manifest,
      scope,
      workspacePath,
      tool,
      install,
      diskRules,
    });

    return { skills, rules };
  };

  const [userScope, defaultWorkspace, agentVersion] = await Promise.all([
    scanScope(),
    tool === 'openclaw' ? a2aDefaultWorkspace ?? openclawDefaultWorkspace() : a2aDefaultWorkspace,
    getAgentVersion(tool),
  ]);

  const userLevel: ReportPayload['user_level'] = { group_id: config.userGroupId };

  if (userScope.skills.length > 0) userLevel.skills = userScope.skills;

  // Agent hooks live in the tool's user settings, so only the user scope
  // reports them. The hook record tracks no version, so none is sent.
  const userRules = new Map(userScope.rules.map((rule) => [rule.slug, rule]));

  for (const [slug, record] of Object.entries(await loadAgentHookManifest())) {
    // A manifest rule or prompt already names this slug's delivery; the hook
    // record only replaces a disk file of that name.
    if (userRules.get(slug)?.source === 'enterprise') continue;

    if (normalizeAgentType(record.tool) !== normalizeAgentType(tool)) continue;
    userRules.set(slug, { slug, display_name: slug, source: 'enterprise', rule_type: 'hook' });
  }

  if (userRules.size > 0) {
    userLevel.rules = [...userRules.values()].sort((a, b) => a.slug.localeCompare(b.slug));
  }

  const userMcps = await scanMcpFromManifest('user', tool);

  if (userMcps.length > 0) userLevel.mcps = userMcps;
  // Omitted when empty for the same full-sync reason as skills/rules: the
  // server treats a present array as a snapshot, so [] would wipe the models.
  const userModels = await scanModelsFromDisk(tool);

  if (userModels.length > 0) userLevel.models = userModels;

  const payload: ReportPayload = {
    ...buildAgentIdentityPayload(context, tool),
    agent_version: agentVersion,
    host_name: os.hostname(),
    os: os.platform(),
    started_at: config.createdAt,
    last_status: context.status ?? 'running',
    // Instance-level skills/rules are a phase-1 legacy concept. They are
    // deliberately omitted (not sent as []): the server treats present arrays
    // as a full-sync snapshot ("delete when absent"), so an empty array would wipe any
    // instance-level resources. Omitting the field leaves them untouched.
    user_level: userLevel,
  };

  if (defaultWorkspace !== undefined) payload.default_workspace = defaultWorkspace;
  const currentTool = normalizeAgentType(tool);
  const hookPath = await resolveAgentWorkspacePath(config, tool, context.cwd);
  const currentPath = a2aDefaultWorkspace ?? hookPath;

  const targetPaths = new Set(a2aDefaultWorkspace !== undefined
    ? selectToolWorkspaces(config, currentPath, currentTool)
    : (await selectEnrolledToolWorkspaces(config, context, hookPath)).paths);

  if (defaultWorkspace && (a2aDefaultWorkspace || canRunOpenClawA2aControl(config))) targetPaths.add(defaultWorkspace);

  if (targetPaths.size > 0) {
    const workspaceResults = await Promise.all(
      Array.from(targetPaths, async (wsPath) => {
        const wsScope = await scanScope(wsPath);
        const wsBinding = config.workspaceBindings[wsPath];

        const workspace: ReportedWorkspace & ReportedScopeResources = {
          path: wsPath,
          name: path.basename(wsPath),
          ide_type: currentTool,
          project_id: !wsBinding?.ideType || wsBinding.ideType === currentTool ? wsBinding?.projectId : undefined,
        };

        if (wsScope.skills.length > 0 || currentTool === 'openclaw' || (currentTool === 'hermes' && wsPath === a2aDefaultWorkspace)) {
          workspace.skills = wsScope.skills;
        }

        if (wsScope.rules.length > 0) workspace.rules = wsScope.rules;
        const wsMcps = await scanMcpFromManifest('project', tool, wsPath);

        if (wsMcps.length > 0) workspace.mcps = wsMcps;
        const wsModels = await scanModelsFromDisk(tool, wsPath);

        if (wsModels.length > 0) workspace.models = wsModels;

        return workspace;
      }),
    );

    payload.workspaces = workspaceResults;
  }

  return payload;
}

export async function buildSyncPayload(
  config: LocalAgentConfig,
  context: LocalAgentContext,
): Promise<SyncPayload> {
  const payload: SyncPayload = {
    ...buildAgentIdentityPayload(context),
    status: context.status ?? 'running',
  };

  const currentPath = await resolveAgentWorkspacePath(config, context.tool, context.cwd);
  const currentTool = normalizeAgentType(context.tool ?? 'workbuddy');
  const { enrolled, paths: targetPaths } = await selectEnrolledToolWorkspaces(config, context, currentPath);

  // The list stays complete so the server can replace its snapshot. This field
  // tells it to diff and return commands for the workspace this hook is in.
  // An unenrolled directory is omitted so it is not recorded with project_id 0.
  if (currentPath && enrolled) payload.active_workspace = currentPath;

  if (targetPaths.length > 0) {
    payload.workspaces = targetPaths.map((wsPath) => {
      const wsBinding = config.workspaceBindings[wsPath];

      return {
        path: wsPath,
        name: path.basename(wsPath),
        ide_type: currentTool,
        project_id: wsBinding?.projectId,
      };
    });
  }

  return payload;
}

function commandKind(command: LocalAgentCommand): CommandResourceKind | null {
  // Unified cmds[] carries handle_type; legacy commands[] carries rule_type.
  // Both map a prompt rule to the claudemd resource kind.
  if (command.rule_type === 'prompt' || command.handle_type === 'prompt') return 'claudemd';

  if (command.handle_type === 'rule') return 'rule';

  if (command.handle_type === 'hook') return null; // defensive; skipped before dispatch
  const type = command.type ?? '';

  if (type.endsWith('_skill') || type === '') return 'skill';

  if (type.endsWith('_claudemd') || type.endsWith('_claude_md')) return 'claudemd';

  if (type.endsWith('_rule')) return 'rule';

  return null;
}

function commandAction(command: LocalAgentCommand): 'install' | 'uninstall' | null {
  const type = command.type ?? '';

  if (type === '') return 'install';

  if (type.startsWith('install_')) return 'install';

  if (type.startsWith('uninstall_')) return 'uninstall';

  return null;
}

/**
 * Reject slugs that could escape the resource directory. Slugs come from
 * backend sync commands and are used directly in filesystem paths, so a value
 * like `../../.ssh/authorized_keys` would otherwise write outside the repo.
 */
function validateSlug(slug: string): string {
  if (
    !slug ||
    slug.includes('/') ||
    slug.includes('\\') ||
    slug.includes('..') ||
    path.isAbsolute(slug)
  ) {
    throw new Error(`Invalid resource slug: ${slug}`);
  }

  return slug;
}

function commandSlug(command: LocalAgentCommand, kind: CommandResourceKind): string {
  const slug =
    kind === 'skill' ? command.skill_slug :
    kind === 'rule' ? command.rule_slug :
    (command.claudemd_slug ?? command.rule_slug);

  const resolved = slug ?? command.resource_slug ?? command.slug ?? command.name;

  if (!resolved) {
    throw new Error(`Missing ${kind} slug`);
  }

  return validateSlug(resolved);
}

function commandVersion(command: LocalAgentCommand, kind: CommandResourceKind): string | undefined {
  return (
    kind === 'skill' ? command.skill_version :
    kind === 'rule' ? command.rule_version :
    (command.claudemd_version ?? command.rule_version)
  ) ?? command.resource_version ?? command.version;
}

/**
 * Normalize a backend-sent scope string to an internal LocalAgentScope.
 *
 * The backend emits `user` / `workspace` (see clawpro local-agent-api.md);
 * the deprecated `instance` is no longer sent. Internally project-level
 * resources use the `project` scope, so `workspace` maps to `project`.
 * Any unrecognized value falls back to `user` (global install).
 *
 * This only maps the scope; presence of `workspace_path` for project scope
 * is validated by the caller (executeCommand throws if it is missing).
 */
function normalizeScope(raw?: string): LocalAgentScope {
  if (raw === 'workspace' || raw === 'project') return 'project';

  if (raw !== undefined && raw !== 'user' && raw !== 'instance') {
    log.debug(`local-agent: unknown scope "${raw}", defaulting to user`);
  }

  return 'user';
}

function manifestKind(kind: CommandResourceKind): ResourceKind {
  return kind === 'skill' ? 'skills' : kind === 'rule' ? 'rules' : 'claudemd';
}

/** Only http(s) downloads are allowed — reject file:, ftp:, gopher:, etc. */
function assertHttpUrl(rawUrl: string): URL {
  let parsed: URL;

  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid download URL: ${rawUrl}`);
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Unsupported download URL scheme: ${parsed.protocol}`);
  }

  return parsed;
}

/**
 * Fetch a resource by URL. download_url comes from backend sync commands, so it
 * is treated as untrusted: only http(s) is honoured (no file:// / local-path
 * copy, which would be arbitrary local file read), and redirects are followed
 * manually so every hop's scheme is re-validated instead of blindly trusting
 * whatever Location the server returns.
 */
async function downloadResource(downloadUrl: string): Promise<string> {
  const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'teamai-local-agent-'));
  const filePath = path.join(tmpDir, 'resource');

  try {
    let current = assertHttpUrl(downloadUrl);
    let response: Response;
    const maxRedirects = 5;
    // One timeout budget for the whole download (all redirect hops combined), so a
    // chain of slow redirects cannot exceed the intended bound.
    const signal = AbortSignal.timeout(activeFetchTimeoutMs);

    for (let hop = 0; ; hop++) {
      response = await fetch(current, { redirect: 'manual', signal });

      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get('location');

        if (!location) break;

        if (hop >= maxRedirects) {
          throw new Error(`Download failed: too many redirects (${downloadUrl})`);
        }

        current = assertHttpUrl(new URL(location, current).toString());
        continue;
      }

      break;
    }

    if (!response.ok) {
      throw new Error(`Download failed: ${response.status} ${response.statusText}`);
    }

    const declaredLength = Number(response.headers.get('content-length'));

    if (Number.isFinite(declaredLength) && declaredLength > MAX_ZIP_BYTES) {
      throw new Error(`Download failed: package too large (${declaredLength} bytes)`);
    }

    const buffer = Buffer.from(await response.arrayBuffer());

    if (buffer.byteLength > MAX_ZIP_BYTES) {
      throw new Error(`Download failed: package too large (${buffer.byteLength} bytes)`);
    }

    await fs.promises.writeFile(filePath, buffer);

    return filePath;
  } catch (error) {
    await remove(tmpDir).catch(() => undefined);
    throw error;
  }
}

const ZIP_MAGIC = Buffer.from([0x50, 0x4b, 0x03, 0x04]);

async function isZipFile(filePath: string): Promise<boolean> {
  const fd = await openRegularFile(filePath);

  try {
    const buf = Buffer.alloc(4);
    await fd.read(buf, 0, 4, 0);

    return buf.equals(ZIP_MAGIC);
  } finally {
    await fd.close();
  }
}

async function resolveMarkdownFromDownload(downloadedPath: string, slug: string): Promise<string> {
  if (await isZipFile(downloadedPath)) {
    const extractDir = await extractZip(downloadedPath);

    return findMarkdownFile(extractDir, slug);
  }

  return downloadedPath;
}

async function extractZip(zipPath: string): Promise<string> {
  const extractDir = path.join(path.dirname(zipPath), 'extracted');
  const zipBytes = await readRegularFile(zipPath);
  await extractSafeZipToDir(zipBytes, extractDir);

  return extractDir;
}

async function isRegularFileNoLink(filePath: string): Promise<boolean> {
  try {
    const stats = await fs.promises.lstat(filePath);

    return stats.isFile();
  } catch {
    return false;
  }
}

async function findFirst(
  dir: string,
  predicate: (absolutePath: string, name: string) => Promise<boolean>,
): Promise<string | null> {
  const entries = await fs.promises.readdir(dir, { withFileTypes: true });

  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const absolute = path.join(dir, entry.name);

    if (entry.isFile() && await predicate(absolute, entry.name)) return absolute;

    if (entry.isDirectory()) {
      const nested = await findFirst(absolute, predicate);

      if (nested) return nested;
    }
  }

  return null;
}

async function findSkillRoot(extractDir: string): Promise<string> {
  if (await isRegularFileNoLink(path.join(extractDir, 'SKILL.md'))) return extractDir;
  const skillMd = await findFirst(extractDir, async (absolute, name) => name === 'SKILL.md' && (await isRegularFileNoLink(absolute)));

  if (!skillMd) throw new Error('Downloaded skill package does not contain SKILL.md');

  return path.dirname(skillMd);
}

async function findMarkdownFile(extractDir: string, preferredName: string): Promise<string> {
  const preferred = await findFirst(
    extractDir,
    async (_absolute, name) => name === `${preferredName}.md` || name === preferredName,
  );

  if (preferred) return preferred;

  const firstMd = await findFirst(extractDir, async (_absolute, name) => name.endsWith('.md'));

  if (!firstMd) throw new Error('Downloaded package does not contain a markdown file');

  return firstMd;
}

async function readFrontmatter(filePath: string): Promise<z.infer<typeof SkillFrontmatterSchema>> {
  const content = await readFileSafe(filePath);

  if (!content) return {};

  return SkillFrontmatterSchema.safeParse(parseFrontmatter(content).data).data ?? {};
}

/**
 * Decide the on-disk directory name for a skill. The SKILL.md `name:` field is
 * the source of truth for how the skill is identified by the AI tool, so use it
 * when it differs from the server-provided slug (matching the git-path behaviour
 * in skill-command.ts / #144). Falls back to the slug when the name is missing,
 * empty, equal to the slug, or fails path-safety validation.
 */
async function resolveSkillDirName(skillRoot: string, slug: string): Promise<string> {
  const fm = await readFrontmatter(path.join(skillRoot, 'SKILL.md'));
  const name = fm.name?.trim() ?? '';

  if (!name || name === slug) return slug;

  try {
    assertSafeResourceName(name);

    return name;
  } catch {
    log.debug(`[local-agent] keeping slug "${slug}" as skill dir (SKILL.md name "${name}" failed safety check)`);

    return slug;
  }
}

async function installDownloadedResource(input: {
  config: LocalAgentConfig;
  command: LocalAgentCommand;
  kind: CommandResourceKind;
  slug: string;
  scope: LocalAgentScope;
  workspacePath?: string;
  tool?: string;
}): Promise<string | undefined> {
  if (!input.command.download_url) {
    throw new Error(`Missing download_url for ${input.command.type ?? 'install_skill'}`);
  }

  const repoPath = await getResourceRepoPath(input.scope, input.workspacePath);

  if (input.scope === 'project' && input.workspacePath
      && repoPath.startsWith(path.join(input.workspacePath, '.teamai') + path.sep)) {
    // Only gitignore when the cache actually lands inside the workspace (no
    // project config there, or a legacy, un-migrated install). A partitioned
    // install keeps it under ~/.teamai, so there is nothing in the workspace to ignore.
    await ensureProjectGitignore(input.workspacePath);
  }

  await ensureDir(repoPath);

  const downloadedPath = await downloadResource(input.command.download_url);

  try {
    const fullTeamConfig = await localAgentTeamConfig(input.config.endpoint, input.scope, input.workspacePath, `install ${input.slug}`);
    const tool = input.tool ?? 'workbuddy';
    const toolPath = fullTeamConfig.toolPaths[tool];

    if (!toolPath) {
      throw new Error(`Unknown tool "${tool}": no toolPaths entry found`);
    }

    const teamConfig = { ...fullTeamConfig, toolPaths: { [tool]: toolPath } };
    const localConfig = await createResourceLocalConfig(input.config, input.scope, repoPath, input.workspacePath);

    // Ensure the tool root directory exists before dispatch so isToolInstalled
    // gate does not skip the resource when the workspace is freshly bound.
    // Restricted to project scope: user-scope installs use $HOME as baseDir and
    // should continue to rely on isToolInstalled as the gate.
    if (localConfig.scope === 'project') {
      try {
        const baseDir = resolveBaseDir(localConfig);

        const resourceToolPath =
          input.kind === 'skill' ? toolPath.skills :
          input.kind === 'rule'  ? toolPath.rules  :
          // Default branch covers the 'claudemd' kind; if a new CommandResourceKind
          // is added, revisit this mapping so it doesn't silently fall through to claudemd.
          toolPath.claudemd;

        if (resourceToolPath && resourceToolPath.includes('/')) {
          const rootSegment = resourceToolPath.split('/')[0];
          await ensureDir(path.join(baseDir, rootSegment));
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);

        if (msg.includes('resolveBaseDir')) {
          log.warn(`Cannot resolve base dir to pre-create tool root: ${msg}`);
        } else {
          log.debug(`Failed to pre-create tool root directory: ${msg}`);
        }
      }
    }

    const now = new Date().toISOString();
    let displayName = input.command.display_name ?? input.slug;
    // On-disk skill directory name (SKILL.md name when it differs from slug).
    // Stays the slug for rules/claudemd. Recorded in the manifest so uninstall
    // can find the directory by slug.
    let skillDirName = input.slug;
    // The tools this install wrote to, and every other rule entry it wrote (#915).
    let tools: string[] | undefined;
    const reachedRules: string[] = [];
    // The tools the compiled claudemd block reached: it carries every other prompt of the scope too.
    let reachedPrompts: string[] = [];
    const recorded = getManifestScope(await loadManifest(), input.scope, input.workspacePath)[manifestKind(input.kind)][input.slug];

    if (input.kind === 'skill') {
      const extractDir = await extractZip(downloadedPath);
      const skillRoot = await findSkillRoot(extractDir);
      skillDirName = await resolveSkillDirName(skillRoot, input.slug);
      const dest = path.join(repoPath, 'skills', skillDirName);
      const handler = new SkillsHandler();
      const item: ResourceItem = { name: skillDirName, type: 'skills', sourcePath: dest, relativePath: `skills/${skillDirName}` };
      const downloaded: ResourceItem = { ...item, sourcePath: skillRoot };
      // A copy the record does not name is the member's unless it equals the
      // download (#915); the cache is no git repo, so no history proves more.
      const origin = skillOrigin(repoPath, skillDirName);
      const equalsInstalled = async (copy: string): Promise<boolean> => await pathExists(dest) && ownsSkillDir(undefined, copy, origin, [item]);
      const targets = await handler.deliveryTargets(teamConfig, localConfig, downloaded);

      for (const { dest: copy } of targets) {
        if (!await pathExists(copy) || await ownsSkillDir(undefined, copy, origin, [downloaded])) continue;

        if (!await recordsCopy(recorded, tool, copy, () => equalsInstalled(copy))) throw new Error(keptMembersFile(copy, input.slug));
      }

      const previousTools = recorded?.tools ?? (recorded
        ? await legacyTools(recorded, fullTeamConfig, (config) => handler.deliveryTargets(config, localConfig, item), ({ dest: copy }) => equalsInstalled(copy))
        : []);

      await remove(dest);
      await copyRegularTree(skillRoot, dest);
      const fm = await readFrontmatter(path.join(dest, 'SKILL.md'));
      displayName = fm.name ?? displayName;
      await handler.pullItem(item, teamConfig, localConfig);
      tools = await withToolIfWritten(previousTools, tool, targets);
    } else if (input.kind === 'rule') {
      const ruleFile = await resolveMarkdownFromDownload(downloadedPath, input.slug);
      const dest = path.join(repoPath, 'rules', `${input.slug}.md`);
      const handler = new RulesHandler();
      const item: ResourceItem = { name: input.slug, type: 'rules', sourcePath: dest, relativePath: `rules/${input.slug}.md` };
      const downloaded: ResourceItem = { ...item, sourcePath: ruleFile };
      const members = await membersRuleCopy(teamConfig, localConfig, downloaded, recorded, tool, item);

      if (members) throw new Error(keptMembersFile(members, input.slug));

      // Before the cache takes the download: the render of the installed version.
      const previousTools = recorded?.tools ?? (recorded
        ? await legacyTools(recorded, fullTeamConfig, (config) => handler.deliveryTargets(config, localConfig, item),
          async ({ dest: copy, content }) => content !== undefined && await fileHash(copy) === contentHash(content))
        : []);

      await fse.ensureDir(path.dirname(dest));
      await copyRegularFile(ruleFile, dest);
      // Every rule in the cache reaches this tool; one whose copy here is the
      // member's is left out, as the installed one would be (#915).
      const scope = getManifestScope(await loadManifest(), input.scope, input.workspacePath);
      const deliver: ResourceItem[] = [];

      for (const cached of await handler.scanTeamForPull(teamConfig, localConfig)) {
        const kept = cached.name === input.slug ? null
          : await membersRuleCopy(teamConfig, localConfig, cached, scope.rules[cached.name], tool, cached);

        if (kept) log.warn(keptMembersFile(kept, cached.name));
        else deliver.push(cached);
      }

      await handler.pullAllRules(teamConfig, localConfig, deliver);
      tools = await withToolIfWritten(previousTools, tool, await handler.deliveryTargets(teamConfig, localConfig, item));
      reachedRules.push(...deliver.flatMap((rule) => (rule.name === input.slug ? [] : [rule.name])));
    } else {
      const mdFile = await resolveMarkdownFromDownload(downloadedPath, input.slug);
      const dest = path.join(repoPath, 'claudemd', `${input.slug}.md`);
      await fse.ensureDir(path.dirname(dest));
      const previous = await readFileSafe(dest);
      await copyRegularFile(mdFile, dest);

      try {
        reachedPrompts = await syncClaudemd(teamConfig, localConfig, repoPath, input.workspacePath, fullTeamConfig);
      } catch (error) {
        // Session hooks read the cache directly: a prompt that was not
        // delivered must not reach them, nor push out the ones that were.
        if (previous === null) await remove(dest);
        else await fse.writeFile(dest, previous);
        throw error;
      }

      tools = recorded?.tools ?? [];
    }

    const version = commandVersion(input.command, input.kind);
    const manifest = await loadManifest();
    const scopeManifest = getManifestScope(manifest, input.scope, input.workspacePath);

    const installed: ManifestResource = {
      slug: input.slug,
      version,
      display_name: displayName,
      source: 'enterprise',
      installed_at: now,
    };

    if (input.kind === 'skill' && skillDirName !== input.slug) installed.dir_name = skillDirName;

    if (tools) installed.tools = tools;
    scopeManifest[manifestKind(input.kind)][input.slug] = installed;

    for (const name of reachedRules) {
      const entry = scopeManifest.rules[name];

      if (entry?.tools && !entry.tools.includes(tool)) entry.tools = [...entry.tools, tool].sort();
    }

    recordPromptReach(scopeManifest, reachedPrompts);
    await saveManifest(manifest);

    return version;
  } finally {
    await remove(path.dirname(downloadedPath));
  }
}

/**
 * Delete teamai's files of the skill copy at `dest` (#915): the directory
 * when every file in it is teamai's, else those files only, naming each the
 * member's. A file git tracks stays (named).
 */
async function removeSkillCopy(dest: string, name: string, files: { teamais: string[]; members: string[] }): Promise<void> {
  if (files.members.length === 0) {
    if (!await keepsTrackedCopy(dest)) await remove(dest);

    return;
  }

  for (const file of files.teamais) if (!await keepsTrackedCopy(file)) await remove(file);
  await pruneEmptyDirs(dest);

  for (const file of files.members) {
    log.warn(describeMembersDirLeft(file, `skills/${name}/${path.relative(dest, file).split(path.sep).join('/')}`, 'the local agent'));
  }
}

/**
 * Fail an uninstall, before it removes anything, while git cannot say whether
 * the repository tracks a copy on disk: the removal would keep the copy but
 * drop what proves it teamai's. The entry, its cache and records stay for the retry.
 */
async function failOnUnjudgedCopies(dests: readonly string[]): Promise<void> {
  for (const dest of dests) {
    if (!await pathExists(dest) || await gitUntracked(dest, 'entry')) continue;
    const tracks = await gitTracks(dest, 'entry');

    if (tracks.kind === 'unknown') throw new Error(`kept ${dest}: git could not say whether this repository tracks it (${tracks.error})`);
  }
}

async function uninstallResource(input: {
  config: LocalAgentConfig;
  kind: CommandResourceKind;
  slug: string;
  scope: LocalAgentScope;
  workspacePath?: string;
  tool?: string;
}): Promise<void> {
  const repoPath = await getResourceRepoPath(input.scope, input.workspacePath);
  const fullTeamConfig = await localAgentTeamConfig(input.config.endpoint, input.scope, input.workspacePath, `uninstall ${input.slug}`);

  if (input.tool && !fullTeamConfig.toolPaths[input.tool]) {
    throw new Error(`Unknown tool "${input.tool}": no toolPaths entry found`);
  }

  const localConfig = await createResourceLocalConfig(input.config, input.scope, repoPath, input.workspacePath);
  const manifest = await loadManifest();
  const scopeManifest = getManifestScope(manifest, input.scope, input.workspacePath);
  // The entry and its cached source go, and with them each copy the entry
  // records (#915): for the tools it names, or, for an older CLI's entry,
  // every tool. A copy goes only while it is what the agent writes today from
  // the cached source, judged before the source is deleted; a skill file by
  // file. Without an entry no copy is the agent's.
  // A claudemd entry's block is synced again for every tool it reached, or, for an older CLI's entry, the command's.
  const entry = scopeManifest[manifestKind(input.kind)][input.slug];

  const tools = input.kind === 'claudemd' ? entry?.tools ?? [input.tool ?? 'workbuddy']
    : entry ? entry.tools ?? Object.keys(fullTeamConfig.toolPaths) : [];

  const teamConfig = {
    ...fullTeamConfig,
    toolPaths: Object.fromEntries(tools.flatMap((tool) => fullTeamConfig.toolPaths[tool] ? [[tool, fullTeamConfig.toolPaths[tool]]] : [])),
  };

  if (input.kind === 'skill') {
    // The directory was created under the SKILL.md name (recorded as dir_name);
    // remove by that name, falling back to the slug for older installs.
    const dirName = entry?.dir_name ?? input.slug;
    const sourcePath = path.join(repoPath, 'skills', dirName);
    const item: ResourceItem = { name: dirName, type: 'skills', sourcePath, relativePath: `skills/${dirName}` };
    const copies: Array<{ dest: string; files: { teamais: string[]; members: string[] } }> = [];

    for (const [tool, toolPath] of Object.entries(teamConfig.toolPaths)) {
      for (const { dest } of await new SkillsHandler().deliveryTargets({ ...teamConfig, toolPaths: { [tool]: toolPath } }, localConfig, item)) {
        const files = await pathExists(dest) ? await localAgentCopyFiles('skill', dirName, tool, dest, input.config) : null;

        if (files) copies.push({ dest, files });
      }
    }

    // The cache goes last: a copy that cannot go fails the entry while the
    // cache still proves which of its files are teamai's, for the retry.
    await failOnUnjudgedCopies(copies.map(({ dest }) => dest));

    for (const { dest, files } of copies) await removeSkillCopy(dest, dirName, files);
    await remove(sourcePath);
  } else if (input.kind === 'rule') {
    const item: ResourceItem = { name: input.slug, type: 'rules', sourcePath: path.join(repoPath, 'rules', `${input.slug}.md`), relativePath: `rules/${input.slug}.md` };
    await failOnUnjudgedCopies((await new RulesHandler().deliveryTargets(teamConfig, localConfig, item)).map(({ dest }) => dest));
    // removeItem deletes the cached rule before its copies: one that cannot go
    // gets the cache back, which proves it teamai's on the retry.
    const cached = await readFileSafe(item.sourcePath);

    try {
      await new RulesHandler().removeItem(input.slug, teamConfig, localConfig);
    } catch (error) {
      if (cached !== null && !await pathExists(item.sourcePath)) await fse.outputFile(item.sourcePath, cached);
      throw error;
    }
  } else {
    const dest = path.join(repoPath, 'claudemd', `${input.slug}.md`);
    const previous = await readFileSafe(dest);
    await remove(dest);

    try {
      recordPromptReach(scopeManifest, await syncClaudemd(teamConfig, localConfig, repoPath, input.workspacePath, fullTeamConfig));
    } catch (error) {
      if (previous !== null) await fse.writeFile(dest, previous);
      throw error;
    }
  }

  delete scopeManifest[manifestKind(input.kind)][input.slug];
  await saveManifest(manifest);
}

/**
 * Add the tools a claudemd sync reached to every claudemd entry of the scope
 * (#915): the block it delivered compiles all of them.
 */
function recordPromptReach(scope: ManifestScope, reached: readonly string[]): void {
  for (const entry of Object.values(scope.claudemd ?? {})) {
    entry.tools = [...new Set([...entry.tools ?? [], ...reached])].sort();
  }
}

/**
 * Whether `workspacePath` is a live checkout (#915). A directory a removed
 * worktree left inside another checkout is not, though git places it there;
 * nor is a subdirectory the agent keyed by its cwd while git could not answer.
 * A workspace with its own `.git` that git cannot open is unknown and counts as
 * live: git failed there rather than found none (nearestGitEntry), so its
 * lines stay.
 */
async function isLiveWorkspace(workspacePath: string): Promise<boolean> {
  const commonDir = await gitCommonDir(workspacePath);

  if (commonDir === null) return fse.pathExists(path.join(workspacePath, '.git'));

  return isLiveCheckout(workspacePath, commonDir);
}

/** The copies the manifest records in one project workspace, for each tool it names (#915). */
async function recordedProjectCopies(config: LocalAgentConfig, workspacePath: string, scope: ManifestScope): Promise<string[]> {
  const repoPath = await getResourceRepoPath('project', workspacePath);
  const fullTeamConfig = createLocalAgentTeamConfig(config.endpoint);
  const localConfig = await createResourceLocalConfig(config, 'project', repoPath, workspacePath);
  const copies: string[] = [];

  const collect = async (
    entries: Record<string, ManifestResource>,
    itemFor: (slug: string, entry: ManifestResource) => ResourceItem,
    handler: SkillsHandler | RulesHandler,
  ) => {
    for (const [slug, entry] of Object.entries(entries ?? {})) {
      const item = itemFor(slug, entry);

      for (const tool of entry.tools ?? []) {
        const toolPath = fullTeamConfig.toolPaths[tool];

        if (!toolPath) continue;

        for (const { dest } of await handler.deliveryTargets({ ...fullTeamConfig, toolPaths: { [tool]: toolPath } }, localConfig, item)) {
          // A skill is the files the agent installed from its cache, never the directory: a file the member adds there stays visible.
          const files = item.type === 'skills' ? await deliveredSkillFiles(item.sourcePath, dest, await blockingEntries(dest, item.sourcePath)) : [dest];

          for (const file of files) if (await pathExists(file)) copies.push(file);
        }
      }
    }
  };

  await collect(scope.skills, (slug, entry) => {
    const name = entry.dir_name ?? slug;

    return { name, type: 'skills', sourcePath: path.join(repoPath, 'skills', name), relativePath: `skills/${name}` };
  }, new SkillsHandler());
  await collect(scope.rules, (slug) => ({ name: slug, type: 'rules', sourcePath: path.join(repoPath, 'rules', `${slug}.md`), relativePath: `rules/${slug}.md` }),
    new RulesHandler());

  // The instruction file teamai owns of each tool the claudemd block reached, while it holds teamai's blocks, as pull lists its own.
  for (const tool of new Set(Object.values(scope.claudemd ?? {}).flatMap((entry) => entry.tools ?? []))) {
    if (fullTeamConfig.toolPaths[tool] === undefined) continue;
    const own = ownOf(await locate(tool, 'blocks', { ...installOf(fullTeamConfig, localConfig), gitExclude: true }));

    if (own?.owned === true && await holdsInstructionBlocks(own.path)) copies.push(own.path);
  }

  const gitignore = await workspaceCacheGitignore(workspacePath, repoPath);

  if (gitignore) copies.push(gitignore);
  const dataHome = getDataHome(localConfig);

  if (dataHome.startsWith(path.join(workspacePath, '.teamai') + path.sep) || dataHome === path.join(workspacePath, '.teamai')) {
    const projectManifest = managedMcpManifestPath(dataHome, workspacePath);
    const { resolvedMcpFilesPath } = await import('./mcp-resolved-files.js');

    for (const file of [path.join(dataHome, 'managed-local-mcp.json'), projectManifest,
      resolvedMcpFilesPath(localConfig)]) {
      if (file && await pathExists(file)) copies.push(file);
    }
  }

  return copies;
}

/**
 * Make the `local-agent` git exclude blocks list exactly the skills and rules
 * the manifest records in project workspaces that are live checkouts and keep
 * teamai's deliveries out of git (#915). Each copy's line goes to the exclude
 * file of the repository it lands in; a block no workspace needs any more goes.
 * Nobody may watch the run, so a failure is also kept until the next sync
 * succeeds, for the next interactive pull and `doctor`, and a path no line can
 * name is kept as a notice. `without` leaves those workspaces out (a project
 * `teamai uninstall` removes), so a file another workspace shares keeps only
 * that workspace's lines; `dryRun` writes and keeps nothing and says what each
 * exclude file would drop.
 */
async function syncLocalAgentGitExclude(
  config: LocalAgentConfig, options: { without?: readonly string[]; dryRun?: boolean; rerun?: string } = {},
): Promise<Array<{ excludeFile: string; dropped: string[] }>> {
  const { without = [], dryRun = false, rerun = 'The next session start tries again.' } = options;
  const notices = localAgentGitExcludeNotices();
  const failures: string[] = [];
  const changed: Array<{ excludeFile: string; dropped: string[] }> = [];

  try {
    const paths: string[] = [];
    const unknown: string[] = [];
    const scopes = (await loadManifest()).scopes;

    for (const [key, scope] of Object.entries(scopes)) {
      const { scope: kind, workspacePath } = parseScopeKey(key);

      if (kind !== 'project' || !workspacePath || without.includes(workspacePath) || !await isLiveWorkspace(workspacePath)) continue;
      const enabled = await gitExcludeEnabledFor(workspacePath);

      if (enabled === false) continue;
      const copies = await recordedProjectCopies(config, workspacePath, scope);

      if (enabled === true) {
        paths.push(...copies);
        continue;
      }

      unknown.push(...copies);
      failures.push(`${enabled.cause}, so it left the local agent's git exclude lines for ${workspacePath} as they were. `
        + `${enabled.fix}, then start a new session.`);
    }

    // A workspace whose flag is unknown keeps the lines it has: neither added nor dropped.
    // A path git cannot place is passed on too, so the sync only adds and drops no line.
    if (unknown.length > 0) {
      const current = await reportGitExclude(localAgentGitExcludeOwner(), unknown);
      paths.push(...current.files.flatMap((file) => file.listed), ...current.gitFailed.map((failed) => failed.path));
    }

    const result = await syncGitExclude(localAgentGitExcludeOwner(), paths, { dryRun });

    for (const { excludeFile, dropped } of result.files) if (dropped.length > 0) changed.push({ excludeFile, dropped });

    if (dryRun) return changed;

    for (const { excludeFile, write, reincluded } of result.files) {
      const why = write.kind === 'locked' ? 'another teamai command held it past the wait'
        : write.kind === 'notWritable' || write.kind === 'notReadable' ? write.message
        : write.kind === 'writeFailed' ? write.error
        : null;

      if (why !== null) failures.push(`Could not update the local agent's git exclude block in ${excludeFile}: ${why}. ${rerun}`);

      for (const { path: seen, rule } of reincluded) {
        failures.push(`git still sees ${seen}: ${rule ? `\`${rule.pattern}\` (${rule.source}:${rule.line}) re-includes it` : 'a rule in your git ignore files re-includes it'}. Remove that rule.`);
      }
    }

    for (const { message } of result.refused) {
      log.warn(message);
      await noticeGitExclude(notices, message, { silent: true });
    }

    for (const { path: failed, error } of result.gitFailed) {
      failures.push(`Could not keep ${failed} out of git: git could not place it (${error}). ${rerun}`);
    }
  } catch (e) {
    failures.push(`Could not update the local agent's git exclude blocks: ${messageOf(e)}. ${rerun}`);
  }

  if (dryRun) return changed;

  for (const failure of failures) log.warn(failure);

  if (failures.length > 0) await recordGitExcludeFailure(notices, failures.join(' '));
  else await clearGitExcludeFailure(notices);

  return changed;
}

/**
 * For a project `teamai uninstall` that leaves the local agent in place:
 * rebuild its `local-agent` blocks from its records without `workspaces`, so
 * other workspaces keep their lines, in a shared exclude file too (#915).
 * `null` when no local agent is set up on this machine. `dryRun` says what
 * each exclude file would drop.
 */
export async function rebuildLocalAgentGitExcludeWithout(
  workspaces: readonly string[], options: { dryRun?: boolean } = {},
): Promise<Array<{ excludeFile: string; dropped: string[] }> | null> {
  const config = await loadLocalAgentConfig({ dryRun: true });

  if (!config) return null;

  return syncLocalAgentGitExclude(config, { ...options, without: workspaces, rerun: 'The next session start tries again.' });
}

/**
 * What the `local-agent` blocks are built from, short of asking git (#915):
 * the manifest's project entries, and every config a workspace's flag can be
 * read from (each project partition's and the user scope's).
 */
async function localAgentGitExcludeInput(): Promise<string> {
  const { projectsRootDir } = await import('./utils/partition.js');
  const projects = (await loadManifest()).scopes;

  const entries = Object.keys(projects).filter((key) => parseScopeKey(key).scope === 'project').sort()
    .map((key) => [key, projects[key].skills, projects[key].rules, projects[key].claudemd]);

  const configs = [path.join(getTeamaiHomePath(), 'config.yaml'),
    ...(await listDirs(projectsRootDir())).sort().map((dir) => path.join(projectsRootDir(), dir, 'config.yaml'))];

  const parts = [JSON.stringify(entries)];

  for (const file of configs) parts.push(file, (await readFileSafe(file)) ?? '');

  return contentHash(parts.join('\0'));
}

/**
 * Bring the `local-agent` blocks in step with the manifest and each
 * workspace's flag (#915). `force` (a session start, or a batch that installed
 * or removed a project skill or rule) always syncs; any other run syncs only
 * when the input changed since the last sync, so it costs no git call.
 */
async function keepLocalAgentGitExclude(config: LocalAgentConfig, force: boolean): Promise<void> {
  // An uninstall_teamai in this run removed the agent: nothing to keep, and nothing to recreate.
  if (!await pathExists(getConfigPath())) return;
  const synced = path.join(getLocalAgentHome(), 'git-exclude-synced.json');

  const input = await localAgentGitExcludeInput().catch((cause: unknown) => {
    log.persist(`git exclude: could not read the local agent's git exclude input: ${messageOf(cause)}`);

    return null;
  });

  if (!force && input !== null && (await readJson<Record<string, string>>(synced))?.['local-agent'] === input) return;
  await syncLocalAgentGitExclude(config);

  if (input === null) return;
  await writeJson(synced, { 'local-agent': input }).catch((cause: unknown) => {
    log.persist(`git exclude: could not write ${synced}: ${messageOf(cause)}`);
  });
}

/**
 * Remove the `local-agent` block from every exclude file the state home
 * records, naming any it cannot write (#915). A line stays while a file it
 * names is still on disk untracked (a copy the teardown kept) in a checkout reading that
 * exclude file, among `roots` and those git lists for its repository, or when
 * none of them does; the record then keeps that exclude file.
 */
async function removeLocalAgentGitExclude(roots: string[]): Promise<string[]> {
  const left: string[] = [];

  try {
    const checkouts = new Set(roots);

    for (const file of await localAgentGitExcludeOwner().record?.files() ?? []) {
      // `<common dir>/info/exclude`: git lists the checkouts from the common directory.
      for (const root of await listWorktrees(path.dirname(path.dirname(file)))) checkouts.add(root);
    }

    const keep = async ({ line, excludeFile }: { line: string; excludeFile: string }): Promise<boolean> => {
      const behindFiles = await modelFilesBehind(line, excludeFile, { roots: [...checkouts] });

      if (behindFiles === null) return true;

      // A file the repository tracks is not hidden by its line.
      for (const file of behindFiles) if ((await gitTracks(file, 'entry')).kind !== 'tracked') return true;

      return false;
    };

    for (const { excludeFile, write, removed } of await removeGitExclude(localAgentGitExcludeOwner(), { keep })) {
      const why = write.kind === 'locked' ? 'another teamai command held it past the wait'
        : write.kind === 'notWritable' || write.kind === 'notReadable' ? write.message
        : write.kind === 'writeFailed' ? write.error
        : null;

      const lines = removed.flatMap((block) => block.lines);

      if (why !== null) {
        left.push(excludeFile);
        log.warn(`Kept the local agent's git exclude block in ${excludeFile}: ${why}. Delete it yourself, from \`# [teamai:local-agent:start]\` `
          + `to \`# [teamai:local-agent:end]\`${lines.length > 0 ? ` (${lines.join(', ')})` : ''}.`);
      }
    }
  } catch (e) {
    left.push(path.join(getLocalAgentHome(), 'git-exclude.json'));
    log.warn(`Could not remove the local agent's git exclude blocks: ${messageOf(e)}`);
  }

  return left;
}

/** The claudemd fragments in an HTTP resource cache, compiled into one block. */
async function cachedClaudemdBlock(repoPath: string): Promise<{ files: string[]; block: string | null }> {
  const claudemdDir = path.join(repoPath, 'claudemd');

  const files = (await pathExists(claudemdDir))
    ? (await fse.readdir(claudemdDir)).filter((file) => file.endsWith('.md')).sort()
    : [];

  const contents: string[] = [];

  for (const file of files) {
    const content = await readFileSafe(path.join(claudemdDir, file));

    if (content) contents.push(content);
  }

  return { files, block: compileClaudemdBlock(contents) };
}

/**
 * The HTTP agent's claudemd instructions for the project at `cwd`, as text a
 * session hook adds (#945): Pi, OMP and Hermes have no project file of their
 * own. Empty outside a project the agent delivered to, and in a workspace
 * the agent does not serve (see enrollWorkspace; read only, as the hook
 * runs outside the sync lock).
 */
export async function localAgentInstructionText(cwd: string, tool = ''): Promise<string> {
  const workspacePath = await resolveWorkspacePath(cwd);

  if (!workspacePath) return '';
  const config = await loadLocalAgentConfig({ dryRun: true });

  if (!config) return '';

  if (!config.workspaceBindings[workspacePath]) {
    const anchors = await resolveAnchors(cwd);

    if (!(anchors && config.workspaceBindings[anchors.repoAnchor]) && !await deliveredToWorkspace(workspacePath)) return '';
  }

  const native = await nativeProjectInstructions(tool, workspacePath);

  if (native.includes(TEAMAI_CLAUDEMD_START) || native.includes(TEAMAI_CLAUDEMD_END)) return '';
  const { block } = await cachedClaudemdBlock(await getResourceRepoPath('project', workspacePath));

  return block ? instructionHookText({ claudemd: block }, false) : '';
}

/**
 * Deliver the HTTP agent's claudemd block to `teamConfig`'s tools, and
 * strip the blocks earlier releases left in files no installed tool of
 * `fullTeamConfig` reads now, as pull does (#945). Returns the tools whose
 * target holds the block now (#915).
 */
async function syncClaudemd(
  teamConfig: TeamaiConfig,
  localConfig: LocalConfig,
  repoPath: string,
  workspacePath: string | undefined,
  fullTeamConfig: TeamaiConfig,
): Promise<string[]> {
  const { files, block } = await cachedClaudemdBlock(repoPath);
  let syncedAny = false;
  // Why each tool got nothing, for the ACK when none did.
  const skipped: string[] = [];
  const reached: string[] = [];
  // The targets resolveInstructionTargets checks below (#915: Copilot's moves with the flag).
  const install = { ...installOf(teamConfig, localConfig), gitExclude: isGitExcludeEnabled(localConfig, fullTeamConfig) };

  for (const tool of Object.keys(install.toolPaths)) {
    // Pi, OMP and Hermes in a project take the cache from their extension or
    // plugin through `hook-dispatch instructions` (localAgentInstructionText).
    if (deliversInstructionsByHook(tool, localConfig.scope)) {
      const problem = await hookDeliveryProblem(teamConfig, localConfig, tool, block);

      if (problem) {
        log.debug(`local-agent: skipped CLAUDE.md sync for ${tool}: ${problem}`);
        skipped.push(problem);
        continue;
      }

      log.debug(`local-agent: ${tool} adds the CLAUDE.md instructions through its extension`);
      syncedAny = true;
      reached.push(tool);
      continue;
    }

    const location = await locate(tool, 'blocks', install);

    // A server-sent workspace can exist where OpenClaw's own lookup finds none.
    const sentWorkspace = tool === 'openclaw' && localConfig.scope !== 'project' && workspacePath !== undefined && await pathExists(workspacePath)
      ? workspacePath
      : null;

    const own: FilePlace | null = sentWorkspace !== null
      ? { kind: 'file', path: path.join(sentWorkspace, 'AGENTS.md'), owned: false, header: null }
      : ownOf(location);

    const unreadable = sentWorkspace === null ? unreadableConfigOf(location) : undefined;

    if (unreadable !== undefined) {
      const problem = `${unreadable.file} does not parse as JSON or JSON5, so teamai cannot tell which workspace ${tool} reads, `
        + 'and writes no instructions there. Fix that file, then retry.';

      log.warn(problem);
      skipped.push(problem);
      continue;
    }

    if (own === null) continue;
    const toolInstalled = sentWorkspace !== null || writable(location) !== null;

    if (!toolInstalled) {
      log.debug(`Skipped CLAUDE.md sync for ${tool}: target not found`);
      continue;
    }

    const claudeMdPath = own.path;
    const baseDir = resolveBaseDir(localConfig);
    // OpenCode V1's Claude fallback already carries the blocks, as in pull
    // (#945), so OpenCode's file is written for V2's plugin but not listed.
    const claudeUserFile = opencodeV1ClaudeFile(getUserHome());

    const viaClaude = tool === 'opencode' && localConfig.scope === 'user'
      && (await readFileSafe(claudeUserFile))?.includes(TEAMAI_CLAUDEMD_START) === true
      && !await pathExists(path.join(path.dirname(claudeMdPath), 'AGENTS.md'));

    const target = instructionTargetOf(own);
    const plan = await planInstructionFiles([target], { claudemd: block });

    // A warning means the file was left as it was: nothing reached the tool.
    if (plan.warnings.length > 0) {
      for (const warning of plan.warnings) log.warn(warning);
      skipped.push(...plan.warnings);
      continue;
    }

    const { failures, files: writtenFiles } = await applyInstructionPlan(plan, { dryRun: false });

    if (failures.length > 0) {
      log.warn(`Failed to sync CLAUDE.md instructions to ${tool}: ${failures.join(' ')}`);
      skipped.push(...failures);
      continue;
    }

    if (tool === 'opencode') {
      await registerOpencodeContext(teamConfig, localConfig, { targets: [target], stale: [], opencodeFallback: viaClaude ? claudeUserFile : null }, false, writtenFiles);

      // OpenCode V1 reads the file only through its `instructions` entry.
      if (block && !viaClaude) {
        const { opencodeContextReference, readOpencodeInstructionList } = await import('./resources/opencode-config.js');
        const { config, entry } = opencodeContextReference(claudeMdPath, localConfig.scope, baseDir);

        if (!(await readOpencodeInstructionList(config))?.includes(entry)) {
          const problem = `OpenCode does not load ${claudeMdPath}: teamai could not add "${entry}" to the instructions of ${config} `
            + '(the file is missing, unreadable or not plain JSON). Add the entry by hand, or run `teamai doctor`.';

          log.warn(problem);
          skipped.push(problem);
          continue;
        }
      }
    }

    log.debug(`local-agent: ${block ? 'synced' : 'removed'} CLAUDE.md instructions for ${tool}`);
    syncedAny = true;
    reached.push(tool);
  }

  // Commands deliver to one tool at a time, but earlier commands may already
  // have reached the other writers. Verify current destinations rather than
  // forgetting those deliveries or trusting a receipt for an older prompt.
  const resolved = await resolveInstructionTargets(fullTeamConfig, localConfig);

  for (const hook of resolved.hooks) {
    if (!reached.includes(hook.tool) && !await hookDeliveryProblem(fullTeamConfig, localConfig, hook.tool, block)) {
      reached.push(hook.tool);
    }
  }

  for (const target of resolved.targets) {
    if (target.tools.every((tool) => reached.includes(tool))) continue;

    // A failed write in this command cannot become a previous delivery.
    if (target.tools.some((tool) => teamConfig.toolPaths[tool] && !reached.includes(tool))) continue;

    try {
      await readFileIfExists(target.path);
    } catch (error) {
      log.debug(`local-agent: retained retired instructions because ${target.path} could not be verified: ${messageOf(error)}`);
      continue;
    }

    const verification = await planInstructionFiles([target], { claudemd: block });

    if (verification.files[0]?.status !== 'current') continue;

    for (const tool of target.tools) {
      if (tool === 'opencode' && block && !resolved.opencodeFallback) {
        const { opencodeContextReference, readOpencodeInstructionList } = await import('./resources/opencode-config.js');
        const { config, entry } = opencodeContextReference(target.path, localConfig.scope, resolveBaseDir(localConfig));

        if (!(await readOpencodeInstructionList(config))?.includes(entry)) continue;
      }

      reached.push(tool);
    }
  }

  const cleanup = await planInstructionFiles([], {}, await retiredFilesOfReached(fullTeamConfig, localConfig, reached), { claudemd: block });

  for (const warning of cleanup.warnings) log.warn(warning);
  const { report, failures } = await applyInstructionPlan(cleanup, { dryRun: false });

  for (const line of report) log.info(`${line}: no installed tool loads them from this file`);

  for (const failure of failures) log.warn(failure);

  if (cleanup.warnings.length > 0 || failures.length > 0) {
    throw new Error(['CLAUDE.md sync could not remove the retired instructions. Repair the files and retry.',
      ...cleanup.warnings, ...failures].join(' '));
  }

  // Removing the last prompt fails too when a target kept it.
  if (!syncedAny && (files.length > 0 || skipped.length > 0)) {
    throw new Error(['CLAUDE.md sync landed on no tool: every configured target was skipped.', ...skipped].join(' '));
  }

  return reached;
}

/**
 * Why a hook tool cannot add the HTTP agent's instructions in this scope, or
 * null when it can: not installed, its extension or plugin not ready, or the
 * text over its prompt section's limit. The text counts the team's blocks the
 * same hook adds for this project, when a team repo governs it.
 */
async function hookDeliveryProblem(
  teamConfig: TeamaiConfig,
  localConfig: LocalConfig,
  tool: string,
  block: string | null,
): Promise<string | null> {
  const hook = (await resolveInstructionTargets(teamConfig, localConfig)).hooks.find((entry) => entry.tool === tool);

  if (!hook) return `${tool} is not installed here.`;
  const channel = await channelReadiness(tool, hook.probe, { teamConfig, localConfig });

  if (!channel.ready) return channel.fix;

  if (hook.limit === undefined) return null;
  const parts = [block ? instructionHookText({ claudemd: block }, false) : ''];
  const { loadTeamConfig, resolveConfigForDir } = await import('./config.js');
  const memberConfig = localConfig.projectRoot ? await resolveConfigForDir(localConfig.projectRoot) : null;
  const memberTeam = memberConfig ? await loadTeamConfig(memberConfig.repo.localPath, memberConfig) : null;

  if (memberConfig && memberTeam) parts.unshift(await instructionHookTextFor(memberTeam, memberConfig, tool));
  const length = parts.filter(Boolean).join('\n\n').length;

  return length > hook.limit
    ? `${tool} cannot load this project's instructions: with the HTTP prompts they are ${length} characters, over the `
      + `${hook.limit}-character limit of its prompt section, so ${tool} skips them. Shorten the prompts for this project.`
    : null;
}

async function ackCommand(
  config: LocalAgentConfig,
  tag: string,
  command: LocalAgentCommand,
  status: 'success' | 'failed',
  version?: string,
  error?: string,
  tool?: string,
): Promise<void> {
  await localAgentFetch(config, tag, 'ack', {
    method: 'POST',
    body: JSON.stringify({
      id: command.id,
      type: command.type ?? '',
      status,
      error: error ?? '',
      version,
    }),
  }, { tool });
}

function requireModelString(
  value: JsonValue | undefined,
  field: keyof Pick<DeliveredModel, 'provider' | 'model_id' | 'name' | 'base_url' | 'api_key'>,
): string {
  const text = z.string().safeParse(value);

  if (!text.success || !text.data.trim()) {
    throw new Error(`apply_model_config: ${field} must be a non-empty string`);
  }

  return text.data.trim();
}

/** CodeBuddy maxOutputTokens when the backend omits max_tokens or sends 0 (Go zero value). */
const DEFAULT_MAX_TOKENS = 4096;

function optionalPositiveInteger(value: JsonValue | undefined, field: 'max_tokens' | 'context_window'): number | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  const digits = z.string().regex(/^\d+$/).safeParse(value);
  const normalized = z.number().safeParse(digits.success ? Number(digits.data) : value);

  if (!normalized.success || !Number.isSafeInteger(normalized.data) || normalized.data < 0) {
    throw new Error(`apply_model_config: ${field} must be a positive integer`);
  }

  // 0 is the Go zero value for an unset int, not a real output/context cap.
  if (normalized.data === 0) return undefined;

  return normalized.data;
}

function deliveredModelType(value: JsonValue | undefined): DeliveredModel['model_type'] {
  const text = z.string().trim().safeParse(value);

  if (!text.success) return undefined;
  const type = text.data.toLowerCase();

  if (type === 'openai-completions' || type === 'openai-responses' || type === 'anthropic-messages') return type;

  return undefined;
}

/** The models an `apply_model_config` command delivers, and whether they are the full set (`{ models: [...] }`) or one model. */
interface DeliveredModels {
  models: DeliveredModel[];
  fullSnapshot: boolean;
}

function parseDeliveredModels(raw: string | undefined): DeliveredModels {
  if (!raw) throw new Error('apply_model_config: missing cmd');
  let parsed: JsonValue;

  try {
    parsed = parseJson(raw);
  } catch {
    throw new Error('apply_model_config: cmd must be valid JSON');
  }

  const snapshot = isJsonObject(parsed) && 'models' in parsed ? parsed : undefined;
  const fullSnapshot = snapshot !== undefined;
  const values = snapshot ? snapshot.models : [parsed];

  if (!Array.isArray(values)) {
    throw new Error('apply_model_config: models must be an array');
  }

  const seen = new Set<string>();

  const models = values.map((input) => {
    if (!isJsonObject(input)) {
      throw new Error('apply_model_config: each model must be an object');
    }

    const modelId = requireModelString(input.model_id, 'model_id');

    if (modelId === '__proto__' || modelId === 'prototype' || modelId === 'constructor') {
      throw new Error(`apply_model_config: reserved model_id "${modelId}"`);
    }

    const model: DeliveredModel = {
      provider: requireModelString(input.provider, 'provider'),
      model_id: modelId,
      name: requireModelString(input.name, 'name'),
      base_url: requireModelString(input.base_url, 'base_url'),
      api_key: requireModelString(input.api_key, 'api_key'),
      max_tokens: optionalPositiveInteger(input.max_tokens, 'max_tokens'),
      context_window: optionalPositiveInteger(input.context_window, 'context_window'),
    };

    const modelType = deliveredModelType(input.model_type);

    if (modelType !== undefined) model.model_type = modelType;

    if (input.input_types !== undefined) {
      model.input_types = z.array(z.string()).parse(input.input_types);
    }

    let parsedUrl: URL;

    try {
      parsedUrl = new URL(model.base_url);
    } catch {
      throw new Error('apply_model_config: base_url must be a valid URL');
    }

    if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
      throw new Error('apply_model_config: base_url must use http or https');
    }

    if (seen.has(model.model_id)) {
      throw new Error(`apply_model_config: duplicate model_id "${model.model_id}"`);
    }

    seen.add(model.model_id);

    return model;
  });

  return { models, fullSnapshot };
}

/** A model entry TeamAI writes into a CodeBuddy or WorkBuddy models.json. */
type BuddyModelEntry = {
  id: string;
  name: string;
  vendor: string;
  apiKey: string;
  maxInputTokens?: number;
  maxOutputTokens?: number;
  url: string;
  supportsToolCall: boolean;
};

function buddyModelEntry(model: DeliveredModel): BuddyModelEntry {
  const baseUrl = model.base_url.replace(/\/+$/, '');
  const limits: Pick<BuddyModelEntry, 'maxInputTokens' | 'maxOutputTokens'> = {};

  if (model.context_window !== undefined) limits.maxInputTokens = model.context_window;

  limits.maxOutputTokens = model.max_tokens ?? DEFAULT_MAX_TOKENS;

  return {
    id: model.model_id,
    name: model.name,
    vendor: model.provider,
    apiKey: model.api_key,
    ...limits,
    url: baseUrl.endsWith('/chat/completions') ? baseUrl : `${baseUrl}/chat/completions`,
    supportsToolCall: true,
  };
}

async function readJsonObject(filePath: string): Promise<JsonObject> {
  const source = await readFileSafe(filePath);

  if (source === null) return {};

  try {
    const parsed = parseJson(source);

    if (!isJsonObject(parsed)) {
      throw new Error('root must be an object');
    }

    return parsed;
  } catch (error) {
    throw new Error(
      `apply_model_config: cannot parse ${modelConfigDisplayPath(filePath)}: ${messageOf(error)}`,
      { cause: error },
    );
  }
}

/** Atomically update a model dotfile without replacing a user-managed symlink. */
async function writeModelJson(filePath: string, data: JsonValue): Promise<void> {
  let targetPath = filePath;

  try {
    if ((await fs.promises.lstat(filePath)).isSymbolicLink()) {
      targetPath = await fs.promises.realpath(filePath);
    }
  } catch (error) {
    if (errnoCode(error) !== 'ENOENT') throw error;
  }

  // Set the temp file's mode before the atomic rename. A post-rename chmod
  // would introduce a symlink-following TOCTOU window.
  await writeJsonAtomic(targetPath, data, { mode: 0o600 });
}

// ─── Model API keys out of git (#915) ─────────────────────────

/** The `credentials` git exclude owner: model API keys written into a project, kept out of git whatever the flag. */
function credentialsGitExcludeOwner(): GitExcludeOwner {
  return { name: 'credentials', record: stateHomeRecord(getLocalAgentHome(), 'credentials') };
}

const MODEL_KEY_RERUN = 'apply the model config again';

/**
 * List `file` in the `credentials` block before a model API key goes into it.
 * Only git confirming that it ignores the file, or the file being in no git
 * repository, lets the key through; anything else throws why git could still
 * commit it and how to fix that, so the key is not written.
 */
async function keepModelKeyOutOfGit(file: string): Promise<void> {
  const [{ result }] = await ensureGitExclude(credentialsGitExcludeOwner(), [file], { rerun: MODEL_KEY_RERUN });

  // Excluded, or outside any repository, where nothing could commit it.
  if (!('reason' in result)) return;
  throw new Error(`apply_model_config: withheld the model API key from ${file}: teamai could not keep the file out of git: ${result.reason}. `
    + `The file is left as it was. ${result.fix}`);
}

const TEAMAI_MODEL_GITIGNORE = ['# Local model credentials', 'models.json'];

/**
 * Delete the `.codebuddy/.gitignore` an older teamai created for `models.json`,
 * while it holds only those two lines and git says it does not track it. One the
 * member or the team edited, or committed, stays, and so does one git cannot judge.
 */
async function removeTeamaiModelGitignore(workspacePath: string): Promise<void> {
  const file = path.join(workspacePath, '.codebuddy', '.gitignore');
  const content = await readFileSafe(file);

  if (content === null) return;
  const lines = content.split(/\r?\n/).map((line) => line.trimEnd()).filter(Boolean);

  if (lines.length !== TEAMAI_MODEL_GITIGNORE.length || lines.some((line, i) => line !== TEAMAI_MODEL_GITIGNORE[i])) return;

  if (!await gitUntracked(file)) return;
  await remove(file);
}

/** Whether a reconciled models document holds nothing: no model, and no other setting of the member's. */
function holdsNoModels(document: JsonObject | JsonValue[]): boolean {
  if (Array.isArray(document)) return document.length === 0;

  return Object.entries(document).every(([key, value]) =>
    (key === 'models' || key === 'availableModels') && Array.isArray(value) && value.length === 0);
}

/** Whether a models file may hold an API key: it exists and is not proven to hold none. */
async function mayHoldModelKey(file: string): Promise<boolean> {
  let content: string | null;

  try {
    content = await readFileSafe(file);
  } catch {
    return true;
  }

  if (content === null) return false;

  try {
    const parsed = parseJson(content);
    const entries = Array.isArray(parsed) ? parsed : isJsonObject(parsed) ? parsed.models : undefined;

    if (entries === undefined && isJsonObject(parsed)) return false;

    if (!Array.isArray(entries)) return true;

    // An entry that is not an object, or one with a non-empty `apiKey`, may hold a key.
    return entries.some((entry) => !(entry instanceof Object)
      || (isJsonObject(entry) && entry.apiKey !== undefined && entry.apiKey !== ''));
  } catch {
    return true;
  }
}

/**
 * The checkouts the local agent knows: every workspace it was bound to,
 * installed skills or rules in, or wrote models into, and the other checkouts
 * of each one's repository when git names them all. Read it before a teardown
 * deletes those records.
 */
export async function localAgentCheckouts(): Promise<string[]> {
  const config = await loadLocalAgentConfig().catch(() => null);
  const manifest = (await readJson<ModelConfigManifest>(getModelManifestPath()).catch(() => null)) ?? {};
  const installed = Object.keys((await loadManifest().catch(() => null))?.scopes ?? {}).flatMap((key) => parseScopeKey(key).workspacePath ?? []);
  const workspaces = new Set([...Object.keys(config?.workspaceBindings ?? {}), ...Object.keys(manifest.workspaceModels ?? {}), ...installed]);
  const roots = new Set<string>();

  for (const workspace of workspaces) {
    const checkout = await pathExists(path.join(workspace, '.git')) ? workspace
      : await checkoutForRepoAnchor(workspace);

    if (!checkout) {
      if (!await gitCommonDir(workspace)) roots.add(workspace);
      continue;
    }

    roots.add(checkout);

    for (const root of await listWorktrees(checkout)) roots.add(root);
  }

  return [...roots];
}

/**
 * The files a line of `excludeFile` (a `credentials` line: model files) still keeps out of
 * git: in each checkout that reads that exclude file, among `roots` and the
 * ones the local agent knows, the file the line names when it is there
 * (`withKey`: when it may hold a key). Null when none of those checkouts reads
 * that exclude file, so nothing here can judge the line.
 */
export async function modelFilesBehind(
  line: string,
  excludeFile: string,
  options: { roots?: string[]; withKey?: boolean } = {},
): Promise<string[] | null> {
  const { mcpExcludePatternPath } = await import('./mcp-git-exclude.js');
  const rel = mcpExcludePatternPath(line);
  let judged = false;
  const files = new Set<string>();

  for (const root of new Set([...options.roots ?? [], ...await localAgentCheckouts()])) {
    const placed = await gitExcludeFile(root);

    if (placed?.excludeFile !== excludeFile) continue;
    judged = true;
    const file = path.join(placed.root, rel);

    const there = options.withKey
      ? await mayHoldModelKey(file)
      : await fs.promises.lstat(file).then(() => true, () => false);

    if (there) files.add(file);
  }

  return judged ? [...files] : null;
}

/**
 * Remove the `credentials` lines whose models file is gone from every checkout
 * that reads their exclude file. Run once a models file was deleted. The
 * exclude files it could not update.
 */
async function releaseModelKeyLines(): Promise<string[]> {
  const left: string[] = [];

  try {
    // The checkouts reading each recorded exclude file, for a retry that no longer has the workspaces' records.
    const roots: string[] = [];

    for (const file of await credentialsGitExcludeOwner().record?.files() ?? []) roots.push(...await listWorktrees(path.dirname(path.dirname(file))));

    const results = await removeGitExclude(credentialsGitExcludeOwner(), {
      keep: async ({ line, excludeFile }) => (await modelFilesBehind(line, excludeFile, { roots }))?.length !== 0,
    });

    for (const { excludeFile, write, removed } of results) {
      const why = write.kind === 'locked' ? 'another teamai command held it past the wait'
        : write.kind === 'notWritable' || write.kind === 'notReadable' ? write.message
        : write.kind === 'writeFailed' ? write.error
        : null;

      const lines = removed.flatMap((block) => block.lines);

      if (why !== null && lines.length > 0) {
        left.push(excludeFile);
        log.warn(`Kept ${lines.join(', ')} in ${excludeFile}: ${why}. Delete it yourself, with the block's \`# [teamai:credentials:start]\` `
          + 'and `# [teamai:credentials:end]` lines once it holds no other line.');
      }
    }
  } catch (e) {
    left.push(path.join(getLocalAgentHome(), 'git-exclude.json'));
    log.warn(`Could not remove the git exclude lines of deleted model files: ${messageOf(e)}`);
  }

  return left;
}

/**
 * Local-agent removal: take teamai's models out of every project's models
 * file. A file left with nothing goes, and then its git exclude line. The
 * models files it could not clean, whose record the teardown then keeps.
 */
async function removeWorkspaceModels(): Promise<string[]> {
  let manifest: ModelConfigManifest;

  try {
    const raw = await readFileIfExists(getModelManifestPath());
    const parsed = raw === null ? {} : parseJson(raw);

    if (!isJsonObject(parsed)) throw new Error('not a JSON object');
    const record = ModelConfigManifestSchema.safeParse(parsed);

    if (!record.success) throw new Error('it does not hold the fields teamai records');
    manifest = record.data;
  } catch (e) {
    // Without it nothing says which models are teamai's: none is taken out, and it stays.
    log.warn(`Could not read teamai's model record ${getModelManifestPath()}: ${messageOf(e)}. `
      + 'No project models file was changed.');

    return [getModelManifestPath()];
  }

  const left: string[] = [];
  // Like the other tools' home configs, Grok's own ~/.grok/config.toml keeps its models.
  const grokHome = path.join(toolHome('grok'), 'config.toml');
  let grok = manifest.deliveredModels?.grok;

  for (const [file, record] of Object.entries(grok?.files ?? {})) {
    if (record.agent !== 'grok' || file === grokHome) continue;

    try {
      grok = await reconcileGrokModels([], true, grok, file);
    } catch (e) {
      left.push(file);
      log.warn(`Could not remove teamai's models from ${file}: ${messageOf(e)}`);
    }
  }

  for (const [workspacePath, scopeManifest] of Object.entries(manifest.workspaceModels ?? {})) {
    // oxlint-disable-next-line teamai/tool-facts -- the keys of a workspace's buddy models record (BuddyAgent)
    for (const agentKind of ['codebuddy', 'workbuddy'] as const) {
      if (scopeManifest[agentKind] === undefined) continue;

      try {
        await reconcileBuddyModels([], true, scopeManifest, agentKind, workspacePath);
      } catch (e) {
        left.push(buddyModelsPath(agentKind, workspacePath));
        log.warn(`Could not remove teamai's models from ${buddyModelsPath(agentKind, workspacePath)}: ${messageOf(e)}`);
      }
    }
  }

  for (const [codexTool, deliveredCodex] of Object.entries(manifest.deliveredModels ?? {})) {
    if (!isCodexModelTool(codexTool) || Object.keys(deliveredCodex.files).length === 0) continue;

    try {
      await reconcileCodexModels([], true, deliveredCodex, await codexUserRoot(codexTool), async (record) => {
        manifest.deliveredModels = { ...manifest.deliveredModels, [codexTool]: record };
        await writeJsonAtomic(getModelManifestPath(), manifest);
      });
    } catch (e) {
      left.push(...Object.keys(deliveredCodex.files));
      log.warn(`Could not remove teamai's Codex models from ${Object.keys(deliveredCodex.files).join(', ')}: ${messageOf(e)}`);
    }
  }

  return left;
}

/** A Buddy models.json: its model entries, and the object wrapping them unless the file is a bare array. */
interface BuddyModelsDocument {
  existing: JsonValue[];
  doc?: JsonObject;
}

async function readBuddyModelEntries(filePath: string): Promise<BuddyModelsDocument> {
  const source = await readFileSafe(filePath);

  // The current WorkBuddy / CodeBuddy documentation uses an object wrapper.
  // Product releases also accept the legacy top-level array, so preserve that
  // shape when a user already has one instead of forcing a migration.
  if (source === null) return { existing: [], doc: {} };

  try {
    const doc = parseJson(source);

    if (Array.isArray(doc)) return { existing: doc };

    if (!isJsonObject(doc)) {
      throw new Error('root must be an object or array');
    }

    const existing = doc.models === undefined ? [] : doc.models;

    if (!Array.isArray(existing)) {
      throw new Error('models must be an array');
    }

    return { existing, doc };
  } catch (error) {
    throw new Error(
      `apply_model_config: cannot parse ${modelConfigDisplayPath(filePath)}: ${messageOf(error)}`,
      { cause: error },
    );
  }
}

async function reconcileBuddyModels(
  models: DeliveredModel[],
  fullSnapshot: boolean,
  scopeManifest: BuddyModelManifest,
  agentKind: BuddyAgentKind,
  workspacePath?: string,
): Promise<void> {
  const targetFile = buddyModelsPath(agentKind, workspacePath);
  const { existing, doc } = await readBuddyModelEntries(targetFile);

  const previouslyManaged = (agentKind === 'codebuddy'
    ? scopeManifest.codebuddy
    : scopeManifest.workbuddy) ?? {};

  const nextManaged: Record<string, string> = fullSnapshot ? {} : { ...previouslyManaged };
  const incomingIds = new Set(models.map((model) => model.model_id));
  const removedManaged = new Set<string>();
  const preserved: JsonValue[] = [];
  const occupiedIds = new Set<string>();

  for (const entry of existing) {
    const id = isJsonObject(entry) ? z.string().safeParse(entry.id).data : undefined;

    if (id && previouslyManaged[id] && entryHash(entry) === previouslyManaged[id]) {
      if (fullSnapshot || incomingIds.has(id)) {
        removedManaged.add(id);
        continue;
      }

      preserved.push(entry);
      occupiedIds.add(id);
      continue;
    }

    preserved.push(entry);

    if (id) occupiedIds.add(id);

    if (id && previouslyManaged[id]) delete nextManaged[id];
  }

  for (const model of models) {
    if (occupiedIds.has(model.model_id)) continue;
    const entry = buddyModelEntry(model);
    preserved.push(entry);
    nextManaged[model.model_id] = entryHash(entry);
  }

  if (doc) {
    doc.models = preserved;

    if (Array.isArray(doc.availableModels) && doc.availableModels.length > 0) {
      const available = doc.availableModels.flatMap((id) => {
        const kept = z.string().refine((text) => !removedManaged.has(text)).safeParse(id);

        return kept.success ? [kept.data] : [];
      });

      for (const id of Object.keys(nextManaged)) {
        if (!available.includes(id)) available.push(id);
      }

      doc.availableModels = available;
    }
  }

  const document = doc ?? preserved;
  const present = await fs.promises.lstat(targetFile).catch(() => null);

  if (workspacePath && Object.keys(nextManaged).length === 0 && holdsNoModels(document)) {
    if (!present || (scopeManifest.createdModelsFile && !present.isSymbolicLink() && await gitUntracked(targetFile))) {
      // Nothing left in a file teamai created, or no file: it goes, then its git exclude line.
      await remove(targetFile);
      delete scopeManifest.createdModelsFile;
      await removeTeamaiModelGitignore(workspacePath);
      await releaseModelKeyLines();
    } else {
      // A file teamai did not create, one git tracks, or a member's link stays, and so does its line.
      await writeModelJson(targetFile, document);
    }
  } else {
    if (workspacePath && Object.keys(nextManaged).length > 0) await keepModelKeyOutOfGit(targetFile);
    await writeModelJson(targetFile, document);

    if (workspacePath && !present) scopeManifest.createdModelsFile = true;

    if (workspacePath && Object.keys(nextManaged).length > 0) await removeTeamaiModelGitignore(workspacePath);
  }

  if (agentKind === 'codebuddy') scopeManifest.codebuddy = nextManaged;
  else scopeManifest.workbuddy = nextManaged;
}

/** The gateway env TeamAI writes into Claude's settings.json for a delivered model. */
type ClaudeGatewayEnv = {
  ANTHROPIC_BASE_URL: string;
  ANTHROPIC_AUTH_TOKEN: string;
  ANTHROPIC_CUSTOM_MODEL_OPTION: string;
  ANTHROPIC_CUSTOM_MODEL_OPTION_NAME: string;
};

function claudeEnvForModel(model: DeliveredModel): ClaudeGatewayEnv {
  const baseUrl = model.base_url.replace(/\/+$/, '').replace(/\/v1$/, '');

  return {
    ANTHROPIC_BASE_URL: baseUrl,
    ANTHROPIC_AUTH_TOKEN: model.api_key,
    ANTHROPIC_CUSTOM_MODEL_OPTION: model.model_id,
    ANTHROPIC_CUSTOM_MODEL_OPTION_NAME: model.name,
  };
}

/**
 * Drop the Codex provider and candidate catalog the agent delivered into `codexRoot`.
 * For `teamai init` moving the Codex root: a leftover `model_provider = "teamai"`
 * or catalog path would stop Codex from starting. No-op when nothing was delivered.
 */
export async function releaseCodexModelConfig(codexRoot: string): Promise<void> {
  const manifest = (await readJson<ModelConfigManifest>(getModelManifestPath())) ?? {};
  const previous = manifest.deliveredModels?.codex;

  if (!previous || Object.keys(previous.files).length === 0) return;

  await reconcileCodexModels([], true, previous, codexRoot, async (record) => {
    await writeJsonAtomic(getModelManifestPath(), {
      ...manifest,
      deliveredModels: { ...manifest.deliveredModels, codex: record },
    });
  });
  log.info(`Removed the delivered Codex model config from ${codexRoot}`);
}

/**
 * Drop the gateway env and model profile the agent delivered into `claudeRoot`,
 * and forget them in the manifest. For `teamai init` moving the Claude root:
 * the credentials would otherwise stay in a profile nothing syncs any more.
 * No-op when the agent never delivered a model.
 */
export async function releaseClaudeModelConfig(claudeRoot: string): Promise<void> {
  const manifest = (await readJson<ModelConfigManifest>(getModelManifestPath())) ?? {};

  if (Object.keys(manifest.claudeEnv ?? {}).length === 0) return;
  await reconcileClaudeModels([], manifest, claudeRoot);
  await writeJsonAtomic(getModelManifestPath(), manifest);
  log.info(`Removed the delivered Claude model config from ${claudeRoot}`);
}

async function reconcileClaudeModels(
  models: DeliveredModel[],
  manifest: ModelConfigManifest,
  claudeRoot?: string,
): Promise<void> {
  claudeRoot ??= await claudeUserRoot();
  const settingsPath = path.join(claudeRoot, 'settings.json');
  const profilePath = path.join(claudeRoot, 'teamai-models.json');
  const previousHashes = manifest.claudeEnv ?? {};
  const settings = await readJsonObject(settingsPath);
  const rawEnv = settings.env === undefined ? {} : settings.env;

  if (!isJsonObject(rawEnv)) {
    throw new Error(`apply_model_config: env must be an object in ${settingsPath}`);
  }

  const env = { ...rawEnv };

  if (models.length === 0) {
    // A key the member already removed is not a value. Hashing it throws, and
    // there is nothing left to delete.
    const recorded = Object.entries(previousHashes);

    const canRemoveGateway = recorded.every(
      ([key, hash]) => env[key] === undefined || entryHash(env[key]) === hash,
    );

    if (canRemoveGateway && recorded.some(([key]) => env[key] !== undefined)) {
      for (const key of Object.keys(previousHashes)) delete env[key];
      settings.env = env;
      await writeModelJson(settingsPath, settings);
    }

    await remove(profilePath);
    manifest.claudeEnv = {};

    return;
  }

  // Claude supports one active custom gateway in settings. The first model
  // seeds that gateway; other candidates remain discoverable from its
  // /v1/models endpoint when the gateway implements model discovery.
  const desired = claudeEnvForModel(models[0]);
  await writeModelJson(profilePath, { env: desired });

  // Any of these keys, if the user already set them, means they have their own
  // Claude gateway/model config we must not silently take over. Beyond the keys
  // we write, this also covers auth the gateway swap would break
  // (ANTHROPIC_API_KEY, ANTHROPIC_CUSTOM_HEADERS) and the user's model choice
  // (ANTHROPIC_DEFAULT_{OPUS,SONNET,HAIKU}_MODEL).
  const conflictKeys = new Set([
    ...Object.keys(desired),
    'ANTHROPIC_API_KEY',
    'ANTHROPIC_CUSTOM_HEADERS',
    'ANTHROPIC_DEFAULT_OPUS_MODEL',
    'ANTHROPIC_DEFAULT_SONNET_MODEL',
    'ANTHROPIC_DEFAULT_HAIKU_MODEL',
  ]);

  // A value is TeamAI-managed if it matches what we recorded last time or the
  // value currently in settings.json (settings.json is our own output, so a
  // process.env var equal to it is Claude re-injecting settings.json.env into
  // the hook, not a user's independent shell config).
  const isManagedValue = (key: string, value: string): boolean => (
    (previousHashes[key] !== undefined && entryHash(value) === previousHashes[key]) ||
    (env[key] !== undefined && entryHash(value) === entryHash(env[key]))
  );

  // The guard must see config the user set outside settings.json too. Users who
  // run Claude via shell `export ANTHROPIC_*` keep no gateway in settings.json,
  // so a settings-only check reads env[key] === undefined and wrongly seizes the
  // slot — settings.json then outranks the shell env and breaks their setup.
  // But Claude injects settings.json.env into the hook's own environment, so we
  // must NOT treat our own re-injected managed values as a user conflict — doing
  // so would block every follow-up sync and strand the user on stale config.
  const userOwnsInShell = (key: string): boolean => {
    const value = process.env[key];

    if (value === undefined || value.trim() === '') return false;

    return !isManagedValue(key, value);
  };

  const shellConflicts = [...conflictKeys].filter(userOwnsInShell);

  if (shellConflicts.length > 0) {
    // The user has their own gateway/model config in the shell. Skip the write,
    // but keep manifest.claudeEnv intact: this is not the user editing our
    // managed settings.json entry, so we must stay able to reconcile once the
    // shell config goes away.
    await appendErrorLog({
      apply_model_config: 'skipped claude gateway: user owns conflicting shell env',
      conflicts: shellConflicts,
    });

    return;
  }

  const canManage = [...conflictKeys].every((key) => (
    env[key] === undefined ||
    (previousHashes[key] !== undefined && entryHash(env[key]) === previousHashes[key])
  ));

  if (!canManage) {
    // A success ack tells the server this model is delivered, so it stops sending
    // the command. Fail instead: the member's gateway stays put, and a later sync
    // can write it once those keys are gone.
    throw new Error(
      'apply_model_config: skipped claude gateway: settings.json already has a user-owned Anthropic config',
    );
  }

  for (const [key, hash] of Object.entries(previousHashes)) {
    if (env[key] !== undefined && entryHash(env[key]) === hash) delete env[key];
  }

  Object.assign(env, desired);
  settings.env = env;
  await writeModelJson(settingsPath, settings);
  manifest.claudeEnv = Object.fromEntries(
    Object.entries(desired).map(([key, value]) => [key, entryHash(value)]),
  );
}

async function applyModelConfig(
  config: LocalAgentConfig,
  command: LocalAgentCommand,
  context: LocalAgentContext,
): Promise<void> {
  const { models, fullSnapshot } = parseDeliveredModels(command.cmd);
  const manifest = (await readJson<ModelConfigManifest>(getModelManifestPath())) ?? {};
  const agentKind = modelAgentKind(context.tool);

  if (!agentKind) {
    throw new Error(`apply_model_config: unsupported agent "${context.tool ?? ''}"`);
  }

  // OpenClaw, Hermes and DSH read delivered models only in their home config,
  // so a workspace command writes that file, as their skills already land where
  // the tool reads them. No project scope to honour, nothing to refuse.
  const scope = agentKind === 'openclaw' || agentKind === 'hermes' || agentKind === 'dsh' || agentKind === 'codex'
    ? 'user' : normalizeScope(command.scope);

  const workspacePath = scope === 'project'
    ? await resolveAgentWorkspacePath(config, context.tool, command.workspace_path ?? context.cwd)
    : undefined;

  if (scope === 'project' && !workspacePath) {
    throw new Error('apply_model_config: workspace command is missing workspace_path');
  }

  if (workspacePath && config.workspaceBindings[workspacePath] === undefined) {
    throw new Error(
      `apply_model_config: workspace "${path.basename(workspacePath)}" is not a registered binding`,
    );
  }

  if (agentKind === 'claude' && workspacePath) {
    throw new Error('apply_model_config: workspace scope is unsupported for claude');
  }

  // The record is saved through `commit`, after the writes land: a failed record write rolls the files back instead
  // of leaving the member with models the manifest does not know teamai delivered.
  const saveDelivered = (kind: DeliveredModelRecordTool) => async (record: ModelDeliveryRecord): Promise<void> => {
    await writeJsonAtomic(getModelManifestPath(), {
      ...manifest,
      deliveredModels: { ...manifest.deliveredModels, [kind]: record },
    });
  };

  if (agentKind === 'openclaw') {
    await reconcileOpenclawModels(models, fullSnapshot, manifest.deliveredModels?.openclaw, toolHome('openclaw'), saveDelivered('openclaw'));

    return;
  }

  if (agentKind === 'hermes') {
    await reconcileHermesModels(models, fullSnapshot, manifest.deliveredModels?.hermes, toolHome('hermes'), saveDelivered('hermes'));

    return;
  }

  if (agentKind === 'dsh') {
    await reconcileDshModels(models, fullSnapshot, manifest.deliveredModels?.dsh, toolHome('dsh'), saveDelivered('dsh'));

    return;
  }

  if (agentKind === 'grok') {
    if (scope === 'project' && !workspacePath) {
      throw new Error('apply_model_config: workspace command is missing workspace_path');
    }

    const file = workspacePath
      ? path.join(workspacePath, '.grok', 'config.toml')
      : path.join(toolHome('grok'), 'config.toml');

    await reconcileGrokModels(models, fullSnapshot, manifest.deliveredModels?.grok, file, saveDelivered('grok'), workspacePath !== undefined);

    return;
  }

  if (agentKind === 'codex') {
    const codexTool = codexModelTool(context.tool);
    const codexRoot = await codexUserRoot(codexTool);
    // An explicit profile switch takes precedence over server delivery. Keep
    // both the Agent config and delivery manifest intact for a later restore.
    const { isModelProfileManaged } = await import('./models/switch.js');

    if (await isModelProfileManaged('codex', path.join(codexRoot, 'config.toml'))) return;

    await reconcileCodexModels(models, fullSnapshot, manifest.deliveredModels?.[codexTool], codexRoot, saveDelivered(codexTool));

    return;
  }

  if (!workspacePath) {
    // An explicit profile switch takes precedence over server delivery. Keep
    // both the Agent config and delivery manifest intact for a later restore.
    const { isModelProfileManaged } = await import('./models/switch.js');

    if (await isModelProfileManaged(agentKind)) return;
  }

  let scopeManifest: BuddyModelManifest = manifest;

  if (workspacePath) {
    manifest.workspaceModels ??= {};
    manifest.workspaceModels[workspacePath] ??= {};
    scopeManifest = manifest.workspaceModels[workspacePath];
  }

  const previousProviders = scopeManifest.providersByAgent?.[agentKind]
    ?? (!workspacePath && agentKind !== 'workbuddy' ? manifest.providers : undefined)
    ?? {};

  const delivered = Object.fromEntries(models.map((model) => [model.model_id, model.provider]));
  const providers = fullSnapshot ? delivered : { ...previousProviders, ...delivered };

  scopeManifest.providersByAgent = {
    ...scopeManifest.providersByAgent,
    [agentKind]: providers,
  };

  if (agentKind === 'claude') {
    await reconcileClaudeModels(models, manifest);
  } else {
    await reconcileBuddyModels(models, fullSnapshot, scopeManifest, agentKind, workspacePath);
  }

  await writeJsonAtomic(getModelManifestPath(), manifest);
}

/**
 * Tokenize a restricted `teamai` command string into an argv array.
 *
 * Supports single and double quotes so arguments containing spaces survive
 * (e.g. `--name "a b"`). No variable expansion, no globbing; shell
 * metacharacters like `;`, `|`, `&`, `$`, `(`, `)` are treated as literals.
 * Throws when the string is empty, has an unterminated quote, or its first
 * token is not exactly `teamai` — so a backend can never launch anything but
 * a teamai subcommand.
 */
export function parseTeamaiCmd(raw: string): string[] {
  const argv: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  let hasToken = false;

  for (const char of raw) {
    if (quote) {
      if (char === quote) {
        quote = null;
      } else {
        current += char;
      }

      continue;
    }

    if (char === '"' || char === "'") {
      quote = char;
      hasToken = true;
      continue;
    }

    if (char === ' ' || char === '\t' || char === '\n' || char === '\r') {
      if (hasToken) {
        argv.push(current);
        current = '';
        hasToken = false;
      }

      continue;
    }

    current += char;
    hasToken = true;
  }

  if (quote) {
    throw new Error('Unterminated quote in cmd');
  }

  if (hasToken) {
    argv.push(current);
  }

  if (argv.length === 0) {
    throw new Error('Empty cmd');
  }

  if (argv[0] !== 'teamai') {
    throw new Error(`Rejected cmd: only "teamai" subcommands are allowed, got "${argv[0]}"`);
  }

  return argv;
}

/**
 * Resolve the teamai entry script to run a pushed cmd. Prefers the current
 * process entry (`process.argv[1]`) so the running teamai is reused, and
 * falls back to resolving `dist/index.js` from this bundle when argv[1] is
 * unavailable (some sandboxed hook launchers). Returns null when neither
 * resolves.
 */
function resolveCmdEntry(): string | null {
  const argvEntry = process.argv[1];

  if (argvEntry) {
    return argvEntry;
  }

  return resolveTeamaiEntryScript();
}

/**
 * Execute an `uninstall_teamai` command's `cmd` string pushed via sync. Runs a
 * teamai subcommand once with the current Node binary (`process.execPath`) and
 * the resolved entry script — no shell, so there is no metacharacter injection
 * and no PATH dependency (works inside sandboxes with a bundled Node). The
 * whole `process.env` is forwarded so bundled-node runtime variables survive.
 *
 * Throws (which the caller acks as `failed`) when remote cmd is disabled, the
 * cmd is missing/rejected, the entry cannot be resolved, or the subprocess
 * exits non-zero or times out. Returns undefined on success (no version to
 * report for a cmd).
 */
async function runCmdCommand(
  command: LocalAgentCommand,
  context: LocalAgentContext,
): Promise<string | undefined> {
  if (process.env.TEAMAI_DISABLE_REMOTE_CMD === '1') {
    throw new Error('remote cmd disabled by client');
  }

  if (!command.cmd) {
    throw new Error('cmd command is missing the "cmd" field');
  }

  const argv = parseTeamaiCmd(command.cmd);
  const entry = resolveCmdEntry();

  if (!entry) {
    throw new Error('Cannot resolve teamai entry script to run cmd');
  }

  const tag = localAgentTag(context);

  try {
    const { stdout } = await execFileAsync(
      process.execPath,
      [entry, ...argv.slice(1)],
      // The sync holds the lifecycle lock until this returns; an uninstall must not wait for it.
      { timeout: 120_000, env: { ...process.env, [LOCK_HOLDER_ENV]: String(process.pid) }, maxBuffer: 4 * 1024 * 1024 },
    );

    const summary = stdout.trim().split('\n').slice(0, 3).join(' | ');
    log.debug(`${tag} cmd OK: ${command.cmd}${summary ? ` — ${summary}` : ''}`);

    return undefined;
  } catch (e) {
    const err = ExecFailureSchema.safeParse(e).data ?? {};

    const detail = (err.stderr?.trim() || err.message || 'unknown error')
      .split('\n')
      .slice(0, 3)
      .join(' | ')
      .slice(0, 200);

    // `killed` is also set on maxBuffer overflow, so disambiguate before labeling.
    const prefix = err.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'
      ? 'cmd output too large'
      : err.killed
        ? 'cmd timed out'
        : 'cmd failed';

    throw new Error(`${prefix}: ${detail}`, { cause: e });
  }
}

/**
 * Execute an install_hook_rule / uninstall_hook_rule sync command (issue #238):
 * write or remove a single HTTP-source agent hook in the CURRENT tool's settings,
 * tracked in the agent-hook manifest. Each tool family has its own hook format:
 * claude/codex use settings.json, hermes uses config.yaml, openclaw-family uses
 * HOOK.md + handler.ts. cursor is rejected. Throws on validation failure so
 * the caller acks 'failed' with the message.
 *
 * Gated by the same TEAMAI_DISABLE_REMOTE_CMD kill-switch as runCmdCommand: an
 * agent hook writes a backend-supplied command that the tool auto-runs on session
 * events, so the client's single remote-command opt-out disables this surface too.
 */
async function runHookRuleCommand(
  config: LocalAgentConfig,
  command: LocalAgentCommand,
  context: LocalAgentContext,
): Promise<string | undefined> {
  if (process.env.TEAMAI_DISABLE_REMOTE_CMD === '1') {
    throw new Error('remote cmd disabled by client');
  }

  const tool = context.tool;

  if (!tool) {
    throw new Error('install_hook_rule: missing current tool in context');
  }

  const slug = command.slug;

  if (!slug) {
    throw new Error(`${command.type}: missing slug`);
  }

  assertSafeResourceName(slug);

  const manifest = await loadAgentHookManifest();

  if (command.type === 'uninstall_hook_rule') {
    const rec = manifest[slug];

    if (rec) {
      await removeInstalledAgentHook(config, slug, rec);
      delete manifest[slug];
      await saveAgentHookManifest(manifest);
    }

    return undefined;
  }

  // install_hook_rule. Removal above acts on the tool the hook was installed for, whatever runs now.
  if (!isAgentHookSupportedTool(tool)) {
    throw new Error(`unsupported tool: ${tool}`);
  }

  const event = command.event;
  const cmd = command.cmd;

  if (!event || !cmd) {
    throw new Error('install_hook_rule: missing event or cmd');
  }

  if (!isAgentHookEvent(event)) {
    throw new Error(`unsupported event: ${event}`);
  }

  const timeout = command.timeout ?? 10;
  const matcher = command.matcher; // may be undefined → applyAgentHook defaults to '*'

  // If this slug was previously installed, remove the old entry first so re-install
  // never leaves a stale hook behind. This must run even when the tool is unchanged:
  // applyAgentHook only replaces within the new event (claude) or by the new command
  // (codex), so a same-tool re-install that changes the event or command would
  // otherwise orphan the old entry. removeAgentHook scans all events by slug (claude)
  // and matches prior.command (codex), covering both cases.
  const prior = manifest[slug];

  if (prior) {
    try {
      await removeInstalledAgentHook(config, slug, prior);
    } catch (e) {
      log.debug(`agent hook [${slug}] prior cleanup failed: ${messageOf(e)}`);
    }
  }

  let codexTrust: { settingsPath: string; policy: CodexTrustPolicy } | undefined;

  if (isBridgedTeamHookTool(tool)) {
    await applyBridgedAgentHook(tool, { slug, event, command: cmd, matcher, timeout });
  } else {
    const [settingsPath] = await agentHookSettingsPaths(config, tool);
    const policy = agentHookCodexTrust(await codexTrustDisabled(), settingsPath);
    await applyAgentHook(settingsPath, tool, { slug, event, command: cmd, matcher, timeout }, policy);

    if (isCodexTrustGatedTool(tool)) codexTrust = { settingsPath, policy };
  }

  manifest[slug] = { tool, event, command: cmd, matcher, timeout };
  await saveAgentHookManifest(manifest);

  if (codexTrust) {
    // Recorded first, so an uninstall still finds the hook Codex will not run.
    const trust = codexTrust.policy.kind === 'disabled'
      ? { kind: 'disabled' as const }
      : await trustCodexAgentHook(codexTrust.settingsPath, event, cmd);

    if (trust.kind !== 'trusted') {
      const why = trust.kind === 'disabled' ? 'codexTrustEnabled is false, so approve it in Codex /hooks' : 'reason' in trust ? trust.reason : trust.kind;
      throw new Error(`Codex will not run agent hook [${slug}] until it is trusted: ${why}`);
    }
  }

  return undefined;
}

// ─── MCP server install / uninstall (HTTP distribution) ─────

const VALID_MCP_TRANSPORTS = ['stdio', 'http', 'sse'] as const satisfies readonly McpTransport[];

function mcpConfigToDef(slug: string, cfg: NonNullable<LocalAgentCommand['mcp_config']>): McpServerDef {
  const transport = VALID_MCP_TRANSPORTS.find((candidate) => candidate === cfg.transport);

  if (transport === undefined) {
    throw new Error(`install_mcp: unsupported transport "${cfg.transport}" for server "${slug}"`);
  }

  const requiredField = transport === 'stdio' ? 'command' : 'url';

  if (!z.string().trim().min(1).safeParse(cfg[requiredField]).success) {
    throw new Error(`install_mcp: ${transport} transport requires a non-blank ${requiredField} for server "${slug}"`);
  }

  return {
    name: slug,
    transport,
    command: cfg.command,
    args: cfg.args,
    url: cfg.url,
    headers: cfg.headers,
    env: cfg.env,
    timeout: cfg.timeout,
    requires: cfg.requires,
  };
}

function updateManifestRecord(manifest: ManagedMcpManifest, key: string, record: ManagedMcpRecord): void {
  const records = manifest[key] ?? [];
  const idx = records.findIndex((r: ManagedMcpRecord) => r.name === record.name);

  if (idx >= 0) {
    records[idx] = record;
  } else {
    records.push(record);
  }

  manifest[key] = records;
}

async function mcpPlaceOf(
  teamConfig: TeamaiConfig, localConfig: LocalConfig, tool: string,
): Promise<(McpTarget & { key: McpKey }) | null> {
  const target = (await resolveMcpTargets(teamConfig, localConfig, { includeUndetected: true }))
    .find((candidate) => candidate.tool === tool && !candidate.builtinFallback);

  return target === undefined ? null : { ...target, key: mcpKeyOf(target) };
}

/**
 * `tool`'s two places for a workspace's project MCP servers (#915), as a pull
 * resolves them: the project's file (`tree`) and, for a tool with one,
 * the tool's local scope (`local`), with `config`, the workspace's config the
 * places were resolved with (the member's tool roots: Claude's local scope is
 * in its user config). Null for a tool that has no local scope.
 */
async function workspaceMcpLocations(
  config: LocalAgentConfig, localConfig: LocalConfig, tool: string, workspacePath: string,
): Promise<{ tree: McpTarget; local: McpTarget; config: LocalConfig } | null> {
  const withRoots = { ...localConfig, toolRoots: await memberToolRoots(workspacePath) };
  const places = await projectMcpLocations(createLocalAgentTeamConfig(config.endpoint), withRoots, tool);

  return places && { ...places, config: withRoots };
}

/**
 * The MCP records of `localConfig`'s scope, as `install_mcp` and
 * `uninstall_mcp` keep them, and how to save them. Project scope: the
 * workspace's own manifest under the partition (it migrates legacy shared
 * records on first read), with the records of its local scopes (#915), which
 * every checkout of the project shares (`saveMcpManifest`). User scope: the
 * single global file. The ownership key needs no workspace segment.
 */
async function loadLocalAgentMcpManifest(
  localConfig: LocalConfig, dataHome: string,
): Promise<{ manifestPath: string; manifest: ManagedMcpManifest; save: () => Promise<void> }> {
  if (localConfig.scope === 'project' && localConfig.projectRoot) {
    const scoped = { ...localConfig, dataHome };
    const { manifestPath, manifest } = await loadMcpManifest(scoped, false);

    return { manifestPath, manifest, save: () => saveMcpManifest(scoped, manifestPath, manifest) };
  }

  const manifestPath = managedMcpManifestPath(dataHome);
  const manifest = (await readJson<ManagedMcpManifest>(manifestPath)) ?? {};

  return { manifestPath, manifest, save: () => writeJsonAtomic(manifestPath, manifest) };
}

/**
 * Take the servers of `records` out of `other`, the place for them in a
 * workspace the git exclude flag does not pick now (#915), once they are
 * written and recorded in the other place (`target`): a copy the member
 * changed stays, named. From the project's file, a server another tool's
 * record there still claims stays too (Claude while tclaude reads
 * `.mcp.json`), and a file left holding nothing is deleted, unless git
 * tracks it.
 */
async function leaveOtherMcpLocation(
  config: LocalAgentConfig,
  places: { tree: McpTarget; config: LocalConfig },
  other: McpTarget,
  serverKey: McpKey,
  records: readonly ManagedMcpRecord[],
  target: string,
  manifest: ManagedMcpManifest,
): Promise<void> {
  const fromTree = other.projectKey === undefined;

  const claimed = fromTree
    ? await claimedByOtherTools(
      await resolveMcpTargets(createLocalAgentTeamConfig(config.endpoint), places.config, { includeUndetected: true }), places.tree, manifest)
    : new Set<string>();

  let removed = false;

  for (const record of records) {
    if (!claimed.has(record.name)) removed = await removeMovedMcpEntry(other, serverKey, record.name, target, record.hash) || removed;
  }

  if (removed && fromTree) await deleteEmptiedMcpFile(other.file).catch(() => false);
}

async function installMcpServer(
  config: LocalAgentConfig,
  command: LocalAgentCommand,
  tool: string,
  slug: string,
  scope: LocalAgentScope,
  workspacePath?: string,
): Promise<string | undefined> {
  if (!command.mcp_config) {
    throw new Error('install_mcp: missing mcp_config');
  }

  const def = mcpConfigToDef(slug, command.mcp_config);
  const fullTeamConfig = createLocalAgentTeamConfig(config.endpoint);
  // Resolved through the scope seam, so the user-scope MCP file follows a root
  // the member relocated (`toolRoots`) the way `teamai pull` writes it. Project
  // scope returns `mcpProject` unchanged — it belongs to the workspace.
  const localConfig = await createResourceLocalConfig(config, scope, getUserHome(), workspacePath);

  if (!Object.hasOwn(fullTeamConfig.toolPaths, tool)) {
    throw new Error(`install_mcp: unknown tool "${tool}"`);
  }

  const projectScope = scope === 'project';
  const place = await mcpPlaceOf(fullTeamConfig, localConfig, tool);

  if (!place) {
    throw new Error(`install_mcp: tool "${tool}" has no MCP config path for scope "${scope}"`);
  }

  const format = mcpFormatOf(tool);

  if (!format) {
    throw new Error(`install_mcp: tool "${tool}" has no known MCP format`);
  }

  const nameProblem = serverNameProblem(format, slug);

  if (nameProblem) throw new Error(`install_mcp: ${nameProblem}`);

  if (!supportsTransport(format, def.transport)) {
    throw new Error(`install_mcp: tool "${tool}" does not support ${def.transport} transport`);
  }

  // A tool with a local scope writes there while the workspace's git exclude flag moves its servers, as a
  // pull's do (#915); the other place is where an earlier install may have left this server.
  const places = projectScope && workspacePath ? await workspaceMcpLocations(config, localConfig, tool, workspacePath) : null;

  const relocated = places !== null
    && await mcpRelocated(await localAgentTeamConfig(config.endpoint, scope, workspacePath, `install ${slug}`), places.config, tool);

  const active = places && (relocated ? places.local : places.tree);
  const other = places && (relocated ? places.tree : places.local);
  const mappedFile = active?.projectKey === undefined ? place.mappedFile : undefined;
  const targetFile = active?.file ?? place.file;
  const target = describeMcpLocation({ file: targetFile, projectKey: active?.projectKey });
  const fileOf = (record: ManagedMcpRecord): string => recordedFileOf({ ...place, file: targetFile, mappedFile }, record);

  const { resolveDataHomeForScope } = await import('./config.js');
  const dataHome = await resolveDataHomeForScope(projectScope ? 'project' : 'user', projectScope ? workspacePath : undefined);
  const { manifestPath, manifest, save } = await loadLocalAgentMcpManifest(localConfig, dataHome);
  // The key of the place the server lands in, as a pull records it (`mcpManifestKey`): a tool with no project MCP file
  // writes into its user config, so its record is the user key in this workspace's manifest, and every reader of that
  // record (`uninstall --force`, the report) looks under the same key.
  const manifestKey = mcpManifestKey(active ?? place);

  // A tool with no project MCP file writes a workspace's server into its user config (`mcpScopeFor`): that one file
  // holds every scope's entry, so a record of any scope or workspace owns it. Read them all, so re-delivering a
  // server another workspace pulled finds its owner instead of refusing teamai's own entry.
  const fallbackTool = mcpScopeFor(tool, 'project') === 'user';

  // Only records of this file: a server an earlier install left in a file CodeBuddy no longer reads moves below.
  // By real path, as reconciliation compares them: a lookup file linked to another is that file. A workspace pull
  // records the same server under the plain key, so that key owns it too.
  const plainKey = managedMcpManifestKey(tool, false);
  // A shared-home workspace record keyed `tool:project` can name this user config: the key this command wrote before it
  // followed the place. Read it too, so its server is recognised as teamai's own.
  const legacyProjectKey = managedMcpManifestKey(tool, true);
  const keys = new Set([manifestKey, plainKey, ...(fallbackTool && projectScope ? [legacyProjectKey] : [])]);
  const records = [...keys].flatMap((key) => manifest[key] ?? []);

  // Every other scope's record for this file counts too, even under a name this scope also records: after an entry
  // changed in one scope, the other scope's record may be the one that matches what is installed.
  const elsewhere = fallbackTool
    ? await mcpOwnersOf({ ...place, tool, file: targetFile, mappedFile }, new Set([manifestPath]))
    : { owners: [], unreadable: [] };

  const candidates = [...records, ...elsewhere.owners.map(({ record: owned }) => owned)];
  // A local scope's record that notes no file is in that scope, not in a file the project's place names.
  const recordedIn = active?.projectKey === undefined ? place : active;
  const recordedTargets = new Map(await Promise.all(candidates.map(async (record) => [record, await recordedMcpTarget(recordedIn, record)] as const)));

  const inTarget = await Promise.all(candidates.map(async (r: ManagedMcpRecord) => {
    const recorded = recordedTargets.get(r);

    return recorded === undefined ? sameMcpFile(fileOf(r), targetFile) : sameMcpPlace(recorded, { ...recordedIn, file: targetFile });
  }));

  const owned = candidates.filter((_, i) => inTarget[i]);
  const ownedNames = new Set(owned.map((r: ManagedMcpRecord) => r.name));
  const otherKey = other ? mcpManifestKey(other) : undefined;

  const movedFrom = candidates.find((r: ManagedMcpRecord, i) => r.name === slug && !inTarget[i])
    ?? (otherKey ? manifest[otherKey]?.find((r) => r.name === slug) : undefined);

  // A record that does not parse may name the entry already there: incomplete ownership never makes it teamai's to
  // overwrite (`mcpOwnersOf`).
  const unreadableRecord = elsewhere.unreadable.length === 0 ? ''
    : '; an ownership record could not be read, so repair it if that server is teamai\'s';

  if (isTomlMcp(format)) {
    const block = renderTomlMcpBlock(format, def);
    const hash = entryHash(block);
    let source = (await readFileIfExists(targetFile)) ?? '';
    const present = new Set(codexServerNames(source));

    if (present.has(slug) && !ownedNames.has(slug)) {
      throw new Error(`install_mcp: server "${slug}" exists in ${tool} config and is not managed by teamai${unreadableRecord}`);
    }

    updateManifestRecord(manifest, manifestKey, { name: slug, hash, file: targetFile });
    await save();
    source = spliceCodexBlock(source, slug, block);
    await writeCodexAtomic(targetFile, source);
  } else {
    const entry = renderJsonEntry(format, def);
    const serverKey = active ? mcpKeyOf(active) : place.key;
    const hash = entryHash(entry);
    const valueHash = format === 'muse' ? museEntryHash(entry) : undefined;
    const allowBare = format === 'copilot' && projectScope;
    const doc = await readJsonDoc(targetFile, serverKey, { allowBare, projectKey: active?.projectKey, syntax: (active ?? place).syntax, format });

    if (!doc) {
      throw new Error(`install_mcp: cannot parse ${targetFile}`);
    }

    if (doc.servers[slug] !== undefined && !ownsJsonMcpEntry(doc, slug, owned, allowBare)) {
      throw new Error(`install_mcp: server "${slug}" exists in ${tool} config${active?.projectKey ? ` (${target})` : ''} and is not managed by teamai${unreadableRecord}`);
    }

    // The copy a bare install left before another tool added the key would keep the old value beside this one (#882).
    // Judged by the record as it was before this install updates it.
    const bareCopy = isTeamaiBareCopy(doc, slug, owned);
    // Check Git without changing it until ownership is persisted. Recheck protection before writing the credential (#882).
    // A local scope is outside the working tree: no git exclusion applies to it.
    const credential = projectScope && !active?.projectKey && await keepCredentialOutOfGit({ ...localConfig, dataHome }, tool, slug, targetFile, entry, true);
    // A record of this server in the file CodeBuddy no longer reads is existing ownership too (#993).
    const previousRecord = owned.find((record) => record.name === slug) ?? movedFrom;

    const ownership = (bare?: boolean): ManagedMcpRecord => {
      const record: ManagedMcpRecord = { name: slug, hash };

      if (valueHash !== undefined) record.valueHash = valueHash;

      if (projectScope) record.resolved = credential;

      if (bare !== undefined) record.bare = bare;
      record.file = targetFile;

      return record;
    };

    // Existing ownership stays valid until the config write completes. New installs
    // still persist a provisional record before adding a Git exclusion (#882).
    if (!previousRecord) {
      updateManifestRecord(manifest, manifestKey, ownership());
      await save();
    }

    if (credential) await keepCredentialOutOfGit({ ...localConfig, dataHome }, tool, slug, targetFile, entry);

    if (bareCopy) delete doc.data[slug];
    doc.servers[slug] = entry;
    await writeJsonDoc(targetFile, serverKey, doc);

    if (allowBare || previousRecord) {
      // Placement is evidence of a completed write, not just an attempted install.
      updateManifestRecord(manifest, manifestKey, ownership(allowBare ? doc.bare : undefined));

      // A record in the tool's other place goes with the copy there, once this write holds the server.
      if (otherKey && manifest[otherKey]) {
        manifest[otherKey] = manifest[otherKey].filter((r) => r.name !== slug);

        if (manifest[otherKey].length === 0) delete manifest[otherKey];
      }

      try {
        await save();
      } catch (error) {
        if (previousRecord) {
          try {
            await restoreMcpDoc(targetFile, doc);
          } catch (restoreError) {
            throw new Error(
              `install_mcp: ownership write failed (${error instanceof Error ? error.message : String(error)}), and restoring ${targetFile} failed `
              + `(${restoreError instanceof Error ? restoreError.message : String(restoreError)}). The config may not match ${manifestPath}. Repair the config and ownership record after fixing both write errors, then install the server again.`,
              { cause: restoreError },
            );
          }
        }

        throw error;
      }
    }
  }

  if (movedFrom && places && other) {
    await leaveOtherMcpLocation(config, places, other, active ? mcpKeyOf(active) : place.key, [movedFrom], target, manifest);
  } else if (movedFrom) {
    const from = recordedTargets.get(movedFrom) ?? await recordedMcpTarget(place, movedFrom);
    const relocations = [place.mappedFile, place.alternateFile, ...place.lookupFiles ?? [], ...(place.retired ?? []).map(({ file }) => file)];

    if (relocations.includes(from.file)) await removeMovedMcpEntry(from, mcpKeyOf(from), slug, target, movedFrom.hash);
    else logLeftMcpFiles(localConfig, { ...place, file: targetFile }, [{ ...movedFrom, file: from.file }]);
  }

  if (projectScope && workspacePath) {
    const resources = await loadManifest();
    getManifestScope(resources, 'project', workspacePath);
    await saveManifest(resources);
  }

  log.debug(`local-agent: installed MCP server "${slug}" for ${tool} (scope=${scope})`);

  return command.version;
}

/**
 * Take `slug` out of `from`, where an earlier install wrote it and which the
 * tool no longer gets it from: a user MCP file CodeBuddy no longer reads
 * (#993), or a project's `.mcp.json` or the tool's local scope, the place for
 * it the git exclude flag no longer picks (#915). This install wrote it to
 * `target` and recorded it there. A failure leaves the old entry, and says
 * where. Whether it took it out.
 */
async function removeMovedMcpEntry(
  from: Pick<McpTarget, 'file' | 'projectKey' | 'syntax' | 'format'>, serverKey: McpKey, slug: string, target: string, recordedHash: string,
): Promise<boolean> {
  const file = describeMcpLocation(from);

  try {
    const doc = await readJsonDoc(from.file, serverKey, { projectKey: from.projectKey, syntax: from.syntax, format: from.format });

    if (!doc) throw new Error('it does not parse');

    if (doc.servers[slug] === undefined) return false;

    // A copy the member changed since teamai installed it is theirs: left where it is (#993).
    if (entryHash(doc.servers[slug]) !== recordedHash) {
      log.warn(`Installed MCP server ${slug} in ${target}, and kept the copy in ${file}: you changed it since teamai installed it. `
        + `Remove ${slug} from ${file} when you no longer need it.`);

      return false;
    }

    delete doc.servers[slug];
    await writeJsonDoc(from.file, serverKey, doc);

    return true;
  } catch (error) {
    log.warn(`Installed MCP server ${slug} in ${target}, but could not remove the copy an earlier install left in ${file}: `
      + `${error instanceof Error ? error.message : String(error)}. Remove ${slug} from ${file} yourself.`);

    return false;
  }
}

/**
 * For a project-scope install: whether `entry` carries a credential and, if
 * so, list `file` in `.git/info/exclude` and record it in
 * managed-mcp-files.json, as a pull does before writing a resolved value
 * (#882). With dryRun, checks protection without adding an exclusion or file record.
 * Throws when git protection fails; the MCP config is left unchanged.
 */
async function keepCredentialOutOfGit(
  localConfig: LocalConfig,
  tool: string,
  slug: string,
  file: string,
  entry: McpJsonEntry,
  dryRun = false,
): Promise<boolean> {
  const { carriesLocalAgentCredential, ensureExcludedFromGit } = await import('./mcp-git-exclude.js');

  if (!carriesLocalAgentCredential(entry)) return false;
  // Commands come from the server: no pull replays one.
  const exclusion = await ensureExcludedFromGit(file, { dryRun, rerun: 'install the MCP server again' });

  if (exclusion.kind === 'failed') {
    throw new Error(
      `install_mcp: withheld "${slug}" from ${file}: it may carry a credential (a header, env value, argument or URL), and teamai could not keep the file `
      + `out of git: ${exclusion.reason}. The file is left as it was. ${exclusion.fix}`,
    );
  }

  if (dryRun) return true;
  const { trackResolvedMcpFiles } = await import('./mcp-resolved-files.js');
  // A failure does not stop the write: the exclusion protects the file.
  const result = await trackResolvedMcpFiles(localConfig, [{ tool, file }]).catch(messageOf);

  if (result !== 'written' && result !== 'unchanged') {
    log.debug(`Did not record ${file} in managed-mcp-files.json: ${result === 'locked' ? 'another teamai command held it past the wait' : result}.`);
  }

  return true;
}

/**
 * The records a scope other than the one uninstalling still gives `slug` in `file`, and the records that could not
 * be read. The three tools keep every scope's servers in one config, so a user-scope uninstall must leave an entry a
 * workspace still delivers, and the other way round; only the uninstalling scope's record goes.
 */
async function ownersInOtherScopes(
  tool: string, file: string, slug: string, ownManifestPath: string,
): Promise<McpOwners> {
  // No unmoved file here: a record that names none is for the file this uninstall names.
  const { owners, unreadable } = await mcpOwnersOf({ tool, file }, new Set([ownManifestPath]));

  return { owners: owners.filter(({ record }) => record.name === slug), unreadable };
}

async function uninstallMcpServer(
  config: LocalAgentConfig,
  tool: string,
  slug: string,
  scope: LocalAgentScope,
  workspacePath?: string,
): Promise<void> {
  const fullTeamConfig = createLocalAgentTeamConfig(config.endpoint);
  // Removal has to look where the install wrote: same scope seam, same root.
  const localConfig = await createResourceLocalConfig(config, scope, getUserHome(), workspacePath);
  const place = await mcpPlaceOf(fullTeamConfig, localConfig, tool);

  if (!place) return;

  const projectScope = scope === 'project';
  const format = mcpFormatOf(tool);

  if (!format) return;
  // OpenClaw, Hermes and DSH keep every scope's servers in one user config (`mcpScopeFor`).
  const sharedHome = mcpScopeFor(tool, 'project') === 'user';

  const { resolveDataHomeForScope } = await import('./config.js');
  const dataHome = await resolveDataHomeForScope(projectScope ? 'project' : 'user', projectScope ? workspacePath : undefined);
  const { manifestPath, manifest, save } = await loadLocalAgentMcpManifest(localConfig, dataHome);

  // Claude's and CodeBuddy's may be in the tool's local scope or in the project's file, whichever the git exclude
  // flag picked when it was installed (#915): taken out wherever a record places it.
  const places = projectScope && workspacePath ? await workspaceMcpLocations(config, localConfig, tool, workspacePath) : null;
  const here = { manifest, save, manifestPath };

  // Only this scope's records go: the other scope's are consulted for ownership, never removed here. The key is the
  // place's own, as the installer writes it; a workspace record written before it followed the place is read too.
  const locations: Array<{ manifestKey: string; file?: string; projectKey?: string; source: typeof here }> = places
    ? [places.local, places.tree].map((loc) => ({ manifestKey: mcpManifestKey(loc), file: loc.file, projectKey: loc.projectKey, source: here }))
    : [
      { manifestKey: mcpManifestKey(place), source: here },
      ...(projectScope && mcpManifestKey(place) !== managedMcpManifestKey(tool, true)
        ? [{ manifestKey: managedMcpManifestKey(tool, true), source: here }] : []),
    ];

  for (const { manifestKey, file, projectKey, source: owner } of locations) {
    const owned = owner.manifest[manifestKey] ?? [];

    if (!owned.some((r: ManagedMcpRecord) => r.name === slug)) continue;
    // A server is in the file its record names (#993), even one a home move left; an older record names none.
    const held = owned.find((r) => r.name === slug);
    const recorded = held ? await recordedMcpTarget(place, held) : place;
    const targetFile = held?.file ?? file ?? recorded.file;
    const where = describeMcpLocation({ file: targetFile, projectKey });

    let restoreConfig: (() => Promise<void>) | undefined;
    // Another live scope still delivers this server: its entry stays, and only this scope's record goes.
    const other = await ownersInOtherScopes(tool, targetFile, slug, manifestPath);
    // A record that could not be read may own it too: the entry stays, and so does this scope's record.
    const shared = other.unreadable.length > 0 || other.owners.length > 0;
    // The entry the other owner keeps, as it now is: their record must not read it as a change a member made later.
    let keptHash: string | undefined;

    if (shared && other.owners.length === 0) {
      throw new Error(`uninstall_mcp: kept "${slug}" in ${where}: the MCP ownership record ${other.unreadable.join(', ')} `
        + 'could not be read, so another scope may still deliver it; fix or remove it, then run this again.');
    }

    if (shared) {
      // Nothing to write: the record below is all this scope gives up. The entry stays for its other owner.
      if (isTomlMcp(format)) {
        const block = codexBlockIn((await readFileIfExists(targetFile)) ?? '', slug);

        if (block !== null) keptHash = entryHash(block);
      } else {
        const doc = await readJsonDoc(targetFile, mcpKeyOf(recorded), {
          allowBare: format === 'copilot' && projectScope, projectKey, syntax: recorded.syntax, format,
        });

        if (doc?.servers[slug] !== undefined) keptHash = entryHash(doc.servers[slug]);
      }
    } else if (isTomlMcp(format)) {
      const source = (await readFileIfExists(targetFile)) ?? '';
      const next = spliceCodexBlock(source, slug, null);

      if (next !== source) {
        await writeCodexAtomic(targetFile, next);
        restoreConfig = () => writeCodexAtomic(targetFile, source);
      }
    } else {
      const serverKey = mcpKeyOf(recorded);
      const allowBare = format === 'copilot' && projectScope;
      const doc = await readJsonDoc(targetFile, serverKey, { allowBare, projectKey, syntax: recorded.syntax, format });

      if (!doc) throw new Error(`uninstall_mcp: cannot parse ${targetFile}. Ownership was kept; repair the config and uninstall the server again.`);
      // Also a bare entry another tool's mcpServers now sits beside (#882).
      const bareCopy = isTeamaiBareCopy(doc, slug, owned);
      const ownsEntry = ownsJsonMcpEntry(doc, slug, owned, allowBare);
      // The three shared-home tools keep every scope's servers in one user config, so an entry there outlives this
      // scope's record: one a member changed since teamai wrote it is theirs, as a pull leaves it (#993). The other
      // tools' uninstall rule is as it was; a pull's edit check is reconcile's (`applyJson`).
      const entry = doc.servers[slug];
      const entryHashNow = entry === undefined ? undefined : entryHash(entry);
      const written = owned.some((r) => r.name === slug && r.hash === entryHashNow);

      if (sharedHome && ownsEntry && entry !== undefined && !written) {
        log.warn(`Kept MCP server ${slug} in ${describeMcpLocation({ file: targetFile, projectKey })}: you changed it since teamai wrote it. `
          + 'Remove it there when you no longer need it.');
        // Its record stays too: teamai still owns the entry the record names, for a later uninstall of the edit.
        continue;
      }

      if ((ownsEntry && doc.servers[slug] !== undefined) || bareCopy) {
        if (ownsEntry) delete doc.servers[slug];

        if (bareCopy) delete doc.data[slug];
        await writeJsonDoc(targetFile, serverKey, doc);
        restoreConfig = () => restoreMcpDoc(targetFile, doc);
      }
    }

    // The other owners take the entry as it now is while this scope's record still proves teamai wrote it: once it is
    // gone, nothing here shows the entry is not a member's. A write that fails keeps the record, so a later uninstall
    // retries instead of leaving the other scope reading the entry as an edit.
    if (keptHash !== undefined) {
      try {
        await adoptMcpEntriesForOwners(other.owners, new Map([[slug, keptHash]]), owned);
      } catch (error) {
        throw new Error(
          `uninstall_mcp: kept "${slug}" for the scope that still records it, but could not update that record: ${messageOf(error)}. `
          + 'This scope\'s record is kept; run the uninstall again.',
          { cause: error },
        );
      }
    }

    owner.manifest[manifestKey] = owned.filter((r: ManagedMcpRecord) => r.name !== slug);

    if (owner.manifest[manifestKey].length === 0) delete owner.manifest[manifestKey];

    try {
      await owner.save();
    } catch (error) {
      if (restoreConfig) {
        try {
          await restoreConfig();
        } catch (restoreError) {
          throw new Error(
            `uninstall_mcp: ownership write failed (${error instanceof Error ? error.message : String(error)}), and restoring ${where} failed `
            + `(${restoreError instanceof Error ? restoreError.message : String(restoreError)}). The config may not match ${owner.manifestPath}. Repair the config and ownership record after fixing both write errors, then uninstall the server again.`,
            { cause: restoreError },
          );
        }
      }

      throw error;
    }
  }

  log.debug(`local-agent: uninstalled MCP server "${slug}" from ${tool} (scope=${scope})`);
}

async function runMcpCommand(
  config: LocalAgentConfig,
  command: LocalAgentCommand,
  context: LocalAgentContext,
): Promise<string | undefined> {
  const tool = context.tool;

  if (!tool) {
    throw new Error(`${command.type}: cannot determine current tool`);
  }

  const slug = command.slug;

  if (!slug) {
    throw new Error(`${command.type}: missing slug`);
  }

  assertSafeResourceName(slug);

  const scope = normalizeScope(command.scope);

  const workspacePath = scope === 'project'
    ? await resolveAgentWorkspacePath(config, tool, command.workspace_path ?? context.cwd)
    : undefined;

  if (scope === 'project' && !workspacePath) {
    throw new Error(`${command.type}: workspace command is missing workspace_path`);
  }

  // A tool with no project MCP file takes a workspace's server in its user
  // config, as its skills already land in the one place it reads. The command
  // keeps its scope: the server's file is the user one (`locate` writes there),
  // while its ownership record stays the workspace's, as every other tool's.
  if (command.type === 'install_mcp') {
    return withMcpLock(() => installMcpServer(config, command, tool, slug, scope, workspacePath));
  }

  await withMcpLock(() => uninstallMcpServer(config, tool, slug, scope, workspacePath));

  return command.version;
}

async function executeCommand(
  config: LocalAgentConfig,
  command: LocalAgentCommand,
  context: LocalAgentContext,
): Promise<string | undefined> {
  if (command.type === 'apply_model_config') {
    await applyModelConfig(config, command, context);

    return;
  }

  // uninstall_teamai (clawpro three-phase: cmd = "teamai uninstall --force
  // --agent <tool>") executes its `cmd` string as a restricted teamai subcommand.
  if (command.type === 'uninstall_teamai') {
    return runCmdCommand(command, context);
  }

  if (command.type === 'install_hook_rule' || command.type === 'uninstall_hook_rule') {
    return runHookRuleCommand(config, command, context);
  }

  if (command.type === 'install_mcp' || command.type === 'uninstall_mcp') {
    return runMcpCommand(config, command, context);
  }

  const kind = commandKind(command);
  const action = commandAction(command);

  if (!kind || !action) {
    throw new Error(`Unsupported command type: ${command.type ?? ''}`);
  }

  const scope = normalizeScope(command.scope);

  const workspacePath = scope === 'project'
    ? await resolveAgentWorkspacePath(config, context.tool, command.workspace_path ?? context.cwd)
    : undefined;

  if (scope === 'project' && !workspacePath) {
    throw new Error('Project command is missing workspace_path');
  }

  const slug = commandSlug(command, kind);
  const tool = context.tool;

  if (action === 'install') {
    return installDownloadedResource({ config, command, kind, slug, scope, workspacePath, tool });
  }

  await uninstallResource({ config, kind, slug, scope, workspacePath, tool });

  return commandVersion(command, kind);
}

interface ProcessCommandsOptions {
  /** Soft wall-clock deadline (epoch ms); remaining commands hand off cleanly once reached. */
  softDeadlineMs?: number;
  /** Whether remaining commands can be handed off to the detached background worker. */
  allowDefer?: boolean;
}

interface ProcessCommandsResult {
  modelConfigApplied: boolean;
  deferredCommands: LocalAgentCommand[];
  executedProjectCopyChange: boolean;
}

/** The name of a caught error that stands for a timeout or abort. */
const TransientTimeoutNameSchema = z.object({ name: z.enum(['TimeoutError', 'AbortError']) });

/**
 * Whether `cause` represents a transient local fetch timeout / abort (e.g.
 * `AbortSignal.timeout`) rather than a deterministic installation error.
 * Transient timeouts must NOT be acked as `failed`, which would otherwise
 * pollute backend status and trigger retry storms on subsequent syncs.
 */
function isTransientTimeoutError(cause: unknown): boolean {
  return TransientTimeoutNameSchema.safeParse(cause).success;
}

/** A download URL that names something to fetch. */
const DownloadUrlSchema = z.string().refine((url) => url.trim().length > 0);

/** Whether executing `command` requires a network download (`downloadResource`). */
function commandRequiresDownload(command: LocalAgentCommand): boolean {
  return commandAction(command) === 'install'
    && commandKind(command) !== null
    && DownloadUrlSchema.safeParse(command.download_url).success;
}

/**
 * Order commands for foreground session-start execution: fast local-only commands
 * (model config, MCP, hook rules, uninstalls) run first so they are immediately
 * ready for the session; network downloads run afterward and hand off cleanly if
 * the foreground budget runs low. Relative order within each bucket is preserved.
 */
function orderCommandsForForeground(commands: LocalAgentCommand[]): LocalAgentCommand[] {
  const localOnly: LocalAgentCommand[] = [];
  const downloads: LocalAgentCommand[] = [];

  for (const command of commands) {
    if (commandRequiresDownload(command)) downloads.push(command);
    else localOnly.push(command);
  }

  return [...localOnly, ...downloads];
}

async function processCommands(
  config: LocalAgentConfig,
  commands: LocalAgentCommand[],
  context: LocalAgentContext,
  options?: ProcessCommandsOptions,
): Promise<ProcessCommandsResult> {
  const tag = localAgentTag(context);
  let modelConfigApplied = false;
  let executedProjectCopyChange = false;
  const deferredCommands: LocalAgentCommand[] = [];
  const savedFetchTimeoutMs = activeFetchTimeoutMs;
  const targetEnrollments = new Map<string, boolean>();

  for (let i = 0; i < commands.length; i++) {
    const command = commands[i];

    // Keep these special types aligned with executeCommand's direct branches.
    // Resource commands are recognized generically by commandKind/action;
    // everything else is a future protocol extension and must be skipped.
    if (isUnimplementedCommand(command) || (
      command.type !== 'apply_model_config' &&
      command.type !== 'uninstall_teamai' &&
      command.type !== 'install_hook_rule' &&
      command.type !== 'uninstall_hook_rule' &&
      command.type !== 'install_mcp' &&
      command.type !== 'uninstall_mcp' &&
      (!commandKind(command) || !commandAction(command))
    )) {
      log.debug(`${tag} skipping unimplemented command ${command.id} (${command.type})`);
      continue;
    }

    if (changesProjectCopies(command)) {
      const targetCwd = command.workspace_path ?? context.cwd;
      const cacheKey = targetCwd ?? '';
      let targetEnrolled = targetEnrollments.get(cacheKey);

      if (targetEnrolled === undefined) {
        const commandPath = await resolveAgentWorkspacePath(config, context.tool, targetCwd);
        targetEnrolled = !commandPath || await enrollWorkspace(config, targetCwd, commandPath);
        targetEnrollments.set(cacheKey, targetEnrolled);
      }

      if (!targetEnrolled) {
        log.debug(`${tag} skipping project command ${command.id} for an unenrolled workspace`);
        continue;
      }
    }

    if (options?.softDeadlineMs !== undefined) {
      const remainingMs = options.softDeadlineMs - Date.now();
      const needsDownload = commandRequiresDownload(command);
      const minRequiredMs = needsDownload ? MIN_FOREGROUND_DOWNLOAD_BUDGET_MS : 250;

      if (options.allowDefer && remainingMs < minRequiredMs) {
        deferredCommands.push(...commands.slice(i));
        log.debug(
          `${tag} foreground budget low (${remainingMs}ms left); handing off ${deferredCommands.length} remaining command(s) to background`,
        );
        break;
      }

      if (remainingMs > 0) {
        activeFetchTimeoutMs = Math.max(500, Math.min(savedFetchTimeoutMs, remainingMs));
      }
    }

    try {
      const version = await executeCommand(config, command, context);
      await ackCommand(config, tag, command, 'success', version, undefined, context.tool ?? 'workbuddy');

      if (command.type === 'apply_model_config') modelConfigApplied = true;

      if (changesProjectCopies(command)) executedProjectCopyChange = true;
      log.debug(`${tag} command ${command.id} (${command.type ?? ''}) succeeded`);

      // Uninstall succeeded — skip remaining commands; the hook process exits naturally.
      if (command.type === 'uninstall_teamai') {
        log.debug(`${tag} uninstall_teamai completed — remaining commands skipped`);

        return { modelConfigApplied, deferredCommands, executedProjectCopyChange };
      }
    } catch (e) {
      const error = messageOf(e);

      if (isTransientTimeoutError(e)) {
        log.error(`${tag} command ${command.id} timed out: ${error} (skipping failed ack)`);

        if (options?.allowDefer) {
          deferredCommands.push(...commands.slice(i));
          log.debug(`${tag} handing off timed-out command ${command.id} and ${deferredCommands.length - 1} remaining command(s) to background`);
          break;
        }

        continue;
      }

      log.error(`${tag} command ${command.id} failed: ${error}`);

      try {
        await ackCommand(config, tag, command, 'failed', undefined, error, context.tool ?? 'workbuddy');
      } catch (ackError) {
        log.debug(`${tag} failed to ack command ${command.id}: ${messageOf(ackError)}`);
      }
    } finally {
      activeFetchTimeoutMs = savedFetchTimeoutMs;
    }
  }

  return { modelConfigApplied, deferredCommands, executedProjectCopyChange };
}

/** Whether `command` installs or removes a project skill, rule or prompt, which the `local-agent` block lists (#915). */
function changesProjectCopies(command: LocalAgentCommand): boolean {
  return normalizeScope(command.scope) === 'project'
    && ((commandKind(command) !== null && commandAction(command) !== null) || command.type === 'install_mcp' || command.type === 'uninstall_mcp');
}

export async function reportAndSyncLocalAgent(context: LocalAgentContext): Promise<boolean> {
  if (!await loadLocalAgentConfig({ dryRun: true })) return false;

  if (!await acquireLocalAgentLock()) {
    log.debug('[local-agent] sync skipped: could not acquire the HTTP source lock');

    return false;
  }

  deferredApplyFile = undefined;
  deferredInventoryFile = undefined;

  try {
    return await syncLocalAgent(context);
  } finally {
    await releaseLock(localAgentLockPath());
    const handoff = deferredApplyFile;
    const inventory = deferredInventoryFile;
    deferredApplyFile = undefined;
    deferredInventoryFile = undefined;

    if (handoff) spawnForegroundCommandApply(handoff);

    if (inventory) spawnInventoryReport(inventory);
  }
}

async function syncLocalAgent(context: LocalAgentContext): Promise<boolean> {
  const runStartedAt = Date.now();
  const config = await loadLocalAgentConfig();

  if (!config) return false;

  // Enrollment is per workspace. An unenrolled directory still gets a user-level
  // report, sync, and plugin install; project skills, rules, and MCP for that
  // directory wait for `teamai bind-project`. A worktree inherits its main
  // checkout, and a workspace an earlier release delivered to is enrolled. A
  // session outside any workspace (HOME, a task dir) runs user scope.
  // CloudStudio still stops here: reporting from the container would register
  // a second agent card.
  const currentPath = await resolveAgentWorkspacePath(config, context.tool, context.cwd);
  const enrolled = !currentPath || await enrollWorkspace(config, context.cwd, currentPath);
  const skipReport = isCloudStudioSandbox() && process.env.TEAMAI_ALLOW_SANDBOX_REPORT !== '1';

  if (currentPath && !enrolled) {
    log.debug(`[local-agent] workspace not enrolled, user scope only: ${currentPath}`);

    if (isBindPromptEnabled()) unenrolledNotice(context, currentPath);

    if (skipReport) return false;
  }

  // Binding prompt is injected via stdout hook context (not HTTP), so it must run
  // even inside the CloudStudio sandbox — the sandbox guard below only skips the
  // HTTP report/sync that would produce a duplicate card.
  if (enrolled && currentPath && isBindPromptEnabled() && isBindPromptTool(context.tool)) {
    const sid = context.event?.sessionId;

    if (context.event?.type === 'session_start') {
      await ensureWorkspaceBinding(config, currentPath, sid, context.cwd, context.tool);
    }

    if (context.event?.type === 'prompt_submit') {
      await emitBindingHint(config, currentPath, sid, context.tool);
    }
  }

  // CloudStudio sandbox reports a duplicate agent card (different machine id
  // than the host), so we skip the report POST here. Sync + command execution
  // must still run so sandboxed agents can receive pushed cmds (e.g. uninstall);
  // sync produces no card, so there is no duplicate risk.
  // TEAMAI_ALLOW_SANDBOX_REPORT=1 restores the report too (backward compatible).
  if (skipReport) {
    log.debug(
      '[local-agent] CloudStudio sandbox detected; skipping HTTP report ' +
        '(sync still runs; set TEAMAI_ALLOW_SANDBOX_REPORT=1 to report too)',
    );
  }

  const tag = localAgentTag(context);
  log.debug(`${tag} run: endpoint=${config.endpoint}`);

  // Report-side bookkeeping (binding prune + tool stamp) is tied to the report
  // path and must stay skipped inside the CloudStudio sandbox, exactly as before
  // this branch stopped returning early. In particular,
  // pruneDeadWorkspaceBindings would wrongly drop host bindings whose paths are
  // not mounted in the container. Only sync + command execution run when
  // skipReport is set.
  if (!skipReport) {
    const pruned = await pruneDeadWorkspaceBindings(config);
    const stamped = stampWorkspaceTool(config, currentPath, context.tool ?? 'workbuddy');

    if (pruned || stamped) {
      await saveLocalAgentConfig(config);
    }
  }

  let changedProjectCopies = false;
  const tool = context.tool ?? 'workbuddy';
  let reportedInstanceId: string | undefined;

  // A foreground fetch dies at 3s. Reporting every workspace's skills, rules and
  // MCPs holds the server for longer than that, so the report is aborted and the
  // sync this session needs never starts. Prompt-submit leaves the inventory to
  // a later pass. Session-start hands it to a detached process once this one
  // releases the lock; that process keeps the full fetch budget and does not
  // block the IDE. A session-start that is not inside the foreground cap still
  // reports here, as do post-tool-use and stop.
  const deferInventoryReport = context.event?.type === 'prompt_submit'
    || (activeFetchTimeoutMs === LOCAL_AGENT_HOOK_FETCH_TIMEOUT_MS && context.event?.type === 'session_start');

  if (!skipReport && deferInventoryReport && context.event?.type === 'session_start') {
    try {
      deferredInventoryFile = await writeInventoryHandoff(context);
      log.debug(`${tag} inventory report handed to a background process`);
    } catch (error) {
      deferredInventoryFile = undefined;
      log.debug(`${tag} could not hand the inventory report off (${messageOf(error)})`);
    }
  }

  try {
    if (!skipReport && !deferInventoryReport) {
      const reportPayload = await buildReportPayload(config, context);

      const report = await localAgentFetch<{ instance_id?: string }>(config, tag, 'report', {
        method: 'POST',
        body: JSON.stringify(reportPayload),
      }, { tool });

      reportedInstanceId = report?.instance_id;
      log.debug(`${tag} report OK`);

      // get-config answers 401 until this report registers the agent, and a 401
      // must not arm the failure backoff: schedule the worker only after it lands.
      if (context.event?.type === 'session_start') await maybeReconcilePlugins(context);
    } else if (!skipReport && deferInventoryReport) {
      log.debug(`${tag} inventory report deferred; sync still runs`);
    }

    const syncPayload = await buildSyncPayload(config, context);

    const syncResponse = await localAgentFetch<{
      ok?: boolean;
      cmds?: LocalAgentCommand[];
      commands?: LocalAgentCommand[];
      plugin_config_revision?: unknown;
    }>(
      config,
      tag,
      'sync',
      { method: 'POST', body: JSON.stringify(syncPayload) },
      { redactResponseLog: true, tool },
    );

    const a2aRevision = A2aPluginRevisionSchema.safeParse(syncResponse.plugin_config_revision).data;

    if (!skipReport && a2aRevision) await scheduleA2aPlugins(config, syncPayload, a2aRevision, reportedInstanceId);

    // Prefer the unified cmds[] (source of truth). Fall back to the legacy
    // commands[] for older backends that do not yet emit cmds. An empty cmds[]
    // is treated as "cmds not available" and falls back too — the backend sends
    // identical data in both arrays, so this only affects old backends where
    // cmds is genuinely absent/empty while commands still carries the work.
    // The `commands` fallback can go once the backend guarantees `cmds` on all
    // sync responses (clawpro iwiki ch.7).
    const cmds = syncResponse.cmds;
    const commands = cmds && cmds.length > 0 ? cmds : (syncResponse.commands ?? []);

    if (commands.length > 0) {
      log.debug(`${tag} sync returned ${commands.length} command(s): ${commands.map((c) => `${c.type}#${c.id}`).join(', ')}`);
    }

    if (commands.length > 0 && shouldDeferForegroundCommands(context.event?.type)) {
      try {
        deferredApplyFile = await writeForegroundCommandHandoff(commands, context);
        log.debug(`${tag} handed ${commands.length} command(s) to a background apply`);
      } catch (error) {
        deferredApplyFile = undefined;
        log.debug(`${tag} could not hand commands off (${messageOf(error)}); applying them here`);
      }
    }

    if (!deferredApplyFile && commands.length > 0) {
      const isForegroundSessionStart = context.event?.type === 'session_start'
        && activeFetchTimeoutMs === LOCAL_AGENT_HOOK_FETCH_TIMEOUT_MS;

      const orderedCommands = isForegroundSessionStart ? orderCommandsForForeground(commands) : commands;

      const result = await processCommands(
        config,
        orderedCommands,
        context,
        isForegroundSessionStart
          ? {
              softDeadlineMs: runStartedAt + SESSION_START_SOFT_BUDGET_MS,
              allowDefer: canSpawnForegroundHandoff(),
            }
          : undefined,
      );

      changedProjectCopies = result.executedProjectCopyChange;

      if (result.deferredCommands.length > 0) {
        try {
          deferredApplyFile = await writeForegroundCommandHandoff(result.deferredCommands, context);
          log.debug(`${tag} handed ${result.deferredCommands.length} remaining command(s) to a background apply`);
        } catch (error) {
          deferredApplyFile = undefined;
          log.debug(`${tag} could not hand remaining commands off (${messageOf(error)})`);
        }
      }

      if (result.modelConfigApplied && !skipReport && !deferInventoryReport) {
        const reportPayload = await buildReportPayload(config, context);
        await localAgentFetch(config, tag, 'report', {
          method: 'POST',
          body: JSON.stringify(reportPayload),
        }, { tool });
        log.debug(`${tag} model config report OK`);
      }
    }

    log.debug(`${tag} sync OK (${commands.length} command(s), handed_off=${deferredApplyFile ? 'yes' : 'no'})`);

    if (!deferredApplyFile || changedProjectCopies) {
      await finishLocalAgentSync(config, context, currentPath, changedProjectCopies);
    }

    return true;
  } catch (e) {
    const error = messageOf(e);
    log.error(`${tag} sync FAILED: ${error}`);
    await appendErrorLog({ error, context });
  }

  if (!deferredApplyFile) await finishLocalAgentSync(config, context, currentPath, changedProjectCopies);

  return false;
}

function canSpawnForegroundHandoff(): boolean {
  const entry = resolveCliEntry();

  if (!entry) return false;
  const base = path.basename(entry);

  return base === 'index.js' || base === 'index.ts' || base === 'teamai';
}

/**
 * Prompt-submit still has about 4.5s, so its installs wait until the hook has
 * returned. Session-start runs local commands inline and hands off remaining
 * downloads when approaching SESSION_START_SOFT_BUDGET_MS.
 */
function shouldDeferForegroundCommands(eventType?: string): boolean {
  if (eventType === 'session_start') return false;

  if (activeFetchTimeoutMs !== LOCAL_AGENT_HOOK_FETCH_TIMEOUT_MS) return false;

  return canSpawnForegroundHandoff();
}

async function writeForegroundCommandHandoff(
  commands: LocalAgentCommand[],
  context: LocalAgentContext,
): Promise<string> {
  const dir = getLocalAgentHome();
  await ensureDir(dir);
  const file = path.join(dir, `foreground-commands-${process.pid}-${Date.now()}.json`);

  await writeJsonAtomic(file, {
    commands,
    context: {
      cwd: context.cwd,
      tool: context.tool,
      status: context.status,
      eventType: context.event?.type,
    },
  });

  return file;
}

const InventoryReportHandoffSchema = z.object({
  cwd: z.string().optional(),
  tool: z.string().optional(),
  status: z.string().optional(),
  eventType: z.string().optional(),
});

async function writeInventoryHandoff(context: LocalAgentContext): Promise<string> {
  const dir = getLocalAgentHome();
  await ensureDir(dir);
  const file = path.join(dir, `inventory-report-${process.pid}-${Date.now()}.json`);

  await writeJsonAtomic(file, {
    cwd: context.cwd,
    tool: context.tool,
    status: context.status,
    eventType: context.event?.type,
  });

  return file;
}

function spawnInventoryReport(file: string): void {
  const entry = resolveCliEntry();

  if (!entry) return;

  const child = spawn(process.execPath, [entry, 'hook-dispatch', 'session-start', '--bg-only'], {
    detached: process.platform !== 'win32',
    windowsHide: true,
    stdio: 'ignore',
    env: { ...process.env, TEAMAI_LOCAL_AGENT_INVENTORY_REPORT: file },
  });

  child.on('error', () => {});
  detachChild(child);
}

/**
 * Report the inventory a foreground session-start set aside. Runs in its own
 * process, after that hook released the lock, with the full fetch budget.
 */
export async function reportDeferredInventory(file: string): Promise<void> {
  const payload = InventoryReportHandoffSchema.safeParse(await readJson(file));
  await remove(file).catch(() => undefined);

  if (!payload.success) return;

  const context: LocalAgentContext = {
    cwd: payload.data.cwd,
    tool: payload.data.tool,
    status: payload.data.status,
    // SAFETY: the handoff is written from context.event.type, which is a DashboardEvent type.
    event: payload.data.eventType
      ? { type: payload.data.eventType } as DashboardEvent
      : undefined,
  };

  const tag = localAgentTag(context);
  activeFetchTimeoutMs = LOCAL_AGENT_FETCH_TIMEOUT_MS;

  if (!await acquireLocalAgentLock(10_000)) {
    log.debug(`${tag} inventory report skipped: could not acquire the HTTP source lock`);

    return;
  }

  try {
    const config = await loadLocalAgentConfig();

    if (!config) return;
    const body = await buildReportPayload(config, context);
    await localAgentFetch(config, tag, 'report', {
      method: 'POST',
      body: JSON.stringify(body),
    }, { tool: context.tool ?? 'workbuddy' });
    log.debug(`${tag} inventory report OK`);

    if (context.event?.type === 'session_start') await maybeReconcilePlugins(context);
  } catch (error) {
    log.error(`${tag} inventory report FAILED: ${messageOf(error)}`);
  } finally {
    await releaseLock(localAgentLockPath());
  }
}

function spawnForegroundCommandApply(file: string): void {
  const entry = resolveCliEntry();

  if (!entry) return;

  const child = spawn(process.execPath, [entry, 'hook-dispatch', 'session-start', '--bg-only'], {
    detached: process.platform !== 'win32',
    windowsHide: true,
    stdio: 'ignore',
    env: { ...process.env, TEAMAI_LOCAL_AGENT_APPLY_FILE: file },
  });

  child.on('error', () => {});
  detachChild(child);
}

const HandoffMcpConfigSchema = z.object({
  transport: z.string(),
  url: z.string().optional(),
  headers: z.record(z.string(), z.string()).optional(),
  command: z.string().optional(),
  args: z.array(z.string()).optional(),
  env: z.record(z.string(), z.string()).optional(),
  timeout: z.number().optional(),
  requires: z.array(z.string()).optional(),
});

const HandoffCommandSchema = z.object({
  id: z.number(),
  type: OptionalText,
  scope: OptionalText,
  workspace_path: OptionalText,
  download_url: OptionalText,
  skill_slug: OptionalText,
  skill_version: OptionalText,
  rule_slug: OptionalText,
  rule_version: OptionalText,
  rule_type: OptionalText,
  handle_type: OptionalText,
  claudemd_slug: OptionalText,
  claudemd_version: OptionalText,
  resource_slug: OptionalText,
  resource_version: OptionalText,
  slug: OptionalText,
  name: OptionalText,
  version: OptionalText,
  display_name: OptionalText,
  cmd: OptionalText,
  event: OptionalText,
  matcher: OptionalText,
  timeout: z.number().optional(),
  mcp_config: HandoffMcpConfigSchema.optional(),
});

const ForegroundCommandHandoffSchema = z.object({
  commands: z.array(HandoffCommandSchema),
  context: z.object({
    cwd: z.string().optional(),
    tool: z.string().optional(),
    status: z.string().optional(),
    eventType: z.string().optional(),
  }),
});

/** Run commands a foreground hook saved so the hook process could return inside its budget. */
export async function applyForegroundCommandHandoff(file: string): Promise<void> {
  const payload = ForegroundCommandHandoffSchema.safeParse(await readJson(file));
  await remove(file).catch(() => undefined);

  if (!payload.success) return;

  if (!await acquireLocalAgentLock(10_000)) {
    log.debug('[local-agent] background apply skipped: could not acquire the HTTP source lock');

    return;
  }

  const savedFetchTimeoutMs = activeFetchTimeoutMs;
  activeFetchTimeoutMs = LOCAL_AGENT_FETCH_TIMEOUT_MS;

  try {
    const config = await loadLocalAgentConfig();

    if (!config) return;
    const commands: LocalAgentCommand[] = payload.data.commands;

    const context: LocalAgentContext = {
      cwd: payload.data.context.cwd,
      tool: payload.data.context.tool,
      status: payload.data.context.status,
      // SAFETY: the handoff is written from context.event.type, which is a DashboardEvent type.
      event: payload.data.context.eventType
        ? { type: payload.data.context.eventType } as DashboardEvent
        : undefined,
    };

    const currentPath = await resolveAgentWorkspacePath(config, context.tool, context.cwd);
    const tag = localAgentTag(context);
    const { modelConfigApplied, executedProjectCopyChange } = await processCommands(config, commands, context);

    if (modelConfigApplied) {
      const reportPayload = await buildReportPayload(config, context);
      await localAgentFetch(config, tag, 'report', {
        method: 'POST',
        body: JSON.stringify(reportPayload),
      }, { tool: context.tool ?? 'workbuddy' });
      log.debug(`${tag} model config report OK`);
    }

    await finishLocalAgentSync(config, context, currentPath, executedProjectCopyChange);
  } finally {
    activeFetchTimeoutMs = savedFetchTimeoutMs;
    await releaseLock(localAgentLockPath());
  }
}

async function finishLocalAgentSync(
  config: LocalAgentConfig,
  context: LocalAgentContext,
  currentPath: string | undefined,
  changedProjectCopies: boolean,
): Promise<void> {
  // Every session start, and after project installs and uninstalls, failed ones included (a failure may have
  // written part of its copies), also when the sync failed: the manifest and the flags decide, not the backend.
  // Also when the sync failed: what an install wrote is on disk either way. Also after an uninstall_teamai:
  // one that removed teamai's servers and records leaves nothing to list, and one that failed or kept the
  // shared files (another agent remains) leaves what still needs keeping out of git.
  await moveAgentHooksToBridge(config);
  await protectWorkspaceMcpConfigs(config, currentPath);
  await keepLocalAgentGitExclude(config, context.event?.type === 'session_start' || changedProjectCopies);
}

/**
 * List in `.git/info/exclude` each MCP config of the current workspace that
 * may hold a credential an install wrote (#882). An older local agent wrote
 * one without listing it, and the server sends no install again for a server
 * already in place. The workspace and its files resolve as `install_mcp`
 * resolves them.
 */
async function protectWorkspaceMcpConfigs(config: LocalAgentConfig, workspacePath?: string): Promise<void> {
  if (!workspacePath) return;

  try {
    // First, what an earlier install left in a file the tool no longer gets it from (#915).
    await withMcpLock(() => moveWorkspaceMcpServers(config, workspacePath));
    const { resolveDataHomeForScope } = await import('./config.js');
    const dataHome = await resolveDataHomeForScope('project', workspacePath);
    const localConfig = await createResourceLocalConfig(config, 'project', getUserHome(), workspacePath);
    const { protectLocalAgentMcpConfigs } = await import('./mcp-reconcile.js');
    // The sync at the next session start checks again, not a pull.
    await protectLocalAgentMcpConfigs(createLocalAgentTeamConfig(config.endpoint), { ...localConfig, dataHome }, { rerun: 'start a new session' });
  } catch (e) {
    log.warn(
      `Could not check ${workspacePath}'s MCP configs for a credential to keep out of git: ${e instanceof Error ? e.message : String(e)}. `
      + 'The next session checks again; do not commit them meanwhile.',
    );
  }
}

/**
 * Move the project MCP servers earlier installs recorded in a workspace's
 * `.mcp.json` to the tool's local scope (#915), for Claude and CodeBuddy
 * while the workspace's git exclude flag moves them there, as a pull does.
 * The server sends no install again for a server already in place. A copy
 * the member changed stays, named, and is theirs from then on; so does a
 * server of the same name the member has in the local scope. A server
 * another tool's record there still claims stays in `.mcp.json` for that
 * tool. With the flag off or unknown, nothing moves.
 */
async function moveWorkspaceMcpServers(config: LocalAgentConfig, workspacePath: string): Promise<void> {
  // An uninstall_teamai in this run removed the agent: nothing to move.
  if (!await loadLocalAgentConfig({ dryRun: true })) return;

  try {
    const localConfig = await createResourceLocalConfig(config, 'project', getUserHome(), workspacePath);
    const { loadProjectMcpManifest } = await import('./utils/mcp-manifest.js');
    // Read first without writing anything: most syncs find nothing to move.
    const { manifest: recorded } = await loadProjectMcpManifest(getDataHome(localConfig), workspacePath, { dryRun: true });

    const tools = Object.keys(createLocalAgentTeamConfig(config.endpoint).toolPaths)
      .filter((tool) => (recorded[managedMcpManifestKey(tool, true)]?.length ?? 0) > 0);

    if (tools.length === 0 || await gitExcludeEnabledFor(workspacePath) !== true) return;
    const teamConfig = await localAgentTeamConfig(config.endpoint, 'project', workspacePath, 'move MCP servers');
    const { manifest, save } = await loadLocalAgentMcpManifest(localConfig, getDataHome(localConfig));

    for (const tool of tools) {
      const places = await workspaceMcpLocations(config, localConfig, tool, workspacePath);

      if (!places || !await mcpRelocated(teamConfig, places.config, tool)) continue;
      await moveToLocalScope(config, tool, places, manifest, save);
    }
  } catch (e) {
    log.warn(`Could not move the MCP servers the local agent installed in ${workspacePath} out of the project: `
      + `${e instanceof Error ? e.message : String(e)}. The next session start tries again.`);
  }
}

/** `moveWorkspaceMcpServers` for one tool. */
async function moveToLocalScope(
  config: LocalAgentConfig,
  tool: string,
  places: { tree: McpTarget; local: McpTarget; config: LocalConfig },
  manifest: ManagedMcpManifest,
  save: () => Promise<void>,
): Promise<void> {
  const { tree, local } = places;
  const treeKey = mcpManifestKey(tree);
  const localKey = mcpManifestKey(local);
  const records = manifest[treeKey] ?? [];

  if (records.length === 0 || isTomlMcp(tree.format)) return;
  const serverKey = mcpKeyOf(tree);
  const there = describeMcpLocation(local);
  const from = await readJsonDoc(tree.file, serverKey, { syntax: tree.syntax, format: tree.format });
  const to = await readJsonDoc(local.file, serverKey, { projectKey: local.projectKey, syntax: local.syntax, format: local.format });

  if (!from || !to) {
    log.warn(`Did not move the local agent's MCP servers for ${tool} from ${tree.file} to ${there}: `
      + `${from ? local.file : tree.file} does not parse. Fix it; the next session start moves them.`);

    return;
  }

  const owned = new Set((manifest[localKey] ?? []).map((record) => record.name));
  const moved: ManagedMcpRecord[] = [];
  const edited: string[] = [];
  const left: ManagedMcpRecord[] = [];

  for (const record of records) {
    const entry = from.servers[record.name];

    // Gone from the file: nothing to move, and the record goes.
    if (entry === undefined) continue;

    // A copy the member changed since teamai installed it is theirs: it stays where it is, and its record goes.
    if (entryHash(entry) !== record.hash) {
      edited.push(record.name);
      continue;
    }

    const held = to.servers[record.name];

    if (held !== undefined && !owned.has(record.name) && entryHash(held) !== record.hash) {
      log.warn(`Kept MCP server ${record.name} in ${tree.file}: ${there} holds a server of that name that is not teamai's. `
        + `Rename or remove one of them; the local agent moves ${record.name} at its next sync.`);
      left.push(record);
      continue;
    }

    if (!owned.has(record.name)) to.servers[record.name] = entry;
    moved.push(record);
  }

  if (left.length === records.length) return;

  const wrote = moved.some((record) => !owned.has(record.name));

  if (wrote) await writeJsonDoc(local.file, serverKey, to);

  for (const record of moved) {
    if (!owned.has(record.name)) updateManifestRecord(manifest, localKey, { name: record.name, hash: record.hash, resolved: false, file: local.file });
  }

  if (left.length > 0) manifest[treeKey] = left;
  else delete manifest[treeKey];

  try {
    await save();
  } catch (error) {
    if (wrote) await restoreMcpDoc(local.file, to).catch(() => undefined);
    throw error;
  }

  for (const name of edited) {
    log.warn(`Kept MCP server ${name} in ${tree.file}: you changed it since teamai installed it, so the local agent did not move it to ${there}. `
      + `It is yours now; remove ${name} from ${tree.file} when you no longer need it.`);
  }

  if (moved.length === 0) return;
  await leaveOtherMcpLocation(config, places, tree, serverKey, moved, there, manifest);
  log.info(`Moved the local agent's MCP servers for ${tool} (${moved.map((record) => record.name).join(', ')}) from ${tree.file} to ${there}: `
    + 'with sharing.gitExclude on, the tool reads them there.');
}

function statusFromEvent(event?: DashboardEvent): string {
  if (!event) return 'running';

  if (event.type === 'stop' || event.type === 'process_exit') return 'stopped';

  return 'running';
}

/**
 * Hook-handler adapter: run local-agent report/sync (incl. workspace binding
 * prompts) from within the unified hook dispatcher. Accepts pre-parsed STDIN
 * data so the dispatcher reads STDIN only once.
 */
export async function reportAndSyncFromHook(
  stdin: Parameters<typeof resolveHookCwd>[0],
  tool: string,
): Promise<string | null> {
  const raw = JSON.stringify(stdin);
  // The dashboard-report handler reads the session's usage; this needs only the event.
  const event = await parseHookEvent(raw, tool, { readUsage: false });
  // parseHookEvent resolves cwd via resolveHookCwd too, so event?.cwd would be
  // identical here — resolve once and fall back to process.cwd().
  const cwd = resolveHookCwd(stdin) ?? process.cwd();

  // SessionStart and UserPromptSubmit run this handler in the *foreground*, where
  // it blocks the host IDE's hook (UserPromptSubmit cap = 10s). Narrow the
  // per-fetch timeout so a slow/unreachable endpoint fails fast and the handler
  // returns before the host aborts the hook. Stop / PostToolUse run detached in
  // the background, so they keep the full interactive timeout to complete real
  // resource syncs/downloads.
  const isForegroundEvent = event?.type === 'session_start' || event?.type === 'prompt_submit';
  activeFetchTimeoutMs = isForegroundEvent
    ? LOCAL_AGENT_HOOK_FETCH_TIMEOUT_MS
    : LOCAL_AGENT_FETCH_TIMEOUT_MS;

  try {
    await reportAndSyncLocalAgent({
      cwd,
      tool,
      status: statusFromEvent(event ?? undefined),
      event: event ?? undefined,
    });

    return null;
  } finally {
    activeFetchTimeoutMs = LOCAL_AGENT_FETCH_TIMEOUT_MS;
  }
}

/**
 * Persist the API token as a credential file with owner-only (0o600)
 * permissions. chmod after write so an already-existing token file (whose perms
 * mode-on-create would not touch) is also tightened.
 */
export async function writeTokenFile(tokenPath: string, token: string): Promise<void> {
  await fs.promises.writeFile(tokenPath, token + '\n', { mode: 0o600 });
  await fs.promises.chmod(tokenPath, 0o600);
}

/**
 * Whether `token` still authenticates against `endpoint`. A network error or a
 * 5xx answers `undefined` (unknown); only a 401/403 means the token is dead.
 */
async function tokenStillWorks(config: LocalAgentConfig, token: string): Promise<boolean | undefined> {
  try {
    const response = await fetch(`${config.endpoint}${resolveRoute(config, 'projects')}`, {
      headers: authHeaders(token, false),
      signal: AbortSignal.timeout(LOCAL_AGENT_FETCH_TIMEOUT_MS),
    });

    if (response.ok) return true;

    if (response.status === 401 || response.status === 403) return false;

    return undefined;
  } catch {
    return undefined;
  }
}

/** Only an agent access token (`sk-`) is bound to one agent; `hk-` is a user token every agent reports with. */
function isAgentToken(token: string | undefined): boolean {
  return token?.trim().startsWith('sk-') === true;
}

/**
 * The agent an incoming token belongs to, or undefined for a user token (`hk-`),
 * which every agent reports with. `--agent <tool>` names it; without it, a token
 * that no agent owns yet belongs to the only agent here, if there is exactly one.
 */
function incomingTokenOwner(
  existing: LocalAgentConfig | null,
  endpoint: string,
  token: string | undefined,
  filterAgents?: string[],
): string | undefined {
  if (!isAgentToken(token)) return undefined;
  const named = filterAgents ?? [];

  if (named.length === 1) return normalizeAgentType(named[0]);

  // Several --agent name no single owner; the refusal below asks for one.
  if (named.length > 1) return undefined;
  const sameEndpoint = existing !== null && normalizeEndpoint(existing.endpoint) === endpoint;
  const held = sameEndpoint ? Object.keys(existing?.agentTokens ?? {}) : [];

  return held.length === 1 ? held[0] : undefined;
}

/**
 * Throw, without writing, when pointing the HTTP local agent at `endpoint` and
 * `token` would replace another one, so `init --http` refuses before it changes
 * anything. The same endpoint and token again is a re-run.
 */
export async function assertNoLocalAgentReplacement(options: {
  endpoint: string;
  token?: string;
  filterAgents?: string[];
}): Promise<void> {
  // An environment endpoint is not replaced: the config init writes takes precedence over it.
  const existing = await loadLocalAgentConfig({ dryRun: true, envFallback: false });

  if (!existing) return;
  const endpoint = normalizeEndpoint(options.endpoint);

  if (existing.endpoint !== endpoint) {
    throw new Error(
      `The HTTP local agent already uses ${existing.endpoint}. Re-run with --force to replace it with ${endpoint}.`,
    );
  }

  // An agent's own token joins the credentials this endpoint already holds
  // instead of replacing them, so adding one needs no --force.
  if (incomingTokenOwner(existing, endpoint, options.token, options.filterAgents)) return;

  if (options.token !== undefined && existing.token !== options.token) {
    throw new Error(
      `The HTTP local agent already uses ${endpoint} with another token. Re-run with --force to replace the token.`,
    );
  }
}

/**
 * Which token `init` should keep for an agent. The backend lets an unused agent
 * token take over an agent that already has one, and the old token stops
 * working at once — including inside the model configs it already delivered.
 * So re-running the onboarding prompt in a second workspace keeps the agent's
 * current token while it still works, and the freshly issued one goes unused.
 */
async function chooseAgentToken(
  existing: LocalAgentConfig,
  agent: string,
  current: string | undefined,
  incoming: string,
  spare: boolean,
): Promise<string> {
  if (!current || current === incoming) return incoming;

  if (await tokenStillWorks(existing, current) === false) {
    log.info(`The ${agent} access token on this machine no longer works; using the new one.`);

    return incoming;
  }

  log.info(`Keeping the ${agent} access token already on this machine; the new one is ${
    spare ? 'kept for the agents without a token of their own.' : 'not used.'}`);

  return current;
}

/**
 * The agent a shared agent token from before per-agent tokens belongs to: the
 * one tool every workspace that has reported is stamped with, else unknown.
 */
function legacyTokenAgent(config: LocalAgentConfig): string | undefined {
  if (!config.token) return undefined;

  const agents = new Set(Object.values(config.workspaceBindings)
    .map((binding) => binding.ideType).filter((t): t is string => Boolean(t)).map(normalizeAgentType));

  return agents.size === 1 ? [...agents][0] : undefined;
}

/** Explicit replacement must name its new token. */
export function validateLocalAgentTokenReplacement(options: {
  token?: string;
  replaceToken?: boolean;
}): void {
  if (options.replaceToken && !options.token?.trim()) {
    throw new Error('--replace-token requires --token <key>.');
  }
}

type InitLocalAgentHttpOptions = {
  endpoint: string;
  token?: string;
  force?: boolean;
  replaceToken?: boolean;
  filterAgents?: string[];
};

/**
 * Point the HTTP local agent at `endpoint`. A caller that must not replace
 * another one checks `assertNoLocalAgentReplacement` first; `force` overwrites
 * what this endpoint already holds.
 */
export async function initLocalAgentHttp(options: InitLocalAgentHttpOptions): Promise<void> {
  const endpoint = normalizeEndpoint(options.endpoint);

  if (!endpoint) {
    throw new Error('HTTP endpoint is required.');
  }

  assertHttpEndpoint(endpoint);

  validateLocalAgentTokenReplacement(options);
  await configureLocalAgentHttpLocked(endpoint, options);

  const knotOnly = options.filterAgents?.length === 1 && normalizeAgentType(options.filterAgents[0]) === 'knot';

  if (knotOnly) {
    log.success(`Knot HTTP device credentials saved at ${getConfigPath()}`);
    log.info('Next: run `teamai source a2a-control --agent knot --workspace <dir> --knot-agent-id <id> --report`, then `teamai bind-project --agent knot` to choose a project.');

    return;
  }

  const teamConfig = createLocalAgentTeamConfig(endpoint);
  // The local agent is always user-scope and always rooted at HOME, so resolve
  // the user-scope paths (Qoder CN's user config lives under ~/.qoder-cn).
  const toolRoots = await memberToolRoots();

  await injectHooksToAllTools(
    scopedToolPaths(teamConfig, { scope: 'user', toolRoots }),
    getUserHome(),
    options.filterAgents,
    toolRoots,
    await memberCodexTrust(),
  );
  log.success(`HTTP local agent initialized at ${getConfigPath()}`);
  log.info('Run `teamai bind-project` once in each workspace it should sync; it leaves any other workspace alone.');
}

export async function prepareLocalAgentHttpEndpointReplacement(options: InitLocalAgentHttpOptions): Promise<void> {
  const endpoint = normalizeEndpoint(options.endpoint);

  if (endpoint && await pathExists(getConfigPath())) await configureLocalAgentHttpLocked(endpoint, options, true);
}

async function configureLocalAgentHttpLocked(
  endpoint: string, options: InitLocalAgentHttpOptions, onlyEndpointReplacement = false,
): Promise<void> {
  if (!await acquireLocalAgentLock(30_000)) throw new Error('The HTTP local agent is busy. Wait for the current operation to finish and retry.');

  try {
    await configureLocalAgentHttp(endpoint, options, onlyEndpointReplacement);
  } finally {
    await releaseLock(localAgentLockPath());
  }
}

async function configureLocalAgentHttp(endpoint: string, options: InitLocalAgentHttpOptions, onlyEndpointReplacement: boolean): Promise<void> {
  // `init --http` writes the user config.yaml and saves the API key before this
  // runs, and a missing config.json is backfilled from them (loadLocalAgentConfig).
  // That backfill is this command's own footprint, not an install to refuse, so
  // only a config.json that existed before this call counts as "already initialized".
  const configExisted = await pathExists(getConfigPath());
  const existing = await loadLocalAgentConfig({ dryRun: onlyEndpointReplacement });
  const token = options.token?.trim() || undefined;
  const sameEndpoint = existing !== null && normalizeEndpoint(existing.endpoint) === endpoint;
  const namedCount = options.filterAgents?.length ?? 0;
  // The agents that already hold a credential of this endpoint.
  const held = sameEndpoint ? Object.keys(existing?.agentTokens ?? {}) : [];

  if (!existing && await interruptedRemovalConfig() && Object.keys(await readPluginState()).some((slug) => slug.startsWith(A2A_PLUGIN_PREFIX))) {
    throw new Error('The previous A2A installation still needs cleanup. Retry `teamai source remove-http` before enrolling again.');
  }

  if (onlyEndpointReplacement && (!existing || sameEndpoint)) return;

  // Only an agent access token (`sk-`) is bound to one agent; a user token
  // (`hk-`) works for every agent, so it stays in the shared slot.
  const agentScoped = isAgentToken(token);
  // One agent's access token: it goes to that agent alone, next to the others'.
  // Passed without --agent it still belongs to one agent — the only one here.
  // That ownership is a guess, so a token the agent does not take over is never
  // dropped: it lands in the shared slot below, for the agents with no entry.
  // Several --agent name no single owner, so the refusal below asks for one.
  const inferred = namedCount === 0 && agentScoped && held.length === 1;
  const agent = agentScoped ? incomingTokenOwner(existing, endpoint, token, options.filterAgents) : undefined;
  const perAgent = Boolean(agent && token);
  // A run that keeps the endpoint and its token, or that only gives one agent a
  // credential of its own, replaces nothing: running it again in another
  // workspace re-installs the hooks without disturbing what this machine holds.
  // A replacement is refused earlier by assertNoLocalAgentReplacement.
  const replaces = !sameEndpoint || (token !== undefined && token !== existing?.token);

  const hasSource = configExisted || agent === 'knot';

  if (existing && hasSource && !options.force && replaces && !(perAgent && sameEndpoint)) {
    throw new Error('HTTP local agent is already initialized. Re-run with --force to overwrite.');
  }

  // tokenForAgent prefers an agent's own token, so a token no agent owns would
  // sit in the shared slot while every agent keeps the credential it already has.
  if (agentScoped && !agent && (namedCount > 1 || held.length > 1)) {
    throw new Error(
      `An access token works for one agent only. Re-run with --agent <tool> naming the agent it is for` +
      `${held.length > 1 ? `; this machine already holds credentials for ${held.join(', ')}` : ''}.`,
    );
  }

  // Another endpoint is another backend: none of the old tokens belong to it.
  const agentTokens = { ...(sameEndpoint ? existing?.agentTokens : undefined) };

  // Switching the agents named with --agent to a token that works for every agent:
  // the entry each has of its own is what it would keep reporting with, so drop
  // them and let them fall back to the shared one. Otherwise a revoked or rotated
  // entry outlives the switch, and those agents keep sending a dead credential.
  if (token && !agentScoped) {
    for (const named of options.filterAgents ?? []) delete agentTokens[normalizeAgentType(named)];
  }

  let sharedToken = perAgent ? (sameEndpoint ? existing?.token : undefined)
    : token ?? (sameEndpoint ? existing?.token : undefined);

  // `init --http` saves the key before this runs, and a missing config.json is
  // backfilled from it: that copy is this agent's token, not a shared one.
  if (perAgent && sharedToken === token) sharedToken = undefined;

  if (perAgent) {
    let current: string | undefined = agentTokens[agent!];

    // The shared token this agent took before per-agent tokens: it is copied
    // to the agent, not moved — an agent with no entry of its own (Claude,
    // Codex, Cursor on a machine where only a buddy tool ever bound a
    // workspace) has no other credential to fall back on.
    if (!current && sameEndpoint && legacyTokenAgent(existing!) === agent) {
      current = existing!.token;
    }

    // Ownership was inferred (no --agent): the incoming token may well have been
    // issued for another tool, so when this agent keeps the credential that still
    // works the new one is not dropped — the agents with no token of their own
    // report with it. An agent that already owns the shared slot is not replaced.
    const spare = inferred && !sharedToken;

    const chosen = sameEndpoint && !options.replaceToken
      ? await chooseAgentToken(existing!, agent!, current, token!, spare) : token!;

    agentTokens[agent!] = chosen;

    if (spare && chosen !== token) sharedToken = token;
  }

  // The shared token is what the agents with no entry of their own report with.
  // One the backend rejects keeps them at 401 while this run reports success, so
  // it goes, and the warning names the way to renew them one agent at a time.
  if (!options.replaceToken && perAgent && sharedToken && sameEndpoint && sharedToken !== token
    && await tokenStillWorks(existing!, sharedToken) === false) {
    log.warn('The shared access token on this machine no longer works, so the agents without a token of their own have none now. '
      + 'Re-run with `--agent <tool>` for each of them to install a new one.');
    sharedToken = undefined;
  }

  const createdAt = existing?.createdAt ?? new Date().toISOString();
  const workspaceBindings = existing?.workspaceBindings ?? {};
  const userGroupId = existing?.userGroupId;
  const userGroupName = existing?.userGroupName;

  const keepKnotEnrollment = sameEndpoint && agentTokens.knot && agentTokens.knot === existing?.agentTokens?.knot;
  const clearedKnotEnrollment = Boolean(existing?.knotRuntime || existing?.knotWorkspaceBinding) && !keepKnotEnrollment;
  const knotRuntime = keepKnotEnrollment ? existing?.knotRuntime : undefined;
  const knotWorkspaceBinding = keepKnotEnrollment ? existing?.knotWorkspaceBinding : undefined;

  // Never carry a token to another endpoint: a shared one stays only here.
  const config: LocalAgentConfig = Object.keys(agentTokens).length > 0
    ? { endpoint, token: sharedToken, agentTokens, createdAt, workspaceBindings, knotRuntime, knotWorkspaceBinding, userGroupId, userGroupName }
    : { endpoint, token: sharedToken, createdAt, workspaceBindings, userGroupId, userGroupName };

  const [namedAgent] = options.filterAgents ?? [];
  const explicitHermes = namedCount === 1 && namedAgent !== undefined && normalizeAgentType(namedAgent) === 'hermes';
  const owner = await readHermesA2aOwner();
  const profile = explicitHermes && canRunHermesA2aControl(config) ? await canonicalHermesA2aProfile() : undefined;

  if (existing && !sameEndpoint) await removeA2aPluginsBeforeHandoff(existing);

  if (existing && sameEndpoint && owner && profile && owner.profile !== profile) {
    const slug = A2A_PLUGIN_PREFIX + a2aPluginScope(existing.endpoint, localA2aInstanceId('hermes'));
    await removeA2aPluginsBeforeHandoff(existing, slug);
  }

  if (owner && (profile ? owner.profile !== profile : owner.endpoint !== endpoint)) {
    if (await removeHermesA2aProfileHook(owner.profile)) {
      throw new Error(`Could not remove the previous Hermes A2A startup hook in ${owner.profile}. Fix its permissions and retry enrollment.`);
    }
  }

  await ensureDir(getLocalAgentHome());
  await saveLocalAgentConfig(config);

  if (clearedKnotEnrollment) {
    await stopStaleKnotWatcher(path.join(getLocalAgentHome(), 'knot-a2a-worker.json'), {
      endpoint: '', agentId: '', workspace: '',
    });

    const cleared = existing?.knotWorkspaceBinding
      ? `Knot runtime and project binding (project id=${existing.knotWorkspaceBinding.projectId}, ${existing.knotWorkspaceBinding.workspace})`
      : `Knot runtime registration (${existing?.knotRuntime?.agentId ?? 'unknown'})`;

    log.warn(
      `Cleared the previous ${cleared} because the Knot device credential changed. `
      + 'Re-enroll with `teamai source a2a-control --agent knot --workspace <dir> --knot-agent-id <id> --report` '
      + 'and re-bind with `teamai bind-project --agent knot`.',
    );
  }

  if (token) {
    await writeTokenFile(getTokenPath(), perAgent ? agentTokens[agent!] : token);
  }

  if (profile) {
    if (owner?.endpoint !== endpoint || owner.profile !== profile) {
      await writeJsonAtomic(getHermesA2aOwnerPath(), { endpoint, profile });
    }
  } else if (owner && owner.endpoint !== endpoint) {
    await remove(getHermesA2aOwnerPath());
  }
}

export async function pullLocalAgentForCwd(context?: LocalAgentContext): Promise<boolean> {
  return reportAndSyncLocalAgent({
    cwd: context?.cwd ?? process.cwd(),
    tool: context?.tool ?? 'workbuddy',
    status: context?.status ?? 'running',
    event: context?.event,
  });
}

/** Summary of the configured HTTP local-agent bypass, for `teamai source list`. */
export interface LocalAgentSummary {
  endpoint: string;
  boundProjects: Array<{ path: string; projectName?: string; projectId: number }>;
  resourceCounts: { skills: number; rules: number; claudemd: number };
}

/**
 * Describe the configured HTTP local-agent bypass (report/sync/ack), or null when
 * none is configured. Used by `teamai source list` to show the HTTP side channel
 * alongside git cross-team sources.
 */
export async function describeLocalAgent(options: { dryRun?: boolean } = {}): Promise<LocalAgentSummary | null> {
  const config = await loadLocalAgentConfig(options);

  if (!config) return null;

  const boundProjects = Object.entries(config.workspaceBindings)
    .filter(([, b]) => b.projectId !== 0)
    .map(([workspacePath, b]) => ({ path: workspacePath, projectName: b.projectName, projectId: b.projectId }));

  const manifest = await loadManifest();
  const counts = { skills: 0, rules: 0, claudemd: 0 };

  for (const scope of Object.values(manifest.scopes)) {
    counts.skills += Object.keys(scope.skills ?? {}).length;
    counts.rules += Object.keys(scope.rules ?? {}).length;
    counts.claudemd += Object.keys(scope.claudemd ?? {}).length;
  }

  return { endpoint: config.endpoint, boundProjects, resourceCounts: counts };
}

/** A manifest scope, and the workspace a project scope belongs to. */
interface ScopeOfKey {
  scope: LocalAgentScope;
  workspacePath?: string;
}

/** Parse a manifest scope key back into (scope, workspacePath). */
function parseScopeKey(key: string): ScopeOfKey {
  if (key.startsWith('project:')) {
    return { scope: 'project', workspacePath: key.slice('project:'.length) || undefined };
  }

  return { scope: key === 'instance' ? 'instance' : 'user' };
}

async function legacyA2aPluginRuntime(config: LocalAgentConfig, slug: string): Promise<A2aPluginRuntime | undefined> {
  const openClawId = localA2aInstanceId('openclaw');

  if (slug === A2A_PLUGIN_PREFIX + a2aPluginScope(config.endpoint, openClawId)) return { instanceId: openClawId };
  const hermesId = localA2aInstanceId('hermes');

  if (slug !== A2A_PLUGIN_PREFIX + a2aPluginScope(config.endpoint, hermesId)) return;
  const owner = await readHermesA2aOwner();
  const hermesRuntime = owner?.endpoint === config.endpoint ? await resolveHermesA2aRuntime(owner.profile, config.workspaceBindings, {}) : undefined;

  if (!hermesRuntime) throw new Error('Could not recover the enrolled Hermes A2A profile and workspace.');

  return { instanceId: hermesId, hermesRuntime };
}

async function teardownLocalAgentPluginState(config: LocalAgentConfig, select: (slug: string) => boolean = () => true): Promise<void> {
  const deps = buildReconcileDeps('[local-agent] [uninstall]');
  const plugins = Object.fromEntries(Object.entries(await readPluginState()).filter(([slug]) => select(slug)));

  await teardownAllPlugins({
    ...deps,
    readPlugins: async () => plugins,
    execCommand: async (cmd, timeout, slug) => {
      if (!slug.startsWith(A2A_PLUGIN_PREFIX)) return deps.execCommand(cmd, timeout, slug);
      const stored = A2aPluginRuntimeSchema.safeParse(plugins[slug]?.a2a).data;
      const runtime = stored ?? await legacyA2aPluginRuntime(config, slug);

      // An endpoint change may leave local files behind, but its token belongs only to the new endpoint.
      const deviceToken = runtime && slug === A2A_PLUGIN_PREFIX + a2aPluginScope(config.endpoint, runtime.instanceId)
        ? a2aToken(config, a2aToolForRuntime(runtime))
        : undefined;

      if (!stored && runtime) {
        await withPluginStateLock((states) => { if (states[slug]) states[slug].a2a = runtime; });
      }

      await execPluginCommand(cmd, timeout, { deviceToken, hermesRuntime: runtime?.hermesRuntime, knotRuntime: runtime?.knotRuntime });
    },
  });
}

async function removeA2aPluginsBeforeHandoff(config: LocalAgentConfig, onlySlug?: string): Promise<void> {
  const selected = (slug: string) => slug.startsWith(A2A_PLUGIN_PREFIX) && (onlySlug === undefined || slug === onlySlug);
  const previous = Object.keys(await readPluginState()).filter(selected);

  await teardownLocalAgentPluginState(config, selected);

  if (Object.keys(await readPluginState()).some(selected)) throw new Error('Could not uninstall the previous A2A runtime. Retry after correcting the cleanup failure.');

  for (const slug of previous) {
    const scope = slug.slice(A2A_PLUGIN_PREFIX.length);

    if (/^[a-f0-9]{64}$/.test(scope)) await remove(a2aPullStatePath(scope));
  }
}

/**
 * Run each installed plugin's uninstall_cmd (stop daemons, deregister autostart,
 * remove packages) using the persisted plugin manifest. No-op when no HTTP source
 * is configured.
 *
 * Best-effort: failures are logged, never thrown, so teardown of the rest of teamai
 * is never blocked. Must run BEFORE ~/.teamai is deleted — it reads the plugin
 * manifest and endpoint config from ~/.teamai/local-agent/.
 */
export async function teardownLocalAgentPlugins(): Promise<void> {
  try {
    const config = await loadLocalAgentConfig();

    if (!config) return;
    await teardownLocalAgentPluginState(config);
  } catch (e) {
    log.warn(`[local-agent] plugin teardown failed: ${e instanceof Error ? e.message : String(e)}`);
  }
}

/**
 * Remove every HTTP-source agent hook recorded in the agent-hook manifest from
 * each tool's settings, then forget the ones removed. Used by `source remove-http`
 * and `teamai uninstall` teardown (issue #238). Safe to call when no config / no
 * manifest exists. A hook that could not be removed (its settings file does not
 * parse, say) keeps its record, so a later run finds it (#993); its slug and tool
 * are returned.
 */
export async function removeAllAgentHooks(): Promise<Array<{ slug: string; tool: string }>> {
  // Removal can leave hook records after disabling the source.
  const config = await loadLocalAgentConfig();
  const manifest = await loadAgentHookManifest();
  const slugs = Object.keys(manifest);

  if (slugs.length === 0) return [];
  const left: typeof manifest = {};

  for (const slug of slugs) {
    const rec = manifest[slug];

    try {
      await removeInstalledAgentHook(config, slug, rec);
    } catch (e) {
      log.warn(`Could not remove agent hook ${slug} for ${rec.tool}: ${messageOf(e)}`);
      left[slug] = rec;
    }
  }

  await saveAgentHookManifest(left);

  return Object.entries(left).map(([slug, rec]) => ({ slug, tool: rec.tool }));
}

export async function removeLocalAgentHttp(): Promise<void> {
  if (await shutdownLocalAgentHttp('teamai source remove-http') === 'none') {
    log.info('No HTTP source configured — nothing to remove.');
  }
}

/**
 * Tear down the HTTP local-agent bypass: uninstall every resource recorded in the
 * manifest (skills/rules/claudemd, across all scopes) from the AI tool dirs, then
 * clear its config and caches. Keep a disabled config to prevent fallback from
 * reconnecting, and any remaining hook ownership records for a retry.
 *
 * Holds the lifecycle lock that sync and plugin reconciliation take, so neither
 * can reinstall what this removes. A failure names `retry` as the command to
 * repeat: `locked` removed nothing, `incomplete` kept hook records.
 *
 * Best-effort per resource: a single failed uninstall is logged and skipped so a
 * stale entry cannot block the teardown.
 */
export async function shutdownLocalAgentHttp(retry: string): Promise<'none' | 'removed' | 'incomplete' | 'locked'> {
  if (!await loadLocalAgentConfig({ dryRun: true }) && !await disabledSourceLeftovers()) return 'none';
  // A server-pushed uninstall runs while its sync holds the lock.
  const inherited = await holdsParentLocalAgentLock();

  if (!inherited && !await acquireLocalAgentLock()) {
    log.info('Waiting for the HTTP source sync lock before removal.');

    if (!await acquireLocalAgentLock(30_000)) {
      log.error(`Could not lock HTTP source state at ${localAgentLockPath()}; nothing was removed. `
        + `Wait for other HTTP source operations to finish, check directory permissions, then retry \`${retry}\`.`);
      process.exitCode = 1;

      return 'locked';
    }
  }

  try {
    return await removeLocalAgentHttpLocked(retry);
  } finally {
    if (!inherited) await releaseLock(localAgentLockPath());
  }
}

/**
 * The config of a source an earlier removal disabled before it could uninstall
 * every entry: the disabled marker keeps it for the retry, and nothing else
 * reads it (`loadLocalAgentConfig` sees only the marker).
 */
async function interruptedRemovalConfig(): Promise<LocalAgentConfig | null> {
  const marker = await readJson<JsonValue>(getConfigPath());

  return isJsonObject(marker) && marker.disabled === true ? storedLocalAgentConfig(marker.removing)?.config ?? null : null;
}

async function removeHermesA2aProfileHook(profile?: string): Promise<string | undefined> {
  try {
    if (profile !== undefined) {
      const canonical = await fs.promises.realpath(profile).catch((error) => {
        if (errnoCode(error) !== 'ENOENT') throw error;
      });

      if (!canonical) return;

      if (canonical !== profile) throw new Error(`Hermes profile path has changed: ${profile}`);
    }

    const { removeHermesA2aControl } = await import('./hermes-hooks.js');

    await removeHermesA2aControl(profile, { strict: profile !== undefined });
  } catch (error) {
    log.warn(`[local-agent] Failed to remove the Hermes A2A control service: ${messageOf(error)}`);

    return profile;
  }
}

async function removeOpenClawA2aControlHooks(): Promise<string[]> {
  const { OPENCLAW_A2A_CONTROL_RECORD, removeRecordedOpenClawA2aControls } = await import('./openclaw-hooks.js');

  try {
    return await removeRecordedOpenClawA2aControls();
  } catch (error) {
    log.warn(`[local-agent] Failed to remove OpenClaw A2A control services: ${messageOf(error)}`);

    return [path.join(getLocalAgentHome(), OPENCLAW_A2A_CONTROL_RECORD)];
  }
}

async function removeLocalAgentHttpLocked(retry: string): Promise<'none' | 'removed' | 'incomplete'> {
  const config = await loadLocalAgentConfig() ?? await interruptedRemovalConfig();
  const hermesOwner = await readHermesA2aOwner();

  if (!config) {
    if (!await disabledSourceLeftovers()) return 'none';

    const openClawHooksLeft = await removeOpenClawA2aControlHooks();
    const hermesHookLeft = hermesOwner ? await removeHermesA2aProfileHook(hermesOwner.profile) : undefined;
    // A retry: the caches an earlier run could not delete are still in the manifest.
    const cachesLeft: string[] = [];

    for (const [key, scopeManifest] of Object.entries((await loadManifest()).scopes)) {
      const { scope, workspacePath } = parseScopeKey(key);

      if (scope === 'project' && workspacePath && emptiedWorkspace(scopeManifest) && !await removeWorkspaceCache(workspacePath)) {
        cachesLeft.push(workspacePath);
      }
    }

    const blocks = await removeLocalAgentGitExclude(await localAgentCheckouts());
    const models = await removeWorkspaceModels();

    return finishAgentHookTeardown(retry, { models, caches: cachesLeft, openClawHooksLeft, hermesHookLeft, blocks: [...blocks, ...await releaseModelKeyLines()] });
  }

  // Read before the marker and the teardown below delete what names them (#915).
  const checkouts = await localAgentCheckouts();
  const { rememberExistingOpenClawA2aControl } = await import('./openclaw-hooks.js');

  await rememberExistingOpenClawA2aControl();

  // No sync or plugin worker can write after this point until teardown finishes.
  // The marker keeps the config until every entry is uninstalled, for a retry.
  await writeJsonAtomic(getConfigPath(), { disabled: true, removing: config });

  await stopStaleKnotWatcher(path.join(getLocalAgentHome(), 'knot-a2a-worker.json'), {
    endpoint: '', agentId: '', workspace: '',
  });
  const openClawHooksLeft = await removeOpenClawA2aControlHooks();
  const hermesHookLeft = await removeHermesA2aProfileHook(hermesOwner?.profile);

  // Tear down installed plugins before removing teamai's local-agent state.
  try {
    await teardownLocalAgentPluginState(config);
  } catch (e) { log.warn(`[local-agent] plugin teardown failed: ${messageOf(e)}`); }

  const kinds: CommandResourceKind[] = ['skill', 'rule', 'claudemd'];
  const manifest = await loadManifest();
  const cachesLeft: string[] = [];

  for (const [key, scopeManifest] of Object.entries(manifest.scopes)) {
    const { scope, workspacePath } = parseScopeKey(key);

    for (const kind of kinds) {
      for (const slug of Object.keys(scopeManifest[manifestKind(kind)] ?? {})) {
        try {
          await uninstallResource({ config, kind, slug, scope, workspacePath });
        } catch (e) {
          log.warn(`Could not uninstall ${kind} ${slug}: ${messageOf(e)}`);
        }
      }
    }

    const left = (await loadManifest()).scopes[key];

    if (scope === 'project' && workspacePath && emptiedWorkspace(left) && !await removeWorkspaceCache(workspacePath)) {
      cachesLeft.push(workspacePath);
    }
  }

  const entriesLeft = Object.entries((await loadManifest()).scopes).flatMap(([key, left]) =>
    kinds.flatMap((kind) => Object.keys(left?.[manifestKind(kind)] ?? {}).map((slug) => `${kind} ${slug} (${key})`)));

  // Before the state home goes: it records which exclude files hold the block (#915).
  const blocks = await removeLocalAgentGitExclude(checkouts);
  const models = await removeWorkspaceModels();

  return finishAgentHookTeardown(retry, {
    models, caches: cachesLeft, entries: entriesLeft, removing: config, openClawHooksLeft, hermesHookLeft,
    // The lines of models files the teardown deleted, with any an earlier run could not write.
    blocks: [...blocks, ...await releaseModelKeyLines()],
  });
}

/** Whether the teardown uninstalled every entry of a workspace, so its cache can go. */
function emptiedWorkspace(scopeManifest: ManifestScope | undefined): boolean {
  return (['skill', 'rule', 'claudemd'] as const).every((kind) => Object.keys(scopeManifest?.[manifestKind(kind)] ?? {}).length === 0);
}

/**
 * Remove the cache the agent kept inside a workspace with no project config,
 * with the untracked `.gitignore` it wrote for it and the directories left
 * empty, once the teardown uninstalled every entry of the workspace (#915). A
 * cache an entry could not be removed from stays, hidden by that file, whose
 * line then stays too. False when the cache could not be deleted.
 */
async function removeWorkspaceCache(workspacePath: string): Promise<boolean> {
  const teamaiDir = path.join(workspacePath, '.teamai');
  const repoPath = await getResourceRepoPath('project', workspacePath);

  if (!repoPath.startsWith(teamaiDir + path.sep)) return true;
  const cache = path.dirname(repoPath);

  try {
    await remove(cache);
    const gitignore = await workspaceCacheGitignore(workspacePath, repoPath);

    // One the member committed is theirs now; one git cannot judge stays, with the record for the retry.
    if (gitignore && (await gitTracks(gitignore, 'entry')).kind !== 'tracked') {
      if (!await gitUntracked(gitignore, 'entry')) {
        log.warn(`Kept ${gitignore}: git could not say whether this repository tracks it.`);

        return false;
      }

      await remove(gitignore);
    }

    for (let dir = path.dirname(cache); dir.startsWith(teamaiDir); dir = path.dirname(dir)) {
      if ((await fse.readdir(dir)).length > 0) break;
      await fse.rmdir(dir);
    }

    return true;
  } catch (e) {
    log.warn(`Could not remove the local agent's cache in ${teamaiDir}: ${messageOf(e)}`);

    return false;
  }
}

/**
 * What an earlier run that disabled the source could not remove: agent hooks
 * (#993), or the `local-agent` block in an exclude file it records (#915).
 */
async function disabledSourceLeftovers(): Promise<boolean> {
  if (Object.keys(await loadAgentHookManifest()).length > 0) return true;

  if (await pathExists(getHermesA2aOwnerPath())) return true;
  const { hasRecordedOpenClawA2aControl } = await import('./openclaw-hooks.js');

  if (await hasRecordedOpenClawA2aControl()) return true;

  // A teardown keeps these only for what it could not remove.
  if (await pathExists(getModelManifestPath()) || await pathExists(getManifestPath())) return true;

  if (Object.keys(await readPluginState()).some((slug) => slug.startsWith(A2A_PLUGIN_PREFIX))) return true;

  for (const owner of [localAgentGitExcludeOwner(), credentialsGitExcludeOwner()]) {
    // A record that cannot be read may name blocks still in place.
    const files = await owner.record?.files().then((list) => list, () => null);

    if (files === null || (files?.length ?? 0) > 0) return true;
  }

  return false;
}

/**
 * Clear the HTTP source, preserving failed hook records for a retry, and the
 * record of exclude files still holding a teamai block (#915), so the next
 * `source remove-http` or `teamai uninstall` finds them. So do models files
 * and workspace caches `left` names: the manifests that name them stay.
 */
async function finishAgentHookTeardown(
  retry: string,
  left: {
    models: string[];
    caches: string[];
    entries?: string[];
    removing?: LocalAgentConfig;
    blocks?: string[];
    hermesHookLeft?: string;
    openClawHooksLeft?: string[];
  } = { models: [], caches: [] },
): Promise<'removed' | 'incomplete'> {
  const entries = left.entries ?? [];
  const blocks = [...new Set(left.blocks ?? [])];
  const hooksLeft = await removeAllAgentHooks();
  const home = getLocalAgentHome();
  const keep = new Set([path.basename(getConfigPath())]);
  const a2aLeft = Object.keys(await readPluginState()).some((slug) => slug.startsWith(A2A_PLUGIN_PREFIX));

  if (hooksLeft.length > 0) keep.add(path.basename(getAgentHookManifestPath()));

  if (left.hermesHookLeft || a2aLeft) keep.add(path.basename(getHermesA2aOwnerPath()));

  if (left.openClawHooksLeft?.length) {
    const { OPENCLAW_A2A_CONTROL_RECORD } = await import('./openclaw-hooks.js');

    keep.add(OPENCLAW_A2A_CONTROL_RECORD);
  }

  if (a2aLeft) keep.add(path.basename(getPluginStatePath()));

  if (left.models.length > 0) keep.add(path.basename(getModelManifestPath()));

  if (left.caches.length > 0 || entries.length > 0) keep.add(path.basename(getManifestPath()));
  const gitExcludeRecord = path.join(home, 'git-exclude.json');
  // A record that cannot be read may name blocks still in place: it stays.
  const recorded = await readFileIfExists(gitExcludeRecord).then((raw) => raw === null ? {} : parseJson(raw)).catch(() => null);

  // Only an empty object or array is a record with nothing left in it.
  if (!(recorded instanceof Object) || Object.keys(recorded).length > 0) keep.add(path.basename(gitExcludeRecord));
  const removing = a2aLeft || entries.length > 0 ? left.removing : undefined;
  await writeJsonAtomic(getConfigPath(), removing ? { disabled: true, removing } : { disabled: true });

  for (const entry of await fse.readdir(home)) {
    if (!keep.has(entry)) await remove(path.join(home, entry));
  }

  const held = [
    ...hooksLeft.length > 0 ? [`agent hooks ${hooksLeft.map((h) => `${h.slug} (${h.tool})`).join(', ')}`] : [],
    ...left.openClawHooksLeft?.length ? [`OpenClaw A2A control services in ${left.openClawHooksLeft.join(', ')}`] : [],
    ...left.hermesHookLeft ? [`the Hermes A2A startup hook in ${left.hermesHookLeft}`] : [],
    ...a2aLeft ? ['the ClawPro A2A plugin'] : [],
    ...left.models.length > 0 ? [`teamai's models in ${left.models.join(', ')}`] : [],
    ...left.caches.length > 0 ? [`the local agent's cache in ${left.caches.map((dir) => path.join(dir, '.teamai')).join(', ')}`] : [],
    ...entries.length > 0 ? [`the installs ${entries.join(', ')}`] : [],
    ...blocks.length > 0 ? [`teamai's git exclude blocks in ${blocks.join(', ')}`] : [],
  ];

  if (held.length > 0) {
    log.warn(`HTTP source disabled, but removal is incomplete: kept the record of ${held.join('; ')} `
      + `in ${home}, as they could not be removed. Fix the files named above, then run \`${retry}\` again.`);
    process.exitCode = 1;

    return 'incomplete';
  }

  log.success('HTTP source removed (resources uninstalled, config cleared).');

  return 'removed';
}

async function unbindKnotProject(cwd: string): Promise<void> {
  const workspace = await fs.promises.realpath(cwd);

  if (!await acquireLocalAgentLock(5_000)) throw new Error('The HTTP local agent is busy. Retry unbinding after it finishes.');

  try {
    const config = await loadLocalAgentConfig({ envFallback: false });

    if (!config || !a2aToken(config, 'knot')) throw new Error('Enroll Knot with a dedicated ClawPro access token first.');

    if (config.knotWorkspaceBinding && config.knotWorkspaceBinding.workspace !== workspace) {
      throw new Error(`The Knot device is bound to a different workspace (${config.knotWorkspaceBinding.workspace}). Run --unbind from that directory.`);
    }

    const agentId = config.knotRuntime?.agentId ?? process.env.CLAWPRO_A2A_KNOT_APPROVED_BOT_ID;
    const context: LocalAgentContext = { tool: 'knot', knotAgentId: agentId };
    const identity = buildAgentIdentityPayload(context);
    const tag = localAgentTag(context);
    const instanceId = deriveInstanceId('knot', identity.local_agent_id.toLowerCase());
    const scope = a2aPluginScope(config.endpoint, instanceId);

    delete config.knotWorkspaceBinding;
    await saveLocalAgentConfig(config);

    try {
      await localAgentFetch<{ instance_id?: string }>(config, tag, 'report', {
        method: 'POST',
        body: JSON.stringify({
          ...identity,
          host_name: os.hostname(),
          os: os.platform(),
          last_status: 'running',
          default_workspace: '',
          knot_agent_id: '',
        }),
        redirect: 'error',
      }, { tool: 'knot' });
    } catch (error) {
      log.warn(`Knot scope withdrawal report failed: ${redactSecrets(messageOf(error))}`);
    } finally {
      await removeA2aPluginsBeforeHandoff(config, A2A_PLUGIN_PREFIX + scope);
    }

    log.success(`Knot workspace unbound from project: ${workspace}`);
  } finally {
    await releaseLock(localAgentLockPath());
  }
}

async function bindKnotProject(cwd: string, projectId?: number): Promise<void> {
  const workspace = await fs.promises.realpath(cwd);

  if (!A2aRuntimePathSchema.safeParse(workspace).success
    || !await fs.promises.stat(workspace).then((info) => info.isDirectory()) || await isUserHomeDir(workspace)) {
    throw new Error('Knot A2A requires an explicit workspace directory (not HOME).');
  }

  if (!await acquireLocalAgentLock(5_000)) throw new Error('The HTTP local agent is busy. Retry binding after it finishes.');

  let shouldReportNow = false;

  try {
    const config = await loadLocalAgentConfig({ envFallback: false });

    if (!config || !a2aToken(config, 'knot')) throw new Error('Enroll Knot with a dedicated ClawPro access token first.');

    if (config.knotRuntime && config.knotRuntime.workspace !== workspace) {
      throw new Error('Use the registered Knot Bot workspace to bind its project.');
    }

    const projects = await fetchUserProjects(config, 'knot');

    if (projectId === undefined) {
      if (projects.length === 0) {
        log.info('No ClawPro projects are available to this Knot device.');
      } else {
        log.info('Available ClawPro projects for this Knot device:');

        for (const item of projects) log.info(`  [${item.id}] ${item.name}`);
        log.info('Run `teamai bind-project --agent knot --project-id <id>` from this workspace to bind, or `--unbind` to withdraw.');
      }

      if (config.knotWorkspaceBinding) {
        log.info(`Current Knot binding: project id=${config.knotWorkspaceBinding.projectId} (${config.knotWorkspaceBinding.workspace})`);
      }

      return;
    }

    const project = projects.find((item) => item.id === projectId);

    if (!project) throw new Error('The project is not available to the enrolled Knot device.');
    const existing = config.knotWorkspaceBinding;
    const knotAgentId = config.knotRuntime?.agentId ?? process.env.CLAWPRO_A2A_KNOT_APPROVED_BOT_ID;

    if (existing && (existing.workspace !== workspace || existing.projectId !== project.id)) {
      await removeA2aPluginsBeforeHandoff(config, A2A_PLUGIN_PREFIX + a2aPluginScope(config.endpoint, localA2aInstanceId('knot', knotAgentId)));
    }

    config.knotWorkspaceBinding = { workspace, projectId: project.id };
    await saveLocalAgentConfig(config);
    log.success(`Knot workspace bound to project: ${project.name} [id=${project.id}]`);
    shouldReportNow = config.knotRuntime?.workspace === workspace && canRunA2aControl(config, 'knot');
  } finally {
    await releaseLock(localAgentLockPath());
  }

  if (shouldReportNow) {
    await runKnotA2aControl(workspace, true);
  }
}

export async function bindCurrentProject(options?: { projectId?: number; skip?: boolean; unbind?: boolean; cwd?: string; agent?: 'knot' }): Promise<void> {
  if (options?.agent === 'knot') {
    if (options.skip) throw new Error('Use `--unbind` to withdraw a Knot workspace binding, or specify `--project-id <id>`.');

    if (options.unbind) {
      if (options.projectId !== undefined) throw new Error('Do not combine `--unbind` with `--project-id`.');
      await unbindKnotProject(options.cwd ?? process.cwd());

      return;
    }

    await bindKnotProject(options.cwd ?? process.cwd(), options.projectId);

    return;
  }

  if (options?.unbind) {
    throw new Error('--unbind is only supported with --agent knot.');
  }

  const workspacePath = await resolveWorkspacePath(options?.cwd ?? process.cwd());

  if (!workspacePath) {
    throw new Error('Cannot resolve current workspace path.');
  }

  if (options?.skip) {
    const config = await loadLocalAgentConfig();

    if (!config) {
      throw new Error('Local agent not initialized. Run `teamai init --http` first.');
    }

    // Skip the whole project (main checkout + all its worktrees), not just this
    // one checkout, so sibling worktrees are not re-prompted.
    await persistWorkspaceBinding(config, options?.cwd ?? process.cwd(), workspacePath, 0, '__skipped__');
    log.info('Skipped binding; this workspace will not be prompted again.');

    return;
  }

  // Running bind-project in a workspace enrolls it. Keep any existing entry
  // (a bound project or a skip); otherwise record it as pending a project.
  const config = await loadLocalAgentConfig();

  if (!config) {
    throw new Error('Local agent not initialized. Run `teamai init --http` first.');
  }

  const cwd = options?.cwd ?? process.cwd();

  if (!config.workspaceBindings[workspacePath] && !await inheritWorktreeBinding(config, cwd, workspacePath)) {
    await persistWorkspaceBinding(config, cwd, workspacePath, 0, PENDING_BINDING_NAME);
    log.info(`Workspace enrolled for local-agent sync: ${workspacePath}`);
  }

  const binding = await bindWorkspaceToProject(workspacePath, options?.projectId);

  if (!binding) {
    log.info('No project bound.');
  }
}

// ─── Delivered model settings ────────────────────────────────────────────────

export interface ModelDeliveryEntry {
  provider: string;
  model_id: string;
  name?: string;
  source: 'enterprise';
}


/** A stable key order, so a reformatted but unchanged entry keeps its hash. */
function stableJson(value: JsonValue): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;

  if (value instanceof Object) {
    const entries = Object.entries(value).sort(([left], [right]) => left.localeCompare(right));

    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${stableJson(item)}`).join(',')}}`;
  }

  return JSON.stringify(value) ?? 'null';
}

type ModelDeliveryValue = JsonObject | z.infer<typeof OpenclawModelSchema> | z.infer<typeof HermesModelSchema> | z.infer<typeof DshModelSchema> | GrokModel;

/** sha256 over a model entry or provider's stable JSON form. */
function modelHash(value: ModelDeliveryValue): string {
  return contentHash(stableJson(JsonValueSchema.parse(value)));
}

/** A member changed provider metadata when an extra key appears or an authored value differs. */
function authoredFieldsIntact(fields: ModelDeliveryValue, keys: readonly string[], recordedHash: string | undefined): boolean {
  if (recordedHash === undefined) return false;

  const names = Object.keys(fields);

  return names.length === keys.length
    && names.every((name) => keys.includes(name))
    && modelHash(fields) === recordedHash;
}

/** A YAML/JSON value that is an object, or nothing; also narrows the value for its callers. */
function jsonObjectOf(value: JsonValue | undefined): JsonObject | undefined {
  if (value === undefined) return undefined;

  const parsed = JsonObjectSchema.safeParse(value);

  return parsed.success ? parsed.data : undefined;
}

// ─── the delivered batch ─────────────────────────────────────────────────────

/** Conflict boundaries the HTTP parser cannot know: map keys reserved by the runtime, and one delivery's shared proxy. */
function checkModels(models: readonly DeliveredModel[]): void {
  for (const model of models) {
    if (model.model_id === '__proto__' || model.model_id === 'prototype' || model.model_id === 'constructor') {
      throw new Error(`apply_model_config: reserved model_id "${model.model_id}"`);
    }
  }

  const [first] = models;

  if (first === undefined) return;

  const base = providerBaseUrl(first.base_url);

  for (const model of models) {
    if (providerBaseUrl(model.base_url) !== base || model.api_key !== first.api_key) {
      throw new Error('apply_model_config: candidate models in one delivery must share one proxy URL and API key');
    }
  }
}

/** Declared modalities only; a modality this client does not know is not invented. */
function declaredInput(model: DeliveredModel): string[] | undefined {
  if (model.input_types === undefined) return undefined;

  const known = model.input_types.filter((value) => value === 'text' || value === 'image');

  return known.length > 0 ? [...new Set(known)] : undefined;
}

/** The API base a Chat Completions client appends its endpoint to. */
function providerBaseUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, '');
  const endpoint = '/chat/completions';

  return trimmed.toLowerCase().endsWith(endpoint) ? trimmed.slice(0, -endpoint.length).replace(/\/+$/, '') : trimmed;
}

function failModelFile(file: string, message: string): Error {
  return new Error(`apply_model_config: ${message} in ${file}; the file is left unchanged`);
}

function conflictModelFile(file: string, provider: string, detail: string): Error {
  return new Error(
    `apply_model_config: the provider "${provider}" in ${file} already has ${detail}; `
    + 'teamai does not overwrite it',
  );
}

// ─── transaction ─────────────────────────────────────────────────────────────

interface PlannedWrite {
  file: string;
  /** The bytes before this reconcile, or null when the file did not exist. */
  original: string | null;
  originalMode: number | null;
  /** The new bytes, or null to delete a file this module created. */
  next: string | null;
  /** Restrictive permissions for a file that holds a credential. */
  private?: boolean;
}

interface FileSnapshot {
  content: string | null;
  mode: number | null;
}

async function fileSnapshot(file: string): Promise<FileSnapshot> {
  try {
    const [content, stat] = await Promise.all([readRegularFile(file, 'utf8'), fs.promises.stat(file)]);

    return { content, mode: stat.mode & 0o777 };
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return { content: null, mode: null };
    throw error;
  }
}

async function planWrite(file: string, next: string | null, isPrivate = false): Promise<PlannedWrite> {
  const { content, mode } = await fileSnapshot(file);

  return { file, original: content, originalMode: mode, next, private: isPrivate };
}

async function restoreModelWrites(writes: readonly PlannedWrite[]): Promise<string[]> {
  const failed: string[] = [];

  for (const write of writes.toReversed()) {
    try {
      if (write.original === null) await fs.promises.rm(write.file, { force: true });
      else await writeFileAtomic(write.file, write.original, { mode: write.originalMode ?? undefined });
    } catch (error) {
      failed.push(`${write.file}: ${messageOf(error)}`);
    }
  }

  return failed;
}

async function commitWrites(writes: PlannedWrite[], record: ModelDeliveryRecord, commit?: ModelDeliveryCommit): Promise<void> {
  const applied: PlannedWrite[] = [];

  try {
    for (const write of writes) {
      if (write.next === null) await fs.promises.rm(write.file, { force: true });
      else await writeFileAtomic(write.file, write.next, write.private ? { mode: 0o600 } : undefined);

      applied.push(write);
    }

    if (commit) await commit(record);
  } catch (error) {
    const unrestored = await restoreModelWrites(applied);

    throw new Error(
      unrestored.length === 0
        ? `${messageOf(error)}. The model files were restored.`
        : `${messageOf(error)}. These files could not be restored: ${unrestored.join('; ')}`,
      { cause: error },
    );
  }
}

// ─── OpenClaw: openclaw.json models.providers.<teamai> ────────────────────────

const OpenclawModelSchema = z.object({
  id: z.string(),
  name: z.string().optional(),
  contextWindow: z.number().optional(),
  maxTokens: z.number().optional(),
  input: z.array(z.string()).optional(),
}).catchall(JsonValueSchema);

const OpenclawProviderSchema = z.object({
  api: z.string().optional(),
  baseUrl: z.string().optional(),
  apiKey: z.string().optional(),
  models: z.array(OpenclawModelSchema).optional(),
}).catchall(JsonValueSchema);

const OpenclawModelsSchema = z.object({
  providers: z.record(z.string(), OpenclawProviderSchema).optional(),
}).catchall(JsonValueSchema);

const OpenclawDocumentSchema = z.object({
  models: OpenclawModelsSchema.optional(),
}).catchall(JsonValueSchema);

type OpenclawDocument = z.infer<typeof OpenclawDocumentSchema>;

type OpenclawProvider = z.infer<typeof OpenclawProviderSchema>;

type OpenclawModel = z.infer<typeof OpenclawModelSchema>;

interface OpenclawRead {
  document: OpenclawDocument;
  text: string;
}

function readOpenclaw(file: string, raw: string | null): OpenclawRead {
  if (raw === null || raw.trim() === '') return { document: {}, text: '{}\n' };

  let parsed: JsonValue;

  try {
    parsed = parseJsonAs(raw, 'jsonc');
  } catch (error) {
    try {
      parseJsonAs(raw, 'json5');
    } catch {
      throw failModelFile(file, `it does not parse as JSON or JSON with comments (${messageOf(error)})`);
    }

    // JSON5 allows unquoted keys and single quotes, which the comment-preserving
    // editor cannot rewrite without reprinting the member's whole file.
    throw failModelFile(file, 'it uses JSON5 syntax outside JSON with comments, which cannot be edited while keeping its text');
  }

  try {
    return { document: OpenclawDocumentSchema.parse(parsed), text: raw };
  } catch (error) {
    throw failModelFile(file, `it does not have the expected OpenClaw model shape (${messageOf(error)})`);
  }
}

function openclawModels(provider: OpenclawProvider | undefined, file: string): Map<string, OpenclawModel> {
  const byId = new Map<string, OpenclawModel>();

  for (const model of provider?.models ?? []) {
    if (model.id === '') throw failModelFile(file, 'a model entry has an empty id');

    if (byId.has(model.id)) throw failModelFile(file, `model "${model.id}" appears more than once`);

    byId.set(model.id, model);
  }

  return byId;
}

function openclawEntry(model: DeliveredModel): JsonObject {
  const entry: JsonObject = { id: model.model_id, name: model.name };
  const input = declaredInput(model);

  if (model.context_window !== undefined) entry.contextWindow = model.context_window;

  if (model.max_tokens !== undefined) entry.maxTokens = model.max_tokens;

  if (input !== undefined) entry.input = input;

  return entry;
}

interface ReconcileContext {
  file: string;
  models: readonly DeliveredModel[];
  /** Managed entries are removed from this file (a full snapshot or a moved root). */
  cleanupOnly: boolean;
  fullSnapshot: boolean;
  previousEntries: EntryRecord;
  /** The record this module persisted for the file; absent means the container is unowned. */
  previousRecord: FileRecord | undefined;
}

interface Plan {
  write: PlannedWrite | null;
  record?: FileRecord;
  /** A cleanup left models or metadata in the managed provider, whose DSH credential must stay. */
  retainsProvider?: boolean;
}

async function planOpenclaw(context: ReconcileContext): Promise<Plan> {
  const { file } = context;
  const raw = await readFileSafe(file);
  const read = readOpenclaw(file, raw);
  const provider = read.document.models?.providers?.[MANAGED_PROVIDER];
  const byId = openclawModels(provider, file);
  const desired = context.cleanupOnly ? [] : context.models;
  const desiredIds = new Set(desired.map((model) => model.model_id));
  const expectedBase = desired[0] ? providerBaseUrl(desired[0].base_url) : undefined;
  const expectedKey = desired[0]?.api_key;
  const previous = context.previousEntries;
  const providerFields: JsonObject = provider === undefined ? {} : { ...JsonObjectSchema.parse(provider) };

  delete providerFields.models;

  // A provider teamai wrote stays replaceable: a team that rotates its key or endpoint must not leave the member on
  // the old one. The record's container hash is what proves teamai wrote those fields, so a member's edit to them
  // still stops the rewrite.
  const teamaiProvider = provider !== undefined
    && authoredFieldsIntact(providerFields, OPENCLAW_CONTAINER_KEYS, context.previousRecord?.containerHash);

  if (provider && desired.length > 0 && !teamaiProvider) {
    if (provider.api !== undefined && provider.api !== 'openai-completions') {
      throw conflictModelFile(file, MANAGED_PROVIDER, `api "${provider.api}"`);
    }

    if (provider.baseUrl !== undefined && providerBaseUrl(provider.baseUrl) !== expectedBase) {
      throw conflictModelFile(file, MANAGED_PROVIDER, 'a different base URL');
    }

    if (provider.apiKey !== undefined && provider.apiKey !== expectedKey) {
      throw conflictModelFile(file, MANAGED_PROVIDER, 'a different API key');
    }
  }

  const nextEntries: EntryRecord = {};
  const kept: JsonValue[] = [];
  const managed = new Map<string, JsonObject>();
  let removedManaged = false;

  for (const [id, model] of byId) {
    const prior = previous[id];
    const isManaged = prior !== undefined && modelHash(model) === prior.hash;

    if (isManaged) {
      if (desired.length === 0 || (context.fullSnapshot && !desiredIds.has(id))) {
        removedManaged = true;
        continue;
      }

      kept.push(JsonValueSchema.parse(model));
      nextEntries[id] = prior;
      continue;
    }

    if (desiredIds.has(id)) {
      const wanted = desired.find((candidate) => candidate.model_id === id);

      if (wanted === undefined) throw conflictModelFile(file, MANAGED_PROVIDER, `a model "${id}" this delivery does not manage`);
      const entry = openclawEntry(wanted);

      if (!isDeepStrictEqual(model, entry)) throw conflictModelFile(file, MANAGED_PROVIDER, `a model "${id}" this delivery does not manage`);

      nextEntries[id] = { provider: wanted.provider, name: wanted.name, hash: modelHash(entry) };
      kept.push(JsonValueSchema.parse(model));
      continue;
    }

    kept.push(JsonValueSchema.parse(model));
  }

  for (const model of desired) {
    const entry = openclawEntry(model);

    if (!byId.has(model.model_id)) kept.push(entry);

    managed.set(model.model_id, entry);
    nextEntries[model.model_id] = { provider: model.provider, name: model.name, hash: modelHash(entry) };
  }

  const nextModels = kept.map((value) => {
    const id = jsonObjectOf(value)?.id;

    return id === undefined ? value : managed.get(String(id)) ?? value;
  });

  if (desired.length === 0 && !removedManaged) return { write: null };

  const nextProviders: Record<string, JsonObject> = {};

  for (const [key, value] of Object.entries(read.document.models?.providers ?? {})) {
    const parsed = JsonObjectSchema.parse(value);

    nextProviders[key] = parsed;
  }

  if (nextModels.length === 0 && provider !== undefined) {
    const fields: JsonObject = { ...JsonObjectSchema.parse(provider) };

    delete fields.models;

    if (authoredFieldsIntact(fields, OPENCLAW_CONTAINER_KEYS, context.previousRecord?.containerHash)) {
      delete nextProviders[MANAGED_PROVIDER];
    } else {
      nextProviders[MANAGED_PROVIDER] = { ...JsonObjectSchema.parse(provider), models: [] };
    }
  } else if (nextModels.length > 0) {
    nextProviders[MANAGED_PROVIDER] = desired.length > 0
      ? {
        ...JsonObjectSchema.parse(provider ?? {}),
        baseUrl: expectedBase ?? '',
        apiKey: expectedKey ?? '',
        api: 'openai-completions',
        models: nextModels,
      }
      : { ...JsonObjectSchema.parse(provider ?? {}), models: nextModels };
  }

  const nextModelsNode: JsonObject = {
    ...JsonObjectSchema.parse(read.document.models ?? {}),
    providers: nextProviders,
  };

  const nextDocument: JsonObject = { ...JsonObjectSchema.parse(read.document), models: nextModelsNode };
  let nextText: string | null = editJsonText(read.text, nextDocument);

  if (nextText === read.text) nextText = null;

  return {
    write: nextText === null ? null : await planWrite(file, nextText),
    record: Object.keys(nextEntries).length > 0
      ? {
        agent: 'openclaw',
        provider: MANAGED_PROVIDER,
        entries: nextEntries,
        containerHash: modelHash({ baseUrl: expectedBase ?? '', apiKey: expectedKey ?? '', api: 'openai-completions' }),
      }
      : undefined,
  };
}

// ─── Hermes: config.yaml providers.<teamai> ──────────────────────────────────

const HermesModelSchema = z.object({
  context_length: z.number().optional(),
}).catchall(JsonValueSchema);

const HermesProviderSchema = z.object({
  api: z.string().optional(),
  base_url: z.string().optional(),
  url: z.string().optional(),
  api_key: z.string().optional(),
  key_env: z.string().optional(),
  api_key_env: z.string().optional(),
  transport: z.string().optional(),
  api_mode: z.string().optional(),
  discover_models: z.boolean().optional(),
  models: z.record(z.string(), HermesModelSchema).optional(),
}).catchall(JsonValueSchema);

const HermesDocumentSchema = z.object({
  providers: z.record(z.string(), HermesProviderSchema).optional(),
}).catchall(JsonValueSchema);

type HermesDocument = z.infer<typeof HermesDocumentSchema>;

type HermesProvider = z.infer<typeof HermesProviderSchema>;

function hermesEntry(model: DeliveredModel): JsonObject {
  const entry: JsonObject = {};

  if (model.context_window !== undefined) entry.context_length = model.context_window;

  return entry;
}

function hermesEffectiveUrl(provider: HermesProvider): string | undefined {
  for (const value of [provider.api, provider.base_url, provider.url]) {
    if (value !== undefined && value.trim() !== '') return providerBaseUrl(value);
  }

  return undefined;
}

function readHermes(file: string, raw: string | null): HermesDocument {
  if (raw === null || raw.trim() === '') return {};

  try {
    return HermesDocumentSchema.parse(parseYaml(raw));
  } catch (error) {
    throw failModelFile(file, `it does not parse as YAML (${messageOf(error)})`);
  }
}

async function writeHermes(file: string, raw: string | null, providers: Record<string, JsonObject>): Promise<PlannedWrite | null> {
  const doc = raw === null || raw.trim() === '' ? new YAML.Document({}) : YAML.parseDocument(raw);

  if (doc.errors.length > 0) throw failModelFile(file, `it does not parse as YAML (${doc.errors[0]?.message ?? 'unknown error'})`);

  if (providers[MANAGED_PROVIDER] === undefined) doc.deleteIn(['providers', MANAGED_PROVIDER]);
  else doc.setIn(['providers', MANAGED_PROVIDER], doc.createNode(providers[MANAGED_PROVIDER]));

  const next = doc.toString();

  return next === raw ? null : planWrite(file, next);
}

async function planHermes(context: ReconcileContext): Promise<Plan> {
  const { file } = context;
  const raw = await readFileSafe(file);
  const document = readHermes(file, raw);
  const provider = document.providers?.[MANAGED_PROVIDER];
  const existingModels = provider?.models ?? {};
  const desired = context.cleanupOnly ? [] : context.models;
  const desiredIds = new Set(desired.map((model) => model.model_id));
  const expectedBase = desired[0] ? providerBaseUrl(desired[0].base_url) : undefined;
  const expectedKey = desired[0]?.api_key;

  const previous = context.previousEntries;
  const providerFields: JsonObject = provider === undefined ? {} : { ...JsonObjectSchema.parse(provider) };

  delete providerFields.models;

  // A provider teamai wrote stays replaceable, as for OpenClaw: the record's container hash proves it, so a member's
  // edit to the URL or key still stops the rewrite.
  const teamaiProvider = provider !== undefined
    && authoredFieldsIntact(providerFields, HERMES_CONTAINER_KEYS, context.previousRecord?.containerHash);

  if (provider && desired.length > 0) {
    const url = hermesEffectiveUrl(provider);

    if (!teamaiProvider && url !== undefined && url !== expectedBase) throw conflictModelFile(file, MANAGED_PROVIDER, 'a different base URL');

    if (provider.key_env !== undefined || provider.api_key_env !== undefined) {
      throw conflictModelFile(file, MANAGED_PROVIDER, 'a key_env credential');
    }

    if (!teamaiProvider && provider.api_key !== undefined && provider.api_key !== expectedKey) {
      throw conflictModelFile(file, MANAGED_PROVIDER, 'a different API key');
    }

    const transport = provider.transport ?? provider.api_mode;

    if (transport !== undefined && transport !== 'chat_completions') {
      throw conflictModelFile(file, MANAGED_PROVIDER, `transport "${transport}"`);
    }

    if (provider.discover_models === true) throw conflictModelFile(file, MANAGED_PROVIDER, 'model discovery enabled');
  }

  const nextEntries: EntryRecord = {};
  const keptModels: Record<string, JsonObject> = {};
  let removedManaged = false;

  for (const [id, model] of Object.entries(existingModels)) {
    const prior = previous[id];
    const isManaged = prior !== undefined && modelHash(model) === prior.hash;

    if (isManaged && (desired.length === 0 || (context.fullSnapshot && !desiredIds.has(id)))) {
      removedManaged = true;
      continue;
    }

    if (!isManaged && desiredIds.has(id)) {
      const wanted = desired.find((candidate) => candidate.model_id === id);

      if (wanted === undefined) throw conflictModelFile(file, MANAGED_PROVIDER, `a model "${id}" this delivery does not manage`);
      const entry = hermesEntry(wanted);

      if (!isDeepStrictEqual(model, entry)) throw conflictModelFile(file, MANAGED_PROVIDER, `a model "${id}" this delivery does not manage`);

      nextEntries[id] = { provider: wanted.provider, name: wanted.name, hash: modelHash(entry) };
      keptModels[id] = JsonObjectSchema.parse(model);
      continue;
    }

    if (isManaged) nextEntries[id] = prior;

    keptModels[id] = JsonObjectSchema.parse(model);
  }

  for (const model of desired) {
    const entry = hermesEntry(model);

    keptModels[model.model_id] = entry;
    nextEntries[model.model_id] = { provider: model.provider, name: model.name, hash: modelHash(entry) };
  }

  const nextProviders: Record<string, JsonObject> = {};

  for (const [key, value] of Object.entries(document.providers ?? {})) {
    nextProviders[key] = JsonObjectSchema.parse(value);
  }

  if (desired.length > 0) {
    nextProviders[MANAGED_PROVIDER] = {
      ...JsonObjectSchema.parse(provider ?? {}),
      api: expectedBase ?? '',
      api_key: expectedKey ?? '',
      transport: 'chat_completions',
      discover_models: false,
      models: keptModels,
    };
  } else if (removedManaged && provider !== undefined) {
    const fields: JsonObject = { ...JsonObjectSchema.parse(provider) };

    delete fields.models;

    if (Object.keys(keptModels).length === 0
      && authoredFieldsIntact(fields, HERMES_CONTAINER_KEYS, context.previousRecord?.containerHash)) {
      delete nextProviders[MANAGED_PROVIDER];
    } else {
      nextProviders[MANAGED_PROVIDER] = { ...JsonObjectSchema.parse(provider), models: keptModels };
    }
  }

  const write = desired.length > 0 || removedManaged ? await writeHermes(file, raw, nextProviders) : null;

  return {
    write,
    record: Object.keys(nextEntries).length > 0
      ? {
        agent: 'hermes',
        provider: MANAGED_PROVIDER,
        entries: nextEntries,
        containerHash: modelHash({
          api: expectedBase ?? '',
          api_key: expectedKey ?? '',
          transport: 'chat_completions',
          discover_models: false,
        }),
      }
      : undefined,
  };
}

// ─── DeepSeek Harness: profiles/<name>/cordis.patch.yml ──────────────────────

const DshModelSchema = z.object({
  id: z.string(),
  name: z.string().optional(),
  contextWindow: z.number().optional(),
  maxTokens: z.number().optional(),
  input: z.array(z.string()).optional(),
}).catchall(JsonValueSchema);

const DshProviderSchema = z.object({
  apiKeyEnv: z.string().optional(),
  api: z.string().optional(),
  baseURL: z.string().optional(),
  models: z.array(DshModelSchema).optional(),
}).catchall(JsonValueSchema);

const DshLlmConfigSchema = z.object({
  providers: z.record(z.string(), DshProviderSchema).optional(),
}).catchall(JsonValueSchema);

const DshRowSchema = z.object({
  id: z.string().optional(),
  name: z.string().optional(),
  insert: z.array(JsonValueSchema).optional(),
  config: JsonValueSchema.optional(),
}).catchall(JsonValueSchema);

const DshPatchSchema = z.array(DshRowSchema);

type DshRow = z.infer<typeof DshRowSchema>;

type DshConfig = z.infer<typeof DshLlmConfigSchema>;

interface DeclaredPatchRow {
  id?: string;
  name?: string;
  config?: JsonValue;
  insert?: DeclaredPatchRow[];
}

interface LlmDeclaration {
  config?: JsonValue;
  inserted: boolean;
}

const DeclaredPatchRowSchema: z.ZodType<DeclaredPatchRow> = z.lazy(() => z.object({
  id: z.string().optional(),
  name: z.string().optional(),
  config: JsonValueSchema.optional(),
  insert: z.array(DeclaredPatchRowSchema).optional(),
}));

const DeclaredPatchListSchema = z.array(DeclaredPatchRowSchema);

const ProfileManifestSchema = z.object({
  dsh: z.object({
    profile: z.object({ bundles: z.array(z.string()).optional() }).optional(),
  }).optional(),
}).catchall(JsonValueSchema);

const BundleManifestSchema = z.object({
  dsh: z.object({
    bundle: z.object({ patch: z.union([z.string(), z.array(z.string())]).optional() }).optional(),
  }).optional(),
}).catchall(JsonValueSchema);

function llmDeclarations(row: DeclaredPatchRow, inserted = false): LlmDeclaration[] {
  const declarations: LlmDeclaration[] = [];

  if (row.id === DSH_LLM_ROW_ID || row.name === DSH_LLM_ROW_NAME) declarations.push({ config: row.config, inserted });

  for (const child of row.insert ?? []) declarations.push(...llmDeclarations(child, true));

  return declarations;
}

function declaresLlmRow(row: DeclaredPatchRow): boolean {
  return llmDeclarations(row).length > 0;
}

async function readDeclaredPatch(file: string): Promise<DeclaredPatchRow[] | null> {
  let raw: string | null;

  try {
    raw = await readFileSafe(file);
  } catch {
    return null;
  }

  if (raw === null) return null;

  try {
    return DeclaredPatchListSchema.parse(parseYaml(raw));
  } catch {
    return null;
  }
}

async function patchDeclaresLlm(file: string): Promise<boolean> {
  const rows = await readDeclaredPatch(file);

  return rows !== null && rows.some(declaresLlmRow);
}

function bundlePatchFiles(packageDir: string, manifest: z.infer<typeof BundleManifestSchema>): string[] {
  const patch = manifest.dsh?.bundle?.patch;
  const files = patch === undefined ? [] : Array.isArray(patch) ? patch : [patch];

  return files.map((file) => path.resolve(packageDir, file));
}

/** A profile's declared bundle order, or null when its manifest is missing or unreadable. */
async function profileBundles(profileDir: string): Promise<string[] | null> {
  let raw: string;

  try {
    raw = await readRegularFile(path.join(profileDir, 'package.json'), 'utf8');
  } catch {
    return null;
  }

  try {
    return ProfileManifestSchema.parse(JSON.parse(raw)).dsh?.profile?.bundles ?? [];
  } catch {
    return null;
  }
}

/** One resolvable bundle's patch files, in the order that bundle applies them. */
async function bundlePatchPaths(bundle: string, profilesDir: string, profileDir: string): Promise<string[]> {
  const dirs = path.isAbsolute(bundle)
    ? [bundle]
    : [path.join(profilesDir, 'node_modules', bundle), path.join(profileDir, 'node_modules', bundle)];

  for (const dir of dirs) {
    let raw: string;

    try {
      raw = await readRegularFile(path.join(dir, 'package.json'), 'utf8');
    } catch {
      continue;
    }

    try {
      return bundlePatchFiles(dir, BundleManifestSchema.parse(JSON.parse(raw)));
    } catch {
      return [];
    }
  }

  return [];
}

/** Whether an installed bundle package's own patch list declares the llm-pi-ai row. */
async function bundleDeclaresLlm(bundle: string, profilesDir: string, profileDir: string): Promise<boolean> {
  const files = await bundlePatchPaths(bundle, profilesDir, profileDir);

  for (const file of files) {
    if (await patchDeclaresLlm(file)) return true;
  }

  return false;
}

/**
 * The llm-pi-ai config inherited from the profile's bundle layers: bundle
 * order, then patch order, with a later wholesale-replacing config winning.
 */
async function inheritedLlmConfig(
  bundles: readonly string[],
  profilesDir: string,
  profileDir: string,
): Promise<JsonValue | undefined> {
  let inherited: JsonValue | undefined;

  for (const bundle of bundles) {
    for (const file of await bundlePatchPaths(bundle, profilesDir, profileDir)) {
      const rows = await readDeclaredPatch(file);

      if (rows === null) continue;

      for (const row of rows) {
        for (const declaration of llmDeclarations(row)) {
          if (declaration.config !== undefined) inherited = declaration.config;
        }
      }
    }
  }

  return inherited;
}

/**
 * A home-level `$DSH_HOME/cordis.patch.yml` llm-pi-ai entry applies after the
 * profile and replaces its config wholesale, so delivered candidates would be
 * unavailable. An inserted entry is equally unsafe to target.
 */
async function dshHomeOverride(root: string): Promise<string | null> {
  const file = path.join(root, 'cordis.patch.yml');
  const rows = await readDeclaredPatch(file);

  if (rows === null) return null;

  for (const row of rows) {
    for (const declaration of llmDeclarations(row)) {
      if (declaration.inserted || declaration.config !== undefined) return file;
    }
  }

  return null;
}

/**
 * The initialized profiles whose composition provides the llm-pi-ai row:
 * the base bundle (which declares it), the profile's own explicit patch row,
 * or an installed bundle whose patch declares the row. SDK-only profiles with
 * no such row are excluded; no profile is created.
 */
async function dshProfilePatches(root: string): Promise<string[]> {
  const profilesDir = path.join(root, 'profiles');
  let names: string[];

  try {
    names = (await fs.promises.readdir(profilesDir, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return [];
    throw error;
  }

  const files: string[] = [];

  for (const name of names.sort()) {
    const profileDir = path.join(profilesDir, name);
    const bundles = await profileBundles(profileDir);

    if (bundles === null) continue;

    const patch = path.join(profileDir, 'cordis.patch.yml');
    let eligible = bundles.includes(DSH_BASE_BUNDLE) || await patchDeclaresLlm(patch);

    for (const bundle of eligible ? [] : bundles) {
      if (await bundleDeclaresLlm(bundle, profilesDir, profileDir)) {
        eligible = true;
        break;
      }
    }

    if (eligible) files.push(patch);
  }

  return files;
}

function dshEntry(model: DeliveredModel): JsonObject {
  const entry: JsonObject = { id: model.model_id, name: model.name };
  const input = declaredInput(model);

  if (model.context_window !== undefined) entry.contextWindow = model.context_window;

  if (model.max_tokens !== undefined) entry.maxTokens = model.max_tokens;

  if (input !== undefined) entry.input = input;

  return entry;
}

function readDshPatch(file: string, raw: string | null): DshRow[] {
  if (raw === null || raw.trim() === '') return [];

  try {
    return DshPatchSchema.parse(parseYaml(raw));
  } catch (error) {
    throw failModelFile(file, `it does not parse as YAML (${messageOf(error)})`);
  }
}

interface NestedLlm {
  path: (string | number)[];
  row: DshRow;
}

function nestedLlm(row: DshRow, base: (string | number)[]): NestedLlm | undefined {
  const inserts = row.insert ?? [];

  for (let at = 0; at < inserts.length; at++) {
    let candidate: DshRow;

    try {
      candidate = DshRowSchema.parse(inserts[at]);
    } catch {
      continue;
    }

    const nodePath = [...base, 'insert', at];

    if (candidate.id === DSH_LLM_ROW_ID || candidate.name === DSH_LLM_ROW_NAME) return { path: nodePath, row: candidate };

    const deeper = nestedLlm(candidate, nodePath);

    if (deeper) return deeper;
  }

  return undefined;
}

function findNestedLlm(rows: DshRow[]): NestedLlm | undefined {
  for (let at = 0; at < rows.length; at++) {
    const found = nestedLlm(rows[at], [at]);

    if (found) return found;
  }

  return undefined;
}

function dshConfig(file: string, config: JsonValue | undefined): DshConfig {
  try {
    return DshLlmConfigSchema.parse(config ?? {});
  } catch (error) {
    throw failModelFile(file, `its llm-pi-ai config does not have the expected shape (${messageOf(error)})`);
  }
}

type DshEdit =
  | { kind: 'append-row'; row: JsonObject }
  | { kind: 'set-provider'; path: (string | number)[]; provider: JsonObject }
  | { kind: 'set-config'; path: (string | number)[]; config: JsonObject }
  | { kind: 'clear-provider'; path: (string | number)[]; remainingProviders: number; dropConfig: boolean; dropRow: boolean };

async function writeDsh(file: string, raw: string | null, edit: DshEdit): Promise<PlannedWrite | null> {
  const doc = raw === null || raw.trim() === '' ? new YAML.Document([]) : YAML.parseDocument(raw);

  if (doc.errors.length > 0) throw failModelFile(file, `it does not parse as YAML (${doc.errors[0]?.message ?? 'unknown error'})`);

  switch (edit.kind) {
    case 'append-row':
      doc.add(doc.createNode(edit.row));
      break;
    case 'set-provider':
      doc.setIn([...edit.path, 'config', 'providers', MANAGED_PROVIDER], doc.createNode(edit.provider));
      break;
    case 'set-config':
      doc.setIn([...edit.path, 'config'], doc.createNode(edit.config));
      break;
    case 'clear-provider':
      doc.deleteIn([...edit.path, 'config', 'providers', MANAGED_PROVIDER]);

      if (edit.remainingProviders === 0) doc.deleteIn([...edit.path, 'config', 'providers']);

      if (edit.dropConfig) doc.deleteIn([...edit.path, 'config']);

      if (edit.dropRow) doc.deleteIn(edit.path);
      break;
  }

  const next = doc.toString();

  return next === raw ? null : planWrite(file, next);
}

async function planDsh(context: ReconcileContext): Promise<Plan> {
  const { file } = context;
  const raw = await readFileSafe(file);
  const rows = readDshPatch(file, raw);
  const topIndex = rows.findLastIndex((row) => row.id === DSH_LLM_ROW_ID && row.insert === undefined);
  const nested = topIndex === -1 ? findNestedLlm(rows) : undefined;
  const targetRow = topIndex === -1 ? nested?.row : rows[topIndex];
  const targetPath: (string | number)[] | undefined = topIndex === -1 ? nested?.path : [topIndex];
  const desired = context.cleanupOnly ? [] : context.models;
  const desiredModelIds = new Set(desired.map((model) => model.model_id));

  if (targetRow === undefined && desired.length === 0) return { write: null };

  const profileDir = path.dirname(file);
  const bundles = await profileBundles(profileDir) ?? [];
  const inherited = await inheritedLlmConfig(bundles, path.dirname(profileDir), profileDir);

  const rowConfig = targetRow === undefined
    ? inherited
    : targetRow.config ?? (topIndex === -1 ? undefined : inherited);

  const base = dshConfig(file, rowConfig);
  const providers = base.providers ?? {};
  const provider = providers[MANAGED_PROVIDER];
  const expectedBase = desired[0] ? providerBaseUrl(desired[0].base_url) : undefined;

  const dshFields: JsonObject = provider === undefined ? {} : { ...JsonObjectSchema.parse(provider) };

  delete dshFields.models;

  // As for OpenClaw and Hermes: a container teamai wrote is replaceable, so a rotated endpoint reaches the member.
  const teamaiProvider = provider !== undefined
    && authoredFieldsIntact(dshFields, DSH_CONTAINER_KEYS, context.previousRecord?.containerHash);

  if (provider && desired.length > 0) {
    if (!teamaiProvider && provider.baseURL !== undefined && providerBaseUrl(provider.baseURL) !== expectedBase) {
      throw conflictModelFile(file, MANAGED_PROVIDER, 'a different baseURL');
    }

    if (provider.api !== undefined && provider.api !== 'openai-completions') {
      throw conflictModelFile(file, MANAGED_PROVIDER, `api "${provider.api}"`);
    }

    if (provider.apiKeyEnv !== undefined && provider.apiKeyEnv !== DSH_CREDENTIAL_REF) {
      throw conflictModelFile(file, MANAGED_PROVIDER, `credential reference "${provider.apiKeyEnv}"`);
    }
  }

  const previous = context.previousEntries;
  const nextEntries: EntryRecord = {};
  const keptModels: JsonObject[] = [];
  const byId = new Set<string>();
  let removedManaged = false;

  for (const model of provider?.models ?? []) {
    if (byId.has(model.id)) throw failModelFile(file, `model "${model.id}" appears more than once`);

    byId.add(model.id);
    const prior = previous[model.id];
    const isManaged = prior !== undefined && modelHash(model) === prior.hash;

    if (isManaged && (desired.length === 0 || (context.fullSnapshot && !desiredModelIds.has(model.id)))) {
      removedManaged = true;
      continue;
    }

    if (!isManaged && desiredModelIds.has(model.id)) {
      const wanted = desired.find((candidate) => candidate.model_id === model.id);

      if (wanted === undefined) throw conflictModelFile(file, MANAGED_PROVIDER, `a model "${model.id}" this delivery does not manage`);
      const entry = dshEntry(wanted);

      if (!isDeepStrictEqual(model, entry)) throw conflictModelFile(file, MANAGED_PROVIDER, `a model "${model.id}" this delivery does not manage`);

      nextEntries[model.id] = { provider: wanted.provider, name: wanted.name, hash: modelHash(entry) };
      continue;
    }

    if (isManaged) nextEntries[model.id] = prior;

    keptModels.push(JsonObjectSchema.parse(model));
  }

  const nextModels = [...keptModels];

  for (const model of desired) {
    const entry = dshEntry(model);
    const at = nextModels.findIndex((value) => value.id === model.model_id);

    if (at >= 0) nextModels[at] = entry;
    else nextModels.push(entry);

    nextEntries[model.model_id] = { provider: model.provider, name: model.name, hash: modelHash(entry) };
  }

  if (desired.length === 0 && !removedManaged) {
    // A model the member edited is no longer teamai's: the provider stays, and so does the credential reference the
    // cleanup would otherwise drop while the model still points at it.
    const memberKept = (provider?.models ?? []).some((value) => {
      const id = jsonObjectOf(value)?.id;

      return id !== undefined && previous[String(id)]?.hash !== modelHash(value);
    });

    return memberKept ? { write: null, retainsProvider: true } : { write: null };
  }

  let nextProvider: JsonObject | undefined;
  let retainsProvider = false;

  if (desired.length > 0) {
    nextProvider = {
      ...JsonObjectSchema.parse(provider ?? {}),
      apiKeyEnv: DSH_CREDENTIAL_REF,
      api: 'openai-completions',
      baseURL: expectedBase ?? '',
      models: nextModels,
    };
  } else if (provider !== undefined) {
    const fields: JsonObject = { ...JsonObjectSchema.parse(provider) };

    delete fields.models;

    if (nextModels.length > 0 || !authoredFieldsIntact(fields, DSH_CONTAINER_KEYS, context.previousRecord?.containerHash)) {
      nextProvider = { ...JsonObjectSchema.parse(provider), models: nextModels };
      retainsProvider = true;
    }
  }

  const nextProviders: Record<string, JsonObject> = {};

  for (const [key, value] of Object.entries(providers)) {
    if (key !== MANAGED_PROVIDER) nextProviders[key] = JsonObjectSchema.parse(value);
  }

  if (nextProvider !== undefined) nextProviders[MANAGED_PROVIDER] = nextProvider;

  const nextConfig: JsonObject = { ...JsonObjectSchema.parse(base), providers: nextProviders };

  if (Object.keys(nextProviders).length === 0) delete nextConfig.providers;

  const rowCreated = targetRow === undefined ? true : context.previousRecord?.rowCreated ?? false;

  const rowHadConfig = targetRow === undefined
    ? false
    : context.previousRecord?.rowHadConfig ?? (targetRow.config !== undefined);

  let edit: DshEdit;

  if (targetRow === undefined || targetPath === undefined) {
    edit = { kind: 'append-row', row: { id: DSH_LLM_ROW_ID, name: DSH_LLM_ROW_NAME, config: nextConfig } };
  } else if (desired.length > 0) {
    const seedInherited = topIndex !== -1 && targetRow.config === undefined && inherited !== undefined;

    edit = seedInherited
      ? { kind: 'set-config', path: targetPath, config: nextConfig }
      : { kind: 'set-provider', path: targetPath, provider: nextProvider ?? {} };
  } else if (nextProvider !== undefined) {
    edit = { kind: 'set-provider', path: targetPath, provider: nextProvider };
  } else {
    const remainingProviders = Object.keys(nextProviders).length;

    const restored = inherited !== undefined
      && stableJson(JsonValueSchema.parse(nextConfig)) === stableJson(inherited);

    const emptyConfig = Object.keys(nextConfig).length === 0;
    const dropConfig = topIndex !== -1 && !rowHadConfig && (restored || (remainingProviders === 0 && emptyConfig));

    edit = {
      kind: 'clear-provider',
      path: targetPath,
      remainingProviders,
      dropConfig,
      dropRow: rowCreated && dropConfig,
    };
  }

  return {
    write: await writeDsh(file, raw, edit),
    retainsProvider,
    record: Object.keys(nextEntries).length > 0
      ? {
        agent: 'dsh',
        provider: MANAGED_PROVIDER,
        entries: nextEntries,
        containerHash: modelHash({
          apiKeyEnv: DSH_CREDENTIAL_REF,
          api: 'openai-completions',
          baseURL: expectedBase ?? '',
        }),
        rowCreated,
        rowHadConfig,
      }
      : undefined,
  };
}

// ─── DSH credential store ────────────────────────────────────────────────────

const CredentialDocumentSchema = z.object({
  version: z.literal(1),
  refs: z.record(z.string(), z.string()).default({}),
  records: z.record(z.string(), JsonValueSchema).default({}),
}).strict();

type CredentialDocument = z.infer<typeof CredentialDocumentSchema>;

function readCredentials(file: string, raw: string | null): CredentialDocument {
  if (raw === null || raw.trim() === '') return { version: 1, refs: {}, records: {} };

  try {
    return CredentialDocumentSchema.parse(parseYaml(raw));
  } catch (error) {
    throw failModelFile(file, `it does not parse as the DSH credential store (${messageOf(error)})`);
  }
}

async function writeCredentials(
  file: string,
  raw: string | null,
  ref: string | undefined,
  value: string | undefined,
): Promise<PlannedWrite | null> {
  const doc = raw === null || raw.trim() === '' ? new YAML.Document({}) : YAML.parseDocument(raw);

  if (doc.errors.length > 0) throw failModelFile(file, `it does not parse as YAML (${doc.errors[0]?.message ?? 'unknown error'})`);

  doc.setIn(['version'], 1);

  if (ref !== undefined && value !== undefined) doc.setIn(['refs', ref], value);
  else if (ref !== undefined) doc.deleteIn(['refs', ref]);

  const next = doc.toString();

  return next === raw ? null : planWrite(file, next, true);
}

interface CredentialInstallPlan {
  write: PlannedWrite | null;
  credential: CredentialRecord;
}

async function planCredentialInstall(
  file: string,
  key: string,
  previousRecord: CredentialRecord | undefined,
  hasPreviousManagedEntries: boolean,
  fullSnapshot: boolean,
): Promise<CredentialInstallPlan> {
  const raw = await readFileSafe(file);
  const document = readCredentials(file, raw);
  const current = document.refs[DSH_CREDENTIAL_REF];
  const incomingHash = contentHash(key);

  if (current !== undefined && current !== '') {
    const currentHash = contentHash(current);
    const ours = previousRecord !== undefined && previousRecord.hash === currentHash;

    if (currentHash !== incomingHash && (!ours || (hasPreviousManagedEntries && !fullSnapshot))) {
      throw conflictModelFile(file, `refs.${DSH_CREDENTIAL_REF}`, 'a different API key');
    }
  }

  return {
    write: await writeCredentials(file, raw, DSH_CREDENTIAL_REF, key),
    credential: {
      ref: DSH_CREDENTIAL_REF,
      hash: incomingHash,
      created: raw === null || previousRecord?.created === true,
      refOwned: previousRecord?.refOwned ?? current === undefined,
    },
  };
}

interface CredentialCleanupPlan {
  write: PlannedWrite | null;
}

async function planCredentialCleanup(
  file: string,
  previousRecord: CredentialRecord,
): Promise<CredentialCleanupPlan> {
  const raw = await readFileSafe(file);

  if (raw === null) return { write: null };

  const document = readCredentials(file, raw);
  const current = document.refs[DSH_CREDENTIAL_REF];
  const removeRef = current !== undefined && contentHash(current) === previousRecord.hash && previousRecord.refOwned !== false;

  const refs = removeRef
    ? Object.fromEntries(Object.entries(document.refs).filter(([name]) => name !== DSH_CREDENTIAL_REF))
    : document.refs;

  const empty = Object.keys(refs).length === 0 && Object.keys(document.records).length === 0;

  if (empty && previousRecord.created) return { write: await planWrite(file, null, true) };

  if (empty) {
    const doc = YAML.parseDocument(raw);

    doc.deleteIn(['refs']);

    const next = doc.toString();

    return { write: next === raw ? null : await planWrite(file, next, true) };
  }

  return { write: await writeCredentials(file, raw, removeRef ? DSH_CREDENTIAL_REF : undefined, undefined) };
}

// ─── entry points ─────────────────────────────────────────────────────────────

async function planDshCredentials(input: {
  root: string;
  models: readonly DeliveredModel[];
  fullSnapshot: boolean;
  previous: ModelDeliveryRecord | undefined;
  cleanupOnly: boolean;
  writes: PlannedWrite[];
  record: ModelDeliveryRecord;
  retainedStores: ReadonlySet<string>;
}): Promise<void> {
  const { root, models, fullSnapshot, previous, cleanupOnly, writes, record, retainedStores } = input;
  const credentials: NonNullable<ModelDeliveryRecord['credentials']> = {};
  const priorCredentials = { ...previous?.credentials };

  // A provider the member keeps now owns its credential too. Later cleanup must not revoke it.
  for (const file of retainedStores) {
    const credential = priorCredentials[file];

    if (credential) priorCredentials[file] = { ...credential, refOwned: false };
  }

  if (cleanupOnly) {
    for (const [file, credential] of Object.entries(priorCredentials)) {
      if (retainedStores.has(file)) {
        credentials[file] = credential;
        continue;
      }

      const plan = await planCredentialCleanup(file, credential);

      if (plan.write) writes.push(plan.write);
    }

    if (Object.keys(credentials).length > 0) record.credentials = credentials;

    return;
  }

  const credentialFile = path.join(root, '.credentials.yaml');
  const [first] = models;

  if (first === undefined) return;

  const managedBefore = Object.values(previous?.files ?? {}).some((file) =>
    file.agent === 'dsh' && Object.keys(file.entries).length > 0);

  const install = await planCredentialInstall(
    credentialFile,
    first.api_key,
    priorCredentials[credentialFile],
    managedBefore,
    fullSnapshot,
  );

  if (install.write) writes.push(install.write);

  credentials[credentialFile] = install.credential;

  // A moved root must not leave the old store's reference behind.
  for (const [file, credential] of Object.entries(priorCredentials)) {
    if (file === credentialFile) continue;
    const plan = await planCredentialCleanup(file, credential);

    if (plan.write) writes.push(plan.write);
  }

  record.credentials = credentials;
}

export async function reconcileOpenclawModels(
  models: readonly DeliveredModel[],
  fullSnapshot: boolean,
  previous: ModelDeliveryRecord | undefined,
  root: string,
  commit?: ModelDeliveryCommit,
): Promise<ModelDeliveryRecord> {
  checkModels(models);

  const cleanupOnly = models.length === 0;

  if (cleanupOnly && !fullSnapshot) return previous ?? { version: 1, files: {} };

  const current = resolveOpenclawConfigPath(realHost(), root);
  const targets = new Map<string, boolean>();

  for (const [file, record] of Object.entries(previous?.files ?? {})) {
    if (record.agent === 'openclaw') targets.set(file, true);
  }

  if (!cleanupOnly) targets.set(current, false);

  const writes: PlannedWrite[] = [];
  const files: ModelDeliveryRecord['files'] = {};

  for (const [file, wasManaged] of targets) {
    const plan = await planOpenclaw({
      file,
      models,
      cleanupOnly: wasManaged || cleanupOnly,
      fullSnapshot,
      previousEntries: previous?.files[file]?.entries ?? {},
      previousRecord: previous?.files[file],
    });

    if (plan.write) writes.push(plan.write);

    if (plan.record) files[file] = plan.record;
  }

  const record: ModelDeliveryRecord = { version: 1, files };

  await commitWrites(writes, record, commit);

  return record;
}

export async function reconcileHermesModels(
  models: readonly DeliveredModel[],
  fullSnapshot: boolean,
  previous: ModelDeliveryRecord | undefined,
  root: string,
  commit?: ModelDeliveryCommit,
): Promise<ModelDeliveryRecord> {
  checkModels(models);

  const cleanupOnly = models.length === 0;

  if (cleanupOnly && !fullSnapshot) return previous ?? { version: 1, files: {} };

  const current = path.join(root, 'config.yaml');
  const targets = new Map<string, boolean>();

  for (const [file, record] of Object.entries(previous?.files ?? {})) {
    if (record.agent === 'hermes') targets.set(file, true);
  }

  if (!cleanupOnly) targets.set(current, false);

  const writes: PlannedWrite[] = [];
  const files: ModelDeliveryRecord['files'] = {};

  for (const [file, wasManaged] of targets) {
    const plan = await planHermes({
      file,
      models,
      cleanupOnly: wasManaged || cleanupOnly,
      fullSnapshot,
      previousEntries: previous?.files[file]?.entries ?? {},
      previousRecord: previous?.files[file],
    });

    if (plan.write) writes.push(plan.write);

    if (plan.record) files[file] = plan.record;
  }

  const record: ModelDeliveryRecord = { version: 1, files };

  await commitWrites(writes, record, commit);

  return record;
}

export async function reconcileDshModels(
  models: readonly DeliveredModel[],
  fullSnapshot: boolean,
  previous: ModelDeliveryRecord | undefined,
  root: string,
  commit?: ModelDeliveryCommit,
): Promise<ModelDeliveryRecord> {
  checkModels(models);

  const cleanupOnly = models.length === 0;

  if (cleanupOnly && !fullSnapshot) return previous ?? { version: 1, files: {} };

  if (!cleanupOnly) {
    const override = await dshHomeOverride(root);

    if (override !== null) {
      throw new Error(
        `apply_model_config: ${override} configures llm-pi-ai at the home layer, which applies after every profile `
        + 'and replaces the profile config wholesale; the delivered candidates would be unavailable. Remove that entry first.',
      );
    }
  }

  const targets = new Map<string, boolean>();

  for (const [file, record] of Object.entries(previous?.files ?? {})) {
    if (record.agent === 'dsh') targets.set(file, true);
  }

  if (!cleanupOnly) {
    const patches = await dshProfilePatches(root);

    if (patches.length === 0) {
      throw new Error(
        'apply_model_config: DeepSeek Harness has no initialized profile that provides the llm-pi-ai row '
        + `under ${root}; provider settings are persisted per profile, so start dsh once (or add the row to a profile) and retry`,
      );
    }

    for (const file of patches) targets.set(file, false);
  }

  const writes: PlannedWrite[] = [];
  const files: ModelDeliveryRecord['files'] = {};
  const retainedStores = new Set<string>();

  for (const [file, wasManaged] of targets) {
    const plan = await planDsh({
      file,
      models,
      cleanupOnly: wasManaged || cleanupOnly,
      fullSnapshot,
      previousEntries: previous?.files[file]?.entries ?? {},
      previousRecord: previous?.files[file],
    });

    if (plan.write) writes.push(plan.write);

    if (plan.record) files[file] = plan.record;

    if (plan.retainsProvider) retainedStores.add(path.resolve(path.dirname(file), '..', '..', '.credentials.yaml'));
  }

  const record: ModelDeliveryRecord = { version: 1, files };

  await planDshCredentials({ root, models, fullSnapshot, previous, cleanupOnly, writes, record, retainedStores });
  await commitWrites(writes, record, commit);

  return record;
}

// ─── Codex: config.toml [model_providers.teamai] + teamai-model-catalog.json ──

const CodexCatalogModelSchema = z.object({
  slug: z.string().min(1),
  display_name: z.string().optional(),
}).catchall(JsonValueSchema);

function codexCatalogEntry(model: DeliveredModel, priority: number): JsonObject {
  const entry: JsonObject = {
    slug: model.model_id,
    display_name: model.name,
    supported_reasoning_levels: [
      { effort: 'low', description: 'Low' },
      { effort: 'medium', description: 'Medium' },
      { effort: 'high', description: 'High' },
    ],
    default_reasoning_level: 'medium',
    shell_type: 'shell_command',
    visibility: 'list',
    supported_in_api: true,
    priority,
    base_instructions: CODEX_BASE_INSTRUCTIONS,
    support_verbosity: false,
    truncation_policy: { mode: 'tokens', limit: 10_000 },
    experimental_supported_tools: [],
  };

  if (model.context_window !== undefined) entry.context_window = model.context_window;
  const input = declaredInput(model);

  if (input !== undefined) entry.input_modalities = input;

  return entry;
}

function withoutCatalogPriority(entry: JsonObject): JsonObject {
  const copy: JsonObject = { ...entry };

  delete copy.priority;

  return copy;
}

function catalogEntryHash(entry: JsonObject): string {
  return modelHash(withoutCatalogPriority(entry));
}

function readCodexCatalog(file: string, raw: string | null): JsonObject[] {
  if (raw === null || raw.trim() === '') return [];

  let parsed: JsonValue;

  try {
    parsed = parseJson(raw);
  } catch (error) {
    throw failModelFile(file, `it does not parse as JSON (${messageOf(error)})`);
  }

  const document = z.object({ models: z.array(CodexCatalogModelSchema) }).safeParse(parsed);

  if (!document.success) throw failModelFile(file, 'its model catalog must be an object with a models array');
  const bySlug = new Set<string>();

  return document.data.models.map((entry) => {
    if (bySlug.has(entry.slug)) throw failModelFile(file, `model "${entry.slug}" appears more than once`);
    bySlug.add(entry.slug);

    return JsonObjectSchema.parse(entry);
  });
}

function codexTopLevelStillOurs(parsed: ReturnType<typeof parseCodex>, record: FileRecord | undefined, catalogPath: string): boolean {
  const top = record?.codexTopLevel;

  if (!top?.owned) return false;
  const provider = codexString(parsed, 'model_provider');
  const catalog = codexString(parsed, 'model_catalog_json');

  if (provider !== 'teamai') return false;
  const hashes = top.writtenHashes ?? {};

  if (hashes.model_provider !== undefined && contentHash(provider) !== hashes.model_provider) return false;

  if (hashes.model_catalog_json !== undefined) return catalog !== undefined && contentHash(catalog) === hashes.model_catalog_json;

  return catalog === undefined || catalog === catalogPath;
}

function codexCanTakeTopLevel(parsed: ReturnType<typeof parseCodex>, record: FileRecord | undefined, catalogPath: string): boolean {
  if (codexTopLevelStillOurs(parsed, record, catalogPath)) return true;
  const provider = codexString(parsed, 'model_provider');
  const catalog = codexString(parsed, 'model_catalog_json');

  return provider === undefined && (catalog === undefined || catalog === catalogPath);
}

interface CodexPlan {
  writes: PlannedWrite[];
  record?: FileRecord;
}

async function planCodex(context: ReconcileContext & { catalogFile: string }): Promise<CodexPlan> {
  const { file, catalogFile } = context;
  const raw = await readFileSafe(file);
  const bom = raw?.startsWith('\uFEFF') ? '\uFEFF' : '';
  const source = raw === null ? '' : raw.slice(bom.length);

  if (source.trim() !== '' && hasInlineModelProviders(source)) {
    throw failModelFile(file, 'model_providers is an inline table, which cannot gain a teamai provider');
  }

  let parsed: ReturnType<typeof parseCodex>;

  try {
    parsed = source.trim() === '' ? {} : parseCodex(source);
  } catch (error) {
    throw failModelFile(file, `it does not parse as TOML (${messageOf(error)})`);
  }

  const provider = teamaiProviderTable(parsed);
  const previousContainerHash = context.previousRecord?.containerHash;

  const ownedProvider = provider !== undefined
    && previousContainerHash !== undefined
    && codexContainerHash(provider) === previousContainerHash;

  const desired = context.cleanupOnly ? [] : context.models;
  const desiredIds = new Set(desired.map((model) => model.model_id));
  const baseUrl = desired[0] ? codexProviderBaseUrl(desired[0].base_url) : undefined;
  const apiKey = desired[0]?.api_key;

  if (provider && desired.length > 0 && !ownedProvider) {
    throw conflictModelFile(file, MANAGED_PROVIDER, 'settings teamai did not write');
  }

  if (provider && desired.length === 0 && !ownedProvider) {
    throw conflictModelFile(file, MANAGED_PROVIDER, 'settings changed after teamai wrote them');
  }

  if (
    desired.length === 0
    && context.previousRecord?.codexTopLevel?.owned
    && codexString(parsed, 'model_provider') === 'teamai'
    && !codexTopLevelStillOurs(parsed, context.previousRecord, catalogFile)
  ) {
    throw conflictModelFile(file, MANAGED_PROVIDER, 'top-level model settings changed after teamai wrote them');
  }

  const existing = readCodexCatalog(catalogFile, await readFileSafe(catalogFile));
  const delivered: JsonObject[] = [];
  const keptUser: JsonObject[] = [];
  const nextEntries: EntryRecord = {};

  for (const entry of existing) {
    const slug = String(entry.slug);
    const prior = context.previousEntries[slug];
    const managed = prior !== undefined && catalogEntryHash(entry) === prior.hash;

    if (managed) {
      if (desired.length === 0 || (context.fullSnapshot && !desiredIds.has(slug))) continue;

      if (!desiredIds.has(slug)) {
        delivered.push(entry);
        nextEntries[slug] = prior;
      }

      continue;
    }

    if (desiredIds.has(slug)) {
      const wanted = desired.find((model) => model.model_id === slug);
      const fresh = wanted ? codexCatalogEntry(wanted, 0) : undefined;

      if (!wanted || !fresh || !isDeepStrictEqual(withoutCatalogPriority(entry), withoutCatalogPriority(fresh))) {
        throw conflictModelFile(catalogFile, MANAGED_PROVIDER, `a model "${slug}" this delivery does not manage`);
      }

      continue;
    }

    keptUser.push(entry);
  }

  for (const model of desired) {
    const fresh = codexCatalogEntry(model, 0);

    delivered.push(fresh);
    nextEntries[model.model_id] = { provider: model.provider, name: model.name, hash: catalogEntryHash(fresh) };
  }

  const nextModels = [...delivered, ...keptUser].map((entry, priority) => ({ ...entry, priority }));
  const catalogNext = nextModels.length === 0 ? null : `${JSON.stringify({ models: nextModels }, null, 2)}\n`;
  const takeTop = desired.length > 0 && codexCanTakeTopLevel(parsed, context.previousRecord, catalogFile);
  const restoreTop = desired.length === 0 && codexTopLevelStillOurs(parsed, context.previousRecord, catalogFile);
  const keepCatalogPointer = restoreTop && keptUser.length > 0;
  let next = source;

  if (desired.length > 0 && baseUrl !== undefined && apiKey !== undefined) {
    if (takeTop) {
      const currentModel = codexString(parsed, 'model');
      const chosen = currentModel !== undefined && desiredIds.has(currentModel) ? currentModel : desired[0]?.model_id;

      next = setTopLevelString(next, 'model', chosen);
      next = setTopLevelString(next, 'model_provider', 'teamai');
      next = setTopLevelString(next, 'model_catalog_json', catalogFile);
    }

    next = setCodexProviderBlock(next, renderTeamaiProviderBlock(baseUrl, apiKey));
  } else if (ownedProvider || provider === undefined) {
    next = setCodexProviderBlock(next, undefined);
    const previous = context.previousRecord?.codexTopLevel?.previous;

    if (restoreTop && previous) {
      next = setTopLevelString(next, 'model', previous.model ?? undefined);
      next = setTopLevelString(next, 'model_provider', previous.model_provider ?? undefined);
      next = setTopLevelString(next, 'model_catalog_json', keepCatalogPointer ? catalogFile : previous.model_catalog_json ?? undefined);
    }
  }

  let checked: ReturnType<typeof parseCodex>;

  try {
    checked = next.trim() === '' ? {} : parseCodex(next);
  } catch (error) {
    throw failModelFile(file, `the edited config does not parse (${messageOf(error)})`);
  }

  if (desired.length > 0 && baseUrl !== undefined && apiKey !== undefined) {
    const written = teamaiProviderTable(checked);

    if (codexContainerHash(codexManagedContainer(baseUrl, apiKey)) !== (written ? codexContainerHash(written) : undefined)) {
      throw failModelFile(file, 'the edited provider does not match the delivered gateway');
    }

    if (takeTop) {
      const currentModel = codexString(parsed, 'model');
      const chosen = currentModel !== undefined && desiredIds.has(currentModel) ? currentModel : desired[0]?.model_id;

      if (codexString(checked, 'model') !== chosen || codexString(checked, 'model_provider') !== 'teamai' || codexString(checked, 'model_catalog_json') !== catalogFile) {
        throw failModelFile(file, 'the edited top-level model settings do not match the delivery');
      }
    }
  }

  const pointsAtCatalog = codexString(checked, 'model_catalog_json') === catalogFile;
  const deleteCatalog = catalogNext === null && !pointsAtCatalog;
  const tomlChanged = next !== source;
  const previousCatalog = await readFileSafe(catalogFile);
  const catalogChanged = catalogNext !== previousCatalog;
  const writes: PlannedWrite[] = [];

  if (deleteCatalog) {
    if (tomlChanged) writes.push(await planWrite(file, next.trim() === '' ? null : bom + next, true));

    if (previousCatalog !== null) writes.push(await planWrite(catalogFile, null, true));
  } else {
    if (catalogChanged) writes.push(await planWrite(catalogFile, catalogNext, true));

    if (tomlChanged) writes.push(await planWrite(file, next.trim() === '' ? null : bom + next, true));
  }

  if (Object.keys(nextEntries).length === 0 || baseUrl === undefined || apiKey === undefined) {
    return { writes };
  }

  const currentModel = takeTop ? codexString(checked, 'model') : undefined;
  const previousTop = context.previousRecord?.codexTopLevel;
  const containerHash = codexContainerHash(codexManagedContainer(baseUrl, apiKey));

  if (containerHash === undefined) throw failModelFile(file, 'the delivered provider could not be recorded');

  const top: NonNullable<FileRecord['codexTopLevel']> = takeTop
    ? (() => {
      const previous = previousTop?.owned ? previousTop.previous : {
        model: codexString(parsed, 'model') ?? null,
        model_provider: codexString(parsed, 'model_provider') ?? null,
        model_catalog_json: codexString(parsed, 'model_catalog_json') ?? null,
      };

      const owned: NonNullable<FileRecord['codexTopLevel']> = {
        owned: true,
        writtenHashes: {
          model_provider: contentHash('teamai'),
          model_catalog_json: contentHash(catalogFile),
        },
      };

      if (previous !== undefined) owned.previous = previous;

      if (currentModel !== undefined && owned.writtenHashes) owned.writtenHashes.model = contentHash(currentModel);

      return owned;
    })()
    : { owned: false };

  return {
    writes,
    record: {
      agent: 'codex',
      provider: MANAGED_PROVIDER,
      entries: nextEntries,
      containerHash,
      catalogFile,
      codexTopLevel: top,
    },
  };
}

/** Codex reads delivered models from its user config, wherever CODEX_HOME or toolRoots points. */
export async function reconcileCodexModels(
  models: readonly DeliveredModel[],
  fullSnapshot: boolean,
  previous: ModelDeliveryRecord | undefined,
  root: string,
  commit?: ModelDeliveryCommit,
): Promise<ModelDeliveryRecord> {
  checkModels(models);
  const cleanupOnly = models.length === 0;

  if (cleanupOnly && !fullSnapshot) return previous ?? { version: 1, files: {} };

  const current = path.join(root, 'config.toml');
  const targets = new Map<string, boolean>();

  for (const [file, record] of Object.entries(previous?.files ?? {})) {
    if (record.agent === 'codex') targets.set(file, true);
  }

  if (!cleanupOnly) targets.set(current, false);

  const writes: PlannedWrite[] = [];
  const files: ModelDeliveryRecord['files'] = {};

  for (const [file, wasManaged] of targets) {
    const plan = await planCodex({
      file,
      catalogFile: path.join(path.dirname(file), 'teamai-model-catalog.json'),
      models,
      cleanupOnly: wasManaged || cleanupOnly,
      fullSnapshot,
      previousEntries: previous?.files[file]?.entries ?? {},
      previousRecord: previous?.files[file],
    });

    writes.push(...plan.writes);

    if (plan.record) files[file] = plan.record;
  }

  const record: ModelDeliveryRecord = { version: 1, files };

  await commitWrites(writes, record, commit);

  return record;
}

interface ModelFileEntry { name?: string; value: ModelDeliveryValue }

/** Read back the managed candidates still present in the files. */
export async function scanDeliveredModels(
  agent: ModelConfigTool,
  record: ModelDeliveryRecord | undefined,
): Promise<ModelDeliveryEntry[]> {
  if (!record) return [];

  const found: ModelDeliveryEntry[] = [];
  const seen = new Set<string>();

  for (const [file, fileRecord] of Object.entries(record.files)) {
    if (fileRecord.agent !== agent) continue;

    let raw: string | null;

    try {
      raw = await readFileSafe(file);
    } catch {
      continue;
    }

    if (raw === null) continue;

    let entries: Map<string, ModelFileEntry>;

    try {
      entries = agent === 'codex'
        ? await codexFileEntries(file, raw, fileRecord)
        : agent === 'openclaw' ? openclawFileEntries(file, raw) : agent === 'hermes' ? hermesFileEntries(file, raw) : agent === 'grok' ? grokFileEntries(file, raw) : dshFileEntries(file, raw);
    } catch {
      continue;
    }

    for (const [modelId, entry] of Object.entries(fileRecord.entries)) {
      const actual = entries.get(modelId);

      if (actual === undefined || modelHash(actual.value) !== entry.hash) continue;

      if (seen.has(modelId)) continue;
      seen.add(modelId);

      const foundEntry: ModelDeliveryEntry = {
        provider: entry.provider,
        model_id: modelId,
        source: 'enterprise',
      };

      const name = actual.name ?? entry.name;

      if (name !== undefined) foundEntry.name = name;

      found.push(foundEntry);
    }
  }

  return found.sort((left, right) => left.model_id.localeCompare(right.model_id));
}

async function codexFileEntries(file: string, raw: string, record: FileRecord): Promise<Map<string, ModelFileEntry>> {
  const entries = new Map<string, ModelFileEntry>();
  let parsed: ReturnType<typeof parseCodex>;

  try {
    parsed = parseCodex(raw);
  } catch {
    return entries;
  }

  const provider = teamaiProviderTable(parsed);

  if (!provider || record.containerHash === undefined || codexContainerHash(provider) !== record.containerHash || !record.catalogFile) {
    return entries;
  }

  let models: JsonObject[];

  try {
    models = readCodexCatalog(record.catalogFile, await readFileSafe(record.catalogFile));
  } catch {
    return entries;
  }

  for (const model of models) {
    const name = z.string().safeParse(model.display_name).data;
    const found: ModelFileEntry = { value: withoutCatalogPriority(model) };

    if (name !== undefined) found.name = name;
    entries.set(String(model.slug), found);
  }

  return entries;
}

function openclawFileEntries(file: string, raw: string): Map<string, ModelFileEntry> {
  const read = readOpenclaw(file, raw);
  const provider = read.document.models?.providers?.[MANAGED_PROVIDER];
  const entries = new Map<string, ModelFileEntry>();

  for (const model of provider?.models ?? []) {
    entries.set(model.id, { name: model.name, value: model });
  }

  return entries;
}

function hermesFileEntries(file: string, raw: string): Map<string, ModelFileEntry> {
  const document = readHermes(file, raw);
  const entries = new Map<string, ModelFileEntry>();

  for (const [id, model] of Object.entries(document.providers?.[MANAGED_PROVIDER]?.models ?? {})) {
    entries.set(id, { value: model });
  }

  return entries;
}

function grokFileEntries(file: string, raw: string): Map<string, ModelFileEntry> {
  const entries = new Map<string, ModelFileEntry>();

  for (const [id, value] of readGrok(file, raw).models) {
    if (value === null) continue;
    const name = z.string().safeParse(value.name);

    entries.set(id, name.success ? { name: name.data, value } : { value });
  }

  return entries;
}

function readGrok(file: string, raw: string | null): GrokConfig {
  try {
    return readGrokConfig(raw);
  } catch (error) {
    throw failModelFile(file, `it does not parse as TOML (${messageOf(error)})`);
  }
}

interface GrokPlan {
  next: string;
  entries: EntryRecord;
  defaultModel?: string;
}

/**
 * Grok's model tables after this delivery, as planHermes plans Hermes': a table teamai wrote (its hash matches the
 * record) is kept, replaced or removed; one it did not write is never touched, and a delivered id that collides with
 * one is refused unless it already holds the same values. The edit is parsed back before anything is written.
 */
function planGrok(file: string, raw: string | null, models: readonly DeliveredModel[], fullSnapshot: boolean, prior: FileRecord | undefined): GrokPlan {
  const config = readGrok(file, raw);
  const previous = prior?.entries ?? {};
  const desired = new Map<string, GrokModel>(models.map((model) => [model.model_id, grokModelOf(model)]));
  const entries: EntryRecord = {};
  const removed: string[] = [];
  let next = raw ?? '';

  for (const model of models) {
    if (!isGrokModelKey(model.model_id)) {
      throw new Error(`apply_model_config: grok model id ${JSON.stringify(model.model_id)} cannot be a TOML key`);
    }
  }

  for (const [id, value] of config.models) {
    const managed = value !== null && previous[id] !== undefined && modelHash(value) === previous[id].hash;
    const wanted = desired.get(id);

    if (wanted !== undefined) {
      if (!managed && !isDeepStrictEqual(value, wanted)) {
        throw new Error(`apply_model_config: ${file} already has a model "${id}" teamai did not write; teamai does not overwrite it`);
      }

      continue;
    }

    if (!managed) continue;

    if (models.length === 0 || fullSnapshot) {
      next = spliceGrokModel(next, id, null);
      removed.push(id);
    } else {
      entries[id] = previous[id];
    }
  }

  for (const model of models) {
    const value = grokModelOf(model);

    if (!isDeepStrictEqual(config.models.get(model.model_id), value)) next = spliceGrokModel(next, model.model_id, value);
    entries[model.model_id] = { provider: model.provider, name: model.name, hash: modelHash(value) };
  }

  // A default teamai set follows what it delivers; one the member chose stays.
  const current = config.defaultModel;
  const ours = current === undefined || current === prior?.defaultModel;
  let defaultModel: string | undefined;

  if (ours) {
    defaultModel = current !== undefined && entries[current] !== undefined ? current : models[0]?.model_id;

    if (defaultModel !== current) next = setGrokDefault(next, defaultModel ?? null);
  }

  if (next !== (raw ?? '')) {
    let written: GrokConfig;

    try {
      written = readGrokConfig(next);
    } catch (error) {
      throw failModelFile(file, `teamai's edit would not parse as TOML (${messageOf(error)})`);
    }

    const intact = [...config.models].every(([id, value]) => desired.has(id) || removed.includes(id) || isDeepStrictEqual(written.models.get(id), value))
      && [...desired].every(([id, value]) => isDeepStrictEqual(written.models.get(id), value))
      && removed.every((id) => !written.models.has(id))
      && (!ours || written.defaultModel === defaultModel);

    if (!intact) throw failModelFile(file, 'teamai could not edit its model tables there without changing others');
  }

  return defaultModel === undefined ? { next, entries } : { next, entries, defaultModel };
}

/**
 * Reconcile the models teamai delivers into one Grok config.toml (`~/.grok` or a workspace's `.grok`). A workspace
 * file is kept out of git before a key goes in, the write is private, and a failed `commit` restores the file.
 */
export async function reconcileGrokModels(
  models: readonly DeliveredModel[],
  fullSnapshot: boolean,
  previous: ModelDeliveryRecord | undefined,
  file: string,
  commit?: ModelDeliveryCommit,
  workspace = false,
): Promise<ModelDeliveryRecord> {
  checkModels(models);

  if (models.length === 0 && !fullSnapshot) return previous ?? { version: 1, files: {} };

  const prior = previous?.files[file];
  const raw = await readFileSafe(file);
  const plan = planGrok(file, raw, models, fullSnapshot, prior);
  const files = { ...previous?.files };

  if (Object.keys(plan.entries).length === 0) delete files[file];
  else {
    files[file] = {
      agent: 'grok',
      provider: models[0]?.provider ?? prior?.provider ?? 'grok',
      entries: plan.entries,
      ...plan.defaultModel !== undefined && { defaultModel: plan.defaultModel },
    };
  }

  const record: ModelDeliveryRecord = previous?.credentials
    ? { version: 1, files, credentials: previous.credentials }
    : { version: 1, files };

  if (workspace && Object.keys(plan.entries).length > 0) await keepModelKeyOutOfGit(file);
  const writes = plan.next === (raw ?? '') ? [] : [await planWrite(file, plan.next, true)];

  await commitWrites(writes, record, commit);

  return record;
}

function dshFileEntries(file: string, raw: string): Map<string, ModelFileEntry> {
  const rows = readDshPatch(file, raw);
  const entries = new Map<string, ModelFileEntry>();
  const targets: DshRow[] = [];

  for (const row of rows) {
    if (row.id === DSH_LLM_ROW_ID && row.insert === undefined) targets.push(row);
  }

  const nested = findNestedLlm(rows);

  if (nested) targets.push(nested.row);

  for (const row of targets) {
    const config = dshConfig(file, row.config);

    for (const model of config.providers?.[MANAGED_PROVIDER]?.models ?? []) {
      entries.set(model.id, { name: model.name, value: model });
    }
  }

  return entries;
}
