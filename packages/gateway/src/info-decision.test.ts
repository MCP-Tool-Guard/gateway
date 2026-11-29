import { describe, expect, it } from 'vitest'
import { createServer, structured } from '@atg/nlip-sdk'
import {
  configuration,
  detail,
  listen,
  operationService as service,
  upstream,
  type Envelope,
} from './gateway-test-helpers.js'
import { toolName } from './registry.js'

describe('informational security decisions', () => {
  it.each(['http', 'nlip'] as const)(
    'preserves awaiting and approved states through correlated %s info replies',
    async (transport) => {
      let step = 0
      const decide = (body: Envelope) => {
        const request = body.request
        const approve = step++ === 1 || body.session?.intent === 'invoke'
        return {
          kind: 'security.decision',
          requestId: request.requestId,
          subjectHash: request.subjectHash,
          decision: approve ? 'approve' : 'info',
          reason: approve ? 'approved' : 'Useful clarification',
          ...(approve && body.session?.intent === 'negotiate'
            ? {
                data: {
                  kind: 'negotiation.grant',
                  sessionId: body.session.id,
                  subjectHash: request.subjectHash,
                  expiresAt: new Date(Date.now() + 60_000).toISOString(),
                },
              }
            : {}),
        }
      }
      const peer = createServer({
        identity: 'info-peer',
        handle: (message) => structured(decide(message.content as Envelope)),
      })
      const endpoint = await listen(
        transport === 'http'
          ? async (request) => Response.json(decide((await request.json()) as Envelope))
          : peer.app.fetch,
      )
      const target = await upstream({ content: [{ type: 'text', text: 'ok' }] })
      const guard = await service({
        ...configuration({
          custom: { transport, endpoint: endpoint.url, hooks: ['tool.beforeCall'] },
        }),
        upstreams: { jobs: { transport: 'http', url: target.url } },
      })
      const opening = detail(
        await guard.registry.openSession({
          extension: 'custom',
          upstream: 'jobs',
          tool: 'run',
          arguments: {},
          intension: 'Read result',
        }),
      )
      expect(opening.state).toBe('awaiting_user')
      expect(opening.reasons.join()).toContain('Useful clarification')
      expect(target.executions()).toBe(0)
      const approved = detail(
        await guard.registry.sendSession({
          sessionId: opening.sessionId,
          message: 'Please approve',
        }),
      )
      expect(approved.state).toBe('approved')
      const info = detail(
        await guard.registry.sendSession({
          sessionId: opening.sessionId,
          message: 'Clarify status',
        }),
      )
      expect(info.state).toBe('approved')
      expect(info.expiresAt).toBe(approved.expiresAt)
      expect(info.reasons.join()).toContain('Useful clarification')
      expect(target.executions()).toBe(0)
      const invoked = await guard.registry.invoke({
        tool: toolName('jobs', 'run'),
        arguments: {},
        intension: 'Read result',
        sessions: { custom: opening.sessionId },
      })
      expect(invoked.isError).not.toBe(true)
      expect(target.executions()).toBe(1)
      expect(
        guard.store
          .events()
          .some((event) =>
            event.detail.history?.some((entry: { decision?: string }) => entry.decision === 'info'),
          ),
      ).toBe(true)
    },
  )
  it.each(['http', 'nlip'] as const)(
    'rejects uncorrelated or data-bearing %s info replies',
    async (transport) => {
      for (const malformed of ['requestId', 'subjectHash', 'data', 'grant']) {
        const decide = (body: Envelope) => ({
          kind: 'security.decision',
          requestId: body.request.requestId,
          subjectHash: body.request.subjectHash,
          decision: 'info',
          reason: 'Not authorization',
          [malformed]: malformed === 'data' || malformed === 'grant' ? {} : 'uncorrelated',
        })
        const peer = createServer({
          identity: 'invalid-info',
          handle: (message) => structured(decide(message.content as Envelope)),
        })
        const endpoint = await listen(
          transport === 'http'
            ? async (request) => Response.json(decide((await request.json()) as Envelope))
            : peer.app.fetch,
        )
        const target = await upstream()
        const guard = await service({
          ...configuration({
            custom: { transport, endpoint: endpoint.url, hooks: ['tool.beforeCall'] },
          }),
          upstreams: { jobs: { transport: 'http', url: target.url } },
        })
        const result = detail(
          await guard.registry.openSession({
            extension: 'custom',
            upstream: 'jobs',
            tool: 'run',
            arguments: {},
          }),
        )
        expect(result.state).toBe('failed')
        expect(target.executions()).toBe(0)
      }
    },
  )
})
