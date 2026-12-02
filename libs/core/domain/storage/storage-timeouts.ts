// How long the storage is waited for. Without a limit a store that takes the connection and never answers leaves a request, or a job,
// waiting for good. The writes and the body of a download have no total limit (their time grows with the file): they are cut only when
// no byte moves. The small operations also have a cap on the whole of them, retries included.
export interface StorageTimeouts {
  // To open the connection
  connectionMs: number
  // With no byte in either direction, while a request or the body of a download is open
  idleMs: number
  // head, delete, list and the wait for the first answer of a download
  operationMs: number
  // A copy is done by the store, and takes longer the bigger the object is
  copyMs: number
}

export const StorageRequestTimeouts = {
  DEFAULTS: { connectionMs: 5_000, idleMs: 30_000, operationMs: 15_000, copyMs: 60_000 },
  MIN_MS: 100,
  // For the idle limit. The SDK holds the body of a big upload up to 6 s, with no byte moving, waiting for the store to say continue: a
  // limit under that wait would cut every such upload to a store that never says it
  IDLE_MIN_MS: 7_000,
  MAX_MS: 600_000,
  // Said here so that the longest wait of a write (this many times the idle limit) does not depend on a default of the SDK
  MAX_ATTEMPTS: 3,
  // Connections open at once to the store, the default of the SDK. A request over it waits for one, and that wait is not connecting
  MAX_SOCKETS: 50
} as const satisfies {
  DEFAULTS: StorageTimeouts
  MIN_MS: number
  IDLE_MIN_MS: number
  MAX_MS: number
  MAX_ATTEMPTS: number
  MAX_SOCKETS: number
}
