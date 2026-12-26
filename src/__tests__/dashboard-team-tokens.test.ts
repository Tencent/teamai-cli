import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import YAML from 'yaml';
import { readTeamTokens } from '../dashboard/team-tokens.js';

const NOW = new Date('2026-10-31T12:00:00Z');
let root: string;

function write(dir: 'stats' | 'members', name: string, body: unknown): void {
  fs.mkdirSync(path.join(root, dir), { recursive: true });
  fs.writeFileSync(path.join(root, dir, `${name}.yaml`), YAML.stringify(body));
}

const day = (costMicros: number, pricedRequests: number, cacheEligibleInputTokens: number, cacheReadTokens = 0) => ({
  sessionsEnded: 1, sessionsSucceeded: 1, promptTurns: 3, durationMs: 60_000, sessionsCorrected: 0,
  pricedRequests, costMicros, cacheReadTokens, cacheEligibleInputTokens,
});

const read = (days = 7) => readTeamTokens(root, [root], { days, now: NOW });

beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'teamai-team-tokens-')); });
afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

describe('the team token total', () => {
  it('sums the window of every member who reported, and counts the rest as not covered rather than as 0', async () => {
    for (const name of ['ana', 'ben', 'cleo', 'dev']) write('members', name, { username: name });
    write('stats', 'ana', {
      username: 'ana', updatedAt: '2026-10-30T18:00:00.000Z', skills: {},
      tokens: { input: 1_000, output: 500, cacheRead: 40_000, cacheCreation: 2_000 },
      daily: { '2026-10-29': day(2_000_000, 40, 30_000, 25_000), '2026-10-30': day(1_000_000, 10, 10_000, 8_000), '2026-10-20': day(4_000_000, 50, 1) },
    });
    write('stats', 'ben', {
      username: 'ben', updatedAt: '2026-10-31T08:00:00.000Z', skills: {},
      tokens: { input: 2_000, output: 1_000, cacheRead: 60_000, cacheCreation: 3_000 },
      daily: { '2026-10-30': day(500_000, 5, 5_000, 1_000) },
    });
    // Reported last month, nothing since: usage reporting off, or no AI work. Not this window's 0.
    write('stats', 'cleo', {
      username: 'cleo', updatedAt: '2026-09-02T08:00:00.000Z', skills: {},
      tokens: { input: 7, output: 7, cacheRead: 7, cacheCreation: 7 },
      daily: { '2026-09-01': day(9_000_000, 90, 9) },
    });
    // dev is registered and never reported.

    const team = await read();

    expect(team).toMatchObject({
      from: '2026-10-25', to: '2026-10-31', latestReport: '2026-10-31T08:00:00.000Z',
      members: { registered: 4, reported: 2, notReported: ['cleo', 'dev'] },
      totals: { costMicros: 3_500_000, pricedRequests: 55, promptTokens: 45_000, cacheReadTokens: 34_000 },
      previous: { costMicros: 4_000_000 },
      allTime: { members: 3, tokens: { input: 3_007, output: 1_507, cacheRead: 100_007, cacheCreation: 5_007 } },
    });
    expect(team.daily.map((d) => [d.date, d.costMicros, d.promptTokens])).toEqual([
      ['2026-10-25', 0, 0], ['2026-10-26', 0, 0], ['2026-10-27', 0, 0], ['2026-10-28', 0, 0],
      ['2026-10-29', 2_000_000, 30_000], ['2026-10-30', 1_500_000, 15_000], ['2026-10-31', 0, 0],
    ]);
  });

  it('counts a member whose stats file holds this window even without a registration', async () => {
    write('stats', 'eve', { username: 'eve', skills: {}, daily: { '2026-10-31': day(100, 1, 10) } });
    expect((await read()).members).toEqual({ registered: 1, reported: 1, notReported: [] });
  });

  it('leaves out counts a stats file holds that are negative, fractional or not numbers', async () => {
    write('stats', 'ana', {
      username: 'ana', updatedAt: '2026-10-30T18:00:00.000Z', skills: {},
      tokens: { input: -5, output: 1.5, cacheRead: 'many', cacheCreation: 3 },
      daily: { '2026-10-30': { ...day(1_000, 2, 30), costMicros: -1_000_000, pricedRequests: 0.5 }, 'not-a-day': day(5, 5, 5) },
    });
    const team = await read();
    expect(team.totals).toEqual({ costMicros: 0, pricedRequests: 0, promptTokens: 30, cacheReadTokens: 0 });
    expect(team.allTime.tokens).toEqual({ input: 0, output: 0, cacheRead: 0, cacheCreation: 3 });
  });

  it('widens to the window asked for, and reads an empty reports checkout as nobody reported', async () => {
    write('members', 'ana', { username: 'ana' });
    write('stats', 'ana', { username: 'ana', updatedAt: '2026-10-20T00:00:00.000Z', skills: {}, daily: { '2026-10-20': day(4_000_000, 50, 1) } });
    expect((await read(30)).totals.costMicros).toBe(4_000_000);
    fs.rmSync(path.join(root, 'stats'), { recursive: true });
    expect(await read()).toMatchObject({ latestReport: null, members: { registered: 1, reported: 0, notReported: ['ana'] }, allTime: { members: 0 } });
  });
});
