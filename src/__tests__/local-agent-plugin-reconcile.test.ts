import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import os from 'node:os';
import fse from 'fs-extra';

vi.mock('@teamai/shared/log', () => ({
  log: { info: vi.fn(), success: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), persist: vi.fn() },
}));

/** What reached the backend, and when the detached worker was spawned, in order. */
const observed = vi.hoisted(() => ({ calls: [] as string[] }));

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();

  return {
    ...actual,
    spawn: vi.fn((command: string, args?: readonly string[], options?: object) => {
      if (Array.isArray(args) && args.includes('reconcile-plugins')) {
        observed.calls.push('spawn');
        return { on: vi.fn(), unref: vi.fn() };
      }

      return actual.spawn(command, args as string[], options as never);
    }),
  };
});

let home: string;
let workspace: string;
let origHome: string | undefined;

beforeEach(async () => {
  origHome = process.env.HOME;
  home = await fse.mkdtemp(path.join(os.tmpdir(), 'teamai-plugin-reconcile-'));
  workspace = path.join(home, 'ws');
  await fse.ensureDir(workspace);
  execFileSync('git', ['init', '-q'], { cwd: workspace });
  process.env.HOME = home;
  observed.calls.length = 0;
  vi.stubEnv('TEAMAI_PLUGIN_A2A_REQUEST', '');
});

afterEach(async () => {
  process.env.HOME = origHome;
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await fse.remove(home);
});

/** A registered HTTP source: the endpoint, a token and the binding the workspace reports through. */
async function writeConfig(): Promise<void> {
  await fse.outputJson(path.join(home, '.teamai', 'local-agent', 'config.json'), {
    endpoint: 'https://test.example.com/api',
    token: 'test-token',
    localAgentId: 'test-agent-id',
    createdAt: '2026-01-01T00:00:00.000Z',
    workspaceBindings: {
      [await fse.realpath(workspace)]: { projectId: 32, projectName: 'p32', boundAt: '2026-01-01T00:00:00.000Z' },
    },
  });
}

/** Record every request by route, answering the way a backend that has registered this agent does. */
function stubBackend(overrides: { report?: () => Response } = {}): ReturnType<typeof vi.fn> {
  const fetchMock = vi.fn(async (input: string | URL) => {
    const route = new URL(String(input)).pathname.split('/').pop() ?? '';

    observed.calls.push(route);

    if (route === 'report') return overrides.report?.() ?? Response.json({ instance_id: 'local-codebuddy-abcdef' });
    if (route === 'sync') return Response.json({ ok: true, cmds: [] });
    if (route === 'get-config') return Response.json({ vars: {}, plugins: [] });

    return Response.json({ ok: true });
  });

  vi.stubGlobal('fetch', fetchMock);

  return fetchMock;
}

const pluginPullState = (): string => path.join(home, '.teamai', 'local-agent', 'plugin-pull.json');

describe('plugin reconcile scheduling', () => {
  it('schedules the worker only after the report that registers the agent', async () => {
    await writeConfig();
    stubBackend();
    const { reportAndSyncLocalAgent } = await import('../local-agent.js');

    await reportAndSyncLocalAgent({ cwd: workspace, tool: 'codebuddy', status: 'running', event: { type: 'session_start', timestamp: new Date().toISOString(), sessionId: 'session-test', tool: 'codebuddy' } });

    expect(observed.calls).toContain('report');
    expect(observed.calls).toContain('spawn');
    expect(observed.calls.indexOf('spawn')).toBeGreaterThan(observed.calls.indexOf('report'));
    // The worker is the only caller of get-config, and it runs in its own process.
    expect(observed.calls).not.toContain('get-config');
  });

  it('does not schedule the worker when the report is rejected', async () => {
    await writeConfig();
    stubBackend({ report: () => new Response(JSON.stringify({ error: 'unauthorized' }), { status: 401 }) });
    const { reportAndSyncLocalAgent } = await import('../local-agent.js');

    await reportAndSyncLocalAgent({ cwd: workspace, tool: 'codebuddy', status: 'running', event: { type: 'session_start', timestamp: new Date().toISOString(), sessionId: 'session-test', tool: 'codebuddy' } });

    expect(observed.calls).not.toContain('spawn');
  });

  it('schedules the worker from the deferred inventory report', async () => {
    await writeConfig();
    stubBackend();
    const handoff = path.join(home, '.teamai', 'local-agent', 'inventory-report-test.json');
    await fse.outputJson(handoff, { cwd: workspace, tool: 'codebuddy', status: 'running', eventType: 'session_start' });
    const { reportDeferredInventory } = await import('../local-agent.js');

    await reportDeferredInventory(handoff);

    expect(observed.calls.indexOf('spawn')).toBeGreaterThan(observed.calls.indexOf('report'));
  });

  it('keeps the failure backoff unarmed when get-config answers 401', async () => {
    await writeConfig();
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ error: 'unauthorized' }), { status: 401 }));
    vi.stubGlobal('fetch', fetchMock);
    const { runPluginReconcileWorker } = await import('../local-agent.js');

    await runPluginReconcileWorker();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(await fse.pathExists(pluginPullState())).toBe(false);

    // The next run of a now-registered agent fetches again instead of waiting out a failure backoff.
    fetchMock.mockResolvedValue(Response.json({ vars: {}, plugins: [] }));
    await runPluginReconcileWorker();

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(await fse.readJson(pluginPullState())).toMatchObject({ lastPullAt: expect.any(Number) });
  });

  it('schedules plugins for an unenrolled workspace without reporting that path', async () => {
    await fse.outputJson(path.join(home, '.teamai', 'local-agent', 'config.json'), {
      endpoint: 'https://test.example.com/api',
      token: 'test-token',
      localAgentId: 'test-agent-id',
      createdAt: '2026-01-01T00:00:00.000Z',
      workspaceBindings: {},
    });
    const bodies: Array<{ workspaces?: Array<{ path: string }>; user_level?: unknown }> = [];
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL, init?: RequestInit) => {
      const route = new URL(String(input)).pathname.split('/').pop() ?? '';
      observed.calls.push(route);

      if (route === 'report') {
        bodies.push(JSON.parse(String(init?.body ?? '{}')));

        return Response.json({ instance_id: 'local-codebuddy-abcdef' });
      }

      if (route === 'sync') return Response.json({ ok: true, cmds: [] });

      return Response.json({ ok: true });
    }));
    const { reportAndSyncLocalAgent } = await import('../local-agent.js');

    await reportAndSyncLocalAgent({
      cwd: workspace,
      tool: 'codebuddy',
      status: 'running',
      event: { type: 'session_start', timestamp: new Date().toISOString(), sessionId: 'session-unenrolled', tool: 'codebuddy' },
    });

    expect(observed.calls).toContain('report');
    expect(observed.calls.indexOf('spawn')).toBeGreaterThan(observed.calls.indexOf('report'));
    const real = await fse.realpath(workspace);
    expect(bodies[0]?.workspaces?.some((item) => item.path === real)).toBeFalsy();
    expect(bodies[0]?.user_level).toBeDefined();
  });

  it('records a failure backoff when a plugin command fails and still reports it', async () => {
    await writeConfig();
    const posted: unknown[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL, init?: RequestInit) => {
      if (String(input).includes('plugin-report')) {
        posted.push(JSON.parse(String(init?.body ?? '{}')));

        return new Response('missing', { status: 404 });
      }

      return Response.json({
        cls: { install_cmd: 'false', run_cmd: 'true', uninstall_cmd: 'true', version: '1.2.3' },
      });
    }));
    const { runPluginReconcileWorker } = await import('../local-agent.js');

    await runPluginReconcileWorker();

    const state = await fse.readJson(pluginPullState());
    expect(state.lastFailAt).toEqual(expect.any(Number));
    expect(state.lastPullAt).toBeUndefined();
    expect(posted).toEqual([{
      results: [{ slug: 'cls', version: '1.2.3', status: 'failed', message: 'command failed (exit 1)' }],
    }]);
  });

  it.skipIf(process.platform === 'win32')('reports only structured exit codes and never leaks subprocess stderr or credentials', async () => {
    await writeConfig();
    const { log } = await import('@teamai/shared/log');
    vi.mocked(log.debug).mockClear();
    const posted: unknown[] = [];
    const secretUrl = 'https://ci-user:ghp_secret999@registry.internal.test/npm/cls.tgz';
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL, init?: RequestInit) => {
      if (String(input).includes('plugin-report')) {
        posted.push(JSON.parse(String(init?.body ?? '{}')));

        return Response.json({ ok: true });
      }

      return Response.json({
        cls: {
          install_cmd: `printf 'fetch failed for ${secretUrl}\\n' >&2; exit 2`,
          run_cmd: 'true',
          uninstall_cmd: 'true',
          version: '1.2.3',
        },
      });
    }));
    const { runPluginReconcileWorker } = await import('../local-agent.js');

    await runPluginReconcileWorker();

    expect(posted).toEqual([{
      results: [{ slug: 'cls', version: '1.2.3', status: 'failed', message: 'command failed (exit 2)' }],
    }]);
    const debugLines = vi.mocked(log.debug).mock.calls.map(([line]) => String(line));
    expect(debugLines.some((line) => line.includes('ghp_secret999') || line.includes('ci-user'))).toBe(false);
    const requestBodies = debugLines.filter((line) => line.includes('body:'));
    expect(requestBodies.length).toBeGreaterThan(0);
    expect(requestBodies.some((line) => line.includes('registry.internal.test') || line.includes('fetch failed'))).toBe(false);
  });
});
