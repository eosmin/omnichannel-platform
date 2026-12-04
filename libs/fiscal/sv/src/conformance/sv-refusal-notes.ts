// What the report of the minimum tests keeps of the reason of a refusal of the authority: the field it names and its notice, so a run tells
// what to fix. The text of the authority is free and may repeat a name, so nothing of it is copied but a path of a field and a notice that
// is, whole, one of those below: a notice not listed leaves only the field.

// Notices the authority has answered with. Add one only as it was read in an answer, and only if it holds no value of a document
const KNOWN_NOTICES: ReadonlySet<string> = new Set([
  'VALOR NO ES PERMITIDO',
  'DIFIERE DE LA FECHA DE ENVIO',
  'NIT CONTRIBUYENTE NO EXISTE',
  'CALCULO INCORRECTO',
  'VALOR NO VALIDO'
])

// The parts of a document and of its events (the top level of the schemas of the authority): a path begins with one of them
const ROOTS: ReadonlySet<string> = new Set([
  'apendice',
  'cuerpoDocumento',
  'detalleDTE',
  'documento',
  'documentoRelacionado',
  'emisor',
  'identificacion',
  'motivo',
  'otrosDocumentos',
  'receptor',
  'resumen',
  'ventaTercero'
])

// A path of a field: names in lower camel case, joined by dots, each with at most one place in a list after it (`.0` or `[0]`), and few
// digits in all, so a number cannot come in pieces
const NAME = '[a-z][A-Za-z]{0,39}'
const SEGMENT = `${NAME}(?:\\.\\d{1,3}|\\[\\d{1,3}\\])?`
const PATH = new RegExp(`^${SEGMENT}(?:\\.${SEGMENT}){0,7}$`)
const PATH_MAX = 100
const PATH_DIGITS_MAX = 6
const BRACKETED = /^\[((?:[^[\]]|\[\d*\])*)\]([\s\S]*)$/

const known = (words: string): string | null => (KNOWN_NOTICES.has(words) ? words : null)

function noteOf(text: string): string | null {
  if (!text.startsWith('[')) return known(text)
  const [, path = '', words = ''] = BRACKETED.exec(text) ?? []
  if (path.length > PATH_MAX || !PATH.test(path)) return null
  const [root = ''] = path.split(/[.[]/)
  if (!ROOTS.has(root) || path.replace(/\D/g, '').length > PATH_DIGITS_MAX) return null
  const notice = known(words.trim())
  return notice === null ? `[${path}]` : `[${path}] ${notice}`
}

export function svRefusalNotes(response: Readonly<Record<string, unknown>>): readonly string[] {
  const observations: unknown[] = Array.isArray(response['observaciones'])
    ? (response['observaciones'] as unknown[])
    : []
  const notes = [response['descripcionMsg'], ...observations].flatMap(item =>
    typeof item === 'string' ? (noteOf(item.trim()) ?? []) : []
  )
  return [...new Set(notes)]
}
