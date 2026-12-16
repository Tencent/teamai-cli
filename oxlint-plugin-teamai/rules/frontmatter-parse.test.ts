import { expect } from 'vitest';

import { ruleHarness } from '../test/harness.ts';

const rule = ruleHarness('teamai/frontmatter-parse', { filename: 'src/pull.ts' });

rule.valid('allows the owner module to import gray-matter', `
import matter from 'gray-matter';
export const parse = (text: string) => matter(text, {});
`, { filename: 'src/utils/frontmatter.ts' });

rule.valid('allows tests to import gray-matter', `
import matter from 'gray-matter';
export const parsed = matter('---\\ntitle: hi\\n---\\n');
`, { filename: 'src/__tests__/pull.test.ts' });

rule.valid('allows using helpers from src/utils/frontmatter.ts', `
import { parseMatter, stringifyFrontmatter } from './utils/frontmatter.js';
export const parsed = parseMatter('---\\ntitle: hi\\n---\\n');
export const rendered = stringifyFrontmatter({ title: 'hi' }, 'body');
`);

rule.valid('allows a declaration-level type import from gray-matter', `
import type { GrayMatterOption } from 'gray-matter';
export type Options = GrayMatterOption;
`);

rule.valid('allows a type-only specifier in a named import', `
import { type GrayMatterOption } from 'gray-matter';
export type Options = GrayMatterOption;
`);

rule.valid('allows type-only re-exports from gray-matter', `
export type { GrayMatterOption } from 'gray-matter';
`);

rule.invalid('rejects importing gray-matter in production source', `
import matter from 'gray-matter';
export const parsed = matter('---\\ntitle: hi\\n---\\n');
`, (output) => {
  expect(output).toContain('frontmatter.ts');
});

rule.invalid('rejects importing gray-matter in a workspace package', `
import matter from 'gray-matter';
export const parsed = matter('---\\ntitle: hi\\n---\\n');
`, undefined, { filename: 'packages/tool-core/src/frontmatter.ts', files: { 'packages/tool-core/package.json': '{}' } });

rule.invalid('rejects dynamic import of gray-matter', `
export const load = () => import('gray-matter');
`);

rule.invalid('rejects require of gray-matter', `
export const gm = require('gray-matter');
`);

rule.invalid('rejects re-exporting gray-matter', `
export { default as matter } from 'gray-matter';
`);

rule.invalid('rejects re-exporting all of gray-matter', `
export * from 'gray-matter';
`);

rule.invalid('rejects loading gray-matter through createRequire', `
import { createRequire } from 'node:module';
export const gm = createRequire(import.meta.url)('gray-matter');
`);
