import { Inject, Injectable } from '@nestjs/common'

import { FiscalContingencyLimits, FiscalPendingDocumentType } from '@platform/core/domain'
import {
  FISCAL_PURCHASE_FIELDS,
  type FiscalDocumentProvider,
  type FiscalProviderManifest
} from '@platform/fiscal/sdk'

export const FISCAL_PROVIDERS = Symbol('FISCAL_PROVIDERS')

// The providers this deployment has, by the id each one owns. Core asks the registry for the id the issuer row names and never
// names one itself.
@Injectable()
export class FiscalProviderRegistry {
  private readonly byId: Map<string, FiscalDocumentProvider>

  constructor(@Inject(FISCAL_PROVIDERS) providers: readonly FiscalDocumentProvider[]) {
    const byId = new Map<string, FiscalDocumentProvider>()
    for (const provider of providers) {
      if (provider.id === '' || provider.id !== provider.id.trim()) {
        throw new Error('a fiscal provider has an empty id, or one with spaces around it')
      }
      const types = provider.manifest.documentTypes.map(type => type.id)
      // A type id is the provider's own, but it is never empty, never repeated and never the placeholder core keeps until a document is built
      if (
        new Set(types).size !== types.length ||
        types.some(type => type.trim() === '' || type === FiscalPendingDocumentType)
      ) {
        throw new Error(`the document types of the fiscal provider ${provider.id} are not valid`)
      }
      // A type is at most one of the notes of a document (a credit note, a debit note, a remission note) or a purchase: the manifest says what
      // `build` picks for each kind, and a type that is two of them would be picked for both
      if (
        provider.manifest.documentTypes.some(
          type =>
            [type.creditNote, type.debitNote, type.remissionNote, type.purchase].filter(
              flag => flag === true
            ).length > 1
        )
      ) {
        throw new Error(
          `a document type of the fiscal provider ${provider.id} is more than one of a credit note, a debit note, a remission note and a purchase`
        )
      }
      // A provider that numbers by document type is asked for the type before `build`: one that cannot answer would never be numbered
      if (
        provider.manifest.sequence?.perDocumentType === true &&
        provider.resolveDocumentType === undefined
      ) {
        throw new Error(
          `the fiscal provider ${provider.id} numbers by document type and has no resolveDocumentType`
        )
      }
      // A series by establishment or by point of sale needs that code from the issuer: the manifest must say so (the settings screen reads
      // `requiredIssuerFields`), and a document of an issuer that still lacks it is refused when it is numbered (`correlativeOf`)
      const sequence = provider.manifest.sequence
      const required = provider.manifest.requiredIssuerFields
      if (
        (sequence?.perEstablishment === true && !required.includes('establishmentCode')) ||
        (sequence?.perPointOfSale === true && !required.includes('pointOfSaleCode'))
      ) {
        throw new Error(
          `the fiscal provider ${provider.id} numbers by establishment or point of sale and does not require that code of the issuer`
        )
      }
      // A provider that declares a contingency mode must report it, and its numbers must make sense (a window and a size of event)
      const mode = provider.manifest.contingencyMode
      if (
        mode !== undefined &&
        (provider.reportContingency === undefined ||
          provider.deferDocument === undefined ||
          mode.reasons.length === 0 ||
          !mode.reasons.includes(mode.authorityDownReason) ||
          !(mode.transmitWithinHours > 0) ||
          // The retries of a released document cover this many hours at most
          mode.transmitWithinHours > FiscalContingencyLimits.RELEASED_RETRY_HOURS ||
          (mode.reportWithinHours !== undefined &&
            !(Number.isFinite(mode.reportWithinHours) && mode.reportWithinHours > 0)) ||
          (mode.technicalReportAfterDays !== undefined &&
            !(
              Number.isFinite(mode.technicalReportAfterDays) && mode.technicalReportAfterDays > 0
            )) ||
          !Number.isInteger(mode.maxDocumentsPerEvent) ||
          mode.maxDocumentsPerEvent < 1 ||
          // Lots (D16): the provider can send and ask about them, the sizes are whole numbers, and the lots the authority takes hold the
          // most documents one event lists (otherwise a contingency could keep documents that no lot could carry)
          (mode.batch !== undefined &&
            (provider.submitBatch === undefined ||
              provider.consultBatch === undefined ||
              !Number.isInteger(mode.batch.maxDocumentsPerBatch) ||
              mode.batch.maxDocumentsPerBatch < 1 ||
              !Number.isInteger(mode.batch.maxBatchesPerContingency) ||
              mode.batch.maxBatchesPerContingency < 1 ||
              Math.ceil(mode.maxDocumentsPerEvent / mode.batch.maxDocumentsPerBatch) >
                mode.batch.maxBatchesPerContingency)))
      ) {
        throw new Error(`the contingency mode of the fiscal provider ${provider.id} is not valid`)
      }
      // A provider that declares a return event can build and send it, names it apart from its documents and says which of them it takes
      const returns = provider.manifest.returnEvent
      const documentTypes = provider.manifest.documentTypes.map(type => type.id)
      if (
        returns !== undefined &&
        (provider.buildReturn === undefined ||
          provider.submitReturn === undefined ||
          returns.eventType.trim() === '' ||
          documentTypes.includes(returns.eventType) ||
          returns.originalTypes.length === 0 ||
          !returns.originalTypes.every(type => documentTypes.includes(type)))
      ) {
        throw new Error(`the return event of the fiscal provider ${provider.id} is not valid`)
      }
      // A catalog is a list of distinct, non-empty codes with words, and everything that names one names one the manifest has
      const catalogs = provider.manifest.catalogs ?? {}
      for (const [name, options] of Object.entries(catalogs)) {
        const codes = options.map(option => option.code)
        if (
          name.trim() === '' ||
          // A list with nothing to choose from would leave a required field that cannot be filled
          options.length === 0 ||
          new Set(codes.map(code => code.trim())).size !== codes.length ||
          options.some(option => option.code.trim() === '' || option.label.trim() === '')
        ) {
          throw new Error(`the catalog ${name} of the fiscal provider ${provider.id} is not valid`)
        }
      }
      // A coded field of a purchase the manifest names must be one of the SDK's: a misspelled one would be ignored by every screen in silence
      const purchaseFields: readonly string[] = FISCAL_PURCHASE_FIELDS
      if (
        Object.keys(provider.manifest.purchaseFieldCatalogs ?? {}).some(
          field => !purchaseFields.includes(field)
        )
      ) {
        throw new Error(
          `the fiscal provider ${provider.id} names a purchase field that does not exist`
        )
      }
      const referenced = [
        ...Object.values(provider.manifest.issuerFieldCatalogs ?? {}),
        ...Object.values(provider.manifest.purchaseFieldCatalogs ?? {}),
        ...(provider.manifest.voidInputs?.identityCatalog === undefined
          ? []
          : [provider.manifest.voidInputs.identityCatalog])
      ]
      // Own names only: a name that is a property of every object (`constructor`) is not a catalog
      if (referenced.some(name => !Object.hasOwn(catalogs, name))) {
        throw new Error(
          `the fiscal provider ${provider.id} names a catalog its manifest does not have`
        )
      }
      // A second provider under the same id would take the documents of the first one's issuer
      if (byId.has(provider.id)) throw new Error(`two fiscal providers share the id ${provider.id}`)
      byId.set(provider.id, provider)
    }
    this.byId = byId
  }

  find(id: string): FiscalDocumentProvider | undefined {
    return this.byId.get(id)
  }

  // The providers that draw the invalidation of a document: the only ones that owe its receiver files for it
  idsDrawingInvalidations(): string[] {
    return [...this.byId.values()]
      .filter(provider => provider.representVoid !== undefined)
      .map(provider => provider.id)
  }

  list(): {
    id: string
    countryCode: string
    manifest: FiscalProviderManifest
    contingency: string | null
    annexes: { id: string; purchases: boolean }[]
  }[] {
    return [...this.byId.values()].map(provider => ({
      id: provider.id,
      countryCode: provider.countryCode,
      manifest: provider.manifest,
      contingency: provider.contingency?.description ?? null,
      // The annexes of the periodic return it makes, so the screen that takes them out offers exactly these (and knows no country)
      annexes: (provider.annexes?.ids ?? []).map(id => ({
        id,
        purchases: provider.annexes?.purchaseIds?.includes(id) === true
      }))
    }))
  }
}
