import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { sameHarness } from '../agent-observation.js';
import { agreedRunMode } from '../launch-context.js';
import { AgentSession, type AgentSessionRef } from '../session-flow/agent-session.js';
import { judgedTranscript } from '../session-flow/session-work.js';
import { knownSecrets } from '../env-resolution.js';
import type { LocalConfig } from '../types.js';
import { readFileIfExists } from '../utils/fs.js';
import { log } from '@teamai/shared/log';
import { redact } from '@teamai/shared/redact';
import { copyRegularTree, readRegularFile } from '@teamai/shared/regular-file';
import { scoresDir } from './home.js';
import {
  fencedEvidence, isEvidenceReady, rubricPrompt, subjectEvidenceDirOf, writeEvidence, SESSION_MAX_CHARS, SUBAGENT_MAX_CHARS, type EvidenceGap, type Rubrics,
} from './evidence.js';
import type { RunSubject, ScoreLabel } from './label.js';
import { firstSettled, isUnder, passRange, passesWithin, runPasses, type RunPass } from '../workflow/loop.js';
import { attemptSessionStore } from '../workflow/runtimes/attempt.js';
import { stepDefinitions } from '../workflow/scope.js';
import { agentPassOf, type StepPass } from '../workflow/step-state.js';
import type { RunState } from '../workflow/types.js';
import { branchName, cloneBranchOf } from '../workflow/workspace.js';
import { gitAnswer, git as gitAt, saidYes, stepCheckout, UNTRUSTED_CONFIG } from '../workflow/worktree.js';

const exec = promisify(execFile);

type Range = { branch: string; from: string; to: string; source: 'changes' | 'read' | 'copy' };

function ranIn(run: RunState, pass: StepPass): string | undefined {
  const branch = pass.changes?.branch ?? pass.read?.branch;
  const owner = branch === undefined ? undefined : run.copies?.[branch]?.owner;

  return branch !== undefined && owner?.kind === 'local' ? stepCheckout(owner.workspace, branch) : run.checkout;
}

/** `settling` is the subject's own pass as a report about to settle it holds it, before the run does. */
export function evidencePlan(run: RunState, subject: RunSubject, settling?: RunPass) {
  const definitionOf = stepDefinitions(run);
  const all = runPasses(run, agentPassOf);
  const own = settling ?? all.findLast((pass) => pass.step === subject.step && pass.pass === subject.pass);
  const workflow = definitionOf(subject.step)?.workflow !== undefined;
  const gaps: EvidenceGap[] = [];
  const under = isUnder(subject.step);

  if (workflow && (run.archive ?? []).some((pass) => under(pass.step) && !pass.within)) gaps.push('children_unattributed');

  const passes = workflow
    ? passesWithin(run, all, subject.step, subject.pass).filter((pass) => definitionOf(pass.step)?.workflow === undefined)
    : own ? [own] : [];

  let diff: Range | undefined = own && passRange(own);

  if (workflow) {
    const branch = branchName(run.id, subject.step, subject.pass);
    const copy = run.copies?.[branch];
    const settled = firstSettled(passes.filter((pass) => passRange(pass) !== undefined));
    const first = settled && passRange(settled);

    if (copy?.commit && first) diff = { branch, from: first.from, to: copy.commit, source: 'copy' };
  }

  const ranges = passes.flatMap((pass): Array<Range & { step: string; pass: number }> => {
    const range = passRange(pass);

    return range ? [{ step: pass.step, pass: pass.pass, ...range }] : [];
  });

  if (diff?.source === 'copy') ranges.unshift({ step: subject.step, pass: subject.pass, ...diff });

  if (!diff && ranges.length === 0) gaps.push('no_recorded_range');

  // What a run delivered is judged against what the run was asked (#1247): its inputs and every step's outputs, as the
  // run stored them when each step reported, so a later edit to an issue a step read changes neither.
  const delivers = isDelivered(run, subject);
  const isOwn = (pass: RunPass) => pass.step === subject.step && pass.pass === subject.pass;
  const reported = !delivers ? passes : own && !all.some(isOwn) ? [...all, own] : all.map((pass) => (own && isOwn(pass) ? own : pass));

  return {
    subject, kind: workflow ? 'workflow' : 'prompt', checkout: run.checkout, diff, repoAt: diff?.to ?? ranges.at(-1)?.to, passes, ranges, gaps,
    reported, inputs: delivers ? run.inputs : undefined,
  };
}

/** Whether `subject` is a pass of a `deliver: pr` step: what its judge reads, and what decides it first (#1247). */
export function isDelivered(run: RunState, subject: RunSubject): boolean {
  return stepDefinitions(run)(subject.step)?.deliver === 'pr';
}

export type JudgedFacts = Pick<Extract<ScoreLabel, { source: 'workflow' }>, 'used' | 'runMode' | 'agent'>;

/**
 * What a label of `subject` records of the work: the team skills its passes used, the run mode they agree on, never the
 * judge's, and the agent its prompt passes ran as when they agree on one.
 */
export function judgedFacts(run: RunState, subject: RunSubject): JudgedFacts {
  const judged = evidencePlan(run, subject).passes;
  const reported = judged.flatMap((pass) => pass.used ?? []);
  const runMode = agreedRunMode(judged.map((pass) => pass.runMode));
  const definitionOf = stepDefinitions(run);
  const [first, ...rest] = judged.flatMap((pass) => (definitionOf(pass.step)?.prompt === undefined ? [] : [pass.agent]));
  const facts: JudgedFacts = {};

  if (reported.length > 0) facts.used = { skills: [...new Set(reported.flatMap((each) => each.skills))].sort() };

  if (runMode) facts.runMode = runMode;

  if (first && rest.every((agent) => agent !== undefined && sameHarness(agent, first))) facts.agent = first;

  return facts;
}

/**
 * What `subject`'s evidence needs that is no longer on this machine, each as a person restores it: a commit its diff
 * spans, or a session one of its passes recorded. Empty when everything is there, or when the step ran in a clone, whose
 * evidence was copied when it settled.
 */
export async function missingEvidence(config: LocalConfig, run: RunState, subject: RunSubject): Promise<string[]> {
  if (cloneBranchOf(run, subject.step) !== undefined) return [];
  const plan = evidencePlan(run, subject);
  const ranges = plan.diff ? [plan.diff] : plan.ranges;
  const commits = [...new Set(ranges.flatMap((range) => [range.from, range.to]))];
  const has = async (commit: string) => plan.checkout !== undefined && saidYes(gitAnswer(await gitAt(plan.checkout, ['cat-file', '-e', `${commit}^{commit}`])), `whether ${plan.checkout} has commit ${commit}`);
  const missing: string[] = [];

  for (const commit of commits) if (!await has(commit)) missing.push(`commit ${commit} of branch ${ranges.find((range) => range.from === commit || range.to === commit)?.branch ?? 'unknown'}`);

  for (const pass of plan.passes) {
    const platform = pass.tool && AgentSession.platformForTool(pass.tool);

    if (!pass.session || !platform) continue;
    const found = await AgentSession.find(await passSession(config, run, pass, { platform, sessionId: pass.session, cwd: ranIn(run, pass) }));

    if (found.status !== 'done') missing.push(`${platform} session ${pass.session} of ${pass.step}#${pass.pass}`);
  }

  return missing;
}

/** `ref` to the session of `pass`, in the tool home of its attempt when the attempt ran on a step runtime. */
async function passSession(config: LocalConfig, run: RunState, pass: RunPass, ref: AgentSessionRef): Promise<AgentSessionRef> {
  const storeDir = await attemptSessionStore(config, run.id, pass.attempt);

  return storeDir === undefined ? ref : { ...ref, storeDir };
}

/**
 * The environment git gets in the checkout evidence is read from, the settings it starts with there, and when it must
 * stop: past `expiresAt`, each git is stopped and no more starts.
 */
interface GitIn { env: NodeJS.ProcessEnv; config: readonly string[]; expiresAt?: string | undefined }

/** The time git has left before `expiresAt`, at least 1 ms: a timeout of 0 never stops it. Throws once it passed. */
function timeLeft({ expiresAt }: GitIn) {
  if (expiresAt === undefined) return {};
  const left = Date.parse(expiresAt) - Date.now();

  if (left <= 0) throw new Error('The run deadline passed before the evidence was collected.');

  return { timeout: Math.max(1, left) };
}

async function git(checkout: string, args: string[], gitIn: GitIn): Promise<string> {
  return (await exec('git', [...gitIn.config, ...args], { cwd: checkout, env: gitIn.env, encoding: 'utf8', maxBuffer: 100 * 1024 * 1024, ...timeLeft(gitIn), windowsHide: true })).stdout;
}

const utf8 = new TextDecoder('utf-8', { fatal: true });

/** `blob` as text, or undefined when it is not UTF-8 text, so it cannot be redacted. */
function textOf(blob: Buffer): string | undefined {
  if (blob.includes(0)) return undefined;

  try {
    return utf8.decode(blob);
  } catch {
    return undefined;
  }
}

/** Writes the tracked files at `commit` into `dir`, redacted; a file that is not text is left out and named in `omitted`. */
async function exportRepo(checkout: string, gitIn: GitIn, commit: string, dir: string, omitted: string[], mask: (text: string) => string): Promise<Array<{ title: string; body: string }>> {
  const files = (await git(checkout, ['ls-tree', '-rz', '--full-tree', commit], gitIn)).split('\0');
  const sections: Array<{ title: string; body: string }> = [];

  for (const file of files) {
    if (!file) continue;
    const match = /^(\d+) (\w+) ([0-9a-f]+)\t([\s\S]+)$/.exec(file);

    if (!match) continue;
    const [, , type, oid, name] = match;

    if (type !== 'blob' || !oid || !name) continue;
    const target = path.resolve(dir, name);

    if (!target.startsWith(`${dir}${path.sep}`)) throw new Error(`Unsafe tracked path: ${name}`);
    const blob = await exec('git', [...gitIn.config, 'cat-file', 'blob', oid], { cwd: checkout, env: gitIn.env, encoding: 'buffer', maxBuffer: 100 * 1024 * 1024, ...timeLeft(gitIn), windowsHide: true });
    const text = textOf(blob.stdout);

    if (text === undefined) {
      omitted.push(`repo/${name}`);
      continue;
    }

    const body = mask(text);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, body);
    sections.push({ title: `repo/${name}`, body });
  }

  return sections;
}

/** `evidence.json`: what the judge's evidence covers, the commit its repo files are from, and what it could not include. */
interface EvidenceManifest {
  subject: RunSubject;
  kind: ReturnType<typeof evidencePlan>['kind'];
  ranges: ReturnType<typeof evidencePlan>['ranges'];
  repoAt?: string;
  gaps: EvidenceGap[];
  omitted?: string[];
}

/** The fenced block a judge prompt quotes the evidence in, kept beside the files so a prompt can be assembled for any rubrics. */
const FENCED = '.fenced.md';

/** Redacts secret shapes, secret-named env values, and the values of the secrets the team declares. */
async function secretMask(config: LocalConfig): Promise<(text: string) => string> {
  const envSecrets = await knownSecrets(config);

  return (text) => redact(text, { envSecrets });
}

/**
 * Writes a subject's evidence into `dir` without any rubric: diff.patch, repo/, transcripts/, outputs.json and
 * evidence.json, with inputs.json for a step that delivers, and the fenced block a prompt quotes them in, all at once through writeEvidence. `source` names the
 * checkout and the session cwd to read; without it, the run's own are read. A checkout another process controls comes
 * with `untrustedEnv`, the whole environment git gets there, and git starts with UNTRUSTED_CONFIG. A report that
 * collects the evidence before the engine settles its pass gives that pass as `settling`, and its run's deadline as
 * `expiresAt`, past which the checkout is no longer read. A directory already filled is kept.
 */
export async function collectEvidence(
  config: LocalConfig,
  run: RunState,
  subject: RunSubject,
  dir: string,
  source?: { checkout: string; sessionCwd: string; untrustedEnv?: NodeJS.ProcessEnv; settling?: RunPass; expiresAt?: string | undefined },
): Promise<{ ok: true } | { ok: false; code: 'evidence_empty' }> {
  // A directory an older teamai filled has no fenced block, so it is collected again.
  if (await isEvidenceReady(dir) && await fs.access(path.join(dir, FENCED)).then(() => true, () => false)) return { ok: true };
  const mask = await secretMask(config);
  const plan = evidencePlan(run, subject, source?.settling);
  const checkout = source?.checkout ?? plan.checkout;
  const gitIn: GitIn = { ...(source?.untrustedEnv ? { env: source.untrustedEnv, config: UNTRUSTED_CONFIG } : { env: process.env, config: [] }), expiresAt: source?.expiresAt };
  const gaps = new Set(plan.gaps);
  const sections: Array<{ title: string; body: string }> = [];
  const omitted: string[] = [];
  let content = false;
  await writeEvidence(dir, async (tmp) => {
    const repo = path.join(tmp, 'repo');
    await fs.mkdir(repo);

    if (checkout) {
      try {
        const ranges = plan.diff ? [plan.diff] : plan.ranges;
        const patch = (await Promise.all(ranges.map((range) => git(checkout, ['diff', '--no-ext-diff', '--no-textconv', range.from, range.to, '--'], gitIn)))).join('\n');

        if (ranges.length > 0) {
          const body = mask(patch);
          await fs.writeFile(path.join(tmp, 'diff.patch'), body);
          sections.push({ title: 'diff.patch (may include merged dependencies)', body });
          content = true;
        }

        if (plan.repoAt) sections.push(...await exportRepo(checkout, gitIn, plan.repoAt, repo, omitted, mask));
      } catch {
        gaps.add('commit_missing');
      }
    } else if (plan.repoAt) gaps.add('no_checkout');
    const outputs = new Map<string, unknown>();

    for (const pass of plan.reported) {
      if (pass.outputs !== undefined) { outputs.set(`${pass.step}#${pass.pass}`, pass.outputs); content = true; }
    }

    if (plan.inputs !== undefined) {
      const body = mask(JSON.stringify(plan.inputs, null, 2));
      await fs.writeFile(path.join(tmp, 'inputs.json'), body);
      sections.push({ title: 'inputs.json', body });
    }

    for (const pass of plan.passes) {
      const name = `${pass.step}#${pass.pass}`;
      const platform = pass.tool && AgentSession.platformForTool(pass.tool);

      if (!pass.session || !platform) { gaps.add('transcript_not_found'); continue; }

      const found = await AgentSession.find(await passSession(config, run, pass, { platform, sessionId: pass.session, cwd: source?.sessionCwd ?? ranIn(run, pass) }), { subagents: true });

      if (found.status !== 'done') { gaps.add('transcript_not_found'); continue; }

      content = true;
      const judged = judgedTranscript(found, { session: SESSION_MAX_CHARS, subagent: SUBAGENT_MAX_CHARS }, mask);

      for (const gap of judged.gaps) gaps.add(gap);
      await fs.mkdir(path.join(tmp, 'transcripts'), { recursive: true });
      const body = mask(judged.body);
      await fs.writeFile(path.join(tmp, 'transcripts', `${name}.md`), body);
      sections.push({ title: `transcripts/${name}.md`, body });
    }

    const outputText = mask(JSON.stringify(Object.fromEntries(outputs), null, 2));
    await fs.writeFile(path.join(tmp, 'outputs.json'), outputText);

    if (omitted.length > 0) gaps.add('files_omitted');

    const pinned: Pick<EvidenceManifest, 'repoAt'> = {};

    if (plan.repoAt) pinned.repoAt = plan.repoAt;
    const manifest: EvidenceManifest = { subject, kind: plan.kind, ranges: plan.ranges, ...pinned, gaps: [...gaps] };

    if (omitted.length > 0) manifest.omitted = omitted;

    await fs.writeFile(path.join(tmp, 'evidence.json'), JSON.stringify(manifest, null, 2));
    sections.unshift({ title: 'evidence.json', body: JSON.stringify(manifest) });
    sections.push({ title: 'outputs.json', body: outputText });
    await fs.writeFile(path.join(tmp, FENCED), fencedEvidence(sections, `diff.patch, repo/, transcripts/, ${plan.inputs !== undefined ? 'inputs.json, ' : ''}outputs.json and evidence.json`));
  });

  return content ? { ok: true } : { ok: false, code: 'evidence_empty' };
}

/**
 * Stages the evidence the judges of `subject` read, collected from `source.checkout`, a clone that is gone once the step
 * settles, with git getting only `source.untrustedEnv` there. A judge never reads the clone itself. A report about to
 * settle the subject gives its pass as `settling`, and evidence of that pass an earlier report filled, maybe from
 * another commit, is collected again. Answers the directory, or undefined when the subject's step lists no scorer. A
 * clone that gave no evidence leaves the directory empty, so its entries close `evidence_empty`.
 */
export async function stageEvidence(config: LocalConfig, run: RunState, subject: RunSubject, source: {
  checkout: string; untrustedEnv: NodeJS.ProcessEnv; settling?: RunPass; expiresAt?: string | undefined;
}): Promise<string | undefined> {
  if ((stepDefinitions(run)(subject.step)?.scorers?.names ?? []).length === 0) return undefined;
  const dir = subjectEvidenceDirOf(scoresDir(config), subject);

  if (source.settling) await fs.rm(dir, { recursive: true, force: true, maxRetries: 3 });

  const collected = await collectEvidence(config, run, subject, dir, { ...source, sessionCwd: source.checkout })
    .catch((e) => {
      log.warn(`The judge evidence of step "${subject.step}" could not be collected, so its judges find none: ${e instanceof Error ? e.message : String(e)}`);

      return { ok: false } as const;
    });

  if (!collected.ok) await fs.rm(dir, { recursive: true, force: true, maxRetries: 3 });

  return dir;
}

/**
 * `sha256:<hex>` of the evidence collectEvidence wrote in `dir`, as the judge reads it quoted, without any rubric; undefined
 * when `dir` holds none.
 */
export async function evidenceHash(dir: string): Promise<string | undefined> {
  const fenced = await readFileIfExists(path.join(dir, FENCED));

  return fenced === null ? undefined : `sha256:${createHash('sha256').update(fenced).digest('hex')}`;
}

/** Writes prompt.md in `dir`, which collectEvidence filled: what `rubrics` ask, then the fenced evidence. */
async function assembleJudgePrompt(config: LocalConfig, dir: string, rubrics: Rubrics): Promise<void> {
  const mask = await secretMask(config);
  const fenced = await readRegularFile(path.join(dir, FENCED), 'utf8');
  await fs.writeFile(path.join(dir, 'prompt.md'), mask(rubricPrompt(rubrics)) + fenced);
}

/**
 * The evidence of `subject` in `dir`, and the prompt that judges it with `rubrics`. A step in a clone, as a benchmark
 * trial's is, has the copy of what was staged from the clone when it settled, and none was is `evidence_empty`: the
 * run's checkout never held its work.
 */
export async function buildEvidence(config: LocalConfig, run: RunState, subject: RunSubject, rubrics: Rubrics, dir: string): Promise<{ ok: true } | { ok: false; code: 'evidence_empty' }> {
  if (cloneBranchOf(run, subject.step) !== undefined) {
    const collected = subjectEvidenceDirOf(scoresDir(config), subject);

    if (!await isEvidenceReady(collected)) return { ok: false, code: 'evidence_empty' };

    if (!await isEvidenceReady(dir)) await writeEvidence(dir, (tmp) => copyRegularTree(collected, tmp));
    await assembleJudgePrompt(config, dir, rubrics);

    return { ok: true };
  }

  const collected = await collectEvidence(config, run, subject, dir);
  await assembleJudgePrompt(config, dir, rubrics);

  return collected;
}
