import { once } from 'node:events';
import readline from 'node:readline';
import { PassThrough } from 'node:stream';
import { expect, it, vi } from 'vitest';
import { ask, closeStdin } from '../session-flow/session-cmd-shared.js';

it('drains queued answers and cancels later questions when the pipe already closed', async () => {
  const input = new PassThrough();
  const reader = readline.createInterface({ input });
  reader.on('error', (error) => { throw error; });
  vi.spyOn(readline, 'createInterface').mockReturnValue(reader);
  vi.spyOn(process.stdout, 'write').mockReturnValue(true);

  try {
    const first = ask('Source? ');
    const closed = once(reader, 'close');
    input.end('claude-code\ncodex');
    await closed;

    expect(await first).toBe('claude-code');
    expect(await ask('Target? ')).toBe('codex');
    expect(await ask('Session? ')).toBe('');
  } finally {
    closeStdin();
    vi.restoreAllMocks();
  }
});
