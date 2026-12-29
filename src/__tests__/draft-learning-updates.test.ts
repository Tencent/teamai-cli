import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import YAML from 'yaml';
import { DraftLearningUpdates } from '../maintenance/quality-update.js';
import type { UserVotesV2 } from '../types.js';

let repo: string;
let votesDir: string;

beforeEach(() => {
  repo = fs.mkdtempSync(path.join(os.tmpdir(), 'teamai-draft-updates-'));
  votesDir = path.join(repo, 'votes');
  fs.mkdirSync(votesDir);
});

afterEach(() => {
  fs.rmSync(repo, { recursive: true, force: true });
});

/** Two members recalled `docId` often and adopted it never. */
function recalledOften(docId: string): void {
  for (const user of ['alice', 'bob']) {
    const votes: UserVotesV2 = { version: 2, votes: { [docId]: { recalled_count: 3, upvoted_count: 0, last_recalled_at: '2026-10-01T00:00:00Z' } }, deltas: {} };
    fs.writeFileSync(path.join(votesDir, `${user}.yaml`), YAML.stringify(votes));
  }
}

describe('the stale step of teamai-draft-learning-updates', () => {
  it('finds a skill, which recall names after its directory', async () => {
    fs.mkdirSync(path.join(repo, 'skills', 'deploy'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'skills', 'deploy', 'SKILL.md'), '---\nname: deploy\n---\nDeploy it.\n');
    recalledOften('deploy');

    const { entries } = await DraftLearningUpdates.stale(votesDir, repo, { min_recalled: 5, max_upvoted: 1, min_users: 2, max_related: 5 });

    expect(entries).toEqual([{
      doc_id: 'deploy', path: path.join(repo, 'skills', 'deploy', 'SKILL.md'), type: 'skills', recalled_count: 6, upvoted_count: 0, user_count: 2,
    }]);
  });
});

describe('context and writeDraft containment', () => {
  it('reads and writes a draft for a valid entry inside docs/', async () => {
    const docPath = path.join(repo, 'docs', 'guide.md');
    fs.mkdirSync(path.dirname(docPath), { recursive: true });
    fs.writeFileSync(docPath, '# Original guide\n');

    const ctx = await DraftLearningUpdates.context(
      { path: docPath, docId: 'guide' },
      votesDir,
      [],
      { limit: 5, repoPath: repo },
    );
    expect(ctx.content).toBe('# Original guide\n');

    const { draft } = await DraftLearningUpdates.writeDraft(docPath, '# Updated guide\n', repo);
    expect(draft).toBe(`${docPath}.draft.md`);
    expect(fs.readFileSync(draft, 'utf-8')).toBe('# Updated guide\n');
  });

  it('rejects context and writeDraft for paths outside knowledge roots', async () => {
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'teamai-draft-outside-'));
    const outsideFile = path.join(outsideDir, 'secret.md');
    fs.writeFileSync(outsideFile, 'TOP_SECRET\n');
    const gitConfig = path.join(repo, '.git', 'config');
    fs.mkdirSync(path.dirname(gitConfig), { recursive: true });
    fs.writeFileSync(gitConfig, '[core]\n');

    try {
      await expect(
        DraftLearningUpdates.context(
          { path: outsideFile, docId: 'secret' },
          votesDir,
          [],
          { limit: 5, repoPath: repo },
        ),
      ).rejects.toThrow(/outside|containment|traversal/i);

      await expect(
        DraftLearningUpdates.context(
          { path: gitConfig, docId: 'config' },
          votesDir,
          [],
          { limit: 5, repoPath: repo },
        ),
      ).rejects.toThrow(/outside|containment|traversal/i);

      await expect(
        DraftLearningUpdates.writeDraft(outsideFile, 'pwned', repo),
      ).rejects.toThrow(/outside|containment|traversal/i);
      expect(fs.existsSync(`${outsideFile}.draft.md`)).toBe(false);

      await expect(
        DraftLearningUpdates.writeDraft(path.join(repo, 'docs'), 'pwned', repo),
      ).rejects.toThrow(/outside|containment|traversal/i);
      expect(fs.existsSync(`${path.join(repo, 'docs')}.draft.md`)).toBe(false);
    } finally {
      fs.rmSync(outsideDir, { recursive: true, force: true });
    }
  });

  it('rejects context and writeDraft when traversing through an escaping symlinked directory', async () => {
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'teamai-draft-link-outside-'));
    const outsideFile = path.join(outsideDir, 'secret.md');
    fs.writeFileSync(outsideFile, 'LINKED_SECRET\n');

    const docsDir = path.join(repo, 'docs');
    fs.mkdirSync(docsDir, { recursive: true });
    const linkDir = path.join(docsDir, 'linked');
    fs.symlinkSync(outsideDir, linkDir, process.platform === 'win32' ? 'junction' : 'dir');
    const escapedPath = path.join(linkDir, 'secret.md');

    try {
      await expect(
        DraftLearningUpdates.context(
          { path: escapedPath, docId: 'linked/secret' },
          votesDir,
          [],
          { limit: 5, repoPath: repo },
        ),
      ).rejects.toThrow(/outside|containment|traversal/i);

      await expect(
        DraftLearningUpdates.writeDraft(escapedPath, 'pwned', repo),
      ).rejects.toThrow(/outside|containment|traversal/i);
      expect(fs.existsSync(`${outsideFile}.draft.md`)).toBe(false);
    } finally {
      fs.rmSync(outsideDir, { recursive: true, force: true });
    }
  });
});
