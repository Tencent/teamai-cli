import path from 'node:path';
import { z } from 'zod';
import { parseJson } from '@teamai/shared/json';
import { readRegularFile } from '@teamai/shared/regular-file';
import type { TokenFormat, TokenReading, TokenRequest, TokenUsage } from '@teamai/tool-core/tokens';
import { emptyTokenUsage } from '@teamai/tool-core/tokens';

// A missing bucket contributes zero. A negative one leaves the turn unpriced until a later Stop reads valid counts.
const Count = z.number().finite().catch(0).transform((count) => count < 0 ? undefined : count);

const Counts = z.object({
  inputTokens: Count,
  outputTokens: Count,
  cachedReadTokens: Count,
  cacheCreationTokens: Count,
});

const Turn = Counts.extend({
  turnNumber: z.number().optional().catch(undefined),
  endedAt: z.string().catch(''),
  primaryModelId: z.string().catch(''),
});

const UsageFile = z.object({
  session: Counts.optional().catch(undefined),
  turns: z.array(z.unknown()).catch([]),
});

function emptyReading(): TokenReading {
  return { tokens: emptyTokenUsage(), requests: [] };
}

function usageOf(usage: z.infer<typeof Counts> | undefined): TokenUsage {
  return {
    input: usage?.inputTokens ?? 0,
    output: usage?.outputTokens ?? 0,
    cacheRead: usage?.cachedReadTokens ?? 0,
    cacheCreation: usage?.cacheCreationTokens ?? 0,
  };
}

/** Session totals in `usage.json`, one priced request per recorded turn. */
export const readGrokUsage: TokenFormat = async (source): Promise<TokenReading> => {
  const file = source.transcriptPath?.endsWith(`${path.sep}usage.json`) || source.transcriptPath?.endsWith('/usage.json')
    ? source.transcriptPath
    : source.transcriptPath ? path.join(path.dirname(source.transcriptPath), 'usage.json') : undefined;

  if (!file) return emptyReading();

  let raw: string;

  try {
    raw = await readRegularFile(file, 'utf8');
  } catch {
    return emptyReading();
  }

  let stored: ReturnType<typeof parseJson>;

  try {
    stored = parseJson(raw);
  } catch {
    return emptyReading();
  }

  const parsed = UsageFile.safeParse(stored);

  if (!parsed.success) return emptyReading();
  const { session, turns } = parsed.data;
  const requests: TokenRequest[] = [];

  for (const [index, turn] of turns.entries()) {
    const row = Turn.safeParse(turn);

    if (!row.success) continue;
    const recorded = row.data;
    const counts = [recorded.inputTokens, recorded.outputTokens, recorded.cachedReadTokens, recorded.cacheCreationTokens];

    requests.push({
      key: `${source.sessionId}:${recorded.turnNumber ?? index}`,
      timestamp: recorded.endedAt,
      model: recorded.primaryModelId,
      tokens: usageOf(recorded),
      ...(counts.includes(undefined) && { incompleteUsage: true }),
      speed: 'standard',
    });
  }

  return { tokens: usageOf(session), scope: 'session', requests };
};
