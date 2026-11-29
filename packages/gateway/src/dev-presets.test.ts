import { spawnSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { prepareDevPreset, selectDevPreset } from '../../../scripts/dev-presets.js'
import { stateDirectory } from './config.js'

const keyring = vi.hoisted(() => ({ read: vi.fn() }))
vi.mock('@napi-rs/keyring', () => ({
  AsyncEntry: class {
    getPassword = keyring.read
  },
}))
let directory: string
const consentEnvironment = {
  SYSTEM_ONE_KEY: 'synthetic-system-one-key',
  SYSTEM_ONE_CONSENT: 'true',
}
const demoUpstreams = {
  email: { transport: 'http', url: 'http://127.0.0.1:8794/mcp' },
  drive: { transport: 'http', url: 'http://127.0.0.1:8795/mcp' },
  calendar: { transport: 'http', url: 'http://127.0.0.1:8796/mcp' },
}
function save(path: string, config: unknown) {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, JSON.stringify(config, null, 2) + '\n')
}
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'atg-presets-'))
  keyring.read.mockReset()
})
afterEach(() => rmSync(directory, { recursive: true, force: true }))
const prepare = (args: readonly string[] = ['--preset', 'demo'], env: NodeJS.ProcessEnv = {}) =>
  prepareDevPreset(args, env, directory)

describe('dev preset topology', () => {
  it.each([[], ['--preset', 'demo']])(
    'runs email, drive, calendar and in-process System One for args %j',
    async (...args) => {
      const result = await prepare(args, consentEnvironment)
      expect(result.name).toBe('demo')
      expect(result.configFile).toBe(join(directory, '.local/builtin-demo/config.json'))
      expect(result.preset.services).toEqual(['email', 'drive', 'calendar', 'gateway', 'web'])
      expect(result.config).toEqual({
        version: 2,
        port: 8787,
        upstreams: demoUpstreams,
        security: {
          builtin: {
            'system-one': {
              enabled: true,
              key: { plaintext: consentEnvironment.SYSTEM_ONE_KEY },
              consent: true,
            },
          },
          extensions: {},
        },
      })
      if (process.platform !== 'win32') {
        expect(statSync(result.configFile).mode & 0o777).toBe(0o600)
        expect(statSync(dirname(result.configFile)).mode & 0o777).toBe(0o700)
      }
    },
  )
})

describe('preset config and database isolation', () => {
  it('allows an explicit isolated ATG_CONFIG for demo', async () => {
    const path = join(directory, 'custom-demo/config.json')
    const result = await prepare(['--preset', 'demo'], {
      ...consentEnvironment,
      ATG_CONFIG: path,
    })
    expect(result.configFile).toBe(path)
    expect(result.childEnvironment.ATG_CONFIG).toBe(path)
    expect(existsSync(join(directory, '.local'))).toBe(false)
    expect(stateDirectory(path)).toBe(join(dirname(path), 'state'))
  })

  it.each([{ present: [] as string[] }, { present: ['drive'] }, { present: ['calendar'] }])(
    'adds only missing call demos to an old email config with existing $present',
    async ({ present }) => {
      const result = await prepare(['--preset', 'demo'], consentEnvironment)
      const config = JSON.parse(readFileSync(result.configFile, 'utf8'))
      for (const name of ['drive', 'calendar'])
        if (!present.includes(name)) delete config.upstreams[name]
      config.security.builtin['system-one'].model = 'saved-model'
      config.security.builtin['system-one'].checks = { 'tool.beforeCall': { enabled: false } }
      config.security.builtin['system-one'].toolScope = { mode: 'selected', tools: [] }
      const text =
        '// Keep my GUI edits and provider key\n' + JSON.stringify(config, null, 2) + '\n'
      writeFileSync(result.configFile, text)
      const restored = await prepare(['--preset', 'demo'], {
        SYSTEM_ONE_KEY: 'must-not-replace-saved-key',
      })
      expect(restored.config.upstreams).toEqual(demoUpstreams)
      expect(restored.config.security).toEqual(config.security)
      const migrated = readFileSync(result.configFile, 'utf8')
      expect(migrated).toContain('// Keep my GUI edits and provider key')
      expect(migrated.slice(migrated.indexOf('"security"'))).toBe(
        text.slice(text.indexOf('"security"')),
      )
      expect(migrated).not.toContain('must-not-replace-saved-key')
      await prepare()
      expect(readFileSync(result.configFile, 'utf8')).toBe(migrated)
      if (process.platform !== 'win32') expect(statSync(result.configFile).mode & 0o777).toBe(0o600)
    },
  )

  it.each(['drive', 'calendar'])(
    'preserves conflicting custom %s upstream and reports its expected endpoint',
    async (upstream) => {
      const result = await prepare(['--preset', 'demo'], consentEnvironment)
      const config = JSON.parse(readFileSync(result.configFile, 'utf8'))
      delete config.upstreams.drive
      delete config.upstreams.calendar
      config.upstreams[upstream] = { transport: 'http', url: 'https://custom.invalid/mcp' }
      save(result.configFile, config)
      const before = readFileSync(result.configFile, 'utf8')
      await expect(prepare()).rejects.toThrow(
        new RegExp(`upstream ${upstream} conflicts.*127\\.0\\.0\\.1`),
      )
      expect(readFileSync(result.configFile, 'utf8')).toBe(before)
    },
  )

  it.each(['consent', 'topology', 'credential'])(
    'does not persist additions if %s validation fails',
    async (failure) => {
      const result = await prepare(['--preset', 'demo'], consentEnvironment)
      const config = JSON.parse(readFileSync(result.configFile, 'utf8'))
      delete config.upstreams.drive
      delete config.upstreams.calendar
      if (failure === 'consent') config.security.builtin['system-one'].consent = false
      if (failure === 'credential')
        config.security.builtin['system-one'].key = { keychain: 'missing' }
      if (failure === 'topology')
        config.upstreams.custom = { transport: 'http', url: 'https://custom.invalid/mcp' }
      save(result.configFile, config)
      const before = readFileSync(result.configFile, 'utf8')
      keyring.read.mockRejectedValue(new Error('missing'))
      await expect(prepare()).rejects.toThrow()
      expect(readFileSync(result.configFile, 'utf8')).toBe(before)
    },
  )

  it('preserves edits made while resolving the saved credential instead of overwriting them with migration', async () => {
    const result = await prepare(['--preset', 'demo'], consentEnvironment)
    const config = JSON.parse(readFileSync(result.configFile, 'utf8'))
    delete config.upstreams.drive
    delete config.upstreams.calendar
    config.security.builtin['system-one'].key = { keychain: 'saved-demo-key' }
    save(result.configFile, config)
    let edited = ''
    keyring.read.mockImplementation(async () => {
      config.security.builtin['system-one'].model = 'edited-while-starting'
      edited = '// New GUI edit\n' + JSON.stringify(config) + '\n'
      writeFileSync(result.configFile, edited)
      return 'synthetic-keychain-value'
    })
    await expect(prepare()).rejects.toThrow(/config changed during startup/)
    expect(readFileSync(result.configFile, 'utf8')).toBe(edited)
    keyring.read.mockResolvedValue('synthetic-keychain-value')
    const retry = await prepare()
    expect(retry.config.upstreams).toEqual(demoUpstreams)
    expect(retry.config.security).toEqual(config.security)
    expect(readFileSync(result.configFile, 'utf8')).not.toContain('synthetic-keychain-value')
  })

  it('preserves builtin phase and scope edits without disabling the master', async () => {
    const result = await prepare(['--preset', 'demo'], consentEnvironment)
    const config = JSON.parse(readFileSync(result.configFile, 'utf8'))
    config.security.builtin['system-one'].toolScope = { mode: 'selected', tools: [] }
    config.security.builtin['system-one'].checks = {
      'tool.metadata': { enabled: false },
      'tool.beforeCall': { toolScope: { mode: 'selected', tools: [] } },
    }
    save(result.configFile, config)
    const before = readFileSync(result.configFile, 'utf8')
    const restored = await prepare(['--preset', 'demo'], { SYSTEM_ONE_KEY: 'ignored-new-key' })
    expect(restored.config).toEqual(config)
    expect(readFileSync(result.configFile, 'utf8')).toBe(before)
  })

  it('rejects disabling builtin System One instead of silently changing the demo', async () => {
    const result = await prepare(['--preset', 'demo'], consentEnvironment)
    const config = JSON.parse(readFileSync(result.configFile, 'utf8'))
    config.security.builtin['system-one'].enabled = false
    save(result.configFile, config)
    await expect(prepare(['--preset', 'demo'], consentEnvironment)).rejects.toThrow(
      /requires a System One key and explicit consent/,
    )
    expect(JSON.parse(readFileSync(result.configFile, 'utf8'))).toEqual(config)
  })

  it('rejects dashboard-incompatible ports', async () => {
    const result = await prepare(['--preset', 'demo'], consentEnvironment)
    save(result.configFile, { ...result.config, port: 9999 })
    await expect(prepare()).rejects.toThrow(/port 8787/)
  })
})

describe('builtin demo credential and consent bootstrap', () => {
  it.each([
    {},
    { SYSTEM_ONE_KEY: 'synthetic-key' },
    { SYSTEM_ONE_CONSENT: 'true' },
    { SYSTEM_ONE_KEY: 'synthetic-key', SYSTEM_ONE_CONSENT: 'false' },
    { SYSTEM_ONE_KEY: 'synthetic-key', SYSTEM_ONE_CONSENT: 'TRUE' },
    { SYSTEM_ONE_KEY: ' ', SYSTEM_ONE_CONSENT: 'true' },
  ])('fails visibly without explicit complete setup %j and writes no config', async (env) => {
    await expect(prepare(['--preset', 'demo'], env)).rejects.toThrow(
      /SYSTEM_ONE_KEY and SYSTEM_ONE_CONSENT=true/,
    )
    expect(existsSync(join(directory, '.local/builtin-demo/config.json'))).toBe(false)
  })

  it('strips provider environment variables from child processes', async () => {
    const result = await prepare(['--preset', 'demo'], {
      ...consentEnvironment,
      ATG_LLM_KEY: 'unused',
      UNRELATED: 'preserved',
    })
    expect(result.childEnvironment).toEqual({
      UNRELATED: 'preserved',
      ATG_CONFIG: result.configFile,
    })
  })
})

describe('launcher argument and preflight failures', () => {
  it.each([
    ['--preset'],
    ['--preset', 'nope'],
    ['demo'],
    ['--unknown'],
    ['--preset=demo'],
    ['--preset', 'demo', '--extra'],
    ['--preset', 'toString'],
  ])('rejects invalid arguments %j without creating config files', async (...args) => {
    expect(() => selectDevPreset(args, {}, directory)).toThrow(/Usage/)
    await expect(prepareDevPreset(args, {}, directory)).rejects.toThrow(/Usage/)
    expect(existsSync(join(directory, '.local'))).toBe(false)
  })

  it.each([
    { args: ['--preset', 'invalid'], message: /Usage/ },
    { args: ['--preset', 'demo'], message: /SYSTEM_ONE_KEY and SYSTEM_ONE_CONSENT=true/ },
  ])('reports actionable setup errors from the real entrypoint %j', ({ args, message }) => {
    const configFile = join(directory, 'isolated/config.json')
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      ATG_CONFIG: configFile,
      SYSTEM_ONE_CONSENT: 'false',
    }
    delete env.SYSTEM_ONE_KEY
    const result = spawnSync(
      process.execPath,
      ['--import', 'tsx', resolve('scripts/dev.ts'), ...args],
      {
        env,
        encoding: 'utf8',
        timeout: 10_000,
      },
    )
    expect(result.status).toBe(1)
    expect(result.stderr).toMatch(message)
    expect(result.stdout).not.toContain('Dashboard http')
    expect(existsSync(configFile)).toBe(false)
  })
})
