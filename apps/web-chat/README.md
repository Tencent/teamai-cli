# TeamAI Web Chat

A small web app the whole team can develop together: chat with any LLM provider, configure the API key in the UI, and never leak the key to the browser or the repository.

This is a standalone app under `apps/web-chat/` — it has its own `package.json`, dependencies, and toolchain, and does not affect the `teamai-cli` package.

## Tech choices

| Piece | Choice | Why |
| --- | --- | --- |
| Frontend | React 19 + Vite + TypeScript | The repo is TypeScript; Vite gives instant dev reload and a one-command build. |
| API server | Express on Node 20+ | A backend proxy keeps the API key server-side (a pure-frontend app would expose the key in the browser and fight provider CORS). |
| Key storage | `apps/web-chat/data/config.json` | Git-ignored (see `.gitignore`), written with mode `0600`, returned to the browser only as a masked string. |
| Streaming | SSE end to end | The provider's stream is relayed as normalized `data:` events, so the UI renders tokens as they arrive. |
| Protocols | OpenAI-compatible + Anthropic | Covers OpenAI, DeepSeek, Zhipu GLM, Moonshot Kimi, and any OpenAI-compatible endpoint, plus Anthropic's native API. |

## Quick start

```bash
cd apps/web-chat
npm install
npm run dev
```

Open http://localhost:5173. Vite serves the UI and proxies `/api` to the API server on port 8787.

### Configure a provider

1. Click **Settings** (it opens by itself when no key is saved yet).
2. Pick a **Provider** — the base URL and protocol fill in automatically; choose *Custom (OpenAI-compatible)* for anything else.
3. Type or pick a **Model** (free text; the provider offers suggestions).
4. Paste the **API key** and **Save**, then **Test connection** to prove the key, endpoint, and model all work.

The key is validated on save (non-empty, ≥ 8 characters, no spaces; the base URL must be a valid http(s) URL; the model must be non-empty). Leave the key field blank on later saves to keep the stored one.

### Chat

Type a message and press Enter. Replies stream in as they are generated. Conversations are multi-turn — the whole history is sent with each message. **Stop** cancels a running reply, **New chat** starts over. Failures surface in the chat with a mapped reason (invalid key, insufficient balance or quota, unknown model, unreachable endpoint…).

## Production build

```bash
npm run build   # builds the UI into dist/
npm start       # serves dist/ and /api on http://127.0.0.1:8787
```

`PORT` and `HOST` environment variables override the defaults (`8787`, `127.0.0.1`). The server binds to loopback by default; set `HOST=0.0.0.0` deliberately if teammates should reach it over the network — remember the saved key is then usable by anyone who can reach the port.

## Layout

```
apps/web-chat/
├── server/          # Express API: config storage, provider presets, LLM proxy
│   ├── index.ts     # routes: /api/providers, /api/config, /api/config/test, /api/chat
│   ├── config.ts    # validate + persist settings (key stays server-side)
│   ├── llm.ts       # upstream requests, SSE parsing, error mapping
│   └── providers.ts # provider presets (OpenAI, Anthropic, DeepSeek, Zhipu, Kimi, custom)
├── src/             # React UI (chat, settings dialog, streaming client)
└── data/            # created at runtime, git-ignored, holds config.json (mode 0600)
```

## Contributing

Follow the repository workflow: branch off `main`, commit, open a PR. Ideas that fit the current shape:

- Markdown rendering for assistant replies
- Listing models live from the provider's `/v1/models`
- Persisting conversations (server-side sessions or local export)
- System prompts / sampling parameters in Settings

## Security notes

- The API key is stored only in `apps/web-chat/data/config.json`, which `.gitignore` keeps out of the repo; the file is written with mode `0600`.
- `GET /api/config` never returns the key — only a masked preview (`tes****3456`).
- All provider calls go through the backend; the key never appears in browser requests, logs, or the repo.
