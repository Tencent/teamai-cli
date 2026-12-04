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

describe('grok headless prompt', () => {
  const prompt = 'Classify this.';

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
