/**
 * Tests for the #1552 first slice: declared resource relations (`related:`
 * frontmatter), link-derived REFERENCES, their storage on search-index
 * entries, and the `Related:` lines recall prints for them.
 */
import { describe, it, expect, vi } from 'vitest';

// buildRelationContext resolves the team filter through this module; give it a
// deterministic "unfiltered" answer so the code-page pool is exercised.
vi.mock('../resource-namespaces.js', () => ({
  resolveResourceNamespaces: async () => ({ inactiveWikiNamespaces: [] }),
}));
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  RESOURCE_RELATIONS,
  classifyTreePath,
  normalizeTargetPath,
  parseRelatedBlock,
  relationsFromLinks,
  teamwikiCodebaseSlug,
} from '../resource-relations.js';
import type { RelationSeverity, StoredRelation } from '../resource-relations.js';
import { indexInMemory } from '../utils/search-index.js';
import { localLinkTargets } from '../utils/markdown-links.js';
import type { FrontmatterValue } from '../utils/frontmatter.js';
import { buildRelationContext, collectCodePages, formatResults, relationLines, computeDerivedRelations, relatedRefsOf } from '../recall.js';
import type { RelationContext } from '../recall.js';
import { matchGlob } from '../utils/glob.js';
import type { SearchIndex, SearchIndexEntry } from '../types.js';

describe('matchGlob', () => {
  it('matches within and across segments', () => {
    expect(matchGlob('src/ledger/receipts.ts', 'src/ledger/receipts.ts')).toBe(true);
    expect(matchGlob('src/ledger/*.ts', 'src/ledger/receipts.ts')).toBe(true);
    expect(matchGlob('src/ledger/*.ts', 'src/ledger/a/b.ts')).toBe(false);
    expect(matchGlob('src/*/receipts.ts', 'src/ledger/receipts.ts')).toBe(true);
    expect(matchGlob('src/ledger/receipt?.ts', 'src/ledger/receipts.ts')).toBe(true);
  });

  it('** crosses any depth, including zero', () => {
    expect(matchGlob('src/ledger/**', 'src/ledger/receipts.ts')).toBe(true);
    expect(matchGlob('src/ledger/**', 'src/ledger/a/b/c.ts')).toBe(true);
    expect(matchGlob('src/**/receipts.ts', 'src/receipts.ts')).toBe(true);
    expect(matchGlob('src/**/receipts.ts', 'src/ledger/receipts.ts')).toBe(true);
    expect(matchGlob('**/receipts.ts', 'a/b/c/receipts.ts')).toBe(true);
    expect(matchGlob('src/ledger/**', 'src/other/receipts.ts')).toBe(false);
  });

  it('matches repeated recursive segments without exponential backtracking', { timeout: 1_000 }, () => {
    const recursive = Array.from({ length: 15 }, () => '**').join('/');
    const target = Array.from({ length: 25 }, () => 'src').join('/');

    expect(matchGlob(`${recursive}/missing.ts`, `${target}/receipts.ts`)).toBe(false);
  });

  it('ignores a leading ./ or /', () => {
    expect(matchGlob('./src/**', 'src/a.ts')).toBe(true);
    expect(matchGlob('/src/**', 'src/a.ts')).toBe(true);
  });
});

// ─── normalizeTargetPath ─────────────────────────────────

describe('normalizeTargetPath', () => {
  it('keeps file kinds at their .md form', () => {
    expect(normalizeTargetPath('rules/payments.md')).toBe('rules/payments.md');
    expect(normalizeTargetPath('docs/a/b.md')).toBe('docs/a/b.md');
    expect(normalizeTargetPath('teamwiki/evidence/code/pay/modules/ledger.md')).toBe('teamwiki/evidence/code/pay/modules/ledger.md');
  });

  it('adds .md to a file kind that omits it', () => {
    expect(normalizeTargetPath('rules/payments')).toBe('rules/payments.md');
  });

  it('strips .md from learnings and skills', () => {
    expect(normalizeTargetPath('learnings/ns/some-id.md')).toBe('learnings/ns/some-id');
    expect(normalizeTargetPath('skills/release')).toBe('skills/release');
  });

  it('rejects absolute paths, parents, and unknown prefixes', () => {
    expect(normalizeTargetPath('/etc/passwd')).toBeNull();
    expect(normalizeTargetPath('C:\\docs\\x.md')).toBeNull();
    expect(normalizeTargetPath('../docs/x.md')).toBeNull();
    expect(normalizeTargetPath('docs/../../rules/x.md')).toBeNull();
    expect(normalizeTargetPath('src/foo.ts')).toBeNull();
    expect(normalizeTargetPath('')).toBeNull();
  });
});

describe('classifyTreePath / teamwikiCodebaseSlug', () => {
  it('classifies by prefix', () => {
    expect(classifyTreePath('rules/a.md')).toBe('rule');
    expect(classifyTreePath('docs/a.md')).toBe('doc');
    expect(classifyTreePath('learnings/a')).toBe('learning');
    expect(classifyTreePath('skills/a')).toBe('skill');
    expect(classifyTreePath('teamwiki/a.md')).toBe('teamwiki');
    expect(classifyTreePath('agents/a.md')).toBeNull();
  });

  it('reads the codebase slug out of a teamwiki evidence path', () => {
    expect(teamwikiCodebaseSlug('teamwiki/evidence/code/pay/modules/ledger.md')).toBe('pay');
    expect(teamwikiCodebaseSlug('teamwiki/other/pay/x.md')).toBeNull();
  });
});

// ─── parseRelatedBlock ───────────────────────────────────

function parse(
  rawRelated: FrontmatterValue | undefined,
  sourceKind: 'rule' | 'doc' | 'learning' = 'rule',
  ownTreePath = 'rules/payments.md',
  exists: (kind: string, p: string) => boolean = () => true,
): { relations: StoredRelation[]; findings: Array<{ severity: RelationSeverity; message: string }> } {
  const findings: Array<{ severity: RelationSeverity; message: string }> = [];
  const relations = parseRelatedBlock(rawRelated, sourceKind, ownTreePath, 'fail',
    (kind, p) => exists(kind, p),
    (severity, message) => findings.push({ severity, message }));
  return { relations, findings };
}

describe('parseRelatedBlock — malformed input', () => {
  it('ignores an unknown key and reports it at the structural severity', () => {
    const { relations, findings } = parse({ GOVERNS: 'docs/x.md' });
    expect(relations).toEqual([]);
    expect(findings).toEqual([
      { severity: 'fail', message: '"GOVERNS" is not a relation. Use MAPS_TO, REFERENCES, SUPERSEDES or CONFLICTS_WITH.' },
    ]);
  });

  it('names the code-only relations separately from unknown keys', () => {
    const { relations, findings } = parse({ IMPLEMENTS: 'docs/x.md' });
    expect(relations).toEqual([]);
    expect(findings[0]?.message).toBe(
      'IMPLEMENTS relates code to code and cannot be declared on a rule. Use MAPS_TO, REFERENCES, SUPERSEDES or CONFLICTS_WITH.');
  });

  it('reports a pair outside the table and points a learning at CONFLICTS_WITH', () => {
    const { relations, findings } = parse({ SUPERSEDES: 'rules/payments.md' }, 'learning', 'learnings/some-id');
    expect(relations).toEqual([]);
    expect(findings[0]?.message).toBe(
      'a learning cannot SUPERSEDES a rule (rules/payments.md). Use CONFLICTS_WITH; this relation is ignored.');
  });

  it('ignores all of a `related` block that is not a mapping', () => {
    const { relations, findings } = parse(['MAPS_TO']);
    expect(relations).toEqual([]);
    expect(findings).toHaveLength(1);
  });

  it('ignores a key whose value is neither a string nor a list', () => {
    const { relations, findings } = parse({ REFERENCES: 42 });
    expect(relations).toEqual([]);
    expect(findings).toHaveLength(1);
  });

  it('keeps the strings of a mixed list and reports the rest', () => {
    const { relations, findings } = parse({ REFERENCES: ['docs/x.md', 7] });
    expect(relations).toEqual([{ relation: 'REFERENCES', target: 'docs/x.md', via: 'declared' }]);
    expect(findings).toHaveLength(1);
  });

  it('ignores a path that is absolute, climbs out, or has no known prefix', () => {
    for (const bad of ['/abs/docs/x.md', '../docs/x.md', 'src/x.ts']) {
      const { relations, findings } = parse({ REFERENCES: bad });
      expect(relations).toEqual([]);
      expect(findings).toHaveLength(1);
    }
  });

  it('warns when the path names no resource, at warn severity even in review', () => {
    const { relations, findings } = parse({ REFERENCES: 'docs/missing.md' }, 'rule', 'rules/a.md', () => false);
    expect(relations).toEqual([]);
    expect(findings).toEqual([
      { severity: 'warn', message: 'REFERENCES docs/missing.md names no team resource; this relation is ignored.' },
    ]);
  });

  it('warns and ignores a relation to itself', () => {
    const { relations, findings } = parse({ REFERENCES: 'rules/payments.md' });
    expect(relations).toEqual([]);
    expect(findings[0]?.severity).toBe('warn');
  });

  it('matches keys in any case', () => {
    const { relations } = parse({ references: 'docs/x.md', Maps_To: 'teamwiki/evidence/code/pay/m.md' });
    expect(relations.map((r) => r.relation).sort()).toEqual(['MAPS_TO', 'REFERENCES']);
  });
});

describe('parseRelatedBlock — valid declarations', () => {
  it('keeps the file order and dedupes the same relation+target twice', () => {
    const { relations } = parse({
      MAPS_TO: 'teamwiki/evidence/code/pay/m.md',
      REFERENCES: ['docs/a.md', 'docs/a.md'],
    });
    expect(relations).toEqual([
      { relation: 'MAPS_TO', target: 'teamwiki/evidence/code/pay/m.md', via: 'declared' },
      { relation: 'REFERENCES', target: 'docs/a.md', via: 'declared' },
    ]);
  });

  it('keeps two different relations to the same target', () => {
    const { relations, findings } = parse({ REFERENCES: 'docs/a.md', CONFLICTS_WITH: 'docs/a.md' });
    expect(relations).toHaveLength(2);
    expect(findings).toEqual([]);
  });

  it('enforces the declaration table per source kind', () => {
    // A doc cannot supersede a rule; a rule can.
    expect(parse({ SUPERSEDES: 'rules/r.md' }, 'doc', 'docs/a.md').relations).toEqual([]);
    expect(parse({ SUPERSEDES: 'rules/r.md' }, 'rule', 'rules/b.md').relations).toHaveLength(1);
    // MAPS_TO accepts only a teamwiki page.
    expect(parse({ MAPS_TO: 'docs/a.md' }).relations).toEqual([]);
  });
});

// ─── relationsFromLinks ──────────────────────────────────

describe('relationsFromLinks', () => {
  it('turns a link landing on a resource into REFERENCES, resolved from the file tree path', () => {
    const rels = relationsFromLinks('See [the overview](../docs/payments-overview.md).', 'learnings/some-id', localLinkTargets);
    expect(rels).toEqual([{ relation: 'REFERENCES', target: 'docs/payments-overview.md', via: 'link' }]);
  });

  it('resolves a bare relative destination against the linking file directory', () => {
    const rels = relationsFromLinks('[overview](payments-overview.md)', 'docs/payments.md', localLinkTargets);
    expect(rels).toEqual([{ relation: 'REFERENCES', target: 'docs/payments-overview.md', via: 'link' }]);
  });

  it('keeps an absolute-in-tree target as written', () => {
    const rels = relationsFromLinks('[x](rules/payments.md)', 'docs/a.md', localLinkTargets);
    expect(rels).toEqual([{ relation: 'REFERENCES', target: 'rules/payments.md', via: 'link' }]);
  });

  it('canonicalizes a link to a skill SKILL.md to the skill directory', () => {
    const rels = relationsFromLinks('[s](../skills/release/SKILL.md)', 'docs/a.md', localLinkTargets);
    expect(rels).toEqual([{ relation: 'REFERENCES', target: 'skills/release', via: 'link' }]);
  });

  it('skips links to URLs, code, and itself; ordinary prose resolves relative and is kept as a candidate', () => {
    const md = '[u](https://x.test/a) [c](`code`) [self](./payments.md) [plain](ordinary-prose)';
    const rels = relationsFromLinks(md, 'rules/payments.md', localLinkTargets);
    // A relative link to something that is not a resource is stored as a
    // candidate; recall prints it only when the target exists in the index.
    expect(rels).toEqual([{ relation: 'REFERENCES', target: 'rules/ordinary-prose.md', via: 'link' }]);
  });
});

describe('normalizeTargetPath — skills', () => {
  it('canonicalizes a declared skills/<dir>/SKILL.md to the skill directory', () => {
    expect(normalizeTargetPath('skills/release/SKILL.md')).toBe('skills/release');
    expect(normalizeTargetPath('skills/pay/release')).toBe('skills/pay/release');
  });
});

// ─── search-index integration ────────────────────────────

function makeTmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'teamai-relations-test-'));
}

describe('buildIndex — tree paths and stored relations', () => {
  it('stores the tree path and declared relations on rules, docs and learnings', async () => {
    const tmp = makeTmpDir();
    const rulesDir = path.join(tmp, 'rules');
    const docsDir = path.join(tmp, 'docs');
    const learningsDir = path.join(tmp, 'learnings');
    fs.mkdirSync(rulesDir, { recursive: true });
    fs.mkdirSync(docsDir, { recursive: true });
    fs.mkdirSync(learningsDir, { recursive: true });
    try {
      fs.writeFileSync(path.join(rulesDir, 'payments.md'), [
        '---',
        'related:',
        '  MAPS_TO: teamwiki/evidence/code/pay/modules/ledger-receipts.md',
        '  REFERENCES: [docs/payments-overview.md]',
        '---',
        'Every payment goes through ledger receipts.',
        'The flow is in [the overview](../docs/payments-overview.md).',
        '',
      ].join('\n'));
      fs.writeFileSync(path.join(docsDir, 'payments-overview.md'), 'How the payment flow works.\n');
      fs.writeFileSync(path.join(learningsDir, 'ledger-timeout.md'), [
        '---',
        'title: Ledger timeout',
        'related:',
        '  SUPERSEDES: docs/payments-overview.md',
        '---',
        'The receipt write times out at 3s; retry once.',
        '',
      ].join('\n'));

      const index = await indexInMemory({
        indexPath: path.join(tmp, 'index.json'),
        rulesDir,
        docsDir,
        learningsDir,
      });

      const rule = index.entries.find((e) => e.filename === 'payments.md');
      expect(rule?.treePath).toBe('rules/payments.md');
      // Declared beats stored as declared; the same link-derived REFERENCES is
      // stored too, and deduplicated by the renderer later.
      expect(rule?.related?.filter((r) => r.via === 'declared')).toEqual([
        { relation: 'MAPS_TO', target: 'teamwiki/evidence/code/pay/modules/ledger-receipts.md', via: 'declared' },
        { relation: 'REFERENCES', target: 'docs/payments-overview.md', via: 'declared' },
      ]);
      expect(rule?.related?.filter((r) => r.via === 'link')).toEqual([
        { relation: 'REFERENCES', target: 'docs/payments-overview.md', via: 'link' },
      ]);

      const doc = index.entries.find((e) => e.filename === 'payments-overview.md');
      expect(doc?.treePath).toBe('docs/payments-overview.md');
      expect(doc?.related).toBeUndefined();

      const learning = index.entries.find((e) => e.filename === 'ledger-timeout.md');
      expect(learning?.treePath).toBe('learnings/ledger-timeout');
      expect(learning?.related).toEqual([
        { relation: 'SUPERSEDES', target: 'docs/payments-overview.md', via: 'declared' },
      ]);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('indexes a delivered namespaced skill directory under its full team-tree path', async () => {
    const tmp = makeTmpDir();
    const skillRoot = path.join(tmp, 'repo', 'skills', 'pay', 'release');
    fs.mkdirSync(skillRoot, { recursive: true });
    try {
      fs.writeFileSync(path.join(skillRoot, 'SKILL.md'), '---\nname: release\ndescription: d\n---\n\n# Release\n');
      const index = await indexInMemory({
        indexPath: path.join(tmp, 'index.json'),
        skills: { kind: 'dirs', dirs: [skillRoot] },
      });
      const skill = index.entries.find((e) => e.type === 'skills');
      expect(skill?.treePath).toBe('skills/pay/release');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('does not store declarations outside the table, even when the target exists', async () => {
    const tmp = makeTmpDir();
    const rulesDir = path.join(tmp, 'rules');
    fs.mkdirSync(rulesDir, { recursive: true });
    try {
      fs.writeFileSync(path.join(rulesDir, 'a.md'), [
        '---', 'related:', '  GOVERNS: docs/x.md', '---', 'A rule.', '',
      ].join('\n'));
      fs.writeFileSync(path.join(rulesDir, 'b.md'), [
        '---', 'related:', '  IMPLEMENTS: docs/x.md', '---', 'B rule.', '',
      ].join('\n'));
      fs.writeFileSync(path.join(rulesDir, 'c.md'), [
        '---', 'related:', '  REFERENCES: rules/c.md', '---', 'Self reference.', '',
      ].join('\n'));
      const index = await indexInMemory({ indexPath: path.join(tmp, 'index.json'), rulesDir });
      for (const name of ['a.md', 'b.md', 'c.md']) {
        expect(index.entries.find((e) => e.filename === name)?.related).toBeUndefined();
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

// ─── recall rendering ────────────────────────────────────

function entry(overrides: Partial<SearchIndexEntry>): SearchIndexEntry {
  return {
    filename: 'x.md', title: 'X', author: '', date: '', tags: [], tokens: [], votes: 0,
    type: 'rules', ...overrides,
  };
}

function ctx(overrides: Partial<RelationContext> = {}): RelationContext {
  return {
    byTreePath: new Map(),
    incoming: new Map(),
    teamwikiRoot: '/nonexistent-teamwiki',
    withheld: new Set(),
    ...overrides,
  };
}

describe('relationLines', () => {
  it('shows → on the declaring hit and ← on the target hit', () => {
    const rule = entry({
      filename: 'payments.md', treePath: 'rules/payments.md', path: '/repo/rules/payments.md',
      related: [{ relation: 'SUPERSEDES', target: 'docs/overview.md', via: 'declared' }],
    });
    const doc = entry({
      filename: 'overview.md', treePath: 'docs/overview.md', path: '/repo/docs/overview.md',
    });
    const context = ctx({
      byTreePath: new Map([
        ['docs/overview.md', doc],
        ['rules/payments.md', rule],
      ]),
      incoming: new Map([['docs/overview.md', [{ from: 'rules/payments.md', relation: 'SUPERSEDES', via: 'declared' }]]]),
    });

    expect(relationLines(context, rule)).toEqual(['Related: → SUPERSEDES /repo/docs/overview.md']);
    expect(relationLines(context, doc)).toEqual(['Related: ← SUPERSEDES /repo/rules/payments.md']);
  });

  it('prints nothing when the other end is not visible in this scope', () => {
    const rule = entry({
      filename: 'payments.md', treePath: 'rules/payments.md',
      related: [{ relation: 'REFERENCES', target: 'docs/missing.md', via: 'declared' }],
    });
    expect(relationLines(ctx(), rule)).toEqual([]);
  });

  it('declared beats link between the same two resources in the same direction', () => {
    const rule = entry({
      filename: 'a.md', treePath: 'rules/a.md',
      related: [
        { relation: 'REFERENCES', target: 'docs/b.md', via: 'declared' },
        { relation: 'REFERENCES', target: 'docs/b.md', via: 'link' },
      ],
    });
    const lines = relationLines(ctx({
      byTreePath: new Map([['docs/b.md', entry({ filename: 'b.md', treePath: 'docs/b.md', path: '/repo/docs/b.md' })]]),
    }), rule);
    expect(lines).toEqual(['Related: → REFERENCES /repo/docs/b.md']);
  });

  it('sorts incoming declared by the source tree path and caps at 5 lines', () => {
    const doc = entry({ filename: 'd.md', treePath: 'docs/d.md', path: '/repo/docs/d.md' });
    const incoming = [
      { from: 'rules/z.md', relation: 'REFERENCES' as const, via: 'declared' as const },
      { from: 'rules/a.md', relation: 'REFERENCES' as const, via: 'declared' as const },
      { from: 'learnings/l1', relation: 'MAPS_TO' as const, via: 'link' as const },
      { from: 'learnings/l2', relation: 'MAPS_TO' as const, via: 'link' as const },
      { from: 'learnings/l3', relation: 'MAPS_TO' as const, via: 'link' as const },
      { from: 'learnings/l4', relation: 'MAPS_TO' as const, via: 'link' as const },
    ];
    const byTreePath = new Map(incoming.map((r) => [r.from, entry({ filename: `${r.from}.md`, treePath: r.from, path: `/repo/${r.from}` })]));
    const lines = relationLines(ctx({ byTreePath, incoming: new Map([['docs/d.md', incoming]]) }), doc);
    expect(lines).toHaveLength(5);
    // Declared incoming sorts by source path: rules/a.md before rules/z.md.
    expect(lines[0]).toContain('rules/a.md');
    expect(lines[1]).toContain('rules/z.md');
  });

  it('resolves a teamwiki target only when the page exists and is not withheld', () => {
    const tmp = makeTmpDir();
    const teamwikiRoot = path.join(tmp, 'teamwiki');
    fs.mkdirSync(path.join(teamwikiRoot, 'evidence', 'code', 'pay'), { recursive: true });
    fs.writeFileSync(path.join(teamwikiRoot, 'evidence', 'code', 'pay', 'm.md'), 'page\n');
    try {
      const rule = entry({
        filename: 'r.md', treePath: 'rules/r.md',
        related: [{ relation: 'MAPS_TO', target: 'teamwiki/evidence/code/pay/m.md', via: 'declared' }],
      });
      const visible = ctx({ teamwikiRoot, withheld: new Set() });
      expect(relationLines(visible, rule)).toEqual([`Related: → MAPS_TO ${path.join(teamwikiRoot, 'evidence', 'code', 'pay', 'm.md')}`]);

      const withheld = ctx({ teamwikiRoot, withheld: new Set(['pay']) });
      expect(relationLines(withheld, rule)).toEqual([]);

      // An unreadable withheld list (null) resolves no teamwiki target.
      const unknown = ctx({ teamwikiRoot, withheld: null });
      expect(relationLines(unknown, rule)).toEqual([]);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('formatResults — Related: lines', () => {
  const docEntry = entry({
    filename: 'overview.md', treePath: 'docs/overview.md', path: '/repo/docs/overview.md', type: 'docs',
  });

  it('prints Related: after File: on hits of both ends, leaving hits and scores untouched', () => {
    const ruleHit = {
      entry: entry({
        filename: 'payments.md', treePath: 'rules/payments.md', path: '/repo/rules/payments.md',
        related: [{ relation: 'SUPERSEDES', target: 'docs/overview.md', via: 'declared' }],
      }),
      score: 5.1, scope: 'user' as const,
    };
    const docHit = { entry: docEntry, score: 5.0, scope: 'user' as const };
    const relations = new Map<string, RelationContext>([['user', ctx({
      byTreePath: new Map([
        ['docs/overview.md', docEntry],
        ['rules/payments.md', ruleHit.entry],
      ]),
      incoming: new Map([['docs/overview.md', [{ from: 'rules/payments.md', relation: 'SUPERSEDES', via: 'declared' }]]]),
    })]]);

    const plain = formatResults([ruleHit, docHit], undefined);
    const withRelations = formatResults([ruleHit, docHit], undefined, relations);

    expect(withRelations).toContain('Related: → SUPERSEDES /repo/docs/overview.md');
    expect(withRelations).toContain('Related: ← SUPERSEDES /repo/rules/payments.md');
    expect(withRelations.indexOf('Related:')).toBeGreaterThan(withRelations.indexOf('File:'));

    // Hits, order and scores are identical with and without the change:
    // everything the ranking prints is byte-identical once Related: lines drop out.
    const strip = (s: string): string => s.split('\n').filter((l) => !l.startsWith('Related:')).join('\n');
    expect(strip(withRelations)).toBe(plain);
  });

  it('prints no Related: line without a relation context', () => {
    const output = formatResults([
      {
        entry: entry({
          filename: 'payments.md', treePath: 'rules/payments.md',
          related: [{ relation: 'SUPERSEDES', target: 'docs/overview.md', via: 'declared' }],
        }),
        score: 5.1, scope: 'user',
      },
    ]);
    expect(output).not.toContain('Related:');
  });

  it('never borrows another scope context for a hit with an explicit scope', () => {
    // The project index is empty (no project ctx). A user rule's relation must
    // not appear on a workspace teamwiki hit: the project scope sees nothing.
    const userCtx = ctx({
      byTreePath: new Map([['rules/payments.md', entry({ filename: 'payments.md', treePath: 'rules/payments.md', path: '/user/rules/payments.md' })]]),
      incoming: new Map([['teamwiki/evidence/code/pay/m.md', [{ from: 'rules/payments.md', relation: 'MAPS_TO', via: 'declared' }]]]),
    });
    const relations = new Map<string, RelationContext>([['user', userCtx]]);
    const output = formatResults([
      {
        entry: entry({
          filename: 'evidence/code/pay/m.md', treePath: 'teamwiki/evidence/code/pay/m.md',
          path: '/repo/teamwiki/evidence/code/pay/m.md', type: 'docs',
        }),
        score: 6.1, scope: 'project',
      },
    ], undefined, relations);
    expect(output).not.toContain('Related:');
  });
});

describe('relatedRefsOf — the run line records what stdout shows (#1562)', () => {
  it('returns one ref per printed Related: line, in print order, with direction', () => {
    const docEntry = entry({
      filename: 'overview.md', treePath: 'docs/overview.md', path: '/repo/docs/overview.md', type: 'docs',
    });
    const ruleHit = {
      entry: entry({
        filename: 'payments.md', treePath: 'rules/payments.md', path: '/repo/rules/payments.md',
        related: [{ relation: 'SUPERSEDES', target: 'docs/overview.md', via: 'declared' }],
      }),
      score: 5.1, scope: 'user' as const,
    };
    const docHit = { entry: docEntry, score: 5.0, scope: 'user' as const };
    const relations = new Map<string, RelationContext>([['user', ctx({
      byTreePath: new Map([
        ['docs/overview.md', docEntry],
        ['rules/payments.md', ruleHit.entry],
      ]),
      incoming: new Map([['docs/overview.md', [{ from: 'rules/payments.md', relation: 'SUPERSEDES', via: 'declared' }]]]),
    })]]);

    const output = formatResults([ruleHit, docHit], undefined, relations);
    const refs = relatedRefsOf([ruleHit, docHit], relations);

    const printed = output.split('\n').filter((l) => l.startsWith('Related:'));
    expect(printed).toHaveLength(2);
    expect(refs).toHaveLength(2);
    expect(refs[0]).toEqual([{ relation: 'SUPERSEDES', direction: 'out', path: '/repo/docs/overview.md' }]);
    expect(refs[1]).toEqual([{ relation: 'SUPERSEDES', direction: 'in', path: '/repo/rules/payments.md' }]);
    // Each ref rebuilds exactly the line stdout showed.
    const lineOf = (r: { relation: string; direction: string; path: string }): string =>
      `Related: ${r.direction === 'out' ? '→' : '←'} ${r.relation} ${r.path}`;
    expect(refs.flat().map(lineOf)).toEqual(printed);
  });

  it('returns no refs for a hit with no printed relations', () => {
    const hit = {
      entry: entry({ filename: 'overview.md', treePath: 'docs/overview.md', path: '/repo/docs/overview.md', type: 'docs' }),
      score: 5.0, scope: 'user' as const,
    };
    const relations = new Map<string, RelationContext>([['user', ctx()]]);
    expect(relatedRefsOf([hit], relations)).toEqual([[]]);
    expect(formatResults([hit], undefined, relations)).not.toContain('Related:');
  });
});

describe('RESOURCE_RELATIONS', () => {
  it('is the four declarable relation names', () => {
    expect(RESOURCE_RELATIONS).toEqual(['MAPS_TO', 'REFERENCES', 'SUPERSEDES', 'CONFLICTS_WITH']);
  });
});

// ─── path-derived relations (#1563 part 1) ───────────────

describe('computeDerivedRelations — rule paths to code page sources', () => {
  // The source: frontmatter is read from the page file on disk; write it.
  // Returns the codePages element a scope built from its own index.
  function codePage(tmp: string, slugPath: string, sources: string[]): { treePath: string; slug: string; sources: string[] } {
    const treePath = `teamwiki/evidence/code/${slugPath}`;
    const abs = path.join(tmp, treePath);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, ['---', 'title: p', 'source:', ...sources.map((s) => `  - ${s}`), '---', '', '# P', ''].join('\n'));
    return { treePath, slug: slugPath.split('/')[0], sources };
  }

  it('a glob matching one visible codebase page gives one edge in each direction', () => {
    const tmp = makeTmpDir();
    try {
      const pg = codePage(tmp, 'pay/modules/ledger.md', ['src/ledger/receipts.ts']);
      const contexts = new Map<string, RelationContext>([['project', ctx({
        ruleGlobs: new Map([['rules/payments.md', ['src/ledger/**']]]),
        codePages: [pg],
      })]]);
      const derived = computeDerivedRelations(contexts).get('project');
      expect(derived).toBeDefined();
      expect([...derived!.out.get('rules/payments.md') ?? []]).toEqual(['teamwiki/evidence/code/pay/modules/ledger.md']);
      expect([...derived!.in.get('teamwiki/evidence/code/pay/modules/ledger.md') ?? []]).toEqual(['rules/payments.md']);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('a glob matching pages in two codebases gives no edge, even when a query would return only one', () => {
    const tmp = makeTmpDir();
    try {
      const a = codePage(tmp, 'pay/modules/ledger.md', ['src/ledger/receipts.ts']);
      const b = codePage(tmp, 'shop/modules/ledger.md', ['src/ledger/shop.ts']);
      const contexts = new Map<string, RelationContext>([['project', ctx({
        ruleGlobs: new Map([['rules/payments.md', ['src/ledger/**']]]),
        // Both pages are visible to the scope; the old code judged only the
        // pages a query returned, so a query hitting just `a` printed an edge
        // a both-page query suppressed. The pool is the scope's index.
        codePages: [a, b],
      })]]);
      const derived = computeDerivedRelations(contexts).get('project');
      expect(derived!.out.size).toBe(0);
      expect(derived!.in.size).toBe(0);

      const none = computeDerivedRelations(ctxMap('src/other/**', [a])).get('project');
      expect(none!.out.size).toBe(0);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  function ctxMap(glob: string, codePages: Array<{ treePath: string; slug: string; sources: string[] }>): Map<string, RelationContext> {
    return new Map([['project', ctx({ ruleGlobs: new Map([['rules/payments.md', [glob]]]), codePages })]]);
  }

  it('ambiguity is judged per glob: two globs matching two codebases each give their edge', () => {
    const tmp = makeTmpDir();
    try {
      const a = codePage(tmp, 'pay/modules/ledger.md', ['src/pay/receipts.ts']);
      const b = codePage(tmp, 'shop/modules/ledger.md', ['src/shop/till.ts']);
      const contexts = new Map<string, RelationContext>([['project', ctx({
        ruleGlobs: new Map([['rules/payments.md', ['src/pay/**', 'src/shop/**']]]),
        codePages: [a, b],
      })]]);
      const derived = computeDerivedRelations(contexts).get('project');
      expect([...derived!.out.get('rules/payments.md') ?? []].sort()).toEqual([
        'teamwiki/evidence/code/pay/modules/ledger.md',
        'teamwiki/evidence/code/shop/modules/ledger.md',
      ]);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('pages come from the scope own index: a user rule never sees a project page', () => {
    const tmp = makeTmpDir();
    try {
      const projectPage = codePage(tmp, 'pay/modules/ledger.md', ['src/ledger/receipts.ts']);
      const contexts = new Map<string, RelationContext>([
        ['project', ctx({ codePages: [projectPage] })],
        ['user', ctx({ ruleGlobs: new Map([['rules/payments.md', ['src/ledger/**']]]) })],
      ]);
      // The user rule's glob matches the project page's sources, but the
      // page lives in the project scope's index, so the user bucket — built
      // from the user index, which holds no pages — stays empty.
      const derived = computeDerivedRelations(contexts);
      expect(derived.get('user')!.out.size).toBe(0);
      expect(derived.get('project')!.out.size).toBe(0); // project bucket has no rule globs
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('edges stay inside their scope: a user rule never marks a project hit', () => {
    const tmp = makeTmpDir();
    try {
      const pg = codePage(tmp, 'pay/modules/ledger.md', ['src/ledger/receipts.ts']);
      const contexts = new Map<string, RelationContext>([
        ['project', ctx({ byTreePath: new Map([['rules/payments.md', entry({ filename: 'payments.md', treePath: 'rules/payments.md', path: '/repo/rules/payments.md' })]]) })],
        ['user', ctx({ ruleGlobs: new Map([['rules/payments.md', ['src/ledger/**']]]), codePages: [pg] })],
      ]);
      const derived = computeDerivedRelations(contexts);
      // The user rule's glob matches the page, but only the user scope bucket holds it.
      expect([...derived.get('user')!.out.get('rules/payments.md') ?? []]).toEqual(['teamwiki/evidence/code/pay/modules/ledger.md']);
      expect(derived.get('project')!.out.size).toBe(0);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('derived edges do not depend on which pages the query returned', async () => {
    const tmp = makeTmpDir();
    try {
      const a = codePage(tmp, 'pay/modules/ledger.md', ['src/ledger/receipts.ts']);
      const b = codePage(tmp, 'shop/modules/ledger.md', ['src/ledger/shop.ts']);
      const ruleAbs = path.join(tmp, 'rules/payments.md');
      fs.mkdirSync(path.dirname(ruleAbs), { recursive: true });
      fs.writeFileSync(ruleAbs, ['---', 'title: r', 'paths:', '  - src/ledger/**', '---', '', '# R', ''].join('\n'));
      const index = {
        version: 1,
        entries: [entry({ filename: 'payments.md', treePath: 'rules/payments.md', path: ruleAbs })],
      } as unknown as SearchIndex;
      // A one-codebase team where the rule hits but no page does: the scope's
      // index still holds both pages, so the glob is ambiguous and no edge
      // prints — the same answer a query returning both pages would give.
      const context = await buildRelationContext({ index, config: { repo: { localPath: tmp } } as never });
      expect(context.codePages?.map((cp) => cp.treePath).sort()).toEqual([a.treePath, b.treePath]);
      const derived = computeDerivedRelations(new Map([['project', context]])).get('project');
      expect(derived!.out.size).toBe(0);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('reads rule globs as the rule renderers do: braces expand (#1636 review) and an unquoted glob counts', async () => {
    const tmp = makeTmpDir();
    try {
      const a = codePage(tmp, 'pay/modules/ledger.md', ['src/pay/receipts.ts']);
      const b = codePage(tmp, 'shop/modules/ledger.md', ['src/shop/till.ts']);
      const ruleAbs = path.join(tmp, 'rules/payments.md');
      fs.mkdirSync(path.dirname(ruleAbs), { recursive: true });
      fs.writeFileSync(ruleAbs, ['---', 'title: r', 'paths:', '  - src/{pay,shop}/**', '---', '', '# R', ''].join('\n'));
      // An unquoted `**` is not strict YAML; teamRuleData retries it quoted (#946).
      const unquotedAbs = path.join(tmp, 'rules/shop.md');
      fs.writeFileSync(unquotedAbs, ['---', 'paths: **/shop/**', '---', '', '# S', ''].join('\n'));
      const index = {
        version: 1,
        entries: [
          entry({ filename: 'payments.md', treePath: 'rules/payments.md', path: ruleAbs }),
          entry({ filename: 'shop.md', treePath: 'rules/shop.md', path: unquotedAbs }),
        ],
      } as unknown as SearchIndex;
      const context = await buildRelationContext({ index, config: { repo: { localPath: tmp } } as never });
      const derived = computeDerivedRelations(new Map([['project', context]])).get('project');
      expect([...derived!.out.get('rules/payments.md') ?? []].sort()).toEqual([a.treePath, b.treePath]);
      expect([...derived!.out.get('rules/shop.md') ?? []]).toEqual([b.treePath]);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('collectCodePages reads the scope wiki, honoring withheld and null', () => {
    const tmp = makeTmpDir();
    try {
      const a = codePage(tmp, 'pay/modules/ledger.md', ['src/ledger/receipts.ts']);
      const b = codePage(tmp, 'shop/modules/till.md', ['src/shop/till.ts']);
      const wiki = path.join(tmp, 'teamwiki');
      // Unfiltered: both pages, with their sources and slugs.
      const all = collectCodePages(wiki, new Set());
      expect(all).toEqual([
        { treePath: a.treePath, slug: 'pay', sources: ['src/ledger/receipts.ts'] },
        { treePath: b.treePath, slug: 'shop', sources: ['src/shop/till.ts'] },
      ]);
      // Withheld: the filtered codebase's page leaves the pool.
      expect(collectCodePages(wiki, new Set(['shop'])).map((cp) => cp.slug)).toEqual(['pay']);
      // Unreadable namespace list: no page is certain to be visible.
      expect(collectCodePages(wiki, null)).toEqual([]);
      // No wiki at all.
      expect(collectCodePages(path.join(tmp, 'nowhere'), new Set())).toEqual([]);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === 'win32')('collectCodePages lists no page behind a link to a folder', () => {
    const tmp = makeTmpDir();
    try {
      const a = codePage(tmp, 'pay/modules/ledger.md', ['src/ledger/receipts.ts']);
      const outside = path.join(tmp, 'outside');
      fs.mkdirSync(outside, { recursive: true });
      fs.writeFileSync(path.join(outside, 'elsewhere.md'), '---\nsource: src/ledger/elsewhere.ts\n---\n# Elsewhere\n');
      const pay = path.join(tmp, 'teamwiki', 'evidence', 'code', 'pay');
      fs.symlinkSync(outside, path.join(pay, 'linked'));
      fs.symlinkSync(path.join(outside, 'elsewhere.md'), path.join(pay, 'modules', 'linked-page.md'));

      expect(collectCodePages(path.join(tmp, 'teamwiki'), new Set())).toEqual([
        { treePath: a.treePath, slug: 'pay', sources: ['src/ledger/receipts.ts'] },
      ]);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('relationLines renders derived edges and a declared relation wins', () => {
    const tmp = makeTmpDir();
    try {
      const treePath = 'teamwiki/evidence/code/pay/modules/ledger.md';
      codePage(tmp, 'pay/modules/ledger.md', ['src/ledger/receipts.ts']);
      const page = entry({ filename: 'pay/modules/ledger.md', title: 'p', author: '', date: '', tags: [], tokens: [], votes: 0, type: 'docs', path: path.join(tmp, treePath), treePath });
      const context = ctx({
        byTreePath: new Map([
          [treePath, page],
          ['rules/payments.md', entry({ filename: 'payments.md', treePath: 'rules/payments.md', path: '/repo/rules/payments.md' })],
        ]),
        teamwikiRoot: path.join(tmp, 'teamwiki'),
        withheld: new Set(),
      });
      const derived = { out: new Set([treePath]) };
      expect(relationLines(context, entry({ filename: 'payments.md', treePath: 'rules/payments.md', path: '/repo/rules/payments.md' }), derived))
        .toEqual([`Related: → MAPS_TO ${page.path}`]);

      // Declared MAPS_TO to the same page beats the derived one.
      const declared = entry({
        filename: 'payments.md', treePath: 'rules/payments.md', path: '/repo/rules/payments.md',
        related: [{ relation: 'MAPS_TO', target: treePath, via: 'declared' }],
      });
      const lines = relationLines(context, declared, derived);
      expect(lines.filter((l) => l.includes('MAPS_TO'))).toHaveLength(1);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
