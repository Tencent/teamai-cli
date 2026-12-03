import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import fse from 'fs-extra';
import { parse as parseToml } from 'smol-toml';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { grokBackend, grokModelIdsIn, grokModelsIn, removeGrokModel, writeGrokModels, type GrokDeliveredModel, type GrokModel } from '../grok-models.js';

const dirs: string[] = [];

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

describe('grok model delivery', () => {
  const delivered = (): GrokDeliveredModel => ({
    provider: 'openai',
    model_id: 'team/default',
    name: 'Team',
    base_url: 'https://example.test/v1',
    api_key: 'secret',
  });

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

  it.skipIf(process.platform === 'win32')('makes an existing world-readable config owner-only, and leaves it whole when the write fails', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'grok-models-'));
    dirs.push(dir);
    const file = path.join(dir, 'config.toml');
    const original = '[session]\nauto_compact = true\n';

    await fs.writeFile(file, original, { mode: 0o644 });
    await fs.chmod(file, 0o644);
    const rename = vi.spyOn(fse, 'rename').mockRejectedValue(new Error('interrupted'));

    await expect(writeGrokModels(file, [delivered()], [], false)).rejects.toThrow(/interrupted/);
    expect(await fs.readFile(file, 'utf8')).toBe(original);
    expect((await fs.stat(file)).mode & 0o777).toBe(0o644);
    expect((await fs.readdir(dir)).filter((name) => name !== 'config.toml')).toEqual([]);
    rename.mockRestore();

    await writeGrokModels(file, [delivered()], [], false);

    expect((await fs.stat(file)).mode & 0o777).toBe(0o600);
    expect(await fs.readFile(file, 'utf8')).toContain('[session]\nauto_compact = true\n');
  });

  it('refuses a path that is not a regular file, instead of taking it for an empty config', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'grok-models-'));
    dirs.push(dir);
    const file = path.join(dir, 'config.toml');

    await fs.mkdir(file);

    await expect(writeGrokModels(file, [delivered()], [], false)).rejects.toThrow(/not a regular file/);
    expect((await fs.stat(file)).isDirectory()).toBe(true);
    expect(await fs.readdir(dir)).toEqual(['config.toml']);
  });

  it('keeps an array of tables that follows a managed model or the models table', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'grok-models-'));
    dirs.push(dir);
    const file = path.join(dir, 'config.toml');
    const ownedTable = 'name = "Old"\nbase_url = "https://old"\nmodel = "team/default"\napi_backend = "messages"\napi_key = "old"\n';
    const original = `[model."team/default"]\n${ownedTable}\n[[servers]]\nname = "mine"\n\n[models]\ndefault = "team/default"\n[[tools]]\nname = "mine too"\n`;
    await fs.writeFile(file, original);

    await writeGrokModels(file, [delivered()], ['team/default'], true, () => true);
    const written = await fs.readFile(file, 'utf8');

    expect(written.match(/\[\[servers\]\]/g)).toHaveLength(1);
    expect(written.match(/\[\[tools\]\]/g)).toHaveLength(1);
    expect(written).toContain('name = "mine too"');
    expect(grokModelsIn(written).get('team/default')?.name).toBe('Team');
  });

  it('leaves the blank lines inside a multiline value alone when it removes a model', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'grok-models-'));
    dirs.push(dir);
    const file = path.join(dir, 'config.toml');
    const note = '[session]\nnote = """\nline\n\n\nline\n"""\n';
    await fs.writeFile(file, note);

    await writeGrokModels(file, [delivered()], [], false, () => true);
    await writeGrokModels(file, [], ['team/default'], true, () => true);

    expect(await fs.readFile(file, 'utf8')).toContain(note);
  });

  it('does not treat a table with a field teamai never wrote as its own', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'grok-models-'));
    dirs.push(dir);
    const file = path.join(dir, 'config.toml');
    const original = '[model."team/default"]\nname = "Team"\nbase_url = "https://example.test/v1"\nmodel = "team/default"\napi_backend = "chat_completions"\napi_key = "secret"\ntemperature = 0.2\n';
    await fs.writeFile(file, original);
    const owned = (_id: string, value: GrokModel | undefined): boolean => value !== undefined;

    await expect(writeGrokModels(file, [delivered()], ['team/default'], true, owned)).rejects.toThrow(/not owned by teamai/);
    await writeGrokModels(file, [], ['team/default'], true, owned);
    expect(await fs.readFile(file, 'utf8')).toBe(original);
  });

  it.each([
    ['"default"', '"team/default" # the default'],
    ["'default'", "'team/default'"],
    ['default', '"team/default"'],
  ])('repairs a stale default behind a %s key', async (key, value) => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'grok-models-'));
    dirs.push(dir);
    const file = path.join(dir, 'config.toml');
    await fs.writeFile(file, `[models]\n${key} = ${value}\n`);

    await writeGrokModels(file, [{ ...delivered(), model_id: 'B', name: 'B' }], ['team/default'], true, () => true);

    expect(await fs.readFile(file, 'utf8')).toContain(`default = "B"`);
  });

  it('drops a stale default whose model id holds a #', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'grok-models-'));
    dirs.push(dir);
    const file = path.join(dir, 'config.toml');
    await fs.writeFile(file, '[models]\ndefault = "a#b" # removed model\n');

    await writeGrokModels(file, [{ ...delivered(), model_id: 'B', name: 'B' }], ['a#b'], true, () => true);

    expect(await fs.readFile(file, 'utf8')).not.toContain('a#b');
  });

  it('leaves a default that only looks like one inside a multiline value', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'grok-models-'));
    dirs.push(dir);
    const file = path.join(dir, 'config.toml');
    const settings = '[models]\nnote = """\ndefault = "A"\n"""\n';

    await fs.writeFile(file, settings);
    await writeGrokModels(file, [{ ...delivered(), model_id: 'A', name: 'A' }], [], true, () => true);
    const written = await fs.readFile(file, 'utf8');

    expect(written).toContain(settings);
    expect(parseToml(written)).toMatchObject({ models: { note: 'default = "A"\n', default: 'A' } });
  });

  it('refuses to replace an unmanaged table with the same id', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'grok-models-'));
    dirs.push(dir);
    const file = path.join(dir, 'config.toml');
    const original = '[model."team/default"]\nname = "Personal"\nbase_url = "https://personal"\nmodel = "team/default"\napi_backend = "messages"\napi_key = "mine"\n';
    await fs.writeFile(file, original);

    await expect(writeGrokModels(file, [delivered()], [], false)).rejects.toThrow(/not owned by teamai/);
    expect(await fs.readFile(file, 'utf8')).toBe(original);
  });

  it('replaces a managed table with a literal key or a trailing comment without duplicating it', async () => {
    for (const header of ['[model.\'team/default\'] # mine', '[model."team/default"] # mine']) {
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'grok-models-'));
      dirs.push(dir);
      const file = path.join(dir, 'config.toml');
      await fs.writeFile(file, `${header}\nname = "Old"\nbase_url = "https://old"\nmodel = "team/default"\napi_backend = "messages"\napi_key = "old"\n`);

      await writeGrokModels(file, [delivered()], ['team/default'], false, () => true);
      const written = await fs.readFile(file, 'utf8');

      expect(written.match(/\[model\./g)).toHaveLength(1);
      expect(parseToml(written)).toBeDefined();
      expect(grokModelsIn(written).get('team/default')?.name).toBe('Team');
    }
  });

  it('replaces every duplicate table for an owned id with one valid table', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'grok-models-'));
    dirs.push(dir);
    const file = path.join(dir, 'config.toml');
    const old = 'name = "Old"\nbase_url = "https://old"\nmodel = "team/default"\napi_backend = "messages"\napi_key = "old"\n';
    await fs.writeFile(file, `[model.'team/default']\n${old}\n[model."team/default"] # duplicate\n${old}`);

    await writeGrokModels(file, [delivered()], ['team/default'], false, () => true);
    const written = await fs.readFile(file, 'utf8');

    expect(written.match(/\[model\./g)).toHaveLength(1);
    expect(parseToml(written)).toBeDefined();
    expect(grokModelsIn(written).get('team/default')?.name).toBe('Team');
  });

  it('keeps a header-like line inside a multiline value intact', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'grok-models-'));
    dirs.push(dir);
    const file = path.join(dir, 'config.toml');
    const original = '[model."keep"]\nname = """hello\n[model."team/default"]\nname = "personal"\n"""\nbase_url = "https://keep"\nmodel = "keep"\napi_backend = "messages"\napi_key = "keep"\n';
    await fs.writeFile(file, original);

    expect(removeGrokModel(original, 'team/default')).toBe(original);

    await writeGrokModels(file, [delivered()], ['team/default'], false, () => true);
    const written = await fs.readFile(file, 'utf8');

    expect(written).toContain('[model."team/default"]\nname = "personal"\n"""');
    expect(written).toContain('api_key = "keep"');
    expect(parseToml(written)).toBeDefined();
  });

  it('reads literal keys and trailing comments', () => {
    const raw = '[model.\'x\'] # mine\nname = \'Personal\'\nbase_url = \'https://personal\'\nmodel = \'x\'\napi_backend = \'messages\'\napi_key = \'k\'\n';

    expect(grokModelsIn(raw).get('x')?.name).toBe('Personal');
  });

  it('repairs the default when a snapshot replaces the default model', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'grok-models-'));
    dirs.push(dir);
    const file = path.join(dir, 'config.toml');
    const owned = () => true;

    await writeGrokModels(file, [{ ...delivered(), model_id: 'A', name: 'A' }], [], true, owned);
    await writeGrokModels(file, [{ ...delivered(), model_id: 'B', name: 'B' }], ['A'], true, owned);

    const written = await fs.readFile(file, 'utf8');

    expect(written).toContain('default = "B"');
    expect(written).not.toContain('default = "A"');
    expect(grokModelsIn(written).has('A')).toBe(false);
    expect(grokModelsIn(written).has('B')).toBe(true);
  });

  it('keeps the default the member selected when the snapshot delivers that model again', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'grok-models-'));
    dirs.push(dir);
    const file = path.join(dir, 'config.toml');
    const a = { ...delivered(), model_id: 'A', name: 'A' };
    const b = { ...delivered(), model_id: 'B', name: 'B' };
    const owned = () => true;

    await writeGrokModels(file, [a, b], [], true, owned);
    await fs.writeFile(file, (await fs.readFile(file, 'utf8')).replace('default = "A"', 'default = "B"'));

    await writeGrokModels(file, [a, b], ['A', 'B'], true, owned);
    expect(await fs.readFile(file, 'utf8')).toContain('default = "B"');

    await writeGrokModels(file, [b], ['A', 'B'], false, owned);
    expect(await fs.readFile(file, 'utf8')).toContain('default = "B"');
  });

  it('drops the default when a snapshot removes every model', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'grok-models-'));
    dirs.push(dir);
    const file = path.join(dir, 'config.toml');
    const owned = () => true;

    await writeGrokModels(file, [delivered()], [], true, owned);
    await writeGrokModels(file, [], ['team/default'], true, owned);

    const written = await fs.readFile(file, 'utf8');

    expect(written).not.toMatch(/^\s*default\s*=/m);
    expect(grokModelsIn(written).size).toBe(0);
  });

  it('repairs a default whose model table was already removed', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'grok-models-'));
    dirs.push(dir);
    const file = path.join(dir, 'config.toml');
    await fs.writeFile(file, '[models]\ndefault = "A"\n');

    await writeGrokModels(file, [{ ...delivered(), model_id: 'B', name: 'B' }], ['A'], true, () => true);

    const written = await fs.readFile(file, 'utf8');

    expect(written).toContain('default = "B"');
    expect(written).not.toContain('default = "A"');
  });

  it('preserves a default for a model teamai never delivered', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'grok-models-'));
    dirs.push(dir);
    const file = path.join(dir, 'config.toml');
    await fs.writeFile(file, '[models]\ndefault = "builtin"\n');

    await writeGrokModels(file, [delivered()], [], true, () => true);

    expect(await fs.readFile(file, 'utf8')).toContain('default = "builtin"');
  });

  it('rejects an invalid merged config without touching the file', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'grok-models-'));
    dirs.push(dir);
    const file = path.join(dir, 'config.toml');
    const original = '[model."broken"\nname = "Personal"\n';
    await fs.writeFile(file, original);

    await expect(writeGrokModels(file, [delivered()], [], false)).rejects.toThrow(/not valid TOML/);
    expect(await fs.readFile(file, 'utf8')).toBe(original);
  });

  it('lists present model ids including member-edited tables and throws on invalid TOML', () => {
    const raw = [
      '[model."team/edited"]',
      'model = "team/edited"',
      'base_url = "https://example.test/v1"',
      'name = "Team"',
      'api_backend = "chat_completions"',
      'api_key = "secret"',
      'temperature = 0.2',
      '',
      '[model."team/subtable".extra]',
      'note = "mine"',
      '',
      '[model]',
      '"team/inline" = { name = "Inline" }',
    ].join('\n');

    expect(grokModelsIn(raw).size).toBe(0);
    expect([...grokModelIdsIn(raw)].sort()).toEqual(['team/edited', 'team/inline', 'team/subtable']);
    expect(() => grokModelIdsIn('note = """unfinished\n[model."team/default"]\n')).toThrow();
  });
});
