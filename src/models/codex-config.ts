import { parse as parseToml, type TomlTable, type TomlValue } from 'smol-toml';
import { JsonValueSchema, type JsonObject, type JsonValue } from '@teamai/shared/json';
import { z } from 'zod';
import { contentHash } from '../resources/delivered-copies.js';
import { withoutTomlBom } from '../utils/toml.js';

/** The message of a caught error; a thrown non-Error reads as its string form. */
function messageOf(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

/** A stable key order, so a reformatted but unchanged provider keeps its hash. */
function stableJson(value: JsonValue): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;

  if (value instanceof Object) {
    const entries = Object.entries(value).sort(([left], [right]) => left.localeCompare(right));

    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${stableJson(item)}`).join(',')}}`;
  }

  return JSON.stringify(value) ?? 'null';
}

const CODEX_PROVIDER_BLOCK_RE = /^\[model_providers\.teamai\]\s*$[\s\S]*?(?=^\[(?!model_providers\.teamai[.\]])|(?![\s\S]))/m;

/** Keys teamai writes on `[model_providers.teamai]`. Any other key means the member edited the table. */
const CODEX_CONTAINER_KEYS = ['name', 'base_url', 'wire_api', 'experimental_bearer_token', 'requires_openai_auth'] as const;

const INLINE_MODEL_PROVIDERS_RE = /^\s*(?:model_providers|"model_providers"|'model_providers')\s*=\s*\{/m;

/** One blank line at the end of the top-level region. A longer run is the gap this writer used to stack. */
function oneBlankLine(top: string): string {
  return top.replace(/\n{3,}$/, '\n\n');
}

/** A TOML table, validated without changing its parsed values. */
const TomlTableSchema = z.record(z.string(), z.custom<TomlValue>());

export function parseCodex(source: string): TomlTable {
  try {
    return parseToml(withoutTomlBom(source));
  } catch (error) {
    throw new Error(`Cannot parse Codex config.toml: ${messageOf(error)}`, { cause: error });
  }
}

/** A top-level string setting, absent when the key is missing. A non-string is refused. */
export function codexString(parsed: TomlTable, key: 'model' | 'model_provider' | 'model_catalog_json'): string | undefined {
  const value = z.string().optional().safeParse(parsed[key]);

  if (!value.success) throw new Error(`Cannot update Codex config.toml: ${key} must be a string`);

  return value.data;
}

/** The `[model_providers.teamai]` block text, without the trailing blank line. */
export function codexProviderBlock(source: string): string | undefined {
  return withoutTomlBom(source).match(CODEX_PROVIDER_BLOCK_RE)?.[0].replace(/\n+$/, '');
}

/** An inline `model_providers = { ... }` cannot gain a `[model_providers.teamai]` table. */
export function hasInlineModelProviders(source: string): boolean {
  return INLINE_MODEL_PROVIDERS_RE.test(withoutTomlBom(source));
}

/**
 * Insert, replace, or delete one top-level string. The key stays above the first
 * `[table]`, and an existing line keeps its trailing comment.
 *
 * A new key is separated from the following table by one blank line. Blank lines
 * already sitting there stay in the top region, so a later insert does not stack
 * another one on each key.
 */
export function setTopLevelString(source: string, key: string, value: string | undefined): string {
  const re = new RegExp(`^([ \\t]*(?:${key}|"${key}"|'${key}')[ \\t]*=[ \\t]*)(.*)$`, 'm');
  // Spaces and tabs only. `\s` also matches newlines, so this would start at the
  // blank lines above the header and leave them on the table side. Each inserted
  // key then prefixes another newline, and the gap grows by one line per key.
  const firstTable = source.search(/^[ \t]*\[/m);
  const top = firstTable < 0 ? source : source.slice(0, firstTable);
  const tables = firstTable < 0 ? '' : source.slice(firstTable);

  if (re.test(top)) {
    const updated = value === undefined
      ? top.replace(new RegExp(`${re.source}(?:\\r?\\n|$)`, 'm'), '')
      : top.replace(re, (_line, prefix: string, oldValue: string) => {
        let quote: '"' | "'" | null = null;
        let escaped = false;
        let comment = '';

        for (let i = 0; i < oldValue.length; i++) {
          const char = oldValue[i];

          if (escaped) { escaped = false; continue; }

          if (quote === '"' && char === '\\') { escaped = true; continue; }

          if (quote) { if (char === quote) quote = null; continue; }

          if (char === '"' || char === "'") { quote = char; continue; }

          if (char === '#') { comment = oldValue.slice(i).trimEnd(); break; }
        }

        return `${prefix}${JSON.stringify(value)}${comment ? ` ${comment}` : ''}`;
      });

    return oneBlankLine(updated) + tables;
  }

  if (value === undefined) return source;
  const line = `${key} = ${JSON.stringify(value)}\n`;

  if (firstTable < 0) return `${source.trimEnd()}${source.trim() ? '\n' : ''}${line}`;

  const body = top.trimEnd();

  return `${body}${body ? '\n' : ''}${line}\n${tables}`;
}

/** Replace or remove the `[model_providers.teamai]` block, leaving every other table in place. */
export function setCodexProviderBlock(source: string, block: string | undefined): string {
  if (CODEX_PROVIDER_BLOCK_RE.test(source)) {
    const updated = source.replace(CODEX_PROVIDER_BLOCK_RE, block ? `${block}\n\n` : '');

    return block === undefined ? updated.replace(/\n{2,}$/, '\n') : updated;
  }

  if (!block) return source;

  return `${source.trimEnd()}${source.trim() ? '\n\n' : ''}${block}\n`;
}

/**
 * The base URL Codex appends `/responses` to. A trailing completions or responses
 * path is stripped; `/v1` stays.
 */
export function codexProviderBaseUrl(raw: string): string {
  let trimmed = raw.trim().replace(/\/+$/, '');

  for (const suffix of ['/chat/completions', '/responses']) {
    if (trimmed.toLowerCase().endsWith(suffix)) trimmed = trimmed.slice(0, -suffix.length).replace(/\/+$/, '');
  }

  return trimmed;
}

/** The provider table teamai writes. Parsed back, it is what `codexContainerHash` covers. */
export function codexManagedContainer(baseUrl: string, apiKey: string): JsonObject {
  return {
    name: 'ClawPro',
    base_url: baseUrl,
    wire_api: 'responses',
    experimental_bearer_token: apiKey,
    requires_openai_auth: false,
  };
}

export function renderTeamaiProviderBlock(baseUrl: string, apiKey: string): string {
  return [
    '[model_providers.teamai]',
    'name = "ClawPro"',
    `base_url = ${JSON.stringify(baseUrl)}`,
    'wire_api = "responses"',
    `experimental_bearer_token = ${JSON.stringify(apiKey)}`,
    'requires_openai_auth = false',
  ].join('\n');
}

/** sha256 of the provider fields teamai authors, or undefined when the table is not exactly those fields. */
export function codexContainerHash(provider: TomlTable | JsonObject): string | undefined {
  const parsed = TomlTableSchema.safeParse(provider);

  if (!parsed.success) return undefined;
  const names = Object.keys(parsed.data);

  if (names.length !== CODEX_CONTAINER_KEYS.length || !CODEX_CONTAINER_KEYS.every((key) => names.includes(key))) return undefined;
  const fields: JsonObject = {};

  for (const key of CODEX_CONTAINER_KEYS) fields[key] = JsonValueSchema.parse(parsed.data[key]);

  return contentHash(stableJson(JsonValueSchema.parse(fields)));
}

/** `[model_providers.teamai]`, when that table exists and is itself a table. */
export function teamaiProviderTable(parsed: TomlTable): TomlTable | undefined {
  const providers = TomlTableSchema.safeParse(parsed.model_providers);

  if (!providers.success) return undefined;
  const teamai = TomlTableSchema.safeParse(providers.data.teamai);

  if (!teamai.success) return undefined;

  return teamai.data;
}
