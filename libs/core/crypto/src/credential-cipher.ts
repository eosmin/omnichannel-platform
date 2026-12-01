import { createHmac, hkdfSync } from 'node:crypto'

import { z } from 'zod'

import {
  DecryptionError,
  DecryptionFailure,
  decrypt,
  encrypt,
  failureOf,
  type OpenOptions
} from './aes-gcm'

const credentialsSchema = z.record(z.string(), z.unknown())
export type Credentials = z.output<typeof credentialsSchema>

// What a channel connection keeps of its credentials: the JSON of the object, encrypted. The key is a
// parameter of the constructor, not read here, so a test and the rotation job can hold their own.
// Which key of the cipher opened a value: the one that seals today, or the one that was replaced (a rotation of the key, Step 7.3-S11b)
export const SealedWith = { CURRENT: 'current', PREVIOUS: 'previous' } as const
export type SealedWith = (typeof SealedWith)[keyof typeof SealedWith]

const MAC_SALT = 'platform:credential-cipher:mac:v1'
const MAC_KEY_BYTES = 32

export class CredentialCipher {
  // `previousKey` is held only while a rotation is finished: it opens what the key before sealed, it never seals
  // `bindStored` is `SEALED_BINDING_ENABLED`. Since Step 7.3-S18 PR 4 it no longer decides the format of a WRITE (every bound column is written
  // with its associated data, always: the readers refuse format 1 and the database refuses it); it only turns the nightly sweep that binds
  // what was stored before on (`bindingEnabled`), which is what brings the count of format 1 values to zero before the migration of PR 4.
  constructor(
    private readonly key: Buffer,
    private readonly previousKey?: Buffer,
    options: { bindStored?: boolean } = {}
  ) {
    this.bindStored = options.bindStored === true
  }

  private readonly bindStored: boolean

  get bindingEnabled(): boolean {
    return this.bindStored
  }

  get hasPreviousKey(): boolean {
    return this.previousKey !== undefined
  }

  // With `aad` the value is bound to it (the same text is needed to open it); without, the format is the one written before
  seal(credentials: Credentials, aad?: string): Buffer<ArrayBuffer> {
    return encrypt(JSON.stringify(credentials), this.key, aad)
  }

  // The seal of a column that was bound by the switch: always with the data (PR 4). Kept apart from `seal` so the writers of those columns
  // stay listed in one place; the data is required here, never optional
  sealBindable(credentials: Credentials, aad: string): Buffer<ArrayBuffer> {
    return this.seal(credentials, aad)
  }

  // The database is a boundary like any other: what comes out is checked to be an object again
  open(sealed: Uint8Array, aad?: string, options?: OpenOptions): Credentials {
    return this.parse(decrypt(sealed, this.key, aad, options))
  }

  // The open of the rotation: the current key first, then the previous one when a rotation is on. A value that opens with neither throws
  // what the CURRENT key threw (a wrong key and an altered row fail alike, so the code is `key_mismatch`): nothing is ever guessed or
  // dropped, and the caller learns which key opened it to seal it again with the current one
  openRotating(
    sealed: Uint8Array,
    aad?: string,
    options?: OpenOptions
  ): { credentials: Credentials; sealedWith: SealedWith } {
    try {
      return { credentials: this.open(sealed, aad, options), sealedWith: SealedWith.CURRENT }
    } catch (error) {
      const previous = this.previousKey
      // Only a failed tag can mean "another key"; a value that is not even shaped like a sealed one is damaged under any key
      if (previous === undefined || failureOf(error) !== DecryptionFailure.KEY_MISMATCH) throw error
      try {
        return {
          credentials: this.parse(decrypt(sealed, previous, aad, options)),
          sealedWith: SealedWith.PREVIOUS
        }
      } catch {
        throw error
      }
    }
  }

  // A sealed TEXT (not a set of credentials): the address a closing mail goes to. Same key, same format, same rule as the sets above
  sealText(text: string, aad?: string): Buffer<ArrayBuffer> {
    return encrypt(text, this.key, aad)
  }

  // A text of a column that was bound by the switch (see `sealBindable`)
  sealTextBindable(text: string, aad: string): Buffer<ArrayBuffer> {
    return this.sealText(text, aad)
  }

  // Opens a sealed text with the current key, or with the previous one while a rotation is on; says which opened it. Throws what the
  // CURRENT key threw when neither opens it (see openRotating)
  openTextRotating(
    sealed: Uint8Array,
    aad?: string,
    options?: OpenOptions
  ): { text: string; sealedWith: SealedWith } {
    try {
      return { text: decrypt(sealed, this.key, aad, options), sealedWith: SealedWith.CURRENT }
    } catch (error) {
      const previous = this.previousKey
      if (previous === undefined || failureOf(error) !== DecryptionFailure.KEY_MISMATCH) throw error
      try {
        return { text: decrypt(sealed, previous, aad, options), sealedWith: SealedWith.PREVIOUS }
      } catch {
        throw error
      }
    }
  }

  // A text that must open with the current key alone (the check of a value that was sealed again)
  openText(sealed: Uint8Array, aad?: string, options?: OpenOptions): string {
    return decrypt(sealed, this.key, aad, options)
  }

  // A keyed fingerprint of a text, to tell whether a secret is the same one without keeping anything it can be guessed from: HMAC-SHA256
  // with a key derived (HKDF-SHA256) from the key that seals, under a label of its own, so the sealing key itself is never the MAC key and
  // two uses never share a key. It is stable while the key is; a rotation of the key changes every fingerprint (the cost is one more
  // attempt wherever a fingerprint is compared). Only the current key is used.
  fingerprint(label: string, text: string): string {
    const macKey = Buffer.from(hkdfSync('sha256', this.key, MAC_SALT, label, MAC_KEY_BYTES))
    return createHmac('sha256', macKey).update(text).digest('hex')
  }

  // The fingerprint that the PREVIOUS key would give (the same label and text), or undefined when no rotation is on: how a start tells a key that
  // was replaced on purpose from one that is wrong
  previousFingerprint(label: string, text: string): string | undefined {
    if (this.previousKey === undefined) return undefined
    const macKey = Buffer.from(hkdfSync('sha256', this.previousKey, MAC_SALT, label, MAC_KEY_BYTES))
    return createHmac('sha256', macKey).update(text).digest('hex')
  }

  private parse(text: string): Credentials {
    // What opened but is not a set of credentials is a damaged row; the parser's own message is dropped (it may quote the value)
    try {
      return credentialsSchema.parse(JSON.parse(text))
    } catch {
      throw new DecryptionError('not a set of credentials', DecryptionFailure.ROW_DAMAGED)
    }
  }
}
