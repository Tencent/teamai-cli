import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { publishedHeadSha } from '../import-from-repo.js';

const roots: string[] = [];

function wikiRootWith(slug: string, manifest: unknown): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'teamai-head-sha-'));
  roots.push(root);
  const dir = path.join(root, 'evidence', 'code', slug);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'source-manifest.json'), JSON.stringify(manifest));
  return root;
}

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe('publishedHeadSha', () => {
  it('reads the commit the published teamwiki was extracted at', async () => {
    const root = wikiRootWith('checkout', { version: 1, lastScan: 't', headSha: 'bcb04968' });

    expect(await publishedHeadSha(root, 'checkout')).toBe('bcb04968');
  });

  it('reads no commit from a manifest that records none', async () => {
    expect(await publishedHeadSha(wikiRootWith('local', { version: 1, lastScan: 't' }), 'local')).toBeUndefined();
    expect(await publishedHeadSha(wikiRootWith('blank', { headSha: '' }), 'blank')).toBeUndefined();
  });

  it('reads no commit from a manifest it cannot parse', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'teamai-head-sha-'));
    roots.push(root);
    const dir = path.join(root, 'evidence', 'code', 'broken');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'source-manifest.json'), '{"headSha": ');

    expect(await publishedHeadSha(root, 'broken')).toBeUndefined();
  });

  it('reads no commit when the project has no published manifest', async () => {
    expect(await publishedHeadSha(wikiRootWith('other', { headSha: 'x' }), 'absent')).toBeUndefined();
  });
});
