/**
 * The scoring of a run's passes that the driver of the run starts: one root `teamai-score` run per settled pass of a
 * scored step this install judges, as the session-start hook starts one per finished session. A start key per pass,
 * made by an exclusive create under `<dataHome>/scores/started/<run>/`, keeps a retried settle or a second process
 * from starting a pass twice. A run that ended more than the 14 days a mark lasts ago starts nothing, so its keys go.
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import type { RunMode } from '../launch-context.js';
import type { LocalConfig } from '../types.js';
import type { JsonValue } from '@teamai/shared/json';
import { getFileMtime, listDirs, readFileSafe, writeJsonAtomic } from '../utils/fs.js';
import { withFileLock } from '../update.js';
import { isProcessAlive } from '../pid-monitor.js';
import type { ScorablePass } from '../workflow/judge-work.js';
import { startAsCli } from '../workflow/cli-start.js';
import type { WorkflowClient } from '../workflow/protocol.js';
import { stepDefinitions } from '../workflow/scope.js';
import { installOwner, readRun, RunIdSchema, type RunId } from '../workflow/store.js';
import type { DriverIdentity, RunState, WorkflowEnvelope, WorkflowFailure } from '../workflow/types.js';
import { scoresDir } from './home.js';
import type { RunSubject } from './label.js';
import { MARK_WINDOW_MS } from './marks.js';
import { RunScorers } from './run-scorers.js';
import { Subject } from './subject.js';
import { SCORE_WORKFLOW } from './judging-workflows.js';

/** What a start did: the `teamai-score` runs of the run's passes still to drive, and the passes whose start was refused. */
export interface PassStarts {
  runs: Array<{ subject: RunSubject; scorers: string[]; run: RunId }>;
  refused: Array<{ subject: string; failure: WorkflowFailure }>;
}

/** What a teamai-score run gave its pass, as one line: `pending` while the run has not ended. */
export interface ScoredLine {
  kind: 'scored' | 'pending';
  line: string;
}

const StartKeySchema = z.object({ subject: z.string(), run: RunIdSchema });

/** What a teamai-score run gave one scorer: its label, or, with `label` empty, the code of why it gave none. */
const ScoredLabelSchema = z.object({ scorer: z.string(), label: z.string(), code: z.string() });

export type ScoredLabel = z.infer<typeof ScoredLabelSchema>;

/**
 * A teamai-score run's `done` outputs as `workflows/teamai-score.yaml` declares them: the labels of each group, by its
 * `score` results, null when the group's steps failed before it labelled, and the versions its write stored, null when
 * that write did not succeed. A run that planned no group gives none; so does a group with no outputs.
 */
const ScoreRunOutputsSchema = z.object({
  labels: z.array(z.object({
    /** The group plan gave the item: its scorers joined by `,`. Read only for a group that failed; any other shape is none. */
    item: z.object({ scorers: z.string().optional() }).optional().catch(undefined),
    /** `judged`: how the group's judge ended, which an older teamai-score does not give. */
    outputs: z.object({ labels: z.array(ScoredLabelSchema).nullish(), written: z.array(z.string()).nullish(), judged: z.string().nullish().catch(undefined) }).default({}),
  })).default([]),
}).default({ labels: [] });

/** A label, or a wait for CI, of a group whose write stored nothing is neither. */
const UNWRITTEN: Pick<ScoredLabel, 'label' | 'code'> = { label: '', code: 'score_step_failed' };

/** The codes only a successful write makes true: a stored label, and a mark left waiting for CI. */
const NEEDS_WRITE = new Set(['', 'ci_pending']);

/** What teamai-score's `done` `outputs` gave each scorer, or why this teamai cannot read them. */
export type ScoredLabels = { ok: true; labels: ScoredLabel[] } | { ok: false; reason: string };

function labelsOf(outputs: Record<string, JsonValue> | undefined): ScoredLabels {
  const parsed = ScoreRunOutputsSchema.safeParse(outputs);

  if (!parsed.success) {
    const issue = parsed.error.issues[0];

    return { ok: false, reason: issue === undefined ? 'invalid' : `outputs.${issue.path.join('.')}: ${issue.message}` };
  }

  const labels: ScoredLabel[] = [];

  for (const [index, { item, outputs: group }] of parsed.data.labels.entries()) {
    if (group.labels !== null) {
      labels.push(...(group.labels ?? []).map((entry) => (NEEDS_WRITE.has(entry.code) && !group.written ? { ...entry, ...UNWRITTEN } : entry)));
      continue;
    }

    // Its steps failed before it labelled, as an evidence step that found no session does, or its judge was cancelled:
    // each scorer got no label.
    // A group that names no scorers would lose them silently, so the outputs are not ones this teamai reads.
    if (item?.scorers === undefined) return { ok: false, reason: `outputs.labels.${index}.item.scorers: a group that labelled nothing names no scorers` };
    const none = group.judged === 'cancelled' ? { label: '', code: 'cancelled' } : UNWRITTEN;
    labels.push(...item.scorers.split(',').filter((scorer) => scorer !== '').map((scorer) => ({ scorer, ...none })));
  }

  return { ok: true, labels };
}

const DoneSchema = z.object({ done: z.object({ outcome: z.string(), outputs: z.record(z.string(), z.json()).optional() }) });

function startKey(config: LocalConfig, subject: RunSubject): string {
  const hash = createHash('sha256').update(Subject.format({ kind: 'run', subject })).digest('hex').slice(0, 32);

  return path.join(scoresDir(config), 'started', subject.runId, hash);
}

/**
 * A start key that records no run: who claimed it, when this teamai wrote the claim. A key an older teamai writes is
 * empty, and is judged by its age alone.
 */
const ClaimSchema = z.object({ pid: z.number(), startedAt: z.string() });

/** How long a start key that records no run may sit before another start takes it over: one start's own window, from the exclusive create to the write that records its run. */
const CLAIM_WINDOW_MS = 15 * 60 * 1000;

/**
 * Makes the start key of the pass, with this process as its owner: a key that records no run yet says which process is
 * starting one, so a later start can tell a claim still in flight from one its process never came back from.
 */
async function claimed(file: string): Promise<boolean> {
  await fs.mkdir(path.dirname(file), { recursive: true });

  try {
    await fs.writeFile(file, JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }), { flag: 'wx' });

    return true;
  } catch (e) {
    if (e instanceof Error && 'code' in e && e.code === 'EEXIST') return false;
    throw e;
  }
}

/** The `teamai-score` run an earlier start recorded for the pass; undefined while that start has not recorded it. */
async function startedRun(file: string): Promise<RunId | undefined> {
  const text = await readFileSafe(file);

  if (!text) return undefined;

  try {
    return StartKeySchema.safeParse(JSON.parse(text)).data?.run;
  } catch {
    return undefined;
  }
}

/** Whether the start key at `file`, which records no run, is one no start will come back to. */
async function abandoned(file: string, raw: string): Promise<boolean> {
  try {
    const claim = ClaimSchema.safeParse(JSON.parse(raw));

    // A claim this teamai wrote names the process starting the pass, which `acquireLock` reads the same way: gone is gone.
    if (claim.success) return !isProcessAlive(claim.data.pid);
  } catch {
    // Not a claim: an empty key, as a start killed before it wrote anything leaves, or one an older teamai wrote.
  }

  // With no owner to ask about, only the age of the claim can say whether its start is still inside its window.
  return Date.now() - await getFileMtime(file) > CLAIM_WINDOW_MS;
}

/** Removes the start key at `file` only while it still holds `raw`, so a claim another start took meanwhile stays. */
async function removeIfUnchanged(file: string, raw: string): Promise<boolean> {
  if (await readFileSafe(file) !== raw) return false;

  try {
    await fs.rm(file, { force: true });

    return true;
  } catch {
    return false;
  }
}

/** How long a start reclaiming an abandoned key waits for another start reclaiming it: one reclaim is a read, a remove and an exclusive create. */
const RECLAIM_WAIT = { attempts: 50, delayMs: 20 } as const;

/**
 * Claims the start key of the pass, or says an earlier start holds it: the key an earlier start recorded its run in, or
 * one still in flight. A claim its process never came back from is removed and claimed again, so one start that did not
 * finish does not leave the pass unscored for the 14 days a mark lasts.
 */
async function claimStart(file: string): Promise<boolean> {
  if (await claimed(file)) return true;

  // Reclaiming reads the key, checks what it holds, removes it and claims it again. Two starts at once can both pass
  // that check and both remove the key, the second removing the claim the first just made, and both start the pass.
  // So one start reclaims at a time, as `acquireLock` serializes taking over a stale lock.
  const reclaim = await withFileLock(`${file}.reclaim.lock`, RECLAIM_WAIT, async () => {
    if (await claimed(file)) return true;

    const raw = await readFileSafe(file);

    // The key went between the failed claim and this read: claim it now, as one that recorded no run is no start's.
    if (raw === null) return await claimed(file);

    // A start recorded its run here, or is still inside the window that records it: either way this pass is not this call's.
    if (await startedRun(file) !== undefined || !await abandoned(file, raw)) return false;

    return await removeIfUnchanged(file, raw) && await claimed(file);
  });

  // Another reclaimer kept the lock past the wait: it either claimed the pass or left the key to a later drain.
  return reclaim.held && reclaim.value;
}

/**
 * The passes of `run` the scoring module starts: those its step does not leave to the workflow's own steps, with a
 * scorer the run's team pin holds. Why none starts when that pin cannot be read here.
 */
async function startable(config: LocalConfig, run: RunState): Promise<{ ok: true; passes: ScorablePass[] } | { ok: false; reason: string }> {
  const definitionOf = stepDefinitions(run);
  const scored = await RunScorers.scoredPasses(config, run, (await installOwner(config)).id);

  return scored.ok ? { ok: true, passes: scored.passes.filter(({ subject }) => definitionOf(subject.step)?.scorers?.start !== 'workflow') } : scored;
}

/** Whether `run` ended and last changed longer ago than a mark lasts, so none of its passes is scored again. */
function isPastScoring(run: RunState, now: number): boolean {
  return run.status !== 'running' && Date.parse(run.updatedAt) + MARK_WINDOW_MS <= now;
}

/** Removes the start keys of each run that is gone or past scoring; a run's keys untouched for 14 days are the only ones read. */
async function prune(config: LocalConfig, now: number): Promise<void> {
  const dir = path.join(scoresDir(config), 'started');

  for (const name of await listDirs(dir)) {
    const runId = RunIdSchema.safeParse(name);
    const keys = path.join(dir, name);

    if (!runId.success || await getFileMtime(keys) + MARK_WINDOW_MS > now) continue;
    const run = await readRun(config, runId.data);

    if (run === 'missing' || (run !== 'corrupt' && isPastScoring(run, now))) await fs.rm(keys, { recursive: true, force: true });
  }
}

async function isRunning(config: LocalConfig, runId: RunId): Promise<boolean> {
  const run = await readRun(config, runId);

  return run !== 'missing' && run !== 'corrupt' && run.status === 'running';
}

export const PassScoring = {
  labelsOf,

  /**
   * Starts a root `teamai-score` run, as the CLI's own start with no agent evidence, for each settled scored pass of
   * `runId` that no call started yet, recorded for the scored run's driver and from its checkout, so that driver drives
   * it as its own, its commands in the same checkout. Answers
   * those runs and the ones an earlier call started that have not ended, which the caller drives. Removes the start keys
   * of every run that is gone or ended more than 14 days ago first.
   */
  async start(config: LocalConfig, runId: string, { client, mode }: { client: Pick<WorkflowClient, 'start'>; mode: RunMode }): Promise<PassStarts> {
    const now = Date.now();
    await prune(config, now);
    const run = await readRun(config, runId);
    const starts: PassStarts = { runs: [], refused: [] };

    if (run === 'missing' || run === 'corrupt' || isPastScoring(run, now)) return starts;
    const driver: DriverIdentity | undefined = run.driver;

    const passes = await startable(config, run);

    if (!passes.ok) {
      starts.refused.push({ subject: `run ${run.id}`, failure: { code: 'scorer_not_found', message: passes.reason } });

      return starts;
    }

    for (const { subject, scorers } of passes.passes) {
      const file = startKey(config, subject);
      const text = Subject.format({ kind: 'run', subject });

      if (!await claimStart(file)) {
        const earlier = await startedRun(file);

        if (earlier && await isRunning(config, earlier)) starts.runs.push({ subject, scorers, run: earlier });
        continue;
      }

      const inputs = { subject: text, scorers: [], label: '', batch: false, demand: 'auto' };
      let answer: WorkflowEnvelope;

      try {
        answer = await startAsCli(client, SCORE_WORKFLOW, { inputs, mode, driver, ...(run.checkout !== undefined && { checkout: run.checkout }) });
      } catch (e) {
        // A start that throws leaves the pass to a later drain, as one that is refused does: this module documents that
        // a start never fails the report that settled the pass, and the key it claimed goes, so that drain starts the
        // pass instead of finding a claim no start came back to.
        await fs.rm(file, { force: true });
        starts.refused.push({ subject: text, failure: { code: 'start_failed', message: e instanceof Error ? e.message : String(e) } });
        continue;
      }

      const started = 'data' in answer ? RunIdSchema.safeParse(answer.data.run) : undefined;

      if (started?.success) {
        await writeJsonAtomic(file, { subject: text, run: started.data });
        starts.runs.push({ subject, scorers, run: started.data });
        continue;
      }

      await fs.rm(file, { force: true });
      starts.refused.push({ subject: text, failure: 'error' in answer ? answer.error : { code: 'run_unreadable', message: 'The new teamai-score run id was missing' } });
    }

    return starts;
  },

  /** Whether the scoring module started the scoring of `subject`. */
  async started(config: LocalConfig, subject: RunSubject): Promise<boolean> {
    return (await readFileSafe(startKey(config, subject))) !== null;
  },

  /** The line that says what teamai-score run `run` gave `subject`: each scorer's label or code, or why the run has not ended. */
  said(subject: string, run: RunId, envelope: WorkflowEnvelope): ScoredLine {
    if ('error' in envelope) return { kind: 'pending', line: `${subject} is not labelled yet (${envelope.error.code}): ${envelope.error.message}` };
    const done = DoneSchema.safeParse(envelope.data);

    if (!done.success) return { kind: 'pending', line: `${subject} is not labelled: teamai-score run ${run} answered no done this teamai can read. Update teamai.` };

    if (done.data.done.outcome !== 'succeeded') return { kind: 'pending', line: `${subject} is not labelled: teamai-score run ${run} ended ${done.data.done.outcome}.` };
    const read = labelsOf(done.data.done.outputs);

    if (!read.ok) return { kind: 'pending', line: `${subject} is not labelled: teamai-score run ${run} answered outputs this teamai cannot read (${read.reason}). Update teamai.` };
    const entries = read.labels;
    const given = entries.length === 0 ? 'no scorer sampled it' : entries.map(({ scorer, label, code }) => `${scorer} ${label || code}`).join(', ');

    return { kind: 'scored', line: `${subject}: ${given} (teamai-score run ${run}).` };
  },
};
