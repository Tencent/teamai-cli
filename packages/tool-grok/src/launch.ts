import { answered, failed, type CallOutput, type CallReading, type LaunchAdapter, type StepArgsHow, type StepArgsInput } from '@teamai/tool-core/launch';
import { grokReply } from '@teamai/tool-core/stdout';

const HEADLESS = ['--output-format', 'json', '--no-auto-update'] as const;
const UNATTENDED = ['--always-approve'] as const;

function readGrok({ stdout }: CallOutput): CallReading {
  const reply = grokReply(stdout);

  if (!reply) return { ok: false };
  const { text, stopReason, error, sessionId, usage } = reply;
  const answer = text?.trim() ?? '';
  const stop = stopReason ?? '';

  if (!answer || (stop !== '' && stop !== 'end_turn' && stop !== 'stop')) return failed(error);

  return answered(answer, usage, sessionId);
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
