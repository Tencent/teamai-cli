import type { ToolFamily } from '@teamai/tool-core/family';
import { tools } from './definitions.js';

/** Xiaomi MiMo (MiMoCode). */
export const family = { tools, launch: {}, platforms: {}, tokens: {}, detect: {} } as const satisfies ToolFamily;
