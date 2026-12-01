import type { ReactElement } from 'react'

// The state of a month of the books, as a chip. The chip sits on the muted background, so its text is the foreground color: the muted
// text color on the muted background is 4.34:1, under the 4.5:1 that small text asks for (WCAG 1.4.3).
export function PeriodStatusBadge({ label }: { label: string }): ReactElement {
  return (
    <span
      className="bg-muted text-foreground rounded-full px-2 py-0.5 text-xs"
      data-testid="finance-period-status"
    >
      {label}
    </span>
  )
}
