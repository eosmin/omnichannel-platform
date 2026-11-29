import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'

// The sweep of the books finds the advance of a paid order (E1) by `orders.paid_at`, and never reads an order without it. So whoever
// writes a payment as COMPLETED must write the day in the same update. This reads the source and fails when a new writer of the
// payment status appears in a file that does not also write `paidAt`: either it sets the day, or it is listed here with the reason.
const ROOT = join(__dirname, '..', '..')
const SCANNED = ['apps/api/src', 'apps/worker/src', 'libs']
const SKIPPED = /(node_modules|generated|\.next|coverage|dist|testing|builders|\.spec\.ts)/

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const path = join(dir, entry.name)
    if (SKIPPED.test(path)) return []
    if (entry.isDirectory()) return sourceFiles(path)
    return path.endsWith('.ts') ? [path] : []
  })
}

// The ways a payment status is written: `data.paymentStatus = ...`, or the key set from a recorded body or to COMPLETED (a filter on it,
// `where: { paymentStatus: ... }`, is told apart below by the files that only read)
const WRITE = /\bdata\.paymentStatus\s*=|\bpaymentStatus:\s*(body\.status|PaymentStatus\.COMPLETED)/

// Files that match and only READ the status (a `where` filter), with the reason
const ONLY_FILTERS: Record<string, string> = {
  'libs/fiscal/runtime/src/fiscal-documents.service.ts':
    'a where filter of the orders that can be invoiced'
}

describe('The writers of the payment status of an order', () => {
  it('write the day of the payment with it (paid_at), the one the sweep of E1 reads', () => {
    const offenders = [...SCANNED.flatMap(dir => sourceFiles(join(ROOT, dir)))]
      .map(path => ({ path: relative(ROOT, path), text: readFileSync(path, 'utf8') }))
      .filter(file => WRITE.test(file.text))
      .filter(file => ONLY_FILTERS[file.path] === undefined)
      .filter(file => !/\bpaidAt\b/.test(file.text))
      .map(file => file.path)
    expect(offenders).toEqual([])
  })

  it('finds the two writers it protects (so the pattern cannot silently stop matching)', () => {
    const matching = SCANNED.flatMap(dir => sourceFiles(join(ROOT, dir)))
      .map(path => ({ path: relative(ROOT, path), text: readFileSync(path, 'utf8') }))
      .filter(file => WRITE.test(file.text))
      .map(file => file.path)
    expect(matching).toEqual(
      expect.arrayContaining([
        'apps/api/src/modules/orders/order-shipment-effects.service.ts',
        'apps/api/src/modules/orders/orders-status.service.ts'
      ])
    )
  })
})
