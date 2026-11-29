import { useEffect, useState } from 'react'
import { errorMessage, gateway, type LlmConfig, type RunAction } from '@/lib/api'
import { Card, CardContent } from '@/components/ui/card'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { SecretField } from './SecretField'

type Settings =
  | { status: 'loading' }
  | { status: 'error'; message: string }
  | { status: 'ready'; saved?: LlmConfig; draft: LlmConfig }

export function LlmSettings({
  busy,
  run,
  refresh,
}: {
  busy: boolean
  run: RunAction
  refresh: () => Promise<void>
}) {
  const [settings, setSettings] = useState<Settings>({ status: 'loading' })
  const [reload, setReload] = useState(0)
  useEffect(() => {
    const controller = new AbortController()
    setSettings({ status: 'loading' })
    gateway
      .config(controller.signal)
      .then((config) => {
        if (!controller.signal.aborted)
          setSettings({
            status: 'ready',
            saved: config.security.llm,
            draft: config.security.llm ?? { endpoint: '', model: '', key: { plaintext: '' } },
          })
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted)
          setSettings({ status: 'error', message: errorMessage(error) })
      })
    return () => controller.abort()
  }, [reload])
  const save = (remove = false) =>
    void run(async () => {
      if (settings.status !== 'ready') return
      const result = await gateway.saveLlm(remove ? { remove: true } : settings.draft)
      setReload((value) => value + 1)
      try {
        await refresh()
      } catch {
        throw new Error(`LLM settings saved. Reload the dashboard to refresh it. ${result.warning}`)
      }
      return 'Optional provider saved. Restart the demo launcher to apply changes.'
    })
  return (
    <Card role="region" aria-labelledby="llm-title">
      <CardContent className="space-y-4">
        <div>
          <h2 id="llm-title" className="font-semibold">
            Optional resource demo provider
          </h2>
          <p className="mt-2 text-sm text-muted-foreground">
            The demo launcher can use this saved provider for the resource extension's own agent.
            Gateway checks and NLIP registration do not require or use it. Restart the demo launcher
            after changing this provider.
          </p>
        </div>
        {settings.status === 'loading' && (
          <p role="status" className="text-sm">
            Loading saved LLM settings…
          </p>
        )}
        {settings.status === 'error' && (
          <div className="space-y-3">
            <p role="alert" className="text-sm text-destructive">
              {settings.message}
            </p>
            <Button variant="secondary" onClick={() => setReload((value) => value + 1)}>
              Retry LLM settings
            </Button>
          </div>
        )}
        {settings.status === 'ready' && (
          <form
            className="space-y-4"
            onSubmit={(event) => {
              event.preventDefault()
              save()
            }}
          >
            <div>
              <Badge variant={settings.saved ? 'success' : 'secondary'}>
                {settings.saved ? 'Backend configured' : 'No LLM backend configured'}
              </Badge>
            </div>
            <div className="grid gap-4 sm:grid-cols-2">
              <div className="min-w-0 space-y-2">
                <Label htmlFor="llm-endpoint">Backend endpoint</Label>
                <Input
                  id="llm-endpoint"
                  type="url"
                  required
                  maxLength={4096}
                  disabled={busy}
                  value={settings.draft.endpoint}
                  placeholder="https://api.example.com/v1"
                  onChange={(event) =>
                    setSettings({
                      ...settings,
                      draft: { ...settings.draft, endpoint: event.target.value },
                    })
                  }
                  aria-describedby="llm-endpoint-help"
                />
                <p id="llm-endpoint-help" className="text-xs text-muted-foreground">
                  OpenAI-compatible endpoint. Use HTTPS, or HTTP on loopback.
                </p>
              </div>
              <div className="space-y-2">
                <Label htmlFor="llm-model">Model</Label>
                <Input
                  id="llm-model"
                  required
                  maxLength={4096}
                  disabled={busy}
                  value={settings.draft.model}
                  onChange={(event) =>
                    setSettings({
                      ...settings,
                      draft: { ...settings.draft, model: event.target.value },
                    })
                  }
                />
              </div>
            </div>
            <SecretField
              id="llm-key"
              label="API key"
              value={settings.draft.key}
              required
              disabled={busy}
              onChange={(key) => {
                if (key) setSettings({ ...settings, draft: { ...settings.draft, key } })
              }}
            />
            <p className="text-sm text-muted-foreground">
              A stored redacted key is preserved only for the same backend. Enter a new key when
              changing backends. Restart the demo launcher to apply changes.
            </p>
            <div className="flex flex-wrap gap-2">
              <Button type="submit" disabled={busy}>
                Save LLM backend
              </Button>
              {settings.saved && (
                <Button
                  type="button"
                  variant="destructive"
                  disabled={busy}
                  onClick={() => save(true)}
                >
                  Remove LLM backend
                </Button>
              )}
            </div>
          </form>
        )}
      </CardContent>
    </Card>
  )
}
