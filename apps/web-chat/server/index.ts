// API server for the web chat app. Serves the JSON API under /api and, after
// `npm run build`, the built UI from dist/. In dev (`npm run dev`), Vite serves
// the UI on port 5173 and proxies /api here.

import { existsSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import express from 'express'
import { readStoredConfig, toConfigView, validateAndMerge, writeStoredConfig, type ConfigInput } from './config'
import { PROVIDER_PRESETS } from './providers'
import { streamChat, testConnection, UpstreamError, type ChatMessage } from './llm'

const app = express()
app.use(express.json({ limit: '256kb' }))

const api = express.Router()

api.get('/providers', (_req, res) => {
  res.json({ providers: PROVIDER_PRESETS })
})

api.get('/config', async (_req, res) => {
  const stored = await readStoredConfig()
  if (!stored) {
    const preset = PROVIDER_PRESETS[0]
    if (!preset) throw new UpstreamError('No provider presets configured.')
    res.json({
      configured: false,
      providerId: preset.id,
      protocol: preset.protocol,
      baseUrl: preset.baseUrl,
      model: '',
      apiKeyMasked: null,
    })
    return
  }
  res.json(toConfigView(stored))
})

api.post('/config', async (req, res) => {
  const existing = await readStoredConfig()
  const result = validateAndMerge(req.body as ConfigInput, existing)
  if (!result.ok) {
    res.status(400).json({ error: `Invalid settings: ${result.errors.join(' ')}` })
    return
  }
  await writeStoredConfig(result.value)
  res.json(toConfigView(result.value))
})

api.post('/config/test', async (req, res) => {
  const body = req.body as ConfigInput
  const existing = await readStoredConfig()
  const hasForm =
    typeof body === 'object' && body !== null && Object.keys(body).filter((key) => key !== 'apiKey').length > 0
  let config = existing
  if (hasForm) {
    // Test what is in the form without saving it; an empty key falls back to
    // the saved one inside validateAndMerge.
    const merged = validateAndMerge(body, existing)
    if (!merged.ok) {
      res.status(400).json({ ok: false, message: merged.errors.join(' ') })
      return
    }
    config = merged.value
  }
  if (!config) {
    res.status(400).json({ ok: false, message: 'Nothing to test yet. Fill in the settings first.' })
    return
  }
  res.json(await testConnection(config))
})

function parseMessages(body: unknown): ChatMessage[] | null {
  if (typeof body !== 'object' || body === null) return null
  const raw = (body as { messages?: unknown }).messages
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > 200) return null
  const messages: ChatMessage[] = []
  for (const item of raw) {
    if (typeof item !== 'object' || item === null) return null
    const { role, content } = item as { role?: unknown; content?: unknown }
    if (role !== 'user' && role !== 'assistant') return null
    if (typeof content !== 'string' || content.length === 0 || content.length > 32000) return null
    messages.push({ role, content })
  }
  return messages
}

api.post('/chat', async (req, res) => {
  const config = await readStoredConfig()
  if (!config) {
    res.status(400).json({ error: 'No API key configured yet. Open Settings to set one up.' })
    return
  }
  const messages = parseMessages(req.body)
  if (!messages) {
    res.status(400).json({
      error: 'Body must be { "messages": [{ "role": "user" | "assistant", "content": "..." }] }.',
    })
    return
  }

  res.writeHead(200, {
    'content-type': 'text/event-stream',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  })
  // The client disconnecting (Stop button, closed tab) cancels the upstream request.
  const clientGone = new AbortController()
  res.on('close', () => clientGone.abort())
  const send = (payload: Record<string, unknown>): void => {
    if (!res.writableEnded && !res.destroyed) res.write(`data: ${JSON.stringify(payload)}\n\n`)
  }
  try {
    for await (const event of streamChat(config, messages, clientGone.signal)) {
      send({ type: 'delta', text: event.text })
    }
    send({ type: 'done' })
  } catch (error) {
    const message =
      error instanceof UpstreamError || error instanceof Error ? error.message : 'Unexpected error while streaming.'
    send({ type: 'error', message })
  } finally {
    res.end()
  }
})

api.use((_req, res) => {
  res.status(404).json({ error: 'Unknown API route.' })
})

app.use('/api', api)

const appDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
const distDir = path.join(appDir, 'dist')

if (existsSync(path.join(distDir, 'index.html'))) {
  app.use(express.static(distDir))
} else {
  app.get('/', (_req, res) => {
    res
      .type('text/plain')
      .send('UI not built yet. Run `npm run dev` for development, or `npm run build` and restart for production.')
  })
}

// Body-parser and unexpected errors as JSON, not Express HTML pages.
app.use((err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  const status = typeof (err as { status?: unknown } | null)?.status === 'number' ? (err as { status: number }).status : 500
  if (status >= 500) console.error('[web-chat] error:', err)
  const message = status < 500 && err instanceof Error ? err.message : 'Internal server error.'
  res.status(status).json({ error: message })
})

const port = Number(process.env.PORT ?? 8787)
const host = process.env.HOST ?? '127.0.0.1'
app.listen(port, host, () => {
  console.log(`[web-chat] API listening on http://${host}:${port}`)
  if (!existsSync(path.join(distDir, 'index.html'))) {
    console.log('[web-chat] UI not built; run `npm run dev` for the dev server, or `npm run build` and restart.')
  }
})
