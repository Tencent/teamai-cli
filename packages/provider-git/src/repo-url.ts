import type { RepoInfo } from '@teamai/provider-core/contract';

const SUPPORTED_URL_HINT =
  'expected https://host/group/repo.git, ssh://git@host/group/repo.git, or git@host:group/repo.git';

function invalidRepoUrl(reason?: string): Error {
  const detail = reason ? `: ${reason}` : '';

  return new Error(`Invalid Git repo URL${detail} (${SUPPORTED_URL_HINT})`);
}

function parsePath(rawPath: string) {
  const fullPath = rawPath
    .replace(/^\/+/, '')
    .replace(/\/+$/, '');

  const cleanPath = fullPath
    .replace(/\.git$/i, '')
    .replace(/\/+$/, '');

  const segments = cleanPath.split('/').filter(Boolean);

  if (
    segments.length < 2
    || segments.some((segment) => segment === '.' || segment === '..' || /[\s\\]/.test(segment))
  ) {
    throw invalidRepoUrl('repository paths need an owner/group and a repository name');
  }

  const repo = segments[segments.length - 1];
  const owner = segments.slice(0, -1).join('/');

  return { owner, repo, fullPath };
}

function buildRepoInfo(owner: string, repo: string, remoteUrl: string): RepoInfo {
  return {
    owner,
    repo,
    // RepoInfo predates generic Git hosts. For this provider the field stores
    // the canonical clone URL, which may use HTTPS or SSH.
    httpsUrl: remoteUrl,
    projectId: encodeURIComponent(`${owner}/${repo}`),
  };
}

interface ParseOptions {
  allowExistingInsecureOrigin?: boolean;
}

function parseGenericGitRepoInputWithOptions(input: string, options: ParseOptions = {}): RepoInfo {
  const trimmed = input.trim();
  const allowExistingInsecureOrigin = options.allowExistingInsecureOrigin === true;

  if (/^http:\/\//i.test(trimmed) && !allowExistingInsecureOrigin) {
    throw invalidRepoUrl('plain HTTP is not supported; use HTTPS or SSH');
  }

  if (/^https?:\/\//i.test(trimmed) || /^ssh:\/\//i.test(trimmed)) {
    let parsed: URL;

    try {
      parsed = new URL(trimmed);
    } catch {
      throw invalidRepoUrl();
    }

    const httpCredentials = /^https?:$/i.test(parsed.protocol) && (parsed.username || parsed.password);

    if (!parsed.hostname || (!allowExistingInsecureOrigin && (parsed.password || httpCredentials))) {
      throw new Error(
        'Invalid Git repo URL. Do not embed credentials in the URL; '
        + 'configure a Git credential helper or SSH key instead.',
      );
    }

    if (parsed.hostname.startsWith('-')) {
      throw invalidRepoUrl('hostname must not start with "-"');
    }

    if (/^ssh:$/i.test(parsed.protocol) && parsed.username.startsWith('-')) {
      throw invalidRepoUrl('SSH username must not start with "-"');
    }

    if (parsed.search || parsed.hash) {
      throw invalidRepoUrl('query strings and fragments are not supported');
    }

    const { owner, repo, fullPath } = parsePath(parsed.pathname);
    // A pre-existing local origin may contain HTTP Basic credentials. They are
    // needed only by the user's Git config, never by TeamAI configuration.
    const auth = /^ssh:$/i.test(parsed.protocol) && parsed.username ? `${parsed.username}@` : '';
    // Git hosts such as Azure Repos require the clone path without an added .git.
    const remoteUrl = `${parsed.protocol}//${auth}${parsed.host}/${fullPath}`;

    return buildRepoInfo(owner, repo, remoteUrl);
  }

  const scpMatch = trimmed.match(/^([^@\s]+)@([^:\s]+):(.+)$/);

  if (scpMatch) {
    const [, user, host, rawPath] = scpMatch;

    // A colon in the SSH user field means embedded credentials
    // (e.g. "oauth2:token@host:path"); a real SSH login never contains one.
    if (user.includes(':')) {
      throw new Error(
        'Invalid Git repo URL. Do not embed credentials in the URL; '
        + 'configure a Git credential helper or SSH key instead.',
      );
    }

    if (user.startsWith('-') || user.includes('/')) {
      throw invalidRepoUrl('SSH username must not start with "-" or contain "/"');
    }

    if (host.startsWith('-') || host.includes('/')) {
      throw invalidRepoUrl('hostname must not start with "-" or contain "/"');
    }

    const { owner, repo, fullPath } = parsePath(rawPath);
    // A leading slash makes the path absolute on the host instead of relative to the login's home.
    const remotePath = rawPath.startsWith('/') ? `/${fullPath}` : fullPath;

    return buildRepoInfo(owner, repo, `${user}@${host}:${remotePath}`);
  }

  throw invalidRepoUrl();
}

/** Parse a full HTTPS or SSH clone URL for an arbitrary Git host. */
export function parseGenericGitRepoInput(input: string): RepoInfo {
  return parseGenericGitRepoInputWithOptions(input);
}

/**
 * Parse the already-configured `origin` of an installation in self mode.
 *
 * This accepts legacy HTTP and URL userinfo only to identify the existing
 * repository. The returned canonical URL deliberately strips userinfo so
 * TeamAI never persists credentials into config or teamai.yaml.
 */
export function parseGenericGitExistingRemote(input: string): RepoInfo {
  return parseGenericGitRepoInputWithOptions(input, { allowExistingInsecureOrigin: true });
}
