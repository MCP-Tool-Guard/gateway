import { randomBytes } from 'node:crypto'
import { Effect, Schema, Semaphore } from 'effect'
import { Hono } from 'hono'

const Format = Schema.Literals(['text', 'token', 'structured', 'binary', 'location', 'generic'])
const PartSchema = Schema.Struct({
  format: Format,
  subformat: Schema.String,
  content: Schema.Json,
  label: Schema.optional(Schema.NullOr(Schema.String)),
})
export const MessageSchema = Schema.Struct({
  messagetype: Schema.optional(Schema.NullOr(Schema.String)),
  format: Format,
  subformat: Schema.String,
  content: Schema.Json,
  submessages: Schema.optional(
    Schema.NullOr(Schema.Array(PartSchema).check(Schema.isMinLength(1))),
  ),
})
export type Message = typeof MessageSchema.Type
export type Part = typeof PartSchema.Type
const strict = { onExcessProperty: 'error' } as const
function normalize(input: unknown): unknown {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return input
  const output: Record<string, unknown> = Object.create(null)
  for (const [key, value] of Object.entries(input)) {
    const name = key.toLowerCase() === 'message_type' ? 'messagetype' : key.toLowerCase()
    if (Object.hasOwn(output, name)) throw new Error('Duplicate NLIP field')
    output[name] =
      name === 'format' && typeof value === 'string'
        ? value.toLowerCase()
        : name === 'submessages' && Array.isArray(value)
          ? value.map(normalize)
          : value
  }
  return output
}
export const parseMessage = (input: unknown): Message => {
  const message = Schema.decodeUnknownSync(MessageSchema, strict)(normalize(input))
  return {
    format: message.format,
    subformat: message.subformat,
    content: message.content,
    ...(message.messagetype != null ? { messagetype: message.messagetype } : {}),
    ...(message.submessages
      ? {
          submessages: message.submessages.map(({ label, ...part }) => ({
            ...part,
            ...(label != null ? { label } : {}),
          })),
        }
      : {}),
  }
}
export const text = (content: string, subformat = 'English'): Message => ({
  format: 'text',
  subformat,
  content,
})
export const structured = (content: Schema.Json, subformat = 'json'): Message => ({
  format: 'structured',
  subformat,
  content,
})
export const token = (content: string, subformat: string): Message => ({
  format: 'token',
  subformat,
  content,
})
export const control = (content: string): Message => ({ ...text(content), messagetype: 'control' })
const same = (a: string | null | undefined, b: string) => a?.toLowerCase() === b.toLowerCase()
export const parts = (message: Message): readonly Part[] => [
  { format: message.format, subformat: message.subformat, content: message.content },
  ...(message.submessages ?? []),
]
export const tokens = (message: Message) => parts(message).filter((p) => p.format === 'token')
export const extractFields = (
  message: Message,
  format: string,
  subformat?: string,
  label?: string,
) =>
  parts(message)
    .filter(
      (p) =>
        same(p.format, format) &&
        (!subformat || same(p.subformat, subformat)) &&
        (!label || same(p.label, label)),
    )
    .map((p) => p.content)
export function addToken(
  message: Message,
  content: Schema.Json,
  subformat: string,
  label?: string | null,
): Message {
  if (
    tokens(message).some(
      (p) =>
        same(p.subformat, subformat) &&
        JSON.stringify(p.content) === JSON.stringify(content) &&
        same(p.label ?? '', label ?? ''),
    )
  )
    return message
  return {
    ...message,
    submessages: [
      ...(message.submessages ?? []),
      { format: 'token', subformat, content, ...(label ? { label } : {}) },
    ],
  }
}
export function echoTokens(response: Message, request: Message): Message {
  return tokens(request).reduce(
    (result, p) => addToken(result, p.content, p.subformat, p.label),
    response,
  )
}
export class Session {
  readonly id = randomBytes(24).toString('base64url')
  readonly lock = Semaphore.makeUnsafe(1)
  readonly history: { request: Message; response: Message }[] = []
  lastActive = Date.now()
  constructor(
    readonly maxHistory = 100,
    readonly peer?: string,
    readonly recordHistory = true,
  ) {}
  record(request: Message, response: Message) {
    this.lastActive = Date.now()
    if (!this.recordHistory) return
    this.history.push(structuredClone({ request, response }))
    this.history.splice(0, Math.max(0, this.history.length - this.maxHistory))
  }
}
export type SecurityDecision =
  | { action: 'allow' }
  | { action: 'block'; reason: string }
  | { action: 'replace'; message: Message }
export interface SecurityEvent {
  point: 'ingress' | 'egress'
  message: Message
  session: Session
  localEntity: string
  component: 'server' | 'client'
  relatedMessage?: Message
}
export type SecurityExtension = (
  event: SecurityEvent,
) => SecurityDecision | Promise<SecurityDecision>
export class SecurityBlockedError extends Error {}
export class SecurityManager {
  private readonly extensions: Record<
    'ingress' | 'egress',
    { name: string; evaluate: SecurityExtension }[]
  > = { ingress: [], egress: [] }
  constructor(readonly identity: string) {}
  register(
    name: string,
    evaluate: SecurityExtension,
    points: ('ingress' | 'egress')[] = ['ingress', 'egress'],
  ) {
    for (const point of points) {
      if (!name || this.extensions[point].some((x) => x.name === name))
        throw new Error('Duplicate or empty extension')
      this.extensions[point].push({ name, evaluate })
    }
    return this
  }
  async enforce(event: SecurityEvent): Promise<Message> {
    let message = structuredClone(event.message)
    for (const extension of this.extensions[event.point]) {
      const decision = await extension.evaluate({ ...event, message: structuredClone(message) })
      if (!decision || !['allow', 'replace', 'block'].includes(decision.action))
        throw new SecurityBlockedError('Invalid security decision')
      if (decision.action === 'block')
        throw new SecurityBlockedError(
          `${extension.name} blocked ${event.point}: ${decision.reason}`,
        )
      if (decision.action === 'replace') message = parseMessage(decision.message)
    }
    return message
  }
}
export interface ServerOptions {
  identity?: string
  maxSessions?: number
  maxHistory?: number
  stateless?: boolean
  security?: SecurityManager
  handle: (message: Message, session: Session) => Promise<Message | string> | Message | string
}
export function createServer(options: ServerOptions) {
  const identity = (options.identity ?? 'server').trim().toLowerCase()
  if (!identity || (options.maxSessions ?? 128) < 1 || (options.maxHistory ?? 100) < 1)
    throw new Error('Invalid server limits or identity')
  const security = options.security ?? new SecurityManager(identity)
  if (security.identity !== identity) throw new Error('Security identity mismatch')
  const sessions = new Map<string, Session>()
  const exchange = async (input: Message): Promise<Message> => {
    const request = parseMessage(input)
    const tokenType = `conversation_${identity}`
    let session = options.stateless
      ? undefined
      : tokens(request)
          .filter((t) => same(t.subformat, tokenType))
          .map((t) => sessions.get(String(t.content)))
          .find(Boolean)
    if (!session) {
      session = new Session(options.maxHistory, undefined, !options.stateless)
      if (!options.stateless) {
        if (sessions.size >= (options.maxSessions ?? 128)) {
          const oldest = [...sessions.values()].sort((a, b) => a.lastActive - b.lastActive)[0]!
          sessions.delete(oldest.id)
        }
        sessions.set(session.id, session)
      }
    }
    session.lastActive = Date.now()
    const currentSession = session
    return Effect.runPromise(
      currentSession.lock.withPermits(1)(
        Effect.tryPromise(async () => {
          const incoming = await security.enforce({
            point: 'ingress',
            message: request,
            session: currentSession,
            localEntity: identity,
            component: 'server',
          })
          const result = await options.handle(incoming, currentSession)
          const finalize = (message: Message) => ({
            ...addToken(echoTokens(message, request), currentSession.id, tokenType),
            ...(same(request.messagetype, 'control') ? { messagetype: 'control' } : {}),
          })
          let response = finalize(typeof result === 'string' ? text(result) : parseMessage(result))
          response = finalize(
            await security.enforce({
              point: 'egress',
              message: response,
              session: currentSession,
              localEntity: identity,
              component: 'server',
              relatedMessage: incoming,
            }),
          )
          currentSession.record(incoming, response)
          return response
        }),
      ),
    )
  }
  const app = new Hono()
  app.get('/health', (c) => c.json({ status: 'ok' }))
  app.post('/nlip', async (c) => {
    const result = await Effect.runPromise(
      Effect.tryPromise(async () => exchange(parseMessage(await c.req.json()))).pipe(
        Effect.map((value) => ({ ok: true as const, value })),
        Effect.catchCause(() => Effect.succeed({ ok: false as const })),
      ),
    )
    return result.ok
      ? c.json(result.value)
      : c.json({ error: 'Invalid or blocked NLIP exchange' }, 403)
  })
  return { app, exchange, sessions, security }
}
export const createApp = (options: ServerOptions) => createServer(options).app
export function normalizeEndpoint(endpoint: string) {
  const url = new URL(endpoint)
  if (
    !['http:', 'https:'].includes(url.protocol) ||
    url.search ||
    url.hash ||
    url.username ||
    url.password
  )
    throw new Error('Invalid NLIP endpoint')
  const path = url.pathname.replace(/\/+$/, '')
  url.pathname = path.endsWith('/nlip') ? path : `${path}/nlip`
  return url.href
}
export class ClientSession {
  readonly session: Session
  private peerTokens: Part[] = []
  private readonly endpoint: string
  private readonly security: SecurityManager
  constructor(
    endpoint: string,
    readonly identity = 'client',
    options: { security?: SecurityManager; maxHistory?: number; fetch?: typeof fetch } = {},
  ) {
    this.endpoint = normalizeEndpoint(endpoint)
    this.session = new Session(options.maxHistory, this.endpoint)
    this.security = options.security ?? new SecurityManager(identity)
    this.fetch = options.fetch ?? fetch
  }
  private readonly fetch: typeof fetch
  async send(input: Message): Promise<Message> {
    return Effect.runPromise(
      this.session.lock.withPermits(1)(
        Effect.tryPromise(async () => {
          let request = addToken(
            parseMessage(input),
            this.session.id,
            `conversation_${this.identity}`,
          )
          for (const p of this.peerTokens)
            request = addToken(request, p.content, p.subformat, p.label)
          request = await this.security.enforce({
            point: 'egress',
            message: request,
            session: this.session,
            localEntity: this.identity,
            component: 'client',
          })
          const response = await this.fetch(this.endpoint, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(request),
            signal: AbortSignal.timeout(30_000),
            redirect: 'error',
          })
          if (!response.ok) throw new Error('NLIP HTTP exchange failed')
          const incoming = await this.security.enforce({
            point: 'ingress',
            message: parseMessage(await response.json()),
            session: this.session,
            localEntity: this.identity,
            component: 'client',
            relatedMessage: request,
          })
          this.peerTokens = tokens(incoming).filter((p) =>
            p.subformat.toLowerCase().startsWith('conversation'),
          )
          this.session.record(request, incoming)
          return incoming
        }),
      ),
    )
  }
}
export class Client {
  private readonly sessions = new Map<string, ClientSession>()
  constructor(readonly identity = 'client') {}
  session(endpoint: string, scope = 'default') {
    const key = JSON.stringify([scope, normalizeEndpoint(endpoint)])
    if (!this.sessions.has(key)) this.sessions.set(key, new ClientSession(endpoint, this.identity))
    return this.sessions.get(key)!
  }
  clearScope(scope: string) {
    for (const key of this.sessions.keys())
      if (JSON.parse(key)[0] === scope) this.sessions.delete(key)
  }
}
