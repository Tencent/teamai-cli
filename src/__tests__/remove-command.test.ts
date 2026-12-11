import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mockSaveStateForScope = vi.fn();
vi.mock('../config.js', () => ({
  autoDetectInit: vi.fn().mockResolvedValue({
    localConfig: {
      repo: { localPath: '/tmp/team-repo', remote: 'https://example.test/team/repo.git', kind: 'git' },
      username: 'alice', scope: 'user', additionalRoles: [],
    },
    teamConfig: { team: 't', repo: 'https://example.test/team/repo.git', provider: 'git', reviewers: [], toolPaths: {} },
  }),
  loadStateForScope: vi.fn().mockResolvedValue({ placedAgents: {}, pendingPushes: [], pushedSkills: [] }),
  saveStateForScope: (...args: unknown[]) => mockSaveStateForScope(...args),
}));
vi.mock('../read-only.js', () => ({ assertNotReadOnly: vi.fn() }));
const gitMocks = vi.hoisted(() => ({
  pullRepo: vi.fn().mockResolvedValue('up to date'),
  pushRepoBranch: vi.fn().mockResolvedValue(true),
  checkoutMaster: vi.fn(),
  generateBranchName: vi.fn().mockReturnValue('teamai/push/alice/1'),
  unusedBranchName: vi.fn().mockResolvedValue('teamai/push/alice/1'),
}));
vi.mock('../utils/git.js', () => gitMocks);
vi.mock('../utils/pending-push.js', () => ({
  // A placement merged since the last run: the records change and must be saved.
  reconcilePlacementRecords: vi.fn().mockResolvedValue(true),
}));
const pushMocks = vi.hoisted(() => ({
  createPrWithFallback: vi.fn().mockResolvedValue('https://example.test/team/repo/pull/1'),
  providerOpensPullRequests: vi.fn().mockReturnValue(true),
}));
vi.mock('../push.js', () => ({
  createPrWithFallback: pushMocks.createPrWithFallback,
  filterExistingTopLevelPaths: vi.fn(),
  providerOpensPullRequests: pushMocks.providerOpensPullRequests,
}));
const handler = {
  scanTeamForPull: vi.fn().mockResolvedValue([{ name: 'vr', type: 'agents' }]),
  scanLocalForPush: vi.fn().mockResolvedValue([]),
  publishedNameFor: vi.fn().mockResolvedValue(null),
  removeItem: vi.fn().mockResolvedValue(['agents/fe/vr.yaml', 'agents/be/vr.yaml']),
};
vi.mock('../resources/index.js', () => ({ getHandler: () => handler }));
const spinMocks = vi.hoisted(() => ({ succeed: vi.fn(), fail: vi.fn() }));
vi.mock('@teamai/shared/log', () => ({
  log: { info: vi.fn(), success: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
  spinner: vi.fn(() => ({ start: vi.fn().mockReturnThis(), succeed: spinMocks.succeed, fail: spinMocks.fail })),
}));

const { remove } = await import('../remove.js');
const { log } = await import('@teamai/shared/log');

/**
 * `publishedNameFor` reads the placement records back from disk. When a
 * placement merged but its record could not be saved, the bare name the author
 * types falls back to the stem, and removing that stem removes the agent from
 * every namespace (#649 review). So `remove` stops instead.
 */
describe('teamai remove when the placement records cannot be saved', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.exitCode = undefined;
    mockSaveStateForScope.mockRejectedValue(Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' }));
  });
  afterEach(() => { process.exitCode = undefined; });

  it('removes nothing and exits 1', async () => {
    await remove('agents', ['vr'], { force: true });

    expect(handler.removeItem).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
    expect(vi.mocked(log.error).mock.calls.flat().join(' ')).toContain('Nothing was removed');
  });
});

/**
 * Agents deploy flattened, so the team scan names them by bare stem. A machine
 * with no placement record could only type that stem, which removes the agent
 * from every namespace (#649 review). `<ns>/<stem>` names one of them, and a
 * bare stem that means several is refused rather than guessed.
 */
describe('teamai remove agents names one agent, not a stem every namespace shares', () => {
  const vrIn = (namespace: string) => ({ name: 'vr', type: 'agents', namespace, relativePath: `agents/${namespace}/vr.yaml` });

  beforeEach(() => {
    vi.clearAllMocks();
    process.exitCode = undefined;
    mockSaveStateForScope.mockResolvedValue(undefined);
    handler.publishedNameFor.mockResolvedValue(null);
    handler.removeItem.mockResolvedValue(['agents/fe/vr.yaml']);
  });
  afterEach(() => { process.exitCode = undefined; });

  it('refuses a bare stem that names agents in several namespaces', async () => {
    handler.scanTeamForPull.mockResolvedValue([vrIn('fe'), vrIn('be')]);

    await remove('agents', ['vr'], { force: true });

    expect(handler.removeItem).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
    expect(vi.mocked(log.error).mock.calls.flat().join(' ')).toContain('fe/vr, be/vr');
  });

  it('removes exactly the agent a namespaced name gives', async () => {
    handler.scanTeamForPull.mockResolvedValue([vrIn('fe'), vrIn('be')]);

    await remove('agents', ['fe/vr'], { force: true });

    expect(handler.removeItem).toHaveBeenCalledTimes(1);
    expect(handler.removeItem.mock.calls[0]?.[0]).toBe('fe/vr');
  });

  it('resolves a bare stem that only one namespace has to that namespaced agent', async () => {
    handler.scanTeamForPull.mockResolvedValue([vrIn('fe')]);

    await remove('agents', ['vr'], { force: true });

    // Named exactly, so the tombstone is `fe/vr`, not a stem other namespaces share.
    expect(handler.removeItem.mock.calls[0]?.[0]).toBe('fe/vr');
  });
});

/**
 * `remove mcp <name>` across mcp/mcp.yaml and mcp/<ns>/mcp.yaml (#707, Q31):
 * the same convention as push. Without a flag the root file is the target when
 * it defines the name, else the one namespace file that does; a flag picks a
 * namespace. Only a name several namespaces define, and the root does not, is
 * refused.
 */
/**
 * A skill's team source is skills/<name> or skills/<ns>/<name>, and the bare
 * name is searched in every namespace the repo holds (#2467). A name the root
 * and a namespace both define is refused rather than taken twice.
 */
describe('teamai remove skills settles a bare name held in several places', () => {
  const skillIn = (namespace?: string) => ({
    name: 'pay-check',
    type: 'skills',
    namespace,
    relativePath: namespace === undefined ? 'skills/pay-check' : `skills/${namespace}/pay-check`,
  });

  beforeEach(() => {
    vi.clearAllMocks();
    process.exitCode = undefined;
    mockSaveStateForScope.mockResolvedValue(undefined);
    handler.publishedNameFor.mockResolvedValue(null);
    handler.removeItem.mockResolvedValue(['skills/payments/pay-check']);
  });
  afterEach(() => { process.exitCode = undefined; });

  it('refuses a bare name that the root and a namespace both define', async () => {
    handler.scanTeamForPull.mockResolvedValue([skillIn(), skillIn('payments')]);

    await remove('skills', ['pay-check'], { force: true });

    expect(handler.removeItem).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
    expect(vi.mocked(log.error).mock.calls.flat().join(' ')).toContain('skills/payments/pay-check');
  });

  it('removes the one source a single namespace holds, under its bare name', async () => {
    handler.scanTeamForPull.mockResolvedValue([skillIn('payments')]);

    await remove('skills', ['pay-check'], { force: true });

    expect(handler.removeItem).toHaveBeenCalledTimes(1);
    expect(handler.removeItem.mock.calls[0]?.[0]).toBe('pay-check');
  });
});

describe('teamai remove mcp picks one file', () => {
  const server = (namespace?: string, name = 'db') => ({
    name,
    type: 'mcp',
    ...(namespace ? { namespace } : {}),
    relativePath: namespace ? `mcp/${namespace}/mcp.yaml` : 'mcp/mcp.yaml',
  });

  beforeEach(() => {
    vi.clearAllMocks();
    process.exitCode = undefined;
    mockSaveStateForScope.mockResolvedValue(undefined);
    handler.publishedNameFor.mockResolvedValue(null);
    handler.removeItem.mockResolvedValue(['mcp/mcp.yaml']);
  });
  afterEach(() => { process.exitCode = undefined; });

  it('targets the root file when the root defines the name, even beside namespace files', async () => {
    handler.scanTeamForPull.mockResolvedValue([server(), server('checkout'), server('billing')]);

    await remove('mcp', ['db'], { force: true });

    expect(handler.removeItem).toHaveBeenCalledTimes(1);
    expect(handler.removeItem.mock.calls[0]?.[0]).toBe('db');
    expect(process.exitCode).toBeUndefined();
  });

  it('targets the one namespace file that defines the name when the root does not', async () => {
    handler.scanTeamForPull.mockResolvedValue([server('checkout')]);

    await remove('mcp', ['db'], { force: true });

    expect(handler.removeItem.mock.calls[0]?.[0]).toBe('checkout/db');
  });

  it('refuses a name several namespaces define and the root does not, listing them', async () => {
    handler.scanTeamForPull.mockResolvedValue([server('checkout'), server('billing')]);

    await remove('mcp', ['db'], { force: true });

    expect(handler.removeItem).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
    const errors = vi.mocked(log.error).mock.calls.flat().join(' ');
    expect(errors).toContain('mcp/checkout/mcp.yaml, mcp/billing/mcp.yaml');
    expect(errors).toContain('--role <ns> or --project <id>');
  });

  it('names where each namespace defines the name, a server folder by its directory (#1787)', async () => {
    handler.scanTeamForPull.mockResolvedValue([{ name: 'db', type: 'mcp', namespace: 'checkout', relativePath: 'mcp/checkout/db' }, server('billing')]);

    await remove('mcp', ['db'], { force: true });

    expect(handler.removeItem).not.toHaveBeenCalled();
    expect(vi.mocked(log.error).mock.calls.flat().join(' ')).toContain('(mcp/checkout/db, mcp/billing/mcp.yaml)');
  });

  it('targets the namespace --role names, even when the root defines the name', async () => {
    handler.scanTeamForPull.mockResolvedValue([server(), server('checkout')]);

    await remove('mcp', ['db'], { force: true, role: 'checkout' });

    expect(handler.removeItem.mock.calls[0]?.[0]).toBe('checkout/db');
  });

  // A server may be named after any outcome word, and is still just a name (#862).
  it('removes a root server named "ambiguous"', async () => {
    handler.scanTeamForPull.mockResolvedValue([server(undefined, 'ambiguous')]);

    await remove('mcp', ['ambiguous'], { force: true });

    expect(handler.removeItem).toHaveBeenCalledTimes(1);
    expect(handler.removeItem.mock.calls[0]?.[0]).toBe('ambiguous');
    expect(process.exitCode).toBeUndefined();
  });

  it('refuses "ambiguous" when only several namespaces define it, saying why', async () => {
    handler.scanTeamForPull.mockResolvedValue([server('checkout', 'ambiguous'), server('billing', 'ambiguous')]);

    await remove('mcp', ['ambiguous'], { force: true });

    expect(handler.removeItem).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
    expect(vi.mocked(log.error).mock.calls.flat().join(' ')).toContain('mcp/checkout/mcp.yaml, mcp/billing/mcp.yaml');
  });

  it('skips a name no MCP file defines as not found', async () => {
    handler.scanTeamForPull.mockResolvedValue([server()]);

    await remove('mcp', ['ghost'], { force: true });

    expect(handler.removeItem).not.toHaveBeenCalled();
    expect(vi.mocked(log.warn).mock.calls.flat().join(' ')).toContain('Not found (skipping): ghost');
    expect(vi.mocked(log.error).mock.calls.flat().join(' ')).toContain('No matching resources found to remove');
    expect(process.exitCode).toBe(1);
  });
});

/**
 * A removal that was asked for and did not happen has to fail: a script that
 * chains the next step on `teamai remove` otherwise reads a refusal as done.
 * Each of these printed the reason and exited 0.
 */
describe('teamai remove exits 1 when nothing was removed', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.exitCode = undefined;
    mockSaveStateForScope.mockResolvedValue(undefined);
    handler.publishedNameFor.mockResolvedValue(null);
    handler.scanTeamForPull.mockResolvedValue([{ name: 'vr', type: 'agents' }]);
    handler.removeItem.mockResolvedValue(['agents/fe/vr.yaml']);
  });
  afterEach(() => { process.exitCode = undefined; });

  it('refuses a resource type it cannot remove', async () => {
    await remove('hooks', ['vr'], { force: true });

    expect(process.exitCode).toBe(1);
    expect(vi.mocked(log.error).mock.calls.flat().join(' ')).toContain('Unsupported resource type: hooks');
  });

  it('refuses a call with no names', async () => {
    await remove('agents', [], { force: true });

    expect(process.exitCode).toBe(1);
    expect(vi.mocked(log.error).mock.calls.flat().join(' ')).toContain('No resource names provided');
  });

  it('exits 1 when the handler removed no file', async () => {
    handler.removeItem.mockResolvedValue([]);

    await remove('agents', ['vr'], { force: true });

    expect(process.exitCode).toBe(1);
  });

  // The branch carries the removal, but nothing reviews it: it is not delivered.
  it('exits 1 when the branch is pushed but no pull request opens', async () => {
    pushMocks.createPrWithFallback.mockResolvedValueOnce(null);

    await remove('agents', ['vr'], { force: true });

    expect(process.exitCode).toBe(1);
  });

  // A `git` provider refuses createPullRequest for generic hosts, so null there
  // is the configured answer, not a failure.
  it('stays 0 when the provider opens no pull request at all', async () => {
    pushMocks.providerOpensPullRequests.mockReturnValueOnce(false);
    pushMocks.createPrWithFallback.mockResolvedValueOnce(null);

    await remove('agents', ['vr'], { force: true });

    expect(process.exitCode).toBeUndefined();
  });

  it('exits 1 when the push itself fails', async () => {
    gitMocks.pushRepoBranch.mockRejectedValueOnce(new Error('remote rejected'));

    await remove('agents', ['vr'], { force: true });

    expect(process.exitCode).toBe(1);
    expect(vi.mocked(spinMocks.fail).mock.calls.flat().join(' ')).toContain('Git push failed');
  });

  // Two removals in one second generate one name, and the first leaves its branch behind, so the second's
  // checkout fails with "a branch named ... already exists" unless the name is one nothing has yet (#1740 follow-up).
  it('pushes onto the free branch name, not the one a removal in the same second already took', async () => {
    gitMocks.unusedBranchName.mockResolvedValueOnce('teamai/push/alice/1-2');

    await remove('agents', ['vr'], { force: true });

    expect(gitMocks.unusedBranchName).toHaveBeenCalledWith('/tmp/team-repo', 'alice');
    expect(gitMocks.pushRepoBranch.mock.calls[0]?.[3]).toBe('teamai/push/alice/1-2');
    expect(process.exitCode).toBeUndefined();
  });
});
