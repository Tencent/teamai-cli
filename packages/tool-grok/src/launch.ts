import { answered, failed, type CallOutput, type CallReading, type LaunchAdapter, type StepArgsHow, type StepArgsInput } from '@teamai/tool-core/launch';
import type { TokenUsage } from '@teamai/tool-core/tokens';
import { parseJson, type JsonValue } from '@teamai/shared/json';

const HEADLESS = ['--output-format', 'json', '--no-auto-update'] as const;
const UNATTENDED = ['--always-approve'] as const;

function usageOf(value: unknown): TokenUsage | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const usage = value as Record<string, unknown>;
  const number = (key: string): number => typeof usage[key] === 'number' ? usage[key] : 0;

  return {
    input: number('inputTokens') || number('input_tokens'),
    output: number('outputTokens') || number('output_tokens'),
    cacheRead: number('cachedReadTokens') || number('cache_read_input_tokens'),
    cacheCreation: number('cacheCreationTokens') || number('cache_creation_input_tokens'),
  };
}

/** One JSON object on stdout: `text`, `stopReason`, `sessionId`, `usage`. */
function readGrok({ stdout }: CallOutput): CallReading {
  let parsed: JsonValue;

  try {
    parsed = parseJson(stdout.trim());
  } catch {
    return { ok: false };
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { ok: false };
  const body = parsed;
  const text = typeof body.text === 'string' ? body.text.trim() : '';
  const stop = typeof body.stopReason === 'string' ? body.stopReason : '';
  const error = typeof body.error === 'string' ? body.error : undefined;

  if (!text || (stop !== '' && stop !== 'end_turn' && stop !== 'stop')) return failed(error);
  const session = typeof body.sessionId === 'string' ? body.sessionId : undefined;

  return answered(text, usageOf(body.usage), session);
}

function stepArgs(input: StepArgsInput, { interactive }: StepArgsHow): string[] {
  const model = input.model ? ['-m', input.model] : [];
  const effort = input.effort ? ['--effort', input.effort] : [];
  const resume = input.resume ? ['--resume', input.resume] : [];
  const turns = input.maxTurns !== undefined ? ['--max-turns', String(input.maxTurns)] : [];
  const agent = input.agent && !input.agent.inPrompt ? ['--agent', input.agent.name] : [];
  const unattended = !interactive && input.unattended ? UNATTENDED : [];

  if (interactive) return [...unattended, ...model, ...effort, ...resume, ...turns, ...agent, input.prompt];

  return ['-p', ...HEADLESS, ...unattended, ...model, ...effort, ...resume, ...turns, ...agent, input.prompt];
}

/** How teamai launches grok headless. Prompt is an argument of `-p`. */
export const launch = {
  grok: {
    call: {
      evidence: 'docs',
      prompt: 'argv',
      args: (input) => ['-p', ...HEADLESS, ...UNATTENDED, input.prompt],
      read: readGrok,
      resume: { evidence: 'docs', args: (session) => ['--resume', session] },
    },
    step: { evidence: 'docs', unattended: { args: UNATTENDED, evidence: 'docs' }, args: stepArgs },
  },
} as const satisfies Record<string, LaunchAdapter>;
