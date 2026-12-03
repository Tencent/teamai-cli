import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { stringify as stringifyYaml } from 'yaml';
import matter from 'gray-matter';
import { stringify as stringifyToml, parse as parseToml } from 'smol-toml';
import { z } from 'zod';
import { agyToolsFor } from '../agy-hook-io.js';
import { getDispatchCommand } from '../builtin-hooks.js';
import type { AgentToolId } from '../tools.js';
import type { Scope } from '../types.js';
import { parseYaml } from '@teamai/shared/yaml';

// ─── Tool name type ──────────────────────────────────────────────────────────

/** The built-in tools that get subagents: their descriptor has an agents channel (tools.ts). `ToolId` (types.ts) is the full built-in set. */
export type ToolName = AgentToolId;

export type AgentFileExtension = '.agent.md' | '.md' | '.toml' | '.json';

/**
 * Every extension an agent render may carry on disk.
 *
 * Writers use `agentFileExtensionForTool`. Scanners and deleters use this list,
 * so a removal clears a name on every tool whatever format that tool renders.
 */
export const AGENT_FILE_EXTENSIONS = ['.agent.md', '.md', '.toml', '.json'] as const satisfies readonly AgentFileExtension[];

/**
 * Extract an agent name stem from a filename.
 * Accepts every native agent extension; returns null for other files.
 */
export function agentStemFromFilename(filename: string, format?: ToolName): string | null {
  // MiMoCode strips only .md, so foo.agent.md names foo.agent, not foo.
  if (format === 'mimocode') return filename.endsWith('.md') ? path.basename(filename, '.md') : null;

  for (const ext of AGENT_FILE_EXTENSIONS) {
    if (filename.endsWith(ext)) return filename.slice(0, -ext.length);
  }

  return null;
}

export function agentFileExtensionForTool(tool: ToolName): AgentFileExtension {
  switch (tool) {
    case 'copilot':
      return '.agent.md';
    case 'codex':
    case 'codex-internal':
    case 'tcodex':
      return '.toml';
    case 'kiro':
      return '.json';
    default:
      return '.md';
  }
}

// ─── Intermediate format ─────────────────────────────────────────────────────

/**
 * A value the YAML, front matter, JSON and TOML parsers produce, as agent and
 * rule files hold it (front matter and TOML also give dates, TOML bigints).
 */
export type ParsedValue = string | number | bigint | boolean | null | Date | ParsedValue[] | ParsedFields;

/** Parsed fields by key, such as one tool's `tool_extras` or a front matter block. */
export interface ParsedFields { [key: string]: ParsedValue }

export const ParsedValueSchema: z.ZodType<ParsedValue> = z.lazy(() => z.union([
  z.string(),
  z.number(),
  z.nan(),
  z.literal([Infinity, -Infinity]),
  z.bigint(),
  z.boolean(),
  z.null(),
  z.instanceof(Date),
  z.array(ParsedValueSchema),
  ParsedFieldsSchema,
]));

export const ParsedFieldsSchema: z.ZodType<ParsedFields> = z.record(z.string(), ParsedValueSchema);

/** A text field such as `name` or `description`; any other value counts as absent. */
const AgentTextFieldSchema = z.string().optional().catch(undefined);

/** `tools`: a list (each entry read as text), or one comma-separated string; any other value counts as absent. */
const AgentToolsFieldSchema = z.union([
  z.array(ParsedValueSchema).transform((tools) => tools.map(String)),
  z.string(),
]).optional().catch(undefined);

/** `tool_extras`: each tool's fields; a tool left blank (`claude:`) has none, as does a blank `tool_extras:`. */
const ToolExtrasFieldSchema = z.record(z.string(), ParsedFieldsSchema.nullable())
  .nullable()
  .transform((byTool) => (byTool === null
    ? undefined
    : Object.fromEntries(Object.entries(byTool).flatMap(([tool, extras]) => (extras === null ? [] : [[tool, extras]])))));

/**
 * Intermediate YAML representation of a subagent definition.
 * This is the canonical format stored in the team repo (agents/<name>.yaml).
 * Each tool renderer translates this into its native format.
 */
export interface AgentSpec {
  /** Agent name, must match the YAML filename stem. */
  name: string;
  /** Single-line description shown in tool UI. */
  description: string;
  /** Main prompt / instructions body (multi-line). */
  instructions: string;
  /** Optional model override. */
  model?: string;
  /** Optional tool whitelist (claude / codebuddy / cursor use this): a list, or one comma-separated string. */
  tools?: string[] | string;
  /**
   * Per-tool private fields that are not part of the common schema.
   * Passed through verbatim when rendering for the matching tool,
   * and collected when reversing from a tool's native format.
   */
  tool_extras?: { [T in ToolName]?: ParsedFields };
  /**
   * Which tools this agent should be deployed to.
   * When undefined, the agent is deployed to ALL installed supported tools.
   */
  targets?: ToolName[];
}

// ─── Parse intermediate YAML ─────────────────────────────────────────────────

/**
 * Result type for parseAgentYaml — avoids throwing on bad input.
 */
export type ParseResult =
  | { ok: true; spec: AgentSpec }
  | { ok: false; reason: string };

/**
 * Parse a team-repo YAML file into an AgentSpec.
 *
 * Returns a ParseResult instead of throwing, so a single malformed file
 * does not abort the entire pull operation.
 *
 * @param content  - Raw YAML string content.
 * @param filename - Filename used for error messages.
 * @returns ParseResult — ok=true with spec on success, ok=false with reason on failure.
 */
export function parseAgentYaml(content: string, filename: string): ParseResult {
  let raw: unknown;

  try {
    raw = parseYaml(content);
  } catch (err) {
    return { ok: false, reason: `${filename} parse error: ${err instanceof Error ? err.message : String(err)}` };
  }

  const parsed = ParsedFieldsSchema.safeParse(raw);

  // A YAML list has no name; anything else that is not a mapping is no agent.
  if (!parsed.success) {
    return { ok: false, reason: Array.isArray(raw) ? `${filename} missing required field name` : `${filename} must be a YAML object` };
  }

  const obj = parsed.data;
  const name = AgentTextFieldSchema.parse(obj['name']);

  if (!name?.trim()) return { ok: false, reason: `${filename} missing required field name` };
  const description = AgentTextFieldSchema.parse(obj['description']);

  if (!description?.trim()) return { ok: false, reason: `${filename} missing required field description` };
  const instructions = AgentTextFieldSchema.parse(obj['instructions']);

  if (!instructions?.trim()) return { ok: false, reason: `${filename} missing required field instructions` };

  // A list or a number would reach every tool file as is; a blank `model:` is null.
  const model = z.string().optional().safeParse(obj['model']);

  if (!model.success) {
    return { ok: false, reason: `${filename} field model must be a string (a model or a model alias); remove it to use each tool's default` };
  }

  const extras = ToolExtrasFieldSchema.optional().safeParse(obj['tool_extras']);

  if (!extras.success) {
    return { ok: false, reason: `${filename} field tool_extras must map each tool name to that tool's fields` };
  }

  const spec: AgentSpec = { name, description, instructions };

  if (model.data !== undefined) spec.model = model.data;
  const tools = AgentToolsFieldSchema.parse(obj['tools']);

  if (tools !== undefined) spec.tools = tools;

  if (extras.data !== undefined) spec.tool_extras = extras.data;
  const targets = z.array(z.string()).nullish().safeParse(obj['targets']);

  if (!targets.success) return { ok: false, reason: `${filename} field targets must be a list of tool names` };

  if (targets.data) {
    // SAFETY: a checked list of strings; a name that is no ToolName is kept so push writes it back, and the delivery filters (`targets.includes(tool)`) skip it.
    spec.targets = targets.data as ToolName[];
  }

  return { ok: true, spec };
}

// ─── Serialize intermediate YAML ─────────────────────────────────────────────

/**
 * Serialize an AgentSpec back to canonical team-repo YAML format.
 *
 * @param spec - The AgentSpec to serialize.
 * @returns YAML string.
 */
export function serializeAgentYaml(spec: AgentSpec): string {
  return stringifyYaml(spec, { lineWidth: 120 });
}

// ─── Render: AgentSpec → tool-native format ───────────────────────────────────

/** Result of rendering an AgentSpec for a specific tool. */
export interface RenderResult {
  ext: AgentFileExtension;
  content: string;
}

/**
 * Render an AgentSpec for Claude / Claude Code.
 * Output: YAML frontmatter (.md) with optional model/tools and tool_extras.claude fields.
 */
export function renderForClaude(spec: AgentSpec): RenderResult {
  return {
    ext: agentFileExtensionForTool('claude'),
    content: renderMarkdownAgent(spec, spec.tool_extras?.['claude']),
  };
}

/**
 * Render an AgentSpec for JoyCode.
 * JoyCode agents use Markdown with YAML frontmatter, matching the common
 * name/description/instructions representation.
 */
export function renderForJoycode(spec: AgentSpec): RenderResult {
  return {
    ext: agentFileExtensionForTool('joycode'),
    content: renderMarkdownAgent(spec, spec.tool_extras?.['joycode']),
  };
}

/**
 * Render an AgentSpec for WorkBuddy.
 * Same format as Claude, but merges tool_extras.workbuddy into frontmatter.
 */
export function renderForWorkbuddy(spec: AgentSpec): RenderResult {
  return {
    ext: agentFileExtensionForTool('workbuddy'),
    content: renderMarkdownAgent(spec, spec.tool_extras?.['workbuddy']),
  };
}

/** Legacy embedded entry, recognized when migrating pre-V3 teamai agents. */
export const KIRO_SESSION_START_COMMAND = getDispatchCommand('session-start', 'kiro');

const KiroCommandHookSchema = z.object({ command: z.string() });

function isManagedKiroSessionHook(value: ParsedValue): boolean {
  const hook = KiroCommandHookSchema.safeParse(value);

  return hook.success && hook.data.command.includes('teamai hook-dispatch session-start --tool kiro');
}

/** Kiro extras without the teamai-managed session-start `agentSpawn` entry, dropping `hooks` once it is empty. */
function withoutManagedKiroHooks(extras: ParsedFields): ParsedFields {
  const parsed = ParsedFieldsSchema.safeParse(extras['hooks']);

  if (!parsed.success) return extras;
  const hooks = { ...parsed.data };
  const spawn = hooks['agentSpawn'];

  if (Array.isArray(spawn)) {
    const kept = spawn.filter((entry) => !isManagedKiroSessionHook(entry));

    if (kept.length === 0) delete hooks['agentSpawn'];
    else hooks['agentSpawn'] = kept;
  }

  const result = { ...extras };

  if (Object.keys(hooks).length > 0) result['hooks'] = hooks;
  else delete result['hooks'];

  return result;
}

/**
 * Render a Kiro custom agent as JSON. JSON is supported by both the 2.x and 3.x
 * agent harnesses. Lifecycle hooks live in the V3 standalone user file, so
 * remove the old managed agentSpawn entry to avoid running it twice.
 */
export function renderForKiro(spec: AgentSpec): RenderResult {
  const extras = withoutManagedKiroHooks({ ...spec.tool_extras?.['kiro'] });

  const json: ParsedFields = {
    name: spec.name,
    description: spec.description,
    prompt: spec.instructions,
  };

  if (spec.model !== undefined) json['model'] = spec.model;

  if (spec.tools !== undefined && spec.tools.length > 0) json['tools'] = spec.tools;
  Object.assign(json, extras);

  return {
    ext: agentFileExtensionForTool('kiro'),
    content: `${JSON.stringify(json, null, 2)}\n`,
  };
}

/**
 * Render an AgentSpec for Codex.
 * Output: TOML with developer_instructions and flattened tool_extras.codex fields.
 */
export function renderForCodex(spec: AgentSpec): RenderResult {
  return {
    ext: agentFileExtensionForTool('codex'),
    content: renderTomlAgent(spec, spec.tool_extras?.['codex']),
  };
}

/**
 * Render an AgentSpec for Cursor.
 * Output: YAML frontmatter (.md) using agent_id instead of name.
 */
export function renderForCursor(spec: AgentSpec): RenderResult {
  const frontmatterData: ParsedFields = {
    agent_id: spec.name,
    description: spec.description,
  };

  if (spec.model !== undefined) {
    frontmatterData['model'] = spec.model;
  }

  if (spec.tools !== undefined && spec.tools.length > 0) {
    frontmatterData['tools'] = spec.tools;
  }

  // Flatten tool_extras.cursor into frontmatter
  const extras = spec.tool_extras?.['cursor'];

  if (extras) {
    for (const [key, value] of Object.entries(extras)) {
      frontmatterData[key] = value;
    }
  }

  const content = matter.stringify(spec.instructions, frontmatterData);

  return { ext: agentFileExtensionForTool('cursor'), content };
}

const COPILOT_TOOL_ALIASES = new Map<string, string>([
  ['execute', 'execute'],
  ['shell', 'execute'],
  ['bash', 'execute'],
  ['powershell', 'execute'],
  ['read', 'read'],
  ['notebookread', 'read'],
  ['edit', 'edit'],
  ['multiedit', 'edit'],
  ['write', 'edit'],
  ['notebookedit', 'edit'],
  ['search', 'search'],
  ['grep', 'search'],
  ['glob', 'search'],
  ['agent', 'agent'],
  ['custom-agent', 'agent'],
  ['task', 'agent'],
  ['web', 'web'],
  ['websearch', 'web'],
  ['webfetch', 'web'],
  ['todo', 'todo'],
  ['todowrite', 'todo'],
]);

/** Collapse compatible tool names onto Copilot's primary aliases. */
function normalizeCopilotTools(tools: string[] | string): string[] {
  const values = Array.isArray(tools)
    ? tools
    : tools.split(',').map((tool) => tool.trim()).filter(Boolean);

  return [...new Set(values.map((tool) => COPILOT_TOOL_ALIASES.get(tool.toLowerCase()) ?? tool))];
}

/** Render GitHub Copilot CLI's official `<name>.agent.md` profile. */
export function renderForCopilot(spec: AgentSpec): RenderResult {
  const frontmatterData: ParsedFields = {
    name: spec.name,
    description: spec.description,
  };

  if (spec.model !== undefined) frontmatterData['model'] = spec.model;

  if (spec.tools !== undefined) frontmatterData['tools'] = normalizeCopilotTools(spec.tools);
  Object.assign(frontmatterData, spec.tool_extras?.copilot ?? {});

  return {
    ext: agentFileExtensionForTool('copilot'),
    content: matter.stringify(spec.instructions, frontmatterData),
  };
}

/**
 * Muse Code 1.4.6 rejects a definition whose frontmatter holds any other key
 * (`effort` and `color` included), or whose `tools` names a tool it does not
 * have (`tools: unknown_tool`): the agent is then never started.
 */
const MUSE_AGENT_KEYS = new Set(['name', 'description', 'model', 'tools']);

/** Muse Code 1.4.6's tool names, and the Claude names that map onto them. */
const MUSE_TOOLS = new Set([
  'add_memory', 'bash', 'bash_input', 'create_goal', 'cron_create', 'cron_delete', 'cron_list', 'edit_file',
  'edit_memory', 'get_goal', 'monitor', 'read_file', 'read_memory', 'read_skill', 'report_progress', 'search',
  'snooze_reminder', 'subagent_cancel', 'subagent_read_result', 'subagent_send_message', 'subagent_spawn',
  'subagent_status', 'subagent_wait', 'update_goal', 'web_fetch', 'web_search', 'work_list', 'work_status',
  'work_stop', 'workflow', 'write_file', 'write_todos',
]);

const MUSE_TOOL_ALIASES = new Map<string, string>([
  ['read', 'read_file'],
  ['write', 'write_file'],
  ['edit', 'edit_file'],
  ['multiedit', 'edit_file'],
  ['bash', 'bash'],
  ['grep', 'search'],
  ['glob', 'search'],
  ['webfetch', 'web_fetch'],
  ['websearch', 'web_search'],
  ['todowrite', 'write_todos'],
  ['task', 'subagent_spawn'],
  ['skill', 'read_skill'],
]);

/** `tools` in Muse Code's names, each once, and the names it has no tool for. */
function museTools(tools: ParsedValue | undefined) {
  const listed = AgentToolsFieldSchema.parse(tools);

  const names = listed === undefined ? []
    : Array.isArray(listed) ? listed : listed.split(',').map((tool) => tool.trim()).filter(Boolean);

  const kept = new Set<string>();
  const dropped: string[] = [];

  for (const name of names) {
    const muse = MUSE_TOOLS.has(name) ? name : MUSE_TOOL_ALIASES.get(name.toLowerCase());

    if (muse) kept.add(muse);
    else dropped.push(name);
  }

  return { kept: [...kept], dropped };
}

/** What the Muse Code render of `spec` leaves out: tools it has no tool for, and `tool_extras.muse` keys it rejects. */
export function museAgentDrops(spec: AgentSpec) {
  const extras = spec.tool_extras?.muse ?? {};

  return {
    tools: museTools(extras.tools ?? spec.tools).dropped,
    extras: Object.keys(extras).filter((key) => !MUSE_AGENT_KEYS.has(key)),
  };
}

/** Render an AgentSpec for Muse Code: its accepted keys only, `tools` in its names (`museAgentDrops` says what is left out). */
export function renderForMuse(spec: AgentSpec): RenderResult {
  const extras = Object.fromEntries(Object.entries(spec.tool_extras?.muse ?? {}).filter(([key]) => MUSE_AGENT_KEYS.has(key)));
  const frontmatterData: ParsedFields = { name: spec.name, description: spec.description };

  if (spec.model !== undefined) frontmatterData['model'] = spec.model;
  Object.assign(frontmatterData, extras);
  // Muse gives an agent with no `tools` every tool, so one that limits its
  // tools keeps the limit, as `tools: []` when Muse has none of them.
  const requested = extras.tools ?? spec.tools;

  if (requested !== undefined && requested !== null) frontmatterData['tools'] = museTools(requested).kept;
  else delete frontmatterData['tools'];

  return { ext: agentFileExtensionForTool('muse'), content: matter.stringify(spec.instructions, frontmatterData) };
}

/**
 * Render an AgentSpec for Antigravity CLI: name, description, `tools` in agy's
 * names, then `tool_extras.agy`. agy 1.4.8 skips an agent whose `model` it does
 * not know (`sonnet` included), so the team's `model` stays out and only a model
 * resolved for agy reaches the file. It gives a subagent with no `tools` no
 * run_command, so a Bash agent would lose its shell without the mapping.
 */
export function renderForAgy(spec: AgentSpec, resolved?: ResolvedAgentModel): RenderResult {
  const frontmatterData: ParsedFields = { name: spec.name, description: spec.description };

  if (resolved?.model !== undefined) frontmatterData['model'] = resolved.model;
  const tools = agyToolsFor(spec.tools);

  if (tools.length > 0) frontmatterData['tools'] = tools;
  Object.assign(frontmatterData, spec.tool_extras?.agy);

  return { ext: agentFileExtensionForTool('agy'), content: matter.stringify(spec.instructions, frontmatterData) };
}

/** Reverse an agy agent: its `model` and `tools` are agy's own, so they go back as `tool_extras.agy`, never the team's. */
export function reverseFromAgy(filePath: string, content: string): ReverseResult {
  const result = reverseFromClaude(filePath, content);

  if (!result.ok) return result;
  const { model, tools, tool_extras, ...spec } = result.spec;
  const extras: ParsedFields = { ...tool_extras?.['claude'] };

  if (model !== undefined) extras['model'] = model;

  if (tools !== undefined) extras['tools'] = tools;

  return { ok: true, spec: Object.keys(extras).length > 0 ? { ...spec, tool_extras: { agy: extras } } : spec };
}

/** The subagent names Trae loads (docs.trae.ai/ide/subagents); it ignores a file with any other. */
const TRAE_AGENT_NAME = /^[A-Za-z](?:[A-Za-z0-9-]{0,48}[A-Za-z0-9])?$/;

/** Why teamai cannot give `tool` the agent `name` in `scope`, or null when it can. */
export function agentRejection({ tool, name, spec, scope }: {
  readonly tool: string; readonly name: string; readonly spec: AgentSpec | undefined; readonly scope: Scope;
}): string | null {
  if (tool !== 'trae' && tool !== 'trae-cn') return null;

  if (!TRAE_AGENT_NAME.test(name)) {
    return 'Trae loads a subagent only when its name starts with a letter, holds only letters, digits and -, ends with a letter or digit, and is at most 50 characters.';
  }

  const clashes = scope === 'user' || spec === undefined ? [] : traeExtrasClashes(spec);

  if (clashes.length === 0) return null;
  const pairs = clashes.map((key) => `tool_extras.trae.${key} and tool_extras.trae-cn.${key}`).join(', ');

  return `Trae and Trae CN read one project file, and ${pairs} differ. Give both editions the same value, or set it for one edition only.`;
}

/** Both editions' `tool_extras` but `model`, which differs per edition: what the project file they share takes. */
function traeEditionExtras(spec: AgentSpec) {
  const { model: _trae, ...trae } = spec.tool_extras?.['trae'] ?? {};
  const { model: _cn, ...cn } = spec.tool_extras?.['trae-cn'] ?? {};

  return { trae, cn };
}

/** The `tool_extras` keys the two Trae editions give different values, which their shared project file cannot carry. */
export function traeExtrasClashes(spec: AgentSpec): string[] {
  const { trae, cn } = traeEditionExtras(spec);

  return Object.keys(trae).filter((key) => key in cn && !isDeepStrictEqual(trae[key], cn[key]));
}

/**
 * Trae and Trae CN take `tools` as one comma-separated string, and a `model`
 * only from their own ids, which differ per edition. So the spec's own
 * `model` is left out. In a user scope, the edition's own `tool_extras` and
 * the model an alias or they give it are written; a project's `.trae/agents`
 * is read by both editions, so it gets both editions' `tool_extras` but no
 * model, and both render the same bytes (`agentRejection` skips a clash).
 */
function renderForTrae(spec: AgentSpec, tool: 'trae' | 'trae-cn', resolved: ResolvedAgentModel | undefined, scope: Scope | undefined): string {
  const isUser = scope === 'user';
  const { tools, ...rest } = withModel(spec, isUser ? resolved?.model : undefined);
  const { trae, cn } = traeEditionExtras(spec);
  const joined = traeTools(tools);

  return renderMarkdownAgent(rest, isUser ? toolExtrasFor(spec, tool) : { ...cn, ...trae }, joined === undefined ? undefined : { tools: joined });
}

/** Trae gives an agent with no `tools` every tool, and one with `tools: ''` none. */
function traeTools(tools: string[] | string | undefined): string | undefined {
  if (tools === undefined) return undefined;

  return Array.isArray(tools) ? tools.join(', ') : tools;
}

/** Reverse a Trae subagent: Claude's Markdown, with `tools` a comma-separated string. */
export function reverseFromTrae(filePath: string, content: string): ReverseResult {
  const result = reverseFromClaude(filePath, content);

  if (!result.ok) return result;
  const tools = result.spec.tools;

  if (tools !== undefined && !Array.isArray(tools)) result.spec.tools = tools.split(',').map((tool) => tool.trim()).filter(Boolean);

  return result;
}

/**
 * Render an AgentSpec for OpenCode.
 * Output: YAML frontmatter (.md). OpenCode derives the agent name from the
 * filename, so `name` is intentionally omitted from frontmatter. `mode` defaults
 * to `subagent` (teamai only syncs subagents). OpenCode's `tools` field is
 * deprecated in favor of `permission`, so the common `tools` list is not emitted;
 * a team that needs per-tool permissions carries them in tool_extras.opencode
 * (e.g. `permission: { edit: deny }`), which is flattened into the frontmatter.
 */
export function renderForOpencode(spec: AgentSpec, resolved?: ParsedFields): RenderResult {
  return renderPathNamedMarkdownAgent(spec, 'opencode', resolved);
}

function renderPathNamedMarkdownAgent(spec: AgentSpec, tool: 'opencode' | 'mimocode', resolved?: ParsedFields): RenderResult {
  const frontmatterData: ParsedFields = { description: spec.description, mode: 'subagent' };

  if (spec.model !== undefined) frontmatterData['model'] = spec.model;
  const fields = { ...frontmatterData, ...resolved, ...spec.tool_extras?.[tool] };

  return { ext: agentFileExtensionForTool(tool), content: matter.stringify(spec.instructions, fields) };
}

// ─── Internal render helpers ─────────────────────────────────────────────────

/**
 * Build a gray-matter .md file: YAML frontmatter (name/description/model?/tools?/extras) + body.
 */
function renderMarkdownAgent(spec: AgentSpec, extras?: ParsedFields, resolved?: ParsedFields): string {
  const frontmatterData: ParsedFields = {
    name: spec.name,
    description: spec.description,
  };

  if (spec.model !== undefined) {
    frontmatterData['model'] = spec.model;
  }

  if (spec.tools !== undefined && spec.tools.length > 0) {
    frontmatterData['tools'] = spec.tools;
  }

  // Resolved fields go before the extras, so an extras value overrides them.
  Object.assign(frontmatterData, resolved);

  // Flatten tool-private extras into frontmatter
  if (extras) {
    for (const [key, value] of Object.entries(extras)) {
      frontmatterData[key] = value;
    }
  }

  return matter.stringify(spec.instructions, frontmatterData);
}

/**
 * smol-toml's `stringify` always emits basic strings, so every newline in a
 * prompt becomes a literal `\n` escape and a 16-line prompt collapses into one
 * ~700-character line — unreadable in an editor and unreviewable in `git diff`.
 *
 * A multi-line literal string (`'''`) keeps real newlines and does no escape
 * processing, so the content round-trips byte-for-byte and this needs no
 * escaping logic. It is only usable when the value cannot terminate it early:
 * a body containing `'''`, a body ending in `'` (which would close the
 * delimiter), or control characters such as `\r` that a literal cannot carry.
 * Those fall back to the basic form, which escapes correctly.
 */
function canUseTomlLiteral(value: string): boolean {
  if (!value.includes('\n')) return false;

  if (value.includes("'''")) return false;

  if (value.endsWith("'")) return false;

  // Control characters a literal string cannot carry (`\r`, NUL, DEL, ...):
  // TOML 1.0 bans C0 other than tab and newline, plus DEL, and smol-toml
  // rejects the whole document on them. C1 (U+0080-U+009F) is allowed.
  if (/(?![\t\n\u0080-\u009f])\p{Cc}/u.test(value)) return false;

  return true;
}

/**
 * Render one string value as a TOML multi-line literal.
 *
 * The newline right after the opening delimiter is trimmed by the TOML spec,
 * so it is the delimiter's own and must not be doubled: `'''\nvalue'''`
 * round-trips exactly, while `'''\nvalue\n'''` appends a newline the value
 * never had (verified against smol-toml for values with and without a
 * trailing newline).
 */
function tomlStringLiteral(value: string): string {
  return `'''\n${value}'''`;
}

/**
 * Build a smol-toml TOML file: name/description/developer_instructions/model?/extras.
 * Note: `tools` is intentionally omitted from TOML output — Codex uses mcp_servers instead.
 */
function renderTomlAgent(spec: AgentSpec, extras?: ParsedFields, resolved?: ParsedFields): string {
  const tomlData: ParsedFields = {
    name: spec.name,
    description: spec.description,
    developer_instructions: spec.instructions,
  };

  if (spec.model !== undefined) {
    tomlData['model'] = spec.model;
  }

  // Resolved fields go before the extras, so an extras value overrides them.
  Object.assign(tomlData, resolved);

  // Flatten tool-private extras into top-level TOML fields
  if (extras) {
    for (const [key, value] of Object.entries(extras)) {
      tomlData[key] = value;
    }
  }

  // Render first, then substitute: a literal string is emitted verbatim, so the
  // multi-line values have to bypass `stringify` rather than be post-processed.
  const rendered = stringifyToml(tomlData);

  return Object.entries(tomlData)
    .reduce((text, [key, field]) => {
      const value = z.string().safeParse(field).data;

      if (value === undefined || !canUseTomlLiteral(value)) return text;
      const escaped = `${key} = ${JSON.stringify(value)}\n`;

      if (!text.includes(escaped)) return text;

      // A function replacement, not a string: the value is agent-authored
      // content, and a string replacement would let the $-sequences
      // ($&, $$, $', $`) expand inside it, silently eating dollars out of
      // shell instructions. The callback return value is used verbatim.
      return text.replace(escaped, () => `${key} = ${tomlStringLiteral(value)}\n`);
    }, rendered);
}

// ─── Reverse: tool-native format → AgentSpec ────────────────────────────────

/** Result of reversing a tool-native agent file. */
export type ReverseResult =
  | { ok: true; spec: AgentSpec }
  | { ok: false; reason: string };

/** Common fields that belong in the AgentSpec root (not tool_extras). */
const COMMON_CLAUDE_FIELDS = new Set(['name', 'description', 'model', 'tools']);
const COMMON_CURSOR_FIELDS = new Set(['agent_id', 'description', 'model', 'tools']);
const COMMON_COPILOT_FIELDS = new Set(['name', 'description', 'model', 'tools']);
const COMMON_CODEX_FIELDS = new Set(['name', 'description', 'developer_instructions', 'model']);
const COMMON_KIRO_FIELDS = new Set(['name', 'description', 'prompt', 'model', 'tools']);

// `mode` and `variant` stay in each tool's extras, not in the shared AgentSpec.
const COMMON_PATH_NAMED_MARKDOWN_FIELDS = new Set(['description', 'model']);

/** The front matter fields and trimmed body of a Markdown agent file, or why it cannot be read. */
type MarkdownAgentFile = { ok: true; fields: ParsedFields; body: string } | { ok: false; reason: string };

function readMarkdownAgent(content: string): MarkdownAgentFile {
  let parsed: matter.GrayMatterFile<string>;

  try {
    parsed = matter(content);
  } catch (err) {
    return { ok: false, reason: `parse error: ${err instanceof Error ? err.message : String(err)}` };
  }

  const fields = ParsedFieldsSchema.safeParse(parsed.data);

  if (!fields.success) return { ok: false, reason: 'parse error: front matter holds a value that is not text, a number, a date, a list or a mapping' };

  return { ok: true, fields: fields.data, body: parsed.content.trim() };
}

/**
 * Reverse a Claude-format .md file into an AgentSpec.
 * claude-internal reuses this same function.
 *
 * @param filePath - Absolute path, used to derive the agent name.
 * @param content  - File content string.
 */
export function reverseFromClaude(filePath: string, content: string): ReverseResult {
  const read = readMarkdownAgent(content);

  if (!read.ok) return read;
  const { fields: fm, body } = read;

  const name = AgentTextFieldSchema.parse(fm['name']) ?? path.basename(filePath, '.md');

  if (!name) return { ok: false, reason: 'missing field name' };
  const description = AgentTextFieldSchema.parse(fm['description']);

  if (!description) return { ok: false, reason: 'missing field description' };

  if (!body) return { ok: false, reason: 'missing field instructions (empty body)' };

  // Collect non-common frontmatter fields as tool_extras
  const extras: ParsedFields = {};

  for (const [key, value] of Object.entries(fm)) {
    if (!COMMON_CLAUDE_FIELDS.has(key)) {
      extras[key] = value;
    }
  }

  const spec: AgentSpec = {
    name,
    description,
    instructions: body,
  };

  const model = AgentTextFieldSchema.parse(fm['model']);

  if (model !== undefined) spec.model = model;
  const tools = AgentToolsFieldSchema.parse(fm['tools']);

  if (tools !== undefined) spec.tools = tools;

  if (Object.keys(extras).length > 0) spec.tool_extras = { claude: extras };

  return { ok: true, spec };
}

/** Reverse a Copilot `.agent.md` profile into TeamAI's canonical agent spec. */
export function reverseFromCopilot(filePath: string, content: string): ReverseResult {
  const read = readMarkdownAgent(content);

  if (!read.ok) return read;
  const { fields: fm, body } = read;
  const stem = agentStemFromFilename(path.basename(filePath));
  const name = AgentTextFieldSchema.parse(fm['name']) ?? stem;

  if (!name) return { ok: false, reason: 'missing field name' };
  const description = AgentTextFieldSchema.parse(fm['description']);

  if (!description) return { ok: false, reason: 'missing field description' };

  if (!body) return { ok: false, reason: 'missing field instructions (empty body)' };

  const extras: ParsedFields = {};

  for (const [key, value] of Object.entries(fm)) {
    if (!COMMON_COPILOT_FIELDS.has(key)) extras[key] = value;
  }

  const spec: AgentSpec = {
    name,
    description,
    instructions: body,
  };

  const model = AgentTextFieldSchema.parse(fm['model']);

  if (model !== undefined) spec.model = model;
  const tools = AgentToolsFieldSchema.parse(fm['tools']);

  if (tools !== undefined) spec.tools = tools;

  if (Object.keys(extras).length > 0) spec.tool_extras = { copilot: extras };

  return { ok: true, spec };
}

/**
 * Reverse a CodeBuddy-format .md file into an AgentSpec.
 * Format is identical to Claude, but tool_extras key is 'codebuddy'.
 */
export function reverseFromCodebuddy(filePath: string, content: string): ReverseResult {
  const result = reverseFromClaude(filePath, content);

  if (!result.ok) return result;

  const spec = result.spec;

  // Move extras from 'claude' to 'codebuddy'
  if (spec.tool_extras?.['claude']) {
    spec.tool_extras = { codebuddy: spec.tool_extras['claude'] };
  }

  return { ok: true, spec };
}

/**
 * Reverse a JoyCode-format .md file into an AgentSpec.
 * Its common Markdown format matches Claude; private fields are namespaced to
 * tool_extras.joycode so a pull/push round trip keeps tool-specific metadata.
 */
export function reverseFromJoycode(filePath: string, content: string): ReverseResult {
  const result = reverseFromClaude(filePath, content);

  if (!result.ok) return result;

  const spec = result.spec;

  if (spec.tool_extras?.['claude']) {
    spec.tool_extras = { joycode: spec.tool_extras['claude'] };
  }

  return { ok: true, spec };
}

/**
 * Reverse a WorkBuddy-format .md file into an AgentSpec.
 * Format is identical to Claude, but tool_extras key is 'workbuddy'.
 */
export function reverseFromWorkbuddy(filePath: string, content: string): ReverseResult {
  const result = reverseFromClaude(filePath, content);

  if (!result.ok) return result;

  const spec = result.spec;

  // Move extras from 'claude' to 'workbuddy'
  if (spec.tool_extras?.['claude']) {
    spec.tool_extras = { workbuddy: spec.tool_extras['claude'] };
  }

  return { ok: true, spec };
}

/**
 * Reverse a Muse Code .md file. Its `tools` are Muse Code's names
 * (`read_file`), which no other tool has, so like OpenCode's they stay in
 * tool_extras.muse, which the Muse render reads ahead of the canonical `tools`.
 */
export function reverseFromMuse(filePath: string, content: string): ReverseResult {
  const result = reverseFromClaude(filePath, content);

  if (!result.ok) return result;

  const { tools, tool_extras, ...spec } = result.spec;
  const extras: ParsedFields = { ...tool_extras?.['claude'] };

  if (tools !== undefined) extras['tools'] = tools;

  return { ok: true, spec: Object.keys(extras).length > 0 ? { ...spec, tool_extras: { muse: extras } } : spec };
}

/**
 * Reverse a Kiro JSON agent config. The TeamAI-managed `agentSpawn` entry is a
 * local delivery detail, so it is removed before remaining private fields are
 * returned under `tool_extras.kiro`.
 */
export function reverseFromKiro(filePath: string, content: string): ReverseResult {
  let parsed: ParsedFields;

  try {
    const config = ParsedFieldsSchema.safeParse(JSON.parse(content));

    if (!config.success) return { ok: false, reason: 'agent config must be a JSON object' };
    parsed = config.data;
  } catch (err) {
    return { ok: false, reason: `parse error: ${err instanceof Error ? err.message : String(err)}` };
  }

  const name = AgentTextFieldSchema.parse(parsed['name']) ?? path.basename(filePath, '.json');

  if (!name) return { ok: false, reason: 'missing field name' };
  const description = AgentTextFieldSchema.parse(parsed['description']);

  if (!description) return { ok: false, reason: 'missing field description' };
  const prompt = AgentTextFieldSchema.parse(parsed['prompt']);

  if (!prompt) return { ok: false, reason: 'missing field prompt' };

  const collected: ParsedFields = {};

  for (const [key, value] of Object.entries(parsed)) {
    if (!COMMON_KIRO_FIELDS.has(key)) collected[key] = value;
  }

  const extras = withoutManagedKiroHooks(collected);

  const spec: AgentSpec = {
    name,
    description,
    instructions: prompt,
  };

  const model = AgentTextFieldSchema.parse(parsed['model']);

  if (model !== undefined) spec.model = model;
  const tools = AgentToolsFieldSchema.parse(parsed['tools']);

  if (tools !== undefined) spec.tools = tools;

  if (Object.keys(extras).length > 0) spec.tool_extras = { kiro: extras };

  return { ok: true, spec };
}

/**
 * Reverse a Codex-format .toml file into an AgentSpec.
 * codex-internal reuses this same function.
 *
 * @param filePath - Absolute path, used to derive the agent name.
 * @param content  - File content string.
 */
export function reverseFromCodex(filePath: string, content: string): ReverseResult {
  let parsed: ParsedFields;

  try {
    parsed = parseToml(content);
  } catch (err) {
    return { ok: false, reason: `parse error: ${err instanceof Error ? err.message : String(err)}` };
  }

  const name = AgentTextFieldSchema.parse(parsed['name']) ?? path.basename(filePath, '.toml');

  if (!name) return { ok: false, reason: 'missing field name' };
  const description = AgentTextFieldSchema.parse(parsed['description']);

  if (!description) return { ok: false, reason: 'missing field description' };
  const instructions = AgentTextFieldSchema.parse(parsed['developer_instructions']);

  if (!instructions) return { ok: false, reason: 'missing field developer_instructions' };

  // Collect non-common fields as tool_extras
  const extras: ParsedFields = {};

  for (const [key, value] of Object.entries(parsed)) {
    if (!COMMON_CODEX_FIELDS.has(key)) {
      extras[key] = value;
    }
  }

  const spec: AgentSpec = {
    name,
    description,
    instructions,
  };

  const model = AgentTextFieldSchema.parse(parsed['model']);

  if (model !== undefined) spec.model = model;

  if (Object.keys(extras).length > 0) spec.tool_extras = { codex: extras };

  return { ok: true, spec };
}

/**
 * Reverse a Cursor-format .md file into an AgentSpec.
 * Uses agent_id instead of name in the frontmatter.
 */
export function reverseFromCursor(filePath: string, content: string): ReverseResult {
  const read = readMarkdownAgent(content);

  if (!read.ok) return read;
  const { fields: fm, body } = read;

  const name = AgentTextFieldSchema.parse(fm['agent_id']) ?? path.basename(filePath, '.md');

  if (!name) return { ok: false, reason: 'missing field agent_id' };
  const description = AgentTextFieldSchema.parse(fm['description']);

  if (!description) return { ok: false, reason: 'missing field description' };

  if (!body) return { ok: false, reason: 'missing field instructions (empty body)' };

  // Collect non-common frontmatter fields as tool_extras
  const extras: ParsedFields = {};

  for (const [key, value] of Object.entries(fm)) {
    if (!COMMON_CURSOR_FIELDS.has(key)) {
      extras[key] = value;
    }
  }

  const spec: AgentSpec = {
    name,
    description,
    instructions: body,
  };

  const model = AgentTextFieldSchema.parse(fm['model']);

  if (model !== undefined) spec.model = model;
  const tools = AgentToolsFieldSchema.parse(fm['tools']);

  if (tools !== undefined) spec.tools = tools;

  if (Object.keys(extras).length > 0) spec.tool_extras = { cursor: extras };

  return { ok: true, spec };
}

/**
 * Reverse an OpenCode-format .md file into an AgentSpec.
 * The agent name is derived from the filename (OpenCode has no `name` in
 * frontmatter). Non-common frontmatter fields (mode, permission, temperature, …)
 * are collected into tool_extras.opencode.
 */
export function reverseFromOpencode(filePath: string, content: string): ReverseResult {
  return reversePathNamedMarkdownAgent('opencode', path.basename(filePath, '.md'), content);
}

function reverseFromMimocode(filePath: string, content: string): ReverseResult {
  return reversePathNamedMarkdownAgent('mimocode', agentStemFromFilename(filePath, 'mimocode') ?? '', content);
}

function reversePathNamedMarkdownAgent(tool: 'opencode' | 'mimocode', name: string, content: string): ReverseResult {
  const read = readMarkdownAgent(content);

  if (!read.ok) return read;
  const { fields: fm, body } = read;

  if (!name) return { ok: false, reason: 'missing agent name (empty filename)' };
  const description = AgentTextFieldSchema.parse(fm['description']);

  if (!description) return { ok: false, reason: 'missing field description' };

  if (!body) return { ok: false, reason: 'missing field instructions (empty body)' };

  // Collect non-common frontmatter fields as tool_extras
  const extras: ParsedFields = {};

  for (const [key, value] of Object.entries(fm)) {
    if (!COMMON_PATH_NAMED_MARKDOWN_FIELDS.has(key)) {
      extras[key] = value;
    }
  }

  const spec: AgentSpec = {
    name,
    description,
    instructions: body,
  };

  const model = AgentTextFieldSchema.parse(fm['model']);

  if (model !== undefined) spec.model = model;

  if (Object.keys(extras).length > 0) spec.tool_extras = { [tool]: extras };

  return { ok: true, spec };
}

// ─── Merge multi-tool reverse results ───────────────────────────────────────

/** Conflict details when merging results from multiple tools. */
export interface MergeConflict {
  field: string;
  /** Each side's value; an absent one is left out of the report. */
  values: Record<string, ParsedValue | undefined>;
}

/** Result of merging multiple tool AgentSpecs into one canonical AgentSpec. */
export type MergeResult =
  | { ok: true; spec: AgentSpec }
  | { ok: false; conflicts: MergeConflict[] };

/** Common fields subject to conflict detection during merge. */
const MERGE_COMMON_FIELDS = [
  'name',
  'description',
  'instructions',
  'model',
  'tools',
] as const satisfies ReadonlyArray<keyof AgentSpec>;

/**
 * Merge AgentSpec results from multiple tools into a single canonical AgentSpec.
 *
 * Common fields (name, description, instructions, model, tools) are compared
 * across tools — any discrepancy is reported as a conflict.
 * Tool-private fields (tool_extras) are merged by union, as they are independent.
 *
 * @param perTool - Map of tool name → AgentSpec (only successful reverses included).
 * @returns Merged spec if all common fields agree, or conflict details otherwise.
 */
export function mergeReverseResults(
  perTool: Readonly<Record<string, AgentSpec>>,
): MergeResult {
  const entries = Object.entries(perTool);

  if (entries.length === 0) {
    return { ok: false, conflicts: [{ field: 'all', values: {} }] };
  }

  if (entries.length === 1) {
    return { ok: true, spec: entries[0][1] };
  }

  const conflicts: MergeConflict[] = [];

  // Check each common field for discrepancies
  for (const field of MERGE_COMMON_FIELDS) {
    const valuesByTool: ParsedFields = {};

    for (const [tool, spec] of entries) {
      const value = spec[field];

      if (value !== undefined) {
        valuesByTool[tool] = value;
      }
    }

    if (Object.keys(valuesByTool).length === 0) continue;

    // Normalize: convert to JSON for deep comparison
    const uniqueValues = new Set(Object.values(valuesByTool).map((v) => JSON.stringify(v)));

    if (uniqueValues.size > 1) {
      conflicts.push({ field, values: valuesByTool });
    }
  }

  if (conflicts.length > 0) {
    return { ok: false, conflicts };
  }

  // All common fields agree — pick values from first spec, merge tool_extras
  const baseSpec = { ...entries[0][1] };
  const mergedExtras: Record<string, ParsedFields> = {};

  for (const [, spec] of entries) {
    if (spec.tool_extras) {
      for (const [toolKey, extras] of Object.entries(spec.tool_extras)) {
        mergedExtras[toolKey] = { ...mergedExtras[toolKey], ...extras };
      }
    }
  }

  if (Object.keys(mergedExtras).length > 0) {
    baseSpec.tool_extras = mergedExtras;
  }

  return { ok: true, spec: baseSpec };
}

// ─── Dispatch helpers ─────────────────────────────────────────────────────────

/**
 * The tools whose extras also carry the keys another tool's extras set:
 * tclaude reads `tool_extras.claude`, tcodex `tool_extras.codex`. Model
 * alias inheritance is a separate, wider table (`ALIAS_BASE_TOOL`).
 */
// oxlint-disable-next-line teamai/tool-facts -- aliases: a tool left out keeps its own extras, the right default for a new tool
export const EXTRAS_BASE_TOOL: Readonly<Partial<Record<ToolName, ToolName>>> = { tclaude: 'claude', tcodex: 'codex' };

/**
 * The extras `tool` renders: its own `tool_extras.<tool>`. tclaude and tcodex
 * also fill the keys they lack from `claude` and `codex`; their own value wins.
 */
export function toolExtrasFor(spec: AgentSpec, tool: ToolName): ParsedFields | undefined {
  const extras = spec.tool_extras;
  const base = EXTRAS_BASE_TOOL[tool];

  return base ? { ...extras?.[base], ...extras?.[tool] } : extras?.[tool];
}

/**
 * The extras `tool` renders in `scope` from another tool's `tool_extras`,
 * which push cannot change from `tool`'s copy: tclaude's and tcodex's base
 * tool's, and in a project the other Trae edition's but `model`, as both
 * editions read one file.
 */
export function inheritedExtras(spec: AgentSpec, tool: ToolName, scope: Scope | undefined): { readonly from: ToolName; readonly extras: ParsedFields } | undefined {
  if (scope !== 'user' && (tool === 'trae' || tool === 'trae-cn')) {
    const { trae, cn } = traeEditionExtras(spec);

    return tool === 'trae' ? { from: 'trae-cn', extras: cn } : { from: 'trae', extras: trae };
  }

  const base = EXTRAS_BASE_TOOL[tool];

  return base === undefined ? undefined : { from: base, extras: spec.tool_extras?.[base] ?? {} };
}

/** The agent-file field `tool` reads a reasoning effort from, if it has one. */
export function agentEffortField(tool: ToolName): string | undefined {
  switch (tool) {
    case 'claude':
    case 'claude-internal':
    case 'tclaude':
    case 'codebuddy':
    case 'qoder':
    case 'qoder-cn':
      return 'effort';
    case 'codex':
    case 'codex-internal':
    case 'tcodex':
      return 'model_reasoning_effort';
    case 'opencode':
    case 'mimocode':
      return 'variant';
    default:
      return undefined;
  }
}

/** A model and effort resolved for one tool, replacing the spec's own `model`. */
export interface ResolvedAgentModel {
  model?: string;
  effort?: string;
}

/**
 * Render an AgentSpec for the specified tool.
 *
 * With `resolved`, its model replaces `spec.model` (none when it has none) and
 * its effort is written in the tool's effort field, both before the extras.
 *
 * @param spec - The agent specification.
 * @param tool - Target tool name.
 * @param resolved - The model and effort resolved for this tool, if any.
 * @param scope - The scope the copy lands in: Trae writes an edition's model only in a user scope.
 * @returns Rendered file extension and content.
 */
export function renderForTool(spec: AgentSpec, tool: ToolName, resolved?: ResolvedAgentModel, scope?: Scope): RenderResult {
  const target = resolved ? withModel(spec, resolved.model) : spec;
  const effortField = agentEffortField(tool);
  const fields = effortField && resolved?.effort !== undefined ? { [effortField]: resolved.effort } : undefined;
  const ext = agentFileExtensionForTool(tool);

  switch (tool) {
    case 'claude':
    case 'claude-internal':
    case 'tclaude':
      return { ext, content: renderMarkdownAgent(target, toolExtrasFor(spec, tool), fields) };
    case 'codex':
    case 'codex-internal':
    case 'tcodex':
      return { ext, content: renderTomlAgent(target, toolExtrasFor(spec, tool), fields) };
    case 'codebuddy':
    case 'qoder':
    case 'qoder-cn':
    case 'zcode':
    case 'omp':
      return { ext, content: renderMarkdownAgent(target, toolExtrasFor(spec, tool), fields) };
    case 'cursor': return renderForCursor(target);
    case 'copilot': return renderForCopilot(target);
    case 'joycode': return renderForJoycode(target);
    case 'kiro': return renderForKiro(target);
    case 'opencode':
    case 'mimocode':
      return renderPathNamedMarkdownAgent(target, tool, fields);
    case 'workbuddy':
    case 'workbuddypro':
      return renderForWorkbuddy(target);
    case 'muse': return renderForMuse(target);
    case 'agy': return renderForAgy(spec, resolved);
    case 'grok':
      return { ext, content: renderMarkdownAgent(target, toolExtrasFor(spec, tool), fields) };
    case 'trae':
    case 'trae-cn':
      return { ext, content: renderForTrae(spec, tool, resolved, scope) };
  }
}

function withModel(spec: AgentSpec, model: string | undefined): AgentSpec {
  const { model: _replaced, ...rest } = spec;

  return model === undefined ? rest : { ...rest, model };
}

/**
 * Dispatch reverse parsing to the correct function for each tool, keying the
 * extras by that tool: several tools share a parser, and each renders its own key.
 */
export function reverseByTool(tool: ToolName, filePath: string, content: string): ReverseResult {
  const result = reverseByParser(tool, filePath, content);
  const extras = result.ok ? Object.values(result.spec.tool_extras ?? {})[0] : undefined;

  if (result.ok && extras) result.spec.tool_extras = { [tool]: extras };

  return result;
}

function reverseByParser(tool: ToolName, filePath: string, content: string): ReverseResult {
  switch (tool) {
    case 'claude':
    case 'claude-internal':
    case 'tclaude':
      return reverseFromClaude(filePath, content);
    case 'codebuddy':
      return reverseFromCodebuddy(filePath, content);
    case 'codex':
    case 'codex-internal':
    case 'tcodex':
      return reverseFromCodex(filePath, content);
    case 'cursor':
      return reverseFromCursor(filePath, content);
    case 'copilot':
      return reverseFromCopilot(filePath, content);
    case 'joycode':
      return reverseFromJoycode(filePath, content);
    case 'qoder':
      return reverseFromClaude(filePath, content);
    case 'qoder-cn':
      return reverseFromClaude(filePath, content);
    case 'kiro':
      return reverseFromKiro(filePath, content);
    case 'zcode':
      return reverseFromClaude(filePath, content);
    case 'omp':
      return reverseFromClaude(filePath, content);
    case 'opencode':
      return reverseFromOpencode(filePath, content);
    case 'mimocode':
      return reverseFromMimocode(filePath, content);
    case 'workbuddy':
    case 'workbuddypro':
      return reverseFromWorkbuddy(filePath, content);
    case 'muse':
      return reverseFromMuse(filePath, content);
    case 'agy':
      return reverseFromAgy(filePath, content);
    case 'grok':
      return reverseFromClaude(filePath, content);
    case 'trae':
    case 'trae-cn':
      return reverseFromTrae(filePath, content);
  }
}
