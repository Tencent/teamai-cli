import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { HOST_PROCESSES } from '@teamai/shared/exec';
import { encodeCwdGeneric } from '@teamai/tool-core/sessions/fs';
import { expect, it, vi } from 'vitest';
import { CursorAdapter } from './session-adapter.js';

it('lists only the requested Cursor workspace when two paths share a transcript directory', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cursor-workspaces-'));

  try {
    const flat = path.join(root, 'app-ui');
    const nested = path.join(root, 'app', 'ui');
    fs.mkdirSync(flat);
    fs.mkdirSync(nested, { recursive: true });
    const store = path.join(root, 'projects');
    const adapter = new CursorAdapter('cursor', store, HOST_PROCESSES);
    const encoded = encodeCwdGeneric(flat);
    expect(encodeCwdGeneric(nested)).toBe(encoded);

    for (const [id, cwd] of [['flat', flat], ['nested', nested], ['legacy', undefined]] as const) {
      const dir = path.join(store, encoded, 'agent-transcripts', id);
      fs.mkdirSync(dir, { recursive: true });
      const record = { role: 'user', cwd, message: { content: [{ type: 'text', text: id }] } };
      fs.writeFileSync(path.join(dir, `${id}.jsonl`), JSON.stringify(record) + '\n');
    }

    const ids = async (cwd: string) => (await adapter.listConversations(cwd)).map((s) => s.sessionId).sort();
    expect(await ids(`${flat}${path.sep}.`)).toEqual(['flat', 'legacy']);
    expect(await ids(nested)).toEqual(['legacy', 'nested']);
    const all = await adapter.listConversations();
    expect(Object.fromEntries(all.map((s) => [s.sessionId, s.cwd]))).toEqual({ flat, nested, legacy: encoded });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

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
