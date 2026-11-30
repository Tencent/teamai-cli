import { useEffect, useState } from 'react'
import { saveConfig, testConfig } from './api'
import type { ConfigView, ProviderPreset, SettingsForm } from './types'

interface Props {
  providers: ProviderPreset[]
  config: ConfigView | null
  onClose: () => void
  onSaved: (config: ConfigView) => void
}

type Status =
  | { kind: 'idle' }
  | { kind: 'busy'; action: 'save' | 'test' }
  | { kind: 'ok'; message: string }
  | { kind: 'error'; message: string }

function initialForm(config: ConfigView | null, providers: ProviderPreset[]): SettingsForm {
  const fallback = providers[0]
  return {
    providerId: config?.providerId ?? fallback?.id ?? 'custom',
    protocol: config?.protocol ?? fallback?.protocol ?? 'openai',
    baseUrl: config?.baseUrl ?? fallback?.baseUrl ?? '',
    model: config?.model ?? '',
    apiKey: '',
  }
}

export function SettingsDialog({ providers, config, onClose, onSaved }: Props) {
  const [form, setForm] = useState<SettingsForm>(() => initialForm(config, providers))
  const [showKey, setShowKey] = useState(false)
  const [status, setStatus] = useState<Status>({ kind: 'idle' })

  // Re-seed the form when the saved config changes (e.g. after Save).
  useEffect(() => {
    setForm(initialForm(config, providers))
    setStatus({ kind: 'idle' })
    setShowKey(false)
  }, [config, providers])

  const selected = providers.find((provider) => provider.id === form.providerId)

  const changeProvider = (id: string): void => {
    const preset = providers.find((provider) => provider.id === id)
    if (!preset) return
    setForm((previous) => ({
      ...previous,
      providerId: preset.id,
      protocol: preset.protocol,
      baseUrl: preset.baseUrl,
      model: preset.models[0] ?? previous.model,
    }))
    setStatus({ kind: 'idle' })
  }

  const save = async (): Promise<void> => {
    setStatus({ kind: 'busy', action: 'save' })
    try {
      const view = await saveConfig(form)
      onSaved(view)
      setForm((previous) => ({ ...previous, apiKey: '' }))
      setStatus({ kind: 'ok', message: 'Settings saved.' })
    } catch (error) {
      setStatus({ kind: 'error', message: error instanceof Error ? error.message : 'Save failed.' })
    }
  }

  const test = async (): Promise<void> => {
    setStatus({ kind: 'busy', action: 'test' })
    const result = await testConfig(form)
    setStatus(result.ok ? { kind: 'ok', message: result.message } : { kind: 'error', message: result.message })
  }

  return (
    <div className="overlay" onClick={onClose}>
      <div
        className="dialog"
        role="dialog"
        aria-modal="true"
        aria-label="Settings"
        onClick={(event) => event.stopPropagation()}
      >
        <h2>Settings</h2>
        <p className="dialog-hint">
          The API key is saved on the server only (apps/web-chat/data/config.json, git-ignored) and never sent back to
          the browser in full.
        </p>

        <label>
          Provider
          <select value={form.providerId} onChange={(event) => changeProvider(event.target.value)}>
            {providers.map((provider) => (
              <option key={provider.id} value={provider.id}>
                {provider.label}
              </option>
            ))}
          </select>
        </label>

        <label>
          Base URL
          <input
            type="text"
            value={form.baseUrl}
            placeholder={form.protocol === 'anthropic' ? 'https://api.anthropic.com' : 'https://api.openai.com/v1'}
            onChange={(event) => setForm((previous) => ({ ...previous, baseUrl: event.target.value }))}
          />
          <small>
            {form.protocol === 'anthropic'
              ? 'Anthropic protocol: the root URL — the server appends /v1/messages.'
              : 'OpenAI-compatible: include the version path — the server appends /chat/completions.'}
          </small>
        </label>

        <label>
          Model
          <input
            type="text"
            list="model-suggestions"
            value={form.model}
            placeholder={selected?.models[0] ?? 'model name'}
            onChange={(event) => setForm((previous) => ({ ...previous, model: event.target.value }))}
          />
          <datalist id="model-suggestions">
            {(selected?.models ?? []).map((model) => (
              <option key={model} value={model} />
            ))}
          </datalist>
          <small>Free text — the suggestions come from the selected provider.</small>
        </label>

        <label>
          API key
          <span className="key-row">
            <input
              type={showKey ? 'text' : 'password'}
              value={form.apiKey}
              placeholder={
                config?.apiKeyMasked ? `Saved ${config.apiKeyMasked} — leave blank to keep` : 'sk-…'
              }
              onChange={(event) => setForm((previous) => ({ ...previous, apiKey: event.target.value }))}
              autoComplete="off"
            />
            <button type="button" onClick={() => setShowKey((value) => !value)}>
              {showKey ? 'Hide' : 'Show'}
            </button>
          </span>
          <small>Required. Stored server-side only.</small>
        </label>

        {status.kind !== 'idle' ? (
          <p className={`status ${status.kind === 'error' ? 'error' : status.kind === 'ok' ? 'ok' : ''}`}>
            {status.kind === 'busy' ? (status.action === 'save' ? 'Saving…' : 'Testing…') : status.message}
          </p>
        ) : null}

        <div className="dialog-actions">
          <button type="button" onClick={onClose}>
            Close
          </button>
          <button type="button" onClick={() => void test()} disabled={status.kind === 'busy'}>
            Test connection
          </button>
          <button type="button" className="primary" onClick={() => void save()} disabled={status.kind === 'busy'}>
            Save
          </button>
        </div>
      </div>
    </div>
  )
}
