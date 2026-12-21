import { defineConfig } from 'vite'

// The API server serves this build at the same origin as the session cookie.
export default defineConfig({
  build: { assetsInlineLimit: 0 },
})
