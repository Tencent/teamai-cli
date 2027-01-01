import { describe, it, expect, vi, beforeEach } from 'vitest';
import path from 'node:path';

// ── Mocks ────────────────────────────────────────────────

let mockFiles: Record<string, unknown> = {};

vi.mock('../utils/fs.js', () => ({
  readJson: vi.fn(async (filePath: string) => mockFiles[filePath] ?? null),
  readJsonObject: vi.fn(async (filePath: string) => (filePath in mockFiles
    ? { kind: 'ok', value: mockFiles[filePath] } : { kind: 'missing' })),
  // The files these tests hold are plain JSON, which the comment-keeping writer writes as writeJson does.
  writeJsonKeepingComments: vi.fn(async (_file: string, _data: unknown, writePlain: () => Promise<void>) => writePlain()),
  writeJson: vi.fn(async (filePath: string, data: unknown) => {
    mockFiles[filePath] = JSON.parse(JSON.stringify(data));
  }),
  ensureDir: vi.fn(),
  pathExists: vi.fn(async () => true),
  readFileSafe: vi.fn(async () => null),
}));

vi.mock('@teamai/shared/log', () => ({
  log: {
    info: vi.fn(),
    success: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  },
}));

import { getHookStatus, injectHooks, removeHooks, injectHooksToAllTools, reconcileHooksToAllTools, TEAMAI_HOOK_SUBCOMMANDS, TEAMAI_LEGACY_HOOK_SUBCOMMANDS, CLAUDE_TO_CURSOR_EVENTS, reconcileHooks, applyAgentHook, removeAgentHook, isAgentHookSupportedTool, isAgentHookEvent, agentHookDescription } from '../hooks.js';

// ── Helpers ──────────────────────────────────────────────

function extractCommands(hooks: Record<string, unknown[]>): string[] {
  const cmds: string[] = [];
  for (const entries of Object.values(hooks)) {
    for (const entry of entries as Array<Record<string, unknown>>) {
      if (entry.command) {
        cmds.push(entry.command as string);
      } else if (entry.hooks) {
        for (const h of entry.hooks as Array<Record<string, string>>) {
          cmds.push(h.command);
        }
      }
    }
  }
  return cmds;
}

function extractTeamaiSubcommands(hooks: Record<string, unknown[]>): string[] {
  const cmds = extractCommands(hooks);
  const subcmds = new Set<string>();
  for (const cmd of cmds) {
    const match = cmd.match(/teamai\s+([\w-]+)/);
    if (match) subcmds.add(match[1]);
  }
  return [...subcmds].sort();
}

// ── Tests ────────────────────────────────────────────────

describe('hooks', () => {
  beforeEach(() => {
    mockFiles = {};
    vi.clearAllMocks();
  });

  describe('inject — empty file', () => {
    it('Claude format: injects 5 events with 5 dispatch hooks into empty settings.json', async () => {
      await injectHooks('/test/settings.json', 'claude');

      const result = mockFiles['/test/settings.json'] as { hooks: Record<string, unknown[]> };
      expect(result.hooks).toBeDefined();

      const events = Object.keys(result.hooks);
      expect(events).toEqual(['SessionStart', 'Stop', 'PostToolUse', 'UserPromptSubmit', 'SubagentStop']);

      // Merged dispatch format: one dispatch entry per event+matcher.
      // SessionStart(*:1), Stop(*:1),
      // PostToolUse(*:1), UserPromptSubmit(*:1), SubagentStop(*:1)
      expect(result.hooks['SessionStart']).toHaveLength(1);
      expect(result.hooks['Stop']).toHaveLength(1);
      expect(result.hooks['PostToolUse']).toHaveLength(1);
      expect(result.hooks['UserPromptSubmit']).toHaveLength(1);
      expect(result.hooks['SubagentStop']).toHaveLength(1);
    });

    it('Cursor format: injects 4 events with 4 dispatch hooks into empty hooks.json', async () => {
      await injectHooks('/test/hooks.json', 'cursor');

      const result = mockFiles['/test/hooks.json'] as { version: number; hooks: Record<string, unknown[]> };
      expect(result.version).toBe(1);
      expect(result.hooks).toBeDefined();

      const events = Object.keys(result.hooks);
      expect(events).toEqual(['sessionStart', 'stop', 'postToolUse', 'beforeSubmitPrompt']);

      // Same merged structure
      expect(result.hooks['sessionStart']).toHaveLength(1);
      expect(result.hooks['stop']).toHaveLength(1);
      expect(result.hooks['postToolUse']).toHaveLength(1);
      expect(result.hooks['beforeSubmitPrompt']).toHaveLength(1);
    });

    it('Codex format: injects PascalCase events into hooks.json', async () => {
      await injectHooks('/test/codex-hooks.json', 'codex');

      const result = mockFiles['/test/codex-hooks.json'] as { hooks: Record<string, Array<{ matcher?: string; description?: string; hooks: Array<{ command: string; statusMessage?: string }> }>> };
      expect(result.hooks).toBeDefined();
      expect(Object.keys(result.hooks)).toEqual(['SessionStart', 'Stop', 'PostToolUse', 'UserPromptSubmit', 'SubagentStop', 'SubagentStart']);
      expect(result.hooks.PostToolUse).toHaveLength(1);
      expect(result.hooks.SessionStart[0].hooks[0].command).toContain('--tool codex');
      expect(result.hooks.SessionStart[0].description).toBeUndefined();
      for (const [event, entries] of Object.entries(result.hooks)) {
        expect(entries[0].hooks[0].statusMessage).toBe(`teamai-${event}`);
      }
    });

    it('Codex format: writes additionalContextLimit 0 on the session-start entry only (#938)', async () => {
      await injectHooks('/test/codex-hooks.json', 'codex');

      const result = mockFiles['/test/codex-hooks.json'] as { hooks: Record<string, Array<{ hooks: Array<{ additionalContextLimit?: number }> }>> };
      expect(result.hooks.SessionStart[0].hooks[0].additionalContextLimit).toBe(0);
      expect(result.hooks.Stop[0].hooks[0]).not.toHaveProperty('additionalContextLimit');
    });

    it('Codex format: explicitly runs every built-in Windows command through cmd.exe (#1578)', async () => {
      await injectHooks('/test/codex-hooks.json', 'codex');

      const result = mockFiles['/test/codex-hooks.json'] as { hooks: Record<string, Array<{ hooks: Array<{ command: string; commandWindows?: string }> }>> };
      // `command` keeps the POSIX fail-open form on every platform (#1074).
      // commandWindows may be interpreted by an explicitly configured
      // PowerShell shell, so it invokes cmd.exe itself rather than leaving
      // cmd's `&` separator for the outer shell to parse.
      expect(result.hooks.SessionStart[0].hooks[0].command).toBe('bash -lc "teamai hook-dispatch session-start --tool codex 2>/dev/null" || true');
      expect(result.hooks.SessionStart[0].hooks[0].commandWindows).toBe('cmd.exe /d /s /c "teamai hook-dispatch session-start --tool codex 2>nul & exit /b 0"');
      expect(result.hooks.PostToolUse[0].hooks[0].commandWindows).toBe('cmd.exe /d /s /c "teamai hook-dispatch post-tool-use --tool codex 2>nul & exit /b 0"');
      for (const hook of Object.values(result.hooks).flat().flatMap((group) => group.hooks)) {
        expect(hook.commandWindows).toMatch(/^cmd\.exe \/d \/s \/c ".+ 2>nul & exit \/b 0"$/);
        expect(hook.commandWindows).not.toContain('$null');
        expect(hook.commandWindows).not.toContain(';');
      }
    });

    it('Claude uses PascalCase event names', async () => {
      await injectHooks('/test/settings.json', 'claude');
      const result = mockFiles['/test/settings.json'] as { hooks: Record<string, unknown[]> };
      for (const event of Object.keys(result.hooks)) {
        expect(event[0]).toBe(event[0].toUpperCase());
      }
    });

    it('Cursor uses camelCase event names', async () => {
      await injectHooks('/test/hooks.json', 'cursor');
      const result = mockFiles['/test/hooks.json'] as { hooks: Record<string, unknown[]> };
      for (const event of Object.keys(result.hooks)) {
        expect(event[0]).toBe(event[0].toLowerCase());
      }
    });
  });

  describe('inject — idempotency', () => {
    it('double inject does not duplicate hooks', async () => {
      await injectHooks('/test/settings.json', 'claude');
      await injectHooks('/test/settings.json', 'claude');

      const result = mockFiles['/test/settings.json'] as { hooks: Record<string, unknown[]> };
      expect(result.hooks['SessionStart']).toHaveLength(1);
      expect(result.hooks['Stop']).toHaveLength(1);
      expect(result.hooks['PostToolUse']).toHaveLength(1);
      expect(result.hooks['UserPromptSubmit']).toHaveLength(1);
    });

    it('double inject for Cursor does not duplicate hooks', async () => {
      await injectHooks('/test/hooks.json', 'cursor');
      await injectHooks('/test/hooks.json', 'cursor');

      const result = mockFiles['/test/hooks.json'] as { hooks: Record<string, unknown[]> };
      expect(result.hooks['sessionStart']).toHaveLength(1);
      expect(result.hooks['stop']).toHaveLength(1);
      expect(result.hooks['postToolUse']).toHaveLength(1);
      expect(result.hooks['beforeSubmitPrompt']).toHaveLength(1);
    });

    it('updates command when content changes (Claude)', async () => {
      // Simulate legacy hook that will be cleaned up and replaced with dispatch
      mockFiles['/test/settings.json'] = {
        hooks: {
          SessionStart: [
            {
              matcher: '*',
              hooks: [{ type: 'command', command: 'bash -lc "teamai pull --silent" 2>/dev/null || true' }],
              description: '[teamai] Auto-pull team resources on session start',
            },
          ],
        },
      };

      await injectHooks('/test/settings.json', 'claude');

      const result = mockFiles['/test/settings.json'] as { hooks: Record<string, unknown[]> };
      const sessionStart = result.hooks.SessionStart as Array<{ hooks: Array<{ command: string }> }>;
      // Legacy format cleaned up, replaced with hook-dispatch
      expect(sessionStart[0].hooks[0].command).toContain('hook-dispatch');
    });

    it('updates command when content changes (Cursor)', async () => {
      // Simulate legacy hook
      mockFiles['/test/hooks.json'] = {
        version: 1,
        hooks: {
          sessionStart: [
            { command: 'bash -lc "teamai pull --silent" 2>/dev/null || true', timeout: 30 },
          ],
        },
      };

      await injectHooks('/test/hooks.json', 'cursor');

      const result = mockFiles['/test/hooks.json'] as { hooks: Record<string, Array<{ command: string }>> };
      // Legacy format cleaned up, replaced with hook-dispatch
      expect(result.hooks.sessionStart[0].command).toContain('hook-dispatch');
    });
  });

  describe('inject — preserves non-teamai hooks', () => {
    // A member's own hook keeps every field, `"async": true` included, which teamai also writes on its own entries.
    it.each([
      { tool: 'claude', event: 'SessionStart', userHook: { matcher: '*', hooks: [{ type: 'command', command: 'echo "my custom hook"' }], description: 'My custom hook' } },
      { tool: 'claude', event: 'PostToolUse', userHook: { matcher: '*', hooks: [{ type: 'command', command: 'echo "my custom hook"', async: true }], description: 'My custom hook' } },
      { tool: 'codex', event: 'PostToolUse', userHook: { hooks: [{ type: 'command', command: 'echo "my custom hook"', async: true }] } },
    ])('$tool format: preserves a user $event hook', async ({ tool, event, userHook }) => {
      mockFiles['/test/settings.json'] = {
        hooks: { [event]: [userHook] },
        language: 'en',
      };

      await injectHooks('/test/settings.json', tool);

      const result = mockFiles['/test/settings.json'] as {
        hooks: Record<string, unknown[]>;
        language: string;
      };
      // User hook + 1 dispatch entry
      expect(result.hooks[event]).toHaveLength(2);
      expect(result.hooks[event][0]).toEqual(userHook);
      expect(result.language).toBe('en');
    });

    it('Cursor format: preserves user hooks', async () => {
      const userHook = { command: 'echo "my custom hook"', timeout: 5 };
      mockFiles['/test/hooks.json'] = {
        version: 1,
        hooks: { sessionStart: [userHook] },
      };

      await injectHooks('/test/hooks.json', 'cursor');

      const result = mockFiles['/test/hooks.json'] as { hooks: Record<string, unknown[]> };
      // User hook + 1 dispatch entry
      expect(result.hooks.sessionStart).toHaveLength(2);
      expect(result.hooks.sessionStart[0]).toEqual(userHook);
    });
  });

  describe('remove', () => {
    it('Claude format: removes all teamai hooks, preserves others', async () => {
      await injectHooks('/test/settings.json', 'claude');

      const userHook = {
        matcher: '*',
        hooks: [{ type: 'command', command: 'echo "keep me"' }],
        description: 'User hook',
      };
      const result = mockFiles['/test/settings.json'] as { hooks: Record<string, unknown[]> };
      result.hooks.SessionStart.push(userHook);
      mockFiles['/test/settings.json'] = result;

      await removeHooks('/test/settings.json', 'claude');

      const after = mockFiles['/test/settings.json'] as { hooks: Record<string, unknown[]> };
      expect(after.hooks.SessionStart).toHaveLength(1);
      expect(after.hooks.SessionStart[0]).toEqual(userHook);
      expect(after.hooks.Stop).toHaveLength(0);
      expect(after.hooks.PostToolUse).toHaveLength(0);
      expect(after.hooks.UserPromptSubmit).toHaveLength(0);
    });

    it('Cursor format: removes all teamai hooks, preserves others', async () => {
      await injectHooks('/test/hooks.json', 'cursor');

      const userHook = { command: 'echo "keep me"', timeout: 5 };
      const result = mockFiles['/test/hooks.json'] as { hooks: Record<string, unknown[]> };
      result.hooks.sessionStart.push(userHook);
      mockFiles['/test/hooks.json'] = result;

      await removeHooks('/test/hooks.json', 'cursor');

      const after = mockFiles['/test/hooks.json'] as { hooks: Record<string, unknown[]> };
      expect(after.hooks.sessionStart).toHaveLength(1);
      expect(after.hooks.sessionStart[0]).toEqual(userHook);
      expect(after.hooks.stop).toHaveLength(0);
      expect(after.hooks.postToolUse).toHaveLength(0);
      expect(after.hooks.beforeSubmitPrompt).toHaveLength(0);
    });
  });

  describe('inject — stale event key cleanup', () => {
    it('Cursor inject removes stale teamai event keys (e.g. userPromptSubmit)', async () => {
      mockFiles['/test/hooks.json'] = {
        version: 1,
        hooks: {
          userPromptSubmit: [
            { command: 'bash -lc "teamai track-slash --stdin --tool cursor 2>/dev/null" || true', timeout: 10 },
            { command: 'bash -lc "teamai dashboard-report --stdin --tool cursor 2>/dev/null" || true', timeout: 10 },
          ],
        },
      };

      await injectHooks('/test/hooks.json', 'cursor');

      const result = mockFiles['/test/hooks.json'] as { hooks: Record<string, unknown[]> };
      expect(result.hooks['userPromptSubmit']).toBeUndefined();
      // New merged format: single dispatch entry
      expect(result.hooks['beforeSubmitPrompt']).toHaveLength(1);
    });

    it('Cursor inject preserves user hooks in stale event keys', async () => {
      mockFiles['/test/hooks.json'] = {
        version: 1,
        hooks: {
          userPromptSubmit: [
            { command: 'bash -lc "teamai track-slash --stdin --tool cursor 2>/dev/null" || true', timeout: 10 },
            { command: 'echo "user custom hook"', timeout: 5 },
          ],
        },
      };

      await injectHooks('/test/hooks.json', 'cursor');

      const result = mockFiles['/test/hooks.json'] as { hooks: Record<string, unknown[]> };
      expect(result.hooks['userPromptSubmit']).toHaveLength(1);
      expect((result.hooks['userPromptSubmit'][0] as { command: string }).command).toBe('echo "user custom hook"');
    });
  });

  describe('inject — tool parameterization', () => {
    it('Claude hooks contain --tool parameter matching the tool name', async () => {
      await injectHooks('/test/settings.json', 'claude');
      const result = mockFiles['/test/settings.json'] as { hooks: Record<string, unknown[]> };
      const cmds = extractCommands(result.hooks);
      const toolCmds = cmds.filter((c) => c.includes('--tool'));
      expect(toolCmds.length).toBeGreaterThan(0);
      for (const cmd of toolCmds) {
        expect(cmd).toContain('--tool claude');
      }
    });

    it('Cursor hooks contain --tool cursor', async () => {
      await injectHooks('/test/hooks.json', 'cursor');
      const result = mockFiles['/test/hooks.json'] as { hooks: Record<string, unknown[]> };
      const cmds = extractCommands(result.hooks);
      const toolCmds = cmds.filter((c) => c.includes('--tool'));
      expect(toolCmds.length).toBeGreaterThan(0);
      for (const cmd of toolCmds) {
        expect(cmd).toContain('--tool cursor');
      }
    });

    it('codebuddy hooks contain --tool codebuddy', async () => {
      await injectHooks('/test/settings.json', 'codebuddy');
      const result = mockFiles['/test/settings.json'] as { hooks: Record<string, unknown[]> };
      const cmds = extractCommands(result.hooks);
      const toolCmds = cmds.filter((c) => c.includes('--tool'));
      for (const cmd of toolCmds) {
        expect(cmd).toContain('--tool codebuddy');
      }
    });

    it('codex hooks contain --tool codex', async () => {
      await injectHooks('/test/hooks.json', 'codex');
      const result = mockFiles['/test/hooks.json'] as { hooks: Record<string, unknown[]> };
      const cmds = extractCommands(result.hooks);
      const toolCmds = cmds.filter((c) => c.includes('--tool'));
      expect(toolCmds.length).toBeGreaterThan(0);
      for (const cmd of toolCmds) {
        expect(cmd).toContain('--tool codex');
      }
    });
  });

  describe('injectHooksToAllTools', () => {
    it('injects into all configured settings paths including Codex hooks.json', async () => {
      const originalHome = process.env.HOME;
      process.env.HOME = '/test-home';

      try {
        await injectHooksToAllTools({
          claude: { settings: '.claude/settings.json' },
          codex: { settings: '.codex/hooks.json' },
          cursor: { settings: '.cursor/hooks.json' },
        });

        expect(mockFiles[path.join('/test-home', '.claude/settings.json')]).toBeDefined();
        expect(mockFiles[path.join('/test-home', '.codex/hooks.json')]).toBeDefined();
        expect(mockFiles[path.join('/test-home', '.cursor/hooks.json')]).toBeDefined();
        expect(Object.keys(mockFiles)).toHaveLength(3);
      } finally {
        process.env.HOME = originalHome;
      }
    });

    it('writes no settings hooks for a tool that reads none, whatever toolPaths names', async () => {
      const originalHome = process.env.HOME;
      process.env.HOME = '/test-home';

      try {
        await injectHooksToAllTools({ trae: { settings: '.trae/settings.json' } });
        await reconcileHooksToAllTools({ trae: { settings: '.trae/settings.json' } }, '/test-home', [], '/test-home/.teamai/managed-hooks.json', {});

        expect(Object.keys(mockFiles)).toEqual([]);

        // Removal still clears what an earlier release wrote there.
        await injectHooks(path.join('/test-home', '.trae/settings.json'), 'claude');
        await reconcileHooksToAllTools({ trae: { settings: '.trae/settings.json' } }, '/test-home', [], '/test-home/.teamai/managed-hooks.json', { removeAll: true });

        expect(JSON.stringify(mockFiles[path.join('/test-home', '.trae/settings.json')])).not.toContain('teamai hook-dispatch');
      } finally {
        process.env.HOME = originalHome;
      }
    });

    it('skips tools whose root directory does not exist', async () => {
      const originalHome = process.env.HOME;
      process.env.HOME = '/test-home';

      const { pathExists: mockedPathExists } = await import('../utils/fs.js');
      (mockedPathExists as ReturnType<typeof vi.fn>).mockImplementation(async (p: string) => {
        return (p as string).includes('.claude');
      });

      try {
        await injectHooksToAllTools({
          claude: { settings: '.claude/settings.json' },
          tclaude: { settings: '.tclaude/settings.json' },
        });

        expect(mockFiles[path.join('/test-home', '.claude/settings.json')]).toBeDefined();
        expect(mockFiles[path.join('/test-home', '.tclaude/settings.json')]).toBeUndefined();
      } finally {
        (mockedPathExists as ReturnType<typeof vi.fn>).mockImplementation(async () => true);
        process.env.HOME = originalHome;
      }
    });

    it('filterAgents limits injection to specified tools only', async () => {
      const originalHome = process.env.HOME;
      process.env.HOME = '/test-home';

      try {
        await injectHooksToAllTools(
          {
            claude: { settings: '.claude/settings.json' },
            codebuddy: { settings: '.codebuddy/settings.json' },
            workbuddy: { settings: '.workbuddy/settings.json' },
          },
          undefined,
          ['codebuddy'],
        );

        expect(mockFiles[path.join('/test-home', '.claude/settings.json')]).toBeUndefined();
        expect(mockFiles[path.join('/test-home', '.codebuddy/settings.json')]).toBeDefined();
        expect(mockFiles[path.join('/test-home', '.workbuddy/settings.json')]).toBeUndefined();
      } finally {
        process.env.HOME = originalHome;
      }
    });

    it('filterAgents allows multiple agents (additive init runs)', async () => {
      const originalHome = process.env.HOME;
      process.env.HOME = '/test-home';

      try {
        await injectHooksToAllTools(
          {
            claude: { settings: '.claude/settings.json' },
            codebuddy: { settings: '.codebuddy/settings.json' },
            workbuddy: { settings: '.workbuddy/settings.json' },
          },
          undefined,
          ['codebuddy', 'workbuddy'],
        );

        expect(mockFiles[path.join('/test-home', '.claude/settings.json')]).toBeUndefined();
        expect(mockFiles[path.join('/test-home', '.codebuddy/settings.json')]).toBeDefined();
        expect(mockFiles[path.join('/test-home', '.workbuddy/settings.json')]).toBeDefined();
      } finally {
        process.env.HOME = originalHome;
      }
    });

    it('undefined filterAgents injects into all tools (backward compat)', async () => {
      const originalHome = process.env.HOME;
      process.env.HOME = '/test-home';

      try {
        await injectHooksToAllTools(
          {
            claude: { settings: '.claude/settings.json' },
            codebuddy: { settings: '.codebuddy/settings.json' },
          },
          undefined,
          undefined,
        );

        expect(mockFiles[path.join('/test-home', '.claude/settings.json')]).toBeDefined();
        expect(mockFiles[path.join('/test-home', '.codebuddy/settings.json')]).toBeDefined();
      } finally {
        process.env.HOME = originalHome;
      }
    });
  });

  describe('format alignment', () => {
    it('Claude and Cursor inject the same set of teamai subcommands (except Claude-only hooks)', async () => {
      await injectHooks('/test/claude.json', 'claude');
      await injectHooks('/test/cursor.json', 'cursor');

      const claudeResult = mockFiles['/test/claude.json'] as { hooks: Record<string, unknown[]> };
      const cursorResult = mockFiles['/test/cursor.json'] as { hooks: Record<string, unknown[]> };

      const claudeSubcmds = extractTeamaiSubcommands(claudeResult.hooks);
      const cursorSubcmds = extractTeamaiSubcommands(cursorResult.hooks);

      // Both Claude and Cursor should have the same subcommands
      expect(claudeSubcmds).toEqual([...TEAMAI_HOOK_SUBCOMMANDS].sort());
      // Cursor should also have all subcommands (contribute-check moved to Stop, supported by both)
      expect(cursorSubcmds).toEqual([...TEAMAI_HOOK_SUBCOMMANDS].sort());
    });

    it('Claude built-in events map to Cursor camelCase events, while PreToolUse is reserved for the team bridge', async () => {
      await injectHooks('/test/claude.json', 'claude');
      await injectHooks('/test/cursor.json', 'cursor');

      const claudeResult = mockFiles['/test/claude.json'] as { hooks: Record<string, unknown[]> };
      const cursorResult = mockFiles['/test/cursor.json'] as { hooks: Record<string, unknown[]> };

      // Cursor gets no SubagentStop: its subagents run in sessions no hook links to the parent (#884).
      const claudeEvents = Object.keys(claudeResult.hooks).filter((e) => e !== 'SubagentStop').sort();
      const cursorEvents = Object.keys(cursorResult.hooks).sort();
      expect(cursorEvents).not.toContain('subagentStop');
      expect(cursorEvents).not.toContain('preToolUse');

      expect(claudeEvents).toHaveLength(cursorEvents.length);

      for (const claudeEvent of claudeEvents) {
        const expectedCursorEvent = CLAUDE_TO_CURSOR_EVENTS[claudeEvent];
        expect(expectedCursorEvent).toBeDefined();
        expect(cursorEvents).toContain(expectedCursorEvent);
      }
    });

    it('Claude and Cursor built-ins have the same number of hooks per shared event', async () => {
      await injectHooks('/test/claude.json', 'claude');
      await injectHooks('/test/cursor.json', 'cursor');

      const claudeResult = mockFiles['/test/claude.json'] as { hooks: Record<string, unknown[]> };
      const cursorResult = mockFiles['/test/cursor.json'] as { hooks: Record<string, unknown[]> };

      for (const [claudeEvent, cursorEvent] of Object.entries(CLAUDE_TO_CURSOR_EVENTS)) {
        if (!claudeResult.hooks[claudeEvent]) continue;
        // Cursor has same hooks per event as Claude (contribute-check now in Stop for both)
        expect(cursorResult.hooks[cursorEvent].length).toEqual(
          claudeResult.hooks[claudeEvent].length
        );
      }
    });

    it('PostToolUse/postToolUse carry no matcher-scoped dispatch hook in either format: the wildcard pass tracks skill use (#1221) and gives the TodoWrite hint (#1788)', async () => {
      await injectHooks('/test/claude.json', 'claude');
      await injectHooks('/test/cursor.json', 'cursor');

      const claudeResult = mockFiles['/test/claude.json'] as { hooks: Record<string, Array<{ matcher: string }>> };
      const cursorResult = mockFiles['/test/cursor.json'] as { hooks: Record<string, Array<{ matcher?: string; command: string }>> };

      expect(claudeResult.hooks.PostToolUse.map((h) => h.matcher)).toEqual(['*']);
      expect(cursorResult.hooks.postToolUse.some((h) => h.matcher !== undefined || h.command.includes('--matcher'))).toBe(false);
    });

    it('Cursor hooks have timeout values', async () => {
      await injectHooks('/test/hooks.json', 'cursor');
      const result = mockFiles['/test/hooks.json'] as { hooks: Record<string, Array<{ timeout?: number }>> };
      for (const entries of Object.values(result.hooks)) {
        for (const entry of entries) {
          expect(entry.timeout).toBeGreaterThan(0);
        }
      }
    });

    it('WorkBuddy hooks have timeout values (claude-format inner entry)', async () => {
      await injectHooks('/test/settings.json', 'workbuddy');
      const result = mockFiles['/test/settings.json'] as {
        hooks: Record<string, Array<{ hooks: Array<{ timeout?: number }> }>>;
      };
      for (const entries of Object.values(result.hooks)) {
        for (const entry of entries) {
          expect(entry.hooks[0].timeout).toBeGreaterThan(0);
        }
      }
    });

    it('Claude hooks carry no timeout (byte-compat baseline preserved)', async () => {
      await injectHooks('/test/settings.json', 'claude');
      const result = mockFiles['/test/settings.json'] as {
        hooks: Record<string, Array<{ hooks: Array<{ timeout?: number }> }>>;
      };
      for (const entries of Object.values(result.hooks)) {
        for (const entry of entries) {
          expect(entry.hooks[0].timeout).toBeUndefined();
        }
      }
    });

    it('Claude hooks have [teamai] description prefix', async () => {
      await injectHooks('/test/settings.json', 'claude');
      const result = mockFiles['/test/settings.json'] as { hooks: Record<string, Array<{ description?: string }>> };
      for (const entries of Object.values(result.hooks)) {
        for (const entry of entries) {
          expect(entry.description).toMatch(/^\[teamai\]/);
        }
      }
    });

    it('no hardcoded tool names in commands — commands are parameterized', async () => {
      await injectHooks('/test/a.json', 'tool-alpha');
      await injectHooks('/test/b.json', 'tool-beta');

      const resultA = mockFiles['/test/a.json'] as { hooks: Record<string, unknown[]> };
      const resultB = mockFiles['/test/b.json'] as { hooks: Record<string, unknown[]> };

      const cmdsA = extractCommands(resultA.hooks).filter((c) => c.includes('--tool'));
      const cmdsB = extractCommands(resultB.hooks).filter((c) => c.includes('--tool'));

      for (const cmd of cmdsA) {
        expect(cmd).toContain('--tool tool-alpha');
        expect(cmd).not.toContain('--tool tool-beta');
      }
      for (const cmd of cmdsB) {
        expect(cmd).toContain('--tool tool-beta');
        expect(cmd).not.toContain('--tool tool-alpha');
      }
    });
  });

  describe('TEAMAI_HOOK_SUBCOMMANDS export', () => {
    it('contains hook-dispatch as the unified subcommand', () => {
      expect(TEAMAI_HOOK_SUBCOMMANDS).toContain('hook-dispatch');
      expect(TEAMAI_HOOK_SUBCOMMANDS).toHaveLength(1);
    });

    it('TEAMAI_LEGACY_HOOK_SUBCOMMANDS contains all old subcommands for cleanup', () => {
      expect(TEAMAI_LEGACY_HOOK_SUBCOMMANDS).toContain('pull');
      expect(TEAMAI_LEGACY_HOOK_SUBCOMMANDS).toContain('update');
      expect(TEAMAI_LEGACY_HOOK_SUBCOMMANDS).toContain('track');
      expect(TEAMAI_LEGACY_HOOK_SUBCOMMANDS).toContain('track-slash');
      expect(TEAMAI_LEGACY_HOOK_SUBCOMMANDS).toContain('dashboard-report');
      expect(TEAMAI_LEGACY_HOOK_SUBCOMMANDS).toContain('contribute-check');
      expect(TEAMAI_LEGACY_HOOK_SUBCOMMANDS).toContain('auto-recall');
    });
  });

  describe('agent hooks (issue #238)', () => {
    it('isAgentHookSupportedTool: a Claude or Codex settings file, or an adapter teamai\'s bridge runs hooks for; not Cursor, Copilot, ZCode, dsh or a tool with no hook channel', () => {
      for (const t of ['claude', 'codex', 'workbuddy', 'codebuddy', 'codex-internal', 'muse', 'openclaw', 'qclaw', 'easyclaw', 'autoclaw', 'hermes', 'opencode', 'pi', 'omp', 'kiro', 'my-tool']) {
        expect(isAgentHookSupportedTool(t), t).toBe(true);
      }
      for (const t of ['cursor', 'copilot', 'zcode', 'dsh', 'trae']) {
        expect(isAgentHookSupportedTool(t), t).toBe(false);
      }
    });

    it('isAgentHookEvent: only the 5 whitelisted events', () => {
      for (const e of ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'Stop']) {
        expect(isAgentHookEvent(e)).toBe(true);
      }
      for (const e of ['Notification', 'PreCompact', 'foo', 'sessionStart']) {
        expect(isAgentHookEvent(e)).toBe(false);
      }
    });

    it('applyAgentHook (claude): writes a slug-tagged entry with timeout', async () => {
      await applyAgentHook('/t/settings.json', 'claude', {
        slug: 's1', event: 'SessionStart', command: 'echo hi', timeout: 10,
      }, { kind: 'disabled' });
      const s = mockFiles['/t/settings.json'] as any;
      const e = s.hooks.SessionStart.find((x: any) => x.description === agentHookDescription('s1'));
      expect(e).toBeDefined();
      expect(e.matcher).toBe('*');
      expect(e.hooks[0].command).toBe('echo hi');
      expect(e.hooks[0].timeout).toBe(10);
    });

    it('applyAgentHook (claude): re-install same slug replaces, no duplicate', async () => {
      await applyAgentHook('/t/s.json', 'claude', { slug: 's2', event: 'Stop', command: 'echo a' }, { kind: 'disabled' });
      await applyAgentHook('/t/s.json', 'claude', { slug: 's2', event: 'Stop', command: 'echo b' }, { kind: 'disabled' });
      const s = mockFiles['/t/s.json'] as any;
      const mine = s.hooks.Stop.filter((x: any) => x.description === agentHookDescription('s2'));
      expect(mine).toHaveLength(1);
      expect(mine[0].hooks[0].command).toBe('echo b');
    });

    it('applyAgentHook preserves a user hook in the same event', async () => {
      mockFiles['/t/s.json'] = {
        hooks: { SessionStart: [{ matcher: '*', hooks: [{ type: 'command', command: 'user-cmd' }] }] },
      };
      await applyAgentHook('/t/s.json', 'claude', { slug: 's3', event: 'SessionStart', command: 'echo hi' }, { kind: 'disabled' });
      const s = mockFiles['/t/s.json'] as any;
      expect(s.hooks.SessionStart.some((x: any) => x.hooks[0].command === 'user-cmd')).toBe(true);
      expect(s.hooks.SessionStart.some((x: any) => x.description === agentHookDescription('s3'))).toBe(true);
    });

    it('applyAgentHook (codex): writes entry without description, matched by command', async () => {
      await applyAgentHook('/t/codex.json', 'codex', { slug: 's4', event: 'PreToolUse', command: 'echo cx' }, { kind: 'disabled' });
      const s = mockFiles['/t/codex.json'] as any;
      const e = s.hooks.PreToolUse.find((x: any) => x.hooks[0].command === 'echo cx');
      expect(e).toBeDefined();
      expect(e.description).toBeUndefined();
      expect(e.hooks[0].statusMessage).toBe('s4');
    });

    it('removeAgentHook (claude): removes by slug, drops empty event key', async () => {
      await applyAgentHook('/t/s.json', 'claude', { slug: 's5', event: 'SessionStart', command: 'echo hi' }, { kind: 'disabled' });
      await removeAgentHook('/t/s.json', 'claude', { slug: 's5' }, { kind: 'disabled' });
      const s = mockFiles['/t/s.json'] as any;
      expect(s.hooks.SessionStart).toBeUndefined();
    });

    it('removeAgentHook (codex): removes by command', async () => {
      await applyAgentHook('/t/codex.json', 'codex', { slug: 's6', event: 'Stop', command: 'echo cx6' }, { kind: 'disabled' });
      await removeAgentHook('/t/codex.json', 'codex', { slug: 's6', command: 'echo cx6' }, { kind: 'disabled' });
      const s = mockFiles['/t/codex.json'] as any;
      expect(s.hooks.Stop).toBeUndefined();
    });

    it('normal reconcile leaves an agent hook untouched; removeAll sweeps it', async () => {
      // Seed a claude settings file with a built-in inject + an agent hook.
      await injectHooks('/t/rec.json', 'claude');
      await applyAgentHook('/t/rec.json', 'claude', { slug: 's7', event: 'SessionStart', command: 'echo hi' }, { kind: 'disabled' });
      const marker = agentHookDescription('s7');
      const has = () => {
        const s = mockFiles['/t/rec.json'] as any;
        return Object.values(s.hooks).some((arr: any) => arr.some((e: any) => e.description === marker));
      };
      expect(has()).toBe(true);

      // Normal reconcile (no manifest, removeAll=false) must NOT delete the agent hook.
      await reconcileHooks('/t/rec.json', 'claude', []);
      expect(has()).toBe(true);

      // Teardown removeAll must sweep it.
      await reconcileHooks('/t/rec.json', 'claude', [], { removeAll: true });
      expect(has()).toBe(false);
    });
  });

  describe('getHookStatus', () => {
    it('reports installed for current Claude hooks', async () => {
      await injectHooks('/test/settings.json', 'claude');

      await expect(getHookStatus('/test/settings.json', { tool: 'claude', from: 'version' })).resolves.toBe('installed');
    });

    it('reports installed for current Cursor hooks', async () => {
      await injectHooks('/test/hooks.json', 'cursor');

      await expect(getHookStatus('/test/hooks.json', { tool: 'cursor', from: 'version' })).resolves.toBe('installed');
    });

    it('reports missing when settings exist without teamai hooks', async () => {
      mockFiles['/test/settings.json'] = { hooks: {} };

      await expect(getHookStatus('/test/settings.json', { tool: 'claude', from: 'version' })).resolves.toBe('missing');
    });
  });

  describe('edge cases', () => {
    it('handles settings.json with non-hooks fields', async () => {
      mockFiles['/test/settings.json'] = {
        language: '中文',
        model: 'GLM5',
        skipDangerousModePermissionPrompt: true,
      };

      await injectHooks('/test/settings.json', 'claude');

      const result = mockFiles['/test/settings.json'] as Record<string, unknown>;
      expect(result.language).toBe('中文');
      expect(result.model).toBe('GLM5');
      expect(result.hooks).toBeDefined();
    });

    it('second inject leaves settings JSON semantically equivalent (idempotent)', async () => {
      await injectHooks('/test/settings.json', 'claude');
      const afterFirst = JSON.stringify(mockFiles['/test/settings.json']);

      await injectHooks('/test/settings.json', 'claude');
      const afterSecond = JSON.stringify(mockFiles['/test/settings.json']);

      expect(afterSecond).toBe(afterFirst);
    });
  });
});

describe('hooks — a member hook that only mentions a teamai command (#2444)', () => {
  const guard = 'f="$HOME/guard.py"; [ -f "$f" ] || { echo "guard missing: $f. Run teamai pull in your own terminal." >&2; exit 2; }; python3 "$f" || exit 2';

  beforeEach(() => {
    mockFiles = {};
    vi.clearAllMocks();
  });

  it.each(['claude', 'codex'])('%s: inject and remove leave it in place', async (tool) => {
    const entry = { matcher: 'Bash', hooks: [{ type: 'command', command: guard }] };
    mockFiles['/test/settings.json'] = { hooks: { PreToolUse: [entry] } };

    await injectHooks('/test/settings.json', tool);
    const commands = () => extractCommands((mockFiles['/test/settings.json'] as { hooks: Record<string, unknown[]> }).hooks);
    expect(commands()).toContain(guard);

    await removeHooks('/test/settings.json', tool);
    expect(commands()).toEqual([guard]);
  });

  it.each(['claude', 'codex'])('%s: a longer subcommand token is not a teamai invocation', async (tool) => {
    const longer = 'teamai pull-preview';
    const entry = (command: string) => ({ matcher: '*', hooks: [{ type: 'command', command }] });
    mockFiles['/test/settings.json'] = { hooks: { SessionStart: [entry(longer), entry('teamai pull --silent')] } };
    const commands = () => extractCommands((mockFiles['/test/settings.json'] as { hooks: Record<string, unknown[]> }).hooks);

    await injectHooks('/test/settings.json', tool);
    expect(commands()).toContain(longer);
    expect(commands()).not.toContain('teamai pull --silent');

    await removeHooks('/test/settings.json', tool);
    expect(commands()).toEqual([longer]);
  });
});
