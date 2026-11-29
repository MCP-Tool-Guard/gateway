import { serve } from '@hono/node-server'
import { createDriveMcpServer } from './drive.js'

const { app } = createDriveMcpServer()
serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 8795 }, () => {
  console.log('Cloud workspace at http://127.0.0.1:8795/. Cloud-drive MCP at /mcp')
})
