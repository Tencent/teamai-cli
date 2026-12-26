import { describe, it, expect, vi, beforeEach, afterEach, type MockInstance } from 'vitest';
import path from 'node:path';
import os from 'node:os';
import fse from 'fs-extra';
import YAML from 'yaml';

// Mock external dependencies before importing modules
vi.mock('../config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../config.js')>()),
  requireInit: vi.fn(),
  detectProjectConfig: vi.fn().mockResolvedValue(null),
}));

vi.mock('../utils/git.js', () => ({
  pullRepo: vi.fn().mockResolvedValue('Already up to date.'),
  isDedicatedRepoRoot: vi.fn().mockResolvedValue(true),
}));

const reportsMocks = vi.hoisted(() => ({
  readableReportsWorktree: vi.fn(),
}));
vi.mock('../utils/reports-branch.js', () => ({
  readableReportsWorktree: (...args: unknown[]) => reportsMocks.readableReportsWorktree(...args),
}));

vi.mock('@teamai/shared/log', () => ({
  log: {
    info: vi.fn(),
    success: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
    dim: vi.fn(),
  },
  spinner: vi.fn(() => ({
    start: vi.fn().mockReturnThis(),
    succeed: vi.fn().mockReturnThis(),
    fail: vi.fn().mockReturnThis(),
    warn: vi.fn().mockReturnThis(),
    info: vi.fn().mockReturnThis(),
  })),
}));

import { getMemberConfig, listMembers, memberReadRoots, mergeMemberConfig, readMemberConfig } from '../members.js';
import { requireInit } from '../config.js';
import { pullRepo } from '../utils/git.js';
import { log } from '@teamai/shared/log';

function mockRequireInit(tmpDir: string, username = 'alice') {
  vi.mocked(requireInit).mockResolvedValue({
    localConfig: {
      repo: { localPath: tmpDir, remote: 'https://git.woa.com/team/repo.git' },
      username,
      updatePolicy: 'auto',
additionalRoles: [],
scope: 'user',
    },
    teamConfig: {
      team: 'test',
      description: '',
      repo: 'https://git.woa.com/team/repo.git',
      provider: 'tgit' as const,
      reviewers: [],
      sharing: { skills: {}, rules: { enforced: [] }, docs: { localDir: '' }, env: { injectShellProfile: true } },
      toolPaths: {},
    },
  });
}

describe('getMemberConfig', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await fse.mkdtemp(path.join(os.tmpdir(), 'teamai-test-'));
    await fse.ensureDir(path.join(tmpDir, 'members'));
  });

  afterEach(async () => {
    await fse.remove(tmpDir);
  });

  it('should return null for non-existent member', async () => {
    const result = await getMemberConfig(tmpDir, 'nobody');
    expect(result).toBeNull();
  });

  it('should parse a valid member YAML', async () => {
    const memberData = {
      username: 'alice',
      displayName: 'Alice Chen',
      registeredAt: '2025-01-01T00:00:00.000Z',
    };
    await fse.writeFile(
      path.join(tmpDir, 'members', 'alice.yaml'),
      YAML.stringify(memberData),
    );

    const result = await getMemberConfig(tmpDir, 'alice');
    expect(result).toEqual(memberData);
  });

  it('should default displayName to empty string when omitted', async () => {
    await fse.writeFile(
      path.join(tmpDir, 'members', 'minimal.yaml'),
      YAML.stringify({
        username: 'minimal',
        registeredAt: '2025-01-01T00:00:00.000Z',
      }),
    );

    const result = await getMemberConfig(tmpDir, 'minimal');
    expect(result).not.toBeNull();
    expect(result!.displayName).toBe('');
  });

  it('should parse role field from member config', async () => {
    const legacyData = {
      username: 'bob',
      displayName: 'Bob Li',
      registeredAt: '2025-01-01T00:00:00.000Z',
      role: 'write',
    };
    await fse.writeFile(
      path.join(tmpDir, 'members', 'bob.yaml'),
      YAML.stringify(legacyData),
    );

    const result = await getMemberConfig(tmpDir, 'bob');
    expect(result).not.toBeNull();
    expect(result!.username).toBe('bob');
    expect(result!.displayName).toBe('Bob Li');
    // role field should now be parsed
    expect(result!.role).toBe('write');
  });

  it('should return null for invalid YAML content', async () => {
    await fse.writeFile(
      path.join(tmpDir, 'members', 'bad.yaml'),
      '{{invalid yaml: [',
    );

    const result = await getMemberConfig(tmpDir, 'bad');
    expect(result).toBeNull();
  });
});

describe('listMembers', () => {
  let tmpDir: string;
  let cloneDir: string;
  let reportsDir: string;
  let consoleSpy: MockInstance<typeof console.log>;

  async function writeReportsMember(filename: string, data: string | Record<string, unknown>): Promise<void> {
    const body = typeof data === 'string' ? data : YAML.stringify(data);
    await fse.writeFile(path.join(reportsDir, 'members', filename), body);
  }

  beforeEach(async () => {
    tmpDir = await fse.mkdtemp(path.join(os.tmpdir(), 'teamai-test-'));
    cloneDir = path.join(tmpDir, 'team-repo');
    reportsDir = path.join(tmpDir, 'reports-wt');
    await fse.ensureDir(path.join(cloneDir, 'members'));
    await fse.ensureDir(path.join(reportsDir, 'members'));
    reportsMocks.readableReportsWorktree.mockReset().mockResolvedValue(reportsDir);
    consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.mocked(log.info).mockClear();
    vi.mocked(log.warn).mockClear();
  });

  afterEach(async () => {
    consoleSpy.mockRestore();
    await fse.remove(tmpDir);
  });

  it('should show "No team members registered" when no root has member files', async () => {
    mockRequireInit(cloneDir);

    await listMembers({});

    expect(log.info).toHaveBeenCalledWith('No team members registered');
    expect(consoleSpy).not.toHaveBeenCalled();
    // Listing is read-only: it reads through the helper that never publishes the reports branch.
    expect(reportsMocks.readableReportsWorktree).toHaveBeenCalledOnce();
  });

  it('stops with exit 1 on a reports checkout teamai refused, whose warning was printed (#808)', async () => {
    mockRequireInit(cloneDir);
    const { CheckoutRefusedError } = await import('../utils/branch-worktree.js');
    reportsMocks.readableReportsWorktree.mockRejectedValueOnce(
      new CheckoutRefusedError('an old checkout has uncommitted changes', 'an old checkout is in the way'),
    );
    try {
      await expect(listMembers({})).resolves.toBeUndefined();
      expect(process.exitCode).toBe(1);
    } finally {
      process.exitCode = undefined;
    }
    expect(consoleSpy).not.toHaveBeenCalled();
  });

  it('lists members registered before the reports switch from the default-branch clone', async () => {
    mockRequireInit(cloneDir);
    await fse.writeFile(
      path.join(cloneDir, 'members', 'stale.yaml'),
      YAML.stringify({
        username: 'stale',
        displayName: 'Leftover on clone',
        registeredAt: '2025-01-01T00:00:00.000Z',
      }),
    );

    await listMembers({});

    const allOutput = consoleSpy.mock.calls.map((c) => c[0]).join('\n');
    expect(allOutput).toContain('stale');
    expect(allOutput).toContain('Leftover on clone');
    expect(allOutput).toContain('Team members (1)');
    // Listing is read-only: it reads through the helper that never publishes the reports branch.
    expect(reportsMocks.readableReportsWorktree).toHaveBeenCalledOnce();
  });

  it('lists members from an HTTP cache that is not a Git repository', async () => {
    mockRequireInit(cloneDir);
    const config = await requireInit();
    config.localConfig.repo.kind = 'http';
    await fse.writeFile(path.join(cloneDir, 'members', 'alice.yaml'), YAML.stringify({
      username: 'alice', displayName: 'Alice', registeredAt: '2025-01-01T00:00:00.000Z',
    }));
    vi.mocked(pullRepo).mockRejectedValue(new Error('fatal: not a git repository'));

    try {
      await listMembers({});
      const output = consoleSpy.mock.calls.map((call) => call[0]).join('\n');
      expect(output).toContain('Team members (1)');
      expect(output).toContain('alice — Alice (you)');
    } finally {
      vi.mocked(pullRepo).mockReset().mockResolvedValue('Already up to date.');
    }
  });

  it('should display members without role tags', async () => {
    await writeReportsMember('alice.yaml', {
      username: 'alice',
      displayName: 'Alice Chen',
      registeredAt: '2025-01-01T00:00:00.000Z',
    });
    await writeReportsMember('bob.yaml', {
      username: 'bob',
      displayName: 'Bob Li',
      registeredAt: '2025-01-01T00:00:00.000Z',
    });

    mockRequireInit(cloneDir, 'alice');

    await listMembers({});

    const allOutput = consoleSpy.mock.calls.map((c) => c[0]).join('\n');
    expect(allOutput).not.toContain('[write]');
    expect(allOutput).not.toContain('[readonly]');
    expect(allOutput).toContain('(you)');
    expect(allOutput).toContain('alice');
    expect(allOutput).toContain('bob');
    expect(allOutput).toContain('Team members (2)');
  });

  it('should mark only the current user with (you)', async () => {
    await writeReportsMember('alice.yaml', {
      username: 'alice',
      displayName: 'Alice',
      registeredAt: '2025-01-01T00:00:00.000Z',
    });
    await writeReportsMember('bob.yaml', {
      username: 'bob',
      displayName: 'Bob',
      registeredAt: '2025-01-01T00:00:00.000Z',
    });

    mockRequireInit(cloneDir, 'bob');

    await listMembers({});

    const calls = consoleSpy.mock.calls.map((c) => String(c[0]));
    const aliceLine = calls.find((l) => l.includes('alice'));
    const bobLine = calls.find((l) => l.includes('bob'));
    expect(aliceLine).not.toContain('(you)');
    expect(bobLine).toContain('(you)');
  });

  it('should omit display name separator when displayName is empty', async () => {
    await writeReportsMember('nodisplay.yaml', {
      username: 'nodisplay',
      registeredAt: '2025-01-01T00:00:00.000Z',
    });

    mockRequireInit(cloneDir, 'other');

    await listMembers({});

    const allOutput = consoleSpy.mock.calls.map((c) => c[0]).join('\n');
    expect(allOutput).toContain('nodisplay');
    expect(allOutput).not.toContain('—');
  });

  it('should show registeredAt in verbose mode', async () => {
    await writeReportsMember('alice.yaml', {
      username: 'alice',
      displayName: 'Alice',
      registeredAt: '2025-06-15T10:30:00.000Z',
    });

    mockRequireInit(cloneDir, 'alice');

    await listMembers({ verbose: true });

    const allOutput = consoleSpy.mock.calls.map((c) => c[0]).join('\n');
    expect(allOutput).toContain('registered: 2025-06-15T10:30:00.000Z');
  });

  it('should not show registeredAt in non-verbose mode', async () => {
    await writeReportsMember('alice.yaml', {
      username: 'alice',
      displayName: 'Alice',
      registeredAt: '2025-06-15T10:30:00.000Z',
    });

    mockRequireInit(cloneDir, 'alice');

    await listMembers({});

    const allOutput = consoleSpy.mock.calls.map((c) => c[0]).join('\n');
    expect(allOutput).not.toContain('registered:');
  });

  it('should warn on invalid member YAML files', async () => {
    await writeReportsMember('broken.yaml', '{{broken yaml [[[');
    await writeReportsMember('empty.yaml', '');

    mockRequireInit(cloneDir, 'other');

    await listMembers({});

    expect(log.warn).toHaveBeenCalledWith('Invalid member file: broken.yaml');
    expect(log.warn).toHaveBeenCalledWith('Invalid member file: empty.yaml');
  });

  it('should handle legacy YAML with extra role field gracefully', async () => {
    await writeReportsMember('legacy.yaml', {
      username: 'legacy',
      displayName: 'Legacy User',
      registeredAt: '2025-01-01T00:00:00.000Z',
      role: 'readonly',
    });

    mockRequireInit(cloneDir, 'other');

    await listMembers({});

    const allOutput = consoleSpy.mock.calls.map((c) => c[0]).join('\n');
    expect(allOutput).not.toContain('[readonly]');
    expect(allOutput).toContain('legacy');
  });

  it('lists the union of reports-branch and default-branch members', async () => {
    await writeReportsMember('alice.yaml', {
      username: 'alice',
      displayName: 'Alice Chen',
      registeredAt: '2025-01-01T00:00:00.000Z',
    });
    await fse.writeFile(
      path.join(cloneDir, 'members', 'stale.yaml'),
      YAML.stringify({
        username: 'stale',
        displayName: 'Leftover on clone',
        registeredAt: '2025-01-01T00:00:00.000Z',
      }),
    );

    mockRequireInit(cloneDir, 'alice');

    await listMembers({});

    const allOutput = consoleSpy.mock.calls.map((c) => c[0]).join('\n');
    expect(allOutput).toContain('alice');
    expect(allOutput).toContain('stale');
    expect(allOutput).toContain('Team members (2)');
  });

  it('prefers the reports-branch copy when both roots have the same member file', async () => {
    await writeReportsMember('alice.yaml', {
      username: 'alice',
      displayName: 'Alice (branch)',
      registeredAt: '2025-06-01T00:00:00.000Z',
    });
    await fse.writeFile(
      path.join(cloneDir, 'members', 'alice.yaml'),
      YAML.stringify({
        username: 'alice',
        displayName: 'Alice (pre-switch clone)',
        registeredAt: '2025-01-01T00:00:00.000Z',
      }),
    );

    mockRequireInit(cloneDir, 'alice');

    await listMembers({ verbose: true });

    const allOutput = consoleSpy.mock.calls.map((c) => c[0]).join('\n');
    expect(allOutput).toContain('Alice (branch)');
    expect(allOutput).not.toContain('Alice (pre-switch clone)');
    expect(allOutput).toContain('Team members (1)');
    expect(allOutput).toContain('registered: 2025-06-01T00:00:00.000Z');
  });
});

describe('memberReadRoots', () => {
  it('adds the default-branch clone as an inherited root behind the primary', () => {
    const localConfig = {
      repo: { localPath: '/data/team-repo', remote: 'https://git.example.com/team/repo.git' },
      username: 'alice',
    } as never;
    expect(memberReadRoots('/data/reports-wt', localConfig)).toEqual(['/data/reports-wt', '/data/team-repo']);
  });

  it('returns a single root when the primary is the clone itself (HTTP path)', () => {
    const localConfig = {
      repo: { localPath: '/data/team-repo', remote: 'https://git.example.com/team/repo.git', kind: 'http' },
      username: 'alice',
    } as never;
    expect(memberReadRoots('/data/team-repo', localConfig)).toEqual(['/data/team-repo']);
  });
});

describe('readMemberConfig', () => {
  let tmpDir: string;
  let primaryRoot: string;
  let inheritedRoot: string;

  beforeEach(async () => {
    tmpDir = await fse.mkdtemp(path.join(os.tmpdir(), 'teamai-test-'));
    primaryRoot = path.join(tmpDir, 'reports-wt');
    inheritedRoot = path.join(tmpDir, 'team-repo');
    await fse.ensureDir(path.join(primaryRoot, 'members'));
    await fse.ensureDir(path.join(inheritedRoot, 'members'));
  });

  afterEach(async () => {
    await fse.remove(tmpDir);
  });

  it('falls back to the inherited root when the primary has no copy', async () => {
    await fse.writeFile(
      path.join(inheritedRoot, 'members', 'bob.yaml'),
      YAML.stringify({ username: 'bob', registeredAt: '2025-01-01T00:00:00.000Z' }),
    );

    const result = await readMemberConfig([primaryRoot, inheritedRoot], 'bob');
    expect(result?.username).toBe('bob');
  });

  it('prefers the primary root copy on conflict', async () => {
    await fse.writeFile(
      path.join(primaryRoot, 'members', 'bob.yaml'),
      YAML.stringify({ username: 'bob', registeredAt: '2025-06-01T00:00:00.000Z' }),
    );
    await fse.writeFile(
      path.join(inheritedRoot, 'members', 'bob.yaml'),
      YAML.stringify({ username: 'bob', registeredAt: '2025-01-01T00:00:00.000Z' }),
    );

    const result = await readMemberConfig([primaryRoot, inheritedRoot], 'bob');
    expect(result?.registeredAt).toBe('2025-06-01T00:00:00.000Z');
  });

  it('returns null when no root has the member', async () => {
    expect(await readMemberConfig([primaryRoot, inheritedRoot], 'nobody')).toBeNull();
  });
});

describe('mergeMemberConfig', () => {
  it('registers a brand-new member with projects', () => {
    const { config, changed } = mergeMemberConfig(null, { username: 'alice', projects: ['hai'] });
    expect(changed).toBe(true);
    expect(config.username).toBe('alice');
    expect(config.displayName).toBe('alice');
    expect(config.projects).toEqual(['hai']);
    expect(config.registeredAt).toBeTruthy();
  });

  it('appends + dedupes projects onto an existing member (union roster)', () => {
    const existing = { username: 'alice', displayName: 'Alice', registeredAt: '2026-01-01T00:00:00Z', projects: ['hai'] };
    const { config, changed } = mergeMemberConfig(existing, { username: 'alice', projects: ['billing', 'hai'] });
    expect(changed).toBe(true);
    expect(config.projects).toEqual(['hai', 'billing']); // append order preserved, hai deduped
    expect(config.registeredAt).toBe('2026-01-01T00:00:00Z'); // preserved
    expect(config.displayName).toBe('Alice'); // preserved
  });

  it('reports no change when the project is already on the roster', () => {
    const existing = { username: 'alice', displayName: '', registeredAt: '2026-01-01T00:00:00Z', projects: ['hai'] };
    const { changed } = mergeMemberConfig(existing, { username: 'alice', projects: ['hai'] });
    expect(changed).toBe(false);
  });

  it('overwrites role when supplied, preserves it otherwise', () => {
    const existing = { username: 'alice', displayName: '', registeredAt: '2026-01-01T00:00:00Z', role: 'dev', projects: ['hai'] };
    expect(mergeMemberConfig(existing, { username: 'alice', role: 'pm' }).config.role).toBe('pm');
    expect(mergeMemberConfig(existing, { username: 'alice' }).config.role).toBe('dev');
  });

  it('omits projects key entirely when there are none', () => {
    const { config } = mergeMemberConfig(null, { username: 'bob' });
    expect(config.projects).toBeUndefined();
  });
});
