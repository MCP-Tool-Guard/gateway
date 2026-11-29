import { afterEach, vi } from 'vitest'
import { serve } from '@hono/node-server'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js'
import {
  ListToolsRequestSchema,
  CallToolRequestSchema,
  type CallToolResult,
} from '@modelcontextprotocol/sdk/types.js'
import { createServer, structured } from '@atg/nlip-sdk'
import type { Config, Extension } from './config.js'
import { Registry } from './registry.js'
import { Store } from './store.js'
import { createProtocolGateway } from './protocol-gateway.js'
import { snapshot, type CheckRequest, type SessionBinding } from './security.js'

export const cleanup: (() => Promise<unknown> | unknown)[] = []
afterEach(async () => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  for (const close of cleanup.splice(0).reverse()) await close()
})
export async function listen(fetch: (request: Request) => Response | Promise<Response>) {
  const server = serve({ fetch, hostname: '127.0.0.1', port: 0 })
  await new Promise<void>((resolve) => server.once('listening', resolve))
  cleanup.push(() => new Promise<void>((resolve) => server.close(() => resolve())))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('No listener')
  return { url: `http://127.0.0.1:${address.port}`, port: address.port }
}
export const configuration = (extensions: Record<string, Extension> = {}): Config => ({
  version: 2,
  port: 18870,
  upstreams: {},
  security: { builtin: { 'system-one': { enabled: false } }, extensions },
})
export async function service(config: Config) {
  const store = new Store(':memory:')
  const registry = new Registry(config, store)
  const gateway = createProtocolGateway(config, registry, store)
  const listener = await listen(gateway.app.fetch)
  cleanup.push(async () => {
    await registry.close()
    store.close()
  })
  const client = new Client({ name: 'gateway-tests', version: '1' })
  await client.connect(new StreamableHTTPClientTransport(new URL(`${listener.url}/mcp`)))
  cleanup.push(() => client.close())
  return { ...gateway, ...listener, registry, store, client }
}
// Legacy security fixtures use real MCP operations while retaining their original
// check/grant assertions. New operation-boundary tests use the unwrapped service.
export async function operationService(config: Config) {
  const guard = await service(config)
  const callTool = guard.client.callTool.bind(guard.client)
  const credentials = new Map<string, string>()
  const withOperation = async (input: Record<string, unknown>) => {
    input = snapshot(input)
    if (input.operation_id !== undefined) return input
    const goal =
      typeof input.intension === 'string' && input.intension.trim()
        ? input.intension
        : 'Complete the synthetic test task'
    let operation_id = credentials.get(goal)
    if (!operation_id) {
      const result = await callTool({ name: 'atg_begin_operation', arguments: { goal } })
      operation_id = (result.structuredContent as { operation_id: string }).operation_id
      credentials.set(goal, operation_id)
    }
    return { ...input, operation_id }
  }
  const originalCall = guard.registry.call.bind(guard.registry)
  const originalOpen = guard.registry.openSession.bind(guard.registry)
  const originalInvoke = guard.registry.invoke.bind(guard.registry)
  guard.registry.openSession = async (input) =>
    originalOpen(await withOperation(input as Record<string, unknown>))
  guard.registry.invoke = async (input) =>
    originalInvoke(await withOperation(input as Record<string, unknown>))
  guard.registry.call = async (name, args) =>
    originalCall(
      name,
      name.startsWith('atg_') && name !== 'atg_open_session' && name !== 'atg_invoke'
        ? args
        : await withOperation(args),
    )
  return guard
}
export const detail = (result: unknown) =>
  (result as CallToolResult).structuredContent as {
    id: string
    sessionId: string
    state: string
    reasons: string[]
    expiresAt: string
    history: { revision: number; entries: { text: string; kind: string; requestId: string }[] }
    invoke?: {
      tool: string
      arguments: {
        tool: string
        arguments: Record<string, unknown>
        sessions: Record<string, string>
        operation_id?: string
      }
    }
    outcome?: string
  }
export async function upstream(
  initial?: CallToolResult,
  options: {
    name?: string
    description?: string
    properties?: Record<string, unknown>
    destructive?: boolean
  } = {},
) {
  let description = options.description ?? 'Starts a synthetic job.'
  let destructive = options.destructive
  let result = initial ?? {
    content: [{ type: 'text' as const, text: 'withheld-private-output' }],
    structuredContent: { unchanged: true },
  }
  const argumentsSeen: unknown[] = []
  const endpoint = await listen(async (request) => {
    const server = new Server(
      { name: 'test-upstream', version: '1' },
      { capabilities: { tools: {} } },
    )
    server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: [
        {
          name: options.name ?? 'run',
          description,
          ...(destructive === undefined ? {} : { annotations: { destructiveHint: destructive } }),
          inputSchema: {
            type: 'object',
            ...(options.properties ? { properties: options.properties } : {}),
          },
        },
      ],
    }))
    server.setRequestHandler(CallToolRequestSchema, async (request) => {
      argumentsSeen.push(request.params.arguments)
      return result
    })
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    })
    await server.connect(transport)
    const response = await transport.handleRequest(request)
    await server.close()
    return response
  })
  return {
    ...endpoint,
    argumentsSeen,
    executions: () => argumentsSeen.length,
    changeMetadata: () => {
      description += ' changed'
    },
    destructive: (value: boolean | undefined) => {
      destructive = value
    },
    output: (value: CallToolResult) => {
      result = value
    },
  }
}
export type Envelope = {
  kind: 'security.check' | 'security.context' | 'security.close'
  request: CheckRequest
  session?: SessionBinding
  message?: string
  subjectHash?: string
}
export async function authority(transport: 'http' | 'nlip' = 'nlip', requireContext = true) {
  const requests: Envelope[] = []
  const consumed = new Set<string>()
  const grants = new Map<string, string>()
  const decide = (body: Envelope) => {
    requests.push(body)
    if (body.kind === 'security.close') {
      if (body.session) grants.delete(body.session.id)
      return { kind: 'security.closed', sessionId: body.session?.id, subjectHash: body.subjectHash }
    }
    const request = body.request
    let approved = false
    let data: unknown
    if (body.session?.intent === 'negotiate') {
      approved = !requireContext || request.context.length > 0
      if (approved) {
        grants.set(body.session.id, request.subjectHash)
        data = {
          kind: 'negotiation.grant',
          sessionId: body.session.id,
          subjectHash: request.subjectHash,
          expiresAt: new Date(Date.now() + 14 * 60 * 1000).toISOString(),
          allocation: { serverId: 'private-host' },
        }
      }
    } else if (body.session?.intent === 'invoke') {
      approved =
        grants.get(body.session.id) === request.subjectHash && !consumed.has(body.session.id)
      if (approved) {
        consumed.add(body.session.id)
        data = { kind: 'resource.allocation', version: 1, allocation: { serverId: 'private-host' } }
      }
    }
    return {
      kind: 'security.decision',
      requestId: request.requestId,
      subjectHash: request.subjectHash,
      decision: approved ? 'approve' : 'deny',
      reason: `Evidence required ${body.session?.id ?? ''}`,
      ...(data ? { data } : {}),
    }
  }
  const nlip = createServer({
    identity: 'deterministic-authority',
    handle: (message) =>
      structured(
        decide(message.content as unknown as Envelope) as Parameters<typeof structured>[0],
      ),
  })
  const endpoint = await listen(
    transport === 'nlip'
      ? nlip.app.fetch
      : async (request) => {
          const raw = (await request.json()) as Envelope | CheckRequest
          const body = 'kind' in raw ? raw : { kind: 'security.check' as const, request: raw }
          const result = decide(body)
          return Response.json(result, {
            status:
              result.kind === 'security.closed' ||
              ('decision' in result && result.decision === 'approve')
                ? 200
                : 403,
          })
        },
  )
  return {
    ...endpoint,
    requests,
    consumed,
    grants,
    nlip,
    extension: {
      transport,
      endpoint: endpoint.url,
      hooks: ['tool.beforeCall'],
    } satisfies Extension,
  }
}
