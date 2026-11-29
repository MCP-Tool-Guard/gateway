import { Schema } from 'effect'
import { parse, type ParseError } from 'jsonc-parser'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync, chmodSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

const NonEmpty = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4096))
export const Secret = Schema.Union([
  Schema.Struct({ keychain: NonEmpty }),
  Schema.Struct({ plaintext: NonEmpty }),
])
export type SecretRef = typeof Secret.Type
export class SystemOneSetupError extends Error {}
const Server = Schema.Union([
  Schema.Struct({
    transport: Schema.Literal('stdio'),
    command: NonEmpty,
    args: Schema.optional(Schema.Array(Schema.String)),
    env: Schema.optional(Schema.Record(Schema.String, Secret)),
    disabled: Schema.optional(Schema.Boolean),
  }),
  Schema.Struct({
    transport: Schema.Literal('http'),
    url: NonEmpty,
    token: Schema.optional(Secret),
    disabled: Schema.optional(Schema.Boolean),
  }),
])
export const HookSchema = Schema.Literals(['tool.metadata', 'tool.beforeCall', 'tool.afterCall'])
export type Hook = typeof HookSchema.Type
export const ToolScopeSchema = Schema.Union([
  Schema.Struct({ mode: Schema.Literal('all') }),
  Schema.Struct({
    mode: Schema.Literal('selected'),
    tools: Schema.Array(
      Schema.Struct({
        upstream: Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,47}$/u)),
        tool: NonEmpty,
      }),
    ).check(
      Schema.isMaxLength(256),
      Schema.makeFilter(
        (tools) =>
          new Set(tools.map(({ upstream, tool }) => JSON.stringify([upstream, tool]))).size ===
            tools.length || 'Duplicate tool selectors',
        { toJsonSchema: () => ({ uniqueItems: true }) },
      ),
    ),
  }),
])
export const BuiltinCheckSchema = Schema.Struct({
  enabled: Schema.optional(Schema.Boolean),
  toolScope: Schema.optional(ToolScopeSchema),
})
export const builtinHooks = ['tool.metadata', 'tool.beforeCall', 'tool.afterCall'] as const
export type ToolScope = typeof ToolScopeSchema.Type
export function matchesToolScope(scope: ToolScope | undefined, upstream: string, tool: string) {
  return (
    !scope ||
    scope.mode === 'all' ||
    scope.tools.some((item) => item.upstream === upstream && item.tool === tool)
  )
}
export const ExtensionSchema = Schema.Struct({
  transport: Schema.Literals(['http', 'nlip']),
  endpoint: NonEmpty,
  hooks: Schema.Array(HookSchema).check(Schema.isMinLength(1), Schema.isMaxLength(3)),
  token: Schema.optional(Secret),
  toolScope: Schema.optional(ToolScopeSchema),
})
export type Extension = typeof ExtensionSchema.Type
const Backend = Schema.Struct({ endpoint: NonEmpty, model: NonEmpty, key: Secret })
export const ConfigSchema = Schema.Struct({
  $schema: Schema.optional(Schema.String),
  version: Schema.Literal(2),
  port: Schema.Number.check(Schema.isInt(), Schema.isBetween({ minimum: 1024, maximum: 65535 })),
  upstreams: Schema.Record(
    Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,47}$/u)),
    Server,
  ),
  security: Schema.Struct({
    extensions: Schema.Record(
      Schema.String.check(Schema.isPattern(/^(?!system-one$)[a-zA-Z0-9][a-zA-Z0-9_-]{0,47}$/u)),
      ExtensionSchema,
    ),
    builtin: Schema.optional(
      Schema.Struct({
        'system-one': Schema.optional(
          Schema.Struct({
            enabled: Schema.optional(Schema.Boolean),
            toolScope: Schema.optional(ToolScopeSchema),
            checks: Schema.optional(
              Schema.Struct({
                'tool.metadata': Schema.optional(BuiltinCheckSchema),
                'tool.beforeCall': Schema.optional(BuiltinCheckSchema),
                'tool.afterCall': Schema.optional(BuiltinCheckSchema),
              }),
            ),
            key: Schema.optional(Secret),
            consent: Schema.optional(Schema.Boolean),
            endpoint: Schema.optional(NonEmpty),
            model: Schema.optional(NonEmpty),
            threshold: Schema.optional(
              Schema.Number.check(
                Schema.isFinite(),
                Schema.isGreaterThan(0),
                Schema.isLessThanOrEqualTo(1),
              ),
            ),
          }),
        ),
      }),
    ),
    llm: Schema.optional(Backend),
  }),
})
export type Config = typeof ConfigSchema.Type
export type Upstream = Config['upstreams'][string]
export const defaultConfig: Config = {
  version: 2,
  port: 8787,
  upstreams: {},
  security: { extensions: {} },
}
export function validateConfig(input: unknown): Config {
  const config = Schema.decodeUnknownSync(ConfigSchema, { onExcessProperty: 'error' })(input)
  for (const upstream of Object.values(config.upstreams)) {
    if (upstream.transport === 'http') validateNetworkUrl(upstream.url)
  }
  if (Object.keys(config.security.extensions).length > 32)
    throw new Error('At most 32 security extensions are allowed')
  if (Object.hasOwn(config.security.extensions, 'system-one'))
    throw new Error('Security extension name system-one is reserved for built-in System One')
  const systemOne = config.security.builtin?.['system-one']
  if (systemOne?.endpoint && validateNetworkUrl(systemOne.endpoint).protocol !== 'https:')
    throw new Error('System One requires HTTPS')
  for (const extension of Object.values(config.security.extensions)) {
    validateNetworkUrl(extension.endpoint)
    if (new Set(extension.hooks).size !== extension.hooks.length) throw new Error('Duplicate hooks')
  }
  if (config.security.llm) validateNetworkUrl(config.security.llm.endpoint)
  const validateSecrets = (value: unknown): void => {
    if (!value || typeof value !== 'object') return
    for (const [key, child] of Object.entries(value)) {
      if (
        (key === 'plaintext' || key === 'keychain') &&
        (child === '[redacted]' || (typeof child === 'string' && !child.trim()))
      )
        throw new Error('Invalid secret reference')
      validateSecrets(child)
    }
  }
  validateSecrets(config)
  return config
}
export function validateNetworkUrl(value: string) {
  const url = new URL(value)
  if (
    !['https:', 'http:'].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.hash ||
    url.search
  )
    throw new Error('URL must be HTTP(S) without credentials, query, or fragment')
  if (url.protocol === 'http:' && !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))
    throw new Error('Remote endpoints require HTTPS')
  return url
}
export function configCandidates(env = process.env, home = homedir()) {
  return [
    ...new Set([
      ...(env.XDG_CONFIG_HOME ? [join(env.XDG_CONFIG_HOME, 'atg')] : []),
      join(home, '.config/atg'),
      join(home, '.atg'),
    ]),
  ].flatMap((directory) => [join(directory, 'config.jsonc'), join(directory, 'config.json')])
}
export function configPath() {
  if (process.env.ATG_CONFIG) return resolve(process.env.ATG_CONFIG)
  const candidates = configCandidates()
  return candidates.find(existsSync) ?? candidates[0]!
}
export function parseConfig(text: string) {
  const errors: ParseError[] = []
  const input: unknown = parse(text, errors, { allowTrailingComma: true })
  if (errors.length) throw new Error('Invalid JSONC configuration')
  return validateConfig(input)
}
export function loadConfig(path = configPath()): Config {
  return existsSync(path) ? parseConfig(readFileSync(path, 'utf8')) : defaultConfig
}
export function saveConfig(config: unknown, path = configPath()) {
  const value = validateConfig(config)
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const temporary = `${path}.${process.pid}.tmp`
  writeFileSync(temporary, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 })
  chmodSync(temporary, 0o600)
  renameSync(temporary, path)
}
export function redactConfig(config: Config): unknown {
  return JSON.parse(
    JSON.stringify(config, (_key, value) =>
      value &&
      typeof value === 'object' &&
      Object.keys(value).length === 1 &&
      typeof value.plaintext === 'string'
        ? { plaintext: '[redacted]' }
        : value,
    ),
  )
}
export const stateDirectory = (path = configPath()) => join(dirname(path), 'state')
