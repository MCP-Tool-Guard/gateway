import { describe, expect, it, vi } from 'vitest'
import { createServer, structured } from '@atg/nlip-sdk'
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import { toolName } from './registry.js'
import {
  MAX_DECISION_DATA_BYTES,
  MAX_RESULT_BYTES,
  SecurityChecks,
  type CheckRequest,
} from './security.js'
import {
  listen,
  configuration,
  upstream,
  operationService as service,
  detail,
  type Envelope,
} from './gateway-test-helpers.js'

const key = 'io.agent-tool-gateway/approvals'
const allocation = {
  kind: 'resource.allocation',
  version: 1,
  allocation: { serverId: 'PRIVATE-SERVER', allocationId: 'PRIVATE-LEASE' },
}
const original: CallToolResult = {
  content: [
    { type: 'text', text: 'PRIVATE-OUTPUT' },
    { type: 'image', data: 'aGVsbG8=', mimeType: 'image/png' },
  ],
  structuredContent: { original: 'unchanged' },
  _meta: { unrelated: { preserved: true }, [key]: ['forged'] },
}
async function peer(reply: (request: CheckRequest) => Record<string, unknown>) {
  const requests: CheckRequest[] = []
  const nlip = createServer({
    identity: 'receipt-policy',
    handle: (message) => {
      const { request } = message.content as unknown as { request: CheckRequest }
      requests.push(request)
      return structured({
        kind: 'security.decision',
        requestId: request.requestId,
        subjectHash: request.subjectHash,
        decision: 'approve',
        reason: 'Approved',
        ...reply(request),
      } as Parameters<typeof structured>[0])
    },
  })
  return { ...(await listen(nlip.app.fetch)), requests, nlip }
}
function privateAbsent(value: unknown) {
  for (const sentinel of ['PRIVATE-SERVER', 'PRIVATE-LEASE', 'AFTER-RECEIPT', 'PRIVATE-OUTPUT'])
    expect(JSON.stringify(value)).not.toContain(sentinel)
}

describe('approval receipts are request-local and withheld until full delivery', () => {
  it('preserves original content, metadata, structured output and arguments on complete approval', async () => {
    const target = await upstream(original)
    const before = await peer(() => ({ data: allocation }))
    const after = await peer(() => ({ data: { proof: 'AFTER-RECEIPT' } }))
    const guard = await service({
      ...configuration({
        before: { transport: 'nlip', endpoint: before.url, hooks: ['tool.beforeCall'] },
        after: { transport: 'nlip', endpoint: after.url, hooks: ['tool.afterCall'] },
      }),
      upstreams: { jobs: { transport: 'http', url: target.url } },
    })
    const args = { gpus: 2, nested: { unchanged: true } }
    const operation = guard.registry.call(toolName('jobs', 'run'), args)
    args.gpus = 99
    const result = await operation
    expect(result.structuredContent).toEqual(original.structuredContent)
    expect(result.content.slice(0, 2)).toEqual(original.content)
    expect(result._meta?.unrelated).toEqual(original._meta?.unrelated)
    expect(result._meta?.[key]).toEqual([
      {
        extension: 'before',
        hook: 'tool.beforeCall',
        requestId: before.requests[0]!.requestId,
        subjectHash: before.requests[0]!.subjectHash,
        data: allocation,
      },
      {
        extension: 'after',
        hook: 'tool.afterCall',
        requestId: after.requests[0]!.requestId,
        subjectHash: after.requests[0]!.subjectHash,
        data: { proof: 'AFTER-RECEIPT' },
      },
    ])
    expect(target.argumentsSeen).toEqual([{ gpus: 2, nested: { unchanged: true } }])
    privateAbsent(guard.registry.sessions())
    privateAbsent(
      guard.store.events().map((event) => ({
        ...event,
        detail: { ...event.detail, mcp: undefined },
      })),
    )
    expect(
      guard.store.events().find((event) => event.kind === 'tool_call')?.detail.mcp.deliveredResult
        .value,
    ).toEqual(result)
    expect(Object.isFrozen(result)).toBe(true)
  })
  it.each(['before', 'after'] as const)(
    'a %s denial cannot leak partial receipts and cannot release them later',
    async (stage) => {
      const target = await upstream(original)
      const before = await peer(() => ({ data: allocation }))
      let allow = false
      const gate = await listen(() =>
        allow
          ? new Response(null, { status: 200 })
          : Response.json(
              { reason: stage === 'after' ? 'PRIVATE-OUTPUT' : 'Independent deny' },
              { status: 403 },
            ),
      )
      const guard = await service({
        ...configuration({
          before: { transport: 'nlip', endpoint: before.url, hooks: ['tool.beforeCall'] },
          gate: {
            transport: 'http',
            endpoint: gate.url,
            hooks: [stage === 'after' ? 'tool.afterCall' : 'tool.beforeCall'],
          },
        }),
        upstreams: { jobs: { transport: 'http', url: target.url } },
      })
      const result = await guard.client.callTool({
        name: toolName('jobs', 'run'),
        arguments: { gpus: 2 },
      })
      expect(result.isError).toBe(true)
      expect(detail(result).outcome).toBe(
        stage === 'before' ? 'not_executed' : 'executed_result_withheld',
      )
      privateAbsent(result)
      privateAbsent(
        guard.store.events().map((event) => ({
          ...event,
          detail: { ...event.detail, mcp: undefined },
        })),
      )
      const inspection = guard.store.events().find((event) => event.kind === 'tool_call')
        ?.detail.mcp
      expect(inspection.deliveredResult.status).toBe('unavailable')
      expect(inspection.upstreamResult.status).toBe(
        stage === 'before' ? 'unavailable' : 'available',
      )
      for (const receipt of ['PRIVATE-SERVER', 'PRIVATE-LEASE', 'AFTER-RECEIPT'])
        expect(JSON.stringify(guard.store.events())).not.toContain(receipt)
      privateAbsent(guard.registry.sessions())
      allow = true
      expect(
        (await guard.client.callTool({ name: 'atg_resume_call', arguments: {} })).isError,
      ).toBe(true)
      expect(target.executions()).toBe(stage === 'before' ? 0 : 1)
    },
  )
  it('never revalidates or substitutes before-call approval data after execution', async () => {
    const target = await upstream(original)
    const before = await peer((request) => ({
      data: { lease: request.hook === 'tool.beforeCall' ? 'original' : 'replacement' },
    }))
    const guard = await service({
      ...configuration({
        before: { transport: 'nlip', endpoint: before.url, hooks: ['tool.beforeCall'] },
      }),
      upstreams: { jobs: { transport: 'http', url: target.url } },
    })
    const result = await guard.client.callTool({ name: toolName('jobs', 'run') })
    expect((result._meta?.[key] as { data: unknown }[] | undefined)?.[0]?.data).toEqual({
      lease: 'original',
    })
    expect(before.requests).toHaveLength(1)
    expect(target.executions()).toBe(1)
  })
  it('includes metadata and appended receipt text in the result byte budget', async () => {
    const target = await upstream({
      content: [{ type: 'text', text: 'R'.repeat(MAX_RESULT_BYTES - 512) }],
    })
    const resource = await peer(() => ({ data: { payload: 'PRIVATE-LEASE'.repeat(500) } }))
    const guard = await service({
      ...configuration({
        resource: { transport: 'nlip', endpoint: resource.url, hooks: ['tool.beforeCall'] },
      }),
      upstreams: { jobs: { transport: 'http', url: target.url } },
    })
    const result = await guard.client.callTool({ name: toolName('jobs', 'run') })
    expect(result.isError).toBe(true)
    expect(result._meta?.[key]).toBeUndefined()
    expect(detail(result).outcome).toBe('executed_result_withheld')
    expect(JSON.stringify(result)).not.toMatch(/PRIVATE-LEASE|R{100}/)
    expect(target.executions()).toBe(1)
  })
  it('strips reserved receipts on an upstream error and retains unrelated metadata', async () => {
    const target = await upstream({ ...original, isError: true })
    const resource = await peer(() => ({ data: allocation }))
    const guard = await service({
      ...configuration({
        resource: { transport: 'nlip', endpoint: resource.url, hooks: ['tool.beforeCall'] },
      }),
      upstreams: { jobs: { transport: 'http', url: target.url } },
    })
    const result = await guard.client.callTool({ name: toolName('jobs', 'run') })
    expect(result.isError).toBe(true)
    expect(result._meta).toEqual({ unrelated: { preserved: true } })
    expect(result.content).toEqual(original.content)
    expect(JSON.stringify(result)).not.toContain('PRIVATE-LEASE')
  })
  it.each([
    'null',
    'array',
    'oversized',
    'nonfinite',
    'deep',
    'deny-data',
    'extra',
    'wrong-id',
    'wrong-hash',
  ] as const)('rejects %s data or correlation before execution', async (mode) => {
    const target = await upstream(original)
    const invalid = await peer((request) => {
      if (mode === 'null') return { data: null }
      if (mode === 'array') return { data: [] }
      if (mode === 'oversized') return { data: { payload: '🛡'.repeat(2200) } }
      if (mode === 'nonfinite') return { data: { number: 0 } }
      if (mode === 'deep') {
        let data = {}
        for (let index = 0; index < 40; index++) data = { nested: data }
        return { data }
      }
      if (mode === 'deny-data') return { decision: 'deny', data: allocation }
      if (mode === 'wrong-id') return { data: allocation, requestId: `${request.requestId}-other` }
      if (mode === 'wrong-hash') return { data: allocation, subjectHash: 'other' }
      return { data: allocation, unknown: true }
    })
    const endpoint =
      mode === 'nonfinite'
        ? await listen(async (request) => {
            const response = await invalid.nlip.app.fetch(request)
            return new Response((await response.text()).replace('"number":0', '"number":1e999'), {
              status: response.status,
            })
          })
        : invalid
    const guard = await service({
      ...configuration({
        invalid: { transport: 'nlip', endpoint: endpoint.url, hooks: ['tool.beforeCall'] },
      }),
      upstreams: { jobs: { transport: 'http', url: target.url } },
    })
    const result = await guard.client.callTool({ name: toolName('jobs', 'run') })
    expect(result.isError).toBe(true)
    privateAbsent(result)
    expect(target.executions()).toBe(0)
  })
  it.each(['before', 'combined'] as const)(
    'bounds aggregate approval data across %s checks',
    async (stage) => {
      const target = await upstream(original)
      const large = await peer(() => ({ data: { payload: 'x'.repeat(7000) } }))
      const extensions = Object.fromEntries(
        Array.from({ length: 5 }, (_, index) => [
          `policy${index}`,
          {
            transport: 'nlip' as const,
            endpoint: large.url,
            hooks: [
              stage === 'combined' && index >= 3
                ? ('tool.afterCall' as const)
                : ('tool.beforeCall' as const),
            ],
          },
        ]),
      )
      const guard = await service({
        ...configuration(extensions),
        upstreams: { jobs: { transport: 'http', url: target.url } },
      })
      const result = await guard.client.callTool({ name: toolName('jobs', 'run') })
      expect(result.isError).toBe(true)
      expect(result._meta?.[key]).toBeUndefined()
      expect(JSON.stringify(result)).not.toContain('x'.repeat(100))
      expect(target.executions()).toBe(stage === 'before' ? 0 : 1)
    },
  )
  it('accepts maximum-size nested JSON, freezes receipts and preserves the no-data verdict shape', async () => {
    for (const data of [
      undefined,
      { values: [null, true, false, 3.5, 'text', { nested: [] }] },
      {
        payload: 'x'.repeat(
          MAX_DECISION_DATA_BYTES - Buffer.byteLength(JSON.stringify({ payload: '' })),
        ),
      },
    ]) {
      const extension = await peer(() => (data === undefined ? {} : { data }))
      const checks = new SecurityChecks(
        configuration({
          policy: { transport: 'nlip', endpoint: extension.url, hooks: ['tool.beforeCall'] },
        }),
      )
      const result = await checks.evaluate(
        checks.create({ hook: 'tool.beforeCall', upstream: 'jobs', tool: 'run', metadata: {} }),
      )
      if (data === undefined) {
        expect(result).toMatchObject({ approved: true, reasons: [] })
        expect(result.decisionData).toBeUndefined()
        expect(result.checks).toEqual([
          {
            extension: 'policy',
            transport: 'nlip',
            outcome: 'approved',
            reviewEvidence: { status: 'not_reported' },
          },
        ])
      } else {
        expect(result.approved).toBe(true)
        expect(result.decisionData?.[0]?.data).toEqual(data)
        expect(Object.isFrozen(result.decisionData?.[0]?.data)).toBe(true)
      }
    }
  })
})

describe('session grants are validated at the security boundary', () => {
  it.each(['http', 'nlip'] as const)(
    'rejects malformed %s grants and accepts only exact bound data',
    async (transport) => {
      const target = await upstream()
      let mode = 'valid'
      const handle = (body: Envelope) => {
        if (body.kind === 'security.close')
          return {
            kind: 'security.closed',
            sessionId: body.session!.id,
            subjectHash: body.subjectHash,
          }
        const request = body.request
        const grant = {
          kind: 'negotiation.grant',
          sessionId: body.session!.id,
          subjectHash: request.subjectHash,
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
          allocation: { server: 'PRIVATE-SERVER' },
          ...(mode === 'extra' ? { extra: true } : {}),
        }
        if (mode === 'wrong-id') grant.sessionId = 'b'.repeat(64)
        if (mode === 'wrong-hash') grant.subjectHash = 'bad'
        if (mode === 'expired') grant.expiresAt = new Date(Date.now() - 1).toISOString()
        if (mode === 'bad-date') grant.expiresAt = 'infinite'
        if (mode === 'wrong-kind') grant.kind = 'resource.allocation'
        return {
          kind: 'security.decision',
          requestId: request.requestId,
          subjectHash: request.subjectHash,
          decision: 'approve',
          reason: '',
          ...(mode === 'missing' ? {} : { data: grant }),
        }
      }
      const nlip = createServer({
        identity: 'grant-boundary',
        handle: (message) =>
          structured(
            handle(message.content as unknown as Envelope) as Parameters<typeof structured>[0],
          ),
      })
      const endpoint = await listen(
        transport === 'nlip'
          ? nlip.app.fetch
          : async (request) => Response.json(handle((await request.json()) as Envelope)),
      )
      const guard = await service({
        ...configuration({
          resource: { transport, endpoint: endpoint.url, hooks: ['tool.beforeCall'] },
        }),
        upstreams: { jobs: { transport: 'http', url: target.url } },
      })
      for (mode of [
        'missing',
        'wrong-id',
        'wrong-hash',
        'expired',
        'bad-date',
        'wrong-kind',
        'extra',
        'valid',
      ]) {
        const opened = detail(
          await guard.client.callTool({
            name: 'atg_open_session',
            arguments: { extension: 'resource', upstream: 'jobs', tool: 'run', arguments: {} },
          }),
        )
        expect(opened.state).toBe(mode === 'valid' ? 'approved' : 'failed')
        expect(opened.invoke !== undefined).toBe(mode === 'valid')
      }
      expect(target.executions()).toBe(0)
    },
  )
  it('rejects session bindings on metadata and after-call checks and context without negotiation', async () => {
    const endpoint = await peer(() => ({}))
    const checks = new SecurityChecks(
      configuration({
        policy: {
          transport: 'nlip',
          endpoint: endpoint.url,
          hooks: ['tool.metadata', 'tool.beforeCall', 'tool.afterCall'],
        },
      }),
    )
    for (const hook of ['tool.metadata', 'tool.afterCall'] as const)
      await expect(
        checks.evaluate(
          checks.create({ hook, upstream: 'jobs', tool: 'run', metadata: {} }),
          [],
          undefined,
          undefined,
          { policy: { id: 'a'.repeat(64), intent: 'negotiate' } },
        ),
      ).rejects.toThrow('Invalid session use')
    await expect(
      checks.evaluate(
        checks.create({ hook: 'tool.beforeCall', upstream: 'jobs', tool: 'run', metadata: {} }),
        [],
        'context',
      ),
    ).rejects.toThrow('Invalid session use')
    expect(endpoint.requests).toHaveLength(0)
  })
  it.each(['deny', 'approve', 'uncorrelated', 'extra', 'raw'] as const)(
    'never approves NLIP HTTP403 and trusts only a correlated denial for %s',
    async (mode) => {
      const policy = await peer((request) => ({
        decision: mode === 'approve' ? 'approve' : 'deny',
        reason: 'Use 2 GPUs or fewer. secret-auth',
        ...(mode === 'uncorrelated' ? { requestId: `${request.requestId}-wrong` } : {}),
        ...(mode === 'extra' ? { error: 'PRIVATE-ERROR' } : {}),
        ...(mode === 'approve' ? { data: allocation } : {}),
      }))
      const endpoint = await listen(async (request) => {
        const response = await policy.nlip.app.fetch(request)
        return new Response(
          mode === 'raw' ? JSON.stringify({ reason: 'PRIVATE-ERROR' }) : await response.text(),
          { status: 403 },
        )
      })
      const checks = new SecurityChecks(
        configuration({
          policy: {
            transport: 'nlip',
            endpoint: endpoint.url,
            hooks: ['tool.beforeCall'],
            token: { plaintext: 'secret-auth' },
          },
        }),
      )
      const result = await checks.evaluate(
        checks.create({ hook: 'tool.beforeCall', upstream: 'jobs', tool: 'run', metadata: {} }),
      )
      expect(result.approved).toBe(false)
      expect(JSON.stringify(result)).toContain('HTTP 403')
      expect(JSON.stringify(result)).not.toMatch(/secret-auth|PRIVATE-ERROR|PRIVATE-LEASE/)
      expect(JSON.stringify(result).includes('Use 2 GPUs or fewer')).toBe(mode === 'deny')
    },
  )
  it('shares one evaluation deadline across extensions', async () => {
    const now = vi.spyOn(performance, 'now').mockReturnValue(0)
    const timeouts = vi.spyOn(AbortSignal, 'timeout')
    let elapsed = 0
    const policy = await peer(() => {
      elapsed += 20000
      now.mockReturnValue(elapsed)
      return {}
    })
    const http = await listen(() => {
      now.mockReturnValue(45000)
      return new Response(null, { status: 200 })
    })
    const checks = new SecurityChecks(
      configuration({
        first: { transport: 'nlip', endpoint: policy.url, hooks: ['tool.beforeCall'] },
        second: { transport: 'nlip', endpoint: policy.url, hooks: ['tool.beforeCall'] },
        third: { transport: 'http', endpoint: http.url, hooks: ['tool.beforeCall'] },
      }),
    )
    const result = await checks.evaluate(
      checks.create({ hook: 'tool.beforeCall', upstream: 'jobs', tool: 'run', metadata: {} }),
    )
    expect(result.approved).toBe(false)
    expect(result.reasons).toEqual([
      'third: Security check failed closed at se-transport (timeout)',
    ])
    expect(timeouts.mock.calls.at(-1)).toEqual([5000])
  })
  it.each(['http', 'nlip'] as const)(
    'bounds stalled %s credentials without later outbound requests',
    async (transport) => {
      const policy = await peer(() => ({}))
      const checks = new SecurityChecks(
        configuration({
          policy: {
            transport,
            endpoint: policy.url,
            hooks: ['tool.beforeCall'],
            token: { plaintext: 'test-token' },
          },
        }),
      )
      const controller = new AbortController()
      vi.spyOn(AbortSignal, 'timeout').mockReturnValue(controller.signal)
      let release!: (value: string) => void
      let entered!: () => void
      const secret = new Promise<string>((resolve) => {
        release = resolve
      })
      const reached = new Promise<void>((resolve) => {
        entered = resolve
      })
      vi.spyOn(checks, 'resolveCredential').mockImplementation(() => {
        entered()
        return secret
      })
      const outbound = vi.spyOn(globalThis, 'fetch')
      const evaluation = checks.evaluate(
        checks.create({ hook: 'tool.beforeCall', upstream: 'jobs', tool: 'run', metadata: {} }),
      )
      await reached
      const count = outbound.mock.calls.length
      controller.abort(new Error('PRIVATE-TIMEOUT'))
      const result = await evaluation
      expect(result.approved).toBe(false)
      expect(result.reasons.join(' ')).toContain('check (timeout)')
      expect(JSON.stringify(result)).not.toContain('PRIVATE-TIMEOUT')
      release('LATE-SECRET')
      await new Promise<void>((yes) => setImmediate(yes))
      expect(outbound).toHaveBeenCalledTimes(count)
    },
  )
})
