import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadCommandTable } from '../../scripts/command-table.js';

const { logError } = vi.hoisted(() => ({ logError: vi.fn() }));
vi.mock('@teamai/shared/log', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@teamai/shared/log')>();
  return { ...actual, log: { ...actual.log, error: logError } };
});

async function runCodebase(args: string[]): Promise<void> {
  const program = await loadCommandTable();
  await program.parseAsync(['node', 'teamai', 'codebase', ...args]);
}

describe('codebase reporting flags without a mode', () => {
  beforeEach(() => {
    logError.mockReset();
  });

  afterEach(() => {
    process.exitCode = undefined;
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it.each([['--json'], ['--severity', 'high'], ['--output', 'out'], ['--project', 'slug']])(
    'refuses %s with invalid_arguments and exit 1',
    async (...args) => {
      await runCodebase(args);

      expect(logError).toHaveBeenCalledWith(expect.stringContaining('invalid_arguments'));
      expect(process.exitCode).toBe(1);
    },
  );

  it('still accepts --severity info alone as the lint default is not a mode flag', async () => {
    // `--severity` defaults to `info`; naming it alone carries no information,
    // so it must not be treated as an explicit reporting flag (#2220).
    await runCodebase(['--severity', 'info']);

    expect(logError).not.toHaveBeenCalled();
  });
});
