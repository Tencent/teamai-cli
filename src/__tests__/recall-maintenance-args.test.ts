import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadCommandTable } from '../../scripts/command-table.js';

const { logError, logInfo } = vi.hoisted(() => ({ logError: vi.fn(), logInfo: vi.fn() }));
vi.mock('@teamai/shared/log', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@teamai/shared/log')>();
  return { ...actual, log: { ...actual.log, error: logError, info: logInfo } };
});

async function runMaintenance(args: string[]): Promise<void> {
  const program = await loadCommandTable();
  await program.parseAsync(['node', 'teamai', 'recall', 'maintenance', ...args]);
}

describe('recall maintenance mode validation', () => {
  beforeEach(() => {
    logError.mockReset();
    logInfo.mockReset();
  });

  afterEach(() => {
    process.exitCode = undefined;
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it('a bare call fails with exit 1 and names the modes', async () => {
    await runMaintenance([]);

    expect(logError).toHaveBeenCalledWith(expect.stringContaining('--prune'));
    expect(logError).toHaveBeenCalledWith(expect.stringContaining('--confidence-writeback'));
    expect(logError).toHaveBeenCalledWith(expect.stringContaining('--update-quality'));
    expect(process.exitCode).toBe(1);
  });

  it('refuses more than one mode and names them', async () => {
    await runMaintenance(['--prune', '--confidence-writeback']);

    expect(logError).toHaveBeenCalledWith(expect.stringContaining('--prune'));
    expect(logError).toHaveBeenCalledWith(expect.stringContaining('--confidence-writeback'));
    expect(process.exitCode).toBe(1);
  });

  it('refuses --threshold without --prune', async () => {
    await runMaintenance(['--threshold', '0.5']);

    expect(logError).toHaveBeenCalledWith(expect.stringContaining('--threshold'));
    expect(process.exitCode).toBe(1);
  });

  it('refuses --archive without --prune', async () => {
    await runMaintenance(['--archive']);

    expect(logError).toHaveBeenCalledWith(expect.stringContaining('--archive'));
    expect(process.exitCode).toBe(1);
  });

  it('refuses --json without --update-quality', async () => {
    await runMaintenance(['--json']);

    expect(logError).toHaveBeenCalledWith(expect.stringContaining('--json'));
    expect(process.exitCode).toBe(1);
  });
});
