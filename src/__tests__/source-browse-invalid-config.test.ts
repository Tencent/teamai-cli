import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import YAML from 'yaml';

vi.mock('@teamai/shared/log', () => ({
  log: {
    debug: vi.fn(),
    dim: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
    success: vi.fn(),
    warn: vi.fn(),
  },
  spinner: vi.fn(() => ({
    start: vi.fn().mockReturnThis(),
    succeed: vi.fn().mockReturnThis(),
    fail: vi.fn().mockReturnThis(),
  })),
}));

vi.mock('../update.js', () => ({
  acquireLock: vi.fn().mockResolvedValue(true),
  releaseLock: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../utils/git.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../utils/git.js')>()),
  pullRepo: vi.fn().mockRejectedValue(new Error('not a git repository')),
}));

import { sourceBrowse } from '../source.js';
import { log } from '@teamai/shared/log';

describe('teamai source browse (#2239)', () => {
  const sourceUrl = 'https://source.test/current/skills.git';
  let home: string;

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'teamai-source-browse-'));
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
    vi.clearAllMocks();
    process.exitCode = undefined;
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    process.exitCode = undefined;
    fs.rmSync(home, { recursive: true, force: true });
  });

  function seedTeam(repoPath: string): void {
    fs.mkdirSync(path.join(home, '.teamai'), { recursive: true });
    fs.writeFileSync(path.join(home, '.teamai', 'config.yaml'), YAML.stringify({
      repo: { localPath: repoPath, remote: 'https://example.test/acme/team.git' },
      username: 'tester',
      scope: 'user',
    }));
    fs.writeFileSync(path.join(repoPath, 'teamai.yaml'), YAML.stringify({
      team: 'acme',
      repo: 'https://example.test/acme/team.git',
      provider: 'git',
      reviewers: [],
      sources: [{ name: 'current', repo: sourceUrl }],
      toolPaths: { claude: { skills: '.claude/skills' } },
    }));
  }

  it('refuses an unreadable source teamai.yaml instead of reporting the source has none', async () => {
    const repoPath = path.join(home, 'team-repo');
    fs.mkdirSync(repoPath);
    seedTeam(repoPath);

    const sourceId = createHash('sha256').update(sourceUrl.trim()).digest('hex');
    const sourceRepo = path.join(home, '.teamai', 'source-repos', sourceId, 'repo');
    fs.mkdirSync(sourceRepo, { recursive: true });
    fs.writeFileSync(path.join(sourceRepo, 'teamai.yaml'), 'team: [unclosed\n');

    await sourceBrowse('current', {});

    expect(process.exitCode).toBe(1);
    expect(log.error).toHaveBeenCalledWith(expect.stringContaining('teamai.yaml'));
    expect(log.warn).not.toHaveBeenCalledWith(expect.stringContaining('has no teamai.yaml'));
  });
});
