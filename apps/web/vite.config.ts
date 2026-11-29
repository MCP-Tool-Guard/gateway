import type { IncomingMessage, ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { resolve } from 'node:path'
import tailwindcss from '@tailwindcss/vite'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite-plus'
import { requestOrigin, sameOriginRequest } from '../../packages/gateway/src/origin-policy.js'

function sameOriginApiRequests(server: {
  httpServer: { address(): AddressInfo | string | null } | null
}) {
  return (request: IncomingMessage, response: ServerResponse, next: () => void) => {
    const address = server.httpServer?.address()
    const port = address && typeof address !== 'string' ? address.port : undefined
    if (
      !port ||
      !requestOrigin(request.headers.host, 'web', port) ||
      (request.url?.startsWith('/api') &&
        !sameOriginRequest(
          request.headers.host,
          request.headers.origin,
          'web',
          port,
          !['GET', 'HEAD', 'OPTIONS'].includes(request.method ?? ''),
        ))
    ) {
      response.statusCode = 403
      response.setHeader('Content-Type', 'application/json')
      response.end(
        JSON.stringify({
          error: 'Dashboard requests require the configured host and same origin.',
        }),
      )
      return
    }
    next()
  }
}

export default defineConfig({
  plugins: [
    react(),
    tailwindcss(),
    {
      name: 'validate-dashboard-api-origin',
      configureServer(server) {
        server.middlewares.use(sameOriginApiRequests(server))
      },
      configurePreviewServer(server) {
        server.middlewares.use(sameOriginApiRequests(server))
      },
    },
  ],
  server: {
    host: '127.0.0.1',
    port: Number(process.env.ATG_DEV_PORT ?? 5173),
    strictPort: true,
    cors: false,
    allowedHosts: ['atg.localhost'],
    proxy: {
      '/api': {
        target: 'http://127.0.0.1:8787',
        changeOrigin: true,
        headers: { origin: 'http://127.0.0.1:8787' },
      },
    },
  },
  preview: {
    host: '127.0.0.1',
    cors: false,
    allowedHosts: ['atg.localhost'],
  },
  resolve: {
    alias: {
      '@': resolve(import.meta.dirname, './src'),
    },
  },
})
