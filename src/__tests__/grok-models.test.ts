import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { grokBackend, grokModelsIn, writeGrokModels } from '../grok-models.js';

const dirs: string[] = [];

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

describe('grok model delivery', () => {
  it('maps a provider name onto Grok\'s api_backend', () => {
    expect(grokBackend('anthropic')).toBe('messages');
    expect(grokBackend('openai-responses')).toBe('responses');
    expect(grokBackend('openai')).toBe('chat_completions');
  });

  it('writes a model table into config.toml and reads the same fields back', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'grok-models-'));
    dirs.push(dir);
    const file = path.join(dir, 'config.toml');
    await fs.writeFile(file, '# kept\n[session]\nauto_compact = true\n');

    await writeGrokModels(file, [{
      provider: 'openai',
      model_id: 'team/default',
      name: 'Team',
      base_url: 'https://example.test/v1',
      api_key: 'secret',
      max_tokens: 1024,
    }], [], false);

    const written = await fs.readFile(file, 'utf8');

    expect(written).toContain('# kept');
    expect(written).toContain('[session]');
    expect(written).toContain('default = "team/default"');
    const models = grokModelsIn(written);

    expect(models.get('team/default')).toEqual({
      model: 'team/default',
      base_url: 'https://example.test/v1',
      name: 'Team',
      api_backend: 'chat_completions',
      api_key: 'secret',
      max_completion_tokens: 1024,
    });
  });

  it('creates a new config with owner-only permissions', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'grok-models-'));
    dirs.push(dir);
    const file = path.join(dir, '.grok', 'config.toml');

    await writeGrokModels(file, [{
      provider: 'openai',
      model_id: 'team/default',
      name: 'Team',
      base_url: 'https://example.test/v1',
      api_key: 'secret',
    }], [], false);

    if (process.platform !== 'win32') expect((await fs.stat(file)).mode & 0o777).toBe(0o600);
  });
});
