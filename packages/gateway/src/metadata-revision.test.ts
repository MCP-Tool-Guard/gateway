import { describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import {
  configuration,
  cleanup,
  listen,
  operationService as service,
  upstream,
} from './gateway-test-helpers.js'
import { Registry } from './registry.js'
import { Store } from './store.js'
import { createDashboardHttp } from './dashboard-http.js'
import type { CheckRequest } from './security.js'

const safe = 'Reviewed safe description.'
const description = (request: CheckRequest) =>
  (request.metadata as { description?: string } | undefined)?.description
async function fixture() {
  const source = await upstream()
  const requests: CheckRequest[] = []
  let deny = false
  let denySecond = false
  let deniedHook = ''
  let intercept: ((body: CheckRequest, path: string) => Promise<void>) | undefined
  const policy = await listen(async (request) => {
    const body = (await request.json()) as CheckRequest
    requests.push(body)
    const path = new URL(request.url).pathname
    await intercept?.(body, path)
    const approved =
      !deny &&
      !(denySecond && path === '/second') &&
      body.hook !== deniedHook &&
      (body.hook !== 'tool.metadata' || description(body) === safe)
    return Response.json(
      { reason: approved ? 'Approved.' : 'Description rejected.' },
      { status: approved ? 200 : 403 },
    )
  })
  const config = configuration({
    first: {
      transport: 'http',
      endpoint: policy.url,
      hooks: ['tool.metadata', 'tool.beforeCall', 'tool.afterCall'],
    },
    second: { transport: 'http', endpoint: `${policy.url}/second`, hooks: ['tool.metadata'] },
  })
  return {
    source,
    config: { ...config, upstreams: { source: { transport: 'http' as const, url: source.url } } },
    requests,
    denySecond: () => {
      denySecond = true
    },
    denyHook: (hook: string) => {
      deniedHook = hook
    },
    intercept: (handler: typeof intercept) => {
      intercept = handler
    },
    deny: (value: boolean) => {
      deny = value
    },
  }
}

describe('local description revision', () => {
  it('quarantines original metadata, reviews every extension, publishes only the revised description, and retains call/result protections', async () => {
    const f = await fixture()
    const s = await service(f.config)
    const listed = await s.client.listTools()
    expect(listed.tools.some((tool) => tool.name.includes('__run__'))).toBe(false)
    const original = s.store.tools()[0]!
    expect(original.review.level).toBe('red')
    await s.registry.reviseDescription(original.name, safe, original.version)
    const next = s.store.tool(original.name)!
    expect(next.original).toEqual(original.original)
    expect(next.revision?.status).toBe('approved')
    const effective = (await s.client.listTools()).tools.find(
      (tool) => tool.name === original.name,
    )!
    expect(effective).toMatchObject({ name: original.name, description: safe })
    expect(effective.inputSchema.properties?.intension).toMatchObject({ type: 'string' })
    expect(
      f.requests.filter(
        (request) => request.hook === 'tool.metadata' && description(request) === safe,
      ),
    ).toHaveLength(4)
    const result = await s.client.callTool({ name: original.name, arguments: {} })
    expect(result.isError).not.toBe(true)
    expect(f.source.executions()).toBe(1)
    expect(
      f.requests.some(
        (request) => request.hook === 'tool.beforeCall' && description(request) === safe,
      ),
    ).toBe(true)
    expect(
      f.requests.some(
        (request) => request.hook === 'tool.afterCall' && description(request) === safe,
      ),
    ).toBe(true)
  })

  it('keeps denied candidates blocked and rejects immutable fields at the dashboard boundary', async () => {
    const f = await fixture()
    const s = await service(f.config)
    await s.registry.refresh()
    const record = s.store.tools()[0]!
    const dashboard = createDashboardHttp(f.config, s.registry, s.store, { configFile: '/unused' })
    const post = (body: unknown) =>
      dashboard.request(`/api/tools/${record.name}/description`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      })
    for (const field of ['name', 'inputSchema', 'annotations', 'original', 'approve']) {
      expect((await post({ description: safe, version: record.version, [field]: {} })).status).toBe(
        400,
      )
    }
    expect((await post({ description: 'Still rejected.', version: record.version })).status).toBe(
      200,
    )
    expect((await post({ description: safe, version: record.version })).status).toBe(409)
    expect((await post({ description: 'x'.repeat(16385), version: record.version })).status).toBe(
      400,
    )
    const denied = s.store.tool(record.name)!
    expect(denied.revision?.status).toBe('blocked')
    expect(denied.revision?.reasons.join(' ')).toContain('Description rejected.')
    expect((await s.client.listTools()).tools.some((tool) => tool.name === record.name)).toBe(false)
    const summary = await (await dashboard.request('/api/summary')).json()
    expect(summary.tools[0].revision.description).toBe('Still rejected.')
    expect(summary.tools[0].effective).toBeNull()
    const result = await s.client.callTool({ name: record.name, arguments: {} })
    expect(result.isError).toBe(true)
    expect(JSON.stringify(result)).not.toContain('Description rejected.')
    expect(f.source.executions()).toBe(0)
  })

  it('invalidates stale edits and overrides on upstream changes and serializes concurrent refresh and edit', async () => {
    const f = await fixture()
    const s = await service(f.config)
    await s.registry.refresh()
    const record = s.store.tools()[0]!
    await Promise.all([
      s.registry.refresh(),
      s.registry.reviseDescription(record.name, safe, record.version),
    ])
    expect(s.registry.effective(s.store.tool(record.name)!)).toBeDefined()
    const approved = s.store.tool(record.name)!
    f.source.changeMetadata()
    await expect(s.registry.reviseDescription(record.name, safe, approved.version)).rejects.toThrow(
      'Tool changed',
    )
    const changed = s.store.tool(record.name)!
    expect(changed.revision?.status).toBe('blocked')
    expect(changed.revision?.reasons.join(' ')).toContain('Upstream metadata changed')
    expect(s.registry.effective(changed)).toBeUndefined()
  })

  it.each(['policy', 'upstream'])(
    'invalidates an approved revision immediately when %s identity changes',
    async (change) => {
      const f = await fixture()
      const s = await service(f.config)
      await s.registry.refresh()
      const record = s.store.tools()[0]!
      await s.registry.reviseDescription(record.name, safe, record.version)
      const approved = s.store.tool(record.name)!
      expect(s.registry.effective(approved)?.description).toBe(safe)
      const previous = s.registry.config
      Object.defineProperty(s.registry, 'config', {
        value: {
          ...previous,
          ...(change === 'policy'
            ? {
                security: {
                  ...previous.security,
                  extensions: {
                    ...previous.security.extensions,
                    third: { ...previous.security.extensions.second! },
                  },
                },
              }
            : { upstreams: { source: { transport: 'http', url: `${f.source.url}/changed` } } }),
        },
      })
      expect(s.registry.effective(approved)).toBeUndefined()
      f.denySecond()
      expect((await s.client.listTools()).tools.some((tool) => tool.name === record.name)).toBe(
        false,
      )
    },
  )

  it('does not publish after one approval when another matching extension denies', async () => {
    const f = await fixture()
    const s = await service(f.config)
    await s.registry.refresh()
    const record = s.store.tools()[0]!
    f.denySecond()
    await s.registry.reviseDescription(record.name, safe, record.version)
    expect(s.store.tool(record.name)!.revision?.status).toBe('blocked')
    expect((await s.client.listTools()).tools.some((tool) => tool.name === record.name)).toBe(false)
  })

  it('does not publish pending revisions and rechecks a queued upstream refresh before MCP exposure', async () => {
    const f = await fixture()
    const s = await service(f.config)
    await s.registry.refresh()
    const record = s.store.tools()[0]!
    let entered!: () => void
    let release!: () => void
    const paused = new Promise<void>((resolve) => {
      entered = resolve
    })
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    f.intercept(async (body, path) => {
      if (description(body) === safe && path === '/second') {
        entered()
        await gate
      }
    })
    const edit = s.registry.reviseDescription(record.name, safe, record.version)
    await paused
    expect(s.registry.effective(s.store.tool(record.name)!)).toBeUndefined()
    f.source.changeMetadata()
    const listing = s.client.listTools()
    release()
    await edit
    expect((await listing).tools.some((tool) => tool.name === record.name)).toBe(false)
    await expect(s.registry.reviseDescription(record.name, safe, record.version)).rejects.toThrow(
      'Tool changed',
    )
  })

  it.each(['tool.beforeCall', 'tool.afterCall'])(
    'still enforces %s denials on a revised tool',
    async (hook) => {
      const f = await fixture()
      const s = await service(f.config)
      await s.registry.refresh()
      const record = s.store.tools()[0]!
      await s.registry.reviseDescription(record.name, safe, record.version)
      f.denyHook(hook)
      const result = await s.client.callTool({ name: record.name, arguments: {} })
      expect(result.isError).toBe(true)
      expect(f.source.executions()).toBe(hook === 'tool.beforeCall' ? 0 : 1)
      expect(JSON.stringify(result)).not.toContain('withheld-private-output')
    },
  )

  it.each(['tool.beforeCall', 'tool.afterCall'])(
    'invalidates an in-flight %s authorization when its description changes',
    async (hook) => {
      const f = await fixture()
      const s = await service(f.config)
      await s.registry.refresh()
      const record = s.store.tools()[0]!
      await s.registry.reviseDescription(record.name, safe, record.version)
      let entered!: () => void
      let release!: () => void
      const paused = new Promise<void>((resolve) => {
        entered = resolve
      })
      const gate = new Promise<void>((resolve) => {
        release = resolve
      })
      f.intercept(async (body) => {
        if (body.hook === hook) {
          entered()
          await gate
        }
      })
      const invocation = s.client.callTool({ name: record.name, arguments: {} })
      await paused
      const current = s.store.tool(record.name)!
      await s.registry.reviseDescription(record.name, 'Changed and rejected.', current.version)
      release()
      const result = await invocation
      expect(result.isError).toBe(true)
      expect(f.source.executions()).toBe(hook === 'tool.beforeCall' ? 0 : 1)
      expect(JSON.stringify(result)).not.toContain('withheld-private-output')
    },
  )

  it('retains text across temporary disappearance but reviews reappearing tools again', async () => {
    const f = await fixture()
    const s = await service(f.config)
    await s.registry.refresh()
    const record = s.store.tools()[0]!
    await s.registry.reviseDescription(record.name, safe, record.version)
    vi.spyOn(s.registry.clients.get('source')!, 'listTools').mockResolvedValueOnce({ tools: [] })
    expect((await s.client.listTools()).tools.some((tool) => tool.name === record.name)).toBe(false)
    expect(s.store.revision(record.name)?.description).toBe(safe)
    f.denySecond()
    expect((await s.client.listTools()).tools.some((tool) => tool.name === record.name)).toBe(false)
    expect(s.store.tool(record.name)!.revision?.status).toBe('blocked')
  })

  it('adds revision storage to an existing inventory database without changing stored metadata', async () => {
    const f = await fixture()
    const s = await service(f.config)
    await s.registry.refresh()
    const record = s.store.tools()[0]!
    const directory = mkdtempSync(join(tmpdir(), 'metadata-migration-'))
    cleanup.push(() => rmSync(directory, { recursive: true, force: true }))
    const path = join(directory, 'legacy.db')
    const legacy = new DatabaseSync(path)
    legacy.exec('CREATE TABLE tools (name TEXT PRIMARY KEY, data TEXT NOT NULL)')
    legacy.prepare('INSERT INTO tools VALUES (?,?)').run(record.name, JSON.stringify(record))
    legacy.close()
    const migrated = new Store(path)
    cleanup.push(() => migrated.close())
    expect(migrated.tool(record.name)).toEqual(record)
    expect(migrated.revision(record.name)).toBeUndefined()
    const revision = {
      description: safe,
      originalHash: 'original',
      policyHash: 'policy',
      status: 'blocked' as const,
      reasons: [],
    }
    migrated.putReviewedTools([{ ...record, revision }])
    expect(migrated.revision(record.name)).toEqual(revision)
    expect(migrated.tool(record.name)!.original).toEqual(record.original)
    const cycle: Record<string, unknown> = {}
    cycle.self = cycle
    expect(() =>
      migrated.putReviewedTools([
        { ...record, revision: { ...revision, description: 'Should roll back.' } },
        { ...record, name: 'broken', original: { ...record.original, _meta: cycle } },
      ]),
    ).toThrow()
    expect(migrated.revision(record.name)).toEqual(revision)
    expect(migrated.tool('broken')).toBeUndefined()
  })

  it('persists local text across restart but revalidates against changed policy before exposure', async () => {
    const f = await fixture()
    const directory = mkdtempSync(join(tmpdir(), 'metadata-revision-'))
    cleanup.push(() => rmSync(directory, { recursive: true, force: true }))
    const path = join(directory, 'state.db')
    const open = () => {
      const store = new Store(path)
      const registry = new Registry(f.config, store)
      let closed = false
      const close = async () => {
        if (!closed) {
          closed = true
          await registry.close()
          store.close()
        }
      }
      cleanup.push(close)
      return { store, registry, close }
    }
    const first = open()
    await first.registry.refresh()
    const record = first.store.tools()[0]!
    await first.registry.reviseDescription(record.name, safe, record.version)
    await first.close()
    const second = open()
    expect(second.registry.effective(second.store.tool(record.name)!)).toBeUndefined()
    await second.registry.refresh()
    expect(second.registry.effective(second.store.tool(record.name)!)?.description).toBe(safe)
    const previousPolicy = second.store.tool(record.name)!.revision!.policyHash
    await second.close()
    f.deny(true)
    f.config = {
      ...f.config,
      security: {
        ...f.config.security,
        extensions: {
          ...f.config.security.extensions,
          third: { ...f.config.security.extensions.second! },
        },
      },
    }
    const third = open()
    await third.registry.refresh()
    const denied = third.store.tool(record.name)!
    expect(denied.revision?.description).toBe(safe)
    expect(denied.revision?.policyHash).not.toBe(previousPolicy)
    expect(denied.revision?.status).toBe('blocked')
    expect(third.registry.effective(denied)).toBeUndefined()
  })
})
