import { describe, expect, it, vi } from 'vitest'
import { resolve } from 'node:path'
import { configCandidates, configPath } from './config.js'
import { createGateway } from './server.js'
import { cleanup, configuration, service } from './gateway-test-helpers.js'

const controls = [
  'atg_begin_operation',
  'atg_operation_status',
  'atg_close_operation',
  'atg_open_session',
  'atg_send',
  'atg_session_status',
  'atg_close_session',
  'atg_invoke',
]

describe('ATG public identities', () => {
  it('advertises only ATG controls and rejects former product controls', async () => {
    const gateway = await service(configuration())
    expect(gateway.client.getServerVersion()?.name).toBe('agent-tool-gateway')
    const listing = await gateway.client.listTools()
    expect(listing.tools.map((tool) => tool.name)).toEqual(controls)
    expect(listing._meta).toHaveProperty('io.agent-tool-gateway/reports')
    expect(listing._meta).toHaveProperty('io.agent-tool-gateway/quarantined')
    for (const name of controls) {
      const formerName = name.replace('atg_', 'toolguard_')
      expect((await gateway.client.callTool({ name: formerName, arguments: {} })).isError).toBe(
        true,
      )
    }
    const begun = await gateway.client.callTool({
      name: 'atg_begin_operation',
      arguments: { goal: 'Inspect synthetic ATG identity' },
    })
    expect(begun.isError).not.toBe(true)
    expect(begun.structuredContent).toHaveProperty('operation_id')
  })

  it('exports the gateway factory and identifies its health service', async () => {
    const gateway = await createGateway(configuration(), { database: ':memory:' })
    cleanup.push(() => gateway.close())
    const response = await gateway.app.request('http://127.0.0.1:18870/health', {
      headers: { Host: '127.0.0.1:18870' },
    })
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ status: 'ok', service: 'agent-tool-gateway' })
  })

  it('uses only the new config override and default directory names', () => {
    vi.stubEnv('ATG_CONFIG', './atg-test-config.json')
    vi.stubEnv('TOOLGUARD_CONFIG', './former-product-config.json')
    expect(configPath()).toBe(resolve('./atg-test-config.json'))
    vi.stubEnv('ATG_CONFIG', '')
    expect(configPath()).not.toBe(resolve('./former-product-config.json'))
    expect(configCandidates({ XDG_CONFIG_HOME: '/xdg' }, '/home/test')).toEqual([
      '/xdg/atg/config.jsonc',
      '/xdg/atg/config.json',
      '/home/test/.config/atg/config.jsonc',
      '/home/test/.config/atg/config.json',
      '/home/test/.atg/config.jsonc',
      '/home/test/.atg/config.json',
    ])
  })
})
