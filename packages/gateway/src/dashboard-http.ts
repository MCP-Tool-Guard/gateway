import { readFileSync, existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { getMimeType } from 'hono/utils/mime'
import {
  builtinHooks,
  type Hook,
  type Config,
  redactConfig,
  saveConfig,
  validateConfig,
} from './config.js'
import { Registry } from './registry.js'
import { initialConnections, type ServiceConnections } from './security.js'
import { Store } from './store.js'
import { sameOriginRequest } from './origin-policy.js'

function object(input: unknown): Record<string, unknown> {
  if (!input || typeof input !== 'object' || Array.isArray(input))
    throw new Error('Object required')
  return input as Record<string, unknown>
}
function fields(value: Record<string, unknown>, allowed: string[]) {
  if (Object.keys(value).some((key) => !allowed.includes(key))) throw new Error('Unknown field')
}
function name(value: unknown): string {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,47}$/.test(value))
    throw new Error('Invalid name')
  return value
}
function preserve(secret: unknown, previous: unknown) {
  if (!secret || typeof secret !== 'object' || Array.isArray(secret)) return secret
  const value = object(secret)
  if (Object.keys(value).length === 1 && value.plaintext === '[redacted]') {
    if (!previous || typeof previous !== 'object' || !('plaintext' in previous))
      throw new Error('No stored secret to preserve')
    return previous
  }
  return secret
}
const appliedNotice = 'Changes applied. Active negotiation sessions were invalidated.'
const restartWarning =
  'Port changed. Restart ATG and reload connected MCP clients to bind the new port.'
export function createHttpBoundary(config: Config) {
  const app = new Hono()
  app.use(
    '*',
    bodyLimit({ maxSize: 2_000_000, onError: (c) => c.json({ error: 'Request too large' }, 413) }),
  )
  app.use('*', async (c, next) => {
    const origin = c.req.header('origin')
    if (!sameOriginRequest(c.req.header('host'), origin, 'gateway', config.port))
      return c.json({ error: 'Cross-origin request rejected' }, 403)
    if (c.req.path.startsWith('/api/') && !['GET', 'HEAD'].includes(c.req.method)) {
      if (!origin || !c.req.header('content-type')?.startsWith('application/json'))
        return c.json({ error: 'Same-origin JSON mutation required' }, 403)
    }
    c.header('X-Content-Type-Options', 'nosniff')
    c.header('Referrer-Policy', 'no-referrer')
    c.header(
      'Content-Security-Policy',
      "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
    )
    c.header('Cache-Control', 'no-store')
    await next()
  })
  app.get('/health', (c) =>
    c.json({ status: 'ok', service: 'agent-tool-gateway', version: '0.1.0', pid: process.pid }),
  )
  return app
}
export function createDashboardHttp(
  config: Config,
  registry: Registry,
  store: Store,
  options: {
    configFile: string
    dashboardDir?: string
    onStop?: () => void
    connections?: () => ServiceConnections
  },
) {
  const app = new Hono()
  let savedConfig = config
  const activeConfig = () => registry.config ?? config
  const restartNeeded = () => savedConfig.port !== config.port
  const notice = () => (restartNeeded() ? restartWarning : appliedNotice)
  const save = async (input: unknown) => {
    const next = validateConfig(input)
    if (typeof registry.applyConfig === 'function') {
      await registry.applyConfig(next)
    } else {
      registry.invalidateAuthorizations()
      await registry.invalidateMetadataOverrides()
    }
    saveConfig(next, options.configFile)
    savedConfig = next
    store.event('config_saved', {})
    if (typeof registry.applyConfig === 'function') void registry.refresh().catch(() => undefined)
  }
  app.get('/api/summary', (c) => {
    const live = activeConfig()
    return c.json({
      tools: store.tools().map((record) => ({
        ...record,
        metadataOverride: store.overrideState(record.name).grant,
        overrideActive: registry.overrideActive(record),
        metadataCandidate: registry.candidate(record),
        effective: registry.effective(record) ?? null,
      })),
      overrideAudit: store.overrideAudit(),
      reports: store.reports(),
      events: store.events(),
      sessions: registry.sessions(),
      operations: registry.taskOperations(),
      engine:
        live.security.builtin?.['system-one']?.enabled !== false ||
        Object.keys(live.security.extensions).length
          ? 'security-extensions'
          : 'No extension hook protection.',
      security: {
        extensions: (redactConfig(savedConfig) as Config).security.extensions,
        llmConfigured: !!savedConfig.security.llm,
        connections: options.connections ? options.connections() : initialConnections(live),
        builtin: {
          'system-one': {
            enabled: savedConfig.security.builtin?.['system-one']?.enabled !== false,
            active: live.security.builtin?.['system-one']?.enabled !== false,
            toolScope: savedConfig.security.builtin?.['system-one']?.toolScope ?? { mode: 'all' },
            checks: Object.fromEntries(
              builtinHooks.map((hook) => [
                hook,
                {
                  enabled:
                    savedConfig.security.builtin?.['system-one']?.checks?.[hook]?.enabled !== false,
                  active:
                    live.security.builtin?.['system-one']?.enabled !== false &&
                    live.security.builtin?.['system-one']?.checks?.[hook]?.enabled !== false,
                  toolScope: savedConfig.security.builtin?.['system-one']?.checks?.[hook]
                    ?.toolScope ??
                    savedConfig.security.builtin?.['system-one']?.toolScope ?? { mode: 'all' },
                },
              ]),
            ),
            configured:
              !!savedConfig.security.builtin?.['system-one']?.key &&
              savedConfig.security.builtin?.['system-one']?.consent === true,
          },
        },
      },
      upstreams: (redactConfig(savedConfig) as Config).upstreams,
      restartRequired: restartNeeded(),
    })
  })
  app.get('/api/config', (c) => c.json(redactConfig(savedConfig)))
  app.post('/api/config', async (c) => {
    try {
      await save(await c.req.json())
      return c.json({ saved: true, restartRequired: restartNeeded(), warning: notice() })
    } catch {
      return c.json(
        {
          error:
            'Invalid v2 configuration. Replace redacted secrets with explicit secret references.',
        },
        400,
      )
    }
  })
  app.post('/api/security/system-one', async (c) => {
    try {
      const body = object(await c.req.json())
      fields(body, ['hook', 'enabled', 'toolScope'])
      if (body.hook !== undefined && !builtinHooks.includes(body.hook as Hook))
        throw new Error('Invalid hook')
      if (body.enabled !== undefined && typeof body.enabled !== 'boolean')
        throw new Error('Expected enabled')
      if (body.enabled === undefined && body.toolScope === undefined)
        throw new Error('Empty change')
      const systemOne = savedConfig.security.builtin?.['system-one']
      if (body.enabled === true && (!systemOne?.key || systemOne.consent !== true))
        return c.json(
          {
            error:
              "Set security.builtin['system-one'].key and explicit consent:true for non-confidential data in the configuration first.",
          },
          400,
        )
      await save({
        ...savedConfig,
        security: {
          ...savedConfig.security,
          builtin: {
            ...savedConfig.security.builtin,
            'system-one': {
              ...systemOne,
              ...(body.hook === undefined
                ? {
                    ...(body.enabled === undefined ? {} : { enabled: body.enabled }),
                    ...(body.toolScope === undefined ? {} : { toolScope: body.toolScope }),
                  }
                : {
                    checks: {
                      ...systemOne?.checks,
                      [body.hook as Hook]: {
                        ...systemOne?.checks?.[body.hook as Hook],
                        ...(body.enabled === undefined ? {} : { enabled: body.enabled }),
                        ...(body.toolScope === undefined ? {} : { toolScope: body.toolScope }),
                      },
                    },
                  }),
            },
          },
        },
      })
      return c.json({ warning: notice() })
    } catch {
      return c.json({ error: 'Invalid built-in System One change.' }, 400)
    }
  })
  app.post('/api/extensions', async (c) => {
    try {
      const body = object(await c.req.json())
      fields(body, ['action', 'name', 'extension'])
      const entry = name(body.name)
      const extensions = { ...savedConfig.security.extensions }
      const previous = Object.hasOwn(extensions, entry) ? extensions[entry] : undefined
      if (body.action === 'add' ? !!previous : !previous) throw new Error('Invalid action')
      if (body.action === 'delete') {
        if (body.extension !== undefined) throw new Error('Unexpected extension')
        delete extensions[entry]
      } else if (body.action === 'add' || body.action === 'edit') {
        const extension = { ...object(body.extension) }
        if (extension.token !== undefined)
          extension.token = preserve(extension.token, previous?.token)
        extensions[entry] = extension as Config['security']['extensions'][string]
      } else throw new Error('Invalid action')
      await save({ ...savedConfig, security: { ...savedConfig.security, extensions } })
      return c.json({ warning: notice() })
    } catch {
      return c.json({ error: 'Invalid extension change or secret placeholder.' }, 400)
    }
  })
  app.post('/api/security/llm', async (c) => {
    try {
      const body = object(await c.req.json())
      if (body.remove === true) {
        fields(body, ['remove'])
        const { llm: _llm, ...security } = savedConfig.security
        await save({ ...savedConfig, security })
      } else {
        fields(body, ['endpoint', 'model', 'key'])
        const previous = savedConfig.security.llm
        const key = preserve(
          body.key,
          previous && previous.endpoint === body.endpoint ? previous.key : undefined,
        )
        await save({ ...savedConfig, security: { ...savedConfig.security, llm: { ...body, key } } })
      }
      return c.json({ warning: notice() })
    } catch {
      return c.json(
        {
          error:
            'Invalid optional demo provider. Redacted keys can only be retained on the same backend.',
        },
        400,
      )
    }
  })
  app.post('/api/upstreams', async (c) => {
    try {
      const body = object(await c.req.json())
      fields(body, ['action', 'name', 'upstream'])
      const entry = name(body.name)
      const upstreams = { ...savedConfig.upstreams }
      const previous = Object.hasOwn(upstreams, entry) ? upstreams[entry] : undefined
      if (body.action === 'add' ? !!previous : !previous) throw new Error('Invalid action')
      if (body.action === 'delete') {
        if (body.upstream !== undefined) throw new Error('Unexpected upstream')
        delete upstreams[entry]
      } else if (body.action === 'add' || body.action === 'edit') {
        const upstream = { ...object(body.upstream) }
        if (upstream.token !== undefined)
          upstream.token = preserve(
            upstream.token,
            previous?.transport === 'http' ? previous.token : undefined,
          )
        if (upstream.env !== undefined)
          upstream.env = Object.fromEntries(
            Object.entries(object(upstream.env)).map(([key, value]) => [
              key,
              preserve(value, previous?.transport === 'stdio' ? previous.env?.[key] : undefined),
            ]),
          )
        upstreams[entry] = upstream as Config['upstreams'][string]
      } else throw new Error('Invalid action')
      await save({ ...savedConfig, upstreams })
      return c.json({ warning: notice() })
    } catch {
      return c.json({ error: 'Invalid upstream change or secret placeholder.' }, 400)
    }
  })
  app.get('/api/negotiations/:id/history', (c) => {
    const history = registry.sessionHistory(c.req.param('id'))
    return history ? c.json(history) : c.json({ error: 'Session history not found.' }, 404)
  })
  app.post('/api/tools/:name/description', async (c) => {
    let description: string
    let version: string
    try {
      const body = object(await c.req.json())
      fields(body, ['description', 'version'])
      if (
        typeof body.description !== 'string' ||
        body.description.length > 16_384 ||
        typeof body.version !== 'string' ||
        !/^[a-f0-9]{64}$/.test(body.version)
      )
        throw new Error('Invalid description revision')
      description = body.description
      version = body.version
    } catch {
      return c.json(
        {
          error:
            'Only a description of at most 16384 characters and its metadata version are accepted.',
        },
        400,
      )
    }
    try {
      await registry.reviseDescription(c.req.param('name'), description, version)
      return c.json({ saved: true })
    } catch {
      return c.json(
        {
          error:
            'Description was not saved. The tool changed or review is unavailable. Reload before retrying.',
        },
        409,
      )
    }
  })
  app.post('/api/tools/:name/metadata-override', async (c) => {
    let version: string
    let action: 'grant' | 'revoke'
    try {
      const body = object(await c.req.json())
      fields(body, ['version', 'action', 'confirmation'])
      if (
        typeof body.version !== 'string' ||
        !/^[a-f0-9]{64}$/.test(body.version) ||
        (body.action !== 'grant' && body.action !== 'revoke') ||
        (body.action === 'grant'
          ? body.confirmation !== 'ALLOW METADATA'
          : body.confirmation !== undefined)
      )
        throw new Error('Invalid metadata override')
      version = body.version
      action = body.action
    } catch {
      return c.json(
        {
          error:
            'Expected an exact metadata version, grant or revoke action, and explicit ALLOW METADATA confirmation for grants.',
        },
        400,
      )
    }
    try {
      if (action === 'grant' && restartNeeded()) throw new Error('Restart required')
      await registry.setMetadataOverride(c.req.param('name'), version, action)
      return c.json({ saved: true })
    } catch {
      return c.json(
        {
          error:
            'Override was not changed. Reload the tool. Only explicit metadata denials can be overridden; provider failures remain blocked.',
        },
        409,
      )
    }
  })
  app.post('/api/rescan', async (c) => {
    await registry.refresh()
    return c.json({ scanned: true })
  })
  app.post('/api/stop', (c) => {
    setImmediate(() => options.onStop?.())
    return c.json({ stopping: true })
  })
  app.all('/api/*', (c) => c.json({ error: 'Not found' }, 404))
  const dashboard =
    options.dashboardDir ?? fileURLToPath(new URL('../../../apps/web/dist', import.meta.url))
  app.get('*', (c) => {
    const requested =
      c.req.path === '/' || c.req.path === '/dashboard' ? 'index.html' : c.req.path.slice(1)
    const path = resolve(dashboard, requested)
    if (!path.startsWith(resolve(dashboard) + '/') || !existsSync(path))
      return c.text('Dashboard not built. Run pnpm build.', 404)
    const mime = getMimeType(path)
    c.header(
      'Content-Type',
      typeof mime === 'string' ? mime.split(';')[0]! : 'application/octet-stream',
    )
    return c.body(readFileSync(path))
  })
  return app
}
