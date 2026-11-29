import { useEffect, useRef, useState } from 'react'
import {
  Activity as ActivityIcon,
  Loader2,
  Plus,
  RefreshCw,
  Server,
  Shield,
  ShieldAlert,
} from 'lucide-react'
import {
  errorMessage,
  gateway,
  type ConnectionState,
  type ConnectionStatus,
  type GatewayState,
  type RunAction,
} from '@/lib/api'
import { DashboardLink, useDashboardRoute, type DashboardRoute } from './routes'
import { Tools } from '@/features/servers/Tools'
import { Servers } from '@/features/servers/Servers'
import { Activity } from '@/features/activity/Activity'
import { SecurityExtensions } from '@/features/security/SecurityExtensions'
import { Sessions } from '@/features/sessions/Sessions'
import { UpstreamEditor, type UpstreamEditorState } from '@/features/servers/UpstreamEditor'
import { EmptyState } from '@/components/empty-state'
import { Button } from '@/components/ui/button'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Toast, toastVariantForMessage, type ToastMessage } from '@/components/ui/toast'
import {
  Breadcrumb,
  BreadcrumbItem,
  BreadcrumbList,
  BreadcrumbPage,
  BreadcrumbSeparator,
} from '@/components/ui/breadcrumb'
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarHeader,
  SidebarInset,
  SidebarMenu,
  SidebarMenuItem,
  SidebarProvider,
  SidebarTrigger,
  useSidebar,
} from '@/components/ui/sidebar'
import { cn } from '@/lib/utils'

const views = [
  { view: 'servers', label: 'Servers', icon: Server },
  { view: 'extensions', label: 'Security extensions', icon: Shield },
  { view: 'sessions', label: 'Negotiation sessions', icon: ShieldAlert },
  { view: 'activity', label: 'Security activity', icon: ActivityIcon },
] as const

const connectionPresentation: Record<
  ConnectionState,
  { label: string; dot: string; text: string }
> = {
  connected: { label: 'Connected', dot: 'bg-success', text: 'text-success' },
  disconnected: { label: 'Disconnected', dot: 'bg-destructive', text: 'text-destructive' },
  checking: { label: 'Checking…', dot: 'bg-info animate-pulse', text: 'text-info' },
  disabled: { label: 'Disabled', dot: 'bg-muted-foreground/40', text: 'text-muted-foreground' },
  unconfigured: {
    label: 'Not configured',
    dot: 'bg-muted-foreground/40',
    text: 'text-muted-foreground',
  },
}

function fallbackConnections(state: GatewayState): {
  systemOne: ConnectionStatus
  llm: ConnectionStatus
} {
  const builtin = state.security.builtin?.['system-one']
  const systemOne: ConnectionStatus = state.security.connections?.systemOne ?? {
    status: !builtin
      ? 'unconfigured'
      : !builtin.enabled
        ? 'disabled'
        : !builtin.configured
          ? 'unconfigured'
          : builtin.active
            ? 'connected'
            : 'disconnected',
  }
  const llm: ConnectionStatus = state.security.connections?.llm ?? {
    status: state.security.llmConfigured ? 'disconnected' : 'unconfigured',
  }
  return { systemOne, llm }
}

function Workspace() {
  const [state, setState] = useState<GatewayState>()
  const { route, navigate } = useDashboardRoute()
  const { setOpenMobile } = useSidebar()
  const [toast, setToast] = useState<ToastMessage | null>(null)
  const toastId = useRef(0)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [loading, setLoading] = useState(true)
  const [editor, setEditor] = useState<UpstreamEditorState>()
  const actionLock = useRef(false)
  const showToast = (message: string) =>
    setToast({
      id: ++toastId.current,
      message,
      variant: toastVariantForMessage(message),
    })
  const refresh = async () => setState(await gateway.summary())
  useEffect(() => {
    const controller = new AbortController()
    gateway
      .summary(controller.signal)
      .then((value) => {
        setState(value)
        setLoading(false)
      })
      .catch((error) => {
        if (!controller.signal.aborted) {
          setError(errorMessage(error))
          setLoading(false)
        }
      })
    return () => controller.abort()
  }, [])
  const connections = state ? fallbackConnections(state) : undefined
  const pendingUpstreams =
    !!state?.upstreams &&
    Object.entries(state.upstreams).some(
      ([server, upstream]) =>
        !upstream.disabled && !state.reports.some((report) => report.server === server),
    )
  const checkingConnections =
    connections?.systemOne.status === 'checking' || connections?.llm.status === 'checking'
  useEffect(() => {
    if (!checkingConnections && !pendingUpstreams) return
    const controller = new AbortController()
    const timer = window.setTimeout(() => {
      gateway
        .summary(controller.signal)
        .then((value) => {
          if (!controller.signal.aborted) setState(value)
        })
        .catch(() => {})
    }, 1500)
    return () => {
      window.clearTimeout(timer)
      controller.abort()
    }
  }, [checkingConnections, pendingUpstreams])
  const go = (next: DashboardRoute) => {
    navigate(next)
    setOpenMobile(false)
    setEditor(undefined)
    if (state) setError('')
  }
  const run: RunAction = async (operation) => {
    if (actionLock.current) return
    actionLock.current = true
    setError('')
    setToast(null)
    setBusy(true)
    try {
      const message = await operation()
      if (message) showToast(message)
    } catch (error) {
      setError(errorMessage(error))
    } finally {
      actionLock.current = false
      setBusy(false)
    }
  }
  const rescan = () =>
    void run(async () => {
      await gateway.rescan()
      await refresh()
      return 'Rescan complete. Reload or restart connected clients after metadata changes.'
    })
  const activeView = route.view === 'inventory' ? 'servers' : route.view
  const serverExists =
    route.view === 'inventory' &&
    (state?.upstreams
      ? Object.hasOwn(state.upstreams, route.server)
      : state?.reports.some((report) => report.server === route.server))
  return (
    <>
      <a
        className="sr-only focus:not-sr-only focus:fixed focus:left-4 focus:top-4 focus:z-50 focus:rounded-md focus:bg-background focus:p-3"
        href="#main-content"
      >
        Skip to content
      </a>
      <Sidebar>
        <SidebarHeader className="p-5">
          <DashboardLink
            route={{ view: 'servers' }}
            navigate={go}
            className="font-semibold tracking-tight"
          >
            agent-tool-gateway
          </DashboardLink>
        </SidebarHeader>
        <SidebarContent className="px-3">
          <nav aria-label="Workspace">
            <SidebarMenu>
              {views.map((view) => (
                <SidebarMenuItem key={view.view}>
                  <DashboardLink
                    route={{ view: view.view }}
                    navigate={go}
                    current={activeView === view.view}
                    className={cn(
                      'flex items-center gap-3 rounded-md px-3 py-2 text-sm hover:bg-sidebar-accent focus-visible:outline-2 focus-visible:outline-ring',
                      activeView === view.view && 'bg-sidebar-accent font-medium',
                    )}
                  >
                    <view.icon className="size-4" />
                    {view.label}
                  </DashboardLink>
                </SidebarMenuItem>
              ))}
            </SidebarMenu>
          </nav>
        </SidebarContent>
        <SidebarFooter className="gap-3 border-t border-sidebar-border p-4 text-xs">
          {connections && (
            <dl className="space-y-1.5" aria-label="Service connections">
              {(
                [
                  ['System One', connections.systemOne],
                  ['LLM', connections.llm],
                ] as const
              ).map(([label, connection]) => {
                const presentation = connectionPresentation[connection.status]
                return (
                  <div key={label} className="flex items-center justify-between gap-2">
                    <dt className="text-muted-foreground">{label}</dt>
                    <dd className="flex items-center gap-1.5 font-medium">
                      <span
                        aria-hidden="true"
                        className={cn('size-2 shrink-0 rounded-full', presentation.dot)}
                      />
                      <span className={presentation.text}>{presentation.label}</span>
                    </dd>
                  </div>
                )
              })}
            </dl>
          )}
          <p className="text-muted-foreground">Loopback only · 127.0.0.1</p>
        </SidebarFooter>
      </Sidebar>
      <SidebarInset
        id="main-content"
        tabIndex={-1}
        className={cn('min-w-0', route.view === 'activity' && 'h-dvh min-h-0 overflow-hidden')}
      >
        <div
          className={cn(
            'w-full p-4 md:p-8 lg:p-10',
            route.view === 'activity' ? 'flex min-h-0 flex-1 flex-col gap-4 md:gap-6' : 'space-y-6',
          )}
        >
          <div className="flex flex-wrap items-center justify-between gap-4">
            <div className="flex min-w-0 items-center gap-3">
              <SidebarTrigger className="md:hidden" />
              {route.view === 'inventory' ? (
                <Breadcrumb>
                  <BreadcrumbList>
                    <BreadcrumbItem>
                      <DashboardLink
                        route={{ view: 'servers' }}
                        navigate={go}
                        className="hover:text-foreground"
                      >
                        Servers
                      </DashboardLink>
                    </BreadcrumbItem>
                    <BreadcrumbSeparator />
                    <BreadcrumbItem>
                      <BreadcrumbPage className="break-all">
                        {route.server || 'Missing server'}
                      </BreadcrumbPage>
                    </BreadcrumbItem>
                  </BreadcrumbList>
                </Breadcrumb>
              ) : (
                <h1 className="text-2xl font-semibold tracking-tight">
                  {views.find((view) => view.view === activeView)?.label}
                </h1>
              )}
            </div>
            <div className="flex flex-wrap gap-2">
              {route.view === 'servers' && (
                <Button
                  disabled={busy || loading || !state}
                  onClick={() => setEditor({ action: 'add' })}
                >
                  <Plus />
                  Add server
                </Button>
              )}
              {(route.view === 'servers' || route.view === 'inventory') && (
                <Button variant="secondary" disabled={busy || loading || !state} onClick={rescan}>
                  <RefreshCw className={busy ? 'animate-spin motion-reduce:animate-none' : ''} />
                  {busy ? 'Working…' : 'Rescan'}
                </Button>
              )}
            </div>
          </div>
          {state?.restartRequired && (
            <Alert variant="warning">
              <AlertDescription>
                Saved configuration changes are pending. Restart ATG and reload or restart
                connected MCP clients to apply them. Restart invalidates negotiation sessions.
              </AlertDescription>
            </Alert>
          )}
          {error && (
            <Alert variant="destructive" role="alert">
              <AlertDescription>
                {error}
                {!state && (
                  <Button
                    variant="secondary"
                    disabled={busy}
                    onClick={() =>
                      void run(async () => {
                        await refresh()
                        return 'Connected to ATG.'
                      })
                    }
                  >
                    Retry connection
                  </Button>
                )}
              </AlertDescription>
            </Alert>
          )}
          {loading && (
            <div
              className="flex items-center gap-2 py-10 text-sm text-muted-foreground"
              role="status"
            >
              <Loader2 className="size-4 animate-spin motion-reduce:animate-none" />
              Connecting to ATG…
            </div>
          )}
          {state && route.view === 'servers' && (
            <>
              {editor && (
                <UpstreamEditor
                  key={editor.action === 'add' ? 'add' : `${editor.action}-${editor.name}`}
                  editor={editor}
                  busy={busy}
                  run={run}
                  refresh={refresh}
                  close={() => setEditor(undefined)}
                />
              )}
              <Servers state={state} busy={busy} navigate={go} edit={setEditor} />
            </>
          )}
          {state &&
            route.view === 'inventory' &&
            (serverExists ? (
              <Tools
                key={route.server}
                tools={state.tools.filter((tool) => tool.server === route.server)}
                busy={busy}
                run={run}
                refresh={refresh}
                route={route}
                navigate={go}
              />
            ) : (
              <EmptyState title="Server not found">
                This server is no longer configured. Return to Servers to choose an upstream.
              </EmptyState>
            ))}
          {route.view === 'extensions' && state && (
            <SecurityExtensions
              security={state.security}
              tools={state.tools}
              busy={busy}
              run={run}
              refresh={refresh}
            />
          )}
          {route.view === 'sessions' && state && (
            <Sessions sessions={state.sessions} busy={busy} run={run} refresh={refresh} />
          )}
          {route.view === 'activity' && state && (
            <Activity
              events={state.events}
              tools={state.tools}
              busy={busy}
              run={run}
              refresh={refresh}
            />
          )}
        </div>
      </SidebarInset>
      <Toast toast={toast} onDismiss={() => setToast(null)} />
    </>
  )
}

export default function App() {
  return (
    <SidebarProvider>
      <Workspace />
    </SidebarProvider>
  )
}
