import { describe, it, expect } from 'vitest';

import { parseGenericGitExistingRemote, parseGenericGitRepoInput } from './repo-url.js';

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

