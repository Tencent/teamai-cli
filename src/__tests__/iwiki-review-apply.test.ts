// -*- coding: utf-8 -*-
/**
 * iwiki review apply 闭环 e2e 测试
 *
 * 验证从 writeSections(review:true) 写入 pending-review.jsonl，
 * 到 reviewCmd(apply:true) 将章节 patch 进 external-knowledge.md 的完整链路。
 * 关键点：patchManagedSection 必须能识别 --from-iwiki 锚点（Blocker 1 修复验证）。
 */

import os from 'node:os';
import path from 'node:path';

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs-extra';
import { readRegularFile } from '@teamai/shared/regular-file';

vi.mock('@teamai/shared/regular-file', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@teamai/shared/regular-file')>();
    return { ...actual, readRegularFile: vi.fn(actual.readRegularFile) };
});

vi.mock('../utils/prompt.js', () => ({
    askQuestion: vi.fn().mockResolvedValue('y'),
    askConfirmation: vi.fn().mockResolvedValue(true),
}));

// ─── Imports (after mocks) ───────────────────────────────

import { writeSections } from '../iwiki-dual.js';
import { reviewCmd } from '../review-cmd.js';
import { getPendingReviewPath, loadPendingReview } from '../review-store.js';

// ─── 常量 ────────────────────────────────────────────────

const AI_OUTPUT = JSON.stringify({
    'business-api': '## 业务接口\n已更新的业务接口内容',
    'external-knowledge': '## 外部知识\n已更新的外部知识内容，由 iwiki 导入',
    'glossary': '| 术语 | 说明 |\n|------|------|\n| alpha | 测试术语 |',
});

/** 含 --from-iwiki 锚点的 external-knowledge.md 骨架内容 */
function buildSkeletonMd(): string {
    return [
        '# 外部知识源',
        '',
        '本文档由 `teamai import --from-iwiki --iwiki-dual` 自动维护。',
        '',
        '<!-- managed-by: import --from-iwiki, section: business-api, source: (pending), syncedAt: (pending) -->',
        '',
        '<!-- /managed-by: business-api -->',
        '',
        '<!-- managed-by: import --from-iwiki, section: external-knowledge, source: (pending), syncedAt: (pending) -->',
        '',
        '<!-- /managed-by: external-knowledge -->',
        '',
        '<!-- managed-by: import --from-iwiki, section: glossary, source: (pending), syncedAt: (pending) -->',
        '',
        '<!-- /managed-by: glossary -->',
    ].join('\n');
}

// ─── 辅助 ────────────────────────────────────────────────

/** write-sections as teamai-import-from-iwiki runs it with --require-review, after the AI tool replied AI_OUTPUT. */
function queueSections(cwd: string) {
    return writeSections({
        source: 'iwiki://456',
        reply: AI_OUTPUT,
        failure: '',
        sectionsDir: path.join(cwd, 'docs', 'team-codebase'),
        reviewDir: cwd,
        review: 'true',
    });
}

async function makeWorkdir(): Promise<string> {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'teamai-iwiki-apply-e2e-'));
    await fs.ensureDir(path.join(tmpDir, '.teamai'));
    return tmpDir;
}

function signal(): { promise: Promise<void>; resolve: () => void } {
    let resolve!: () => void;
    const promise = new Promise<void>((done) => { resolve = done; });
    return { promise, resolve };
}

// ─── Tests ──────────────────────────────────────────────

describe('iwiki review apply 闭环 e2e', () => {
    let cwd: string;
    let originalCwd: string;

    beforeEach(async () => {
        originalCwd = process.cwd();
        process.chdir(await makeWorkdir());
        // The CLI resolves targets from process.cwd(), which can canonicalize symlinked temp paths on macOS.
        cwd = process.cwd();
        vi.clearAllMocks();
    });

    afterEach(async () => {
        vi.restoreAllMocks();
        vi.mocked(readRegularFile).mockReset();
        process.chdir(originalCwd);
        await fs.remove(cwd);
    });

    it('writeSections(review:true) 写入 pending-review.jsonl', async () => {
        await queueSections(cwd);

        const items = await loadPendingReview(cwd);
        expect(items.length).toBeGreaterThan(0);

        const item = items.find((i) => i.target.section === 'external-knowledge');
        expect(item).toBeDefined();
        expect(item?.kind).toBe('codebase-section');
        expect(item?.source).toContain('iwiki://456');
        expect(item?.payload['content']).toContain('外部知识');
    });

    it('creates the first reviewed import only on approval and keeps unapproved sections out (#2081)', async () => {
        const doc = path.join(cwd, 'docs', 'team-codebase', 'external-knowledge.md');
        await queueSections(cwd);
        expect(await fs.pathExists(doc)).toBe(false);
        const items = await loadPendingReview(cwd);
        const first = items.find((item) => item.target.section === 'business-api')!;
        const rejected = items.find((item) => item.target.section === 'glossary')!;

        await reviewCmd({ idArg: first.id, apply: true, dryRun: true });
        expect(await fs.pathExists(path.dirname(doc))).toBe(false);
        expect(await loadPendingReview(cwd)).toHaveLength(3);

        await reviewCmd({ idArg: rejected.id, reject: true });
        expect(await fs.pathExists(doc)).toBe(false);
        await reviewCmd({ idArg: first.id, apply: true });
        expect(await fs.pathExists(doc)).toBe(true);
        const created = await fs.readFile(doc, 'utf8');
        expect(created).toContain('已更新的业务接口内容');
        expect(created).not.toContain('已更新的外部知识内容');
        expect(created).not.toContain('alpha');

        await fs.appendFile(doc, '\nMember note\n');
        await reviewCmd({ allApply: true, maxRisk: 'high' });
        const completed = await fs.readFile(doc, 'utf8');
        expect(completed).toContain('已更新的业务接口内容');
        expect(completed).toContain('已更新的外部知识内容');
        expect(completed).toContain('Member note');
        expect(completed).not.toContain('alpha');
        expect(await loadPendingReview(cwd)).toEqual([]);
    });

    it('does not overwrite a destination created while approval is preparing its directory', async () => {
        const doc = path.join(cwd, 'docs', 'team-codebase', 'external-knowledge.md');
        await queueSections(cwd);
        const item = (await loadPendingReview(cwd))[0];
        vi.spyOn(fs, 'ensureDir').mockImplementation(async (directory) => {
            await fs.mkdir(directory, { recursive: true });
            if (directory === path.dirname(doc)) await fs.writeFile(doc, 'Created by a member');
        });

        await reviewCmd({ idArg: item.id, apply: true });
        expect(await fs.readFile(doc, 'utf8')).toBe('Created by a member');
        expect(await loadPendingReview(cwd)).toHaveLength(3);
    });

    it('reviewCmd(apply:true) 成功 patch --from-iwiki 锚点并写入 body', async () => {
        // 1. 准备带 --from-iwiki 锚点的 external-knowledge.md
        const ekDir = path.join(cwd, 'docs', 'team-codebase');
        await fs.ensureDir(ekDir);
        const ekPath = path.join(ekDir, 'external-knowledge.md');
        await fs.writeFile(ekPath, buildSkeletonMd(), 'utf8');

        // 2. 写入 pending-review 条目（write-sections 在 --require-review 下的产物）
        await queueSections(cwd);

        const items = await loadPendingReview(cwd);
        const item = items.find((i) => i.target.section === 'external-knowledge');
        expect(item).toBeDefined();
        const itemId = item!.id;

        // 3. 执行 review --apply
        await reviewCmd({ idArg: itemId, apply: true });

        // 4. 断言 external-knowledge.md 的 body 确实被 patch（内容包含新文本）
        const patched = await fs.readFile(ekPath, 'utf8');
        expect(patched).toContain('已更新的外部知识内容');
        expect(patched).toContain('由 iwiki 导入');

        // 5. 断言锚点前缀仍保留 --from-iwiki（写入侧锚点不被 patch 成 --from-repo）
        // patchManagedSection 会用 meta.source 重建开锚；此处来源是 iwiki://456
        expect(patched).toContain('--from-iwiki');

        // 6. 断言条目已从 pending-review 移除
        const remaining = await loadPendingReview(cwd);
        expect(remaining.find((i) => i.id === itemId)).toBeUndefined();
    });

    it('keeps both approved sections when two reviews update the same document', async () => {
        const doc = path.join(cwd, 'docs', 'team-codebase', 'external-knowledge.md');
        await fs.outputFile(doc, buildSkeletonMd(), 'utf8');
        await queueSections(cwd);
        const items = await loadPendingReview(cwd);
        const first = items.find((item) => item.target.section === 'business-api')!;
        const second = items.find((item) => item.target.section === 'glossary')!;

        const paused = signal();
        const resume = signal();
        const contended = signal();
        const lock = `${getPendingReviewPath(cwd)}.lock`;
        const { readRegularFile: read } = await vi.importActual<typeof import('@teamai/shared/regular-file')>('@teamai/shared/regular-file');
        let firstDocRead = true;

        vi.mocked(readRegularFile).mockImplementation(async (file, encoding) => {
            if (file === lock) contended.resolve();
            const content = await read(file, encoding);
            if (file === doc && firstDocRead) {
                firstDocRead = false;
                paused.resolve();
                await resume.promise;
            }
            return content;
        });

        const applyingFirst = reviewCmd({ idArg: first.id, apply: true });
        await Promise.race([applyingFirst, paused.promise]);
        const applyingSecond = reviewCmd({ idArg: second.id, apply: true });
        try {
            await Promise.race([applyingSecond, contended.promise]);
        } finally {
            resume.resolve();
        }
        await Promise.all([applyingFirst, applyingSecond]);

        const content = await fs.readFile(doc, 'utf8');
        expect(content).toContain('已更新的业务接口内容');
        expect(content).toContain('| alpha | 测试术语 |');
        expect((await loadPendingReview(cwd)).map((item) => item.target.section)).toEqual(['external-knowledge']);
    });
});
