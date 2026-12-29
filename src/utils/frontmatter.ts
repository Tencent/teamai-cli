import matter from 'gray-matter';
import { z } from 'zod';
import { log } from '@teamai/shared/log';

/** Unquoted YAML dates are Date objects; keep their time when applying age thresholds. */
export const FrontmatterDateSchema = z.union([
    z.string(),
    z.date().transform((date) => date.toISOString()),
]).optional().catch(undefined);

/**
 * A value in parsed frontmatter: one of the values js-yaml's safe schema, which
 * gray-matter parses YAML with, constructs (`!!timestamp` is a Date, `!!binary`
 * a Buffer).
 */
export type FrontmatterValue = string | number | boolean | null | Date | Uint8Array | FrontmatterValue[] | FrontmatterData;

/** A frontmatter mapping: field name to parsed YAML value. */
export interface FrontmatterData {
  [field: string]: FrontmatterValue;
}

/** A value accepted when serializing frontmatter (superset of FrontmatterValue for TOML-derived fields). */
export type FrontmatterInputValue = FrontmatterValue | bigint | FrontmatterInputValue[] | FrontmatterInputData;

/** A frontmatter mapping accepted by {@link stringifyFrontmatter}. */
export interface FrontmatterInputData {
  [field: string]: FrontmatterInputValue;
}

const DISABLED_JS_ENGINE = {
  parse(): never {
    throw new Error('JavaScript frontmatter is disabled.');
  },
  stringify(): never {
    throw new Error('JavaScript frontmatter is disabled.');
  },
};

/**
 * Options passed to every gray-matter call: disables the built-in JavaScript
 * (`eval`) engine for every alias (`js`, `javascript`, case-insensitive) and
 * bypasses gray-matter's module-level cache (which shares mutable `data`
 * references and caches failed parses).
 */
const SAFE_MATTER_OPTIONS = {
  engines: {
    js: DISABLED_JS_ENGINE,
    javascript: DISABLED_JS_ENGINE,
  },
};

/** Convert TOML bigint values into YAML-safe values without changing the input. */
function normalizeFrontmatterValue(value: FrontmatterInputValue): FrontmatterValue {
    // oxlint-disable-next-line teamai/no-runtime-typeof -- bigint is the only accepted input variant that YAML cannot serialize.
    if (typeof value === 'bigint') {
        const number = Number(value);

        return Number.isSafeInteger(number) ? number : value.toString();
    }

    if (Array.isArray(value)) {
        return value.map(normalizeFrontmatterValue);
    }

    if (value === null || value instanceof Date || value instanceof Uint8Array) {
        return value;
    }

    // oxlint-disable-next-line teamai/no-runtime-typeof -- after bigint and array handling, this separates scalar values from recursive maps.
    if (typeof value !== 'object') return value;

    const normalized: FrontmatterData = {};

    for (const [key, nested] of Object.entries(value)) {
        normalized[key] = normalizeFrontmatterValue(nested);
    }

    return normalized;
}

function normalizeFrontmatterData(data: FrontmatterInputData): FrontmatterData {
    const normalized: FrontmatterData = {};

    for (const [key, value] of Object.entries(data)) {
        normalized[key] = normalizeFrontmatterValue(value);
    }

    return normalized;
}

/** Result of splitting a document into its YAML frontmatter and body. */
export interface FrontmatterSplit {
  /** Parsed frontmatter fields. Empty object when absent or unparseable. */
  data: FrontmatterData;
  /** Whether a present frontmatter block parsed to a plain YAML mapping. Meaningful only when `raw` is non-empty. */
  valid: boolean;
  /** Document body after the frontmatter block (any leading BOM removed). */
  body: string;
  /** Verbatim leading frontmatter block including delimiters and trailing newline; '' when absent. */
  raw: string;
}

/**
 * Matches a leading YAML frontmatter block, tolerant of an optional UTF-8 BOM,
 * LF or CRLF line endings, and trailing horizontal whitespace on delimiter lines.
 */
const FRONTMATTER_BLOCK = /^﻿?---[ \t]*\r?\n(?:[^\n]*\n)*?---[ \t]*(?:\r?\n|$)/;

/** Matches a leading line that looks like a frontmatter opening delimiter. */
const OPENING_FENCE = /^﻿?---[ \t]*(?:\r?\n|$)/;

/** Strip a single leading UTF-8 BOM if present. */
function stripBom(text: string): string {
    return text.charCodeAt(0) === 0xFEFF ? text.slice(1) : text;
}

/** YAML mappings parse to plain records; scalars such as timestamps may still be objects. */
function isPlainRecord(value: FrontmatterValue | undefined): value is FrontmatterData {
    if (value === null || value === undefined) return false;
    const prototype = Object.getPrototypeOf(value);

    return prototype === Object.prototype || prototype === null;
}

/**
 * Split a document into frontmatter data, its verbatim raw block, and the body.
 *
 * Handles LF/CRLF line endings and a leading UTF-8 BOM. Never throws: malformed
 * YAML yields an empty `data` object. `raw + body` always reconstructs the input
 * with any leading BOM removed.
 */
export function splitFrontmatter(content: string): FrontmatterSplit {
    const match = content.match(FRONTMATTER_BLOCK);

    if (!match) {
        if (OPENING_FENCE.test(content)) {
            log.warn('Frontmatter block has opening "---" but no closing delimiter; metadata will be ignored');
        }

        return { data: {}, valid: false, body: stripBom(content), raw: '' };
    }

    const rawFull = match[0];
    const body = content.slice(rawFull.length);
    const raw = stripBom(rawFull);
    let data: FrontmatterData = {};
    let valid = false;

    try {
        // Passing options disables gray-matter's module-level cache and its
        // JavaScript eval engine.
        const parsed = matter(raw, SAFE_MATTER_OPTIONS);
        // gray-matter types `data` as `any`; FRONTMATTER_BLOCK admits no
        // language tag on the fence, so it is always YAML from js-yaml's safe
        // schema, i.e. a FrontmatterValue.
        const parsedData: FrontmatterValue | undefined = parsed.data;

        if (!isPlainRecord(parsedData)) {
            return { data: {}, valid: false, body, raw };
        }

        data = { ...parsedData };
        valid = true;
    } catch {
        data = {};
    }

    return { data, valid, body, raw };
}

/** Result of strictly parsing a document's frontmatter and body. */
export interface ParsedMatter {
  data: FrontmatterData;
  content: string;
}

/**
 * Parse frontmatter strictly with gray-matter's JavaScript engine disabled and
 * without its module-level cache.
 *
 * Throws on malformed YAML or `---js` / `---javascript` fences so callers that
 * fall back or report parse errors keep their existing error path; non-mapping
 * YAML roots (scalars, sequences, null) yield an empty data object.
 */
export function parseMatter(content: string): ParsedMatter {
    const parsed = matter(content, SAFE_MATTER_OPTIONS);
    // gray-matter types `data` as `any`; with JavaScript engines disabled,
    // only js-yaml's safe schema and JSON remain, yielding a FrontmatterValue.
    const parsedData: FrontmatterValue | undefined = parsed.data;

    return {
        data: isPlainRecord(parsedData) ? { ...parsedData } : {},
        content: parsed.content,
    };
}

/** Parse frontmatter fields and body from a document. */
export function parseFrontmatter(content: string): Pick<FrontmatterSplit, 'data' | 'body'> {
    const { data, body } = splitFrontmatter(content);

    return { data, body };
}

/** Return the document body with any leading frontmatter block removed. */
export function stripFrontmatter(content: string): string {
    return splitFrontmatter(content).body;
}

/** Report whether a document begins with a YAML frontmatter block. */
export function hasFrontmatter(content: string): boolean {
    return FRONTMATTER_BLOCK.test(content);
}

/**
 * Serialize frontmatter data and a body into a document string.
 *
 * Produces LF-delimited output in the form `---\n<yaml>---\n<body>`.
 * Passes `{ content: body }` so gray-matter never re-parses `body` as
 * frontmatter (which would otherwise run its default engines on a body
 * beginning with `---js`).
 */
export function stringifyFrontmatter(data: FrontmatterInputData, body: string): string {
    return matter.stringify({ content: body }, normalizeFrontmatterData(data), SAFE_MATTER_OPTIONS);
}
