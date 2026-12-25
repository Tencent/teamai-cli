import { describeLocateMatrix, type FilesRow, type OtherRow, type Spot } from './helpers/locate-matrix.js';

const HERMES_PROFILE_SOURCE = 'Hermes 68134629 hermes_constants.py and hermes_cli/main.py: HERMES_DATA_DIR_SUFFIX is appended literally to ~/.hermes, or %LOCALAPPDATA%\\hermes on Windows; with no profile-shaped HERMES_HOME, <root>/active_profile names the profile, <root>/profiles/<name>, when that directory exists';

const OPENCLAW_HOME_SOURCE = 'OpenClaw docs help/environment: OPENCLAW_HOME replaces the OS home for its defaults, so the state dir is <OPENCLAW_HOME>/.openclaw or .openclaw-<profile>, and ~ in OPENCLAW_STATE_DIR expands against it';

const OMP_SOURCE = 'Oh My Pi a70f001c utils/src/dirs.ts: profile = OMP_PROFILE if defined, else PI_PROFILE; a named profile is ~/<PI_CONFIG_DIR or .omp>/profiles/<name>/agent, else PI_CODING_AGENT_DIR, else ~/<PI_CONFIG_DIR or .omp>/agent';

const HOOK_LIST = ['hooks'] as const;
const CODEBUDDY_SOURCE = 'CodeBuddy 2.176.0 bundle: CODEBUDDY_CONFIG_DIR replaces ~/.codebuddy, settings.json included (issue #1221, `codebuddy mcp list` at 2.168.0)';
const MUSE_SOURCE = 'muse-bin 1.4.11: $XDG_CONFIG_HOME/muse, else ~/.config/muse; with XDG_CONFIG_HOME set, ~/.config/muse is never read';
const OPENCODE_SOURCE = 'opencode v2.1.1 Global.Path: OPENCODE_CONFIG_DIR, else (XDG_CONFIG_HOME || ~/.config)/opencode; plugins load from its plugin directory';
const JOYCODE_SOURCE = 'JoyCode Desktop 0.6.0: JOYCODE_HOME moves the user hooks file';
const HERMES_SOURCE = 'hermes-agent hermes_constants.py:51-58: HERMES_HOME, else %LOCALAPPDATA%\\hermes on Windows, else ~/.hermes; shell hooks registered in config.yaml';
const SELF = 'issue #1221 matrix, Self scope';
const TEAM = 'resolveHookScope: a workspace takes the user hooks (#264)';
const CLAUDE_HOOKS_SWITCH = 'Claude Code 2.1.316 (`claude -p`): disableAllHooks in the checkout\'s settings.local.json, else its settings.json, else the user settings.json, holds back every hook';

/** A tool's hook list in `file`, which it reads from any session: `probe` says it is installed. */
const settings = (tool: string, scope: 'user' | 'project', file: Spot, probe: Spot, rest: Partial<FilesRow> = {}): FilesRow => ({
  tool, scope, existingDirs: [probe], installed: { probe, met: true },
  writes: [{ at: file, key: HOOK_LIST }], reads: [{ at: file, when: 'always', key: HOOK_LIST }],
  source: 'issue #1221 matrix, Hooks column',
  ...rest,
});

/** A project's own hook list in self mode, read from a session at or under the root, or only at it. */
const selfSettings = (tool: string, file: Spot, probe: Spot, when: 'workspaceUnder' | 'cwdOnly', rest: Partial<FilesRow> = {}): FilesRow =>
  settings(tool, 'project', file, probe, { install: { self: true }, reads: [{ at: file, when, key: HOOK_LIST }], source: SELF, ...rest });

/** The directory a tool's adapter writes teamai's hook file into, which the tool loads. */
const adapter = (tool: string, scope: 'user' | 'project', dir: Spot, probe: Spot, rest: Partial<FilesRow> = {}): FilesRow => ({
  tool, scope, existingDirs: [probe], installed: { probe, met: true },
  writes: [dir], reads: [{ at: dir, when: 'always' }],
  source: 'issue #1221 matrix, Hooks column',
  ...rest,
});

/** OpenClaw's switches for teamai's workspace hook and the team hooks plugin, both in the openclaw.json of `stateDir` unless `config` moves it. */
const openclawGates = (stateDir: `~/${string}` | `/${string}`, config: Spot = `${stateDir}/openclaw.json`): FilesRow['readGates'] => [
  { kind: 'openclaw-hooks-enabled', config },
  { kind: 'openclaw-plugins-enabled', config, plugin: `${stateDir}/teamai/teamai-team-hooks.mjs` },
];

const ROWS: readonly (FilesRow | OtherRow)[] = [
  settings('claude', 'user', '~/.claude/settings.json', '~/.claude'),
  settings('claude', 'user', '~/.claude-work/settings.json', '~/.claude-work', {
    toolRoots: { claude: '~/.claude-work' }, reads: [{ at: '~/.claude-work/settings.json', when: 'always', key: HOOK_LIST }],
    source: 'CLAUDE_CONFIG_DIR recorded by teamai init (RELOCATABLE_TOOLS)',
  }),
  settings('claude', 'project', '~/.claude/settings.json', '~/.claude', {
    readGates: [{ kind: 'claude-hooks-enabled', settings: '~/.claude/settings.json', checkout: '<root>' }],
    source: `resolveHookScope: a workspace takes the user hooks (#264); ${CLAUDE_HOOKS_SWITCH}`,
  }),
  settings('claude', 'project', '~/.claude-work/settings.json', '~/.claude-work', {
    userToolRoots: { claude: '~/.claude-work' }, reads: [{ at: '~/.claude-work/settings.json', when: 'always', key: HOOK_LIST }],
    readGates: [{ kind: 'claude-hooks-enabled', settings: '~/.claude-work/settings.json', checkout: '<root>' }],
    source: `a project config that records no toolRoots follows the user config (resolveMemberToolRoots); ${CLAUDE_HOOKS_SWITCH}`,
  }),
  selfSettings('claude', '<root>/.claude/settings.json', '<root>/.claude', 'workspaceUnder', {
    reads: [
      { at: '<root>/.claude/settings.json', when: 'workspaceUnder', key: HOOK_LIST },
      { at: '<root>/.claude/settings.local.json', when: 'workspaceUnder', key: HOOK_LIST },
    ],
    readGates: [{ kind: 'claude-hooks-enabled', settings: '~/.claude/settings.json', checkout: '<root>' }],
    source: `${SELF}; ${CLAUDE_HOOKS_SWITCH}`,
  }),
  settings('codex', 'user', '~/.codex/hooks.json', '~/.codex'),
  settings('codex', 'project', '~/.codex/hooks.json', '~/.codex', { source: 'resolveHookScope: a workspace takes the user hooks (#264)' }),
  selfSettings('codex', '<root>/.codex/hooks.json', '<root>/.codex', 'workspaceUnder'),
  settings('codex-internal', 'user', '~/.codex-internal/hooks.json', '~/.codex-internal', { source: 'assumed from Codex: the build runs Codex from its own home' }),
  settings('tcodex', 'user', '~/.tcodex/hooks.json', '~/.tcodex', { source: 'assumed from Codex: the build runs Codex from its own home' }),
  settings('claude-internal', 'user', '~/.claude-internal/settings.json', '~/.claude-internal', { source: 'assumed from Claude Code: the build runs it from its own home' }),
  selfSettings('claude-internal', '<root>/.claude-internal/settings.json', '<root>/.claude-internal', 'workspaceUnder', {
    reads: 'unknown', source: `${SELF}: the internal builds' own project lookup is not verified`,
  }),
  settings('tclaude', 'user', '~/.tclaude/settings.json', '~/.tclaude', { source: 'assumed from Claude Code: tclaude relocates its whole user data dir' }),
  settings('cursor', 'user', '~/.cursor/hooks.json', '~/.cursor'),
  selfSettings('cursor', '<root>/.cursor/hooks.json', '<root>/.cursor', 'workspaceUnder'),
  settings('copilot', 'user', '~/.copilot/hooks/teamai.json', '~/.copilot'),
  settings('copilot', 'user', '/copilot-home/hooks/teamai.json', '/copilot-home', {
    env: { COPILOT_HOME: '/copilot-home' }, reads: [{ at: '/copilot-home/hooks/teamai.json', when: 'always', key: HOOK_LIST }],
    source: 'Copilot CLI 1.0.98: COPILOT_HOME moves the whole user customization root, hooks included',
  }),
  settings('copilot', 'user', '/recorded/copilot/hooks/teamai.json', '/recorded/copilot', {
    toolHomes: { copilot: '/recorded/copilot' }, reads: [{ at: '/recorded/copilot/hooks/teamai.json', when: 'always', key: HOOK_LIST }],
    source: 'a recorded home wins over a shell without COPILOT_HOME',
  }),
  settings('copilot', 'project', '~/.copilot/hooks/teamai.json', '~/.copilot', {
    workspace: { at: '<root>/.github/hooks/teamai.json', key: HOOK_LIST },
    reads: [
      { at: '~/.copilot/hooks/teamai.json', when: 'always', key: HOOK_LIST },
      { at: '<root>/.github/hooks/teamai.json', when: 'workspaceUnder', key: HOOK_LIST },
    ],
    readGates: [{ kind: 'copilot-folder-trust', config: '~/.copilot/config.json', checkout: '<root>' }],
    source: 'resolveHookScope: a workspace takes the user hooks (#264), and the team hooks in the project file Copilot CLI loads from .github/hooks in a trusted folder (Copilot CLI 1.0.105)',
  }),
  settings('copilot', 'project', '/copilot-home/hooks/teamai.json', '/copilot-home', {
    env: { COPILOT_HOME: '/copilot-home' },
    workspace: { at: '<root>/.github/hooks/teamai.json', key: HOOK_LIST },
    reads: [
      { at: '/copilot-home/hooks/teamai.json', when: 'always', key: HOOK_LIST },
      { at: '<root>/.github/hooks/teamai.json', when: 'workspaceUnder', key: HOOK_LIST },
    ],
    readGates: [{ kind: 'copilot-folder-trust', config: '/copilot-home/config.json', checkout: '<root>' }],
    source: 'Copilot CLI 1.0.98: COPILOT_HOME moves the user hooks and config.json; the project file stays in the project',
  }),
  selfSettings('copilot', '<root>/.github/hooks/teamai.json', '~/.copilot', 'workspaceUnder', {
    readGates: [{ kind: 'copilot-folder-trust', config: '~/.copilot/config.json', checkout: '<root>' }],
    source: `${SELF}: Copilot CLI 1.0.105 runs repo hooks only in a trusted folder (copilot -p, verified)`,
  }),
  settings('qoder', 'user', '~/.qoder/settings.json', '~/.qoder'),
  settings('qoder', 'user', '/qoder/settings.json', '/qoder', {
    env: { QODER_CONFIG_DIR: '/qoder' }, reads: [{ at: '/qoder/settings.json', when: 'always', key: HOOK_LIST }], source: 'QODER_CONFIG_DIR moves Qoder user hooks',
  }),
  settings('qoder', 'user', '/qoder-cli/.qoder/settings.json', '/qoder-cli/.qoder', {
    env: { QODER_CLI_HOME: '/qoder-cli' }, reads: [{ at: '/qoder-cli/.qoder/settings.json', when: 'always', key: HOOK_LIST }], source: 'QODER_CLI_HOME supplies the parent of Qoder user hooks',
  }),
  settings('qoder', 'project', '/qoder/settings.json', '/qoder', {
    env: { QODER_CONFIG_DIR: '/qoder' }, reads: [{ at: '/qoder/settings.json', when: 'always', key: HOOK_LIST }], source: 'QODER_CONFIG_DIR moves the project install user hook file',
  }),
  settings('qoder', 'project', '/qoder-cli/.qoder/settings.json', '/qoder-cli/.qoder', {
    env: { QODER_CLI_HOME: '/qoder-cli' }, reads: [{ at: '/qoder-cli/.qoder/settings.json', when: 'always', key: HOOK_LIST }], source: 'QODER_CLI_HOME moves the project install user hook file',
  }),
  selfSettings('qoder', '<root>/.qoder/settings.json', '~/.qoder', 'cwdOnly', {
    reads: [
      { at: '<root>/.qoder/settings.json', when: 'cwdOnly', key: HOOK_LIST },
      { at: '<root>/.qoder/settings.local.json', when: 'cwdOnly', key: HOOK_LIST },
    ],
    broken: { 'project-subdir': { reason: 'cwd-only', issue: '#1221' } },
    readGates: [{ kind: 'qoder-folder-trust', config: '~/.qoder/settings.json', checkout: '<root>' }],
    source: `${SELF}: <cwd>/.qoder/settings.json, shared with Qoder CN, then settings.local.json beside it; Qoder CLI 1.1.81 reads both only in a trusted folder`,
  }),
  settings('qoder-cn', 'user', '~/.qoder-cn/settings.json', '~/.qoder-cn'),
  settings('qoder-cn', 'user', '/qodercn/settings.json', '/qodercn', {
    env: { QODERCN_CONFIG_DIR: '/qodercn' }, reads: [{ at: '/qodercn/settings.json', when: 'always', key: HOOK_LIST }], source: 'QODERCN_CONFIG_DIR moves Qoder CN user hooks',
  }),
  settings('qoder-cn', 'user', '/qodercn-cli/.qoder-cn/settings.json', '/qodercn-cli/.qoder-cn', {
    env: { QODERCN_CLI_HOME: '/qodercn-cli' }, reads: [{ at: '/qodercn-cli/.qoder-cn/settings.json', when: 'always', key: HOOK_LIST }], source: 'QODERCN_CLI_HOME supplies the parent of Qoder CN user hooks',
  }),
  settings('qoder-cn', 'project', '/qodercn/settings.json', '/qodercn', {
    env: { QODERCN_CONFIG_DIR: '/qodercn' }, reads: [{ at: '/qodercn/settings.json', when: 'always', key: HOOK_LIST }], source: 'QODERCN_CONFIG_DIR moves the project install user hook file',
  }),
  settings('qoder-cn', 'project', '/qodercn-cli/.qoder-cn/settings.json', '/qodercn-cli/.qoder-cn', {
    env: { QODERCN_CLI_HOME: '/qodercn-cli' }, reads: [{ at: '/qodercn-cli/.qoder-cn/settings.json', when: 'always', key: HOOK_LIST }], source: 'QODERCN_CLI_HOME supplies the parent of the Qoder CN project install user hook file',
  }),
  selfSettings('qoder-cn', '<root>/.qoder/settings.json', '~/.qoder-cn', 'cwdOnly', {
    reads: [
      { at: '<root>/.qoder/settings.json', when: 'cwdOnly', key: HOOK_LIST },
      { at: '<root>/.qoder/settings.local.json', when: 'cwdOnly', key: HOOK_LIST },
    ],
    broken: { 'project-subdir': { reason: 'cwd-only', issue: '#1221' } },
    source: `${SELF}: Qoder CN's project hooks are Qoder's <cwd>/.qoder/settings.json`,
  }),
  settings('codebuddy', 'user', '~/.codebuddy/settings.json', '~/.codebuddy', { source: CODEBUDDY_SOURCE }),
  settings('codebuddy', 'user', '/cb/settings.json', '/cb', {
    env: { CODEBUDDY_CONFIG_DIR: '/cb' }, reads: [{ at: '/cb/settings.json', when: 'always', key: HOOK_LIST }],
    retired: [{ at: '~/.codebuddy/settings.json', was: 'default' }],
    source: `${CODEBUDDY_SOURCE}; earlier releases wrote the hooks to ~/.codebuddy`,
  }),
  settings('codebuddy', 'user', '/recorded/codebuddy/settings.json', '/recorded/codebuddy', {
    toolHomes: { codebuddy: '/recorded/codebuddy' }, reads: [{ at: '/recorded/codebuddy/settings.json', when: 'always', key: HOOK_LIST }],
    retired: [{ at: '~/.codebuddy/settings.json', was: 'default' }],
    source: `${CODEBUDDY_SOURCE}; a recorded home wins over a shell without the variable`,
  }),
  settings('codebuddy', 'project', '/cb/settings.json', '/cb', {
    env: { CODEBUDDY_CONFIG_DIR: '/cb' }, reads: [{ at: '/cb/settings.json', when: 'always', key: HOOK_LIST }],
    retired: [{ at: '~/.codebuddy/settings.json', was: 'default' }],
    source: `${CODEBUDDY_SOURCE}; a workspace takes the user hooks`,
  }),
  selfSettings('codebuddy', '<root>/.codebuddy/settings.json', '<root>/.codebuddy', 'cwdOnly', {
    reads: [
      { at: '<root>/.codebuddy/settings.json', when: 'cwdOnly', key: HOOK_LIST },
      { at: '<root>/.codebuddy/settings.local.json', when: 'cwdOnly', key: HOOK_LIST },
    ],
    broken: { 'project-subdir': { reason: 'cwd-only', issue: '#1221' } },
    source: `${SELF}: CodeBuddy Code 2.179.1 runs the hooks of settings.json and settings.local.json, from the session cwd only`,
  }),
  settings('workbuddy', 'user', '~/.workbuddy/settings.json', '~/.workbuddy', { source: 'issue #1221 matrix, WorkBuddy user hooks (t)' }),
  selfSettings('workbuddy', '<root>/.workbuddy/settings.json', '<root>/.workbuddy', 'cwdOnly', { reads: 'unknown', source: `${SELF}: WorkBuddy (?t)` }),
  settings('muse', 'user', '~/.config/muse/settings.json', '~/.config/muse', { source: MUSE_SOURCE }),
  settings('muse', 'user', '/xdg/muse/settings.json', '/xdg/muse', {
    env: { XDG_CONFIG_HOME: '/xdg' }, reads: [{ at: '/xdg/muse/settings.json', when: 'always', key: HOOK_LIST }],
    retired: [{ at: '~/.config/muse/settings.json', was: 'default' }],
    source: `${MUSE_SOURCE}; earlier releases wrote the hooks to ~/.config/muse`,
  }),
  selfSettings('muse', '<root>/.muse/hooks.json', '~/.config/muse', 'workspaceUnder', {
    readGates: [{ kind: 'muse-workspace-trust', config: '~/.config/muse/trust.json', checkout: '<root>' }],
    source: `${SELF}: runs only in a trusted workspace (Muse Code 1.4.14 trust.json)`,
  }),
  settings('muse', 'project', '/xdg/muse/settings.json', '/xdg/muse', {
    env: { XDG_CONFIG_HOME: '/xdg' }, reads: [{ at: '/xdg/muse/settings.json', when: 'always', key: HOOK_LIST }],
    retired: [{ at: '~/.config/muse/settings.json', was: 'default' }],
    source: `${MUSE_SOURCE}; ${TEAM}`,
  }),
  settings('zcode', 'user', '~/.zcode/cli/config.json', '~/.zcode'),
  settings('zcode', 'project', '~/.zcode/cli/config.json', '~/.zcode', {
    install: { self: true },
    source: 'ZCode 3.16.2 source: the CLI runs user-level hooks only, so self mode installs them in ~/.zcode/cli/config.json (#1330)',
  }),
  adapter('opencode', 'user', '~/.config/opencode/plugin', '~/.config/opencode', { source: OPENCODE_SOURCE }),
  adapter('opencode', 'user', '/xdg/opencode/plugin', '/xdg/opencode', {
    env: { XDG_CONFIG_HOME: '/xdg' }, retired: [{ at: '~/.config/opencode/plugin', was: 'default' }],
    source: `${OPENCODE_SOURCE}; earlier releases wrote the plugin to ~/.config/opencode`,
  }),
  adapter('opencode', 'user', '/oc/plugin', '/oc', {
    env: { OPENCODE_CONFIG_DIR: '/oc' }, retired: [{ at: '~/.config/opencode/plugin', was: 'default' }],
    source: OPENCODE_SOURCE,
  }),
  adapter('opencode', 'project', '/xdg/opencode/plugin', '/xdg/opencode', {
    env: { XDG_CONFIG_HOME: '/xdg' }, retired: [{ at: '~/.config/opencode/plugin', was: 'default' }],
    source: `${OPENCODE_SOURCE}; ${TEAM}`,
  }),
  adapter('opencode', 'project', '/oc/plugin', '/oc', {
    env: { OPENCODE_CONFIG_DIR: '/oc' }, retired: [{ at: '~/.config/opencode/plugin', was: 'default' }],
    source: `${OPENCODE_SOURCE}; ${TEAM}`,
  }),
  adapter('opencode', 'project', '~/.config/opencode/plugin', '~/.config/opencode', {
    install: { self: true }, source: `${SELF}: OpenCode loads the HOME plugin, so one copy dispatches every event once`,
  }),
  adapter('pi', 'user', '~/.pi/agent/extensions', '~/.pi', { source: 'issue #1221 matrix, Pi user hooks (v, Pi 0.99.2)' }),
  adapter('pi', 'user', '/pi-agent/extensions', '/pi-agent', {
    env: { PI_CODING_AGENT_DIR: '/pi-agent' }, retired: [{ at: '~/.pi/agent/extensions', was: 'default' }],
    source: 'issue #1221 matrix, PI_CODING_AGENT_DIR row (v); earlier releases wrote the extension to ~/.pi/agent',
  }),
  adapter('pi', 'project', '~/.pi/agent/extensions', '~/.pi', { install: { self: true }, source: `${SELF}: as user scope, the HOME extension` }),
  adapter('pi', 'project', '/pi-agent/extensions', '/pi-agent', {
    env: { PI_CODING_AGENT_DIR: '/pi-agent' }, retired: [{ at: '~/.pi/agent/extensions', was: 'default' }],
    source: `issue #1221 matrix, PI_CODING_AGENT_DIR row (v); ${TEAM}`,
  }),
  adapter('omp', 'user', '~/.omp/agent/extensions', '~/.omp', { source: 'issue #1221 matrix, Oh My Pi user hooks (v, 18.2.1)' }),
  adapter('openclaw', 'user', '/oc-home/.openclaw/workspace/hooks', '/oc-home/.openclaw/workspace', { readGates: openclawGates('/oc-home/.openclaw'), env: { OPENCLAW_HOME: '/oc-home' }, source: OPENCLAW_HOME_SOURCE }),
  adapter('openclaw', 'user', '/oc-home/.openclaw-work/workspace/hooks', '/oc-home/.openclaw-work/workspace', { readGates: openclawGates('/oc-home/.openclaw-work'), env: { OPENCLAW_HOME: '/oc-home' }, envLiterals: { OPENCLAW_PROFILE: 'work' }, source: OPENCLAW_HOME_SOURCE }),
  adapter('hermes', 'user', '~/.hermes-canary/hooks', '~/.hermes-canary', { platforms: ['darwin', 'linux'], envLiterals: { HERMES_DATA_DIR_SUFFIX: '-canary' }, source: HERMES_PROFILE_SOURCE }),
  adapter('hermes', 'user', '$LOCALAPPDATA/hermes-canary/hooks', '$LOCALAPPDATA/hermes-canary', { platforms: ['win32'], envLiterals: { HERMES_DATA_DIR_SUFFIX: '-canary' }, source: HERMES_PROFILE_SOURCE }),
  adapter('hermes', 'user', '~/.hermes/profiles/work/hooks', '~/.hermes/profiles/work', { platforms: ['darwin', 'linux'], texts: [{ at: '~/.hermes/active_profile', text: 'work\n' }], source: HERMES_PROFILE_SOURCE }),
  adapter('openclaw', 'project', '/oc-home/.openclaw/workspace/hooks', '/oc-home/.openclaw/workspace', { readGates: openclawGates('/oc-home/.openclaw'), env: { OPENCLAW_HOME: '/oc-home' }, source: `${OPENCLAW_HOME_SOURCE}; ${TEAM}` }),
  adapter('openclaw', 'project', '/oc-home/.openclaw-work/workspace/hooks', '/oc-home/.openclaw-work/workspace', { readGates: openclawGates('/oc-home/.openclaw-work'), env: { OPENCLAW_HOME: '/oc-home' }, envLiterals: { OPENCLAW_PROFILE: 'work' }, source: `${OPENCLAW_HOME_SOURCE}; ${TEAM}` }),
  adapter('hermes', 'project', '~/.hermes-canary/hooks', '~/.hermes-canary', { platforms: ['darwin', 'linux'], envLiterals: { HERMES_DATA_DIR_SUFFIX: '-canary' }, source: `${HERMES_PROFILE_SOURCE}; ${TEAM}` }),
  adapter('hermes', 'project', '$LOCALAPPDATA/hermes-canary/hooks', '$LOCALAPPDATA/hermes-canary', { platforms: ['win32'], envLiterals: { HERMES_DATA_DIR_SUFFIX: '-canary' }, source: `${HERMES_PROFILE_SOURCE}; ${TEAM}` }),
  adapter('hermes', 'project', '~/.hermes/profiles/work/hooks', '~/.hermes/profiles/work', { platforms: ['darwin', 'linux'], texts: [{ at: '~/.hermes/active_profile', text: 'work\n' }], source: `${HERMES_PROFILE_SOURCE}; ${TEAM}` }),
  adapter('omp', 'user', '~/.omp/profiles/work/agent/extensions', '~/.omp/profiles/work/agent', { envLiterals: { OMP_PROFILE: 'work' }, source: OMP_SOURCE }),
  adapter('omp', 'project', '~/.omp/profiles/work/agent/extensions', '~/.omp/profiles/work/agent', { envLiterals: { OMP_PROFILE: 'work' }, source: `${OMP_SOURCE}; ${TEAM}` }),
  adapter('omp', 'user', '~/.omp/agent/extensions', '~/.omp', { env: { PI_CODING_AGENT_DIR: '/pi-agent' }, source: `${OMP_SOURCE}; teamai does not follow PI_CODING_AGENT_DIR for OMP: Pi owns that directory (docs/designs/model-profiles.md)` }),
  adapter('omp', 'project', '~/.omp/agent/extensions', '~/.omp', { env: { PI_CODING_AGENT_DIR: '/pi-agent' }, source: `${OMP_SOURCE}; teamai does not follow PI_CODING_AGENT_DIR for OMP: Pi owns that directory (docs/designs/model-profiles.md); ${TEAM}` }),
  adapter('omp', 'user', '~/.omp-alt/profiles/work/agent/extensions', '~/.omp-alt/profiles/work/agent', { envLiterals: { PI_CONFIG_DIR: '.omp-alt', PI_PROFILE: 'work' }, source: OMP_SOURCE }),
  adapter('omp', 'project', '~/.omp-alt/profiles/work/agent/extensions', '~/.omp-alt/profiles/work/agent', { envLiterals: { PI_CONFIG_DIR: '.omp-alt', PI_PROFILE: 'work' }, source: `${OMP_SOURCE}; ${TEAM}` }),
  adapter('hermes', 'user', '~/.hermes/hooks', '~/.hermes', { platforms: ['darwin', 'linux'], source: HERMES_SOURCE }),
  adapter('hermes', 'user', '$LOCALAPPDATA/hermes/hooks', '$LOCALAPPDATA/hermes', { platforms: ['win32'], source: HERMES_SOURCE }),
  adapter('hermes', 'user', '/hermes/hooks', '/hermes', { env: { HERMES_HOME: '/hermes' }, source: HERMES_SOURCE }),
  adapter('hermes', 'project', '/hermes/hooks', '/hermes', { env: { HERMES_HOME: '/hermes' }, source: `${HERMES_SOURCE}; ${TEAM}` }),
  adapter('hermes', 'project', '$LOCALAPPDATA/hermes/hooks', '$LOCALAPPDATA/hermes', { platforms: ['win32'], source: `${HERMES_SOURCE}; ${TEAM}` }),
  adapter('hermes', 'user', '/recorded/hermes/hooks', '/recorded/hermes', {
    toolHomes: { hermes: '/recorded/hermes' }, source: `${HERMES_SOURCE}; a recorded home wins over a shell without HERMES_HOME`,
  }),
  adapter('openclaw', 'user', '~/.openclaw/workspace/hooks', '~/.openclaw/workspace', { readGates: openclawGates('~/.openclaw'),
    source: 'OpenClaw 884a96d1 loads workspace hooks from <workspace>/hooks (issue #1221 matrix, v)',
  }),
  adapter('openclaw', 'user', '/oc-state/workspace/hooks', '/oc-state/workspace', { readGates: openclawGates('/oc-state'),
    env: { OPENCLAW_STATE_DIR: '/oc-state' }, source: 'OpenClaw: the workspace defaults to <state dir>/workspace',
  }),
  adapter('openclaw', 'project', '/oc-state/workspace/hooks', '/oc-state/workspace', { readGates: openclawGates('/oc-state'),
    env: { OPENCLAW_STATE_DIR: '/oc-state' }, source: `OpenClaw: the workspace defaults to <state dir>/workspace; ${TEAM}`,
  }),
  adapter('openclaw', 'user', '~/.openclaw-work/workspace/hooks', '~/.openclaw-work/workspace', { readGates: openclawGates('~/.openclaw-work'),
    envLiterals: { OPENCLAW_PROFILE: 'work' }, source: 'OpenClaw: a profile other than default is ~/.openclaw-<profile>, its workspace included',
  }),
  adapter('openclaw', 'project', '~/.openclaw-work/workspace/hooks', '~/.openclaw-work/workspace', { readGates: openclawGates('~/.openclaw-work'),
    envLiterals: { OPENCLAW_PROFILE: 'work' }, source: `OpenClaw: a profile other than default is ~/.openclaw-<profile>; ${TEAM}`,
  }),
  adapter('openclaw', 'user', '/oc-ws/hooks', '/oc-ws', { readGates: openclawGates('~/.openclaw'),
    env: { OPENCLAW_WORKSPACE_DIR: '/oc-ws' }, source: 'OpenClaw: OPENCLAW_WORKSPACE_DIR names the workspace when openclaw.json names none',
  }),
  adapter('openclaw', 'user', '~/oc-cfg-ws/hooks', '~/oc-cfg-ws', { readGates: openclawGates('~/.openclaw', '/oc-cfg/openclaw.json'),
    env: { OPENCLAW_CONFIG_PATH: '/oc-cfg/openclaw.json', OPENCLAW_WORKSPACE_DIR: '/oc-ws' },
    json: [{ at: '/oc-cfg/openclaw.json', value: { agents: { defaults: { workspace: '~/oc-cfg-ws' } } } }],
    source: 'OpenClaw: OPENCLAW_CONFIG_PATH names the openclaw.json read, whose workspace wins over OPENCLAW_WORKSPACE_DIR',
  }),
  adapter('openclaw', 'user', '~/.openclaw/workspace/hooks', '~/.openclaw/workspace', { readGates: openclawGates('~/.openclaw'),
    invalidJson: ['~/.openclaw/openclaw.json'],
    source: 'an openclaw.json teamai cannot parse leaves the workspace OPENCLAW_WORKSPACE_DIR or the state dir gives, where the hook still goes',
  }),
  {
    tool: 'openclaw', scope: 'user', existingDirs: ['~/.openclaw'], installed: { probe: '~/.openclaw/workspace', met: false },
    writes: [], reads: [], source: 'no OpenClaw workspace: nothing loads a hook teamai would write',
  },
  adapter('dsh', 'user', '~/.teamai/dsh', '~/.dsh', { source: 'dsh-hooks.ts: the bridge config teamai mounts through $DSH_HOME/cordis.patch.yml (#1219, #1223)' }),
  adapter('dsh', 'user', '~/.teamai/dsh', '/dsh', { env: { DSH_HOME: '/dsh' }, source: 'dsh config.ts dshHome: DSH_HOME moves the home, not teamai\'s bridge config' }),
  {
    tool: 'my-tool', scope: 'user', existingDirs: ['~/.my-tool'], installed: { probe: '~/.my-tool', met: true },
    install: { toolPaths: { 'my-tool': { skills: '.my-tool/skills', settings: '.my-tool/settings.json' } } },
    writes: [{ at: '~/.my-tool/settings.json', key: HOOK_LIST }], reads: 'unknown',
    source: 'a custom tool takes Claude-shaped hooks in its configured settings file, as it always has',
  },
  settings('joycode', 'user', '~/.joycode/hooks.json', '~/.joycode', { source: 'JoyCode Desktop 0.6.0 bundle and lifecycle component: ~/.joycode/hooks.json takes Claude-shaped hooks (source)' }),
  settings('joycode', 'user', '/joycode/hooks.json', '/joycode', { env: { JOYCODE_HOME: '/joycode' }, source: JOYCODE_SOURCE }),
  settings('joycode', 'project', '/joycode/hooks.json', '/joycode', { env: { JOYCODE_HOME: '/joycode' }, source: 'resolveHookScope: a workspace takes JoyCode user hooks' }),
  settings('grok', 'user', '/grok/hooks/teamai.json', '/grok', { env: { GROK_HOME: '/grok' }, source: 'Grok CLI: GROK_HOME moves ~/.grok, including hooks/teamai.json' }),
  {
    tool: 'grok', scope: 'project', env: { GROK_HOME: '/grok' },
    writes: [{ at: '/grok/hooks/teamai.json', key: HOOK_LIST }],
    workspace: { at: '<root>/.grok/hooks/teamai.json', key: HOOK_LIST },
    existingDirs: ['/grok'], installed: { probe: '/grok', met: true },
    reads: [
      { at: '/grok/hooks/teamai.json', when: 'always', key: HOOK_LIST },
      { at: '<root>/.grok/hooks/teamai.json', when: 'workspaceUnder', key: HOOK_LIST },
    ],
    readGates: [{ kind: 'grok-folder-trust', trust: '/grok/trusted_folders.toml', checkout: '<root>' }],
    source: 'Grok CLI: a workspace takes the user hooks under GROK_HOME and its own .grok/hooks/teamai.json once the folder is trusted',
  },
  selfSettings('joycode', '<root>/.joycode/hooks.json', '<root>/.joycode', 'workspaceUnder', { source: 'JoyCode Desktop 0.6.0 lifecycle component: <project>/.joycode/hooks.json (source)' }),
  adapter('kiro', 'user', '~/.kiro/hooks', '~/.kiro', { source: 'Kiro CLI V3 docs: hook files in ~/.kiro/hooks load for every agent (#1341)' }),
  { tool: 'trae', scope: 'user', channel: 'unknown', existingDirs: [], installed: { probe: '~/.trae', met: false }, source: 'issue #1221 matrix: Trae hooks ?t' },
];

describeLocateMatrix('hooks', ROWS);
