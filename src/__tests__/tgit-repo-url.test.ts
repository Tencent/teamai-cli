import { describe, it, expect } from 'vitest';
import { parseTGitRepoInput } from '../providers/tgit/repo-url.js';

describe('parseTGitRepoInput', () => {
  it('parses bare owner/repo and subgroup paths', () => {
    const simple = parseTGitRepoInput('team/repo');
    expect(simple.owner).toBe('team');
    expect(simple.repo).toBe('repo');
    expect(simple.httpsUrl).toBe('https://git.woa.com/team/repo.git');
    expect(simple.projectId).toBe('team%2Frepo');

    const subgroup = parseTGitRepoInput('group/subgroup/repo');
    expect(subgroup.owner).toBe('group/subgroup');
    expect(subgroup.repo).toBe('repo');
    expect(subgroup.httpsUrl).toBe('https://git.woa.com/group/subgroup/repo.git');
    expect(subgroup.projectId).toBe('group%2Fsubgroup%2Frepo');
  });

  it('parses https and scp-style ssh URLs', () => {
    const https = parseTGitRepoInput('https://git.woa.com/group/sub/repo.git');
    expect(https.owner).toBe('group/sub');
    expect(https.repo).toBe('repo');
    expect(https.httpsUrl).toBe('https://git.woa.com/group/sub/repo.git');

    const scp = parseTGitRepoInput('git@git.woa.com:group/sub/repo.git');
    expect(scp.owner).toBe('group/sub');
    expect(scp.repo).toBe('repo');
    expect(scp.httpsUrl).toBe('https://git.woa.com/group/sub/repo.git');
  });

  it('parses ssh:// URLs with subgroups and leaves the SSH port out of httpsUrl', () => {
    const withPort = parseTGitRepoInput('ssh://git@git.woa.com:36000/group/subgroup/repo.git');
    expect(withPort.owner).toBe('group/subgroup');
    expect(withPort.repo).toBe('repo');
    expect(withPort.httpsUrl).toBe('https://git.woa.com/group/subgroup/repo.git');
    expect(withPort.projectId).toBe('group%2Fsubgroup%2Frepo');

    const withoutUser = parseTGitRepoInput('ssh://git.woa.com/team/repo');
    expect(withoutUser.owner).toBe('team');
    expect(withoutUser.repo).toBe('repo');
    expect(withoutUser.httpsUrl).toBe('https://git.woa.com/team/repo.git');

    const upperSchemeHost = parseTGitRepoInput('SSH://GIT@GIT.WOA.COM:22/Team/Sub/Repo.git/');
    expect(upperSchemeHost.owner).toBe('Team/Sub');
    expect(upperSchemeHost.repo).toBe('Repo');
    expect(upperSchemeHost.httpsUrl).toBe('https://git.woa.com/Team/Sub/Repo.git');
  });

  it('rejects non-TGit hosts and malformed ssh:// URLs', () => {
    expect(() => parseTGitRepoInput('https://github.com/org/repo.git')).toThrow(
      /Unrecognized repo format/,
    );
    expect(() => parseTGitRepoInput('ssh://git@github.com/org/repo.git')).toThrow(
      /Unrecognized repo format/,
    );
    expect(() => parseTGitRepoInput('ssh://git@git.woa.com.evil.com/team/repo.git')).toThrow(
      /Unrecognized repo format/,
    );
    expect(() => parseTGitRepoInput('ssh://git@git.woa.com/onlyone')).toThrow(
      /Unrecognized repo format/,
    );
    expect(() => parseTGitRepoInput('ssh://git@git.woa.com//team/repo.git')).toThrow(
      /Unrecognized repo format/,
    );
    expect(() => parseTGitRepoInput('ssh://user:pass@git.woa.com/team/repo.git')).toThrow(
      /Unrecognized repo format/,
    );
  });

  it.each([
    'ssh://git@git.woa.com/group/sub/repo.git?ref=main',
    'ssh://git@git.woa.com:36000/group/sub/repo#readme',
    'ssh://git@git.woa.com/team/repo/#readme',
    'ssh://evil.com?@git.woa.com/team/repo.git',
    'https://git.woa.com/team/repo/#readme',
    'git@git.woa.com:team/repo#readme',
  ])('rejects a query or fragment: %s', (input) => {
    expect(() => parseTGitRepoInput(input)).toThrow(/Unrecognized repo format/);
  });
});
