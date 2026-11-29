import { describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createServer, structured, text, tokens, ClientSession } from '@atg/nlip-sdk'
import { toolName, hash, internalTools } from './registry.js'
import { MAX_HISTORY_BYTES, Transcript } from './transcript.js'
import {
  MAX_RESPONSE_BYTES,
  MAX_RESULT_BYTES,
  SecurityChecks,
  type CheckRequest,
} from './security.js'
import { parseAccess, parseSend, parseOpen, parseInvoke } from './negotiation.js'
import {
  cleanup,
  listen,
  configuration,
  upstream,
  operationService as service,
  detail,
  authority,
  type Envelope,
} from './gateway-test-helpers.js'

const open = (extension = 'resource', args: Record<string, unknown> = { gpus: 2 }) => ({
  name: 'atg_open_session',
  arguments: { extension, upstream: 'jobs', tool: 'run', arguments: args },
})
const invoke = (
  sessionId: string,
  args: Record<string, unknown> = { gpus: 2 },
  extension = 'resource',
) => ({
  name: 'atg_invoke',
  arguments: {
    tool: toolName('jobs', 'run'),
    arguments: args,
    sessions: { [extension]: sessionId },
  },
})

describe('stateless invocation and explicit negotiation through MCP', () => {
  it.each(['http', 'nlip'] as const)(
    'negotiates over %s without execution, then authorizes one fresh invocation',
    async (transport) => {
      const target = await upstream()
      const peer = await authority(transport)
      const guard = await service({
        ...configuration({ resource: peer.extension }),
        upstreams: { jobs: { transport: 'http', url: target.url } },
      })
      expect((await guard.client.listTools()).tools.map((tool) => tool.name)).toEqual([
        ...internalTools.map((tool) => tool.name),
        toolName('jobs', 'run'),
      ])
      const denied = await guard.client.callTool({
        name: toolName('jobs', 'run'),
        arguments: { gpus: 2 },
      })
      expect(denied.isError).toBe(true)
      expect(detail(denied)).toMatchObject({ outcome: 'not_executed' })
      expect(JSON.stringify(denied)).not.toMatch(/callId|capability|sessionId/)
      expect(guard.registry.sessions()).toEqual([])
      const args = { gpus: 2 }
      const opening = guard.client.callTool(open('resource', args))
      const opened = detail(await opening)
      args.gpus = 99
      expect(opened.state).toBe('awaiting_user')
      expect(opened.sessionId).toMatch(/^[a-f0-9]{64}$/)
      expect(opened.id).not.toBe(opened.sessionId)
      expect(target.executions()).toBe(0)
      expect(JSON.stringify(guard.registry.sessions())).not.toMatch(
        /sessionId|private-host|history|gpus|Evidence required [a-f0-9]{64}/,
      )
      expect(JSON.stringify(opened.history)).not.toContain(opened.sessionId)
      const ready = detail(
        await guard.client.callTool({
          name: 'atg_send',
          arguments: { sessionId: opened.sessionId, message: 'Operator evidence' },
        }),
      )
      expect(ready.state).toBe('approved')
      expect(target.executions()).toBe(0)
      const turns = peer.requests.length
      const status = await guard.client.callTool({
        name: 'atg_session_status',
        arguments: { sessionId: opened.sessionId },
      })
      expect(detail(status).state).toBe('approved')
      expect(peer.requests).toHaveLength(turns)
      expect(
        detail(
          await guard.client.callTool({
            name: 'atg_session_status',
            arguments: { sessionId: '0'.repeat(64) },
          }),
        ).outcome,
      ).toBe('not_executed')
      expect(ready.invoke).toEqual({
        tool: 'atg_invoke',
        arguments: {
          tool: toolName('jobs', 'run'),
          arguments: { gpus: 2 },
          sessions: { resource: opened.sessionId },
          operation_id: expect.stringMatching(/^[a-f0-9]{64}$/),
        },
      })
      const result = await guard.client.callTool({
        name: ready.invoke!.tool,
        arguments: ready.invoke!.arguments,
      })
      expect(result.isError).not.toBe(true)
      expect(result.structuredContent).toEqual({ unchanged: true })
      expect(target.argumentsSeen).toEqual([{ gpus: 2 }])
      const checks = peer.requests.filter((request) => request.kind !== 'security.close')
      expect(
        checks.every((entry) => entry.request.version === 2 && entry.request.arguments?.gpus === 2),
      ).toBe(true)
      const negotiation = checks.filter((entry) => entry.session?.intent === 'negotiate')
      expect(new Set(negotiation.map((entry) => entry.request.requestId)).size).toBe(1)
      expect(new Set(checks.map((entry) => entry.request.subjectHash)).size).toBe(1)
      expect(checks.at(-1)!.request.requestId).not.toBe(negotiation[0]!.request.requestId)
      expect((await guard.client.callTool(invoke(opened.sessionId))).isError).toBe(true)
      expect(
        detail(
          await guard.client.callTool({
            name: 'atg_session_status',
            arguments: { sessionId: opened.sessionId },
          }),
        ).state,
      ).toBe('attempted')
      expect(target.executions()).toBe(1)
    },
  )
  it('combines independent grants and blocks reuse concurrently', async () => {
    const target = await upstream()
    const a = await authority('nlip', false)
    const b = await authority('http', false)
    const guard = await service({
      ...configuration({ a: a.extension, b: b.extension }),
      upstreams: { jobs: { transport: 'http', url: target.url } },
    })
    const first = detail(await guard.client.callTool(open('a')))
    const second = detail(await guard.client.callTool(open('b')))
    const input = {
      name: 'atg_invoke',
      arguments: {
        tool: toolName('jobs', 'run'),
        arguments: { gpus: 2 },
        sessions: { a: first.sessionId, b: second.sessionId },
      },
    }
    const results = await Promise.all([guard.client.callTool(input), guard.client.callTool(input)])
    expect(results.filter((result) => !result.isError)).toHaveLength(1)
    expect(target.executions()).toBe(1)
    expect(a.consumed.size).toBe(1)
    expect(b.consumed.size).toBe(1)
  })
  it('does not undo an attempted grant when another extension denies', async () => {
    const target = await upstream()
    const a = await authority('nlip', false)
    const b = await listen(() => Response.json({ reason: 'Independent denial' }, { status: 403 }))
    const guard = await service({
      ...configuration({
        a: a.extension,
        b: { transport: 'http', endpoint: b.url, hooks: ['tool.beforeCall'] },
      }),
      upstreams: { jobs: { transport: 'http', url: target.url } },
    })
    const session = detail(await guard.client.callTool(open('a')))
    const result = await guard.client.callTool(invoke(session.sessionId, { gpus: 2 }, 'a'))
    expect(result.isError).toBe(true)
    expect(detail(result).outcome).toBe('not_executed')
    expect(a.consumed.has(session.sessionId)).toBe(true)
    expect(guard.registry.sessions()[0]!.state).toBe('attempted')
    expect(target.executions()).toBe(0)
  })
  it('validates all supplied sessions before claiming any of them', async () => {
    const target = await upstream()
    const peer = await authority('http', false)
    const guard = await service({
      ...configuration({ resource: peer.extension, other: peer.extension }),
      upstreams: {
        jobs: { transport: 'http', url: target.url },
        second: { transport: 'http', url: target.url },
      },
    })
    const opened = detail(await guard.client.callTool(open()))
    for (const input of [
      invoke(opened.sessionId, { gpus: 3 }),
      invoke(opened.sessionId, { gpus: 2 }, 'other'),
      invoke(opened.sessionId, { gpus: 2 }, 'unknown'),
      {
        name: 'atg_invoke',
        arguments: {
          tool: toolName('second', 'run'),
          arguments: { gpus: 2 },
          sessions: { resource: opened.sessionId },
        },
      },
      {
        name: 'atg_invoke',
        arguments: {
          tool: 'unknown',
          arguments: { gpus: 2 },
          sessions: { resource: opened.sessionId },
        },
      },
      {
        name: 'atg_invoke',
        arguments: {
          tool: toolName('jobs', 'run'),
          arguments: { gpus: 2 },
          sessions: { resource: opened.sessionId, other: '0'.repeat(64) },
        },
      },
      {
        name: 'atg_invoke',
        arguments: {
          tool: toolName('jobs', 'run'),
          arguments: { gpus: 2 },
          sessions: { resource: opened.sessionId, other: opened.sessionId },
        },
      },
    ]) {
      expect((await guard.client.callTool(input)).isError).toBe(true)
      expect(guard.registry.sessions()[0]!.state).toBe('approved')
    }
    expect(peer.consumed.size).toBe(0)
    expect(target.executions()).toBe(0)
  })
  it('ordinary approved calls execute independently and preserve structured output', async () => {
    const target = await upstream()
    const checks: CheckRequest[] = []
    const endpoint = await listen(async (request) => {
      checks.push((await request.json()) as CheckRequest)
      return new Response(null, { status: 200 })
    })
    const guard = await service({
      ...configuration({
        allow: { transport: 'http', endpoint: endpoint.url, hooks: ['tool.beforeCall'] },
      }),
      upstreams: { jobs: { transport: 'http', url: target.url } },
    })
    for (let index = 0; index < 2; index++)
      expect(
        (await guard.client.callTool({ name: toolName('jobs', 'run'), arguments: { gpus: 2 } }))
          .structuredContent,
      ).toEqual({ unchanged: true })
    expect(target.executions()).toBe(2)
    expect(guard.registry.sessions()).toEqual([])
    expect(checks[0]!.requestId).not.toBe(checks[1]!.requestId)
  })
  it('after-call denial withholds output and receipts from MCP without a resume path', async () => {
    const target = await upstream()
    let allow = false
    const endpoint = await listen(() =>
      allow
        ? new Response(null, { status: 200 })
        : Response.json({ reason: 'withheld-private-output' }, { status: 403 }),
    )
    const peer = await authority('nlip', false)
    const guard = await service({
      ...configuration({
        resource: peer.extension,
        after: { transport: 'http', endpoint: endpoint.url, hooks: ['tool.afterCall'] },
      }),
      upstreams: { jobs: { transport: 'http', url: target.url } },
    })
    const session = detail(await guard.client.callTool(open()))
    const denied = await guard.client.callTool(invoke(session.sessionId))
    expect(detail(denied).outcome).toBe('executed_result_withheld')
    expect(
      JSON.stringify([
        denied,
        guard.registry.sessions(),
        guard.store
          .events()
          .map((event) => ({ ...event, detail: { ...event.detail, mcp: undefined } })),
        guard.registry.sessionStatus({ sessionId: session.sessionId }),
      ]),
    ).not.toMatch(/withheld-private-output|private-host/)
    const inspection = guard.store.events().find((event) => event.kind === 'tool_call')?.detail.mcp
    expect(inspection.upstreamResult.value.content[0].text).toBe('withheld-private-output')
    expect(inspection.deliveredResult.status).toBe('unavailable')
    expect(JSON.stringify(guard.store.events())).not.toContain('private-host')
    expect(denied._meta).toBeUndefined()
    expect(target.executions()).toBe(1)
    allow = true
    for (const name of ['atg_resume_call', 'atg_submit_context', 'atg_call_status'])
      expect((await guard.client.callTool({ name, arguments: {} })).isError).toBe(true)
    expect((await guard.client.callTool(invoke(session.sessionId))).isError).toBe(true)
    expect(target.executions()).toBe(1)
  })
  it('reports unknown execution and never retries an upstream transport failure', async () => {
    const target = await upstream()
    const peer = await authority('http', false)
    const guard = await service({
      ...configuration({ resource: peer.extension }),
      upstreams: { jobs: { transport: 'http', url: target.url } },
    })
    const session = detail(await guard.client.callTool(open()))
    const upstreamClient = guard.registry.clients.get('jobs')!
    const actualCall = upstreamClient.callTool.bind(upstreamClient)
    vi.spyOn(upstreamClient, 'callTool').mockImplementation(async (...args) => {
      await actualCall(...args)
      throw new Error('PRIVATE-NETWORK-ERROR')
    })
    const failed = await guard.client.callTool(invoke(session.sessionId))
    expect(detail(failed).outcome).toBe('execution_unknown')
    expect(JSON.stringify(failed)).not.toContain('PRIVATE-NETWORK-ERROR')
    expect((await guard.client.callTool(invoke(session.sessionId))).isError).toBe(true)
    expect(target.executions()).toBe(1)
  })
  it('discards oversized results after execution', async () => {
    const target = await upstream({
      content: [{ type: 'text', text: 'x'.repeat(MAX_RESULT_BYTES + 1) }],
    })
    const guard = await service({
      ...configuration(),
      upstreams: { jobs: { transport: 'http', url: target.url } },
    })
    const result = await guard.client.callTool({ name: toolName('jobs', 'run') })
    expect(detail(result).outcome).toBe('executed_result_withheld')
    expect(target.executions()).toBe(1)
    expect(guard.registry.sessions()).toEqual([])
  })
})

describe('request-local freshness, session lifecycle and limits', () => {
  it.each(['tool.beforeCall', 'tool.afterCall'] as const)(
    'rejects metadata changed during asynchronous %s checks',
    async (hook) => {
      const target = await upstream()
      let entered!: () => void
      let release!: () => void
      const started = new Promise<void>((yes) => {
        entered = yes
      })
      const waiting = new Promise<void>((yes) => {
        release = yes
      })
      const endpoint = await listen(async () => {
        entered()
        await waiting
        return new Response(null, { status: 200 })
      })
      const guard = await service({
        ...configuration({ policy: { transport: 'http', endpoint: endpoint.url, hooks: [hook] } }),
        upstreams: { jobs: { transport: 'http', url: target.url } },
      })
      const operation = guard.client.callTool({ name: toolName('jobs', 'run'), arguments: {} })
      await started
      target.changeMetadata()
      await guard.registry.refresh()
      release()
      const result = await operation
      expect(result.isError).toBe(true)
      expect(detail(result).outcome).toBe(
        hook === 'tool.beforeCall' ? 'not_executed' : 'executed_result_withheld',
      )
      expect(JSON.stringify(result)).not.toContain('withheld-private-output')
      expect(target.executions()).toBe(hook === 'tool.beforeCall' ? 0 : 1)
    },
  )
  it('rejects stale metadata before consuming a session', async () => {
    const target = await upstream()
    const peer = await authority('nlip', false)
    const guard = await service({
      ...configuration({ resource: peer.extension }),
      upstreams: { jobs: { transport: 'http', url: target.url } },
    })
    const session = detail(await guard.client.callTool(open()))
    target.changeMetadata()
    expect((await guard.client.callTool(invoke(session.sessionId))).isError).toBe(true)
    expect(peer.consumed.size).toBe(0)
    expect(target.executions()).toBe(0)
  })
  it.each(['policy', 'registration', 'upstream'] as const)(
    'invalidates sessions against changed %s configuration',
    async (change) => {
      const target = await upstream()
      const peer = await authority('http', false)
      const guard = await service({
        ...configuration({ resource: peer.extension }),
        upstreams: { jobs: { transport: 'http', url: target.url } },
      })
      const session = detail(await guard.client.callTool(open()))
      const previous = guard.registry.config
      const changed = {
        ...previous,
        security: {
          ...previous.security,
          extensions: {
            ...previous.security.extensions,
            ...(change === 'policy' ? { other: peer.extension } : {}),
            ...(change === 'registration'
              ? { resource: { ...peer.extension, token: { plaintext: 'changed' } } }
              : {}),
          },
        },
        upstreams: {
          ...previous.upstreams,
          ...(change === 'upstream'
            ? { jobs: { transport: 'http', url: `${target.url}/different` } }
            : {}),
        },
      }
      Object.defineProperty(guard.registry, 'config', { value: changed })
      expect((await guard.client.callTool(invoke(session.sessionId))).isError).toBe(true)
      expect(peer.consumed.size).toBe(0)
      expect(target.executions()).toBe(0)
    },
  )
  it('quarantines metadata and refuses negotiations on uncovered extensions', async () => {
    const target = await upstream()
    const endpoint = await listen(() =>
      Response.json({ reason: 'Untrusted schema' }, { status: 403 }),
    )
    const guard = await service({
      ...configuration({
        metadata: { transport: 'http', endpoint: endpoint.url, hooks: ['tool.metadata'] },
      }),
      upstreams: {
        jobs: { transport: 'http', url: target.url },
        offline: { transport: 'http', url: 'http://127.0.0.1:1/mcp' },
      },
    })
    expect((await guard.client.listTools()).tools.map((tool) => tool.name)).toEqual(
      internalTools.map((tool) => tool.name),
    )
    expect((await guard.client.callTool(open('metadata'))).isError).toBe(true)
    const denial = await guard.client.callTool({ name: toolName('jobs', 'run') })
    expect(denial.isError).toBe(true)
    expect(JSON.stringify(denial)).not.toContain('Untrusted schema')
    expect(guard.store.tools()[0]!.review.reasons.join(' ')).toContain('Untrusted schema')
    expect(guard.registry.sessions()).toEqual([])
    expect(target.executions()).toBe(0)
    expect(guard.store.reports()).toContainEqual(
      expect.objectContaining({ server: 'offline', status: 'failed' }),
    )
  })
  it('close and expiry disable credentials without extending the absolute deadline', async () => {
    const target = await upstream()
    const peer = await authority('http', false)
    const guard = await service({
      ...configuration({ resource: peer.extension }),
      upstreams: { jobs: { transport: 'http', url: target.url } },
    })
    const first = detail(await guard.client.callTool(open()))
    const closed = detail(
      await guard.client.callTool({
        name: 'atg_close_session',
        arguments: { sessionId: first.sessionId },
      }),
    )
    expect(closed.state).toBe('closed')
    expect((await guard.client.callTool(invoke(first.sessionId))).isError).toBe(true)
    expect(
      detail(
        await guard.client.callTool({
          name: 'atg_close_session',
          arguments: { sessionId: first.sessionId },
        }),
      ).state,
    ).toBe('closed')
    const second = detail(await guard.client.callTool(open()))
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 16 * 60 * 1000)
    expect(detail(guard.registry.sessionStatus({ sessionId: second.sessionId })).state).toBe(
      'expired',
    )
    expect((await guard.client.callTool(invoke(second.sessionId))).isError).toBe(true)
    clock.mockRestore()
    expect(detail(guard.registry.sessionStatus({ sessionId: second.sessionId })).state).toBe(
      'expired',
    )
    expect(target.executions()).toBe(0)
  })
  it('close racing an in-flight approval cannot restore the credential', async () => {
    const target = await upstream()
    let entered!: () => void
    let release!: () => void
    let credential = ''
    const started = new Promise<void>((yes) => {
      entered = yes
    })
    const waiting = new Promise<void>((yes) => {
      release = yes
    })
    const endpoint = await listen(async (request) => {
      const body = (await request.json()) as Envelope
      if (body.kind === 'security.close') return Response.json({ kind: 'security.closed' })
      credential = body.session!.id
      entered()
      await waiting
      return Response.json({
        kind: 'security.decision',
        requestId: body.request.requestId,
        subjectHash: body.request.subjectHash,
        decision: 'approve',
        reason: '',
        data: {
          kind: 'negotiation.grant',
          sessionId: credential,
          subjectHash: body.request.subjectHash,
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
        },
      })
    })
    const guard = await service({
      ...configuration({
        resource: { transport: 'http', endpoint: endpoint.url, hooks: ['tool.beforeCall'] },
      }),
      upstreams: { jobs: { transport: 'http', url: target.url } },
    })
    const opening = guard.client.callTool(open())
    await started
    expect(detail(await guard.registry.closeSession({ sessionId: credential })).state).toBe(
      'closed',
    )
    release()
    expect(detail(await opening).state).toBe('closed')
    expect((await guard.client.callTool(invoke(credential))).isError).toBe(true)
    expect(target.executions()).toBe(0)
  })
  it('a lost invoke approval response leaves the local credential attempted', async () => {
    const target = await upstream()
    const peer = await authority('http', false)
    const endpoint = await listen(async (request) => {
      const body = (await request.clone().json()) as Envelope
      const response = await fetch(peer.url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      })
      if (body.session?.intent === 'invoke')
        return new Response('PRIVATE-LOST-RESPONSE', { status: 503 })
      return response
    })
    const guard = await service({
      ...configuration({ resource: { ...peer.extension, endpoint: endpoint.url } }),
      upstreams: { jobs: { transport: 'http', url: target.url } },
    })
    const session = detail(await guard.client.callTool(open()))
    expect((await guard.client.callTool(invoke(session.sessionId))).isError).toBe(true)
    expect(peer.consumed.has(session.sessionId)).toBe(true)
    expect(guard.registry.sessions()[0]!.state).toBe('attempted')
    expect((await guard.client.callTool(invoke(session.sessionId))).isError).toBe(true)
    expect(target.executions()).toBe(0)
  })
  it('restart invalidates credentials, and SDK identities are not gateway credentials', async () => {
    const target = await upstream()
    const peer = await authority('nlip', false)
    const config = {
      ...configuration({ resource: peer.extension }),
      upstreams: { jobs: { transport: 'http' as const, url: target.url } },
    }
    const guard = await service(config)
    const session = detail(await guard.client.callTool(open()))
    expect([...peer.nlip.sessions.keys()]).not.toContain(session.sessionId)
    await guard.registry.close()
    const restarted = await service(config)
    expect((await restarted.client.callTool(invoke(session.sessionId))).isError).toBe(true)
    expect(target.executions()).toBe(0)
  })
  it('bounds live sessions and aggregate retained operation data', async () => {
    const target = await upstream()
    const peer = await authority('http', false)
    const config = {
      ...configuration({ resource: peer.extension }),
      upstreams: { jobs: { transport: 'http' as const, url: target.url } },
    }
    const guard = await service(config)
    for (let index = 0; index < 64; index++)
      expect(detail(await guard.registry.openSession(open().arguments)).state).toBe('approved')
    expect((await guard.registry.openSession(open().arguments)).isError).toBe(true)
    expect(guard.registry.sessions()).toHaveLength(64)
    const aggregate = await service(config)
    let rejected = false
    for (let index = 0; index < 64; index++) {
      if (
        (
          await aggregate.registry.openSession(
            open('resource', { payload: 'x'.repeat(100 * 1024) }).arguments,
          )
        ).isError
      ) {
        rejected = true
        break
      }
    }
    expect(rejected).toBe(true)
    expect(aggregate.registry.sessions().length).toBeLessThan(64)
    expect(target.executions()).toBe(0)
  })
  it('bounds context and message counts while allowing unrelated sessions to proceed', async () => {
    const target = await upstream()
    let release!: () => void
    let entered!: () => void
    const waiting = new Promise<void>((yes) => {
      release = yes
    })
    const started = new Promise<void>((yes) => {
      entered = yes
    })
    const endpoint = await listen(async (request) => {
      const body = (await request.json()) as Envelope
      if (body.message === 'hold') {
        entered()
        await waiting
      }
      return Response.json({ reason: 'Evidence required' }, { status: 403 })
    })
    const guard = await service({
      ...configuration({
        resource: { transport: 'http', endpoint: endpoint.url, hooks: ['tool.beforeCall'] },
      }),
      upstreams: { jobs: { transport: 'http', url: target.url } },
    })
    const first = detail(await guard.client.callTool(open()))
    const second = detail(await guard.client.callTool(open()))
    const pending = guard.registry.sendSession({ sessionId: first.sessionId, message: 'hold' })
    await started
    expect(
      (await guard.registry.sendSession({ sessionId: first.sessionId, message: 'race' })).isError,
    ).toBe(true)
    expect(
      detail(await guard.registry.sendSession({ sessionId: second.sessionId, message: 'other' }))
        .state,
    ).toBe('awaiting_user')
    release()
    await pending
    for (let index = 0; index < 31; index++)
      expect(
        detail(
          await guard.registry.sendSession({
            sessionId: first.sessionId,
            message: `message ${index}`,
          }),
        ).state,
      ).toBe('awaiting_user')
    expect(
      (await guard.registry.sendSession({ sessionId: first.sessionId, message: 'too many' }))
        .isError,
    ).toBe(true)
    expect(
      (await guard.registry.sendSession({ sessionId: second.sessionId, message: '🛡'.repeat(1100) }))
        .isError,
    ).toBe(true)
    for (let index = 0; index < 7; index++)
      expect(
        detail(
          await guard.registry.sendSession({
            sessionId: second.sessionId,
            message: 'x'.repeat(4096),
          }),
        ).state,
      ).toBe('awaiting_user')
    expect(
      (await guard.registry.sendSession({ sessionId: second.sessionId, message: 'x'.repeat(4096) }))
        .isError,
    ).toBe(true)
    expect(target.executions()).toBe(0)
  })
})

describe('one-shot security boundary and safe diagnostics', () => {
  it('does not call a gateway model on denial, including configured and missing model cases', async () => {
    const target = await upstream()
    let modelCalls = 0
    const llm = await listen(() => {
      modelCalls++
      return Response.json({ choices: [{ message: { content: 'approve' } }] })
    })
    const peer = await authority()
    for (const configured of [false, true]) {
      const guard = await service({
        ...configuration(),
        upstreams: { jobs: { transport: 'http', url: target.url } },
        security: {
          builtin: { 'system-one': { enabled: false } },
          extensions: { resource: peer.extension },
          ...(configured
            ? { llm: { endpoint: llm.url, model: 'unused', key: { plaintext: 'model-secret' } } }
            : {}),
        },
      })
      const denied = await guard.client.callTool({ name: toolName('jobs', 'run') })
      expect(denied.isError).toBe(true)
    }
    expect(peer.requests).toHaveLength(2)
    expect(modelCalls).toBe(0)
    expect(target.executions()).toBe(0)
  })
  it.each([200, 201, 202, 204, 302, 403, 500])(
    'requires exactly HTTP 200, received %i',
    async (status) => {
      const endpoint = await listen(
        () =>
          new Response(status === 204 ? null : JSON.stringify({ reason: 'Denied' }), {
            status,
            headers: status === 302 ? { Location: 'http://127.0.0.1:1' } : {},
          }),
      )
      const checks = new SecurityChecks(
        configuration({
          policy: { transport: 'http', endpoint: endpoint.url, hooks: ['tool.beforeCall'] },
        }),
      )
      expect(
        (
          await checks.evaluate(
            checks.create({ hook: 'tool.beforeCall', upstream: 'jobs', tool: 'run', metadata: {} }),
          )
        ).approved,
      ).toBe(status === 200)
    },
  )
  it.each([
    'missing-decision',
    'wrong-id',
    'wrong-hash',
    'text',
    'unknown-decision',
    'extra-field',
    '201',
    '500',
  ] as const)('rejects malformed or uncorrelated NLIP %s', async (mode) => {
    const peer = createServer({
      identity: 'malformed',
      handle: (message) => {
        const { request } = message.content as unknown as { request: CheckRequest }
        return mode === 'text'
          ? text('approve')
          : structured({
              kind: 'security.decision',
              requestId: mode === 'wrong-id' ? 'wrong' : request.requestId,
              subjectHash: mode === 'wrong-hash' ? 'wrong' : request.subjectHash,
              ...(mode === 'missing-decision'
                ? {}
                : { decision: mode === 'unknown-decision' ? 'allow' : 'approve' }),
              reason: '',
              ...(mode === 'extra-field' ? { extra: true } : {}),
            })
      },
    })
    const endpoint = await listen(async (request) => {
      const result = await peer.app.fetch(request)
      return mode === '201' || mode === '500'
        ? new Response(await result.text(), { status: Number(mode) })
        : result
    })
    const checks = new SecurityChecks(
      configuration({
        policy: { transport: 'nlip', endpoint: endpoint.url, hooks: ['tool.beforeCall'] },
      }),
    )
    expect(
      (
        await checks.evaluate(
          checks.create({ hook: 'tool.beforeCall', upstream: 'jobs', tool: 'run', metadata: {} }),
        )
      ).approved,
    ).toBe(false)
  })
  it('fails closed for oversized, malformed, timeout and mismatched scope communication', async () => {
    let mode = 'large'
    let count = 0
    const endpoint = await listen(async () => {
      count++
      if (mode === 'timeout') await new Promise((yes) => setTimeout(yes, 20))
      return new Response(mode === 'large' ? 'x'.repeat(MAX_RESPONSE_BYTES + 1) : 'not json', {
        status: mode === 'large' ? 200 : 403,
      })
    })
    const checks = new SecurityChecks(
      configuration({
        policy: {
          transport: 'http',
          endpoint: endpoint.url,
          hooks: ['tool.afterCall'],
          toolScope: { mode: 'selected', tools: [{ upstream: 'jobs', tool: 'run' }] },
        },
      }),
    )
    expect(
      (
        await checks.evaluate(
          checks.create({ hook: 'tool.afterCall', upstream: 'other', tool: 'run', metadata: {} }),
        )
      ).approved,
    ).toBe(true)
    expect(count).toBe(0)
    for (mode of ['large', 'malformed'])
      expect(
        (
          await checks.evaluate(
            checks.create({ hook: 'tool.afterCall', upstream: 'jobs', tool: 'run', metadata: {} }),
          )
        ).approved,
      ).toBe(false)
    mode = 'timeout'
    const actual = AbortSignal.timeout.bind(AbortSignal)
    vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => actual(5))
    expect(
      (
        await checks.evaluate(
          checks.create({ hook: 'tool.afterCall', upstream: 'jobs', tool: 'run', metadata: {} }),
        )
      ).approved,
    ).toBe(false)
  })
  it('redacts credentials and SDK conversation tokens before transcript retention', async () => {
    const secrets = new Set<string>(['extension-secret'])
    const peer = createServer({
      identity: 'echo',
      handle: (message, session) => {
        const body = message.content as unknown as Envelope
        secrets.add(session.id)
        for (const token of tokens(message)) secrets.add(String(token.content))
        return structured({
          kind: 'security.decision',
          requestId: body.request.requestId,
          subjectHash: body.request.subjectHash,
          decision: 'deny',
          reason: `${[...secrets].join(' ')} ${body.session?.id}`,
        })
      },
    })
    const endpoint = await listen(peer.app.fetch)
    const checks = new SecurityChecks(
      configuration({
        policy: {
          transport: 'nlip',
          endpoint: endpoint.url,
          hooks: ['tool.beforeCall'],
          token: { plaintext: 'extension-secret' },
        },
      }),
    )
    const transcript = new Transcript()
    const check = checks.create({
      hook: 'tool.beforeCall',
      upstream: 'jobs',
      tool: 'run',
      metadata: {},
    })
    const credential = 'a'.repeat(64)
    const result = await checks.evaluate(
      check,
      [],
      undefined,
      (entry) => transcript.append(entry),
      { policy: { id: credential, intent: 'negotiate' } },
    )
    const encoded = JSON.stringify([result, transcript.snapshot('public-id')])
    for (const secret of [...secrets, credential]) expect(encoded).not.toContain(secret)
    expect(encoded).toContain('[redacted]')
    expect(
      Buffer.byteLength(JSON.stringify(transcript.snapshot('id').entries)),
    ).toBeLessThanOrEqual(MAX_HISTORY_BYTES)
    expect(
      (
        await checks.evaluate(check, [], undefined, () => {
          throw new Error('Recorder failure')
        })
      ).approved,
    ).toBe(false)
  })
})

describe('boundary parsers and upstream protocol compatibility', () => {
  it('uses exact keys, credential format and UTF-8 message limits', () => {
    const sessionId = 'a'.repeat(64)
    expect(parseAccess({ sessionId })).toEqual({ sessionId })
    for (const input of [
      { sessionId, extra: true },
      { sessionId: 'a'.repeat(63) },
      { callId: sessionId },
    ])
      expect(() => parseAccess(input)).toThrow()
    for (const message of ['', ' ', '🛡'.repeat(1100)])
      expect(() => parseSend({ sessionId, message })).toThrow()
    expect(() => parseOpen({ ...open().arguments, unexpected: true })).toThrow()
    expect(() =>
      parseInvoke({ tool: 'run', arguments: {}, sessions: { policy: sessionId }, extra: true }),
    ).toThrow()
  })
  it('paginates stdio tools, isolates inherited credentials and preserves namespace stability', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'upstream-state-'))
    cleanup.push(() => rmSync(directory, { recursive: true, force: true }))
    const stateFile = join(directory, 'state')
    writeFileSync(stateFile, '')
    vi.stubEnv('GATE_PROVIDER_TEST_SECRET', 'do-not-inherit')
    const guard = await service({
      ...configuration(),
      upstreams: {
        fixture: {
          transport: 'stdio',
          command: process.execPath,
          args: [resolve('tests/fixtures/mcp.mjs')],
          env: { FIXTURE_STATE: { plaintext: stateFile } },
        },
      },
    })
    expect((await guard.client.listTools()).tools).toHaveLength(internalTools.length + 7)
    expect(guard.store.tools()).toHaveLength(7)
    expect(
      (await guard.client.callTool({ name: toolName('fixture', 'add'), arguments: { a: 3, b: 4 } }))
        .content,
    ).toEqual([{ type: 'text', text: '7' }])
    expect(
      (await guard.client.callTool({ name: toolName('fixture', 'environment') })).content,
    ).toEqual([{ type: 'text', text: 'isolated' }])
    expect(toolName('alpha', 'a.b')).not.toBe(toolName('alpha', 'a_b'))
    expect(toolName('alpha', 'add')).not.toBe(toolName('beta', 'add'))
    expect(toolName('a'.repeat(48), 'long'.repeat(100)).length).toBeLessThanOrEqual(64)
    expect(hash({ b: 1, a: 2 })).toBe(hash({ a: 2, b: 1 }))
    await expect(guard.nlip.exchange(text('list tools'))).rejects.toThrow()
    const legacyMcp = {
      ...text('adapter'),
      submessages: [
        {
          format: 'structured' as const,
          subformat: 'json',
          label: 'mcp.request',
          content: { id: 'request', server: 'fixture', method: 'tools/list', params: {} },
        },
      ],
    }
    await expect(guard.nlip.exchange(legacyMcp)).rejects.toThrow()
    const valid = structured({
      version: 1,
      requestId: 'request',
      kind: 'tools.list',
      upstream: 'fixture',
    })
    expect((await guard.nlip.exchange(valid)).content).toMatchObject({
      version: 1,
      requestId: 'request',
      kind: 'tools.catalog',
      ok: true,
    })
    await expect(
      guard.nlip.exchange({
        ...valid,
        submessages: [
          { format: 'structured', subformat: 'json', label: 'extra', content: { ok: true } },
        ],
      }),
    ).rejects.toThrow()
    const caller = new ClientSession(guard.url)
    await expect(
      caller.send(
        structured({ kind: 'security.context', sessionId: 'a'.repeat(64), message: 'legacy' }),
      ),
    ).rejects.toThrow()
    await expect(
      caller.send(structured({ kind: 'security.status', sessionId: 'a'.repeat(64) })),
    ).rejects.toThrow()
    await expect(
      guard.nlip.exchange(
        structured({
          version: 1,
          requestId: 'ambiguity',
          kind: 'tools.invoke',
          upstream: 'fixture',
          tool: 'add',
          arguments: { a: 1, b: 2 },
          _meta: {},
        }),
      ),
    ).rejects.toThrow()
  })
})
