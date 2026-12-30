import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';

import type { JsonValue } from '@teamai/shared/json';
import { addTokenUsage, emptyTokenUsage, forEachJsonLine, type TokenReading, type TokenRequest, type TokenSource, type TokenUsage } from '../tokens.js';

/** Claude Code writes this model for local placeholders that never reached the API. */
const SYNTHETIC_MODEL = '<synthetic>';

const Count = z.number().finite().nonnegative().optional().catch(undefined);

const Usage = z.object({
  input_tokens: Count,
  output_tokens: Count,
  cache_read_input_tokens: Count,
  cache_creation_input_tokens: Count,
  speed: z.unknown().optional(),
  cache_creation: z.object({ ephemeral_1h_input_tokens: Count }).optional().catch(undefined),
  iterations: z.array(z.unknown()).catch([]).default([]),
});

const Advisor = Usage.extend({ type: z.literal('advisor_message'), model: z.string().min(1) });

const AssistantLine = z.object({
  type: z.literal('assistant'),
  requestId: z.string().optional().catch(undefined),
  timestamp: z.string().catch('').default(''),
  costUSD: z.number().finite().nonnegative().optional().catch(undefined),
  message: z.object({
    id: z.string().optional().catch(undefined),
    model: z.string().optional().catch(undefined),
    usage: Usage,
  }),
});

function tokensOf(usage: z.infer<typeof Usage>): TokenUsage {
  return {
    input: usage.input_tokens ?? 0,
    output: usage.output_tokens ?? 0,
    cacheRead: usage.cache_read_input_tokens ?? 0,
    cacheCreation: usage.cache_creation_input_tokens ?? 0,
  };
}

/**
 * Claude Code's JSONL transcript (and Qoder's, CodeBuddy CLI's and other
 * Claude-format tools'): one request per assistant message. Every content
 * block of a message repeats the same `usage`, so a message counts once, by
 * `message.id`, else `requestId`. An advisor call (`usage.iterations`) runs on
 * another model and is its own request. Subagents write their own transcripts
 * under `<session>/subagents/`, which count toward the session.
 */
/** A request as the transcript records it; a synthetic message has no model. */
type UsageRequest = Omit<TokenRequest, 'model'> & { model?: string };

export async function readClaudeJsonl(source: TokenSource): Promise<TokenReading> {
  let tokens = emptyTokenUsage();
  const requests: TokenRequest[] = [];
  const counted = new Set<string>();

  const add = (request: UsageRequest) => {
    tokens = addTokenUsage(tokens, request.tokens);

    if (request.model !== SYNTHETIC_MODEL) requests.push({ ...request, model: request.model ?? '' });
  };

  if (!source.transcriptPath) return { tokens, requests };

  const visit = (entry: JsonValue) => {
    const line = AssistantLine.safeParse(entry);

    if (!line.success) return;
    const { message, requestId, timestamp, costUSD } = line.data;
    const key = message.id ?? requestId;

    if (!key || counted.has(key)) return;
    const { usage } = message;
    const counts = [usage.input_tokens, usage.output_tokens, usage.cache_read_input_tokens, usage.cache_creation_input_tokens];

    if (counts.every((count) => count === undefined) && costUSD === undefined && !usage.iterations.length) return;
    counted.add(key);
    const speed = usage.speed === 'fast' ? 'fast' : 'standard';
    const hour = usage.cache_creation?.ephemeral_1h_input_tokens;
    const request: UsageRequest = { key, timestamp, model: message.model, tokens: tokensOf(usage), speed };

    if (hour) request.cacheCreation1h = hour;

    if (costUSD !== undefined) request.reportedCostMicros = Math.round(costUSD * 1_000_000);
    add(request);
    usage.iterations.forEach((iteration, index) => {
      const advisor = Advisor.safeParse(iteration);

      if (advisor.success) add({ key: `${key}:advisor:${index}`, timestamp, model: advisor.data.model, tokens: tokensOf(advisor.data), speed });
    });
  };

  await forEachJsonLine(source.transcriptPath, ['"assistant"'], visit);
  const subagents = path.join(source.transcriptPath.replace(/\.jsonl$/, ''), 'subagents');
  const files = await fs.promises.readdir(subagents).catch(() => []);

  for (const file of files.filter((name) => name.endsWith('.jsonl')).sort()) {
    await forEachJsonLine(path.join(subagents, file), ['"assistant"'], visit);
  }

  return { tokens, requests };
}
