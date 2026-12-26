import fse from 'fs-extra';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ModelProfileSchema, profileAgents, resolveProfile } from '../models/profile.js';
import { activeModelProfiles, isModelProfileManaged, refusedLegacyValueKeys, refuseLegacyValue, restoreModelProfiles, switchModelProfile } from '../models/switch.js';
import { codexContainerHash, codexManagedContainer, renderTeamaiProviderBlock } from '../models/codex-config.js';
import { entryHash } from '../resources/mcp-format.js';
import { saveToolHomes } from '../tool-home.js';
import { parseJsonAs } from '../utils/json.js';

let home: string;
let originalEnv: Record<string, string | undefined>;

// Claude reads ANTHROPIC_* and provider flags from the shell. Clear whatever
// the host (for example a Claude Code session) injected so tests are hermetic.
const SHELL_KEYS = (key: string) => key.startsWith('ANTHROPIC_') || key.startsWith('CLAUDE_CODE_USE_')
  || key === 'CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY';

beforeEach(async () => {
  const keys = ['HOME', 'SHELL', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'XDG_CONFIG_HOME', 'OPENCODE_CONFIG', 'PI_CODING_AGENT_DIR', 'OMP_PROFILE', 'PI_PROFILE', 'PI_CONFIG_DIR', 'TEAMAI_TEST_MODEL_KEY', 'ZDOTDIR',
    ...Object.keys(process.env).filter(SHELL_KEYS)];
  originalEnv = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  for (const key of keys) delete process.env[key];
  home = await fse.mkdtemp(path.join(os.tmpdir(), 'teamai-model-switch-'));
  process.env.HOME = home;
  process.env.XDG_CONFIG_HOME = path.join(home, '.config');
});

afterEach(async () => {
  for (const key of Object.keys(process.env).filter(SHELL_KEYS)) delete process.env[key];
  for (const [key, value] of Object.entries(originalEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await fse.remove(home);
});

function routed(
  routes: Record<string, string[]>,
  options: { env?: string; model?: string; baseUrl?: string; id?: string } = {},
) {
  const groups: Array<{ protocols: string[]; models: string[] }> = [];
  for (const model of new Set(Object.values(routes).flat())) {
    const protocols = Object.entries(routes).filter(([, models]) => models.includes(model)).map(([protocol]) => protocol);
    let group = groups.find((item) => item.protocols.join('|') === protocols.join('|'));
    if (!group) {
      group = { protocols, models: [] };
      groups.push(group);
    }
    group.models.push(model);
  }
  const id = options.id ?? 'tokenhub';
  const baseUrl = options.baseUrl ?? 'https://gateway.example.test';
  const profile = ModelProfileSchema.parse({
    id, name: 'TokenHub', base_url: baseUrl,
    api_key: '${API_KEY}', model_groups: groups,
  });
  return resolveProfile({ source: 'team', profile, team: 'demo-team' }, {
    [`team:${id}@${new URL(baseUrl).origin}`]: { API_KEY: options.env ? { env: options.env } : { value: 'local-secret' } },
  }, options.model);
}

const claudeFile = () => path.join(home, '.claude', 'settings.json');
const codexFile = () => path.join(home, '.codex', 'config.toml');
const openCodeFile = () => path.join(home, '.config', 'opencode', 'opencode.json');
const piFile = () => path.join(home, '.pi', 'agent', 'models.json');
const manifestFile = () => path.join(home, '.teamai', 'models', 'managed.json');
const museFile = () => path.join(home, '.config', 'muse', 'settings.json');
const museKeyFile = () => path.join(home, '.teamai', 'models', 'env.sh');
const agyFile = () => path.join(home, '.gemini', 'antigravity-cli', 'settings.json');
const agyKeyFile = () => path.join(home, '.teamai', 'models', 'agy-env.sh');

describe('Antigravity CLI model switching', () => {
  it('points agy at a Gemini route, hands new shells an agy function with the key and endpoint, and restores both', async () => {
    process.env.SHELL = '/bin/zsh';
    const original = { model: 'Gemini 3.8 Flash (Low)', altScreenMode: true };
    await fse.outputJson(agyFile(), original);

    expect((await switchModelProfile(routed({ 'openai-responses': ['glm-5.3'] }), ['agy']))[0].status).toBe('unsupported');

    const [result] = await switchModelProfile(routed({ gemini: ['gemini-3.8-flash', 'gemini-4-argon'] }), ['agy']);
    expect(result.status).toBe('switched');
    expect(result.warning).toContain('open a new shell before running agy');
    // agy takes a model only from its own catalog, by display name, so the member's pick stays.
    expect(await fse.readJson(agyFile())).toEqual({ model: 'Gemini 3.8 Flash (Low)', altScreenMode: true, modelProvider: 'gemini' });
    expect((await fse.stat(agyKeyFile())).mode & 0o777).toBe(0o600);
    expect(await fse.readFile(path.join(home, '.zshenv'), 'utf8')).toContain(`. '${agyKeyFile()}'`);

    const [restored] = await restoreModelProfiles(['agy']);
    expect(restored.status).toBe('restored');
    expect(await fse.readJson(agyFile())).toEqual(original);
    expect(await fse.pathExists(agyKeyFile())).toBe(false);
    expect(await fse.readFile(path.join(home, '.zshenv'), 'utf8')).not.toContain(agyKeyFile());
  });

  // agy reads the key and a custom endpoint only from GEMINI_API_KEY and GOOGLE_GEMINI_BASE_URL, which Gemini CLI reads too.
  it.skipIf(process.platform === 'win32')("hands the gateway to agy alone, over the member's own key, and leaves Gemini CLI's environment alone", async () => {
    process.env.SHELL = '/bin/zsh';
    await fse.outputJson(agyFile(), {});
    await switchModelProfile(routed({ gemini: ['gemini-3.8-flash'] }), ['agy']);
    const bin = path.join(home, 'bin');
    await fse.outputFile(path.join(bin, 'agy'), '#!/bin/sh\necho "agy: $GEMINI_API_KEY $GOOGLE_GEMINI_BASE_URL"\n', { mode: 0o755 });
    await fse.outputFile(path.join(bin, 'gemini'), '#!/bin/sh\necho "gemini: $GEMINI_API_KEY ${GOOGLE_GEMINI_BASE_URL:-no-gateway}"\n', { mode: 0o755 });

    // As zsh loads ~/.zshenv, with teamai's block, before the ~/.zshrc where the member exports their own key.
    const shell = spawnSync('bash', ['-c', `. '${agyKeyFile()}'; export GEMINI_API_KEY=member-own-key; agy; gemini`], {
      env: { PATH: `${bin}:/usr/bin:/bin` }, encoding: 'utf8',
    });

    expect(shell.stdout).toBe('agy: local-secret https://gateway.example.test\ngemini: member-own-key no-gateway\n');
  });

  it.skipIf(process.platform === 'win32')('hands the gateway to agy when the member defined an agy alias before the block', async () => {
    process.env.SHELL = '/bin/zsh';
    await fse.outputJson(agyFile(), {});
    await switchModelProfile(routed({ gemini: ['gemini-3.8-flash'] }), ['agy']);
    const bin = path.join(home, 'bin');
    await fse.outputFile(path.join(bin, 'agy'), '#!/bin/sh\necho "agy: $GEMINI_API_KEY $GOOGLE_GEMINI_BASE_URL"\n', { mode: 0o755 });

    // An alias is expanded as each line is read, so it would turn the block's function definition into a syntax error.
    const shell = spawnSync('bash', ['-c', `shopt -s expand_aliases\nalias agy='agy --resume'\n. '${agyKeyFile()}'\nagy`], {
      env: { HOME: home, PATH: `${bin}:/usr/bin:/bin` }, encoding: 'utf8',
    });

    expect(shell.stderr).not.toContain('syntax error');
    expect(shell.stdout).toBe('agy: local-secret https://gateway.example.test\n');
  });

  it('keeps Muse Code switched when agy is restored', async () => {
    process.env.SHELL = '/bin/zsh';
    await fse.outputJson(museFile(), { schema_version: 1 });
    await fse.outputJson(agyFile(), {});
    await switchModelProfile(routed({ 'openai-responses': ['glm-5.3'] }), ['muse']);
    await switchModelProfile(routed({ gemini: ['gemini-3.8-flash'] }, { id: 'gemini-hub' }), ['agy']);

    await restoreModelProfiles(['agy']);
    const zshenv = await fse.readFile(path.join(home, '.zshenv'), 'utf8');
    expect(zshenv).toContain(`. '${museKeyFile()}'`);
    expect(zshenv).not.toContain(agyKeyFile());
    expect(await fse.readFile(museKeyFile(), 'utf8')).toBe("export META_API_KEY='local-secret'\n");
  });

  it('is not offered a profile that serves no Gemini route, and OpenCode, Pi and OMP are not offered a Gemini-only one', () => {
    const geminiOnly = ModelProfileSchema.parse({
      id: 'g', name: 'G', base_url: 'https://gateway.example.test', api_key: '${API_KEY}',
      model_groups: [{ protocols: ['gemini'], models: ['gemini-3.8-flash'] }],
    });
    expect(profileAgents(geminiOnly)).toEqual(['agy']);
  });
});

describe('Claude model switching', () => {
  it('offers all Anthropic route models in modelPicker and restores prior settings', async () => {
    const original = { model: 'personal', modelPicker: { options: [{ model: 'personal' }] }, env: { KEEP_ME: 'yes', CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY: '1' } };
    await fse.outputJson(claudeFile(), original);
    const profile = routed({ anthropic: ['claude-opus-4-8', 'claude-sonnet-4-6', 'deepseek-v4-flash'] });
    expect((await switchModelProfile(profile, ['claude']))[0].status).toBe('switched');
    const active = await fse.readJson(claudeFile());
    expect(active.model).toBe('claude-opus-4-8');
    expect(active.modelPicker).toEqual({
      options: [{ model: 'claude-opus-4-8' }, { model: 'claude-sonnet-4-6' }, { model: 'deepseek-v4-flash' }],
      replaceBuiltInOptions: true,
    });
    expect(active.env).toEqual({
      KEEP_ME: 'yes',
      CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY: '0',
      ANTHROPIC_BASE_URL: 'https://gateway.example.test',
      ANTHROPIC_AUTH_TOKEN: 'local-secret',
      ANTHROPIC_DEFAULT_OPUS_MODEL: 'claude-opus-4-8',
      ANTHROPIC_DEFAULT_SONNET_MODEL: 'claude-sonnet-4-6',
      ANTHROPIC_DEFAULT_HAIKU_MODEL: 'claude-opus-4-8',
    });
    expect((await restoreModelProfiles(['claude']))[0].status).toBe('restored');
    expect(await fse.readJson(claudeFile())).toEqual(original);
  });

  it('points every Claude model family at the default when the gateway has no Claude models', async () => {
    await fse.ensureDir(path.join(home, '.claude'));
    const profile = routed({ anthropic: ['glm-5.3', 'deepseek-v4-flash'] }, { model: 'deepseek-v4-flash' });
    expect((await switchModelProfile(profile, ['claude']))[0].status).toBe('switched');
    const active = await fse.readJson(claudeFile());
    expect(active.model).toBe('deepseek-v4-flash');
    expect(active.modelPicker.options.map((row: { model: string }) => row.model)).toEqual(['deepseek-v4-flash', 'glm-5.3']);
    expect(active.env.ANTHROPIC_DEFAULT_OPUS_MODEL).toBe('deepseek-v4-flash');
    expect(active.env.ANTHROPIC_DEFAULT_SONNET_MODEL).toBe('deepseek-v4-flash');
    expect(active.env.ANTHROPIC_DEFAULT_HAIKU_MODEL).toBe('deepseek-v4-flash');
  });

  it('removes conflicting Claude auth, headers, and ANTHROPIC_MODEL only while managed', async () => {
    const original = { permissions: { allow: ['Read'] }, env: { ANTHROPIC_API_KEY: 'personal-key', ANTHROPIC_CUSTOM_HEADERS: 'X-Private: user', ANTHROPIC_MODEL: 'personal-model', KEEP_ME: 'yes' } };
    await fse.outputJson(claudeFile(), original);
    expect((await switchModelProfile(routed({ anthropic: ['claude-opus-4-8'] }), ['claude']))[0].status).toBe('switched');
    const active = await fse.readJson(claudeFile());
    expect(active.permissions).toEqual({ allow: ['Read'] });
    expect(active.env).not.toHaveProperty('ANTHROPIC_API_KEY');
    expect(active.env).not.toHaveProperty('ANTHROPIC_CUSTOM_HEADERS');
    expect(active.env).not.toHaveProperty('ANTHROPIC_MODEL');
    expect((await restoreModelProfiles(['claude']))[0].status).toBe('restored');
    expect(await fse.readJson(claudeFile())).toEqual(original);
  });

  it('switches but warns when the shell overrides Claude settings', async () => {
    await fse.ensureDir(path.join(home, '.claude'));
    process.env.ANTHROPIC_BASE_URL = 'https://host-app.example.test';
    const [result] = await switchModelProfile(routed({ anthropic: ['claude-opus-4-8'] }), ['claude']);
    expect(result.status).toBe('switched');
    expect(result.warning).toMatch(/ANTHROPIC_BASE_URL/);
    expect((await fse.readJson(claudeFile())).env.ANTHROPIC_BASE_URL).toBe('https://gateway.example.test');
  });

  it('warns about any shell value that differs from what TeamAI writes', async () => {
    await fse.outputJson(claudeFile(), { env: { ANTHROPIC_BASE_URL: 'https://old.example.test' } });
    const profile = routed({ anthropic: ['new-model'] });
    // Matching the old settings.json value does not make an exported value harmless.
    process.env.ANTHROPIC_BASE_URL = 'https://old.example.test';
    expect((await switchModelProfile(profile, ['claude'], { dryRun: true }))[0].warning).toMatch(/ANTHROPIC_BASE_URL/);
    process.env.ANTHROPIC_BASE_URL = 'https://gateway.example.test';
    process.env.ANTHROPIC_AUTH_TOKEN = 'local-secret';
    const [result] = await switchModelProfile(profile, ['claude']);
    expect(result.status).toBe('switched');
    expect(result.warning).toBeUndefined();
  });

  it('refuses while settings.json selects another provider, and warns for a shell provider flag', async () => {
    const original = { env: { CLAUDE_CODE_USE_BEDROCK: '1', ANTHROPIC_BASE_URL: 'https://old.example.test' } };
    await fse.outputJson(claudeFile(), original);
    const profile = routed({ anthropic: ['new-model'] });
    expect((await switchModelProfile(profile, ['claude']))[0].status).toBe('skipped');
    expect(await fse.readJson(claudeFile())).toEqual(original);
    await fse.outputJson(claudeFile(), {});
    process.env.CLAUDE_CODE_USE_VERTEX = '1';
    const [result] = await switchModelProfile(profile, ['claude']);
    expect(result.status).toBe('switched');
    expect(result.warning).toMatch(/CLAUDE_CODE_USE_VERTEX/);
  });

  it('temporarily clears server-delivered Claude custom model selection', async () => {
    const original = { env: {
      ANTHROPIC_BASE_URL: 'https://server.example.test',
      ANTHROPIC_AUTH_TOKEN: 'server-token',
      ANTHROPIC_CUSTOM_MODEL_OPTION: 'server-model',
      ANTHROPIC_CUSTOM_MODEL_OPTION_NAME: 'Server Model',
    } };
    await fse.outputJson(claudeFile(), original);
    expect((await switchModelProfile(routed({ anthropic: ['new-model'] }), ['claude']))[0].status).toBe('switched');
    const active = await fse.readJson(claudeFile());
    expect(active.env).not.toHaveProperty('ANTHROPIC_CUSTOM_MODEL_OPTION');
    expect(active.env).not.toHaveProperty('ANTHROPIC_CUSTOM_MODEL_OPTION_NAME');
    expect((await restoreModelProfiles(['claude']))[0].status).toBe('restored');
    expect(await fse.readJson(claudeFile())).toEqual(original);
  });

  it('writes the resolved key for Claude even when it comes from the environment', async () => {
    await fse.ensureDir(path.join(home, '.claude'));
    process.env.TEAMAI_TEST_MODEL_KEY = 'from-env';
    await switchModelProfile(routed({ anthropic: ['new-model'] }, { env: 'TEAMAI_TEST_MODEL_KEY' }), ['claude']);
    expect((await fse.readJson(claudeFile())).env.ANTHROPIC_AUTH_TOKEN).toBe('from-env');
  });

  it('does not overwrite managed fields edited after a TeamAI switch', async () => {
    await fse.ensureDir(path.join(home, '.claude'));
    await switchModelProfile(routed({ anthropic: ['team-model'] }), ['claude']);
    const edited = await fse.readJson(claudeFile());
    edited.env.ANTHROPIC_BASE_URL = 'https://user-changed-it.example.test';
    await fse.writeJson(claudeFile(), edited);
    expect((await restoreModelProfiles(['claude']))[0].status).toBe('skipped');
    expect((await switchModelProfile(routed({ anthropic: ['other-model'] }), ['claude']))[0].status).toBe('skipped');
    expect((await fse.readJson(claudeFile())).env.ANTHROPIC_BASE_URL).toBe('https://user-changed-it.example.test');
  });

  it('treats a /model pick as a choice, not a takeover', async () => {
    await fse.outputJson(claudeFile(), { model: 'personal' });
    await switchModelProfile(routed({ anthropic: ['glm-5.3', 'deepseek-v4-flash'] }), ['claude']);
    // Claude's /model command persists the pick to settings.json.
    const picked = await fse.readJson(claudeFile());
    picked.model = 'deepseek-v4-flash[1m]';
    await fse.writeJson(claudeFile(), picked);
    const updated = routed({ anthropic: ['glm-5.3', 'deepseek-v4-flash', 'kimi-k3'] });
    expect((await switchModelProfile(updated, ['claude']))[0].status).toBe('switched');
    const active = await fse.readJson(claudeFile());
    expect(active.model).toBe('deepseek-v4-flash[1m]');
    expect(active.modelPicker.options).toHaveLength(3);
    expect((await switchModelProfile(routed({ anthropic: ['glm-5.3', 'deepseek-v4-flash', 'kimi-k3'] }, { model: 'kimi-k3' }), ['claude']))[0].status).toBe('switched');
    expect((await fse.readJson(claudeFile())).model).toBe('kimi-k3');
    expect((await restoreModelProfiles(['claude']))[0].status).toBe('restored');
    expect(await fse.readJson(claudeFile())).toEqual({ model: 'personal' });
  });

  it('keeps a model the user chose outside the catalog when restoring', async () => {
    await fse.outputJson(claudeFile(), { model: 'personal' });
    await switchModelProfile(routed({ anthropic: ['glm-5.3'] }), ['claude']);
    const picked = await fse.readJson(claudeFile());
    picked.model = 'typed-by-user';
    await fse.writeJson(claudeFile(), picked);
    expect((await restoreModelProfiles(['claude']))[0].status).toBe('restored');
    expect(await fse.readJson(claudeFile())).toEqual({ model: 'typed-by-user' });
  });
});

describe('Codex model switching', () => {
  it('exposes only a Responses route to Codex', async () => {
    await fse.ensureDir(path.join(home, '.codex'));
    const chatOnly = routed({ anthropic: ['claude-opus-4-8'], 'openai-chat-completions': ['deepseek-v4-flash'] });
    expect((await switchModelProfile(chatOnly, ['codex']))[0].status).toBe('unsupported');
    expect(await fse.pathExists(codexFile())).toBe(false);
    const responses = routed({ 'openai-responses': ['glm-5.3', 'deepseek-v4-flash'] });
    expect((await switchModelProfile(responses, ['codex']))[0].status).toBe('switched');
    const config = await fse.readFile(codexFile(), 'utf8');
    expect(config).toContain('model = "glm-5.3"');
    expect(config).toContain('model_provider = "teamai"');
    expect(config).toContain('base_url = "https://gateway.example.test/v1"');
    expect(config).toContain('wire_api = "responses"');
    expect(config).toContain('experimental_bearer_token = "local-secret"');
  });

  it('references an environment variable instead of writing the key', async () => {
    await fse.ensureDir(path.join(home, '.codex'));
    process.env.TEAMAI_TEST_MODEL_KEY = 'from-env';
    await switchModelProfile(routed({ 'openai-responses': ['glm-5.3'] }, { env: 'TEAMAI_TEST_MODEL_KEY' }), ['codex']);
    const config = await fse.readFile(codexFile(), 'utf8');
    expect(config).toContain('env_key = "TEAMAI_TEST_MODEL_KEY"');
    expect(config).not.toContain('from-env');
  });

  it.skipIf(process.platform === 'win32')('recognizes the managed config through a symlinked root and its real path as the same file', async () => {
    const realRoot = path.join(home, 'real-codex');
    await fse.ensureDir(realRoot);
    await fse.symlink(realRoot, path.join(home, '.codex'), 'dir');
    expect((await switchModelProfile(routed({ 'openai-responses': ['gpt-team'] }), ['codex']))[0].status).toBe('switched');
    expect(await isModelProfileManaged('codex', path.join(realRoot, 'config.toml'))).toBe(true);
    expect(await isModelProfileManaged('codex', codexFile())).toBe(true);
  });

  it('switches and restores a BOM-prefixed Codex config without dropping its BOM', async () => {
    const initial = '\uFEFF# member settings\nmodel = "personal"\n';
    await fse.outputFile(codexFile(), initial);

    expect((await switchModelProfile(routed({ 'openai-responses': ['gpt-team'] }), ['codex']))[0].status).toBe('switched');
    expect((await fse.readFile(codexFile(), 'utf8')).startsWith('\uFEFF')).toBe(true);
    expect((await restoreModelProfiles(['codex']))[0].status).toBe('restored');
    expect(await fse.readFile(codexFile(), 'utf8')).toBe(initial);
  });

  it('restores a non-BOM Codex config byte-for-byte after switching', async () => {
    const initial = '# member settings\nmodel = "personal"\n';
    await fse.outputFile(codexFile(), initial);

    expect((await switchModelProfile(routed({ 'openai-responses': ['gpt-team'] }), ['codex']))[0].status).toBe('switched');
    expect((await restoreModelProfiles(['codex']))[0].status).toBe('restored');
    expect(await fse.readFile(codexFile(), 'utf8')).toBe(initial);
  });

  it('preserves Codex comments and never touches auth.json', async () => {
    await fse.outputFile(codexFile(), '# keep this comment\napproval_policy = "on-request"\n\n[profiles.personal]\nmodel = "keep-profile-model"\n');
    await fse.writeJson(path.join(home, '.codex', 'auth.json'), { OPENAI_API_KEY: 'official' });
    await switchModelProfile(routed({ 'openai-responses': ['gpt-team'] }), ['codex']);
    const config = await fse.readFile(codexFile(), 'utf8');
    expect(config).toContain('# keep this comment');
    expect(config).toContain('approval_policy = "on-request"');
    expect(config).toContain('[profiles.personal]\nmodel = "keep-profile-model"');
    expect(await fse.readJson(path.join(home, '.codex', 'auth.json'))).toEqual({ OPENAI_API_KEY: 'official' });
  });

  it('takes over a provider delivered by local-agent, clears its catalog while switched, and restores it', async () => {
    const catalog = path.join(home, '.codex', 'teamai-model-catalog.json');
    const provider = codexManagedContainer('https://clawpro.example/v1', 'proxy-token');
    const containerHash = codexContainerHash(provider);

    if (!containerHash) throw new Error('missing provider hash');
    await fse.outputFile(codexFile(), [
      'model = "delivered-model"',
      'model_provider = "teamai"',
      `model_catalog_json = ${JSON.stringify(catalog)}`,
      '',
      renderTeamaiProviderBlock('https://clawpro.example/v1', 'proxy-token'),
      '',
    ].join('\n'));
    await fse.outputJson(path.join(home, '.teamai', 'local-agent', 'model-manifest.json'), {
      deliveredModels: {
        codex: {
          version: 1,
          files: {
            [codexFile()]: {
              agent: 'codex',
              provider: 'teamai',
              entries: {},
              containerHash,
              catalogFile: catalog,
            },
          },
        },
      },
    });

    expect((await switchModelProfile(routed({ 'openai-responses': ['profile-model'] }), ['codex']))[0].status).toBe('switched');
    expect(await fse.readFile(codexFile(), 'utf8')).not.toContain('model_catalog_json');
    expect((await restoreModelProfiles(['codex']))[0].status).toBe('restored');
    const restored = await fse.readFile(codexFile(), 'utf8');
    expect(restored).toContain('model = "delivered-model"');
    expect(restored).toContain(`model_catalog_json = ${JSON.stringify(catalog)}`);
    expect(restored).toContain('experimental_bearer_token = "proxy-token"');
  });

  it('restores single-quoted Codex model settings', async () => {
    await fse.outputFile(codexFile(), "# keep this comment\nmodel = 'personal-model'\nmodel_provider = 'personal-provider'\n");
    expect((await switchModelProfile(routed({ 'openai-responses': ['gpt-team'] }), ['codex']))[0].status).toBe('switched');
    expect((await restoreModelProfiles(['codex']))[0].status).toBe('restored');
    const restored = await fse.readFile(codexFile(), 'utf8');
    expect(restored).toContain('# keep this comment');
    expect(restored).toMatch(/^model = "personal-model"$/m);
    expect(restored).toMatch(/^model_provider = "personal-provider"$/m);
    expect(restored).not.toContain('[model_providers.teamai]');
  });

  it('updates quoted Codex keys without duplicate TOML assignments or losing inline comments', async () => {
    await fse.outputFile(codexFile(), '"model" = "personal" # keep model note\n\'model_provider\' = "custom" # keep provider note\n');
    expect((await switchModelProfile(routed({ 'openai-responses': ['gpt-team'] }), ['codex']))[0].status).toBe('switched');
    const active = await fse.readFile(codexFile(), 'utf8');
    expect(active).toContain('"model" = "gpt-team" # keep model note');
    expect(active).toContain("'model_provider' = \"teamai\" # keep provider note");
    expect((await restoreModelProfiles(['codex']))[0].status).toBe('restored');
    expect(await fse.readFile(codexFile(), 'utf8')).toContain('"model" = "personal" # keep model note');
    expect(await fse.readFile(codexFile(), 'utf8')).toContain("'model_provider' = \"custom\" # keep provider note");
  });

  it('preserves unrelated Codex blank-line formatting across provider replacement and restore', async () => {
    await fse.outputFile(codexFile(), 'model = "personal"\n\n\n\n[profiles.personal]\nmodel = "private"\n\n\n\n[model_providers.personal]\nname = "Mine"\n');
    expect((await switchModelProfile(routed({ 'openai-responses': ['first'] }), ['codex']))[0].status).toBe('switched');
    expect((await switchModelProfile(routed({ 'openai-responses': ['second'] }), ['codex']))[0].status).toBe('switched');
    expect((await restoreModelProfiles(['codex']))[0].status).toBe('restored');
    const restored = await fse.readFile(codexFile(), 'utf8');
    expect(restored).toContain('model = "personal"');
    expect(restored).toContain('model = "private"\n\n\n\n[model_providers.personal]');
  });

  it.each([
    '[model_providers."teamai"]\nname = "Personal"\n',
    'model_providers.teamai = { name = "Personal" }\n',
    'model_providers = "reserved"\n',
    'model_providers = { personal = { name = "Mine" } }\n',
    '"model_providers" = { personal = { name = "Mine" } }\n',
  ])('does not overwrite a Codex provider defined with alternate TOML syntax', async (source) => {
    await fse.outputFile(codexFile(), source);
    expect((await switchModelProfile(routed({ 'openai-responses': ['gpt-team'] }), ['codex']))[0].status).toBe('skipped');
    expect(await fse.readFile(codexFile(), 'utf8')).toBe(source);
  });

  it('refuses a Codex edit that would not produce the intended TOML', async () => {
    const source = 'model = """\npersonal\n"""\n';
    await fse.outputFile(codexFile(), source);
    const [result] = await switchModelProfile(routed({ 'openai-responses': ['gpt-team'] }), ['codex']);
    expect(result.status).toBe('failed');
    expect(result.message).toMatch(/Cannot safely update/);
    expect(await fse.readFile(codexFile(), 'utf8')).toBe(source);
    expect(await activeModelProfiles()).toEqual({});
  });
});

// Muse Code takes its model and endpoint from settings.json but its key only
// from META_API_KEY (or a saved Meta credential), so the key goes out through a
// shell profile block.
describe('Muse Code model switching', () => {
  it.each(['environment', 'recorded'] as const)('switches and restores the %s Muse home without touching its default settings', async (source) => {
    const moved = path.join(home, 'moved', 'muse');
    const original = { schema_version: 1, model: 'personal', hooks: { Stop: [] } };
    await fse.outputJson(path.join(moved, 'settings.json'), original);
    await fse.outputJson(museFile(), { schema_version: 1, model: 'default-personal' });
    if (source === 'environment') process.env.XDG_CONFIG_HOME = path.dirname(moved);
    else {
      await saveToolHomes({ muse: moved });
      delete process.env.XDG_CONFIG_HOME;
    }
    expect((await switchModelProfile(routed({ 'openai-responses': ['team-model'] }), ['muse']))[0].status).toBe('switched');
    expect(await fse.readJson(path.join(moved, 'settings.json'))).toMatchObject({ model: 'team-model', hooks: original.hooks });
    expect(await fse.readJson(museFile())).toEqual({ schema_version: 1, model: 'default-personal' });
    expect((await restoreModelProfiles(['muse']))[0].status).toBe('restored');
    expect(await fse.readJson(path.join(moved, 'settings.json'))).toEqual(original);
  });

  it('points Muse at a Responses route, exports the key for new shells, and restores both', async () => {
    process.env.SHELL = '/bin/zsh';
    const original = { schema_version: 1, model: 'muse-spark-1.3', hooks: { Stop: [] } };
    await fse.outputJson(museFile(), original);
    await fse.outputFile(path.join(home, '.zshrc'), 'export KEEP=1\n');

    const chatOnly = routed({ 'openai-chat-completions': ['deepseek-v4-flash'] });
    expect((await switchModelProfile(chatOnly, ['muse']))[0].status).toBe('unsupported');

    const [result] = await switchModelProfile(routed({ 'openai-responses': ['glm-5.3', 'kimi-k3'] }), ['muse']);
    expect(result.status).toBe('switched');
    expect(result.warning).toContain('open a new shell before running muse');
    expect(await fse.readJson(museFile())).toEqual({
      schema_version: 1,
      model: 'glm-5.3',
      hooks: { Stop: [] },
      endpoint_transport: { base_url: 'https://gateway.example.test/v1', auth: 'bearer' },
    });
    expect(await fse.readFile(museKeyFile(), 'utf8')).toBe("export META_API_KEY='local-secret'\n");
    expect((await fse.stat(museKeyFile())).mode & 0o777).toBe(0o600);
    // The file the team env loader goes in for zsh, which every zsh reads.
    const zshenv = await fse.readFile(path.join(home, '.zshenv'), 'utf8');
    expect(zshenv).toContain(`. '${museKeyFile()}'`);
    expect(zshenv).not.toContain('[teamai:env:start]');
    expect(await fse.readFile(path.join(home, '.zshrc'), 'utf8')).toBe('export KEEP=1\n');

    const [restored] = await restoreModelProfiles(['muse']);
    expect(restored.status).toBe('restored');
    expect(restored.warning).toContain('open a new shell before running muse');
    expect(await fse.readJson(museFile())).toEqual(original);
    expect(await fse.pathExists(museKeyFile())).toBe(false);
    expect(await fse.readFile(path.join(home, '.zshrc'), 'utf8')).toBe('export KEEP=1\n');
    expect(await fse.readFile(path.join(home, '.zshenv'), 'utf8')).not.toContain('[teamai:models:start]');
  });

  it('takes the key block back out of the zsh startup file ZDOTDIR names', async () => {
    process.env.SHELL = '/bin/zsh';
    const zdotdir = path.join(home, 'zdot');
    process.env.ZDOTDIR = zdotdir;
    await fse.outputJson(museFile(), { schema_version: 1 });
    await switchModelProfile(routed({ 'openai-responses': ['glm-5.3'] }), ['muse']);
    expect(await fse.readFile(path.join(zdotdir, '.zshenv'), 'utf8')).toContain(`. '${museKeyFile()}'`);

    await restoreModelProfiles(['muse']);
    expect(await fse.readFile(path.join(zdotdir, '.zshenv'), 'utf8')).not.toContain('[teamai:models:start]');
  });

  it('exports the variable that holds the key instead of the key', async () => {
    await fse.ensureDir(path.dirname(museFile()));
    process.env.TEAMAI_TEST_MODEL_KEY = 'from-env';
    await switchModelProfile(routed({ 'openai-responses': ['glm-5.3'] }, { env: 'TEAMAI_TEST_MODEL_KEY' }), ['muse']);
    expect(await fse.readFile(museKeyFile(), 'utf8')).toBe('export META_API_KEY="${TEAMAI_TEST_MODEL_KEY}"\n');
  });

  it('creates settings.json with the schema_version Muse requires', async () => {
    await fse.ensureDir(path.dirname(museFile()));
    await switchModelProfile(routed({ 'openai-responses': ['glm-5.3', 'kimi-k3'] }, { model: 'kimi-k3' }), ['muse']);
    expect(await fse.readJson(museFile())).toMatchObject({ schema_version: 1, model: 'kimi-k3' });
  });

  it('leaves Muse alone when it is not installed', async () => {
    expect((await switchModelProfile(routed({ 'openai-responses': ['glm-5.3'] }), ['muse']))[0].status).toBe('not-installed');
    expect(await fse.pathExists(museKeyFile())).toBe(false);
  });
});

describe('OpenCode model switching', () => {
  it('registers all OpenCode models under the right protocol provider and restores prior config', async () => {
    const original = { model: 'personal/one', provider: { personal: { npm: 'custom' } }, instructions: ['rules/*.md'] };
    await fse.outputJson(openCodeFile(), original);
    const profile = routed({
      anthropic: ['claude-opus-4-8', 'deepseek-v4-flash', 'glm-5.3'],
      'openai-chat-completions': ['deepseek-v4-flash', 'glm-5.3'],
    });
    expect((await switchModelProfile(profile, ['opencode']))[0].status).toBe('switched');
    const active = await fse.readJson(openCodeFile());
    expect(active.model).toBe('teamai-anthropic/claude-opus-4-8');
    expect(active.provider.personal).toEqual({ npm: 'custom' });
    expect(active.instructions).toEqual(['rules/*.md']);
    expect(Object.keys(active.provider['teamai-anthropic'].models)).toEqual(['claude-opus-4-8']);
    expect(Object.keys(active.provider['teamai-chat'].models)).toEqual(['deepseek-v4-flash', 'glm-5.3']);
    expect(active.provider['teamai-anthropic'].npm).toBe('@ai-sdk/anthropic');
    expect(active.provider['teamai-chat'].npm).toBe('@ai-sdk/openai-compatible');
    expect(active.provider['teamai-anthropic'].options.baseURL).toBe('https://gateway.example.test');
    expect(active.provider['teamai-chat'].options).toEqual({ baseURL: 'https://gateway.example.test/v1', apiKey: 'local-secret' });
    expect((await restoreModelProfiles(['opencode']))[0].status).toBe('restored');
    expect(await fse.readJson(openCodeFile())).toEqual(original);
  });

  // OpenCode 2.1.2 parses opencode.json with jsonc-parser, comments and trailing commas allowed.
  it('switches and restores a commented opencode.json, keeping the comment', async () => {
    await fse.outputFile(openCodeFile(), '{\n  // the member\'s note\n  "model": "personal/one",\n}\n');
    const profile = routed({ 'openai-chat-completions': ['glm-5.3'] });

    expect(await switchModelProfile(profile, ['opencode'])).toEqual([expect.objectContaining({ status: 'switched' })]);
    const active = await fse.readFile(openCodeFile(), 'utf8');
    expect(active).toContain('// the member\'s note');
    expect(parseJsonAs(active, 'jsonc')).toMatchObject({ model: 'teamai-chat/glm-5.3' });

    expect((await restoreModelProfiles(['opencode']))[0].status).toBe('restored');
    const restored = await fse.readFile(openCodeFile(), 'utf8');
    expect(restored).toContain('// the member\'s note');
    expect(parseJsonAs(restored, 'jsonc')).toEqual({ model: 'personal/one' });
  });

  it('defaults to the first model OpenCode can reach when the profile lists a Gemini-only model first', async () => {
    await fse.ensureDir(path.dirname(openCodeFile()));
    const profile = routed({ gemini: ['gemini-3.8-flash'], anthropic: ['claude-opus-4-8'] });
    expect((await switchModelProfile(profile, ['opencode']))[0].status).toBe('switched');
    expect((await fse.readJson(openCodeFile())).model).toBe('teamai-anthropic/claude-opus-4-8');
  });

  it('refuses a chosen model OpenCode cannot reach', async () => {
    await fse.ensureDir(path.dirname(openCodeFile()));
    const profile = routed({ gemini: ['gemini-3.8-flash'], anthropic: ['claude-opus-4-8'] }, { model: 'gemini-3.8-flash' });
    const [result] = await switchModelProfile(profile, ['opencode']);
    expect(result.status).not.toBe('switched');
    expect(JSON.stringify(result)).toContain('gemini-3.8-flash');
  });

  it('selects the chosen default model and references an environment key', async () => {
    await fse.ensureDir(path.dirname(openCodeFile()));
    process.env.TEAMAI_TEST_MODEL_KEY = 'from-env';
    const profile = routed({ 'openai-responses': ['glm-5.3', 'deepseek-v4-flash'] }, { env: 'TEAMAI_TEST_MODEL_KEY', model: 'deepseek-v4-flash' });
    await switchModelProfile(profile, ['opencode']);
    const active = await fse.readJson(openCodeFile());
    expect(active.model).toBe('teamai-responses/deepseek-v4-flash');
    expect(active.provider['teamai-responses'].npm).toBe('@ai-sdk/openai');
    expect(active.provider['teamai-responses'].options.apiKey).toBe('{env:TEAMAI_TEST_MODEL_KEY}');
  });

  it('writes into the OpenCode home recorded on this machine, from a shell without XDG_CONFIG_HOME', async () => {
    const recorded = path.join(home, 'recorded-opencode');
    await fse.ensureDir(recorded);
    await saveToolHomes({ opencode: recorded });
    delete process.env.XDG_CONFIG_HOME;

    expect((await switchModelProfile(routed({ 'openai-chat-completions': ['team-model'] }), ['opencode']))[0].status).toBe('switched');

    expect((await fse.readJson(path.join(recorded, 'opencode.json'))).provider['teamai-chat']).toBeDefined();
    expect(await fse.pathExists(openCodeFile())).toBe(false);
  });

  it('does not overwrite a user-owned OpenCode route provider', async () => {
    await fse.outputJson(openCodeFile(), { provider: { 'teamai-chat': { npm: 'mine' } } });
    expect((await switchModelProfile(routed({ 'openai-chat-completions': ['deepseek-v4-flash'] }), ['opencode']))[0].status).toBe('skipped');
    expect(await fse.readJson(openCodeFile())).toEqual({ provider: { 'teamai-chat': { npm: 'mine' } } });
  });
});

describe('Pi model switching', () => {
  // Pi's directory only exists once Pi is installed, and TeamAI never creates
  // a config dir for a tool that is not there.
  beforeEach(() => fse.ensureDir(path.dirname(piFile())));

  it('registers every model under one provider, tags each with its api, and restores', async () => {
    const original = {
      providers: { HAIHUB: { baseUrl: 'https://personal.example/v1', api: 'openai-completions', apiKey: 'sk-personal' } },
    };
    await fse.outputJson(piFile(), original);
    const profile = routed({
      'openai-chat-completions': ['glm-5.3', 'deepseek-v4-flash'],
      'openai-responses': ['deepseek-v4-flash'],
    });
    expect((await switchModelProfile(profile, ['pi']))[0].status).toBe('switched');
    const active = await fse.readJson(piFile());
    // The catalog id is the provider key and its name is the display name; the
    // api of the protocol a model was reached through first becomes the default.
    const provider = active.providers['team:tokenhub'];
    expect(provider.name).toBe('TokenHub');
    expect(provider.baseUrl).toBe('https://gateway.example.test/v1');
    expect(provider.api).toBe('openai-completions');
    expect(provider.apiKey).toBe('local-secret');
    // Both models match the provider default, so neither repeats the fields.
    expect(provider.models).toEqual([{ id: 'glm-5.3' }, { id: 'deepseek-v4-flash' }]);
    // The member's own provider is untouched.
    expect(active.providers.HAIHUB).toEqual(original.providers.HAIHUB);
    expect((await restoreModelProfiles(['pi']))[0].status).toBe('restored');
    expect(await fse.readJson(piFile())).toEqual(original);
  });

  // Pi 1.4.0 strips `//` comments and trailing commas from models.json (dist/core/model-config.js:140).
  it('switches and restores a commented models.json, keeping the comment', async () => {
    await fse.outputFile(piFile(), '{\n  // the member\'s note\n  "providers": {\n    "Mine": { "baseUrl": "https://mine.example/v1" },\n  },\n}\n');
    const profile = routed({ 'openai-chat-completions': ['glm-5.3'] });

    expect((await switchModelProfile(profile, ['pi']))[0].status).toBe('switched');
    const active = await fse.readFile(piFile(), 'utf8');
    expect(active).toContain('// the member\'s note');
    expect(Object.keys(Object(Object(parseJsonAs(active, 'jsonc')).providers))).toEqual(['Mine', 'team:tokenhub']);

    expect((await restoreModelProfiles(['pi']))[0].status).toBe('restored');
    const restored = await fse.readFile(piFile(), 'utf8');
    expect(restored).toContain('// the member\'s note');
    expect(parseJsonAs(restored, 'jsonc')).toEqual({ providers: { Mine: { baseUrl: 'https://mine.example/v1' } } });
  });

  it('serves an Anthropic-only catalog over anthropic-messages', async () => {
    const profile = routed({ anthropic: ['claude-opus-4-8'] });
    expect((await switchModelProfile(profile, ['pi']))[0].status).toBe('switched');
    const provider = (await fse.readJson(piFile())).providers['team:tokenhub'];
    // Anthropic keeps the gateway root; the OpenAI protocols append /v1.
    expect(provider.baseUrl).toBe('https://gateway.example.test');
    expect(provider.api).toBe('anthropic-messages');
    // The provider default already is anthropic-messages at the root.
    expect(provider.models).toEqual([{ id: 'claude-opus-4-8' }]);
  });

  it('selects the chosen default model and references an environment key', async () => {
    await fse.ensureDir(path.dirname(piFile()));
    process.env.TEAMAI_TEST_MODEL_KEY = 'from-env';
    const profile = routed({ 'openai-chat-completions': ['glm-5.3', 'deepseek-v4-flash'] }, { env: 'TEAMAI_TEST_MODEL_KEY', model: 'deepseek-v4-flash' });
    await switchModelProfile(profile, ['pi']);
    const provider = (await fse.readJson(piFile())).providers['team:tokenhub'];
    // Pi expands $VAR, so the key stays in the environment.
    expect(provider.apiKey).toBe('$TEAMAI_TEST_MODEL_KEY');
    expect(provider.api).toBe('openai-completions');
  });

  it('never writes the default-model selection', async () => {
    await fse.outputJson(piFile(), { providers: {} });
    const settings = path.join(home, '.pi', 'agent', 'settings.json');
    const original = { theme: 'dark', defaultProvider: 'HAIHUB', defaultModel: 'DeepSeek-V4-Flash' };
    await fse.outputJson(settings, original);
    expect((await switchModelProfile(routed({ 'openai-chat-completions': ['glm-5.3'] }), ['pi']))[0].status).toBe('switched');
    // The default model stays the member's choice, the Claude `/model` rule.
    expect(await fse.readJson(settings)).toEqual(original);
    expect((await restoreModelProfiles(['pi']))[0].status).toBe('restored');
    expect(await fse.readJson(settings)).toEqual(original);
  });

  it('does not overwrite a user-owned provider under the profile ref', async () => {
    const taken = { providers: { 'team:tokenhub': { baseUrl: 'https://mine.example/v1', api: 'openai-completions' } } };
    await fse.outputJson(piFile(), taken);
    expect((await switchModelProfile(routed({ 'openai-chat-completions': ['deepseek-v4-flash'] }), ['pi']))[0].status).toBe('skipped');
    expect(await fse.readJson(piFile())).toEqual(taken);
  });

  it('serves a catalog mixing Anthropic with an OpenAI protocol as one provider', async () => {
    // A Pi provider carries one baseUrl and one api, but a model may override
    // both, so the two protocols coexist: the OpenAI route is the provider
    // default and the Anthropic model repeats the fields it departs from.
    const profile = routed({ anthropic: ['claude-opus-4-8'], 'openai-chat-completions': ['glm-5.3'] });
    expect((await switchModelProfile(profile, ['pi']))[0].status).toBe('switched');
    const provider = (await fse.readJson(piFile())).providers['team:tokenhub'];
    expect(provider.api).toBe('openai-completions');
    expect(provider.baseUrl).toBe('https://gateway.example.test/v1');
    expect(provider.models).toEqual([
      { id: 'glm-5.3' },
      { id: 'claude-opus-4-8', api: 'anthropic-messages', baseUrl: 'https://gateway.example.test' },
    ]);
  });

  it('prefers an OpenAI protocol when a model is served both ways', async () => {
    // A gateway that serves one model over both protocols is spoken to over
    // its OpenAI-compatible endpoint; a group declared `anthropic` alone is
    // what pins a model to Anthropic Messages.
    const profile = routed({ anthropic: ['shared'], 'openai-chat-completions': ['shared'] });
    await switchModelProfile(profile, ['pi']);
    const provider = (await fse.readJson(piFile())).providers['team:tokenhub'];
    expect(provider.api).toBe('openai-completions');
    // It matches the provider default, so it carries no override of its own.
    expect(provider.models).toEqual([{ id: 'shared' }]);
  });

  it('keys the provider by the ref, so a display name can hold anything', async () => {
    const profile = routed({ 'openai-chat-completions': ['glm-5.3'] }, { id: 'spaced', baseUrl: 'https://gateway.example.test' });
    // A display name may hold spaces and punctuation; the key stays the ref.
    const named = { ...profile, profile: { ...profile.profile, name: 'Tencent TokenHub / 腾讯' } };
    expect((await switchModelProfile(named, ['pi']))[0].status).toBe('switched');
    const providers = (await fse.readJson(piFile())).providers;
    expect(Object.keys(providers)).toEqual(['team:spaced']);
    expect(providers['team:spaced'].name).toBe('Tencent TokenHub / 腾讯');
    expect((await restoreModelProfiles(['pi']))[0].status).toBe('restored');
    expect(await fse.readJson(piFile())).toEqual({});
  });

  it('restores the key a previous switch wrote after the catalog id changes', async () => {
    const profile = routed({ 'openai-chat-completions': ['glm-5.3'] });
    expect((await switchModelProfile(profile, ['pi']))[0].status).toBe('switched');
    expect(Object.keys((await fse.readJson(piFile())).providers)).toEqual(['team:tokenhub']);
    // A profile `id` is the profile's identity within its catalog, so
    // re-pointing an agent at a different one is a different provider: the new
    // key is written and the restore removes the key the previous switch
    // actually created, keyed off the snapshot TeamAI recorded rather than off
    // the profile it now sees.
    const renamed = { ...profile, ref: 'team:renamed', profile: { ...profile.profile, id: 'renamed' } };
    expect((await switchModelProfile(renamed, ['pi']))[0].status).toBe('switched');
    expect(Object.keys((await fse.readJson(piFile())).providers)).toEqual(['team:renamed']);
    expect((await restoreModelProfiles(['pi']))[0].status).toBe('restored');
    expect(await fse.readJson(piFile())).toEqual({});
  });

  it('keys a local and a team profile with the same id apart, since ids are unique per file only', async () => {
    // `ModelProfilesFileSchema` rejects a duplicate id within one file, but
    // `models/models.yaml` and `models/<ns>/models.yaml` are separate files, so
    // a local and a team profile may both be `tokenhub`. A bare id would make
    // the second switch silently overwrite the first gateway's provider.
    const local = { ...routed({ 'openai-chat-completions': ['glm-5.3'] }), ref: 'local:tokenhub', source: 'local' as const };
    expect((await switchModelProfile(local, ['pi']))[0].status).toBe('switched');
    const team = routed({ 'openai-chat-completions': ['deepseek-v4-flash'] });
    await switchModelProfile(team, ['pi']);
    const providers = (await fse.readJson(piFile())).providers;
    // The team switch replaces the local one (TeamAI tracks one profile per
    // agent), and it must do so under its own key.
    expect(Object.keys(providers)).toEqual(['team:tokenhub']);
    expect(providers['team:tokenhub'].baseUrl).toBe('https://gateway.example.test/v1');
  });

  it('honors PI_CODING_AGENT_DIR and does not restore into a different one', async () => {
    const first = path.join(home, 'first-pi');
    const second = path.join(home, 'second-pi');
    process.env.PI_CODING_AGENT_DIR = first;
    await fse.outputJson(path.join(first, 'models.json'), { providers: { Mine: { baseUrl: 'https://mine.example/v1' } } });
    expect((await switchModelProfile(routed({ 'openai-chat-completions': ['team-model'] }), ['pi']))[0].status).toBe('switched');
    expect((await fse.readJson(path.join(first, 'models.json'))).providers['team:tokenhub']).toBeDefined();
    process.env.PI_CODING_AGENT_DIR = second;
    await fse.outputJson(path.join(second, 'models.json'), { providers: { Other: { baseUrl: 'https://other.example/v1' } } });
    expect((await restoreModelProfiles(['pi']))[0].status).toBe('skipped');
    expect(Object.keys((await fse.readJson(path.join(second, 'models.json'))).providers)).toEqual(['Other']);
    process.env.PI_CODING_AGENT_DIR = first;
    expect((await restoreModelProfiles(['pi']))[0].status).toBe('restored');
    expect(Object.keys((await fse.readJson(path.join(first, 'models.json'))).providers)).toEqual(['Mine']);
  });

  it('writes OMP\'s models.yml into the OMP_PROFILE agent dir, and does not restore from another profile', async () => {
    const work = path.join(home, '.omp', 'profiles', 'work', 'agent', 'models.yml');
    const other = path.join(home, '.omp', 'profiles', 'other', 'agent', 'models.yml');
    process.env.OMP_PROFILE = 'work';
    await fse.outputFile(work, 'providers:\n  Mine:\n    baseUrl: https://mine.example/v1\n');
    expect((await switchModelProfile(routed({ 'openai-chat-completions': ['team-model'] }), ['omp']))[0].status).toBe('switched');
    expect(await fse.readFile(work, 'utf8')).toContain('team:tokenhub');
    expect(await fse.pathExists(path.join(home, '.omp', 'agent', 'models.yml'))).toBe(false);
    process.env.OMP_PROFILE = 'other';
    await fse.outputFile(other, 'providers:\n  Other:\n    baseUrl: https://other.example/v1\n');
    const skipped = (await restoreModelProfiles(['omp']))[0];
    expect(skipped.status).toBe('skipped');
    expect(skipped.message).toContain(work);
    expect(skipped.message).toContain(other);
    process.env.OMP_PROFILE = 'work';
    expect((await restoreModelProfiles(['omp']))[0].status).toBe('restored');
    expect(await fse.readFile(work, 'utf8')).not.toContain('team:tokenhub');
  });

  it('writes into the Pi home recorded on this machine, from a shell without PI_CODING_AGENT_DIR', async () => {
    const recorded = path.join(home, 'recorded-pi');
    await fse.ensureDir(recorded);
    await saveToolHomes({ pi: recorded });

    expect((await switchModelProfile(routed({ 'openai-chat-completions': ['team-model'] }), ['pi']))[0].status).toBe('switched');

    expect((await fse.readJson(path.join(recorded, 'models.json'))).providers['team:tokenhub']).toBeDefined();
    expect(await fse.pathExists(path.join(home, '.pi', 'agent', 'models.json'))).toBe(false);
  });

  it.each(['pi', 'omp'] as const)('is idempotent when switching %s to the same profile twice', async (agent) => {
    const file = agent === 'pi' ? piFile() : path.join(home, '.omp', 'agent', 'models.yml');
    await fse.ensureDir(path.dirname(file));
    const profile = routed({ 'openai-chat-completions': ['glm-5.3'] });

    expect((await switchModelProfile(profile, [agent]))[0].status).toBe('switched');
    const second = (await switchModelProfile(profile, [agent]))[0];
    expect(second.status).toBe('unchanged');
  });

  it.each(['pi', 'omp'] as const)('refuses to overwrite a user-owned provider when switching %s to a different profile ref', async (agent) => {
    const file = agent === 'pi' ? piFile() : path.join(home, '.omp', 'agent', 'models.yml');
    if (agent === 'pi') {
      await fse.outputJson(file, {
        providers: { 'local:mine': { baseUrl: 'https://mine.example/v1', api: 'openai-completions', apiKey: 'sk-mine' } },
      });
    } else {
      await fse.outputFile(file, 'providers:\n  local:mine:\n    baseUrl: https://mine.example/v1\n    api: openai-completions\n    apiKey: sk-mine\n');
    }

    const first = routed({ 'openai-chat-completions': ['glm-5.3'] });
    expect((await switchModelProfile(first, [agent]))[0].status).toBe('switched');

    const colliding = {
      ...routed({ 'openai-chat-completions': ['deepseek-v4-flash'] }, { id: 'mine' }),
      ref: 'local:mine',
      source: 'local' as const,
    };
    const second = (await switchModelProfile(colliding, [agent]))[0];
    expect(second.status).toBe('skipped');
    expect(second.message).toContain('user-owned provider named local:mine');

    expect((await restoreModelProfiles([agent]))[0].status).toBe('restored');
    const afterRestore = await fse.readFile(file, 'utf8');
    expect(afterRestore).toContain('https://mine.example/v1');
    expect(afterRestore).not.toContain('team:tokenhub');
  });

  it('recovers an interrupted second Pi switch before models.json was written', async () => {
    const first = routed({ 'openai-chat-completions': ['glm-5.3'] });
    const second = { ...routed({ 'openai-chat-completions': ['deepseek-v4-flash'] }, { id: 'second' }), ref: 'team:second' };

    expect((await switchModelProfile(first, ['pi']))[0].status).toBe('switched');
    const firstDisk = await fse.readJson(piFile());
    const prior = await fse.readJson(manifestFile());

    // Capture the real write-ahead entry recorded before the second write completes.
    let capturedPending: unknown;
    const origRename = fse.rename.bind(fse);
    const spy = vi.spyOn(fse, 'rename').mockImplementation(async (oldPath: fse.PathLike, newPath: fse.PathLike) => {
      if (String(newPath) === manifestFile()) {
        const parsed = JSON.parse(await fse.readFile(String(oldPath), 'utf8'));
        if (parsed.agents?.pi?.pending?.kind === 'switch') {
          capturedPending = structuredClone(parsed);
        }
      }
      return origRename(oldPath, newPath);
    });
    try {
      expect((await switchModelProfile(second, ['pi']))[0].status).toBe('switched');
    } finally {
      spy.mockRestore();
    }

    expect(capturedPending).toBeDefined();
    // Simulate a crash between saving managed.json and replacing models.json.
    await fse.writeJson(manifestFile(), capturedPending);
    await fse.writeJson(piFile(), firstDisk);

    expect((await restoreModelProfiles(['pi']))[0].status).toBe('restored');
    expect(await fse.readJson(piFile())).toEqual({});

    // Also recover a legacy pending.before recorded without `id`.
    expect((await switchModelProfile(first, ['pi']))[0].status).toBe('switched');
    const { id: _omitted, ...beforeWithoutId } = prior.agents.pi.lastWritten;
    const legacyPending = structuredClone(capturedPending) as { agents: { pi: { pending: { before: Record<string, unknown> } } } };
    legacyPending.agents.pi.pending.before = beforeWithoutId;
    await fse.writeJson(manifestFile(), legacyPending);
    await fse.writeJson(piFile(), firstDisk);

    expect((await restoreModelProfiles(['pi']))[0].status).toBe('restored');
    expect(await fse.readJson(piFile())).toEqual({});
  });

  it('does not drop ownership during an interrupted Pi restore when the user edited the provider', async () => {
    expect((await switchModelProfile(routed({ 'openai-chat-completions': ['glm-5.3'] }), ['pi']))[0].status).toBe('switched');
    const manifest = await fse.readJson(manifestFile());
    manifest.agents.pi.pending = { kind: 'restore', before: manifest.agents.pi.lastWritten };
    await fse.writeJson(manifestFile(), manifest);

    const edited = await fse.readJson(piFile());
    edited.providers['team:tokenhub'].baseUrl = 'https://user-edited.example/v1';
    await fse.writeJson(piFile(), edited);

    const result = (await restoreModelProfiles(['pi']))[0];
    expect(result.status).toBe('skipped');
    expect(result.message).toContain('interrupted TeamAI update');
    expect((await fse.readJson(manifestFile())).agents.pi.pending.kind).toBe('restore');
    expect((await fse.readJson(piFile())).providers['team:tokenhub'].baseUrl).toBe('https://user-edited.example/v1');
  });
});

describe.each(['codebuddy', 'workbuddy'] as const)('%s model switching', (agent) => {
  const file = () => path.join(home, `.${agent}`, 'models.json');

  it('installs every chat model without touching personal models', async () => {
    await fse.outputJson(file(), { models: [{ id: 'personal', name: 'Mine' }] });
    expect((await switchModelProfile(routed({ 'openai-chat-completions': ['deepseek-v4-flash', 'glm-5.3'] }), [agent]))[0].status).toBe('switched');
    const active = await fse.readJson(file());
    expect(active.models.map((model: { id: string }) => model.id)).toEqual(['personal', 'deepseek-v4-flash', 'glm-5.3']);
    expect(active.models[1]).toEqual({
      id: 'deepseek-v4-flash', name: 'deepseek-v4-flash', vendor: 'TokenHub', apiKey: 'local-secret',
      url: 'https://gateway.example.test/v1/chat/completions', supportsToolCall: true,
    });
    expect((await restoreModelProfiles([agent]))[0].status).toBe('restored');
    expect(await fse.readJson(file())).toEqual({ models: [{ id: 'personal', name: 'Mine' }] });
  });

  it('writes an environment key as ${VAR}, the syntax the Buddy apps expand', async () => {
    await fse.ensureDir(path.dirname(file()));
    process.env.TEAMAI_TEST_MODEL_KEY = 'fixture-secret';
    await switchModelProfile(routed({ 'openai-chat-completions': ['glm-5.3'] }, { env: 'TEAMAI_TEST_MODEL_KEY' }), [agent]);
    const doc = await fse.readJson(file());
    expect(doc.models[0].apiKey).toBe('${TEAMAI_TEST_MODEL_KEY}');
    expect(JSON.stringify(doc)).not.toContain('fixture-secret');
  });

  it('can replace a model still owned by local-agent delivery', async () => {
    const original = { id: 'shared-model', name: 'Delivered', vendor: 'server', apiKey: 'old-key', url: 'https://old.example.test/chat/completions' };
    await fse.outputJson(file(), { models: [original] });
    await fse.outputJson(path.join(home, '.teamai', 'local-agent', 'model-manifest.json'), { [agent]: { 'shared-model': entryHash(original) } });
    expect((await switchModelProfile(routed({ 'openai-chat-completions': ['shared-model'] }), [agent]))[0].status).toBe('switched');
    expect((await fse.readJson(file())).models[0].vendor).toBe('TokenHub');
    expect((await restoreModelProfiles([agent]))[0].status).toBe('restored');
    expect((await fse.readJson(file())).models).toEqual([original]);
  });

  it('restores a local-agent entry exactly, without metadata the app added later', async () => {
    const original = { id: 'shared-model', name: 'Delivered', vendor: 'server', apiKey: 'old-key', url: 'https://old.example.test/chat/completions' };
    await fse.outputJson(file(), { models: [original] });
    await fse.outputJson(path.join(home, '.teamai', 'local-agent', 'model-manifest.json'), { [agent]: { 'shared-model': entryHash(original) } });
    await switchModelProfile(routed({ 'openai-chat-completions': ['shared-model'] }), [agent]);
    const normalized = await fse.readJson(file());
    normalized.models[0].supportsVision = true;
    await fse.writeJson(file(), normalized);
    expect((await restoreModelProfiles([agent]))[0].status).toBe('restored');
    const [restored] = (await fse.readJson(file())).models;
    expect(restored).toEqual(original);
    expect(entryHash(restored)).toBe(entryHash(original));
  });

  it('releases a model dropped from the catalog, so a user entry reusing its ID survives restore', async () => {
    await fse.outputJson(file(), { models: [], availableModels: ['personal'] });
    await switchModelProfile(routed({ 'openai-chat-completions': ['model-a'] }), [agent]);
    expect((await switchModelProfile(routed({ 'openai-chat-completions': ['model-b'] }), [agent]))[0].status).toBe('switched');
    const doc = await fse.readJson(file());
    expect(doc.models.map((model: { id: string }) => model.id)).toEqual(['model-b']);
    expect(doc.availableModels).toEqual(['personal', 'model-b']);
    doc.models.push({ id: 'model-a', name: 'Mine now' });
    doc.availableModels.push('model-a');
    await fse.writeJson(file(), doc);
    expect((await restoreModelProfiles([agent]))[0].status).toBe('restored');
    expect(await fse.readJson(file())).toEqual({ models: [{ id: 'model-a', name: 'Mine now' }], availableModels: ['personal', 'model-a'] });
  });

  it('puts back a local-agent entry as soon as the catalog stops using its ID', async () => {
    const original = { id: 'shared-model', name: 'Delivered', vendor: 'server', apiKey: 'old-key', url: 'https://old.example.test/chat/completions' };
    await fse.outputJson(file(), { models: [original] });
    await fse.outputJson(path.join(home, '.teamai', 'local-agent', 'model-manifest.json'), { [agent]: { 'shared-model': entryHash(original) } });
    await switchModelProfile(routed({ 'openai-chat-completions': ['shared-model'] }), [agent]);
    await switchModelProfile(routed({ 'openai-chat-completions': ['other-model'] }), [agent]);
    expect((await fse.readJson(file())).models).toEqual([expect.objectContaining({ id: 'other-model' }), original]);
    expect((await restoreModelProfiles([agent]))[0].status).toBe('restored');
    expect((await fse.readJson(file())).models).toEqual([original]);
  });

  it('updates a non-empty allowlist and restores only managed IDs', async () => {
    await fse.outputJson(file(), { models: [{ id: 'personal', name: 'Mine' }], availableModels: ['personal'] });
    expect((await switchModelProfile(routed({ 'openai-chat-completions': ['deepseek-v4-flash'] }), [agent]))[0].status).toBe('switched');
    expect((await fse.readJson(file())).availableModels).toEqual(['personal', 'deepseek-v4-flash']);
    expect((await switchModelProfile(routed({ 'openai-chat-completions': ['glm-5.3'] }), [agent]))[0].status).toBe('switched');
    expect((await fse.readJson(file())).availableModels).toEqual(['personal', 'glm-5.3']);
    const edited = await fse.readJson(file());
    edited.availableModels.push('user-added');
    await fse.writeJson(file(), edited);
    expect((await restoreModelProfiles([agent]))[0].status).toBe('restored');
    expect((await fse.readJson(file())).availableModels).toEqual(['personal', 'user-added']);
  });

  it('restores all models after switching between catalogs', async () => {
    await fse.outputJson(file(), { models: [{ id: 'personal', name: 'Mine' }] });
    await switchModelProfile(routed({ 'openai-chat-completions': ['one', 'two'] }), [agent]);
    expect((await switchModelProfile(routed({ 'openai-chat-completions': ['two', 'three'] }), [agent]))[0].status).toBe('switched');
    expect((await fse.readJson(file())).models.map((model: { id: string }) => model.id)).toEqual(['personal', 'two', 'three']);
    expect((await restoreModelProfiles([agent]))[0].status).toBe('restored');
    expect(await fse.readJson(file())).toEqual({ models: [{ id: 'personal', name: 'Mine' }] });
  });

  it('ignores app-added metadata but still guards TeamAI fields', async () => {
    await fse.outputJson(file(), { models: [] });
    expect((await switchModelProfile(routed({ 'openai-chat-completions': ['team-model'] }), [agent]))[0].status).toBe('switched');
    const normalized = await fse.readJson(file());
    normalized.models[0].supportsVision = true;
    await fse.writeJson(file(), normalized);
    const other = routed({ 'openai-chat-completions': ['team-model'] }, { baseUrl: 'https://other.example.test' });
    expect((await switchModelProfile(other, [agent]))[0].status).toBe('switched');
    expect((await fse.readJson(file())).models[0].supportsVision).toBe(true);
    const edited = await fse.readJson(file());
    edited.models[0].url = 'https://user.example.test/chat';
    await fse.writeJson(file(), edited);
    expect((await restoreModelProfiles([agent]))[0].status).toBe('skipped');
    edited.models[0].url = 'https://other.example.test/v1/chat/completions';
    await fse.writeJson(file(), edited);
    expect((await restoreModelProfiles([agent]))[0].status).toBe('restored');
  });

  it('refuses to replace a same-ID user model, also on a later switch', async () => {
    await fse.outputJson(file(), { models: [{ id: 'personal', name: 'Personal' }] });
    expect((await switchModelProfile(routed({ 'openai-chat-completions': ['personal'] }), [agent]))[0].status).toBe('skipped');
    await switchModelProfile(routed({ 'openai-chat-completions': ['first-team-model'] }), [agent]);
    const [result] = await switchModelProfile(routed({ 'openai-chat-completions': ['personal'] }), [agent]);
    expect(result.status).toBe('skipped');
    expect((await fse.readJson(file())).models).toEqual([
      { id: 'personal', name: 'Personal' },
      expect.objectContaining({ id: 'first-team-model' }),
    ]);
  });
});

describe('model switch bookkeeping', () => {
  it('records the profile, team, and chosen model per agent', async () => {
    await fse.ensureDir(path.join(home, '.claude'));
    await fse.ensureDir(path.dirname(openCodeFile()));
    await switchModelProfile(routed({ anthropic: ['glm-5.3', 'deepseek-v4-flash'] }, { model: 'deepseek-v4-flash' }), ['claude', 'opencode']);
    expect(await activeModelProfiles()).toEqual({
      claude: { profile: 'team:tokenhub', team: 'demo-team', model: 'deepseek-v4-flash' },
      opencode: { profile: 'team:tokenhub', team: 'demo-team', model: 'deepseek-v4-flash' },
    });
  });

  it('leaves an agent alone when it moved to another profile before a pull re-apply', async () => {
    await fse.ensureDir(path.join(home, '.claude'));
    const team = routed({ anthropic: ['team-model'] });
    await switchModelProfile(team, ['claude']);
    const personal = routed({ anthropic: ['personal-model'] }, { id: 'personal' });
    await switchModelProfile(personal, ['claude']);
    const updatedTeam = routed({ anthropic: ['team-model', 'new-team-model'] });
    const [result] = await switchModelProfile(updatedTeam, ['claude'], {
      onlyIfActive: { profile: 'team:tokenhub', team: 'demo-team' },
    });
    expect(result.status).toBe('unchanged');
    expect((await fse.readJson(claudeFile())).model).toBe('personal-model');
    expect((await activeModelProfiles()).claude?.profile).toBe('team:personal');
  });

  it('reports per-agent failures and continues switching other agents', async () => {
    await fse.outputFile(openCodeFile(), '{ invalid json');
    await fse.ensureDir(path.join(home, '.claude'));
    const results = await switchModelProfile(routed({ anthropic: ['team-model'] }), ['opencode', 'claude']);
    expect(results.map((result) => result.status)).toEqual(['failed', 'switched']);
    expect((await fse.readJson(claudeFile())).model).toBe('team-model');
  });

  it('fails closed when the ownership manifest is corrupted', async () => {
    await fse.outputJson(claudeFile(), { model: 'personal-model' });
    await fse.outputFile(path.join(home, '.teamai', 'models', 'managed.json'), '{broken');
    await expect(switchModelProfile(routed({ anthropic: ['team-model'] }), ['claude'])).rejects.toThrow(/ownership manifest/);
    expect((await fse.readJson(claudeFile())).model).toBe('personal-model');
  });

  it('serializes concurrent switches so ownership of both agents survives', async () => {
    await fse.ensureDir(path.join(home, '.claude'));
    await fse.ensureDir(path.join(home, '.codex'));
    const profile = routed({ anthropic: ['claude-model'], 'openai-responses': ['codex-model'] });
    const [claude, codex] = await Promise.all([
      switchModelProfile(profile, ['claude']),
      switchModelProfile(profile, ['codex']),
    ]);
    expect(claude[0].status).toBe('switched');
    expect(codex[0].status).toBe('switched');
    expect(Object.keys(await activeModelProfiles()).sort()).toEqual(['claude', 'codex']);
    expect((await restoreModelProfiles(['claude', 'codex'])).map((result) => result.status)).toEqual(['restored', 'restored']);
  });

  it('does not create a TeamAI directory during a dry run', async () => {
    await fse.ensureDir(path.join(home, '.claude'));
    expect((await switchModelProfile(routed({ anthropic: ['claude-model'] }), ['claude'], { dryRun: true }))[0].status).toBe('switched');
    expect(await fse.pathExists(path.join(home, '.teamai'))).toBe(false);
  });

  it('saves the ownership manifest with each agent entry in the order it was read', async () => {
    await fse.outputJson(claudeFile(), { model: 'personal' });
    await switchModelProfile(routed({ anthropic: ['team'] }), ['claude']);
    const before = await fse.readFile(manifestFile(), 'utf8');

    await refuseLegacyValue('/scope-a/teams/1234567890.json::alpha-abcdef1234');

    const after = await fse.readJson(manifestFile());
    expect(Object.keys(after.agents.claude)).toEqual(Object.keys(JSON.parse(before).agents.claude));
  });

  it('recovers an interrupted first switch before the agent file was written', async () => {
    const original = { model: 'personal', permissions: { allow: ['Read'] } };
    await fse.outputJson(claudeFile(), original);
    await switchModelProfile(routed({ anthropic: ['team'] }), ['claude']);
    const manifest = await fse.readJson(manifestFile());
    manifest.agents.claude.pending = { kind: 'switch', before: manifest.agents.claude.previous, prior: null };
    await fse.writeJson(manifestFile(), manifest);
    await fse.writeJson(claudeFile(), original);
    expect((await restoreModelProfiles(['claude']))[0].status).toBe('unchanged');
    expect((await fse.readJson(manifestFile())).agents).toEqual({});
    expect(await fse.readJson(claudeFile())).toEqual(original);
  });

  it('recovers an interrupted switch after the agent file was written', async () => {
    await fse.outputJson(claudeFile(), { model: 'personal' });
    await switchModelProfile(routed({ anthropic: ['team'] }), ['claude']);
    const manifest = await fse.readJson(manifestFile());
    manifest.agents.claude.pending = { kind: 'switch', before: manifest.agents.claude.previous, prior: null };
    await fse.writeJson(manifestFile(), manifest);
    expect((await restoreModelProfiles(['claude']))[0].status).toBe('restored');
    expect((await fse.readJson(claudeFile())).model).toBe('personal');
  });

  it('does not recover over an external model edit during an interrupted switch', async () => {
    await fse.outputJson(claudeFile(), { model: 'personal' });
    await switchModelProfile(routed({ anthropic: ['team'] }), ['claude']);
    const manifest = await fse.readJson(manifestFile());
    manifest.agents.claude.pending = { kind: 'switch', before: manifest.agents.claude.previous, prior: null };
    await fse.writeJson(manifestFile(), manifest);
    const edited = await fse.readJson(claudeFile());
    edited.env.ANTHROPIC_BASE_URL = 'https://user-edited.example.test';
    await fse.writeJson(claudeFile(), edited);
    expect((await restoreModelProfiles(['claude']))[0].status).toBe('skipped');
    expect((await fse.readJson(claudeFile())).env.ANTHROPIC_BASE_URL).toBe('https://user-edited.example.test');
    expect((await fse.readJson(manifestFile())).agents.claude.pending.kind).toBe('switch');
  });

  it('recovers an interrupted restore after the agent file was restored', async () => {
    await fse.outputJson(claudeFile(), { model: 'personal' });
    await switchModelProfile(routed({ anthropic: ['team'] }), ['claude']);
    const manifest = await fse.readJson(manifestFile());
    manifest.agents.claude.pending = { kind: 'restore', before: manifest.agents.claude.lastWritten };
    await restoreModelProfiles(['claude']);
    await fse.writeJson(manifestFile(), manifest);
    expect((await restoreModelProfiles(['claude']))[0].status).toBe('unchanged');
    expect((await fse.readJson(manifestFile())).agents).toEqual({});
    expect((await fse.readJson(claudeFile())).model).toBe('personal');
  });

  it('keeps the original personal settings when a second switch was interrupted', async () => {
    await fse.outputJson(claudeFile(), { model: 'personal' });
    await switchModelProfile(routed({ anthropic: ['first'] }), ['claude']);
    const prior = await fse.readJson(manifestFile());
    const firstConfig = await fse.readJson(claudeFile());
    await switchModelProfile(routed({ anthropic: ['second'] }), ['claude']);
    const pending = await fse.readJson(manifestFile());
    pending.agents.claude.pending = { kind: 'switch', before: prior.agents.claude.lastWritten, prior: prior.agents.claude };
    await fse.writeJson(manifestFile(), pending);
    await fse.writeJson(claudeFile(), firstConfig);
    expect((await restoreModelProfiles(['claude']))[0].status).toBe('restored');
    expect((await fse.readJson(claudeFile())).model).toBe('personal');
  });

  it('uses agent-specific configuration directory overrides', async () => {
    process.env.CLAUDE_CONFIG_DIR = path.join(home, 'custom-claude');
    process.env.CODEX_HOME = path.join(home, 'custom-codex');
    process.env.XDG_CONFIG_HOME = path.join(home, 'custom-xdg');
    await fse.outputJson(path.join(process.env.CLAUDE_CONFIG_DIR, 'settings.json'), { env: { KEEP: 'yes' } });
    await fse.outputFile(path.join(process.env.CODEX_HOME, 'config.toml'), 'model = "personal"\n');
    await fse.outputJson(path.join(process.env.XDG_CONFIG_HOME, 'opencode', 'opencode.json'), { instructions: ['keep.md'] });
    expect((await switchModelProfile(routed({ anthropic: ['team'] }), ['claude', 'opencode'])).map((row) => row.status)).toEqual(['switched', 'switched']);
    expect((await fse.readJson(path.join(process.env.CLAUDE_CONFIG_DIR, 'settings.json'))).env.KEEP).toBe('yes');
    expect((await fse.readJson(path.join(process.env.XDG_CONFIG_HOME, 'opencode', 'opencode.json'))).instructions).toEqual(['keep.md']);
    expect((await switchModelProfile(routed({ 'openai-responses': ['team'] }), ['codex']))[0].status).toBe('switched');
    expect(await fse.readFile(path.join(process.env.CODEX_HOME, 'config.toml'), 'utf8')).toContain('model = "team"');
    expect((await restoreModelProfiles(['claude', 'codex', 'opencode'])).map((row) => row.status)).toEqual(['restored', 'restored', 'restored']);
    process.env.OPENCODE_CONFIG = path.join(home, 'custom-opencode.json');
    await fse.outputJson(process.env.OPENCODE_CONFIG, { plugin: ['keep'] });
    expect((await switchModelProfile(routed({ 'openai-chat-completions': ['team'] }), ['opencode']))[0].status).toBe('switched');
    expect((await fse.readJson(process.env.OPENCODE_CONFIG)).plugin).toEqual(['keep']);
  });

  it('writes into the Claude and Codex roots teamai init recorded, from a shell without CLAUDE_CONFIG_DIR or CODEX_HOME', async () => {
    const claudeRoot = path.join(home, '.claude-work');
    const codexRoot = path.join(home, '.codex-work');
    await fse.outputFile(path.join(home, '.teamai', 'config.yaml'), `repo:\n  localPath: /x\n  remote: ''\nusername: u\ntoolRoots:\n  claude: ${claudeRoot}\n  codex: ${codexRoot}\n`);
    await fse.outputJson(path.join(claudeRoot, 'settings.json'), { env: { KEEP: 'yes' } });
    await fse.outputFile(path.join(codexRoot, 'config.toml'), 'model = "personal"\n');
    expect((await switchModelProfile(routed({ anthropic: ['team'] }), ['claude']))[0].status).toBe('switched');
    expect((await switchModelProfile(routed({ 'openai-responses': ['team'] }), ['codex']))[0].status).toBe('switched');
    expect((await fse.readJson(path.join(claudeRoot, 'settings.json'))).env.KEEP).toBe('yes');
    expect(await fse.readFile(path.join(codexRoot, 'config.toml'), 'utf8')).toContain('model = "team"');
    expect(await fse.pathExists(claudeFile())).toBe(false);
    expect(await fse.pathExists(codexFile())).toBe(false);
    expect((await restoreModelProfiles(['claude', 'codex'])).map((row) => row.status)).toEqual(['restored', 'restored']);
    expect(await fse.readFile(path.join(codexRoot, 'config.toml'), 'utf8')).toMatch(/^model = "personal"\n+$/);
  });

  it('names the way out when a switch an earlier release wrote under the default root no longer matches the recorded root', async () => {
    await fse.outputJson(claudeFile(), { env: { KEEP: 'yes' } });
    expect((await switchModelProfile(routed({ anthropic: ['team'] }), ['claude']))[0].status).toBe('switched');
    const claudeRoot = path.join(home, '.claude-work');
    await fse.ensureDir(claudeRoot);
    await fse.outputFile(path.join(home, '.teamai', 'config.yaml'), `repo:\n  localPath: /x\n  remote: ''\nusername: u\ntoolRoots:\n  claude: ${claudeRoot}\n`);

    const [skipped] = await restoreModelProfiles(['claude']);
    expect(skipped.status).toBe('skipped');
    expect(skipped.message).toContain(path.join(claudeRoot, 'settings.json'));
    expect(skipped.message).toContain(claudeFile());

    process.env.CLAUDE_CONFIG_DIR = path.join(home, '.claude');
    expect((await restoreModelProfiles(['claude']))[0].status).toBe('restored');
    expect(await fse.readJson(claudeFile())).toEqual({ env: { KEEP: 'yes' } });
  });

  it('does not restore into a different Codex configuration directory', async () => {
    const first = path.join(home, 'first-codex');
    const second = path.join(home, 'second-codex');
    process.env.CODEX_HOME = first;
    await fse.outputFile(path.join(first, 'config.toml'), 'model = "personal"\n');
    expect((await switchModelProfile(routed({ 'openai-responses': ['team-model'] }), ['codex']))[0].status).toBe('switched');
    process.env.CODEX_HOME = second;
    await fse.outputFile(path.join(second, 'config.toml'), 'model = "another-personal"\n');
    expect((await restoreModelProfiles(['codex']))[0].status).toBe('skipped');
    expect(await fse.readFile(path.join(second, 'config.toml'), 'utf8')).toBe('model = "another-personal"\n');
    process.env.CODEX_HOME = first;
    expect((await restoreModelProfiles(['codex']))[0].status).toBe('restored');
    expect(await fse.readFile(path.join(first, 'config.toml'), 'utf8')).toContain('model = "personal"');
  });

  it('records a legacy values decline durably and scoped to its target', async () => {
    expect(await refusedLegacyValueKeys()).toEqual(new Set());
    await refuseLegacyValue('/scope-a/teams/1234567890.json::alpha-abcdef1234');
    await refuseLegacyValue('/scope-b/teams/1234567890.json::beta-abcdef1234');
    // Both survive across reads, and a third write persists alongside them.
    expect(await refusedLegacyValueKeys()).toEqual(new Set([
      '/scope-a/teams/1234567890.json::alpha-abcdef1234',
      '/scope-b/teams/1234567890.json::beta-abcdef1234',
    ]));
    await refuseLegacyValue('/scope-a/teams/1234567890.json::gamma-abcdef1234');
    expect(await refusedLegacyValueKeys()).toEqual(new Set([
      '/scope-a/teams/1234567890.json::alpha-abcdef1234',
      '/scope-b/teams/1234567890.json::beta-abcdef1234',
      '/scope-a/teams/1234567890.json::gamma-abcdef1234',
    ]));
    // A malformed declines record fails closed rather than being trusted.
    const managed = path.join(home, '.teamai', 'models', 'managed.json');
    const manifest = await fse.readJson(managed);
    manifest.legacyValueDeclines = ['not-a-string', 7];
    await fse.outputJson(managed, manifest);
    await expect(refusedLegacyValueKeys()).rejects.toThrow(/Invalid legacy value declines/);
  });
});
