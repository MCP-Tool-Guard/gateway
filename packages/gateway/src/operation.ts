import { Effect } from 'effect'

export const attempt = <A>(operation: () => Promise<A>) =>
  Effect.runPromise(
    Effect.tryPromise(operation).pipe(
      Effect.map((value) => ({ ok: true as const, value })),
      Effect.catchCause(() => Effect.succeed({ ok: false as const })),
    ),
  )
