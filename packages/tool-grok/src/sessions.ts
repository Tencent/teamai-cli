import type { AgentAdapter } from '@teamai/tool-core/sessions/base';
import type { SessionPlatformDefinition } from '@teamai/tool-core/sessions/platform';
import { facts } from './facts.js';
import { GrokAdapter } from './session-adapter.js';

const platformFacts = facts.platforms.grok;

/** Grok's session platform. The adapter reads `sessions/` and never writes it. */
export const platforms = {
  grok: {
    ...platformFacts,
    adapter: (storeDir): AgentAdapter => new GrokAdapter(storeDir),
  },
} as const satisfies Record<string, SessionPlatformDefinition>;
