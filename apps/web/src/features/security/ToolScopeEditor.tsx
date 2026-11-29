import { useId, useState } from 'react'
import type { Tool, ToolScope } from '@/lib/api'
import { Button } from '@/components/ui/button'

export function scopeSummary(scope?: ToolScope) {
  return !scope || scope.mode === 'all'
    ? 'All tools'
    : `Selected tools only (${scope.tools.length})`
}

export function ToolScopeEditor({
  value = { mode: 'all' },
  tools,
  disabled,
  onChange,
}: {
  value?: ToolScope
  tools: Tool[]
  disabled: boolean
  onChange: (scope: ToolScope) => void
}) {
  const group = useId()
  const [remembered, setRemembered] = useState(value.mode === 'selected' ? value.tools : [])
  const selected = value.mode === 'selected' ? value.tools : remembered
  const key = (item: { upstream: string; tool: string }) =>
    JSON.stringify([item.upstream, item.tool])
  const discovered = tools.map((tool) => ({ upstream: tool.server, tool: tool.upstreamName }))
  const choices = [
    ...new Map([...discovered, ...selected].map((item) => [key(item), item])).values(),
  ].sort((a, b) => key(a).localeCompare(key(b)))
  const update = (next: typeof selected) => {
    setRemembered(next)
    onChange({ mode: 'selected', tools: next })
  }
  return (
    <fieldset className="space-y-3" disabled={disabled}>
      <legend className="mb-2 text-sm font-medium">Tool coverage</legend>
      <label className="flex items-center gap-2 text-sm">
        <input
          type="radio"
          name={group}
          checked={value.mode === 'all'}
          onChange={() => onChange({ mode: 'all' })}
        />
        All tools (default)
      </label>
      <label className="flex items-center gap-2 text-sm">
        <input
          type="radio"
          name={group}
          checked={value.mode === 'selected'}
          onChange={() => update(selected)}
        />
        Selected tools only
      </label>
      {value.mode === 'selected' && (
        <>
          <p role="alert" className="text-sm text-destructive">
            {selected.length
              ? 'Reduced coverage. Unselected tools bypass this extension.'
              : 'No tools selected. This extension protects no tools.'}
          </p>
          {selected.length >= 256 && (
            <p className="text-sm">
              The selection limit is 256 tools. Remove a tool before adding another.
            </p>
          )}
          <p className="text-xs text-muted-foreground">
            Exact upstream and original tool pairs. Configured selections remain saved even when
            tools are not discovered.
          </p>
          <div className="max-h-64 space-y-2 overflow-y-auto rounded-lg border p-3">
            {choices.map((item) => (
              <label key={key(item)} className="flex items-start gap-3 break-all text-sm">
                <input
                  type="checkbox"
                  className="mt-1"
                  disabled={
                    disabled ||
                    (selected.length >= 256 && !selected.some((entry) => key(entry) === key(item)))
                  }
                  checked={selected.some((entry) => key(entry) === key(item))}
                  onChange={(event) =>
                    update(
                      event.target.checked
                        ? [...selected, item]
                        : selected.filter((entry) => key(entry) !== key(item)),
                    )
                  }
                />
                <span>
                  {item.upstream} / {item.tool}
                  {!discovered.some((entry) => key(entry) === key(item)) && ' (not discovered)'}
                </span>
              </label>
            ))}
            {!choices.length && (
              <p className="text-sm text-muted-foreground">
                No tools discovered. Selections can also be configured in the configuration file.
              </p>
            )}
          </div>
          <div className="flex flex-wrap gap-2">
            <Button
              type="button"
              variant="secondary"
              disabled={disabled || !choices.length || choices.length > 256}
              onClick={() => update(choices)}
            >
              Select listed tools
            </Button>
            <Button type="button" variant="ghost" disabled={disabled} onClick={() => update([])}>
              Clear selection
            </Button>
          </div>
        </>
      )}
    </fieldset>
  )
}
