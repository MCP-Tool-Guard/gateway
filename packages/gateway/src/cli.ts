#!/usr/bin/env node
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { Effect } from 'effect'
import { SystemOneSetupError, configPath, loadConfig, saveConfig, type Config } from './config.js'
import { login, logout } from './secrets.js'
import { startServer } from './server.js'

const help = `Agent Tool Gateway (ATG)

  atg serve [--local]       Run on 127.0.0.1. --local is retained for compatibility.
  atg stop                  Stop the configured local service.
  atg status                Show local service status.
  atg dashboard             Start the local service if needed and open the UI.
  atg mcp add NAME --url URL
  atg mcp add NAME -- COMMAND [ARG...]
  atg mcp remove NAME
  atg mcp list
  atg mcp login NAME [--plaintext]
  atg mcp logout NAME

login reads a bearer token from piped standard input, not command arguments.
  atg se enable system-one
  atg se disable system-one
  atg se list
  atg se scope NAME --all
  atg se scope NAME --selected '[{"upstream":"NAME","tool":"ORIGINAL_NAME"}]'
  atg se add NAME --transport http|nlip --endpoint URL --hooks tool.beforeCall,tool.afterCall
  atg se edit NAME [same options, omitted fields stay unchanged]
  atg se remove NAME
  atg llm set --endpoint URL --model NAME
  atg llm remove

llm set saves an optional provider for the resource demo launcher.
It reads the key from piped stdin and stores it in the 0600 config file.
Gateway checks and NLIP registration do not require or use this provider.
Explicit keychain references access the native OS keychain lazily.
MCP login uses keychain unless --plaintext is supplied.
Hooks without matching extensions pass. Destructive hints alone do not require an operation.
Matching before-call extensions require a live operation; extension grants remain single-use.
Restart invalidates operations and negotiation sessions.
Negotiation never executes upstream. Invoke separately with a fresh request after approval.
This is token storage, not an OAuth flow. No Google or user authentication is implemented.
ATG_CONFIG selects a JSON or JSONC config file for isolated use.
`
async function health(port: number) {
  return Effect.runPromise(
    Effect.tryPromise(async () => {
      const response = await fetch(`http://127.0.0.1:${port}/health`, {
        signal: AbortSignal.timeout(1000),
        redirect: 'error',
      })
      if (!response.ok) return false
      const body = (await response.json()) as { service?: string }
      return body.service === 'agent-tool-gateway'
    }).pipe(Effect.catchCause(() => Effect.succeed(false))),
  )
}
async function credential() {
  if (process.stdin.isTTY)
    throw new Error('Pipe credentials to stdin. Secrets are never command arguments.')
  const chunks: Buffer[] = []
  let length = 0
  for await (const chunk of process.stdin) {
    const buffer = Buffer.from(chunk)
    length += buffer.length
    if (length > 4096) throw new Error('Credential too large')
    chunks.push(buffer)
  }
  const value = Buffer.concat(chunks).toString('utf8').trim()
  if (!value) throw new Error('Empty credential')
  return value
}
function flags(args: string[], allowed: string[]) {
  const result: Record<string, string> = {}
  for (let index = 0; index < args.length; index += 2) {
    const key = args[index]!
    const value = args[index + 1]
    if (!allowed.includes(key) || result[key] !== undefined || !value || value.startsWith('--'))
      throw new Error('Invalid options')
    result[key] = value
  }
  return result
}
async function main(args: string[]) {
  const [command, ...rest] = args
  if (!command || ['--help', '-h', 'help'].includes(command)) {
    process.stdout.write(help)
    return
  }
  const path = configPath()
  const config = loadConfig(path)
  const url = `http://127.0.0.1:${config.port}`
  if (command === 'serve') {
    if (rest.some((arg) => arg !== '--local')) throw new Error('serve accepts only --local')
    if (await health(config.port)) throw new Error('ATG is already running')
    const service = await startServer(path)
    process.stdout.write(`ATG listening at ${service.url}\n`)
    return
  }
  if (command === 'status') {
    const running = await health(config.port)
    process.stdout.write(running ? `running ${url}\n` : 'stopped\n')
    if (!running) process.exitCode = 1
    return
  }
  if (command === 'stop') {
    if (!(await health(config.port))) {
      process.stdout.write('stopped\n')
      return
    }
    const response = await fetch(`${url}/api/stop`, {
      method: 'POST',
      headers: { Origin: url, 'Content-Type': 'application/json' },
      body: '{}',
    })
    if (!response.ok) throw new Error('Stop request failed')
    process.stdout.write('stopping\n')
    return
  }
  if (command === 'dashboard') {
    if (!(await health(config.port))) {
      const child = spawn(
        process.execPath,
        [fileURLToPath(new URL('../bin/atg.mjs', import.meta.url)), 'serve'],
        { detached: true, stdio: 'ignore', env: process.env },
      )
      child.unref()
      let ready = false
      for (let attempt = 0; attempt < 30; attempt++) {
        if (await health(config.port)) {
          ready = true
          break
        }
        await new Promise((resolve) => setTimeout(resolve, 200))
      }
      if (!ready) throw new Error('Dashboard service did not start. Run serve to diagnose.')
    }
    const target = `${url}/dashboard`
    const opener =
      process.platform === 'darwin'
        ? ['open', target]
        : process.platform === 'win32'
          ? ['rundll32', 'url.dll,FileProtocolHandler', target]
          : ['xdg-open', target]
    const child = spawn(opener[0]!, opener.slice(1), { stdio: 'ignore' })
    child.on('error', () => {})
    child.unref()
    process.stdout.write(target + '\n')
    return
  }
  if (command === 'se') {
    const [action, name, ...options] = rest
    if (
      (action === 'enable' || action === 'disable') &&
      name === 'system-one' &&
      options.length === 0
    ) {
      const systemOne = config.security.builtin?.['system-one']
      if (action === 'enable' && (!systemOne?.key || systemOne.consent !== true))
        throw new SystemOneSetupError(
          "Configure security.builtin['system-one'].key and explicit consent:true for non-confidential data before enabling System One.",
        )
      saveConfig(
        {
          ...config,
          security: {
            ...config.security,
            builtin: {
              ...config.security.builtin,
              'system-one': { ...systemOne, enabled: action === 'enable' },
            },
          },
        },
        path,
      )
      process.stdout.write('Configuration saved. Restart ATG to apply security changes.\n')
      return
    }
    if (action === 'scope') {
      if (!name || options.length < 1)
        throw new Error('Scope needs an extension name and --all or --selected JSON')
      const toolScope =
        options.length === 1 && options[0] === '--all'
          ? { mode: 'all' as const }
          : options.length === 2 && options[0] === '--selected'
            ? { mode: 'selected' as const, tools: JSON.parse(options[1]!) }
            : undefined
      if (!toolScope)
        throw new Error('Use --all or --selected JSON. An empty array protects no tools.')
      const security =
        name === 'system-one'
          ? {
              ...config.security,
              builtin: {
                ...config.security.builtin,
                'system-one': { ...config.security.builtin?.['system-one'], toolScope },
              },
            }
          : Object.hasOwn(config.security.extensions, name)
            ? {
                ...config.security,
                extensions: {
                  ...config.security.extensions,
                  [name]: { ...config.security.extensions[name]!, toolScope },
                },
              }
            : undefined
      if (!security) throw new Error('Extension not found')
      saveConfig({ ...config, security }, path)
      process.stdout.write(
        `Configuration saved. Restart ATG. ${toolScope.mode === 'selected' ? 'Reduced coverage. Unselected tools bypass this extension.' : 'All tools selected.'}\n`,
      )
      return
    }
    if (action === 'list' && rest.length === 1) {
      const systemOne = config.security.builtin?.['system-one']
      const state =
        systemOne?.enabled === false
          ? 'disabled'
          : systemOne?.key && systemOne.consent === true
            ? 'enabled (key resolved at startup)'
            : 'setup required (key and non-confidential consent)'
      process.stdout.write(
        `system-one\tbuiltin\t${state}\ttool.metadata,tool.beforeCall,tool.afterCall\t${JSON.stringify(systemOne?.toolScope ?? { mode: 'all' })}\n`,
      )
      for (const [entry, extension] of Object.entries(config.security.extensions))
        process.stdout.write(
          `${entry}\t${extension.transport}\t${extension.hooks.join(',')}\t${JSON.stringify(extension.toolScope ?? { mode: 'all' })}\n`,
        )
      return
    }
    if (!name || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,47}$/.test(name))
      throw new Error('Valid extension NAME required')
    if (name === 'system-one')
      throw new Error('system-one is reserved. Use se enable system-one or se disable system-one.')
    const extensions = { ...config.security.extensions }
    if (action === 'remove' && options.length === 0) {
      if (!Object.hasOwn(extensions, name)) throw new Error('Extension not found')
      delete extensions[name]
    } else if (action === 'add' || action === 'edit') {
      if (action === 'add' ? Object.hasOwn(extensions, name) : !Object.hasOwn(extensions, name))
        throw new Error('Invalid extension action')
      const values = flags(options, ['--transport', '--endpoint', '--hooks'])
      const patch = Object.fromEntries(
        Object.entries(values).map(([key, value]) => [
          key.slice(2),
          key === '--hooks' ? value.split(',') : value,
        ]),
      )
      extensions[name] = {
        ...(action === 'edit' ? extensions[name] : {}),
        ...patch,
      } as Config['security']['extensions'][string]
    } else throw new Error('Unknown extension command')
    saveConfig({ ...config, security: { ...config.security, extensions } }, path)
    process.stdout.write('Configuration saved. Restart ATG to apply security changes.\n')
    return
  }
  if (command === 'llm') {
    const [action, ...options] = rest
    if (action === 'remove' && options.length === 0) {
      const { llm: _llm, ...security } = config.security
      saveConfig({ ...config, security }, path)
    } else if (action === 'set') {
      const values = flags(options, ['--endpoint', '--model'])
      if (!values['--endpoint'] || !values['--model'])
        throw new Error('Endpoint and model required')
      saveConfig(
        {
          ...config,
          security: {
            ...config.security,
            llm: {
              endpoint: values['--endpoint'],
              model: values['--model'],
              key: { plaintext: await credential() },
            },
          },
        },
        path,
      )
    } else throw new Error('Unknown LLM command')
    process.stdout.write(
      'Optional demo provider saved. Restart the demo launcher to apply changes.\n',
    )
    return
  }
  if (command !== 'mcp') throw new Error('Unknown command. Use --help.')
  if (rest.includes('--local')) throw new Error('MCP commands do not accept --local')
  const [action, name, ...options] = rest
  const upstreams: Record<string, Config['upstreams'][string]> = { ...config.upstreams }
  if (action === 'list') {
    for (const [name, upstream] of Object.entries(upstreams))
      process.stdout.write(
        `${name}\t${upstream.transport}\t${upstream.disabled ? 'disabled' : 'enabled'}\n`,
      )
    return
  }
  if (!name || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,47}$/.test(name))
    throw new Error('A valid upstream NAME is required')
  if (action === 'add') {
    if (Object.hasOwn(upstreams, name)) throw new Error('Upstream already exists')
    if (options[0] === '--url' && options.length === 2)
      upstreams[name] = { transport: 'http', url: options[1]! }
    else if (options[0] === '--' && options[1])
      upstreams[name] = { transport: 'stdio', command: options[1], args: options.slice(2) }
    else throw new Error('Use --url URL or -- COMMAND [ARG...]')
  } else if (action === 'remove') {
    if (options.length || !Object.hasOwn(upstreams, name))
      throw new Error('Upstream not found or unexpected options')
    delete upstreams[name]
  } else if (action === 'login') {
    const upstream = upstreams[name]
    if (!Object.hasOwn(upstreams, name) || !upstream || upstream.transport !== 'http')
      throw new Error('Login needs a configured HTTP upstream')
    if (options.some((option) => option !== '--plaintext'))
      throw new Error('Login only accepts --plaintext')
    const password = await credential()
    const key = `mcp:${name}`
    if (options.includes('--plaintext'))
      upstreams[name] = { ...upstream, token: { plaintext: password } }
    else {
      await login(key, password)
      upstreams[name] = { ...upstream, token: { keychain: key } }
    }
  } else if (action === 'logout') {
    const upstream = upstreams[name]
    if (
      options.length ||
      !Object.hasOwn(upstreams, name) ||
      !upstream ||
      upstream.transport !== 'http'
    )
      throw new Error('Logout needs a configured HTTP upstream')
    if (upstream.token && 'keychain' in upstream.token) await logout(upstream.token.keychain)
    const { token: _token, ...remaining } = upstream
    upstreams[name] = remaining
  } else throw new Error('Unknown MCP command')
  saveConfig({ ...config, upstreams }, path)
  process.stdout.write(
    'Configuration saved. Restart ATG and reload or restart connected MCP clients.\n',
  )
}
await Effect.runPromise(
  Effect.tryPromise({
    try: () => main(process.argv.slice(2)),
    catch: (error) => error,
  }).pipe(
    Effect.catch((error) =>
      Effect.sync(() => {
        process.stderr.write(
          error instanceof SystemOneSetupError
            ? `${error.message}\n`
            : 'ATG command failed. Check arguments, config, or OS keychain availability. No credential fallback was performed. Use --help.\n',
        )
        process.exitCode = 1
      }),
    ),
  ),
)
