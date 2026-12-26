import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs-extra';

import { log } from '@teamai/shared/log';
import { localCheckoutSlug, remoteRepoSlug } from '../import-codebase.js';
import { normalizeRepoUrlForCompare } from '../utils/git.js';
import { importCodebase } from './helpers/import-codebase.js';

/**
 * `getRepoSlug` flattens a nested owner with `-`, so `gitlab/group/subgroup/repo`
 * and the flat `gitlab/group-subgroup/repo` both ask for
 * `gitlab__group-subgroup__repo`. The second import used to refuse to replace
 * the first one's evidence. A repository-keyed suffix keeps both codebases.
 */

const temps: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of temps.splice(0)) fs.removeSync(dir);
});

function temp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

function digest(repoUrl: string): string {
  return createHash('sha256').update(normalizeRepoUrlForCompare(repoUrl)).digest('hex');
}

function manifest(wikiRoot: string, slug: string, repoUrl: string): void {
  fs.outputJsonSync(path.join(wikiRoot, 'evidence', 'code', slug, 'source-manifest.json'), { repoUrl });
}

const slug = 'gitlab__group-subgroup__repo';
const nested = 'https://gitlab.com/group/subgroup/repo.git';
const flat = 'https://gitlab.com/group-subgroup/repo.git';

describe('remoteRepoSlug: two owners flatten to one slug', () => {
  it('keeps the canonical slug when nothing is published there', async () => {
    const wikiRoot = path.join(temp('teamai-slug-collision-'), 'teamwiki');

    expect(await remoteRepoSlug({ slug, repoUrl: nested, wikiRoot })).toBe(slug);
  });

  it('keeps the canonical slug for the repository that already owns it, whatever the URL spelling', async () => {
    const wikiRoot = path.join(temp('teamai-slug-collision-'), 'teamwiki');
    manifest(wikiRoot, slug, 'git@gitlab.com:group/subgroup/repo.git');

    expect(await remoteRepoSlug({ slug, repoUrl: nested, wikiRoot })).toBe(slug);
  });

  it('moves the second repository to a stable slug keyed on its URL', async () => {
    const wikiRoot = path.join(temp('teamai-slug-collision-'), 'teamwiki');
    manifest(wikiRoot, slug, nested);
    const suffixed = `${slug}-${digest(flat).slice(0, 8)}`;

    expect(await remoteRepoSlug({ slug, repoUrl: flat, wikiRoot })).toBe(suffixed);
    expect(await remoteRepoSlug({ slug, repoUrl: `ssh://git@gitlab.com/group-subgroup/repo.git`, wikiRoot })).toBe(suffixed);
  });

  it('falls back to the full digest when the short suffix holds another repository', async () => {
    const wikiRoot = path.join(temp('teamai-slug-collision-'), 'teamwiki');
    manifest(wikiRoot, slug, nested);
    manifest(wikiRoot, `${slug}-${digest(flat).slice(0, 8)}`, 'https://gitlab.com/someone/else.git');

    expect(await remoteRepoSlug({ slug, repoUrl: flat, wikiRoot })).toBe(`${slug}-${digest(flat)}`);
  });

  it('refuses rather than replaces when every suffix is taken by another repository', async () => {
    const wikiRoot = path.join(temp('teamai-slug-collision-'), 'teamwiki');
    manifest(wikiRoot, slug, nested);
    manifest(wikiRoot, `${slug}-${digest(flat).slice(0, 8)}`, 'https://gitlab.com/someone/else.git');
    manifest(wikiRoot, `${slug}-${digest(flat)}`, 'https://gitlab.com/another/repo.git');

    await expect(remoteRepoSlug({ slug, repoUrl: flat, wikiRoot })).rejects.toThrow('Not replacing them');
  });

  it('keeps the suffix a colliding checkout published under, warning only once', async () => {
    const wikiRoot = path.join(temp('teamai-slug-collision-'), 'teamwiki');
    const warn = vi.spyOn(log, 'warn').mockImplementation(() => {});
    manifest(wikiRoot, slug, nested);
    const suffixed = `${slug}-${digest(flat).slice(0, 8)}`;

    expect(await remoteRepoSlug({ slug, repoUrl: flat, wikiRoot })).toBe(suffixed);
    expect(warn).toHaveBeenCalledTimes(1);

    manifest(wikiRoot, suffixed, flat);
    warn.mockClear();
    expect(await remoteRepoSlug({ slug, repoUrl: flat, wikiRoot })).toBe(suffixed);
    expect(warn).not.toHaveBeenCalled();
  });
});

describe('a --dir checkout whose slug collides with another repository', () => {
  function checkout(parent: string, name: string, origin: string): string {
    const dir = path.join(parent, name);
    fs.outputFileSync(path.join(dir, `${name}.ts`), `export const name = '${name}';\n`);
    const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, stdio: 'ignore' });

    git('init', '--quiet');
    git('symbolic-ref', 'HEAD', 'refs/heads/main');
    git('config', 'user.email', 'test@example.invalid');
    git('config', 'user.name', 'Test');
    git('remote', 'add', 'origin', origin);
    git('add', '.');
    git('commit', '--quiet', '-m', 'init');
    return dir;
  }

  it('publishes both repositories instead of refusing the second one', async () => {
    const parent = temp('teamai-slug-collision-');
    const wikiRoot = path.join(temp('teamai-slug-collision-wiki-'), 'teamwiki');
    const a = checkout(parent, 'a', nested);
    const b = checkout(parent, 'b', flat);

    const slugA = await localCheckoutSlug({ sourceDir: a, slug, wikiRoot });
    expect(await importCodebase({ sourceDir: a, slug: slugA, wikiRoot, skipEnrich: true, repoUrl: nested })).toBe(true);

    const slugB = await localCheckoutSlug({ sourceDir: b, slug, wikiRoot });
    expect(await importCodebase({ sourceDir: b, slug: slugB, wikiRoot, skipEnrich: true, repoUrl: flat })).toBe(true);

    expect(slugA).toBe(slug);
    expect(slugB).toBe(`${slug}-${digest(flat).slice(0, 8)}`);
    expect(fs.readJsonSync(path.join(wikiRoot, 'evidence', 'code', slugA, 'source-manifest.json')).repoUrl).toBe(nested);
    expect(fs.readJsonSync(path.join(wikiRoot, 'evidence', 'code', slugB, 'source-manifest.json')).repoUrl).toBe(flat);
  });
});
