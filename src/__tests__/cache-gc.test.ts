import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { promises as nodeFs } from 'node:fs';

import fs from 'fs-extra';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
    gcCache,
    getCacheStatus,
    loadCacheIndex,
    saveCacheIndex,
    type CacheIndex,
} from '../utils/cache-index.js';
import { setVerbose } from '@teamai/shared/log';
import { _resetState, _setLogFilePath } from '@teamai/shared/debug-log';

// ─── Helpers ────────────────────────────────────────────

function makeTmpDir(): string {
    return path.join(os.tmpdir(), `cache-gc-test-${randomUUID()}`);
}

function daysAgo(days: number): string {
    const d = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
    return d.toISOString();
}

/**
 * 创建一个真实目录并写入指定字节数的文件（使用稀疏文件近似）。
 */
async function makeRepoDir(root: string, key: string, approxBytes: number): Promise<string> {
    const absPath = path.join(root, key);
    await fs.ensureDir(absPath);
    const buf = Buffer.alloc(approxBytes);
    await fs.writeFile(path.join(absPath, 'data'), buf);
    return absPath;
}

// ─── Tests ───────────────────────────────────────────────

describe('cache-gc', () => {
    let tmpDir: string;

    beforeEach(async () => {
        tmpDir = makeTmpDir();
        await fs.ensureDir(tmpDir);
        process.env.TEAMAI_CACHE_DIR = tmpDir;
        delete process.env.TEAMAI_CACHE_MAX_BYTES;
    });

    afterEach(async () => {
        delete process.env.TEAMAI_CACHE_DIR;
        delete process.env.TEAMAI_CACHE_MAX_BYTES;
        await fs.remove(tmpDir);
    });

    /**
     * 构造 4 个条目：
     *   a - 最近使用，100 bytes
     *   b - 31 天前 (stale)，100 bytes
     *   c - 60 天前 (stale)，100 bytes
     *   d - 最近 1 天，2 GB（稀疏文件）
     */
    async function buildFixture(): Promise<void> {
        const TWO_GB = 2 * 1024 * 1024 * 1024;

        await makeRepoDir(tmpDir, 'github/owner/a', 100);
        await makeRepoDir(tmpDir, 'github/owner/b', 100);
        await makeRepoDir(tmpDir, 'github/owner/c', 100);

        // d：写一个 2GB 稀疏文件（使用 node:fs ftruncate）
        const dDir = path.join(tmpDir, 'github/owner/d');
        await fs.ensureDir(dDir);
        const fh = await nodeFs.open(path.join(dDir, 'big'), 'w');
        await fh.truncate(TWO_GB);
        await fh.close();

        const idx: CacheIndex = {
            version: 1,
            updated_at: new Date().toISOString(),
            entries: [
                { key: 'github/owner/a', size_bytes: 100, last_used: daysAgo(0) },
                { key: 'github/owner/b', size_bytes: 100, last_used: daysAgo(31) },
                { key: 'github/owner/c', size_bytes: 100, last_used: daysAgo(60) },
                { key: 'github/owner/d', size_bytes: TWO_GB, last_used: daysAgo(1) },
            ],
        };
        await saveCacheIndex(idx);
    }

    it('默认 maxBytes=5GB 时只删 b/c（stale）；a/d 保留', async () => {
        await buildFixture();

        const result = await gcCache({ maxBytes: 5 * 1024 * 1024 * 1024, staleDays: 30 });

        const removedKeys = result.removed.map((r: { key: string }) => r.key).sort();
        expect(removedKeys).toEqual(['github/owner/b', 'github/owner/c']);
        expect(result.removed.every((r: { reason: string }) => r.reason === 'stale')).toBe(true);

        const idx = await loadCacheIndex();
        const keys = idx.entries.map((e: { key: string }) => e.key).sort();
        expect(keys).toEqual(['github/owner/a', 'github/owner/d']);
    });

    it('maxBytes=1GB 时除 stale 外，d 因超容也被淘汰', async () => {
        await buildFixture();

        const ONE_GB = 1024 * 1024 * 1024;
        const result = await gcCache({ maxBytes: ONE_GB, staleDays: 30 });

        const removedKeys = result.removed.map((r: { key: string }) => r.key).sort();
        expect(removedKeys).toContain('github/owner/b');
        expect(removedKeys).toContain('github/owner/c');
        expect(removedKeys).toContain('github/owner/d');

        const staleCount = result.removed.filter((r: { reason: string }) => r.reason === 'stale').length;
        const overCapCount = result.removed.filter((r: { reason: string }) => r.reason === 'over-cap').length;
        expect(staleCount).toBe(2);
        expect(overCapCount).toBe(1);

        const idx = await loadCacheIndex();
        const keys = idx.entries.map((e: { key: string }) => e.key);
        expect(keys).toEqual(['github/owner/a']);
    });

    it('ignores an invalid TEAMAI_CACHE_MAX_BYTES numeric prefix', async () => {
        await makeRepoDir(tmpDir, 'github/owner/recent', 100);
        await saveCacheIndex({
            version: 1,
            updated_at: new Date().toISOString(),
            entries: [
                { key: 'github/owner/recent', size_bytes: 100, last_used: daysAgo(0) },
            ],
        });
        process.env.TEAMAI_CACHE_MAX_BYTES = '12abc';

        const result = await gcCache({ staleDays: 30 });

        expect(result.removed).toEqual([]);
        expect(await fs.pathExists(path.join(tmpDir, 'github/owner/recent'))).toBe(true);
    });

    it('dryRun=true 不动盘', async () => {
        await buildFixture();

        const result = await gcCache({ maxBytes: 5 * 1024 * 1024 * 1024, staleDays: 30, dryRun: true });

        // b/c 应被报告为 removed，但不删盘
        expect(result.removed.length).toBeGreaterThanOrEqual(2);

        // 磁盘上 b/c 仍存在
        expect(await fs.pathExists(path.join(tmpDir, 'github/owner/b'))).toBe(true);
        expect(await fs.pathExists(path.join(tmpDir, 'github/owner/c'))).toBe(true);

        // 索引不变（dryRun 下不写盘）
        const idx = await loadCacheIndex();
        expect(idx.entries).toHaveLength(4);
    });

    it('getCacheStatus：索引中存在但磁盘已删的 entry 被自愈', async () => {
        // 构造一个索引，指向不存在的目录
        const idx: CacheIndex = {
            version: 1,
            updated_at: new Date().toISOString(),
            entries: [
                { key: 'github/owner/exists', size_bytes: 100, last_used: daysAgo(0) },
                { key: 'github/owner/gone', size_bytes: 200, last_used: daysAgo(0) },
            ],
        };
        // 只创建 exists 目录
        await makeRepoDir(tmpDir, 'github/owner/exists', 100);
        await saveCacheIndex(idx);

        const status = await getCacheStatus();

        // gone 被自愈删除
        expect(status.entryCount).toBe(1);
        expect(status.entries[0].key).toBe('github/owner/exists');

        // 索引已持久化
        const saved = await loadCacheIndex();
        expect(saved.entries).toHaveLength(1);
    });

    it('reports a failed deletion with an English reason', async () => {
        await makeRepoDir(tmpDir, 'github/owner/stale', 100);
        await saveCacheIndex({
            version: 1,
            updated_at: new Date().toISOString(),
            entries: [{ key: 'github/owner/stale', size_bytes: 100, last_used: daysAgo(60) }],
        });
        const removeSpy = vi.spyOn(fs, 'remove').mockRejectedValueOnce(new Error('EPERM'));
        try {
            const result = await gcCache({ staleDays: 30 });
            expect(result.skipped).toEqual([{ key: 'github/owner/stale', reason: 'failed to delete: Error: EPERM' }]);
        } finally {
            removeSpy.mockRestore();
        }
    });

    it.each([false, true].flatMap((dryRun) => ['stale', 'over-cap'].flatMap((reason) =>
        ['.', '..', '../outside'].map((key) => ({ dryRun, reason, key })),
    )))('keeps an unsafe $key path during $reason cleanup (dry run: $dryRun)', async ({ dryRun, reason, key }) => {
        const cacheRoot = path.join(tmpDir, 'cache');
        process.env.TEAMAI_CACHE_DIR = cacheRoot;
        const target = path.resolve(cacheRoot, key);
        expect([tmpDir, cacheRoot, path.join(tmpDir, 'outside')]).toContain(target);
        await fs.ensureDir(target);
        const marker = path.join(target, 'keep.txt');
        await fs.writeFile(marker, 'keep this data');
        const entry = { key, size_bytes: 64, last_used: daysAgo(reason === 'stale' ? 60 : 0) };
        await saveCacheIndex({ version: 1, updated_at: new Date().toISOString(), entries: [entry] });

        const result = await gcCache({ dryRun, maxBytes: reason === 'stale' ? 1000 : 1 });

        expect(result.removed).toEqual([]);
        expect(result.skipped).toEqual([expect.objectContaining({ key })]);
        expect(await fs.readFile(marker, 'utf8')).toBe('keep this data');
        expect((await loadCacheIndex()).entries).toEqual([entry]);
    });

    it.each([false, true].flatMap((dryRun) => ['stale', 'over-cap'].map((reason) => ({ dryRun, reason }))))(
        'keeps a repository reached through an escaping link during $reason cleanup (dry run: $dryRun)',
        async ({ dryRun, reason }) => {
            const cacheRoot = path.join(tmpDir, 'cache');
            const outside = path.join(tmpDir, 'outside');
            await fs.ensureDir(cacheRoot);
            await fs.ensureDir(path.join(outside, 'repo'));
            await fs.symlink(outside, path.join(cacheRoot, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
            process.env.TEAMAI_CACHE_DIR = cacheRoot;
            const marker = path.join(outside, 'repo', 'keep.txt');
            await fs.writeFile(marker, 'keep this data');
            const key = 'linked/repo';
            await saveCacheIndex({ version: 1, updated_at: new Date().toISOString(), entries: [
                { key, size_bytes: 64, last_used: daysAgo(reason === 'stale' ? 60 : 0) },
            ] });

            const result = await gcCache({ dryRun, maxBytes: reason === 'stale' ? 1000 : 1 });

            expect(result.removed).toEqual([]);
            expect(result.skipped).toEqual([expect.objectContaining({ key })]);
            expect(await fs.readFile(marker, 'utf8')).toBe('keep this data');
        },
    );

    it.each([false, true])('cleans a valid nested-group cache entry (dry run: %s)', async (dryRun) => {
        const key = 'gitlab/team/subgroup/repo';
        const directory = await makeRepoDir(tmpDir, key, 64);
        await saveCacheIndex({ version: 1, updated_at: new Date().toISOString(), entries: [
            { key, size_bytes: 64, last_used: daysAgo(60) },
        ] });

        const result = await gcCache({ dryRun });

        expect(result.removed).toEqual([{ key, size_bytes: 64, reason: 'stale' }]);
        expect(result.skipped).toEqual([]);
        expect(await fs.pathExists(directory)).toBe(dryRun);
    });

    describe('verbose output', () => {
        const CJK = /[\u3000-\u303f\u4e00-\u9fff\uff00-\uffef]/;
        let lines: string[];

        beforeEach(() => {
            _setLogFilePath(path.join(tmpDir, 'debug.log'));
            setVerbose(true);
            lines = [];
            vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
                lines.push(args.join(' '));
            });
        });

        afterEach(() => {
            vi.restoreAllMocks();
            setVerbose(false);
            _resetState();
        });

        it('explains a failed deletion in English under -v', async () => {
            await makeRepoDir(tmpDir, 'github/owner/stale', 100);
            await saveCacheIndex({
                version: 1,
                updated_at: new Date().toISOString(),
                entries: [{ key: 'github/owner/stale', size_bytes: 100, last_used: daysAgo(60) }],
            });
            vi.spyOn(fs, 'remove').mockRejectedValueOnce(new Error('EPERM'));

            await gcCache({ staleDays: 30 });

            const output = lines.join('\n');
            expect(output).toContain('[gc] Failed to delete github/owner/stale, skipping: Error: EPERM');
            expect(output).not.toMatch(CJK);
        });

        it('explains a pruned missing entry in English under -v', async () => {
            await saveCacheIndex({
                version: 1,
                updated_at: new Date().toISOString(),
                entries: [{ key: 'github/owner/gone', size_bytes: 200, last_used: daysAgo(0) }],
            });

            await getCacheStatus();

            const output = lines.join('\n');
            expect(output).toContain('[cache-status] github/owner/gone is no longer on disk; removed it from the index');
            expect(output).not.toMatch(CJK);
        });

        it('explains an unreadable index in English under -v', async () => {
            await fs.writeFile(path.join(tmpDir, '.cache-index.json'), '{"version":2}', 'utf8');

            await loadCacheIndex();

            const output = lines.join('\n');
            expect(output).toContain('[cache-index] Unrecognized index format; using an empty index');
            expect(output).not.toMatch(CJK);
        });
    });
});
