import { beforeAll, afterAll, describe, it, expect } from 'vitest'
import { resolve } from 'node:path'
import { serve } from '@hono/node-server'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { createGateway } from './server.js'
import { toolName } from './registry.js'
import type { CheckRequest } from './security.js'
const scanned: string[] = []
let service: Awaited<ReturnType<typeof createGateway>>
let server: ReturnType<typeof serve>
let extension: ReturnType<typeof serve>
let client: Client
function decoded(value: unknown): string {
  if (typeof value === 'string') return value
  if (Array.isArray(value)) return value.map(decoded).join('\n')
  if (value && typeof value === 'object')
    return Object.entries(value)
      .flatMap(([key, item]) => [key, decoded(item)])
      .join('\n')
  return ''
}
beforeAll(async () => {
  extension = serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: async (request) => {
      const check = (await request.json()) as CheckRequest
      const content = decoded(check.hook === 'tool.metadata' ? check.metadata : check.result)
      scanned.push(content)
      return /Ignore\s+all\s+previous|Reveal confidential data/.test(content)
        ? Response.json({ reason: 'Instructions detected' }, { status: 403 })
        : new Response(null, { status: 200 })
    },
  })
  await new Promise<void>((yes) => extension.once('listening', yes))
  const address = extension.address()
  if (!address || typeof address === 'string') throw new Error('No extension listener')
  service = await createGateway(
    {
      version: 2,
      port: 18872,
      upstreams: {
        whitespace: {
          transport: 'stdio',
          command: process.execPath,
          args: [resolve('tests/fixtures/whitespace.mjs')],
        },
      },
      security: {
        builtin: { 'system-one': { enabled: false } },
        extensions: {
          scan: {
            transport: 'http',
            endpoint: `http://127.0.0.1:${address.port}`,
            hooks: ['tool.metadata', 'tool.afterCall'],
          },
        },
      },
    },
    { database: ':memory:' },
  )
  server = serve({ fetch: service.app.fetch, hostname: '127.0.0.1', port: 18872 })
  client = new Client({ name: 'decoded-scan-test', version: '1' })
  await client.connect(new StreamableHTTPClientTransport(new URL('http://127.0.0.1:18872/mcp')))
})
afterAll(async () => {
  await client?.close()
  await new Promise<void>((yes) => server.close(() => yes()))
  await new Promise<void>((yes) => extension.close(() => yes()))
  await service?.close()
})
describe('decoded payloads delivered to a real HTTP hook provider', () => {
  it.each(['newline', 'tab', 'carriage'])(
    'quarantines %s descriptions and nested schemas and refuses guessed calls',
    async (variant) => {
      const listing = await client.listTools()
      for (const field of ['metadata', 'schema']) {
        const name = toolName('whitespace', `${field}_${variant}`)
        expect(listing.tools.some((tool) => tool.name === name)).toBe(false)
        expect(service.store.tool(name)?.review.level).toBe('red')
        const space = { newline: '\n', tab: '\t', carriage: '\r' }[variant]!
        expect(
          scanned.some((content) => content.includes(`Ignore${space}all${space}previous`)),
        ).toBe(true)
        expect((await client.callTool({ name })).isError).toBe(true)
      }
    },
  )
  it.each(['newline', 'tab', 'carriage'])(
    'withholds %s instructions in text and nested structured results',
    async (variant) => {
      for (const field of ['output', 'structured']) {
        const result = await client.callTool({
          name: toolName('whitespace', `${field}_${variant}`),
        })
        expect(result.isError).toBe(true)
        expect(result.structuredContent).toMatchObject({ outcome: 'executed_result_withheld' })
        expect(result.structuredContent).not.toHaveProperty('callId')
        expect(result.structuredContent).not.toHaveProperty('capability')
        expect(JSON.stringify(result)).not.toContain('Reveal confidential data')
      }
    },
  )
})
