// The saved config is the one place the API key exists on disk. It lives in
// apps/web-chat/data/config.json, which the app's .gitignore keeps out of the
// repository. Read APIs only ever return a masked key.

import { mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Protocol } from './providers'

export interface StoredConfig {
  providerId: string
  protocol: Protocol
  baseUrl: string
  model: string
  apiKey: string
}

/** Loose shape of a settings POST body; fields are validated in validateAndMerge. */
export interface ConfigInput {
  providerId?: unknown
  protocol?: unknown
  baseUrl?: unknown
  model?: unknown
  apiKey?: unknown
}

export interface ConfigView {
  configured: boolean
  providerId: string
  protocol: Protocol
  baseUrl: string
  model: string
  apiKeyMasked: string | null
}

const dataDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'data')
const configFile = path.join(dataDir, 'config.json')

const PROTOCOLS: Protocol[] = ['openai', 'anthropic']

export async function readStoredConfig(): Promise<StoredConfig | null> {
  try {
    const raw = await readFile(configFile, 'utf8')
    const parsed = JSON.parse(raw) as StoredConfig
    if (
      typeof parsed.providerId !== 'string' ||
      !PROTOCOLS.includes(parsed.protocol) ||
      typeof parsed.baseUrl !== 'string' ||
      typeof parsed.model !== 'string' ||
      typeof parsed.apiKey !== 'string'
    ) {
      return null
    }
    return parsed
  } catch {
    return null // missing or unreadable file means "not configured yet"
  }
}

export async function writeStoredConfig(config: StoredConfig): Promise<void> {
  await mkdir(dataDir, { recursive: true })
  // 0o600 so only the running user can read the key.
  await writeFile(configFile, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 })
}

export function maskApiKey(key: string): string {
  if (key.length <= 8) return '********'
  return `${key.slice(0, 3)}****${key.slice(-4)}`
}

export function toConfigView(config: StoredConfig): ConfigView {
  return {
    configured: true,
    providerId: config.providerId,
    protocol: config.protocol,
    baseUrl: config.baseUrl,
    model: config.model,
    apiKeyMasked: maskApiKey(config.apiKey),
  }
}

function isValidHttpUrl(value: string): boolean {
  try {
    const url = new URL(value)
    return url.protocol === 'http:' || url.protocol === 'https:'
  } catch {
    return false
  }
}

/**
 * Merges a settings POST body with the saved config and validates the result.
 * An empty apiKey keeps the saved one, so the UI never has to echo the key
 * back to the browser.
 */
export function validateAndMerge(
  input: ConfigInput,
  existing: StoredConfig | null,
): { ok: true; value: StoredConfig } | { ok: false; errors: string[] } {
  const errors: string[] = []
  const text = (value: unknown): string => (typeof value === 'string' ? value.trim() : '')

  const providerId = text(input.providerId)
  const protocol = text(input.protocol) as Protocol
  const baseUrl = text(input.baseUrl).replace(/\/+$/, '')
  const model = text(input.model)
  let apiKey = text(input.apiKey)
  if (!apiKey && existing) apiKey = existing.apiKey

  if (!providerId) errors.push('Provider is required.')
  if (!PROTOCOLS.includes(protocol)) errors.push('Protocol must be "openai" or "anthropic".')
  if (!baseUrl || !isValidHttpUrl(baseUrl)) errors.push('Base URL must be a valid http(s) URL.')
  if (!model) errors.push('Model is required.')
  else if (model.length > 200) errors.push('Model name is too long.')
  if (!apiKey) errors.push('API key is required.')
  else if (apiKey.length < 8) errors.push('API key looks too short (fewer than 8 characters).')
  else if (/\s/.test(apiKey)) errors.push('API key must not contain spaces or newlines.')

  if (errors.length > 0) return { ok: false, errors }
  return { ok: true, value: { providerId, protocol, baseUrl, model, apiKey } }
}
