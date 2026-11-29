import { useState } from 'react'
import { errorMessage, gateway, type Tool, type RunAction } from '@/lib/api'
import { Button } from '@/components/ui/button'
import { Label } from '@/components/ui/label'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import { Badge } from '@/components/ui/badge'
import { Card, CardContent } from '@/components/ui/card'
import { reviewPresentation } from './review-presentation'
import { SentenceReview } from '@/components/sentence-review'
import { cn } from '@/lib/utils'

export function ToolReview({
  tool,
  busy,
  run: runAction,
  refresh,
}: {
  tool: Tool
  busy: boolean
  run: RunAction
  refresh: () => Promise<void>
}) {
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
  const [confirming, setConfirming] = useState(false)
  const [confirmation, setConfirmation] = useState('')
  const [confirmationVersion, setConfirmationVersion] = useState('')
  const [description, setDescription] = useState(
    tool.revision?.description ?? tool.original.description ?? '',
  )
  const draftChanged =
    description !== (tool.revision?.description ?? tool.original.description ?? '')
  const review = reviewPresentation(tool)
  return (
    <Card className="min-w-0" role="region" aria-label={`Review ${tool.upstreamName}`}>
      <CardContent className="space-y-6" aria-busy={busy}>
        {error && (
          <p role="alert" className="break-words text-sm text-destructive">
            {error}
          </p>
        )}
        {busy && (
          <p role="status" aria-label="Review progress">
            Working. Waiting for metadata review.
          </p>
        )}
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <Badge variant={review.variant}>{review.label}</Badge>
            <h2 className="mt-3 break-all text-xl font-semibold">{tool.upstreamName}</h2>
            <span className="text-sm text-muted-foreground">{tool.server}</span>
          </div>
          <Badge variant={review.accessVariant}>{review.access}</Badge>
        </div>
        {review.reasons.length > 0 && (
          <section className="space-y-2 text-sm" aria-label="Security-extension reasons">
            <h3 className="font-medium">Security-extension reasons</h3>
            <ul className="list-disc space-y-2 pl-5 break-words">
              {review.reasons.map((reason, index) => (
                <li key={index}>{reason}</li>
              ))}
            </ul>
          </section>
        )}
        {tool.metadataOverride || tool.review.level === 'red' || tool.review.failed ? (
          <section
            className={cn(
              'space-y-3 rounded-lg border p-4 text-sm',
              tool.overrideActive
                ? 'border-warning-border bg-warning-surface/40'
                : 'border-destructive-border',
            )}
            aria-label="Metadata-only override"
          >
            <h3 className="font-medium">Metadata-only override</h3>
            {tool.metadataOverride ? (
              <>
                <p role="status">
                  {tool.overrideActive
                    ? 'Override active. Metadata can be published despite extension denials.'
                    : 'Override suspended. Provider errors or changed metadata prevent publication.'}
                </p>
                <p>
                  This override is not a security-extension approval. Metadata may contain prompt
                  injection that manipulates the agent. Before-call and after-call checks still run.
                </p>
                <p>Created {tool.metadataOverride.createdAt}.</p>
                <p>
                  Denial reference{' '}
                  <code className="break-all">{tool.metadataOverride.denialHash}</code>.
                </p>
                <Button
                  variant="destructive"
                  disabled={busy}
                  onClick={() =>
                    void run(async () => {
                      await gateway.metadataOverride(tool.name, tool.version, 'revoke')
                      await refresh()
                      return 'Metadata-only override revoked.'
                    })
                  }
                >
                  Revoke metadata override
                </Button>
              </>
            ) : tool.review.level === 'red' && !tool.review.failed ? (
              <>
                <p>
                  Rejected metadata may inject instructions into the agent. Allow anyway bypasses
                  metadata denial only for this exact submitted metadata and security configuration.
                  It persists across restarts and expires on metadata, revision, upstream, or
                  security configuration changes. It does not bypass call or result checks, or
                  approve other tools.
                </p>
                <details className="rounded-md border p-3">
                  <summary className="cursor-pointer font-medium">
                    Exact metadata covered by this override
                  </summary>
                  <pre className="mt-3 max-h-72 overflow-auto text-xs">
                    {JSON.stringify(tool.metadataCandidate, null, 2)}
                  </pre>
                </details>
                {!confirming ? (
                  <Button
                    variant="destructive"
                    disabled={busy || draftChanged}
                    onClick={() => {
                      setConfirmation('')
                      setConfirmationVersion(tool.version)
                      setConfirming(true)
                    }}
                  >
                    Allow anyway...
                  </Button>
                ) : (
                  <form
                    className="space-y-3"
                    onSubmit={(event) => {
                      event.preventDefault()
                      if (
                        confirmation !== 'ALLOW METADATA' ||
                        confirmationVersion !== tool.version ||
                        draftChanged
                      )
                        return
                      void run(async () => {
                        await gateway.metadataOverride(
                          tool.name,
                          confirmationVersion,
                          'grant',
                          confirmation,
                        )
                        setConfirming(false)
                        setConfirmation('')
                        await refresh()
                        return 'Metadata-only override created. Rejected metadata is published with call and result checks still active.'
                      })
                    }}
                  >
                    <p role="alert">
                      Warning. This rejected metadata may contain prompt injection. You are allowing
                      it to reach the agent, not declaring it safe.
                    </p>
                    <Label htmlFor="metadata-confirmation">
                      Type ALLOW METADATA to confirm this metadata-only override
                    </Label>
                    <Input
                      id="metadata-confirmation"
                      autoComplete="off"
                      value={confirmation}
                      disabled={busy}
                      onChange={(event) => setConfirmation(event.target.value)}
                    />
                    {confirmationVersion !== tool.version && (
                      <p role="alert">The tool changed. Cancel and review it again.</p>
                    )}
                    <div className="flex flex-wrap gap-2">
                      <Button
                        type="submit"
                        variant="destructive"
                        disabled={
                          busy ||
                          draftChanged ||
                          confirmation !== 'ALLOW METADATA' ||
                          confirmationVersion !== tool.version
                        }
                      >
                        Confirm metadata-only override
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        disabled={busy}
                        onClick={() => setConfirming(false)}
                      >
                        Cancel
                      </Button>
                    </div>
                  </form>
                )}
              </>
            ) : (
              <p>Verification failed. Restore verification and rescan; errors cannot be overridden.</p>
            )}
          </section>
        ) : (
          <section
            className="flex items-center justify-between gap-2 rounded-lg border border-border px-3 py-2 text-sm"
            aria-label="Metadata-only override"
          >
            <span className="font-medium">Metadata override</span>
            <span className="text-muted-foreground">Not needed</span>
          </section>
        )}
        <section className="space-y-3 text-sm" aria-label="Description review">
          <h3 className="font-medium">Original description</h3>
          <p className="whitespace-pre-wrap break-words rounded-lg bg-muted p-3">
            {tool.original.description || 'No description provided.'}
          </p>
          {tool.descriptionDraft && (
            <section
              className="space-y-3 rounded-lg bg-muted p-3"
              aria-label="Proposed description draft"
            >
              <h3 className="font-medium">Proposed description draft</h3>
              <p>
                This suggestion is not an approval of the original metadata. Loading it does not
                publish it. Submit it below for metadata review.
              </p>
              <SentenceReview review={tool.descriptionDraft} />
              <Button
                type="button"
                variant="secondary"
                disabled={busy}
                onClick={() => setDescription(tool.descriptionDraft!.sanitized)}
              >
                Use proposed draft
              </Button>
            </section>
          )}
          {tool.revision && (
            <div role="status" aria-label="Revision status" className="space-y-2">
              <p className="text-muted-foreground">Last submitted revision</p>
              <Badge variant={tool.revision.status === 'approved' ? 'success' : 'destructive'}>
                Revision {tool.revision.status}
              </Badge>
              {tool.revision.reasons.map((reason, index) => (
                <p key={index}>{reason}</p>
              ))}
            </div>
          )}
          <form
            className="space-y-3"
            onSubmit={(event) => {
              event.preventDefault()
              void run(async () => {
                await gateway.reviseDescription(tool.name, description, tool.version)
                await refresh()
                return 'Description reviewed. Previous metadata overrides no longer apply.'
              })
            }}
          >
            <Label htmlFor="tool-description">Revised description</Label>
            <Textarea
              id="tool-description"
              className="bg-background dark:bg-background"
              value={description}
              maxLength={16384}
              rows={6}
              disabled={busy}
              onChange={(event) => setDescription(event.target.value)}
              aria-describedby="description-help"
            />
            {draftChanged && (
              <p aria-live="polite">Unsaved changes. This description has not been reviewed.</p>
            )}
            <p id="description-help" className="text-muted-foreground">
              Names, schemas, annotations, and other fields cannot change. Revisions stay local.
              Upstream changes invalidate the revision. Policy changes require revalidation.
            </p>
            <Button type="submit" disabled={busy}>
              Review revised description
            </Button>
          </form>
        </section>
        <div className="flex flex-wrap gap-2 text-xs text-muted-foreground">
          Metadata version <code className="break-all">{tool.version}</code>
        </div>
        <details className="rounded-lg border p-4 text-sm">
          <summary className="cursor-pointer font-medium">Original tool metadata</summary>
          <pre className="mt-4 max-h-96 overflow-auto rounded-md bg-muted p-3 text-xs">
            {JSON.stringify(tool.original, null, 2)}
          </pre>
        </details>
        <details className="rounded-lg border p-4 text-sm">
          <summary className="cursor-pointer font-medium">Effective tool sent to the agent</summary>
          <pre className="mt-4 max-h-96 overflow-auto rounded-md bg-muted p-3 text-xs">
            {tool.effective
              ? JSON.stringify(tool.effective, null, 2)
              : 'Not exposed. Metadata is quarantined.'}
          </pre>
        </details>
      </CardContent>
    </Card>
  )
}
