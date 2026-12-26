import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { push } from '../push.js';
import { log } from '@teamai/shared/log';

const mockAutoDetectInit = vi.fn();
const mockPullRepo = vi.fn();
const mockPushRepoBranch = vi.fn();
const mockCheckoutMaster = vi.fn();
const mockGenerateBranchName = vi.fn();
const mockLoadStateForScope = vi.fn();
const mockSaveStateForScope = vi.fn();
const mockLoadRolesManifest = vi.fn();
const mockGetHandler = vi.fn();
const mockPathExists = vi.fn();
const mockListDirs = vi.fn();
const mockResolveReal = vi.fn();

vi.mock('../utils/prompt.js', () => ({
  isInteractive: vi.fn(() => true),
  askQuestion: vi.fn(() => Promise.resolve('1')),
  askConfirmation: vi.fn(() => Promise.resolve(true)),
  askSelection: vi.fn((_prompt: string, itemCount: number, defaultAll?: boolean) => {
    if (defaultAll) return Promise.resolve(Array.from({ length: itemCount }, (__, i) => i));
    return Promise.resolve(null);
  }),
  parseSelection: vi.fn(),
  closePrompt: vi.fn(),
}));

vi.mock('../config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../config.js')>()),
  autoDetectInit: (...args: unknown[]) => mockAutoDetectInit(...args),
  loadStateForScope: (...args: unknown[]) => mockLoadStateForScope(...args),
  saveStateForScope: (...args: unknown[]) => mockSaveStateForScope(...args),
}));

vi.mock('../utils/git.js', () => ({
  createGit: vi.fn().mockReturnValue({
    status: vi.fn().mockResolvedValue({
      modified: [],
      not_added: [],
      created: [],
      conflicted: [],
      staged: [],
    }),
    merge: vi.fn(),
    stash: vi.fn(),
    reset: vi.fn(),
    clean: vi.fn(),
  }),
  pullRepo: (...args: unknown[]) => mockPullRepo(...args),
  pushRepoBranch: (...args: unknown[]) => mockPushRepoBranch(...args),
  checkoutMaster: (...args: unknown[]) => mockCheckoutMaster(...args),
  generateBranchName: (...args: unknown[]) => mockGenerateBranchName(...args),
  resetToCleanMaster: vi.fn(),
  // Without these the refresh throws inside push, which then treats the clone
  // as stale — and a stale clone may not place a new resource without --role.
  isDedicatedRepoRoot: vi.fn().mockResolvedValue(true),
  getDefaultBranch: vi.fn().mockResolvedValue('main'),
  getFileContentAtRev: vi.fn().mockResolvedValue(null),
  getHeadCommit: vi.fn().mockResolvedValue('base000'),
}));

vi.mock('../roles.js', async () => {
  const actual = await vi.importActual('../roles.js');
  return {
    ...actual,
    loadRolesManifest: (...args: unknown[]) => mockLoadRolesManifest(...args),
  };
});

vi.mock('../resources/index.js', () => ({
  getHandler: (...args: unknown[]) => mockGetHandler(...args),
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

vi.mock('../resources/skills.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../resources/skills.js')>(),
  scanTeamRepoNamespaces: vi.fn().mockResolvedValue([]),
}));

// The source records that exclude a copy from push, read as the scan reads them.
const mockSourcePushQuarantineNames = vi.fn<(localConfig: unknown) => Promise<Set<string>>>();
const mockSourcePathOwners = vi.fn<(manifest?: string) => Promise<Array<{ path: string; manifestPath?: string }>>>();
vi.mock('../source.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../source.js')>(),
  getSourcePushQuarantineNames: (...args: [unknown]) => mockSourcePushQuarantineNames(...args),
  getSourcePathOwners: (...args: [string?]) => mockSourcePathOwners(...args),
}));

vi.mock('../utils/fs.js', async () => {
  const actual = await vi.importActual('../utils/fs.js');
  return {
    ...actual,
    pathExists: (...args: unknown[]) => mockPathExists(...args),
    listDirs: (...args: unknown[]) => mockListDirs(...args),
  };
});

// The tests that model the team tree with mocks use fictional paths, read as given.
vi.mock('../utils/path-safety.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../utils/path-safety.js')>();
  return {
    ...actual,
    resolveReal: (p: string) => (mockResolveReal.getMockImplementation() ? mockResolveReal(p) : actual.resolveReal(p)),
  };
});

vi.mock('../providers/index.js', () => ({
  getProvider: vi.fn().mockReturnValue({
    parseRepoInput: vi.fn().mockReturnValue({ owner: 'test', repo: 'repo' }),
    createPullRequest: vi.fn().mockReturnValue('https://git.woa.com/mr/1'),
  }),
}));

// Isolation: push() takes a real ~/.teamai/.sync-lock. Parallel vitest workers
// sharing that path race and skip/error, so these tests mock the lock.
vi.mock('../update.js', () => ({
  acquireLock: vi.fn().mockResolvedValue(true),
  releaseLock: vi.fn().mockResolvedValue(undefined),
}));

/** A team repo on disk holding a skill folder at each of `skills` and an empty directory at each of `dirs`, under `skills/`. */
function teamRepoWith(skills: readonly string[], dirs: readonly string[] = []): string {
  const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'teamai-push-skill-repo-')));

  for (const skill of skills) {
    fs.mkdirSync(path.join(repo, 'skills', skill), { recursive: true });
    fs.writeFileSync(path.join(repo, 'skills', skill, 'SKILL.md'), `# ${path.basename(skill)}\n`);
  }

  for (const dir of dirs) fs.mkdirSync(path.join(repo, 'skills', dir), { recursive: true });

  return repo;
}

/** The directories `listDirs` gives under `repo`, read from disk; none elsewhere. */
function listRepoDirs(repo: string, dir: string): string[] {
  if (!dir.startsWith(repo) || !fs.existsSync(dir)) return [];

  return fs.readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name);
}

function makeLocalConfig(overrides: Record<string, unknown> = {}) {
  return {
    repo: { localPath: '/tmp/team-repo', remote: 'https://git.woa.com/test/repo.git' },
    username: 'testuser',
    updatePolicy: 'auto',
    primaryRole: 'hai',
    additionalRoles: [],
    resourceProfileVersion: 1,
    scope: 'user',
    ...overrides,
  };
}

function makeTeamConfig() {
  return {
    repo: 'https://git.woa.com/test/repo.git',
    provider: 'tgit',
    reviewers: [],
    sharing: { skills: {}, rules: { enforced: [] }, docs: { localDir: '~/.teamai/docs' }, env: { injectShellProfile: true } },
    toolPaths: {},
  };
}

function setupDefaultMocks() {
  mockPullRepo.mockResolvedValue('Already up to date.');
  mockPushRepoBranch.mockResolvedValue(true);
  mockCheckoutMaster.mockResolvedValue(undefined);
  mockGenerateBranchName.mockReturnValue('teamai/push/test/20260403-120000');
  mockLoadStateForScope.mockResolvedValue({
    lastPush: null,
    lastPull: null,
    lastPullRev: null,
    pushedRules: [],
    pushedSkills: [],
    pushedEnvVars: [],
    lastUpdateCheck: null,
    availableUpdate: null,
  });
  mockSaveStateForScope.mockResolvedValue(undefined);
  mockLoadRolesManifest.mockResolvedValue({
    version: 1,
    roles: [
      { id: 'hai', description: 'HyperAI', resources: { knowledge: ['common', 'hai'], skills: ['common', 'hai'], agents: [] } },
    ],
  });
  // Default: pathExists returns false (most paths don't exist)
  mockPathExists.mockResolvedValue(false);
  mockListDirs.mockResolvedValue([]);
  mockSourcePushQuarantineNames.mockResolvedValue(new Set());
  mockSourcePathOwners.mockResolvedValue([]);
  mockResolveReal.mockReset();
  // Default handler: no items from scan
  mockGetHandler.mockImplementation(() => ({
    scanLocalForPush: vi.fn().mockResolvedValue([]),
    pushItem: vi.fn(),
  }));
}

describe('push --skill flag', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setupDefaultMocks();
  });

  it('filters scan results to matching skill by sourcePath', async () => {
    const pushedItems: Array<Record<string, unknown>> = [];
    mockAutoDetectInit.mockResolvedValue({
      localConfig: makeLocalConfig(),
      teamConfig: makeTeamConfig(),
    });
    mockGetHandler.mockImplementation((type: string) => {
      if (type === 'skills') {
        return {
          scanLocalForPush: vi.fn().mockResolvedValue([
            { name: 'skill-a', type: 'skills', sourcePath: '/home/user/.claude/skills/skill-a', relativePath: 'skills/hai/skill-a', status: 'modified', namespace: 'hai' },
            { name: 'skill-b', type: 'skills', sourcePath: '/home/user/.claude/skills/skill-b', relativePath: 'skills/hai/skill-b', status: 'modified', namespace: 'hai' },
          ]),
          pushItem: vi.fn().mockImplementation(async (item: Record<string, unknown>) => {
            pushedItems.push(item);
          }),
        };
      }
      return { scanLocalForPush: vi.fn().mockResolvedValue([]), pushItem: vi.fn() };
    });

    await push({ all: true, skill: '/home/user/.claude/skills/skill-a' });

    expect(pushedItems).toHaveLength(1);
    expect(pushedItems[0].name).toBe('skill-a');
  });

  it('does not select another tool\'s skill by basename when the requested copy is outside the scan', async () => {
    const pushedItems: Array<Record<string, unknown>> = [];
    mockAutoDetectInit.mockResolvedValue({
      localConfig: makeLocalConfig(),
      teamConfig: makeTeamConfig(),
    });
    mockGetHandler.mockImplementation((type: string) => {
      if (type === 'skills') {
        return {
          scanLocalForPush: vi.fn().mockResolvedValue([
            { name: 'my-skill', type: 'skills', sourcePath: '/home/user/.claude/skills/my-skill', relativePath: 'skills/hai/my-skill', status: 'new' },
          ]),
          pushItem: vi.fn().mockImplementation(async (item: Record<string, unknown>) => {
            pushedItems.push(item);
          }),
        };
      }
      return { scanLocalForPush: vi.fn().mockResolvedValue([]), pushItem: vi.fn() };
    });

    mockPathExists.mockImplementation(async (p: string) => [
      '/some/other/path/my-skill',
      '/some/other/path/my-skill/SKILL.md',
    ].includes(String(p)));

    await push({ all: true, skill: '/some/other/path/my-skill' });

    expect(pushedItems).toHaveLength(1);
    expect(pushedItems[0].name).toBe('my-skill');
    expect(pushedItems[0].sourcePath).toBe('/some/other/path/my-skill');
  });

  it('force-constructs ResourceItem when skill path exists but not in scan results', async () => {
    const pushedItems: Array<Record<string, unknown>> = [];
    // The team repo is read from disk; the member's copy is modelled with mocks.
    const repo = teamRepoWith(['hai_dev/my-skill']);
    mockAutoDetectInit.mockResolvedValue({
      localConfig: makeLocalConfig({ repo: { localPath: repo, remote: 'https://git.woa.com/test/repo.git' } }),
      teamConfig: makeTeamConfig(),
    });
    // Scan returns nothing (skill not detected due to name collision)
    mockGetHandler.mockImplementation((type: string) => {
      if (type === 'skills') {
        return {
          scanLocalForPush: vi.fn().mockResolvedValue([]),
          pushItem: vi.fn().mockImplementation(async (item: Record<string, unknown>) => {
            pushedItems.push(item);
          }),
        };
      }
      return { scanLocalForPush: vi.fn().mockResolvedValue([]), pushItem: vi.fn() };
    });

    // The member's skill directory and its SKILL.md exist
    mockPathExists.mockImplementation(async (p: string) => {
      const pathStr = String(p);
      if (pathStr === '/home/user/.claude/skills/hai/my-skill') return true;
      if (pathStr === '/home/user/.claude/skills/hai/my-skill/SKILL.md') return true;
      return pathStr.startsWith(repo) && fs.existsSync(pathStr);
    });
    mockListDirs.mockImplementation(async (dir: string) => listRepoDirs(repo, String(dir)));
    mockResolveReal.mockImplementation((p: string) => p);
    // The role is given hai_dev: a copy teamai never delivered is tied by name
    // only to a skill this directory receives.
    mockLoadRolesManifest.mockResolvedValue({
      version: 1,
      roles: [{ id: 'hai', description: 'HyperAI', resources: { knowledge: ['hai'], skills: ['hai_dev'], agents: [] } }],
    });

    await push({ all: true, skill: '/home/user/.claude/skills/hai/my-skill' });

    expect(pushedItems).toHaveLength(1);
    expect(pushedItems[0].name).toBe('my-skill');
    expect(pushedItems[0].namespace).toBe('hai_dev');
    expect(pushedItems[0].status).toBe('modified');
    expect(pushedItems[0].relativePath).toBe('skills/hai_dev/my-skill');
    expect(pushedItems[0].sourcePath).toBe('/home/user/.claude/skills/hai/my-skill');
  });

  it('force-constructs new skill when not in team repo', async () => {
    const pushedItems: Array<Record<string, unknown>> = [];
    mockAutoDetectInit.mockResolvedValue({
      localConfig: makeLocalConfig(),
      teamConfig: makeTeamConfig(),
    });
    mockGetHandler.mockImplementation((type: string) => {
      if (type === 'skills') {
        return {
          scanLocalForPush: vi.fn().mockResolvedValue([]),
          pushItem: vi.fn().mockImplementation(async (item: Record<string, unknown>) => {
            pushedItems.push(item);
          }),
        };
      }
      return { scanLocalForPush: vi.fn().mockResolvedValue([]), pushItem: vi.fn() };
    });

    // Skill exists locally but NOT in team repo
    mockPathExists.mockImplementation(async (p: string) => {
      const pathStr = String(p);
      if (pathStr === '/home/user/.claude/skills/brand-new-skill') return true;
      if (pathStr === '/home/user/.claude/skills/brand-new-skill/SKILL.md') return true;
      if (pathStr === '/tmp/team-repo/skills') return true;
      // No matching skill in any namespace
      return false;
    });
    mockListDirs.mockImplementation(async (dir: string) => (String(dir) === '/tmp/team-repo/skills' ? ['hai_dev'] : []));
    mockResolveReal.mockImplementation((p: string) => p);

    await push({ all: true, skill: '/home/user/.claude/skills/brand-new-skill' });

    expect(pushedItems).toHaveLength(1);
    expect(pushedItems[0].name).toBe('brand-new-skill');
    expect(pushedItems[0].status).toBe('new');
    // New skills get assigned a namespace by the namespace resolution step (Step 4)
    // When primaryRole=hai with namespaces [common, hai], user selects "1" → common
    expect(pushedItems[0].namespace).toBe('common');
    expect(pushedItems[0].relativePath).toBe('skills/common/brand-new-skill');
  });

  it('detects modified status for flat layout skill in team repo', async () => {
    const pushedItems: Array<Record<string, unknown>> = [];
    // The team repo is read from disk; the member's copy is modelled with mocks.
    const repo = teamRepoWith(['flat-skill'], ['hai_dev']);
    mockAutoDetectInit.mockResolvedValue({
      localConfig: makeLocalConfig({ primaryRole: undefined, repo: { localPath: repo, remote: 'https://git.woa.com/test/repo.git' } }),
      teamConfig: makeTeamConfig(),
    });
    mockGetHandler.mockImplementation((type: string) => {
      if (type === 'skills') {
        return {
          scanLocalForPush: vi.fn().mockResolvedValue([]),
          pushItem: vi.fn().mockImplementation(async (item: Record<string, unknown>) => {
            pushedItems.push(item);
          }),
        };
      }
      return { scanLocalForPush: vi.fn().mockResolvedValue([]), pushItem: vi.fn() };
    });

    // Flat layout: the skill exists directly under skills/, in no namespace
    mockPathExists.mockImplementation(async (p: string) => {
      const pathStr = String(p);
      if (pathStr === '/home/user/.claude/skills/flat-skill') return true;
      if (pathStr === '/home/user/.claude/skills/flat-skill/SKILL.md') return true;
      return pathStr.startsWith(repo) && fs.existsSync(pathStr);
    });
    mockListDirs.mockImplementation(async (dir: string) => listRepoDirs(repo, String(dir)));
    mockResolveReal.mockImplementation((p: string) => p);

    await push({ all: true, skill: '/home/user/.claude/skills/flat-skill' });

    expect(pushedItems).toHaveLength(1);
    expect(pushedItems[0].name).toBe('flat-skill');
    expect(pushedItems[0].status).toBe('modified');
    expect(pushedItems[0].namespace).toBeUndefined();
    expect(pushedItems[0].relativePath).toBe('skills/flat-skill');
  });

  it('exits with error when skill path does not exist', async () => {
    mockAutoDetectInit.mockResolvedValue({
      localConfig: makeLocalConfig(),
      teamConfig: makeTeamConfig(),
    });
    mockGetHandler.mockImplementation(() => ({
      scanLocalForPush: vi.fn().mockResolvedValue([]),
      pushItem: vi.fn(),
    }));

    // Path does not exist
    mockPathExists.mockResolvedValue(false);

    const mockExit = vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('process.exit called');
    }) as never);

    await expect(push({ all: true, skill: '/nonexistent/skill' }))
      .rejects.toThrow('process.exit called');

    expect(mockPushRepoBranch).not.toHaveBeenCalled();
    mockExit.mockRestore();
  });

  it('exits with error when path exists but has no SKILL.md', async () => {
    mockAutoDetectInit.mockResolvedValue({
      localConfig: makeLocalConfig(),
      teamConfig: makeTeamConfig(),
    });
    mockGetHandler.mockImplementation(() => ({
      scanLocalForPush: vi.fn().mockResolvedValue([]),
      pushItem: vi.fn(),
    }));

    // Directory exists but no SKILL.md
    mockPathExists.mockImplementation(async (p: string) => {
      if (String(p) === '/home/user/.claude/skills/not-a-skill') return true;
      return false; // SKILL.md doesn't exist
    });

    const mockExit = vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('process.exit called');
    }) as never);

    await expect(push({ all: true, skill: '/home/user/.claude/skills/not-a-skill' }))
      .rejects.toThrow('process.exit called');

    expect(mockPushRepoBranch).not.toHaveBeenCalled();
    mockExit.mockRestore();
  });

  it('refuses push --skill of a generated workflow skill, and of the teamai stub', async () => {
    const pushItem = vi.fn();
    mockAutoDetectInit.mockResolvedValue({ localConfig: makeLocalConfig(), teamConfig: makeTeamConfig() });
    mockGetHandler.mockImplementation(() => ({ scanLocalForPush: vi.fn().mockResolvedValue([]), pushItem }));
    const skills = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'teamai-push-generated-')));
    const generated = path.join(skills, 'workflow-ship');
    const stub = path.join(skills, 'teamai');
    fs.mkdirSync(generated);
    fs.mkdirSync(stub);
    // Edited after pull wrote it: the digest no longer matches, and it is still never pushed.
    fs.writeFileSync(path.join(generated, 'SKILL.md'), `---\nname: workflow-ship\ndescription: Ship it.\nmetadata:\n  teamai-generated: workflow/ship sha256:${'0'.repeat(64)}\n---\nMine now.\n`);
    fs.writeFileSync(path.join(stub, 'SKILL.md'), '---\nname: teamai\ndescription: The stub.\n---\n');
    mockPathExists.mockImplementation(async (p: string) => fs.existsSync(p));
    try {
      for (const skill of [generated, stub]) {
        process.exitCode = undefined;
        await push({ all: true, skill });
        expect(process.exitCode).toBe(2);
      }
    } finally {
      process.exitCode = undefined;
      fs.rmSync(skills, { recursive: true, force: true });
    }
    expect(pushItem).not.toHaveBeenCalled();
    expect(mockPushRepoBranch).not.toHaveBeenCalled();
    expect(vi.mocked(log.error).mock.calls.map(([message]) => message)).toEqual([
      `${generated} was generated by teamai pull from workflow ship and is never pushed. Change the workflow instead; to keep your own copy, remove the teamai-generated metadata first.`,
      `${stub} is a skill the teamai CLI ships and is never pushed. Push your own skill under another name.`,
    ]);
  });

  it('refuses push --skill of a copy another source installation owns, as the scan does (#1880)', async () => {
    const pushItem = vi.fn();
    mockAutoDetectInit.mockResolvedValue({ localConfig: makeLocalConfig(), teamConfig: makeTeamConfig() });
    mockGetHandler.mockImplementation(() => ({ scanLocalForPush: vi.fn().mockResolvedValue([]), pushItem }));
    const skills = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'teamai-push-owned-')));
    const owned = path.join(skills, 'deploy-helper');
    fs.mkdirSync(owned);
    fs.writeFileSync(path.join(owned, 'SKILL.md'), '---\nname: deploy-helper\ndescription: d\n---\n');
    mockPathExists.mockImplementation(async (p: string) => fs.existsSync(p));
    mockSourcePathOwners.mockResolvedValue([{ path: owned, manifestPath: '/home/.teamai/sources/other/installations/x.json' }]);

    try {
      process.exitCode = undefined;
      await push({ all: true, skill: owned });
      expect(process.exitCode).toBe(2);
    } finally {
      process.exitCode = undefined;
      fs.rmSync(skills, { recursive: true, force: true });
    }

    expect(pushItem).not.toHaveBeenCalled();
    expect(mockPushRepoBranch).not.toHaveBeenCalled();
    expect(vi.mocked(log.error).mock.calls.map(([message]) => String(message))).toEqual([
      'Skill "deploy-helper" is owned by another source installation and is excluded from push. Ownership record: /home/.teamai/sources/other/installations/x.json',
    ]);
  });

  it('refuses push --skill of a copy holding a member\'s link, as the scan does (#1880)', async () => {
    const repo = teamRepoWith(['deploy-helper']);
    const skills = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'teamai-push-link-')));
    const copy = path.join(skills, 'deploy-helper');
    const dotfiles = path.join(skills, 'dotfiles.md');
    fs.mkdirSync(copy);
    fs.writeFileSync(dotfiles, '---\nname: deploy-helper\ndescription: d\n---\nv1\n');
    fs.symlinkSync(dotfiles, path.join(copy, 'SKILL.md'));

    const pushItem = vi.fn();
    mockAutoDetectInit.mockResolvedValue({
      localConfig: makeLocalConfig({ repo: { localPath: repo, remote: 'https://git.woa.com/test/repo.git' } }),
      teamConfig: makeTeamConfig(),
    });
    mockGetHandler.mockImplementation(() => ({ scanLocalForPush: vi.fn().mockResolvedValue([]), pushItem }));
    mockPathExists.mockImplementation(async (p: string) => fs.existsSync(p));
    mockListDirs.mockImplementation(async (dir: string) => listRepoDirs(repo, String(dir)));

    try {
      process.exitCode = undefined;
      await push({ all: true, skill: copy });
      expect(process.exitCode).toBe(2);
    } finally {
      process.exitCode = undefined;
      fs.rmSync(skills, { recursive: true, force: true });
    }

    expect(pushItem).not.toHaveBeenCalled();
    expect(mockPushRepoBranch).not.toHaveBeenCalled();
    expect(vi.mocked(log.error).mock.calls.map(([message]) => String(message))).toEqual([
      `Kept ${path.join(copy, 'SKILL.md')}: it is a link of yours, so teamai does not replace it. Remove the link to receive skills/deploy-helper from the team.`,
    ]);
  });

  it('expands ~ in skill path', async () => {
    const pushedItems: Array<Record<string, unknown>> = [];
    mockAutoDetectInit.mockResolvedValue({
      localConfig: makeLocalConfig(),
      teamConfig: makeTeamConfig(),
    });
    mockGetHandler.mockImplementation((type: string) => {
      if (type === 'skills') {
        return {
          scanLocalForPush: vi.fn().mockResolvedValue([]),
          pushItem: vi.fn().mockImplementation(async (item: Record<string, unknown>) => {
            pushedItems.push(item);
          }),
        };
      }
      return { scanLocalForPush: vi.fn().mockResolvedValue([]), pushItem: vi.fn() };
    });

    const nodeOs = await import('node:os');
    const homedir = nodeOs.homedir();

    // Mock filesystem for expanded path
    mockPathExists.mockImplementation(async (p: string) => {
      const pathStr = String(p);
      if (pathStr === `${homedir}/.claude/skills/tilde-skill`) return true;
      if (pathStr === `${homedir}/.claude/skills/tilde-skill/SKILL.md`) return true;
      if (pathStr === '/tmp/team-repo/skills') return false;
      return false;
    });

    await push({ all: true, skill: '~/.claude/skills/tilde-skill' });

    expect(pushedItems).toHaveLength(1);
    expect(pushedItems[0].name).toBe('tilde-skill');
    expect(pushedItems[0].sourcePath).toBe(`${homedir}/.claude/skills/tilde-skill`);
  });
});
