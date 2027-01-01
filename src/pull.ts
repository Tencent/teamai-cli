import { hookToolPathsForConfig, parseUserStats } from './types.js';
import os from 'node:os';
import path from 'node:path';
import { realpath, stat } from 'node:fs/promises';
import { readRegularFile } from '@teamai/shared/regular-file';
import { isDeepStrictEqual } from 'node:util';
import { parseMatter } from './utils/frontmatter.js';
import { z } from 'zod';
import {
  buildRolePullContext, collectClaudemdFiles, describeDeliveryConflict, indexedRuleFiles,
  indexedSkills, resolveDesiredAgents, resolveDesiredRules, resolveDesiredSkills, type RolePullContext, type ShadowedSkill,
} from './resources/desired.js';
import type { IndexedSkills, UnreadableFile } from './utils/search-index.js';
import { detectProjectConfig, describeUnreadableConfig, loadLocalConfigForScope, loadTeamConfig, loadStateForScope, refreshRoleAssignment, saveStateForScope, saveLocalConfigForScope } from './config.js';
import { getHeadRev, getHeadCommit, createGit, getDefaultBranch, completeWorktreeList, gitCommonDir, isLiveCheckout, isLiveProjectCheckout, listWorktrees, resolveAnchors } from './utils/git.js';
import { publishQueuedLearnings } from './utils/learnings-publish.js';
import { pendingLearningsDir } from './utils/pending-learnings.js';
import { indexableLearningsRoots } from './utils/learnings-roots.js';
import { log, spinner } from '@teamai/shared/log';
import { resolveRunMode } from './launch-context.js';
import { askQuestion, closePrompt, isInteractive } from './utils/prompt.js';
import { DetachedRecoveryError, transitionTeamRepo, teamRefBlocker, teamRefNotice, removedTeamResources, type RemovedTeamResources } from './team-ref.js';
import { pathExists, readJson, writeJson, listFiles, listDirs, listFilesRecursive, readFileSafe, hasVcsMetadataRecursive } from './utils/fs.js';
import { reconcilePlacementRecords } from './utils/pending-push.js';
import {
  applyInstructionPlan, channelReadiness, holdsInstructionBlocks, hookLimitProblem, instructionHookChannelInstallable, instructionHookText,
  planInstructionFiles, registerOpencodeContext, resolveInstructionTargets, retiredFilesOfReached, type InstructionBlocks, type InstructionTarget,
} from './instruction-targets.js';
import { syncCommands } from './resources/commands.js';
import { getHandler, EnvHandler } from './resources/index.js';
import { removedAgentOrigin, reportHeldAgents, updateJoycodeAgentIndex, type RedeployedCopy } from './resources/agents.js';
import { ruleOrigin, rulesReceivingTools } from './resources/rules.js';
import {
  deliveredDocFiles, describeLinkedDocsRoot, isLinkedDocsRoot, isTeamDocsDirectory, keepDocsSearchWhitelist, listStaleDocDirectories, membersDocs,
  resolveDesiredDocs, resolveDocsDestination,
} from './resources/docs.js';
import { isSafeTombstoneName, ResourceHandler } from './resources/base.js';
import { codexSkillsSplit, mayDeleteSkillCopy, readsCodexSharedSkills, skillOrigin } from './resources/skills.js';
import { TeamSkillSource } from './resources/team-skill-source.js';
import { installOf, locate, locatingOnce, ownOf, SHARED_AGENT_SKILLS_PATH, toolPathUnder, writable, writesOf, type Install } from './locate.js';
import { isWithin } from './utils/agent-path.js';
import { describeToolHomeChange, recordToolHomes } from './tool-home-record.js';
import { describeInvalidToolHomes, realHost } from './tool-home.js';
import { baseToolOf, folderReachOf } from './tool-registry.js';
import { askingOnce } from './tool-instances.js';
import { placesOf, placesRecordOf, placesUnmoved, recordPlaces, type PlacesRecord, type SessionToolHomes } from './resources/places.js';
import { flatStemsOfRemoved, ruleFileExtensionForTool, ruleFormatForTool, ruleStemsForTool } from './resources/rule-format.js';
import { AGENT_FILE_EXTENSIONS } from './resources/agent-format.js';
import {
  blockingEntries, deliveredSkillFiles, describeMembersDirLeft, removeDelivered, holdsNonRegular, judgeCopy, judgeRemoval, keepsTrackedCopy, notTeamaisReason, openLedger, recordedUnder, reportKept,
  type DeliveredHashes, type DeliveryLedger,
} from './resources/delivered-copies.js';
import { BUILTIN_SKILL_NAMES } from './cli-skill-names.js';
import type { AgentModelRecords, CodexBuildSkew, CopyOrigin, GlobalOptions, ResourceType, ResourceItem, TeamaiConfig, LocalConfig, State } from './types.js';
import {
  getUserLearningsDir,
  TEAMAI_CULTURE_START,
  TEAMAI_CULTURE_END,
  TEAMAI_CLAUDEMD_START,
  TEAMAI_CLAUDEMD_END,
  TEAMAI_RECALL_RULES_START,
  TEAMAI_RECALL_RULES_END,
  CultureFrontmatterSchema,
  resolveBaseDir,
  resolveHookScope,
  getDataHome,
  getTeamaiHomeDir,
  getProjectSearchIndexPath,
  isRecallEnabled,
  isUsageReportEnabled,
  resolveGitExclude,
  isAgentExcluded,
  scopedToolPaths,
  SYNC_LOCK_FILENAME,
  usesBranchWorktree,
  managedMcpWorkspaceId,
  SOURCE_PULL_TTL_MS,
  installScopeName,
  DeliverySelectionSchema,
  type DeliverySelection,
} from './types.js';
import type { CultureFrontmatter } from './types.js';
import { deliversEveryNamespace, usesMemberFilters } from './resource-namespaces.js';
import { reportEntryResolution } from './namespaced-entries.js';
import { resetWarnOnce, warnOnce } from './utils/warn-once.js';
import { describeNoLongerTeamaiOnly, describeUnknownTracking, judgeTeamaiOnlyFiles, keptOutByMcpExclude, type SharedFileJudgement } from './teamai-only-files.js';
import { GitContext, realFilePath } from './git-exclude.js';
import type { EnvVariable } from './resources/env.js';
import { EnvScopesUnreadableError } from './resources/env-loader.js';
import { declaredSecretKeys } from './resources/secrets.js';
import { envShVariables, keptFromUserScope, resolvesTeamEnv, resolveTeamEnv, variablesKeptWarning, type TeamEnv } from './env-resolution.js';
import { reservedTeamEnvWarning } from './env-reserved.js';
import { describeEnvAdvisory, envAdvisories } from './env-advisories.js';
import { getUserHome } from '@teamai/shared/home';
import { acquireLock, releaseLock } from './update.js';
import { mirrorLearnings } from './utils/learnings-mirror.js';
import { withTimeout } from './utils/async.js';
import { runDeclaredPostPull } from './post-pull.js';
import { runTeamScript } from './team-scripts.js';
import { describeWorkspaceChildren, ownedInstructionExcludesOf, readWorkspaceChildren, syncWorkspaceInstructionExcludes } from './workspace-children.js';
import {
  applyDeliveredGitExclude, createDeliveryRecorder, deliveredUnion, describeForeign, describeUnreadableGitExcludeSetting,
  type DeliveryRecorder, type GitExcludePaths, type ListedCheckout, type WriterId,
} from './git-exclude-delivered.js';
import {
  clearGitExcludeFailure, isBackgroundPull, localAgentGitExcludeNotices, noticeGitExclude, recordGitExcludeFailure,
  sayGitExcludeNotices,
} from './git-exclude-notices.js';
import { GitAnswers } from './utils/git-answers.js';
import { repositoryStamp } from './utils/git-discovery.js';

// A timed-out report still owns its success bookkeeping. Do not start another
// batch in this process until it settles and finishes consuming its events.
let pendingUsageReport: Promise<void> | undefined;

// That report together with the release of the sync locks it holds.
let lateUsageReport: Promise<void> | undefined;
const FILE_NOT_FOUND_ERROR_CODE = 'ENOENT';

/**
 * Resolves once a usage report that pull() stopped waiting for has finished
 * and released its sync locks. A process that exits right after pull(), such
 * as the hook dispatcher, awaits this first, or its exit cuts the push (#1322).
 */
export async function settleLateUsageReport(): Promise<void> {
  await lateUsageReport;
}

/**
 * When the team clone was last fetched, beside the clone (as a source cache's
 * last-pull.json). A fresh clone has no FETCH_HEAD, and state.lastPull moves
 * only on a full sync, so neither can tell.
 */
function teamFetchStamp(localConfig: LocalConfig): string {
  return path.join(path.dirname(localConfig.repo.localPath), 'last-fetch.json');
}

/** How long an inline pull waits for another pull's partition lock. */
const INLINE_LOCK_WAIT_MS = 60_000;

/** Automatic session starts share a recent refresh; manual pulls stay fresh. */
const SESSION_START_FETCH_COOLDOWN_MS = 60_000;

/** `Error.name` of a team repo fetch stopped at `fetchTimeoutMs`. */
const TEAM_FETCH_TIMEOUT = 'TeamFetchTimeout';

async function teamFetchedWithinTtl(localConfig: LocalConfig, ttl = SOURCE_PULL_TTL_MS): Promise<boolean> {
  const stamp = await readJson<{ lastFetch: string }>(teamFetchStamp(localConfig));
  const elapsed = stamp ? Date.now() - new Date(stamp.lastFetch).getTime() : NaN;

  return Number.isFinite(elapsed) && elapsed >= 0 && elapsed <= ttl;
}

/**
 * Refresh the local team-repo tree, abstracting the two backends.
 *
 * - git:  `git pull` into localPath; version = current HEAD rev.
 * - http: nothing to clone — skills/rules/CLAUDE.md are delivered per-session via
 *         report/sync/ack (the local-agent bypass), not a repo snapshot.
 *
 * Returns a display label and the opaque version string used as the
 * incremental-sync cache key (state.lastPullRev). `version` is null only when
 * the git backend can't resolve a rev. `submodulesFailed` marks a git pull
 * whose submodule update failed: the caller must then NOT persist the new rev,
 * or the next pull's unchanged-rev fast path would skip the retry and leave
 * tool directories pointed at stale/empty submodule content forever.
 * `submodulesChanged` marks a run whose submodule update succeeded but moved the
 * tree on disk: the caller must then NOT take that same fast path *this* run,
 * because the parent rev alone cannot see the change (issue #525).
 *
 * `options.dryRun` marks a preview. The refresh reads the current on-disk tree
 * without mutating it (no self-mode `.gitignore` self-heal, git pull/fetch,
 * submodule update, or fetch stamp write), matching the unlocked preview path (#866).
 */
async function refreshTeamRepo(
  localConfig: LocalConfig,
  options: Pick<GlobalOptions, 'inline' | 'localOnly' | 'fetchTimeoutMs' | 'dryRun' | 'teamRef' | 'silent' | 'sessionStart' | 'force'> = {},
): Promise<{ label: string; version: string | null; submodulesFailed: boolean; submodulesChanged: boolean }> {
  if (localConfig.repo.kind === 'http') {
    const { resolveApiKey } = await import('./api-key.js');
    const apiKey = resolveApiKey();

    if (!apiKey) {
      throw new Error('No API key configured. Re-run `teamai init --http <url> --token <key>` or set TEAMAI_API_TOKEN.');
    }

    // HTTP backends deliver resources through report/sync (own hook handler),
    // so there is no repo tree to pull here.
    return { label: 'HTTP (report/sync delivery)', version: null, submodulesFailed: false, submodulesChanged: false };
  }

  if (localConfig.repo.kind === 'self') {
    // Self mode: knowledge lives under <business-repo>/.teamai on main and
    // arrives with the business repo's own `git clone`/`git pull`. teamai must NOT
    // run `git pull` on localPath here — that would operate on the business repo
    // root and touch the user's active working tree. Just read the current HEAD as
    // the cache version and let the deploy step inject from the on-disk .teamai/.
    //
    // Self-heal an older .teamai/.gitignore that still ignores `env` (pre-beta.5),
    // which would keep team env vars off main. Best-effort; prompts the user to
    // commit the change.
    //
    // It rewrites a TRACKED file, so a preview must not run it. The migration is
    // idempotent, so the next real pull performs it (#866).
    if (!options.dryRun) {
      try {
        const { migrateSelfModeGitignore } = await import('./init.js');
        await migrateSelfModeGitignore(localConfig);
      } catch { /* best-effort */ }
    }

    let version: string | null = null;

    try {
      version = await getHeadRev(localConfig.repo.localPath);
    } catch {
      version = null;
    }

    return { label: 'self mode (knowledge on main)', version, submodulesFailed: false, submodulesChanged: false };
  }

  // The shared team clone is mutated here (git pull + flushPendingLearnings'
  // add/commit/push). The partition sync-lock that serializes this against a
  // concurrent pull/push is acquired by the CALLER (pull()) and held across this
  // scope's ENTIRE clone-consuming lifecycle — fetch, resource scan/deploy, and
  // the reconcile/source/report stages — so there is no unlocked window in which
  // another writer could reset/checkout the tree. We must NOT lock here: the lock
  // is non-reentrant, so re-acquiring it in the same process would fail.
  // The new-worktree hook reads a recently fetched clone as it is; a tool use preparing a checkout, any clone.
  if (options.teamRef === undefined && options.inline && options.fetchTimeoutMs === undefined
    && (options.localOnly || await teamFetchedWithinTtl(localConfig))) {
    const version = await getHeadRev(localConfig.repo.localPath).catch(() => null);
    const label = options.localOnly ? 'read as last fetched, not refetched' : 'fetched within the TTL, not refetched';

    return { label, version, submodulesFailed: false, submodulesChanged: false };
  }

  // The scope lock is already held: a session that waited for another pull
  // reads its successful refresh, then still checks this checkout's delivery.
  if (options.sessionStart && !options.force && options.teamRef === undefined
    && options.fetchTimeoutMs === undefined
    && await teamFetchedWithinTtl(localConfig, SESSION_START_FETCH_COOLDOWN_MS)) {
    const version = await getHeadRev(localConfig.repo.localPath).catch(() => null);

    if (version !== null) {
      return { label: 'refreshed within 60 seconds, not refetched', version, submodulesFailed: false, submodulesChanged: false };
    }
  }

  // The git-pull hook caps the fetch: git pull is waiting on it.
  const cap = options.fetchTimeoutMs === undefined ? undefined : AbortSignal.timeout(options.fetchTimeoutMs);

  const transition = await transitionTeamRepo(localConfig, options, cap).catch((cause: unknown) => {
    if (cap?.aborted) {
      const exceeded = new Error(`team repo fetch exceeded ${options.fetchTimeoutMs} ms, left to the detached pull`);
      const timeout = cause instanceof DetachedRecoveryError ? new DetachedRecoveryError(exceeded) : exceeded;
      timeout.name = TEAM_FETCH_TIMEOUT;
      throw timeout;
    }

    throw cause;
  });

  if (transition.transition === 'pinned' && localConfig.repo.ref !== transition.ref) {
    localConfig.repo.ref = transition.ref;
    await saveLocalConfigForScope(localConfig);
  } else if (transition.transition === 'unpinned' && localConfig.repo.ref !== undefined) {
    delete localConfig.repo.ref;
    await saveLocalConfigForScope(localConfig);
  }

  if (transition.transition === 'recovered') {
    const message = `The team repo was checked out at a fixed commit with no pin in this workspace's config, so it follows the default branch "${await getDefaultBranch(localConfig.repo.localPath)}" again.`;

    if (!options.silent) log.warn(message);
    log.persist(message);
  }

  let version: string | null = null;

  try {
    version = await getHeadRev(localConfig.repo.localPath);
  } catch {
    // Can't resolve a rev → skip the incremental fast-path and do a full sync.
    log.debug('Rev check failed, proceeding with full sync');
    version = null;
  }

  if (options.dryRun) {
    return { label: transition.label, version, submodulesFailed: false, submodulesChanged: false };
  }

  // Skills distributed as git submodules are not populated by clone/fetch.
  // Opt-in via teamai.yaml `submodules: true`; runs before the resource
  // deploy step so the freshly checked-out content is what gets deployed.
  // Deliberately NOT shallow: submodules are pinned to exact SHAs, and a
  // shallow fetch only brings the remote tip — checking out any older pin
  // would fail with "reference is not a tree". The full history guarantees
  // the pinned commit is always present.
  let submodulesFailed = false;
  let submodulesChanged = false;

  try {
    const teamConfig = await loadTeamConfig(localConfig.repo.localPath, localConfig);

    if (teamConfig?.submodules) {
      // Capture `git submodule status` before and after the update. The parent
      // rev is the only cache key the fast path has, and a submodule update does
      // not move it: a member who capped the parent SHA while the CLI still
      // ignored `submodules: true` has empty submodule dirs, and the upgrade that
      // fills them leaves HEAD untouched. Without this signal the fast path skips
      // the deploy and the tool dirs stay empty until `pull --force` (issue #525).
      // The leading status char is `-` while uninitialized and ` ` (or `+` when
      // the checkout is behind its pin) afterwards, so a changed status string
      // means the on-disk tree the deploy step reads is not what was cached.
      const git = createGit(localConfig.repo.localPath, cap);
      // Only the status read is guarded here: an unavailable/unsupported status
      // must degrade to "changed" (see below), NOT be reported as an update
      // failure — the update itself is still allowed to fail into the outer
      // catch and hold the rev back.
      let before: string | null = null;

      try {
        before = await git.subModule(['status']);
      } catch {
        before = null;
      }

      await git.submoduleUpdate(['--init']);
      let after: string | null = null;

      try {
        after = await git.subModule(['status']);
      } catch {
        after = null;
      }

      // An unreadable status is treated as "changed": a redundant full sync is
      // cheap and self-correcting, whereas wrongly skipping re-pins the empty
      // tool dirs this fix exists to clear.
      submodulesChanged = before === null || before !== after;
      log.debug(
        submodulesChanged
          ? 'Submodules updated (tree changed — full sync this pull)'
          : 'Submodules updated (no change)',
      );
    }
  } catch (e) {
    submodulesFailed = true;
    log.warn(`Submodule update failed for ${localConfig.repo.localPath}: ${e instanceof Error ? e.message : String(e)}`);
  }

  // Only a complete refresh is recorded; a failed one keeps the last success's stamp.
  if (!submodulesFailed) {
    await writeJson(teamFetchStamp(localConfig), { lastFetch: new Date().toISOString() })
      .catch((e) => log.debug(`Could not record the team repo fetch: ${e instanceof Error ? e.message : String(e)}`));
  }

  return { label: transition.label, version, submodulesFailed, submodulesChanged };
}

/** Opt-out of stat commits: the member's `usageReportEnabled`, else teamai.yaml `usageReport`. */
async function usageReportDisabled(scope: LocalConfig): Promise<boolean> {
  return !isUsageReportEnabled(scope, (await loadTeamConfig(scope.repo.localPath, scope)) ?? {});
}

// Deployment adds a CONTRIBUTORS file that the team source may not have; ignore it
// when checking whether a deployed skill still matches its source (same file as
// resources/skills.ts and pre-push-sync.ts use for modification detection).
const CONTRIBUTORS_FILE = 'CONTRIBUTORS';

/**
 * Data-safety gate for deleting a deployed skill during cleanup. A deployed skill
 * is safe to remove only when its content matches its team-repo source exactly
 * (ignoring the deployment-added CONTRIBUTORS file). That means:
 *   - every team file is present and unchanged (no local edits), AND
 *   - there are NO extra files (no unpushed work like a user's own scripts).
 * `dirContentEqual` enforces both directions (same file set + same content), which
 * is what protects unpushed files — a team-subset check would wrongly ignore them.
 * `ensureSkillFrontmatter` is idempotent for a source that already has complete
 * frontmatter (the normal case), so a cleanly-deployed skill compares equal.
 * If the source is unknown/missing (can't verify) or anything differs, it is NOT
 * safe: keep it and let the caller warn. Prevents silent loss of uncommitted work.
 *
 * Known conservative edge: if a team source skill lacks frontmatter, deploy
 * injects it, so the deployed copy never compares equal and the skill is kept
 * rather than auto-pruned. That errs on the safe side (no data loss); the user
 * can delete it manually. Real team skills carry frontmatter, so this is rare.
 *
 * Local VCS metadata: a deployed skill that contains its own version-control
 * directory (`.git`/`.hg`/`.svn`) is ALWAYS kept. `dirContentEqual` skips these
 * (see IGNORED_NAMES), so a byte-identical working tree can still hide unpushed
 * commits, stashes, or reflog history inside `.git` — deleting the dir would lose
 * them silently. Their presence can't be proven safe by a file compare, so keep.
 */
async function skillSafeToRemove(deployedDir: string, source: string | undefined): Promise<boolean> {
  if (!source || !await pathExists(source)) return false;

  // Recursive: a git repo nested anywhere under the skill (e.g. scripts/.git)
  // can hide stashes/unpushed history too, and dirContentEqual skips every .git.
  if (await hasVcsMetadataRecursive(deployedDir)) return false;

  // The compare does not see links, and a link inside is the member's (#993).
  if (await holdsNonRegular(deployedDir)) return false;

  return TeamSkillSource.equalsCopy(deployedDir, source, [CONTRIBUTORS_FILE]);
}

/** `skillSafeToRemove` against each source a copy may come from: safe when one of them proves it. */
async function safeToRemoveAgainstAny(deployedDir: string, sources: readonly string[] | undefined): Promise<boolean> {
  for (const source of sources ?? []) {
    if (await skillSafeToRemove(deployedDir, source)) return true;
  }

  return false;
}

export async function cleanupInactiveNamespaceSkills(
  teamConfig: TeamaiConfig,
  localConfig: LocalConfig,
  retainedSkillNames: Set<string>,
  inactiveSkillNames: Set<string>,
  inactiveSkillSources?: Map<string, string>,
  ledger?: DeliveryLedger,
): Promise<Set<string>> {
  const removed = new Set<string>();
  const install = installOf(teamConfig, localConfig);

  for (const tool of Object.keys(install.toolPaths)) {
    // Ask where delivery writes, not where the tool root sits: OpenClaw keeps
    // its skills under a workspace directory, so the generic probe sweeps a
    // directory a pull never wrote to and leaves the real one untouched (#624).
    const skillsDir = writable(await locate(tool, 'skills', install))?.path ?? null;

    if (skillsDir === null) continue;

    if (readsCodexSharedSkills(tool)) {
      const swept = (name: string): boolean => !retainedSkillNames.has(name) && inactiveSkillNames.has(name);

      for (const name of await sweepSharedSkillCopies(localConfig, swept, ledger, installScopeName(localConfig.scope))) removed.add(name);
    }

    if (!await pathExists(skillsDir) || !(await stat(skillsDir)).isDirectory()) continue;

    const localSkillNames = await listDirs(skillsDir);

    for (const skillName of localSkillNames) {
      if (BUILTIN_SKILL_NAMES.has(skillName)) continue;

      if (retainedSkillNames.has(skillName)) continue;

      if (!inactiveSkillNames.has(skillName)) continue;

      const localSkillDir = path.join(skillsDir, skillName);

      // Data-safety guard: only delete a deployed skill when it is byte-identical
      // to its team-repo source. If the user modified SKILL.md or added unpushed
      // files (e.g. scripts) in the deployed dir, deleting would silently lose
      // that work — so keep it and warn instead. If we cannot locate the source
      // to compare against, err on the side of NOT deleting.
      if (!await skillSafeToRemove(localSkillDir, inactiveSkillSources?.get(skillName))) {
        // Step 3b judges the same copy again: say it once (#1020).
        warnOnce(`[${installScopeName(localConfig.scope)}] Kept skill "${skillName}" (${tool}): it has local changes or unpushed files not in the team repo (or could not be verified). Push or back them up, then delete it manually.`);
        continue;
      }

      if (await keepsTrackedCopy(localSkillDir)) continue;

      if (!await mayDeleteSkillCopy(localConfig, localSkillDir)) continue;

      await removeDelivered(ledger, localSkillDir);
      removed.add(skillName);
      log.debug(`[${installScopeName(localConfig.scope)}] Removed inactive role-scoped skill ${skillName} from ${tool}`);
    }
  }

  return removed;
}

/**
 * Whether only `install` writes `tool`'s skills directory. Hermes and OpenClaw
 * keep one directory that the user scope and every project on the machine
 * write, so this install's record there does not show that no other install
 * still delivers a skill (#1501). Each install writes alone when a project
 * would write inside its own root. Asked of a stand-in project, so a project
 * rooted where the tool keeps that directory (OpenClaw's workspace) is not
 * taken for one that writes alone.
 */
async function writesSkillsAlone(tool: string, install: Install): Promise<boolean> {
  const asProject: Install = { ...install, scope: 'project', projectRoot: path.join(os.tmpdir(), 'teamai-project-probe'), repo: 'team', workspaceChildren: false, keepsKnowledgeInside: false };
  const dir = ownOf(await locate(tool, 'skills', asProject))?.path;

  return dir !== undefined && isWithin(dir, asProject.projectRoot);
}

/**
 * Remove teamai's copies of the skills `swept` names from Codex's shared
 * `.agents/skills` (#915), where pull delivers a skill whose copy there is
 * teamai's: the sweeps of the configured skills directory never look there.
 * The member and other tools write there too, so only a copy `judgeRemoval`
 * proves teamai's and unchanged goes, and never one the repository tracks.
 * Returns the names removed.
 */
async function sweepSharedSkillCopies(
  localConfig: LocalConfig,
  swept: (name: string, dir: string) => boolean,
  ledger: DeliveryLedger | undefined,
  scopeLabel: string,
): Promise<string[]> {
  const sharedDir = path.join(resolveBaseDir(localConfig), SHARED_AGENT_SKILLS_PATH);
  const removed: string[] = [];

  for (const name of await listDirs(sharedDir)) {
    const dir = path.join(sharedDir, name);

    if (BUILTIN_SKILL_NAMES.has(name) || !swept(name, dir)) continue;

    if (!await removeUndeliveredSkillCopy(localConfig, { dir, name, origin: skillOrigin(localConfig.repo.localPath, name) }, ledger, scopeLabel)) continue;
    removed.push(name);
    log.debug(`[${scopeLabel}] Removed skill ${name} from ${SHARED_AGENT_SKILLS_PATH}: no longer delivered here`);
  }

  return removed;
}

/**
 * Remove the copy `dir` of skill `name`, which pull no longer delivers there,
 * when `judgeRemoval` proves it teamai's and unchanged and the repository it
 * sits in does not track it. An edited copy, or one that is not teamai's, is
 * kept and named once. Returns whether it removed the copy.
 */
async function removeUndeliveredSkillCopy(
  localConfig: LocalConfig,
  copy: { dir: string; name: string; origin?: CopyOrigin },
  ledger: DeliveryLedger | undefined,
  scopeLabel: string,
): Promise<boolean> {
  const { dir, name, origin } = copy;

  if (await hasVcsMetadataRecursive(dir)) {
    warnOnce(`[${scopeLabel}] Kept ${dir}: teamai no longer delivers ${name} here, but it has local VCS metadata (.git) that may hold unpushed history. Back it up, then delete it manually.`);

    return false;
  }

  const removal = await judgeRemoval(ledger?.previous, dir, origin, ledger?.otherRecords);

  if (removal === 'edited') {
    warnOnce(`[${scopeLabel}] Kept ${dir}: teamai no longer delivers ${name} here, but you changed this copy. Delete it when you no longer need it.`);

    return false;
  }

  if (removal === 'notTeamais') {
    warnOnce(`[${scopeLabel}] ${describeMembersDirLeft(dir, `skills/${name}`, 'pull')}`);

    return false;
  }

  if (await keepsTrackedCopy(dir)) return false;

  if (!await mayDeleteSkillCopy(localConfig, dir)) return false;
  await removeDelivered(ledger, dir);

  return true;
}

/**
 * Collect names of resources that already exist locally (before pull).
 * Used to distinguish "new" vs "updated" items in pull output.
 */
async function getExistingLocalNames(
  type: ResourceType,
  items: ResourceItem[],
  teamConfig: TeamaiConfig,
  localConfig: LocalConfig,
): Promise<Set<string>> {
  const existing = new Set<string>();

  if (type === 'skills') {
    // A skill exists if any tool has it, including the .agents/skills Codex reads.
    const install = installOf(teamConfig, localConfig);

    for (const tool of Object.keys(install.toolPaths)) {
      for (const { path: skillsDir } of writesOf(await locate(tool, 'skills', install))) {
        if (!await pathExists(skillsDir)) continue;

        for (const item of items) {
          if (await pathExists(path.join(skillsDir, item.name))) existing.add(item.name);
        }
      }
    }
  }

  return existing;
}

/**
 * `--dry-run`: name each copy the sync would keep because the member changed
 * it (#822), and report each copy it would write to the ledger's recorder
 * (#915), for the preview of the `delivered` block.
 */
async function reportWouldKeep(
  handler: ResourceHandler,
  items: readonly ResourceItem[],
  freshConfig: TeamaiConfig,
  localConfig: LocalConfig,
  ledger: DeliveryLedger,
  scopeLabel: string,
  writer?: 'skills' | 'rules' | 'agents',
): Promise<void> {
  const received = items.map((item) => item.name);

  await locatingOnce(async () => {
    for (const item of items) {
      for (const target of await handler.deliveryTargets(freshConfig, localConfig, item, received)) {
        const verdict = await judgeCopy(ledger.previous, item, target);

        if (verdict.kind === 'keep') {
          log.info(`[${scopeLabel}] [dry-run] Would keep ${target.dest}: you changed it since teamai delivered it.`);
        } else if (verdict.kind === 'member') {
          log.info(`[${scopeLabel}] [dry-run] Would keep ${target.dest}: ${notTeamaisReason(item.relativePath)}.`);
        } else if (writer === 'skills') {
          // As the write would list it: never an entry of the member's it delivers around.
          const blocked = await blockingEntries(target.dest, item.sourcePath);

          for (const file of await deliveredSkillFiles(item.sourcePath, target.dest, blocked)) ledger.recorder?.report(writer, file);
        } else if (writer) {
          ledger.recorder?.report(writer, target.dest);
        }
      }
    }
  });
}

/**
 * Format pull detail output showing new vs updated items.
 */
function logSyncDetail(
  type: ResourceType,
  items: ResourceItem[],
  existingNames: Set<string>,
  verbose: boolean,
  scopeLabel?: string,
  skippedCount?: number,
): void {
  const prefix = scopeLabel ? `[${scopeLabel}] ` : '';
  const added = items.filter(i => !existingNames.has(i.name));
  const updated = items.filter(i => existingNames.has(i.name));

  const skipSuffix = skippedCount && skippedCount > 0
    ? `, skipped ${skippedCount} by tags`
    : '';

  if (added.length === 0 && updated.length > 0) {
    log.success(`${prefix}Synced ${items.length} ${type} (all updated${skipSuffix})`);
  } else if (added.length > 0) {
    log.success(`${prefix}Synced ${items.length} ${type} (${added.length} new, ${updated.length} updated${skipSuffix})`);
    const addedNames = added.map(i => i.name);
    log.dim(`    new: ${addedNames.join(', ')}`);
  } else {
    log.success(`${prefix}Synced ${items.length} ${type}${skipSuffix ? ` (${skipSuffix.trim().replace(/^, /, '')})` : ''}`);
  }

  if (verbose && updated.length > 0) {
    const updatedNames = updated.map(i => i.name);
    log.dim(`    updated: ${updatedNames.join(', ')}`);
  }
}

/**
 * Return the installed tool targets that can receive team-owned resources.
 *
 * Tools in `disabledAgents`, and tools outside `enabledAgents` when that
 * whitelist is set, are omitted — the same gate resource handlers use.
 *
 * Pass `field` to ask about one resource type instead of "any of them": the
 * generic sync loop needs that to decide whether a "Synced N" claim describes
 * anything that could land, and a tool whose skills root is absent while its
 * agents root exists must answer differently for each.
 *
 * The revision cache is shared by a scope, while tool roots can appear later
 * (for example, when Cursor creates `.cursor/` on its first launch). Persisting
 * this set alongside the revision prevents a pull for one tool from suppressing
 * the first resource sync for another.
 */
async function getInstalledResourceTargets(
  teamConfig: TeamaiConfig,
  localConfig: LocalConfig,
  field?: 'skills' | 'rules' | 'agents',
): Promise<string[]> {
  const targets: string[] = [];
  const install = installOf(teamConfig, localConfig);

  for (const [tool, toolPath] of Object.entries(scopedToolPaths(teamConfig, localConfig))) {
    if (isAgentExcluded(localConfig, tool)) continue;

    for (const resource of field ? [field] : (['skills', 'rules', 'agents'] as const)) {
      const resourcePath = toolPath[resource];

      if (!resourcePath) continue;

      const receives = resource === 'rules'
        ? writable(await locate(tool, 'rules', install))?.kind === 'dir'
        : writable(await locate(tool, resource, install)) !== null;

      if (receives) {
        targets.push(tool);
        break;
      }
    }
  }

  return targets.sort();
}

/**
 * Every extension a tombstoned resource may wear in a tool's directory.
 *
 * Rules carry a per-tool extension (`.mdc` for compatible tools), and those
 * dirs may still hold a `.md` copy from the layout that predates it. Agents are
 * rendered per tool as `.agent.md`, `.md`, `.toml` or `.json`. Skills are
 * directories, so their empty suffix leaves the bare name.
 */
function tombstoneExtensions(type: ResourceType, tool: string): readonly string[] {
  if (type === 'rules') return [...new Set([ruleFileExtensionForTool(tool), '.md'])];

  if (type === 'agents') return AGENT_FILE_EXTENSIONS;

  return [''];
}

function isStrictDescendant(root: string, candidate: string): boolean {
  const rel = path.relative(root, candidate);

  return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function warnKeptAfterUnpin(scopeLabel: string, localPath: string, unpinnedRef: string): void {
  log.warn(`[${scopeLabel}] Kept ${localPath} when returning from "${unpinnedRef}". Preview what would be sent with \`teamai push --dry-run\`.`);
}

/**
 * Delete the local copies of every resource the team has tombstoned.
 *
 * Called from the full sync and from the "already synced" fast path: a CLI
 * upgrade that widens the extensions above must still reach a machine whose
 * team repo HEAD has not moved since it pulled the tombstone (issue #576).
 * A copy the member changed since teamai delivered it is kept (#822).
 */
async function cleanupTombstonedResources(
  freshConfig: TeamaiConfig,
  localConfig: LocalConfig,
  scopeLabel: string,
  ledger: DeliveryLedger,
  extraNames?: RemovedTeamResources,
  unpinnedRef?: string,
): Promise<void> {
  const sayUnpinnedCopy = (localPath: string) => {
    if (unpinnedRef) warnKeptAfterUnpin(scopeLabel, localPath, unpinnedRef);
  };

  // Each entry maps a resource type to the field on toolPath that names the
  // tool-side directory; `tombstoneExtensions` supplies the filename suffixes.
  const tombstoneTypes: { type: keyof RemovedTeamResources; toolPathField: 'rules' | 'skills' | 'agents' }[] = [
    { type: 'rules', toolPathField: 'rules' },
    { type: 'skills', toolPathField: 'skills' },
    { type: 'agents', toolPathField: 'agents' },
  ];

  const { TEAMAI_CONTEXT_RULE_NAME } = await import('./builtin-rules.js');

  for (const { type, toolPathField } of tombstoneTypes) {
    const handler = getHandler(type);

    // Agents deploy flattened, so a namespaced agent tombstone has to be read
    // as the stem the local copy carries (`AgentsHandler.removedStems`).
    const tombstones = type === 'agents'
      ? await getHandler('agents').removedStems(freshConfig, localConfig)
      : await handler.readTombstones(localConfig);

    for (const name of extraNames?.[type] ?? []) tombstones.add(name);

    if (tombstones.size === 0) continue;

    for (const [tool, toolPath] of Object.entries(scopedToolPaths(freshConfig, localConfig))) {
      const dir = toolPath[toolPathField];

      if (!dir) continue;
      let typeDir: string;

      if (type === 'skills') {
        const skillsDir = writable(await locate(tool, 'skills', installOf(freshConfig, localConfig)))?.path ?? null;

        if (skillsDir === null) continue;
        typeDir = skillsDir;
      } else if (type === 'agents') {
        const where = await locate(tool, 'agents', installOf(freshConfig, localConfig));
        // A tool teamai renders no agents for keeps an earlier release's verbatim copies in its configured directory (#993).
        const agentsDir = where.gates.every((gate) => gate.met) ? (ownOf(where) ?? where.retired[0]?.place)?.path : undefined;

        if (agentsDir === undefined) continue;
        typeDir = agentsDir;
      } else if (type === 'rules') {
        const where = await locate(tool, 'rules', installOf(freshConfig, localConfig));

        // A tool teamai writes no rules for keeps an earlier release's verbatim copies in its configured directory (#993).
        if (!where.gates.every((gate) => gate.met)) continue;
        const own = ownOf(where);
        const rulesDir = own?.kind === 'dir' ? own : where.retired.find((retired) => retired.place.kind === 'dir')?.place;

        if (rulesDir === undefined) continue;
        typeDir = rulesDir.path;
      } else {
        const unhandled: never = type;

        return unhandled;
      }

      // OMP's copy of a namespaced rule is flat (#946). A file of that name
      // may be the member's own, so only its record makes it teamai's.
      const teamNames = type === 'rules' ? (await handler.scanTeamForPull(freshConfig, localConfig)).map((rule) => rule.name) : [];
      const flatStems = type === 'rules' ? flatStemsOfRemoved(tool, tombstones, teamNames) : new Set<string>();

      // A removed root rule's name can be the flat name a live namespaced rule
      // is written under (`fe.style` for `fe/style`): that file is not the removed rule's.
      const liveFlatStems = type === 'rules' && ruleFormatForTool(tool)?.flat
        ? new Set([...ruleStemsForTool(tool, teamNames)].flatMap(([name, stem]) => (name.includes('/') ? [stem] : [])))
        : new Set<string>();

      for (const stem of flatStems) {
        const localPath = path.join(typeDir, `${stem}${ruleFileExtensionForTool(tool)}`);

        if (!isStrictDescendant(typeDir, localPath)) continue;

        if (ledger.previous?.[localPath] === undefined || !await pathExists(localPath)) continue;

        if (await judgeRemoval(ledger.previous, localPath) !== 'remove') {
          log.warn(`[${scopeLabel}] Kept ${localPath}: the team removed the rule it is a copy of, but you changed this copy. Delete it when you no longer need it.`);
          sayUnpinnedCopy(localPath);
          continue;
        }

        if (await keepsTrackedCopy(localPath)) continue;
        await removeDelivered(ledger, localPath);
        log.debug(`[${scopeLabel}] Cleaned up tombstoned rules copy ${stem} from ${dir}`);
      }

      for (const name of tombstones) {
        if (!isSafeTombstoneName(name, type)) continue;

        for (const extension of tombstoneExtensions(type, tool)) {
          const localPath = path.join(typeDir, `${name}${extension}`);

          if (!isStrictDescendant(typeDir, localPath)) continue;

          if (!await pathExists(localPath)) continue;

          if (extraNames?.[type].has(name) && recordedUnder(ledger.previous ?? {}, localPath).length === 0) continue;

          // teamai-context in a rules directory is teamai's instruction file
          // now (#945): a tombstone of a team rule by that name, from before,
          // does not reach it. A copy without the blocks is reclaimed by rules sync.
          if (type === 'rules' && name === TEAMAI_CONTEXT_RULE_NAME) continue;

          if (liveFlatStems.has(name)) continue;

          // Even an upstream (tombstone) removal must not blow away a local
          // repo's stash/unpushed history inside a skill directory. Keep
          // + warn; the user can delete it manually once backed up.
          if (type === 'skills' && await hasVcsMetadataRecursive(localPath)) {
            log.warn(`[${scopeLabel}] Kept tombstoned skill "${name}" (${tool}): it has local VCS metadata (.git) that may hold unpushed history. Back it up, then delete it manually.`);
            continue;
          }

          // With no record, a copy goes only on proof that it is teamai's (#993).
          const origin = type === 'rules' ? ruleOrigin(tool, localConfig.repo.localPath, `rules/${name}.md`)
            : type === 'agents' ? await removedAgentOrigin(freshConfig, localConfig, name, tool)
              : type === 'skills' ? skillOrigin(localConfig.repo.localPath, name)
                : undefined;

          const removal = await judgeRemoval(ledger.previous, localPath, origin, ledger.otherRecords);

          if (removal === 'edited') {
            log.warn(`[${scopeLabel}] Kept ${localPath}: the team removed ${name}, but you changed this copy. Delete it when you no longer need it.`);
            sayUnpinnedCopy(localPath);
            continue;
          }

          if (removal === 'notTeamais') {
            log.warn(`[${scopeLabel}] ${describeMembersDirLeft(localPath, type === 'rules' ? `rules/${name}.md` : `${type}/${name}`, 'pull')}`);
            continue;
          }

          if (await keepsTrackedCopy(localPath)) continue;

          if (type === 'skills' && !await mayDeleteSkillCopy(localConfig, localPath)) continue;
          await removeDelivered(ledger, localPath);

          if (type === 'agents' && tool === 'joycode') {
            await updateJoycodeAgentIndex({ kind: 'file', path: path.join(path.dirname(typeDir), 'agent.json'), owned: true, header: null, agentsDir: typeDir }, { kind: 'remove', file: path.basename(localPath) }, ledger);
          }

          log.debug(`[${scopeLabel}] Cleaned up tombstoned ${type} ${name} from ${dir}`);
        }
      }

      if (type === 'skills' && readsCodexSharedSkills(tool)) {
        await sweepSharedSkillCopies(localConfig, (name) => tombstones.has(name), ledger, scopeLabel);
      }
    }
  }
}

/**
 * The line pull prints for a same-name skill it skipped without a role (#1577),
 * naming the roles that would deliver the skipped copy.
 */
function describeShadowedSkill(skill: ShadowedSkill): string {
  const kept = skill.kept === `skills/${skill.name}` ? `the shared ${skill.kept}` : skill.kept;
  const [onlyRole, ...otherRoles] = skill.receivingRoles;

  if (onlyRole === undefined) {
    return `Skipped ${skill.skipped}: ${kept} has the same name, and no role receives ${skill.namespace}. Rename one of them in the team repo to deliver both.`;
  }

  const roleArg = otherRoles.length === 0 ? onlyRole : `<${skill.receivingRoles.join('|')}>`;

  return `Skipped ${skill.skipped}: ${kept} has the same name. To get it instead, set a role that receives ${skill.namespace}: teamai roles set ${roleArg}.`;
}

/** The env namespaces active for this member, or null in legacy mode. */
function activeEnvNamespaces(roleContext: RolePullContext | null): string[] | null {
  return roleContext ? roleContext.activeNamespaces.env ?? [] : null;
}

/**
 * This scope's env for this pull, in the role context's namespaces. Kept in
 * `teamEnvs` so the MCP and advisory stages use the same resolution rather
 * than read every file again.
 */
async function resolvePullEnv(
  localConfig: LocalConfig,
  roleContext: RolePullContext | null,
  teamEnvs: Map<LocalConfig, TeamEnv> | undefined,
): Promise<TeamEnv> {
  const teamEnv = await resolveTeamEnv(localConfig, { active: activeEnvNamespaces(roleContext) });
  teamEnvs?.set(localConfig, teamEnv);

  return teamEnv;
}

/**
 * The env variables to write to env.sh, or null to leave it as it is. A key
 * the team also declares as a secret (#875) resolves as the secret, so its
 * repo value is left out; secret declarations that cannot be used are
 * reported and, like an env file that cannot be, keep env.sh as it is. A
 * variable the member set for this team exports their value, so a new shell
 * follows the order MCP does; one set with `--from-env` is left out, so env.sh
 * holds no copy of a value the member keeps elsewhere. A values file that cannot be read
 * keeps env.sh as it is too.
 */
function deliverableEnvVariables(teamEnv: TeamEnv): EnvVariable[] | null {
  const { variables, declarations } = teamEnv;
  reportEntryResolution(variables);

  if (declarations.kind !== 'absent') reportEntryResolution(declarations);

  const reservedWarning = reservedTeamEnvWarning([
    ...(variables.kind === 'resolved' ? variables.entries.map(({ name }) => name) : []),
    ...(declaredSecretKeys(declarations) ?? []),
  ]);

  if (reservedWarning) log.warn(reservedWarning);

  if (variables.kind === 'failed' || !declaredSecretKeys(declarations)) return null;

  if (teamEnv.variableValues.kind === 'store-unreadable') {
    log.warn(variablesKeptWarning(teamEnv.variableValues.reason));

    return null;
  }

  return envShVariables(variables.entries, teamEnv.variableValues.values);
}

/**
 * Pull resources for a single scope. This is the core sync logic extracted
 * from the original pull() function to support both user and project scope.
 */
/**
 * Env on the "Already synced" fast path: deliver the variables this member
 * receives, and report a file that cannot be used (#662).
 *
 * Hooks and MCP are reconciled outside `pullForScope`, so the fast path never
 * hides a scoping change from them. Env is delivered inside the loop, and the
 * loop is exactly what the fast path skips. Two things reach a machine with an
 * unchanged `lastPullRev` only through here: a CLI upgrade that changes which
 * variables a member receives (the repo did not move, so without this a
 * variable scoped away stays exported until `--force`), and a namespace that
 * (de)activated with `teamai projects set` or `teamai roles set`.
 *
 * Quiet on success: this runs on every session start. The env.sh rewrite
 * leaves an unchanged shell profile alone. A failure is not quiet — see the catch.
 */
async function reconcileEnvForUnchangedRepo(
  freshConfig: TeamaiConfig,
  localConfig: LocalConfig,
  roleContext: RolePullContext | null,
  teamEnvs: Map<LocalConfig, TeamEnv> | undefined,
): Promise<void> {
  try {
    const teamEnv = await resolvePullEnv(localConfig, roleContext, teamEnvs);
    const variables = deliverableEnvVariables(teamEnv);

    if (!variables) {
      await new EnvHandler().registerUnresolvedScope(freshConfig, localConfig, [...declaredSecretKeys(teamEnv.declarations) ?? []]);

      return;
    }

    await new EnvHandler().writeResolvedEnv(variables, freshConfig, localConfig, keptFromUserScope(localConfig, teamEnv, variables));
  } catch (e) {
    // The scope's row stays: only a scope never delivered is registered as loading none.
    // Visible rather than debug-only, and still not rethrown. This is the path
    // that REMOVES a variable the member is no longer scoped to, so a failed
    // write leaves a withheld variable exported while the only thing on screen
    // says "Already synced". The pull it runs beside has already succeeded, so
    // the failure is reported where the member can act on it instead of taking
    // that pull down with it.
    const envShPath = path.join(getDataHome(localConfig), 'env.sh');
    process.exitCode = 1;
    log.warn(
      `[${installScopeName(localConfig.scope)}] Could not refresh env variables: ${e instanceof Error ? e.message : String(e)}. `
      + `${envShPath} may still export variables the team no longer delivers to this directory. `
      + 'Fix the cause, run `teamai pull --force`, then open a new shell.',
    );
  }
}

/**
 * With recall off, a `teamai-recall` agent and rule an earlier pull wrote would
 * keep the agent calling recall: remove them by name, as `recall disable` does.
 * That includes a copy written by an older release or edited by the member.
 */
async function removeRecallFilesQuietly(teamConfig: TeamaiConfig, localConfig: LocalConfig, scopeLabel: string, dryRun?: boolean): Promise<void> {
  if (dryRun) return;

  try {
    const { removeRecallAgentAndRule } = await import('./recall-toggle.js');
    const removed = await removeRecallAgentAndRule(teamConfig, localConfig);

    if (removed > 0) log.info(`[${scopeLabel}] Removed the teamai-recall agent and rule: recall is off.`);
  } catch (e) {
    log.debug(`Recall agent and rule removal skipped: ${e instanceof Error ? e.message : String(e)}`);
  }
}

/**
 * The stub is the agent's only way into TeamAI, so a failure to deploy it is
 * not silent. A SessionStart pull runs detached with its output discarded, so
 * debug.log keeps the record.
 */
function warnStubNotDeployed(scopeLabel: string, cause: unknown): void {
  const message = `[${scopeLabel}] The built-in teamai skill was not deployed: ${cause instanceof Error ? cause.message : String(cause)}`;
  log.warn(message);
  log.persist(message);
}

/**
 * A checkout's key in state.lastPullByWorkspace. The path alone is not enough:
 * a worktree removed and re-created at the same path would inherit the old
 * entry and be skipped again (#807). Its `.git` entry is new every time the
 * checkout is created, so its inode is part of the key. A linked worktree's
 * `.git` is a file git never rewrites, so its birth time is added against inode
 * reuse. The main checkout's `.git` is a directory whose ctime moves on every
 * commit, which is what the birth time falls back to on Linux without statx.
 */
export async function checkoutKey(projectRoot: string): Promise<string> {
  const id = managedMcpWorkspaceId(projectRoot);

  try {
    const dotGit = await stat(path.join(projectRoot, '.git'));

    return dotGit.isFile()
      ? `${id}-${dotGit.ino}-${Math.trunc(dotGit.birthtimeMs)}`
      : `${id}-${dotGit.ino}`;
  } catch {
    return id;
  }
}

/**
 * The records of `records` to keep, probed once per full sync so a removed or
 * re-created worktree's entry does not stay in state.json forever. A record
 * goes when its `root` is no longer a checkout of this repository
 * (isLiveCheckout), or is one under another key: a worktree re-created at the
 * same path starts fresh (#807). It is not read from `git worktree list`,
 * which does not list the main checkout of a `--separate-git-dir` repo or a
 * submodule (#993). A record without `root`, from an older CLI, is kept until
 * its own checkout's pull writes one, and so is every record when git cannot
 * name this repository's common directory: a stale key matches no checkout,
 * while a dropped one sends push back to the shared revision (#812).
 */
export async function liveCheckoutRecords(
  projectRoot: string,
  records: State['lastPullByWorkspace'],
): Promise<State['lastPullByWorkspace']> {
  if (!records) return undefined;
  const commonDir = await gitCommonDir(projectRoot);

  if (!commonDir) return records;
  const identity = (await resolveAnchors(projectRoot))?.repoAnchor;

  const kept = await Promise.all(Object.entries(records).map(async ([key, record]) => {
    const { root } = record;

    const live = root === undefined
      || ((await isLiveCheckout(root, commonDir) || (identity && await isLiveProjectCheckout(root, identity)))
        && await checkoutKey(root) === key);

    return live ? [key, record] as const : null;
  }));

  return Object.fromEntries(kept.filter((entry) => entry !== null));
}

/**
 * The project's checkouts, by real path: the current one, every live recorded
 * one, and every one `git worktree list` names. Never `listWorktrees` alone,
 * which leaves out the main checkout of a `--separate-git-dir` repo or a
 * submodule, and never a recorded root that is no checkout any more, such as
 * a worktree removed since its last pull (#915).
 */
export async function projectCheckouts(localConfig: LocalConfig): Promise<string[]> {
  const projectRoot = localConfig.projectRoot;

  if (!projectRoot) return [];
  const records = (await loadStateForScope(localConfig)).lastPullByWorkspace ?? {};
  const roots = (from: typeof records | undefined): string[] => Object.values(from ?? {}).flatMap(({ root }) => root ? [root] : []);
  const commonDir = await gitCommonDir(projectRoot);
  const listed = commonDir ? await completeWorktreeList(projectRoot, commonDir) : null;
  const all = [projectRoot, ...roots(await liveCheckoutRecords(projectRoot, records)), ...listed ?? await listWorktrees(projectRoot)];

  // The list names each checkout as git printed it and as its real path: one checkout, once.
  return [...new Set(await Promise.all(all.map((root) => realpath(root).catch(() => root))))];
}

export type CheckoutRecord = NonNullable<State['lastPullByWorkspace']>[string];

/**
 * The `rev` a forced full sync (lastPullRev cleared) leaves on every other
 * checkout's entry. It matches no revision, so each of those checkouts misses
 * the fast path and does its own full sync, while the entry keeps the base its
 * push compares with (#812). It is an empty `rev` rather than a new marker
 * field because an older CLI compares `rev` too, and so also misses its fast
 * path. Never a revision to hand to git: read bases through checkoutBaseRevs.
 */
const FORCED_FULL_SYNC_REV = '';

/**
 * How many push bases a checkout keeps between pulls. Each push that meets a
 * new team revision adds one, and each costs the next push one read per
 * differing file; past the cap the oldest go, and a copy the sync left at one
 * of those revisions reads as an edit again until the checkout pulls.
 */
const MAX_PUSH_BASE_REVS = 20;

/**
 * The revisions an unedited copy in a checkout can be at: every revision a
 * push synced it to since its last pull, newest first, then the revision that
 * pull delivered. Empty for a checkout with no entry, or one a forced full
 * sync reset before it had a push base.
 */
export function checkoutBaseRevs(record: CheckoutRecord | undefined): string[] {
  const revs = [...(record?.pushBaseRevs ?? []), record?.rev]
    .filter((rev): rev is string => rev !== undefined && rev !== FORCED_FULL_SYNC_REV);

  return [...new Set(revs)];
}

/** Record `rev` as the newest base push synced `record`'s checkout to. */
export function addPushBaseRev(record: CheckoutRecord, rev: string): void {
  const older = (record.pushBaseRevs ?? []).filter((base) => base !== rev);
  record.pushBaseRevs = [rev, ...older].slice(0, MAX_PUSH_BASE_REVS);
}

/**
 * The key of the checkout `localConfig`'s pulls deliver into: the project
 * checkout, or HOME for the user scope, whose state.json no other checkout
 * shares (#823). Undefined for a project scope without a root.
 */
export async function checkoutRecordKey(localConfig: LocalConfig): Promise<string | undefined> {
  switch (localConfig.scope) {
    case 'user':
      return checkoutKey(await canonicalUserHome());
    case 'project':
      return localConfig.projectRoot ? checkoutKey(localConfig.projectRoot) : undefined;
    default: {
      const unhandled: never = localConfig.scope;
      throw new Error(`Unknown scope: ${String(unhandled)}`);
    }
  }
}

/**
 * Remove syntactic aliases such as a trailing separator before keying HOME.
 * Symlink and Windows-case aliases migrate through the sole legacy user record
 * instead of realpath/lowercasing here: macOS exposes `/var` through
 * `/private/var`, and changing that long-standing key would hide records from
 * readers outside pull.
 */
async function canonicalUserHome(): Promise<string> {
  return path.resolve(getUserHome());
}

/**
 * Rewrite a recorded destination below an equivalent spelling of HOME to the
 * spelling this process uses. The record key alone is not enough: delivery
 * hashes are keyed by absolute paths, so a symlink or Windows casing change
 * would otherwise make every previously delivered copy look unrecorded.
 */
async function currentUserPath(recorded: string, currentHome: string, canonicalHome: string): Promise<string> {
  if (!path.isAbsolute(recorded)) return recorded;
  let ancestor = path.resolve(recorded);

  while (true) {
    const resolved = await realpath(ancestor).catch(() => ancestor);
    const comparable = process.platform === 'win32' ? resolved.toLowerCase() : resolved;

    if (comparable === canonicalHome) return path.join(currentHome, path.relative(ancestor, recorded));
    const parent = path.dirname(ancestor);

    if (parent === ancestor) return recorded;
    ancestor = parent;
  }
}

/** Re-key a user record's absolute delivery paths to this process's HOME spelling. */
async function rebaseUserDelivered(record: CheckoutRecord): Promise<void> {
  if (!record.delivered && !record.commandHashes) return;
  const currentHome = path.resolve(getUserHome());
  const resolvedHome = await realpath(currentHome).catch(() => currentHome);
  const canonicalHome = process.platform === 'win32' ? resolvedHome.toLowerCase() : resolvedHome;

  if (record.delivered) record.delivered = await rebaseHashes(record.delivered, currentHome, canonicalHome);

  if (record.commandHashes) record.commandHashes = await rebaseHashes(record.commandHashes, currentHome, canonicalHome);
}

async function rebaseHashes(hashes: DeliveredHashes, currentHome: string, canonicalHome: string): Promise<DeliveredHashes> {
  const rebased: DeliveredHashes = {};

  const entries = await Promise.all(Object.entries(hashes).map(async ([file, hash]) => ({
    file,
    hash,
    current: await currentUserPath(file, currentHome, canonicalHome),
  })));

  // Exact current-spelling entries win when a previous interrupted pull left
  // both them and legacy aliases in the record.
  for (const { file, hash, current } of entries) {
    if (file === current) rebased[file] = hash;
  }

  for (const { hash, current } of entries) {
    if (rebased[current] === undefined) rebased[current] = hash;
  }

  return rebased;
}

/**
 * The checkout record and the key that currently holds it. User-scope state
 * has exactly one logical checkout (HOME), so a sole record written by an
 * older CLI is that checkout even when HOME was spelled differently. An
 * ambiguous legacy state is left alone rather than borrowing another record.
 */
async function checkoutRecordEntry(
  localConfig: LocalConfig,
  state: Pick<State, 'lastPullByWorkspace'>,
): Promise<{ key: string | undefined; storedKey: string | undefined; record: CheckoutRecord | undefined }> {
  if (localConfig.scope === 'user') return userScopeRecordEntry(state);
  const key = await checkoutRecordKey(localConfig);

  if (!key) return { key, storedKey: undefined, record: undefined };
  const exact = state.lastPullByWorkspace?.[key];

  return { key, storedKey: exact ? key : undefined, record: exact };
}

async function userScopeRecordEntry(
  state: Pick<State, 'lastPullByWorkspace'>,
): Promise<{ key: string; storedKey: string | undefined; record: CheckoutRecord | undefined }> {
  const key = await checkoutKey(await canonicalUserHome());
  const exact = state.lastPullByWorkspace?.[key];

  if (exact) {
    await rebaseUserDelivered(exact);

    return { key, storedKey: key, record: exact };
  }

  const entries = Object.entries(state.lastPullByWorkspace ?? {});

  if (entries.length === 1) await rebaseUserDelivered(entries[0][1]);

  return entries.length === 1
    ? { key, storedKey: entries[0][0], record: entries[0][1] }
    : { key, storedKey: undefined, record: undefined };
}

/**
 * The bases push compares this checkout's unedited copies with. `checkout`:
 * the revisions its own record holds (see checkoutBaseRevs); push adds the one
 * its sync reaches to `record`. `shared`: the record holds none, so the shared
 * lastPullRev stands in. `unrecorded` marks a project checkout no pull has
 * recorded, where that revision may be another checkout's (#812). The user
 * scope has one checkout, HOME, so an install from before its record keeps
 * the revisions of its last full and inherited pulls (see homeRevs) until a
 * push or pull creates the record (see userScopeRecord).
 */
export type CheckoutBases =
  | { source: 'checkout'; record: CheckoutRecord; revs: string[] }
  | { source: 'shared'; revs: string[]; unrecorded: boolean };

export async function resolveCheckoutBases(
  localConfig: LocalConfig,
  state: Pick<State, 'lastPullRev' | 'lastInheritedPullRev' | 'lastPullByWorkspace'>,
): Promise<CheckoutBases> {
  const { key, record } = await checkoutRecordEntry(localConfig, state);
  const revs = checkoutBaseRevs(record);

  if (record && revs.length > 0) return { source: 'checkout', record, revs };

  return {
    source: 'shared',
    revs: localConfig.scope === 'user' ? homeRevs(state) : state.lastPullRev ? [state.lastPullRev] : [],
    unrecorded: localConfig.scope === 'project' && key !== undefined && !record,
  };
}

/**
 * The revisions HOME's copies may hold in a user-scope install without a
 * record: the last full pull's and the last inherited pull's, as either may
 * have run last and nothing records which. A copy at either is unedited (#823).
 */
function homeRevs(state: Pick<State, 'lastPullRev' | 'lastInheritedPullRev'>): string[] {
  return [...new Set([state.lastPullRev, state.lastInheritedPullRev])]
    .filter((rev): rev is string => rev !== null && rev !== undefined && rev !== FORCED_FULL_SYNC_REV);
}

/**
 * HOME's record in the user scope's `state`, added from the shared fields when
 * an install from before the record has none: HOME is the scope's only
 * checkout, so lastPullRev is its own revision, and the last inherited pull's
 * one of its push bases (#823).
 */
export async function userScopeRecord(state: State): Promise<CheckoutRecord> {
  const { key, storedKey, record: stored } = await userScopeRecordEntry(state);
  const rev = state.lastPullRev ?? FORCED_FULL_SYNC_REV;
  const pushBaseRevs = homeRevs(state).filter((base) => base !== rev);

  const fromSharedFields: CheckoutRecord = { rev, targets: state.lastPullTargets ?? [] };

  if (pushBaseRevs.length > 0) fromSharedFields.pushBaseRevs = pushBaseRevs;
  const record = stored ?? fromSharedFields;
  const records = { ...state.lastPullByWorkspace };

  if (storedKey && storedKey !== key) delete records[storedKey];
  state.lastPullByWorkspace = { ...records, [key]: record };

  return record;
}

/** The record of the checkout `localConfig`'s pulls deliver into, if any. */
export async function deliveringCheckoutRecord(localConfig: LocalConfig, state?: State): Promise<CheckoutRecord | undefined> {
  return (await checkoutRecordEntry(localConfig, state ?? await loadStateForScope(localConfig))).record;
}

/**
 * How a `once` preparation sees its checkout removed under it (#1424): the
 * `.git` the checkout had when the pass began is gone, or the folder itself
 * when it had none. The pass then stops before its next write phase, so it
 * never creates the folder again, and runs no postDeploy there.
 */
async function watchCheckoutRemoval(root: string): Promise<() => Promise<boolean>> {
  const marker = await pathExists(path.join(root, '.git')) ? path.join(root, '.git') : root;

  return async () => !await pathExists(marker);
}

/**
 * Why a checkout record does not name one complete team delivery for a tool.
 * `pending_full_sync`: a selection command cleared the shared lastPullRev, so
 * the next pull delivers a new selection. `awaiting_full_sync`: a forced full
 * sync elsewhere reset this record. `mixed_revisions`: a push base resolves to
 * another commit than `rev`, so copies may be at either.
 */
export type DeliveryGap = 'no_record' | 'pending_full_sync' | 'awaiting_full_sync' | 'no_baseline'
  | 'tool_not_delivered' | 'unresolved_revision' | 'mixed_revisions';

export type TeamDelivery =
  | { complete: true; key: string; record: CheckoutRecord; commit: string }
  | { complete: false; key: string | undefined; record?: CheckoutRecord; gap: DeliveryGap };

/** The full commit a delivered revision names. A pull that delivers another one records another revision, so the answer stays. */
const deliveredCommits = GitAnswers.of('deliveredCommits', z.string());

/** {@link getHeadCommit} of the revision a checkout record holds, kept by the team clone; null when git cannot resolve it. */
async function deliveredCommit(repo: string, rev: string): Promise<string | null> {
  const [real, stamp] = await Promise.all([realpath(repo).catch(() => null), repositoryStamp(repo)]);
  const read = () => getHeadCommit(repo, rev);

  return real && stamp ? deliveredCommits.answer(JSON.stringify([real, rev]), stamp.stamp, read) : read();
}

/**
 * Whether the checkout `localConfig`'s pulls deliver into holds one complete
 * team delivery for `tool`, and its full commit in the team clone. It decides
 * both whether a workflow-launched session may skip its pull and whether a
 * pass records the team revision it ran with, so the two cannot drift
 * (#1176). Read-only, so never userScopeRecord. `beforeOwnPull` is a session
 * start whose own pull follows and marks what it changes (#1178): a selection
 * change still waiting for that pull leaves the checkout as delivered until then.
 */
export async function teamDelivery(localConfig: LocalConfig, tool: string, options: { beforeOwnPull?: boolean } = {}): Promise<TeamDelivery> {
  const state = await loadStateForScope(localConfig);
  const { key, record } = await checkoutRecordEntry(localConfig, state);

  const gap = (reason: DeliveryGap): TeamDelivery => (record
    ? { complete: false, key, record, gap: reason }
    : { complete: false, key, gap: reason });


  if (!key || !record) return gap('no_record');

  if (state.lastPullRev === null && !options.beforeOwnPull) return gap('pending_full_sync');

  if (record.rev === FORCED_FULL_SYNC_REV) return gap('awaiting_full_sync');

  if (!record.delivered) return gap('no_baseline');

  if (!record.targets.includes(tool)) return gap('tool_not_delivered');
  const commit = await deliveredCommit(localConfig.repo.localPath, record.rev);

  if (!commit) return gap('unresolved_revision');
  const bases = await Promise.all((record.pushBaseRevs ?? []).map((base) => getHeadCommit(localConfig.repo.localPath, base)));

  if (bases.some((base) => base !== commit)) return gap('mixed_revisions');

  return { complete: true, key, record, commit };
}

/**
 * What teamai last wrote at each skill, rule and agent file of the checkout
 * `localConfig`'s pulls deliver into, or undefined when nothing is recorded
 * yet (#822).
 */
export async function deliveredHashes(localConfig: LocalConfig, state?: State): Promise<DeliveredHashes | undefined> {
  return (await deliveringCheckoutRecord(localConfig, state))?.delivered;
}

/**
 * The model and effort each agent copy in that checkout received when teamai
 * last wrote it, by stem and tool (#830). Empty when nothing is recorded.
 * The user scope's and each project checkout's records are separate, as
 * their copies are.
 */
export async function recordedAgentModels(localConfig: LocalConfig, state?: State): Promise<AgentModelRecords> {
  return (await deliveringCheckoutRecord(localConfig, state))?.agentModels ?? {};
}

/**
 * In a repo inside a workspace, keep Claude Code from loading the
 * workspace's instructions (#913): `claudeMdExcludes` in the checkout's
 * `.claude/settings.local.json`, owned through the checkout record. Only
 * where the checkout has the Claude settings folder and a record of its
 * pull, so nothing is created for a member who does not use Claude Code.
 */
async function excludeWorkspaceInstructions(localConfig: LocalConfig, options: GlobalOptions): Promise<void> {
  const { projectRoot } = localConfig;

  if (localConfig.scope !== 'project' || !projectRoot) return;

  try {
    const teamConfig = await loadTeamConfig(localConfig.repo.localPath, localConfig);
    const folders: string[] = [];

    for (const [tool, paths] of Object.entries(teamConfig ? scopedToolPaths(teamConfig, localConfig) : {})) {
      if (baseToolOf(tool) !== 'claude' || isAgentExcluded(localConfig, tool) || !paths?.settings) continue;
      const folder = path.posix.dirname(paths.settings);

      if (!folders.includes(folder) && await pathExists(toolPathUnder(tool, projectRoot, folder))) folders.push(folder);
    }

    if (folders.length === 0) return;
    const key = await checkoutKey(projectRoot);
    const state = await loadStateForScope(localConfig);
    const record = state.lastPullByWorkspace?.[key];

    if (!record) return;
    // A folder this pull skips, such as that of a tool the member stopped syncing, keeps its entries on the record.
    const previous = ownedInstructionExcludesOf(record.claudeMdExcludes, teamConfig ? scopedToolPaths(teamConfig, localConfig).claude?.settings : undefined);
    const written = await syncWorkspaceInstructionExcludes({ projectRoot, folders, previous, dryRun: options.dryRun });

    if (JSON.stringify(written) === JSON.stringify(previous)) return;
    const added = Object.entries(written).some(([folder, entries]) => entries.some((entry) => !(previous[folder] ?? []).includes(entry)));

    if (added) {
      const files = folders.map((folder) => path.join(projectRoot, folder, 'settings.local.json'));
      log.info(`[${installScopeName(localConfig.scope)}] ${options.dryRun ? 'Would exclude' : 'Excluded'} the instructions of the workspace above this repo from Claude Code sessions here (claudeMdExcludes in ${files.join(', ')})`);
    }

    if (options.dryRun) return;

    if (Object.keys(written).length > 0) record.claudeMdExcludes = written;
    else delete record.claudeMdExcludes;
    await saveStateForScope(state, localConfig);
  } catch (e) {
    log.warn(`[${installScopeName(localConfig.scope)}] The workspace's instructions were not excluded from Claude Code sessions here: ${e instanceof Error ? e.message : String(e)}. Run \`teamai pull\` to retry.`);
  }
}

/**
 * Let each tool whose rule folder cell is `grant` (Claude Code) read the rule and agent folders this scope delivers
 * (#1787): the scope's delivered `rules` and `agents` directories in `permissions.additionalDirectories` of the tool's
 * user settings, each for a tool that receives that type, owned through the checkout record. Only user scope needs it: a
 * project's folders sit in the worktree, which the tool reads anyway. While the scope delivers no folder of a type
 * there, what an earlier pull added for it is taken back.
 */
async function grantDeliveredFolders(localConfig: LocalConfig, options: GlobalOptions): Promise<void> {
  if (options.dryRun) return;

  try {
    const state = await loadStateForScope(localConfig);
    const record = await deliveringCheckoutRecord(localConfig, state);
    const teamConfig = await loadTeamConfig(localConfig.repo.localPath, localConfig);

    if (!record || !teamConfig) return;
    const { DeliveredFolders } = await import('./resources/delivered-folders.js');
    const { RuleFolders } = await import('./resources/rule-folders.js');
    const inUserScope = DeliveredFolders.worktreeRoot(localConfig) === null;

    const granting = async (type: 'rules' | 'agents', receiving: readonly string[]): Promise<{ dir: string; settingsFiles: string[] }> => {
      const dir = path.join(DeliveredFolders.root(localConfig, type), type);
      const delivers = inUserScope && (await listDirs(dir)).length > 0;

      const settingsFiles = delivers
        ? receiving
          .filter((tool) => !isAgentExcluded(localConfig, tool) && folderReachOf(tool).reach === 'grant')
          .flatMap((tool) => RuleFolders.grantSettingsFile({ tool, teamConfig, localConfig }) ?? [])
        : [];

      return { dir, settingsFiles };
    };

    const grants = [
      await granting('rules', await rulesReceivingTools(teamConfig, localConfig)),
      await granting('agents', (await getHandler('agents').agentToolDirs(teamConfig, localConfig)).map(({ tool }) => tool)),
    ];

    const previous = record.ruleFolderGrants ?? {};
    const granted: Record<string, string[]> = {};

    for (const settingsFile of new Set([...Object.keys(previous), ...grants.flatMap(({ settingsFiles }) => settingsFiles)])) {
      const dirs = grants.flatMap(({ dir, settingsFiles }) => (settingsFiles.includes(settingsFile) ? [dir] : []));
      const owned = await RuleFolders.grant({ settingsFile, dirs, previous: previous[settingsFile] ?? [] });

      if (owned.length > 0) granted[settingsFile] = owned;
    }

    if (JSON.stringify(granted) === JSON.stringify(previous)) return;

    if (Object.keys(granted).length > 0) record.ruleFolderGrants = granted;
    else delete record.ruleFolderGrants;
    await saveStateForScope(state, localConfig);
  } catch (e) {
    log.warn(`[${installScopeName(localConfig.scope)}] Claude Code may ask before it reads the files of team rule and agent folders: their directories were not added to its settings (${e instanceof Error ? e.message : String(e)}). Run \`teamai pull\` to retry.`);
  }
}

/** `AgentFolders.prune` for `localConfig`'s scope, reading the copies in each tool's agents directory. A failure is said and changes nothing else. */
async function pruneAgentFolders(input: {
  readonly teamConfig: TeamaiConfig;
  readonly localConfig: LocalConfig;
  readonly resolved: readonly ResourceItem[];
  readonly ledger: DeliveryLedger;
  readonly scopeLabel: string;
}): Promise<void> {
  try {
    const { AgentFolders } = await import('./resources/agent-folders.js');
    const copyDirs = (await getHandler('agents').agentToolDirs(input.teamConfig, input.localConfig)).map(({ dir }) => dir);

    await AgentFolders.prune({ localConfig: input.localConfig, kept: input.resolved, copyDirs, ledger: input.ledger });
  } catch (e) {
    log.warn(`[${input.scopeLabel}] The agent folders the team no longer delivers were not removed: ${e instanceof Error ? e.message : String(e)}. Run \`teamai pull\` to retry.`);
  }
}

/** Which children a workspace's checkout was delivered with (#913), for the fast path. */
function setChildren(record: CheckoutRecord, localConfig: LocalConfig): void {
  if (localConfig.scope !== 'project') return;

  if (localConfig.children) record.children = localConfig.children.fingerprint;
  else delete record.children;
}

/** The selection `localConfig` makes a pull deliver for, as the checkout's record keeps it. */
export function deliverySelection(localConfig: LocalConfig): DeliverySelection {
  const { scope, primaryRole, additionalRoles, roleAssignment, stepRole, projects, subscribedTags, excludedSkills, inheritUserScope } = localConfig;
  const lists = Object.entries({ projects, subscribedTags, excludedSkills }).flatMap(([key, values]) => values ? [[key, [...values].sort()]] : []);

  const selection: DeliverySelection = { scope, additionalRoles: [...additionalRoles].sort(), ...Object.fromEntries(lists) };

  if (primaryRole !== undefined) selection.primaryRole = primaryRole;

  if (roleAssignment) selection.rolesAssigned = true;

  if (stepRole !== undefined) selection.stepRole = stepRole;

  if (inheritUserScope !== undefined) selection.inheritUserScope = inheritUserScope;

  return DeliverySelectionSchema.parse(selection);
}

/**
 * The part of a selection that manifest/members.yaml decides (#1186), and the
 * role a workflow copy runs with. The rest changes only through commands that
 * clear lastPullRev; an assignment arrives with a fetch, and a copy's role
 * with no command at all, so the fast path has to compare these itself.
 */
function rolesDeliveredFor(selection: DeliverySelection): Pick<DeliverySelection, 'primaryRole' | 'additionalRoles' | 'rolesAssigned' | 'stepRole'> {
  return { primaryRole: selection.primaryRole, additionalRoles: [...selection.additionalRoles].sort(), rolesAssigned: selection.rolesAssigned ?? false, stepRole: selection.stepRole };
}

/** Put `agentModels` on `record`, leaving the key out while there are none. */
function setAgentModels(record: CheckoutRecord, agentModels: AgentModelRecords): void {
  if (Object.keys(agentModels).length > 0) record.agentModels = agentModels;
  else delete record.agentModels;
}

/** Put what `ledger` delivered on `record`: its copies, and the rule directories pull made, empty too, which says it tracks them. */
function setDelivered(record: CheckoutRecord, ledger: DeliveryLedger): void {
  record.delivered = ledger.hashes;
  record.createdRuleDirs = [...ledger.createdRuleDirs].sort();

  if (Object.keys(ledger.commandHashes).length) record.commandHashes = ledger.commandHashes;
  else delete record.commandHashes;
}

/** The ledger a pull of that checkout starts from (see DeliveryLedger), carrying the pull's `recorder` when it has one. */
async function openCheckoutLedger(localConfig: LocalConfig, state?: State, recorder?: DeliveryRecorder): Promise<DeliveryLedger> {
  const loaded = state ?? await loadStateForScope(localConfig);
  const records = loaded.lastPullByWorkspace ?? {};
  const { storedKey, record } = await checkoutRecordEntry(localConfig, loaded);

  // Only words a kept copy (#993): a record lost to a new key is not this checkout's.
  const otherRecords: DeliveredHashes = Object.assign({}, ...Object.entries(records)
    .filter(([other]) => other !== storedKey)
    .map(([, other]) => other.delivered ?? {}));

  const ledger = openLedger(record?.delivered, record?.agentModels, otherRecords, record?.createdRuleDirs, record?.commandHashes);

  return recorder ? { ...ledger, recorder } : ledger;
}

/**
 * This checkout's delivery record as a ledger, for `teamai remove` and the
 * fast path's cleanups: a copy deleted through `removeDelivered` leaves the
 * record too once `save` runs, as a full pull's removals do (#1577). A
 * checkout with no record gets none, and `save` writes nothing when the
 * record did not change.
 */
export async function editDeliveryRecord(localConfig: LocalConfig): Promise<{ ledger: DeliveryLedger; save: () => Promise<void> }> {
  const ledger = await openCheckoutLedger(localConfig);
  const recorded = (): string => JSON.stringify([ledger.hashes, ledger.commandHashes, [...ledger.createdRuleDirs]]);
  const opened = recorded();

  return {
    ledger,
    save: async () => {
      if (recorded() === opened) return;
      const state = await loadStateForScope(localConfig);
      const record = (await checkoutRecordEntry(localConfig, state)).record;

      if (!record) return;
      setDelivered(record, ledger);
      await saveStateForScope(state, localConfig);
    },
  };
}

/**
 * Rules on the "Already synced" fast path (#946): a CLI upgrade can change
 * what a tool's rule copy should hold while the team repo stays put, as when
 * Kiro and Qoder got their own format. Only a copy still on record as what
 * teamai wrote is rewritten (`RulesHandler.rerenderOutdatedCopies`), and the
 * record follows, so the next pull does not read the new bytes as an edit. A
 * copy the member changed is kept and named, as a full sync names it. A copy
 * with no record is rewritten only while it is the team rule verbatim, and a
 * copy whose path moved within a tool's directory (OMP's flat names) is
 * written at the new path, the old copy being the proof of delivery.
 *
 * The copies an older CLI left where the tool does not read them are
 * reclaimed first (`reclaimLegacyRuleCopies`, #938). That is also what writes
 * a rule whose destination moved, such as WorkBuddy's from `.workbuddy/rules`
 * to `.codebuddy/rules`: the new path has no record to rewrite.
 */
async function rerenderOutdatedRules(
  freshConfig: TeamaiConfig,
  localConfig: LocalConfig,
  items: ResourceItem[],
  scopeLabel: string,
  recorder?: DeliveryRecorder,
): Promise<void> {
  try {
    const key = await checkoutRecordKey(localConfig);
    const state = await loadStateForScope(localConfig);
    const ledger = await openCheckoutLedger(localConfig, state, recorder);
    const handler = getHandler('rules');
    const reclaimed = await handler.reclaimLegacyRuleCopies(freshConfig, localConfig, items, ledger);
    // With no record yet, it still rewrites a copy its bytes prove teamai's.
    const rewritten = key ? await handler.rerenderOutdatedCopies(freshConfig, localConfig, items, ledger) : [];
    reportKept(ledger, scopeLabel);

    if (!key || (reclaimed === 0 && rewritten.length === 0)) return;
    const record = localConfig.scope === 'user' ? await userScopeRecord(state) : state.lastPullByWorkspace?.[key];

    if (record) {
      setDelivered(record, ledger);
      await saveStateForScope(state, localConfig);
    }

    if (rewritten.length > 0) {
      log.success(`[${scopeLabel}] Rewrote ${rewritten.length} rule(s) in their tool's own format: ${rewritten.join(', ')}`);
    }
  } catch (e) {
    log.warn(
      `[${scopeLabel}] Could not check whether delivered rules need their tool's format or a new place: ${e instanceof Error ? e.message : String(e)}. `
      + 'Copies may still be in an older format, or where the tool does not read them; fix the cause, then run `teamai pull`.',
    );
  }
}

/**
 * Agents on the "Already synced" fast path (#830): an agent's model can
 * change while the team repo stays put — a CLI upgrade that resolves an alias
 * an older one wrote literally, and later the member's own alias file or a
 * switched tool — and an older CLI may have rendered a copy differently.
 * Only the agents `agentsToRedeploy` selects are redeployed, through the same
 * `pullItem` a full sync uses, so a copy the member changed is kept. No git work: this
 * runs on every session start. Returns whether it held an agent for its model.
 */
async function redeployAgentsWithChangedModels(
  freshConfig: TeamaiConfig,
  localConfig: LocalConfig,
  roleContext: RolePullContext | null,
  scopeLabel: string,
  revisionField: 'lastPullRev' | 'lastInheritedPullRev',
  reported: Set<string>,
  recorder?: DeliveryRecorder,
): Promise<boolean> {
  try {
    const key = await checkoutRecordKey(localConfig);

    if (!key) return false;
    const desired = await resolveDesiredAgents(freshConfig, localConfig, roleContext);

    // The full sync that met this collision said so and kept the installed agents.
    if (desired.kind === 'conflict') return false;
    const state = await loadStateForScope(localConfig);
    const ledger = await openCheckoutLedger(localConfig, state, recorder);
    const handler = getHandler('agents');
    const redeploy = await handler.agentsToRedeploy(desired.items, freshConfig, localConfig, ledger);

    for (const { item } of redeploy) await handler.pullItem(item, freshConfig, localConfig, ledger);
    // Said as a full sync says it, and the checkout not counted as synced, so
    // the next pull syncs in full and delivers what this one held.
    const held = ledger.held.length > 0;

    if (redeploy.length === 0 && !held) {
      // A copy kept for the member's edit changes nothing on record.
      reportKept(ledger, scopeLabel);

      return false;
    }

    if (held && reportHeldAgents(ledger) > 0) reported.add('model-aliases');
    reportKept(ledger, scopeLabel);
    // A project checkout reaches the fast path only through its own record.
    const record = localConfig.scope === 'user' ? await userScopeRecord(state) : state.lastPullByWorkspace?.[key];

    if (!record) return held;
    setDelivered(record, ledger);
    setAgentModels(record, ledger.agentModels);

    if (held) {
      // What gates this checkout's fast path: a project checkout's own record,
      // reset as a forced full sync resets it, push bases kept; for the user
      // scope, the revision field.
      if (localConfig.scope === 'project' && revisionField === 'lastPullRev') {
        state.lastPullByWorkspace = { ...state.lastPullByWorkspace, ...awaitingFullSync({ [key]: record }) };
      } else {
        state[revisionField] = null;
      }
    }

    await saveStateForScope(state, localConfig);
    // Named by what happened to the copies pull did write, the first reason that applies.
    const written = new Map<RedeployedCopy['reason'], string[]>();

    for (const { item, copies } of redeploy) {
      const wrote = new Set<RedeployedCopy['reason']>();

      for (const copy of copies) {
        if (await readFileSafe(copy.dest) === copy.content) wrote.add(copy.reason);
      }

      const reason = (['model', 'missing', 'render'] as const).find((candidate) => wrote.has(candidate));

      if (reason) written.set(reason, [...written.get(reason) ?? [], item.name]);
    }

    for (const [reason, names] of written) {
      log.success(`[${scopeLabel}] ${REDEPLOYED[reason](names.length)}: ${names.join(', ')}`);
    }

    return held;
  } catch (e) {
    log.warn(
      `[${scopeLabel}] Could not check whether agent models changed: ${e instanceof Error ? e.message : String(e)}. `
      + 'Deployed agents may still carry the previous model; fix the cause, then run `teamai pull --force`.',
    );

    return false;
  }
}

/** How the fast path names the agents it wrote, by why it wrote them. */
const REDEPLOYED: Record<RedeployedCopy['reason'], (count: number) => string> = {
  model: (count) => `Updated the model of ${count} agent(s)`,
  missing: (count) => `Delivered ${count} agent(s) missing from a tool`,
  render: (count) => `Re-rendered ${count} agent(s) an older teamai wrote differently`,
};

/**
 * `records` after a forced full sync: see FORCED_FULL_SYNC_REV. Each keeps
 * what teamai delivered into its checkout, or that checkout's next pull would
 * overwrite the copies its member changed.
 */
function awaitingFullSync(records: Record<string, CheckoutRecord>): Record<string, CheckoutRecord> {
  return Object.fromEntries(Object.entries(records).map(([key, record]) => {
    const pushBaseRevs = checkoutBaseRevs(record).slice(0, MAX_PUSH_BASE_REVS);
    const places = placesRecordOf(record);

    const reset: CheckoutRecord = { rev: FORCED_FULL_SYNC_REV, targets: record.targets };

    if (record.teamRef !== undefined) reset.teamRef = record.teamRef;

    if (record.root !== undefined) reset.root = record.root;

    if (record.delivered) reset.delivered = record.delivered;

    if (record.commandHashes) reset.commandHashes = record.commandHashes;

    if (record.createdRuleDirs) reset.createdRuleDirs = record.createdRuleDirs;

    if (record.agentModels) reset.agentModels = record.agentModels;

    if (record.gitExcludePaths) reset.gitExcludePaths = record.gitExcludePaths;

    if (places) reset.places = places;

    if (record.rootsSeeded) reset.rootsSeeded = true;

    if (record.claudeMdExcludes) reset.claudeMdExcludes = record.claudeMdExcludes;

    if (record.ruleFolderGrants) reset.ruleFolderGrants = record.ruleFolderGrants;

    return [key, pushBaseRevs.length === 0 ? reset : { ...reset, pushBaseRevs }];
  }));
}

/**
 * What a pull did for the checkout it ran in: `delivered` its selection,
 * found it `unchanged` since its last delivery (the fast path), `skipped` it
 * because another teamai held the partition's sync lock past the wait, or
 * `failed` to deliver all of it.
 */
export type PullDelivery = 'delivered' | 'unchanged' | 'skipped' | 'failed';

/** The out-param of `pull`: whether a scope really synced, and what the pull did for the checkout it ran in. */
export type PullOutcome = { completed: boolean; delivery?: PullDelivery };

type PullSyncResult = {
  completed: boolean;
  /** A scope found its checkout delivered already, on the fast path. */
  unchanged?: true;
  docsSyncFailed: boolean;
  agentModelsHeld: boolean;
  teamRepoFailed: boolean;
  resourceSyncFailed: boolean;
  delivery: 'pending' | 'complete' | 'failed';
};

async function pullForScope(
  localConfig: LocalConfig,
  options: GlobalOptions,
  /**
   * Collects what this scope tells the member in its own words, so the
   * post-pull pass does not repeat it. Required rather than optional on
   * `policy`: a call site that forgot it would silently stop recording, which
   * is the failure this mechanism exists to avoid. See `Check.reportedByPull`.
   */
  reported: Set<string>,
  policy: {
    resourceTypes?: readonly ResourceType[];
    revisionField?: 'lastPullRev' | 'lastInheritedPullRev';
    /** What this scope's writers deliver into the project checkout (#915): the project scope's alone. */
    recorder?: DeliveryRecorder;
    /** Whether a `once` preparation's checkout was removed under it: the scope stops before its next write phase (#1424). */
    checkoutRemoved?: () => Promise<boolean>;
  } = {},
  /** Set to `{ completed: true }` on a real (non-dry-run) sync. See pull(). */
  result?: PullSyncResult,
  /** Collects this scope's env resolution for the stages after it (see resolvePullEnv). */
  teamEnvs?: Map<LocalConfig, TeamEnv>,
  instructions?: Map<LocalConfig, InstructionDelivery>,
): Promise<void> {
  const scopeLabel = installScopeName(localConfig.scope);
  const revisionField = policy.revisionField ?? 'lastPullRev';
  const checkoutRemoved = policy.checkoutRemoved ?? (async () => false);

  const targetsField = revisionField === 'lastPullRev'
    ? 'lastPullTargets' as const
    : 'lastInheritedPullTargets' as const;

  // This checkout's key in state.lastPullByWorkspace. Only a project scope
  // delivers into its own checkout, so only its record gates the fast path. The
  // user scope delivers under HOME, which every worktree shares (#807), and
  // records it for push's bases alone, inherited pulls included (#823).
  const recordKey = await checkoutRecordKey(localConfig);
  const workspaceKey = revisionField === 'lastPullRev' && localConfig.scope === 'project' ? recordKey : undefined;

  // Step 1: refresh team repo (git pull, or HTTP /repo materialization)
  const pullSpin = (await spinner(`[${scopeLabel}] Pulling team repo...`)).start();
  let currentRev: string | null = null;
  // A failed submodule update holds the rev back below so the next pull
  // retries (see refreshTeamRepo).
  let submodulesFailed = false;
  // A successful submodule update that moved the tree must bypass the
  // unchanged-rev fast path for THIS run — the parent rev cannot see it (#525).
  let submodulesChanged = false;

  try {
    const refresh = await refreshTeamRepo(localConfig, options);
    currentRev = refresh.version;
    submodulesFailed = refresh.submodulesFailed;

    if (result && submodulesFailed) { result.resourceSyncFailed = true; result.delivery = 'failed'; }

    submodulesChanged = refresh.submodulesChanged;
    const outcome = `[${scopeLabel}] Team repo: ${refresh.label}`;
    pullSpin.succeed(outcome);
    log.debug(outcome);
  } catch (e) {
    const reason = `[${scopeLabel}] Pull failed: ${e instanceof Error ? e.message : String(e)}`;
    pullSpin.fail(reason);
    log.persist(reason);

    if (result) { result.teamRepoFailed = true; result.delivery = 'failed'; }

    // A person's pull reports the failure to its caller; a hook's must never fail the session (#1500).
    const startedByPerson = options.interactive === true && !options.gitHook;

    if (startedByPerson || localConfig.repo.ref !== undefined || options.teamRef !== undefined || e instanceof DetachedRecoveryError) process.exitCode = 1;

    if (options.gitHook && localConfig.scope === 'project') {
      const { recordGitHookFailure } = await import('./git-hook.js');
      const at = new Date().toISOString();
      await recordGitHookFailure(localConfig, e instanceof Error && e.name === TEAM_FETCH_TIMEOUT
        ? { kind: 'fetch-timeout', event: options.gitHook, at, capMs: options.fetchTimeoutMs ?? 0 }
        : { kind: 'fetch-failed', event: options.gitHook, at, error: (e instanceof Error ? e.message : String(e)) });
    }

    return;
  }

  // manifest/members.yaml lives in the repo the refresh above just moved, so the
  // roles read when the config loaded are the previous pull's (#1186).
  // Re-resolving here is what lets a reassignment take effect on the pull that
  // fetches it, rather than on the one after — by which time this pull has
  // recorded the new revision as synced and the fast path skips it.
  // Outside the refresh's try: a failure here is not a failure to fetch.
  // In place: the hooks, MCP and env stages after this scope reconcile the
  // object `pull` holds, and key `teamEnvs`/`instructions` on its identity.
  await refreshRoleAssignment(localConfig);

  // Settle the placement records against the tree just refreshed, before
  // delivery reads them: a placement whose PR has merged becomes a record, one
  // whose file the team deleted stops being one, and in legacy mode one
  // shadowed by a new shared-root file of the same name is withdrawn (#649
  // review, #707).
  // A checkout in self mode or pinned clone may lack files still on the default
  // branch. Settle against origin/<default>, since a dropped record never comes
  // back when that checkout returns to the default branch (#649 review).
  if (!options.dryRun) {
    try {
      const tip = localConfig.repo.kind === 'self' || localConfig.repo.ref !== undefined
        ? `origin/${await getDefaultBranch(localConfig.repo.localPath)}`
        : undefined;

      const recordsState = await loadStateForScope(localConfig);

      if (await reconcilePlacementRecords(localConfig.repo.localPath, recordsState, tip, () => deliversEveryNamespace(localConfig))) {
        await saveStateForScope(recordsState, localConfig);
      }
    } catch (e) {
      log.debug(`[${scopeLabel}] Placement record cleanup skipped: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  // A home the env moves (XDG_CONFIG_HOME, HERMES_HOME, ...) is recorded by the
  // first pull that sees it, so a pull from a hook or a shell without the
  // variable still writes where the tool reads.
  if (!options.dryRun) {
    for (const change of await recordToolHomes('pull')) log.info(`[${scopeLabel}] ${describeToolHomeChange(change)}`);
  }

  // Publish what contribute queued. Here rather than inside the refresh, which
  // returns early for self mode and HTTP: contribute tells the member the next
  // pull will retry, and that has to hold in every mode. pull() holds the
  // partition sync lock across this scope and the lock is not reentrant, so
  // publishing must not try to take it again. Never let it block the pull.
  // Inline (new-worktree hook) it is left to the detached pull after it.
  if (!options.inline) try {
    const queue = await publishQueuedLearnings(localConfig, localConfig.username, { holdsSyncLock: true, dryRun: options.dryRun });

    if (options.dryRun) {
      if (queue.remaining > 0) log.info(`[${scopeLabel}] [dry-run] Would publish ${queue.remaining} queued learning(s)`);
    } else if (queue.published.length > 0) {
      log.success(`Published ${queue.published.length} queued learning(s)`);
    }

    if (queue.remaining > 0 && !options.dryRun) {
      // Say it out loud. A member whose pushes are rejected would otherwise
      // queue notes forever and never hear about it.
      reported.add('pending-learnings');
      log.warn(
        `${queue.remaining} learning(s) are written locally but not published`
        + `${queue.lastError ? `: ${queue.lastError}` : ''}. `
        + 'They stay recallable here; run `teamai doctor` for what to check.',
      );
    }
  } catch (e) {
    log.debug(`publishing queued learnings skipped: ${e instanceof Error ? e.message : String(e)}`);
  }

  // Read teamai.yaml only after the refresh: a clone that lacks it must still
  // be able to fetch it from the remote instead of skipping forever.
  const freshConfig = await loadTeamConfig(localConfig.repo.localPath, localConfig);

  if (!freshConfig) {
    if (result) { result.resourceSyncFailed = true; result.delivery = 'failed'; }

    log.error(`[${scopeLabel}] Team config (teamai.yaml) is missing or cannot be read. Fix it in the team repo and retry.`);
    process.exitCode = 1;

    return;
  }

  // Resolve role-scoped instruction sources before the revision fast path so
  // CLI upgrades can refresh managed instruction blocks without a repo change.
  let roleContext: RolePullContext | null = null;

  try {
    roleContext = await buildRolePullContext(localConfig);
  } catch (e) {
    log.error(`[${scopeLabel}] ${e instanceof Error ? e.message : String(e)}`);

    if (result) { result.resourceSyncFailed = true; result.delivery = 'failed'; }

    return;
  }

  // Hoisted above the revision fast path: the env.yaml shape check has to run
  // even on a pull that skips the sync itself.
  const resourceTypes: readonly ResourceType[] = policy.resourceTypes
    ?? ['skills', 'rules', 'docs', 'env', 'agents'];

  // votes/ (search index) and stats/ (recommendations) live on the
  // teamai-reports orphan branch for non-HTTP repos. Refresh that worktree from
  // origin before the first read, at most once per scope, so pull never ranks
  // or recommends from a stale checkout. A read never publishes a missing
  // branch (the auto-report writer does that), and never falls back to leftover
  // default-branch clone votes/stats after the switch.
  //
  // Hoisted above the revision fast path so the learnings refresh below can run
  // on a fast-returning pull too (#704).
  let reportsReadRoot: Promise<string | undefined> | undefined;

  const resolveReportsReadRoot = (): Promise<string | undefined> => {
    reportsReadRoot ??= (async () => {
      if (!usesBranchWorktree(localConfig)) return localConfig.repo.localPath;

      try {
        const { readableReportsWorktree } = await import('./utils/reports-branch.js');

        return await readableReportsWorktree(localConfig);
      } catch (e) {
        log.debug(`reports worktree unavailable: ${e instanceof Error ? e.message : String(e)}`);

        return undefined;
      }
    })();

    return reportsReadRoot;
  };

  // Recall indexes the skills this member receives, as delivered (#707). When
  // they cannot be resolved (a namespace collision stops the skills sync with
  // its own message), pull keeps the installed skills and the index keeps the
  // skills it holds.
  const skillsToIndex = async (): Promise<IndexedSkills> => {
    try {
      return await indexedSkills(freshConfig, localConfig, roleContext);
    } catch (e) {
      const reason = e instanceof Error ? e.message : String(e);
      log.debug(`[${scopeLabel}] Skills in the search index left as they were: ${reason}`);

      return { kind: 'keep-indexed', reason };
    }
  };

  // Step 3.5: Sync learnings and rebuild the multi-category search index
  // (Phase 1: covers learnings + docs + rules + skills). Both scopes supported.
  //
  // Hoisted into a helper so the revision fast path can run it too. An
  // independent knowledge-branch update never moves main's revision, so a pull
  // that fast-returns on an unchanged main must STILL refresh the learnings
  // branch and rebuild the index — otherwise a member only ever sees their own
  // contributions until `pull --force` (#704). Read-only (`pushIfCreated:false`)
  // and it never publishes, so running it on the fast path cannot flush pending
  // learnings outside the caller's partition sync lock.
  const syncLearningsAndRebuildIndex = async (): Promise<void> => {
    // Inline (new-worktree hook): the detached pull after it does this.
    if (options.dryRun || options.inline) return;
    // The reports checkout refreshes meanwhile: another worktree, branch and
    // lock, so neither waits on the other's fetch. Never rejects.
    const reportsRootReady = resolveReportsReadRoot();

    try {
      // Bring the learnings branch up to date before reading it, or a member
      // only ever sees their own contributions. Read-only: a cold start
      // materializes a local view and never publishes the branch.
      try {
        const { learningsBranch } = await import('./utils/learnings-branch.js');
        const refreshed = await learningsBranch.refresh(localConfig, { pushIfCreated: false });

        // Busy or failed: index what is there.
        if (refreshed.status === 'failed') log.debug(`learnings worktree unavailable: ${refreshed.reason}`);
      } catch (e) {
        log.debug(`learnings worktree unavailable: ${e instanceof Error ? e.message : String(e)}`);
      }

      // What the rebuild is given and cannot resolve: as for a directory it
      // cannot list, the index keeps what it held under each (#1006).
      const unresolved: UnreadableFile[] = [];
      const unresolvedReason = (cause: unknown): string => (cause instanceof Error ? cause.message : String(cause));
      // Without another repository's learnings checkout, if one sits where
      // this project's would (#808): the refusal was warned, and everything
      // else this project has stays indexed.
      const publishedRoots = await indexableLearningsRoots(localConfig, unresolved);
      const docsRepoDir = path.join(localConfig.repo.localPath, 'docs');
      const rulesRepoDir = path.join(localConfig.repo.localPath, 'rules');
      const skillsRepoDir = path.join(localConfig.repo.localPath, 'skills');
      await reportsRootReady;

      // user scope: sync learnings to ~/.teamai/learnings/ (legacy behavior)
      // project scope: use learnings directly from repo
      //
      // Learnings namespace isolation: the flat root .md files are always shared;
      // project subdirectories are synced/indexed only when the active projects
      // select them. `activeLearningsNamespaces` is the set from role∪project
      // resolution (roles contribute none, so effectively the project set).
      const activeLearningsNamespaces = roleContext?.activeNamespaces.learnings ?? [];

      // The names of the learnings one root contributes: root-level shared .md
      // plus active-namespace .md, each relative to that root.
      const countLearnings = async (baseDir: string): Promise<string[]> => {
        if (!await pathExists(baseDir)) return [];
        const names = (await listFiles(baseDir)).filter((f) => f.endsWith('.md'));

        for (const ns of activeLearningsNamespaces) {
          const nsDir = path.join(baseDir, ns);

          if (await pathExists(nsDir)) {
            names.push(
              ...(await listFilesRecursive(nsDir))
                .filter((f) => f.endsWith('.md'))
                .map((f) => path.join(ns, f)),
            );
          }
        }

        return names;
      };

      let learningsCount = 0;
      let effectiveLearningsDir: string | undefined;
      // Every published root feeds the mirror except the mirror itself: it
      // deletes what no source has, so including the destination would stop it
      // ever dropping a learning deleted upstream (#458).
      const mirrorSources = publishedRoots.filter((dir) => dir !== getUserLearningsDir());
      // Count what recall would find, not what every root holds: the same
      // relative path in two roots is one learning, and the index says so too.
      const counted = new Set<string>();

      for (const dir of publishedRoots.filter((root) => !unresolved.some((given) => given.path === root))) {
        // Only for the message: a root that cannot be listed is named by the rebuild.
        for (const name of await countLearnings(dir).catch(() => [])) counted.add(name);
      }

      learningsCount = counted.size;

      if (localConfig.scope === 'user') {
        // The mirror deletes what no source has: with a source left out, it stays as it is.
        if (unresolved.length === 0) {
          try {
            await mirrorLearnings(
              mirrorSources,
              getUserLearningsDir(),
              activeLearningsNamespaces,
            );
          } catch (e) {
            log.warn(`[${scopeLabel}] Could not update the learnings mirror ${getUserLearningsDir()}: ${unresolvedReason(e)}. `
              + 'Recall indexes it as it stands. Fix the cause and run `teamai pull` again.');
          }
        }

        effectiveLearningsDir = await pathExists(getUserLearningsDir()) ? getUserLearningsDir() : undefined;
      } else {
        for (const dir of publishedRoots) {
          if (await pathExists(dir)) { effectiveLearningsDir = dir; break; }
        }
      }

      // teamwiki/ stays inside .teamai/team-repo/ — no copy to project root

      // Build the index when ANY of the four categories has content.
      const hasAnySource =
        effectiveLearningsDir ||
        await pathExists(docsRepoDir) ||
        await pathExists(rulesRepoDir) ||
        await pathExists(skillsRepoDir);

      // Resolve codebase directory (project cwd or team repo)
      const repoCodebaseDir = path.join(localConfig.repo.localPath, 'docs', 'team-codebase');
      const effectiveCodebaseDir = await pathExists(repoCodebaseDir) ? repoCodebaseDir : undefined;

      const indexPath = getProjectSearchIndexPath(localConfig);

      // An index already on disk follows the last source away (#1006): left
      // alone, it would keep serving what the member no longer receives.
      if (hasAnySource || effectiveCodebaseDir || await pathExists(indexPath)) {
        const { buildIndex, dropIndexesAfterRebuild } = await import('./utils/search-index.js');
        // Other checkouts' indexes: this checkout's rebuild goes ahead without them.
        await dropIndexesAfterRebuild(localConfig)
          .catch((cause: unknown) => log.warn(`[${scopeLabel}] Could not remove the search indexes of this project's other checkouts: ${unresolvedReason(cause)}. `
            + 'Recall there may return what you no longer receive until you fix the cause and run `teamai pull` in each.'));

        // The docs and rules pull delivers here, not the whole trees (#707).
        // A set that cannot be resolved counts as given and unreadable, whole:
        // the build reads nothing under it and keeps what it indexed there.
        const docFiles = await resolveDesiredDocs(localConfig.repo.localPath, roleContext?.inactiveDocsNamespaces ?? [])
          .then(({ files }): readonly string[] | undefined => files, (cause: unknown) => {
            unresolved.push({ path: docsRepoDir, reason: unresolvedReason(cause) });

            return undefined;
          });

        const ruleFiles = await indexedRuleFiles(freshConfig, localConfig, roleContext)
          .catch((cause: unknown) => {
            unresolved.push({ path: rulesRepoDir, reason: unresolvedReason(cause) });

            return undefined;
          });

        const elapsed = await buildIndex({
          // The queue comes first: a contribution that could not be published
          // yet stays recallable, and a queued edit wins over the published copy.
          // Then every published root, so nothing is indexed from one directory
          // that happened to be picked.
          // Each directory is given as is: the build tells one that is not
          // there from one it cannot list.
          learningsDirs: [
            pendingLearningsDir(localConfig),
            ...(localConfig.scope === 'user' ? [getUserLearningsDir()] : []),
            ...publishedRoots,
          ],
          learningsNamespaces: activeLearningsNamespaces,
          docsDir: docsRepoDir,
          docFiles,
          rulesDir: rulesRepoDir,
          ruleFiles,
          skills: await skillsToIndex(),
          unreadable: unresolved,
          children: localConfig.children?.fingerprint,
          codebaseDir: undefined, // codebase now served by teamwiki/ graph engine
          voteScope: localConfig,
          indexPath,
        });

        if (learningsCount > 0) {
          log.success(`Synced ${learningsCount} learnings (index: ${elapsed}ms)`);
        } else {
          log.debug(`[${scopeLabel}] Built multi-category search index in ${elapsed}ms`);
        }
      }
    } catch (e) {
      log.debug(`Learnings/index sync skipped: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      // Done before the caller lets the partition sync lock go.
      await reportsRootReady;
    }
  };

  // Agents the user explicitly switched to one of this team's model profiles
  // follow catalog updates; other agents are never touched by a pull.
  let modelCatalogHint: string | undefined;

  try {
    const { syncTeamModelProfiles } = await import('./models-cmd.js');
    modelCatalogHint = await syncTeamModelProfiles(localConfig, { dryRun: options.dryRun });
  } catch (error) {
    log.warn(`[${scopeLabel}] Team model profiles were not updated: ${error instanceof Error ? error.message : String(error)}`);
  }

  // Before anything probes which tools this checkout has; once, like a new
  // worktree's post-checkout. A record saved before seeding existed reads as
  // never seeded; a missing original checkout leaves the marker unset so a
  // later pull retries when that checkout is restored.
  let rootsSeeded = false;

  if (workspaceKey && localConfig.projectRoot && !options.dryRun) {
    const state = await loadStateForScope(localConfig);
    const record = state.lastPullByWorkspace?.[workspaceKey];

    if (!record?.rootsSeeded) {
      const { seedInheritedCheckoutRoots } = await import('./project-agent-root.js');
      const seedResult = await seedInheritedCheckoutRoots(localConfig.projectRoot);
      rootsSeeded = seedResult !== 'source-missing';

      if (rootsSeeded && record) {
        record.rootsSeeded = true;
        await saveStateForScope(state, localConfig);
      }
    }
  }

  const deliverCommands = async (ledger: DeliveryLedger): Promise<number> => {
    if (localConfig.repo.kind === 'http') return 0;
    const { recorder } = policy;

    try {
      const namespaces = roleContext ? roleContext.activeNamespaces.commands ?? [] : 'legacy';
      const count = await syncCommands(installOf(freshConfig, localConfig), localConfig.repo.localPath, namespaces, { ...ledger, recorder }, !!options.dryRun);

      if (count && !options.dryRun) log.success(`[${scopeLabel}] Updated ${count} slash command file(s)`);

      return count;
    } catch (error) {
      recorder?.failed('commands');
      log.warn(`[${scopeLabel}] Failed to sync slash commands: ${error instanceof Error ? error.message : String(error)}`);

      if (result) { result.resourceSyncFailed = true; result.delivery = 'failed'; }

      return 0;
    }
  };

  // Step 1b: Skip sync if the repo version hasn't changed since last pull
  let currentTargets: string[] | null = null;
  let currentPlaces: PlacesRecord | null = null;

  if (!options.force && !options.dryRun && !submodulesChanged) {
    try {
      const state = await loadStateForScope(localConfig);

      // The shared revision still gates the fast path: `lastPullRev = null` is
      // how exclude, tags, roles, projects, init and bootstrap force a full sync.
      const recorded = workspaceKey
        ? state.lastPullByWorkspace?.[workspaceKey]
        : { rev: state[revisionField], targets: state[targetsField], teamRef: undefined };

      // A checkout record without `gitExcludePaths`, from an older CLI, has no
      // list of what pull delivered into it yet: only a full sync writes one (#915).
      const listed = !workspaceKey || !policy.recorder
        || state.lastPullByWorkspace?.[workspaceKey]?.gitExcludePaths !== undefined;

      if (!listed) log.debug(`[${scopeLabel}] No record of the delivered paths yet, syncing`);
      // A workspace's children can change their selection without a team
      // commit: the record names the children it delivered (#913).
      const sameChildren = !workspaceKey || state.lastPullByWorkspace?.[workspaceKey]?.children === localConfig.children?.fingerprint;

      if (!sameChildren) log.debug(`[${scopeLabel}] The workspace's children changed, syncing`);
      const checkout = (await checkoutRecordEntry(localConfig, state)).record;

      // A change in manifest/members.yaml arrives with the fetch and can leave
      // the checked-out revision where it was — a pinned workspace reads
      // origin/<default> for it (#1186). A local selection change clears
      // lastPullRev instead; an assignment has no command to do that, so the
      // roles the record delivered for gate the fast path: which ones, and
      // whether the team assigned them, since holding none then filters where
      // a bare config does not. Only the roles: the rest of the selection is
      // compared by nothing else either, and a config edited by hand kept the
      // fast path before. A record without a selection is from an older CLI
      // and is read as unchanged.
      const sameRoles = checkout?.selection === undefined
        || isDeepStrictEqual(rolesDeliveredFor(checkout.selection), rolesDeliveredFor(deliverySelection(localConfig)));

      if (!sameRoles) log.debug(`[${scopeLabel}] The roles delivered for changed, syncing`);
      // An older release that skipped folders it could not read listed them (#1791). This one reads every folder type,
      // so it delivers them now, not on the team's next commit.
      const sameSkipped = (checkout?.skippedFolders ?? []).length === 0;

      if (!sameSkipped) log.debug(`[${scopeLabel}] The last pull skipped folders this release reads, syncing`);

      if (currentRev && state[revisionField] === currentRev && recorded?.rev === currentRev && recorded.teamRef === localConfig.repo.ref && listed && sameChildren && sameRoles && sameSkipped) {
        currentTargets = await getInstalledResourceTargets(freshConfig, localConfig);
        const previousTargets = recorded.targets;
        const syncedTargets = new Set(previousTargets ?? []);

        const targetSetMatches = previousTargets !== undefined
          && previousTargets.length === currentTargets.length
          && currentTargets.every((target) => syncedTargets.has(target));

        // A tool whose skills directory moved (a recorded home changed) is still
        // a target by name: compare the directories too.
        currentPlaces = await placesOf(installOf(freshConfig, localConfig));
        const recordedPlaces = placesRecordOf(checkout);

        if (targetSetMatches && recordedPlaces === undefined) log.debug(`[${scopeLabel}] No record of the skills directories yet, syncing`);

        const selectedSkills = async (): Promise<ReadonlySet<string>> => {
          const desired = await resolveDesiredSkills(freshConfig, localConfig, roleContext);

          return new Set(desired.kind === 'conflict' ? [] : desired.items.map((item) => item.name));
        };

        const codexSplit = targetSetMatches && await codexSkillsSplit(freshConfig, localConfig, await deliveredHashes(localConfig, state), selectedSkills);

        if (codexSplit) log.debug(`[${scopeLabel}] Codex has team skills in two directories, syncing`);

        if (targetSetMatches && recordedPlaces !== undefined && !codexSplit
          && await placesUnmoved({ places: recordedPlaces, sessionToolHomes: checkout?.sessionToolHomes }, currentPlaces)) {
          if (await checkoutRemoved()) return;
          log.success(`[${scopeLabel}] Already synced at ${currentRev}, skipping`);
          // 即使 repo 未变化，仍部署 CLI 内置资源（确保 CLI 升级后新版本 agent/rules 生效）
          const skipRecall = !isRecallEnabled(localConfig, freshConfig);
          // The fast path's writers add what they write to the delivered paths (#915).
          const { recorder } = policy;

          try {
            const { deployBuiltinAgents } = await import('./builtin-agents.js');
            await deployBuiltinAgents(freshConfig, localConfig, { skipRecall, recorder, record: { kind: 'fast-path', delivered: await deliveredHashes(localConfig, state) } });
          } catch {}

          try { const { deployBuiltinRules } = await import('./builtin-rules.js'); await deployBuiltinRules(freshConfig, localConfig, { skipRecall, recorder }); } catch {}

          if (skipRecall) await removeRecallFilesQuietly(freshConfig, localConfig, scopeLabel);

          try {
            const { deployBuiltinSkills } = await import('./builtin-skills.js');
            await deployBuiltinSkills(freshConfig, localConfig, { recorder });
          } catch (e) {
            warnStubNotDeployed(scopeLabel, e);
          }

          // Refresh the managed instruction blocks as well. A CLI upgrade may
          // move a target or ship a new recall block while the team repo SHA
          // and tool target set remain unchanged.
          // An earlier release's copy of a team rule named teamai-context
          // holds the path the instructions go to; reclaim it first (#945).
          if (resourceTypes.includes('rules')) {
            try {
              const record = await editDeliveryRecord(localConfig);
              await getHandler('rules').reclaimReservedRuleCopies(freshConfig, localConfig, record.ledger);
              await record.save();
            } catch (error) {
              log.warn(`[${scopeLabel}] The earlier copy of the team rule teamai-context was not reclaimed: ${error instanceof Error ? error.message : String(error)}. Run \`teamai pull --force\` to retry.`);
            }
          }

          const delivery = await syncManagedInstructions(freshConfig, localConfig, roleContext, scopeLabel, false, recorder);
          instructions?.set(localConfig, delivery);
          // Same reason: a machine that already pulled a tombstone with an older
          // CLI keeps the copies that CLI failed to delete, and its stored rev
          // never moves again. Re-run the cleanup so the upgrade reaches it (#576).
          const tombstoned = await editDeliveryRecord(localConfig);
          await cleanupTombstonedResources(freshConfig, localConfig, scopeLabel, tombstoned.ledger);
          await deliverCommands(tombstoned.ledger);
          await tombstoned.save();

          // Same reason: a CLI that moves a tool's user team rules into a file
          // only it reads (Codex's AGENTS.md, #938; ZCode, DeepSeek Harness,
          // OpenClaw, Pi and JoyCode, #946) writes that block here, and
          // Hermes' SOUL.md block, which an older project pull overwrote.
          if (resourceTypes.includes('rules')) {
            // A plain pull runs this path again, so it is the retry for each step.
            let items: ResourceItem[] | undefined;

            try {
              ({ items } = await resolveDesiredRules(freshConfig, localConfig, roleContext));
            } catch (error) {
              log.warn(`[${scopeLabel}] Could not resolve the team rules, so no OpenCode rules glob, older rule copy or, in user scope, tool's own rules file (such as ~/.codex/AGENTS.md) was updated: ${error instanceof Error ? error.message : String(error)}. Run \`teamai pull\` to retry.`);
            }

            if (items !== undefined) {
              try {
                await getHandler('rules').syncUserRulesFiles(freshConfig, localConfig, items);
              } catch (error) {
                // A file that fails is named by syncUserRulesFiles.
                log.warn(`[${scopeLabel}] No tool's own user rules file (such as ~/.codex/AGENTS.md or ~/.zcode/AGENTS.md) was updated: ${error instanceof Error ? error.message : String(error)}. Run \`teamai pull\` to retry.`);
              }

              // Same reason: a CLI that moves OpenCode's rules globs writes them
              // to their new config file and reclaims the old ones (#946).
              try {
                await getHandler('rules').activateOpencodeInstructions(freshConfig, localConfig, items);
              } catch (error) {
                log.warn(`[${scopeLabel}] OpenCode's rules globs were not updated: ${error instanceof Error ? error.message : String(error)}. Run \`teamai pull\` to retry.`);
              }

              // Same reason: a CLI that gives a tool its own rules format must
              // re-render the copies an older one wrote verbatim, and reclaim the
              // ones it left where the tool does not read them (#938, #946).
              await rerenderOutdatedRules(freshConfig, localConfig, items, scopeLabel, recorder);
            }
          }

          // The repo has not moved, but an agent's model may have (#830).
          if (resourceTypes.includes('agents')) {
            if (await redeployAgentsWithChangedModels(freshConfig, localConfig, roleContext, scopeLabel, revisionField, reported, recorder) && result) {
              result.agentModelsHeld = true;
              result.delivery = 'failed';
            }
          }

          // A repo that has not moved can still carry a malformed env.yaml, or
          // scope a variable this CLI version now withholds; the Step 2 env
          // branch below is unreachable from here.
          if (resourceTypes.includes('env')) {
            await reconcileEnvForUnchangedRepo(freshConfig, localConfig, roleContext, teamEnvs);
          }

          // The knowledge branch has its own history: a teammate's contribution
          // moves teamai-learnings without touching main, so main's revision is
          // an unchanged "already synced" here. Refresh it and rebuild the index
          // on the fast path too, or an ordinary pull never surfaces a teammate's
          // learning until `pull --force` (#704).
          await syncLearningsAndRebuildIndex();
          await syncWorkflows(localConfig, freshConfig, !!options.dryRun, scopeLabel, recorder);

          if (result && result.delivery !== 'failed') { result.delivery = 'complete'; result.unchanged = true; }

          return;
        }

        log.debug(`[${scopeLabel}] Repo unchanged; resource target set changed, syncing`);
      }
    } catch {
      // If rev check fails, proceed with full sync
      log.debug(`[${scopeLabel}] Rev check failed, proceeding with full sync`);
    }
  }

  // Mention unused team model profiles only when the repo moved, not on
  // every already-synced pull.
  if (modelCatalogHint) log.info(`[${scopeLabel}] ${modelCatalogHint}`);

  const excludedSkills = new Set(usesMemberFilters(localConfig) ? localConfig.excludedSkills ?? [] : []);

  // What teamai last wrote into this checkout: a copy changed since is kept,
  // and this pull's writes are recorded when the state is saved (#822).
  // A dry run's writers report what they would write, for its preview of the block.
  const ledger = await openCheckoutLedger(localConfig, undefined, policy.recorder);
  const previousRecord = (await checkoutRecordEntry(localConfig, await loadStateForScope(localConfig))).record;
  const unpinnedRef = localConfig.repo.ref === undefined ? previousRecord?.teamRef : undefined;

  const reportKeptCopies = (): number => {
    if (unpinnedRef) {
      for (const { dest } of ledger.kept) warnKeptAfterUnpin(scopeLabel, dest, unpinnedRef);
    }

    return reportKept(ledger, scopeLabel);
  };

  let revisionRemovals: RemovedTeamResources | undefined;

  if ((localConfig.repo.ref !== undefined || previousRecord?.teamRef !== undefined) && currentRev) {
    for (const previous of checkoutBaseRevs(previousRecord)) {
      if (previous === currentRev) continue;

      if (!await getHeadCommit(localConfig.repo.localPath, previous)) {
        log.debug(`[${scopeLabel}] Skipped team ref removals at ${previous}: the revision is unavailable in the team clone`);
        continue;
      }

      const removed = await removedTeamResources(localConfig.repo.localPath, previous, currentRev);
      revisionRemovals ??= { skills: new Set(), rules: new Set(), agents: new Set() };

      for (const type of ['skills', 'rules', 'agents'] as const) {
        for (const name of removed[type]) revisionRemovals[type].add(name);
      }
    }
  }

  // Not the fast path: each writer's report replaces its delivered paths (#915).
  policy.recorder?.fullSync();
  // The tools this sync delivers to, before a copy can make another tool installed: that one is new to the next pull.
  currentTargets ??= await getInstalledResourceTargets(freshConfig, localConfig);

  // Step 2: Sync each resource type
  let totalSynced = 0;
  let docsSyncFailed = false;
  let desiredSkillNames: Set<string> | null = null;
  // Set when two active namespaces collide on a skill: skills are neither
  // installed nor cleaned up this run.
  let skillsHeld = false;
  // Set when a workspace holds a skill back (#913): no tool took it this run.
  let workspaceHeldSkills = false;
  // Set on the same collision among agents.
  let agentsHeld = false;
  // The agents this pull resolved for the scope, whose folders stay; null when it did not sync agents.
  let resolvedAgents: ResourceItem[] | null = null;
  // Set when an agent's model could not be resolved in some tool (#830). Its
  // cause may be the member's own (their aliases override, the switch state),
  // which they fix without a new team revision, so the next pull must sync
  // again to deliver what was held.
  let agentModelsHeld = false;
  // Set when a file of the member's own holds a team resource back (#993):
  // the next pull must sync again, so it delivers once the file is gone.
  let membersFilesKept = false;
  let knownRepoSkillNames: Set<string> | null = null;
  // name → team-repo source dirs, for the data-safety check in Step 3b cleanup.
  let knownRepoSkillSources: Map<string, readonly string[]> | null = null;
  // Root skills (no namespace) are the tag catalog: one of them removed by
  // either cleanup phase still means `tags subscribe` brings it back (#911).
  let rootRepoSkillNames: Set<string> | null = null;

  for (const type of resourceTypes) {
    if (await checkoutRemoved()) return;
    const handler = getHandler(type);

    if (type === 'rules') {
      const rulesHandler = getHandler('rules');
      const { items, replaced, skippedByTags } = await resolveDesiredRules(freshConfig, localConfig, roleContext);

      if (options.dryRun) {
        if (items.length > 0) {
          log.info(`[${scopeLabel}] [dry-run] Would sync ${items.length} rule(s)${skippedByTags > 0 ? ` (skipped ${skippedByTags} by tags)` : ''}`);
        }

        await reportWouldKeep(rulesHandler, items, freshConfig, localConfig, ledger, scopeLabel, 'rules');
        ledger.recorder?.succeeded('rules');
      } else {
        // Always call pullAllRules, even with an empty set: it also cleans up
        // stale local rule files and deactivates the OpenCode instructions glob
        // when the team's last rule is removed. Guarding on items.length > 0
        // would leak those artifacts on the machine after upstream deletion.
        await rulesHandler.pullAllRules(freshConfig, localConfig, items, replaced, ledger);
        // A rule it failed to write has said so already (see DeliveryRecorder).
        ledger.recorder?.succeeded('rules');

        if (ledger.failed.splice(0).length > 0) {
          membersFilesKept = true;

          if (result) { result.resourceSyncFailed = true; result.delivery = 'failed'; }
        }

        if (items.length > 0) {
          // A member whose rules tools are all fail-closed (WorkBuddy 5.7-only,
          // #1290) or not installed gets the truth, not a count of rules no
          // tool took.
          if ((await rulesReceivingTools(freshConfig, localConfig)).length > 0) {
            log.success(`[${scopeLabel}] Synced ${items.length} rule(s)${skippedByTags > 0 ? ` (skipped ${skippedByTags} by tags)` : ''}`);
          } else {
            log.info(`[${scopeLabel}] Held ${items.length} rule(s): no installed tool reads rules in this scope`);
          }
        }

        if (reportKeptCopies() > 0) membersFilesKept = true;
      }

      totalSynced += items.length;
      continue;
    }

    if (type === 'env') {
      // Resolved from the root file plus the active namespace files, and run
      // even when the root file is absent or empty: rewriting env.sh from the
      // resolved set is what removes a deactivated namespace's variables. A
      // file that cannot be used, or a name defined twice, keeps env.sh as is.
      const teamEnv = await resolvePullEnv(localConfig, roleContext, teamEnvs);
      const variables = deliverableEnvVariables(teamEnv);

      if (!variables) {
        if (!options.dryRun) {
          try {
            await new EnvHandler().registerUnresolvedScope(freshConfig, localConfig, [...declaredSecretKeys(teamEnv.declarations) ?? []]);
          } catch (error) {
            if (result) { result.resourceSyncFailed = true; result.delivery = 'failed'; }

            throw error;
          }
        }

        if (result) { result.resourceSyncFailed = true; result.delivery = 'failed'; }

        continue;
      }

      const countLabel = `${variables.length} env variable(s)`;

      if (options.dryRun) {
        if (variables.length > 0) log.info(`[${scopeLabel}] [dry-run] Would sync ${countLabel}`);
      } else {
        // A failed write or registration keeps the scope's row: only an env
        // that could not be resolved (above) is registered as loading none.
        try {
          if (await new EnvHandler().writeResolvedEnv(variables, freshConfig, localConfig, keptFromUserScope(localConfig, teamEnv, variables))) {
            log.success(`[${scopeLabel}] Synced ${countLabel} to ${getDataHome(localConfig)}/env.sh`);
          }
        } catch (error) {
          if (result) { result.resourceSyncFailed = true; result.delivery = 'failed'; }

          process.exitCode = 1;
          throw error;
        }
      }

      if (variables.length > 0) totalSynced += 1;
      continue;
    }

    if (type === 'docs') {
      // A declared namespace reaches only members with it active (#707), and
      // the mirror runs even when nothing is delivered: removing stale local
      // docs and a deactivated namespace's unchanged copies both need it.
      const docsHandler = getHandler('docs');

      try {
        const desired = await resolveDesiredDocs(localConfig.repo.localPath, roleContext?.inactiveDocsNamespaces ?? []);
        const fileCount = desired.files.length;
        const destination = resolveDocsDestination(freshConfig, localConfig);

        // A mirror that is a link of the member's is never walked, not even to count or preview (#993).
        if (await isLinkedDocsRoot(destination)) {
          log.warn(`[${scopeLabel}] ${options.dryRun ? '[dry-run] ' : ''}${describeLinkedDocsRoot(destination, 'pull')}`);

          if (!options.dryRun) membersFilesKept = true;
          // The member's, so none of it is teamai's to keep out of git.
          ledger.recorder?.succeeded('docs');
          continue;
        }

        if (fileCount === 0 && await docsHandler.countDocFiles(destination) === 0
          && (await listStaleDocDirectories(desired.sourceDir, destination)).length === 0) {
          ledger.recorder?.succeeded('docs');
          continue;
        }

        if (options.dryRun) {
          log.info(`[${scopeLabel}] [dry-run] Would sync ${fileCount} docs and remove stale local docs`);
          const members = await membersDocs(desired, destination, localConfig.repo.localPath);

          for (const file of members) {
            log.info(`[${scopeLabel}] [dry-run] Would keep ${path.join(destination, file)}: ${notTeamaisReason(`docs/${file}`)}.`);
          }

          if (!await isTeamDocsDirectory(destination, localConfig.repo.localPath)) {
            for (const file of deliveredDocFiles(desired, members)) ledger.recorder?.report('docs', path.join(destination, file));
          }
        } else {
          if (await checkoutRemoved()) return;

          if (await docsHandler.pullDocs(desired, freshConfig, localConfig, ledger.recorder) > 0) membersFilesKept = true;
          log.success(`[${scopeLabel}] Synced ${fileCount} docs`);
        }

        ledger.recorder?.succeeded('docs');
        totalSynced += fileCount;
      } catch (e) {
        ledger.recorder?.failed('docs');
        docsSyncFailed = true;

        if (result) { result.docsSyncFailed = true; result.delivery = 'failed'; }

        log.warn(`[${scopeLabel}] Failed to sync docs: ${e instanceof Error ? e.message : String(e)}`);

        if (!options.dryRun) {
          const state = await loadStateForScope(localConfig);
          state[revisionField] = null;
          await saveStateForScope(state, localConfig);
        }
      }

      continue;
    }

    // Skills: directory (role namespace) first, then tags, union of both
    let items: ResourceItem[];
    let skippedByTags = 0;

    if (type === 'skills') {
      const desired = await resolveDesiredSkills(freshConfig, localConfig, roleContext);

      if (desired.kind === 'conflict') {
        // Only skills stop: nothing is installed or swept for them this run.
        log.warn(`[${scopeLabel}] ${describeDeliveryConflict(desired)}. Skills were not updated this run; the installed ones are kept.`);
        skillsHeld = true;
        ledger.recorder?.failed('skills');

        if (result) { result.resourceSyncFailed = true; result.delivery = 'failed'; }

        continue;
      }

      items = desired.items;
      skippedByTags = desired.skippedByTags;

      for (const skill of desired.shadowed) log.warn(`[${scopeLabel}] ${describeShadowedSkill(skill)}`);
      // A skill a workspace holds back keeps its installed copy (#913).
      desiredSkillNames = new Set([...items.map((i) => i.name), ...desired.held]);
      workspaceHeldSkills = desired.held.length > 0;
      knownRepoSkillNames = new Set(desired.teamItems.map((i) => i.name));
      knownRepoSkillSources = new Map();

      // Every team copy of a name: the root's and each namespace's, any of which the installed copy may be.
      for (const item of desired.teamItems) knownRepoSkillSources.set(item.name, [...knownRepoSkillSources.get(item.name) ?? [], item.sourcePath]);

      // A workspace's copy may come from any member's source of the name (#913).
      for (const [name, sources] of desired.memberSources) {
        knownRepoSkillSources.set(name, [...new Set([...knownRepoSkillSources.get(name) ?? [], ...sources])]);
      }

      rootRepoSkillNames = new Set(desired.teamItems.filter((i) => !i.namespace).map((i) => i.name));
    } else if (type === 'agents') {
      const desired = await resolveDesiredAgents(freshConfig, localConfig, roleContext);

      if (desired.kind === 'conflict') {
        // Only agents stop; the revocation pass below sees the same collision
        // and leaves them alone too.
        log.warn(`[${scopeLabel}] ${describeDeliveryConflict(desired)}. Agents were not updated this run; the installed ones are kept.`);
        agentsHeld = true;
        ledger.recorder?.failed('agents');

        if (result) { result.resourceSyncFailed = true; result.delivery = 'failed'; }

        continue;
      }

      items = desired.items;
      resolvedAgents = items;
    } else {
      items = await handler.scanTeamForPull(freshConfig, localConfig);
    }

    if (items.length === 0) {
      if (type === 'skills' || type === 'agents') ledger.recorder?.succeeded(type);
      continue;
    }

    // Collect existing local resource names before pulling
    const existingNames = await getExistingLocalNames(type, items, freshConfig, localConfig);

    if (options.dryRun) {
      const added = items.filter(i => !existingNames.has(i.name));
      const updated = items.filter(i => existingNames.has(i.name));
      // The agents the real pull would hold for their model, said as it says them.
      let held = 0;

      if (type === 'agents') {
        await getHandler('agents').queueModelHolds(items, freshConfig, localConfig, ledger);
        held = reportHeldAgents(ledger, scopeLabel);
      }

      if (added.length > 0 && type === 'skills') {
        log.info(`[${scopeLabel}] [dry-run] Would pull ${items.length} ${type} (${added.length} new, ${updated.length} updated)`);
        log.dim(`    new: ${added.map(i => i.name).join(', ')}`);
      } else if (held > 0) {
        log.info(`[${scopeLabel}] [dry-run] Would pull ${items.length - held} ${type} (${held} held)`);
      } else {
        log.info(`[${scopeLabel}] [dry-run] Would pull ${items.length} ${type}`);
      }

      if (options.verbose) {
        for (const item of items) {
          log.dim(`  ${item.name}`);
        }
      }

      if (type === 'skills' || type === 'agents') {
        await reportWouldKeep(handler, items, freshConfig, localConfig, ledger, scopeLabel, type);

        // A held agent keeps the copies it has: the preview keeps their lines.
        if (held > 0) ledger.recorder?.failed(type);
        ledger.recorder?.succeeded(type);
      } else {
        await reportWouldKeep(handler, items, freshConfig, localConfig, ledger, scopeLabel);
      }
    } else {
      // Skills and agents land in a tool's own directory, which a brand-new
      // member may not have yet. The handler skips such a tool by design and
      // only logs at debug, so counting the team repo's items here would report
      // a success the disk contradicts (#585). Docs, rules and env are excluded
      // from this branch entirely — they are written to team-owned locations
      // that the copy creates. hooks/mcp have no tool-path field to probe, so
      // they keep reporting unconditionally.
      const needsToolRoot = type === 'skills' || type === 'agents';

      const canReceive = !needsToolRoot
        || (await getInstalledResourceTargets(freshConfig, localConfig, type)).length > 0;

      // A copy changes no tool's answer but that of a tool sharing it (locate.test.ts), so one answer per tool serves every item.
      await locatingOnce(async () => {
        for (const item of items) await handler.pullItem(item, freshConfig, localConfig, ledger);
      });

      // A copy it failed to write has said so already (see DeliveryRecorder).
      if (type === 'skills' || type === 'agents') ledger.recorder?.succeeded(type);

      // A copy that failed (each said as it happened) leaves the pull unsynced, as a kept file of the
      // member's does: the revision stays, and the next pull is a full one that retries it.
      if (ledger.failed.splice(0).length > 0) {
        membersFilesKept = true;

        if (result) { result.resourceSyncFailed = true; result.delivery = 'failed'; }
      }

      // Agents whose model cannot be resolved reach no tool: said once per reason, and not counted as synced.
      if (ledger.held.length > 0) agentModelsHeld = true;
      const held = ledger.held.length > 0 ? reportHeldAgents(ledger) : 0;

      if (held > 0) reported.add('model-aliases');

      if (canReceive) {
        if (type === 'skills') {
          logSyncDetail(type, items, existingNames, !!options.verbose, scopeLabel, skippedByTags);
        } else if (held > 0) {
          log.success(`[${scopeLabel}] Synced ${items.length - held} ${type} (${held} held)`);
        } else {
          log.success(`[${scopeLabel}] Synced ${items.length} ${type}`);
        }
      }

      if (reportKeptCopies() > 0) membersFilesKept = true;
    }

    totalSynced += items.length;
  }

  // Skills this pull removes because they are no longer delivered here, named
  // in one line at the end of Step 3b so a member learns where they went (#911).
  const undeliveredSkills = new Set<string>();
  let rootSkillUndelivered = false;

  if (await checkoutRemoved()) return;

  totalSynced += await deliverCommands(ledger);

  // Step 3: Clean up tombstoned resources
  if (!options.dryRun) {
    await cleanupTombstonedResources(freshConfig, localConfig, scopeLabel, ledger, revisionRemovals, unpinnedRef);

    if (roleContext) {
      if (!skillsHeld) {
        const removed = await cleanupInactiveNamespaceSkills(
          freshConfig,
          localConfig,
          desiredSkillNames ?? roleContext.activeSkillNames,
          roleContext.inactiveSkillNames,
          roleContext.inactiveSkillSources,
          ledger,
        );

        // A directory byte-identical to its inactive-namespace source is
        // removed here, before Step 3b can see it. When the repo also holds
        // that skill at the root, the tag channel can bring it back, so the
        // recovery hint must fire for this removal too, not only Step 3b's.
        for (const name of removed) {
          undeliveredSkills.add(name);

          if (rootRepoSkillNames?.has(name)) rootSkillUndelivered = true;
        }
      }

      // Same revocation for agents: a role change must remove the previous
      // role's agents, not just stop deploying them.
      await getHandler('agents').cleanupInactiveNamespaces(
        freshConfig,
        localConfig,
        roleContext.activeNamespaces.agents,
        ledger,
      );
    }
  }

  if (await checkoutRemoved()) return;

  // Step 3b: Clean up local skills not in the desired union set (role + tags)
  if (!options.dryRun && desiredSkillNames && knownRepoSkillNames) {
    const install = installOf(freshConfig, localConfig);
    const removedByTeam = new Set([...await getHandler('skills').readTombstones(localConfig), ...revisionRemovals?.skills ?? []]);

    for (const tool of Object.keys(install.toolPaths)) {
      const skillsDir = writable(await locate(tool, 'skills', install))?.path ?? null;

      if (skillsDir === null) continue;
      // On record here, in a directory no other install writes, and not a skill
      // the team removed, which Step 3 has judged and named already.
      const alone = await writesSkillsAlone(tool, install);

      const isOtherTeamsSkill = (name: string, dir: string): boolean =>
        alone && !removedByTeam.has(name) && recordedUnder(ledger.previous ?? {}, dir).length > 0;

      if (readsCodexSharedSkills(tool)) {
        const swept = (name: string, dir: string): boolean =>
          !desiredSkillNames.has(name) && (knownRepoSkillNames.has(name) || isOtherTeamsSkill(name, dir));

        for (const name of await sweepSharedSkillCopies(localConfig, swept, ledger, scopeLabel)) {
          if (excludedSkills.has(name)) continue;
          undeliveredSkills.add(name);

          if (rootRepoSkillNames?.has(name)) rootSkillUndelivered = true;
        }
      }

      if (!await pathExists(skillsDir) || !(await stat(skillsDir)).isDirectory()) continue;

      const localDirs = await listDirs(skillsDir);

      for (const dir of localDirs) {
        if (BUILTIN_SKILL_NAMES.has(dir)) continue;

        if (desiredSkillNames.has(dir)) continue;
        const skillDir = path.join(skillsDir, dir);

        if (!knownRepoSkillNames.has(dir)) {
          // A skill an earlier pull delivered from a team repo this checkout no
          // longer pulls, as after `init <other team> --force` (#1501): only the
          // record proves it teamai's, so only an unchanged copy goes.
          if (!isOtherTeamsSkill(dir, skillDir)) continue;

          if (!await removeUndeliveredSkillCopy(localConfig, { dir: skillDir, name: dir }, ledger, scopeLabel)) continue;
          undeliveredSkills.add(dir);
          log.debug(`[${scopeLabel}] Removed skill ${dir} from ${tool}: no longer delivered here`);
          continue;
        }

        // Same data-safety gate as cleanupInactiveNamespaceSkills: never delete a
        // deployed skill that differs from its team-repo source (local edits or
        // unpushed files). Keep + warn instead of silently destroying work.
        if (!await safeToRemoveAgainstAny(skillDir, knownRepoSkillSources?.get(dir))) {
          warnOnce(`[${scopeLabel}] Kept skill "${dir}" (${tool}): it has local changes or unpushed files not in the team repo (or could not be verified). Push or back them up, then delete it manually.`);
          continue;
        }

        if (await keepsTrackedCopy(skillDir)) continue;

        if (!await mayDeleteSkillCopy(localConfig, skillDir)) continue;
        await removeDelivered(ledger, skillDir);

        if (excludedSkills.has(dir)) {
          log.debug(`Removed excluded skill ${dir} from ${tool}`);
        } else {
          undeliveredSkills.add(dir);

          if (rootRepoSkillNames?.has(dir)) rootSkillUndelivered = true;
          log.debug(`Removed skill ${dir} from ${tool}: no longer delivered here`);
        }
      }

      // Old releases could leave namespace-nested copies behind. Pull now
      // installs skills flat, but remove an excluded nested copy as well.
      if (excludedSkills.size > 0) {
        for (const namespace of localDirs) {
          const namespaceDir = path.join(skillsDir, namespace);

          // A top-level skill is not a namespace; never traverse into it.
          if (await pathExists(path.join(namespaceDir, 'SKILL.md'))) continue;

          for (const skillName of await listDirs(namespaceDir)) {
            if (!excludedSkills.has(skillName) || BUILTIN_SKILL_NAMES.has(skillName)) continue;
            const nestedSkillDir = path.join(namespaceDir, skillName);

            if (!await pathExists(path.join(nestedSkillDir, 'SKILL.md'))) continue;

            // A name is no proof: the member's own skill can sit in a folder
            // of theirs. Only teamai's copy goes (#993); pull never delivers
            // here, so the member's stays without a line on every pull.
            if (await judgeRemoval(ledger.previous, nestedSkillDir, skillOrigin(localConfig.repo.localPath, skillName)) !== 'remove') {
              log.debug(`Kept ${nestedSkillDir}: it is not teamai's copy of the excluded skill ${skillName}`);
              continue;
            }

            if (await keepsTrackedCopy(nestedSkillDir)) continue;

            if (!await mayDeleteSkillCopy(localConfig, nestedSkillDir)) continue;
            await removeDelivered(ledger, nestedSkillDir);
            log.debug(`Removed excluded skill ${namespace}/${skillName} from ${tool}`);
          }
        }
      }
    }
  }

  if (undeliveredSkills.size > 0) {
    const hint = roleContext && rootSkillUndelivered
      ? ' While the team uses roles or projects, root skills arrive only through a tag: `teamai tags subscribe <tag>`.'
      : '';

    log.info(`[${scopeLabel}] Removed ${undeliveredSkills.size} skill(s) no longer delivered here: ${[...undeliveredSkills].join(', ')}.${hint}`);
  }

  if (totalSynced === 0 && !docsSyncFailed) {
    log.info(`[${scopeLabel}] No resources to sync`);
  }

  // Step 3.5: Sync learnings and rebuild the multi-category search index
  // (Phase 1: covers learnings + docs + rules + skills). Both scopes supported.
  // Defined above the revision fast path so it runs on a fast-returning pull too
  // (#704); see `syncLearningsAndRebuildIndex`.
  await syncLearningsAndRebuildIndex();

  if (await checkoutRemoved()) return;
  // Steps 3.6-3.8: Deliver team culture, shared instructions and the recall block.
  const delivery = await syncManagedInstructions(freshConfig, localConfig, roleContext, scopeLabel, options.dryRun, ledger.recorder);
  instructions?.set(localConfig, delivery);

  if (await checkoutRemoved()) return;
  // Step 4: Deploy CLI built-in skills
  // What they write is delivered too (#915); a deployment that failed says so.
  // A dry run only reports what they would write, for the block's preview.
  const { recorder } = ledger;
  const { dryRun } = options;
  let stubFailed = false;

  try {
    const { deployBuiltinSkills } = await import('./builtin-skills.js');
    const deployed = await deployBuiltinSkills(freshConfig, localConfig, { recorder, dryRun, toolsMissingSkills: ledger.toolsMissingSkills });

    if (deployed > 0 && !dryRun) {
      log.debug(`[${scopeLabel}] Deployed ${deployed} built-in skill(s)`);
    }
  } catch (e) {
    stubFailed = true;
    recorder?.failed('builtin');

    if (!dryRun) warnStubNotDeployed(scopeLabel, e);
  }

  // Step 4.5: Deploy CLI built-in rules
  try {
    const { deployBuiltinRules } = await import('./builtin-rules.js');
    const skipRecall = !isRecallEnabled(localConfig, freshConfig);
    const deployed = await deployBuiltinRules(freshConfig, localConfig, { skipRecall, recorder, dryRun, toolsMissingRules: ledger.toolsMissingRules, ledger });

    if (deployed > 0 && !dryRun) {
      log.debug(`[${scopeLabel}] Deployed built-in rules to ${deployed} tool(s)`);
    }
  } catch (e) {
    recorder?.failed('builtin');
    log.debug(`[${scopeLabel}] Built-in rules deployment skipped: ${e instanceof Error ? e.message : String(e)}`);
  }

  // Step 4.6: Deploy CLI built-in agents (e.g. teamai-recall subagent)
  try {
    const { deployBuiltinAgents } = await import('./builtin-agents.js');
    const skipRecall = !isRecallEnabled(localConfig, freshConfig);

    const deployed = await deployBuiltinAgents(freshConfig, localConfig, {
      skipRecall, recorder, dryRun, toolsMissingAgents: ledger.toolsMissingAgents, record: { kind: 'full-sync', ledger },
    });

    if (deployed > 0 && !dryRun) {
      log.debug(`[${scopeLabel}] Deployed built-in agents to ${deployed} location(s)`);
    }
  } catch (e) {
    recorder?.failed('builtin');
    log.debug(`[${scopeLabel}] Built-in agents deployment skipped: ${e instanceof Error ? e.message : String(e)}`);
  }

  if (!isRecallEnabled(localConfig, freshConfig)) await removeRecallFilesQuietly(freshConfig, localConfig, scopeLabel, dryRun);
  recorder?.succeeded('builtin');

  // Step 4.7: the copies of a namespace's agents once it holds AGENT.md, and of agents no longer delivered here; then, once every agent copy this pull removes is gone, the agent folders that neither a resolved agent nor a copy left names.
  if (!dryRun && resolvedAgents !== null) {
    await getHandler('agents').removeNowFolderCopies(freshConfig, localConfig, resolvedAgents, ledger);
    const removedByTeam = new Set([...await getHandler('agents').removedStems(freshConfig, localConfig), ...revisionRemovals?.agents ?? []]);
    await getHandler('agents').removeUndeliveredCopies(freshConfig, localConfig, resolvedAgents, ledger, removedByTeam);
    await pruneAgentFolders({ teamConfig: freshConfig, localConfig, resolved: resolvedAgents, ledger, scopeLabel });
  }

  if (await checkoutRemoved()) return;
  // Step 4b: Record where each tool took skills, rules, instruction blocks and
  // agents, once they and the built-ins had their chance at the new place, and
  // name the places a tool left.
  const current = currentPlaces ?? await placesOf(installOf(freshConfig, localConfig));
  let syncedPlaces: PlacesRecord | undefined;
  let syncedSessionToolHomes: SessionToolHomes | undefined;

  if (!options.dryRun && resourceTypes.includes('skills')) {
    const previous = (await checkoutRecordEntry(localConfig, await loadStateForScope(localConfig))).record;
    // A resource a collision held, or this pull did not sync, keeps the places recorded before.
    const syncedCurrent: PlacesRecord = { blocks: current.blocks };

    if (!skillsHeld) syncedCurrent.skills = current.skills;

    if (resourceTypes.includes('rules')) syncedCurrent.rules = current.rules;

    if (!agentsHeld) syncedCurrent.agents = current.agents;
    ({ places: syncedPlaces, sessionToolHomes: syncedSessionToolHomes } = await recordPlaces({
      previous,
      current: syncedCurrent,
      incomplete: {
        skills: workspaceHeldSkills || stubFailed ? new Set(Object.keys(current.skills ?? {})) : ledger.toolsMissingSkills,
        rules: ledger.toolsMissingRules,
        blocks: new Set(Object.keys(current.blocks ?? {}).filter((tool) => !delivery.reached.includes(tool))),
        agents: ledger.toolsMissingAgents,
      },
      scopeLabel,
    }));

    if (skillsHeld) syncedSessionToolHomes = previous?.sessionToolHomes;
  }

  // Record the revision only after every resource and knowledge phase has had
  // a chance to run. Inherited pulls use an independent marker so a partial,
  // safe sync can never suppress a later full user-scope pull.
  // A failed docs mirror must be retried even when the team revision is unchanged.
  if (!options.dryRun) {
    const state = await loadStateForScope(localConfig);
    let deliveredRev = currentRev;

    if (deliveredRev === null) {
      try {
        deliveredRev = await getHeadRev(localConfig.repo.localPath);
      } catch {
        deliveredRev = null;
      }
    }

    const previousRev = state[revisionField];

    // Skills or agents a collision held stay at the revisions push compared
    // them with before this pull: read those before the marker moves below, so
    // the new record keeps them, as push keeps its own (#823).
    const heldBases = (skillsHeld || agentsHeld) && recordKey
      ? await resolveCheckoutBases(localConfig, state)
      : undefined;

    const keptBases = heldBases && (heldBases.source === 'checkout' || localConfig.scope === 'user')
      ? heldBases.revs.filter((rev) => rev !== deliveredRev).slice(0, MAX_PUSH_BASE_REVS)
      : [];

    const syncedTargets = currentTargets
      ?? await getInstalledResourceTargets(freshConfig, localConfig);

    if (!docsSyncFailed) {
      if (revisionField === 'lastPullRev') {
        state.lastPull = new Date().toISOString();
      }

      // A failed submodule update keeps the previous rev so the next pull
      // retries the update (see refreshTeamRepo); so does a held agent, or a
      // team resource a member's own file holds back.
      if (!submodulesFailed && !agentModelsHeld && !membersFilesKept) state[revisionField] = deliveredRev;
      state[targetsField] = syncedTargets;
    }

    const complete = !docsSyncFailed && !submodulesFailed && !agentModelsHeld && !membersFilesKept;

    if (recordKey && deliveredRev && (!complete || revisionField === 'lastInheritedPullRev')) {
      // An inherited pull moves HOME's skills, rules and agents, not the rest,
      // and an incomplete one keeps its marker for a retry, yet both delivered
      // those at deliveredRev: add it to the push bases and keep the record's
      // rev, or push reads the untouched copies as edits (#823).
      const record = localConfig.scope === 'user'
        ? await userScopeRecord(state)
        : state.lastPullByWorkspace?.[recordKey] ?? { rev: FORCED_FULL_SYNC_REV, targets: syncedTargets };

      if (localConfig.scope === 'project' && localConfig.projectRoot) record.root = localConfig.projectRoot;

      if (rootsSeeded) record.rootsSeeded = true;
      setChildren(record, localConfig);
      record.selection = deliverySelection(localConfig);
      delete record.skippedFolders;
      addPushBaseRev(record, deliveredRev);
      setDelivered(record, ledger);
      record.places = syncedPlaces;
      delete record.skillDirs;
      record.sessionToolHomes = syncedSessionToolHomes;

      if (localConfig.repo.ref !== undefined) record.teamRef = localConfig.repo.ref;
      else delete record.teamRef;
      setAgentModels(record, ledger.agentModels);

      // Not advancing the revision is not enough when this checkout was at it
      // already (`pull --force`, or after an older CLI's pull): miss the fast
      // path outright, so a pull after the member's file is gone delivers.
      if (membersFilesKept) {
        if (workspaceKey) record.rev = FORCED_FULL_SYNC_REV;
        else state[revisionField] = null;
      }

      state.lastPullByWorkspace = { ...state.lastPullByWorkspace, [recordKey]: record };
    } else if (recordKey && deliveredRev) {
      // A forced full sync (lastPullRev cleared) leaves every other checkout
      // out of date too: reset their records so each one does its own full
      // sync, instead of only the first checkout to pull, keeping the base its
      // push needs to tell a teammate's update from the member's edit (#812).
      // A new revision resets nothing: a checkout recorded at an older one
      // already misses the fast path. Records of removed worktrees are dropped.
      // The user scope's state holds no other checkout.
      const live = workspaceKey && localConfig.projectRoot
        ? await liveCheckoutRecords(localConfig.projectRoot, state.lastPullByWorkspace)
        : undefined;

      const others = previousRev === null && live ? awaitingFullSync(live) : live;
      // The delivered paths are rewritten after the last writer of this pull
      // (see syncDeliveredGitExclude): until then, the checkout's previous ones.
      const storedRecord = (await checkoutRecordEntry(localConfig, state)).record;
      const gitExcludePaths = storedRecord?.gitExcludePaths;
      const seeded = rootsSeeded || storedRecord?.rootsSeeded;
      const claudeMdExcludes = storedRecord?.claudeMdExcludes;
      const ruleFolderGrants = storedRecord?.ruleFolderGrants;

      const record: CheckoutRecord = { rev: deliveredRev, targets: syncedTargets };

      setDelivered(record, ledger);

      if (localConfig.repo.ref !== undefined) record.teamRef = localConfig.repo.ref;

      if (localConfig.scope === 'project' && localConfig.projectRoot) record.root = localConfig.projectRoot;

      if (syncedPlaces) record.places = syncedPlaces;

      if (syncedSessionToolHomes) record.sessionToolHomes = syncedSessionToolHomes;

      if (gitExcludePaths) record.gitExcludePaths = gitExcludePaths;

      if (seeded) record.rootsSeeded = true;

      if (claudeMdExcludes) record.claudeMdExcludes = claudeMdExcludes;

      if (ruleFolderGrants) record.ruleFolderGrants = ruleFolderGrants;

      setChildren(record, localConfig);
      record.selection = deliverySelection(localConfig);
      setAgentModels(record, ledger.agentModels);
      state.lastPullByWorkspace = {
        ...others,
        [recordKey]: keptBases.length > 0 ? { ...record, pushBaseRevs: keptBases } : record,
      };
    }

    await saveStateForScope(state, localConfig);
  }

  // Step 5: Auto-report usage data — handled centrally in pull() to avoid
  // double-truncation when both user and project scopes share events.
  // (no-op here; see pull() for the unified reporting logic)

  // Step 6: Show skill recommendations, among the skills Step 2 delivers
  if (!options.silent && !options.dryRun && desiredSkillNames) {
    try {
      const { listFiles: listStatsFiles, readFileSafe: readStatsFile } = await import('./utils/fs.js');
      const { getRecommendations, displayRecommendations } = await import('./skill-recommend.js');
      // stats/ is read from the refreshed reports worktree (see resolveReportsReadRoot).
      const reportsRoot = await resolveReportsReadRoot();
      const statsDir = reportsRoot ? path.join(reportsRoot, 'stats') : undefined;
      const files = statsDir ? await listStatsFiles(statsDir) : [];
      const teamStats = [];

      for (const file of files) {
        if (!file.endsWith('.yaml')) continue;
        const content = await readStatsFile(path.join(statsDir!, file));

        if (!content) continue;

        try {
          const parsed = parseUserStats(content);

          if (parsed) teamStats.push(parsed);
        } catch { /* skip */ }
      }

      if (teamStats.length > 0) {
        const recs = await getRecommendations(teamStats, desiredSkillNames);
        displayRecommendations(recs);
      }
    } catch {
      // Recommendations are optional — don't fail pull
    }
  }

  // Every checkout of the repo keeps `workspaces/<id>/` in the shared data home
  // (search index, managed MCP, hook records, resource cache), and a removed worktree's stays
  // behind. A full sync records its own root there and drops the directories of
  // checkouts that are gone, after taking back the hooks they recorded in HOME
  // (#1787); the fast path probes none (#808, #993).
  if (localConfig.scope === 'project' && localConfig.projectRoot && !options.dryRun) {
    try {
      const { pruneWorkspaceDirs, writeWorkspaceRoot } = await import('./utils/partition.js');
      const { releaseRemovedCheckoutHooks } = await import('./hooks.js');
      await writeWorkspaceRoot(getDataHome(localConfig), localConfig.projectRoot);
      await releaseRemovedCheckoutHooks(freshConfig, localConfig);
      const removed = await pruneWorkspaceDirs(getDataHome(localConfig), localConfig.projectRoot);

      if (removed.length > 0) log.debug(`[${scopeLabel}] removed ${removed.length} directory(ies) of removed worktrees`);
    } catch (e) {
      log.debug(`[${scopeLabel}] workspace prune skipped: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  if (await checkoutRemoved()) return;
  await syncWorkflows(localConfig, freshConfig, !!options.dryRun, scopeLabel, recorder);

  // A real sync ran to completion for this scope. The "Already synced" fast path
  // and every error/skip path return before here, and dry-run is excluded so a
  // preview never reports completion (#702 follow-up).
  // A held agent is not delivered either (#830).
  if (result && agentModelsHeld) { result.agentModelsHeld = true; result.delivery = 'failed'; }

  if (result && !options.dryRun && !docsSyncFailed && !agentModelsHeld) {
    result.completed = true;

    if (membersFilesKept) result.delivery = 'failed';
    else if (result.delivery !== 'failed') result.delivery = 'complete';
  }
}

/**
/**
 * Compile culture.md frontmatter + body into a CLAUDE.md injection block.
 *
 * The culture.md file uses gray-matter frontmatter for structured data (company,
 * team) and markdown body for prose guidelines.
 *
 * Returns null if the culture.md cannot be parsed or has no useful content.
 */
export function compileCulture(raw: string): string | null {
    let parsed: ReturnType<typeof parseMatter>;

    try {
        parsed = parseMatter(raw);
    } catch {
        return null;
    }

    const fm = CultureFrontmatterSchema.safeParse(parsed.data);

    if (!fm.success) return null;

    const frontmatter: CultureFrontmatter = fm.data;
    const lines: string[] = [];

    // Company section
    if (frontmatter.company) {
        const c = frontmatter.company;
        lines.push(`## Company: ${c.name}`);

        if (c.mission) lines.push(`**Mission:** ${c.mission}`);

        if (c.vision) lines.push(`**Vision:** ${c.vision}`);

        if (c.values && c.values.length > 0) {
            lines.push(`**Values:** ${c.values.join(', ')}`);
        }

        lines.push('');
    }

    // Team section
    if (frontmatter.team) {
        const t = frontmatter.team;
        lines.push(`## Team: ${t.name}`);

        if (t.mission) lines.push(`**Mission:** ${t.mission}`);

        if (t.goals && t.goals.length > 0) {
            lines.push('**Goals:**');

            for (const g of t.goals) {
                lines.push(`- ${g}`);
            }
        }

        lines.push('');
    }

    // Body: include all prose content as-is
    const body = parsed.content.trim();

    if (body) {
        lines.push(body);
        lines.push('');
    }

    if (lines.length === 0) return null;

    const block = [
        TEAMAI_CULTURE_START,
        '<!-- DO NOT EDIT: This section is auto-managed by teamai -->',
        '',
        '## Team Culture (teamai)',
        '',
        ...lines,
        TEAMAI_CULTURE_END,
    ].join('\n');

    return block;
}

/**
 * Merge one or more claudemd markdown files into a single CLAUDE.md injection block.
 *
 * Unlike compileCulture(), no frontmatter parsing — content is injected as-is.
 * Returns null if all contents are empty.
 */
export function compileClaudemd(contents: string[]): string | null {
    const parts = contents.flatMap((c) => {
        const trimmed = c.trim();

        return trimmed ? [trimmed] : [];
    });

    if (parts.length === 0) return null;

    return [
        TEAMAI_CLAUDEMD_START,
        '<!-- DO NOT EDIT: This section is auto-managed by teamai -->',
        '',
        parts.join('\n\n'),
        '',
        TEAMAI_CLAUDEMD_END,
    ].join('\n');
}

/**
 * The culture, shared-instruction and recall blocks this member gets in this
 * scope: the same text whether a pull writes it to a file or a session hook
 * adds it to the prompt (#945). A block whose source cannot be read is left
 * undefined, so a write keeps what is there.
 */
export async function resolveInstructionBlocks(
  config: TeamaiConfig,
  localConfig: LocalConfig,
  roleContext: RolePullContext | null,
): Promise<{ blocks: InstructionBlocks; claudemdFiles: number }> {
  const culturePath = path.join(localConfig.repo.localPath, 'culture.md');
  const recallEnabled = isRecallEnabled(localConfig, config);

  const blocks: InstructionBlocks = {
    recall: recallEnabled ? await compileRecallRulesBlock(config.language, localConfig.repo.localPath) : null,
    directRecall: recallEnabled ? await compileDirectRecallRulesBlock(config.language, localConfig.repo.localPath) : null,
  };

  try {
    const cultureContent = await readRegularFile(culturePath, 'utf8');
    blocks.culture = compileCulture(cultureContent) ?? undefined;

    if (blocks.culture === undefined) {
      log.warn(`Skipped team culture sync because ${culturePath} is empty or invalid`);
    }
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === FILE_NOT_FOUND_ERROR_CODE) {
      blocks.culture = null;
    } else {
      log.warn(`Failed to read team culture from ${culturePath}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  let claudemdFiles = 0;

  try {
    const { contents } = await collectClaudemdFiles(localConfig, roleContext);
    blocks.claudemd = compileClaudemd(contents);
    claudemdFiles = contents.length;
  } catch (e) {
    log.debug(`Shared instructions sync skipped: ${e instanceof Error ? e.message : String(e)}`);
  }

  return { blocks, claudemdFiles };
}

/**
 * Deliver the culture, shared-instruction and recall blocks to every installed
 * tool's target, and strip them from files no installed tool loads them from
 * (#945). Runs on the "Already synced" fast path too, so a CLI upgrade that
 * moves a target or ships a new recall block takes effect without a repo
 * change. A target whose tool has the `teamai-recall` subagent gets the block
 * that calls it; any other gets the one that runs `teamai recall` directly.
 * A dry run reports the files it would change.
 */
interface InstructionDelivery {
  blocks: InstructionBlocks;
  reached: string[];
}

async function syncManagedInstructions(
  config: TeamaiConfig,
  localConfig: LocalConfig,
  roleContext: RolePullContext | null,
  scopeLabel: string,
  dryRun = false,
  recorder?: DeliveryRecorder,
): Promise<InstructionDelivery> {
  const { blocks, claudemdFiles } = await resolveInstructionBlocks(config, localConfig, roleContext);
  const resolved = await resolveInstructionTargets(config, localConfig);
  const { targets, opencodeFallback, opencodeFallbackStale } = resolved;

  if (opencodeFallback && opencodeFallbackStale) {
    log.warn(`[${scopeLabel}] OpenCode reads the team instructions from ${opencodeFallback}, its fallback while ~/.config/opencode/AGENTS.md does not exist, but teamai no longer updates them there: Claude Code is excluded or not installed. Create that AGENTS.md to have teamai deliver them to OpenCode's own file, or remove the teamai blocks from ${opencodeFallback}.`);
  } else if (opencodeFallback) {
    log.info(`[${scopeLabel}] OpenCode reads the team instructions from ${opencodeFallback}, its fallback while ~/.config/opencode/AGENTS.md does not exist, so teamai lists no second copy in its instructions. OpenCode V2, which reads neither, gets them from ~/.config/opencode/teamai-context.md through teamai's plugin. Create that AGENTS.md to have teamai list OpenCode's own file instead.`);
  }

  // Retired files are cleaned after hook reconciliation, using the delivery
  // results from this pass. A failed replacement must keep its working copy.
  const plan = await planInstructionFiles(targets, blocks);

  for (const warning of plan.warnings) log.warn(`[${scopeLabel}] ${warning}`);
  const { report, failures, files } = await applyInstructionPlan(plan, { dryRun });

  for (const line of report) {
    if (dryRun) log.info(`[dry-run] ${line}`);
    else if (line.startsWith('Removed')) log.info(`[${scopeLabel}] ${line}: no installed tool loads them from this file`);
    else log.debug(line);
  }

  for (const failure of failures) log.warn(`[${scopeLabel}] ${failure}`);

  if (recorder) await reportInstructionFiles(recorder, targets, files);
  let opencodeReady = true;

  try {
    const registered = await registerOpencodeContext(config, localConfig, resolved, dryRun, files);

    if (registered && dryRun) log.info(`[dry-run] ${registered}`);
    else if (registered) log.debug(registered);
    // Beside the Claude fallback V1 reads CLAUDE.md, so no entry is wanted; nor
    // on V2, whose teamai plugin reads the file (#915).
    const { opencodeDeliversThroughPlugin } = await import('./opencode-hooks.js');

    if (!dryRun && !opencodeFallback && targets.some((target) => target.tools.includes('opencode'))
      && Object.values(blocks).some(Boolean) && !await opencodeDeliversThroughPlugin(config, localConfig)) {
      const { opencodeContextReference, readOpencodeInstructionList } = await import('./resources/opencode-config.js');
      const target = targets.find((candidate) => candidate.tools.includes('opencode'))!;
      const { config: file, entry } = opencodeContextReference(target.path, localConfig.scope, resolveBaseDir(localConfig));
      opencodeReady = (await readOpencodeInstructionList(file))?.includes(entry) ?? false;
    }
  } catch (e) {
    opencodeReady = false;
    log.warn(`[${scopeLabel}] Failed to list the team instructions in OpenCode's config: ${e instanceof Error ? e.message : String(e)}. Run \`teamai doctor\`, which names the config file and the entry to add by hand.`);
  }

  // Hook targets (Pi, OMP, Hermes, Codex) are reported after the hooks are
  // reconciled, since that is what installs their extensions and plugins.
  const reached = targets.filter((target) => files.some((file) => file.path === target.path
    && ['current', 'written', 'removed', ...(dryRun ? ['would-write', 'would-remove'] : [])].includes(file.status)))
    .flatMap((target) => target.tools).filter((tool) => tool !== 'opencode' || opencodeReady);

  if (dryRun || reached.length === 0) return { blocks, reached };

  if (blocks.culture) log.success('Synced team culture');

  if (blocks.claudemd) log.success(`[${scopeLabel}] Synced shared instructions (${claudemdFiles} file(s))`);

  return { blocks, reached };
}

/**
 * The `teamai-context` files teamai owns and that hold its blocks after this
 * pass, as delivered (#915). An owned path with no blocks, a file of the
 * member's teamai left alone (`blocked`) and a configured `claudemd` (the
 * team's file) are not; a write that failed fails the writer.
 */
async function reportInstructionFiles(
  recorder: DeliveryRecorder,
  targets: readonly InstructionTarget[],
  files: readonly { path: string; status: string }[],
): Promise<void> {
  for (const file of files) {
    if (file.status === 'failed') recorder.failed('instructions');
    const target = targets.find((candidate) => candidate.path === file.path);

    if (!target?.owned) continue;

    // A dry run's `would-write` is the file it would write with its blocks (#915).
    if (file.status === 'would-write' || (file.status === 'written' || file.status === 'current') && await holdsInstructionBlocks(file.path)) {
      recorder.report('instructions', file.path);
    }
  }

  recorder.succeeded('instructions');
}

/** `body` between the recall markers, with the line that says teamai keeps it. */
function recallBlock(body: string): string {
    return [TEAMAI_RECALL_RULES_START, '<!-- DO NOT EDIT: This section is auto-managed by teamai -->', '', body, '', TEAMAI_RECALL_RULES_END].join('\n');
}

/**
 * The recall block for a tool without the `teamai-recall` subagent (#945):
 * the agent runs `teamai recall` itself. Same markers as
 * compileRecallRulesBlock, so every reader and remover treats both alike.
 * The text is `block-direct.md` of the recall folder that applies with the
 * team repo at `repoPath` (#1787), in `language` when it has that file;
 * teamai ships it in English only.
 */
export async function compileDirectRecallRulesBlock(language?: 'en' | 'zh', repoPath?: string): Promise<string> {
    const { recallTexts } = await import('./builtin-rules.js');

    return recallBlock((await recallTexts(language, repoPath)).directBlock);
}

/**
 * Build the CLAUDE.md block that instructs the main conversation to:
 *   1. Invoke the `teamai-recall` subagent before starting any task that
 *      involves code changes / troubleshooting / design.
 *   2. Declare which doc_ids were actually consulted at task completion.
 *
 * Delivered to the instruction targets of tools with the subagent (an
 * `agents` path) — see syncManagedInstructions. The text is `block.md` of the
 * recall folder that applies with the team repo at `repoPath` (#1787);
 * `teamai.yaml` `language: en` takes `block.en.md`, which drops the Chinese
 * self-exemption, as the recall rule does (#1014).
 */
export async function compileRecallRulesBlock(language?: 'en' | 'zh', repoPath?: string): Promise<string> {
    const { recallTexts } = await import('./builtin-rules.js');

    return recallBlock((await recallTexts(language, repoPath)).block);
}

/**
 * Auto-migrate hooks from old individual format to unified hook-dispatch format.
 * Runs at session start: if settings.json doesn't contain 'hook-dispatch' commands,
 * it means the user updated the CLI but hooks are still in old format.
 * Reinjects with the current version's hook definitions.
 */
async function legacyHooksNeedReinject(): Promise<boolean> {
  const home = getUserHome();
  // Quick check: read the primary settings file and see if it has hook-dispatch.
  // Reads ONLY HOME's settings — never the shared team clone — so it is safe to
  // call before the scope lock is held.
  const primarySettings = path.join(home, '.claude', 'settings.json');

  if (!await pathExists(primarySettings)) return false;
  const content = await readFileSafe(primarySettings);

  if (!content) return false;

  // If hook-dispatch is already present, no migration needed.
  if (content.includes('hook-dispatch')) return false;

  // If no teamai hooks at all (user never ran init), skip.
  if (!content.includes('teamai')) return false;

  return true;
}

/**
 * Reinject hooks in the merged dispatch format for a config whose shared clone is
 * already locked by the caller. MUST run under the scope's sync-lock: it reads
 * `teamConfig.toolPaths` from the shared clone and writes executable hook config,
 * so a concurrent push's transient branch must not be visible here.
 */
async function reinjectLegacyHooks(localConfig: LocalConfig): Promise<void> {
  log.debug('Auto-migrating hooks to dispatch format...');
  const teamConfig = await loadTeamConfig(localConfig.repo.localPath, localConfig);

  if (!teamConfig) return;
  const { codexTrustPolicy, injectHooksToAllTools } = await import('./hooks.js');
  // Reinject where hooks actually live (resolveHookScope), not resolveBaseDir.
  // The old-format check reads HOME; for a non-self project scope resolveBaseDir
  // → <projectRoot>, so reinjecting there never clears HOME's legacy format and
  // this migration would re-fire on every pull (#370).
  const { baseDir } = resolveHookScope(localConfig);
  const disabled = localConfig.disabledAgents;
  let hookFilter = localConfig.enabledAgents;

  if (disabled && disabled.length > 0) {
    const universe = hookFilter ?? Object.keys(teamConfig.toolPaths);
    hookFilter = universe.filter((t) => !disabled.includes(t));
  }

  // Paths follow the same scope decision as `baseDir`: a non-self project scope
  // injects into HOME, so it must use the user-scope paths there.
  await injectHooksToAllTools(hookToolPathsForConfig(teamConfig, localConfig), baseDir, hookFilter, localConfig.toolRoots, codexTrustPolicy(localConfig));
  log.debug('Hooks migrated to dispatch format');
}

/**
 * Validate workflows, and write a skill for each one an agent may start, without failing this pull when one file is
 * invalid. The skills it writes are delivered paths (#915).
 */
async function syncWorkflows(
  localConfig: LocalConfig, teamConfig: TeamaiConfig, dryRun: boolean, scopeLabel: string, recorder?: DeliveryRecorder,
): Promise<void> {
  try {
    const { syncTeamDefinitions } = await import('./benchmark/suite-cache.js');
    await syncTeamDefinitions(localConfig, { dryRun, scopeLabel });

    if (dryRun) return;
    const { deployWorkflowSkills } = await import('./workflow/discovery/workflow-skills.js');
    await deployWorkflowSkills({ teamConfig, localConfig, recorder });
  } catch (error) {
    recorder?.failed('workflow-skills');
    log.warn(`[${scopeLabel}] Workflows were not updated: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** Say the failure the git hook recorded. A pull that then completes clears it (see pull()). */
async function mentionGitHookFailure(config: LocalConfig, reported: Set<string>): Promise<void> {
  const { readGitHookFailure, describeGitHookFailure } = await import('./git-hook.js');
  const failure = await readGitHookFailure(config);

  if (!failure) return;
  const { message, fix } = describeGitHookFailure(failure);
  log.warn(`Last git hook run failed: ${message}`);
  log.dim(`  → ${fix}`);
  reported.add('git-hook-failure');
}

/**
 * Main pull entry point.
 *
 * Scope isolation (issue #73) remains the default. A project may explicitly
 * inherit safe user-scope resources and knowledge with `inheritUserScope`.
 * Executable configuration (env, hooks, and MCP) stays isolated, and external
 * source skills are pulled only for the active project scope.
 */
export async function pull(
  options: GlobalOptions,
  /**
   * Optional out-param: set to `{ completed: true }` only when a scope performed
   * a real (non-dry-run) sync. Left false on dry-run, the "Already synced" fast
   * path, and error/skip paths — so the CLI does not fire a misleading "Pull
   * Complete" webhook on those (#702 follow-up). Also false when any scope
   * failed to sync docs or held an agent for its model (#830). `delivery`
   * is what the pull did for the checkout it ran in (`PullDelivery`).
   */
  result?: PullOutcome,
): Promise<void> {
  if (options.teamRef !== undefined && options.dryRun) {
    const message = `--team-ref cannot be previewed: a dry run would show the workspace's current team revision, not "${options.teamRef}". Run teamai pull --team-ref ${options.teamRef} without --dry-run.`;

    if (!options.silent) console.error(message);
    process.exitCode = 1;

    return;
  }

  // Warnings about the team repo are said once per pull, not once per scope or
  // per resolution, and every pull says them again.
  resetWarnOnce();
  // A pull a git hook started: inline, or the detached one it hands over to.
  const { isGitHookEvent } = await import('./git-hook.js');
  const hookEnv = process.env.TEAMAI_GIT_HOOK;
  const prepareEnv = process.env.TEAMAI_PREPARE_CHECKOUT;
  // Read once; the scripts this pull runs (postPull, postDeploy) must not inherit them.
  delete process.env.TEAMAI_GIT_HOOK;
  delete process.env.TEAMAI_PREPARE_CHECKOUT;

  if (!options.gitHook && isGitHookEvent(hookEnv)) options = { ...options, gitHook: hookEnv };

  // The pull a new checkout's hook hands over to writes its first record when the hook's own could not.
  if (!options.prepareCheckout && prepareEnv === 'once') options = { ...options, prepareCheckout: 'once' };
  // What the scopes below say in their own words, so the post-pull pass does
  // not repeat it. Owned here rather than at module scope so nothing survives
  // into another call.
  const reported = new Set<string>();
  // A later successful scope must not hide an earlier docs failure (or vice versa).
  const syncResult: PullSyncResult = { completed: false, docsSyncFailed: false, agentModelsHeld: false, teamRepoFailed: false, resourceSyncFailed: false, delivery: 'pending' };
  const startupErrors: string[] = [];
  // The project scope's hook and co-author writes that failed. Kept out of
  // startupErrors, which also decides a git hook's failure record, so only
  // the pinned outcome reads them.
  const unwritten: string[] = [];
  // Each scope's env, resolved once by its env stage (resolvePullEnv).
  const teamEnvs = new Map<LocalConfig, TeamEnv>();
  const instructions = new Map<LocalConfig, InstructionDelivery>();
  // What this pull's writers deliver into the project checkout (#915).
  const deliveryRecorder = createDeliveryRecorder();

  // Whether HOME's settings.json still has the pre-dispatch hook format. Read now
  // (HOME-only, no shared clone), but the actual reinject runs later under the
  // scope lock so it never consumes a concurrent push's transient branch config.
  const needsHookMigration = await legacyHooksNeedReinject().catch(() => false);

  // Shared-clone concurrency (issue #374). A git-mode scope's team clone is
  // reachable from every worktree of the repo, so a concurrent pull/push races
  // git operations on it. We hold the partition sync-lock for the FULL lifecycle
  // in which this pull consumes that clone — fetch, resource scan/deploy, and the
  // reconcile/source/report stages — because those later stages also
  // loadTeamConfig()/reset the same clone. Locks are acquired per git-mode scope
  // up front and released together in the finally at the end of pull(). A scope
  // whose lock is held by another process is added to `contended` and excluded
  // from every clone-consuming stage (idempotent — the next pull syncs it).
  const contended = new Set<LocalConfig>();
  const heldLocks = new Map<LocalConfig, string>();
  let usageReport: Promise<void> | undefined;
  const reportOutcomes = new Map<LocalConfig, { reported: boolean; at: string }>();
  // Team repo whose pull completed, for `scripts.postPull` — run at the very
  // end of pull(). The config is kept so postPull and postDeploy receive the
  // checkout identity, not only the repo path.
  let pinRequired = options.teamRef !== undefined;
  let projectConfig: LocalConfig | null = null;
  let postPullRepo: string | null = null;
  let scriptOwner: LocalConfig | null = null;
  // A `once` preparation found no record of the checkout under the lock and wrote one: its first delivery, which runs postDeploy.
  let firstDelivery = false;
  // Whether a `once` preparation's checkout was removed under it: the pass stops at its next write phase.
  let checkoutRemoved = async (): Promise<boolean> => false;

  const lockScope = async (config: LocalConfig): Promise<boolean> => {
    // git-mode guards its shared team clone; self mode guards its machine-data
    // writes (state/env/search-index) against a concurrent P2 migration relocating
    // the same files — both contend on <getDataHome>/.sync-lock (which, for a
    // pre-migration self install, is <repo>/.teamai/.sync-lock, exactly the path
    // migrateSelfA1 takes). http has no clone and no machine-data relocation, so it
    // needs no lock.
    if (config.repo.kind === 'http') return true;
    const lock = path.join(getDataHome(config), SYNC_LOCK_FILENAME);
    // `acquireLock` under a dry run reads the lock's state instead of creating
    // it — taking one is itself a write (#866) — so the preview answers with
    // what the real run would have found: a live holder reports this scope as
    // contended and skips it, exactly as a real pull does. Nothing is recorded
    // for release, because nothing was taken.
    // Inline (new-worktree hook), a skipped scope is a worktree without the
    // team's resources, and the holder is often the detached pull of the
    // worktree created just before: wait for it, within the hook's budget.
    // Git-pull hooks cap it like their fetch: `git pull` waits on them, and the holder
    // may be a detached pull hung on the network. Session starts also wait so
    // each checkout can deliver from the refresh the holder completes.
    const lockWaitMs = options.fetchTimeoutMs ?? INLINE_LOCK_WAIT_MS;
    const waitUntil = options.inline || (options.sessionStart && config.repo.kind !== 'self' && !options.dryRun) ? Date.now() + lockWaitMs : 0;
    let acquired = await acquireLock(lock, { dryRun: options.dryRun });

    while (!acquired && Date.now() < waitUntil) {
      await new Promise((resolve) => setTimeout(resolve, 200));
      acquired = await acquireLock(lock, { dryRun: options.dryRun });
    }

    if (acquired) {
      if (!options.dryRun) heldLocks.set(config, lock);

      return true;
    }

    // User-visible: this scope is skipped wholesale (no fetch/deploy/reconcile),
    // so a plain success line would be misleading. Idempotent — the next pull
    // once the other process finishes syncs it normally.
    log.info(`[${installScopeName(config.scope)}] sync in progress elsewhere — skipped (another pull/push holds the lock)`);
    contended.add(config);
    startupErrors.push(`[${installScopeName(config.scope)}] sync lock is held by another teamai process`);

    // A detached hook pull skipping is fine: the holder syncs. An inline one
    // leaves the checkout without what the next session reads.
    if (options.inline && options.gitHook && config.scope === 'project') {
      const { recordGitHookFailure } = await import('./git-hook.js');
      await recordGitHookFailure(config, {
        kind: 'lock-held', event: options.gitHook, at: new Date().toISOString(), waitedMs: lockWaitMs,
      });
    }

    return false;
  };

  try {

  // 1. Detect project scope first. Its presence decides whether user scope is
  //    processed at all (issue #73: project install isolates from user).
  const unreadable: string[] = [];

  if (!options.userScopeOnly) {
    try {
      projectConfig = await detectProjectConfig(
        options.cwd,
        (configPath, error) => { unreadable.push(`${configPath}: ${error}`); },
        { dryRun: options.dryRun },
      );
    } catch (e) {
      log.warn(`Workspace-scope detection error: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  // Detection skips a project config it cannot read and answers with what
  // loads next — a legacy `.teamai/` that may name another team, or the user
  // scope — so pulling would sync and report for a team this project may not
  // belong to (#784). The same rule hooks and usage follow (#748).
  const [problem] = unreadable;

  if (problem !== undefined) {
    const message = `Nothing was synced: ${describeUnreadableConfig(problem)}`;

    // A pre-dispatch hook still runs `teamai pull --silent` in the foreground:
    // debug.log keeps the record, and its `|| true` absorbs the exit code.
    if (options.silent) log.persist(message);
    else log.error(message);
    process.exitCode = 1;

    return;
  }

  // Every scope finds tool homes through the record: while it is invalid, a
  // pull would write to homes it no longer names.
  const toolHomes = realHost().toolHomes;

  if (toolHomes.kind === 'invalid') {
    const message = describeInvalidToolHomes(toolHomes.error);

    if (options.silent) log.persist(message);
    else log.error(message);
    process.exitCode = 1;

    return;
  }

  pinRequired ||= projectConfig?.repo.ref !== undefined;

  if (pinRequired) {
    const userConfig = await loadLocalConfigForScope('user', undefined, { dryRun: true });
    const blocker = teamRefBlocker(projectConfig, userConfig);

    if (blocker) {
      if (!projectConfig) {
        if (!options.silent) console.error(blocker.message);
      } else if (options.silent) log.persist(blocker.message);
      else log.error(blocker.message);
      process.exitCode = 1;

      return;
    }
  }

  // A workspace also delivers what the repos set up inside it select (#913):
  // read them once, here, so every stage below resolves the same selection.
  if (projectConfig) {
    projectConfig = await readWorkspaceChildren(projectConfig);

    if (!options.silent) {
      for (const line of describeWorkspaceChildren(projectConfig)) log.info(`[${installScopeName(projectConfig.scope)}] ${line}`);

      if (projectConfig.children?.leftOut.length) reported.add('workspace-children');
    }
  }

  const projectMode = projectConfig !== null;
  const inheritUserScope = projectConfig?.inheritUserScope === true;

  // 2. User scope — distinguish an active user install from an inherited one.
  //    Only the active config may drive control-plane effects below.
  let activeUserConfig: LocalConfig | null = null;
  let inheritedUserConfig: LocalConfig | null = null;

  if (projectMode && !inheritUserScope) {
    log.info('workspace scope detected, skipped user scope');
  } else {
    try {
      const loadedUserConfig = await loadLocalConfigForScope('user', undefined, { dryRun: options.dryRun });

      if (loadedUserConfig) {
        if (inheritUserScope) {
          inheritedUserConfig = loadedUserConfig;
          log.info('workspace scope detected, inheriting user-scope resources and knowledge');

          if (await lockScope(inheritedUserConfig)) {
            // Env too: the project's shells load the user env.sh, so it follows
            // the user repo this pull refreshes, as `env exec` and MCP do. It
            // holds values only; the user scope's hooks and MCP stay undelivered.
            await pullForScope(inheritedUserConfig, options, reported, {
              resourceTypes: ['skills', 'rules', 'docs', 'env', 'agents'],
              revisionField: 'lastInheritedPullRev',
            }, syncResult);
            await grantDeliveredFolders(inheritedUserConfig, options);
          }
        } else {
          activeUserConfig = loadedUserConfig;

          if (await lockScope(activeUserConfig)) {
            // Before this scope's sync. Inherited user scope is not the deploy
            // owner and does not get here. An inline pull skips it: the script
            // cannot prompt, and the hook cannot spare the wait.
            if (!options.dryRun && !options.inline) await runTeamScript(activeUserConfig, 'prePull');
            await pullForScope(activeUserConfig, options, reported, {}, syncResult, teamEnvs, instructions);
            await grantDeliveredFolders(activeUserConfig, options);
          }
        }
      } else if (inheritUserScope) {
        log.warn('user-scope inheritance is enabled, but user scope is not initialized');
      } else {
        log.debug('No user-scope config found, skipping user pull');
      }
    } catch (e) {
      if (e instanceof EnvScopesUnreadableError) process.exitCode = 1;
      log.warn(`User-scope pull error: ${e instanceof Error ? e.message : String(e)}`);
      startupErrors.push(`User-scope pull: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  if (options.prepareCheckout === 'once' && projectConfig?.projectRoot) checkoutRemoved = await watchCheckoutRemoval(projectConfig.projectRoot);

  // 3. Project scope.
  if (projectConfig) {
    // The git hook runs silently; what failed in it is said here, once.
    if (!options.silent && !options.dryRun) await mentionGitHookFailure(projectConfig, reported);

    try {
      if (await lockScope(projectConfig)) {
        if (!options.dryRun && !options.inline) await runTeamScript(projectConfig, 'prePull');
        const undelivered = options.prepareCheckout === 'once' && !await deliveringCheckoutRecord(projectConfig);

        // An inline preparation that waited out another trigger's finds nothing left to deliver.
        if (options.prepareCheckout === 'once' && options.inline && !undelivered) return;
        await pullForScope(projectConfig, options, reported, { recorder: deliveryRecorder, checkoutRemoved }, syncResult, teamEnvs, instructions);

        if (await checkoutRemoved()) return;
        firstDelivery = undelivered && await deliveringCheckoutRecord(projectConfig) !== undefined;

        if (pinRequired && syncResult.teamRepoFailed) return;
        await excludeWorkspaceInstructions(projectConfig, options);
        await grantDeliveredFolders(projectConfig, options);
      }
    } catch (e) {
      if (e instanceof EnvScopesUnreadableError) process.exitCode = 1;
      log.warn(`Workspace-scope pull error: ${e instanceof Error ? e.message : String(e)}`);
      startupErrors.push(`Workspace-scope pull: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  // A scope whose shared clone was locked this run is dropped from every stage
  // below: they all loadTeamConfig()/reset the same clone, which may be on a
  // transient branch held by the concurrent writer. Skipping is safe/idempotent
  // — the next uncontended pull reconciles and reports normally.
  const reconcileUser = activeUserConfig && !contended.has(activeUserConfig) ? activeUserConfig : null;
  const reconcileProject = projectConfig && !contended.has(projectConfig) ? projectConfig : null;
  // The deploy owner for this pull: the project scope's repo when a project
  // is active, else the user scope's — the two are mutually exclusive by
  // derivation above. An inherited user scope (inheritUserScope) is
  // resources, env values and knowledge only by design and deliberately runs no postPull:
  // postPull is part of the deploy surface, which follows the active scope
  // alone — the same boundary as its resourceTypes narrowing above.
  scriptOwner = reconcileProject ?? reconcileUser ?? null;
  postPullRepo = scriptOwner?.repo.localPath ?? null;

  if (await checkoutRemoved()) return;

  // 3.4. Legacy hook-format migration (pre-dispatch era). Runs UNDER the scope
  // lock (unlike the old step-0 call) against a locked, non-contended scope, so
  // it reads teamConfig.toolPaths from a stable clone rather than a concurrent
  // push's transient branch. Skipped when the only active scopes are contended —
  // the next uncontended pull migrates. self mode reinjects from its own on-disk
  // .teamai (no external clone) and is covered here too via reconcileProject.
  if (needsHookMigration) {
    const migrateScope = reconcileProject ?? reconcileUser;

    if (migrateScope) {
      try {
        await reinjectLegacyHooks(migrateScope);
      } catch (e) {
        // Non-fatal — pull continues even if hook migration fails.
        startupErrors.push(`Hook migration: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
  }

  if (await checkoutRemoved()) return;
  // 3.5. Reconcile built-in + team hooks for the active scope only. Runs OUTSIDE
  // pullForScope so it bypasses the "Already synced" rev fast-path — this is
  // what self-heals new built-in hooks and applies hooks.yaml changes on every
  // session start. In project mode user is null, even when safe resources are
  // inherited, so executable hook configuration is never composed implicitly.
  const hooks = await reconcileHooksAllScopes(reconcileUser, reconcileProject, options, instructions, deliveryRecorder);
  startupErrors.push(...hooks.errors);
  unwritten.push(...hooks.unwritten);

  if (await checkoutRemoved()) return;
  // 3.6. Reconcile team MCP servers. Outside pullForScope for the same reason as
  // hooks. User-scope MCP remains isolated in project mode.
  startupErrors.push(...await reconcileMcpAllScopes(reconcileUser, reconcileProject, options, teamEnvs));

  if (await checkoutRemoved()) return;
  // 3.6a. Trust in Codex what the two stages above wrote for it: its hooks and,
  // for a project, the main checkout whose `.codex/` holds team hooks or MCP
  // servers (#955). After both, so a project whose only Codex content is its MCP
  // servers is trusted by this same pull.
  await trustCodexAllScopes(reconcileUser, reconcileProject, options);

  // 3.6b. What the member should run for a team secret with no value (#875).
  // Not on the silent session-start pull: its output is discarded, and it runs
  // on every session.
  if (!options.silent) await reportEnvAdvisories(reconcileUser, reconcileProject, teamEnvs);

  if (await checkoutRemoved()) return;
  // 3.7. Reconcile the team co-author policy (does an AI tool stamp a
  // Co-Authored-By / attribution trailer on its commits?). Outside pullForScope
  // for the same reason as hooks/MCP; write-only, so it self-heals but never
  // strips a trailer once the team drops the policy.
  unwritten.push(...await reconcileCoAuthorAllScopes(reconcileUser, reconcileProject, options, deliveryRecorder));

  // 3.8. Reconcile the team auto-compact threshold into each tool's own config.
  //      The user scope decides when there is one, also when this pull skipped
  //      or only inherited it. A contended one is left to the next pull: handing
  //      the decision to the project would flip the value.
  const userScope = activeUserConfig ?? inheritedUserConfig;

  if (userScope) {
    if (!contended.has(userScope)) await reconcileAutoCompact(userScope, options);
  } else if (projectMode && !inheritUserScope) {
    await reconcileAutoCompactPastSkippedUser(reconcileProject, options);
  } else {
    await reconcileAutoCompact(reconcileProject, options);
  }

  // 3.9. Apply opted-in team env to Claude's host settings. It follows the
  //      same deciding scope as auto-compact; a contended user scope waits for
  //      the next pull instead of writing env from a clone we could not lock.
  if (userScope) {
    if (!contended.has(userScope)) await reconcileClaudeSettingsEnv(userScope, options, teamEnvs);
  } else if (projectMode && !inheritUserScope) {
    await reconcileClaudeSettingsEnvPastSkippedUser(reconcileProject, options, teamEnvs);
  } else {
    await reconcileClaudeSettingsEnv(reconcileProject, options, teamEnvs);
  }

  // 4. Auto-report usage data to all active scopes. Skill usage lives in each
  //    scope's own file (`<dataHome>/usage.jsonl`, the user scope's
  //    `~/.teamai/user-usage.jsonl`), so each target reports and then
  //    truncates only its own file. Dashboard sessions live in one shared file
  //    and are filtered instead: each target gets the sessions its scope
  //    recorded (#785).
  if (!options.dryRun && !options.inline && !pendingUsageReport) {
    pendingUsageReport = (async () => {
      try {
        const { reportUsage } = await import('./team-push.js');
        const { truncateUsageAfterReport, readUsageEvents, capUsageEvents } = await import('./usage-tracker.js');
        const targets: Array<{ repoPath: string; username: string; opts: { skipTruncate: true; selfConfig: LocalConfig } }> = [];

        // Per-target opt-out (teamai.yaml `usageReport: false`, or the member's
        // `usageReportEnabled: false`): a scope that disables stat commits is
        // dropped from the targets — e.g. teams pulling from a read-only
        // remote never accumulate unpushable commits. Clear an excluded
        // scope's old pending notice without consuming its retained data.
        if (reconcileProject && reconcileProject.repo.kind !== 'http'
          && !await usageReportDisabled(reconcileProject)) {
          targets.push({
            repoPath: reconcileProject.repo.localPath,
            username: reconcileProject.username,
            opts: {
              skipTruncate: true,
              // Non-HTTP repos route stats/votes to the teamai-reports orphan branch.
              selfConfig: reconcileProject,
            },
          });
        } else if (reconcileProject) {
          reportOutcomes.set(reconcileProject, { reported: true, at: new Date().toISOString() });
        }

        if (reconcileUser && reconcileUser.repo.kind !== 'http'
          && !await usageReportDisabled(reconcileUser)) {
          targets.push({
            repoPath: reconcileUser.repo.localPath,
            username: reconcileUser.username,
            opts: {
              skipTruncate: true,
              // Non-HTTP repos route stats/votes to the teamai-reports orphan branch —
              // never reset/pull the default branch (or, in self mode, the business tree).
              selfConfig: reconcileUser,
            },
          });
        } else if (reconcileUser) {
          reportOutcomes.set(reconcileUser, { reported: true, at: new Date().toISOString() });
        }

        // Credit the sessions whose recall evidence is still pending (a read
        // after their last Stop, or a Stop that found the votes file busy),
        // then prune each recall log (#884), before the report so the votes it
        // credits go out now. Retention runs here, never in a hook.
        const { drainRecallLog } = await import('./recall-adoption.js');

        for (const scope of [reconcileProject, reconcileUser]) {
          if (scope) await drainRecallLog(scope);
        }

        // Each scope keeps its own usage file (#748), so each target truncates
        // only what it reported. Counted before the report: events appended
        // meanwhile survive. A failed target keeps its events; a late success
        // still truncates, even if pull has already stopped waiting.
        for (const t of targets) {
          const eventCount = (await readUsageEvents(t.opts.selfConfig)).length;
          let usageReported = false;

          try {
            usageReported = await reportUsage(t.repoPath, t.username, t.opts) !== 'unreported';

            if (usageReported && eventCount > 0) await truncateUsageAfterReport(eventCount, t.opts.selfConfig);
          } catch (e) {
            log.error(`Auto-report to ${t.repoPath} skipped: ${e instanceof Error ? e.message : String(e)}`);
          } finally {
            reportOutcomes.set(t.opts.selfConfig, { reported: usageReported, at: new Date().toISOString() });
          }

          // Drain queued workflow run records (#1083): a publication that
          // failed at run start/end is retried here, once per pull.
          try {
            const { publishPendingRecords } = await import('./workflow/records.js');
            await publishPendingRecords(t.opts.selfConfig);
          } catch (e) {
            log.debug(`Workflow record publish to ${t.repoPath} deferred: ${e instanceof Error ? e.message : String(e)}`);
          }

          // Score labels a submit could not publish (#1085) ride the same drain.
          try {
            const { LabelStore } = await import('./scorers/label-store.js');
            await LabelStore.publish(t.opts.selfConfig);
          } catch (e) {
            log.debug(`Score label publish to ${t.repoPath} deferred: ${e instanceof Error ? e.message : String(e)}`);
          }
        }

        // Cap every active scope, reporting or not (#788): http and
        // `usageReport: false` scopes, or a remote rejecting every push, would
        // otherwise grow forever. Only after the truncates above — a cap between
        // a report's read and its truncate would shift the lines it deletes onto
        // events never sent (#750). The usage file's own lock serializes the cap
        // with hook appends and with another pull's cap, http scopes included.
        for (const scope of [reconcileProject, reconcileUser]) {
          if (scope) await capUsageEvents(scope);
        }

        // What a `deliver: publish` step left unpushed rides every pull, reporting or not; like labels, pull says nothing of it.
        try {
          const { DataBranches } = await import('./utils/data-branches.js');

          for (const scope of [reconcileProject, reconcileUser]) {
            for (const { message } of scope ? await DataBranches.sendPending(scope) : []) log.debug(message);
          }
        } catch (e) {
          log.debug(`Pending data-branch publish deferred: ${e instanceof Error ? e.message : String(e)}`);
        }
      } catch (e) {
        log.debug(`Auto-report skipped: ${e instanceof Error ? e.message : String(e)}`);
      }
    })().finally(() => { pendingUsageReport = undefined; });
    usageReport = pendingUsageReport;

    try {
      await withTimeout(pendingUsageReport, 5000, 'Auto-report is still running after 5s');
    } catch (e) {
      log.debug((e instanceof Error ? e.message : String(e)));
    }
  }

  if (await checkoutRemoved()) return;
  // 5. Pull cross-team source skills (always — even in project mode), against
  //    the active scope so deploys land in the right base dir. Use the
  //    contention-filtered scopes: pullSources re-reads `sources` from the shared
  //    clone's teamai.yaml and deploys external skills, so a contended scope must
  //    be excluded here too — otherwise a lock holder's transient push branch
  //    could sync unmerged source declarations into the workspace.
  const sourceConfig = reconcileProject ?? reconcileUser;

  if (sourceConfig) {
    try {
      const { pullSources } = await import('./source.js');
      // Only what the project scope delivers is kept out of git (#915).
      await pullSources(sourceConfig, options, sourceConfig === reconcileProject ? deliveryRecorder : undefined);
    } catch (e) {
      log.debug(`Source pull skipped: ${e instanceof Error ? e.message : String(e)}`);
      startupErrors.push(`Source skills: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  if (await checkoutRemoved()) return;

  // 5a. Keep what this pull delivered into the project out of git (#915),
  //     after its last writer and still under the scope's sync lock. A
  //     contended scope is skipped: the lock's holder syncs.
  //     A background pull keeps what it has to say; the next interactive one
  //     says it first, once.
  //     The local agent's sessions keep theirs in its state home, whatever the scope.
  if (!options.dryRun && !isBackgroundPull(options) && await sayGitExcludeNotices(localAgentGitExcludeNotices())) {
    reported.add('local-agent-git-exclude-failure');
  }

  const teamaiOnlyFailures = reconcileProject ? await reportTeamaiOnlyFiles(reconcileProject, deliveryRecorder, options) : [];
  // What git says of the project's directories, for this run: the sync and the checks after it ask about the same ones.
  const gitContext = new GitContext();

  if (reconcileProject && !options.dryRun) {
    if (!isBackgroundPull(options) && await sayGitExcludeNotices(reconcileProject)) reported.add('git-exclude-failure');

    try {
      if (!await syncDeliveredGitExclude(reconcileProject, deliveryRecorder, options, teamaiOnlyFailures, gitContext)) reported.add('git-exclude-sync');
      // It named every path another checkout's own file leaves visible.
      reported.add('git-exclude-foreign');
    } catch (e) {
      await failGitExcludeSync(reconcileProject, [
        `Could not update teamai's delivered git exclude block: ${e instanceof Error ? e.message : String(e)}. Fix the cause, then run \`teamai pull\` again.`,
      ], options);
      reported.add('git-exclude-sync');
      startupErrors.push(`Git exclude: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  if (reconcileProject && options.dryRun) {
    try {
      await previewDeliveredGitExclude(reconcileProject, deliveryRecorder);
    } catch (e) {
      log.info(`[dry-run] Could not preview teamai's delivered git exclude block: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  // Fetching alone is not success: every startup delivery stage must finish
  // before a hook retry, or the interactive pull that mentioned the failure,
  // may erase it. Preserve the more specific fetch/lock records those stages
  // already wrote.
  const retriesHookFailure = Boolean(options.gitHook) || reported.has('git-hook-failure');

  if (retriesHookFailure && !options.dryRun && reconcileProject && !syncResult.teamRepoFailed) {
    if (syncResult.docsSyncFailed) startupErrors.push('Docs delivery failed');

    if (syncResult.agentModelsHeld) startupErrors.push('Agent models could not be resolved');

    if (syncResult.resourceSyncFailed) startupErrors.push('Resource delivery did not complete');
    const { clearGitHookFailure, recordGitHookFailure } = await import('./git-hook.js');

    if (startupErrors.length > 0) {
      if (options.gitHook) await recordGitHookFailure(reconcileProject, {
        kind: 'hook-error', event: options.gitHook, at: new Date().toISOString(), error: startupErrors.join('; '),
      });
    } else {
      await clearGitHookFailure(reconcileProject);
    }
  }

  // 6. Post-conditions. Everything above reported what it *did*; these report
  //    what is actually on disk (issue #598). Only after an explicit pull: the
  //    SessionStart hook runs pull({ silent: true }) and must stay free.
  //    Skipped when any scope was contended: those are dropped from every
  //    clone-consuming stage above for the same reason the checks would need
  //    the clone, and reading it while the other process holds it on a
  //    transient branch is how a diagnostic invents a failure.
  await reportPostPullChecks(options, reported, contended.size > 0, gitContext);
  } finally {
    if (startupErrors.length > 0 || unwritten.length > 0 || contended.size > 0) syncResult.delivery = 'failed';

    if (pinRequired && !options.dryRun && syncResult.delivery !== 'complete') process.exitCode = 1;

    if (!options.silent && projectConfig?.repo.ref) {
      try {
        const commit = await getHeadRev(projectConfig.repo.localPath);
        log.info(teamRefNotice(projectConfig.repo.ref, commit, await getDefaultBranch(projectConfig.repo.localPath)));
      } catch (error) {
        log.debug(`Could not read the pinned team revision: ${error instanceof Error ? error.message : String(error)}`);
      }
    }

    if (result) {
      result.completed = syncResult.completed && !syncResult.docsSyncFailed && !syncResult.agentModelsHeld;
      result.delivery = [...contended].some((scope) => scope.scope === 'project') ? 'skipped'
        : syncResult.delivery !== 'complete' ? 'failed'
          : syncResult.unchanged ? 'unchanged' : 'delivered';
    }

    const finishReportAndReleaseLocks = async () => {
      // Other pull stages save whole state snapshots. Record report outcomes
      // after those writers, still under the sync locks, including late pushes.
      for (const [config, outcome] of reportOutcomes) {
        try {
          const state = await loadStateForScope(config);

          if (outcome.reported) {
            if (state.autoReportPendingSince === undefined) continue;
            delete state.autoReportPendingSince;
          } else {
            if (state.autoReportPendingSince !== undefined) continue;
            state.autoReportPendingSince = outcome.at;
          }

          await saveStateForScope(state, config);
        } catch (error) {
          log.error(`Could not save auto-report status: ${error instanceof Error ? error.message : String(error)}`);
        }
      }

      for (const lock of heldLocks.values()) await releaseLock(lock);
    };

    // Late reporting still writes the shared clone and local acknowledgement.
    // Keep its partition locks until completion so another CLI cannot re-report
    // the same data while this pull is no longer waiting.
    if (usageReport && usageReport === pendingUsageReport) {
      lateUsageReport = usageReport.then(finishReportAndReleaseLocks, finishReportAndReleaseLocks).catch((e) => {
        log.error(`Could not release report sync locks: ${e instanceof Error ? e.message : String(e)}`);
      });
    } else {
      await finishReportAndReleaseLocks();
    }
  }

  // 6. Checkout preparation waits for `scripts.postDeploy` before returning;
  //    a `once` one only when it wrote the checkout's first record. Inline
  //    pulls otherwise skip team scripts. Nothing here can fail the pull.
  if (!options.dryRun && (options.prepareCheckout === 'always' || firstDelivery) && scriptOwner && !await checkoutRemoved()) {
    await runTeamScript(scriptOwner, 'postDeploy');
  }

  // 7. Team post-pull scripts (teamai.yaml `scripts.postPull`), for the
  //    pull's deploy owner. Sync locks are usually released by now — a late
  //    usage report (above) may still hold them; its writes go to the reports
  //    worktree, not this clone's tree. Launch shape: post-pull.ts. Nothing
  //    here can fail the pull.
  if (!options.dryRun && !options.inline && postPullRepo) {
    await runDeclaredPostPull(postPullRepo, {
      interactive: options.interactive === true,
      localConfig: scriptOwner ?? undefined,
    });
  }
}

/**
 * Store what this pull's writers delivered into the project checkout on its
 * record (`gitExcludePaths`, see DeliveryRecorder for how reports replace it),
 * changing nothing else on the record earlier stages saved, then list in
 * teamai's `delivered` git exclude blocks the union of every live checkout's
 * list (deliveredUnion) while the resolved `sharing.gitExclude` is on, naming
 * each path left out as foreign in another checkout, or remove the blocks
 * when it is off. When the setting cannot be read (resolveGitExclude), the
 * blocks are left as they are and the sync fails. The list is kept either
 * way. Runs on every pull, fast path included. A background pull (`options`,
 * see isBackgroundPull) keeps what it has to say for the next interactive
 * pull and `doctor` instead of saying it.
 * Returns whether the blocks are as they should be; a failure is said (or
 * kept) here, and a success clears the one a background pull kept.
 */
export async function syncDeliveredGitExclude(
  localConfig: LocalConfig, recorder: DeliveryRecorder, options: Pick<GlobalOptions, 'silent' | 'gitHook' | 'gitExcludeAddOnly'> = {},
  failures: readonly string[] = [], context?: GitContext,
): Promise<boolean> {
  const key = await checkoutRecordKey(localConfig);

  if (!key || !localConfig.projectRoot) return true;
  const state = await loadStateForScope(localConfig);
  const record = state.lastPullByWorkspace?.[key];
  const paths = await recorder.merge(record?.gitExcludePaths);
  const teamConfig = await loadTeamConfig(localConfig.repo.localPath, localConfig);
  const enabled = resolveGitExclude(localConfig, teamConfig);
  // The docs search whitelist follows the setting; unknown, it stays as it is too.
  const whitelist = enabled === undefined ? null : await keepDocsSearchWhitelist(localConfig, teamConfig, enabled, paths.docs ?? []);

  if (whitelist) setWriterPaths(paths, 'docs', whitelist.paths);

  if (record) {
    record.gitExcludePaths = paths;
    await saveStateForScope(state, localConfig);
  }

  if (enabled === undefined) {
    await failGitExcludeSync(localConfig, [describeUnreadableGitExcludeSetting(localConfig)], options);

    return false;
  }

  const union = await deliveredUnion(await liveDeliveredLists(localConfig.projectRoot, state.lastPullByWorkspace, { key, paths }));
  const own = new Set(Object.values(paths).flat());
  const addOnly = options.gitExcludeAddOnly === true;
  const outcome = await applyDeliveredGitExclude(localConfig, enabled, addOnly ? union.paths.filter((file) => own.has(file)) : union.paths, { context, addOnly });

  if (whitelist?.failure) outcome.failures.push(whitelist.failure);

  if (enabled) outcome.failures.push(...failures);

  for (const notice of [...enabled ? describeForeign(union.foreign) : [], ...outcome.notices]) await noticeGitExclude(localConfig, notice, options);

  if (outcome.failures.length === 0) {
    await clearGitExcludeFailure(localConfig);

    return true;
  }

  await failGitExcludeSync(localConfig, outcome.failures, options);

  return false;
}

/**
 * Report to the recorder each shared file of the project that holds only
 * teamai's entries and that git does not track (judgeTeamaiOnlyFiles), judged
 * on every pull, fast path included, so a file that took in an entry teamai
 * does not own leaves the `delivered` block on the first pull that sees it.
 * While the resolved `sharing.gitExclude` is on, that pull says so, or a
 * background one keeps it for the next interactive pull, unless the
 * `mcp-exclude` block still keeps the file out of git. When the team config
 * cannot be read, or judging fails, the previous list stands. A file git
 * cannot say it tracks keeps its previous entry; returns a failure for each,
 * for the `delivered` sync to say or keep.
 */
async function reportTeamaiOnlyFiles(
  localConfig: LocalConfig, recorder: DeliveryRecorder, options: Pick<GlobalOptions, 'silent' | 'gitHook' | 'dryRun'>,
): Promise<string[]> {
  const teamConfig = await loadTeamConfig(localConfig.repo.localPath, localConfig);

  if (!teamConfig || !localConfig.projectRoot) return [];
  let judged: SharedFileJudgement[];

  try {
    judged = await judgeTeamaiOnlyFiles(teamConfig, localConfig);
  } catch (e) {
    recorder.failed('teamai-only');
    log.warn(`Could not tell which shared config files hold only teamai's entries: ${e instanceof Error ? e.message : String(e)}. `
      + 'Their git exclude lines stay as the last pull left them. Fix the cause, then run `teamai pull` again.');

    return [];
  }

  const key = await checkoutRecordKey(localConfig);
  const listed = key ? (await loadStateForScope(localConfig)).lastPullByWorkspace?.[key]?.gitExcludePaths?.['teamai-only'] ?? [] : [];
  // git could not say whether it tracks a file: only a confirmed answer replaces the last pull's entry for it.
  const failures: string[] = [];

  for (const judgement of judged) {
    if (judgement.state === 'teamai-only') recorder.report('teamai-only', judgement.file);

    if (judgement.state !== 'unknown') continue;
    const kept = listed.includes(await realFilePath(judgement.file));

    if (kept) recorder.report('teamai-only', judgement.file);
    failures.push(await describeUnknownTracking(judgement, localConfig.projectRoot, kept));
  }

  recorder.judgedAll('teamai-only');

  if (options.dryRun || resolveGitExclude(localConfig, teamConfig) !== true) return failures;
  const exits = judged.filter(({ state }) => state === 'mixed');
  const stillOut = exits.length > 0 ? await keptOutByMcpExclude(exits.map(({ file }) => file)) : new Set<string>();

  for (const { file } of exits) {
    const real = await realFilePath(file);

    if (!listed.includes(real) || stillOut.has(real)) continue;
    await noticeGitExclude(localConfig, await describeNoLongerTeamaiOnly(file, localConfig.projectRoot), options);
  }

  return failures;
}

/** Say a failed `delivered` sync, or, in a background pull, keep it in place of the last one. */
async function failGitExcludeSync(localConfig: LocalConfig, failures: string[], options: Pick<GlobalOptions, 'silent' | 'gitHook'>): Promise<void> {
  if (isBackgroundPull(options)) await recordGitExcludeFailure(localConfig, failures.join(' '));
  else for (const failure of failures) warnOnce(failure);
}

/**
 * `pull --dry-run`: one line per `delivered` block, saying what the pull
 * would list there and drop, from the paths this run's writers would write
 * and every other live checkout's list. Writes nothing: no state, no exclude
 * file, no `info/`, no lock file.
 */
async function previewDeliveredGitExclude(localConfig: LocalConfig, recorder: DeliveryRecorder): Promise<void> {
  const key = await checkoutRecordKey(localConfig);

  if (!key || !localConfig.projectRoot) return;
  const state = await loadStateForScope(localConfig);
  const paths = await recorder.merge(state.lastPullByWorkspace?.[key]?.gitExcludePaths);
  const teamConfig = await loadTeamConfig(localConfig.repo.localPath, localConfig);
  const enabled = resolveGitExclude(localConfig, teamConfig);

  if (enabled === undefined) {
    log.info(`[dry-run] ${describeUnreadableGitExcludeSetting(localConfig)}`);

    return;
  }

  const whitelist = await keepDocsSearchWhitelist(localConfig, teamConfig, enabled, paths.docs ?? [], { dryRun: true });
  setWriterPaths(paths, 'docs', whitelist.paths);

  if (whitelist.change === 'write') log.info(`[dry-run] Would write teamai's docs search whitelist in ${whitelist.file}`);

  if (whitelist.change === 'remove') log.info(`[dry-run] Would remove teamai's docs search whitelist from ${whitelist.file}`);
  const union = await deliveredUnion(await liveDeliveredLists(localConfig.projectRoot, state.lastPullByWorkspace, { key, paths }));
  const outcome = await applyDeliveredGitExclude(localConfig, enabled, union.paths, { dryRun: true });

  if (whitelist.failure) outcome.failures.push(whitelist.failure);

  for (const message of [...enabled ? describeForeign(union.foreign) : [], ...outcome.notices, ...outcome.failures]) log.info(`[dry-run] ${message}`);
}

/** Set `writer`'s list in `paths`, dropping the key when it is empty, as `gitExcludePaths` stores it. */
function setWriterPaths(paths: GitExcludePaths, writer: WriterId, list: string[]): void {
  if (list.length > 0) paths[writer] = list;
  else delete paths[writer];
}

/**
 * The delivered lists of the project's live checkouts (liveCheckoutRecords),
 * `current` standing in for the list of the checkout keyed `current.key`
 * (this pull's, which may have no record yet). A record without
 * `gitExcludePaths` is a live checkout with no list. One without `root`, from
 * an older CLI, names no checkout and is left out: git lists each checkout it
 * may belong to, below, as one with no list. Read-only.
 */
export async function liveDeliveredLists(
  projectRoot: string,
  records: State['lastPullByWorkspace'],
  current?: { key: string; paths: GitExcludePaths },
): Promise<ListedCheckout[]> {
  const live = await liveCheckoutRecords(projectRoot, records) ?? {};

  const lists: ListedCheckout[] = Object.entries(live)
    .filter(([key]) => key !== current?.key)
    .flatMap(([, { root, gitExcludePaths }]) => root === undefined ? [] : [{
      root,
      paths: gitExcludePaths ? Object.values(gitExcludePaths).flat() : null,
    }]);

  if (current) lists.push({ root: projectRoot, paths: Object.values(current.paths).flat() });
  // A checkout git lists that teamai has no record of (made before it was set
  // up) has no list either: its files hold lines back like an unlisted one's.
  const real = (dir: string): Promise<string> => realpath(dir).catch(() => dir);
  const known = new Set(await Promise.all([projectRoot, ...lists.map(({ root }) => root)].map(real)));
  const commonDir = await gitCommonDir(projectRoot);

  for (const root of commonDir ? await completeWorktreeList(projectRoot, commonDir) ?? await listWorktrees(projectRoot) : []) {
    const key = await real(root);

    if (known.has(key)) continue;
    known.add(key);
    lists.push({ root, paths: null });
  }

  return lists;
}

/** Post-pull diagnostics are a courtesy, not the job. Do not wait forever. */
const POST_PULL_CHECKS_TIMEOUT_MS = 5000;

/**
 * Re-run the `teamai doctor` registry after an explicit pull and print only what
 * failed. Every line above this one reports what the pull *did*; these report
 * what is actually on disk — the gap behind #574, #525, #342 and friends, where
 * the command says "Synced N" and the tool receives nothing.
 *
 * Two kinds are left out. Provider checks: this pull just used the provider
 * successfully, so re-probing `gh auth status` would add a subprocess to every
 * sync and prove nothing new. And a check whose `reportedByPull` topic this run
 * actually reported — repeating it would say the same thing twice and, since
 * its `fix` is written for `doctor`, tell the member to run the pull they just
 * ran. A topic the pull stayed silent about is NOT suppressed: the scope may
 * have aborted before reaching it. `teamai doctor` still runs everything.
 */
async function reportPostPullChecks(
  options: GlobalOptions,
  reported: ReadonlySet<string>,
  /**
   * True when another process held a scope's sync lock this run. The checks
   * resolve their own context from the shared clone, which that process may
   * have on a transient branch, so their answers would be about its work in
   * progress rather than about this machine.
   */
  contended: boolean,
  /** What the pull's git exclude sync learned from git, for the checks to reuse. */
  gitContext?: GitContext,
): Promise<void> {
  if (options.silent || options.dryRun) return;

  if (contended) {
    // The pull already said the scope was skipped. Saying nothing more is the
    // honest outcome; `teamai doctor` runs them once the other process is done.
    log.debug('Post-pull checks skipped: another pull/push holds a scope lock');

    return;
  }

  try {
    const { resolveDoctorContext, buildChecks, runChecks, formatCheckResult } = await import('./doctor.js');
    const ctx = await resolveDoctorContext({ gitContext });

    if (!ctx) return;

    // The budget covers building the registry as well as running it: the
    // delivery checks stat every desired skill for every tool while the
    // registry is built, which is where the I/O actually is. The `'pull'`
    // stage leaves out the two that would spend it — rules read every file per
    // tool, agents parse every spec — so the cheap ones still get to run.
    const { local, results } = await withTimeout(
      (async () => {
        const localChecks = (await buildChecks(ctx, 'pull'))
          .filter((c) => c.source === 'local')
          .filter((c) => !c.reportedByPull || !reported.has(c.reportedByPull));

        return { local: localChecks, results: await runChecks(localChecks) };
      })(),
      POST_PULL_CHECKS_TIMEOUT_MS,
      `Post-pull checks are still running after ${POST_PULL_CHECKS_TIMEOUT_MS}ms`,
    );

    const failures = results.filter((r) => !r.ok);
    // A pass with something left to do, such as a trust prompt the tool shows when the member opens it here.
    const warnings = results.filter((r) => r.warning);

    if (failures.length === 0 && warnings.length === 0) return;

    // A check marked `informational` (e.g. a stale leftover file) is a
    // cleanup opportunity, not a sign the pull that just ran did anything
    // wrong — it must not turn a genuinely healthy delivery into "Pull
    // finished, but N check(s) failed" (#693 review round 6).
    const informationalNames = new Set(local.filter((c) => c.informational).map((c) => c.name));
    const blocking = failures.filter((f) => !informationalNames.has(f.name));
    const informational = failures.filter((f) => informationalNames.has(f.name));

    if (blocking.length > 0) {
      log.warn(`Pull finished, but ${blocking.length} check(s) failed:`);

      for (const failure of blocking) {
        const [headline, ...detail] = formatCheckResult(failure);
        log.warn(headline);

        for (const line of detail) log.dim(line);
      }
    }

    for (const result of [...informational, ...warnings]) {
      const [headline, ...detail] = formatCheckResult(result);
      log.dim(headline);

      for (const line of detail) log.dim(line);
    }

    log.dim('  Run `teamai doctor` for the full report.');
  } catch (e) {
    // The sync already succeeded. A diagnostic that breaks must not undo that,
    // so this never rethrows. It does say one line though: staying silent after
    // the whole budget is the same "reported success, nothing happened" shape
    // these checks exist to catch. The reason stays on the debug channel
    // because it is about teamai, not about the member's repo.
    log.debug(`Post-pull checks skipped: ${e instanceof Error ? e.message : String(e)}`);
    log.dim('  Post-pull checks did not run. Run `teamai doctor` for the full report.');
  }
}

/**
 * Reconcile built-in (A) + team (B) hooks across all active scopes. Bypasses the
 * rev fast-path so team hook changes and newly shipped built-in hooks apply even
 * when "Already synced, skipping" short-circuited pullForScope.
 */
async function reconcileHooksAllScopes(
  userConfig: LocalConfig | null,
  projectConfig: LocalConfig | null,
  options: GlobalOptions,
  instructions: Map<LocalConfig, InstructionDelivery>,
  /** The project scope's (#915). */
  recorder?: DeliveryRecorder,
): Promise<{ errors: string[]; unwritten: string[] }> {
  const errors: string[] = [];
  const unwritten: string[] = [];
  // A dry run still resolves the entries, so the warnings a maintainer runs
  // `--dry-run` to see — an unknown id, a deprecated per-entry `roles:`, a
  // hooks.yaml that does not parse — are reported; only the writes are skipped,
  // inside reconcileTeamHooksForConfig (#822).
  const scopes = [userConfig, projectConfig].filter((c): c is LocalConfig => !!c);

  for (const localConfig of scopes) {
    const scopeRecorder = localConfig === projectConfig ? recorder : undefined;

    try {
      const teamConfig = await loadTeamConfig(localConfig.repo.localPath, localConfig);

      if (!teamConfig) {
        scopeRecorder?.failed('hooks');
        errors.push(`[${installScopeName(localConfig.scope)}] Hooks: team config could not be loaded`);
        continue;
      }

      const { deliveredHookFiles, reconcileTeamHooksForConfig, unreadableHookFiles } = await import('./hooks.js');
      let reconciled: Awaited<ReturnType<typeof reconcileTeamHooksForConfig>>;

      try {
        reconciled = await reconcileTeamHooksForConfig(teamConfig, localConfig, {
          auto: true,
          silent: options.silent,
          filterAgents: localConfig.enabledAgents,
          dryRun: options.dryRun,
          builtinFormFrom: options.inline ? 'installed' : 'version',
        });
      } finally {
        // What holds teamai's hook entries now, a file this pass left alone included (#915).
        if (scopeRecorder) {
          for (const file of await deliveredHookFiles(teamConfig, localConfig)) scopeRecorder.report('hooks', file);

          // A file that does not parse may still hold them: its line stays while it is on disk.
          if ((await unreadableHookFiles(teamConfig, localConfig)).length > 0) scopeRecorder.failed('hooks');
        }
      }

      // A dry run wrote nothing: its preview keeps the files that held entries before, too.
      if (!options.dryRun) scopeRecorder?.succeeded('hooks');

      if (!reconciled.ok) errors.push(`[${installScopeName(localConfig.scope)}] Team hooks could not be resolved`);

      if (localConfig === projectConfig) unwritten.push(...(reconciled.unwritten ?? []).map((tool) => `hooks for ${tool}`));

      if (reconciled.ok && reconciled.defs.length > 0) {
        // Same preview rule as the user-facing line: a dry run resolved and
        // reported the entries but wrote nothing, so the debug trail must not
        // claim a reconcile that did not happen.
        log.debug(`[${installScopeName(localConfig.scope)}] ${options.dryRun ? 'Would apply' : 'Reconciled'} ${reconciled.defs.length} team hook(s)`);
      }

      const delivery = instructions.get(localConfig);

      if (delivery) {
        const { hooks } = await resolveInstructionTargets(teamConfig, localConfig);

        for (const hook of hooks) {
          const channel = await channelReadiness(hook.tool, hook.probe, { teamConfig, localConfig });

          // A dry run installed nothing: preview what the real pull's install leaves ready.
          const ready = channel.ready
            || (Boolean(options.dryRun) && reconciled.ok && await instructionHookChannelInstallable(hook.tool));

          if (ready && !hookLimitProblem(hook, instructionHookText(delivery.blocks, hook.recall))) {
            delivery.reached.push(hook.tool);
          }
        }

        const cleanup = await planInstructionFiles([], {}, await retiredFilesOfReached(teamConfig, localConfig, delivery.reached), delivery.blocks);

        for (const warning of cleanup.warnings) log.warn(`[${installScopeName(localConfig.scope)}] ${warning}`);
        const applied = await applyInstructionPlan(cleanup, { dryRun: Boolean(options.dryRun) });

        for (const line of applied.report) log.info(`${options.dryRun ? '[dry-run]' : `[${installScopeName(localConfig.scope)}]`} ${line}: replacement instructions are ready`);

        for (const failure of applied.failures) log.warn(`[${installScopeName(localConfig.scope)}] ${failure}`);
      }

      // With OpenCode's plugin current now, V2 needs no `instructions` entry (#915).
      if (localConfig === projectConfig) {
        try {
          const { retireOpencodeV1Instructions } = await import('./teamai-only-files.js');
          const retired = await retireOpencodeV1Instructions(teamConfig, localConfig, Boolean(options.dryRun));

          if (retired) log.info(`${options.dryRun ? '[dry-run]' : `[${installScopeName(localConfig.scope)}]`} ${retired}`);
        } catch (e) {
          log.warn(`[${installScopeName(localConfig.scope)}] Could not take teamai's OpenCode V1 instructions out of .opencode/opencode.json: ${e instanceof Error ? e.message : String(e)}. The next pull tries again.`);
        }
      }

      // The hooks install the extensions and plugins that add team
      // instructions for Pi, OMP and Hermes (#945); say which cannot. The
      // session-start pull is silent, and doctor reports the same.
      if (!options.dryRun && !options.silent) {
        try {
          const { instructionChannelProblems } = await import('./instruction-targets.js');

          for (const problem of await instructionChannelProblems(teamConfig, localConfig)) log.warn(`[${installScopeName(localConfig.scope)}] ${problem}`);
        } catch (e) {
          log.debug(`[${installScopeName(localConfig.scope)}] Team instruction check skipped: ${e instanceof Error ? e.message : String(e)}`);
        }
      }
    } catch (e) {
      scopeRecorder?.failed('hooks');
      log.debug(`[${installScopeName(localConfig.scope)}] Hook reconcile skipped: ${e instanceof Error ? e.message : String(e)}`);
      errors.push(`[${installScopeName(localConfig.scope)}] Hooks: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  // A checkout nested in a workspace of the same repo registered on its own (#15): the
  // workspace's team hooks are gated again with this checkout left out, before this
  // checkout's own gate, so each matches only the deepest scope. A failure here leaves
  // the workspace's gate as it was; its own next pull regates it.
  if (projectConfig && !options.dryRun) {
    try {
      const { regateEnclosingWorkspaceHooks } = await import('./hooks.js');
      const teamConfig = await loadTeamConfig(projectConfig.repo.localPath, projectConfig);

      if (teamConfig) await regateEnclosingWorkspaceHooks(teamConfig, projectConfig, { silent: options.silent });
    } catch (e) {
      log.debug(`[${installScopeName(projectConfig.scope)}] Enclosing workspace hooks skipped: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  return { errors, unwritten };
}

/**
 * The person at this terminal, who answers the question that accepts a team instance's command a trust pass runs; none
 * in a silent pull (a hook's), an unattended one, or without a terminal.
 */
function terminalPerson(options: GlobalOptions): ((question: string) => Promise<string | undefined>) | undefined {
  if (options.silent || resolveRunMode(process.env) !== 'attended' || !isInteractive() || !process.stderr.isTTY) return undefined;

  return async (question) => {
    try {
      return await askQuestion(question);
    } finally {
      closePrompt();
    }
  };
}

/** Trust Codex hooks and projects after both hooks and MCP reconciliation. */
async function trustCodexAllScopes(
  userConfig: LocalConfig | null,
  projectConfig: LocalConfig | null,
  options: GlobalOptions,
): Promise<void> {
  if (options.dryRun) return;
  const scopes = [userConfig, projectConfig].filter((c): c is LocalConfig => !!c);
  let warnedSkew: CodexBuildSkew | undefined;
  const person = terminalPerson(options);
  const ask = person && askingOnce(person);

  for (const localConfig of scopes) {
    try {
      const teamConfig = await loadTeamConfig(localConfig.repo.localPath, localConfig);

      if (!teamConfig) continue;
      const { reportCodexTrust, trustCodexForScope } = await import('./hooks.js');
      const trust = await trustCodexForScope(teamConfig, localConfig, { ask });
      const skewAlreadyWarned = trust?.skew !== undefined && isDeepStrictEqual(trust.skew, warnedSkew);

      if (trust?.skew) warnedSkew = trust.skew;

      if (!options.silent) reportCodexTrust(skewAlreadyWarned ? { ...trust, skew: undefined } : trust, 'problems');
      else if (trust) log.debug(`[${installScopeName(localConfig.scope)}] Codex trust: ${trust.kind}${'reason' in trust ? ` (${trust.reason})` : ''}`);
    } catch (e) {
      log.debug(`[${installScopeName(localConfig.scope)}] Codex trust skipped: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
}

/**
 * Reconcile team MCP servers across all active scopes. MCP servers load at
 * session start, so a change applied here takes effect in the user's next
 * session — which is exactly when the SessionStart pull hook runs.
 */
async function reconcileMcpAllScopes(
  userConfig: LocalConfig | null,
  projectConfig: LocalConfig | null,
  options: GlobalOptions,
  teamEnvs: Map<LocalConfig, TeamEnv>,
): Promise<string[]> {
  const errors: string[] = [];
  // Same contract as the hooks stage: resolve and report the entry warnings on
  // a dry run, skip the writes. `reconcileMcpForConfig` already gates every
  // write on `dryRun` (the `mcp inject --dry-run` path uses it), so this only
  // forwards it (#822).
  const scopes = [userConfig, projectConfig].filter((c): c is LocalConfig => !!c);

  for (const localConfig of scopes) {
    try {
      const teamConfig = await loadTeamConfig(localConfig.repo.localPath, localConfig);

      if (!teamConfig) {
        errors.push(`[${installScopeName(localConfig.scope)}] MCP: team config could not be loaded`);
        continue;
      }

      const { reconcileMcpForConfig, describeKeptMemberServer } = await import('./mcp-reconcile.js');

      // Not `--force`: it means a full sync here, never taking a member's own server (#993).
      const { changes, unresolved } = await reconcileMcpForConfig(teamConfig, localConfig, {
        dryRun: options.dryRun, teamEnv: await scopeEnv(localConfig, teamEnvs),
      });

      if (unresolved) errors.push(`[${installScopeName(localConfig.scope)}] Team MCP configuration could not be resolved`);

      const applied = changes.filter((c) => c.action !== 'skipped');
      const named = new Set<string>();

      for (const c of changes) {
        if (c.action !== 'skipped') continue;
        log.debug(`[mcp] ${c.tool}/${c.server}: skipped — ${c.reason}`);

        // Two tools sharing a file (Claude and CodeBuddy's .mcp.json) name it once.
        if (c.member && c.file && !named.has(`${c.file}\0${c.server}`)) {
          named.add(`${c.file}\0${c.server}`);
          log.warn(describeKeptMemberServer(c.server, c.file));
        }
      }

      if (applied.length > 0 && !options.silent) {
        const servers = [...new Set(applied.map((c) => c.server))];

        // A dry run reports the changes it would make (`wrote` stays false), so
        // the summary must not read as a completed apply, nor tell the member to
        // restart a session that has nothing new to load.
        if (options.dryRun) {
          log.info(`MCP: [dry-run] Would make ${applied.length} change(s) across ${servers.length} server(s)`);
        } else {
          log.info(`MCP: ${applied.length} change(s) across ${servers.length} server(s). Restart your AI tool session to load them.`);
        }
      }
    } catch (e) {
      log.warn(`[${installScopeName(localConfig.scope)}] Team MCP servers were not applied: ${e instanceof Error ? e.message : String(e)}. `
        + 'Fix the cause, then run `teamai pull` again.');
      errors.push(`[${installScopeName(localConfig.scope)}] MCP: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  return errors;
}

/**
 * Print each scope's env advisories (env-advisories.ts): a declared secret with
 * no value and the command that sets it, an MCP entry kept for it, a key both
 * declared as a secret and set in env.yaml. After the MCP reconcile, so a kept
 * entry is the one this pull left.
 */
async function reportEnvAdvisories(
  userConfig: LocalConfig | null,
  projectConfig: LocalConfig | null,
  teamEnvs: Map<LocalConfig, TeamEnv>,
): Promise<void> {
  const scopes = [userConfig, projectConfig].filter((c): c is LocalConfig => !!c);

  for (const localConfig of scopes) {
    try {
      const teamConfig = await loadTeamConfig(localConfig.repo.localPath, localConfig);
      const teamEnv = await scopeEnv(localConfig, teamEnvs);

      for (const advisory of await envAdvisories(localConfig, teamConfig, teamEnv)) log.warn(describeEnvAdvisory(advisory));
    } catch (e) {
      log.debug(`[${installScopeName(localConfig.scope)}] Env advisories skipped: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
}

/**
 * The env this pull resolved for the scope, or a fresh resolution when its env
 * stage did not run (HTTP mode delivers none). Kept for the next stage.
 */
async function scopeEnv(localConfig: LocalConfig, teamEnvs: Map<LocalConfig, TeamEnv>): Promise<TeamEnv | undefined> {
  if (!resolvesTeamEnv(localConfig)) return undefined;
  const known = teamEnvs.get(localConfig);

  if (known) return known;
  const teamEnv = await resolveTeamEnv(localConfig);
  teamEnvs.set(localConfig, teamEnv);

  return teamEnv;
}

/**
 * The auto-compact step of a workspace pull that skipped the user scope. The
 * user scope still decides when it is set up. Its config and clone are read
 * under its sync lock, held for this step only; while another process holds
 * it, the step is left to the next pull.
 */
async function reconcileAutoCompactPastSkippedUser(projectConfig: LocalConfig | null, options: GlobalOptions): Promise<void> {
  if (options.dryRun) return;
  const lock = path.join(getTeamaiHomeDir(), SYNC_LOCK_FILENAME);

  if (!(await acquireLock(lock))) {
    log.debug('[autocompact] skipped: another teamai process holds the user scope\'s sync lock; the next pull retries');

    return;
  }

  try {
    // oxlint-disable-next-line teamai/config-load-options -- the function returns before acquiring the lock when options.dryRun is true
    await reconcileAutoCompact((await loadLocalConfigForScope('user')) ?? projectConfig, options);
  } finally {
    await releaseLock(lock);
  }
}

/**
 * The Claude settings.env step of a workspace pull that skipped the user scope.
 * Its host settings still follow the user scope when one is set up, so read
 * that config and its env under the user sync lock. A contended lock defers
 * the step to the next pull.
 */
async function reconcileClaudeSettingsEnvPastSkippedUser(
  projectConfig: LocalConfig | null,
  options: GlobalOptions,
  teamEnvs: Map<LocalConfig, TeamEnv>,
): Promise<void> {
  if (options.dryRun) return;
  const lock = path.join(getTeamaiHomeDir(), SYNC_LOCK_FILENAME);

  if (!(await acquireLock(lock))) {
    log.debug('[claude-settings-env] skipped: another teamai process holds the user scope\'s sync lock; the next pull retries');

    return;
  }

  try {
    // oxlint-disable-next-line teamai/config-load-options -- the function returns before acquiring the lock when options.dryRun is true
    await reconcileClaudeSettingsEnv((await loadLocalConfigForScope('user')) ?? projectConfig, options, teamEnvs);
  } finally {
    await releaseLock(lock);
  }
}

/**
 * Apply the auto-compact threshold to every installed tool. The files are all
 * per-machine (each tool's home), so one scope decides: the user scope when
 * there is one, else the project's. What teamai wrote is kept in one
 * machine-wide record, so it stays teamai's when the deciding scope changes and
 * a member's own value is never overwritten.
 */
async function reconcileAutoCompact(localConfig: LocalConfig | null, options: GlobalOptions): Promise<void> {
  if (options.dryRun || !localConfig) return;

  try {
    const teamConfig = await loadTeamConfig(localConfig.repo.localPath, localConfig);

    if (!teamConfig) return;
    const { reconcileAutoCompactLocked } = await import('./autocompact-reconcile.js');
    const changes = await reconcileAutoCompactLocked(teamConfig, localConfig);

    if (!changes) {
      log.debug('[autocompact] skipped: another teamai process holds the record lock; the next pull retries');

      return;
    }

    for (const c of changes) {
      if (c.action === 'skipped') log.debug(`[autocompact] ${c.tool}: skipped — ${c.reason}`);
    }

    if (options.silent) return;
    const updated = changes.filter((c) => c.action === 'updated');

    if (updated.length > 0) {
      log.info(`Auto-compact threshold applied to ${[...new Set(updated.map((c) => c.tool))].join(', ')}. Restart your AI tool to apply.`);
    }

    const removed = changes.filter((c) => c.action === 'removed');

    if (removed.length > 0) {
      log.info(`Removed the auto-compact setting teamai wrote for ${[...new Set(removed.map((c) => c.tool))].join(', ')}.`);
    }

    for (const c of changes.filter((change) => change.notable)) {
      log.warn(`Auto-compact threshold not applied to ${c.tool}: ${c.reason}`);
    }
  } catch (e) {
    log.debug(`[autocompact] reconcile failed: ${e instanceof Error ? e.message : String(e)}`);
  }
}

/**
 * Apply env.yaml variables that opt into Claude settings.env. The files are
 * per-machine, so this uses the same deciding scope as auto-compact.
 */
async function reconcileClaudeSettingsEnv(
  localConfig: LocalConfig | null,
  options: GlobalOptions,
  teamEnvs: Map<LocalConfig, TeamEnv>,
): Promise<void> {
  if (options.dryRun || !localConfig) return;

  try {
    const teamEnv = await scopeEnv(localConfig, teamEnvs);

    if (
      !teamEnv ||
      teamEnv.variables.kind !== 'resolved' ||
      teamEnv.declarations.kind === 'failed' ||
      teamEnv.variableValues.kind !== 'resolved'
    ) {
      log.debug('[claude-settings-env] skipped: team env did not resolve');

      return;
    }

    const variables = envShVariables(teamEnv.variables.entries, teamEnv.variableValues.values);
    const { reconcileClaudeSettingsEnvLocked } = await import('./claude-settings-env-reconcile.js');
    const changes = await reconcileClaudeSettingsEnvLocked(variables, localConfig);

    if (!changes) {
      log.debug('[claude-settings-env] skipped: another teamai process holds the record lock; the next pull retries');

      return;
    }

    for (const change of changes) {
      if (change.action === 'skipped') log.debug(`[claude-settings-env] ${change.tool}: skipped - ${change.reason}`);
    }

    if (options.silent) return;

    for (const change of changes.filter((item) => item.action === 'updated')) {
      log.info(`Claude settings.env updated in ${change.file}: ${change.keys?.join(', ')}. Restart Claude Code to apply.`);
    }

    for (const change of changes.filter((item) => item.action === 'removed')) {
      log.info(`Claude settings.env entries removed from ${change.file}: ${change.keys?.join(', ')}.`);
    }

    for (const change of changes.filter((item) => item.notable)) {
      log.warn(`Claude settings.env not applied to ${change.file}: ${change.reason}.`);
    }
  } catch (e) {
    log.warn(`Claude settings.env was not applied: ${e instanceof Error ? e.message : String(e)}`);
  }
}

/**
 * Reconcile the co-author policy across active scopes. Mirrors
 * reconcileMcpAllScopes: loops the installed scopes, loads each team config,
 * applies the resolved intent to every installed tool, and persists the
 * per-file `coAuthorManaged` markers so the pass stays idempotent.
 */
async function reconcileCoAuthorAllScopes(
  userConfig: LocalConfig | null,
  projectConfig: LocalConfig | null,
  options: GlobalOptions,
  /** The project scope's (#915). */
  recorder?: DeliveryRecorder,
): Promise<string[]> {
  if (options.dryRun) {
    // Nothing is written: the file that holds teamai's co-author entry now
    // stands in the preview of the delivered git exclude block (#915).
    if (projectConfig && recorder) {
      try {
        const teamConfig = await loadTeamConfig(projectConfig.repo.localPath, projectConfig);
        const { coAuthorLocalSettingsFiles } = await import('./coauthor-reconcile.js');

        const locals = teamConfig
          ? await coAuthorLocalSettingsFiles(teamConfig, projectConfig, (await loadStateForScope(projectConfig)).coAuthorManaged ?? {})
          : [];

        for (const local of locals) if (local.kind === 'holds') recorder.report('coauthor', local.file);
      } catch (e) {
        log.debug(`[dry-run] co-author preview skipped: ${e instanceof Error ? e.message : String(e)}`);
      }
    }

    return [];
  }

  const unwritten: string[] = [];
  const scopes = [userConfig, projectConfig].filter((c): c is LocalConfig => !!c);

  for (const localConfig of scopes) {
    const scopeRecorder = localConfig === projectConfig ? recorder : undefined;

    try {
      const teamConfig = await loadTeamConfig(localConfig.repo.localPath, localConfig);

      if (!teamConfig) {
        scopeRecorder?.failed('coauthor');
        continue;
      }

      const { coAuthorLocalSettingsFiles, reconcileCoAuthorForConfig } = await import('./coauthor-reconcile.js');
      const state = await loadStateForScope(localConfig);
      const { changes, managed } = await reconcileCoAuthorForConfig(teamConfig, localConfig, state);

      if (scopeRecorder) {
        // Read back from the file: the "already applied" skip does not read it.
        for (const local of await coAuthorLocalSettingsFiles(teamConfig, localConfig, managed)) {
          if (local.kind === 'holds') scopeRecorder.report('coauthor', local.file);

          // One that does not parse may still hold it: its line stays while it is on disk.
          if (local.kind === 'unreadable') scopeRecorder.failed('coauthor');
        }

        scopeRecorder.succeeded('coauthor');
      }

      const applied = changes.filter((c) => c.action === 'updated');

      for (const c of changes) {
        if (c.action === 'skipped') log.debug(`[coauthor] ${c.tool}: skipped — ${c.reason}`);
      }

      const failed = changes.filter((c) => c.failed);

      if (localConfig === projectConfig) unwritten.push(...failed.map((c) => `co-author setting for ${c.tool}`));

      // Also persists a dropped record of a pre-#993 shared file (#993).
      if (JSON.stringify(managed) !== JSON.stringify(state.coAuthorManaged ?? {})) {
        state.coAuthorManaged = managed;
        await saveStateForScope(state, localConfig);
      }

      if (options.silent) continue;

      // The pinned outcome fails on these, so a pinned pull, or the unpin, says why.
      if (localConfig === projectConfig && (localConfig.repo.ref !== undefined || options.teamRef !== undefined)) {
        for (const c of failed) log.warn(`[${installScopeName(localConfig.scope)}] The co-author setting was not written to ${c.file}: ${c.reason}`);
      }

      for (const c of changes.filter((change) => change.action === 'removed')) {
        log.info(`Removed the co-author setting an earlier teamai wrote to ${c.file}, a shared project file (teamai now writes it only to .claude/settings.local.json). Commit the change if the file is tracked.`);
      }

      for (const c of changes.filter((change) => change.action === 'moved')) {
        log.info(`Moved the co-author setting an earlier teamai wrote to ${c.file}, a shared project file, to .claude/settings.local.json; your trailer setting is unchanged. Commit the change if the file is tracked.`);
      }

      if (applied.length > 0) {
        const verb = applied[0].enabled ? 'enabled' : 'disabled';
        const tools = [...new Set(applied.map((c) => c.tool))];
        log.info(`Co-author trailer ${verb} for ${tools.join(', ')}. Restart your AI tool session to apply.`);
      }
    } catch (e) {
      scopeRecorder?.failed('coauthor');
      log.debug(`[${installScopeName(localConfig.scope)}] co-author reconcile skipped: ${e instanceof Error ? e.message : String(e)}`);

      if (localConfig === projectConfig) unwritten.push(`co-author: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  return unwritten;
}
