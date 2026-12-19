import { expect, it } from 'vitest';
import { launch } from './launch.js';

it.each(['pi', 'omp'] as const)('counts every assistant turn once and takes only the final %s answer', (tool) => {
  const first = { role: 'assistant', content: [{ type: 'toolCall', name: 'read' }], stopReason: 'toolUse', usage: { input: 100, output: 12, cacheRead: 9 } };
  const last = { role: 'assistant', content: [{ type: 'text', text: 'Vitest.' }], stopReason: 'stop', usage: { input: 20, output: 8, cacheRead: 16 } };
  const stdout = [
    { type: 'message_end', message: first },
    { type: 'message_end', message: { role: 'toolResult', content: [{ type: 'text', text: 'README' }] } },
    { type: 'turn_end', message: first },
    { type: 'message_end', message: last },
    { type: 'turn_end', message: last },
  ].map((event) => JSON.stringify(event)).join('\n');

  expect(launch[tool].call.read({ stdout, lastMessage: undefined })).toEqual({ ok: true, text: 'Vitest.', tokens: { input: 120, output: 20, cachedInput: 25 } });
});
