import { expect } from 'vitest';
import { ruleHarness } from '../test/harness.ts';
const rule = ruleHarness('teamai/launch-env', { filename: 'src/workflow/engine.ts' });
rule.invalid('rejects duplicated launch variable spellings', `const name = 'TEAMAI_MODE';`);
rule.invalid('rejects the launcher variable', `const name = "TEAMAI_LAUNCHED_BY";`);
rule.invalid('rejects an attempt variable template', 'const name = `TEAMAI_WORKFLOW_ATTEMPT`;');
rule.invalid('rejects direct process.env property access', 'const mode = process.env.TEAMAI_MODE;');
rule.invalid('rejects direct launcher property access', 'const launcher = process.env.TEAMAI_LAUNCHED_BY;');
rule.invalid('rejects direct attempt property access', 'const attempt = process.env.TEAMAI_WORKFLOW_ATTEMPT;');
rule.valid('allows the canonical owner', `const name = 'TEAMAI_MODE';`, { filename: 'src/launch-context.ts' });
rule.valid('allows tests and unrelated variables', `const name = 'TEAMAI_MODE';`, { filename: 'src/__tests__/launch-context.test.ts' });
rule.valid('allows an imported spelling', `const env = { [RUN_MODE_ENV]: 'attended' };`);
rule.valid('scopes to src/ of the checkout, not of a parent directory', `const name = 'TEAMAI_MODE';`, { filename: 'src/teamai-cli/oxlint-plugin-teamai/rules/launch-env.js', files: { 'src/teamai-cli/package.json': '{}' } });
rule.invalid('rejects the run directory variable, which the runtime protocol owns', `const name = 'TEAMAI_RUN_DIR';`, (output) => expect(output).toContain('Import RUN_DIR_ENV from @teamai/runtime-protocol'));
rule.invalid('rejects the run directory variable in launch-context, which no longer owns it', `const name = 'TEAMAI_RUN_DIR';`, undefined, { filename: 'src/launch-context.ts' });
rule.valid('allows the run directory variable in the runtime protocol', `export const RUN_DIR_ENV = 'TEAMAI_RUN_DIR';`, { filename: 'packages/runtime-protocol/src/protocol.ts' });
rule.invalid('rejects the workflow folder variable outside the runtime protocol', `const name = 'TEAMAI_WORKFLOW_DIR';`, (output) => expect(output).toContain('Import WORKFLOW_DIR_ENV from @teamai/runtime-protocol'), { filename: 'src/launch-context.ts' });
const unlisted = { filename: 'packages/runtime-unlisted/src/runtime.ts' };
rule.invalid('rejects any teamai variable a runtime package spells, listed or not', `const name = 'TEAMAI_WORKFLOW_RESULT';`, (output) => expect(output).toContain('A runtime package spells no TEAMAI_ variable'), unlisted);
rule.invalid('rejects reading any teamai variable in a runtime package', 'const kept = process.env.TEAMAI_NEXT_THING;', undefined, unlisted);
rule.valid('allows a runtime package to import what the protocol names', `import { RUN_DIR_ENV } from '@teamai/runtime-protocol';\nconst dir = process.env[RUN_DIR_ENV];`, unlisted);
rule.valid('allows a runtime package\'s tests to spell a teamai variable', `const name = 'TEAMAI_WORKFLOW_RESULT';`, { filename: 'packages/runtime-unlisted/src/runtime.test.ts' });
rule.invalid('rejects a launch variable read from an env other than process.env', 'const mode = request.env.TEAMAI_MODE;');
rule.invalid('rejects a launch variable read from a plain env object', 'const attempt = env.TEAMAI_WORKFLOW_ATTEMPT;');
rule.invalid('rejects a launch variable as an object key', 'const env = { TEAMAI_MODE: mode };');
rule.invalid('rejects destructuring a launch variable', 'const { TEAMAI_LAUNCHED_BY: launcher } = env;');
rule.invalid('rejects any teamai variable a runtime package reads from its request', 'const kept = request.env.TEAMAI_NEXT_THING;', undefined, unlisted);
rule.valid('allows an unrelated property of an env object', 'const home = request.env.HOME;');
rule.valid('allows a runtime package\'s test support under src/testing/ to spell a teamai variable', `const name = 'TEAMAI_WORKFLOW_RESULT';`, { filename: 'packages/runtime-unlisted/src/testing/harness.ts' });
rule.valid('allows test support under src/testing/ to spell a launch variable', `const env = { TEAMAI_MODE: 'attended' };`, { filename: 'packages/tool-claude/src/testing/index.ts' });
rule.valid('ignores a runtime-package ancestor of the workspace', `const kept = process.env.TEAMAI_NEXT_THING;`, {
  filename: 'packages/runtime-sandbox/src/checkout/src/environment.ts',
  files: { 'packages/runtime-sandbox/src/checkout/package.json': '{}' },
});
