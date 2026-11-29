import { useEffect, useRef, useState } from 'react'
import { gateway, type RunAction, type Upstream, type SecretRef } from '@/lib/api'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Card, CardContent } from '@/components/ui/card'
import { SecretField, selectClass } from '../security/SecretField'

export type UpstreamEditorState =
  | { action: 'add' }
  | { action: 'edit'; name: string; upstream: Upstream }
  | { action: 'delete'; name: string }

export function UpstreamEditor({
  editor,
  busy,
  run,
  refresh,
  close,
}: {
  editor: UpstreamEditorState
  busy: boolean
  run: RunAction
  refresh: () => Promise<void>
  close: () => void
}) {
  const [name, setName] = useState(editor.action === 'add' ? '' : editor.name)
  const [upstream, setUpstream] = useState<Upstream>(
    editor.action === 'edit' ? editor.upstream : { transport: 'stdio', command: 'node', args: [] },
  )
  const [environment, setEnvironment] = useState<{ name: string; value: SecretRef }[]>(
    editor.action === 'edit' && editor.upstream.transport === 'stdio'
      ? Object.entries(editor.upstream.env ?? {}).map(([name, value]) => ({ name, value }))
      : [],
  )
  const deleting = editor.action === 'delete'
  const heading = useRef<HTMLHeadingElement>(null)
  useEffect(() => heading.current?.focus(), [])
  return (
    <Card role="region" aria-labelledby="upstream-editor-title">
      <CardContent className="space-y-4">
        <h3 className="font-semibold" id="upstream-editor-title" ref={heading} tabIndex={-1}>
          {deleting ? 'Delete' : editor.action === 'add' ? 'Add' : 'Edit'} server
        </h3>
        <form
          className="space-y-4"
          onSubmit={(event) => {
            event.preventDefault()
            void run(async () => {
              if (
                upstream.transport === 'stdio' &&
                new Set(environment.map((entry) => entry.name)).size !== environment.length
              )
                throw new Error('Environment variable names must be unique.')
              const result = await gateway.changeUpstream(
                editor.action,
                name,
                deleting
                  ? undefined
                  : {
                      ...upstream,
                      ...(upstream.transport === 'stdio'
                        ? {
                            env: Object.fromEntries(
                              environment.map((entry) => [entry.name, entry.value]),
                            ),
                          }
                        : {}),
                    },
              )
              close()
              try {
                await refresh()
              } catch {
                throw new Error(
                  `Server change saved, but the dashboard could not refresh. Reload this page. ${result.warning}`,
                )
              }
              return result.warning
            })
          }}
        >
          {deleting ? (
            <p>
              Remove {name} from the saved configuration? Its active connection will be closed
              immediately.
            </p>
          ) : (
            <fieldset className="space-y-4" disabled={busy}>
              <div className="space-y-2">
                <Label htmlFor="upstream-name">Server name</Label>
                <Input
                  id="upstream-name"
                  required
                  pattern="[a-zA-Z0-9][a-zA-Z0-9_-]{0,47}"
                  maxLength={48}
                  disabled={editor.action !== 'add'}
                  value={name}
                  onChange={(event) => setName(event.target.value)}
                />
              </div>
              <div className="space-y-2">
                <Label htmlFor="upstream-transport">Transport</Label>
                <select
                  id="upstream-transport"
                  className={selectClass}
                  value={upstream.transport}
                  onChange={(event) => {
                    setUpstream(
                      event.target.value === 'stdio'
                        ? { transport: 'stdio', command: '', args: [], disabled: upstream.disabled }
                        : { transport: 'http', url: '', disabled: upstream.disabled },
                    )
                  }}
                >
                  <option value="stdio">Local command (stdio)</option>
                  <option value="http">HTTP</option>
                </select>
              </div>
              {upstream.transport === 'http' ? (
                <>
                  <Label htmlFor="upstream-url">Server URL</Label>
                  <Input
                    id="upstream-url"
                    type="url"
                    required
                    value={upstream.url}
                    onChange={(event) => setUpstream({ ...upstream, url: event.target.value })}
                  />
                  <SecretField
                    id="upstream-token"
                    label="Token"
                    disabled={busy}
                    value={upstream.token}
                    onChange={(token) => setUpstream({ ...upstream, token })}
                  />
                </>
              ) : (
                <>
                  <Label htmlFor="upstream-command">Command</Label>
                  <Input
                    id="upstream-command"
                    required
                    value={upstream.command}
                    onChange={(event) => setUpstream({ ...upstream, command: event.target.value })}
                  />
                  <fieldset className="space-y-3">
                    <legend className="mb-2 text-sm font-medium">Arguments</legend>
                    {(upstream.args ?? []).map((argument, index) => (
                      <div className="flex gap-2" key={index}>
                        <Input
                          aria-label={`Argument ${index + 1}`}
                          value={argument}
                          onChange={(event) =>
                            setUpstream({
                              ...upstream,
                              args: upstream.args?.map((value, i) =>
                                i === index ? event.target.value : value,
                              ),
                            })
                          }
                        />
                        <Button
                          type="button"
                          variant="destructive"
                          aria-label={`Remove argument ${index + 1}`}
                          onClick={() =>
                            setUpstream({
                              ...upstream,
                              args: upstream.args?.filter((_, i) => i !== index),
                            })
                          }
                        >
                          Remove
                        </Button>
                      </div>
                    ))}
                    <Button
                      type="button"
                      variant="secondary"
                      onClick={() =>
                        setUpstream({ ...upstream, args: [...(upstream.args ?? []), ''] })
                      }
                    >
                      Add argument
                    </Button>
                  </fieldset>
                  <fieldset className="space-y-3">
                    <legend className="mb-2 text-sm font-medium">Environment variables</legend>
                    {environment.map((entry, index) => (
                      <div className="space-y-3 rounded-lg border p-3" key={index}>
                        <Label htmlFor={`env-name-${index}`}>Variable name {index + 1}</Label>
                        <Input
                          id={`env-name-${index}`}
                          required
                          value={entry.name}
                          onChange={(event) =>
                            setEnvironment(
                              environment.map((item, i) =>
                                i === index ? { ...item, name: event.target.value } : item,
                              ),
                            )
                          }
                        />
                        <SecretField
                          id={`env-value-${index}`}
                          label={`Variable value ${index + 1}`}
                          required
                          disabled={busy}
                          value={entry.value}
                          onChange={(value) =>
                            value &&
                            setEnvironment(
                              environment.map((item, i) =>
                                i === index ? { ...item, value } : item,
                              ),
                            )
                          }
                        />
                        <Button
                          type="button"
                          variant="destructive"
                          onClick={() => setEnvironment(environment.filter((_, i) => i !== index))}
                        >
                          Remove variable {index + 1}
                        </Button>
                      </div>
                    ))}
                    <Button
                      type="button"
                      variant="secondary"
                      onClick={() =>
                        setEnvironment([...environment, { name: '', value: { keychain: '' } }])
                      }
                    >
                      Add environment variable
                    </Button>
                  </fieldset>
                </>
              )}
              <label className="flex items-center gap-3 text-sm">
                <input
                  type="checkbox"
                  checked={upstream.disabled ?? false}
                  onChange={(event) => setUpstream({ ...upstream, disabled: event.target.checked })}
                />
                Disable server
              </label>
              <p className="text-sm text-muted-foreground">
                Configured commands run as your OS user. Keep stored credentials unchanged to
                preserve them. Use keychain references for new secrets. Changes apply immediately;
                reload connected MCP clients to refresh cached tool lists.
              </p>
            </fieldset>
          )}
          <div className="flex flex-wrap gap-2">
            <Button variant={deleting ? 'destructive' : 'default'} disabled={busy} type="submit">
              {deleting ? 'Delete server' : 'Save server'}
            </Button>
            <Button variant="ghost" type="button" disabled={busy} onClick={close}>
              Cancel
            </Button>
          </div>
        </form>
      </CardContent>
    </Card>
  )
}
