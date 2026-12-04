import os from 'node:os';
import path from 'node:path';
import fse from 'fs-extra';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { detectHomeInstalledAgents, KNOWN_AGENTS } from '../known-agents.js';
import { agentFileExtensionForTool, renderForTool } from '../resources/agent-format.js';
import { ruleFileExtensionForTool, usesMdcRules } from '../resources/rule-format.js';
import { TeamaiConfigSchema, scopedToolPaths } from '../types.js';
import { isInstalled } from './helpers/install-gate.js';
import type { LocalConfig } from '../types.js';
import { AGENT_TOOLS, descriptorOf } from '../tool-registry.js';

describe('QwenWork CN support', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('ships QwenWork CN project-scope paths identical to Qoder, with user-scope overrides', () => {
    const config = TeamaiConfigSchema.parse({ team: 'test', repo: 'test/repo' });

    // The app runs the Qoder CN engine, whose project directory name is a build constant,
    // so only the user scope moves to `.qwenworkcn`.
    expect(config.toolPaths['qwenwork-cn']).toEqual({
      skills: '.qoder/skills',
      rules: '.qoder/rules',
      settings: '.qoder/settings.json',
      agents: '.qoder/agents',
      mcp: '.qwenworkcn/settings.json',
      mcpProject: '.qoder/settings.json',
      userScope: {
        skills: '.qwenworkcn/skills',
        rules: '.qwenworkcn/rules',
        settings: '.qwenworkcn/settings.json',
        agents: '.qwenworkcn/agents',
      },
    });
  });

  it('maps QwenWork CN to .qwenworkcn under user scope and to .qoder under project scope', () => {
    const config = TeamaiConfigSchema.parse({ team: 'test', repo: 'test/repo' });
    const userScoped = scopedToolPaths(config, { scope: 'user' });
    const appUser = userScoped['qwenwork-cn'] as Record<string, string>;
    const qoderUser = userScoped.qoder as Record<string, string>;

    for (const key of ['skills', 'rules', 'settings'] as const) {
      expect(appUser[key]).toBe(`.qwenworkcn/${key === 'settings' ? 'settings.json' : key}`);
      expect(appUser[key]).not.toEqual(qoderUser[key]);
    }
    expect(appUser.mcp).toBe('.qwenworkcn/settings.json');

    const projectScoped = scopedToolPaths(config, { scope: 'project' });
    const appProject = projectScoped['qwenwork-cn'] as Record<string, string>;
    const qoderProject = projectScoped.qoder as Record<string, string>;

    for (const key of ['skills', 'rules', 'settings', 'mcpProject'] as const) {
      expect(appProject[key]).toBe(qoderProject[key]);
    }
  });

  it('keeps its home where the app put it: no environment variable relocates it', () => {
    // Qoder CLI reads `QODER(CN)_CONFIG_DIR`, and the app overrides the directory *name*
    // for its own worker, so a user cannot point a teamai run at another QwenWork CN home.
    expect(descriptorOf('qwenwork-cn').home).toEqual({ dir: '.qwenworkcn' });
  });

  it('registers QwenWork CN for discovery and native Markdown resources', () => {
    expect(KNOWN_AGENTS.find((agent) => agent.id === 'qwenwork-cn')).toMatchObject({
      displayName: 'QwenWork CN',
      skillsPath: '.qwenworkcn/skills',
    });
    expect(AGENT_TOOLS).toContain('qwenwork-cn');
    expect(agentFileExtensionForTool('qwenwork-cn')).toBe('.md');
    expect(ruleFileExtensionForTool('qwenwork-cn')).toBe('.md');
    expect(usesMdcRules('qwenwork-cn')).toBe(false);
  });

  it('renders QwenWork CN subagents exactly like Qoder', () => {
    const spec = {
      name: 'reviewer',
      description: 'Reviews changes',
      instructions: 'Review the diff.',
    };

    expect(renderForTool(spec, 'qwenwork-cn')).toEqual(renderForTool(spec, 'qoder'));
  });

  it('counts as installed by its own root or an explicit --agent entry, never a Qoder root', async () => {
    const home = await fse.mkdtemp(path.join(os.tmpdir(), 'teamai-qwenwork-editions-'));
    try {
      const projectRoot = path.join(home, 'project');
      await fse.ensureDir(path.join(projectRoot, '.qoder', 'skills'));
      vi.stubEnv('HOME', home);
      const localConfig = (enabledAgents?: string[]) => ({
        repo: { localPath: path.join(home, 'repo'), remote: 'test/repo' },
        username: 'test',
        scope: 'project',
        projectRoot,
        additionalRoles: [],
        ...(enabledAgents ? { enabledAgents } : {}),
      }) as unknown as LocalConfig;

      expect(await isInstalled('qwenwork-cn', 'skills', localConfig())).toBe(false);
      expect(await isInstalled('qwenwork-cn', 'skills', localConfig(['qwenwork-cn']))).toBe(true);

      // Neither Qoder edition's root stands in for the app's, and vice versa.
      await fse.ensureDir(path.join(home, '.qoder-cn', 'skills'));
      expect(await isInstalled('qwenwork-cn', 'skills', localConfig())).toBe(false);
      await fse.ensureDir(path.join(home, '.qwenworkcn', 'skills'));
      expect(await isInstalled('qwenwork-cn', 'skills', localConfig())).toBe(true);
      // The app's root installs no Qoder edition: only the `.qoder-cn` one above does.
      await fse.remove(path.join(home, '.qoder-cn'));
      expect(await isInstalled('qoder-cn', 'skills', localConfig())).toBe(false);
    } finally {
      await fse.remove(home);
    }
  });

  it('detects .qwenworkcn, .qoder-cn and .qoder independently when probing HOME', async () => {
    const home = await fse.mkdtemp(path.join(os.tmpdir(), 'teamai-qwenwork-probe-'));
    try {
      vi.stubEnv('HOME', home);
      const tools = ['qoder', 'qoder-cn', 'qwenwork-cn'] as const;

      await fse.ensureDir(path.join(home, '.qwenworkcn', 'skills'));
      expect(await detectHomeInstalledAgents([...tools])).toEqual(['qwenwork-cn']);

      await fse.ensureDir(path.join(home, '.qoder-cn', 'skills'));
      expect(await detectHomeInstalledAgents([...tools])).toEqual(['qoder-cn', 'qwenwork-cn']);

      await fse.ensureDir(path.join(home, '.qoder', 'skills'));
      expect(await detectHomeInstalledAgents([...tools])).toEqual(['qoder', 'qoder-cn', 'qwenwork-cn']);
    } finally {
      await fse.remove(home);
    }
  });
});
