import type { Hono } from 'hono'
import { listenerPort, sameOriginRequest } from '../../packages/gateway/src/origin-policy.js'
import { workspaceCss, workspaceHtml, workspaceScript } from './workspace-ui.js'

export type DriveState = {
  files: { id: string; name: string; text: string }[]
  executionCount: number
  executions: { execution: number; tool: string; file_id: string }[]
}
export type CalendarState = {
  events: { id: string; title: string; start: string; end: string; description: string }[]
  executionCount: number
  executions: (
    | { execution: number; tool: 'get_event'; event_id: string }
    | { execution: number; tool: 'list_events' }
  )[]
}
export type WorkspaceSnapshot = {
  drive: DriveState
  calendar:
    { status: 'available'; state: CalendarState } | { status: 'unavailable'; reason: string }
}

function isCalendarState(value: unknown): value is CalendarState {
  if (!value || typeof value !== 'object') return false
  const state = value as Record<string, unknown>
  return (
    Number.isSafeInteger(state.executionCount) &&
    Array.isArray(state.events) &&
    state.events.every(
      (event) =>
        event &&
        ['id', 'title', 'start', 'end', 'description'].every(
          (key) => typeof event[key] === 'string',
        ),
    ) &&
    Array.isArray(state.executions) &&
    state.executions.every(
      (entry) =>
        entry &&
        Number.isSafeInteger(entry.execution) &&
        ((entry.tool === 'get_event' && typeof entry.event_id === 'string') ||
          (entry.tool === 'list_events' && entry.event_id === undefined)),
    )
  )
}

export function mountWorkspace(
  drive: { app: Hono; state: () => DriveState; reset: () => void },
  calendarFetch: typeof fetch = fetch,
) {
  const calendarOrigin = 'http://127.0.0.1:8796'
  async function calendarState(reset: boolean): Promise<WorkspaceSnapshot['calendar']> {
    try {
      const response = await calendarFetch(`${calendarOrigin}/api/${reset ? 'reset' : 'state'}`, {
        method: reset ? 'POST' : 'GET',
        headers: reset ? { Origin: calendarOrigin } : {},
        signal: AbortSignal.timeout(1500),
        redirect: 'error',
      })
      if (!response.ok) throw new Error('Calendar request failed')
      const state: unknown = await response.json()
      if (!isCalendarState(state)) throw new Error('Invalid calendar state')
      return { status: 'available', state }
    } catch {
      return {
        status: 'unavailable',
        reason: 'Calendar unavailable. Start the calendar service on port 8796.',
      }
    }
  }
  drive.app.get('/', (c) => {
    c.header(
      'Content-Security-Policy',
      "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
    )
    c.header('X-Content-Type-Options', 'nosniff')
    return c.html(workspaceHtml)
  })
  drive.app.get('/workspace.css', (c) => {
    c.header('Content-Type', 'text/css; charset=utf-8')
    return c.body(workspaceCss)
  })
  drive.app.get('/workspace.js', (c) => {
    c.header('Content-Type', 'text/javascript; charset=utf-8')
    return c.body(workspaceScript)
  })
  drive.app.get('/api/workspace', async (c) => {
    const calendar = await calendarState(false)
    return c.json({ drive: drive.state(), calendar } satisfies WorkspaceSnapshot)
  })
  drive.app.post('/api/workspace/reset', async (c) => {
    if (
      !sameOriginRequest(
        c.req.header('host') ?? new URL(c.req.url).host,
        c.req.header('origin'),
        'drive',
        listenerPort(c.env, 8795),
        true,
      )
    )
      return c.json({ reason: 'Explicit same-origin access required' }, 403)
    const calendar = await calendarState(true)
    drive.reset()
    return c.json({ drive: drive.state(), calendar } satisfies WorkspaceSnapshot)
  })
}
