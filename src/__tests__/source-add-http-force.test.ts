import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@teamai/shared/log', () => ({
  log: { info: vi.fn(), success: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), dim: vi.fn() },
  spinner: vi.fn(() => ({ start: vi.fn().mockReturnThis(), succeed: vi.fn(), fail: vi.fn() })),
}));
vi.mock('../config.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../config.js')>(),
  autoDetectInit: vi.fn(),
  detectProjectConfig: vi.fn(async () => null),
  loadLocalConfig: vi.fn(async () => ({ repo: { kind: 'git' } })),
}));
vi.mock('../local-agent.js', () => ({
  assertHttpEndpoint: vi.fn(),
  initLocalAgentHttp: vi.fn(async () => undefined),
}));
vi.mock('../known-agents.js', () => ({
  normalizeAgentList: vi.fn(() => []),
}));

import { initLocalAgentHttp } from '../local-agent.js';
import { sourceAddHttp } from '../source.js';

describe('source add-http forwards --force', () => {
  beforeEach(() => {
    vi.mocked(initLocalAgentHttp).mockClear();
    process.exitCode = undefined;
  });

  afterEach(() => {
    process.exitCode = undefined;
    vi.restoreAllMocks();
  });

  it('does not replace without --force', async () => {
    await sourceAddHttp('https://example.test/api', { token: 'hk-user' });

    expect(initLocalAgentHttp).toHaveBeenCalledTimes(1);
    expect(vi.mocked(initLocalAgentHttp).mock.calls[0][0].force).toBeFalsy();
  });

  it('forwards --force when given', async () => {
    await sourceAddHttp('https://example.test/api', { token: 'hk-user', force: true });

    expect(initLocalAgentHttp).toHaveBeenCalledWith(expect.objectContaining({ force: true }));
  });
});
