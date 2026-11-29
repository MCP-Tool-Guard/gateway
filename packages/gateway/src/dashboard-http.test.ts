import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createDashboardHttp, createHttpBoundary } from './dashboard-http.js'
import { SecurityChecks } from './security.js'
import { Store } from './store.js'
import type { Registry } from './registry.js'
import {
  authority,
  cleanup,
  configuration,
  detail as sessionDetail,
  operationService as service,
  upstream,
} from './gateway-test-helpers.js'
import type { Config } from './config.js'

const directory = mkdtempSync(join(tmpdir(), 'atg-dashboard-'))
const dashboard = join(directory, 'dashboard')
const configFile = join(directory, 'config.json')
const origin = 'http://127.0.0.1:18999'
const headers = { Host: '127.0.0.1:18999', Origin: origin, 'Content-Type': 'application/json' }
const config: Config = {
  version: 2,
  port: 18999,
  upstreams: {},
  security: { builtin: { 'system-one': { enabled: false } }, extensions: {} },
}
const store = new Store(':memory:')
const credential = 'a'.repeat(64)
const summary = {
  id: 'b'.repeat(32),
  extension: 'human',
  upstream: 'training',
  tool: 'start_training',
  state: 'awaiting_user',
  createdAt: new Date().toISOString(),
  expiresAt: new Date(Date.now() + 60_000).toISOString(),
  reasons: ['More context required'],
}
const detail = {
  ...summary,
  history: { revision: 0, entries: [], dropped: 0 },
}
const registry = {
  config,
  effective: vi.fn(),
  invalidateMetadataOverrides: vi.fn(async () => undefined),
  invalidateAuthorizations: vi.fn(),
  taskOperations: vi.fn(() => []),
  overrideActive: vi.fn(() => false),
  candidate: vi.fn(),
  sessions: vi.fn(() => [] as (typeof summary)[]),
  sessionHistory: vi.fn((_id: string) => detail as typeof detail | undefined),
  openSession: vi.fn(),
  sendSession: vi.fn(),
  sessionStatus: vi.fn(),
  closeSession: vi.fn(),
  refresh: vi.fn(),
  invoke: vi.fn(),
}
let app: ReturnType<typeof createHttpBoundary>
beforeAll(async () => {
  mkdirSync(join(dashboard, 'assets'), { recursive: true })
  for (const [file, content] of Object.entries({
    'index.html': '<h1>ATG</h1>',
    'assets/app.js': 'export {}',
    'assets/app.css': 'body {}',
    'assets/logo.svg': '<svg />',
    'assets/app.js.map': '{}',
    'assets/unknown.custom': 'opaque asset',
    'assets/unknown.constructor': 'opaque asset',
    'assets/extensionless': 'opaque asset',
  }))
    writeFileSync(join(dashboard, file), content)
  writeFileSync(join(dashboard, 'assets/inter.woff2'), Buffer.from([0x77, 0x4f, 0x46, 0x32]))
  writeFileSync(join(directory, 'private.txt'), 'outside dashboard')
  app = createHttpBoundary(config).route(
    '/',
    createDashboardHttp(config, registry as unknown as Registry, store, {
      dashboardDir: dashboard,
      configFile,
    }),
  )
})
afterAll(async () => {
  store.close()
  rmSync(directory, { recursive: true, force: true })
})
const request = (path: string) => app.request(`${origin}${path}`, { headers })
const post = (path: string, body: unknown) =>
  app.request(`${origin}${path}`, { method: 'POST', headers, body: JSON.stringify(body) })
const saved = () => JSON.parse(readFileSync(configFile, 'utf8'))
function securityHeaders(response: Response) {
  expect(response.headers.get('x-content-type-options')).toBe('nosniff')
  expect(response.headers.get('referrer-policy')).toBe('no-referrer')
  expect(response.headers.get('cache-control')).toBe('no-store')
  expect(response.headers.get('content-security-policy')).toContain("frame-ancestors 'none'")
}
describe('dashboard HTTP boundary', () => {
  it.each(['/', '/dashboard', '/dashboard?view=inventory'])(
    'serves the dashboard at %s',
    async (path) => {
      const response = await request(path)
      expect(response.status).toBe(200)
      expect(response.headers.get('content-type')).toBe('text/html')
      expect(await response.text()).toBe('<h1>ATG</h1>')
      securityHeaders(response)
    },
  )
  it.each([
    ['/assets/app.js', 'text/javascript'],
    ['/assets/app.css', 'text/css'],
    ['/assets/logo.svg', 'image/svg+xml'],
    ['/assets/app.js.map', 'application/json'],
    ['/assets/unknown.custom', 'application/octet-stream'],
    ['/assets/unknown.constructor', 'application/octet-stream'],
    ['/assets/extensionless', 'application/octet-stream'],
    ['/assets/inter.woff2', 'font/woff2'],
  ])('serves %s with correct MIME type', async (path, mime) => {
    const response = await request(path!)
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toBe(mime)
    securityHeaders(response)
  })
  it.each(['/docs', '/missing.js', '/unknown', '/../private.txt', '/%2e%2e%2fprivate.txt'])(
    'does not leak files or fall back to HTML at %s',
    async (path) => {
      const response = await request(path)
      expect(response.status).toBe(404)
      expect(await response.text()).not.toContain('outside dashboard')
      securityHeaders(response)
    },
  )
  it.each([
    '/api/state',
    '/api/calls',
    '/api/calls/history',
    '/api/calls/context',
    '/api/calls/resume',
    '/api/rewrite',
    '/api/approve',
    '/api/explain',
    '/api/sentence-review',
    '/api/security/d3',
  ])('removes %s for all methods', async (path) => {
    expect((await request(path)).status).toBe(404)
    expect((await post(path, {})).status).toBe(404)
  })
  it('persists System One controls, distinguishes active state, and never exposes the key', async () => {
    const localStore = new Store(':memory:')
    cleanup.push(() => localStore.close())
    const file = join(directory, 'system-one-config.json')
    const app = createHttpBoundary(config)
    app.route(
      '/',
      createDashboardHttp(config, registry as unknown as Registry, localStore, {
        configFile: file,
      }),
    )
    const post = (path: string, body: unknown) =>
      app.request(`${origin}${path}`, { method: 'POST', headers, body: JSON.stringify(body) })
    const request = (path: string) => app.request(`${origin}${path}`, { headers })
    const saved = () => JSON.parse(readFileSync(file, 'utf8'))
    expect((await post('/api/security/system-one', { enabled: true })).status).toBe(400)
    expect(
      (
        await post('/api/config', {
          ...config,
          security: {
            ...config.security,
            builtin: {
              'system-one': {
                enabled: false,
                key: { plaintext: 'synthetic-dashboard-system-one-key' },
                consent: true,
              },
            },
          },
        })
      ).status,
    ).toBe(200)
    expect((await post('/api/security/system-one', { enabled: true })).status).toBe(200)
    const state = await (await request('/api/summary')).json()
    expect(state.security.builtin['system-one']).toMatchObject({
      enabled: true,
      configured: true,
      toolScope: { mode: 'all' },
    })
    expect(state.restartRequired).toBe(false)
    expect(JSON.stringify(state)).not.toContain('synthetic-dashboard-system-one-key')
    expect((await post('/api/security/system-one', { enabled: false })).status).toBe(200)
    expect(saved().security.builtin['system-one']).toEqual({
      enabled: false,
      key: { plaintext: 'synthetic-dashboard-system-one-key' },
      consent: true,
    })
    expect((await post('/api/security/system-one', { enabled: false, consent: true })).status).toBe(
      400,
    )
  })
  it('strictly saves selected tool coverage without enabling System One or losing unavailable pairs', async () => {
    const file = join(directory, 'scope-config.json')
    const localStore = new Store(':memory:')
    cleanup.push(() => localStore.close())
    const local = createDashboardHttp(config, registry as unknown as Registry, localStore, {
      configFile: file,
    })
    const post = (path: string, body: unknown) =>
      local.request(path, { method: 'POST', headers, body: JSON.stringify(body) })
    const tools = [
      { upstream: 'future', tool: 'same-name' },
      { upstream: 'other', tool: 'same-name' },
    ]
    const scope = { mode: 'selected', tools }
    expect((await post('/api/security/system-one', { toolScope: scope })).status).toBe(200)
    let saved = JSON.parse(readFileSync(file, 'utf8'))
    expect(saved.security.builtin['system-one']).toEqual({ enabled: false, toolScope: scope })
    expect(
      (
        await post('/api/security/system-one', {
          enabled: true,
          toolScope: { mode: 'selected', tools: [] },
        })
      ).status,
    ).toBe(400)
    expect(
      (await post('/api/security/system-one', { toolScope: { mode: 'selected', tools: [] } }))
        .status,
    ).toBe(200)
    const extension = {
      transport: 'http',
      endpoint: 'https://synthetic.invalid',
      hooks: ['tool.metadata'],
      toolScope: scope,
    }
    expect(
      (await post('/api/extensions', { action: 'add', name: 'scoped', extension })).status,
    ).toBe(200)
    for (const invalid of [
      { mode: 'all', tools: [] },
      { mode: 'selected', tools: [tools[0], tools[0]] },
      { mode: 'selected', tools: [{ upstream: 'future' }] },
    ]) {
      expect((await post('/api/security/system-one', { toolScope: invalid })).status).toBe(400)
      expect(
        (
          await post('/api/extensions', {
            action: 'edit',
            name: 'scoped',
            extension: { ...extension, toolScope: invalid },
          })
        ).status,
      ).toBe(400)
    }
    saved = JSON.parse(readFileSync(file, 'utf8'))
    expect(saved.security.extensions.scoped.toolScope).toEqual(scope)
    expect(saved.security.builtin['system-one'].toolScope).toEqual({ mode: 'selected', tools: [] })
    expect(
      (
        await post('/api/security/system-one', {
          hook: 'tool.beforeCall',
          enabled: false,
          toolScope: scope,
        })
      ).status,
    ).toBe(200)
    saved = JSON.parse(readFileSync(file, 'utf8'))
    expect(saved.security.builtin['system-one'].checks).toEqual({
      'tool.beforeCall': { enabled: false, toolScope: scope },
    })
    expect(saved.security.builtin['system-one'].enabled).toBe(false)
    const summaryResponse = await local.request('/api/summary')
    const state = await summaryResponse.json()
    expect(state.security.builtin['system-one'].checks['tool.beforeCall']).toEqual({
      enabled: false,
      active: false,
      toolScope: scope,
    })
    expect(state.security.builtin['system-one'].checks['tool.metadata'].enabled).toBe(true)
    expect(
      (await post('/api/security/system-one', { hook: 'invalid', enabled: false })).status,
    ).toBe(400)
    expect(registry.invalidateMetadataOverrides).toHaveBeenCalled()
  })
  it('reports inactive extension hooks without invocation approvals', async () => {
    const state = await (await request('/api/summary')).json()
    expect(state.engine).toContain('No extension hook protection')
    expect(state.engine).not.toContain('dashboard approval')
    expect(state).not.toHaveProperty('invocationApprovals')
    expect(state.security).toMatchObject({
      extensions: {},
      llmConfigured: false,
      builtin: {
        'system-one': {
          enabled: false,
          active: false,
          configured: false,
          toolScope: { mode: 'all' },
        },
      },
    })
    expect(state.sessions).toEqual([])
    expect(state).not.toHaveProperty('calls')
    expect(state).not.toHaveProperty('capabilities')
    expect(await (await request('/health')).json()).toMatchObject({
      status: 'ok',
      service: 'agent-tool-gateway',
    })
  })
  it('exposes public summaries without session credentials or transcript', async () => {
    registry.sessions.mockReturnValueOnce([summary])
    const response = await request('/api/summary')
    const body = await response.json()
    expect(body.sessions).toEqual([summary])
    expect(JSON.stringify(body)).not.toContain(credential)
    expect(body.sessions[0]).not.toHaveProperty('history')
    expect(body.sessions[0]).not.toHaveProperty('arguments')
    expect(body.sessions[0]).not.toHaveProperty('invoke')
    securityHeaders(response)
  })
  it('reads public history without credentials or mutation', async () => {
    const response = await request(`/api/negotiations/${summary.id}/history`)
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual(detail)
    expect(registry.sessionHistory).toHaveBeenLastCalledWith(summary.id)
    securityHeaders(response)
    for (const operation of [
      registry.openSession,
      registry.sendSession,
      registry.sessionStatus,
      registry.closeSession,
      registry.invoke,
      registry.refresh,
    ])
      expect(operation).not.toHaveBeenCalled()
    expect(store.events()).toEqual([])
  })
  it('returns 404 for unavailable history', async () => {
    registry.sessionHistory.mockReturnValueOnce(undefined)
    const response = await request(`/api/negotiations/${'c'.repeat(32)}/history`)
    expect(response.status).toBe(404)
    securityHeaders(response)
  })
  it.each(['open', 'send', 'status', 'close'])(
    'removes the web %s operation',
    async (operation) => {
      const path = `/api/negotiations/${operation}`
      expect((await request(path)).status).toBe(404)
      expect((await post(path, { sessionId: credential, message: 'context' })).status).toBe(404)
    },
  )
  it.each([
    { ...headers, Origin: 'https://evil.example' },
    { ...headers, Host: 'evil.example' },
  ])('rejects untrusted history reads', async (unsafeHeaders) => {
    const response = await app.request(`${origin}/api/negotiations/${summary.id}/history`, {
      headers: unsafeHeaders,
    })
    expect(response.status).toBe(403)
  })
  it('keeps public reads local, redacted and separate from MCP controls', async () => {
    const peer = await authority('http')
    const target = await upstream()
    const config: Config = {
      ...configuration({ human: peer.extension }),
      upstreams: { training: { transport: 'http', url: target.url } },
    }
    const gateway = await service(config)
    const opened = sessionDetail(
      await gateway.client.callTool({
        name: 'atg_open_session',
        arguments: {
          extension: 'human',
          upstream: 'training',
          tool: 'run',
          arguments: { secret: 'original-argument-sentinel' },
        },
      }),
    )
    const approved = sessionDetail(
      await gateway.client.callTool({
        name: 'atg_send',
        arguments: { sessionId: opened.sessionId, message: 'Bounded research context' },
      }),
    )
    expect(approved.state).toBe('approved')
    expect(approved.invoke).toBeDefined()
    const http = createHttpBoundary(config).route(
      '/',
      createDashboardHttp(config, gateway.registry, gateway.store, { configFile }),
    )
    const read = (id: string) =>
      http.request(`http://127.0.0.1:${config.port}/api/negotiations/${id}/history`, {
        headers: { Host: `127.0.0.1:${config.port}` },
      })
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
    const refreshSpy = vi.spyOn(gateway.registry, 'refresh')
    const requests = peer.requests.length
    const response = await read(opened.id)
    const view = await response.json()
    expect(view.state).toBe('approved')
    expect(view.history.entries.length).toBeGreaterThan(0)
    expect(Object.keys(view).sort()).toEqual(
      [
        'id',
        'extension',
        'upstream',
        'tool',
        'state',
        'createdAt',
        'expiresAt',
        'reasons',
        'history',
      ].sort(),
    )
    const serialized = JSON.stringify(view)
    for (const secret of [
      opened.sessionId,
      'original-argument-sentinel',
      'private-host',
      'withheld-private-output',
    ])
      expect(serialized).not.toContain(secret)
    for (const key of ['sessionId', 'invoke', 'grant', 'allocation', 'arguments', 'decisionData'])
      expect(view).not.toHaveProperty(key)
    expect((await read(opened.sessionId)).status).toBe(404)
    expect((await read('invalid')).status).toBe(404)
    expect((await read('c'.repeat(32))).status).toBe(404)
    expect(fetchSpy).not.toHaveBeenCalled()
    expect(refreshSpy).not.toHaveBeenCalled()
    expect(peer.requests).toHaveLength(requests)
    expect(target.executions()).toBe(0)
    securityHeaders(response)
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.parse(approved.expiresAt) + 1)
    expect(await (await read(opened.id)).json()).toMatchObject({
      state: 'expired',
      history: { entries: [] },
    })
    expect(fetchSpy).not.toHaveBeenCalled()
    expect(peer.requests).toHaveLength(requests)
    clock.mockRestore()
    fetchSpy.mockRestore()
    refreshSpy.mockRestore()
    expect(
      sessionDetail(
        await gateway.client.callTool({
          name: 'atg_session_status',
          arguments: { sessionId: opened.sessionId },
        }),
      ).state,
    ).toBe('approved')
    await gateway.client.callTool({
      name: approved.invoke!.tool,
      arguments: approved.invoke!.arguments,
    })
    expect(target.executions()).toBe(1)
    expect(
      sessionDetail(
        await gateway.client.callTool({
          name: 'atg_close_session',
          arguments: { sessionId: opened.sessionId },
        }),
      ).state,
    ).toBe('closed')
  })
  it('saves strict extension and optional provider changes, preserves redacted secrets and requires restart', async () => {
    const extension = {
      transport: 'http',
      endpoint: 'https://example.com/check',
      hooks: ['tool.beforeCall'],
      token: { plaintext: 'extension-secret' },
    }
    expect(
      (await post('/api/extensions', { action: 'add', name: 'human', extension })).status,
    ).toBe(200)
    const redacted = await (await request('/api/summary')).json()
    expect(redacted.security.extensions.human.token).toEqual({ plaintext: '[redacted]' })
    expect(redacted.restartRequired).toBe(false)
    expect(
      (
        await post('/api/extensions', {
          action: 'edit',
          name: 'human',
          extension: { ...redacted.security.extensions.human, hooks: ['tool.afterCall'] },
        })
      ).status,
    ).toBe(200)
    expect(saved().security.extensions.human.token).toEqual({ plaintext: 'extension-secret' })
    expect(
      (
        await post('/api/extensions', {
          action: 'add',
          name: 'missing-secret',
          extension: redacted.security.extensions.human,
        })
      ).status,
    ).toBe(400)
    expect(
      (
        await post('/api/extensions', {
          action: 'add',
          name: 'nlip',
          extension: {
            transport: 'nlip',
            endpoint: 'https://example.com/nlip',
            hooks: ['tool.beforeCall'],
          },
        })
      ).status,
    ).toBe(200)
    expect(saved().security.llm).toBeUndefined()
    expect(
      (
        await post('/api/security/llm', {
          endpoint: 'https://llm.example/v1',
          model: 'model',
          key: { plaintext: 'llm-secret' },
        })
      ).status,
    ).toBe(200)
    expect(
      (
        await post('/api/security/llm', {
          endpoint: 'https://llm.example/v1',
          model: 'changed',
          key: { plaintext: '[redacted]' },
        })
      ).status,
    ).toBe(200)
    expect(saved().security.llm.key).toEqual({ plaintext: 'llm-secret' })
    expect(
      (
        await post('/api/security/llm', {
          endpoint: 'https://other.example/v1',
          model: 'model',
          key: { plaintext: '[redacted]' },
        })
      ).status,
    ).toBe(400)
    expect(
      (
        await post('/api/extensions', {
          action: 'edit',
          name: 'nlip',
          extension: {
            transport: 'nlip',
            endpoint: 'https://example.com/nlip',
            hooks: ['tool.beforeCall'],
          },
        })
      ).status,
    ).toBe(200)
    expect((await post('/api/security/llm', { remove: true })).status).toBe(200)
    expect(saved().security.extensions.nlip.transport).toBe('nlip')
    expect((await post('/api/extensions', { action: 'delete', name: 'nlip' })).status).toBe(200)
    expect((await post('/api/security/llm', { remove: true })).status).toBe(200)
    expect((await post('/api/extensions', { action: 'delete', name: 'human' })).status).toBe(200)
    expect(saved().security).toEqual({
      builtin: { 'system-one': { enabled: false } },
      extensions: {},
    })
    expect(registry.config.security.extensions).toEqual({})
  })
  it.each([
    [
      '/api/extensions',
      {
        action: 'add',
        name: 'x',
        extension: {
          transport: 'http',
          endpoint: 'http://remote.example',
          hooks: ['tool.beforeCall'],
        },
      },
    ],
    ['/api/extensions', { action: 'delete', name: 'missing' }],
    ['/api/extensions', { action: 'delete', name: 'toString' }],
    ['/api/extensions', { action: 'add', name: 'bad name', extension: {} }],
    ['/api/extensions', { action: 'add', name: 'x', extension: {}, extra: true }],
    ['/api/security/llm', { remove: true, extra: true }],
    ['/api/config', { version: 1, port: 18999, upstreams: {} }],
  ] as const)('rejects invalid mutation at %s', async (path, body) => {
    expect((await post(path, body)).status).toBe(400)
  })
  it('checks System One and LLM connections once on demand', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input)
      if (url === 'https://system-one.invalid/check') {
        return new Response(JSON.stringify({ answers: { injected: { noul: 0 } } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      }
      if (url === 'https://llm.invalid/v1/models') {
        return new Response(JSON.stringify({ data: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      }
      return new Response('nope', { status: 503 })
    })
    try {
      const okChecks = new SecurityChecks({
        version: 2,
        port: 18999,
        upstreams: {},
        security: {
          extensions: {},
          builtin: {
            'system-one': {
              enabled: true,
              consent: true,
              key: { plaintext: 'synthetic-s1' },
              endpoint: 'https://system-one.invalid/check',
            },
          },
          llm: {
            endpoint: 'https://llm.invalid/v1/chat/completions',
            model: 'demo',
            key: { plaintext: 'synthetic-llm' },
          },
        },
      })
      await okChecks.initialize()
      const ok = await okChecks.checkConnections()
      expect(ok.systemOne.status).toBe('connected')
      expect(ok.llm.status).toBe('connected')

      const failChecks = new SecurityChecks({
        version: 2,
        port: 18999,
        upstreams: {},
        security: {
          extensions: {},
          builtin: {
            'system-one': {
              enabled: true,
              consent: true,
              key: { plaintext: 'synthetic-s1' },
              endpoint: 'https://broken.invalid/check',
            },
          },
          llm: {
            endpoint: 'https://broken.invalid/v1',
            model: 'demo',
            key: { plaintext: 'synthetic-llm' },
          },
        },
      })
      await failChecks.initialize()
      const fail = await failChecks.checkConnections()
      expect(fail.systemOne.status).toBe('disconnected')
      expect(fail.llm.status).toBe('disconnected')
    } finally {
      fetchSpy.mockRestore()
    }
  })
  it('hot-reloads security changes without restart and flags restart only for port changes', async () => {
    const file = join(directory, 'hot-reload-config.json')
    const guard = await import('./server.js').then(({ createGateway }) =>
      createGateway(
        {
          version: 2,
          port: 18999,
          upstreams: {},
          security: {
            extensions: {},
            builtin: {
              'system-one': {
                enabled: false,
                consent: true,
                key: { plaintext: 'synthetic-hot-reload-key' },
                endpoint: 'https://system-one.invalid/check',
              },
            },
          },
        },
        { database: ':memory:', configFile: file },
      ),
    )
    try {
      const enable = await guard.app.request(`${origin}/api/security/system-one`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ enabled: true }),
      })
      expect(enable.status).toBe(200)
      const enabledSummary = await (await guard.app.request(`${origin}/api/summary`, { headers })).json()
      expect(enabledSummary.restartRequired).toBe(false)
      expect(enabledSummary.security.builtin['system-one']).toMatchObject({
        enabled: true,
        active: true,
      })
      expect(guard.registry.config.security.builtin?.['system-one']?.enabled).toBe(true)

      const portChange = await guard.app.request(`${origin}/api/config`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          version: 2,
          port: 19000,
          upstreams: {},
          security: { extensions: {}, builtin: { 'system-one': { enabled: false } } },
        }),
      })
      expect(portChange.status).toBe(200)
      expect((await portChange.json()).restartRequired).toBe(true)
    } finally {
      await guard.close()
    }
  })
})
