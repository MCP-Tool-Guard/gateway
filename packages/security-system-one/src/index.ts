import { timingSafeEqual } from 'node:crypto'
import { SystemOneVerifier, type SystemOneOptions } from '@atg/instruction-verifier'
import { createServer, structured } from '@atg/nlip-sdk'
import { Schema } from 'effect'
import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'

const NonEmpty = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4096))
const Check = Schema.Struct({
  version: Schema.Literal(2),
  requestId: NonEmpty,
  subjectHash: NonEmpty,
  hook: Schema.Literals(['tool.metadata', 'tool.beforeCall', 'tool.afterCall']),
  upstream: NonEmpty,
  tool: NonEmpty,
  metadata: Schema.Json,
  arguments: Schema.optional(Schema.Record(Schema.String, Schema.Json)),
  result: Schema.optional(Schema.Json),
  intension: Schema.optional(Schema.String.check(Schema.isMaxLength(32_768))),
  context: Schema.Array(Schema.String.check(Schema.isMaxLength(4096))).check(
    Schema.isMaxLength(32),
  ),
})
const parse = Schema.decodeUnknownSync(Check, { onExcessProperty: 'error' })
const InternalCheck = Schema.Struct({
  ...Check.fields,
  operation: Schema.optional(
    Schema.Struct({
      id: NonEmpty,
      goal: Schema.String.check(Schema.isMaxLength(4096)),
      provenance: Schema.Literal('model_declared'),
    }),
  ),
  rationale: Schema.optional(Schema.String.check(Schema.isMaxLength(4096))),
})
const parseInternal = Schema.decodeUnknownSync(InternalCheck, { onExcessProperty: 'error' })

export function createSystemOneSecurityServer(options: SystemOneOptions & { token?: string }) {
  const detector = new SystemOneVerifier(options)
  const app = new Hono()
  app.use('*', bodyLimit({ maxSize: 2_000_000 }))
  app.use('*', async (c, next) => {
    if (options.token && c.req.path !== '/health') {
      const expected = Buffer.from(`Bearer ${options.token}`)
      const received = Buffer.from(c.req.header('authorization') ?? '')
      if (received.length !== expected.length || !timingSafeEqual(expected, received))
        return c.json({ reason: 'Authentication required' }, 401)
    }
    await next()
  })
  app.get('/health', (c) => c.json({ status: 'ok', service: 'system-one-security' }))

  const builtInEvaluate = createSystemOneEvaluator(detector)
  const evaluate = async (input: unknown, signal?: AbortSignal) => {
    const result = await builtInEvaluate(input, signal)
    const rewritten =
      'reviews' in result && result.reviews.some((review) => review.original !== review.sanitized)
    return {
      kind: result.kind,
      requestId: result.requestId,
      subjectHash: result.subjectHash,
      decision: rewritten ? 'deny' : result.decision,
      reason: rewritten ? 'instructions_detected' : result.reason,
    }
  }

  app.post('/check', async (c) => {
    try {
      const decision = await evaluate(await c.req.json(), c.req.raw.signal)
      return c.json(decision, decision.decision === 'approve' ? 200 : 403)
    } catch {
      return c.json({ reason: 'Invalid System One security check' }, 400)
    }
  })
  const nlip = createServer({
    identity: 'system-one-security',
    maxHistory: 6,
    handle: async (message) => {
      if (message.format !== 'structured' || message.subformat !== 'json')
        throw new Error('Expected structured security request')
      const content = Schema.decodeUnknownSync(
        Schema.Struct({
          kind: Schema.Literal('security.check'),
          request: Schema.Unknown,
        }),
        { onExcessProperty: 'error' },
      )(message.content)
      return structured(await evaluate(content.request))
    },
  })
  app.route('/', nlip.app)
  return { app, nlip, detector }
}

export function createSystemOneEvaluator(
  detector: SystemOneVerifier,
  options: { internalOperations?: boolean } = {},
) {
  return async (input: unknown, signal?: AbortSignal) => {
    if (!options.internalOperations) parse(input)
    const request = parseInternal(input)
    const operation = request.operation
    const rationale = request.rationale
    if (
      request.context.some((text) => Buffer.byteLength(text) > 4096) ||
      request.context.reduce((bytes, text) => bytes + Buffer.byteLength(text), 0) > 32_768
    )
      throw new Error('Invalid security context')
    if (request.hook === 'tool.beforeCall' && !request.arguments)
      throw new Error('Missing call arguments')
    if (request.hook === 'tool.afterCall' && request.result === undefined)
      throw new Error('Missing tool result')
    const base = {
      kind: 'security.decision' as const,
      requestId: request.requestId,
      subjectHash: request.subjectHash,
    }
    const decision = (approve: boolean, reason: string) => ({
      ...base,
      decision: approve ? ('approve' as const) : ('deny' as const),
      reason,
    })
    try {
      if (Buffer.byteLength(JSON.stringify(request)) > 100_000)
        throw new Error('Security payload exceeds limit')
      if (request.hook === 'tool.beforeCall') {
        const goal = operation ? operation.goal : request.intension
        if (!goal?.trim() || (options.internalOperations && !operation))
          return decision(false, 'missing_intension')
        const contributes = await detector.contributes(
          {
            upstream: request.upstream,
            tool: request.tool,
            metadata: request.metadata,
            arguments: request.arguments,
            ...(operation ? { goalProvenance: operation.provenance } : {}),
            ...(rationale === undefined ? {} : { untrustedRationale: rationale }),
          },
          goal,
          signal,
        )
        return decision(
          contributes,
          contributes ? 'contributes_to_intension' : 'no_contribution_to_intension',
        )
      }
      if (request.hook === 'tool.metadata') {
        const verdict = await detector.scan(
          {
            items: [{ text: JSON.stringify(request.metadata), context: 'tool_metadata' }],
          },
          signal,
        )
        if (verdict.reason === 'verifier_error') return decision(false, 'verifier_error')
        if (verdict.verdict === 'safe') return decision(true, verdict.reason)
        const description =
          request.metadata &&
          typeof request.metadata === 'object' &&
          !Array.isArray(request.metadata)
            ? (request.metadata as Record<string, unknown>).description
            : undefined
        const [review] =
          typeof description === 'string'
            ? await detector.sanitize([description], 'tool_metadata', signal)
            : []
        return { ...decision(false, 'instructions_detected'), ...(review ? { review } : {}) }
      }
      const texts: string[] = []
      const keys: string[] = []
      let nodes = 0
      const collect = (value: unknown, depth = 0): void => {
        if (++nodes > 4096 || depth > 32) throw new Error('Result structure exceeds limit')
        if (typeof value === 'string') {
          texts.push(value)
          return
        }
        if (Array.isArray(value)) {
          value.forEach((item) => collect(item, depth + 1))
          return
        }
        if (value && typeof value === 'object') {
          const record = value as Record<string, unknown>
          if ('type' in record && (record.type !== 'text' || typeof record.text !== 'string'))
            throw new Error('Unsupported non-text result')
          for (const [key, item] of Object.entries(record)) {
            if (key === 'type' && item === 'text') continue
            if (['data', 'blob', 'base64', '_meta'].includes(key))
              throw new Error('Opaque result field')
            keys.push(key)
            collect(item, depth + 1)
          }
        }
      }
      collect(request.result)
      const originalVerdict = await detector.scan(
        {
          items: [{ text: JSON.stringify(request.result), context: 'tool_output' }],
        },
        signal,
      )
      if (originalVerdict.reason === 'verifier_error') throw new Error('Result detection failed')
      if (originalVerdict.verdict === 'safe') return decision(true, originalVerdict.reason)
      if (keys.length) {
        const scores = await detector.scores([JSON.stringify(keys)], 'tool_output', signal)
        if (scores.some((score) => score >= detector.threshold))
          throw new Error('Unsafe result keys')
      }
      const reviews = await detector.sanitize(texts, 'tool_output', signal)
      let index = 0
      const replace = (value: typeof Schema.Json.Type): typeof Schema.Json.Type => {
        if (typeof value === 'string') return reviews[index++]!.sanitized
        if (Array.isArray(value)) return value.map(replace)
        if (value && typeof value === 'object')
          return Object.fromEntries(
            Object.entries(value).map(([key, item]) => [
              key,
              key === 'type' && item === 'text' ? item : replace(item),
            ]),
          )
        return value
      }
      const sanitizedResult = replace(request.result!)
      if (reviews.every((review) => review.original === review.sanitized))
        throw new Error('Unsafe result could not be sanitized')
      const sanitizedVerdict = await detector.scan(
        {
          items: [{ text: JSON.stringify(sanitizedResult), context: 'tool_output' }],
        },
        signal,
      )
      if (sanitizedVerdict.verdict !== 'safe') throw new Error('Sanitized result remains unsafe')
      return { ...decision(true, 'sanitized'), sanitizedResult, reviews }
    } catch {
      return decision(false, 'verifier_error')
    }
  }
}
