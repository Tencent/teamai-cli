import { ignorePersonalToolInstances } from './tool-instances.js';
import path from 'node:path';
import { z } from 'zod';
import { autoDetectInit, isUninitialized, loadTeamConfig, machineWorkflowAllowProblem } from './config.js';
import { resolveWorkflowEnv, type WorkflowEnv } from './env-resolution.js';
import { startedByPasses } from './scorers/engine-hooks.js';
import { FINISHED_WORKFLOW } from './scorers/judging-workflows.js';
import { PassScoring } from './scorers/pass-scoring.js';
import { Subject } from './scorers/subject.js';
import { log, PROGRESS_STREAMS_ENV, setStderrOnly, writeInfoLine } from '@teamai/shared/log';
import { signalPid } from '@teamai/shared/process-group';
import { collectEnvSecrets, redact, redactJson } from '@teamai/shared/redact';
import { definitionNeedsAiTool } from './workflow/describe.js';
import { admitStart, parseNextPayload, parseReport, parseResponsePayload, resumableSessions, withIgnored, type ParsedResponsePayload } from './workflow/engine.js';
import { resumeOrPublish, retryCommand } from './workflow/runtimes/retry-command.js';
import { claimOffered, publishRun, resumeRun, takeoverFor } from './workflow/handoff.js';
import { PublishedRuns, type Lack, type PublishedRun, type ResumableRun, type Taker } from './workflow-published-runs.js';
import { safeText } from './session-flow/session-cmd-shared.js';
import type { HandoffOwner } from './workflow/snapshot.js';
import { getRepoIdentity } from './session-flow/sync.js';
import { memberPlace, takeFleetAttempt } from './workflow/fleet/member.js';
import { DEFAULT_FLEET_POOL, listOpenAttempts, readOfferedMarker, woken, type OpenAttempt } from './workflow/fleet/record.js';
import { readableReportsWorktree, reportsRefusedMessage } from './utils/reports-branch.js';
import { callerProvenance, cancelRun, endRunsPartOf, respondProvenance, respondToHitl, restartCommand, retriedRunsAgain, retryStep } from './workflow/run-controls.js';
import { isIsolated, runCopyToMerge } from './workflow/workspace.js';
import { headCommit } from './workflow/worktree.js';
import { localStrictCan, personAnswers, runLocalDriver, STOP_SIGNALS, withDriverLock, type LocalDriverOptions } from './workflow/drivers/local/local-driver.js';
import { definedDrive, driveRun, unsupportedDriver } from './workflow-drive.js';
import { awaitsLine, awaitsOf, driveByDefault, leftOpenLine, type DefaultDrive, drivesHere } from './default-driver.js';
import { LOCAL_DRIVER, parseDriver, type Driver, type DriverName } from './workflow/driver-name.js';
import { checkDriver, disposeDriver, openDriver, type OpenedDriver } from './workflow/runtimes/sources.js';
import { sessionAppOf } from './workflow/session-apps.js';
import { resolveDriver } from './workflow/runtimes/definitions.js';
import { stopCancelledAttempts } from './workflow/runtimes/cancelled.js';
import type { SoleDriver } from './workflow/engine.js';
import { driverIdentity } from './driver-identity.js';
import { getBusinessRoot, getDataHome, usesBranchWorktree, type LocalConfig, type TeamaiConfig } from './types.js';
import type { JsonValue } from '@teamai/shared/json';
import { AttemptIdSchema, installOwner, readRun, RunIdSchema, runRemovalRefusal, type RunId, takeRunLock } from './workflow/store.js';
import { startAsCli } from './workflow/cli-start.js';
import { commandStepPart } from './workflow/part-of-step.js';
import { commandExitMessage, inProcessClient, isRefusal, resumeRefusal, workflowNotFound, type InvokeCaller, type NextPrepare, type StartedRun, invokeRefusal } from './workflow/protocol.js';
import { isSkillRunnerHolding, parseInputsFlag, parseSkillCall, parseSkillResume, runSkillCall, sessionDrivesRun, skillContext, whileNoDriverHere } from './workflow/drivers/skill/skill-driver.js';
import { loadCachedWorkflow, namespaceConflictOf, resolveStart } from './workflow/cache.js';
import { durationMs } from './utils/duration.js';
import { findRunConfig } from './workflow/run-location.js';
import { ATTEMPT_ENV, attemptMarker, resolveRunMode } from './launch-context.js';
import { memberTools } from './workflow/member-tools.js';
import { agentEvidence, isAttemptRunner, isCommandStep, nestedCall, nestedStart, nestedWorkflowError, type Nested } from './workflow/attempt-marker.js';
import { planBenchmark, planStep, tryBenchmarkTask } from './benchmark/start.js';
import { outdatedBenchmarkPlan } from './benchmark/trial.js';
import { reportBenchmark } from './benchmark/report.js';
import { formatEstimate } from './benchmark/estimate.js';
import type { RunState, WorkflowEnvelope, WorkflowFailure } from './workflow/types.js';


/** Prints `envelope` with each of `secrets` masked, and sets the exit code from the envelope as the operation returned it. */
function writeEnvelope(envelope: WorkflowEnvelope, secrets: Record<string, string>): void {
  process.stdout.write(`${JSON.stringify(redactJson(envelope, secrets))}\n`);

  if ('error' in envelope) {
    process.exitCode = 1;

    return;
  }

  const done = DoneOutcomeSchema.safeParse(envelope.data.done);

  if (done.success && ['failed', 'cancelled'].includes(String(done.data.outcome))) {
    process.exitCode = 1;
  }
}

/** The `done` of an envelope, whose outcome sets the exit code. */
const DoneOutcomeSchema = z.object({ outcome: z.unknown() });

/**
 * Prints what the local driver answered for a run of `config`, with why each step of a failed run failed, then, once an unattended run is done, drains the run's
 * scope as `teamai score --drain` does unless its unattended publishing and session scoring are both `off`. The run's
 * outcome keeps setting the exit code: what the drain could not do is printed.
 */
async function writeDriven(config: LocalConfig, envelope: WorkflowEnvelope, secrets: Record<string, string>): Promise<void> {
  writeEnvelope(envelope, secrets);

  if ('error' in envelope || !('done' in envelope.data)) return;
  const failed = FailedDoneSchema.safeParse(envelope.data.done);

  if (failed.success) await explainFailedSteps(config, failed.data.run, { secrets, isProgressShown: false });
  const succeeded = SucceededDoneSchema.safeParse(envelope.data.done);

  if (succeeded.success) await nameRunCopy(config, succeeded.data.run);
  await drainUnattended(config, envelope);
}

/**
 * Once an unattended run is done, drains the run's scope as `teamai score --drain` does unless its unattended
 * publishing and session scoring are both `off`. What the drain could not do is printed.
 */
async function drainUnattended(config: LocalConfig, envelope: WorkflowEnvelope): Promise<void> {
  if (resolveRunMode(process.env) !== 'unattended') return;

  // A drain drives a teamai-finished-sessions run itself, so the end of one starts no drain.
  if (await endsFinishedSessionsRun(config, envelope)) return;
  const { Drain } = await import('./score-drain.js');

  try {
    if (!await Drain.drainsUnattendedRun(config)) return;
    log.info('Draining before exit (teamai score --drain)');
    Drain.print(await Drain.run([config], { mode: 'unattended' }));
  } catch (error) {
    log.error(`The drain stopped: ${error instanceof Error ? error.message : String(error)}. Run teamai score --drain to finish it.`);
  }
}

const FailedDoneSchema = z.object({ run: z.string(), outcome: z.literal('failed') });

const SucceededDoneSchema = z.object({ run: z.string(), outcome: z.literal('succeeded') });

/**
 * Says how to continue run `runId` if it is still open when this process stops driving it: once `end` finds it open,
 * or as a stop signal arrives. A signal no driver handles then ends teamai as it would have, once the line is out.
 */
function resumeWhileOpen(config: LocalConfig, runId: string) {
  let isSaid = false;

  const say = (): void => {
    if (isSaid) return;
    isSaid = true;
    log.info(`Run ${runId} is still open. Continue it ${resumeOrPublish(runId)}`);
  };

  const onSignal = (signal: NodeJS.Signals): void => {
    say();
    stopListening();

    if (process.listenerCount(signal) === 0) process.stderr.write('', () => signalPid(process.pid, signal));
  };

  const stopListening = (): void => {
    for (const signal of STOP_SIGNALS) process.off(signal, onSignal);
  };

  for (const signal of STOP_SIGNALS) process.on(signal, onSignal);

  return {
    end: async () => {
      stopListening();
      const run = await readRun(config, runId);

      if (run !== 'missing' && run !== 'corrupt' && run.status === 'running') say();
    },
  };
}

/** On stderr, the branch a succeeded run whose workflow's header says `workspace: new` left its changes on, and how to bring them in. */
async function nameRunCopy(config: LocalConfig, runId: string): Promise<void> {
  const run = await readRun(config, runId);
  const branch = run === 'missing' || run === 'corrupt' ? undefined : runCopyToMerge(run);

  if (branch !== undefined) log.info(`Run ${runId} left its changes on branch ${branch}. Bring them in with: git merge ${branch}`);
}

const DoneRunSchema = z.object({ run: z.string() });

/** Whether `envelope`, what the local driver answered, ends a run of teamai-finished-sessions. */
async function endsFinishedSessionsRun(config: LocalConfig, envelope: WorkflowEnvelope): Promise<boolean> {
  const ended = DoneRunSchema.safeParse('error' in envelope ? undefined : envelope.data.done);

  if (!ended.success) return false;
  const run = await readRun(config, ended.data.run);

  return run !== 'missing' && run !== 'corrupt' && run.name === FINISHED_WORKFLOW;
}

/**
 * Where the local driver of this machine drives `run` from: the workspace of its lease here, else of the local driver it
 * last recorded here, so a driver that died is recognised and its leases taken back; else the current directory.
 */
function localWorkspace(run: RunState): string {
  const { machine } = driverIdentity('local', process.cwd());
  const leased = run.steps.flatMap((step) => (step.status === 'leased' ? [step.lease.driver] : []));

  return [...leased, ...run.driver === undefined ? [] : [run.driver]].find((driver) => driver.kind === 'local' && driver.machine === machine)?.workspace ?? process.cwd();
}

/**
 * Drives run `runId` with the local driver through `drive`, then drives each teamai-score run its reports answered its
 * settled passes started, on the same driver definition, so their labels are written when `workflow start` or `resume`
 * returns, attended or not; the scored run's own steps and `finally` never wait for them.
 */
async function withPassScoring(
  { config, env }: { config: LocalConfig; env: WorkflowEnv },
  runId: RunId,
  options: LocalDriverOptions,
  drive: (options: LocalDriverOptions) => Promise<WorkflowEnvelope>,
): Promise<WorkflowEnvelope> {
  const scoring = new Map<RunId, StartedRun>();
  const keep = (runs: readonly StartedRun[]): void => { for (const started of runs) scoring.set(started.run, started); };

  const driven = await drive({ ...options, started: keep });
  // A resume whose steps had all settled reports nothing, so the runs an earlier drive started are read here too.
  keep(await startedByPasses(config, runId, { client: inProcessClient({ config, env }), mode: resolveRunMode(process.env) }));

  for (const { run, step, pass } of scoring.values()) {
    const subject = Subject.format({ kind: 'run', subject: { runId, step, pass } });
    const stored = await readRun(config, run);
    const cwd = stored === 'missing' || stored === 'corrupt' ? process.cwd() : localWorkspace(stored);
    const said = PassScoring.said(subject, run, await runLocalDriver(config, run, cwd, { tools: options.tools, toolPaths: options.toolPaths, sandbox: options.sandbox, runtimes: options.runtimes }));

    if (said.kind === 'pending') log.warn(said.line);
    else log.info(said.line);
  }

  return driven;
}

/**
 * On stderr, why each step of a failed run failed and the commands that retry it, since the `done` envelope carries
 * only the outcome. A person who ran the local driver otherwise finds the reason only in the run file. When the run's
 * progress was already shown, a command step is named with its exit status only: its stderr was said as it ran. A step
 * whose command rejected its input gets no retry: the same input fails the same way.
 */
async function explainFailedSteps(
  config: LocalConfig,
  runId: string,
  { secrets, isProgressShown }: { secrets: Record<string, string>; isProgressShown: boolean },
): Promise<void> {
  const run = await readRun(config, runId);

  if (run === 'missing' || run === 'corrupt') return;
  const failedIds = run.steps.filter((step) => step.status === 'failed').map((step) => step.id);
  const isolated = isIsolated(run);
  // A run with no teamai init is removed with its scope when it ends, so nothing can retry it.
  const isRemoved = config.ephemeralConfig !== undefined;
  // A fan-out or workflow step fails, with no failure of its own, when a step under it fails: name that step instead.
  const failedUnder = (id: string): boolean => failedIds.some((other) => other.startsWith(`${id}.`) || other.startsWith(`${id}[`));

  // Steps that failed the same way, such as every item of a fan-out on a tool that cannot run, are said once.
  const sameWay = new Map<string, { code?: string; message?: string; ids: string[]; isRetryable: boolean }>();

  for (const step of run.steps) {
    if (step.status !== 'failed' || (!step.failure && failedUnder(step.id))) continue;
    const message = isProgressShown && step.exitCode !== undefined && step.progress?.length ? commandExitMessage(step.exitCode) : step.failure?.message ?? step.message;
    // command_failed says no more than its message, which names the exit status.
    const code = step.failure?.code === 'command_failed' ? undefined : step.failure?.code;
    const key = JSON.stringify([code, message]);
    const group = sameWay.get(key) ?? { code, message, ids: [], isRetryable: !isolated && !isRemoved && step.failure?.code !== 'input_rejected' };
    group.ids.push(step.id);
    sameWay.set(key, group);
  }

  for (const { code, message, ids, isRetryable } of sameWay.values()) {
    const why = code ? ` with ${code}` : '';
    const said = message ? `: ${message}` : '';
    const [only] = ids;

    if (ids.length === 1 && only !== undefined) {
      log.error(redact(`Step "${only}" failed${why}${said}`, { envSecrets: secrets, patterns: false }));

      if (isRetryable) log.info(`Retry it with ${retryCommand({ run: runId, step: only })}, then continue the run with teamai workflow resume ${runId}`);
      continue;
    }

    log.error(redact(`${ids.length} steps failed${why} (${ids.join(', ')})${said}`, { envSecrets: secrets, patterns: false }));

    if (isRetryable) log.info(`Retry each of them with teamai workflow retry ${runId} <step>, then continue the run with teamai workflow resume ${runId}`);
  }

  // The run's own failure, such as its timeout or token budget, fails no step: it stops the steps still running, a step
  // that recovers from a failed one too, so it is said whatever steps failed before it.
  const { failure } = run;

  if (failure) {
    log.error(redact(`Run ${runId} failed with ${failure.code}: ${failure.message}`, { envSecrets: secrets, patterns: false }));
    const stopped = isolated || isRemoved ? [] : run.steps.filter((step) => step.status === 'cancelled' && step.failure?.code === failure.code).map((step) => step.id);
    // The limit stops a workflow step with the steps under it: retrying the one under it reopens the one around it.
    const stoppedUnder = (id: string): boolean => stopped.some((other) => other.startsWith(`${id}.`) || other.startsWith(`${id}[`));

    for (const step of stopped.filter((id) => !stoppedUnder(id))) log.info(`Retry it with ${retryCommand({ run: runId, step })}, then continue the run with teamai workflow resume ${runId}`);
  }

  // An isolated run refuses a retry: what it admitted or measured would change.
  if (isolated) log.info(`Run ${runId} is isolated, so its steps do not run again. Start a new run: ${restartCommand(run)}`);
}

/**
 * Answers `nested_workflow` when `nested` says the call comes from inside a workflow attempt or, for a start, from a
 * workflow's place, before anything reads a run; true when it did. A `--driver skill` error carries `next: null`.
 */
function refusedNested(nested: Nested | undefined, skill: boolean): boolean {
  if (nested === undefined) return false;
  (skill ? refuseSkill : refuse)({ error: nestedWorkflowError(nested) });

  return true;
}

/** Prints a refusal found before any driver answers. */
function refuse(envelope: WorkflowEnvelope): void {
  writeEnvelope(envelope, collectEnvSecrets());
}

/** `refuse` for a `--driver skill` call, whose every error carries `next`: null, since nothing here names what to run. */
function refuseSkill(envelope: WorkflowEnvelope): void {
  const answer: WorkflowEnvelope | { error: WorkflowFailure & { next: null } } = 'error' in envelope ? { error: { ...envelope.error, next: null } } : envelope;
  writeEnvelope(answer, collectEnvSecrets());
}

async function loadConfig(readOnly = false): Promise<{ config: LocalConfig; teamConfig: TeamaiConfig } | WorkflowEnvelope> {
  try {
    // oxlint-disable-next-line teamai/config-load-options -- the read-only branch suppresses migration; mutating workflow calls retain normal migration
    const { localConfig, teamConfig } = await autoDetectInit(undefined, readOnly ? { dryRun: true, selfHeal: false, suppressMigrationNotice: true } : {});

    return { config: localConfig, teamConfig };
  } catch (error) {
    return {
      error: {
        code: 'not_initialized',
        message: error instanceof Error ? error.message : String(error),
      },
    };
  }
}

type JsonRead =
  | { ok: true; value: JsonValue }
  | { ok: false; envelope: WorkflowEnvelope };

function readJson(payload: string | undefined, missing: string): JsonRead {
  if (payload === undefined || payload.trim() === '') {
    return { ok: false, envelope: { error: { code: 'invalid_json', message: missing } } };
  }

  try {
    const value: JsonValue = JSON.parse(payload);

    return { ok: true, value };
  } catch {
    return { ok: false, envelope: { error: { code: 'invalid_json', message: 'Could not parse --json payload' } } };
  }
}

/**
 * A command's config, and the team env resolved once for it: the secrets every envelope it prints masks, which the
 * operation offers against and masks its writes with.
 */
interface Ready { config: LocalConfig; teamConfig: TeamaiConfig; env: WorkflowEnv; secrets: Record<string, string> }

/**
 * The refusal of every workflow command while this machine's `workflows.allow` cannot be used: skipping a restriction
 * would lift it. Undefined when it can.
 */
async function allowRefusal(): Promise<WorkflowEnvelope | undefined> {
  const problem = await machineWorkflowAllowProblem();

  return problem ? { error: { code: 'not_initialized', message: problem } } : undefined;
}

/** The member's config as `Ready`, or the failure the caller prints. */
async function readyConfig(readOnly = false): Promise<Ready | WorkflowEnvelope> {
  const refusal = await allowRefusal();

  if (refusal) return refusal;
  const loaded = await loadConfig(readOnly);

  if (!('config' in loaded)) return loaded;
  const env = await resolveWorkflowEnv(loaded.config);

  return { ...loaded, env, secrets: env.secrets };
}

/**
 * `readyConfig`, or the user scope's when a start of `name` runs there, as {@link resolveStart} decides. With `scope`,
 * that scope's, as a shortcut that found its subject in another scope starts there.
 */
async function readyStartConfig(name: string, scope?: LocalConfig, readOnly = false): Promise<Ready | WorkflowEnvelope> {
  const loaded = await readyConfig(readOnly);

  if (!('config' in loaded)) return loaded;
  const { config } = scope ? { config: scope } : await resolveStart(loaded.config, name);

  if (config === loaded.config) return loaded;
  const teamConfig = await loadTeamConfig(config.repo.localPath, config);

  if (!teamConfig) return loaded;
  const env = await resolveWorkflowEnv(config);

  return { config, teamConfig, env, secrets: env.secrets };
}

/** `allowRemote`: a run no config here has is the current config's, as a call that may claim it from teamai-reports needs. */
async function runOwner(runId: string, { allowRemote }: { allowRemote: boolean }): Promise<{ config: LocalConfig; teamConfig: TeamaiConfig } | WorkflowEnvelope> {
  const refusal = await allowRefusal();

  if (refusal) return refusal;
  const current = await loadConfig(true);
  const found = await findRunConfig(runId, 'config' in current ? current.config : undefined);

  if (!('config' in found)) {
    if (allowRemote && 'error' in found && found.error.code === 'run_not_found' && 'config' in current) return current;

    return found;
  }

  if ('config' in current && getDataHome(current.config) === getDataHome(found.config) && getBusinessRoot(current.config) === getBusinessRoot(found.config)) return { config: found.config, teamConfig: current.teamConfig };
  const teamConfig = await loadTeamConfig(found.config.repo.localPath, found.config);

  if (!teamConfig) return { error: { code: 'not_initialized', message: 'The run owning team configuration cannot be read' } };

  return { config: found.config, teamConfig };
}

/** The config of the team that owns `runId`, whatever the cwd, and that team's env resolved as `readyConfig` does. */
async function readyRunConfig(runId: string, options: { allowRemote: boolean } = { allowRemote: false }): Promise<Ready | WorkflowEnvelope> {
  const owner = await runOwner(runId, options);

  if (!('config' in owner)) return owner;
  const env = await resolveWorkflowEnv(owner.config);

  return { ...owner, env, secrets: env.secrets };
}

/** The process `env` belongs to as `invoke` judges it: its agent evidence and run mode, and whether it passed `--confirmed`. */
function invokeCaller(confirmed: boolean | undefined, env: NodeJS.ProcessEnv = process.env): InvokeCaller {
  return { evidence: agentEvidence(env), confirmed: confirmed === true, mode: resolveRunMode(env) };
}

function parseTools(value: string | undefined): { ok: true; tools: Record<string, string> } | { ok: false; message: string } {
  const tools: Record<string, string> = {};

  if (value === undefined) return { ok: true, tools };

  for (const pair of value.split(',')) {
    const separator = pair.indexOf('=');
    const name = pair.slice(0, separator).trim();
    const tool = pair.slice(separator + 1).trim();

    if (separator < 1 || name === '' || tool === '') return { ok: false, message: 'Pass --tools as comma-separated name=tool pairs' };
    tools[name] = tool;
  }

  return { ok: true, tools };
}

/** Runs a `--driver skill` call: the skill driver answers with a describe reply, a turn, or an error naming what to run. */
async function workflowSkill(raw: Parameters<typeof parseSkillCall>[0]): Promise<void> {
  setStderrOnly(true);
  const { envelope, secrets } = await skillAnswer(raw);
  writeEnvelope(envelope, secrets);
}

/** What the skill driver answers `raw` with, and the secrets its envelope masks. */
async function skillAnswer(raw: Parameters<typeof parseSkillCall>[0]): Promise<{ envelope: WorkflowEnvelope; secrets: Record<string, string> }> {
  const call = parseSkillCall(raw, process.env);

  if ('error' in call) return { envelope: call, secrets: collectEnvSecrets() };

  // A resume, or a takeover, readies a run this machine may lack, so the skill driver answers for it.
  const loaded = call.kind === 'describe' || call.kind === 'start' ? await readyStartConfig(call.name)
    : await readyRunConfig(call.run, { allowRemote: call.kind === 'resume' || call.kind === 'takeover' });

  if (!('config' in loaded)) {
    // Every `--driver skill` error carries `next`: null, since nothing here names what to run.
    const refused: WorkflowEnvelope | { error: WorkflowFailure & { next: null } } = 'error' in loaded ? { error: { ...loaded.error, next: null } } : loaded;

    return { envelope: refused, secrets: collectEnvSecrets() };
  }

  const app = sessionAppOf(process.env);

  const context = await skillContext({
    config: loaded.config, toolPaths: loaded.teamConfig.toolPaths, env: loaded.env, cwd: process.cwd(),
    aiTools: (await memberTools(loaded.config)).map(({ tool }) => tool),
    app: app && { session: app, canStart: () => canStartOn(loaded.config, app.driver, process.cwd()) },
    trace: (row) => log.debug(`[workflow] skill driver took row ${row}`),
  });

  return { envelope: await runSkillCall(call, context), secrets: loaded.secrets };
}

/** Whether a run could start now on `driver`, from `checkout`. Why not is logged for `--verbose`: describe answers without it. */
async function canStartOn(config: LocalConfig, driver: string, checkout: string): Promise<boolean> {
  const checked = await checkDriver(config, driver, checkout);

  if (!checked.ok) log.debug(`A run cannot start on driver ${driver} now, so describe does not offer it (${checked.failure.code}): ${checked.failure.message}`);

  return checked.ok;
}

const TIMEOUT_MESSAGE = '--timeout must be a positive duration, such as 500ms, 30s, 10m, 2h, or 14d';

/** The flags of `workflow start` and `resume` without `--driver skill`. The skill driver's flags are refused, the first given in this order. */
const NonSkillRunOptionsSchema = z.object({
  timeout: z.string().transform((text, ctx) => durationMs(text) ?? (ctx.addIssue({ code: z.ZodIssueCode.custom, message: TIMEOUT_MESSAGE }), z.NEVER)).optional(),
  parallel: z.undefined({ error: '--parallel needs --driver skill' }).optional(),
  hitl: z.undefined({ error: '--hitl needs --driver skill' }).optional(),
  judge: z.boolean().optional().refine((judged) => judged !== false, '--no-judge needs --driver skill'),
});

export type StartOptions = {
  driver?: string; tools?: string; inputs?: string; autoApprove?: boolean; describe?: boolean; parallel?: string; confirmed?: boolean; hitl?: string; judge?: boolean;
  sandbox?: boolean; timeout?: string;
};

/** `judge` is false with `--no-judge`. */
export async function workflowStart(name: string, options: StartOptions): Promise<void> {
  await startWorkflow(name, options);
}

/**
 * How a command that is a workflow's shortcut starts it: in `scope` rather than this directory's, and with `answer` in
 * place of the local driver's own answer when it gives one, which is printed instead.
 */
export interface ShortcutStart {
  scope?: LocalConfig;
  /** The config the run starts in, already loaded, as a shortcut found it; it takes the place of `scope`. */
  ready?: Ready;
  /**
   * Whose start it is, a person's when unset:
   * - `cli`: a released command's shortcut, which the person or agent asked for rather than the workflow. It starts with
   *   no agent evidence, so `invoke` and the nested-start checks do not judge it, and an agent's start is recorded as `cli`.
   * - `step-command`: a command that starts a default workflow for you, a person's start anywhere but a command step
   *   (`isCommandStep`), whose run is part of that step there: the attempt marker refuses it nothing, `invoke` judges the
   *   agent session it runs in, and it starts as the CLI's. In any other process of an attempt it answers `nested_workflow`.
   *   `runShortcut` judges a shortcut's nested start itself, since inside a step the run is part of that step.
   */
  startsAs?: 'cli' | 'step-command';
  /** What the person and the agent run in place of the shortcut, when an agent session's start is refused. */
  instead?: string;
  answer?: (config: LocalConfig, runId: string, driven: WorkflowEnvelope) => Promise<WorkflowEnvelope | undefined>;
  /**
   * What `workflows.driver` decided, when no `--driver` was given: a driver this machine does not run, which the run
   * starts unassigned awaiting, or `none`, which leaves it to any driver. Either is said with the run's id.
   */
  byDefault?: DefaultDrive;
  /** Shown each line a step says as it runs on the local driver, on the stream it was meant for, as a shortcut shows its run's progress. */
  progress?: (line: string, stream: 'stdout' | 'stderr') => void;
  /** Says how the run the local driver drove went, or why it did not start, in place of printing the envelope. */
  present?: (config: LocalConfig, driven: WorkflowEnvelope, secrets: Record<string, string>) => Promise<void>;
  /** Say how to continue the run only when it is still open as this process stops driving it, instead of as it starts. */
  isResumeSaidWhenOpen?: boolean;
}

/** `workflow start`, answering what the local driver ended a run it drove with; undefined for every other answer, which it printed. */
export async function startWorkflow(name: string, options: StartOptions, shortcut: ShortcutStart = {}): Promise<WorkflowEnvelope | undefined> {
  const asked = askedDriver(options.driver);
  // Only the local driver drives a run in the step's process; the skill driver's turns run in an agent session.
  const isInStep = shortcut.startsAs === 'step-command' && options.driver === LOCAL_DRIVER && isCommandStep(process.env);

  if (shortcut.startsAs !== 'cli' && !isInStep && refusedNested(await nestedStart(process.env, process.cwd()), asks(asked, 'skill'))) return undefined;

  if (asks(asked, 'skill')) {
    const { driver: _skill, timeout, ...rest } = options;
    const timeoutMs = timeout === undefined ? undefined : durationMs(timeout);

    if (timeout !== undefined && timeoutMs === undefined) {
      refuseSkill({ error: { code: 'invalid_arguments', message: TIMEOUT_MESSAGE } });

      return;
    }

    await workflowSkill({ kind: 'start', name, options: rest, timeoutMs });

    return;
  }

  setStderrOnly(true);
  const nonSkill = NonSkillRunOptionsSchema.safeParse(options);

  if (!nonSkill.success) {
    refuseOptions(nonSkill.error);

    return;
  }

  const { timeout } = nonSkill.data;
  const loaded = shortcut.ready ?? await readyStartConfig(name, shortcut.scope);

  if (!('config' in loaded)) {
    refuse(loaded);

    return;
  }

  const { config, teamConfig, env, secrets } = loaded;

  if (options.describe) {
    const cached = await loadCachedWorkflow(config, name);

    if (!cached) {
      const conflict = await namespaceConflictOf(config, name);
      writeEnvelope({ error: conflict === undefined ? workflowNotFound(name) : { code: 'workflow_namespace_conflict', message: conflict } }, secrets);

      return;
    }

    const { description, alias, invoke, inputs } = cached.definition;
    const data: EnvelopeData = {};
    data.name = cached.definition.name;
    data.description = description;

    if (alias) data.alias = alias;
    data.source = cached.source;
    data.invoke = invoke ?? 'deny';
    data.inputs = inputs ?? {};
    writeEnvelope({ data }, secrets);

    return;
  }

  const refusedAsked = refusedDriver(asked, ['local']);

  if (refusedAsked) {
    writeEnvelope({ error: refusedAsked }, secrets);

    return;
  }

  const parsedTools = parseTools(options.tools);

  if (!parsedTools.ok) {
    writeEnvelope({ error: { code: 'invalid_tools', message: parsedTools.message } }, secrets);

    return;
  }

  const { tools } = parsedTools;
  const read = options.inputs === undefined ? { inputs: {} } : parseInputsFlag(options.inputs);

  if ('error' in read) {
    writeEnvelope({ error: read.error }, secrets);

    return;
  }

  const { inputs } = read;
  // A start the workflow's invoke refuses ends before any runtime of the definition opens, so none signs in. A shortcut
  // starts as the CLI, which invoke never refuses (`startAsCli`).
  // Inside a step, the agent session a prompt step's tool gives its commands is judged as anywhere else.
  const caller = invokeCaller(options.confirmed, isInStep ? { ...process.env, [ATTEMPT_ENV]: undefined } : process.env);
  const refused = shortcut.startsAs === 'cli' ? undefined : invokeRefusal((await loadCachedWorkflow(config, name))?.definition, caller, { kind: 'start', instead: shortcut.instead });

  if (refused) {
    writeEnvelope({ error: refused }, secrets);

    return;
  }

  // A definition no one defines is refused first; resolving one starts none of its runtimes.
  const definition = options.driver === 'local' || options.driver === 'skill' ? undefined : options.driver;
  const unresolved = definition === undefined ? undefined : await resolveDriver(config, definition, { personal: true });

  if (unresolved && !unresolved.ok) {
    writeEnvelope({ error: unresolved.failure }, secrets);

    return;
  }

  // A start its admission refuses, such as an unattended step with no sandbox, ends before any runtime opens, too.
  const admission = await admitStart(config, name, inputs, { secrets, base: await headCommit(process.cwd()) });

  if (!admission.ok) {
    if (shortcut.present) await shortcut.present(config, admission.refused, secrets);
    else writeEnvelope(admission.refused, secrets);

    return;
  }

  const defined = await openNamedDriver(config, options.driver, { personal: true, needsAiTool: definitionNeedsAiTool(admission.admitted.definition, admission.admitted.workflows ?? {}) });

  if (!defined.ok) {
    writeEnvelope({ error: defined.failure }, secrets);

    return;
  }

  try {
    return await startDriven({ config, name, inputs, tools, timeout, options, opened: defined.opened, toolPaths: teamConfig.toolPaths, env, secrets, shortcut, isInStep });
  } finally {
    await closeDriver(defined.opened);
  }
}

type StartRequest = Parameters<ReturnType<typeof inProcessClient>['start']>[1];

/** Starts a run of workflow `name` and drives it here when `--driver` names a driver that does: local, or a definition. */
async function startDriven(input: {
  config: LocalConfig;
  name: string;
  inputs: StartRequest['inputs'];
  tools: Record<string, string>;
  timeout: StartRequest['timeout'];
  options: Pick<StartOptions, 'driver' | 'confirmed' | 'autoApprove' | 'sandbox'>;
  opened: OpenedDriver | undefined;
  toolPaths: LocalDriverOptions['toolPaths'];
  env: Parameters<typeof inProcessClient>[0]['env'];
  secrets: Record<string, string>;
  shortcut: ShortcutStart;
  isInStep: boolean;
}): Promise<WorkflowEnvelope | undefined> {
  const { config, name, inputs, tools, timeout, options, opened, toolPaths, env, secrets, shortcut, isInStep } = input;
  const drives = options.driver === 'local' || opened !== undefined;
  const caller = invokeCaller(options.confirmed);
  const alone = drives ? soleDriver(opened, localStrictCan(config, options)) : undefined;
  const { byDefault } = shortcut;
  const awaits = byDefault && awaitsOf(byDefault);
  const start = { inputs, checkout: process.cwd(), alone, timeout, awaits };
  const client = inProcessClient({ config, env });
  // A run this process drives on the local driver inside a command step is part of that step, and ends with it.
  const partOf = options.driver === LOCAL_DRIVER ? await commandStepPart(config, process.env) : undefined;

  const started = (shortcut.startsAs === 'cli' && caller.evidence.kind !== 'none') || isInStep
    ? await startAsCli(client, name, { ...start, mode: caller.mode, partOf })
    : await client.start(name, { ...start, caller, instead: shortcut.instead, startedBy: 'person', partOf });

  if ('error' in started && shortcut.present) {
    await shortcut.present(config, started, secrets);

    return;
  }

  if ('error' in started || !drives) {
    if (byDefault && 'data' in started) {
      const run = String(started.data.run);

      if (byDefault.kind === 'awaits') log.info(await awaitsLine(config, run, byDefault.driver));
      else if (byDefault.kind === 'unassigned') log.info(leftOpenLine(run, name));
    }

    writeEnvelope(started, secrets);

    return undefined;
  }

  const startedRun = z.string().safeParse(started.data.run);

  if (!startedRun.success) {
    writeEnvelope({ error: { code: 'run_unreadable', message: 'The new run id was missing' } }, secrets);

    return;
  }

  const runId = startedRun.data;
  // A run with no teamai init is removed with its scope, so it cannot be continued.
  const isResumable = config.ephemeralConfig === undefined;

  if (isResumable && !shortcut.isResumeSaidWhenOpen) log.info(`Run ${runId} started. If it stops before it ends, continue it ${resumeOrPublish(runId)}`);
  const whileOpen = isResumable && shortcut.isResumeSaidWhenOpen ? resumeWhileOpen(config, runId) : undefined;
  const drive = { ...definedDrive(opened, tools), toolPaths, autoApprove: options.autoApprove, sandbox: options.sandbox, progress: shortcut.progress };
  const driveHere = (): Promise<WorkflowEnvelope> => withPassScoring({ config, env }, RunIdSchema.parse(runId), drive, (scored) => driveRun(config, runId, opened ? { kind: 'opened', opened } : { kind: 'named', name: LOCAL_DRIVER }, { cwd: process.cwd(), options: scored }));

  if (shortcut.present) {
    try {
      const driven = await driveHere();
      await shortcut.present(config, driven, secrets);

      return driven;
    } finally {
      await whileOpen?.end();
    }
  }

  const driven = await driveHere();

  const answered = await shortcut.answer?.(config, runId, driven);

  if (answered) writeEnvelope(answered, secrets);
  else await writeDriven(config, driven, secrets);

  return driven;
}

/** A command that is a workflow's shortcut: the run it starts, and how it says what the run did. */
export interface ShortcutRun {
  /** The workflow it starts: teamai's default, or the team's file of the same name. */
  workflow: string;
  /** What the command gives the run. A team file that replaces the default takes each of them. */
  inputs: Record<string, JsonValue>;
  /** The command a person runs, as a refusal names it. */
  command: string;
  /** Print the run's envelope in place of its text, and the lines its steps say on stderr. */
  json: boolean;
  /**
   * Said, and the shortcut exits 1 before it starts, when nobody here can answer the run's choices: it runs inside a
   * workflow step, in an unattended run, or with no terminal. For a run that asks a person before it writes anything.
   */
  nobodyAnswers?: string;
  /** Load the member's config as `--dry-run` does, so nothing migrates it, for a run whose steps write nothing. */
  preview?: boolean;
  /**
   * The team repo checkout a run where no teamai init serves this directory takes in place of an empty one: its
   * teamai.yaml, and its workflows, which replace teamai's defaults of the same name.
   */
  teamRepo?: string;
}

/**
 * What a shortcut reads of its run's end: `outputs.text` it prints, and `outputs.exit_code` it exits with. The other
 * outputs pass through, for a command that reads more of how its run ended.
 */
const ShortcutDoneSchema = z.object({
  run: z.string(),
  outcome: z.string(),
  outputs: z.object({ text: z.string().optional(), exit_code: z.number().int().optional() }).passthrough().optional(),
});

/** How a shortcut's run ended, for a command that does more once it has: undefined when it did not start or end. */
export type ShortcutEnd = z.infer<typeof ShortcutDoneSchema>;

/**
 * Starts `workflow` as the shortcut `command` does, as the CLI, so an agent session runs the command as it did before
 * it was a workflow, on the driver `workflows.driver` names, else local, and inside a workflow attempt on the local
 * driver in this process, as part of the step that runs the command: it shows the
 * lines its steps say as they run, then prints the run's `outputs.text` and exits with its `outputs.exit_code`, 1 when
 * the run did not succeed, saying why each failed step failed. With `json`, the envelope is printed in place of the
 * text. A private run, or one inside a workflow step, starts no drain. Answers how the run ended, when a driver here drove it to its end.
 */
export async function runShortcut({ workflow, inputs, command, json, nobodyAnswers, preview = false, teamRepo }: ShortcutRun): Promise<ShortcutEnd | undefined> {
  setStderrOnly(true);

  const refused = (failure: WorkflowFailure): void => {
    if (json) {
      writeEnvelope({ error: failure }, collectEnvSecrets());

      return;
    }

    log.error(redact(failure.message, { envSecrets: collectEnvSecrets(), patterns: false }));
    process.exitCode = 1;
  };

  // Inside a step, the run is part of that step. Anywhere else, a place where a step of a run works refuses it as `workflow start` does.
  const nested = nestedCall(process.env) === undefined ? await nestedStart(process.env, process.cwd()) : undefined;

  if (nested !== undefined) {
    refused(nestedWorkflowError(nested));

    return undefined;
  }

  if (nobodyAnswers !== undefined && !personAnswers(resolveRunMode(process.env))) {
    log.error(nobodyAnswers);
    process.exitCode = 1;

    return undefined;
  }

  const found = await shortcutReady(workflow, preview, teamRepo);

  if (!('ready' in found)) {
    if ('error' in found) refused(found.error);

    return undefined;
  }

  try {
    return await runShortcutIn(found.ready, { workflow, inputs, command, json }, refused);
  } finally {
    await found.close?.();
  }
}

/**
 * The config a shortcut starts its run in: the member's, else, where no teamai init serves this directory, one built for
 * the run alone (`EphemeralScope`), which `close` removes once the run ended.
 */
async function shortcutReady(workflow: string, readOnly: boolean, teamRepo: string | undefined): Promise<{ ready: Ready; close?: () => Promise<void> } | WorkflowEnvelope> {
  const loaded = await readyStartConfig(workflow, undefined, readOnly);

  if ('config' in loaded) return { ready: loaded };

  if (!('error' in loaded) || loaded.error.code !== 'not_initialized' || await allowRefusal() !== undefined || !await isUninitialized()) return loaded;
  const { EphemeralScope } = await import('./workflow/ephemeral-scope.js');
  const scope = await EphemeralScope.open(process.cwd(), teamRepo);

  try {
    // The given team repo's workflows replace teamai's defaults, as a pull would make them.
    if (scope.config.repo.localPath === teamRepo) {
      const { syncScorersThenWorkflows } = await import('./scorers/team-sync.js');
      await syncScorersThenWorkflows(scope.config);
    }

    const env = await resolveWorkflowEnv(scope.config);

    return { ready: { config: scope.config, teamConfig: scope.teamConfig, env, secrets: env.secrets }, close: scope.close };
  } catch (error) {
    await scope.close();
    throw error;
  }
}

/** `runShortcut` once its config is ready, saying a refusal through `refused`. */
async function runShortcutIn(loaded: Ready, { workflow, inputs, command, json }: ShortcutRun, refused: (failure: WorkflowFailure) => void): Promise<ShortcutEnd | undefined> {
  let ended: ShortcutEnd | undefined;
  const { config } = loaded;
  const cached = await loadCachedWorkflow(config, workflow);

  if (!cached) {
    const conflict = await namespaceConflictOf(config, workflow);
    refused(conflict === undefined ? workflowNotFound(workflow) : { code: 'workflow_namespace_conflict', message: conflict });

    return undefined;
  }

  // A team file of the default's name replaces it, so it must take what the command gives.
  if (cached.source === 'team') {
    const missing = Object.keys(inputs).filter((input) => cached.definition.inputs?.[input] === undefined);

    if (missing.length > 0) {
      refused({ code: 'invalid_inputs', message: `The team's ${cached.relativePath} replaces teamai's ${workflow} and takes no input ${missing.join(' or ')}, which ${command} gives it. Add ${missing.join(' and ')} to its inputs, or remove it to run teamai's default.` });

      return undefined;
    }

    log.info(`Running the team's ${cached.relativePath}, which replaces teamai's ${workflow}.`);
  }

  // A run with no teamai init ends with this process, which removes its scope, so another driver could not take it.
  const isEphemeral = config.ephemeralConfig !== undefined;
  // Inside a workflow attempt the run is part of the step that runs this command, so the step's own process drives it,
  // under the step's lease, place and timeout, rather than leaving it to the driver workflows.driver names.
  const isInStep = nestedCall(process.env) !== undefined;
  // A private run's sessions and outputs stay on this machine, and a run with no teamai init leaves nothing behind:
  // neither has anything to drain. Inside a step the run is part of another run, whose driver drains when that one
  // ends, whatever a team's copy of the workflow says about private.
  const startsDrain = cached.definition.private !== true && !isEphemeral && !isInStep;
  const decided: DefaultDrive = !isInStep && !isEphemeral ? await driveByDefault(config) : { kind: 'drive', driver: LOCAL_DRIVER };
  const driver = decided.kind === 'drive' ? decided.driver : undefined;
  // Inside a command step, whose stdout is its answer, a line for stdout goes to stderr marked as one, as a verb's does.
  const isStepProgress = process.env[PROGRESS_STREAMS_ENV] === '1';

  const say = (line: string, stream: 'stdout' | 'stderr'): void => {
    if (json || stream === 'stderr') process.stderr.write(`${line}\n`);
    else if (isStepProgress) writeInfoLine(line);
    else process.stdout.write(`${line}\n`);
  };

  await startWorkflow(workflow, { driver, inputs: JSON.stringify(inputs) }, {
    ready: loaded,
    startsAs: 'cli',
    isResumeSaidWhenOpen: true,
    byDefault: decided,
    progress: say,
    present: async (scope, driven, secrets) => {
      if ('error' in driven && !json) {
        refused(driven.error);

        return;
      }

      const done = ShortcutDoneSchema.safeParse('data' in driven ? driven.data.done : undefined);
      const text = done.data?.outputs?.text;

      if (json || !done.success) writeEnvelope(driven, secrets);
      else if (text !== undefined && text !== '') process.stdout.write(`${redact(text, { envSecrets: secrets, patterns: false })}\n`);

      if (!done.success) return;
      ended = done.data;
      const exitCode = done.data.outcome === 'succeeded' ? done.data.outputs?.exit_code ?? 0 : 1;

      if (exitCode !== 0) await explainFailedSteps(scope, done.data.run, { secrets, isProgressShown: true });
      else await nameRunCopy(scope, done.data.run);
      process.exitCode = exitCode;

      if (startsDrain) await drainUnattended(scope, driven);
    },
  });

  return ended;
}

/**
 * The definition `--driver` names, opened, `teamai-local` for `local`, or undefined for none and `skill`, which is no
 * definition. `personal: false` skips the member's own definitions, for a run taken from another member.
 */
async function openNamedDriver(
  config: LocalConfig,
  name: string | undefined,
  { personal, needsAiTool }: { personal: boolean; needsAiTool?: boolean },
): Promise<{ ok: true; opened: OpenedDriver | undefined } | { ok: false; failure: WorkflowFailure }> {
  if (name === undefined || name === 'skill') return { ok: true, opened: undefined };
  const canAsk = process.stdin.isTTY && process.stderr.isTTY;

  return openDriver(config, name, { personal, mode: resolveRunMode(process.env), canAsk, purpose: 'run', checkout: process.cwd(), ...(needsAiTool !== undefined && { needsAiTool }) });
}

/**
 * The driver `workflow resume` without `--driver` drives run `runId` on: the definition it was last driven with on this
 * install, else the driver it awaits when this machine drives that one, else none, for local.
 */
async function resumedDriver(config: LocalConfig, runId: RunId): Promise<string | undefined> {
  const stored = await readRun(config, runId);

  if (stored === 'missing' || stored === 'corrupt') return undefined;
  const recorded = stored.driveOptions?.driver;

  if (recorded !== undefined) return recorded;
  const awaited = stored.awaits?.driver;

  return awaited !== undefined && await drivesHere(config, awaited) ? awaited : undefined;
}

async function closeDriver(opened: OpenedDriver | undefined): Promise<void> {
  if (opened) await disposeDriver(opened);
}

/**
 * The run's only driver as a start checks its strict requirements before the run exists: each runtime of the
 * definition `opened`, else `tools` alone, `tools` giving what `localStrict` says and an external one what it offered,
 * off this host. A definition with no `tools` has the host slot last, which gives what `localStrict` says and takes no
 * prompt step, nor an answer step when it runs alone, as on the built-in `host`. Unsaid is not met.
 */
function soleDriver(opened: OpenedDriver | undefined, localStrict: ReturnType<typeof localStrictCan>): SoleDriver {
  if (!opened) return { driver: 'local', offers: [{ runtime: 'tools', inProcess: true, can: localStrict }] };

  const offer = (entry: OpenedDriver['runtimes'][number]): SoleDriver['offers'][number] => (entry.kind === 'tools'
    ? { runtime: entry.use, inProcess: true, can: localStrict }
    : { runtime: entry.use, can: { network: entry.can.network ?? false, isolation: entry.can.isolation ?? 'none', env: entry.can.env ?? false, remote: true } });

  const host: SoleDriver['offers'][number] = { runtime: 'host', inProcess: true, can: { ...localStrict, prompt: false, ...(opened.runtimes.length === 0 && { answer: false as const }) } };
  const [first = host, ...rest] = opened.runtimes.some((entry) => entry.kind === 'tools') ? opened.runtimes.map(offer) : [...opened.runtimes.map(offer), host];

  return { driver: opened.driver.name, offers: [first, ...rest] };
}

/** Aborts on the first SIGINT or SIGTERM, so `teamai benchmark try` stops the setup or check it runs. A second one ends the process. */
function interruptSignal(): AbortSignal {
  const controller = new AbortController();

  for (const name of ['SIGINT', 'SIGTERM'] as const) process.once(name, () => controller.abort(name));

  return controller.signal;
}

/** The data of a successful envelope. */
type EnvelopeData = Extract<WorkflowEnvelope, { data: unknown }>['data'];

/** What `workflow next --json` does besides send its payload: the payload, and the prepare it asks for. */
interface JsonNextOptions {
  json?: string;
  prepare?: NextPrepare;
}

/** Refuses `--driver <kind>` on `command`, which takes only `--driver skill`, naming the kind given. */
function refusedDriverFlag(command: 'next' | 'report'): z.ZodOptional<z.ZodUndefined> {
  return z.undefined({ error: (issue) => `${command} takes --driver skill, not --driver ${String(issue.input)}` }).optional();
}

/**
 * The flags of `workflow next` for a driver that sends `--json`: `--prepare`, with `--attempt` for an attempt already
 * leased to it and `--adopt` for the place its session host made. The skill driver's flags are refused, the first given in
 * this order.
 */
const JsonNextOptionsSchema = z.object({
  driver: refusedDriverFlag('next'),
  wait: z.boolean().optional().refine((given) => !given, '--wait needs --driver skill'),
  takeover: z.boolean().optional().refine((given) => !given, '--takeover needs --driver skill'),
  confirmed: z.boolean().optional().refine((given) => !given, '--confirmed on next needs --driver skill --takeover'),
  choice: z.undefined({ error: '--choice needs --driver skill' }).optional(),
  ack: z.undefined({ error: '--ack needs --driver skill' }).optional(),
  json: z.string().optional(),
  prepare: z.boolean().optional(),
  attempt: z.string().optional(),
  adopt: z.string().optional(),
}).superRefine((options, ctx) => {
  if (options.adopt !== undefined && options.attempt === undefined) ctx.addIssue({ code: z.ZodIssueCode.custom, message: '--adopt needs --attempt, the attempt whose place the session host made' });
  else if (options.attempt !== undefined && !options.prepare) ctx.addIssue({ code: z.ZodIssueCode.custom, message: '--attempt needs --prepare' });
}).transform((options, ctx): JsonNextOptions => {
  const next: JsonNextOptions = {};

  if (options.json !== undefined) next.json = options.json;

  if (options.attempt === undefined) {
    if (options.prepare) next.prepare = true;

    return next;
  }

  const attempt = AttemptIdSchema.safeParse(options.attempt);

  if (!attempt.success) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: `--attempt takes the attempt of a lease, such as a1b2c3d4e; got ${options.attempt}` });

    return z.NEVER;
  }

  next.prepare = options.adopt !== undefined ? { attempt: attempt.data, adopt: path.resolve(options.adopt) } : { attempt: attempt.data };

  return next;
});

/** The flags of `workflow report` for a driver that sends `--json`. The skill driver's flags are refused. */
const JsonReportOptionsSchema = z.object({
  driver: refusedDriverFlag('report'),
  attempt: z.undefined({ error: '--attempt needs --driver skill' }).optional(),
  modelUnavailable: z.boolean().optional().refine((given) => !given, '--model-unavailable needs --driver skill'),
  json: z.string().optional(),
});

/** What `--driver <name>` asks a run command for: no driver, the driver `name` stands for, or a name that stands for none. */
type AskedDriver = { kind: 'unset' } | { kind: 'driver'; driver: Driver; name: string } | { kind: 'unknown'; name: string };

/** `--driver`, parsed once where a run command takes it. */
function askedDriver(name: string | undefined): AskedDriver {
  if (name === undefined) return { kind: 'unset' };
  const parsed = parseDriver(name);

  return parsed.ok ? { kind: 'driver', driver: parsed.driver, name } : { kind: 'unknown', name };
}

/** Whether `--driver` names `driver`. */
function asks(asked: AskedDriver, driver: 'local' | 'skill'): boolean {
  return asked.kind === 'driver' && asked.driver === driver;
}

/**
 * The refusal of a `--driver` that names none of `takes`, the drivers the command runs; undefined without one. A driver
 * definition's name passes: its lookup (`openNamedDriver`) refuses a definition that does not exist.
 */
function refusedDriver(asked: AskedDriver, takes: ReadonlyArray<'local' | 'skill'>): WorkflowFailure | undefined {
  switch (asked.kind) {
    case 'unset':
      return undefined;
    case 'unknown':
      return unsupportedDriver(asked.name);
    case 'driver':
      switch (asked.driver) {
        case 'local':
        case 'skill':
        case 'none':
          return takes.some((driver) => asks(asked, driver)) ? undefined : unsupportedDriver(asked.name);
        default: {
          // Only a definition's name is left, which its lookup decides: a driver teamai adds fails to compile here until a case above takes it.
          const definition: { external: DriverName } = asked.driver;

          return definition.external === asked.name ? undefined : unsupportedDriver(asked.name);
        }
      }

    default: {
      const unhandled: never = asked;

      return unhandled;
    }
  }
}

/** Answers the first issue of a `--json` driver's flags, as `invalid_arguments`. */
function refuseOptions(error: z.ZodError): void {
  writeEnvelope({ error: { code: 'invalid_arguments', message: error.issues[0]?.message ?? 'invalid options' } }, collectEnvSecrets());
}

export async function workflowNext(runId: string, options: {
  json?: string; prepare?: boolean; attempt?: string; adopt?: string; driver?: string; wait?: boolean; takeover?: boolean; confirmed?: boolean; choice?: string; ack?: string;
}): Promise<void> {
  const { driver: kind, ...rest } = options;

  if (refusedNested(nestedCall(process.env), kind === 'skill')) return;

  if (kind === 'skill') {
    await workflowSkill({ kind: 'next', run: runId, options: rest });

    return;
  }

  setStderrOnly(true);
  const parsedOptions = JsonNextOptionsSchema.safeParse(options);

  if (!parsedOptions.success) {
    refuseOptions(parsedOptions.error);

    return;
  }

  const { prepare } = parsedOptions.data;
  const payload = readJson(parsedOptions.data.json, 'Pass --json with a driver object');

  if (!payload.ok) {
    writeEnvelope(payload.envelope, collectEnvSecrets());

    return;
  }

  const parsed = parseNextPayload(payload.value);

  if (isRefusal(parsed)) {
    writeEnvelope({ error: { code: 'invalid_json', message: parsed } }, collectEnvSecrets());

    return;
  }

  const loaded = await readyRunConfig(runId, { allowRemote: parsed.request.claim === true });

  if (!('config' in loaded)) {
    refuse(loaded);

    return;
  }

  const { config, env, secrets } = loaded;
  const run = RunIdSchema.safeParse(runId);

  // A claim continues the run as a resume does, so it makes the resume's check first.
  if (parsed.request.claim === true && run.success && !await sessionDrivesRun(config, run.data)) {
    const caller = invokeCaller(false);
    const refused = await resumeRefusal(config, run.data, caller, { published: true, act: 'claim' });

    if (refused) {
      writeEnvelope({ error: refused }, secrets);

      return;
    }
  }

  writeEnvelope(await inProcessClient({ config, env }).next(runId, payload.value, prepare ? { prepare } : undefined), secrets);
}

export async function workflowReport(runId: string, options: { json?: string; driver?: string; attempt?: string; modelUnavailable?: boolean }): Promise<void> {
  const { driver: kind, ...rest } = options;
  // A runner of the skill driver carries the marker of the attempt it reports.
  const runner = kind === 'skill' && options.attempt !== undefined && isAttemptRunner(process.env, runId, options.attempt);

  if (!runner && refusedNested(nestedCall(process.env), kind === 'skill')) return;

  if (kind === 'skill') {
    await workflowSkill({ kind: 'report', run: runId, options: rest });

    return;
  }

  setStderrOnly(true);
  const parsedOptions = JsonReportOptionsSchema.safeParse(options);

  if (!parsedOptions.success) {
    refuseOptions(parsedOptions.error);

    return;
  }

  const payload = readJson(parsedOptions.data.json, 'Pass --json with attempt, revision, outcome, and driver');

  if (!payload.ok) {
    writeEnvelope(payload.envelope, collectEnvSecrets());

    return;
  }

  const parsed = parseReport(payload.value);

  if (isRefusal(parsed)) {
    writeEnvelope({ error: { code: 'invalid_report', message: parsed } }, collectEnvSecrets());

    return;
  }

  const loaded = await readyRunConfig(runId);

  if (!('config' in loaded)) {
    refuse(loaded);

    return;
  }

  const { config, env, secrets } = loaded;
  writeEnvelope(await inProcessClient({ config, env }).report(runId, payload.value), secrets);
}


async function workflowControl(runId: string, operation: (config: LocalConfig, secrets: Record<string, string>) => Promise<WorkflowEnvelope>): Promise<void> {
  setStderrOnly(true);

  if (refusedNested(nestedCall(process.env), false)) return;
  const loaded = await readyRunConfig(runId);

  if (!('config' in loaded)) {
    refuse(loaded);

    return;
  }

  writeEnvelope(await operation(loaded.config, loaded.secrets), loaded.secrets);
}

/**
 * Records a HITL answer with the provenance decided from this process and the driver UI `--json` declares. With
 * `--driver skill`, the skill driver records the agent's answer to an optional gate.
 */
export async function workflowRespond(runId: string, step: string, choice: string, options: { note?: string; pass?: string; json?: string; driver?: string }): Promise<void> {
  const { driver: kind, ...rest } = options;

  if (refusedNested(nestedCall(process.env), kind === 'skill')) return;

  if (kind === 'skill') {
    await workflowSkill({ kind: 'respond', run: runId, step, choice, options: rest });

    return;
  }

  if (kind !== undefined) {
    setStderrOnly(true);
    writeEnvelope({ error: { code: 'invalid_arguments', message: `respond takes --driver skill, not --driver ${kind}` } }, collectEnvSecrets());

    return;
  }

  const pass = options.pass === undefined ? undefined : Number(options.pass);

  if (pass !== undefined && (!/^\d+$/.test(options.pass!) || !Number.isSafeInteger(pass) || pass < 1)) {
    writeEnvelope({ error: { code: 'invalid_pass', message: 'Pass --pass as a positive integer identifying the HITL pass' } }, collectEnvSecrets());

    return;
  }

  let driverAnswer: ParsedResponsePayload | undefined;

  if (options.json !== undefined) {
    const payload = readJson(options.json, 'Pass --json with a driver object');

    if (!payload.ok) {
      writeEnvelope(payload.envelope, collectEnvSecrets());

      return;
    }

    const declared = parseResponsePayload(payload.value);

    if (isRefusal(declared)) {
      writeEnvelope({ error: { code: 'invalid_json', message: declared } }, collectEnvSecrets());

      return;
    }

    driverAnswer = declared;
  }

  const caller = callerProvenance(process.env, process.stdin);
  const provenance = respondProvenance(driverAnswer ? { kind: 'driver-json', driver: driverAnswer.driver, caller } : { kind: 'terminal', caller });
  const queued = driverAnswer?.queued === undefined ? undefined : { driver: driverAnswer.driver, attempts: driverAnswer.queued };
  await workflowControl(runId, async (config, secrets) => withIgnored(await respondToHitl(config, runId, secrets, {
    step, choice, note: options.note, pass, provenance, queued,
  }), driverAnswer?.ignored ?? []));
}

/** Retries a step without starting another local driver, and says on stderr which other steps run again with it. */
export async function workflowRetry(runId: string, step: string): Promise<void> {
  await workflowControl(runId, async (config, secrets) => {
    const retried = await retryStep(config, runId, secrets, step);
    const runsAgain = retriedRunsAgain(retried);

    if (runsAgain.length > 0) log.info(`Retrying ${step} runs again: ${runsAgain.join(', ')}`);

    return retried;
  });
}

/**
 * Cancels a run or step through the shared control operation. With no live local driver of the run on this machine, it
 * also stops what the cancelled attempts left running on their step runtimes, then releases the logins they held. A live
 * local driver keeps the run's lock and does both itself, as a skill driver's runner still running does for its attempt.
 * `release` names an attempt to let go without its runtime's close.
 */
export async function workflowCancel(runId: string, step?: string, options: { release?: string } = {}): Promise<void> {
  await workflowControl(runId, async (config, secrets) => {
    const run = RunIdSchema.safeParse(runId);
    const release = options.release === undefined ? undefined : AttemptIdSchema.safeParse(options.release);

    if (release?.success === false) return { error: { code: 'invalid_arguments', message: `--release takes an attempt id, such as a0123abcd, not ${options.release}.` } };

    if (!run.success) return cancelRun(config, runId, secrets, step);

    // Cancelled under the run's lock, no driver of the run starts between the cancel and the stop. A run that already
    // settled is stopped again, so an attempt its runtime could not stop before is tried once more.
    const taken = await takeRunLock(config, run.data, async (lock): Promise<WorkflowEnvelope> => {
      const cancelled = await cancelRun(config, runId, secrets, step, undefined, { heldLock: lock });
      const isSettled = 'error' in cancelled && cancelled.error.code === 'run_settled';
      const stopped = !('error' in cancelled) || isSettled ? await stopCancelledAttempts(config, lock, { isRunnerHolding: isSkillRunnerHolding, release: release?.data }) : undefined;
      // After their processes stopped, which a run one of them drove ran in.
      await endRunsPartOfCancelled(config, run.data);

      // Of a run that had settled, what this cancel did is the places it closed or let go, which it answers with.
      if (!isSettled || stopped === undefined || stopped.closed.length + stopped.released.length === 0) return cancelled;

      return { data: { run: { id: runId, status: stopped.status }, ...(stopped.closed.length > 0 && { closed: stopped.closed }), ...(stopped.released.length > 0 && { released: stopped.released }) } };
    }, { waitMs: 0 }).catch(runRemovalRefusal);

    if (!('kind' in taken)) return taken;

    if (taken.kind === 'held') return taken.value;

    if (release) log.warn(`A driver of run ${runId} is still live, so attempt ${release.data} is not released. Stop that driver, then run teamai workflow cancel ${runId} --release ${release.data} again.`);
    const cancelled = await cancelRun(config, runId, secrets, step);
    // The live driver stops the cancelled attempts too, and ends these runs as it closes each; ended here, they stop now.
    await endRunsPartOfCancelled(config, run.data);

    return cancelled;
  });
}

/**
 * Ends the runs part of each attempt run `run` cancelled (`endRunsPartOf`), by this cancel or one before it, as a cancel
 * of a run that settled stops again what its cancelled attempts left.
 */
async function endRunsPartOfCancelled(config: LocalConfig, run: RunId): Promise<void> {
  const state = await readRun(config, run);

  if (state === 'missing' || state === 'corrupt') return;

  for (const attempt of state.cancelledAttempts ?? []) {
    const parsed = AttemptIdSchema.safeParse(attempt);

    if (parsed.success) await endRunsPartOf(config, { run, attempt: parsed.data });
  }
}

/** Publishes a run to teamai-reports, with the sessions its unsettled steps continue when asked. */
export async function workflowPublish(runId: string, options: { sessions?: boolean } = {}): Promise<void> {
  setStderrOnly(true);

  if (refusedNested(nestedCall(process.env), false)) return;
  const loaded = await readyRunConfig(runId);

  if (!('config' in loaded)) {
    refuse(loaded);

    return;
  }

  const { secrets } = loaded;
  const run = RunIdSchema.safeParse(runId);

  if (!run.success) {
    writeEnvelope({ error: { code: 'invalid_run', message: 'Run id must look like r followed by 8 or 16 hex digits' } }, secrets);

    return;
  }

  // A driver of the run running a step here answers driver_running, since a runner could take the offered run and run
  // that step a second time; and no driver of it starts here until the offer is up.
  const taken = await whileNoDriverHere(loaded.config, run.data, async () => await publishRun(loaded.config, run.data, { checkout: process.cwd(), sessions: options.sessions ? resumableSessions : undefined }))
    .catch(runRemovalRefusal);

  if (!('kind' in taken) || taken.kind === 'busy') {
    writeEnvelope({ error: taken.error }, secrets);

    return;
  }

  const published = taken.value;

  if (published.ok && published.value.skipped) {
    const list = published.value.skipped.map((session) => `${session.tool} session ${session.id}`).join(', ');
    log.warn(`Could not read ${list} on this machine, so they were not archived. Each step that continues them resumes the newest session of its chain that was.`);
  }

  writeEnvelope(published.ok ? { data: { ...published.value } } : { error: published.error }, secrets);
}

type ResumeOptions = {
  driver?: string; tools?: string; autoApprove?: boolean; claim?: boolean; confirmed?: boolean; parallel?: string; hitl?: string; judge?: boolean; next?: boolean; sandbox?: boolean;
  /** `--pool [name]`: true when given with no name. */
  pool?: string | true;
};

/**
 * `judge` is false with `--no-judge`. Without a run id, lists the runs this checkout can resume, or with `--next` takes
 * the oldest one teamai-reports offers.
 */
export async function workflowResume(runId: string | undefined, options: ResumeOptions): Promise<void> {
  const asked = askedDriver(options.driver);

  if (refusedNested(nestedCall(process.env), asks(asked, 'skill'))) return;

  if (options.pool !== undefined && !options.next) {
    setStderrOnly(true);
    refuse({ error: { code: 'invalid_arguments', message: '--pool takes an attempt a fleet pool offers, so it goes with --next: teamai workflow resume --next --pool [name]' } });

    return;
  }

  if (options.next || runId === undefined) {
    // A run another member handed over runs on the team's tools, never on this member's own instances.
    if (options.next) ignorePersonalToolInstances();
    await resumeOffered(runId, options, asked);

    return;
  }

  if (asks(asked, 'skill')) {
    const { driver: _skill, ...rest } = options;
    await workflowSkill({ kind: 'resume', run: runId, options: rest });

    return;
  }

  setStderrOnly(true);
  const nonSkill = NonSkillRunOptionsSchema.safeParse(options);

  if (!nonSkill.success) {
    refuseOptions(nonSkill.error);

    return;
  }

  const refusedAsked = refusedDriver(asked, ['local']);

  if (refusedAsked) {
    writeEnvelope({ error: refusedAsked }, collectEnvSecrets());

    return;
  }

  const loaded = await readyRunConfig(runId, { allowRemote: true });

  if (!('config' in loaded)) {
    refuse(loaded);

    return;
  }

  const { secrets } = loaded;
  const run = RunIdSchema.safeParse(runId);

  if (!run.success) {
    writeEnvelope({ error: { code: 'invalid_run', message: 'Run id must look like r followed by 8 or 16 hex digits' } }, secrets);

    return;
  }

  const parsedTools = parseTools(options.tools);

  if (!parsedTools.ok) {
    writeEnvelope({ error: { code: 'invalid_tools', message: parsedTools.message } }, secrets);

    return;
  }

  const { tools } = parsedTools;
  const local = await readRun(loaded.config, runId);
  const outdated = local === 'missing' || local === 'corrupt' ? undefined : outdatedBenchmarkPlan(local);

  if (outdated) {
    writeEnvelope({ error: outdated }, secrets);

    return;
  }

  const caller = invokeCaller(options.confirmed);
  const refused = await sessionDrivesRun(loaded.config, run.data) ? undefined : await resumeRefusal(loaded.config, run.data, caller, { published: true, claim: options.claim === true });

  if (refused) {
    writeEnvelope({ error: refused }, secrets);

    return;
  }

  // Without --driver, the run resumes on the definition it was last driven with here, which may no longer resolve, else on local.
  const stored = await readRun(loaded.config, run.data);
  const needsAiTool = stored === 'missing' || stored === 'corrupt' || definitionNeedsAiTool(stored.definition, stored.workflows ?? {});
  const defined = await openNamedDriver(loaded.config, options.driver ?? await resumedDriver(loaded.config, run.data) ?? LOCAL_DRIVER, { personal: true, needsAiTool });

  if (!defined.ok) {
    writeEnvelope({ error: defined.failure }, secrets);

    return;
  }

  try {
    await resumeDriven(loaded, run.data, { tools, options, caller, opened: defined.opened });
  } finally {
    await closeDriver(defined.opened);
  }
}

/** Resumes run `runId` and drives it here, with the local loop or on the definition `opened`. */
async function resumeDriven(loaded: Ready, runId: RunId, { tools, options, caller, opened }: { tools: Record<string, string>; options: ResumeOptions; caller: InvokeCaller; opened: OpenedDriver | undefined }): Promise<void> {
  const { secrets } = loaded;

  // Claimed under the driver lock, so a driver of this run already running here never drives the claimed run.
  await writeDriven(loaded.config, await withDriverLock(loaded.config, runId, async (drive) => {
    const resumed = await resumeRun(loaded.config, runId, { claim: options.claim === true, checkout: process.cwd(), takeover: takeoverFor(caller) });

    if (!resumed.ok) return { error: resumed.error };
    // A --confirmed that answered the takeover answered no invoke: ask of the run, asked now that the run is this
    // install's, so the same command with --confirmed answers it.
    const invokeAsked = resumed.value?.ownership === 'took_over' ? await resumeRefusal(loaded.config, runId, { ...caller, confirmed: false }, { published: false }) : undefined;

    if (invokeAsked) return { error: invokeAsked };
    const stored = await readRun(loaded.config, runId);

    if (stored === 'missing' || stored === 'corrupt') {
      return stored === 'missing'
        ? { error: { code: 'run_not_found', message: `Run ${runId} was not found` } }
        : { error: { code: 'run_unreadable', message: `Run ${runId} could not be read` } };
    }

    const cwd = localWorkspace(stored);

    return withPassScoring(loaded, runId, { ...definedDrive(opened, tools), toolPaths: loaded.teamConfig.toolPaths, autoApprove: options.autoApprove, sandbox: options.sandbox }, (scored) => drive(cwd, scored));
  }), secrets);
}

/** `workflow resume` without a run id: lists the runs this checkout can resume, or with `--next` takes the oldest offered one. */
async function resumeOffered(runId: string | undefined, options: ResumeOptions, asked: AskedDriver): Promise<void> {
  setStderrOnly(true);
  const isSkill = asks(asked, 'skill');
  const answer = isSkill ? refuseSkill : refuse;
  const refusal = resumeOfferedRefusal(runId, options, asked);

  if (refusal) {
    answer({ error: refusal });

    return;
  }

  const nonSkill = isSkill ? undefined : NonSkillRunOptionsSchema.safeParse(options);

  if (nonSkill && !nonSkill.success) {
    refuseOptions(nonSkill.error);

    return;
  }

  // Checked before any run is picked, so a command line that could take no run fails even while none is offered.
  const skillResume = isSkill && options.next ? parseSkillResume({ ...withoutDriver(options), next: true }, process.env) : undefined;

  if (skillResume && 'error' in skillResume) {
    refuse(skillResume);

    return;
  }

  const parsedTools = isSkill ? parseTools(undefined) : parseTools(options.tools);

  if (!parsedTools.ok) {
    answer({ error: { code: 'invalid_tools', message: parsedTools.message } });

    return;
  }

  const { tools } = parsedTools;
  const loaded = await readyConfig();

  if (!('config' in loaded)) {
    answer(loaded);

    return;
  }

  const evidence = agentEvidence(process.env);
  // `--driver skill` counts as an agent's, as it does for a start.
  const caller: InvokeCaller = invokeCaller(options.confirmed);

  if (isSkill && evidence.kind === 'none') caller.evidence = { kind: 'skill-driver' };

  // The skill driver's session asks the person; the local driver asks at this terminal, which a cron job has not.
  const taker: Taker = isSkill
    ? { caller, driver: 'skill', hasPerson: caller.mode === 'attended' }
    : { caller, driver: 'local', tools, sandbox: options.sandbox === true, hasPerson: personAnswers(caller.mode), autoApprove: options.autoApprove ?? loaded.config.workflows?.auto_approve === true };

  if (!options.next) {
    await listResumable(loaded, taker);

    return;
  }

  if (options.pool !== undefined) {
    await takeFleetNext(loaded, options.pool === true ? DEFAULT_FLEET_POOL : options.pool, options.driver);

    return;
  }

  // A run taken from another member runs on the team's definition, never on one of this member's own.
  const defined = isSkill ? { ok: true as const, opened: undefined } : await openNamedDriver(loaded.config, options.driver ?? LOCAL_DRIVER, { personal: false });

  if (!defined.ok) {
    answer({ error: defined.failure });

    return;
  }

  // A runtime of the definition named that keeps each step in a sandbox takes a step strictly needing one, as --sandbox does.
  const hasSandboxRuntime = defined.opened?.runtimes.some((entry) => entry.kind === 'external' && entry.can.isolation === 'sandbox') === true;

  try {
    await takeNext(loaded, taker.driver === 'local' && hasSandboxRuntime ? { ...taker, sandbox: true } : taker, options, defined.opened);
  } finally {
    await closeDriver(defined.opened);
  }
}

/** Why `workflow resume` without a run id refuses its command line, before it reads anything. */
function resumeOfferedRefusal(runId: string | undefined, options: ResumeOptions, asked: AskedDriver): WorkflowFailure | undefined {
  if (runId !== undefined) {
    return { code: 'invalid_arguments', message: `--next takes the oldest run teamai-reports offers, so it takes no run id. To continue run ${runId}: teamai workflow resume ${runId}` };
  }

  if (options.claim) {
    return options.next
      ? { code: 'invalid_arguments', message: '--next claims the run it takes, so it takes no --claim' }
      : { code: 'invalid_arguments', message: '--claim takes over the run you name: teamai workflow resume <run> --claim' };
  }

  if (options.pool !== undefined && asks(asked, 'skill')) {
    return { code: 'invalid_arguments', message: '--pool runs a fleet attempt in this process, so it takes no --driver skill: teamai workflow resume --next --pool [name]' };
  }

  return refusedDriver(asked, ['local', 'skill']);
}

/**
 * Takes and runs the oldest attempt fleet pool `pool` offers for this checkout's business repository that another
 * member did not take first, or answers `idle` with the count of offered attempts it left.
 */
async function takeFleetNext({ config, secrets }: Ready, pool: string, driver: string | undefined): Promise<void> {
  const root = process.cwd();
  const repository = getRepoIdentity(root);

  if (!usesBranchWorktree(config)) {
    refuse({ error: { code: 'unsupported_repo', message: 'workflow resume --next --pool takes the attempts teamai-reports offers, and an http team repo has no teamai-reports.' } });

    return;
  }

  if (repository === null) {
    refuse({ error: { code: 'origin_unavailable', message: `${root} has no origin, so resume --next --pool cannot tell which business repository's attempts to take. Run it in a checkout of the business repository.` } });

    return;
  }

  const unready = await refreshedReports(config);

  if (unready) {
    refuse({ error: unready });

    return;
  }

  // A member runs an attempt on the team's or a shipped definition it names, never on one of its own (D4), so where the
  // step runs does not depend on what this machine defines.
  const defined = await openNamedDriver(config, driver ?? LOCAL_DRIVER, { personal: false });

  if (!defined.ok) {
    refuse({ error: defined.failure });

    return;
  }

  try {
    const place = memberPlace(defined.opened);

    if ('refused' in place) {
      refuse({ error: { code: 'driver_invalid', message: place.refused } });

      return;
    }

    writeEnvelope(await takeFleetAttempt(config, { pool, repository, root, member: await installOwner(config), secrets, place }), secrets);
  } finally {
    await closeDriver(defined.opened);
  }
}

/**
 * Claims and drives the oldest run teamai-reports offers that `taker` can finish in this checkout's business
 * repository, trying the next one when another runner claimed it first, or answers `idle` with the count of offered
 * runs it skipped. Says why it left each run of this repository it skipped. The local driver runs prompt steps on the
 * taker's `tools`.
 */
async function takeNext(loaded: Ready, taker: Taker, options: ResumeOptions, opened: OpenedDriver | undefined): Promise<void> {
  const { config, secrets } = loaded;
  const isSkill = taker.driver === 'skill';
  const answer = isSkill ? refuseSkill : refuse;
  const repository = getRepoIdentity(process.cwd()) ?? undefined;

  const unready = !usesBranchWorktree(config)
    ? { code: 'unsupported_repo', message: 'workflow resume --next takes the runs teamai-reports offers, and an http team repo has no teamai-reports.' }
    : repository === undefined
      ? { code: 'origin_unavailable', message: `${process.cwd()} has no origin, so resume --next cannot tell which business repository's runs to take. Run it in a checkout of the business repository.` }
      : await refreshedReports(config);

  if (unready) {
    answer({ error: unready });

    return;
  }

  const [runs, self] = await Promise.all([PublishedRuns.list(config, { taker, env: loaded.env }), installOwner(config)]);
  const others = runs.filter((run) => run.offer !== undefined && run.owner.id !== self.id);
  const candidates = PublishedRuns.candidates(runs, { repository, hasPerson: taker.hasPerson, self: self.id });

  for (const run of others) if (run.repository === repository && !candidates.includes(run)) saidLeft(run);
  let moved = 0;

  for (const run of candidates) {
    const taken = taker.driver === 'skill'
      ? await skillAnswer({ kind: 'resume', run: run.run, options: { ...withoutDriver(options), next: true } })
      : { envelope: await driveOffered(loaded, run, { tools: taker.tools, autoApprove: options.autoApprove, sandbox: options.sandbox, opened }), secrets };

    if ('error' in taken.envelope && taken.envelope.error.code === 'state_moved') {
      moved += 1;
      continue;
    }

    if (isSkill) {
      if (!('error' in taken.envelope)) saidClaimed(run);
      writeEnvelope(taken.envelope, taken.secrets);
    } else {
      await writeDriven(config, taken.envelope, secrets);
    }

    return;
  }

  writeEnvelope({ data: { idle: { offered: others.length - moved } } }, secrets);
}

function withoutDriver(options: ResumeOptions): Omit<ResumeOptions, 'driver' | 'next'> {
  const { driver: _driver, next: _next, ...rest } = options;

  return rest;
}

/** Claims offered run `run` under this machine's driver lock, as `resume <run>` does, and drives it with the local driver. */
async function driveOffered({ config, teamConfig, env }: Ready, run: PublishedRun, options: { tools: Record<string, string>; autoApprove?: boolean; sandbox?: boolean; opened: OpenedDriver | undefined }): Promise<WorkflowEnvelope> {
  return withDriverLock(config, run.run, async (drive) => {
    const claimed = await claimOffered(config, run.run, { checkout: process.cwd() });

    if (!claimed.ok) return { error: claimed.error };
    saidClaimed(run);
    const local = { ...definedDrive(options.opened, options.tools), toolPaths: teamConfig.toolPaths, autoApprove: options.autoApprove, sandbox: options.sandbox };

    return withPassScoring({ config, env }, RunIdSchema.parse(run.run), local, (scored) => drive(process.cwd(), scored));
  });
}

function saidClaimed(run: PublishedRun): void {
  log.success(`Claimed ${run.run} (${run.workflow}) from ${safeText(run.owner.user)}`);
}

/** Says why `--next` left offered run `run`: what this machine lacks, which someone should fix, else who it is left for. */
function saidLeft({ run, workflow, offer }: PublishedRun): void {
  if (!offer) return;

  if (offer.refusal) log.info(safeText(`Left ${run} (${workflow}) offered: ${offer.refusal.message}`));
  else if (offer.lacks.length > 0) log.warn(safeText(`Left ${run} (${workflow}) offered: ${lacksText(offer.lacks)}`));
  else log.info(safeText(`Left ${run} (${workflow}) offered for a person: ${offer.needs.join('; ')}`));
}

/** Each lack with what gives it, as `workflow resume` lists them and `--next` says them. */
function lacksText(lacks: readonly Lack[]): string {
  return lacks.map((lack) => `${lack.reason}: ${lack.fix}`).join('; ');
}

/** Fetches teamai-reports into this machine's reports checkout, as `teamai pull` does, or says why it could not. */
async function refreshedReports(config: LocalConfig): Promise<WorkflowFailure | undefined> {
  try {
    await readableReportsWorktree(config);

    return undefined;
  } catch (error) {
    return {
      code: 'reports_unreachable',
      message: reportsRefusedMessage(error)
        ?? `teamai-reports could not be read from the team repo's origin (${error instanceof Error ? error.message : String(error)}). Check the connection and try again.`,
    };
  }
}

/**
 * Prints the runs this checkout can resume, a row each, in the order `PublishedRuns.resumable` gives them. Fetches
 * teamai-reports as `teamai pull` does, and lists from the last fetch when it cannot.
 */
async function listResumable({ config, env }: Ready, taker: Taker): Promise<void> {
  const unread = usesBranchWorktree(config) ? await refreshedReports(config) : undefined;

  if (unread) log.warn(`${unread.message} Listing the runs this machine last saw there.`);
  const repository = getRepoIdentity(process.cwd()) ?? undefined;
  const runs = await PublishedRuns.resumable(config, { taker, env, repository });
  const attempts = repository === undefined ? [] : await listOpenAttempts(config, repository);

  if (runs.length === 0) process.stdout.write(`No runs to resume here: this machine has no running run, and teamai-reports offers none for ${repository ?? 'a checkout without an origin'}.\n`);
  else process.stdout.write(table([['RUN', 'WORKFLOW', 'STATUS', 'OWNER', 'WHERE'], ...runs.map(resumableRow)]));

  if (attempts.length === 0) return;
  process.stdout.write(`\nAttempts out on a fleet (teamai workflow resume --next --pool <pool> takes an offered one):\n`);
  const rows = await Promise.all(attempts.map(async (attempt) => attemptRow(attempt, woken(await readOfferedMarker(config, attempt.run, attempt.attempt)))));
  process.stdout.write(table([['RUN', 'ATTEMPT', 'STEP', 'POOL', 'STATE', 'MEMBER', 'CLAIMED', 'LAST PROGRESS', 'WOKEN'], ...rows]));
}

/**
 * An attempt out on a fleet, as a row: who claimed it, when, and when it last wrote progress, and `woke`: where the
 * runtime its fleet entry's `wake` names launched a member for it, which only the install that offered it knows.
 */
function attemptRow(attempt: OpenAttempt, woke: string | undefined): string[] {
  const claimed = attempt.state === 'offered' ? undefined : attempt;

  return [attempt.run, attempt.attempt, attempt.lease.step, attempt.pool, attempt.state, claimed ? ownerText(claimed.member) : '-', claimed?.claimedAt ?? '-', claimed?.progressAt ?? '-', woke === undefined ? '-' : safeText(woke)];
}

function ownerText(owner: HandoffOwner): string {
  return `${owner.user} (install ${owner.id.slice(0, 8)}…)`;
}

/** A run `workflow resume` lists, as a row: what resumes it here, or why a person resumes it instead. */
function resumableRow(resumable: ResumableRun): string[] {
  switch (resumable.kind) {
    case 'offered': {
      const { run, workflow, owner, offer } = resumable.published;

      if (offer.refusal) return [run, workflow, offer.refusal.code === 'needs_local_driver' ? 'needs the local driver' : offer.refusal.code, ownerText(owner), `offered on teamai-reports: ${offer.refusal.message}`];
      // Another install's run: `--claim` takes it over whether or not this machine still holds an earlier copy of it.
      const take = offer.needs.length > 0 ? `a person runs teamai workflow resume ${run} --claim` : 'teamai workflow resume --next';

      // What this machine lacks comes first: nobody here can finish the run, a person included, until it is fixed.
      if (offer.lacks.length > 0) return [run, workflow, 'cannot run here', ownerText(owner), `offered on teamai-reports, ${[lacksText(offer.lacks), ...offer.needs].join('; ')}; then ${take}`];

      if (offer.needs.length > 0) return [run, workflow, 'needs a person', ownerText(owner), `offered on teamai-reports, ${offer.needs.join('; ')}: ${take}`];

      // A runner takes it and finds out by running whether it reaches a person, handing it back if it does.
      const may = offer.mayNeed.length > 0 ? `, may need a person at ${offer.mayNeed.join(', ')}` : '';

      return [run, workflow, 'running', ownerText(owner), `offered on teamai-reports${may}: teamai workflow resume --next`];
    }

    case 'here': {
      const { run, isOffered } = resumable;

      return [run.id, run.name, 'running', 'this install', `local${isOffered ? ', offered on teamai-reports' : ''}: teamai workflow resume ${run.id}`];
    }

    case 'claimed': {
      const { run, owner, ownedAt } = resumable;

      return [run.id, run.name, 'claimed', ownerText(owner), `claimed on teamai-reports since ${ownedAt}: teamai workflow resume ${run.id} --claim takes it back`];
    }

    case 'ended': {
      const { run, owner, status } = resumable;

      return [run.id, run.name, status, ownerText(owner), `ended on teamai-reports: teamai workflow resume ${run.id} --claim brings how it ended here`];
    }

    default: {
      const unhandled: never = resumable;

      return unhandled;
    }
  }
}

/**
 * `rows` as columns padded to their widest cell, two spaces apart, the last left unpadded. Every cell is printed
 * without control characters, since a teammate's snapshot supplies names and messages.
 */
function table(rows: string[][]): string {
  const cells = rows.map((row) => row.map(safeText));
  const widths = cells[0]?.map((_, column) => Math.max(...cells.map((row) => row[column]?.length ?? 0))) ?? [];

  return cells.map((row) => row.map((cell, column) => (column === row.length - 1 ? cell : cell.padEnd(widths[column] ?? 0))).join('  ')).join('\n').concat('\n');
}

/** A benchmark verb that runs as a step: what it prints on stdout, or why it failed, on stderr with exit 1. */
function writeStepOutput(answer: { failure: WorkflowFailure } | { output: unknown }): void {
  if ('failure' in answer) {
    log.error(`${answer.failure.code}: ${answer.failure.message}`);
    process.exitCode = 1;

    return;
  }

  process.stdout.write(`${JSON.stringify(answer.output)}\n`);
}

/** `teamai benchmark plan <suite>`: the step that plans a benchmark run. */
export async function benchmarkPlan(suite: string, options: { aliases?: string; tasks?: string; arms?: string }): Promise<void> {
  setStderrOnly(true);
  const aliases = options.aliases ?? 'team';

  if (aliases !== 'team' && aliases !== 'member') {
    writeStepOutput({ failure: { code: 'invalid_arguments', message: `--aliases takes team, the team's models/aliases.yaml, or member, your ~/.teamai/models/aliases.yaml over the team's; got ${aliases}.` } });

    return;
  }

  const tasks = namesOf(options.tasks ?? '[]');

  if (tasks === undefined) {
    writeStepOutput({ failure: { code: 'invalid_arguments', message: `--tasks takes a JSON array of task ids, such as ["fix-login"], or [] for every task; got ${options.tasks}.` } });

    return;
  }

  const arms = namesOf(options.arms ?? '[]');

  if (arms === undefined) {
    writeStepOutput({ failure: { code: 'invalid_arguments', message: `--arms takes a JSON array of arm names, such as ["claude"], or [] for every arm; got ${options.arms}.` } });

    return;
  }

  const planned = await planStep(suite, process.env, { memberAliases: aliases === 'member', chosen: { tasks, arms } });
  writeStepOutput('failure' in planned ? planned : { output: planned.planned });
}

/** The task ids or arm names `benchmark plan --tasks` or `--arms` takes: a JSON array of strings; undefined when `text` is not one. */
function namesOf(text: string): string[] | undefined {
  try {
    return z.array(z.string().min(1)).safeParse(JSON.parse(text)).data;
  } catch {
    return undefined;
  }
}

/** `teamai benchmark report`: the `finally` step that reports a benchmark run. */
export async function benchmarkReport(): Promise<void> {
  setStderrOnly(true);
  const reported = await reportBenchmark(process.env, collectEnvSecrets());
  writeStepOutput('failure' in reported ? reported : { output: reported.report });
}

const BenchmarkDoneSchema = z.object({
  run: z.string().optional(),
  outputs: z.object({ text: z.string() }).partial().passthrough().optional(),
  finally: z.array(z.object({ id: z.string() }).passthrough()).optional(),
}).passthrough();

/**
 * `teamai benchmark run <suite>`: plans the suite once without a run, so a suite that cannot run leaves none, then
 * starts the workflow `teamai-benchmark`, the team's or teamai's default, with the suite as its input and the suite's timeout as
 * the run's, on the driver `--driver` names, else the one `workflows.driver` names, else local. Exits as `workflow start` does for the run's outcome,
 * and also 1 when a `finally` step failed or was cancelled: the report; the checks gate, which fails when a check
 * could not run; the results gate, which fails when no trial produced a result and a trial ended in an error; or the
 * regression gate, which with `--fail-on-regression` fails when an arm dropped against the newest earlier comparable
 * record on teamai-reports. A record still pending never changes it.
 */
export async function benchmarkRun(suite: string, options: { driver?: string; sandbox?: boolean; memberAliases?: boolean; task?: string[]; arm?: string[]; failOnRegression?: boolean }): Promise<void> {
  setStderrOnly(true);
  const loaded = await readyStartConfig(BENCHMARK_WORKFLOW);

  if (!('config' in loaded)) {
    refuse(loaded);

    return;
  }

  const { config, secrets } = loaded;

  const memberAliases = options.memberAliases === true;
  const chosen = { tasks: options.task ?? [], arms: options.arm ?? [] };
  // The plan step decides unattended trials from the step that runs its plan; refusals do not depend on it.
  const preflight = await planBenchmark(config, suite, { checkout: process.cwd(), memberAliases, unattended: false, chosen });

  if ('refused' in preflight) {
    writeEnvelope(preflight.refused, secrets);

    return;
  }

  const workflow = await loadCachedWorkflow(config, BENCHMARK_WORKFLOW);

  if (!workflow) {
    const conflict = await namespaceConflictOf(config, BENCHMARK_WORKFLOW);
    writeEnvelope({ error: conflict === undefined ? workflowNotFound(BENCHMARK_WORKFLOW) : { code: 'workflow_namespace_conflict', message: conflict } }, secrets);

    return;
  }

  // The inputs teamai-benchmark may leave out, and the refusal when a flag needs one a team file leaves out.
  const optionalInputs = [
    {
      input: 'aliases', value: memberAliases ? 'member' : 'team', isGiven: memberAliases,
      refusal: (file: string) => `The team's ${file} replaces teamai's benchmark workflow and takes no input aliases, so teamai benchmark run cannot give it --member-aliases. Add aliases: string to its inputs and pass it to teamai benchmark plan --aliases, or run without --member-aliases.`,
    },
    {
      input: 'tasks', value: chosen.tasks, isGiven: chosen.tasks.length > 0,
      refusal: (file: string) => `The team's ${file} replaces teamai's benchmark workflow and takes no input tasks, so teamai benchmark run cannot give it --task. Add tasks: [string] to its inputs and pass it to teamai benchmark plan --tasks, or run without --task.`,
    },
    {
      input: 'arms', value: chosen.arms, isGiven: chosen.arms.length > 0,
      refusal: (file: string) => `The team's ${file} replaces teamai's benchmark workflow and takes no input arms, so teamai benchmark run cannot give it --arm. Add arms: [string] to its inputs and pass it to teamai benchmark plan --arms, or run without --arm.`,
    },
    {
      input: 'fail_on_regression', value: options.failOnRegression === true, isGiven: options.failOnRegression === true,
      refusal: (file: string) => `The team's ${file} replaces teamai's benchmark workflow and takes no input fail_on_regression, so teamai benchmark run cannot give it --fail-on-regression. Add fail_on_regression: boolean to its inputs and pass it to teamai benchmark report as COMPARE, or run without --fail-on-regression.`,
    },
  ];

  if (workflow.source === 'team') {
    if (workflow.definition.inputs?.suite === undefined) {
      writeEnvelope({ error: { code: 'invalid_inputs', message: `The team's ${workflow.relativePath} replaces teamai's benchmark workflow and takes no input suite, so teamai benchmark run cannot give it the suite. Add inputs: { suite: string } to it, or remove it to run teamai's default.` } }, secrets);

      return;
    }

    const refused = optionalInputs.find(({ input, isGiven }) => isGiven && workflow.definition.inputs?.[input] === undefined);

    if (refused !== undefined) {
      writeEnvelope({ error: { code: 'invalid_inputs', message: refused.refusal(workflow.relativePath) } }, secrets);

      return;
    }

    log.info(`Running the team's ${workflow.relativePath}, which replaces teamai's benchmark workflow.`);
  }

  // A team workflow without one of these inputs runs as its command does without the flag: the team's aliases, the whole suite, no comparison.
  const inputs = Object.fromEntries(optionalInputs.flatMap(({ input, value }) => (workflow.definition.inputs?.[input] === undefined ? [] : [[input, value]])));

  const { plan } = preflight.planned;

  if (plan.estimate) {
    const [counts, ...estimated] = formatEstimate(plan.estimate, { suite: plan.suite.name, arms: plan.arms.length, tasks: plan.tasks.length, repetitions: plan.repetitions });

    if (counts !== undefined) log.info(counts);

    if (estimated.length > 0) log.info(estimated.join('\n  '));
  }

  const decided = await shortcutDriver(config, options.driver);

  if (!decided) return;
  const { driver, byDefault } = decided;
  const start: StartOptions = { driver, inputs: JSON.stringify({ suite, ...inputs }), timeout: `${preflight.timeoutMs}ms` };

  if (options.sandbox) start.sandbox = true;
  const done = await startWorkflow(BENCHMARK_WORKFLOW, start, { byDefault, startsAs: 'step-command' });

  const ended = done && 'data' in done ? BenchmarkDoneSchema.safeParse(done.data.done) : undefined;

  if (!ended?.success) return;

  if (ended.data.outputs?.text !== undefined) process.stderr.write(`${ended.data.outputs.text}\n`);

  // A finally step that failed or was cancelled is listed: the report, whose results are then missing, or a gate.
  if ((ended.data.finally ?? []).length > 0) process.exitCode = 1;
}

/** `teamai benchmark try <task-file>`: whether a task's check tells its solution from no change. Needs no init and no run. */
export async function benchmarkTry(file: string): Promise<void> {
  setStderrOnly(true);
  writeEnvelope(await tryBenchmarkTask(file, { checkout: process.cwd(), signal: interruptSignal(), progress: (line) => log.info(line) }), collectEnvSecrets());
}

/** The workflow `teamai benchmark run` starts: teamai's default, or the team's file of the same name. */
const BENCHMARK_WORKFLOW = 'teamai-benchmark';
const SELF_IMPROVEMENT_WORKFLOW = 'teamai-self-improvement';

/**
 * `teamai self-improvement run <scorer>`: starts the workflow `teamai-self-improvement`, the team's or teamai's default,
 * with inputs scorer and suite, on the driver `--driver` names, else the one `workflows.driver` names, else local, as
 * `benchmark run` starts its own.
 */
export async function selfImprovementRun(scorer: string, options: { suite: string; driver?: string; tools?: string; sandbox?: boolean }): Promise<void> {
  setStderrOnly(true);
  const loaded = await readyStartConfig(SELF_IMPROVEMENT_WORKFLOW);

  if (!('config' in loaded)) {
    refuse(loaded);

    return;
  }

  const { config, secrets } = loaded;
  const workflow = await loadCachedWorkflow(config, SELF_IMPROVEMENT_WORKFLOW);

  if (!workflow) {
    const conflict = await namespaceConflictOf(config, SELF_IMPROVEMENT_WORKFLOW);
    writeEnvelope({ error: conflict === undefined ? workflowNotFound(SELF_IMPROVEMENT_WORKFLOW) : { code: 'workflow_namespace_conflict', message: conflict } }, secrets);

    return;
  }

  if (workflow.source === 'team') {
    const missing = ['scorer', 'suite'].filter((input) => workflow.definition.inputs?.[input] === undefined);

    if (missing.length > 0) {
      writeEnvelope({ error: { code: 'invalid_inputs', message: `The team's ${workflow.relativePath} replaces teamai's self-improvement workflow and takes no input ${missing.join(' or ')}, so teamai self-improvement run cannot give it the scorer and the suite. Add inputs: { scorer: string, suite: string } to it, or remove it to run teamai's default.` } }, secrets);

      return;
    }

    log.info(`Running the team's ${workflow.relativePath}, which replaces teamai's self-improvement workflow.`);
  }

  const decided = await shortcutDriver(config, options.driver);

  if (!decided) return;
  const { driver, byDefault } = decided;
  const start: StartOptions = { driver, inputs: JSON.stringify({ scorer, suite: options.suite }), tools: options.tools };

  if (options.sandbox) start.sandbox = true;
  await startWorkflow(SELF_IMPROVEMENT_WORKFLOW, start, { byDefault, startsAs: 'step-command' });
}

/**
 * The driver a command's `--driver` names, else what `workflows.driver` decides, which `byDefault` carries for the start
 * to say. Inside a command step the run is part of the step, so the step's process drives it on the local driver: any
 * other `--driver` is refused there, printed, and answered with undefined.
 */
export async function shortcutDriver(config: LocalConfig, asked: string | undefined): Promise<{ driver?: string; byDefault?: DefaultDrive } | undefined> {
  if (isCommandStep(process.env)) {
    if (asked === undefined || asked === LOCAL_DRIVER) return { driver: LOCAL_DRIVER };
    refuse({ error: { code: 'nested_workflow', message: `This command runs inside a command step of workflow attempt ${attemptMarker(process.env) ?? ''}, where its run is part of the step and the local driver drives it in the step's process, so --driver ${asked} does not apply there. Leave --driver out or pass --driver local; to start it on another driver, run it outside the step.` } });

    return undefined;
  }

  if (asked !== undefined) return { driver: asked };
  const byDefault = await driveByDefault(config);

  return { driver: byDefault.kind === 'drive' ? byDefault.driver : undefined, byDefault };
}
