import { describe, expect, it } from 'vitest'
import {
  Transcript,
  MAX_HISTORY_BYTES,
  MAX_HISTORY_ENTRIES,
  RESULT_REDACTED,
  type HistoryEntry,
} from './transcript.js'

const event = (text: string): Omit<HistoryEntry, 'sequence' | 'at'> => ({
  evaluationId: 'evaluation',
  extension: 'policy',
  hook: 'tool.beforeCall',
  requestId: 'request',
  role: 'se',
  kind: 'decision',
  stage: 'check',
  decision: 'deny',
  origin: 'peer',
  text,
})
describe('bounded safe call transcript', () => {
  it('bounds retained UTF-8 bytes and events, exposes truncation and returns defensive snapshots', () => {
    const transcript = new Transcript()
    for (let i = 0; i < 200; i++) transcript.append(event('🛡'.repeat(4096)))
    const history = transcript.snapshot('call')
    expect(history.revision).toBe(200)
    expect(history.entries.length).toBeLessThanOrEqual(MAX_HISTORY_ENTRIES)
    expect(history.dropped).toBe(200 - history.entries.length)
    expect(Buffer.byteLength(JSON.stringify(history.entries))).toBeLessThanOrEqual(
      MAX_HISTORY_BYTES,
    )
    for (const entry of history.entries) {
      expect(Buffer.byteLength(entry.text)).toBeLessThanOrEqual(4096)
      expect(entry.text).not.toContain('�')
      expect(entry.decision).toBe('deny')
    }
    history.entries[0]!.text = 'mutated'
    expect(transcript.snapshot('call').entries[0]!.text).not.toBe('mutated')
    const short = new Transcript()
    for (let i = 0; i < MAX_HISTORY_ENTRIES + 1; i++) short.append(event(''))
    expect(short.snapshot('call').entries.length).toBeLessThanOrEqual(MAX_HISTORY_ENTRIES)
    expect(short.snapshot('call').dropped).toBeGreaterThan(0)
    transcript.clear()
    expect(transcript.snapshot('call').entries).toEqual([])
  })
  it('permanently suppresses every result-sensitive peer, model and user turn, including before-call rechecks', () => {
    const transcript = new Transcript()
    transcript.append(event('Initial safe reason'))
    transcript.executionStarted()
    for (const hook of ['tool.beforeCall', 'tool.afterCall'] as const) {
      for (const role of ['se', 'atg', 'user'] as const) {
        transcript.append({
          ...event('RESULT_SENTINEL'),
          hook,
          role,
          kind:
            role === 'atg'
              ? 'message-drafted'
              : role === 'user'
                ? 'context-submitted'
                : 'decision',
        })
        transcript.append({ ...event('RESULT_SENTINEL'), hook, role, kind: 'message-sent' })
      }
    }
    const history = transcript.snapshot('call')
    expect(history.entries[0]!.text).toBe('Initial safe reason')
    expect(history.entries.slice(1).every((entry) => entry.text === RESULT_REDACTED)).toBe(true)
    expect(JSON.stringify(history)).not.toContain('RESULT_SENTINEL')
  })
})
