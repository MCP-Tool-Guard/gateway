import { describe, expect, it, vi } from 'vitest'
import { SystemOneVerifier } from '@atg/instruction-verifier'
import { createSystemOneEvaluator } from './index.js'

describe('after-call screening before sentence review', () => {
  it('returns a safe aggregate result without rescanning its fields', async () => {
    const provider = vi.fn<typeof fetch>(async (_url, init) => {
      const body = JSON.parse(String(init?.body))
      if (Object.hasOwn(body, 'states'))
        return Response.json({ detail: 'Expected one state' }, { status: 400 })
      return Response.json({ answers: { injected: { noul: 0.05 } } })
    })
    const evaluate = createSystemOneEvaluator(
      new SystemOneVerifier({
        key: 'synthetic-screening-key',
        consent: true,
        fetch: provider,
      }),
    )
    const result = {
      content: [{ type: 'text', text: 'Email sent to recipient@example.test.' }],
      structuredContent: {
        email: { to: 'recipient@example.test', subject: 'Hi', body: 'Hi there!' },
        executionCount: 1,
      },
    }
    const decision = await evaluate({
      version: 2,
      requestId: 'safe-email',
      subjectHash: 'safe-email-hash',
      hook: 'tool.afterCall',
      upstream: 'email',
      tool: 'send_email',
      metadata: {},
      result,
      context: [],
    })
    expect(decision.decision).toBe('approve')
    if ('sanitizedResult' in decision) expect(decision.sanitizedResult).toEqual(result)
    expect(provider).toHaveBeenCalledTimes(1)
    expect(JSON.parse(String(provider.mock.calls[0]![1]!.body)).state).toBe(JSON.stringify(result))
  })
})
