import path from 'node:path';
import YAML from 'yaml';
import { autoDetectInit } from './config.js';
import { saveScopeSelection } from './scope-selection.js';
import { loadRolesManifest, saveRolesManifest, findRole, listRoleIds, ROLE_RESOURCE_TYPES, NAMESPACED_RESOURCE_TYPES } from './roles.js';
import type { RolesManifest, TeamRole } from './roles.js';
import { ROLE_ASSIGNMENTS_FILE, type RoleSource } from './role-assignments.js';
import { pathExists } from './utils/fs.js';
import { log } from '@teamai/shared/log';
import { pullLatest, runManifestEdit, pushManifestChange } from './manifest-edit.js';
import type { GlobalOptions, LocalConfig, TeamaiConfig } from './types.js';
import { askQuestion, askConfirmation } from './utils/prompt.js';
import { namespacesNamedBy, namespacesNamingNothing } from './namespace-resolver.js';

/**
 * Parse a comma-separated string into a trimmed, non-empty string array.
 */
function parseNamespaces(input: string): string[] {
    // A repeated name is kept once, as `projects add --namespaces` does: two
    // identical entries in a role's resource lists say nothing new.
    return [...new Set(input
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean))];
}

// ─── roles init ─────────────────────────────────────────

export async function rolesInit(options: GlobalOptions): Promise<void> {
    const { localConfig, teamConfig } = await autoDetectInit(undefined, { dryRun: options.dryRun });

    if (options.dryRun && localConfig.repo.kind !== 'self') {
        await runManifestEdit(localConfig, 'Roles', async (_repoPath, previewConfig) => {
            await initializeRoles(options, previewConfig, teamConfig);
        }, { dryRun: true });

        return;
    }

    if (!options.dryRun && localConfig.repo.kind !== 'self' && !await pullLatest(localConfig.repo.localPath)) return;
    await initializeRoles(options, localConfig, teamConfig);
}

async function initializeRoles(options: GlobalOptions, localConfig: LocalConfig, teamConfig: TeamaiConfig): Promise<void> {
    const repoPath = localConfig.repo.localPath;

    // Check if manifest already exists
    const manifestPath = path.join(repoPath, 'manifest', 'roles.yaml');

    if (await pathExists(manifestPath)) {
        log.warn(`Roles manifest already exists at ${manifestPath}`);
        const overwrite = await askConfirmation('Overwrite existing manifest? [y/N] ');

        if (!overwrite) {
            log.info('Aborted. Existing manifest is unchanged.');

            return;
        }
    }

    // Interactive: collect roles
    log.info('Define team roles. Each role has an id, description, and resource namespaces.');
    log.info('Resource namespaces determine which subdirectories of skills/ and knowledge/ each role accesses.');
    log.info('Learnings are shared flat across the entire team (no namespace isolation).');
    log.info('');

    const roles: Array<{
        id: string;
        description: string;
        resources: { knowledge: string[]; skills: string[]; agents: string[] };
    }> = [];

    let addMore = true;

    while (addMore) {
        const id = await askQuestion(`Role id (e.g. hai, pm, devops): `);

        if (!id) {
            log.warn('Role id is required. Skipping.');
            continue;
        }

        if (roles.some((r) => r.id === id)) {
            log.warn(`Role "${id}" already defined. Skipping.`);
            continue;
        }

        const description = await askQuestion(`Description for "${id}" (optional): `);

        const namespacesInput = await askQuestion(
            `Resource namespaces for "${id}" (comma-separated, e.g. common,${id}): `,
        );

        const namespaces = parseNamespaces(namespacesInput);

        if (namespaces.length === 0) {
            log.warn('At least one namespace is required. Using "common" as default.');
            namespaces.push('common');
        }

        roles.push({
            id,
            description,
            resources: {
                knowledge: namespaces,
                skills: namespaces,
                agents: namespaces,
            },
        });

        log.success(`Added role: ${id} (namespaces: ${namespaces.join(', ')})`);

        const more = await askConfirmation('Add another role? [y/N] ');
        addMore = more;
    }

    if (roles.length === 0) {
        log.error('No roles defined. Aborting.');
        process.exitCode = 1;

        return;
    }

    // Generate manifest
    const manifest: RolesManifest = {
        version: 1,
        roles: roles.map((r) => ({ ...r, description: r.description || '' })),
    };

    if (options.dryRun) {
        log.info('[dry-run] Would write manifest:');
        console.log(YAML.stringify(manifest));

        return;
    }

    // Show reminder about directory structure
    const allNamespaces = [...new Set(roles.flatMap((r) => r.resources.skills))];
    log.info('');
    log.info('Next step: organize your skills into namespace subdirectories:');

    for (const ns of allNamespaces) {
        log.info(`  skills/${ns}/`);
    }

    log.info('');
    log.info('Example: mv skills/hai-deploy-test skills/hai/hai-deploy-test');

    const commitMsg = `[teamai] Initialize roles manifest with ${roles.length} role(s)`;
    await runManifestEdit(localConfig, 'Roles', async (editRepoPath, editConfig) => {
        await saveRolesManifest(editRepoPath, manifest);
        log.success(`Manifest written to ${path.join(editRepoPath, 'manifest', 'roles.yaml')}`);
        await pushManifestChange({
            repoPath: editRepoPath,
            teamConfig,
            localConfig: editConfig,
            commitMsg,
            prDescription: `Initialize roles manifest:\n${roles.map((r) => `- ${r.id} (namespaces: ${r.resources.skills.join(', ')})`).join('\n')}`,
        });
    }, { skipPull: true }); // Keep the checkout checked before the interactive questions.
}

// ─── roles list ─────────────────────────────────────────

/** What `roles list --json` reports: every role held, the primary one, the rest, and where they come from. */
export interface EffectiveRoles {
    roles: string[];
    primaryRole: string | null;
    additionalRoles: string[];
    source: RoleSource;
}

/**
 * This member's effective roles and where they come from.
 *
 * `assigned` — `manifest/members.yaml` lists this member; `default` — it exists
 * but does not list them, so they hold the file's `default`; `local` — no such
 * file, and the roles are this machine's own selection; `none` — neither.
 *
 * A team hook that bounds an agent by role reads this (`roles list --json`)
 * rather than the member's config file, whose path and shape are teamai's own.
 */
export function effectiveRoles(localConfig: LocalConfig): EffectiveRoles {
    const primaryRole = localConfig.primaryRole ?? null;
    const additionalRoles = primaryRole ? (localConfig.additionalRoles ?? []) : [];

    const source: RoleSource = localConfig.roleAssignment
        ? localConfig.roleAssignment.source
        : primaryRole ? 'local' : 'none';

    return {
        roles: primaryRole ? [...new Set([primaryRole, ...additionalRoles])] : [],
        primaryRole,
        additionalRoles,
        source,
    };
}

/** Said wherever a local role change is refused, and in `roles list`. */
export function assignedRolesNotice(effective: ReturnType<typeof effectiveRoles>): string {
    return `Roles are assigned in ${ROLE_ASSIGNMENTS_FILE} in the team repo. `
        + `Yours: ${effective.roles.join(', ') || 'none'}. `
        + 'To change them, open a merge request against that file, or ask a code owner of manifest/ to.';
}

export async function rolesList(options: { json?: boolean } = {}): Promise<void> {
    return listRoles(options);
}

async function listRoles(options: { json?: boolean }): Promise<void> {
    // Read-only: the load never persists a migration (#893). Its preview notice
    // would precede the JSON, so --json, read by hooks, omits it.
    const { localConfig } = await autoDetectInit(undefined, { dryRun: true, suppressMigrationNotice: options.json });
    const repoPath = localConfig.repo.localPath;
    const effective = effectiveRoles(localConfig);

    // The effective roles are config, not manifest: report them even when the
    // manifest cannot be read, so a hook reading --json is never left guessing.
    if (options.json) {
        console.log(JSON.stringify({ ...effective, assignmentFile: localConfig.roleAssignment ? ROLE_ASSIGNMENTS_FILE : null }, null, 2));

        return;
    }

    let manifest;

    try {
        manifest = await loadRolesManifest(repoPath);
    } catch (e) {
        log.error(e instanceof Error ? e.message : String(e));
        log.info('Run `teamai roles init` to create a roles manifest.');
        process.exitCode = 1;

        return;
    }

    console.log('');
    console.log(`Roles manifest (version ${manifest.version}):`);
    console.log('');

    for (const role of manifest.roles) {
        const desc = role.description ? ` — ${role.description}` : '';
        console.log(`  ${role.id}${desc}`);
        console.log(`    skills:    ${role.resources.skills.join(', ')}`);
        console.log(`    knowledge: ${role.resources.knowledge.join(', ')}`);
        console.log('');
    }

    // Show current user's role
    if (effective.primaryRole) {
        console.log(`Your primary role: ${effective.primaryRole}`);

        if (effective.additionalRoles.length > 0) {
            console.log(`Additional roles: ${effective.additionalRoles.join(', ')}`);
        }
    } else if (localConfig.roleAssignment) {
        console.log('You hold no roles, so you receive shared resources only.');
    } else {
        console.log('You have no role configured. Run `teamai roles set <role>` to set one.');
    }

    if (localConfig.roleAssignment) {
        console.log('');
        console.log(assignedRolesNotice(effective));
    }
}

// ─── roles set ──────────────────────────────────────────

export async function rolesSet(
    primaryRole: string,
    options: GlobalOptions & { add?: string[] },
): Promise<void> {
    const { localConfig } = await autoDetectInit(undefined, options);
    const repoPath = localConfig.repo.localPath;

    // The team assigns roles (#1186): a local selection would be overlaid away
    // on the next load, and letting it through would make the assignment look
    // like something each member can still decide.
    if (localConfig.roleAssignment) {
        log.error(assignedRolesNotice(effectiveRoles(localConfig)));
        process.exitCode = 1;

        return;
    }

    let manifest;

    try {
        manifest = await loadRolesManifest(repoPath);
    } catch (e) {
        log.error(e instanceof Error ? e.message : String(e));
        log.info('Run `teamai roles init` to create a roles manifest first.');
        process.exitCode = 1;

        return;
    }

    const validIds = new Set(listRoleIds(manifest));

    // Validate primary role
    if (!validIds.has(primaryRole)) {
        log.error(`Unknown role "${primaryRole}". Valid roles: ${[...validIds].join(', ')}`);
        process.exitCode = 1;

        return;
    }

    // Validate additional roles
    const additionalRoles = [...new Set((options.add ?? []).filter((id) => id !== primaryRole))];

    for (const id of additionalRoles) {
        if (!validIds.has(id)) {
            log.error(`Unknown additional role "${id}". Valid roles: ${[...validIds].join(', ')}`);
            process.exitCode = 1;

            return;
        }
    }

    if (options.dryRun) {
        log.info(`[dry-run] Would set primary role to: ${primaryRole}, additional roles: ${additionalRoles.join(', ') || 'none'}`);

        return;
    }

    // Update local config
    const updatedConfig = {
        ...localConfig,
        primaryRole,
        additionalRoles,
        resourceProfileVersion: manifest.version,
    };

    // Saves to this scope and invalidates the pull cache so the next pull does a full sync with cleanup.
    await saveScopeSelection(localConfig, updatedConfig);

    log.success(`Primary role set to: ${primaryRole}`);

    if (additionalRoles.length > 0) {
        log.success(`Additional roles: ${additionalRoles.join(', ')}`);
    }

    log.info('Run `teamai pull` to sync resources for your new role.');
}

// ─── roles add ──────────────────────────────────────────

export async function rolesAdd(
    roleId: string,
    options: GlobalOptions & { namespaces: string; description?: string },
): Promise<void> {
    const namespaces = parseNamespaces(options.namespaces);

    if (namespaces.length === 0) {
        log.error('At least one namespace is required. Use --namespaces common,hai');
        process.exitCode = 1;

        return;
    }

    const { localConfig, teamConfig } = await autoDetectInit(undefined, { dryRun: options.dryRun });

    await runManifestEdit(localConfig, 'Roles', async (repoPath, editConfig) => {
        let manifest: RolesManifest;

        try {
            manifest = await loadRolesManifest(repoPath);
        } catch (e) {
            log.error(e instanceof Error ? e.message : String(e));
            log.info('Run `teamai roles init` to create a roles manifest first.');
            process.exitCode = 1;

            return;
        }

        // Check duplicate
        if (findRole(manifest, roleId)) {
            log.error(`Role "${roleId}" already exists. Use \`teamai roles update ${roleId}\` to modify it.`);
            process.exitCode = 1;

            return;
        }

        const newRole: TeamRole = {
            id: roleId,
            description: options.description ?? '',
            resources: {
                knowledge: namespaces,
                skills: namespaces,
                agents: namespaces,
            },
        };

        const updatedManifest: RolesManifest = {
            ...manifest,
            roles: [...manifest.roles, newRole],
        };

        if (options.dryRun) {
            log.info(`[dry-run] Would add role "${roleId}" with namespaces: ${namespaces.join(', ')}`);

            return;
        }

        await saveRolesManifest(repoPath, updatedManifest);
        log.success(`Added role: ${roleId} (namespaces: ${namespaces.join(', ')})`);

        const commitMsg = `[teamai] Add role "${roleId}"`;
        await pushManifestChange({
            repoPath,
            teamConfig,
            localConfig: editConfig,
            commitMsg,
            prDescription: `Add role "${roleId}" with namespaces: ${namespaces.join(', ')}${options.description ? `\nDescription: ${options.description}` : ''}`,
        });
    }, { dryRun: options.dryRun });
}

// ─── roles remove ───────────────────────────────────────

export async function rolesRemove(
    roleId: string,
    options: GlobalOptions,
): Promise<void> {
    const { localConfig, teamConfig } = await autoDetectInit(undefined, { dryRun: options.dryRun });

    await runManifestEdit(localConfig, 'Roles', async (repoPath, editConfig) => {
        let manifest: RolesManifest;

        try {
            manifest = await loadRolesManifest(repoPath);
        } catch (e) {
            log.error(e instanceof Error ? e.message : String(e));
            log.info('Run `teamai roles init` to create a roles manifest first.');
            process.exitCode = 1;

            return;
        }

        if (!findRole(manifest, roleId)) {
            log.error(`Role "${roleId}" not found. Valid roles: ${listRoleIds(manifest).join(', ')}`);
            process.exitCode = 1;

            return;
        }

        const remaining = manifest.roles.filter((r) => r.id !== roleId);

        if (remaining.length === 0) {
            log.error('Cannot remove the last role. The manifest requires at least one role.');
            process.exitCode = 1;

            return;
        }

        const updatedManifest: RolesManifest = {
            ...manifest,
            roles: remaining,
        };

        if (options.dryRun) {
            log.info(`[dry-run] Would remove role "${roleId}". Remaining: ${remaining.map((r) => r.id).join(', ')}`);

            return;
        }

        await saveRolesManifest(repoPath, updatedManifest);
        log.success(`Removed role: ${roleId}`);
        log.warn(`Members with primaryRole="${roleId}" will fall back to unfiltered sync on next pull.`);

        const commitMsg = `[teamai] Remove role "${roleId}"`;
        await pushManifestChange({
            repoPath,
            teamConfig,
            localConfig: editConfig,
            commitMsg,
            prDescription: `Remove role "${roleId}". Remaining roles: ${remaining.map((r) => r.id).join(', ')}`,
        });
    }, { dryRun: options.dryRun });
}

// ─── roles update ───────────────────────────────────────

function describeRoleResources(resources: TeamRole['resources']): string {
    const lists = ROLE_RESOURCE_TYPES.map((type) => resources[type] ?? []);
    const same = lists.every((list) => list.length === lists[0].length && list.every((ns, i) => ns === lists[0][i]));

    if (same) return `namespaces: ${lists[0].join(', ') || '(none)'}`;

    return ROLE_RESOURCE_TYPES.map((type) => `${type}: ${(resources[type] ?? []).join(', ') || '(none)'}`).join('; ');
}

export async function rolesUpdate(
    roleId: string,
    options: GlobalOptions & {
        addNamespaces?: string;
        removeNamespaces?: string;
        description?: string;
    },
): Promise<void> {
    const toAdd = options.addNamespaces !== undefined ? parseNamespaces(options.addNamespaces) : [];
    const toRemove = options.removeNamespaces !== undefined ? parseNamespaces(options.removeNamespaces) : [];
    const hasAddNs = toAdd.length > 0;
    const hasRemoveNs = toRemove.length > 0;
    const hasDesc = options.description !== undefined;

    if (!hasAddNs && !hasRemoveNs && !hasDesc) {
        log.error('Nothing to update. Use --add-namespaces, --remove-namespaces, or --description.');
        process.exitCode = 1;

        return;
    }

    const { localConfig, teamConfig } = await autoDetectInit(undefined, { dryRun: options.dryRun });

    await runManifestEdit(localConfig, 'Roles', async (repoPath, editConfig) => {
        let manifest: RolesManifest;

        try {
            manifest = await loadRolesManifest(repoPath);
        } catch (e) {
            log.error(e instanceof Error ? e.message : String(e));
            log.info('Run `teamai roles init` to create a roles manifest first.');
            process.exitCode = 1;

            return;
        }

        const existingRole = findRole(manifest, roleId);

        if (!existingRole) {
            log.error(`Role "${roleId}" not found. Valid roles: ${listRoleIds(manifest).join(', ')}`);
            process.exitCode = 1;

            return;
        }

        const roleNamespaces = [
            ...new Set(ROLE_RESOURCE_TYPES.flatMap((type) => existingRole.resources[type] ?? [])),
        ];

        if (hasRemoveNs) {
            const namingNothing = namespacesNamingNothing(roleNamespaces, toRemove);

            if (namingNothing.length > 0) {
                log.error(
                    `Role "${roleId}" has no namespace ${namingNothing.map((name) => `"${name}"`).join(', ')}. `
                    + `Its namespaces: ${roleNamespaces.join(', ')}. Nothing was changed.`,
                );
                process.exitCode = 1;

                return;
            }
        }

        const removals = hasRemoveNs ? new Set(namespacesNamedBy(roleNamespaces, toRemove)) : new Set<string>();
        let resources: TeamRole['resources'] = existingRole.resources;

        if (hasAddNs || hasRemoveNs) {
            // Each resource type keeps its own list, so a hand-edited per-type layout survives.
            resources = { ...existingRole.resources };

            for (const type of ROLE_RESOURCE_TYPES) {
                const next = (existingRole.resources[type] ?? []).filter((ns) => !removals.has(ns));

                for (const ns of toAdd) {
                    if (!next.includes(ns)) next.push(ns);
                }

                resources[type] = next;
            }

            if (NAMESPACED_RESOURCE_TYPES.every((type) => (resources[type] ?? []).length === 0)) {
                log.error('Cannot remove all namespaces. A role must have at least one namespace.');
                process.exitCode = 1;

                return;
            }
        }

        const updatedRole: TeamRole = {
            ...existingRole,
            description: hasDesc ? options.description! : existingRole.description,
            resources,
        };

        const updatedManifest: RolesManifest = {
            ...manifest,
            roles: manifest.roles.map((r) => (r.id === roleId ? updatedRole : r)),
        };

        const summary = describeRoleResources(resources);

        if (options.dryRun) {
            log.info(`[dry-run] Would update role "${roleId}":`);
            log.info(`  ${summary}`);

            if (hasDesc) log.info(`  description: ${options.description}`);

            return;
        }

        await saveRolesManifest(repoPath, updatedManifest);
        log.success(`Updated role: ${roleId} (${summary})`);

        const changes: string[] = [];

        if (hasAddNs) changes.push(`added namespaces: ${toAdd.join(',')}`);

        if (hasRemoveNs) changes.push(`removed namespaces: ${toRemove.join(',')}`);

        if (hasDesc) changes.push(`description: ${options.description}`);

        const commitMsg = `[teamai] Update role "${roleId}"`;
        await pushManifestChange({
            repoPath,
            teamConfig,
            localConfig: editConfig,
            commitMsg,
            prDescription: `Update role "${roleId}": ${changes.join(', ')}`,
        });
    }, { dryRun: options.dryRun });
}
