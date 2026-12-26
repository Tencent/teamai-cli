import path from 'node:path';

import fs from 'fs-extra';

import { getUserHome } from '@teamai/shared/home';
import { assertSafePath, assertWithinRoot } from './path-safety.js';
import { readRegularFile } from '@teamai/shared/regular-file';

// ─── Constants ──────────────────────────────────────────

const LAST_SYNC_FILE = 'LAST_SYNC';

// ─── Helpers ────────────────────────────────────────────

/**
 * 返回缓存根目录（可通过 TEAMAI_CACHE_DIR 环境变量覆盖）。
 */
function getCacheRoot(): string {
    return process.env.TEAMAI_CACHE_DIR ?? path.join(getUserHome(), '.teamai', 'cache', 'repos');
}

// ─── Public API ─────────────────────────────────────────

/** Check the current filesystem boundary again immediately before destructive cache operations. */
export function assertSafeRepoCachePath(cacheDir: string): void {
    const root = path.resolve(getCacheRoot());
    const target = path.resolve(cacheDir);
    assertWithinRoot(root, target);

    if (target === root) {
        throw new Error('Invalid repository cache path: expected a repository below the cache root.');
    }

    assertSafePath(target, [root]);
}

/**
 * 计算单仓的本地缓存目录：~/.teamai/cache/repos/<provider>/<owner>/<repo>
 *
 * @param provider  'github' | 'tgit'
 * @param owner     仓库属主（含可能的多级 group，如 'team/sub'）
 * @param repo      仓库名
 */
export function getRepoCacheDir(provider: string, owner: string, repo: string): string {
    const segments = [provider, ...owner.split('/'), repo];

    // URL parsers do not validate filesystem components; clone cleanup deletes this path before fetching.
    if (provider.includes('/') || repo.includes('/') || segments.some((segment) =>
        !segment || /^[. ]+$/.test(segment) || /[\\:]/.test(segment) || segment.includes('\0'))) {
        throw new Error('Invalid repository cache path: expected a provider, owner/group and repository name without traversal segments.');
    }

    const cacheDir = path.join(getCacheRoot(), ...segments);
    assertSafeRepoCachePath(cacheDir);

    return cacheDir;
}

/**
 * 计算单仓 slug（用于产物文件命名）：<provider>__<owner-with-slashes-replaced>__<repo>
 *
 * @param provider  'github' | 'tgit'
 * @param owner     仓库属主（含可能的多级 group）
 * @param repo      仓库名
 */
export function getRepoSlug(provider: string, owner: string, repo: string): string {
    const safeOwner = owner.replace(/\//g, '-');

    return `${provider}__${safeOwner}__${repo}`;
}

/**
 * 写入 LAST_SYNC 文件，记录 commit SHA + ISO 时间。
 *
 * @param cacheDir  本地缓存目录路径
 * @param sha       HEAD commit SHA
 */
export async function writeLastSync(cacheDir: string, sha: string): Promise<void> {
    const isoTs = new Date().toISOString();
    const content = `${sha}\n${isoTs}\n`;
    const file = path.join(cacheDir, '.git', LAST_SYNC_FILE);
    assertSafeRepoCachePath(file);
    await fs.writeFile(file, content, 'utf8');
}

/**
 * 读取 LAST_SYNC 文件；不存在时返回 null。
 *
 * @param cacheDir  本地缓存目录路径
 */
export async function readLastSync(
    cacheDir: string,
): Promise<{ sha: string; ts: string } | null> {
    // A legacy cache has no metadata marker and is refreshed through the normal clone path.
    const filePath = path.join(cacheDir, '.git', LAST_SYNC_FILE);
    const exists = await fs.pathExists(filePath);

    if (!exists) {
        return null;
    }

    const content = await readRegularFile(filePath, 'utf8');
    const lines = content.split('\n').filter((l) => l.trim());

    if (lines.length < 2) {
        return null;
    }

    return { sha: lines[0].trim(), ts: lines[1].trim() };
}

/**
 * 确保缓存父目录存在，返回缓存根路径。
 */
export async function ensureCacheRoot(): Promise<string> {
    const root = getCacheRoot();
    await fs.ensureDir(root);

    return root;
}
