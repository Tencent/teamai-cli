// -*- coding: utf-8 -*-
import fs from 'node:fs/promises';
import path from 'node:path';

import { readRegularFileNoLink, writeRegularFile } from '@teamai/shared/regular-file';
import { z } from 'zod';
import type { DefaultFolderParams } from '../default-folders.js';

import { DRAFT_SUFFIX, ensureDir, errnoCode, listDirs, listFiles, readFileSafe } from '../utils/fs.js';
import { parseJson } from '@teamai/shared/json';
import { listLearningFiles } from '../utils/learnings-roots.js';
import { parseFrontmatter } from '../utils/frontmatter.js';
import { resolveReal } from '../utils/path-safety.js';
import { tokenize } from '../utils/tokenizer.js';
import { readUserVotes } from '../votes.js';
import { log } from '@teamai/shared/log';

export interface StaleEntry {
  docId: string;
  path: string;
  recalledCount: number;
  upvotedCount: number;
  userCount: number;
  type: string;
}

/** The gates an entry passes to be stale, and how many adopted learnings a draft's prompt shows, from the `params.yaml` of `teamai-draft-learning-updates`. */
export type StaleGates = DefaultFolderParams<'workflows', 'teamai-draft-learning-updates'>;

/**
 * Find docs/rules/skills that are frequently recalled but rarely adopted.
 * These are candidates for quality improvement.
 */
export async function findStaleEntries(
  votesDir: string,
  knowledgeDirs: { docs?: string; rules?: string; skills?: string },
  gates: StaleGates,
): Promise<StaleEntry[]> {
  const perDoc = new Map<string, { recalled: number; upvoted: number; users: Set<string> }>();

  const voteFiles = await listFiles(votesDir);

  for (const file of voteFiles) {
    if (!file.endsWith('.yaml') && !file.endsWith('.yml')) continue;
    const username = file.replace(/\.(yaml|yml)$/, '');
    const filePath = path.join(votesDir, file);

    try {
      const data = await readUserVotes(filePath);

      for (const [docId, entry] of Object.entries(data.votes)) {
        const existing = perDoc.get(docId) ?? { recalled: 0, upvoted: 0, users: new Set<string>() };
        existing.recalled += entry.recalled_count ?? 0;
        existing.upvoted += entry.upvoted_count ?? 0;

        if ((entry.recalled_count ?? 0) > 0) existing.users.add(username);
        perDoc.set(docId, existing);
      }
    } catch {
      continue;
    }
  }

  const candidates: StaleEntry[] = [];
  const unresolved: string[] = [];

  for (const [docId, data] of perDoc) {
    if (data.recalled < gates.min_recalled) continue;

    if (data.upvoted > gates.max_upvoted) continue;

    if (data.users.size < gates.min_users) continue;

    const found = await resolveEntry(docId, knowledgeDirs);

    if (!found) {
      // The entry cleared every threshold, so it is exactly what this command is
      // looking for; dropping it silently is what hid #1735 for so long, where
      // every skill vote id resolved to nothing and the report simply never
      // listed one. Collected instead of logged one by one: a votes file also
      // holds learnings, which are not in `knowledgeDirs` by design, so on a
      // real team this list is mostly expected rather than alarming.
      unresolved.push(docId);
      continue;
    }

    candidates.push({
      docId,
      path: found.path,
      recalledCount: data.recalled,
      upvotedCount: data.upvoted,
      userCount: data.users.size,
      type: found.type,
    });
  }

  if (unresolved.length > 0) {
    const shown = unresolved.slice(0, 5).join(', ');
    const rest = unresolved.length > 5 ? ` and ${unresolved.length - 5} more` : '';

    log.warn(
      `${unresolved.length} entry(ies) reached the threshold but no file matched under docs/, rules/ or skills/: ${shown}${rest}`,
    );
    log.debug(`Unresolved vote ids: ${unresolved.join(', ')}`);
  }

  return candidates.sort((a, b) => b.recalledCount - a.recalledCount);
}

interface ResolvedEntry {
  path: string;
  type: 'docs' | 'rules' | 'skills';
}

function knowledgeRootsOf(repoPath: string): readonly string[] {
  return [
    path.join(repoPath, 'docs'),
    path.join(repoPath, 'rules'),
    path.join(repoPath, 'skills'),
  ];
}

function isStrictlyWithin(root: string, candidate: string): boolean {
  const rel = path.relative(root, candidate);

  return rel.length > 0 && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

/** A relative doc/rule vote id: allows nested namespaces but never traversal, null bytes, or absolute paths. */
function isSafeRelativeEntryPath(value: string): boolean {
  if (value.length === 0 || value.includes('\0')) return false;

  if (value.startsWith('/') || value.startsWith('\\') || /^[A-Za-z]:/.test(value)) return false;

  return value.split(/[/\\]/).every((segment) => segment.length > 0 && segment !== '.' && segment !== '..');
}

async function isContainedRegularFile(candidate: string, root: string): Promise<boolean> {
  if (!isStrictlyWithin(path.resolve(root), path.resolve(candidate))) return false;

  try {
    const stats = await fs.lstat(candidate);

    if (!stats.isFile()) return false;
  } catch {
    return false;
  }

  return isStrictlyWithin(resolveReal(root), resolveReal(candidate));
}

async function assertNotLinkOrNonFile(filePath: string): Promise<void> {
  try {
    const stats = await fs.lstat(filePath);

    if (stats.isSymbolicLink() || !stats.isFile()) {
      throw new Error(`Refusing to access symlink or non-regular file: "${filePath}"`);
    }
  } catch (error) {
    if (errnoCode(error) === 'ENOENT') return;
    throw error;
  }
}

interface VerifiedEntryPath {
  resolvedPath: string;
  realRoots: readonly string[];
}

function assertKnowledgeEntryPath(entryPath: string, repoPath: string): VerifiedEntryPath {
  if (entryPath.length === 0 || entryPath.includes('\0')) {
    throw new Error('Path traversal detected: entry path must be non-empty and contain no null bytes');
  }

  const resolvedPath = path.resolve(entryPath);
  const realEntry = resolveReal(resolvedPath);
  const realRoots = knowledgeRootsOf(repoPath).map((root) => resolveReal(root));

  if (!realRoots.some((root) => isStrictlyWithin(root, realEntry))) {
    throw new Error(`Path traversal detected: "${realEntry}" is outside allowed knowledge directories under "${repoPath}"`);
  }

  return { resolvedPath, realRoots };
}

/**
 * Where a vote id lives on disk.
 *
 * The type comes from the directory that matched rather than from a substring of
 * the path: the old `includes('/docs/')` test was false for every entry on
 * Windows, where `path.join` yields backslashes, so every entry there was typed
 * `unknown`.
 */
async function resolveEntry(
  docId: string,
  dirs: { docs?: string; rules?: string; skills?: string },
): Promise<ResolvedEntry | null> {
  if (isSafeRelativeEntryPath(docId)) {
    const filename = docId.endsWith('.md') ? docId : `${docId}.md`;
    const segments = filename.split(/[/\\]/);

    for (const [type, dir] of [['docs', dirs.docs], ['rules', dirs.rules]] as const) {
      if (!dir) continue;
      const candidate = path.join(dir, ...segments);

      if (await isContainedRegularFile(candidate, dir)) return { path: candidate, type };
    }
  }

  if (!dirs.skills) return null;

  const skillPath = await findSkillFile(dirs.skills, docId.replace(/\.md$/i, ''));

  return skillPath ? { path: skillPath, type: 'skills' } : null;
}

/** A skill name is one path segment: a vote id is never a path. */
function isSingleSegment(value: string): boolean {
  return value.length > 0
    && value !== '.'
    && value !== '..'
    && !value.includes('/')
    && !value.includes('\\')
    && !value.includes('\0');
}

/**
 * The `SKILL.md` a skill vote id names, or null.
 *
 * A skill is a directory holding `SKILL.md`, not a markdown file: the search
 * index records its vote id as the bare skill name (`collectSkillEntries`), so
 * joining that name onto `skills/` as `<name>.md` never matches anything and
 * every skill was silently skipped (#1735). Both layouts have to be tried —
 * `skills/<name>/SKILL.md` and `skills/<namespace>/<name>/SKILL.md` — because a
 * team repo adds the namespace level while a personal one does not.
 */
async function findSkillFile(skillsDir: string, skillName: string): Promise<string | null> {
  if (!isSingleSegment(skillName)) return null;

  const skillMdIn = async (dir: string): Promise<string | null> => {
    const candidate = path.join(dir, 'SKILL.md');

    return await isContainedRegularFile(candidate, skillsDir) ? candidate : null;
  };

  const flat = await skillMdIn(path.join(skillsDir, skillName));

  if (flat) return flat;

  // `listDirs` reads only names directly under `skills/`, so a namespaced
  // layout costs one directory listing and one `pathExists` per namespace.
  for (const ns of await listDirs(skillsDir)) {
    if (!isSingleSegment(ns)) continue;

    const namespaced = await skillMdIn(path.join(skillsDir, ns, skillName));

    if (namespaced) return namespaced;
  }

  return null;
}

/**
 * Log stale entry candidates for user review.
 */
export function reportStaleEntries(entries: StaleEntry[]): void {
  if (entries.length === 0) {
    log.info('No stale entries found that need quality updates.');

    return;
  }

  log.info(`Found ${entries.length} entry(ies) recalled often but rarely adopted:`);

  for (const entry of entries) {
    log.info(
      `  - [${entry.type}] ${entry.docId}: recalled ${entry.recalledCount}x by ${entry.userCount} users, adopted ${entry.upvotedCount}x`,
    );
  }
}

/**
 * Find learnings that users actually adopted (high upvoted_count) during the
 * same period a stale entry was being ignored. These serve as context for the
 * AI to understand what the team actually preferred.
 */
export interface RelatedAdoptedLearningsOptions {
  limit: number;
  namespaces?: readonly string[];
}

export async function findRelatedAdoptedLearnings(
  staleEntry: Pick<StaleEntry, 'docId' | 'path'>,
  votesDir: string,
  learningsDirs: readonly string[],
  { limit, namespaces }: RelatedAdoptedLearningsOptions,
): Promise<string[]> {
  const perDoc = new Map<string, number>();
  const voteFiles = await listFiles(votesDir);

  for (const file of voteFiles) {
    if (!file.endsWith('.yaml') && !file.endsWith('.yml')) continue;

    try {
      const data = await readUserVotes(path.join(votesDir, file));

      for (const [docId, entry] of Object.entries(data.votes)) {
        if (docId === staleEntry.docId) continue;

        if ((entry.upvoted_count ?? 0) > 0) {
          perDoc.set(docId, (perDoc.get(docId) ?? 0) + (entry.upvoted_count ?? 0));
        }
      }
    } catch {
      continue;
    }
  }

  const byName = new Map(
    (await listLearningFiles(learningsDirs, namespaces))
      .map((learning) => [toPosix(learning.file), learning.absPath] as const),
  );

  // Filtered before the limit is applied. Slicing first spent every slot on the
  // team's most-opened entries whatever they were, so five popular docs left
  // nothing for a learning that belonged in the draft (#1735).
  const candidates = [...perDoc.entries()].flatMap(([docId, upvotes]) => {
    const file = learningFileFor(docId, byName);

    return file === null ? [] : [{ docId, upvotes, file }];
  });

  if (candidates.length === 0) return [];

  // Ranked by what the entry is about, not by popularity: the prompt asks the
  // model to incorporate these, so an unrelated learning is worse than none.
  const entryTokens = await entryTopicTokens(staleEntry);

  const ranked = candidates.flatMap((candidate) => {
    const relevance = overlapCount(entryTokens, nameTokensOf(candidate.docId));

    return relevance > 0 ? [{ ...candidate, relevance }] : [];
  }).sort((a, b) => b.relevance - a.relevance || b.upvotes - a.upvotes).slice(0, limit);

  const contents: string[] = [];

  for (const candidate of ranked) {
    const content = await readFileSafe(candidate.file);

    if (content) contents.push(content);
  }

  return contents;
}

/**
 * The learning a vote id names, or null when the id is a doc, a rule or a skill.
 *
 * `listLearningFiles` keys a namespaced learning by its path inside the root, so
 * the id a vote carries and the key a listing carries agree only when the
 * namespace is part of the id — which it is, since the index records the same
 * relative path. Both sides are compared with `/`: the listing joins with
 * `path.sep`, while a vote id keeps the `/` the index wrote, so on Windows a
 * namespaced learning never matched at all.
 */
function learningFileFor(docId: string, byName: ReadonlyMap<string, string>): string | null {
  const filename = docId.endsWith('.md') ? docId : `${docId}.md`;

  return byName.get(toPosix(filename)) ?? null;
}

function toPosix(value: string): string {
  return value.replaceAll('\\', '/');
}

/** The name part of a vote id: no namespace directory, no extension. */
function nameOf(docId: string): string {
  const stem = docId.replace(/\.md$/i, '');
  const cut = Math.max(stem.lastIndexOf('/'), stem.lastIndexOf('\\'));

  return cut >= 0 ? stem.slice(cut + 1) : stem;
}

function nameTokensOf(docId: string): Set<string> {
  return new Set(tokenize(nameOf(docId).replace(/[-_.]+/g, ' ')));
}

/**
 * The frontmatter fields that say what an entry is about. A field of the wrong
 * type reads as absent, as it does in the index: these are hand-written files, so
 * one malformed tag must not fail the whole scan.
 */
const TopicSchema = z.looseObject({
  title: z.string().optional().catch(undefined),
  tags: z.array(z.string().catch('')).optional().catch(undefined),
});

/**
 * What an entry is about, from what it says about itself: its title and tags when
 * it has frontmatter, and its name either way. Deliberately not its body — the
 * body of every entry in a repository shares that repository's vocabulary, which
 * would make everything look related to everything.
 */
async function entryTopicTokens(staleEntry: Pick<StaleEntry, 'docId' | 'path'>): Promise<Set<string>> {
  const tokens = nameTokensOf(staleEntry.docId);
  const content = await readFileSafe(staleEntry.path);

  if (!content) return tokens;

  const { title, tags } = TopicSchema.parse(parseFrontmatter(content).data);

  if (title) {
    for (const token of tokenize(title)) tokens.add(token);
  }

  for (const tag of tags ?? []) {
    for (const token of tokenize(tag)) tokens.add(token);
  }

  return tokens;
}

function overlapCount(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  let shared = 0;

  for (const token of b) {
    if (a.has(token)) shared++;
  }

  return shared;
}

/** A stale entry, as a step of a teamai-draft-learning-updates run passes it to the next. */
export interface DraftEntry {
  doc_id: string;
  path: string;
  type: string;
  recalled_count: number;
  upvoted_count: number;
  user_count: number;
}

/**
 * The `stale` step: lists the entries recalled often but rarely adopted, as `--dry-run` does, and says that their
 * drafts come next when there are any.
 */
async function stale(votesDir: string, repoPath: string, gates: StaleGates): Promise<{ entries: DraftEntry[] }> {
  const entries = await findStaleEntries(
    votesDir,
    { docs: path.join(repoPath, 'docs'), rules: path.join(repoPath, 'rules'), skills: path.join(repoPath, 'skills') },
    gates,
  );

  reportStaleEntries(entries);

  if (entries.length > 0) log.info('\nGenerating AI-powered update drafts...');

  return {
    entries: entries.map((entry) => ({
      doc_id: entry.docId, path: entry.path, type: entry.type, recalled_count: entry.recalledCount, upvoted_count: entry.upvotedCount, user_count: entry.userCount,
    })),
  };
}

export interface DraftContextOptions extends RelatedAdoptedLearningsOptions {
  repoPath: string;
}

/**
 * The `context` step: the entry's content, and the learnings members adopted instead, as the part of the prompt that
 * shows them, or '' when there are none.
 */
async function context(
  entry: { path: string; docId: string },
  votesDir: string,
  learningsDirs: readonly string[],
  options: DraftContextOptions,
): Promise<{ content: string; related: string }> {
  const { resolvedPath } = assertKnowledgeEntryPath(entry.path, options.repoPath);

  let content: string;

  try {
    content = await readRegularFileNoLink(resolvedPath, 'utf-8');
  } catch (error) {
    if (errnoCode(error) === 'ENOENT') {
      throw new Error(`${entry.path} is empty or cannot be read, so there is nothing to draft an update of.`, { cause: error });
    }

    throw error;
  }

  if (!content) throw new Error(`${entry.path} is empty or cannot be read, so there is nothing to draft an update of.`);
  const related = await findRelatedAdoptedLearnings({ docId: entry.docId, path: resolvedPath }, votesDir, learningsDirs, options);

  return {
    content,
    related: related.length > 0
      ? `\n\nThe following learnings were actually adopted by team members (these represent what the team found more useful):\n\n${related.map((l, i) => `--- Learning ${i + 1} ---\n${l}`).join('\n\n')}`
      : '',
  };
}

/** The `write` step: writes `draft` beside the entry at `entryPath`, as `<entry>.draft.md`. */
async function writeDraft(entryPath: string, draft: string, repoPath: string): Promise<{ draft: string }> {
  const { resolvedPath, realRoots } = assertKnowledgeEntryPath(entryPath, repoPath);
  await assertNotLinkOrNonFile(resolvedPath);

  const draftPath = `${resolvedPath}${DRAFT_SUFFIX}`;
  assertKnowledgeEntryPath(draftPath, repoPath);
  await assertNotLinkOrNonFile(draftPath);

  const parentDir = path.dirname(draftPath);

  const isAllowedParent = (): boolean => {
    const realParent = resolveReal(parentDir);

    return realRoots.some((root) => realParent === root || isStrictlyWithin(root, realParent));
  };

  if (!isAllowedParent()) {
    throw new Error(`Path traversal detected: "${parentDir}" resolves outside allowed knowledge directories under "${repoPath}"`);
  }

  await ensureDir(parentDir);

  if (!isAllowedParent()) {
    throw new Error(`Path traversal detected: "${parentDir}" resolves outside allowed knowledge directories under "${repoPath}"`);
  }

  await assertNotLinkOrNonFile(draftPath);
  await writeRegularFile(draftPath, draft);
  log.success(`  Draft written: ${draftPath}`);

  return { draft: draftPath };
}

const DraftResultsSchema = z.array(z.object({ item: z.object({ path: z.string() }), outcome: z.string() }));

/** How each entry of the `draft` step went, as its results say. */
type DraftResult = z.infer<typeof DraftResultsSchema>[number];

/** The results of the `draft` step, as the `report` step is given them in JSON. */
function parseResults(json: string): DraftResult[] {
  return DraftResultsSchema.parse(parseJson(json));
}

/**
 * The `report` step: what the shortcut prints, each entry it could not draft and what to do with the drafts, and exit
 * code 1 when an entry could not be drafted.
 */
function report(items: readonly DraftResult[]) {
  const failed = items.filter(({ outcome }) => outcome !== 'success');
  const lines = failed.map(({ item }) => `Could not draft ${item.path}.`);

  if (failed.length < items.length) lines.push('Review drafts, then rename .draft.md -> .md to apply updates.');

  return { text: lines.join('\n'), exit_code: failed.length > 0 ? 1 : 0 };
}

/** The steps of teamai's default teamai-draft-learning-updates workflow, each a `recall maintenance` verb. */
export const DraftLearningUpdates = { stale, context, writeDraft, parseResults, report } as const;
