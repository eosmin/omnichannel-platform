import { isStorageUnavailableError } from '@platform/core/errors'
import type { StorageService, StoredObject } from '@platform/core/storage-module'

// The file of an export, null when it can not be handed over. A store that does not answer is not a file that is gone: the person is
// asked to come back instead of being told the link or the request is not good
export const exportHead = (storage: StorageService, key: string): Promise<StoredObject | null> =>
  storage.head(key).catch((error: unknown) => {
    if (isStorageUnavailableError(error)) throw error
    return null
  })
