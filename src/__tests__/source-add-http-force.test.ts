import { afterEach, describe, expect, it, vi } from 'vitest';

// `source add-http --force` overwrites an existing HTTP source config; the
// local agent refuses that replacement without it. The source command used to
// pass force: true whatever the command line said, so the option never ran and
// a second `add-http` replaced the endpoint unasked.
vi.mock('@teamai/shared/log', () => ({
  log: { info: vi.fn(), success: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), dim: vi.fn() },
  spinner: vi.fn(),
}));
vi.mock('../config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../config.js')>()),
  detectProjectConfig: vi.fn(async () => undefined),
  loadLocalConfig: vi.fn(async () => undefined),
}));
vi.mock('../local-agent.js', () => ({
  assertHttpEndpoint: vi.fn(),
  initLocalAgentHttp: vi.fn(async () => undefined),
  describeLocalAgent: vi.fn(),
  removeLocalAgentHttp: vi.fn(),
}));

import { initLocalAgentHttp } from '../local-agent.js';
import { sourceAddHttp } from '../source.js';

afterEach(() => {
  process.exitCode = undefined;
  vi.clearAllMocks();
});

describe('source add-http --force', () => {
  it('asks the local agent to keep an existing source unless --force is given', async () => {
    await sourceAddHttp('https://example.test/api', {});

    expect(initLocalAgentHttp).toHaveBeenCalledWith(expect.objectContaining({ force: false }));
  });

  it('forwards --force', async () => {
    await sourceAddHttp('https://example.test/api', { force: true });

    expect(initLocalAgentHttp).toHaveBeenCalledWith(expect.objectContaining({ force: true }));
  });
});
