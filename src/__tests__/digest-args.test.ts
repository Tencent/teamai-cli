import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadCommandTable } from '../../scripts/command-table.js';

const { generateDigest, print, logError } = vi.hoisted(() => ({
  generateDigest: vi.fn(),
  print: vi.fn(),
  logError: vi.fn(),
}));

vi.mock('../digest.js', () => ({ generateDigest }));
vi.mock('../digest-failures.js', () => ({ DigestFailures: { print } }));
vi.mock('@teamai/shared/log', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@teamai/shared/log')>();
  return { ...actual, log: { ...actual.log, error: logError } };
});

describe('teamai digest --suite/--proposal need --scorer', () => {
  beforeEach(() => {
    generateDigest.mockReset();
    print.mockReset();
    logError.mockReset();
  });

  afterEach(() => {
    process.exitCode = undefined;
    vi.resetModules();
  });

  async function run(args: string[]): Promise<void> {
    const program = await loadCommandTable();
    await program.parseAsync(['node', 'teamai', 'digest', ...args]);
  }

  it('refuses --suite without --scorer', async () => {
    await run(['--suite', 'benchmarks/other']);

    expect(logError).toHaveBeenCalledWith('invalid_arguments: --suite and --proposal describe the improvement --scorer asks for. Add --scorer.');
    expect(process.exitCode).toBe(1);
    expect(generateDigest).not.toHaveBeenCalled();
    expect(print).not.toHaveBeenCalled();
  });

  it('refuses --proposal without --scorer', async () => {
    await run(['--proposal', 'feat/regressions']);

    expect(logError).toHaveBeenCalledWith('invalid_arguments: --suite and --proposal describe the improvement --scorer asks for. Add --scorer.');
    expect(process.exitCode).toBe(1);
    expect(generateDigest).not.toHaveBeenCalled();
    expect(print).not.toHaveBeenCalled();
  });

  it('still refuses --scorer without --json', async () => {
    await run(['--scorer', 'judge']);

    expect(logError).toHaveBeenCalledWith('invalid_arguments: --scorer and --proposal print with --json. Add --json.');
    expect(process.exitCode).toBe(1);
    expect(generateDigest).not.toHaveBeenCalled();
    expect(print).not.toHaveBeenCalled();
  });

  it('--scorer with --json defaults --suite to benchmarks/regressions', async () => {
    await run(['--json', '--scorer', 'judge']);

    expect(print).toHaveBeenCalledWith({ improvement: { scorer: 'judge', suite: 'benchmarks/regressions', proposal: undefined } });
    expect(logError).not.toHaveBeenCalled();
  });

  it('--scorer with --json honors an explicit --suite', async () => {
    await run(['--json', '--scorer', 'judge', '--suite', 'benchmarks/other']);

    expect(print).toHaveBeenCalledWith({ improvement: { scorer: 'judge', suite: 'benchmarks/other', proposal: undefined } });
    expect(logError).not.toHaveBeenCalled();
  });
});
