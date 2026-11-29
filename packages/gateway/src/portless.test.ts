import { EventEmitter } from 'node:events'
import { beforeEach, expect, it, vi } from 'vitest'
import { ensureCanonicalProxy, registerDevAliases } from '../../../scripts/portless.js'

const fixture = vi.hoisted(() => ({
  url: 'https://atg.localhost',
  startCode: 0,
  routes: [] as Array<{ hostname: string; pid: number }>,
  removeCode: 0,
  calls: [] as Array<{ args: string[]; options: { env: Record<string, string | undefined> } }>,
}))
vi.mock('node:child_process', () => ({
  spawn: (
    _command: string,
    args: string[],
    options: { env: Record<string, string | undefined> },
  ) => {
    fixture.calls.push({ args, options })
    const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter() })
    queueMicrotask(() => {
      let code = args.includes('start') ? fixture.startCode : 0
      if (args.includes('get')) child.stdout.emit('data', JSON.stringify({ url: fixture.url }))
      if (args.includes('list'))
        child.stdout.emit('data', JSON.stringify({ routes: fixture.routes }))
      if (args.includes('--remove')) {
        const hostname = `${args.at(-1)}.localhost`
        const route = fixture.routes.find((r) => r.hostname === hostname && r.pid === 0)
        code = route ? fixture.removeCode : 1
        if (code === 0) fixture.routes = fixture.routes.filter((r) => r !== route)
      } else if (args.includes('alias')) {
        const hostname = `${args[3]}.localhost`
        fixture.routes = fixture.routes.filter((r) => r.hostname !== hostname)
        fixture.routes.push({ hostname, pid: 0 })
      }
      child.emit('exit', code)
    })
    return child
  },
}))
beforeEach(() => {
  fixture.url = 'https://atg.localhost'
  fixture.startCode = 0
  fixture.routes = []
  fixture.removeCode = 0
  fixture.calls = []
})
it('requests canonical TLS and verifies the actual authority before editing aliases', async () => {
  await ensureCanonicalProxy()
  expect(fixture.calls.map((c) => c.args)).toEqual([
    ['exec', 'portless', 'proxy', 'start', '--https', '--tld', 'localhost'],
    ['exec', 'portless', 'get', 'atg', '--no-worktree', '--json'],
  ])
  expect(fixture.calls[0]?.options.env).toMatchObject({
    PORTLESS_PORT: '443',
    PORTLESS_LAN: '0',
    PORTLESS_SYNC_HOSTS: '0',
  })
  expect(fixture.calls[0]?.options.env.PORTLESS_LAN_IP).toBeUndefined()
})
it.each(['http://atg.localhost:1355', 'https://atg.localhost:1356', 'https://atg.test'])(
  'rejects incompatible authority %s without changing routes or stopping a proxy',
  async (url) => {
    fixture.url = url
    await expect(registerDevAliases(['web'])).rejects.toThrow('pnpm dev:ports')
    expect(fixture.calls).toHaveLength(2)
    expect(fixture.calls.some((c) => c.args.includes('alias') || c.args.includes('stop'))).toBe(
      false,
    )
  },
)
it('does not edit aliases after the proxy rejects an explicit configuration mismatch', async () => {
  fixture.startCode = 1
  await expect(registerDevAliases(['web'])).rejects.toThrow('pnpm dev:ports')
  expect(fixture.calls).toHaveLength(1)
})
it('starts a fresh demo preset and can repeat without removing absent aliases', async () => {
  const roles = ['web', 'gateway', 'drive', 'calendar', 'email'] as const
  await registerDevAliases(roles)
  await registerDevAliases(roles)
  expect(fixture.routes).toHaveLength(5)
  expect(fixture.calls.some((c) => c.args.includes('--remove'))).toBe(false)
})
it('removes only disabled static ATG aliases, preserving managed and unrelated routes', async () => {
  fixture.routes = [
    { hostname: 'training.atg.localhost', pid: 0 },
    { hostname: 'approval.atg.localhost', pid: 123 },
    { hostname: 'chat.atg.localhost', pid: 0 },
    { hostname: 'other.localhost', pid: 0 },
  ]
  await registerDevAliases(['web'])
  expect(
    fixture.calls.filter((c) => c.args.includes('--remove')).map((c) => c.args.at(-1)),
  ).toEqual(['training.atg'])
  expect(fixture.routes.map((r) => r.hostname)).toEqual(
    expect.arrayContaining(['approval.atg.localhost', 'chat.atg.localhost', 'other.localhost']),
  )
})
it('still fails on real errors removing an existing alias', async () => {
  fixture.routes = [{ hostname: 'training.atg.localhost', pid: 0 }]
  fixture.removeCode = 2
  await expect(registerDevAliases(['web'])).rejects.toThrow('Portless exited 2')
})
