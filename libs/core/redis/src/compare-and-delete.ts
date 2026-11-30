// Deletes a key only while it still holds the value the caller put there (KEYS[1] = the key, ARGV[1] = the value): a lock or a turn that
// expired and was taken by another holder is never freed by the one that lost it. Returns 1 when it deleted, 0 when it did not.
export const COMPARE_AND_DELETE_SCRIPT =
  "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end"
