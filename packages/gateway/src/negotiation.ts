import { randomBytes } from 'node:crypto'
import { Schema } from 'effect'
import type { ToolRecord } from './store.js'
import { bytes, checkBytes, type Check, type Grant } from './security.js'
import { Transcript } from './transcript.js'

export const SESSION_TTL = 15 * 60 * 1000
export const MAX_SESSIONS = 64
export const MAX_SESSION_BYTES = 16 * 1024 * 1024
const strict = { onExcessProperty: 'error' } as const
const Credential = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/))
const Name = Schema.String.check(Schema.isMinLength(1))
const Arguments = Schema.Record(Schema.String, Schema.Json)
const operationFields = {
  operation_id: Schema.optional(Credential),
  rationale: Schema.optional(Schema.String.check(Schema.isMaxLength(4096))),
  intension: Schema.optional(Schema.String.check(Schema.isMaxLength(4096))),
}
function callFields<T extends { rationale?: string; intension?: string }>(value: T): T {
  if (value.rationale !== undefined && value.intension !== undefined)
    throw new Error('Use rationale, not both rationale and deprecated intension')
  return { ...value, rationale: value.rationale ?? value.intension }
}
export const OpenSession = Schema.Struct({
  extension: Name,
  upstream: Name,
  tool: Name,
  arguments: Arguments,
  ...operationFields,
  operation_id: Credential,
})
export const SessionAccess = Schema.Struct({ sessionId: Credential })
export const SendSession = Schema.Struct({ sessionId: Credential, message: Name })
export const Invoke = Schema.Struct({
  tool: Name,
  arguments: Arguments,
  sessions: Schema.Record(Schema.String, Credential),
  ...operationFields,
})
export const parseOpen = (input: unknown) =>
  callFields(Schema.decodeUnknownSync(OpenSession, strict)(input))
export const parseAccess = (input: unknown) =>
  Schema.decodeUnknownSync(SessionAccess, strict)(input)
export const parseSend = (input: unknown) => {
  const value = Schema.decodeUnknownSync(SendSession, strict)(input)
  if (!value.message.trim() || Buffer.byteLength(value.message) > 4096)
    throw new Error('Invalid message')
  return value
}
export const parseInvoke = (input: unknown) =>
  callFields(Schema.decodeUnknownSync(Invoke, strict)(input))
export type SessionState =
  | { state: 'awaiting_user'; reasons: string[] }
  | { state: 'approved'; reasons: string[]; grant: Grant }
  | { state: 'attempted' | 'closed' | 'expired' | 'failed'; reasons: string[] }
export type Negotiation = {
  sessionId: string
  id: string
  extension: string
  extensionHash: string
  record: ToolRecord
  args: Record<string, unknown>
  check: Check
  upstreamHash: string
  policyHash: string
  createdAt: string
  expiresAt: string
  context: string[]
  transcript: Transcript
  value: SessionState
  busy: boolean
  retainedBytes: number
}
export function summary(session: Negotiation) {
  return {
    id: session.id,
    extension: session.extension,
    upstream: session.record.server,
    tool: session.record.upstreamName,
    state: session.value.state,
    createdAt: session.createdAt,
    expiresAt: session.expiresAt,
    reasons: [...session.value.reasons],
  }
}
export class Negotiations {
  readonly entries = new Map<string, Negotiation>()
  constructor(private readonly terminate: (session: Negotiation) => void) {}
  expire() {
    for (const session of this.entries.values()) {
      if (Date.now() >= Date.parse(session.expiresAt) && session.value.state !== 'expired') {
        session.value = { state: 'expired', reasons: ['Negotiation expired. Open a new session.'] }
        session.transcript.clear()
        this.terminate(session)
      }
    }
  }
  list() {
    this.expire()
    return [...this.entries.values()].map(summary)
  }
  access(sessionId: string) {
    parseAccess({ sessionId })
    this.expire()
    const session = this.entries.get(sessionId)
    if (!session) throw new Error('Invalid or unavailable session credential')
    return session
  }
  reserve(
    input: Omit<
      Negotiation,
      | 'sessionId'
      | 'id'
      | 'createdAt'
      | 'expiresAt'
      | 'context'
      | 'transcript'
      | 'value'
      | 'busy'
      | 'retainedBytes'
    >,
  ) {
    this.expire()
    if (this.entries.size >= MAX_SESSIONS) {
      const terminal = [...this.entries.values()].find(
        (session) =>
          !session.busy &&
          ['closed', 'expired', 'failed', 'attempted'].includes(session.value.state),
      )
      if (terminal) this.entries.delete(terminal.sessionId)
    }
    if (this.entries.size >= MAX_SESSIONS) throw new Error('Negotiation capacity reached')
    const retainedBytes =
      checkBytes(input.check) + bytes(input.args) + bytes(input.record) + 128 * 1024
    if (
      [...this.entries.values()].reduce((sum, entry) => sum + entry.retainedBytes, 0) +
        retainedBytes >
      MAX_SESSION_BYTES
    )
      throw new Error('Negotiation memory budget exceeded')
    const now = Date.now()
    const session: Negotiation = {
      ...input,
      sessionId: randomBytes(32).toString('hex'),
      id: randomBytes(16).toString('hex'),
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(now + SESSION_TTL).toISOString(),
      context: [],
      transcript: new Transcript(),
      value: { state: 'awaiting_user', reasons: [] },
      busy: false,
      retainedBytes,
    }
    this.entries.set(session.sessionId, session)
    return session
  }
}
