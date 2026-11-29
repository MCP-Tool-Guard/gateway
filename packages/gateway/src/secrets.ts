import type { SecretRef } from './config.js'

const credentials = new Map<string, Promise<string>>()

const entry = async (name: string) => {
  const { AsyncEntry } = await import('@napi-rs/keyring')
  return new AsyncEntry('atg', name, { linux: { store: 'secret-service' } })
}
export async function resolveSecret(secret: SecretRef): Promise<string> {
  if ('plaintext' in secret) return secret.plaintext
  const name = secret.keychain
  const cached = credentials.get(name)
  if (cached) return cached
  const password = entry(name)
    .then((credential) => credential.getPassword())
    .then((value) => {
      if (!value)
        throw new Error(
          'Keychain credential is missing. Run mcp login or use explicit plaintext configuration.',
        )
      return value
    })
    .catch((error) => {
      if (credentials.get(name) === password) credentials.delete(name)
      throw error
    })
  credentials.set(name, password)
  return password
}
export async function login(name: string, password: string) {
  credentials.delete(name)
  if (!password) throw new Error('Empty credentials are not accepted')
  await (await entry(name)).setPassword(password)
}
export async function logout(name: string) {
  credentials.delete(name)
  return (await entry(name)).deletePassword()
}
export function minimalEnvironment(): Record<string, string> {
  const allowed = [
    'PATH',
    'HOME',
    'USERPROFILE',
    'SYSTEMROOT',
    'WINDIR',
    'TEMP',
    'TMP',
    'TMPDIR',
    'LANG',
    'LC_ALL',
    'SHELL',
  ]
  return Object.fromEntries(
    allowed.filter((key) => process.env[key] !== undefined).map((key) => [key, process.env[key]!]),
  )
}
