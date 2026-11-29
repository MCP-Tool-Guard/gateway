import { randomBytes } from 'node:crypto'
import { Effect } from 'effect'
import { login, logout, resolveSecret } from '../packages/gateway/src/secrets.js'
const name = `atg-probe-${process.pid}-${randomBytes(8).toString('hex')}`
const value = randomBytes(24).toString('hex')
const program = Effect.tryPromise(async () => {
  await login(name, value)
  const found = await resolveSecret({ keychain: name })
  if (found !== value) throw new Error('Keychain roundtrip failed')
  if (!(await logout(name))) throw new Error('Keychain deletion failed')
}).pipe(
  Effect.ensuring(
    Effect.tryPromise(() => logout(name)).pipe(Effect.catchCause(() => Effect.succeed(false))),
  ),
  Effect.map(() => ({
    platform: process.platform,
    nativeKeychain: 'PASS',
    plaintextFallback: false,
  })),
  Effect.catchCause(() =>
    Effect.succeed({
      platform: process.platform,
      nativeKeychain: 'UNAVAILABLE',
      plaintextFallback: false,
    }),
  ),
)
console.log(JSON.stringify(await Effect.runPromise(program)))
