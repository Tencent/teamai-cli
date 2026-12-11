import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { z } from 'zod';
import { syncScorersThenWorkflows } from '../scorers/team-sync.js';
import { getBusinessRoot, getDataHome, getUserConfigPath, isSelfMode, managedMcpWorkspaceId, type LocalConfig } from '../types.js';

const state = vi.hoisted(() => ({ config: undefined as LocalConfig | undefined }));

vi.mock('../config.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../config.js')>();
  return {
    ...actual,
    autoDetectInit: vi.fn(async () => {
      if (!state.config) throw new Error('teamai is not initialized');
      return { localConfig: state.config, teamConfig: { team: 'test', toolPaths: {} } };
    }),
  };
});

import { log, setStderrOnly } from '@teamai/shared/log';
import { acquireLock, releaseLock } from '../update.js';
import { leaseNext, startRun } from '../workflow/engine.js';
import { publishRun, resumeRun } from '../workflow/handoff.js';
import { cancelRun } from '../workflow/run-controls.js';
import { attemptDir, AttemptIdSchema, driverLockPath, readRun, runFilePath, RunIdSchema, runsDir, takeRunLock } from '../workflow/store.js';
import { benchmarkRun, runShortcut, selfImprovementRun, workflowCancel, workflowNext, workflowPublish, workflowReport, workflowRespond, workflowResume, workflowRetry, workflowStart } from '../workflow-commands.js';
import { ATTEMPT_ENV } from '../launch-context.js';
import { driverIdentity } from '../driver-identity.js';
import { loadLocalConfigForScope } from '../config.js';
import { knownSecrets } from '../env-resolution.js';
import { sharedTeam, skillHarness, untilStopped } from './helpers/skill-harness.js';
import { syncWorkflowDefinitions } from '../workflow/cache.js';

const dirs: string[] = [];

function testConfig(): LocalConfig {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'teamai-workflow-cmd-'));
  dirs.push(root);
  const knowledge = path.join(root, 'knowledge');
  fs.mkdirSync(path.join(knowledge, 'workflows'), { recursive: true });
  return {
    repo: { localPath: knowledge, remote: 'local', kind: 'self' },
    username: 'tester',
    scope: 'project',
    additionalRoles: [],
    projectRoot: root,
    dataHome: path.join(root, 'data'),
  };
}

const driver = { kind: 'local', machine: 'a', workspace: '/work' };

/** ~/.teamai/config.yaml holding `content`, for this test only. */
function machineConfig(content: string): void {
  const file = getUserConfigPath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  onTestFinished(() => fs.rmSync(file, { force: true }));
}

async function startBuild(): Promise<{ config: LocalConfig; runId: string }> {
  const config = testConfig();
  fs.writeFileSync(path.join(config.repo.localPath, 'workflows', 'build.yaml'), `schemaVersion: v1alpha1
name: build
description: One command.
steps:
  - id: one
    command: node one.js
`);
  await syncScorersThenWorkflows(config);
  const started = await startRun(config, 'build', {}, { secrets: await knownSecrets(config) });
  if ('error' in started) throw new Error(started.error.message);
  return { config, runId: String(started.data.run) };
}

async function capture(run: () => Promise<void>): Promise<{ data?: Record<string, unknown>; error?: { code: string; message: string } }> {
  let out = '';
  const original = process.stdout.write;
  process.stdout.write = ((chunk: string | Uint8Array) => {
    out += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString();
    return true;
  }) as typeof process.stdout.write;
  try {
    await run();
  } finally {
    process.stdout.write = original;
  }
  return JSON.parse(out.trim()) as { data?: Record<string, unknown>; error?: { code: string; message: string } };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  state.config = undefined;
  setStderrOnly(false);
  process.exitCode = undefined;
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('workflow json payloads', () => {
  it('rejects a respond payload whose queued is not an array of attempt ids', async () => {
    const { config, runId } = await startBuild();
    state.config = config;

    const rejected = await capture(() => workflowRespond(runId, 'one', 'yes', { json: JSON.stringify({ driver, queued: 'a00000000' }) }));

    expect(rejected).toEqual({ error: { code: 'invalid_json', message: 'queued must be an array of attempt ids' } });
  });

  it('counts the timeout of a lease from a respond that lists it queued for the driver that sent it', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    onTestFinished(() => { vi.useRealTimers(); });
    vi.setSystemTime(new Date('2026-05-01T10:00:00.000Z'));
    const config = testConfig();
    state.config = config;
    fs.writeFileSync(path.join(config.repo.localPath, 'workflows', 'gated.yaml'), `schemaVersion: v1alpha1
name: gated
description: A slow step and a gate beside it.
steps:
  - id: slow
    timeout: 10m
    command: echo slow
  - id: gate
    needs: []
    approve: Go on?
    command: echo gate
`);
    await syncScorersThenWorkflows(config);
    const started = await startRun(config, 'gated', {}, { secrets: await knownSecrets(config) });
    if ('error' in started) throw new Error(started.error.message);
    const runId = String(started.data.run);
    const asked = { ...driver, can: { hitl: true } };
    const leased = z.object({ data: z.object({ lease: z.object({ attempt: z.string() }) }) }).parse(await capture(() => workflowNext(runId, { json: JSON.stringify({ driver: asked }) })));
    const { attempt } = leased.data.lease;
    expect(await capture(() => workflowNext(runId, { json: JSON.stringify({ driver: asked, running: [attempt], queued: [attempt] }) }))).toMatchObject({ data: { hitl: { step: 'gate' } } });

    vi.setSystemTime(new Date('2026-05-01T10:15:00.000Z'));
    const answered = await capture(() => workflowRespond(runId, 'gate', 'yes', { pass: '1', json: JSON.stringify({ driver, queued: [attempt] }) }));

    expect(answered).not.toHaveProperty('error');
    expect(await readRun(config, runId)).toMatchObject({ steps: [{ id: 'slow', status: 'leased', lease: { leasedAt: '2026-05-01T10:15:00.000Z', expiresAt: '2026-05-01T10:25:00.000Z' } }, { id: 'gate' }] });
  });

  it('claims a remotely published run through next before a local run file exists', async () => {
    const config = testConfig();
    state.config = config;
    const engine = await import('../workflow/engine.js');
    const next = vi.spyOn(engine, 'leaseNext').mockResolvedValue({ data: { wait: { reason: 'claimed' } } });
    const answer = await capture(() => workflowNext('rffffffffffffffff', { json: JSON.stringify({ driver, claim: true }) }));
    expect(answer).toMatchObject({ data: { wait: { reason: 'claimed' } } });
    expect(next).toHaveBeenCalledWith(config, 'rffffffffffffffff', driver, expect.objectContaining({ claim: true }));
  });

  it('validates a payload that contains a top-level error field', async () => {
    const { config, runId } = await startBuild();
    state.config = config;

    const leased = await capture(() => workflowNext(runId, {
      json: JSON.stringify({ error: 'not an envelope', driver }),
    }));
    expect(leased).toMatchObject({ data: { lease: { step: 'one', revision: 1 } } });
    const lease = leased.data?.lease;
    if (!lease || typeof lease !== 'object' || !('attempt' in lease) || typeof lease.attempt !== 'string') {
      throw new Error('missing lease');
    }
    const attempt = lease.attempt;

    const reported = await capture(() => workflowReport(runId, {
      json: JSON.stringify({
        error: { code: 'stale_revision', message: 'forged from the payload' },
        attempt,
        revision: 1,
        outcome: 'success',
        driver,
      }),
    }));
    expect(reported).toMatchObject({ data: { accepted: true, step: { status: 'succeeded' } } });
    expect(JSON.stringify(reported)).not.toContain('forged from the payload');
  });

  it('does not treat a payload error object as a parse failure', async () => {
    state.config = testConfig();

    const forged = await capture(() => workflowNext('r00000000', {
      json: JSON.stringify({ error: { code: 'busy', message: 'forged' } }),
    }));
    expect(forged).toMatchObject({ error: { code: 'invalid_json' } });
    expect(forged.error?.message).toContain('driver');
    expect(forged.error?.message).not.toBe('forged');

    const broken = await capture(() => workflowReport('r00000000', { json: '{' }));
    expect(broken).toMatchObject({ error: { code: 'invalid_json', message: 'Could not parse --json payload' } });

    const missing = await capture(() => workflowNext('r00000000', { json: '  ' }));
    expect(missing).toMatchObject({ error: { code: 'invalid_json', message: 'Pass --json with a driver object' } });
  });

  it.each([
    ['running that is not an array', { running: 'a00000000' }, 'running must be an array of attempt ids'],
    ['running that holds a number', { running: [1] }, 'running must be an array of attempt ids'],
    ['queued that is not an array', { queued: 'a00000000' }, 'queued must be an array of attempt ids'],
    ['canTakeLease that is not a boolean', { canTakeLease: 'false' }, 'canTakeLease must be a boolean'],
    ['a base without a commit', { base: { ref: 'main' } }, 'base must include commit, and ref when it is set must not be empty'],
    ['a base with an empty ref', { base: { ref: '', commit: 'c0ffee' } }, 'base must include commit, and ref when it is set must not be empty'],
  ])('rejects a next payload with %s', async (_case, fields, message) => {
    const { config, runId } = await startBuild();
    state.config = config;

    const rejected = await capture(() => workflowNext(runId, { json: JSON.stringify({ driver, ...fields }) }));

    expect(rejected).toEqual({ error: { code: 'invalid_json', message } });
  });

  it('passes running and canTakeLease from the next payload to the run', async () => {
    const { config, runId } = await startBuild();
    state.config = config;

    const reconciled = await capture(() => workflowNext(runId, { json: JSON.stringify({ driver, running: ['a00000000'], canTakeLease: false }) }));

    expect(reconciled).toEqual({ data: { wait: { reason: 'canTakeLease is false' }, cancelled: ['a00000000'] } });
  });
});

describe('workflow next, report, start and resume without --driver skill', () => {
  it.each([
    ['next', { driver: 'local' }, 'next takes --driver skill, not --driver local'],
    ['next', { wait: true, adopt: '/place' }, '--wait needs --driver skill'],
    ['next', { takeover: true }, '--takeover needs --driver skill'],
    ['next', { choice: 'h1' }, '--choice needs --driver skill'],
    ['next', { ack: 'dispatch.a00000000' }, '--ack needs --driver skill'],
    ['next', { adopt: '/place' }, '--adopt needs --attempt, the attempt whose place the session host made'],
    ['next', { attempt: 'bogus' }, '--attempt needs --prepare'],
    ['next', { prepare: true, attempt: 'bogus' }, '--attempt takes the attempt of a lease, such as a1b2c3d4e; got bogus'],
    ['report', { driver: 'local' }, 'report takes --driver skill, not --driver local'],
    ['report', { attempt: 'a00000000' }, '--attempt needs --driver skill'],
    ['report', { modelUnavailable: true }, '--model-unavailable needs --driver skill'],
  ] as const)('refuses %s with %j before it reads the run', async (command, options, message) => {
    const answer = await capture(() => (command === 'next' ? workflowNext('r00000000', options) : workflowReport('r00000000', options)));

    expect(answer).toEqual({ error: { code: 'invalid_arguments', message } });
  });

  it.each([
    [{ parallel: '2' }, '--parallel needs --driver skill'],
    [{ hitl: 'person' }, '--hitl needs --driver skill'],
    [{ judge: false }, '--no-judge needs --driver skill'],
    [{ driver: 'local', parallel: '2', hitl: 'person' }, '--parallel needs --driver skill'],
  ] as const)('refuses start and resume with %j before it reads the workflow or the run', async (options, message) => {
    expect(await capture(() => workflowStart('missing', options))).toEqual({ error: { code: 'invalid_arguments', message } });
    expect(await capture(() => workflowResume('r00000000', options))).toEqual({ error: { code: 'invalid_arguments', message } });
  });
});

describe('workflow start and resume --driver', () => {
  it('refuses --driver acme-sandbox, a driver definition name no team or member defines', async () => {
    state.config = testConfig();
    const refused = { error: { code: 'driver_not_found', message: expect.stringContaining('No driver definition is named "acme-sandbox".') } };

    expect(await capture(() => workflowStart('mark', { driver: 'acme-sandbox' }))).toEqual(refused);
    expect(await capture(() => workflowResume('r00000000', { driver: 'acme-sandbox' }))).toEqual(refused);
    // A run taken for another member reads no definition of this member's own, and the refusal says so.
    expect(await capture(() => workflowResume(undefined, { driver: 'acme-sandbox', next: true }))).toEqual({
      error: { code: 'driver_not_found', message: expect.stringContaining('No driver definition of the team or teamai is named "acme-sandbox", and a definition in ~/.teamai/drivers/ does not count here.') },
    });
  });

  it('takes a run with no --driver on the team\'s teamai-local, as --driver local does', async () => {
    state.config = testConfig();
    fs.mkdirSync(path.join(state.config.repo.localPath, 'drivers'), { recursive: true });
    fs.writeFileSync(path.join(state.config.repo.localPath, 'drivers', 'teamai-local.yaml'), 'schemaVersion: v1alpha1\nname: teamai-local\nruntimes:\n  - use: acme-missing\n');
    const asLocal = await capture(() => workflowResume(undefined, { driver: 'local', next: true }));

    expect(asLocal).toMatchObject({ error: { message: expect.stringContaining('acme-missing') } });
    expect(await capture(() => workflowResume(undefined, { next: true }))).toEqual(asLocal);
  });

  it.each(['fleet', 'none', 'acme sandbox'])('refuses --driver %s, which no driver of this machine is', async (named) => {
    state.config = testConfig();
    const refused = { error: { code: 'unsupported_driver', message: `Driver "${named}" is not available. Use --driver local or --driver skill.` } };

    expect(await capture(() => workflowStart('mark', { driver: named }))).toEqual(refused);
    expect(await capture(() => workflowResume('r00000000', { driver: named }))).toEqual(refused);
    expect(await capture(() => workflowResume(undefined, { driver: named, next: true }))).toEqual(refused);
  });
});

describe('workflow start --inputs', () => {
  function inputsConfig(): LocalConfig {
    const config = testConfig();
    fs.writeFileSync(path.join(config.repo.localPath, 'workflows', 'fix.yaml'), `schemaVersion: v1alpha1
name: fix
description: Fix an issue.
inputs:
  issue: number
steps:
  - id: fix
    command: node fix.js
`);
    return config;
  }

  it('rejects inputs that do not fit with invalid_inputs and creates no run', async () => {
    const config = inputsConfig();
    await syncScorersThenWorkflows(config);
    state.config = config;

    const started = await capture(() => workflowStart('fix', { inputs: '{"issue":"42"}' }));

    expect(started).toEqual({ error: { code: 'invalid_inputs', message: 'inputs.issue must be a number' } });
    expect(process.exitCode).toBe(1);
    expect(fs.existsSync(path.join(config.dataHome!, 'workflows', 'runs'))).toBe(false);
  });

  it.each([
    { case: 'a value of the wrong type', content: 'workflows:\n  allow:\n    network: flase\n', names: 'workflows.allow in', key: 'network' },
    { case: 'a key it does not know', content: 'workflows:\n  allow:\n    netwrok: false\n', names: 'workflows.allow in', key: 'netwrok' },
    { case: 'a YAML error, so what it restricts is unknown', content: 'workflows:\n  allow:\n    network: false\n  tools: [unclosed\n', names: 'is not valid YAML', key: 'workflows.allow' },
  ])("refuses to start while this machine's config has $case, and creates no run", async ({ content, names, key }) => {
    const config = inputsConfig();
    await syncScorersThenWorkflows(config);
    state.config = config;
    machineConfig(content);

    const started = await capture(() => workflowStart('fix', { inputs: '{"issue":42}' }));

    expect(started.error).toMatchObject({ code: 'not_initialized', message: expect.stringContaining(getUserConfigPath()) });
    expect(started.error?.message).toContain(names);
    expect(started.error?.message).toContain(key);
    expect(process.exitCode).toBe(1);
    expect(fs.existsSync(path.join(config.dataHome ?? '', 'workflows', 'runs'))).toBe(false);
  });

  it("refuses to start while this machine's config cannot be read, so what it restricts is unknown", async () => {
    const config = inputsConfig();
    await syncScorersThenWorkflows(config);
    state.config = config;
    const file = getUserConfigPath();
    fs.mkdirSync(file, { recursive: true });
    onTestFinished(() => fs.rmSync(file, { recursive: true, force: true }));

    const started = await capture(() => workflowStart('fix', { inputs: '{"issue":42}' }));

    expect(started.error).toMatchObject({ code: 'not_initialized', message: expect.stringContaining(`${file} could not be read`) });
    expect(fs.existsSync(path.join(config.dataHome ?? '', 'workflows', 'runs'))).toBe(false);
  });

  it("refuses to drive a run it already has while this machine's workflows.allow is invalid", async () => {
    const { config, runId } = await startBuild();
    state.config = config;
    machineConfig('workflows:\n  allow:\n    network: "false"\n');

    const answer = await capture(() => workflowNext(runId, { json: JSON.stringify({ driver }) }));

    expect(answer.error).toMatchObject({ code: 'not_initialized', message: expect.stringContaining(`workflows.allow in ${getUserConfigPath()}`) });
  });

  it('rejects --inputs that is not JSON', async () => {
    const config = inputsConfig();
    await syncScorersThenWorkflows(config);
    state.config = config;

    expect(await capture(() => workflowStart('fix', { inputs: '{issue: 42}' }))).toEqual({
      error: { code: 'invalid_json', message: 'Could not parse --inputs as JSON' },
    });
  });
});

describe('workflow start base', () => {
  function checkout(): { repo: string; commit: string } {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'teamai-workflow-start-'));
    dirs.push(repo);
    const git = (...args: string[]): string => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
    git('init', '-q', '--initial-branch=feature/start');
    fs.writeFileSync(path.join(repo, 'tracked.txt'), 'clean\n');
    git('add', 'tracked.txt');
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'initial');
    return { repo, commit: git('rev-parse', 'HEAD') };
  }

  async function startIn(repo: string): Promise<{ config: LocalConfig; runId: string }> {
    const config = testConfig();
    fs.writeFileSync(path.join(config.repo.localPath, 'workflows', 'change.yaml'), `schemaVersion: v1alpha1
name: change
description: One workspace step.
steps:
  - id: edit
    workspace: new
    command: node edit.js
`);
    await syncScorersThenWorkflows(config);
    state.config = config;
    vi.spyOn(process, 'cwd').mockReturnValue(repo);
    const started = await capture(() => workflowStart('change', {}));
    return { config, runId: String(started.data?.run) };
  }

  it('records the branch and commit the checkout was on, and a later base from another driver does not change them', async () => {
    const { repo, commit } = checkout();
    const { config, runId } = await startIn(repo);

    const other = { kind: 'ide', machine: 'b', workspace: '/elsewhere', can: { workspace: ['read-only', 'new', 'continue'] } };
    const leased = await capture(() => workflowNext(runId, { json: JSON.stringify({ driver: other, base: { commit: 'f'.repeat(40) } }) }));

    expect(leased).toMatchObject({ data: { lease: { step: 'edit', workspace: { base: { ref: 'feature/start', commit } } } } });
    const run = await readRun(config, runId);
    expect(typeof run === 'object' ? run.base : run).toEqual({ ref: 'feature/start', commit });
  });

  it('records no ref when the checkout has a detached HEAD', async () => {
    const { repo, commit } = checkout();
    execFileSync('git', ['checkout', '-q', '--detach'], { cwd: repo });
    const { config, runId } = await startIn(repo);

    const run = await readRun(config, runId);
    expect(typeof run === 'object' ? run.base : run).toEqual({ commit });
  });
});

describe('workflow start --driver local', () => {
  it('prints the run and how to continue it on stderr before the driver runs a step, and only the envelope on stdout', async () => {
    const config = testConfig();
    fs.writeFileSync(path.join(config.repo.localPath, 'workflows', 'mark.yaml'), `schemaVersion: v1alpha1
name: mark
description: One command.
steps:
  - id: mark
    command: node -e "require('fs').writeFileSync('ran.marker', '')"
`);
    await syncScorersThenWorkflows(config);
    state.config = config;
    const work = fs.mkdtempSync(path.join(os.tmpdir(), 'teamai-workflow-start-'));
    dirs.push(work);
    vi.spyOn(process, 'cwd').mockReturnValue(work);
    const printed: Array<{ line: string; ran: boolean }> = [];
    vi.spyOn(console, 'error').mockImplementation((line: unknown) => {
      printed.push({ line: String(line), ran: fs.existsSync(path.join(work, 'ran.marker')) });
    });

    const started = await capture(() => workflowStart('mark', { driver: 'local' }));

    expect(started).toMatchObject({ data: { done: { outcome: 'succeeded' } } });
    const done = started.data?.done;
    const runId = typeof done === 'object' && done !== null && 'run' in done ? String(done.run) : '';
    expect(printed).toContainEqual({ line: expect.stringMatching(new RegExp(`Run ${runId} started\\. If it stops before it ends, continue it here with: teamai workflow resume ${runId}, or hand it to another machine with: teamai workflow publish ${runId}$`)), ran: false });
    expect(fs.existsSync(path.join(work, 'ran.marker'))).toBe(true);
  });

  it('ends a run whose workflow header says workspace: new by naming the copy branch and how to bring it in', async () => {
    const config = testConfig();
    fs.writeFileSync(path.join(config.repo.localPath, 'workflows', 'tidy.yaml'), `schemaVersion: v1alpha1
name: tidy
description: Tidy the repository in one copy.
workspace: new
steps:
  - id: write
    workspace: continue
    command: node -e "require('fs').writeFileSync('tidy.txt', 'T')"
`);
    await syncWorkflowDefinitions(config, {});
    state.config = config;
    const work = fs.mkdtempSync(path.join(os.tmpdir(), 'teamai-workflow-start-'));
    dirs.push(work);
    const git = (...args: string[]): string => execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@t', ...args], { cwd: work, encoding: 'utf8' }).trim();
    git('init', '-q', '-b', 'main');
    git('commit', '-q', '--allow-empty', '-m', 'start');
    vi.spyOn(process, 'cwd').mockReturnValue(work);
    const printed: string[] = [];
    vi.spyOn(console, 'error').mockImplementation((...parts: unknown[]) => {
      printed.push(parts.map(String).join(' '));
    });

    const started = await capture(() => workflowStart('tidy', { driver: 'local' }));

    expect(started).toMatchObject({ data: { done: { outcome: 'succeeded' } } });
    const done = started.data?.done;
    const runId = typeof done === 'object' && done !== null && 'run' in done ? String(done.run) : '';
    const branch = `teamai/${runId}/_run`;
    expect(printed.at(-1)).toContain(`Run ${runId} left its changes on branch ${branch}. Bring them in with: git merge ${branch}`);
    expect(git('show', `${branch}:tidy.txt`)).toBe('T');
    expect(fs.existsSync(path.join(work, 'tidy.txt'))).toBe(false);
  });

  it('does not tell a person to merge the copy of a run whose workflow header says workspace: new when the run failed', async () => {
    const config = testConfig();
    fs.writeFileSync(path.join(config.repo.localPath, 'workflows', 'tidy.yaml'), `schemaVersion: v1alpha1
name: tidy
description: Tidy the repository in one copy.
workspace: new
steps:
  - id: write
    workspace: continue
    command: node -e "require('fs').writeFileSync('tidy.txt', 'T')"
  - id: check
    needs: [write]
    command: node -e "process.exit(1)"
`);
    await syncWorkflowDefinitions(config, {});
    state.config = config;
    const work = fs.mkdtempSync(path.join(os.tmpdir(), 'teamai-workflow-start-'));
    dirs.push(work);
    const git = (...args: string[]): string => execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@t', ...args], { cwd: work, encoding: 'utf8' }).trim();
    git('init', '-q', '-b', 'main');
    git('commit', '-q', '--allow-empty', '-m', 'start');
    vi.spyOn(process, 'cwd').mockReturnValue(work);
    const printed: string[] = [];
    vi.spyOn(console, 'error').mockImplementation((...parts: unknown[]) => {
      printed.push(parts.map(String).join(' '));
    });

    const started = await capture(() => workflowStart('tidy', { driver: 'local' }));

    expect(started).toMatchObject({ data: { done: { outcome: 'failed' } } });
    const done = started.data?.done;
    const runId = typeof done === 'object' && done !== null && 'run' in done ? String(done.run) : '';
    expect(git('show', `teamai/${runId}/_run:tidy.txt`)).toBe('T');
    expect(printed.join('\n')).not.toContain('Bring them in with: git merge');
  });

  it('prints why each step failed and how to retry it on stderr when the run fails, and only the envelope on stdout', async () => {
    const config = testConfig();
    fs.writeFileSync(path.join(config.repo.localPath, 'workflows', 'release.yaml'), `schemaVersion: v1alpha1
name: release
description: Sign the build.
steps:
  - id: sign
    requires: { env: [SIGNING_KEY] }
    command: node -e ""
`);
    await syncScorersThenWorkflows(config);
    state.config = config;
    vi.stubEnv('SIGNING_KEY', undefined);
    const work = fs.mkdtempSync(path.join(os.tmpdir(), 'teamai-workflow-start-'));
    dirs.push(work);
    vi.spyOn(process, 'cwd').mockReturnValue(work);
    const printed: string[] = [];
    vi.spyOn(console, 'error').mockImplementation((...parts: unknown[]) => {
      printed.push(parts.map(String).join(' '));
    });

    const started = await capture(() => workflowStart('release', { driver: 'local' }));

    expect(started).toMatchObject({ data: { done: { outcome: 'failed' } } });
    const done = started.data?.done;
    const runId = typeof done === 'object' && done !== null && 'run' in done ? String(done.run) : '';
    expect(printed).toContainEqual(expect.stringMatching(/Step "sign" failed with missing_env: .*teamai env add SIGNING_KEY --secret .*teamai env set SIGNING_KEY/));
    expect(printed).toContainEqual(expect.stringContaining(`Retry it with teamai workflow retry ${runId} sign, then continue the run with teamai workflow resume ${runId}`));
  });

  it('points a failed isolated run at a new run, as its steps do not run again', async () => {
    const config = testConfig();
    fs.writeFileSync(path.join(config.repo.localPath, 'workflows', 'planned.yaml'), `schemaVersion: v1alpha1
name: planned
description: Plan, then run the plan.
steps:
  - id: plan
    command: node -e "process.exit(1)"
    output: { definition: workflow }
  - id: trials
    needs: [plan]
    workflow: { from: plan }
`);
    await syncScorersThenWorkflows(config);
    state.config = config;
    const work = fs.mkdtempSync(path.join(os.tmpdir(), 'teamai-workflow-start-'));
    dirs.push(work);
    vi.spyOn(process, 'cwd').mockReturnValue(work);
    const printed: string[] = [];
    vi.spyOn(console, 'error').mockImplementation((...parts: unknown[]) => {
      printed.push(parts.map(String).join(' '));
    });

    const started = await capture(() => workflowStart('planned', { driver: 'local' }));

    expect(started).toMatchObject({ data: { done: { outcome: 'failed' } } });
    expect(printed).toContainEqual(expect.stringMatching(/Step "plan" failed/));
    expect(printed).toContainEqual(expect.stringContaining('Start a new run: teamai workflow start planned'));
    expect(printed.filter((line) => line.includes('teamai workflow retry'))).toEqual([]);
  });

  it('says why the run failed and how to retry the step it stopped when a limit of the whole run stopped it', async () => {
    const config = testConfig();
    fs.writeFileSync(path.join(config.repo.localPath, 'workflows', 'slow.yaml'), `schemaVersion: v1alpha1
name: slow
description: One step slower than the run may take.
timeout: 1s
steps:
  - id: wait
    command: node -e "setTimeout(() => {}, 10000)"
`);
    await syncScorersThenWorkflows(config);
    state.config = config;
    const work = fs.mkdtempSync(path.join(os.tmpdir(), 'teamai-workflow-start-'));
    dirs.push(work);
    vi.spyOn(process, 'cwd').mockReturnValue(work);
    const printed: string[] = [];
    vi.spyOn(console, 'error').mockImplementation((...parts: unknown[]) => {
      printed.push(parts.map(String).join(' '));
    });

    const started = await capture(() => workflowStart('slow', { driver: 'local' }));

    expect(started).toMatchObject({ data: { done: { outcome: 'failed', failure: { code: 'timeout' } } } });
    const done = started.data?.done;
    const runId = typeof done === 'object' && done !== null && 'run' in done ? String(done.run) : '';
    expect(printed).toContainEqual(expect.stringMatching(new RegExp(`Run ${runId} failed with timeout: `)));
    expect(printed).toContainEqual(expect.stringContaining(`Retry it with teamai workflow retry ${runId} wait, then continue the run with teamai workflow resume ${runId}`));
  });

  it('says why the run failed when a limit of the whole run stops the step that recovers from a failed one', async () => {
    const config = testConfig();
    fs.writeFileSync(path.join(config.repo.localPath, 'workflows', 'slow.yaml'), `schemaVersion: v1alpha1
name: slow
description: A failed check, then a recovery slower than the run may take.
timeout: 1s
steps:
  - id: check
    command: node -e "process.exit(1)"
  - id: recover
    needs: [check]
    if: steps.check.outcome == 'failed'
    command: node -e "setTimeout(() => {}, 10000)"
`);
    await syncScorersThenWorkflows(config);
    state.config = config;
    const work = fs.mkdtempSync(path.join(os.tmpdir(), 'teamai-workflow-start-'));
    dirs.push(work);
    vi.spyOn(process, 'cwd').mockReturnValue(work);
    const printed: string[] = [];
    vi.spyOn(console, 'error').mockImplementation((...parts: unknown[]) => {
      printed.push(parts.map(String).join(' '));
    });

    const started = await capture(() => workflowStart('slow', { driver: 'local' }));

    expect(started).toMatchObject({ data: { done: { outcome: 'failed', failure: { code: 'timeout' } } } });
    const done = started.data?.done;
    const runId = typeof done === 'object' && done !== null && 'run' in done ? String(done.run) : '';
    expect(printed).toContainEqual(expect.stringMatching(new RegExp(`Run ${runId} failed with timeout: `)));
    expect(printed).toContainEqual(expect.stringContaining(`Retry it with teamai workflow retry ${runId} recover, then`));
  });

  it('names the retry of the step a limit of the whole run stopped, not of the workflow step around it', async () => {
    const config = testConfig();
    fs.writeFileSync(path.join(config.repo.localPath, 'workflows', 'slow.yaml'), `schemaVersion: v1alpha1
name: slow
description: A nested step slower than the run may take.
timeout: 1s
steps:
  - id: change
    workflow:
      steps:
        - id: wait
          command: node -e "setTimeout(() => {}, 10000)"
`);
    await syncScorersThenWorkflows(config);
    state.config = config;
    const work = fs.mkdtempSync(path.join(os.tmpdir(), 'teamai-workflow-start-'));
    dirs.push(work);
    vi.spyOn(process, 'cwd').mockReturnValue(work);
    const printed: string[] = [];
    vi.spyOn(console, 'error').mockImplementation((...parts: unknown[]) => {
      printed.push(parts.map(String).join(' '));
    });

    const started = await capture(() => workflowStart('slow', { driver: 'local' }));

    expect(started).toMatchObject({ data: { done: { outcome: 'failed', failure: { code: 'timeout' } } } });
    expect(printed.filter((line) => line.includes('teamai workflow retry'))).toEqual([expect.stringMatching(/teamai workflow retry \S+ change\.wait, then/)]);
  });

  it('names the item that failed, not the fan-out step that failed because of it', async () => {
    const config = testConfig();
    fs.writeFileSync(path.join(config.repo.localPath, 'workflows', 'release.yaml'), `schemaVersion: v1alpha1
name: release
description: Sign each target.
inputs:
  targets: [string]
steps:
  - id: sign
    for_each: inputs.targets
    requires: { env: [SIGNING_KEY] }
    command: node -e ""
`);
    await syncScorersThenWorkflows(config);
    state.config = config;
    vi.stubEnv('SIGNING_KEY', undefined);
    const work = fs.mkdtempSync(path.join(os.tmpdir(), 'teamai-workflow-start-'));
    dirs.push(work);
    vi.spyOn(process, 'cwd').mockReturnValue(work);
    const printed: string[] = [];
    vi.spyOn(console, 'error').mockImplementation((...parts: unknown[]) => {
      printed.push(parts.map(String).join(' '));
    });

    const started = await capture(() => workflowStart('release', { driver: 'local', inputs: '{"targets":["linux"]}' }));

    expect(started).toMatchObject({ data: { done: { outcome: 'failed' } } });
    const done = started.data?.done;
    const runId = typeof done === 'object' && done !== null && 'run' in done ? String(done.run) : '';
    expect(printed).toContainEqual(expect.stringMatching(/Step "sign\[0\]" failed with missing_env: /));
    expect(printed).toContainEqual(expect.stringContaining(`Retry it with teamai workflow retry ${runId} 'sign[0]', then`));
    expect(printed.filter((line) => line.includes('Step "sign" failed') || line.includes(`retry ${runId} sign,`))).toEqual([]);
  });
});

describe('a released command\'s shortcut where a step of a run works', () => {
  /** A config whose `mark` workflow is cached, and a git checkout of it on main to start from. */
  async function markProject(): Promise<{ config: LocalConfig; work: string; git: (...args: string[]) => string }> {
    const config = testConfig();
    fs.writeFileSync(path.join(config.repo.localPath, 'workflows', 'mark.yaml'), 'schemaVersion: v1alpha1\nname: mark\ndescription: One command.\nsteps:\n  - id: mark\n    command: echo marked\n');
    await syncScorersThenWorkflows(config);
    state.config = config;
    const work = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'teamai-shortcut-place-')));
    dirs.push(work);
    const git = (...args: string[]): string => execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@t', ...args], { cwd: work, encoding: 'utf8' }).trim();
    git('init', '-q', '-b', 'main');
    git('commit', '-q', '--allow-empty', '-m', 'start');
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    return { config, work, git };
  }

  const shortcut = (options: { nobodyAnswers?: string } = {}): Promise<unknown> => runShortcut({ workflow: 'mark', inputs: {}, command: 'teamai mark', json: true, ...options });

  it.each([
    ['in a workflow worktree', (work: string) => {
      const dir = path.join(work, '.teamai', 'workflow-worktrees', 'teamai-r0123456789abcdef-build-p1-0123456789ab');
      fs.mkdirSync(dir, { recursive: true });
      return dir;
    }, (_git: (...args: string[]) => string) => undefined],
    ['in a checkout on a workflow branch', (work: string) => work, (git: (...args: string[]) => string) => { git('checkout', '-q', '-b', 'teamai/r0123456789abcdef/build/p1'); }],
  ])('starts no run %s outside a step, refused as workflow start refuses it there', async (_name, placeOf, onBranch) => {
    const { config, work, git } = await markProject();
    onBranch(git);
    vi.spyOn(process, 'cwd').mockReturnValue(placeOf(work));

    vi.stubEnv('CI', 'true');

    const started = await capture(() => workflowStart('mark', { driver: 'local' }));
    const shortcutAnswer = await capture(async () => { await shortcut(); });
    // One that needs a person, run where nobody answers, is refused for where it runs first.
    const askingAnswer = await capture(async () => { await shortcut({ nobodyAnswers: 'Nobody here answers this run.' }); });

    expect(started).toMatchObject({ error: { code: 'nested_workflow' } });
    expect(shortcutAnswer).toEqual(started);
    expect(askingAnswer).toEqual(started);
    expect(fs.existsSync(runsDir(config)) ? fs.readdirSync(runsDir(config)) : []).toEqual([]);
  });

  it('starts its run in a workflow worktree inside a step, as part of that step', async () => {
    const { work } = await markProject();
    const dir = path.join(work, '.teamai', 'workflow-worktrees', 'teamai-r0123456789abcdef-build-p1-0123456789ab');
    fs.mkdirSync(dir, { recursive: true });
    vi.spyOn(process, 'cwd').mockReturnValue(dir);
    vi.stubEnv(ATTEMPT_ENV, 'r0123456789abcdef/a0123456789');

    expect(await capture(async () => { await shortcut(); })).toMatchObject({ data: { done: { outcome: 'succeeded' } } });
  });
});

describe('workflow start in a project whose cache lacks the workflow', () => {
  const ship = (description: string): string => `schemaVersion: v1alpha1
name: ship
description: ${description}
invoke: allow
steps:
  - id: check
    command: node -e "console.log('checked')"
`;

  /** A project install without `ship`, and a user-scope install of another team whose cache has it, in HOME. */
  async function installs(): Promise<{ project: LocalConfig; user: LocalConfig }> {
    const project = testConfig();
    await syncScorersThenWorkflows(project);
    state.config = project;
    const home = path.join(path.dirname(project.repo.localPath), 'home');
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
    const knowledge = path.join(path.dirname(project.repo.localPath), 'user-knowledge');
    fs.mkdirSync(path.join(knowledge, 'workflows'), { recursive: true });
    fs.writeFileSync(path.join(knowledge, 'teamai.yaml'), 'team: acme\nrepo: local\n');
    fs.writeFileSync(path.join(knowledge, 'workflows', 'ship.yaml'), ship('Ship from the user scope'));
    fs.mkdirSync(path.join(home, '.teamai'), { recursive: true });
    fs.writeFileSync(path.join(home, '.teamai', 'config.yaml'), `repo:\n  localPath: ${JSON.stringify(knowledge)}\n  remote: local\n  kind: self\nusername: tester\nscope: user\nadditionalRoles: []\n`);
    const user = await loadLocalConfigForScope('user');
    if (!user) throw new Error('the user config did not load');
    await syncScorersThenWorkflows(user);
    return { project, user };
  }

  it('describes and starts the user scope\'s workflow of that name, whose generated skill shows in every directory', async () => {
    const { project, user } = await installs();

    expect(await capture(() => workflowStart('ship', { describe: true }))).toMatchObject({ data: { name: 'ship', description: 'Ship from the user scope' } });
    expect(await capture(() => workflowStart('ship', { driver: 'skill', describe: true })))
      .toMatchObject({ data: { describe: { workflow: { name: 'ship', description: 'Ship from the user scope' } } } });
    const started = await capture(() => workflowStart('ship', {}));
    expect(started).toMatchObject({ data: { name: 'ship', status: 'running' } });
    const runId = String(started.data?.run);
    expect(typeof await readRun(user, runId)).toBe('object');
    expect(await readRun(project, runId)).toBe('missing');
  });

  it('starts the user scope\'s teamai-share-session before the project\'s teamai default, and the default when neither team has one', async () => {
    const { project, user } = await installs();
    const userWorkflow = path.join(user.repo.localPath, 'workflows', 'teamai-share-session.yaml');

    expect(await capture(() => workflowStart('teamai-share-session', { describe: true }))).toMatchObject({ data: { name: 'teamai-share-session', invoke: 'ask', source: 'default' } });
    expect(await capture(() => workflowStart('teamai-share-session', { driver: 'skill', describe: true }))).toMatchObject({ data: { describe: { workflow: { name: 'teamai-share-session', source: 'default' } } } });

    fs.writeFileSync(userWorkflow, ship('Close the session the user team way').replace('name: ship', 'name: teamai-share-session'));
    await syncScorersThenWorkflows(user);
    expect(await capture(() => workflowStart('teamai-share-session', { describe: true }))).toMatchObject({ data: { description: 'Close the session the user team way', source: 'team' } });
    expect(await capture(() => workflowStart('teamai-share-session', { driver: 'skill', describe: true }))).toMatchObject({ data: { describe: { workflow: { source: 'team' } } } });
    const started = await capture(() => workflowStart('teamai-share-session', {}));
    const runId = String(started.data?.run);
    expect(typeof await readRun(user, runId)).toBe('object');
    expect(await readRun(project, runId)).toBe('missing');
  });

  it('ignores the user scope\'s teamai-score from a project, with a warning, and runs teamai\'s default there', async () => {
    const { user } = await installs();
    const shipped = fs.readFileSync(path.join(import.meta.dirname, '..', '..', 'workflows', 'teamai-score.yaml'), 'utf8');
    fs.writeFileSync(path.join(user.repo.localPath, 'workflows', 'teamai-score.yaml'), shipped.replace('Label one subject with the scorers that apply to it.', 'Label it the user team way.'));
    await syncScorersThenWorkflows(user);
    const warn = vi.spyOn(log, 'warn');

    expect(await capture(() => workflowStart('teamai-score', { describe: true }))).toMatchObject({ data: { name: 'teamai-score', source: 'default' } });
    expect(warn).toHaveBeenCalledWith('[workflows] Ignored the user scope\'s teamai-score from this project: teamai\'s default runs here. Replace it for this project in the project\'s team repo.');
  });

  it('publishes a user-scope run from the project it was started in as a run of the user scope', async () => {
    const { user } = await installs();
    // The user scope's team repository, with an origin to publish to.
    const git = (cwd: string, ...args: string[]): string => execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf8' }).trim();
    const knowledge = user.repo.localPath;
    const origin = path.join(path.dirname(knowledge), 'user-team.git');
    git(knowledge, 'init', '-q', '-b', 'main');
    git(knowledge, 'add', '-A');
    git(knowledge, 'commit', '-qm', 'team');
    git(path.dirname(knowledge), 'clone', '-q', '--bare', knowledge, origin);
    git(knowledge, 'remote', 'add', 'origin', origin);
    // The business checkout the run starts in, with its own origin.
    const work = path.join(path.dirname(knowledge), 'work');
    fs.mkdirSync(work);
    git(work, 'init', '-q', '-b', 'main');
    git(work, 'commit', '-q', '--allow-empty', '-m', 'business');
    git(path.dirname(knowledge), 'clone', '-q', '--bare', work, `${work}.git`);
    git(work, 'remote', 'add', 'origin', `${work}.git`);
    vi.spyOn(process, 'cwd').mockReturnValue(work);
    fs.writeFileSync(path.join(process.env.HOME ?? '', '.teamai', 'config.yaml'), `repo:\n  localPath: ${JSON.stringify(knowledge)}\n  remote: ${JSON.stringify(origin)}\n  kind: git\nusername: tester\nscope: user\nadditionalRoles: []\n`);
    const published = await loadLocalConfigForScope('user');
    if (!published) throw new Error('the user config did not load');
    await syncScorersThenWorkflows(published);
    const started = await capture(() => workflowStart('ship', {}));
    expect(started).toMatchObject({ data: { name: 'ship' } });
    const runId = String(started.data?.run);

    expect(await capture(() => workflowPublish(runId))).toMatchObject({ data: { publication: 'published' } });
    expect(git(knowledge, '--git-dir', origin, 'ls-tree', '-r', '--name-only', 'teamai-reports')).toContain(runId);
  });

  it('drives a user-scope run started there as the skill driver of that scope', async () => {
    const { project, user } = await installs();
    fs.writeFileSync(path.join(user.repo.localPath, 'workflows', 'review.yaml'), `schemaVersion: v1alpha1
name: review
description: Review the change
invoke: allow
steps:
  - id: review
    prompt: Review the change.
`);
    await syncScorersThenWorkflows(user);
    vi.spyOn(process, 'cwd').mockReturnValue(project.projectRoot ?? '');

    const started = await capture(() => workflowStart('review', { driver: 'skill' }));
    expect(started).toMatchObject({ data: { turn: { status: 'driving', actions: [{ kind: 'choose', about: 'host' }] } } });
    const turn = started.data?.turn;
    const runId = typeof turn === 'object' && turn !== null && 'run' in turn ? String(turn.run) : '';

    // A takeover, unlike the answer to the question, starts no runner process.
    expect(await capture(() => workflowNext(runId, { driver: 'skill', takeover: true }))).toMatchObject({ data: { turn: { run: runId, actions: [{ kind: 'choose', about: 'host' }] } } });
    expect(typeof await readRun(user, runId)).toBe('object');
  });

  it('keeps the project\'s own workflow of that name, and answers workflow_not_found for a name neither scope has', async () => {
    const { project } = await installs();
    fs.writeFileSync(path.join(project.repo.localPath, 'workflows', 'ship.yaml'), ship('Ship from the project'));
    await syncScorersThenWorkflows(project);

    expect(await capture(() => workflowStart('ship', { describe: true }))).toMatchObject({ data: { name: 'ship', description: 'Ship from the project' } });
    expect(await capture(() => workflowStart('nowhere', { describe: true }))).toMatchObject({ error: { code: 'workflow_not_found' } });
  });

  /** The cache file `name` syncs to `config`'s scope, which a test writes directly to corrupt. */
  function cacheFileOf(config: LocalConfig, name: string): string {
    const home = getDataHome(config);
    const dir = isSelfMode(config)
      ? path.join(home, 'workspaces', managedMcpWorkspaceId(getBusinessRoot(config)), 'workflows', 'cache')
      : path.join(home, 'workflows', 'cache');

    return path.join(dir, `${name}.json`);
  }

  it('answers workflow_not_found for a project cache file another process corrupted, without standing the user scope\'s version in', async () => {
    const { project } = await installs();
    fs.writeFileSync(path.join(project.repo.localPath, 'workflows', 'ship.yaml'), ship('Ship from the project'));
    await syncScorersThenWorkflows(project);
    expect(await capture(() => workflowStart('ship', { describe: true }))).toMatchObject({ data: { name: 'ship', description: 'Ship from the project' } });

    fs.writeFileSync(cacheFileOf(project, 'ship'), 'not json at all');

    expect(await capture(() => workflowStart('ship', { describe: true }))).toMatchObject({ error: { code: 'workflow_not_found' } });
    expect(await capture(() => workflowStart('ship', { driver: 'skill', describe: true }))).toMatchObject({ error: { code: 'workflow_not_found' } });
  });

  it('starts no run, in either scope, for a project cache file another process corrupted', async () => {
    const { project, user } = await installs();
    fs.writeFileSync(path.join(project.repo.localPath, 'workflows', 'ship.yaml'), ship('Ship from the project'));
    await syncScorersThenWorkflows(project);
    fs.writeFileSync(cacheFileOf(project, 'ship'), 'not json at all');

    expect(await capture(() => workflowStart('ship', {}))).toMatchObject({ error: { code: 'workflow_not_found' } });

    const runsIn = (config: LocalConfig): string[] => {
      try { return fs.readdirSync(runsDir(config)).sort(); } catch { return []; }
    };

    expect(runsIn(project)).toEqual([]);
    expect(runsIn(user)).toEqual([]);
  });
});

describe('workflow publish and resume --claim', () => {
  it('a skill call of a run this machine does not have answers run_not_found with the next the skill wire carries', async () => {
    state.config = testConfig();

    expect(await capture(() => workflowNext('r0123456789abcdef', { driver: 'skill' }))).toEqual({ error: expect.objectContaining({ code: 'run_not_found', next: null }) });
    expect(await capture(() => workflowNext('r0123456789abcdef', {}))).not.toMatchObject({ error: { next: null } });
  });

  it('publish answers with the refusal envelope and a failing exit code for a run this machine does not have', async () => {
    state.config = testConfig();

    expect(await capture(() => workflowPublish('r0123456789abcdef'))).toMatchObject({ error: { code: 'run_not_found' } });
    expect(process.exitCode).toBe(1);
  });

  it('refuses to publish a run while a skill driver\'s runner of it runs a step here, or was spawned a moment ago and has not started yet', async () => {
    const held = `schemaVersion: v1alpha1
name: held
description: One command that runs until stopped.
steps:
  - id: wait
    command: node wait.js
`;
    const stops: string[] = [];
    const made = await skillHarness({ held }, { runners: (runners) => ({ ...runners, command: () => untilStopped(() => { stops.push('wait'); }) }) });
    dirs.push(made.root);
    const started = await made.call({ kind: 'start', name: 'held', answers: { confirmed: false }, inputs: undefined });
    if (!('data' in started) || !('turn' in started.data)) throw new Error(JSON.stringify(started));
    const { run } = started.data.turn;
    await made.call({ kind: 'next', run, wait: true });
    state.config = made.config;
    vi.spyOn(process, 'cwd').mockReturnValue(made.work);

    expect(await capture(() => workflowPublish(run))).toMatchObject({ error: { code: 'driver_running', message: expect.stringContaining('"wait"') } });
    expect(stops).toEqual([]);

    // A runner that has not taken its lock yet runs the step all the same, once it starts.
    const late = await skillHarness({ held }, { runners: (runners) => ({ ...runners, spawn: async () => {} }) });
    dirs.push(late.root);
    const spawned = await late.call({ kind: 'start', name: 'held', answers: { confirmed: false }, inputs: undefined });
    if (!('data' in spawned) || !('turn' in spawned.data)) throw new Error(JSON.stringify(spawned));
    const spawnedRun = spawned.data.turn.run;
    state.config = late.config;
    vi.spyOn(process, 'cwd').mockReturnValue(late.work);
    expect(await capture(() => workflowPublish(spawnedRun))).toMatchObject({ error: { code: 'driver_running' } });

    // One spawned longer ago than a runner takes to start is gone, and its step runs nowhere.
    late.advance(60_000);
    expect(await capture(() => workflowPublish(spawnedRun))).not.toMatchObject({ error: { code: 'driver_running' } });
  });

  it('resume --claim answers with the claim refusal and runs nothing', async () => {
    const { config, runId } = await startBuild();
    state.config = { ...config, repo: { ...config.repo, kind: 'http' } };

    expect(await capture(() => workflowResume(runId, { claim: true }))).toMatchObject({ error: { code: 'unsupported_repo' } });
    expect(await readRun(config, runId)).toMatchObject({ steps: [{ id: 'one', status: 'pending' }] });
  });

  it('resume --claim answers driver_running and claims nothing while a local driver of the run is running', async () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'teamai-workflow-claim-')));
    dirs.push(root);
    const git = (cwd: string, ...args: string[]): string => execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf8' }).trim();
    const seed = path.join(root, 'seed');
    fs.mkdirSync(path.join(seed, 'workflows'), { recursive: true });
    fs.writeFileSync(path.join(seed, 'teamai.yaml'), 'team: acme\nrepo: https://github.com/acme/team.git\nprovider: github\n');
    fs.writeFileSync(path.join(seed, 'workflows', 'build.yaml'), 'schemaVersion: v1alpha1\nname: build\ndescription: One command.\nsteps:\n  - id: one\n    command: echo one\n');
    git(root, 'init', '-q', '-b', 'main', seed);
    git(seed, 'add', '-A');
    git(seed, 'commit', '-qm', 'team');
    const origin = path.join(root, 'team.git');
    git(root, 'clone', '-q', '--bare', seed, origin);
    const business = path.join(root, 'business.git');
    git(root, 'clone', '-q', '--bare', seed, business);
    const member = async (name: string): Promise<{ config: LocalConfig; checkout: string }> => {
      const clone = path.join(root, name, 'team-repo');
      const checkout = path.join(root, name, 'work');
      git(root, 'clone', '-q', origin, clone);
      git(root, 'clone', '-q', business, checkout);
      const config: LocalConfig = {
        repo: { localPath: clone, remote: origin, kind: 'git' }, username: name, scope: 'user', additionalRoles: [], dataHome: path.join(root, name, 'data'),
      };
      await syncScorersThenWorkflows(config);
      return { config, checkout };
    };
    const alice = await member('alice');
    const bob = await member('bob');
    const started = await startRun(alice.config, 'build', {}, { secrets: await knownSecrets(alice.config) });
    if ('error' in started) throw new Error(started.error.message);
    const runId = String(started.data.run);
    expect(await publishRun(alice.config, runId, { env: {}, checkout: alice.checkout })).toMatchObject({ ok: true });
    const published = git(root, '--git-dir', origin, 'rev-parse', 'teamai-reports');
    state.config = bob.config;
    vi.spyOn(process, 'cwd').mockReturnValue(bob.checkout);
    const lock = driverLockPath(bob.config, runId);
    expect(await acquireLock(lock)).toBe(true);
    try {
      expect(await capture(() => workflowResume(runId, { claim: true }))).toMatchObject({ error: { code: 'driver_running' } });
    } finally {
      await releaseLock(lock);
    }

    expect(await readRun(bob.config, runId)).toBe('missing');
    expect(git(root, '--git-dir', origin, 'rev-parse', 'teamai-reports')).toBe(published);
  });

});

describe('workflow resume follows the invoke of the run it continues', () => {
  const workflow = (name: string, invoke: string): string => `schemaVersion: v1alpha1
name: ${name}
description: One command.
invoke: ${invoke}
steps:
  - id: one
    command: node -e "process.exit(0)"
`;

  /** A run of each workflow, started from a terminal, and the config they are in. */
  async function runs(): Promise<{ config: LocalConfig; locked: string; gated: string; open: string }> {
    const config = testConfig();
    for (const [name, invoke] of [['locked', 'deny'], ['gated', 'ask'], ['open', 'allow']]) {
      fs.writeFileSync(path.join(config.repo.localPath, 'workflows', `${name}.yaml`), workflow(name, invoke));
    }
    await syncScorersThenWorkflows(config);
    const secrets = await knownSecrets(config);
    const [locked, gated, open] = await Promise.all(['locked', 'gated', 'open'].map(async (name) => {
      const started = await startRun(config, name, {}, { secrets });
      if ('error' in started) throw new Error(started.error.message);
      return String(started.data.run);
    }));
    state.config = config;
    vi.spyOn(process, 'cwd').mockReturnValue(config.projectRoot ?? '');
    return { config, locked: locked ?? '', gated: gated ?? '', open: open ?? '' };
  }

  it('refuses an agent session by the run\'s own definition before it changes the run, and lets an allowed or confirmed one drive it', async () => {
    const { config, locked, gated, open } = await runs();
    // The cache now allows what the run's definition denies: the run's own definition decides.
    fs.writeFileSync(path.join(config.repo.localPath, 'workflows', 'locked.yaml'), workflow('locked', 'allow'));
    await syncScorersThenWorkflows(config);
    vi.stubEnv('CLAUDE_CODE_SESSION_ID', 'session-a');

    expect(await capture(() => workflowResume(locked, {}))).toEqual({ error: {
      code: 'invoke_denied', message: expect.stringContaining(`The person can continue it from their own terminal with teamai workflow resume ${locked}.`),
    } });
    expect(await capture(() => workflowResume(gated, {}))).toEqual({ error: {
      code: 'confirm_needed', message: expect.stringContaining('Ask the person whether to continue gated; once they agree, run the same command with --confirmed.'),
    } });
    vi.stubEnv('TEAMAI_MODE', 'unattended');
    expect(await capture(() => workflowResume(gated, { confirmed: true }))).toMatchObject({ error: { code: 'unattended_denied' } });
    expect(await readRun(config, locked)).toMatchObject({ steps: [{ id: 'one', status: 'pending' }] });
    expect(await readRun(config, gated)).toMatchObject({ steps: [{ id: 'one', status: 'pending' }] });
    vi.stubEnv('TEAMAI_MODE', 'attended');
    expect(await capture(() => workflowResume(gated, { confirmed: true }))).toMatchObject({ data: { done: { outcome: 'succeeded' } } });
    expect(await capture(() => workflowResume(open, {}))).toMatchObject({ data: { done: { outcome: 'succeeded' } } });
  });

  it('lets the person\'s terminal resume a run of any workflow', async () => {
    const { locked, gated } = await runs();

    expect(await capture(() => workflowResume(locked, {}))).toMatchObject({ data: { done: { outcome: 'succeeded' } } });
    expect(await capture(() => workflowResume(gated, {}))).toMatchObject({ data: { done: { outcome: 'succeeded' } } });
  });

  it('lets the session that drives a run with the skill driver resume it with the local driver unchecked, and checks another session', async () => {
    const made = await skillHarness({ gated: workflow('gated', 'ask') }, { evidence: { kind: 'session', variable: 'CLAUDE_CODE_SESSION_ID' } });
    dirs.push(made.root);
    const started = await made.call({ kind: 'start', name: 'gated', answers: { confirmed: true }, inputs: undefined });
    if (!('data' in started) || !('turn' in started.data)) throw new Error(JSON.stringify(started));
    const { run } = started.data.turn;
    expect(await made.call({ kind: 'next', run, wait: true })).toMatchObject({ data: { turn: { status: 'done' } } });
    state.config = made.config;
    vi.spyOn(process, 'cwd').mockReturnValue(made.work);
    vi.stubEnv('TEAMAI_MODE', 'attended');

    vi.stubEnv('CLAUDE_CODE_SESSION_ID', 'session-b');
    expect(await capture(() => workflowResume(run, {}))).toMatchObject({ error: { code: 'confirm_needed' } });
    vi.stubEnv('CLAUDE_CODE_SESSION_ID', 'session-a');
    expect(await capture(() => workflowResume(run, {}))).toMatchObject({ data: { done: { outcome: 'succeeded' } } });
  });

  it('asks an agent session about the run\'s invoke: ask after the takeover its --confirmed answered, so one yes answers one question', async () => {
    const shared = sharedTeam({ gated: workflow('gated', 'ask') });
    const alice = await shared.install('alice');
    const started = await startRun(alice.config, 'gated', {}, { secrets: {} });
    if ('error' in started) throw new Error(started.error.message);
    const runId = String(started.data.run);
    expect(await publishRun(alice.config, runId, { env: {}, checkout: alice.checkout })).toMatchObject({ ok: true });
    expect(await resumeRun(alice.config, runId, { claim: false, checkout: alice.checkout })).toMatchObject({ ok: true });
    expect(await leaseNext(alice.config, runId, { kind: 'local', machine: 'alice', workspace: alice.checkout })).toMatchObject({ data: { lease: { step: 'one' } } });
    const bob = await shared.install('bob');
    state.config = bob.config;
    vi.spyOn(process, 'cwd').mockReturnValue(bob.checkout);
    vi.stubEnv('CLAUDE_CODE_SESSION_ID', 'session-b');
    vi.stubEnv('TEAMAI_MODE', 'attended');

    expect(await capture(() => workflowResume(runId, { claim: true }))).toMatchObject({ error: { code: 'owner_active' } });
    // The person agreed to the takeover: it lands, and the invoke question comes next.
    expect(await capture(() => workflowResume(runId, { claim: true, confirmed: true }))).toMatchObject({ error: { code: 'confirm_needed' } });
    expect(await readRun(bob.config, runId)).toMatchObject({ steps: [{ id: 'one', status: 'pending' }] });
    // The person agreed to continue it as well.
    expect(await capture(() => workflowResume(runId, { claim: true, confirmed: true }))).toMatchObject({ data: { done: { outcome: 'succeeded' } } });
  });

  it('checks a driver\'s next claim from an agent session as a resume, and names the resume that carries the person\'s yes, which a payload cannot', async () => {
    const { config, locked, gated, open } = await runs();
    const engine = await import('../workflow/engine.js');
    const next = vi.spyOn(engine, 'leaseNext').mockResolvedValue({ data: { wait: { reason: 'claimed' } } });
    const claim = { json: JSON.stringify({ driver, claim: true }) };
    vi.stubEnv('TEAMAI_MODE', 'attended');
    vi.stubEnv('CLAUDE_CODE_SESSION_ID', 'session-a');

    expect(await capture(() => workflowNext(locked, claim))).toEqual({ error: {
      code: 'invoke_denied', message: expect.stringContaining(`The person can continue it from their own terminal with teamai workflow resume ${locked}.`),
    } });
    expect(await capture(() => workflowNext(gated, claim))).toEqual({ error: {
      code: 'confirm_needed', message: expect.stringContaining(`Ask the person whether to continue gated; once they agree, run teamai workflow resume ${gated} --claim --confirmed.`),
    } });
    vi.stubEnv('TEAMAI_MODE', 'unattended');
    expect(await capture(() => workflowNext(gated, claim))).toMatchObject({ error: { code: 'unattended_denied' } });
    expect(next).not.toHaveBeenCalled();
    expect(await capture(() => workflowNext(open, claim))).toMatchObject({ data: { wait: { reason: 'claimed' } } });
    vi.stubEnv('CLAUDE_CODE_SESSION_ID', '');
    expect(await capture(() => workflowNext(locked, claim))).toMatchObject({ data: { wait: { reason: 'claimed' } } });
    expect(next.mock.calls.map(([, run, , options]) => [run, options?.claim])).toEqual([[open, true], [locked, true]]);
    expect(await readRun(config, locked)).toMatchObject({ steps: [{ id: 'one', status: 'pending' }] });
  });
});

const SHIP = `schemaVersion: v1alpha1
name: ship
description: Build it with a workflow of commands.
steps:
  - id: build
    scorers: [quality]
    workflow:
      steps:
        - id: compile
          command: node -e "process.exit(0)"
`;

const QUALITY = `---
labels:
  - { value: good, score: 1, description: Did the work }
  - { value: bad, score: 0, description: Did not }
passingScore: 1
samplingRate: 0
---
Judge the work.
`;

describe('workflow start --driver local scores the passes it settles', () => {
  async function shipTeam(): Promise<LocalConfig> {
    const config = testConfig();
    fs.writeFileSync(path.join(config.repo.localPath, 'workflows', 'ship.yaml'), SHIP);
    fs.mkdirSync(path.join(config.repo.localPath, 'scorers'), { recursive: true });
    fs.writeFileSync(path.join(config.repo.localPath, 'scorers', 'quality.md'), QUALITY);
    await syncScorersThenWorkflows(config);
    state.config = config;
    // The run works in a directory of its own, not the checkout the suite runs in, whose origin it would read, and
    // finds git, node and the system's own commands, not the AI tools of the machine the suite runs on, which picking a
    // judge would probe.
    const work = fs.mkdtempSync(path.join(os.tmpdir(), 'teamai-workflow-scored-'));
    dirs.push(work);
    vi.spyOn(process, 'cwd').mockReturnValue(work);
    const bin = path.join(work, 'bin');
    fs.mkdirSync(bin);
    fs.symlinkSync(execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim(), path.join(bin, 'git'));
    fs.symlinkSync(process.execPath, path.join(bin, 'node'));
    vi.stubEnv('PATH', [bin, '/usr/bin', '/bin'].join(path.delimiter));
    return config;
  }

  async function scoreRuns(config: LocalConfig) {
    const ids = fs.readdirSync(path.join(config.dataHome ?? '', 'workflows', 'runs')).flatMap((name) => /^(r[0-9a-f]+)\.json$/.exec(name)?.[1] ?? []);
    const runs = await Promise.all(ids.map((id) => readRun(config, id)));
    return runs.filter((item) => typeof item === 'object' && item.name === 'teamai-score');
  }

  it.each(['attended', 'unattended'])('starts one teamai-score run for a scored pass of an %s run, and drives it to its end before it answers', async (mode) => {
    const config = await shipTeam();
    vi.stubEnv('TEAMAI_MODE', mode);
    const said = vi.spyOn(log, 'info').mockImplementation(() => undefined);
    const warned = vi.spyOn(log, 'warn').mockImplementation(() => undefined);

    const started = await capture(() => workflowStart('ship', { driver: 'local' }));

    const run = z.object({ done: z.object({ run: z.string(), outcome: z.literal('succeeded') }) }).parse(started.data).done.run;
    const scoring = await scoreRuns(config);
    // Its command steps run the teamai on PATH, which this test's PATH does not hold, so only its start and its end are this test's.
    expect(scoring).toEqual([expect.objectContaining({ startedBy: 'cli', inputs: expect.objectContaining({ subject: `run:${run}:build:1`, demand: 'auto' }) })]);
    expect(scoring.map((item) => typeof item === 'object' && item.status)).not.toContain('running');
    expect([...said.mock.calls, ...warned.mock.calls].flat()).toContainEqual(expect.stringContaining(`run:${run}:build:1`));
  });
});

describe('a run remembers how workflow start --driver local started it', () => {
  /** Starts `name` from `yaml` with the local driver and `options`, and answers its run, the config and what stderr printed. */
  async function started(name: string, yaml: string, options: Parameters<typeof workflowStart>[1]): Promise<{ config: LocalConfig; runId: string; printed: string[] }> {
    const config = testConfig();
    fs.writeFileSync(path.join(config.repo.localPath, 'workflows', `${name}.yaml`), yaml);
    await syncScorersThenWorkflows(config);
    state.config = config;
    const work = fs.mkdtempSync(path.join(os.tmpdir(), 'teamai-workflow-launch-'));
    dirs.push(work);
    vi.spyOn(process, 'cwd').mockReturnValue(work);
    const printed: string[] = [];
    vi.spyOn(console, 'error').mockImplementation((...parts: unknown[]) => {
      printed.push(parts.map(String).join(' '));
    });
    const answer = await capture(() => workflowStart(name, { driver: 'local', ...options }));
    const done = answer.data?.done;
    const runId = typeof done === 'object' && done !== null && 'run' in done ? String(done.run) : '';
    if (runId === '') throw new Error(JSON.stringify(answer));
    return { config, runId, printed };
  }

  const review = `schemaVersion: v1alpha1
name: review
description: One prompt.
steps:
  - id: review
    prompt: Review this project.
`;

  it('runs a retried prompt step on the tools the start named, unless --tools on resume names another', async () => {
    const { config, runId } = await started('review', review, { tools: 'default=notatool' });
    expect(await readRun(config, runId)).toMatchObject({ steps: [{ id: 'review', status: 'failed', failure: { code: 'tool_unsupported', message: expect.stringContaining('"notatool"') } }] });

    expect(await capture(() => workflowRetry(runId, 'review'))).toMatchObject({ data: { resume: `teamai workflow resume ${runId}` } });
    expect(await capture(() => workflowResume(runId, {}))).toMatchObject({ data: { done: { outcome: 'failed' } } });
    expect(await readRun(config, runId)).toMatchObject({ steps: [{ id: 'review', pass: 2, status: 'failed', failure: { code: 'tool_unsupported', message: expect.stringContaining('"notatool"') } }] });

    await capture(() => workflowRetry(runId, 'review'));
    expect(await capture(() => workflowResume(runId, { tools: 'default=othertool' }))).toMatchObject({ data: { done: { outcome: 'failed' } } });
    expect(await readRun(config, runId)).toMatchObject({ steps: [{ id: 'review', pass: 3, failure: { message: expect.stringContaining('"othertool"') } }] });
  });

  const ship = `schemaVersion: v1alpha1
name: ship
description: Build, then ship once someone approves.
steps:
  - id: build
    command: node -e "require('fs').statSync('built')"
  - id: ship
    needs: [build]
    approve: { message: Ship it? }
    command: node -e "require('fs').writeFileSync('shipped', '')"
`;

  it('answers an approval a retried step reaches with --auto-approve from the start, until resume --no-auto-approve', async () => {
    const { runId } = await started('ship', ship, { autoApprove: true });
    const work = process.cwd();
    fs.writeFileSync(path.join(work, 'built'), '');

    await capture(() => workflowRetry(runId, 'build'));
    expect(await capture(() => workflowResume(runId, {}))).toMatchObject({ data: { done: { outcome: 'succeeded' } } });
    expect(fs.existsSync(path.join(work, 'shipped'))).toBe(true);

    // Nobody answers here, so without auto-approve the optional approval is answered no and ship never runs.
    const second = await started('ship', ship, { autoApprove: true });
    fs.writeFileSync(path.join(process.cwd(), 'built'), '');
    await capture(() => workflowRetry(second.runId, 'build'));
    expect(await capture(() => workflowResume(second.runId, { autoApprove: false }))).toMatchObject({ data: { done: { outcome: 'succeeded' } } });
    expect(await readRun(second.config, second.runId)).toMatchObject({ steps: [{ id: 'build', status: 'succeeded' }, { id: 'ship', status: 'skipped', answer: { choice: 'no' } }] });
    expect(fs.existsSync(path.join(process.cwd(), 'shipped'))).toBe(false);

    // The run remembers the no, over the member's workflows.auto_approve, until a resume says otherwise.
    second.config.workflows = { tools: {}, auto_approve: true };
    await capture(() => workflowRetry(second.runId, 'ship'));
    expect(await capture(() => workflowResume(second.runId, {}))).toMatchObject({ data: { done: { outcome: 'succeeded' } } });
    expect(await readRun(second.config, second.runId)).toMatchObject({ steps: [{ id: 'build' }, { id: 'ship', pass: 2, status: 'skipped', answer: { choice: 'no' } }] });
    expect(fs.existsSync(path.join(process.cwd(), 'shipped'))).toBe(false);
  });

  it('prints the steps a retry runs again besides the one it names', async () => {
    const { runId, printed } = await started('ship', ship, {});
    await capture(() => workflowRetry(runId, 'build'));
    expect(printed).toContainEqual(expect.stringContaining('Retrying build runs again: ship'));
  });

  const sealed = `schemaVersion: v1alpha1
name: sealed
description: A build that runs only on a sandbox.
steps:
  - id: build
    requires: { isolation: sandbox, strict: true }
    command: node -e "require('fs').statSync('built')"
`;

  it('keeps --sandbox for a resume on this install, so the resume the start prints works as printed', async () => {
    const { config, runId, printed } = await started('sealed', sealed, { sandbox: true });
    expect(printed).toContainEqual(expect.stringMatching(new RegExp(`continue it here with: teamai workflow resume ${runId}, or hand it to another machine with: teamai workflow publish ${runId}$`)));
    fs.writeFileSync(path.join(process.cwd(), 'built'), '');

    await capture(() => workflowRetry(runId, 'build'));
    expect(await capture(() => workflowResume(runId, {}))).toMatchObject({ data: { done: { outcome: 'succeeded' } } });
    expect(await readRun(config, runId)).toMatchObject({ driveOptions: { sandbox: true }, steps: [{ id: 'build', status: 'succeeded' }] });
  });

  it('names --sandbox when a copy of the run that does not remember it reaches a step that needs a sandbox', async () => {
    const { config, runId } = await started('sealed', sealed, { sandbox: true });
    // A claim installs the run without this install's flags, as here.
    const file = runFilePath(config, runId);
    const { driveOptions: _dropped, ...claimed } = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
    fs.writeFileSync(file, JSON.stringify(claimed));
    await capture(() => workflowRetry(runId, 'build'));

    expect(await capture(() => workflowResume(runId, {}))).toEqual({ error: { code: 'busy', message: expect.stringContaining('--sandbox') } });
  });
});

describe('benchmark run with a team benchmark workflow', () => {
  const RELAXED = `schemaVersion: v1alpha1
name: teamai-benchmark
description: Run a benchmark suite on any machine.
invoke: deny
inputs: { suite: string }
steps:
  - id: plan
    command: teamai benchmark plan "$SUITE"
    env: { SUITE: "{{ inputs.suite }}" }
    output: { definition: workflow, plan: json }
  - id: trials
    needs: [plan]
    workflow: { from: plan }
finally:
  - id: report
    command: teamai benchmark report
    output: { text: string, table: json }
outputs: { text: steps.report.outputs.text }
`;

  /**
   * A member who pulled a git team at its main, which the team remote has, with suite `fix`, whose task starts from the
   * project checkout's commit, the team's workflows/teamai-benchmark.yaml `workflow`, and `teamFiles` over those; benchmark
   * run runs in the checkout.
   */
  async function pulledTeam(workflow: string, teamFiles: Record<string, string> = {}): Promise<void> {
    const { git, recordDelivery } = await import('./helpers/delivered-checkout.js');
    const { syncTeamDefinitions } = await import('../benchmark/suite-cache.js');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'teamai-benchmark-run-'));
    dirs.push(root);
    const commit = (repo: string, files: Record<string, string>): string => {
      for (const [file, text] of Object.entries(files)) {
        fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
        fs.writeFileSync(path.join(repo, file), text);
      }
      git(repo, 'add', '-A');
      git(repo, 'commit', '-qm', 'commit');
      return git(repo, 'rev-parse', 'HEAD');
    };
    const [repo, project] = [path.join(root, 'team'), path.join(root, 'project')];
    for (const dir of [repo, project]) git(root, 'init', '-q', '-b', 'main', dir);
    const startingCommit = commit(project, { 'test.js': 'process.exit(1);\n' });
    const pulled = commit(repo, {
      'teamai.yaml': 'team: acme\nrepo: https://github.com/acme/team.git\nprovider: git\n',
      'benchmarks/fix/suite.yaml': 'schemaVersion: v1alpha1\nname: fix\nrepo: https://github.com/fixture/app.git\ndefaults:\n  tool: claude\narms:\n  - name: claude\nrepetitions: 1\ntimeout: 10m\n',
      'benchmarks/fix/tasks/fix.yaml': `schemaVersion: v1alpha1\ntitle: Fix it\nprompt: Fix.\nstartingCommit: ${startingCommit}\ncheck: { run: node test.js, protect: [test.js] }\n`,
      'workflows/teamai-benchmark.yaml': workflow,
      ...teamFiles,
    });
    git(repo, 'update-ref', 'refs/remotes/origin/main', pulled);
    const config: LocalConfig = {
      repo: { localPath: repo, remote: 'https://github.com/acme/team.git', kind: 'git' },
      username: 'tester', scope: 'project', additionalRoles: [], projectRoot: project, dataHome: path.join(root, 'data'), usageReportEnabled: false,
    };
    await recordDelivery(config, { rev: pulled.slice(0, 7), targets: ['claude'] });
    await syncTeamDefinitions(config);
    await syncScorersThenWorkflows(config);
    state.config = config;
    vi.spyOn(process, 'cwd').mockReturnValue(project);
  }

  it.each([
    {
      takes: 'no input suite', workflow: RELAXED.replace('inputs: { suite: string }', 'inputs: { name: string }').replaceAll('inputs.suite', 'inputs.name'), memberAliases: false,
      message: 'The team\'s workflows/teamai-benchmark.yaml replaces teamai\'s benchmark workflow and takes no input suite, so teamai benchmark run cannot give it the suite. Add inputs: { suite: string } to it, or remove it to run teamai\'s default.',
    },
    {
      takes: 'no input aliases, under --member-aliases', workflow: RELAXED, memberAliases: true,
      message: 'The team\'s workflows/teamai-benchmark.yaml replaces teamai\'s benchmark workflow and takes no input aliases, so teamai benchmark run cannot give it --member-aliases. Add aliases: string to its inputs and pass it to teamai benchmark plan --aliases, or run without --member-aliases.',
    },
  ])('is refused, leaving no run, when the team workflow takes $takes', async ({ workflow, memberAliases, message }) => {
    await pulledTeam(workflow);
    const config = state.config;
    if (config === undefined) throw new Error('no member');

    const answer = await capture(() => benchmarkRun('fix', { memberAliases }));

    expect(answer).toEqual({ error: { code: 'invalid_inputs', message } });
    expect(fs.existsSync(runsDir(config)) ? fs.readdirSync(runsDir(config)) : []).toEqual([]);
  });

  const marked = (name: string, inputs: string): string => `schemaVersion: v1alpha1\nname: ${name}\ndescription: One command.\ninvoke: deny\ninputs: ${inputs}\nsteps:\n  - id: mark\n    command: echo marked\n`;

  it.each([
    { command: 'benchmark run', start: () => benchmarkRun('fix', {}) },
    { command: 'self-improvement run', start: () => selfImprovementRun('quality', { suite: 'fix' }) },
  ])('$command inside a command step drives its run in the step\'s process on the local driver, whatever workflows.driver names', async ({ start }) => {
    await pulledTeam(marked('teamai-benchmark', '{ suite: string }'), {
      'teamai.yaml': 'team: acme\nrepo: https://github.com/acme/team.git\nprovider: git\nworkflows: { driver: acme-sandbox }\n',
      'workflows/teamai-self-improvement.yaml': marked('teamai-self-improvement', '{ scorer: string, suite: string }'),
    });
    const config = state.config;
    if (config === undefined) throw new Error('no member');
    vi.stubEnv('TEAMAI_WORKFLOW_ATTEMPT', 'r0123456789abcdef/a0123456789');
    vi.stubEnv('TEAMAI_WORKFLOW_STEP_COMMAND', 'r0123456789abcdef/a0123456789');

    const answer = await capture(start);

    expect(answer).toMatchObject({ data: { done: { outcome: 'succeeded' } } });
    const run = await readRun(config, z.object({ run: z.string() }).parse(answer.data?.done).run);
    expect(run).toMatchObject({ status: 'succeeded', startedBy: 'cli' });
    expect(run).not.toHaveProperty('awaits');
  });

  it.each([
    { command: 'benchmark run --driver none', driver: 'none', start: () => benchmarkRun('fix', { driver: 'none' }) },
    { command: 'self-improvement run --driver skill', driver: 'skill', start: () => selfImprovementRun('quality', { suite: 'fix', driver: 'skill' }) },
  ])('refuses the $command inside a command step, whose run the step\'s process drives on the local driver', async ({ driver: asked, start }) => {
    await pulledTeam(marked('teamai-benchmark', '{ suite: string }'), {
      'workflows/teamai-self-improvement.yaml': marked('teamai-self-improvement', '{ scorer: string, suite: string }'),
    });
    const config = state.config;
    if (config === undefined) throw new Error('no member');
    vi.stubEnv('TEAMAI_WORKFLOW_ATTEMPT', 'r0123456789abcdef/a0123456789');
    vi.stubEnv('TEAMAI_WORKFLOW_STEP_COMMAND', 'r0123456789abcdef/a0123456789');

    expect(await capture(start)).toEqual({ error: { code: 'nested_workflow', message: `This command runs inside a command step of workflow attempt r0123456789abcdef/a0123456789, where its run is part of the step and the local driver drives it in the step's process, so --driver ${asked} does not apply there. Leave --driver out or pass --driver local; to start it on another driver, run it outside the step.` } });
    expect(fs.existsSync(runsDir(config)) ? fs.readdirSync(runsDir(config)) : []).toEqual([]);
  });

  it('refuses the self-improvement run that a command step of a run started from a step\'s command starts, as nested_workflow', async () => {
    // A team's teamai-self-improvement whose command step would run teamai self-improvement run itself: what that
    // step's process carries is what decides it.
    const reportsMarkers = `schemaVersion: v1alpha1
name: teamai-self-improvement
description: Runs itself again.
invoke: deny
inputs: { scorer: string, suite: string }
steps:
  - id: again
    command: |
      node -e "process.stdout.write(JSON.stringify({ attempt: process.env.TEAMAI_WORKFLOW_ATTEMPT ?? '', step: process.env.TEAMAI_WORKFLOW_STEP_COMMAND ?? '' }))"
    output: { attempt: string, step: string }
outputs:
  attempt: steps.again.outputs.attempt
  step: steps.again.outputs.step
`;
    await pulledTeam(marked('teamai-benchmark', '{ suite: string }'), { 'workflows/teamai-self-improvement.yaml': reportsMarkers });
    vi.stubEnv('TEAMAI_WORKFLOW_ATTEMPT', 'r0123456789abcdef/a0123456789');
    vi.stubEnv('TEAMAI_WORKFLOW_STEP_COMMAND', 'r0123456789abcdef/a0123456789');
    const outer = await capture(() => selfImprovementRun('quality', { suite: 'fix' }));
    expect(outer).toMatchObject({ data: { done: { outcome: 'succeeded' } } });
    const inner = z.object({ done: z.object({ outcome: z.literal('succeeded'), outputs: z.object({ attempt: z.string().min(1), step: z.string() }) }) }).parse(outer.data).done.outputs;

    vi.stubEnv('TEAMAI_WORKFLOW_ATTEMPT', inner.attempt);
    vi.stubEnv('TEAMAI_WORKFLOW_STEP_COMMAND', inner.step === '' ? undefined : inner.step);

    expect(await capture(() => selfImprovementRun('quality', { suite: 'fix' }))).toMatchObject({ error: { code: 'nested_workflow' } });
  });

  it.each([
    { command: 'benchmark run', start: () => benchmarkRun('fix', {}) },
    { command: 'self-improvement run', start: () => selfImprovementRun('quality', { suite: 'fix' }) },
  ])('refuses the $command that a prompt step\'s tool with no session variable runs, as nested_workflow', async ({ start }) => {
    await pulledTeam(marked('teamai-benchmark', '{ suite: string }'), {
      'workflows/teamai-self-improvement.yaml': marked('teamai-self-improvement', '{ scorer: string, suite: string }'),
    });
    const config = state.config;
    if (config === undefined) throw new Error('no member');
    vi.stubEnv('TEAMAI_WORKFLOW_ATTEMPT', 'r0123456789abcdef/a0123456789');

    expect(await capture(start)).toMatchObject({ error: { code: 'nested_workflow' } });
    expect(fs.existsSync(runsDir(config)) ? fs.readdirSync(runsDir(config)) : []).toEqual([]);
  });
});

describe('workflow cancel of a run with finally steps', () => {
  async function startTidied(): Promise<{ config: LocalConfig; runId: string }> {
    const config = testConfig();
    state.config = config;
    fs.writeFileSync(path.join(config.repo.localPath, 'workflows', 'tidied.yaml'), `schemaVersion: v1alpha1
name: tidied
description: Work, then tidy whatever happened.
steps:
  - id: work
    command: node work.js
finally:
  - id: tidy
    command: node tidy.js
`);
    await syncScorersThenWorkflows(config);
    const started = await startRun(config, 'tidied', {}, { secrets: await knownSecrets(config) });
    if ('error' in started) throw new Error(started.error.message);
    return { config, runId: String(started.data.run) };
  }

  const script = { kind: 'ci-script', machine: 'runner', workspace: '/ci' };

  it.each([
    { by: 'whose local driver on this machine stopped', driver: driverIdentity('local', process.cwd()) },
    { by: 'that no driver took', driver: undefined },
  ])('ends a run $by at once, and names each finally step no driver ran', async ({ driver: leasing }) => {
    const { config, runId } = await startTidied();
    // As the local driver leases: under the run's driver lock, which it lets go as it stops.
    if (leasing) expect(await takeRunLock(config, RunIdSchema.parse(runId), (lock) => leaseNext(config, runId, leasing, { drivesUnder: lock }), { waitMs: 0 })).toMatchObject({ value: { data: { lease: { step: 'work' } } } });

    expect(await capture(() => workflowCancel(runId))).toMatchObject({ data: { cancelled: { steps: expect.arrayContaining(['tidy']) }, run: { status: 'cancelled' } } });

    expect(await capture(() => workflowNext(runId, { json: JSON.stringify({ driver: script }) }))).toMatchObject({ data: { done: {
      outcome: 'cancelled',
      finally: [{ id: 'tidy', outcome: 'cancelled', failure: { code: 'cancelled', message: `Not run: no driver was driving run ${runId} when teamai workflow cancel ended it` } }],
    } } });
  });

  it.each([
    { by: 'another driver', driver: script },
    // workflow next --json takes any kind, and the guide's own example calls its driver local.
    { by: 'a driver of its own that calls itself local on this machine', driver: driverIdentity('local', '/ci') },
  ])('leaves the finally steps of a run $by drives to that driver, which runs them on its next lease', async ({ driver: leasing }) => {
    const { config, runId } = await startTidied();
    expect(await leaseNext(config, runId, leasing)).toMatchObject({ data: { lease: { step: 'work' } } });

    expect(await capture(() => workflowCancel(runId))).toMatchObject({ data: { run: { status: 'running', finalizing: { outcome: 'cancelled' } } } });

    expect(await capture(() => workflowNext(runId, { json: JSON.stringify({ driver: leasing }) }))).toMatchObject({ data: { lease: { step: 'tidy' } } });
  });

  it('leaves the finally steps to the driver that holds the lease when a local driver here only waited on it', async () => {
    const { config, runId } = await startTidied();
    const own = driverIdentity('local', '/ci');
    expect(await leaseNext(config, runId, own)).toMatchObject({ data: { lease: { step: 'work' } } });
    // A local driver resumed here while that lease is open is told to wait, and stops.
    expect(await takeRunLock(config, RunIdSchema.parse(runId), (lock) => leaseNext(config, runId, driverIdentity('local', process.cwd()), { drivesUnder: lock }), { waitMs: 0 })).toMatchObject({ value: { data: { wait: {} } } });

    expect(await capture(() => workflowCancel(runId))).toMatchObject({ data: { run: { status: 'running', finalizing: { outcome: 'cancelled' } } } });

    expect(await capture(() => workflowNext(runId, { json: JSON.stringify({ driver: own }) }))).toMatchObject({ data: { lease: { step: 'tidy' } } });
  });
});

describe('workflow cancel of a run whose step started a run of its own', () => {
  it('ends that run when the run whose step it was had already settled', async () => {
    const config = testConfig();
    state.config = config;
    fs.writeFileSync(path.join(config.repo.localPath, 'workflows', 'build.yaml'), 'schemaVersion: v1alpha1\nname: build\ndescription: Builds.\nsteps:\n  - id: work\n    command: node work.js\n');
    await syncScorersThenWorkflows(config);
    const secrets = await knownSecrets(config);
    const outer = await startRun(config, 'build', {}, { secrets });
    if ('error' in outer) throw new Error(outer.error.message);
    const outerId = String(outer.data.run);
    const leased = z.object({ data: z.object({ lease: z.object({ attempt: AttemptIdSchema }) }) }).parse(await leaseNext(config, outerId, { kind: 'ci-script', machine: 'runner', workspace: '/ci' }));
    const partOf = { run: RunIdSchema.parse(outerId), attempt: leased.data.lease.attempt };
    fs.mkdirSync(attemptDir(config, partOf.run, partOf.attempt), { recursive: true });
    const inner = await startRun(config, 'build', {}, { secrets, partOf });
    if ('error' in inner) throw new Error(inner.error.message);
    // Settled where nothing ended the run part of its step, as the outer run's own next does once its driver was killed.
    await cancelRun(config, outerId, secrets);

    await capture(() => workflowCancel(outerId));

    expect(await readRun(config, String(inner.data.run))).toMatchObject({ status: 'cancelled' });
  });
});
