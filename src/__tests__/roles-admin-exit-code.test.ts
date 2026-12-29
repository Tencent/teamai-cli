import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import path from 'node:path';
import os from 'node:os';
import fse from 'fs-extra';
import YAML from 'yaml';

vi.mock('../config.js', () => ({
  autoDetectInit: vi.fn(),
}));

const editMocks = vi.hoisted(() => ({
  pushManifestChange: vi.fn().mockResolvedValue(undefined),
  runManifestEdit: vi.fn(async (
    localConfig: { repo: { localPath: string } },
    _label: string,
    fn: (repoPath: string, editConfig: unknown) => Promise<void>,
    _options?: { dryRun?: boolean },
  ) => fn(localConfig.repo.localPath, localConfig)),
}));
vi.mock('../manifest-edit.js', () => ({
  pullLatest: vi.fn(),
  pushManifestChange: editMocks.pushManifestChange,
  runManifestEdit: editMocks.runManifestEdit,
}));

const logMocks = vi.hoisted(() => ({
  info: vi.fn(),
  success: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
  dim: vi.fn(),
}));
vi.mock('@teamai/shared/log', () => ({
  log: logMocks,
  setStderrOnly: vi.fn(() => undefined),
}));

import { rolesAdd, rolesList, rolesRemove, rolesSet, rolesUpdate } from '../roles-cmd.js';
import { autoDetectInit } from '../config.js';

// Every one of these commands refused the request it was given. The message is
// on stderr either way; the exit code is what a script or CI job reads, so it
// has to say the command failed rather than only looking like it on screen.
describe('roles admin — the exit code of a refusal', () => {
  let repoDir: string;
  const manifestPath = () => path.join(repoDir, 'manifest', 'roles.yaml');
  const errors = () => logMocks.error.mock.calls.map((c) => String(c[0])).join('\n');

  async function writeManifest(ids: string[], namespaces = ['common']): Promise<void> {
    await fse.ensureDir(path.dirname(manifestPath()));
    await fse.writeFile(manifestPath(), YAML.stringify({
      version: 1,
      roles: ids.map((id) => ({
        id,
        description: '',
        resources: { knowledge: namespaces, skills: namespaces, learnings: namespaces },
      })),
      defaults: { shareTarget: 'primary-role' },
    }));
  }

  beforeEach(async () => {
    repoDir = await fse.mkdtemp(path.join(os.tmpdir(), 'teamai-roles-exit-'));
    vi.clearAllMocks();
    vi.mocked(autoDetectInit).mockResolvedValue({
      localConfig: {
        repo: { localPath: repoDir, remote: 'https://github.com/team/repo.git' },
        username: 'admin',
        updatePolicy: 'auto',
        additionalRoles: [],
        scope: 'user',
      },
      teamConfig: {
        team: 'test',
        description: '',
        repo: 'https://github.com/team/repo.git',
        provider: 'github' as const,
        reviewers: [],
        sharing: { skills: {}, rules: { enforced: [] }, docs: { localDir: '' }, env: { injectShellProfile: true } },
        toolPaths: {},
      },
    } as unknown as Awaited<ReturnType<typeof autoDetectInit>>);
  });

  afterEach(async () => {
    await fse.remove(repoDir);
    // process.exitCode is global state: leaving it set would leak into the
    // next case and, worse, into vitest's own exit status.
    process.exitCode = 0;
  });

  it('list: 1 when the manifest cannot be read', async () => {
    await fse.ensureDir(path.dirname(manifestPath()));
    await fse.writeFile(manifestPath(), 'version: 1\nroles: [\n');

    await rolesList({});

    expect(errors()).toContain('roles');
    expect(process.exitCode).toBe(1);
  });

  it('set: 1 when the manifest cannot be read', async () => {
    await fse.ensureDir(path.dirname(manifestPath()));
    await fse.writeFile(manifestPath(), 'version: 1\nroles: [\n');

    await rolesSet('hai', {});

    expect(process.exitCode).toBe(1);
  });

  it('set: 1 for an unknown primary role', async () => {
    await writeManifest(['hai']);

    await rolesSet('ghost', {});

    expect(errors()).toContain('Unknown role "ghost"');
    expect(process.exitCode).toBe(1);
  });

  it('set: 1 for an unknown additional role', async () => {
    await writeManifest(['hai']);

    await rolesSet('hai', { add: ['ghost'] });

    expect(errors()).toContain('Unknown additional role "ghost"');
    expect(process.exitCode).toBe(1);
  });

  it('add: 1 when no namespace is given', async () => {
    await rolesAdd('qa', { namespaces: ' , ' });

    expect(errors()).toContain('At least one namespace is required');
    expect(process.exitCode).toBe(1);
  });

  it('add: 1 when the manifest cannot be read', async () => {
    await fse.ensureDir(path.dirname(manifestPath()));
    await fse.writeFile(manifestPath(), 'version: 1\nroles: [\n');

    await rolesAdd('qa', { namespaces: 'qa' });

    expect(process.exitCode).toBe(1);
  });

  it('add: 1 for a role that already exists', async () => {
    await writeManifest(['hai']);

    await rolesAdd('hai', { namespaces: 'hai' });

    expect(errors()).toContain('Role "hai" already exists');
    expect(process.exitCode).toBe(1);
  });

  it('add: writes each namespace once when --namespaces repeats one, as projects add does', async () => {
    await writeManifest(['hai']);

    await rolesAdd('qa', { namespaces: 'qa,common,qa' });

    expect(process.exitCode).toBe(0);
    const qa = YAML.parse(await fse.readFile(manifestPath(), 'utf8')).roles[1];
    expect(qa.resources.skills).toEqual(['qa', 'common']);
    expect(qa.resources.knowledge).toEqual(['qa', 'common']);
    expect(qa.resources.agents).toEqual(['qa', 'common']);
  });

  it('remove: 1 when the manifest cannot be read', async () => {
    await fse.ensureDir(path.dirname(manifestPath()));
    await fse.writeFile(manifestPath(), 'version: 1\nroles: [\n');

    await rolesRemove('hai', {});

    expect(process.exitCode).toBe(1);
  });

  it('remove: 1 for a role that does not exist', async () => {
    await writeManifest(['hai']);

    await rolesRemove('ghost', {});

    expect(errors()).toContain('Role "ghost" not found');
    expect(process.exitCode).toBe(1);
  });

  it('remove: 1 rather than leave a manifest with no role', async () => {
    await writeManifest(['hai']);

    await rolesRemove('hai', {});

    expect(errors()).toContain('Cannot remove the last role');
    expect(process.exitCode).toBe(1);
  });

  it('update: 1 with nothing to update', async () => {
    await writeManifest(['hai']);

    await rolesUpdate('hai', {});

    expect(errors()).toContain('Nothing to update');
    expect(process.exitCode).toBe(1);
  });

  it('update: 1 when the manifest cannot be read', async () => {
    await fse.ensureDir(path.dirname(manifestPath()));
    await fse.writeFile(manifestPath(), 'version: 1\nroles: [\n');

    await rolesUpdate('hai', { addNamespaces: 'extra' });

    expect(process.exitCode).toBe(1);
  });

  it('update: 1 for a role that does not exist', async () => {
    await writeManifest(['hai']);

    await rolesUpdate('ghost', { addNamespaces: 'extra' });

    expect(errors()).toContain('Role "ghost" not found');
    expect(process.exitCode).toBe(1);
  });

  it('update: 1 rather than leave a role with no namespace', async () => {
    await writeManifest(['hai']);

    await rolesUpdate('hai', { removeNamespaces: 'common' });

    expect(errors()).toContain('Cannot remove all namespaces');
    expect(process.exitCode).toBe(1);
  });

  it('update: 1 when --remove-namespaces names no namespace of the role, instead of reporting a change that did not happen', async () => {
    await writeManifest(['hai'], ['common', 'hai']);

    await rolesUpdate('hai', { removeNamespaces: 'ghost' });

    expect(errors()).toContain('Role "hai" has no namespace "ghost"');
    expect(process.exitCode).toBe(1);
    expect(editMocks.pushManifestChange).not.toHaveBeenCalled();
  });

  it('update: removes a namespace named in another case, as a declaration matches its directory', async () => {
    await writeManifest(['hai'], ['common', 'hai']);

    await rolesUpdate('hai', { removeNamespaces: 'HAI' });

    expect(process.exitCode).toBe(0);
    const roles = YAML.parse(await fse.readFile(manifestPath(), 'utf8')).roles;
    expect(roles[0].resources.skills).toEqual(['common']);
  });

  it.each([{ skills: ['common'] }, { skills: [] }])('update: preserves resource selections on a description-only edit ($skills)', async ({ skills }) => {
    const resources = { knowledge: ['reference'], skills, agents: ['review'], env: ['dev'] };
    await fse.ensureDir(path.dirname(manifestPath()));
    await fse.writeFile(manifestPath(), YAML.stringify({
      version: 1,
      roles: [{ id: 'hai', description: 'Old description', resources }],
    }));

    await rolesUpdate('hai', { description: 'New description' });

    const updated = YAML.parse(await fse.readFile(manifestPath(), 'utf8'));
    expect(updated.roles[0].description).toBe('New description');
    expect(updated.roles[0].resources).toEqual(resources);
    expect(process.exitCode).toBe(0);
  });

  it('update: preserves per-type namespaces when adding and removing namespaces', async () => {
    const resources = { knowledge: ['common', 'reference'], skills: ['common', 'engineering'], agents: ['review'], env: ['dev'] };
    await fse.ensureDir(path.dirname(manifestPath()));
    await fse.writeFile(manifestPath(), YAML.stringify({
      version: 1,
      roles: [{ id: 'hai', description: '', resources }],
    }));

    await rolesUpdate('hai', { addNamespaces: 'mobile', removeNamespaces: 'reference' });

    expect(process.exitCode).toBe(0);
    const updated = YAML.parse(await fse.readFile(manifestPath(), 'utf8'));
    expect(updated.roles[0].resources).toEqual({
      knowledge: ['common', 'mobile'],
      skills: ['common', 'engineering', 'mobile'],
      agents: ['review', 'mobile'],
      env: ['dev'],
    });
  });

  it('update: removes a namespace that exists only in knowledge or agents, even when skills becomes empty', async () => {
    const resources = { knowledge: ['reference'], skills: ['engineering'], agents: ['review'] };
    await fse.ensureDir(path.dirname(manifestPath()));
    await fse.writeFile(manifestPath(), YAML.stringify({
      version: 1,
      roles: [{ id: 'hai', description: '', resources }],
    }));

    await rolesUpdate('hai', { removeNamespaces: 'engineering,review' });

    expect(process.exitCode).toBe(0);
    const updated = YAML.parse(await fse.readFile(manifestPath(), 'utf8'));
    expect(updated.roles[0].resources).toEqual({
      knowledge: ['reference'],
      skills: [],
      agents: [],
    });
  });

  it('update: 1 on blank namespace flags without touching distinct per-type resources', async () => {
    const resources = { knowledge: ['reference'], skills: ['engineering'], agents: ['review'] };
    await fse.ensureDir(path.dirname(manifestPath()));
    await fse.writeFile(manifestPath(), YAML.stringify({
      version: 1,
      roles: [{ id: 'hai', description: '', resources }],
    }));

    await rolesUpdate('hai', { addNamespaces: ' , ' });

    expect(errors()).toContain('Nothing to update');
    expect(process.exitCode).toBe(1);
    expect(editMocks.pushManifestChange).not.toHaveBeenCalled();
    expect(YAML.parse(await fse.readFile(manifestPath(), 'utf8')).roles[0].resources).toEqual(resources);
  });

  it('update: 1 when --remove-namespaces names a namespace only passed to --add-namespaces', async () => {
    await writeManifest(['hai'], ['common']);

    await rolesUpdate('hai', { addNamespaces: 'ghost', removeNamespaces: 'ghost' });

    expect(errors()).toContain('Role "hai" has no namespace "ghost"');
    expect(process.exitCode).toBe(1);
    expect(editMocks.pushManifestChange).not.toHaveBeenCalled();
  });

  it('stays 0 when the change goes through', async () => {
    await writeManifest(['hai']);

    await rolesAdd('qa', { namespaces: 'qa' });

    expect(process.exitCode).toBe(0);
    expect(editMocks.pushManifestChange).toHaveBeenCalled();
  });
});
