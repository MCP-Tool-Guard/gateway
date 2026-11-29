import { useEffect, useState } from 'react'
import { RefreshCw } from 'lucide-react'
import {
  errorMessage,
  gateway,
  type RunAction,
  type SessionHistoryView,
  type SessionState,
  type SessionSummary,
} from '@/lib/api'
import { Card, CardContent } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import { Badge, type BadgeVariant } from '@/components/ui/badge'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { EmptyState } from '@/components/empty-state'
import {
  Sheet,
  SheetTrigger,
  SheetContent,
  SheetHeader,
  SheetTitle,
  SheetDescription,
} from '@/components/ui/sheet'
import { NegotiationHistory } from './NegotiationHistory'

const states: Record<SessionState, { label: string; variant: BadgeVariant }> = {
  awaiting_user: { label: 'Awaiting context', variant: 'warning' },
  approved: { label: 'Extension approved', variant: 'success' },
  attempted: { label: 'Invocation attempted', variant: 'info' },
  closed: { label: 'Closed', variant: 'secondary' },
  expired: { label: 'Expired', variant: 'warning' },
  failed: { label: 'Failed', variant: 'destructive' },
}

type HistoryLoad =
  | { state: 'loading' }
  | { state: 'ready'; view: SessionHistoryView }
  | { state: 'error'; message: string }

function Summary({ session }: { session: SessionSummary }) {
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <h2 className="break-all font-semibold">{session.tool}</h2>
          <p className="break-all text-sm text-muted-foreground">
            {session.upstream} / {session.extension}
          </p>
          <p className="break-all font-mono text-xs text-muted-foreground">{session.id}</p>
        </div>
        <Badge variant={states[session.state].variant}>{states[session.state].label}</Badge>
      </div>
      <p className="text-xs text-muted-foreground">
        Created{' '}
        <time dateTime={session.createdAt}>{new Date(session.createdAt).toLocaleString()}</time>
        {' · '}Expires{' '}
        <time dateTime={session.expiresAt}>{new Date(session.expiresAt).toLocaleString()}</time>
      </p>
      {session.reasons.length > 0 && (
        <ul className="list-disc space-y-1 pl-5 text-sm break-words" aria-label="Extension reasons">
          {session.reasons.map((reason, index) => (
            <li key={index}>{reason}</li>
          ))}
        </ul>
      )}
    </div>
  )
}

function HistoryPanel({ id }: { id: string }) {
  const [load, setLoad] = useState<HistoryLoad>({ state: 'loading' })
  const [revision, setRevision] = useState(0)
  useEffect(() => {
    const controller = new AbortController()
    setLoad({ state: 'loading' })
    gateway.sessionHistory(id, controller.signal).then(
      (view) => {
        if (!controller.signal.aborted) setLoad({ state: 'ready', view })
      },
      (error) => {
        if (!controller.signal.aborted) setLoad({ state: 'error', message: errorMessage(error) })
      },
    )
    return () => controller.abort()
  }, [id, revision])
  return (
    <>
      <Button
        variant="secondary"
        disabled={load.state === 'loading'}
        onClick={() => setRevision((value) => value + 1)}
      >
        <RefreshCw /> Refresh history
      </Button>
      {load.state === 'loading' && <p role="status">Loading history…</p>}
      {load.state === 'error' && (
        <Alert variant="destructive" role="alert">
          <AlertDescription>{load.message}</AlertDescription>
        </Alert>
      )}
      {load.state === 'ready' && (
        <>
          <Summary session={load.view} />
          <NegotiationHistory history={load.view.history} />
        </>
      )}
    </>
  )
}

export function Sessions({
  sessions,
  busy,
  run,
  refresh,
}: {
  sessions: SessionSummary[]
  busy: boolean
  run: RunAction
  refresh: () => Promise<void>
}) {
  const [selected, setSelected] = useState<string>()
  return (
    <Sheet
      open={!!selected}
      onOpenChange={(open) => {
        if (!open) setSelected(undefined)
      }}
    >
      <div className="space-y-6">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <p className="max-w-2xl text-sm text-muted-foreground">
            Choose a negotiation session to view its read-only conversation. Start negotiations and
            send context through your MCP client.
          </p>
          <Button
            variant="secondary"
            disabled={busy}
            onClick={() =>
              void run(async () => {
                await refresh()
                return 'Session summaries refreshed.'
              })
            }
          >
            <RefreshCw /> Refresh sessions
          </Button>
        </div>
        <h2 className="text-lg font-semibold">Negotiation history</h2>
        <Alert>
          <AlertDescription>
            History is bounded and redacted. Sessions expire within 15 minutes and are lost on
            restart. Viewing history never requests approval or executes upstream.
          </AlertDescription>
        </Alert>
        <section className="space-y-4" aria-label="Public session summaries">
          {!sessions.length && (
            <EmptyState title="No negotiation sessions">
              Sessions started through MCP appear here while retained by ATG.
            </EmptyState>
          )}
          {sessions.map((session) => (
            <Card
              key={session.id}
              role="article"
              aria-label={`Session ${session.id}`}
              className="min-w-0"
            >
              <CardContent className="space-y-4">
                <Summary session={session} />
                <SheetTrigger
                  render={<Button variant="secondary" />}
                  onClick={() => setSelected(session.id)}
                >
                  View chat
                </SheetTrigger>
              </CardContent>
            </Card>
          ))}
        </section>
      </div>
      <SheetContent
        side="right"
        className="min-w-0 overflow-hidden data-[side=right]:w-full data-[side=right]:sm:max-w-xl"
      >
        <SheetHeader className="shrink-0 pr-12">
          <SheetTitle>Negotiation history</SheetTitle>
          <SheetDescription>
            Read-only conversation. Refresh history to load new entries.
          </SheetDescription>
        </SheetHeader>
        <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-4 pb-6">
          {selected && <HistoryPanel key={selected} id={selected} />}
        </div>
      </SheetContent>
    </Sheet>
  )
}
