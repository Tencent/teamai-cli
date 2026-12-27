import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ home: '' }));
vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  return { ...actual, homedir: () => mocks.home, default: { ...actual, homedir: () => mocks.home } };
});

import { typedIn } from '../skill-use.js';
import type { Message } from '@teamai/tool-core/sessions/ir';
import { CodexAdapter } from '@teamai/tool-core/formats/codex';
import { getAdapter, SESSION_HOST } from '../session-flow/adapters/index.js';

const ID = '019a0000-0000-7000-8000-0000000000cc';

let root = '';
beforeEach(() => {
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'teamai-codex-title-')));
  mocks.home = path.join(root, 'home');
});
afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

function plantRollout(cwd: string, typed: string, events: object[] = [], injected?: string, responseTurn: string | null = 'typed-turn'): void {
  const day = path.join(mocks.home, '.codex', 'sessions', '2026', '10', '20');
  fs.mkdirSync(day, { recursive: true });
  fs.writeFileSync(path.join(day, `rollout-2026-10-20T12-00-00-${ID}.jsonl`), [
    { type: 'session_meta', payload: { id: ID, timestamp: '2026-10-20T10:00:00.000Z', cwd, originator: 'codex_cli_rs', cli_version: '0.163.0' } },
    { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: injected ?? `# AGENTS.md instructions for ${cwd}\n\n<INSTRUCTIONS>\nAlways write tests.\n</INSTRUCTIONS>` }] } },
    { type: 'response_item', payload: {
      type: 'message',
      role: 'user',
      ...(responseTurn ? { internal_chat_message_metadata_passthrough: { turn_id: responseTurn } } : {}),
      content: [{ type: 'input_text', text: typed }],
    } },
    ...events,
    { type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Fixed.' }] } },
  ].map((record) => `${JSON.stringify({ timestamp: '2026-10-20T10:00:01.000Z', ...record })}\n`).join(''));
}

describe('Codex session titles', () => {
  it.each([
    { type: 'user_message', message: 'Fix the retry loop.' },
    { type: 'item_completed', item: { type: 'UserMessage', content: [{ type: 'text', text: 'Fix the retry loop.' }] } },
  ])('preserves injected text without treating it as typed input with $type events', async (payload) => {
    plantRollout(path.join(root, 'app'), 'Fix the retry loop.', [{ type: 'event_msg', payload }]);
    const read = await getAdapter('codex').readSession({ sessionId: ID });

    expect(read.messages[0]?.metadata?.synthetic).toBe(true);
    expect(read.messages[0]?.content[0]).toMatchObject({ type: 'text', text: expect.stringContaining('Always write tests.') });
    expect(read.messages.flatMap((message) => message.content.map((block) => typedIn(message, block))).filter(Boolean))
      .toEqual(['Fix the retry loop.']);
  });

  it.each([
    { hasPrompt: true, injected: 'Injected instructions only' },
    { hasPrompt: false, injected: 'Injected instructions only' },
    { hasPrompt: false, injected: 'Migrated session from claude-code' },
  ])('keeps $injected out of typed prompts across a copy to Codex (hasPrompt=$hasPrompt)', async ({ hasPrompt, injected }) => {
    const codex = new CodexAdapter('codex', path.join(mocks.home, '.codex', 'sessions'), { ...SESSION_HOST, executablesOf: () => [] });
    const prompt: Message = { role: 'user', content: [{ type: 'text', text: 'Continue.' }] };
    const sessionId = await codex.writeSession({
      sessionId: ID, platform: 'claude-code', cwd: root, title: '', createdAt: '2026-10-20T10:00:00Z', updatedAt: '2026-10-20T10:00:01Z',
      messages: [
        { role: 'user', content: [{ type: 'text', text: injected }], metadata: { isMeta: true } },
        { ...prompt, metadata: { synthetic: true } },
        ...hasPrompt ? [prompt] : [],
        { role: 'assistant', content: [{ type: 'text', text: 'Done.' }] },
      ],
    });
    const read = await codex.readSession({ sessionId });

    expect(read.messages.map((message) => message.role)).toEqual(hasPrompt
      ? ['user', 'user', 'user', 'assistant']
      : ['user', 'user', 'assistant']);
    expect(read.messages[0]?.content[0]).toMatchObject({ text: injected });
    expect(read.messages.at(-1)?.content[0]).toMatchObject({ text: 'Done.' });
    expect(read.messages.slice(0, 2).map((message) => message.metadata?.synthetic)).toEqual([true, true]);
    expect(read.messages.flatMap((message) => message.content.map((block) => typedIn(message, block))).filter(Boolean))
      .toEqual(hasPrompt ? ['Continue.'] : []);
  });

  it('does not spend a typed turn match on earlier injected text with the same words', async () => {
    const text = 'Continue.';
    plantRollout(path.join(root, 'app'), text, [
      { type: 'event_msg', payload: { type: 'user_message', message: text } },
      {
        type: 'event_msg',
        payload: { type: 'item_completed', turn_id: 'typed-turn', item: { type: 'UserMessage', content: [{ type: 'text', text }] } },
      },
    ], text);

    const read = await getAdapter('codex').readSession({ sessionId: ID });

    expect(read.messages.slice(0, 2).map((message) => message.metadata?.synthetic === true)).toEqual([true, false]);
  });

  it('falls back to scoped text matching when response turn metadata is absent', async () => {
    const text = 'Fix the retry loop.';
    plantRollout(path.join(root, 'app'), text, [{
      type: 'event_msg',
      payload: { type: 'item_completed', turn_id: 'typed-turn', item: { type: 'UserMessage', content: [{ type: 'text', text }] } },
    }], undefined, null);

    const read = await getAdapter('codex').readSession({ sessionId: ID });

    expect(read.messages.slice(0, 2).map((message) => message.metadata?.synthetic === true)).toEqual([true, false]);
  });

  it('preserves separate scoped and unscoped completed prompts with identical text', async () => {
    const text = 'Continue.';
    plantRollout(path.join(root, 'app'), text, [
      { type: 'event_msg', payload: { type: 'item_completed', item: { type: 'UserMessage', content: [{ type: 'text', text }] } } },
      {
        type: 'event_msg',
        payload: { type: 'item_completed', turn_id: 'typed-turn', item: { type: 'UserMessage', content: [{ type: 'text', text }] } },
      },
    ], text);

    const read = await getAdapter('codex').readSession({ sessionId: ID });

    expect(read.messages.slice(0, 2).map((message) => message.metadata?.synthetic === true)).toEqual([false, false]);
  });

  it('are the member\'s own first line, also when it starts with the file it names', async () => {
    const cwd = path.join(root, 'app');
    plantRollout(cwd, '/work/app/src/client.ts drops the retry header\nFix it and add a test.');
    const codex = getAdapter('codex');

    const [listed] = await codex.listConversations();
    const read = await codex.readSession({ sessionId: ID });

    expect(listed?.title).toBe('/work/app/src/client.ts drops the retry header');
    expect(read.title).toBe('/work/app/src/client.ts drops the retry header');
  });
});
