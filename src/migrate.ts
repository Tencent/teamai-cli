import path from 'node:path';
import fse from 'fs-extra';
import YAML from 'yaml';
import { parseYaml } from '@teamai/shared/yaml';
import { z } from 'zod';
import { isSelfMode, KNOWLEDGE_LOCK_FILENAME, LocalConfigSchema, SYNC_LOCK_FILENAME, WORKTREE_DIRNAMES, type LocalConfig } from './types.js';
import { getRemoteUrl, resolveAnchors } from './utils/git.js';
import { resolvePartitionDir, writeAnchorFile } from './utils/partition.js';
import { realpath } from 'node:fs/promises';
import { listFilesRecursive, pathExists, readFileIfExists, readFileSafe, remove, writeFile } from './utils/fs.js';
import { acquireLock, releaseLock } from './update.js';
import { detectProjectConfig, readConfigFrom } from './config.js';
import { getUserHome, expandHome } from '@teamai/shared/home';
import { log } from '@teamai/shared/log';
import { acquireQueueLock, countQueued, pendingLearningsDir, queueOwner, sameQueueOwner, setAsideCheckoutQueue, withQueueLock, type QueueOwner } from './utils/pending-learnings.js';
import { copyRegularTree, moveRegularTree } from '@teamai/shared/regular-file';

/**
 * P1-3 automatic migration (issue #374).
 *
 * Old installs kept teamai's project-scope machine data (config, state, the
 * team-repo clone, search index, per-worktree managed-mcp + resource cache …)
 * inside the business repo at `<workspaceRoot>/.teamai/`. P1-2 flipped NEW
 * installs to the partition `~/.teamai/projects/<slug>/` and reads old installs
 * via a legacy fallback. This module moves a real legacy `.teamai/` INTO the
 * partition the first time a write command (`init`/`pull`/`push`/`contribute`,
 * `import --from-mr`) runs, so the business workspace ends up with zero teamai
 * residue.
 *
 * Safety model (issue R2): copy → verify → atomic rename, so an interruption
 * never leaves the data half-in-both-places. The source is only renamed to
 * `.teamai.bak/` AFTER the partition is fully in place; we never delete it.
 *
 * Trigger is narrowed by the caller (the global preAction hook): hook-dispatch
 * and read-only commands never reach here. self mode moves only its machine
 * data (its `.teamai/` is team knowledge committed to main): see migrateSelfA1.
 */

/** Directories/files under a legacy `.teamai/` that must NOT be copied. */
const SKIP_ENTRIES = new Set<string>([
  // Disposable git worktrees: their gitdir records an ABSOLUTE path, so moving
  // them breaks the linkage. They are rebuilt on demand (git.ts calls them
  // "disposable worktrees"). Taken from the shared list, so a worktree added
  // later is skipped here without anyone having to remember this file.
  // Self-mode only, but skip defensively either way.
  ...WORKTREE_DIRNAMES,
  // Lock files: transient, and a stale one copied into the partition would be
  // mistaken for a live lock.
  SYNC_LOCK_FILENAME,
  '.update-lock',
  KNOWLEDGE_LOCK_FILENAME,
]);

/**
 * The transient files `acquireLock` makes next to a lock (src/update.ts): the
 * `<lock>.<uuid>.tmp` of its exclusive create, the reclaim `.sentinel` (with its
 * own create temp, the `.steal-<uuid>` claims that remove a dead one, each with
 * its create temp, and an older teamai's `.reclaim-<uuid>`), and the reclaim's
 * `.new-<uuid>`. A contending process creates and removes them while the copy
 * runs (#760).
 */
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';

const LOCK_ARTIFACT = new RegExp(
  `^(?:${[SYNC_LOCK_FILENAME, '.update-lock', KNOWLEDGE_LOCK_FILENAME].map((l) => l.replace(/\./g, '\\.')).join('|')})` +
    `(?:\\.sentinel(?:\\.steal-${UUID})*(?:\\.${UUID}\\.tmp|\\.reclaim-${UUID})?|\\.${UUID}\\.tmp|\\.new-${UUID})$`,
);

/** Whether a top-level entry stays behind: a SKIP_ENTRIES name or a lock artifact. */
function isSkippedEntry(name: string): boolean {
  return SKIP_ENTRIES.has(name) || LOCK_ARTIFACT.test(name);
}

// `pending-learnings/` is deliberately not in that set: it holds contributions
// the member has already made, and nothing else has a copy of them, so it has
// to travel with the partition.

export type MigrationPlan = {
  legacyDir: string;
  partitionDir: string;
  anchor: string;
} & (
  | {
      /**
       * 'full': copy legacy → partition, then retire the source.
       * 'retire-only': the partition is already built (e.g. a prior run crashed
       * between the partition rename and the source retire), so just clean up the
       * leftover legacy dir. Without this, planMigration would return null on the
       * "partition exists" check and the legacy dir — including its plaintext `env`
       * — would linger in the workspace forever, breaking the zero-residue promise.
       */
      mode: 'full' | 'retire-only';
      /** The install in the legacy dir, whose queue it may hold. */
      legacyOwner: QueueOwner;
    }
  | {
      mode: 'self';
      /** The self install whose queue the legacy dir may hold. */
      legacyOwner: QueueOwner;
    }
  | {
      /**
       * 'superseded': the legacy dir holds `previousOwner`'s install beside
       * the self knowledge checked out from main, and the partition serves the
       * self install `init` set up from another checkout (#808). Its machine
       * data goes aside; the knowledge stays.
       */
      mode: 'superseded';
      previousOwner: QueueOwner;
    }
);

/**
 * Class-A1 machine-data entries under a self install's `<repo>/.teamai/` that P2
 * relocates to the partition. Everything NOT in this list stays in the repo: the
 * class-B knowledge (skills/rules/docs/learnings/env/agents/hooks/mcp/teamai.yaml/
 * .gitignore) committed to main, and the disposable reports-wt/knowledge-wt
 * worktrees (which anchor on the repo and are rebuilt on demand, never moved).
 *
 * ORDER MATTERS: `config.yaml` is the sentinel planMigration keys on, so it is
 * relocated LAST. If the run crashes partway, config.yaml is still in the repo,
 * so the next planMigration still sees legacy A1 and finishes the job — the
 * remaining entries (incl. the plaintext env.local/env.sh) never get stranded.
 */
const SELF_A1_ENTRIES = [
  'state.json',
  'env.local',
  'env.sh',
  'managed-mcp.json',
  'workspaces',
  'config.yaml',
] as const;

/**
 * Machine data a self install no longer reads, deleted rather than moved: the
 * search index is kept per checkout under `workspaces/<id>/` and rebuilt, so
 * the old shared one would only sit unread in the partition (#808).
 */
const SELF_STALE_ENTRIES = ['search-index.json'] as const;

/**
 * The queue of unpublished learnings, which self mode kept in each checkout's
 * `.teamai/` until #808. It moves file by file (drainLegacyQueue), because the
 * partition queue may already hold other checkouts' learnings, or aside once
 * the partition serves another install (settleCheckoutQueue).
 */
const SELF_LEGACY_QUEUE = 'pending-learnings';

/** Everything the self migration takes out of a checkout's `.teamai/`. */
const SELF_LEGACY_ENTRIES = [SELF_LEGACY_QUEUE, ...SELF_STALE_ENTRIES, ...SELF_A1_ENTRIES] as const;

/**
 * What a git or http project install keeps in `.teamai/`: machine data only,
 * none of it team knowledge. A superseded install's go to a backup (#808).
 * Its `env` is a file; a directory of that name is the self install's env.
 *
 * ORDER MATTERS, as in SELF_A1_ENTRIES: `config.yaml` is what planMigration
 * keys on, so it moves LAST. A move that fails partway leaves it in place, and
 * the next run takes the same path for what is left.
 */
const SUPERSEDED_ENTRIES = [
  'state.json',
  'token',
  'env',
  'env.sh',
  'env.local',
  'team-repo',
  // When the clone was last fetched, kept beside it since #964.
  'last-fetch.json',
  'search-index.json',
  'managed-mcp.json',
  'workspaces',
  'sessions',
  'votes',
  'dashboard',
  'usage.jsonl',
  'known-skills.json',
  'teamai.lock',
  'config.yaml',
] as const;

/**
 * Decide whether the current working directory is a legacy install that needs
 * migration, WITHOUT going through detectProjectConfig (which short-circuits on
 * an existing partition and runs the self-heal bootstrap as a side effect — both
 * would mask the raw "legacy exists, partition doesn't" state we must observe).
 *
 * Returns the plan when migration should run, or null to skip. Skip when:
 *  - not a git repo (the partition only exists for git repos; a non-git
 *    `.teamai/` is already at its final location),
 *  - no legacy config.yaml (nothing to migrate),
 *  - the legacy config is user scope (user data never lives under `.teamai/`),
 *  - the legacy config is self mode (its `.teamai/` is committed team knowledge).
 *
 * When a readable partition config already exists AND a legacy dir still
 * lingers, returns a 'retire-only' plan to finish an interrupted migration
 * instead of skipping, or a 'superseded' one when that config is a self install
 * and the legacy dir holds its knowledge. A partition config that exists but
 * cannot be read skips.
 */
export async function planMigration(cwd?: string, options: { dryRun?: boolean } = {}): Promise<MigrationPlan | null> {
  const anchors = await resolveAnchors(cwd ?? process.cwd());

  if (!anchors) return null;

  const legacyDir = path.join(anchors.workspaceRoot, '.teamai');
  // resolvePartitionDir (not bare projectDataHome): a partition written before
  // the #546 naming widening still carries the legacy `<basename>-<hash>` name;
  // adopting (renaming) it FIRST is what keeps the "partition already built"
  // checks below honest — otherwise an upgraded CLI would see "no partition"
  // and re-copy a retired workspace's data into a second, empty partition.
  // A dry run adopts nothing: the preview reads the partition where it is (#893).
  const partitionDir = await resolvePartitionDir(anchors.repoAnchor, options);
  const legacyConfig = path.join(legacyDir, 'config.yaml');

  // Gate on scope/kind read from config.yaml. It is normally in the repo, but a
  // self migration that crashed partway may have already relocated config.yaml to
  // the partition while other A1 (incl. plaintext env.local/env.sh) still lingers
  // in the repo. So fall back to the partition config to read scope/kind — never
  // key the whole decision on legacy config.yaml existing (that would go blind and
  // strand the remaining A1 forever). A malformed config is treated as "nothing to
  // migrate" rather than crashing a write command.
  const legacyContent = await readFileSafe(legacyConfig);
  const gateContent = legacyContent ?? (await readFileSafe(path.join(partitionDir, 'config.yaml')));

  if (!gateContent) return null;
  let scope: string | undefined;
  let kind: string | undefined;
  let legacyOwner: QueueOwner;

  try {
    const parsed = LocalConfigSchema.parse(parseYaml(gateContent));
    scope = parsed.scope;
    kind = parsed.repo.kind;
    legacyOwner = queueOwner(parsed);
  } catch (e) {
    // Its queue then stays, and contribute stops on it (queueKeptInCheckout).
    if (legacyContent !== null && (await holdsQueued(path.join(legacyDir, SELF_LEGACY_QUEUE)))) {
      log.warn(
        `Kept the learnings queued in ${path.join(legacyDir, SELF_LEGACY_QUEUE)}: ${legacyConfig} cannot be read ` +
          `(${(e instanceof Error ? e.message : String(e)).split('\n')[0]}), so teamai cannot tell which install ` +
          'they belong to. Fix that file; the next init, pull or push moves them.',
      );
    }

    return null;
  }

  if (scope !== 'project') return null;

  // Self mode (P2): the legacy `.teamai/` mixes class-B knowledge (committed to
  // main, must stay) with class-A1 machine data (must move). We CANNOT rename the
  // whole dir like a git-mode install — that would carry the knowledge off and
  // rename `.teamai` to `.bak`, breaking "knowledge on main". Instead, selectively
  // relocate the A1 whitelist and leave everything else in place. Plan whenever
  // ANY A1 entry still sits in the repo — not just config.yaml — so an interrupted
  // relocation (config.yaml already moved, env.local not yet) is still finished.
  if (kind === 'self') {
    const hasLegacyEntries = await anyExists(legacyDir, SELF_LEGACY_ENTRIES);

    if (!hasLegacyEntries) return null;
    // As for the other kinds (#797): the checkout's config is then the only one
    // that loads, and the relocation would drop it for the broken one.
    const partition = await readPartitionState(partitionDir, anchors.workspaceRoot);

    if (partition.state === 'unreadable') {
      log.warn(
        `Kept the machine data in ${legacyDir}: ${partition.configPath} cannot be read ` +
          `(${partition.error.split('\n')[0]}). If that persists, fix the file; the next init, pull or push ` +
          `then moves it into ${partitionDir}.`,
      );

      return null;
    }

    return { legacyDir, partitionDir, anchor: anchors.repoAnchor, mode: 'self', legacyOwner };
  }

  // Non-self (git/http): keyed on legacy config.yaml — the git-mode migration
  // renames the whole dir, so config.yaml being present IS the "un-migrated"
  // signal (it is moved atomically, never piecemeal).
  if (!(await pathExists(legacyConfig))) return null;

  // If the partition is already built, the copy is done (or was done by a prior
  // run that crashed before retiring the source). Don't re-copy onto the
  // authoritative partition — just finish the job by retiring the leftover
  // legacy dir, so the workspace really does end up residue-free.
  const partition = await readPartitionState(partitionDir, anchors.workspaceRoot);

  if (partition.state === 'built') {
    // Another checkout switched the project to self mode, and this one has
    // checked out the knowledge that switch committed: retiring the whole dir
    // would take it too.
    if (isSelfMode(partition.config) && (await holdsSelfKnowledge(legacyDir))) {
      return { legacyDir, partitionDir, anchor: anchors.repoAnchor, mode: 'superseded', previousOwner: legacyOwner };
    }

    return { legacyDir, partitionDir, anchor: anchors.repoAnchor, mode: 'retire-only', legacyOwner };
  }

  // A partition config that detection cannot read is not "built": the legacy dir
  // holds the only config that still loads. Leave it in place; once the member
  // fixes the file, the next run retires it (#797).
  // A partition dir without its config (e.g. one moved aside by hand) is no place
  // for a full copy: the copy replaces the whole dir, and its data with it.
  if (await pathExists(partitionDir)) {
    warnKeptLegacy(legacyDir, partitionDir, partition);

    return null;
  }

  return { legacyDir, partitionDir, anchor: anchors.repoAnchor, mode: 'full', legacyOwner };
}

/** Tell the member why the legacy dir stays and what lets the next run migrate it (#797). */
function warnKeptLegacy(legacyDir: string, partitionDir: string, partition: PartitionState): void {
  if (partition.state === 'unreadable') {
    // A YAML error carries a code frame after its first line; keep one line.
    const reason = partition.error.split('\n')[0];
    log.warn(
      `Kept ${legacyDir}: ${partition.configPath} cannot be read (${reason}). ` +
        `If that persists, fix the file; the next init, pull or push then retires ${legacyDir} to a .teamai.bak backup.`,
    );

    return;
  }

  log.warn(
    `Kept ${legacyDir}: ${partitionDir} exists without a config.yaml. Restore that file, ` +
      `or move ${partitionDir} aside so the next init, pull or push migrates ${legacyDir} into a fresh one.`,
  );
}

type PartitionState =
  | { state: 'built'; config: LocalConfig }
  | { state: 'unreadable'; configPath: string; error: string }
  | { state: 'absent' };

/**
 * Read the partition config the way detection does: 'built' when it loads,
 * 'unreadable' when a config is there but detection would report it, 'absent'
 * when there is none.
 */
async function readPartitionState(partitionDir: string, workspaceRoot: string): Promise<PartitionState> {
  let unreadable: PartitionState | undefined;

  const config = await readConfigFrom(partitionDir, workspaceRoot, undefined, (configPath, error) => {
    unreadable = { state: 'unreadable', configPath, error };
  });

  if (config) return { state: 'built', config };

  return unreadable ?? { state: 'absent' };
}

/** True if any of `names` exists directly under `dir`. */
async function anyExists(dir: string, names: readonly string[]): Promise<boolean> {
  for (const n of names) {
    if (await pathExists(path.join(dir, n))) return true;
  }

  return false;
}

/**
 * 'busy': another process holds the sync lock, so the legacy dir is still where
 * the command's data goes. 'skipped': the legacy dir stays on purpose (see
 * warnKeptLegacy).
 */
export type MigrationResult = 'migrated' | 'skipped' | 'busy' | 'dry-run';

/**
 * Run migration for a decided plan.
 *
 * Locking (the load-bearing part): a concurrent pull/push from any worktree of
 * the same repo races the shared team-repo clone. Before migration those
 * processes lock `<legacyDir>/.sync-lock` (their `getDataHome` still resolves to
 * the legacy dir until the partition exists); after migration they lock
 * `<partitionDir>/.sync-lock`. To be mutually exclusive with the PRE-migration
 * side — the only side that can run concurrently, since planMigration stands
 * down once the partition exists — migration takes `<legacyDir>/.sync-lock`, the
 * exact path an un-migrated pull/push contends on. The lock lives INSIDE
 * legacyDir, which is renamed to `.bak` at the very end; we release it BEFORE
 * that rename so the lock path stays valid for release and no live lock is
 * carried into the backup. The queue lock of legacyDir (acquireQueueLock) is
 * taken next and held to the end: it lives outside legacyDir, and it keeps a
 * queue write that loaded the legacy config out until that config has moved.
 *
 * dryRun previews without touching disk.
 */
export async function runMigration(
  plan: MigrationPlan,
  opts: { dryRun?: boolean } = {},
): Promise<MigrationResult> {
  const { legacyDir, partitionDir, anchor, mode } = plan;

  if (opts.dryRun) {
    if (plan.mode === 'superseded') {
      log.info(
        `[dry-run] would move what the previous ${plan.previousOwner.kind} install left in ${legacyDir} ` +
          `to a ${legacyDir}.bak backup and set its queue aside, leaving team knowledge in place.`,
      );
    } else if (mode === 'self') {
      const present = [];

      for (const n of [SELF_LEGACY_QUEUE, ...SELF_A1_ENTRIES]) {
        if (await pathExists(path.join(legacyDir, n))) present.push(n);
      }

      const stale = [];

      for (const n of SELF_STALE_ENTRIES) {
        if (await pathExists(path.join(legacyDir, n))) stale.push(n);
      }

      log.info(
        `[dry-run] self mode: would relocate ${present.length} machine-data item(s) ` +
          `(${present.join(', ')}) from ${legacyDir} to ${partitionDir}` +
          (stale.length > 0 ? ` and delete ${stale.join(', ')}` : '') +
          ', leaving team knowledge in place.',
      );
    } else if (mode === 'retire-only') {
      log.info(
        `[dry-run] partition already built at ${partitionDir}; would retire the ` +
          `leftover ${legacyDir} to ${legacyDir}.bak`,
      );
    } else {
      const entries = await listMigratableEntries(legacyDir);
      log.info(
        `[dry-run] would migrate ${entries.length} item(s) from ${legacyDir} ` +
          `to ${partitionDir}, then rename the old directory to ${legacyDir}.bak`,
      );
    }

    return 'dry-run';
  }

  const lockPath = path.join(legacyDir, SYNC_LOCK_FILENAME);

  if (!(await acquireLock(lockPath))) {
    log.debug('migration skipped: a concurrent pull/push holds the sync lock');

    return 'busy';
  }

  // A command that loaded the config in legacyDir and queues a learning while
  // this moves it would leave that learning behind (#823 item 11). The queue
  // lock lives outside legacyDir, so it is held until the dir or its config has
  // moved; the writer then finds its config gone and saves nothing.
  const queueLock = await acquireQueueLock(legacyDir);

  if (!queueLock.acquired) {
    await releaseLock(lockPath);
    log.debug('migration skipped: a queue write holds the queue lock');

    return 'busy';
  }

  const staging = `${partitionDir}.staging`;
  let lockReleased = false;

  try {
    // 'self' (P2): selectively relocate the class-A1 whitelist from the repo's
    // `.teamai/` into the partition, leaving class-B knowledge and the
    // reports-wt/knowledge-wt worktrees untouched. The `.teamai/` dir is NEVER
    // renamed — the knowledge on main must stay exactly where it is.
    if (plan.mode === 'self') {
      return (await migrateSelfA1(legacyDir, partitionDir, plan.legacyOwner)) ? 'migrated' : 'skipped';
    }

    if (plan.mode === 'superseded') {
      return (await retireSupersededInstall(legacyDir, partitionDir, plan.previousOwner)) ? 'migrated' : 'skipped';
    }

    // 'retire-only': a prior run already built the partition but crashed before
    // retiring the source. The partition is authoritative — do NOT re-copy onto
    // it — just finish by retiring the leftover legacy dir.
    if (plan.mode === 'retire-only') {
      if (!(await queueSettled(legacyDir, partitionDir, plan.legacyOwner))) return 'skipped';
      await releaseLock(lockPath);
      lockReleased = true;
      const backup = await retireLegacy(legacyDir);
      // Not always an interrupted run: a linked worktree lands here once another
      // checkout of the repo built the partition.
      log.success(`Retired ${legacyDir} to ${backup}: this project's data already lives in ${partitionDir}`);

      return 'migrated';
    }

    // Re-check under the lock: a sibling worktree may have migrated while we
    // waited (TOCTOU). If the partition config now reads, retire our leftover
    // legacy dir rather than copying onto the authoritative partition; if any
    // other partition dir is there, keep the legacy dir as planMigration does.
    const partition = await readPartitionState(partitionDir, path.dirname(legacyDir));

    if (partition.state === 'built') {
      if (!(await queueSettled(legacyDir, partitionDir, plan.legacyOwner))) return 'skipped';
      await releaseLock(lockPath);
      lockReleased = true;
      const backup = await retireLegacy(legacyDir);
      log.debug(`partition built by a concurrent process; retired ${legacyDir} to ${backup}`);

      return 'migrated';
    }

    if (await pathExists(partitionDir)) {
      warnKeptLegacy(legacyDir, partitionDir, partition);

      return 'skipped';
    }

    // 1. Copy into a sibling staging dir (NOT the partition itself) so an
    //    interrupted copy never looks like a built partition. Use copyRegularTree
    //    (NOT copyDir): copyDir filters out `.git`, which would corrupt the
    //    team-repo clone. Skip disposable worktrees and lock files.
    await remove(staging);
    await fse.ensureDir(path.dirname(partitionDir));
    await copyRegularTree(legacyDir, staging, {
      filter: (src) => {
        const rel = path.relative(legacyDir, src);

        if (!rel) return true; // the root itself
        const top = rel.split(path.sep)[0];

        return !isSkippedEntry(top);
      },
    });

    // 2. Verify the staged copy before making it authoritative.
    await verifyStaging(legacyDir, staging);

    // 2b. Rebase absolute paths persisted in config.yaml that pointed INTO the
    //     legacy dir (chiefly repo.localPath → <legacyDir>/team-repo) onto the
    //     partition. Without this, the migrated config would still name the old
    //     team-repo location, so the next pull would read/clone the wrong path.
    //     Done in staging (pre-rename) so it stays inside the atomic window.
    await rebaseConfigPaths(path.join(staging, 'config.yaml'), legacyDir, partitionDir);

    // 3. Atomic switch: same-filesystem rename of the staged dir onto the final
    //    partition path. partitionDir does not exist yet (planMigration + the
    //    under-lock re-check both stand down on an existing one), so the rename
    //    lands on a clean name.
    await remove(partitionDir);
    await fse.rename(staging, partitionDir);

    // 4. Write the anchor reverse-lookup file (shared helper, also used by init).
    await writeAnchorFile(partitionDir, anchor);

    // 5. Release the lock BEFORE renaming legacyDir away, so releaseLock finds
    //    the lock at its original path and no live lock is buried in the backup.
    await releaseLock(lockPath);
    lockReleased = true;

    const backup = await retireLegacy(legacyDir);
    log.success(`Migrated teamai data to ${partitionDir}`);
    log.info(
      `Old data preserved at ${backup} — remove it once you've confirmed ` +
        `everything works (downgrading to an older teamai is not supported).`,
    );

    return 'migrated';
  } catch (e) {
    // Any failure before the rename leaves the source untouched; discard the
    // partial staging dir so a rerun starts clean.
    await remove(staging).catch(() => {});
    throw e;
  } finally {
    if (!lockReleased) await releaseLock(lockPath);
    await releaseLock(queueLock.lockPath);
  }
}

/**
 * Convenience entry point for the preAction hook: plan + run, swallowing the
 * "nothing to do" case. Migration failures are surfaced (a write command should
 * not silently proceed on stale legacy data), but never crash a dry-run preview.
 */
export async function maybeMigrate(opts: { dryRun?: boolean } = {}): Promise<MigrationResult | undefined> {
  const plan = await planMigration(undefined, opts);

  if (plan) return runMigration(plan, opts);

  if (!opts.dryRun) await settleOrphanQueue();

  return undefined;
}

/**
 * A queue in a checkout's `.teamai/` with no config beside it is one an older
 * self install kept there, its config already in the partition. Once `init`
 * switched the project to another install no plan covers it, so settle it here,
 * or nothing ever would (#808).
 */
async function settleOrphanQueue(): Promise<void> {
  const anchors = await resolveAnchors(process.cwd());

  if (!anchors) return;
  const legacyDir = path.join(anchors.workspaceRoot, '.teamai');

  if (!(await holdsQueued(path.join(legacyDir, SELF_LEGACY_QUEUE)))) return;

  if (await pathExists(path.join(legacyDir, 'config.yaml'))) return;
  const partitionDir = await resolvePartitionDir(anchors.repoAnchor);
  const partition = await readPartitionState(partitionDir, anchors.workspaceRoot);

  if (partition.state !== 'built') return;
  const remote = (await getRemoteUrl(anchors.workspaceRoot)) ?? '';
  await settleCheckoutQueue(legacyDir, partitionDir, { kind: 'self', remote });
}

/**
 * Why a learning queued now would be kept in this checkout's `.teamai/`, which
 * a removed linked worktree takes with it (#808), as the message a command that
 * queues one stops with; null when it would not be. Asked after the migration:
 * its data home is still that directory, or an old queue there could not move.
 * Outside a git repo `.teamai/` is where the data belongs.
 */
export async function queueKeptInCheckout(
  migration: MigrationResult | undefined,
  options: { dryRun?: boolean; selfHeal?: boolean } = {},
): Promise<string | null> {
  switch (migration) {
    case 'dry-run':
      return null;
    case 'busy':
      return keptInCheckout('another teamai command is using it', 'Run this again when that command finishes.');
    case 'migrated':
    case 'skipped':
    case undefined:
      break;
    default: {
      const unhandled: never = migration;
      throw new Error(`Unhandled migration result: ${String(unhandled)}`);
    }
  }

  const anchors = await resolveAnchors(process.cwd());

  if (!anchors) return null;
  const legacyDir = path.join(anchors.workspaceRoot, '.teamai');
  // A home that is itself a git repo: its `.teamai/` is the user scope's data
  // home, and the queue there is the user scope's.
  const home = getUserHome();

  if (anchors.workspaceRoot === (await realpath(home).catch(() => home))) return null;
  const config = await detectProjectConfig(anchors.workspaceRoot, undefined, options);
  const queueDir = config ? pendingLearningsDir(config) : null;

  if (queueDir && isInside(queueDir, legacyDir)) {
    const partitionDir = await resolvePartitionDir(anchors.repoAnchor, options);
    const partition = await readPartitionState(partitionDir, anchors.workspaceRoot);

    switch (partition.state) {
      case 'unreadable':
        return keptInCheckout(
          `${partition.configPath} cannot be read: ${partition.error.split('\n')[0]}`,
          'Fix that file, then run this again.',
        );
      case 'absent':
        return keptInCheckout(
          `${partitionDir} has no config.yaml`,
          `Restore that file, or move ${partitionDir} aside, then run this again.`,
        );
      case 'built':
        return keptInCheckout(
          `its queue, ${queueDir}, is inside this checkout`,
          `Set repo.localPath in ${path.join(partitionDir, 'config.yaml')} to a path outside it, then run this again.`,
        );
      default: {
        const unhandled: never = partition;
        throw new Error(`Unhandled partition state: ${JSON.stringify(unhandled)}`);
      }
    }
  }

  const queue = path.join(legacyDir, SELF_LEGACY_QUEUE);

  if (await holdsQueued(queue)) {
    return keptInCheckout(
      `the learnings queued in ${queue} could not be moved; see the warning above`,
      'Do what it says, then run this again.',
    );
  }

  return null;
}

function keptInCheckout(cause: string, next: string): string {
  return `teamai could not move this checkout's data into the project's shared data directory (${cause}). Nothing was saved. ${next}`;
}

/** True when `p` is `dir` or inside it. */
function isInside(p: string, dir: string): boolean {
  const rel = path.relative(dir, p);

  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/** The staged config's `repo.localPath`, the one path it records under the legacy dir. */
const StagedRepoSchema = z.object({ localPath: z.string() });

/**
 * Rewrite absolute paths in the staged config.yaml that pointed into the legacy
 * dir so they name the partition instead. Only `repo.localPath` is persisted as
 * an absolute path today (the team-repo clone at `<legacyDir>/team-repo`); a path
 * NOT inside legacyDir (e.g. an http install whose localPath sits elsewhere) is
 * left untouched. Preserves every other field verbatim via YAML round-trip.
 */
async function rebaseConfigPaths(
  stagedConfig: string,
  legacyDir: string,
  partitionDir: string,
): Promise<void> {
  const content = await readFileSafe(stagedConfig);

  if (!content) return;
  let doc: unknown;

  try {
    doc = parseYaml(content);
  } catch {
    return; // verifyStaging already validated parseability; be defensive anyway
  }

  if (!(doc instanceof Object) || !('repo' in doc) || !(doc.repo instanceof Object)) return;
  const { repo } = doc;
  const localPath = StagedRepoSchema.safeParse(repo).data?.localPath;
  const rebased = await rebasePath(localPath, legacyDir, partitionDir);

  if (rebased !== undefined && rebased !== localPath) {
    // Assigned in place, so every other key of the staged config is written back as read.
    Object.assign(repo, { localPath: rebased });
    await writeFile(stagedConfig, YAML.stringify(doc));
  }
}

/**
 * If `p` is inside `fromDir`, return the equivalent path inside `toDir`;
 * otherwise return `p` unchanged (undefined stays undefined).
 *
 * `fromDir` is realpath-normalized (it comes from resolveAnchors), but the
 * persisted `p` may use a symlinked spelling (e.g. macOS `/tmp` → `/private/tmp`)
 * or a `~` prefix, so a raw string compare would miss the match. We expand `~`
 * and realpath `p` first — the old location still exists at this point in the
 * migration (the source is renamed to `.bak` only afterwards) — so both sides are
 * canonical before path.relative decides containment. A `..` result means `p`
 * escapes fromDir and is left alone (e.g. an external clone).
 */
async function rebasePath(
  p: string | undefined,
  fromDir: string,
  toDir: string,
): Promise<string | undefined> {
  if (!p) return p;
  const expanded = expandHome(p);
  const canonical = await realpath(expanded).catch(() => expanded);
  const rel = path.relative(fromDir, canonical);

  if (rel === '') return toDir;

  if (rel.startsWith('..') || path.isAbsolute(rel)) return p;

  return path.join(toDir, rel);
}

/**
 * Retire the source dir to a `.bak` sibling (same-fs → atomic rename). Never
 * auto-deleted: it is the manual rollback path (downgrading to an older teamai
 * is not supported — see release notes / design doc R6). Returns the backup path.
 *
 * Two safety measures beyond a plain rename:
 *  - **Never overwrite an existing backup.** A pre-existing `.teamai.bak/` (from a
 *    prior migration, or the user's own) may hold irreplaceable data, so we pick
 *    the first FREE name (`.teamai.bak`, `.teamai.bak.1`, …) instead of removing
 *    whatever is there.
 *  - **Keep the backup git-ignored.** An old install's `.teamai/` was often
 *    protected only by a repo-root `.gitignore` rule matching `.teamai/`, which
 *    does NOT match `.teamai.bak/` — so after the rename a `git add -A` would
 *    stage the plaintext `env`/`token` in the backup. We drop a self-contained
 *    `.gitignore` (`*`) INTO the dir BEFORE renaming, so the backup ignores its
 *    own contents regardless of its final name or the repo's ignore rules.
 *
 * REFUSES to rename a dir that holds self-mode team knowledge (a `teamai.yaml`
 * with `mode: self`): that directory is committed to main, and renaming it to
 * `.bak` would wipe the knowledge from the working tree. Self installs are
 * relocated selectively (migrateSelfA1), never retired wholesale — reaching here
 * with a self `.teamai/` means an upstream mode misclassification, so we fail
 * closed rather than destroy knowledge.
 */
async function retireLegacy(legacyDir: string): Promise<string> {
  if (await holdsSelfKnowledge(legacyDir)) {
    throw new Error(
      `migration refused to rename ${legacyDir} to .bak: it holds self-mode ` +
        `team knowledge (teamai.yaml mode: self) committed to main. This is a ` +
        `guard against wiping knowledge — self installs relocate machine data ` +
        `selectively, never by renaming the whole directory.`,
    );
  }

  // Its config leaves the checkout: mark it as a project's for the env loader first.
  const { markEnvScopePending } = await import('./resources/env-loader.js');
  await markEnvScopePending(path.dirname(legacyDir));
  // Make the backup ignore everything it contains, independent of repo rules and
  // the backup's eventual name. Written before the rename so there is never a
  // window in which the credentials sit in a non-ignored directory.
  await writeFile(path.join(legacyDir, '.gitignore'), BACKUP_GITIGNORE);

  const backup = await freeBackupPath(legacyDir);
  await fse.rename(legacyDir, backup);

  return backup;
}

const BACKUP_GITIGNORE = '# teamai migration backup — ignore everything\n*\n';

/** The first free `.bak` name beside `legacyDir`: an existing backup is never overwritten. */
async function freeBackupPath(legacyDir: string): Promise<string> {
  let backup = `${legacyDir}.bak`;

  for (let n = 1; await pathExists(backup); n++) {
    backup = `${legacyDir}.bak.${n}`;
  }

  return backup;
}

/**
 * Take a superseded install out of a checkout's `.teamai/` without touching
 * the knowledge beside it (#808): its queue is set aside, since the self
 * install would publish it to its own repository, and its machine data moves
 * to a new git-ignored `.bak` backup, as retireLegacy keeps a whole dir.
 * False when learnings are still queued once the rest has moved (an older
 * `contribute` may queue one meanwhile): `config.yaml`, which tells the next
 * run whose queue it is, stays with them, so a command that queues stops on it
 * (queueKeptInCheckout) and the next run tries again.
 */
async function retireSupersededInstall(legacyDir: string, partitionDir: string, previousOwner: QueueOwner): Promise<boolean> {
  const present: string[] = [];

  for (const name of SUPERSEDED_ENTRIES) {
    const src = path.join(legacyDir, name);

    if (!(await pathExists(src))) continue;

    if (name === 'env' && (await isDirectory(src))) continue;
    present.push(name);
  }

  const backup = await freeBackupPath(legacyDir);

  if (present.length > 0) {
    await fse.ensureDir(backup);
    await writeFile(path.join(backup, '.gitignore'), BACKUP_GITIGNORE);
  }

  const move = (name: string) => moveRegularTree(path.join(legacyDir, name), path.join(backup, name));

  for (const name of present) if (name !== 'config.yaml') await move(name);

  if (!(await queueSettled(legacyDir, partitionDir, previousOwner))) {
    log.warn(
      `Kept ${path.join(legacyDir, 'config.yaml')} beside the learnings still queued in ` +
        `${path.join(legacyDir, SELF_LEGACY_QUEUE)}: it tells the next run which install queued them. ` +
        'The next init, pull or push tries again.',
    );

    return false;
  }

  if (present.includes('config.yaml')) await move('config.yaml');

  if (present.length === 0) return true;
  log.success(
    `Moved what the previous ${previousOwner.kind} install left in ${legacyDir} (${present.join(', ')}) ` +
      `to ${backup}; the team knowledge stays in place. Remove the backup once you no longer need it.`,
  );

  return true;
}

const SelfModeTeamaiYamlSchema = z.object({ mode: z.literal('self') });

/**
 * True when `dir` (a `.teamai/`) carries self-mode team knowledge — a
 * `teamai.yaml` with `mode: self`. Such a directory is committed to main and must
 * never be renamed away. Malformed/absent yaml → false (nothing to protect).
 */
async function holdsSelfKnowledge(dir: string): Promise<boolean> {
  const content = await readFileSafe(path.join(dir, 'teamai.yaml'));

  if (!content) return false;

  try {
    return SelfModeTeamaiYamlSchema.safeParse(parseYaml(content)).success;
  } catch {
    return false;
  }
}

/**
 * P2 self-mode selective relocation: move each class-A1 entry from the repo's
 * `.teamai/` into the partition, leaving class-B knowledge and the worktrees
 * untouched. The `.teamai/` directory itself is never renamed — the knowledge on
 * main must stay in place.
 *
 * Per-entry durability (destination-first): copy `<legacy>/<item>` into the
 * partition, then delete the source. A crash mid-way leaves the item readable in
 * at least one place, never neither. Idempotent:
 *  - source missing → skip (already relocated, or never existed);
 *  - destination already present → do NOT overwrite the authoritative partition
 *    copy; just remove the stale source (finishes an interrupted relocation).
 *
 * The copy lands via a temp sibling + atomic rename (`<dest>.<pid>.tmp` → dest),
 * NOT a direct copy onto `dest`. A concurrent self pull/push does NOT take the
 * partition `.sync-lock` (lockScope skips non-git kinds), so it can read
 * `<partition>/env.local` while we relocate: the atomic rename guarantees it sees
 * either the complete file or nothing, never a half-written one. Uses copyRegularTree
 * (NOT copyDir) so a nested `.git` under workspaces/ survives.
 *
 * False, relocating nothing, when learnings are still queued in the checkout
 * once its queue was settled (the queue lock was busy, the partition config
 * cannot be read, or an older `contribute` queued one meanwhile): its
 * `config.yaml` tells the next run whose queue it is, so a command that queues
 * stops on it (queueKeptInCheckout) and the next run tries again.
 */
async function migrateSelfA1(legacyDir: string, partitionDir: string, legacyOwner: QueueOwner): Promise<boolean> {
  await fse.ensureDir(partitionDir);

  if (!(await queueSettled(legacyDir, partitionDir, legacyOwner))) return false;

  for (const name of SELF_STALE_ENTRIES) await remove(path.join(legacyDir, name));
  const moved: string[] = [];

  for (const name of SELF_A1_ENTRIES) {
    const src = path.join(legacyDir, name);

    if (!(await pathExists(src))) continue;
    const dest = path.join(partitionDir, name);

    if (await pathExists(dest)) {
      if (await isDirectory(src)) {
        // A DIRECTORY entry (workspaces/) may hold per-worktree children the
        // partition copy lacks — e.g. a reconcile wrote `<legacy>/workspaces/<new>`
        // between an interrupted run and this retry. A blind remove(src) would drop
        // them (data loss). Merge instead: relocate only the children missing from
        // the partition (each atomically), and never overwrite an existing child
        // (the partition copy is authoritative). Then remove the drained source.
        await mergeDirIntoPartition(src, dest);
        await remove(src);
        moved.push(name);
        continue;
      }

      // A FILE entry: the partition copy is authoritative. Drop the stale source.
      await remove(src);
      continue;
    }

    // Destination-first, atomic: copy into a temp sibling, then rename onto dest
    // (rename is atomic within the partition filesystem). Verify, THEN delete the
    // source. A leftover .tmp from an earlier crash is cleared first.
    const tmp = `${dest}.${process.pid}.tmp`;
    await remove(tmp);
    await copyRegularTree(src, tmp);
    await fse.rename(tmp, dest);

    if (!(await pathExists(dest))) {
      throw new Error(`self migration: failed to relocate ${name} to the partition`);
    }

    await remove(src);
    moved.push(name);
  }

  if (moved.length > 0) {
    log.success(
      `Slimmed self-mode .teamai/: relocated ${moved.length} machine-data item(s) ` +
        `to ${partitionDir} (team knowledge stays in the repo).`,
    );
  } else {
    log.debug('self migration: nothing left to relocate');
  }

  return true;
}

/**
 * Take the queue `owner`'s older install left in a checkout's `.teamai/` out
 * of it, by what the partition serves now, not by the checkout's own config: a
 * checkout that has not migrated yet still names its old install after `init`
 * switched the project from another checkout.
 *  - no config yet, or the same kind and team repository: into the partition
 *    queue;
 *  - another kind or team repository (#823 item 13): set aside, as a mode
 *    switch does. Its queue would publish the learnings to its own repository;
 *  - a config that cannot be read: left in place, since where they would be
 *    published is unknown.
 */
async function settleCheckoutQueue(legacyDir: string, partitionDir: string, owner: QueueOwner): Promise<void> {
  const queue = path.join(legacyDir, SELF_LEGACY_QUEUE);

  if (!(await pathExists(queue))) return;
  // The install read below decides where the queue goes; an init switching it
  // meanwhile would publish what lands in its live queue (#823 item 11).
  const settled = await withQueueLock(partitionDir, () => settleByPartitionOwner(legacyDir, partitionDir, owner));

  if (settled.status === 'busy') {
    log.warn(
      `Kept the learnings queued in ${queue}: another teamai command holds ${settled.lockPath}. ` +
        'The next init, pull or push moves them.',
    );
  }
}

async function settleByPartitionOwner(legacyDir: string, partitionDir: string, owner: QueueOwner): Promise<void> {
  const queue = path.join(legacyDir, SELF_LEGACY_QUEUE);
  const partition = await readPartitionState(partitionDir, path.dirname(legacyDir));

  switch (partition.state) {
    case 'absent':
      await drainLegacyQueue(legacyDir, partitionDir);

      return;
    case 'built':
      if (sameQueueOwner(queueOwner(partition.config), owner)) {
        await drainLegacyQueue(legacyDir, partitionDir);
      } else {
        await setAsideCheckoutQueue(queue, partition.config, owner);
      }

      return;
    case 'unreadable':
      log.warn(
        `Kept the learnings queued in ${queue}: ${partition.configPath} cannot be read, so teamai cannot tell ` +
          'which repository they would be published to. Fix that file; the next init, pull or push moves them.',
      );

      return;
    default: {
      const unhandled: never = partition;
      throw new Error(`Unhandled partition state: ${JSON.stringify(unhandled)}`);
    }
  }
}

/**
 * Settle the queue in a legacy dir about to be retired to `.teamai.bak`, which
 * a removed linked worktree takes with it (#808). False when some of it could
 * not move: the dir is kept, so a command that queues stops on it
 * (queueKeptInCheckout) and the next run tries again.
 */
async function queueSettled(legacyDir: string, partitionDir: string, legacyOwner: QueueOwner): Promise<boolean> {
  await settleCheckoutQueue(legacyDir, partitionDir, legacyOwner);

  return !(await holdsQueued(path.join(legacyDir, SELF_LEGACY_QUEUE)));
}

/** True when `queue` holds a learning, as the set-aside counts them: another file is not one. */
async function holdsQueued(queue: string): Promise<boolean> {
  return (await countQueued(queue)) > 0;
}

/**
 * Move a checkout's queued learnings into the partition queue, one file at a
 * time, each via a temp sibling and an atomic rename, then delete the source.
 * The partition queue is shared by every checkout, so a file there is never
 * overwritten: the same content means this one already moved, and different
 * content is kept in place, with a warning, for the member to resolve (queue
 * names carry a random suffix, so only a hand edit gets there). Once nothing
 * is kept, the old queue directory goes.
 */
async function drainLegacyQueue(legacyDir: string, partitionDir: string): Promise<void> {
  const src = path.join(legacyDir, SELF_LEGACY_QUEUE);

  if (!(await pathExists(src))) return;
  const dest = path.join(partitionDir, SELF_LEGACY_QUEUE);
  const kept: string[] = [];
  let moved = 0;
  // In the partition queue now, moved by this run or by one that stopped
  // before it dropped the indexes.
  let placed = 0;

  for (const relPath of await listFilesRecursive(src)) {
    const from = path.join(src, relPath);
    const to = path.join(dest, relPath);
    // Gone since the listing: a concurrent drain (contribute beside a pull)
    // already moved it. What is written below is what was read here.
    const content = await readFileIfExists(from);

    if (content === null) continue;
    const existing = await readFileIfExists(to);

    if (existing === null) {
      const tmp = `${to}.${process.pid}.tmp`;
      await remove(tmp);
      await fse.ensureDir(path.dirname(to));
      await fse.writeFile(tmp, content);
      await fse.rename(tmp, to);
      moved++;
    } else if (existing !== content) {
      kept.push(from);
      continue;
    }

    placed++;
    await remove(from);
  }

  if (placed > 0) {
    // No checkout's index may have them yet; recall rebuilds a missing one.
    const { dropCheckoutIndexes } = await import('./utils/search-index.js');
    await dropCheckoutIndexes(partitionDir);
  }

  if (moved > 0) log.success(`Moved ${moved} queued learning(s) from ${src} to ${dest}.`);

  if (kept.length > 0) {
    log.warn(
      `Kept ${kept.length} queued learning(s) in ${src}: ${dest} already has a different file ` +
        `under the same name (${kept.map((f) => path.relative(src, f)).join(', ')}). Compare the two, ` +
        `delete the one you do not want, and the next init, pull or push moves what is left.`,
    );

    return;
  }

  // A contribute may have queued here since the listing; leave that for the next run.
  if ((await listFilesRecursive(src)).length === 0) await remove(src);
}

/** True when `p` is a directory (following symlinks). Missing path → false. */
async function isDirectory(p: string): Promise<boolean> {
  try {
    return (await fse.stat(p)).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Merge a source directory's immediate children into an already-existing
 * destination directory, without overwriting anything the destination already
 * has. Used when relocating the `workspaces/` tree and the partition already holds
 * some worktree subdirs (from an interrupted prior run): the partition copy is
 * authoritative, but a child present ONLY in the source (e.g. a new worktree's
 * managed-mcp/resource-cache written after the crash) must be carried over, not
 * dropped. Each carried child moves via a temp sibling + atomic rename, so a
 * concurrent reader sees a whole child or none.
 */
async function mergeDirIntoPartition(src: string, dest: string): Promise<void> {
  await fse.ensureDir(dest);
  const children = await fse.readdir(src);

  for (const child of children) {
    const childDest = path.join(dest, child);

    if (await pathExists(childDest)) continue; // partition child wins; leave it
    const childSrc = path.join(src, child);
    const tmp = `${childDest}.${process.pid}.tmp`;
    await remove(tmp);
    await copyRegularTree(childSrc, tmp);
    await fse.rename(tmp, childDest);
  }
}

/** Top-level entries under a legacy `.teamai/` that migration will copy. */
async function listMigratableEntries(legacyDir: string): Promise<string[]> {
  const names = await fse.readdir(legacyDir);

  return names.filter((n) => !isSkippedEntry(n));
}

/**
 * Verify a staged copy is complete enough to become authoritative:
 *  - config.yaml parses as a LocalConfig,
 *  - if the source has a team-repo git clone, the staged copy has its `.git`
 *    AND `git rev-parse HEAD` works on it (proves the copy did NOT drop `.git`
 *    — the copyDir-vs-copyRegularTree trap — and the clone is actually usable, not just
 *    present-but-corrupt),
 *  - every migratable top-level entry made it across.
 * Runs on the STAGING copy, before the atomic rename, so any shortfall aborts
 * with the source untouched and the partial staging discarded.
 */
async function verifyStaging(legacyDir: string, staging: string): Promise<void> {
  const stagedConfig = path.join(staging, 'config.yaml');
  const content = await readFileSafe(stagedConfig);

  if (!content) throw new Error(`migration verify: ${stagedConfig} missing after copy`);

  try {
    LocalConfigSchema.parse(parseYaml(content));
  } catch (e) {
    throw new Error(`migration verify: staged config.yaml is invalid (${e instanceof Error ? e.message : String(e)})`, { cause: e });
  }

  const legacyGit = path.join(legacyDir, 'team-repo', '.git');

  if (await pathExists(legacyGit)) {
    const stagedRepo = path.join(staging, 'team-repo');

    if (!(await pathExists(path.join(stagedRepo, '.git')))) {
      throw new Error('migration verify: team-repo/.git missing after copy (clone would be broken)');
    }

    // Smoke-check the clone: a working rev-parse proves the .git is intact, not
    // just present. Catches a partial/corrupt copy that a mere existence check
    // would wave through.
    try {
      const { execFile } = await import('node:child_process');
      const { promisify } = await import('node:util');
      await promisify(execFile)('git', ['rev-parse', 'HEAD'], { cwd: stagedRepo, windowsHide: true });
    } catch (e) {
      throw new Error(
        `migration verify: the staged team-repo clone is not a usable git ` +
          `repository (${e instanceof Error ? e.message : String(e)})`,
        { cause: e },
      );
    }
  }

  const expected = await listMigratableEntries(legacyDir);

  for (const name of expected) {
    if (!(await pathExists(path.join(staging, name)))) {
      throw new Error(`migration verify: ${name} missing after copy`);
    }
  }
}
