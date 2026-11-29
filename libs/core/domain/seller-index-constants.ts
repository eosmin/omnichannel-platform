// The nightly sweep that makes the blind index of the seller of a purchase from an excluded subject (Step 7.2): it fills the hash of the rows that
// have none (the ones written before the column existed) and makes it again where it names another key than the current one (a rotation of
// SELLER_INDEX_KEY). It opens one sealed seller at a time and writes through `fiscal_index_excluded_subject` (compare-and-swap).
export const SellerIndexSweep = {
  // Rows read per page of one organization
  PAGE_SIZE: 100,
  // The most rows one run of one organization makes (the next night reaches the rest); a row that cannot be done counts too, so a column full of
  // damaged values does not hold the run on the same rows
  MAX_ROWS_PER_RUN: 5000,
  // The most failures one run writes to the log (the report counts all of them, by code)
  MAX_LOGGED_FAILURES: 20,
  // The limits of the context of the organization of ONE unit of work (a page, a row)
  CONTEXT_MAX_WAIT_MS: 10_000,
  CONTEXT_TIMEOUT_MS: 30_000,
  // Organizations listed per page by the nightly schedule, and the tries of the job of one organization
  ORGANIZATIONS_PAGE_SIZE: 200,
  JOB_ATTEMPTS: 3,
  JOB_BACKOFF_MS: 60_000
} as const

// What became of one row: made, found already made, or lost to a change meanwhile (the next run sees it again)
export const SellerIndexOutcome = {
  INDEXED: 'indexed',
  CURRENT: 'current',
  CONFLICT: 'conflict'
} as const
export type SellerIndexOutcome = (typeof SellerIndexOutcome)[keyof typeof SellerIndexOutcome]

// The failure codes of a row that cannot be indexed (counts and log lines name these, never a value): the seal that no key opens carries the code of
// the cipher; the others are ours
export const SELLER_INDEX_UNREADABLE = 'seller_unreadable'
export const SELLER_INDEX_WRITE_FAILED = 'write_failed'
