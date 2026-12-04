import { svRefusalNotes } from './sv-refusal-notes'

const notes = (body: Record<string, unknown>): readonly string[] => svRefusalNotes(body)

describe('what the report keeps of the reason of a refusal', () => {
  it('keeps the field and a known notice of the authority, from the message and the observations, once each', () => {
    expect(
      notes({
        descripcionMsg: '[receptor.direccion.distrito] VALOR NO ES PERMITIDO',
        observaciones: [
          '[receptor.direccion.distrito] VALOR NO ES PERMITIDO',
          '[identificacion.fecEmi] DIFIERE DE LA FECHA DE ENVIO',
          '[cuerpoDocumento.0.precioUni] VALOR NO ES PERMITIDO',
          '[cuerpoDocumento[12].precioUni] VALOR NO ES PERMITIDO',
          '[receptor.nit] NIT CONTRIBUYENTE NO EXISTE',
          '[resumen.totalIva] CALCULO INCORRECTO',
          '[receptor.nit] VALOR NO VALIDO',
          'VALOR NO ES PERMITIDO'
        ]
      })
    ).toEqual([
      '[receptor.direccion.distrito] VALOR NO ES PERMITIDO',
      '[identificacion.fecEmi] DIFIERE DE LA FECHA DE ENVIO',
      '[cuerpoDocumento.0.precioUni] VALOR NO ES PERMITIDO',
      '[cuerpoDocumento[12].precioUni] VALOR NO ES PERMITIDO',
      '[receptor.nit] NIT CONTRIBUYENTE NO EXISTE',
      '[resumen.totalIva] CALCULO INCORRECTO',
      '[receptor.nit] VALOR NO VALIDO',
      'VALOR NO ES PERMITIDO'
    ])
  })

  it.each([
    'DE LA O NO COINCIDE',
    'DEL CAMPO',
    'ЖУАН ØSE VALOR NO ES PERMITIDO',
    'VALOR NO ES PERMITIDO juan perez',
    'EL NUMERO 06140101011011 NO EXISTE',
    'A@B.TEST NO ES PERMITIDO',
    'NO COINCIDE\nJUAN',
    ''
  ])('keeps only the field after words that are not a known notice: %j', words => {
    expect(notes({ descripcionMsg: `[receptor.nombre] ${words}` })).toEqual(['[receptor.nombre]'])
    expect(notes({ descripcionMsg: words })).toEqual([])
  })

  it.each([
    '[JUAN]',
    '[juanPerez]',
    '[maria.lopez]',
    '[a.b]',
    '[emisor.a.061.b.401.c.010]',
    '[constructor.name]',
    '[a.JUAN_PEREZ]',
    '[a.Juan]',
    '[receptor.123456789]',
    '[a.061.401.010]',
    '[cuerpoDocumento[061][401]]',
    '[juan perez]',
    `[a.${'b'.repeat(200)}]`
  ])('keeps nothing of a bracket that is not the path of a field: %s', bracket => {
    expect(notes({ descripcionMsg: `${bracket} VALOR NO ES PERMITIDO` })).toEqual([])
  })

  it('keeps nothing of what is not text', () => {
    expect(notes({ descripcionMsg: 7, observaciones: [5, null] })).toEqual([])
    expect(notes({ observaciones: 'VALOR NO ES PERMITIDO' })).toEqual([])
    expect(notes({})).toEqual([])
  })
})
