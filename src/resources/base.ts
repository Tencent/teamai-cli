import path from 'node:path';
import { toolInstallRoot } from '../types.js';
import type { ResourceType, ResourceItem, ResourceDiff, DeliveryTarget, TeamaiConfig, LocalConfig, PendingPush, State } from '../types.js';

/** The placement records `publishedNameFor` resolves a bare name through. */
export type PlacementRecords = Pick<State, 'placedRules' | 'placedAgents'>;

import { readFileSafe, writeFile, ensureDir, pathExists } from '../utils/fs.js';
import { warnOnce } from '../utils/warn-once.js';
import { getUserHome } from '@teamai/shared/home';
import type { DeliveryLedger } from './delivered-copies.js';

const TOMBSTONE_FILE = '.removed';

/**
 * Whether a tombstone entry in `<type>/.removed` is a safe relative resource name.
 * Rejects empty strings, null bytes, backslashes, absolute or drive-prefixed paths,
 * and `.` or `..` segments; enforces single-segment names for skills and at most
 * `<namespace>/<stem>` for agents.
 */
export function isSafeTombstoneName(name: string, type: ResourceType): boolean {
  if (name.length === 0 || name.includes('\0') || name.includes('\\')) return false;

  if (path.posix.isAbsolute(name) || path.win32.isAbsolute(name) || /^[A-Za-z]:/.test(name)) return false;

  const segments = name.split('/');

  if (segments.some((segment) => segment.length === 0 || segment === '.' || segment === '..')) return false;

  if (type === 'rules' || type === 'docs') return true;

  if (type === 'agents') return segments.length <= 2;

  return segments.length === 1;
}

/**
 * Abstract base class for resource handlers.
 * Each resource type (skills, rules, docs, env, agents, hooks, mcp) implements this.
 */
/**
 * What `push` knows before it scans. The destination an explicit
 * `--role`/`--project` names, which only agents read: their scan has to
 * decide which team file a local edit is an edit OF, and that answer changes
 * when the user has named a namespace (see `AgentsHandler.scanLocalForPush`).
 * And the open-PR records, which only skills read: an open PR is proof of
 * where a new skill goes, so it decides the copy's destination before copies
 * from several tools are merged (see `SkillsHandler.scanLocalForPush`).
 */
export interface ScanForPushOptions {
  /** The namespace `--role <ns>` / `--project <id>` resolved to, if any. */
  namespace?: string;
  /** Open-PR records whose branch is still on origin. */
  pending?: readonly PendingPush[];
  /** The real path of the copy `push --skill` names: --skill, not the scan, says why it is left out as another namespace's. */
  requestedSkillPath?: string;
}

export abstract class ResourceHandler {
  abstract readonly type: ResourceType;

  /**
   * Scan local sources for items that could be pushed to the team repo.
   * Returns items found locally that are not yet in the team repo.
   */
  abstract scanLocalForPush(
    teamConfig: TeamaiConfig,
    localConfig: LocalConfig,
    options?: ScanForPushOptions,
  ): Promise<ResourceItem[]>;

  /**
   * Scan team repo for items that should be pulled to local.
   * Returns items from the team repo.
   */
  abstract scanTeamForPull(
    teamConfig: TeamaiConfig,
    localConfig: LocalConfig,
  ): Promise<ResourceItem[]>;

  /**
   * Copy a resource item from local to the team repo directory.
   */
  abstract pushItem(
    item: ResourceItem,
    teamConfig: TeamaiConfig,
    localConfig: LocalConfig,
  ): Promise<void>;

  /**
   * Pull a resource item from the team repo and inject into local AI tool directories.
   * With `ledger`, a skill, rule or agent copy the member changed since teamai
   * delivered it is kept, and each write is recorded (#822).
   */
  abstract pullItem(
    item: ResourceItem,
    teamConfig: TeamaiConfig,
    localConfig: LocalConfig,
    ledger?: DeliveryLedger,
  ): Promise<void>;

  /**
   * Remove a resource from the team repo and all local AI tool directories.
   * Returns the list of paths that were removed.
   */
  abstract removeItem(
    name: string,
    teamConfig: TeamaiConfig,
    localConfig: LocalConfig,
  ): Promise<string[]>;

  /**
   * The name this resource is published under, when the user typed a different
   * one. `remove` matches what the user types against the team repo, where a
   * placed resource lives at `<root>/<ns>/<name>`; the author's local copy is
   * still at the resource root, so they know it by its bare name and `remove`
   * would answer "not found". Handlers that keep a placement record resolve it
   * here, from `records` as the caller reconciled them. Returns null when there
   * is nothing to translate.
   */
  async publishedNameFor(_name: string, _localConfig: LocalConfig, _records: PlacementRecords): Promise<string | null> {
    return null;
  }

  /**
   * Where `item` lands for each tool that can receive it on this machine.
   *
   * Read-only by contract: resolving a destination must never write, so the
   * same answer serves the sync and the checks that verify it. Two resolvers
   * for one destination is how "Synced N skills" ends up true while a tool
   * receives nothing (#598, #624).
   *
   * A tool that cannot receive the item is absent from the result: not
   * installed, no configured path, or outside the item's own targets.
   *
   * The default is empty, which also covers a resource with no per-tool file
   * destination at all. Docs land in one directory, env in one shell profile,
   * and hooks and MCP are entries inside a tool's own config file, so those
   * keep checks of their own instead of a sentinel tool.
   *
   * `received` names the items this member receives in this scope, when the
   * caller already resolved them; a handler that needs them otherwise
   * resolves them itself (rules, for a tool that writes them flat).
   */
  async deliveryTargets(
    _teamConfig: TeamaiConfig,
    _localConfig: LocalConfig,
    _item: ResourceItem,
    _received?: readonly string[],
  ): Promise<DeliveryTarget[]> {
    return [];
  }

  /**
   * Check if an AI tool is installed by verifying its root directory exists.
   * e.g. for toolPath ".codebuddy/skills", checks if ~/.codebuddy/ exists.
   * This prevents creating directories for tools the user hasn't installed.
   * @param baseDir - Override base directory (defaults to HOME). Used for project scope.
   * @param rootSegment - The root to probe, when the caller can name it better
   *   than the path's shape can (a member's recorded `toolRoots` entry; see
   *   `toolGateRoot`). Defaults to `toolInstallRoot(toolPath)`.
   */
  static async isToolInstalled(toolPath: string, baseDir?: string, rootSegment?: string): Promise<boolean> {
    const base = baseDir ?? getUserHome();
    const toolRoot = path.join(base, rootSegment ?? toolInstallRoot(toolPath));

    return pathExists(toolRoot);
  }

  /**
   * Read the tombstone file (`<type>/.removed`) from the team repo.
   * Returns a Set of resource names that have been explicitly deleted.
   */
  async readTombstones(localConfig: LocalConfig): Promise<Set<string>> {
    const tombstonePath = path.join(localConfig.repo.localPath, this.type, TOMBSTONE_FILE);
    const content = await readFileSafe(tombstonePath);

    if (!content) return new Set();

    const result = new Set<string>();

    for (const line of content.split('\n')) {
      const entry = line.trim();

      if (entry.length === 0) continue;

      if (!isSafeTombstoneName(entry, this.type)) {
        warnOnce(`Ignored unsafe tombstone "${entry}" in ${this.type}/${TOMBSTONE_FILE}.`);
        continue;
      }

      result.add(entry);
    }

    return result;
  }

  /**
   * Append a resource name to the tombstone file, deduplicating and sorting.
   */
  async addTombstone(name: string, localConfig: LocalConfig): Promise<void> {
    if (!isSafeTombstoneName(name, this.type)) {
      throw new Error(`Invalid tombstone name "${name}" for ${this.type}`);
    }

    const dir = path.join(localConfig.repo.localPath, this.type);
    await ensureDir(dir);
    const tombstonePath = path.join(dir, TOMBSTONE_FILE);
    const existing = await this.readTombstones(localConfig);
    existing.add(name);
    const sorted = [...existing].sort();
    await writeFile(tombstonePath, sorted.join('\n') + '\n');
  }

  /**
   * Compute diff between local and team repo for this resource type.
   */
  async diff(
    teamConfig: TeamaiConfig,
    localConfig: LocalConfig,
  ): Promise<ResourceDiff> {
    const localItems = await this.scanLocalForPush(teamConfig, localConfig);
    const teamItems = await this.scanTeamForPull(teamConfig, localConfig);

    const teamNames = new Set(teamItems.map((i) => i.name));
    const localNames = new Set(localItems.map((i) => i.name));

    const added = localItems.filter((i) => !teamNames.has(i.name));
    const removed = teamItems.filter((i) => !localNames.has(i.name));

    return { added, modified: [], removed };
  }
}
