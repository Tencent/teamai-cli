import fs from 'node:fs/promises';
import path from 'node:path';
import { expandHome } from '@teamai/shared/home';
import { z } from 'zod';
import type { JsonValue } from '@teamai/shared/json';
import { warnOnce } from './utils/warn-once.js';
import { readRegularFile } from '@teamai/shared/regular-file';

/**
 * What `manifest/projects.yaml` and `manifest/roles.yaml` share: the spelling of
 * a resource namespace, and the shape of the error a bad manifest produces.
 *
 * A namespace becomes a path component (`skills/<namespace>/`,
 * `agents/<namespace>/`, `learnings/<namespace>/`), so it may not escape the
 * directory it names. Nothing else about it is constrained: it is a directory
 * name, so any name a filesystem accepts — non-ASCII, or holding a space —
 * stays valid. (A project id is narrower still, because it is also typed on the
 * command line; that guard lives with the project schema.)
 */
// `:` is unsafe with the separators rather than merely unusual: on Windows
// `path.resolve(base, 'C:evil')` is drive-relative and lands outside `base`.
// The control ranges are both of them, C0 with DEL and C1: a segment carrying one
// is a name no admin typed on purpose, and it renders as something other than
// what it is in a terminal that reports the path back.
const UNSAFE_SEGMENT = /[/\\:\p{Cc}]/u;

// Win32 strips trailing spaces and periods from every path component, so a
// namespace ending in one is not the directory the manifest names: `.. ` arrives
// as `..` and escapes the parent, `frontend.` arrives as `frontend` and lands in
// another namespace's directory, which is the isolation the namespace exists for.
// Refusing the trailing character covers both, and `.`/`..` fall out of it.
const TRAILING_DOT_OR_SPACE = /[ .]$/;

// Windows reserves these names for devices in every directory, extension or not:
// `CON`, `NUL`, `COM1`, `CON.txt` all open a device rather than a file, so a
// namespace spelled that way cannot be the directory the manifest means. The set
// is `CON`, `PRN`, `AUX`, `NUL`, `COM1`-`COM9` and `LPT1`-`LPT9`, plus the console
// handles `CONIN$` and `CONOUT$`; `COM0` and `LPT0` are ordinary names and keep
// parsing. Windows also reads the superscript
// forms of 1, 2 and 3 (U+00B9, U+00B2, U+00B3) as device numbers, so those go in
// with the ASCII digits.
//
// The project id is deliberately left out of this, the way it is left out of the
// rules above: it is a working POSIX directory name that the id rule has always
// accepted, and narrowing it would break manifests that parse today.
const WINDOWS_DEVICE_NAME = /^(con|conin\$|conout\$|prn|aux|nul|(com|lpt)[1-9\u00b9\u00b2\u00b3])(\.|$)/i;

/**
 * A manifest this CLI reads from `manifest/`. Names the file in every error a
 * manifest read or parse produces, so one spelling serves all of them.
 */
export type ManifestKind = 'projects' | 'roles' | 'members';

/** True if `seg` is safe to use as a single path segment (no separators, no `..`). */
export function isSafeNamespaceSegment(seg: string): boolean {
  return seg.length > 0
    && !UNSAFE_SEGMENT.test(seg)
    && !TRAILING_DOT_OR_SPACE.test(seg)
    && !WINDOWS_DEVICE_NAME.test(seg);
}

export const NAMESPACE_RULE = "resource namespace must be a single path segment (no '/', '\\', ':' or control characters, no trailing '.' or space, which also rules out '.' and '..', and not a Windows device name such as 'CON' or 'COM1')";

/**
 * A resource namespace: one path segment that cannot escape its parent. The
 * message quotes the value (JSON-escaped, so a control character shows): the
 * issue path names the entry, but an admin fixing it looks for the text.
 */
export const NamespaceSegmentSchema = z.string().min(1).refine(isSafeNamespaceSegment, {
  error: (issue) => `${NAMESPACE_RULE}; got ${JSON.stringify(issue.input)}`,
});

/**
 * The `resources:` types an admin declares by hand (#707): `roles add` and
 * `projects add/update --namespaces` never write them. A 0.25.0 or 0.26.0-beta
 * CLI rejects a `resources:` key it does not know, so a manifest that carries
 * one breaks pull for every member still on those versions. They are therefore
 * optional in both manifest schemas rather than defaulted: a manifest this CLI
 * writes back carries one only when an admin declared it. A new type is one
 * entry here plus one line in the shape below.
 */
export const HAND_DECLARED_RESOURCE_TYPES = [
  'env',
  'hooks',
  'mcp',
  'models',
  'docs',
  'wiki',
  'workflows',
  'prompts',
  'commands',
  'scorers',
  'benchmarks',
] as const;

export type HandDeclaredResourceType = typeof HAND_DECLARED_RESOURCE_TYPES[number];

const OptionalNamespaceList = z.array(NamespaceSegmentSchema).optional();

/**
 * `docs/team-codebase/` is the legacy codebase output, which recall and the
 * wiki still read as such, so it cannot also be a docs namespace. Compared
 * case-folded: on a case-insensitive filesystem `Team-Codebase` is that
 * directory too.
 */
export const RESERVED_DOCS_DIR = 'team-codebase';

const DocsNamespaceList = z.array(NamespaceSegmentSchema.refine(
  (value) => caseFoldKey(value) !== RESERVED_DOCS_DIR,
  { error: (issue) => `"${String(issue.input)}" cannot be a docs namespace: docs/${RESERVED_DOCS_DIR}/ is reserved for the legacy codebase output. Pick another name and move its directory` },
)).optional();

/** Spread into the roles and projects `resources:` schemas. */
export const HandDeclaredNamespaceFields = {
  env: OptionalNamespaceList,
  hooks: OptionalNamespaceList,
  mcp: OptionalNamespaceList,
  models: OptionalNamespaceList,
  docs: DocsNamespaceList,
  // Scopes `teamwiki/evidence/code/<slug>/` recall by project/role (#912), the
  // same way `docs` already scopes `docs/<namespace>/`. The slug is a `teamai
  // codebase --project <slug>` output directory name, unrelated to a manifest
  // project id — a team picks one it already uses so declaring it needs no
  // new convention.
  wiki: OptionalNamespaceList,
  workflows: OptionalNamespaceList,
  prompts: OptionalNamespaceList,
  commands: OptionalNamespaceList,
  scorers: OptionalNamespaceList,
  benchmarks: OptionalNamespaceList,
} satisfies Record<HandDeclaredResourceType, z.ZodOptional<z.ZodArray<z.ZodType<string>>>>;

/**
 * Warn about `resources:` keys this CLI does not know, instead of failing the
 * manifest (#707). Refusing them is what made each new axis break pull for
 * members on an older CLI; from this version on, an unknown key only means the
 * team declared a type this CLI cannot deliver yet. Once per run: manifests
 * load several times per pull. Never throws.
 */
export function warnUnknownResourceKeys(
  resourceKeys: readonly string[],
  allowed: ReadonlySet<string>,
  kind: 'projects' | 'roles',
  owner: string,
): void {
  for (const key of resourceKeys) {
    if (allowed.has(key)) continue;
    warnOnce(
      `manifest/${kind}.yaml: ${owner} declares unknown resource type "${key}", which this CLI ignores. `
      + `Known types: ${[...allowed].join(', ')}. Upgrade teamai if the team uses a newer type, or remove the key.`,
    );
  }
}

/**
 * A role id that stands in for a namespace when `roles.yaml` is absent. The
 * manifest never validated it, so it gets the same check here before it can
 * become a path component; an unsafe one fails the command rather than being
 * joined onto the team repo.
 */
export function assertSafeFallbackNamespaces(ids: string[], source: string): string[] {
  const error = fallbackNamespaceError(ids, source);

  if (error !== null) throw new Error(error);

  return ids;
}

/**
 * The error `assertSafeFallbackNamespaces` would throw, or null when every id is
 * safe, for a caller that reports failures as values.
 */
export function fallbackNamespaceError(ids: string[], source: string): string | null {
  const unsafe = ids.find((id) => !isSafeNamespaceSegment(id));

  return unsafe === undefined
    ? null
    : `Invalid ${source} "${unsafe}": ${NAMESPACE_RULE}. Switch to a role whose id is a valid namespace with \`teamai roles set <role>\`, or add manifest/roles.yaml to map the role to its namespaces.`;
}


/**
 * Parse a manifest, reporting a failure the way the hand-written checks around
 * it do: one line naming the offending entry. A raw ZodError reaches the CLI as
 * an object dump, which tells an admin nothing about which line to edit.
 */
export function parseManifest<S extends z.ZodType>(schema: S, raw: JsonValue | z.output<S>, kind: ManifestKind): z.infer<S> {
  const parsed = schema.safeParse(raw);

  if (parsed.success) return parsed.data;

  const detail = parsed.error.issues
    .map((issue) => (issue.path.length > 0 ? `${issue.path.join('.')}: ${issue.message}` : issue.message))
    .join('; ');

  throw new Error(`Invalid ${kind} manifest: ${detail}`);
}

/**
 * The first component of `target` that exists as a symbolic link pointing at
 * nothing, or `null` when the path is simply not there.
 *
 * ENOENT is not proof of absence: a dangling link anywhere on the path — the
 * file itself, or the `manifest/` directory — reads exactly like a file that was
 * never written. Absence is the one answer that lets a caller drop its
 * filtering, so it has to be the true one. `lstat` sees each link itself, and
 * `stat` says whether it leads anywhere.
 */
async function danglingLinkOnPath(target: string): Promise<string | null> {
  let current = target;

  for (;;) {
    const link = await fs.lstat(current).catch(() => null);

    if (link) {
      if (!link.isSymbolicLink()) return null;
      const resolves = await fs.stat(current).then(() => true, () => false);

      return resolves ? null : current;
    }

    const parent = path.dirname(current);

    if (parent === current) return null;
    current = parent;
  }
}

/**
 * Read a manifest file, separating "there is no such file" from every other
 * reason a read can fail. `readFileSafe` collapses the two into `null`, and a
 * caller that treats `null` as "this team does not use roles/projects" would
 * then drop its filtering because the file is unreadable or empty — the fail-open
 * direction. Absence returns `null` here; anything else throws.
 */
export async function readManifestFile(manifestPath: string, kind: ManifestKind): Promise<string | null> {
  // `repo.localPath` is documented as `~/.teamai/...`; the helpers this replaced
  // expanded it, and a path left unexpanded would be searched under the current
  // directory, read as absent, and relax the filtering.
  const resolvedPath = expandHome(manifestPath);
  let content: string;

  try {
    content = await readRegularFile(resolvedPath, 'utf-8');
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
      const dangling = await danglingLinkOnPath(resolvedPath);

      if (!dangling) return null;
      throw new Error(`The ${kind} manifest ${resolvedPath} could not be read: ${dangling} is a symbolic link with no target. Point the link at the manifest file, or replace the link with the file itself.`, { cause: error });
    }

    throw new Error(`The ${kind} manifest ${resolvedPath} could not be read: ${error instanceof Error ? error.message : String(error)}. Make it a readable file, then retry.`, { cause: error });
  }

  if (content.trim() === '') throw emptyManifestError(kind, resolvedPath);

  return content;
}

/** An empty manifest is invalid, not absent: absence is the only thing that relaxes anything. */
export function emptyManifestError(kind: ManifestKind, where: string): Error {
  const consequence = kind === 'members'
    ? 'deleting it instead hands role selection back to each member'
    : `deleting it instead turns ${kind} filtering off for the whole team`;

  return new Error(`Invalid ${kind} manifest: ${where} is empty. Give it a version and a ${kind} list; ${consequence}.`);
}

const parsedManifests = new Map<string, { content: string; manifest: unknown }>();

/**
 * `parse(content)`, the manifest read from `manifestPath`, parsed once per
 * text: resolving namespaces loads the same manifest many times in one run.
 * Every caller gets its own copy, as some edit what they load.
 */
export function parseManifestOnce<T>(manifestPath: string, content: string, parse: (content: string) => T): T {
  const known = parsedManifests.get(manifestPath);

  if (known?.content === content) {
    // SAFETY: a manifest path names one file kind (projects.yaml, roles.yaml, members.yaml) that only its loader parses,
    // so the manifest cached for it came from this same `parse` and is a T.
    return structuredClone(known.manifest as T);
  }

  const manifest = parse(content);
  parsedManifests.set(manifestPath, { content, manifest: structuredClone(manifest) });

  return manifest;
}

/** One namespace as a manifest declares it, with the entry that declares it. */
export interface NamespaceEntry {
  type: string;
  namespace: string;
  owner: string;
}

/**
 * Approximates Unicode case folding, which JavaScript does not expose.
 * `toLowerCase()` alone is not folding: it keeps `σ`/`ς` and `s`/`ſ` apart,
 * which case-insensitive filesystems treat as one name. Upper- then lowercasing
 * each code point on its own folds those, and stays clear of the final-sigma
 * rule, which only applies when a cased letter precedes the sigma. It errs
 * toward joining (`ß`/`ss` and `ı`/`i` count as one name), which can only
 * reject a pair, never let an alias through.
 */
export function caseFoldKey(name: string): string {
  return Array.from(name.normalize('NFC'), (ch) => ch.toUpperCase().toLowerCase()).join('').normalize('NFC');
}

/**
 * Two namespaces of the same resource type that differ only by case (or by
 * Unicode normalization) name one directory on the default Windows and macOS
 * filesystems, so a role or project scoped to `frontend` would read `Frontend`'s
 * resources too — the isolation the namespace exists to provide. `kind` names
 * what was being checked, e.g. `roles manifest`.
 */
export function assertNoCaseAliasedNamespaces(entries: Iterable<NamespaceEntry>, kind: string): void {
  const seen = new Map<string, NamespaceEntry>();

  for (const entry of entries) {
    const key = `${entry.type}/${caseFoldKey(entry.namespace)}`;
    const prior = seen.get(key);

    if (!prior) {
      seen.set(key, entry);
    } else if (prior.namespace !== entry.namespace) {
      throw new Error(
        `Invalid ${kind}: ${entry.type} namespaces "${prior.namespace}" (${prior.owner}) and "${entry.namespace}" (${entry.owner}) `
        + 'differ only by case or Unicode normalization and would name the same directory on a case-insensitive filesystem. '
        + 'Rename one of them, together with its directory in the team repo',
      );
    }
  }
}
