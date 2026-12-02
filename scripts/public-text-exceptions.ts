import type { PublicTextException } from './lib/public-text'

// Each entry is one exact match in one file. An entry that matches nothing fails the check.
export const PUBLIC_TEXT_EXCEPTIONS: readonly PublicTextException[] = [
  {
    file: 'apps/worker/src/media/existing-document-sanitizer.spec.ts',
    match: ['C:/Us', 'ers/jane'].join(''),
    reason: 'a made-up path inside a sample document: the sanitizer must remove it'
  },
  {
    file: 'libs/channels/whatsapp/src/whatsapp-events.spec.ts',
    match: ['C:\\\\Us', 'ers\\\\x'].join(''),
    reason: 'a made-up hostile file name: the parser must keep only its last segment'
  },
  {
    file: 'libs/core/storage/src/document-sanitizer.paths-and-media.spec.ts',
    match: ['C:\\\\Us', 'ers\\\\kept'].join(''),
    reason: 'a made-up path inside a sample workbook'
  }
]
