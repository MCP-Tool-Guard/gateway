import { describe, expect, it, vi } from 'vitest'
import { validateConfig, type Config, type Hook, type ToolScope } from './config.js'
import { SecurityChecks } from './security.js'
import {
  authority,
  cleanup,
  configuration,
  operationService as service,
  upstream,
} from './gateway-test-helpers.js'
import { Store } from './store.js'
import { Registry, toolName } from './registry.js'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const hooks: Hook[] = ['tool.metadata', 'tool.beforeCall', 'tool.afterCall']
const selected: ToolScope = { mode: 'selected', tools: [{ upstream: 'included', tool: 'run' }] }
function config(scope?: ToolScope): Config {
  return {
    ...configuration(),
    security: {
      builtin: {
        'system-one': {
          consent: true,
          key: { plaintext: 'synthetic-scope-key' },
          endpoint: 'https://system-one.invalid/check',
          toolScope: scope,
        },
      },
      extensions: {
        external: {
          transport: 'http',
          endpoint: 'https://external.invalid/check',
          hooks,
          toolScope: scope,
        },
      },
    },
  }
}

describe('exact security extension tool coverage', () => {
  it.each(hooks)(
    'enforces included and excluded pairs for builtin and external %s',
    async (hook) => {
      const calls: string[] = []
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
        calls.push(String(url))
        return String(url).includes('system-one')
          ? Response.json({
              answers: { injected: { noul: String(init?.body).includes('contribute to') ? 0 : 1 } },
            })
          : Response.json({ reason: 'synthetic scope denial' }, { status: 403 })
      })
      const checks = new SecurityChecks(config(selected))
      for (const [upstream, tool, included] of [
        ['included', 'run', true],
        ['other', 'run', false],
        ['included', 'different', false],
      ] as const) {
        calls.length = 0
        const verdict = await checks.evaluate(
          checks.create({
            hook,
            upstream,
            tool,
            metadata: {},
            arguments: {},
            result: {},
            intension: 'Test tool coverage',
            operation: {
              id: 'public-test-operation',
              goal: 'Test tool coverage',
              provenance: 'model_declared',
            },
          }),
        )
        expect(verdict.approved).toBe(!included)
        expect(calls).toHaveLength(included ? 2 : 0)
        if (included) {
          expect(verdict.reasons.join()).toContain('system-one:')
          expect(verdict.reasons.join()).toContain('external:')
        }
      }
    },
  )
  it.each(hooks)('scopes NLIP transport checks for %s', async (hook) => {
    const peer = await authority('nlip')
    const checks = new SecurityChecks(
      configuration({ remote: { ...peer.extension, hooks, toolScope: selected } }),
    )
    for (const upstream of ['included', 'other']) {
      const verdict = await checks.evaluate(
        checks.create({ hook, upstream, tool: 'run', metadata: {}, arguments: {}, result: {} }),
      )
      expect(verdict.approved).toBe(upstream !== 'included')
    }
    expect(peer.requests).toHaveLength(1)
    expect(peer.requests[0]!.request.upstream).toBe('included')
    expect(peer.requests[0]!.request.hook).toBe(hook)
  })
  it('enforces pair coverage across discovery and gateway calls with colliding original names', async () => {
    const source = await upstream()
    const counts = { builtin: 0, builtinCalls: [] as string[], external: [] as Hook[] }
    const realFetch = globalThis.fetch
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      if (String(url) === 'https://system-one.invalid/check') {
        counts.builtin++
        const body = JSON.parse(String(init?.body))
        const state = body.state as string | undefined
        if (state?.includes('arguments') || state?.includes('withheld-private-output'))
          counts.builtinCalls.push(state!)
        expect(Object.keys(body).sort()).toEqual(['model', 'questions', 'state'])
        return Response.json({
          answers: { injected: { noul: String(init?.body).includes('contribute to') ? 1 : 0 } },
        })
      }
      if (String(url) === 'https://external.invalid/check') {
        const request = JSON.parse(String(init?.body))
        expect(request.upstream).toBe('included')
        counts.external.push(request.hook)
        return Response.json({ reason: 'synthetic approval' })
      }
      return realFetch(url, init)
    })
    const guard = await service({
      ...config(selected),
      upstreams: {
        included: { transport: 'http', url: source.url },
        excluded: { transport: 'http', url: source.url },
      },
    })
    await guard.registry.refresh()
    expect(guard.store.tools()).toHaveLength(2)
    expect(counts.external).toContain('tool.metadata')
    expect(counts.builtin).toBe(counts.external.length)
    counts.builtin = 0
    counts.external.length = 0
    expect(
      (
        await guard.client.callTool({
          name: toolName('included', 'run'),
          arguments: { intension: 'Test tool coverage' },
        })
      ).isError,
    ).not.toBe(true)
    expect(counts.builtin).toBeGreaterThanOrEqual(2)
    expect(counts.external).toContain('tool.beforeCall')
    expect(counts.external).toContain('tool.afterCall')
    const builtinCalls = counts.builtinCalls.length
    expect(builtinCalls).toBeGreaterThanOrEqual(2)
    const externalCalls = counts.external.filter((hook) => hook !== 'tool.metadata').length
    expect(
      (await guard.client.callTool({ name: toolName('excluded', 'run'), arguments: {} })).isError,
    ).not.toBe(true)
    expect(counts.builtinCalls).toHaveLength(builtinCalls)
    expect(counts.external.filter((hook) => hook !== 'tool.metadata')).toHaveLength(externalCalls)
    expect(source.executions()).toBe(2)
  })
  it.each(hooks)('defaults to all and selected empty matches none for %s', (hook) => {
    for (const scope of [undefined, { mode: 'all' } as const]) {
      expect(
        new SecurityChecks(config(scope))
          .create({ hook, upstream: 'anything', tool: 'run', metadata: {} })
          .extensions.map((entry) => entry.name),
      ).toEqual(['system-one', 'external'])
    }
    expect(
      new SecurityChecks(config({ mode: 'selected', tools: [] })).create({
        hook,
        upstream: 'anything',
        tool: 'run',
        metadata: {},
      }).extensions,
    ).toEqual([])
  })
  it.each([{ upstream: 'included' }, { tool: 'run' }, { upstream: 'included', tool: 'run' }])(
    'rejects legacy registration restrictions %j',
    (restriction) => {
      for (const scope of [undefined, selected]) {
        const base = config(scope)
        expect(() =>
          validateConfig({
            ...base,
            security: {
              ...base.security,
              extensions: {
                external: { ...base.security.extensions.external!, ...restriction },
              },
            },
          }),
        ).toThrow()
      }
    },
  )
  it('does not bypass startup key and consent requirements for empty coverage', async () => {
    const base = configuration()
    await expect(
      new SecurityChecks({
        ...base,
        security: {
          extensions: {},
          builtin: { 'system-one': { toolScope: { mode: 'selected', tools: [] } } },
        },
      }).initialize(),
    ).rejects.toThrow('consent:true')
  })
  it('strictly rejects malformed, unbounded and duplicate selectors for either extension kind', () => {
    const invalid: unknown[] = [
      {},
      { mode: 'all', tools: [] },
      { mode: 'selected' },
      { mode: 'other', tools: [] },
      { mode: 'selected', tools: [{ upstream: 'bad name', tool: 'run' }] },
      { mode: 'selected', tools: [{ upstream: 'ok', tool: '' }] },
      { mode: 'selected', tools: [{ upstream: 'ok', tool: 'x'.repeat(4097) }] },
      { mode: 'selected', tools: [{ upstream: 'ok', tool: 'run', extra: true }] },
      { mode: 'selected', tools: [selected.tools[0], selected.tools[0]] },
      {
        mode: 'selected',
        tools: Array.from({ length: 257 }, (_, i) => ({ upstream: 'ok', tool: String(i) })),
      },
    ]
    for (const scope of invalid) {
      for (const kind of ['builtin', 'external']) {
        const base = configuration()
        const security =
          kind === 'builtin'
            ? { extensions: {}, builtin: { 'system-one': { enabled: false, toolScope: scope } } }
            : {
                ...base.security,
                extensions: {
                  external: {
                    transport: 'http',
                    endpoint: 'https://external.invalid',
                    hooks,
                    toolScope: scope,
                  },
                },
              }
        expect(() => validateConfig({ ...base, security })).toThrow()
      }
    }
    expect(validateConfig(config(selected)).security.extensions.external?.toolScope).toEqual(
      selected,
    )
  })
  it.each(['builtin', 'external'] as const)(
    'scope changes invalidate persisted metadata approvals and overrides for %s',
    async (kind) => {
      const source = await upstream()
      const directory = mkdtempSync(join(tmpdir(), 'scope-policy-'))
      cleanup.push(() => rmSync(directory, { recursive: true, force: true }))
      const path = join(directory, 'state.db')
      const base = config({ mode: 'all' })
      let deny = true
      const realFetch = globalThis.fetch
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
        if (String(url) === 'https://system-one.invalid/check')
          return Response.json({ answers: { injected: { noul: deny ? 1 : 0 } } })
        if (String(url) === 'https://external.invalid/check')
          return Response.json({ reason: 'synthetic' }, { status: deny ? 403 : 200 })
        return realFetch(url, init)
      })
      const initial: Config = {
        ...base,
        upstreams: { included: { transport: 'http', url: source.url } },
      }
      const open = (value: Config) => {
        const store = new Store(path)
        const registry = new Registry(value, store)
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
      const first = open(initial)
      await first.registry.refresh()
      const record = first.store.tools()[0]!
      await first.registry.setMetadataOverride(record.name, record.version, 'grant')
      expect(first.registry.overrideActive(first.store.tool(record.name)!)).toBe(true)
      await first.close()
      const changed: Config = {
        ...initial,
        security:
          kind === 'builtin'
            ? {
                ...initial.security,
                builtin: {
                  'system-one': { ...initial.security.builtin!['system-one'], toolScope: selected },
                },
              }
            : {
                ...initial.security,
                extensions: {
                  external: { ...initial.security.extensions.external!, toolScope: selected },
                },
              },
      }
      const second = open(changed)
      expect(second.registry.overrideActive(second.store.tool(record.name)!)).toBe(false)
      await second.registry.refresh()
      expect(second.registry.effective(second.store.tool(record.name)!)).toBeUndefined()
      deny = false
      await second.registry.refresh()
      const approved = second.store.tool(record.name)!
      await second.registry.reviseDescription(
        approved.name,
        'Synthetic revised description.',
        approved.version,
      )
      const policy = second.store.tool(record.name)!.revision!.policyHash
      await second.close()
      const third = open(initial)
      expect(third.registry.effective(third.store.tool(record.name)!)).toBeUndefined()
      await third.registry.refresh()
      expect(third.store.tool(record.name)!.revision!.policyHash).not.toBe(policy)
      expect(third.registry.effective(third.store.tool(record.name)!)).toBeDefined()
    },
  )
})
