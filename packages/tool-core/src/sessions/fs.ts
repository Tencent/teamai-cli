/**
 * fs.ts — cwd encoding and JSONL read/write helpers.
 *
 * Encodes and decodes cwd (each platform encodes the working directory
 * differently), and reads and writes JSONL as a stream. Each platform's store
 * resolves in `sessionStoreDir` (locate.ts).
 */

import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { fileURLToPath } from 'node:url';
import { FsFailureSchema, isPermissionDenied } from '@teamai/shared/fs-failure';
import { z } from 'zod';
import { openRegularFileSync } from '@teamai/shared/regular-file';
import { JsonValueSchema, JsonObjectSchema, type JsonlRecord } from '@teamai/shared/json';
import type { Session } from './ir.js';

// ---------------------------------------------------------------------------
// cwd encode/decode
// ---------------------------------------------------------------------------

/** Decode local file URLs for tools that accept them as session paths. */
export function sessionPathFromFileUrl(value: string, platform: NodeJS.Platform): string {
  if (!value.startsWith('file://')) return value;

  try {
    const url = new URL(value);

    return url.hostname ? value : fileURLToPath(url, { windows: platform === 'win32' });
  } catch {
    return value;
  }
}

/**
 * Resolve cwd to its real path before encoding.
 *
 * On macOS `/tmp` is a symlink to `/private/tmp`, so the same directory has two spellings.
 * AI tools persist `process.cwd()` — the **resolved** path — so writing with the unresolved
 * spelling (for example `--target-cwd /tmp/x`) lands in a directory nobody can read back:
 * the write succeeds, but listing is empty. This matches ide-history.hashWorkspace.
 * If the path does not exist (create-pending case), fall back to the original path.
 */
export function resolveRealCwd(cwd: string): string {
  const resolved = path.resolve(cwd);

  try {
    return fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

/**
 * The project directory Claude Code names after `realCwd`, a cwd with its links resolved: every non-alphanumeric
 * character `-`, so a leading `-`. A name over 200 characters is cut to 200 and gets `-` and Claude Code's 32-bit
 * string hash of the whole cwd over UTF-16 code units, in base 36. It names nothing outside its body, which
 * `fs.test.ts` runs it to check: a fake Claude written as a script carries its source (`String(claudeProjectDirName)`).
 * Example: `/home/user/project` → `-home-user-project`
 *          `/Users/foo/my project` → `-Users-foo-my-project`
 */
export function claudeProjectDirName(realCwd: string): string {
  const encoded = realCwd.replace(/[^a-zA-Z0-9]/g, '-');

  if (encoded.length <= 200) return encoded;
  let hash = 0;

  for (let at = 0; at < realCwd.length; at++) hash = (Math.imul(31, hash) + realCwd.charCodeAt(at)) | 0;

  return `${encoded.slice(0, 200)}-${Math.abs(hash).toString(36)}`;
}

/** Claude Code's project directory name for `cwd`, as {@link claudeProjectDirName} names its resolved path. */
export function encodeCwdClaude(cwd: string): string {
  return claudeProjectDirName(resolveRealCwd(cwd));
}

/**
 * CodeBuddy / Cursor cwd encoding: every non-alphanumeric character → `-`, no leading `-`.
 * Example: `/home/user/project` → `home-user-project`
 *          `/Users/foo/my project` → `Users-foo-my-project`
 */
export function encodeCwdGeneric(cwd: string): string {
  return resolveRealCwd(cwd).replace(/[^a-zA-Z0-9]/g, '-').replace(/^-+/, '');
}

/**
 * CodeBuddy CLI cwd → directory-name encoding: replace separators and drive colons with `-`.
 *
 * The generic version above cannot be used — it turns every non-alphanumeric character
 * into `-`, while CodeBuddy itself **keeps spaces**. In practice `.../Desktop/Code/teamai cli`
 * is stored as `Users-caiwenzhe-Desktop-Code-teamai cli`. The generic version would compute
 * `...-teamai-cli`, so these workspaces never match: listing is empty and reads report
 * "file not found". Project directories that contain spaces are common.
 */
export function encodeCwdCodeBuddy(cwd: string): string {
  const encoded = resolveRealCwd(cwd)
    .replace(/[/\\:]/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/-+/g, '-');

  // CodeBuddy 2.173.0: compressWorkspacePathName keeps short names unchanged,
  // truncates by UTF-8 code point, then hashes every original byte with djb2.
  if (Buffer.byteLength(encoded, 'utf8') <= 255) return encoded;
  let prefix = '';
  let bytes = 0;

  for (const point of encoded) {
    const size = Buffer.byteLength(point, 'utf8');

    if (bytes + size > 180) break;
    bytes += size;
    prefix += point;
  }

  let hash = 5381;

  for (const byte of Buffer.from(encoded, 'utf8')) hash = (hash * 33) ^ byte;

  return `${prefix}-${(hash >>> 0).toString(36)}`;
}

/**
 * Claude Code cwd decoding: cannot be restored exactly (`-` may have come from `/`, a space, and so on),
 * but the directory name itself does not need to become a usable path — it is for display only.
 * Return the original encoded string as the display cwd.
 */
export function decodeCwdClaude(encoded: string): string {
  // Cannot be reversed exactly; return encoded itself (the caller should get the real cwd from session_meta and the like)
  return encoded;
}

/**
 * Best-effort reverse of a Claude Code project directory name → real workspace path.
 *
 * Some Claude Code versions write the encoded directory name (`-Users-foo-project`) straight
 * into the cwd field of the record, so migration cannot get the real workspace: the target cwd
 * can only fall back to "the directory the command is running in", and the session is moved
 * under the wrong project. Restore it by the encoding rule (leading `-` → `/`, remaining `-` → `/`)
 * and check that it exists on disk. If the path itself contains `-` or a space, the restored
 * result will not exist; give up (return undefined).
 */
export function bestEffortDecodeCwdClaude(encoded: string): string | undefined {
  if (!encoded.startsWith('-')) return undefined;
  const candidate = '/' + encoded.slice(1).replace(/-/g, '/');

  try {
    if (!fs.existsSync(candidate)) return undefined;

    if (!fs.statSync(candidate).isDirectory()) return undefined;

    return fs.realpathSync(candidate);
  } catch {
    return undefined;
  }
}

/**
 * CodeBuddy / Cursor cwd decoding: same as above, cannot be restored exactly.
 */
export function decodeCwdGeneric(encoded: string): string {
  return encoded;
}

// ---------------------------------------------------------------------------
// Streaming JSONL read/write
// ---------------------------------------------------------------------------

/** One line of a JSONL transcript: a JSON object, its values not yet read by any platform's schema. */
const JsonlRecordSchema = JsonObjectSchema satisfies z.ZodType<JsonlRecord>;

/** A transcript field read the way `String(value ?? fallback)` reads it: any JSON value, coerced to text. */
export function coercedText(fallback = '') {
  return JsonValueSchema.optional().transform((value) => String(value ?? fallback));
}

/** A transcript field kept only when it holds a string; any other value reads as absent. */
export const OptionalString = z.string().optional().catch(undefined);

/** A message's content as transcripts store it: the text itself, or a list of blocks; anything else reads as absent. */
export const TextOrBlocksSchema = z.union([z.string(), z.array(JsonValueSchema)]).optional().catch(undefined);

export function* readJsonl(filePath: string): Generator<JsonlRecord> {
  let pending: string | undefined;
  let count = 0;

  for (const line of jsonlLines(filePath)) {
    if (!line.trim()) continue;

    if (pending !== undefined) {
      yield JsonlRecordSchema.parse(JSON.parse(pending));
      count++;
    }

    pending = line;
  }

  if (pending === undefined) return;
  let value: unknown;

  try {
    value = JSON.parse(pending);
  } catch (error) {
    if (count === 0) throw error;

    return;
  }

  yield JsonlRecordSchema.parse(value);
}

export function* readJsonlHead(filePath: string, maxLines: number): Generator<JsonlRecord> {
  if (maxLines <= 0) return;
  let count = 0;

  for (const record of readJsonl(filePath)) {
    yield record;

    if (++count >= maxLines) return;
  }
}

/** The lines of a transcript, which must be a regular file: a FIFO a step left at its path would stall the process. */
function* jsonlLines(filePath: string): Generator<string> {
  const fd = openRegularFileSync(filePath);

  try {
    const decoder = new StringDecoder('utf8');
    const chunk = Buffer.alloc(64 * 1024);
    let partial = '';

    for (let read = fs.readSync(fd, chunk); read > 0; read = fs.readSync(fd, chunk)) {
      const parts = (partial + decoder.write(chunk.subarray(0, read))).split('\n');
      partial = parts.pop() ?? '';
      yield* parts;
    }

    yield partial + decoder.end();
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Write a JSONL file, one object per line. Parent directories are created automatically.
 *
 * The lines go to a temp file beside the target, renamed into place, so a crash or a full disk
 * never leaves a truncated transcript a tool would read as the session.
 */
export function writeJsonl<TRecord extends object>(filePath: string, records: Iterable<TRecord>): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const lines: string[] = [];

  for (const record of records) {
    lines.push(JSON.stringify(record));
  }

  const tmpPath = `${filePath}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;

  try {
    fs.writeFileSync(tmpPath, lines.join('\n') + '\n', { encoding: 'utf-8', flag: 'wx' });
    fs.renameSync(tmpPath, filePath);
  } catch (error) {
    fs.rmSync(tmpPath, { force: true });
    throw error;
  }
}

// ---------------------------------------------------------------------------
// Filesystem helpers
// ---------------------------------------------------------------------------

/** When the file was last modified (ISO 8601), or now when it cannot be read. */
export function fileModifiedAt(p: string): string {
  try {
    return fs.statSync(p).mtime.toISOString();
  } catch {
    return new Date().toISOString();
  }
}

export function fileExists(p: string): boolean {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

export function dirExists(p: string): boolean {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Recursively scan a directory for matching files, sorted by modification time descending. A subfolder it has no
 * permission to read, as one another user left in the store, is skipped and handed to `skipped`; any other failure, and
 * a root it cannot read, fails, so the caller can say which folder.
 */
export function scanFiles(rootDir: string, pattern: RegExp, skipped: (folder: string) => void): string[] {
  if (!dirExists(rootDir)) return [];
  const results: string[] = [];

  const walk = (dir: string) => {
    let entries: fs.Dirent[];

    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (error) {
      const failure = FsFailureSchema.safeParse(error);

      if (dir === rootDir || !failure.success || !isPermissionDenied(failure.data)) throw error;
      skipped(dir);

      return;
    }

    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);

      if (entry.isDirectory()) {
        walk(fullPath);
      } else if (entry.isFile() && pattern.test(entry.name)) {
        results.push(fullPath);
      }
    }
  };

  walk(rootDir);
  results.sort((a, b) => {
    try {
      return fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs;
    } catch {
      return 0;
    }
  });

  return results;
}

// ---------------------------------------------------------------------------
// Safety boundary for archived content (untrusted input)
// ---------------------------------------------------------------------------

/** Only these extensions can be real images worth reading as local files. */
const IMAGE_FILE_RE = /\.(png|jpe?g|gif|webp|bmp)$/i;

/**
 * Whether the local `filePath` inside an image block may be read.
 *
 * A `filePath` in a team archive is untrusted input written by someone else: a forged image
 * block pointing at `~/.ssh/id_rsa` (or any readable file) would, if the write side read it,
 * stuff the file contents as base64 into the restored session — one `session resume` would
 * carry a local file out. Therefore:
 *
 * - If the session came from an archive (`metadata.untrusted`), never read local files; use only in-block data.
 * - Otherwise also require an absolute path plus an image extension, so arbitrary files are not read.
 */
export function mayReadLocalImageFile(
  session: Pick<Session, 'metadata'> | undefined,
  filePath?: string,
): boolean {
  if (!filePath) return false;

  if (!path.isAbsolute(filePath)) return false;

  if (!IMAGE_FILE_RE.test(filePath)) return false;

  return session?.metadata?.untrusted !== true;
}

/**
 * Collapse an arbitrary archive string into a safe file name (for on-disk names under assets/, messages/, and so on).
 *
 * Labels and message ids in an archive are controlled by the pusher. Values such as `../../foo`
 * would become path segments and write through the assets directory. Force basename only, and
 * strip separators and control characters.
 */
export function safeFileName(raw: string, fallback = 'image.png'): string {
  const base = path
    .basename(String(raw ?? '').replace(/\\/g, '/'))
    // oxlint-disable-next-line no-control-regex -- control characters are what this replace strips from file names
    .replace(/[\u0000-\u001f<>:"|?*]/g, '_')
    .replace(/^\.+/, '_')
    .trim();

  return base || fallback;
}

/**
 * Recursively delete a directory (used by delete_session to clean up subdirectories).
 */
export function removeDirRecursive(dirPath: string): void {
  try {
    fs.rmSync(dirPath, { recursive: true, force: true });
  } catch {
    // ignore
  }
}
