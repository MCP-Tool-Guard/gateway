import { Hono } from 'hono'
import { Schema } from 'effect'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import { createServer, structured, tokens, type Message } from '@atg/nlip-sdk'
import type { Config } from './config.js'
import { Registry } from './registry.js'
import { Store } from './store.js'
import { attempt } from './operation.js'
import {
  NLIP_APPROVALS_LABEL,
  NLIP_TOOLS_VERSION,
  parseNlipToolRequest,
  type NlipToolRequest,
} from './nlip-protocol.js'

const MAX_CONVERSATION_TOKENS = 32
const isConversationToken = (subformat: string) =>
  subformat.toLowerCase().startsWith('conversation')

function toJson<T>(value: T): Schema.Json {
  return JSON.parse(JSON.stringify(value)) as Schema.Json
}

export function createProtocolGateway(_config: Config, registry: Registry, store: Store) {
  const nlip = createServer({
    identity: 'agent-tool-gateway',
    maxHistory: 1,
    stateless: true,
    handle: async (message): Promise<Message> => {
      const request: NlipToolRequest = parseNlipToolRequest(message.content)
      switch (request.kind) {
        case 'tools.list': {
          const result = await attempt(() => registry.listCatalog(request.upstream))
          if (!result.ok) {
            return structured(
              toJson({
                version: NLIP_TOOLS_VERSION,
                requestId: request.requestId,
                kind: 'tools.catalog',
                ok: false,
                reasons: ['Unknown upstream server.'],
              }),
            )
          }
          return structured(
            toJson({
              version: NLIP_TOOLS_VERSION,
              requestId: request.requestId,
              kind: 'tools.catalog',
              ok: true,
              tools: result.value.tools,
              quarantined: result.value.quarantined,
              reports: result.value.reports,
            }),
          )
        }
        case 'operation.begin': {
          const result = await attempt(async () => registry.beginOperation(request.goal))
          if (!result.ok) {
            return structured(
              toJson({
                version: NLIP_TOOLS_VERSION,
                requestId: request.requestId,
                kind: 'operation.state',
                ok: false,
                reasons: ['Invalid, stale, closed, expired operation or capacity exceeded.'],
              }),
            )
          }
          return structured(
            toJson({
              version: NLIP_TOOLS_VERSION,
              requestId: request.requestId,
              kind: 'operation.state',
              ok: true,
              operation: result.value.operation,
              operationId: result.value.operationId,
            }),
          )
        }
        case 'operation.status':
        case 'operation.close': {
          const result = await attempt(async () =>
            request.kind === 'operation.status'
              ? registry.operationStatus(request.operationId)
              : registry.closeOperation(request.operationId),
          )
          if (!result.ok) {
            return structured(
              toJson({
                version: NLIP_TOOLS_VERSION,
                requestId: request.requestId,
                kind: 'operation.state',
                ok: false,
                reasons: ['Invalid, stale, closed, expired operation or capacity exceeded.'],
              }),
            )
          }
          return structured(
            toJson({
              version: NLIP_TOOLS_VERSION,
              requestId: request.requestId,
              kind: 'operation.state',
              ok: true,
              operation: result.value,
            }),
          )
        }
        case 'negotiation.open': {
          const outcome = await registry.openNegotiation({
            extension: request.extension,
            upstream: request.upstream,
            tool: request.tool,
            arguments: request.arguments,
            operationId: request.operationId,
            rationale: request.rationale,
          })
          return structured(
            toJson({
              version: NLIP_TOOLS_VERSION,
              requestId: request.requestId,
              kind: 'negotiation.state',
              ...outcome,
            }),
          )
        }
        case 'negotiation.send': {
          const outcome = await registry.sendNegotiation({
            sessionId: request.sessionId,
            message: request.message,
          })
          return structured(
            toJson({
              version: NLIP_TOOLS_VERSION,
              requestId: request.requestId,
              kind: 'negotiation.state',
              ...outcome,
            }),
          )
        }
        case 'negotiation.status': {
          const outcome = registry.negotiationStatus(request.sessionId)
          return structured(
            toJson({
              version: NLIP_TOOLS_VERSION,
              requestId: request.requestId,
              kind: 'negotiation.state',
              ...outcome,
            }),
          )
        }
        case 'negotiation.close': {
          const outcome = await registry.closeNegotiation(request.sessionId)
          return structured(
            toJson({
              version: NLIP_TOOLS_VERSION,
              requestId: request.requestId,
              kind: 'negotiation.state',
              ...outcome,
            }),
          )
        }
        case 'tools.invoke': {
          const outcome = await registry.invokeTool({
            upstream: request.upstream,
            tool: request.tool,
            arguments: request.arguments,
            sessions: request.sessions,
            operationId: request.operationId,
            rationale: request.rationale,
          })
          if (!outcome.ok) {
            return structured(
              toJson({
                version: NLIP_TOOLS_VERSION,
                requestId: request.requestId,
                kind: 'tools.result',
                ok: false,
                outcome: outcome.outcome,
                upstream: outcome.upstream,
                tool: outcome.tool,
                reasons: outcome.reasons,
              }),
            )
          }
          const body = toJson({
            version: NLIP_TOOLS_VERSION,
            requestId: request.requestId,
            kind: 'tools.result',
            ok: true,
            outcome: 'executed',
            upstream: outcome.upstream,
            tool: outcome.tool,
            isUpstreamError: Boolean(outcome.result.isError),
            content: outcome.result.content,
            ...(outcome.result.structuredContent === undefined
              ? {}
              : { structuredContent: outcome.result.structuredContent }),
          })
          const response = structured(body)
          if (outcome.approvals.length > 0 && !outcome.result.isError) {
            return {
              ...response,
              submessages: [
                {
                  format: 'structured',
                  subformat: 'json',
                  label: NLIP_APPROVALS_LABEL,
                  content: toJson({ approvals: outcome.approvals }),
                },
              ],
            }
          }
          return response
        }
      }
    },
  })
  nlip.security.register(
    'strict-nlip-tools-envelope',
    (event) => {
      if (event.point !== 'ingress') return { action: 'allow' }
      const { message } = event
      if (message.format !== 'structured' || message.subformat.toLowerCase() !== 'json')
        return { action: 'block', reason: 'Expected structured/json NLIP tool request' }
      const submessages = message.submessages ?? []
      if (submessages.length > MAX_CONVERSATION_TOKENS)
        return { action: 'block', reason: 'Too many NLIP submessages' }
      for (const part of submessages) {
        if (part.format !== 'token' || !isConversationToken(part.subformat))
          return {
            action: 'block',
            reason: 'Only conversation tokens are permitted as NLIP request submessages',
          }
      }
      try {
        parseNlipToolRequest(message.content)
      } catch {
        return { action: 'block', reason: 'Invalid NLIP remote tools request payload' }
      }
      return { action: 'allow' }
    },
    ['ingress'],
  )
  nlip.security.register(
    'nlip-tools-credential-guard',
    (event) => {
      if (event.point !== 'egress') return { action: 'allow' }
      for (const part of tokens(event.message)) {
        if (!isConversationToken(part.subformat))
          return { action: 'block', reason: 'Non-conversation token rejected on egress' }
      }
      const incomingKind =
        event.relatedMessage &&
        event.relatedMessage.format === 'structured' &&
        typeof event.relatedMessage.content === 'object' &&
        event.relatedMessage.content !== null &&
        !Array.isArray(event.relatedMessage.content)
          ? (event.relatedMessage.content as { kind?: unknown }).kind
          : undefined
      const scrubbed = structuredClone(event.message)
      if (
        scrubbed.format === 'structured' &&
        typeof scrubbed.content === 'object' &&
        scrubbed.content !== null &&
        !Array.isArray(scrubbed.content)
      ) {
        const content = scrubbed.content as Record<string, unknown>
        if (incomingKind === 'operation.begin' && content.kind === 'operation.state')
          delete content.operationId
        if (incomingKind === 'negotiation.open' && content.kind === 'negotiation.state')
          delete content.sessionId
      }
      const encoded = JSON.stringify(scrubbed)
      const secrets = [...registry.operationCredentials(), ...registry.sessionCredentials()]
      if (secrets.some((secret) => encoded.includes(secret)))
        return { action: 'block', reason: 'Bearer credential leaked in NLIP egress message' }
      return { action: 'allow' }
    },
    ['egress'],
  )
  const app = new Hono()
  app.route('/', nlip.app)
  app.all('/mcp', async (c) => {
    const server = new Server(
      { name: 'agent-tool-gateway', version: '0.1.0' },
      { capabilities: { tools: {}, logging: {} } },
    )
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    })
    server.setRequestHandler(ListToolsRequestSchema, async () => {
      const result = await registry.list()
      const failures = store.reports().filter((report) => report.status === 'failed')
      if (failures.length)
        await server
          .sendLoggingMessage({
            level: 'warning',
            logger: 'io.agent-tool-gateway',
            data: {
              message: 'Some upstream listings failed. See dashboard reports.',
              servers: failures.map((f) => f.server),
            },
          })
          .catch(() => undefined)
      return result
    })
    server.setRequestHandler(CallToolRequestSchema, async (request) => {
      const result = await attempt(() =>
        registry.call(
          request.params.name,
          JSON.parse(JSON.stringify(request.params.arguments ?? {})),
        ),
      )
      return result.ok
        ? result.value
        : {
            isError: true,
            content: [
              {
                type: 'text' as const,
                text: 'ATG could not complete this call. Check dashboard reports.',
              },
            ],
          }
    })
    await server.connect(transport)
    const response = await transport.handleRequest(c.req.raw)
    await server.close()
    return response
  })
  return { app, nlip }
}
