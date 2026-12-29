import { type ToolDescriptor } from '@teamai/tool-core/definition';

/**
 * Grok CLI. Project skills, rules, agents, MCP and hooks load only in a trusted
 * folder. Auto-compact stays `none`: Grok's threshold is a context percent, and
 * teamai's writer counts tokens.
 */
export const tools = {
  grok: {
    receivesDeliveredModels: true,
    instances: true,
    home: {
      dir: '.grok',
      rootVariable: 'GROK_HOME',
      moves: { by: [{ kind: 'env', name: 'GROK_HOME', evidence: 'docs' }] },
    },
    skillLoad: { calls: [{ name: 'skill', evidence: 'docs' }] },
    commands: { user: 'commands', project: '.grok/commands', evidence: 'docs' },
    skills: {
      user: [
        { base: 'home', path: '.grok/skills', evidence: 'docs' },
        { base: 'home', path: '.agents/skills', evidence: 'docs' },
      ],
      project: [
        { base: 'project', path: '.grok/skills', when: 'workspaceUnder', evidence: 'docs' },
        { base: 'project', path: '.agents/skills', when: 'workspaceUnder', evidence: 'docs' },
      ],
      readGates: ['grok-folder-trust'],
    },
    rules: {
      user: { channel: 'dir', format: 'verbatim', reads: [{ base: 'home', path: '.grok/rules', evidence: 'docs' }] },
      project: {
        channel: 'dir', format: 'verbatim',
        reads: [{ base: 'project', path: '.grok/rules', when: 'workspaceUnder', evidence: 'docs' }],
      },
    },
    blocks: {
      user: {
        channel: 'file',
        file: { in: 'rules-dir', name: 'teamai-context.md', owned: true },
        reads: [{ base: 'home', path: '.grok/rules', evidence: 'docs' }],
      },
      project: {
        channel: 'file',
        file: { in: 'rules-dir', name: 'teamai-context.md', owned: true },
        reads: [{ base: 'project', path: '.grok/rules', when: 'workspaceUnder', evidence: 'docs' }],
      },
    },
    agents: {
      user: { reads: [{ base: 'home', path: '.grok/agents', evidence: 'docs' }] },
      project: {
        reads: [{ base: 'project', path: '.grok/agents', when: 'workspaceUnder', evidence: 'docs' }],
        readGates: ['grok-folder-trust'],
      },
    },
    mcp: {
      user: { format: 'grok', reads: [{ base: 'home', path: '.grok/config.toml', evidence: 'docs' }] },
      project: {
        // config.toml also holds models and session settings, so an empty server list does not make the file teamai's.
        judgedTeamaiOnly: false,
        format: 'grok',
        reads: [{ base: 'project', path: '.grok/config.toml', when: 'workspaceUnder', evidence: 'docs' }],
        readGates: ['grok-folder-trust'],
      },
    },
    hooks: {
      user: { channel: 'settings', format: 'claude', reads: [{ base: 'home', path: '.grok/hooks/teamai.json', evidence: 'docs' }] },
      self: {
        channel: 'settings', format: 'claude',
        reads: [{ base: 'project', path: '.grok/hooks/teamai.json', when: 'workspaceUnder', evidence: 'docs' }],
        readGates: ['grok-folder-trust'],
      },
      workspace: {
        channel: 'settings', format: 'claude',
        reads: [{ base: 'project', path: '.grok/hooks/teamai.json', when: 'workspaceUnder', evidence: 'docs' }],
        readGates: ['grok-folder-trust'],
      },
      subagentStop: true,
      stopReply: true,
      shell: 'system',
      teamHooks: 'main-checkout',
      projectDirVariable: 'GROK_WORKSPACE_ROOT',
      needsBundle: false,
      loginDeferrable: true,
    },
    sessions: ['grok'],
    launch: 'grok',
    autoCompact: 'none',
    skillAllowedTools: true,
    searchEvidence: true,
    projectFromHome: false,
    legacyAgentMd: false,
    tokens: 'grok-usage',
    features: {
      env: '?',
      workflows: '✓s',
      unattended: { cell: '✓d', note: 'headless --always-approve' },
      recall: '?',
      stats: '?',
      tokens: { cell: '+s', note: 'usage.json session totals' },
      aiBackend: '✓s',
      sessionJudge: '?',
      agentHooks: { cell: '+s', note: 'Claude-shaped ~/.grok/hooks/teamai.json' },
    },
  },
} as const satisfies Record<string, ToolDescriptor>;
