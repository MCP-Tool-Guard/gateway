import { Dialog as Primitive } from '@base-ui/react/dialog'
import { XIcon } from 'lucide-react'
import type { ReactNode, RefObject } from 'react'
import { Button } from './button'

export function Dialog({
  open,
  onClose,
  title,
  children,
  finalFocus,
  description = 'Review tool metadata and revise its description. Metadata overrides do not bypass call or result checks.',
  closeLabel = 'Close review',
  busy = false,
}: {
  open: boolean
  onClose: () => void
  title: string
  children: ReactNode
  finalFocus?: RefObject<HTMLElement | null>
  description?: string
  closeLabel?: string
  busy?: boolean
}) {
  return (
    <Primitive.Root
      open={open}
      onOpenChange={(next) => {
        if (!next && !busy) onClose()
      }}
    >
      <Primitive.Portal>
        <Primitive.Backdrop className="fixed inset-0 z-50 bg-black/30 backdrop-blur-xs" />
        <Primitive.Popup
          finalFocus={finalFocus}
          aria-busy={busy}
          className="fixed top-1/2 left-1/2 z-50 flex max-h-[calc(100svh-2rem)] w-[calc(100%-2rem)] max-w-3xl -translate-x-1/2 -translate-y-1/2 flex-col overflow-hidden rounded-xl border bg-background text-foreground shadow-xl"
        >
          <div className="flex shrink-0 items-center justify-between gap-4 border-b p-4">
            <Primitive.Title className="min-w-0 break-all text-lg font-semibold">
              {title}
            </Primitive.Title>
            <Primitive.Close disabled={busy} render={<Button variant="ghost" size="icon-sm" />}>
              <XIcon />
              <span className="sr-only">{closeLabel}</span>
            </Primitive.Close>
          </div>
          <Primitive.Description className="sr-only">{description}</Primitive.Description>
          <div className="min-h-0 overflow-y-auto overscroll-contain p-4 sm:p-6">{children}</div>
        </Primitive.Popup>
      </Primitive.Portal>
    </Primitive.Root>
  )
}
