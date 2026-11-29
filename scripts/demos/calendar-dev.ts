import { serve } from '@hono/node-server'
import { createCalendarMcpServer } from './calendar.js'

const { app } = createCalendarMcpServer()
serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 8796 }, () => {
  console.log('Calendar MCP at http://127.0.0.1:8796/mcp')
})
