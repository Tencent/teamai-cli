import type { ChatMessage, ConfigView, ProviderPreset, SettingsForm, TestResult } from './types'

async function jsonRequest<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, init)
  let body: unknown = null
  try {
    body = await response.json()
  } catch {
    // Non-JSON body; fall through to the generic message below.
  }
  if (!response.ok) {
    const message =
      body !== null && typeof body === 'object' && typeof (body as { error?: unknown }).error === 'string'
        ? (body as { error: string }).error
        : `Request failed (HTTP ${response.status}).`
    throw new Error(message)
  }
  return body as T
}

export function fetchProviders(): Promise<{ providers: ProviderPreset[] }> {
  return jsonRequest('/api/providers')
}

export function fetchConfig(): Promise<ConfigView> {
  return jsonRequest('/api/config')
}

export function saveConfig(form: SettingsForm): Promise<ConfigView> {
  return jsonRequest('/api/config', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(form),
  })
}

export async function testConfig(form: SettingsForm): Promise<TestResult> {
  try {
    return await jsonRequest<TestResult>('/api/config/test', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(form),
    })
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : 'Test request failed.' }
  }
}

export interface ChatStreamHandlers {
  onDelta: (text: string) => void
  onError: (message: string) => void
  onDone: () => void
}

/** POSTs the conversation and dispatches the server's SSE events as they arrive. */
export async function streamChat(messages: ChatMessage[], handlers: ChatStreamHandlers, signal: AbortSignal): Promise<void> {
  let response: Response
  try {
    response = await fetch('/api/chat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        messages: messages.map(({ role, content }) => ({ role, content })),
      }),
      signal,
    })
  } catch {
    // An abort from the Stop button lands here; anything else is the app server being gone.
    if (!signal.aborted) handlers.onError('Cannot reach the app server. Is `npm run dev` still running?')
    return
  }
  if (!response.ok || !response.body) {
    let message = `Chat request failed (HTTP ${response.status}).`
    try {
      const body = (await response.json()) as { error?: unknown }
      if (typeof body.error === 'string') message = body.error
    } catch {
      // Keep the generic message.
    }
    handlers.onError(message)
    return
  }

  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      let newline = buffer.indexOf('\n')
      while (newline >= 0) {
        const line = buffer.slice(0, newline).replace(/\r$/, '')
        buffer = buffer.slice(newline + 1)
        handleSseLine(line, handlers)
        newline = buffer.indexOf('\n')
      }
    }
  } catch {
    // Aborted mid-stream: keep what was streamed so far.
  }
}

function handleSseLine(line: string, handlers: ChatStreamHandlers): void {
  if (!line.startsWith('data:')) return
  let payload: unknown
  try {
    payload = JSON.parse(line.slice(5).trim())
  } catch {
    return
  }
  if (typeof payload !== 'object' || payload === null) return
  const event = payload as { type?: unknown; text?: unknown; message?: unknown }
  if (event.type === 'delta' && typeof event.text === 'string') handlers.onDelta(event.text)
  else if (event.type === 'error' && typeof event.message === 'string') handlers.onError(event.message)
  else if (event.type === 'done') handlers.onDone()
}
