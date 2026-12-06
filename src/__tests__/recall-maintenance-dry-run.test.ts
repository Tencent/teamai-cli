import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadCommandTable } from '../../scripts/command-table.js';

// `recall maintenance` and `recall promote` declare their own `--dry-run`, but
// the root program declares one too, and Commander gives it to the root
// wherever it appears. These actions read only their own options, so a preview
// pruned, drafted and promoted for real (#900). They are driven through the
// real command table here, because that is where the flag went missing.
vi.mock('../migrate.js', () => ({
  maybeMigrate: vi.fn(async () => undefined),
  queueKeptInCheckout: vi.fn(async () => null),
}));
vi.mock('../config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../config.js')>()),
  autoDetectInit: vi.fn(async () => ({
    localConfig: { repo: { localPath: '/team-repo', remote: 'owner/repo' }, username: 'dev' },
    teamConfig: { team: 'demo', repo: 'owner/repo' },
  })),
}));
const candidate = { filename: 'l.md', path: '/l.md', confidence: 0.05, lastActivity: '', reason: 'low', docId: 'l' };
vi.mock('../maintenance/index.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../maintenance/index.js')>()),
  resolveMaintenancePaths: vi.fn(async () => ({
    repoPath: '/team-repo', votesDir: '/votes', learningsWriteDir: '/learnings', learningsReadDirs: ['/learnings'],
  })),
  findPruneCandidates: vi.fn(async () => [candidate]),
  executePrune: vi.fn(async (_dir: string, _c: unknown, o: { dryRun?: boolean }) =>
    (o.dryRun ? { archived: 0, removed: 0, changed: [] } : { archived: 0, removed: 1, changed: ['/l.md'] })),
  computeAllConfidence: vi.fn(async () => new Map([['l', 0.9]])),
  writeBackConfidence: vi.fn(async () => ['/learnings/l.md']),
  findStaleEntries: vi.fn(async () => [{ path: '/team-repo/docs/a.md' }]),
  reportStaleEntries: vi.fn(),
  findRelatedAdoptedLearnings: vi.fn(async () => []),
  findPromotionCandidates: vi.fn(async () => [{ ...candidate, suggestedCategory: 'docs' }]),
  writePromotion: vi.fn(async () => ({ targetPath: '/team-repo/docs/l.md', relativePath: 'docs/l.md' })),
}));
vi.mock('../utils/learnings-publish.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../utils/learnings-publish.js')>()),
  publishLearningsMaintenance: vi.fn(async () => ({ status: 'published' })),
}));
vi.mock('../workflow-commands.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../workflow-commands.js')>()),
  runShortcut: vi.fn(async () => undefined),
}));
vi.mock('@teamai/shared/log', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@teamai/shared/log')>()),
  log: { info: vi.fn(), success: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), dim: vi.fn() },
}));

beforeEach(() => {
  vi.stubEnv('TEAMAI_COMMAND_TABLE_ONLY', '1');
});

afterEach(() => {
  process.exitCode = undefined;
  vi.unstubAllEnvs();
  vi.resetModules();
  vi.clearAllMocks();
});

async function run(args: string[]): Promise<void> {
  const program = await loadCommandTable();
  await program.parseAsync(['node', 'teamai', ...args]);
}

async function mocks() {
  return {
    ...(await import('../maintenance/index.js')),
    ...(await import('../utils/learnings-publish.js')),
    ...(await import('../config.js')),
    ...(await import('../workflow-commands.js')),
  };
}

const PREVIEWS: Array<[string, string[]]> = [
  ['recall maintenance --prune --dry-run', ['recall', 'maintenance', '--prune', '--dry-run']],
  ['--dry-run recall maintenance --prune', ['--dry-run', 'recall', 'maintenance', '--prune']],
  ['recall maintenance --confidence-writeback --dry-run', ['recall', 'maintenance', '--confidence-writeback', '--dry-run']],
  ['recall maintenance --update-quality --dry-run', ['recall', 'maintenance', '--update-quality', '--dry-run']],
  ['recall promote <id> --dry-run', ['recall', 'promote', 'l', '--dry-run']],
];

describe('recall maintenance and recall promote under --dry-run (#900)', () => {
  it.each(PREVIEWS)('%s loads, changes and publishes nothing', async (_label, args) => {
    await run(args);
    const m = await mocks();
    expect(m.autoDetectInit).toHaveBeenCalledWith(undefined, { dryRun: true });
    for (const call of vi.mocked(m.executePrune).mock.calls) expect(call[2]).toMatchObject({ dryRun: true });
    for (const call of vi.mocked(m.writePromotion).mock.calls) expect(call[2]).toMatchObject({ dryRun: true });
    for (const call of vi.mocked(m.writeBackConfidence).mock.calls) expect(call[3]).toMatchObject({ dryRun: true });
    expect(m.runShortcut).not.toHaveBeenCalled();
    expect(m.publishLearningsMaintenance).not.toHaveBeenCalled();
  });

  // The positive control: the same commands without the flag do reach the
  // write, so the assertions above are not passing on a path that never gets there.
  it.each([
    ['recall maintenance --prune', ['recall', 'maintenance', '--prune']],
    ['recall maintenance --confidence-writeback', ['recall', 'maintenance', '--confidence-writeback']],
  ])('%s still publishes without the flag', async (_label, args) => {
    await run(args);
    const m = await mocks();
    expect(m.publishLearningsMaintenance).toHaveBeenCalledTimes(1);
  });

  it('recall promote <id> starts its run without the flag', async () => {
    await run(['recall', 'promote', 'l', '--category', 'docs']);
    const m = await mocks();
    expect(m.runShortcut).toHaveBeenCalledWith({ workflow: 'teamai-promote-learning', inputs: { learning: 'l', category: 'docs' }, command: 'teamai recall promote l', json: false });
  });

  it.each(['candidate', 'category', 'publish', 'mark'])('recall promote %s starts the run of the learning of that name', async (learning) => {
    await run(['recall', 'promote', learning]);
    const m = await mocks();
    expect(m.runShortcut).toHaveBeenCalledWith({ workflow: 'teamai-promote-learning', inputs: { learning, category: '' }, command: `teamai recall promote ${learning}`, json: false });
  });

  it('recall maintenance --update-quality starts its run without the flag, writing under the knowledge checkout', async () => {
    await run(['recall', 'maintenance', '--update-quality']);
    const m = await mocks();
    expect(m.runShortcut).toHaveBeenCalledWith({ workflow: 'teamai-draft-learning-updates', inputs: { knowledge_root: '/team-repo' }, command: 'teamai recall maintenance --update-quality', json: false });
  });
});

describe('recall maintenance takes one mode and the flags that go with it', () => {
  const mocksOf = async () => ({
    ...(await import('../maintenance/index.js')),
    ...(await import('@teamai/shared/log')),
    ...(await import('../config.js')),
    ...(await import('../workflow-commands.js')),
  });

  it('fails when no mode is given instead of printing usage and exiting 0', async () => {
    await run(['recall', 'maintenance']);
    const m = await mocksOf();
    expect(m.log.error).toHaveBeenCalledWith(expect.stringContaining('Pass one of --prune, --confidence-writeback or --update-quality'));
    expect(process.exitCode).toBe(1);
  });

  it('refuses two modes instead of running the first and dropping the rest', async () => {
    await run(['recall', 'maintenance', '--prune', '--confidence-writeback']);
    const m = await mocksOf();
    expect(m.log.error).toHaveBeenCalledWith(expect.stringContaining('--prune and --confidence-writeback'));
    expect(m.executePrune).not.toHaveBeenCalled();
    expect(m.writeBackConfidence).not.toHaveBeenCalled();
    expect(m.autoDetectInit).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
  });

  it.each([
    ['--threshold', '0.2', '--prune'],
    ['--archive', undefined, '--prune'],
  ])('refuses %s without --prune', async (flag, value, mode) => {
    const args = ['recall', 'maintenance', '--confidence-writeback', flag];

    if (value !== undefined) args.push(value);
    await run(args);
    const m = await mocksOf();
    expect(m.log.error).toHaveBeenCalledWith(expect.stringContaining(`${flag} belongs to ${mode}`));
    expect(m.writeBackConfidence).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
  });

  it('refuses --json without --update-quality', async () => {
    await run(['recall', 'maintenance', '--prune', '--json']);
    const m = await mocksOf();
    expect(m.log.error).toHaveBeenCalledWith(expect.stringContaining('--json belongs to --update-quality'));
    expect(m.executePrune).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
  });

  it('runs the mode the flag belongs to', async () => {
    await run(['recall', 'maintenance', '--prune', '--threshold', '0.2', '--archive', '--dry-run']);
    const m = await mocksOf();

    expect(m.log.error).not.toHaveBeenCalledWith(expect.stringContaining('belongs to'));
    expect(m.executePrune).toHaveBeenCalledTimes(1);
    expect(process.exitCode).toBeUndefined();
  });
});
