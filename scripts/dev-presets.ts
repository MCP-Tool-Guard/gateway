import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { applyEdits, modify } from 'jsonc-parser'
import { dirname, resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { loadConfig, validateConfig, type Config } from '../packages/gateway/src/config.js'
import { resolveSecret } from '../packages/gateway/src/secrets.js'

type Environment = NodeJS.ProcessEnv
export type Service = 'email' | 'drive' | 'calendar' | 'gateway' | 'web'
type Preset = {
  configPath: string
  services: readonly Service[]
  config: (env: Environment, directory: string) => Config
}
const callDemoUpstreams = {
  drive: { transport: 'http' as const, url: 'http://127.0.0.1:8795/mcp' },
  calendar: { transport: 'http' as const, url: 'http://127.0.0.1:8796/mcp' },
}
const builtinDemoUpstreams = {
  email: { transport: 'http' as const, url: 'http://127.0.0.1:8794/mcp' },
  ...callDemoUpstreams,
}
const setupMessage =
  'Demo requires a System One key and explicit consent for non-confidential data. On first launch set SYSTEM_ONE_KEY and SYSTEM_ONE_CONSENT=true. Existing demo configs must be edited directly. No consent is assumed.'

export const devPresets = {
  demo: {
    configPath: '.local/builtin-demo/config.json',
    services: ['email', 'drive', 'calendar', 'gateway', 'web'],
    config: (env) => {
      if (!env.SYSTEM_ONE_KEY?.trim() || env.SYSTEM_ONE_CONSENT !== 'true')
        throw new Error(setupMessage)
      return {
        version: 2,
        port: 8787,
        upstreams: builtinDemoUpstreams,
        security: {
          builtin: {
            'system-one': {
              enabled: true,
              key: { plaintext: env.SYSTEM_ONE_KEY },
              consent: true,
            },
          },
          extensions: {},
        },
      }
    },
  },
} as const satisfies Record<string, Preset>
export type PresetName = keyof typeof devPresets

export function selectDevPreset(
  args: readonly string[],
  env: Environment,
  directory = process.cwd(),
) {
  let name: PresetName = 'demo'
  if (args.length) {
    if (args.length !== 2 || args[0] !== '--preset' || !Object.hasOwn(devPresets, args[1]!))
      throw new Error('Usage: pnpm run dev:demo [--preset demo]')
    name = args[1] as PresetName
  }
  const preset: Preset = devPresets[name]
  return { name, preset, configFile: resolve(directory, env.ATG_CONFIG ?? preset.configPath) }
}

function validateTopology(name: PresetName, config: Config) {
  if (config.port !== 8787) throw new Error('The dev dashboard proxy requires ATG port 8787')
  if (
    !isDeepStrictEqual(config.upstreams, builtinDemoUpstreams) ||
    Object.keys(config.security.extensions).length !== 0
  )
    throw new Error(
      `Preset ${name} config has a different upstream or security extension topology. Edit its preset config or run pnpm atg serve for a custom topology.`,
    )
  const builtin = config.security.builtin?.['system-one']
  if (builtin?.enabled !== true || !builtin.key || builtin.consent !== true)
    throw new Error(setupMessage)
}

export async function prepareDevPreset(
  args: readonly string[],
  env: Environment,
  directory = process.cwd(),
) {
  const selection = selectDevPreset(args, env, directory)
  const { name, preset, configFile } = selection
  const existing = existsSync(configFile)
  const originalText = existing ? readFileSync(configFile, 'utf8') : undefined
  let config = existing ? loadConfig(configFile) : validateConfig(preset.config(env, directory))
  let migratedText: string | undefined
  if (existing) {
    for (const [upstream, expected] of Object.entries(callDemoUpstreams)) {
      const current = config.upstreams[upstream]
      if (current && !isDeepStrictEqual(current, expected))
        throw new Error(
          `Preset demo upstream ${upstream} conflicts with the service at ${expected.url}. Your config was not changed. Rename the custom upstream or run pnpm atg serve for a custom topology.`,
        )
      if (!current) {
        migratedText ??= originalText!
        migratedText = applyEdits(
          migratedText,
          modify(migratedText, ['upstreams', upstream], expected, {
            formattingOptions: { insertSpaces: true, tabSize: 2 },
          }),
        )
        config = { ...config, upstreams: { ...config.upstreams, [upstream]: expected } }
      }
    }
  }
  validateTopology(name, config)
  try {
    const key = await resolveSecret(config.security.builtin!['system-one']!.key!)
    if (!key.trim()) throw new Error('Empty key')
  } catch {
    throw new Error(`${setupMessage} The configured key could not be resolved.`)
  }
  const childEnvironment: Environment = { ...env, ATG_CONFIG: configFile }
  for (const key of ['ATG_LLM_ENDPOINT', 'ATG_LLM_MODEL', 'ATG_LLM_KEY', 'SYSTEM_ONE_KEY', 'SYSTEM_ONE_CONSENT'])
    delete childEnvironment[key]
  if (migratedText !== undefined) {
    if (readFileSync(configFile, 'utf8') !== originalText)
      throw new Error(
        'Preset demo config changed during startup. Saved edits were preserved. Retry startup to add the missing demo upstreams.',
      )
    writeFileSync(configFile, migratedText)
  }
  if (!existing) {
    mkdirSync(dirname(configFile), { recursive: true, mode: 0o700 })
    writeFileSync(configFile, JSON.stringify(config, null, 2) + '\n', { mode: 0o600, flag: 'wx' })
  }
  return { ...selection, config, childEnvironment }
}
