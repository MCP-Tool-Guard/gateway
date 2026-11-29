export type AppRole =
  'web' | 'gateway' | 'drive' | 'calendar' | 'email' | 'training' | 'human' | 'resources' | 'chat'

export const devOrigins = {
  web: { name: 'atg', port: 5173 },
  gateway: { name: 'api.atg', port: 8787 },
  drive: { name: 'workspace.atg', port: 8795 },
  calendar: { name: 'calendar.atg', port: 8796 },
  email: { name: 'email.atg', port: 8794 },
  training: { name: 'training.atg', port: 8792 },
  human: { name: 'approval.atg', port: 8790 },
  resources: { name: 'resources.atg', port: 8791 },
  chat: { name: 'chat.atg', port: 8030 },
} as const satisfies Record<AppRole, { name: string; port: number }>

// The Node adapter's socket is trusted local metadata, unlike forwarding headers.
export function listenerPort(env: unknown, fallback: number): number {
  const port = (env as { incoming?: { socket?: { localPort?: number } } } | undefined)?.incoming
    ?.socket?.localPort
  return port ?? fallback
}

// Public TLS terminates at Portless. Never infer its origin from forwarding headers.
export function requestOrigin(
  host: string | undefined,
  role: AppRole,
  privatePort: number,
): string | undefined {
  if (host === `${devOrigins[role].name}.localhost`) return `https://${host}`
  if (
    [`127.0.0.1:${privatePort}`, `localhost:${privatePort}`, `[::1]:${privatePort}`].includes(
      host ?? '',
    )
  )
    return `http://${host}`
  return undefined
}

export function sameOriginRequest(
  host: string | undefined,
  origin: string | undefined,
  role: AppRole,
  privatePort: number,
  requireOrigin = false,
): boolean {
  const expected = requestOrigin(host, role, privatePort)
  return expected !== undefined && (origin === expected || (origin === undefined && !requireOrigin))
}
