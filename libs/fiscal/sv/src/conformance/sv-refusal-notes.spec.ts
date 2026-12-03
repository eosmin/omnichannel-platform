import { svRefusalNotes } from './sv-refusal-notes'

const notes = (body: Record<string, unknown>): readonly string[] => svRefusalNotes(body)

describe('what the report keeps of the reason of a refusal', () => {
  it('keeps the field and the notice of the authority, from the message and the observations, once each', () => {
    expect(
      notes({
        descripcionMsg: '[receptor.direccion.distrito] VALOR NO ES PERMITIDO',
        observaciones: [
          '[receptor.direccion.distrito] VALOR NO ES PERMITIDO',
          '[identificacion.fecEmi] DIFIERE DE LA FECHA DE ENVIO',
          'CAMPO NO VÁLIDO'
        ]
      })
    ).toEqual([
      '[receptor.direccion.distrito] VALOR NO ES PERMITIDO',
      '[identificacion.fecEmi] DIFIERE DE LA FECHA DE ENVIO',
      'CAMPO NO VÁLIDO'
    ])
  })

  it('keeps only the field when a word is not one of a notice, so the name of a person never stays', () => {
    expect(
      notes({
        observaciones: [
          '[emisor.nombreResponsable] JUAN PEREZ NO COINCIDE',
          '[emisor.nombre] JOSE PENA NO COINCIDE',
          '[receptor.nit] EL NUMERO 06140101011011 NO EXISTE',
          '[cuerpoDocumento.0.precioUni] valor Juan',
          '[receptor.correo] A@B.TEST NO ES PERMITIDO',
          'ANA PAZ NO COINCIDE'
        ]
      })
    ).toEqual([
      '[emisor.nombreResponsable]',
      '[emisor.nombre]',
      '[receptor.nit]',
      '[cuerpoDocumento.0.precioUni]',
      '[receptor.correo]'
    ])
  })

  it('keeps the field alone when the notice with it would be too long for the report', () => {
    const field = `documentoRelacionado.0.${'numeroDocumento'.repeat(4)}`
    expect(notes({ descripcionMsg: `[${field}] ${'VALOR NO ES PERMITIDO '.repeat(5)}` })).toEqual([
      `[${field}]`
    ])
  })

  it('keeps nothing of free text, of a bracket that is no field, or of what is not text', () => {
    expect(
      notes({
        descripcionMsg: 'el documento 123456 fue rechazado',
        observaciones: [
          5,
          null,
          '[receptor.123456789] X',
          '[JUAN] X',
          `[a.${'b'.repeat(200)}] X`,
          'NO '.repeat(80)
        ]
      })
    ).toEqual([])
    expect(notes({ observaciones: 'CAMPO' })).toEqual([])
    expect(notes({})).toEqual([])
  })
})
