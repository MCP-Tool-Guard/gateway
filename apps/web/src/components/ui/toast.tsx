import { useEffect, useState } from 'react'
import { AlertCircle, AlertTriangle, CheckCircle2, Info, X } from 'lucide-react'
import { cn } from '@/lib/utils'

export type ToastVariant = 'success' | 'info' | 'warning' | 'destructive'

export type ToastMessage = {
  id: number
  message: string
  variant: ToastVariant
}

const variantStyles: Record<
  ToastVariant,
  { container: string; icon: typeof Info; iconClass: string }
> = {
  success: {
    container: 'border-success-border bg-popover text-popover-foreground',
    icon: CheckCircle2,
    iconClass: 'text-success',
  },
  info: {
    container: 'border-info-border bg-popover text-popover-foreground',
    icon: Info,
    iconClass: 'text-info',
  },
  warning: {
    container: 'border-warning-border bg-popover text-popover-foreground',
    icon: AlertTriangle,
    iconClass: 'text-warning',
  },
  destructive: {
    container: 'border-destructive-border bg-popover text-popover-foreground',
    icon: AlertCircle,
    iconClass: 'text-destructive',
  },
}

export function toastVariantForMessage(message: string): ToastVariant {
  const normalized = message.toLowerCase()
  if (/(restart|override created|stale|warning)/.test(normalized)) return 'warning'
  if (/(applied|connected|complete|refreshed|revoked|reviewed|saved)/.test(normalized))
    return 'success'
  return 'info'
}

export function Toast({
  toast,
  onDismiss,
  duration = 5000,
}: {
  toast: ToastMessage | null
  onDismiss: () => void
  duration?: number
}) {
  const [paused, setPaused] = useState(false)

  useEffect(() => {
    setPaused(false)
  }, [toast?.id])

  useEffect(() => {
    if (!toast || paused) return
    const timer = window.setTimeout(onDismiss, duration)
    return () => window.clearTimeout(timer)
  }, [toast, paused, duration, onDismiss])

  if (!toast) return null

  const style = variantStyles[toast.variant]
  const Icon = style.icon

  return (
    <div className="pointer-events-none fixed right-4 bottom-4 z-50 flex w-[calc(100vw-2rem)] max-w-sm justify-end">
      <div
        key={toast.id}
        role="status"
        aria-live="polite"
        onMouseEnter={() => setPaused(true)}
        onMouseLeave={() => setPaused(false)}
        onFocus={() => setPaused(true)}
        onBlur={() => setPaused(false)}
        className={cn(
          'pointer-events-auto flex w-full items-start gap-3 rounded-xl border p-3.5 shadow-lg animate-in slide-in-from-bottom-2 duration-150 motion-reduce:animate-none',
          style.container,
        )}
      >
        <Icon aria-hidden="true" className={cn('mt-0.5 size-4 shrink-0', style.iconClass)} />
        <p className="min-w-0 flex-1 text-sm leading-snug break-words">{toast.message}</p>
        <button
          type="button"
          aria-label="Dismiss notification"
          onClick={onDismiss}
          className="shrink-0 rounded-md p-0.5 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
        >
          <X aria-hidden="true" className="size-4" />
        </button>
      </div>
    </div>
  )
}
