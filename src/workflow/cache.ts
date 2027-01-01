import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { loadLocalConfigForScope } from '../config.js';
import { log } from '@teamai/shared/log';
import { pathExists, remove, writeJsonAtomic } from '../utils/fs.js';
import { isSafeNamespaceSegment } from '../manifest-schema.js';
import { resolveResourceNamespaces } from '../resource-namespaces.js';
import { roleDeclaration, type ResourceNamespaces } from '../roles.js';
import { RESOURCE_LAYOUTS, Resources, type ResourceSource } from '../resources/resolver.js';
import {
  getBusinessRoot,
  getDataHome,
  getKnowledgeDir,
  isSelfMode,
  managedMcpWorkspaceId,
  type LocalConfig,
} from '../types.js';
import { LineCounter, parseDocument } from 'yaml';
import { formatDiagnostic, parseWorkflow, promptFileDiagnostics, resolveFolderFiles, stepField } from './parse.js';
import { locate, valueNode, type WorkflowFiles } from './parse-context.js';
import { stepWorkflow, type CachedWorkflow, type OutputSchema, type ResolvedWorkflow, type WorkflowDefinition, type WorkflowDiagnostic, type WorkflowStep } from './types.js';
import { DefaultFolders } from '../default-folders.js';
import { DefaultWorkflows } from '../default-workflows.js';
import { WORKFLOW_MARKER, WorkflowFolder, type WorkflowFolderFile, type WorkflowFolderRead } from './folder.js';
import { InheritedFolders, type Inheritance } from '../resources/inherited-folders.js';
import { getCurrentVersion } from '../package-info.js';
import { confinedOf } from './workspace.js';
import { WORKFLOW_DIR_ENV } from '../launch-context.js';
import { assertSafePath, assertWithinRoot } from '../utils/path-safety.js';
import { createGit, getDefaultBranch } from '../utils/git.js';
import { failureReason } from '../utils/branch-worktree.js';
import { gitAnswer, git as gitAt, saidYes, unansweredGit, type GitAnswer } from './worktree.js';
import {
  remotelyReachableRevision, revisionHoldsSources, withoutStaleTeamRevision, type ReachableRevision,
} from '../utils/team-revision.js';
import { readRegularFile } from '@teamai/shared/regular-file';

export interface SyncWorkflowOptions {
  scopeLabel?: string;
  dryRun?: boolean;
}

export interface SyncWorkflowResult {
  cached: string[];
  kept: string[];
  invalid: WorkflowDiagnostic[];
  unrunnable: string[];
  /** teamai's defaults that cannot start against the team's workflows they run, each with what pull prints about it. */
  brokenDefaults: Array<{ name: string; message: string }>;
  /** Each file's definition as this sync settled it, the one start runs: for the checks of what its steps list. */
  settled: Array<{ relativePath: string; definition: WorkflowDefinition }>;
  /** `alias_conflict` on each cached workflow whose alias another one has as alias or name. Each still starts by name. */
  aliasConflicts: WorkflowDiagnostic[];
  /** Each folder this sync skipped, at its path from the team root, with what pull prints about it. */
  skipped: Array<{ path: string; message: string }>;
  /** Each file of a team folder over a default that replaces no file of it, left out, with what pull warns about it. */
  strays: Array<{ path: string; message: string }>;
}

/** One version of a file, as its reference checks read it: this revision, or the copy the cache keeps. */
interface Version {
  relativePath: string;
  content: string;
  definition: WorkflowDefinition;
  promptFileLocations: Record<string, { line: number; column: number }>;
}

/** A file that passed its own checks, before the workflows it runs are checked. */
interface Candidate extends Version {
  stem: string;
  sourceHash: string;
  teamRevision?: string;
  /** Every file of a workflow folder. */
  files?: WorkflowFolderFile[];
  inherited?: Inheritance;
}

/** What a file runs after this sync, and why the versions it did not pick cannot run. */
interface Settled {
  /** This revision, else the kept copy, or null when neither can run. */
  definition: WorkflowDefinition | null;
  /** The reference problems of this revision. Empty when it has none or failed its own checks. */
  revision: WorkflowDiagnostic[];
  /** Why the kept copy cannot run either. Empty when it runs or was never checked. */
  kept: WorkflowDiagnostic[];
}

type Checked = Candidate | { stem: string; relativePath: string; diagnostics: WorkflowDiagnostic[] };

function cacheDir(config: LocalConfig): string {
  const home = getDataHome(config);

  // Self mode shares one data home across checkouts, and each checkout has its own workflows/.
  if (isSelfMode(config)) {
    return path.join(home, 'workspaces', managedMcpWorkspaceId(getBusinessRoot(config)), 'workflows', 'cache');
  }

  return path.join(home, 'workflows', 'cache');
}

function cachePath(config: LocalConfig, name: string): string {
  return path.join(cacheDir(config), `${name}.json`);
}

/** The fields a cache file must hold to be read as workflow `name`; `syncWorkflows` writes the rest. */
const CacheFileSchema = z.looseObject({
  definition: z.looseObject({ schemaVersion: z.literal('v1alpha1'), name: z.string() }),
  files: z.array(z.object({ path: z.string(), executable: z.boolean(), content: z.string() })).optional(),
});

function isCachedWorkflow(value: unknown, name: string): value is CachedWorkflow {
  const cached = CacheFileSchema.safeParse(value);

  return cached.success && cached.data.definition.name === name;
}

async function readCache(config: LocalConfig, name: string): Promise<CachedWorkflow | null> {
  const entry = await readCacheEntry(config, name);

  return entry.kind === 'cached' ? entry.cached : null;
}

/**
 * The cache entry of a name that two namespaces the member receives both define, or that one place defines twice, as a
 * file and as a folder (`duplicate`; an entry without a reason is one written before folders): the sync's diagnostic,
 * kept in place of a definition, so teamai's default of that name does not stand in for the team's.
 */
const NamespaceConflictSchema = z.object({ conflict: z.string(), reason: z.literal('duplicate').optional() });

type NamespaceConflict = z.infer<typeof NamespaceConflictSchema>;

async function readConflict(config: LocalConfig, name: string): Promise<NamespaceConflict | undefined> {
  const raw = await readRegularFile(cachePath(config, name), 'utf8').catch(() => null);

  if (raw === null) return undefined;

  try {
    return NamespaceConflictSchema.safeParse(JSON.parse(raw)).data;
  } catch {
    return undefined;
  }
}

/**
 * Why `name`'s cache file cannot serve a start: `missing` when no readable file holds a workflow of that name — a
 * namespace conflict marker included, which `readConflict` reads its own way — `unreadable` when a file holds one
 * and cannot be parsed, such as a write another process cut short. `readCache` keeps its null for both, so nothing
 * that lists or re-checks the cache changes; only the resolution of a start needs to know a team version exists
 * unreadable, to refuse the name rather than stand teamai's default in for it.
 */
type CacheEntry = { kind: 'missing' } | { kind: 'cached'; cached: CachedWorkflow } | { kind: 'unreadable' };

async function readCacheEntry(config: LocalConfig, name: string): Promise<CacheEntry> {
  const file = cachePath(config, name);
  let raw: string;

  try {
    raw = await readRegularFile(file, 'utf8');
  } catch {
    return (await pathExists(file)) ? { kind: 'unreadable' } : { kind: 'missing' };
  }

  let value: unknown;

  try {
    value = JSON.parse(raw);
  } catch {
    return { kind: 'unreadable' };
  }

  if (isCachedWorkflow(value, name)) return { kind: 'cached', cached: value };

  if (NamespaceConflictSchema.safeParse(value).success) return { kind: 'missing' };

  return { kind: 'unreadable' };
}

/**
 * Why `name` has no runnable version when the last sync found it in two namespaces the member receives, or twice in one
 * place, for a refusal with code `workflow_namespace_conflict`.
 */
export async function namespaceConflictOf(config: LocalConfig, name: string): Promise<string | undefined> {
  const conflict = await readConflict(config, name);

  if (conflict === undefined) return undefined;

  return conflict.reason === 'duplicate'
    ? `${conflict.conflict}. Remove one of them, push, run teamai pull, and start again.`
    : `${conflict.conflict}. Keep it in one namespace, push it, run teamai pull, and start again.`;
}

/**
 * The last validated team definition for `name`, by name then by alias, else teamai's default of that name; null when
 * neither runs, when two namespaces the member receives both define it, and when a cache file holds a team version
 * unreadable, which a default never stands in for.
 */
export async function loadCachedWorkflow(config: LocalConfig, name: string): Promise<ResolvedWorkflow | null> {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)) return null;
  const direct = await readCacheEntry(config, name);

  if (direct.kind === 'cached') return { ...direct.cached, source: 'team' };

  if (direct.kind === 'unreadable') {
    log.warn(`[workflows] The cached ${name} at ${cachePath(config, name)} cannot be read, so ${name} has no runnable version; `
      + `teamai's default of that name does not stand in for it. Run teamai pull to rebuild the cache.`);

    return null;
  }

  const team = await listTeamWorkflows(config);
  const aliases = team.filter((entry) => entry.definition.alias === name);

  if (aliases.length === 1) return { ...aliases[0], source: 'team' };
  const shipped = (await shippedWorkflows()).get(name);

  return shipped && aliases.length === 0 && await readConflict(config, name) === undefined ? { ...shipped, source: 'default' } : null;
}

/** `definition`'s alias when a start by that alias runs it, else undefined: another workflow has the alias as its name or alias. */
export async function startingAlias(config: LocalConfig, { name, alias }: { name: string; alias?: string }): Promise<string | undefined> {
  return alias !== undefined && (await loadCachedWorkflow(config, alias))?.definition.name === name ? alias : undefined;
}

/**
 * Where a start of workflow `name` from `config`'s directory runs, and what it runs: a team version in `config`'s scope,
 * else, from a project, one in the user scope, whose generated skills show in every directory, else teamai's default in
 * `config`'s scope. `workflow` is null when none of them runs, and when a cache file of `config`'s own scope holds the
 * name unreadable, which the user scope's version of the name never stands in for.
 */
export async function resolveStart(config: LocalConfig, name: string): Promise<{ config: LocalConfig; workflow: ResolvedWorkflow | null }> {
  const here = await loadCachedWorkflow(config, name);

  if (here?.source === 'team' || config.scope !== 'project') return { config, workflow: here };

  // The user scope's version of a name stands in for one a project lacks, never for one of its own the project cannot
  // read; `loadCachedWorkflow` warned about that file already, so the refusal stays in the project's scope.
  if (here === null && (await readCacheEntry(config, name)).kind === 'unreadable') return { config, workflow: null };

  const user = await loadLocalConfigForScope('user', undefined, { dryRun: true });
  const there = user ? await loadCachedWorkflow(user, name) : null;

  // A project's subjects are labelled as its own team decides, never by a file of another team it did not pull.
  if (user && there?.source === 'team' && DefaultWorkflows.isGuarded(there.definition.name)) {
    log.warn(`[workflows] Ignored the user scope's ${there.definition.name} from this project: teamai's default runs here. Replace it for this project in the project's team repo.`);

    return { config, workflow: here };
  }

  return user && there?.source === 'team' ? { config: user, workflow: there } : { config, workflow: here };
}

/**
 * Every runnable workflow in stable name order, without resolving aliases recursively: the cached team files, and each
 * default no team file or alias takes the name of, and no unreadable cache file holds the name of.
 */
export async function listCachedWorkflows(config: LocalConfig): Promise<ResolvedWorkflow[]> {
  const team = await listTeamWorkflows(config);
  const shipped = [...(await shippedWorkflows()).values()];
  const taken = new Set([...team.flatMap(({ definition }) => [definition.name, ...(definition.alias ? [definition.alias] : [])]), ...await unreadableCachedNames(config)]);
  const conflicted = new Set((await Promise.all(shipped.map(async ({ definition }) => (await readConflict(config, definition.name) === undefined ? [] : [definition.name])))).flat());

  return [
    ...team.map((entry) => ({ ...entry, source: 'team' as const })),
    ...shipped.flatMap((entry) => (taken.has(entry.definition.name) || conflicted.has(entry.definition.name) ? [] : [{ ...entry, source: 'default' as const }])),
  ].sort((left, right) => (left.definition.name < right.definition.name ? -1 : 1));
}

/** teamai's default workflows by name, for the lookups and the checks that walk definitions. */
async function shippedWorkflows(): Promise<ReadonlyMap<string, CachedWorkflow>> {
  const found = await Resources.list(RESOURCE_LAYOUTS.workflows, { teamai: DefaultWorkflows.layer });

  return new Map(found.flatMap((resolution) => (
    resolution.kind === 'resolved' && resolution.item.layer === 'teamai' ? [[resolution.name, resolution.item.shipped] as const] : []
  )));
}

/**
 * Why the folder at `folderPath` breaks the contract of teamai's default folder `stem`, when it is one: each a
 * diagnostic with no code, so the version pull last took keeps running.
 */
async function defaultFolderProblems(stem: string, folderPath: string, files: readonly WorkflowFolderFile[]): Promise<WorkflowDiagnostic[]> {
  if (!DefaultFolders.isName('workflows', stem)) return [];
  const problems = await DefaultFolders.problems({ kind: 'workflows', name: stem }, files.map((file) => ({ path: file.path, executable: file.executable, bytes: Buffer.from(file.content, 'utf8') })));

  return problems.map((problem) => ({ file: `${folderPath}params.yaml`, line: 1, column: 1, field: '(root)', message: `${folderPath}${problem}` }));
}

/** The cached team files in name order. */
async function listTeamWorkflows(config: LocalConfig): Promise<CachedWorkflow[]> {
  let files: string[];

  try { files = await fs.readdir(cacheDir(config)); } catch { return []; }

  const entries = await Promise.all(files.filter((file) => file.endsWith('.json')).sort().map((file) => readCache(config, file.slice(0, -5))));

  return entries.filter((entry): entry is CachedWorkflow => entry !== null);
}

/** The names whose cache file exists but cannot be read, whose default therefore does not list in their place. */
async function unreadableCachedNames(config: LocalConfig): Promise<Set<string>> {
  let files: string[];

  try { files = await fs.readdir(cacheDir(config)); } catch { return new Set(); }

  const names = await Promise.all(files.filter((file) => file.endsWith('.json')).map(async (file) => {
    const stem = file.slice(0, -'.json'.length);

    return (await readCacheEntry(config, stem)).kind === 'unreadable' ? stem : null;
  }));

  return new Set(names.filter((name): name is string => name !== null));
}

/** Removes every cached workflow this sync did not settle to a version, missing files included. */
async function dropUnsettled(config: LocalConfig, settled: Set<string>): Promise<void> {
  let names: string[];

  try {
    names = await fs.readdir(cacheDir(config));
  } catch {
    return;
  }

  for (const name of names) {
    const stem = name.replace(/\.json$/, '');

    if (stem !== name && !settled.has(stem)) await remove(cachePath(config, stem));
  }
}

/** The `*.yaml` files in workflows/, or none when it is missing, a symlink, or cannot be listed. */
export async function workflowFileNames(dir: string): Promise<string[]> {
  try {
    // readdir follows a directory symlink, so reject the directory itself before listing it.
    const stat = await fs.lstat(dir);

    if (stat.isSymbolicLink() || !stat.isDirectory()) return [];

    return (await fs.readdir(dir)).filter((name) => name.endsWith('.yaml')).sort();
  } catch {
    return [];
  }
}

/**
 * Validate each `workflows/*.yaml` on its own, and cache only files that pass.
 * An invalid file keeps its last cached definition; a file that was never valid
 * stays unrunnable. The cache then holds only what this sync settled, so start
 * finds no version that was not checked against the others. Nothing here fails the caller.
 */
export async function syncWorkflowDefinitions(config: LocalConfig, options: SyncWorkflowOptions): Promise<SyncWorkflowResult> {
  const result: SyncWorkflowResult = { cached: [], kept: [], invalid: [], unrunnable: [], brokenDefaults: [], settled: [], aliasConflicts: [], skipped: [], strays: [] };
  const knowledgeRoot = getKnowledgeDir(config);
  // Asked on the first valid file: a team without workflows starts no git here.
  let reachable: Promise<ReachableRevision | undefined> | undefined;
  const checked: Checked[] = [];
  const shipped = await shippedWorkflows();

  // Read on the first namespace on disk, workflows' or prompts': a root-only tree needs no manifest read, and an
  // unconditional read here would fire before the push's pull refreshes the clone, the stale mapping the #649 review
  // forbids. A manifest that cannot be read resolves to an empty namespace set (conservative), while a manifest-free team
  // discovers prompt namespaces from disk below.
  let manifest: Promise<Partial<ResourceNamespaces> | null> | undefined;

  const readManifest = (): Promise<Partial<ResourceNamespaces> | null> => (manifest ??= (async () => {
    try {
      return (await resolveResourceNamespaces(config))?.activeNamespaces ?? null;
    } catch {
      // A manifest exists but cannot be read: be conservative. Treating
      // every on-disk namespace as active (the null fallback) would cache
      // an inactive namespace's workflow as runnable for this member.
      // An empty resolution means "no namespace is active".
      return {};
    }
  })());

  const { resolutions: found, diagnostics: unread } = await Resources.survey(RESOURCE_LAYOUTS.workflows, {
    team: {
      root: knowledgeRoot,
      namespaces: async () => {
        const active = await readManifest();

        return active === null ? 'legacy' : active.workflows ?? [];
      },
    },
  });

  let hasNamespaced = manifest !== undefined;

  if (!hasNamespaced) {
    // Prompt namespaces are independent of workflow layout: a root-only
    // workflows/ tree with prompts/<ns>/ still needs resolution.
    try {
      const promptsDir = path.join(knowledgeRoot, 'prompts');

      for (const entry of await fs.readdir(promptsDir, { withFileTypes: true })) {
        if (entry.isDirectory() && !entry.isSymbolicLink() && isSafeNamespaceSegment(entry.name)) {
          hasNamespaced = true;
          break;
        }
      }
    } catch {
      // prompts dir missing or unreadable
    }
  }

  const activeNamespaces = hasNamespaced ? await readManifest() : null;
  const activePrompts = activeNamespaces?.prompts ?? (activeNamespaces ? [] : null);
  // Manifest-free: discover prompt namespaces from disk so a namespaced
  // prompt directory is still found even without a roles/projects manifest.
  let effectiveActivePrompts: readonly string[] | null = activePrompts;

  if (effectiveActivePrompts === null) {
    const discovered = new Set<string>();

    try {
      const promptsDir = path.join(knowledgeRoot, 'prompts');

      for (const entry of await fs.readdir(promptsDir, { withFileTypes: true })) {
        if (entry.isDirectory() && !entry.isSymbolicLink() && isSafeNamespaceSegment(entry.name)) {
          discovered.add(entry.name);
        }
      }
    } catch { /* prompts dir missing */ }

    effectiveActivePrompts = discovered.size > 0 ? [...discovered] : null;
  }

  const toCheck: Array<{ stem: string; source: ResourceSource<unknown> }> = [];
  const duplicates = new Set<string>();

  for (const resolution of found) {
    const stem = resolution.name;

    if (resolution.kind === 'conflict') {
      const [first, second] = [resolution.first.source.path, resolution.second.source.path];

      if (resolution.reason === 'duplicate') duplicates.add(stem);

      checked.push({
        stem,
        relativePath: first,
        diagnostics: [{
          file: first,
          line: 1,
          column: 1,
          field: '(root)',
          code: 'workflow_namespace_conflict',
          message: resolution.reason === 'duplicate'
            ? `Workflow "${stem}" is defined twice in one place, as ${first} and as ${second}; a workflow defined twice has no runnable version`
            : `Workflow "${stem}" is defined in multiple active namespaces (${first} and ${second}); conflicting workflows have no runnable version`,
        }],
      });
      continue;
    }

    const { source } = resolution.item;

    // A teamai- name only replaces a default (#1787, common rule 5). A single file keeps its older meaning.
    if (source.kind === 'folder' && stem.startsWith(DefaultWorkflows.PREFIX) && !shipped.has(stem)) {
      const message = `${source.path} is skipped: a teamai- name only replaces a teamai default, and teamai has no workflow named ${stem}. Rename the folder.`;
      result.skipped.push({ path: source.path, message });
      log.warn(`[workflows] ${message}`);
      continue;
    }

    toCheck.push({ stem, source });
  }

  // A folder the survey cannot read, such as one that is a symlink: its name is the folder's.
  for (const { path: folderPath, message } of unread.filter(({ kind }) => kind === 'invalid')) {
    const relativePath = `${folderPath}${WORKFLOW_MARKER}`;
    checked.push({ stem: path.posix.basename(folderPath), relativePath, diagnostics: [{ file: relativePath, line: 1, column: 1, field: '(root)', code: 'workflow_folder_invalid', message }] });
  }

  for (const { stem, source } of toCheck) {
    const own = source.kind === 'folder' ? await WorkflowFolder.read(source.full) : undefined;
    const base = own?.kind === 'files' ? shipped.get(stem)?.files : undefined;
    const merged = own?.kind === 'files' && base ? InheritedFolders.merge({ team: own.files, teamai: base, marker: WORKFLOW_MARKER }) : undefined;
    const read: WorkflowFolderRead | undefined = merged ? WorkflowFolder.withinLimit(merged.files.map(({ layer: _layer, ...file }) => file)) : own;

    for (const file of merged?.strays ?? []) {
      const message = InheritedFolders.strayMessage(source.path, file);
      result.strays.push({ path: `${source.path}${file}`, message });
      log.warn(`[workflows] ${message}`);
    }

    const relativePath = read ? `${source.path}${WORKFLOW_MARKER}` : source.path;

    if (read?.kind === 'invalid') {
      checked.push({ stem, relativePath, diagnostics: [{
        file: relativePath, line: 1, column: 1, field: '(root)', code: 'workflow_folder_invalid', message: `${source.path} is not a valid workflow folder: ${read.problem}`,
      }] });
      continue;
    }

    const folder = read;
    let content: string | null;

    if (folder) {
      content = folder.files.find((file) => file.path === WORKFLOW_MARKER)?.content ?? null;
      // A default's params.yaml is its parameters, not a workflow.
      const data = DefaultFolders.isName('workflows', stem) ? 'params.yaml' : null;
      const yaml = folder.files.flatMap((file) => (file.path !== WORKFLOW_MARKER && file.path !== data && file.path.endsWith('.yaml') ? [file.path] : []));

      if (yaml.length === 1) log.info(`[workflows] ${source.path} is a workflow folder; ${yaml.join(', ')} in it is not a workflow`);
      else if (yaml.length > 1) log.info(`[workflows] ${source.path} is a workflow folder; ${yaml.join(', ')} in it are not workflows`);
    } else {
      let stat: Awaited<ReturnType<typeof fs.lstat>>;

      try {
        stat = await fs.lstat(source.full);
      } catch {
        continue;
      }

      // A symlink is not a workflow file, even when the target is a YAML file outside this directory.
      if (stat.isSymbolicLink() || !stat.isFile()) continue;
      content = await readRegularFile(source.full, 'utf8').catch(() => null);
    }

    if (content === null) {
      checked.push({ stem, relativePath, diagnostics: [{ file: relativePath, line: 1, column: 1, field: '(root)', message: 'workflow file could not be read' }] });
      continue;
    }

    const parsed = parseWorkflow(relativePath, content);

    if (!parsed.ok) {
      checked.push({ stem, relativePath, diagnostics: parsed.diagnostics });
      continue;
    }

    const resolved = await resolvePromptFiles(config, parsed.definition, parsed.promptFileLocations, relativePath, effectiveActivePrompts, folder ? { path: source.path, files: folder.files } : undefined);

    if (!resolved.ok) {
      checked.push({ stem, relativePath, diagnostics: resolved.diagnostics });
      continue;
    }

    const refused = [
      ...await DefaultWorkflows.overrideProblems(relativePath, resolved.definition, config),
      ...(folder ? await defaultFolderProblems(stem, source.path, folder.files) : []),
    ];

    if (refused.length > 0) {
      checked.push({ stem, relativePath, diagnostics: refused });
      continue;
    }

    // A folder that inherits teamai's WORKFLOW.yaml runs teamai's steps, which the team has no file of its own to change.
    const inheritsSteps = merged?.files.some((file) => file.path === WORKFLOW_MARKER && file.layer === 'teamai') === true;

    if (!inheritsSteps) for (const warning of DefaultWorkflows.callerWarnings(relativePath, resolved.definition)) log.warn(`[workflows] ${warning}`);

    for (const step of confinedFolderReaders(resolved.definition)) {
      log.warn(`[workflows] ${relativePath}: step ${step} is confined and may not be able to read $TEAMAI_WORKFLOW_DIR`);
    }

    const hash = createHash('sha256').update(content);

    for (const prompt of resolved.sources) {
      hash.update('\0').update(prompt.path).update('\0').update(prompt.content);
    }

    // Only the team's own files are in its commit; the ones a default gave are pinned by the teamai version that gave them.
    const teamFiles = merged ? merged.files.filter((file) => file.layer === 'team') : folder?.files;

    const sources = teamFiles
      ? teamFiles.map((file) => ({ path: `${source.path}${file.path}`, content: file.content, readsCrlfAsLf: true }))
      : [{ path: relativePath, content }, ...resolved.sources];

    const revision = await (reachable ??= remotelyReachableRevision(knowledgeRoot));

    const teamRevision = await revisionHoldsSources(knowledgeRoot, revision, sources)
      ? revision?.revision
      : undefined;

    const candidate: Candidate = {
      stem, relativePath, content, definition: resolved.definition, sourceHash: folder ? WorkflowFolder.hash(folder.files) : hash.digest('hex'), promptFileLocations: parsed.promptFileLocations,
    };

    if (teamRevision) candidate.teamRevision = teamRevision;

    if (folder) candidate.files = folder.files;

    const inherited = merged ? InheritedFolders.inheritanceOf(merged, getCurrentVersion()) : null;

    if (inherited) candidate.inherited = inherited;
    checked.push(candidate);
  }

  const kept = new Map<string, CachedWorkflow | null>();

  for (const file of checked) {
    const dropped = 'diagnostics' in file && dropsKeptVersion(file.diagnostics);
    const cached = dropped ? null : await readCache(config, file.stem);
    const reachableCache = await withoutStaleTeamRevision(knowledgeRoot, cached);
    kept.set(file.stem, reachableCache);

    if (!options.dryRun && cached?.teamRevision && !reachableCache?.teamRevision) {
      await writeJsonAtomic(cachePath(config, file.stem), reachableCache);
    }
  }

  const settle = checkReferences(checked, kept, await declaredRoleIds(knowledgeRoot), shipped);

  const conflicted = new Set<string>();

  const reject = async ({ stem, relativePath }: Checked, diagnostics: WorkflowDiagnostic[]): Promise<void> => {
    result.invalid.push(...diagnostics);

    for (const diagnostic of diagnostics) log.warn(`[workflows] ${formatDiagnostic(diagnostic)}`);
    const settled = settle(stem);

    // The kept copy's line numbers point into a revision the file no longer has, so only the message is shown.
    for (const problem of settled.kept) log.warn(`[workflows] Dropped the last valid version of ${stem}: ${problem.message}`);

    if (settled.definition) {
      result.kept.push(stem);
      log.warn(`[workflows] Kept the last valid version of ${stem}; this revision was not cached`);
    } else {
      result.unrunnable.push(relativePath);
      const conflict = diagnostics.find((diagnostic) => diagnostic.code === 'workflow_namespace_conflict');

      if (conflict) {
        conflicted.add(stem);

        const entry: NamespaceConflict = duplicates.has(stem) ? { conflict: conflict.message, reason: 'duplicate' } : { conflict: conflict.message };

        if (!options.dryRun) await writeJsonAtomic(cachePath(config, stem), entry);
      }

      log.warn(shipped.has(stem) && !conflict
        ? `[workflows] ${relativePath} has no runnable version, so teamai's default ${stem} stays in effect`
        : `[workflows] ${relativePath} has no runnable version`);
    }
  };

  let wrote = 0;

  for (const file of checked) {
    if ('diagnostics' in file) {
      await reject(file, file.diagnostics);
      continue;
    }

    const problems = settle(file.stem).revision;

    if (problems.length > 0) {
      await reject(file, problems);
      continue;
    }

    const previous = kept.get(file.stem);
    result.cached.push(file.definition.name);
    // Equal bytes are still stored at the earlier entry's revision; the loop that filled `kept` dropped it if origin no longer reaches it.
    const teamRevision = file.teamRevision ?? (previous?.sourceHash === file.sourceHash ? previous.teamRevision : undefined);

    if (options.dryRun || (previous?.sourceHash === file.sourceHash && previous.teamRevision === teamRevision && previous.inherited?.teamaiVersion === file.inherited?.teamaiVersion)) continue;

    const pinned: Pick<CachedWorkflow, 'teamRevision' | 'files' | 'inherited'> = {};

    if (teamRevision) pinned.teamRevision = teamRevision;

    if (file.files) pinned.files = file.files;

    if (file.inherited) pinned.inherited = file.inherited;

    await writeJsonAtomic(cachePath(config, file.definition.name), {
      relativePath: file.relativePath,
      sourceHash: file.sourceHash,
      ...pinned,
      content: file.content,
      definition: file.definition,
      validatedAt: new Date().toISOString(),
    } satisfies CachedWorkflow);
    wrote += 1;
  }

  if (!options.dryRun) await dropUnsettled(config, new Set([...result.cached, ...result.kept, ...conflicted]));
  result.settled = checked.flatMap((file) => {
    const { definition } = settle(file.stem);

    return definition ? [{ relativePath: file.relativePath, definition }] : [];
  });

  const versions = checked.flatMap((file): AliasSource[] => {
    const { definition, revision } = settle(file.stem);

    if (!definition) return [];

    if (!('diagnostics' in file) && revision.length === 0) return [{ relativePath: file.relativePath, content: file.content, definition }];
    const copy = kept.get(file.stem);

    return copy ? [{ relativePath: copy.relativePath, content: copy.content, definition }] : [];
  });

  result.aliasConflicts = aliasConflicts(versions);

  for (const conflict of result.aliasConflicts) log.warn(`[workflows] ${formatDiagnostic(conflict)}`);

  // A default is checked against the team versions this sync settled on, as a team file is, so a team replacement of a
  // workflow it runs that takes other inputs is reported here, not by a run that fails after its first steps.
  // Resolved as `loadCachedWorkflow` resolves a start: the team file of that name, else the one team alias, else the default.
  const settledTeam = (name: string): WorkflowDefinition | null | undefined => {
    const named = versions.find(({ definition }) => definition.name === name);

    if (named) return named.definition;
    const aliased = versions.filter(({ definition }) => definition.alias === name);

    return aliased.length === 1 ? aliased[0]?.definition : aliased.length > 1 ? null : undefined;
  };

  const runnable = (name: string): WorkflowDefinition | null => {
    const team = settledTeam(name);

    return team === undefined ? shipped.get(name)?.definition ?? null : team;
  };

  for (const entry of shipped.values()) {
    if (settledTeam(entry.definition.name) !== undefined || entry.content === undefined) continue;
    const parsed = parseWorkflow(entry.relativePath, entry.content, { runnable, cycle: () => undefined });

    const retypedBy = workflowsRunBy(entry.definition).flatMap((run) => {
      const child = runnable(run.workflow);

      return child ? retypedInputs({ defaults: shipped, parent: entry.definition, run, child }) : [];
    });

    for (const reason of [...(parsed.ok ? [] : parsed.diagnostics.map(({ message }) => message)), ...retypedBy]) {
      const message = `teamai's default ${entry.definition.name} cannot start: ${reason}`;
      result.brokenDefaults.push({ name: entry.definition.name, message });
      log.warn(`[workflows] ${message}`);
    }
  }

  const scope = options.scopeLabel ?? config.scope;

  if (options.dryRun && result.cached.length > 0) {
    log.info(`[${scope}] [dry-run] Would cache ${result.cached.length} workflow${result.cached.length === 1 ? '' : 's'}`);
  } else if (wrote > 0) {
    log.success(`[${scope}] Synced ${wrote} workflow${wrote === 1 ? '' : 's'}`);
  }

  return result;
}

/** The version of a file a sync settled on, with the YAML that locates its alias. */
type AliasSource = { relativePath: string; content: string | undefined; definition: WorkflowDefinition };

/** Each workflow whose alias another settled workflow has as alias or name. `loadCachedWorkflow` resolves such an alias to no other workflow. */
function aliasConflicts(versions: AliasSource[]): WorkflowDiagnostic[] {
  return versions.flatMap(({ relativePath, content, definition: { name, alias } }) => {
    if (alias === undefined) return [];
    const named = versions.find((other) => other.definition.name === alias);
    const twin = versions.find((other) => other.definition.name !== name && other.definition.alias === alias);

    const message = named ? `alias "${alias}" is also the name of ${named.relativePath}, so it starts that workflow; start ${name} by name`
      : twin ? `alias "${alias}" is also the alias of ${twin.relativePath}, so it starts neither; start them by name` : undefined;

    if (!message) return [];
    const lineCounter = new LineCounter();
    const document = parseDocument(content ?? '', { lineCounter });

    return [{ ...locate(relativePath, lineCounter, valueNode(document.contents, 'alias'), 'alias', message), code: 'alias_conflict' }];
  });
}

/**
 * An invalid revision keeps the last valid version, unless a diagnostic has a code:
 * a code changes what the file means, so the previous definition must not keep running.
 */
export function dropsKeptVersion(diagnostics: WorkflowDiagnostic[]): boolean {
  return diagnostics.some((diagnostic) => diagnostic.code !== undefined);
}

/**
 * The workflow files a definition runs by name, in step order, including from inside its inline workflows,
 * with the path of the step that runs each one, such as `group.run-b`.
 * Every walk across files, at pull and at start, follows references through here.
 */
export function workflowsRunBy(definition: { steps: WorkflowStep[] }, prefix = ''): WorkflowRun[] {
  return definition.steps.flatMap((step) => {
    const child = stepWorkflow(step);

    if (child?.kind === 'inline') return workflowsRunBy(child.workflow, `${prefix}${step.id}.`);

    if (child?.kind !== 'named') return [];
    const run: WorkflowRun = { step: `${prefix}${step.id}`, workflow: child.name };

    if (step.with) run.with = step.with;

    return [run];
  });
}

/**
 * The path of each step confined to a directory whose prompt names TEAMAI_WORKFLOW_DIR, such as `group.judge`: a
 * confined launch reads only that directory, so the folder may be out of its reach.
 */
function confinedFolderReaders(definition: { steps: WorkflowStep[] }, prefix = ''): string[] {
  return definition.steps.flatMap((step) => {
    const child = stepWorkflow(step);

    if (child?.kind === 'inline') return confinedFolderReaders(child.workflow, `${prefix}${step.id}.`);

    return confinedOf(step) !== undefined && step.prompt?.includes(WORKFLOW_DIR_ENV) ? [`${prefix}${step.id}`] : [];
  });
}

/** A step that runs a workflow file by name: the step's path, the workflow's name, and the inputs the step passes it. */
export interface WorkflowRun {
  step: string;
  workflow: string;
  with?: WorkflowStep['with'];
}

/** The folder a workflow is written as: its files, and their sourceHash. */
export interface PinnedFolder {
  sourceHash: string;
  files: WorkflowFolderFile[];
}

/** The workflows a cached workflow runs, by name, and one hash over its sources and theirs. */
export interface WorkflowTree {
  workflows: Record<string, WorkflowDefinition>;
  /** The folder each of `workflows` written as one is, by the same name. */
  folders: Record<string, PinnedFolder>;
  sourceHash: string;
  /** The team commit that stores every one of those sources, when one does. */
  teamRevision?: string;
}

type TreeFailure = { code: 'workflow_recursion' | 'workflow_not_found' | 'invalid_inputs'; message: string };

/**
 * Why step `step` of workflow `parent` cannot start `child` with the inputs its `with` names, or undefined when they
 * fit. Every declared input without a default is required, so the names alone tell, before any value renders: a run that would fail
 * there, after the steps before it already ran, never starts.
 */
function withMismatch(parent: string, { step, with: passed }: Pick<WorkflowRun, 'step' | 'with'>, child: WorkflowDefinition): TreeFailure | undefined {
  const names = Object.keys(passed ?? {});
  const declared = Object.keys(child.inputs ?? {});
  const extra = names.filter((name) => !declared.includes(name));
  const missing = declared.filter((name) => !names.includes(name) && !Object.hasOwn(child.defaults?.inputs ?? {}, name));

  const message = extra.length > 0
    ? `Workflow "${parent}" step "${step}" passes ${extra.join(', ')} to workflow "${child.name}", which does not declare them. Make the two agree, then pull again.`
    : missing.length > 0
      ? `Workflow "${parent}" step "${step}" does not pass ${missing.join(', ')}, which workflow "${child.name}" declares. Make the two agree, then pull again.`
      : undefined;

  return message === undefined ? undefined : { code: 'invalid_inputs', message };
}

/** Whether `left` and `right` accept the same values: an enum's values in any order, an object's fields in any order. */
function sameType(left: OutputSchema, right: OutputSchema): boolean {
  switch (left.type) {
    case 'string':
    case 'number':
    case 'boolean':
    case 'json':
    case 'workflow':
      return right.type === left.type;
    case 'enum':
      return right.type === 'enum' && left.values.every((value) => right.values.includes(value)) && right.values.every((value) => left.values.includes(value));
    case 'array':
      return right.type === 'array' && sameType(left.items, right.items);
    case 'object': {
      if (right.type !== 'object') return false;
      const names = Object.keys(left.fields);

      return names.length === Object.keys(right.fields).length
        && names.every((name) => {
          const other = right.fields[name];
          const own = left.fields[name];

          return own !== undefined && other !== undefined && sameType(own, other);
        });
    }

    default: {
      const unhandled: never = left;

      return unhandled;
    }
  }
}

/**
 * Why step `step` of teamai's default `parent` cannot pass `child` what it passes, one reason per input, when `child`
 * replaces the default the step runs and declares one of those inputs as another type. `parent` renders its `with`
 * for teamai's own definition of that workflow, so a value of the default's type would fail `child` at the step,
 * after the steps before it ran. Team workflows are matched by input name only.
 */
function retypedInputs({ defaults, parent, run, child }: {
  readonly defaults: ReadonlyMap<string, CachedWorkflow>;
  readonly parent: WorkflowDefinition;
  readonly run: WorkflowRun;
  readonly child: WorkflowDefinition;
}): string[] {
  const { step, workflow, with: passed } = run;
  const shipped = defaults.get(workflow)?.definition;

  if (defaults.get(parent.name)?.definition !== parent || !shipped || shipped === child) return [];

  return Object.keys(passed ?? {})
    .filter((input) => {
      const declared = child.inputs?.[input];
      const expected = shipped.inputs?.[input];

      return declared !== undefined && expected !== undefined && !sameType(declared, expected);
    })
    .map((input) => `step "${step}" passes ${input}, which workflow "${child.name}" declares as another type than teamai's default ${workflow}`);
}

/** Every workflow `cached` runs through its steps, directly or not, from the cache, and one hash over all of their sources. */
export async function loadWorkflowTree(
  config: LocalConfig,
  cached: CachedWorkflow,
): Promise<WorkflowTree | { failed: TreeFailure }> {
  const workflows: Record<string, WorkflowDefinition> = {};
  const folders: Record<string, PinnedFolder> = {};
  const hashes: Array<[string, string]> = [];
  const revisions: Array<string | undefined> = [cached.teamRevision];
  const shipped = await shippedWorkflows();

  const retyped = (parent: WorkflowDefinition, run: WorkflowRun, child: WorkflowDefinition): TreeFailure | undefined => {
    const [reason] = retypedInputs({ defaults: shipped, parent, run, child });

    return reason === undefined ? undefined : { code: 'invalid_inputs', message: `Workflow "${parent.name}" ${reason}. Make the two agree, then pull again.` };
  };

  const visit = async (definition: WorkflowDefinition, through: string[]): Promise<TreeFailure | undefined> => {
    for (const run of workflowsRunBy(definition)) {
      const { step, workflow } = run;

      if (through.includes(workflow)) {
        const cycle = [...through.slice(through.indexOf(workflow)), workflow].join(' -> ');

        return { code: 'workflow_recursion', message: `Workflow "${cached.definition.name}" cannot start: its sub-workflows run in a cycle: ${cycle}` };
      }

      const loaded = Object.hasOwn(workflows, workflow) ? workflows[workflow] : undefined;

      if (loaded) {
        const unfit = withMismatch(definition.name, run, loaded) ?? retyped(definition, run, loaded);

        if (unfit) return unfit;
        continue;
      }

      const child = await loadCachedWorkflow(config, workflow);

      if (!child) {
        return { code: 'workflow_not_found', message: `Workflow "${definition.name}" step "${step}" runs workflow "${workflow}", which has no runnable version. Check workflows/${workflow}.yaml, or workflows/${workflow}/WORKFLOW.yaml for a folder, and pull again.` };
      }

      const unfit = withMismatch(definition.name, run, child.definition) ?? retyped(definition, run, child.definition);

      if (unfit) return unfit;
      workflows[workflow] = child.definition;

      if (child.files) folders[workflow] = { sourceHash: child.sourceHash, files: child.files };
      hashes.push([workflow, child.sourceHash]);
      revisions.push(child.teamRevision);
      const failed = await visit(child.definition, [...through, workflow]);

      if (failed) return failed;
    }

    return undefined;
  };

  const failed = await visit(cached.definition, [cached.definition.name]);

  if (failed) return { failed };

  const teamRevision = cached.teamRevision !== undefined && revisions.every((revision) => revision === cached.teamRevision)
    ? cached.teamRevision
    : undefined;

  if (hashes.length === 0) return treeWithRevision({ workflows, folders, sourceHash: cached.sourceHash }, teamRevision);
  const hash = createHash('sha256').update(cached.sourceHash);

  for (const [name, sourceHash] of hashes.sort(([left], [right]) => left.localeCompare(right))) {
    hash.update('\0').update(name).update('\0').update(sourceHash);
  }

  return treeWithRevision({ workflows, folders, sourceHash: hash.digest('hex') }, teamRevision);
}

/** `tree`, with `teamRevision` when every workflow in it is from that team commit. */
function treeWithRevision(tree: WorkflowTree, teamRevision: string | undefined): WorkflowTree {
  if (teamRevision) tree.teamRevision = teamRevision;

  return tree;
}

/** A workflow, every workflow it runs, the folders of those written as one, and one hash over all of their sources. */
export interface WorkflowBundle {
  definition: WorkflowDefinition;
  workflows: Record<string, WorkflowDefinition>;
  /** The folder `definition` is written as. */
  folder?: PinnedFolder;
  /** The folder each of `workflows` written as one is, by the same name. */
  folders: Record<string, PinnedFolder>;
  sourceHash: string;
}

/** The folder `cached` is written as, or undefined for a single file. */
export function folderOf(cached: CachedWorkflow): PinnedFolder | undefined {
  return cached.files ? { sourceHash: cached.sourceHash, files: cached.files } : undefined;
}

export async function loadWorkflowBundle(config: LocalConfig, name: string): Promise<WorkflowBundle | { failed: string }> {
  const cached = await loadCachedWorkflow(config, name);

  if (!cached) return { failed: `workflow "${name}" has no runnable version` };
  const tree = await loadWorkflowTree(config, cached);

  if ('failed' in tree) return { failed: tree.failed.message };
  const bundle: WorkflowBundle = { definition: cached.definition, workflows: tree.workflows, folders: tree.folders, sourceHash: tree.sourceHash };
  const folder = folderOf(cached);

  if (folder) bundle.folder = folder;

  return bundle;
}

/**
 * Workflow `name` and the workflows it runs as team commit `revision` stores them, synced from a `--shared` clone at that
 * commit into a cache of its own, so this member's checkout and cache stay as they are. Only a fetch of origin, when the
 * team repo lacks the commit, touches the member's repository.
 */
export async function loadWorkflowBundleAt(config: LocalConfig, name: string, revision: string): Promise<WorkflowBundle | { failed: string }> {
  return withTeamRevision(config, revision, async (at) => {
    await syncWorkflowDefinitions(at, { scopeLabel: `team commit ${revision.slice(0, 7)}` });

    return loadWorkflowBundle(at, name);
  });
}

/**
 * Where team commit `revision` is, for a member about to read workflows at it, from `checkout`, the repository that
 * holds the team's files (the business repository in self mode): `member` when the member would run it itself, as
 * `checkout`'s HEAD or the team's default branch on origin holds it; `elsewhere` when only another ref has it, such as a
 * side branch or teamai-reports, whose commits come from whoever can push there; `missing` when `checkout` lacks it
 * even after fetching origin, with `fetchError`, the fetch's own error, when the fetch failed.
 */
export type TeamCommitReach =
  | { kind: 'member' }
  | { kind: 'elsewhere'; checkout: string; selfMode: boolean }
  | { kind: 'missing'; checkout: string; fetchError: string | undefined };

export async function teamCommitReach(config: LocalConfig, revision: string): Promise<TeamCommitReach> {
  const selfMode = isSelfMode(config);
  const checkout = selfMode ? getBusinessRoot(config) : config.repo.localPath;
  const present = async (): Promise<boolean> => saidYes(gitAnswer(await gitAt(checkout, ['cat-file', '-e', `${revision}^{commit}`])), `whether ${checkout} has commit ${revision}`);

  if (!await present()) {
    const fetched = await gitAt(checkout, ['fetch', '--quiet', 'origin']);

    if (fetched.code !== 0) return { kind: 'missing', checkout, fetchError: failureReason(fetched.stderr) || `git fetch exited with code ${fetched.code}` };

    if (!await present()) return { kind: 'missing', checkout, fetchError: undefined };
  }

  const reaches = async (tip: string): Promise<boolean> => saidYes(gitAnswer(await gitAt(checkout, ['merge-base', '--is-ancestor', revision, tip])), `whether ${tip} in ${checkout} holds ${revision}`);

  return await reaches('HEAD') || await reaches(`refs/remotes/origin/${await getDefaultBranch(checkout)}`) ? { kind: 'member' } : { kind: 'elsewhere', checkout, selfMode };
}

/**
 * Calls `use` with `config` at team commit `revision`. Its team repo is a `--shared` clone at that commit and its data
 * home a directory of its own, both removed once `use` settles. Only a fetch of origin, when the team repo lacks the
 * commit, touches the member's repository. A commit it cannot reach, or an error `use` throws, is `{ failed }`.
 */
export async function withTeamRevision<T>(
  config: LocalConfig,
  revision: string,
  use: (atRevision: LocalConfig) => Promise<T>,
): Promise<T | { failed: string }> {
  const repoRoot = isSelfMode(config) ? getBusinessRoot(config) : config.repo.localPath;
  const git = createGit(repoRoot);
  const present = async (): Promise<GitAnswer> => gitAnswer(await gitAt(repoRoot, ['cat-file', '-e', `${revision}^{commit}`]));
  let found = await present();

  if (found.said === 'no') {
    const fetched = await git.fetch(['origin']).then(() => '', (cause: unknown) => (cause instanceof Error ? cause.message.trim() : String(cause)));
    found = await present();

    if (found.said === 'no') {
      return { failed: `the team repo at ${repoRoot} does not have it, even after fetching origin${fetched ? ` (${fetched})` : ''}` };
    }
  }

  if (found.said === 'nothing') return { failed: unansweredGit(`whether the team repo at ${repoRoot} has it`, found.result).message };

  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'teamai-revision-'));

  try {
    const clone = path.join(dir, 'team');
    await git.raw(['clone', '--quiet', '--shared', '--no-checkout', repoRoot, clone]);
    await createGit(clone).raw(['checkout', '--quiet', '--detach', revision]);
    const knowledge = path.join(clone, path.relative(repoRoot, config.repo.localPath));

    const at: LocalConfig = {
      ...config,
      repo: isSelfMode(config) ? { ...config.repo, localPath: knowledge, businessRepoRoot: clone } : { ...config.repo, localPath: knowledge },
      dataHome: path.join(dir, 'data'),
    };

    return await use(at);
  } catch (error) {
    return { failed: error instanceof Error ? error.message.trim() : String(error) };
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

/**
 * The role ids the team repo's `manifest/roles.yaml` declares, none without one, or undefined when it cannot be read:
 * a step's role is then checked when its clone is prepared.
 */
async function declaredRoleIds(knowledgeRoot: string): Promise<ReadonlySet<string> | undefined> {
  const declaration = await roleDeclaration(knowledgeRoot);

  switch (declaration.kind) {
    case 'declared':
    case 'undeclared':
      return new Set(declaration.ids);
    case 'missing':
      return new Set();
    case 'unreadable':
      return undefined;
    default: {
      const unhandled: never = declaration;

      return unhandled;
    }
  }
}

/**
 * Settles what each file runs after this sync, checking every version only against the versions the others settle to.
 * Each file starts at this revision when it passed its own checks, else at the kept copy unless a code dropped it.
 * A version that fails falls back (revision, then kept copy, then nothing) and every version is checked again, until none fails.
 * A failing version waits while a workflow it runs, directly or not, still fails, since that one may fall back to a version
 * that fits. When every failing version waits, they run each other in a cycle: the revisions on it fall back first, because
 * a kept copy taken out of a cycle only leaves the file that runs it with nothing to run.
 */
function checkReferences(
  checked: Checked[],
  kept: Map<string, CachedWorkflow | null>,
  roles: ReadonlySet<string> | undefined,
  shipped: ReadonlyMap<string, CachedWorkflow>,
): (stem: string) => Settled {
  const candidates = new Map(checked.flatMap((file) => ('definition' in file ? [[file.stem, file] as const] : [])));

  // The version each file is at; a file with no version left is not in the map.
  const chosen = new Map(checked.flatMap(({ stem }): Array<[string, 'revision' | 'kept']> => (
    candidates.has(stem) ? [[stem, 'revision']] : kept.get(stem) ? [[stem, 'kept']] : [])));

  const revisionProblems = new Map<string, WorkflowDiagnostic[]>();
  const keptProblems = new Map<string, WorkflowDiagnostic[]>();

  const own = (workflow: string): WorkflowDefinition | null => {
    const version = chosen.get(workflow);

    if (version === 'revision') return candidates.get(workflow)?.definition ?? null;

    return version === 'kept' ? kept.get(workflow)?.definition ?? null : null;
  };

  // The chosen workflow each alias points at, recomputed as versions fall back: a name always wins over an
  // alias, a unique alias runs that workflow, and a duplicated alias runs neither (`loadCachedWorkflow`).
  let aliases = new Map<string, WorkflowDefinition>();

  const indexAliases = (): void => {
    aliases = new Map();

    for (const stem of chosen.keys()) {
      const definition = own(stem);

      if (definition?.alias !== undefined && !aliases.has(definition.alias)) aliases.set(definition.alias, definition);
    }
  };

  const runs = (workflow: string): WorkflowDefinition | null => {
    const named = own(workflow);

    if (named) return named;

    const providers = [...chosen.keys()].filter((stem) => own(stem)?.alias === workflow);

    if (providers.length > 1) return null;

    const aliased = aliases.get(workflow);

    if (aliased !== undefined) return aliased;

    // A name no team version is chosen for runs teamai's default of that name, as `loadCachedWorkflow` resolves it.
    return shipped.get(workflow)?.definition ?? null;
  };

  // Every workflow a file runs at its version, directly or not; the file itself when it runs in a cycle.
  const reach = (stem: string): Set<string> => {
    const found = new Set<string>();

    const visit = (definition: WorkflowDefinition | null): void => {
      for (const { workflow } of definition ? workflowsRunBy(definition) : []) {
        const target = runs(workflow);
        // Mark the workflow the reference actually runs, so an alias and the name it points at are one node.
        const name = target?.name ?? workflow;

        if (found.has(name)) continue;
        found.add(name);
        visit(target);
      }
    };

    visit(runs(stem));

    return found;
  };

  const cycleBack = (from: string, to: string): string[] | undefined => {
    const seen = new Set<string>();

    const walk = (workflow: string, through: string[]): string[] | undefined => {
      if (workflow === to) return [...through, workflow];

      if (seen.has(workflow)) return undefined;
      seen.add(workflow);
      const definition = runs(workflow);

      for (const { workflow: next } of definition ? workflowsRunBy(definition) : []) {
        const target = runs(next);
        const cycle = walk(target?.name ?? next, [...through, workflow]);

        if (cycle) return cycle;
      }

      return undefined;
    };

    return walk(from, [to]);
  };

  const check = (stem: string, version: Version): WorkflowDiagnostic[] => {
    const files: WorkflowFiles = { runnable: runs, cycle: (workflow) => cycleBack(workflow, stem) };

    if (roles) files.roles = roles;
    files.isRunByName = [...chosen.keys()].some((other) => other !== stem && workflowsRunBy(runs(other) ?? { steps: [] }).some(({ workflow }) => (runs(workflow)?.name ?? workflow) === stem));
    const parsed = parseWorkflow(version.relativePath, version.content, files);
    const diagnostics = parsed.ok ? [] : parsed.diagnostics;

    const promptFiles = (steps: WorkflowStep[], trail: number[]): void => steps.forEach((step, index) => {
      const child = stepWorkflow(step);

      if (child?.kind === 'inline') promptFiles(child.workflow.steps, [...trail, index]);

      const text = step.promptFile !== undefined ? step.prompt : step.answerFile !== undefined ? step.answer : undefined;

      if (text === undefined) return;
      const at = version.promptFileLocations[stepField([...trail, index])] ?? { line: 1, column: 1 };
      diagnostics.push(...promptFileDiagnostics(version.relativePath, version.definition, [...trail, index], text, at, files));
    });

    promptFiles(version.definition.steps, []);

    return diagnostics;
  };

  // A kept copy was checked against the workflows it ran then. Those may have changed since, so it is checked again.
  const checkKept = (stem: string, cached: CachedWorkflow): WorkflowDiagnostic[] => {
    if (workflowsRunBy(cached.definition).length === 0) return [];

    if (cached.content === undefined) {
      return [{ file: cached.relativePath, line: 1, column: 1, field: '(root)', message: 'it was cached without its source, so it cannot be checked against the workflows it runs' }];
    }

    const parsed = parseWorkflow(cached.relativePath, cached.content);

    if (!parsed.ok) return parsed.diagnostics;
    const { relativePath, content, definition } = cached;

    return check(stem, { relativePath, content, definition, promptFileLocations: parsed.promptFileLocations });
  };

  const problemsAt = (stem: string): WorkflowDiagnostic[] => {
    const candidate = candidates.get(stem);
    const cached = kept.get(stem);

    if (chosen.get(stem) === 'revision' && candidate) return check(stem, candidate);

    return cached ? checkKept(stem, cached) : [];
  };

  for (;;) {
    indexAliases();

    const failing = [...chosen.keys()].flatMap((stem) => {
      const problems = problemsAt(stem);

      return problems.length > 0 ? [{ stem, problems, through: reach(stem) }] : [];
    });

    if (failing.length === 0) break;
    const stems = new Set(failing.map(({ stem }) => stem));
    const ready = failing.filter(({ through }) => ![...through].some((workflow) => stems.has(workflow)));
    const onCycle = failing.filter(({ stem, through }) => through.has(stem));
    const revisionsOnCycle = onCycle.filter(({ stem }) => chosen.get(stem) === 'revision');

    // Nothing ready means a failing version runs itself through the others, so onCycle is never empty here.
    for (const { stem, problems } of ready.length > 0 ? ready : revisionsOnCycle.length > 0 ? revisionsOnCycle : onCycle) {
      if (chosen.get(stem) === 'revision') {
        revisionProblems.set(stem, problems);

        if (kept.get(stem) && !dropsKeptVersion(problems)) chosen.set(stem, 'kept');
        else chosen.delete(stem);
      } else {
        keptProblems.set(stem, problems);
        chosen.delete(stem);
      }
    }
  }

  return (stem) => ({ definition: own(stem), revision: revisionProblems.get(stem) ?? [], kept: keptProblems.get(stem) ?? [] });
}

/**
 * Resolves every `prompt_file` and `answer_file`, including those inside inline workflows, into the step's `prompt` or
 * `answer`: in a workflow folder, the folder's own file of that path; else a file under `prompts/`, looked up in the
 * active namespaces first. `sources` are the files under `prompts/` it read, which a folder's sourceHash already covers.
 */
async function resolvePromptFiles(
  config: LocalConfig,
  definition: WorkflowDefinition,
  locations: Record<string, { line: number; column: number }>,
  workflowFile: string,
  activePromptsNamespaces: readonly string[] | null,
  folder: { path: string; files: readonly WorkflowFolderFile[] } | undefined,
): Promise<
  | { ok: true; definition: WorkflowDefinition; sources: Array<{ path: string; content: string }> }
  | { ok: false; diagnostics: WorkflowDiagnostic[] }
> {
  if (folder) {
    const read = resolveFolderFiles(workflowFile, definition, locations, folder);

    return read.ok ? { ...read, sources: [] } : read;
  }

  const root = path.resolve(config.repo.localPath);
  const diagnostics: WorkflowDiagnostic[] = [];
  const sources: Array<{ path: string; content: string }> = [];

  /** The text of `written`, under prompts/ as `step` gives it, or the diagnostic that says why it has none. */
  const promptsText = async (key: 'prompt_file' | 'answer_file', written: string, at: Omit<WorkflowDiagnostic, 'message'>): Promise<{ path: string; content: string } | WorkflowDiagnostic> => {
    let promptPath = written;
    const promptRelative = promptPath.replace(/^[\\/]/, '');

    if (promptRelative.startsWith('prompts/') && activePromptsNamespaces && activePromptsNamespaces.length > 0) {
      const leaf = promptRelative.slice('prompts/'.length);
      // Namespace lookup works for any leaf depth — a nested path like
      // prompts/topic/note.md resolves to prompts/<ns>/topic/note.md
      // just as a flat prompts/note.md resolves to prompts/<ns>/note.md.
      //
      // A leaf whose first segment is already an active namespace is explicit
      // and resolved as written: prepending another namespace would look up
      // prompts/<other>/ops/note.md and load that file instead.
      const lead = leaf.split('/')[0];
      const alreadyNamespaced = lead !== undefined && activePromptsNamespaces.includes(lead);

      const found = alreadyNamespaced ? [] : (await Promise.all(
        activePromptsNamespaces.map(async (ns) => {
          const candidate = path.join(root, 'prompts', ns, ...leaf.split('/'));

          return (await pathExists(candidate)) ? `prompts/${ns}/${leaf}` : null;
        }),
      )).filter((p): p is string => p !== null);

      if (found.length === 1) {
        promptPath = found[0];
      } else if (found.length > 1) {
        return {
          ...at,
          code: 'prompt_namespace_conflict',
          message: `${key} "${written}" is ambiguous between active namespaces (${found.join(', ')}); fix the conflict or specify the prompt path explicitly`,
        };
      }
    }

    const target = path.resolve(root, promptPath);

    try {
      assertWithinRoot(path.join(root, 'prompts'), target);
      const stat = await fs.lstat(target);

      if (stat.isSymbolicLink() || !stat.isFile()) throw new Error('not a regular file');
      assertSafePath(target, [root]);
      const prompt = await readRegularFile(target, 'utf8').catch(() => null);

      if (prompt === null) throw new Error('unreadable');

      return { path: promptPath, content: prompt };
    } catch {
      return { ...at, message: `${key} "${written}" must be a readable, non-symlink file under prompts/` };
    }
  };

  const resolveSteps = async (given: WorkflowStep[], trail: number[]): Promise<WorkflowStep[]> => {
    const steps = [...given];

    for (const [index, step] of given.entries()) {
      const field = stepField([...trail, index]);
      const child = stepWorkflow(step);

      if (child?.kind === 'inline') {
        steps[index] = { ...step, workflow: { ...child.workflow, steps: await resolveSteps(child.workflow.steps, [...trail, index]) } };
        continue;
      }

      const written = step.promptFile ?? step.answerFile;

      if (written === undefined) continue;
      const key = step.promptFile !== undefined ? 'prompt_file' : 'answer_file';
      const location = locations[field] ?? { line: 1, column: 1 };
      const at = { file: workflowFile, line: location.line, column: location.column, field: `${field}.${key}` };
      const read = await promptsText(key, written, at);

      if ('message' in read) {
        diagnostics.push(read);
        continue;
      }

      sources.push(read);
      diagnostics.push(...promptFileDiagnostics(workflowFile, definition, [...trail, index], read.content, location));
      steps[index] = key === 'prompt_file' ? { ...step, prompt: read.content } : { ...step, answer: read.content };
    }

    return steps;
  };

  const steps = await resolveSteps(definition.steps, []);

  if (diagnostics.length > 0) return { ok: false, diagnostics };

  return { ok: true, definition: { ...definition, steps }, sources };
}
