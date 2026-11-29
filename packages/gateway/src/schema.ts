import { writeFileSync } from 'node:fs'
import { Schema } from 'effect'
import { ConfigSchema } from './config.js'
const document = Schema.toJsonSchemaDocument(ConfigSchema, { onExcessProperty: 'error' })
writeFileSync(
  new URL('../../../atg.schema.json', import.meta.url),
  JSON.stringify(
    {
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      ...document.schema,
      $defs: document.definitions,
    },
    null,
    2,
  ) + '\n',
)
