import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import path from 'node:path';
import os from 'node:os';
import fse from 'fs-extra';
import { execFileSync } from 'node:child_process';

vi.mock('@teamai/shared/log', () => ({
  log: {
    info: vi.fn(),
    success: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
    dim: vi.fn(),
  },
}));

import { SkillsHandler } from '../resources/skills.js';
import { RulesHandler } from '../resources/rules.js';
import { getDataHome, type TeamaiConfig, type LocalConfig } from '../types.js';

/**
 * Regression for self mode: users edit team knowledge directly under
 * <repo>/.teamai/skills (it lives in their own repo), NOT in an AI tool dir like
 * ~/.claude/skills. `teamai push` must scan the active tree's .teamai/{skills,rules}
 * as a source, diffed against the knowledge worktree (origin/<default>), so a
 * hand-placed skill surfaces as "new" instead of "No new or modified resources".
 *
 * These tests exercise the exact scanner input pushCore builds in self mode: a
 * synthetic toolPaths entry pointing at '.teamai/skills' / '.teamai/rules', with
 * baseDir = business repo root (project scope) and localConfig.repo.localPath =
 * the worktree checkout that represents origin/<default>.
 */
describe('self mode: push scans .teamai knowledge dir', () => {
  let tmpDir: string;
  let bizRoot: string; // business repo root (= project scope baseDir)
  let worktreeTeamai: string; // knowledge worktree's .teamai (= localConfig.repo.localPath)
  let teamConfig: TeamaiConfig;
  let localConfig: LocalConfig;

  // Mirrors the synthetic key pushCore injects for self-mode scanning.
  const SELF_KEY = '__teamai_self_knowledge__';

  beforeEach(async () => {
    tmpDir = await fse.mkdtemp(path.join(os.tmpdir(), 'teamai-self-push-'));
    bizRoot = path.join(tmpDir, 'biz');
    // The knowledge worktree checkout of origin/<default>; its .teamai is the diff base.
    worktreeTeamai = path.join(tmpDir, 'biz', '.teamai', 'knowledge-wt', '.teamai');

    await fse.ensureDir(path.join(bizRoot, '.teamai', 'skills'));
    await fse.ensureDir(path.join(bizRoot, '.teamai', 'rules'));
    await fse.ensureDir(path.join(worktreeTeamai, 'skills'));
    await fse.ensureDir(path.join(worktreeTeamai, 'rules'));

    teamConfig = {
      team: 'test',
      description: '',
      repo: 'https://github.com/acme/app.git',
      provider: 'github' as const,
      reviewers: [],
      sharing: { skills: {}, rules: { enforced: [] }, docs: { localDir: '' }, env: { injectShellProfile: true } },
      // Self-mode scan config: the synthetic entry pushCore adds.
      toolPaths: {
        [SELF_KEY]: { skills: '.teamai/skills', rules: '.teamai/rules' },
      },
    };

    localConfig = {
      repo: {
        localPath: worktreeTeamai,
        remote: 'https://github.com/acme/app.git',
        kind: 'self',
        businessRepoRoot: path.join(tmpDir, 'biz', '.teamai', 'knowledge-wt'),
      },
      username: 'alice',
      scope: 'project',
      projectRoot: bizRoot,
      additionalRoles: [],
    };
  });

  afterEach(async () => {
    await fse.remove(tmpDir);
  });

  it('detects a skill hand-placed under .teamai/skills as "new"', async () => {
    // User did: cp -rf ~/.claude/skills/handoff <repo>/.teamai/skills/
    const handoff = path.join(bizRoot, '.teamai', 'skills', 'handoff');
    await fse.ensureDir(handoff);
    await fse.writeFile(path.join(handoff, 'SKILL.md'), '# Handoff\nHand off work between sessions.');

    const items = await new SkillsHandler().scanLocalForPush(teamConfig, localConfig);
    const item = items.find((i) => i.name === 'handoff');
    expect(item).toBeDefined();
    expect(item!.status).toBe('new');
  });

  it('detects an edited skill under .teamai/skills as "modified"', async () => {
    // Base (origin/main) has v1; user edited the copy in the active tree to v2.
    const baseSkill = path.join(worktreeTeamai, 'skills', 'handoff');
    await fse.ensureDir(baseSkill);
    await fse.writeFile(path.join(baseSkill, 'SKILL.md'), '# Handoff v1');

    const activeSkill = path.join(bizRoot, '.teamai', 'skills', 'handoff');
    await fse.ensureDir(activeSkill);
    await fse.writeFile(path.join(activeSkill, 'SKILL.md'), '# Handoff v2');

    const items = await new SkillsHandler().scanLocalForPush(teamConfig, localConfig);
    const item = items.find((i) => i.name === 'handoff');
    expect(item).toBeDefined();
    expect(item!.status).toBe('modified');
  });

  it('does NOT surface a skill already committed to main (identical content)', async () => {
    const content = '# Handoff\nsame';
    const baseSkill = path.join(worktreeTeamai, 'skills', 'handoff');
    await fse.ensureDir(baseSkill);
    await fse.writeFile(path.join(baseSkill, 'SKILL.md'), content);

    const activeSkill = path.join(bizRoot, '.teamai', 'skills', 'handoff');
    await fse.ensureDir(activeSkill);
    await fse.writeFile(path.join(activeSkill, 'SKILL.md'), content);

    const items = await new SkillsHandler().scanLocalForPush(teamConfig, localConfig);
    expect(items.map((i) => i.name)).not.toContain('handoff');
  });

  it('detects a rule hand-placed under .teamai/rules as "new"', async () => {
    await fse.writeFile(
      path.join(bizRoot, '.teamai', 'rules', 'coding-standards.md'),
      '# Coding Standards\nUse tabs.',
    );

    const items = await new RulesHandler().scanLocalForPush(teamConfig, localConfig);
    const item = items.find((i) => i.name === 'coding-standards');
    expect(item).toBeDefined();
    expect(item!.status).toBe('new');
  });

  it('does not push an old copy of a placed rule over a newer team version', async () => {
    // Nothing refreshes .teamai/rules/my-rule.md after it was placed at
    // rules/fe/my-rule.md, so once a teammate edits that file the root copy is
    // an older version nobody edited — not a change to push (#649 review).
    const worktree = path.dirname(worktreeTeamai);
    const run = (args: string[]) => execFileSync('git', args, { cwd: worktree, encoding: 'utf8', env: {
      ...process.env, GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@t',
    } });
    const placed = path.join(worktreeTeamai, 'rules', 'fe', 'my-rule.md');
    run(['init', '-q', '-b', 'main']);
    await fse.outputFile(placed, '# Rule as placed\n');
    run(['add', '-A']); run(['commit', '-q', '-m', 'placement merged']);
    await fse.outputFile(placed, '# Rule, improved by a teammate\n');
    run(['add', '-A']); run(['commit', '-q', '-m', 'teammate edit']);
    await fse.writeFile(path.join(bizRoot, '.teamai', 'rules', 'my-rule.md'), '# Rule as placed\n');
    await fse.outputJson(path.join(getDataHome(localConfig), 'state.json'), {
      placedRules: { 'my-rule': 'rules/fe/my-rule.md' },
    });

    const items = await new RulesHandler().scanLocalForPush(teamConfig, localConfig);

    expect(items.map((i) => i.name)).not.toContain('my-rule');
  });

  it('still scans .teamai/rules when enabledAgents is set, as self-mode init always writes it', async () => {
    // The synthetic scan source is not a tool, so the excluded-tool gate must
    // not read it as one outside `enabledAgents` (#649 review).
    await fse.writeFile(path.join(bizRoot, '.teamai', 'rules', 'new-rule.md'), '# New rule\n');

    const items = await new RulesHandler().scanLocalForPush(teamConfig, { ...localConfig, enabledAgents: ['claude'] });

    expect(items.map((i) => i.name)).toContain('new-rule');
  });
});

/**
 * Self mode: `teamai remove agents` commits its removal in the knowledge
 * worktree (#2517). The member's own checkout of main tracks the agent's source
 * in <repo>/.teamai/agents/; the review branch removes it for everyone once it
 * merges and the member pulls, so the removal never deletes that copy itself,
 * whether origin accepts the branch or not. The tombstone the branch carries,
 * read from a freshly fetched base, is what keeps the scan from republishing it.
 */
describe('self mode: remove agents leaves the member\'s tracked source alone', () => {
  let tmpDir: string;
  let bizRoot: string;
  let origin: string;
  let localConfig: LocalConfig;
  const git = (cwd: string, ...args: string[]): string => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  const source = (): string => path.join(bizRoot, '.teamai', 'agents', 'tester.md');
  const pushBranches = (): string => git(origin, 'for-each-ref', '--format=%(refname)', 'refs/heads/teamai/push/');
  const errors: string[] = [];

  const teamConfig = {
    team: 'app', description: '', repo: 'https://github.com/acme/app.git', provider: 'git', reviewers: [],
    sharing: { skills: {}, rules: { enforced: [] }, docs: { localDir: '' }, env: { injectShellProfile: true } },
    toolPaths: { claude: { agents: '.claude/agents' } },
  } as unknown as TeamaiConfig;

  beforeEach(async () => {
    tmpDir = await fse.mkdtemp(path.join(os.tmpdir(), 'teamai-self-remove-'));
    vi.stubEnv('HOME', path.join(tmpDir, 'home'));
    await fse.ensureDir(path.join(tmpDir, 'home'));
    origin = path.join(tmpDir, 'origin.git');
    git(tmpDir, 'init', '-q', '--bare', '--initial-branch=main', origin);
    bizRoot = path.join(tmpDir, 'biz');
    git(tmpDir, 'clone', '-q', origin, bizRoot);
    git(bizRoot, 'config', 'user.email', 't@t.com');
    git(bizRoot, 'config', 'user.name', 't');
    git(bizRoot, 'checkout', '-q', '-b', 'main');
    await fse.outputFile(path.join(bizRoot, '.teamai', 'teamai.yaml'), 'team: app\nmode: self\nprovider: git\n');
    await fse.outputFile(source(), '---\nname: tester\ndescription: Team tester\n---\nTest it.\n');
    await fse.outputFile(path.join(bizRoot, '.gitignore'), '.claude/\n');
    git(bizRoot, 'add', '-A');
    git(bizRoot, 'commit', '-q', '-m', 'team agent');
    git(bizRoot, 'push', '-q', '-u', 'origin', 'main');

    localConfig = {
      repo: { localPath: path.join(bizRoot, '.teamai'), remote: 'https://github.com/acme/app.git', kind: 'self', businessRepoRoot: bizRoot },
      username: 'alice',
      scope: 'project',
      projectRoot: bizRoot,
      dataHome: path.join(tmpDir, 'data'),
      additionalRoles: [],
    };
    errors.length = 0;
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    vi.doUnmock('../config.js');
    vi.doUnmock('@teamai/shared/log');
    vi.resetModules();
    process.exitCode = undefined;
    await fse.remove(tmpDir);
  });

  const runRemove = async (): Promise<void> => {
    vi.resetModules();
    vi.doMock('../config.js', async (importOriginal) => ({
      ...(await importOriginal<typeof import('../config.js')>()),
      autoDetectInit: vi.fn().mockResolvedValue({ localConfig, teamConfig }),
    }));
    const record = (message: unknown): void => { errors.push(String(message)); };

    vi.doMock('@teamai/shared/log', async (importOriginal) => ({
      ...(await importOriginal<typeof import('@teamai/shared/log')>()),
      log: { info: vi.fn(), success: vi.fn(), warn: vi.fn(), error: vi.fn(record), debug: vi.fn(), dim: vi.fn() },
      spinner: vi.fn(() => ({ start: vi.fn().mockReturnThis(), succeed: vi.fn(), fail: vi.fn(record) })),
    }));
    const { remove } = await import('../remove.js');

    await remove('agents', ['tester'], { force: true });
  };

  /** A reviewer merges the review branch into main on origin. */
  const mergeOnOrigin = (): void => {
    const reviewer = path.join(tmpDir, 'reviewer');
    git(tmpDir, 'clone', '-q', origin, reviewer);
    const branch = pushBranches().trim();
    expect(branch).toMatch(/^refs\/heads\/teamai\/push\//);
    git(reviewer, '-c', 'user.email=r@t.com', '-c', 'user.name=r', 'merge', '-q', '--no-edit', `origin/${branch.slice('refs/heads/'.length)}`);
    git(reviewer, 'push', '-q', 'origin', 'HEAD:main');
  };

  /** What the next `teamai push` scan offers, from a fresh knowledge worktree as push builds it. */
  const scannedAgents = async (): Promise<string[]> => {
    const { withKnowledgeWorktree } = await import('../utils/reports-branch.js');
    const { AgentsHandler } = await import('../resources/agents.js');

    return withKnowledgeWorktree(localConfig, async (checkoutConfig) => (
      await new AgentsHandler().scanLocalForPush(teamConfig, checkoutConfig)
    ).map((item) => item.name), { requireFreshBase: true });
  };

  it('leaves the member\'s tree clean when origin refuses the push', async () => {
    // Origin now refuses every push, as a protected remote or a lost permission does.
    await fse.outputFile(path.join(origin, 'hooks', 'pre-receive'), '#!/bin/sh\necho rejected >&2\nexit 1\n', { mode: 0o755 });

    await runRemove();

    expect(process.exitCode).toBe(1);
    expect(pushBranches()).toBe('');
    expect(git(bizRoot, 'status', '--porcelain')).toBe('');
  });

  it('leaves the member\'s tree clean when the review branch is pushed', async () => {
    await runRemove();

    expect(process.exitCode).toBeUndefined();
    const branch = pushBranches().trim();
    expect(git(origin, 'show', '--stat', '--format=', branch)).toContain('.teamai/agents/tester.md');
    // Never deleted here: the removal reaches this checkout when the branch merges and the member pulls.
    expect(git(bizRoot, 'status', '--porcelain')).toBe('');
  });

  it('removes the unedited source on the pull after the merge, and the scan does not resurface it (#649)', async () => {
    await runRemove();
    mergeOnOrigin();

    git(bizRoot, 'pull', '-q', '--ff-only');

    expect(await fse.pathExists(source())).toBe(false);
    expect(git(bizRoot, 'status', '--porcelain')).toBe('');
    expect(await scannedAgents()).not.toContain('tester');
  });

  it('keeps a source the member edited when the merge is pulled, and the scan does not publish it (#649)', async () => {
    const edited = '---\nname: tester\ndescription: Team tester\n---\nTest it, carefully.\n';
    await fse.outputFile(source(), edited);

    await runRemove();
    mergeOnOrigin();

    expect(() => git(bizRoot, 'pull', '-q', '--ff-only')).toThrow(/local changes|overwritten|modify\/delete/i);
    expect(await fse.readFile(source(), 'utf8')).toBe(edited);
    expect(await scannedAgents()).not.toContain('tester');
  });

  it('refuses the removal when the team repo cannot be fetched', async () => {
    // Fetching fails while pushing would still work: a stale base must not reach origin as a removal.
    git(bizRoot, 'remote', 'set-url', '--push', 'origin', origin);
    git(bizRoot, 'remote', 'set-url', 'origin', path.join(tmpDir, 'unreachable.git'));

    await runRemove();

    expect(process.exitCode).toBe(1);
    expect(errors.join('\n')).toMatch(/could not be refreshed.*Nothing was removed/s);
    expect(pushBranches()).toBe('');
    expect(git(bizRoot, 'status', '--porcelain')).toBe('');
  });
});
