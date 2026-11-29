import { afterEach, beforeEach, expect, it } from 'vitest'
import { mkdtempSync, readFileSync, rmSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createGateway } from './server.js'
import type { Config } from './config.js'

const origin = 'http://127.0.0.1:18999'
const headers = { Host: '127.0.0.1:18999', Origin: origin, 'Content-Type': 'application/json' }
let directory: string
let configFile: string
let service: Awaited<ReturnType<typeof createGateway>>
const initial: Config = {
  version: 2,
  port: 18999,
  upstreams: {
    remote: {
      transport: 'http',
      url: 'https://example.com/mcp',
      token: { plaintext: 'http-secret' },
      disabled: true,
    },
    local: {
      transport: 'stdio',
      command: 'node',
      env: { TOKEN: { plaintext: 'env-secret' }, OTHER: { keychain: 'stored-key' } },
      disabled: false,
    },
  },
  security: {
    builtin: { 'system-one': { enabled: false } },
    extensions: {},
    llm: {
      endpoint: 'https://example.com/v1',
      model: 'test',
      key: { plaintext: 'unrelated-secret' },
    },
  },
}
const post = (body: unknown, requestHeaders = headers) =>
  service.app.request(`${origin}/api/upstreams`, {
    method: 'POST',
    headers: requestHeaders,
    body: JSON.stringify(body),
  })
const state = async () => (await service.app.request(`${origin}/api/summary`, { headers })).json()
const saved = () => JSON.parse(readFileSync(configFile, 'utf8')) as Config

beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), 'atg-upstreams-'))
  configFile = join(directory, 'config.json')
  service = await createGateway(initial, { configFile, database: ':memory:' })
})
afterEach(async () => {
  await service.close()
  rmSync(directory, { recursive: true, force: true })
})

it('supports repeated scoped CRUD before restart while preserving credentials and disabled settings', async () => {
  const before = await state()
  expect(before.restartRequired).toBe(false)
  expect(before.reports).toEqual([])
  expect(before.upstreams.remote.disabled).toBe(true)
  expect(JSON.stringify(before)).not.toMatch(/http-secret|env-secret|unrelated-secret/)
  expect(
    (
      await post({
        action: 'add',
        name: 'new',
        upstream: { transport: 'http', url: 'https://new.example/mcp' },
      })
    ).status,
  ).toBe(200)
  expect(
    (
      await post({
        action: 'edit',
        name: 'remote',
        upstream: { ...before.upstreams.remote, url: 'https://changed.example/mcp' },
      })
    ).status,
  ).toBe(200)
  expect(
    (
      await post({
        action: 'edit',
        name: 'local',
        upstream: { ...before.upstreams.local, args: ['server.js'] },
      })
    ).status,
  ).toBe(200)
  expect(saved().upstreams.remote).toEqual({
    ...initial.upstreams.remote,
    url: 'https://changed.example/mcp',
  })
  expect(saved().upstreams.local).toEqual({ ...initial.upstreams.local, args: ['server.js'] })
  expect(saved().security).toEqual(initial.security)
  expect((await post({ action: 'delete', name: 'new' })).status).toBe(200)
  const after = await state()
  expect(after.restartRequired).toBe(false)
  expect(Object.keys(after.upstreams)).toEqual(['remote', 'local'])
  expect(Object.keys(service.registry.config.upstreams)).toEqual(['remote', 'local'])
  expect(saved().upstreams).not.toHaveProperty('new')
  expect(JSON.stringify(after)).not.toMatch(/http-secret|env-secret|unrelated-secret/)
})

it('composes full config and scoped saves against the latest API-saved configuration', async () => {
  const updated = {
    ...initial,
    security: {
      ...initial.security,
      llm: { ...initial.security.llm!, key: { plaintext: 'updated-provider-key' } },
    },
  }
  const response = await service.app.request(`${origin}/api/config`, {
    method: 'POST',
    headers,
    body: JSON.stringify(updated),
  })
  expect(response.status).toBe(200)
  expect((await post({ action: 'delete', name: 'remote' })).status).toBe(200)
  expect(saved().security).toEqual(updated.security)
  const configResponse = await service.app.request(`${origin}/api/config`, { headers })
  const config = await configResponse.json()
  expect(config.upstreams).not.toHaveProperty('remote')
  expect(config.security.llm.key).toEqual({ plaintext: '[redacted]' })
  expect(JSON.stringify(config)).not.toContain('updated-provider-key')
})

it('allows explicit credential replacement and removal without affecting other secrets', async () => {
  expect(
    (
      await post({
        action: 'edit',
        name: 'remote',
        upstream: {
          transport: 'http',
          url: 'https://example.com/mcp',
          token: { keychain: 'replacement' },
          disabled: true,
        },
      })
    ).status,
  ).toBe(200)
  expect(saved().upstreams.remote).toHaveProperty('token', { keychain: 'replacement' })
  expect(
    (
      await post({
        action: 'edit',
        name: 'remote',
        upstream: { transport: 'http', url: 'https://example.com/mcp', disabled: true },
      })
    ).status,
  ).toBe(200)
  expect(saved().upstreams.remote).not.toHaveProperty('token')
  expect(saved().upstreams.local).toEqual(initial.upstreams.local)
})

it.each([
  { action: 'add', name: 'remote', upstream: initial.upstreams.remote },
  { action: 'edit', name: 'missing', upstream: initial.upstreams.remote },
  { action: 'delete', name: 'missing' },
  { action: 'delete', name: 'toString' },
  { action: 'add', name: 'bad name', upstream: initial.upstreams.remote },
  { action: 'add', name: 'new', upstream: { transport: 'http', url: 'http://remote.example/mcp' } },
  {
    action: 'add',
    name: 'new',
    upstream: { transport: 'http', url: 'https://example.com', token: { plaintext: '[redacted]' } },
  },
  {
    action: 'edit',
    name: 'local',
    upstream: { transport: 'stdio', command: 'node', env: { NEW: { plaintext: '[redacted]' } } },
  },
  {
    action: 'edit',
    name: 'remote',
    upstream: { transport: 'stdio', command: 'node', env: { TOKEN: { plaintext: '[redacted]' } } },
  },
  {
    action: 'edit',
    name: 'remote',
    upstream: { transport: 'http', url: 'https://example.com', extra: true },
  },
  { action: 'delete', name: 'remote', extra: true },
])('rejects invalid or ambiguous mutations without changing saved state (%j)', async (body) => {
  const before = await state()
  expect((await post(body)).status).toBe(400)
  expect(await state()).toEqual(before)
})

it('keeps saved state unchanged when persistence fails and can retry', async () => {
  mkdirSync(configFile)
  expect((await post({ action: 'delete', name: 'remote' })).status).toBe(400)
  expect((await state()).restartRequired).toBe(false)
  expect((await state()).upstreams).toHaveProperty('remote')
  rmSync(configFile, { recursive: true })
  expect((await post({ action: 'delete', name: 'remote' })).status).toBe(200)
  expect(saved().upstreams).not.toHaveProperty('remote')
})

it('requires same-origin JSON mutations', async () => {
  expect(
    (
      await post(
        { action: 'delete', name: 'remote' },
        { ...headers, Origin: 'https://attacker.example' },
      )
    ).status,
  ).toBe(403)
  expect(
    (
      await post(
        { action: 'delete', name: 'remote' },
        { Host: headers.Host, Origin: '', 'Content-Type': 'application/json' },
      )
    ).status,
  ).toBe(403)
  expect((await state()).restartRequired).toBe(false)
})
