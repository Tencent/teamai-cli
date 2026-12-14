import { parse as parseToml } from 'smol-toml';
import { z } from 'zod';
import { JsonObjectSchema, type JsonObject } from '@teamai/shared/json';
import { spliceTomlTable, tomlTableIn, withoutTomlBom } from './utils/toml.js';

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
  /** Catalog protocol: openai-completions, openai-responses, or anthropic-messages. */
  model_type?: string;
}

export interface GrokBackendHint {
  model_id?: string;
  model_type?: string;
}

/** What delivery reads of Grok's config.toml: each `[model.<id>]` table (null when it is not plain JSON data), and `[models] default`. */
export interface GrokConfig {
  models: Map<string, JsonObject | null>;
  defaultModel?: string;
}

const GrokDocumentSchema = z.looseObject({
  model: z.record(z.string(), JsonObjectSchema.nullable().catch(null)).optional().catch(undefined),
  models: z.looseObject({ default: z.string().optional().catch(undefined) }).optional().catch(undefined),
});

function quote(value: string): string {
  return JSON.stringify(value);
}

/** The id after the last slash. `custom/gpt-6.1-sol` and `gpt-6.1-sol` are the same upstream model. */
function bareModelId(modelId: string | undefined): string {
  const id = (modelId ?? '').trim().toLowerCase();
  const slash = id.lastIndexOf('/');

  return slash === -1 ? id : id.slice(slash + 1);
}

/**
 * GPT-5+ and o-series reject function tools together with a non-none reasoning effort on Chat Completions.
 * Grok always sends tools, so these models have to use the Responses API.
 */
export function modelNeedsResponsesWire(modelId: string | undefined): boolean {
  const id = bareModelId(modelId);
  const gpt = /^gpt-(\d+)/.exec(id);

  if (gpt) return Number(gpt[1]) >= 5;

  return /^o\d/.test(id);
}

/** Grok's `api_backend`. The catalog protocol wins; a reasoning model id still forces Responses. */
export function grokBackend(provider: string, hint: GrokBackendHint = {}): GrokModel['api_backend'] {
  const type = (hint.model_type ?? '').trim().toLowerCase();

  if (type === 'anthropic-messages' || type === 'messages') return 'messages';

  if (type === 'openai-responses' || type === 'responses') return 'responses';

  if (modelNeedsResponsesWire(hint.model_id)) return 'responses';

  if (type === 'openai-completions' || type === 'openai-chat-completions' || type === 'chat_completions') return 'chat_completions';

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
    api_backend: grokBackend(model.provider, { model_id: model.model_id, model_type: model.model_type }),
    api_key: model.api_key,
  };

  if (model.max_tokens !== undefined) value.max_completion_tokens = model.max_tokens;

  if (model.context_window !== undefined) value.context_window = model.context_window;

  return value;
}

/** Whether `id` can be written as a quoted table key that the header matcher finds again. */
export function isGrokModelKey(id: string): boolean {
  if (id === '') return false;

  for (let i = 0; i < id.length; i++) {
    const code = id.charCodeAt(i);

    if (code <= 0x1f || code === 0x7f || code === 0x22 || code === 0x5b || code === 0x5c || code === 0x5d) return false;
  }

  return true;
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

/** Parse Grok's config.toml; throws when it is not TOML. */
export function readGrokConfig(raw: string | null): GrokConfig {
  const document = GrokDocumentSchema.parse(raw === null || raw.trim() === '' ? {} : parseToml(withoutTomlBom(raw)));
  const config: GrokConfig = { models: new Map(Object.entries(document.model ?? {})) };

  if (document.models?.default !== undefined) config.defaultModel = document.models.default;

  return config;
}

/** Write, replace or (with null) remove the `[model."<id>"]` table, leaving the rest of the text as it is. */
export function spliceGrokModel(source: string, id: string, model: GrokModel | null): string {
  return spliceTomlTable(source, ['model', id], model === null ? null : renderModel(id, model));
}

/** Set (or, with null, remove) `default` in `[models]`, adding the table when missing and dropping it once it holds nothing. */
export function setGrokDefault(source: string, id: string | null): string {
  const block = tomlTableIn(source, ['models']);

  if (block === null) return id === null ? source : spliceTomlTable(source, ['models'], `[models]\ndefault = ${quote(id)}\n`);
  const lines = block.trimEnd().split('\n');
  // Only the table's own keys, not those of a `[models.<sub>]` table inside the block.
  const own = lines.findIndex((line, index) => index > 0 && line.trim().startsWith('['));
  const end = own === -1 ? lines.length : own;
  const at = lines.findIndex((line, index) => index > 0 && index < end && /^\s*(?:default|"default"|'default')\s*=/.test(line));
  const next = [...lines];

  if (id === null) {
    if (at !== -1) next.splice(at, 1);
  } else if (at !== -1) {
    next[at] = `default = ${quote(id)}`;
  } else {
    next.splice(1, 0, `default = ${quote(id)}`);
  }

  if (next.slice(1).every((line) => line.trim() === '')) return spliceTomlTable(source, ['models'], null);

  return spliceTomlTable(source, ['models'], `${next.join('\n')}\n`);
}
