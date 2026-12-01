// The paths live in the shared domain lib because the api builds them too (the actionPath of a
// notification); the web keeps importing them from here.
export {
  AppPaths,
  DSR_EXPORT_FRAGMENT_KEY,
  DSR_REQUEST_FRAGMENT_KEY,
  DSR_REQUEST_KEY_MAX_LENGTH,
  DSR_REQUEST_KEY_MIN_LENGTH,
  DSR_VERIFY_FRAGMENT_KEY,
  DSR_VERIFY_TOKEN_PATTERN,
  LOGIN_REASON_EXPIRED,
  LOGIN_REASON_PARAM,
  StoreSettingsSections,
  type StoreSettingsSection
} from '@platform/core/domain'
