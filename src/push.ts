import { chmod } from 'node:fs/promises';
import { openRegularFile } from '@teamai/shared/regular-file';
import path from 'node:path';
import { parseYaml } from '@teamai/shared/yaml';
import { mergeEnvFile, mergeTeamConfig } from './utils/yaml.js';
import { z } from 'zod';
import { autoDetectInit, loadStateForScope, saveStateForScope } from './config.js';
import { assertNotReadOnly } from './read-only.js';
import {
  createGit, pullRepo, pushRepoBranch, checkoutMaster, unusedBranchName,
  resetToCleanMaster, isDedicatedRepoRoot, getDefaultBranch, getFileContentAtRev, getHeadCommit, hashObject, prepareExplicitBranch, readFileAtRev,
} from './utils/git.js';
import { reconcilePlacementRecords, dropClosedPendingPushes,
  findPendingForItem, isRecordedItem, partiallySelectedEntries, pendingNamespaceFor, planPushGroups, recordedNamespace,
  prunePendingPushes, recordPendingPush, toPendingItems, type PushGroup,
} from './utils/pending-push.js';
import { syncTeamUpdatesToLocal } from './utils/pre-push-sync.js';
import { getProvider } from './providers/index.js';
import { log, spinner } from '@teamai/shared/log';
import { getUserHome } from '@teamai/shared/home';
import { getHandler } from './resources/index.js';
// Imported from the module that defines the class, not from the barrel: tests
// that mock `resources/index.js` provide `getHandler` only, and reading
// `RepoResourceHandler` off that mock threw "no export is defined" instead of
// falling back to the layout default.
import { RepoResourceHandler } from './resources/repo-resource.js';
import { collectEnvSecrets } from '@teamai/shared/redact';
import { MAX_REPORTED_FILES, formatSecretHits, screenPushItems } from './utils/secret-screen.js';
import { createSkillPushItem, scanTeamRepoNamespaces } from './resources/skills.js';
import { AgentsHandler } from './resources/agents.js';
import { deliversEveryNamespace, resolveResourceNamespaces } from './resource-namespaces.js';
import type {
  GlobalOptions, PendingPush, PendingPushItem, ResourceItem, ResourceType, LocalConfig, TeamaiConfig, State,
} from './types.js';
import { getDataHome, isSelfMode, SELF_KNOWLEDGE_SCAN_KEY, SYNC_LOCK_FILENAME } from './types.js';
import { FOLDER_MARKERS, holdsMarker } from './folder-markers.js';
import { folderPlacesOf } from './resources/resolver.js';
import { SCORER_MARKER } from './scorers/folder.js';
import { acquireLock, releaseLock } from './update.js';
import { assertSafeResourceName, resolveReal } from './utils/path-safety.js';
import { loadRolesManifest, resolveRoleResourceNamespaces, roleNamespaceEntries, RolesManifestNotFoundError, type ResourceNamespaces } from './roles.js';
import { loadProjectsManifest, projectNamespaceEntries, resolveProjectResourceNamespaces, type ProjectsManifest } from './projects.js';
import { isSafeNamespaceSegment, NAMESPACE_RULE, fallbackNamespaceError, type NamespaceEntry } from './manifest-schema.js';
import {
  declaredNamespaceFor, isAtSharedRoot, isNestedPlaceableType, isPlaceableType, NAMESPACE_AXIS, PLACEABLE_TYPES, placedResourcePath,
  resolveProjectNamespace, resolveRoleNamespace, rootSegmentsFor, skillNamespacePath, withNamespace, type PlaceableType,
} from './push-namespaces.js';
import { askQuestion, askSelection, isInteractive } from './utils/prompt.js';
import { listDirs, pathExists, pruneEmptyDirs, readFileSafe, writeFile } from './utils/fs.js';
import { gitAnswer, git as gitAt, unansweredGit } from './workflow/worktree.js';
import { brokenTeamProfileFiles } from './models/profile.js';

/**
 * Types whose `scanLocalForPush` source is the tool's own file (outside the
 * clone), not a clone-backed path. The pre-refresh snapshot must exclude them:
 * scanning them fires spurious warnings (e.g. "Skipped b-skill") and their
 * source is untouched by `resetToCleanMaster` anyway.
 */
const LOCAL_TOOL_TYPES: ReadonlySet<PlaceableType> = new Set(['skills', 'rules', 'agents']);

/**
 * Filter a list of repo-root-relative paths (e.g. "rules/", ".codebuddy-plugin/") down to
 * those that actually exist on disk. `git add` throws `pathspec did not match
 * any files` when any argument doesn't exist, so we guard against that when
 * passing "sweeper" directories that may or may not be present in a given
 * team repo (e.g. a pure-wiki team has no rules/).
 */
export async function filterExistingTopLevelPaths(
  repoPath: string,
  candidates: string[],
): Promise<string[]> {
  const seen = new Set<string>();
  const result: string[] = [];

  for (const candidate of candidates) {
    if (seen.has(candidate)) continue;
    seen.add(candidate);
    const trimmed = candidate.replace(/\/+$/, '');

    // Empty string (e.g. from "/" only) is nonsense; skip.
    if (!trimmed) continue;

    if (await pathExists(path.join(repoPath, trimmed))) {
      result.push(candidate);
    }
  }

  return result;
}

/** Candidate namespaces, or why the question could not be answered. */
type CandidateResolution =
  | { ok: true; candidates: string[] }
  | { ok: false; message: string };

/**
 * The namespaces this user could push a new `type` into, on that type's own
 * axis: the deduplicated union of what the roles manifest gives the role and
 * the projects manifest gives the active projects (#1021), or — when neither
 * gives any, for skills, which are the only type with a detector — the
 * namespace directories the team repo already has.
 *
 * A manifest that EXISTS but cannot answer — unparseable, or missing the role
 * this directory is configured with — is a failure, not an empty list. Falling
 * back on it would place a new rule or agent at the shared root, which sends it
 * to the whole team: the exact widening #649 is about, and one the user never
 * asked for. A manifest that is ABSENT is the pre-manifest convention instead,
 * where the shared root is the team's actual layout, so it keeps the legacy
 * fallback and the loud warning that goes with it.
 */
async function namespaceCandidates(
  type: PlaceableType,
  localConfig: LocalConfig,
): Promise<CandidateResolution> {
  // A legacy role the manifest could not resolve is not "no role": treating it
  // as one would send a new rule or agent to the shared root.
  if (localConfig.roleUnresolved) {
    return {
      ok: false,
      message: `Cannot resolve where new ${type} should go: your role could not be resolved because `
        + 'manifest/roles.yaml could not be loaded. Fix manifest/roles.yaml, or pass --role <ns> '
        + 'to name the namespace for this push.',
    };
  }

  const activeProjects = await resolveActiveProjectNamespaces(localConfig);

  if (!activeProjects.ok) return activeProjects;
  const fromProjects = activeProjects.namespaces?.[NAMESPACE_AXIS[type]] ?? [];

  if (localConfig.primaryRole) {
    try {
      const manifest = await loadRolesManifest(localConfig.repo.localPath);

      const namespaces = resolveRoleResourceNamespaces({
        manifest,
        primaryRole: localConfig.primaryRole,
        additionalRoles: localConfig.additionalRoles ?? [],
      });

      const axis = NAMESPACE_AXIS[type];
      const candidates = namespaces[axis] ?? [];
      // A namespace is ONE directory under the resource root. `--role` and the
      // projects manifest are both checked for that; the roles manifest was
      // not, so `foo/bar` went through and pushed an agent to a depth `pull`
      // never looks at, and a rule whose namespace then read back as `foo`.
      const unsafe = candidates.find((namespace) => !isSafeNamespaceSegment(namespace));

      if (unsafe !== undefined) {
        return {
          ok: false,
          message: `The roles manifest declares an unusable ${axis} namespace "${unsafe}": ${NAMESPACE_RULE}. `
            + 'Fix manifest/roles.yaml, or pass --role <ns> to name the namespace for this push.',
        };
      }

      return { ok: true, candidates: [...new Set([...candidates, ...fromProjects])] };
    } catch (e) {
      if (!(e instanceof RolesManifestNotFoundError)) {
        return {
          ok: false,
          message: `Cannot resolve where new ${type} should go: ${e instanceof Error ? e.message : String(e)}. `
            + 'Fix manifest/roles.yaml, run `teamai roles set <role>`, or pass --role <ns> '
            + 'to name the namespace for this push.',
        };
      }

      // Pull does not deliver the role id's namespace beside active projects.
      if (fromProjects.length > 0) return { ok: true, candidates: fromProjects };

      // Legacy fallback: with no manifest at all a role id doubles as its
      // skills namespace. That convention only ever existed for skills. No
      // manifest validated the id as a namespace, so it is checked here.
      if (type !== 'skills') return { ok: true, candidates: [] };
      const unsafe = fallbackNamespaceError([localConfig.primaryRole], 'role id used as a skills namespace');

      return unsafe === null ? { ok: true, candidates: [localConfig.primaryRole] } : { ok: false, message: unsafe };
    }
  }

  if (fromProjects.length > 0) return { ok: true, candidates: fromProjects };

  // No role or project gives one. Skills can still be placed by detecting the
  // team repo's existing namespace directories; rules and agents have no such
  // detector, so a new one stays at the shared root.
  if (type !== 'skills') return { ok: true, candidates: [] };

  try {
    return { ok: true, candidates: await scanTeamRepoNamespaces(localConfig.repo.localPath) };
  } catch (e) {
    return {
      ok: false,
      message: `Cannot list the team repo's skills namespaces: ${e instanceof Error ? e.message : String(e)}. `
        + 'Pass --role <ns> to name the namespace for this push.',
    };
  }
}

/** The active projects' namespaces, or why the projects manifest cannot give them. */
type ActiveProjectsResolution =
  | { ok: true; namespaces: ResourceNamespaces | null }
  | { ok: false; message: string };

/**
 * The namespaces the active projects declare: where this directory's own
 * resources live, so which team skills are its own and where a new resource
 * belongs unless a flag says otherwise (#1021). Null with no active project.
 * An active project the manifest does not declare, or no manifest at all, is a
 * failure, as for `--project`: pull then falls back to role-only filtering, and
 * on push that fallback sends a new rule or agent to the whole team and lets
 * the skills scan match a local skill to another project's of the same name.
 * `pushCore` stops on it before anything is scanned.
 */
async function resolveActiveProjectNamespaces(localConfig: LocalConfig): Promise<ActiveProjectsResolution> {
  const activeProjects = localConfig.projects ?? [];

  if (activeProjects.length === 0) return { ok: true, namespaces: null };

  try {
    const manifest = await loadProjectsManifest(localConfig.repo.localPath);

    if (!manifest) {
      return {
        ok: false,
        message: `Cannot tell which namespaces are yours: active projects (${activeProjects.join(', ')}) are configured, `
          + 'but the team repo has no manifest/projects.yaml to say where they keep their resources. Nothing was pushed. '
          + 'Restore manifest/projects.yaml, or pass --role <ns> to name the namespace for this push.',
      };
    }

    // The manifest schema already holds each namespace to one safe path segment.
    return { ok: true, namespaces: resolveProjectResourceNamespaces({ manifest, activeProjects }) };
  } catch (e) {
    return {
      ok: false,
      message: `Cannot tell which namespaces are yours: ${e instanceof Error ? e.message : String(e)}. Nothing was pushed. `
        + 'Fix manifest/projects.yaml or run `teamai projects set <id>`, or pass --project <id> or --role <ns> '
        + 'to name the namespace for this push.',
    };
  }
}

/**
 * Whether `--role`/`--project` relocates `item`: every selected skill, except
 * an edit from a namespace not active here, which goes back there (#1020).
 */
function isRelocatedByFlag(item: ResourceItem): boolean {
  return item.type === 'skills' && !item.fromInactiveNamespace;
}

/**
 * Where a new root-level resource should land, or why push must stop. The two
 * stop states are separate because they exit differently: a manifest that
 * cannot answer is a failure (exit 2), while a selection the user typed wrong
 * ends the run without an error code, as it did before.
 */
type NewResourceDestination =
  | { kind: 'namespace'; namespace: string }
  | { kind: 'shared-root' }
  | { kind: 'unresolvable'; message: string }
  | { kind: 'invalid-selection'; message: string };

/**
 * The repo directories a type's namespace directories live under. Most types sit
 * at `<repo>/<type>`, but a handler may put them elsewhere: wiki keeps its
 * namespaces under `teamwiki/evidence/code`, so listing `<repo>/wiki` found
 * nothing and `--role Frontend` then created `…/Frontend/` beside the existing
 * `…/FRONTEND/` that pull reads.
 */
async function namespaceRootsOf(localConfig: LocalConfig, type: PlaceableType): Promise<string[]> {
  const handler = getHandler(type);

  // A repo-backed type carries its own layout: `wiki` keeps namespaces under
  // `teamwiki/evidence/code`, and a repo chooses between `claudemd/` and
  // `agentsmd/`. Every other type sits at `<repo>/<type>`.
  if (handler instanceof RepoResourceHandler) return handler.dirsIn(localConfig.repo.localPath);

  return [type];
}

/** Every namespace directory of `type` the team repo holds. */
async function namespaceDirsOf(localConfig: LocalConfig, type: PlaceableType): Promise<string[]> {
  const roots = await namespaceRootsOf(localConfig, type);
  const listed = await Promise.all(roots.map((root) => listDirs(path.join(localConfig.repo.localPath, root))));

  return [...new Set(listed.flat())];
}

/**
 * Decide the namespace for the new root-level resources of one type.
 *
 * Every axis answers this the same way — that consistency is the fix for #649 —
 * but each reads its own namespace list, so a project whose `knowledge` and
 * `skills` namespaces differ sends a rule and a skill to different directories.
 */
async function resolveNamespaceForNew(
  type: PlaceableType,
  options: { role?: string; project?: string; shared?: boolean; silent?: boolean },
  localConfig: LocalConfig,
  projectsManifest: ProjectsManifest | null,
  roleNamespaces: readonly NamespaceEntry[] | null,
): Promise<NewResourceDestination> {
  if (options.shared) return { kind: 'shared-root' };

  const flagged = options.project && projectsManifest
    ? resolveProjectNamespace(projectsManifest, options.project, type)
    : options.role
      ? resolveRoleNamespace(roleNamespaces, options.role, type, await namespaceDirsOf(localConfig, type))
      : null;

  if (flagged) {
    return flagged.ok
      ? { kind: 'namespace', namespace: flagged.namespace }
      : { kind: 'unresolvable', message: flagged.message };
  }

  const resolution = await namespaceCandidates(type, localConfig);

  if (!resolution.ok) return { kind: 'unresolvable', message: resolution.message };
  const { candidates } = resolution;

  if (candidates.length === 0) return { kind: 'shared-root' };

  if (candidates.length === 1) return { kind: 'namespace', namespace: candidates[0] };

  if (options.silent) {
    // Preserve the historical skill default only when the role id is one of
    // the destinations pull delivers. A role id absent from this list (for
    // example, when projects supply the only namespaces) is not proof.
    const skillsDefault = type === 'skills' ? localConfig.primaryRole : undefined;

    const unsafe = skillsDefault === undefined
      ? null
      : fallbackNamespaceError([skillsDefault], 'role id used as a skills namespace');

    if (unsafe !== null) return { kind: 'unresolvable', message: unsafe };
    const preferred = skillsDefault && candidates.includes(skillsDefault) ? skillsDefault : candidates[0];

    return { kind: 'namespace', namespace: preferred };
  }

  // No terminal to ask on (CI, a hook, TEAMAI_NONINTERACTIVE): say what the
  // choice is and how to make it, instead of failing inside the prompt.
  if (!isInteractive()) {
    return {
      kind: 'unresolvable',
      message: `Several ${NAMESPACE_AXIS[type]} namespaces could take new ${type} (${candidates.join(', ')}), `
        + 'and there is no terminal to ask on. Pass --role <ns> to name one, or --shared for the shared root.',
    };
  }

  console.log('');
  console.log(`Which namespace should new ${type} be pushed to?`);
  candidates.forEach((ns, index) => {
    console.log(`  ${index + 1}. ${ns}`);
  });
  console.log(`  ${candidates.length + 1}. Shared root (all roles)`);
  console.log('');

  const answer = await askQuestion(
    `Choose namespace [1-${candidates.length + 1}] (default: 1 = ${candidates[0]}): `,
  );

  const selection = answer === '' ? 1 : /^\d+$/.test(answer) ? Number(answer) : NaN;

  if (Number.isNaN(selection) || selection < 1 || selection > candidates.length + 1) {
    return {
      kind: 'invalid-selection',
      message: `Invalid selection. Choose a number between 1 and ${candidates.length + 1}.`,
    };
  }

  return selection === candidates.length + 1
    ? { kind: 'shared-root' }
    : { kind: 'namespace', namespace: candidates[selection - 1] };
}

/**
 * Warn about each copy of a modified item that pull kept because the member
 * changed it, when what teamai would deploy there has moved on since it
 * delivered the copy: pushing it as it is would replace that change (#822).
 * The change may be the team's, or the member's own model alias override
 * (#830), so the warning does not say whose. An agent's copy is judged with
 * the model its record names: push never writes an alias's model, so a
 * resolution that changed on its own is nothing it replaces. The pull that kept it
 * may have been the silent SessionStart one, so push is where the member hears
 * of it. A warning, not a hold: the member may have merged the change already.
 */
async function warnKeptCopiesTheTeamChanged(
  items: readonly ResourceItem[],
  teamConfig: TeamaiConfig,
  localConfig: LocalConfig,
): Promise<void> {
  const { deliveredHashes } = await import('./pull.js');
  const previous = await deliveredHashes(localConfig);

  if (previous === undefined) return;
  const { judgeCopy } = await import('./resources/delivered-copies.js');

  for (const item of items) {
    if (item.status !== 'modified' || !(item.type === 'skills' || item.type === 'rules' || item.type === 'agents')) continue;

    const teamItem: ResourceItem = {
      name: item.name,
      type: item.type,
      sourcePath: path.join(localConfig.repo.localPath, item.relativePath),
      relativePath: item.relativePath,
    };

    try {
      const handler = getHandler(item.type);

      const targets = handler instanceof AgentsHandler
        ? await handler.recordedDeliveryTargets(teamConfig, localConfig, teamItem)
        : await handler.deliveryTargets(teamConfig, localConfig, teamItem);

      for (const target of targets) {
        const verdict = await judgeCopy(previous, teamItem, target);

        if (verdict.kind === 'keep' && verdict.teamChanged) {
          log.warn(
            `[${item.type}] The version teamai would deploy at ${target.dest} (${item.relativePath}) has changed since it delivered that copy; `
            + 'pushing replaces that change unless you merged it. Merge that version first, '
            + 'or delete your copy and run `teamai pull --force`.',
          );
        }
      }
    } catch (e) {
      log.debug(`Could not compare ${item.relativePath} with what teamai delivered: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
}

/**
 * Create a PR/MR via the configured provider with standard error handling.
 * Returns the PR URL on success, or null if creation failed (branch is still pushed).
 */
async function createPrWithFallback(
  teamConfig: { repo: string; provider?: string; reviewers?: string[] },
  localConfig: { repo: { remote: string; localPath: string }; provider?: string },
  branchName: string,
  title: string,
  description: string,
  opts: { spawnTimeoutMs?: number; reuseExisting?: boolean } = {},
): Promise<string | null> {
  // A member's `init --provider` choice outranks the team's provider (#789).
  const provider = getProvider(localConfig.provider ?? teamConfig.provider);
  const mrSpin = (await spinner('Creating Pull Request...')).start();
  let repoInput = teamConfig.repo;

  try {
    let repoInfo;

    try {
      repoInfo = provider.parseRepoInput(teamConfig.repo);
    } catch {
      repoInfo = provider.parseRepoInput(localConfig.repo.remote);
      repoInput = localConfig.repo.remote;
    }

    const targetBranch = await getDefaultBranch(localConfig.repo.localPath);
    const repo = `${repoInfo.owner}/${repoInfo.repo}`;

    if (opts.reuseExisting && provider.pullRequests) {
      const existing = await provider.pullRequests.findOpen({
        repo, source: branchName, target: targetBranch, timeoutMs: 5000,
      }).catch(() => undefined);

      if (existing) {
        mrSpin.succeed(`Existing PR updated: ${existing}`);

        return existing;
      }
    }

    const prUrl = await provider.createPullRequest({
      repo,
      source: branchName,
      target: targetBranch,
      title,
      description,
      reviewers: teamConfig.reviewers?.length ? teamConfig.reviewers : undefined,
      cwd: localConfig.repo.localPath,
      spawnTimeoutMs: opts.spawnTimeoutMs,
    });

    mrSpin.succeed(`Pull Request created: ${prUrl}`);

    return prUrl;
  } catch (e) {
    mrSpin.fail(`Failed to create PR: ${e instanceof Error ? e.message : String(e)}`);
    log.info(`Branch ${branchName} has been pushed. You can create a PR manually.`);

    if (localConfig.provider === 'git') {
      log.info('This machine uses provider git (teamai init --provider git), which does not create pull/merge requests.');
    } else if (provider.name === 'git') {
      const { detectProvider } = await import('./providers/registry.js');
      const { probeSelfHostedGitLab } = await import('./providers/gitlab/probe.js');
      const repoUrl = repoInput || localConfig.repo.remote;

      const detected = detectProvider(repoUrl) === 'gitlab'
        ? { baseUrl: 'your GitLab instance base URL' }
        : await probeSelfHostedGitLab(repoUrl);

      if (detected) {
        log.info(
          'Detected GitLab, but teamai.yaml has provider: git. Change it to provider: gitlab, '
          + `set GITLAB_URL to ${detected.baseUrl}, and configure GITLAB_TOKEN with api scope.`,
        );
      }
    }

    return null;
  }
}

/**
 * Whether `createPrWithFallback` had a pull/merge request it could open.
 *
 * Two things decide it. The provider must open them: generic git reaches only
 * the transport and refuses `createPullRequest`, so the fallback answers null
 * on every push there — by configuration, not by failure. `pullRequests` does
 * not answer this: it marks how delivery finds the request of a branch before
 * it opens one, so a provider that cannot list them leaves it null while still
 * creating them, which `cnb` does. And a repo must come out of the same two
 * inputs the fallback parses, the team's `repo` and then the checkout's remote:
 * a filesystem path or a host no provider knows names none, so no pull request
 * was ever open to fail.
 *
 * Called only after `createPrWithFallback`, which resolves the same provider
 * and parses the same two inputs first.
 */
function providerOpensPullRequests(
  teamConfig: { repo: string; provider?: string },
  localConfig: { repo: { remote: string }; provider?: string },
): boolean {
  const provider = getProvider(localConfig.provider ?? teamConfig.provider);

  if (provider.name === 'git') return false;

  for (const input of [teamConfig.repo, localConfig.repo.remote]) {
    if (!input?.trim()) continue;

    try {
      provider.parseRepoInput(input);

      return true;
    } catch {
      // The next input is the one the fallback parses next.
    }
  }

  return false;
}

export { createPrWithFallback, providerOpensPullRequests };

type PushRepoStatus = {
  conflicted?: string[];
  modified?: string[];
  not_added?: string[];
  created?: string[];
  deleted?: string[];
  staged?: string[];
  renamed?: Array<{ from: string; to: string }>;
};

/** Return every path that would be at risk before a destructive push reset. */
function collectDirtyPaths(status: PushRepoStatus): string[] {
  const paths = new Set<string>();

  for (const values of [
    status.conflicted,
    status.modified,
    status.not_added,
    status.created,
    status.deleted,
    status.staged,
  ]) {
    for (const value of values ?? []) paths.add(value);
  }

  for (const renamed of status.renamed ?? []) {
    paths.add(renamed.from);
    paths.add(renamed.to);
  }

  return [...paths].sort();
}

async function hasGitModeChange(
  git: { raw?: (args: string[]) => Promise<string> },
  filePath: string,
): Promise<boolean> {
  // The content snapshot is enough only when the file mode is unchanged. Check
  // both the index and worktree diffs because a chmod can be staged, unstaged,
  // or both alongside a content edit (#690 review).
  if (git.raw === undefined) return false;

  try {
    const [worktreeDiff, indexDiff] = await Promise.all([
      git.raw(['diff', '--summary', '--', filePath]),
      git.raw(['diff', '--cached', '--summary', '--', filePath]),
    ]);

    return [worktreeDiff, indexDiff].some((diff) => /mode change \d+ => \d+/.test(diff));
  } catch {
    // If Git cannot prove that metadata is unchanged, stop before reset rather
    // than risk discarding a mode change that was not captured.
    return true;
  }
}

/** A file's bytes and permission bits, or null when it cannot be read. */
async function readFileSnapshot(filePath: string): Promise<{ content: Buffer; mode: number } | null> {
  try {
    const handle = await openRegularFile(filePath);

    try {
      const [content, stats] = await Promise.all([handle.readFile(), handle.stat()]);

      return { content, mode: stats.mode & 0o777 };
    } finally {
      await handle.close();
    }
  } catch {
    return null;
  }
}

function isTeamaiOwnedDirtyPath(
  filePath: string,
  pendingTeamConfig: string | null,
  modeChangedPaths: ReadonlySet<string>,
  pendingEnvPaths: ReadonlySet<string>,
): boolean {
  const normalized = filePath.replaceAll('\\', '/');

  // The sync lock is disposable TeamAI state. teamai.yaml is different: it is
  // safe to restore only when its content was captured above and its mode is
  // unchanged. Deletion, mode-only, and content+mode changes must stop before
  // reset --hard, or the user's change is silently lost (#690 review). The
  // env files `env add` left for push follow the same rule; the caller only
  // lists the ones it captured with an unchanged mode (#881).
  if (normalized === '.teamai/.sync-lock') return true;

  if (pendingEnvPaths.has(normalized)) return true;

  return normalized === 'teamai.yaml'
    && pendingTeamConfig !== null
    && !modeChangedPaths.has(normalized);
}

export function collectUnsafeDirtyPaths(
  status: PushRepoStatus,
  pendingTeamConfig: string | null,
  modeChangedPaths: ReadonlySet<string> = new Set(),
  pendingEnvPaths: ReadonlySet<string> = new Set(),
): string[] {
  return collectDirtyPaths(status)
    .filter((filePath) => !isTeamaiOwnedDirtyPath(filePath, pendingTeamConfig, modeChangedPaths, pendingEnvPaths));
}

/**
 * Outcome of a single {@link pushGroup} call:
 *  - `pushed`    — a real push AND a PR obtained (created, or an existing PR reused).
 *  - `nochange`  — nothing to push (branch already up to date). No PR, no error.
 *  - `pr-failed` — the branch was pushed but PR creation failed (exit code set to 1).
 *  - `failed`    — pushItem/pushRepoBranch threw; the working tree was rolled back.
 *
 * The caller distinguishes these so the `push` webhook fires only after a real
 * completed push — never on a no-change or PR-creation-failed run (#702 follow-up).
 */
type PushGroupOutcome = 'pushed' | 'nochange' | 'pr-failed' | 'failed';

/**
 * The paths that would make `placedAt` a second copy of the same resource.
 * An agent is canonically `<stem>.yaml`, but `pull` reads a legacy `<stem>.md`
 * as the same agent, so a new `.md` landing beside an existing `.yaml` (or the
 * reverse) produces exactly the ambiguity pull reports and skips. Checking the
 * proposed path alone misses that.
 */
function collisionPaths(type: PlaceableType, placedAt: string): string[] {
  // A scorer is `<name>.md` or the folder `<name>/`, and pull refuses a place that holds both.
  if (type === 'scorers') return [placedAt, placedAt.endsWith('.md') ? placedAt.slice(0, -'.md'.length) : `${placedAt}.md`];

  if (type !== 'agents') return [placedAt];
  const stem = placedAt.replace(/\.(yaml|md)$/, '');

  return [`${stem}.yaml`, `${stem}.md`];
}

/** Fields a scanner or placement attaches to a pushed item beyond `ResourceItem`. */
type PushItem = ResourceItem & {
  /** Why the scan held the item back (skills and agents scans). */
  skipReason?: string;
  /** The blob this machine delivered to the file the item replaces (agents scan). */
  deliveredBlob?: string;
  /** The path the item was scanned at, before placement moved it into a namespace. */
  prePlacementPath?: string;
  /** A file of a scorer folder: its path in the folder. The folder, `scorers/[<ns>/]<name>`, is the resource push places. */
  pathInScorerFolder?: string;
};

/** The path of the resource `item` is part of: a scorer folder's for one of its files, else the item's own. */
function resourcePathOf(item: PushItem): string {
  return item.pathInScorerFolder === undefined ? item.relativePath : item.relativePath.slice(0, -(item.pathInScorerFolder.length + 1));
}

/** The source of the resource `item` is part of: a scorer folder's directory for one of its files, else the item's own. */
function resourceSourceOf(item: PushItem): string {
  const inFolder = item.pathInScorerFolder;

  return inFolder === undefined ? item.sourcePath : path.resolve(item.sourcePath, ...inFolder.split('/').map(() => '..'));
}

/** {@link isAtSharedRoot} for the resource `item` is part of, so a scorer folder's files are judged as their folder. */
function isResourceAtSharedRoot(item: PushItem): boolean {
  return isAtSharedRoot({ ...item, relativePath: resourcePathOf(item) });
}

/** The namespace `entry` recorded for the resource `item` is part of. */
function pendingResourceNamespace(entry: PendingPush, item: PushItem): string | undefined {
  if (item.pathInScorerFolder === undefined) return pendingNamespaceFor(entry, item);
  const recorded = entry.items.find((candidate) => isRecordedItem(candidate, item));

  return recorded && recordedResourceNamespace(recorded, item);
}

/** The namespace `recorded`, the record of `item`, sends the resource `item` is part of to. */
function recordedResourceNamespace(recorded: PendingPushItem, item: PushItem): string | undefined {
  const inFolder = item.pathInScorerFolder;

  return recordedNamespace(inFolder === undefined ? recorded : { ...recorded, relativePath: recorded.relativePath.slice(0, -(inFolder.length + 1)) });
}

/** Whether `selected` holds some but not all of a scorer folder's `listed` files, which it reports: a folder goes out whole. */
function selectsPartOfScorerFolder(listed: readonly PushItem[], selected: readonly PushItem[]): boolean {
  const folders = new Map<string, PushItem[]>();

  for (const item of listed) {
    if (item.pathInScorerFolder === undefined) continue;
    const folder = resourcePathOf(item);
    folders.set(folder, [...folders.get(folder) ?? [], item]);
  }

  let isPartial = false;

  for (const [folder, files] of folders) {
    const chosen = files.filter((file) => selected.includes(file)).length;

    if (chosen === 0 || chosen === files.length) continue;
    log.error(`[scorers] ${folder}/ is one scorer folder, so its files go out together: select all of ${files.map((file) => file.name).join(', ')}, or none of them.`);
    isPartial = true;
  }

  if (isPartial) process.exitCode = 2;

  return isPartial;
}

/**
 * Marks each scanned file of a scorer folder with its path in the folder and gives it the folder's status: the folder
 * is new only when its SCORER.md is, so a file added to a team folder is an edit of that scorer, which keeps its place.
 */
async function markScorerFolderFiles(items: readonly PushItem[]): Promise<void> {
  const folders = new Map<string, PushItem[]>();

  for (const item of items) {
    if (item.type !== 'scorers') continue;
    const scorersDir = path.resolve(item.sourcePath, ...item.name.split('/').map(() => '..'));

    for (const place of folderPlacesOf(item.name)) {
      const dir = path.join(scorersDir, ...place.split('/'));

      if (!await holdsMarker(dir, SCORER_MARKER)) continue;
      item.pathInScorerFolder = item.name.slice(place.length + 1);
      folders.set(dir, [...folders.get(dir) ?? [], item]);
      break;
    }
  }

  for (const files of folders.values()) {
    const status = files.some((file) => file.pathInScorerFolder === SCORER_MARKER && file.status === 'new') ? 'new' : 'modified';

    for (const file of files) file.status = status;
  }
}

/** The team-relative path `pushItem` retired while writing `item`, if any. */
function supersededPathOf(item: ResourceItem): string | undefined {
  return item.supersedes;
}

/** The blob this machine delivered to the placed file `item` replaces, when its merge was proven. */
function deliveredBlobOf(item: PushItem): string | undefined {
  return item.deliveredBlob;
}

/** Keep the path `item` was scanned at, so the snapshot keyed by it can still be found after placement. */
function rememberPrePlacementPath(item: PushItem): void {
  item.prePlacementPath = item.relativePath;
}

/**
 * Give every resource waiting in an open PR back the destination that PR
 * recorded, rather than asking again — a different answer would silently move
 * the resource, and the branch is force-pushed, so the old copy would not even
 * stay behind. Runs before placement and returns the resources it settled,
 * which placement leaves alone — the shared root included, as much a recorded
 * destination as any namespace.
 */
function reuseRecordedDestinations(groups: PushGroup[]): Set<ResourceItem> {
  const settled = new Set<ResourceItem>();

  for (const group of groups) {
    if (!group.reuse) continue;
    log.info(
      `Updating existing PR instead of creating a new one: ${group.reuse.prUrl ?? group.reuse.branch}`,
    );

    for (const item of group.items) {
      if (item.status !== 'new' || !isPlaceableType(item.type)) continue;
      const ns = pendingResourceNamespace(group.reuse, item);
      settled.add(item);

      if (item.type === 'skills') {
        // A skill's path is derived from its name, so the recorded namespace
        // replaces whatever a --role/--project override wrote above.
        rememberPrePlacementPath(item);
        item.namespace = ns;
        item.relativePath = ns ? skillNamespacePath(ns, item.name) : `skills/${item.name}`;
      } else if (ns && isResourceAtSharedRoot(item)) {
        // A rule or agent carries its own path from the scanner, and that path
        // is authoritative when it already names a namespace (#654).
        rememberPrePlacementPath(item);
        item.namespace = ns;
        item.relativePath = withNamespace(item.relativePath, ns, rootSegmentsFor(item.type));
      }
    }
  }

  return settled;
}

/**
 * Place the NEW root-level resources of `items` in a namespace, printing where
 * each one goes. One decision per axis: skills from the `skills` namespaces,
 * rules from `knowledge`, agents from `agents`. Before #649 only skills were
 * placed, so a new rule or agent landed at the shared root and pull shipped it
 * to every member. Only items that would otherwise land at the root are
 * touched — anything the scanner already namespaced keeps the path it came with.
 *
 * Returns false when the push must stop; it has already reported why and set
 * `process.exitCode`. `--dry-run` runs this too, so it shows the destinations
 * and fails on the same unresolvable axis the real command would.
 */
async function placeNewResources(args: {
  items: ResourceItem[];
  options: { role?: string; project?: string; shared?: boolean; silent?: boolean };
  localConfig: LocalConfig;
  projectsManifest: ProjectsManifest | null;
  /** What `--role` may name: every namespace the manifests declare, null with neither manifest. */
  roleNamespaces: readonly NamespaceEntry[] | null;
  skillsDestinationError?: string;
  /** The clone could not be refreshed this run; its manifests may be stale. */
  teamRepoStale?: boolean;
  /** Resources whose open PR already decided where they go. */
  settled: ReadonlySet<ResourceItem>;
}): Promise<boolean> {
  const { items, options, localConfig, projectsManifest, roleNamespaces, skillsDestinationError, teamRepoStale, settled } = args;

  // A project that declares no skills namespace only blocks the push once a
  // skill the flag relocates is actually selected, so a rule can still go out
  // from a scan that happens to contain an unrelated skill.
  if (skillsDestinationError && items.some(isRelocatedByFlag)) {
    log.error(skillsDestinationError);
    process.exitCode = 2;

    return false;
  }

  for (const type of PLACEABLE_TYPES) {
    const newAtRoot = items.filter(
      (i) => i.type === type && i.status === 'new' && !i.namespace && isResourceAtSharedRoot(i) && !settled.has(i),
    );

    if (newAtRoot.length === 0) continue;

    // Same reasoning as --project in pushCore: a namespace resolved from an
    // unrefreshed clone may name the wrong members. Every unflagged answer
    // reads that clone — the roles manifest, its ABSENCE (one added remotely
    // since the last pull would move new rules and agents off the shared
    // root), and the skills namespaces detected from its tree — so only an
    // explicit --role is safe here (#649 review).
    if (teamRepoStale && !options.role) {
      log.error(
        `Cannot place new ${type}: the team repo could not be refreshed, so where new ${type} belong `
        + '(manifest/roles.yaml, or the namespaces the repo already has) may be out of date. '
        + (options.shared ? 'Fix the pull and retry the shared-root push.' : 'Fix the pull and retry, or name the namespace with --role <ns>.'),
      );
      process.exitCode = 1;

      return false;
    }

    const destination = await resolveNamespaceForNew(type, options, localConfig, projectsManifest, roleNamespaces);

    switch (destination.kind) {
      case 'unresolvable':
        log.error(destination.message);
        process.exitCode = 2;

        return false;
      case 'invalid-selection':
        log.error(destination.message);
        process.exitCode = 2;

        return false;
      case 'shared-root':
        // The one destination that reaches the whole team is the one worth
        // saying out loud, so it is never the result of a silent fallback.
        for (const item of newAtRoot) {
          if (options.shared) {
            const taken = await Promise.all(collisionPaths(type, resourcePathOf(item)).map(async candidate =>
              path.resolve(localConfig.repo.localPath, candidate) !== path.resolve(resourceSourceOf(item))
                && await pathExists(path.join(localConfig.repo.localPath, candidate)) ? candidate : null));

            if (taken.some(Boolean)) {
              log.error(`[${type}] ${item.name} cannot be placed: ${taken.filter(Boolean).join(', ')} already exists in the team repo. Pull and edit that copy, or rename this new resource.`);
              process.exitCode = 2;

              return false;
            }
          }

          log.warn(`[${type}] ${item.name} → ${item.relativePath} (shared with everyone: ${options.shared ? 'explicit shared-root request' : 'no namespace resolved'})`);
        }

        continue;
      case 'namespace':
        for (const item of newAtRoot) {
          const placedAt = withNamespace(item.relativePath, destination.namespace, rootSegmentsFor(type));
          const placedResource = withNamespace(resourcePathOf(item), destination.namespace, rootSegmentsFor(type));
          // This resource is NEW here, so nothing of ours is at that path yet.
          // Anything already there is somebody else's, and `pushItem` writes
          // rather than merges: placing on top of it would replace their work
          // with ours, silently, in a run they never reviewed.
          let taken: string | undefined;

          for (const candidate of collisionPaths(type, placedResource)) {
            if (await pathExists(path.join(localConfig.repo.localPath, candidate))) {
              taken = candidate;
              break;
            }
          }

          if (taken) {
            log.error(
              `[${type}] ${item.name} cannot be placed: ${taken} already exists in the team repo, `
              + `and this is a new ${type.slice(0, -1)}, so pushing it there would `
              + (taken === placedResource ? 'overwrite that copy. ' : `leave two copies of the same ${type.slice(0, -1)}. `)
              + 'Pull and edit the existing one, rename yours, or pass --role <ns> to choose another namespace.',
            );
            process.exitCode = 2;

            return false;
          }

          item.namespace = destination.namespace;
          // Save the pre-placement path so the snapshot delete (pushGroup
          // cleanup) can find the entry keyed by the root path.
          rememberPrePlacementPath(item);
          item.relativePath = placedAt;
          // Do NOT mark the pre-placement path as `supersedes`: the original
          // root file was never in the clone, so staging its path would fail
          // with "pathspec did not match". `supersedes` is for `pushItem`
          // retiring a tracked file during a format rename (agent .md ↔ .yaml).
          // The silent widening in #649 was the real damage: say where it went.
          log.info(`[${type}] ${item.name} → ${item.relativePath}`);
        }

        break;
      default: {
        const unhandled: never = destination;
        throw new Error(`Unhandled namespace destination: ${JSON.stringify(unhandled)}`);
      }
    }
  }

  return true;
}

/**
 * Push each selected resource into the team repo, commit it on a branch, and
 * open (or update) the matching PR. On a thrown failure it rolls back the copies
 * so the next scan sees a clean tree and returns `'failed'`.
 */
async function pushGroup(args: {
  group: PushGroup;
  teamConfig: TeamaiConfig;
  localConfig: LocalConfig;
  pushState: State;
  includeTeamConfig: boolean;
  branch?: string;
}): Promise<PushGroupOutcome> {
  const { group, teamConfig, localConfig, pushState, includeTeamConfig, branch } = args;
  const { items, reuse } = group;

  // pushItem copies files into the team repo's working tree. If any later
  // step (refreshMarketplace, pushRepoBranch, createPullRequest) fails, we
  // must wipe those copies + any staging so the next `teamai push` scans
  // cleanly instead of reporting "No new resources" (BUG #2).
  const pushSpin = (await spinner('Pushing resources...')).start();
  const pushedFiles: string[] = [];
  let workingTreeDirtied = false;

  try {
    // Check the explicit destination out before copying the resources: a
    // checkout afterwards would collide with a version the branch already
    // holds, and with the payload already written onto the default branch.
    if (branch && !reuse) await prepareExplicitBranch(localConfig.repo.localPath, branch);

    for (const item of items) {
      const handler = getHandler(item.type);
      await handler.pushItem(item, teamConfig, localConfig);
      workingTreeDirtied = true;
      pushedFiles.push(item.relativePath);
      // A file this write retired (a canonical agent renamed .md ↔ .yaml) is
      // tracked on the default branch, so staging its path stages the removal.
      const supersedes = supersededPathOf(item);

      if (supersedes) pushedFiles.push(supersedes);
    }

    // Refresh marketplace.json if it exists and skills were pushed
    if (items.some((i) => i.type === 'skills')) {
      try {
        const { refreshMarketplace } = await import('./resources/marketplace.js');
        const updated = await refreshMarketplace(localConfig.repo.localPath);

        if (updated) {
          pushedFiles.push('.codebuddy-plugin/marketplace.json');
          log.debug('Refreshed marketplace.json');
        }
      } catch (e) {
        log.debug(`Marketplace refresh skipped: ${e instanceof Error ? e.message : String(e)}`);
      }
    }

    // Create branch, commit, and push.
    // Only include "sweeper" directories (rules/) that actually exist —
    // otherwise `git add 'rules/'` throws `pathspec did not match any files`
    // and the whole push aborts (BUG #1). A team may not have rules/ yet.
    // env/ is not swept: each env item is its own file in pushedFiles, and a
    // sweep would publish the env edits the user left out of the selection (#881).
    const sweeperCandidates = ['rules/', '.codebuddy-plugin/'];

    const existingSweepers = await filterExistingTopLevelPaths(
      localConfig.repo.localPath,
      sweeperCandidates,
    );

    // Include teamai.yaml when the user edited it (e.g. `teamai source add`), so
    // sources / publicSkills changes ride along in the same PR as the resources.
    const configFiles = includeTeamConfig ? ['teamai.yaml'] : [];
    const gitFiles = [...new Set([...pushedFiles, ...existingSweepers, ...configFiles])];
    const commitMsg = `[teamai] Push ${items.length} resource(s) from ${localConfig.username}`;

    // Two independent reads. `base` is the default-branch commit the branch is
    // built on, which bounds the history that can prove a placement landed
    // (`reconcilePlacementRecords`).
    const [branchName, headCommit] = await Promise.all([
      reuse?.branch ?? branch ?? unusedBranchName(localConfig.repo.localPath, localConfig.username),
      getHeadCommit(localConfig.repo.localPath),
    ]);

    const base = headCommit ?? undefined;

    // An explicit --branch names the destination only for a group with no open
    // PR to reuse; a reuse group keeps its recorded branch.
    const pushOptions = reuse
      ? { reuseBranch: true }
      : branch
        ? { reuseBranch: false, explicitBranch: true }
        : { reuseBranch: false };

    const hasChanges = await pushRepoBranch(
      localConfig.repo.localPath,
      commitMsg,
      gitFiles,
      branchName,
      pushOptions,
    );

    // pushRepoBranch committed (or deleted the branch) — working tree is
    // clean either way from the branch's perspective.
    workingTreeDirtied = false;

    // A reuse branch whose earlier PR creation failed is recorded with
    // prUrl:null: the branch and its resources are already on the remote, only
    // the PR is missing. Re-running push then produces no tree change, so
    // `hasChanges` is false — but there IS outstanding work (the PR). Only such
    // an entry may proceed past the no-change gate to (re)create the PR for the
    // already-pushed branch; it must NOT re-push (nothing changed) (#702 follow-up).
    const needsPrRetry = Boolean(reuse) && !reuse?.prUrl;

    if (!hasChanges && !needsPrRetry) {
      // Genuinely nothing to do: a brand-new branch with no changes, or a reuse
      // entry whose PR already exists.
      pushSpin.succeed(
        reuse
          ? `No changes to push (PR already up to date: ${reuse.prUrl ?? branchName})`
          : 'No changes to push (files already up to date)',
      );

      return 'nochange';
    }

    pushSpin.succeed(
      hasChanges
        ? `Pushed branch ${branchName}`
        : `No new changes; retrying PR creation for ${branchName}`,
    );

    let prUrl: string | null;
    let prFailed = false;

    if (reuse?.prUrl) {
      // A PR already tracks this branch, so the force-push above updated it in
      // place — don't create a duplicate.
      prUrl = reuse.prUrl;
      log.success(`Existing PR updated: ${prUrl}`);
    } else {
      // No PR yet. Either a brand-new branch, OR a reuse branch whose earlier
      // PR creation failed (recorded with prUrl:null). In both cases the branch
      // is on the remote but has no PR, so create one now — otherwise the reuse
      // branch's resources would sit on a branch that never enters review. This
      // reaches here even when hasChanges is false (needsPrRetry): the branch is
      // already pushed, so we only create the PR, never re-push.
      prUrl = await createPrWithFallback(
        teamConfig,
        localConfig,
        branchName,
        commitMsg,
        `Pushed ${items.length} resource(s):\n${items.map((i) => `- [${i.type}] ${i.name}`).join('\n')}`,
        { reuseExisting: branch !== undefined },
      );

      if (!prUrl) {
        process.exitCode = 1;
        prFailed = true;
      }
    }

    // Remember the open PR so the next run updates it instead of opening a
    // duplicate. Recorded even when PR creation failed: the branch is on the
    // remote, so pushing again must reuse it. A PR retry pushed nothing, so
    // the branch — and the blobs and base that prove its placements — is the
    // one already recorded; this run has no branch checked out to hash.
    recordPendingPush(pushState, {
      branch: branchName,
      prUrl,
      createdAt: new Date().toISOString(),
      ...(hasChanges
        ? { base, items: await toPendingItems(items, localConfig.repo.localPath) }
        : { base: reuse?.base, items: reuse?.items ?? [] }),
    });

    // Switch back to the default branch so the next group starts clean
    await checkoutMaster(localConfig.repo.localPath);

    // git tracks files, not directories: any empty subdirectory a pushed
    // resource carried (e.g. an unused `assets/`) survives that checkout as an
    // untracked shell. A skill-shaped shell has no SKILL.md, so the next push
    // would read it as a namespace and nest every new skill inside it.
    for (const rel of pushedFiles) {
      await pruneEmptyDirs(path.resolve(localConfig.repo.localPath, rel));
    }

    // The branch is on the remote either way, but a run whose PR creation failed
    // is not a completed push — report it distinctly so the caller does not fire
    // the `push` webhook (#702 follow-up).
    return prFailed ? 'pr-failed' : 'pushed';
  } catch (e) {
    pushSpin.fail(`Push failed: ${e instanceof Error ? e.message : String(e)}`);

    if (workingTreeDirtied) {
      try {
        const git = createGit(localConfig.repo.localPath);
        await git.reset(['--hard', 'HEAD']);
        await git.clean('f', ['-d']);
        log.debug('Rolled back team repo working tree after failed push');
      } catch (cleanupErr) {
        log.warn(
          `Warning: team repo may be in a dirty state. Run \`git -C ${localConfig.repo.localPath} reset --hard && git clean -fd\` manually. (${cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr)})`,
        );
      }
    }

    return 'failed';
  }
}

/**
 * The `--skill` path as given (`~` expanded, made absolute), and the skill
 * directory it resolves to.
 *
 * `~` goes through `getUserHome()` like every other home-relative path, so
 * `push --skill ~/...` reads the same home the scan and the credentials use.
 */
function resolveRequestedSkill(skill: string) {
  const requestedPath = skill.startsWith('~') ? path.join(getUserHome(), skill.slice(1)) : path.resolve(skill);

  return { requestedPath, skillPath: resolveReal(requestedPath) };
}

/** Validate workflows without failing this push when one file is invalid. */
async function validateWorkflows(localConfig: LocalConfig, dryRun: boolean): Promise<void> {
  try {
    const { syncTeamDefinitions } = await import('./benchmark/suite-cache.js');
    await syncTeamDefinitions(localConfig, { dryRun, scopeLabel: localConfig.scope });
  } catch (error) {
    log.warn(`Workflows were not updated: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/**
 * Why `--branch` may not use `branch` at `localPath`, or null. The default
 * branch would skip review. In self mode every local branch is the member's,
 * so one holding a commit origin does not would publish their work too.
 */
export async function explicitBranchRefusal(
  localPath: string,
  branch: string,
  selfMode: boolean,
): Promise<string | null> {
  const defaultBranch = await getDefaultBranch(localPath);

  if (branch === defaultBranch) {
    return `Refusing to push to "${branch}": it is the team repo's default branch. Choose a destination branch for review.`;
  }

  if (!selfMode) return null;
  const git = createGit(localPath);
  const localRef = `refs/heads/${branch}`;
  const shown = gitAnswer(await gitAt(localPath, ['show-ref', '--verify', '--quiet', localRef]));

  if (shown.said === 'no' && shown.result.code === 1) return null;

  if (shown.said === 'nothing') return `Refusing to push to "${branch}": ${unansweredGit(`whether it exists here`, shown.result).message}`;

  if (shown.said === 'no') {
    return `Refusing to push to "${branch}": could not tell whether it exists here, so whether it holds the member's commits is unknown. git said: ${shown.result.stderr.trim() || `exit ${shown.result.code}`}. Choose another --branch.`;
  }

  const ahead = await git.raw(['rev-list', '--count', localRef, '--not', '--remotes=origin'])
    .then((out) => Number.parseInt(out.trim(), 10), () => Number.NaN);

  if (!Number.isFinite(ahead)) {
    return `Refusing to push to "${branch}": could not tell whether it holds commits origin does not. Choose another --branch.`;
  }

  return ahead > 0
    ? `Refusing to push to "${branch}": it has ${ahead} commit(s) not on origin, which are the member's. Choose another --branch, or push them yourself first.`
    : null;
}

export async function push(
  options: GlobalOptions & { all?: boolean; role?: string; project?: string; shared?: boolean; branch?: string; carried?: string[]; allowSecrets?: boolean },
  /**
   * Optional out-param: set to `{ completed: true }` only when a real push
   * actually happened (resources or config pushed) — never on dry-run, cancel,
   * no-change, or a handled failure. Lets the CLI gate the `push` webhook so it
   * does not fire a misleading "Push Complete" on those paths (#702 follow-up).
   */
  result?: { completed: boolean },
): Promise<void> {
  if (options.shared && (options.role || options.project)) {
    log.error('Use --shared without --role or --project.');
    process.exitCode = 2;

    return;
  }

  // Auto-detect scope: project scope if cwd has project config, else user scope.
  // An unreadable project config stops here instead of selecting another team.
  // A workspace sends an edit back where it came from, a child's namespace
  // included; a new item still goes to its own selection (#913).
  const { localConfig, teamConfig } = await autoDetectInit(undefined, { dryRun: options.dryRun });

  if (localConfig.scope === 'project' && localConfig.repo.ref !== undefined) {
    const ref = localConfig.repo.ref;
    log.error(`This workspace is pinned to team ref "${ref}", so its skill, rule and agent changes were not pushed: they were made on top of "${ref}". Commit them to "${ref}" in the team repo, or make them again in a workspace that follows the default branch.`);
    process.exitCode = 1;

    return;
  }

  assertNotReadOnly(localConfig, 'teamai push');

  if (options.branch) {
    const refusal = await explicitBranchRefusal(
      localConfig.repo.localPath,
      options.branch,
      isSelfMode(localConfig),
    );

    if (refusal !== null) {
      log.error(refusal);
      process.exitCode = 1;

      return;
    }
  }

  // --project is a destination override expressed as a logical project. Each
  // resource type then resolves from its OWN axis in manifest/projects.yaml —
  // skills from `skills`, rules from `knowledge`, agents from `agents` — because
  // a project may declare different namespaces for each (issue #649). A missing
  // namespace only blocks a push that actually selects that type: the skills
  // axis resolves against the scan, because it also relocates modified skills
  // and the listing has to show where they go, but a failure there is held
  // until the selection proves a skill is going out.
  // Deliberately manifest-resolved, not the raw project id, so it agrees with
  // what pull syncs (issue #375 P2 lesson).
  // The manifest itself is read in `pushCore`, AFTER the team clone is pulled:
  // read here it would be the previous pull's copy, and a project whose
  // namespaces changed on the remote would place this run's new rules and
  // agents by the stale mapping (#649 review).
  if (options.project && options.role) {
    log.error('Use either --role or --project, not both.');
    process.exitCode = 2;

    return;
  }

  try {
    const configContent = await readFileSafe(path.join(localConfig.repo.localPath, 'teamai.yaml'));
    const rawConfig = z.looseObject({}).safeParse(configContent === null ? null : parseYaml(configContent));

    if (rawConfig.success && Object.prototype.hasOwnProperty.call(rawConfig.data, 'packages')) {
      const { loadPackageManifest } = await import('./pkg/manifest.js');
      await loadPackageManifest(localConfig.repo.localPath);
    }
  } catch (e) {
    log.error(`Cannot push invalid package declarations: ${e instanceof Error ? e.message : String(e)}`);
    process.exitCode = 1;

    return;
  }

  // Self mode: knowledge PRs must run in an isolated worktree so the
  // branch/commit/reset never touch the user's active tree. withKnowledgeWorktree
  // hands pushCore a config whose localPath is the worktree's .teamai.
  if (localConfig.repo.kind === 'self') {
    // Guard self machine-data writes against a concurrent P2 migration relocating
    // the same files. Contend on <getDataHome>/.sync-lock — the exact path
    // migrateSelfA1 takes (for a pre-migration self install that is
    // <repo>/.teamai/.sync-lock). Like git-mode push, error on contention rather
    // than silently skipping (that would drop the user's changes).
    // Under a dry run `acquireLock` reads the lock's state instead of creating
    // it (#866), so the preview contends on exactly what a real push would, and
    // leaves no partition directory behind.
    const selfSyncLock = path.join(getDataHome(localConfig), SYNC_LOCK_FILENAME);

    if (!(await acquireLock(selfSyncLock, { dryRun: options.dryRun }))) {
      log.error('Another teamai pull/push/migration is in progress for this project. Re-run once it finishes.');
      process.exitCode = 1;

      return;
    }

    try {
      await validateWorkflows(localConfig, !!options.dryRun);

      // Self-heal an older .teamai/.gitignore that still ignores `env` (pre-beta.5).
      // Run against the ACTIVE tree (original localConfig, projectRoot intact) BEFORE
      // swapping into the worktree, so the fixed .gitignore lets env changes surface.
      // A dry run skips it: it rewrites a tracked file in the user's active tree,
      // which outlives the preview (#866), and it is idempotent, so the next real
      // push performs it.
      if (!options.dryRun) {
        try {
          const { migrateSelfModeGitignore } = await import('./init.js');
          await migrateSelfModeGitignore(localConfig);
        } catch { /* best-effort */ }
      }

      // A dry run runs this too, and must: the worktree is not a side effect of
      // pushing, it is the only source of the CLEAN BASELINE self-mode scanners
      // compare the active tree against. `env.ts` diffs `projectRoot/.teamai`
      // against `repo.localPath`, and outside the worktree those are the same
      // path in self mode — so skipping it makes the preview silently
      // under-report every edit, rather than merely report it early (#866). It
      // is disposable: `withKnowledgeWorktree` removes it in a `finally`.
      const { withKnowledgeWorktree, EmptyRepoError } = await import('./utils/reports-branch.js');

      try {
        const pendingTeamConfig = await pendingSelfTeamConfig(localConfig);
        await withKnowledgeWorktree(localConfig, async (wtConfig) => {
          let carriedConfig = pendingTeamConfig;

          if (carriedConfig !== null) {
            const target = path.join(wtConfig.repo.localPath, 'teamai.yaml');
            // The edit is relative to the member's HEAD; the worktree holds
            // origin/<default>, which a teammate may have moved on since.
            carriedConfig = mergeTeamConfig(await committedSelfTeamConfig(localConfig), carriedConfig, await readFileSafe(target));
            await writeFile(target, carriedConfig);
          }

          await pushCore(wtConfig, teamConfig, options, carriedConfig, result);
        });
      } catch (e) {
        if (e instanceof EmptyRepoError) {
          log.error(e.message);
        } else {
          log.error(`Push failed: ${e instanceof Error ? e.message : String(e)}`);
        }

        process.exitCode = 1;
      }
    } finally {
      await releaseLock(selfSyncLock);
    }

    return;
  }

  // Guard the shared team clone: push resets to clean master, pulls, then
  // branches/commits/pushes on one clone shared by all worktrees of this repo.
  // A concurrent pull/push would corrupt it. Unlike pull, push must NOT silently
  // skip (that would drop the user's changes), so on contention we error out.
  const syncLock = path.join(getDataHome(localConfig), SYNC_LOCK_FILENAME);
  // Read-only acquisition under a dry run, exactly as the self-mode branch above.
  const locked = await acquireLock(syncLock, { dryRun: options.dryRun });

  if (!locked) {
    log.error('Another teamai pull/push is in progress for this project. Re-run once it finishes.');
    process.exitCode = 1;

    return;
  }

  try {
    await validateWorkflows(localConfig, !!options.dryRun);
    await pushCore(localConfig, teamConfig, options, null, result);
  } finally {
    await releaseLock(syncLock);
  }
}

/**
 * The `teamai.yaml` a self-mode push has to carry, or null when HEAD already
 * holds it. Read from the ACTIVE tree — the business repo is `businessRepoRoot`,
 * and the worktree the push swaps into is a detached checkout of the same
 * commits, so this is the one input `pushCore` cannot rediscover from the
 * worktree alone. Read-only, which is why the `--dry-run` path calls it too
 * (#866); writing it into the worktree stays with the real path.
 */
async function pendingSelfTeamConfig(localConfig: LocalConfig): Promise<string | null> {
  const businessRoot = localConfig.repo.businessRepoRoot ?? localConfig.projectRoot;
  const activeConfig = await readFileSafe(path.join(localConfig.repo.localPath, 'teamai.yaml'));

  if (activeConfig === null || !businessRoot) return null;
  const committed = await committedSelfTeamConfig(localConfig);

  return committed === null || committed.replace(/\r\n/g, '\n') !== activeConfig.replace(/\r\n/g, '\n') ? activeConfig : null;
}

/** The `teamai.yaml` committed at the business repo's HEAD, or null when HEAD has none. */
async function committedSelfTeamConfig(localConfig: LocalConfig): Promise<string | null> {
  const activeConfigPath = path.join(localConfig.repo.localPath, 'teamai.yaml');
  const businessRoot = localConfig.repo.businessRepoRoot ?? localConfig.projectRoot;

  if (!businessRoot) return null;
  const relativeConfigPath = path.relative(businessRoot, activeConfigPath).split(path.sep).join('/');
  const committed = await getFileContentAtRev(businessRoot, 'HEAD', relativeConfigPath);

  return committed === null ? null : committed.toString();
}

/**
 * An item whose push would overwrite (`placed` is its `relativePath`) or
 * delete `placed`, which is at `tip` on the default branch.
 */
type ReplacingItem = { item: ResourceItem; placed: string; tip: string };

type DefaultBranchChanges =
  | { history: 'complete'; untouched: ResourceItem[]; edited: ResourceItem[]; replacing: ReplacingItem[] }
  | { history: 'missing'; shallow: boolean; unclassified: ResourceItem[] };

/**
 * The self-mode push items sourced from `.teamai/` whose source, destination or
 * retired file the default branch changed since this checkout branched from it,
 * and which the checkout does not already hold at the branch's version:
 * `untouched` when the checkout still holds the version it branched from,
 * `edited` when it changed the file too, and independently `replacing` when the
 * push would delete a file the branch changed, or overwrite a placed file the
 * branch changed since this machine delivered it. Self-mode scans compare the checkout with the default
 * branch, so on a checkout behind it both read as this member's edit, and
 * pushing either reverts the other side. Without a common ancestor (a shallow
 * clone, or rewritten history), what differs from its own HEAD is
 * `unclassified`. A tool-directory copy is left alone: the pre-push sync can
 * move it to the default branch's version while `.teamai/` stays behind, so
 * where this checkout branched says nothing about it.
 */
async function itemsChangedOnDefaultBranch(
  localConfig: LocalConfig,
  memberRoot: string,
  items: readonly ResourceItem[],
): Promise<DefaultBranchChanges> {
  const teamDir = path.join(memberRoot, '.teamai');
  const teamFile = (relativePath: string): string => path.join(teamDir, ...relativePath.split('/'));
  const teamItems = items.filter((item) => path.resolve(item.sourcePath).startsWith(teamDir + path.sep));
  const git = createGit(memberRoot);

  const missing = async (unclassified: ResourceItem[]): Promise<DefaultBranchChanges> => ({
    history: 'missing',
    shallow: (await git.raw(['rev-parse', '--is-shallow-repository'])).trim() === 'true',
    unclassified,
  });

  const defaultTip = await getHeadCommit(localConfig.repo.businessRepoRoot ?? localConfig.repo.localPath);

  if (!defaultTip) return missing(teamItems);
  const branchedFrom = (await git.raw(['merge-base', 'HEAD', defaultTip]).catch(() => '')).trim();

  const raw = await git.raw([
    'diff', '--raw', '-z', '--no-renames', '--no-abbrev', '--relative', branchedFrom || 'HEAD', defaultTip, '--', '.teamai/',
  ]);

  const blobs = new Map<string, { atBase: string | null; atTip: string | null }>();
  const fields = raw.split('\0');
  const blobOrNull = (sha: string | undefined): string | null => (!sha || /^0+$/.test(sha) ? null : sha);

  for (let i = 0; i + 1 < fields.length; i += 2) {
    const [, , atBase, atTip] = fields[i].split(' ');
    blobs.set(path.join(memberRoot, ...fields[i + 1].split('/')), { atBase: blobOrNull(atBase), atTip: blobOrNull(atTip) });
  }

  const untouched: ResourceItem[] = [];
  const edited: ResourceItem[] = [];
  const replacing: ReplacingItem[] = [];

  for (const item of teamItems) {
    const deliveredBlob = deliveredBlobOf(item);
    // Where this checkout is in sync, the merge-base diff is empty: only the
    // delivered blob shows that a teammate changed the placed file since.
    const placed = supersededPathOf(item) ?? (deliveredBlob ? item.relativePath : undefined);

    const placedTip = placed && (deliveredBlob
      ? (await git.raw(['rev-parse', `${defaultTip}:.teamai/${placed}`]).catch(() => '')).trim()
      : blobs.get(teamFile(placed))?.atTip);

    if (placed && placedTip && placedTip !== deliveredBlob) replacing.push({ item, placed, tip: placedTip });

    if (item.type === 'skills') {
      const source = path.resolve(item.sourcePath);
      const destination = teamFile(item.relativePath);

      // A skill is copied as a directory, including references and deletions.
      // The scanner already leaves out an unchanged historical skill. Any
      // remaining edit must not replace an upstream file with its stale copy,
      // even when the member edited a different file in that directory.
      for (const [file, change] of blobs) {
        const root = [source, destination].find((dir) => file.startsWith(dir + path.sep));

        if (!root) continue;
        const memberBlob = await hashObject(memberRoot, path.join(source, path.relative(root, file)));

        if (change.atTip !== memberBlob) {
          edited.push(item);
          break;
        }
      }

      continue;
    }

    const changes = [...new Set([path.resolve(item.sourcePath), teamFile(item.relativePath)])]
      .flatMap((file) => blobs.get(file) ?? []);

    if (changes.length === 0) continue;
    const memberBlob = await hashObject(memberRoot, item.sourcePath);
    const behind = changes.filter((change) => change.atTip !== memberBlob);

    if (behind.length === 0) continue;
    (behind.every((change) => change.atBase === memberBlob) ? untouched : edited).push(item);
  }

  return branchedFrom
    ? { history: 'complete', untouched, edited, replacing }
    : missing([...new Set([...untouched, ...edited, ...replacing.map(({ item }) => item)])]);
}

/**
 * The `--carried <path>@<blob>` values as the placed file and the version of
 * it on the default branch each one lets this push replace. A value that names
 * no file in `replacing` is reported, exit 2, and nothing is returned.
 */
function carriedVersions(
  values: readonly string[],
  replacing: readonly ReplacingItem[],
): Pick<ReplacingItem, 'placed' | 'tip'>[] | undefined {
  const versions: Pick<ReplacingItem, 'placed' | 'tip'>[] = [];

  for (const value of values) {
    const [, placed, tip] = /^(?:\.teamai\/)?(.+)@([^@]+)$/.exec(value) ?? [];

    if (placed && tip && replacing.some((entry) => entry.placed === placed)) versions.push({ placed, tip });
    else log.error(`--carried ${value} names no placed agent file this push stops for. Nothing was pushed. Pass the <path>@<blob> value a push stop printed, or push without --carried.`);
  }

  if (versions.length === values.length) return versions;
  process.exitCode = 2;

  return undefined;
}

/**
 * Where the default branch moved under a self-mode checkout: the items to
 * leave out of the push (announced here), and a check that stops the push,
 * exit 2, when an item going out would overwrite or delete that branch's change.
 */
async function defaultBranchGuard(
  localConfig: LocalConfig,
  memberRoot: string,
  items: readonly ResourceItem[],
  carriedValues: readonly string[],
): Promise<{ leftOut: readonly ResourceItem[]; stops: (going: readonly ResourceItem[]) => Promise<boolean> }> {
  const changes = await itemsChangedOnDefaultBranch(localConfig, memberRoot, items);
  const sourceOf = (item: ResourceItem): string => path.relative(memberRoot, item.sourcePath).split(path.sep).join('/');

  const named = (list: readonly ResourceItem[]): string => list.map((item) => {
    const source = sourceOf(item);
    const destination = `.teamai/${item.relativePath}`;

    return source === destination ? source : `${source} (pushed to ${destination})`;
  }).join(', ');

  const leftOut = changes.history === 'complete' ? changes.untouched : [];

  if (leftOut.length > 0) {
    const defaultBranch = await getDefaultBranch(memberRoot);
    log.info(
      `Left out ${named(leftOut)}: changed on origin/${defaultBranch} since `
        + `this checkout branched from it, and not edited here. \`git pull origin ${defaultBranch}\` brings the change in.`,
    );
  }

  // Like the destination errors in pushCore, this stops the push only for an
  // item that is going out: a file left out by --skill, a filter or the
  // selection must not hold back the rest.
  const stops = async (going: readonly ResourceItem[]): Promise<boolean> => {
    const goingOut = (list: readonly ResourceItem[]): ResourceItem[] => list.filter((item) => going.includes(item));
    const replacingOut = changes.history === 'complete' ? changes.replacing.filter(({ item }) => going.includes(item)) : [];
    const carried = carriedVersions(carriedValues, replacingOut);

    if (!carried) return true;
    const edited = goingOut(changes.history === 'complete' ? changes.edited : changes.unclassified);

    // Pull never refreshes the member's root copy, so only the member can say
    // it carries the team's edit. --carried says it for the version a stop
    // printed; a later team edit stops the push again.
    const replacing = replacingOut.filter(({ placed, tip }) =>
      !carried.some((version) => version.placed === placed && version.tip === tip));

    if (edited.length === 0 && replacing.length === 0) return false;
    const defaultBranch = await getDefaultBranch(memberRoot);

    if (changes.history === 'missing') {
      log.error(changes.shallow
        ? `${named(edited)} differs from origin/${defaultBranch}, and this checkout lacks the history to tell `
          + 'whether that is your edit or a change on that branch, so pushing could overwrite a teammate\'s change. '
          + 'Nothing was pushed. Run `git fetch --unshallow origin`, then push again.'
        : `${named(edited)} differs from origin/${defaultBranch}, and this checkout shares no history with `
          + `origin/${defaultBranch} to tell whether that is your edit or a change on that branch, so pushing could `
          + 'overwrite a teammate\'s change. Nothing was pushed. '
          + `Merge or rebase onto origin/${defaultBranch}, then push again.`);
    }

    if (changes.history === 'complete' && edited.length > 0) {
      log.error(`${named(edited)} changed both here and on origin/${defaultBranch} since this checkout branched `
        + 'from it, so pushing would overwrite that change. Nothing was pushed. '
        + `Merge origin/${defaultBranch} (\`git pull origin ${defaultBranch}\`), resolve any conflict, then push again.`);
    }

    for (const { item, placed, tip } of replacing) {
      if (placed === item.relativePath) {
        log.error(`${named([item])} would overwrite .teamai/${placed}, which changed on origin/${defaultBranch} since this machine delivered it. Nothing was pushed. Run \`git pull origin ${defaultBranch}\`, carry that change into ${sourceOf(item)}, then run \`teamai push --carried .teamai/${placed}@${tip}\` with the other options you used. --carried accepts only this version of that file.`);
      } else {
        log.error(deliveredBlobOf(item)
          ? `${named([item])} would delete .teamai/${placed}, which changed on origin/${defaultBranch} since this machine delivered it. Nothing was pushed. Run \`git pull origin ${defaultBranch}\`, carry that change into ${sourceOf(item)}, then run \`teamai push --carried .teamai/${placed}@${tip}\` with the other options you used. --carried accepts only this version of that file.`
          : `${named([item])} would delete .teamai/${placed}, which changed on origin/${defaultBranch} since this checkout branched from it (this older placement has no recorded delivered blob). Nothing was pushed. Run \`git pull origin ${defaultBranch}\`, carry that change into ${sourceOf(item)}, then push again.`);
      }
    }

    process.exitCode = 2;

    return true;
  };

  return { leftOut, stops };
}

async function pushCore(
  localConfig: LocalConfig,
  teamConfig: TeamaiConfig,
  options: GlobalOptions & { all?: boolean; role?: string; project?: string; shared?: boolean; branch?: string; carried?: string[]; allowSecrets?: boolean },
  initialPendingTeamConfig: string | null = null,
  result?: { completed: boolean },
): Promise<void> {
  const selfMode = localConfig.repo.kind === 'self';

  // Pull latest default branch BEFORE scanning so detection runs against up-to-date repo.
  // The team repo may be in various broken states from previous failed pushes:
  //   - Unmerged (conflicted) files without MERGE_HEAD (incomplete merge)
  //   - Stuck on a stale push branch instead of master
  //   - Uncommitted changes (e.g. votes written by autoUpvote)
  // We reject dirty repos before pulling so no reset/clean operation can
  // silently discard the user's work.
  // In self mode the worktree is already a fresh detached checkout of
  // origin/<default>, so resetToCleanMaster/pullRepo (which assume a normal
  // clone on a branch) are neither needed nor safe — skip them.
  let pendingTeamConfig: string | null = initialPendingTeamConfig;
  // The env edits captured before the refresh below. Their only copy is the
  // clone's working tree, so every reset that can run before they are
  // committed must be followed by this restore (#881).
  // Bytes and permission bits: a hand edit need not be UTF-8, and git records
  // no mode for an untracked file (a new env/<role>/env.yaml), so clean -fd
  // plus a plain write would recreate a 0600 file under the umask.
  const pendingEnvFiles = new Map<string, { content: Buffer; mode: number }>();

  // The commit the env edits were made against; set just before the refresh.
  let envBaseHead: string | null = null;

  /** Write the captured env edits back; returns each one it could not, with the reason. */
  const restorePendingEnvFiles = async (): Promise<string[]> => {
    const lost: string[] = [];

    for (const [relativePath, snapshot] of pendingEnvFiles) {
      const { mode } = snapshot;
      let { content } = snapshot;
      const target = path.join(localConfig.repo.localPath, ...relativePath.split('/'));

      try {
        if (envBaseHead !== null && /\.ya?ml$/.test(relativePath)) {
          const base = await readFileAtRev(localConfig.repo.localPath, envBaseHead, relativePath);
          const current = await readFileAtRev(localConfig.repo.localPath, 'HEAD', relativePath);

          if ('absent' in current && 'text' in base) throw new Error('The updated branch deleted the file.');

          const baseText = 'text' in base ? base.text : null;

          if ('text' in current && current.text !== baseText) {
            content = Buffer.from(mergeEnvFile(baseText, content.toString(), current.text));
            pendingEnvFiles.set(relativePath, { content, mode });
          }
        }

        await writeFile(target, content);
        await chmod(target, mode);
      } catch (e) {
        lost.push(`${relativePath} (${e instanceof Error ? e.message : String(e)})`);
      }
    }

    return lost;
  };

  const reportLostEnvFiles = (lost: string[]): void => {
    log.error(
      `Could not put back ${lost.join(', ')} after resetting the team repo, so that env edit is no longer in `
      + 'the clone. Nothing more was pushed. Run `teamai env add` again for the variables it held, then push.',
    );
    process.exitCode = 1;
  };

  // Env files the refresh below could not put back; the push stops on any.
  let lostEnvFiles: string[] = [];
  // Set when the pull below failed: everything read from the clone after this
  // point is the previous pull's, manifests included.
  let teamRepoStale = false;

  if (!selfMode) {
    const pullSpin = (await spinner('Pulling latest changes...')).start();

    try {
      const repoPath = localConfig.repo.localPath;
      const git = createGit(repoPath);

      if (!(await isDedicatedRepoRoot(repoPath))) {
        // repoPath is not its own git root (e.g. a project-scope team repo dir with no
        // dedicated .git that resolves to the business repo). Every step below — reset
        // --hard, checkout, and pushRepoBranch — would act on the enclosing business
        // repo and wipe the user's working tree. Abort the whole push with a clear
        // message rather than silently doing nothing or damaging their repo.
        pullSpin.fail('Cannot push: team repo path is not a dedicated git root. '
          + 'Run `teamai init` to re-clone the team repo before pushing.');
        process.exitCode = 1;

        return;
      }

      const yamlPath = path.join(repoPath, 'teamai.yaml');
      const workingContent = await readFileSafe(yamlPath);

      // Nothing below writes before these reads finish, so they run together:
      const repoScan = Promise.all(
        PLACEABLE_TYPES.filter((t) => !LOCAL_TOOL_TYPES.has(t)).map((t) => getHandler(t).scanLocalForPush(teamConfig, localConfig)),
      );

      repoScan.catch(() => {});

      const [committed, status] = await Promise.all([
        workingContent === null ? null : getFileContentAtRev(repoPath, 'HEAD', 'teamai.yaml'),
        git.status(),
      ]);

      const originalConfig = committed?.toString() ?? null;
      const configBytesChanged = workingContent !== null && originalConfig !== workingContent;

      if (configBytesChanged && originalConfig?.replace(/\r\n/g, '\n') !== workingContent.replace(/\r\n/g, '\n')) {
        pendingTeamConfig = workingContent;
      }

      const modeChangedPaths = new Set<string>();

      if (configBytesChanged && await hasGitModeChange(git, 'teamai.yaml')) {
        modeChangedPaths.add('teamai.yaml');
      }

      // Capture what repo scans will push, to restore after the refresh
      // below as teamai.yaml is (#881). A mode change is not captured, so it
      // stays dirty and stops the push. So does any index state: the snapshot
      // holds only the working copy, and reset --hard would drop a staged,
      // conflicted, deleted or renamed entry.
      const indexedPaths = new Set(collectDirtyPaths({
        staged: status.staged,
        created: status.created,
        conflicted: status.conflicted,
        deleted: status.deleted,
        renamed: status.renamed,
      }));

      const scannedGroups = await repoScan;
      const cloneRoot = path.resolve(localConfig.repo.localPath);

      for (const item of scannedGroups.flat()) {
        if (indexedPaths.has(item.relativePath)) continue;

        // Only capture items whose source is the clone file at its relativePath
        // — the ones `resetToCleanMaster` can destroy. A project-local source
        // (a tool-format agent, rule or skill) is untouched by the refresh, and
        // restoring its bytes under `relativePath` would write tool-format
        // content over the clone's canonical file.
        if (path.resolve(item.sourcePath) !== path.resolve(cloneRoot, ...item.relativePath.split('/'))) continue;
        const snapshot = await readFileSnapshot(item.sourcePath);

        if (snapshot !== null && !await hasGitModeChange(git, item.relativePath)) {
          pendingEnvFiles.set(item.relativePath, snapshot);
        }
      }

      const unsafeDirtyPaths = collectUnsafeDirtyPaths(
        status,
        configBytesChanged && !indexedPaths.has('teamai.yaml') ? workingContent : pendingTeamConfig,
        modeChangedPaths,
        new Set(pendingEnvFiles.keys()),
      );

      if (unsafeDirtyPaths.length > 0) {
        pullSpin.fail(
          'Cannot push: the team repo has uncommitted changes. Commit or stash them first. '
          + `Paths: ${unsafeDirtyPaths.join(', ')}`,
        );
        process.exitCode = 1;

        return;
      }

      const originalHead = pendingTeamConfig !== null ? await git.revparse(['HEAD']) : null;

      if (pendingEnvFiles.size > 0) envBaseHead = await git.revparse(['HEAD']);

      try {
        await resetToCleanMaster(git, repoPath);
        await pullRepo(repoPath);

        if (originalHead !== null && pendingTeamConfig !== null) {
          try {
            const refreshed = await readFileAtRev(repoPath, 'HEAD', 'teamai.yaml');
            const refreshedConfig = 'text' in refreshed ? refreshed.text : null;
            pendingTeamConfig = mergeTeamConfig(originalConfig, pendingTeamConfig, refreshedConfig);
          } catch (error) {
            process.exitCode = 1;

            // Keep the edit on the commit it was made against so a retry sees the same change.
            if (status.current && (await git.revparse(['--abbrev-ref', 'HEAD'])) !== status.current) {
              await git.checkout([status.current]);
            } else {
              await git.reset(['--keep', originalHead]);
            }

            pullSpin.fail(`Cannot apply teamai.yaml to the updated default branch: ${error instanceof Error ? error.message : String(error)} Reapply the edit on the updated config before pushing.`);

            return;
          }
        }
      } finally {
        lostEnvFiles = await restorePendingEnvFiles();

        if (pendingTeamConfig !== null) await writeFile(yamlPath, pendingTeamConfig);

        if (lostEnvFiles.length > 0) reportLostEnvFiles(lostEnvFiles);
      }

      pullSpin.succeed('Up to date');
    } catch (e) {
      teamRepoStale = true;
      pullSpin.warn(`Pull failed: ${e instanceof Error ? e.message : String(e)}`);
    }

    if (lostEnvFiles.length > 0) return;
  }

  // Validate the refreshed checkout, not the stale local clone. A pull can
  // introduce an invalid catalog even when the pre-pull file was valid.
  const brokenCatalogs = await brokenTeamProfileFiles(localConfig.repo.localPath);

  if (brokenCatalogs.length > 0) {
    for (const reason of brokenCatalogs) log.error(`Cannot push with an invalid model catalog: ${reason}`);
    process.exitCode = 1;

    return;
  }

  // --project is a destination override expressed as a logical project. Each
  // resource type then resolves from its OWN axis in manifest/projects.yaml —
  // skills from `skills`, rules from `knowledge`, agents from `agents` — because
  // a project may declare different namespaces for each (issue #649). A missing
  // namespace only blocks a push that actually selects that type: the skills
  // axis resolves against the scan, because it also relocates modified skills
  // and the listing has to show where they go, but a failure there is held
  // until the selection proves a skill is going out.
  // Deliberately manifest-resolved, not the raw project id, so it agrees with
  // what pull syncs (issue #375 P2 lesson). Read from the clone the pull above
  // just refreshed (or the fresh worktree, in self mode), never from an earlier
  // state of it.
  let projectsManifest: ProjectsManifest | null = null;

  if (options.project) {
    // A warning is not enough here: with the clone unrefreshed, a namespace
    // the remote has changed would send this run's new rules and agents to
    // the members of the OLD one, and nothing later in the run can tell.
    if (teamRepoStale) {
      log.error(
        'Cannot resolve --project destinations: the team repo could not be refreshed, so '
        + 'manifest/projects.yaml may be stale. Fix the pull and retry, or name the namespace with --role <ns>.',
      );
      process.exitCode = 1;

      return;
    }

    const { loadProjectsManifest: loadProjectsManifestReimported, findProject, unknownProjectMessage } = await import('./projects.js');

    try {
      projectsManifest = await loadProjectsManifestReimported(localConfig.repo.localPath);
    } catch (e) {
      log.error(`Cannot resolve --project destinations: ${e instanceof Error ? e.message : String(e)}`);
      process.exitCode = 2;

      return;
    }

    if (!projectsManifest) {
      log.error('This team repo defines no projects (no manifest/projects.yaml).');
      process.exitCode = 2;

      return;
    }

    // The id is checked here, not with the namespaces: a typo must fail even on
    // a push where nothing needs placing, instead of being silently ignored.
    if (!findProject(projectsManifest, options.project)) {
      log.error(unknownProjectMessage(projectsManifest, options.project));
      process.exitCode = 2;

      return;
    }
  }

  // --role names a namespace directly, so check it against what the manifests
  // declare, as --project is: a namespace no role or project declares for a
  // type is one pull delivers to nobody.
  let roleNamespaces: NamespaceEntry[] | null = null;

  if (options.role) {
    try {
      const roles = await loadRolesManifest(localConfig.repo.localPath).catch((cause: unknown) => {
        if (cause instanceof RolesManifestNotFoundError) return null;
        throw cause;
      });

      const projects = await loadProjectsManifest(localConfig.repo.localPath);
      roleNamespaces = roles || projects
        ? [...roles ? roleNamespaceEntries(roles) : [], ...projects ? projectNamespaceEntries(projects) : []]
        : null;
    } catch (e) {
      log.error(`Cannot check where --role ${options.role} may place resources: ${e instanceof Error ? e.message : String(e)}`);
      process.exitCode = 2;

      return;
    }
  }

  // Every path below reads the active projects' namespaces: the skills scan to
  // tell this directory's team skills from another project's of the same name,
  // `--skill`, and the placement of a new rule, skill or agent. Without them
  // each could only guess from the role alone, so stop here once for all of
  // them. A flag names the destination instead.
  if (!options.role && !options.project && !options.shared) {
    const activeProjects = await resolveActiveProjectNamespaces(localConfig);

    if (!activeProjects.ok) {
      log.error(activeProjects.message);
      process.exitCode = 2;

      return;
    }
  }

  // Settle the placement records against the clone just pulled, BEFORE the
  // scan reads them: a placement whose PR has merged becomes a record, one
  // whose file the team deleted stops being one, and one shadowed by a new
  // shared-root file of the same name is withdrawn (#649 review). Not when the
  // clone is stale itself — a file missing from an unrefreshed tree proves nothing.
  // Not best-effort: the pre-push sync and the scan read the records back from
  // disk, so a record that could not be withdrawn (a shared-root file now
  // shadows it) would still redirect the author's root copy onto the
  // namespaced file and push that shared content over it (#649 review).
  if (!teamRepoStale) {
    try {
      const recordsState = await loadStateForScope(localConfig);

      if (await reconcilePlacementRecords(localConfig.repo.localPath, recordsState, undefined, () => deliversEveryNamespace(localConfig))) {
        await saveStateForScope(recordsState, localConfig);
      }
    } catch (e) {
      log.error(
        `Could not bring this machine's placement records up to date (${e instanceof Error ? e.message : String(e)}), `
        + 'so where your resources belong cannot be worked out safely. Nothing was pushed. '
        + 'Check that the teamai state file is writable, then retry.',
      );
      process.exitCode = 1;

      return;
    }
  }

  // Sync team repo updates to local tool directories before scanning.
  // This prevents files changed by teammates from being falsely flagged as "modified".
  let preSyncFailure: string | undefined;
  // A project checkout no pull has recorded (a new worktree, or one last
  // pulled by an older CLI): nothing says which revision it holds, and the
  // shared lastPullRev its sync falls back to may be another checkout's, or
  // cleared.
  let unrecordedCheckout = false;
  let placedRules: Record<string, string> | undefined;

  try {
    const state = await loadStateForScope(localConfig);
    // Compare with the revisions THIS checkout synced: state.json is shared by
    // every worktree, and a pull in another checkout moves the shared
    // lastPullRev past a copy this checkout still holds unedited (#812).
    const { resolveCheckoutBases, addPushBaseRev, userScopeRecord, deliveredHashes } = await import('./pull.js');
    const bases = await resolveCheckoutBases(localConfig, state);
    // What the sync writes is recorded as delivered, like a pull's writes, or
    // the next pull after a further team change keeps those copies (#822).
    const delivered = await deliveredHashes(localConfig, state);
    const deliveredBefore = JSON.stringify(delivered);
    unrecordedCheckout = bases.source === 'shared' && bases.unrecorded;
    placedRules = state.placedRules;

    try {
      // placedRules redirects a root-authored rule to the rules/<ns>/ file push
      // put it in, so a teammate's newer version syncs down instead of being
      // overwritten by the stale root copy the scan would otherwise call modified.
      await syncTeamUpdatesToLocal(teamConfig, localConfig, bases.revs, state.placedRules, delivered);
    } catch (e) {
      preSyncFailure = e instanceof Error ? e.message : String(e);
    }

    // The copies the sync wrote now match the refreshed team repo, so that
    // revision is a base of the next push, even when the sync stopped partway
    // (the copies it did not reach still match an older base) and even under
    // --dry-run (the sync has already written the files). The pull record's
    // `rev` stays, or the next pull would skip the docs and agents of this
    // revision. HOME gets a record here if it has none yet; an unrecorded
    // project checkout does not, as its fallback base may be another's.
    const recordsBase = bases.source === 'checkout' || localConfig.scope === 'user';

    const syncedRev = recordsBase && !teamRepoStale
      ? await getHeadCommit(localConfig.repo.localPath)
      : null;

    if (syncedRev) addPushBaseRev(bases.source === 'checkout' ? bases.record : await userScopeRecord(state), syncedRev);

    if (syncedRev || JSON.stringify(delivered) !== deliveredBefore) {
      try {
        await saveStateForScope(state, localConfig);
      } catch (e) {
        // The sync has already moved copies to this revision; without it on
        // record, the next push would read them as edits and send them back
        // over a teammate's later update.
        log.error(
          `Could not record the team revision this checkout's rules and skills were brought up to `
          + `(${e instanceof Error ? e.message : String(e)}). Nothing was pushed. `
          + 'Check that the teamai state file is writable, then retry.',
        );
        process.exitCode = 1;

        return;
      }
    }
  } catch (e) {
    preSyncFailure ??= e instanceof Error ? e.message : String(e);
  }

  if (preSyncFailure !== undefined) {
    log.warn(
      `Could not bring the team's latest rules and skills into this checkout before scanning (${preSyncFailure}). `
      + 'A resource a teammate updated may be listed as modified: deselect it, or run `teamai pull` and push again.',
    );
  }

  const spin = (await spinner('Scanning local resources...')).start();

  // In self mode the team knowledge dirs (.teamai/skills, .teamai/rules)
  // live inside the user's own repo, so people naturally add or edit skills there
  // directly (e.g. `cp my-skill .teamai/skills/`) instead of in an AI tool dir
  // like ~/.claude/skills. The default scanner only treats AI tool dirs as push
  // "sources", so a skill hand-placed under .teamai/skills would be invisible to
  // push ("No new or modified resources"). Add the ACTIVE tree's .teamai/{skills,
  // rules} as extra scan sources; they are diffed against the worktree checkout of
  // origin/<default> (localConfig.repo.localPath here), so already-committed
  // knowledge is skipped and only genuine additions/edits surface.
  //
  // Scan-only: we deliberately do NOT persist this into teamConfig.toolPaths — pull
  // and pre-push sync must never target .teamai/skills (that would copy knowledge
  // back onto itself). getHandler(type).scanLocalForPush reads toolPaths for the
  // source list only; pushItem writes via localConfig.repo.localPath, unaffected.
  const scanTeamConfig: TeamaiConfig = selfMode
    ? {
      ...teamConfig,
      toolPaths: {
        ...teamConfig.toolPaths,
        [SELF_KNOWLEDGE_SCAN_KEY]: { skills: '.teamai/skills', rules: '.teamai/rules' },
      },
    }
    : teamConfig;

  // Scan for pushable resources first, then resolve namespace for new skills only.
  // Skills already carry the destination scanLocalForPush decided: a modified
  // one its team skill's, a new one awaiting review its open PR's.
  const pushableTypes: ResourceType[] = [...PLACEABLE_TYPES];
  const fullScan: ResourceItem[] = [];

  // Agents are the one type whose SCAN needs the destination: it has to tell
  // "an edit of the team's copy" from "a new agent for this namespace", and an
  // explicit --role/--project is what answers that. Rules and skills are placed
  // after selection, so their scan needs nothing. An unsafe --role resolves to
  // no candidate here and is rejected with exit 2 before anything is pushed.
  let requestedAgentsNamespace: string | undefined = options.shared ? '' : undefined;
  let agentsDestinationError: string | undefined;

  const flaggedAgents = options.project && projectsManifest
    ? resolveProjectNamespace(projectsManifest, options.project, 'agents')
    : options.role
      ? resolveRoleNamespace(roleNamespaces, options.role, 'agents', await namespaceDirsOf(localConfig, 'agents'))
      : null;

  if (flaggedAgents?.ok) {
    requestedAgentsNamespace = flaggedAgents.namespace;
  } else if (flaggedAgents) {
    agentsDestinationError = flaggedAgents.message;
  }

  // The skills namespace the flags name: it picks among a name's several open PRs.
  let requestedSkillsNamespace: string | undefined;

  if (options.project && projectsManifest) {
    const resolved = resolveProjectNamespace(projectsManifest, options.project, 'skills');

    if (resolved.ok) requestedSkillsNamespace = resolved.namespace;
  } else {
    requestedSkillsNamespace = options.shared ? '' : options.role;
  }

  // Open PRs are proof of where a new skill goes, so the skills scan reads
  // them while it decides each copy's destination. Records whose branch is gone
  // are dropped first; the scan-presence rule needs the scan and runs after it.
  const pushState = await loadStateForScope(localConfig);
  const recordedPushes = pushState.pendingPushes ?? [];
  const openPushes = await dropClosedPendingPushes(localConfig.repo.localPath, recordedPushes);

  // The copy `--skill` names. The skills scan leaves its outcome to --skill below.
  const requestedSkill = options.skill ? resolveRequestedSkill(options.skill) : undefined;

  for (const type of pushableTypes) {
    const handler = getHandler(type);

    try {
      const items = await handler.scanLocalForPush(
        scanTeamConfig,
        localConfig,
        type === 'agents' ? { namespace: requestedAgentsNamespace }
          : type === 'skills'
            ? { pending: openPushes, namespace: requestedSkillsNamespace, requestedSkillPath: requestedSkill?.skillPath }
            : undefined,
      );

      fullScan.push(...items);
    } catch (e) {
      // The skills and agents scans read the roles manifest to learn this
      // member's namespaces, and one that cannot be read or parsed fails them
      // rather than guessing — `--role` cannot stand in, since the scan needs
      // the manifest to tell which namespaces are the member's. Report that
      // before anything is pushed instead of an uncaught stack trace.
      spin.stop();
      const error = e instanceof Error ? e : new Error(String(e));
      log.debug(error.stack ?? error.message);
      log.error(
        `Could not scan local ${type}: ${error.message.replace(/\.$/, '')}. Nothing was pushed. `
          + 'Fix the file the error names, then retry.',
      );
      process.exitCode = 2;

      return;
    }
  }

  // docs/, wiki/ and prompts/ allow ordinary nested shared content. Only a
  // first path segment declared by a role or project is a namespace, so
  // annotate those items before the placement filter decides whether they are
  // already scoped. A manifest that exists but cannot be read must stop the
  // push: every placement below would fall through to the shared root, the
  // widening #649 is about — and nobody asked for it.
  let resolvedNamespaces: Awaited<ReturnType<typeof resolveResourceNamespaces>> = null;

  try {
    resolvedNamespaces = await resolveResourceNamespaces(localConfig);
  } catch (e) {
    log.error(`${e instanceof Error ? e.message : String(e)}`);
    process.exitCode = 2;

    return;
  }

  if (resolvedNamespaces) {
    const declaredByType: Partial<Record<PlaceableType, string[]>> = {
      docs: [
        ...(resolvedNamespaces.activeNamespaces.docs ?? []),
        ...resolvedNamespaces.inactiveDocsNamespaces,
      ],
      wiki: [
        ...(resolvedNamespaces.activeNamespaces.wiki ?? []),
        ...resolvedNamespaces.inactiveWikiNamespaces,
      ],
      prompts: [
        ...(resolvedNamespaces.activeNamespaces.prompts ?? []),
        ...resolvedNamespaces.inactivePromptsNamespaces,
      ],
    };

    for (const item of fullScan) {
      if (!isPlaceableType(item.type) || !isNestedPlaceableType(item.type)) continue;
      item.namespace ??= declaredNamespaceFor(item, declaredByType[item.type] ?? []);
    }
  }

  await markScorerFolderFiles(fullScan);

  // A project that cannot answer for agents is reported below for an agent the
  // scan itself dropped — skipped as "no active source" with `needsDestination`
  // set. That one never reaches the listing, so deferring its error until the
  // selection proves it is going out means never raising it.
  //
  // A NEW agent is different: it is listed, so the user can deselect it, and
  // step 4 raises the same error if it stays selected. Failing for it here
  // blocked a rules-only push on an agent that was never going out (#649
  // review). An agent already in a namespace is modified in place and needs no
  // placement, so an empty agents axis is none of its business either.
  const skippedForWantOfDestination = (item: ResourceItem): boolean => item.type === 'agents'
    && 'needsDestination' in item && item.needsDestination === true;

  const folderRoots = [
    localConfig.repo.localPath,
    ...isSelfMode(localConfig) && localConfig.projectRoot ? [path.join(localConfig.projectRoot, '.teamai')] : [],
  ];

  // A rule, agent or scorer folder holds files, not resources of its type (#1787): one placed in it would be one of its files.
  const folderMarkers: Partial<Record<ResourceItem['type'], string>> = { rules: FOLDER_MARKERS.rules.marker, agents: FOLDER_MARKERS.agents.marker, scorers: FOLDER_MARKERS.scorers.marker };

  const holdingFolder = async (item: ResourceItem): Promise<{ readonly path: string; readonly marker: string } | undefined> => {
    const marker = folderMarkers[item.type];

    if (marker === undefined) return undefined;
    const parts = resourcePathOf(item).split('/');

    for (let depth = 2; depth < parts.length; depth++) {
      const dir = parts.slice(0, depth);

      for (const root of folderRoots) if (await holdsMarker(path.join(root, ...dir), marker)) return { path: `${dir.join('/')}/`, marker };
    }

    return undefined;
  };

  // Placement can move a new resource into a namespace that is such a folder:
  // refuse the push there rather than write into it.
  const placedInFolder = async (items: readonly ResourceItem[]): Promise<boolean> => {
    let refused = false;

    for (const item of items) {
      const folder = await holdingFolder(item);

      if (folder === undefined) continue;
      log.error(`[${item.type}] ${item.name} cannot be placed in ${item.relativePath}: ${folder.path} holds ${folder.marker}, so the file would be one of its files, not a resource of its own. Push it with --role <another namespace> or --shared.`);
      refused = true;
    }

    if (refused) process.exitCode = 2;

    return refused;
  };

  // Preserve blocked items in the full scan so their pending PR records survive.
  // Exclude them before selection and grouping: pushItem cannot write their paths.
  const listed = fullScan.filter((item: PushItem) => {
    if (item.skipReason) {
      log.warn(`[${item.type}] Skipped ${item.name}: ${item.skipReason}`);

      return false;
    }

    // A model alias kept its hand-edited model out (#830); the rest goes out.
    if (item.type === 'agents' && 'modelDrift' in item && Array.isArray(item.modelDrift)) {
      for (const drift of item.modelDrift) log.warn(`[agents] ${item.name}: ${drift} Its other edits are listed below.`);
    }

    return true;
  });

  const memberRoot = selfMode ? localConfig.projectRoot : undefined;

  const branchGuard = memberRoot
    ? await defaultBranchGuard(localConfig, memberRoot, listed, options.carried ?? [])
    : { leftOut: [], stops: async () => carriedVersions(options.carried ?? [], []) === undefined };

  const allItems = listed.filter((item) => !branchGuard.leftOut.includes(item));

  // Such an agent is skipped like any other, and a skipped agent does not
  // block the rest of the push: a stale copy of an agent from a dropped role
  // must not stop an unrelated rule going out (#649 review). The error is the
  // outcome only when nothing else is left, which is when the run would end
  // "No new or modified resources" on a flag it could not honour.
  if (agentsDestinationError && fullScan.some(skippedForWantOfDestination)) {
    if (allItems.length === 0) {
      log.error(agentsDestinationError);
      process.exitCode = 2;

      return;
    }

    log.warn(`${agentsDestinationError} The agents skipped above are left out; everything else in this push goes on.`);
  }

  // Keep the full scan before --skill/--role narrow allItems. prunePendingPushes
  // must see every pending resource that is still locally present, or narrowing to
  // one skill would drop the other skills' open-PR records and duplicate them next run.

  spin.stop();

  // ── Handle --skill parameter: filter to a single specific skill ──────
  if (requestedSkill) {
    // Messages name the path as given; the skill is the directory a symlink
    // points to, and is named after that directory. Validate that name: it
    // defends against path traversal, URL-encoded bypasses, and other illegal characters.
    const { requestedPath, skillPath } = requestedSkill;

    try {
      assertSafeResourceName(path.basename(skillPath));
    } catch (e) {
      console.error(`[push] Invalid --skill argument: ${e instanceof Error ? e.message : String(e)}`);
      process.exitCode = 2;

      return;
    }

    const { isCliOwnedSkillName } = await import('./cli-skill-names.js');
    const { generatedSkillAt } = await import('./workflow/discovery/generated-marker.js');
    const generated = await generatedSkillAt(skillPath);

    if (generated.kind === 'ours') {
      log.error(`${requestedPath} was generated by teamai pull from workflow ${generated.name} and is never pushed. Change the workflow instead; to keep your own copy, remove the teamai-generated metadata first.`);
      process.exitCode = 2;

      return;
    }

    if (isCliOwnedSkillName(path.basename(skillPath))) {
      log.error(`${requestedPath} is a skill the teamai CLI ships and is never pushed. Push your own skill under another name.`);
      process.exitCode = 2;

      return;
    }

    // The scan leaves a copy another source installation owns (or a name a source installed with no record) out of a
    // push; --skill refuses it too, with the same sentence, rather than force a push the scan would never propose
    // (#1880).
    let sourceRefusal: string | null = null;

    try {
      const { skillPushRefusal } = await import('./resources/skills.js');
      const { getSourcePushQuarantineNames, getSourcePathOwners } = await import('./source.js');

      const refusal = await skillPushRefusal(path.basename(skillPath), skillPath, {
        names: await getSourcePushQuarantineNames(localConfig),
        owners: await getSourcePathOwners(),
      });

      sourceRefusal = refusal === null ? null : refusal.message;
    } catch (error) {
      log.warn(`Skipping skill push because source ownership tracking could not be read safely: ${error instanceof Error ? error.message : String(error)}`);
      process.exitCode = 2;

      return;
    }

    if (sourceRefusal !== null) {
      log.error(sourceRefusal);
      process.exitCode = 2;

      return;
    }

    // Try to find matching skill from scan results first. --skill selects this
    // copy only: a same-named item from another tool cannot stand in for a
    // requested copy the scan skipped. One copy a workspace delivered for
    // several team skills is an item for each (#913).
    const matchedItems = allItems.filter((item) => item.type === 'skills' && resolveReal(item.sourcePath) === skillPath);
    let matchedItem: ResourceItem | undefined = matchedItems[0];

    // If not found in scan results, force-construct a ResourceItem from the
    // specified path. This handles cases where:
    //   - The skill exists in both a subdirectory (with modifications) and
    //     at the top level (pulled copy identical to team repo), causing the
    //     scanner to see the top-level copy first and skip the modified one.
    //   - The skill content is identical to team repo (no diff detected) but
    //     the user explicitly wants to push it anyway.
    if (!matchedItem) {
      if (await pathExists(skillPath) && await pathExists(path.join(skillPath, 'SKILL.md'))) {
        const skillName = path.basename(skillPath);

        // The destination the skills scan gives this copy (`resolveDestination`).
        // Where that is no single team skill, --skill asks for --role rather than guess.
        const { deliveredHashes } = await import('./pull.js');
        const { recordedSkillDir } = await import('./resources/delivered-copies.js');
        const { readTeamSkillIndex, resolveDestination, resolvePushSkillNamespaces } = await import('./resources/skills.js');
        const team = await readTeamSkillIndex(localConfig.repo.localPath, await resolvePushSkillNamespaces(localConfig));
        const delivered = await deliveredHashes(localConfig) ?? {};

        const destination = await resolveDestination({
          name: skillName,
          // Pull's record of this copy is under the path pull wrote, not under its real path.
          dest: recordedSkillDir(delivered, skillPath) ?? skillPath,
          team,
          delivered,
          pending: openPushes,
          repoPath: localConfig.repo.localPath,
          role: requestedSkillsNamespace,
        });

        const copies = team.allTeamSkills.get(skillName) ?? [];

        // Picked by name among several the scope is given (a namespace over the
        // shared root, the first namespace), which the scan accepts and --skill
        // does not. Every out-of-scope skill of the name is among `copies`.
        const pickedByName = destination.kind === 'team' && !destination.proven
          && copies.length - (team.blockedSkills.get(skillName)?.length ?? 0) > 1;

        if (destination.kind === 'ambiguousOpenPr' && !options.role && !options.project) {
          log.error(
            `[skills] Cannot tell which open PR ${requestedPath} belongs to: it is awaiting review at `
            + `${destination.records.map((r) => `${r.relativePath} (branch ${r.branch})`).join(' and ')}. `
            + 'Pass --role <ns> to name the namespace it goes to.',
          );
          process.exitCode = 2;

          return;
        }

        const unresolved = pickedByName || destination.kind === 'ambiguous' || destination.kind === 'outOfScope'
          || destination.kind === 'ambiguousOpenPr';

        if (unresolved && !options.role && !options.project) {
          log.error(
            `[skills] Cannot tell which team skill ${requestedPath} is: teamai has no record of delivering this copy from `
            + `${copies.map((copy) => path.relative(localConfig.repo.localPath, copy.dir).split(path.sep).join('/')).join(' or ')}. `
            + 'Pass --role <ns> to name the namespace it goes to.',
          );
          process.exitCode = 2;

          return;
        }

        // A copy holding a link of the member's is theirs, as pull keeps it and the scan refuses it; --skill must refuse
        // it too. A new skill of the member's still pushes, with the links left out (#993).
        if (destination.kind !== 'new') {
          const { membersLinkAt, describeMembersLink } = await import('./resources/delivered-copies.js');
          const link = await membersLinkAt(skillPath);

          if (link !== null) {
            log.error(describeMembersLink(link, `skills/${skillName}`));
            process.exitCode = 2;

            return;
          }
        }

        const proven = destination.kind === 'team' && destination.proven;
        const deliveryRecorded = proven || destination.kind === 'unproven';

        const status: 'new' | 'modified' = destination.kind === 'openPr' || destination.kind === 'new'
          || destination.kind === 'ambiguousOpenPr' ? 'new' : 'modified';

        const namespace = destination.kind === 'openPr' ? destination.namespace
          : destination.kind === 'team' && !unresolved ? destination.teamSkill.namespace
            : undefined;

        const pushInput: Parameters<typeof createSkillPushItem>[0] = {
          name: skillName,
          sourcePath: skillPath,
          status,
          namespace,
          teamSource: destination.kind === 'team' && !unresolved ? destination.teamSkill.dir : undefined,
          originCandidates: copies,
          repoPath: localConfig.repo.localPath,
        };

        if (proven) {
          pushInput.fromInactiveNamespace = true;
          pushInput.originProven = true;
        }

        if (deliveryRecorded) pushInput.deliveryRecorded = true;

        if (deliveryRecorded && !proven) pushInput.reportSourcePath = requestedPath;
        const constructed = createSkillPushItem(pushInput);

        if (!constructed) return;
        matchedItem = constructed;
        log.debug(`Force-pushing skill from explicit path: ${skillPath}`);
      } else {
        const skillNames = allItems
          .flatMap(i => (i.type === 'skills' ? [`  - ${i.name} (from: ${i.sourcePath})`] : []))
          .join('\n');

        log.error(`Skill not found at path: ${options.skill}`);

        if (skillNames) {
          console.log('');
          console.log('Available skills with changes:');
          console.log(skillNames);
        }

        process.exit(1);
      }
    }

    // Replace allItems with just this one skill
    allItems.length = 0;
    allItems.push(...matchedItems.length > 0 ? matchedItems : [matchedItem]);

    // A force-constructed matchedItem (scanner returned nothing for this skill
    // because its content matches the team repo) is absent from fullScan. Add it
    // so prunePendingPushes still sees this skill as locally present — otherwise
    // its own open-PR record is dropped and the next run opens a duplicate.
    if (!fullScan.some((i) => i.type === matchedItem!.type
      && resolveReal(i.sourcePath) === resolveReal(matchedItem!.sourcePath))) {
      fullScan.push(matchedItem);
    }
  }

  // ── Step 0: Cross-check against still-open push PRs ────────────────
  // Resources waiting in an unmerged PR are absent from the default branch, so
  // the scan above flags them as new every single time. Without this check each
  // run opens another duplicate PR.
  const pruned = await prunePendingPushes(
    localConfig.repo.localPath,
    openPushes,
    fullScan,
  );

  pushState.pendingPushes = pruned.pending;

  if (pruned.pending.length !== recordedPushes.length) {
    await saveStateForScope(pushState, localConfig);
  }

  const pendingPushes = pushState.pendingPushes;

  if (options.shared) {
    for (const item of allItems) {
      if (item.type !== 'skills' || item.status !== 'new') continue;
      item.namespace = undefined;
      item.relativePath = `skills/${item.name}`;
    }
  }

  // An explicit --role or --project is a destination override for every selected
  // skill, including modified ones. Keep relativePath aligned with pushItem's
  // destination so git stages the files that were actually copied (#331).
  // Rules and agents are deliberately NOT relocated here: pushItem writes rather
  // than moves, so moving one that already lives in a namespace would leave the
  // original behind (#654). They are placed in step 4, and only when new.
  let skillsDestination: string | undefined;
  // Held rather than reported: the skills axis resolves here so the listing can
  // show where a relocated skill goes, but a project that cannot answer for
  // skills must only stop the push if a skill is actually selected.
  let skillsDestinationError: string | undefined;

  if (options.role) {
    try {
      // --role now names a directory on every axis, so this message must not
      // claim the problem is with a skill.
      assertSafeResourceName(options.role);
    } catch (e) {
      log.error(`Invalid --role value "${options.role}": ${e instanceof Error ? e.message : String(e)}`);
      process.exitCode = 2;

      return;
    }

    const resolved = resolveRoleNamespace(roleNamespaces, options.role, 'skills', await namespaceDirsOf(localConfig, 'skills'));

    if (resolved.ok) {
      skillsDestination = resolved.namespace;
    } else {
      skillsDestinationError = resolved.message;
    }
  } else if (options.project && projectsManifest && allItems.some(isRelocatedByFlag)) {
    const resolved = resolveProjectNamespace(projectsManifest, options.project, 'skills');

    if (resolved.ok) {
      skillsDestination = resolved.namespace;
    } else {
      skillsDestinationError = resolved.message;
    }
  }

  if (skillsDestination) {
    try {
      for (const item of allItems) {
        if (item.type === 'skills') {
          assertSafeResourceName(item.name);
        }
      }
    } catch (e) {
      log.error(`Invalid skill name: ${e instanceof Error ? e.message : String(e)}`);
      process.exitCode = 2;

      return;
    }

    for (const item of allItems) {
      if (!isRelocatedByFlag(item)) continue;
      const placedAt = skillNamespacePath(skillsDestination, item.name);

      // Same rule as step 4: a MODIFIED skill is meant to land on its own
      // existing directory, a new one must never land on somebody else's.
      if (item.status === 'new' && await pathExists(path.join(localConfig.repo.localPath, placedAt))) {
        log.error(
          `[skills] ${item.name} cannot be placed: ${placedAt} already exists in the team repo, `
          + 'and this is a new skill, so pushing it there would overwrite that copy. '
          + 'Pull and edit the existing one, rename yours, or pass --role <ns> to choose another namespace.',
        );
        process.exitCode = 2;

        return;
      }

      item.namespace = skillsDestination;
      item.relativePath = placedAt;
    }
  }

  // A rule or agent awaiting review in a namespace whose name a shared-root
  // file now takes: the scan maps the author's root copy onto that shared file
  // and calls it modified. Pushing it would send the author's content over the
  // shared file while the namespaced change waits in review (#649 review). The
  // record is found by name: the copy and its placement share it, not a path.
  // The shared root owns the name in every tool dir, as reconcile already rules
  // for a record, so this copy is left out: the open PR stays as it is.
  for (let i = allItems.length - 1; i >= 0; i--) {
    const item = allItems[i];

    if (!item || (item.type !== 'rules' && item.type !== 'agents')) continue;

    if (item.status !== 'modified' || !isResourceAtSharedRoot(item)) continue;

    const awaiting = pendingPushes.flatMap((entry) => entry.items.map((recorded) => ({ entry, recorded })))
      .find(({ recorded }) => recorded.type === item.type && recorded.name === item.name
        && recordedNamespace(recorded) !== undefined);

    if (!awaiting) continue;
    log.warn(
      `[${item.type}] ${item.name}: ${item.relativePath} now exists at the shared root, so your local ${item.name} `
      + `follows that file and is left out of this push. ${awaiting.recorded.relativePath} stays as it is in `
      + `${awaiting.entry.prUrl ?? `branch ${awaiting.entry.branch}`}.`,
    );
    allItems.splice(i, 1);
  }

  // The flag places new resources only. An edit of a shared-root rule or agent
  // stays at the shared root, which reaches every member — say so rather than
  // let the flag look as if it had scoped it.
  if (options.role || options.project) {
    for (const item of allItems) {
      if ((item.type === 'rules' || item.type === 'agents') && item.status === 'modified' && isResourceAtSharedRoot(item)) {
        log.warn(
          `[${item.type}] ${item.name} is an edit of the shared-root ${item.relativePath}, which every member receives; `
          + `${options.role ? '--role' : '--project'} only places new resources, so it stays there.`,
        );
      }
    }
  }

  if (allItems.length === 0) {
    // Nothing goes out, so this rejects every --carried value.
    if (await branchGuard.stops(allItems)) return;

    // No resource changes, but the user may have edited teamai.yaml (sources /
    // publicSkills) via `teamai source add`. Push that config change on its own
    // rather than reporting "nothing to push".
    if (pendingTeamConfig !== null) {
      await pushTeamConfigOnly(localConfig, teamConfig, options, result);

      return;
    }

    log.info('No new or modified resources to push');

    return;
  }

  // In a checkout without a pull record, a team rule or skill listed as
  // modified may be an unedited copy the sync could not compare with the
  // revision it came from, and pushing it would send it back over a teammate's
  // update. A rule this machine placed is its author's own copy (#649).
  const unsureOfEdit = unrecordedCheckout
    ? allItems.filter((item) => item.status === 'modified' && (item.type === 'skills'
      || (item.type === 'rules' && placedResourcePath(placedRules, 'rules', item.name) === null)))
    : [];

  if (unsureOfEdit.length > 0) {
    log.error(
      'This checkout has no pull record yet, so a teammate\'s update cannot be told from your edit '
      + `(${unsureOfEdit.map((item) => `[${item.type}] ${item.name}`).join(', ')}). `
      + 'Nothing was pushed. `teamai pull` replaces these files: if you edited them, copy them somewhere '
      + 'safe first, then run `teamai pull` here, put your edits back, and push again.',
    );
    process.exitCode = 1;

    return;
  }

  // An open PR is matched by destination, or by name for a new resource
  // (`isRecordedItem`). A pending entry that put a new resource somewhere other
  // than where this push sends it is a different resource: reusing its branch would force-push this content into
  // that PR and move it to the wrong namespace (#649 review). Where this push
  // sends it is the namespace the user NAMED, or else the path it was scanned
  // with, such as a kept skill's inactive namespace (#1020).
  const requestedNamespaceFor = (type: PlaceableType): string | undefined => {
    if (options.shared) return '';

    if (options.role) return options.role;

    if (!options.project || !projectsManifest) return undefined;
    const resolved = resolveProjectNamespace(projectsManifest, options.project, type);

    return resolved.ok ? resolved.namespace : undefined;
  };

  // Only what the flag actually MOVES can conflict with it: every selected
  // skill (the override above), and a rule or agent only while it is new and at
  // the shared root (step 4). Anything else keeps the path it was scanned with,
  // so an open PR recording that path is still the right one to update, and
  // treating it as a conflict opened a second PR on the same file (#649 review).
  const movedByFlag = (item: ResourceItem): boolean => options.shared
    ? item.status === 'new' && isResourceAtSharedRoot(item)
    : isRelocatedByFlag(item) || (item.status === 'new' && !item.namespace && isResourceAtSharedRoot(item));

  const conflictsWithRequest = (
    recorded: PendingPushItem,
  ): boolean => {
    const { type } = recorded;

    if (!isPlaceableType(type)) return false;
    const scanned = allItems.find((item) => isRecordedItem(recorded, item));

    if (!scanned) return false;

    if (!movedByFlag(scanned)) {
      // A new resource still at the shared root is placed later and takes the
      // PR's recorded destination; anything else already has its own.
      if (scanned.status === 'new' && isResourceAtSharedRoot(scanned)) return false;

      return path.posix.dirname(scanned.relativePath) !== path.posix.dirname(recorded.relativePath);
    }

    // The path, not the field: a scan can record an item whose destination is
    // namespaced while leaving `namespace` unset, and trusting the field let
    // those entries slip past the check and be force-pushed into (#649 review).
    // A recorded path with no namespace is the shared root — as much a
    // destination as any namespace. Letting it through would reuse that PR's
    // branch and rebuild it with the namespaced path, moving a review the
    // user did not name from "everyone" to one namespace (#649 review).
    const requested = requestedNamespaceFor(type);

    return requested !== undefined && requested !== (recordedResourceNamespace(recorded, scanned) ?? '');
  };

  const reusablePending = pendingPushes.filter((entry) => {
    const conflicting = entry.items.filter(conflictsWithRequest);

    if (conflicting.length === 0) return true;

    // Neither silent answer is safe: honouring the PR ignores the flag the user
    // typed, and reusing the branch force-pushes this content into a review it
    // may have nothing to do with. Say what is happening and open a new PR.
    for (const recorded of conflicting) {
      log.warn(
        `[${recorded.type}] ${recorded.name} is awaiting review at ${recorded.relativePath} `
        + `(${entry.prUrl ?? entry.branch}). This push sends it to a different namespace, so it goes to a `
        + 'separate PR and that one is left untouched.',
      );
    }

    return false;
  });

  await warnKeptCopiesTheTeamChanged(allItems, scanTeamConfig, localConfig);

  // ── Step 1: Display ALL scanned items with numbers ─────────────────
  console.log('');
  console.log(`Found ${allItems.length} resource(s) to push:`);
  console.log('');
  const pendingIndices = new Set<number>();

  for (let i = 0; i < allItems.length; i++) {
    const item = allItems[i];
    const statusLabel = item.status === 'modified' ? ' (modified)' : ' (new)';
    const num = `${i + 1}.`.padStart(4);
    console.log(`  ${num} [${item.type}] ${item.name}${statusLabel}`);
    console.log(`       from: ${item.sourcePath}`);

    // Show the destination whenever it is already namespaced — which one it is
    // decides who receives the resource, so it is not obvious from the name.
    if (!isResourceAtSharedRoot(item)) {
      console.log(`       to:   ${item.relativePath}`);
    }

    // Only a PR this push would update: a conflicting one was reported above.
    const openPrs = findPendingForItem(reusablePending, item);

    if (openPrs.length > 0) {
      pendingIndices.add(i);

      for (const entry of openPrs) {
        console.log(`       awaiting review: ${entry.prUrl ?? `branch ${entry.branch}`}`);
      }
    }
  }

  console.log('');

  if (pendingIndices.size > 0) {
    log.info(
      `${pendingIndices.size} resource(s) already belong to an open PR. Keeping them selected updates `
      + 'that PR instead of opening a duplicate; deselect them to leave it untouched.',
    );
    console.log('');
  }

  // ── Step 2: Dry run resolves placement, then exits ──────────────
  // Everything is treated as selected, so the run reports the destination of
  // every new resource and fails on a project axis that cannot answer. Exiting
  // before this would let a dry run call a push viable that the real command
  // refuses — and say nothing about who the new resources reach.
  if (options.dryRun) {
    if (await branchGuard.stops(allItems)) return;
    // Same two steps, same order as a real run: an open PR's recorded
    // destination first, then placement for whatever is still at the root.
    const settled = reuseRecordedDestinations(planPushGroups(allItems, reusablePending));

    const placed = await placeNewResources({
      items: allItems, options, localConfig, projectsManifest, roleNamespaces, skillsDestinationError, teamRepoStale, settled,
    });

    if (!placed || await placedInFolder(allItems)) return;
    log.info('Dry run — no changes made');

    return;
  }

  // ── Step 3: Item selection (replaces old Y/n confirmation) ─────────
  let selectedItems: ResourceItem[];

  if (options.all || options.silent) {
    selectedItems = [...allItems];
  } else {
    const selectionPrompt = allItems.length === 1
      ? 'Push this resource? [1/all/none] (default: all): '
      : `Select items to push [1-${allItems.length}, or "all"] (default: all): `;

    const indices = await askSelection(selectionPrompt, allItems.length, true);

    if (!indices || indices.length === 0) {
      log.info('Cancelled');

      return;
    }

    selectedItems = indices.map((i) => allItems[i]);
  }

  if (selectsPartOfScorerFolder(allItems, selectedItems)) return;

  if (await branchGuard.stops(selectedItems)) return;

  // ── Step 3b: Split the selection into per-PR groups ────────────────
  // Resources that belong to an open PR are pushed by force-pushing that PR's
  // branch, which updates it in place; everything else goes into a new PR. Both
  // can happen in one run, so editing a resource under review updates its PR
  // without dragging unrelated resources into that review.
  const groups = planPushGroups(selectedItems, reusablePending);
  const settled = reuseRecordedDestinations(groups);

  // The conflicting entries dropped above are deliberately not reused, so they
  // are not "partly selected" either — warning about them would contradict the
  // warning already given.
  for (const entry of partiallySelectedEntries(selectedItems, reusablePending)) {
    log.warn(
      `Only part of ${entry.prUrl ?? entry.branch} is selected, so the selected resources go into a `
      + 'new PR and will exist in both. Select all of its resources to update it in place instead.',
    );
  }

  // #2023: where the pending team config's bytes sit in the clone — the yaml
  // may also be rewritten by the refresh below, so resolve it at screening time.
  const teamYamlPath = path.join(localConfig.repo.localPath, 'teamai.yaml');

  // #2023: screen the whole selection before any group is processed — a
  // refusal must stop every group, not just the one carrying the secret (an
  // earlier group may already have updated its open PR otherwise). The team
  // config rides along with the first group, so its bytes are screened too:
  // `teamai.yaml` reaches the same remote and the same every-member pull.
  // Precise shapes refuse (exit 1 — a refusal that exits 0 is the bug #2040
  // fixed for `source`); loose `key=value` pairs and environment values warn,
  // because honest docs hit them too and a screen that blocks those gets
  // disabled. --allow-secrets pushes past the refusals knowingly; the report
  // prints either way, and the scan always runs to the end (the verdict uses
  // the complete counts, the report is capped per tier for readability).
  const screenItems: Array<Parameters<typeof screenPushItems>[0][number]> = [...selectedItems];

  if (pendingTeamConfig !== null) {
    screenItems.push({ type: 'teamai.yaml', relativePath: 'teamai.yaml', sourcePath: teamYamlPath });
  }

  const screen = await screenPushItems(screenItems, collectEnvSecrets());

  if (screen.hits.length > 0) {
    for (const { line, tier } of formatSecretHits(screen.hits)) {
      if (tier === 'refuse') log.error(line);
      else log.warn(line);
    }

    if (screen.refusalCount > screen.hits.filter((hit) => hit.tier === 'refuse').length
      || screen.warnCount > screen.hits.filter((hit) => hit.tier === 'warn').length) {
      log.warn(`  …report capped at ${MAX_REPORTED_FILES} files per tier; the scan itself ran to the end`);
    }
  }

  if (screen.refusalCount > 0 && options.allowSecrets !== true) {
    log.error(`Refused: ${screen.refusalCount} file(s) matched secret shapes.`);
    log.error('Push refused: scrub the files above, or re-run with --allow-secrets to push them anyway.');
    process.exitCode = 1;

    return;
  }

  if (screen.refusalCount > 0) log.warn('--allow-secrets: pushing the refused files anyway.');

  // ── Step 4: Place NEW root-level resources in a namespace (after selection) ─
  if (!await placeNewResources({
    items: selectedItems, options, localConfig, projectsManifest, roleNamespaces, skillsDestinationError, teamRepoStale, settled,
  }) || await placedInFolder(selectedItems)) return;

  // ── Step 5: Push each group — one branch/PR per group ──────────────
  // Config edits ride along with the first group normally. With --branch, an
  // existing-PR group must not receive the config because the explicit branch
  // is intended for the new group. If there is no new group, use groups.length
  // as a sentinel and push the config separately after all reuse groups finish.
  const newGroupIndex = options.branch
    ? groups.findIndex((group) => !group.reuse)
    : -1;

  const configGroupIndex = pendingTeamConfig === null
    ? -1
    : options.branch
      ? (newGroupIndex >= 0 ? newGroupIndex : groups.length)
      : 0;

  // Track the outcome across groups: a run counts as completed only if at least
  // one group actually pushed AND no group's PR creation failed (#702 follow-up).
  let anyPushed = false;
  let anyPrFailed = false;

  for (const [groupIndex, group] of groups.entries()) {
    const outcome = await pushGroup({
      group,
      teamConfig,
      localConfig,
      pushState,
      includeTeamConfig: groupIndex === configGroupIndex,
      branch: options.branch,
    });

    // A failure can leave the clone on the group's local branch, where an
    // unpushed commit holds the config and env edits: go back to the default
    // branch first, where the next run finds them again.
    const configPending = pendingTeamConfig !== null && groupIndex <= configGroupIndex;

    if (outcome === 'failed' && (configPending || pendingEnvFiles.size > 0)) {
      await checkoutMaster(localConfig.repo.localPath);
    }

    // A preceding reuse group may take the metadata-only path in
    // pushRepoBranch(), which resets and cleans the clone. Re-apply the
    // captured config before the new explicit-branch group runs, or that
    // cleanup would silently discard the user's edit (#800). The same goes
    // for the config group itself when it failed.
    if (pendingTeamConfig !== null && configPending && (groupIndex < configGroupIndex || outcome === 'failed')) {
      await writeFile(path.join(localConfig.repo.localPath, 'teamai.yaml'), pendingTeamConfig);
    }

    // A group that pushed a branch carries its own env files, so those are no
    // longer pending. Any group may have reset and cleaned the clone on the way
    // out (the rollback, or pushRepoBranch's no-change path, which a reuse group
    // retrying its PR also takes before it reports pushed), so the rest go back
    // whatever the outcome; rewriting a file still in place changes nothing.
    if (outcome === 'pushed' || outcome === 'pr-failed') {
      for (const item of group.items) {
        // The snapshot was keyed by the pre-placement path; placement rewrote
        // item.relativePath to the namespaced destination, so look up both.
        pendingEnvFiles.delete(item.relativePath);
        const pushed: PushItem = item;
        const prePath = pushed.prePlacementPath;

        if (prePath) pendingEnvFiles.delete(prePath);
      }
    }

    const lost = await restorePendingEnvFiles();

    if (outcome === 'failed' || lost.length > 0) {
      // The branch/PR for earlier groups is already on the remote, so their
      // records must survive this failure or the next run would duplicate them.
      await saveStateForScope(pushState, localConfig);

      if (lost.length > 0) reportLostEnvFiles(lost);
      process.exitCode = 1;

      return;
    }

    // Where this group's placed resources went travels on its pending entry
    // (`toPendingItems`), written by `pushGroup` when the branch reaches the
    // remote; it becomes a record once the file lands on the default branch
    // (`reconcilePlacementRecords`).
    if (outcome === 'pushed') anyPushed = true;

    if (outcome === 'pr-failed') anyPrFailed = true;
  }

  // Update state (pushState already carries the pendingPushes records above)
  const state = pushState;
  state.lastPush = new Date().toISOString();

  for (const item of selectedItems) {
    if (item.type === 'skills' && !state.pushedSkills.includes(item.name)) {
      state.pushedSkills.push(item.name);
    }

    if (item.type === 'rules' && !state.pushedRules.includes(item.name)) {
      state.pushedRules.push(item.name);
    }

    // A root-level local rule that landed under rules/<ns>/ is still authored
    // at the tool's rules root, so the scanner needs this record to recognise
    // it next time (RulesHandler.scanLocalForPush). A rule the scanner already
    // found in a subdirectory carries the namespace in its name and needs none.
    if (item.type === 'env' && !state.pushedEnvVars.includes(item.name)) {
      state.pushedEnvVars.push(item.name);
    }
  }

  await saveStateForScope(state, localConfig);

  // When every selected resource reuses an existing PR, --branch still names a
  // real destination for the pending config edit. The reuse groups have already
  // been saved above, so now push teamai.yaml alone on that explicit branch.
  // Do not report completion if an earlier reuse PR creation failed.
  if (pendingTeamConfig !== null && options.branch && newGroupIndex < 0) {
    await pushTeamConfigOnly(
      localConfig,
      teamConfig,
      options,
      anyPrFailed ? undefined : result,
    );
    // Its no-change path resets the clone too, and it commits teamai.yaml only.
    const lost = await restorePendingEnvFiles();

    if (lost.length > 0) reportLostEnvFiles(lost);

    return;
  }

  // A real push completed only when a group actually pushed and no PR creation
  // failed. Not set on dry-run/cancel (return earlier), a no-change run (every
  // group 'nochange' → anyPushed stays false), or a PR-creation failure
  // (anyPrFailed) — so the caller does not fire a misleading webhook (#702 follow-up).
  if (result && anyPushed && !anyPrFailed) result.completed = true;
}

/**
 * Push a teamai.yaml-only change (e.g. from `teamai source add`) to the team repo
 * via a PR. Called when the user edited config but changed no resources, so the
 * normal resource-push path would exit with "No new or modified resources".
 *
 * Precondition: the working-tree teamai.yaml already carries the user's edits
 * (restored after pull in pushCore) and the repo is a dedicated git root.
 */
async function pushTeamConfigOnly(
  localConfig: LocalConfig,
  teamConfig: TeamaiConfig,
  options: GlobalOptions & { branch?: string; allowSecrets?: boolean },
  result?: { completed: boolean },
): Promise<void> {
  console.log('');
  console.log('Found team config change to push:');
  console.log('  - teamai.yaml');
  console.log('');

  if (options.dryRun) {
    log.info('Dry run — no changes made');

    return;
  }

  // #2023: a config-only push never goes through the selection screen, so the
  // config bytes are screened here — same tiers, same --allow-secrets escape.
  const screen = await screenPushItems(
    [{ type: 'teamai.yaml', relativePath: 'teamai.yaml', sourcePath: path.join(localConfig.repo.localPath, 'teamai.yaml') }],
    collectEnvSecrets(),
  );

  if (screen.hits.length > 0) {
    for (const { line, tier } of formatSecretHits(screen.hits)) {
      if (tier === 'refuse') log.error(line);
      else log.warn(line);
    }
  }

  if (screen.refusalCount > 0 && options.allowSecrets !== true) {
    (await spinner('Pushing team config...')).fail(`Refused: ${screen.refusalCount} file(s) matched secret shapes.`);
    log.error('Push refused: scrub the files above, or re-run with --allow-secrets to push them anyway.');
    process.exitCode = 1;

    return;
  }

  if (screen.refusalCount > 0) log.warn('--allow-secrets: pushing the refused files anyway.');

  const pushSpin = (await spinner('Pushing team config...')).start();
  const branchName = options.branch ?? await unusedBranchName(localConfig.repo.localPath, localConfig.username);
  const commitMsg = `[teamai] Update team config from ${localConfig.username}`;
  const pushOptions = options.branch ? { explicitBranch: true } : undefined;

  try {
    // The config edit is already in the working tree; preparation carries it
    // across the checkout to an existing destination.
    if (options.branch) await prepareExplicitBranch(localConfig.repo.localPath, branchName);

    const hasChanges = await pushRepoBranch(
      localConfig.repo.localPath,
      commitMsg,
      ['teamai.yaml'],
      branchName,
      pushOptions,
    );

    if (!hasChanges) {
      pushSpin.succeed('No changes to push (config already up to date)');

      return;
    }

    pushSpin.succeed(`Pushed branch ${branchName}`);

    const prUrl = await createPrWithFallback(
      teamConfig,
      localConfig,
      branchName,
      commitMsg,
      'Updated team config (teamai.yaml)',
      { reuseExisting: options.branch !== undefined },
    );

    if (!prUrl) {
      process.exitCode = 1;
    } else if (result) {
      // A real config PR was pushed. Not set on dry-run or no-change (both
      // return earlier) or on PR-creation failure (#702 follow-up).
      result.completed = true;
    }

    await checkoutMaster(localConfig.repo.localPath);
  } catch (e) {
    pushSpin.fail(`Push failed: ${e instanceof Error ? e.message : String(e)}`);

    // pushRepoBranch may have left the repo on the push branch (e.g. it threw
    // mid-push after creating the local branch). Switch back to the default
    // branch so the next `teamai push` starts clean instead of stranded there.
    try {
      await checkoutMaster(localConfig.repo.localPath);
    } catch (cleanupErr) {
      log.debug(`Could not switch back to default branch: ${cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr)}`);
    }

    process.exitCode = 1;

    return;
  }
}

