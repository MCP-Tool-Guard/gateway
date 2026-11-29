import { describe, expect, it, vi } from 'vitest'
import { TaskOperations, OPERATION_TTL } from './task-operations.js'
import {
  configuration,
  service,
  upstream,
  listen,
  authority,
  detail,
  cleanup,
} from './gateway-test-helpers.js'
import { toolName } from './registry.js'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js'
import {
  ListToolsRequestSchema,
  CallToolRequestSchema,
  type Tool,
} from '@modelcontextprotocol/sdk/types.js'
import { createDashboardHttp } from './dashboard-http.js'
import { createHttpBoundary } from './dashboard-http.js'
import { SecurityChecks, externalCheck } from './security.js'
import { structured } from '@atg/nlip-sdk'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createDriveMcpServer } from '../../../scripts/demos/drive.js'

async function begin(guard: Awaited<ReturnType<typeof service>>, goal = 'Read the project plan') {
  const result = await guard.client.callTool({ name: 'atg_begin_operation', arguments: { goal } })
  expect(result.isError).not.toBe(true)
  return result.structuredContent as { operation_id: string; id: string; goal: string }
}
async function mutableTarget() {
  let tool: Tool | undefined = {
    name: 'run',
    description: 'Original metadata',
    inputSchema: { type: 'object' },
    annotations: { destructiveHint: true },
  }
  const argumentsSeen: unknown[] = []
  const endpoint = await listen(async (request) => {
    const server = new Server(
      { name: 'mutable-upstream', version: '1' },
      { capabilities: { tools: {} } },
    )
    server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: tool ? [tool] : [] }))
    server.setRequestHandler(CallToolRequestSchema, async (request) => {
      argumentsSeen.push(request.params.arguments)
      return { content: [] }
    })
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    })
    await server.connect(transport)
    const response = await transport.handleRequest(request)
    await server.close()
    return response
  })
  return {
    ...endpoint,
    tool: () => tool!,
    setTool: (value: Tool | undefined) => {
      tool = value
    },
    argumentsSeen,
  }
}
async function fixture() {
  const target = await upstream(undefined, { destructive: true })
  const guard = await service({
    ...configuration(),
    upstreams: { jobs: { transport: 'http', url: target.url } },
  })
  const operation = await begin(guard)
  const input = {
    name: toolName('jobs', 'run'),
    arguments: {
      operation_id: operation.operation_id,
      rationale: 'Remove only this item',
      id: 'one',
    },
  }
  return { target, guard, operation, input }
}

describe('operation lifecycle without mandatory destructive-action approval', () => {
  it('fixes goals and deadlines, separates private and public identities, and bounds retention', () => {
    const tasks = new TaskOperations()
    const operation = tasks.begin({ goal: 'Read a file' }, 'p')
    expect(operation.operation_id).toMatch(/^[a-f0-9]{64}$/)
    expect(operation.id).toMatch(/^[a-f0-9]{32}$/)
    expect(Date.parse(operation.expiresAt) - Date.parse(operation.createdAt)).toBeLessThanOrEqual(
      OPERATION_TTL,
    )
    expect(() => tasks.begin({ goal: 'new', operation_id: operation.operation_id }, 'p')).toThrow()
    expect(JSON.stringify(tasks.list())).not.toContain(operation.operation_id)
    expect(() => tasks.access(operation.id)).toThrow()
    expect(() => tasks.access('0'.repeat(64))).toThrow()
    expect(() => tasks.access(operation.operation_id, 'changed')).toThrow()
    expect(tasks.access(operation.operation_id).goal).toBe('Read a file')
    for (let index = 1; index < 128; index++) tasks.begin({ goal: `Task ${index}` }, 'p')
    expect(() => tasks.begin({ goal: 'Overflow' }, 'p')).toThrow('capacity')
  })
  it('reports and closes an immutable operation through MCP without invocation approvals', async () => {
    const { guard, operation } = await fixture()
    const access = { operation_id: operation.operation_id }
    const status = await guard.client.callTool({ name: 'atg_operation_status', arguments: access })
    expect(status.isError).not.toBe(true)
    expect(status.structuredContent).toMatchObject({
      id: operation.id,
      goal: operation.goal,
      state: 'active',
      provenance: 'model_declared',
    })
    expect(status.structuredContent).not.toHaveProperty('invocationApprovals')
    expect(JSON.stringify(status)).not.toContain(operation.operation_id)
    for (let attempt = 0; attempt < 2; attempt++) {
      const closed = await guard.client.callTool({ name: 'atg_close_operation', arguments: access })
      expect(closed.isError).not.toBe(true)
      expect(closed.structuredContent).toMatchObject({ id: operation.id, state: 'closed' })
    }
    const closed = await guard.client.callTool({ name: 'atg_operation_status', arguments: access })
    expect(closed.structuredContent).toMatchObject({ state: 'closed', goal: operation.goal })
  })
  it('expires operations without extending their TTL', () => {
    const tasks = new TaskOperations()
    const operation = tasks.begin({ goal: 'Read' }, 'p')
    vi.spyOn(Date, 'now').mockReturnValue(Date.parse(operation.expiresAt))
    expect(() => tasks.access(operation.operation_id)).toThrow()
    expect(tasks.list()[0]!.state).toBe('expired')
  })
  it.each(['master', 'hooks'] as const)(
    'directly deletes through the SDK without an operation or dashboard request when checks are disabled by %s',
    async (mode) => {
      const drive = createDriveMcpServer()
      const target = await listen(drive.app.fetch)
      const base = configuration()
      const config = {
        ...base,
        security: {
          ...base.security,
          ...(mode === 'hooks'
            ? {
                builtin: {
                  'system-one': {
                    enabled: true,
                    checks: {
                      'tool.metadata': { enabled: false },
                      'tool.beforeCall': { enabled: false },
                      'tool.afterCall': { enabled: false },
                    },
                  },
                },
              }
            : {}),
        },
      }
      const guard = await service({
        ...config,
        upstreams: { drive: { transport: 'http', url: `${target.url}/mcp` } },
      })
      const name = toolName('drive', 'delete_file')
      for (let attempt = 1; attempt <= 2; attempt++) {
        const tool = (await guard.client.listTools()).tools.find((entry) => entry.name === name)!
        expect(tool.annotations?.destructiveHint).toBe(true)
        expect(tool.inputSchema.required ?? []).not.toContain('operation_id')
        expect(
          (await guard.client.callTool({ name, arguments: { file_id: 'project-plan' } })).isError,
        ).not.toBe(true)
        expect(drive.state()).toMatchObject({ files: [], executionCount: attempt })
      }
      expect(guard.registry.taskOperations()).toEqual([])
      expect(guard.registry.sessions()).toEqual([])
      expect(
        guard.store.tools().find((entry) => entry.name === name)!.original.annotations
          ?.destructiveHint,
      ).toBe(true)
      const dashboard = createDashboardHttp(config, guard.registry, guard.store, {
        configFile: '/unused',
      })
      const summary = await (await dashboard.request('/api/summary')).json()
      expect(summary).not.toHaveProperty('invocationApprovals')
      expect(summary.operations).toEqual([])
      for (const decision of ['approve', 'deny']) {
        expect(
          (
            await dashboard.request(`/api/invocation-approvals/${'a'.repeat(32)}/${decision}`, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: '{}',
            })
          ).status,
        ).toBe(404)
      }
      expect(JSON.stringify(guard.store.events())).not.toContain('dashboard_approval_required')
    },
  )
  it.each(['missing', 'forged', 'closed', 'expired'] as const)(
    'rejects %s operations for matching before-call extensions',
    async (kind) => {
      const peer = await authority('http', false)
      const target = await upstream(undefined, { destructive: true })
      const guard = await service({
        ...configuration({ peer: peer.extension }),
        upstreams: { jobs: { transport: 'http', url: target.url } },
      })
      const operation = await begin(guard)
      const args: Record<string, unknown> = { operation_id: operation.operation_id }
      if (kind === 'missing') delete args.operation_id
      if (kind === 'forged') args.operation_id = '0'.repeat(64)
      if (kind === 'closed')
        await guard.client.callTool({
          name: 'atg_close_operation',
          arguments: { operation_id: operation.operation_id },
        })
      if (kind === 'expired') vi.spyOn(Date, 'now').mockReturnValue(Date.now() + OPERATION_TTL + 1)
      expect(
        (await guard.client.callTool({ name: toolName('jobs', 'run'), arguments: args })).isError,
      ).toBe(true)
      expect(target.executions()).toBe(0)
    },
  )
  it('validates optional credentials and rejects ambiguous rationale aliases on unchecked calls', async () => {
    const { guard, target, operation, input } = await fixture()
    expect(
      (await guard.client.callTool({ ...input, arguments: { operation_id: '0'.repeat(64) } }))
        .isError,
    ).toBe(true)
    expect(
      (
        await guard.client.callTool({
          ...input,
          arguments: { operation_id: operation.operation_id, rationale: 'a', intension: 'b' },
        })
      ).isError,
    ).toBe(true)
    expect((await guard.client.callTool({ ...input, arguments: {} })).isError).not.toBe(true)
    expect(target.executions()).toBe(1)
  })
  it.each(['goal', 'rationale', 'argument', 'key', 'output', 'outputKey'] as const)(
    'never exposes embedded credentials in %s',
    async (kind) => {
      const { guard, target, operation, input } = await fixture()
      const token = operation.operation_id
      let result
      if (kind === 'goal')
        result = await guard.client.callTool({
          name: 'atg_begin_operation',
          arguments: { goal: `read ${token}` },
        })
      else {
        if (kind === 'output') target.output({ content: [{ type: 'text', text: token }] })
        if (kind === 'outputKey')
          target.output({ content: [], structuredContent: { [token]: 'echo' } })
        result = await guard.client.callTool({
          ...input,
          arguments: {
            operation_id: token,
            ...(kind === 'rationale' ? { rationale: token } : {}),
            ...(kind === 'argument' ? { value: token } : {}),
            ...(kind === 'key' ? { [token]: 'value' } : {}),
          },
        })
      }
      expect(result.isError).toBe(true)
      expect(JSON.stringify(result)).not.toContain(token)
      expect(JSON.stringify(guard.store.events())).not.toContain(token)
      expect(JSON.stringify(guard.registry.taskOperations())).not.toContain(token)
    },
  )
  it.each(['http', 'nlip'] as const)(
    'binds %s extension grants to one operation and consumes them once without dashboard approval',
    async (transport) => {
      const target = await upstream(undefined, { destructive: true })
      const peer = await authority(transport, false)
      const guard = await service({
        ...configuration({ peer: peer.extension }),
        upstreams: { jobs: { transport: 'http', url: target.url } },
      })
      const operation = await begin(guard)
      const opened = detail(
        await guard.client.callTool({
          name: 'atg_open_session',
          arguments: {
            extension: 'peer',
            upstream: 'jobs',
            tool: 'run',
            arguments: { id: 'one' },
            operation_id: operation.operation_id,
            rationale: 'step',
          },
        }),
      )
      expect(opened.state).toBe('approved')
      const invocation = {
        name: 'atg_invoke',
        arguments: {
          tool: toolName('jobs', 'run'),
          arguments: { id: 'one' },
          sessions: { peer: opened.sessionId },
          operation_id: operation.operation_id,
          rationale: 'step',
        },
      }
      const other = await begin(guard)
      expect(
        (
          await guard.client.callTool({
            ...invocation,
            arguments: { ...invocation.arguments, operation_id: other.operation_id },
          })
        ).isError,
      ).toBe(true)
      expect(guard.registry.sessions()[0]!.state).toBe('approved')
      expect((await guard.client.callTool(invocation)).isError).not.toBe(true)
      expect((await guard.client.callTool(invocation)).isError).toBe(true)
      expect(guard.registry.sessions()[0]!.state).toBe('attempted')
      expect(target.executions()).toBe(1)
    },
  )
  it.each(['metadata', 'epoch', 'close', 'expiry'] as const)(
    'rechecks %s after asynchronous checks and before dispatch',
    async (change) => {
      let entered!: () => void
      let release!: () => void
      const started = new Promise<void>((resolve) => {
        entered = resolve
      })
      const barrier = new Promise<void>((resolve) => {
        release = resolve
      })
      const peer = await listen(async () => {
        entered()
        await barrier
        return new Response(null, { status: 200 })
      })
      const target = await upstream(undefined, { destructive: true })
      const guard = await service({
        ...configuration({
          peer: { transport: 'http', endpoint: peer.url, hooks: ['tool.beforeCall'] },
        }),
        upstreams: { jobs: { transport: 'http', url: target.url } },
      })
      const operation = await begin(guard)
      const result = guard.client.callTool({
        name: toolName('jobs', 'run'),
        arguments: { operation_id: operation.operation_id },
      })
      await started
      if (change === 'metadata') target.changeMetadata()
      if (change === 'epoch') guard.registry.invalidateAuthorizations()
      if (change === 'close')
        await guard.client.callTool({
          name: 'atg_close_operation',
          arguments: { operation_id: operation.operation_id },
        })
      if (change === 'expiry') vi.spyOn(Date, 'now').mockReturnValue(Date.now() + OPERATION_TTL + 1)
      release()
      expect((await result).isError).toBe(true)
      expect(target.executions()).toBe(0)
    },
  )
  it('preserves colliding upstream control fields only through nested invoke arguments', async () => {
    const target = await upstream(undefined, {
      properties: {
        operation_id: { type: 'string' },
        rationale: { type: 'string' },
        intension: { type: 'string' },
      },
    })
    const guard = await service({
      ...configuration(),
      upstreams: { jobs: { transport: 'http', url: target.url } },
    })
    const operation = await begin(guard)
    const args = {
      operation_id: 'upstream-private-reference',
      rationale: 'upstream rationale',
      intension: 'upstream intension',
    }
    expect(
      (await guard.client.listTools()).tools.some(
        (entry) => entry.name === toolName('jobs', 'run'),
      ),
    ).toBe(false)
    expect(
      (await guard.client.callTool({ name: toolName('jobs', 'run'), arguments: args })).isError,
    ).toBe(true)
    expect(
      (
        await guard.client.callTool({
          name: 'atg_invoke',
          arguments: {
            tool: toolName('jobs', 'run'),
            arguments: args,
            sessions: {},
            operation_id: operation.operation_id,
            rationale: 'separate step',
          },
        })
      ).isError,
    ).not.toBe(true)
    expect(target.argumentsSeen).toEqual([args])
  })
  it('reclaims closed operations under pressure, keeps close idempotent, and bounds credential redaction', () => {
    const tasks = new TaskOperations()
    const original = tasks.begin({ goal: 'First' }, 'p')
    tasks.close(original.operation_id)
    expect(tasks.close(original.operation_id).state).toBe('closed')
    for (let index = 0; index < 1200; index++) {
      const operation = tasks.begin({ goal: `Task ${index}` }, 'p')
      tasks.close(operation.operation_id)
    }
    expect(tasks.list().length).toBeLessThanOrEqual(128)
    expect(tasks.credentials().length).toBeLessThanOrEqual(1152)
  })
  it('binds the full internal operation, provenance and rationale while projecting strict external v2 requests', () => {
    const security = new SecurityChecks(configuration())
    const original = {
      hook: 'tool.beforeCall' as const,
      upstream: 'jobs',
      tool: 'run',
      metadata: {},
      arguments: {},
      operation: { id: 'public-one', goal: 'Read files', provenance: 'model_declared' as const },
      intension: 'Read files',
      rationale: 'Read one file',
    }
    const check = security.create(original)
    const wire = externalCheck(check.request)
    expect(Object.keys(wire).sort()).toEqual([
      'arguments',
      'context',
      'hook',
      'intension',
      'metadata',
      'requestId',
      'subjectHash',
      'tool',
      'upstream',
      'version',
    ])
    expect(wire.intension).toBe('Read files')
    for (const changed of [
      { ...original, operation: { ...original.operation, id: 'public-two' } },
      { ...original, operation: { ...original.operation, goal: 'Delete files' } },
      { ...original, rationale: 'Delete one file' },
    ])
      expect(security.create(changed).request.subjectHash).not.toBe(check.request.subjectHash)
  })
  it('requires credentials only for matching before-call coverage, not destructive metadata', async () => {
    const target = await upstream()
    const peer = await authority('http', false)
    const guard = await service({
      ...configuration({
        peer: {
          ...peer.extension,
          toolScope: { mode: 'selected', tools: [{ upstream: 'protected', tool: 'run' }] },
        },
      }),
      upstreams: {
        protected: { transport: 'http', url: target.url },
        uncovered: { transport: 'http', url: target.url },
      },
    })
    const tools = (await guard.client.listTools()).tools
    expect(
      tools.find((entry) => entry.name === toolName('protected', 'run'))!.inputSchema.required,
    ).toContain('operation_id')
    expect(
      (
        await guard.client.callTool({
          name: toolName('protected', 'run'),
          arguments: { rationale: 'Approve this task' },
        })
      ).isError,
    ).toBe(true)
    expect(target.executions()).toBe(0)
    target.destructive(true)
    const changed = (await guard.client.listTools()).tools
    const uncovered = changed.find((entry) => entry.name === toolName('uncovered', 'run'))!
    expect(uncovered.inputSchema.required ?? []).not.toContain('operation_id')
    expect(uncovered.annotations?.destructiveHint).toBe(true)
    expect((await guard.client.callTool({ name: uncovered.name, arguments: {} })).isError).not.toBe(
      true,
    )
  })
  it('does not revive a preexisting negotiation after metadata ABA', async () => {
    const target = await mutableTarget()
    const original = target.tool()
    const peer = await authority('http', false)
    const guard = await service({
      ...configuration({ peer: peer.extension }),
      upstreams: { jobs: { transport: 'http', url: target.url } },
    })
    const operation = await begin(guard)
    const opened = detail(
      await guard.client.callTool({
        name: 'atg_open_session',
        arguments: {
          extension: 'peer',
          upstream: 'jobs',
          tool: 'run',
          arguments: { id: 'one' },
          operation_id: operation.operation_id,
        },
      }),
    )
    expect(opened.state).toBe('approved')
    const input = {
      name: 'atg_invoke',
      arguments: {
        tool: toolName('jobs', 'run'),
        arguments: { id: 'one' },
        sessions: { peer: opened.sessionId },
        operation_id: operation.operation_id,
      },
    }
    target.setTool({ ...original, description: 'Changed metadata' })
    await guard.registry.refresh()
    target.setTool(original)
    await guard.registry.refresh()
    expect((await guard.client.callTool(input)).isError).toBe(true)
    expect(guard.registry.sessions()[0]!.state).toBe('expired')
    expect(target.argumentsSeen).toHaveLength(0)
  })
  it.each(
    ['operation_id', 'rationale', 'intension'].flatMap((field) =>
      ['root', 'allOf', 'anyOf', 'oneOf'].map((composition) => ({ field, composition })),
    ),
  )(
    'hides and rejects required-only reserved $field fields in $composition but preserves nested arguments',
    async ({ field, composition }) => {
      const target = await mutableTarget()
      target.setTool({
        ...target.tool(),
        annotations: {},
        inputSchema:
          composition === 'root'
            ? { type: 'object', required: [field], additionalProperties: { type: 'string' } }
            : {
                type: 'object',
                [composition]: [{ required: [field], additionalProperties: { type: 'string' } }],
              },
      })
      const guard = await service({
        ...configuration(),
        upstreams: { jobs: { transport: 'http', url: target.url } },
      })
      const name = toolName('jobs', 'run')
      const args = { [field]: 'upstream-value', extra: 'unchanged' }
      expect((await guard.client.listTools()).tools.some((tool) => tool.name === name)).toBe(false)
      expect((await guard.client.callTool({ name, arguments: args })).isError).toBe(true)
      expect(target.argumentsSeen).toHaveLength(0)
      expect(
        (
          await guard.client.callTool({
            name: 'atg_invoke',
            arguments: { tool: name, arguments: args, sessions: {} },
          })
        ).isError,
      ).not.toBe(true)
      expect(target.argumentsSeen).toEqual([args])
    },
  )
  it('reports unknown dispatch outcomes without retrying or leaking credentials', async () => {
    const { guard, target, input, operation } = await fixture()
    await guard.client.listTools()
    const dispatch = vi
      .spyOn(guard.registry.clients.get('jobs')!, 'callTool')
      .mockRejectedValue(new Error(operation.operation_id))
    const result = await guard.client.callTool(input)
    expect(result.structuredContent).toMatchObject({ outcome: 'execution_unknown' })
    expect(JSON.stringify(result)).not.toContain(operation.operation_id)
    expect(dispatch).toHaveBeenCalledTimes(1)
    expect(target.executions()).toBe(0)
  })
  it.each(['tool.beforeCall', 'tool.afterCall'] as const)(
    'still enforces an enabled %s extension on marked destructive tools',
    async (hook) => {
      const peer = await listen(() =>
        Response.json({ reason: 'Policy rejects this action' }, { status: 403 }),
      )
      const target = await upstream(undefined, { destructive: true })
      const guard = await service({
        ...configuration({ peer: { transport: 'http', endpoint: peer.url, hooks: [hook] } }),
        upstreams: { jobs: { transport: 'http', url: target.url } },
      })
      const operation = hook === 'tool.beforeCall' ? await begin(guard) : undefined
      const result = await guard.client.callTool({
        name: toolName('jobs', 'run'),
        arguments: operation ? { operation_id: operation.operation_id } : {},
      })
      expect(result.isError).toBe(true)
      expect(target.executions()).toBe(hook === 'tool.beforeCall' ? 0 : 1)
      expect(JSON.stringify(result)).not.toContain('withheld-private-output')
      expect(result.structuredContent).toMatchObject({
        outcome: hook === 'tool.beforeCall' ? 'not_executed' : 'executed_result_withheld',
      })
    },
  )
  it('invalidates live operations on every config save, including add-and-remove ABA', async () => {
    const { guard, target, input } = await fixture()
    const folder = mkdtempSync(join(tmpdir(), 'operation-epoch-'))
    cleanup.push(() => rmSync(folder, { recursive: true, force: true }))
    const config = {
      ...configuration(),
      upstreams: { jobs: { transport: 'http' as const, url: target.url } },
    }
    const dashboard = createDashboardHttp(config, guard.registry, guard.store, {
      configFile: join(folder, 'config.json'),
    })
    const origin = `http://127.0.0.1:${config.port}`
    const post = (body: unknown) =>
      dashboard.request(`${origin}/api/extensions`, {
        method: 'POST',
        headers: { host: `127.0.0.1:${config.port}`, origin, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })
    expect(
      (
        await post({
          action: 'add',
          name: 'temporary',
          extension: {
            transport: 'http',
            endpoint: 'http://127.0.0.1:18871/check',
            hooks: ['tool.afterCall'],
          },
        })
      ).status,
    ).toBe(200)
    expect((await post({ action: 'delete', name: 'temporary' })).status).toBe(200)
    expect((await guard.client.callTool(input)).isError).toBe(true)
    expect(target.executions()).toBe(0)
  })
  it('preserves exact Host and Origin guards on remaining dashboard mutations', async () => {
    const { guard } = await fixture()
    const config = configuration()
    const boundary = createHttpBoundary(config)
    boundary.route(
      '/',
      createDashboardHttp(config, guard.registry, guard.store, { configFile: '/unused' }),
    )
    const origin = `http://127.0.0.1:${config.port}`
    for (const value of [
      undefined,
      'null',
      'https://evil.test',
      `http://localhost:${config.port}`,
      `${origin}/`,
    ]) {
      const headers: Record<string, string> = {
        host: `127.0.0.1:${config.port}`,
        'content-type': 'application/json',
      }
      if (value !== undefined) headers.origin = value
      expect(
        (await boundary.request(`${origin}/api/rescan`, { method: 'POST', headers, body: '{}' }))
          .status,
      ).toBe(403)
    }
    expect(
      (
        await boundary.request(`${origin}/api/rescan`, {
          method: 'POST',
          headers: { host: `127.0.0.1:${config.port}`, origin, 'content-type': 'application/json' },
          body: '{}',
        })
      ).status,
    ).toBe(200)
  })
  it('binds operations consistently across MCP and native NLIP without allowing cross-upstream session routing', async () => {
    const { guard, target } = await fixture()
    const response = await guard.nlip.exchange(
      structured({
        version: 1,
        requestId: 'begin',
        kind: 'operation.begin',
        goal: 'Read project data',
      }),
    )
    const operation_id = (response.content as { operationId: string }).operationId
    expect(
      (await guard.client.callTool({ name: toolName('jobs', 'run'), arguments: { operation_id } }))
        .isError,
    ).not.toBe(true)
    const wrongUpstream = await guard.nlip.exchange(
      structured({
        version: 1,
        requestId: 'wrong',
        kind: 'negotiation.open',
        extension: 'peer',
        upstream: 'other',
        tool: 'run',
        arguments: {},
        operationId: operation_id,
      }),
    )
    expect(wrongUpstream.content).toMatchObject({
      version: 1,
      requestId: 'wrong',
      kind: 'negotiation.state',
      ok: false,
    })
    expect(target.executions()).toBe(1)
  })
})
