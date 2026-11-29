import { serve } from '@hono/node-server'
import { createSystemOneSecurityServer } from './index.js'

const apiKey = process.env.SYSTEM_ONE_KEY
if (!apiKey || process.env.SYSTEM_ONE_NON_CONFIDENTIAL_CONSENT !== 'true')
  throw new Error(
    'Set SYSTEM_ONE_KEY and SYSTEM_ONE_NON_CONFIDENTIAL_CONSENT=true for synthetic or non-confidential data only',
  )
const service = createSystemOneSecurityServer({
  key: apiKey,
  consent: true,
  endpoint: process.env.SYSTEM_ONE_ENDPOINT,
  model: process.env.SYSTEM_ONE_MODEL,
  threshold: process.env.SYSTEM_ONE_THRESHOLD
    ? Number(process.env.SYSTEM_ONE_THRESHOLD)
    : undefined,
  metadataInstructions: process.env.SYSTEM_ONE_METADATA_QUESTION,
  outputInstructions: process.env.SYSTEM_ONE_OUTPUT_QUESTION,
  token: process.env.SYSTEM_ONE_SECURITY_TOKEN,
})
const port = Number(process.env.SYSTEM_ONE_SECURITY_PORT ?? 8793)
const server = serve({ fetch: service.app.fetch, hostname: '127.0.0.1', port })
console.log(
  `System One security HTTP http://127.0.0.1:${port}/check and NLIP http://127.0.0.1:${port}/nlip`,
)
process.once('SIGTERM', () => server.close())
process.once('SIGINT', () => server.close())
