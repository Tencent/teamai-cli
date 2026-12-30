import path from 'node:path';
import { autoDetectInit } from './config.js';
import { TEAM_MCP_ENTRIES, teamMcpDef } from './resources/mcp.js';
import { LayeredEntries } from './resources/layered-entries.js';
import { describeEntryFailure, describeOrigin, reportUndeliveredEntryNotices } from './namespaced-entries.js';
import {
  reconcileMcpForConfig,
  releaseCleanMcpGitExcludes,
  resolveMcpTargets,
  buildDesiredMcpContext,
  desiredMcpForTarget,
  installedMcpEntries,
  mcpTargetExcluded,
  shadowedMcpRecords,
  readMcpManifest,
  mcpManifestKey,
  describeMcpLocation,
  type McpChange,
} from './mcp-reconcile.js';
import { entryHash, museEntryHash, placeholderValue, referencedVars } from './resources/mcp-format.js';
import { reportMissingSecrets } from './env-advisories.js';
import { resolvesTeamEnv, resolveTeamEnv } from './env-resolution.js';
import { carriesResolvedValue, ensureExcludedFromGit } from './mcp-git-exclude.js';
import { log } from '@teamai/shared/log';
import type { GlobalOptions } from './types.js';
import { getUserHome } from '@teamai/shared/home';
import { mcpProjectReadWarningOf } from './tool-registry.js';

function displayPath(p: string): string {
  const home = getUserHome();

  if (p === home || p.startsWith(home + path.sep)) return `~${p.slice(home.length)}`;

  return p;
}

/** Print team MCP servers, their secret requirements, and where they are installed. */
export async function mcpList(_options: GlobalOptions): Promise<void> {
  // Read-only: the load never persists a migration (#893).
  const { localConfig, teamConfig } = await autoDetectInit(undefined, { dryRun: true });
  const resolution = await LayeredEntries.resolve(TEAM_MCP_ENTRIES, localConfig);

  if (resolution.kind === 'failed') {
    reportUndeliveredEntryNotices(resolution);
    log.error(describeEntryFailure(resolution.failure));
    process.exitCode = 1;

    return;
  }

  // A server an unknown or removed key takes out of the delivered set never
  // appears in the list below, so say why it is missing (#822).
  reportUndeliveredEntryNotices(resolution);
  const servers = resolution.entries;

  // HTTP mode has no repo tree to declare secrets in; a project that inherits the user scope has the user scope's.
  const teamEnv = resolvesTeamEnv(localConfig) ? await resolveTeamEnv(localConfig) : undefined;
  // A failed declaration is not "no secrets" (#879 Conflict 14): nothing says
  // which of a server's variables are secrets, so none is called set.
  const declarationsFailed = teamEnv?.declarations.kind === 'failed';

  if (teamEnv?.declarations.kind === 'failed') {
    log.error(describeEntryFailure(teamEnv.declarations.failure));
    process.exitCode = 1;
  }

  if (servers.length === 0) {
    log.info('No team MCP servers reach this directory (mcp/mcp.yaml, the active mcp/<ns>/mcp.yaml files and the MCP.yaml folders define none)');
    await reportMissingSecrets(localConfig, teamEnv);

    return;
  }

  const targets = await resolveMcpTargets(teamConfig, localConfig);

  if (localConfig.scope === 'project') {
    for (const warning of new Set(targets.map((target) => mcpProjectReadWarningOf(target.tool)).filter((value): value is string => value !== null))) {
      log.warn(`⚠ ${warning}`);
    }
  }

  // The team env already resolved above: resolving it again repeats its warnings.
  const desiredContext = await buildDesiredMcpContext(teamConfig, localConfig, { teamEnv });
  const { vars } = desiredContext;
  // Project scope reads THIS worktree's own per-worktree manifest, and the local scopes' records (#915); user the global file.
  const manifest = await readMcpManifest(localConfig);

  const installations = await Promise.all(targets.map(async (target) => {
    const records = manifest[mcpManifestKey(target)] ?? [];
    const entries = records.length > 0 ? await installedMcpEntries(target, { underKeyOnly: true }) : null;

    const names = records.filter((record) => {
      const entry = entries?.get(record.name);

      if (entry === undefined) return false;

      return entryHash(entry) === record.hash
        || (target.format === 'muse' && record.valueHash !== undefined && museEntryHash(entry) === record.valueHash);
    }).map(({ name }) => name);

    return { tool: target.tool, names };
  }));

  console.log(`Team MCP servers — mcp/ (${servers.length}):`);
  console.log('');

  for (const resolved of servers) {
    const s = teamMcpDef(localConfig, resolved);
    const endpoint = s.transport === 'stdio' ? `${s.command} ${(s.args ?? []).join(' ')}`.trim() : s.url;
    console.log(`  ${s.name}  [${s.transport}]`);

    if (s.description) console.log(`    ${s.description}`);
    console.log(`    endpoint: ${endpoint}`);
    console.log(`    from:     ${resolved.source} (${describeOrigin(resolved)})`);
    const roles = resolved.entry.server.roles;

    if (roles) console.log(`    roles:    ${roles.length > 0 ? roles.join(', ') : 'nobody'} (deprecated)`);

    const needed = referencedVars(s);

    if (needed.length > 0) {
      const missing = needed.filter((v) => !placeholderValue(vars, v));
      const state = declarationsFailed ? 'not resolved' : missing.length === 0 ? 'all set' : `MISSING: ${missing.join(', ')}`;
      console.log(`    secrets:  ${needed.join(', ')} (${state})`);
    }

    const installedIn = installations.filter(({ names }) => names.includes(s.name)).map(({ tool }) => tool);
    console.log(`    installed: ${installedIn.length > 0 ? installedIn.join(', ') : '(none)'}`);

    // Pull writes a resolved value only into a file git leaves out of a commit
    // (#882); an entry an earlier pull wrote there stays as it was. Only where
    // delivery would write it: its tools, transport, policy and requirements.
    for (const t of targets) {
      if (mcpTargetExcluded(localConfig, t)) continue;

      if (!carriesResolvedValue(t, [s], desiredMcpForTarget(t, [s], desiredContext).desired.keys())) continue;
      const exclusion = await ensureExcludedFromGit(t.file, { dryRun: true });

      if (exclusion.kind === 'failed') console.log(`    withheld: ${t.tool} — ${exclusion.reason}. ${exclusion.fix}`);
    }

    console.log('');
  }

  console.log('MCP-capable tools detected:');

  if (targets.length === 0) {
    console.log('  (none)');
  } else {
    for (const t of targets) {
      console.log(`  ${t.tool.padEnd(16)} ${describeMcpLocation({ ...t, file: displayPath(t.file) })}`);

      // The tool reads only the first of its user MCP files that exists (#993).
      for (const [file, names] of await shadowedMcpRecords(localConfig, t)) {
        console.log(`  ${''.padEnd(16)} teamai's ${names.join(', ')} ${names.length > 1 ? 'are' : 'is'} still in ${displayPath(file)}, `
          + `which ${t.tool} does not read: run \`teamai pull\` to move ${names.length > 1 ? 'them' : 'it'}.`);
      }
    }
  }

  await reportMissingSecrets(localConfig, teamEnv);
}

function reportChanges(changes: McpChange[]): void {
  const applied = changes.filter((c) => c.action !== 'skipped');
  const skipped = changes.filter((c) => c.action === 'skipped');

  for (const c of applied) console.log(`  ${c.action.padEnd(8)} ${c.tool}/${c.server}`);

  for (const c of skipped) console.log(`  skipped  ${c.tool}/${c.server} — ${c.reason}`);

  if (applied.length === 0 && skipped.length === 0) console.log('  (no changes)');
}

export async function mcpInject(
  options: GlobalOptions & { dryRun?: boolean; force?: boolean },
): Promise<void> {
  const { localConfig, teamConfig } = await autoDetectInit(undefined, { dryRun: options.dryRun });

  const { changes, wrote, unresolved, unparsed } = await reconcileMcpForConfig(teamConfig, localConfig, {
    dryRun: options.dryRun,
    force: options.force,
  });

  // The reason is already reported, and every installed server left as it was.
  if (unresolved) {
    process.exitCode = 1;

    return;
  }

  console.log(options.dryRun ? 'MCP inject (dry run):' : 'MCP inject:');
  reportChanges(changes);

  if (unparsed) {
    log.error('MCP injection incomplete: some tool configs could not be read or parsed. Fix the warnings above, then run `teamai mcp inject` again.');
    process.exitCode = 1;

    return;
  }

  if (wrote) log.success('MCP servers updated. Restart your AI tool session to load them.');
  else if (!options.dryRun) log.info('Already up to date.');
}

export async function mcpRemove(options: GlobalOptions): Promise<void> {
  const { localConfig, teamConfig } = await autoDetectInit(undefined, { dryRun: options.dryRun });

  const { changes, wrote, unparsed } = await reconcileMcpForConfig(teamConfig, localConfig, {
    removeAll: true,
    dryRun: options.dryRun,
  });

  // Nothing of teamai's is left for .git/info/exclude to protect (#882).
  if (!options.dryRun) await releaseCleanMcpGitExcludes(teamConfig, localConfig);

  console.log(options.dryRun ? 'MCP remove (dry run):' : 'MCP remove:');
  reportChanges(changes);

  if (unparsed) {
    log.error('MCP removal incomplete: some tool configs could not be read or parsed. Fix the warnings above, then run `teamai mcp remove` again.');
    process.exitCode = 1;

    return;
  }

  if (wrote) log.success('teamai-managed MCP servers removed.');
  else if (!options.dryRun) log.info('Nothing to remove.');
}
