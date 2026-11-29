import type { Check, SecurityChecks } from './security.js'

export const MAX_INSPECTION_BYTES = 32 * 1024
export type JsonCapture =
  | { status: 'available'; value: unknown; credentialsRedacted: true }
  | { status: 'unavailable'; reason: string }
export type McpInspection = Partial<
  Record<'upstreamTool' | 'checkedMetadata' | 'upstreamResult' | 'deliveredResult', JsonCapture>
>

export function captureJson(value: unknown, security: SecurityChecks, check: Check): JsonCapture {
  const safe = security.evidence(value, check, MAX_INSPECTION_BYTES)
  return safe === undefined
    ? {
        status: 'unavailable',
        reason: 'Snapshot omitted. Exceeds 32 KiB or cannot be safely retained.',
      }
    : { status: 'available', value: safe, credentialsRedacted: true }
}
