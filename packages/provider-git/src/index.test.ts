import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest';

vi.mock('node:child_process', () => ({
  spawnSync: vi.fn(),
}));

import { spawnSync } from 'node:child_process';
import { longPathArgs } from '@teamai/shared/git-long-path';

import { GenericGitProvider, normalizeGitIdentity } from './index.js';

const mockedSpawnSync = spawnSync as Mock;

describe('generic Git identity', () => {
  it('normalizes display names and path-like values into safe member ids', () => {
    expect(normalizeGitIdentity('Jane Doe')).toBe('Jane-Doe');
    expect(normalizeGitIdentity('../../outside')).toBe('outside');
    expect(normalizeGitIdentity('CON')).toBe('user-CON');
    expect(normalizeGitIdentity('中文用户')).toBeNull();
  });
});

describe('GenericGitProvider transport', () => {
  beforeEach(() => {
    mockedSpawnSync.mockReset();
  });

  it('clones a full remote URL without requiring parseRepoInput first', () => {
    mockedSpawnSync.mockReturnValue({ status: 0, stdout: '', stderr: '' });
    const provider = new GenericGitProvider();

    provider.cloneRepo(
      'git@code.qschou.com:Enterprise/arb-workflow-kit.git',
      '/tmp/team-repo',
    );

    expect(mockedSpawnSync).toHaveBeenCalledWith(
      'git',
      [...longPathArgs(), 'clone', '--', 'git@code.qschou.com:Enterprise/arb-workflow-kit.git', '/tmp/team-repo'],
      expect.objectContaining({ timeout: 180_000 }),
    );
  });

  it.each([
    'https://dev.azure.com/org/project/_git/repo',
    'git@ssh.dev.azure.com:v3/org/project/repo',
    'ssh://git@ssh.dev.azure.com:2222/v3/org/project/repo',
  ])('passes the suffixless clone URL to Git unchanged: %s', (input) => {
    mockedSpawnSync.mockReturnValue({ status: 0, stdout: '', stderr: '' });
    new GenericGitProvider().cloneRepo(input, '/tmp/team-repo');
    expect(mockedSpawnSync).toHaveBeenCalledWith(
      'git',
      [...longPathArgs(), 'clone', '--', input, '/tmp/team-repo'],
      expect.objectContaining({ timeout: 180_000, windowsHide: true }),
    );
  });

  it('lets the clone check out a long path on Windows', () => {
    const platformSpy = vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
    mockedSpawnSync.mockReturnValue({ status: 0, stdout: '', stderr: '' });

    try {
      new GenericGitProvider().cloneRepo('https://code.qschou.com/Enterprise/arb-workflow-kit.git', '/tmp/team-repo');
    } finally {
      platformSpy.mockRestore();
    }

    const [, args] = mockedSpawnSync.mock.calls.at(-1) as [string, string[]];
    expect(args.slice(0, 2)).toEqual(['-c', 'core.longpaths=true']);
  });

  it('checks that git is installed before transport operations', async () => {
    mockedSpawnSync.mockReturnValue({ status: 0, stdout: 'git version 2.50.0\n', stderr: '' });

    await expect(new GenericGitProvider().ensureInstalled()).resolves.toBeUndefined();
    expect(mockedSpawnSync).toHaveBeenCalledWith(
      'git',
      ['--version'],
      expect.objectContaining({ timeout: 10_000 }),
    );
  });

  it('reports a clear error when git is unavailable', async () => {
    mockedSpawnSync.mockReturnValue({
      status: null,
      stdout: '',
      stderr: '',
      error: new Error('spawn git ENOENT'),
    });

    await expect(new GenericGitProvider().ensureInstalled()).rejects.toThrow(
      /git is required.*PATH/,
    );
  });

  it('uses a safe normalized identity for member files and branch names', async () => {
    mockedSpawnSync.mockReturnValue({
      status: 0,
      stdout: '../../outside\n',
      stderr: '',
    });

    await expect(new GenericGitProvider().authenticate()).resolves.toBe('outside');
  });

  it('surfaces clone failures', () => {
    mockedSpawnSync.mockReturnValue({
      status: 128,
      stdout: '',
      stderr: 'fatal: Authentication failed',
    });
    const provider = new GenericGitProvider();

    expect(() => provider.cloneRepo(
      'https://code.qschou.com/Enterprise/arb-workflow-kit.git',
      '/tmp/team-repo',
    ))
      .toThrow(/git clone failed: fatal: Authentication failed/);
  });

  it('uses the shared URL sanitizer for clone errors', () => {
    mockedSpawnSync.mockReturnValue({
      status: 128,
      stdout: '',
      stderr: 'fatal: https://oauth2:secret@code.qschou.com/Enterprise/repo.git',
    });
    const provider = new GenericGitProvider();

    expect(() => provider.cloneRepo(
      'https://code.qschou.com/Enterprise/repo.git',
      '/tmp/team-repo',
    ))
      .toThrow(
        'git clone failed: fatal: https://***@code.qschou.com/Enterprise/repo.git',
      );
  });

  it('reports unsupported host API operations explicitly', async () => {
    const provider = new GenericGitProvider();
    await expect(provider.createRepo()).rejects.toThrow(/not supported/);
    await expect(provider.createPullRequest({
      repo: 'Enterprise/arb-workflow-kit',
      source: 'feature',
      target: 'main',
      title: 'test',
    })).rejects.toThrow(/not supported/);
  });
});

describe('GenericGitProvider — windowsHide', () => {
  // A parent with no console of its own — a GUI or hook host — makes Windows
  // give each git child a console of its own, which flashes a visible window
  // on `teamai init <git-url>`. This class is the branch that only runs for an
  // unknown host, which is exactly the path #672 did not cover. CI has no
  // Windows runner, so the option is the only guard available.
  beforeEach(() => {
    mockedSpawnSync.mockReset();
    mockedSpawnSync.mockReturnValue({ status: 0, stdout: 'user\n', stderr: '' });
  });

  it('starts every git child so it cannot open a console window on Windows', async () => {
    const provider = new GenericGitProvider();

    await provider.ensureInstalled();
    await provider.authenticate();
    provider.cloneRepo('https://example.com/org/repo.git', '/tmp/team-repo');

    // git --version, git config --get user.name, git clone
    expect(mockedSpawnSync.mock.calls.length).toBe(3);
    for (const call of mockedSpawnSync.mock.calls) {
      expect(call[0]).toBe('git');
      expect(call[2]).toEqual(expect.objectContaining({ windowsHide: true }));
    }
  });
});
