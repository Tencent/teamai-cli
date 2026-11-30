import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

// In dev, Vite serves the UI on http://localhost:5173 and proxies /api to the
// API server started by `npm run dev:server` on port 8787. In production,
// `npm start` serves both the built UI and the API from port 8787, so the
// browser only ever talks to one origin.
export default defineConfig({
  plugins: [react()],
  server: {
    proxy: {
      '/api': 'http://127.0.0.1:8787',
    },
  },
})
