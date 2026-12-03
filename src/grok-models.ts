import fs from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { readRegularFile, writeRegularFile } from '@teamai/shared/regular-file';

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

export interface GrokDeliveredModel {
  provider: string;
  model_id: string;
  name: string;
  base_url: string;
  api_key: string;
  max_tokens?: number;
  context_window?: number;
}

const HEADER = /^\[model\.(?:"((?:\\.|[^"\\])*)"|([A-Za-z0-9_-]+))\]\s*$/;

function quote(value: string): string {
  return JSON.stringify(value);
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

function unescapeKey(value: string): string {
  return value.replace(/\\(["\\])/g, '$1');
}

/** Drop one `[model."<id>"]` table, its default selection, and the lines that belong to it. */
export function removeGrokModel(source: string, id: string): string {
  const lines = source.split(/\r?\n/);
  const kept: string[] = [];
  let skipping = false;

  for (const line of lines) {
    const header = HEADER.exec(line.trim());

    if (header) {
      const found = header[1] !== undefined ? unescapeKey(header[1]) : header[2];
      skipping = found === id;

      if (skipping) continue;
    } else if (skipping && /^\s*\[/.test(line)) {
      skipping = false;
    }

    if (!skipping) kept.push(line);
  }

  const text = kept.join('\n').replace(/\n{3,}/g, '\n\n');
  const defaultValue = quote(id);
  let inModels = false;
  const withoutDefault: string[] = [];

  for (const line of text.split(/\r?\n/)) {
    if (/^\s*\[/.test(line)) inModels = line.trim() === '[models]';
    const value = inModels ? /^\s*default\s*=\s*(.+?)\s*$/.exec(line)?.[1] : undefined;

    if (value !== defaultValue) withoutDefault.push(line);
  }

  return withoutDefault.join('\n').replace(/\n{3,}/g, '\n\n');
}

function ensureDefault(source: string, id: string): string {
  if (/^\s*\[models\]\s*$/m.test(source)) {
    if (/^\s*default\s*=/m.test(source)) return source;

    return source.replace(/^(\s*\[models\]\s*)$/m, `$1\ndefault = ${quote(id)}`);
  }

  const block = `[models]\ndefault = ${quote(id)}\n`;

  return source.trim() === '' ? block : `${source.replace(/\s*$/, '\n\n')}${block}`;
}

/** Write `models` into `file`, removing ids in `previous` that this snapshot no longer delivers. */
export async function writeGrokModels(
  file: string,
  models: readonly GrokDeliveredModel[],
  previous: readonly string[],
  fullSnapshot: boolean,
): Promise<void> {
  for (const model of models) {
    if (model.model_id.includes('"') || model.model_id.includes('\n')) {
      throw new Error(`apply_model_config: grok model id ${JSON.stringify(model.model_id)} cannot be a TOML key`);
    }
  }

  let source = '';

  try {
    source = await readRegularFile(file, 'utf8');
  } catch {
    source = '';
  }

  const remove = new Set(fullSnapshot ? previous : previous.filter((id) => models.some((model) => model.model_id === id)));

  if (fullSnapshot) for (const id of previous) remove.add(id);

  for (const model of models) remove.add(model.model_id);

  for (const id of remove) source = removeGrokModel(source, id);

  const blocks = models.map((model) => renderModel(model.model_id, grokModelOf(model)));
  const body = [source.trimEnd(), ...blocks].filter((part) => part !== '').join('\n\n');
  const next = models.length > 0 ? ensureDefault(`${body}\n`, models[0].model_id) : `${body}\n`;

  await fs.mkdir(path.dirname(file), { recursive: true });
  await writeRegularFile(file, next.endsWith('\n') ? next : `${next}\n`, { mode: 0o600 });
}

/** The model tables currently in `raw`, keyed by the id in the header. */
export function grokModelsIn(raw: string): Map<string, GrokModel> {
  const found = new Map<string, GrokModel>();
  const lines = raw.split(/\r?\n/);
  let id: string | undefined;
  let fields: Record<string, string | number> = {};

  const flush = (): void => {
    if (id === undefined) return;
    const parsed = GrokModelSchema.safeParse(fields);

    if (parsed.success) found.set(id, parsed.data);
    id = undefined;
    fields = {};
  };

  for (const line of lines) {
    const header = HEADER.exec(line.trim());

    if (header) {
      flush();
      id = header[1] !== undefined ? unescapeKey(header[1]) : header[2];
      continue;
    }

    if (id === undefined) continue;

    if (/^\s*\[/.test(line)) {
      flush();
      continue;
    }

    const field = /^\s*([A-Za-z0-9_]+)\s*=\s*(.+?)\s*$/.exec(line);

    if (!field) continue;
    const value = field[2];

    if (value.startsWith('"')) {
      try {
        const parsed = z.string().safeParse(JSON.parse(value));

        if (parsed.success) fields[field[1]] = parsed.data;
      } catch {
        // A value this parser does not own stays out of the hash.
      }
    } else if (/^-?\d+$/.test(value)) {
      fields[field[1]] = Number(value);
    }
  }

  flush();

  return found;
}
