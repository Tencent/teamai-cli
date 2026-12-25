# Adding a Git provider

Maintainer notes on the provider layer. The user-facing behavior of each provider (authentication, detection, supported operations) is in the [Git Providers](../guide/providers.md) guide page.

## CLI resolution and launching (cross-platform)

The GitHub and CNB providers delegate their operations to the platform's own CLI, so they share one resolution and launch path ([`packages/shared/src/cli-path.ts`](../../packages/shared/src/cli-path.ts)):

- **Resolution**: `resolveCliPath(cmd)` uses the native `where` on Windows. On macOS / Linux it checks the caller's current PATH with `which`, then tries `bash -lc` and `zsh -lc` for tools configured by a login shell. It returns an absolute path that **exists and can be launched**, or `null`.
  - `which` cannot be used on Windows: it comes from Git Bash / WSL and returns MSYS-style paths (`/c/Program Files/GitHub CLI/gh`), which Node reads as `C:\c\...`, so `existsSync` is always false and `spawn` fails with ENOENT. The symptom was `isGhInstalled()` answering "installed" while every `ghExec()` failed silently with status 1 and an **empty stderr**.
  - In the output of `where`, the extension-less shim npm generates often comes before the `.cmd`; `pickWindowsCommand()` accepts only `.exe` / `.cmd` / `.bat`, because CreateProcess cannot start an extension-less file.
- **Launching**: the resolved absolute path is handed to `cross-spawn`. Node's native `spawn` cannot run a `.cmd` directly (`EINVAL`), and `cnb`, installed through npm, exists on Windows only as `.cmd` / `.ps1` with no `.exe`, so "resolvable" and "launchable" must both hold. A missing CLI returns 127 with the reason on stderr instead of a silent status 1.

TGit's `gf` CLI is the exception: it supports only macOS / Linux, and its path is passed as an argument to `bash -c`, so it is left as is.

## Steps

A provider is the `Provider` interface in [`packages/provider-core/src/contract.ts`](../../packages/provider-core/src/contract.ts), and since #1722 each one lives in its own private workspace package under `packages/provider-<name>` (the generic `git` provider is the first moved). Adding a provider with platform API support (Bitbucket, Gitea and the like) takes:

1. A new `packages/provider-<name>/` with a `package.json` (`@teamai/provider-<name>`, `private: true`, `exports: { ".": "./src/index.ts" }`) and `src/index.ts`
2. An implementation of `Provider`, plus `export const provider = { name, hosts, defaultEligible, create } as const satisfies ProviderDefinition` (import `ProviderDefinition` from `@teamai/provider-core/registry`)
3. Registration: add its definition to the registry list in [`src/providers/registry.ts`](../../src/providers/registry.ts) (until `packages/provider-definitions` replaces that list, `src/providers/` is the one place allowed to import a provider package)
4. Unit tests beside the package's `src/index.ts`, modeled on [`packages/provider-git/src/index.test.ts`](../../packages/provider-git/src/index.test.ts)

The [GitCode provider design](../designs/gitcode-provider.md) is a worked example. PRs are welcome.
