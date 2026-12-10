import path from 'node:path';
import { parseYaml } from '@teamai/shared/yaml';
import { emptyTokenUsage, type TokenUsage } from '@teamai/tool-core/tokens';
import { z } from 'zod';
import { mergeDailyStats } from '../session-trends.js';
import type { DailyUserStats } from '../types.js';
import { listFiles, readFileSafe } from '../utils/fs.js';

const DAY_MS = 86_400_000;

/** What `/api/tokens/team` answers: the window's totals over the members whose reports cover it. */
export type TeamTokenSummary = {
  days: number;
  from: string;
  to: string;
  /** The newest `updatedAt` of any stats file. */
  latestReport: string | null;
  /** `notReported`: registered members whose reports do not cover the window, left out of the totals. */
  members: { registered: number; reported: number; notReported: string[] };
  /** `promptTokens` is input, cache read and cache creation: reports carry no output tokens per day. */
  totals: { costMicros: number; pricedRequests: number; promptTokens: number; cacheReadTokens: number };
  previous: { costMicros: number };
  daily: Array<{ date: string; costMicros: number; pricedRequests: number; promptTokens: number }>;
  /** The cumulative tokens every stats file carries, over the `members` that carry them. */
  allTime: { members: number; tokens: TokenUsage };
};

export type TeamTokensAnswer = ({ available: true } & TeamTokenSummary) | { available: false; reason: 'no-team' | 'http' };

/** A count another member's teamai published; anything but a whole number from 0 up is not summed (#2268). */
const Count = z.number().int().nonnegative().catch(0);

const DayCountsSchema = z.object({
  sessionsEnded: Count, sessionsSucceeded: Count, promptTurns: Count, durationMs: Count, sessionsCorrected: Count,
  pricedRequests: Count, costMicros: Count, cacheReadTokens: Count, cacheEligibleInputTokens: Count,
}).optional().catch(undefined);

const StatsFileSchema = z.object({
  username: z.string().min(1).optional().catch(undefined),
  updatedAt: z.string().optional().catch(undefined),
  tokens: z.object({ input: Count, output: Count, cacheRead: Count, cacheCreation: Count }).optional().catch(undefined),
  daily: z.record(z.string(), DayCountsSchema).optional().catch(undefined),
});

type StatsFile = z.infer<typeof StatsFileSchema> & { name: string };

const YAML_FILE = /\.ya?ml$/;

const yamlFiles = async (dir: string) => (await listFiles(dir)).filter((file) => YAML_FILE.test(file));

async function readStats(statsDir: string): Promise<StatsFile[]> {
  const files: StatsFile[] = [];

  for (const file of await yamlFiles(statsDir)) {
    try {
      const parsed = StatsFileSchema.safeParse(parseYaml(await readFileSafe(path.join(statsDir, file)) ?? ''));

      if (parsed.success) files.push({ ...parsed.data, name: parsed.data.username ?? file.replace(YAML_FILE, '') });
    } catch { /* one unreadable member file does not hide the rest */ }
  }

  return files;
}

const isoDay = (time: number) => new Date(time).toISOString().slice(0, 10);

/**
 * The team's token use over the `days` UTC days ending today, summed from the `stats/<member>.yaml` files under
 * `reportsRoot`. A member counts toward the window when their file was updated in it or holds a day of it; every
 * other member registered under `members/` of a `memberRoots` entry is listed as not reported, never summed as 0.
 */
export async function readTeamTokens(
  reportsRoot: string,
  memberRoots: readonly string[],
  options: { days: number; now: Date },
): Promise<TeamTokenSummary> {
  const today = Date.UTC(options.now.getUTCFullYear(), options.now.getUTCMonth(), options.now.getUTCDate());
  const start = today - (options.days - 1) * DAY_MS;
  const [from, to, previousFrom] = [isoDay(start), isoDay(today), isoDay(start - options.days * DAY_MS)];
  const files = await readStats(path.join(reportsRoot, 'stats'));
  const memberFiles = await Promise.all(memberRoots.map((root) => yamlFiles(path.join(root, 'members'))));
  const registered = new Set(memberFiles.flat().map((file) => file.replace(YAML_FILE, '')));
  const reported = new Set<string>();
  const allTime = { members: 0, tokens: emptyTokenUsage() };
  let daily: Record<string, DailyUserStats> = {};
  let latestReport: string | null = null;

  for (const file of files) {
    registered.add(file.name);
    const days: Record<string, DailyUserStats> = {};

    for (const [date, counts] of Object.entries(file.daily ?? {})) if (counts && date >= previousFrom && date <= to) days[date] = counts;
    daily = mergeDailyStats(daily, days);

    if ((file.updatedAt ?? '') >= from || Object.keys(days).some((date) => date >= from)) reported.add(file.name);

    if (file.updatedAt && (!latestReport || file.updatedAt > latestReport)) latestReport = file.updatedAt;

    if (file.tokens) {
      allTime.members += 1;

      for (const key of ['input', 'output', 'cacheRead', 'cacheCreation'] as const) allTime.tokens[key] += file.tokens[key];
    }
  }

  const window = Array.from({ length: options.days }, (_, index) => isoDay(start + index * DAY_MS)).map((date) => ({
    date,
    costMicros: daily[date]?.costMicros ?? 0,
    pricedRequests: daily[date]?.pricedRequests ?? 0,
    promptTokens: daily[date]?.cacheEligibleInputTokens ?? 0,
  }));

  return {
    days: options.days,
    from,
    to,
    latestReport,
    members: { registered: registered.size, reported: reported.size, notReported: [...registered].filter((name) => !reported.has(name)).sort() },
    totals: {
      costMicros: window.reduce((sum, day) => sum + day.costMicros, 0),
      pricedRequests: window.reduce((sum, day) => sum + day.pricedRequests, 0),
      promptTokens: window.reduce((sum, day) => sum + day.promptTokens, 0),
      cacheReadTokens: window.reduce((sum, day) => sum + (daily[day.date]?.cacheReadTokens ?? 0), 0),
    },
    previous: { costMicros: Object.entries(daily).reduce((sum, [date, day]) => sum + (date < from ? day.costMicros : 0), 0) },
    daily: window,
    allTime,
  };
}
