import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { HOST_PROCESSES } from '@teamai/shared/exec';
import { expect, it } from 'vitest';
import { family } from './index.js';

it.each(['codebuddy', 'workbuddy'] as const)('keeps the explicit tool error on an incomplete %s result', async (platform) => {
  const store = await fs.mkdtemp(path.join(os.tmpdir(), 'teamai-buddy-'));

  try {
    const sessionId = '12345678-1234-4234-8234-123456789abc';
    const filePath = path.join(store, `${sessionId}.jsonl`);
    const records = [
      { type: 'function_call_result', callId: 'read', status: 'completed', output: { text: 'File contents' } },
      { type: 'function_call_result', callId: 'missing', status: 'incomplete', output: { text: 'File does not exist.' },
        providerData: { toolResult: { rawResponse: { is_error: true } } } },
      { type: 'function_call_result', callId: 'partial', status: 'incomplete', output: { text: 'Partial output' } },
    ];

    await fs.writeFile(filePath, records.map((record) => JSON.stringify(record)).join('\n'));
    const adapter = family.platforms[platform].adapter(store, {
      processes: HOST_PROCESSES, executablesOf: (tool) => [tool], homeEnvAt: () => ({}),
      skippedFolder: (folder) => { throw new Error(`skipped ${folder}`); },
    });
    const session = await adapter.readSession({ sessionId, filePath });

    expect(session.messages[0]?.content).toEqual([
      { type: 'tool_result', callId: 'read', content: 'File contents', isError: false },
      { type: 'tool_result', callId: 'missing', content: 'File does not exist.', isError: true },
      { type: 'tool_result', callId: 'partial', content: 'Partial output', isError: false },
    ]);
  } finally {
    await fs.rm(store, { recursive: true, force: true });
  }
});
