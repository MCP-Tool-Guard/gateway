import { useRef, useState } from 'react'
import type { DescriptionDraft, GatewayState, RunAction } from '@/lib/api'
import { EmptyState } from '@/components/empty-state'
import { Badge, type BadgeVariant } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Dialog } from '@/components/ui/dialog'
import { SentenceReview } from '@/components/sentence-review'
import { ToolReview } from '@/features/servers/ToolReview'
import { cn } from '@/lib/utils'
import { McpResultInspector } from './McpResultInspector'

type SecurityEvent = GatewayState['events'][number]
type EventFilter = 'tool_call' | 'security_check' | 'all'

const eventFilters: { value: EventFilter; label: string }[] = [
  { value: 'tool_call', label: 'Tool calls' },
  { value: 'security_check', label: 'Security checks' },
  { value: 'all', label: 'All events' },
]

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
const text = (value: unknown) => (typeof value === 'string' ? value : undefined)

function draft(value: unknown): DescriptionDraft | undefined {
  const item = record(value)
  if (
    typeof item.original !== 'string' ||
    typeof item.sanitized !== 'string' ||
    !Array.isArray(item.sentences)
  )
    return
  if (
    !item.sentences.every(
      (sentence) =>
        typeof record(sentence).text === 'string' && typeof record(sentence).removed === 'boolean',
    )
  )
    return
  return item as DescriptionDraft
}

function variantForLabel(label: string): BadgeVariant {
  const normalized = label.toLowerCase()
  if (/(error|fail|denied|deny|block|reject|not_executed)/.test(normalized)) return 'destructive'
  if (/(withheld|unknown|warn|pending|awaiting|expired|override)/.test(normalized)) return 'warning'
  if (/(approved|executed|allowed|ok|pass|success)/.test(normalized)) return 'success'
  if (/(info|attempt|active)/.test(normalized)) return 'info'
  return 'secondary'
}

function httpStatusVariant(status: number): BadgeVariant {
  if (status >= 400) return 'destructive'
  if (status >= 300) return 'warning'
  if (status >= 200) return 'success'
  return 'outline'
}

function outcome(event: SecurityEvent): { label: string; variant: BadgeVariant } {
  const detail = record(event.detail)
  if (
    Array.isArray(detail.history) &&
    detail.history.some((entry) => record(entry).kind === 'error')
  )
    return { label: 'Error', variant: 'destructive' }
  if (detail.approved === true) return { label: 'Approved', variant: 'success' }
  if (detail.approved === false) return { label: 'Denied', variant: 'destructive' }
  if (detail.httpStatus && Number(detail.httpStatus) >= 400)
    return { label: 'Error', variant: 'destructive' }
  if (/fail|error/.test(event.kind)) return { label: 'Error', variant: 'destructive' }
  if (/block|denied|reject/.test(event.kind)) return { label: 'Blocked', variant: 'destructive' }
  const label = text(detail.outcome) ?? text(detail.state) ?? text(detail.action)
  if (label) {
    return {
      label: label.charAt(0).toUpperCase() + label.slice(1),
      variant: variantForLabel(label),
    }
  }
  if (event.kind === 'tool_call') return { label: 'Executed', variant: 'success' }
  return { label: 'Recorded', variant: 'secondary' }
}

function ExtensionChecks({ detail }: { detail: Record<string, unknown> }) {
  if (!Array.isArray(detail.checks)) return null
  return (
    <section className="space-y-3 text-sm" aria-label="Extension outcomes">
      <h3 className="font-medium">Extensions that ran</h3>
      {detail.checks.length === 0 && <p>No extensions ran for this check.</p>}
      {detail.checks.map((value, index) => {
        const check = record(value)
        const extensionName = check.extension === 'system-one' ? 'System One' : text(check.extension)
        const checkOutcome = text(check.outcome)
        const evidence = record(check.reviewEvidence)
        const reviews = Array.isArray(evidence.reviews)
          ? evidence.reviews.flatMap((value) => {
              const review = draft(value)
              return review ? [review] : []
            })
          : []
        return (
          <section key={index} className="space-y-3 rounded-lg bg-muted p-3">
            <h4
              className="flex flex-wrap items-center gap-2 font-medium"
              aria-label={checkOutcome ? `${extensionName ?? ''} · ${checkOutcome}` : extensionName}
            >
              <span>{extensionName}</span>
              {checkOutcome && (
                <Badge variant={variantForLabel(checkOutcome)}>{checkOutcome}</Badge>
              )}
            </h4>
            {reviews.map((review, index) => (
              <SentenceReview key={index} review={review} />
            ))}
            {evidence.status === 'withheld' && (
              <p>Review evidence withheld by size or redaction limits.</p>
            )}
            {evidence.status === 'not_reported' && (
              <p>No sentence review reported by this extension.</p>
            )}
          </section>
        )
      })}
    </section>
  )
}

export function Activity({
  events,
  tools,
  busy,
  run,
  refresh,
}: {
  events: GatewayState['events']
  tools: GatewayState['tools']
  busy: boolean
  run: RunAction
  refresh: () => Promise<void>
}) {
  const [filter, setFilter] = useState<EventFilter>('tool_call')
  const [selectedId, setSelectedId] = useState<number>()
  const filteredEvents = events.filter((event) => filter === 'all' || event.kind === filter)
  const [reviewName, setReviewName] = useState<string>()
  const opener = useRef<HTMLElement | null>(null)
  const selected = events.find((event) => event.id === selectedId)
  const detail = record(selected?.detail)
  const reasons = Array.isArray(detail.reasons)
    ? detail.reasons.filter((reason): reason is string => typeof reason === 'string')
    : []
  const associatedAfter =
    selected?.kind === 'tool_call' && typeof detail.callId === 'string'
      ? events.find(
          (event) =>
            event.kind === 'security_check' &&
            record(event.detail).callId === detail.callId &&
            record(event.detail).hook === 'tool.afterCall',
        )
      : undefined
  const afterDetail = record(associatedAfter?.detail)
  const reviews = (
    Array.isArray(detail.checks)
      ? []
      : [detail.review, ...(Array.isArray(detail.reviews) ? detail.reviews : [])]
  ).flatMap((value) => {
    const review = draft(value)
    return review ? [review] : []
  })
  const eventTool = tools.find(
    (tool) =>
      tool.name === detail.tool ||
      (tool.upstreamName === detail.tool && tool.server === detail.upstream),
  )
  const reviewTool = tools.find((tool) => tool.name === reviewName)
  const history = Array.isArray(detail.history) ? detail.history.map(record) : []
  return (
    <section className="flex min-h-0 flex-1 flex-col gap-4" aria-label="Security events">
      <label className="flex shrink-0 items-center gap-3 text-sm">
        Event type
        <select
          className="min-w-0 rounded-md border bg-background px-3 py-2 focus-visible:outline-2 focus-visible:outline-ring"
          value={filter}
          onChange={(event) => {
            const option = eventFilters.find((option) => option.value === event.target.value)
            if (!option) return
            setFilter(option.value)
            setSelectedId(undefined)
          }}
        >
          {eventFilters.map((option) => (
            <option key={option.value} value={option.value}>
              {option.label}
            </option>
          ))}
        </select>
      </label>
      {!events.length ? (
        <EmptyState title="No security events yet">
          Security-extension checks and blocked calls will appear here.
        </EmptyState>
      ) : (
        <div
          className={cn(
            'grid min-h-0 min-w-0 flex-1 grid-rows-[minmax(0,1fr)] transition-[grid-template-columns,gap] duration-300 ease-out motion-reduce:transition-none lg:grid-cols-[minmax(0,1fr)_minmax(0,0fr)]',
            selected
              ? 'grid-rows-[minmax(0,1fr)_minmax(0,1.3fr)] gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.3fr)] lg:grid-rows-[minmax(0,1fr)]'
              : 'gap-0',
          )}
        >
          <div
            className="min-h-0 min-w-0 overflow-y-auto overscroll-contain rounded-xl bg-card"
            aria-label="Event log"
            tabIndex={0}
          >
            <div className="sticky top-0 z-10 border-b bg-card px-4 py-3 text-xs font-medium text-muted-foreground">
              {filteredEvents.length} of {events.length} events. Select a row to inspect.
            </div>
            {!filteredEvents.length && (
              <p className="p-4 text-sm text-muted-foreground">
                No {filter === 'security_check' ? 'security check' : 'tool call'} events.
              </p>
            )}
            {filteredEvents.map((event) => {
              const item = record(event.detail)
              const eventOutcome = outcome(event)
              return (
                <button
                  key={event.id}
                  type="button"
                  aria-pressed={selectedId === event.id}
                  className={cn(
                    'flex w-full min-w-0 items-start gap-3 border-b px-4 py-3 text-left text-sm last:border-b-0 hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring',
                    selectedId === event.id && 'bg-secondary',
                  )}
                  onClick={() => setSelectedId(event.id)}
                >
                  <span className="min-w-0 flex-1 space-y-1">
                    <strong className="block break-words font-medium">
                      {event.kind.replaceAll('_', ' ')}
                    </strong>
                    <span className="block break-words text-xs text-muted-foreground">
                      {[text(item.hook), text(item.upstream), text(item.tool)]
                        .filter(Boolean)
                        .join(' · ')}
                    </span>
                    <time className="block text-xs text-muted-foreground" dateTime={event.at}>
                      {new Date(event.at).toLocaleString()}
                    </time>
                  </span>
                  <Badge variant={eventOutcome.variant}>{eventOutcome.label}</Badge>
                </button>
              )
            })}
          </div>
          <div
            className={cn(
              'min-h-0 min-w-0 overflow-hidden transition-opacity duration-300 motion-reduce:transition-none',
              selected ? 'opacity-100' : 'hidden opacity-0 lg:block',
            )}
          >
            {selected && (
              <section
                key={selected.id}
                className="h-full min-h-0 min-w-0 space-y-5 overflow-y-auto overscroll-contain rounded-xl bg-card p-5"
                aria-label="Event details"
                tabIndex={0}
              >
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0 space-y-2">
                    <Badge variant={outcome(selected).variant}>{outcome(selected).label}</Badge>
                    <h2 className="break-words text-lg font-semibold">
                      {selected.kind.replaceAll('_', ' ')}
                    </h2>
                    <time className="text-xs text-muted-foreground" dateTime={selected.at}>
                      {new Date(selected.at).toLocaleString()}
                    </time>
                  </div>
                  <Button variant="ghost" onClick={() => setSelectedId(undefined)}>
                    Close details
                  </Button>
                </div>
                <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-2 text-sm">
                  {(
                    [
                      ['Phase', detail.hook],
                      ['Tool', detail.tool],
                      ['Upstream', detail.upstream],
                      ['Extension', detail.extension],
                      ['HTTP status', detail.httpStatus],
                      ['Error code', detail.code],
                      ['State', detail.state],
                      ['Call', detail.callId],
                    ] as const
                  ).map(
                    ([label, value]) =>
                      (typeof value === 'string' || typeof value === 'number') && (
                        <div key={label} className="contents">
                          <dt className="text-muted-foreground">{label}</dt>
                          <dd className="break-words">{value}</dd>
                        </div>
                      ),
                  )}
                </dl>
                <section className="space-y-2 text-sm" aria-label="Decision reasons">
                  <h3 className="font-medium">Reasons</h3>
                  {reasons.length ? (
                    <ul className="list-disc space-y-2 pl-5">
                      {reasons.map((reason, index) => (
                        <li className="whitespace-pre-wrap break-words" key={index}>
                          {reason}
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <p className="text-muted-foreground">No reasons reported.</p>
                  )}
                  {['reason', 'message', 'error'].map(
                    (key) =>
                      text(detail[key]) && (
                        <p className="whitespace-pre-wrap break-words" key={key}>
                          {text(detail[key])}
                        </p>
                      ),
                  )}
                </section>
                {history.length > 0 && (
                  <section className="space-y-3 text-sm" aria-label="Check history">
                    <h3 className="font-medium">Check history</h3>
                    <ol className="space-y-3">
                      {history.map((entry, index) => (
                        <li key={index} className="space-y-2 rounded-lg bg-muted p-3">
                          <div className="flex flex-wrap gap-2">
                            {['extension', 'hook', 'kind', 'stage', 'code'].map((key) => {
                              const value = text(entry[key])
                              if (!value) return null
                              const badgeVariant: BadgeVariant =
                                key === 'kind' && value === 'error' ? 'destructive' : 'outline'
                              return (
                                <Badge variant={badgeVariant} key={key}>
                                  {value}
                                </Badge>
                              )
                            })}
                            {typeof entry.httpStatus === 'number' && (
                              <Badge variant={httpStatusVariant(entry.httpStatus)}>
                                HTTP {entry.httpStatus}
                              </Badge>
                            )}
                          </div>
                          {text(entry.text) && (
                            <p className="whitespace-pre-wrap break-words">{text(entry.text)}</p>
                          )}
                        </li>
                      ))}
                    </ol>
                  </section>
                )}
                {detail.detailWithheld === true && (
                  <p>Check details withheld by size or redaction limits.</p>
                )}
                {detail.checksWithheld === true && (
                  <p>Extension evidence withheld by size or redaction limits.</p>
                )}
                <ExtensionChecks detail={detail} />
                {selected.kind === 'tool_call' && (
                  <section className="space-y-3" aria-label="After-call check">
                    <h3 className="font-medium">After-call check</h3>
                    {associatedAfter ? (
                      <>
                        <div className="flex flex-wrap items-center gap-2 text-sm">
                          <span>tool.afterCall</span>
                          <Badge variant={outcome(associatedAfter).variant}>
                            {outcome(associatedAfter).label}
                          </Badge>
                        </div>
                        <Button
                          variant="secondary"
                          onClick={() => {
                            if (filter !== 'all') setFilter('security_check')
                            setSelectedId(associatedAfter.id)
                          }}
                        >
                          Inspect after-call check
                        </Button>
                        <ExtensionChecks detail={afterDetail} />
                        {afterDetail.checksWithheld === true && (
                          <p>Extension evidence withheld by size or redaction limits.</p>
                        )}
                      </>
                    ) : (
                      <p className="text-sm text-muted-foreground">
                        No linked after-call check available.
                      </p>
                    )}
                  </section>
                )}
                {reviews.map((review, index) => (
                  <SentenceReview key={index} review={review} />
                ))}
                {(detail.hook || /^(tool_|result_blocked)/.test(selected.kind)) && (
                  <McpResultInspector
                    key={selected.id}
                    snapshots={detail.mcp}
                    metadata={detail.hook === 'tool.metadata'}
                    beforeCall={detail.hook === 'tool.beforeCall'}
                    metadataAction={
                      detail.hook === 'tool.metadata' &&
                      (eventTool ? (
                        <Button
                          variant="secondary"
                          onClick={(event) => {
                            opener.current = event.currentTarget
                            setReviewName(eventTool.name)
                          }}
                        >
                          Review tool metadata
                        </Button>
                      ) : (
                        <p className="text-sm text-muted-foreground">
                          This tool is no longer in the current inventory.
                        </p>
                      ))
                    }
                  />
                )}
              </section>
            )}
          </div>
        </div>
      )}
      <Dialog
        open={!!reviewTool}
        onClose={() => setReviewName(undefined)}
        title={`Review ${reviewTool?.upstreamName ?? 'tool'}`}
        finalFocus={opener}
      >
        {reviewTool && (
          <ToolReview
            key={`${reviewTool.name}-${reviewTool.version}`}
            tool={reviewTool}
            busy={busy}
            run={run}
            refresh={refresh}
          />
        )}
      </Dialog>
    </section>
  )
}
