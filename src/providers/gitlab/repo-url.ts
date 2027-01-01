import type { RepoInfo } from '../types.js';

/**
 * Git host for GitLab repos. Defaults to the public platform gitlab.com.
 *
 * Self-hosted / enterprise instances are supported two ways:
 *   - `GITLAB_URL` (standard GitLab env var): used to derive the host, e.g.
 *     `https://gitlab.example.com` → `gitlab.example.com`.
 *   - `TEAMAI_GITLAB_HOST`: direct host override (mirrors TEAMAI_CNB_HOST).
 *   - An explicit full URL in parseRepoInput always wins over both.
 */
export const GITLAB_HOST = resolveGitLabHost();

export function resolveGitLabHost(): string {
  const direct = process.env.TEAMAI_GITLAB_HOST?.trim();

  if (direct) return direct;

  const gitlabUrl = process.env.GITLAB_URL?.trim();

  if (gitlabUrl) {
    try {
      const host = new URL(gitlabUrl).host;

      if (host) return host;
    } catch {
      // ignore malformed GITLAB_URL — fall through to default host
    }
  }

  return 'gitlab.com';
}

/**
 * Hosts whose repositories another registered provider owns. A URL on one of
 * them never names a GitLab repository, self-hosted or not: parsing it here
 * would keep only its path and silently retarget the clone and every API call
 * to the configured GitLab instance (`gitlabRepoClone` rebuilds the clone URL
 * from GITLAB_URL/GITLAB_HOST, not from the input's host). Mirrors the host
 * guards of the Codeup, CNB and GitCode parsers.
 */
const OTHER_PLATFORM_HOSTS: ReadonlySet<string> = new Set([
  'github.com',
  'cnb.cool',
  'gitcode.com',
  'git.woa.com',
  'codeup.aliyun.com',
]);

/** `host` lowercased without its port, when another provider owns it; null otherwise. */
function otherPlatformHost(host: string): string | null {
  const bare = host.toLowerCase().replace(/:\d+$/, '');

  return OTHER_PLATFORM_HOSTS.has(bare) ? bare : null;
}

function refuseOtherPlatform(host: string): Error {
  const bare = otherPlatformHost(host);

  return new Error(
    `Refusing to parse a repo URL on "${bare}" as GitLab: another provider owns that host. `
      + 'Drop --provider gitlab so the URL\'s own provider is used, or pass the URL of the '
      + 'GitLab instance the repository is on (any self-hosted host is supported).',
  );
}

/**
 * Parse user input into a standardized RepoInfo structure for GitLab.
 * Supports:
 *   - Short format: `owner/repo` or `group/subgroup/repo`
 *   - HTTPS URL / SSH URL: host may be any self-hosted GitLab instance
 *   - Self-hosted URLs on any host (derived from GITLAB_URL / TEAMAI_GITLAB_HOST)
 *
 * The owner portion may contain multiple path segments (GitLab supports
 * subgroups), e.g. `group/subgroup/repo`. A URL on a host another provider
 * owns is refused rather than parsed, so its path cannot silently name a
 * same-named repository on the GitLab instance.
 */
export function parseGitLabRepoInput(input: string): RepoInfo {
  const trimmed = stripGitLabRoutePath(input.trim());

  // Full URL — host is taken from the URL itself (covers self-hosted instances).
  const httpsMatch = trimmed.match(/^https?:\/\/([^/]+)\/(.+)\/([^/]+?)(?:\.git)?\/?$/);

  if (httpsMatch) {
    if (otherPlatformHost(httpsMatch[1])) throw refuseOtherPlatform(httpsMatch[1]);

    return buildRepoInfo(httpsMatch[1], httpsMatch[2], httpsMatch[3]);
  }

  const sshMatch = trimmed.match(/^git@([^:]+):(.+)\/([^/]+?)(?:\.git)?\/?$/);

  if (sshMatch) {
    if (otherPlatformHost(sshMatch[1])) throw refuseOtherPlatform(sshMatch[1]);

    return buildRepoInfo(sshMatch[1], sshMatch[2], sshMatch[3]);
  }

  // ssh:// URL. The port is the SSH daemon's, so it stays out of the HTTPS URL.
  const sshUriMatch = trimmed.match(
    /^ssh:\/\/(?:[^@/]+@)?([^/:]+)(?::\d+)?\/(.+)\/([^/]+?)(?:\.git)?\/?$/i,
  );

  if (sshUriMatch) {
    if (otherPlatformHost(sshUriMatch[1])) throw refuseOtherPlatform(sshUriMatch[1]);

    return buildRepoInfo(sshUriMatch[1], sshUriMatch[2], sshUriMatch[3]);
  }

  // Short format: owner/repo or group/subgroup/repo (host = configured default)
  const shortMatch = trimmed.match(
    /^([A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*)\/([A-Za-z0-9_.-]+)$/,
  );

  if (shortMatch) {
    return buildRepoInfo(GITLAB_HOST, shortMatch[1], shortMatch[2]);
  }

  throw new Error(
    `Unrecognized GitLab repo format: "${trimmed}"\n` +
      '  Supported formats:\n' +
      '    owner/repo\n' +
      '    group/subgroup/repo\n' +
      `    https://${GITLAB_HOST}/owner/repo.git\n` +
      `    git@${GITLAB_HOST}:owner/repo.git\n` +
      `    ssh://git@${GITLAB_HOST}:2222/owner/repo.git`,
  );
}

/**
 * Strip GitLab's `/-/` route separator and everything after it.
 *
 * Every GitLab web URL past the project root carries one — `/-/tree/main`,
 * `/-/merge_requests/42`, `/-/blob/...`. Without this, the greedy owner group in
 * the URL patterns happily swallows the route, so pasting a URL straight from
 * the browser yields `owner: 'org/repo/-/tree', repo: 'main'` instead of an
 * error. `/-/` is never a legal part of a namespace or project path.
 */
function stripGitLabRoutePath(input: string): string {
  const marker = input.indexOf('/-/');

  return marker === -1 ? input : input.slice(0, marker);
}

function buildRepoInfo(host: string, owner: string, repo: string): RepoInfo {
  return {
    owner,
    repo,
    httpsUrl: `https://${host}/${owner}/${repo}.git`,
    projectId: encodeURIComponent(`${owner}/${repo}`),
  };
}
