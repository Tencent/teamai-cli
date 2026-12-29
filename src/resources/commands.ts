import { lstat, rmdir } from 'node:fs/promises';
import path from 'node:path';
import { log } from '@teamai/shared/log';
import { readRegularFileNoLink } from '@teamai/shared/regular-file';
import { commandLocation, type Install } from '../locate.js';
import { describeSkillDirectoryBlock, findSkillDirectoryBlock } from '../skill-directory.js';
import { errnoCode, writeFileAtomic } from '../utils/fs.js';
import { contentHash, type DeliveredHashes, type DeliveryLedger, forgetDelivered, keepsTrackedCopy, recordedUnchanged, removeDelivered } from './delivered-copies.js';
import { RESOURCE_LAYOUTS, Resources } from './resolver.js';

type Location = NonNullable<ReturnType<typeof commandLocation>>;

async function entry(file: string) {
  try {
    return await lstat(file);
  } catch (error) {
    if (errnoCode(error) === 'ENOENT') return null;
    throw error;
  }
}

async function readCommands(root: string, namespaces: readonly string[] | 'legacy') {
  const dir = path.join(root, RESOURCE_LAYOUTS.commands.dir);
  const stat = await entry(dir);

  if (!stat) return [];

  if (!stat.isDirectory()) throw new Error(`${dir} must be a directory, not a link or file.`);
  const commands = [];
  const resolutions = await Resources.list(RESOURCE_LAYOUTS.commands, { team: { root, namespaces: async () => namespaces } });

  for (const result of resolutions) {
    if (result.kind === 'conflict') {
      log.warn(`Skipped /${result.name}: both ${result.first.source.path} and ${result.second.source.path} define it.`);
      // Keep the name in the desired set so cleanup leaves the installed copy in place.
      commands.push({ name: result.name, content: null });
      continue;
    }

    const { item, name } = result;

    if (item.layer === 'teamai') continue;
    const content = await readRegularFileNoLink(item.source.full, 'utf8');
    commands.push({ name, content, hash: contentHash(content) });
  }

  return commands;
}

function recordedCommands({ dir, suffix }: Location, previous: DeliveredHashes | undefined): string[] {
  return Object.keys(previous ?? {}).filter((file) => file.endsWith(suffix) && path.dirname(file) === dir);
}

async function directoryProblem({ base, dir }: Location): Promise<string | null> {
  const block = await findSkillDirectoryBlock(base, dir);

  if (block) return describeSkillDirectoryBlock(block);
  const directory = await entry(dir);

  return directory && !directory.isDirectory() ? `${dir} is not a directory` : null;
}

async function removable(files: string[], previous: DeliveredHashes | undefined, kept: string[], ledger?: DeliveryLedger): Promise<string[]> {
  const owned: string[] = [];

  for (const file of files) {
    if (await recordedUnchanged(previous, file)) owned.push(file);
    else if (await entry(file)) kept.push(`Kept ${file}: it changed since teamai delivered it.`);
    else if (ledger) forgetDelivered(ledger.hashes, file);
  }

  return owned;
}

export async function commandCopies(tool: string, install: Install, previous: DeliveredHashes | undefined, kept: string[]): Promise<string[]> {
  if (!previous) return [];
  const location = commandLocation(tool, install);

  if (!location) return [];
  const files = recordedCommands(location, previous);

  if (!files.length || await directoryProblem(location)) return [];

  return removable(files, previous, kept);
}

export async function syncCommands(
  install: Install, root: string, namespaces: readonly string[] | 'legacy', ledger: DeliveryLedger, dryRun: boolean,
): Promise<number> {
  const commands = await readCommands(root, namespaces);
  const seen = new Set<string>();
  let changes = 0;

  for (const tool of Object.keys(install.toolPaths)) {
    const location = commandLocation(tool, install);

    if (!location || seen.has(location.dir)) continue;
    const { dir, suffix } = location;
    const previous = recordedCommands(location, ledger.previous);

    if ((!commands.length && !previous.length) || !await location.enabled()) continue;
    seen.add(dir);
    const problem = await directoryProblem(location);

    if (problem) {
      log.warn(`Skipped commands for ${tool}: ${problem}.`);
      continue;
    }

    const desired = new Set(commands.map(({ name }) => path.join(dir, name + suffix)));
    const kept: string[] = [];
    const stale = previous.filter((file) => !desired.has(file));
    const owned = await removable(stale, ledger.previous, kept, dryRun ? undefined : ledger);

    for (const file of owned) {
      if (await keepsTrackedCopy(file)) continue;

      if (dryRun) log.info(`[dry-run] Would remove ${file}`);
      else await removeDelivered(ledger, file);
      changes++;
    }

    if (!dryRun && !commands.length && owned.length) await rmdir(dir).catch(() => undefined);

    for (const message of kept) log.warn(message);

    for (const { name, content, hash } of commands) {
      const file = path.join(dir, name + suffix);
      const existing = await entry(file);
      const unchanged = existing?.isFile() && await recordedUnchanged(ledger.previous, file);

      if (content === null) {
        if (unchanged) ledger.recorder?.report('commands', file);
        continue;
      }

      if (existing && !unchanged) {
        log.warn(`Kept ${file}: a local file or edit takes precedence over /${name}.`);
        continue;
      }

      if (!existing || ledger.previous?.[file] !== hash) {
        if (dryRun) log.info(`[dry-run] Would write ${file}`);
        else {
          await writeFileAtomic(file, content);
          ledger.hashes[file] = hash;
        }

        changes++;
      }

      ledger.recorder?.report('commands', file);
    }
  }

  ledger.recorder?.judgedAll('commands');

  return changes;
}
