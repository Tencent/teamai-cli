import os from 'node:os';
import path from 'node:path';
import fs from 'fs-extra';
import { expect, it } from 'vitest';
import { createDeliveryRecorder } from '../git-exclude-delivered.js';
import type { Install } from '../locate.js';
import { syncCommands } from '../resources/commands.js';
import { contentHash, openLedger } from '../resources/delivered-copies.js';
import { DEFAULT_TOOL_PATHS } from '../types.js';
import { trySymlink } from './helpers/symlink.js';

const home = os.homedir();
const prompt = '---\ndescription: Review a patch\n---\nReview $ARGUMENTS.\n';

it('delivers the active command namespace only to native targets and reconciles edits and removals', async () => {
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
  const rule = path.join(root, '.codebuddy/commands/style.md');
  const copilot = path.join(root, '.github/prompts/check.prompt.md');
  await fs.outputFile(path.join(source, 'check.md'), 'Default');
  await fs.outputFile(path.join(source, 'dev/check.md'), prompt);
  await fs.outputFile(path.join(source, 'ops/check.md'), 'Other role');
  await fs.outputFile(path.join(source, 'README.md'), 'Notes');
  await fs.outputFile(path.join(source, 'later.draft.md'), 'Pending');
  await fs.outputFile(buddy, 'Personal');
  await fs.outputFile(rule, 'Rule');

  const recorder = createDeliveryRecorder();
  const ledger = { ...openLedger({ [rule]: contentHash('Rule'), [file]: contentHash('Removed rule') }), recorder };
  await syncCommands(install, repo, ['dev'], ledger, true);
  expect(await fs.pathExists(file)).toBe(false);
  expect(ledger.commandHashes).toEqual({});
  await syncCommands(install, repo, ['dev'], ledger, false);
  expect(await fs.readFile(rule, 'utf8')).toBe('Rule');
  expect(ledger.hashes).toEqual({ [rule]: contentHash('Rule') });
  expect(Object.keys(ledger.commandHashes).sort()).toEqual([file, pi, copilot].sort());
  const delivered = await recorder.merge(undefined);
  expect(delivered.commands).toEqual([file, pi, copilot].sort());
  expect(await fs.readFile(file, 'utf8')).toBe(prompt);
  expect(await fs.readdir(path.join(root, '.codex'))).toEqual([]);
  expect(await fs.readdir(path.join(root, '.cursor'))).toEqual([]);

  await fs.writeFile(pi, 'Edited');
  await fs.outputFile(path.join(source, 'ops/style.md'), 'Command');
  await fs.outputFile(path.join(source, 'ops/ship.md'), 'Ship');
  await fs.outputFile(path.join(source, 'dev/new.md'), 'Dev');
  await fs.outputFile(path.join(source, 'ops/new.md'), 'Ops');
  const ship = path.join(root, '.claude/commands/ship.md');
  const conflict = { ...ledger, recorder: createDeliveryRecorder() };
  await syncCommands(install, repo, 'legacy', conflict, false);
  expect(await fs.readFile(rule, 'utf8')).toBe('Rule');
  expect(await fs.readFile(ship, 'utf8')).toBe('Ship');
  expect(await fs.pathExists(path.join(root, '.claude/commands/new.md'))).toBe(false);
  expect(await fs.readFile(file, 'utf8')).toBe(prompt);
  expect(await fs.readFile(buddy, 'utf8')).toBe('Personal');
  const excluded = await conflict.recorder.merge(delivered);
  expect(excluded.commands).toEqual(expect.arrayContaining([file, copilot, ship]));
  expect(excluded.commands).not.toContain(pi);
  expect(excluded.commands).not.toContain(buddy);

  const takenOver = path.join(root, '.codebuddy/commands/ship.md');
  ledger.hashes[takenOver] = contentHash('Ship');
  await syncCommands(install, repo, [], ledger, false);
  expect(await fs.readFile(takenOver, 'utf8')).toBe('Ship');
  expect(await fs.pathExists(ship)).toBe(false);
  expect(await fs.readFile(file, 'utf8')).toBe('Default');
  expect(await fs.readFile(copilot, 'utf8')).toBe('Default');
  await fs.remove(copilot);
  await fs.remove(source);
  await syncCommands(install, repo, [], ledger, false);
  expect(Object.keys(ledger.commandHashes)).toEqual([pi]);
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
  await fs.ensureDir(path.join(repo, 'commands/examples.md'));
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
  await syncCommands(install, repo, 'legacy', ledger, false);
  expect(await fs.readFile(target, 'utf8')).toBe(prompt);
  expect((await fs.lstat(file)).isSymbolicLink()).toBe(true);
  const source = path.join(repo, 'commands/check.md');
  await fs.remove(source);
  await fs.symlink(target, source);
  await expect(syncCommands(install, repo, 'legacy', ledger, false)).rejects.toThrow();
});

it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('keeps delivered commands when an active namespace cannot be listed', async () => {
  const repo = path.join(home, 'locked-team');
  const install: Install = {
    scope: 'user', toolRoots: {}, gitExclude: false,
    toolPaths: DEFAULT_TOOL_PATHS, agents: { enabledAgents: ['claude'] },
  };
  const source = path.join(repo, 'commands/ops');
  const file = path.join(home, '.claude/commands/check.md');
  await fs.ensureDir(path.join(home, '.claude'));
  await fs.outputFile(path.join(source, 'check.md'), prompt);
  const ledger = openLedger(undefined);
  await syncCommands(install, repo, ['ops'], ledger, false);
  await fs.chmod(source, 0o000);

  try {
    await expect(syncCommands(install, repo, ['ops'], ledger, false)).rejects.toMatchObject({ code: 'EACCES' });
    expect(await fs.readFile(file, 'utf8')).toBe(prompt);
    await syncCommands(install, repo, [], ledger, false);
    expect(await fs.pathExists(file)).toBe(false);
  } finally {
    await fs.chmod(source, 0o755);
  }
});
