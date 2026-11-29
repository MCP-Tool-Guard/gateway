import { join } from 'node:path'
import { serve } from '@hono/node-server'
import { type Config, configPath, loadConfig, stateDirectory, validateConfig } from './config.js'
import { snapshot, SecurityChecks } from './security.js'
import { Registry } from './registry.js'
import { Store } from './store.js'
import { createProtocolGateway } from './protocol-gateway.js'
import { createDashboardHttp, createHttpBoundary } from './dashboard-http.js'

export {
  AtgNlipClient,
  DEFAULT_TOOLS_CACHE_TTL_MS,
  NLIP_APPROVALS_LABEL,
  NLIP_TOOLS_VERSION,
  NlipToolRequestSchema,
  NlipToolResponseSchema,
  parseNlipToolRequest,
  parseNlipToolResponse,
  type NlipApprovalReceipt,
  type NlipCatalogTool,
  type NlipInvokeClientResult,
  type NlipNegotiationSession,
  type NlipOperationRecord,
  type NlipToolRequest,
  type NlipToolResponse,
  type ToolsCatalogResponse,
  type ToolsResultResponse,
  type OperationStateResponse,
  type NegotiationStateResponse,
} from './nlip-protocol.js'

export async function createGateway(
  config: Config,
  options: {
    configFile?: string
    database?: string
    onStop?: () => void
    dashboardDir?: string
  } = {},
) {
  config = snapshot(validateConfig(config))
  const security = new SecurityChecks(config)
  await security.initialize()
  const configFile = options.configFile ?? configPath()
  const store = new Store(options.database ?? join(stateDirectory(configFile), 'atg.db'))
  const registry = new Registry(config, store, security)
  const gateway = createProtocolGateway(config, registry, store)
  const app = createHttpBoundary(config)
  app.route('/', gateway.app)
  app.route(
    '/',
    createDashboardHttp(config, registry, store, {
      ...options,
      configFile,
      connections: () => registry.connections(),
    }),
  )
  return {
    app,
    registry,
    store,
    nlip: gateway.nlip,
    checkConnections: () => registry.checkConnections(),
    close: async () => {
      await registry.close()
      store.close()
    },
  }
}
export async function startServer(configFile = configPath()) {
  const config = loadConfig(configFile)
  let stop = () => {}
  const service = await createGateway(config, { configFile, onStop: () => stop() })
  const server = serve({ fetch: service.app.fetch, hostname: '127.0.0.1', port: config.port })
  await new Promise<void>((resolve, reject) => {
    server.once('listening', resolve)
    server.once('error', reject)
  }).catch(async () => {
    await service.close()
    throw new Error('Loopback listener could not start')
  })
  let stopping = false
  stop = () => {
    if (stopping) return
    stopping = true
    server.close(() => {
      void service.close().then(() => {
        process.exitCode = 0
      })
    })
  }
  process.once('SIGTERM', stop)
  process.once('SIGINT', stop)
  server.once('error', (error) => {
    process.stderr.write(`ATG listener failed (${error.name}).\n`)
    void service.close()
    process.exitCode = 1
  })
  void service.checkConnections()
  await service.registry.refresh()
  return { ...service, server, stop, url: `http://127.0.0.1:${config.port}` }
}
