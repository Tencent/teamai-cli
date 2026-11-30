export type Protocol = 'openai' | 'anthropic'

export interface ProviderPreset {
  id: string
  label: string
  protocol: Protocol
  baseUrl: string
  models: string[]
}

/** What GET/POST /api/config returns: the saved settings with the key masked. */
export interface ConfigView {
  configured: boolean
  providerId: string
  protocol: Protocol
  baseUrl: string
  model: string
  apiKeyMasked: string | null
}

/** The editable Settings form; apiKey empty means "keep the saved key". */
export interface SettingsForm {
  providerId: string
  protocol: Protocol
  baseUrl: string
  model: string
  apiKey: string
}

export interface ChatMessage {
  role: 'user' | 'assistant'
  content: string
  error?: string
}

export interface TestResult {
  ok: boolean
  message: string
}
