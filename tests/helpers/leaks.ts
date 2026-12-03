// A short value (a number, a few letters) searched in a serialized payload with `toContain` also matches inside the
// random uuids and hex ids that the payload is full of, and the test fails now and then by chance (the "4111" of a
// card number inside a uuid). `standalone` matches the value only as a whole token: never glued to hex digits or
// to the hyphens of a uuid, so a uuid cannot hold it, and a real leak ("4111", "card 4111") still does.
export const standalone = (value: string): RegExp =>
  new RegExp(`(?<![0-9a-fA-F-])${value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![0-9a-fA-F-])`)

// For a needle that may be glued to other text (a figure, a number after a hyphen): takes out of the payload only the
// values that are random and whole, a uuid, a SHA-256 digest and an ISO instant, so that a plain `toContain` still
// finds the needle anywhere else
const RANDOM_VALUES =
  /\b[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\b|\b[0-9a-f]{64}\b|\b\d{4}-\d{2}-\d{2}T[\d:.]+Z\b/gi

export const withoutRandomValues = (serialized: string): string =>
  serialized.replace(RANDOM_VALUES, '<random>')
