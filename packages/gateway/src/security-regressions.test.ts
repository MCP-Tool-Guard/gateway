import { describe, expect, it, vi } from 'vitest'
import { createServer, structured } from '@atg/nlip-sdk'
import * as secrets from './secrets.js'
import { SecurityChecks, type CheckRequest } from './security.js'
import {
  configuration,
  detail,
  listen,
  operationService as service,
  upstream,
} from './gateway-test-helpers.js'

describe('credential and transport regressions after stateless migration', () => {
  it('does not resolve unrelated or disabled credentials to record negotiation history', async () => {
    const provider = await listen(() =>
      Response.json({ reason: 'Review required' }, { status: 403 }),
    )
    const resolve = vi
      .spyOn(secrets, 'resolveSecret')
      .mockRejectedValue(new Error('Unused credential'))
    const config = configuration({
      active: { transport: 'http', endpoint: provider.url, hooks: ['tool.beforeCall'] },
      unused: {
        transport: 'http',
        endpoint: provider.url,
        hooks: ['tool.beforeCall'],
        toolScope: { mode: 'selected', tools: [] },
        token: { keychain: 'unused-extension' },
      },
    })
    const checks = new SecurityChecks({
      ...config,
      upstreams: {
        disabled: {
          transport: 'stdio',
          command: 'node',
          disabled: true,
          env: { SECRET: { keychain: 'disabled-upstream' } },
        },
      },
      security: {
        ...config.security,
        llm: { endpoint: provider.url, model: 'unused', key: { keychain: 'unused-model' } },
      },
    })
    const history: unknown[] = []
    const verdict = await checks.evaluate(
      checks.create({
        hook: 'tool.beforeCall',
        upstream: 'jobs',
        tool: 'run',
        metadata: {},
        arguments: {},
      }),
      [],
      undefined,
      (entry) => history.push(entry),
      { active: { id: 'a'.repeat(64), intent: 'negotiate' } },
    )
    expect(verdict.approved).toBe(false)
    expect(history.length).toBeGreaterThan(0)
    expect(resolve).not.toHaveBeenCalled()
  })

  it('redacts an upstream keychain credential from session reasons and history', async () => {
    const secret = 'resolved-active-upstream-secret'
    vi.spyOn(secrets, 'resolveSecret').mockImplementation(async (ref) =>
      'plaintext' in ref ? ref.plaintext : secret,
    )
    const target = await upstream()
    const provider = await listen(() =>
      Response.json({ reason: `Review required ${secret}` }, { status: 403 }),
    )
    const guard = await service({
      ...configuration({
        policy: { transport: 'http', endpoint: provider.url, hooks: ['tool.beforeCall'] },
      }),
      upstreams: {
        jobs: { transport: 'http', url: target.url, token: { keychain: 'active-upstream' } },
      },
    })
    const session = detail(
      await guard.registry.openSession({
        extension: 'policy',
        upstream: 'jobs',
        tool: 'run',
        arguments: {},
      }),
    )
    expect(session.state).toBe('awaiting_user')
    for (const value of [session, guard.registry.sessions(), guard.store.events()]) {
      expect(JSON.stringify(value)).not.toContain(secret)
    }
    expect(JSON.stringify(session.history)).toContain('[redacted]')
    expect(target.executions()).toBe(0)
  })

  it('reports an aborted NLIP exchange safely without sending an outbound check', async () => {
    let requests = 0
    const peer = createServer({
      identity: 'abort-regression',
      handle: (message) => {
        requests++
        const { request } = message.content as unknown as { request: CheckRequest }
        return structured({
          kind: 'security.decision',
          requestId: request.requestId,
          subjectHash: request.subjectHash,
          decision: 'approve',
          reason: '',
        })
      },
    })
    const endpoint = await listen(peer.app.fetch)
    const timeout = AbortSignal.timeout.bind(AbortSignal)
    vi.spyOn(AbortSignal, 'timeout').mockImplementation((milliseconds) =>
      milliseconds === 25000
        ? AbortSignal.abort(new DOMException('UNTRUSTED-TIMEOUT-DETAIL', 'TimeoutError'))
        : timeout(milliseconds),
    )
    const checks = new SecurityChecks(
      configuration({
        policy: { transport: 'nlip', endpoint: endpoint.url, hooks: ['tool.beforeCall'] },
      }),
    )
    const result = await checks.evaluate(
      checks.create({ hook: 'tool.beforeCall', upstream: 'jobs', tool: 'run', metadata: {} }),
    )
    expect(result.approved).toBe(false)
    expect(result.reasons).toEqual([
      'policy: Security check failed closed at se-transport (timeout)',
    ])
    expect(JSON.stringify(result)).not.toContain('UNTRUSTED-TIMEOUT-DETAIL')
    expect(requests).toBe(0)
  })
})
