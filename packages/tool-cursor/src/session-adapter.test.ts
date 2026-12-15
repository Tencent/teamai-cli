import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { HOST_PROCESSES } from '@teamai/shared/exec';
import { expect, it, vi } from 'vitest';
import { CursorAdapter } from './session-adapter.js';

it('pairs calls missing IDs across Cursor messages without reusing a later recorded ID', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cursor-calls-'));

  try {
    vi.stubEnv('HOME', root);
    vi.stubEnv('XDG_CONFIG_HOME', root);
    const adapter = new CursorAdapter('cursor', root, HOST_PROCESSES);
    const filePath = path.join(root, 'session.jsonl');
    const calls = [
      { type: 'tool_use', name: 'Read' },
      { type: 'tool_use', name: 'Shell', id: ' ' },
      { type: 'tool_use', name: 'Grep', id: 'tool_0' },
    ];
    fs.writeFileSync(filePath, calls.map((call) => JSON.stringify({ role: 'assistant', message: { content: [call] } })).join('\n'));

    const session = await adapter.readSession({ sessionId: 'session', filePath });
    const blocks = session.messages.flatMap((message) => message.content);
    const ids = blocks.filter((b) => b.type === 'tool_call').map((b) => b.callId);

    expect(new Set(ids).size).toBe(3);
    expect(ids).not.toContain('');
    expect(ids[2]).toBe('tool_0');
    expect(blocks.filter((b) => b.type === 'tool_result').map((b) => b.callId)).toEqual(ids);

    const messages = session.messages.map(({ role, content }) => ({
      role,
      content: content.filter((b) => b.type === 'tool_call').map((b) => ({ ...b, callId: b.toolName === 'grep' ? b.callId : '' })),
    }));
    const sessionId = await adapter.writeSession({ ...session, messages }, root);
    const copy = await adapter.readSession({ sessionId, projectPath: root });

    expect(copy.messages.flatMap((m) => m.content).filter((b) => b.type === 'tool_call').map((b) => b.callId)).toEqual(ids);
  } finally {
    vi.unstubAllEnvs();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
