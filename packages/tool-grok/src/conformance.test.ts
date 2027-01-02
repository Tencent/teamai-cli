import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { describeFamily, fixtureText } from '@teamai/tool-testing/conformance';
import { facts } from './facts.js';
import { family } from './index.js';

const fixture = (name: string): string => fixtureText(new URL(`./fixtures/${name}`, import.meta.url));

describeFamily('tool-grok', family, {
  calls: {
    grok: {
      answered: { stdout: fixture('answered.json'), text: 'It uses Vitest.' },
      failed: { stdout: fixture('failed.json'), message: 'quota exceeded' },
    },
  },
  transcripts: {
    grok: {
      userText: 'It uses Vitest.',
      files: (target) => {
        const dir = path.join(target.store, encodeURIComponent(target.cwd), target.sessionId);

        return [
          [path.join(dir, 'summary.json'), fixture('summary.json')],
          [path.join(dir, 'updates.jsonl'), fixture('updates.jsonl')],
        ];
      },
    },
  },
  tokens: {
    'grok-usage': {
      text: fixture('usage.json'),
      place: (store, sessionId) => path.join(store, sessionId, 'usage.json'),
      tokens: { input: 10, output: 4, cacheRead: 1, cacheCreation: 2 },
    },
  },
  versions: { grok: { command: 'grok', stdout: 'grok 1.0.77\n', version: '1.0.77' } },
});

describe('grok session reads', () => {
  it.each(['missing', 'not a file'])('rejects a listed session whose transcript is %s', async (state) => {
    const store = await fs.mkdtemp(path.join(os.tmpdir(), 'teamai-grok-session-'));
    const cwd = path.join(store, 'project');
    const sessionId = 'ae0cbf69-01ad-4d7f-9027-1d437599eca3';
    const dir = path.join(store, encodeURIComponent(cwd), sessionId);
    const transcript = path.join(dir, 'updates.jsonl');

    try {
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(path.join(dir, 'summary.json'), JSON.stringify({ info: { id: sessionId, cwd }, num_chat_messages: 1 }));
      if (state === 'not a file') await fs.mkdir(transcript);

      const adapter = family.platforms.grok.adapter(store);

      expect(await adapter.listConversations(cwd)).toMatchObject([{ sessionId, filePath: transcript }]);
      await expect(adapter.readSession({ sessionId, projectPath: cwd, filePath: transcript })).rejects.toThrow('updates.jsonl');
    } finally {
      await fs.rm(store, { recursive: true, force: true });
    }
  });
});

describe('grok headless prompt', () => {
  const prompt = 'Classify this.';

  it('reports cached input from a Grok call alongside its input and output', () => {
    const stdout = JSON.stringify({ text: 'Vitest.', stopReason: 'end_turn', usage: { inputTokens: 20, outputTokens: 8, cacheReadTokens: 16, cache_read_input_tokens: 16 } });

    expect(family.launch.grok.call.read({ stdout, lastMessage: undefined })).toEqual({ ok: true, text: 'Vitest.', tokens: { input: 20, output: 8, cachedInput: 16 } });
  });

  it('places the prompt immediately after -p', () => {
    const call = family.launch.grok.call.args({ prompt, promptFile: '/scratch/prompt.md', lastMessageFile: '/scratch/last-message.txt', opencodeMajor: 1 });
    const step = family.launch.grok.step.args(
      { prompt, resultDir: '/scratch', streamsUsage: false },
      { interactive: false, opencodeMajor: 1 },
    );

    expect(call[call.indexOf('-p') + 1]).toBe(prompt);
    expect(step[step.indexOf('-p') + 1]).toBe(prompt);
    expect(facts.platforms.grok.resume('id1')).toBe('grok --resume id1');
  });
});
