import { useState } from 'react'
import {
  errorMessage,
  gateway,
  type Extension,
  type Hook,
  type RunAction,
  type Tool,
} from '@/lib/api'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { SecretField, selectClass } from './SecretField'
import { ToolScopeEditor } from './ToolScopeEditor'

export type ExtensionEditorState =
  | { action: 'add' }
  | { action: 'edit'; name: string; extension: Extension }
  | { action: 'delete'; name: string }

const hookOptions: { hook: Hook; label: string; description: string }[] = [
  {
    hook: 'tool.metadata',
    label: 'Tool metadata',
    description: 'Review metadata before exposing a tool to an agent.',
  },
  {
    hook: 'tool.beforeCall',
    label: 'Before call',
    description: 'Check arguments before executing the upstream call.',
  },
  {
    hook: 'tool.afterCall',
    label: 'After call',
    description: 'Check the captured result before releasing it.',
  },
]

export function ExtensionEditor({
  editor,
  tools,
  busy,
  run: runAction,
  refresh,
  close,
}: {
  editor: ExtensionEditorState
  tools: Tool[]
  busy: boolean
  run: RunAction
  refresh: () => Promise<void>
  close: (saved?: boolean) => void
}) {
  const [name, setName] = useState(editor.action === 'add' ? '' : editor.name)
  const [extension, setExtension] = useState<Extension>(
    editor.action === 'edit'
      ? editor.extension
      : {
          transport: 'http',
          endpoint: '',
          hooks: ['tool.beforeCall'],
        },
  )
  const [error, setError] = useState('')
  const run: RunAction = (operation) =>
    runAction(async () => {
      setError('')
      try {
        return await operation()
      } catch (cause) {
        setError(errorMessage(cause))
        throw cause
      }
    })
  const deleting = editor.action === 'delete'
  return (
    <div className="space-y-5" aria-busy={busy}>
      {error && (
        <p role="alert" className="break-words text-sm text-destructive">
          {error}
        </p>
      )}
      {busy && <p role="status">Saving extension changes.</p>}
      <form
        className="space-y-5"
        onSubmit={(event) => {
          event.preventDefault()
          void (async () => {
            let saved = false
            await run(async () => {
              const result = await gateway.changeExtension(
                editor.action,
                name.trim(),
                deleting ? undefined : extension,
              )
              saved = true
              try {
                await refresh()
              } catch {
                throw new Error(
                  `Extension change saved. Reload the dashboard to refresh it. ${result.warning}`,
                )
              }
              return result.warning || 'Extension changes applied.'
            })
            if (saved) close(true)
          })()
        }}
      >
        {deleting ? (
          <p className="break-words text-sm">
            Delete {name}? Removing protection takes effect immediately and invalidates active
            negotiation sessions.
          </p>
        ) : (
          <>
            <div className="space-y-2">
              <Label htmlFor="extension-name">Extension name</Label>
              <Input
                id="extension-name"
                value={name}
                required
                maxLength={48}
                pattern="[a-zA-Z0-9][a-zA-Z0-9_-]{0,47}"
                disabled={busy || editor.action === 'edit'}
                onChange={(event) => setName(event.target.value)}
              />
            </div>
            <div className="grid gap-4 sm:grid-cols-[10rem_minmax(0,1fr)]">
              <div className="space-y-2">
                <Label htmlFor="extension-transport">Transport</Label>
                <select
                  id="extension-transport"
                  className={selectClass}
                  value={extension.transport}
                  disabled={busy}
                  onChange={(event) =>
                    setExtension({
                      ...extension,
                      transport: event.target.value as Extension['transport'],
                    })
                  }
                >
                  <option value="http">HTTP</option>
                  <option value="nlip">NLIP</option>
                </select>
              </div>
              <div className="min-w-0 space-y-2">
                <Label htmlFor="extension-endpoint">Endpoint</Label>
                <Input
                  id="extension-endpoint"
                  type="url"
                  required
                  maxLength={4096}
                  placeholder="http://127.0.0.1:8790/check"
                  disabled={busy}
                  value={extension.endpoint}
                  onChange={(event) => setExtension({ ...extension, endpoint: event.target.value })}
                  aria-describedby="extension-endpoint-help"
                />
                <p id="extension-endpoint-help" className="text-xs text-muted-foreground">
                  Use HTTPS, or HTTP on loopback only. Redirects are rejected. NLIP accepts a base
                  URL or /nlip endpoint.
                </p>
              </div>
            </div>
            <fieldset className="space-y-3" disabled={busy} aria-describedby="extension-hooks-help">
              <legend className="mb-2 text-sm font-medium">Hooks</legend>
              <p id="extension-hooks-help" className="text-xs text-muted-foreground">
                Select at least one hook. Every matching extension must approve.
              </p>
              {hookOptions.map(({ hook, label, description }) => (
                <label
                  key={hook}
                  className="flex cursor-pointer items-start gap-3 rounded-lg border p-3"
                >
                  <input
                    type="checkbox"
                    name="hooks"
                    value={hook}
                    checked={extension.hooks.includes(hook)}
                    className="mt-1 size-4 accent-primary"
                    onChange={(event) =>
                      setExtension({
                        ...extension,
                        hooks: event.target.checked
                          ? [...extension.hooks, hook]
                          : extension.hooks.filter((item) => item !== hook),
                      })
                    }
                  />
                  <span className="min-w-0 space-y-1 text-sm">
                    <span className="block font-medium">
                      {label} <code className="text-xs text-muted-foreground">{hook}</code>
                    </span>
                    <span className="block text-muted-foreground">{description}</span>
                  </span>
                </label>
              ))}
            </fieldset>
            <ToolScopeEditor
              value={extension.toolScope}
              tools={tools}
              disabled={busy}
              onChange={(toolScope) => setExtension({ ...extension, toolScope })}
            />
            <SecretField
              id="extension-token"
              label="Token"
              value={extension.token}
              onChange={(token) => setExtension({ ...extension, token })}
              disabled={busy}
            />
            <p className="text-sm text-muted-foreground">
              Changes apply immediately and invalidate active negotiation sessions.
            </p>
          </>
        )}
        <div className="flex flex-wrap gap-2">
          <Button
            type="submit"
            variant={deleting ? 'destructive' : 'default'}
            disabled={busy || (!deleting && !extension.hooks.length)}
          >
            {deleting ? 'Delete extension' : 'Save extension'}
          </Button>
          <Button type="button" variant="ghost" disabled={busy} onClick={() => close()}>
            Cancel
          </Button>
        </div>
      </form>
    </div>
  )
}
