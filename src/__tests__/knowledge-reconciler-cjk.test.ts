import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { reconcileKnowledge } from '../wiki-engine/knowledge-reconciler.js';

const temporaryDirectories: string[] = [];

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

function makeWikiFixture(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'teamai-reconciler-cjk-'));
  temporaryDirectories.push(root);
  const wikiRoot = path.join(root, 'teamwiki');
  fs.mkdirSync(path.join(wikiRoot, 'product'), { recursive: true });
  fs.mkdirSync(path.join(wikiRoot, 'evidence', 'code'), { recursive: true });

  return wikiRoot;
}

describe('reconcileKnowledge keyTerms', () => {
  it('matches product and code pages on CJK Extension A ideographs', async () => {
    const wikiRoot = makeWikiFixture();
    const product = path.join(wikiRoot, 'product', 'rare.md');
    const code = path.join(wikiRoot, 'evidence', 'code', 'rare-code.md');
    // 㐀 (U+3400) and 䶿 (U+4DBF) are Extension A ideographs, outside [一-鿿].
    fs.writeFileSync(product, '# Rare\n\nThe 㐀䶿 term appears here.\n', 'utf8');
    fs.writeFileSync(code, '# Rare code\n\nImplements the 㐀䶿 term.\n', 'utf8');

    const result = await reconcileKnowledge({ wikiRoot, dryRun: true });

    expect(result.graphEdges).toContainEqual(expect.objectContaining({ relation: 'MAPS_TO', term: '㐀䶿' }));
  });

  it('matches product and code pages on CJK Extension B ideographs', async () => {
    const wikiRoot = makeWikiFixture();
    const product = path.join(wikiRoot, 'product', 'rare.md');
    const code = path.join(wikiRoot, 'evidence', 'code', 'rare-code.md');
    // 𠀀 (U+20000) and 𠀁 (U+20001) are astral Extension B ideographs.
    fs.writeFileSync(product, '# Rare\n\nThe 𠀀𠀁 term appears here.\n', 'utf8');
    fs.writeFileSync(code, '# Rare code\n\nImplements the 𠀀𠀁 term.\n', 'utf8');

    const result = await reconcileKnowledge({ wikiRoot, dryRun: true });

    expect(result.graphEdges).toContainEqual(expect.objectContaining({ relation: 'MAPS_TO', term: '𠀀𠀁' }));
  });
});
