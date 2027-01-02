import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { GrokAdapter } from './session-adapter.js';

it('keeps parallel Grok calls and matches their terminal updates by id between assistant chunks', async () => {
  const store = await fs.mkdtemp(path.join(os.tmpdir(), 'grok-tools-'));
  const sessionId = '12345678-1234-4234-8234-123456789abc';
  const dir = path.join(store, encodeURIComponent(store), sessionId);
  const updates = [
    { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Checking.' } },
    { sessionUpdate: 'tool_call', toolCallId: 'a', title: 'read_file', rawInput: { target_file: 'README.md' } },
    { sessionUpdate: 'tool_call_update', toolCallId: 'a', title: 'Read README.md', kind: 'read' },
    { sessionUpdate: 'tool_call', toolCallId: 'b', title: 'read_file', rawInput: { target_file: 'missing.txt' } },
    { sessionUpdate: 'tool_call_update', toolCallId: 'b', status: 'failed', content: [{ type: 'content', content: { type: 'text', text: 'File not found.' } }] },
    { sessionUpdate: 'tool_call_update', toolCallId: 'a', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'Use Vitest.' } }] },
    { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'It uses Vitest.' } },
  ];

  try {
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, 'summary.json'), JSON.stringify({ info: { id: sessionId, cwd: store } }));
    await fs.writeFile(path.join(dir, 'updates.jsonl'), updates.map((update) => JSON.stringify({ params: { update } })).join('\n'));

    const session = await new GrokAdapter(store).readSession({ sessionId });

    expect(session.messages).toMatchObject([
      { role: 'assistant', content: [
        { type: 'text', text: 'Checking.' },
        { type: 'tool_call', callId: 'a', toolName: 'read_file', arguments: { target_file: 'README.md' } },
        { type: 'tool_call', callId: 'b', toolName: 'read_file', arguments: { target_file: 'missing.txt' } },
      ] },
      { role: 'user', content: [{ type: 'tool_result', callId: 'b', content: 'File not found.', isError: true }] },
      { role: 'user', content: [{ type: 'tool_result', callId: 'a', content: 'Use Vitest.', isError: false }] },
      { role: 'assistant', content: [{ type: 'text', text: 'It uses Vitest.' }] },
    ]);
  } finally {
    await fs.rm(store, { recursive: true, force: true });
  }
});

it.skipIf(process.platform !== 'win32')('lists a Grok session when its Windows project path uses different casing', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'grok-project-'));

  try {
    const cwd = path.join(root, 'TeamProject');
    const store = path.join(root, 'sessions');
    const id = '12345678-1234-4234-8234-123456789abc';
    const dir = path.join(store, encodeURIComponent(cwd), id);

    await fs.mkdir(cwd);
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, 'summary.json'), JSON.stringify({ info: { id, cwd } }));

    const adapter = new GrokAdapter(store);

    expect(await adapter.listConversations(path.join(root, 'teamproject'))).toMatchObject([{ sessionId: id }]);
    expect(await adapter.listConversations(path.join(root, 'different-project'))).toEqual([]);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
