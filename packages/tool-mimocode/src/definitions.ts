import { NONE, type ToolDescriptor } from '@teamai/tool-core/definition';

/** Xiaomi MiMo (MiMoCode). */
export const tools = {
  mimocode: {
    home: {
      dir: '.config/mimocode',
      moves: { by: [{ kind: 'absolute-env-child', name: 'MIMOCODE_HOME', child: 'config', evidence: 'source' }, { kind: 'xdg', child: 'mimocode', evidence: 'source' }] },
    },
    installedBy: 'home-edition',
    skillLoad: 'unknown',
    skills: {
      user: [{ base: 'home', path: '.config/mimocode/skills', evidence: 'source' }],
      project: [{ base: 'project', path: '.mimocode/skills', when: 'workspaceUnder', evidence: 'source' }],
    },
    rules: NONE,
    blocks: NONE,
    agents: {
      user: { reads: [{ base: 'home', path: '.config/mimocode/agents', evidence: 'source' }] },
      project: { reads: [{ base: 'project', path: '.mimocode/agents', when: 'workspaceUnder', evidence: 'source' }] },
    },
    mcp: NONE,
    hooks: { user: 'none', self: 'none', subagentStop: false, stopReply: false, shell: 'system', teamHooks: 'home', needsBundle: false },
    sessions: 'none',
    launch: 'none',
    tokens: 'none',
    autoCompact: 'none',
    skillAllowedTools: false,
    searchEvidence: false,
    projectFromHome: false,
    legacyAgentMd: false,
    features: {
      env: '?',
      workflows: '+d',
      unattended: '?',
      recall: '?',
      stats: '?',
      tokens: '?',
      aiBackend: '+d',
      sessionJudge: '?',
      agentHooks: '?',
    },
  },
} as const satisfies Record<string, ToolDescriptor>;
