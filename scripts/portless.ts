import { spawn } from 'node:child_process'
import { devOrigins, type AppRole } from '../packages/gateway/src/origin-policy.js'

export async function portless(args: string[], capture = false): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const child = spawn('pnpm', ['exec', 'portless', ...args], {
      stdio: capture ? ['inherit', 'pipe', 'inherit'] : 'inherit',
      env: {
        ...process.env,
        PORTLESS_SYNC_HOSTS: '0',
        PORTLESS_PORT: '443',
        PORTLESS_HTTPS: '1',
        PORTLESS_TLD: 'localhost',
        PORTLESS_LAN: '0',
        PORTLESS_LAN_IP: undefined,
      },
    })
    let output = ''
    child.stdout?.on('data', (chunk) => {
      output += chunk
    })
    child.once('error', reject)
    child.once('exit', (code) =>
      code === 0
        ? resolve(output)
        : reject(
            new Error(`Portless exited ${code}. Use pnpm dev:ports for fixed-port development.`),
          ),
    )
  })
}

export async function ensureCanonicalProxy() {
  await portless(['proxy', 'start', '--https', '--tld', 'localhost'])
  const state = JSON.parse(await portless(['get', 'atg', '--no-worktree', '--json'], true))
  if (state?.url !== 'https://atg.localhost') {
    throw new Error(
      'Portless must serve HTTPS on port 443 with the localhost TLD. The existing proxy was not changed. Use pnpm dev:ports for fixed-port development.',
    )
  }
}

export async function registerDevAliases(roles: readonly AppRole[], webPort = 5173) {
  await ensureCanonicalProxy()
  const { routes } = JSON.parse(await portless(['list', '--json'], true)) as {
    routes: Array<{ hostname: string; pid: number }>
  }
  const aliases = new Set(routes.filter((route) => route.pid === 0).map((route) => route.hostname))
  for (const role of Object.keys(devOrigins) as AppRole[]) {
    if (role === 'chat') continue
    const route = devOrigins[role]
    if (roles.includes(role)) {
      await portless(['alias', route.name, String(role === 'web' ? webPort : route.port)])
      console.log(`${role}: https://${route.name}.localhost`)
    } else if (aliases.has(`${route.name}.localhost`)) {
      await portless(['alias', '--remove', route.name])
    }
  }
}
