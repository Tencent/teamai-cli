import { describe, expect, it } from 'vitest';
import { ADAPTER_REGISTRY } from '../session-flow/adapters/index.js';
import { SESSION_PLATFORM_FACTS, resumeCommand, sessionPlatformFacts } from '../session-flow/adapters/platform-facts.js';
import { AgentSession, noAdapter } from '../session-flow/agent-session.js';
import { TOOLS } from '../tools.js';
import { sessionPlatformsOf } from '../tool-registry.js';
import { fidelityFromSession } from '../session-flow/migrate.js';
import type { Session } from '@teamai/tool-core/sessions/ir';

describe('session platform facts (#1140)', () => {
  it('every registered adapter supplies the facts used by its readers and copies', () => {
    expect(Object.keys(SESSION_PLATFORM_FACTS).sort()).toEqual(Object.keys(ADAPTER_REGISTRY).sort());
    for (const [platform, facts] of Object.entries(SESSION_PLATFORM_FACTS)) {
      expect(AgentSession.platformForTool(AgentSession.toolForPlatform(platform))).toBe(platform);
      expect(AgentSession.platformForTool(platform)).toBe(platform);
      const readOnly = 'readOnly' in facts && facts.readOnly;
      expect(Boolean(noAdapter(platform, 'write', 'win32'))).toBe(facts.sqliteRegistrationOnWindows || readOnly);
      // A platform TeamAI only reads is refused as a target on every OS, and still read.
      expect(Boolean(noAdapter(platform, 'write', 'darwin'))).toBe(readOnly);
      expect(noAdapter(platform, 'read', 'darwin')).toBeUndefined();
    }
    expect(AgentSession.platformForTool('unsupported')).toBeUndefined();
  });

  it('credits each platform to the one tool whose sessions list it', () => {
    const owners = new Map<string, string[]>();
    for (const tool of Object.keys(TOOLS)) {
      for (const platform of sessionPlatformsOf(tool)) owners.set(platform, [...owners.get(platform) ?? [], tool]);
    }
    expect([...owners].filter(([, tools]) => tools.length > 1)).toEqual([]);
    for (const [platform, [tool]] of owners) expect(AgentSession.toolForPlatform(platform)).toBe(tool);
    expect(AgentSession.toolForPlatform('claude-code')).toBe('claude');
    expect(AgentSession.platformForTool('claude')).toBe('claude-code');
  });

  it('keeps a tool only on the platforms no tool lists: the CodeBuddy IDE', () => {
    const listed = new Set<string>(Object.keys(TOOLS).flatMap((tool) => sessionPlatformsOf(tool)));
    const unlisted = Object.entries(SESSION_PLATFORM_FACTS).filter(([platform]) => !listed.has(platform));
    expect(unlisted.map(([platform, facts]) => [platform, 'tool' in facts ? facts.tool : undefined])).toEqual([['codebuddy-ide', 'codebuddy-ide']]);
    for (const [platform, facts] of Object.entries(SESSION_PLATFORM_FACTS)) {
      if (listed.has(platform)) expect('tool' in facts).toBe(false);
    }
    expect(AgentSession.toolForPlatform('codebuddy-ide')).toBe('codebuddy-ide');
  });

  it('keeps a store in the home of the tool that lists its platform', () => {
    for (const [platform, { store }] of Object.entries(SESSION_PLATFORM_FACTS)) {
      if (store.in === 'tool-home') expect(sessionPlatformsOf(store.home).some((listed) => listed === platform)).toBe(true);
    }
  });

  it('reads no session platform for a tool whose sessions are none or unknown', () => {
    for (const tool of ['kiro', 'openclaw']) expect(AgentSession.platformForTool(tool)).toBeUndefined();
    expect(AgentSession.platformForTool('copilot')).toBe('copilot');
    expect(AgentSession.platformForTool('muse')).toBe('muse');
    expect(AgentSession.platformForTool('pi')).toBe('pi');
    expect(AgentSession.platformForTool('omp')).toBe('omp');
    expect(AgentSession.platformForTool('qoder')).toBe('qoder');
    expect(AgentSession.platformForTool('qoder-cn')).toBe('qoder-cn');
  });

  it('prints the resume command each CLI accepts', () => {
    expect(resumeCommand('claude-code', 'id1')).toBe('claude --resume id1');
    expect(resumeCommand('codex', 'id1')).toBe('codex resume id1');
    expect(resumeCommand('opencode', 'ses_1')).toBe('opencode --session ses_1');
    expect(resumeCommand('codebuddy', 'id1')).toBe('codebuddy --resume id1');
    expect(resumeCommand('qoder', 'id1')).toBe('qodercli --resume id1');
    expect(resumeCommand('qoder-cn', 'id1')).toBe('qoderclicn --resume id1');
    expect(resumeCommand('joycode', 'id1')).toBe('joycode --resume id1');
    expect(resumeCommand('cursor', 'id1')).toBe('cursor-agent --resume id1');
    expect(resumeCommand('zcode', 'id1')).toBe('zcode --resume sess_id1');
  });

  it('rejects inherited object keys as platform names', () => {
    expect(sessionPlatformFacts('claude-code')).toBe(SESSION_PLATFORM_FACTS['claude-code']);
    for (const platform of ['constructor', 'toString', '__proto__']) {
      expect(sessionPlatformFacts(platform)).toBeUndefined();
    }
  });

  it('counts a failed result as degraded when only its text can carry the failure', () => {
    const session: Session = { sessionId: 'results', title: 'Check', platform: 'claude-code', cwd: '/test',
      createdAt: '2026-10-23', updatedAt: '2026-10-23', messages: [
        { role: 'user', content: [
          { type: 'tool_result', callId: 'ok', content: 'build', isError: false },
          { type: 'tool_result', callId: 'fail', content: 'deploy', isError: true },
        ] },
      ] };

    for (const platform of ['codex', 'codex-internal', 'tcodex']) {
      expect(fidelityFromSession(session, platform)).toMatchObject({ preservedBlocks: 1, degradedBlocks: 1 });
    }

    expect(fidelityFromSession(session, 'claude-code').preservedBlocks).toBe(2);
  });

  it('Cursor still degrades thinking and images while Claude preserves them', () => {
    const session: Session = { sessionId: 'facts', title: 'Facts', platform: 'claude-code', cwd: '/test',
      createdAt: '2026-10-23', updatedAt: '2026-10-23', metadata: {}, messages: [
        { role: 'user', content: [{ type: 'image', data: 'aGVsbG8=', mimeType: 'image/png' }] },
        { role: 'assistant', content: [{ type: 'thinking', text: 'Reasoning' }] },
      ] };
    expect(fidelityFromSession(session, 'claude-code').degradedBlocks).toBe(0);
    expect(fidelityFromSession(session, 'cursor').degradedBlocks).toBe(2);
  });
});
