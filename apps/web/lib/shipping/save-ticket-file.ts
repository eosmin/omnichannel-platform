// Hands the file of tickets to the person, byte for byte as the api made it. It holds the receivers' data, so the address that serves it
// is revoked a moment after the click and nothing here keeps the bytes.
const REVOKE_AFTER_MS = 60_000

export function saveTicketFile(name: string, base64: string): void {
  const binary = atob(base64)
  // A plain loop: the file may weigh tens of megabytes, and this runs where the page is drawn
  const bytes = new Uint8Array(binary.length)
  for (let at = 0; at < binary.length; at += 1) bytes[at] = binary.charCodeAt(at)
  const url = URL.createObjectURL(new Blob([bytes], { type: 'application/pdf' }))
  const link = document.createElement('a')
  link.href = url
  link.download = name
  document.body.append(link)
  link.click()
  link.remove()
  // Not at once: some browsers read the address after the click returns
  setTimeout(() => URL.revokeObjectURL(url), REVOKE_AFTER_MS)
}
