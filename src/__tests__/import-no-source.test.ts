import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@teamai/shared/log', () => ({
  log: { info: vi.fn(), success: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), dim: vi.fn() },
}));

import { log } from '@teamai/shared/log';
import { importCmd } from '../import.js';

const noSource = {} as Parameters<typeof importCmd>[0];

afterEach(() => {
  process.exitCode = undefined;
  vi.clearAllMocks();
});

describe('import without a source', () => {
  it('fails instead of printing a hint and exiting 0', async () => {
    await importCmd(noSource);

    expect(log.error).toHaveBeenCalledWith(expect.stringContaining('Pass an import source'));
    expect(process.exitCode).toBe(1);
  });

  it('names every source, --from-claude included', async () => {
    await importCmd(noSource);

    for (const flag of ['--dir', '--from-repo', '--from-repo-list', '--from-org', '--from-mr', '--from-iwiki', '--from-tools', '--from-claude']) {
      expect(vi.mocked(log.error).mock.calls.flat().join('\n')).toContain(flag);
    }
  });
});
