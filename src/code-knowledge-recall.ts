/**
 * Graph-aware codebase knowledge recall (BM25 + graph-boost).
 *
 * Recall algorithm based on Team Wiki's wiki-query design by @lurkacai.
 * Implements scored mode with graph neighbor boosting.
 */

import type { Dirent } from 'node:fs';
import { readdir } from 'node:fs/promises';
import path from 'node:path';

import { parseMatter } from './utils/frontmatter.js';
import { z } from 'zod';

import type { GraphIndex } from './wiki-engine/core/graph-index.schema.js';
import { tokenize, tokenCount, MAX_TOKENIZE_CHARS } from './utils/tokenizer.js';
import { caseFoldKey } from './manifest-schema.js';
import { readRegularFile } from '@teamai/shared/regular-file';

export interface SourceAnchor {
  path: string;
  desc?: string;
  freshness?: 'current' | 'stale' | 'missing' | 'unknown';
  lastScan?: string;
}

export interface CodeKnowledgeResult {
  page: string;
  title: string;
  score: number;
  snippet: string;
  kind: 'codebase';
  sources?: SourceAnchor[];
  relatedFiles?: string[];
}

interface CorpusStats {
  totalDocs: number;
  avgDocLength: number;
  df: Map<string, number>;
}

interface PageDoc {
  path: string;
  title: string;
  content: string;
  tokens: string[];
  tokenCount: number; // B10: raw (non-deduplicated) token count for BM25 dl
  sources?: string[];
}

const BM25_K1 = 1.5;
const BM25_B = 0.75;
const TITLE_BOOST = 3.0;
const RELATION_WEIGHT = new Map([['DEPENDS_ON', 3], ['REFERENCES', 2], ['MAPS_TO', 2], ['CONTAINS', 1]]);
const ENTRY_NODE_BOOST = 8;

/** 导航文件：在 context 模式下排除，避免模板文案干扰 BM25 */
const NAVIGATION_FILES = new Set(['router.md', 'index.md', 'hot.md']);

/** context 模式允许搜索的文件模式（白名单，覆盖 overview + modules + docs 含 G1-G6） */
const CONTEXT_ALLOWED_PATTERNS = [
  /overview\.md$/,
  /modules\/.+\.md$/,
  /docs\/.+\.md$/,
];

function countOccurrences(text: string, token: string): number {
  let count = 0;
  let idx = 0;
  const lower = (text.length > MAX_TOKENIZE_CHARS ? text.slice(0, MAX_TOKENIZE_CHARS) : text).toLowerCase();

  while (true) {
    idx = lower.indexOf(token, idx);

    if (idx === -1) break;
    count++;
    idx += token.length;
  }

  return count;
}

function buildCorpusStats(pages: PageDoc[]): CorpusStats {
  const df = new Map<string, number>();
  let totalLength = 0;

  for (const page of pages) {
    totalLength += page.tokenCount;
    const seen = new Set<string>();

    for (const token of page.tokens) {
      if (!seen.has(token)) {
        seen.add(token);
        df.set(token, (df.get(token) ?? 0) + 1);
      }
    }
  }

  return {
    totalDocs: pages.length,
    avgDocLength: pages.length > 0 ? totalLength / pages.length : 1,
    df,
  };
}

function scoreBM25(page: PageDoc, queryTokens: string[], stats: CorpusStats): number {
  let score = 0;
  const dl = page.tokenCount; // B10: use raw count, not unique count
  const { totalDocs, avgDocLength, df } = stats;

  for (const token of queryTokens) {
    const docFreq = df.get(token) ?? 0;
    const idf = Math.log((totalDocs - docFreq + 0.5) / (docFreq + 0.5) + 1);
    const tf = countOccurrences(page.content, token);
    const tfNorm = (tf * (BM25_K1 + 1)) / (tf + BM25_K1 * (1 - BM25_B + BM25_B * dl / avgDocLength));
    const titleHit = page.title.toLowerCase().includes(token) ? TITLE_BOOST : 0;
    score += idf * (tfNorm + titleHit);
  }

  return score;
}

/**
 * B8 fix: Match graph nodes to pages by slug/title instead of raw file paths.
 * Returns a set of node slugs that match the query.
 */
function findEntryNodes(queryTokens: string[], graph: GraphIndex): Set<string> {
  const entries = new Set<string>();

  for (const node of graph.nodes) {
    const text = `${node.slug} ${node.title}`.toLowerCase();

    for (const token of queryTokens) {
      if (token.length > 1 && text.includes(token)) {
        entries.add(node.slug);
        break;
      }
    }
  }

  return entries;
}

interface AdjEntry {
  neighbor: string;
  relation: string;
}

function buildAdjacencyMap(graph: GraphIndex): Map<string, AdjEntry[]> {
  const adj = new Map<string, AdjEntry[]>();

  for (const edge of graph.edges) {
    const fromList = adj.get(edge.from);

    if (fromList) {
      fromList.push({ neighbor: edge.to, relation: edge.relation });
    } else {
      adj.set(edge.from, [{ neighbor: edge.to, relation: edge.relation }]);
    }

    const toList = adj.get(edge.to);

    if (toList) {
      toList.push({ neighbor: edge.from, relation: edge.relation });
    } else {
      adj.set(edge.to, [{ neighbor: edge.from, relation: edge.relation }]);
    }
  }

  return adj;
}

/**
 * B8 fix: Match page paths to graph node slugs via title/filename matching.
 * B24 fix: Use 2-hop neighbors (halved weight for second hop).
 */
function computeGraphBoost(
  page: PageDoc,
  entryNodes: Set<string>,
  graph: GraphIndex,
  adj: Map<string, AdjEntry[]>,
): number {
  // Match page to graph nodes by title
  const pageTitle = page.title.toLowerCase();
  const pageFile = page.path.replace(/^evidence\/code\/[^/]+\//, '').replace('.md', '');

  // Check if this page IS an entry node (by title or slug match)
  for (const slug of entryNodes) {
    const slugParts = slug.split('/');
    const slugName = (slugParts.pop() ?? '').toLowerCase();

    if (slugName && (pageTitle.includes(slugName) || pageFile.includes(slugName))) {
      return ENTRY_NODE_BOOST;
    }
  }

  // Check 1-hop and 2-hop neighbors using adjacency map
  let maxBoost = 0;

  for (const entrySlug of entryNodes) {
    const neighbors = adj.get(entrySlug);

    if (!neighbors) continue;

    for (const { neighbor: neighborSlug, relation } of neighbors) {
      const neighborParts = neighborSlug.split('/');
      const neighborName = (neighborParts.pop() ?? '').toLowerCase();

      if (neighborName && (pageTitle.includes(neighborName) || pageFile.includes(neighborName))) {
        const relWeight = RELATION_WEIGHT.get(relation) ?? 1;
        const boost = relWeight * 0.8; // 1-hop

        if (boost > maxBoost) maxBoost = boost;
      }

      // 2-hop: check neighbors of this neighbor
      const hop2Neighbors = adj.get(neighborSlug);

      if (!hop2Neighbors) continue;

      for (const { neighbor: hop2Slug, relation: rel2 } of hop2Neighbors) {
        const hop2Parts = hop2Slug.split('/');
        const hop2Name = (hop2Parts.pop() ?? '').toLowerCase();

        if (hop2Name && (pageTitle.includes(hop2Name) || pageFile.includes(hop2Name))) {
          const relWeight = RELATION_WEIGHT.get(rel2) ?? 1;
          const boost = relWeight * 0.4; // 2-hop: half weight

          if (boost > maxBoost) maxBoost = boost;
        }
      }
    }
  }

  return maxBoost;
}

function extractSnippet(content: string, queryTokens: string[], maxLen: number = 300): string {
  const lower = content.toLowerCase();
  let bestIdx = 0;

  for (const token of queryTokens) {
    const idx = lower.indexOf(token);

    if (idx >= 0) {
      bestIdx = idx;
      break;
    }
  }

  const start = Math.max(0, bestIdx - 50);
  const end = Math.min(content.length, start + maxLen);
  let snippet = content.slice(start, end).replace(/\n+/g, ' ').trim();

  if (start > 0) snippet = '...' + snippet;

  if (end < content.length) snippet += '...';

  return snippet;
}

/**
 * `router.md` lists every codebase in either of the two formats production
 * code generates: `routerTemplate` (wiki-engine/adapters/templates.ts)
 * writes bullets linking `[[evidence/code/<slug>/index]]` — grouped under a
 * `### <domain>` header when AI domain classification ran, with an
 * unresolved component falling back to a bare `- <name>` line with no link
 * at all; `rebuildWikiIndex` (the path taken after an import) writes table
 * rows linking `[[code/<slug>/index]]` instead. Plus a `<!-- search-anchor:
 * ... -->` comment aggregating every codebase's keywords. At `--depth
 * route`, that single global file is the whole result, so a withheld
 * codebase must be stripped from it the same way its evidence directory is
 * excluded from `context`/`lookup` (#912).
 *
 * A line-only filter leaves an all-withheld domain's `### <domain>` header
 * (and any unlinked fallback line under it) behind with nothing linked left
 * to filter it by, still naming the withheld domain. So this groups lines
 * into sections at each markdown header first: a section whose links are
 * ALL withheld (at least one found, none allowed) is dropped whole, header
 * included.
 *
 * A mixed section — some links allowed, some withheld — keeps its header
 * and drops only the withheld-linked lines, same as before. But an
 * unresolved component's bare `- <name>` fallback line carries no link at
 * all, so `lineSlug` can never attribute it to either side; nothing marks
 * it as the withheld codebase's own stray line versus the allowed one's.
 * This function only ever runs when at least one codebase IS withheld (the
 * caller skips it otherwise), so that ambiguity can't be resolved safely —
 * failing closed means dropping every such unattributable bullet
 * unconditionally, the same rule `scopeGlobalGraph` applies to graph
 * ownership it cannot verify, rather than trusting an unlinked line is
 * innocent just because something else nearby has an allowed link.
 *
 * A domain can ALSO end up with every one of its bullets unlinked — an AI
 * domain classification that groups only components routerTemplate failed
 * to match to any known project. `slugs` is then empty for that section, so
 * the all-withheld check above never triggers (there is nothing linked to
 * call "all withheld"), yet the per-line bare-bullet rule still drops every
 * one of those bullets — leaving the bare `### <domain>` header behind with
 * nothing under it, naming the domain regardless of whether it was the
 * withheld codebase's own. So a section whose bullets existed but NONE
 * survived line filtering is dropped whole (header included) the same way
 * an all-withheld one is, rather than only checking whether any were linked.
 */
function filterRouterContent(content: string, withheldCodebases: string[]): string {
  const withheld = new Set(withheldCodebases.map(caseFoldKey));

  const lineSlug = (line: string): string | null => {
    const match = line.match(/(?:evidence\/)?code\/([^/\]]+)/);

    return match ? caseFoldKey(match[1]) : null;
  };

  const isBullet = (line: string): boolean => /^-\s/.test(line);

  const survivesFilter = (line: string): boolean => {
    const slug = lineSlug(line);

    if (slug) return !withheld.has(slug);

    return !isBullet(line);
  };

  const lines = content.split('\n');
  const sections: string[][] = [[]];

  for (const line of lines) {
    if (/^#{1,6}\s/.test(line) && sections[sections.length - 1].length > 0) {
      sections.push([]);
    }

    sections[sections.length - 1].push(line);
  }

  const kept: string[] = [];

  for (const section of sections) {
    const bullets = section.filter(isBullet);
    const dropWhole = bullets.length > 0 && bullets.every((line) => !survivesFilter(line));

    if (dropWhole) continue;

    for (const line of section) {
      if (line.startsWith('<!-- search-anchor:')) continue;

      if (!survivesFilter(line)) continue;
      kept.push(line);
    }
  }

  return kept.join('\n');
}

async function loadWikiPages(
  wikiRoot: string,
  depth: 'route' | 'context' | 'lookup',
  withheldCodebases: string[] = [],
): Promise<PageDoc[]> {
  const pages: PageDoc[] = [];

  if (depth === 'route') {
    // route 模式：只加载 router.md（路由入口）
    const routerPath = path.join(wikiRoot, 'router.md');

    try {
      const rawContent = await readRegularFile(routerPath, 'utf-8');

      const content = withheldCodebases.length > 0
        ? filterRouterContent(rawContent, withheldCodebases)
        : rawContent;

      const titleMatch = content.match(/^title:\s*(.+)$/m);
      const title = titleMatch ? titleMatch[1].trim() : 'Team Wiki Router';
      pages.push({
        path: 'router.md',
        title,
        content,
        tokens: tokenize(content),
        tokenCount: tokenCount(content),
      });
    } catch {
      // router.md 不存在则跳过
    }

    return pages;
  }

  const evidenceDir = path.join(wikiRoot, 'evidence', 'code');
  let projectDirs: string[];

  try {
    const entries = await readdir(evidenceDir, { withFileTypes: true });
    projectDirs = entries.filter(e => e.isDirectory()).map(e => e.name);
  } catch {
    return pages;
  }

  // A codebase slug a role or project declared under `resources.wiki` but did
  // not select stays out of recall for this directory (#912), the same way an
  // inactive docs namespace stays out. Case-folded: `evidence/code/Payments/`
  // and a declared `payments` are the same slug on a case-insensitive filesystem.
  if (withheldCodebases.length > 0) {
    const withheld = new Set(withheldCodebases.map(caseFoldKey));
    projectDirs = projectDirs.filter((project) => !withheld.has(caseFoldKey(project)));
  }

  for (const project of projectDirs) {
    const projectDir = path.join(evidenceDir, project);
    await loadPagesRecursive(projectDir, `evidence/code/${project}`, pages, depth);
  }

  return pages;
}

const MAX_RECURSION_DEPTH = 10;

/**
 * Filter a raw frontmatter `source` list down to in-repo file-path anchors.
 *
 * teamwiki pages carry heterogeneous `source` values: real file paths
 * (buildEvidencePages), a repo URL (overview.md), or a bare directory
 * (modules pages). Only concrete file paths are useful as "which files to
 * change" anchors, so this drops URLs and directory-only entries.
 *
 * Extension-less files (Makefile, Dockerfile, LICENSE, Jenkinsfile, etc.)
 * are intentionally preserved — they are valid source anchors produced by
 * codebase-extract.
 *
 * @param sources  Raw source entries from frontmatter (may be undefined).
 * @returns         Cleaned, trimmed file-path anchors, or undefined when none remain.
 */
function sanitizeSources(sources: string[] | undefined): string[] | undefined {
  if (sources === undefined) return undefined;

  const cleaned = sources
    .map((s) => s.trim())
    .filter((trimmed) => {
      if (trimmed === '') return false;

      // Exclude URLs: http://, https://, or any other protocol via ://
      if (/^https?:\/\//i.test(trimmed)) return false;

      if (trimmed.includes('://')) return false;

      // Exclude bare directories (trailing slash)
      if (trimmed.endsWith('/')) return false;

      return true;
    });

  return cleaned.length > 0 ? cleaned : undefined;
}

export function extractSourceDescriptions(sources: string[], pageContent: string): SourceAnchor[] {
  const lines = pageContent.split('\n');

  return sources.map((source) => {
    const slashIdx = source.lastIndexOf('/');
    const basename = slashIdx >= 0 ? source.slice(slashIdx + 1) : source;

    let matchLineIdx = -1;

    for (let i = 0; i < lines.length; i++) {
      if (lines[i].includes(source)) {
        matchLineIdx = i;
        break;
      }
    }

    if (matchLineIdx === -1) {
      for (let i = 0; i < lines.length; i++) {
        if (lines[i].includes('`file:') && lines[i].includes(basename)) {
          matchLineIdx = i;
          break;
        }
      }
    }

    if (matchLineIdx === -1) {
      for (let i = 0; i < lines.length; i++) {
        if (lines[i].includes(basename)) {
          matchLineIdx = i;
          break;
        }
      }
    }

    if (matchLineIdx === -1) return { path: source };

    let h3Idx = -1;

    for (let i = matchLineIdx; i >= 0; i--) {
      if (lines[i].startsWith('### ')) {
        h3Idx = i;
        break;
      }
    }

    if (h3Idx === -1) return { path: source };

    let descIdx = -1;

    for (let i = h3Idx + 1; i < lines.length; i++) {
      const line = lines[i];

      if (line.trim() === '') continue;

      if (line.startsWith('#') || line.startsWith('-') || line.startsWith('`')) break;
      descIdx = i;
      break;
    }

    if (descIdx === -1) return { path: source };

    const chars = Array.from(lines[descIdx]);
    const desc = chars.length > 40 ? chars.slice(0, 40).join('') : lines[descIdx];

    return { path: source, desc };
  });
}

/** The frontmatter a page is indexed by; a field of another type counts as absent, a source that is not text is skipped. */
const PageFrontmatterSchema = z.object({
  title: z.string().optional().catch(undefined),
  source: z.union([z.array(z.string().nullable().catch(null)), z.string()]).optional().catch(undefined),
});

async function loadPagesRecursive(
  dir: string,
  relativePath: string,
  pages: PageDoc[],
  depth: 'route' | 'context' | 'lookup',
  currentDepth: number = 0,
): Promise<void> {
  if (currentDepth >= MAX_RECURSION_DEPTH) return;

  const entries = await readdir(dir, { withFileTypes: true })
    .catch((): Dirent[] => []);

  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);

    if (entry.isDirectory()) {
      await loadPagesRecursive(
        fullPath, `${relativePath}/${entry.name}`,
        pages, depth, currentDepth + 1,
      );
    } else if (entry.name.endsWith('.md')) {
      const relFilePath = `${relativePath}/${entry.name}`;

      if (depth === 'context') {
        // 先检查白名单模式（overview/modules/docs 下的文件）
        if (!CONTEXT_ALLOWED_PATTERNS.some(p => p.test(relFilePath))) continue;
        // 仅排除项目根层级的导航文件（不影响 docs/index.md 等嵌套文件）
        const relSegments = relFilePath.split('/');
        const depthFromProject = relSegments.length - 3; // evidence/code/<project>/ = 3 segments

        if (depthFromProject <= 1 && NAVIGATION_FILES.has(entry.name)) continue;
      }

      try {
        const content = await readRegularFile(fullPath, 'utf-8');
        let title: string;
        let sources: string[] | undefined;

        try {
          const data = PageFrontmatterSchema.parse(parseMatter(content).data);
          title = data.title?.trim() || entry.name.replace('.md', '');
          const raw = data.source;

          if (Array.isArray(raw)) {
            const filtered = raw.flatMap((s) => (s !== null && s.trim() !== '' ? [s] : []));
            sources = filtered.length > 0 ? filtered : undefined;
          } else if (raw !== undefined && raw.trim() !== '') {
            sources = [raw.trim()];
          } else {
            sources = undefined;
          }
        } catch {
          // gray-matter 解析失败（frontmatter 格式损坏）→ 降级为正则抓 title，sources 置空
          const titleMatch = content.match(/^title:\s*(.+)$/m);
          title = titleMatch ? titleMatch[1].trim() : entry.name.replace('.md', '');
          sources = undefined;
        }

        pages.push({
          path: relFilePath,
          title,
          content,
          tokens: tokenize(content),
          tokenCount: tokenCount(content),
          sources: sanitizeSources(sources),
        });
      } catch {
        continue;
      }
    }
  }
}

// B7: Use protocol loadGraphIndex instead of local implementation
//
// A withheld codebase must not reach recall through the graph either (#912):
// its nodes could otherwise still match as BM25 entry nodes, boost an
// allowed page's score via a graph neighbor, or surface through
// `relatedFiles` via a cross-repo edge. Rebuilding the graph from only the
// allowed per-repo files (the first fix) turned out to silently drop
// anything that lives only in the global file, e.g. `--reconcile`'s
// product<->code MAPS_TO edges — so this instead takes the real global
// graph and subtracts the withheld codebase's own content; see
// scopeGlobalGraph's doc comment in graph-aggregate.ts for why that also
// closes the cross-repo-edge leak despite fact-level nodes carrying no
// `evidence/code/<slug>/` prefix to filter by.
async function loadGraph(wikiRoot: string, withheldCodebases: string[] = []): Promise<GraphIndex | null> {
  if (withheldCodebases.length === 0) {
    const { loadGraphIndex } = await import('./wiki-engine/core/graph-index.schema.js');

    return loadGraphIndex(wikiRoot);
  }

  const { scopeGlobalGraph } = await import('./graph-aggregate.js');
  const withheld = new Set(withheldCodebases.map((slug) => caseFoldKey(slug)));

  return scopeGlobalGraph(wikiRoot, withheld);
}

export interface QueryCodeKnowledgeOptions {
  wikiRoot: string;
  limit?: number;
  /** route: 只返回路由建议；context: 搜索 overview+modules+docs；lookup: 全量搜索 */
  depth?: 'route' | 'context' | 'lookup';
  /** Codebase slugs (evidence/code/<slug>/) a role or project declared under `resources.wiki` but did not activate (#912). */
  withheldCodebases?: string[];
}

export async function queryCodeKnowledge(
  query: string,
  options: QueryCodeKnowledgeOptions,
): Promise<CodeKnowledgeResult[]> {
  const { wikiRoot, limit = 5, depth = 'context', withheldCodebases = [] } = options;

  const pages = await loadWikiPages(wikiRoot, depth, withheldCodebases);

  if (pages.length === 0) return [];

  if (depth === 'route') {
    return [{
      page: pages[0].path,
      title: pages[0].title,
      score: 10,
      snippet: pages[0].content.slice(0, 800),
      kind: 'codebase',
      sources: pages[0].sources
        ? extractSourceDescriptions(pages[0].sources, pages[0].content)
        : undefined,
    }];
  }

  const graph = await loadGraph(wikiRoot, withheldCodebases);
  const queryTokens = tokenize(query);

  if (queryTokens.length === 0) return [];

  const stats = buildCorpusStats(pages);
  const entryNodes = graph ? findEntryNodes(queryTokens, graph) : new Set<string>();
  const adj = graph ? buildAdjacencyMap(graph) : new Map<string, AdjEntry[]>();

  const scored: Array<{ page: PageDoc; score: number }> = [];

  for (const page of pages) {
    let score = scoreBM25(page, queryTokens, stats);

    if (graph) {
      score += computeGraphBoost(page, entryNodes, graph, adj);
    }

    if (score > 0) {
      scored.push({ page, score });
    }
  }

  scored.sort((a, b) => b.score - a.score);

  const TOKEN_BUDGET: Record<NonNullable<QueryCodeKnowledgeOptions['depth']>, number> = { route: 2000, context: 5000, lookup: 20000 };
  const budget = TOKEN_BUDGET[depth] ?? 5000;
  const estimateTokens = (text: string) => Math.ceil(text.length / 3.5);

  const forwardDeps = new Map<string, string[]>();

  if (graph && depth === 'lookup') {
    for (const edge of graph.edges) {
      if (edge.from === edge.to) continue;
      const list = forwardDeps.get(edge.from);

      if (list) { list.push(edge.to); } else { forwardDeps.set(edge.from, [edge.to]); }
    }
  }

  const results: CodeKnowledgeResult[] = [];
  let tokenUsed = 0;

  for (const { page, score } of scored) {
    if (results.length >= limit) break;

    let snippet: string;

    if (depth === 'lookup') {
      const maxChars = Math.floor(budget * 3.5 * 0.7 / Math.max(limit, 1));
      snippet = page.content.slice(0, maxChars);
    } else {
      snippet = extractSnippet(page.content, queryTokens);
    }

    const cost = estimateTokens(page.title + ' ' + snippet);

    if (tokenUsed + cost > budget && results.length > 0) break;
    tokenUsed += cost;

    let relatedFiles: string[] | undefined;

    if (page.sources && page.sources.length > 0) {
      const sourceSet = new Set<string>(page.sources);
      const neighbors = new Set<string>();

      for (const src of page.sources) {
        const deps = forwardDeps.get(src);

        if (deps) { for (const d of deps) { if (!sourceSet.has(d)) { neighbors.add(d); } } }
      }

      if (neighbors.size > 0) {
        relatedFiles = [...neighbors].slice(0, 15);
      }
    }

    results.push({
      page: page.path,
      title: page.title,
      score,
      snippet,
      kind: 'codebase',
      sources: page.sources
        ? extractSourceDescriptions(page.sources, page.content)
        : undefined,
      relatedFiles,
    });
  }

  return results;
}
