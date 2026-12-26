import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import YAML from 'yaml';
import { loadTeamConfig } from '../config.js';
import { createProjectToolRoots, seedProjectAgentRoot } from '../project-agent-root.js';

vi.mock('../config.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../config.js')>();
  return { ...actual, loadTeamConfig: vi.fn(actual.loadTeamConfig) };
});

let tmpDir: string;

function writeProjectConfig(opts: {
  projectRoot?: string;
  enabledAgents?: string[];
  disabledAgents?: string[];
  teamYaml?: string;
}): string {
  const projectRoot = opts.projectRoot ?? tmpDir;
  const teamaiDir = path.join(projectRoot, '.teamai');
  const repoPath = path.join(teamaiDir, 'team-repo');
  fs.mkdirSync(repoPath, { recursive: true });
  fs.writeFileSync(
    path.join(teamaiDir, 'config.yaml'),
    YAML.stringify({
      repo: { localPath: repoPath, remote: 'https://example.com/team.git' },
      username: 'ci',
      scope: 'project',
      projectRoot,
      ...(opts.enabledAgents ? { enabledAgents: opts.enabledAgents } : {}),
      ...(opts.disabledAgents ? { disabledAgents: opts.disabledAgents } : {}),
    }),
  );
  if (opts.teamYaml !== undefined) {
    fs.writeFileSync(path.join(repoPath, 'teamai.yaml'), opts.teamYaml);
  }
  return projectRoot;
}

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'teamai-seed-agent-'));
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('seedProjectAgentRoot', () => {
  it('creates the current tool root under a project-scope cwd', async () => {
    const projectRoot = writeProjectConfig({});
    expect(fs.existsSync(path.join(projectRoot, '.claude'))).toBe(false);

    await seedProjectAgentRoot('claude', projectRoot);

    expect(fs.existsSync(path.join(projectRoot, '.claude'))).toBe(true);
    expect(fs.existsSync(path.join(projectRoot, '.cursor'))).toBe(false);
    expect(fs.existsSync(path.join(projectRoot, '.codebuddy'))).toBe(false);
  });

  it('creates only the requested tool root (cursor, not claude)', async () => {
    const projectRoot = writeProjectConfig({});
    await seedProjectAgentRoot('cursor', projectRoot);
    expect(fs.existsSync(path.join(projectRoot, '.cursor'))).toBe(true);
    expect(fs.existsSync(path.join(projectRoot, '.claude'))).toBe(false);
  });

  it('creates .codebuddy when the hook tool is codebuddy', async () => {
    const projectRoot = writeProjectConfig({});
    await seedProjectAgentRoot('codebuddy', projectRoot);
    expect(fs.existsSync(path.join(projectRoot, '.codebuddy'))).toBe(true);
    expect(fs.existsSync(path.join(projectRoot, '.claude'))).toBe(false);
  });

  it('does nothing when cwd has no project-scope config', async () => {
    await seedProjectAgentRoot('claude', tmpDir);
    expect(fs.existsSync(path.join(tmpDir, '.claude'))).toBe(false);
  });

  it('does nothing for user-scope config in cwd', async () => {
    const teamaiDir = path.join(tmpDir, '.teamai');
    fs.mkdirSync(teamaiDir, { recursive: true });
    fs.writeFileSync(
      path.join(teamaiDir, 'config.yaml'),
      YAML.stringify({
        repo: { localPath: teamaiDir, remote: 'https://example.com/team.git' },
        username: 'ci',
        scope: 'user',
      }),
    );
    await seedProjectAgentRoot('claude', tmpDir);
    expect(fs.existsSync(path.join(tmpDir, '.claude'))).toBe(false);
  });

  it('does not create a disabled agent root', async () => {
    const projectRoot = writeProjectConfig({ disabledAgents: ['claude'] });
    await seedProjectAgentRoot('claude', projectRoot);
    expect(fs.existsSync(path.join(projectRoot, '.claude'))).toBe(false);
  });

  it('does not create a tool missing from enabledAgents', async () => {
    const projectRoot = writeProjectConfig({ enabledAgents: ['cursor'] });
    await seedProjectAgentRoot('claude', projectRoot);
    expect(fs.existsSync(path.join(projectRoot, '.claude'))).toBe(false);
    await seedProjectAgentRoot('cursor', projectRoot);
    expect(fs.existsSync(path.join(projectRoot, '.cursor'))).toBe(true);
  });

  it('does not create an unknown tool root', async () => {
    const projectRoot = writeProjectConfig({});
    await seedProjectAgentRoot('not-a-tool', projectRoot);
    expect(fs.readdirSync(projectRoot).filter((name) => name.startsWith('.'))).toEqual(['.teamai']);
  });

  it('does not create the root of a known agent pull does not deliver to', async () => {
    const projectRoot = writeProjectConfig({});
    await seedProjectAgentRoot('gemini', projectRoot);
    expect(dotEntries(projectRoot)).toEqual(['.teamai']);
  });

  it('is idempotent when the agent root already exists', async () => {
    const projectRoot = writeProjectConfig({});
    fs.mkdirSync(path.join(projectRoot, '.claude'));
    await seedProjectAgentRoot('claude', projectRoot);
    expect(fs.existsSync(path.join(projectRoot, '.claude'))).toBe(true);
  });

  it('uses teamai.yaml toolPaths when they override the default root', async () => {
    const projectRoot = writeProjectConfig({
      teamYaml: [
        'team: t',
        'repo: https://example.com/team.git',
        'toolPaths:',
        '  claude:',
        '    skills: .claude-custom/skills',
      ].join('\n'),
    });
    await seedProjectAgentRoot('claude', projectRoot);
    expect(fs.existsSync(path.join(projectRoot, '.claude-custom'))).toBe(true);
    expect(fs.existsSync(path.join(projectRoot, '.claude'))).toBe(false);
  });
});

function dotEntries(dir: string): string[] {
  return fs.readdirSync(dir).filter((name) => name.startsWith('.')).sort();
}

describe('createProjectToolRoots', () => {
  it('creates the root of every tool in enabledAgents and nothing else', async () => {
    const projectRoot = writeProjectConfig({ enabledAgents: ['claude', 'codex'] });

    await createProjectToolRoots({ cwd: projectRoot });

    expect(dotEntries(projectRoot)).toEqual(['.claude', '.codex', '.teamai']);
  });

  // gemini and windsurf are known for `teamai skill list`, but pull writes to neither unless teamai.yaml gives it toolPaths.
  it('creates no root for a known agent pull does not deliver to', async () => {
    const projectRoot = writeProjectConfig({ enabledAgents: ['claude', 'gemini', 'windsurf'] });

    await createProjectToolRoots({ cwd: projectRoot });

    expect(dotEntries(projectRoot)).toEqual(['.claude', '.teamai']);
  });

  it('creates the root of a known agent once teamai.yaml gives it toolPaths', async () => {
    const projectRoot = writeProjectConfig({
      enabledAgents: ['gemini'],
      teamYaml: ['team: t', 'repo: https://example.com/team.git', 'toolPaths:', '  gemini:', '    skills: .gemini/skills'].join('\n'),
    });

    await createProjectToolRoots({ cwd: projectRoot });

    expect(dotEntries(projectRoot)).toEqual(['.gemini', '.teamai']);
  });

  // An instance with a command of its own keeps its project paths in its home, which the install gate then reads.
  it('creates the nested home of an instance with its own command, the root its gate reads', async () => {
    const projectRoot = writeProjectConfig({ enabledAgents: ['acme-codex'], teamYaml: 'team: t\nrepo: https://example.com/team.git\n' });
    const tools = path.join(projectRoot, '.teamai', 'team-repo', 'tools');
    fs.mkdirSync(tools, { recursive: true });
    fs.writeFileSync(path.join(tools, 'acme-codex.yaml'), 'schemaVersion: v1alpha1\nname: acme-codex\nextends: codex\ncommand: acme-codex\nhome: { dir: work/.acme-codex }\n');

    await createProjectToolRoots({ cwd: projectRoot });

    expect([fs.existsSync(path.join(projectRoot, 'work', '.acme-codex')), dotEntries(projectRoot)]).toEqual([true, ['.teamai']]);
  });

  it('does not create the checkout again when it is removed before its roots are', async () => {
    const projectRoot = writeProjectConfig({ projectRoot: path.join(tmpDir, 'wt'), enabledAgents: ['claude'] });
    const { loadTeamConfig: read } = await vi.importActual<typeof import('../config.js')>('../config.js');
    vi.mocked(loadTeamConfig).mockImplementationOnce(async (...args) => {
      const team = await read(...args);
      fs.rmSync(projectRoot, { recursive: true, force: true });
      return team;
    });

    await createProjectToolRoots({ cwd: projectRoot });

    expect(fs.existsSync(projectRoot)).toBe(false);
  });

  describe('in a linked worktree with empty enabledAgents', () => {
    function runGit(cwd: string, ...args: string[]): void {
      execFileSync('git', args, { cwd, stdio: 'pipe' });
    }

    function linkedWorktree(mainRoots: string[], config: { disabledAgents?: string[] } = {}): string {
      const base = fs.realpathSync.native(tmpDir);
      const main = path.join(base, 'main');
      fs.mkdirSync(main);
      runGit(main, 'init', '-q');
      runGit(main, 'config', 'user.email', 'test@example.com');
      runGit(main, 'config', 'user.name', 'Test');
      runGit(main, 'commit', '--allow-empty', '-q', '-m', 'init');
      for (const root of mainRoots) fs.mkdirSync(path.join(main, root), { recursive: true });

      const worktree = path.join(base, 'wt');
      runGit(main, 'worktree', 'add', '-q', worktree, 'HEAD');
      return writeProjectConfig({ projectRoot: worktree, ...config });
    }

    it('creates the tool roots the main checkout has', async () => {
      const worktree = linkedWorktree(['.claude', '.codex', '.github']);

      await createProjectToolRoots({ cwd: worktree });

      expect(dotEntries(worktree)).toEqual(['.claude', '.codex', '.git', '.teamai']);
    });

    it('skips a disabled tool even when the main checkout has its root', async () => {
      const worktree = linkedWorktree(['.claude', '.cursor'], { disabledAgents: ['cursor'] });

      await createProjectToolRoots({ cwd: worktree });

      expect(dotEntries(worktree)).toEqual(['.claude', '.git', '.teamai']);
    });
  });
});
