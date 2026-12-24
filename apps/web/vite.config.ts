import { defineConfig } from 'vite'

export default defineConfig({
  server: {
    host: '127.0.0.1',
    proxy: {
      '/api': { target: process.env.TABLE_SERVER_URL ?? 'http://127.0.0.1:3000', ws: true },
    },
  },
})
