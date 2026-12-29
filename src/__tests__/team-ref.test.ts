import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { autoPushTeamRepo, autoPushViaMR, checkoutMaster, createGit, prepareExplicitBranch, pullRepo, pullRepoFastForward, pushRepoBranch, pushRepoDirectly, resetToCleanMaster } from '../utils/git.js';
import { LocalConfigSchema, type LocalConfig } from '../types.js';
import { loadLocalConfigForScope, saveLocalConfigForScope } from '../config.js';
import * as gitModule from '../utils/git.js';
import * as teamRef from '../team-ref.js';
import { explicitBranchRefusal } from '../push.js';
import { getHandler } from '../resources/index.js';
import { TeamaiConfigSchema } from '../types.js';
import { resolveTeamRef, teamRefBlocker } from '../team-ref.js';

let root: string;
let clone: string;
let commit: string;
let unreachable: string;
const config = (overrides: Partial<LocalConfig> = {}): LocalConfig => LocalConfigSchema.parse({
  repo: { localPath: clone, remote: 'https://example.com/team.git' }, username: 'member', scope: 'project', ...overrides,
});

beforeAll(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'team-ref-unit-'));
  const seed = path.join(root, 'seed');
  clone = path.join(root, 'clone');
  await fs.mkdir(seed);
  const git = createGit(seed);
  await git.init(['-b', 'main']);
  await git.addConfig('user.name', 'Test');
  await git.addConfig('user.email', 'test@example.com');
  await fs.writeFile(path.join(seed, 'teamai.yaml'), 'team: test\n');
  await git.add('.');
  await git.commit('team');
  commit = (await git.revparse(['HEAD'])).trim();
  await git.branch(['trial']);
  await git.tag(['-a', 'v1', '-m', 'v1']);
  await git.checkout(['--orphan', 'teamai-reports']);
  await git.rm(['teamai.yaml']);
  await fs.writeFile(path.join(seed, 'report'), 'report');
  await git.add('.');
  await git.commit('report');
  await git.checkout('main');
  await git.checkoutLocalBranch('no-config');
  await git.rm(['teamai.yaml']);
  await git.commit('remove config');
  await git.checkout('main');
  await createGit(root).clone(seed, clone);
  const local = createGit(clone);
  await local.addConfig('user.name', 'Test');
  await local.addConfig('user.email', 'test@example.com');
  await local.checkoutLocalBranch('local-only');
  await fs.writeFile(path.join(clone, 'local'), 'local');
  await local.add('.');
  await local.commit('local only');
  unreachable = (await local.revparse(['HEAD'])).trim();
  await local.checkout('main');
});

afterAll(async () => { await fs.rm(root, { recursive: true, force: true }); });

describe('team ref resolution', () => {
  it.each([
    ['trial', 'branch'], ['v1', 'tag'], ['short', 'commit'], ['full', 'commit'],
  ])('resolves %s to its commit', async (input, kind) => {
    const ref = input === 'short' ? commit.slice(0, 8) : input === 'full' ? commit : input;
    expect(await resolveTeamRef(clone, ref)).toEqual({ ref, kind, commit });
  });

  it.each(['unknown', 'origin/main', 'HEAD~1', 'local-only', 'teamai-reports', 'no-config', 'unreachable'])('rejects %s without moving HEAD', async (input) => {
    const ref = input === 'unreachable' ? unreachable : input;
    await expect(resolveTeamRef(clone, ref)).rejects.toMatchObject({ message: `Team ref "${ref}" is not a branch, tag or commit of the team repo that holds teamai.yaml. Branches: main, no-config, trial. Push it, or check the name.` });
    expect((await createGit(clone).revparse(['HEAD'])).trim()).toBe(commit);
  });

  it('resolves a full SHA-256 commit reachable from a team branch', async () => {
    const repo = path.join(root, 'sha256');
    await fs.mkdir(repo);
    const git = createGit(repo);
    await git.init(['-b', 'main', '--object-format=sha256']);
    await git.addConfig('user.name', 'Test');
    await git.addConfig('user.email', 'test@example.com');
    await fs.writeFile(path.join(repo, 'teamai.yaml'), 'team: sha256\n');
    await git.add('.');
    await git.commit('Create team');
    const sha = (await git.revparse(['HEAD'])).trim();
    await git.raw(['update-ref', 'refs/remotes/origin/main', sha]);
    expect(sha).toHaveLength(64);
    expect(await resolveTeamRef(repo, sha)).toEqual({ ref: sha, kind: 'commit', commit: sha });
  });

  it.each(['teamai-reports', 'teamai-learnings'])('rejects a commit only reachable from %s even with teamai.yaml', async (branch) => {
    const repo = path.join(root, branch);
    await fs.mkdir(repo);
    const git = createGit(repo);
    await git.init(['-b', branch]);
    await git.addConfig('user.name', 'Test');
    await git.addConfig('user.email', 'test@example.com');
    await fs.writeFile(path.join(repo, 'teamai.yaml'), 'team: report\n');
    await git.add('.');
    await git.commit('Create report');
    const sha = (await git.revparse(['HEAD'])).trim();
    await git.raw(['update-ref', `refs/remotes/origin/${branch}`, sha]);
    await git.raw(['symbolic-ref', 'refs/remotes/origin/HEAD', `refs/remotes/origin/${branch}`]);
    await expect(resolveTeamRef(repo, sha)).rejects.toBeInstanceOf(teamRef.TeamRefError);
  });

  it('prefers a remote branch over a tag of the same name', async () => {
    await createGit(clone).tag(['trial', unreachable]);
    expect((await resolveTeamRef(clone, 'trial')).kind).toBe('branch');
  });
});

it('round-trips repo.ref through workspace config load and save', async () => {
  const project = path.join(root, 'project');
  await fs.mkdir(project);
  await createGit(project).init(['-b', 'main']);
  const local = config({ projectRoot: project, repo: { localPath: clone, remote: 'https://example.com/team.git', ref: 'trial' } });
  await saveLocalConfigForScope(local);
  const loaded = await loadLocalConfigForScope('project', project);
  expect(loaded?.repo.ref).toBe('trial');
  await saveLocalConfigForScope(loaded!);
  expect((await loadLocalConfigForScope('project', project))?.repo.ref).toBe('trial');
});

describe('team ref scope boundary', () => {
  it('allows a standalone workspace', () => { expect(teamRefBlocker(config(), null)).toBeNull(); });
  it('requires a workspace', () => { expect(teamRefBlocker(null, null)?.message).toBe('--team-ref needs a teamai workspace here. Run teamai init --scope workspace here first.'); });
  it.each([
    ['same-team', '--team-ref cannot pin this workspace because user scope uses the same team repository. Use an isolated workspace install without that user-scope install or user-scope inheritance.'],
    ['inherit', '--team-ref cannot pin a workspace that inherits user scope. Turn off inheritUserScope in this workspace before retrying.'],
    ['both', '--team-ref cannot pin this workspace because user scope uses the same team repository. Use an isolated workspace install without that user-scope install or user-scope inheritance.'],
  ])('refuses user scope through %s', (kind, message) => {
    expect(teamRefBlocker(config({ inheritUserScope: kind !== 'same-team' }), kind !== 'inherit' ? config({ scope: 'user' }) : null)?.message)
      .toBe(message);
  });
  it('refuses self mode', () => { expect(teamRefBlocker(config({ repo: { localPath: clone, remote: '.', kind: 'self' } }), null)?.message).toBe("--team-ref does not apply in self mode: the project's own commit decides which team resources it has."); });
  it('refuses HTTP', () => { expect(teamRefBlocker(config({ repo: { localPath: clone, remote: 'https://example.com', kind: 'http' } }), null)?.message).toBe('--team-ref needs a git team repo. This team is served over HTTP.'); });
});

it('compares deployed skill names across namespace moves', async () => {
  const git = createGit(clone);
  await fs.mkdir(path.join(clone, 'skills/base'), { recursive: true });
  await fs.writeFile(path.join(clone, 'skills/base/SKILL.md'), 'base');
  await git.add('.'); await git.commit('flat skill');
  const previous = (await git.revparse(['HEAD'])).trim();
  await fs.mkdir(path.join(clone, 'skills/fe'), { recursive: true });
  await fs.rename(path.join(clone, 'skills/base'), path.join(clone, 'skills/fe/base'));
  await git.add('.'); await git.commit('move skill');
  try {
    expect((await teamRef.removedTeamResources(clone, previous, 'HEAD')).skills).toEqual(new Set());
  } finally { await git.reset(['--hard', commit]); }
});

it('returns an explicit clone transition without mutating the config', async () => {
  const local = config();
  const before = structuredClone(local);
  expect(await teamRef.transitionTeamRepo(local, { teamRef: 'trial' })).toMatchObject({ transition: 'pinned', ref: 'trial', label: 'team ref "trial"' });
  expect(local).toEqual(before);
  expect(await teamRef.transitionTeamRepo(local, { teamRef: 'main' })).toMatchObject({ transition: 'unpinned' });
});

it('previews the current clone without pulling, fetching, switching or mutating its config', async () => {
  const local = config();
  const before = structuredClone(local);
  const seed = path.join(root, 'seed');
  const seedGit = createGit(seed);
  const fetchHead = path.join(clone, '.git', 'FETCH_HEAD');
  await fs.rm(fetchHead, { force: true });
  const originRefBefore = (await createGit(clone).revparse(['refs/remotes/origin/main'])).trim();

  await fs.writeFile(path.join(seed, 'dry-run-probe.txt'), 'remote ahead\n');
  await seedGit.add('dry-run-probe.txt');
  await seedGit.commit('remote ahead for dry-run check');
  const remoteAhead = (await seedGit.revparse(['HEAD'])).trim();

  try {
    expect(await teamRef.transitionTeamRepo(local, { dryRun: true })).toMatchObject({ transition: 'none' });
    expect(await teamRef.transitionTeamRepo(local, { teamRef: 'trial', dryRun: true })).toMatchObject({ transition: 'none' });
    expect(local).toEqual(before);
    expect((await createGit(clone).revparse(['HEAD'])).trim()).toBe(commit);
    expect((await createGit(clone).raw(['symbolic-ref', '-q', 'HEAD'])).trim()).toBe('refs/heads/main');
    expect((await createGit(clone).revparse(['refs/remotes/origin/main'])).trim()).toBe(originRefBefore);
    expect(remoteAhead).not.toBe(commit);
    await expect(fs.access(fetchHead)).rejects.toThrow();
  } finally {
    await seedGit.reset(['--hard', commit]);
  }
});

describe('team clone switches that would lose local work', () => {
  let base: string;
  let team: string;
  const sh = (cwd: string, args: string[]): string => execFileSync('git', [
    '-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'protocol.file.allow=always', ...args,
  ], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const commitAll = (cwd: string, message: string) => { sh(cwd, ['add', '-A']); sh(cwd, ['commit', '-qm', message]); };
  const skillText = (body: string) => `---\nname: sub\ndescription: sub\n---\n${body}\n`;
  const refusal = (ref: string, file: string) => `The team repo has uncommitted changes, so it was not switched to "${ref}": ${file}. Share them with teamai push, or discard them, then pull again.`;

  // main holds env/env.yaml and no submodule; trial adds a commit; files tracks skills/sub as files;
  // submodule tracks skills/sub as a gitlink, and two-submodules adds skills/other beside it.
  beforeAll(async () => {
    base = path.join(root, 'switches');
    team = path.join(base, 'team');
    const sub = path.join(base, 'sub');
    await fs.mkdir(path.join(team, 'env'), { recursive: true });
    await fs.mkdir(sub, { recursive: true });
    sh(sub, ['init', '-q', '-b', 'main']);
    await fs.writeFile(path.join(sub, 'SKILL.md'), skillText('sub'));
    commitAll(sub, 'first');
    sh(team, ['init', '-q', '-b', 'main']);
    await fs.writeFile(path.join(team, 'teamai.yaml'), 'team: switches\nsubmodules: true\n');
    await fs.writeFile(path.join(team, 'env/env.yaml'), 'variables: []\n');
    commitAll(team, 'team');
    sh(team, ['tag', 'v1']);
    sh(team, ['checkout', '-q', '-b', 'trial']);
    await fs.mkdir(path.join(team, 'skills/trial'), { recursive: true });
    await fs.writeFile(path.join(team, 'skills/trial/SKILL.md'), 'trial\n');
    commitAll(team, 'trial');
    sh(team, ['checkout', '-q', '-b', 'files', 'main']);
    await fs.mkdir(path.join(team, 'skills/sub'), { recursive: true });
    await fs.writeFile(path.join(team, 'skills/sub/SKILL.md'), skillText('FILES BRANCH'));
    commitAll(team, 'files');
    sh(team, ['checkout', '-q', '-b', 'submodule', 'main']);
    sh(team, ['submodule', 'add', '-q', sub, 'skills/sub']);
    commitAll(team, 'submodule');
    sh(team, ['checkout', '-q', '-b', 'two-submodules']);
    sh(team, ['submodule', 'add', '-q', sub, 'skills/other']);
    commitAll(team, 'other submodule');
    sh(team, ['checkout', '-q', '-f', 'main']);
  });

  /** A clone of the team at `ref`, pinned the way a pull pins it, with its submodules checked out. */
  async function cloneAt(name: string, ref?: string) {
    const dir = path.join(base, name);
    sh(base, ['clone', '-q', team, dir]);
    const local = config({ repo: { localPath: dir, remote: 'https://example.com/team.git' } });
    if (ref) await teamRef.transitionTeamRepo(local, { teamRef: ref });
    sh(dir, ['submodule', 'update', '--init', '-q']);
    return { dir, local, head: sh(dir, ['rev-parse', 'HEAD']) };
  }

  it('keeps an uncommitted edit when the clone already follows the default branch', async () => {
    const { dir, local } = await cloneAt('dirty-main');
    await fs.writeFile(path.join(dir, 'env/env.yaml'), 'PENDING\n');
    await expect(teamRef.transitionTeamRepo(local, { teamRef: 'main' })).resolves.toMatchObject({ transition: 'unpinned' });
    expect(await fs.readFile(path.join(dir, 'env/env.yaml'), 'utf8')).toBe('PENDING\n');
  });

  it.each([
    ['pin', undefined, 'trial'], ['repin', 'trial', 'v1'], ['unpin', 'trial', 'main'], ['recover', 'trial', undefined],
  ] as const)('refuses to %s a clone with an uncommitted edit, keeping the edit and HEAD', async (mode, from, to) => {
    const { dir, local, head } = await cloneAt(`dirty-${mode}`, from);
    await fs.writeFile(path.join(dir, 'env/env.yaml'), 'PENDING\n');
    await expect(teamRef.transitionTeamRepo(local, to === undefined ? {} : { teamRef: to }))
      .rejects.toMatchObject({ message: refusal(to ?? 'main', 'env/env.yaml') });
    expect(await fs.readFile(path.join(dir, 'env/env.yaml'), 'utf8')).toBe('PENDING\n');
    expect(sh(dir, ['rev-parse', 'HEAD'])).toBe(head);
  });

  it('refuses to pin a branch that tracks a submodule skill as files over an edit in that submodule', async () => {
    const { dir, local, head } = await cloneAt('edited-files', 'submodule');
    const file = path.join(dir, 'skills/sub/SKILL.md');
    await fs.writeFile(file, skillText('MY EDIT'));
    await expect(teamRef.transitionTeamRepo(local, { teamRef: 'files' })).rejects.toMatchObject({ message: refusal('files', 'skills/sub') });
    expect(await fs.readFile(file, 'utf8')).toBe(skillText('MY EDIT'));
    expect(sh(dir, ['rev-parse', 'HEAD'])).toBe(head);
  });

  it.each([
    'local files at a deinitialized path',
    'an embedded git directory',
    'an unpushed submodule commit',
    'an edited copy of another submodule worktree',
    'a nested repository with an unpushed commit',
  ])('refuses to unpin over %s where the default branch lacks the submodule', async (kind) => {
    const { dir, local, head } = await cloneAt(`leaving-${kind.replaceAll(' ', '-')}`, kind === 'an edited copy of another submodule worktree' ? 'two-submodules' : 'submodule');
    const sub = path.join(dir, 'skills/sub');
    const commitIn = async (repo: string, body: string) => {
      await fs.writeFile(path.join(repo, 'SKILL.md'), skillText(body));
      commitAll(repo, 'local only');
    };
    let kept = path.join(sub, 'SKILL.md');
    if (kind === 'local files at a deinitialized path') {
      sh(dir, ['submodule', 'deinit', '-q', '-f', '--', 'skills/sub']);
      kept = path.join(sub, 'notes.txt');
      await fs.writeFile(kept, 'local notes\n');
    } else if (kind === 'an embedded git directory') {
      sh(dir, ['submodule', 'deinit', '-q', '-f', '--', 'skills/sub']);
      await fs.rm(sub, { recursive: true, force: true });
      sh(dir, ['clone', '-q', path.join(base, 'sub'), sub]);
      await commitIn(sub, 'LOCAL COMMIT');
      kept = path.join(sub, '.git/HEAD');
    } else if (kind === 'an unpushed submodule commit') {
      await commitIn(sub, 'LOCAL COMMIT');
    } else if (kind === 'an edited copy of another submodule worktree') {
      sh(dir, ['submodule', 'deinit', '-q', '-f', '--', 'skills/sub']);
      await fs.rm(sub, { recursive: true, force: true });
      await fs.cp(path.join(dir, 'skills/other'), sub, { recursive: true });
      await fs.writeFile(kept, skillText('LOCAL EDIT'));
    } else {
      const nested = path.join(sub, 'nested');
      sh(dir, ['clone', '-q', path.join(base, 'sub'), nested]);
      await commitIn(nested, 'NESTED COMMIT');
      sh(sub, ['add', 'nested']);
      sh(sub, ['commit', '-qm', 'nested']);
      kept = path.join(nested, '.git/HEAD');
    }
    const before = await fs.readFile(kept, 'utf8');
    await expect(teamRef.transitionTeamRepo(local, { teamRef: 'main' })).rejects.toMatchObject({ message: refusal('main', 'skills/sub') });
    expect(await fs.readFile(kept, 'utf8')).toBe(before);
    expect(sh(dir, ['rev-parse', 'HEAD'])).toBe(head);
  });
});

it('propagates a git transport failure while resolving a commit', async () => {
  const git = createGit(clone);
  const raw = git.raw.bind(git);
  vi.spyOn(git, 'raw').mockImplementation((...args: Parameters<typeof git.raw>) => {
    if (Array.isArray(args[0]) && args[0][0] === 'branch') throw new Error('spawn git EAGAIN');
    return raw(...args);
  });
  vi.spyOn(gitModule, 'createGit').mockReturnValue(git);
  try { await expect(resolveTeamRef(clone, commit)).rejects.toThrow('spawn git EAGAIN'); }
  finally { vi.restoreAllMocks(); }
});

it('does not apply the detached-team guard inside another repository', async () => {
  const nested = path.join(clone, 'nested');
  await fs.mkdir(nested);
  const git = createGit(clone);
  await git.checkout(['--detach', commit]);
  try {
    await expect(pullRepo(nested)).rejects.toThrow('You are not currently on a branch.');
    await expect(pullRepoFastForward(nested)).rejects.toThrow('You are not currently on a branch.');
  } finally { await git.checkout('main'); }
});

it('names a fixed commit and its real default branch in write refusal advice', async () => {
  const git = createGit(clone);
  await git.checkout(['--detach', commit]);
  try {
    await expect(pullRepo(clone)).rejects.toThrow('The team repo is checked out at a fixed commit (a team ref pin, or an interrupted switch), so this command cannot change it. Run teamai pull --team-ref main to follow the default branch again.');
  } finally { await git.checkout('main'); }
});

describe('unborn team clone compatibility', () => {
  async function unborn(name: string) {
    const remote = path.join(root, `${name}.git`);
    const localPath = path.join(root, name);
    await createGit(root).raw(['init', '--bare', '-b', 'main', remote]);
    await createGit(root).clone(remote, localPath);
    const git = createGit(localPath);
    await git.addConfig('user.name', 'Test');
    await git.addConfig('user.email', 'test@example.com');
    return { remote, localPath, git };
  }

  it.each([false, true])('rejects a missing pin on an unborn clone with populated remote=%s', async (populated) => {
    const { remote, localPath, git } = await unborn(`unborn-ref-${populated}`);
    if (populated) await createGit(path.join(root, 'seed')).push([remote, 'main']);
    await expect(teamRef.transitionTeamRepo(config({ repo: { localPath, remote } }), { teamRef: 'missing' }))
      .rejects.toBeInstanceOf(teamRef.TeamRefError);
    expect((await git.raw(['symbolic-ref', '-q', 'HEAD'])).trim()).toBe('refs/heads/main');
  });

  it('pins the first remote commit from an unborn clone', async () => {
    const { remote, localPath, git } = await unborn('unborn-pin');
    await createGit(path.join(root, 'seed')).push([remote, 'main:trial']);
    await expect(teamRef.transitionTeamRepo(config({ repo: { localPath, remote } }), { teamRef: 'trial' }))
      .resolves.toMatchObject({ transition: 'pinned', ref: 'trial' });
    expect((await git.revparse(['HEAD'])).trim()).toBe(commit);
  });

  it('pulls the first remote commit into an unborn branch', async () => {
    const { remote, localPath, git } = await unborn('unborn-pull');
    await createGit(path.join(root, 'seed')).push([remote, 'main']);
    await expect(pullRepo(localPath)).resolves.toBe('already up to date');
    expect((await git.revparse(['HEAD'])).trim()).toBe(commit);
  });

  it('checks out the default branch from an unborn branch', async () => {
    const { remote, localPath, git } = await unborn('unborn-checkout');
    await createGit(path.join(root, 'seed')).push([remote, 'main']);
    await git.fetch();
    await expect(checkoutMaster(localPath)).resolves.toBeUndefined();
    expect((await git.revparse(['HEAD'])).trim()).toBe(commit);
  });

  it('pushes a first commit from an unborn branch', async () => {
    const { localPath, git } = await unborn('unborn-push');
    await fs.writeFile(path.join(localPath, 'teamai.yaml'), 'team: first\n');
    await expect(pushRepoBranch(localPath, 'Create team', ['teamai.yaml'], 'first-team')).resolves.toBe(true);
    expect(await git.show(['origin/first-team:teamai.yaml'])).toBe('team: first\n');
  });

  it('keeps the existing reset failure on an unborn branch', async () => {
    const { localPath, git } = await unborn('unborn-reset');
    await expect(resetToCleanMaster(git, localPath)).rejects.toThrow("ambiguous argument 'HEAD'");
    expect((await git.raw(['symbolic-ref', '-q', 'HEAD'])).trim()).toBe('refs/heads/main');
  });
});

describe('pushRepoBranch explicit destination', () => {
  async function fixture(name: string) {
    const remote = path.join(root, `${name}.git`);
    const seed = path.join(root, `${name}-seed`);
    const localPath = path.join(root, name);
    await fs.mkdir(seed);
    await createGit(root).raw(['init', '--bare', '-b', 'main', remote]);
    const seedGit = createGit(seed);
    await seedGit.init(['-b', 'main']);
    await seedGit.addConfig('user.name', 'Test');
    await seedGit.addConfig('user.email', 'test@example.com');
    await fs.writeFile(path.join(seed, 'teamai.yaml'), 'team: test\n');
    await seedGit.add('.');
    await seedGit.commit('team');
    await seedGit.push([remote, 'main']);
    await createGit(root).clone(remote, localPath);
    const git = createGit(localPath);
    await git.addConfig('user.name', 'Test');
    await git.addConfig('user.email', 'test@example.com');

    return { remote, localPath, git };
  }

  it('extends the destination branch a previous push left locally', async () => {
    const { localPath, git } = await fixture('explicit-local');

    await fs.writeFile(path.join(localPath, 'a.txt'), 'a');
    await expect(pushRepoBranch(localPath, 'add a', ['a.txt'], 'release/shared', { explicitBranch: true })).resolves.toBe(true);
    await checkoutMaster(localPath);
    await fs.writeFile(path.join(localPath, 'b.txt'), 'b');
    // The branch from the first push is still local; `checkout -b` used to fail here.
    await expect(pushRepoBranch(localPath, 'add b', ['b.txt'], 'release/shared', { explicitBranch: true })).resolves.toBe(true);

    expect((await git.show(['origin/release/shared:a.txt'])).trim()).toBe('a');
    expect((await git.show(['origin/release/shared:b.txt'])).trim()).toBe('b');
  });

  it('creates the destination from origin when only origin has it', async () => {
    const { localPath, git } = await fixture('explicit-remote');

    await fs.writeFile(path.join(localPath, 'a.txt'), 'a');
    await expect(pushRepoBranch(localPath, 'add a', ['a.txt'], 'release/shared', { explicitBranch: true })).resolves.toBe(true);
    await checkoutMaster(localPath);
    await git.raw(['branch', '-D', 'release/shared']);
    await fs.writeFile(path.join(localPath, 'b.txt'), 'b');
    await expect(pushRepoBranch(localPath, 'add b', ['b.txt'], 'release/shared', { explicitBranch: true })).resolves.toBe(true);

    expect((await git.show(['origin/release/shared:a.txt'])).trim()).toBe('a');
    expect((await git.show(['origin/release/shared:b.txt'])).trim()).toBe('b');
  });

  it('replaces a file the destination already holds', async () => {
    const { localPath, git } = await fixture('explicit-same-file');

    await fs.writeFile(path.join(localPath, 'notes.txt'), 'first');
    await expect(pushRepoBranch(localPath, 'first', ['notes.txt'], 'release/shared', { explicitBranch: true })).resolves.toBe(true);
    await checkoutMaster(localPath);
    // The push path checks the destination out before it copies the payload.
    await prepareExplicitBranch(localPath, 'release/shared');
    await fs.writeFile(path.join(localPath, 'notes.txt'), 'second');
    await expect(pushRepoBranch(localPath, 'second', ['notes.txt'], 'release/shared', { explicitBranch: true })).resolves.toBe(true);

    expect((await git.show(['origin/release/shared:notes.txt'])).trim()).toBe('second');
  });

  it('carries a pending edit across the destination checkout', async () => {
    const { localPath } = await fixture('explicit-carry');

    await fs.writeFile(path.join(localPath, 'a.txt'), 'a');
    await expect(pushRepoBranch(localPath, 'add a', ['a.txt'], 'release/shared', { explicitBranch: true })).resolves.toBe(true);
    await checkoutMaster(localPath);
    const pendingConfig = path.join(localPath, 'teamai.yaml');
    await fs.writeFile(pendingConfig, 'team: test\nnote: pending\n');

    await prepareExplicitBranch(localPath, 'release/shared');

    expect(await fs.readFile(pendingConfig, 'utf8')).toContain('note: pending');
  });

  it('refuses to overwrite an env file the destination changed, keeping the pending edit', async () => {
    const { localPath, git } = await fixture('explicit-env-divergent');
    const envFile = path.join(localPath, 'env', 'env.yaml');
    const envText = (...keys: string[]) => `variables:\n${keys.map((key) => `  - key: ${key}\n    value: v\n`).join('')}`;
    await fs.mkdir(path.dirname(envFile));
    await fs.writeFile(envFile, envText('BASE_KEY'));
    await git.add('.');
    await git.commit('env');
    await git.push(['origin', 'main']);
    await git.checkoutLocalBranch('review/env');
    await fs.writeFile(envFile, envText('BASE_KEY', 'COLLEAGUE_KEY'));
    await git.add('.');
    await git.commit('colleague');
    await git.push(['-u', 'origin', 'review/env']);
    await git.checkout('main');
    await git.raw(['branch', '-D', 'review/env']);
    await fs.writeFile(envFile, envText('BASE_KEY', 'MEMBER_KEY'));

    await expect(prepareExplicitBranch(localPath, 'review/env')).rejects.toThrow('Cannot apply env/env.yaml to review/env');

    expect(await fs.readFile(envFile, 'utf8')).toBe(envText('BASE_KEY', 'MEMBER_KEY'));
    expect((await git.branchLocal()).current).toBe('main');
  });

  it('does not leave a merged teamai.yaml behind when a later env file conflicts', async () => {
    const { localPath, git } = await fixture('explicit-config-then-env-conflict');
    const envFile = path.join(localPath, 'env', 'env.yaml');
    const configFile = path.join(localPath, 'teamai.yaml');
    const envText = (...keys: string[]) => `variables:\n${keys.map((key) => `  - key: ${key}\n    value: v\n`).join('')}`;
    await fs.mkdir(path.dirname(envFile));
    await fs.writeFile(envFile, envText('BASE_KEY'));
    await fs.writeFile(configFile, 'team: test\n');
    await git.add('.');
    await git.commit('base');
    await git.push(['origin', 'main']);
    await git.checkoutLocalBranch('review/both');
    await fs.writeFile(envFile, envText('BASE_KEY', 'COLLEAGUE_KEY'));
    await fs.writeFile(configFile, 'team: test\ncolleague: yes\n');
    await git.add('.');
    await git.commit('colleague');
    await git.push(['-u', 'origin', 'review/both']);
    await git.checkout('main');
    await git.raw(['branch', '-D', 'review/both']);
    await fs.writeFile(envFile, envText('BASE_KEY', 'MEMBER_KEY'));
    await fs.writeFile(configFile, 'team: test\nmember: yes\n');

    await expect(prepareExplicitBranch(localPath, 'review/both')).rejects.toThrow('Cannot apply env/env.yaml to review/both');

    expect(await fs.readFile(configFile, 'utf8')).toBe('team: test\nmember: yes\n');
    expect(await fs.readFile(envFile, 'utf8')).toBe(envText('BASE_KEY', 'MEMBER_KEY'));
    expect((await git.branchLocal()).current).toBe('main');
  });

  it.each(['staged', 'unstaged'])('refuses a %s env deletion when the destination added a key', async (mode) => {
    const { localPath, git } = await fixture(`explicit-env-deletion-${mode}`);
    const envFile = path.join(localPath, 'env', 'env.yaml');
    await fs.mkdir(path.dirname(envFile));
    await fs.writeFile(envFile, 'variables:\n  - key: BASE_KEY\n    value: base\n');
    await git.add('.');
    await git.commit('base env');
    await git.push(['origin', 'main']);
    await git.checkoutLocalBranch('review/delete-env');
    const destination = 'variables:\n  - key: BASE_KEY\n    value: base\n  - key: COLLEAGUE_KEY\n    value: colleague\n';
    await fs.writeFile(envFile, destination);
    await git.add('.');
    await git.commit('destination env');
    await git.push(['-u', 'origin', 'review/delete-env']);
    await git.checkout('main');
    await git.raw(['branch', '-D', 'review/delete-env']);
    if (mode === 'staged') await git.rm(['env/env.yaml']);
    else await fs.unlink(envFile);

    const remoteHead = await git.revparse(['origin/review/delete-env']);
    await expect(prepareExplicitBranch(localPath, 'review/delete-env'))
      .rejects.toThrow('Cannot apply env/env.yaml to review/delete-env');
    expect((await git.branchLocal()).current).toBe('main');
    expect(await fs.access(envFile).then(() => true, () => false)).toBe(false);
    expect(await git.revparse(['origin/review/delete-env'])).toBe(remoteHead);
    expect(await git.show(['origin/review/delete-env:env/env.yaml'])).toBe(destination);
  });

  it.each(['unchanged', 'deleted'])('carries an env deletion when the destination is %s', async (state) => {
    const { localPath, git } = await fixture(`explicit-env-safe-delete-${state}`);
    const envFile = path.join(localPath, 'env', 'env.yaml');
    await fs.mkdir(path.dirname(envFile));
    await fs.writeFile(envFile, 'variables: []\n');
    await git.add('.');
    await git.commit('base env');
    await git.push(['origin', 'main']);
    await git.checkoutLocalBranch('review/safe-delete');
    if (state === 'deleted') {
      await git.rm(['env/env.yaml']);
      await git.commit('destination deletion');
    }
    await git.push(['-u', 'origin', 'review/safe-delete']);
    await git.checkout('main');
    await git.raw(['branch', '-D', 'review/safe-delete']);
    await git.rm(['env/env.yaml']);

    await prepareExplicitBranch(localPath, 'review/safe-delete');

    expect((await git.branchLocal()).current).toBe('review/safe-delete');
    expect(await fs.access(envFile).then(() => true, () => false)).toBe(false);
  });

  it('carries an env edit onto a destination that left the env file alone', async () => {
    const { localPath, git } = await fixture('explicit-env-carry');
    const envFile = path.join(localPath, 'env', 'env.yaml');
    await fs.mkdir(path.dirname(envFile));
    await fs.writeFile(envFile, 'variables:\n  - key: BASE_KEY\n    value: v\n');
    await git.add('.');
    await git.commit('env');
    await git.push(['origin', 'main']);
    await fs.writeFile(envFile, 'variables:\n  - key: BASE_KEY\n    value: v\n  - key: MEMBER_KEY\n    value: v\n');

    await prepareExplicitBranch(localPath, 'review/env');

    expect(await fs.readFile(envFile, 'utf8')).toContain('MEMBER_KEY');
    expect((await git.branchLocal()).current).toBe('review/env');
  });

  it('carries a staged rename without recreating the old path', async () => {
    const { localPath, git } = await fixture('explicit-rename');
    const oldPath = path.join(localPath, 'old.yaml');
    const newPath = path.join(localPath, 'new.yaml');
    await fs.writeFile(oldPath, 'old\n');
    await git.add('old.yaml');
    await git.commit('old');
    await git.raw(['mv', 'old.yaml', 'new.yaml']);

    await prepareExplicitBranch(localPath, 'release/shared');

    await expect(fs.access(oldPath)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await fs.readFile(newPath, 'utf8')).toBe('old\n');
  });

  it('carries a rename whose source path is recreated', async () => {
    const { localPath, git } = await fixture('explicit-rename-replaced');
    const oldPath = path.join(localPath, 'old.yaml');
    const newPath = path.join(localPath, 'new.yaml');
    await fs.writeFile(oldPath, 'old\n');
    await git.add('old.yaml');
    await git.commit('old');
    await git.raw(['mv', 'old.yaml', 'new.yaml']);
    await fs.writeFile(oldPath, 'replacement\n');

    await prepareExplicitBranch(localPath, 'release/shared');

    expect(await fs.readFile(oldPath, 'utf8')).toBe('replacement\n');
    expect(await fs.readFile(newPath, 'utf8')).toBe('old\n');
  });

  it.skipIf(process.platform === 'win32')('carries a dangling symlink', async () => {
    const { localPath } = await fixture('explicit-dangling-link');
    const link = path.join(localPath, 'dangling');
    await fs.symlink('missing-target', link);

    await prepareExplicitBranch(localPath, 'release/shared');

    expect((await fs.lstat(link)).isSymbolicLink()).toBe(true);
    expect(await fs.readlink(link)).toBe('missing-target');
  });

  it.skipIf(process.platform === 'win32')('carries a link and an edit to a new self-mode destination with their times', async () => {
    const { localPath } = await fixture('explicit-carry-times');
    const link = path.join(localPath, 'dangling');
    const edited = path.join(localPath, 'teamai.yaml');
    const editedAt = new Date('2026-01-02T03:04:05Z');
    await fs.symlink('missing-target', link);
    await fs.writeFile(edited, 'team: test\nnote: pending\n');
    await fs.utimes(edited, editedAt, editedAt);

    await expect(explicitBranchRefusal(localPath, 'feature/new', true)).resolves.toBeNull();
    await prepareExplicitBranch(localPath, 'feature/new');

    expect(await fs.readlink(link)).toBe('missing-target');
    expect(await fs.readFile(edited, 'utf8')).toBe('team: test\nnote: pending\n');
    expect((await fs.stat(edited)).mtime).toEqual(editedAt);
  });

  it.skipIf(process.platform === 'win32')('refuses to carry a pipe, naming it, and leaves the tree as it was', async () => {
    const { localPath } = await fixture('explicit-carry-fifo');
    const pipe = path.join(localPath, 'teamai.yaml');
    await fs.rm(pipe);
    execFileSync('mkfifo', [pipe]);

    await expect(prepareExplicitBranch(localPath, 'feature/new')).rejects.toThrow(`${pipe} is a pipe`);

    expect((await fs.lstat(pipe)).isFIFO()).toBe(true);
    expect((await createGit(localPath).branchLocal()).current).toBe('main');
  });

  it('refuses a self-mode destination that holds an unpushed commit', async () => {
    const { localPath, git } = await fixture('explicit-self-refusal');
    await git.checkoutLocalBranch('feature/pushed');
    await fs.writeFile(path.join(localPath, 'pushed.txt'), 'pushed\n');
    await git.add('pushed.txt');
    await git.commit('pushed');
    await git.push(['-u', 'origin', 'feature/pushed']);
    await git.checkout('main');
    await git.checkoutLocalBranch('feature/mine');
    await fs.writeFile(path.join(localPath, 'mine.txt'), 'mine\n');
    await git.add('mine.txt');
    await git.commit('mine');
    await git.checkout('main');

    await expect(explicitBranchRefusal(localPath, 'feature/mine', true))
      .resolves.toContain('1 commit(s) not on origin');
    await expect(explicitBranchRefusal(localPath, 'feature/mine', false)).resolves.toBeNull();
    await expect(explicitBranchRefusal(localPath, 'feature/pushed', true)).resolves.toBeNull();
    await expect(explicitBranchRefusal(localPath, 'release/new', true)).resolves.toBeNull();
    await expect(explicitBranchRefusal(localPath, 'main', true)).resolves.toContain('default branch');
    await expect(explicitBranchRefusal(localPath, 'feature/new', true)).resolves.toBeNull();
    // git cannot answer outside a repository, so whether the destination holds the member's commits is unknown.
    await expect(explicitBranchRefusal(await fs.mkdtemp(path.join(os.tmpdir(), 'teamai-no-repo-')), 'feature/new', true))
      .resolves.toContain('could not tell whether it exists');
    // A git that did not start is no reason to pick another branch.
    vi.stubEnv('PATH', localPath);
    try {
      await expect(explicitBranchRefusal(localPath, 'feature/new', true)).resolves.toContain('check that git is installed and on PATH');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('publishes a destination commit an earlier push could not send', async () => {
    const { remote, localPath, git } = await fixture('explicit-retry');
    const hook = path.join(remote, 'hooks', 'pre-receive');
    await fs.mkdir(path.dirname(hook), { recursive: true });
    await fs.writeFile(hook, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    await fs.writeFile(path.join(localPath, 'a.txt'), 'a');

    await expect(pushRepoBranch(localPath, 'add a', ['a.txt'], 'release/shared', { explicitBranch: true })).rejects.toThrow();

    await fs.rm(hook);
    // The retry has nothing new to commit: the commit above is still local.
    await expect(pushRepoBranch(localPath, 'add a', ['a.txt'], 'release/shared', { explicitBranch: true })).resolves.toBe(true);

    expect((await git.show(['origin/release/shared:a.txt'])).trim()).toBe('a');
  });

  it('fast-forwards a destination origin advanced before copying the payload', async () => {
    const { remote, localPath, git } = await fixture('explicit-ahead');

    await fs.writeFile(path.join(localPath, 'a.txt'), 'a');
    await expect(pushRepoBranch(localPath, 'add a', ['a.txt'], 'release/shared', { explicitBranch: true })).resolves.toBe(true);
    await checkoutMaster(localPath);

    const other = path.join(root, 'explicit-ahead-other');
    await createGit(root).clone(remote, other);
    const otherGit = createGit(other);
    await otherGit.addConfig('user.name', 'Test');
    await otherGit.addConfig('user.email', 'test@example.com');
    await otherGit.checkout('release/shared');
    await fs.writeFile(path.join(other, 'other.txt'), 'other');
    await otherGit.add('other.txt');
    await otherGit.commit('other');
    await otherGit.push(['origin', 'release/shared']);

    await prepareExplicitBranch(localPath, 'release/shared');
    await fs.writeFile(path.join(localPath, 'b.txt'), 'b');
    await expect(pushRepoBranch(localPath, 'add b', ['b.txt'], 'release/shared', { explicitBranch: true })).resolves.toBe(true);

    expect((await git.show(['origin/release/shared:a.txt'])).trim()).toBe('a');
    expect((await git.show(['origin/release/shared:other.txt'])).trim()).toBe('other');
    expect((await git.show(['origin/release/shared:b.txt'])).trim()).toBe('b');
  });
});

it('pullRepo refuses a detached HEAD without resetting it or discarding changes', async () => {
  const git = createGit(clone);
  await git.checkout(['--detach', commit]);
  await fs.writeFile(path.join(clone, 'teamai.yaml'), 'member edit\n');
  await expect(pullRepo(clone)).rejects.toMatchObject({ name: 'DetachedTeamRepoError' });
  for (const write of [
    () => pullRepoFastForward(clone),
    () => resetToCleanMaster(git, clone),
    () => checkoutMaster(clone),
    () => pushRepoBranch(clone, 'change', ['teamai.yaml'], 'write-attempt'),
    () => pushRepoDirectly(clone, 'change', ['teamai.yaml']),
  ]) await expect(write()).rejects.toMatchObject({ name: 'DetachedTeamRepoError' });
  await expect(autoPushViaMR(clone, 'change', ['teamai.yaml'], { repo: 'https://example.com/team.git' }, config())).rejects.toBeInstanceOf(gitModule.DetachedTeamRepoError);
  await expect(autoPushTeamRepo(clone, 'change')).rejects.toBeInstanceOf(gitModule.DetachedTeamRepoError);
  expect((await git.revparse(['HEAD'])).trim()).toBe(commit);
  expect(await fs.readFile(path.join(clone, 'teamai.yaml'), 'utf8')).toBe('member edit\n');
});

it('resetToCleanMaster sweeps an untracked leftover that blocks the switch back to the default branch', async () => {
  const remote = path.join(root, 'untracked-block.git');
  const seed = path.join(root, 'untracked-seed');
  const localPath = path.join(root, 'untracked-block');
  await fs.mkdir(path.join(seed, 'votes'), { recursive: true });
  await createGit(root).raw(['init', '--bare', '-b', 'main', remote]);
  const seedGit = createGit(seed);
  await seedGit.init(['-b', 'main']);
  await seedGit.addConfig('user.name', 'Test');
  await seedGit.addConfig('user.email', 'test@example.com');
  await fs.writeFile(path.join(seed, 'teamai.yaml'), 'team: test\n');
  await fs.writeFile(path.join(seed, 'votes', 'stray.yaml'), 'upstream\n');
  await seedGit.add('.');
  await seedGit.commit('team');
  await seedGit.push([remote, 'main']);
  await createGit(root).clone(remote, localPath);
  const local = createGit(localPath);
  await local.addConfig('user.name', 'Test');
  await local.addConfig('user.email', 'test@example.com');
  // A crashed push left the clone on a stale push branch whose tree lacks
  // votes/stray.yaml; a later crashed run left that path behind untracked.
  await local.checkoutLocalBranch('teamai/push/member/20260411-225746');
  await local.raw(['rm', '-rf', '.']);
  await local.commit('empty push branch');
  await fs.mkdir(path.join(localPath, 'votes'), { recursive: true });
  await fs.writeFile(path.join(localPath, 'votes', 'stray.yaml'), 'stray\n');

  await expect(resetToCleanMaster(local, localPath)).resolves.toBeUndefined();
  expect((await local.revparse(['--abbrev-ref', 'HEAD'])).trim()).toBe('main');
  expect(await fs.readFile(path.join(localPath, 'votes', 'stray.yaml'), 'utf8')).toBe('upstream\n');
});

it('matches removal names to handler names for flat and namespaced resources', async () => {
  const repo = path.join(root, 'resource-names');
  await fs.mkdir(repo);
  const git = createGit(repo);
  await git.init(['-b', 'main']);
  await git.addConfig('user.name', 'Test');
  await git.addConfig('user.email', 'test@example.com');
  await fs.writeFile(path.join(repo, 'teamai.yaml'), 'team: names\n');
  await git.add('.');
  await git.commit('empty team');
  const empty = (await git.revparse(['HEAD'])).trim();
  for (const file of [
    'skills/flat/SKILL.md', 'skills/flat/notes.md', 'skills/fe/scoped/SKILL.md', 'skills/single.md', 'skills/fe/one.md', 'skills/README.md', 'skills/NOTES.md',
    'rules/flat.md', 'rules/fe/scoped.md', 'rules/style/RULE.md', 'rules/style/checklist.md', 'rules/api/SKILL.md', 'rules/api/style.md',
    'agents/flat.yaml', 'agents/fe/scoped.md', 'agents/reviewer/AGENT.md', 'agents/reviewer/rubric.md', 'agents/fe/judge/AGENT.md',
  ]) {
    await fs.mkdir(path.dirname(path.join(repo, file)), { recursive: true });
    // A skill file is a skill by its description; NOTES.md has none, so it stays notes.
    await fs.writeFile(path.join(repo, file), /^skills\/(?:fe\/)?(?:single|one)\.md$/.test(file) ? '---\ndescription: d\n---\nfixture\n' : 'fixture\n');
  }
  await git.add('.');
  await git.commit('resource names');
  const removed = await teamRef.removedTeamResources(repo, 'HEAD', empty);
  const local = config({ repo: { localPath: repo, remote: 'https://example.com/names.git' } });
  const team = TeamaiConfigSchema.parse({ team: 'names', repo: local.repo.remote });
  for (const type of ['skills', 'rules', 'agents'] as const) {
    const items = await getHandler(type).scanTeamForPull(team, local);
    expect(removed[type]).toEqual(new Set(items.map((item) => item.name)));
  }
});

it('reports a detached-clone refusal when upgrading a wiki', async () => {
  const upgrade = await import('../codebase-upgrade-wiki.js');
  const { codebaseCmd } = await import('../codebase-cmd.js');
  const { log } = await import('@teamai/shared/log');
  const refusal = new gitModule.DetachedTeamRepoError('main');
  vi.spyOn(upgrade, 'upgradeCodebaseWiki').mockRejectedValueOnce(refusal);
  const errorLog = vi.spyOn(log, 'error').mockImplementation(() => {});
  const previousExit = process.exitCode;
  try {
    await expect(codebaseCmd({ upgradeWiki: true })).resolves.toBeUndefined();
    expect(errorLog).toHaveBeenCalledWith(refusal.message);
    expect(process.exitCode).toBe(1);
  } finally {
    process.exitCode = previousExit;
    vi.restoreAllMocks();
  }
});


it('propagates a detached-clone refusal before a wiki upgrade writes', async () => {
  const { ImportFromRepo } = await import('../import-from-repo.js');
  const { upgradeCodebaseWiki } = await import('../codebase-upgrade-wiki.js');
  const cwd = path.join(root, 'legacy-upgrade');
  const docs = path.join(cwd, 'docs/team-codebase/repos');
  await fs.mkdir(docs, { recursive: true });
  await fs.writeFile(path.join(docs, 'app.md'), '---\nsource: https://example.com/team/app.git\n---\nLegacy wiki\n');
  const refusal = new gitModule.DetachedTeamRepoError('main');
  const teamwikiRoot = await import('../utils/teamwiki-root.js');
  const targetSpy = vi.spyOn(teamwikiRoot, 'resolveTeamwiki').mockResolvedValueOnce({ wikiRoot: path.join(cwd, 'teamwiki') });
  const importSpy = vi.spyOn(ImportFromRepo, 'start').mockRejectedValueOnce(refusal);
  try {
    await expect(upgradeCodebaseWiki({ cwd })).rejects.toBe(refusal);
  } finally {
    importSpy.mockRestore();
    targetSpy.mockRestore();
  }
});
