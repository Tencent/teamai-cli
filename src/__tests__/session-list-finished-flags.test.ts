import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadCommandTable } from '../../scripts/command-table.js';

// `session list` runs one of three listings: the team's pushed sessions, the
// finished sessions of this machine (--finished), or the sessions a suite could
// take a task from (--suite). Flags of the --finished listing used to be dropped
// by the other two, which listed something else and exited 0.
vi.mock('../migrate.js', () => ({
  maybeMigrate: vi.fn(async () => undefined),
  queueKeptInCheckout: vi.fn(async () => null),
}));
vi.mock('../config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../config.js')>()),
  detectProjectConfig: vi.fn(async () => undefined),
  loadLocalConfig: vi.fn(async () => undefined),
}));
vi.mock('../session-flow/session-cmd-shared.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../session-flow/session-cmd-shared.js')>()),
  resolveRepoRoot: vi.fn(async () => {
    throw new Error('resolveRepoRoot must not run when the listing already refused a flag');
  }),
}));

const { resolveRepoRoot } = await import('../session-flow/session-cmd-shared.js');

let errors: string[] = [];

beforeEach(() => {
  vi.stubEnv('TEAMAI_COMMAND_TABLE_ONLY', '1');
  errors = [];
  vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
    errors.push(args.map(String).join(' '));
  });
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
});

afterEach(() => {
  process.exitCode = undefined;
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.resetModules();
});

async function run(args: string[]): Promise<void> {
  const program = await loadCommandTable();
  await program.parseAsync(['node', 'teamai', ...args]);
}

describe('session list refuses the finished-session flags it would not read', () => {
  it.each([
    ['--publish', 'never'],
    ['--idle', '1h'],
    ['--within', '3d'],
    ['--scorers', '[]'],
  ])('refuses %s without --finished', async (flag, value) => {
    await run(['session', 'list', flag, value]);

    expect(errors.join('\n')).toContain(`${flag} needs --finished`);
    expect(resolveRepoRoot).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
  });

  it('refuses --json when no listing prints JSON', async () => {
    await run(['session', 'list', '--json']);

    expect(errors.join('\n')).toContain('--json needs --finished or --suite');
    expect(resolveRepoRoot).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
  });

  it('still accepts --json with --suite', async () => {
    await run(['session', 'list', '--suite', 'benchmarks/fix-auth', '--json']);

    expect(errors.join('\n')).not.toContain('--json needs');
  });
});
