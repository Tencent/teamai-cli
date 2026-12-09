import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@teamai/shared/log', () => ({
  log: { info: vi.fn(), success: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), dim: vi.fn() },
  spinner: vi.fn(() => ({ start: vi.fn().mockReturnThis(), succeed: vi.fn(), fail: vi.fn() })),
}));

import { log } from '@teamai/shared/log';
import { importCmd } from '../import.js';

describe('import with no source', () => {
  beforeEach(() => {
    process.exitCode = undefined;
    vi.clearAllMocks();
  });

  afterEach(() => {
    process.exitCode = undefined;
  });

  it('exits 1 and names every source including --from-claude on stderr', async () => {
    await importCmd({});

    expect(log.error).toHaveBeenCalledWith(expect.stringContaining('Please specify import source'));
    expect(log.error).toHaveBeenCalledWith(expect.stringContaining('--from-claude'));
    expect(process.exitCode).toBe(1);
  });
});
