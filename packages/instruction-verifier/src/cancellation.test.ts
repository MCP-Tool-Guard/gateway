import { afterEach, describe, expect, it, vi } from 'vitest'
import { SystemOneVerifier } from './index.js'

const answer = (noul: number) => Response.json({ answers: { injected: { noul } } })
function pendingProvider(debug = false) {
  const active: {
    text: string
    signal: AbortSignal
    resolve: (response: Response) => void
  }[] = []
  const provider = vi.fn<typeof fetch>(
    (_url, init) =>
      new Promise((resolve) => {
        active.push({
          text: JSON.parse(String(init?.body)).state,
          signal: init!.signal!,
          resolve,
        })
      }),
  )
  const verifier = new SystemOneVerifier({
    key: 'synthetic-key',
    consent: true,
    fetch: provider,
    debug,
    debugState: false,
  })
  return { active, provider, verifier }
}
async function flush() {
  for (let index = 0; index < 12; index++) await Promise.resolve()
}
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('single-state operation queue', () => {
  it('limits concurrency to three and retains input order after out-of-order completion', async () => {
    const { active, verifier, provider } = pendingProvider()
    const result = verifier.scores(['0', '1', '2', '3', '4'], 'tool_output')
    expect(provider).toHaveBeenCalledTimes(3)
    active[2]!.resolve(answer(0.2))
    await flush()
    expect(provider).toHaveBeenCalledTimes(4)
    active[3]!.resolve(answer(0.3))
    await flush()
    expect(provider).toHaveBeenCalledTimes(5)
    active[4]!.resolve(answer(0.4))
    active[1]!.resolve(answer(0.1))
    active[0]!.resolve(answer(0))
    expect(await result).toEqual([0, 0.1, 0.2, 0.3, 0.4])
  })

  it('aborts active requests and stops queued work on provider failure without retry', async () => {
    const { active, verifier, provider } = pendingProvider()
    const result = verifier.scores(['0', '1', '2', '3', '4'], 'tool_metadata')
    const rejected = expect(result).rejects.toThrow('System One request failed')
    active[1]!.resolve(new Response('', { status: 400 }))
    await rejected
    expect(provider).toHaveBeenCalledTimes(3)
    expect(active.every(({ signal }) => signal.aborted)).toBe(true)
  })

  it('pairs debug events for each HTTP request when failure aborts other workers', async () => {
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    const { active, verifier } = pendingProvider(true)
    const result = verifier.scores(
      ['private zero', 'private one', 'private two', 'not sent'],
      'tool_output',
    )
    const rejected = expect(result).rejects.toThrow('System One request failed')
    active[1]!.resolve(new Response('', { status: 400 }))
    await rejected
    const events = stderr.mock.calls.map(([line]) => JSON.parse(String(line)))
    const requests = events.filter(({ event }) => event === 'request')
    expect(events).toHaveLength(6)
    expect(requests).toHaveLength(3)
    for (const request of requests) {
      expect(request.batchSize).toBe(1)
      const results = events.filter(
        ({ event, requestId }) => event === 'result' && requestId === request.requestId,
      )
      expect(results).toHaveLength(1)
      expect(results[0].outcome).not.toBe('success')
    }
    expect(JSON.stringify(events)).not.toMatch(/private|not sent/)
  })

  it('honors external cancellation even if a provider mock ignores its signal', async () => {
    const { active, verifier, provider } = pendingProvider()
    const controller = new AbortController()
    const result = verifier.scores(['0', '1', '2', '3'], 'tool_output', controller.signal)
    const rejected = expect(result).rejects.toThrow('cancelled')
    controller.abort(new Error('cancelled'))
    await rejected
    expect(provider).toHaveBeenCalledTimes(3)
    expect(active.every(({ signal }) => signal.aborted)).toBe(true)
    await expect(
      verifier.scores(['not started'], 'tool_output', controller.signal),
    ).rejects.toThrow('cancelled')
    expect(provider).toHaveBeenCalledTimes(3)
  })

  it('uses one thirty-second budget rather than restarting it when a worker takes a new item', async () => {
    vi.useFakeTimers()
    const { active, verifier, provider } = pendingProvider()
    const result = verifier.scores(['0', '1', '2', '3', '4'], 'tool_output')
    const rejected = expect(result).rejects.toThrow('timed out')
    await vi.advanceTimersByTimeAsync(29_000)
    active[0]!.resolve(answer(0))
    await flush()
    expect(provider).toHaveBeenCalledTimes(4)
    await vi.advanceTimersByTimeAsync(1_000)
    await rejected
    expect(provider).toHaveBeenCalledTimes(4)
    expect(active.every(({ signal }) => signal.aborted)).toBe(true)
  })

  it('shares the sanitize budget across detection and sentence review', async () => {
    vi.useFakeTimers()
    const { active, verifier, provider } = pendingProvider()
    const result = verifier.sanitize(['Safe. Remove this.'], 'tool_output')
    const rejected = expect(result).rejects.toThrow('timed out')
    await vi.advanceTimersByTimeAsync(29_000)
    active[0]!.resolve(answer(1))
    await flush()
    expect(provider).toHaveBeenCalledTimes(3)
    await vi.advanceTimersByTimeAsync(1_000)
    await rejected
    expect(active.every(({ signal }) => signal.aborted)).toBe(true)
  })

  it('shares the scan budget across output and metadata contexts and fails closed', async () => {
    vi.useFakeTimers()
    const { active, verifier, provider } = pendingProvider()
    const result = verifier.scan({
      items: [{ text: 'Output.' }, { text: 'Metadata.', context: 'tool_metadata' }],
    })
    await vi.advanceTimersByTimeAsync(29_000)
    active[0]!.resolve(answer(0))
    await flush()
    expect(provider).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(await result).toMatchObject({ verdict: 'unsafe', reason: 'verifier_error' })
    expect(active.every(({ signal }) => signal.aborted)).toBe(true)
  })
})
