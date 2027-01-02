/**
 * Shared skill-distribution primitive (issue #1, §二·五).
 *
 * This is the single, global skill-distribution executor. Commands come from the
 * `sync` endpoint (status reporting / the local-agent bypass) and install into
 * the target skills dir (e.g. the agent's own ~/.codebuddy/skills).
 *
 * A skill package is a ZIP whose top level is a single skill directory named
 * after the slug (`<slug>/SKILL.md ...`). We decompress with `fflate` (pure JS,
 * cross-platform) — never the system `unzip`, which is absent on Windows.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { writeRegularFile } from '@teamai/shared/regular-file';
import { z } from 'zod';
import { ensureDir, remove, pathExists, readFileSafe, readJson, writeJson } from './utils/fs.js';
import { assertSafeResourceName, assertWithinRoot } from './utils/path-safety.js';
import { MAX_ZIP_BYTES, readSafeZipEntries } from './utils/safe-zip.js';
import { log } from '@teamai/shared/log';
import { parseFrontmatter } from './utils/frontmatter.js';

/** Command types in the iWiki/clawpro contract. */
export type SkillCommandType = 'install_skill' | 'uninstall_skill' | 'update_skill';

/** A single skill-distribution command (server `skill_distribution_record`). */
export interface SkillCommand {
  /** Command id (int, echoed back in the ack request body). Optional for the pull path. */
  id?: number;
  type: SkillCommandType;
  skill_slug: string;
  /** Target version (required for install/update; optional for uninstall). */
  skill_version?: string;
  /** Temporary, SMH-signed download URL (required for install/update). */
  download_url?: string;
}

/** Optional download host allowlist via env (comma-separated). Empty = allow all. */
function downloadHostAllowlist(): string[] {
  const raw = process.env.TEAMAI_SKILL_DOWNLOAD_HOSTS;

  if (!raw) return [];

  return raw.split(',').map((h) => h.trim()).filter(Boolean);
}

function assertAllowedDownloadHost(downloadUrl: string): void {
  const allow = downloadHostAllowlist();

  if (allow.length === 0) return;
  let host: string;

  try {
    host = new URL(downloadUrl).host;
  } catch {
    throw new Error(`Invalid download_url: ${downloadUrl}`);
  }

  if (!allow.includes(host)) {
    throw new Error(`download_url host "${host}" is not in TEAMAI_SKILL_DOWNLOAD_HOSTS allowlist`);
  }
}

/**
 * Download a skill ZIP. The URL is SMH-signed (auth lives in the query string),
 * so we GET it directly, following 30x redirects, WITHOUT a Bearer header.
 */
async function downloadZip(downloadUrl: string): Promise<Uint8Array> {
  assertAllowedDownloadHost(downloadUrl);
  log.debug(`[skill-command] downloading skill package: ${downloadUrl}`);
  const res = await fetch(downloadUrl, { redirect: 'follow' });

  if (!res.ok) {
    // Surface the server's response body (truncated) + the URL so a failed
    // install is actually diagnosable from debug.log / the ack error field.
    let detail = '';

    try {
      const body = (await res.text()).trim();

      if (body) detail = `: ${body.slice(0, 300)}`;
    } catch {
      // body may be unreadable — best-effort only
    }

    throw new Error(`download failed: HTTP ${res.status}${detail} (url: ${downloadUrl})`);
  }

  const buf = new Uint8Array(await res.arrayBuffer());

  if (buf.byteLength > MAX_ZIP_BYTES) {
    throw new Error(`skill package too large: ${buf.byteLength} bytes`);
  }

  return buf;
}

/**
 * Locate the SKILL.md inside a skill ZIP and return the path prefix that should
 * be stripped when installing. Tolerates the layouts seen in the wild:
 *
 *   1. `<slug>/SKILL.md ...`  → prefix `<slug>/`  (teamai contract)
 *   2. `SKILL.md ...`         → prefix `''`        (flat zip, e.g. skillhub/clawpro)
 *   3. `<anyDir>/SKILL.md`    → prefix `<anyDir>/` (nested dir whose name ≠ slug)
 *
 * Returns null when no SKILL.md is present at all (truly malformed package).
 */
function resolveSkillPrefix(entries: Record<string, Uint8Array>, slug: string): string | null {
  const has = (k: string) => Object.prototype.hasOwnProperty.call(entries, k);

  if (has(`${slug}/SKILL.md`)) return `${slug}/`;

  if (has('SKILL.md')) return '';

  for (const key of Object.keys(entries)) {
    const m = key.match(/^([^/]+)\/SKILL\.md$/);

    if (m) return `${m[1]}/`;
  }

  return null;
}

async function readSkillNameFromExtracted(skillDir: string): Promise<string | null> {
  const content = await readFileSafe(path.join(skillDir, 'SKILL.md'));

  if (!content) return null;
  const { data } = parseFrontmatter(content);
  const name = z.string().safeParse(data['name']).data;

  return name?.trim() || null;
}

function slugMapPath(targetSkillsDir: string): string {
  return path.join(targetSkillsDir, '_slug-map.json');
}

async function readSlugMap(targetSkillsDir: string): Promise<Record<string, string>> {
  return (await readJson<Record<string, string>>(slugMapPath(targetSkillsDir))) ?? {};
}

async function writeSlugMapEntry(targetSkillsDir: string, slug: string, dirName: string): Promise<void> {
  const map = await readSlugMap(targetSkillsDir);
  map[slug] = dirName;
  await writeJson(slugMapPath(targetSkillsDir), map);
}

async function removeSlugMapEntry(targetSkillsDir: string, slug: string): Promise<void> {
  const map = await readSlugMap(targetSkillsDir);

  if (!(slug in map)) return;
  delete map[slug];

  if (Object.keys(map).length === 0) {
    await remove(slugMapPath(targetSkillsDir));
  } else {
    await writeJson(slugMapPath(targetSkillsDir), map);
  }
}

/**
 * Decompress a skill ZIP and install it under `targetSkillsDir/`.
 *
 * The directory name is determined by the SKILL.md `name:` frontmatter field
 * when it differs from the server-provided slug. Falls back to `slug` when the
 * name is missing, empty, or fails safety validation.
 *
 * Returns the actual directory name used (may differ from `slug`).
 */
export async function installSkillZip(
  zip: Uint8Array,
  slug: string,
  targetSkillsDir: string,
): Promise<string> {
  assertSafeResourceName(slug);

  const entries = readSafeZipEntries(zip);

  const prefix = resolveSkillPrefix(entries, slug);

  if (prefix === null) {
    throw new Error(`skill package missing ${slug}/SKILL.md (no SKILL.md found at zip root or under any top-level dir — malformed package)`);
  }

  await ensureDir(targetSkillsDir);

  // Stage extraction into a temp directory inside `targetSkillsDir` (same
  // filesystem for atomic rename) so any mid-extraction failure discards the
  // incomplete output without deleting or corrupting a previously usable version.
  const workDir = await fs.mkdtemp(path.join(targetSkillsDir, `.${slug}-staging-`));
  const stagingDir = path.join(workDir, 'staged');
  const backupDir = path.join(workDir, 'backup');

  try {
    await ensureDir(stagingDir);

    for (const [entryPath, bytes] of Object.entries(entries)) {
      const normalizedEntry = entryPath.replaceAll('\\', '/');

      if (prefix && !normalizedEntry.startsWith(prefix)) continue;

      if (normalizedEntry.endsWith('/')) continue;

      const rel = prefix ? normalizedEntry.slice(prefix.length) : normalizedEntry;

      if (!rel) continue;
      const outPath = path.resolve(stagingDir, rel);
      assertWithinRoot(stagingDir, outPath, `path traversal detected in skill package: ${entryPath}`);

      if (outPath === stagingDir) {
        throw new Error(`path traversal detected in skill package: ${entryPath}`);
      }

      await ensureDir(path.dirname(outPath));
      await writeRegularFile(outPath, bytes);
    }

    // Determine final directory name from SKILL.md name when it differs from the slug.
    const skillName = await readSkillNameFromExtracted(stagingDir);
    let actualDir = slug;

    if (skillName && skillName !== slug) {
      try {
        assertSafeResourceName(skillName);
        actualDir = skillName;
      } catch {
        log.debug(`[skill-command] keeping slug "${slug}" as dir name (SKILL.md name "${skillName}" failed safety check)`);
      }
    }

    const oldMap = await readSlugMap(targetSkillsDir);
    const prevMapped = oldMap[slug];
    const finalDest = path.join(targetSkillsDir, actualDir);
    let backedUp = false;

    if (await pathExists(finalDest)) {
      await fs.rename(finalDest, backupDir);
      backedUp = true;
    }

    try {
      await fs.rename(stagingDir, finalDest);
    } catch (error) {
      if (backedUp) {
        await fs.rename(backupDir, finalDest).catch(() => undefined);
      }

      throw error;
    }

    if (actualDir !== slug) {
      log.debug(`[skill-command] renamed ${slug}/ → ${actualDir}/ (SKILL.md name)`);
      await remove(path.join(targetSkillsDir, slug));
    }

    if (prevMapped && prevMapped !== actualDir && prevMapped !== slug) {
      await remove(path.join(targetSkillsDir, prevMapped));
    }

    await writeSlugMapEntry(targetSkillsDir, slug, actualDir);

    return actualDir;
  } finally {
    await remove(workDir).catch(() => undefined);
  }
}

/**
 * Execute one skill command against a target skills directory.
 *
 * - install_skill / update_skill: download zip → unzip → install to `<slug>/`.
 * - uninstall_skill: remove `<slug>/` (missing dir ⇒ idempotent success).
 *
 * Throws on failure so the caller can ack(failed, error). Never retries.
 */
export async function executeSkillCommand(cmd: SkillCommand, targetSkillsDir: string): Promise<void> {
  assertSafeResourceName(cmd.skill_slug);
  const { type } = cmd;

  switch (type) {
    case 'install_skill':
    case 'update_skill': {
      if (!cmd.download_url) {
        throw new Error(`${cmd.type} requires download_url`);
      }

      const zip = await downloadZip(cmd.download_url);
      const actualDir = await installSkillZip(zip, cmd.skill_slug, targetSkillsDir);
      log.debug(`[skill-command] ${cmd.type} ${cmd.skill_slug}@${cmd.skill_version ?? '?'} → ${targetSkillsDir}/${actualDir}`);

      return;
    }

    case 'uninstall_skill': {
      const dir = path.join(targetSkillsDir, cmd.skill_slug);

      if (await pathExists(dir)) {
        await remove(dir);
      } else {
        const map = await readSlugMap(targetSkillsDir);
        const mapped = map[cmd.skill_slug];

        if (mapped && mapped !== cmd.skill_slug) {
          const mappedDir = path.join(targetSkillsDir, mapped);

          if (await pathExists(mappedDir)) {
            await remove(mappedDir);
          }
        }
      }

      await removeSlugMapEntry(targetSkillsDir, cmd.skill_slug);
      log.debug(`[skill-command] uninstall_skill ${cmd.skill_slug} (from ${targetSkillsDir})`);

      return;
    }

    default: {
      // A server on a newer contract can still send a type this release does not know.
      const unknownType: never = type;
      throw new Error(`unknown skill command type: ${String(unknownType)}`);
    }
  }
}
