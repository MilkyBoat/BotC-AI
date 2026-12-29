import { defineConfig } from 'vite'
import { fileURLToPath } from 'node:url'

export default defineConfig({
  build: {
    rolldownOptions: { input: {
      game: fileURLToPath(new URL('./index.html', import.meta.url)),
      developer: fileURLToPath(new URL('./developer/index.html', import.meta.url)),
    } },
  },
  server: {
    host: '127.0.0.1',
    proxy: {
      '/api': { target: process.env.TABLE_SERVER_URL ?? 'http://127.0.0.1:3000', ws: true },
    },
  },
})
