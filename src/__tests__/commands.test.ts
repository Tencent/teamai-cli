import os from 'node:os';
import path from 'node:path';
import fs from 'fs-extra';
import { expect, it } from 'vitest';
import { createDeliveryRecorder } from '../git-exclude-delivered.js';
import type { Install } from '../locate.js';
import { syncCommands } from '../resources/commands.js';
import { openLedger } from '../resources/delivered-copies.js';
import { DEFAULT_TOOL_PATHS } from '../types.js';
import { trySymlink } from './helpers/symlink.js';

const home = os.homedir();
const prompt = '---\ndescription: Review a patch\n---\nReview $ARGUMENTS.\n';

it('delivers the active prompt namespace only to native targets and reconciles edits and removals', async () => {
  const root = path.join(home, 'workspace');
  const repo = path.join(root, '.teamai');
  const install: Install = {
    scope: 'project', projectRoot: root, repo: 'self', toolRoots: {}, workspaceChildren: false,
    keepsKnowledgeInside: false, gitExclude: true, toolPaths: DEFAULT_TOOL_PATHS,
    agents: { enabledAgents: ['claude', 'copilot', 'codex', 'codebuddy', 'workbuddy', 'pi'] },
  };
  for (const dir of ['.claude', '.codebuddy', '.codex', '.cursor', '.pi']) await fs.ensureDir(path.join(root, dir));
  const source = path.join(repo, 'commands');
  const file = path.join(root, '.claude/commands/check.md');
  const pi = path.join(root, '.pi/prompts/check.md');
  const buddy = path.join(root, '.codebuddy/commands/check.md');
  const copilot = path.join(root, '.github/prompts/check.prompt.md');
  await fs.outputFile(path.join(source, 'check.md'), 'Default');
  await fs.outputFile(path.join(source, 'dev/check.md'), prompt);
  await fs.outputFile(path.join(source, 'ops/check.md'), 'Other role');
  await fs.outputFile(path.join(source, 'README.md'), 'Notes');
  await fs.outputFile(path.join(source, 'later.draft.md'), 'Pending');
  await fs.outputFile(buddy, 'Personal');

  const recorder = createDeliveryRecorder();
  const ledger = { ...openLedger(undefined), recorder };
  await syncCommands(install, repo, ['dev'], ledger, true);
  expect(await fs.pathExists(file)).toBe(false);
  expect(ledger.hashes).toEqual({});
  await syncCommands(install, repo, ['dev'], ledger, false);
  expect(Object.keys(ledger.hashes).sort()).toEqual([file, pi, copilot].sort());
  expect((await recorder.merge(undefined)).commands?.sort()).toEqual([file, pi, copilot].sort());
  expect(await fs.readFile(file, 'utf8')).toBe(prompt);
  expect(await fs.readdir(path.join(root, '.codex'))).toEqual([]);
  expect(await fs.readdir(path.join(root, '.cursor'))).toEqual([]);
  await expect(syncCommands(install, repo, ['dev', 'ops'], openLedger(ledger.hashes), false)).rejects.toThrow('ops/check.md');
  await fs.writeFile(pi, 'Edited');
  const next = openLedger(ledger.hashes);
  await syncCommands(install, repo, [], next, false);
  expect(await fs.readFile(file, 'utf8')).toBe('Default');
  expect(await fs.readFile(copilot, 'utf8')).toBe('Default');
  await fs.remove(copilot);
  await fs.remove(source);
  const last = openLedger(next.hashes);
  await syncCommands(install, repo, [], last, false);
  expect(Object.keys(last.hashes)).toEqual([pi]);
  expect(await fs.pathExists(path.dirname(file))).toBe(false);
  expect(await fs.pathExists(copilot)).toBe(false);
  expect(await fs.readFile(pi, 'utf8')).toBe('Edited');
  expect(await fs.readFile(buddy, 'utf8')).toBe('Personal');
});

it('honors recorded user roots and never follows command links', async () => {
  const repo = path.join(home, 'team');
  const install: Install = {
    scope: 'user', toolRoots: { claude: path.join(home, '.other') }, gitExclude: false,
    toolPaths: DEFAULT_TOOL_PATHS, agents: { enabledAgents: ['claude'] },
  };
  const dir = path.join(home, '.other/commands');
  await fs.ensureDir(path.dirname(dir));
  await fs.outputFile(path.join(repo, 'commands/check.md'), prompt);
  const ledger = openLedger(undefined);
  await syncCommands(install, repo, 'legacy', ledger, false);
  const file = path.join(dir, 'check.md');
  expect(await fs.readFile(file, 'utf8')).toBe(prompt);
  await fs.remove(file);
  const target = path.join(home, 'mine.md');
  await fs.writeFile(target, prompt);
  if (!trySymlink(target, file)) return;
  await fs.writeFile(path.join(repo, 'commands/check.md'), 'Updated');
  await syncCommands(install, repo, 'legacy', openLedger(ledger.hashes), false);
  expect(await fs.readFile(target, 'utf8')).toBe(prompt);
  expect((await fs.lstat(file)).isSymbolicLink()).toBe(true);
  const source = path.join(repo, 'commands/check.md');
  await fs.remove(source);
  await fs.symlink(target, source);
  await expect(syncCommands(install, repo, 'legacy', openLedger(ledger.hashes), false)).rejects.toThrow();
});
