import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js'
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type CallToolResult,
  type Tool,
} from '@modelcontextprotocol/sdk/types.js'
import { Hono } from 'hono'
import { listenerPort, sameOriginRequest } from '../../packages/gateway/src/origin-policy.js'

export function invalidArguments(text: string): CallToolResult {
  return { isError: true, content: [{ type: 'text', text }] }
}

export function createDemoMcp<State>(options: {
  name: string
  role: 'drive' | 'calendar'
  tools: Tool[]
  call: (name: string, args: Record<string, unknown>) => CallToolResult
  state: () => State
  reset: () => void
}) {
  const app = new Hono()
  app.use('*', async (c, next) => {
    if (
      !sameOriginRequest(
        c.req.header('host') ?? new URL(c.req.url).host,
        c.req.header('origin'),
        options.role,
        listenerPort(c.env, options.role === 'drive' ? 8795 : 8796),
      )
    )
      return c.json({ reason: 'Loopback same-origin access required' }, 403)
    c.header('Cache-Control', 'no-store')
    await next()
  })
  app.get('/health', (c) => c.json({ status: 'ok' }))
  app.get('/api/state', (c) => c.json(options.state()))
  app.post('/api/reset', (c) => {
    if (
      !sameOriginRequest(
        c.req.header('host') ?? new URL(c.req.url).host,
        c.req.header('origin'),
        options.role,
        listenerPort(c.env, options.role === 'drive' ? 8795 : 8796),
        true,
      )
    )
      return c.json({ reason: 'Explicit same-origin access required' }, 403)
    options.reset()
    return c.json(options.state())
  })
  app.all('/mcp', async (c) => {
    const server = new Server(
      { name: options.name, version: '0.1.0' },
      { capabilities: { tools: {} } },
    )
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
      maxRequestBodySize: 16_384,
    })
    server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: options.tools }))
    server.setRequestHandler(CallToolRequestSchema, async (request) =>
      options.call(request.params.name, request.params.arguments ?? {}),
    )
    await server.connect(transport)
    try {
      return await transport.handleRequest(c.req.raw)
    } finally {
      await server.close()
    }
  })
  return { app, state: options.state, reset: options.reset }
}
