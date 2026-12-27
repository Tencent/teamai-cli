import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { HOST_PROCESSES } from '@teamai/shared/exec';
import { encodeCwdCodeBuddy, readJsonl } from '@teamai/tool-core/sessions/fs';
import type { SessionHost } from '@teamai/tool-core/sessions/platform';
import { expect, it } from 'vitest';
import { family } from './index.js';

const host: SessionHost = {
  processes: HOST_PROCESSES, executablesOf: (tool) => [tool], homeEnvAt: () => ({}),
  skippedFolder: (folder) => { throw new Error(`skipped ${folder}`); },
};

it.each(['codebuddy', 'workbuddy'] as const)('reads %s messages despite an out-of-range timestamp', async (platform) => {
  const store = await fs.mkdtemp(path.join(os.tmpdir(), 'teamai-buddy-time-'));

  try {
    const sessionId = '12345678-1234-4234-8234-123456789abc';
    const filePath = path.join(store, `${sessionId}.jsonl`);
    const validTime = Date.UTC(2026, 0, 1);
    const records = [
      { type: 'message', role: 'user', content: 'Keep this prompt', timestamp: 1e18 },
      { type: 'message', role: 'assistant', content: 'Keep this answer', timestamp: validTime },
    ];
    await fs.writeFile(filePath, records.map((record) => JSON.stringify(record)).join('\n'));
    const adapter = family.platforms[platform].adapter(store, host);
    const session = await adapter.readSession({ sessionId, filePath });

    expect(session.messages).toMatchObject([
      { role: 'user', content: [{ type: 'text', text: 'Keep this prompt' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'Keep this answer' }], timestamp: '2026-01-01T00:00:00.000Z' },
    ]);
    expect(session.messages[0]?.timestamp).toBeUndefined();
    expect(session.createdAt).toBe('2026-01-01T00:00:00.000Z');
  } finally {
    await fs.rm(store, { recursive: true, force: true });
  }
});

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
    const adapter = family.platforms[platform].adapter(store, host);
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

it.each(['codebuddy', 'workbuddy', 'workbuddypro'] as const)(
  'names each %s result after the preceding call when later turns reuse its ID',
  async (platform) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'teamai-buddy-'));

    try {
      const store = path.join(root, 'projects');
      const adapter = family.platforms[platform].adapter(store, host);
      const timestamp = '2026-01-01T00:00:00Z';
      const sessionId = await adapter.writeSession({
        sessionId: '12345678-1234-4234-8234-123456789abc', platform: 'codex', cwd: root,
        title: 'Reused call ID', createdAt: timestamp, updatedAt: timestamp,
        messages: [
          { role: 'user', content: [{ type: 'tool_result', callId: 'call_0', content: 'orphan', isError: false }] },
          { role: 'assistant', content: [{ type: 'tool_call', callId: 'call_0', toolName: 'read_file', arguments: {} }] },
          { role: 'user', content: [{ type: 'tool_result', callId: 'call_0', content: 'file', isError: false }] },
          { role: 'assistant', content: [{ type: 'tool_call', callId: 'call_0', toolName: 'bash', arguments: {} }] },
          { role: 'user', content: [{ type: 'tool_result', callId: 'call_0', content: 'shell', isError: true }] },
        ],
      });
      const file = path.join(store, encodeCwdCodeBuddy(root), `${sessionId}.jsonl`);
      const results = [...readJsonl(file)].filter((line) => line.type === 'function_call_result');

      expect(results).toMatchObject([
        { name: 'Agent', output: { text: 'orphan' } },
        { name: 'Read', output: { text: 'file' } },
        { name: 'Bash', output: { text: 'shell' } },
      ]);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  },
);
