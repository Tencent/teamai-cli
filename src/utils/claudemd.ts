import fse from 'fs-extra';
import { readFileSafe, remove, writeFile } from './fs.js';

function sectionBounds(text: string, startMarker: string, endMarker: string) {
    const startIdx = text.indexOf(startMarker);
    const endIdx = text.indexOf(endMarker);

    if (startIdx === -1 && endIdx === -1) return null;

    if (startIdx === -1 || endIdx < startIdx + startMarker.length
        || startIdx !== text.lastIndexOf(startMarker) || endIdx !== text.lastIndexOf(endMarker)) {
        throw new Error(`Ambiguous section markers. Restore one ${startMarker} followed by one ${endMarker}, or remove the broken block by hand`);
    }

    return { startIdx, endIdx };
}

/**
 * Replace one complete section or append it when neither marker exists.
 * Ambiguous markers leave the file untouched and the caller reports the error.
 *
 * @param filePath  Absolute path to the CLAUDE.md file.
 * @param startMarker  Opening marker comment, e.g. `<!-- [teamai:culture:start] -->`.
 * @param endMarker  Closing marker comment.
 * @param block  The full replacement block **including** both markers.
 */
export async function injectClaudeMdSection(
    filePath: string,
    startMarker: string,
    endMarker: string,
    block: string,
): Promise<void> {
    const existing = await readFileSafe(filePath);

    if (existing === null) {
        await writeFile(filePath, block + '\n');

        return;
    }

    const bounds = sectionBounds(existing, startMarker, endMarker);

    const updated = bounds
        ? existing.substring(0, bounds.startIdx) + block + existing.substring(bounds.endIdx + endMarker.length)
        : existing.trimEnd() + '\n\n' + block + '\n';

    await writeFile(filePath, updated);
}

/**
 * Remove a marker-delimited managed section while preserving user content.
 * Returns whether a section was removed. With `deleteIfEmpty`, a file left
 * holding only whitespace is deleted when it opens with the section, as the
 * file `injectClaudeMdSection` created does; a member's file that was empty
 * before the section was appended is left empty instead. A file without the
 * section is never touched.
 */
export async function removeClaudeMdSection(
    filePath: string,
    startMarker: string,
    endMarker: string,
    options: { deleteIfEmpty?: boolean } = {},
): Promise<boolean> {
    const existing = await readFileSafe(filePath);

    if (!existing) return false;

    const bounds = sectionBounds(existing, startMarker, endMarker);

    if (!bounds) return false;
    const { startIdx, endIdx } = bounds;

    const before = existing.substring(0, startIdx).replace(/\n+$/, '\n');
    // A file that opened with this section opens with whatever follows it, so
    // a teamai-created file still reads as teamai's when its next section goes.
    const after = existing.substring(endIdx + endMarker.length).replace(/^\n+/, startIdx === 0 ? '' : '\n');
    const rest = (before + after).trimEnd();

    if (options.deleteIfEmpty && rest.trim() === '') {
        // A link is the member's (a dotfiles setup): it stays, and its target is emptied instead.
        const isLink = (await fse.lstat(filePath).catch(() => null))?.isSymbolicLink() ?? false;

        if (startIdx === 0 && !isLink) await remove(filePath);
        else await writeFile(filePath, '');
    } else {
        await writeFile(filePath, rest + '\n');
    }

    return true;
}
