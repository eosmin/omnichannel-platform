import {
  FiscalDocumentKind,
  FiscalEnvironment,
  FiscalOperationCondition,
  FiscalSubmitOutcome,
  FiscalVoidConsultState,
  PaymentMethod,
  TaxTreatment
} from '@platform/core/domain'
import type {
  FiscalBuildInput,
  FiscalCreditedDocument,
  FiscalDocumentProvider,
  FiscalIssuerInput,
  FiscalReceiver,
  FiscalVoidDetails,
  ProviderContext,
  SubmitResult
} from '@platform/fiscal/sdk'

// The contract every provider of fiscal documents passes (TDD_18 §8.1): the simulator today, the real provider of a country when the
// owner and the accountant bring its credentials. A provider that passes it can replace another with no change outside its package.
// What a given provider answers for a receiver is its own business, so the triggers (a receiver that makes it refuse, one that makes
// the authority unavailable, one whose answer is lost) are given by whoever runs the suite.
// A receiver of the suite: a name and a tax id, and anything else of the receiver a provider asks for (a registration number makes a taxpayer)
export type ContractReceiver = {
  name: string | null
  taxId: string | null
} & Partial<FiscalReceiver>

export interface FiscalContractFixtures {
  issuer: FiscalIssuerInput
  credentials: Record<string, unknown>
  // The credit note of a provider that credits only some documents (and for some receivers): the receiver, the document it cancels, and a text
  // the built note must hold (the code of that document). Without it the suite credits an unknown document for the `plain` receiver.
  creditNote?: { receiver: ContractReceiver; credited: FiscalCreditedDocument; marker: string }
  // A provider that cannot invalidate yet says so, and the suite skips the voiding it cannot do
  voidImplemented?: boolean
  // What a provider whose authority asks for more than a reason is given when the suite invalidates (the kind, the people)
  voidDetails?: FiscalVoidDetails
  // Strings that must never appear in anything a provider returns (a credential value, a key)
  secrets: readonly string[]
  // Receivers: `plain` is accepted; the others are optional
  receivers: {
    plain: ContractReceiver
    // What a sandbox of the provider answers by: a receiver it refuses, one whose authority is down on the first attempt, one whose answer
    // is lost after the document was received, and one that lacks what the type of its document needs. A provider with no way to
    // provoke one of them has not shown that it handles it, so none is optional.
    refused: ContractReceiver
    unavailable: ContractReceiver
    lostAnswer: ContractReceiver
    incomplete: ContractReceiver
  }
}

const baseInput = (
  fixtures: FiscalContractFixtures,
  receiver: ContractReceiver,
  sequenceNumber: number
): FiscalBuildInput => ({
  kind: FiscalDocumentKind.SALE,
  credited: null,
  sequenceNumber,
  // Counted in the series the manifest names; the contract builds with the number of the organization, which is what a provider with no
  // series of its own writes
  correlative: sequenceNumber + 1000,
  documentUuid: `00000000-0000-4000-8000-${String(sequenceNumber).padStart(12, '0')}`,
  issuedAt: '2026-11-16T12:00:00.000Z',
  orderNumber: `ORD-${sequenceNumber}`,
  currency: 'USD',
  issuer: fixtures.issuer,
  receiver: { registrationId: null, address: null, email: null, phone: null, ...receiver },
  lines: [
    {
      description: 'Shirt (M)',
      quantity: 2,
      unitPriceCents: 1130,
      taxRateBps: 1300,
      taxCents: 260,
      totalCents: 2260,
      taxTreatment: TaxTreatment.TAXED
    }
  ],
  shippingCents: 565,
  shippingTaxCents: 65,
  discountCents: 0,
  totalCents: 2825,
  taxCents: 325,
  pricesIncludeTax: true,
  payments: [{ method: PaymentMethod.TRANSFER, amountCents: 2825, reference: 'T-1' }],
  condition: FiscalOperationCondition.IMMEDIATE
})

export function testFiscalProviderContract(
  makeProvider: () => FiscalDocumentProvider,
  fixtures: FiscalContractFixtures
): void {
  const contextOf = (key: string, attempt = 1): ProviderContext => ({
    issuer: fixtures.issuer,
    credentials: fixtures.credentials,
    idempotencyKey: key,
    attempt
  })
  // The answer of an accepted submission, or a failure that says what came instead
  const acceptedOf = (result: SubmitResult) => {
    if (result.outcome !== FiscalSubmitOutcome.ACCEPTED) {
      throw new Error(`expected an accepted answer, got ${result.outcome}`)
    }
    return result
  }
  const noSecrets = (value: unknown): void => {
    const text = JSON.stringify(value)
    for (const secret of fixtures.secrets) expect(text).not.toContain(secret)
  }

  describe('the manifest', () => {
    it('declares its own id, country, document types, issuer fields and credential names', () => {
      const provider = makeProvider()
      expect(provider.id).not.toBe('')
      expect(provider.countryCode).not.toBe('')
      expect(provider.manifest.documentTypes.length).toBeGreaterThan(0)
      expect(provider.manifest.environments.length).toBeGreaterThan(0)
      for (const environment of provider.manifest.environments) {
        expect(Object.values(FiscalEnvironment)).toContain(environment)
      }
      // The names of the credentials are declared, never their values
      for (const secret of fixtures.secrets) {
        expect(JSON.stringify(provider.manifest)).not.toContain(secret)
      }
    })
  })

  describe('the issuer', () => {
    it('accepts a complete issuer and names what is missing without echoing a value', async () => {
      const provider = makeProvider()
      const ok = await provider.validateIssuer(fixtures.issuer, {
        credentials: fixtures.credentials
      })
      expect(ok).toEqual({ ok: true, problems: [] })
      const empty = await provider.validateIssuer(
        { ...fixtures.issuer, legalName: '', taxId: '' },
        { credentials: {} }
      )
      expect(empty.ok).toBe(false)
      expect(empty.problems.length).toBeGreaterThan(0)
      noSecrets(empty)
    })
  })

  describe('the fiscal data of a customer', () => {
    it('is checked, when the provider checks it, without echoing a value: the plain receiver passes', () => {
      const provider = makeProvider()
      if (provider.validateReceiver === undefined) return
      const receiver = {
        registrationId: null,
        address: null,
        email: null,
        phone: null,
        ...fixtures.receivers.plain
      }
      expect(provider.validateReceiver(receiver)).toEqual([])
      const problems = provider.validateReceiver({ ...receiver, taxId: ' ZQ9 K7 \n', name: null })
      for (const problem of problems) {
        expect(typeof problem.code).toBe('string')
        expect(JSON.stringify(problem)).not.toContain('ZQ9')
      }
    })
  })

  describe('the number and the identifier a document carries', () => {
    it('are the ones core hands it: another correlative or another identifier builds another document', async () => {
      const provider = makeProvider()
      const input = baseInput(fixtures, fixtures.receivers.plain, 5)
      const first = await provider.build(input)
      const otherNumber = await provider.build({ ...input, correlative: input.correlative + 1 })
      expect(otherNumber.payload).not.toEqual(first.payload)
      const otherUuid = await provider.build({
        ...input,
        documentUuid: '11111111-1111-4111-8111-111111111111'
      })
      expect(otherUuid.payload).not.toEqual(first.payload)
    })
  })

  describe('the series of the correlative', () => {
    it('can say the type of a document before it builds it, and says what build says', async () => {
      const provider = makeProvider()
      const declared = provider.manifest.sequence
      const resolve = provider.resolveDocumentType?.bind(provider)
      if (declared?.perDocumentType === true) expect(resolve).toBeDefined()
      if (resolve === undefined) return
      for (const key of ['plain', 'incomplete'] as const) {
        const input = baseInput(fixtures, fixtures.receivers[key], 2)
        const built = await provider.build(input)
        expect(resolve({ kind: input.kind, receiver: input.receiver })).toBe(built.documentType)
      }
      const note = baseInput(fixtures, fixtures.receivers.plain, 3)
      const credit = {
        ...note,
        kind: FiscalDocumentKind.CREDIT_NOTE,
        credited: {
          documentType: 'any',
          externalNumber: 'EXT-1',
          issuedAt: '2026-11-15T12:00:00.000Z',
          providerData: null
        }
      }
      expect(resolve({ kind: credit.kind, receiver: credit.receiver })).toBe(
        (await provider.build(credit)).documentType
      )
    })

    it('answers the same for the same sale however often it is asked (it is pure)', () => {
      const resolve = makeProvider().resolveDocumentType?.bind(makeProvider())
      if (resolve === undefined) return
      const input = baseInput(fixtures, fixtures.receivers.plain, 4)
      const ask = () => resolve({ kind: input.kind, receiver: input.receiver })
      expect(ask()).toBe(ask())
    })
  })

  describe('building', () => {
    it('is pure: the same input builds the same document, of a type the manifest declares', async () => {
      const provider = makeProvider()
      const input = baseInput(fixtures, fixtures.receivers.plain, 1)
      const first = await provider.build(input)
      const second = await provider.build(input)
      expect(second).toEqual(first)
      expect(provider.manifest.documentTypes.map(type => type.id)).toContain(first.documentType)
      expect(first.missingReceiverFields).toEqual([])
      noSecrets(first)
    })

    it('builds the credit note of a sale with a type its manifest marks as a credit note, and names the document it cancels', async () => {
      const provider = makeProvider()
      const given = fixtures.creditNote
      const note = await provider.build({
        ...baseInput(fixtures, given?.receiver ?? fixtures.receivers.plain, 7),
        kind: FiscalDocumentKind.CREDIT_NOTE,
        credited: given?.credited ?? {
          documentType: 'any',
          externalNumber: 'EXT-1',
          issuedAt: '2026-11-15T12:00:00.000Z',
          providerData: null
        }
      })
      const declared = provider.manifest.documentTypes.find(type => type.id === note.documentType)
      expect(declared?.creditNote).toBe(true)
      expect(JSON.stringify(note.payload)).toContain(given?.marker ?? 'EXT-1')
      noSecrets(note)
      // The document of a sale is never a credit note
      const sale = await provider.build(baseInput(fixtures, fixtures.receivers.plain, 8))
      expect(
        provider.manifest.documentTypes.find(type => type.id === sale.documentType)?.creditNote
      ).not.toBe(true)
    })

    it('says what the receiver lacks instead of building a document that would be refused', async () => {
      const built = await makeProvider().build(
        baseInput(fixtures, fixtures.receivers.incomplete, 2)
      )
      expect(built.missingReceiverFields.length).toBeGreaterThan(0)
    })
  })

  describe('submitting', () => {
    it('accepts, keeps the answer in the shape of core, and a repeated key never makes a second document', async () => {
      const provider = makeProvider()
      const built = await provider.build(baseInput(fixtures, fixtures.receivers.plain, 3))
      const first = await provider.submit(built, contextOf('contract-accept'))
      expect(first.outcome).toBe(FiscalSubmitOutcome.ACCEPTED)
      const again = await provider.submit(built, contextOf('contract-accept', 2))
      expect(again.outcome).toBe(FiscalSubmitOutcome.ACCEPTED)
      // The type says an accepted answer has its number; the repeated key gives the same one
      expect(acceptedOf(again).externalNumber).toBe(acceptedOf(first).externalNumber)
      expect(acceptedOf(again).providerData).toEqual(acceptedOf(first).providerData)
      noSecrets(first)
    })

    it('refuses with a code that is not customer data', async () => {
      const provider = makeProvider()
      const built = await provider.build(baseInput(fixtures, fixtures.receivers.refused, 4))
      const result = await provider.submit(built, contextOf('contract-refuse'))
      expect(result.outcome).toBe(FiscalSubmitOutcome.REJECTED)
      if (result.outcome !== FiscalSubmitOutcome.REJECTED) return
      expect(result.reason).not.toContain(fixtures.receivers.refused.taxId ?? '\0')
      noSecrets(result)
    })

    it('answers UNAVAILABLE while the authority is down and accepts when it is back', async () => {
      const provider = makeProvider()
      const built = await provider.build(baseInput(fixtures, fixtures.receivers.unavailable, 5))
      const down = await provider.submit(built, contextOf('contract-down'))
      expect(down.outcome).toBe(FiscalSubmitOutcome.UNAVAILABLE)
      const back = await provider.submit(built, contextOf('contract-down', 2))
      expect(back.outcome).toBe(FiscalSubmitOutcome.ACCEPTED)
    })

    it('finds by consulting what it received when its answer was lost, and knows nothing it never got', async () => {
      const provider = makeProvider()
      const unknown = await provider.consult(
        await provider.build(baseInput(fixtures, fixtures.receivers.plain, 6)),
        contextOf('contract-never-sent')
      )
      expect(unknown.state).toBe('unknown')
      const built = await provider.build(baseInput(fixtures, fixtures.receivers.lostAnswer, 7))
      const lost = await provider.submit(built, contextOf('contract-lost'))
      expect(lost.outcome).toBe(FiscalSubmitOutcome.UNAVAILABLE)
      const found = await provider.consult(built, contextOf('contract-lost', 2))
      expect(found.state).toBe('accepted')
    })
  })

  // A provider that cannot void yet says so, and the suite checks that it fails instead of pretending: the flag must be removed (and the
  // block below must pass) the day it can
  if (fixtures.voidImplemented === false) {
    describe('voiding, not built yet', () => {
      it('refuses to void, and says it with an error', async () => {
        const provider = makeProvider()
        const built = await provider.build(baseInput(fixtures, fixtures.receivers.plain, 8))
        await expect(
          provider.void(
            {
              documentType: built.documentType,
              externalNumber: 'x',
              providerData: null,
              payload: built.payload
            },
            'wrong customer',
            contextOf('contract-void-unbuilt')
          )
        ).rejects.toBeDefined()
      })
    })
  }
  const voiding = fixtures.voidImplemented === false ? describe.skip : describe
  voiding('voiding', () => {
    it('voids an accepted document for a reason and refuses an empty reason', async () => {
      const provider = makeProvider()
      const built = await provider.build(baseInput(fixtures, fixtures.receivers.plain, 8))
      const accepted = await provider.submit(built, contextOf('contract-void'))
      const stored = {
        documentType: built.documentType,
        externalNumber: acceptedOf(accepted).externalNumber,
        providerData: acceptedOf(accepted).providerData ?? null,
        payload: built.payload
      }
      expect(
        (await provider.void(stored, '', contextOf('contract-void-op'), fixtures.voidDetails))
          .voided
      ).toBe(false)
      const voided = await provider.void(
        stored,
        'wrong customer',
        contextOf('contract-void-op'),
        fixtures.voidDetails
      )
      expect(voided.voided).toBe(true)
      noSecrets(voided)
    })

    // The consultation is optional: a provider that has it answers one of the known states, never says "voided" for a document it
    // has not been asked to void, and tells nothing secret
    it('answers a consultation of a void with a known state, when the provider has one', async () => {
      const provider = makeProvider()
      if (provider.consultVoid === undefined) return
      const built = await provider.build(baseInput(fixtures, fixtures.receivers.plain, 9))
      const accepted = acceptedOf(await provider.submit(built, contextOf('contract-void-consult')))
      const stored = {
        documentType: built.documentType,
        externalNumber: accepted.externalNumber,
        providerData: accepted.providerData ?? null,
        payload: built.payload
      }
      const before = await provider.consultVoid(stored, contextOf('contract-void-consult-op'))
      expect(Object.values(FiscalVoidConsultState)).toContain(before.state)
      expect(before.state).not.toBe(FiscalVoidConsultState.VOIDED)
      noSecrets(before)
      await provider.void(
        stored,
        'wrong customer',
        contextOf('contract-void-consult-op'),
        fixtures.voidDetails
      )
      const after = await provider.consultVoid(stored, contextOf('contract-void-consult-op', 2))
      expect(Object.values(FiscalVoidConsultState)).toContain(after.state)
      noSecrets(after)
    })
  })

  describe('the return event, when the provider declares one', () => {
    it('is built from an accepted document without sending, and accepted when sent, telling nothing secret', async () => {
      const provider = makeProvider()
      const declared = provider.manifest.returnEvent
      if (declared === undefined) {
        expect(typeof provider.buildReturn).toBe('undefined')
        expect(typeof provider.submitReturn).toBe('undefined')
        return
      }
      const input = baseInput(fixtures, fixtures.receivers.plain, 40)
      const built = await provider.build(input)
      expect(declared.originalTypes).toContain(built.documentType)
      const accepted = acceptedOf(await provider.submit(built, contextOf('contract-return-sale')))
      const event = {
        documentUuid: '00000000-0000-4000-8000-000000000041',
        issuedAt: '2026-11-16T13:00:00.000Z',
        issuer: fixtures.issuer,
        original: {
          documentType: built.documentType,
          externalNumber: accepted.externalNumber,
          providerData: accepted.providerData ?? null,
          payload: built.payload
        },
        lines: [{ line: 0, quantity: 1, quantityReturnedBefore: 0 }]
      }
      const made = await provider.buildReturn?.(event)
      if (made === undefined) throw new Error('a declared return event was not built')
      expect(made.documentType).toBe(declared.eventType)
      expect(await provider.buildReturn?.(event)).toEqual(made)
      noSecrets(made)
      // Never more units than the line has
      await expect(
        provider.buildReturn?.({
          ...event,
          lines: [{ line: 0, quantity: 2, quantityReturnedBefore: 1 }]
        })
      ).rejects.toThrow(/return/)
      // Nor a line twice, nor part of a unit
      const twice = { line: 0, quantity: 2, quantityReturnedBefore: 0 }
      await expect(provider.buildReturn?.({ ...event, lines: [twice, twice] })).rejects.toThrow(
        /return/
      )
      await expect(
        provider.buildReturn?.({ ...event, lines: [{ ...twice, quantity: 0.5 }] })
      ).rejects.toThrow(/return/)
      const sent = await provider.submitReturn?.(made, contextOf('contract-return'))
      if (sent === undefined) throw new Error('a declared return event was not sent')
      expect(acceptedOf(sent).externalNumber).not.toBe('')
      noSecrets(sent)
    })
  })
}
