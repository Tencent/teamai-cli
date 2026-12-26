import path from 'node:path';
import { unzipSync, type Unzipped } from 'fflate';
import { writeRegularFile } from '@teamai/shared/regular-file';
import { ensureDir, pathExists, remove } from './fs.js';
import { assertWithinRoot } from './path-safety.js';

/** Maximum accepted compressed ZIP archive size (50 MiB). */
export const MAX_ZIP_BYTES = 50 * 1024 * 1024;

/** Maximum accepted total decompressed bytes across all entries in one ZIP archive (50 MiB). */
export const MAX_EXTRACTED_ZIP_BYTES = 50 * 1024 * 1024;

/** Maximum accepted number of entries in one ZIP archive. */
export const MAX_ZIP_ENTRIES = 10_000;

export interface SafeZipLimits {
  readonly maxCompressedBytes?: number;
  readonly maxExtractedBytes?: number;
  readonly maxEntries?: number;
}

const EOCD_SIGNATURE = 0x06054b50;
const CD_FILE_HEADER_SIGNATURE = 0x02014b50;
const EOCD_MIN_LENGTH = 22;
const EOCD_MAX_COMMENT_LENGTH = 65_535;
const CD_HEADER_FIXED_LENGTH = 46;
const ZIP64_SENTINEL_16 = 0xffff;
const ZIP64_SENTINEL_32 = 0xffffffff;

const UNIX_HOST_OS = 3;
const OSX_HOST_OS = 19;
const POSIX_FILE_TYPE_MASK = 0o170000;
const POSIX_SYMLINK_TYPE = 0o120000;
const POSIX_REGULAR_FILE_TYPE = 0o100000;
const POSIX_DIRECTORY_TYPE = 0o040000;

const utf8Decoder = new TextDecoder('utf-8');

/**
 * Reject absolute paths, null bytes, Windows drive prefixes, and `..` traversal
 * across both slash styles so validation behaves identically on POSIX and Windows.
 */
export function assertSafeZipEntryPath(entryPath: string): void {
  if (entryPath.includes('\0')) {
    throw new Error(`path traversal detected in ZIP archive: ${entryPath}`);
  }

  if (entryPath.startsWith('/') || entryPath.startsWith('\\') || /^[A-Za-z]:/.test(entryPath)) {
    throw new Error(`path traversal detected in ZIP archive: ${entryPath}`);
  }

  const trimmed = entryPath.replace(/[/\\]+$/, '');

  if (trimmed.length === 0) return;

  for (const segment of trimmed.split(/[/\\]/)) {
    if (segment === '..') {
      throw new Error(`path traversal detected in ZIP archive: ${entryPath}`);
    }
  }
}

function findEocdOffset(view: DataView, byteLength: number): number {
  const minOffset = Math.max(0, byteLength - EOCD_MIN_LENGTH - EOCD_MAX_COMMENT_LENGTH);

  for (let offset = byteLength - EOCD_MIN_LENGTH; offset >= minOffset; offset--) {
    if (view.getUint32(offset, true) !== EOCD_SIGNATURE) continue;
    const commentLen = view.getUint16(offset + 20, true);

    if (offset + EOCD_MIN_LENGTH + commentLen === byteLength) return offset;
  }

  throw new Error('Invalid ZIP archive: missing End of Central Directory record');
}

/**
 * Inspect Central Directory headers before inflating any entry so symlinks,
 * special files, path traversal, and oversized archives are rejected upfront.
 */
function validateCentralDirectory(
  zip: Uint8Array,
  maxExtractedBytes: number,
  maxEntries: number,
): void {
  if (zip.byteLength < EOCD_MIN_LENGTH) {
    throw new Error('Invalid ZIP archive: truncated file');
  }

  const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
  const eocdOffset = findEocdOffset(view, zip.byteLength);
  const diskNumber = view.getUint16(eocdOffset + 4, true);
  const cdStartDisk = view.getUint16(eocdOffset + 6, true);
  const totalEntries = view.getUint16(eocdOffset + 10, true);
  const cdSize = view.getUint32(eocdOffset + 12, true);
  const cdOffset = view.getUint32(eocdOffset + 16, true);

  if (diskNumber !== 0 || cdStartDisk !== 0) {
    throw new Error('Unsupported multi-disk ZIP archive');
  }

  if (totalEntries === ZIP64_SENTINEL_16 || cdSize === ZIP64_SENTINEL_32 || cdOffset === ZIP64_SENTINEL_32) {
    throw new Error('Unsupported ZIP64 archive');
  }

  if (totalEntries > maxEntries) {
    throw new Error(`ZIP archive exceeds maximum entry count of ${maxEntries}`);
  }

  const cdEnd = cdOffset + cdSize;

  if (cdEnd > eocdOffset) {
    throw new Error('Invalid ZIP archive: central directory extends past End of Central Directory');
  }

  let offset = cdOffset;
  let declaredTotalBytes = 0;

  for (let index = 0; index < totalEntries; index++) {
    if (offset + CD_HEADER_FIXED_LENGTH > cdEnd) {
      throw new Error('Invalid ZIP archive: truncated central directory entry');
    }

    if (view.getUint32(offset, true) !== CD_FILE_HEADER_SIGNATURE) {
      throw new Error('Invalid ZIP archive: invalid central directory signature');
    }

    const versionMadeBy = view.getUint16(offset + 4, true);
    const uncompressedSize = view.getUint32(offset + 24, true);
    const nameLen = view.getUint16(offset + 28, true);
    const extraLen = view.getUint16(offset + 30, true);
    const commentLen = view.getUint16(offset + 32, true);
    const externalAttr = view.getUint32(offset + 38, true);
    const nextOffset = offset + CD_HEADER_FIXED_LENGTH + nameLen + extraLen + commentLen;

    if (nextOffset > cdEnd) {
      throw new Error('Invalid ZIP archive: central directory entry extends past central directory');
    }

    const name = utf8Decoder.decode(zip.subarray(offset + CD_HEADER_FIXED_LENGTH, offset + CD_HEADER_FIXED_LENGTH + nameLen));
    assertSafeZipEntryPath(name);

    const hostOs = versionMadeBy >>> 8;

    if (hostOs === UNIX_HOST_OS || hostOs === OSX_HOST_OS) {
      const fileType = (externalAttr >>> 16) & POSIX_FILE_TYPE_MASK;

      if (fileType === POSIX_SYMLINK_TYPE) {
        throw new Error(`Refusing to extract symlink entry from ZIP archive: ${name}`);
      }

      if (fileType !== 0 && fileType !== POSIX_REGULAR_FILE_TYPE && fileType !== POSIX_DIRECTORY_TYPE) {
        throw new Error(`Refusing to extract special file entry from ZIP archive: ${name}`);
      }
    }

    declaredTotalBytes += uncompressedSize;

    if (declaredTotalBytes > maxExtractedBytes) {
      throw new Error(`ZIP archive exceeds maximum extracted size of ${maxExtractedBytes} bytes`);
    }

    offset = nextOffset;
  }
}

/**
 * Validate and decompress a ZIP archive in memory without shelling out to an
 * external binary. Rejects symlinks, special files, path traversal, and archives
 * exceeding size or entry limits.
 */
export function readSafeZipEntries(zip: Uint8Array, limits: SafeZipLimits = {}): Unzipped {
  const maxCompressedBytes = limits.maxCompressedBytes ?? MAX_ZIP_BYTES;
  const maxExtractedBytes = limits.maxExtractedBytes ?? MAX_EXTRACTED_ZIP_BYTES;
  const maxEntries = limits.maxEntries ?? MAX_ZIP_ENTRIES;

  if (zip.byteLength > maxCompressedBytes) {
    throw new Error(`ZIP archive too large: ${zip.byteLength} bytes (max ${maxCompressedBytes})`);
  }

  validateCentralDirectory(zip, maxExtractedBytes, maxEntries);

  let filteredEntries = 0;
  let filteredTotalBytes = 0;
  let entries: Unzipped;

  try {
    entries = unzipSync(zip, {
      filter: (file) => {
        assertSafeZipEntryPath(file.name);
        filteredEntries += 1;

        if (filteredEntries > maxEntries) {
          throw new Error(`ZIP archive exceeds maximum entry count of ${maxEntries}`);
        }

        filteredTotalBytes += file.originalSize;

        if (filteredTotalBytes > maxExtractedBytes) {
          throw new Error(`ZIP archive exceeds maximum extracted size of ${maxExtractedBytes} bytes`);
        }

        return true;
      },
    });
  } catch (error) {
    if (error instanceof Error && (
      error.message.includes('path traversal')
      || error.message.includes('symlink')
      || error.message.includes('special file')
      || error.message.includes('maximum extracted size')
      || error.message.includes('maximum entry count')
    )) {
      throw error;
    }

    throw new Error(`failed to unzip package: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }

  // Re-check actual decompressed lengths in case headers understated sizes.
  let actualTotalBytes = 0;

  for (const [entryPath, bytes] of Object.entries(entries)) {
    assertSafeZipEntryPath(entryPath);
    actualTotalBytes += bytes.byteLength;

    if (actualTotalBytes > maxExtractedBytes) {
      throw new Error(`ZIP archive exceeds maximum extracted size of ${maxExtractedBytes} bytes`);
    }
  }

  return entries;
}

/**
 * Safely extract a ZIP archive into `extractDir`, preserving raw bytes and
 * rejecting symlinks, traversal, and oversized payloads.
 */
export async function extractSafeZipToDir(
  zip: Uint8Array,
  extractDir: string,
  limits: SafeZipLimits = {},
): Promise<void> {
  const entries = readSafeZipEntries(zip, limits);
  const resolvedRoot = path.resolve(extractDir);
  const existed = await pathExists(resolvedRoot);
  await ensureDir(resolvedRoot);

  try {
    for (const [entryPath, bytes] of Object.entries(entries)) {
      if (entryPath.endsWith('/') || entryPath.endsWith('\\')) continue;

      const normalized = entryPath.replaceAll('\\', '/');
      const outPath = path.resolve(resolvedRoot, normalized);
      assertWithinRoot(resolvedRoot, outPath, `path traversal detected in ZIP archive: ${entryPath}`);

      if (outPath === resolvedRoot) {
        throw new Error(`path traversal detected in ZIP archive: ${entryPath}`);
      }

      await ensureDir(path.dirname(outPath));
      await writeRegularFile(outPath, bytes);
    }
  } catch (error) {
    if (!existed) {
      await remove(resolvedRoot).catch(() => undefined);
    }

    throw error;
  }
}
