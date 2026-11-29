import { describe, expect, it } from 'vitest'
import { devOrigins, requestOrigin, sameOriginRequest, type AppRole } from './origin-policy.js'
import { createHttpBoundary } from './dashboard-http.js'
import { createDriveMcpServer } from '../../../scripts/demos/drive.js'
import { createCalendarMcpServer } from '../../../scripts/demos/calendar.js'
import { createEmailMcpServer } from '../../email-mcp-demo/src/index.js'

const apps = {
  gateway: () =>
    createHttpBoundary({ version: 2, port: 8787, upstreams: {}, security: { extensions: {} } }),
  drive: () => createDriveMcpServer().app,
  calendar: () => createCalendarMcpServer().app,
  email: () => createEmailMcpServer().app,
}

describe('exact per-app development origins', () => {
  it.each(Object.keys(devOrigins) as AppRole[])(
    'pairs Host and Origin for %s without trusting scheme headers',
    (role) => {
      const { name, port } = devOrigins[role]
      const host = `${name}.localhost`
      expect(requestOrigin(host, role, port)).toBe(`https://${host}`)
      for (const privateHost of [`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`]) {
        expect(sameOriginRequest(privateHost, `http://${privateHost}`, role, port)).toBe(true)
        expect(sameOriginRequest(privateHost, `https://${privateHost}`, role, port)).toBe(false)
        expect(sameOriginRequest(privateHost, `https://${host}`, role, port)).toBe(false)
      }
      for (const badHost of [
        `${host}:443`,
        `${host}:1355`,
        `${host}.evil`,
        `127.0.0.1:${port + 1}`,
        'evil.invalid',
      ])
        expect(sameOriginRequest(badHost, `https://${badHost}`, role, port)).toBe(false)
      for (const badOrigin of [
        'null',
        `http://${host}`,
        `https://${host}:443`,
        `https://${host}:1355`,
        `https://${host}/`,
        'https://sibling.atg.localhost',
      ])
        expect(sameOriginRequest(host, badOrigin, role, port)).toBe(false)
      expect(sameOriginRequest(host, undefined, role, port)).toBe(true)
      expect(sameOriginRequest(host, undefined, role, port, true)).toBe(false)
    },
  )

  it.each(Object.keys(apps) as (keyof typeof apps)[])(
    'enforces canonical origin on the actual %s boundary',
    async (role) => {
      const app = apps[role]()
      const { name, port } = devOrigins[role]
      const host = `${name}.localhost`
      const path = '/health'
      const send = (headers: Record<string, string> = {}) =>
        app.request(`http://${host}${path}`, { headers: { host, ...headers } })
      expect((await send()).status).toBe(200)
      expect((await send({ origin: `https://${host}` })).status).toBe(200)
      expect(
        (
          await app.request(`http://127.0.0.1:${port}${path}`, {
            headers: { host: `127.0.0.1:${port}` },
          })
        ).status,
      ).toBe(200)
      for (const headers of [
        { origin: `http://${host}` },
        { origin: 'null' },
        { origin: `http://127.0.0.1:${port}` },
        { origin: 'https://chat.atg.localhost' },
        { host: `${host}:443`, origin: `https://${host}` },
        { host: 'evil.invalid', 'x-forwarded-host': host, 'x-forwarded-proto': 'https' },
        { origin: `http://${host}`, 'x-forwarded-proto': 'http' },
      ] as Record<string, string>[])
        expect((await send(headers)).status).toBe(403)
      expect(
        (
          await send({
            origin: `https://${host}`,
            'x-forwarded-host': 'evil.invalid',
            'x-forwarded-proto': 'http',
          })
        ).status,
      ).toBe(200)
    },
  )

  it.each(['drive', 'calendar'] as const)(
    'requires explicit canonical origin for %s reset',
    async (role) => {
      const app = apps[role]()
      const origin = `https://${devOrigins[role].name}.localhost`
      for (const headers of [
        {},
        { origin: 'null' },
        { origin: 'https://chat.atg.localhost' },
      ] as Record<string, string>[])
        expect((await app.request(origin + '/api/reset', { method: 'POST', headers })).status).toBe(
          403,
        )
      expect(
        (await app.request(origin + '/api/reset', { method: 'POST', headers: { origin } })).status,
      ).toBe(200)
    },
  )
})
