// Talks to the configured LLM provider. The API key never leaves this server:
// the browser only ever talks to /api/* on this process, which builds the
// authorized upstream request and relays the reply as a normalized SSE stream.

import type { StoredConfig } from './config'
import type { Protocol } from './providers'

export interface ChatMessage {
  role: 'user' | 'assistant'
  content: string
}

export interface StreamEvent {
  type: 'delta'
  text: string
}

/** An upstream failure with a user-ready message, already mapped from the status. */
export class UpstreamError extends Error {
  readonly status?: number

  constructor(message: string, status?: number) {
    super(message)
    this.name = 'UpstreamError'
    this.status = status
  }
}

const ANTHROPIC_VERSION = '2023-06-01'
const ANTHROPIC_MAX_TOKENS = 8192

interface UpstreamRequest {
  url: string
  headers: Record<string, string>
  body: Record<string, unknown>
}

function joinUrl(baseUrl: string, pathname: string): string {
  return `${baseUrl.replace(/\/+$/, '')}${pathname}`
}

function buildRequest(
  config: StoredConfig,
  messages: ChatMessage[],
  options: { stream: boolean; maxTokens?: number },
): UpstreamRequest {
  if (config.protocol === 'anthropic') {
    return {
      url: joinUrl(config.baseUrl, '/v1/messages'),
      headers: {
        'content-type': 'application/json',
        'x-api-key': config.apiKey,
        'anthropic-version': ANTHROPIC_VERSION,
      },
      body: {
        model: config.model,
        messages,
        max_tokens: options.maxTokens ?? ANTHROPIC_MAX_TOKENS,
        stream: options.stream,
      },
    }
  }
  return {
    url: joinUrl(config.baseUrl, '/chat/completions'),
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${config.apiKey}`,
    },
    body: {
      model: config.model,
      messages,
      stream: options.stream,
    },
  }
}

function trimDetail(text: string): string {
  const trimmed = text.trim()
  return trimmed.length > 200 ? `${trimmed.slice(0, 200)}…` : trimmed
}

async function upstreamErrorDetail(response: Response): Promise<string> {
  let text = ''
  try {
    text = await response.text()
  } catch {
    return ''
  }
  try {
    const parsed = JSON.parse(text) as { error?: { message?: unknown }; message?: unknown }
    const message = parsed.error?.message ?? parsed.message
    if (typeof message === 'string' && message.trim()) return trimDetail(message)
  } catch {
    // Not JSON; fall through to the raw text.
  }
  return trimDetail(text)
}

function describeUpstreamError(status: number, detail: string): string {
  let base: string
  if (status === 401 || status === 403) base = 'Invalid API key or not authorized. Check the key in Settings.'
  else if (status === 402) base = 'Insufficient balance or quota at the provider.'
  else if (status === 404) base = 'Model or API endpoint not found. Check the model name and base URL.'
  else if (status === 429) base = 'Rate limited or quota exceeded. Retry later or check your plan.'
  else if (status === 400) base = 'The provider rejected the request. Check the model name and parameters.'
  else if (status >= 500) base = 'The provider server had an error. Try again later.'
  else base = `The provider request failed (HTTP ${status}).`
  return detail ? `${base} Provider said: ${detail}` : base
}

function describeNetworkError(error: unknown): string {
  if (error instanceof Error && error.name === 'AbortError') return 'Request aborted.'
  const hint = error instanceof Error ? ` (${error.cause instanceof Error ? error.cause.message : error.message})` : ''
  return `Cannot reach the provider. Check the base URL and your network.${hint}`
}

type SseEvent = { kind: 'delta'; text: string } | { kind: 'done' }

/** One SSE line to a normalized event; null for event lines, comments, or noise. */
function parseSseLine(line: string, protocol: Protocol): SseEvent | null {
  if (!line.startsWith('data:')) return null
  const payload = line.slice(5).trim()
  if (!payload) return null
  if (payload === '[DONE]') return { kind: 'done' }
  let parsed: unknown
  try {
    parsed = JSON.parse(payload)
  } catch {
    return null
  }
  if (typeof parsed !== 'object' || parsed === null) return null
  const obj = parsed as Record<string, unknown>

  if (protocol === 'anthropic') {
    if (obj.type === 'content_block_delta') {
      const delta = obj.delta
      if (typeof delta === 'object' && delta !== null) {
        const { type, text } = delta as { type?: unknown; text?: unknown }
        if (type === 'text_delta' && typeof text === 'string' && text.length > 0) {
          return { kind: 'delta', text }
        }
      }
    }
    if (obj.type === 'message_stop') return { kind: 'done' }
    return null
  }

  const choices = obj.choices
  if (Array.isArray(choices) && choices.length > 0 && typeof choices[0] === 'object' && choices[0] !== null) {
    const delta = (choices[0] as Record<string, unknown>).delta
    if (typeof delta === 'object' && delta !== null) {
      const { content } = delta as { content?: unknown }
      if (typeof content === 'string' && content.length > 0) return { kind: 'delta', text: content }
    }
  }
  return null
}

/**
 * Streams a chat completion from the provider, yielding text deltas.
 * Throws UpstreamError with a user-ready message when the provider rejects
 * the request (bad key, no quota, unknown model, ...). Aborting `signal`
 * (or breaking out of the loop) cancels the upstream request.
 */
export async function* streamChat(
  config: StoredConfig,
  messages: ChatMessage[],
  signal?: AbortSignal,
): AsyncGenerator<StreamEvent> {
  const controller = new AbortController()
  const onAbort = () => controller.abort()
  signal?.addEventListener('abort', onAbort, { once: true })
  let sawData = false
  try {
    const { url, headers, body } = buildRequest(config, messages, { stream: true })
    let response: Response
    try {
      response = await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: controller.signal,
      })
    } catch (error) {
      throw new UpstreamError(describeNetworkError(error))
    }
    if (!response.ok || !response.body) {
      const detail = await upstreamErrorDetail(response)
      throw new UpstreamError(describeUpstreamError(response.status, detail), response.status)
    }

    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      let newline = buffer.indexOf('\n')
      while (newline >= 0) {
        const line = buffer.slice(0, newline).replace(/\r$/, '')
        buffer = buffer.slice(newline + 1)
        const event = parseSseLine(line, config.protocol)
        if (event) {
          sawData = true
          if (event.kind === 'delta') yield { type: 'delta', text: event.text }
          else return
        }
        newline = buffer.indexOf('\n')
      }
    }
    if (!sawData) {
      throw new UpstreamError('The provider returned an empty stream. Check the base URL and model name.')
    }
  } finally {
    signal?.removeEventListener('abort', onAbort)
    // Cancels the upstream request when the consumer breaks early (client
    // disconnect); a no-op once the stream was fully consumed.
    controller.abort()
  }
}

/**
 * Proves the saved settings work end to end with the same request the chat
 * uses: any SSE data line back means the key, the endpoint, and the model
 * were all accepted. Aborts as soon as the first one arrives.
 */
export async function testConnection(config: StoredConfig): Promise<{ ok: boolean; message: string }> {
  const controller = new AbortController()
  try {
    const { url, headers, body } = buildRequest(
      config,
      [{ role: 'user', content: 'Hi' }],
      { stream: true, maxTokens: 1 },
    )
    let response: Response
    try {
      response = await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: controller.signal,
      })
    } catch (error) {
      return { ok: false, message: describeNetworkError(error) }
    }
    if (!response.ok || !response.body) {
      const detail = await upstreamErrorDetail(response)
      return { ok: false, message: describeUpstreamError(response.status, detail) }
    }
    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      if (buffer.includes('data:')) {
        return { ok: true, message: `Connected. ${config.model} accepted the request at ${config.baseUrl}.` }
      }
    }
    return { ok: false, message: 'The provider accepted the request but sent no stream. Check the base URL.' }
  } finally {
    controller.abort()
  }
}
