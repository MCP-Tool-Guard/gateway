import type { BadgeVariant } from '@/components/ui/badge'
import type { Tool } from '@/lib/api'

const findings = {
  green: { label: 'Metadata allowed', variant: 'success' as BadgeVariant },
  red: { label: 'Metadata blocked', variant: 'destructive' as BadgeVariant },
} as const

export function reviewPresentation(tool: Tool) {
  const accessVariant: BadgeVariant = tool.effective
    ? tool.overrideActive
      ? 'warning'
      : 'success'
    : 'destructive'
  return {
    ...findings[tool.review.level],
    ...(tool.overrideActive
      ? { label: 'Metadata denial overridden', variant: 'warning' as BadgeVariant }
      : {}),
    reasons: tool.review.reasons,
    access: tool.effective ? 'Available to agent' : 'Quarantined',
    accessVariant,
  }
}
