import { describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  cleanup,
  configuration,
  listen,
  operationService as service,
  upstream,
} from './gateway-test-helpers.js'
import { Registry } from './registry.js'
import { Store } from './store.js'
import { createDashboardHttp } from './dashboard-http.js'
import type { CheckRequest } from './security.js'

async function fixture() {
  const source = await upstream()
  let failed = false
  let deniedHook = ''
  const requests: CheckRequest[] = []
  let intercept: ((body: CheckRequest) => Promise<void>) | undefined
  const policy = await listen(async (request) => {
    const body = (await request.json()) as CheckRequest
    requests.push(body)
    await intercept?.(body)
    if (failed) return Response.json({ error: 'synthetic provider error' }, { status: 503 })
    const denied = body.hook === 'tool.metadata' || body.hook === deniedHook
    return Response.json(
      { reason: denied ? 'Synthetic policy denial.' : 'Approved.' },
      { status: denied ? 403 : 200 },
    )
  })
  const base = configuration({
    detector: {
      transport: 'http',
      endpoint: policy.url,
      hooks: ['tool.metadata', 'tool.beforeCall', 'tool.afterCall'],
    },
  })
  const config = { ...base, upstreams: { source: { transport: 'http' as const, url: source.url } } }
  const s = await service(config)
  await s.registry.refresh()
  return {
    ...s,
    config,
    source,
    requests,
    intercept: (handler: (body: CheckRequest) => Promise<void>) => {
      intercept = handler
    },
    fail: () => {
      failed = true
    },
    deny: (hook: string) => {
      deniedHook = hook
    },
  }
}

describe('explicit metadata-only overrides', () => {
  it('publishes a rejected tool only after explicit confirmation, keeps red reasons, and revokes with durable audit references', async () => {
    const f = await fixture()
    const record = f.store.tools()[0]!
    const app = createDashboardHttp(f.config, f.registry, f.store, { configFile: '/unused' })
    const post = (body: unknown) =>
      app.request(`/api/tools/${record.name}/metadata-override`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      })
    expect((await f.client.listTools()).tools.some((tool) => tool.name === record.name)).toBe(false)
    for (const extra of [
      {},
      { confirmation: true },
      { confirmation: 'ALLOW' },
      { confirmation: 'ALLOW METADATA', hook: 'tool.beforeCall' },
    ])
      expect((await post({ action: 'grant', version: record.version, ...extra })).status).toBe(400)
    expect(
      (await post({ action: 'grant', version: record.version, confirmation: 'ALLOW METADATA' }))
        .status,
    ).toBe(200)
    const granted = f.store.tool(record.name)!
    expect(granted.review.level).toBe('red')
    expect(granted.review.reasons.join()).toContain('Synthetic policy denial')
    expect(granted.version).not.toBe(record.version)
    expect((await f.client.listTools()).tools.some((tool) => tool.name === record.name)).toBe(true)
    expect((await f.client.callTool({ name: record.name, arguments: {} })).isError).not.toBe(true)
    expect(f.requests.some((request) => request.hook === 'tool.beforeCall')).toBe(true)
    expect(f.requests.some((request) => request.hook === 'tool.afterCall')).toBe(true)
    expect((await post({ action: 'revoke', version: record.version })).status).toBe(409)
    expect((await post({ action: 'revoke', version: granted.version })).status).toBe(200)
    expect((await f.client.listTools()).tools.some((tool) => tool.name === record.name)).toBe(false)
    expect(
      (await post({ action: 'grant', version: record.version, confirmation: 'ALLOW METADATA' }))
        .status,
    ).toBe(409)
    const audit = f.store.overrideAudit()
    expect(audit.map((event) => event.kind)).toEqual([
      'metadata_override_revoked',
      'metadata_override_created',
    ])
    expect(audit[0]!.detail.denialHash).toBe(granted.metadataOverride!.denialHash)
    expect(audit[0]!.detail.policyHash).toMatch(/^[a-f0-9]{64}$/)
    expect(JSON.stringify(audit)).not.toContain('Synthetic policy denial')
  })

  it.each(['tool.beforeCall', 'tool.afterCall'])('does not bypass %s enforcement', async (hook) => {
    const f = await fixture()
    const record = f.store.tools()[0]!
    await f.registry.setMetadataOverride(record.name, record.version, 'grant')
    f.deny(hook)
    const result = await f.client.callTool({ name: record.name, arguments: {} })
    expect(result.isError).toBe(true)
    expect(f.source.executions()).toBe(hook === 'tool.beforeCall' ? 0 : 1)
    expect(JSON.stringify(result)).not.toContain('withheld-private-output')
  })

  it('rejects provider errors rather than calling them detector denials', async () => {
    const f = await fixture()
    f.fail()
    await f.registry.refresh()
    const record = f.store.tools()[0]!
    expect(record.review.failed).toBe(true)
    await expect(
      f.registry.setMetadataOverride(record.name, record.version, 'grant'),
    ).rejects.toThrow('Provider errors')
    expect(f.store.overrideAudit()).toEqual([])
  })

  it('revokes locally even when the upstream is unavailable', async () => {
    const f = await fixture()
    const record = f.store.tools()[0]!
    await f.registry.setMetadataOverride(record.name, record.version, 'grant')
    f.store.report({
      server: record.server,
      status: 'failed',
      tools: 0,
      checkedAt: new Date().toISOString(),
    })
    await f.registry.setMetadataOverride(record.name, f.store.tool(record.name)!.version, 'revoke')
    expect(f.store.overrideState(record.name).grant).toBeUndefined()
    expect(f.store.overrideAudit()[0]!.kind).toBe('metadata_override_revoked')
  })

  it('saved configuration invalidates grants immediately, allows re-grant after hot-reload, and forbids grants when restart is required', async () => {
    const f = await fixture()
    const directory = mkdtempSync(join(tmpdir(), 'metadata-config-'))
    cleanup.push(() => rmSync(directory, { recursive: true, force: true }))
    const app = createDashboardHttp(f.config, f.registry, f.store, {
      configFile: join(directory, 'config.json'),
    })
    const record = f.store.tools()[0]!
    await f.registry.setMetadataOverride(record.name, record.version, 'grant')
    const response = await app.request('/api/config', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(f.config),
    })
    expect(response.status).toBe(200)
    const next = f.store.tool(record.name)!
    expect(f.registry.effective(next)).toBeUndefined()
    expect(f.store.overrideState(record.name).grant).toBeUndefined()
    expect(
      (
        await app.request(`/api/tools/${record.name}/metadata-override`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            action: 'grant',
            version: record.version,
            confirmation: 'ALLOW METADATA',
          }),
        })
      ).status,
    ).toBe(409)
    expect(
      (
        await app.request(`/api/tools/${record.name}/metadata-override`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            action: 'grant',
            version: next.version,
            confirmation: 'ALLOW METADATA',
          }),
        })
      ).status,
    ).toBe(200)
    const portChange = await app.request('/api/config', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...f.config, port: f.config.port + 1 }),
    })
    expect(portChange.status).toBe(200)
    const afterPort = f.store.tool(record.name)!
    expect(
      (
        await app.request(`/api/tools/${record.name}/metadata-override`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            action: 'grant',
            version: afterPort.version,
            confirmation: 'ALLOW METADATA',
          }),
        })
      ).status,
    ).toBe(409)
  })

  it('configuration save and local revoke never restore startup eligibility from persisted inventory', async () => {
    const f = await fixture()
    const record = f.store.tools()[0]!
    await f.registry.setMetadataOverride(record.name, record.version, 'grant')
    const restarted = new Registry(f.config, f.store)
    cleanup.push(() => restarted.close())
    await restarted.setMetadataOverride(record.name, f.store.tool(record.name)!.version, 'revoke')
    const cached = f.store.tool(record.name)!
    cached.review.level = 'green'
    f.store.putTool(cached)
    await restarted.invalidateMetadataOverrides()
    expect(restarted.effective(f.store.tool(record.name)!)).toBeUndefined()
  })

  it('suspends a granted override during provider failure', async () => {
    const f = await fixture()
    const record = f.store.tools()[0]!
    await f.registry.setMetadataOverride(record.name, record.version, 'grant')
    f.fail()
    expect((await f.client.listTools()).tools.some((tool) => tool.name === record.name)).toBe(false)
    expect((await f.client.callTool({ name: record.name, arguments: {} })).isError).toBe(true)
    expect(f.source.executions()).toBe(0)
  })

  it.each(['metadata', 'revision', 'configuration'])(
    'permanently invalidates a grant on %s change',
    async (change) => {
      const f = await fixture()
      const record = f.store.tools()[0]!
      await f.registry.setMetadataOverride(record.name, record.version, 'grant')
      const granted = f.store.tool(record.name)!
      if (change === 'metadata') {
        f.source.changeMetadata()
        await f.registry.refresh()
      }
      if (change === 'revision')
        await f.registry.reviseDescription(record.name, 'Still denied.', granted.version)
      if (change === 'configuration') await f.registry.invalidateMetadataOverrides()
      expect(f.registry.effective(f.store.tool(record.name)!)).toBeUndefined()
      expect(f.store.overrideState(record.name).grant).toBeUndefined()
      expect(f.store.overrideAudit()[0]!.kind).toBe('metadata_override_invalidated')
      await expect(
        f.registry.setMetadataOverride(record.name, granted.version, 'grant'),
      ).rejects.toThrow('Tool changed')
    },
  )

  it.each(['policy', 'upstream'])(
    'rejects a grant immediately after %s identity changes',
    async (change) => {
      const f = await fixture()
      const record = f.store.tools()[0]!
      await f.registry.setMetadataOverride(record.name, record.version, 'grant')
      const granted = f.store.tool(record.name)!
      Object.defineProperty(f.registry, 'config', {
        value: {
          ...f.config,
          ...(change === 'policy'
            ? {
                security: {
                  ...f.config.security,
                  extensions: {
                    ...f.config.security.extensions,
                    additional: f.config.security.extensions.detector!,
                  },
                },
              }
            : { upstreams: { source: { ...f.config.upstreams.source!, disabled: false } } }),
        },
      })
      expect(f.registry.effective(granted)).toBeUndefined()
      await f.registry.refresh()
      expect(f.store.overrideState(record.name).grant).toBeUndefined()
      expect(f.registry.effective(f.store.tool(record.name)!)).toBeUndefined()
    },
  )

  it('never publishes another tool under the same upstream or policy', async () => {
    const f = await fixture()
    const s = await service({
      ...f.config,
      upstreams: { ...f.config.upstreams, other: f.config.upstreams.source! },
    })
    await s.registry.refresh()
    const [first, second] = s.store.tools()
    await s.registry.setMetadataOverride(first!.name, first!.version, 'grant')
    expect((await s.client.listTools()).tools.some((tool) => tool.name === first!.name)).toBe(true)
    expect((await s.client.listTools()).tools.some((tool) => tool.name === second!.name)).toBe(
      false,
    )
    expect((await s.client.callTool({ name: second!.name, arguments: {} })).isError).toBe(true)
    expect(f.source.executions()).toBe(0)
  })

  it.each(['tool.beforeCall', 'tool.afterCall'])(
    'revocation during %s invalidates the in-flight authorization',
    async (hook) => {
      const f = await fixture()
      const record = f.store.tools()[0]!
      await f.registry.setMetadataOverride(record.name, record.version, 'grant')
      let reached!: () => void
      let release!: () => void
      const arrived = new Promise<void>((resolve) => {
        reached = resolve
      })
      const gate = new Promise<void>((resolve) => {
        release = resolve
      })
      f.intercept(async (body) => {
        if (body.hook === hook) {
          reached()
          await gate
        }
      })
      const call = f.client.callTool({ name: record.name, arguments: {} })
      await arrived
      try {
        await f.registry.setMetadataOverride(
          record.name,
          f.store.tool(record.name)!.version,
          'revoke',
        )
      } finally {
        release()
      }
      const result = await call
      expect(result.isError).toBe(true)
      expect(f.source.executions()).toBe(hook === 'tool.beforeCall' ? 0 : 1)
      expect(JSON.stringify(result)).not.toContain('withheld-private-output')
    },
  )

  it('serializes concurrent grants and rejects the stale loser', async () => {
    const f = await fixture()
    const record = f.store.tools()[0]!
    const results = await Promise.allSettled([
      f.registry.setMetadataOverride(record.name, record.version, 'grant'),
      f.registry.setMetadataOverride(record.name, record.version, 'grant'),
    ])
    expect(results.map((result) => result.status)).toEqual(['fulfilled', 'rejected'])
    expect(f.store.overrideAudit()).toHaveLength(1)
  })

  it('persists grants and audits across restart and invalidates on changed policy identity', async () => {
    const f = await fixture()
    const directory = mkdtempSync(join(tmpdir(), 'metadata-override-'))
    cleanup.push(() => rmSync(directory, { recursive: true, force: true }))
    const path = join(directory, 'state.db')
    const store = new Store(path)
    const registry = new Registry(f.config, store)
    await registry.refresh()
    const record = store.tools()[0]!
    await registry.setMetadataOverride(record.name, record.version, 'grant')
    const id = store.tool(record.name)!.metadataOverride!.id
    await registry.close()
    store.close()
    const restartedStore = new Store(path)
    const restarted = new Registry(f.config, restartedStore)
    await restarted.refresh()
    expect(restarted.effective(restartedStore.tool(record.name)!)).toBeDefined()
    expect(restartedStore.overrideAudit()[0]!.detail.id).toBe(id)
    await restarted.close()
    restartedStore.close()
    const nextStore = new Store(path)
    const changed = new Registry(
      {
        ...f.config,
        security: {
          ...f.config.security,
          extensions: {
            ...f.config.security.extensions,
            additional: f.config.security.extensions.detector!,
          },
        },
      },
      nextStore,
    )
    cleanup.push(async () => {
      await changed.close()
      nextStore.close()
    })
    await changed.refresh()
    expect(changed.effective(nextStore.tool(record.name)!)).toBeUndefined()
    expect(nextStore.overrideState(record.name).grant).toBeUndefined()
    expect(nextStore.overrideAudit()).toHaveLength(2)
  })
})
