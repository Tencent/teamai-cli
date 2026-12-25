/**
 * Git config that lets a checkout hold a path longer than Windows' `MAX_PATH`.
 * Git reads `core.longpaths` per process, so every command teamai starts
 * carries it: the shared clients as config, and a clone started without
 * simple-git as `-c` arguments ({@link longPathArgs}).
 *
 * It lives here so a source-control provider package (`@teamai/provider-git`)
 * carries it too, without importing `src/`.
 */
export function longPathConfig(platform: NodeJS.Platform = process.platform): string[] {
  return platform === 'win32' ? ['core.longpaths=true'] : [];
}

/** {@link longPathConfig} as command-line arguments, for a `git` started without simple-git. */
export function longPathArgs(platform: NodeJS.Platform = process.platform): string[] {
  return longPathConfig(platform).flatMap((entry) => ['-c', entry]);
}
