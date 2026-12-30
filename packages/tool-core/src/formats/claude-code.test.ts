import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ClaudeCodeAdapter } from './claude-code.js';

const dirs: string[] = [];
const releasers: ChildProcess[] = [];

afterEach(() => {
  for (const releaser of releasers.splice(0)) releaser.kill();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe.skipIf(process.platform === 'win32')('a Claude transcript a step left as something other than a file', () => {
  // A listing names only files, but a step can put a FIFO at a listed path before the transcript is read from it.
  it('fails the read at once when a FIFO stands at the listed transcript path, instead of stalling the process', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'teamai-claude-fifo-'));
    dirs.push(root);
    const storageRoot = path.join(root, 'projects');
    const sid = '7f9c1a52-0000-4000-8000-000000000001';
    const transcript = path.join(storageRoot, '-home-user-project', `${sid}.jsonl`);
    fs.mkdirSync(path.dirname(transcript), { recursive: true });
    execFileSync('mkfifo', [transcript]);
    // A read that waits on the FIFO blocks this process, so another one opens it from three seconds on: such a read
    // then ends late, rather than never.
    releasers.push(spawn('sh', ['-c', 'sleep 3; while :; do exec 3<>"$1"; exec 3>&-; sleep 0.1; done', 'sh', transcript], { stdio: 'ignore' }));

    const start = Date.now();
    const read = new ClaudeCodeAdapter('claude-code', storageRoot).readSession({ sessionId: sid, filePath: transcript });

    await expect(read).rejects.toThrow(`${transcript} is a pipe, not a regular file, so teamai does not read it`);
    expect(Date.now() - start).toBeLessThan(1_000);
  });
});

describe('Claude session titles in the conversation list', () => {
  it('lists the same title it reads after migrating a long session', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'teamai-claude-title-'));
    dirs.push(root);
    const adapter = new ClaudeCodeAdapter('claude-code', path.join(root, 'projects'));
    const timestamp = '2026-01-10T09:00:00.000Z';
    const title = 'Recover a failed deployment';
    const sessionId = await adapter.writeSession({
      sessionId: '7f9c1a52-0000-4000-8000-000000000002',
      platform: 'codex',
      title,
      cwd: root,
      createdAt: timestamp,
      updatedAt: timestamp,
      messages: Array.from({ length: 210 }, (_, i) => ({
        role: i % 2 ? 'assistant' : 'user',
        content: [{ type: 'text', text: 'Check the logs' }],
        timestamp,
      })),
    });

    expect((await adapter.readSession({ sessionId })).title).toBe(title);
    const listed = (await adapter.listConversations()).find((item) => item.sessionId === sessionId);

    expect(listed?.title).toBe(title);
    // A later event or an incomplete append should not hide the saved summary.
    fs.appendFileSync(listed!.filePath!, '\n{"type":"last-prompt"}\n{"type":"summary","summary":');
    expect((await adapter.listConversations())[0]?.title).toBe(title);
  });

  it('uses the latest nonempty summary for both listing and reading', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'teamai-claude-summary-'));
    dirs.push(root);
    const project = path.join(root, '-project');
    fs.mkdirSync(project);
    const sessionId = '7f9c1a52-0000-4000-8000-000000000003';
    const records = ['First draft', 'Final plan', ''].map((summary) => JSON.stringify({ type: 'summary', summary }));

    fs.writeFileSync(path.join(project, sessionId + '.jsonl'), records.join('\n'));
    const adapter = new ClaudeCodeAdapter('claude-code', root);

    expect((await adapter.readSession({ sessionId })).title).toBe('Final plan');
    expect((await adapter.listConversations())[0]?.title).toBe('Final plan');
  });
});
