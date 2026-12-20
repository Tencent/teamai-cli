import { describe, it, expect } from 'vitest';
import { formatTrendLines, splitByRunMode, summarizeInterventions, summarizeTeamTrends } from '../digest.js';
import type { DailyUserStats, UserStats } from '../types.js';

function user(username: string, iv?: UserStats['interventions']): UserStats {
  return { username, updatedAt: '2026-06-24T00:00:00Z', skills: {}, interventions: iv };
}

describe('summarizeInterventions', () => {
  it('returns null when no user has reported interventions', () => {
    expect(summarizeInterventions([user('a'), user('b')])).toBeNull();
  });

  it('ignores users with zero reported sessions', () => {
    const stats = [user('a', { sessions: 0, interrupt: 0, toolReject: 0, correction: 0 })];
    expect(summarizeInterventions(stats)).toBeNull();
  });

  it('aggregates totals and team average across users', () => {
    const stats = [
      user('alice', { sessions: 10, interrupt: 2, toolReject: 1, correction: 1 }), // total 4, rate 0.4
      user('bob', { sessions: 5, interrupt: 5, toolReject: 0, correction: 5 }),     // total 10, rate 2.0
    ];
    const s = summarizeInterventions(stats)!;
    expect(s.totalSessions).toBe(15);
    expect(s.totalInterventions).toBe(14);
    expect(s.interrupt).toBe(7);
    expect(s.toolReject).toBe(1);
    expect(s.correction).toBe(6);
    expect(s.avgPerSession).toBeCloseTo(14 / 15);
  });

  it('ranks users by intervention rate descending', () => {
    const stats = [
      user('alice', { sessions: 10, interrupt: 2, toolReject: 1, correction: 1 }), // rate 0.4
      user('bob', { sessions: 5, interrupt: 5, toolReject: 0, correction: 5 }),     // rate 2.0
    ];
    const s = summarizeInterventions(stats)!;
    expect(s.ranked[0].username).toBe('bob');
    expect(s.ranked[0].rate).toBeCloseTo(2.0);
    expect(s.ranked[1].username).toBe('alice');
  });
});

describe('splitByRunMode (#1384)', () => {
  it('shows what neither mode holds as not recorded, never as a mode', () => {
    const stats: UserStats[] = [
      { ...user('alice'), prompts: 430, attended: { prompts: 395 }, unattended: { prompts: 3 } },
      // Reported only before modes were recorded.
      { ...user('bob'), prompts: 20 },
    ];

    expect(splitByRunMode(stats, (counters) => counters?.prompts ?? 0)).toEqual({ attended: 395, unattended: 3, notRecorded: 52 });
  });
});

describe('summarizeTeamTrends (#2356)', () => {
  const now = new Date('2026-10-23T00:00:00Z');
  const day = (over: Partial<DailyUserStats> = {}): DailyUserStats => ({
    sessionsEnded: 0, sessionsSucceeded: 0, promptTurns: 0, durationMs: 0, sessionsCorrected: 0,
    pricedRequests: 0, costMicros: 0, cacheReadTokens: 0, cacheEligibleInputTokens: 0, ...over,
  });

  it('keeps each run mode\'s daily stats apart', () => {
    const stats: UserStats[] = [
      {
        ...user('ana'),
        daily: { '2026-10-22': day({ sessionsEnded: 4, sessionsSucceeded: 3, sessionsCorrected: 1 }) },
        attended: { daily: { '2026-10-22': day({ sessionsEnded: 4, sessionsSucceeded: 3, sessionsCorrected: 1 }) } },
      },
      {
        ...user('bo'),
        daily: { '2026-10-22': day({ sessionsEnded: 2, sessionsSucceeded: 1, sessionsCorrected: 1 }) },
        unattended: { daily: { '2026-10-22': day({ sessionsEnded: 2, sessionsSucceeded: 1, sessionsCorrected: 1 }) } },
      },
    ];

    const trends = summarizeTeamTrends(stats, now)!;

    expect(trends.current.sessionsEnded).toBe(6);
    expect(trends.modes.attended?.current).toMatchObject({ sessionsEnded: 4, successRate: 0.75, correctionRate: 0.25 });
    expect(trends.modes.unattended?.current).toMatchObject({ sessionsEnded: 2, successRate: 0.5, correctionRate: 0.5 });
    expect(trends.modes.attended?.previous.sessionsEnded).toBe(0);
  });

  it('returns null without a published day', () => {
    expect(summarizeTeamTrends([user('ana')], now)).toBeNull();
  });

  it('keeps legacy daily in the overall trend and per-mode daily only in its own mode', () => {
    const stats: UserStats[] = [
      {
        ...user('ana'),
        daily: { '2026-10-22': day({ sessionsEnded: 3, sessionsSucceeded: 2, sessionsCorrected: 1 }) },
      },
      {
        ...user('bo'),
        daily: { '2026-10-22': day({ sessionsEnded: 2, sessionsSucceeded: 2 }) },
        attended: { daily: { '2026-10-22': day({ sessionsEnded: 2, sessionsSucceeded: 2 }) } },
      },
      {
        ...user('cy'),
        daily: { '2026-10-22': day({ sessionsEnded: 4, sessionsSucceeded: 3, sessionsCorrected: 1 }) },
        unattended: { daily: { '2026-10-22': day({ sessionsEnded: 4, sessionsSucceeded: 3, sessionsCorrected: 1 }) } },
      },
    ];
    const trends = summarizeTeamTrends(stats, now)!;
    const lines = formatTrendLines(trends);

    expect(trends.current.sessionsEnded).toBe(9);
    expect(trends.modes.attended?.current.sessionsEnded).toBe(2);
    expect(trends.modes.unattended?.current.sessionsEnded).toBe(4);
    expect(lines).toContain('  Session success: collecting… → 78% · 9 ended');
    expect(lines).toContain('  Attended: ended 0 → 2 · success collecting… → 100% · correction collecting… → 0% · partial coverage: 2 of 9 ended');
    expect(lines).toContain('  Unattended: ended 0 → 4 · success collecting… → 75% · correction collecting… → 25% · partial coverage: 4 of 9 ended');
  });

  it('adds one line per mode with sessions in the 14-day window', () => {
    const stats: UserStats[] = [
      {
        ...user('ana'),
        daily: { '2026-10-22': day({ sessionsEnded: 4, sessionsSucceeded: 3, sessionsCorrected: 1 }) },
        attended: { daily: { '2026-10-22': day({ sessionsEnded: 4, sessionsSucceeded: 3, sessionsCorrected: 1 }) } },
      },
      {
        ...user('bo'),
        daily: { '2026-10-22': day({ sessionsEnded: 2, sessionsSucceeded: 1, sessionsCorrected: 1 }) },
        unattended: { daily: { '2026-10-22': day({ sessionsEnded: 2, sessionsSucceeded: 1, sessionsCorrected: 1 }) } },
      },
    ];
    const lines = formatTrendLines(summarizeTeamTrends(stats, now)!);

    expect(lines).toHaveLength(8);
    expect(lines.at(-2)).toBe('  Attended: ended 0 → 4 · success collecting… → 75% · correction collecting… → 25% · partial coverage: 4 of 6 ended');
    expect(lines.at(-1)).toBe('  Unattended: ended 0 → 2 · success collecting… → 50% · correction collecting… → 50% · partial coverage: 2 of 6 ended');
  });

  it('omits a mode with no sessions in the 14-day window', () => {
    const stats: UserStats[] = [
      {
        ...user('ana'),
        daily: { '2026-10-22': day({ sessionsEnded: 1, sessionsSucceeded: 1 }) },
        attended: { daily: { '2026-10-22': day({ sessionsEnded: 1, sessionsSucceeded: 1 }) } },
      },
      {
        ...user('bo'),
        daily: { '2026-09-01': day({ sessionsEnded: 9, sessionsCorrected: 9 }) },
        unattended: { daily: { '2026-09-01': day({ sessionsEnded: 9, sessionsCorrected: 9 }) } },
      },
    ];
    const lines = formatTrendLines(summarizeTeamTrends(stats, now)!);

    expect(lines).toHaveLength(7);
    expect(lines.at(-1)).toBe('  Attended: ended 0 → 1 · success collecting… → 100% · correction collecting… → 0%');
  });
});
