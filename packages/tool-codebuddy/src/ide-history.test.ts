import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { listIdeHistoryRoots, readIdeConversation, readIdeConversations, writeIdeSession } from './ide-history.js';
import { buildWorkspace, defaultInstanceHistory, ideDataIn, instanceHistory, workspaceFolderOf, type FixtureConv } from './testing/ide-history.js';

const dirs: string[] = [];
const releasers: ChildProcess[] = [];

afterEach(() => {
  for (const releaser of releasers.splice(0)) releaser.kill();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

/**
 * A FIFO at `file`, which another process opens and closes again and again from three seconds on, so a read that
 * waits on it ends then, rather than never.
 */
function fifoAt(file: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  execFileSync('mkfifo', [file]);
  releasers.push(spawn('sh', ['-c', 'sleep 3; while :; do exec 3<>"$1"; exec 3>&-; sleep 0.1; done', 'sh', file], { stdio: 'ignore' }));
}

function timed<T>(read: () => T): { value: T; ms: number } {
  const start = Date.now();
  const value = read();

  return { value, ms: Date.now() - start };
}

describe.skipIf(process.platform === 'win32')('CodeBuddy IDE history a step left as something other than files', () => {
  it('reads no conversations at once when a FIFO stands at the history index', () => {
    const historyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'teamai-ide-fifo-'));
    dirs.push(historyDir);
    fifoAt(path.join(historyDir, 'index.json'));

    const read = timed(() => readIdeConversations(historyDir));

    expect(read.value).toEqual([]);
    expect(read.ms).toBeLessThan(1_000);
  });

  it('skips a FIFO left at a conversation index or a message file, at once', () => {
    const convDir = fs.mkdtempSync(path.join(os.tmpdir(), 'teamai-ide-fifo-'));
    dirs.push(convDir);
    fifoAt(path.join(convDir, 'index.json'));
    fifoAt(path.join(convDir, 'messages', 'm1.json'));

    const read = timed(() => readIdeConversation(convDir));

    expect(read.value).toEqual([]);
    expect(read.ms).toBeLessThan(1_000);
  });
});

describe('the CodeBuddy IDE history in its data directory', () => {
  let tmpHome: string;

  beforeEach(() => {
    tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'teamai-cbide-'));
    dirs.push(tmpHome);
    vi.stubEnv('TEAMAI_CODEBUDDY_IDE_DATA', ideDataIn(tmpHome));
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  describe('listIdeHistoryRoots', () => {
    it('covers both layouts, including the default instance without an instId level', () => {
      fs.mkdirSync(instanceHistory(tmpHome), { recursive: true });
      fs.mkdirSync(defaultInstanceHistory(tmpHome), { recursive: true });

      const roots = listIdeHistoryRoots();
      expect(roots).toContain(instanceHistory(tmpHome));
      expect(roots).toContain(defaultInstanceHistory(tmpHome));
    });

    it('returns empty when CodeBuddy IDE has never been launched', () => {
      expect(listIdeHistoryRoots()).toEqual([]);
    });
  });

  it('keeps the earlier tool name when a later turn reuses a call ID', async () => {
    const target = path.join(tmpHome, 'reused-call');
    fs.mkdirSync(target);
    fs.mkdirSync(instanceHistory(tmpHome), { recursive: true });
    const timestamp = '2026-01-01T00:00:00.000Z';
    const written = writeIdeSession({
      sessionId: 'reused-call',
      platform: 'codex',
      cwd: target,
      title: 'Two turns',
      createdAt: timestamp,
      updatedAt: timestamp,
      messages: [
        { role: 'assistant', messageId: 'step', content: [{ type: 'tool_call', callId: 'call_0', toolName: 'Read', arguments: {} }] },
        { role: 'user', content: [{ type: 'tool_result', callId: 'call_0', content: 'first', isError: false }] },
        { role: 'assistant', messageId: 'step', content: [{ type: 'tool_call', callId: 'call_0', toolName: 'Bash', arguments: {} }] },
        { role: 'user', content: [{ type: 'tool_result', callId: 'call_0', content: 'second', isError: true }] },
        { role: 'assistant', messageId: 'Step', content: [{ type: 'text', text: 'Done' }] },
      ],
    }, target);
    expect(written.synced).toBe(1);
    const messages = readIdeConversation(path.join(instanceHistory(tmpHome), workspaceFolderOf(target), written.convId!));
    const calls = messages.flatMap((message) => message.content.filter((block) => block.type === 'tool-call'));
    expect(calls.map((call) => call.toolName)).toEqual(['Read', 'Bash']);
    expect(new Set(messages.map((message) => message.id.toLowerCase())).size).toBe(5);
    const results = messages.flatMap((message) => message.content.filter((block) => block.type === 'tool-result'));
    expect(results.map((result) => result.toolName)).toEqual(['Read', 'Bash']);
  });

  it('keeps separate images when their names differ only in case', () => {
    fs.mkdirSync(instanceHistory(tmpHome), { recursive: true });
    const labels = ['Shot.png', 'SHOT-1.PNG', 'shot.png'];
    const timestamp = '2026-01-01T00:00:00.000Z';
    const written = writeIdeSession({
      sessionId: 'images',
      platform: 'codebuddy-ide',
      cwd: tmpHome,
      title: 'Screenshots',
      createdAt: timestamp,
      updatedAt: timestamp,
      messages: labels.map((label) => ({
        role: 'user',
        content: [{ type: 'image', label, mimeType: 'image/png', data: Buffer.from(label).toString('base64') }],
      })),
    }, tmpHome);
    const dir = path.join(instanceHistory(tmpHome), workspaceFolderOf(tmpHome), written.convId!);
    const files = readIdeConversation(dir).map((message) => path.basename(String(message.content[0].image)));
    expect(new Set(files.map((file) => file.toLowerCase())).size).toBe(labels.length);
    expect(files.map((file) => fs.readFileSync(path.join(dir, 'assets', file), 'utf8'))).toEqual(labels);
  });

  describe('readIdeConversation', () => {
    it('follows the message order from index.json, not filename order', () => {
      const cwd = '/tmp/project-a';
      const conv: FixtureConv = {
        id: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa1',
        name: 'order test',
        messages: [
          { id: 'zzz', role: 'user', content: [{ type: 'text', text: 'first' }] },
          { id: 'aaa', role: 'assistant', content: [{ type: 'text', text: 'second' }] },
        ],
      };
      const wsDir = buildWorkspace(instanceHistory(tmpHome), cwd, [conv]);
      const convDir = path.join(wsDir, conv.id);

      const messages = readIdeConversation(convDir);
      expect(messages.map((m) => m.content[0]?.text)).toEqual(['first', 'second']);
    });

    it('stops at the limit so listing does not read whole conversations', () => {
      const cwd = '/tmp/project-a';
      const conv: FixtureConv = {
        id: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa2',
        name: 'limit test',
        messages: Array.from({ length: 10 }, (_, i) => ({
          id: `m${i}`,
          role: 'user',
          content: [{ type: 'text', text: `msg-${i}` }],
        })),
      };
      const wsDir = buildWorkspace(instanceHistory(tmpHome), cwd, [conv]);
      const convDir = path.join(wsDir, conv.id);

      expect(readIdeConversation(convDir, 3)).toHaveLength(3);
    });
  });
});
