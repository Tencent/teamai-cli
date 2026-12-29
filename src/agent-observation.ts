/**
 * What one pass of a step ran as (#1176): the definition and how the launch
 * applied it, the tool and its version, the requested and reported model and
 * effort, the team revision delivered to the checkout, the project commit, the
 * CLI version and the driver kind, with a fingerprint over the parts two
 * passes can be compared by.
 *
 * A driver reports what it observed (`ReportedAgent`); the engine settles it
 * (`settleObservation`), stamping what it owns and dropping what is not shaped
 * like a name, so the value it saves is the value a run record publishes.
 * Readers of a record get `RecordedAgent`, which also covers the string
 * `agent` of records written before.
 */
import crypto from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { RecallObservation } from './recall-provenance.js';
import { getAgentVersion } from './agent-version.js';
import { getCurrentVersion } from './package-info.js';
import { recordedUnchanged } from './resources/delivered-copies.js';
import { DeliverySelectionSchema, SKILL_NAME_REGEX, type LocalConfig } from './types.js';
import { getHeadState, type HeadState } from './utils/git.js';
import type { TeamDelivery } from './pull.js';

/**
 * A model as a driver reports it, such as `claude-sonnet-4.6` or `anthropic/claude-sonnet-4.6@2026`. A report is free
 * text, so a record carries one only when it is shaped like a name: no leading "/", no drive such as "C:", no ":/" as
 * in a URL, no "..", no spaces, and at most 80 characters.
 */
const NAME = /^(?![A-Za-z]:)(?!.*:\/)(?!.*\.\.)[A-Za-z0-9][A-Za-z0-9._:@/-]{0,79}$/;

/** A tool name, version or effort, such as `claude`, `2.1.301` or `high`: a name with no "/" or ":", which only models need. */
const LABEL = /^[A-Za-z0-9][A-Za-z0-9._@-]{0,79}$/;
const COMMIT = /^[0-9a-f]{40}([0-9a-f]{24})?$/;

const Name = z.string().regex(NAME);

/** What the checkout was delivered for: the pull's `DeliverySelection`, and the workspace children it kept (#913). */
const Selection = DeliverySelectionSchema.extend({ children: z.string().optional() });

type TeamSelection = z.infer<typeof Selection>;

const Label = z.string().regex(LABEL);
const Applied = z.enum(['main', 'prompt', 'subagent']);

/** The model asked for, the one the tool reports and the alias asked for, each kept only when shaped like a name. */
export const ObservedModelSchema = z.object({ requested: Name.optional(), reported: Name.optional(), alias: Name.optional() });

export type ObservedModel = z.infer<typeof ObservedModelSchema>;

export const ObservedEffortSchema = z.object({ requested: Label.optional(), reported: Label.optional() });

export type ObservedEffort = z.infer<typeof ObservedEffortSchema>;

/** A checkout's commit, and whether tracked files were modified there. */
export const CommitStateSchema = z.object({ commit: z.string().regex(COMMIT), dirty: z.boolean() });

export type CommitState = z.infer<typeof CommitStateSchema>;

/** What one pass of a step ran as. Every field is best effort: absent when not observed, never inferred. */
export const AgentObservationSchema = z.object({
  v: z.literal(1),
  definition: z.object({ name: z.string().min(1), applied: Applied.optional() }).optional(),
  tool: z.object({ name: Label, version: Label.optional() }),
  model: ObservedModelSchema.optional(),
  effort: ObservedEffortSchema.optional(),
  team: z.object({ revision: z.string().regex(COMMIT), localChanges: z.boolean(), selection: Selection.optional() }).optional(),
  project: CommitStateSchema.optional(),
  teamai: z.string(),
  driver: z.string(),
  fingerprint: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  recall: RecallObservation.optional(),
});

export type AgentObservation = z.infer<typeof AgentObservationSchema>;

/** The team skills a pass or session loaded, by name. Absent when nothing observed them, so `[]` means none was loaded. */
export const UsedSchema = z.object({ skills: z.array(z.string().min(1)) });

export type Used = z.infer<typeof UsedSchema>;

/**
 * What a driver may report. It has no key the engine owns (definition.name, teamai, driver) and no fingerprint. Zod
 * strips those keys, so a driver that sends them is accepted and ignored. `tool.name` and `model.reported` count only
 * when the report has no flat `tool` or `model`. Values are plain strings: one not shaped like a name is dropped when
 * the pass settles, not rejected.
 */
export const ReportedAgentSchema = z.object({
  recall: RecallObservation.optional(),
  definition: z.object({ applied: Applied.optional() }).optional(),
  tool: z.object({ name: z.string().optional(), version: z.string().optional() }).optional(),
  model: z.object({ requested: z.string().optional(), reported: z.string().optional(), alias: z.string().optional() }).optional(),
  effort: z.object({ requested: z.string().optional(), reported: z.string().optional() }).optional(),
  // The role a workflow copy ran with is teamai's to say, from the clone it prepared: a driver's is dropped.
  team: z.object({ revision: z.string(), localChanges: z.boolean(), selection: Selection.omit({ stepRole: true }).optional() }).optional(),
  project: z.object({ commit: z.string(), dirty: z.boolean() }).optional(),
});

export type ReportedAgent = z.infer<typeof ReportedAgentSchema>;

/** What teamai observed in a clone it prepared, as its receipt keeps it: a report's fields, and the role the clone ran with. */
export const PreparedAgentSchema = ReportedAgentSchema.extend({
  team: z.object({ revision: z.string(), localChanges: z.boolean(), selection: Selection.optional() }).optional(),
});

export type PreparedAgent = z.infer<typeof PreparedAgentSchema>;

const DefinitionOnlySchema = z.object({ definition: z.object({ name: z.string().min(1) }) });

/**
 * A step entry's `agent` as a reader finds it: a full observation, or only the definition's name, for a record written
 * before #1176 and for a pass nothing observed, such as a skipped step.
 */
export type RecordedAgent = AgentObservation | z.infer<typeof DefinitionOnlySchema>;

export function isRecordableName(value: string): boolean {
  return NAME.test(value);
}

export function isRecordableLabel(value: string): boolean {
  return LABEL.test(value);
}

/** What a launch hands the observer. */
export type ToolLaunch = {
  /** Locates the checkout record: the driver's config, not the step's cwd, which may be a subdirectory. */
  config: LocalConfig;
  /** The exact tool id launched; a version is detected only under this id. */
  tool: string;
  cwd: string;
  definition?: {
    /** The deployed file's stem, the key of `agentModels`. */
    stem: string;
    /** The absolute path the launch read, the key of `delivered`. */
    file: string;
    /** The definition's model the launch passes on argv (Codex, OpenCode); absent when the tool reads its own file. */
    model?: string;
    /** The definition's effort the launch passes on argv with its model (an OpenCode variant). */
    effort?: string;
  };
  /** The model the step or its `defaults.model` chose, which the launch passes on argv in place of the definition's. */
  chosen?: { model: string; effort?: string; alias?: string };
  /** A session start whose own pull follows and marks what it changes (`teamDelivery`). */
  beforeOwnPull?: boolean;
  /** The checkout's git state when the launch already read it, null when it found none; read here otherwise. */
  head?: HeadState | null;
  /** The checkout's pull record when the launch already read it (`teamDelivery`), null when it found none; read here otherwise. */
  delivery?: TeamDelivery | null;
};

/** Observe a launch before the tool starts. Never throws: each field it cannot observe is left out. */
export async function observeLaunch(launch: ToolLaunch): Promise<ReportedAgent> {
  const [version, checkout] = await Promise.all([getAgentVersion(launch.tool), observeCheckout(launch)]);
  const observed: ReportedAgent = {};

  if (version) observed.tool = { version };

  return { ...observed, ...checkout };
}

/**
 * What `observeLaunch` reads from the checkout and the pull record, without running the tool for its version: teamai's
 * own reading, so it keeps the role a workflow copy was delivered for.
 */
export async function observeCheckout(launch: ToolLaunch): Promise<PreparedAgent> {
  const { teamDelivery } = await import('./pull.js');

  const [delivery, head] = await Promise.all([
    launch.delivery !== undefined ? launch.delivery : teamDelivery(launch.config, launch.tool, { beforeOwnPull: launch.beforeOwnPull }).catch(() => undefined),
    launch.head !== undefined ? launch.head : getHeadState(launch.cwd).catch(() => null),
  ]);

  const record = delivery?.record;
  const definition = launch.definition;

  const resolved = definition && await recordedUnchanged(record?.delivered, definition.file)
    ? record?.agentModels?.[definition.stem]?.[launch.tool]
    : undefined;

  const { chosen } = launch;

  const model = chosen
    ? names({ requested: chosen.model, alias: chosen.alias })
    : definition?.model
      ? names({ requested: definition.model, alias: resolved?.model === definition.model ? resolved.alias : undefined })
      // With no model on argv, the tool runs the one its deployed file sets, as the pull recorded it.
      : definition ? names({ requested: resolved?.model, alias: resolved?.alias }) : undefined;

  // The effort requested is the one the launch passes on argv. Claude does not apply an agent file's `effort:` under
  // `--agent`, so the file's value is not what ran.
  const effort = names({ requested: chosen ? chosen.effort : definition?.effort }, LABEL);
  // A record an older CLI wrote does not say what it was delivered for, so it names no team.
  const selection = delivery?.complete ? delivery.record.selection : undefined;

  const observed: ReportedAgent = {};

  if (model) observed.model = model;

  if (effort) observed.effort = effort;

  if (delivery?.complete && selection) {
    const delivered: TeamSelection = { ...selection };

    if (delivery.record.children) delivered.children = delivery.record.children;

    observed.team = {
      revision: delivery.commit,
      localChanges: !await allUnchanged({ ...delivery.record.commandHashes, ...delivery.record.delivered }),
      selection: delivered,
    };
  }

  if (head) observed.project = { commit: head.head, dirty: head.dirty };

  return observed;
}

/** `values` without those not shaped like a model name, or undefined when none is left. */
export function observedModel(values: { requested?: string; reported?: string; alias?: string }): ObservedModel | undefined {
  return names(values);
}

/** `values` without those not shaped like an effort, or undefined when none is left. */
export function observedEffort(values: { requested?: string; reported?: string }): ObservedEffort | undefined {
  return names(values, LABEL);
}

function names<T extends Record<string, string | undefined>>(values: T, pattern = NAME): Partial<T> | undefined {
  const kept = Object.fromEntries(Object.entries(values).filter(([, value]) => value !== undefined && pattern.test(value)));

  // SAFETY: kept holds only entries of `values`, so each key is a key of T and each value that key's T value.
  return Object.keys(kept).length > 0 ? kept as Partial<T> : undefined;
}

async function allUnchanged(delivered: Record<string, string>): Promise<boolean> {
  const unchanged = await Promise.all(Object.keys(delivered).map((file) => recordedUnchanged(delivered, file)));

  return unchanged.every(Boolean);
}

/**
 * The observation a pass settles with: the report's agent, filtered to name-shaped values, plus what the engine owns,
 * and its fingerprint. `definition` is the step's `agent:`; the driver's `applied` is kept only when the step has one.
 * Undefined when the report has no agent, or its tool is not shaped like a name.
 */
export function settleObservation(
  report: { agent?: ReportedAgent; tool?: string; model?: string; driver: { kind: string } },
  definition: string | undefined,
): AgentObservation | undefined {
  const reported = report.agent;
  const tool = report.tool ?? reported?.tool?.name;

  if (!reported || !tool || !LABEL.test(tool)) return undefined;

  const model = names({
    requested: reported.model?.requested,
    reported: report.model ?? reported.model?.reported,
    alias: reported.model?.alias,
  });

  const effort = names({ requested: reported.effort?.requested, reported: reported.effort?.reported }, LABEL);
  const team = reported.team && COMMIT.test(reported.team.revision) ? reported.team : undefined;
  const project = reported.project && COMMIT.test(reported.project.commit) ? reported.project : undefined;
  const version = !reported.tool?.name || reported.tool.name === tool ? reported.tool?.version : undefined;
  const applied = reported.definition?.applied;

  // Built in parts so the record keeps its key order: v, definition, tool, what was observed, then what the engine owns.
  const head: Pick<AgentObservation, 'v' | 'definition'> = { v: 1 };

  if (definition) {
    head.definition = { name: definition };

    if (applied) head.definition.applied = applied;
  }

  const toolEntry: AgentObservation['tool'] = { name: tool };

  if (version && LABEL.test(version)) toolEntry.version = version;
  const observed: Pick<AgentObservation, 'model' | 'effort' | 'team' | 'project'> = {};

  if (model) observed.model = model;

  if (effort) observed.effort = effort;

  if (team) observed.team = team;

  if (project) observed.project = project;
  const observation: AgentObservation = { ...head, tool: toolEntry, ...observed, teamai: getCurrentVersion(), driver: report.driver.kind };

  if (reported.recall) observation.recall = reported.recall;

  const fingerprint = fingerprintOf(observation);

  return fingerprint ? { ...observation, fingerprint } : observation;
}

/**
 * The sha256 of the comparable parts as recorded, or undefined when they do not name what ran: no model, no team
 * revision, or a checkout with local changes. It claims only that these parts are equal. The project, the CLI and the
 * driver are outside it, and so are the member's own config and hook context.
 */
function fingerprintOf(observation: AgentObservation): string | undefined {
  const { v, definition, tool, model, effort, team } = observation;

  if (!(model?.requested ?? model?.reported) || !team || team.localChanges) return undefined;

  return crypto.createHash('sha256').update(canonicalJson({ v, definition, tool, model, effort, team }), 'utf8').digest('hex');
}

/** What canonicalJson takes: the parts of an observation, whose optional fields may be undefined. */
type CanonicalValue = string | number | boolean | null | undefined | readonly CanonicalValue[] | { readonly [key: string]: CanonicalValue };

/** JSON with object keys sorted at every depth, undefined values left out, and no whitespace. An array is keyed by index. */
function canonicalJson(value: CanonicalValue): string {
  if (value instanceof Object) {
    const entries = Object.entries(value).filter(([, item]) => item !== undefined).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));

    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(',')}}`;
  }

  return JSON.stringify(value);
}

/** The `agent` field of a report payload: the agent it reports, or an `invalid_report` message for its first wrong JSON type. */
const ReportedAgentFieldSchema = ReportedAgentSchema
  .transform((agent): ReportedAgent | string => agent)
  .catch(({ error }) => {
    const issue = error.issues[0];
    const field = ['agent', ...(issue?.path ?? [])].join('.');

    return issue?.code === 'invalid_type' ? `${field} must be ${article(issue.expected)}` : `${field} is invalid`;
  });

/** Parse the `agent` field of a report payload, or return an `invalid_report` message for a wrong JSON type. */
export const parseReportedAgent = ReportedAgentFieldSchema.parse;

function article(type: string): string {
  return /^[aeiou]/.test(type) ? `an ${type}` : `a ${type}`;
}

/**
 * The agent harness a recorded agent names, as a result shows it: the tool, the model and effort it reported or else
 * asked for, the role its knowledge came from, and the team revision delivered. `role.of` is `step` when the step ran
 * with a role of its own in a workflow copy, `member` when it ran with the member's roles.
 */
export type AgentHarness = {
  tool: string;
  model?: string;
  effort?: string;
  role?: { of: 'step' | 'member'; names: string[] };
  teamRevision?: string;
};

/** The harness `agent` names, or undefined when it observed no tool, as a record written before #1176. */
export function agentHarnessOf(agent: RecordedAgent | undefined): AgentHarness | undefined {
  if (!agent || !('tool' in agent)) return undefined;
  const model = agent.model?.reported ?? agent.model?.requested;
  const effort = agent.effort?.reported ?? agent.effort?.requested;
  const selection = agent.team?.selection;
  const memberRoles = selection ? [...selection.primaryRole !== undefined ? [selection.primaryRole] : [], ...selection.additionalRoles] : [];

  const role = selection?.stepRole !== undefined
    ? { of: 'step' as const, names: [selection.stepRole] }
    : memberRoles.length > 0 ? { of: 'member' as const, names: memberRoles } : undefined;

  const harness: AgentHarness = { tool: agent.tool.name };

  if (model !== undefined) harness.model = model;

  if (effort !== undefined) harness.effort = effort;

  if (role) harness.role = role;

  if (agent.team) harness.teamRevision = agent.team.revision;

  return harness;
}

/**
 * Whether two observations ran one harness: the same tool (its version included), model, effort, definition and team,
 * whoever's CLI and driver ran it, wherever. Without `comparesTeam`, the team is left out, as for session captures one
 * of which saw the team change.
 */
export function sameHarness(left: AgentObservation, right: AgentObservation, { comparesTeam = true }: { comparesTeam?: boolean } = {}): boolean {
  const parts = ({ tool, model, effort, definition, team }: AgentObservation) => ({ tool, model, effort, definition, team: comparesTeam ? team : undefined });

  return isDeepStrictEqual(parts(left), parts(right));
}

/** A part of the harness that differs between two passes; without `from` or `to` when that pass recorded none. */
export type HarnessChange =
  | { part: 'tool' | 'model' | 'effort' | 'teamRevision'; from?: string; to?: string }
  | { part: 'role'; from?: AgentHarness['role']; to?: AgentHarness['role'] };

/** The two ends of a changed part, each absent when its pass recorded none. */
type ChangeEnds<TValue> = { from?: TValue; to?: TValue };

function fromTo<TValue>(from: TValue | undefined, to: TValue | undefined): ChangeEnds<TValue> {
  const ends: ChangeEnds<TValue> = {};

  if (from !== undefined) ends.from = from;

  if (to !== undefined) ends.to = to;

  return ends;
}

const roleText = (role: AgentHarness['role']): string => (role ? `${role.of}:${role.names.join(',')}` : '');

/** What differs from the harness `before` to `after`, in the order the harness line names the parts. */
export function harnessChanges(before: AgentHarness, after: AgentHarness): HarnessChange[] {
  const changes: HarnessChange[] = [];

  for (const part of ['tool', 'model', 'effort'] as const) {
    if (before[part] !== after[part]) changes.push({ part, ...fromTo(before[part], after[part]) });
  }

  if (roleText(before.role) !== roleText(after.role)) changes.push({ part: 'role', ...fromTo(before.role, after.role) });

  if (before.teamRevision !== after.teamRevision) changes.push({ part: 'teamRevision', ...fromTo(before.teamRevision, after.teamRevision) });

  return changes;
}

/** A published entry's `agent`: the string of a record written before #1176 (empty for none), an observation, or only a definition. */
const RecordedAgentFieldSchema = z
  .union([
    z.string().transform((name): RecordedAgent | undefined => (name ? { definition: { name } } : undefined)),
    AgentObservationSchema,
    DefinitionOnlySchema,
  ])
  .optional()
  .catch(undefined);

/** Read a published entry's `agent`, old or new: a string as `{ definition: { name } }`, an observation as it is. */
export const readRecordedAgent = RecordedAgentFieldSchema.parse;

/**
 * Parse the `used` field of a report payload, or return an `invalid_report` message for a wrong JSON type. A skill not
 * shaped like a skill name, such as a path, is dropped, not rejected; a list that leaves nothing is no observation.
 */
const ReportedUsedFieldSchema = z
  .object({ skills: z.array(z.string()) })
  .transform(({ skills }): Used | undefined | string => {
    const named = [...new Set(skills.filter((skill) => SKILL_NAME_REGEX.test(skill)))].sort();

    return named.length > 0 || skills.length === 0 ? { skills: named } : undefined;
  })
  .catch('used must be an object whose skills is an array of skill names');

export const parseReportedUsed = ReportedUsedFieldSchema.parse;
