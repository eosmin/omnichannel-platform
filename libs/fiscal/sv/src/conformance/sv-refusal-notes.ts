// What the report of the minimum tests keeps of the reason of a refusal of the authority: the field it names and its notice, so a run tells
// what to fix. The notice is free text that may repeat a name, so it is kept only when EVERY word of it is a word of a notice (below):
// anything else, a name of a person or of a business included, leaves only the field.

// The path of a field of a document, as the authority writes it: it begins in lower case, and a part that is a number is a place in a list
const FIELD = /^\[([a-z][A-Za-z]*(?:(?:\.|\[)(?:[A-Za-z_]+|\d{1,3})\]?)*)\]\s*(.*)$/
const FIELD_MAX = 100
const NOTE_MAX = 160
// Capitals, spaces and punctuation: no digit and no sign of an address of mail
const NOTICE = /^[\p{Lu} .,:;()-]+$/u

// The words of the notices of the authority, without accents. A word that is not here is not kept: add one only if it can never be a name
const NOTICE_WORDS: ReadonlySet<string> = new Set(
  (
    'A AL ANTE CAMPO CATALOGO CODIGO COINCIDE CON CONTROL CORRESPONDE DATO DE DEBE DEL DIFIERE DOCUMENTO EL EMISION EMISOR EN ENVIO ES ' +
    'ESTA ESTRUCTURA ERROR EXCEDE EXISTE FALTA FECHA FORMATO GENERACION HORA INCORRECTO INVALIDO LA LAS LONGITUD LOS MAYOR MENOR NO ' +
    'NUMERO O OBLIGATORIO PARA PERMITIDO PLAZO POR PROCESADO QUE RECEPTOR RECHAZADO REGISTRADO REQUERIDO SE SELLO SER SIN SU TIPO ' +
    'VALIDO VALOR Y YA'
  ).split(' ')
)

function notice(text: string): string | null {
  if (!NOTICE.test(text)) return null
  const words = text
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .split(/[^A-Z]+/)
    .filter(word => word !== '')
  return words.length > 0 && words.every(word => NOTICE_WORDS.has(word)) ? text : null
}

function noteOf(text: string): string | null {
  const named = FIELD.exec(text)
  if (named === null) return text.length <= NOTE_MAX ? notice(text) : null
  const [, field = '', words = ''] = named
  if (field.length > FIELD_MAX) return null
  const kept = notice(words)
  const full = `[${field}] ${kept ?? ''}`
  return kept !== null && full.length <= NOTE_MAX ? full : `[${field}]`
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
