// -*- coding: utf-8 -*-
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import YAML from 'yaml';

import {
  migrateV1ToV2,
  loadUserVotes,
  readUserVotes,
  saveUserVotes,
  incrementRecalled,
  incrementUpvoted,
  mergeDeltas,
  syncVotesToTeam,
  recallFeedback,
  hasPendingVoteDeltas,
  pruneUpvoteLedger,
  readUserVotesFromContent,
  stageVotesMerge,
  confirmVotesSynced,
  creditRecallAdoptions,
  countRecalledSessions,
} from '../votes.js';
import type { UserVotes, UserVotesV2 } from '../types.js';

let tmpDir: string;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'teamai-votes-test-'));
  process.env.HOME = tmpDir;
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('migrateV1ToV2', () => {
  it('converts v1 entries to v2 with recalled_count=1', () => {
    const v1: UserVotes = {
      votes: {
        'doc-a': { at: '2026-06-01T00:00:00Z' },
        'doc-b': { at: '2026-06-02T00:00:00Z' },
      },
    };
    const v2 = migrateV1ToV2(v1);

    expect(v2.version).toBe(2);
    expect(v2.votes['doc-a'].recalled_count).toBe(1);
    expect(v2.votes['doc-a'].upvoted_count).toBe(0);
    expect(v2.votes['doc-a'].last_recalled_at).toBe('2026-06-01T00:00:00Z');
    expect(v2.votes['doc-b'].recalled_count).toBe(1);
    expect(v2.deltas).toEqual({});
  });

  it('handles empty v1', () => {
    const v2 = migrateV1ToV2({ votes: {} });
    expect(v2.version).toBe(2);
    expect(Object.keys(v2.votes)).toHaveLength(0);
  });
});

describe('loadUserVotes', () => {
  it('returns empty v2 for non-existent file', async () => {
    const result = await loadUserVotes(path.join(tmpDir, 'nonexistent.yaml'));
    expect(result.version).toBe(2);
    expect(Object.keys(result.votes)).toHaveLength(0);
  });

  it('keeps a v2 file whose one delta a hand edit nulled, instead of migrating it as v1', async () => {
    const filePath = path.join(tmpDir, 'user.yaml');
    fs.writeFileSync(filePath, [
      'version: 2',
      'votes:',
      '  doc-a:',
      '    recalled_count: 40',
      '    upvoted_count: 7',
      '    last_recalled_at: "2026-06-01T00:00:00Z"',
      'deltas:',
      '  doc-a:',
      '    recalled_delta: 3',
      '    upvoted_delta: 1',
      '  doc-b: null',
      '',
    ].join('\n'));

    const result = await loadUserVotes(filePath);

    expect(result.votes['doc-a']).toMatchObject({ recalled_count: 40, upvoted_count: 7 });
    expect(result.deltas).toEqual({ 'doc-a': { recalled_delta: 3, upvoted_delta: 1 } });
  });

  it.each(['deltas:', 'deltas: null'])('keeps the counters of a v2 file whose table a hand edit emptied (%s)', async (deltas) => {
    const filePath = path.join(tmpDir, 'user.yaml');
    fs.writeFileSync(filePath, [
      'version: 2',
      'votes:',
      '  doc-a:',
      '    recalled_count: 40',
      '    upvoted_count: 7',
      '    last_recalled_at: "2026-06-01T00:00:00Z"',
      deltas,
      '',
    ].join('\n'));

    const result = await loadUserVotes(filePath);

    expect(result.votes['doc-a']).toMatchObject({ recalled_count: 40, upvoted_count: 7 });
    expect(result.deltas).toEqual({});
  });

  it('saves a v2 file with its keys in the order they were read', async () => {
    const filePath = path.join(tmpDir, 'user.yaml');
    // A stage adds pendingSync to a file with no ledger; a later upvote appends upvotedSessions.
    const content = [
      'version: 2',
      'votes: {}',
      'deltas: {}',
      'pendingSync:',
      '  syncId: sync-1',
      '  deltas: {}',
      'upvotedSessions:',
      '  session-1:',
      '    docIds:',
      '      - doc-a',
      '    ts: 2026-06-01T00:00:00Z',
      '    firstTs: 2026-06-01T00:00:00Z',
      '',
    ].join('\n');
    fs.writeFileSync(filePath, content);

    await saveUserVotes(filePath, await loadUserVotes(filePath));

    expect(fs.readFileSync(filePath, 'utf8')).toBe(content);
  });

  it('auto-migrates v1 file on read', async () => {
    const v1: UserVotes = { votes: { 'doc-x': { at: '2026-06-01T00:00:00Z' } } };
    const filePath = path.join(tmpDir, 'user.yaml');
    fs.writeFileSync(filePath, YAML.stringify(v1));

    const result = await loadUserVotes(filePath);
    expect(result.version).toBe(2);
    expect(result.votes['doc-x'].recalled_count).toBe(1);

    // Verify file was rewritten as v2
    const onDisk = YAML.parse(fs.readFileSync(filePath, 'utf-8'));
    expect(onDisk.version).toBe(2);
  });

  it('reads v2 file directly', async () => {
    const v2: UserVotesV2 = {
      version: 2,
      votes: { 'doc-y': { recalled_count: 3, upvoted_count: 1, last_recalled_at: '2026-06-01T00:00:00Z' } },
      deltas: { 'doc-y': { recalled_delta: 1, upvoted_delta: 0 } },
    };
    const filePath = path.join(tmpDir, 'user.yaml');
    fs.writeFileSync(filePath, YAML.stringify(v2));

    const result = await loadUserVotes(filePath);
    expect(result.votes['doc-y'].recalled_count).toBe(3);
    expect(result.deltas['doc-y'].recalled_delta).toBe(1);
  });

  it('recovers from corrupt YAML', async () => {
    const filePath = path.join(tmpDir, 'user.yaml');
    fs.writeFileSync(filePath, '{{{{ not yaml }}}}');

    const result = await loadUserVotes(filePath);
    expect(result.version).toBe(2);
    expect(Object.keys(result.votes)).toHaveLength(0);
  });
});

describe('readUserVotes', () => {
  it('migrates a v1 file in memory and leaves it untouched on disk', async () => {
    const v1: UserVotes = { votes: { 'doc-x': { at: '2026-06-01T00:00:00Z' } } };
    const filePath = path.join(tmpDir, 'user.yaml');
    fs.writeFileSync(filePath, YAML.stringify(v1));
    const before = fs.readFileSync(filePath, 'utf-8');

    const result = await readUserVotes(filePath);
    expect(result.version).toBe(2);
    expect(result.votes['doc-x'].recalled_count).toBe(1);
    expect(fs.readFileSync(filePath, 'utf-8')).toBe(before);
  });

  it('reads a v2 file the same way loadUserVotes does', async () => {
    const v2: UserVotesV2 = {
      version: 2,
      votes: { 'doc-y': { recalled_count: 3, upvoted_count: 1, last_recalled_at: '2026-06-01T00:00:00Z' } },
      deltas: { 'doc-y': { recalled_delta: 1, upvoted_delta: 0 } },
    };
    const filePath = path.join(tmpDir, 'user.yaml');
    fs.writeFileSync(filePath, YAML.stringify(v2));

    expect(await readUserVotes(filePath)).toEqual(await loadUserVotes(filePath));
  });

  it('returns empty v2 for a missing or corrupt file, creating nothing', async () => {
    const missing = path.join(tmpDir, 'nonexistent.yaml');
    expect((await readUserVotes(missing)).version).toBe(2);
    expect(fs.existsSync(missing)).toBe(false);

    const corrupt = path.join(tmpDir, 'corrupt.yaml');
    fs.writeFileSync(corrupt, '{{{{ not yaml }}}}');
    expect(Object.keys((await readUserVotes(corrupt)).votes)).toHaveLength(0);
    expect(fs.readFileSync(corrupt, 'utf-8')).toBe('{{{{ not yaml }}}}');
  });
});

describe('hasPendingVoteDeltas', () => {
  it('is false when there is no votes file', async () => {
    expect(await hasPendingVoteDeltas(tmpDir, 'alice')).toBe(false);
  });

  it('is true only when the local file still holds deltas', async () => {
    const filePath = path.join(tmpDir, 'alice.yaml');
    await saveUserVotes(filePath, {
      version: 2,
      votes: { 'doc-a': { recalled_count: 1, upvoted_count: 0, last_recalled_at: '2026-06-01T00:00:00Z' } },
      deltas: { 'doc-a': { recalled_delta: 1, upvoted_delta: 0 } },
    });
    expect(await hasPendingVoteDeltas(tmpDir, 'alice')).toBe(true);

    await saveUserVotes(filePath, {
      version: 2,
      votes: { 'doc-a': { recalled_count: 1, upvoted_count: 0, last_recalled_at: '2026-06-01T00:00:00Z' } },
      deltas: {},
    });
    expect(await hasPendingVoteDeltas(tmpDir, 'alice')).toBe(false);
  });

  // It runs from the Stop hook and team push without the votes lock, so a
  // migration write here could overwrite a vote a locked writer just saved (#972).
  it('reads a v1 file without rewriting it', async () => {
    const filePath = path.join(tmpDir, 'alice.yaml');
    const v1 = YAML.stringify({ votes: { 'doc-a': { at: '2026-06-01T00:00:00Z' } } } satisfies UserVotes);
    fs.writeFileSync(filePath, v1);

    expect(await hasPendingVoteDeltas(tmpDir, 'alice')).toBe(false);
    expect(fs.readFileSync(filePath, 'utf-8')).toBe(v1);
  });

  // Control: the locked writers still persist the upgrade.
  it('control: a locked writer still upgrades the v1 file it touches', async () => {
    const filePath = path.join(tmpDir, 'alice.yaml');
    fs.writeFileSync(filePath, YAML.stringify({ votes: { 'doc-a': { at: '2026-06-01T00:00:00Z' } } } satisfies UserVotes));

    await incrementRecalled(filePath, ['doc-b']);

    expect(YAML.parse(fs.readFileSync(filePath, 'utf-8')).version).toBe(2);
    expect(await hasPendingVoteDeltas(tmpDir, 'alice')).toBe(true);
  });
});

describe('incrementRecalled', () => {
  it('creates new entry and records delta', async () => {
    const filePath = path.join(tmpDir, 'user.yaml');
    await incrementRecalled(filePath, ['doc-a', 'doc-b']);

    const data = YAML.parse(fs.readFileSync(filePath, 'utf-8')) as UserVotesV2;
    expect(data.votes['doc-a'].recalled_count).toBe(1);
    expect(data.votes['doc-b'].recalled_count).toBe(1);
    expect(data.deltas['doc-a'].recalled_delta).toBe(1);
    expect(data.deltas['doc-b'].recalled_delta).toBe(1);
  });

  it('accumulates on repeated calls', async () => {
    const filePath = path.join(tmpDir, 'user.yaml');
    await incrementRecalled(filePath, ['doc-a']);
    await incrementRecalled(filePath, ['doc-a']);
    await incrementRecalled(filePath, ['doc-a']);

    const data = YAML.parse(fs.readFileSync(filePath, 'utf-8')) as UserVotesV2;
    expect(data.votes['doc-a'].recalled_count).toBe(3);
    expect(data.deltas['doc-a'].recalled_delta).toBe(3);
  });

  it('does nothing for empty docIds', async () => {
    const filePath = path.join(tmpDir, 'user.yaml');
    await incrementRecalled(filePath, []);
    expect(fs.existsSync(filePath)).toBe(false);
  });
});

describe('incrementUpvoted', () => {
  it('increments upvoted_count and records delta', async () => {
    const filePath = path.join(tmpDir, 'user.yaml');
    await incrementRecalled(filePath, ['doc-a']);
    await incrementUpvoted(filePath, ['doc-a']);

    const data = YAML.parse(fs.readFileSync(filePath, 'utf-8')) as UserVotesV2;
    expect(data.votes['doc-a'].recalled_count).toBe(1);
    expect(data.votes['doc-a'].upvoted_count).toBe(1);
    expect(data.votes['doc-a'].last_upvoted_at).toBeTruthy();
    expect(data.deltas['doc-a'].upvoted_delta).toBe(1);
  });

  it('does not lose increments under concurrent writers (lock)', async () => {
    // Simulates the foreground votesSyncHandler and the detached judge handler
    // incrementing the same votes file at the same time (issue #723).
    const filePath = path.join(tmpDir, 'user.yaml');
    await Promise.all(
      Array.from({ length: 10 }, () => incrementUpvoted(filePath, ['doc-a'])),
    );
    const data = YAML.parse(fs.readFileSync(filePath, 'utf-8')) as UserVotesV2;
    expect(data.votes['doc-a'].upvoted_count).toBe(10);
    expect(data.deltas['doc-a'].upvoted_delta).toBe(10);
  });

  it('returns the credited docs, or [] when nothing new', async () => {
    const filePath = path.join(tmpDir, 'user.yaml');
    expect(await incrementUpvoted(filePath, ['doc-a', 'doc-b'])).toEqual(['doc-a', 'doc-b']);
  });

  // ── per-session ledger dedup (atomic, in the votes file under the lock) ──

  it('with a sessionId, credits a doc at most once per session', async () => {
    const filePath = path.join(tmpDir, 'user.yaml');
    // First Stop credits both.
    expect((await incrementUpvoted(filePath, ['doc-a', 'doc-b'], 's1'))!.sort()).toEqual(['doc-a', 'doc-b']);
    // Repeat Stop, same adoption → nothing new.
    expect(await incrementUpvoted(filePath, ['doc-a', 'doc-b'], 's1')).toEqual([]);
    const data = YAML.parse(fs.readFileSync(filePath, 'utf-8')) as UserVotesV2;
    expect(data.votes['doc-a'].upvoted_count).toBe(1);
    expect(data.votes['doc-b'].upvoted_count).toBe(1);
  });

  it('credits only newly-adopted docs on a later turn of the same session', async () => {
    const filePath = path.join(tmpDir, 'user.yaml');
    expect(await incrementUpvoted(filePath, ['doc-a'], 's2')).toEqual(['doc-a']);
    // Later turn adopts doc-b too; doc-a already credited.
    expect(await incrementUpvoted(filePath, ['doc-a', 'doc-b'], 's2')).toEqual(['doc-b']);
    const data = YAML.parse(fs.readFileSync(filePath, 'utf-8')) as UserVotesV2;
    expect(data.votes['doc-a'].upvoted_count).toBe(1);
    expect(data.votes['doc-b'].upvoted_count).toBe(1);
  });

  it('shares one ledger across foreground + judge so a doc is not double-counted', async () => {
    const filePath = path.join(tmpDir, 'user.yaml');
    // Judge credits doc-a first (same session id).
    expect(await incrementUpvoted(filePath, ['doc-a'], 's3')).toEqual(['doc-a']);
    // Foreground later sees the agent open doc-a → must NOT count it again.
    expect(await incrementUpvoted(filePath, ['doc-a'], 's3')).toEqual([]);
    const data = YAML.parse(fs.readFileSync(filePath, 'utf-8')) as UserVotesV2;
    expect(data.votes['doc-a'].upvoted_count).toBe(1);
  });

  it('tracks sessions independently', async () => {
    const filePath = path.join(tmpDir, 'user.yaml');
    expect(await incrementUpvoted(filePath, ['doc-a'], 'sA')).toEqual(['doc-a']);
    // Different session credits it again (its own ledger).
    expect(await incrementUpvoted(filePath, ['doc-a'], 'sB')).toEqual(['doc-a']);
    const data = YAML.parse(fs.readFileSync(filePath, 'utf-8')) as UserVotesV2;
    expect(data.votes['doc-a'].upvoted_count).toBe(2);
  });

  it('tolerates a corrupted ledger entry (non-array docIds) without crashing', async () => {
    const filePath = path.join(tmpDir, 'user.yaml');
    // Hand-corrupted file: docIds is a string, not an array.
    fs.writeFileSync(filePath, YAML.stringify({
      version: 2, votes: {}, deltas: {},
      upvotedSessions: { bad: { docIds: 'not-an-array', ts: new Date().toISOString() } },
    }));
    // Must not iterate the string per-character; a fresh session credits cleanly.
    const credited = await incrementUpvoted(filePath, ['doc-a'], 'good');
    expect(credited).toEqual(['doc-a']);
    const data = YAML.parse(fs.readFileSync(filePath, 'utf-8')) as UserVotesV2;
    expect(data.votes['doc-a'].upvoted_count).toBe(1);
  });
});

describe('pruneUpvoteLedger (bounded even in judge-off config)', () => {
  it('drops stale session entries but keeps fresh ones', async () => {
    const filePath = path.join(tmpDir, 'user.yaml');
    const old = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000).toISOString(); // 3 days
    const fresh = new Date().toISOString();
    fs.writeFileSync(filePath, YAML.stringify({
      version: 2, votes: {}, deltas: {},
      upvotedSessions: { stale: { docIds: ['x'], ts: old }, live: { docIds: ['y'], ts: fresh } },
    }));

    await pruneUpvoteLedger(filePath);

    const data = YAML.parse(fs.readFileSync(filePath, 'utf-8')) as unknown as { upvotedSessions: Record<string, unknown> };
    expect(Object.keys(data.upvotedSessions)).toEqual(['live']);
  });

  it('is a no-op (no throw) when there is no ledger', async () => {
    const filePath = path.join(tmpDir, 'user.yaml');
    fs.writeFileSync(filePath, YAML.stringify({ version: 2, votes: {}, deltas: {} }));
    await expect(pruneUpvoteLedger(filePath)).resolves.toBeUndefined();
  });

  it('measures TTL from firstTs, not the refreshed ts (a long session cannot slide its window forever)', async () => {
    const filePath = path.join(tmpDir, 'user.yaml');
    const oldStart = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString(); // 2 days ago
    const freshUpdate = new Date().toISOString();
    // A session that started 2 days ago but was refreshed just now: pruning on
    // the last-updated ts would keep it forever; pruning on firstTs drops it.
    fs.writeFileSync(filePath, YAML.stringify({
      version: 2, votes: {}, deltas: {},
      upvotedSessions: { longlived: { docIds: ['doc-a'], ts: freshUpdate, firstTs: oldStart } },
    }));

    await pruneUpvoteLedger(filePath);

    const data = YAML.parse(fs.readFileSync(filePath, 'utf-8')) as unknown as { upvotedSessions?: Record<string, unknown> };
    expect(data.upvotedSessions ?? {}).toEqual({});
  });

  it('preserves firstTs across turns while refreshing ts (so dedup holds within the window)', async () => {
    const filePath = path.join(tmpDir, 'user.yaml');
    // Turn 1 credits doc-a; turn 2 credits doc-b in the same session.
    expect(await incrementUpvoted(filePath, ['doc-a'], 'sLong')).toEqual(['doc-a']);
    const after1 = YAML.parse(fs.readFileSync(filePath, 'utf-8')) as unknown as { upvotedSessions: Record<string, { ts: string; firstTs: string }> };
    const firstTs1 = after1.upvotedSessions.sLong.firstTs;
    expect(firstTs1).toBeTruthy();

    await new Promise((r) => setTimeout(r, 5));
    expect(await incrementUpvoted(filePath, ['doc-b'], 'sLong')).toEqual(['doc-b']);
    const after2 = YAML.parse(fs.readFileSync(filePath, 'utf-8')) as unknown as { upvotedSessions: Record<string, { ts: string; firstTs: string }> };
    // firstTs unchanged; the same doc is still deduped.
    expect(after2.upvotedSessions.sLong.firstTs).toBe(firstTs1);
    expect(await incrementUpvoted(filePath, ['doc-a'], 'sLong')).toEqual([]);
  });
});

describe('mergeDeltas', () => {
  it('applies local deltas onto remote snapshot', () => {
    const local: UserVotesV2 = {
      version: 2,
      votes: { 'doc-a': { recalled_count: 5, upvoted_count: 2, last_recalled_at: '2026-06-10T00:00:00Z' } },
      deltas: { 'doc-a': { recalled_delta: 3, upvoted_delta: 1 } },
    };
    const remote: UserVotesV2 = {
      version: 2,
      votes: { 'doc-a': { recalled_count: 2, upvoted_count: 1, last_recalled_at: '2026-06-05T00:00:00Z' } },
      deltas: {},
    };

    const merged = mergeDeltas(local, remote);
    expect(merged.votes['doc-a'].recalled_count).toBe(5); // 2 + 3
    expect(merged.votes['doc-a'].upvoted_count).toBe(2); // 1 + 1
    expect(merged.votes['doc-a'].last_recalled_at).toBe('2026-06-10T00:00:00Z');
    expect(merged.deltas).toEqual({});
  });

  it('handles new docs in local that are not in remote', () => {
    const local: UserVotesV2 = {
      version: 2,
      votes: { 'new-doc': { recalled_count: 1, upvoted_count: 0, last_recalled_at: '2026-06-10T00:00:00Z' } },
      deltas: { 'new-doc': { recalled_delta: 1, upvoted_delta: 0 } },
    };
    const remote: UserVotesV2 = { version: 2, votes: {}, deltas: {} };

    const merged = mergeDeltas(local, remote);
    expect(merged.votes['new-doc'].recalled_count).toBe(1);
  });

  it('floors negative deltas to zero (prevents negative counts)', () => {
    const local: UserVotesV2 = {
      version: 2,
      votes: { 'doc-a': { recalled_count: 0, upvoted_count: 0, last_recalled_at: '2026-06-10T00:00:00Z' } },
      deltas: { 'doc-a': { recalled_delta: 0, upvoted_delta: -1 } },
    };
    const remote: UserVotesV2 = {
      version: 2,
      votes: { 'doc-a': { recalled_count: 1, upvoted_count: 0, last_recalled_at: '2026-06-05T00:00:00Z' } },
      deltas: {},
    };

    const merged = mergeDeltas(local, remote);
    expect(merged.votes['doc-a'].upvoted_count).toBe(0);
    expect(merged.votes['doc-a'].recalled_count).toBe(1);
  });

  it('does not keep last_upvoted_at when upvoted_count is 0', () => {
    const local: UserVotesV2 = {
      version: 2,
      votes: {
        'doc-bug': {
          recalled_count: 1,
          upvoted_count: 0,
          last_recalled_at: '2026-09-15T00:00:00Z',
          last_upvoted_at: '2026-09-15T00:00:00Z',
        },
      },
      deltas: { 'doc-bug': { recalled_delta: 1, upvoted_delta: 0 } },
    };
    const remote: UserVotesV2 = {
      version: 2,
      votes: {
        'doc-bug': { recalled_count: 0, upvoted_count: 0, last_recalled_at: '' },
      },
      deltas: {},
    };

    const merged = mergeDeltas(local, remote);
    expect(merged.votes['doc-bug'].upvoted_count).toBe(0);
    expect(merged.votes['doc-bug'].last_upvoted_at).toBeUndefined();
  });

  it('does not keep last_recalled_at when recalled_count is 0', () => {
    const local: UserVotesV2 = {
      version: 2,
      votes: {
        'doc-bug': {
          recalled_count: 0,
          upvoted_count: 0,
          last_recalled_at: '2026-09-15T00:00:00Z',
        },
      },
      deltas: { 'doc-bug': { recalled_delta: -1, upvoted_delta: 0 } },
    };
    const remote: UserVotesV2 = {
      version: 2,
      votes: {
        'doc-bug': { recalled_count: 1, upvoted_count: 0, last_recalled_at: '2026-09-05T00:00:00Z' },
      },
      deltas: {},
    };

    const merged = mergeDeltas(local, remote);
    expect(merged.votes['doc-bug'].recalled_count).toBe(0);
    expect(merged.votes['doc-bug'].last_recalled_at).toBe('');
  });

  it('preserves timestamps when counts stay positive (regression)', () => {
    const local: UserVotesV2 = {
      version: 2,
      votes: {
        'doc-a': {
          recalled_count: 5,
          upvoted_count: 2,
          last_recalled_at: '2026-06-10T00:00:00Z',
          last_upvoted_at: '2026-06-10T00:00:00Z',
        },
      },
      deltas: { 'doc-a': { recalled_delta: 3, upvoted_delta: 1 } },
    };
    const remote: UserVotesV2 = {
      version: 2,
      votes: {
        'doc-a': {
          recalled_count: 2,
          upvoted_count: 1,
          last_recalled_at: '2026-06-05T00:00:00Z',
          last_upvoted_at: '2026-06-04T00:00:00Z',
        },
      },
      deltas: {},
    };

    const merged = mergeDeltas(local, remote);
    expect(merged.votes['doc-a'].recalled_count).toBe(5);
    expect(merged.votes['doc-a'].upvoted_count).toBe(2);
    expect(merged.votes['doc-a'].last_recalled_at).toBe('2026-06-10T00:00:00Z');
    expect(merged.votes['doc-a'].last_upvoted_at).toBe('2026-06-10T00:00:00Z');
  });
});

describe('syncVotesToTeam', () => {
  it('merges local deltas into remote and clears local deltas', async () => {
    const localDir = path.join(tmpDir, 'local-votes');
    const repoDir = path.join(tmpDir, 'repo');
    fs.mkdirSync(localDir, { recursive: true });
    fs.mkdirSync(path.join(repoDir, 'votes'), { recursive: true });

    // Local has 2 recalled + 1 upvoted with deltas
    const local: UserVotesV2 = {
      version: 2,
      votes: { 'doc-a': { recalled_count: 2, upvoted_count: 1, last_recalled_at: '2026-06-10T00:00:00Z', last_upvoted_at: '2026-06-10T00:00:00Z' } },
      deltas: { 'doc-a': { recalled_delta: 2, upvoted_delta: 1 } },
    };
    fs.writeFileSync(path.join(localDir, 'jeff.yaml'), YAML.stringify(local));

    const synced = await syncVotesToTeam(repoDir, 'jeff', localDir);
    expect(synced).toBe(true);

    // Remote should now have merged values
    const remoteContent = YAML.parse(fs.readFileSync(path.join(repoDir, 'votes', 'jeff.yaml'), 'utf-8'));
    expect(remoteContent.votes['doc-a'].recalled_count).toBe(2);

    // Local deltas should be cleared
    const localAfter = YAML.parse(fs.readFileSync(path.join(localDir, 'jeff.yaml'), 'utf-8'));
    expect(localAfter.deltas).toEqual({});
  });

  it('returns false when no deltas to sync', async () => {
    const localDir = path.join(tmpDir, 'local-votes');
    const repoDir = path.join(tmpDir, 'repo');
    fs.mkdirSync(localDir, { recursive: true });
    fs.mkdirSync(path.join(repoDir, 'votes'), { recursive: true });

    const local: UserVotesV2 = {
      version: 2,
      votes: { 'doc-a': { recalled_count: 1, upvoted_count: 0, last_recalled_at: '2026-06-01T00:00:00Z' } },
      deltas: {},
    };
    fs.writeFileSync(path.join(localDir, 'jeff.yaml'), YAML.stringify(local));

    const synced = await syncVotesToTeam(repoDir, 'jeff', localDir);
    expect(synced).toBe(false);
  });

  // Issue #723 review: sync must clear ONLY the deltas it synced. A delta added
  // after the sync snapshot (e.g. the detached judge upvoting) must survive to
  // the next sync instead of being erased by a blind `deltas: {}`.
  it('preserves a delta added after the synced set, syncing it on the next pass', async () => {
    const localDir = path.join(tmpDir, 'local-votes');
    const repoDir = path.join(tmpDir, 'repo');
    fs.mkdirSync(localDir, { recursive: true });
    fs.mkdirSync(path.join(repoDir, 'votes'), { recursive: true });

    const localPath = path.join(localDir, 'jeff.yaml');
    const remotePath = path.join(repoDir, 'votes', 'jeff.yaml');

    // First increment + sync credits doc-a to remote and clears its delta.
    await incrementUpvoted(localPath, ['doc-a']);
    expect(await syncVotesToTeam(repoDir, 'jeff', localDir)).toBe(true);
    expect(YAML.parse(fs.readFileSync(localPath, 'utf-8')).deltas).toEqual({});
    expect(YAML.parse(fs.readFileSync(remotePath, 'utf-8')).votes['doc-a'].upvoted_count).toBe(1);

    // A later increment (doc-b) arrives; syncing again must add doc-b to remote
    // WITHOUT losing doc-a's already-synced count.
    await incrementUpvoted(localPath, ['doc-b']);
    expect(await syncVotesToTeam(repoDir, 'jeff', localDir)).toBe(true);
    const remote = YAML.parse(fs.readFileSync(remotePath, 'utf-8'));
    expect(remote.votes['doc-a'].upvoted_count).toBe(1);
    expect(remote.votes['doc-b'].upvoted_count).toBe(1);
    expect(YAML.parse(fs.readFileSync(localPath, 'utf-8')).deltas).toEqual({});
  });
});

describe('stageVotesMerge / confirmVotesSynced (#1027)', () => {
  /** Local votes dir seeded with one pending upvote for doc-a. */
  const seedPending = (): { localDir: string; repoDir: string; localPath: string; remotePath: string } => {
    const localDir = path.join(tmpDir, 'local-votes');
    const repoDir = path.join(tmpDir, 'repo');
    fs.mkdirSync(localDir, { recursive: true });
    fs.mkdirSync(path.join(repoDir, 'votes'), { recursive: true });
    const localPath = path.join(localDir, 'jeff.yaml');
    const remotePath = path.join(repoDir, 'votes', 'jeff.yaml');
    return { localDir, repoDir, localPath, remotePath };
  };

  it('staging merges into the worktree but keeps the local deltas until confirmed', async () => {
    const { localDir, repoDir, localPath, remotePath } = seedPending();
    await incrementUpvoted(localPath, ['doc-a']);

    const staged = await stageVotesMerge(repoDir, 'jeff', localDir, null);
    expect(staged).not.toBeNull();

    // The merged result reached the worktree…
    const remote = YAML.parse(fs.readFileSync(remotePath, 'utf-8'));
    expect(remote.votes['doc-a'].upvoted_count).toBe(1);
    // …but the local deltas survive: an unpublished push must not lose the
    // sync trigger (#1027).
    expect(YAML.parse(fs.readFileSync(localPath, 'utf-8')).deltas).toEqual({
      'doc-a': { recalled_delta: 0, upvoted_delta: 1 },
    });

    // Once the publish is confirmed, the staged set is cleared.
    await confirmVotesSynced(localPath, staged!.syncedDeltas);
    expect(YAML.parse(fs.readFileSync(localPath, 'utf-8')).deltas).toEqual({});
    expect(await hasPendingVoteDeltas(localDir, 'jeff')).toBe(false);
  });

  it('re-staging onto the same origin snapshot is idempotent (a failed push does not double-count)', async () => {
    const { localDir, repoDir, localPath, remotePath } = seedPending();
    await incrementRecalled(localPath, ['doc-a']);
    await incrementUpvoted(localPath, ['doc-a']);

    // Origin holds R; attempt 1 stages D onto R. Its push fails, so origin
    // stays R and the worktree file keeps R+D.
    const originBase: UserVotesV2 = {
      version: 2,
      votes: { 'doc-a': { recalled_count: 2, upvoted_count: 0, last_recalled_at: '2026-06-01T00:00:00Z' } },
      deltas: {},
    };
    await stageVotesMerge(repoDir, 'jeff', localDir, originBase);
    expect(YAML.parse(fs.readFileSync(remotePath, 'utf-8')).votes['doc-a']).toMatchObject({
      recalled_count: 3,
      upvoted_count: 1,
    });

    // Retry with the SAME origin snapshot (the push never landed): merging the
    // same deltas again must reproduce the same content, not add them twice.
    await stageVotesMerge(repoDir, 'jeff', localDir, originBase);
    expect(YAML.parse(fs.readFileSync(remotePath, 'utf-8')).votes['doc-a']).toMatchObject({
      recalled_count: 3,
      upvoted_count: 1,
    });

    // Delivery confirmed → the deltas go, exactly once.
    await confirmVotesSynced(localPath, (await stageVotesMerge(repoDir, 'jeff', localDir, originBase))!.syncedDeltas);
    expect(YAML.parse(fs.readFileSync(localPath, 'utf8')).deltas).toEqual({});
  });

  it('recognizes a push that landed without its confirmation, instead of replaying it (#1027)', async () => {
    const { localDir, repoDir, localPath, remotePath } = seedPending();
    await incrementRecalled(localPath, ['doc-a']);
    await incrementUpvoted(localPath, ['doc-a']);

    const originBase: UserVotesV2 = {
      version: 2,
      votes: { 'doc-a': { recalled_count: 2, upvoted_count: 0, last_recalled_at: '2026-06-01T00:00:00Z' } },
      deltas: {},
    };
    await stageVotesMerge(repoDir, 'jeff', localDir, originBase);
    expect(YAML.parse(fs.readFileSync(remotePath, 'utf8')).votes['doc-a']).toMatchObject({
      recalled_count: 3,
      upvoted_count: 1,
    });

    // The push LANDED — origin now reads back exactly the merged content — but
    // the process died before confirmVotesSynced ran: the deltas and the
    // delivery watermark are both still local. The next stage must recognize
    // delivery and only subtract, never re-add (R + 2D).
    const originNow = readUserVotesFromContent(fs.readFileSync(remotePath, 'utf8'));
    expect(await stageVotesMerge(repoDir, 'jeff', localDir, originNow)).toBeNull();

    expect(YAML.parse(fs.readFileSync(remotePath, 'utf8')).votes['doc-a']).toMatchObject({
      recalled_count: 3,
      upvoted_count: 1,
    });
    expect(YAML.parse(fs.readFileSync(localPath, 'utf8')).deltas).toEqual({});
  });

  it('re-merges when origin moved past an unconfirmed delivery id (same user, another checkout)', async () => {
    const { localDir, repoDir, localPath, remotePath } = seedPending();
    await incrementRecalled(localPath, ['doc-a']);
    await incrementUpvoted(localPath, ['doc-a']);

    const originBase: UserVotesV2 = {
      version: 2,
      votes: { 'doc-a': { recalled_count: 2, upvoted_count: 0, last_recalled_at: '2026-06-01T00:00:00Z' } },
      deltas: {},
    };
    await stageVotesMerge(repoDir, 'jeff', localDir, originBase);

    // Another checkout of the same user pushed: its file carries its own
    // delivery id, not ours, so delivery cannot be proven. The deltas re-merge
    // (the documented double-count when our landed push was superseded) and
    // the local record is superseded by the new stage.
    const originMoved = {
      version: 2,
      votes: { 'doc-a': { recalled_count: 99, upvoted_count: 5, last_recalled_at: '2026-06-02T00:00:00Z' } },
      deltas: {},
      deliveredSyncIds: ['b3f1c0de-0000-4000-8000-000000000001'],
    } as UserVotesV2 & { deliveredSyncIds: string[] };
    expect(await stageVotesMerge(repoDir, 'jeff', localDir, originMoved)).not.toBeNull();
    expect(YAML.parse(fs.readFileSync(remotePath, 'utf8')).votes['doc-a']).toMatchObject({
      recalled_count: 100,
      upvoted_count: 6,
    });
    // Still unconfirmed: the deltas stay pending until delivery.
    expect(YAML.parse(fs.readFileSync(localPath, 'utf8')).deltas).toEqual({
      'doc-a': { recalled_delta: 1, upvoted_delta: 1 },
    });
  });

  it("does not treat another checkout's identical counts as this one's delivery (#1027)", async () => {
    const { localDir, repoDir, localPath, remotePath } = seedPending();
    await incrementRecalled(localPath, ['doc-a']);
    await incrementUpvoted(localPath, ['doc-a']);

    const originBase: UserVotesV2 = {
      version: 2,
      votes: { 'doc-a': { recalled_count: 2, upvoted_count: 0, last_recalled_at: '2026-06-01T00:00:00Z' } },
      deltas: {},
    };
    await stageVotesMerge(repoDir, 'jeff', localDir, originBase);
    // This stage's push fails, so its delivery id never reaches origin…

    // …and checkout B of the SAME username independently publishes identical
    // increments: the counts match this stage's merge exactly, but under B's
    // own id. Counter equality must not clear our undelivered deltas — the
    // team would lose one of the two contributions.
    const originFromB = {
      version: 2,
      votes: { 'doc-a': { recalled_count: 3, upvoted_count: 1, last_recalled_at: '2026-06-02T00:00:00Z' } },
      deltas: {},
      deliveredSyncIds: ['b3f1c0de-0000-4000-8000-000000000002'],
    } as UserVotesV2 & { deliveredSyncIds: string[] };
    expect(await stageVotesMerge(repoDir, 'jeff', localDir, originFromB)).not.toBeNull();

    // Our deltas were re-merged on top, not silently dropped…
    expect(YAML.parse(fs.readFileSync(remotePath, 'utf8')).votes['doc-a']).toMatchObject({
      recalled_count: 4,
      upvoted_count: 2,
    });
    // …and they stay pending until OUR push is delivered.
    expect(YAML.parse(fs.readFileSync(localPath, 'utf8')).deltas).toEqual({
      'doc-a': { recalled_delta: 1, upvoted_delta: 1 },
    });
  });

  it('confirm clears only the staged set: a delta added while the push was in flight survives', async () => {
    const { localDir, repoDir, localPath, remotePath } = seedPending();
    await incrementUpvoted(localPath, ['doc-a']);

    const staged = (await stageVotesMerge(repoDir, 'jeff', localDir, null))!;

    // The detached judge (or the user) votes doc-b while the push is in flight,
    // and doc-a gets one more upvote too.
    await incrementUpvoted(localPath, ['doc-b']);
    await incrementUpvoted(localPath, ['doc-a']);

    await confirmVotesSynced(localPath, staged.syncedDeltas);
    const local = YAML.parse(fs.readFileSync(localPath, 'utf-8'));
    expect(local.deltas).toEqual({
      'doc-a': { recalled_delta: 0, upvoted_delta: 1 },
      'doc-b': { recalled_delta: 0, upvoted_delta: 1 },
    });

    // The next stage delivers the remainder onto the now-confirmed snapshot.
    const remote = readUserVotesFromContent(fs.readFileSync(remotePath, 'utf-8'));
    const next = (await stageVotesMerge(repoDir, 'jeff', localDir, remote))!;
    const merged = YAML.parse(fs.readFileSync(remotePath, 'utf-8'));
    expect(merged.votes['doc-a'].upvoted_count).toBe(2);
    expect(merged.votes['doc-b'].upvoted_count).toBe(1);
    await confirmVotesSynced(localPath, next.syncedDeltas);
    expect(YAML.parse(fs.readFileSync(localPath, 'utf-8')).deltas).toEqual({});
  });

  it('staging returns null when there is nothing pending', async () => {
    const { localDir, repoDir, localPath } = seedPending();
    await incrementUpvoted(localPath, ['doc-a']);
    await stageVotesMerge(repoDir, 'jeff', localDir, null);
    const local = YAML.parse(fs.readFileSync(localPath, 'utf-8'));
    fs.writeFileSync(localPath, YAML.stringify({ ...local, deltas: {} }));

    expect(await stageVotesMerge(repoDir, 'jeff', localDir, null)).toBeNull();
  });
});

describe('readUserVotesFromContent', () => {
  it('parses v2 content', () => {
    const votes = readUserVotesFromContent(
      YAML.stringify({ version: 2, votes: { d: { recalled_count: 1, upvoted_count: 0, last_recalled_at: '' } }, deltas: { d: { recalled_delta: 1, upvoted_delta: 0 } } }),
    );
    expect(votes.votes['d'].recalled_count).toBe(1);
    expect(votes.deltas['d'].recalled_delta).toBe(1);
  });

  it('migrates v1 content in memory and reads unparseable content as empty', () => {
    const v1 = readUserVotesFromContent(YAML.stringify({ votes: { d: { at: '2026-01-01T00:00:00Z' } } }));
    expect(v1.version).toBe(2);
    expect(v1.votes['d'].recalled_count).toBe(1);

    expect(readUserVotesFromContent('::: not yaml [').votes).toEqual({});
    expect(readUserVotesFromContent('').votes).toEqual({});
  });
});

describe('recallFeedback', () => {
  beforeEach(() => {
    vi.doMock('../config.js', async (importOriginal) => ({
      ...(await importOriginal<typeof import('../config.js')>()),
      resolveConfigForDir: () => Promise.resolve({ username: 'testuser', scope: 'user', repo: { localPath: tmpDir } }),
    }));
  });

  afterEach(() => {
    vi.doUnmock('../config.js');
  });

  it.each([{}, { positive: 'doc-a', negative: 'doc-b' }])('refuses ambiguous or missing feedback options without writing', async (options) => {
    const votesDir = path.join(tmpDir, '.teamai', 'user-votes');
    fs.mkdirSync(votesDir, { recursive: true });
    const votePath = path.join(votesDir, 'testuser.yaml');
    await incrementRecalled(votePath, ['doc-a']);
    const before = fs.readFileSync(votePath, 'utf8');
    const previousExitCode = process.exitCode;
    try {
      process.exitCode = 0;
      await recallFeedback(options);
      expect(process.exitCode).toBe(1);
      expect(fs.readFileSync(votePath, 'utf8')).toBe(before);
    } finally {
      process.exitCode = previousExitCode;
    }
  });

  it('positive increments upvoted_count', async () => {
    const votesDir = path.join(tmpDir, '.teamai', 'user-votes');
    fs.mkdirSync(votesDir, { recursive: true });
    await incrementRecalled(path.join(votesDir, 'testuser.yaml'), ['doc-a']);

    await recallFeedback({ positive: 'doc-a' });

    const content = fs.readFileSync(path.join(votesDir, 'testuser.yaml'), 'utf-8');
    const parsed = YAML.parse(content) as UserVotesV2;
    expect(parsed.votes['doc-a'].upvoted_count).toBe(1);
  });

  it('negative decrements upvoted_count (floor at 0)', async () => {
    const votesDir = path.join(tmpDir, '.teamai', 'user-votes');
    fs.mkdirSync(votesDir, { recursive: true });
    await incrementRecalled(path.join(votesDir, 'testuser.yaml'), ['doc-b']);

    await recallFeedback({ negative: 'doc-b' });

    const content = fs.readFileSync(path.join(votesDir, 'testuser.yaml'), 'utf-8');
    const parsed = YAML.parse(content) as UserVotesV2;
    expect(parsed.votes['doc-b'].upvoted_count).toBe(0);
  });

  it('negative on missing doc warns without crashing', async () => {
    const votesDir = path.join(tmpDir, '.teamai', 'user-votes');
    fs.mkdirSync(votesDir, { recursive: true });

    // Should not throw
    await expect(recallFeedback({ negative: 'nonexistent' })).resolves.not.toThrow();
  });

  it('negative deletes last_upvoted_at when upvoted_count reaches 0', async () => {
    const votesDir = path.join(tmpDir, '.teamai', 'user-votes');
    fs.mkdirSync(votesDir, { recursive: true });
    const votePath = path.join(votesDir, 'testuser.yaml');

    // Set up: recalled_count=1, upvoted_count=1 with last_upvoted_at populated
    await incrementRecalled(votePath, ['doc-zero']);
    await incrementUpvoted(votePath, ['doc-zero']);

    const before = await loadUserVotes(votePath);
    expect(before.votes['doc-zero'].upvoted_count).toBe(1);
    expect(before.votes['doc-zero'].last_upvoted_at).toBeTruthy();

    await recallFeedback({ negative: 'doc-zero' });

    const after = YAML.parse(fs.readFileSync(votePath, 'utf-8')) as UserVotesV2;
    expect(after.votes['doc-zero'].upvoted_count).toBe(0);
    expect(after.votes['doc-zero'].last_upvoted_at).toBeUndefined();
  });

  describe('contention (#2284)', () => {
    beforeEach(() => {
      vi.doMock('../update.js', async (importOriginal) => ({
        ...(await importOriginal<typeof import('../update.js')>()),
        acquireLock: () => Promise.resolve(false),
      }));
    });

    afterEach(() => {
      vi.doUnmock('../update.js');
    });

    it('exits non-zero when a positive vote is not recorded', async () => {
      const votesDir = path.join(tmpDir, '.teamai', 'user-votes');
      fs.mkdirSync(votesDir, { recursive: true });
      const votePath = path.join(votesDir, 'testuser.yaml');
      await saveUserVotes(votePath, { version: 2, votes: { 'doc-a': { recalled_count: 1, upvoted_count: 0, last_recalled_at: '' } }, deltas: {} });
      const before = fs.readFileSync(votePath, 'utf8');
      const previousExitCode = process.exitCode;
      try {
        process.exitCode = 0;
        await recallFeedback({ positive: 'doc-a' });
        expect(process.exitCode).toBe(1);
        expect(fs.readFileSync(votePath, 'utf8')).toBe(before);
      } finally {
        process.exitCode = previousExitCode;
      }
    });

    it('exits non-zero when a negative vote is not recorded', async () => {
      const votesDir = path.join(tmpDir, '.teamai', 'user-votes');
      fs.mkdirSync(votesDir, { recursive: true });
      const votePath = path.join(votesDir, 'testuser.yaml');
      await saveUserVotes(votePath, { version: 2, votes: { 'doc-b': { recalled_count: 1, upvoted_count: 1, last_recalled_at: '', last_upvoted_at: '' } }, deltas: {} });
      const before = fs.readFileSync(votePath, 'utf8');
      const previousExitCode = process.exitCode;
      try {
        process.exitCode = 0;
        await recallFeedback({ negative: 'doc-b' });
        expect(process.exitCode).toBe(1);
        expect(fs.readFileSync(votePath, 'utf8')).toBe(before);
      } finally {
        process.exitCode = previousExitCode;
      }
    });
  });
});

describe('adoption counters (#1391)', () => {
  const votePath = () => path.join(tmpDir, 'jeff.yaml');

  it('merges every *_delta into its *_count, one a later teamai adds included', () => {
    const local: UserVotesV2 = {
      version: 2,
      votes: {},
      deltas: { 'helm-values': { recalled_delta: 0, upvoted_delta: 1, judge_upvoted_delta: 1, judged_delta: 1, recalled_session_delta: 2, cited_delta: 4 } },
    };
    const remote: UserVotesV2 = {
      version: 2,
      votes: { 'helm-values': { recalled_count: 10, upvoted_count: 6, last_recalled_at: '2026-06-05T00:00:00Z', judged_count: 2, recalled_session_count: 8 } },
      deltas: {},
    };

    expect(mergeDeltas(local, remote).votes['helm-values']).toEqual({
      recalled_count: 10, upvoted_count: 7, last_recalled_at: '2026-06-05T00:00:00Z',
      judge_upvoted_count: 1, judged_count: 3, recalled_session_count: 10, cited_count: 4,
    });
  });

  it('credits an adopted verdict as a judge upvote within the total, and an ignored one as judged only', async () => {
    expect(await creditRecallAdoptions({ votePath: votePath(), credits: [{ session: 'first', source: 'judge', doc: 'pod-startup', adopted: true }, { session: 'first', source: 'judge', doc: 'retry-policy', adopted: false }] })).toHaveLength(2);

    const { votes, deltas } = await readUserVotes(votePath());
    expect(votes['pod-startup']).toMatchObject({ upvoted_count: 1, judge_upvoted_count: 1, judged_count: 1 });
    expect(votes['pod-startup']?.last_upvoted_at).toEqual(expect.any(String));
    expect(votes['retry-policy']).toMatchObject({ upvoted_count: 0, judged_count: 1 });
    expect(votes['retry-policy']?.judge_upvoted_count ?? 0).toBe(0);
    expect(deltas['pod-startup']).toMatchObject({ upvoted_delta: 1, judge_upvoted_delta: 1, judged_delta: 1 });
    expect(deltas['retry-policy']).toMatchObject({ judged_delta: 1 });
  });

  // Recall counts a doc's recall when it runs, so the session counted first is already among its 7 recalls. The delta
  // carries only the sessions: the team file starts from its own recalls.
  it('counts each recalled session once, starting a doc that has none from its recalls', async () => {
    await saveUserVotes(votePath(), { version: 2, votes: { 'helm-values': { recalled_count: 7, upvoted_count: 2, last_recalled_at: '2026-06-05T00:00:00Z' } }, deltas: {} });

    expect(await countRecalledSessions({ votePath: votePath(), sessionId: 'first', docIds: ['helm-values', 'new-doc'] })).toBe(true);
    expect(await countRecalledSessions({ votePath: votePath(), sessionId: 'second', docIds: ['helm-values'] })).toBe(true);

    const { votes, deltas } = await readUserVotes(votePath());
    expect(votes['helm-values']?.recalled_session_count).toBe(8);
    expect(votes['new-doc']?.recalled_session_count).toBe(1);
    expect(deltas['helm-values']?.recalled_session_delta).toBe(2);
  });

  // Each machine recalls the doc once in a new session. The team file's 100 recalls predate session counting.
  it.each([['fresh', 'seasoned'], ['seasoned', 'fresh']])('starts the team session count from its recalls once, when the %s machine syncs first', async (...order) => {
    const repoDir = path.join(tmpDir, 'repo');
    const remotePath = path.join(repoDir, 'votes', 'jeff.yaml');
    const legacy = { recalled_count: 100, upvoted_count: 30, last_recalled_at: '2026-06-05T00:00:00Z' };
    await saveUserVotes(remotePath, { version: 2, votes: { 'helm-values': legacy }, deltas: {} });
    await saveUserVotes(path.join(tmpDir, 'seasoned', 'jeff.yaml'), { version: 2, votes: { 'helm-values': legacy }, deltas: {} });

    const counts = [];

    for (const machine of order) {
      const localPath = path.join(tmpDir, machine, 'jeff.yaml');
      await incrementRecalled(localPath, ['helm-values']);
      await countRecalledSessions({ votePath: localPath, sessionId: machine, docIds: ['helm-values'] });
      await syncVotesToTeam(repoDir, 'jeff', path.join(tmpDir, machine));
      counts.push((await readUserVotes(remotePath)).votes['helm-values']?.recalled_session_count);
    }

    expect(counts).toEqual([101, 102]);
  });

  it('clears every synced *_delta, keeping what arrived after the snapshot', async () => {
    const localDir = path.join(tmpDir, 'local-votes');
    const repoDir = path.join(tmpDir, 'repo');
    fs.mkdirSync(localDir, { recursive: true });
    fs.mkdirSync(path.join(repoDir, 'votes'), { recursive: true });
    await creditRecallAdoptions({ votePath: path.join(localDir, 'jeff.yaml'), credits: [{ session: 'first', source: 'judge', doc: 'pod-startup', adopted: true }] });

    expect(await syncVotesToTeam(repoDir, 'jeff', localDir)).toBe(true);

    expect((await readUserVotes(path.join(localDir, 'jeff.yaml'))).deltas).toEqual({});
    expect((await readUserVotes(path.join(repoDir, 'votes', 'jeff.yaml'))).votes['pod-startup']).toMatchObject({ upvoted_count: 1, judge_upvoted_count: 1, judged_count: 1 });
  });
});
