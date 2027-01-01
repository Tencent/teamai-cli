import { describe, it, expect, vi, beforeEach, afterEach, type Mock } from 'vitest';

// ─── Mocks ──────────────────────────────────────────────

vi.mock('node:child_process', () => ({
  spawnSync: vi.fn(),
}));

// gh-cli resolves the CLI through @teamai/shared/cli-path. Tests used to fake "gh not
// installed" by making execSync('which gh') throw; the seam is now the resolver,
// so drive that instead (default: not installed, see beforeEach blocks).
vi.mock('@teamai/shared/cli-path', () => ({
  resolveCliPath: vi.fn(),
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
  spinner: () => ({
    start: vi.fn().mockReturnThis(),
    succeed: vi.fn().mockReturnThis(),
    fail: vi.fn().mockReturnThis(),
    info: vi.fn().mockReturnThis(),
    warn: vi.fn().mockReturnThis(),
  }),
}));

// ─── Imports after mocks ────────────────────────────────

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseGitHubRepoInput } from '../providers/github/repo-url.js';
import {
  ghPrCreate,
  ghCreateRepo,
  ghRepoClone,
  ghCredentialHelperFor,
  redactCredential,
  ghIsAuthenticated,
  getGitHubToken,
  ensureGhAvailable,
  ensureGhAuthenticated,
  RepoNotFoundError,
} from '../providers/github/gh-cli.js';
import { resolveCliPath } from '@teamai/shared/cli-path';
import { detectProvider, getProvider } from '../providers/registry.js';
import { GitHubProvider } from '../providers/github/index.js';

const mockedSpawnSync = spawnSync as Mock;
const mockedResolveCliPath = resolveCliPath as Mock;

// ─── repo-url parsing ───────────────────────────────────

describe('parseGitHubRepoInput', () => {
  it('parses bare owner/repo', () => {
    const info = parseGitHubRepoInput('teamai/teamai-cli');
    expect(info.owner).toBe('teamai');
    expect(info.repo).toBe('teamai-cli');
    expect(info.httpsUrl).toBe('https://github.com/teamai/teamai-cli.git');
    expect(info.projectId).toBe('teamai/teamai-cli');
  });

  it('parses https URL with .git', () => {
    const info = parseGitHubRepoInput('https://github.com/org/repo.git');
    expect(info.owner).toBe('org');
    expect(info.repo).toBe('repo');
  });

  it('parses https URL without .git', () => {
    const info = parseGitHubRepoInput('https://github.com/org/repo');
    expect(info.owner).toBe('org');
    expect(info.repo).toBe('repo');
  });

  it('parses ssh URL', () => {
    const info = parseGitHubRepoInput('git@github.com:org/repo.git');
    expect(info.owner).toBe('org');
    expect(info.repo).toBe('repo');
  });

  it('parses ssh:// URLs and leaves the SSH port out of httpsUrl', () => {
    const withPort = parseGitHubRepoInput('ssh://git@github.com:22/org/repo.git');
    expect(withPort.owner).toBe('org');
    expect(withPort.repo).toBe('repo');
    expect(withPort.httpsUrl).toBe('https://github.com/org/repo.git');
    expect(withPort.projectId).toBe('org/repo');

    const withoutUser = parseGitHubRepoInput('ssh://github.com/org/repo');
    expect(withoutUser.owner).toBe('org');
    expect(withoutUser.repo).toBe('repo');
    expect(withoutUser.httpsUrl).toBe('https://github.com/org/repo.git');

    const upperSchemeHost = parseGitHubRepoInput('SSH://GIT@GITHUB.COM:443/MyOrg/MyRepo.git/');
    expect(upperSchemeHost.owner).toBe('MyOrg');
    expect(upperSchemeHost.repo).toBe('MyRepo');
    expect(upperSchemeHost.httpsUrl).toBe('https://github.com/MyOrg/MyRepo.git');
  });

  it('rejects multi-segment owners (no subgroups on GitHub)', () => {
    expect(() => parseGitHubRepoInput('group/sub/repo')).toThrow(
      /Unrecognized GitHub repo format/,
    );
    expect(() => parseGitHubRepoInput('ssh://git@github.com/group/sub/repo.git')).toThrow(
      /Unrecognized GitHub repo format/,
    );
  });

  it('rejects non-GitHub URLs', () => {
    expect(() => parseGitHubRepoInput('https://git.woa.com/org/repo.git')).toThrow(
      /Unrecognized GitHub repo format/,
    );
    expect(() => parseGitHubRepoInput('ssh://git@git.woa.com/org/repo.git')).toThrow(
      /Unrecognized GitHub repo format/,
    );
    expect(() => parseGitHubRepoInput('ssh://git@github.com.evil.com/org/repo.git')).toThrow(
      /Unrecognized GitHub repo format/,
    );
    expect(() => parseGitHubRepoInput('ssh://user:pass@github.com/org/repo.git')).toThrow(
      /Unrecognized GitHub repo format/,
    );
  });

  it.each([
    'ssh://git@github.com/org/repo.git?ref=main',
    'ssh://git@github.com:22/org/repo#readme',
    'ssh://evil.com?@github.com/org/repo.git',
    'https://github.com/org/repo?tab=readme',
    'git@github.com:org/repo#readme',
  ])('rejects a query or fragment: %s', (input) => {
    expect(() => parseGitHubRepoInput(input)).toThrow(/Unrecognized GitHub repo format/);
  });
});

// ─── provider detection ─────────────────────────────────

describe('detectProvider', () => {
  it('detects github from https URL', () => {
    expect(detectProvider('https://github.com/org/repo')).toBe('github');
  });

  it('detects github from ssh URL', () => {
    expect(detectProvider('git@github.com:org/repo.git')).toBe('github');
    expect(detectProvider('ssh://git@github.com:22/org/repo.git')).toBe('github');
  });

  it('detects tgit from git.woa.com URLs', () => {
    expect(detectProvider('https://git.woa.com/team/repo')).toBe('tgit');
    expect(detectProvider('git@git.woa.com:team/repo.git')).toBe('tgit');
    expect(detectProvider('ssh://git@git.woa.com:36000/team/sub/repo.git')).toBe('tgit');
  });

  it('defaults bare owner/repo to github', () => {
    expect(detectProvider('org/repo')).toBe('github');
  });

  it('uses generic git for unknown hosts', () => {
    expect(detectProvider('https://gitea.example.com/org/repo')).toBe('git');
  });
});

// ─── auth token resolution ──────────────────────────────

describe('getGitHubToken', () => {
  const originalEnv = { ...process.env };

  afterEach(() => {
    process.env = { ...originalEnv };
  });

  it('reads GITHUB_TOKEN', () => {
    process.env.GITHUB_TOKEN = 'ghp_aaa';
    delete process.env.GH_TOKEN;
    expect(getGitHubToken()).toBe('ghp_aaa');
  });

  it('falls back to GH_TOKEN', () => {
    delete process.env.GITHUB_TOKEN;
    process.env.GH_TOKEN = 'ghp_bbb';
    expect(getGitHubToken()).toBe('ghp_bbb');
  });

  it('returns null when neither is set', () => {
    delete process.env.GITHUB_TOKEN;
    delete process.env.GH_TOKEN;
    expect(getGitHubToken()).toBeNull();
  });

  it('falls back to GH_TOKEN when GITHUB_TOKEN is only whitespace', () => {
    process.env.GITHUB_TOKEN = '   ';
    process.env.GH_TOKEN = 'ghp_bbb';
    expect(getGitHubToken()).toBe('ghp_bbb');
  });

  it('trims a token with a trailing newline', () => {
    process.env.GITHUB_TOKEN = 'ghp_aaa\n';
    delete process.env.GH_TOKEN;
    expect(getGitHubToken()).toBe('ghp_aaa');
  });
});

// ─── ghIsAuthenticated ──────────────────────────────────

describe('ghIsAuthenticated', () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    vi.clearAllMocks();
    mockedResolveCliPath.mockReturnValue(null);
  });

  afterEach(() => {
    process.env = { ...originalEnv };
  });

  it('returns true when GITHUB_TOKEN is set', () => {
    process.env.GITHUB_TOKEN = 'ghp_xxx';
    expect(ghIsAuthenticated()).toBe(true);
  });

  it('returns false when no gh, no token', () => {
    delete process.env.GITHUB_TOKEN;
    delete process.env.GH_TOKEN;
    expect(ghIsAuthenticated()).toBe(false);
  });

  it('does not count a GITHUB_SERVER_URL server\'s token as available for github.com without gh', async () => {
    process.env.GITHUB_TOKEN = 'ghp_xxx';
    await expect(ensureGhAvailable()).resolves.toBeUndefined();

    process.env.GITHUB_SERVER_URL = 'https://ghe.example.com';
    await expect(ensureGhAvailable()).rejects.toThrow('GitHub authentication unavailable');
  });
});

// ─── ghRepoClone ────────────────────────────────────────

describe('ghRepoClone', () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    vi.clearAllMocks();
    mockedSpawnSync.mockReset();
    mockedResolveCliPath.mockReturnValue(null);
    // no gh CLI (resolver -> null), no token by default
    delete process.env.GITHUB_TOKEN;
    delete process.env.GH_TOKEN;
  });

  afterEach(() => {
    process.env = { ...originalEnv };
  });

  it('throws RepoNotFoundError when remote does not exist', () => {
    mockedSpawnSync.mockReturnValue({
      status: 128,
      stdout: '',
      stderr: 'remote: Repository not found.',
    });
    expect(() => ghRepoClone('org/missing', '/tmp/clone')).toThrow(RepoNotFoundError);
  });

  it('succeeds when git clone exits 0', () => {
    mockedSpawnSync.mockReturnValue({
      status: 0,
      stdout: "Cloning into '/tmp/clone'...",
      stderr: '',
    });
    expect(() => ghRepoClone('org/repo', '/tmp/clone')).not.toThrow();
  });

  it('sanitizes token from error output', () => {
    process.env.GITHUB_TOKEN = 'ghp_secret';
    mockedSpawnSync.mockReturnValue({
      status: 128,
      stdout: '',
      stderr: 'fatal: unable to connect to x-access-token:ghp_secret@github.com',
    });
    expect(() => ghRepoClone('org/repo', '/tmp/clone')).toThrow(/x-access-token:\*\*\*@/);
  });

  it('redacts the trace2 argv dump of the injected header from a failed clone', () => {
    // `GIT_TRACE2*` makes git print its own argv at start-up, which includes
    // the whole `-c http.extraHeader=Authorization: Basic <base64>` argument.
    // A failed clone then carries that reversible blob into the thrown error.
    const token = 'ghp_probe_abcdefghijklmnopqrstuvwxyz';
    const encoded = Buffer.from(`x-access-token:${token}`).toString('base64');
    process.env.GITHUB_TOKEN = token;
    mockedSpawnSync.mockReturnValue({
      status: 128,
      stdout: '',
      stderr:
        `start git -c 'http.extraHeader=Authorization: Basic ${encoded}' clone x\n` +
        'fatal: destination path already exists and is not an empty directory.',
    });

    let message = '';
    try {
      ghRepoClone('org/repo', '/tmp/clone');
    } catch (e) {
      message = (e as Error).message;
    }

    expect(message).toContain('git clone failed');
    expect(message).not.toContain(encoded);
    expect(message).not.toContain(token);
  });

  it('injects the token via http.extraHeader, keeps the URL clean, and persists an env credential helper', () => {
    mockedResolveCliPath.mockReturnValue('/usr/bin/gh');
    process.env.GITHUB_TOKEN = 'ghp_secret';
    mockedSpawnSync
      .mockReturnValueOnce({ status: 0, stdout: '', stderr: '' }) // clone
      .mockReturnValueOnce({ status: 0, stdout: '', stderr: '' }) // config --replace-all
      .mockReturnValueOnce({ status: 0, stdout: '', stderr: '' }); // config --add

    ghRepoClone('org/repo', '/tmp/clone');

    // The clone carries the token in an http.extraHeader (-c) arg, so the URL
    // stays clean and nothing is written to remote.origin.url.
    const cloneArgs = mockedSpawnSync.mock.calls[0][1] as string[];
    const expectedHeader = `http.extraHeader=Authorization: Basic ${Buffer.from('x-access-token:ghp_secret').toString('base64')}`;
    expect(cloneArgs).toContain('-c');
    expect(cloneArgs).toContain(expectedHeader);
    expect(cloneArgs).toContain('clone');
    expect(cloneArgs).toContain('https://github.com/org/repo.git');
    expect(cloneArgs.join(' ')).not.toContain('ghp_secret');
    // -c must precede `clone`: `git -c K=V clone` is a temporary git-level
    // option, whereas `git clone -c K=V` is --config and persists K=V into the
    // new repo's .git/config — i.e. the token leak this change removes.
    expect(cloneArgs.indexOf('-c')).toBeLessThan(cloneArgs.indexOf('clone'));

    // credential.helper is multi-valued: git calls helpers from system, global
    // and local config in order, so the local config has to RESET the inherited
    // list before adding ours. A plain write would only append, letting the
    // user's global helper (Git Credential Manager) answer first — and the push
    // that follows would authenticate as the wrong account.
    const resetCall = mockedSpawnSync.mock.calls[1];
    expect(resetCall[0]).toEqual('git');
    expect(resetCall[1]).toEqual([
      'config',
      '--local',
      '--replace-all',
      'credential.https://github.com.helper',
      '',
    ]);
    expect(resetCall[2]?.cwd).toBe('/tmp/clone');

    // Then ours, resolving the SAME token ghGetOAuthToken() used for the clone
    // (GITHUB_TOKEN before GH_TOKEN). `gh auth git-credential` reads GH_TOKEN
    // first — the reverse order — so it is only used when no env token is set.
    const addCall = mockedSpawnSync.mock.calls[2];
    expect(addCall[0]).toEqual('git');
    expect(addCall[1]).toEqual([
      'config',
      '--local',
      '--add',
      'credential.https://github.com.helper',
      '!f() { echo username=x-access-token; echo "password=${GITHUB_TOKEN:-$GH_TOKEN}"; }; f',
    ]);
    expect(addCall[2]?.cwd).toBe('/tmp/clone');
  });

  it('uses the env helper whenever an env token is set, even with gh installed', () => {
    // Regression guard: choosing `gh auth git-credential` whenever gh exists made
    // the clone and the push right after it resolve the token in opposite orders
    // (GITHUB_TOKEN vs GH_TOKEN first), i.e. potentially two different accounts.
    mockedResolveCliPath.mockReturnValue('/usr/bin/gh');
    process.env.GH_TOKEN = 'ghp_alias_only';
    mockedSpawnSync.mockReturnValue({ status: 0, stdout: '', stderr: '' });

    ghRepoClone('org/repo', '/tmp/clone');

    const addCall = mockedSpawnSync.mock.calls[2];
    expect(addCall[1]?.[4]).toBe(
      '!f() { echo username=x-access-token; echo "password=${GITHUB_TOKEN:-$GH_TOKEN}"; }; f',
    );
  });

  it('falls back to `gh auth git-credential` when the token comes from gh login', () => {
    // ghExec goes through cross-spawn, which is not mocked here, so the gh
    // branch itself is covered by the built-CLI harness (fake gh on PATH)
    // rather than a unit test. This pins the decision rule.
    expect(ghCredentialHelperFor('/usr/local/bin/gh', false)).toBe(
      '!f() { unset GITHUB_TOKEN GH_TOKEN; "/usr/local/bin/gh" auth git-credential "$@"; }; f',
    );
    expect(ghCredentialHelperFor('/usr/local/bin/gh', true)).toBe(
      '!f() { echo username=x-access-token; echo "password=${GITHUB_TOKEN:-$GH_TOKEN}"; }; f',
    );
  });

  it.each([
    { GITHUB_TOKEN: 'enterprise-actions-token', GH_TOKEN: undefined },
    { GITHUB_TOKEN: undefined, GH_TOKEN: 'enterprise-gh-token' },
    { GITHUB_TOKEN: 'enterprise-actions-token', GH_TOKEN: 'enterprise-gh-token' },
  ])('does not pass another server\'s env tokens to the stored-login helper (%j)', async (tokens) => {
    const { spawnSync: realSpawnSync } = await vi.importActual<typeof import('node:child_process')>('node:child_process');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'teamai-gh-helper-'));

    try {
      const ghPath = path.join(dir, 'gh with spaces').replaceAll('\\', '/');
      fs.writeFileSync(ghPath, '#!/bin/sh\n'
        + '[ "$1 $2 $3" = "auth git-credential get" ] || exit 2\n'
        + 'printf "username=x-access-token\\npassword=%s\\n" "${GH_TOKEN:-${GITHUB_TOKEN:-stored-public-token}}"\n');
      fs.chmodSync(ghPath, 0o755);

      // git invokes the actual helper through its shell. Neither git nor this fake gh makes a network request.
      const result = realSpawnSync('git', [
        '-c', 'credential.https://github.com.helper=',
        '-c', `credential.https://github.com.helper=${ghCredentialHelperFor(ghPath, false)}`,
        'credential', 'fill',
      ], {
        input: 'protocol=https\nhost=github.com\n\n',
        encoding: 'utf-8',
        env: { ...process.env, ...tokens, GITHUB_SERVER_URL: 'https://ghe.example.com', GIT_TERMINAL_PROMPT: '0' },
        timeout: 5000,
        windowsHide: true,
      });

      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toMatch(/^password=stored-public-token$/m);
      expect(result.stdout).not.toContain('enterprise-');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('persists the ABSOLUTE gh path, never a bare `gh`', () => {
    // resolveCliPath falls back to `bash -lc` / `zsh -lc` — a LOGIN shell that
    // sources profiles — while git runs `!`-helpers through a non-login
    // `sh -c`. A gh only reachable from a login shell (nvm, ~/.local/bin …)
    // would resolve at detection time and then fail the push with
    // "gh: command not found" if the bare name were persisted.
    expect(ghCredentialHelperFor('/opt/homebrew/bin/gh', false)).toBe(
      '!f() { unset GITHUB_TOKEN GH_TOKEN; "/opt/homebrew/bin/gh" auth git-credential "$@"; }; f',
    );
    // Windows paths usually contain a space, hence the quoting.
    expect(ghCredentialHelperFor('C:\\Program Files\\GitHub CLI\\gh.exe', false)).toBe(
      '!f() { unset GITHUB_TOKEN GH_TOKEN; "C:\\Program Files\\GitHub CLI\\gh.exe" auth git-credential "$@"; }; f',
    );
    // No gh resolvable → there is nothing to call back, so the env helper is
    // the only shape left that can still authenticate.
    expect(ghCredentialHelperFor(null, false)).toBe(
      '!f() { echo username=x-access-token; echo "password=${GITHUB_TOKEN:-$GH_TOKEN}"; }; f',
    );
  });

  it('writes no credential helper when there is no token', () => {
    mockedResolveCliPath.mockReturnValue(null);
    mockedSpawnSync.mockReturnValue({ status: 0, stdout: '', stderr: '' });

    ghRepoClone('org/repo', '/tmp/clone');

    expect(mockedSpawnSync).toHaveBeenCalledTimes(1);
    expect(mockedSpawnSync.mock.calls.some((c) => c[1]?.[0] === 'config')).toBe(false);
  });
});

// ─── redactCredential ───────────────────────────────────

describe('redactCredential', () => {
  const token = 'ghp_abcdefghijklmnopqrstuvwxyz0123456789';
  const encoded = Buffer.from(`x-access-token:${token}`).toString('base64');

  it('redacts the base64 header echoed by the GIT_TRACE2 argv dump', () => {
    const traced = `start git -c 'http.extraHeader=Authorization: Basic ${encoded}' clone https://github.com/x/y.git`;
    const out = redactCredential(traced, token);
    expect(out).not.toContain(encoded);
    expect(out).not.toContain(token);
    expect(out).toContain('-c');
  });

  it('redacts the JSON argv form GIT_TRACE2_EVENT emits', () => {
    const evt = `{"event":"start","argv":["git","-c","http.extraHeader=Authorization: Basic ${encoded}","clone"]}`;
    expect(redactCredential(evt, token)).not.toContain(encoded);
  });

  it('still redacts a token embedded in a URL', () => {
    const url = `fatal: unable to access 'https://x-access-token:${token}@github.com/org/repo.git/'`;
    const out = redactCredential(url, token);
    expect(out).not.toContain(token);
    expect(out).toContain('x-access-token:***@');
  });

  it('blanks the bare token if git ever prints it on its own', () => {
    expect(redactCredential(`fatal: something ${token} something`, token)).not.toContain(token);
  });

  it('leaves output without a credential untouched', () => {
    const clean = "Cloning into 'repo'...\nfatal: destination path already exists";
    expect(redactCredential(clean, token)).toBe(clean);
  });

  it('still applies the URL pattern when there is no token to match by value', () => {
    expect(redactCredential('x-access-token:abc@host', null)).toBe('x-access-token:***@host');
  });
});

// ─── ghCreateRepo ───────────────────────────────────────

describe('ghCreateRepo', () => {
  const originalFetch = global.fetch;
  const originalEnv = { ...process.env };

  beforeEach(() => {
    vi.clearAllMocks();
    mockedResolveCliPath.mockReturnValue(null);
    process.env.GITHUB_TOKEN = 'ghp_test';
  });

  afterEach(() => {
    global.fetch = originalFetch;
    process.env = { ...originalEnv };
  });

  it('creates repo under authenticated user when owner matches login', async () => {
    global.fetch = vi.fn(async (url: string) => {
      if (url.endsWith('/user')) {
        return new Response(JSON.stringify({ login: 'alice' }), { status: 200 });
      }
      if (url.endsWith('/user/repos')) {
        return new Response(JSON.stringify({ name: 'repo' }), { status: 201 });
      }
      return new Response('unexpected', { status: 500 });
    }) as never;

    await expect(ghCreateRepo('alice', 'repo')).resolves.toBeUndefined();

    const calls = (global.fetch as Mock).mock.calls;
    expect(calls.some(([url]) => url.endsWith('/user/repos'))).toBe(true);
  });

  it.each([
    [undefined, 'https://ghe.example.com/api/v3'],
  ])('creates repo under org when owner differs from login, with GITHUB_SERVER_URL=%s through %s', async (server, api) => {
    process.env.GITHUB_API_URL = 'https://ghe.example.com/api/v3/';
    if (server) process.env.GITHUB_SERVER_URL = server;
    global.fetch = vi.fn(async (url: string) => {
      if (url.endsWith('/user')) {
        return new Response(JSON.stringify({ login: 'alice' }), { status: 200 });
      }
      if (url.includes('/orgs/teamai/repos')) {
        return new Response(JSON.stringify({ name: 'cli' }), { status: 201 });
      }
      return new Response('unexpected', { status: 500 });
    }) as never;

    await expect(ghCreateRepo('teamai', 'cli')).resolves.toBeUndefined();

    const calls = (global.fetch as Mock).mock.calls;
    expect(calls.map(([url]) => url)).toEqual([`${api}/user`, `${api}/orgs/teamai/repos`]);
  });

  it('throws on non-OK response', async () => {
    global.fetch = vi.fn(async (url: string) => {
      if (url.endsWith('/user')) {
        return new Response(JSON.stringify({ login: 'alice' }), { status: 200 });
      }
      return new Response('Forbidden', { status: 403 });
    }) as never;

    await expect(ghCreateRepo('teamai', 'cli')).rejects.toThrow(/403/);
  });

  it.each([undefined, 'https://ghe.example.com'])('does not create a repository without a github.com token (server: %s)', async (server) => {
    delete process.env.GH_TOKEN;
    delete process.env.GITHUB_TOKEN;
    if (server) {
      process.env.GITHUB_SERVER_URL = server;
      process.env.GITHUB_TOKEN = 'enterprise-token';
    }
    global.fetch = vi.fn();

    await expect(ghCreateRepo('teamai', 'cli')).rejects.toThrow(/Cannot retrieve GitHub token/);
    expect(global.fetch).not.toHaveBeenCalled();
  });
});

// ─── ghPrCreate (API fallback path) ─────────────────────

describe('ghPrCreate via REST API', () => {
  const originalFetch = global.fetch;
  const originalEnv = { ...process.env };

  beforeEach(() => {
    vi.clearAllMocks();
    mockedResolveCliPath.mockReturnValue(null);
    // no gh CLI (resolver -> null) → should use API
    process.env.GITHUB_TOKEN = 'ghp_test';
  });

  afterEach(() => {
    global.fetch = originalFetch;
    process.env = { ...originalEnv };
  });

  it('creates PR and returns html_url', async () => {
    global.fetch = vi.fn(async () => {
      return new Response(
        JSON.stringify({
          number: 42,
          html_url: 'https://github.com/org/repo/pull/42',
        }),
        { status: 201 },
      );
    }) as never;

    const url = await ghPrCreate({
      repo: 'org/repo',
      source: 'feat/x',
      target: 'master',
      title: 'Feat x',
      description: 'body',
    });

    expect(url).toBe('https://github.com/org/repo/pull/42');
  });

  it('requests reviewers in a separate call when provided, through the API GITHUB_API_URL names', async () => {
    process.env.GITHUB_API_URL = 'https://ghe.example.com/api/v3';
    const calls: string[] = [];
    global.fetch = vi.fn(async (url: string) => {
      calls.push(url);
      if (url.endsWith('/pulls')) {
        return new Response(
          JSON.stringify({ number: 7, html_url: 'https://github.com/org/repo/pull/7' }),
          { status: 201 },
        );
      }
      if (url.includes('/requested_reviewers')) {
        return new Response('{}', { status: 201 });
      }
      return new Response('unexpected', { status: 500 });
    }) as never;

    await ghPrCreate({
      repo: 'org/repo',
      source: 'feat/y',
      target: 'master',
      title: 'Y',
      reviewers: ['alice', 'bob'],
    });

    expect(calls).toEqual([
      'https://ghe.example.com/api/v3/repos/org/repo/pulls',
      'https://ghe.example.com/api/v3/repos/org/repo/pulls/7/requested_reviewers',
    ]);
  });

  it('throws on non-OK response from pulls endpoint', async () => {
    global.fetch = vi.fn(async () => new Response('Validation failed', { status: 422 })) as never;

    await expect(
      ghPrCreate({
        repo: 'org/repo',
        source: 'feat/z',
        target: 'master',
        title: 'Z',
      }),
    ).rejects.toThrow(/422/);
  });
});

// ─── GitHubProvider surface ─────────────────────────────

// ─── ensureGhAuthenticated without a terminal (issue #711) ──

describe('ensureGhAuthenticated without a terminal', () => {
  const originalIsTTY = process.stdin.isTTY;
  const savedToken = { GITHUB_TOKEN: process.env.GITHUB_TOKEN, GH_TOKEN: process.env.GH_TOKEN };

  beforeEach(() => {
    mockedSpawnSync.mockReset();
    mockedResolveCliPath.mockReturnValue('/usr/bin/gh');
    delete process.env.GITHUB_TOKEN;
    delete process.env.GH_TOKEN;
    Object.defineProperty(process.stdin, 'isTTY', { value: false, configurable: true });
    // `gh api user` fails: no session.
    mockedSpawnSync.mockReturnValue({ status: 1, stdout: '', stderr: '' });
  });

  afterEach(() => {
    Object.defineProperty(process.stdin, 'isTTY', { value: originalIsTTY, configurable: true });
    for (const [k, v] of Object.entries(savedToken)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  it('refuses instead of spawning the browser device flow, and names GITHUB_TOKEN', async () => {
    await expect(ensureGhAuthenticated()).rejects.toThrow(/GITHUB_TOKEN/);
    const loginCalls = mockedSpawnSync.mock.calls.filter(
      ([, args]) => Array.isArray(args) && args[0] === 'auth' && args[1] === 'login',
    );
    expect(loginCalls).toHaveLength(0);
  });
});

describe('GitHubProvider', () => {
  it('is the default provider returned when name omitted', () => {
    const p = getProvider();
    expect(p.name).toBe('github');
  });

  it('is returned when getProvider("github") is called', () => {
    const p = getProvider('github');
    expect(p).toBeInstanceOf(GitHubProvider);
  });

  it('returns null for default email domain', () => {
    const p = new GitHubProvider();
    expect(p.getDefaultEmailDomain()).toBeNull();
  });

  it('parseRepoInput delegates to repo-url parser', () => {
    const p = new GitHubProvider();
    const info = p.parseRepoInput('org/repo');
    expect(info.httpsUrl).toBe('https://github.com/org/repo.git');
  });
});
