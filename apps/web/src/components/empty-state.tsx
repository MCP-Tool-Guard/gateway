import type { ReactNode } from 'react'
import { Card, CardContent } from '@/components/ui/card'

export function EmptyState({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <Card className="min-w-0">
      <CardContent className="flex min-h-56 flex-col items-center justify-center gap-2 text-center">
        <h2 className="font-medium">{title}</h2>
        {children && <p className="max-w-sm text-sm text-muted-foreground">{children}</p>}
      </CardContent>
    </Card>
  )
}
