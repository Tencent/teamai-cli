import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CODE_COLLECTION_VERSION,
  SourceManifestSchema,
  gitDiffNameStatus,
} from '../wiki-engine/code-knowledge/code-collector.js';
import { detectCodeIncrementalChanges } from '../wiki-engine/code-knowledge/code-incremental.js';

const temps: string[] = [];

afterEach(() => {
  for (const dir of temps.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function tempDir(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  temps.push(dir);
  return dir;
}

function makeCleanRepo(): { repo: string; head: string } {
  const repo = tempDir('teamai-headsha-repo-');
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' });
  git('init', '--quiet');
  git('config', 'user.email', 'test@example.invalid');
  git('config', 'user.name', 'Test');
  fs.writeFileSync(path.join(repo, 'index.ts'), 'export const value = 1;\n');
  git('add', '.');
  git('commit', '--quiet', '-m', 'init');
  const head = git('rev-parse', 'HEAD').trim();
  return { repo, head };
}

describe('SourceManifestSchema', () => {
  it('keeps the ingested MRs the next import carries forward when one entry is malformed', () => {
    const manifest = SourceManifestSchema.parse({
      ingestedMrs: [{ url: 'https://git.example.com/team/app/-/merge_requests/1', at: '2026-10-01T00:00:00.000Z' }, { url: 2 }],
    });

    expect(manifest.ingestedMrs).toEqual([{ url: 'https://git.example.com/team/app/-/merge_requests/1', at: '2026-10-01T00:00:00.000Z' }]);
  });

  it('drops non-hex or option-like headSha values and keeps valid commit SHAs', () => {
    expect(SourceManifestSchema.parse({ headSha: '--output=/tmp/clobbered' }).headSha).toBeUndefined();
    expect(SourceManifestSchema.parse({ headSha: '-p' }).headSha).toBeUndefined();
    expect(SourceManifestSchema.parse({ headSha: 'HEAD~1' }).headSha).toBeUndefined();
    expect(SourceManifestSchema.parse({ headSha: 'abc' }).headSha).toBeUndefined();

    const shortSha = 'deadbee';
    const sha1 = 'a'.repeat(40);
    const sha256 = '0123456789abcdef'.repeat(4);
    expect(SourceManifestSchema.parse({ headSha: shortSha }).headSha).toBe(shortSha);
    expect(SourceManifestSchema.parse({ headSha: sha1 }).headSha).toBe(sha1);
    expect(SourceManifestSchema.parse({ headSha: sha256 }).headSha).toBe(sha256);
  });
});

describe('gitDiffNameStatus & detectCodeIncrementalChanges commit SHA guard', () => {
  it('refuses option-like SHAs in gitDiffNameStatus without writing --output targets', async () => {
    const { repo, head } = makeCleanRepo();
    const victimDir = tempDir('teamai-headsha-victim-');
    const victim = path.join(victimDir, 'precious.txt');
    fs.writeFileSync(victim, 'precious content\n');

    expect(await gitDiffNameStatus(repo, `--output=${victim}`, head)).toBeNull();
    expect(await gitDiffNameStatus(repo, head, `--output=${victim}`)).toBeNull();
    expect(fs.readFileSync(victim, 'utf8')).toBe('precious content\n');
  });

  it('diffs two valid commit SHAs normally', async () => {
    const { repo, head: first } = makeCleanRepo();
    const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' });
    fs.writeFileSync(path.join(repo, 'index.ts'), 'export const value = 2;\n');
    fs.writeFileSync(path.join(repo, 'added.ts'), 'export const added = true;\n');
    git('add', '.');
    git('commit', '--quiet', '-m', 'second');
    const second = git('rev-parse', 'HEAD').trim();

    expect(await gitDiffNameStatus(repo, first, second)).toEqual({
      added: ['added.ts'],
      changed: ['index.ts'],
      deleted: [],
    });
  });

  it('ignores an option-like headSha in source-manifest.json and falls back to sha256 without touching external files', async () => {
    const { repo } = makeCleanRepo();
    const victimDir = tempDir('teamai-headsha-victim-');
    const victim = path.join(victimDir, 'precious.txt');
    fs.writeFileSync(victim, 'precious content\n');

    const manifestPath = path.join(victimDir, 'source-manifest.json');
    fs.writeFileSync(
      manifestPath,
      JSON.stringify({
        version: CODE_COLLECTION_VERSION,
        headSha: `--output=${victim}`,
        files: [],
      }),
    );

    const changes = await detectCodeIncrementalChanges(repo, manifestPath, 'demo');

    expect(fs.readFileSync(victim, 'utf8')).toBe('precious content\n');
    expect(changes.added).toEqual(['index.ts']);
  });
});
