import path from 'node:path';
import { autoDetectInit, loadStateForScope, saveStateForScope } from './config.js';
import { reconcilePlacementRecords } from './utils/pending-push.js';
import { deliversEveryNamespace } from './resource-namespaces.js';
import { assertNotReadOnly } from './read-only.js';
import { DetachedTeamRepoError, pullRepo, pushRepoBranch, checkoutMaster, unusedBranchName, discardChanges, abandonPushBranch } from './utils/git.js';
import { createPrWithFallback, filterExistingTopLevelPaths, providerOpensPullRequests } from './push.js';
import { log, spinner } from '@teamai/shared/log';
import { getHandler } from './resources/index.js';
import type { ResourceHandler } from './resources/base.js';
import type { GlobalOptions, ResourceType, LocalConfig, TeamaiConfig, State } from './types.js';
import { askConfirmation } from './utils/prompt.js';

const REMOVABLE_TYPES: ResourceType[] = ['skills', 'rules', 'agents', 'mcp'];

type RemoveOptions = GlobalOptions & { role?: string; project?: string };

export async function remove(
  type: string,
  names: string[],
  options: RemoveOptions,
): Promise<void> {
  const removable = REMOVABLE_TYPES.find((supported) => supported === type);

  if (removable === undefined) {
    log.error(`Unsupported resource type: ${type}. Supported types: ${REMOVABLE_TYPES.join(', ')}`);
    process.exitCode = 1;

    return;
  }

  if (names.length === 0) {
    log.error('No resource names provided');
    process.exitCode = 1;

    return;
  }

  if (type !== 'mcp' && (options.role !== undefined || options.project !== undefined)) {
    log.error('--role and --project apply to `teamai remove mcp` only.');
    process.exitCode = 1;

    return;
  }

  // Auto-detect scope
  const { localConfig, teamConfig } = await autoDetectInit(undefined, { dryRun: options.dryRun });
  assertNotReadOnly(localConfig, 'teamai remove');

  // Self mode: run the removal PR in an isolated knowledge worktree so the
  // branch/commit never touches the user's active tree. A dry run reads a
  // throwaway checkout of the post-pull branch contents instead: the pull
  // below can reset a clone with unpushed commits (#900).
  if (options.dryRun || localConfig.repo.kind === 'self') {
    const { withKnowledgeWorktree, withDefaultBranchPreview, EmptyRepoError, PreviewFetchError, DirtyPreviewError } = await import('./utils/reports-branch.js');
    const body = (checkoutConfig: LocalConfig) => removeCore(removable, names, options, checkoutConfig, teamConfig);

    try {
      if (options.dryRun) {
        await withDefaultBranchPreview(localConfig, body, { allowStale: localConfig.repo.kind === 'self' });
      } else {
        await withKnowledgeWorktree(localConfig, body);
      }
    } catch (e) {
      // Every branch is a failed removal: the caller asked to remove something
      // and nothing was removed, so the exit code says so whichever way it failed.
      if (e instanceof DirtyPreviewError || e instanceof DetachedTeamRepoError) {
        log.error(e.message);
      } else if (e instanceof PreviewFetchError) {
        refuseUnrefreshedRemoval(names, e);
      } else if (e instanceof EmptyRepoError) {
        log.error(e.message);
      } else {
        log.error(`Remove failed: ${e instanceof Error ? e.message : String(e)}`);
      }

      process.exitCode = 1;
    }

    return;
  }

  await removeCore(removable, names, options, localConfig, teamConfig);
}

function refuseUnrefreshedRemoval(names: string[], cause: unknown): void {
  log.error(
    `The team repo could not be refreshed (${cause instanceof Error ? cause.message : String(cause)}), so what "${names.join(', ')}" `
    + 'names cannot be resolved against the current default branch. Nothing was removed. '
    + 'Fix the pull (run `teamai pull` to see why) and retry.',
  );
  process.exitCode = 1;
}

async function removeCore(
  type: ResourceType,
  names: string[],
  options: RemoveOptions,
  localConfig: LocalConfig,
  teamConfig: TeamaiConfig,
): Promise<void> {
  // Pull latest before making changes. In self mode and on a dry run the
  // checkout already models the refreshed contents, so skip the pull.
  // A clone that could not be refreshed is not the default branch: a placement
  // merged since the last pull is not recorded there, so the bare name the
  // author types falls back to the stem and removes that agent from every
  // namespace (#649 review). Removing is a write, so stop instead of guessing.
  if (localConfig.repo.kind !== 'self' && !options.dryRun) {
    try {
      await pullRepo(localConfig.repo.localPath);
    } catch (e) {
      refuseUnrefreshedRemoval(names, e);

      return;
    }
  }

  // `publishedNameFor` below resolves the bare name the author types through
  // the placement record, and a placement becomes a record only once it has
  // landed on the default branch — which this may be the first command to see.
  // The reconciled records are handed to `publishedNameFor` rather than read
  // back from disk, so a dry run resolves the same names without saving them.
  // Not best-effort here: a placement that merged but is not a record resolves
  // to the bare stem — and that removes the agent from every namespace.
  let recordsState: State;

  try {
    recordsState = await loadStateForScope(localConfig);

    if (await reconcilePlacementRecords(localConfig.repo.localPath, recordsState, undefined, () => deliversEveryNamespace(localConfig))
      && !options.dryRun) {
      await saveStateForScope(recordsState, localConfig);
    }
  } catch (e) {
    log.error(
      `Could not bring this machine's placement records up to date (${e instanceof Error ? e.message : String(e)}), `
      + 'so the names given cannot be resolved safely. Nothing was removed. '
      + 'Check that the teamai state file is writable, then retry.',
    );
    process.exitCode = 1;

    return;
  }

  const handler = getHandler(type);

  // Verify which resources exist
  const teamItems = await handler.scanTeamForPull(teamConfig, localConfig);
  const localItems = await handler.scanLocalForPush(teamConfig, localConfig);

  // Agents deploy flattened, so the team scan names them by bare stem. Their
  // `<ns>/<stem>` is what names ONE of them: without it a machine holding no
  // placement record could only type the stem, which removes that agent from
  // every namespace (#649 review).
  // MCP servers likewise: one name can be defined in mcp/mcp.yaml and in any
  // mcp/<ns>/mcp.yaml, and `<ns>/<name>` is the one in that namespace.
  // Skills too, at the root of skills/ and in any namespace, whatever the
  // member's role (#2467).
  const qualified = (item: { name: string; namespace?: string }): string => (
    (type === 'agents' || type === 'mcp' || type === 'skills') && item.namespace ? `${item.namespace}/${item.name}` : item.name
  );

  // A skill the team repo does not hold has no source to remove: its tombstone alone would hide the name from everyone.
  const allNames = new Set([...teamItems.map(qualified), ...type === 'skills' ? [] : localItems.map((i) => i.name)]);

  const found: string[] = [];
  const notFound: string[] = [];
  let ambiguous = false;

  for (const name of names) {
    // The placement record is consulted FIRST. A resource this machine placed
    // in a namespace is published as `<ns>/<name>`, while the author's local
    // copy — and so the name they type — is the bare one; and the LOCAL scan
    // contributes that bare name whenever their copy has edits. Taking the
    // bare match would delete the local copy, report success, and leave the
    // namespaced team file published (#649 review).
    const published = await handler.publishedNameFor(name, localConfig, recordsState);

    if (published) {
      // Not cross-checked against `allNames`: `publishedNameFor` has already
      // proved the file is in the team repo, and the scans do not all spell a
      // namespaced resource the same way — `scanTeamForPull` reports an agent
      // by its bare stem, so requiring membership here silently fell back to
      // the bare name and removed that agent from EVERY namespace (#649 review).
      log.info(`${name} was published as ${published}`);
      found.push(published);
      continue;
    }

    if (type === 'mcp' && !name.includes('/')) {
      const candidates = teamItems.filter((item) => item.name === name).map((item) => ({ name: qualified(item), source: item.relativePath }));
      const target = await mcpRemovalTarget(name, candidates, localConfig, options);

      switch (target.kind) {
        case 'ambiguous':
          ambiguous = true;
          break;
        case 'not-found':
          notFound.push(name);
          break;
        case 'target':
          if (target.name !== name) log.info(`${name} is ${target.name}`);
          found.push(target.name);
          break;
        default: {
          const unhandled: never = target;
          throw new Error(`Unhandled MCP removal target: ${JSON.stringify(unhandled)}`);
        }
      }

      continue;
    }

    if (type === 'skills' && !name.includes('/')) {
      // As for MCP: the root's skill when the root has one, else the one namespace that does (#2467).
      const places = teamItems.filter((item) => item.name === name);

      if (!places.some((item) => item.namespace === undefined) && places.length > 1) {
        log.error(
          `Skill "${name}" is not at the root of skills/ but in several namespaces (${places.map((item) => item.relativePath).join(', ')}), `
          + `and each reaches different members. Name the one to remove, e.g. \`teamai remove skills ${places.map(qualified)[0] ?? name}\`.`,
        );
        ambiguous = true;
        continue;
      }

      const only = places.length === 1 ? places[0] : undefined;

      if (only?.namespace !== undefined) {
        log.info(`${name} is ${qualified(only)}`);
        found.push(qualified(only));
        continue;
      }

      const others = places.flatMap((item) => (item.namespace === undefined ? [] : [qualified(item)]));

      if (others.length > 0) log.info(`${name} is the skill at the root of skills/; ${others.join(', ')} stays. Name it to remove it instead.`);
    }

    if (type === 'agents' && !name.includes('/')) {
      const sameStem = teamItems.filter((item) => item.name === name).map(qualified);

      if (sameStem.length > 1) {
        log.error(
          `"${name}" names agents in several places (${sameStem.join(', ')}), and removing it would take `
          + `all of them. Name the one to remove, e.g. \`teamai remove agents ${sameStem[0]}\`.`,
        );
        ambiguous = true;
        continue;
      }

      // The one team agent of that stem, named exactly, so the tombstone names
      // it and not the stem every other namespace shares.
      const only = sameStem[0];

      if (only && only !== name) {
        log.info(`${name} is ${only}`);
        found.push(only);
        continue;
      }
    }

    if (allNames.has(name)) {
      found.push(name);
    } else {
      notFound.push(name);
    }
  }

  if (notFound.length > 0) {
    log.warn(`Not found (skipping): ${notFound.join(', ')}`);
  }

  // Stop the whole run rather than remove the other names alone: the user
  // asked for all of them, and has to say which of the ambiguous ones.
  if (ambiguous) {
    log.error('Nothing was removed.');
    process.exitCode = 1;

    return;
  }

  if (found.length === 0) {
    log.error('No matching resources found to remove');
    log.info(`Available ${type}:`);

    for (const n of [...allNames].sort()) {
      console.log(`  - ${n}`);
    }

    process.exitCode = 1;

    return;
  }

  // Show what will be removed
  console.log('');
  console.log(`Will remove ${found.length} ${type}:`);

  for (const name of found) {
    console.log(`  - ${name}`);
  }

  console.log('');
  console.log('From: team repo + all local AI tool directories');
  console.log('');

  if (options.dryRun) {
    log.info('Dry run — no changes made');

    return;
  }

  // `askConfirmation` returns false without a TTY, so a scripted run can only
  // get past this prompt through `--force` (issue #591). Same shape as the
  // uninstall prompt, so the two stay refactorable together.
  if (!options.force) {
    const confirmed = await askConfirmation('Are you sure? [y/N] ');

    if (!confirmed) {
      log.info('Cancelled');

      return;
    }
  }

  const spin = (await spinner(`Removing ${found.length} ${type}...`)).start();

  // What the removal commits, and so what a failed one puts back: a tombstone
  // left in the working tree would ride along in the next commit (#2467).
  const candidateDirs = [`${type}/`, 'rules/', '.codebuddy-plugin/'];

  const discard = async (): Promise<void> => {
    try {
      await discardChanges(localConfig.repo.localPath, candidateDirs);
    } catch (e) {
      log.warn(
        `Could not put ${candidateDirs.join(', ')} of the team checkout back (${e instanceof Error ? e.message : String(e)}). `
        + `Run \`git -C ${localConfig.repo.localPath} status\` and discard what this removal left there before the next one.`,
      );
    }
  };

  // Remove all resources
  let totalRemoved = 0;
  // The names whose copies outside the team checkout went too: a removal that does not reach the team delivers them again.
  const deletedLocally: string[] = [];
  const inTeamCheckout = (file: string): boolean => !path.relative(localConfig.repo.localPath, path.resolve(localConfig.repo.localPath, file)).startsWith('..');

  try {
    for (const name of found) {
      const removedPaths = await handler.removeItem(name, teamConfig, localConfig);
      totalRemoved += removedPaths.length;

      if (removedPaths.some((file) => !inTeamCheckout(file))) deletedLocally.push(name);
    }
  } catch (e) {
    await discard();
    throw e;
  }

  // Refresh marketplace.json if skills were removed
  if (type === 'skills') {
    try {
      const { refreshMarketplace } = await import('./resources/marketplace.js');
      const updated = await refreshMarketplace(localConfig.repo.localPath);

      if (updated) {
        log.debug('Refreshed marketplace.json after skill removal');
      }
    } catch (e) {
      log.debug(`Marketplace refresh skipped: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  if (totalRemoved === 0) {
    spin.fail('Nothing was removed');
    process.exitCode = 1;
    await discard();

    return;
  }

  // Git commit and push via a single branch + MR
  let branchName: string | undefined;
  let pushed = false;

  try {
    // A second removal within the same second would otherwise reuse this one's branch name, which the first left behind.
    branchName = await unusedBranchName(localConfig.repo.localPath, localConfig.username);

    const nameList = found.length <= 3
      ? found.map((n) => `"${n}"`).join(', ')
      : `${found.slice(0, 3).map((n) => `"${n}"`).join(', ')} and ${found.length - 3} more`;

    const commitMsg = `[teamai] Remove ${found.length} ${type}: ${nameList} by ${localConfig.username}`;

    const gitFiles = await filterExistingTopLevelPaths(
      localConfig.repo.localPath,
      candidateDirs,
    );

    const hasChanges = await pushRepoBranch(
      localConfig.repo.localPath,
      commitMsg,
      gitFiles,
      branchName,
    );

    pushed = true;

    if (!hasChanges) {
      spin.succeed('No changes to push');
    } else {
      spin.succeed(`Removed ${found.length} ${type} from ${totalRemoved} location(s)`);

      // Create PR/MR via provider (shared helper — DRY)
      const prUrl = await createPrWithFallback(
        teamConfig,
        localConfig,
        branchName,
        commitMsg,
        `Remove ${found.length} ${type}: ${nameList}`,
      );

      // A branch no one reviews does not deliver the removal, so the removal is
      // not done — unless nothing here opens pull requests at all: a provider
      // that reaches only git, or a remote that names no hosted repository.
      if (!prUrl && providerOpensPullRequests(teamConfig, localConfig)) process.exitCode = 1;

      // Switch back to master after PR creation
      await checkoutMaster(localConfig.repo.localPath);
    }
  } catch (e) {
    spin.fail(`Git push failed: ${e instanceof Error ? e.message : String(e)}`);
    process.exitCode = 1;
    await discard();

    // The removal is committed on its push branch, and the member's copies are gone, while nothing reached the team (#2467).
    if (!pushed) await undoUnpushedRemoval(handler, branchName, deletedLocally, qualified, teamConfig, localConfig);

    return;
  }

  // Clean up state tracking
  const state = await loadStateForScope(localConfig);

  if (type === 'skills') {
    const removedSkills = new Set(found.map((name) => path.posix.basename(name)));
    state.pushedSkills = state.pushedSkills.filter((s) => !removedSkills.has(s));
  }

  if (type === 'rules') {
    state.pushedRules = state.pushedRules.filter((r) => !found.includes(r));
  }

  // Placement records are NOT dropped here: the removal exists only on its push
  // branch until the PR merges, and a retry meanwhile must still resolve the
  // bare name to the one namespaced file — for an agent, the bare stem removes
  // it from every namespace (#649 review). `reconcilePlacementRecords` drops a
  // record once the default branch no longer has its file.
  // `wiki` is not tracked in pushedX state; nothing to clean here.
  await saveStateForScope(state, localConfig);
}

/**
 * Put back what a removal whose push failed did: the team checkout on its
 * default branch as it was, without the push branch, then the copies it
 * deleted outside the checkout delivered again from the team source that is
 * back, as pull delivers them. Each step that fails says how to finish it.
 */
async function undoUnpushedRemoval(
  handler: ResourceHandler,
  branchName: string | undefined,
  names: readonly string[],
  qualified: (item: { name: string; namespace?: string }) => string,
  teamConfig: TeamaiConfig,
  localConfig: LocalConfig,
): Promise<void> {
  const repo = localConfig.repo.localPath;

  try {
    if (branchName !== undefined) await abandonPushBranch(repo, branchName);
  } catch (e) {
    log.warn(
      `Could not leave ${branchName} for the default branch of the team checkout (${e instanceof Error ? e.message : String(e)}). `
      + `Run \`git -C ${repo} checkout -\` and \`git -C ${repo} branch -D ${branchName}\` before the next pull.`,
    );

    return;
  }

  if (names.length > 0) {
    try {
      const record = await (await import('./pull.js')).editDeliveryRecord(localConfig);
      const items = (await handler.scanTeamForPull(teamConfig, localConfig)).filter((item) => names.includes(qualified(item)));

      for (const item of items) await handler.pullItem(item, teamConfig, localConfig, record.ledger);
      await record.save();
    } catch (e) {
      log.warn(
        `Could not deliver ${names.join(', ')} again (${e instanceof Error ? e.message : String(e)}). `
        + 'Run `teamai pull --force` to get the copies this removal deleted back.',
      );

      return;
    }
  }

  log.info(`Nothing was removed: the team checkout is back as it was${names.length > 0 ? `, and ${names.join(', ')} delivered again` : ''}. Fix the push, then retry.`);
}

type McpRemovalTarget = { kind: 'target'; name: string } | { kind: 'ambiguous' } | { kind: 'not-found' };

/**
 * Which file `remove mcp <name>` edits, by the convention push uses: the root
 * file by default, a flag picks a namespace. Without a flag that is the root
 * file when it defines the name, else the one namespace file that does; a name
 * that only several namespace files define is refused, since each reaches
 * different members.
 * Returns the qualified name (`<ns>/<name>`, or the bare name for the root
 * file), `not-found` when no file defines it, or `ambiguous` after reporting
 * why. Tagged, so a server literally named `ambiguous` is still a name (#862).
 */
async function mcpRemovalTarget(
  name: string,
  candidates: ReadonlyArray<{ name: string; source: string }>,
  localConfig: LocalConfig,
  options: RemoveOptions,
): Promise<McpRemovalTarget> {
  const names = candidates.map((candidate) => candidate.name);

  if (options.role !== undefined || options.project !== undefined) {
    const { entryFilePath, entryNamespaceFromFlags } = await import('./namespaced-entries.js');
    const target = await entryNamespaceFromFlags(localConfig.repo.localPath, 'mcp', options);

    if (!target.ok) {
      log.error(target.message);

      return { kind: 'ambiguous' };
    }

    const wanted = target.namespace === null ? name : `${target.namespace}/${name}`;

    if (names.includes(wanted)) return { kind: 'target', name: wanted };
    // The team scan skipped the named file, so "not found" would be a guess.
    const file = entryFilePath('mcp', target.namespace);

    if ((await unreadableMcpFiles(localConfig.repo.localPath)).includes(file)) {
      log.error(`${file} does not parse, so "${name}" cannot be found in it. Fix it in the team repo, then retry.`);

      return { kind: 'ambiguous' };
    }

    return { kind: 'not-found' };
  }

  if (names.includes(name)) return { kind: 'target', name };
  // The team scan skips a file that does not parse, so the candidates may miss
  // the root server this name removes by default, or a second namespace that
  // makes it ambiguous. Picking from what is left would remove the wrong one.
  const unreadable = await unreadableMcpFiles(localConfig.repo.localPath);

  if (unreadable.length > 0) {
    log.error(
      `Cannot tell which MCP file defines "${name}": ${unreadable.join(', ')} does not parse. `
      + 'Fix it in the team repo, or pass --role <ns> or --project <id> to name the file.',
    );

    return { kind: 'ambiguous' };
  }

  if (candidates.length > 1) {
    log.error(
      `MCP server "${name}" is not defined at the root of mcp/ but in several namespaces (${candidates.map((candidate) => candidate.source).join(', ')}), `
      + 'and each reaches different members. Pass --role <ns> or --project <id> to remove it from one of them.',
    );

    return { kind: 'ambiguous' };
  }

  const only = names[0];

  return only === undefined ? { kind: 'not-found' } : { kind: 'target', name: only };
}

/** The MCP files, root and namespace, that exist and cannot be read or parsed. */
async function unreadableMcpFiles(repoPath: string): Promise<string[]> {
  const { listEntryFiles } = await import('./namespaced-entries.js');
  const { readTeamMcpFile } = await import('./resources/mcp.js');
  const unreadable: string[] = [];

  for (const { relativePath, absolutePath } of await listEntryFiles(repoPath, 'mcp')) {
    const read = await readTeamMcpFile(absolutePath, relativePath);

    if (read?.ok === false) unreadable.push(relativePath);
  }

  return unreadable;
}
