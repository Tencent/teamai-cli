import { parse as parseToml } from 'smol-toml';

/** Remove an optional UTF-8 BOM before handing TOML text to smol-toml. */
export function withoutTomlBom(source: string): string {
  return source.replace(/^\uFEFF/, '');
}

/** One key of a table header as TOML allows it to be written: bare, or either way quoted. */
export function tomlKeyPattern(key: string): string {
  const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

  return String.raw`(?:${escaped}|"${escaped}"|'${escaped}')`;
}

/** What follows the `[` of a header made of `keys` (regex patterns): spaces may sit inside the brackets and around dots. */
export function tomlHeaderPattern(keys: readonly string[]): string {
  return String.raw`\s*${keys.join(String.raw`\s*\.\s*`)}\s*`;
}

/** Mask header-like lines inside multiline values, preserving source offsets. */
export function maskValueHeaders(source: string): string {
  return source.replace(/^[ \t]*\[/gm, (header, offset: number) => {
    try {
      // A real table follows a complete TOML prefix; a line inside a multiline value does not.
      parseToml(source.slice(0, offset));

      return header;
    } catch {
      return header.slice(0, -1) + ' ';
    }
  });
}

/**
 * The part of a matched block teamai owns: from its header through its last line
 * that is neither blank nor a comment. A comment after that last key line sits
 * between the block and the next table but was not written by teamai, so it
 * belongs to the member and splicing must leave it in place. A comment between
 * the block's own keys stays inside this extent and goes with the block.
 */
function ownedTomlBlock(text: string): string {
  let end = 0;
  let offset = 0;

  for (const line of text.split('\n')) {
    offset += line.length + 1;
    const trimmed = line.trim();

    if (trimmed === '' || trimmed.startsWith('#')) continue;
    end = Math.min(offset, text.length);
  }

  return text.slice(0, end);
}

/**
 * Matches one `[<path>]` block, from its header to the next table header that
 * is not one of its own sub-tables (e.g. [mcp_servers.<name>.env]), or to
 * end-of-input. End-of-input must be spelled `(?![\s\S])`: JS has no `\z`, and
 * under the `m` flag `$` only means end-of-line, which would truncate the match early.
 */
function tomlTableRe(path: readonly string[]): RegExp {
  const header = tomlHeaderPattern(path.map(tomlKeyPattern));

  return new RegExp(
    String.raw`^[ \t]*\[${header}\]\s*(?:#.*)?$[\s\S]*?(?=^[ \t]*\[(?!${header}[.\]])|(?![\s\S]))`,
    'm',
  );
}

/**
 * Replace or delete the `[<path>]` block by text surgery, leaving the rest of
 * the file byte-identical (comments included). A written block always ends in
 * a blank line, appended or replaced, so splicing the same block again changes nothing.
 */
export function spliceTomlTable(source: string, path: readonly string[], block: string | null): string {
  const bom = source.startsWith('\uFEFF') ? '\uFEFF' : '';
  source = withoutTomlBom(source);
  const match = maskValueHeaders(source).match(tomlTableRe(path));
  const padded = block === null ? null : block.endsWith('\n') ? block + '\n' : block + '\n\n';

  if (match && match.index !== undefined) {
    const owned = ownedTomlBlock(source.slice(match.index, match.index + match[0].length));
    const before = source.slice(0, match.index);
    const after = source.slice(match.index + owned.length).replace(/^(?:\r?\n)+/, '');

    if (padded === null) return bom + before + after;

    return bom + before + padded + after;
  }

  if (padded === null) return bom + source;
  const sep = source.length === 0 || source.endsWith('\n\n') ? '' : source.endsWith('\n') ? '\n' : '\n\n';

  return bom + source + sep + padded;
}

/** The text of the `[<path>]` block, trimmed to a single trailing newline, or null when the file has none. */
export function tomlTableIn(source: string, path: readonly string[]): string | null {
  source = withoutTomlBom(source);
  const match = maskValueHeaders(source).match(tomlTableRe(path));

  return match === null || match.index === undefined
    ? null
    : ownedTomlBlock(source.slice(match.index, match.index + match[0].length)).trimEnd() + '\n';
}
