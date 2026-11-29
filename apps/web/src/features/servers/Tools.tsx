import { useRef, useState } from 'react'
import { Dialog } from '@/components/ui/dialog'
import type { Tool, RunAction } from '@/lib/api'
import { EmptyState } from '@/components/empty-state'
import { DashboardLink, type DashboardRoute } from '@/app/routes'
import { Input } from '@/components/ui/input'
import { Badge } from '@/components/ui/badge'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { ToolReview } from './ToolReview'
import { reviewPresentation } from './review-presentation'
import { cn } from '@/lib/utils'

type Filter = 'all' | 'available' | 'quarantined'
export function Tools({
  tools,
  route,
  navigate,
  busy,
  run,
  refresh,
}: {
  tools: Tool[]
  busy: boolean
  run: RunAction
  refresh: () => Promise<void>
  route: Extract<DashboardRoute, { view: 'inventory' }>
  navigate: (route: DashboardRoute) => void
}) {
  const opener = useRef<HTMLElement | null>(null)
  const fallback = useRef<HTMLDivElement>(null)
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState<Filter>('all')
  const tool = tools.find((item) => item.name === route.tool)
  const visible = tools.filter(
    (item) =>
      item.upstreamName.toLowerCase().includes(query.toLowerCase()) &&
      (filter === 'all' || (filter === 'available' ? !!item.effective : !item.effective)),
  )
  return (
    <div ref={fallback} tabIndex={-1} className="min-w-0 space-y-6">
      <section className="min-w-0 space-y-4 rounded-xl border bg-card p-4" aria-label="Tools">
        <div className="flex items-center justify-between">
          <h2 className="font-semibold">Tools</h2>
          <span className="text-xs text-muted-foreground">
            {visible.length} of {tools.length}
          </span>
        </div>
        <Input
          type="search"
          aria-label="Search tools"
          placeholder="Search tools"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
        <Select
          value={filter}
          onValueChange={(value) => {
            if (value) setFilter(value as Filter)
          }}
        >
          <SelectTrigger className="w-full" aria-label="Filter tools">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">All tools</SelectItem>
            <SelectItem value="available">Available</SelectItem>
            <SelectItem value="quarantined">Quarantined</SelectItem>
          </SelectContent>
        </Select>
        <div
          className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3"
          onClickCapture={(event) => {
            const link = (event.target as HTMLElement).closest('a')
            if (link) opener.current = link
          }}
        >
          {visible.map((item) => {
            const review = reviewPresentation(item)
            return (
              <DashboardLink
                key={item.name}
                route={{ ...route, tool: item.name }}
                navigate={navigate}
                current={route.tool === item.name}
                className={cn(
                  'flex flex-col gap-2 rounded-lg border p-3 text-sm transition-colors hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring',
                  route.tool === item.name && 'border-primary bg-accent',
                )}
              >
                <strong className="break-all font-medium">{item.upstreamName}</strong>
                <Badge variant={review.variant}>{review.label}</Badge>
                <span className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
                  <span
                    aria-hidden="true"
                    className={cn(
                      'size-1.5 shrink-0 rounded-full',
                      review.accessVariant === 'success'
                        ? 'bg-success'
                        : review.accessVariant === 'warning'
                          ? 'bg-warning'
                          : 'bg-destructive',
                    )}
                  />
                  {review.access}
                </span>
              </DashboardLink>
            )
          })}
          {!visible.length && (
            <p className="py-4 text-sm text-muted-foreground">
              {tools.length
                ? 'No tools match your search and filter.'
                : 'No tools discovered. Check your upstream connections.'}
            </p>
          )}
        </div>
      </section>
      <Dialog
        open={!!tool}
        onClose={() => navigate({ view: 'inventory', server: route.server })}
        title={`Review ${tool?.upstreamName ?? 'tool'}`}
        finalFocus={opener.current?.isConnected ? opener : fallback}
      >
        {tool && (
          <ToolReview
            key={`${tool.name}-${tool.version}`}
            tool={tool}
            busy={busy}
            run={run}
            refresh={refresh}
          />
        )}
      </Dialog>
      {!tool && (
        <EmptyState title={route.tool !== undefined ? 'Tool not found' : 'Select a tool to review'}>
          {route.tool !== undefined
            ? 'This tool is not in the current server inventory. Select another tool or rescan the upstream.'
            : undefined}
        </EmptyState>
      )}
    </div>
  )
}
