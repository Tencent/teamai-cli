import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadCommandTable } from '../../scripts/command-table.js';

const { start, logError } = vi.hoisted(() => ({ start: vi.fn(), logError: vi.fn() }));

vi.mock('../ci/extract-mr.js', () => ({ CiExtractMr: { start } }));
vi.mock('@teamai/shared/log', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@teamai/shared/log')>();
  return { ...actual, log: { ...actual.log, error: logError } };
});

describe('teamai ci extract-mr --write-mode', () => {
  beforeEach(() => {
    start.mockReset();
    logError.mockReset();
  });

  afterEach(() => {
    process.exitCode = undefined;
    vi.resetModules();
  });

  async function run(args: string[]): Promise<void> {
    const program = await loadCommandTable();
    await program.parseAsync(['node', 'teamai', 'ci', 'extract-mr', '--url', 'https://gitlab.example/group/app/-/merge_requests/7', ...args]);
  }

  it('refuses an unknown --write-mode value before the run starts', async () => {
    await run(['--write-mode', 'review']);

    expect(logError).toHaveBeenCalledWith('invalid_arguments: --write-mode must be direct or pending-review.');
    expect(process.exitCode).toBe(1);
    expect(start).not.toHaveBeenCalled();
  });

  it('accepts direct', async () => {
    await run(['--write-mode', 'direct']);

    expect(start).toHaveBeenCalled();
    expect(logError).not.toHaveBeenCalled();
  });

  it('accepts pending-review', async () => {
    await run(['--write-mode', 'pending-review']);

    expect(start).toHaveBeenCalled();
    expect(logError).not.toHaveBeenCalled();
  });
});
