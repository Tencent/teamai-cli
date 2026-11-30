import { useEffect, useRef, useState } from 'react'
import { fetchConfig, fetchProviders, streamChat } from './api'
import { SettingsDialog } from './SettingsDialog'
import type { ChatMessage, ConfigView, ProviderPreset } from './types'

function providerLabel(providers: ProviderPreset[], config: ConfigView | null): string {
  if (!config) return ''
  return providers.find((provider) => provider.id === config.providerId)?.label ?? config.providerId
}

export function App() {
  const [config, setConfig] = useState<ConfigView | null>(null)
  const [providers, setProviders] = useState<ProviderPreset[]>([])
  const [messages, setMessages] = useState<ChatMessage[]>([])
  const [input, setInput] = useState('')
  const [streaming, setStreaming] = useState(false)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const abortRef = useRef<AbortController | null>(null)
  const bottomRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    void (async () => {
      try {
        const [{ providers: list }, view] = await Promise.all([fetchProviders(), fetchConfig()])
        setProviders(list)
        setConfig(view)
        if (!view.configured) setSettingsOpen(true)
      } catch {
        // The API server is not up yet; Settings still works once it is.
      }
    })()
  }, [])

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth' })
  }, [messages])

  const send = async (): Promise<void> => {
    const text = input.trim()
    if (!text || streaming) return
    if (!config?.configured) {
      setSettingsOpen(true)
      return
    }
    // Multi-turn: the whole history goes with every request.
    const history: ChatMessage[] = [...messages, { role: 'user', content: text }]
    setInput('')
    setMessages([...history, { role: 'assistant', content: '' }])
    setStreaming(true)
    const controller = new AbortController()
    abortRef.current = controller
    const updateLast = (update: (message: ChatMessage) => ChatMessage): void => {
      setMessages((prev) => {
        if (prev.length === 0) return prev
        const next = [...prev]
        next[next.length - 1] = update(next[next.length - 1])
        return next
      })
    }
    try {
      await streamChat(
        history,
        {
          onDelta: (chunk) => updateLast((message) => ({ ...message, content: message.content + chunk })),
          onError: (errorMessage) =>
            updateLast((message) => ({ ...message, error: errorMessage })),
          onDone: () => undefined,
        },
        controller.signal,
      )
    } finally {
      setStreaming(false)
      abortRef.current = null
    }
  }

  const stop = (): void => {
    abortRef.current?.abort()
  }

  const newChat = (): void => {
    stop()
    setMessages([])
  }

  return (
    <div className="app">
      <header className="header">
        <div className="header-title">
          <h1>TeamAI Web Chat</h1>
          <p className="header-sub">
            {config?.configured
              ? `${providerLabel(providers, config)} · ${config.model}`
              : 'Not configured yet — open Settings to add your API key.'}
          </p>
        </div>
        <div className="header-actions">
          <button type="button" onClick={newChat} disabled={messages.length === 0}>
            New chat
          </button>
          <button type="button" className="primary" onClick={() => setSettingsOpen(true)}>
            Settings
          </button>
        </div>
      </header>

      <main className="chat">
        {messages.length === 0 ? (
          <div className="empty">
            <h2>Say hello</h2>
            <p>
              Set your provider, model, and API key in <strong>Settings</strong>, then type a message below.
              Conversations are multi-turn: the whole history is sent with each message.
            </p>
          </div>
        ) : (
          <ol className="messages">
            {messages.map((message, index) => (
              <li key={index} className={`message ${message.role}`}>
                <div className="bubble">
                  {message.content.length > 0 ? <p>{message.content}</p> : null}
                  {streaming && index === messages.length - 1 && message.role === 'assistant' && !message.error ? (
                    <span className="cursor" aria-hidden="true" />
                  ) : null}
                  {message.content.length === 0 && !(streaming && index === messages.length - 1 && !message.error) ? (
                    <p className="message-muted">(no reply)</p>
                  ) : null}
                  {message.error ? <p className="message-error">{message.error}</p> : null}
                </div>
              </li>
            ))}
          </ol>
        )}
        <div ref={bottomRef} />
      </main>

      <footer className="composer">
        <textarea
          value={input}
          placeholder={
            config?.configured
              ? 'Type a message… (Enter to send, Shift+Enter for a new line)'
              : 'Configure your API key in Settings first…'
          }
          rows={Math.min(5, Math.max(1, input.split('\n').length))}
          onChange={(event) => setInput(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && !event.shiftKey) {
              event.preventDefault()
              void send()
            }
          }}
        />
        <div className="composer-actions">
          {streaming ? (
            <button type="button" className="danger" onClick={stop}>
              Stop
            </button>
          ) : (
            <button
              type="button"
              className="primary"
              onClick={() => void send()}
              disabled={input.trim().length === 0}
            >
              Send
            </button>
          )}
        </div>
      </footer>

      {settingsOpen ? (
        <SettingsDialog
          providers={providers}
          config={config}
          onClose={() => setSettingsOpen(false)}
          onSaved={(view) => setConfig(view)}
        />
      ) : null}
    </div>
  )
}
