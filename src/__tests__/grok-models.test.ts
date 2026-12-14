import { describe, expect, it } from 'vitest';
import { grokBackend, grokModelOf, isGrokModelKey, readGrokConfig, setGrokDefault, spliceGrokModel } from '../grok-models.js';

const team = grokModelOf({
  provider: 'openai',
  model_id: 'team/default',
  name: 'Team',
  base_url: 'https://example.test/v1',
  api_key: 'secret',
  max_tokens: 1024,
});

describe('grok model delivery', () => {
  it.each(['a]b', 'a[b', 'a[]b'])('refuses the model id %s, whose brackets the table matcher cannot find again', (id) => {
    expect(isGrokModelKey(id)).toBe(false);
    expect(isGrokModelKey('team/default')).toBe(true);
  });

  it('maps a provider name onto Grok\'s api_backend', () => {
    expect(grokBackend('anthropic')).toBe('messages');
    expect(grokBackend('openai-responses')).toBe('responses');
    expect(grokBackend('openai')).toBe('chat_completions');
  });

  it('honors the explicit catalog protocol ahead of provider heuristics and model ids', () => {
    expect(grokBackend('自定义模型', { model_id: 'custom/claude', model_type: 'anthropic-messages' })).toBe('messages');
    expect(grokBackend('openai', { model_id: 'gpt-4o', model_type: 'openai-responses' })).toBe('responses');
    expect(grokBackend('自定义模型', { model_id: 'custom/gpt-6.1-sol', model_type: 'openai-completions' })).toBe('chat_completions');
    expect(grokBackend('openai-responses', { model_id: 'o3-mini', model_type: 'openai-completions' })).toBe('chat_completions');
    expect(grokBackend('openai', { model_id: 'gpt-5', model_type: 'openai-completions' })).toBe('chat_completions');
    expect(grokBackend('openai', { model_id: 'gpt-4o', model_type: 'openai-completions' })).toBe('chat_completions');
    expect(grokBackend('openai', { model_id: 'custom/gpt-6.1-sol' })).toBe('chat_completions');
    expect(grokBackend('openai', { model_id: 'o3-mini' })).toBe('chat_completions');
  });

  it('writes a model table into config.toml and reads the same fields back', () => {
    const written = setGrokDefault(spliceGrokModel('# kept\n[session]\nauto_compact = true\n', 'team/default', team), 'team/default');

    expect(written).toContain('# kept');
    expect(written).toContain('[session]');
    expect(spliceGrokModel(written, 'team/default', team)).toBe(written);
    expect(readGrokConfig(written)).toEqual({
      defaultModel: 'team/default',
      models: new Map([['team/default', {
        model: 'team/default',
        base_url: 'https://example.test/v1',
        name: 'Team',
        api_backend: 'chat_completions',
        api_key: 'secret',
        max_completion_tokens: 1024,
      }]]),
    });
  });

  it.each([
    ['a header with a trailing comment', '[model."team/default"] # mine\nmodel = "old"\n'],
    ['a single-quoted key', "[ model . 'team/default' ]\nmodel = \"old\"\n"],
  ])('replaces and removes a table written with %s', (_name, table) => {
    const source = `${table}\n[session]\nauto_compact = true\n`;
    const replaced = spliceGrokModel(source, 'team/default', team);

    expect(readGrokConfig(replaced).models.get('team/default')).toMatchObject({ model: 'team/default' });
    expect(replaced.match(/team\/default"?'?\s*\]/g)).toHaveLength(1);
    expect(readGrokConfig(spliceGrokModel(replaced, 'team/default', null)).models.size).toBe(0);
    expect(spliceGrokModel(replaced, 'team/default', null)).toContain('[session]\nauto_compact = true');
  });

  it('leaves a header-like line inside a multiline value alone', () => {
    const source = 'note = """\n[model."team/default"]\nmodel = "inside"\n"""\n';
    const written = spliceGrokModel(source, 'team/default', team);

    expect(written.startsWith(source)).toBe(true);
    expect(readGrokConfig(written).models.get('team/default')).toMatchObject({ model: 'team/default' });
    expect(spliceGrokModel(written, 'team/default', null).trimEnd()).toBe(source.trimEnd());
  });

  it('sets, replaces and removes [models] default without touching its other keys', () => {
    const added = setGrokDefault('[session]\nauto_compact = true\n', 'a');

    expect(readGrokConfig(added).defaultModel).toBe('a');
    const shared = setGrokDefault('[models]\nfallback = "x"\n', 'a');

    expect(readGrokConfig(shared).defaultModel).toBe('a');
    const replaced = setGrokDefault(shared, 'b');

    expect(readGrokConfig(replaced).defaultModel).toBe('b');
    const cleared = setGrokDefault(replaced, null);

    expect(readGrokConfig(cleared).defaultModel).toBeUndefined();
    expect(cleared).toContain('fallback = "x"');
    expect(setGrokDefault(added, null)).not.toContain('[models]');
  });
});
