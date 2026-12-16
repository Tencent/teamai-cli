import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadCommandTable } from '../../scripts/command-table.js';

let sandbox: string;
let repo: string;
let votesDir: string;
let learningsDir: string;
let outsideDir: string;

vi.mock('../migrate.js', () => ({
  maybeMigrate: vi.fn(async () => undefined),
  queueKeptInCheckout: vi.fn(async () => null),
}));

vi.mock('../config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../config.js')>()),
  autoDetectInit: vi.fn(async () => ({
    localConfig: { repo: { localPath: repo, remote: 'owner/repo' }, username: 'dev' },
    teamConfig: { team: 'demo', repo: 'owner/repo' },
  })),
}));

vi.mock('../maintenance/paths.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../maintenance/paths.js')>()),
  resolveMaintenancePaths: vi.fn(async () => ({
    repoPath: repo,
    votesDir,
    learningsWriteDir: learningsDir,
    learningsReadDirs: [learningsDir],
  })),
}));

/** Snapshot every entry (files + contents, dirs, symlinks) under `root` to assert zero changes. */
function snapshotTree(root: string): Record<string, string> {
  const entries: Record<string, string> = {};

  function walk(dir: string): void {
    for (const dirent of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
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

async function runCli(args: string[]): Promise<{ stdout: string }> {
  const chunks: string[] = [];
  const spy = vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: string | Uint8Array) => {
    chunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf-8'));

    return true;
  }) as typeof process.stdout.write);

  try {
    const program = await loadCommandTable();
    await program.parseAsync(['node', 'teamai', ...args]);

    return { stdout: chunks.join('') };
  } finally {
    spy.mockRestore();
  }
}

beforeEach(() => {
  vi.stubEnv('TEAMAI_COMMAND_TABLE_ONLY', '1');
  sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'teamai-draft-cli-'));
  repo = path.join(sandbox, 'repo');
  votesDir = path.join(sandbox, 'votes');
  learningsDir = path.join(sandbox, 'learnings');
  outsideDir = path.join(sandbox, 'outside');

  fs.mkdirSync(path.join(repo, 'docs'), { recursive: true });
  fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
  fs.mkdirSync(votesDir, { recursive: true });
  fs.mkdirSync(learningsDir, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });

  fs.writeFileSync(path.join(repo, 'docs', 'guide.md'), '# Original guide\n');
  fs.writeFileSync(path.join(repo, 'README.md'), '# Repo readme\n');
  fs.writeFileSync(path.join(repo, '.git', 'config'), '[core]\n');
  fs.writeFileSync(path.join(outsideDir, 'secret.md'), 'TOP_SECRET\n');
  fs.symlinkSync(outsideDir, path.join(repo, 'docs', 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
  vi.clearAllMocks();
  fs.rmSync(sandbox, { recursive: true, force: true });
});

describe('CLI entry points: recall maintenance draft-context and write-draft containment', () => {
  it('allows valid knowledge paths through draft-context and write-draft', async () => {
    const guidePath = path.join(repo, 'docs', 'guide.md');

    const ctxResult = await runCli(['recall', 'maintenance', 'draft-context', '--path', guidePath, '--doc-id', 'guide']);
    expect(JSON.parse(ctxResult.stdout)).toEqual({ content: '# Original guide\n', related: '' });

    const writeResult = await runCli(['recall', 'maintenance', 'write-draft', '--path', guidePath, '--draft', '# Updated guide\n']);
    expect(JSON.parse(writeResult.stdout)).toEqual({ draft: `${guidePath}.draft.md` });
    expect(fs.readFileSync(`${guidePath}.draft.md`, 'utf-8')).toBe('# Updated guide\n');
  });

  it('rejects paths outside knowledge roots in draft-context without writing to stdout', async () => {
    const rejectedCases = [
      { label: 'outside repo', target: path.join(outsideDir, 'secret.md'), docId: 'secret' },
      { label: '.git/config', target: path.join(repo, '.git', 'config'), docId: 'config' },
      { label: 'traversal out of docs/', target: path.join(repo, 'docs', '..', 'README.md'), docId: 'README' },
      { label: 'escaping symlink inside docs/', target: path.join(repo, 'docs', 'linked', 'secret.md'), docId: 'linked/secret' },
    ];

    for (const testCase of rejectedCases) {
      const stdoutChunks: string[] = [];
      const spy = vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: string | Uint8Array) => {
        stdoutChunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf-8'));

        return true;
      }) as typeof process.stdout.write);

      try {
        const program = await loadCommandTable();
        await expect(
          program.parseAsync(['node', 'teamai', 'recall', 'maintenance', 'draft-context', '--path', testCase.target, '--doc-id', testCase.docId]),
          testCase.label,
        ).rejects.toThrow(/outside|containment|traversal/i);
        expect(stdoutChunks.join('')).toBe('');
      } finally {
        spy.mockRestore();
      }
    }
  });

  it('rejects paths outside knowledge roots in write-draft and leaves the checkout unchanged', async () => {
    const beforeRepo = snapshotTree(repo);
    const beforeOutside = snapshotTree(outsideDir);

    const rejectedTargets = [
      path.join(outsideDir, 'secret.md'),
      path.join(repo, '.git', 'config'),
      path.join(repo, 'docs', '..', 'README.md'),
      path.join(repo, 'docs'),
      path.join(repo, 'docs', 'linked', 'secret.md'),
    ];

    for (const target of rejectedTargets) {
      const stdoutChunks: string[] = [];
      const spy = vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: string | Uint8Array) => {
        stdoutChunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf-8'));

        return true;
      }) as typeof process.stdout.write);

      try {
        const program = await loadCommandTable();
        await expect(
          program.parseAsync(['node', 'teamai', 'recall', 'maintenance', 'write-draft', '--path', target, '--draft', 'pwned']),
          target,
        ).rejects.toThrow(/outside|containment|traversal/i);
        expect(stdoutChunks.join('')).toBe('');
      } finally {
        spy.mockRestore();
      }
    }

    expect(snapshotTree(repo)).toEqual(beforeRepo);
    expect(snapshotTree(outsideDir)).toEqual(beforeOutside);
  });
});
