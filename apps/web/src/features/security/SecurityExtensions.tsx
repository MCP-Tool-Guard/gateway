import { useRef, useState } from 'react'
import { Plus, ShieldCheck } from 'lucide-react'
import { gateway, type GatewayState, type RunAction, type Tool, type Hook } from '@/lib/api'
import { Card, CardContent } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import { Badge } from '@/components/ui/badge'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { EmptyState } from '@/components/empty-state'
import { ExtensionEditor, type ExtensionEditorState } from './ExtensionEditor'
import { scopeSummary } from './ToolScopeEditor'
import { SystemOneEditor } from './SystemOneEditor'
import { Dialog } from '@/components/ui/dialog'

const builtinChecks: { hook: Hook; title: string; description: string }[] = [
  {
    hook: 'tool.metadata',
    title: 'Metadata check',
    description: 'Reviews tool descriptions before publication.',
  },
  {
    hook: 'tool.beforeCall',
    title: 'Before-call check',
    description: 'Reviews arguments before execution.',
  },
  {
    hook: 'tool.afterCall',
    title: 'After-call check',
    description: 'Reviews and strips flagged sentences from results.',
  },
]

export function SecurityExtensions({
  security,
  tools,
  busy,
  run,
  refresh,
}: {
  security: GatewayState['security']
  tools: Tool[]
  busy: boolean
  run: RunAction
  refresh: () => Promise<void>
}) {
  const [editor, setEditor] = useState<ExtensionEditorState>()
  const [builtinEditor, setBuiltinEditor] = useState(false)
  const [checkEditor, setCheckEditor] = useState<Hook>()
  const opener = useRef<HTMLElement | null>(null)
  const addButton = useRef<HTMLButtonElement | null>(null)
  const closeEditor = (saved = false) => {
    if ((saved && editor?.action === 'delete') || !opener.current?.isConnected)
      opener.current = addButton.current
    setEditor(undefined)
  }
  const entries = Object.entries(security.extensions)
  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <p className="max-w-2xl text-sm text-muted-foreground">
          Register independent security services to review tool metadata, calls, and results. Every
          matching extension must approve. Changes apply immediately.
        </p>
        <Button
          ref={addButton}
          disabled={busy}
          onClick={(event) => {
            opener.current = event.currentTarget
            setEditor({ action: 'add' })
          }}
        >
          <Plus />
          Add extension
        </Button>
      </div>
      <Alert>
        <ShieldCheck />
        <AlertDescription>
          No matching extensions means no protection for that hook. Scope and hook selection
          determine which checks run.
        </AlertDescription>
      </Alert>
      {security.builtin && (
        <Card aria-label="Built-in System One">
          <CardContent className="space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="font-semibold">Built-in System One</h2>
                <Badge
                  variant={
                    security.builtin['system-one'].enabled
                      ? security.builtin['system-one'].configured
                        ? 'success'
                        : 'warning'
                      : 'secondary'
                  }
                >
                  {security.builtin['system-one'].enabled
                    ? security.builtin['system-one'].configured
                      ? 'Enabled'
                      : 'Setup required'
                    : 'Disabled'}
                </Badge>
              </div>
              <div className="flex flex-wrap gap-2">
                <Button
                  variant={security.builtin['system-one'].enabled ? 'outline' : 'default'}
                  disabled={
                    busy ||
                    (!security.builtin['system-one'].enabled &&
                      !security.builtin['system-one'].configured)
                  }
                  onClick={() =>
                    run(async () => {
                      const result = await gateway.setSystemOne(
                        !security.builtin!['system-one'].enabled,
                      )
                      await refresh()
                      return result.warning
                    })
                  }
                >
                  {security.builtin['system-one'].enabled
                    ? 'Disable System One'
                    : 'Enable System One'}
                </Button>
                <Button
                  variant="secondary"
                  disabled={busy}
                  onClick={(event) => {
                    opener.current = event.currentTarget
                    setBuiltinEditor(true)
                  }}
                >
                  Edit System One settings
                </Button>
              </div>
            </div>
            <p className="text-sm text-muted-foreground">
              Coverage: {scopeSummary(security.builtin['system-one'].toolScope)}
            </p>
            {security.builtin['system-one'].toolScope?.mode === 'selected' && (
              <p role="note" className="text-sm text-destructive">
                {security.builtin['system-one'].toolScope.tools.length
                  ? 'Reduced coverage. Unselected tools bypass this extension.'
                  : 'No tools selected. This extension protects no tools.'}
              </p>
            )}
            <section className="grid gap-3 xl:grid-cols-3" aria-label="Built-in checks">
              {builtinChecks.map(({ hook, title, description }) => {
                const builtin = security.builtin!['system-one']
                const check = builtin.checks?.[hook]
                const enabled = check?.enabled ?? true
                const scope = check?.toolScope ?? builtin.toolScope
                return (
                  <Card
                    key={hook}
                    role="article"
                    aria-label={title}
                    className="min-w-0 bg-background/60"
                  >
                    <CardContent className="flex h-full flex-col gap-3">
                      <h3 className="font-semibold">{title}</h3>
                      <code className="text-xs text-muted-foreground">{hook}</code>
                      <div className="flex flex-wrap gap-2">
                        <Badge variant={enabled ? 'success' : 'secondary'}>
                          {enabled ? 'Enabled' : 'Disabled'}
                        </Badge>
                      </div>
                      <p className="text-sm text-muted-foreground">{description}</p>
                      <p className="text-sm">{scopeSummary(scope)}</p>
                      <div className="mt-auto flex flex-wrap gap-2">
                        <Button
                          variant={enabled ? 'outline' : 'default'}
                          disabled={busy || (!enabled && !builtin.configured)}
                          onClick={() =>
                            void run(async () => {
                              const result = await gateway.setSystemOneCheck(hook, !enabled)
                              await refresh()
                              return result.warning
                            })
                          }
                        >
                          {enabled ? 'Disable' : 'Enable'} {title.toLowerCase()}
                        </Button>
                        <Button
                          variant="secondary"
                          disabled={busy}
                          onClick={(event) => {
                            opener.current = event.currentTarget
                            setCheckEditor(hook)
                          }}
                        >
                          Edit coverage<span className="sr-only"> for {title.toLowerCase()}</span>
                        </Button>
                      </div>
                    </CardContent>
                  </Card>
                )
              })}
            </section>
          </CardContent>
        </Card>
      )}
      {checkEditor && security.builtin && (
        <Dialog
          open
          onClose={() => setCheckEditor(undefined)}
          title={`Edit ${builtinChecks.find((check) => check.hook === checkEditor)!.title.toLowerCase()} coverage`}
          description="Choose tool coverage for this phase. Changes apply immediately."
          busy={busy}
          finalFocus={opener}
        >
          <SystemOneEditor
            hook={checkEditor}
            initialScope={
              security.builtin['system-one'].checks?.[checkEditor]?.toolScope ??
              security.builtin['system-one'].toolScope
            }
            tools={tools}
            busy={busy}
            run={run}
            refresh={refresh}
            close={() => setCheckEditor(undefined)}
          />
        </Dialog>
      )}
      {builtinEditor && security.builtin && (
        <Dialog
          open
          onClose={() => setBuiltinEditor(false)}
          title="Edit System One settings"
          description="Choose System One tool coverage. Changes apply immediately."
          closeLabel="Close System One settings"
          busy={busy}
          finalFocus={opener}
        >
          <SystemOneEditor
            initialScope={security.builtin['system-one'].toolScope}
            tools={tools}
            busy={busy}
            run={run}
            refresh={refresh}
            close={() => setBuiltinEditor(false)}
          />
        </Dialog>
      )}
      {editor && (
        <Dialog
          open
          onClose={closeEditor}
          title={
            editor.action === 'add'
              ? 'Add extension'
              : editor.action === 'delete'
                ? 'Delete extension'
                : 'Edit extension'
          }
          description="Configure security extension registration and tool coverage. Changes apply immediately."
          closeLabel="Close extension settings"
          busy={busy}
          finalFocus={opener}
        >
          <ExtensionEditor
            key={editor.action === 'add' ? 'add' : `${editor.action}-${editor.name}`}
            editor={editor}
            tools={tools}
            busy={busy}
            run={run}
            refresh={refresh}
            close={closeEditor}
          />
        </Dialog>
      )}
      <section className="grid gap-4 xl:grid-cols-2" aria-label="Registered extensions">
        {!entries.length && (
          <EmptyState title="No security extensions registered">
            External extensions are optional. Built-in System One checks only its configured tools
            when enabled. Unmatched hooks pass without protection.
          </EmptyState>
        )}
        {entries.map(([name, extension]) => (
          <Card key={name} role="article" aria-label={`Extension ${name}`} className="min-w-0">
            <CardContent className="space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h2 className="break-all font-semibold">{name}</h2>
                <Badge variant="outline">{extension.transport.toUpperCase()}</Badge>
              </div>
              <p className="break-all font-mono text-xs text-muted-foreground">
                {extension.endpoint}
              </p>
              <div className="flex flex-wrap gap-2">
                {extension.hooks.map((hook) => (
                  <Badge key={hook} variant="secondary">
                    {hook}
                  </Badge>
                ))}
              </div>
              <p className="text-sm">{scopeSummary(extension.toolScope)}</p>
              {extension.toolScope?.mode === 'selected' && (
                <p role="note" className="text-sm text-destructive">
                  {extension.toolScope.tools.length
                    ? 'Reduced coverage. Unselected tools bypass this extension.'
                    : 'No tools selected. This extension protects no tools.'}
                </p>
              )}
              <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-2 text-sm">
                <dt className="text-muted-foreground">Token</dt>
                <dd>{extension.token ? 'Configured, value hidden' : 'Not configured'}</dd>
              </dl>
              <div className="flex flex-wrap gap-2 border-t pt-4">
                <Button
                  variant="secondary"
                  disabled={busy}
                  onClick={(event) => {
                    opener.current = event.currentTarget
                    setEditor({ action: 'edit', name, extension })
                  }}
                >
                  Edit <span className="sr-only">{name}</span>
                </Button>
                <Button
                  variant="destructive"
                  disabled={busy}
                  onClick={(event) => {
                    opener.current = event.currentTarget
                    setEditor({ action: 'delete', name })
                  }}
                >
                  Delete <span className="sr-only">{name}</span>
                </Button>
              </div>
            </CardContent>
          </Card>
        ))}
      </section>
    </div>
  )
}
