import { z } from 'zod';
import { answered, failed, type CallOutput, type CallReading, type LaunchAdapter, type StepArgsHow, type StepArgsInput } from '@teamai/tool-core/launch';
import type { TokenUsage } from '@teamai/tool-core/tokens';
import { parseJson } from '@teamai/shared/json';

const HEADLESS = ['--output-format', 'json', '--no-auto-update'] as const;
const UNATTENDED = ['--always-approve'] as const;

const Count = z.number().optional().catch(undefined);

const Usage = z.object({
  inputTokens: Count,
  input_tokens: Count,
  outputTokens: Count,
  output_tokens: Count,
  cachedReadTokens: Count,
  cache_read_input_tokens: Count,
  cacheCreationTokens: Count,
  cache_creation_input_tokens: Count,
});

const Reply = z.object({
  text: z.string().optional().catch(undefined),
  stopReason: z.string().optional().catch(undefined),
  error: z.string().optional().catch(undefined),
  sessionId: z.string().optional().catch(undefined),
  usage: Usage.optional().catch(undefined),
});

function usageOf(usage: z.infer<typeof Usage> | undefined): TokenUsage | undefined {
  if (usage === undefined) return undefined;

  return {
    input: usage.inputTokens || usage.input_tokens || 0,
    output: usage.outputTokens || usage.output_tokens || 0,
    cacheRead: usage.cachedReadTokens || usage.cache_read_input_tokens || 0,
    cacheCreation: usage.cacheCreationTokens || usage.cache_creation_input_tokens || 0,
  };
}

/** One JSON object on stdout: `text`, `stopReason`, `sessionId`, `usage`. */
function readGrok({ stdout }: CallOutput): CallReading {
  let stored: ReturnType<typeof parseJson>;

  try {
    stored = parseJson(stdout.trim());
  } catch {
    return { ok: false };
  }

  const parsed = Reply.safeParse(stored);

  if (!parsed.success) return { ok: false };
  const { text, stopReason, error, sessionId, usage } = parsed.data;
  const answer = text?.trim() ?? '';
  const stop = stopReason ?? '';

  if (!answer || (stop !== '' && stop !== 'end_turn' && stop !== 'stop')) return failed(error);

  return answered(answer, usageOf(usage), sessionId);
}

function stepArgs(input: StepArgsInput, { interactive }: StepArgsHow): string[] {
  const model = input.model ? ['-m', input.model] : [];
  const effort = input.effort ? ['--effort', input.effort] : [];
  const resume = input.resume ? ['--resume', input.resume] : [];
  const turns = input.maxTurns !== undefined ? ['--max-turns', String(input.maxTurns)] : [];
  const agent = input.agent && !input.agent.inPrompt ? ['--agent', input.agent.name] : [];
  const unattended = !interactive && input.unattended ? UNATTENDED : [];

  if (interactive) return [...unattended, ...model, ...effort, ...resume, ...turns, ...agent, input.prompt];

  // `-p` takes the next argument as the prompt, so a flag here would be the prompt.
  return ['-p', input.prompt, ...HEADLESS, ...unattended, ...model, ...effort, ...resume, ...turns, ...agent];
}

/** How teamai launches grok headless. Prompt is an argument of `-p`. */
export const launch = {
  grok: {
    call: {
      evidence: 'docs',
      prompt: 'argv',
      args: (input) => ['-p', input.prompt, ...HEADLESS, ...UNATTENDED],
      read: readGrok,
      resume: { evidence: 'docs', args: (session) => ['--resume', session] },
    },
    step: { evidence: 'docs', unattended: { args: UNATTENDED, evidence: 'docs' }, args: stepArgs },
  },
} as const satisfies Record<string, LaunchAdapter>;
