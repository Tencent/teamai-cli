import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import path from 'node:path';
import os from 'node:os';
import fse from 'fs-extra';

// Mock external dependencies
vi.mock('../config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../config.js')>()),
  requireInit: vi.fn(),
  loadState: vi.fn().mockResolvedValue({ lastPull: null }),
  saveState: vi.fn(),
  loadLocalConfigForScope: vi.fn(),
  loadTeamConfig: vi.fn(),
  detectProjectConfig: vi.fn().mockResolvedValue(null),
  loadStateForScope: vi.fn().mockResolvedValue({ lastPull: null }),
  saveStateForScope: vi.fn(),
}));

/** The rev `refreshTeamRepo` resolves for the fake team repo in these tests. */
const { HEAD_REV } = vi.hoisted(() => ({ HEAD_REV: 'rev-unchanged' }));

vi.mock('../utils/git.js', async (importOriginal) => ({
  // Real git: an unrecorded copy is proved from the team repo's history (#993),
  // and a project pull asks whether its directory is a repository.
  ...(await importOriginal<typeof import('../utils/git.js')>()),
  pullRepo: vi.fn().mockResolvedValue('Already up to date.'),
  // Needed by the unchanged-rev fast path: without a rev, pull always does a
  // full sync and that branch is unreachable.
  getHeadRev: vi.fn().mockResolvedValue(HEAD_REV),
}));

vi.mock('@teamai/shared/log', () => ({
  log: {
    info: vi.fn(),
    success: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
    dim: vi.fn(),
  },
  spinner: vi.fn(() => ({
    start: vi.fn().mockReturnThis(),
    succeed: vi.fn().mockReturnThis(),
    fail: vi.fn().mockReturnThis(),
    warn: vi.fn().mockReturnThis(),
    info: vi.fn().mockReturnThis(),
    stop: vi.fn().mockReturnThis(),
  })),
}));

import { pull, cleanupInactiveNamespaceSkills, checkoutKey } from '../pull.js';
import { fileHash } from '../utils/fs.js';
import { loadLocalConfigForScope, loadTeamConfig, detectProjectConfig, loadStateForScope } from '../config.js';
import type { TeamaiConfig, LocalConfig } from '../types.js';
import { commitTeamRepo } from './helpers/team-repo-history.js';

vi.mock('../roles.js', () => ({
  loadRolesManifest: vi.fn().mockResolvedValue({
    version: 1,
    roles: [
      {
        id: 'hai',
        name: 'HAI R&D',
        description: 'HyperAI research and development resources',
        resources: {
          knowledge: ['common', 'hai'],
          skills: ['common', 'hai'],
          learnings: ['common', 'hai'],
          agents: [],
        },
      },
      {
        id: 'pm',
        name: 'Product Manager',
        description: 'Product planning and collaboration resources',
        resources: {
          knowledge: ['common', 'pm'],
          skills: ['common', 'pm'],
          learnings: ['common', 'pm'],
          agents: [],
        },
      },
    ],
    defaults: { shareTarget: 'primary-role' },
  }),
  resolveRoleResourceNamespaces: vi.fn(({ manifest, primaryRole, additionalRoles }) => {
    const allRoles = [primaryRole, ...additionalRoles].map((id: string) =>
      manifest.roles.find((role: { id: string }) => role.id === id),
    );
    if (allRoles.some((role: unknown) => !role)) {
      throw new Error('Unknown role in config');
    }
    const dedupe = (values: string[]) => [...new Set(values)];
    return {
      knowledge: dedupe(allRoles.flatMap((role: { resources: { knowledge: string[] } }) => role.resources.knowledge)),
      skills: dedupe(allRoles.flatMap((role: { resources: { skills: string[] } }) => role.resources.skills)),
      learnings: dedupe(allRoles.flatMap((role: { resources: { learnings: string[] } }) => role.resources.learnings)),
      agents: [],
    };
  }),
  // The real class: resource-namespaces distinguishes an absent manifest from a
  // malformed one by its type, so the mock has to carry the same identity.
  RolesManifestNotFoundError: class RolesManifestNotFoundError extends Error {},
}));

// Isolation: pull() takes a real ~/.teamai/.sync-lock. Parallel vitest workers
// sharing that path race and skip/error, so these tests mock the lock.
vi.mock('../update.js', () => ({
  acquireLock: vi.fn().mockResolvedValue(true),
  releaseLock: vi.fn().mockResolvedValue(undefined),
}));

describe('pull role-aware sync and cleanup', () => {
  let tmpDir: string;
  let homeDir: string;
  let repoPath: string;

  beforeEach(async () => {
    tmpDir = await fse.mkdtemp(path.join(os.tmpdir(), 'teamai-pull-tombstone-'));
    homeDir = path.join(tmpDir, 'home');
    repoPath = path.join(tmpDir, 'team-repo');

    await fse.ensureDir(path.join(repoPath, 'rules'));
    await fse.ensureDir(path.join(repoPath, 'skills'));
    await fse.ensureDir(path.join(repoPath, 'skills', 'common'));
    await fse.ensureDir(path.join(repoPath, 'skills', 'hai'));
    await fse.ensureDir(path.join(repoPath, 'skills', 'pm'));
    await fse.ensureDir(path.join(repoPath, 'learnings', 'common'));
    await fse.ensureDir(path.join(repoPath, 'learnings', 'hai'));
    await fse.ensureDir(path.join(repoPath, 'learnings', 'pm'));
    await fse.ensureDir(path.join(repoPath, 'manifest'));
    await fse.writeFile(path.join(repoPath, 'manifest', 'roles.yaml'), 'version: 1\n');
    await fse.ensureDir(path.join(homeDir, '.claude', 'rules'));
    await fse.ensureDir(path.join(homeDir, '.claude', 'skills'));
    await fse.ensureDir(path.join(homeDir, '.codex', 'rules'));
    await fse.ensureDir(path.join(homeDir, '.codex', 'skills'));

    vi.stubEnv('HOME', homeDir);

    const teamConfig: TeamaiConfig = {
      team: 'test',
      description: '',
      repo: 'https://git.woa.com/test/repo.git',
      provider: 'tgit' as const,
      reviewers: [],
      sharing: {
        skills: {},
        rules: { enforced: [] },
        docs: { localDir: '' },
        env: { injectShellProfile: true },
      },
      toolPaths: {
        claude: { skills: '.claude/skills', rules: '.claude/rules' },
        codex: { skills: '.codex/skills', rules: '.codex/rules' },
      },
    };

    const localConfig: LocalConfig = {
      repo: { localPath: repoPath, remote: 'https://git.woa.com/test/repo.git' },
      username: 'testuser',
      updatePolicy: 'auto',
      primaryRole: 'hai',
      additionalRoles: [],
      resourceProfileVersion: 1,
      scope: 'user',
    };

    vi.mocked(loadLocalConfigForScope).mockResolvedValue(localConfig);
    vi.mocked(loadTeamConfig).mockResolvedValue(teamConfig);
    vi.mocked(detectProjectConfig).mockResolvedValue(null);
    // No stored rev by default, so every test does a full sync unless it opts
    // into the unchanged-rev fast path. A fresh object per call, like the real
    // loader: pull writes the rev onto what it reads, and a shared object would
    // leak that into the next pull of the same test.
    vi.mocked(loadStateForScope).mockImplementation(
      async () => ({ lastPull: null }) as Awaited<ReturnType<typeof loadStateForScope>>,
    );
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await fse.remove(tmpDir);
  });

  it('should clean up local rule files that are tombstoned', async () => {
    // The rule teamai delivered, before the team removed it: with no record
    // of the copies, the history proves them teamai's (#993).
    await fse.writeFile(path.join(repoPath, 'rules', 'old-rule.md'), '# Old');
    commitTeamRepo(repoPath, 'old-rule');
    await fse.remove(path.join(repoPath, 'rules', 'old-rule.md'));
    // Tombstone for "old-rule"
    await fse.writeFile(path.join(repoPath, 'rules', '.removed'), 'old-rule\n');

    // Local residual files
    await fse.writeFile(path.join(homeDir, '.claude/rules', 'old-rule.md'), '# Old');
    await fse.writeFile(path.join(homeDir, '.codex/rules', 'old-rule.md'), '# Old');

    await pull({});

    expect(await fse.pathExists(path.join(homeDir, '.claude/rules', 'old-rule.md'))).toBe(false);
    expect(await fse.pathExists(path.join(homeDir, '.codex/rules', 'old-rule.md'))).toBe(false);
  });

  it('removes a verbatim tombstoned rule from a project directory a none-channel tool no longer writes, and keeps a member edit of another there (#993)', async () => {
    const projectRoot = path.join(tmpDir, 'proj');
    const user = await loadLocalConfigForScope('user');
    const teamConfig = await loadTeamConfig(repoPath, null);
    if (user === null || teamConfig === null) throw new Error('fixture config is missing');
    vi.mocked(detectProjectConfig).mockResolvedValue({ ...user, scope: 'project', projectRoot });
    vi.mocked(loadTeamConfig).mockResolvedValue({
      ...teamConfig,
      toolPaths: { ...teamConfig.toolPaths, hermes: { rules: '.hermes/rules' } },
    });
    // Blank, so the installed gate is the temporary ~/.hermes below, not a home this shell already set.
    vi.stubEnv('HERMES_HOME', '');
    await fse.writeFile(path.join(repoPath, 'rules', 'old-rule.md'), '# Old');
    await fse.writeFile(path.join(repoPath, 'rules', 'kept-rule.md'), '# Kept');
    commitTeamRepo(repoPath, 'rules');
    await fse.remove(path.join(repoPath, 'rules', 'old-rule.md'));
    await fse.remove(path.join(repoPath, 'rules', 'kept-rule.md'));
    await fse.writeFile(path.join(repoPath, 'rules', '.removed'), 'old-rule\nkept-rule\n');
    await fse.ensureDir(path.join(homeDir, '.hermes'));
    const rulesDir = path.join(projectRoot, '.hermes', 'rules');
    await fse.outputFile(path.join(rulesDir, 'old-rule.md'), '# Old');
    await fse.outputFile(path.join(rulesDir, 'kept-rule.md'), 'Edited by the member.\n');

    await pull({});

    expect(await fse.pathExists(path.join(rulesDir, 'old-rule.md'))).toBe(false);
    expect(await fse.readFile(path.join(rulesDir, 'kept-rule.md'), 'utf8')).toBe('Edited by the member.\n');
  });

  it("cleans up a tombstoned rule's flat OMP copy on record, not a member's file of that name or a live root rule (#946)", async () => {
    // The beforeEach config, mocked; OMP added.
    const teamConfig = (await loadTeamConfig(repoPath, null))!;
    vi.mocked(loadTeamConfig).mockResolvedValue({
      ...teamConfig,
      toolPaths: { ...teamConfig.toolPaths, omp: { rules: '.omp/rules', userScope: { rules: '.omp/agent/rules' } } },
    });
    const ompRules = path.join(homeDir, '.omp', 'agent', 'rules');
    await fse.writeFile(path.join(repoPath, 'rules', '.removed'), 'fe/old\nbe/api\nfe/live\n');
    await fse.writeFile(path.join(repoPath, 'rules', 'fe.live.md'), 'Live root rule.\n');
    const recorded = path.join(ompRules, 'fe.old.md');
    const mine = path.join(ompRules, 'be.api.md');
    await fse.outputFile(recorded, '---\nalwaysApply: true\n---\n\nOld.\n');
    await fse.outputFile(mine, 'My own dotted rule.\n');
    const delivered = { [recorded]: (await fileHash(recorded))! };
    vi.mocked(loadStateForScope).mockImplementation(async () => ({
      lastPull: null,
      lastPullByWorkspace: { [await checkoutKey(homeDir)]: { rev: 'old', targets: [], delivered } },
    }) as unknown as Awaited<ReturnType<typeof loadStateForScope>>);

    await pull({});

    expect(await fse.pathExists(recorded)).toBe(false);
    expect(await fse.readFile(mine, 'utf8')).toBe('My own dotted rule.\n');
    expect(await fse.readFile(path.join(ompRules, 'fe.live.md'), 'utf8')).toBe('---\nalwaysApply: true\n---\n\nLive root rule.\n');
  });

  it('should clean up local skill directories that are tombstoned', async () => {
    // The skill teamai delivered, before the team removed it: with no record
    // of the copies, the history proves them teamai's (#993).
    await fse.outputFile(path.join(repoPath, 'skills', 'old-skill', 'SKILL.md'), '# Old');
    commitTeamRepo(repoPath, 'old-skill');
    await fse.remove(path.join(repoPath, 'skills', 'old-skill'));
    // Tombstone for "old-skill"
    await fse.writeFile(path.join(repoPath, 'skills', '.removed'), 'old-skill\n');

    // Local residual directories
    await fse.ensureDir(path.join(homeDir, '.claude/skills/old-skill'));
    await fse.writeFile(path.join(homeDir, '.claude/skills/old-skill/SKILL.md'), '# Old');
    await fse.ensureDir(path.join(homeDir, '.codex/skills/old-skill'));
    await fse.writeFile(path.join(homeDir, '.codex/skills/old-skill/SKILL.md'), '# Old');

    await pull({});

    expect(await fse.pathExists(path.join(homeDir, '.claude/skills/old-skill'))).toBe(false);
    expect(await fse.pathExists(path.join(homeDir, '.codex/skills/old-skill'))).toBe(false);
  });

  /** Deploys agents to the three tools whose render formats differ (#576). */
  const useAgentToolPaths = (): void => {
    vi.mocked(loadTeamConfig).mockResolvedValue({
      team: 'test',
      description: '',
      repo: 'https://git.woa.com/test/repo.git',
      provider: 'tgit' as const,
      reviewers: [],
      sharing: {
        skills: {},
        rules: { enforced: [] },
        docs: { localDir: '' },
        env: { injectShellProfile: true },
      },
      toolPaths: {
        claude: { agents: '.claude/agents' },
        codex: { agents: '.codex/agents' },
        kiro: { agents: '.kiro/agents' },
      },
    });
  };

  /** Writes a tombstone for `foo` plus one stale render per tool. */
  const seedTombstonedAgent = async (): Promise<void> => {
    await fse.ensureDir(path.join(repoPath, 'agents'));
    // The legacy agent teamai delivered verbatim, before the team removed it:
    // with no record of the copies, the history proves them teamai's (#993).
    await fse.writeFile(path.join(repoPath, 'agents', 'foo.md'), 'stale');
    commitTeamRepo(repoPath, 'foo');
    await fse.remove(path.join(repoPath, 'agents', 'foo.md'));
    await fse.writeFile(path.join(repoPath, 'agents', '.removed'), 'foo\n');

    for (const [dir, file] of [
      ['.claude/agents', 'foo.md'],
      ['.codex/agents', 'foo.toml'],
      ['.kiro/agents', 'foo.json'],
    ]) {
      await fse.ensureDir(path.join(homeDir, dir));
      await fse.writeFile(path.join(homeDir, dir, file), 'stale');
    }
  };

  const expectAgentRendersGone = async (): Promise<void> => {
    expect(await fse.pathExists(path.join(homeDir, '.claude/agents', 'foo.md'))).toBe(false);
    expect(await fse.pathExists(path.join(homeDir, '.codex/agents', 'foo.toml'))).toBe(false);
    expect(await fse.pathExists(path.join(homeDir, '.kiro/agents', 'foo.json'))).toBe(false);
  };

  it('should clean up tombstoned agent renders under every native extension', async () => {
    // Regression for #576: the tool-side render extension varies (.md Claude,
    // .toml Codex, .json Kiro), so the tombstone pass must clear all of them.
    useAgentToolPaths();
    await seedTombstonedAgent();

    await pull({});

    await expectAgentRendersGone();
  });

  it('keeps a member\'s file of a tombstoned agent in a team-defined tool, and removes teamai\'s verbatim copy (#993)', async () => {
    useAgentToolPaths();
    const base = (await loadTeamConfig(repoPath, null))!;
    vi.mocked(loadTeamConfig).mockResolvedValue({ ...base, toolPaths: { ...base.toolPaths, mytool: { agents: '.mytool/agents' } } });
    await seedTombstonedAgent();
    await fse.ensureDir(path.join(homeDir, '.mytool/agents'));
    await fse.writeFile(path.join(homeDir, '.mytool/agents', 'foo.md'), 'MY OWN AGENT');

    await pull({});

    expect(await fse.readFile(path.join(homeDir, '.mytool/agents', 'foo.md'), 'utf8')).toBe('MY OWN AGENT');
    await fse.writeFile(path.join(homeDir, '.mytool/agents', 'foo.md'), 'stale');
    await pull({ force: true });
    expect(await fse.pathExists(path.join(homeDir, '.mytool/agents', 'foo.md'))).toBe(false);
  });

  it('removes an unrecorded copy of a tombstoned agent folder that pull rendered, and keeps one the member edited (#993)', async () => {
    useAgentToolPaths();
    await fse.outputFile(path.join(repoPath, 'agents', 'reviewer', 'AGENT.md'), 'Apply ${TEAMAI_AGENT_DIR}/rubric.md.\n');
    await fse.outputFile(path.join(repoPath, 'agents', 'reviewer', 'rubric.md'), '- Name what breaks.\n');
    commitTeamRepo(repoPath, 'reviewer');
    await fse.remove(path.join(repoPath, 'agents', 'reviewer'));
    await fse.writeFile(path.join(repoPath, 'agents', '.removed'), 'reviewer\n');
    const rendered = `Apply ${path.join(homeDir, '.teamai', 'agents', 'reviewer').split(path.sep).join('/')}/rubric.md.\n`;
    await fse.outputFile(path.join(homeDir, '.claude/agents', 'reviewer.md'), rendered);
    await fse.outputFile(path.join(homeDir, '.kiro/agents', 'reviewer.md'), `${rendered}My own step.\n`);

    await pull({});

    expect([
      await fse.pathExists(path.join(homeDir, '.claude/agents', 'reviewer.md')),
      await fse.pathExists(path.join(homeDir, '.kiro/agents', 'reviewer.md')),
    ]).toEqual([false, true]);
  });

  it('should clean up tombstoned agents even when the repo rev is unchanged', async () => {
    // Regression for #576 on the upgrade path: a machine that pulled the
    // tombstone with the older CLI keeps the copies that CLI could not delete,
    // and its stored rev never moves again, so the fast path must clean too.
    useAgentToolPaths();
    await seedTombstonedAgent();
    vi.mocked(loadStateForScope).mockImplementation(async () => ({
      lastPull: null,
      lastPullRev: HEAD_REV,
      lastPullTargets: ['claude', 'codex', 'kiro'],
    }) as Awaited<ReturnType<typeof loadStateForScope>>);

    await pull({});

    await expectAgentRendersGone();
  });

  it('keeps teamai\'s instruction file when the team tombstoned a rule named teamai-context (#945)', async () => {
    const base = (await loadTeamConfig(repoPath, null))!;
    vi.mocked(loadTeamConfig).mockResolvedValue({ ...base, toolPaths: { cursor: { skills: '.cursor/skills', rules: '.cursor/rules' } } });
    await fse.ensureDir(path.join(homeDir, '.cursor', 'skills'));
    await fse.writeFile(path.join(repoPath, 'culture.md'), 'Be kind.\n');
    await fse.writeFile(path.join(repoPath, 'rules', '.removed'), 'teamai-context\n');
    const context = path.join(homeDir, '.cursor', 'rules', 'teamai-context.mdc');

    await pull({});
    expect(await fse.readFile(context, 'utf8')).toContain('Be kind.');
    vi.mocked(loadStateForScope).mockImplementation(async () => ({
      lastPull: null,
      lastPullRev: HEAD_REV,
      lastPullTargets: ['cursor'],
    }) as Awaited<ReturnType<typeof loadStateForScope>>);
    await pull({});

    expect(await fse.readFile(context, 'utf8')).toContain('Be kind.');
  });

  it('reclaims an earlier release\'s teamai-context rule copy when the revision is unchanged (#945)', async () => {
    const base = (await loadTeamConfig(repoPath, null))!;
    vi.mocked(loadTeamConfig).mockResolvedValue({ ...base, toolPaths: { claude: { skills: '.claude/skills', rules: '.claude/rules' } } });
    await fse.writeFile(path.join(repoPath, 'culture.md'), 'Be kind.\n');
    await fse.writeFile(path.join(repoPath, 'rules', 'teamai-context.md'), '# Old team rule\n');
    const context = path.join(homeDir, '.claude', 'rules', 'teamai-context.md');
    await fse.copy(path.join(repoPath, 'rules', 'teamai-context.md'), context);
    vi.mocked(loadStateForScope).mockImplementation(async () => ({
      lastPull: null,
      lastPullRev: HEAD_REV,
      lastPullTargets: ['claude'],
    }) as Awaited<ReturnType<typeof loadStateForScope>>);

    await pull({});

    expect(await fse.pathExists(context)).toBe(false);
  });

  it('reports no synced culture when every instruction target was left alone (#945)', async () => {
    const { log } = await import('@teamai/shared/log');
    const base = (await loadTeamConfig(repoPath, null))!;
    vi.mocked(loadTeamConfig).mockResolvedValue({ ...base, toolPaths: { cursor: { skills: '.cursor/skills', rules: '.cursor/rules' } } });
    await fse.ensureDir(path.join(homeDir, '.cursor', 'skills'));
    await fse.writeFile(path.join(repoPath, 'culture.md'), 'Be kind.\n');
    // A member's own file holds teamai's target path.
    await fse.outputFile(path.join(homeDir, '.cursor', 'rules', 'teamai-context.mdc'), '# Mine\n');
    vi.mocked(log.success).mockClear();

    await pull({});

    expect(vi.mocked(log.success).mock.calls.flat()).not.toContain('Synced team culture');
  });

  it('should not delete files that are NOT tombstoned', async () => {
    // No tombstone files
    await fse.writeFile(path.join(homeDir, '.claude/rules', 'keep-rule.md'), '# Keep');
    await fse.ensureDir(path.join(homeDir, '.claude/skills/keep-skill'));
    await fse.writeFile(path.join(homeDir, '.claude/skills/keep-skill/SKILL.md'), '# Keep');

    await pull({});

    expect(await fse.pathExists(path.join(homeDir, '.claude/rules', 'keep-rule.md'))).toBe(true);
    expect(await fse.pathExists(path.join(homeDir, '.claude/skills/keep-skill'))).toBe(true);
  });

  it('ignores traversal and dot tombstones so pull cannot delete sibling or outside directories', async () => {
    await fse.outputFile(path.join(repoPath, 'skills', 'common', 'live-skill', 'SKILL.md'), '# Live skill\n');
    await fse.outputFile(path.join(repoPath, 'skills', 'common', 'live-skill', 'refs', 'guide.md'), '# Reference\n');
    await fse.outputFile(path.join(repoPath, 'rules', 'live-rule.md'), '# Live rule\n');

    const liveSkill = path.join(homeDir, '.claude', 'skills', 'live-skill', 'SKILL.md');
    const liveRef = path.join(homeDir, '.claude', 'skills', 'live-skill', 'refs', 'guide.md');
    const liveRule = path.join(homeDir, '.claude', 'rules', 'live-rule.md');
    const outsideEmpty = path.join(tmpDir, 'outside-empty');
    await fse.outputFile(liveSkill, '# Live skill\n');
    await fse.outputFile(liveRef, '# Reference\n');
    await fse.outputFile(liveRule, '# Live rule\n');
    await fse.ensureDir(outsideEmpty);

    const delivered: Record<string, string> = {
      [liveSkill]: (await fileHash(liveSkill))!,
      [liveRef]: (await fileHash(liveRef))!,
      [liveRule]: (await fileHash(liveRule))!,
    };
    vi.mocked(loadStateForScope).mockImplementation(async () => ({
      lastPull: null,
      lastPullByWorkspace: { [await checkoutKey(homeDir)]: { rev: 'old', targets: [], delivered } },
    }) as unknown as Awaited<ReturnType<typeof loadStateForScope>>);

    const relOutside = path.relative(path.join(homeDir, '.claude', 'skills'), outsideEmpty).split(path.sep).join('/');
    await fse.writeFile(path.join(repoPath, 'skills', '.removed'), ['.', '../rules', 'live-skill/refs', relOutside].join('\n') + '\n');
    await fse.writeFile(path.join(repoPath, 'rules', '.removed'), ['.', '../skills/live-skill/SKILL'].join('\n') + '\n');

    await pull({});

    expect(await fse.pathExists(liveSkill)).toBe(true);
    expect(await fse.pathExists(liveRef)).toBe(true);
    expect(await fse.pathExists(liveRule)).toBe(true);
    expect(await fse.pathExists(outsideEmpty)).toBe(true);
  });

  it('should skip tombstone cleanup in dryRun mode', async () => {
    await fse.writeFile(path.join(repoPath, 'rules', '.removed'), 'old-rule\n');
    await fse.writeFile(path.join(homeDir, '.claude/rules', 'old-rule.md'), '# Old');

    await pull({ dryRun: true });

    // File should still exist because dryRun skips cleanup
    expect(await fse.pathExists(path.join(homeDir, '.claude/rules', 'old-rule.md'))).toBe(true);
  });

  it('should handle empty tombstone files gracefully', async () => {
    await fse.writeFile(path.join(repoPath, 'rules', '.removed'), '\n\n');
    await fse.writeFile(path.join(homeDir, '.claude/rules', 'my-rule.md'), '# Mine');

    await pull({});

    // Nothing should be deleted
    expect(await fse.pathExists(path.join(homeDir, '.claude/rules', 'my-rule.md'))).toBe(true);
  });

  it('should handle missing tombstone files gracefully', async () => {
    // No .removed file at all
    await fse.writeFile(path.join(homeDir, '.claude/rules', 'my-rule.md'), '# Mine');

    await pull({});

    expect(await fse.pathExists(path.join(homeDir, '.claude/rules', 'my-rule.md'))).toBe(true);
  });

  it('pulls only the active skill namespaces for the saved role profile', async () => {
    await fse.ensureDir(path.join(repoPath, 'skills', 'common', 'shared-skill'));
    await fse.writeFile(path.join(repoPath, 'skills', 'common', 'shared-skill', 'SKILL.md'), '# Shared');
    await fse.ensureDir(path.join(repoPath, 'skills', 'hai', 'hai-skill'));
    await fse.writeFile(path.join(repoPath, 'skills', 'hai', 'hai-skill', 'SKILL.md'), '# HAI');
    await fse.ensureDir(path.join(repoPath, 'skills', 'pm', 'pm-skill'));
    await fse.writeFile(path.join(repoPath, 'skills', 'pm', 'pm-skill', 'SKILL.md'), '# PM');

    await pull({});

    expect(await fse.pathExists(path.join(homeDir, '.claude/skills', 'shared-skill', 'SKILL.md'))).toBe(true);
    expect(await fse.pathExists(path.join(homeDir, '.claude/skills', 'hai-skill', 'SKILL.md'))).toBe(true);
    expect(await fse.pathExists(path.join(homeDir, '.claude/skills', 'pm-skill', 'SKILL.md'))).toBe(false);
  });

  it('only augments role-scoped skills with explicit tag matches', async () => {
    await fse.ensureDir(path.join(repoPath, 'skills', 'hai', 'backend-only'));
    await fse.writeFile(path.join(repoPath, 'skills', 'hai', 'backend-only', 'SKILL.md'), '# Backend');
    await fse.ensureDir(path.join(repoPath, 'skills', 'pm', 'beta-tag-wanted'));
    await fse.writeFile(path.join(repoPath, 'skills', 'pm', 'beta-tag-wanted', 'SKILL.md'), '# Wanted');
    await fse.ensureDir(path.join(repoPath, 'skills', 'pm', 'beta-tag-other'));
    await fse.writeFile(path.join(repoPath, 'skills', 'pm', 'beta-tag-other', 'SKILL.md'), '# Other');
    await fse.ensureDir(path.join(repoPath, 'skills', 'pm', 'frontend-only'));
    await fse.writeFile(path.join(repoPath, 'skills', 'pm', 'frontend-only', 'SKILL.md'), '# Frontend');
    await fse.writeFile(path.join(repoPath, 'tags.yaml'), [
      'skills:',
      '  beta-tag-wanted: [wanted]',
      '  beta-tag-other: [other]',
      '',
    ].join('\n'));

    vi.mocked(loadLocalConfigForScope).mockResolvedValue({
      repo: { localPath: repoPath, remote: 'https://git.woa.com/test/repo.git' },
      username: 'testuser',
      updatePolicy: 'auto',
      primaryRole: 'hai',
      additionalRoles: [],
      resourceProfileVersion: 1,
      scope: 'user',
      subscribedTags: ['wanted'],
    });
    const { log } = await import('@teamai/shared/log');
    vi.mocked(log.dim).mockClear();

    await pull({ force: true });

    const detailOutput = vi.mocked(log.dim).mock.calls.flat().join('\n');
    expect(detailOutput).toContain('backend-only');
    expect(detailOutput).toContain('beta-tag-wanted');
    expect(detailOutput).not.toContain('beta-tag-other');
    expect(detailOutput).not.toContain('frontend-only');
    expect(await fse.pathExists(path.join(homeDir, '.claude/skills', 'backend-only', 'SKILL.md'))).toBe(true);
    expect(await fse.pathExists(path.join(homeDir, '.claude/skills', 'beta-tag-wanted', 'SKILL.md'))).toBe(true);
    expect(await fse.pathExists(path.join(homeDir, '.claude/skills', 'beta-tag-other'))).toBe(false);
    expect(await fse.pathExists(path.join(homeDir, '.claude/skills', 'frontend-only'))).toBe(false);
  });

  it('removes a cross-role tagged skill after its subscription is cleared', async () => {
    await fse.ensureDir(path.join(repoPath, 'skills', 'pm', 'beta-tag-wanted'));
    await fse.writeFile(path.join(repoPath, 'skills', 'pm', 'beta-tag-wanted', 'SKILL.md'), '# Wanted');
    await fse.writeFile(path.join(repoPath, 'tags.yaml'), [
      'skills:',
      '  beta-tag-wanted: [wanted]',
      '',
    ].join('\n'));
    await fse.ensureDir(path.join(homeDir, '.claude/skills', 'beta-tag-wanted'));
    // Byte-identical to the team-repo source so the data-safety gate allows cleanup.
    await fse.writeFile(path.join(homeDir, '.claude/skills', 'beta-tag-wanted', 'SKILL.md'), '# Wanted');

    await pull({ force: true });

    expect(await fse.pathExists(path.join(homeDir, '.claude/skills', 'beta-tag-wanted'))).toBe(false);
  });

  it('removes stale skills from namespaces that are no longer active (unmodified copy)', async () => {
    // Deployed copy is byte-identical to the team-repo source → safe to delete.
    await fse.ensureDir(path.join(homeDir, '.claude/skills', 'pm-skill'));
    await fse.writeFile(path.join(homeDir, '.claude/skills', 'pm-skill', 'SKILL.md'), '# PM');
    await fse.ensureDir(path.join(repoPath, 'skills', 'pm', 'pm-skill'));
    await fse.writeFile(path.join(repoPath, 'skills', 'pm', 'pm-skill', 'SKILL.md'), '# PM');
    const teamConfig = (await loadTeamConfig(repoPath, null))!;
    const localConfig = {
      repo: { localPath: repoPath, remote: 'https://git.woa.com/test/repo.git' },
      username: 'testuser',
      updatePolicy: 'auto' as const,
      primaryRole: 'hai',
      additionalRoles: [],
      resourceProfileVersion: 1,
      scope: 'user' as const,
    };

    await cleanupInactiveNamespaceSkills(
      await teamConfig,
      await localConfig,
      new Set(['shared-skill', 'hai-skill']),
      new Set(['pm-skill']),
      new Map([['pm-skill', path.join(repoPath, 'skills', 'pm', 'pm-skill')]]),
    );

    expect(await fse.pathExists(path.join(homeDir, '.claude/skills', 'pm-skill'))).toBe(false);
  });

  it('KEEPS a stale skill with local edits instead of deleting (data-loss guard, PR #444)', async () => {
    // Deployed copy has a modified SKILL.md + an unpushed file → must NOT delete.
    await fse.ensureDir(path.join(homeDir, '.claude/skills', 'pm-skill'));
    await fse.writeFile(path.join(homeDir, '.claude/skills', 'pm-skill', 'SKILL.md'), '# PM edited locally');
    await fse.writeFile(path.join(homeDir, '.claude/skills', 'pm-skill', 'unpublished.py'), 'print("wip")');
    await fse.ensureDir(path.join(repoPath, 'skills', 'pm', 'pm-skill'));
    await fse.writeFile(path.join(repoPath, 'skills', 'pm', 'pm-skill', 'SKILL.md'), '# PM');
    const teamConfig = (await loadTeamConfig(repoPath, null))!;
    const localConfig = {
      repo: { localPath: repoPath, remote: 'https://git.woa.com/test/repo.git' },
      username: 'testuser', updatePolicy: 'auto' as const,
      primaryRole: 'hai', additionalRoles: [], resourceProfileVersion: 1, scope: 'user' as const,
    };

    await cleanupInactiveNamespaceSkills(
      await teamConfig, await localConfig,
      new Set(['shared-skill', 'hai-skill']),
      new Set(['pm-skill']),
      new Map([['pm-skill', path.join(repoPath, 'skills', 'pm', 'pm-skill')]]),
    );

    // Skill dir AND the unpushed file survive.
    expect(await fse.pathExists(path.join(homeDir, '.claude/skills', 'pm-skill', 'unpublished.py'))).toBe(true);
    expect(await fse.readFile(path.join(homeDir, '.claude/skills', 'pm-skill', 'SKILL.md'), 'utf-8')).toBe('# PM edited locally');
  });

  it('KEEPS a stale skill when its team-repo source is gone (cannot verify → no delete)', async () => {
    await fse.ensureDir(path.join(homeDir, '.claude/skills', 'orphan-skill'));
    await fse.writeFile(path.join(homeDir, '.claude/skills', 'orphan-skill', 'SKILL.md'), '# orphan');
    const teamConfig = (await loadTeamConfig(repoPath, null))!;
    const localConfig = {
      repo: { localPath: repoPath, remote: 'https://git.woa.com/test/repo.git' },
      username: 'testuser', updatePolicy: 'auto' as const,
      primaryRole: 'hai', additionalRoles: [], resourceProfileVersion: 1, scope: 'user' as const,
    };

    await cleanupInactiveNamespaceSkills(
      await teamConfig, await localConfig,
      new Set(['shared-skill', 'hai-skill']),
      new Set(['orphan-skill']),
      new Map(), // no source recorded
    );

    expect(await fse.pathExists(path.join(homeDir, '.claude/skills', 'orphan-skill'))).toBe(true);
  });

  it('KEEPS a stale skill that contains a local .git dir even if its files match (stash/history guard, PR #444)', async () => {
    // Deployed working tree is byte-identical to source, BUT the skill dir holds a
    // local git repo — its .git may carry stashes / unpushed commits that a file
    // compare (which skips .git) cannot see. Must NOT delete.
    await fse.ensureDir(path.join(homeDir, '.claude/skills', 'vcs-skill'));
    await fse.writeFile(path.join(homeDir, '.claude/skills', 'vcs-skill', 'SKILL.md'), '# VCS');
    await fse.ensureDir(path.join(homeDir, '.claude/skills', 'vcs-skill', '.git'));
    await fse.writeFile(path.join(homeDir, '.claude/skills', 'vcs-skill', '.git', 'HEAD'), 'ref: refs/heads/main\n');
    await fse.ensureDir(path.join(repoPath, 'skills', 'pm', 'vcs-skill'));
    await fse.writeFile(path.join(repoPath, 'skills', 'pm', 'vcs-skill', 'SKILL.md'), '# VCS');
    const teamConfig = (await loadTeamConfig(repoPath, null))!;
    const localConfig = {
      repo: { localPath: repoPath, remote: 'https://git.woa.com/test/repo.git' },
      username: 'testuser', updatePolicy: 'auto' as const,
      primaryRole: 'hai', additionalRoles: [], resourceProfileVersion: 1, scope: 'user' as const,
    };

    await cleanupInactiveNamespaceSkills(
      await teamConfig, await localConfig,
      new Set(['shared-skill', 'hai-skill']),
      new Set(['vcs-skill']),
      new Map([['vcs-skill', path.join(repoPath, 'skills', 'pm', 'vcs-skill')]]),
    );

    // Skill dir AND its .git survive.
    expect(await fse.pathExists(path.join(homeDir, '.claude/skills', 'vcs-skill', '.git', 'HEAD'))).toBe(true);
  });

  it('KEEPS a stale skill with a NESTED git repo (scripts/.git), files matching (PR #444)', async () => {
    // The git repo is in a subdirectory, not the skill root. dirContentEqual skips
    // every .git at any depth, so only a recursive VCS scan catches this.
    const sk = path.join(homeDir, '.claude/skills', 'nested-vcs');
    await fse.ensureDir(path.join(sk, 'scripts'));
    await fse.writeFile(path.join(sk, 'SKILL.md'), '# Nested');
    await fse.writeFile(path.join(sk, 'scripts', 'runner.py'), 'print("run")');
    await fse.ensureDir(path.join(sk, 'scripts', '.git'));
    await fse.writeFile(path.join(sk, 'scripts', '.git', 'HEAD'), 'ref: refs/heads/main\n');
    // Source has the same working-tree files (the nested .git is invisible to compare).
    const src = path.join(repoPath, 'skills', 'pm', 'nested-vcs');
    await fse.ensureDir(path.join(src, 'scripts'));
    await fse.writeFile(path.join(src, 'SKILL.md'), '# Nested');
    await fse.writeFile(path.join(src, 'scripts', 'runner.py'), 'print("run")');
    const teamConfig = (await loadTeamConfig(repoPath, null))!;
    const localConfig = {
      repo: { localPath: repoPath, remote: 'https://git.woa.com/test/repo.git' },
      username: 'testuser', updatePolicy: 'auto' as const,
      primaryRole: 'hai', additionalRoles: [], resourceProfileVersion: 1, scope: 'user' as const,
    };

    await cleanupInactiveNamespaceSkills(
      await teamConfig, await localConfig,
      new Set(['shared-skill', 'hai-skill']),
      new Set(['nested-vcs']),
      new Map([['nested-vcs', src]]),
    );

    // Nested .git (and the whole skill) survives.
    expect(await fse.pathExists(path.join(sk, 'scripts', '.git', 'HEAD'))).toBe(true);
  });

  it('gracefully degrades when the roles manifest is absent', async () => {
    const { loadRolesManifest, RolesManifestNotFoundError } = await import('../roles.js');
    vi.mocked(loadRolesManifest).mockRejectedValueOnce(
      new RolesManifestNotFoundError('/repo/manifest/roles.yaml'),
    );

    await pull({});

    const { log } = await import('@teamai/shared/log');
    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('Roles manifest not found'));
  });

  it('fails the scope instead of delivering everything when the roles manifest is malformed', async () => {
    // A manifest that exists but does not parse cannot degrade to "no filter":
    // that hands out exactly the namespaces it was written to gate.
    const { loadRolesManifest } = await import('../roles.js');
    vi.mocked(loadRolesManifest).mockRejectedValueOnce(
      new Error("Invalid roles manifest: roles.0.resources.skills.0: resource namespace must be a single path segment"),
    );

    await pull({});

    // pull logs the manifest error and returns before any resource is written,
    // which is what an invalid projects manifest already does.
    const { log } = await import('@teamai/shared/log');
    expect(log.error).toHaveBeenCalledWith(expect.stringContaining('Invalid roles manifest'));
  });

  it('reports a collision when the same skill exists in multiple active namespaces', async () => {
    await fse.ensureDir(path.join(repoPath, 'skills', 'common', 'shared-skill'));
    await fse.writeFile(path.join(repoPath, 'skills', 'common', 'shared-skill', 'SKILL.md'), '# Common');
    await fse.ensureDir(path.join(repoPath, 'skills', 'hai', 'shared-skill'));
    await fse.writeFile(path.join(repoPath, 'skills', 'hai', 'shared-skill', 'SKILL.md'), '# HAI');

    const localConfig: LocalConfig = {
      repo: { localPath: repoPath, remote: 'https://git.woa.com/test/repo.git' },
      username: 'testuser',
      updatePolicy: 'auto',
      primaryRole: 'hai',
      additionalRoles: [],
      resourceProfileVersion: 1,
      scope: 'user',
    };
    const { describeDeliveryConflict, scanRoleAwareSkills } = await import('../resources/desired.js');

    // pull stops skills for the run on this (#707); the other types still sync.
    const result = await scanRoleAwareSkills(
      localConfig,
      { knowledge: ['common', 'hai'], skills: ['common', 'hai'], learnings: [], agents: [] },
    );
    expect(result.kind === 'conflict' ? describeDeliveryConflict(result) : '').toMatch(/Duplicate skill "shared-skill"/);
  });

  it('cleans up stale skills after role change (full pull cycle)', async () => {
    // Setup: create skills in all namespaces. Real team skills carry complete
    // frontmatter, so ensureSkillFrontmatter is idempotent on deploy and the
    // deployed copy compares equal to its source (needed for safe cleanup).
    await fse.ensureDir(path.join(repoPath, 'skills', 'common', 'shared-skill'));
    await fse.writeFile(path.join(repoPath, 'skills', 'common', 'shared-skill', 'SKILL.md'), '---\nname: shared-skill\ndescription: shared\n---\n# Shared');
    await fse.ensureDir(path.join(repoPath, 'skills', 'hai', 'hai-only'));
    await fse.writeFile(path.join(repoPath, 'skills', 'hai', 'hai-only', 'SKILL.md'), '---\nname: hai-only\ndescription: hai\n---\n# HAI Only');
    await fse.ensureDir(path.join(repoPath, 'skills', 'pm', 'pm-only'));
    await fse.writeFile(path.join(repoPath, 'skills', 'pm', 'pm-only', 'SKILL.md'), '---\nname: pm-only\ndescription: pm\n---\n# PM Only');

    // Step 1: Pull as hai role — should get common + hai skills
    await pull({});

    expect(await fse.pathExists(path.join(homeDir, '.claude/skills', 'shared-skill', 'SKILL.md'))).toBe(true);
    expect(await fse.pathExists(path.join(homeDir, '.claude/skills', 'hai-only', 'SKILL.md'))).toBe(true);
    expect(await fse.pathExists(path.join(homeDir, '.claude/skills', 'pm-only'))).toBe(false);

    // Step 2: Switch to pm role (simulate what `roles set pm` does)
    const pmConfig: LocalConfig = {
      repo: { localPath: repoPath, remote: 'https://git.woa.com/test/repo.git' },
      username: 'testuser',
      updatePolicy: 'auto',
      primaryRole: 'pm',
      additionalRoles: [],
      resourceProfileVersion: 1,
      scope: 'user',
    };
    vi.mocked(loadLocalConfigForScope).mockResolvedValue(pmConfig);

    // Step 3: Pull as pm role — should get common + pm, remove hai-only
    await pull({});

    expect(await fse.pathExists(path.join(homeDir, '.claude/skills', 'shared-skill', 'SKILL.md'))).toBe(true);
    expect(await fse.pathExists(path.join(homeDir, '.claude/skills', 'pm-only', 'SKILL.md'))).toBe(true);
    // hai-only should be cleaned up
    expect(await fse.pathExists(path.join(homeDir, '.claude/skills', 'hai-only'))).toBe(false);
  });
});
