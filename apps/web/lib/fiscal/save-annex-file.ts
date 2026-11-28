// Hands the file of an annex to the person exactly as the api wrote it. The tax authority loads these bytes as they are (no header, a
// separator, CRLF, UTF-8): not a byte is added (no mark of encoding, unlike `saveCsvFile`), none is changed and no line ending is
// normalised. The file holds the personal data of customers and suppliers, so the address that serves it is revoked a moment after the
// click and nothing here keeps the bytes.
const REVOKE_AFTER_MS = 60_000

export function saveAnnexFile(name: string, bytes: ArrayBuffer): void {
  const blob = new Blob([bytes], { type: 'text/csv;charset=utf-8' })
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = name
  document.body.append(link)
  link.click()
  link.remove()
  // Not at once: some browsers read the address after the click returns
  setTimeout(() => URL.revokeObjectURL(url), REVOKE_AFTER_MS)
}
