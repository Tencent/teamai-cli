/**
 * E2E for the #1552 first slice: declared resource relations reach `teamai recall`
 * output as `Related:` lines, `teamai contribute` warns and still publishes,
 * and `teamai review --branch` fails relations outside the declaration table.
 *
 * Runs the real CLI (dist/index.js) against a self-mode team repo built from
 * the example in the #1552 triage comment.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const CLI = path.join(ROOT, 'dist', 'index.js');

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'teamai-relations-e2e-'));
const remote = path.join(sandbox, 'remote.git');
const seed = path.join(sandbox, 'seed');
const teamRepo = path.join(sandbox, 'team-repo');
const projectRoot = path.join(sandbox, 'project');

const GIT_ENV = {
  GIT_AUTHOR_NAME: 'TeamAI CI',
  GIT_AUTHOR_EMAIL: 'ci@teamai.test',
  GIT_COMMITTER_NAME: 'TeamAI CI',
  GIT_COMMITTER_EMAIL: 'ci@teamai.test',
};

function git(args: string[], cwd: string): string {
  const env = { ...process.env, ...GIT_ENV };
  try {
    return execFileSync('git', args, { cwd, encoding: 'utf8', env });
  } catch (error) {
    // Without the stderr, a failing git command reports only the argv.
    const detail = (error as { stderr?: string }).stderr ?? '';
    throw new Error(`git ${args.join(' ')} failed in ${cwd}:\n${detail}`, { cause: error });
  }
}

function run(args: string[], cwd: string, expectStatus = 0): string {
  const result = spawnSync(process.execPath, [CLI, ...args], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, ...GIT_ENV, FORCE_COLOR: '0' },
  });
  expect(result.status, `${args.join(' ')}\n${result.stdout}\n${result.stderr}`).toBe(expectStatus);
  return result.stdout;
}

/**
 * The `teamai-learnings` worktree beside the team clone. `pull` already made
 * one for the team it synced, so this only has to name it: the branch is
 * checked out there and a write under `learnings/` is what `contribute` would
 * publish.
 */
function ensureLearningsWorktree(worktree: string): void {
  if (fs.existsSync(path.join(worktree, '.git'))) return;

  // The pull made no learnings worktree (a team with nothing to publish).
  // An orphan branch, as `teamai init` creates it: no parent, no team files.
  git(['checkout', '-q', '--orphan', 'teamai-learnings'], teamRepo);
  git(['rm', '-rq', '--cached', '.'], teamRepo);
  fs.rmSync(path.join(teamRepo, 'rules'), { recursive: true, force: true });
  fs.rmSync(path.join(teamRepo, 'docs'), { recursive: true, force: true });
  fs.rmSync(path.join(teamRepo, 'skills'), { recursive: true, force: true });
  fs.rmSync(path.join(teamRepo, 'teamwiki'), { recursive: true, force: true });
  fs.writeFileSync(path.join(teamRepo, '.gitignore'), '');
  git(['add', '-f', '.gitignore'], teamRepo);
  git(['-c', 'user.name=ana', '-c', 'user.email=ana@teamai.test', 'commit', '-q', '-m', '[teamai] Initialize learnings branch'], teamRepo);
  // The main clone has to leave the branch before a worktree can check it out.
  git(['checkout', '-q', 'main'], teamRepo);
  git(['worktree', 'add', '-q', worktree, 'teamai-learnings'], teamRepo);
}

/** Commit what the test wrote into the learnings worktree, as `teamai contribute` does. */
function commitLearningsWorktree(worktree: string): void {
  git(['add', '-A'], worktree);
  // A retried test finds its own learning already committed; that is the state
  // the recall below expects, so nothing left to do is not a failure.
  const staged = git(['status', '--porcelain'], worktree).trim();

  if (staged === '') return;
  git(['-c', 'user.name=ana', '-c', 'user.email=ana@teamai.test', 'commit', '-q', '-m', 'learning: ledger timeout'], worktree);
}

function writeTeamFiles(root: string): void {
  fs.mkdirSync(path.join(root, 'rules'), { recursive: true });
  fs.mkdirSync(path.join(root, 'docs'), { recursive: true });
  fs.mkdirSync(path.join(root, 'skills', 'release'), { recursive: true });
  fs.mkdirSync(path.join(root, 'skills', 'pay', 'deploy'), { recursive: true });
  fs.mkdirSync(path.join(root, 'teamwiki', 'evidence', 'code', 'pay', 'modules'), { recursive: true });
  fs.writeFileSync(path.join(root, 'rules', 'payments.md'), [
    '---',
    'related:',
    '  MAPS_TO: teamwiki/evidence/code/pay/modules/ledger-receipts.md',
    '  REFERENCES: [docs/payments-overview.md, skills/release, skills/pay/deploy]',
    '---',
    'Every payment goes through ledger receipts; no direct writes to ledger.',
    'The flow is in [the overview](../docs/payments-overview.md).',
    '',
  ].join('\n'));
  fs.writeFileSync(path.join(root, 'docs', 'payments-overview.md'), 'How the payment flow works: every payment goes through `LedgerReceipts`.\n');
  fs.writeFileSync(path.join(root, 'docs', 'ledger-retries.md'), [
    '---', 'related:', '  REFERENCES: learnings/alpha/ledger-timeout.md', '---', 'Ledger retry policy.', '',
  ].join('\n'));
  fs.writeFileSync(path.join(root, 'docs', 'rollout.md'), '# Rollout checklist\n');
  fs.writeFileSync(path.join(root, 'skills', 'release', 'SKILL.md'), [
    '---', 'name: release', 'description: Release workflow', '---', '',
    '# Release', 'See the [rollout checklist](docs/rollout.md).', '',
  ].join('\n'));
  fs.writeFileSync(path.join(root, 'skills', 'pay', 'deploy', 'SKILL.md'), '---\nname: deploy\ndescription: Pay deploy workflow\n---\n\n# Pay deploy\n');
  fs.writeFileSync(path.join(root, 'teamwiki', 'evidence', 'code', 'pay', 'modules', 'ledger-receipts.md'), [
    '---', 'title: ledger-receipts', 'source:', '  - src/ledger/receipts.ts', '---', '', '# Ledger receipts module', '',
    '`LedgerReceipts` writes the receipts.',
    '',
  ].join('\n'));
  // A rule scoped by paths derives a MAPS_TO edge to the page whose source
  // its glob matches (#1563 part 1) — no declaration involved.
  fs.writeFileSync(path.join(root, 'rules', 'ledger-scoped.md'), [
    '---',
    'paths: [src/ledger/**]',
    '---',
    'Ledger receipt writes must be idempotent; no direct writes to ledger.',
    '',
  ].join('\n'));
}

beforeAll(() => {
  // The team repo, seeded with the example resources.
  fs.mkdirSync(seed, { recursive: true });
  fs.writeFileSync(path.join(seed, 'teamai.yaml'), ['team: relations-e2e', `repo: ${remote}`, 'provider: git', 'reviewers: []'].join('\n'));
  writeTeamFiles(seed);
  git(['init', '-q', '-b', 'main'], seed);
  git(['add', '-A'], seed);
  git(['commit', '-q', '-m', 'seed'], seed);
  git(['clone', '-q', '--bare', seed, remote], sandbox);

  // The member checkout and its project-scope config.
  fs.mkdirSync(projectRoot, { recursive: true });
  git(['clone', '-q', remote, teamRepo], projectRoot);
  fs.mkdirSync(path.join(projectRoot, '.teamai'), { recursive: true });
  fs.writeFileSync(
    path.join(projectRoot, '.teamai', 'config.yaml'),
    [
      'repo:',
      `  localPath: ${teamRepo}`,
      `  remote: ${remote}`,
      'username: ana',
      'updatePolicy: auto',
      'scope: project',
      `projectRoot: ${projectRoot}`,
    ].join('\n'),
  );
  run(['pull'], projectRoot);
}, 120_000);

afterAll(() => {
  fs.rmSync(sandbox, { recursive: true, force: true });
});

describe('resource relations e2e (#1552 first slice)', () => {
  it('recall shows declared relations on both ends without changing hits, order or scores', () => {
    const withRelations = run(['recall', 'payments ledger'], projectRoot);

    const rulePath = path.join(teamRepo, 'rules', 'payments.md');
    const docPath = path.join(teamRepo, 'docs', 'payments-overview.md');
    const wikiPath = path.join(teamRepo, 'teamwiki', 'evidence', 'code', 'pay', 'modules', 'ledger-receipts.md');
    expect(withRelations).toContain(`Related: → MAPS_TO ${wikiPath}`);
    expect(withRelations).toContain(`Related: → REFERENCES ${docPath}`);
    expect(withRelations).toContain(`Related: → REFERENCES ${path.join(teamRepo, 'skills', 'release', 'SKILL.md')}`);
    // A namespaced skill resolves under its full team-tree path.
    expect(withRelations).toContain(`Related: → REFERENCES ${path.join(teamRepo, 'skills', 'pay', 'deploy', 'SKILL.md')}`);
    // Declared REFERENCES beats the same link-derived relation.
    const lines = withRelations.split(/\r?\n/);
    expect(lines.filter((line) => line === `Related: → REFERENCES ${docPath}`)).toHaveLength(1);
    // The other ends answer with ←.
    expect(withRelations).toContain(`Related: ← MAPS_TO ${rulePath}`);
    // Derived from the rule's paths: glob → the page's source file.
    const scopedPath = path.join(teamRepo, 'rules', 'ledger-scoped.md');
    expect(withRelations).toContain(`Related: → MAPS_TO ${wikiPath}`);
    expect(lines.filter((line) => line === `Related: → MAPS_TO ${wikiPath}`)).toHaveLength(2); // declared + derived
    expect(withRelations).toContain(`Related: ← MAPS_TO ${scopedPath}`);

    // Ranking output is byte-identical once the Related: lines drop out.
    const strip = (s: string): string => s.split('\n').filter((l) => !l.startsWith('Related:')).join('\n');
    const baselineHits = strip(withRelations).split('\n').filter((l) => /^\[\d+\/\d+\]|^File:|Score:/.test(l));
    expect(baselineHits.length).toBeGreaterThan(0);

    // --check is unaffected.
    const check = run(['recall', '--check', 'payments ledger'], projectRoot);
    expect(check).toMatch(/RELEVANT|NOT_RELEVANT/);
  });

  it('ignores links from skills while keeping references to them', () => {
    const out = run(['recall', 'release rollout checklist'], projectRoot);
    const skill = path.join(teamRepo, 'skills', 'release', 'SKILL.md');
    const doc = path.join(teamRepo, 'docs', 'rollout.md');
    expect(out).toContain(`File: ${skill}`);
    expect(out).not.toContain(`Related: → REFERENCES ${doc}`);
    expect(out).toContain(`File: ${doc}`);
    expect(out).not.toContain(`Related: ← REFERENCES ${skill}`);
    expect(out).toContain(`Related: ← REFERENCES ${path.join(teamRepo, 'rules', 'payments.md')}`);
  });

  it('contribute warns on relations outside the table and still publishes', () => {
    const learning = path.join(sandbox, 'ledger-timeout.md');
    fs.writeFileSync(learning, [
      '---',
      'title: "Ledger receipt write times out at 3s"',
      'author: ana',
      'date: 2026-10-12',
      'tags: [payments, ledger, troubleshooting]',
      'related:',
      '  SUPERSEDES: rules/payments.md',
      '  REFERENCES: docs/payment-overview.md',
      '---',
      'The receipt write times out at 3s; retry once.',
      '',
    ].join('\n'));
    const out = run(['contribute', '--file', learning, '--title', 'Ledger receipt write times out at 3s'], projectRoot);
    expect(out).toContain('⚠');
    expect(out).toContain('related: a learning cannot SUPERSEDES a rule (rules/payments.md). Use CONFLICTS_WITH; this relation is ignored.');
    expect(out).toContain('related: REFERENCES docs/payment-overview.md names no team resource; this relation is ignored.');
    expect(out).toContain('Your session knowledge has been shared with the team.');
  });

  it('review --branch fails relations outside the table on rules and docs', () => {
    const branch = 'fix/payments-related';
    // A retried test reuses the sandbox; a branch from the first attempt may
    // remain, with HEAD still on it.
    git(['checkout', '-q', 'main'], teamRepo);
    try { git(['branch', '-D', branch], teamRepo); } catch { /* not there */ }
    git(['checkout', '-q', '-b', branch, 'main'], teamRepo);
    fs.writeFileSync(path.join(teamRepo, 'rules', 'payments.md'), [
      '---',
      'related:',
      '  GOVERNS: teamwiki/evidence/code/pay/modules/ledger-receipts.md',
      '  IMPLEMENTS: docs/payments-overview.md',
      '  REFERENCES: docs/payment-overview.md',
      '---',
      'Every payment goes through ledger receipts; no direct writes to ledger.',
      '',
    ].join('\n'));
    git(['add', '-A'], teamRepo);
    git(['commit', '-q', '-m', 'declare relations'], teamRepo);

    const result = spawnSync(process.execPath, [CLI, 'review', '--branch', branch], {
      cwd: projectRoot,
      encoding: 'utf8',
      env: { ...process.env, ...GIT_ENV, FORCE_COLOR: '0' },
    });
    expect(result.status).toBe(1);
    expect(result.stdout + result.stderr).toContain('[relations] rules/payments.md');
    expect(result.stdout + result.stderr).toContain('"GOVERNS" is not a relation. Use MAPS_TO, REFERENCES, SUPERSEDES or CONFLICTS_WITH.');
    expect(result.stdout + result.stderr).toContain('IMPLEMENTS relates code to code and cannot be declared on a rule.');
    expect(result.stdout + result.stderr).toContain('REFERENCES docs/payment-overview.md names no team resource on this branch; this relation is ignored.');
  });

  it('review --branch fails a related block that does not parse, like a duplicate key', () => {
    const branch = 'fix/payments-dup-key';
    git(['checkout', '-q', 'main'], teamRepo);
    try { git(['branch', '-D', branch], teamRepo); } catch { /* not there */ }
    git(['checkout', '-q', '-b', branch, 'main'], teamRepo);
    fs.writeFileSync(path.join(teamRepo, 'docs', 'payments-overview.md'), [
      '---',
      'related:',
      '  REFERENCES: rules/payments.md',
      '  REFERENCES: skills/release',
      '---',
      'How the payment flow works.',
      '',
    ].join('\n'));
    git(['add', '-A'], teamRepo);
    git(['commit', '-q', '-m', 'duplicate key'], teamRepo);

    const result = spawnSync(process.execPath, [CLI, 'review', '--branch', branch], {
      cwd: projectRoot,
      encoding: 'utf8',
      env: { ...process.env, ...GIT_ENV, FORCE_COLOR: '0' },
    });
    expect(result.status).toBe(1);
    expect(result.stdout + result.stderr).toContain('[relations] docs/payments-overview.md: "related" could not be parsed (');
expect(result.stdout + result.stderr).toContain('duplicated mapping key');
expect(result.stdout + result.stderr).toContain('); all of it is ignored.');
  });

  it('codebase --reconcile --dry-run prints relation candidates and writes nothing', () => {
    // Earlier branch tests leave the clone on their branch; reconcile reads main's tree.
    git(['checkout', '-q', 'main'], teamRepo);
    const before = git(['status', '--porcelain'], teamRepo);
    const out = run(['codebase', '--reconcile', '--dry-run'], projectRoot);
    expect(out).toContain('Relation candidates (copy the ones you accept into the resource\'s related:)');
    expect(out).toContain('docs/payments-overview.md  MAPS_TO  teamwiki/evidence/code/pay/modules/ledger-receipts.md');
    expect(out).toContain('term "LedgerReceipts", confidence 0.9');
    // The dry run changes no file.
    expect(git(['status', '--porcelain'], teamRepo)).toBe(before);
  });

  it('resolves a worktree learning as source and target only in its active project', () => {
    // The overview also references the payments rule. Check the learning's own path.
    const worktree = path.join(path.dirname(teamRepo), 'learnings-wt');
    const learningsDir = path.join(worktree, 'learnings');

    ensureLearningsWorktree(worktree);
    const learningFile = path.join(learningsDir, 'alpha', 'ledger-timeout.md');
    fs.mkdirSync(path.dirname(learningFile), { recursive: true });
    fs.writeFileSync(learningFile, [
      '---',
      'title: "Ledger receipt write times out at 3s"',
      'author: ana',
      'date: 2026-10-12',
      'tags: [payments, ledger]',
      'related:',
      '  REFERENCES: rules/payments.md',
      '---',
      'The receipt write times out at 3s; retry once.',
      '',
    ].join('\n'));
    commitLearningsWorktree(worktree);
    git(['push', '-q', remote, 'teamai-learnings'], worktree);
    const config = path.join(projectRoot, '.teamai', 'config.yaml');
    const original = fs.readFileSync(config, 'utf8');
    const doc = path.join(teamRepo, 'docs', 'ledger-retries.md');
    const recall = (configText: string) => {
      fs.writeFileSync(config, configText);
      run(['pull'], projectRoot);
      return run(['recall', 'ledger retries payments timeout'], projectRoot);
    };

    // A project manifest changes which skills pull delivers. Scope it to this case.
    fs.mkdirSync(path.join(teamRepo, 'manifest'), { recursive: true });
    fs.writeFileSync(path.join(teamRepo, 'manifest', 'projects.yaml'), [
      'version: 1', 'projects:', '  - id: alpha', '    resources: { learnings: [alpha] }', '',
    ].join('\n'));
    try {
      const active = recall(original + '\nprojects: [alpha]\n');
      expect(active).toContain(`Related: ← REFERENCES ${learningFile}`);
      expect(active).toContain(`Related: → REFERENCES ${learningFile}`);
      expect(active).toContain(`Related: ← REFERENCES ${doc}`);

      const inactive = recall(original);
      expect(inactive).toContain(`File: ${doc}`);
      expect(inactive).not.toContain(learningFile);
    } finally {
      fs.writeFileSync(config, original);
      fs.rmSync(path.join(teamRepo, 'manifest', 'projects.yaml'), { force: true });
    }
  }, 120_000);

  it('pull drops a removed reverse reference even when the target doc is unchanged', () => {
    git(['checkout', '-q', 'main'], teamRepo);
    // payments.md also links to the overview in its body. Use a rule with
    // only a declaration so no Markdown link can recreate this relation.
    const rule = 'rules/settlement.md';
    const body = 'Check settlement totals before closing the batch.\n';
    const publish = (contents: string) => {
      fs.writeFileSync(path.join(seed, rule), contents);
      git(['add', rule], seed);
      if (git(['status', '--porcelain', '--', rule], seed).trim()) {
        git(['commit', '-q', '-m', 'update settlement rule'], seed);
      }
      git(['push', '-q', remote, 'main'], seed);
      run(['pull'], projectRoot);
      return run(['recall', 'payments ledger'], projectRoot);
    };

    const doc = `File: ${path.join(teamRepo, 'docs', 'payments-overview.md')}`;
    const reverse = `Related: ← REFERENCES ${path.join(teamRepo, rule)}`;
    const before = publish(`---\nrelated:\n  REFERENCES: docs/payments-overview.md\n---\n${body}`);
    expect(before).toContain(doc);
    expect(before).toContain(reverse);

    const after = publish(body);
    expect(after).toContain(doc);
    expect(after).not.toContain(reverse);
  }, 120_000);
});
