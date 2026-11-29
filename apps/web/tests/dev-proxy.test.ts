import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createServer, preview } from 'vite-plus'
import config from '../vite.config'

for (const mode of ['dev', 'preview'] as const) {
  test(`${mode} proxy rejects untrusted mutation origins before rewriting accepted requests`, async () => {
    const received: { method?: string; origin?: string }[] = []
    const backend = http.createServer((request, response) => {
      received.push({ method: request.method, origin: request.headers.origin })
      response.setHeader('Content-Type', 'application/json')
      response.end('{}')
    })
    await new Promise<void>((resolve) => backend.listen(0, '127.0.0.1', resolve))
    const address = backend.address()
    assert.ok(address && typeof address !== 'string')
    const port = 18892
    const proxy = config.server?.proxy?.['/api']
    assert.ok(proxy && typeof proxy !== 'string')
    const outDir = await mkdtemp(join(tmpdir(), 'atg-proxy-test-'))
    const options = {
      ...config,
      configFile: false as const,
      root: new URL('..', import.meta.url).pathname,
      build: { outDir },
      server: {
        ...config.server,
        port,
        proxy: { '/api': { ...proxy, target: `http://127.0.0.1:${address.port}` } },
      },
      preview: { ...config.preview, host: '127.0.0.1', port, strictPort: true },
    }
    const vite =
      mode === 'dev'
        ? await createServer(options).then(async (server) => {
            await server.listen()
            return server
          })
        : await preview(options)
    const send = (headers: Record<string, string>, method = 'POST', path = '/api/rescan') =>
      new Promise<number>((resolve, reject) => {
        const request = http.request(
          {
            host: '127.0.0.1',
            port,
            path,
            method,
            headers: { 'content-type': 'application/json', ...headers },
          },
          (response) => {
            response.resume()
            response.on('end', () => resolve(response.statusCode!))
          },
        )
        request.on('error', reject)
        request.end(method === 'GET' ? undefined : '{}')
      })
    try {
      for (const origin of [
        undefined,
        'null',
        'http://evil.example',
        `http://localhost:${port}`,
        `http://127.0.0.1:${port + 1}`,
        `http://127.0.0.1:${port}/`,
      ]) {
        assert.equal(await send(origin ? { origin } : {}), 403, String(origin))
      }
      for (const host of [`evil.example:${port}`, `127.0.0.1:${port + 1}`]) {
        assert.equal(await send({ host, origin: `http://${host}` }), 403)
      }
      for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
        assert.equal(await send({ origin: 'http://evil.example' }, method, '/api/upstreams'), 403)
      }
      assert.equal(await send({ origin: 'http://evil.example' }, 'POST', '/api%2frescan'), 403)
      assert.equal(received.length, 0, 'untrusted mutations must never reach the backend')
      for (const host of ['sibling.localhost', 'chat.atg.localhost', `atg.localhost:${port}`]) {
        assert.equal(await send({ host }, 'GET', '/'), 403)
      }
      for (const host of [`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`]) {
        assert.equal(await send({ host, origin: `http://${host}` }), 200)
      }
      assert.equal(await send({ host: 'atg.localhost', origin: 'https://atg.localhost' }), 200)
      assert.equal(
        await send({
          host: 'atg.localhost',
          origin: 'http://atg.localhost',
          'x-forwarded-proto': 'http',
        }),
        403,
      )
      assert.equal(await send({ host: 'atg.localhost', origin: 'https://chat.atg.localhost' }), 403)
      assert.equal(
        await send({
          host: 'atg.localhost',
          origin: 'https://atg.localhost',
          'x-forwarded-host': 'evil.invalid',
          'x-forwarded-proto': 'http',
        }),
        200,
      )
      assert.equal(await send({ host: 'atg.localhost:443', origin: 'https://atg.localhost' }), 403)
      assert.equal(received.length, 5)
      assert.ok(received.every((request) => request.origin === 'http://127.0.0.1:8787'))
      assert.equal(await send({}, 'GET', '/api/summary'), 200)
    } finally {
      await vite.close()
      await new Promise<void>((resolve) => backend.close(() => resolve()))
      await rm(outDir, { recursive: true, force: true })
    }
  })
}
