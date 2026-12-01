/**
 * @jest-environment jsdom
 */
import { render, screen } from '@testing-library/react'

import { PeriodStatusBadge } from './period-status-badge'

describe('the state chip of a month', () => {
  it('says the state', () => {
    render(<PeriodStatusBadge label="Abierto" />)
    expect(screen.getByText('Abierto')).toBeTruthy()
  })

  it('is not muted text on the muted background (4.34:1, under the 4.5:1 of small text)', () => {
    render(<PeriodStatusBadge label="Abierto" />)
    const chip = screen.getByTestId('finance-period-status')
    expect(chip.className).toContain('bg-muted')
    expect(chip.className).not.toContain('text-muted-foreground')
    expect(chip.className).toContain('text-foreground')
  })
})
