import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeAll, beforeEach, expect, it } from 'vitest';
import { bundleRuntimeWith, connect, tempDir, type Connection } from '../testing/harness.js';
import { closeLeftovers, expectNothingLeft } from '../testing/leaks.js';
import { ATTEMPT, exec, HANDLE, RUN, init, newOp, openPlace, placeIn } from '../testing/native-harness.js';

const KEY = 'host-only-test-key';
const options = { provider: 'e2b', template: 'acme-agent', timeout: '2h' };
const open: Connection[] = [];
let executable: string;
let dir: string;
let state: string;
let image: string;

beforeAll(async () => {
  executable = await bundleRuntimeWith({
    outfile: path.join(tempDir(), 'teamai-runtime-sandbox.mjs'),
    alias: { e2b: fileURLToPath(new URL('../testing/e2b-fake-sdk.ts', import.meta.url)) },
  });
}, 60_000);

beforeEach(() => {
  dir = tempDir();
  state = path.join(dir, 'state');
  image = path.join(dir, 'image');
  for (const at of [state, image, path.join(dir, 'home')]) fs.mkdirSync(at);
});

afterEach(async () => {
  const connections = open.splice(0);
  await Promise.all(connections.map((connection) => connection.end()));
  const { invalid, recovered } = await closeLeftovers(connections);
  expect([...connections.flatMap((connection) => connection.invalid), ...invalid]).toEqual([]);
  await expectNothingLeft({ connections: [...connections, ...recovered], dir, vercelState: state });
  execFileSync('chmod', ['-R', 'u+w', dir]);
  fs.rmSync(dir, { recursive: true, force: true });
});

function start(extra: NodeJS.ProcessEnv = { E2B_API_KEY: KEY }): Connection {
  const connection = connect(executable, { PATH: '/usr/bin:/bin', HOME: path.join(dir, 'home'), FAKE_VERCEL_STATE: state, FAKE_VERCEL_IMAGE: image, ...extra });
  open.push(connection);

  return connection;
}

async function close(connection: Connection): Promise<void> {
  connection.send({ type: 'close', handle: HANDLE });
  await connection.next((message) => message.event === 'closed' && message.handle === HANDLE);
  expect(fs.readdirSync(path.join(state, 'sandboxes'))).toEqual([]);
}

it('requires the selected host sign-in even when the default key is set', async () => {
  const connection = start();
  const reply = await init(connection, { ...options, provider_auth: { E2B_API_KEY: 'env:TEAM_E2B_KEY' } });
  expect(reply).toMatchObject({ ok: false, error: { code: 'sandbox_unavailable', message: expect.stringContaining('TEAM_E2B_KEY') } });
  expect(JSON.stringify(connection.messages)).not.toContain(KEY);
});

it.each(['worktree', 'runDir', 'toolHome', 'readonly directory', 'readonly file', 'hard link'])('rejects a key in the %s before creating a sandbox', async (source) => {
  const connection = start({});
  const at = placeIn(dir);
  const readonly = [at.git, at.dotGit];
  let file = path.join(dir, 'home', 'key');

  if (source === 'worktree' || source === 'runDir' || source === 'toolHome') {
    file = path.join(at[source], '..agent-key');
  } else if (source === 'readonly directory') {
    const alias = path.join(dir, 'alias');
    fs.symlinkSync(at.git, alias);
    file = path.join(alias, 'key');
  } else if (source === 'readonly file') {
    readonly.push(file);
  }

  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, KEY);
  if (source === 'hard link') fs.linkSync(file, path.join(at.worktree, 'copy'));

  // Refuse all fake creates, even when this test is run against a provider missing the guard.
  fs.writeFileSync(path.join(state, 'create.fails'), 'unexpected allocation');
  expect(await init(connection, { ...options, provider_auth: { E2B_API_KEY: 'file:' + file } })).toMatchObject({ ok: true });
  expect((await openPlace(connection, at, { readonly })).ready).toMatchObject({ event: 'failed', failure: { code: 'bad_option', key: 'provider_auth' } });
  const log = path.join(state, 'calls.log');
  expect(fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '').not.toContain('"call":"create"');
  expect(JSON.stringify(connection.messages)).not.toContain(KEY);
});

it('keeps the key on the host, preserves argv and both streams, and collects at the original paths', async () => {
  const connection = start({});
  fs.writeFileSync(path.join(dir, 'home', 'key'), KEY + '\n');
  expect(await init(connection, { ...options, provider_auth: { E2B_API_KEY: 'file:~/key' } }, { env: ['CLAUDE_CODE_OAUTH_TOKEN'], logins: [] })).toMatchObject({ ok: true, can: { tools: expect.arrayContaining(['claude']) } });
  const at = placeIn(dir);
  fs.chmodSync(at.git, 0o700);
  fs.chmodSync(at.dotGit, 0o600);
  fs.writeFileSync(path.join(at.worktree, 'before'), 'one');
  fs.writeFileSync(path.join(dir, 'outside'), 'untouched');
  expect((await openPlace(connection, at, { tool: 'claude' })).ready).toMatchObject({ event: 'ready' });
  const boxes = path.join(state, 'sandboxes');
  const [box = ''] = fs.readdirSync(boxes);
  const guestRoot = path.join(boxes, box, 'root');
  expect(fs.statSync(path.join(guestRoot, at.dotGit)).mode & 0o777).toBe(0o440);
  expect(fs.statSync(path.join(guestRoot, at.git)).mode & 0o777).toBe(0o550);
  const forbidden: Record<string, string>[] = [{ E2B_API_KEY: 'another' }, { OTHER: KEY }];

  for (const env of forbidden) {
    expect((await exec(connection, { argv: ['true'], env, cwd: at.worktree })).end).toMatchObject({ event: 'failed', failure: { code: 'bad_option' } });
  }
  const arg = "it's $HOME; echo ignored";
  const ran = await exec(connection, {
    argv: ['sh', '-c', 'test -z "$E2B_API_KEY" && test -n "$CLAUDE_CODE_OAUTH_TOKEN" && test -z "$HOME" || exit 99; cat before; printf "%s" "$1"; echo error >&2; mv before after; ln -s ../outside link; exit 7', 'sh', arg],
    cwd: at.worktree, unset: ['HOME'], credentials: { CLAUDE_CODE_OAUTH_TOKEN: 'step-only-test-token' },
  });

  expect(ran).toMatchObject({ end: { event: 'exited', code: 7 }, output: 'one' + arg, stderr: 'error\n' });
  expect(fs.existsSync(path.join(at.worktree, 'after'))).toBe(false);
  connection.send({ type: 'collect', handle: HANDLE });
  expect(await connection.next((message) => message.handle === HANDLE && String(message.event).startsWith('collect'))).toMatchObject({ event: 'collected' });
  expect(fs.existsSync(path.join(at.worktree, 'before'))).toBe(false);
  expect(fs.readFileSync(path.join(at.worktree, 'after'), 'utf8')).toBe('one');
  expect(fs.readlinkSync(path.join(at.worktree, 'link'))).toBe('../outside');
  expect(fs.readFileSync(path.join(dir, 'outside'), 'utf8')).toBe('untouched');
  const calls = fs.readFileSync(path.join(state, 'calls.log'), 'utf8');
  expect(calls).toContain('"runtime":"acme-agent"');
  expect(calls).toContain('"timeout":7200000');
  expect(calls + JSON.stringify(connection.messages)).not.toMatch(/host-only-test-key|step-only-test-token/);
  await close(connection);
});

it.each([false, true])('shares one sandbox across overlapping opens (separate drivers: %s)', async (separate) => {
  const first = start();
  await init(first, options);
  const second = separate ? start() : first;

  if (separate) await init(second, options);
  const at = placeIn(dir);
  const opens = await Promise.all([openPlace(first, at), openPlace(second, at)]);
  expect(opens.map(({ ready }) => ready.event)).toEqual(['ready', 'ready']);
  expect(fs.readdirSync(path.join(state, 'sandboxes'))).toHaveLength(1);
  await close(second);
});

it.each(['copy-in', 'checkpoint write'])('recovers a partial open after its driver exits during %s', async (phase) => {
  const pauseWrite = fileURLToPath(new URL('../testing/pause-view-write.cjs', import.meta.url));
  const first = phase === 'copy-in' ? start() : start({ E2B_API_KEY: KEY, NODE_OPTIONS: '--require=' + JSON.stringify(pauseWrite) });
  await init(first, options);
  const at = placeIn(dir);
  const hold = path.join(state, 'hold-prepare');
  if (phase === 'copy-in') fs.writeFileSync(hold, '');
  first.send({ type: 'open', op: newOp(), run: RUN, attempt: ATTEMPT, credentials: {}, view: { worktree: at.worktree, readonly: [at.git, at.dotGit], result: at.result, runDir: at.runDir, toolHome: {} } });
  const marker = phase === 'copy-in' ? 'preparing' : 'writing-view';
  await expect.poll(() => fs.existsSync(path.join(state, marker))).toBe(true);
  const [partial] = fs.readdirSync(path.join(state, 'sandboxes'));
  first.child.kill('SIGKILL');
  await first.end();
  if (phase === 'copy-in') fs.unlinkSync(hold);

  const second = start();
  await init(second, options);
  expect((await openPlace(second, at)).ready).toMatchObject({ event: 'ready' });
  const active = fs.readdirSync(path.join(state, 'sandboxes'));
  expect(active).toHaveLength(1);
  expect(active).not.toContain(partial);
  await close(second);
});

it('removes a partially prepared sandbox and keeps SDK errors containing credentials out of the journal', async () => {
  const connection = start();
  await init(connection, options);
  fs.writeFileSync(path.join(state, 'writeFiles.fails'), KEY);
  expect((await openPlace(connection, placeIn(dir))).ready).toMatchObject({ event: 'failed', failure: { code: 'sandbox_failed' } });
  expect(JSON.stringify(connection.messages)).not.toContain(KEY);
  expect(fs.readdirSync(path.join(state, 'sandboxes'))).toEqual([]);
});

it('reattaches by E2B id after a killed driver, stops its child process and keeps the sandbox usable', async () => {
  const first = start();
  await init(first, options);
  const at = placeIn(dir);
  expect((await openPlace(first, at)).ready).toMatchObject({ event: 'ready' });
  const op = newOp();
  first.send({ type: 'exec', op, handle: HANDLE, argv: ['sh', '-c', 'sleep 15 & worker=$!; echo "$worker" > worker.pid; echo started; wait "$worker"'], env: {}, unset: [], credentials: {}, cwd: at.worktree });
  await first.next((message) => message.op === op && message.event === 'output');
  first.child.kill('SIGKILL');
  await first.end();
  const second = start();
  second.send({ type: 'reattach', handle: HANDLE });
  expect(await second.next((message) => message.handle === HANDLE && message.event === 'alive')).toMatchObject({ ops: [{ op, state: 'running' }] });
  await init(second, options);
  second.send({ type: 'cancel', op });
  expect(await second.next((message) => message.op === op && ['cancelled', 'failed'].includes(String(message.event)))).toMatchObject({ event: 'cancelled' });
  const check = await exec(second, {
    argv: ['sh', '-c', 'worker=$(cat worker.pid) || exit 2; if ps -o stat= -p "$worker" | grep -q "^[[:space:]]*[^Z[:space:]]"; then exit 1; fi; echo ready'],
    cwd: at.worktree,
  });
  expect(check).toMatchObject({ end: { event: 'exited', code: 0 }, output: 'ready\n' });
  second.send({ type: 'collect', handle: HANDLE });
  expect(await second.next((message) => message.handle === HANDLE && String(message.event).startsWith('collect'))).toMatchObject({ event: 'collected' });
  expect(fs.readFileSync(path.join(at.worktree, 'worker.pid'), 'utf8').trim()).toMatch(/^\d+$/);
  await close(second);
});
