import { ArrowUpRight, MoreHorizontal, Server } from 'lucide-react'
import type { GatewayState } from '@/lib/api'
import { DashboardLink, type DashboardRoute } from '@/app/routes'
import { Card, CardContent } from '@/components/ui/card'
import { Badge, type BadgeVariant } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { EmptyState } from '@/components/empty-state'
import type { UpstreamEditorState } from './UpstreamEditor'

const serverStatus = (status: string): { label: string; variant: BadgeVariant } => {
  if (status === 'ok') return { label: 'Connected', variant: 'success' }
  if (status === 'disabled') return { label: 'Disabled', variant: 'secondary' }
  if (status === 'connecting') return { label: 'Connecting…', variant: 'info' }
  if (status === 'pending') return { label: 'Pending restart', variant: 'warning' }
  return { label: 'Unavailable', variant: 'destructive' }
}

export function Servers({
  state,
  busy,
  navigate,
  edit,
}: {
  state: GatewayState
  busy: boolean
  navigate: (route: DashboardRoute) => void
  edit: (editor: UpstreamEditorState) => void
}) {
  const servers = state.upstreams
    ? Object.entries(state.upstreams).map(
        ([server, upstream]) =>
          state.reports.find((item) => item.server === server) ?? {
            server,
            status: upstream.disabled ? 'disabled' : 'connecting',
            tools: 0,
            checkedAt: '',
            message: upstream.disabled
              ? 'Disabled in saved configuration.'
              : 'Connecting to upstream server…',
          },
      )
    : state.reports
  if (!servers.length)
    return (
      <EmptyState title="No upstream servers configured">
        Use Add server to connect an upstream.
      </EmptyState>
    )
  return (
    <section className="grid gap-4 md:grid-cols-2 xl:grid-cols-3" aria-label="Upstream servers">
      {servers.map((report) => {
        const status = serverStatus(report.status)
        return (
        <Card key={report.server} role="article" className="relative min-w-0">
          <CardContent>
            <DashboardLink
              route={{ view: 'inventory', server: report.server }}
              navigate={navigate}
              className="flex flex-col gap-4 rounded-md focus-visible:outline-2 focus-visible:outline-ring"
            >
              <div className="flex items-center gap-3 pr-8">
                <Server className="size-5 shrink-0 text-muted-foreground" />
                <h2 className="truncate font-semibold">{report.server}</h2>
              </div>
              <Badge variant={status.variant}>{status.label}</Badge>
              <p className="break-words text-sm text-muted-foreground">
                {report.status === 'ok'
                  ? `${report.tools} tools discovered`
                  : (report.message ?? 'Server unavailable')}
              </p>
              {report.checkedAt && (
                <time className="text-xs text-muted-foreground" dateTime={report.checkedAt}>
                  Checked {new Date(report.checkedAt).toLocaleTimeString()}
                </time>
              )}
              <span className="flex items-center gap-1 text-sm font-medium">
                Open inventory <ArrowUpRight className="size-4" />
              </span>
            </DashboardLink>
            <DropdownMenu>
              <DropdownMenuTrigger
                render={
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    className="absolute right-3 top-3"
                    aria-label={`Actions for ${report.server}`}
                  />
                }
              >
                <MoreHorizontal />
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <DropdownMenuItem
                  disabled={busy || !state.upstreams?.[report.server]}
                  onClick={() =>
                    edit({
                      action: 'edit',
                      name: report.server,
                      upstream: state.upstreams![report.server]!,
                    })
                  }
                >
                  Edit
                </DropdownMenuItem>
                <DropdownMenuItem
                  variant="destructive"
                  disabled={busy}
                  onClick={() => edit({ action: 'delete', name: report.server })}
                >
                  Delete
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </CardContent>
        </Card>
        )
      })}
    </section>
  )
}
