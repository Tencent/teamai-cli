import { isDeepStrictEqual } from 'node:util';
import { parse as parseToml, type TomlTable, type TomlValue } from 'smol-toml';
import { z } from 'zod';
import { readRegularFile } from '@teamai/shared/regular-file';
import { writeFileAtomic } from './utils/fs.js';

/** One model table teamai writes under `[model."<id>"]` in Grok's config.toml. */
export const GrokModelSchema = z.object({
  model: z.string(),
  base_url: z.string(),
  name: z.string(),
  api_backend: z.enum(['chat_completions', 'responses', 'messages']),
  api_key: z.string(),
  max_completion_tokens: z.number().optional(),
  context_window: z.number().optional(),
});

export type GrokModel = z.infer<typeof GrokModelSchema>;

// A table with a field teamai never writes was edited by the member, so it is not teamai's to replace or remove.
const GrokModelDocumentSchema = z.object({
  model: z.record(z.string(), GrokModelSchema.strict()).optional(),
});

export interface GrokDeliveredModel {
  provider: string;
  model_id: string;
  name: string;
  base_url: string;
  api_key: string;
  max_tokens?: number;
  context_window?: number;
}

function quote(value: string): string {
  return JSON.stringify(value);
}

interface TableSegment {
  key: string[];
  lines: string[];
}

interface ParsedTables {
  preamble: string[];
  segments: TableSegment[];
}

function keyPart(raw: string): string {
  if (raw.startsWith("'") && raw.endsWith("'")) return raw.slice(1, -1);

  if (!raw.startsWith('"') || !raw.endsWith('"')) return raw;

  try {
    const parsed = z.string().safeParse(JSON.parse(raw));

    return parsed.success ? parsed.data : raw;
  } catch {
    return raw;
  }
}

function tableKey(raw: string): string[] | undefined {
  const parts: string[] = [];
  let current = '';
  let quoted: '"' | "'" | undefined;

  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];

    if (quoted !== undefined) {
      current += ch;

      if (quoted === '"' && ch === '\\') current += raw[++i] ?? '';
      else if (ch === quoted) quoted = undefined;

      continue;
    }

    if (ch === '"' || ch === "'") {
      quoted = ch;
      current += ch;
      continue;
    }

    if (ch === '.') {
      parts.push(current.trim());
      current = '';
      continue;
    }

    if (/\s/.test(ch)) continue;

    current += ch;
  }

  if (quoted !== undefined) return undefined;

  parts.push(current.trim());

  return parts.every((part) => part !== '') ? parts.map(keyPart) : undefined;
}

function tableHeader(line: string): string[] | undefined {
  const text = line.trim();

  if (!text.startsWith('[') || text.startsWith('[[')) return undefined;

  let quoted: '"' | "'" | undefined;
  let end = -1;

  for (let i = 1; i < text.length; i++) {
    const ch = text[i];

    if (quoted !== undefined) {
      if (quoted === '"' && ch === '\\') i++;
      else if (ch === quoted) quoted = undefined;

      continue;
    }

    if (ch === '"' || ch === "'") {
      quoted = ch;
      continue;
    }

    if (ch === ']') {
      end = i;
      break;
    }

    if (ch === '[') return undefined;
  }

  if (end < 0) return undefined;

  const tail = text.slice(end + 1).trim();

  if (tail !== '' && !tail.startsWith('#')) return undefined;

  return tableKey(text.slice(1, end));
}

function multilineStart(line: string): '"""' | "'''" | undefined {
  const text = line.trimStart();

  if (text.startsWith('#')) return undefined;

  const match = /^[A-Za-z0-9_-]+\s*=\s*("""|''')/.exec(text);

  if (match === null) return undefined;

  const delimiter = match[1] === "'''" ? "'''" : '"""';

  return text.slice(match[0].length).includes(delimiter) ? undefined : delimiter;
}

function tableSegments(source: string): ParsedTables {
  const preamble: string[] = [];
  const segments: TableSegment[] = [];
  let current: TableSegment | undefined;
  let multiline: '"""' | "'''" | undefined;

  for (const line of source.split(/\r?\n/)) {
    // An array of tables (`[[servers]]`) ends the table before it. Its key is empty, so no lookup matches it.
    const array = multiline === undefined && /^\s*\[\[/.test(line);
    const header = multiline === undefined ? tableHeader(line) : undefined;

    if (array || header !== undefined) {
      current = { key: header ?? [], lines: [line] };
      segments.push(current);
      multiline = undefined;
      continue;
    }

    if (multiline !== undefined) {
      if (line.includes(multiline)) multiline = undefined;
    } else {
      multiline = multilineStart(line);
    }

    if (current === undefined) preamble.push(line);
    else current.lines.push(line);
  }

  return { preamble, segments };
}

function isModelTable(key: readonly string[], id: string): boolean {
  return key.length >= 2 && key[0] === 'model' && key[1] === id;
}

function modelTableIds(source: string): Set<string> {
  const ids = new Set<string>();

  for (const segment of tableSegments(source).segments) {
    if (segment.key[0] === 'model' && segment.key.length >= 2) ids.add(segment.key[1]);
  }

  return ids;
}

/** Grok's `api_backend` for a delivered provider name. */
export function grokBackend(provider: string): GrokModel['api_backend'] {
  const name = provider.toLowerCase();

  if (name.includes('anthropic') || name.includes('claude') || name === 'messages') return 'messages';

  if (name.includes('response')) return 'responses';

  return 'chat_completions';
}

export function grokModelOf(model: GrokDeliveredModel): GrokModel {
  const value: GrokModel = {
    model: model.model_id,
    base_url: model.base_url,
    name: model.name,
    api_backend: grokBackend(model.provider),
    api_key: model.api_key,
  };

  if (model.max_tokens !== undefined) value.max_completion_tokens = model.max_tokens;

  if (model.context_window !== undefined) value.context_window = model.context_window;

  return value;
}

function renderModel(id: string, model: GrokModel): string {
  const lines = [
    `[model.${quote(id)}]`,
    `model = ${quote(model.model)}`,
    `base_url = ${quote(model.base_url)}`,
    `name = ${quote(model.name)}`,
    `api_backend = ${quote(model.api_backend)}`,
    `api_key = ${quote(model.api_key)}`,
  ];

  if (model.max_completion_tokens !== undefined) lines.push(`max_completion_tokens = ${model.max_completion_tokens}`);

  if (model.context_window !== undefined) lines.push(`context_window = ${model.context_window}`);

  return lines.join('\n');
}

/** The text after `=` on a `default = ...` setting of `[models]`, without its comment. Any other line gives undefined. */
function defaultValue(line: string): string | undefined {
  const match = /^\s*(?:default|"default"|'default')\s*=\s*(.*)$/.exec(line);

  if (match === null) return undefined;

  const value = match[1];
  let quoted: string | undefined;
  let end = value.length;

  for (let i = 0; i < value.length; i++) {
    const ch = value[i];

    if (quoted !== undefined) {
      if (ch === quoted) quoted = undefined;
    } else if (ch === '"' || ch === "'") quoted = ch;
    else if (ch === '#') {
      end = i;
      break;
    }
  }

  return value.slice(0, end).trim();
}

/** The lines of a table outside its multiline values: its settings, as `tableSegments` tells them apart. */
function settingLines(lines: readonly string[]): string[] {
  const settings: string[] = [];
  let multiline: '"""' | "'''" | undefined;

  for (const line of lines) {
    if (multiline !== undefined) {
      if (line.includes(multiline)) multiline = undefined;
    } else {
      settings.push(line);
      multiline = multilineStart(line);
    }
  }

  return settings;
}

/** Drop the `[models]` default that selects `id`, leaving other settings alone. */
function removeGrokDefault(source: string, id: string): string {
  const parsed = tableSegments(source);
  const result: string[] = [...parsed.preamble];
  let found = false;

  for (const segment of parsed.segments) {
    const settings = segment.key.length === 1 && segment.key[0] === 'models'
      ? new Set(settingLines(segment.lines).filter((line) => keyPart(defaultValue(line) ?? '') === id))
      : new Set<string>();

    found = found || settings.size > 0;
    result.push(...segment.lines.filter((line) => !settings.has(line)));
  }

  return found ? result.join('\n') : source;
}

/** Drop one `[model."<id>"]` table, its default selection, and the lines that belong to it. */
export function removeGrokModel(source: string, id: string): string {
  const parsed = tableSegments(source);
  const kept: string[] = [...parsed.preamble];

  for (const segment of parsed.segments) {
    if (!isModelTable(segment.key, id)) kept.push(...segment.lines);
  }

  return removeGrokDefault(kept.join('\n'), id);
}

/**
 * Whether taking the model tables `ids` out of `raw` changes nothing teamai does not manage, as
 * `writeGrokModels` refuses to: a table a member added under a delivered model stays. False when `raw`
 * is not valid TOML, which leaves nothing to judge the removal by.
 */
export function removalKeepsMemberSettings(raw: string, ids: readonly string[]): boolean {
  const teamai = new Set(ids);
  const kept = memberSettingsOf(raw, teamai);

  return kept !== undefined && isDeepStrictEqual(kept, memberSettingsOf(ids.reduce((source, id) => removeGrokModel(source, id), raw), teamai));
}

/** The model id the `[models]` table selects as the default, if it names one. */
function selectedDefault(source: string): string | undefined {
  for (const segment of tableSegments(source).segments) {
    if (segment.key.length !== 1 || segment.key[0] !== 'models') continue;

    for (const line of settingLines(segment.lines)) {
      const value = defaultValue(line);

      if (value !== undefined) return keyPart(value);
    }
  }

  return undefined;
}

function ensureDefault(source: string, id: string): string {
  const parsed = tableSegments(source);
  const lines: string[] = [...parsed.preamble];
  let found = false;

  for (const segment of parsed.segments) {
    lines.push(...segment.lines);

    if (found || segment.key.length !== 1 || segment.key[0] !== 'models') continue;

    found = true;

    if (!settingLines(segment.lines).some((line) => defaultValue(line) !== undefined)) lines.push(`default = ${quote(id)}`);
  }

  if (found) return lines.join('\n');

  const block = `[models]\ndefault = ${quote(id)}\n`;

  return source.trim() === '' ? block : `${source.replace(/\s*$/, '\n\n')}${block}`;
}

const TomlTableSchema = z.record(z.string(), z.custom<TomlValue>());

/** The table `parseToml` returned for `value`, or undefined when that value is not a table. */
function tomlTable(value: TomlValue | undefined): TomlTable | undefined {
  if (value === undefined || Array.isArray(value) || !TomlTableSchema.safeParse(value).success) return undefined;

  // SAFETY: TomlTableSchema accepted this parsed TOML value, and it is not an array, so it is the table parseToml returned.
  return value as TomlTable;
}

/**
 * A parsed config without the model tables teamai may write and the default it may set. Undefined when the text is
 * not valid TOML, which the merged config's own check reports.
 */
function memberSettingsOf(raw: string, teamai: ReadonlySet<string>): TomlTable | undefined {
  let doc: TomlTable;

  try {
    doc = parseToml(raw);
  } catch {
    return undefined;
  }

  const models = tomlTable(doc.model);

  if (models !== undefined) {
    for (const [id, table] of Object.entries(models)) {
      const fields = tomlTable(table);

      if (fields === undefined) continue;

      if (teamai.has(id)) {
        for (const key of Object.keys(GrokModelSchema.shape)) delete fields[key];
      }

      if (Object.keys(fields).length === 0) delete models[id];
    }

    if (Object.keys(models).length === 0) delete doc.model;
  }

  const settings = tomlTable(doc.models);

  if (settings !== undefined) {
    const selected = z.string().safeParse(settings.default);

    if (!selected.success || teamai.has(selected.data)) delete settings.default;

    if (Object.keys(settings).length === 0) delete doc.models;
  }

  return doc;
}

/** Write `models` into `file`, removing ids in `previous` that this snapshot no longer delivers. */
export async function writeGrokModels(
  file: string,
  models: readonly GrokDeliveredModel[],
  previous: readonly string[],
  fullSnapshot: boolean,
  isOwned: (id: string, value: GrokModel | undefined) => boolean = () => false,
): Promise<void> {
  for (const model of models) {
    if (model.model_id.includes('"') || model.model_id.includes('\n')) {
      throw new Error(`apply_model_config: grok model id ${JSON.stringify(model.model_id)} cannot be a TOML key`);
    }
  }

  let source = '';

  try {
    source = await readRegularFile(file, 'utf8');
  } catch (error) {
    // Only a missing file is an empty config. A link, a pipe or a folder there is not teamai's to replace.
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
  }

  const original = source;
  const present = modelTableIds(source);
  const current = grokModelsIn(source);
  // The member may have selected another delivered model since: it stays selected while it is delivered again.
  const selected = selectedDefault(source);
  const remove = new Set(fullSnapshot ? previous : previous.filter((id) => models.some((model) => model.model_id === id)));
  const replaced = new Set(previous);

  if (fullSnapshot) for (const id of previous) remove.add(id);

  for (const id of remove) {
    if (present.has(id) && isOwned(id, current.get(id))) source = removeGrokModel(source, id);
  }

  // An earlier delivery can leave a default whose model table is already gone; repair it without touching member defaults.
  for (const id of previous) {
    if (!present.has(id)) source = removeGrokDefault(source, id);
  }

  const remaining = modelTableIds(source);

  for (const model of models) {
    if (remaining.has(model.model_id)) {
      throw new Error(`apply_model_config: grok model "${model.model_id}" in ${file} is not owned by teamai; teamai does not overwrite it`);
    }

    replaced.add(model.model_id);
  }

  const blocks = models.map((model) => renderModel(model.model_id, grokModelOf(model)));
  const body = [source.trimEnd(), ...blocks].filter((part) => part !== '').join('\n\n');

  const next = models.length > 0
    ? ensureDefault(`${body}\n`, selected !== undefined && models.some((model) => model.model_id === selected) ? selected : models[0].model_id)
    : `${body}\n`;

  try {
    parseToml(next);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`apply_model_config: merged grok config ${file} is not valid TOML: ${detail}`, { cause: error });
  }

  const written = grokModelsIn(next);

  for (const model of models) {
    if (written.get(model.model_id) === undefined) {
      throw new Error(`apply_model_config: grok did not keep model "${model.model_id}" in ${file}`);
    }
  }

  // Parsing is not enough: every setting teamai does not manage must read the same as before.
  const kept = memberSettingsOf(original, replaced);

  if (kept !== undefined && !isDeepStrictEqual(kept, memberSettingsOf(next, replaced))) {
    throw new Error(`apply_model_config: writing grok models into ${file} would change a setting teamai does not manage; teamai left the file as it was`);
  }

  // Atomic and owner-only: the file holds API keys, and an interrupted write must leave the old config whole.
  await writeFileAtomic(file, next.endsWith('\n') ? next : `${next}\n`, { mode: 0o600 });
}

/** Model ids present in a valid Grok TOML document, including member-edited tables. Throws if `raw` is not valid TOML. */
export function grokModelIdsIn(raw: string): Set<string> {
  const doc = parseToml(raw);
  const models = tomlTable(doc.model);

  return new Set(models !== undefined ? Object.keys(models) : []);
}

/** The model tables currently in `raw`, keyed by the id in the header. */
export function grokModelsIn(raw: string): Map<string, GrokModel> {
  const found = new Map<string, GrokModel>();

  for (const segment of tableSegments(raw).segments) {
    if (segment.key.length !== 2 || segment.key[0] !== 'model') continue;

    try {
      const document = GrokModelDocumentSchema.safeParse(parseToml(segment.lines.join('\n')));

      if (!document.success) continue;

      const model = document.data.model?.[segment.key[1]];

      if (model !== undefined) found.set(segment.key[1], model);
    } catch {
      // A table this parser does not own stays out of the hash.
    }
  }

  return found;
}
