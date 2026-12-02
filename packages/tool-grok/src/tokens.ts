import fs from 'node:fs/promises';
import path from 'node:path';
import { parseJson } from '@teamai/shared/json';
import type { TokenFormat, TokenReading, TokenRequest, TokenUsage } from '@teamai/tool-core/tokens';
import { emptyTokenUsage } from '@teamai/tool-core/tokens';

function count(value: unknown, key: string): number {
  if (!value || typeof value !== 'object') return 0;
  const found = (value as Record<string, unknown>)[key];

  return typeof found === 'number' && Number.isFinite(found) ? found : 0;
}

function usageOf(value: unknown): TokenUsage {
  return {
    input: count(value, 'inputTokens'),
    output: count(value, 'outputTokens'),
    cacheRead: count(value, 'cachedReadTokens'),
    cacheCreation: count(value, 'cacheCreationTokens'),
  };
}

/** Session totals in `usage.json`, one priced request per recorded turn. */
export const readGrokUsage: TokenFormat = async (source): Promise<TokenReading> => {
  const file = source.transcriptPath?.endsWith(`${path.sep}usage.json`) || source.transcriptPath?.endsWith('/usage.json')
    ? source.transcriptPath
    : source.transcriptPath ? path.join(path.dirname(source.transcriptPath), 'usage.json') : undefined;

  if (!file) return { tokens: emptyTokenUsage(), requests: [] };

  let raw: string;

  try {
    raw = await fs.readFile(file, 'utf8');
  } catch {
    return { tokens: emptyTokenUsage(), requests: [] };
  }

  let parsed: ReturnType<typeof parseJson>;

  try {
    parsed = parseJson(raw);
  } catch {
    return { tokens: emptyTokenUsage(), requests: [] };
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { tokens: emptyTokenUsage(), requests: [] };
  }

  const body = parsed;
  const session = body.session;
  const turns = Array.isArray(body.turns) ? body.turns : [];
  const requests: TokenRequest[] = turns.flatMap((turn, index): TokenRequest[] => {
    if (!turn || typeof turn !== 'object') return [];
    const row = turn as Record<string, unknown>;
    const model = typeof row.primaryModelId === 'string' ? row.primaryModelId : '';

    return [{
      key: `${source.sessionId}:${typeof row.turnNumber === 'number' ? row.turnNumber : index}`,
      timestamp: typeof row.endedAt === 'string' ? row.endedAt : '',
      model,
      tokens: usageOf(row),
      speed: 'standard',
    }];
  });

  return { tokens: usageOf(session), scope: 'session', requests };
};
