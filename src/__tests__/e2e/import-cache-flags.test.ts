/**
 * Real CLI: `teamai import --cache-status` and `--cache-gc` are modes of their own. A command line that also asks for an
 * import source, or for both modes, is refused instead of running the GC and dropping the rest.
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
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'teamai-import-cache-flags-'));
  const home = path.join(root, 'home');
  const work = path.join(root, 'work');
  fs.mkdirSync(home);
  fs.mkdirSync(work);

  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], {
      cwd: work,
      env: { ...process.env, FORCE_COLOR: '0', NO_COLOR: '1', HOME: home, USERPROFILE: home },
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

describe('teamai import cache modes', () => {
  it('refuses both cache modes together instead of running the GC and dropping the status', async () => {
    const ran = await runCLI(['import', '--cache-status', '--cache-gc']);

    expect(ran.code, `${ran.stdout}\n${ran.stderr}`).toBe(1);
    expect(ran.stderr).toContain('invalid_arguments: --cache-status and --cache-gc are two modes; pass one of them.');
    expect(ran.stdout).not.toContain('GC result');
  });

  it('refuses an import source given to a cache mode instead of ignoring it', async () => {
    const ran = await runCLI(['import', '--cache-gc', '--dir', '.']);

    expect(ran.code, `${ran.stdout}\n${ran.stderr}`).toBe(1);
    expect(ran.stderr).toContain('invalid_arguments: --cache-gc takes no import source. Drop --dir.');
  });

  it('still prints the cache status as JSON when the command line asks for nothing else', async () => {
    const ran = await runCLI(['import', '--cache-status', '--json']);

    expect(ran.code, `${ran.stdout}\n${ran.stderr}`).toBe(0);
    expect(JSON.parse(ran.stdout)).toMatchObject({ entryCount: 0 });
  });
});
