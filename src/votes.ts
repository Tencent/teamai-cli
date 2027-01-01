// -*- coding: utf-8 -*-
import { randomUUID } from 'node:crypto';
import path from 'node:path';

import YAML from 'yaml';
import { z } from 'zod';
import { parseYaml } from '@teamai/shared/yaml';

import { UserVotesSchema, UserVotesV2Schema } from './types.js';
import { isJsonObject, type JsonValue } from '@teamai/shared/json';
import type { LocalConfig, PendingVoteSync, UpvoteLedger, UserVotes, UserVotesV2, VoteDelta, VoteEntryV2 } from './types.js';
import type { CreditLine } from './recall-log.js';
import { readFileSafe, writeFileAtomic, ensureDir } from './utils/fs.js';
import { expandHome } from '@teamai/shared/home';
import { log } from '@teamai/shared/log';

/**
 * Run `fn` while holding an exclusive per-file lock, so the read-modify-write in
 * incrementUpvoted is serialized across processes. This matters because the
 * Stop hook's votesSyncHandler and `teamai score write` crediting an adoption
 * verdict (#1391) can both increment the same votes file: without a lock their
 * load→save windows can overlap and one increment would be lost.
 *
 * Reuses the shared acquireLock/releaseLock (update.ts), which records the owner
 * PID and reclaims a stale lock whose owner process is gone — so a crashed
 * detached judge cannot orphan the lock forever. If the lock genuinely cannot be
 * taken within the retry budget (a live peer is mid-write), we SKIP `fn` and log
 * it rather than racing unlocked. Be honest about the consequence: a skipped
 * increment writes NO delta, so it is simply dropped — it does NOT reconcile on
 * the next pull. That is an accepted tradeoff (an upvote is a best-effort
 * statistical signal, and the retry budget makes exhaustion rare) and is far
 * cheaper than the corruption a lost/overlapping write would cause. Returns
 * whether `fn` ran, so callers that care can react. */

/**
 * Result of a locked mutation: whether the lock was held (and `fn` ran) and, when
 * it did, the value `fn` returned. When `acquired` is false the caller MUST treat
 * the mutation as NOT applied (contention/exhaustion) rather than assuming success.
 */
export interface LockedResult<T> {
  acquired: boolean;
  value?: T;
}

export async function withVotesLock<T>(
  votePath: string,
  fn: () => Promise<T>,
): Promise<LockedResult<T>> {
  const { acquireLock, releaseLock } = await import('./update.js');
  const lockPath = `${votePath}.lock`;
  const maxAttempts = 25; // ~2.5s total at 100ms
  let held = false;

  for (let i = 0; i < maxAttempts; i++) {
    if (await acquireLock(lockPath)) { held = true; break; }

    await new Promise((r) => setTimeout(r, 100));
  }

  if (!held) {
    log.debug(`withVotesLock: could not acquire votes lock for ${votePath}; mutation NOT applied`);

    return { acquired: false };
  }

  try {
    const value = await fn();

    return { acquired: true, value };
  } finally {
    await releaseLock(lockPath);
  }
}

const LEDGER_TTL_MS = 24 * 60 * 60 * 1000; // 1 day

/** A votes file that says it is v2, whatever else it holds. */
const DeclaresV2Schema = z.looseObject({ version: z.literal(2) });

/** A copy of the file's upvote ledger, for the caller to prune or extend. */
function readLedger(data: UserVotesV2): UpvoteLedger {
  return { ...data.upvotedSessions };
}

/** Drop ledger entries whose FIRST-seen time is older than the TTL (or with an
 *  unparseable timestamp). Measuring from firstTs — not the last-updated ts —
 *  keeps the per-session dedup window from sliding forever when a long session
 *  keeps refreshing its entry, so a doc can be credited at most once per session
 *  within the window. Returns true when it removed anything, so callers can
 *  avoid a needless rewrite. */
function pruneLedger(ledger: UpvoteLedger, now: number): boolean {
  let changed = false;

  for (const [sid, e] of Object.entries(ledger)) {
    const t = Date.parse(e?.firstTs ?? e?.ts ?? '');

    if (!Number.isFinite(t) || now - t > LEDGER_TTL_MS) { delete ledger[sid]; changed = true; }
  }

  return changed;
}

/**
 * Prune stale entries from the in-file upvote ledger under the lock. Called from
 * the sync path so the ledger is bounded even in the default (judge-off) config
 * where a recall-but-never-adopt session never reaches incrementUpvoted (issue
 * #723 review). Only writes when something was actually pruned.
 */
export async function pruneUpvoteLedger(votePath: string): Promise<void> {
  await withVotesLock(votePath, async () => {
    const data = await loadUserVotes(votePath);
    const ledger = readLedger(data);

    if (Object.keys(ledger).length === 0) return;

    if (!pruneLedger(ledger, Date.now())) return;
    data.upvotedSessions = ledger;
    await saveUserVotes(votePath, data);
  });
}

/**
 * Migrate v1 votes format to v2 dual-counter format.
 */
export function migrateV1ToV2(v1: UserVotes): UserVotesV2 {
  const votes: Record<string, VoteEntryV2> = {};

  for (const [docId, entry] of Object.entries(v1.votes)) {
    votes[docId] = {
      recalled_count: 1,
      upvoted_count: 0,
      last_recalled_at: entry.at,
    };
  }

  return { version: 2, votes, deltas: {} };
}

function emptyUserVotes(): UserVotesV2 {
  return { version: 2, votes: {}, deltas: {} };
}

/**
 * Parse a votes file into the v2 shape. `migrated` is true only for a real v1
 * file, i.e. exactly when a caller that wants the upgrade on disk has to save.
 */
async function parseUserVotes(votePath: string): Promise<{ data: UserVotesV2; migrated: boolean }> {
  const empty = { data: emptyUserVotes(), migrated: false };
  const content = await readFileSafe(votePath);

  if (!content) return empty;

  return parseUserVotesContent(content) ?? empty;
}

/**
 * Parse raw YAML content (never a file) into the v2 shape, or null when it is
 * empty/unparseable. Callers that read the file's content from git (see
 * `readReportsOriginFile`) get the same v1 tolerance and never-write guarantee
 * as {@link readUserVotes}.
 */
function parseUserVotesContent(content: string): { data: UserVotesV2; migrated: boolean } | null {
  let parsed: JsonValue;

  try {
    parsed = parseYaml(content);
  } catch {
    return null;
  }

  // Older stages serialized deltas and pendingSync.deltas as YAML aliases. The
  // parse builds fresh objects, so a writer incrementing the live counters
  // leaves the receipt alone.
  // The version decides the format: a v2 file that does not parse is never migrated as v1, which would reset its counters.
  if (isJsonObject(parsed) && DeclaresV2Schema.safeParse(parsed).success) {
    const v2 = UserVotesV2Schema.safeParse(parsed);

    // Spread over the file's own keys, so a save writes them back in the order they were read.
    return v2.success ? { data: { ...parsed, ...v2.data }, migrated: false } : null;
  }

  const v1 = UserVotesSchema.safeParse(parsed);

  return v1.success ? { data: migrateV1ToV2(v1.data), migrated: true } : null;
}

/**
 * A votes snapshot from raw content, e.g. `git show` of the file on the reports
 * branch's remote-tracking ref. Unparseable content reads as empty, the same
 * fallback `readUserVotes` gives a corrupt file. Never writes.
 */
export function readUserVotesFromContent(content: string): UserVotesV2 {
  return parseUserVotesContent(content)?.data ?? emptyUserVotes();
}

/**
 * Read user votes without ever writing: a v1 file is migrated in memory only.
 *
 * Read-only callers must use this instead of {@link loadUserVotes}, whose
 * migration write turns a scan or a `--dry-run` preview into a rewrite of every
 * v1 votes file it touches (issue #900, C7).
 */
export async function readUserVotes(votePath: string): Promise<UserVotesV2> {
  return (await parseUserVotes(votePath)).data;
}

/**
 * Load user votes from a YAML file, persisting the v1 → v2 upgrade on first read.
 *
 * Only for callers that are about to write anyway (they hold the per-file lock).
 * Anything read-only wants {@link readUserVotes}.
 */
export async function loadUserVotes(votePath: string): Promise<UserVotesV2> {
  const { data, migrated } = await parseUserVotes(votePath);

  if (migrated) await saveUserVotes(votePath, data);

  return data;
}

/**
 * Persist user votes to a YAML file.
 *
 * Uses an atomic temp-file + rename write: this file is mutated by BOTH the
 * foreground Stop handler and the detached background judge (a process that can
 * be killed mid-run when the user closes the IDE or the machine sleeps). A torn
 * plain overwrite would leave truncated YAML, and loadUserVotes falls back to an
 * empty object on any parse error — silently wiping every doc's counts, all
 * pending deltas, and the whole upvote ledger. rename(2) within a filesystem is
 * atomic, so a reader always sees either the old or the new complete file.
 */
export async function saveUserVotes(votePath: string, votes: UserVotesV2): Promise<void> {
  await ensureDir(path.dirname(votePath));
  await writeFileAtomic(votePath, YAML.stringify(votes));
}

/**
 * Increment recalled_count for each docId and record the delta. Serialized under
 * the same per-file lock as upvote/sync so it cannot race those writers. Returns
 * false when the lock could not be taken (mutation NOT applied).
 */
export async function incrementRecalled(votePath: string, docIds: string[]): Promise<boolean> {
  if (docIds.length === 0) return true;

  const { acquired } = await withVotesLock(votePath, async () => {
    const data = await loadUserVotes(votePath);
    const now = new Date().toISOString();

    for (const docId of docIds) {
      if (!data.votes[docId]) {
        data.votes[docId] = { recalled_count: 0, upvoted_count: 0, last_recalled_at: '' };
      }

      data.votes[docId].recalled_count++;
      data.votes[docId].last_recalled_at = now;

      if (!data.deltas[docId]) {
        data.deltas[docId] = { recalled_delta: 0, upvoted_delta: 0 };
      }

      data.deltas[docId].recalled_delta++;
    }

    await saveUserVotes(votePath, data);
  });

  return acquired;
}

/**
 * Increment upvoted_count for each docId and record the delta.
 *
 * Concurrency + idempotency are one atomic step. When `sessionId` is provided,
 * the per-session ledger (persisted INSIDE the votes file) is read AND updated
 * under the same lock as the increment, so:
 *   - the foreground handler and the detached judge cannot double-count a doc
 *     (whoever runs first records it in the ledger; the other sees it credited);
 *   - a doc is credited at most once per session even across repeated Stops;
 *   - the claim never precedes a failed write — if the lock is not taken, nothing
 *     is claimed and nothing is credited, so a later Stop retries cleanly.
 *
 * Returns the doc-ids actually credited by THIS call (the ledger-fresh subset),
 * or `null` when the lock could not be acquired (mutation not applied). Without a
 * sessionId every input doc is credited (manual feedback path).
 */
export async function incrementUpvoted(
  votePath: string,
  docIds: string[],
  sessionId?: string,
): Promise<string[] | null> {
  if (docIds.length === 0) return [];

  const { acquired, value } = await withVotesLock(votePath, async () => {
    const data = await loadUserVotes(votePath);
    const now = new Date().toISOString();
    const nowMs = Date.parse(now);

    // Ledger dedup (only when a session is known).
    let toCredit = docIds;
    let ledger: UpvoteLedger | null = null;

    if (sessionId) {
      ledger = readLedger(data);
      const pruned = pruneLedger(ledger, nowMs);
      const seen = new Set(ledger[sessionId]?.docIds ?? []);
      toCredit = docIds.filter((id) => !seen.has(id));

      if (toCredit.length === 0) {
        // Nothing new to credit. Only rewrite if pruning actually changed the
        // ledger, to avoid a needless write on every repeated Stop.
        if (pruned) {
          data.upvotedSessions = ledger;
          await saveUserVotes(votePath, data);
        }

        return [];
      }
    }

    for (const docId of toCredit) {
      if (!data.votes[docId]) {
        data.votes[docId] = { recalled_count: 0, upvoted_count: 0, last_recalled_at: '' };
      }

      data.votes[docId].upvoted_count++;
      data.votes[docId].last_upvoted_at = now;

      if (!data.deltas[docId]) {
        data.deltas[docId] = { recalled_delta: 0, upvoted_delta: 0 };
      }

      data.deltas[docId].upvoted_delta++;
    }

    if (sessionId && ledger) {
      const existing = ledger[sessionId];
      const prev = new Set(existing?.docIds ?? []);

      for (const id of toCredit) prev.add(id);
      // Preserve firstTs across turns so the TTL measures age from session start.
      ledger[sessionId] = { docIds: [...prev], ts: now, firstTs: existing?.firstTs ?? now };
      data.upvotedSessions = ledger;
    }

    await saveUserVotes(votePath, data);

    return toCredit;
  });

  if (!acquired) return null;

  return value ?? [];
}

/** Move `entry`'s `<counter>_count` and its delta in `data` by `by`, starting the entry when the doc has none. */
function bump(data: UserVotesV2, docId: string, counter: string, by: number): void {
  const entry = data.votes[docId] ?? { recalled_count: 0, upvoted_count: 0, last_recalled_at: '' };
  const delta = data.deltas[docId] ?? { recalled_delta: 0, upvoted_delta: 0 };
  data.votes[docId] = entry;
  data.deltas[docId] = delta;
  entry[`${counter}_count`] = countOf(entry, counter) + by;
  delta[`${counter}_delta`] = CountSchema.parse(delta[`${counter}_delta`]) + by;
}

/**
 * Count one more recalled session for each of `docIds` (#1391): the denominator of the adoption estimator. A doc
 * whose entry has no session count yet starts from its recalls, which is what the ratio read before, so its confidence
 * does not jump at the upgrade; recall counted this session's recall when it ran, so it is among them. The delta
 * carries only the session: the team file starts its own count from its own recalls when the delta merges. The
 * identity is stored with the counter, so retries count each (root session, doc) once. Returns false when the votes
 * file was busy: nothing was counted, and the caller retries.
 */
export async function countRecalledSessions({ votePath, sessionId, docIds }: { votePath: string; sessionId: string; docIds: readonly string[] }): Promise<boolean> {
  if (docIds.length === 0) return true;

  const { acquired } = await withVotesLock(votePath, async () => {
    const data = await loadUserVotes(votePath);
    const counted = new Set(data.recalledSessions?.[sessionId] ?? []);
    const fresh = [...new Set(docIds)].filter((docId) => !counted.has(docId));

    if (fresh.length === 0) return;

    for (const docId of fresh) {
      const recalls = data.votes[docId]?.recalled_session_count === undefined ? data.votes[docId]?.recalled_count : undefined;
      bump(data, docId, 'recalled_session', 1);
      const entry = data.votes[docId];

      if (entry && recalls !== undefined) entry.recalled_session_count = Math.max(1, recalls);
      counted.add(docId);
    }

    data.recalledSessions = { ...data.recalledSessions, [sessionId]: [...counted] };
    await saveUserVotes(votePath, data);
  });

  return acquired;
}

/**
 * Forget the recalled-session and adoption-credit identities of sessions the recall log no longer names. Only lines
 * naming a session yield a count or a credit for it, so the caller passes every session its log names before that
 * log's retention drops lines. A reducer that read lines before an earlier retention has finished by then. Returns
 * false when the votes file was busy: nothing was forgotten.
 */
export async function forgetSessionIdentities({ votePath, named }: { votePath: string; named: ReadonlySet<string> }): Promise<boolean> {
  const { acquired } = await withVotesLock(votePath, async () => {
    const data = await loadUserVotes(votePath);
    const sessions = [...Object.keys(data.recalledSessions ?? {}), ...Object.keys(data.adoptionCredits ?? {})];

    if (sessions.every((session) => named.has(session))) return;
    const keepNamed = (ledger: Record<string, string[]>) => Object.fromEntries(Object.entries(ledger).filter(([session]) => named.has(session)));

    if (data.recalledSessions) data.recalledSessions = keepNamed(data.recalledSessions);

    if (data.adoptionCredits) data.adoptionCredits = keepNamed(data.adoptionCredits);
    await saveUserVotes(votePath, data);
  });

  return acquired;
}

/** A judge's verdict on whether one session adopted a recalled doc (#1391). */
export interface AdoptionVerdict {
  doc: string;
  adopted: boolean;
}

/** The recall journal fields whose effect the votes file deduplicates. */
export type RecallAdoptionCredit = Pick<CreditLine, 'session' | 'doc' | 'source' | 'adopted'>;

/**
 * Credit recall adoption once per root session and doc, keeping the identity with the counters. A judge verdict
 * counts a judged session and, when adopted, a judge upvote within the total. Returns the newly credited inputs,
 * or null when the votes file was busy and nothing was credited.
 */
export async function creditRecallAdoptions({ votePath, credits }: { votePath: string; credits: readonly RecallAdoptionCredit[] }): Promise<RecallAdoptionCredit[] | null> {
  if (credits.length === 0) return [];

  const { acquired, value } = await withVotesLock(votePath, async () => {
    const data = await loadUserVotes(votePath);
    const now = new Date().toISOString();
    const ledger = { ...data.adoptionCredits };
    const fresh: RecallAdoptionCredit[] = [];

    for (const credit of credits) {
      const { doc, adopted, session, source } = credit;
      const seen = new Set(ledger[session] ?? []);

      if (seen.has(doc)) continue;
      seen.add(doc);
      ledger[session] = [...seen];
      fresh.push(credit);

      if (source === 'judge') bump(data, doc, 'judged', 1);

      if (adopted) {
        bump(data, doc, 'upvoted', 1);

        if (source === 'judge') bump(data, doc, 'judge_upvoted', 1);

        const entry = data.votes[doc];

        if (entry) entry.last_upvoted_at = now;
      }
    }

    if (fresh.length === 0) return [];
    data.adoptionCredits = ledger;
    await saveUserVotes(votePath, data);

    return fresh;
  });

  return acquired ? value ?? [] : null;
}

/**
 * Merge local deltas into a remote votes snapshot.
 * Returns merged result with empty deltas.
 *
 * Scope note: this is a delta-merge, not a full-snapshot consistency sweep.
 * The zeroed-counter timestamp cleanup below only runs for docs that appear
 * in `local.deltas` — pure-remote docs with no local delta are copied as-is
 * and are NOT re-validated. Callers needing a full consistency pass must run
 * it separately; do not assume mergeDeltas sanitizes the entire result.
 */
export function mergeDeltas(local: UserVotesV2, remote: UserVotesV2): UserVotesV2 {
  const votes: Record<string, VoteEntryV2> = {};

  for (const [docId, entry] of Object.entries(remote.votes)) {
    votes[docId] = { ...entry };
  }

  for (const [docId, delta] of Object.entries(local.deltas)) {
    const merged = votes[docId] ?? { recalled_count: 0, upvoted_count: 0, last_recalled_at: '' };
    votes[docId] = merged;

    // An entry with no session count reads its recalls as sessions; the delta's sessions come after them.
    if (merged.recalled_session_count === undefined && CountSchema.parse(delta.recalled_session_delta) !== 0) merged.recalled_session_count = merged.recalled_count;

    for (const [counter, moved] of deltaMoves(delta)) merged[`${counter}_count`] = Math.max(0, countOf(merged, counter) + moved);

    const localEntry = local.votes[docId];

    if (localEntry) {
      if (localEntry.last_recalled_at > (merged.last_recalled_at ?? '')) {
        merged.last_recalled_at = localEntry.last_recalled_at;
      }

      if (
        localEntry.last_upvoted_at !== undefined &&
        localEntry.last_upvoted_at > (merged.last_upvoted_at ?? '')
      ) {
        merged.last_upvoted_at = localEntry.last_upvoted_at;
      }
    }

    // Consistency constraint: a zeroed counter must not retain a timestamp.
    if (merged.recalled_count === 0) {
      merged.last_recalled_at = '';
    }

    if (merged.upvoted_count === 0) {
      delete merged.last_upvoted_at;
    }
  }

  return { version: 2, votes, deltas: {} };
}

/** A count a delta or an entry holds: a finite number, else 0. */
const CountSchema = z.number().finite().catch(0);

/** The counters `delta` moves, by name (`judged` for `judged_delta`), and by how much; a zero move is left out. */
function deltaMoves(delta: VoteDelta): Array<[string, number]> {
  return Object.entries(delta).flatMap(([key, value]): Array<[string, number]> => {
    const moved = CountSchema.parse(value);

    return key.endsWith('_delta') && moved !== 0 ? [[key.slice(0, -'_delta'.length), moved]] : [];
  });
}

/** The `<counter>_count` of `entry`, 0 when it has none. */
function countOf(entry: VoteEntryV2, counter: string): number {
  return CountSchema.parse(entry[`${counter}_count`]);
}

/** True when the local votes file still has deltas not yet synced to the team repo. */
export async function hasPendingVoteDeltas(localVotesDir: string, username: string): Promise<boolean> {
  const local = await readUserVotes(path.join(localVotesDir, `${username}.yaml`));

  return Object.keys(local.deltas).length > 0;
}

/**
 * The local deltas that `current` still owes after `synced` was delivered:
 * per-doc counters with the delivered amounts subtracted, keeping any nonzero
 * remainder (a delta added after the snapshot, or adjusted by a downvote).
 */
function remainingDeltasAfter(
  current: UserVotesV2['deltas'],
  synced: UserVotesV2['deltas'],
): UserVotesV2['deltas'] {
  const remainingDeltas: UserVotesV2['deltas'] = {};

  for (const [docId, delta] of Object.entries(current)) {
    const delivered = new Map(deltaMoves(synced[docId] ?? { recalled_delta: 0, upvoted_delta: 0 }));

    const left = deltaMoves(delta).flatMap(([counter, moved]): Array<[string, number]> => {
      const remaining = moved - (delivered.get(counter) ?? 0);

      return remaining === 0 ? [] : [[`${counter}_delta`, remaining]];
    });

    // A counter only the delivered set moved, such as one a downvote took back, is owed back too.
    for (const [counter, moved] of delivered) {
      if (!deltaMoves(delta).some(([name]) => name === counter)) left.push([`${counter}_delta`, -moved]);
    }

    if (left.length > 0) remainingDeltas[docId] = { recalled_delta: 0, upvoted_delta: 0, ...Object.fromEntries(left) };
  }

  return remainingDeltas;
}

/**
 * Sync local vote deltas to the team repo votes file for a given user.
 * Returns true if sync was performed, false if deltas were empty.
 */
export async function syncVotesToTeam(
  repoPath: string,
  username: string,
  localVotesDir: string,
): Promise<boolean> {
  const localVotePath = path.join(localVotesDir, `${username}.yaml`);
  const remoteVotePath = path.join(repoPath, 'votes', `${username}.yaml`);

  // The entire snapshot → remote-write → local-clear runs UNDER ONE lock hold.
  // Releasing between snapshot and clear (the earlier design) let a concurrent
  // sync apply the same snapshot twice and re-write the remote; holding the lock
  // across the whole critical section makes the sync atomic w.r.t. other vote
  // writers on this machine. The remote write sits inside the hold too, so a
  // second sync cannot start until this one has cleared its synced deltas.
  const { acquired, value } = await withVotesLock(localVotePath, async () => {
    const local = await loadUserVotes(localVotePath);

    if (Object.keys(local.deltas).length === 0) return false;

    const syncedDeltas = local.deltas;
    const remote = await loadUserVotes(remoteVotePath);
    const merged = mergeDeltas(local, remote);
    await saveUserVotes(remoteVotePath, merged);

    // Clear ONLY the deltas we just synced. A concurrent incrementUpvoted cannot
    // interleave (we hold the lock), but this subtraction is still the correct
    // shape and keeps the local running tally (`local.votes`) intact.
    await saveUserVotes(localVotePath, {
      ...local,
      deltas: remainingDeltasAfter(local.deltas, syncedDeltas),
    });

    return true;
  });

  // Lock not taken → nothing synced; the deltas remain for the next attempt.
  if (!acquired) return false;

  return value ?? false;
}

/** The delta set a {@link stageVotesMerge} wrote into the worktree. */
export interface StagedVotes {
  syncedDeltas: UserVotesV2['deltas'];
}

/** How many recent delivery ids the remote file keeps. */
const MAX_DELIVERED_SYNC_IDS = 10;

/** The same votes snapshot with the delivery record set (or removed). */
function withPendingSync(data: UserVotesV2, pendingSync: PendingVoteSync | undefined): UserVotesV2 {
  const { pendingSync: _previous, ...rest } = data;

  return pendingSync ? { ...rest, pendingSync } : rest;
}

/** Confirmed team votes plus this scope's undelivered deltas, for index builds.
 * Never reads staged worktree counts or changes delivery/cleanup state. */
export async function readIndexVoteFiles(config: LocalConfig): Promise<Array<{ path: string; content: string }>> {
  const { getVotesDir, REPORTS_BRANCH } = await import('./types.js');
  const localPath = path.join(getVotesDir(config), `${config.username}.yaml`);
  const { acquireLock, releaseLock } = await import('./update.js');
  const { pathExists } = await import('./utils/fs.js');
  const { createGit } = await import('./utils/git.js');

  const votesDir = config.repo.kind === 'http' ? undefined
    : await (await import('./utils/reports-branch.js')).indexableVotesDir(config);

  const git = votesDir && await pathExists(path.dirname(votesDir)) ? createGit(path.dirname(votesDir)) : undefined;
  let local: UserVotesV2 | undefined;
  let ref: string | undefined;
  // Capture local deltas and the confirmed ref together. Blob reads below use
  // this immutable commit, without holding the writer's lock for every member.
  const held = await pathExists(localPath) && await acquireLock(`${localPath}.lock`);

  try {
    ref = await git?.revparse(['--verify', `refs/remotes/origin/${REPORTS_BRANCH}^{commit}`]).then(r => r.trim()).catch(() => undefined);

    if (held) local = await readUserVotes(localPath);
  } finally {
    if (held) await releaseLock(`${localPath}.lock`);
  }

  const files = new Map<string, { path: string; content: string }>();

  if (git && ref && votesDir) {
    const names = await git.raw(['ls-tree', '-r', '--name-only', '-z', ref, '--', 'votes/']);

    for (const name of names.split('\0')) {
      if (/^votes\/[^/]+\.ya?ml$/.test(name)) {
        files.set(path.basename(name), { path: path.join(path.dirname(votesDir), name), content: await git.raw(['show', `${ref}:${name}`]) });
      }
    }
  }

  if (local) {
    const filename = `${config.username}.yaml`;
    const source = files.get(filename);
    const base = readUserVotesFromContent(source?.content ?? '');
    const pending = local.pendingSync;

    const deltas = pending && (base.deliveredSyncIds ?? []).includes(pending.syncId)
      ? remainingDeltasAfter(local.deltas, pending.deltas) : local.deltas;

    if (Object.keys(deltas).length > 0) {
      const merged = mergeDeltas({ ...local, deltas }, base);
      // Indexing must not migrate unrelated v1 entries from their legacy score
      // of 1 to the v2 recall weight of 0.3. Delivery migration stays unchanged.
      const parsed = parseUserVotesContent(source?.content ?? '');

      if (parsed?.migrated && source) {
        const legacy = UserVotesSchema.parse(parseYaml(source.content));

        for (const id of Object.keys(deltas)) delete legacy.votes[id];

        for (const id of Object.keys(merged.votes)) {
          if (!(id in deltas)) delete merged.votes[id];
        }

        files.set(filename, { ...source, content: YAML.stringify(legacy) });
        files.set(`${filename}:local`, { path: localPath, content: YAML.stringify(merged) });
      } else if (source && !parsed) {
        // Keep the corrupt source so aggregation reports its filename.
        files.set(`${filename}:local`, { path: localPath, content: YAML.stringify(merged) });
      } else {
        files.set(filename, { path: source?.path ?? localPath, content: YAML.stringify(merged) });
      }
    }
  }

  return [...files.values()];
}

/**
 * Merge local vote deltas into the reports worktree WITHOUT clearing them
 * locally. The push follows after the write callback returns, and the deltas
 * are dropped only by {@link confirmVotesSynced} once that push is confirmed —
 * clearing before the push (the `syncVotesToTeam` shape) loses the sync
 * trigger forever when the push fails or the process dies first (#1027).
 *
 * `confirmedRemote` is the merge base: the file's content on the reports
 * branch's remote-tracking ref — the last state ORIGIN confirmed — never the
 * worktree copy, which may already hold this machine's own merged-but-unpushed
 * result. Basing on origin makes a retry idempotent when the previous push
 * never landed: the deltas re-merge onto the same origin snapshot instead of
 * being added on top of themselves. `null` (the branch or the file is not on
 * origin yet) reads as an empty base, which is correct because then the
 * worktree can only hold this machine's own staging.
 *
 * A push that LANDED but was never confirmed (the process died between the
 * push and the clear, or the clear's lock was exhausted) would otherwise
 * double-count the same deltas on the retry. Each stage therefore stamps its
 * merge with a unique delivery id, carried in the remote file's
 * `deliveredSyncIds` list, and records it in a local {@link PendingVoteSync}
 * before the push runs. A later stage that finds the id on origin recognizes
 * delivery and only subtracts — never re-adds. Counter equality could not
 * prove that: another checkout of the same user publishing identical
 * increments would fake it and drop undelivered deltas; a random per-stage id
 * cannot be faked by anyone but this stage's own landed push. A missing id
 * means the push never landed (or cannot be proven landed), so the deltas
 * re-merge onto origin, accepting a double-count only when our landed push was
 * superseded by a same-user checkout that rewrote the list without our id.
 *
 * Returns null when there was nothing to stage (no deltas) or the votes lock
 * could not be taken; the deltas then simply stay pending.
 */
export async function stageVotesMerge(
  repoPath: string,
  username: string,
  localVotesDir: string,
  confirmedRemote: UserVotesV2 | null,
): Promise<StagedVotes | null> {
  const localVotePath = path.join(localVotesDir, `${username}.yaml`);
  const remoteVotePath = path.join(repoPath, 'votes', `${username}.yaml`);

  const { acquired, value } = await withVotesLock(localVotePath, async () => {
    let local = await loadUserVotes(localVotePath);
    const base = confirmedRemote ?? emptyUserVotes();

    // A previous stage may have been delivered without its confirmation: the
    // push landed and the process died (or the clear's lock was exhausted)
    // before the local deltas went. The remote file's deliveredSyncIds holding
    // that stage's id proves delivery — subtract the staged set now instead of
    // re-adding it on top of itself. A missing id means the push never landed
    // (or cannot be proven landed): the record is superseded and the deltas
    // re-merge below, idempotently.
    const pending = local.pendingSync;

    if (pending) {
      const delivered = (base.deliveredSyncIds ?? []).includes(pending.syncId);
      local = withPendingSync(
        { ...local, deltas: delivered ? remainingDeltasAfter(local.deltas, pending.deltas) : local.deltas },
        undefined,
      );
      await saveUserVotes(localVotePath, local);
    }

    const syncedDeltas = local.deltas;

    if (Object.keys(syncedDeltas).length === 0) return null;

    // Stamp the merge with a fresh delivery id, carried on the branch: any
    // later reader — including this machine's own retry — can tell this stage's
    // landed push from every other writer's by membership alone.
    const syncId = randomUUID();

    const merged: UserVotesV2 & { deliveredSyncIds: string[] } = {
      ...mergeDeltas(local, base),
      deliveredSyncIds: [...(base.deliveredSyncIds ?? []), syncId].slice(-MAX_DELIVERED_SYNC_IDS),
    };

    await saveUserVotes(remoteVotePath, merged);
    // Keep the historical snapshot independent: YAML aliases would otherwise
    // let a later increment mutate both live deltas and pendingSync.deltas.
    // Persist the delivery record in the same locked write-path, before the
    // push runs: whatever happens to the process afterwards, the next stage can
    // tell a landed push from a failed one.
    await saveUserVotes(localVotePath, withPendingSync(local, { syncId, deltas: structuredClone(syncedDeltas) }));

    return { syncedDeltas } satisfies StagedVotes;
  });

  if (!acquired) return null;

  return value ?? null;
}

/**
 * Clear the deltas {@link stageVotesMerge} wrote once their publish is
 * confirmed (published, or the exact content already on origin). Call this via
 * the write callback's `onDelivered`, so it runs under the branch lock: a
 * concurrent sync then cannot stage the same deltas between this publish and
 * this clear. The votes lock IS released while the push is in flight, so
 * deltas added in that window are kept — only the staged set is subtracted.
 */
export async function confirmVotesSynced(
  localVotePath: string,
  syncedDeltas: UserVotesV2['deltas'],
): Promise<void> {
  await withVotesLock(localVotePath, async () => {
    const local = await loadUserVotes(localVotePath);
    await saveUserVotes(localVotePath, withPendingSync({
      ...local,
      deltas: remainingDeltasAfter(local.deltas, syncedDeltas),
    }, undefined));
  });
}

/**
 * Record manual feedback for a recalled document.
 */
export async function recallFeedback(opts: { positive?: string; negative?: string; dryRun?: boolean }): Promise<void> {
  if (Boolean(opts.positive) === Boolean(opts.negative)) {
    log.error('Specify exactly one of --positive <docId> or --negative <docId>.');
    process.exitCode = 1;

    return;
  }

  const { resolveConfigForDir, findUnreadableProjectConfig, throwMissingOrInvalid, BROKEN_CONFIG_ADVICE } = await import('./config.js');
  // The votes of the cwd's scope (#787). An unreadable project config falls
  // back to no other scope: the feedback would reach that scope's team.
  const loadOptions = { dryRun: opts.dryRun };
  const localConfig = await resolveConfigForDir(undefined, undefined, loadOptions);

  if (!localConfig) {
    const unreadable = await findUnreadableProjectConfig(undefined, loadOptions);
    let reason: string;

    if (unreadable) {
      const { firstLine } = await import('./skill-content.js');
      reason = `${firstLine(unreadable)}. ${BROKEN_CONFIG_ADVICE}`;
    } else {
      // No user config, or one that cannot be read: say which.
      const { getUserConfigPath } = await import('./types.js');
      reason = await throwMissingOrInvalid(expandHome(getUserConfigPath()))
        .catch((cause: unknown) => cause instanceof Error ? cause.message : String(cause));
    }

    log.error(`No feedback recorded: ${reason}`);
    process.exitCode = 1;

    return;
  }

  if (opts.dryRun && (opts.positive || opts.negative)) {
    const polarity = opts.positive ? 'positive' : 'negative';
    log.info(`[dry-run] Would submit ${polarity} feedback for: ${opts.positive || opts.negative}`);

    return;
  }

  const { getVotesDir } = await import('./types.js');
  const votePath = path.join(getVotesDir(localConfig), `${localConfig.username}.yaml`);

  if (opts.positive) {
    // No sessionId → credit unconditionally. Report honestly: only claim
    // "Upvoted" when the locked write actually landed (null = contention).
    const credited = await incrementUpvoted(votePath, [opts.positive]);

    if (credited === null) {
      log.warn(`Could not record upvote for ${opts.positive}: votes file is busy, try again`);
      process.exitCode = 1;
    } else {
      log.success(`Upvoted: ${opts.positive}`);
    }

    return;
  }

  if (opts.negative) {
    // Not another repository's reports checkout (#808): those votes are that team's.
    const { indexableVotesDir } = await import('./utils/reports-branch.js');
    const teamVotesDir = await indexableVotesDir(localConfig);

    // Serialize under the same per-file lock as upvote/sync so a manual
    // downvote cannot race the detached judge or a sync clearing deltas.
    const { acquired, value } = await withVotesLock(votePath, async () => {
      const data = await loadUserVotes(votePath);

      // The scope's own file starts empty on upgrade (#787), so the upvotes its
      // team already holds count too: that file plus the deltas not yet pushed.
      const team: UserVotesV2 = teamVotesDir === undefined
        ? { version: 2, votes: {}, deltas: {} }
        : await readUserVotes(path.join(teamVotesDir, `${localConfig.username}.yaml`));

      const teamEntry = team.votes[opts.negative!];
      const known = data.votes[opts.negative!] ?? teamEntry;

      if (!known) return 'missing' as const;

      const entry: VoteEntryV2 = {
        ...known,
        upvoted_count: Math.max(
          data.votes[opts.negative!]?.upvoted_count ?? 0,
          (teamEntry?.upvoted_count ?? 0) + (data.deltas[opts.negative!]?.upvoted_delta ?? 0),
        ),
      };

      if (entry.upvoted_count <= 0) return 'none' as const;

      const existingDelta = data.deltas[opts.negative!] ?? { recalled_delta: 0, upvoted_delta: 0 };
      const decrementedCount = entry.upvoted_count - 1;
      const updatedEntry: VoteEntryV2 = { ...entry, upvoted_count: decrementedCount };

      if (decrementedCount === 0) delete updatedEntry.last_upvoted_at;

      const updated: UserVotesV2 = {
        ...data,
        votes: { ...data.votes, [opts.negative!]: updatedEntry },
        deltas: { ...data.deltas, [opts.negative!]: { ...existingDelta, upvoted_delta: existingDelta.upvoted_delta - 1 } },
      };

      await saveUserVotes(votePath, updated);

      return 'ok' as const;
    });

    if (!acquired) {
      log.warn(`Could not record negative signal for ${opts.negative}: votes file is busy, try again`);
      process.exitCode = 1;
    } else if (value === 'missing') {
      log.warn(`Document not found in votes: ${opts.negative}`);
    } else if (value === 'none') {
      log.warn(`No upvotes to decrement for: ${opts.negative}`);
    } else {
      log.success(`Negative signal recorded for: ${opts.negative}`);
    }

    return;
  }

}
