/**
 * A self-mode knowledge worktree shares the member's refs and config, so a run
 * that pushes a branch or moves one must put them back (#1880). Real git: the
 * branch refs and `branch.*` config are the member's, not a mock's.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { simpleGit } from 'simple-git';

import { withKnowledgeWorktree } from '../utils/reports-branch.js';
import { KNOWLEDGE_WORKTREE_DIRNAME, type LocalConfig } from '../types.js';

let tmp: string;
let origin: string;
let project: string;
let config: LocalConfig;

const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
const configGet = (cwd: string, key: string): string => {
  try {
    return git(cwd, 'config', '--get', key);
  } catch {
    return '';
  }
};

beforeEach(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'teamai-knowledge-self-'));

  const seed = path.join(tmp, 'seed');
  fs.mkdirSync(seed);
  const seedGit = simpleGit(seed);
  await seedGit.init(['--initial-branch=main']);
  await seedGit.addConfig('user.email', 't@t.com');
  await seedGit.addConfig('user.name', 't');
  fs.writeFileSync(path.join(seed, 'teamai.yaml'), 'team: acme\n');
  await seedGit.add(['.']);
  await seedGit.commit('init');

  origin = path.join(tmp, 'origin.git');
  await simpleGit().clone(seed, origin, ['--bare']);
  project = path.join(tmp, 'business-repo');
  await simpleGit().clone(origin, project);
  git(project, 'config', 'user.email', 't@t.com');
  git(project, 'config', 'user.name', 't');
  fs.mkdirSync(path.join(project, '.teamai'), { recursive: true });
  config = {
    repo: { localPath: path.join(project, '.teamai'), remote: origin, kind: 'self', businessRepoRoot: project },
    username: 'alice',
    scope: 'user',
    additionalRoles: [],
  } as LocalConfig;
});

afterEach(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

describe('withKnowledgeWorktree in self mode', () => {
  it('takes a branch the run made and puts a branch it moved back', async () => {
    const before = git(project, 'rev-parse', 'main');
    git(project, 'checkout', '-q', '-b', 'review');
    git(project, 'checkout', '-q', 'main');
    git(project, 'config', 'branch.review.remote', 'origin');
    git(project, 'config', 'branch.review.merge', 'refs/heads/main');

    await withKnowledgeWorktree(config, async () => {
      const wt = path.join(project, '.teamai', KNOWLEDGE_WORKTREE_DIRNAME);
      const wtGit = simpleGit(wt);
      // A push branch, as pushRepoBranch leaves it.
      await wtGit.checkoutLocalBranch('teamai/push/test/1');
      fs.writeFileSync(path.join(wt, 'pushed.txt'), 'x');
      await wtGit.add(['pushed.txt']);
      await wtGit.commit('push');
      await wtGit.push(['-u', 'origin', 'teamai/push/test/1']);
      // A member branch the run moved, as push --branch leaves it.
      await wtGit.checkout('review');
      fs.writeFileSync(path.join(wt, 'review.txt'), 'y');
      await wtGit.add(['review.txt']);
      await wtGit.commit('move review');
      await wtGit.push(['-u', 'origin', 'review']);
    });

    expect(git(project, 'rev-parse', 'review')).toBe(before);
    expect(configGet(project, 'branch.review.remote')).toBe('origin');
    expect(configGet(project, 'branch.review.merge')).toBe('refs/heads/main');
    expect(() => git(project, 'show-ref', '--verify', 'refs/heads/teamai/push/test/1')).toThrow();
    expect(configGet(project, 'branch.teamai/push/test/1.remote')).toBe('');
    expect(configGet(project, 'branch.teamai/push/test/1.merge')).toBe('');
  });

  it('retains an unrelated branch and upstream created during the run', async () => {
    await withKnowledgeWorktree(config, async () => {
      // A concurrent member action can create a branch while the knowledge run
      // is active. It is unrelated even when it points at an origin commit.
      git(project, 'branch', 'personal-checkpoint', 'origin/main');
      git(project, 'config', 'branch.personal-checkpoint.remote', 'origin');
      git(project, 'config', 'branch.personal-checkpoint.merge', 'refs/heads/main');
    });

    expect(git(project, 'rev-parse', 'personal-checkpoint')).toBe(git(project, 'rev-parse', 'origin/main'));
    expect(configGet(project, 'branch.personal-checkpoint.remote')).toBe('origin');
    expect(configGet(project, 'branch.personal-checkpoint.merge')).toBe('refs/heads/main');
  });

  it('keeps a branch the run made when origin does not hold its commits', async () => {
    await withKnowledgeWorktree(config, async () => {
      const wt = path.join(project, '.teamai', KNOWLEDGE_WORKTREE_DIRNAME);
      const wtGit = simpleGit(wt);
      await wtGit.checkoutLocalBranch('teamai/push/unpushed');
      fs.writeFileSync(path.join(wt, 'x.txt'), 'x');
      await wtGit.add(['x.txt']);
      await wtGit.commit('not pushed');
    });

    expect(git(project, 'rev-parse', '--verify', 'refs/heads/teamai/push/unpushed')).toBeTruthy();
  });
});
