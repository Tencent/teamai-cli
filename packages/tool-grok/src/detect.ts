import type { VersionDetector } from '@teamai/tool-core/detect';

/** How teamai reads the version of grok. `grok --version` prints `grok 1.0.77`. */
export const detect = {
  grok: { probe: ['grok', '--version'], read: (raw) => raw.match(/\d+\.\d+\.\d+/)?.[0] ?? '' },
} as const satisfies Record<string, VersionDetector>;
