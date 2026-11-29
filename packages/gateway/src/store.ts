import { DatabaseSync } from 'node:sqlite'
import { mkdirSync, chmodSync } from 'node:fs'
import { dirname } from 'node:path'
import type { Tool } from '@modelcontextprotocol/sdk/types.js'

export interface DescriptionRevision {
  description: string
  originalHash: string
  policyHash: string
  status: 'approved' | 'blocked'
  reasons: string[]
}
export interface MetadataOverride {
  id: string
  bindingHash: string
  originalHash: string
  metadataHash: string
  policyHash: string
  denialHash: string
  createdAt: string
}
export interface OverrideState {
  generation: number
  grant?: MetadataOverride
}
export interface ToolRecord {
  descriptionDraft?: import('./security.js').Review
  metadataOverride?: MetadataOverride
  revision?: DescriptionRevision
  name: string
  server: string
  upstreamName: string
  version: string
  original: Tool
  review: {
    level: 'green' | 'red'
    score: number
    reasons: string[]
    engine: 'security-extensions'
    failed?: boolean
  }
  updatedAt: string
}
export interface Report {
  server: string
  status: 'ok' | 'failed' | 'disabled'
  tools: number
  checkedAt: string
  message?: string
}
export class Store {
  readonly db: DatabaseSync
  constructor(path: string) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    this.db = new DatabaseSync(path)
    if (path !== ':memory:') chmodSync(path, 0o600)
    this.db.exec(`PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS tools (name TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS reports (server TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS description_revisions (name TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS metadata_overrides (name TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS override_audit (id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, kind TEXT NOT NULL, detail TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS events (id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, kind TEXT NOT NULL, detail TEXT NOT NULL);`)
  }
  tools(): ToolRecord[] {
    return this.db
      .prepare('SELECT data FROM tools ORDER BY name')
      .all()
      .map((row) => JSON.parse(String(row.data)) as ToolRecord)
      .filter((record) => record.review.engine === 'security-extensions')
  }
  tool(name: string): ToolRecord | undefined {
    const row = this.db.prepare('SELECT data FROM tools WHERE name=?').get(name)
    const record = row ? (JSON.parse(String(row.data)) as ToolRecord) : undefined
    return record?.review.engine === 'security-extensions' ? record : undefined
  }
  putTool(tool: ToolRecord) {
    this.db
      .prepare('INSERT INTO tools VALUES (?,?) ON CONFLICT(name) DO UPDATE SET data=excluded.data')
      .run(tool.name, JSON.stringify(tool))
  }
  putReviewedTools(tools: ToolRecord[]) {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      for (const tool of tools) {
        if (tool.revision) this.putRevision(tool.name, tool.revision)
        this.putTool(tool)
      }
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }
  revision(name: string): DescriptionRevision | undefined {
    const row = this.db.prepare('SELECT data FROM description_revisions WHERE name=?').get(name)
    return row ? (JSON.parse(String(row.data)) as DescriptionRevision) : undefined
  }
  putRevision(name: string, revision: DescriptionRevision) {
    this.db
      .prepare(
        'INSERT INTO description_revisions VALUES (?,?) ON CONFLICT(name) DO UPDATE SET data=excluded.data',
      )
      .run(name, JSON.stringify(revision))
  }
  overrideState(name: string): OverrideState {
    const row = this.db.prepare('SELECT data FROM metadata_overrides WHERE name=?').get(name)
    return row ? (JSON.parse(String(row.data)) as OverrideState) : { generation: 0 }
  }
  setOverride(name: string, grant: MetadataOverride | undefined, kind: string, detail: unknown) {
    const generation = this.overrideState(name).generation + 1
    this.db.exec('BEGIN IMMEDIATE')
    try {
      this.db
        .prepare(
          'INSERT INTO metadata_overrides VALUES (?,?) ON CONFLICT(name) DO UPDATE SET data=excluded.data',
        )
        .run(name, JSON.stringify({ generation, grant }))
      this.db
        .prepare('INSERT INTO override_audit(at,kind,detail) VALUES (?,?,?)')
        .run(new Date().toISOString(), kind, JSON.stringify(detail))
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }
  overrideAudit() {
    return this.db
      .prepare('SELECT id,at,kind,detail FROM override_audit ORDER BY id DESC')
      .all()
      .map((row) => ({
        id: Number(row.id),
        at: String(row.at),
        kind: String(row.kind),
        detail: JSON.parse(String(row.detail)),
      }))
  }
  retainTools(names: Set<string>) {
    for (const tool of this.tools())
      if (!names.has(tool.name)) this.db.prepare('DELETE FROM tools WHERE name=?').run(tool.name)
  }
  retainReports(servers: Set<string>) {
    for (const report of this.reports())
      if (!servers.has(report.server))
        this.db.prepare('DELETE FROM reports WHERE server=?').run(report.server)
  }
  report(report: Report) {
    this.db
      .prepare(
        'INSERT INTO reports VALUES (?,?) ON CONFLICT(server) DO UPDATE SET data=excluded.data',
      )
      .run(report.server, JSON.stringify(report))
  }
  reports(): Report[] {
    return this.db
      .prepare('SELECT data FROM reports ORDER BY server')
      .all()
      .map((row) => JSON.parse(String(row.data)))
  }
  event(kind: string, detail: unknown) {
    this.db
      .prepare('INSERT INTO events(at,kind,detail) VALUES (?,?,?)')
      .run(new Date().toISOString(), kind, JSON.stringify(detail))
    this.db.exec(
      'DELETE FROM events WHERE id NOT IN (SELECT id FROM events ORDER BY id DESC LIMIT 200)',
    )
  }
  events() {
    return this.db
      .prepare('SELECT id,at,kind,detail FROM events ORDER BY id DESC LIMIT 200')
      .all()
      .map((row) => ({
        id: Number(row.id),
        at: String(row.at),
        kind: String(row.kind),
        detail: JSON.parse(String(row.detail)),
      }))
  }
  close() {
    this.db.close()
  }
}
