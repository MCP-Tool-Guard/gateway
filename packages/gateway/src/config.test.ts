import { describe, expect, it } from 'vitest'
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { Schema } from 'effect'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  configCandidates,
  ConfigSchema,
  defaultConfig,
  parseConfig,
  validateConfig,
  loadConfig,
  saveConfig,
} from './config.js'

describe('strict v2 configuration', () => {
  it('keeps the generated schema and example aligned with the System One configuration', () => {
    const document = Schema.toJsonSchemaDocument(ConfigSchema, { onExcessProperty: 'error' })
    expect(
      JSON.parse(readFileSync(new URL('../../../atg.schema.json', import.meta.url), 'utf8')),
    ).toEqual({
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      ...document.schema,
      $defs: document.definitions,
    })
    const example = parseConfig(
      readFileSync(new URL('../../../config.example.jsonc', import.meta.url), 'utf8'),
    )
    expect(example.security.builtin).toEqual({
      'system-one': { enabled: false, toolScope: { mode: 'all' } },
    })
  })
  it('accepts JSONC and saves an owner-only round trip', () => {
    expect(
      parseConfig(
        '{ // local\n "version":2,"port":8787,"upstreams":{},"security":{"extensions":{}}, }',
      ),
    ).toEqual(defaultConfig)
    const directory = mkdtempSync(join(tmpdir(), 'config-v2-'))
    try {
      const path = join(directory, 'config.json')
      saveConfig(defaultConfig, path)
      expect(loadConfig(path)).toEqual(defaultConfig)
      expect(statSync(path).mode & 0o777).toBe(0o600)
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })
  it('accepts NLIP extensions without a gateway LLM', () => {
    const config = {
      ...defaultConfig,
      security: {
        extensions: {
          x: { transport: 'nlip', endpoint: 'https://example.com', hooks: ['tool.beforeCall'] },
        },
      },
    }
    expect(validateConfig(config)).toEqual(config)
  })
  it('retains the ordered config search paths', () => {
    expect(configCandidates({ XDG_CONFIG_HOME: '/xdg' }, '/home/test')).toEqual([
      '/xdg/atg/config.jsonc',
      '/xdg/atg/config.json',
      '/home/test/.config/atg/config.jsonc',
      '/home/test/.config/atg/config.json',
      '/home/test/.atg/config.jsonc',
      '/home/test/.atg/config.json',
    ])
  })
  it.each([
    { ...defaultConfig, version: 1 },
    { version: 2, port: 8787, upstreams: {} },
    { ...defaultConfig, d3: {} },
    {
      ...defaultConfig,
      security: { extensions: {}, builtin: { d3: { enabled: false } } },
    },
    {
      ...defaultConfig,
      security: {
        extensions: {},
        builtin: { 'system-one': { enabled: false }, d3: { enabled: false } },
      },
    },
    { ...defaultConfig, explanation: {} },
    { ...defaultConfig, features: {} },
    { ...defaultConfig, nlipEndpoint: 'https://example.com' },
    {
      ...defaultConfig,
      security: {
        extensions: {
          x: { transport: 'http', endpoint: 'http://remote.example', hooks: ['tool.beforeCall'] },
        },
      },
    },
    {
      ...defaultConfig,
      security: {
        extensions: {
          x: {
            transport: 'http',
            endpoint: 'https://example.com',
            hooks: ['tool.beforeCall', 'tool.beforeCall'],
          },
        },
      },
    },
    {
      ...defaultConfig,
      security: {
        extensions: {
          x: { transport: 'http', endpoint: 'https://example.com', hooks: ['unknown'] },
        },
      },
    },
    {
      ...defaultConfig,
      security: {
        extensions: {
          x: {
            transport: 'http',
            endpoint: 'https://example.com',
            hooks: ['tool.beforeCall'],
            token: { plaintext: '[redacted]' },
          },
        },
      },
    },
    {
      ...defaultConfig,
      security: {
        extensions: {},
        llm: {
          endpoint: 'https://user:password@example.com',
          model: 'm',
          key: { plaintext: 'key' },
        },
      },
    },
    {
      ...defaultConfig,
      upstreams: { x: { transport: 'http', url: 'https://example.com?secret=key' } },
    },
  ])('rejects legacy, ambiguous and unsafe configuration (%j)', (input) => {
    expect(() => validateConfig(input)).toThrow()
  })
})
