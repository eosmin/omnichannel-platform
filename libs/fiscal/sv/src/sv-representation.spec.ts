import {
  FiscalDocumentKind,
  PaymentMethod,
  FiscalEnvironment,
  FiscalLimits
} from '@platform/core/domain'
import type { StoredFiscalDocument } from '@platform/fiscal/sdk'

import { IDENTITY_DOCUMENTS } from './catalogs/identity-documents'
import { SvIdentityDocuments, SvLimits, SvProviderDataKeys, SvRepresentation } from './sv-constants'
import { representDocument } from './sv-representation'
import {
  acceptedDocument,
  BUSINESS,
  credited,
  ISSUER,
  line,
  purchase,
  SELLER
} from './testing/sv-fixtures'

const SEAL = 'A1B2C3D4E5F60718293A4B5C6D7E8F9012345678'
const JWS = 'aaa.bbb.ccc'

function kept(doc: StoredFiscalDocument, over: Record<string, unknown> = {}): StoredFiscalDocument {
  return {
    ...doc,
    providerData: {
      ...doc.providerData,
      [SvProviderDataKeys.RECEPTION_SEAL]: SEAL,
      [SvProviderDataKeys.SIGNED_DOCUMENT]: JWS,
      ...over
    }
  }
}

const invoice = (): StoredFiscalDocument => kept(acceptedDocument())
const taxCredit = (): StoredFiscalDocument => kept(acceptedDocument({ receiver: BUSINESS }))
const creditNote = (): StoredFiscalDocument =>
  kept(
    acceptedDocument({
      kind: FiscalDocumentKind.CREDIT_NOTE,
      credited: credited(),
      receiver: BUSINESS,
      lines: [
        line({
          description: 'Gorra',
          quantity: 1,
          unitPriceCents: 333,
          totalCents: 333,
          taxCents: 38
        })
      ],
      shippingCents: 0,
      shippingTaxCents: 0,
      totalCents: 333,
      taxCents: 38,
      payments: []
    })
  )

const valueOf = (rep: ReturnType<typeof representDocument>, label: string): string | undefined =>
  [
    ...(rep?.sections.flatMap(s => s.rows) ?? []),
    ...(rep?.totals ?? []),
    ...(rep?.footnotes ?? [])
  ].find(row => row.label === label)?.value

describe('the representation of an accepted document', () => {
  it.each([
    ['01', invoice],
    ['03', taxCredit],
    ['05', creditNote]
  ])('draws type %s with the identification block of the authority', (type, make) => {
    const rep = representDocument(make())
    expect(rep).not.toBeNull()
    expect(rep?.title).toBe(SvRepresentation.TITLES[type as '01'])
    expect(valueOf(rep, 'Código de Generación')).toBe('1B9D6BCD-BBFD-4B2D-9B5D-AB8DFBBD4BED')
    expect(valueOf(rep, 'Número de Control')).toMatch(/^DTE-\d{2}-M001P001-\d{15}$/)
    expect(valueOf(rep, 'Sello de Recepción')).toBe(SEAL)
    expect(valueOf(rep, 'Modelo de Facturación')).toBe(SvRepresentation.MODELS[1])
    expect(valueOf(rep, 'Tipo de Transmisión')).toBe(SvRepresentation.TRANSMISSIONS[1])
    expect(valueOf(rep, 'Fecha de Generación')).toMatch(/^\d{4}-\d{2}-\d{2}$/)
    expect(valueOf(rep, 'Hora de Generación')).toMatch(/^\d{2}:\d{2}:\d{2}$/)
  })

  it('names the issuer with its address by the names of the catalogs', () => {
    const rep = representDocument(invoice())
    expect(valueOf(rep, 'Nombre (Emisor)')).toBe(ISSUER.legalName)
    expect(valueOf(rep, 'NIT')).toBe('06140101011011')
    expect(valueOf(rep, 'Complemento')).toBe('Calle 1, Colonia Centro')
    expect(valueOf(rep, 'Departamento')).toBe('San Salvador')
    expect(valueOf(rep, 'Municipio')).toBe('SAN SALVADOR CENTRO')
  })

  it('names the receiver of a tax credit document by the fields of the authority', () => {
    const rep = representDocument(taxCredit())
    expect(rep?.sections.map(section => section.heading)).toEqual([
      'Identificación',
      'Emisor',
      'Receptor'
    ])
    const receiver = rep?.sections.find(section => section.heading === 'Receptor')
    expect(receiver?.rows.map(row => row.label)).toEqual(
      expect.arrayContaining([
        'Nombre (Receptor)',
        'NIT',
        'NRC',
        'Departamento',
        'Municipio',
        'Complemento'
      ])
    )
  })

  it('lists the items and the summary with the amounts of the document', () => {
    const rep = representDocument(taxCredit())
    expect(rep?.table?.columns).toContain('Descripción')
    expect(rep?.table?.columns[rep.table.wideColumn]).toBe('Descripción')
    expect(rep?.table?.rows).toHaveLength(2)
    expect(valueOf(rep, 'Total a pagar')).toBe('28.25')
    expect(rep?.footnotes.find(row => row.label === 'Valor en letras')?.value).toMatch(
      /28\/100|25\/100/
    )
  })

  it('a credit note names the document it adjusts', () => {
    const rep = representDocument(creditNote())
    expect(rep?.table?.columns).toContain('N° Documento relacionado')
    const related = rep?.sections.find(section => section.heading === 'Documentos relacionados')
    expect(related?.rows).toEqual([
      { label: 'Tipo de documento relacionado', value: 'Comprobante de crédito fiscal' },
      {
        label: 'Número de documento relacionado',
        value: 'AC54E9DB-79C5-42CE-B430-EC552C97EFBA'
      },
      { label: 'Fecha de generación del documento relacionado', value: '2026-11-16' }
    ])
    expect(rep?.table?.columns[rep.table.wideColumn]).toBe('Descripción')
  })

  it('has the public consultation code of the environment, the date and the generation code', () => {
    const sandbox = representDocument(invoice())
    expect(sandbox?.qrUrl).toBe(
      'https://admin.factura.gob.sv/consultaPublica?ambiente=00&codGen=1B9D6BCD-BBFD-4B2D-9B5D-AB8DFBBD4BED&fechaEmi=2026-11-16'
    )
    const prod = representDocument(
      kept(acceptedDocument({ issuer: { ...ISSUER, environment: FiscalEnvironment.PRODUCTION } }))
    )
    expect(prod?.qrUrl).toContain('ambiente=01')
  })

  it('says it has no legal value only in the test environment', () => {
    expect(representDocument(invoice())?.notices).toEqual([SvRepresentation.TEST_NOTICE])
    expect(SvRepresentation.TEST_NOTICE).toContain('carece de valor legal')
    const prod = representDocument(
      kept(acceptedDocument({ issuer: { ...ISSUER, environment: FiscalEnvironment.PRODUCTION } }))
    )
    expect(prod?.notices).toEqual([])
  })

  it('makes the file of the document: the structure, the signature and the seal, named by the generation code', () => {
    const doc = invoice()
    const file = representDocument(doc)?.file
    expect(representDocument(doc)?.name).toBe('1B9D6BCD-BBFD-4B2D-9B5D-AB8DFBBD4BED')
    expect(file?.filename).toBe('1B9D6BCD-BBFD-4B2D-9B5D-AB8DFBBD4BED.json')
    expect(file?.content).toEqual({ ...doc.payload, firmaElectronica: JWS, selloRecibido: SEAL })
  })

  it('a document with no seal (made in contingency) carries a null seal and a dash', () => {
    const rep = representDocument(
      kept(acceptedDocument(), { [SvProviderDataKeys.RECEPTION_SEAL]: null })
    )
    expect(rep?.file?.content['selloRecibido']).toBeNull()
    expect(valueOf(rep, 'Sello de Recepción')).toBe(SvRepresentation.NO_SEAL)
  })

  it('has no file when the signed document was not kept', () => {
    const rep = representDocument(
      kept(acceptedDocument(), { [SvProviderDataKeys.SIGNED_DOCUMENT]: null })
    )
    expect(rep).not.toBeNull()
    expect(rep?.file).toBeNull()
  })

  it('is the same every time and reads nothing but the stored document', () => {
    const doc = invoice()
    expect(representDocument(doc)).toEqual(representDocument(structuredClone(doc)))
  })

  describe('the invoice that goes inside the parcel', () => {
    const valuesOf = (rep: ReturnType<typeof representDocument>, label: string) =>
      rep?.sections.flatMap(section => section.rows).find(row => row.label === label)?.value
    const section = (rep: ReturnType<typeof representDocument>, heading: string) =>
      rep?.sections.find(one => one.heading === heading)
    const withPayload = (over: Record<string, unknown>) => {
      const doc = invoice()
      return { ...doc, payload: { ...doc.payload, ...over } }
    }

    it('is the only type drawn for a roll, of 80 mm', () => {
      expect(representDocument(invoice())?.roll).toEqual({ widthMm: 80 })
      for (const make of [taxCredit, creditNote]) {
        expect(representDocument(make())?.roll).toBeUndefined()
      }
    })

    it('keeps the warning that a document of the test environment has no legal value', () => {
      expect(representDocument(invoice())?.notices).toEqual([SvRepresentation.TEST_NOTICE])
      const identification = invoice().payload['identificacion'] as Record<string, unknown>
      const live = withPayload({ identificacion: { ...identification, ambiente: '01' } })
      expect(representDocument(live)?.notices).toEqual([])
    })

    it('shows the fields marked A of a receiver the document knows nothing of, with a dash', () => {
      const rep = representDocument(invoice())
      for (const label of [
        'Nombre (Receptor)',
        'Tipo de documento de identificación',
        'Número de documento de identificación (Receptor)'
      ]) {
        expect(valuesOf(rep, label)).toBeDefined()
      }
      const none = representDocument(withPayload({ receptor: null }))
      expect(section(none, 'Receptor')?.rows).toEqual([
        { label: 'Nombre (Receptor)', value: '-' },
        { label: 'Tipo de documento de identificación', value: '-' },
        { label: 'Número de documento de identificación (Receptor)', value: '-' }
      ])
    })

    it('shows the fields marked A of the issuer with a dash when the document has none', () => {
      const rep = representDocument(withPayload({ emisor: { nombre: 'Tienda Demo' } }))
      expect(section(rep, 'Emisor')?.rows).toEqual([
        { label: 'Nombre (Emisor)', value: 'Tienda Demo' },
        { label: 'NIT', value: '-' },
        { label: 'Actividad económica', value: '-' },
        { label: 'Departamento', value: '-' },
        { label: 'Municipio', value: '-' },
        { label: 'Dirección Distrito (Emisor)', value: '-' },
        { label: 'Complemento', value: '-' },
        { label: 'Teléfono', value: '-' },
        { label: 'Correo electrónico', value: '-' }
      ])
    })

    it('names the sections the sale has nothing for, with a dash', () => {
      const rep = representDocument(invoice())
      for (const heading of [
        'Documentos relacionados',
        'Documentos asociados',
        'Ventas por cuenta de terceros'
      ]) {
        expect(section(rep, heading)?.rows).toEqual([{ label: heading, value: '-' }])
      }
      expect(representDocument(taxCredit())?.sections.map(one => one.heading)).not.toContain(
        'Documentos asociados'
      )
    })

    it('shows what those sections hold when the document has it', () => {
      const rep = representDocument(
        withPayload({
          ventaTercero: { nit: '06140101011011', nombre: 'Tercero Demo' },
          otrosDocumentos: [
            { codDocAsociado: 1, descDocumento: 'Guía', detalleDocumento: 'ABC-1' },
            { codDocAsociado: 2, descDocumento: 'Orden', detalleDocumento: null }
          ]
        })
      )
      expect(section(rep, 'Ventas por cuenta de terceros')?.rows).toEqual([
        { label: 'NIT por cuenta de Terceros', value: '06140101011011' },
        { label: 'Nombre del Tercero', value: 'Tercero Demo' }
      ])
      expect(section(rep, 'Documentos asociados')?.rows).toEqual([
        { label: 'Documento asociado 1', value: '1' },
        { label: 'Identificación del documento asociado 1', value: 'Guía' },
        { label: 'Descripción de documento asociado 1', value: 'ABC-1' },
        { label: 'Documento asociado 2', value: '2' },
        { label: 'Identificación del documento asociado 2', value: 'Orden' },
        { label: 'Descripción de documento asociado 2', value: '-' }
      ])
    })

    it('adds the code of an item and the charges that are not taxed only when there are some', () => {
      const plain = representDocument(invoice())?.table
      expect(plain?.columns).not.toContain('Código')
      expect(plain?.columns).not.toContain('Cargos / abonos que no afectan la base imponible')
      const body = (invoice().payload['cuerpoDocumento'] as Record<string, unknown>[]).map(
        (one, index) => (index === 0 ? { ...one, codigo: 'SKU-1', noGravado: 2.5 } : one)
      )
      const table = representDocument(withPayload({ cuerpoDocumento: body }))?.table
      expect(table?.columns[table.wideColumn]).toBe('Descripción')
      const code = table?.columns.indexOf('Código') ?? -1
      const charge =
        table?.columns.indexOf('Cargos / abonos que no afectan la base imponible') ?? -1
      expect(table?.rows[0]?.[code]).toBe('SKU-1')
      expect(table?.rows[1]?.[code]).toBe('-')
      expect(table?.rows[0]?.[charge]).toBe('2.50')
      expect(table?.rows[1]?.[charge]).toBe('0.00')
      for (const column of table?.numericColumns ?? []) {
        expect(table?.columns[column]).not.toBe('Descripción')
        expect(table?.columns[column]).not.toBe('Código')
      }
    })

    it('replaces the dash by the document it relates to, and leaves off the optional doctor and domicile', () => {
      const rep = representDocument(
        withPayload({
          documentoRelacionado: [
            { tipoDocumento: '04', numeroDocumento: 'ABC-9', fechaEmision: '2026-11-16' }
          ],
          ventaTercero: { nit: null, nombre: 'Tercero Demo', codDomiciliado: 1 },
          otrosDocumentos: [
            {
              codDocAsociado: 3,
              descDocumento: null,
              detalleDocumento: null,
              medico: {
                nombre: 'Médico Demo',
                nit: '06140101011011',
                docIdentificacion: 'DOC-1',
                tipoServicio: 2
              }
            }
          ]
        })
      )
      expect(section(rep, 'Documentos relacionados')?.rows.map(row => row.value)).toContain('ABC-9')
      expect(section(rep, 'Documentos relacionados')?.rows).toHaveLength(3)
      expect(section(rep, 'Ventas por cuenta de terceros')?.rows).toEqual([
        { label: 'NIT por cuenta de Terceros', value: '-' },
        { label: 'Nombre del Tercero', value: 'Tercero Demo' }
      ])
      expect(section(rep, 'Documentos asociados')?.rows).toEqual([
        { label: 'Documento asociado', value: '3' },
        { label: 'Identificación del documento asociado', value: '-' },
        { label: 'Descripción de documento asociado', value: '-' }
      ])
    })

    // The fields the annex marks C are left off the paper of the parcel; the other types keep them
    it('leaves the optional fields of the issuer and the receiver off the invoice only', () => {
      const issuer = {
        nombre: 'Tienda Demo',
        nombreComercial: 'La Demo',
        codEstable: 'M001',
        codPuntoVenta: 'P001'
      }
      const receiver = {
        nombre: 'Cliente Demo',
        nombreComercial: 'El Cliente',
        descActividad: 'Comercio',
        telefono: '7000-0000'
      }
      const rep = representDocument(withPayload({ emisor: issuer, receptor: receiver }))
      const labels = (heading: string) => section(rep, heading)?.rows.map(row => row.label)
      expect(labels('Emisor')).toContain('Nombre comercial')
      expect(labels('Emisor')).toContain('Actividad económica')
      for (const label of ['Código de establecimiento', 'Código de punto de venta']) {
        expect(labels('Emisor')).not.toContain(label)
      }
      for (const label of ['Nombre comercial', 'Actividad económica', 'Teléfono']) {
        expect(labels('Receptor')).not.toContain(label)
      }
      const other = taxCredit()
      const kept = representDocument({
        ...other,
        payload: { ...other.payload, emisor: issuer, receptor: receiver }
      })
      const of = (heading: string) => section(kept, heading)?.rows.map(row => row.label)
      expect(of('Emisor')).toContain('Código de establecimiento')
      expect(of('Receptor')).toEqual(
        expect.arrayContaining(['Nombre comercial', 'Actividad económica', 'Teléfono'])
      )
    })

    // A whole row of each sales table, with a different amount under each heading
    it.each([
      ['01', invoice, 0],
      ['05', creditNote, 1]
    ] as const)(
      'puts each value of an item under its own heading, type %s',
      (_type, make, shift) => {
        const doc = make()
        const [first] = doc.payload['cuerpoDocumento'] as Record<string, unknown>[]
        const table = representDocument({
          ...doc,
          payload: {
            ...doc.payload,
            cuerpoDocumento: [
              {
                ...first,
                numItem: 1,
                numeroDocumento: 'REL-1',
                cantidad: 3,
                uniMedida: 59,
                codigo: null,
                descripcion: 'Gorra',
                precioUni: 9.5,
                montoDescu: 0.25,
                ventaNoSuj: 1,
                ventaExenta: 2,
                ventaGravada: 3,
                noGravado: 0
              }
            ]
          }
        })?.table
        expect(table?.columns).toEqual([
          'N°',
          ...(shift === 1 ? ['N° Documento relacionado'] : []),
          'Cantidad',
          'Unidad de Medida',
          'Descripción',
          'Precio Unitario',
          'Descuento por ítem',
          'Ventas No Sujetas',
          'Ventas Exentas',
          'Ventas Gravadas'
        ])
        expect(table?.rows).toEqual([
          [
            '1',
            ...(shift === 1 ? ['REL-1'] : []),
            '3',
            'Unidad',
            'Gorra',
            '9.50',
            '0.25',
            '1.00',
            '2.00',
            '3.00'
          ]
        ])
        expect(table?.numericColumns).toEqual([0, ...[1, 4, 5, 6, 7, 8].map(at => at + shift)])
        expect(table?.wideColumn).toBe(3 + shift)
      }
    )

    it('shows the condition of the operation with a dash when the document says none', () => {
      const summary = invoice().payload['resumen'] as Record<string, unknown>
      const rep = representDocument(
        withPayload({ resumen: { ...summary, condicionOperacion: null } })
      )
      expect(valuesOf(rep, 'Condición de la operación')).toBeUndefined()
      expect(rep?.footnotes).toContainEqual({ label: 'Condición de la operación', value: '-' })
    })
  })

  it('has none for a type it does not draw or a payload that is not a document', () => {
    expect(representDocument({ ...invoice(), documentType: '04' })).toBeNull()
    expect(representDocument({ ...invoice(), payload: {} })).toBeNull()
  })

  // The fields the Normativa v2.0 (Anexo II, column "Representación Gráfica") marks A for each type, by the names the representation uses.
  // A field marked A that the document has is always shown: omitting one is a fine.
  const COMMON_A = [
    'Versión',
    'Tipo de Documento',
    'Código de Generación',
    'Número de Control',
    'Sello de Recepción',
    'Modelo de Facturación',
    'Tipo de Transmisión',
    'Fecha de Generación',
    'Hora de Generación',
    'Nombre (Emisor)',
    'NIT',
    'Departamento',
    'Municipio',
    'Dirección Distrito (Emisor)',
    'Complemento',
    'Teléfono',
    'Correo electrónico',
    'Total de operaciones no sujetas',
    'Total de operaciones exentas',
    'Total de operaciones gravadas',
    'Suma de operaciones',
    'Monto total de la operación',
    'Total a pagar',
    'Condición de la operación'
  ]
  const ITEM_A = [
    'N°',
    'Cantidad',
    'Unidad de Medida',
    'Descripción',
    'Precio Unitario',
    'Descuento por ítem',
    'Ventas No Sujetas',
    'Ventas Exentas',
    'Ventas Gravadas'
  ]
  it.each([
    ['01', invoice, [...COMMON_A], ['Sub total']],
    [
      '03',
      taxCredit,
      [
        ...COMMON_A,
        'Nombre (Receptor)',
        'Dirección Distrito (Receptor)',
        'NRC',
        'Actividad económica'
      ],
      ['Sub total']
    ],
    [
      '05',
      creditNote,
      [
        ...COMMON_A,
        'Nombre (Receptor)',
        'Dirección Distrito (Receptor)',
        'NRC',
        'Actividad económica',
        'Tipo de documento de identificación',
        'Número de documento de identificación (Receptor)',
        'Tipo de documento relacionado',
        'Número de documento relacionado',
        'Fecha de generación del documento relacionado'
      ],
      []
    ]
  ] as const)('shows every field marked A for type %s', (_type, make, fields, summary) => {
    const rep = representDocument(make())
    const shown = [
      ...(rep?.sections.flatMap(section => section.rows.map(row => row.label)) ?? []),
      ...(rep?.totals.map(row => row.label) ?? []),
      ...(rep?.footnotes.map(row => row.label) ?? [])
    ]
    for (const field of [...fields, ...summary]) expect(shown).toContain(field)
    for (const column of ITEM_A) expect(rep?.table?.columns).toContain(column)
  })

  it('does not show the optional fields (C) nor those of the law (B) that are zero', () => {
    const labels = (representDocument(invoice())?.totals.map(row => row.label) ?? []).join('|')
    expect(labels).not.toContain('IVA 13%')
    expect(labels).not.toContain('IVA Retenido')
    expect(labels).not.toContain('Descuento global')
  })

  it('shows the district by the code the document carries, and not in the receiver of an invoice', () => {
    const rep = representDocument(invoice())
    expect(valueOf(rep, 'Dirección Distrito (Emisor)')).toBe('01')
    expect(valueOf(rep, 'Dirección Distrito (Receptor)')).toBeUndefined()
    expect(valueOf(representDocument(taxCredit()), 'Dirección Distrito (Receptor)')).toBe('02')
  })

  it('names the summary and the columns as the Anexo does', () => {
    const rep = representDocument(creditNote())
    expect(rep?.table?.columns).toContain('Unidad de Medida')
    const labels = [...(rep?.totals ?? [])].map(row => row.label)
    expect(labels).toEqual(
      expect.arrayContaining(['Total de operaciones gravadas', 'Suma de operaciones'])
    )
    // The VAT of a note of a tax credit document is its tribute; "Total IVA 13%" is of the law (B) and zero in it, so it is not drawn
    expect(labels).toContain('Impuesto al Valor Agregado 13%')
    expect(labels).not.toContain('Total IVA 13%')
  })

  it('draws a debit note like a credit note: the same fields and its related document', () => {
    const debit = kept(
      acceptedDocument({
        kind: FiscalDocumentKind.DEBIT_NOTE,
        credited: credited(),
        receiver: BUSINESS,
        lines: [
          line({
            description: 'Gorra',
            quantity: 1,
            unitPriceCents: 333,
            totalCents: 333,
            taxCents: 38
          })
        ],
        shippingCents: 0,
        shippingTaxCents: 0,
        totalCents: 333,
        taxCents: 38,
        payments: []
      })
    )
    const rep = representDocument(debit)
    expect(rep?.title).toBe(SvRepresentation.TITLES['06'])
    expect(rep?.table?.columns).toContain('N° Documento relacionado')
    const related = rep?.sections.find(section => section.heading === 'Documentos relacionados')
    expect(related?.rows.map(row => row.label)).toEqual([
      'Tipo de documento relacionado',
      'Número de documento relacionado',
      'Fecha de generación del documento relacionado'
    ])
    expect(valueOf(rep, 'Total a pagar')).toBeDefined()
  })

  it('the bounds of the picture hold a document with the most items the provider builds', () => {
    expect(FiscalLimits.REPRESENTATION_MAX_TABLE_ROWS).toBeGreaterThan(SvLimits.ITEMS_MAX)
    const lines = Array.from({ length: SvLimits.ITEMS_MAX }, () =>
      line({
        description: 'Clavo',
        quantity: 1,
        unitPriceCents: 113,
        totalCents: 113,
        taxCents: 13
      })
    )
    const big = kept(
      acceptedDocument({
        lines,
        shippingCents: 0,
        shippingTaxCents: 0,
        totalCents: 113 * SvLimits.ITEMS_MAX,
        taxCents: 13 * SvLimits.ITEMS_MAX
      })
    )
    const rep = representDocument(big)
    expect(rep?.table?.rows).toHaveLength(SvLimits.ITEMS_MAX)
    const other =
      (rep?.sections.reduce((sum, section) => sum + section.rows.length, 0) ?? 0) +
      (rep?.totals.length ?? 0) +
      (rep?.footnotes.length ?? 0)
    expect(other).toBeLessThan(FiscalLimits.REPRESENTATION_MAX_OTHER_ROWS)
  })
})

// The invoice of an excluded subject (14): the layout of the Anexo II (FSEE) and the official model of the Manual Funcional (p.13)
describe('the representation of the invoice of an excluded subject (14)', () => {
  const excluded = (over: Parameters<typeof purchase>[0] = {}): StoredFiscalDocument =>
    kept(acceptedDocument(purchase(over)))

  it('draws the seller as the receiver with the address, the document by the word of its catalog and no phone', () => {
    const seller = { ...SELLER, email: 'vendedor@example.test', phone: '+50370001111' }
    const rep = representDocument(excluded({ receiver: seller }))
    expect(rep?.title).toBe(SvRepresentation.TITLES['14'])
    expect(rep?.sections.map(section => section.heading)).toEqual([
      'Identificación',
      'Emisor',
      'Receptor (Sujeto excluido)'
    ])
    const receiver = rep?.sections.find(section => section.heading.startsWith('Receptor'))
    // The seller is a DUI in the code of the purchase (F-07 `2`); the DTE and its picture carry the word of CAT-022 `13`
    const word = IDENTITY_DOCUMENTS.find(row => row.code === SvIdentityDocuments.NATIONAL_ID)?.name
    expect(word).toBeDefined()
    expect(receiver?.rows).toEqual(
      expect.arrayContaining([
        { label: 'Nombre (Receptor)', value: SELLER.name },
        { label: 'Tipo de documento de identificación', value: word },
        { label: 'Complemento', value: 'Calle 5, casa 3' },
        { label: 'Correo electrónico', value: 'vendedor@example.test' }
      ])
    )
    expect(receiver?.rows.map(row => row.label)).toEqual(
      expect.arrayContaining(['Departamento', 'Municipio', 'Dirección Distrito (Receptor)'])
    )
    // The phone of the seller is not drawn (C): no row of the picture carries it (the file of the document, the signed one, does)
    expect(receiver?.rows.some(row => row.label === 'Teléfono')).toBe(false)
    const stored = (rep?.file?.content['receptor'] as { telefono: string | null }).telefono
    expect(stored).toBeTruthy()
    expect(JSON.stringify({ ...rep, file: null })).not.toContain(stored as string)
  })

  it('draws the body of purchases and the summary of the official model, the withholding even when it is 0.00', () => {
    const rep = representDocument(excluded())
    expect(rep?.table?.columns).toEqual([
      'N°',
      'Cantidad',
      'Unidad de Medida',
      'Código',
      'Descripción',
      'Precio Unitario',
      'Descuento por ítem',
      'Compras'
    ])
    expect(rep?.table?.columns[rep.table.wideColumn]).toBe('Descripción')
    expect(rep?.table?.numericColumns).toEqual([0, 1, 5, 6, 7])
    expect(rep?.table?.rows).toEqual([
      ['1', '3', 'Unidad', SvRepresentation.EMPTY, 'Café en grano', '12.50', '0.00', '37.50']
    ])
    expect(rep?.totals.map(row => row.label)).toEqual([
      'Total de Operaciones',
      'Descuento global al total de operaciones',
      'Sub-Total',
      'Retención Renta',
      'Total a pagar'
    ])
    expect(valueOf(rep, 'Retención Renta')).toBe('0.00')
    expect(valueOf(rep, 'Total a pagar')).toBe('37.50')
  })

  it('subtracts the income tax withheld from the total to pay and relates no document', () => {
    const rep = representDocument(
      excluded({
        withheldIncomeTaxCents: 375,
        payments: [{ method: PaymentMethod.CASH, amountCents: 3375, reference: null }]
      })
    )
    expect(valueOf(rep, 'Total de Operaciones')).toBe('37.50')
    expect(valueOf(rep, 'Sub-Total')).toBe('37.50')
    expect(valueOf(rep, 'Retención Renta')).toBe('3.75')
    expect(valueOf(rep, 'Total a pagar')).toBe('33.75')
    expect(rep?.sections.some(section => section.heading === 'Documentos relacionados')).toBe(false)
  })

  it('has the file of the document, the seal, the test notice and the consultation code like the other types', () => {
    const rep = representDocument(excluded())
    expect(valueOf(rep, 'Sello de Recepción')).toBe(SEAL)
    expect(rep?.file?.content).toMatchObject({ selloRecibido: SEAL, firmaElectronica: JWS })
    expect(rep?.file?.filename).toBe(`${rep?.name}.json`)
    expect(rep?.qrUrl).toContain(`codGen=${rep?.name}`)
    // The sandbox environment of the fixture: the same notice as every other type
    expect(rep?.notices).toEqual([SvRepresentation.TEST_NOTICE])
  })

  it('shows the code of an item when the document has one', () => {
    const doc = excluded()
    const body = (doc.payload['cuerpoDocumento'] as Record<string, unknown>[]).map(item => ({
      ...item,
      codigo: 'CAF-01'
    }))
    const rep = representDocument({ ...doc, payload: { ...doc.payload, cuerpoDocumento: body } })
    expect(rep?.table?.rows[0]?.[3]).toBe('CAF-01')
  })

  it('is the same bytes every time it is drawn', () => {
    expect(JSON.stringify(representDocument(excluded()))).toBe(
      JSON.stringify(representDocument(excluded()))
    )
  })
})
