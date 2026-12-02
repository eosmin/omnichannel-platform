// The nightly sweep that makes the blind index of the seller of a purchase from an excluded subject (Step 7.2): it fills the hash of the rows that
// have none (the ones written before the column existed) and makes it again where it names another key than the current one (a rotation of
// SELLER_INDEX_KEY). It opens one sealed seller at a time and writes through `fiscal_index_excluded_subject` (compare-and-swap).
export const SellerIndexSweep = {
  // Rows read per page of one organization
  PAGE_SIZE: 100,
  // The most rows one run of one organization MAKES (or loses to a conflict): the next night reaches the rest
  MAX_ROWS_PER_RUN: 5000,
  // The most rows one run READS, made or not: a column full of seals that never open does not hold the run on the same first rows, because only
  // the rows made count against the cap above
  MAX_SCANNED_PER_RUN: 50_000,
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

// What became of one row: made, or lost to a change meanwhile (the next run sees it again)
export const SellerIndexOutcome = {
  INDEXED: 'indexed',
  CONFLICT: 'conflict'
} as const
export type SellerIndexOutcome = (typeof SellerIndexOutcome)[keyof typeof SellerIndexOutcome]

// The failure codes of a row that cannot be indexed (counts and log lines name these, never a value): the seal that no key opens carries the code of
// the cipher; the other is ours (a seal that opens to something that is no document number)
export const SELLER_INDEX_UNREADABLE = 'seller_unreadable'

// The nightly erasure of the sellers whose retention ended (DSR-seller PR 3), run by the job of the index of each organization
export const SellerRetentionErase = {
  // Hashes asked per page of the due list
  PAGE_SIZE: 100,
  // The most hashes one run of one organization decides: the next night reaches the rest (the list is ordered, the cursor starts again)
  MAX_HASHES_PER_RUN: 2000,
  // The limits of the context of the organization of ONE unit of work (a page, a hash)
  CONTEXT_MAX_WAIT_MS: 10_000,
  CONTEXT_TIMEOUT_MS: 30_000,
  // Records of an erasure that cannot be written, IN A ROW, after which the run of the organization stops
  MAX_RECORD_FAILURES_IN_A_ROW: 3
} as const
