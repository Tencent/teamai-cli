import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import path from 'node:path';
import os from 'node:os';
import fse from 'fs-extra';

vi.mock('../config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../config.js')>()),
  detectProjectConfig: vi.fn(),
  loadLocalConfig: vi.fn(),
}));

const logMocks = vi.hoisted(() => ({
  info: vi.fn(),
  success: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
  dim: vi.fn(),
}));
vi.mock('@teamai/shared/log', () => ({
  log: logMocks,
  setStderrOnly: vi.fn(() => undefined),
}));

import { scriptRun } from '../script-commands.js';
import { detectProjectConfig, loadLocalConfig } from '../config.js';

describe('script run — a teamai.yaml that cannot be read', () => {
  let repoDir: string;
  const errors = () => logMocks.error.mock.calls.map((c) => String(c[0])).join('\n');

  beforeEach(async () => {
    repoDir = await fse.mkdtemp(path.join(os.tmpdir(), 'teamai-script-run-'));
    vi.clearAllMocks();
    vi.mocked(detectProjectConfig).mockResolvedValue({
      repo: { localPath: repoDir, remote: 'https://github.com/team/repo.git' },
      username: 'tester',
      updatePolicy: 'auto',
      additionalRoles: [],
      scope: 'user',
    } as unknown as Awaited<ReturnType<typeof detectProjectConfig>>);
    vi.mocked(loadLocalConfig).mockResolvedValue(null);
  });

  afterEach(async () => {
    process.exitCode = undefined;
    await fse.remove(repoDir);
  });

  it('names the file rather than claiming the team declares no such script', async () => {
    await fse.writeFile(path.join(repoDir, 'teamai.yaml'), 'team: [ broken\n');

    await expect(scriptRun('postPull')).rejects.toThrow('teamai.yaml');

    expect(errors()).not.toContain('does not declare scripts.postPull');
    expect(process.exitCode).toBeUndefined();
  });

  it('still says the team declares none when there is no teamai.yaml', async () => {
    await scriptRun('postPull');

    expect(errors()).toContain('This team does not declare scripts.postPull.');
    expect(process.exitCode).toBe(1);
  });
});
