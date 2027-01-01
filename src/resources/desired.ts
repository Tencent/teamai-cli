/**
 * What a member should receive from the team repo: the skills, agents, rules
 * and claudemd files of the active namespaces, with the namespace rule applied
 * (#707). `pull` delivers these sets, `doctor` checks what landed against
 * them, and `recall` and `contribute` index them; keeping them in one place is
 * what stops the four from drifting apart.
 */
import path from 'node:path';
import { loadStateForScope, loadTeamConfig } from '../config.js';
import {
  itemCandidate, declaredDirectories, isActiveNamespace, resolveNamespacedItems, resolveRootOverrides,
  type NamespaceCandidate, type NamespaceConflict, type NamespaceOverride,
} from '../namespace-resolver.js';
import { placedResourcePath } from '../push-namespaces.js';
import { namespaceDir } from '../namespaced-entries.js';
import { resolveResourceNamespaces, usesMemberFilters } from '../resource-namespaces.js';
import { activeRoleIds, loadRolesManifestIfPresent, type ResourceNamespaces } from '../roles.js';
import { existingSharedInstructionDirs } from '../shared-instruction-source.js';
import { isRecallEnabled, type LocalConfig, type ResourceItem, type TeamaiConfig } from '../types.js';
import { fileContentEqual, listDirs, listFiles, pathExists, readFileSafe } from '../utils/fs.js';
import type { BuildIndexOptions, IndexedSkills } from '../utils/search-index.js';
import { filterByTags, loadTagsConfig } from '../utils/tags.js';
import { warnOnce } from '../utils/warn-once.js';
import { deliveredMembers, unionMemberItems } from '../workspace-children.js';
import { RECALL_AGENT } from '../builtin-agents.js';
import { ownedAgentDirectories, resolveAgentsForDirectory } from './agents.js';
import { resolveDocsForDirectory } from './docs.js';
import { getHandler } from './index.js';
import { readTeamSkills, teamSkillItem } from './skills.js';
import { TeamSkillSource } from './team-skill-source.js';

export interface RolePullContext {
  activeNamespaces: ResourceNamespaces;
  activeSkillNames: Set<string>;
  inactiveSkillNames: Set<string>;
  /**
   * Map of inactive skill name → its team-repo source directory
   * (`<clone>/skills/<namespace>/<name>`). Cleanup compares the deployed copy
   * against this source and only deletes when they are byte-identical, so a
   * user's local edits or unpushed files are never silently destroyed.
   */
  inactiveSkillSources: Map<string, string>;
  /** Docs namespaces some role or project declares and this member does not have active. */
  inactiveDocsNamespaces: string[];
}

export async function buildRolePullContext(localConfig: LocalConfig): Promise<RolePullContext | null> {
  const resolved = await resolveResourceNamespaces(localConfig);

  if (!resolved) return null;
  const { activeNamespaces, allSkillNamespaces, inactiveDocsNamespaces } = resolved;
  const inactiveSkillNamespaces = [...allSkillNamespaces].filter((namespace) => !isActiveNamespace(activeNamespaces.skills, namespace));
  const activeSkillNames = new Set<string>();
  const inactiveSkillNames = new Set<string>();
  const inactiveSkillSources = new Map<string, string>();
  const { skills } = await readTeamSkills(localConfig.repo.localPath);

  // The directories on disk, so a declaration that names its directory
  // case-folded (`Frontend` for `skills/frontend/`) finds the directory it
  // actually has. Listing a directory that does not exist throws, and pull
  // stops instead of delivering the namespace as empty.
  const skillDirs = await listDirs(path.join(localConfig.repo.localPath, 'skills'));

  for (const namespace of [...activeNamespaces.skills, ...inactiveSkillNamespaces]) {
    await listDirs(path.join(localConfig.repo.localPath, 'skills', namespaceDir(skillDirs, namespace)));
  }

  // The directory each active declaration owns, exact spelling first: with both
  // `skills/Frontend/` and `skills/frontend/` present, `Frontend` owns the
  // former and the folded sibling is neither delivered nor counted as active.
  const activeSkillDirs = new Set(
    activeNamespaces.skills.map((namespace) => namespaceDir(skillDirs, namespace)),
  );

  for (const skill of skills) {
    if (skill.namespace !== undefined && activeSkillDirs.has(skill.namespace)) activeSkillNames.add(skill.name);
  }

  for (const namespace of inactiveSkillNamespaces) {
    const directory = namespaceDir(skillDirs, namespace);

    for (const skill of skills) {
      if (skill.namespace !== directory) continue;
      inactiveSkillNames.add(skill.name);

      // Record the source so cleanup can verify the deployed copy is
      // unmodified before deleting it. (If a name lives in multiple inactive
      // namespaces, keeping the first is fine — cleanup only needs one source to
      // compare against; a mismatch always errs toward keeping the local copy.)
      if (!inactiveSkillSources.has(skill.name)) inactiveSkillSources.set(skill.name, skill.source);
    }
  }

  return { activeNamespaces, activeSkillNames, inactiveSkillNames, inactiveSkillSources, inactiveDocsNamespaces };
}

/**
 * Filter rules by the user's active knowledge namespaces.
 *
 * Rules whose name starts with a namespace path (e.g. "common/coding-style")
 * are filtered: only those in a directory the namespace owns pass through.
 * Root-level rules (no "/" in name) are always included.
 *
 * `directories` is the rule directories on disk, read by the caller. Ownership
 * is resolved from it rather than from the rules alone, because a
 * `rules/Frontend/` holding no rule still owns the declaration: deriving the set
 * from the rules found would let `rules/frontend/` deliver its instructions in
 * its place.
 *
 * When knowledgeNamespaces is null (no role configured), all rules pass through.
 */
export function filterRulesByKnowledgeNamespaces(
  rules: ResourceItem[],
  knowledgeNamespaces: string[] | null,
  directories: readonly string[],
): ResourceItem[] {
  if (!knowledgeNamespaces) return rules;

  const owned = declaredDirectories(knowledgeNamespaces, directories);

  return rules.filter((rule) => {
    const slashIndex = rule.name.indexOf('/');

    if (slashIndex === -1) return true; // root-level rule, always include
    const namespace = rule.name.slice(0, slashIndex);

    return owned.has(namespace);
  });
}

/**
 * Two items of one skill or agent name would be delivered here, and both land
 * at one installed path: nothing says which one this member receives. `pull`
 * stops that type for the run and keeps what is installed (#707).
 */
export interface DeliveryConflict {
  readonly kind: 'conflict';
  readonly type: 'skill' | 'agent';
  readonly conflict: NamespaceConflict<ResourceItem>;
}

/** The skills or agents a member should have, or why that cannot be said this run. */
export type DesiredItems =
  | {
    readonly kind: 'resolved';
    readonly items: ResourceItem[];
    /** Which namespace item replaces which root item, for `doctor`. Empty in legacy mode. */
    readonly overrides: readonly NamespaceOverride[];
  }
  | DeliveryConflict;

/** The conflict as one line naming both items' files. */
export function describeDeliveryConflict({ type, conflict }: DeliveryConflict): string {
  const { name, first, second } = conflict;
  const files = `${first.source} and ${second.source}`;

  if (conflict.reason === 'duplicate') {
    const place = first.namespace === null ? 'the root' : `namespace "${first.namespace}"`;

    return `Duplicate ${type} "${name}" in ${place}: ${files}`;
  }

  return `Duplicate ${type} "${name}" found in active namespaces "${first.namespace ?? '(root)'}" `
    + `and "${second.namespace ?? '(root)'}" (${files})`;
}

/**
 * Filter team agents by the active `agents` namespaces, apply the namespace
 * rule, and reject stem collisions among what survives.
 *
 * Same convention as rules: a root-level agent (no `namespace`) ships unless
 * an active namespace agent of the same stem replaces it; `agents/<ns>/x.yaml`
 * ships only when `<ns>` is active. `null` means no role or project is
 * configured and everything passes through.
 *
 * Agents deploy flattened to `<tool>/agents/<stem><ext>`, so two delivered
 * items with one stem would overwrite each other. That is an admin-side layout
 * error, reported the way `scanRoleAwareSkills` reports duplicate skills. In
 * legacy mode every namespace ships, so a root agent and a namespace agent of
 * one stem collide too: nothing says which namespace replaces the root.
 */
export function filterAgentsByNamespaces(
  agents: ResourceItem[],
  agentNamespaces: string[] | null,
  placedAgents?: Record<string, string>,
  owned?: ReadonlySet<string>,
): DesiredItems {
  if (agentNamespaces === null) {
    // Every agent ships, so each namespace counts as active here, ranked in
    // scan order so the message names the pair the way the scan meets it.
    const shipped = [...new Set(agents.flatMap((agent) => (agent.namespace ? [agent.namespace] : [])))];
    const resolution = resolveNamespacedItems(agents.map(itemCandidate), shipped);

    if (resolution.kind === 'conflict') return { kind: 'conflict', type: 'agent', conflict: resolution };
    const [clash] = resolution.items.flatMap((item) => (item.replaces ? [{ root: item.replaces, namespaced: item }] : []));

    if (clash) {
      return {
        kind: 'conflict',
        type: 'agent',
        conflict: { kind: 'conflict', reason: 'two-namespaces', name: clash.root.name, first: clash.root, second: clash.namespaced },
      };
    }

    return { kind: 'resolved', items: agents, overrides: [] };
  }

  const resolution = resolveAgentsForDirectory(agents, agentNamespaces, placedAgents, owned);

  if (resolution.kind === 'conflict') return { kind: 'conflict', type: 'agent', conflict: resolution };
  const delivered = new Set(resolution.items.map((item) => item.value));

  return {
    kind: 'resolved',
    items: agents.filter((agent) => delivered.has(agent)),
    overrides: resolution.items.flatMap((item) => (item.replaces
      ? [{ name: item.name, source: item.source, replaces: item.replaces.source }]
      : [])),
  };
}

/**
 * The team repo's skills, with each namespace directory that holds no SKILL.md,
 * and each skill pull cannot read, named once a run: neither replaces the root
 * skill of its name nor is installed over it.
 */
async function teamSkills(localConfig: LocalConfig): Promise<ResourceItem[]> {
  const { skills, notSkills, diagnostics } = await readTeamSkills(localConfig.repo.localPath);

  for (const dir of notSkills) {
    warnOnce(`${dir} has no SKILL.md, so it is not delivered as a skill. Add SKILL.md to it in the team repo, or remove it.`);
  }

  for (const { message } of diagnostics) warnOnce(message);

  return skills.map(teamSkillItem);
}

export async function scanRoleAwareSkills(
  localConfig: LocalConfig,
  namespaces: ResourceNamespaces,
  candidates?: readonly ResourceItem[],
): Promise<{ kind: 'resolved'; items: ResourceItem[] } | DeliveryConflict> {
  const skills = candidates ?? await teamSkills(localConfig);
  // A declared namespace names its directory case-folded, so `skills: [Frontend]`
  // reaches a `skills/frontend/` directory on a case-sensitive filesystem too.
  // The exact spelling still wins when both exist, so the folded sibling is left
  // out rather than competing with it for the one declaration.
  //
  // Ownership is read from the directory listing, not only from the skills found
  // in it: a `skills/Frontend/` holding no deliverable SKILL.md still owns the
  // `Frontend` declaration, and must not hand it to the folded sibling that does
  // have one. The skills themselves are added too, for a candidate list supplied
  // without a listing.
  const listed = await listDirs(path.join(localConfig.repo.localPath, 'skills'));
  const named = skills.flatMap((item) => (item.namespace === undefined ? [] : [item.namespace]));
  const directories = [...new Set([...listed, ...named])];
  const owned = declaredDirectories(namespaces.skills, directories);
  const items = skills.filter((item) => item.namespace !== undefined && owned.has(item.namespace));
  const resolution = resolveNamespacedItems(items.map(itemCandidate), namespaces.skills);

  if (resolution.kind === 'conflict') return { kind: 'conflict', type: 'skill', conflict: resolution };

  return { kind: 'resolved', items: resolution.items.map((item) => item.value) };
}

/** What a member should have on disk, and what the team repo holds. */
export type DesiredSkills = Extract<DesiredItems, { kind: 'resolved' }> & {
  /** Every skill in the team repo — the set cleanup is allowed to prune from. */
  readonly teamItems: ResourceItem[];
  /** How many skills the tag channel left out, for the sync line. */
  readonly skippedByTags: number;
  /**
   * Skills a workspace holds back because two of its members deliver
   * different copies of one name (#913). Pull keeps an installed copy of them.
   */
  readonly held: readonly string[];
  /**
   * In a workspace with children (#913), the team skill directories each name
   * comes from in any member, before the union and the workspace's
   * exclusions. Cleanup takes a copy equal to any of them as unedited. Empty
   * for a scope without children.
   */
  readonly memberSources: ReadonlyMap<string, readonly string[]>;
  /** Without a role, the same-name copies left out for the one delivered (#1577). */
  readonly shadowed: readonly ShadowedSkill[];
};

/** A same-name skill pull left out without a role, and the copy it delivers instead (#1577). */
export interface ShadowedSkill {
  readonly name: string;
  /** The namespace of the copy left out. */
  readonly namespace: string;
  /** Team-repo path of the copy left out, e.g. `skills/dev/release`. */
  readonly skipped: string;
  /** Team-repo path of the copy delivered under that name, e.g. `skills/release`. */
  readonly kept: string;
  /** Roles in `manifest/roles.yaml` whose skills include that namespace and no other holding the name: setting one delivers the copy. */
  readonly receivingRoles: readonly string[];
}

/**
 * Without a role, one skill of each name, the same on every machine (#1577):
 * the shared root copy first, then namespaces in name order, whatever order
 * the filesystem lists them in.
 */
async function sharedFirst(repoPath: string, items: readonly ResourceItem[]): Promise<{ items: ResourceItem[]; shadowed: ShadowedSkill[] }> {
  const byCodePoint = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

  // By namespace name, not path: `skills/dev-prod/` sorts before `skills/dev/`.
  const ordered = [...items].sort((a, b) => Number(a.namespace !== undefined) - Number(b.namespace !== undefined)
    || byCodePoint(a.namespace ?? '', b.namespace ?? '') || byCodePoint(a.relativePath, b.relativePath));

  const kept = new Map<string, ResourceItem>();
  const skipped: { item: ResourceItem & { namespace: string }; kept: ResourceItem }[] = [];

  for (const item of ordered) {
    const winner = kept.get(item.name);

    if (!winner) kept.set(item.name, item);
    // Root copies sort first and one name has one root copy, so a skipped copy is namespaced.
    else if (item.namespace !== undefined) skipped.push({ item: { ...item, namespace: item.namespace }, kept: winner });
  }

  // A member with no role reaches here only when the manifest is absent or parsed.
  const roles = skipped.length > 0 ? (await loadRolesManifestIfPresent(repoPath))?.roles ?? [] : [];
  // A role that receives two namespaces holding the name delivers neither copy (#707).
  const namespacesOf = (name: string): string[] => items.flatMap((other) => (other.name === name && other.namespace ? [other.namespace] : []));

  const shadowed = skipped.map(({ item, kept: winner }) => ({
    name: item.name,
    namespace: item.namespace,
    skipped: item.relativePath,
    kept: winner.relativePath,
    receivingRoles: roles
      .filter(({ resources: { skills } }) => namespacesOf(item.name).every((namespace) => isActiveNamespace(skills, namespace) === (namespace === item.namespace)))
      .map((role) => role.id),
  }));

  return { items: [...kept.values()], shadowed };
}

async function roleAllowedSkills(teamConfig: TeamaiConfig, localConfig: LocalConfig, items: ResourceItem[]): Promise<ResourceItem[]> {
  const required = new Set(teamConfig.sharing.skills.roleRequiredNamespaces ?? []);

  if (required.size === 0) return items;
  const manifest = await loadRolesManifestIfPresent(localConfig.repo.localPath);
  const ids = localConfig.stepRole !== undefined ? [localConfig.stepRole] : activeRoleIds(localConfig) ?? [];
  const roles = manifest?.roles.filter((role) => ids.includes(role.id)) ?? [];
  const allowed = new Set(roles.length === ids.length ? roles.flatMap((role) => role.resources.skills) : []);
  const skipped = new Set<string>();

  // Ownership, not folding: `required` and `allowed` are declarations while
  // `item.namespace` is a directory read from disk. A folded sibling no
  // declaration owns must not count as required (the skill would be skipped) nor
  // as allowed (it would be kept) on another namespace's behalf.
  const skillDirs = await listDirs(path.join(localConfig.repo.localPath, 'skills'));
  const requiredOwned = declaredDirectories([...required], skillDirs);
  const allowedOwned = declaredDirectories([...allowed], skillDirs);

  const eligible = items.filter((item) => {
    if (!item.namespace
      || !requiredOwned.has(item.namespace)
      || allowedOwned.has(item.namespace)) return true;
    skipped.add(item.namespace);

    return false;
  });

  if (skipped.size > 0) {
    const next = localConfig.roleAssignment
      ? 'Ask the team to update your roles in manifest/members.yaml if you need these skills.'
      : 'Run `teamai roles list` and `teamai roles set <role>` to select a receiving role, then `teamai pull`.';

    warnOnce(`Skipped role-required skill namespaces: ${[...skipped].sort().join(', ')}. Your effective roles do not receive them. ${next}`);
  }

  return eligible;
}

/**
 * Resolve the skills this member should have: role namespaces ∪ subscribed
 * tags − exclusions. Read-only: `pull` calls it to decide what to install, and
 * `doctor` calls it to check what landed (#598). Keeping it in one place is the
 * point — re-deriving the union inside the check would put role namespaces,
 * tag subscriptions and exclusions in a second place that drifts on its own.
 *
 * `roleContext` is explicit rather than resolved here: `pullForScope` already
 * holds one (it also drives rules, agents and cleanup), and null means "no roles
 * configured", not "not looked up yet".
 */
export async function resolveDesiredSkills(
  teamConfig: TeamaiConfig,
  localConfig: LocalConfig,
  roleContext: RolePullContext | null,
): Promise<DesiredSkills | DeliveryConflict> {
  const members = await deliveredMembers(localConfig);

  if (members) return resolveWorkspaceSkills(teamConfig, localConfig, members);
  const tagsConfig = await loadTagsConfig(localConfig.repo.localPath);
  const subscribedTags = usesMemberFilters(localConfig) ? localConfig.subscribedTags : undefined;
  const excludedSkills = new Set(usesMemberFilters(localConfig) ? localConfig.excludedSkills ?? [] : []);

  const teamItems = await teamSkills(localConfig);
  const eligibleItems = await roleAllowedSkills(teamConfig, localConfig, teamItems);
  let directoryItems: ResourceItem[];
  let shadowed: ShadowedSkill[] = [];

  if (roleContext) {
    const scanned = await scanRoleAwareSkills(localConfig, roleContext.activeNamespaces, eligibleItems);

    if (scanned.kind === 'conflict') return scanned;
    directoryItems = scanned.items;
  } else {
    ({ items: directoryItems, shadowed } = await sharedFirst(localConfig.repo.localPath, eligibleItems));
  }

  // Tag channel: only augment when subscriptions are actually active
  const hasActiveTagSubscriptions = tagsConfig != null
    && subscribedTags != null
    && subscribedTags.length > 0;

  let tagIncluded: ResourceItem[] = [];
  let skippedByTags = 0;

  if (hasActiveTagSubscriptions) {
    const tagResult = filterByTags(eligibleItems, tagsConfig, subscribedTags, 'skills');
    const subscribedTagSet = new Set(subscribedTags);
    tagIncluded = tagResult.included.filter((item) => {
      const itemTags = Object.hasOwn(tagsConfig.skills, item.name) ? tagsConfig.skills[item.name] : undefined;

      return itemTags?.some((tag) => subscribedTagSet.has(tag));
    });
    skippedByTags = tagResult.skipped.length;
  }

  // Union: merge directory items with tag-matched items. A directory item
  // wins, so an active namespace skill replaces the root skill a tag brings
  // (#707). Tags are keyed by name alone, so among tag matches the root skill
  // — the tag catalog — wins over a same-name skill in some other namespace.
  const merged = new Map<string, ResourceItem>();

  for (const item of directoryItems) merged.set(item.name, item);
  const rootFirst = [...tagIncluded].sort((a, b) => Number(a.namespace !== undefined) - Number(b.namespace !== undefined));

  for (const item of rootFirst) {
    if (!merged.has(item.name)) merged.set(item.name, item);
  }

  const items = excludedSkills.size > 0
    ? [...merged.values()].filter((item) => !excludedSkills.has(item.name))
    : [...merged.values()];

  // A delivered namespace skill stands in for the root skill of its name,
  // whether or not a tag would have brought that one.
  const rootSkills = new Map(teamItems.flatMap((item) => (item.namespace ? [] : [[item.name, item.relativePath] as const])));

  const overrides = roleContext
    ? items.flatMap((item) => {
      const replaces = item.namespace ? rootSkills.get(item.name) : undefined;

      return replaces ? [{ name: item.name, source: item.relativePath, replaces }] : [];
    })
    : [];

  // An excluded name is not delivered in any copy, so no copy of it was skipped for another.
  return {
    kind: 'resolved', items, overrides, teamItems, skippedByTags, held: [], memberSources: new Map(),
    shadowed: shadowed.filter((skill) => !excludedSkills.has(skill.name)),
  };
}

/**
 * The team skill directories a workspace with children delivers skills from
 * (#913): each member's, before the union, absolute. Null for a scope without
 * children. Push sends an edit of one copy several delivered to these only.
 */
export async function deliveredSkillSources(teamConfig: TeamaiConfig, localConfig: LocalConfig): Promise<ReadonlySet<string> | null> {
  const members = await deliveredMembers(localConfig);

  if (!members) return null;
  const excluded = new Set(usesMemberFilters(localConfig) ? localConfig.excludedSkills ?? [] : []);
  const sources = new Set<string>();

  for (const member of members) {
    const desired = await resolveDesiredSkills(teamConfig, member, await buildRolePullContext(member));

    if (desired.kind !== 'resolved') continue;

    for (const item of desired.items) if (!excluded.has(item.name)) sources.add(path.resolve(item.sourcePath));
  }

  return sources;
}

/**
 * A workspace's skills (#913): each member's, resolved with that member's
 * namespaces, tags and exclusions, then unioned, with the workspace's own
 * exclusions on top. A conflict inside one member stops skills as it would
 * in that member's own scope.
 */
async function resolveWorkspaceSkills(
  teamConfig: TeamaiConfig,
  localConfig: LocalConfig,
  members: readonly LocalConfig[],
): Promise<DesiredSkills | DeliveryConflict> {
  const resolved: DesiredSkills[] = [];

  for (const member of members) {
    const desired = await resolveDesiredSkills(teamConfig, member, await buildRolePullContext(member));

    if (desired.kind === 'conflict') return desired;
    resolved.push(desired);
  }

  const { items, held } = await unionMemberItems({
    perMember: resolved.map((desired) => desired.items),
    nameOf: (item) => item.name,
    sameContent: async (a, b) => a.sourcePath === b.sourcePath || await TeamSkillSource.sameFiles(a.sourcePath, b.sourcePath),
  });

  const excluded = new Set(usesMemberFilters(localConfig) ? localConfig.excludedSkills ?? [] : []);

  for (const { name, first, second } of held) {
    // An excluded name is not held, so pull may take its copy out; saying it keeps one would be wrong.
    if (excluded.has(name)) continue;
    warnOnce(`Skill "${name}" differs between ${first.relativePath} and ${second.relativePath}, so this workspace holds it back; an installed copy is kept. Make the copies equal in the team repo, or rename one.`);
  }

  const memberSources = new Map<string, string[]>();

  for (const item of resolved.flatMap((desired) => desired.items)) {
    memberSources.set(item.name, [...memberSources.get(item.name) ?? [], item.sourcePath]);
  }

  const delivered = items.filter((item) => !excluded.has(item.name));
  const sources = new Set(delivered.map((item) => item.relativePath));
  const deliveredNames = new Map(delivered.map((item) => [item.name, item.relativePath]));

  const overrides = overridesFrom(resolved, sources);

  return {
    kind: 'resolved',
    items: delivered,
    overrides,
    teamItems: resolved[0]?.teamItems ?? [],
    skippedByTags: Math.max(0, ...resolved.map((desired) => desired.skippedByTags)),
    // A held name the workspace excludes is not kept: cleanup decides its copy.
    held: held.map((item) => item.name).filter((name) => !excluded.has(name)),
    memberSources,
    // A copy one member skips is not skipped when another member delivers it,
    // and a name the workspace holds back delivers no copy in its place.
    shadowed: [...new Map(resolved.flatMap((desired) => desired.shadowed).flatMap((skill) => {
      const kept = deliveredNames.get(skill.name);

      return kept && !sources.has(skill.skipped) ? [[skill.skipped, { ...skill, kept }] as const] : [];
    })).values()],
  };
}

/**
 * The skills recall indexes, from the skills pull delivers. On a conflict pull
 * keeps the installed skills, so the index keeps the skills it already holds.
 */
export async function indexedSkills(
  teamConfig: TeamaiConfig,
  localConfig: LocalConfig,
  roleContext: RolePullContext | null,
): Promise<IndexedSkills> {
  const desired = await resolveDesiredSkills(teamConfig, localConfig, roleContext);

  return desired.kind === 'resolved'
    ? { kind: 'dirs', dirs: desired.items.map((item) => item.sourcePath) }
    : { kind: 'keep-indexed', reason: describeDeliveryConflict(desired) };
}

/** The rules recall indexes, relative to `rules/`: the rules pull delivers. */
export async function indexedRuleFiles(
  teamConfig: TeamaiConfig,
  localConfig: LocalConfig,
  roleContext: RolePullContext | null,
): Promise<string[]> {
  const { items } = await resolveDesiredRules(teamConfig, localConfig, roleContext);

  return items.map((item) => path.posix.relative('rules', item.relativePath));
}

/**
 * The docs, rules and skills to index outside `pull` (recall, contribute): the
 * sets pull delivers here, not the whole `docs/`, `rules/` and `skills/` trees.
 * Throws when the scope's manifests cannot be read, as `pull` stops the scope
 * then.
 */
export async function deliveredIndexSources(
  localConfig: LocalConfig,
): Promise<Pick<BuildIndexOptions, 'docFiles' | 'ruleFiles' | 'skills'>> {
  const repoPath = localConfig.repo.localPath;

  const docFiles = await pathExists(path.join(repoPath, 'docs'))
    ? (await resolveDocsForDirectory(localConfig)).files
    : undefined;

  const hasRules = await pathExists(path.join(repoPath, 'rules'));
  const hasSkills = await pathExists(path.join(repoPath, 'skills'));

  if (!hasRules && !hasSkills) return { docFiles };
  const teamConfig = await loadTeamConfig(repoPath, localConfig);

  // pull delivers nothing to a scope without teamai.yaml.
  if (!teamConfig) return { docFiles, ruleFiles: [], skills: { kind: 'dirs', dirs: [] } };
  const roleContext = await buildRolePullContext(localConfig);

  const indexed: Pick<BuildIndexOptions, 'docFiles' | 'ruleFiles' | 'skills'> = { docFiles };

  if (hasRules) indexed.ruleFiles = await indexedRuleFiles(teamConfig, localConfig, roleContext);

  if (hasSkills) indexed.skills = await indexedSkills(teamConfig, localConfig, roleContext);

  return indexed;
}

export interface DesiredRules {
  /**
   * The rules this member should have: active knowledge namespaces ∩ tag
   * subscriptions, with an active namespace rule replacing the root rule of
   * the same first-level file name.
   */
  items: ResourceItem[];
  /** Which rule replaced which, for `doctor`. */
  overrides: NamespaceOverride[];
  /**
   * The root rules an active namespace rule replaces. They are not delivered,
   * and `pullAllRules` withdraws their unchanged copies from the rule
   * directories its stale sweep leaves alone.
   */
  replaced: ResourceItem[];
  /** How many rules the tag channel left out, for the sync line. */
  skippedByTags: number;
}

/**
 * Resolve the rules this member should have. Same contract as
 * `resolveDesiredSkills`, and for the same reason: `pull` calls it to decide
 * what to install and `doctor` calls it to check what landed (#624), so the
 * namespace convention and the tag channel are stated once.
 */
export async function resolveDesiredRules(
  teamConfig: TeamaiConfig,
  localConfig: LocalConfig,
  roleContext: RolePullContext | null,
): Promise<DesiredRules> {
  const members = await deliveredMembers(localConfig);

  if (members) return resolveWorkspaceRules(teamConfig, members);
  const handler = getHandler('rules');
  const tagsConfig = await loadTagsConfig(localConfig.repo.localPath);
  const allItems = await handler.scanTeamForPull(teamConfig, localConfig);
  const knowledgeNs = roleContext ? roleContext.activeNamespaces.knowledge : null;

  // The tag channel first: only a namespace rule this member receives
  // replaces the root rule of its name.
  const ruleDirs = knowledgeNs ? await listDirs(path.join(localConfig.repo.localPath, 'rules')) : [];
  const namespaced = filterRulesByKnowledgeNamespaces(allItems, knowledgeNs, ruleDirs);
  const subscribed = usesMemberFilters(localConfig) ? localConfig.subscribedTags : undefined;
  const { included, skipped } = filterByTags(namespaced, tagsConfig, subscribed, 'rules');

  if (!knowledgeNs) return { items: included, overrides: [], replaced: [], skippedByTags: skipped.length };

  return { ...await overrideRootRules(included, knowledgeNs, localConfig), skippedByTags: skipped.length };
}

/**
 * A workspace's rules (#913): each member's, with that member's namespaces
 * and tags, unioned by path. A rule keeps its path wherever it lands, so two
 * members never compete for one; a root rule one member replaces stays while
 * another member receives it.
 */
async function resolveWorkspaceRules(teamConfig: TeamaiConfig, members: readonly LocalConfig[]): Promise<DesiredRules> {
  const resolved: DesiredRules[] = [];

  for (const member of members) resolved.push(await resolveDesiredRules(teamConfig, member, await buildRolePullContext(member)));
  const items = [...new Map(resolved.flatMap((desired) => desired.items).map((item) => [item.relativePath, item] as const)).values()];
  const delivered = new Set(items.map((item) => item.relativePath));
  const once = <TItem>(list: TItem[], key: (item: TItem) => string): TItem[] => [...new Map(list.map((item) => [key(item), item] as const)).values()];

  return {
    items,
    overrides: once(resolved.flatMap((desired) => desired.overrides), (override) => `${override.source}\0${override.replaces}`).filter((override) => !delivered.has(override.replaces)),
    replaced: once(resolved.flatMap((desired) => desired.replaced), (item) => item.relativePath).filter((item) => !delivered.has(item.relativePath)),
    skippedByTags: Math.max(0, ...resolved.map((desired) => desired.skippedByTags)),
  };
}

/**
 * Root suppression for rules, keyed by first-level file name: an active
 * `rules/<ns>/<name>.md` replaces `rules/<name>.md` (`resolveRootOverrides`),
 * and deeper paths are neither replaced nor replace anything. A root rule this
 * machine placed in a namespace (its record, #649) is replaced by that rule the
 * same way: the author's root copy stands for it, and the shared-root rule of
 * the name would otherwise be delivered onto that copy.
 *
 * Role/project mode only: legacy mode delivers every rule, each at its own path.
 */
async function overrideRootRules(
  rules: ResourceItem[],
  activeNamespaces: string[],
  localConfig: LocalConfig,
): Promise<Pick<DesiredRules, 'items' | 'overrides' | 'replaced'>> {
  const candidates = rules.flatMap((rule): NamespaceCandidate<ResourceItem>[] => {
    const segments = rule.name.split('/');

    if (segments.length === 1) return [{ name: rule.name, source: rule.relativePath, namespace: null, value: rule }];
    const [namespace, name] = segments;

    if (segments.length > 2 || namespace === undefined || name === undefined) return [];

    return [{ name, source: rule.relativePath, namespace, value: rule }];
  });

  const overrides = resolveRootOverrides(candidates, activeNamespaces);
  const replacedPaths = new Set(overrides.map((override) => override.replaces));
  const { placedRules } = await loadStateForScope(localConfig);
  const items: ResourceItem[] = [];
  const replaced: ResourceItem[] = [];

  for (const rule of rules) {
    if (replacedPaths.has(rule.relativePath)) {
      replaced.push(rule);
      continue;
    }

    const placed = rule.name.includes('/') ? null : placedResourcePath(placedRules, 'rules', rule.name);

    if (placed && await pathExists(path.join(localConfig.repo.localPath, placed))) {
      overrides.push({ name: rule.name, source: placed, replaces: rule.relativePath });
      continue;
    }

    items.push(rule);
  }

  return { items, overrides, replaced };
}

/**
 * Resolve the agents this member should have, or the stem collision between
 * two active namespaces that stops `pull` from delivering agents this run: a
 * caller that cannot say what should be delivered must not guess.
 */
export async function resolveDesiredAgents(
  teamConfig: TeamaiConfig,
  localConfig: LocalConfig,
  roleContext: RolePullContext | null,
): Promise<DesiredItems> {
  const desired = await resolveTeamAgents(teamConfig, localConfig, roleContext);

  // Recall off removes the `teamai-recall` agent whoever wrote it, so a team
  // agent of that name is not delivered either: pull would write it, remove
  // it, and redeploy it as missing on the next run.
  if (desired.kind === 'conflict' || isRecallEnabled(localConfig, teamConfig)) return desired;

  return { ...desired, items: desired.items.filter((item) => item.name !== RECALL_AGENT) };
}

/**
 * The team agents this directory receives, recall on or off: what decides
 * which built-in agents the team replaces here.
 */
export async function resolveTeamAgents(
  teamConfig: TeamaiConfig,
  localConfig: LocalConfig,
  roleContext: RolePullContext | null,
): Promise<DesiredItems> {
  const members = await deliveredMembers(localConfig);

  if (members) return resolveWorkspaceAgents(teamConfig, members);
  const items = await getHandler('agents').scanTeamForPull(teamConfig, localConfig);
  const { placedAgents } = await loadStateForScope(localConfig);
  const agentNs = roleContext ? roleContext.activeNamespaces.agents : null;

  return filterAgentsByNamespaces(
    items,
    agentNs,
    placedAgents,
    await ownedAgentDirectories(localConfig, agentNs),
  );
}

/**
 * Collect claudemd .md files filtered by the user's active knowledge namespaces.
 *
 * Root-level claudemd/*.md files are shared with every member; claudemd/<namespace>/*.md
 * is collected for each active namespace, and replaces the root file of the same
 * name (#707); two active namespaces with one file name both stay in the block,
 * in namespace order (`resolveRootOverrides`). With no role configured every
 * subdirectory is collected, beside the root.
 *
 * A workspace with children (#913) collects each member's files with that
 * member's namespaces, then the union, as it does for rules: a root file one
 * member replaces stays while another member receives it.
 */
export async function collectClaudemdFiles(
  localConfig: LocalConfig,
  roleContext: RolePullContext | null,
): Promise<{ contents: string[]; overrides: NamespaceOverride[]; paths: string[] }> {
  const repoPath = localConfig.repo.localPath;
  const own = await claudemdCandidates(repoPath, roleContext);
  const members = await deliveredMembers(localConfig);
  const { delivered, overrides } = members ? await workspaceClaudemd(repoPath, members) : claudemdDelivered(own);
  // The workspace's own context activates every namespace a member does, so
  // its candidates hold every member's files, in the order of one scope.
  const contents: string[] = [];
  // The source paths of the files the block carries, so a caller can say
  // which files were delivered without re-deriving the rules (#1682).
  const paths: string[] = [];

  for (const candidate of own.candidates) {
    if (!delivered.has(candidate.source)) continue;
    const content = await readFileSafe(candidate.value);

    if (content) {
      contents.push(content);
      paths.push(candidate.source);
    }
  }

  return { contents, overrides, paths };
}

interface ClaudemdCandidates {
  candidates: NamespaceCandidate<string>[];
  overrides: NamespaceOverride[];
}

async function claudemdCandidates(repoPath: string, roleContext: RolePullContext | null): Promise<ClaudemdCandidates> {
  const sourceDirs = await existingSharedInstructionDirs(repoPath);

  if (sourceDirs.length === 0) return { candidates: [], overrides: [] };

  const mdFiles = async (dir: string): Promise<string[]> => (await listFiles(dir))
    .filter((f) => f.endsWith('.md'))
    .sort();

  const candidates: NamespaceCandidate<string>[] = [];
  // The first source dir to offer a name wins it, so a repo that keeps both
  // `claudemd/` and `agentsmd/` delivers one copy of each file, not two
  // (#1682). `existingSharedInstructionDirs` returns the preferred dir first.
  const claimed = new Set<string>();

  for (const sourceDir of sourceDirs) {
    const sourceRoot = path.join(repoPath, sourceDir);

    for (const file of await mdFiles(sourceRoot)) {
      if (claimed.has(file)) continue;
      claimed.add(file);
      candidates.push({ name: file, source: `${sourceDir}/${file}`, namespace: null, value: path.join(sourceRoot, file) });
    }

    // Determine which namespace dirs to scan
    let namespaceDirs: string[];

    if (roleContext) {
      namespaceDirs = roleContext.activeNamespaces.knowledge;
    } else {
      // No role configured → scan all subdirectories
      namespaceDirs = await listDirs(sourceRoot);
    }

    for (const ns of namespaceDirs) {
      const nsDir = path.join(sourceRoot, ns);

      if (!await pathExists(nsDir)) continue;

      for (const file of await mdFiles(nsDir)) {
        const key = `${ns}/${file}`;

        if (claimed.has(key)) continue;
        claimed.add(key);
        candidates.push({ name: file, source: `${sourceDir}/${ns}/${file}`, namespace: ns, value: path.join(nsDir, file) });
      }
    }
  }

  return { candidates, overrides: roleContext ? resolveRootOverrides(candidates, roleContext.activeNamespaces.knowledge) : [] };
}

/** The overrides of `resolved` whose source is in `sources`, one per source: the last one listed. */
function overridesFrom(resolved: readonly { readonly overrides: readonly NamespaceOverride[] }[], sources: ReadonlySet<string>): NamespaceOverride[] {
  const bySource = new Map<string, NamespaceOverride>();

  for (const desired of resolved) {
    for (const override of desired.overrides) if (sources.has(override.source)) bySource.set(override.source, override);
  }

  return [...bySource.values()];
}

function claudemdDelivered({ candidates, overrides }: ClaudemdCandidates) {
  const replaced = new Set(overrides.map((override) => override.replaces));

  return { delivered: new Set(candidates.map((candidate) => candidate.source).filter((source) => !replaced.has(source))), overrides };
}

async function workspaceClaudemd(
  repoPath: string,
  members: readonly LocalConfig[],
): Promise<{ delivered: Set<string>; overrides: NamespaceOverride[] }> {
  const resolved: Array<ReturnType<typeof claudemdDelivered>> = [];

  for (const member of members) resolved.push(claudemdDelivered(await claudemdCandidates(repoPath, await buildRolePullContext(member))));
  const delivered = new Set(resolved.flatMap((one) => [...one.delivered]));

  const overrides = [...new Map(resolved.flatMap((one) => one.overrides)
    .map((override) => [`${override.source}\0${override.replaces}`, override] as const)).values()]
    .filter((override) => !delivered.has(override.replaces));

  return { delivered, overrides };
}

/**
 * A workspace's agents (#913): each member's, unioned by stem. A stem two
 * members deliver with the same content is delivered once; one whose copies
 * differ is held back and named, and pull keeps an installed copy of it. A conflict inside one member stops
 * agents as it would in that member's own scope.
 */
async function resolveWorkspaceAgents(teamConfig: TeamaiConfig, members: readonly LocalConfig[]): Promise<DesiredItems> {
  const resolved: Array<Extract<DesiredItems, { kind: 'resolved' }>> = [];

  for (const member of members) {
    const desired = await resolveDesiredAgents(teamConfig, member, await buildRolePullContext(member));

    if (desired.kind === 'conflict') return desired;
    resolved.push(desired);
  }

  const { items, held } = await unionMemberItems({
    perMember: resolved.map((desired) => desired.items),
    nameOf: (item) => item.name,
    sameContent: (a, b) => a.sourcePath === b.sourcePath || fileContentEqual(a.sourcePath, b.sourcePath),
  });

  for (const { name, first, second } of held) {
    warnOnce(`Agent "${name}" differs between ${first.relativePath} and ${second.relativePath}, so this workspace holds it back; an installed copy is kept. Make the copies equal in the team repo, or rename one.`);
  }

  const sources = new Set(items.map((item) => item.relativePath));

  return {
    kind: 'resolved',
    items,
    overrides: overridesFrom(resolved, sources),
  };
}
