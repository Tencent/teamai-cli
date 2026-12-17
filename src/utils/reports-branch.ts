/**
 * The `teamai-reports` orphan branch, plus the disposable worktree that stages
 * knowledge pull requests off the user's active tree.
 *
 * The branch machinery itself lives in `branch-worktree.ts`; reports are one
 * instance of it and learnings are the other. What stays here is the reports
 * spec, the names its callers already import, and the knowledge worktree, which
 * is not a side branch at all: it is a throwaway checkout of the default branch,
 * while a dry-run checkout models the contents after a real refresh.
 */
import os from 'node:os';
import path from 'node:path';
import fse from 'fs-extra';
import { assertAttachedTeamRepo, createGit, createGitWithBlockTimeout, getDefaultBranch, getHeadCommit, hasCommits, readBlobs } from './git.js';
import { pathExists, refusedWrite, refusedWriteAdvice, RefusedWriteError } from './fs.js';
import { log } from '@teamai/shared/log';
import {
  CheckoutRefusedError,
  ForeignCheckoutError,
  createBranchWorktree,
  failureReason,
  fetchTrackingRef,
  refusedFetch,
  isPublished,
  type BranchPushOptions,
  type BranchWrite,
  type BranchWriteContext,
  type EnsureWorktreeOptions,
  type PublishResult,
  type RefreshResult,
} from './branch-worktree.js';
import { acquireLock, releaseLock } from '../update.js';
import {
  REPORTS_BRANCH,
  REPORTS_WORKTREE_DIRNAME,
  REPORTS_LOCK_FILENAME,
  KNOWLEDGE_WORKTREE_DIRNAME,
  KNOWLEDGE_LOCK_FILENAME,
  getBusinessRoot,
  getDataHome,
  type LocalConfig,
} from '../types.js';

export const reportsBranch = createBranchWorktree({
  branch: REPORTS_BRANCH,
  worktreeDirname: REPORTS_WORKTREE_DIRNAME,
  lockFilename: REPORTS_LOCK_FILENAME,
  logTag: 'reports',
  initCommitMessage: '[teamai] Initialize reports branch',
});

export type EnsureReportsWorktreeOptions = EnsureWorktreeOptions;

export type ReportsWrite = BranchWrite;

export type ReportsWriteContext = BranchWriteContext;

export type ReportsPublishResult = PublishResult;

/** Materialize the reports worktree. See the branch-worktree module. */
export function ensureReportsWorktree(
  localConfig: LocalConfig,
  options: EnsureReportsWorktreeOptions = {},
): Promise<string> {
  return reportsBranch.ensure(localConfig, options);
}

/**
 * The team's votes dir on the reports checkout, or undefined when the checkout
 * there belongs to another repository (a git/self mode switch, #808): its votes
 * are that team's, so nothing may rank or downvote from them. No checkout yet
 * is fine (a caller finds no file). Probes the checkout, like
 * indexableLearningsRoots, so only for index builds and explicit commands.
 */
export async function indexableVotesDir(localConfig: LocalConfig): Promise<string | undefined> {
  try {
    await reportsBranch.checkOwner(localConfig);
  } catch (e) {
    if (e instanceof ForeignCheckoutError) return undefined;
    throw e;
  }

  return path.join(reportsBranch.dir(localConfig), 'votes');
}

/**
 * Best-effort refresh of the reports worktree from origin; busy when the lock
 * cannot be taken, and then nothing is checked; failed when the checkout could
 * not be set up. Throws only CheckoutRefusedError (#808).
 */
export function refreshReportsWorktree(
  localConfig: LocalConfig,
  options: EnsureReportsWorktreeOptions = {},
): Promise<RefreshResult> {
  return reportsBranch.refresh(localConfig, options);
}

/**
 * The reports checkout a reader lists from: refreshed and, if missing,
 * created, without publishing a missing branch. While a write holds the lock,
 * the local copy as it is: that write may be creating the checkout, so a
 * reader must not add or remove it (#808). Throws ForeignCheckoutError when
 * that copy is another repository's.
 */
export async function readableReportsWorktree(
  localConfig: LocalConfig,
  options: { dryRun?: boolean } = {},
): Promise<string> {
  // A dry run reads the local copy as it is: neither refreshed nor created.
  if (options.dryRun) {
    await reportsBranch.checkOwner(localConfig);

    return reportsBranch.dir(localConfig);
  }

  let refreshed = await reportsBranch.refresh(localConfig, { pushIfCreated: false });

  // Failed: try once more, under the lock like every creation, and throw the
  // cause if it fails again. An `ensure` here would create the checkout without
  // the lock, while a writer that took it meanwhile creates it too (#823 item 15).
  // A refused write fails again on every retry.
  if (refreshed.status === 'failed' && !(refreshed.cause instanceof RefusedWriteError)) refreshed = await reportsBranch.refresh(localConfig, { pushIfCreated: false });

  switch (refreshed.status) {
    case 'done':
    case 'unfetched':
      return reportsBranch.dir(localConfig);
    case 'busy':
      await reportsBranch.checkOwner(localConfig);

      return reportsBranch.dir(localConfig);
    case 'failed':
      throw new Error(refreshed.reason, { cause: refreshed.cause });
    default: {
      const unhandled: never = refreshed;
      throw new Error(`Unhandled refresh result: ${JSON.stringify(unhandled)}`);
    }
  }
}

/**
 * Commit files already written into the reports worktree and push them.
 *
 * Reports are regenerated on the next session, so callers only need to know
 * whether the write landed: anything else (a busy lock, an unchanged tree, a
 * rejected push) is a false they retry by simply reporting again later.
 */
export async function commitAndPushReports(
  localConfig: LocalConfig,
  message: string,
  files: string[],
  options: BranchPushOptions = {},
): Promise<boolean> {
  return isPublished(await reportsBranch.commitAndPush(localConfig, message, files, options));
}

/**
 * A file's content at the reports branch's remote-tracking ref, or null when
 * the branch (or that file) is not on origin yet.
 *
 * A writer calls this inside its `updateReports` write callback: `syncWorktree`
 * has just fetched the ref by then, so the content is the last state origin
 * confirmed — the correct merge base for a retry-safe write (#1027), unlike
 * the worktree copy, which may already hold this machine's own
 * merged-but-unpushed result.
 */
export async function readReportsOriginFile(
  worktree: string,
  relPath: string,
): Promise<string | null> {
  try {
    const git = createGit(worktree);

    return await git.raw(['show', `origin/${REPORTS_BRANCH}:${relPath}`]);
  } catch {
    return null;
  }
}

/** {@link readReportsOriginFile} for each of `relPaths`, read by one git process: a writer that merges many files. */
export async function readReportsOriginFiles(worktree: string, relPaths: readonly string[]): Promise<Map<string, string | null>> {
  const objects = await readBlobs(worktree, relPaths.map((relPath) => `origin/${REPORTS_BRANCH}:${relPath}`));

  return new Map(relPaths.map((relPath, index) => [relPath, objects[index]?.toString('utf8') ?? null]));
}

/** A reports file as origin holds it now. `refused`: the filesystem refused a write the read needs, as `message` says. */
export type ReportsOriginRead =
  | { status: 'found'; text: string }
  | { status: 'absent' }
  | { status: 'unreachable'; reason: string }
  | { status: 'refused'; message: string };

/**
 * Why teamai-reports could not be read, when the filesystem refused a write the read needs, such as its lock, the
 * checkout or the team clone's refs: where, and what to do. Not the connection, which retrying does not mend.
 */
export function reportsRefusedMessage(cause: unknown, { gitCwd }: { gitCwd?: string } = {}): string | undefined {
  const refused = refusedWrite(cause, { gitCwd });

  return refused && `teamai-reports could not be read on this machine: ${refusedWriteAdvice(refused)}`;
}

/**
 * A file on origin's reports branch, fetched first so a failed fetch reads as `unreachable`, never as a missing file the
 * way {@link readReportsOriginFile} would. `dir` is a checkout of the repository the branch lives in.
 *
 * Inside an {@link updateReports} write, pass its context: once that update reached origin, the file is read from the
 * ref it fetched, without asking origin again.
 */
export async function fetchReportsOriginFile(dir: string, relPath: string, update?: ReportsWriteContext): Promise<ReportsOriginRead> {
  if (update?.isOriginFresh !== true) {
    const git = createGitWithBlockTimeout(dir);

    try {
      const heads = await git.listRemote(['--heads', 'origin', REPORTS_BRANCH]);

      if (heads.trim() === '') return { status: 'absent' };
      await fetchTrackingRef(git, REPORTS_BRANCH);
    } catch (e) {
      const refused = await refusedFetch(git, e, dir);
      const message = refused && reportsRefusedMessage(new RefusedWriteError(refused, { cause: e }));

      return message === undefined ? { status: 'unreachable', reason: failureReason(e) } : { status: 'refused', message };
    }
  }

  const text = await readReportsOriginFile(dir, relPath);

  return text === null ? { status: 'absent' } : { status: 'found', text };
}

/** What an `updateReports` write decided: a value for its caller, and the files to commit, or null for none. */
export interface ReportsChange<T> {
  value: T;
  write: ReportsWrite | null;
}

/** The value a `write` handed back, kept until the publish outcome is known. */
interface HeldChange<T> {
  change?: { value: T };
}

/**
 * Under the reports lock: sync with origin, run `write`, commit, push.
 *
 * Returns the full publish outcome, so a caller that holds the only durable
 * copy of what it wrote can drop it exactly on delivery (`isDelivered`) and
 * keep it on `busy`/`failed` (#1027); callers that only need "did the write
 * land" wrap with `isPublished`, as before. A `write` that returns a
 * {@link ReportsChange} gets its `value` back on the outcome; the outcome has
 * no value when `write` did not run.
 */
export async function updateReports<T = never>(
  localConfig: LocalConfig,
  write: (worktree: string, ctx: ReportsWriteContext) => Promise<ReportsWrite | ReportsChange<T> | null>,
  options: BranchPushOptions & EnsureReportsWorktreeOptions = {},
): Promise<PublishResult & { value?: T }> {
  const held: HeldChange<T> = {};

  const result = await reportsBranch.update(localConfig, async (worktree, ctx) => {
    const change = await write(worktree, ctx);

    if (change === null || !('value' in change)) return change;
    held.change = { value: change.value };

    return change.write;
  }, options);

  return held.change ? { ...result, value: held.change.value } : result;
}

/**
 * Thrown when a knowledge worktree is requested but the business repo has no
 * commits yet (unborn HEAD). Callers catch this to print an actionable hint
 * instead of crashing on a raw GitError.
 */
export class EmptyRepoError extends Error {
  constructor(public readonly repoRoot: string) {
    super(
      `The repository at ${repoRoot} has no commits yet, so teamai cannot open a knowledge PR. ` +
      `Make an initial commit and push it first (e.g. \`git add -A && git commit -m "init" && git push -u origin HEAD\`), then retry.`,
    );
    this.name = 'EmptyRepoError';
  }
}

/** The member's own branches and their upstream tracking, as a knowledge run found them. */
interface MemberBranches {
  tips: Map<string, string>;
  tracking: Map<string, string>;
}

interface MemberBranchChanges {
  tips: Map<string, { before: string | null; written: string | null }>;
  tracking: Map<string, { before: string | null; written: string | null }>;
}

/**
 * The member's local branches and the `branch.<name>.remote`/`.merge` config, or null when they cannot be read: a
 * knowledge run then leaves them alone rather than guess.
 */
async function readMemberBranches(git: ReturnType<typeof createGit>): Promise<MemberBranches | null> {
  try {
    const tips = new Map<string, string>();
    const listed = (await git.raw(['for-each-ref', '--format=%(refname:short) %(objectname)', 'refs/heads'])).trim();

    for (const line of listed === '' ? [] : listed.split('\n')) {
      const [name, tip] = line.split(' ');

      if (name !== undefined && tip !== undefined) tips.set(name, tip);
    }

    const tracking = new Map<string, string>();
    const config = (await git.raw(['config', '--list', '--local'])).trim();

    for (const line of config === '' ? [] : config.split('\n')) {
      const at = line.indexOf('=');

      if (at < 0) continue;
      const key = line.slice(0, at);

      if (key.startsWith('branch.') && (key.endsWith('.remote') || key.endsWith('.merge'))) tracking.set(key, line.slice(at + 1));
    }

    return { tips, tracking };
  } catch (error) {
    log.debug(`Could not read the member's branches: ${error instanceof Error ? error.message : String(error)}`);

    return null;
  }
}

async function readTrackingValue(git: ReturnType<typeof createGit>, key: string): Promise<string | null> {
  const result = await git.raw(['config', '--get', key]).catch(() => '');

  return result.trim() === '' ? null : result.trim();
}

/** Record only mutations that completed successfully during this run. */
async function recordBranchChanges(
  git: ReturnType<typeof createGit>,
  changes: MemberBranchChanges,
  before: MemberBranches | null,
  runBranches: Set<string>,
): Promise<void> {
  if (!before) return;

  const after = await readMemberBranches(git);

  if (!after) return;

  for (const name of runBranches) {
    const old = before.tips.get(name) ?? null;
    const written = after.tips.get(name) ?? null;

    if (old !== written) changes.tips.set(name, { before: old, written });
  }

  const trackingKeys = new Set([...before.tracking.keys(), ...after.tracking.keys()]);

  for (const key of trackingKeys) {
    const belongsToRunBranch = [...runBranches].some((name) => key === `branch.${name}.remote` || key === `branch.${name}.merge`);

    if (!belongsToRunBranch) continue;

    const old = before.tracking.get(key) ?? null;
    const written = after.tracking.get(key) ?? null;

    if (old !== written) changes.tracking.set(key, { before: old, written });
  }
}

/** Branches checked out by the knowledge worktree are the refs its Git commands can mutate. */
async function readRunBranches(worktreePath: string): Promise<Set<string>> {
  const branches = new Set<string>();

  try {
    const worktreeGit = createGit(worktreePath);
    const reflog = await worktreeGit.raw(['reflog', 'show', '--format=%gs', 'HEAD']);

    for (const entry of reflog.split('\n')) {
      const match = entry.match(/^checkout: moving from .+ to (.+)$/);

      if (match && match[1] !== 'HEAD') branches.add(match[1]);
    }
  } catch (error) {
    log.debug(`Could not read the knowledge worktree's branch history: ${error instanceof Error ? error.message : String(error)}`);
  }

  return branches;
}

/**
 * Put the member's repository back as a knowledge run found it (#1880): a branch the run made goes when origin holds
 * every commit on it, a branch the run moved goes back to its commit, and the tracking config is restored. Nothing is
 * deleted, moved or restored when the branches cannot be read, when a branch is checked out in a worktree, or when
 * origin lacks a commit the move would discard.
 */
async function restoreMemberBranches(git: ReturnType<typeof createGit>, changes: MemberBranchChanges): Promise<void> {
  try {
    const after = await readMemberBranches(git);

    if (after === null) return;
    const listed = (await git.raw(['worktree', 'list', '--porcelain'])).trim();
    const checkedOut = new Set<string>();

    for (const line of listed === '' ? [] : listed.split('\n')) {
      if (line.startsWith('branch ')) checkedOut.add(line.slice('branch '.length).replace(/^refs\/heads\//, ''));
    }

    for (const [name, change] of changes.tips) {
      const current = after.tips.get(name) ?? null;

      if (current !== change.written || current === null || checkedOut.has(name)) continue;

      const unpushed = Number((await git.raw(['rev-list', '--count', current, '--not', '--remotes=origin'])).trim());

      if (unpushed > 0) continue;

      if (change.before !== null) {
        await git.raw(['update-ref', `refs/heads/${name}`, change.before, current]).catch(() => undefined);
      } else {
        await git.raw(['update-ref', '-d', `refs/heads/${name}`, current]).catch(() => undefined);
      }
    }

    for (const [key, change] of changes.tracking) {
      if (await readTrackingValue(git, key) !== change.written) continue;

      if (change.before === null) await git.raw(['config', '--unset-all', key]).catch(() => undefined);
      else await git.raw(['config', key, change.before]).catch(() => undefined);
    }
  } catch (error) {
    log.debug(`Leaving the member's branches as they are: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/**
 * Run `fn` against a disposable knowledge worktree.
 *
 * Knowledge PRs (skills/rules/docs/learnings → main) must never run `checkout -b`
 * / `reset --hard` on the user's active working tree. This checks out a fresh,
 * detached worktree at origin/<default>, under .teamai in self mode or the data
 * home for a separate team repo. In self mode, repo.localPath points at
 * <wt>/.teamai; otherwise it points at <wt>. The worktree is removed afterward.
 * The active checkout stays untouched.
 * Callers publishing new knowledge can require a successful fetch of the base.
 *
 * @returns whatever fn returns.
 */
export async function withKnowledgeWorktree<T>(
  localConfig: LocalConfig,
  fn: (worktreeConfig: LocalConfig) => Promise<T>,
  options: { requireFreshBase?: boolean } = {},
): Promise<T> {
  const selfMode = localConfig.repo.kind === 'self';
  const repoRoot = selfMode ? getBusinessRoot(localConfig) : localConfig.repo.localPath;
  const wt = path.join(selfMode ? localConfig.repo.localPath : getDataHome(localConfig), KNOWLEDGE_WORKTREE_DIRNAME);
  const git = createGit(repoRoot);
  // Self mode shares the member's refs and config, so a knowledge run takes a snapshot to put them back (#1880).
  const memberBranches = selfMode ? await readMemberBranches(git) : null;
  const memberBranchChanges: MemberBranchChanges = { tips: new Map(), tracking: new Map() };

  // A knowledge worktree must branch off a base commit. A freshly `git init`'d
  // business repo (unborn HEAD) has none — `worktree add` would fail with an
  // opaque "invalid reference: HEAD". Fail early with an actionable message that
  // callers surface, instead of letting a raw GitError crash the CLI.
  if (!(await hasCommits(repoRoot))) {
    throw new EmptyRepoError(repoRoot);
  }

  // Every knowledge-producing command (push, remove, manifest edits, promotion)
  // shares this one worktree, and each removes it with --force on entry and in
  // `finally`. Two running together can therefore delete the checkout the other
  // is committing in: one command's changes land in the other's PR, or vanish.
  // Branch worktrees take a lock beside the checkout for exactly this reason
  // (#1443); the knowledge checkout had none. Keep the lock BESIDE `wt`: a lock
  // inside it would be deleted by `worktree remove --force` while still held.
  // Use a dedicated name — push/promotion already hold <getDataHome>/.sync-lock
  // while calling here, so reusing that lock would deadlock against themselves.
  const lockPath = path.join(path.dirname(wt), KNOWLEDGE_LOCK_FILENAME);

  if (!(await acquireLock(lockPath))) {
    throw new CheckoutRefusedError(
      `${wt} is being used by another teamai command (${lockPath} is held). ` +
        'teamai keeps one shared knowledge checkout, so it left the other command untouched. ' +
        'Run this again when the other command finishes.',
      'the knowledge checkout is busy; see the warning above',
    );
  }

  try {
    // Clean any stale worktree from a previous interrupted run.
    if (await pathExists(wt)) {
      try {
        await git.raw(['worktree', 'remove', '--force', wt]);
      } catch {
        await fse.remove(wt);
      }
    }

    try {
      await git.raw(['worktree', 'prune']);
    } catch {
      // best effort
    }

    // Fetch the latest default branch so the PR is based on current main.
    const defaultBranch = await getDefaultBranch(repoRoot);

    try {
      const fetchArgs = ['origin', defaultBranch];

      if (selfMode) {
        const { major, minor } = await git.version();

        if (major > 2 || (major === 2 && minor >= 29)) fetchArgs.unshift('--no-write-fetch-head');
      }

      await git.fetch(fetchArgs);
    } catch (error) {
      if (options.requireFreshBase) throw error;
      // offline / no remote — fall back to local default branch state
    }
    // Detached worktree at origin/<default>; pushRepoBranch will create the feature
    // branch inside the worktree, so the active repo never switches branches.

    let base = `origin/${defaultBranch}`;

    try {
      await git.raw(['worktree', 'add', '--detach', wt, base]);
    } catch (error) {
      if (options.requireFreshBase) throw error;
      // origin/<default> may not exist locally (fresh repo); fall back to HEAD.
      base = 'HEAD';
      await git.raw(['worktree', 'add', '--detach', wt, base]);
    }

    const repo: LocalConfig['repo'] = { ...localConfig.repo, localPath: selfMode ? path.join(wt, '.teamai') : wt };

    if (selfMode) repo.businessRepoRoot = wt;
    const worktreeConfig: LocalConfig = { ...localConfig, repo };

    try {
      return await fn(worktreeConfig);
    } finally {
      if (selfMode && memberBranches !== null) {
        const runBranches = await readRunBranches(wt);

        await recordBranchChanges(git, memberBranchChanges, memberBranches, runBranches);
      }

      try {
        await git.raw(['worktree', 'remove', '--force', wt]);
      } catch {
        await fse.remove(wt);

        try { await git.raw(['worktree', 'prune']); } catch { /* best effort */ }
      }

      if (selfMode && memberBranches !== null) {
        await restoreMemberBranches(git, memberBranchChanges);
      }
    }
  } finally {
    await releaseLock(lockPath);
  }
}

/** A failed refresh, distinct from errors while reading the preview checkout. */
export class PreviewFetchError extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : undefined, { cause });
    this.name = 'PreviewFetchError';
  }
}

/** A clone's dirty files may survive a real pull but are absent from origin. */
export class DirtyPreviewError extends Error {
  constructor(repoRoot: string) {
    super(`Cannot preview a team repo with uncommitted changes at ${repoRoot}. Commit or stash the changes, then retry --dry-run. Nothing was changed.`);
    this.name = 'DirtyPreviewError';
  }
}

/**
 * Run `fn` against a throwaway checkout of the post-pull clone branch, or
 * origin/<default> in self mode, without changing the member checkout.
 *
 * Only a fetch touches the member's repo. Pulling there can reset a clone
 * that diverged from origin and discard its commits, and `withKnowledgeWorktree`
 * adds a worktree (#900). The checkout is a `--shared` clone in the OS temp
 * dir, so history reads work and nothing is written under the repo. `fn`
 * receives a clone of localConfig pointed at it, laid out as the real run's.
 */
export async function withDefaultBranchPreview<T>(
  localConfig: LocalConfig,
  fn: (previewConfig: LocalConfig) => Promise<T>,
  options: { allowStale?: boolean } = {},
): Promise<T> {
  const selfMode = localConfig.repo.kind === 'self';
  const repoRoot = selfMode ? getBusinessRoot(localConfig) : localConfig.repo.localPath;
  const git = createGit(repoRoot);

  if (!selfMode) await assertAttachedTeamRepo(git, repoRoot);

  // A successful clone pull may preserve dirty manifests/resources. Do not
  // silently replace that view with origin; self mode really reads a worktree.
  if (!selfMode && (await git.raw(['--no-optional-locks', 'status', '--porcelain', '--untracked-files=all'])).trim()) {
    throw new DirtyPreviewError(repoRoot);
  }

  const defaultBranch = await getDefaultBranch(repoRoot);
  const branch = selfMode ? defaultBranch : (await git.revparse(['--abbrev-ref', 'HEAD'])).trim();
  const head = await getHeadCommit(repoRoot);
  let base: string | null = null;

  try {
    if (selfMode) {
      await git.fetch(['origin', branch]);
      base = await getHeadCommit(repoRoot, `origin/${branch}`) ?? head;
    } else {
      // pullRepo first pulls the configured upstream. FETCH_HEAD also works
      // when the remote or its branch has a different name from origin/local.
      try {
        const remote = (await git.getConfig(`branch.${branch}.remote`)).value;
        const merge = (await git.getConfig(`branch.${branch}.merge`)).value;

        if (remote && merge) {
          await git.fetch([remote, merge]);
          const upstream = await getHeadCommit(repoRoot, 'FETCH_HEAD');

          if (head && upstream) {
            const common = (await git.raw(['merge-base', head, upstream])).trim();

            if (common === upstream) base = head;
            else if (common === head) base = upstream;
          }
        }
      } catch { /* failed ff-only pull: model pullRepo's origin/local fallback */ }

      if (!base) {
        await git.fetch(['origin', branch]);
        base = await getHeadCommit(repoRoot, `origin/${branch}`);

        if (!base) throw new Error(`Cannot resolve origin/${branch} after fetching; the pull reset would fail.`);
      }
    }
  } catch (e) {
    if (!options.allowStale) throw new PreviewFetchError(e);
    log.warn(`Could not fetch origin/${branch} (${e instanceof Error ? e.message : String(e)}); ${selfMode ? 'previewing against the copy fetched last.' : 'previewing against the local checkout.'}`);
    base = selfMode ? await getHeadCommit(repoRoot, `origin/${branch}`) ?? head : head;
  }

  if (!base) throw new EmptyRepoError(repoRoot);

  const dir = await fse.mkdtemp(path.join(os.tmpdir(), 'teamai-preview-'));

  try {
    await git.raw(['clone', '--quiet', '--shared', '--no-checkout', repoRoot, dir]);
    const preview = createGit(dir);
    await preview.raw(['checkout', '--quiet', '--detach', base]);
    // A shared clone's origin/* initially name the member's local branches.
    // History/name resolution must instead see the member's fetched refs,
    // including an ahead HEAD that differs from origin/<active branch>.
    const refs = await git.raw(['for-each-ref', '--format=%(refname) %(objectname)', 'refs/remotes/origin/']);

    for (const entry of refs.trim().split('\n').filter(Boolean)) {
      const [ref, commit] = entry.split(' ');

      if (ref !== 'refs/remotes/origin/HEAD') await preview.raw(['update-ref', ref, commit]);
    }

    await preview.raw(['symbolic-ref', 'refs/remotes/origin/HEAD', `refs/remotes/origin/${defaultBranch}`]);

    const previewConfig: LocalConfig = {
      ...localConfig,
      repo: selfMode
        ? { ...localConfig.repo, localPath: path.join(dir, '.teamai'), businessRepoRoot: dir }
        : { ...localConfig.repo, localPath: dir },
    };

    return await fn(previewConfig);
  } finally {
    await fse.remove(dir);
  }
}
