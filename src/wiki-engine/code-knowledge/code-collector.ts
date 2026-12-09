import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { readdir, stat } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { z } from "zod";

import { safeIgnore, toPosix } from "../core/wiki-protocol.js";
import { lenientList } from "@teamai/shared/json";
import { readRegularFile } from "@teamai/shared/regular-file";

const execFileAsync = promisify(execFile);

/**
 * Every git child below is launched with `windowsHide: true`. A parent with no
 * console of its own — a GUI or hook host — makes Windows give the child a new
 * one, which flashes a visible window on every scan. CI has no Windows runner,
 * so the option is the only guard there is.
 */
const GIT_EXEC_OPTIONS = { windowsHide: true } as const;

/**
 * Bumped whenever the set of files collectCode picks up changes (a new
 * extension whitelisted, a skip rule added). An incremental run against a
 * manifest written by an older version skips the git fast path and diffs by
 * sha256 instead, so files the old run never collected surface as added.
 */
export const CODE_COLLECTION_VERSION = 2;

/** A file entry of source-manifest.json; a malformed one reads as null. */
const SourceManifestFileSchema = z.object({
  relativePath: z.string(),
  sha256: z.string(),
  language: z.string().optional().catch(undefined),
}).nullable().catch(null);

/** An MR an import ingested, as source-manifest.json records it. */
const IngestedMrSchema = z.looseObject({ url: z.string(), headSha: z.string().optional(), at: z.string() });

/**
 * source-manifest.json, the baseline an import writes beside its evidence. Every reader treats it as untrusted: a
 * field of the wrong type reads as absent. `project` is compared as it is, so a non-string never names a codebase.
 */
export const SourceManifestSchema = z.object({
  version: z.number().optional().catch(undefined),
  headSha: z.string().optional().catch(undefined),
  cleanCheckout: z.boolean().optional().catch(undefined),
  project: z.unknown().optional(),
  repoUrl: z.string().optional().catch(undefined),
  repoIdentity: z.string().optional().catch(undefined),
  sourceSubdir: z.string().optional().catch(undefined),
  localRootHash: z.string().optional().catch(undefined),
  branch: z.string().optional().catch(undefined),
  lastScan: z.string().optional().catch(undefined),
  files: z.array(SourceManifestFileSchema).optional().catch(undefined),
  ingestedMrs: lenientList(IngestedMrSchema).optional().catch(undefined),
});

export type SourceManifest = z.infer<typeof SourceManifestSchema>;

export interface CodeCollectedFile {
  path: string;
  relativePath: string;
  language: string;
  sha256: string;
  content: string;
  isKeyFile?: boolean;
  repo?: string;
}

export const KEY_FILE_PATTERNS = new Map<string, RegExp[]>([
  ["go", [/main\.go$/, /cmd\/.*\.go$/, /handler.*\.go$/, /server\.go$/, /router\.go$/]],
  ["python", [/main\.py$/, /app\.py$/, /server\.py$/, /routes?\.py$/, /models?\.py$/]],
  ["java", [/Application\.java$/, /Controller\.java$/, /Service\.java$/]],
  ["typescript", [/index\.ts$/, /server\.ts$/, /app\.ts$/, /router\.ts$/]],
  ["rust", [/main\.rs$/, /lib\.rs$/, /mod\.rs$/]],
  ["swift", [/main\.swift$/, /App\.swift$/, /Package\.swift$/]],
  ["scala", [/Main\.scala$/, /App\.scala$/]]
]);

export function isKeyFile(relativePath: string, language: string): boolean {
  const patterns = KEY_FILE_PATTERNS.get(language);

  if (!patterns) return false;

  return patterns.some((pattern) => pattern.test(relativePath));
}

export interface CodeCollectionManifest {
  schemaVersion: "team-wiki.code-collection.v1";
  root: string;
  commit?: string;
  collectedAt: string;
  files: Array<Omit<CodeCollectedFile, "content">>;
}

export interface CollectCodeOptions {
  root: string;
  maxFiles?: number;
  includeTests?: boolean;
  changedFiles?: string[];
}

export async function collectCode(options: CollectCodeOptions): Promise<{ manifest: CodeCollectionManifest; files: CodeCollectedFile[]; totalCandidates: number }> {
  const root = path.resolve(options.root);
  const filePaths: string[] = [];
  await walk(root, filePaths, options.includeTests ?? false);

  // Sort: key files first, then by directory depth (shallow first)
  let filtered = filePaths.sort((a, b) => {
    const relA = toPosix(path.relative(root, a));
    const relB = toPosix(path.relative(root, b));
    const langA = languageFor(a);
    const langB = languageFor(b);
    const keyA = isKeyFile(relA, langA) ? 0 : 1;
    const keyB = isKeyFile(relB, langB) ? 0 : 1;

    if (keyA !== keyB) return keyA - keyB;
    const depthA = relA.split('/').length;
    const depthB = relB.split('/').length;

    if (depthA !== depthB) return depthA - depthB;

    return relA.localeCompare(relB);
  });

  // Filter to only changed files if specified
  if (options.changedFiles && options.changedFiles.length > 0) {
    const changedSet = new Set(options.changedFiles.map((f) => toPosix(f)));
    filtered = filtered.filter((fp) => {
      const relativePath = toPosix(path.relative(root, fp));

      return changedSet.has(relativePath);
    });
  }

  const limited = filtered.slice(0, options.maxFiles ?? 200);
  const files: CodeCollectedFile[] = [];

  for (const filePath of limited) {
    const content = await readRegularFile(filePath, "utf8");
    const relativePath = toPosix(path.relative(root, filePath));
    const language = languageFor(filePath);
    files.push({
      path: filePath,
      relativePath,
      language,
      sha256: createHash("sha256").update(content).digest("hex"),
      content,
      isKeyFile: isKeyFile(relativePath, language)
    });
  }

  return {
    manifest: {
      schemaVersion: "team-wiki.code-collection.v1",
      root,
      commit: await gitCommit(root),
      collectedAt: new Date().toISOString(),
      files: files.map(({ content: _content, ...file }) => file)
    },
    files,
    totalCandidates: filtered.length
  };
}

async function walk(directory: string, results: string[], includeTests: boolean): Promise<void> {
  if (safeIgnore(directory)) {
    return;
  }

  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const fullPath = path.join(directory, entry.name);

    if (safeIgnore(fullPath) || (!includeTests && isTestPath(fullPath))) {
      continue;
    }

    if (entry.isDirectory()) {
      await walk(fullPath, results, includeTests);
    } else if (entry.isFile() && isCodeFile(fullPath) && (await stat(fullPath)).size < 256_000) {
      results.push(fullPath);
    }
  }
}

export function isCodeFile(filePath: string): boolean {
  return LANGUAGE_BY_EXTENSION.has(path.extname(filePath).toLowerCase());
}

function isTestPath(filePath: string): boolean {
  return /(^|\/|\\)(test|tests|__tests__|fixtures)(\/|\\)|\.test\.|\.spec\./u.test(filePath);
}

const LANGUAGE_BY_EXTENSION = new Map<string, string>([
  [".ts", "typescript"], [".tsx", "typescript"], [".js", "javascript"], [".jsx", "javascript"],
  [".mjs", "javascript"], [".cjs", "javascript"],
  [".py", "python"], [".go", "go"], [".rs", "rust"], [".java", "java"], [".swift", "swift"], [".scala", "scala"],
  [".json", "json"], [".yaml", "yaml"], [".yml", "yaml"],
  [".toml", "toml"], [".sql", "sql"], [".conf", "toml"], [".ini", "toml"],
]);

function languageFor(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();

  return LANGUAGE_BY_EXTENSION.get(ext) ?? "text";
}

/** Unchanged bytes still need extraction when the previous scan used a different language. */
export function hasOutdatedLanguages(manifest: SourceManifest): boolean {
  return manifest.files?.some(file => file?.language !== undefined && file.language !== languageFor(file.relativePath)) ?? false;
}

export async function gitCommit(root: string): Promise<string | undefined> {
  try {
    const { stdout } = await execFileAsync("git", ["-C", root, "rev-parse", "HEAD"], GIT_EXEC_OPTIONS);

    return stdout.trim() || undefined;
  } catch {
    return undefined;
  }
}

/**
 * Report whether the git working tree is clean for extraction.
 * Returns false when git is unavailable, so callers
 * treat "unknown" as dirty and fall back to a full scan.
 */
export async function isWorkingTreeClean(root: string): Promise<boolean> {
  try {
    const { stdout } = await execFileAsync("git", ["-C", root, "status", "--porcelain", "--untracked-files=normal"], GIT_EXEC_OPTIONS);
    const status = stdout.trimEnd();

    // A cached --from-repo checkout carries this untracked sync marker.
    // It is never collected as source and survives a fetch of the next commit.
    return status === "" || status === "?? LAST_SYNC";
  } catch {
    return false;
  }
}

/**
 * Compute changed files between two git commits via `git diff --name-status`.
 *
 * Returns added/changed/deleted relative paths (POSIX-normalized). Renames
 * are decomposed into a delete of the old path and an add of the new path.
 * Returns null when git is unavailable or the diff fails, so callers can
 * fall back to full sha256 comparison.
 */
export async function gitDiffNameStatus(
  root: string,
  oldSha: string,
  newSha: string,
): Promise<{ added: string[]; changed: string[]; deleted: string[] } | null> {
  try {
    const { stdout } = await execFileAsync("git", ["-C", root, "-c", "core.quotePath=false", "diff", "--name-status", "-M", "-C", oldSha, newSha], GIT_EXEC_OPTIONS);
    const added: string[] = [];
    const changed: string[] = [];
    const deleted: string[] = [];

    for (const line of stdout.split("\n")) {
      if (!line.trim()) continue;
      const parts = line.split("\t");
      const status = parts[0];

      if (status === "A" && parts.length >= 2) {
        added.push(toPosix(parts[1]));
      } else if (status === "M" && parts.length >= 2) {
        changed.push(toPosix(parts[1]));
      } else if (status === "D" && parts.length >= 2) {
        deleted.push(toPosix(parts[1]));
      } else if (status.startsWith("R") && parts.length >= 3) {
        // rename: old path deleted, new path added
        deleted.push(toPosix(parts[1]));
        added.push(toPosix(parts[2]));
      } else if (status.startsWith("C") && parts.length >= 3) {
        // copy: only the new path is added
        added.push(toPosix(parts[2]));
      }
      // malformed or other status codes are ignored
    }

    added.sort();
    changed.sort();
    deleted.sort();

    return { added, changed, deleted };
  } catch {
    return null;
  }
}

// --- Multi-repo support ---

export interface RepoEntry {
  name: string;
  path: string;
  language?: string; // auto-detected if not provided
}

export interface MultiRepoCollectOptions {
  repos: RepoEntry[];
  maxFilesPerRepo?: number;
  includeTests?: boolean;
}

export interface MultiRepoManifest {
  schemaVersion: "team-wiki.multi-repo.v1";
  repos: Array<RepoEntry & { commit?: string; fileCount: number; primaryLanguage: string }>;
  collectedAt: string;
  totalFiles: number;
}

export async function collectMultiRepo(options: MultiRepoCollectOptions): Promise<{
  manifest: MultiRepoManifest;
  files: CodeCollectedFile[];
}> {
  const allFiles: CodeCollectedFile[] = [];
  const repoDetails: MultiRepoManifest["repos"] = [];

  for (const repo of options.repos) {
    const collection = await collectCode({
      root: repo.path,
      maxFiles: options.maxFilesPerRepo ?? 200,
      includeTests: options.includeTests ?? false
    });

    const repoFiles = collection.files.map((file) => ({ ...file, repo: repo.name }));
    allFiles.push(...repoFiles);

    const primaryLanguage = repo.language ?? detectPrimaryLanguage(repoFiles);
    repoDetails.push({
      name: repo.name,
      path: repo.path,
      language: repo.language,
      commit: collection.manifest.commit,
      fileCount: repoFiles.length,
      primaryLanguage
    });
  }

  return {
    manifest: {
      schemaVersion: "team-wiki.multi-repo.v1",
      repos: repoDetails,
      collectedAt: new Date().toISOString(),
      totalFiles: allFiles.length
    },
    files: allFiles
  };
}

function detectPrimaryLanguage(files: CodeCollectedFile[]): string {
  const counts = new Map<string, number>();

  for (const file of files) {
    if (file.language !== "json" && file.language !== "yaml" && file.language !== "text") {
      counts.set(file.language, (counts.get(file.language) ?? 0) + 1);
    }
  }

  if (counts.size === 0) return "unknown";
  let max = 0;
  let primary = "unknown";

  for (const [lang, count] of counts) {
    if (count > max) {
      max = count;
      primary = lang;
    }
  }

  return primary;
}
