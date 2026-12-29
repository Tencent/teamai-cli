import { lstat, readdir, rmdir } from 'node:fs/promises';
import path from 'node:path';
import { log } from '@teamai/shared/log';
import { readRegularFileNoLink } from '@teamai/shared/regular-file';
import { commandLocation, type Install } from '../locate.js';
import { isSafeNamespaceSegment } from '../manifest-schema.js';
import { declaredDirectories } from '../namespace-resolver.js';
import type { CheckoutRecord } from '../pull.js';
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

// An unreadable directory must not look like a withdrawal when pull cleans up stale copies.
async function commandEntries(dir: string) {
  const stat = await entry(dir);

  if (!stat) return [];

  if (!stat.isDirectory()) throw new Error(`${dir} must be a directory, not a link or file.`);

  return readdir(dir, { withFileTypes: true });
}

async function readCommands(root: string, namespaces: readonly string[] | 'legacy') {
  const layout = RESOURCE_LAYOUTS.commands;
  const dir = path.join(root, layout.dir);
  const entries = await commandEntries(dir);
  const directories = entries.flatMap((file) => file.isDirectory() && !file.name.startsWith('.') && isSafeNamespaceSegment(file.name) ? [file.name] : []);
  const active = namespaces === 'legacy' ? directories : namespaces;
  const candidates = [];

  for (const namespace of [null, ...declaredDirectories(active, directories)]) {
    const files = namespace === null ? entries : await commandEntries(path.join(dir, namespace));

    for (const file of files) {
      if (!file.isFile() && !file.isSymbolicLink()) continue;
      const name = layout.fileName(file.name);

      if (name === null) continue;
      const source = path.posix.join(layout.dir, namespace ?? '', file.name);
      candidates.push({ name, namespace, source, value: path.join(root, source) });
    }
  }

  const commands = [];

  for (const result of Resources.pick(candidates, active)) {
    if (result.kind === 'conflict') {
      log.warn(`Skipped /${result.name}: both ${result.first.source} and ${result.second.source} define it.`);
      // Keep the name in the desired set so cleanup leaves the installed copy in place.
      commands.push({ name: result.name, content: null });
      continue;
    }

    const { name, value } = result.item;
    const content = await readRegularFileNoLink(value, 'utf8');
    commands.push({ name, content, hash: contentHash(content) });
  }

  return commands;
}

function recordedCommands({ dir, suffix }: Location, hashes: DeliveredHashes): string[] {
  return Object.keys(hashes).filter((file) => file.endsWith(suffix) && path.dirname(file) === dir);
}

async function directoryProblem({ base, dir }: Location): Promise<string | null> {
  const block = await findSkillDirectoryBlock(base, dir);

  if (block) return describeSkillDirectoryBlock(block);
  const directory = await entry(dir);

  return directory && !directory.isDirectory() ? `${dir} is not a directory` : null;
}

async function removable(files: string[], hashes: DeliveredHashes, kept: string[], forgetMissing = false): Promise<string[]> {
  const owned: string[] = [];

  for (const file of files) {
    if (await recordedUnchanged(hashes, file)) owned.push(file);
    else if (await entry(file)) kept.push(`Kept ${file}: it changed since teamai delivered it.`);
    else if (forgetMissing) forgetDelivered(hashes, file);
  }

  return owned;
}

export type CommandCopies = Map<string, { base: string; hashes: DeliveredHashes }>;

export async function commandCopies(tool: string, install: Install, record: CheckoutRecord | undefined, kept: string[]): Promise<CommandCopies> {
  const copies: CommandCopies = new Map();
  const hashes = record?.commandHashes;

  if (!hashes) return copies;
  const location = commandLocation(tool, install);

  if (!location) return copies;
  const files = recordedCommands(location, hashes).filter((file) => record.delivered?.[file] === undefined);

  if (!files.length || await directoryProblem(location)) return copies;
  const proof = { base: location.base, hashes };

  for (const file of await removable(files, hashes, kept)) copies.set(file, proof);

  return copies;
}

export async function syncCommands(
  install: Install, root: string, namespaces: readonly string[] | 'legacy', ledger: DeliveryLedger, dryRun: boolean,
): Promise<number> {
  const commands = await readCommands(root, namespaces);
  const hashes = dryRun ? { ...ledger.commandHashes } : ledger.commandHashes;
  const seen = new Set<string>();
  let changes = 0;

  // A rule or agent can take over the same path, even with identical bytes.
  for (const file of Object.keys(hashes)) if (ledger.hashes[file] !== undefined) delete hashes[file];

  for (const tool of Object.keys(install.toolPaths)) {
    const location = commandLocation(tool, install);

    if (!location || seen.has(location.dir)) continue;
    const { dir, suffix } = location;
    const previous = recordedCommands(location, hashes);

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
    const owned = await removable(stale, hashes, kept, !dryRun);

    for (const file of owned) {
      if (await keepsTrackedCopy(file)) continue;

      if (dryRun) log.info(`[dry-run] Would remove ${file}`);
      else await removeDelivered({ ...ledger, hashes }, file);
      changes++;
    }

    if (!dryRun && !commands.length && owned.length) await rmdir(dir).catch(() => undefined);

    for (const message of kept) log.warn(message);

    for (const { name, content, hash } of commands) {
      const file = path.join(dir, name + suffix);
      const existing = await entry(file);
      const unchanged = existing?.isFile() && await recordedUnchanged(hashes, file);

      if (content === null) {
        if (unchanged) ledger.recorder?.report('commands', file);
        continue;
      }

      if (existing && !unchanged) {
        log.warn(`Kept ${file}: a local file or edit takes precedence over /${name}.`);
        continue;
      }

      if (!existing || hashes[file] !== hash) {
        if (dryRun) log.info(`[dry-run] Would write ${file}`);
        else {
          await writeFileAtomic(file, content);
          hashes[file] = hash;

          if (!existing) delete ledger.hashes[file];
        }

        changes++;
      }

      ledger.recorder?.report('commands', file);
    }
  }

  ledger.recorder?.judgedAll('commands');

  return changes;
}
