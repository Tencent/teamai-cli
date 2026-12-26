import { describe, it, expect, vi, beforeEach, afterEach, type Mock } from 'vitest';

// Provider modules import the logger; stub it so importing has no side effects.
vi.mock('@teamai/shared/log', () => ({
  log: { info: vi.fn(), success: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), dim: vi.fn() },
  spinner: () => ({
    start: vi.fn().mockReturnThis(),
    succeed: vi.fn().mockReturnThis(),
    fail: vi.fn().mockReturnThis(),
    info: vi.fn().mockReturnThis(),
    warn: vi.fn().mockReturnThis(),
  }),
}));

// Stub child_process so cnbRepoClone tests can assert git invocations without a
// real git/cnb binary. execSync is only used by isCnbInstalled (not exercised
// here) but must exist so the module loads.
vi.mock('node:child_process', () => ({
  spawnSync: vi.fn(),
  execSync: vi.fn(),
}));

// cnb not installed: cnbExec answers status 127, so the CLI fallback auth path
// says "not authenticated" deterministically on every platform.
vi.mock('@teamai/shared/cli-path', () => ({ resolveCliPath: vi.fn(() => null) }));

import { spawnSync } from 'node:child_process';
import { detectProvider, getProvider } from '../providers/registry.js';
import { CNBProvider } from '../providers/cnb/index.js';
import { cnbParseRepoInput, cnbRepoClone, cnbIsAuthenticated, getCnbToken, CNB_HOST, assertCnbApiOk } from '../providers/cnb/cnb-cli.js';

const mockedSpawnSync = spawnSync as Mock;

describe('CNB provider registration', () => {
  it('detects cnb.cool URLs (https and ssh) as the cnb provider', () => {
    expect(detectProvider('https://cnb.cool/acme/harness')).toBe('cnb');
    expect(detectProvider('https://cnb.cool/acme/harness.git')).toBe('cnb');
    expect(detectProvider('git@cnb.cool:acme/harness.git')).toBe('cnb');
  });

  it('the factory returns a CNBProvider named "cnb"', () => {
    const p = getProvider('cnb');
    expect(p).toBeInstanceOf(CNBProvider);
    expect(p.name).toBe('cnb');
    expect(p.getDefaultEmailDomain()).toBeNull();
  });
});

describe('cnbParseRepoInput', () => {
  it('parses a bare owner/repo', () => {
    expect(cnbParseRepoInput('acme/harness')).toEqual({
      owner: 'acme',
      repo: 'harness',
      httpsUrl: `https://${CNB_HOST}/acme/harness.git`,
      projectId: encodeURIComponent('acme/harness'),
    });
  });

  it('parses a full URL and strips scheme/host/.git/trailing slash', () => {
    const r = cnbParseRepoInput('https://cnb.cool/acme/harness.git/');
    expect(r.owner).toBe('acme');
    expect(r.repo).toBe('harness');
  });

  it('treats a nested group path as owner = everything but the last segment', () => {
    const r = cnbParseRepoInput('acme/backend/harness');
    expect(r.owner).toBe('acme/backend');
    expect(r.repo).toBe('harness');
    expect(r.projectId).toBe(encodeURIComponent('acme/backend/harness'));
  });

  it('rejects input without an owner', () => {
    expect(() => cnbParseRepoInput('harness')).toThrow(/Invalid CNB repo/);
  });

  it('refuses a URL naming another host instead of silently retargeting it to cnb.cool', () => {
    // `init --provider cnb <foreign URL>` used to drop the host and clone
    // cnb.cool/octocat/hello-world — a different real repo — without a word.
    expect(() => cnbParseRepoInput('https://github.com/octocat/hello-world')).toThrow(
      /Refusing to parse a repo URL on "github.com" as CNB/,
    );
    expect(() => cnbParseRepoInput('git@gitlab.com:acme/repo.git')).toThrow(/Refusing to parse/);
    expect(() => cnbParseRepoInput('ssh://git@git.woa.com/acme/repo.git')).toThrow(/Refusing to parse/);
  });

  it('parses an ssh:// URL of its own host without garbage segments', () => {
    const r = cnbParseRepoInput('ssh://git@cnb.cool/acme/backend/harness.git');
    expect(r.owner).toBe('acme/backend');
    expect(r.repo).toBe('harness');
  });

  it('parses an scp-style URL with a non-git username of its own host', () => {
    const r = cnbParseRepoInput('dev@cnb.cool:acme/harness.git');
    expect(r.owner).toBe('acme');
    expect(r.repo).toBe('harness');
  });
});

describe('assertCnbApiOk', () => {
  it('passes 2xx responses through', () => {
    expect(() => assertCnbApiOk('status: 201\ndata:\n  name: r', 'create-repo')).not.toThrow();
    expect(() => assertCnbApiOk('{"status": 200}', 'post-pull')).not.toThrow();
  });

  it('throws on a 4xx even though the CLI exits 0, surfacing errmsg', () => {
    const body = '{"status":412,"data":{"errcode":9,"errmsg":"Cannot delete this resource via Open API"}}';
    expect(() => assertCnbApiOk(body, 'delete-repo')).toThrow(/HTTP 412.*Cannot delete/);
  });

  it('is a no-op when the output carries no HTTP status', () => {
    expect(() => assertCnbApiOk('some human text', 'x')).not.toThrow();
  });
});

describe('cnbRepoClone credential persistence', () => {
  beforeEach(() => {
    mockedSpawnSync.mockReset();
  });
  afterEach(() => {
    delete process.env.CNB_TOKEN;
    delete process.env.CNB_ACCESS_TOKEN;
  });

  it('persists the cnb git-credential helper into the cloned repo on the interactive path', () => {
    // No CNB_TOKEN → interactive path. First spawnSync is `git clone`; the
    // second is `git config --local credential.helper`.
    mockedSpawnSync
      .mockReturnValueOnce({ status: 0, stdout: '', stderr: '' }) // clone
      .mockReturnValueOnce({ status: 0, stdout: '', stderr: '' }); // config

    cnbRepoClone('acme/harness', '/tmp/clone');

    // First call: the clone itself, scoped to this one invocation via -c.
    const cloneCall = mockedSpawnSync.mock.calls[0];
    expect(cloneCall[0]).toEqual('git');
    expect(cloneCall[1]).toContain('-c');
    expect(cloneCall[1]).toContain('credential.helper=!cnb git-credential');
    expect(cloneCall[1]).toContain('clone');
    expect(cloneCall[1]).toContain(`https://${CNB_HOST}/acme/harness.git`);

    // Second call: persist the helper into the repo's local config so later
    // push/pull auth without prompting. cwd must point at the clone.
    const cfgCall = mockedSpawnSync.mock.calls[1];
    expect(cfgCall[0]).toEqual('git');
    expect(cfgCall[1]).toEqual(['config', '--local', 'credential.helper', '!cnb git-credential']);
    expect(cfgCall[2]?.cwd).toBe('/tmp/clone');
  });

  it('puts the long-path option ahead of the clone subcommand on Windows', () => {
    process.env.CNB_TOKEN = 'tok123';
    mockedSpawnSync.mockReturnValue({ status: 0, stdout: '', stderr: '' });
    const platformSpy = vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');

    try {
      cnbRepoClone('acme/harness', '/tmp/clone');
    } finally {
      platformSpy.mockRestore();
    }

    const cloneCall = mockedSpawnSync.mock.calls[0];
    expect(cloneCall[1].slice(0, 2)).toEqual(['-c', 'core.longpaths=true']);
  });

  it('embeds the token in the clone URL and skips the helper-config step (CI path)', () => {
    process.env.CNB_TOKEN = 'tok123';
    mockedSpawnSync.mockReturnValue({ status: 0, stdout: '', stderr: '' });

    cnbRepoClone('acme/harness', '/tmp/clone');

    // Only one git invocation — the clone — with creds baked into the URL.
    expect(mockedSpawnSync).toHaveBeenCalledTimes(1);
    const cloneCall = mockedSpawnSync.mock.calls[0];
    expect(cloneCall[1]).toContain(`clone`);
    expect(cloneCall[1]).toContain(`https://cnb:tok123@${CNB_HOST}/acme/harness.git`);
    // No `git config --local credential.helper` follow-up.
    expect(mockedSpawnSync.mock.calls.some(
      (c) => c[1]?.[0] === 'config' && c[1]?.includes('credential.helper'),
    )).toBe(false);
  });

  it('still throws CnbRepoNotFoundError when the remote does not exist', async () => {
    mockedSpawnSync.mockReturnValue({ status: 128, stdout: '', stderr: 'Repository not found' });
    const { CnbRepoNotFoundError } = await import('../providers/cnb/cnb-cli.js');
    expect(() => cnbRepoClone('acme/missing', '/tmp/clone')).toThrow(CnbRepoNotFoundError);
  });

  it('succeeds and persists the helper when exit status is 0 even if output mentions 404 or not found', () => {
    mockedSpawnSync
      .mockReturnValueOnce({ status: 0, stdout: '', stderr: "Cloning into '/tmp/team-404'...\nremote: Counting objects: 404, done." })
      .mockReturnValueOnce({ status: 0, stdout: '', stderr: '' });

    expect(() => cnbRepoClone('acme/team-404', '/tmp/team-404')).not.toThrow();
    expect(mockedSpawnSync).toHaveBeenCalledTimes(2);
    expect(mockedSpawnSync.mock.calls[1][1]).toEqual(['config', '--local', 'credential.helper', '!cnb git-credential']);
  });

  it('reports git clone failure rather than CnbRepoNotFoundError when a non-404 failure mentions digits containing 404', async () => {
    mockedSpawnSync.mockReturnValue({
      status: 128,
      stdout: '',
      stderr: "Cloning into '/tmp/team-1404'...\nfatal: Authentication failed",
    });
    const { CnbRepoNotFoundError } = await import('../providers/cnb/cnb-cli.js');
    let err: unknown;
    try {
      cnbRepoClone('acme/team-1404', '/tmp/team-1404');
    } catch (e) {
      err = e;
    }
    expect(err).not.toBeInstanceOf(CnbRepoNotFoundError);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toMatch(/git clone failed/);
  });

  it('trims a CRLF-carried token before embedding it in the clone URL', () => {
    // A token file checked out with CRLF (or `$(cat token)` against one) leaves
    // a trailing \r; git rejects the control character in the URL before any
    // auth runs, so the clone fails even though the token itself is valid.
    process.env.CNB_TOKEN = 'tok123\r';
    mockedSpawnSync.mockReturnValue({ status: 0, stdout: '', stderr: '' });

    cnbRepoClone('acme/harness', '/tmp/clone');

    const cloneCall = mockedSpawnSync.mock.calls[0];
    expect(cloneCall[1]).toContain(`https://cnb:tok123@${CNB_HOST}/acme/harness.git`);
  });
});

describe('getCnbToken blank and dirty values', () => {
  beforeEach(() => {
    delete process.env.CNB_TOKEN;
    delete process.env.CNB_ACCESS_TOKEN;
  });

  afterEach(() => {
    delete process.env.CNB_TOKEN;
    delete process.env.CNB_ACCESS_TOKEN;
  });

  it('returns a clean token as is', () => {
    process.env.CNB_TOKEN = 'tok123';

    expect(getCnbToken()).toBe('tok123');
  });

  it('falls back to CNB_ACCESS_TOKEN when CNB_TOKEN is unset', () => {
    process.env.CNB_ACCESS_TOKEN = 'alt123';

    expect(getCnbToken()).toBe('alt123');
  });

  it('an empty CNB_TOKEN falls through to a valid CNB_ACCESS_TOKEN', () => {
    // CI declares CNB_TOKEN with an unset secret: `??` skips only null, so the
    // empty string used to shadow the valid alias entirely.
    process.env.CNB_TOKEN = '';
    process.env.CNB_ACCESS_TOKEN = 'alt123';

    expect(getCnbToken()).toBe('alt123');
  });

  it('a whitespace-only CNB_TOKEN reads as absent', () => {
    process.env.CNB_TOKEN = '   ';

    expect(getCnbToken()).toBeNull();
  });

  it('trims a CRLF-carried token', () => {
    process.env.CNB_TOKEN = 'tok123\r\n';

    expect(getCnbToken()).toBe('tok123');
  });

  it('returns null when neither alias holds a value', () => {
    expect(getCnbToken()).toBeNull();
  });

  it('a blank CNB_TOKEN does not authenticate by itself', () => {
    // Without a usable token the answer must come from the cnb CLI's own login
    // state (absent here), not from the whitespace in the variable.
    process.env.CNB_TOKEN = ' ';

    expect(cnbIsAuthenticated()).toBe(false);
  });
});

// Runs last on purpose: its `vi.resetModules()` invalidates the static imports
// this file's earlier describes hold, so it must follow them. CNB_HOST is read
// once at module load, so the override cases re-import the module per test, the
// pattern cnb-login-host.test.ts uses throughout.
describe('cnbParseRepoInput on a self-hosted CNB host', () => {
  beforeEach(() => {
    process.env.TEAMAI_CNB_HOST = 'cnb.internal.example.com';
    vi.resetModules();
  });

  afterEach(() => {
    delete process.env.TEAMAI_CNB_HOST;
    vi.resetModules();
  });

  it('accepts the configured host and still refuses another platform', async () => {
    const { cnbParseRepoInput: parse, CNB_HOST: host } = await import('../providers/cnb/cnb-cli.js');

    expect(host).toBe('cnb.internal.example.com');
    const r = parse('https://cnb.internal.example.com/acme/harness.git');
    expect(`${r.owner}/${r.repo}`).toBe('acme/harness');
    expect(() => parse('https://github.com/octocat/hello-world')).toThrow(/Refusing to parse/);
    // Under an override the public platform is just another host.
    expect(() => parse('https://cnb.cool/acme/harness')).toThrow(/Refusing to parse/);
  });
});
