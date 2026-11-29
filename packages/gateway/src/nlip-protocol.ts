import { randomUUID } from 'node:crypto'
import { Schema } from 'effect'
import { ClientSession, extractFields, structured, type Message } from '@atg/nlip-sdk'

export const NLIP_TOOLS_VERSION = 1 as const
export const NLIP_APPROVALS_LABEL = 'atg.approvals' as const
export const DEFAULT_TOOLS_CACHE_TTL_MS = 5 * 60 * 1000

const strict = { onExcessProperty: 'error' } as const
const NonEmpty = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4096))
const RequestId = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128))
const Identifier = Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,47}$/u))
const Credential = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/))
const Rationale = Schema.String.check(Schema.isMaxLength(4096))
const Arguments = Schema.Record(Schema.String, Schema.Json)
const Version = Schema.Literal(NLIP_TOOLS_VERSION)

export const ToolsListRequestSchema = Schema.Struct({
  version: Version,
  requestId: RequestId,
  kind: Schema.Literal('tools.list'),
  upstream: Schema.optional(Identifier),
})
export const ToolsInvokeRequestSchema = Schema.Struct({
  version: Version,
  requestId: RequestId,
  kind: Schema.Literal('tools.invoke'),
  upstream: Identifier,
  tool: NonEmpty,
  arguments: Arguments,
  operationId: Schema.optional(Credential),
  rationale: Schema.optional(Rationale),
  sessions: Schema.optional(Schema.Record(Identifier, Credential)),
})
export const OperationBeginRequestSchema = Schema.Struct({
  version: Version,
  requestId: RequestId,
  kind: Schema.Literal('operation.begin'),
  goal: NonEmpty,
})
export const OperationStatusRequestSchema = Schema.Struct({
  version: Version,
  requestId: RequestId,
  kind: Schema.Literal('operation.status'),
  operationId: Credential,
})
export const OperationCloseRequestSchema = Schema.Struct({
  version: Version,
  requestId: RequestId,
  kind: Schema.Literal('operation.close'),
  operationId: Credential,
})
export const NegotiationOpenRequestSchema = Schema.Struct({
  version: Version,
  requestId: RequestId,
  kind: Schema.Literal('negotiation.open'),
  extension: Identifier,
  upstream: Identifier,
  tool: NonEmpty,
  arguments: Arguments,
  operationId: Credential,
  rationale: Schema.optional(Rationale),
})
export const NegotiationSendRequestSchema = Schema.Struct({
  version: Version,
  requestId: RequestId,
  kind: Schema.Literal('negotiation.send'),
  sessionId: Credential,
  message: NonEmpty,
})
export const NegotiationStatusRequestSchema = Schema.Struct({
  version: Version,
  requestId: RequestId,
  kind: Schema.Literal('negotiation.status'),
  sessionId: Credential,
})
export const NegotiationCloseRequestSchema = Schema.Struct({
  version: Version,
  requestId: RequestId,
  kind: Schema.Literal('negotiation.close'),
  sessionId: Credential,
})

export const NlipToolRequestSchema = Schema.Union([
  ToolsListRequestSchema,
  ToolsInvokeRequestSchema,
  OperationBeginRequestSchema,
  OperationStatusRequestSchema,
  OperationCloseRequestSchema,
  NegotiationOpenRequestSchema,
  NegotiationSendRequestSchema,
  NegotiationStatusRequestSchema,
  NegotiationCloseRequestSchema,
])
export type NlipToolRequest = typeof NlipToolRequestSchema.Type

export const parseNlipToolRequest = (input: unknown): NlipToolRequest =>
  Schema.decodeUnknownSync(NlipToolRequestSchema, strict)(input)

export const ToolOutcomeSchema = Schema.Literals([
  'executed',
  'not_executed',
  'execution_unknown',
  'executed_result_withheld',
])
export type ToolOutcome = typeof ToolOutcomeSchema.Type

export const ApprovalReceiptSchema = Schema.Struct({
  extension: Schema.String,
  hook: Schema.Literals(['tool.metadata', 'tool.beforeCall', 'tool.afterCall']),
  requestId: Schema.String,
  subjectHash: Schema.String,
  data: Schema.Json,
})
export type NlipApprovalReceipt = typeof ApprovalReceiptSchema.Type

export const ApprovalsSubmessageSchema = Schema.Struct({
  approvals: Schema.Array(ApprovalReceiptSchema),
})

export const CatalogToolSchema = Schema.Struct({
  upstream: Identifier,
  tool: NonEmpty,
  gatewayName: NonEmpty,
  description: Schema.optional(Schema.String),
  inputSchema: Schema.Json,
  annotations: Schema.optional(Schema.Json),
  policy: Schema.Struct({
    requiresOperation: Schema.Boolean,
    negotiableExtensions: Schema.Array(Identifier),
  }),
})
export type NlipCatalogTool = typeof CatalogToolSchema.Type

export const OperationRecordSchema = Schema.Struct({
  id: Schema.String,
  goal: Schema.String,
  provenance: Schema.Literal('model_declared'),
  state: Schema.Literals(['active', 'closed', 'expired']),
  createdAt: Schema.String,
  expiresAt: Schema.String,
})
export type NlipOperationRecord = typeof OperationRecordSchema.Type

export const NegotiationSessionSchema = Schema.Struct({
  id: Schema.String,
  extension: Schema.String,
  upstream: Schema.String,
  tool: Schema.String,
  state: Schema.Literals(['awaiting_user', 'approved', 'attempted', 'closed', 'expired', 'failed']),
  createdAt: Schema.String,
  expiresAt: Schema.String,
  reasons: Schema.Array(Schema.String),
  subjectHash: Schema.String,
  history: Schema.Struct({
    revision: Schema.Number,
    entries: Schema.Array(Schema.Json),
    dropped: Schema.Number,
  }),
})
export type NlipNegotiationSession = typeof NegotiationSessionSchema.Type

export const ToolsCatalogResponseSchema = Schema.Union([
  Schema.Struct({
    version: Version,
    requestId: RequestId,
    kind: Schema.Literal('tools.catalog'),
    ok: Schema.Literal(true),
    tools: Schema.Array(CatalogToolSchema),
    quarantined: Schema.Number,
    reports: Schema.Array(Schema.Json),
  }),
  Schema.Struct({
    version: Version,
    requestId: RequestId,
    kind: Schema.Literal('tools.catalog'),
    ok: Schema.Literal(false),
    reasons: Schema.Array(Schema.String),
  }),
])
export type ToolsCatalogResponse = typeof ToolsCatalogResponseSchema.Type

export const ToolsResultResponseSchema = Schema.Union([
  Schema.Struct({
    version: Version,
    requestId: RequestId,
    kind: Schema.Literal('tools.result'),
    ok: Schema.Literal(true),
    outcome: Schema.Literal('executed'),
    upstream: Identifier,
    tool: NonEmpty,
    isUpstreamError: Schema.Boolean,
    content: Schema.Array(Schema.Json),
    structuredContent: Schema.optional(Schema.Json),
  }),
  Schema.Struct({
    version: Version,
    requestId: RequestId,
    kind: Schema.Literal('tools.result'),
    ok: Schema.Literal(false),
    outcome: Schema.Literals(['not_executed', 'execution_unknown', 'executed_result_withheld']),
    upstream: Identifier,
    tool: NonEmpty,
    reasons: Schema.Array(Schema.String),
  }),
])
export type ToolsResultResponse = typeof ToolsResultResponseSchema.Type

export const OperationStateResponseSchema = Schema.Union([
  Schema.Struct({
    version: Version,
    requestId: RequestId,
    kind: Schema.Literal('operation.state'),
    ok: Schema.Literal(true),
    operation: OperationRecordSchema,
    operationId: Schema.optional(Credential),
  }),
  Schema.Struct({
    version: Version,
    requestId: RequestId,
    kind: Schema.Literal('operation.state'),
    ok: Schema.Literal(false),
    reasons: Schema.Array(Schema.String),
  }),
])
export type OperationStateResponse = typeof OperationStateResponseSchema.Type

export const NegotiationStateResponseSchema = Schema.Union([
  Schema.Struct({
    version: Version,
    requestId: RequestId,
    kind: Schema.Literal('negotiation.state'),
    ok: Schema.Literal(true),
    session: NegotiationSessionSchema,
    sessionId: Schema.optional(Credential),
  }),
  Schema.Struct({
    version: Version,
    requestId: RequestId,
    kind: Schema.Literal('negotiation.state'),
    ok: Schema.Literal(false),
    reasons: Schema.Array(Schema.String),
    session: Schema.optional(NegotiationSessionSchema),
    sessionId: Schema.optional(Credential),
  }),
])
export type NegotiationStateResponse = typeof NegotiationStateResponseSchema.Type

export const NlipToolResponseSchema = Schema.Union([
  ToolsCatalogResponseSchema,
  ToolsResultResponseSchema,
  OperationStateResponseSchema,
  NegotiationStateResponseSchema,
])
export type NlipToolResponse = typeof NlipToolResponseSchema.Type

export const parseNlipToolResponse = (input: unknown): NlipToolResponse =>
  Schema.decodeUnknownSync(NlipToolResponseSchema, strict)(input)

export type NlipInvokeClientResult = ToolsResultResponse & {
  approvals: readonly NlipApprovalReceipt[]
}

export class AtgNlipClient {
  private readonly endpoint: string
  private readonly identity: string
  private readonly fetch?: typeof fetch
  private readonly cacheTtlMs: number
  private readonly now: () => number
  private readonly catalogCache = new Map<
    string,
    { value: Extract<ToolsCatalogResponse, { ok: true }>; expiresAt: number }
  >()
  private readonly inflightCatalog = new Map<string, Promise<ToolsCatalogResponse>>()
  private cacheGeneration = 0
  constructor(
    endpoint: string,
    options: {
      identity?: string
      fetch?: typeof fetch
      cacheTtlMs?: number
      now?: () => number
    } = {},
  ) {
    this.endpoint = endpoint
    this.identity = options.identity ?? 'atg-client'
    this.fetch = options.fetch
    this.cacheTtlMs = options.cacheTtlMs ?? DEFAULT_TOOLS_CACHE_TTL_MS
    this.now = options.now ?? Date.now
  }
  invalidateToolsCache(upstream?: string) {
    this.cacheGeneration++
    if (upstream === undefined) {
      this.catalogCache.clear()
      this.inflightCatalog.clear()
      return
    }
    this.catalogCache.delete(upstream)
    this.catalogCache.delete('*')
    this.inflightCatalog.delete(upstream)
    this.inflightCatalog.delete('*')
  }
  private async exchange<K extends NlipToolResponse['kind']>(
    request: NlipToolRequest,
    expectedKind: K,
  ): Promise<{ message: Message; response: Extract<NlipToolResponse, { kind: K }> }> {
    const session = new ClientSession(this.endpoint, this.identity, {
      maxHistory: 1,
      fetch: this.fetch,
    })
    const message = await session.send(structured(request as unknown as Schema.Json))
    if (message.format !== 'structured' || message.subformat.toLowerCase() !== 'json')
      throw new Error('Expected structured/json NLIP response')
    const response = parseNlipToolResponse(message.content)
    if (response.kind !== expectedKind || response.requestId !== request.requestId)
      throw new Error('Correlated NLIP response mismatch')
    return { message, response: response as Extract<NlipToolResponse, { kind: K }> }
  }
  async listTools(
    upstream?: string,
    options: { refresh?: boolean } = {},
  ): Promise<ToolsCatalogResponse> {
    const key = upstream ?? '*'
    if (!options.refresh && this.cacheTtlMs > 0) {
      const cached = this.catalogCache.get(key)
      if (cached && this.now() < cached.expiresAt) return structuredClone(cached.value)
      const pending = this.inflightCatalog.get(key)
      if (pending) return structuredClone(await pending)
    }
    const generation = this.cacheGeneration
    const fetchPromise = (async () => {
      try {
        const { response } = await this.exchange(
          {
            version: NLIP_TOOLS_VERSION,
            requestId: randomUUID(),
            kind: 'tools.list',
            ...(upstream === undefined ? {} : { upstream }),
          },
          'tools.catalog',
        )
        if (this.cacheGeneration === generation) {
          if (response.ok && this.cacheTtlMs > 0) {
            this.catalogCache.set(key, {
              value: structuredClone(response),
              expiresAt: this.now() + this.cacheTtlMs,
            })
          } else {
            this.catalogCache.delete(key)
          }
        }
        return response
      } catch (error) {
        if (this.cacheGeneration === generation) this.catalogCache.delete(key)
        throw error
      }
    })()
    if (!options.refresh && this.cacheTtlMs > 0) this.inflightCatalog.set(key, fetchPromise)
    try {
      return structuredClone(await fetchPromise)
    } finally {
      if (this.inflightCatalog.get(key) === fetchPromise) this.inflightCatalog.delete(key)
    }
  }
  async beginOperation(goal: string): Promise<OperationStateResponse> {
    const { response } = await this.exchange(
      {
        version: NLIP_TOOLS_VERSION,
        requestId: randomUUID(),
        kind: 'operation.begin',
        goal,
      },
      'operation.state',
    )
    return response
  }
  async operationStatus(operationId: string): Promise<OperationStateResponse> {
    const { response } = await this.exchange(
      {
        version: NLIP_TOOLS_VERSION,
        requestId: randomUUID(),
        kind: 'operation.status',
        operationId,
      },
      'operation.state',
    )
    return response
  }
  async closeOperation(operationId: string): Promise<OperationStateResponse> {
    const { response } = await this.exchange(
      {
        version: NLIP_TOOLS_VERSION,
        requestId: randomUUID(),
        kind: 'operation.close',
        operationId,
      },
      'operation.state',
    )
    return response
  }
  async openNegotiation(input: {
    extension: string
    upstream: string
    tool: string
    arguments: Record<string, Schema.Json>
    operationId: string
    rationale?: string
  }): Promise<NegotiationStateResponse> {
    try {
      const { response } = await this.exchange(
        {
          version: NLIP_TOOLS_VERSION,
          requestId: randomUUID(),
          kind: 'negotiation.open',
          extension: input.extension,
          upstream: input.upstream,
          tool: input.tool,
          arguments: input.arguments,
          operationId: input.operationId,
          ...(input.rationale === undefined ? {} : { rationale: input.rationale }),
        },
        'negotiation.state',
      )
      if (!response.ok) this.invalidateToolsCache(input.upstream)
      return response
    } catch (error) {
      this.invalidateToolsCache(input.upstream)
      throw error
    }
  }
  async sendNegotiation(sessionId: string, message: string): Promise<NegotiationStateResponse> {
    const { response } = await this.exchange(
      {
        version: NLIP_TOOLS_VERSION,
        requestId: randomUUID(),
        kind: 'negotiation.send',
        sessionId,
        message,
      },
      'negotiation.state',
    )
    return response
  }
  async negotiationStatus(sessionId: string): Promise<NegotiationStateResponse> {
    const { response } = await this.exchange(
      {
        version: NLIP_TOOLS_VERSION,
        requestId: randomUUID(),
        kind: 'negotiation.status',
        sessionId,
      },
      'negotiation.state',
    )
    return response
  }
  async closeNegotiation(sessionId: string): Promise<NegotiationStateResponse> {
    const { response } = await this.exchange(
      {
        version: NLIP_TOOLS_VERSION,
        requestId: randomUUID(),
        kind: 'negotiation.close',
        sessionId,
      },
      'negotiation.state',
    )
    return response
  }
  async invoke(input: {
    upstream: string
    tool: string
    arguments: Record<string, Schema.Json>
    operationId?: string
    rationale?: string
    sessions?: Record<string, string>
  }): Promise<NlipInvokeClientResult> {
    try {
      const { message, response } = await this.exchange(
        {
          version: NLIP_TOOLS_VERSION,
          requestId: randomUUID(),
          kind: 'tools.invoke',
          upstream: input.upstream,
          tool: input.tool,
          arguments: input.arguments,
          ...(input.operationId === undefined ? {} : { operationId: input.operationId }),
          ...(input.rationale === undefined ? {} : { rationale: input.rationale }),
          ...(input.sessions === undefined ? {} : { sessions: input.sessions }),
        },
        'tools.result',
      )
      if (!response.ok) this.invalidateToolsCache(input.upstream)
      const approvalParts = extractFields(message, 'structured', 'json', NLIP_APPROVALS_LABEL)
      if (approvalParts.length > 1) throw new Error('Multiple approval submessages received')
      if (approvalParts.length === 1 && (!response.ok || response.isUpstreamError))
        throw new Error('Unexpected approval receipts on failed or error result')
      const approvals =
        approvalParts.length === 1
          ? Schema.decodeUnknownSync(ApprovalsSubmessageSchema, strict)(approvalParts[0]).approvals
          : []
      return { ...response, approvals }
    } catch (error) {
      this.invalidateToolsCache(input.upstream)
      throw error
    }
  }
}
