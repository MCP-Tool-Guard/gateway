import { useState } from 'react'
import {
  errorMessage,
  gateway,
  type RunAction,
  type Tool,
  type ToolScope,
  type Hook,
} from '@/lib/api'
import { Button } from '@/components/ui/button'
import { ToolScopeEditor } from './ToolScopeEditor'

export function SystemOneEditor({
  initialScope,
  hook,
  tools,
  busy,
  run,
  refresh,
  close,
}: {
  initialScope?: ToolScope
  hook?: Hook
  tools: Tool[]
  busy: boolean
  run: RunAction
  refresh: () => Promise<void>
  close: () => void
}) {
  const [scope, setScope] = useState(initialScope)
  const [changed, setChanged] = useState(false)
  const [error, setError] = useState('')
  return (
    <form
      className="space-y-5"
      aria-busy={busy}
      onSubmit={(event) => {
        event.preventDefault()
        if (!changed || !scope) return
        void (async () => {
          let saved = false
          await run(async () => {
            setError('')
            try {
              const result = await gateway.setSystemOneScope(scope, hook)
              saved = true
              try {
                await refresh()
              } catch {
                throw new Error(
                  `System One coverage saved. Reload the dashboard to refresh it. ${result.warning}`,
                )
              }
              return result.warning || 'System One coverage applied.'
            } catch (cause) {
              setError(errorMessage(cause))
              throw cause
            }
          })
          if (saved) close()
        })()
      }}
    >
      {error && (
        <p role="alert" className="break-words text-sm text-destructive">
          {error}
        </p>
      )}
      {busy && <p role="status">Saving System One coverage.</p>}
      <p className="text-sm text-muted-foreground">
        System One sends content within this coverage to a remote service. Use only non-confidential
        data. Configure its keychain reference and consent in the configuration file before enabling
        it from the listing.
      </p>
      <ToolScopeEditor
        value={scope}
        tools={tools}
        disabled={busy}
        onChange={(value) => {
          setScope(value)
          setChanged(true)
        }}
      />
      <p className="text-sm text-muted-foreground">
        Changes apply immediately and invalidate active negotiation sessions.
      </p>
      <div className="flex flex-wrap gap-2">
        <Button type="submit" disabled={busy || !changed}>
          Save System One coverage
        </Button>
        <Button type="button" variant="ghost" disabled={busy} onClick={close}>
          Cancel
        </Button>
      </div>
    </form>
  )
}
