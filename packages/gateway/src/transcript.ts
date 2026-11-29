import type { Hook } from './config.js'

export type HistoryStage = 'check' | 'se-transport' | 'se-protocol' | 'llm' | 'context'
export type HistoryCode =
  | 'se_http'
  | 'se_transport'
  | 'se_protocol'
  | 'llm_http'
  | 'llm_transport'
  | 'llm_response'
  | 'credential'
  | 'check_failed'
  | 'timeout'
export type HistoryEvent = {
  role: 'atg' | 'se' | 'user' | 'system'
  kind:
    | 'check-sent'
    | 'message-drafted'
    | 'message-sent'
    | 'context-submitted'
    | 'decision'
    | 'error'
    | 'pending'
  stage: HistoryStage
  text: string
  decision?: 'approve' | 'deny' | 'info'
  origin?: 'peer' | 'transport'
  code?: HistoryCode
  httpStatus?: number
}
export type HistoryEntry = HistoryEvent & {
  sequence: number
  at: string
  evaluationId: string
  extension: string
  hook: Hook
  requestId: string
}
export type HistoryRecorder = (entry: Omit<HistoryEntry, 'sequence' | 'at'>) => void

/** The registry retains at most 256 transcripts, each capped at 32 KiB, for 8 MiB total. */
export const MAX_HISTORY_BYTES = 32 * 1024
export const MAX_HISTORY_ENTRIES = 128
export const RESULT_REDACTED = '[Result-sensitive text withheld]'
function boundedText(text: string): string {
  if (Buffer.byteLength(text) <= 4096) return text
  const marker = '[Text truncated]'
  let length = Buffer.byteLength(marker)
  let output = ''
  for (const character of text) {
    length += Buffer.byteLength(character)
    if (length > 4096) break
    output += character
  }
  return output + marker
}
export class Transcript {
  private entries: { entry: HistoryEntry; bytes: number }[] = []
  private retainedBytes = 2
  private revision = 0
  private dropped = 0
  private resultSensitive = false
  executionStarted() {
    this.resultSensitive = true
  }
  append(input: Omit<HistoryEntry, 'sequence' | 'at'>) {
    try {
      const prose =
        input.role === 'se' ||
        input.role === 'user' ||
        input.kind === 'message-drafted' ||
        input.kind === 'message-sent'
      const entry: HistoryEntry = {
        ...input,
        text: boundedText(this.resultSensitive && prose ? RESULT_REDACTED : input.text),
        sequence: ++this.revision,
        at: new Date().toISOString(),
      }
      const bytes = Buffer.byteLength(JSON.stringify(entry)) + 1
      if (bytes + 2 > MAX_HISTORY_BYTES) {
        this.dropped++
        return
      }
      while (
        this.entries.length &&
        (this.entries.length >= MAX_HISTORY_ENTRIES ||
          this.retainedBytes + bytes > MAX_HISTORY_BYTES)
      ) {
        this.retainedBytes -= this.entries.shift()!.bytes
        this.dropped++
      }
      this.entries.push({ entry, bytes })
      this.retainedBytes += bytes
    } catch {
      this.dropped++
    }
  }
  snapshot(callId: string) {
    return {
      callId,
      revision: this.revision,
      entries: this.entries.map(({ entry }) => ({ ...entry })),
      dropped: this.dropped,
    }
  }
  clear() {
    this.entries = []
    this.retainedBytes = 2
  }
}
