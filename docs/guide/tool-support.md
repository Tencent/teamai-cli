# Tool support

Where teamai writes each agent resource for each tool, and what the tool reads, as teamai's tool descriptor (`src/tools.ts`) records it.

Generated: do not edit by hand. Regenerate with `node scripts/check-docs.mjs --write` after changing the descriptor.

- A path is the place the tool reads, then the evidence for it: `v` a real tool run, or the tool's own loader run on teamai's output; `s` the tool's source; `d` its docs; `t` teamai's code only.
- `—` teamai writes nothing there: the tool has no such channel, or teamai does not use it. `?` unknown: teamai writes nothing there. `written; reads ?`: teamai writes the configured path, and where the tool reads is unknown.
- A home moves with the variable after it. A path under `~/<home>` follows the move.
- For CodeBuddy, `installed` in `teamai hooks list` confirms the hook configuration. TeamAI has not verified that the IntelliJ IDEA plugin on Windows runs those hooks. After a turn in the workspace, check `~/.teamai/debug.log` for new `[hook-dispatch]` entries before relying on usage stats.

## User scope

Rule and agent folder files: how the tool reads the files a user-scope rule or agent folder names in the data home: `none` with no prompt, `grant` once teamai adds that directory to the setting named, `copy`: it may ask, and pull warns once. In a project every tool reads them in the worktree.

| Tool | Home | Skills | Rules | Rule and agent folder files | Instruction blocks | Agents | Hooks | MCP | Sessions |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Claude Code | `~/.claude` | `~/.claude/skills` d | `~/.claude/rules` v | grant `permissions.additionalDirectories` v | `~/.claude/CLAUDE.md` v | `~/.claude/agents` v | `~/.claude/settings.json` v | `~/.claude.json` v | claude-code |
| Codex CLI | `~/.codex` | `~/.codex/skills` v<br>`~/.agents/skills` v | in the blocks file (Codex AGENTS.md) | copy | `~/.codex/AGENTS.md` v | `~/.codex/agents` v | `~/.codex/hooks.json` v | `~/.codex/config.toml` v | codex |
| Codex CLI Internal | `~/.codex-internal` | written; reads ? | in the blocks file (Codex AGENTS.md) | copy | written; reads ? | written; reads ? | `~/.codex-internal/hooks.json` t | ? | codex-internal |
| Claude Code Internal | `~/.claude-internal` | written; reads ? | written; reads ? | copy | written; reads ? | written; reads ? | `~/.claude-internal/settings.json` t | ? | claude-internal |
| TClaude | `~/.tclaude` | written; reads ? | written; reads ? | copy | written; reads ? | written; reads ? | `~/.tclaude/settings.json` t | written; reads ? | tclaude |
| TCodex | `~/.tcodex` | written; reads ? | in the blocks file (Codex AGENTS.md) | copy | written; reads ? | written; reads ? | `~/.tcodex/hooks.json` t | ? | tcodex |
| Cursor | `~/.cursor` | written; reads ? | `~/.cursor/rules` v from a session under ~ | copy | `~/.cursor/rules` v from a session under ~ | `~/.cursor/agents` s | `~/.cursor/hooks.json` s | `~/.cursor/mcp.json` s | cursor |
| Copilot | `~/.copilot` `$COPILOT_HOME` | `~/.copilot/skills` v | `~/.copilot/instructions` v | copy | `~/.copilot/copilot-instructions.md` v | `~/.copilot/agents` s | `~/.copilot/hooks/teamai.json` s | `~/.copilot/mcp-config.json` v | copilot |
| JoyCode | `~/.joycode` `$JOYCODE_HOME` | written; reads ? | in the blocks file (JoyCode rules.txt) | copy | `~/.joycode/rules.txt` s | `~/.joycode/agents` s<br>indexed by `agent.json` | `~/.joycode/hooks.json` s | — | joycode |
| Qoder | `~/.qoder` `$QODER_CONFIG_DIR` `$QODER_CLI_HOME/.qoder` | written; reads ? | `~/.qoder/rules` v | copy | `~/.qoder/rules` s | `~/.qoder/agents` s | `~/.qoder/settings.json` s | `~/.qoder/settings.json` s | qoder |
| Qoder CN | `~/.qoder-cn` `$QODERCN_CONFIG_DIR` `$QODERCN_CLI_HOME/.qoder-cn` | written; reads ? | `~/.qoder-cn/rules` v | copy | `~/.qoder-cn/rules` t | `~/.qoder-cn/agents` s | `~/.qoder-cn/settings.json` s | `~/.qoder-cn/settings.json` s | qoder-cn |
| Kiro | `~/.kiro` | written; reads ? | `~/.kiro/steering` d | copy | `~/.kiro/steering` d | `~/.kiro/agents` d | kiro-hooks d | `~/.kiro/settings/mcp.json` d | — |
| Trae | `~/.trae` | written; reads ? | written; reads ? | copy | `~/.trae/user_rules` d | ? | ? | — | — |
| Trae CN | `~/.trae-cn` | written; reads ? | written; reads ? | copy | `~/.trae-cn/user_rules` d | `~/.trae-cn/agents` d | ? | — | — |
| ZCode | `~/.zcode` | written; reads ? | in the blocks file (ZCode AGENTS.md) | copy | `~/.zcode/AGENTS.md` s | `~/.zcode/agents` s | `~/.zcode/cli/config.json` s | `~/.zcode/cli/config.json` s | zcode |
| Oh My Pi | `~/.omp/agent` `~/$PI_CONFIG_DIR/agent` `~/$PI_CONFIG_DIR/profiles/$OMP_PROFILE/agent` (or `$PI_PROFILE`) | `~/.omp/agent/skills` v | `~/.omp/agent/rules` v | copy | `~/.omp/agent/RULES.md` v | `~/.omp/agent/agents` v | omp-extension v | `~/.omp/agent/mcp.json` v | omp |
| Pi Coding Agent | `~/.pi/agent` `$PI_CODING_AGENT_DIR` | `~/.pi/agent/skills` v | in the blocks file (Pi AGENTS.md) | copy | `~/.pi/agent/AGENTS.override.md` v<br>`~/.pi/agent/AGENTS.md` v | Not delivered: Pi prompt templates are slash commands, not isolated subagents; teamai does not map team agents to templates. | pi-extension v | `~/.pi/agent/mcp.json` v | pi |
| CodeBuddy | `~/.codebuddy` `$CODEBUDDY_CONFIG_DIR` | `~/.codebuddy/skills` v | `~/.codebuddy/rules` v | copy | `~/.codebuddy/CODEBUDDY.md` s | `~/.codebuddy/agents` s | `~/.codebuddy/settings.json` s | first of `~/.codebuddy/.mcp.json`, `~/.codebuddy/mcp.json`, `~/.codebuddy.json` (in `$CODEBUDDY_CONFIG_DIR` when set) s | codebuddy |
| OpenClaw | `~/.openclaw` `$OPENCLAW_STATE_DIR` `$OPENCLAW_HOME/.openclaw[-$OPENCLAW_PROFILE]` | written; reads ? | in the blocks file (OpenClaw workspace AGENTS.md) | copy | written; reads ? | — | openclaw-hook v | `~/.openclaw/openclaw.json` d | — |
| Hermes | `~/.hermes` `$HERMES_HOME` `~/.hermes$HERMES_DATA_DIR_SUFFIX` `%LOCALAPPDATA%\hermes$HERMES_DATA_DIR_SUFFIX` `<home>/profiles/<active_profile>` | `~/.hermes/skills` s | in the blocks file (Hermes SOUL.md) | copy | `~/.hermes/SOUL.md` s | — | hermes-plugin v | `~/.hermes/config.yaml` d | hermes |
| DeepSeek Harness | `~/.dsh` `$DSH_HOME` | `~/.dsh/skills` v | in the blocks file (DeepSeek Harness AGENTS.md) | copy | `~/.dsh/AGENTS.md` s | — | dsh-hooks s | `~/.dsh/cordis.patch.yml` s | — |
| WorkBuddy | `~/.workbuddy` | written; reads ? | `~/.workbuddy/rules` s | copy | `~/.workbuddy/rules` s | `~/.workbuddy/agents` s | `~/.workbuddy/settings.json` t | first of `~/.workbuddy/.mcp.json`, `~/.workbuddy/mcp.json`, `~/.codebuddy.json` (in `$CODEBUDDY_CONFIG_DIR` when set) s | workbuddy |
| WorkBuddy Pro | `~/.workbuddypro` | `~/.workbuddypro/skills` v | `~/.workbuddypro/rules` t | copy | `~/.workbuddypro/rules` t | `~/.workbuddypro/agents` t | `~/.workbuddypro/settings.json` v | first of `~/.workbuddypro/.mcp.json`, `~/.workbuddypro/mcp.json` v | workbuddypro |
| OpenCode | `~/.config/opencode` `$OPENCODE_CONFIG_DIR` `$XDG_CONFIG_HOME/opencode` | `~/.config/opencode/skills` v<br>`~/.claude/skills` v | `~/.config/opencode/rules` v | copy | `~/.config/opencode/teamai-context.md` v | `~/.config/opencode/agents` v | opencode-plugin s | `~/.config/opencode/opencode.json` v | opencode |
| Muse Code | `~/.config/muse` `$XDG_CONFIG_HOME/muse` | `~/.config/muse/skills` v<br>`~/.agents/skills` v<br>`~/.claude/skills` v | in the blocks file (Muse Code AGENTS.md) | copy | `~/.config/muse/AGENTS.md` v | `~/.config/muse/agents` s | `~/.config/muse/settings.json` v | `~/.config/muse/settings.json` s | muse |
| Antigravity | `~/.gemini/config` | `~/.gemini/config/skills` v<br>`~/.agents/skills` v | `~/.gemini/config/rules` v | copy | `~/.gemini/config/rules` v | `~/.gemini/config/agents` v | agy-hooks v | `~/.gemini/config/mcp_config.json` v | agy |
| Grok | `~/.grok` `$GROK_HOME` | `~/.grok/skills` d<br>`~/.agents/skills` d | `~/.grok/rules` d | copy | `~/.grok/rules` d | `~/.grok/agents` d | `~/.grok/hooks/teamai.json` d | `~/.grok/config.toml` d | grok |

## Project scope

Paths are relative to the project root. `cwd only`: the tool reads it only from a session started at the root. Hooks are the ones self mode writes; `user hooks` means it keeps the user-scope ones.

| Tool | Skills | Rules | Instruction blocks | Agents | Hooks | MCP |
| --- | --- | --- | --- | --- | --- | --- |
| Claude Code | written; reads ? | `.claude/rules` v | `.claude/rules` v | `.claude/agents` v | `.claude/settings.json` v<br>`.claude/settings.local.json` v | `.mcp.json` v |
| Codex CLI | written; reads ? | session hook v | session hook v | `.codex/agents` v | `.codex/hooks.json` v | `.codex/config.toml` v |
| Codex CLI Internal | written; reads ? | session hook t | session hook t | written; reads ? | written; reads ? | ? |
| Claude Code Internal | written; reads ? | written; reads ? | written; reads ? | written; reads ? | written; reads ? | ? |
| TClaude | written; reads ? | written; reads ? | written; reads ? | written; reads ? | written; reads ? | `.mcp.json` t |
| TCodex | written; reads ? | session hook t | session hook t | written; reads ? | written; reads ? | ? |
| Cursor | written; reads ? | `.cursor/rules` v | `.cursor/rules` v | `.cursor/agents` v | `.cursor/hooks.json` s | `.cursor/mcp.json` s |
| Copilot | `.github/skills` v | `.github/instructions` v | `.github/copilot-instructions.md` v<br>`.github/instructions` v | `.github/agents` s | `.github/hooks/teamai.json` s | `.github/mcp.json` v |
| JoyCode | written; reads ? | `.joycode/rules` v | — | `.joycode/agents` s<br>indexed by `agent.json` | `.joycode/hooks.json` s | — |
| Qoder | written; reads ? | `.qoder/rules` v | `.qoder/rules` s | `.qoder/agents` s | `.qoder/settings.json` s cwd only<br>`.qoder/settings.local.json` s cwd only | `.qoder/settings.json` s |
| Qoder CN | written; reads ? | `.qoder/rules` v | `.qoder/rules` t | `.qoder/agents` t | `.qoder/settings.json` s cwd only<br>`.qoder/settings.local.json` t cwd only | `.qoder/settings.json` t |
| Kiro | written; reads ? | `.kiro/steering` d | `.kiro/steering` d | `.kiro/agents` d | user hooks | `.kiro/settings/mcp.json` d |
| Trae | written; reads ? | `.trae/rules` t | `.trae/rules` d | `.trae/agents` s cwd only | ? | `.trae/mcp.json` d |
| Trae CN | written; reads ? | `.trae/rules` t | `.trae/rules` d | `.trae/agents` s cwd only | ? | `.trae/mcp.json` d |
| ZCode | written; reads ? | session hook s | session hook s | `.zcode/agents` s cwd only | user hooks | `.zcode/config.json` s |
| Oh My Pi | written; reads ? | `.omp/rules` v cwd only | extension v | `.omp/agents` v | user hooks | `.omp/mcp.json` v cwd only |
| Pi Coding Agent | `.pi/skills` v cwd only | extension v | extension v | Not delivered: Pi prompt templates are slash commands, not isolated subagents; teamai does not map team agents to templates. | user hooks | `.pi/mcp.json` v cwd only |
| CodeBuddy | written; reads ? | `.codebuddy/rules` s cwd only | `.codebuddy/rules` s cwd only | `.codebuddy/agents` s cwd only | `.codebuddy/settings.json` s cwd only<br>`.codebuddy/settings.local.json` v cwd only | first of `.mcp.json`, `mcp.json` s cwd only |
| OpenClaw | written; reads ? | — | — | — | user hooks | — |
| Hermes | `~/.hermes/skills` s | — | plugin s | — | user hooks | — |
| DeepSeek Harness | written; reads ? | session hook s | session hook s | — | user hooks | — |
| WorkBuddy | written; reads ? | written; reads ? | written; reads ? | `.workbuddy/agents` t cwd only | written; reads ? | first of `.mcp.json`, `mcp.json` s cwd only |
| WorkBuddy Pro | written; reads ? | written; reads ? | written; reads ? | `.workbuddypro/agents` t cwd only | written; reads ? | first of `.mcp.json`, `mcp.json` s cwd only |
| OpenCode | `.opencode/skills` v<br>`.claude/skills` v | `.opencode/rules` v | `.opencode/teamai-context.md` v | `.opencode/agents` v | user hooks | `opencode.json` v<br>`.opencode/teamai-mcp.json` v |
| Muse Code | `.agents/skills` v | session hook v | session hook v | written; reads ? | `.muse/hooks.json` v | `.mcp.json` s |
| Antigravity | `.agents/skills` v | `.agents/rules` v | `.agents/rules` v | `.agents/agents` v | user hooks | `.agents/plugins/teamai/mcp_config.json` v |
| Grok | `.grok/skills` d<br>`.agents/skills` d | `.grok/rules` d | `.grok/rules` d | `.grok/agents` d | `.grok/hooks/teamai.json` d | `.grok/config.toml` d |

## Native slash commands

For [`commands/review-diff.md`](sharing.md#slash-commands), `teamai pull` writes the files below and skips scopes marked `—`. [Kiro](https://kiro.dev/docs/cli/chat/manage-prompts/) supports `/review-diff` in CLI V3. [Copilot prompt files](https://code.visualstudio.com/docs/agent-customization/prompt-files) run only in VS Code’s Local harness. [Antigravity](https://antigravity.google/docs/migration/workflows-to-skills/) still reads legacy Markdown workflows but has deprecated them.

| Tool | User scope | Project scope |
| --- | --- | --- |
| Claude Code | `~/.claude/commands/review-diff.md` d | `.claude/commands/review-diff.md` d |
| Codex CLI | — | — |
| Codex CLI Internal | — | — |
| Claude Code Internal | — | — |
| TClaude | — | — |
| TCodex | — | — |
| Cursor | `~/.cursor/commands/review-diff.md` d | `.cursor/commands/review-diff.md` d |
| Copilot | — | `.github/prompts/review-diff.prompt.md` d |
| JoyCode | — | — |
| Qoder | `~/.qoder/commands/review-diff.md` d | `.qoder/commands/review-diff.md` d |
| Qoder CN | `~/.qoder-cn/commands/review-diff.md` d | `.qoder/commands/review-diff.md` d |
| Kiro | `~/.kiro/prompts/review-diff.md` d | `.kiro/prompts/review-diff.md` d |
| Trae | — | `.trae/commands/review-diff.md` d |
| Trae CN | `~/.trae-cn/commands/review-diff.md` d | `.trae/commands/review-diff.md` d |
| ZCode | `~/.zcode/commands/review-diff.md` d | `.zcode/commands/review-diff.md` d |
| Oh My Pi | `~/.omp/agent/commands/review-diff.md` d | `.omp/commands/review-diff.md` d |
| Pi Coding Agent | `~/.pi/agent/prompts/review-diff.md` d | `.pi/prompts/review-diff.md` d |
| CodeBuddy | `~/.codebuddy/commands/review-diff.md` d | `.codebuddy/commands/review-diff.md` d |
| OpenClaw | — | — |
| Hermes | — | — |
| DeepSeek Harness | — | — |
| WorkBuddy | — | `.codebuddy/commands/review-diff.md` d |
| WorkBuddy Pro | — | — |
| OpenCode | `~/.config/opencode/commands/review-diff.md` d | `.opencode/commands/review-diff.md` d |
| Muse Code | — | — |
| Antigravity | `~/.gemini/config/global_workflows/review-diff.md` d | `.agents/workflows/review-diff.md` d |
| Grok | `~/.grok/commands/review-diff.md` d | `.grok/commands/review-diff.md` d |

## Run time and teamai's own AI

User scope, from #1221's matrix; a fix merged since is marked `t`, with a note. `✓` works. `◐` works by default, and a condition breaks it while doctor still reports it delivered. `✗` broken in the default setup. `+` the tool supports it and teamai does not build it. `—` the tool has no such feature. `?` unknown. The letter after the mark is the evidence, as above.

| Tool | Env | Workflows (local driver) | Unattended prompts | Recall | Stats | Tokens & cost | AI backend | Session judge | HTTP agent hooks |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Claude Code | ✓t | ✓v | ✓v | ✓v | ✓v | ✓v | ✓v | ✓t<sup>1</sup> | ✓v |
| Codex CLI | ✓t | ✓t | ✓d | ✓v | ✓t<sup>2</sup> | ✓v | ✓v | ✓t<sup>1</sup> | ✓t<sup>3</sup> |
| Codex CLI Internal | ? | ✓t | ✓t | ? | ? | ✓t | ✓t | ? | ? |
| Claude Code Internal | ? | ✓t | ✓t | ? | ? | ✓t | ✓t | ? | ? |
| TClaude | ? | ✓t | ✓t | ? | ? | ✓t | ✓t | ? | ? |
| TCodex | ? | ✓t | ✓t | ? | ? | ✓t | ✓t | ? | ? |
| Cursor | ? | +s<sup>4</sup> | ? | ✗v<sup>5</sup> | ✓v<sup>6</sup> | +d<sup>7</sup> | ✓d | ✓t<sup>1</sup> | +t<sup>8</sup> |
| Copilot | ? | +s | ? | ✓v | ✓t<sup>2</sup> | ✓t<sup>9</sup> | ✓d | ✓t<sup>1</sup> | —t |
| JoyCode | ? | ? | ? | ◐s | ✓t<sup>2</sup> | ✓t | ? | ✓t<sup>1</sup> | ? |
| Qoder | ? | ? | ? | ◐s | ✓s | ◐t<sup>10</sup> | ✓d | ✓s<sup>11</sup> | ✓s |
| Qoder CN | ? | ? | ? | ◐s | ✓s | ◐t<sup>10</sup> | ? | ✓s<sup>11</sup> | ✓t<sup>12</sup> |
| Kiro | ? | ? | ? | ◐d | ? | ? | ✓d | ✓d<sup>13</sup> | ✓d<sup>14</sup> |
| Trae | ? | ? | ? | ? | ? | ? | ? | ✓s<sup>15</sup> | ? |
| Trae CN | ? | ? | ? | ? | ? | ? | ? | ✓s<sup>15</sup> | ? |
| ZCode | ✓t | +s | ? | ✓s | ✓s | ? | +s | ✓d<sup>16</sup> | +t<sup>17</sup> |
| Oh My Pi | ✓s | +s | ? | ✓v | ✓t<sup>2</sup> | ✓t | ✓d | ✓s<sup>18</sup> | ✓s<sup>19</sup> |
| Pi Coding Agent | ✓s | +v | ? | ✓v | ✓t<sup>2</sup> | ✓t | ✓s | ◐s<sup>20</sup> | ✓s<sup>21</sup> |
| CodeBuddy | ? | ✓d | ✓d | ✓s | ✓v | ✓t | ✓d | ✓t<sup>1</sup> | ✓s |
| OpenClaw | ◐d | +d | ? | ✓s | +s | +s<sup>22</sup> | ✓d | ◐s<sup>23</sup> | ✓s<sup>24</sup> |
| Hermes | ◐s | +s | ? | ✓v | +s | +s<sup>22</sup> | ✓s | ✓s<sup>25</sup> | ✓s<sup>26</sup> |
| DeepSeek Harness | ✗s | +s | ? | ✓s | ✓t<sup>2</sup> | +s<sup>27</sup> | +s | ◐s<sup>28</sup> | —t |
| WorkBuddy | ? | ✓t | ✓t | ✓t | ? | ✓t | ✓t | ✓t<sup>29</sup> | ? |
| WorkBuddy Pro | ? | ✓t | ✓t | ✓t | ? | ✓t | ✓t | ✓t<sup>29</sup> | ? |
| OpenCode | ? | ✓t | ✓d | ✓v | ✓t<sup>2</sup> | ✓v | ✓v | ✓t<sup>1</sup> | ✓v<sup>30</sup> |
| Muse Code | ✓t | +v | ? | ✓t | ✓v | ✓t | ✓v | ✓t<sup>1</sup> | ✓t<sup>31</sup> |
| Antigravity | ✓v<sup>32</sup> | ✓v | ✓d | ✓v | ✓v | ◐v<sup>33</sup> | ✓v | ✓t<sup>34</sup> | ✓t<sup>35</sup> |
| Grok | ? | ✓s | ✓d<sup>36</sup> | ? | ? | +s<sup>37</sup> | ✓s | ? | +s<sup>38</sup> |

Notes:

1. #1386 the session judges its skill-driven run; not rerun
2. A1 (#1245) records its skill loads; not rerun
3. #1224 runs the Codex trust pass; not rerun
4. Cursor IDE: —
5. Cursor IDE: ✓v
6. Cursor IDE: ✓t
7. usage is in the Cursor account dashboard only
8. team hooks use a dispatcher and bridge; HTTP agent hooks are not installed in the Cursor hook format
9. one request per model from the session.shutdown totals, priced without long-prompt rates; not run
10. Qoder bills credits and can write zero token counts
11. Claude Code-style subagents, transcripts under <id>/subagents/ (qodercli 1.1.78); not run
12. #1224 writes ~/.qoder-cn/settings.json; not rerun
13. a subagent works in its own context window, without the conversation; not run
14. runs from teamai's team-hook bridge, which can block a tool call; Kiro's hook docs
15. the Task tool starts a fresh subagent; no session variable, so the session names its tool with --tools; not run
16. the built-in general-purpose subagent works in its own context; not run
17. refused until teamai writes the hooks.events shape (#1224)
18. the task tool starts each child as a new agent session (omp 18.12.6); not run
19. runs from teamai's team-hook bridge, which can block a tool call; OMP's extension source
20. bare Pi starts no subagent, so its session answers h4 and teamai judges the run in the background through pi at best-effort; the subagent example extension adds one (since 0.24.0); not run
21. runs from teamai's team-hook bridge, which can block a tool call; Pi's extension source
22. no Stop hook reaches the dashboard
23. sessions_spawn with isolated context, in the coding and messaging tool profiles; a tool policy can remove it; not run
24. runs from teamai's team-hook bridge, which can block a tool call; OpenClaw's plugin source
25. delegate_task starts a child agent with a fresh conversation; not run
26. runs from teamai's team-hook bridge, which can block a tool call; Hermes's shell-hook source
27. zstd session files need a newer Node than 20
28. the subagent tool with the fresh spawn backend, not fork; the minimal preset leaves it out; not run
29. CodeBuddy's engine, whose session judges its skill-driven run; not run
30. runs from teamai's team-hook bridge, which can block a tool call; OpenCode 1.18.23 ran a team hook through it
31. #1224 writes them to settings.json; not rerun
32. agy 1.4.8 run_command inherits the environment agy starts in
33. agy 1.4.10 session read 2026-10-31; it names no model, so its tokens show unpriced
34. invoke_subagent starts a fresh conversation that gets only its prompt (agy 1.4.8); no session variable, so the session names its tool with --tools; not run
35. runs from teamai's team-hook bridge, which can block a tool call; the dispatcher hands it a Claude payload
36. headless --always-approve
37. usage.json session totals
38. Claude-shaped ~/.grok/hooks/teamai.json

## Tool instances

A team or a member adds an [instance](./reference.md#team-tools-tools) of these tools only, and teamai refuses an instance of any other tool:

- Claude Code (`claude`)
- Codex CLI (`codex`)
- Grok (`grok`)

## Workflow steps at a moved home

A workflow step on one of these tools starts it with the variable after it set to the home teamai delivered to, the root `init` recorded (`toolRoots`) or the [recorded home](./reference.md#recorded-tool-homes-teamaitool-homesjson), even from a shell without that variable or one that names another directory. When a recorded directory is gone, the step does not start the tool and its failure says how to fix the record. Any other tool starts with the shell's variables, so start its run from a shell that sets them:

- Claude Code (`claude`): `CLAUDE_CONFIG_DIR`
- Codex CLI (`codex`): `CODEX_HOME`
- Pi Coding Agent (`pi`): `PI_CODING_AGENT_DIR`
- CodeBuddy (`codebuddy`): `CODEBUDDY_CONFIG_DIR`
- Grok (`grok`): `GROK_HOME`
