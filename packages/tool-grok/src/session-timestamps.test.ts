import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { replayTranscript } from '@teamai/tool-testing/replay-transcript';
import { expect, it } from 'vitest';
import { family } from './index.js';

it('keeps the Unix timestamp of a recorded Grok message', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'teamai-grok-timestamp-'));
  const sessionId = '7c9e6679-7425-40de-944b-e07fc1f90ae7';
  const cwd = path.join(root, 'workspace');
  const store = path.join(root, 'sessions');
  const dir = path.join(store, encodeURIComponent(cwd), sessionId);

  try {
    const summary = await fs.readFile(new URL('./fixtures/summary.json', import.meta.url), 'utf8');
    const updates = await fs.readFile(new URL('./fixtures/updates.jsonl', import.meta.url), 'utf8');
    replayTranscript({
      userText: 'It uses Vitest.',
      files: () => [[path.join(dir, 'summary.json'), summary], [path.join(dir, 'updates.jsonl'), updates]],
    }, { store, cwd, sessionId });

    const adapter = family.platforms.grok.adapter(store);
    const session = await adapter.readSession({ sessionId, projectPath: cwd });

    expect(session.createdAt).toBe('2026-11-03T04:00:24.208Z');
    expect(session.messages).toEqual([{
      role: 'user',
      content: [{ type: 'text', text: 'It uses Vitest.' }],
      timestamp: '2025-11-03T04:00:24.000Z',
    }]);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
