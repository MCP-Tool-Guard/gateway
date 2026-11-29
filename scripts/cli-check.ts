import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createServer } from 'node:net'

const directory = mkdtempSync(join(tmpdir(), 'atg-cli-'))
const configFile = join(directory, 'config.json')
const env = { ...process.env, ATG_CONFIG: configFile }
const args = ['--import', 'tsx', 'packages/gateway/src/cli.ts']
const secret = 'test-only-bearer-token'
function run(command: string[], input?: string, expected = 0) {
  const result = spawnSync(process.execPath, [...args, ...command], {
    env,
    input,
    encoding: 'utf8',
    timeout: 20_000,
  })
  assert.equal(result.status, expected, `CLI ${command.join(' ')} failed. ${result.stderr}`)
  assert(!result.stdout.includes(secret), 'credential leaked to stdout')
  assert(!result.stderr.includes(secret), 'credential leaked to stderr')
  return result.stdout
}

run(['mcp', 'add', 'fixture', '--', process.execPath, resolve('tests/fixtures/mcp.mjs')])
run(['mcp', 'add', 'offline', '--url', 'http://127.0.0.1:1/mcp'])
run(['mcp', 'login', 'offline', '--plaintext'], secret)
assert.match(run(['mcp', 'list']), /offline\thttp\tenabled/)
if (process.platform !== 'win32') assert.equal(statSync(configFile).mode & 0o777, 0o600)
run(['mcp', 'logout', 'offline'])
run([
  'se',
  'add',
  'human',
  '--transport',
  'http',
  '--endpoint',
  'http://127.0.0.1:8790/check',
  '--hooks',
  'tool.beforeCall',
])
assert.match(run(['se', 'list']), /human/)
run(['se', 'edit', 'human', '--hooks', 'tool.beforeCall,tool.afterCall'])
let config = JSON.parse(readFileSync(configFile, 'utf8'))
assert.equal(config.version, 2)
assert.deepEqual(config.security.extensions.human.hooks, ['tool.beforeCall', 'tool.afterCall'])
run([
  'se',
  'add',
  'resources',
  '--transport',
  'nlip',
  '--endpoint',
  'http://127.0.0.1:8791/nlip',
  '--hooks',
  'tool.beforeCall',
])
assert.match(run(['se', 'list']), /resources/)
run(['llm', 'set', '--endpoint', 'https://provider.example/v1', '--model', 'demo-model'], secret)
run(['llm', 'remove'])
config = JSON.parse(readFileSync(configFile, 'utf8'))
assert.equal(config.security.llm, undefined)
assert.equal(config.security.extensions.resources.transport, 'nlip')
run(['se', 'remove', 'resources'])
run(['se', 'remove', 'human'])
assert.match(run(['se', 'list']), /system-one\tbuiltin\tsetup required/)
run(['se', 'enable', 'system-one'], undefined, 1)
run(['se', 'disable', 'system-one'])
assert.match(run(['se', 'list']), /system-one\tbuiltin\tdisabled/)

const probe = createServer()
probe.listen(0, '127.0.0.1')
await once(probe, 'listening')
const address = probe.address()
assert(address && typeof address !== 'string')
const port = address.port
await new Promise<void>((resolve, reject) =>
  probe.close((error) => (error ? reject(error) : resolve())),
)
config = JSON.parse(readFileSync(configFile, 'utf8'))
config.port = port
writeFileSync(configFile, JSON.stringify(config), { mode: 0o600 })
const origin = `http://127.0.0.1:${port}`
run(['status'], undefined, 1)

async function lifecycle(local: boolean) {
  const child = spawn(process.execPath, [...args, 'serve', ...(local ? ['--local'] : [])], {
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const exit = once(child, 'exit')
  const timeout = setTimeout(() => child.kill('SIGTERM'), 20_000)
  let output = ''
  try {
    await Promise.race([
      new Promise<void>((resolve) => {
        child.stdout.on('data', (chunk) => {
          output += chunk.toString()
          if (output.includes('ATG listening')) resolve()
        })
      }),
      exit.then(() => {
        throw new Error('Service exited before ready')
      }),
    ])
    assert.match(run(['status']), /running/)
    const state = await (await fetch(`${origin}/api/summary`)).json()
    assert(state.reports.some((report: { status: string }) => report.status === 'failed'))
    assert(state.tools.some((tool: { upstreamName: string }) => tool.upstreamName === 'add'))
    assert(state.tools.some((tool: { effective: unknown }) => tool.effective !== null))
    assert(!Object.hasOwn(state, 'capabilities'), 'removed feature flags leaked to API')
    assert.deepEqual(state.security.extensions, {})
    assert.deepEqual(state.sessions, [])
    assert.equal(Object.hasOwn(state, 'calls'), false)
    for (const path of [
      'explain',
      'sentence-review',
      'rewrite',
      'approve',
      'calls/context',
      'calls/resume',
      'calls/history',
    ]) {
      const response = await fetch(`${origin}/api/${path}`, {
        method: 'POST',
        headers: { Origin: origin, 'Content-Type': 'application/json' },
        body: '{}',
      })
      assert.equal(response.status, 404, `legacy ${path} route still exists`)
    }
    run(['stop'])
    assert.equal((await exit)[0], 0)
    run(['status'], undefined, 1)
  } finally {
    clearTimeout(timeout)
    if (child.exitCode === null) child.kill('SIGTERM')
  }
}
await lifecycle(true)
await lifecycle(false)
run(['mcp', 'remove', 'offline'])
run(['mcp', 'remove', 'fixture'])
assert.equal(run(['mcp', 'list']), '')
run(['mcp', 'list', '--local'], undefined, 1)
console.log(
  JSON.stringify({
    cli: 'PASS',
    commands: ['mcp CRUD/login/logout', 'se CRUD', 'llm set/remove', 'serve', 'status', 'stop'],
    restartPersistence: true,
    legacyRoutesRemoved: true,
    credentialDisclosure: false,
  }),
)
