import {
  detectProjectConfig,
  loadStateForScope,
  requireInit,
  saveLocalConfig,
  saveLocalConfigForScope,
  saveStateForScope,
} from './config.js';
import path from 'node:path';
import { log } from '@teamai/shared/log';
import { listFilesRecursive, readFileSafe } from './utils/fs.js';
import { parseTeamMcpServers } from './resources/mcp.js';
import type { GlobalOptions, LocalConfig } from './types.js';

async function resolveExcludeScope(options: GlobalOptions = {}): Promise<LocalConfig> {
  const projectConfig = await detectProjectConfig(undefined, undefined, options);

  return projectConfig ?? (await requireInit(options)).localConfig;
}

async function saveExcludeScopeConfig(localConfig: LocalConfig): Promise<void> {
  if (localConfig.scope === 'project') {
    await saveLocalConfigForScope(localConfig, 'project', localConfig.projectRoot);
  } else {
    await saveLocalConfig(localConfig);
  }

  // A changed exclude list must bypass pull's unchanged-revision fast path so
  // excluded skills are removed, or newly included skills are restored.
  try {
    const state = await loadStateForScope(localConfig);
    state.lastPullRev = null;
    await saveStateForScope(state, localConfig);
  } catch {
    // Missing/corrupt state is non-critical: the next pull performs a full sync.
  }
}

/**
 * The stored exclusions as they should be written: trimmed, blank entries
 * dropped, duplicates removed, sorted. `changed` says whether the stored list
 * differed from that, so a command that adds nothing can still persist the
 * cleanup: a padded or blank entry, but also a duplicate, which the sorted
 * write collapses.
 */
function normalizeExclusions(skills: string[] | undefined) {
  const stored = skills ?? [];
  const values = [...new Set(stored.map((skill) => skill.trim()).filter(Boolean))].sort();
  const changed = values.length !== stored.length || values.some((skill, index) => skill !== stored[index]);

  return { values, changed };
}

export async function excludeList(_options: GlobalOptions): Promise<void> {
  // Read-only: the load never persists a migration (#893).
  const config = await resolveExcludeScope({ dryRun: true });
  const excludedSkills = config.excludedSkills ?? [];

  if (excludedSkills.length === 0) {
    log.info('Nothing is excluded. (pull syncs all role skills)');

    return;
  }

  log.info(`Excluded (${excludedSkills.length}):`);

  for (const skill of excludedSkills) log.dim(`  ${skill}`);
}

/**
 * The skills and MCP servers this team repo declares, by name, across the flat and namespaced layouts: an exclusion of a
 * name none of them has matches nothing, so it is worth a warning rather than a silent no-op.
 */
async function teamResourceNames(repoPath: string): Promise<Set<string>> {
  const names = new Set<string>();
  const skills = await listFilesRecursive(path.join(repoPath, 'skills'));

  for (const file of skills) {
    const base = path.basename(file);

    if (base === 'SKILL.md') names.add(path.basename(path.dirname(file)));
    else if (base.endsWith('.md')) names.add(base.slice(0, -'.md'.length));
  }

  const mcp = await listFilesRecursive(path.join(repoPath, 'mcp'));

  for (const file of mcp) {
    if (path.extname(file) !== '.yaml' && path.extname(file) !== '.yml') continue;

    const content = await readFileSafe(path.join(repoPath, 'mcp', file));

    for (const server of content ? parseTeamMcpServers(content) ?? [] : []) names.add(server.name);
  }

  return names;
}

export async function excludeAdd(skills: string[], options: GlobalOptions): Promise<void> {
  const named = skills.map((skill) => skill.trim());

  if (named.some((skill) => skill.length === 0)) {
    log.error('Skill names cannot be empty or only whitespace.');
    process.exitCode = 1;

    return;
  }

  const config = await resolveExcludeScope(options);
  const { values: stored, changed } = normalizeExclusions(config.excludedSkills);
  const existing = new Set(stored);

  const added = named.filter((skill) => {
    if (existing.has(skill)) return false;
    existing.add(skill);

    return true;
  });

  if (added.length === 0 && !changed) {
    log.info('Already excluded.');

    return;
  }

  const known = await teamResourceNames(config.repo.localPath);
  const unknown = added.filter((skill) => !known.has(skill));

  if (known.size > 0 && unknown.length > 0) {
    log.warn(`No team skill or MCP server named ${unknown.map((skill) => `"${skill}"`).join(', ')} is in this team repo; the exclusion applies if one is added later.`);
  }

  if (options.dryRun) {
    if (added.length > 0) log.info(`[dry-run] Would exclude: ${added.join(', ')}`);

    return;
  }

  await saveExcludeScopeConfig({ ...config, excludedSkills: [...existing].sort() });

  if (added.length > 0) log.success(`Excluded: ${added.join(', ')}`);
  else log.success('Removed blank or padded entries from the exclude list.');

  log.dim('Run `teamai pull` to remove them from local AI tools.');
}

export async function excludeRemove(skills: string[], options: GlobalOptions): Promise<void> {
  const named = skills.map((skill) => skill.trim());

  if (named.some((skill) => skill.length === 0)) {
    log.error('Skill names cannot be empty or only whitespace.');
    process.exitCode = 1;

    return;
  }

  const config = await resolveExcludeScope(options);
  const { values: stored, changed } = normalizeExclusions(config.excludedSkills);
  const existing = new Set(stored);
  const removed = named.filter((skill) => existing.delete(skill));

  if (removed.length === 0 && !changed) {
    log.info('None of those were excluded.');

    return;
  }

  if (options.dryRun) {
    if (removed.length > 0) log.info(`[dry-run] Would remove from exclude list: ${removed.join(', ')}`);

    return;
  }

  await saveExcludeScopeConfig({
    ...config,
    excludedSkills: existing.size > 0 ? [...existing].sort() : undefined,
  });

  if (removed.length > 0) log.success(`Removed from exclude list: ${removed.join(', ')}`);
  else log.success('Removed blank or padded entries from the exclude list.');

  log.dim('Run `teamai pull` to sync them again.');
}
