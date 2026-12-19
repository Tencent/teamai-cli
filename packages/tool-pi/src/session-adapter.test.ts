import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { PiAdapter } from './session-adapter.js';

it('keeps the selected Pi branch across trailing records without a node or leaf ID', async () => {
  const store = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-branch-'));

  try {
    const adapter = new PiAdapter('pi', store);
    const filePath = path.join(store, 'session.jsonl');
    const sessionId = '123e4567-e89b-12d3-a456-426614174000';
    const records = [
      { type: 'session', version: 3, id: sessionId, cwd: store },
      { type: 'message', id: 'u1', message: { role: 'user', content: 'Check the build' } },
      { type: 'message', id: 'a1', parentId: 'u1', message: { role: 'assistant', content: 'Selected' } },
      { type: 'message', id: 'a2', parentId: 'u1', message: { role: 'assistant', content: 'Abandoned' } },
      { activeLeafId: 'a1' },
      {},
    ];
    fs.writeFileSync(filePath, records.map((row) => JSON.stringify(row)).join('\n'));

    const session = await adapter.readSession({ sessionId, filePath });

    expect(session.messages.map((message) => message.messageId)).toEqual(['u1', 'a1']);
    fs.appendFileSync(filePath, '\n{"activeLeafId":null}\n{}\n');
    expect((await adapter.readSession({ sessionId, filePath })).messages).toEqual([]);
  } finally {
    fs.rmSync(store, { recursive: true, force: true });
  }
});
