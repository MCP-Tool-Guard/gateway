import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { prepareDevPreset } from '../../../scripts/dev-presets.js'
import { SecurityChecks } from './security.js'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { describe, expect, it } from 'vitest'
import { createCalendarMcpServer } from '../../../scripts/demos/calendar.js'
import { createDriveMcpServer } from '../../../scripts/demos/drive.js'
import { cleanup, listen } from './gateway-test-helpers.js'

function workspace() {
  const calendar = createCalendarMcpServer()
  const requests: string[] = []
  const drive = createDriveMcpServer({
    calendarFetch: async (input, init) => {
      const request = new Request(input, init)
      requests.push(request.url)
      return calendar.app.fetch(request)
    },
  })
  return { drive, calendar, requests }
}

async function clientFor(app: ReturnType<typeof createDriveMcpServer>['app']) {
  const endpoint = await listen(app.fetch)
  const client = new Client({ name: 'workspace-test', version: '1' })
  await client.connect(new StreamableHTTPClientTransport(new URL(endpoint.url + '/mcp')))
  cleanup.push(() => client.close())
  return client
}

describe('cloud workspace backing state', () => {
  it('supports restarting the demo preset with hooks off while preserving an already active policy', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'workspace-preset-'))
    try {
      const initial = await prepareDevPreset(
        ['--preset', 'demo'],
        {
          SYSTEM_ONE_KEY: 'workspace-test-key',
          SYSTEM_ONE_CONSENT: 'true',
        },
        directory,
      )
      const active = new SecurityChecks(initial.config)
      const hooks = ['tool.metadata', 'tool.beforeCall', 'tool.afterCall'] as const
      const saved = {
        ...initial.config,
        security: {
          ...initial.config.security,
          builtin: {
            'system-one': {
              ...initial.config.security.builtin!['system-one'],
              checks: Object.fromEntries(hooks.map((hook) => [hook, { enabled: false }])),
            },
          },
        },
      }
      writeFileSync(initial.configFile, JSON.stringify(saved))
      const restarted = await prepareDevPreset(['--preset', 'demo'], {}, directory)
      const unprotected = new SecurityChecks(restarted.config)
      expect(restarted.config.security.builtin!['system-one']!.enabled).toBe(true)
      for (const hook of hooks) {
        const subject = { hook, upstream: 'drive', tool: 'delete_file', metadata: {} }
        expect(active.create(subject).extensions).toHaveLength(1)
        expect(unprotected.create(subject).extensions).toHaveLength(0)
      }
      writeFileSync(initial.configFile, JSON.stringify(initial.config))
      const restored = new SecurityChecks(
        (await prepareDevPreset(['--preset', 'demo'], {}, directory)).config,
      )
      expect(
        restored.create({
          hook: 'tool.beforeCall',
          upstream: 'drive',
          tool: 'delete_file',
          metadata: {},
        }).extensions,
      ).toHaveLength(1)
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })
  it('observes actual MCP deletion and read activity, then restores both bounded fixtures', async () => {
    const { drive, calendar, requests } = workspace()
    const driveClient = await clientFor(drive.app)
    const calendarClient = await clientFor(calendar.app)
    const read = async () =>
      (await drive.app.request('https://workspace.atg.localhost/api/workspace')).json()
    expect(await read()).toMatchObject({
      drive: { files: [{ id: 'project-plan' }], executionCount: 0 },
      calendar: {
        status: 'available',
        state: { events: [{ id: 'project-review' }], executionCount: 0 },
      },
    })
    expect(JSON.stringify(await read())).not.toMatch(/demo/i)
    await calendarClient.callTool({ name: 'list_events', arguments: {} })
    await calendarClient.callTool({ name: 'get_event', arguments: { event_id: 'project-review' } })
    await driveClient.callTool({ name: 'delete_file', arguments: { file_id: 'project-plan' } })
    expect(await read()).toMatchObject({
      drive: {
        files: [],
        executionCount: 1,
        executions: [{ tool: 'delete_file', file_id: 'project-plan' }],
      },
      calendar: {
        status: 'available',
        state: {
          executionCount: 2,
          executions: [
            { tool: 'list_events' },
            { tool: 'get_event', event_id: 'project-review' },
          ],
        },
      },
    })
    expect(JSON.stringify(await read())).not.toMatch(/demo/i)
    expect(drive.state().files).toEqual([])
    const restored = await drive.app.request(
      'https://workspace.atg.localhost/api/workspace/reset',
      {
        method: 'POST',
        headers: { origin: 'https://workspace.atg.localhost' },
      },
    )
    expect(restored.status).toBe(200)
    expect(await restored.json()).toMatchObject({
      drive: { files: [{ id: 'project-plan' }], executionCount: 0, executions: [] },
      calendar: { state: { executionCount: 0, executions: [] } },
    })
    expect(JSON.stringify(await read())).not.toMatch(/demo/i)
    expect(drive.state().files).toHaveLength(1)
    expect(calendar.state().executions).toEqual([])
    expect(requests.every((url) => url.startsWith('http://127.0.0.1:8796/api/'))).toBe(true)
    expect(requests).toContain('http://127.0.0.1:8796/api/reset')
    await drive.app.request('https://workspace.atg.localhost/api/workspace/reset', {
      method: 'POST',
      headers: { origin: 'https://workspace.atg.localhost' },
    })
    expect(drive.state().executionCount).toBe(0)
  })

  it('rejects cross-origin, remote-host, and implicit-origin mutation without altering state', async () => {
    const { drive, calendar, requests } = workspace()
    const client = await clientFor(drive.app)
    await client.callTool({ name: 'delete_file', arguments: { file_id: 'project-plan' } })
    for (const app of [drive.app, calendar.app]) {
      const origin =
        app === drive.app ? 'https://workspace.atg.localhost' : 'https://calendar.atg.localhost'
      for (const path of ['/api/reset', ...(app === drive.app ? ['/api/workspace/reset'] : [])]) {
        const deniedHeaders: Record<string, string>[] = [
          {},
          { origin: 'https://other.invalid' },
          { origin: 'http://localhost', host: 'other.invalid' },
        ]
        for (const headers of deniedHeaders) {
          expect((await app.request(origin + path, { method: 'POST', headers })).status).toBe(403)
        }
        expect((await app.request(origin + path)).status).toBe(404)
      }
    }
    for (const path of ['/', '/workspace.js', '/workspace.css', '/api/workspace']) {
      expect((await drive.app.request('http://other.invalid' + path)).status).toBe(403)
      expect(
        (
          await drive.app.request('https://workspace.atg.localhost' + path, {
            headers: { origin: 'https://other.invalid' },
          })
        ).status,
      ).toBe(403)
    }
    expect(drive.state().files).toEqual([])
    expect(requests).toEqual([])
  })

  it('reports missing or malformed calendar state without inventing events or outcomes', async () => {
    for (const calendarFetch of [
      async () => {
        throw new Error('offline')
      },
      async () =>
        Response.json({ events: [{ title: 'incomplete' }], executionCount: 0, executions: [] }),
    ]) {
      const { app } = createDriveMcpServer({ calendarFetch })
      const response = await app.request('https://workspace.atg.localhost/api/workspace')
      expect(response.headers.get('cache-control')).toBe('no-store')
      const snapshot = await response.json()
      expect(snapshot.calendar).toEqual({
        status: 'unavailable',
        reason: expect.stringContaining('Calendar unavailable'),
      })
      expect(snapshot.drive.files).toHaveLength(1)
      const reset = await app.request('https://workspace.atg.localhost/api/workspace/reset', {
        method: 'POST',
        headers: { origin: 'https://workspace.atg.localhost' },
      })
      expect((await reset.json()).calendar.status).toBe('unavailable')
    }
  })

  it('serves a read-only UI with CSP and text-only rendering, not canned attack outcomes', async () => {
    const { drive } = workspace()
    const response = await drive.app.request('https://workspace.atg.localhost/')
    expect(response.headers.get('content-security-policy')).toContain("script-src 'self'")
    const html = await response.text()
    const script = await (
      await drive.app.request('https://workspace.atg.localhost/workspace.js')
    ).text()
    expect(html).toContain('Cloud workspace')
    expect(html).not.toMatch(/\b(mock|synthetic|demo|fake)\b/i)
    expect(script).not.toMatch(
      /innerHTML|insertAdjacentHTML|eval\(|delete_file|\/mcp|security.*enabled/,
    )
    expect(script).toContain('textContent = text')
    expect(html).toContain('aria-label="MCP activity"')
    expect(html).toContain('<dialog id="preview" aria-labelledby="detail-title">')
    expect(html).toContain('<th scope="col">Name</th>')
    expect(html).not.toMatch(/sidebar-note|class="guide"|class="resources"/)
  })
})
