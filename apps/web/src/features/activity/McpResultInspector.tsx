import { useState, type ReactNode } from 'react'
import { Button } from '@/components/ui/button'

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}

export function McpResultInspector({
  snapshots,
  metadata,
  beforeCall,
  metadataAction,
}: {
  snapshots: unknown
  metadata: boolean
  beforeCall: boolean
  metadataAction?: ReactNode
}) {
  const [open, setOpen] = useState(false)
  const captures = record(snapshots)
  const sections = metadata
    ? [
        ['upstreamTool', 'Original upstream tools/list tool'],
        ['checkedMetadata', 'Metadata submitted for security review'],
      ]
    : [
        ['upstreamResult', 'Original upstream tools/call result'],
        ['deliveredResult', 'Delivered tools/call result'],
      ]
  return (
    <div className="min-w-0 space-y-3">
      <div className="flex flex-wrap gap-2">
        {metadataAction}
        <Button variant="ghost" aria-expanded={open} onClick={() => setOpen(!open)}>
          {open ? 'Hide MCP JSON' : 'Show MCP JSON'}
        </Button>
      </div>
      {open && (
        <section aria-label="MCP JSON" className="min-w-0 space-y-4 text-sm">
          <p className="text-muted-foreground">
            Captured at this event. Configured credentials are redacted. Each snapshot is limited to
            32 KiB and retained with the most recent 200 events. Upstream content is untrusted.
          </p>
          {sections.map(([key, label]) => {
            const capture = record(captures[key])
            return (
              <section key={key} aria-label={label} className="min-w-0 space-y-2">
                <h3 className="font-medium">{label}</h3>
                {capture.status === 'available' && Object.hasOwn(capture, 'value') ? (
                  <pre
                    className="max-h-96 w-full min-w-0 max-w-full overflow-auto rounded-lg bg-muted p-3 text-xs"
                    tabIndex={0}
                  >
                    <code>{JSON.stringify(capture.value, null, 2)}</code>
                  </pre>
                ) : (
                  <p className="break-words text-muted-foreground">
                    {typeof capture.reason === 'string'
                      ? capture.reason
                      : beforeCall
                        ? 'No result exists at the before-call phase. Upstream has not executed.'
                        : 'No snapshot captured on this event. No JSON has been reconstructed.'}
                  </p>
                )}
              </section>
            )
          })}
        </section>
      )}
    </div>
  )
}
