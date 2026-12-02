import path from 'node:path';
import { describeFamily, fixtureText } from '@teamai/tool-testing/conformance';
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
