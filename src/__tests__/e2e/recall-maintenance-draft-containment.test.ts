import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..', '..', '..');
const CLI = path.join(ROOT, 'dist', 'index.js');

const GIT_ENV = {
  GIT_AUTHOR_NAME: 'TeamAI CI',
  GIT_AUTHOR_EMAIL: 'ci@teamai.test',
  GIT_COMMITTER_NAME: 'TeamAI CI',
  GIT_COMMITTER_EMAIL: 'ci@teamai.test',
  GIT_TERMINAL_PROMPT: '0',
};

function runCLI(args: string[], homeDir: string, cwd: string): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn('node', [CLI, ...args], {
      env: { ...process.env, ...GIT_ENV, FORCE_COLOR: '0', HOME: homeDir, USERPROFILE: homeDir },
      stdio: ['pipe', 'pipe', 'pipe'],
      cwd,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d: Buffer) => { stdout += d.toString(); });
    child.stderr.on('data', (d: Buffer) => { stderr += d.toString(); });
    child.stdin.end();
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

function git(args: string[], cwd: string): string {
  return execFileSync('git', args, { cwd, stdio: 'pipe', encoding: 'utf-8', env: { ...process.env, ...GIT_ENV } });
}

const fwd = (value: string): string => value.split(path.sep).join('/');

/** Snapshot every non-.git entry under `root` to confirm rejections leave the checkout unchanged. */
function snapshotCheckout(root: string): Record<string, string> {
  const entries: Record<string, string> = {};

  function walk(dir: string): void {
    for (const dirent of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (dir === root && dirent.name === '.git') continue;
      const full = path.join(dir, dirent.name);
      const rel = path.relative(root, full).split(path.sep).join('/');

      if (dirent.isSymbolicLink()) {
        entries[rel] = `symlink:${fs.readlinkSync(full)}`;
      } else if (dirent.isDirectory()) {
        entries[rel] = 'dir';
        walk(full);
      } else {
        entries[rel] = `file:${fs.readFileSync(full, 'utf-8')}`;
      }
    }
  }

  walk(root);

  return entries;
}

describe('CLI e2e: recall maintenance draft-context and write-draft enforce knowledge-directory containment', () => {
  let sandbox: string;
  let homeDir: string;
  let checkoutPath: string;
  let outsideDir: string;
  let outsideFile: string;

  beforeAll(() => {
    if (!fs.existsSync(CLI)) {
      throw new Error(`CLI binary not found at ${CLI}. Run "npm run build" first.`);
    }

    sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'teamai-draft-containment-e2e-'));
    homeDir = path.join(sandbox, 'home');
    const remote = path.join(sandbox, 'remote.git');
    checkoutPath = path.join(homeDir, '.teamai', 'team-repo');
    outsideDir = path.join(sandbox, 'outside');
    outsideFile = path.join(outsideDir, 'secret.md');
    const work = path.join(sandbox, 'work');

    fs.mkdirSync(path.join(homeDir, '.teamai'), { recursive: true });
    fs.mkdirSync(remote, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.writeFileSync(outsideFile, 'TOP_SECRET\n');

    git(['init', '-q', '--bare', '-b', 'main', remote], sandbox);

    fs.mkdirSync(work, { recursive: true });
    git(['init', '-q', '-b', 'main'], work);
    fs.writeFileSync(path.join(work, 'teamai.yaml'), [
      'team: tdraft', 'description: draft containment fixture', `repo: ${fwd(remote)}`,
      'provider: git', 'usageReport: false', '',
    ].join('\n'));
    fs.writeFileSync(path.join(work, 'README.md'), '# Repo readme\n');
    fs.mkdirSync(path.join(work, 'docs'), { recursive: true });
    fs.writeFileSync(path.join(work, 'docs', 'guide.md'), '# Original guide\n');
    git(['add', '-A'], work);
    git(['commit', '-qm', 'knowledge'], work);
    git(['remote', 'add', 'origin', remote], work);
    git(['push', '-q', 'origin', 'main'], work);

    git(['checkout', '-q', '--orphan', 'teamai-reports'], work);
    git(['rm', '-rq', '--cached', '.'], work);
    fs.rmSync(path.join(work, 'teamai.yaml'));
    fs.rmSync(path.join(work, 'README.md'));
    fs.rmSync(path.join(work, 'docs'), { recursive: true, force: true });
    fs.mkdirSync(path.join(work, 'votes'), { recursive: true });
    fs.writeFileSync(path.join(work, 'votes', 'alice.yaml'), 'version: 2\nvotes: {}\ndeltas: {}\n');
    git(['add', '-A'], work);
    git(['commit', '-qm', 'reports'], work);
    git(['push', '-q', 'origin', 'teamai-reports'], work);

    git(['checkout', '-q', '--orphan', 'teamai-learnings'], work);
    git(['rm', '-rq', '--cached', '.'], work);
    fs.rmSync(path.join(work, 'votes'), { recursive: true, force: true });
    fs.mkdirSync(path.join(work, 'learnings'), { recursive: true });
    fs.writeFileSync(
      path.join(work, 'learnings', 'lesson.md'),
      '---\ndocId: lesson\ncreated: 2026-06-01T00:00:00Z\nconfidence: 0.1\n---\n\n# lesson\n',
    );
    git(['add', '-A'], work);
    git(['commit', '-qm', 'learnings'], work);
    git(['push', '-q', 'origin', 'teamai-learnings'], work);

    git(['clone', '-q', remote, checkoutPath], sandbox);
    fs.writeFileSync(path.join(homeDir, '.teamai', 'config.yaml'), [
      'repo:', `  localPath: ${fwd(checkoutPath)}`, `  remote: ${fwd(remote)}`, '  kind: git',
      'username: alice', 'updatePolicy: auto', 'additionalRoles: []', 'scope: user', '',
    ].join('\n'));
  });

  afterAll(() => {
    fs.rmSync(sandbox, { recursive: true, force: true });
  });

  it('rejects paths outside knowledge roots in draft-context and write-draft while leaving the checkout unchanged', async () => {
    const beforeSnapshot = snapshotCheckout(checkoutPath);
    const beforeStatus = git(['status', '--porcelain'], checkoutPath);
    expect(beforeStatus).toBe('');

    const rejectedPaths = [
      outsideFile,
      path.join(checkoutPath, '.git', 'config'),
      path.join(checkoutPath, 'docs', '..', 'README.md'),
    ];

    for (const targetPath of rejectedPaths) {
      const ctx = await runCLI(
        ['recall', 'maintenance', 'draft-context', '--path', targetPath, '--doc-id', 'escape'],
        homeDir,
        sandbox,
      );
      expect(ctx.code).toBe(1);
      expect(ctx.stdout).toBe('');
      expect(ctx.stderr).toMatch(/outside|containment|traversal/i);

      const write = await runCLI(
        ['recall', 'maintenance', 'write-draft', '--path', targetPath, '--draft', 'pwned'],
        homeDir,
        sandbox,
      );
      expect(write.code).toBe(1);
      expect(write.stdout).toBe('');
      expect(write.stderr).toMatch(/outside|containment|traversal/i);
    }

    // Rejection must leave both the outside directory and the knowledge checkout untouched.
    expect(fs.existsSync(`${outsideFile}.draft.md`)).toBe(false);
    expect(snapshotCheckout(checkoutPath)).toEqual(beforeSnapshot);
    expect(git(['status', '--porcelain'], checkoutPath)).toBe('');

    // Positive control: a valid entry under docs/ works end-to-end through both verbs.
    const validPath = path.join(checkoutPath, 'docs', 'guide.md');
    const validCtx = await runCLI(
      ['recall', 'maintenance', 'draft-context', '--path', validPath, '--doc-id', 'guide'],
      homeDir,
      sandbox,
    );
    expect(validCtx.code).toBe(0);
    expect(JSON.parse(validCtx.stdout)).toEqual({ content: '# Original guide\n', related: '' });

    const validWrite = await runCLI(
      ['recall', 'maintenance', 'write-draft', '--path', validPath, '--draft', '# Updated guide\n'],
      homeDir,
      sandbox,
    );
    expect(validWrite.code).toBe(0);
    expect(JSON.parse(validWrite.stdout)).toEqual({ draft: `${validPath}.draft.md` });
    expect(fs.readFileSync(`${validPath}.draft.md`, 'utf-8')).toBe('# Updated guide\n');
  }, 120_000);

  it('rejects paths traversing an escaping symlink in draft-context and write-draft without modifying the checkout or target', async () => {
    const linkDir = path.join(checkoutPath, 'docs', 'linked');
    fs.symlinkSync(outsideDir, linkDir, process.platform === 'win32' ? 'junction' : 'dir');
    const escapedPath = path.join(linkDir, 'secret.md');
    const beforeSnapshot = snapshotCheckout(checkoutPath);

    try {
      const ctx = await runCLI(
        ['recall', 'maintenance', 'draft-context', '--path', escapedPath, '--doc-id', 'linked/secret'],
        homeDir,
        sandbox,
      );
      expect(ctx.code).toBe(1);
      expect(ctx.stdout).toBe('');
      expect(ctx.stderr).toMatch(/outside|containment|traversal/i);

      const write = await runCLI(
        ['recall', 'maintenance', 'write-draft', '--path', escapedPath, '--draft', 'pwned'],
        homeDir,
        sandbox,
      );
      expect(write.code).toBe(1);
      expect(write.stdout).toBe('');
      expect(write.stderr).toMatch(/outside|containment|traversal/i);

      expect(fs.existsSync(`${outsideFile}.draft.md`)).toBe(false);
      expect(snapshotCheckout(checkoutPath)).toEqual(beforeSnapshot);
    } finally {
      fs.rmSync(linkDir, { force: true });
    }
  }, 120_000);
});
