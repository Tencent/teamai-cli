import { expect } from 'vitest';

import { ruleHarness } from '../test/harness.ts';

const rule = ruleHarness('teamai/windows-hide', { filename: 'src/run.ts' });

for (const name of ['spawn', 'spawnSync', 'execFile', 'execFileSync', 'fork']) {
  rule.valid(`${name} accepts options with arguments`, `
import { ${name} as launch } from 'node:child_process';
launch('command', ['arg'], { windowsHide: true });
`);
  rule.invalid(`${name} requires options with arguments`, `
import { ${name} as launch } from 'node:child_process';
launch('command', ['arg'], {});
`);
  rule.valid(`${name} accepts options without arguments`, `
import { ${name} } from 'node:child_process';
${name}('command', { windowsHide: true });
`);
  rule.invalid(`${name} requires options without arguments`, `
import { ${name} } from 'node:child_process';
${name}('command', {});
`);
  rule.invalid(`${name} ignores windowsHide in an argument array`, `
import { ${name} } from 'node:child_process';
${name}('command', [{ windowsHide: true }]);
`);
}

for (const name of ['exec', 'execSync']) {
  rule.valid(`${name} reads the second argument only`, `
import { ${name} } from 'node:child_process';
${name}('command', { windowsHide: true });
`);
  rule.invalid(`${name} rejects windowsHide in a later argument`, `
import { ${name} } from 'node:child_process';
${name}('command', {}, { windowsHide: true });
`);
}

rule.valid('accepts callback forms with and without an argument array', `
import { exec, execFile } from 'node:child_process';
exec('command', { windowsHide: true }, () => {});
execFile('command', { windowsHide: true }, () => {});
execFile('command', [], { windowsHide: true }, () => {});
`);

rule.invalid('ignores windowsHide after the callback', `
import { execFile } from 'node:child_process';
execFile('command', [], () => {}, { windowsHide: true });
`);

rule.valid('does not confuse shadowed imports or unrelated namespaces with child_process', `
import { spawn } from 'node:child_process';
import * as cp from 'node:child_process';
spawn('command', { windowsHide: true });
function run(spawn, cp) { spawn('command'); cp.exec('command'); }
const unrelated = { execSync() {} };
unrelated.execSync('command');
`);

rule.valid('does not confuse shadowed require and promisify with Node loaders', `
import { execFile } from 'node:child_process';
function fake(require, promisify) {
  const cp = require('child_process');
  cp.spawn('command');
  const run = promisify(execFile);
  run('command');
}
`);

for (const binding of [
  `import cp from 'node:child_process'; const launch = cp['spawn'];`,
  `import * as cp from 'child_process'; const { spawn: launch } = cp;`,
  `const { spawn: launch } = require('node:child_process');`,
  `const cp = require('child_process'); const launch = cp.spawn;`,
  `const cp = await import('child_process'); const { spawn: launch } = cp;`,
  `import { createRequire as create } from 'node:module'; const load = create(import.meta.url); const { spawn: launch } = load('child_process');`,
  `import { execFile } from 'node:child_process'; import { promisify as wrap } from 'node:util'; const launch = wrap(execFile);`,
  `import * as cp from 'node:child_process'; import util from 'util'; const launch = util.promisify(cp.execFile);`,
]) {
  rule.valid(`resolves a safe scoped binding: ${binding}`, `${binding}\nlaunch('command', [], { windowsHide: true });`);
  rule.invalid(`resolves an unsafe scoped binding: ${binding}`, `${binding}\nlaunch('command', []);`);
}

rule.valid('permits an explicit final property after unknown overrides', `
import { spawn } from 'node:child_process';
spawn('command', [], { windowsHide: false, ...options, [key]: false, windowsHide: true });
`);

rule.invalid('rejects an unknown computed key after windowsHide', `
import { spawn } from 'node:child_process';
spawn('command', [], { windowsHide: true, [key]: false });
`);

rule.invalid('checks production package source', `
import { spawn } from 'node:child_process';
spawn('command');
`, undefined, { filename: 'packages/shared/src/run.ts' });

rule.valid('does not check package tests', `
import { spawn } from 'node:child_process';
spawn('command');
`, { filename: 'packages/shared/src/run.test.ts' });

rule.valid('does not check test support', `
import { spawn } from 'node:child_process';
spawn('command');
`, { filename: 'packages/runtime-sandbox/src/testing/run.ts' });

rule.valid('allows a named import call that hides its window', `
import { spawn } from 'node:child_process';
spawn('git', ['status'], { cwd: '.', windowsHide: true });
`);

rule.invalid('rejects a named import call without windowsHide', `
import { spawnSync } from 'node:child_process';
spawnSync('git', ['status'], { encoding: 'utf8' });
`, (output) => {
  expect(output).toContain('windowsHide: true');
});

rule.invalid('rejects a call with no options at all', `
import { execFileSync } from 'child_process';
execFileSync('where', ['git']);
`);

rule.invalid('rejects windowsHide: false', `
import { exec } from 'node:child_process';
exec('ls', { windowsHide: false });
`);

rule.valid('allows options built elsewhere when the call site writes windowsHide', `
import { execSync } from 'node:child_process';
const options = { encoding: 'utf8' as const };
execSync('ls', { ...options, windowsHide: true });
`);

rule.invalid('rejects windowsHide: true that a later spread, property or computed key may override', `
import { execSync } from 'node:child_process';
const options = { windowsHide: false };
execSync('ls', { windowsHide: true, ...options });
execSync('ls', { windowsHide: true, windowsHide: false });
execSync('ls', { windowsHide: true, ['windowsHide']: false });
const key = 'detached';
execSync('ls', { [key]: true });
`, (output) => {
  expect(output).toContain('4 errors');
});

rule.invalid('rejects options passed as a variable, even one that may set windowsHide', `
import { execSync } from 'node:child_process';
const options = { encoding: 'utf8' as const, windowsHide: true };
execSync('ls', options);
`);

rule.valid('allows the callback form with windowsHide before the callback', `
import { execFile } from 'node:child_process';
execFile('taskkill', ['/pid', '1'], { windowsHide: true }, () => {});
`);

rule.invalid('rejects the callback form without options', `
import { execFile } from 'node:child_process';
execFile('taskkill', ['/pid', '1'], () => {});
`);

rule.valid('allows a namespace import call that hides its window', `
import * as cp from 'node:child_process';
cp.fork('worker.js', [], { windowsHide: true });
`);

rule.invalid('rejects a namespace import call without windowsHide', `
import cp from 'node:child_process';
cp.spawn('git', []);
`);

rule.valid('allows a dynamic import that hides its window', `
export async function run() {
  const { spawn } = await import('node:child_process');
  spawn('git', [], { windowsHide: true });
}
`);

rule.invalid('rejects a dynamic import without windowsHide', `
export async function run() {
  const { spawn: launch } = await import('node:child_process');
  launch('git', []);
}
`);

rule.invalid('rejects a require without windowsHide', `
const childProcess = require('child_process');
childProcess.execSync('ls');
`);

rule.valid('allows a promisified launcher that hides its window', `
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
const execFileAsync = promisify(execFile);
await execFileAsync('git', ['status'], { windowsHide: true });
await promisify(execFile)('git', ['status'], { windowsHide: true });
`);

rule.invalid('rejects a promisified launcher without windowsHide, bound or inline', `
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
await run('git', ['status']);
await promisify(execFile)('git', ['status'], { cwd: '.' });
const run = promisify(execFile);
`, (output) => {
  expect(output).toContain('2 errors');
});

rule.valid('ignores functions of the same name from other modules and type-only imports', `
import type { SpawnOptions } from 'node:child_process';
import { spawn } from './my-spawn.js';
const options: SpawnOptions = {};
spawn('git', options);
`);

rule.valid('does not check test files', `
import { spawnSync } from 'node:child_process';
spawnSync('git', ['status']);
`, { filename: 'src/__tests__/run.test.ts' });

rule.valid('does not check scripts outside src/', `
import { spawnSync } from 'node:child_process';
spawnSync('git', ['status']);
`, { filename: 'scripts/check.ts' });
