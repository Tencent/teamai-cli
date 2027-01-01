import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { GrokAdapter } from './session-adapter.js';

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


it.each([
  { id: '', cwd: '' },
  { id: '  ', cwd: '  ' },
])('falls back to the store layout when summary info is blank: %j', async (info) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'grok-blank-summary-'));

  try {
    const cwd = path.join(root, 'project');
    const store = path.join(root, 'sessions');
    const id = '12345678-1234-4234-8234-123456789abc';
    const dir = path.join(store, encodeURIComponent(cwd), id);
    await fs.mkdir(cwd);
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, 'summary.json'), JSON.stringify({ info, generated_title: 'Fixture' }));
    await fs.writeFile(path.join(dir, 'updates.jsonl'), JSON.stringify({
      params: { update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'Fixture prompt' } } },
    }));

    const adapter = new GrokAdapter(store);
    expect(await adapter.listConversations(cwd)).toMatchObject([{ sessionId: id, cwd, title: 'Fixture' }]);
    expect(await adapter.readSession({ sessionId: id, projectPath: cwd })).toMatchObject({
      sessionId: id,
      cwd,
      messages: [{ content: [{ text: 'Fixture prompt' }] }],
    });
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
