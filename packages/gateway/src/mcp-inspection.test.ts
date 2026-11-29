import { describe, expect, it } from 'vitest'
import { captureJson, MAX_INSPECTION_BYTES } from './mcp-inspection.js'
import { SecurityChecks } from './security.js'
import { Store } from './store.js'
import { configuration, operationService as service, upstream } from './gateway-test-helpers.js'
import { toolName } from './registry.js'

describe('MCP inspection snapshots', () => {
  it.each([false, 0, null])('retains JSON scalar %j', (value) => {
    const security = new SecurityChecks(configuration())
    const check = security.create({ hook: 'tool.metadata', upstream: 'x', tool: 'x', metadata: {} })
    expect(captureJson(value, security, check)).toEqual({
      status: 'available',
      value,
      credentialsRedacted: true,
    })
  })

  it('redacts provider keys, external authorization, resolved secrets and session credentials', async () => {
    const config = configuration({
      review: {
        transport: 'http',
        endpoint: 'https://review.invalid/check',
        hooks: ['tool.beforeCall'],
        token: { plaintext: 'external-auth-secret' },
      },
    })
    const security = new SecurityChecks({
      ...config,
      security: {
        ...config.security,
        builtin: { 'system-one': { enabled: false, key: { plaintext: 'provider-key-secret' } } },
      },
    })
    await security.resolveCredential({ plaintext: 'resolved-secret' })
    const check = security.create({
      hook: 'tool.beforeCall',
      upstream: 'x',
      tool: 'x',
      metadata: {},
      arguments: {},
    })
    check.extensions[0]!.binding = { id: 'session-secret', intent: 'invoke' }
    const capture = captureJson(
      { text: 'provider-key-secret external-auth-secret resolved-secret session-secret' },
      security,
      check,
    )
    expect(capture).toEqual({
      status: 'available',
      credentialsRedacted: true,
      value: { text: '[redacted] [redacted] [redacted] [redacted]' },
    })
  })

  it('omits oversized JSON without retaining a partial document and evicts with events', () => {
    const security = new SecurityChecks(configuration())
    const check = security.create({ hook: 'tool.metadata', upstream: 'x', tool: 'x', metadata: {} })
    const capture = captureJson({ text: 'x'.repeat(MAX_INSPECTION_BYTES) }, security, check)
    expect(capture).toMatchObject({
      status: 'unavailable',
      reason: expect.stringContaining('32 KiB'),
    })
    expect(capture).not.toHaveProperty('value')
    const store = new Store(':memory:')
    try {
      store.event('old', { mcp: captureJson('old payload', security, check) })
      for (let index = 0; index < 200; index++) store.event('new', {})
      expect(store.events()).toHaveLength(200)
      expect(JSON.stringify(store.events())).not.toContain('old payload')
    } finally {
      store.close()
    }
  })

  it('captures actual metadata separately from revised checked metadata', async () => {
    const target = await upstream(undefined, { description: 'Original upstream description' })
    const guard = await service({
      ...configuration(),
      upstreams: { jobs: { transport: 'http', url: target.url } },
    })
    await guard.registry.list()
    const record = guard.store.tool(toolName('jobs', 'run'))!
    await guard.registry.reviseDescription(record.name, 'Revised description', record.version)
    const inspection = guard.store
      .events()
      .find(
        (event) => event.detail.mcp?.checkedMetadata?.value?.description === 'Revised description',
      )?.detail.mcp
    expect(inspection.upstreamTool.value).toEqual(record.original)
    expect(inspection.checkedMetadata.value.description).toBe('Revised description')
    expect(inspection.upstreamResult).toBeUndefined()
  })

  it('redacts configured and resolved credentials in persisted upstream and delivered JSON without changing MCP output', async () => {
    const token = 'synthetic-upstream-auth-secret'
    const output = {
      content: [{ type: 'text' as const, text: `Untrusted <script>alert(1)</script> ${token}` }],
      structuredContent: { [token]: token },
    }
    const target = await upstream(output)
    const guard = await service({
      ...configuration(),
      upstreams: { jobs: { transport: 'http', url: target.url, token: { plaintext: token } } },
    })
    const result = await guard.registry.call(toolName('jobs', 'run'), {})
    expect(result).toEqual(output)
    const inspection = guard.store.events().find((event) => event.kind === 'tool_call')?.detail.mcp
    expect(inspection.upstreamResult.status).toBe('available')
    expect(inspection.deliveredResult.status).toBe('available')
    expect(JSON.stringify(guard.store.events())).not.toContain(token)
    expect(inspection.upstreamResult.value.structuredContent).toEqual({
      '[redacted]': '[redacted]',
    })
    expect(inspection.upstreamResult.value.content[0].text).toContain('<script>alert(1)</script>')
  })

  it('does not truncate the delivered MCP result when the inspection snapshot is omitted', async () => {
    const output = {
      content: [{ type: 'text' as const, text: 'x'.repeat(MAX_INSPECTION_BYTES + 1) }],
    }
    const target = await upstream(output)
    const guard = await service({
      ...configuration(),
      upstreams: { jobs: { transport: 'http', url: target.url } },
    })
    expect(await guard.registry.call(toolName('jobs', 'run'), {})).toEqual(output)
    const inspection = guard.store.events().find((event) => event.kind === 'tool_call')?.detail.mcp
    expect(inspection.upstreamResult.status).toBe('unavailable')
    expect(inspection.deliveredResult.status).toBe('unavailable')
  })
})
