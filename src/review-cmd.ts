// -*- coding: utf-8 -*-
/**
 * review 子命令实现：list / show / apply / reject 待处理项。
 *
 * 支持 --apply / --reject / --all-apply 等操作，apply 时调用 patchManagedSection 落盘。
 */

import path from 'node:path';

import chalk from 'chalk';
import fs from 'fs-extra';
import { z } from 'zod';

import { patchManagedSection } from './section-patcher.js';
import type { GlobalOptions } from './types.js';
import { log } from '@teamai/shared/log';
import {
    decidePendingReview,
    loadPendingReview,
    removePendingReview,
    type PendingReviewItem,
    type ReviewDecision,
    type Risk,
} from './review-store.js';
import { readRegularFile } from '@teamai/shared/regular-file';

// ─── 类型 ────────────────────────────────────────────────

export interface ReviewCmdOptions extends GlobalOptions {
    /** 位置参数：单条 ID（从 commander argument 取） */
    idArg?: string;
    apply?: boolean;
    reject?: boolean;
    reason?: string;
    allApply?: boolean;
    /** --all-apply 时按风险过滤；默认 medium */
    maxRisk?: string;
    json?: boolean;
}

// ─── 风险排序 ────────────────────────────────────────────

const RISK_ORDER: Record<Risk, number> = { high: 0, medium: 1, low: 2 };

function riskAtMost(itemRisk: Risk, ceiling: Risk): boolean {
    return RISK_ORDER[itemRisk] >= RISK_ORDER[ceiling];
}

// ─── 渲染辅助 ────────────────────────────────────────────

function riskColor(risk: Risk): string {
    if (risk === 'high') return chalk.red(risk);

    if (risk === 'medium') return chalk.yellow(risk);

    return chalk.green(risk);
}

function truncate(str: string, maxLen: number): string {
    return str.length > maxLen ? str.slice(0, maxLen - 1) + '…' : str;
}

function renderList(items: PendingReviewItem[]): void {
    const counts = { high: 0, medium: 0, low: 0 };

    for (const item of items) counts[item.risk]++;

    console.log(
        chalk.bold(`[review] ${items.length} items`) +
        ` (high: ${counts.high}, medium: ${counts.medium}, low: ${counts.low})`,
    );

    if (items.length === 0) return;

    const header = [
        'ID'.padEnd(14),
        'RISK'.padEnd(10),
        'KIND'.padEnd(22),
        'TARGET'.padEnd(42),
        'SOURCE',
    ].join('  ');

    console.log(chalk.dim(header));

    for (const item of items) {
        const target = item.target.section
            ? `${truncate(item.target.file, 20)}:${truncate(item.target.section, 18)}`
            : truncate(item.target.file, 40);

        const row = [
            item.id.padEnd(14),
            riskColor(item.risk).padEnd(10 + (riskColor(item.risk).length - item.risk.length)),
            item.kind.padEnd(22),
            truncate(target, 40).padEnd(42),
            truncate(item.source, 30),
        ].join('  ');

        console.log(row);
    }
}

function renderShow(item: PendingReviewItem): void {
    console.log(chalk.bold('─── Pending Review Item ─────────────────'));
    console.log(`  ${chalk.cyan('ID')}:      ${item.id}`);
    console.log(`  ${chalk.cyan('ts')}:      ${item.ts}`);
    console.log(`  ${chalk.cyan('kind')}:    ${item.kind}`);
    console.log(`  ${chalk.cyan('risk')}:    ${riskColor(item.risk)}`);
    console.log(`  ${chalk.cyan('source')}:  ${item.source}`);
    console.log(`  ${chalk.cyan('target')}:`);
    console.log(`    file:    ${item.target.file}`);

    if (item.target.section) {
        console.log(`    section: ${item.target.section}`);
    }

    const content = z.string().safeParse(item.payload['content']).data;

    if (content) {
        console.log(`  ${chalk.cyan('content')}:`);
        const lines = content.split('\n').slice(0, 20);

        for (const line of lines) {
            console.log(`    ${line}`);
        }

        if (content.split('\n').length > 20) {
            console.log(chalk.dim('    ... (truncated)'));
        }
    } else {
        console.log(`  ${chalk.cyan('payload')}: ${JSON.stringify(item.payload)}`);
    }

    console.log(chalk.bold('──────────────────────────────────────────'));
}

// ─── Apply 核心逻辑 ──────────────────────────────────────

async function applyOne(
    cwd: string,
    item: PendingReviewItem,
    dryRun: boolean,
): Promise<ReviewDecision> {
    if (item.kind !== 'codebase-section') {
        return { ok: false, reason: `kind ${item.kind} does not support auto-apply; please handle manually` };
    }

    const { file, section } = item.target;

    if (!section) {
        return { ok: false, reason: 'target.section is missing' };
    }

    const filePath = path.isAbsolute(file) ? file : path.join(cwd, file);
    const exists = await fs.pathExists(filePath);
    const initialContent = z.string().safeParse(item.payload['initialContent']).data;

    if (!exists && initialContent === undefined) {
        return { ok: false, reason: `target file not found: ${filePath}` };
    }

    const oldMd = exists ? await readRegularFile(filePath, 'utf8') : initialContent!;
    const body = String(item.payload['content'] ?? '');

    if (!body) {
        return { ok: false, reason: 'payload.content is empty' };
    }

    try {
        const newMd = patchManagedSection(oldMd, section, body, {
            source: item.source,
            syncedAt: new Date().toISOString(),
        });

        if (!dryRun) {
            if (!exists) await fs.ensureDir(path.dirname(filePath));
            await fs.writeFile(filePath, newMd, { encoding: 'utf8', flag: exists ? 'w' : 'wx' });
        }

        return { ok: true };
    } catch (err) {
        return { ok: false, reason: err instanceof Error ? err.message : String(err) };
    }
}

async function applyReview(cwd: string, item: PendingReviewItem, dryRun: boolean): Promise<ReviewDecision> {
    if (dryRun) return applyOne(cwd, item, true);

    return await decidePendingReview(cwd, item.id, (pending) => applyOne(cwd, pending, false))
        ?? { ok: false, reason: `not found: id="${item.id}"` };
}

// ─── 主入口 ──────────────────────────────────────────────

/**
 * review 子命令主函数，分发 list / show / apply / reject / all-apply 模式。
 */
export async function reviewCmd(opts: ReviewCmdOptions): Promise<1 | undefined> {
    const cwd = process.cwd();
    const { idArg, apply, reject, allApply, maxRisk = 'medium', json: jsonMode, dryRun = false, reason } = opts;

    // Each of these would be dropped by the mode that runs: --all-apply never
    // reads the id and applies instead of rejecting, and no mode records a
    // reason without a rejection. Say so rather than doing something else.
    if (allApply && idArg !== undefined) {
        throw new Error('--all-apply applies every item at or below --max-risk; drop the id');
    }

    if (allApply && reject) {
        throw new Error('--all-apply cannot be combined with --reject');
    }

    if (reason !== undefined && !reject) {
        throw new Error('--reason only applies to --reject');
    }

    // ── all-apply 模式 ────────────────────────────────────
    if (allApply) {
        if (maxRisk !== 'high' && maxRisk !== 'medium' && maxRisk !== 'low') {
            throw new Error('--max-risk must be high, medium, or low');
        }

        const items = await loadPendingReview(cwd);

        const candidates = items.filter(
            (item) => item.kind === 'codebase-section' && riskAtMost(item.risk, maxRisk),
        );

        const skipped = items.filter(
            (item) => item.kind !== 'codebase-section' || !riskAtMost(item.risk, maxRisk),
        );

        const results: Array<{ id: string; ok: boolean; reason?: string }> = [];

        for (const item of candidates) {
            const result = await applyReview(cwd, item, dryRun);

            results.push({ id: item.id, ok: result.ok, reason: result.reason });
        }

        const failed = results.filter((r) => !r.ok);

        if (jsonMode) {
            // JSON.stringify drops an undefined dryRun, so the key appears only in dry runs (same below).
            console.log(JSON.stringify({ results, skipped: skipped.map((s) => s.id), dryRun: dryRun ? true : undefined }));

            return failed.length > 0 ? 1 : undefined;
        }

        const succeeded = results.filter((r) => r.ok);

        const summary = dryRun
            ? `[dry-run] [review] --all-apply: ${succeeded.length} would apply, ${failed.length} failed, ${skipped.length} skipped`
            : `[review] --all-apply done: ${succeeded.length} succeeded, ${failed.length} failed, ${skipped.length} skipped`;

        console.log(chalk.bold(summary));

        for (const fail of failed) {
            console.log(chalk.red(`  ✗ ${fail.id}: ${fail.reason}`));
        }

        for (const skip of skipped) {
            console.log(chalk.dim(`  ○ skipped ${skip.id} (kind=${skip.kind}, risk=${skip.risk})`));
        }

        return failed.length > 0 ? 1 : undefined;
    }

    // ── 无 idArg → list 模式 ──────────────────────────────
    if (!idArg) {
        const items = await loadPendingReview(cwd);
        const sorted = [...items].sort((a, b) => RISK_ORDER[a.risk] - RISK_ORDER[b.risk]);

        if (jsonMode) {
            console.log(JSON.stringify(sorted));

            return;
        }

        renderList(sorted);

        return;
    }

    // ── 有 idArg 先查出条目 ───────────────────────────────
    const items = await loadPendingReview(cwd);
    const item = items.find((i) => i.id === idArg);

    if (!item) {
        log.warn(`[review] not found: id="${idArg}"`);

        if (jsonMode) {
            console.log(JSON.stringify({ ok: false, reason: `not found: id="${idArg}"`, dryRun: dryRun ? true : undefined }));
        }

        return apply ? 1 : undefined;
    }

    // ── reject 模式 ───────────────────────────────────────
    if (reject) {
        if (!dryRun) await removePendingReview(cwd, idArg);

        if (jsonMode) {
            console.log(JSON.stringify({ ok: true, action: 'reject', id: idArg, reason, dryRun: dryRun ? true : undefined }));

            return;
        }

        const why = reason === undefined ? '' : ` — ${reason}`;

        console.log(chalk.yellow(dryRun ? `[dry-run] [review] Would reject: ${idArg}${why}` : `[review] rejected: ${idArg}${why}`));

        return;
    }

    // ── apply 模式 ────────────────────────────────────────
    if (apply) {
        const result = await applyReview(cwd, item, dryRun);

        if (jsonMode) {
            console.log(JSON.stringify({ ok: result.ok, reason: result.reason, id: idArg, dryRun: dryRun ? true : undefined }));

            return result.ok ? undefined : 1;
        }

        if (result.ok) {
            console.log(chalk.green(dryRun
                ? `[dry-run] [review] Would apply: ${idArg} → ${item.target.file}`
                : `[review] applied: ${idArg} → ${item.target.file}`));
        } else {
            console.log(chalk.red(`${dryRun ? '[dry-run] ' : ''}[review] apply failed: ${idArg} — ${result.reason}`));
        }

        return result.ok ? undefined : 1;
    }

    // ── show 模式（默认，无 --apply / --reject）───────────
    if (jsonMode) {
        console.log(JSON.stringify(item));

        return;
    }

    renderShow(item);
}
