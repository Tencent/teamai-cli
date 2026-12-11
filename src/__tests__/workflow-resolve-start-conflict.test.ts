import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { syncScorersThenWorkflows } from '../scorers/team-sync.js';
import type { LocalConfig } from '../types.js';

vi.mock('../config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../config.js')>()),
  loadLocalConfigForScope: vi.fn(),
}));

import { loadLocalConfigForScope } from '../config.js';
import { loadCachedWorkflow, namespaceConflictOf, resolveStart } from '../workflow/cache.js';

const dirs: string[] = [];

function makeConfig(scope: 'project' | 'user'): LocalConfig {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'teamai-resolve-start-'));
  dirs.push(root);
  const repo = path.join(root, 'team-repo');
  fs.mkdirSync(path.join(repo, 'workflows'), { recursive: true });
  fs.mkdirSync(path.join(repo, 'prompts'), { recursive: true });

  return {
    repo: { localPath: repo, remote: 'local', kind: 'self' },
    username: 'tester',
    scope,
    additionalRoles: [],
    projectRoot: root,
    dataHome: path.join(root, 'data'),
  };
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

function initializeGit(repoDir: string): (msg: string) => string {
  git(repoDir, 'init', '--initial-branch=main');
  git(repoDir, 'config', 'user.name', 'TeamAI Test');
  git(repoDir, 'config', 'user.email', 'test@example.com');

  return (msg: string) => {
    git(repoDir, 'add', '.');
    git(repoDir, 'commit', '--allow-empty', '-m', msg);

    return git(repoDir, 'rev-parse', 'HEAD');
  };
}

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }

  vi.mocked(loadLocalConfigForScope).mockReset();
});

const DEPLOY = `schemaVersion: v1alpha1
name: deploy
description: Deploy from namespace.
steps:
  - id: step
    command: echo deploy
`;

describe('resolveStart does not fall back to user scope on a namespace conflict (#2267)', () => {
  it('keeps the project scope and reports no runnable workflow when two namespaces define it', async () => {
    const project = makeConfig('project');
    const projectRepo = project.repo.localPath;
    const commit = initializeGit(projectRepo);
    fs.mkdirSync(path.join(projectRepo, 'workflows', 'ops'), { recursive: true });
    fs.writeFileSync(path.join(projectRepo, 'workflows', 'ops', 'deploy.yaml'), DEPLOY);
    fs.mkdirSync(path.join(projectRepo, 'workflows', 'devops'), { recursive: true });
    fs.writeFileSync(path.join(projectRepo, 'workflows', 'devops', 'deploy.yaml'), DEPLOY);
    commit('define deploy in two namespaces');

    await syncScorersThenWorkflows(project);
    expect(await loadCachedWorkflow(project, 'deploy')).toBeNull();
    expect(await namespaceConflictOf(project, 'deploy')).toBeDefined();

    const user = makeConfig('user');
    const userRepo = user.repo.localPath;
    const userCommit = initializeGit(userRepo);
    fs.writeFileSync(path.join(userRepo, 'workflows', 'deploy.yaml'), DEPLOY.replace('Deploy from namespace.', 'UNIQUE_USER_DEPLOY'));
    userCommit('define deploy in user scope');
    await syncScorersThenWorkflows(user);
    expect((await loadCachedWorkflow(user, 'deploy'))?.definition.description).toBe('UNIQUE_USER_DEPLOY');

    vi.mocked(loadLocalConfigForScope).mockResolvedValue(user as never);

    const resolved = await resolveStart(project, 'deploy');
    expect(resolved.config).toBe(project);
    expect(resolved.workflow).toBeNull();
  });
});
