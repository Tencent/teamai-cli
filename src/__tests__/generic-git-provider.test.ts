import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest';

vi.mock('node:child_process', () => ({
  spawnSync: vi.fn(),
}));

import { spawnSync } from 'node:child_process';
import { GenericGitProvider, normalizeGitIdentity } from '../providers/git/index.js';
import { longPathArgs } from '../utils/git.js';
import { parseGenericGitExistingRemote, parseGenericGitRepoInput } from '../providers/git/repo-url.js';
import { detectProvider, getProvider } from '../providers/registry.js';

const mockedSpawnSync = spawnSync as Mock;

describe('generic Git provider detection', () => {
  it('detects arbitrary HTTPS and SSH hosts', () => {
    expect(detectProvider('https://code.qschou.com/Enterprise/arb-workflow-kit.git')).toBe('git');
    expect(detectProvider('HTTPS://code.qschou.com/Enterprise/arb-workflow-kit.git')).toBe('git');
    expect(detectProvider('git@code.qschou.com:Enterprise/arb-workflow-kit.git')).toBe('git');
    expect(detectProvider('ssh://git@code.qschou.com/Enterprise/arb-workflow-kit.git')).toBe('git');
    expect(detectProvider('https://dev.azure.com/org/project/_git/repo')).toBe('git');
    expect(detectProvider('git@ssh.dev.azure.com:v3/org/project/repo')).toBe('git');
  });

  it('keeps known hosts on their dedicated providers', () => {
    expect(detectProvider('https://github.com/org/repo.git')).toBe('github');
    expect(detectProvider('git@git.woa.com:org/repo.git')).toBe('tgit');
    expect(detectProvider('https://cnb.cool/org/repo.git')).toBe('cnb');
  });

  it('returns a registered generic provider', () => {
    expect(getProvider('git')).toBeInstanceOf(GenericGitProvider);
  });
});

describe('parseGenericGitRepoInput', () => {
  it('parses nested HTTPS namespaces and preserves the host', () => {
    expect(parseGenericGitRepoInput(
      'https://code.qschou.com/Enterprise/platform/arb-workflow-kit.git',
    )).toEqual({
      owner: 'Enterprise/platform',
      repo: 'arb-workflow-kit',
      httpsUrl: 'https://code.qschou.com/Enterprise/platform/arb-workflow-kit.git',
      projectId: encodeURIComponent('Enterprise/platform/arb-workflow-kit'),
    });
  });

  it('parses scp-style and ssh:// URLs', () => {
    const scp = parseGenericGitRepoInput(
      'git@code.qschou.com:Enterprise/arb-workflow-kit.git',
    );
    expect(scp.owner).toBe('Enterprise');
    expect(scp.repo).toBe('arb-workflow-kit');
    expect(scp.httpsUrl).toBe('git@code.qschou.com:Enterprise/arb-workflow-kit.git');

    const ssh = parseGenericGitRepoInput(
      'ssh://git@code.qschou.com:2222/Enterprise/arb-workflow-kit',
    );
    expect(ssh.httpsUrl).toBe(
      'ssh://git@code.qschou.com:2222/Enterprise/arb-workflow-kit',
    );
  });

  it.each([
    'https://dev.azure.com/org/project/_git/repo',
    'https://dev.azure.com/org/My%20Project/_git/repo',
    'https://org.visualstudio.com/project/_git/repo',
    'git@ssh.dev.azure.com:v3/org/project/repo',
    'ssh://git@ssh.dev.azure.com:2222/v3/org/project/repo',
    // An absolute path on the SSH host is not the same repository as one relative to the login's home
    'git@git.example.com:/srv/git/repo.git',
    'https://git.example.com/group/repo',
    'https://git.example.com/group/repo.git',
    'https://git.example.com/group/repo.GIT',
  ])('preserves the clone path across repeated parsing: %s', (input) => {
    const parsed = parseGenericGitRepoInput(input);
    expect(parsed.httpsUrl).toBe(input);
    expect(parsed.repo).toBe('repo');
    expect(parseGenericGitRepoInput(parsed.httpsUrl)).toEqual(parsed);
  });

  it('keeps the same repository identity with or without a clone suffix', () => {
    const input = 'https://dev.azure.com/org/My%20Project/_git/repo';
    const identity = {
      owner: 'org/My%20Project/_git',
      repo: 'repo',
      projectId: encodeURIComponent('org/My%20Project/_git/repo'),
    };
    expect(parseGenericGitRepoInput(input)).toMatchObject(identity);
    expect(parseGenericGitRepoInput(`${input}.git/`)).toMatchObject({
      ...identity, httpsUrl: `${input}.git`,
    });
  });

  it('rejects bare names and embedded HTTPS credentials', () => {
    expect(() => parseGenericGitRepoInput('Enterprise/arb-workflow-kit')).toThrow(
      /Invalid Git repo URL/,
    );
    expect(() => parseGenericGitRepoInput(
      'https://oauth2:secret@code.qschou.com/Enterprise/arb-workflow-kit.git',
    )).toThrow(/Do not embed credentials/);
    expect(() => parseGenericGitRepoInput(
      'https://org@dev.azure.com/org/project/_git/repo',
    )).toThrow(/Do not embed credentials/);
  });

  it('rejects scp-style embedded credentials but keeps a real SSH login', () => {
    // A colon in the user field is a credential (e.g. "oauth2:token"), not a login.
    expect(() => parseGenericGitRepoInput(
      'oauth2:secret@code.qschou.com:Enterprise/arb-workflow-kit.git',
    )).toThrow(/Do not embed credentials/);

    // A normal SSH user must still be accepted and preserved verbatim.
    expect(parseGenericGitRepoInput(
      'git@code.qschou.com:Enterprise/arb-workflow-kit.git',
    ).httpsUrl).toBe('git@code.qschou.com:Enterprise/arb-workflow-kit.git');
  });

  it.each([
    '--upload-pack=sh@code.qschou.com:Enterprise/arb-workflow-kit.git',
    '-oProxyCommand=sh@code.qschou.com:Enterprise/arb-workflow-kit.git',
    'git@-oProxyCommand=sh:Enterprise/arb-workflow-kit.git',
    'foo/bar@code.qschou.com:Enterprise/arb-workflow-kit.git',
    'ssh://-oProxyCommand=sh@code.qschou.com/Enterprise/arb-workflow-kit.git',
    'ssh://git@-oProxyCommand=sh/Enterprise/arb-workflow-kit.git',
  ])('rejects option-like SSH users/hosts and slash-prefixed SCP users: %s', (input) => {
    expect(() => parseGenericGitRepoInput(input)).toThrow(/Invalid Git repo URL/);
  });

  it('rejects insecure HTTP and does not echo query-string secrets', () => {
    expect(() => parseGenericGitRepoInput(
      'http://code.qschou.com/Enterprise/arb-workflow-kit.git',
    )).toThrow(/plain HTTP is not supported/);

    let message = '';
    try {
      parseGenericGitRepoInput(
        'https://code.qschou.com/Enterprise/arb-workflow-kit.git?token=secret-value',
      );
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toMatch(/query strings and fragments are not supported/);
    expect(message).not.toContain('secret-value');
  });

  it('parses an existing insecure origin without preserving its credentials', () => {
    expect(parseGenericGitExistingRemote(
      'http://user:token-must-not-persist@git.example.com/group/repo.git',
    )).toEqual({
      owner: 'group',
      repo: 'repo',
      httpsUrl: 'http://git.example.com/group/repo.git',
      projectId: encodeURIComponent('group/repo'),
    });
  });

  it('preserves a suffixless existing origin while stripping credentials', () => {
    expect(parseGenericGitExistingRemote(
      'http://user:secret@git.example.com/group/repo',
    )).toEqual({
      owner: 'group',
      repo: 'repo',
      httpsUrl: 'http://git.example.com/group/repo',
      projectId: encodeURIComponent('group/repo'),
    });
  });
});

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
    )).toThrow(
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
