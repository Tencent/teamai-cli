import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { PlaceViewSchema, type PlaceView } from '@teamai/runtime-protocol';
import { readRegularFileSync, renameRetrying, writeRegularFile } from '@teamai/shared/regular-file';
import { boundedTail, STDERR_CHARS } from '../bounded-tail.js';
import { applyTar, fingerprintsOf, readTar } from './vercel-copy.js';

/** The file and command operations a hosted sandbox supplies for copying a place. */
export interface HostedFiles {
  run(cmd: string, args: string[], root: boolean): Promise<string>;
  write(file: string, data: Buffer): Promise<void>;
  read(file: string): Promise<Buffer | null>;
}

const KeptSchema = z.object({ view: PlaceViewSchema, runFiles: z.record(z.string(), z.string()).default({}) });
const relative = (at: string): string => path.relative('/', at);

/** A view is present only once both the writable and the read-only paths have been copied in. */
export function keptOf(dir: string): z.infer<typeof KeptSchema> | undefined {
  const file = path.join(dir, 'view.json');

  return fs.existsSync(file) ? KeptSchema.parse(JSON.parse(readRegularFileSync(file, 'utf8'))) : undefined;
}

function archive(paths: string[], env: NodeJS.ProcessEnv): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = spawn('tar', ['-cf', '-', '--no-xattrs', '-C', '/', ...paths.map(relative)], { env: { PATH: env.PATH, COPYFILE_DISABLE: '1' }, stdio: ['ignore', 'pipe', 'pipe'] });
    const chunks: Buffer[] = [];
    const stderr = boundedTail(STDERR_CHARS);
    child.stdout.on('data', (chunk: Buffer) => chunks.push(chunk));
    child.stderr.setEncoding('utf8').on('data', (data: string) => { stderr.push(data); });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve(Buffer.concat(chunks));
      else reject(new Error(stderr.text().trim().split('\n').at(-1) || `tar exited ${code}`));
    });
  });
}

/** All host paths that are packed for upload, including read-only files outside the worktree. */
export function copyInRoots(view: PlaceView) {
  return { user: [view.worktree, view.runDir, ...Object.values(view.toolHome)], root: view.readonly };
}

export async function preparePlace(remote: HostedFiles, view: PlaceView, dir: string, env: NodeJS.ProcessEnv): Promise<void> {
  const writable = [view.worktree, view.result, view.runDir, ...Object.values(view.toolHome)];
  const runFiles = fingerprintsOf(view.runDir);
  const [user, group] = (await remote.run('sh', ['-c', 'id -u; id -g'], false)).trim().split('\n');

  await remote.run('mkdir', ['-p', ...writable, ...view.readonly.map((at) => path.dirname(at))], true);
  await remote.run('chown', [`${user}:${group}`, ...writable], true);

  const copyIn = async (paths: string[], root: boolean): Promise<void> => {
    const existing = paths.filter((at) => fs.existsSync(at));

    if (existing.length === 0) return;
    const file = `/tmp/teamai-in-${root ? 'root' : 'user'}.tar`;
    await remote.write(file, await archive(existing, env));
    await remote.run('tar', ['-xf', file, '-C', '/', '--no-same-owner', '--no-xattrs'], root);
    await remote.run('rm', ['-f', file], root);
  };

  const roots = copyInRoots(view);
  await copyIn(roots.user, false);
  await copyIn(roots.root, true);

  if (view.readonly.length > 0) {
    await remote.run('chown', ['-R', `:${group}`, ...view.readonly], true);
    await remote.run('chmod', ['-R', 'g+rX,a-w', ...view.readonly], true);
  }

  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const checkpoint = path.join(dir, 'view.json');
  const pending = `${checkpoint}.${randomUUID()}.tmp`;

  // Recovery treats the published view as proof that the entire copy completed.
  try {
    await writeRegularFile(pending, JSON.stringify({ view, runFiles }), { mode: 0o600 });
    await renameRetrying(pending, checkpoint);
  } finally {
    await fs.promises.rm(pending, { force: true });
  }
}

/** Apply only changes under the place's roots. Other attempts may have written into the run directory meanwhile. */
export async function collectPlace(remote: HostedFiles, { view, runFiles }: z.infer<typeof KeptSchema>): Promise<void> {
  const roots = [view.worktree, view.result, ...Object.values(view.toolHome)];
  const file = '/tmp/teamai-work.tar';
  await remote.run('tar', ['-cf', file, '--no-xattrs', '-C', '/', ...[...roots, view.runDir].map(relative)], false);
  const data = await remote.read(file);
  await remote.run('rm', ['-f', file], false);

  if (data === null) throw new Error('The sandbox lost the packed work before it was read. Nothing was copied back.');
  applyTar(readTar(data), { roots, added: { roots: [view.runDir], wentIn: runFiles }, kept: view.readonly });
}
