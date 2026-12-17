import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import YAML from 'yaml';

vi.mock('@teamai/shared/log', () => ({
  log: { info: vi.fn(), success: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), dim: vi.fn() },
}));

const { showStats } = await import('../stats.js');
const { resolveAnchors } = await import('../utils/git.js');
const { resolvePartitionDir } = await import('../utils/partition.js');
const { resolveConfigForDir } = await import('../config.js');
const { appendUsageEvent } = await import('../usage-tracker.js');

const GIT_ENV = {
  GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t.co', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t.co',
};

function git(args: string[], cwd: string): void {
  execFileSync('git', args, { cwd, stdio: 'ignore', env: { ...process.env, ...GIT_ENV } });
}

describe('stats with a reported skill that has no lastUsed', () => {
  let testRoot: string;
  let originalHome: string | undefined;

  beforeEach(() => {
    testRoot = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'teamai-stats-last-used-')));
    originalHome = process.env.HOME;
    process.env.HOME = path.join(testRoot, 'home');
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (originalHome === undefined) delete process.env.HOME;
    else process.env.HOME = originalHome;
    fs.rmSync(testRoot, { recursive: true, force: true });
  });

  /** A self-mode scope whose reports branch holds a stats file a hand edit left without lastUsed. */
  async function setUp(): Promise<string> {
    const businessRoot = path.join(testRoot, 'business');
    const remote = path.join(testRoot, 'remote.git');
    fs.mkdirSync(path.join(businessRoot, '.teamai', 'learnings'), { recursive: true });
    fs.writeFileSync(path.join(businessRoot, '.teamai', 'learnings', '.gitkeep'), '');
    git(['init', '-q', '--bare', remote], testRoot);
    git(['init', '-q', '-b', 'main'], businessRoot);
    git(['add', '-A'], businessRoot);
    git(['commit', '-q', '-m', 'init'], businessRoot);
    git(['remote', 'add', 'origin', remote], businessRoot);
    git(['push', '-q', '-u', 'origin', 'main'], businessRoot);

    // The reports branch on origin, with a stats file a hand edit left without lastUsed.
    const seed = path.join(testRoot, 'reports-seed');
    git(['init', '-q', '-b', 'teamai-reports', seed], testRoot);
    fs.mkdirSync(path.join(seed, 'stats'), { recursive: true });
    fs.writeFileSync(path.join(seed, 'stats', 'test.yaml'), YAML.stringify({
      username: 'test',
      updatedAt: '2026-09-20T11:00:00.000Z',
      skills: { 'code-review': { count: 4 } },
    }));
    git(['add', '-A'], seed);
    git(['commit', '-q', '-m', 'reports'], seed);
    git(['remote', 'add', 'origin', remote], seed);
    git(['push', '-q', 'origin', 'teamai-reports'], seed);

    const anchors = await resolveAnchors(businessRoot);
    if (!anchors) throw new Error('expected the business repo to have git anchors');
    const partition = await resolvePartitionDir(anchors.repoAnchor);
    fs.mkdirSync(partition, { recursive: true });
    fs.writeFileSync(path.join(partition, 'config.yaml'), [
      'repo:',
      `  localPath: ${path.join(businessRoot, '.teamai')}`,
      `  remote: ${remote}`,
      '  kind: self',
      `  businessRepoRoot: ${businessRoot}`,
      'username: test',
      'scope: project',
      `projectRoot: ${businessRoot}`,
      'additionalRoles: []',
      '',
    ].join('\n'));

    return businessRoot;
  }

  async function statsOutput(businessRoot: string): Promise<string> {
    const out: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line) => { out.push(String(line)); });
    const cwd = process.cwd();
    process.chdir(businessRoot);
    try {
      await showStats();
    } finally {
      process.chdir(cwd);
    }

    return out.join('\n');
  }

  it('prints the skill instead of throwing', async () => {
    const businessRoot = await setUp();

    expect(await statsOutput(businessRoot)).toMatch(/code-review\s+4 uses\s+last: unknown/);
  });

  it('dates the skill by a local use', async () => {
    const businessRoot = await setUp();
    const config = await resolveConfigForDir(businessRoot);
    if (!config) throw new Error('expected the scope config');
    await appendUsageEvent({ skill: 'code-review', timestamp: new Date().toISOString(), tool: 'claude' }, config);

    expect(await statsOutput(businessRoot)).toMatch(/code-review\s+5 uses\s+last: just now/);
  });
});
