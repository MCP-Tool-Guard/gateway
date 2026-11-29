import { spawn, type ChildProcess } from 'node:child_process'
import { dirname } from 'node:path'
import { prepareDevPreset, type Service } from './dev-presets.js'
import { registerDevAliases } from './portless.js'

const serviceCommands: Record<Service, { label: string; args: string[]; web?: true }> = {
  email: { label: 'Email MCP', args: ['packages/email-mcp-demo/src/dev.ts'] },
  drive: { label: 'Cloud-drive MCP', args: ['scripts/demos/drive-dev.ts'] },
  calendar: { label: 'Calendar MCP', args: ['scripts/demos/calendar-dev.ts'] },
  gateway: { label: 'ATG', args: ['--watch', 'packages/gateway/src/cli.ts', 'serve'] },
  web: { label: 'Dashboard', args: ['--filter', '@atg/web', 'dev'], web: true },
}

async function main() {
  const args = process.argv.slice(2)
  const usePortless = !args.includes('--no-portless')
  const { name, preset, configFile, config, childEnvironment } = await prepareDevPreset(
    args.filter((arg) => arg !== '--no-portless'),
    process.env,
  )
  if (usePortless) {
    console.log(
      'Starting the HTTPS Portless proxy. First use may request CA trust and privileged port 443 setup. Run this in your own terminal. No hosts-file synchronization is enabled.',
    )
    await registerDevAliases(preset.services, Number(process.env.ATG_DEV_PORT ?? 5173))
  } else {
    console.log('Fixed-port local development. Portless is not started or configured.')
  }
  const systemOne = config.security.builtin?.['system-one']
  console.log(
    systemOne?.key && systemOne.consent === true
      ? 'Built-in System One is enabled in-process. ATG resolves its key at startup.'
      : 'Built-in System One setup required. ATG will refuse startup until a key and explicit non-confidential consent are configured.',
  )
  console.log(`Dev preset ${name}. Config at ${configFile}. Existing configuration is preserved.`)
  if (process.env.ATG_CONFIG !== undefined)
    console.warn(
      `ATG_CONFIG overrides the preset path. Its directory ${dirname(configFile)} also determines database storage.`,
    )
  console.log('Dashboard http://127.0.0.1:5173. ATG MCP http://127.0.0.1:8787/mcp.')
  if (preset.services.includes('email')) console.log('Email MCP http://127.0.0.1:8794/mcp.')
  if (preset.services.includes('drive'))
    console.log(
      'Cloud workspace http://127.0.0.1:8795/. Cloud-drive MCP at /mcp. Execution state at /api/state.',
    )
  if (preset.services.includes('calendar'))
    console.log('Calendar MCP http://127.0.0.1:8796/mcp. Execution state at /api/state.')

  const children: ChildProcess[] = []
  let stopping = false
  function signalChildren(signal: NodeJS.Signals) {
    for (const child of children) {
      if (!child.pid) continue
      try {
        if (process.platform === 'win32') child.kill(signal)
        else process.kill(-child.pid, signal)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') child.kill(signal)
      }
    }
  }
  function stop(code: number) {
    if (stopping) return
    stopping = true
    process.exitCode = code
    signalChildren('SIGTERM')
    setTimeout(() => signalChildren('SIGKILL'), 2_000)
  }
  process.once('SIGINT', () => stop(0))
  process.once('SIGTERM', () => stop(0))
  for (const service of preset.services) {
    const { label, args, web } = serviceCommands[service]
    const child = spawn(
      web ? 'pnpm' : process.execPath,
      web ? args : ['--import', 'tsx', ...args],
      {
        env: childEnvironment,
        stdio: 'inherit',
        detached: process.platform !== 'win32',
      },
    )
    children.push(child)
    child.once('error', () => {
      console.error(`${label} could not start.`)
      stop(1)
    })
    child.once('exit', (code) => {
      if (!stopping) {
        console.error(`${label} stopped. Shutting down the services.`)
        stop(code || 1)
      }
    })
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : 'Dev launcher setup failed.')
  process.exitCode = 1
})
