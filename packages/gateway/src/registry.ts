import { randomUUID } from 'node:crypto'
import { TaskOperations, type OperationSubject } from './task-operations.js'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import type { Tool, CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import type { Config } from './config.js'
import { minimalEnvironment } from './secrets.js'
import { Store, type ToolRecord } from './store.js'
import { captureJson, type McpInspection } from './mcp-inspection.js'
import {
  SecurityChecks,
  hash,
  snapshot,
  bytes,
  MAX_CONTEXT_BYTES,
  MAX_RESULT_BYTES,
  MAX_APPROVAL_DATA_BYTES,
  type ApprovalReceipt,
  type Check,
  type ServiceConnections,
  type SessionBinding,
} from './security.js'
import {
  Negotiations,
  summary,
  parseOpen,
  parseAccess,
  parseSend,
  parseInvoke,
  type Negotiation,
} from './negotiation.js'
import { Transcript, type HistoryEntry } from './transcript.js'
export { hash } from './security.js'

export type SessionHistoryView = ReturnType<typeof summary> & {
  history: { revision: number; entries: HistoryEntry[]; dropped: number }
}

export const toolName = (server: string, name: string) =>
  `${server.slice(0, 20)}__${name.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 24)}__${hash([server, name]).slice(0, 16)}`
export class PolicyError extends Error {}
const credential = { type: 'string', pattern: '^[a-f0-9]{64}$' } as const
const argumentsSchema = { type: 'object', additionalProperties: true } as const
const operationFields = {
  operation_id: credential,
  rationale: { type: 'string', maxLength: 4096 },
  intension: {
    type: 'string',
    maxLength: 4096,
    description: 'Deprecated alias for rationale. Never the operation goal.',
  },
} as const
const operationAccessSchema: Tool['inputSchema'] = {
  type: 'object',
  properties: { operation_id: credential },
  required: ['operation_id'],
  additionalProperties: false,
}
const controlFields = ['operation_id', 'rationale', 'intension']
function controlCollision(schema: unknown): boolean {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) return false
  const root = schema as Record<string, unknown>
  if (
    controlFields.some(
      (field) =>
        (!!root.properties &&
          typeof root.properties === 'object' &&
          Object.hasOwn(root.properties, field)) ||
        (Array.isArray(root.required) && root.required.includes(field)),
    )
  )
    return true
  return ['allOf', 'anyOf', 'oneOf'].some(
    (keyword) => Array.isArray(root[keyword]) && root[keyword].some(controlCollision),
  )
}
const accessSchema: Tool['inputSchema'] = {
  type: 'object',
  properties: { sessionId: credential },
  required: ['sessionId'],
  additionalProperties: false,
}
export const internalTools: Tool[] = [
  {
    name: 'atg_begin_operation',
    description:
      'Declare an immutable model-authored goal for 15 minutes. Not user authorization. Keep the returned private operation_id for protected calls.',
    inputSchema: {
      type: 'object',
      properties: { goal: { type: 'string', minLength: 1, maxLength: 4096 } },
      required: ['goal'],
      additionalProperties: false,
    },
  },
  {
    name: 'atg_operation_status',
    description: 'Read the operation goal, state, and expiry. Never executes upstream.',
    inputSchema: operationAccessSchema,
  },
  {
    name: 'atg_close_operation',
    description: 'Permanently close an operation and invalidate its negotiation grants.',
    inputSchema: operationAccessSchema,
  },
  {
    name: 'atg_open_session',
    description: 'Negotiate with one before-call security extension. Never executes upstream.',
    inputSchema: {
      type: 'object',
      properties: {
        ...operationFields,
        extension: { type: 'string' },
        upstream: { type: 'string' },
        tool: { type: 'string' },
        arguments: argumentsSchema,
      },
      required: ['extension', 'upstream', 'tool', 'arguments', 'operation_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'atg_send',
    description: 'Send supplemental context to one negotiation. Never executes upstream.',
    inputSchema: {
      type: 'object',
      properties: { sessionId: credential, message: { type: 'string', maxLength: 4096 } },
      required: ['sessionId', 'message'],
      additionalProperties: false,
    },
  },
  {
    name: 'atg_session_status',
    description: 'Read credential-bound negotiation details without a remote check.',
    inputSchema: accessSchema,
  },
  {
    name: 'atg_close_session',
    description: 'Disable a negotiation locally and attempt bounded remote cleanup.',
    inputSchema: accessSchema,
  },
  {
    name: 'atg_invoke',
    description:
      'Start a new invocation with nested upstream arguments and extension-specific single-use sessions. Begin an operation and supply operation_id for tools covered by before-call security extensions. Never retry automatically after a timeout.',
    inputSchema: {
      type: 'object',
      properties: {
        tool: { type: 'string' },
        arguments: argumentsSchema,
        sessions: { type: 'object', additionalProperties: credential },
        ...operationFields,
      },
      required: ['tool', 'arguments', 'sessions'],
      additionalProperties: false,
    },
  },
]
type Outcome = 'not_executed' | 'execution_unknown' | 'executed_result_withheld'
export type CatalogTool = {
  upstream: string
  tool: string
  gatewayName: string
  description?: string
  inputSchema: Tool['inputSchema']
  annotations?: Tool['annotations']
  policy: {
    requiresOperation: boolean
    negotiableExtensions: string[]
  }
}
export type Catalog = {
  tools: CatalogTool[]
  quarantined: number
  reports: ReturnType<Store['reports']>
}
export type OperationView = {
  id: string
  goal: string
  provenance: 'model_declared'
  state: 'active' | 'closed' | 'expired'
  createdAt: string
  expiresAt: string
}
export type OperationBeginResult = {
  operation: OperationView
  operationId: string
}
export type NegotiationView = ReturnType<typeof summary> & {
  subjectHash: string
  history: { revision: number; entries: HistoryEntry[]; dropped: number }
}
export type NegotiationOutcome =
  | { ok: true; session: NegotiationView; sessionId?: string }
  | { ok: false; reasons: string[]; session?: NegotiationView; sessionId?: string }
export type ToolInvokeInput = {
  upstream: string
  tool: string
  arguments: Record<string, unknown>
  sessions?: Record<string, string>
  operationId?: string
  rationale?: string
}
export type ToolInvokeOutcome =
  | {
      ok: true
      outcome: 'executed'
      upstream: string
      tool: string
      result: CallToolResult
      approvals: ApprovalReceipt[]
    }
  | {
      ok: false
      outcome: Outcome
      upstream: string
      tool: string
      reasons: string[]
    }
const failure = (reasons: string[], outcome: Outcome = 'not_executed'): CallToolResult => ({
  isError: true,
  content: [{ type: 'text', text: `ATG denied this request. ${reasons.join(' ')}` }],
  structuredContent: { reasons, outcome },
})
type Invocation = {
  record: ToolRecord
  metadata: Tool
  args: Record<string, unknown>
  before: Check
  upstreamHash: string
  policyHash: string
  operation?: OperationSubject
  rationale?: string
  metadataHash: string
}
export class Registry {
  readonly clients = new Map<string, Client>()
  private readonly tasks = new TaskOperations()
  private authorizationEpoch = 0
  invalidateAuthorizations() {
    this.authorizationEpoch++
    this.tasks.invalidate()
  }
  private policyHash() {
    return hash([this.config.security, this.authorizationEpoch])
  }
  taskOperations() {
    return this.tasks.list()
  }
  operationCredentials() {
    return this.tasks.credentials()
  }
  sessionCredentials() {
    return [...this.negotiations.entries.keys()]
  }
  beginOperation(goal: string): OperationBeginResult {
    const { operation_id, ...operation } = this.tasks.begin({ goal }, this.policyHash())
    return { operation, operationId: operation_id }
  }
  operationStatus(operationId: string): OperationView {
    const operation = this.tasks.status(operationId)
    return {
      id: operation.id,
      goal: operation.goal,
      provenance: operation.provenance,
      state: operation.state,
      createdAt: operation.createdAt,
      expiresAt: operation.expiresAt,
    }
  }
  closeOperation(operationId: string): OperationView {
    this.tasks.status(operationId)
    return this.tasks.close(operationId)
  }
  private invalidateStaleAuthorizations() {
    for (const session of this.negotiations.entries.values()) {
      if (
        !['closed', 'expired', 'failed', 'attempted'].includes(session.value.state) &&
        !this.sessionCurrent(session)
      ) {
        session.value = { state: 'expired', reasons: ['Tool authorization changed.'] }
        session.transcript.clear()
        this.security.clearSession(session.check)
      }
    }
  }
  private operationAccess(input: unknown) {
    if (
      !input ||
      typeof input !== 'object' ||
      Array.isArray(input) ||
      Object.keys(input).join() !== 'operation_id' ||
      !('operation_id' in input)
    )
      throw new Error('Invalid operation access')
    return input.operation_id
  }
  private operationTool(name: string, input: unknown): CallToolResult {
    try {
      let detail: unknown
      if (name === 'atg_begin_operation') {
        const operation = this.tasks.begin(input, this.policyHash())
        detail = operation
      } else {
        const credential = this.operationAccess(input)
        const operation = this.tasks.status(credential)
        detail =
          name === 'atg_close_operation'
            ? this.tasks.close(credential)
            : this.tasks.list().find((entry) => entry.id === operation.id)
      }
      return {
        content: [{ type: 'text', text: JSON.stringify(detail) }],
        structuredContent: detail as Record<string, unknown>,
      }
    } catch {
      return failure(['Invalid, stale, closed, expired operation or capacity exceeded.'])
    }
  }
  private readonly connecting = new Map<string, Promise<Client>>()
  private readonly eligible = new Map<string, string>()
  private refreshing?: Promise<void>
  private operations: Promise<unknown> = Promise.resolve()
  private serialize<T>(operation: () => Promise<T>): Promise<T> {
    const next = this.operations.then(operation)
    this.operations = next.catch(() => undefined)
    return next
  }
  private security: SecurityChecks
  private readonly negotiations: Negotiations
  private currentConfig: Config
  private connectionsChecked = false
  get config(): Config {
    return this.currentConfig
  }
  private readonly timer: ReturnType<typeof setInterval>
  private closed = false
  constructor(
    config: Config,
    readonly store: Store,
    security?: SecurityChecks,
  ) {
    this.currentConfig = snapshot(config)
    this.security = security ?? new SecurityChecks(this.currentConfig)
    this.security.protectOperations(() => this.tasks.credentials())
    this.negotiations = new Negotiations((session) => {
      void this.security.close(session.check, session.sessionId)
    })
    this.timer = setInterval(() => this.negotiations.expire(), 30_000)
    this.timer.unref()
  }
  connections(): ServiceConnections {
    return this.security.connections()
  }
  checkConnections(): Promise<ServiceConnections> {
    this.connectionsChecked = true
    return this.security.checkConnections()
  }
  applyConfig(next: Config): Promise<void> {
    return this.serialize(async () => {
      if (this.closed) throw new PolicyError('Gateway closed')
      const nextConfig = snapshot(next)
      const nextSecurity = new SecurityChecks(nextConfig)
      await nextSecurity.initialize()
      nextSecurity.protectOperations(() => this.tasks.credentials())
      for (const [server, client] of this.clients.entries()) {
        const previous = this.currentConfig.upstreams[server]
        const updated = nextConfig.upstreams[server]
        if (!updated || updated.disabled || hash(previous) !== hash(updated)) {
          this.clients.delete(server)
          await client.close().catch(() => undefined)
        }
      }
      this.currentConfig = nextConfig
      this.security = nextSecurity
      this.invalidateAuthorizations()
      for (const record of this.store.tools()) {
        const eligible = this.eligible.get(record.name) === record.version
        this.invalidateOverride(record.name, 'configuration_saved')
        delete record.metadataOverride
        record.version = this.version(record)
        this.store.putReviewedTools([record])
        if (eligible) this.eligible.set(record.name, record.version)
        else this.eligible.delete(record.name)
      }
      const configuredServers = new Set(Object.keys(nextConfig.upstreams))
      this.store.retainReports(configuredServers)
      const retainedTools = new Set(
        this.store
          .tools()
          .filter((record) => configuredServers.has(record.server))
          .map((record) => record.name),
      )
      this.store.retainTools(retainedTools)
      for (const name of this.eligible.keys()) {
        if (!retainedTools.has(name)) this.eligible.delete(name)
      }
      this.invalidateStaleAuthorizations()
      if (this.connectionsChecked) void this.security.checkConnections()
    })
  }
  private async client(name: string): Promise<Client> {
    if (this.closed) throw new PolicyError('Gateway closed')
    const previous = this.clients.get(name)
    if (previous) return previous
    const connecting = this.connecting.get(name)
    if (connecting) return connecting
    const operation = this.connect(name)
    this.connecting.set(name, operation)
    try {
      return await operation
    } finally {
      this.connecting.delete(name)
    }
  }
  private async connect(name: string): Promise<Client> {
    const config = this.config.upstreams[name]
    if (!config || config.disabled) throw new PolicyError('Upstream unavailable')
    const client = new Client({ name: 'agent-tool-gateway', version: '0.1.0' })
    const transport =
      config.transport === 'stdio'
        ? new StdioClientTransport({
            command: config.command,
            args: [...(config.args ?? [])],
            env: {
              ...minimalEnvironment(),
              ...Object.fromEntries(
                await Promise.all(
                  Object.entries(config.env ?? {}).map(async ([key, value]) => [
                    key,
                    await this.security.resolveCredential(value),
                  ]),
                ),
              ),
            },
            stderr: 'ignore',
          })
        : new StreamableHTTPClientTransport(new URL(config.url), {
            requestInit: {
              headers: config.token
                ? { Authorization: `Bearer ${await this.security.resolveCredential(config.token)}` }
                : {},
            },
            fetch: (url, init) => fetch(url, { ...init, redirect: 'error' }),
          })
    await client.connect(transport, { timeout: 10_000 }).catch(async () => {
      await transport.close().catch(() => undefined)
      throw new Error('Upstream initialization failed')
    })
    if (this.closed) {
      await client.close()
      throw new PolicyError('Gateway closed')
    }
    this.clients.set(name, client)
    return client
  }
  candidate(record: ToolRecord): Tool {
    return record.revision?.originalHash === hash(record.original)
      ? { ...record.original, description: record.revision.description }
      : record.original
  }
  private binding(record: ToolRecord) {
    return hash({
      original: record.original,
      metadata: this.candidate(record),
      revision: record.revision
        ? { description: record.revision.description, originalHash: record.revision.originalHash }
        : null,
      upstream: this.config.upstreams[record.server],
      policy: this.config.security,
    })
  }
  private version(record: ToolRecord) {
    const generation = this.store.overrideState(record.name).generation
    const subject = {
      tool: this.candidate(record),
      upstream: this.config.upstreams[record.server],
      policyHash: hash(this.config.security),
    }
    return hash(generation ? { ...subject, generation } : subject)
  }
  private invalidateOverride(name: string, reason: string) {
    const grant = this.store.overrideState(name).grant
    if (grant)
      this.store.setOverride(name, undefined, 'metadata_override_invalidated', {
        name,
        ...grant,
        reason,
      })
  }
  private async refreshAll() {
    const retained = new Set<string>()
    for (const [server, config] of Object.entries(this.config.upstreams)) {
      const checkedAt = new Date().toISOString()
      if (config.disabled) {
        for (const record of this.store.tools().filter((tool) => tool.server === server))
          this.invalidateOverride(record.name, 'upstream_disabled')
        this.store.report({ server, status: 'disabled', tools: 0, checkedAt })
        this.invalidateStaleAuthorizations()
        continue
      }
      try {
        const client = await this.client(server)
        const tools: Tool[] = []
        const cursors = new Set<string>()
        let cursor: string | undefined
        do {
          const result = await client.listTools(cursor ? { cursor } : {}, { timeout: 10_000 })
          tools.push(...result.tools)
          if (tools.length > 10_000 || cursors.size > 1000 || bytes(tools) > 8 * 1024 * 1024)
            throw new Error('Listing limit exceeded')
          cursor = result.nextCursor
          if (cursor && cursors.has(cursor)) throw new Error('Repeated listing cursor')
          if (cursor) cursors.add(cursor)
        } while (cursor)
        if (new Set(tools.map((tool) => tool.name)).size !== tools.length)
          throw new Error('Duplicate upstream names')
        const records: ToolRecord[] = []
        for (const tool of tools) {
          const original = snapshot(tool)
          const name = toolName(server, tool.name)
          const previous = this.store.tool(name)
          if (
            records.some((record) => record.name === name) ||
            (previous && (previous.server !== server || previous.upstreamName !== tool.name))
          )
            throw new Error('Tool namespace collision')
          const revision = this.store.revision(name)
          const policyHash = hash(this.config.security)
          const validRevision = revision?.originalHash === hash(original)
          const metadata = validRevision
            ? { ...original, description: revision.description }
            : original
          const verdict = await this.evaluate(
            this.security.create({
              hook: 'tool.metadata',
              upstream: server,
              tool: tool.name,
              metadata,
            }),
            { originalMetadata: original },
          )
          if (revision) {
            revision.policyHash = policyHash
            revision.status = validRevision && verdict.approved ? 'approved' : 'blocked'
            revision.reasons = validRevision
              ? verdict.reasons
              : ['Upstream metadata changed. Submit a new description for review.']
          }
          const record: ToolRecord = {
            name,
            server,
            upstreamName: tool.name,
            version: hash({ tool: metadata, upstream: config, policyHash }),
            original,
            ...(revision ? { revision } : {}),
            ...(verdict.review ? { descriptionDraft: verdict.review } : {}),
            review: {
              level: verdict.approved ? 'green' : 'red',
              score: verdict.approved ? 0 : 1,
              reasons: verdict.reasons,
              engine: 'security-extensions',
              failed: !!verdict.failed,
            },
            updatedAt: checkedAt,
          }
          const grant = this.store.overrideState(name).grant
          if (grant && grant.bindingHash !== this.binding(record))
            this.invalidateOverride(name, 'metadata_or_configuration_changed')
          const currentGrant = this.store.overrideState(name).grant
          if (currentGrant) record.metadataOverride = currentGrant
          record.version = this.version(record)
          records.push(record)
        }
        this.store.putReviewedTools(records)
        for (const record of records) {
          retained.add(record.name)
          this.eligible.set(record.name, record.version)
        }
        this.store.report({ server, status: 'ok', tools: records.length, checkedAt })
        this.invalidateStaleAuthorizations()
      } catch {
        const client = this.clients.get(server)
        this.clients.delete(server)
        if (client) await client.close().catch(() => undefined)
        this.store.report({
          server,
          status: 'failed',
          tools: 0,
          checkedAt,
          message:
            'Connection, listing, or verification failed. Check upstream configuration and credentials.',
        })
        this.invalidateStaleAuthorizations()
        this.store.event('upstream_failure', { server })
        for (const old of this.store.tools().filter((record) => record.server === server))
          retained.add(old.name)
      }
    }
    for (const record of this.store.tools())
      if (!retained.has(record.name)) this.invalidateOverride(record.name, 'tool_removed')
    this.store.retainReports(new Set(Object.keys(this.config.upstreams)))
    this.store.retainTools(retained)
    for (const name of this.eligible.keys()) if (!retained.has(name)) this.eligible.delete(name)
    this.invalidateStaleAuthorizations()
  }
  refresh(): Promise<void> {
    if (!this.refreshing)
      this.refreshing = this.serialize(() => this.refreshAll()).finally(() => {
        this.refreshing = undefined
      })
    return this.refreshing
  }
  effective(record: ToolRecord): Tool | undefined {
    if (
      this.closed ||
      this.eligible.get(record.name) !== record.version ||
      !this.store
        .reports()
        .some((report) => report.server === record.server && report.status === 'ok') ||
      record.review.engine !== 'security-extensions' ||
      (record.review.level !== 'green' && !this.overrideActive(record))
    )
      return undefined
    const revision = record.revision
    const policyHash = hash(this.config.security)
    if (
      revision?.status === 'approved' &&
      (revision.originalHash !== hash(record.original) || revision.policyHash !== policyHash)
    )
      return undefined
    const metadata = this.candidate(record)
    if (record.version !== this.version(record)) return undefined
    return { ...metadata, name: record.name }
  }
  invalidateMetadataOverrides(): Promise<void> {
    return this.serialize(async () => {
      for (const record of this.store.tools()) {
        const eligible = this.eligible.get(record.name) === record.version
        this.invalidateOverride(record.name, 'configuration_saved')
        delete record.metadataOverride
        record.version = this.version(record)
        this.store.putReviewedTools([record])
        if (eligible) this.eligible.set(record.name, record.version)
        else this.eligible.delete(record.name)
      }
      this.invalidateStaleAuthorizations()
    })
  }
  overrideActive(record: ToolRecord): boolean {
    const grant = this.store.overrideState(record.name).grant
    return (
      !!grant &&
      !record.review.failed &&
      grant.bindingHash === this.binding(record) &&
      record.metadataOverride?.id === grant.id
    )
  }
  setMetadataOverride(name: string, version: string, action: 'grant' | 'revoke'): Promise<void> {
    return this.serialize(async () => {
      if (action === 'grant') await this.refreshAll()
      const record = this.store.tool(name)
      if (
        this.closed ||
        !record ||
        record.version !== version ||
        (action === 'grant' &&
          !this.store
            .reports()
            .some((report) => report.server === record.server && report.status === 'ok'))
      )
        throw new PolicyError('Tool changed or is unavailable. Reload before reviewing.')
      const eligible = this.eligible.get(name) === record.version
      const previous = this.store.overrideState(name).grant
      if (action === 'grant') {
        if (previous || record.review.level !== 'red' || record.review.failed)
          throw new PolicyError(
            'Only explicit metadata denials can be overridden. Provider errors remain blocked.',
          )
        const grant = {
          id: randomUUID(),
          bindingHash: this.binding(record),
          originalHash: hash(record.original),
          metadataHash: hash(this.candidate(record)),
          policyHash: hash(this.config.security),
          denialHash: hash(record.review),
          createdAt: new Date().toISOString(),
        }
        this.store.setOverride(name, grant, 'metadata_override_created', {
          name,
          server: record.server,
          upstreamName: record.upstreamName,
          ...grant,
          denial: {
            hook: 'tool.metadata',
            engine: record.review.engine,
            reasonHashes: record.review.reasons.map((reason) => hash(reason)),
          },
        })
        record.metadataOverride = grant
      } else {
        if (!previous) throw new PolicyError('No active override. Reload before reviewing.')
        this.store.setOverride(name, undefined, 'metadata_override_revoked', { name, ...previous })
        delete record.metadataOverride
      }
      record.version = this.version(record)
      this.store.putReviewedTools([record])
      if (eligible) this.eligible.set(name, record.version)
      else this.eligible.delete(name)
      this.invalidateStaleAuthorizations()
    })
  }
  reviseDescription(name: string, description: string, version: string): Promise<void> {
    return this.serialize(async () => {
      await this.refreshAll()
      const record = this.store.tool(name)
      if (
        !record ||
        record.version !== version ||
        !this.store
          .reports()
          .some((report) => report.server === record.server && report.status === 'ok')
      )
        throw new PolicyError('Tool changed or is unavailable. Reload before reviewing.')
      const metadata = { ...record.original, description }
      const verdict = await this.evaluate(
        this.security.create({
          hook: 'tool.metadata',
          upstream: record.server,
          tool: record.upstreamName,
          metadata,
        }),
        { originalMetadata: record.original },
      )
      if (this.closed) throw new PolicyError('Gateway closed')
      this.invalidateOverride(name, 'description_revision_changed')
      const revision = {
        description,
        originalHash: hash(record.original),
        policyHash: hash(this.config.security),
        status: verdict.approved ? ('approved' as const) : ('blocked' as const),
        reasons: verdict.reasons,
      }
      const next: ToolRecord = {
        ...record,
        revision,
        descriptionDraft: verdict.review,
        version: hash({
          tool: metadata,
          upstream: this.config.upstreams[record.server],
          policyHash: revision.policyHash,
        }),
        review: {
          level: verdict.approved ? 'green' : 'red',
          score: verdict.approved ? 0 : 1,
          reasons: verdict.reasons,
          engine: 'security-extensions',
          failed: !!verdict.failed,
        },
        updatedAt: new Date().toISOString(),
      }
      delete next.metadataOverride
      next.version = this.version(next)
      this.store.putReviewedTools([next])
      this.eligible.set(name, next.version)
      this.invalidateStaleAuthorizations()
      this.store.event('description_reviewed', { name, status: revision.status })
    })
  }
  async listCatalog(upstream?: string): Promise<Catalog> {
    if (upstream !== undefined && !this.config.upstreams[upstream])
      throw new PolicyError('Unknown upstream server')
    await this.refresh()
    const records = this.store
      .tools()
      .filter((record) => upstream === undefined || record.server === upstream)
    const tools: CatalogTool[] = []
    let quarantined = 0
    for (const record of records) {
      const effective = this.effective(record)
      if (!effective) {
        quarantined++
        continue
      }
      const beforeExtensions = this.security.create({
        hook: 'tool.beforeCall',
        upstream: record.server,
        tool: record.upstreamName,
        metadata: { ...effective, name: record.upstreamName },
        arguments: {},
      }).extensions
      tools.push({
        upstream: record.server,
        tool: record.upstreamName,
        gatewayName: record.name,
        ...(effective.description === undefined ? {} : { description: effective.description }),
        inputSchema: effective.inputSchema,
        ...(effective.annotations === undefined ? {} : { annotations: effective.annotations }),
        policy: {
          requiresOperation: beforeExtensions.length > 0,
          negotiableExtensions: beforeExtensions
            .filter((entry) => entry.extension.transport !== 'builtin')
            .map((entry) => entry.name),
        },
      })
    }
    const reports =
      upstream === undefined
        ? this.store.reports()
        : this.store.reports().filter((report) => report.server === upstream)
    return { tools, quarantined, reports }
  }
  async list() {
    await this.refresh()
    return {
      tools: [
        ...internalTools,
        ...this.store
          .tools()
          .map((record) => this.effective(record))
          .filter((tool): tool is Tool => !!tool && !controlCollision(tool.inputSchema))
          .map((tool) => {
            const record = this.store.tool(tool.name)!
            const required =
              this.security.create({
                hook: 'tool.beforeCall',
                upstream: record.server,
                tool: record.upstreamName,
                metadata: { ...tool, name: record.upstreamName },
                arguments: {},
              }).extensions.length > 0
            return {
              ...tool,
              inputSchema: {
                ...tool.inputSchema,
                ...(required
                  ? { required: [...(tool.inputSchema.required ?? []), 'operation_id'] }
                  : {}),
                properties: { ...tool.inputSchema.properties, ...operationFields },
              },
            }
          }),
      ],
      _meta: {
        'io.agent-tool-gateway/reports': this.store.reports(),
        'io.agent-tool-gateway/quarantined': this.store
          .tools()
          .filter((record) => !this.effective(record)).length,
      },
    }
  }
  sessions() {
    return this.negotiations.list()
  }
  sessionHistory(id: string): SessionHistoryView | undefined {
    if (!/^[a-f0-9]{32}$/.test(id)) return undefined
    const session = [...this.negotiations.entries.values()].find((entry) => entry.id === id)
    if (!session) return undefined
    const { revision, entries, dropped } = session.transcript.snapshot(session.id)
    const expired = Date.now() >= Date.parse(session.expiresAt)
    return {
      ...summary(session),
      ...(expired
        ? { state: 'expired' as const, reasons: ['Negotiation expired. Open a new session.'] }
        : {}),
      history: { revision, entries: expired ? [] : entries, dropped },
    }
  }
  private current(captured: {
    record: ToolRecord
    upstreamHash: string
    policyHash: string
    operation?: OperationSubject
    metadataHash?: string
  }) {
    const record = this.store.tool(captured.record.name)
    return (
      !this.closed &&
      !!record &&
      !!this.effective(record) &&
      record.server === captured.record.server &&
      record.upstreamName === captured.record.upstreamName &&
      record.version === captured.record.version &&
      (captured.metadataHash === undefined ||
        hash(this.effective(record)) === captured.metadataHash) &&
      hash(this.config.upstreams[record.server]) === captured.upstreamHash &&
      this.policyHash() === captured.policyHash &&
      (!captured.operation || this.tasks.current(captured.operation, captured.policyHash))
    )
  }
  private sessionCurrent(session: Negotiation) {
    return (
      this.current({ ...session, operation: session.check.request.operation }) &&
      hash(this.config.security.extensions[session.extension]) === session.extensionHash
    )
  }
  private async evaluate(
    check: Check,
    options: {
      context?: readonly string[]
      supplemental?: string
      record?: Parameters<SecurityChecks['evaluate']>[3]
      sessions?: Readonly<Record<string, SessionBinding>>
      originalMetadata?: Tool
      redactionCheck?: Check
      callId?: string
    } = {},
  ) {
    const history = new Transcript()
    if (check.request.hook === 'tool.afterCall') history.executionStarted()
    const verdict = await this.security.evaluate(
      check,
      options.context,
      options.supplemental,
      (entry) => {
        history.append(entry)
        options.record?.(entry)
      },
      options.sessions,
    )
    const request = check.request
    const identity = {
      hook: request.hook,
      requestId: request.requestId,
      ...(options.callId ? { callId: options.callId } : {}),
      tool: request.tool,
      upstream: request.upstream,
      approved: verdict.approved,
    }
    const detail = {
      hook: request.hook,
      tool: request.tool,
      upstream: request.upstream,
      approved: verdict.approved,
      reasons: verdict.reasons,
      review: verdict.review,
      reviews: verdict.reviews,
      history: history.snapshot(request.requestId).entries,
      ...(request.hook === 'tool.beforeCall'
        ? this.security.evidence(
            {
              intension: request.intension,
              operation: request.operation,
              rationale: request.rationale,
              arguments: request.arguments,
            },
            check,
            8192,
          )
        : {}),
    }
    const evidenceCheck = options.redactionCheck ?? check
    const mcp: McpInspection =
      request.hook === 'tool.metadata'
        ? {
            upstreamTool: captureJson(options.originalMetadata, this.security, evidenceCheck),
            checkedMetadata: captureJson(request.metadata, this.security, evidenceCheck),
          }
        : request.hook === 'tool.afterCall'
          ? { upstreamResult: captureJson(request.result, this.security, evidenceCheck) }
          : {}
    const evidence = this.security.evidence(
      { ...detail, checks: verdict.checks },
      evidenceCheck,
      96 * 1024,
    )
    const checks = this.security.evidence(verdict.checks, evidenceCheck, 48 * 1024)
    this.store.event('security_check', {
      ...(evidence ?? {
        detailWithheld: true,
        ...(checks ? { checks } : { checksWithheld: true }),
      }),
      ...this.security.evidence(identity, evidenceCheck),
      mcp,
    })
    return verdict
  }
  private capture(
    record: ToolRecord,
    args: Record<string, unknown>,
    rationale?: string,
    operationCredential?: string,
  ): Invocation {
    const metadata = { ...this.effective(record)!, name: record.upstreamName }
    this.tasks.assertNoCredentials({ args, rationale })
    const entry =
      operationCredential === undefined
        ? undefined
        : this.tasks.access(operationCredential, this.policyHash())
    const operation: OperationSubject | undefined = entry && {
      id: entry.id,
      goal: entry.goal,
      provenance: entry.provenance,
    }
    const before = this.security.create({
      hook: 'tool.beforeCall',
      upstream: record.server,
      tool: record.upstreamName,
      metadata,
      arguments: args,
      ...(operation ? { operation, intension: operation.goal } : {}),
      ...(rationale === undefined ? {} : { rationale }),
    })
    if (!operation && before.extensions.length)
      throw new PolicyError('Begin an operation before protected calls')
    return {
      record: snapshot(record),
      metadata,
      args,
      before,
      operation,
      rationale,
      metadataHash: hash(this.effective(record)),
      upstreamHash: hash(this.config.upstreams[record.server]),
      policyHash: this.policyHash(),
    }
  }
  private negotiationView(session: Negotiation): NegotiationView {
    const { revision, entries, dropped } = session.transcript.snapshot(session.id)
    return {
      ...summary(session),
      subjectHash: session.check.request.subjectHash,
      history: { revision, entries, dropped },
    }
  }
  private negotiationOutcome(
    session: Negotiation,
    options: { includeCredential?: boolean; forceOk?: boolean } = {},
  ): NegotiationOutcome {
    const view = this.negotiationView(session)
    const ok =
      options.forceOk ||
      session.value.state === 'approved' ||
      session.value.state === 'awaiting_user' ||
      session.value.state === 'closed'
    const credential = options.includeCredential ? { sessionId: session.sessionId } : {}
    return ok
      ? { ok: true, session: view, ...credential }
      : { ok: false, reasons: [...session.value.reasons], session: view, ...credential }
  }
  private detail(session: Negotiation): CallToolResult {
    const approved = session.value.state === 'approved'
    return {
      isError:
        !approved && session.value.state !== 'awaiting_user' && session.value.state !== 'closed',
      content: [
        {
          type: 'text',
          text: `ATG negotiation is ${session.value.state}. ${session.value.reasons.join(' ')}`,
        },
      ],
      structuredContent: {
        sessionId: session.sessionId,
        ...summary(session),
        history: session.transcript.snapshot(session.id),
        ...(approved
          ? {
              invoke: {
                tool: 'atg_invoke',
                arguments: {
                  tool: session.record.name,
                  arguments: session.args,
                  sessions: { [session.extension]: session.sessionId },
                  ...(session.check.request.rationale === undefined
                    ? {}
                    : { rationale: session.check.request.rationale }),
                  ...(session.check.request.operation
                    ? { operation_id: this.tasks.credential(session.check.request.operation) }
                    : {}),
                },
              },
            }
          : {}),
      },
    }
  }
  private async negotiateCore(
    session: Negotiation,
    message?: string,
  ): Promise<{ session: Negotiation } | { error: string[] }> {
    if (session.busy) return { error: ['This negotiation already has an operation in progress.'] }
    if (!['awaiting_user', 'approved'].includes(session.value.state)) return { session }
    if (
      message !== undefined &&
      (session.context.length >= 32 || bytes([...session.context, message]) > MAX_CONTEXT_BYTES)
    )
      return { error: ['Supplemental context budget exceeded.'] }
    session.busy = true
    try {
      await this.refresh()
      this.negotiations.expire()
      if (!['awaiting_user', 'approved'].includes(session.value.state)) return { session }
      if (!this.sessionCurrent(session)) throw new PolicyError('Stale session')
      if (message !== undefined) session.context.push(message)
      const verdict = await this.evaluate(session.check, {
        context: session.context,
        supplemental: message,
        record: (entry) => {
          if (['awaiting_user', 'approved'].includes(session.value.state))
            session.transcript.append(entry)
        },
        sessions: { [session.extension]: { id: session.sessionId, intent: 'negotiate' } },
      })
      this.negotiations.expire()
      if (!['awaiting_user', 'approved'].includes(session.value.state)) return { session }
      if (!this.sessionCurrent(session)) throw new PolicyError('Stale session')
      if (verdict.info) {
        session.value = { ...session.value, reasons: verdict.reasons }
      } else if (verdict.failed) {
        session.value = { state: 'failed', reasons: verdict.reasons }
        void this.security.close(session.check, session.sessionId)
      } else if (verdict.approved && verdict.grant) {
        session.expiresAt = new Date(
          Math.min(Date.parse(session.expiresAt), Date.parse(verdict.grant.expiresAt)),
        ).toISOString()
        session.value = { state: 'approved', reasons: [], grant: verdict.grant }
      } else session.value = { state: 'awaiting_user', reasons: verdict.reasons }
      return { session }
    } catch {
      if (['awaiting_user', 'approved'].includes(session.value.state)) {
        session.value = {
          state: 'failed',
          reasons: ['Negotiation failed closed. Metadata, policy, or transport may have changed.'],
        }
        void this.security.close(session.check, session.sessionId)
      }
      return { session }
    } finally {
      session.busy = false
    }
  }
  private async negotiate(session: Negotiation, message?: string): Promise<CallToolResult> {
    const outcome = await this.negotiateCore(session, message)
    return 'error' in outcome ? failure(outcome.error) : this.detail(outcome.session)
  }
  private async reserveNegotiation(input: {
    extension: string
    upstream: string
    tool: string
    arguments: Record<string, unknown>
    operationId: string
    rationale?: string
  }): Promise<{ session: Negotiation } | { error: string[] }> {
    const args = snapshot(input.arguments)
    await this.refresh()
    const record = this.store.tool(toolName(input.upstream, input.tool))
    if (
      !record ||
      record.server !== input.upstream ||
      record.upstreamName !== input.tool ||
      !this.effective(record)
    )
      return {
        error: ['Unavailable or quarantined tool. A dashboard metadata review is required.'],
      }
    const captured = this.capture(record, args, input.rationale, input.operationId)
    const extensions = captured.before.extensions.filter(
      (entry) => entry.name === input.extension && entry.extension.transport !== 'builtin',
    )
    if (extensions.length !== 1)
      return { error: ['Extension does not match this before-call subject.'] }
    return {
      session: this.negotiations.reserve({
        record: captured.record,
        args,
        check: { ...captured.before, extensions },
        extension: input.extension,
        extensionHash: hash(this.config.security.extensions[input.extension]),
        upstreamHash: captured.upstreamHash,
        policyHash: captured.policyHash,
      }),
    }
  }
  async openNegotiation(input: {
    extension: string
    upstream: string
    tool: string
    arguments: Record<string, unknown>
    operationId: string
    rationale?: string
  }): Promise<NegotiationOutcome> {
    try {
      const parsed = parseOpen(
        snapshot({
          extension: input.extension,
          upstream: input.upstream,
          tool: input.tool,
          arguments: input.arguments,
          operation_id: input.operationId,
          ...(input.rationale === undefined ? {} : { rationale: input.rationale }),
        }),
      )
      const reserved = await this.reserveNegotiation({
        extension: parsed.extension,
        upstream: parsed.upstream,
        tool: parsed.tool,
        arguments: parsed.arguments,
        operationId: parsed.operation_id,
        rationale: parsed.rationale,
      })
      if ('error' in reserved) return { ok: false, reasons: reserved.error }
      const outcome = await this.negotiateCore(reserved.session)
      return 'error' in outcome
        ? { ok: false, reasons: outcome.error }
        : this.negotiationOutcome(outcome.session, { includeCredential: true })
    } catch {
      return {
        ok: false,
        reasons: ['Invalid negotiation request or available capacity exceeded.'],
      }
    }
  }
  async sendNegotiation(input: {
    sessionId: string
    message: string
  }): Promise<NegotiationOutcome> {
    try {
      const { sessionId, message } = parseSend(snapshot(input))
      this.tasks.assertNoCredentials(message)
      const outcome = await this.negotiateCore(this.negotiations.access(sessionId), message)
      return 'error' in outcome
        ? { ok: false, reasons: outcome.error }
        : this.negotiationOutcome(outcome.session)
    } catch {
      return { ok: false, reasons: ['Invalid session credential or message.'] }
    }
  }
  negotiationStatus(sessionId: string): NegotiationOutcome {
    try {
      const parsed = parseAccess({ sessionId })
      return this.negotiationOutcome(this.negotiations.access(parsed.sessionId), { forceOk: true })
    } catch {
      return { ok: false, reasons: ['Invalid or unavailable session credential.'] }
    }
  }
  async closeNegotiation(sessionId: string): Promise<NegotiationOutcome> {
    try {
      const parsed = parseAccess({ sessionId })
      const session = this.negotiations.access(parsed.sessionId)
      if (session.value.state !== 'expired') session.value = { state: 'closed', reasons: [] }
      await this.security.close(session.check, parsed.sessionId)
      return this.negotiationOutcome(session)
    } catch {
      return { ok: false, reasons: ['Invalid or unavailable session credential.'] }
    }
  }
  async openSession(input: unknown): Promise<CallToolResult> {
    try {
      const parsed = parseOpen(snapshot(input))
      const reserved = await this.reserveNegotiation({
        extension: parsed.extension,
        upstream: parsed.upstream,
        tool: parsed.tool,
        arguments: parsed.arguments,
        operationId: parsed.operation_id,
        rationale: parsed.rationale,
      })
      if ('error' in reserved) return failure(reserved.error)
      return await this.negotiate(reserved.session)
    } catch {
      return failure(['Invalid negotiation request or available capacity exceeded.'])
    }
  }
  async sendSession(input: unknown): Promise<CallToolResult> {
    try {
      const { sessionId, message } = parseSend(snapshot(input))
      return await this.negotiate(this.negotiations.access(sessionId), message)
    } catch {
      return failure(['Invalid session credential or message.'])
    }
  }
  sessionStatus(input: unknown): CallToolResult {
    try {
      const { sessionId } = parseAccess(input)
      return { ...this.detail(this.negotiations.access(sessionId)), isError: false }
    } catch {
      return failure(['Invalid or unavailable session credential.'])
    }
  }
  async closeSession(input: unknown): Promise<CallToolResult> {
    try {
      const { sessionId } = parseAccess(input)
      const session = this.negotiations.access(sessionId)
      if (session.value.state !== 'expired') session.value = { state: 'closed', reasons: [] }
      await this.security.close(session.check, sessionId)
      return this.detail(session)
    } catch {
      return failure(['Invalid or unavailable session credential.'])
    }
  }
  private approvalBudget(receipts: readonly ApprovalReceipt[]) {
    if (
      receipts.reduce((total, receipt) => total + bytes(receipt.data), 0) > MAX_APPROVAL_DATA_BYTES
    )
      throw new PolicyError('Approval data budget exceeded')
  }
  private stripForgedApprovals(original: CallToolResult): CallToolResult {
    const result = { ...original }
    if (original._meta) {
      result._meta = { ...original._meta }
      delete result._meta['io.agent-tool-gateway/approvals']
    }
    return result
  }
  private complete(original: CallToolResult, receipts: readonly ApprovalReceipt[]) {
    this.approvalBudget(receipts)
    const result = this.stripForgedApprovals(original)
    if (!original.isError && receipts.length) {
      result._meta = { ...result._meta, 'io.agent-tool-gateway/approvals': receipts }
      result.content = [
        ...original.content,
        {
          type: 'text',
          text: `ATG security extension approvals:\n${JSON.stringify(receipts, null, 2)}`,
        },
      ]
    }
    return snapshot(result, MAX_RESULT_BYTES)
  }
  private async executeInvocation(options: {
    upstream?: string
    tool: string
    resolve: () => ToolRecord | undefined
    args: Record<string, unknown>
    sessions: Record<string, string>
    operationId?: string
    rationale?: string
    mode: 'mcp' | 'nlip'
    missingOperationHint: string
  }): Promise<ToolInvokeOutcome> {
    const callId = randomUUID()
    let outcome: Outcome = 'not_executed'
    let delivered = false
    let reasons: string[] | undefined
    let captured: Invocation | undefined
    let resultCheck: Check | undefined
    const mcp: McpInspection = {}
    const upstreamName = () => captured?.record.server ?? options.upstream ?? ''
    const toolLabel = () => captured?.record.upstreamName ?? options.tool
    const fail = (nextReasons: string[], nextOutcome: Outcome = 'not_executed'): ToolInvokeOutcome => ({
      ok: false,
      outcome: nextOutcome,
      upstream: upstreamName(),
      tool: toolLabel(),
      reasons: nextReasons,
    })
    try {
      this.store.event('tool_call_attempt', { callId })
      const args = snapshot(options.args)
      await this.refresh()
      const record = options.resolve()
      if (!record || !this.effective(record))
        return fail([
          'Unavailable or quarantined tool. A dashboard metadata review is required.',
        ])
      captured = this.capture(record, args, options.rationale, options.operationId)
      const sessions: Negotiation[] = []
      const seen = new Set<string>()
      const bindings: Record<string, SessionBinding> = Object.create(null)
      for (const [extension, sessionId] of Object.entries(options.sessions)) {
        const session = this.negotiations.access(sessionId)
        if (
          seen.has(sessionId) ||
          session.busy ||
          session.value.state !== 'approved' ||
          session.extension !== extension ||
          !captured.before.extensions.some((entry) => entry.name === extension) ||
          !this.sessionCurrent(session) ||
          session.record.name !== record.name ||
          session.check.request.subjectHash !== captured.before.request.subjectHash
        )
          return fail(['Invalid, stale, mismatched, or already attempted negotiation.'])
        seen.add(sessionId)
        sessions.push(session)
        bindings[extension] = { id: sessionId, intent: 'invoke' }
      }
      for (const session of sessions) {
        session.value = {
          state: 'attempted',
          reasons: ['One invocation attempt claimed this grant. It cannot be retried.'],
        }
        this.security.clearSession(session.check)
      }
      const before = await this.evaluate(captured.before, { sessions: bindings, callId })
      if (!before.approved) {
        reasons = before.reasons
        return fail(before.reasons)
      }
      this.approvalBudget(before.decisionData ?? [])
      const client = await this.client(record.server)
      await this.refresh()
      if (
        !this.current(captured) ||
        sessions.some(
          (session) =>
            session.value.state !== 'attempted' ||
            !this.sessionCurrent(session) ||
            Date.now() >= Date.parse(session.expiresAt),
        )
      )
        return fail([
          'Metadata, upstream, policy, or session validity changed during authorization.',
        ])
      outcome = 'execution_unknown'
      this.store.event('tool_execution', {
        callId,
        tool: record.upstreamName,
        upstream: record.server,
        outcome,
      })
      const received = await client.callTool(
        { name: record.upstreamName, arguments: args },
        undefined,
        { timeout: 30_000 },
      )
      outcome = 'executed_result_withheld'
      this.tasks.assertNoCredentials(received)
      const result = snapshot(received, MAX_RESULT_BYTES) as CallToolResult
      const afterCheck = this.security.create({
        hook: 'tool.afterCall',
        upstream: record.server,
        tool: record.upstreamName,
        metadata: captured.metadata,
        arguments: args,
        result,
        ...(captured.operation
          ? { operation: captured.operation, intension: captured.operation.goal }
          : {}),
        ...(captured.rationale === undefined ? {} : { rationale: captured.rationale }),
      })
      resultCheck = afterCheck
      const redactionCheck = {
        ...afterCheck,
        extensions: [...captured.before.extensions, ...afterCheck.extensions],
      }
      const after = await this.evaluate(afterCheck, { redactionCheck, callId })
      mcp.upstreamResult = captureJson(result, this.security, redactionCheck)
      await this.refresh()
      if (!this.current(captured))
        return fail(['Result withheld because metadata, upstream, or policy changed.'], outcome)
      if (!after.approved) {
        reasons = after.reasons
        this.store.event('result_blocked', {
          callId,
          tool: record.upstreamName,
          upstream: record.server,
          mcp,
        })
        return fail(after.reasons, outcome)
      }
      const sanitized =
        after.sanitizedResult === undefined
          ? result
          : (snapshot(after.sanitizedResult, MAX_RESULT_BYTES) as CallToolResult)
      const receipts = [...(before.decisionData ?? []), ...(after.decisionData ?? [])]
      this.approvalBudget(receipts)
      const approvals = sanitized.isError ? [] : snapshot(receipts)
      const deliveredResult =
        options.mode === 'mcp'
          ? this.complete(sanitized, receipts)
          : snapshot(this.stripForgedApprovals(sanitized), MAX_RESULT_BYTES)
      this.tasks.assertNoCredentials({ deliveredResult, approvals })
      mcp.deliveredResult = captureJson(
        options.mode === 'nlip' && approvals.length
          ? { ...deliveredResult, approvals }
          : deliveredResult,
        this.security,
        redactionCheck,
      )
      delivered = true
      return {
        ok: true,
        outcome: 'executed',
        upstream: record.server,
        tool: record.upstreamName,
        result: deliveredResult,
        approvals,
      }
    } catch {
      return fail(
        [
          !captured && outcome === 'not_executed'
            ? options.missingOperationHint
            : outcome === 'execution_unknown'
              ? 'Upstream execution outcome is unknown. Do not retry automatically.'
              : outcome === 'executed_result_withheld'
                ? 'Execution occurred, but the result could not be safely delivered.'
                : 'Invalid invocation, session credential, or security check.',
        ],
        outcome,
      )
    } finally {
      this.store.event('tool_call', {
        callId,
        tool: captured?.record.upstreamName,
        upstream: captured?.record.server,
        outcome: delivered ? 'executed' : outcome,
        approved: delivered,
        ...(reasons ? { reasons } : {}),
        mcp: {
          upstreamResult: mcp.upstreamResult ?? {
            status: 'unavailable',
            reason:
              outcome === 'not_executed'
                ? 'Upstream was not executed.'
                : 'No upstream result was captured.',
          },
          deliveredResult: mcp.deliveredResult ?? {
            status: 'unavailable',
            reason: 'No upstream result was delivered. The gateway returned a denial or failure.',
          },
        },
      })
      if (resultCheck) this.security.clearSession(resultCheck)
      if (captured) this.security.clearSession(captured.before)
    }
  }
  async invokeTool(input: ToolInvokeInput): Promise<ToolInvokeOutcome> {
    try {
      const parsed = parseInvoke(
        snapshot({
          tool: toolName(input.upstream, input.tool),
          arguments: input.arguments,
          sessions: input.sessions ?? {},
          ...(input.operationId === undefined ? {} : { operation_id: input.operationId }),
          ...(input.rationale === undefined ? {} : { rationale: input.rationale }),
        }),
      )
      return await this.executeInvocation({
        upstream: input.upstream,
        tool: input.tool,
        resolve: () => {
          const record = this.store.tool(toolName(input.upstream, input.tool))
          return record && record.server === input.upstream && record.upstreamName === input.tool
            ? record
            : undefined
        },
        args: parsed.arguments,
        sessions: parsed.sessions,
        operationId: parsed.operation_id,
        rationale: parsed.rationale,
        mode: 'nlip',
        missingOperationHint:
          'Invalid or missing operation. Begin an operation with an immutable goal, then supply its private operationId and optional rationale. Protected calls require a live operation.',
      })
    } catch {
      return {
        ok: false,
        outcome: 'not_executed',
        upstream: input.upstream,
        tool: input.tool,
        reasons: ['Invalid invocation, session credential, or security check.'],
      }
    }
  }
  async invoke(input: unknown): Promise<CallToolResult> {
    let parsed: ReturnType<typeof parseInvoke>
    try {
      parsed = parseInvoke(snapshot(input))
    } catch {
      this.store.event('tool_call_attempt', { callId: randomUUID() })
      this.store.event('tool_call', {
        callId: randomUUID(),
        outcome: 'not_executed',
        approved: false,
        mcp: {
          upstreamResult: { status: 'unavailable', reason: 'Upstream was not executed.' },
          deliveredResult: {
            status: 'unavailable',
            reason: 'No upstream result was delivered. The gateway returned a denial or failure.',
          },
        },
      })
      return failure([
        'Invalid or missing operation. Call atg_begin_operation with an immutable goal, then pass its private operation_id and optional rationale. Protected calls require a live operation.',
      ])
    }
    const result = await this.executeInvocation({
      tool: parsed.tool,
      resolve: () => this.store.tool(parsed.tool),
      args: parsed.arguments,
      sessions: parsed.sessions,
      operationId: parsed.operation_id,
      rationale: parsed.rationale,
      mode: 'mcp',
      missingOperationHint:
        'Invalid or missing operation. Call atg_begin_operation with an immutable goal, then pass its private operation_id and optional rationale. Protected calls require a live operation.',
    })
    return result.ok ? result.result : failure(result.reasons, result.outcome)
  }
  async call(name: string, args: Record<string, unknown>): Promise<CallToolResult> {
    if (['atg_begin_operation', 'atg_operation_status', 'atg_close_operation'].includes(name))
      return this.operationTool(name, args)
    if (name === 'atg_open_session') return this.openSession(args)
    if (name === 'atg_send') return this.sendSession(args)
    if (name === 'atg_session_status') return this.sessionStatus(args)
    if (name === 'atg_close_session') return this.closeSession(args)
    if (name === 'atg_invoke') return this.invoke(args)
    const { intension, rationale, operation_id, ...upstreamArgs } = snapshot(args)
    await this.refresh()
    const record = this.store.tool(name)
    if (record && controlCollision(this.effective(record)?.inputSchema)) {
      this.store.event('tool_call', {
        tool: record.upstreamName,
        upstream: record.server,
        approved: false,
        outcome: 'not_executed',
        reasons: ['intension_argument_collision'],
      })
      return failure([
        'This tool has upstream control-field collisions. Use atg_invoke with nested upstream arguments and separate operation_id and rationale fields.',
      ])
    }
    return this.invoke({
      tool: name,
      arguments: upstreamArgs,
      sessions: {},
      ...(intension === undefined ? {} : { intension }),
      ...(rationale === undefined ? {} : { rationale }),
      ...(operation_id === undefined ? {} : { operation_id }),
    })
  }
  async close() {
    this.closed = true
    clearInterval(this.timer)
    for (const session of this.negotiations.entries.values())
      this.security.clearSession(session.check)
    this.negotiations.entries.clear()
    await Promise.all(
      [...this.clients.values()].map((client) => client.close().catch(() => undefined)),
    )
    this.clients.clear()
    this.eligible.clear()
  }
}
