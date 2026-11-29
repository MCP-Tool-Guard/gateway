import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
const native = vi.hoisted(() => ({ load: vi.fn(), read: vi.fn(), write: vi.fn(), delete: vi.fn() }))
vi.mock('@napi-rs/keyring', () => {
  native.load()
  return {
    AsyncEntry: class {
      getPassword = native.read
      setPassword = native.write
      deletePassword = native.delete
    },
  }
})
let directory: string
let path: string
const argv = process.argv
const exitCode = process.exitCode
beforeEach(() => {
  vi.resetModules()
  vi.resetAllMocks()
  directory = mkdtempSync(join(tmpdir(), 'atg-cli-test-'))
  path = join(directory, 'config.json')
  vi.stubEnv('ATG_CONFIG', path)
  vi.spyOn(process.stdout, 'write').mockReturnValue(true)
  vi.spyOn(process.stderr, 'write').mockReturnValue(true)
  process.exitCode = 0
  writeFileSync(
    path,
    JSON.stringify({
      version: 2,
      port: 18997,
      upstreams: { hosted: { transport: 'http', url: 'https://upstream.invalid/mcp' } },
      security: { extensions: {} },
    }),
    { mode: 0o600 },
  )
})
afterEach(() => {
  process.argv = argv
  process.exitCode = exitCode
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
  rmSync(directory, { recursive: true, force: true })
})
async function run(args: string[], token = 'synthetic-private-token') {
  vi.resetModules()
  vi.spyOn(process.stdin, Symbol.asyncIterator).mockImplementation(async function* () {
    yield Buffer.from(token)
    return undefined
  })
  process.argv = ['node', 'atg', ...args]
  process.exitCode = 0
  await import('./cli.js')
  expect(vi.mocked(process.stderr.write).mock.calls.flat().join('')).not.toContain(token)
  expect(vi.mocked(process.stdout.write).mock.calls.flat().join('')).not.toContain(token)
}
const config = () => JSON.parse(readFileSync(path, 'utf8'))
describe('CLI credentials and v2 security configuration', () => {
  it('sets explicit selected and all coverage for builtin and external extensions', async () => {
    await run([
      'se',
      'add',
      'checker',
      '--transport',
      'http',
      '--endpoint',
      'https://checker.invalid',
      '--hooks',
      'tool.metadata',
    ])
    const tools = [
      { upstream: 'hosted', tool: 'run' },
      { upstream: 'future', tool: 'run' },
    ]
    for (const name of ['system-one', 'checker']) {
      await run(['se', 'scope', name, '--selected', JSON.stringify(tools)])
      const read = () =>
        name === 'system-one' ? config().security.builtin[name] : config().security.extensions[name]
      expect(read().toolScope).toEqual({ mode: 'selected', tools })
      await run(['se', 'scope', name, '--selected', '[]'])
      expect(read().toolScope).toEqual({ mode: 'selected', tools: [] })
      await run(['se', 'scope', name, '--all'])
      expect(read().toolScope).toEqual({ mode: 'all' })
      await run(['se', 'scope', name, '--selected', JSON.stringify([tools[0], tools[0]])])
      expect(process.exitCode).toBe(1)
      expect(read().toolScope).toEqual({ mode: 'all' })
    }
  })
  it('reports default System One setup, persists disable and requires explicit setup to enable', async () => {
    await run(['se', 'list'])
    expect(process.stdout.write).toHaveBeenCalledWith(expect.stringContaining('setup required'))
    await run(['se', 'disable', 'system-one'])
    expect(config().security.builtin['system-one'].enabled).toBe(false)
    await run(['se', 'enable', 'system-one'])
    expect(process.exitCode).toBe(1)
    expect(config().security.builtin['system-one'].enabled).toBe(false)
    expect(process.stderr.write).toHaveBeenCalledWith(expect.stringContaining('consent:true'))
    const value = config()
    value.security.builtin['system-one'] = {
      enabled: false,
      key: { plaintext: 'synthetic-private-token' },
      consent: true,
    }
    writeFileSync(path, JSON.stringify(value))
    await run(['se', 'enable', 'system-one'])
    expect(process.exitCode).toBe(0)
    expect(config().security.builtin['system-one'].enabled).toBe(true)
    await run(['se', 'list'])
    expect(process.stdout.write).toHaveBeenCalledWith(
      expect.stringContaining('key resolved at startup'),
    )
    expect(native.load).not.toHaveBeenCalled()
  })
  it.each(['enable', 'disable'])('rejects the old built-in CLI name for %s', async (action) => {
    const before = readFileSync(path, 'utf8')
    await run(['se', action, 'd3'])
    expect(process.exitCode).toBe(1)
    expect(readFileSync(path, 'utf8')).toBe(before)
  })
  it('prints actionable startup instructions without credentials or silent fallback', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 404 }))
    await run(['serve'])
    expect(process.exitCode).toBe(1)
    expect(process.stderr.write).toHaveBeenCalledWith(
      expect.stringContaining('se disable system-one'),
    )
    expect(process.stderr.write).toHaveBeenCalledWith(expect.stringContaining('consent:true'))
    expect(native.load).not.toHaveBeenCalled()
  })
  it('reserves the system-one identity for built-in controls', async () => {
    await run([
      'se',
      'add',
      'system-one',
      '--transport',
      'http',
      '--endpoint',
      'https://example.invalid',
      '--hooks',
      'tool.metadata',
    ])
    expect(process.exitCode).toBe(1)
    expect(config().security.extensions).toEqual({})
  })
  it('stores explicit plaintext without native loading and with restrictive permissions', async () => {
    await run(['mcp', 'login', 'hosted', '--plaintext'])
    expect(process.exitCode).toBe(0)
    expect(config().upstreams.hosted.token).toEqual({ plaintext: 'synthetic-private-token' })
    if (process.platform !== 'win32') expect(statSync(path).mode & 0o777).toBe(0o600)
    expect(native.load).not.toHaveBeenCalled()
  })
  it('uses explicit keychain storage without flags and removes the referenced entry', async () => {
    await run(['mcp', 'login', 'hosted'])
    expect(process.exitCode).toBe(0)
    expect(native.write).toHaveBeenCalledWith('synthetic-private-token')
    expect(config().upstreams.hosted.token).toEqual({ keychain: 'mcp:hosted' })
    await run(['mcp', 'logout', 'hosted'])
    expect(native.delete).toHaveBeenCalledTimes(1)
    expect(config().upstreams.hosted.token).toBeUndefined()
  })
  it('supports extension CRUD, partial edits and secret-free list output', async () => {
    await run([
      'se',
      'add',
      'human',
      '--transport',
      'http',
      '--endpoint',
      'http://127.0.0.1:8790/check',
      '--hooks',
      'tool.beforeCall,tool.afterCall',
    ])
    expect(process.exitCode).toBe(0)
    expect(config().security.extensions.human).toMatchObject({
      transport: 'http',
      hooks: ['tool.beforeCall', 'tool.afterCall'],
    })
    await run(['se', 'edit', 'human', '--hooks', 'tool.metadata'])
    expect(config().security.extensions.human).toMatchObject({
      endpoint: 'http://127.0.0.1:8790/check',
      hooks: ['tool.metadata'],
    })
    await run(['se', 'list'])
    expect(process.stdout.write).toHaveBeenCalledWith(
      'human\thttp\ttool.metadata\t{"mode":"all"}\n',
    )
    await run(['se', 'remove', 'human'])
    expect(config().security.extensions).toEqual({})
  })
  it('reads optional demo provider keys only from stdin and allows removal with NLIP registrations', async () => {
    await run(['llm', 'set', '--endpoint', 'https://llm.example/v1', '--model', 'model'])
    expect(config().security.llm.key).toEqual({ plaintext: 'synthetic-private-token' })
    await run([
      'se',
      'add',
      'nlip',
      '--transport',
      'nlip',
      '--endpoint',
      'http://127.0.0.1:8791',
      '--hooks',
      'tool.beforeCall',
    ])
    expect(process.exitCode).toBe(0)
    await run(['llm', 'remove'])
    expect(process.exitCode).toBe(0)
    expect(config().security.llm).toBeUndefined()
    expect(config().security.extensions.nlip.transport).toBe('nlip')
    expect(native.load).not.toHaveBeenCalled()
  })
  it('registers NLIP without a gateway model and documents separate invocation', async () => {
    await run([
      'se',
      'add',
      'resource',
      '--transport',
      'nlip',
      '--endpoint',
      'http://127.0.0.1:8791/nlip',
      '--hooks',
      'tool.beforeCall',
    ])
    expect(process.exitCode).toBe(0)
    expect(config().security.llm).toBeUndefined()
    expect(config().security.extensions.resource.transport).toBe('nlip')
    await run(['--help'])
    const output = vi.mocked(process.stdout.write).mock.calls.flat().join('')
    expect(output).toContain(
      'Gateway checks and NLIP registration do not require or use this provider',
    )
    expect(output).toContain('Invoke separately with a fresh request')
    expect(output).not.toMatch(/pending calls|held results|resume_call|submit_context/)
  })
  it.each([
    [
      'se',
      'add',
      'invalid',
      '--transport',
      'http',
      '--endpoint',
      'http://remote.invalid',
      '--hooks',
      'tool.beforeCall',
    ],
    [
      'se',
      'add',
      'invalid',
      '--transport',
      'http',
      '--endpoint',
      'https://remote.invalid',
      '--hooks',
      'tool.beforeCall',
      '--token',
      'synthetic-private-token',
    ],
    [
      'llm',
      'set',
      '--endpoint',
      'https://remote.invalid',
      '--model',
      'test',
      '--key',
      'synthetic-private-token',
    ],
    ['se', 'remove', 'missing'],
  ])('rejects invalid options without writing config (%j)', async (...args) => {
    const before = readFileSync(path, 'utf8')
    await run(args)
    expect(process.exitCode).toBe(1)
    expect(readFileSync(path, 'utf8')).toBe(before)
  })
})
