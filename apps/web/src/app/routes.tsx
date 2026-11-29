import { useEffect, useState, type ReactNode } from 'react'

export type DashboardRoute =
  | { view: 'servers' }
  | { view: 'inventory'; server: string; tool?: string }
  | { view: 'activity' | 'extensions' | 'sessions' }

function readRoute(): DashboardRoute {
  const query = new URLSearchParams(window.location.search)
  switch (query.get('view')) {
    case 'inventory':
      return {
        view: 'inventory',
        server: query.get('server') ?? '',
        ...(query.has('tool') ? { tool: query.get('tool')! } : {}),
      }
    case 'activity':
      return { view: 'activity' }
    case 'extensions':
      return { view: 'extensions' }
    case 'sessions':
      return { view: 'sessions' }
    default:
      return { view: 'servers' }
  }
}

export function routeHref(route: DashboardRoute) {
  const query = new URLSearchParams()
  if (route.view !== 'servers') query.set('view', route.view)
  if (route.view === 'inventory') {
    query.set('server', route.server)
    if (route.tool !== undefined) query.set('tool', route.tool)
  }
  return `/dashboard${query.size ? `?${query}` : ''}`
}

export function useDashboardRoute() {
  const [route, setRoute] = useState(readRoute)
  useEffect(() => {
    const update = () => setRoute(readRoute())
    window.addEventListener('popstate', update)
    return () => window.removeEventListener('popstate', update)
  }, [])
  const navigate = (next: DashboardRoute) => {
    if (window.location.pathname + window.location.search !== routeHref(next)) {
      window.history.pushState(null, '', routeHref(next))
      setRoute(next)
    }
  }
  return { route, navigate }
}

export function DashboardLink({
  route,
  navigate,
  children,
  className,
  current,
}: {
  route: DashboardRoute
  navigate: (route: DashboardRoute) => void
  children: ReactNode
  className?: string
  current?: boolean
}) {
  return (
    <a
      href={routeHref(route)}
      className={className}
      aria-current={current ? 'page' : undefined}
      onClick={(event) => {
        if (event.button || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
        event.preventDefault()
        navigate(route)
      }}
    >
      {children}
    </a>
  )
}
