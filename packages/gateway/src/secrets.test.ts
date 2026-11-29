import { beforeEach, describe, expect, it, vi } from 'vitest'

const keyring = vi.hoisted(() => ({
  entry: vi.fn(),
  getPassword: vi.fn(),
  setPassword: vi.fn(),
  deletePassword: vi.fn(),
}))
vi.mock('@napi-rs/keyring', () => ({
  AsyncEntry: class {
    constructor(...args: unknown[]) {
      keyring.entry(...args)
    }
    getPassword = keyring.getPassword
    setPassword = keyring.setPassword
    deletePassword = keyring.deletePassword
  },
}))
beforeEach(() => {
  vi.resetModules()
  vi.resetAllMocks()
})
function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: Error) => void
  const promise = new Promise<T>((yes, no) => {
    resolve = yes
    reject = no
  })
  return { promise, resolve, reject }
}
async function optedIn() {
  return import('./secrets.js')
}

describe('lazy explicit keychain references', () => {
  it('does not load native credentials for plaintext or module import', async () => {
    const secrets = await import('./secrets.js')
    expect(await secrets.resolveSecret({ plaintext: 'plain' })).toBe('plain')
    expect(keyring.entry).not.toHaveBeenCalled()
    keyring.getPassword.mockResolvedValue('private')
    expect(await secrets.resolveSecret({ keychain: 'shared' })).toBe('private')
    expect(keyring.getPassword).toHaveBeenCalledTimes(1)
  })
})

describe('process-local keychain credentials', () => {
  it('reuses successful reads for the same entry', async () => {
    const { resolveSecret } = await optedIn()
    keyring.getPassword.mockResolvedValue('credential')
    expect(await resolveSecret({ keychain: 'provider' })).toBe('credential')
    expect(await resolveSecret({ keychain: 'provider' })).toBe('credential')
    expect(keyring.getPassword).toHaveBeenCalledTimes(1)
  })
  it('shares an in-flight read', async () => {
    const { resolveSecret } = await optedIn()
    const pending = deferred<string>()
    keyring.getPassword.mockReturnValue(pending.promise)
    const first = resolveSecret({ keychain: 'provider' })
    const second = resolveSecret({ keychain: 'provider' })
    await vi.waitFor(() => expect(keyring.getPassword).toHaveBeenCalledTimes(1))
    pending.resolve('credential')
    expect(await Promise.all([first, second])).toEqual(['credential', 'credential'])
    expect(await resolveSecret({ keychain: 'provider' })).toBe('credential')
    expect(keyring.getPassword).toHaveBeenCalledTimes(1)
  })
  it('keeps entry names separate', async () => {
    const { resolveSecret } = await optedIn()
    keyring.getPassword.mockResolvedValueOnce('first').mockResolvedValueOnce('second')
    expect(await resolveSecret({ keychain: 'backend' })).toBe('first')
    expect(await resolveSecret({ keychain: 'upstream' })).toBe('second')
    expect(await resolveSecret({ keychain: 'backend' })).toBe('first')
    expect(keyring.getPassword).toHaveBeenCalledTimes(2)
    expect(keyring.entry.mock.calls).toEqual([
      ['atg', 'backend', { linux: { store: 'secret-service' } }],
      ['atg', 'upstream', { linux: { store: 'secret-service' } }],
    ])
  })
  it('bypasses the keychain for plaintext', async () => {
    const { resolveSecret } = await optedIn()
    expect(await resolveSecret({ plaintext: 'first' })).toBe('first')
    expect(await resolveSecret({ plaintext: 'second' })).toBe('second')
    expect(keyring.entry).not.toHaveBeenCalled()
  })
  it.each(['rejected', 'missing', 'empty'])('retries a %s read', async (outcome) => {
    const { resolveSecret } = await optedIn()
    if (outcome === 'rejected') keyring.getPassword.mockRejectedValueOnce(new Error('denied'))
    else keyring.getPassword.mockResolvedValueOnce(outcome === 'missing' ? null : '')
    keyring.getPassword.mockResolvedValueOnce('retry')
    await expect(resolveSecret({ keychain: 'provider' })).rejects.toThrow(
      outcome === 'rejected' ? 'denied' : 'Keychain credential is missing',
    )
    expect(await resolveSecret({ keychain: 'provider' })).toBe('retry')
    expect(await resolveSecret({ keychain: 'provider' })).toBe('retry')
    expect(keyring.getPassword).toHaveBeenCalledTimes(2)
  })
  it.each(['login', 'logout'] as const)(
    'invalidates only the named entry on %s',
    async (operation) => {
      const secrets = await optedIn()
      keyring.getPassword.mockResolvedValueOnce('old').mockResolvedValueOnce('other')
      await secrets.resolveSecret({ keychain: 'provider' })
      await secrets.resolveSecret({ keychain: 'other' })
      if (operation === 'login') {
        await secrets.login('provider', 'new')
        expect(keyring.setPassword).toHaveBeenCalledWith('new')
      } else {
        await secrets.logout('provider')
        expect(keyring.deletePassword).toHaveBeenCalledTimes(1)
      }
      keyring.getPassword.mockResolvedValueOnce('fresh')
      expect(await secrets.resolveSecret({ keychain: 'provider' })).toBe('fresh')
      expect(await secrets.resolveSecret({ keychain: 'other' })).toBe('other')
      expect(keyring.getPassword).toHaveBeenCalledTimes(3)
    },
  )
  it.each(['login', 'logout', 'empty login'] as const)(
    'invalidates even when %s fails',
    async (operation) => {
      const secrets = await optedIn()
      keyring.getPassword.mockResolvedValueOnce('old').mockResolvedValueOnce('fresh')
      await secrets.resolveSecret({ keychain: 'provider' })
      keyring.setPassword.mockRejectedValueOnce(new Error('write denied'))
      keyring.deletePassword.mockRejectedValueOnce(new Error('delete denied'))
      const mutation =
        operation === 'logout'
          ? secrets.logout('provider')
          : secrets.login('provider', operation === 'empty login' ? '' : 'new')
      await expect(mutation).rejects.toThrow()
      expect(await secrets.resolveSecret({ keychain: 'provider' })).toBe('fresh')
      expect(keyring.getPassword).toHaveBeenCalledTimes(2)
    },
  )
  it.each([
    ['login', 'resolved'],
    ['login', 'rejected'],
    ['logout', 'resolved'],
    ['logout', 'rejected'],
  ] as const)(
    'protects the newer read after %s when the old read is %s',
    async (operation, outcome) => {
      const secrets = await optedIn()
      const old = deferred<string>()
      const fresh = deferred<string>()
      const mutation = deferred<void>()
      keyring.getPassword.mockReturnValueOnce(old.promise).mockReturnValueOnce(fresh.promise)
      keyring.setPassword.mockReturnValue(mutation.promise)
      keyring.deletePassword.mockReturnValue(mutation.promise)
      const oldRead = secrets.resolveSecret({ keychain: 'provider' })
      const oldResult =
        outcome === 'rejected'
          ? expect(oldRead).rejects.toThrow('old failure')
          : expect(oldRead).resolves.toBe('old')
      await vi.waitFor(() => expect(keyring.getPassword).toHaveBeenCalledTimes(1))
      const changing =
        operation === 'login' ? secrets.login('provider', 'new') : secrets.logout('provider')
      const freshRead = secrets.resolveSecret({ keychain: 'provider' })
      await vi.waitFor(() => expect(keyring.getPassword).toHaveBeenCalledTimes(2))
      mutation.resolve()
      await changing
      if (outcome === 'rejected') old.reject(new Error('old failure'))
      else old.resolve('old')
      await oldResult
      const joinedRead = secrets.resolveSecret({ keychain: 'provider' })
      expect(keyring.getPassword).toHaveBeenCalledTimes(2)
      fresh.resolve('fresh')
      expect(await Promise.all([freshRead, joinedRead])).toEqual(['fresh', 'fresh'])
      expect(await secrets.resolveSecret({ keychain: 'provider' })).toBe('fresh')
      expect(keyring.getPassword).toHaveBeenCalledTimes(2)
    },
  )
})
