import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fse from 'fs-extra';
import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';

import { writeFileAtomic, writeJsonAtomic } from '../utils/fs.js';

/**
 * The secret and model key stores write through these helpers (#879): the
 * temp file must never be readable by group or other, not even between its
 * creation and the chmod that sets the target's mode.
 */
describe.skipIf(process.platform === 'win32')('atomic writes create the temp file with the target mode', () => {
  let tmpDir: string;
  let previousUmask: number;

  beforeEach(async () => {
    tmpDir = await fse.mkdtemp(path.join(os.tmpdir(), 'teamai-fs-atomic-'));
    previousUmask = process.umask(0o022);
  });

  afterEach(async () => {
    process.umask(previousUmask);
    vi.restoreAllMocks();
    await fse.remove(tmpDir);
  });

  const writers = [
    ['writeFileAtomic', (file: string) => writeFileAtomic(file, 'fixture-secret\n', { mode: 0o600 })],
    ['writeJsonAtomic', (file: string) => writeJsonAtomic(file, { KEY: { value: 'fixture-secret' } }, { mode: 0o600 })],
  ] as const;

  it.each(writers)('%s: the temp file has no group or other bits before its chmod', async (_name, write) => {
    const seen: number[] = [];
    const chmod = fse.chmod.bind(fse);
    vi.spyOn(fse, 'chmod').mockImplementation(async (file: fse.PathLike, mode: fse.Mode) => {
      seen.push((await fse.stat(file)).mode & 0o777);
      return chmod(file, mode);
    });
    const file = path.join(tmpDir, 'store.json');

    await write(file);

    expect(seen).toHaveLength(1);
    expect(seen[0] & 0o077).toBe(0);
    expect((await fse.stat(file)).mode & 0o777).toBe(0o600);
  });
});

describe('atomic write failures', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await fse.mkdtemp(path.join(os.tmpdir(), 'teamai-atomic-write-'));
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fse.remove(tmpDir);
  });

  const writers = [
    ['writeFileAtomic', (file: string) => writeFileAtomic(file, 'updated\n')],
    ['writeJsonAtomic', (file: string) => writeJsonAtomic(file, { updated: true })],
  ] as const;

  it.each(writers)('%s preserves an existing temp file when exclusive creation fails', async (_name, write) => {
    vi.spyOn(crypto, 'randomBytes').mockImplementation((size) => Buffer.alloc(size));
    const file = path.join(tmpDir, 'state.json');
    const tmp = `${file}.${process.pid}.000000000000.tmp`;
    await fse.writeFile(file, 'original\n');
    await fse.writeFile(tmp, 'another write\n');

    await expect(write(file)).rejects.toMatchObject({ code: 'EEXIST' });

    expect(await fse.readFile(file, 'utf8')).toBe('original\n');
    expect(await fse.readFile(tmp, 'utf8')).toBe('another write\n');
  });

  it.each(writers.flatMap(([name, write]) => ['write', 'rename'].map((operation) => ({ name, write, operation }))))(
    '$name removes its temp file after a failed $operation and permits retry', async ({ write, operation }) => {
      const file = path.join(tmpDir, 'state.json');
      await fse.writeFile(file, 'original\n');
      const failure = Object.assign(new Error(`${operation} failed`), { code: operation === 'write' ? 'ENOSPC' : 'EEXIST' });
      const writeFile = fse.writeFile.bind(fse);
      if (operation === 'write') {
        vi.spyOn(fse, 'writeFile').mockImplementationOnce(async (target: unknown) => {
          if (typeof target !== 'string') throw new Error('expected a temp file path');
          await writeFile(target, 'partial', { flag: 'wx' });
          throw failure;
        });
      } else {
        vi.spyOn(fse, 'rename').mockRejectedValueOnce(failure);
      }

      await expect(write(file)).rejects.toBe(failure);

      expect(await fse.readFile(file, 'utf8')).toBe('original\n');
      expect(await fse.readdir(tmpDir)).toEqual(['state.json']);

      await write(file);

      expect(await fse.readFile(file, 'utf8')).not.toBe('original\n');
      expect(await fse.readdir(tmpDir)).toEqual(['state.json']);
    },
  );
});

describe('atomic JSON replacement failures', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await fse.mkdtemp(path.join(os.tmpdir(), 'teamai-json-replacement-'));
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fse.remove(tmpDir);
  });

  it.each([false, true].flatMap((existing) => ['EBUSY', 'EIO'].map((code) => ({ existing, code }))))(
    'preserves the destination and permits retry after $code (existing: $existing)',
    async ({ existing, code }) => {
      const file = path.join(tmpDir, 'state.json');
      const original = '{"lastPullRev":"old"}\n';
      if (existing) await fse.writeFile(file, original, 'utf8');
      const failure = Object.assign(new Error('JSON replacement failed'), { code });
      const updated = { lastPullRev: 'new' };
      let staged: unknown;
      vi.spyOn(fse, 'rename').mockImplementationOnce(async (source) => {
        staged = await fse.readJson(source);
        throw failure;
      });

      await expect(writeJsonAtomic(file, updated)).rejects.toBe(failure);

      expect(staged).toEqual(updated);
      expect(await fse.readdir(tmpDir)).toEqual(existing ? ['state.json'] : []);
      if (existing) expect(await fse.readFile(file, 'utf8')).toBe(original);

      await writeJsonAtomic(file, updated);

      expect(await fse.readJson(file)).toEqual(updated);
      expect(await fse.readdir(tmpDir)).toEqual(['state.json']);
    },
  );
});
