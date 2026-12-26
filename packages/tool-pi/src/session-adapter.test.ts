import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { PiAdapter } from './session-adapter.js';

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe('PiAdapter context projection', () => {
  it('applies the active branch context edits before migration and counting messages', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'teamai-pi-context-edit-'));
    roots.push(root);
    const filePath = path.join(root, 'session.jsonl');
    const records = [
      { type: 'session', id: 'pi-session', cwd: root, timestamp: '2026-12-26T00:00:00.000Z' },
      { type: 'message', id: 'user-1', message: { role: 'user', content: 'draft ask', timestamp: 1 } },
      { type: 'message', id: 'assistant-1', parentId: 'user-1', message: { role: 'assistant', content: [{ type: 'text', text: 'discarded result' }], timestamp: 2 } },
      { type: 'context_edit', id: 'edit-user', parentId: 'assistant-1', targetId: 'user-1', replacement: 'edited ask' },
      { type: 'context_edit', id: 'edit-assistant', parentId: 'edit-user', targetId: 'assistant-1', replacement: null },
      { type: 'message', id: 'assistant-2', parentId: 'edit-assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'final answer' }], timestamp: 3 } },
    ];
    fs.writeFileSync(filePath, records.map((record) => JSON.stringify(record)).join('\n') + '\n');

    const adapter = new PiAdapter('pi', root, false);
    const listed = await adapter.listConversations();
    const session = await adapter.readSession({ sessionId: 'pi-session', filePath });

    expect(listed[0]).toEqual(expect.objectContaining({ title: 'edited ask', messageCount: 2 }));
    expect(session.messages.map((message) => message.content)).toEqual([
      [{ type: 'text', text: 'edited ask' }],
      [{ type: 'text', text: 'final answer' }],
    ]);
  });
});
