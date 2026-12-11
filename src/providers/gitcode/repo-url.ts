import type { RepoInfo } from '../types.js';

/**
 * Git host for GitCode repos. Fixed to the public platform gitcode.com — this
 * provider does not support self-hosted GitCode Enterprise (out of scope; see
 * docs/designs/gitcode-provider.md §8). The REST API lives on a *separate*
 * host (api.gitcode.com), handled in gitcode-api.ts.
 */
export const GITCODE_HOST = 'gitcode.com';

/**
 * The host an explicit URL form names (https, ssh:// or scp-style), or null for
 * the bare path form. Mirrors codeup's host check so a URL that names another
 * host's repo is refused rather than silently retargeted.
 */
function urlHost(input: string): string | null {
  const url = /^(?:ssh|https?):\/\/(?:[^@/\s]+@)?([^:/\s]+)/i.exec(input);

  if (url) return url[1].toLowerCase();

  const scp = /^[^@\s]+@([^:\s]+):/i.exec(input);

  return scp ? scp[1].toLowerCase() : null;
}

/**
 * Parse user input into a standardized RepoInfo structure for GitCode.
 *
 * Supports:
 *   - Short format:  `owner/repo`
 *   - HTTPS URL:     `https://gitcode.com/owner/repo(.git)`, tolerating trailing
 *                    web-route segments (`/tree/main`, `/pulls/1`, …)
 *   - SSH URL:       `git@gitcode.com:owner/repo(.git)`
 *
 * GitCode namespaces are single-level (a user or an organization), so exactly
 * two leading path segments are taken as `owner/repo`; anything after is a web
 * route and is ignored. Unlike GitLab there is no subgroup nesting and no `/-/`
 * route separator (GitCode uses GitHub/Gitee-style `/owner/repo/pulls/1`).
 *
 * Accepted forms: `owner/repo`, `https://gitcode.com/owner/repo(.git)`,
 * scp-style `git@gitcode.com:owner/repo(.git)`, and `ssh://` URLs including the
 * port-qualified form GitCode's UI hands out (`ssh://git@gitcode.com:2222/owner/repo.git`).
 * A URL naming another host is refused, never reinterpreted on gitcode.com.
 */
export function parseGitCodeRepoInput(input: string): RepoInfo {
  const trimmed = input.trim();

  // A URL that names another host's repo must not be read as a GitCode path:
  // `init --provider gitcode <foreign URL>` would silently retarget it to
  // gitcode.com, and a same-named repo there is a different real repo. GitHub
  // and TGit refuse such URLs through their anchored patterns, and Codeup
  // refuses them explicitly; only the bare `owner/repo` form, which names no
  // host, falls through.
  const host = urlHost(trimmed);

  if (host !== null && host !== GITCODE_HOST) {
    throw new Error(
      `Refusing to parse a repo URL on "${host}" as GitCode: only ${GITCODE_HOST} is supported.`,
    );
  }

  // Strip a leading scheme+host prefix, then split into path segments. The first
  // two segments are owner/repo; the rest are web-route noise.
  //   - `ssh://[user@]host[:port]/…`  → drop through the first slash after host
  //     (handled before the scp rule; the `[:port]` never contains a `/`)
  //   - `https?://host/…`             → drop scheme+host
  //   - scp-style `user@host:…`       → drop `user@host:`
  const withoutPrefix = trimmed
    .replace(/^ssh:\/\/[^/]+\//i, '')
    .replace(/^https?:\/\/[^/]+\//i, '')
    .replace(/^[^@\s]+@[^:\s]+:/i, '')
    .replace(/^\/+/, '');

  const segs = withoutPrefix.split('/').filter(Boolean);

  if (segs.length >= 2) {
    const owner = segs[0];
    const repo = segs[1].replace(/\.git$/i, '');

    if (owner && repo) {
      return buildRepoInfo(owner, repo);
    }
  }

  throw new Error(
    `Unrecognized GitCode repo format: "${trimmed}"\n` +
      '  Supported formats:\n' +
      '    owner/repo\n' +
      `    https://${GITCODE_HOST}/owner/repo.git\n` +
      `    git@${GITCODE_HOST}:owner/repo.git\n` +
      `    ssh://git@${GITCODE_HOST}:2222/owner/repo.git`,
  );
}

function buildRepoInfo(owner: string, repo: string): RepoInfo {
  return {
    owner,
    repo,
    httpsUrl: `https://${GITCODE_HOST}/${owner}/${repo}.git`,
    // GitCode's API addresses repos by the plain `owner/repo` path (Gitee-style),
    // not a URL-encoded id. Kept for interface parity with other providers.
    projectId: `${owner}/${repo}`,
  };
}
