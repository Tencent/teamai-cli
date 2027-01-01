import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import os from 'node:os';
import path from 'node:path';
import fse from 'fs-extra';
import {
  claudeSettingsEnvRecordPath,
  reconcileClaudeSettingsEnvForConfig,
  reconcileClaudeSettingsEnvLocked,
  removeClaudeSettingsEnvLocked,
} from '../claude-settings-env-reconcile.js';
import type { EnvVariable } from '../resources/env.js';
import type { LocalConfig } from '../types.js';

vi.mock('@teamai/shared/log', () => ({
  log: {
    info: vi.fn(),
    success: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
    dim: vi.fn(),
  },
}));

describe('Claude settings.env reconcile', () => {
  let tmpDir: string;
  let home: string;
  let localConfig: LocalConfig;
  const settingsPath = () => path.join(home, '.claude', 'settings.json');
  const settings = () => fse.readJson(settingsPath());
  const variable = (key: string, value: string): EnvVariable => ({
    key,
    value,
    agents: ['claude'],
  });

  beforeEach(async () => {
    tmpDir = await fse.mkdtemp(path.join(os.tmpdir(), 'teamai-claude-settings-env-'));
    home = path.join(tmpDir, 'home');
    await fse.ensureDir(path.join(home, '.claude'));
    vi.stubEnv('HOME', home);
    for (const key of ['CLAUDE_CONFIG_DIR', 'XDG_CONFIG_HOME']) vi.stubEnv(key, '');
    localConfig = {
      repo: { localPath: path.join(tmpDir, 'repo'), remote: 'r' },
      username: 'u',
      scope: 'user',
      toolRoots: {},
    } as unknown as LocalConfig;
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await fse.remove(tmpDir);
  });

  it('writes opted-in values, leaves unrelated member values, and refuses model keys', async () => {
    await fse.writeJson(settingsPath(), { env: { KEEP: 'mine' } });

    const { changes } = await reconcileClaudeSettingsEnvForConfig(
      [
        variable('MCP_OPT_OUT', '1'),
        { key: 'SHELL_ONLY', value: 'x' },
        variable('ANTHROPIC_MODEL', 'team-model'),
        variable('CLAUDE_CODE_USE_BEDROCK', '1'),
      ],
      localConfig,
      {},
    );

    expect((await settings()).env).toEqual({ KEEP: 'mine', MCP_OPT_OUT: '1' });
    expect(changes.find((change) => change.action === 'updated')).toMatchObject({
      keys: ['MCP_OPT_OUT'],
    });
    expect(changes.find((change) => change.action === 'skipped')).toMatchObject({
      keys: ['ANTHROPIC_MODEL', 'CLAUDE_CODE_USE_BEDROCK'],
      notable: true,
    });
  });

  it('keeps a value the member set before TeamAI first managed the key', async () => {
    await fse.writeJson(settingsPath(), { env: { MCP_OPT_OUT: 'mine' } });

    const { changes, managed } = await reconcileClaudeSettingsEnvForConfig(
      [variable('MCP_OPT_OUT', 'team')],
      localConfig,
      {},
    );

    expect((await settings()).env.MCP_OPT_OUT).toBe('mine');
    expect(managed).toEqual({});
    expect(changes.find((change) => change.action === 'skipped')).toMatchObject({
      keys: ['MCP_OPT_OUT'],
      notable: true,
    });
  });

  it('is idempotent and removes only a value TeamAI still owns', async () => {
    const first = await reconcileClaudeSettingsEnvForConfig(
      [variable('MCP_OPT_OUT', '1')],
      localConfig,
      {},
    );
    const before = await fse.readFile(settingsPath(), 'utf8');
    const second = await reconcileClaudeSettingsEnvForConfig(
      [variable('MCP_OPT_OUT', '1')],
      localConfig,
      first.managed,
    );

    expect(second.changes.filter((change) => change.action === 'updated')).toEqual([]);
    expect(await fse.readFile(settingsPath(), 'utf8')).toBe(before);

    const removed = await reconcileClaudeSettingsEnvForConfig([], localConfig, second.managed);
    expect(removed.changes.find((change) => change.action === 'removed')).toMatchObject({
      keys: ['MCP_OPT_OUT'],
    });
    expect(await settings()).not.toHaveProperty('env');
  });

  it('removes an owned value when the variable stops opting into Claude settings', async () => {
    const first = await reconcileClaudeSettingsEnvForConfig(
      [variable('MCP_OPT_OUT', '1')],
      localConfig,
      {},
    );

    const second = await reconcileClaudeSettingsEnvForConfig(
      [{ key: 'MCP_OPT_OUT', value: '1' }],
      localConfig,
      first.managed,
    );

    expect(second.changes.find((change) => change.action === 'removed')).toMatchObject({
      keys: ['MCP_OPT_OUT'],
    });
    expect(await settings()).not.toHaveProperty('env');
  });

  it('stops managing a key after the member edits the value TeamAI wrote', async () => {
    const first = await reconcileClaudeSettingsEnvForConfig(
      [variable('MCP_OPT_OUT', 'team')],
      localConfig,
      {},
    );
    await fse.writeJson(settingsPath(), { env: { MCP_OPT_OUT: 'mine' } });

    const second = await reconcileClaudeSettingsEnvForConfig([], localConfig, first.managed);

    expect((await settings()).env.MCP_OPT_OUT).toBe('mine');
    expect(second.managed).toEqual({});
  });

  it('removes an empty ownership record instead of leaving a machine-wide file', async () => {
    await reconcileClaudeSettingsEnvLocked([variable('MCP_OPT_OUT', '1')], localConfig);
    expect(await fse.pathExists(claudeSettingsEnvRecordPath())).toBe(true);

    await reconcileClaudeSettingsEnvLocked([], localConfig);

    expect(await fse.pathExists(claudeSettingsEnvRecordPath())).toBe(false);
  });

  it('uninstall removes owned entries and leaves a value the member changed', async () => {
    await reconcileClaudeSettingsEnvLocked([
      variable('OWNED', 'team'),
      variable('EDITED', 'team'),
    ], localConfig);
    await fse.writeJson(settingsPath(), {
      env: {
        OWNED: 'team',
        EDITED: 'mine',
      },
    });

    const removed = await removeClaudeSettingsEnvLocked();

    expect(removed?.left).toEqual([]);
    expect((await settings()).env).toEqual({ EDITED: 'mine' });
    expect(await fse.pathExists(claudeSettingsEnvRecordPath())).toBe(false);
  });
});
