import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@teamai/shared/log', () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), success: vi.fn(), dim: vi.fn() },
}));

import { ImportLearnings } from '../import-local.js';
import { splitFrontmatter } from '../utils/frontmatter.js';

const TODAY = new Date().toISOString().slice(0, 10);

/** The classify step's result for a file, as teamai-import-learnings passes it. */
function classified(file: string, type: 'rule' | 'doc' | 'learning', title: string, tags: string[]) {
  return { item: { path: file, file }, outputs: { type, title, summary: `Summary of ${title}`, tags, personal: false } };
}

/**
 * An imported item's title and tags reach the frontmatter of the file `write-learnings` writes: they are written so
 * the repo's own frontmatter reader parses them back. A title or tag with a double quote, a backslash, or a newline
 * is what an AI classification, a file name, or a review note plausibly holds.
 */
describe('teamai import write-learnings frontmatter', () => {
  let repo: string;

  beforeEach(() => {
    vi.clearAllMocks();
    repo = fs.mkdtempSync(path.join(os.tmpdir(), 'teamai-import-frontmatter-'));
  });

  afterEach(() => fs.rmSync(repo, { recursive: true, force: true }));

  it('writes a title that holds a double quote so its frontmatter parses back with the title and tags intact', async () => {
    const title = 'Error in "fetchUser" call';
    const tags = ['api', 'rule "quoted"'];
    const { written } = await ImportLearnings.writeLearnings({
      classified: JSON.stringify([classified('/r/a.md', 'rule', title, tags)]),
      reviewed: '',
      target: repo,
      byType: 'true',
    });

    expect(written).toEqual([path.join(repo, 'rules', `${TODAY}-error-in-fetchuser-call.md`)]);
    const { data, valid, body } = splitFrontmatter(fs.readFileSync(written[0]!, 'utf8'));

    expect(valid).toBe(true);
    expect(data.title).toBe(title);
    expect(data.tags).toEqual(tags);
    expect(data.type).toBe('rule');
    expect(body.trim()).toBe(`Summary of ${title}`);
  });

  it('writes a title that holds a backslash without breaking the frontmatter block', async () => {
    const title = 'C:\\Users\\dev notes';
    const { written } = await ImportLearnings.writeLearnings({
      classified: JSON.stringify([classified('/r/b.md', 'doc', title, [])]),
      reviewed: '',
      target: repo,
      byType: 'true',
    });

    expect(written).toEqual([path.join(repo, 'docs', `${TODAY}-c-users-dev-notes.md`)]);
    const { data, valid } = splitFrontmatter(fs.readFileSync(written[0]!, 'utf8'));

    expect(valid).toBe(true);
    expect(data.title).toBe(title);
  });

  it('writes a title that holds a newline as one valid frontmatter line', async () => {
    const title = 'Two-line\ntitle';
    const { written } = await ImportLearnings.writeLearnings({
      classified: JSON.stringify([classified('/r/c.md', 'learning', title, [])]),
      reviewed: '',
      target: repo,
      byType: 'true',
    });

    expect(written).toEqual([path.join(repo, 'learnings', `${TODAY}-two-line-title.md`)]);
    const { data, valid } = splitFrontmatter(fs.readFileSync(written[0]!, 'utf8'));

    expect(valid).toBe(true);
    expect(data.title).toBe(title);
  });
});
