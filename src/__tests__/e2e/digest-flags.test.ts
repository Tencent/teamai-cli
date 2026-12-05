/**
 * Real CLI: the flags of `teamai digest` that only describe the improvement `--scorer` asks for are refused without it,
 * before anything of a team repo is read, so no member believes a suite or a proposal was consulted.
 */
import { describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const CLI = path.join(ROOT, 'dist', 'index.js');

function runCLI(args: string[]): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'teamai-digest-flags-'));
  const home = path.join(root, 'home');
  const work = path.join(root, 'work');
  fs.mkdirSync(home);
  fs.mkdirSync(work);

  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], {
      cwd: work,
      env: { ...process.env, FORCE_COLOR: '0', HOME: home, USERPROFILE: home },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString(); });
    child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
    child.on('close', (code) => {
      fs.rmSync(root, { recursive: true, force: true });
      resolve({ code, stdout, stderr });
    });
  });
}

describe('teamai digest flags', () => {
  it('refuses --suite and --proposal without --scorer instead of ignoring them', async () => {
    for (const args of [['digest', '--json', '--suite', 'benchmarks/other'], ['digest', '--proposal', 'feat/regressions']]) {
      const ran = await runCLI(args);

      expect(ran.code, `${ran.stdout}\n${ran.stderr}`).toBe(1);
      expect(ran.stderr).toContain('invalid_arguments: --suite and --proposal name what an improvement of --scorer reads. Add --scorer.');
      expect(ran.stdout).toBe('');
    }
  });

  it('still asks for --json when --scorer is given in text mode', async () => {
    const ran = await runCLI(['digest', '--scorer', 'review-quality']);

    expect(ran.code).toBe(1);
    expect(ran.stderr).toContain('invalid_arguments: --scorer and --proposal print with --json. Add --json.');
  });
});
