import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { stringify } from 'yaml';

const CLI = fileURLToPath(new URL('../../../dist/index.js', import.meta.url));
const QUERY = 'gateway deployment timeout retry';

describe('recall when the search index cannot be saved', () => {
  let root: string;
  let home: string;
  let repo: string;
  let index: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'teamai-recall-index-failure-'));
    home = path.join(root, 'home');
    repo = path.join(root, 'team-repo');
    const configDir = path.join(root, '.teamai');
    const learnings = path.join(repo, 'learnings');
    fs.mkdirSync(configDir, { recursive: true });
    fs.mkdirSync(home);
    fs.mkdirSync(learnings, { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: repo });
    fs.writeFileSync(path.join(configDir, 'config.yaml'), stringify({
      repo: { localPath: repo, remote: repo },
      username: 'recall-index-test',
      scope: 'project',
    }));
    fs.writeFileSync(path.join(repo, 'teamai.yaml'), stringify({ team: 'Gateway', repo }));
    fs.writeFileSync(path.join(learnings, 'gateway-deployment-timeout.md'), [
      '---',
      'title: Gateway deployment timeout retry',
      'author: recall-index-test',
      'tags: [gateway, deployment, timeout, retry]',
      '---',
      '',
      'Use a retry budget to recover from a gateway deployment timeout.',
      '',
    ].join('\n'));
    index = path.join(configDir, 'search-index.json');
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  function recall(...args: string[]) {
    return spawnSync(process.execPath, [CLI, 'recall', ...args], {
      cwd: root,
      env: { ...process.env, HOME: home, USERPROFILE: home },
      encoding: 'utf8',
    });
  }

  it.each([
    { args: [], wiki: false },
    { args: [], wiki: true },
    { args: ['--check'], wiki: false },
    { args: ['--check'], wiki: true },
  ])('fails when the index cannot be written (args: $args, wiki: $wiki)', ({ args, wiki }) => {
    if (wiki) fs.mkdirSync(path.join(repo, 'teamwiki'));
    fs.mkdirSync(index);
    const result = recall(QUERY, ...args);

    expect(result.stdout + result.stderr).toContain('Search index could not be written');
    expect(result.status, result.stdout + result.stderr).toBe(1);
    expect(result.stdout).not.toMatch(/^(?:RELEVANT|NOT_RELEVANT)\b/m);
    expect(result.stdout).not.toContain('No matching learnings found');
  });

  it('prints a verdict after a successful search', () => {
    const hit = recall(QUERY, '--check');
    expect(hit.status, hit.stderr).toBe(0);
    expect(hit.stdout).toMatch(/^RELEVANT /);

    const miss = recall('marzipan', '--check');
    expect(miss.status, miss.stderr).toBe(0);
    expect(miss.stdout).toMatch(/^NOT_RELEVANT /);
  });

  it('prints a relevant verdict for a result from teamwiki', () => {
    fs.mkdirSync(index);
    const wiki = path.join(repo, 'teamwiki');
    fs.mkdirSync(wiki);
    fs.writeFileSync(path.join(wiki, 'router.md'), '---\ntitle: Gateway handbook\n---\n\nGateway deployment and recovery.\n');

    const result = recall(QUERY, '--check', '--depth', 'route');
    expect(result.stdout + result.stderr).toContain('Search index could not be written');
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stdout).toMatch(/^RELEVANT .*title="Gateway handbook"/m);
  });
});
