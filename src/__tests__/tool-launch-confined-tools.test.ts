import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { parse as parseToml } from 'smol-toml';
import { installedConfinedTools, runConfined, type ConfinedInput } from '../workflow/confined-launch.js';
import { signalPid, stopRecordedGroup } from '@teamai/shared/process-group';

let root = '';
afterEach(async () => { vi.unstubAllEnvs(); if (root) await fs.rm(root, { recursive: true, force: true }); });

/** Runs `tool` confined to `evidence` on the prompt.md there, as a judge step's lease runs it, at best-effort unless `level` asks for more. */
async function judge({ evidence, level = 'best-effort', timeoutMs = 10 * 60_000, ...input }: Omit<ConfinedInput, 'dir' | 'prompt' | 'level' | 'timeoutMs' | 'attempt'> & { evidence: string; level?: ConfinedInput['level']; timeoutMs?: number }, lookup: Parameters<typeof runConfined>[1]): ReturnType<typeof runConfined> {
  return runConfined({ ...input, dir: evidence, prompt: await fs.readFile(path.join(evidence, 'prompt.md'), 'utf8'), level, timeoutMs, attempt: { run: 'r0123456789abcdef', attempt: 'a01234567' } }, lookup);
}

it.each(['2.1.308 (Claude Code)', '', '9.9.9 (Claude Code)'])('confines Claude %s, preserves switch settings, and sends the prompt through stdin and a file', async (version) => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'teamai-judge-'));
  const evidence = path.join(root, 'evidence');
  await fs.mkdir(evidence);
  await fs.writeFile(path.join(evidence, 'prompt.md'), 'UNTRUSTED-PROMPT-SECRET');
  const config = path.join(root, 'claude');
  await fs.mkdir(config);
  await fs.writeFile(path.join(config, 'settings.json'), JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'https://gateway.test', ANTHROPIC_DEFAULT_SONNET_MODEL: 'gateway-sonnet', GH_TOKEN: 'not-forwarded' }, hooks: { SessionStart: [] } }));
  vi.stubEnv('CLAUDE_CONFIG_DIR', config);
  vi.stubEnv('BASH_ENV', '/must-not-run');
  vi.stubEnv('GH_TOKEN', 'must-not-leak');
  vi.stubEnv('TEAMAI_LAUNCHED_TOOL', 'claude');
  vi.stubEnv('TEAMAI_LAUNCHED_CHECKOUT', '/must-not-capture');
  vi.stubEnv('CANARY_TOKEN', 'must-not-leak');
  vi.stubEnv('__TEAMAI_ENV_KEYS', 'ANTHROPIC_API_KEY');
  vi.stubEnv('ANTHROPIC_API_KEY', 'loaded-project-secret');
  const executable = path.join(root, 'claude-fake');
  const record = path.join(evidence, 'invocation.json');
  await fs.writeFile(executable, `#!${process.execPath}
const fs = require('fs');
if (process.argv.includes('--version')) { console.log(${JSON.stringify(version)}); process.exit(); }
let stdin=''; process.stdin.on('data', d => stdin += d); process.stdin.on('end', () => {
const args=process.argv.slice(2); const settings=JSON.parse(fs.readFileSync(args[args.indexOf('--settings')+1],'utf8'));
fs.writeFileSync('invocation.json', JSON.stringify({args,env:process.env,stdin,settings}));
console.log(JSON.stringify({type:'system',subtype:'init',model:'reported-model'}));
console.log(JSON.stringify({type:'result',structured_output:{label:'good',reasoning:'done'},usage:{input_tokens:3,output_tokens:2},total_cost_usd:0.01}));
});\n`, { mode: 0o755 });
  const result = await judge({ tool: 'claude', evidence, schema: { type: 'object' } }, { resolveTool: () => executable });
  expect(result).toMatchObject({ ok: true, reply: { label: 'good' }, run: { tool: 'claude', model: { reported: 'reported-model' }, access: 'read', isolation: version === '2.1.308 (Claude Code)' ? 'verified' : 'best-effort', usage: { inputTokens: 3, outputTokens: 2, cost: { amount: 0.01, unit: 'USD' } } } });
  const invocation = z.object({ args: z.array(z.string()), env: z.record(z.string(), z.string()), stdin: z.string(), settings: z.object({ env: z.record(z.string(), z.string()) }) }).parse(JSON.parse(await fs.readFile(record, 'utf8')));
  expect(invocation.args).toEqual(expect.arrayContaining(['--restricted', '--tools=Read,Grep,Glob', '--strict-mcp-config', '--no-session-persistence', '--permission-prompts', 'none', '--append-system-prompt-file']));
  expect(invocation.args.join(' ')).not.toContain('UNTRUSTED-PROMPT-SECRET');
  expect(invocation.stdin).toContain('Return only the requested JSON answer.');
  expect(invocation.env.TEAMAI_LAUNCHED_BY).toBe('confined');
  for (const key of ['GH_TOKEN', 'BASH_ENV', 'CANARY_TOKEN', '__TEAMAI_ENV_KEYS', 'TEAMAI_LAUNCHED_TOOL', 'TEAMAI_LAUNCHED_CHECKOUT', 'ANTHROPIC_API_KEY']) expect(invocation.env).not.toHaveProperty(key);
  expect(invocation.settings.env).toEqual({ ANTHROPIC_BASE_URL: 'https://gateway.test', ANTHROPIC_DEFAULT_SONNET_MODEL: 'gateway-sonnet' });
});

it.each(['codex-cli 0.163.0', '', 'codex-cli 9.9.9'])('confines Codex %s to the evidence through a permission profile in a temporary home, and reads only the final answer file', async (version) => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'teamai-judge-'));
  const evidence = path.join(root, 'evidence');
  const home = path.join(root, 'codex');
  await fs.mkdir(evidence); await fs.mkdir(home);
  await fs.writeFile(path.join(home, 'auth.json'), '{"login":"fixture"}');
  await fs.writeFile(path.join(home, 'config.toml'), '\uFEFFmodel="gateway-model"\nmodel_provider="teamai"\n[model_providers.teamai]\nname="Gateway"\nbase_url="https://gateway.test"\nwire_api="responses"\nenv_key="JUDGE_GATEWAY_TOKEN"\n');
  vi.stubEnv('JUDGE_GATEWAY_TOKEN', 'gateway-credential');
  await fs.writeFile(path.join(home, 'AGENTS.md'), 'MUST NOT LOAD');
  await fs.writeFile(path.join(evidence, 'prompt.md'), 'CODEX-INLINE-PROMPT');
  vi.stubEnv('CODEX_HOME', home);
  vi.stubEnv('CODEX_API_KEY', 'codex-key');
  vi.stubEnv('BASH_ENV', '/must-not-run');
  const record = path.join(root, 'invocation.json');
  const executable = path.join(root, 'codex-fake');
  await fs.writeFile(executable, `#!${process.execPath}
const fs=require('fs'),path=require('path');
if(process.argv.includes('--version')) { console.log(${JSON.stringify(version)}); process.exit(); }
let stdin=''; process.stdin.on('data', d=>stdin+=d); process.stdin.on('end',()=>{
const args=process.argv.slice(2); const home=process.env.CODEX_HOME;
fs.writeFileSync(${JSON.stringify(record)},JSON.stringify({args,env:process.env,stdin,cwd:process.cwd(),homeFiles:fs.readdirSync(home).sort(),config:fs.readFileSync(path.join(home,'config.toml'),'utf8')}));
fs.writeFileSync(args[args.indexOf('-o')+1], JSON.stringify({label:'good',reasoning:'final answer'}));
console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'commentary is not the answer'}}));
console.log(JSON.stringify({type:'turn.completed',usage:{input_tokens:7,output_tokens:4}}));
});\n`, { mode: 0o755 });
  const result = await judge({ tool: 'codex', evidence, schema: { type: 'object' } }, { resolveTool: () => executable });
  expect(result).toMatchObject({ ok: true, reply: { label: 'good', reasoning: 'final answer' }, run: { tool: 'codex', model: { requested: 'gateway-model' }, access: 'read', isolation: version === 'codex-cli 0.163.0' ? 'verified' : 'best-effort', usage: { inputTokens: 7, outputTokens: 4 } } });
  const invocation = z.object({ args: z.array(z.string()), env: z.record(z.string(), z.string()), stdin: z.string(), cwd: z.string(), homeFiles: z.array(z.string()), config: z.string() }).parse(JSON.parse(await fs.readFile(record, 'utf8')));
  const real = await fs.realpath(evidence);
  expect(invocation.cwd).toBe(real);
  expect(invocation.args.slice(0, 3)).toEqual(['-a', 'never', 'exec']);
  expect(invocation.args.at(-1)).toBe('-');
  expect(invocation.args).toEqual(expect.arrayContaining(['--json', '--ephemeral', '--skip-git-repo-check', '--ignore-rules', '--output-schema']));
  expect(invocation.args).not.toContain('--ignore-user-config');
  for (const feature of ['hooks', 'plugins', 'apps', 'browser_use', 'computer_use', 'multi_agent', 'multi_agent_v2']) expect(invocation.args.some((arg, i) => arg === '--disable' && invocation.args[i + 1] === feature)).toBe(true);
  expect(invocation.homeFiles).toEqual(['auth.json', 'config.toml']);
  expect(parseToml(invocation.config)).toEqual({
    default_permissions: 'judge',
    web_search: 'disabled',
    agents: { enabled: false },
    shell_environment_policy: { inherit: 'core' },
    permissions: { judge: { filesystem: { ':minimal': 'read', ':tmpdir': 'none', ':slash_tmp': 'none', [real]: 'read' }, network: { enabled: false } } },
  });
  expect(invocation.stdin).toContain('CODEX-INLINE-PROMPT');
  expect(invocation.args.join(' ')).not.toContain('CODEX-INLINE-PROMPT');
  expect(invocation.args).toContain('model_provider="teamai"');
  expect(invocation.env.TEAMAI_JUDGE_API_KEY).toBe('gateway-credential');
  // A fresh Codex home signs in with CODEX_API_KEY, so the judge passes it on.
  expect(invocation.env.CODEX_API_KEY).toBe('codex-key');
  expect(invocation.env).not.toHaveProperty('JUDGE_GATEWAY_TOKEN');
  expect(invocation.env).not.toHaveProperty('BASH_ENV');
  expect(invocation.env.TEAMAI_LAUNCHED_BY).toBe('confined');
  expect(await fs.access(invocation.env.CODEX_HOME ?? '').then(() => true, () => false)).toBe(false);
});

it.each([
  ['no scorer model', undefined, ['-c', 'model="member-chosen"'], 'member-chosen'],
  ['a scorer model', { name: 'gpt-6-mini' }, ['--model', 'gpt-6-mini'], 'gpt-6-mini'],
])('keeps the Codex model the member configured without a custom provider, unless the scorer names one: %s', async (_, model, expected, requested) => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'teamai-judge-'));
  const evidence = path.join(root, 'evidence');
  const home = path.join(root, 'codex');
  await fs.mkdir(evidence); await fs.mkdir(home);
  await fs.writeFile(path.join(home, 'config.toml'), 'model = "member-chosen"\n');
  await fs.writeFile(path.join(evidence, 'prompt.md'), 'Judge.');
  vi.stubEnv('CODEX_HOME', home);
  const record = path.join(root, 'args.json');
  const executable = path.join(root, 'codex-fake');
  await fs.writeFile(executable, `#!${process.execPath}
const fs=require('fs');
if(process.argv.includes('--version')) { console.log('codex-cli 0.163.0'); process.exit(); }
process.stdin.resume(); process.stdin.on('end',()=>{
const args=process.argv.slice(2); fs.writeFileSync(${JSON.stringify(record)},JSON.stringify(args));
fs.writeFileSync(args[args.indexOf('-o')+1], JSON.stringify({label:'good',reasoning:'r'}));
});\n`, { mode: 0o755 });

  const result = await judge({ tool: 'codex', ...(model ? { model } : {}), evidence, schema: {} }, { resolveTool: () => executable });

  expect(result).toMatchObject({ ok: true, run: { model: { requested } } });
  const args = z.array(z.string()).parse(JSON.parse(await fs.readFile(record, 'utf8')));
  expect(args.join(' ')).toContain(expected.join(' '));
  expect(args.lastIndexOf('--model')).toBe(model ? args.length - 3 : -1);
});

it.each([
  ['opencode v2.1.2', ['--model', 'anthropic/claude-haiku-4-5#low']],
  ['opencode v1.4.0', ['--model', 'anthropic/claude-haiku-4-5', '--variant', 'low']],
])('passes an alias effort to %s the way a workflow step does', async (version, expected) => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'teamai-judge-'));
  const evidence = path.join(root, 'evidence');
  await fs.mkdir(evidence);
  await fs.writeFile(path.join(evidence, 'prompt.md'), 'Judge.');
  const settings = path.join(root, 'user-opencode.json');
  await fs.writeFile(settings, '{}');
  vi.stubEnv('OPENCODE_CONFIG', settings);
  const record = path.join(root, 'args.json');
  const executable = path.join(root, `opencode-${version.replace(/\W/g, '')}`);
  await fs.writeFile(executable, `#!${process.execPath}
const fs=require('fs'); const args=process.argv.slice(2);
if(args.includes('--version')) { console.log(${JSON.stringify(version)}); process.exit(); }
if(args[0]==='session') process.exit();
fs.writeFileSync(${JSON.stringify(record)},JSON.stringify(args));
process.stdin.resume(); process.stdin.on('end',()=>console.log(JSON.stringify({type:'text',sessionID:'ses_judge',part:{text:JSON.stringify({label:'good',reasoning:'r'})}})));
\n`, { mode: 0o755 });

  const result = await judge({ tool: 'opencode', model: { name: 'anthropic/claude-haiku-4-5', effort: 'low' }, evidence, schema: {} }, { resolveTool: () => executable });

  expect(result).toMatchObject({ ok: true, run: { model: { requested: 'anthropic/claude-haiku-4-5' }, effort: { requested: 'low' } } });
  expect(z.array(z.string()).parse(JSON.parse(await fs.readFile(record, 'utf8')))).toEqual(['run', '--standalone', '--format', 'json', ...expected]);
});

it('runs OpenCode standalone with denied tools, an instruction-free parent chain, and deletes the judge session', async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'teamai-judge-'));
  const evidence = path.join(root, 'evidence');
  await fs.mkdir(evidence);
  await fs.writeFile(path.join(root, 'AGENTS.md'), 'MUST NOT LOAD');
  await fs.writeFile(path.join(evidence, 'prompt.md'), 'OPENCODE-INLINE-PROMPT');
  const settings = path.join(root, 'user-opencode.json');
  await fs.writeFile(settings, '{}');
  vi.stubEnv('OPENCODE_CONFIG', settings);
  const record = path.join(root, 'invocation.json');
  const deleted = path.join(root, 'deleted.json');
  const executable = path.join(root, 'opencode-fake');
  await fs.writeFile(executable, `#!${process.execPath}
const fs=require('fs'),path=require('path'); const args=process.argv.slice(2);
if(args.includes('--version')) { console.log('opencode v2.1.2'); process.exit(); }
if(args[0]==='session') { fs.writeFileSync(${JSON.stringify(deleted)},JSON.stringify(args)); process.exit(); }
let stdin=''; process.stdin.on('data',d=>stdin+=d); process.stdin.on('end',()=>{
const config=JSON.parse(fs.readFileSync(path.join(process.env.OPENCODE_CONFIG_DIR,'opencode.json'),'utf8'));
fs.writeFileSync(${JSON.stringify(record)}, JSON.stringify({args,env:process.env,stdin,config,cwd:process.cwd()}));
console.log(JSON.stringify({type:'text',sessionID:'ses_judge',part:{text:JSON.stringify({label:'good',reasoning:'done'})}}));
console.log(JSON.stringify({type:'step_finish',part:{modelID:'reported-open-model',tokens:{input:4,output:3}}}));
});\n`, { mode: 0o755 });
  expect(await judge({ tool: 'opencode', evidence, schema: {} }, { resolveTool: () => executable })).toMatchObject({ ok: true, run: { tool: 'opencode', model: { reported: 'reported-open-model' }, access: 'read', isolation: 'verified' } });
  const invocation = z.object({ args: z.array(z.string()), env: z.record(z.string(), z.string()), stdin: z.string(), config: z.object({ permission: z.record(z.string(), z.string()), plugin: z.array(z.unknown()), mcp: z.record(z.string(), z.unknown()) }), cwd: z.string() }).parse(JSON.parse(await fs.readFile(record, 'utf8')));
  expect(invocation.args).toEqual(['run', '--standalone', '--format', 'json']);
  expect(invocation.config).toMatchObject({ permission: { '*': 'deny', external_directory: 'deny', bash: 'deny', edit: 'deny', webfetch: 'deny' }, plugin: [], mcp: {} });
  expect(invocation.stdin).toContain('OPENCODE-INLINE-PROMPT');
  expect(invocation.env).not.toHaveProperty('OPENCODE_CONFIG');
  expect(invocation.env.OPENCODE_DISABLE_PROJECT_CONFIG).toBe('1');
  const judgeHome = path.dirname(invocation.cwd);
  for (const key of ['OPENCODE_DB', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'XDG_STATE_HOME', 'XDG_CONFIG_HOME']) expect(invocation.env[key]?.startsWith(`${judgeHome}${path.sep}`)).toBe(true);
  expect(invocation.cwd.startsWith(root)).toBe(false);
  expect(JSON.parse(await fs.readFile(deleted, 'utf8'))).toEqual(['session', 'delete', 'ses_judge', '--standalone']);
  expect(await fs.access(invocation.env.OPENCODE_CONFIG_DIR ?? '').then(() => true, () => false)).toBe(false);
});

it('reads the member\'s commented opencode.json as OpenCode does, and gives the judge its model', async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'teamai-judge-'));
  const evidence = path.join(root, 'evidence');
  await fs.mkdir(evidence);
  await fs.writeFile(path.join(evidence, 'prompt.md'), 'Judge.');
  const settings = path.join(root, 'user-opencode.json');
  await fs.writeFile(settings, '{\n  // the model the team pays for\n  "model": "anthropic/claude-haiku-4-5",\n}\n');
  vi.stubEnv('OPENCODE_CONFIG', settings);
  const record = path.join(root, 'config.json');
  const executable = path.join(root, 'opencode-fake');
  await fs.writeFile(executable, `#!${process.execPath}
const fs=require('fs'),path=require('path'); const args=process.argv.slice(2);
if(args.includes('--version')) { console.log('opencode v2.1.2'); process.exit(); }
if(args[0]==='session') process.exit();
fs.writeFileSync(${JSON.stringify(record)},fs.readFileSync(path.join(process.env.OPENCODE_CONFIG_DIR,'opencode.json'),'utf8'));
process.stdin.resume(); process.stdin.on('end',()=>console.log(JSON.stringify({type:'text',sessionID:'ses_judge',part:{text:JSON.stringify({label:'good',reasoning:'r'})}})));
\n`, { mode: 0o755 });

  expect(await judge({ tool: 'opencode', evidence, schema: {} }, { resolveTool: () => executable })).toMatchObject({ ok: true });
  expect(z.object({ model: z.string() }).parse(JSON.parse(await fs.readFile(record, 'utf8'))).model).toBe('anthropic/claude-haiku-4-5');
});

async function openCodeFake(dir: string): Promise<string> {
  const executable = path.join(dir, 'opencode-fake');
  await fs.writeFile(executable, `#!${process.execPath}
const args=process.argv.slice(2);
if(args.includes('--version')) { console.log('opencode v2.1.2'); process.exit(); }
if(args[0]==='session') process.exit();
process.stdin.resume(); process.stdin.on('end',()=>console.log(JSON.stringify({type:'text',sessionID:'ses_judge',part:{text:JSON.stringify({label:'good',reasoning:'done'})}})));
\n`, { mode: 0o755 });
  return executable;
}

it('judges with OpenCode only at best-effort when the evidence it reads sits inside a git checkout, and refuses a scorer that asks for verified', async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'teamai-judge-'));
  const evidence = path.join(root, 'evidence');
  await fs.mkdir(evidence);
  await fs.writeFile(path.join(evidence, 'prompt.md'), 'prompt');
  const checkout = path.join(root, 'checkout');
  await fs.mkdir(path.join(checkout, '.git'), { recursive: true });
  const executable = await openCodeFake(root);
  vi.stubEnv('OPENCODE_CONFIG', path.join(root, 'none.json'));
  vi.stubEnv('TMPDIR', checkout);

  expect(await judge({ tool: 'opencode', evidence, schema: {} }, { resolveTool: () => executable })).toMatchObject({ ok: true, run: { isolation: 'best-effort' } });
  expect(await judge({ tool: 'opencode', evidence, schema: {}, level: 'verified' }, { resolveTool: () => executable })).toMatchObject({ ok: false, code: 'confined_tool_unavailable' });
});

async function recordingFake(dir: string, record: string, body: string): Promise<string> {
  const executable = path.join(dir, 'codebuddy-fake');
  await fs.writeFile(executable, `#!${process.execPath}
const fs=require('fs'); const args=process.argv.slice(2);
if(args.includes('--version')) { console.log('2.173.0'); process.exit(); }
let stdin=''; process.stdin.on('data',d=>stdin+=d); process.stdin.on('end',()=>{
fs.writeFileSync(${JSON.stringify(record)}, JSON.stringify({args,env:process.env,stdin,cwd:process.cwd()}));
${body}
});\n`, { mode: 0o755 });
  return executable;
}

it.each([
  ['JSON lines', false, { structured_output: { label: 'good', reasoning: 'done' }, result: '' }],
  ['a JSON array', true, { structured_output: { label: 'good', reasoning: 'done' }, result: '' }],
  ['a JSON array with a prose result', true, { result: 'Here is the score: {"label":"good","reasoning":"done"}' }],
] as const)('reads CodeBuddy output as %s with its confined launch settings', async (_format, array, reply) => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'teamai-judge-'));
  const evidence = path.join(root, 'evidence');
  await fs.mkdir(evidence);
  await fs.writeFile(path.join(evidence, 'prompt.md'), 'CODEBUDDY-INLINE-PROMPT');
  vi.stubEnv('CODEBUDDY_API_KEY', 'buddy-key');
  vi.stubEnv('GH_TOKEN', 'must-not-leak');
  vi.stubEnv('TEAMAI_MODE', 'unattended');
  const record = path.join(root, 'invocation.json');
  const outcome = { type: 'result', subtype: 'success', ...reply, usage: { input_tokens: 5, output_tokens: 2 }, total_cost_usd: 0.02 };
  const stdout = array ? JSON.stringify([{ type: 'message', role: 'user' }, outcome], null, 2) : JSON.stringify(outcome);
  const executable = await recordingFake(root, record, `console.log(${JSON.stringify(stdout)});`);

  const result = await judge({ tool: 'codebuddy', evidence, schema: { type: 'object' } }, { resolveTool: () => executable });

  expect(result).toMatchObject({ ok: true, reply: { label: 'good' }, run: { tool: 'codebuddy', access: 'full', isolation: 'best-effort', usage: { inputTokens: 5, outputTokens: 2, cost: { amount: 0.02, unit: 'USD' } } } });
  const invocation = z.object({ args: z.array(z.string()), env: z.record(z.string(), z.string()), stdin: z.string(), cwd: z.string() }).parse(JSON.parse(await fs.readFile(record, 'utf8')));
  expect(invocation.args.slice(0, 1)).toEqual(['-p']);
  for (const [flag, value] of [['--tools', 'Read,Grep,Glob'], ['--setting-sources', ''], ['--permission-mode', 'dontAsk'], ['--output-format', 'json'], ['--json-schema', '{"type":"object"}']]) {
    expect(invocation.args[invocation.args.indexOf(flag) + 1]).toBe(value);
  }
  expect(invocation.args).toEqual(expect.arrayContaining(['--strict-mcp-config', '--no-session-persistence']));
  expect(invocation.args.join(' ')).not.toContain('CODEBUDDY-INLINE-PROMPT');
  expect(invocation.stdin).toContain('CODEBUDDY-INLINE-PROMPT');
  expect(invocation.cwd).toBe(await fs.realpath(evidence));
  expect(invocation.env.CODEBUDDY_API_KEY).toBe('buddy-key');
  expect(invocation.env.TEAMAI_LAUNCHED_BY).toBe('confined');
  expect(invocation.env.TEAMAI_MODE).toBe('unattended');
  expect(invocation.env).not.toHaveProperty('GH_TOKEN');
});

it('runs pi with only its read tools, no context files, extensions, skills or saved session, at best-effort and with full access', async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'teamai-judge-'));
  const evidence = path.join(root, 'evidence');
  await fs.mkdir(evidence);
  await fs.writeFile(path.join(evidence, 'prompt.md'), 'PI-INLINE-PROMPT');
  vi.stubEnv('OPENAI_API_KEY', 'openai-key');
  vi.stubEnv('GH_TOKEN', 'must-not-leak');
  const record = path.join(root, 'invocation.json');
  const reply = { type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: '{"label":"good","reasoning":"done"}' }], usage: { input: 9, output: 4 }, stopReason: 'stop' } };
  const executable = await recordingFake(root, record, `console.log(${JSON.stringify(JSON.stringify(reply))});`);

  const result = await judge({ tool: 'pi', evidence, schema: { type: 'object' } }, { resolveTool: () => executable });

  expect(result).toMatchObject({ ok: true, reply: { label: 'good' }, run: { tool: 'pi', access: 'full', isolation: 'best-effort', usage: { inputTokens: 9, outputTokens: 4 } } });
  const invocation = z.object({ args: z.array(z.string()), env: z.record(z.string(), z.string()), stdin: z.string(), cwd: z.string() }).parse(JSON.parse(await fs.readFile(record, 'utf8')));
  expect(invocation.args.slice(0, 3)).toEqual(['-p', '--mode', 'json']);
  expect(invocation.args[invocation.args.indexOf('--tools') + 1]).toBe('read,grep,find,ls');
  expect(invocation.args).toEqual(expect.arrayContaining(['--no-context-files', '--no-extensions', '--no-skills', '--no-session']));
  expect(invocation.stdin).toContain('PI-INLINE-PROMPT');
  expect(invocation.cwd).toBe(await fs.realpath(evidence));
  expect(invocation.env.OPENAI_API_KEY).toBe('openai-key');
  expect(invocation.env).not.toHaveProperty('GH_TOKEN');
});

it('fails a pi judge with the error pi reports, though pi exits 0', async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'teamai-judge-'));
  const evidence = path.join(root, 'evidence');
  await fs.mkdir(evidence);
  await fs.writeFile(path.join(evidence, 'prompt.md'), 'Judge it.');
  const reply = { type: 'message_end', message: { role: 'assistant', content: [], stopReason: 'error', errorMessage: 'OpenAI API error (400): model_not_found' } };
  const executable = await recordingFake(root, path.join(root, 'invocation.json'), `console.log(${JSON.stringify(JSON.stringify(reply))});`);

  const result = await judge({ tool: 'pi', evidence, schema: { type: 'object' } }, { resolveTool: () => executable });

  expect(result).toMatchObject({ ok: false, code: 'confined_failed', message: 'pi reported an error: OpenAI API error (400): model_not_found. Fix that, then retry or use another tool or driver.' });
});

it('runs agy in plan mode with its sandbox on, the prompt as a stream-json user event, with read access', async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'teamai-judge-'));
  const evidence = path.join(root, 'evidence');
  await fs.mkdir(evidence);
  await fs.writeFile(path.join(evidence, 'prompt.md'), 'AGY-INLINE-PROMPT');
  vi.stubEnv('GEMINI_API_KEY', 'gemini-key');
  vi.stubEnv('GH_TOKEN', 'must-not-leak');
  const record = path.join(root, 'invocation.json');
  // As agy 1.4.10 ends a stream-json turn: the reply in a fenced block.
  const reply = { event: 'result', result: { conversation_id: '0faf2e61-8d06-4659-8f48-e23eaa234012', status: 'SUCCESS', response: '```json\n{"label":"good","reasoning":"done"}\n```\n', usage: { input_tokens: 30180, output_tokens: 139, cache_read_tokens: 0 } } };
  const executable = await recordingFake(root, record, `console.log(${JSON.stringify(JSON.stringify(reply))});`);

  const result = await judge({ tool: 'agy', evidence, schema: { type: 'object' }, model: { name: 'gemini-3.8-flash-low' } }, { resolveTool: () => executable });

  expect(result).toMatchObject({ ok: true, reply: { label: 'good' }, run: { tool: 'agy', access: 'read', isolation: 'best-effort', usage: { inputTokens: 30180, outputTokens: 139 } } });
  const invocation = z.object({ args: z.array(z.string()), env: z.record(z.string(), z.string()), stdin: z.string(), cwd: z.string() }).parse(JSON.parse(await fs.readFile(record, 'utf8')));
  expect(invocation.args).toEqual(['--input-format=stream-json', '--output-format=stream-json', '--print=', '--mode', 'plan', '--sandbox', '--model', 'gemini-3.8-flash-low']);
  expect(JSON.parse(invocation.stdin)).toMatchObject({ event: 'user', message: { role: 'user', content: expect.stringContaining('AGY-INLINE-PROMPT') } });
  expect(invocation.cwd).toBe(await fs.realpath(evidence));
  expect(invocation.env.GEMINI_API_KEY).toBe('gemini-key');
  expect(invocation.env).not.toHaveProperty('GH_TOKEN');
});

it('reports the error agy gives in its result when it exits non-zero', async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'teamai-judge-'));
  const evidence = path.join(root, 'evidence');
  await fs.mkdir(evidence);
  await fs.writeFile(path.join(evidence, 'prompt.md'), 'AGY-ERROR-PROMPT');
  // As agy 1.4.10 refuses a model id that names another effort than --effort.
  const reply = { event: 'result', result: { conversation_id: '', status: 'ERROR', response: '', error: 'invalid model selection (--model "gemini-3.8-flash-low" --effort "high"): --model gemini-3.8-flash-low conflicts with --effort=high' } };
  const executable = await recordingFake(root, path.join(root, 'invocation.json'), `console.log(${JSON.stringify(JSON.stringify(reply))}); process.exitCode = 1;`);

  expect(await judge({ tool: 'agy', evidence, schema: { type: 'object' } }, { resolveTool: () => executable })).toMatchObject({
    ok: false,
    code: 'confined_failed',
    message: 'agy reported an error: invalid model selection (--model "gemini-3.8-flash-low" --effort "high"): --model gemini-3.8-flash-low conflicts with --effort=high. Fix that, then retry or use another tool or driver.',
  });
});

it('reports the reason agy prints when it refuses to start', async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'teamai-judge-'));
  const evidence = path.join(root, 'evidence');
  await fs.mkdir(evidence);
  await fs.writeFile(path.join(evidence, 'prompt.md'), 'AGY-REFUSAL-PROMPT');
  // As agy 1.4.10 refuses with modelProvider set and GEMINI_API_KEY empty: nothing on stdout, the reason on stderr.
  const refusal = 'modelProvider is set to "gemini" in settings.json, but the GEMINI_API_KEY environment variable is not set. Set GEMINI_API_KEY to your Gemini API key, or remove "modelProvider" from settings.json to use the default backend.';
  const executable = await recordingFake(root, path.join(root, 'invocation.json'), `console.error(${JSON.stringify(refusal)}); process.exitCode = 1;`);

  expect(await judge({ tool: 'agy', evidence, schema: { type: 'object' } }, { resolveTool: () => executable })).toMatchObject({
    ok: false,
    code: 'confined_failed',
    message: `agy reported an error: ${refusal} Fix that, then retry or use another tool or driver.`,
  });
});

it("judges with agy on the gateway a model switch gave it, over the member's own key", async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'teamai-judge-'));
  const evidence = path.join(root, 'evidence');
  await fs.mkdir(evidence);
  await fs.writeFile(path.join(evidence, 'prompt.md'), 'AGY-GATEWAY-PROMPT');
  vi.stubEnv('HOME', root);
  vi.stubEnv('GEMINI_API_KEY', 'member-own-key');
  await fs.mkdir(path.join(root, '.teamai', 'models'), { recursive: true });
  await fs.writeFile(path.join(root, '.teamai', 'models', 'agy-env.sh'), `agy() { GEMINI_API_KEY='gateway-key' GOOGLE_GEMINI_BASE_URL='https://gateway.example.test' command agy "$@"; }\n`);
  const record = path.join(root, 'invocation.json');
  const reply = { event: 'result', result: { conversation_id: '0faf2e61-8d06-4659-8f48-e23eaa234012', status: 'SUCCESS', response: '{"label":"good","reasoning":"done"}' } };
  const executable = await recordingFake(root, record, `console.log(${JSON.stringify(JSON.stringify(reply))});`);

  expect(await judge({ tool: 'agy', evidence, schema: { type: 'object' } }, { resolveTool: () => executable })).toMatchObject({ ok: true });

  const invocation = z.object({ env: z.record(z.string(), z.string()) }).parse(JSON.parse(await fs.readFile(record, 'utf8')));
  expect(invocation.env).toMatchObject({ GEMINI_API_KEY: 'gateway-key', GOOGLE_GEMINI_BASE_URL: 'https://gateway.example.test' });
});

it('reports a gateway key file it cannot read as a failed confined run, not a thrown error', async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'teamai-judge-'));
  const evidence = path.join(root, 'evidence');
  await fs.mkdir(evidence);
  await fs.writeFile(path.join(evidence, 'prompt.md'), 'AGY-KEY-FILE-PROMPT');
  vi.stubEnv('HOME', root);
  await fs.mkdir(path.join(root, '.teamai', 'models', 'agy-env.sh'), { recursive: true });
  const executable = await recordingFake(root, path.join(root, 'invocation.json'), 'process.exitCode = 1;');

  expect(await judge({ tool: 'agy', evidence, schema: { type: 'object' } }, { resolveTool: () => executable })).toMatchObject({
    ok: false,
    code: 'confined_failed',
    message: expect.stringMatching(/^agy could not run confined: .*agy-env\.sh.* Fix that, then retry\.$/),
  });
});

it('runs Cursor in ask mode with its sandbox on, the prompt on stdin, at best-effort and with full access', async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'teamai-judge-'));
  const evidence = path.join(root, 'evidence');
  await fs.mkdir(evidence);
  await fs.writeFile(path.join(evidence, 'prompt.md'), 'CURSOR-INLINE-PROMPT');
  vi.stubEnv('CURSOR_API_KEY', 'cursor-key');
  const record = path.join(root, 'invocation.json');
  const executable = await recordingFake(root, record, "console.log(JSON.stringify({type:'result',subtype:'success',is_error:false,result:'{\"label\":\"good\",\"reasoning\":\"done\"}'}));");
  const resolved: string[] = [];

  const result = await judge({ tool: 'cursor', evidence, schema: {} }, { resolveTool: (command) => { resolved.push(command); return executable; } });

  expect(result).toMatchObject({ ok: true, reply: { label: 'good' }, run: { tool: 'cursor', access: 'full', isolation: 'best-effort' } });
  expect(resolved).toEqual(['cursor-agent']);
  const invocation = z.object({ args: z.array(z.string()), env: z.record(z.string(), z.string()), stdin: z.string() }).parse(JSON.parse(await fs.readFile(record, 'utf8')));
  expect(invocation.args.slice(0, 1)).toEqual(['-p']);
  for (const [flag, value] of [['--output-format', 'json'], ['--mode', 'ask'], ['--sandbox', 'enabled']]) {
    expect(invocation.args[invocation.args.indexOf(flag) + 1]).toBe(value);
  }
  expect(invocation.stdin).toContain('CURSOR-INLINE-PROMPT');
  expect(invocation.env.CURSOR_API_KEY).toBe('cursor-key');
});

it('fails a CodeBuddy judge that is not signed in, though CodeBuddy exits 0', async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'teamai-judge-'));
  const evidence = path.join(root, 'evidence');
  await fs.mkdir(evidence);
  await fs.writeFile(path.join(evidence, 'prompt.md'), 'prompt');
  const executable = await recordingFake(root, path.join(root, 'invocation.json'),
    "process.stderr.write('Authentication required. Please use /login command to sign in to your account\\n');");

  expect(await judge({ tool: 'codebuddy', evidence, schema: {} }, { resolveTool: () => executable })).toMatchObject({ ok: false, code: 'confined_tool_unavailable', message: expect.stringContaining('sign') });
});

it.each([
  ['codex-internal', '.codex-internal', 'auth.json', '{"login":"variant"}'],
  ['claude-internal', '.claude-internal', 'settings.json', '{"env":{"ANTHROPIC_BASE_URL":"https://variant.test"}}'],
] as const)('reads the login of %s from its own tool home', async (tool, dir, file, content) => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'teamai-judge-'));
  const evidence = path.join(root, 'evidence');
  await fs.mkdir(evidence);
  await fs.writeFile(path.join(evidence, 'prompt.md'), 'Judge.');
  await fs.mkdir(path.join(root, dir));
  await fs.writeFile(path.join(root, dir, file), content);
  vi.stubEnv('HOME', root);
  vi.stubEnv('CODEX_HOME', undefined);
  vi.stubEnv('CLAUDE_CONFIG_DIR', undefined);
  const record = path.join(root, 'seen.txt');
  const executable = path.join(root, 'judge-fake');
  await fs.writeFile(executable, `#!${process.execPath}
const fs=require('fs'),path=require('path');
if(process.argv.includes('--version')) process.exit();
process.stdin.resume(); process.stdin.on('end',()=>{
const args=process.argv.slice(2);
if(args.includes('exec')){ fs.writeFileSync(${JSON.stringify(record)}, fs.readFileSync(path.join(process.env.CODEX_HOME,'auth.json'),'utf8')); fs.writeFileSync(args[args.indexOf('-o')+1], JSON.stringify({label:'good',reasoning:'r'})); }
else { fs.writeFileSync(${JSON.stringify(record)}, JSON.stringify(JSON.parse(fs.readFileSync(args[args.indexOf('--settings')+1],'utf8')).env)); console.log(JSON.stringify({type:'result',structured_output:{label:'good',reasoning:'r'}})); }
});\n`, { mode: 0o755 });

  const result = await judge({ tool, evidence, schema: {} }, { resolveTool: () => executable });

  expect(result).toMatchObject({ ok: true, run: { tool } });
  expect(await fs.readFile(record, 'utf8')).toBe(tool === 'codex-internal' ? content : '{"ANTHROPIC_BASE_URL":"https://variant.test"}');
});

// Codex rotates its refresh token on a refresh and refuses the old one after (refresh_token_reused).
it('writes a Codex login the judge refreshed in its own home back to the home it came from, and releases the login', async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'teamai-judge-'));
  const evidence = path.join(root, 'evidence');
  const home = path.join(root, 'codex');
  await fs.mkdir(evidence); await fs.mkdir(home);
  await fs.writeFile(path.join(evidence, 'prompt.md'), 'Judge.');
  const login = (refresh: string): string => JSON.stringify({ auth_mode: 'chatgpt', tokens: { account_id: 'acct-1', access_token: `access-${refresh}`, refresh_token: refresh } });
  await fs.writeFile(path.join(home, 'auth.json'), login('refresh-1'), { mode: 0o600 });
  vi.stubEnv('CODEX_HOME', home);
  const executable = path.join(root, 'codex-fake');
  // Codex 0.167.0 refreshes its login by writing a temporary file beside auth.json and renaming it over.
  await fs.writeFile(executable, `#!${process.execPath}
const fs=require('fs'),path=require('path');
if(process.argv.includes('--version')) { console.log('codex-cli 0.167.0'); process.exit(); }
process.stdin.resume(); process.stdin.on('end',()=>{
const args=process.argv.slice(2); const auth=path.join(process.env.CODEX_HOME,'auth.json');
fs.writeFileSync(auth+'.tmp', ${JSON.stringify(login('refresh-2'))}); fs.renameSync(auth+'.tmp', auth);
fs.writeFileSync(args[args.indexOf('-o')+1], JSON.stringify({label:'good',reasoning:'r'}));
});\n`, { mode: 0o755 });

  const result = await judge({ tool: 'codex', evidence, schema: {} }, { resolveTool: () => executable });

  expect(result).toMatchObject({ ok: true, reply: { label: 'good' } });
  expect({ source: JSON.parse(await fs.readFile(path.join(home, 'auth.json'), 'utf8')), mode: (await fs.stat(path.join(home, 'auth.json'))).mode & 0o777 })
    .toEqual({ source: JSON.parse(login('refresh-2')), mode: 0o600 });
  await expect(fs.stat(path.join(os.homedir(), '.teamai', 'logins', 'codex.lock'))).rejects.toThrow(/ENOENT/);
});

// Two judges that refreshed one login at once would leave one of them, and the daily Codex, on a spent token.
it('starts a Codex judge only once no other attempt holds the Codex login', async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'teamai-judge-'));
  const evidence = path.join(root, 'evidence');
  const home = path.join(root, 'codex');
  await fs.mkdir(evidence); await fs.mkdir(home);
  await fs.writeFile(path.join(evidence, 'prompt.md'), 'Judge.');
  await fs.writeFile(path.join(home, 'auth.json'), JSON.stringify({ tokens: { account_id: 'acct-1', refresh_token: 'refresh-1' } }));
  vi.stubEnv('CODEX_HOME', home);
  const started = path.join(root, 'started');
  const executable = path.join(root, 'codex-fake');
  await fs.writeFile(executable, `#!${process.execPath}
const fs=require('fs');
if(process.argv.includes('--version')) { console.log('codex-cli 0.167.0'); process.exit(); }
process.stdin.resume(); process.stdin.on('end',()=>{ const args=process.argv.slice(2); fs.writeFileSync(${JSON.stringify(started)}, ''); fs.writeFileSync(args[args.indexOf('-o')+1], JSON.stringify({label:'good',reasoning:'r'})); });\n`, { mode: 0o755 });
  const lock = path.join(os.homedir(), '.teamai', 'logins', 'codex.lock');
  await fs.mkdir(path.dirname(lock), { recursive: true });
  await fs.writeFile(lock, JSON.stringify({ run: 'rfedcba9876543210', attempt: 'a76543210', takenAt: new Date().toISOString(), copied: 'x' }));

  const judged = judge({ tool: 'codex', evidence, schema: {} }, { resolveTool: () => executable });
  await new Promise((resolve) => setTimeout(resolve, 1_500));
  const startedWhileHeld = await fs.stat(started).then(() => true, () => false);
  await fs.rm(lock);

  expect({ startedWhileHeld, result: await judged }).toMatchObject({ startedWhileHeld: false, result: { ok: true } });
});

it('runs a Codex judge again on the login its killed run refreshed in the attempt\'s directory, and writes that one back', async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'teamai-judge-'));
  const evidence = path.join(root, 'evidence');
  const home = path.join(root, 'codex');
  const group = path.join(root, 'attempt');
  await fs.mkdir(evidence); await fs.mkdir(home);
  await fs.writeFile(path.join(evidence, 'prompt.md'), 'Judge.');
  const login = (refresh: string): string => JSON.stringify({ auth_mode: 'chatgpt', tokens: { account_id: 'acct-1', refresh_token: refresh } });
  await fs.writeFile(path.join(home, 'auth.json'), login('refresh-1'), { mode: 0o600 });
  vi.stubEnv('CODEX_HOME', home);
  // The killed run's Codex refreshed in the attempt's own Codex home, and its attempt still holds the login.
  await fs.mkdir(path.join(group, 'tool-home', 'codex'), { recursive: true });
  await fs.writeFile(path.join(group, 'tool-home', 'codex', 'auth.json'), login('refresh-2'));
  const lock = path.join(os.homedir(), '.teamai', 'logins', 'codex.lock');
  await fs.mkdir(path.dirname(lock), { recursive: true });
  await fs.writeFile(lock, JSON.stringify({ run: 'r0123456789abcdef', attempt: 'a01234567', takenAt: new Date().toISOString(), copied: createHash('sha256').update(login('refresh-1')).digest('hex') }));
  const record = path.join(root, 'record');
  const executable = path.join(root, 'codex-fake');
  await fs.writeFile(executable, `#!${process.execPath}
const fs=require('fs'),path=require('path');
if(process.argv.includes('--version')) { console.log('codex-cli 0.167.0'); process.exit(); }
process.stdin.resume(); process.stdin.on('end',()=>{ const args=process.argv.slice(2);
fs.writeFileSync(${JSON.stringify(record)}, JSON.parse(fs.readFileSync(path.join(process.env.CODEX_HOME,'auth.json'),'utf8')).tokens.refresh_token);
fs.writeFileSync(args[args.indexOf('-o')+1], JSON.stringify({label:'good',reasoning:'r'})); });\n`, { mode: 0o755 });

  const result = await judge({ tool: 'codex', evidence, schema: {}, group }, { resolveTool: () => executable });

  expect({ ok: result.ok, ranOn: await fs.readFile(record, 'utf8'), daily: JSON.parse(await fs.readFile(path.join(home, 'auth.json'), 'utf8')).tokens.refresh_token, homeLeft: await fs.stat(path.join(group, 'tool-home', 'codex')).then(() => true, () => false) })
    .toEqual({ ok: true, ranOn: 'refresh-2', daily: 'refresh-2', homeLeft: false });
});

it('gives a Codex judge up once its wait for the Codex login another attempt holds outlasts its time limit', async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'teamai-judge-'));
  const evidence = path.join(root, 'evidence');
  const home = path.join(root, 'codex');
  await fs.mkdir(evidence); await fs.mkdir(home);
  await fs.writeFile(path.join(evidence, 'prompt.md'), 'Judge.');
  await fs.writeFile(path.join(home, 'auth.json'), JSON.stringify({ tokens: { account_id: 'acct-1', refresh_token: 'refresh-1' } }));
  vi.stubEnv('CODEX_HOME', home);
  const executable = path.join(root, 'codex-fake');
  await fs.writeFile(executable, `#!${process.execPath}\nif(process.argv.includes('--version')) console.log('codex-cli 0.167.0');\n`, { mode: 0o755 });
  const lock = path.join(os.homedir(), '.teamai', 'logins', 'codex.lock');
  await fs.mkdir(path.dirname(lock), { recursive: true });
  await fs.writeFile(lock, JSON.stringify({ run: 'rfedcba9876543210', attempt: 'a76543210', takenAt: new Date().toISOString(), copied: 'x' }));

  expect(await judge({ tool: 'codex', evidence, schema: {}, timeoutMs: 1_000 }, { resolveTool: () => executable })).toMatchObject({ ok: false, code: 'login_held' });
}, 8_000);

it('offers every launch tool on PATH as a judge, the preferred one first', () => {
  const onPath = new Set(['tclaude', 'codex-internal', 'codebuddy']);

  expect(installedConfinedTools(['codebuddy'], { resolveTool: (tool) => onPath.has(tool) ? `/bin/${tool}` : null })).toEqual(['codebuddy', 'tclaude', 'codex-internal']);
});

it('judges with WorkBuddy through the CodeBuddy profile, at best-effort and with full access', async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'teamai-judge-'));
  const evidence = path.join(root, 'evidence');
  await fs.mkdir(evidence);
  await fs.writeFile(path.join(evidence, 'prompt.md'), 'prompt');
  const record = path.join(root, 'invocation.json');
  const executable = await recordingFake(root, record, "console.log(JSON.stringify({type:'result',structured_output:{label:'good',reasoning:'done'}}));");

  expect(installedConfinedTools([], { resolveTool: (tool) => tool === 'workbuddy' ? executable : null })).toEqual(['workbuddy']);
  const result = await judge({ tool: 'workbuddy', evidence, schema: {} }, { resolveTool: () => executable });

  expect(result).toMatchObject({ ok: true, reply: { label: 'good' }, run: { tool: 'workbuddy', access: 'full', isolation: 'best-effort' } });
  const { args } = z.object({ args: z.array(z.string()) }).parse(JSON.parse(await fs.readFile(record, 'utf8')));
  expect(args[args.indexOf('--permission-mode') + 1]).toBe('dontAsk');
});

it('gives a Claude judge the home the tool-homes record names when nothing in the environment moves it', async () => {
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'teamai-judge-')));
  const evidence = path.join(root, 'evidence');
  const moved = path.join(root, 'claude-work');
  await fs.mkdir(evidence);
  await fs.mkdir(moved);
  await fs.mkdir(path.join(root, '.teamai'));
  await fs.writeFile(path.join(root, '.teamai', 'tool-homes.json'), JSON.stringify({ claude: moved }));
  await fs.writeFile(path.join(moved, 'settings.json'), JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'https://moved.test' } }));
  await fs.writeFile(path.join(evidence, 'prompt.md'), 'Judge.');
  vi.stubEnv('HOME', root);
  vi.stubEnv('USERPROFILE', root);
  vi.stubEnv('CLAUDE_CONFIG_DIR', undefined);
  const executable = path.join(root, 'claude-fake');
  await fs.writeFile(executable, `#!${process.execPath}
const fs = require('fs');
if (process.argv.includes('--version')) { console.log('2.1.308 (Claude Code)'); process.exit(); }
process.stdin.resume(); process.stdin.on('end', () => {
const args=process.argv.slice(2); const settings=JSON.parse(fs.readFileSync(args[args.indexOf('--settings')+1],'utf8'));
fs.writeFileSync('invocation.json', JSON.stringify({ home: process.env.CLAUDE_CONFIG_DIR ?? null, settings }));
console.log(JSON.stringify({type:'result',structured_output:{label:'good',reasoning:'done'}}));
});\n`, { mode: 0o755 });

  expect(await judge({ tool: 'claude', evidence, schema: { type: 'object' } }, { resolveTool: () => executable })).toMatchObject({ ok: true });
  expect(JSON.parse(await fs.readFile(path.join(evidence, 'invocation.json'), 'utf8'))).toEqual({ home: moved, settings: { env: { ANTHROPIC_BASE_URL: 'https://moved.test' } } });
});

it.skipIf(process.platform === 'win32')('records the judge tool\'s process group where its caller asks, so a judge its dead caller left can be stopped', async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'teamai-judge-'));
  const evidence = path.join(root, 'evidence');
  const group = path.join(root, 'attempt');
  await fs.mkdir(evidence);
  await fs.mkdir(group);
  await fs.writeFile(path.join(evidence, 'prompt.md'), 'Judge it.');
  const pidFile = path.join(root, 'sleep.pid');
  const executable = path.join(root, 'claude-fake');
  await fs.writeFile(executable, `#!${process.execPath}
if (process.argv.includes('--version')) { console.log('2.1.308 (Claude Code)'); process.exit(); }
const sleeper = require('child_process').spawn('sleep', ['300'], { stdio: 'ignore' });
require('fs').writeFileSync(${JSON.stringify(pidFile)}, String(sleeper.pid));
setInterval(() => {}, 1000);
\n`, { mode: 0o755 });

  const judged = judge({ tool: 'claude', evidence, schema: { type: 'object' }, group }, { resolveTool: () => executable });
  for (let wait = 0; wait < 100 && !await fs.access(pidFile).then(() => true, () => false); wait += 1) await new Promise((resolve) => { setTimeout(resolve, 50); });
  const pid = Number(await fs.readFile(pidFile, 'utf8'));
  const alive = (): boolean => signalPid(pid, 0) === 'sent';
  expect(alive()).toBe(true);

  await stopRecordedGroup(group);
  expect(await judged).toMatchObject({ ok: false, code: 'confined_failed' });
  expect(alive()).toBe(false);
});
