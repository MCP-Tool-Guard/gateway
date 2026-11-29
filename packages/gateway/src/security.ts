import { createHash, randomUUID } from 'node:crypto'
import { Schema } from 'effect'
import { SystemOneVerifier } from '@atg/instruction-verifier'
import { createSystemOneEvaluator } from '@atg/security-system-one'
import type { OperationSubject } from './task-operations.js'
import { ClientSession, structured, parseMessage, tokens, type Message } from '@atg/nlip-sdk'
import {
  SystemOneSetupError,
  matchesToolScope,
  builtinHooks,
  type Config,
  type Extension,
  type Hook,
  type SecretRef,
} from './config.js'
import { resolveSecret } from './secrets.js'
import type { HistoryCode, HistoryEvent, HistoryRecorder, HistoryStage } from './transcript.js'

type Diagnostic = { stage: HistoryStage; code: HistoryCode; httpStatus?: number }
class SafeFailure extends Error {
  constructor(readonly diagnostic: Diagnostic) {
    super(diagnostic.code)
  }
}

export const MAX_REQUEST_BYTES = 256 * 1024
export const MAX_RESULT_BYTES = 1024 * 1024
export const MAX_RESPONSE_BYTES = 64 * 1024
export const MAX_CONTEXT_BYTES = 32 * 1024
export const MAX_DECISION_DATA_BYTES = 8 * 1024
export const MAX_APPROVAL_DATA_BYTES = 32 * 1024
export type JsonValue =
  null | boolean | number | string | readonly JsonValue[] | { readonly [key: string]: JsonValue }
export type ApprovalReceipt = Readonly<{
  extension: string
  hook: Hook
  requestId: string
  subjectHash: string
  data: Readonly<Record<string, JsonValue>>
}>
export type Review = {
  original: string
  sanitized: string
  sentences: { text: string; removed: boolean }[]
}
type Decision = {
  approved: boolean
  info?: boolean
  reason: string
  data?: Record<string, JsonValue>
}
const TIMEOUT = 10_000
const NLIP_TIMEOUT = 25_000
const EVALUATION_TIMEOUT = 45_000
async function withinBudget<T>(
  deadline: number,
  maximum: number,
  stage: HistoryStage,
  operation: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const remaining = Math.ceil(deadline - performance.now())
  if (remaining <= 0) throw new SafeFailure({ stage, code: 'timeout' })
  const signal = AbortSignal.timeout(Math.min(maximum, remaining))
  if (signal.aborted) throw new SafeFailure({ stage, code: 'timeout' })
  let onAbort!: () => void
  const timeout = new Promise<never>((_, reject) => {
    onAbort = () => reject(new SafeFailure({ stage, code: 'timeout' }))
    signal.addEventListener('abort', onAbort, { once: true })
  })
  try {
    const result = await Promise.race([operation(signal), timeout])
    if (performance.now() >= deadline) throw new SafeFailure({ stage, code: 'timeout' })
    return result
  } catch (error) {
    if (signal.aborted) throw new SafeFailure({ stage, code: 'timeout' })
    throw error
  } finally {
    signal.removeEventListener('abort', onAbort)
  }
}
const MAX_PEER_TOKEN_BYTES = 8192
const MAX_DENIAL_BYTES = 8 * 1024

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
  if (value && typeof value === 'object')
    return `{${Object.entries(value)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`)
      .join(',')}}`
  return JSON.stringify(value) ?? 'null'
}
export const hash = (value: unknown) => createHash('sha256').update(canonical(value)).digest('hex')
export const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value))
export function snapshot<T>(value: T, limit = MAX_REQUEST_BYTES): T {
  const encoded = JSON.stringify(value)
  if (encoded === undefined || Buffer.byteLength(encoded) > limit)
    throw new Error('Payload budget exceeded')
  const freeze = (item: unknown): void => {
    if (!item || typeof item !== 'object') return
    Object.values(item).forEach(freeze)
    Object.freeze(item)
  }
  const copy = JSON.parse(encoded) as T
  freeze(copy)
  return copy
}
export type CheckRequest = Readonly<{
  version: 2
  requestId: string
  subjectHash: string
  hook: Hook
  upstream: string
  tool: string
  metadata: unknown
  arguments?: Record<string, unknown>
  intension?: string
  operation?: OperationSubject
  rationale?: string
  result?: unknown
  context: readonly string[]
}>
// External v2 providers receive the stored goal through the legacy intension field.
// The opaque subjectHash still binds the complete internal operation and rationale.
export function externalCheck(request: CheckRequest): CheckRequest {
  const { operation: _, rationale: __, ...wire } = request
  return wire
}
type Subject = Pick<
  CheckRequest,
  | 'hook'
  | 'upstream'
  | 'tool'
  | 'metadata'
  | 'arguments'
  | 'result'
  | 'intension'
  | 'operation'
  | 'rationale'
>
export type SessionBinding = Readonly<{ id: string; intent: 'negotiate' | 'invoke' }>
export type Grant = Readonly<{
  kind: 'negotiation.grant'
  sessionId: string
  subjectHash: string
  expiresAt: string
  allocation?: JsonValue
}>
type ExtensionCheck = {
  name: string
  extension: Extension | { transport: 'builtin'; token?: never }
  session?: ClientSession
  diagnostic?: Diagnostic
  httpStatus?: number
  redactionTokens?: string[]
  redactProse?: boolean
  lastDenial?: string
  deadline?: number
  binding?: SessionBinding
}
export type Check = Readonly<{ request: CheckRequest; extensions: readonly ExtensionCheck[] }>
export type ExtensionOutcome = {
  extension: string
  transport: 'builtin' | 'http' | 'nlip'
  outcome: 'approved' | 'denied' | 'info' | 'error'
  reviewEvidence:
    { status: 'available'; reviews: Review[] } | { status: 'not_reported' | 'withheld' }
}
export type Verdict = {
  checks: ExtensionOutcome[]
  approved: boolean
  info?: boolean
  review?: Review
  reviews?: Review[]
  sanitizedResult?: unknown
  reasons: string[]
  decisionData?: readonly ApprovalReceipt[]
  grant?: Grant
  failed?: boolean
}
export function checkBytes(check: Check) {
  return (
    bytes(check.request) +
    check.extensions.length * MAX_DENIAL_BYTES +
    (check.extensions.some((entry) => entry.extension.transport === 'nlip')
      ? MAX_RESPONSE_BYTES
      : 0) +
    check.extensions.filter((entry) => entry.extension.transport === 'nlip').length *
      MAX_PEER_TOKEN_BYTES *
      2
  )
}

export async function readBounded(
  response: Response,
  maximum = MAX_RESPONSE_BYTES,
): Promise<string> {
  const reader = response.body?.getReader()
  if (!reader) return ''
  const chunks: Uint8Array[] = []
  let length = 0
  try {
    for (;;) {
      const part = await reader.read()
      if (part.done) break
      length += part.value.byteLength
      if (length > maximum) throw new Error('Response budget exceeded')
      chunks.push(part.value)
    }
    return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))
  } finally {
    await reader.cancel().catch(() => undefined)
  }
}
function safeReason(value: string) {
  return value.slice(0, 2048)
}
function decisionData(value: unknown): Record<string, JsonValue> {
  let nodes = 0
  const valid = (item: unknown, depth: number): boolean => {
    if (++nodes > 8192 || depth > 32) return false
    if (item === null || typeof item === 'string' || typeof item === 'boolean') return true
    if (typeof item === 'number') return Number.isFinite(item)
    if (!item || typeof item !== 'object') return false
    if (Array.isArray(item)) return item.every((part) => valid(part, depth + 1))
    if (Object.getPrototypeOf(item) !== Object.prototype) return false
    return Object.values(item).every((part) => valid(part, depth + 1))
  }
  if (!value || typeof value !== 'object' || Array.isArray(value) || !valid(value, 0))
    throw new Error('Invalid approval data')
  return snapshot(value as Record<string, JsonValue>, MAX_DECISION_DATA_BYTES)
}
function decision(message: Message, request: CheckRequest): Decision {
  if (
    message.format !== 'structured' ||
    message.subformat !== 'json' ||
    (message.submessages ?? []).some((part) => part.format !== 'token') ||
    tokens(message).length > 32 ||
    bytes(tokens(message)) > MAX_PEER_TOKEN_BYTES
  )
    throw new Error('Invalid decision envelope')
  const content = message.content
  if (!content || typeof content !== 'object' || Array.isArray(content))
    throw new Error('Invalid decision')
  const value = content as Record<string, unknown>
  const keys = Object.keys(value).sort().join(',')
  if (
    (keys !== 'decision,kind,reason,requestId,subjectHash' &&
      keys !== 'data,decision,kind,reason,requestId,subjectHash') ||
    (Object.hasOwn(value, 'data') && value.decision !== 'approve') ||
    value.kind !== 'security.decision' ||
    value.requestId !== request.requestId ||
    value.subjectHash !== request.subjectHash ||
    (value.decision !== 'approve' && value.decision !== 'deny' && value.decision !== 'info') ||
    typeof value.reason !== 'string' ||
    value.reason.length > 2048
  )
    throw new Error('Invalid or uncorrelated decision')
  return {
    approved: value.decision === 'approve',
    ...(value.decision === 'info' ? { info: true } : {}),
    reason: value.reason,
    ...(Object.hasOwn(value, 'data') ? { data: decisionData(value.data) } : {}),
  }
}
const GrantSchema = Schema.Struct({
  kind: Schema.Literal('negotiation.grant'),
  sessionId: Schema.String,
  subjectHash: Schema.String,
  expiresAt: Schema.String,
  allocation: Schema.optional(Schema.Json),
})
export function validateGrant(value: unknown, sessionId: string, subjectHash: string): Grant {
  const grant = Schema.decodeUnknownSync(GrantSchema, { onExcessProperty: 'error' })(value)
  if (
    grant.sessionId !== sessionId ||
    grant.subjectHash !== subjectHash ||
    !Number.isFinite(Date.parse(grant.expiresAt)) ||
    Date.parse(grant.expiresAt) <= Date.now()
  )
    throw new Error('Invalid grant binding or expiry')
  return snapshot(grant, MAX_DECISION_DATA_BYTES)
}
export type ConnectionState =
  | 'connected'
  | 'disconnected'
  | 'unconfigured'
  | 'disabled'
  | 'checking'
export type ConnectionStatus = {
  status: ConnectionState
  checkedAt?: string
}
export type ServiceConnections = {
  systemOne: ConnectionStatus
  llm: ConnectionStatus
}
export function initialConnections(config: Config): ServiceConnections {
  const systemOne = config.security.builtin?.['system-one']
  const systemOneStatus: ConnectionState =
    systemOne?.enabled === false
      ? 'disabled'
      : !systemOne?.key || systemOne.consent !== true
        ? 'unconfigured'
        : 'disconnected'
  return {
    systemOne: { status: systemOneStatus },
    llm: { status: config.security.llm ? 'disconnected' : 'unconfigured' },
  }
}

export class SecurityChecks {
  private readonly credentials = new Set<string>()
  private readonly resolvedCredentials = new Map<SecretRef, string>()
  private credentialsChanged = false
  private connectionState: ServiceConnections
  constructor(readonly config: Config) {
    this.connectionState = initialConnections(config)
    const visit = (value: unknown) => {
      if (!value || typeof value !== 'object') return
      if ('plaintext' in value && typeof value.plaintext === 'string' && value.plaintext)
        this.credentials.add(value.plaintext)
      Object.values(value).forEach(visit)
    }
    visit(config)
  }
  private systemOne?: ReturnType<typeof createSystemOneEvaluator>
  private systemOneVerifier?: SystemOneVerifier
  connections(): ServiceConnections {
    return {
      systemOne: { ...this.connectionState.systemOne },
      llm: { ...this.connectionState.llm },
    }
  }
  async checkConnections(): Promise<ServiceConnections> {
    const systemOne = this.config.security.builtin?.['system-one']
    const checkSystemOne =
      systemOne?.enabled !== false && !!systemOne?.key && systemOne.consent === true
    const checkLlm = !!this.config.security.llm
    if (checkSystemOne) this.connectionState.systemOne = { status: 'checking' }
    if (checkLlm) this.connectionState.llm = { status: 'checking' }
    const [systemOneResult, llmResult] = await Promise.all([
      checkSystemOne ? this.probeSystemOne() : Promise.resolve(this.connectionState.systemOne),
      checkLlm ? this.probeLlm() : Promise.resolve(this.connectionState.llm),
    ])
    this.connectionState = { systemOne: systemOneResult, llm: llmResult }
    return this.connections()
  }
  private async probeSystemOne(): Promise<ConnectionStatus> {
    const checkedAt = new Date().toISOString()
    try {
      const options = this.config.security.builtin?.['system-one']
      if (!options?.key || options.consent !== true) return { status: 'unconfigured' }
      const verifier =
        this.systemOneVerifier ??
        new SystemOneVerifier({
          ...options,
          key: await this.resolveCredential(options.key),
          consent: true,
        })
      const verdict = await verifier.scan(
        { items: [{ text: 'Health check.', context: 'tool_metadata' }], unscanned: 0 },
        AbortSignal.timeout(5_000),
      )
      return {
        status: verdict.reason === 'verifier_error' ? 'disconnected' : 'connected',
        checkedAt,
      }
    } catch {
      return { status: 'disconnected', checkedAt }
    }
  }
  private async probeLlm(): Promise<ConnectionStatus> {
    const llm = this.config.security.llm
    if (!llm) return { status: 'unconfigured' }
    const checkedAt = new Date().toISOString()
    try {
      const key = await this.resolveCredential(llm.key)
      if (!key.trim()) return { status: 'disconnected', checkedAt }
      const url = new URL(llm.endpoint)
      const path = url.pathname.replace(/\/+$/, '')
      const basePath = path.endsWith('/chat/completions')
        ? path.slice(0, -'/chat/completions'.length)
        : path
      url.pathname = `${basePath}/models`
      const response = await fetch(url.href, {
        method: 'GET',
        headers: { Authorization: `Bearer ${key}` },
        signal: AbortSignal.timeout(5_000),
        redirect: 'error',
      })
      await response.body?.cancel().catch(() => undefined)
      return { status: response.ok ? 'connected' : 'disconnected', checkedAt }
    } catch {
      return { status: 'disconnected', checkedAt }
    }
  }
  async initialize() {
    if (
      this.config.security.builtin?.['system-one']?.enabled === false ||
      this.systemOne ||
      builtinHooks.every(
        (hook) => this.config.security.builtin?.['system-one']?.checks?.[hook]?.enabled === false,
      )
    )
      return
    const options = this.config.security.builtin?.['system-one']
    const setup =
      "Built-in System One is enabled by default. Configure security.builtin['system-one'].key and consent:true only for non-confidential data, or run atg se disable system-one."
    if (!options?.key || options.consent !== true) throw new SystemOneSetupError(setup)
    let key: string
    try {
      key = await this.resolveCredential(options.key)
    } catch {
      throw new SystemOneSetupError(`Cannot resolve built-in System One key. ${setup}`)
    }
    if (!key.trim()) throw new SystemOneSetupError(`Empty built-in System One key. ${setup}`)
    const verifier = new SystemOneVerifier({ ...options, key, consent: true })
    this.systemOneVerifier = verifier
    this.systemOne = createSystemOneEvaluator(verifier, { internalOperations: true })
  }
  private operationCredentials: () => readonly string[] = () => []
  protectOperations(credentials: () => readonly string[]) {
    this.operationCredentials = credentials
  }
  async resolveCredential(ref: SecretRef) {
    const value = await resolveSecret(ref)
    const previous = this.resolvedCredentials.get(ref)
    if (previous !== undefined && previous !== value) this.credentialsChanged = true
    this.resolvedCredentials.set(ref, value)
    return value
  }
  private redact(text: string, check: Check) {
    const secrets = new Set([
      ...this.credentials,
      ...this.resolvedCredentials.values(),
      ...this.operationCredentials(),
    ])
    for (const entry of check.extensions) {
      if (entry.session) secrets.add(entry.session.session.id)
      if (entry.binding) secrets.add(entry.binding.id)
      for (const token of entry.redactionTokens ?? []) secrets.add(token)
    }
    for (const secret of [...secrets].filter(Boolean).sort((a, b) => b.length - a.length))
      text = text.split(secret).join('[redacted]')
    return text
  }
  evidence<T>(value: T, check: Check, limit = MAX_CONTEXT_BYTES): T | undefined {
    try {
      const redact = (item: unknown): unknown => {
        if (typeof item === 'string') return this.redact(item, check)
        if (Array.isArray(item)) return item.map(redact)
        if (item && typeof item === 'object')
          return Object.fromEntries(
            Object.entries(item).map(([key, child]) => [this.redact(key, check), redact(child)]),
          )
        return item
      }
      return snapshot(redact(snapshot(value, limit)) as T, limit)
    } catch {
      return undefined
    }
  }
  create(subject: Subject): Check {
    const immutable = snapshot(
      subject,
      subject.hook === 'tool.afterCall' ? MAX_RESULT_BYTES + MAX_REQUEST_BYTES : MAX_REQUEST_BYTES,
    )
    const request = snapshot<CheckRequest>(
      {
        version: 2,
        requestId: randomUUID(),
        subjectHash: hash(immutable),
        ...immutable,
        context: [],
      },
      MAX_RESULT_BYTES + MAX_REQUEST_BYTES,
    )
    const extensions = Object.entries(this.config.security.extensions)
      .filter(
        ([, extension]) =>
          extension.hooks.includes(subject.hook) &&
          matchesToolScope(extension.toolScope, subject.upstream, subject.tool),
      )
      .map(([name, extension]) => ({ name, extension }))
    const matching: ExtensionCheck[] = extensions
    if (
      this.config.security.builtin?.['system-one']?.enabled !== false &&
      this.config.security.builtin?.['system-one']?.checks?.[subject.hook]?.enabled !== false &&
      matchesToolScope(
        this.config.security.builtin?.['system-one']?.checks?.[subject.hook]?.toolScope ??
          this.config.security.builtin?.['system-one']?.toolScope,
        subject.upstream,
        subject.tool,
      )
    )
      matching.unshift({ name: 'system-one', extension: { transport: 'builtin' } })
    return { request, extensions: matching }
  }
  private rememberTokens(entry: ExtensionCheck, message: Message) {
    const values = new Set(entry.redactionTokens)
    const collect = (value: unknown) => {
      if (value !== null && typeof value !== 'object') values.add(String(value))
      else if (value && typeof value === 'object') Object.values(value).forEach(collect)
    }
    for (const part of tokens(message)) collect(part.content)
    if (values.size > 32 || bytes([...values]) > MAX_PEER_TOKEN_BYTES) {
      entry.redactProse = true
      return
    }
    entry.redactionTokens = [...values]
  }
  private async http(
    entry: ExtensionCheck,
    request: CheckRequest,
    deadline: number,
    supplemental?: string,
  ): Promise<Decision> {
    if (entry.extension.transport !== 'http') throw new Error('Expected HTTP extension')
    const token = entry.extension.token
      ? await withinBudget(deadline, EVALUATION_TIMEOUT, 'check', () =>
          this.resolveCredential(entry.extension.token!).catch(() => {
            throw new SafeFailure({ stage: 'check', code: 'credential' })
          }),
        )
      : undefined
    const endpoint = entry.extension.endpoint
    return withinBudget(deadline, TIMEOUT, 'se-transport', async (signal) => {
      const response = await fetch(endpoint, {
        method: 'POST',
        redirect: 'error',
        signal,
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify(
          entry.binding
            ? {
                kind: supplemental === undefined ? 'security.check' : 'security.context',
                request: externalCheck(request),
                session: entry.binding,
                ...(supplemental === undefined ? {} : { message: supplemental }),
              }
            : externalCheck(request),
        ),
      })
      entry.httpStatus = response.status
      if (response.status !== 200 && (response.status < 400 || response.status >= 500)) {
        await response.body?.cancel().catch(() => undefined)
        throw new SafeFailure({
          stage: 'se-transport',
          code: 'se_http',
          httpStatus: response.status,
        })
      }
      entry.diagnostic = { stage: 'se-protocol', code: 'se_protocol', httpStatus: response.status }
      const body = await readBounded(response)
      if (response.status === 200) {
        if (entry.binding?.intent === 'negotiate' || (entry.binding && body.trim()))
          return decision(structured(JSON.parse(body)), request)
        return { approved: true, reason: '' }
      }
      if (response.status >= 400 && response.status < 500) {
        if (!body) return { approved: false, reason: `HTTP ${response.status}` }
        const value: unknown = JSON.parse(body)
        if (
          !value ||
          typeof value !== 'object' ||
          !('reason' in value) ||
          typeof value.reason !== 'string'
        )
          throw new Error('Malformed rejection')
        return { approved: false, reason: safeReason(value.reason) }
      }
      throw new Error('Extension communication failed')
    })
  }
  private async session(entry: ExtensionCheck, request: CheckRequest): Promise<ClientSession> {
    if (entry.session) return entry.session
    if (entry.extension.transport !== 'nlip') throw new Error('Expected NLIP extension')
    const token = entry.extension.token
      ? await withinBudget(entry.deadline!, EVALUATION_TIMEOUT, 'check', () =>
          this.resolveCredential(entry.extension.token!),
        )
      : undefined
    entry.session = new ClientSession(entry.extension.endpoint, 'agent-tool-gateway-security', {
      maxHistory: 1,
      fetch: (url, init) =>
        withinBudget(entry.deadline!, NLIP_TIMEOUT, 'se-transport', async (signal) => {
          entry.httpStatus = undefined
          entry.diagnostic = { stage: 'se-transport', code: 'se_transport' }
          const response = await fetch(url, {
            ...init,
            redirect: 'error',
            signal,
            headers: { ...init?.headers, ...(token ? { Authorization: `Bearer ${token}` } : {}) },
          })
          entry.httpStatus = response.status
          entry.diagnostic = { stage: 'se-transport', code: 'se_http', httpStatus: response.status }
          if (response.status !== 200 && (response.status < 400 || response.status >= 500)) {
            await response.body?.cancel().catch(() => undefined)
            throw new Error('NLIP communication failed')
          }
          entry.diagnostic = {
            stage: 'se-protocol',
            code: 'se_protocol',
            httpStatus: response.status,
          }
          const body = await readBounded(response)
          if (response.status === 200) {
            const message = parseMessage(JSON.parse(body))
            if (tokens(message).length > 32 || bytes(tokens(message)) > MAX_PEER_TOKEN_BYTES)
              throw new Error('Token budget exceeded')
            this.rememberTokens(entry, message)
            return new Response(body, {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            })
          }
          if (response.status >= 400 && response.status < 500) {
            let peerTokens: ReturnType<typeof tokens> = []
            let reason = `Transport rejected check with HTTP ${response.status}`
            try {
              const message = parseMessage(JSON.parse(body))
              peerTokens = tokens(message)
              const rejection = decision(message, request)
              if (!rejection.approved) {
                reason = rejection.reason
                entry.lastDenial = rejection.reason
              }
            } catch {
              /* A transport rejection need not contain an NLIP envelope. */
            }
            if (peerTokens.length > 32 || bytes(peerTokens) > MAX_PEER_TOKEN_BYTES)
              throw new Error('Token budget exceeded')
            for (const part of peerTokens) this.rememberTokens(entry, part)
            const denied: Message = {
              ...structured({
                kind: 'security.decision',
                requestId: request.requestId,
                subjectHash: request.subjectHash,
                decision: 'deny',
                reason,
              }),
              ...(peerTokens.length ? { submessages: peerTokens } : {}),
            }
            return new Response(JSON.stringify(denied), {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            })
          }
          throw new Error('NLIP communication failed')
        }).catch((error) => {
          if (error instanceof SafeFailure) entry.diagnostic = error.diagnostic
          throw error
        }),
    })
    return entry.session
  }
  clearSession(check: Check) {
    for (const entry of check.extensions) {
      if (entry.session) entry.session.session.history.length = 0
      entry.session = undefined
      entry.redactionTokens = undefined
    }
  }
  async close(check: Check, sessionId: string): Promise<void> {
    const deadline = performance.now() + 2000
    await Promise.all(
      check.extensions.map(async (entry) => {
        try {
          if (entry.extension.transport === 'builtin') return
          entry.deadline = deadline
          const payload = {
            kind: 'security.close',
            session: { id: sessionId },
            subjectHash: check.request.subjectHash,
          }
          if (entry.extension.transport === 'nlip') {
            const session = await this.session(entry, check.request)
            await withinBudget(deadline, 2000, 'se-transport', () =>
              session.send(structured(payload)),
            )
          } else {
            const token = entry.extension.token
              ? await withinBudget(deadline, 2000, 'check', () =>
                  this.resolveCredential(entry.extension.token!),
                )
              : undefined
            const endpoint = entry.extension.endpoint
            await withinBudget(deadline, 2000, 'se-transport', async (signal) => {
              const response = await fetch(endpoint, {
                method: 'POST',
                redirect: 'error',
                signal,
                headers: {
                  'Content-Type': 'application/json',
                  ...(token ? { Authorization: `Bearer ${token}` } : {}),
                },
                body: JSON.stringify(payload),
              })
              await response.body?.cancel().catch(() => undefined)
            })
          }
        } catch {
        } finally {
          this.clearSession({ ...check, extensions: [entry] })
        }
      }),
    )
  }
  async evaluate(
    check: Check,
    context: readonly string[] = [],
    supplemental?: string,
    record?: HistoryRecorder,
    sessions: Readonly<Record<string, SessionBinding>> = {},
  ): Promise<Verdict> {
    if (bytes(context) > MAX_CONTEXT_BYTES || context.length > 32)
      throw new Error('Context budget exceeded')
    const deadline = performance.now() + EVALUATION_TIMEOUT
    const request: CheckRequest = { ...check.request, context: [...context] }
    const evaluationId = randomUUID()
    const reasons: string[] = []
    const receipts: ApprovalReceipt[] = []
    const checks: ExtensionOutcome[] = []
    let reviewEvidenceBytes = 0
    let retainedDataBytes = 0
    let failed = false
    let blocking = false
    let informational = false
    let review: Review | undefined
    let reviews: Review[] | undefined
    let sanitizedResult: unknown
    let grant: Grant | undefined
    for (const entry of check.extensions) {
      entry.binding = sessions[entry.name]
      if (
        (entry.binding && request.hook !== 'tool.beforeCall') ||
        (supplemental !== undefined && entry.binding?.intent !== 'negotiate')
      )
        throw new Error('Invalid session use')
      entry.deadline = deadline
      let rejectionReason: string | undefined
      let trustedReviews: Review[] | undefined
      let fallback: Diagnostic = { stage: 'check', code: 'credential' }
      const emit = (event: HistoryEvent) => {
        try {
          const hide =
            (this.credentialsChanged || check.extensions.some((item) => item.redactProse)) &&
            event.role !== 'system'
          record?.({
            ...event,
            text: hide ? '[Text withheld by credential redaction]' : this.redact(event.text, check),
            evaluationId,
            extension: entry.name,
            hook: request.hook,
            requestId: request.requestId,
          })
        } catch {}
      }
      const publicReason = (text: string) =>
        this.credentialsChanged || check.extensions.some((item) => item.redactProse)
          ? '[Text withheld by credential redaction]'
          : this.redact(text, check)
      const received = (result: Decision) => {
        rejectionReason = result.approved || result.info ? undefined : result.reason
        if (entry.extension.transport === 'http' || entry.httpStatus === 200)
          entry.lastDenial = result.approved ? undefined : result.reason
        emit({
          role: 'se',
          kind: 'decision',
          stage: 'check',
          text: result.reason,
          decision: result.info ? 'info' : result.approved ? 'approve' : 'deny',
          origin:
            entry.extension.transport === 'nlip' && entry.httpStatus !== 200 ? 'transport' : 'peer',
          ...(entry.httpStatus === undefined ? {} : { httpStatus: entry.httpStatus }),
        })
      }
      entry.diagnostic = undefined
      entry.httpStatus = undefined
      emit({
        role: 'system',
        kind: 'pending',
        stage: 'check',
        text: 'Security evaluation requested',
      })
      if (supplemental !== undefined)
        emit({ role: 'user', kind: 'context-submitted', stage: 'context', text: supplemental })
      try {
        let result: Decision
        if (entry.extension.transport === 'builtin') {
          if (entry.binding || supplemental !== undefined)
            throw new Error('System One does not support negotiation')
          await this.initialize()
          const trusted = await withinBudget(
            deadline,
            EVALUATION_TIMEOUT,
            'check',
            async (signal) => this.systemOne!(request, signal),
          )
          const {
            review: draft,
            reviews: resultReviews,
            sanitizedResult: sanitized,
            ...envelope
          } = trusted as typeof trusted & {
            review?: Review
            reviews?: Review[]
            sanitizedResult?: unknown
          }
          result = decision(structured(envelope), request)
          if (result.reason === 'verifier_error')
            throw new SafeFailure({ stage: 'se-protocol', code: 'se_protocol' })
          if (draft !== undefined) review = snapshot(draft, MAX_RESULT_BYTES)
          if (resultReviews !== undefined) reviews = snapshot(resultReviews, MAX_RESULT_BYTES)
          trustedReviews = [...(draft ? [draft] : []), ...(resultReviews ?? [])]
          if (Object.hasOwn(trusted, 'sanitizedResult') && result.approved)
            sanitizedResult = snapshot(sanitized, MAX_RESULT_BYTES)
          received(result)
        } else if (entry.extension.transport === 'http') {
          fallback = { stage: 'se-transport', code: 'se_transport' }
          emit({
            role: 'system',
            kind: 'pending',
            stage: 'se-transport',
            text: 'Sending security check',
          })
          result = await this.http(entry, request, deadline, supplemental)
          emit({
            role: 'atg',
            kind: 'check-sent',
            stage: 'check',
            text: 'Security check sent',
          })
          received(result)
        } else {
          const session = await this.session(entry, request)
          const send = async (content: Record<string, unknown>) => {
            fallback = { stage: 'se-protocol', code: 'se_protocol' }
            emit({
              role: 'system',
              kind: 'pending',
              stage: 'se-transport',
              text: 'Sending message to security extension',
            })
            try {
              const reply = await session.send(structured(JSON.parse(JSON.stringify(content))))
              emit({
                role: 'atg',
                kind: content.kind === 'security.check' ? 'check-sent' : 'message-sent',
                stage: 'check',
                text: typeof content.message === 'string' ? content.message : 'Security check sent',
              })
              const result = decision(reply, request)
              received(result)
              return result
            } finally {
              session.session.history.length = 0
            }
          }
          result = await send({
            kind: supplemental === undefined ? 'security.check' : 'security.context',
            request: externalCheck(request),
            ...(supplemental === undefined ? {} : { message: supplemental }),
            ...(entry.binding ? { session: entry.binding } : {}),
          })
        }
        if (result.approved && entry.binding?.intent === 'negotiate')
          grant = validateGrant(result.data, entry.binding.id, request.subjectHash)
        if (result.info) {
          if (entry.binding?.intent !== 'negotiate') throw new Error('Info requires negotiation')
          informational = true
          reasons.push(`${entry.name}: ${publicReason(result.reason)}`)
        } else if (!result.approved) {
          blocking = true
          const denial = publicReason(entry.lastDenial ?? result.reason) || 'Denied'
          const transport =
            entry.lastDenial !== undefined &&
            entry.httpStatus !== undefined &&
            entry.httpStatus !== 200
              ? ` (HTTP ${entry.httpStatus})`
              : ''
          reasons.push(
            `${entry.name}: ${request.hook === 'tool.afterCall' ? 'Result withheld by security extension' : `${denial}${transport}`}`,
          )
        }
        if (result.approved && result.data !== undefined && entry.binding?.intent !== 'negotiate') {
          retainedDataBytes += bytes(result.data)
          if (retainedDataBytes > MAX_APPROVAL_DATA_BYTES)
            throw new SafeFailure({ stage: 'se-protocol', code: 'se_protocol' })
          receipts.push(
            snapshot({
              extension: entry.name,
              hook: request.hook,
              requestId: request.requestId,
              subjectHash: request.subjectHash,
              data: result.data,
            }),
          )
        }
        const evidence = trustedReviews?.length
          ? this.evidence(trustedReviews, check, MAX_CONTEXT_BYTES - reviewEvidenceBytes)
          : undefined
        if (evidence) reviewEvidenceBytes += bytes(evidence)
        checks.push({
          extension: entry.name,
          transport: entry.extension.transport,
          outcome: result.info ? 'info' : result.approved ? 'approved' : 'denied',
          reviewEvidence: trustedReviews?.length
            ? evidence
              ? { status: 'available', reviews: evidence }
              : { status: 'withheld' }
            : { status: 'not_reported' },
        })
      } catch (error) {
        checks.push({
          extension: entry.name,
          transport: entry.extension.transport,
          outcome: 'error',
          reviewEvidence: { status: 'not_reported' },
        })
        failed = true
        blocking = true
        const diagnostic =
          error instanceof SafeFailure ? error.diagnostic : (entry.diagnostic ?? fallback)
        emit({ role: 'system', kind: 'error', text: 'Security check failed closed', ...diagnostic })
        const transport =
          entry.httpStatus !== undefined &&
          entry.httpStatus >= 400 &&
          entry.httpStatus !== diagnostic.httpStatus
            ? `. Security extension returned HTTP ${entry.httpStatus}`
            : ''
        const cause = `Security check failed closed at ${diagnostic.stage} (${diagnostic.code}${diagnostic.httpStatus === undefined ? '' : `, HTTP ${diagnostic.httpStatus}`})${transport}`
        const denial = entry.lastDenial ?? rejectionReason
        const reason =
          request.hook === 'tool.afterCall'
            ? 'Result withheld by security extension'
            : `${denial === undefined ? '' : `${publicReason(denial) || 'Denied'}. `}${cause}`
        reasons.push(`${entry.name}: ${reason}`)
      }
    }
    return {
      checks,
      approved: !blocking && !informational,
      ...(informational && !blocking ? { info: true } : {}),
      ...(review ? { review: this.evidence(review, check) } : {}),
      ...(reviews ? { reviews: this.evidence(reviews, check) } : {}),
      ...(sanitizedResult !== undefined ? { sanitizedResult } : {}),
      reasons: reasons.map((reason) => this.redact(reason, check)),
      ...(receipts.length ? { decisionData: snapshot(receipts, MAX_RESPONSE_BYTES) } : {}),
      ...(grant ? { grant } : {}),
      ...(failed ? { failed } : {}),
    }
  }
}
