import { serve } from '@hono/node-server'
import { createEmailMcpServer } from './index.js'

const { app } = createEmailMcpServer()
serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 8794 }, () => {
  console.log('Email MCP at http://127.0.0.1:8794/mcp')
})
