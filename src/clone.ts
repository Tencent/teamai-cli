import { spawn } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';

import fs from 'fs-extra';

import { longPathArgs } from './utils/git.js';
import { getGitHubToken } from './providers/github/gh-cli.js';
import { getGitLabToken } from './providers/gitlab/gitlab-api.js';
import { getGitCodeToken } from './providers/gitcode/gitcode-api.js';
import { getCodeupToken } from './providers/codeup/codeup-api.js';
import { tgitGitCloneUrl } from './providers/tgit/rest-auth.js';
import { log } from '@teamai/shared/log';
import { redactGitCredentials, sanitizeGitUrl } from '@teamai/shared/redact';
import { assertSafeRepoCachePath } from './utils/repo-cache.js';
import { signalChild } from '@teamai/shared/process-group';

// ─── Types ──────────────────────────────────────────────

export interface CloneOpts {
    /** Shallow clone depth，默认 1 */
    depth?: number;
    /** 强制走 SSH，即使 HTTPS token 可用 */
    forceSsh?: boolean;
    /** 强制匿名 HTTPS，即使 token 可用（per-repo auth: public） */
    forceAnonymous?: boolean;
    /** 超时毫秒数，默认 180_000 */
    timeoutMs?: number;
}

export interface CloneResult {
    /** clone 完成后的 HEAD commit SHA */
    sha: string;
    /** 默认分支名 */
    branch: string;
    /** 实际使用的认证方式 */
    cloneMethod: 'https-token' | 'https-anonymous' | 'ssh';
}

// ─── Helpers ────────────────────────────────────────────

/**
 * 判断 url 是否是 SSH 形式（git@ 开头或包含 : 且不含 ://）。
 */
function isSshUrl(url: string): boolean {
    return url.startsWith('git@') || (!url.includes('://') && url.includes(':'));
}

/**
 * 将 HTTP/HTTPS URL 转换为 SSH 格式。
 * 如 https://git.woa.com/HAI/hai_api.git → git@git.woa.com:HAI/hai_api.git
 */
function convertHttpToSsh(url: string): string {
    const match = url.match(/^https?:\/\/([^/]+)\/(.+)$/);

    if (match) {
        return `git@${match[1]}:${match[2]}`;
    }

    return url;
}

/**
 * 将 URL 中的认证信息脱敏，用于日志和错误消息。
 * 替换 https://[anything]@ 为 https://***@
 *
 * @param msg  可能含有 token 的字符串
 * @returns    脱敏后的字符串
 */
export { sanitizeGitUrl };

/**
 * 对日志/错误信息中的 token 进行脱敏。
 */
function redactToken(msg: string): string {
    return redactGitCredentials(msg);
}

/**
 * 构建携带 GitHub token 的 git -c http.extraHeader 参数值。
 * 避免将 token 嵌入 URL，防止其出现在进程列表或日志中。
 *
 * @param token  GitHub token
 * @returns      Authorization header 值，格式为 `Authorization: Basic <base64>`
 */
function buildAuthHeader(token: string, username = 'x-access-token'): string {
    const encoded = Buffer.from(`${username}:${token}`).toString('base64');

    return `Authorization: Basic ${encoded}`;
}

/**
 * 包装 spawn 为 Promise，返回 stdout/stderr/exitCode。
 */
function runCommand(
    cmd: string,
    args: string[],
    opts: { cwd?: string; timeoutMs: number },
): Promise<{ stdout: string; stderr: string; code: number }> {
    return new Promise((resolve, reject) => {
        const child = spawn(cmd, args, {
            windowsHide: true,
            stdio: ['ignore', 'pipe', 'pipe'],
            cwd: opts.cwd,
        });

        let stdout = '';
        let stderr = '';
        // Same split-chunk UTF-8 handling as execCommand in @teamai/shared/exec.
        const stdoutDecoder = new StringDecoder('utf8');
        const stderrDecoder = new StringDecoder('utf8');

        child.stdout.on('data', (chunk: Buffer) => { stdout += stdoutDecoder.write(chunk); });
        child.stderr.on('data', (chunk: Buffer) => { stderr += stderrDecoder.write(chunk); });

        const timer = setTimeout(() => {
            signalChild(child);
            reject(new Error(`Command timed out after ${opts.timeoutMs}ms: ${redactToken(`${cmd} ${args.join(' ')}`)}`));
        }, opts.timeoutMs);

        child.on('close', (code) => {
            clearTimeout(timer);
            resolve({
                stdout: stdout + stdoutDecoder.end(),
                stderr: stderr + stderrDecoder.end(),
                code: code ?? 1,
            });
        });

        child.on('error', (err) => {
            clearTimeout(timer);
            reject(err);
        });
    });
}

/**
 * 在给定目录执行 git 命令，返回 stdout（trim）。
 */
async function gitCmd(
    args: string[],
    cwd: string,
    timeoutMs: number = 30_000,
): Promise<string> {
    const { stdout, stderr, code } = await runCommand('git', args, { cwd, timeoutMs });

    if (code !== 0) {
        throw new Error(`git ${args[0]} failed (exit ${code}): ${redactToken(stderr.trim())}`);
    }

    return stdout.trim();
}

/** The URL a clone uses, how it authenticates, and the header that carries a token. */
interface CloneAuth {
    cloneUrl: string;
    cloneMethod: CloneResult['cloneMethod'];
    extraAuthHeader?: string;
}

/**
 * The URL and auth a clone of `url` uses: SSH, an `http.extraHeader` token, or
 * the URL as given for Git's own credential helper. Shared with
 * {@link remoteHeadSha}, so a dry run asks the remote the way the clone would.
 */
function resolveCloneAuth(
    url: string,
    provider: string,
    opts: { forceSsh: boolean; forceAnonymous: boolean },
): CloneAuth {
    const { forceSsh, forceAnonymous } = opts;
    let cloneUrl = url;
    let cloneMethod: CloneResult['cloneMethod'];
    let extraAuthHeader: string | undefined;

    if (forceSsh || isSshUrl(url)) {
        cloneUrl = isSshUrl(url) ? url : convertHttpToSsh(url);
        cloneMethod = 'ssh';
        log.debug(`shallowClone: cloning over SSH ${cloneUrl}`);
    } else if (forceAnonymous) {
        cloneUrl = url;
        cloneMethod = 'https-anonymous';
        log.debug(`shallowClone: forceAnonymous=true; cloning over anonymous HTTPS ${url}`);
    } else if (provider === 'github') {
        const token = getGitHubToken();

        if (token) {
            cloneUrl = url;
            extraAuthHeader = buildAuthHeader(token);
            cloneMethod = 'https-token';
            log.debug('shallowClone: cloning GitHub repository over HTTPS with token');
        } else {
            cloneUrl = url;
            cloneMethod = 'https-anonymous';
            log.debug('shallowClone: cloning GitHub repository over anonymous HTTPS');
        }
    } else if (provider === 'tgit') {
        // TGit 的 git 协议只认 gf 登录的 OAuth token（oauth2:<token>@ 嵌入 URL）；
        // TGIT_TOKEN PAT 仅用于 REST API,对 git clone 无效,故此处不使用（见 tgitGitCloneUrl）。
        const httpsUrl = url.replace(/^http:\/\//, 'https://');
        const authed = tgitGitCloneUrl(httpsUrl);

        if (authed) {
            cloneUrl = authed;
            cloneMethod = 'https-token';
            log.debug('shallowClone: cloning TGit repository over HTTPS with OAuth token');
        } else {
            cloneUrl = httpsUrl;
            cloneMethod = 'https-anonymous';
            log.debug('shallowClone: no TGit OAuth token; trying anonymous HTTPS');
        }
    } else if (provider === 'gitlab') {
        // GitLab: PAT 走 HTTP Basic（用户名固定 oauth2）。用 http.extraHeader 注入，
        // token 不进 URL。不强制 http→https：自托管实例可能就是 http。
        const token = getGitLabToken();

        if (token) {
            cloneUrl = url;
            extraAuthHeader = buildAuthHeader(token, 'oauth2');
            cloneMethod = 'https-token';
            log.debug('shallowClone: cloning GitLab repository over HTTPS with token');
        } else {
            cloneUrl = url;
            cloneMethod = 'https-anonymous';
            log.debug('shallowClone: no GITLAB_TOKEN; trying anonymous HTTPS');
        }
    } else if (provider === 'gitcode') {
        // GitCode: PAT 走 HTTP Basic（用户名固定 oauth2），用 http.extraHeader 注入，
        // token 不进 URL、不落 .git/config。shallowFetch 会用同样的 header 复用认证
        // （见 fetchAuthHeader），故私有仓的增量 fetch 无需 credential helper 也能成功。
        // 已实机验证：GitCode git 端点拒绝 Bearer，仅认 Basic oauth2。公有云只有 https。
        const token = getGitCodeToken();
        cloneUrl = url.replace(/^http:\/\//, 'https://');

        if (token) {
            extraAuthHeader = buildAuthHeader(token, 'oauth2');
            cloneMethod = 'https-token';
            log.debug('shallowClone: cloning GitCode repository over HTTPS with token');
        } else {
            cloneMethod = 'https-anonymous';
            log.debug('shallowClone: no GITCODE_TOKEN; trying anonymous HTTPS');
        }
    } else if (provider === 'codeup') {
        // Codeup: the PAT goes over HTTP Basic, injected with http.extraHeader so
        // it never enters the URL or .git/config. The service checks only the
        // token — any username with a valid PAT clones (verified live) — so the
        // username is fixed to oauth2, the GitLab/GitCode convention.
        const token = getCodeupToken();
        cloneUrl = url.replace(/^http:\/\//, 'https://');

        if (token) {
            extraAuthHeader = buildAuthHeader(token, 'oauth2');
            cloneMethod = 'https-token';
            log.debug('shallowClone: cloning Codeup repository over HTTPS with token');
        } else {
            cloneMethod = 'https-anonymous';
            log.debug('shallowClone: no CODEUP_TOKEN; trying anonymous HTTPS');
        }
    } else {
        // 其他 provider 依赖 Git 自身的 credential helper / ~/.netrc。
        cloneUrl = url.replace(/^http:\/\//, 'https://');
        cloneMethod = 'https-anonymous';
        log.debug(`shallowClone: cloning ${provider} repository over HTTPS (Git credential helper / ~/.netrc)`);
    }

    return { cloneUrl, cloneMethod, extraAuthHeader };
}

// ─── Public API ─────────────────────────────────────────

async function removeCachedClone(localPath: string): Promise<void> {
    assertSafeRepoCachePath(localPath);
    await fs.remove(localPath);
}

function assertSafeGitRemote(remote: string): void {
    if (!remote || remote.startsWith('-') || /[\0\r\n]/.test(remote)) {
        throw new Error(`Invalid Git remote URL: ${sanitizeGitUrl(remote)}`);
    }
}

/**
 * Shallow clone 远端仓库到指定本地目录。
 *
 * 三层认证策略：
 *   1. forceSsh=true 或 url 是 SSH 形式 → 直接走 SSH
 *   2. github 且能拿到 token → HTTPS + x-access-token 注入
 *   3. 其他 provider 交给 Git credential helper / ~/.netrc 处理；github 无 token 则匿名 HTTPS
 *
 * @param url        仓库 URL（https/ssh 任一）
 * @param localPath  目标目录（存在则先 rm 再 clone）
 * @param provider   Provider name such as 'github', 'tgit', 'cnb', or 'git'
 * @param opts       克隆选项
 */
export async function shallowClone(
    url: string,
    localPath: string,
    provider: string,
    opts?: CloneOpts,
): Promise<CloneResult> {
    const depth = opts?.depth ?? 1;
    const forceSsh = opts?.forceSsh ?? false;
    const forceAnonymous = opts?.forceAnonymous ?? false;
    const timeoutMs = opts?.timeoutMs ?? 180_000;

    const { cloneUrl, cloneMethod, extraAuthHeader } = resolveCloneAuth(url, provider, { forceSsh, forceAnonymous });
    assertSafeGitRemote(cloneUrl);

    // 清理已存在目录
    await removeCachedClone(localPath);
    await fs.ensureDir(localPath);

    // 构建 clone 参数：若有 token 则通过 http.extraHeader 注入，避免 token 出现在 URL 中
    // `-c <key>=<val>` is a git-level option, so it must precede `clone`.
    const cloneArgs: string[] = [...longPathArgs()];

    if (extraAuthHeader) {
        cloneArgs.push('-c', `http.extraHeader=${extraAuthHeader}`);
    }

    cloneArgs.push(
        'clone',
        `--depth=${depth}`,
        '--single-branch',
        '--',
        cloneUrl,
        localPath,
    );

    try {
        const { code, stderr } = await runCommand('git', cloneArgs, { timeoutMs });

        if (code !== 0) {
            // 清理失败的目录
            await removeCachedClone(localPath).catch(() => undefined);
            throw new Error(`git clone failed (exit ${code}): ${redactToken(stderr.trim())}`);
        }
    } catch (err) {
        if (err instanceof Error && err.message.startsWith('git clone failed')) {
            throw err;
        }

        await removeCachedClone(localPath).catch(() => undefined);
        throw err;
    }

    // 获取 HEAD SHA 和分支名
    const sha = await gitCmd(['rev-parse', 'HEAD'], localPath);
    let branch: string;

    try {
        branch = await gitCmd(['rev-parse', '--abbrev-ref', 'HEAD'], localPath);
    } catch {
        branch = 'HEAD';
    }

    log.debug(`shallowClone complete: sha=${sha.slice(0, 8)}, branch=${branch}, method=${cloneMethod}`);

    return { sha, branch, cloneMethod };
}

/**
 * Resolve an `http.extraHeader` auth value for a follow-up `git fetch`, so the
 * token stays out of the remote URL and out of `.git/config` (it is passed
 * per-invocation via `-c`). Mirrors the token providers handled in shallowClone
 * that inject via extraHeader rather than embedding creds in the URL.
 *
 * Returns null when the provider needs no header here: `tgit` already carries an
 * in-URL OAuth credential from clone, and `git` / unknown hosts rely on ambient
 * Git credentials.
 */
function fetchAuthHeader(provider?: string): string | null {
    if (provider === 'github') {
        const token = getGitHubToken();

        return token ? buildAuthHeader(token) : null;
    }

    if (provider === 'gitlab') {
        const token = getGitLabToken();

        return token ? buildAuthHeader(token, 'oauth2') : null;
    }

    if (provider === 'gitcode') {
        const token = getGitCodeToken();

        return token ? buildAuthHeader(token, 'oauth2') : null;
    }

    if (provider === 'codeup') {
        const token = getCodeupToken();

        return token ? buildAuthHeader(token, 'oauth2') : null;
    }

    return null;
}

/**
 * 在已有 clone 目录上执行 git fetch 并 reset 到最新 HEAD（用于 P5.3 增量；P5.1 暂不调用）。
 *
 * @param localPath  本地 clone 目录
 * @param opts       选项。传入 `provider` 时，token 类 provider（github/gitlab/gitcode/codeup）
 *                   会用 `http.extraHeader` 复用认证——私有仓无需 credential helper 即可 fetch，
 *                   且 token 不进 URL / .git/config。
 */
export async function shallowFetch(
    localPath: string,
    opts?: { timeoutMs?: number; provider?: string },
): Promise<{ sha: string }> {
    const timeoutMs = opts?.timeoutMs ?? 180_000;
    assertSafeRepoCachePath(localPath);

    // 获取当前分支
    const branch = await gitCmd(['rev-parse', '--abbrev-ref', 'HEAD'], localPath, timeoutMs);

    // `-c http.extraHeader=` 必须置于 fetch 子命令之前（git-level 选项）。
    const authHeader = fetchAuthHeader(opts?.provider);

    const fetchArgs = authHeader
        ? ['-c', `http.extraHeader=${authHeader}`, 'fetch', '--depth=50', 'origin']
        : ['fetch', '--depth=50', 'origin'];

    await gitCmd(fetchArgs, localPath, timeoutMs);
    assertSafeRepoCachePath(localPath);
    await gitCmd(['reset', '--hard', `origin/${branch}`], localPath, timeoutMs);

    const sha = await gitCmd(['rev-parse', 'HEAD'], localPath);

    return { sha };
}

/**
 * The commit the remote's default branch (HEAD) points at, read with
 * `git ls-remote` and the same auth {@link shallowClone} would use. Nothing is
 * written locally, which is what a dry run needs. With `cachedRepoPath`, query
 * the cached branch at its origin using shallowFetch's auth instead.
 */
export async function remoteHeadSha(
    url: string,
    provider: string,
    opts?: Pick<CloneOpts, 'forceSsh' | 'forceAnonymous' | 'timeoutMs'> & { cachedRepoPath?: string },
): Promise<string> {
    const timeoutMs = opts?.timeoutMs ?? 60_000;
    const cachedRepoPath = opts?.cachedRepoPath;
    let ref = 'HEAD';
    let auth: Omit<CloneAuth, 'cloneMethod'>;

    if (cachedRepoPath) {
        let branch = await gitCmd(['rev-parse', '--abbrev-ref', 'HEAD'], cachedRepoPath, timeoutMs);

        if (branch === 'HEAD') {
            branch = (await gitCmd(['symbolic-ref', 'refs/remotes/origin/HEAD'], cachedRepoPath, timeoutMs))
                .replace('refs/remotes/origin/', '');
        }

        ref = `refs/heads/${branch}`;
        auth = { cloneUrl: 'origin', extraAuthHeader: fetchAuthHeader(provider) ?? undefined };
    } else {
        auth = resolveCloneAuth(url, provider, {
            forceSsh: opts?.forceSsh ?? false,
            forceAnonymous: opts?.forceAnonymous ?? false,
        });
    }

    assertSafeGitRemote(auth.cloneUrl);
    const args = auth.extraAuthHeader ? ['-c', `http.extraHeader=${auth.extraAuthHeader}`] : [];
    args.push('ls-remote', '--', auth.cloneUrl, ref);
    const { stdout, stderr, code } = await runCommand('git', args, { cwd: cachedRepoPath, timeoutMs });

    if (code !== 0) {
        throw new Error(`git ls-remote failed (exit ${code}): ${redactToken(stderr.trim())}`);
    }

    const sha = stdout.trim().split(/\s+/)[0];

    if (!sha && cachedRepoPath) {
        // shallowFetch does not request pruning. A wildcard fetch can retain a
        // deleted branch's origin ref, which its reset still uses. An explicit
        // branch refspec instead fails fetching the deleted branch; configured
        // pruning removes the ref. Both must keep the full-clone fallback.
        const config = await runCommand('git', ['config', '--get-regexp', '^remote\\.origin\\.fetch$'], { cwd: cachedRepoPath, timeoutMs });

        if (config.code !== 0 && config.code !== 1) throw new Error(`Could not read cached fetch settings: ${redactToken(config.stderr.trim())}`);
        const entries = config.stdout.trim().split('\n').map((line) => line.split(/\s+/));
        let prune = await runCommand('git', ['config', '--type=bool', '--get', 'remote.origin.prune'], { cwd: cachedRepoPath, timeoutMs });

        if (prune.code === 1) prune = await runCommand('git', ['config', '--type=bool', '--get', 'fetch.prune'], { cwd: cachedRepoPath, timeoutMs });

        if (prune.code !== 0 && prune.code !== 1) throw new Error(`Could not read cached prune setting: ${redactToken(prune.stderr.trim())}`);

        const requiresDeletedBranch = entries.some(([key, value]) => key === 'remote.origin.fetch'
            && value?.replace(/^\+/, '').split(':')[0] === ref);

        if (!requiresDeletedBranch && prune.stdout.trim() !== 'true') {
            return await gitCmd(['rev-parse', '--verify', ref.replace('refs/heads/', 'refs/remotes/origin/')], cachedRepoPath, timeoutMs);
        }
    }

    if (!sha) throw new Error(`git ls-remote found no ${ref} at ${cachedRepoPath ? 'the cached origin' : sanitizeGitUrl(url)}`);

    return sha;
}
