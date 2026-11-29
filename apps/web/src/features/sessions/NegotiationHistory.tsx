import { useState } from 'react'
import type { SessionHistory, HistoryEntry } from '@/lib/api'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'

const roles = { atg: 'ATG', se: 'SE', user: 'You', system: 'System' }
const stages = {
  check: 'Security check',
  'se-transport': 'SE transport',
  'se-protocol': 'SE protocol',
  context: 'Context',
}
const kinds: Record<HistoryEntry['kind'], string> = {
  pending: 'Requested',
  'check-sent': 'Check sent',
  'message-sent': 'Message sent',
  'context-submitted': 'Context submitted',
  decision: 'Decision',
  error: 'Failed closed',
}
export function NegotiationHistory({ history }: { history: SessionHistory }) {
  const [showTechnical, setShowTechnical] = useState(false)
  const messages = history.entries.filter(
    (entry) => entry.role === 'user' || entry.role === 'se' || entry.kind === 'error',
  )
  const entries = showTechnical ? history.entries : messages
  return (
    <section className="min-w-0 space-y-4" aria-label="Conversation">
      {history.entries.length > messages.length && (
        <Button
          variant="ghost"
          aria-pressed={showTechnical}
          onClick={() => setShowTechnical((value) => !value)}
        >
          {showTechnical ? 'Hide technical events' : 'Show technical events'}
        </Button>
      )}
      {history.dropped > 0 && (
        <p role="status" className="text-sm">
          History truncated. {history.dropped} earlier events were dropped to keep memory bounded.
        </p>
      )}
      {!entries.length && (
        <p className="text-sm text-muted-foreground">
          {history.entries.length
            ? 'No conversation messages yet.'
            : 'No negotiation history retained.'}
        </p>
      )}
      {entries.map((entry, index) => {
        const previous = entries[index - 1]
        const group =
          !previous ||
          previous.evaluationId !== entry.evaluationId ||
          previous.extension !== entry.extension
        const chat = entry.role === 'user' || entry.role === 'se'
        return (
          <div key={entry.sequence} className="min-w-0 space-y-2">
            {group && (
              <h3 className="break-all border-t pt-4 text-xs text-muted-foreground">
                {entry.extension} · {entry.hook}
              </h3>
            )}
            <article
              className={
                chat
                  ? `min-w-0 max-w-[95%] space-y-2 rounded-xl border p-3 ${entry.role === 'user' ? 'ml-auto bg-primary/10' : 'mr-auto bg-muted'}`
                  : 'min-w-0 space-y-2 border-l-2 py-2 pl-3 text-xs text-muted-foreground'
              }
              aria-label={`${roles[entry.role]} ${kinds[entry.kind]}`}
            >
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-medium">{roles[entry.role]}</span>
                {entry.kind === 'error' ? (
                  <Badge variant="destructive">{kinds[entry.kind]}</Badge>
                ) : (
                  <span className="text-xs text-muted-foreground">{kinds[entry.kind]}</span>
                )}
                {entry.decision && (
                  <Badge variant={entry.decision === 'deny' ? 'destructive' : 'success'}>
                    {entry.decision === 'approve' ? 'Approve' : 'Deny'}
                  </Badge>
                )}
                {entry.origin === 'transport' && (
                  <Badge variant="warning">Transport rejection</Badge>
                )}
              </div>
              {!chat && (
                <p className="text-xs text-muted-foreground">
                  {stages[entry.stage]}
                  {entry.httpStatus !== undefined ? ` · HTTP ${entry.httpStatus}` : ''}
                  {entry.code ? ` · ${entry.code}` : ''}
                </p>
              )}
              <p className="whitespace-pre-wrap break-words [overflow-wrap:anywhere]">
                {entry.text || 'No reason supplied.'}
              </p>
              <time dateTime={entry.at} className="text-xs text-muted-foreground">
                {new Date(entry.at).toLocaleString()}
              </time>
            </article>
          </div>
        )
      })}
    </section>
  )
}
