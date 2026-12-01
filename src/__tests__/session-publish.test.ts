import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { SessionPublish } from '../session-flow/session-publish.js';
import type { LocalConfig } from '../types.js';

it('records concurrent publications of the same session', async () => {
  const dataHome = await fs.mkdtemp(path.join(os.tmpdir(), 'teamai-session-publish-'));
  const config: LocalConfig = {
    repo: { localPath: path.join(dataHome, 'team'), remote: '' },
    scope: 'user', username: 'tester', additionalRoles: [], dataHome,
  };
  const ref = { platform: 'claude-code', sessionId: 'session-a' };
  const publishedAt = '2026-11-25T10:00:00.000Z';

  try {
    const results = await Promise.allSettled(Array.from({ length: 12 }, () => SessionPublish.recordArchived(config, ref, publishedAt)));

    expect(results.filter((result) => result.status === 'rejected')).toEqual([]);
    expect(await SessionPublish.archivedAt(config, ref)).toBe(Date.parse(publishedAt));
  } finally {
    await fs.rm(dataHome, { recursive: true, force: true });
  }
});

it.each([
  ['broken JSON', '{broken', undefined],
  ['missing timestamp', '{}', undefined],
  ['null document', 'null', undefined],
  ['invalid publication time', '{"publishedAt":"not-a-date"}', undefined],
  ['invalid skip time', '{"skippedAt":"not-a-date"}', undefined],
  ['published', '{"publishedAt":"2026-11-25T10:00:00.000Z"}', Date.parse('2026-11-25T10:00:00.000Z')],
  ['skipped', '{"skippedAt":"2026-11-25T10:00:00.000Z","reason":"no adapter"}', Infinity],
] as const)('reads a %s publication record consistently and permits a new save', async (_name, content, expectedTime) => {
  const dataHome = await fs.mkdtemp(path.join(os.tmpdir(), 'teamai-session-publish-'));
  const config: LocalConfig = {
    repo: { localPath: path.join(dataHome, 'team'), remote: '' },
    scope: 'user', username: 'tester', additionalRoles: [], dataHome,
  };
  const ref = { platform: 'claude-code', sessionId: 'session-a' };
  const publishedAt = '2026-12-01T10:00:00.000Z';

  try {
    expect(await SessionPublish.isRecorded(config, ref)).toBe(false);
    await SessionPublish.recordArchived(config, ref, publishedAt);
    const directory = path.join(dataHome, 'sessions', 'published');
    const [file] = await fs.readdir(directory);
    await fs.writeFile(path.join(directory, file), content);

    expect(await SessionPublish.isRecorded(config, ref)).toBe(expectedTime !== undefined);
    expect(await SessionPublish.archivedAt(config, ref)).toBe(expectedTime);

    await SessionPublish.recordArchived(config, ref, publishedAt);

    expect(await SessionPublish.isRecorded(config, ref)).toBe(true);
    expect(await SessionPublish.archivedAt(config, ref)).toBe(Date.parse(publishedAt));
  } finally {
    await fs.rm(dataHome, { recursive: true, force: true });
  }
});
