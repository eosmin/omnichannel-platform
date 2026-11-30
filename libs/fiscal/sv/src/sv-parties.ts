import type {
  FiscalIssuerInput,
  FiscalReceiver,
  FiscalReceiverField,
  FiscalReceiverProblem
} from '@platform/fiscal/sdk'

import {
  activityName,
  isDepartment,
  isDistrict,
  isIdentityDocument,
  isMunicipality
} from './sv-catalog'
import {
  SvAddressKeys,
  SvCodePatterns,
  SvIdentityDocuments,
  SvSellerIdentityKinds,
  SvLimits,
  SvProblemCodes
} from './sv-constants'
import { isValidSvNationalId, SvTaxIdShapes } from './sv-tax-id'

// The issuer and the receiver of a document, read the way the authority writes them. Pure: no value is ever echoed in a problem, only the
// field and a code.

// A value with nothing in it
export const lacks = (value: string | null | undefined): boolean =>
  value === null || value === undefined || value.trim() === ''

export const digitsOf = (text: string | null | undefined): string => (text ?? '').replace(/\D/g, '')

export interface SvAddress {
  readonly departamento: string
  readonly municipio: string
  readonly distrito: string
  readonly complemento: string
}

// The address of core (a record of text) as the four parts of the authority, or null when any part is missing or not in the catalogs
export function addressOf(
  address: Readonly<Record<string, unknown>> | null | undefined
): SvAddress | null {
  if (address === null || address === undefined) return null
  const part = (key: string): string => {
    const value = address[key]
    return typeof value === 'string' ? value.trim() : ''
  }
  const departamento = part(SvAddressKeys.DEPARTMENT)
  const municipio = part(SvAddressKeys.MUNICIPALITY)
  const distrito = part(SvAddressKeys.DISTRICT)
  const complemento = part(SvAddressKeys.COMPLEMENT)
  if (
    !isDepartment(departamento) ||
    !isMunicipality(departamento, municipio) ||
    !isDistrict(distrito) ||
    complemento === '' ||
    complemento.length > SvLimits.COMPLEMENT_MAX
  ) {
    return null
  }
  return { departamento, municipio, distrito, complemento }
}

const isDigitsDocument = (type: string): boolean =>
  type === SvIdentityDocuments.TAX_ID || type === SvIdentityDocuments.NATIONAL_ID

// The tax id of a receiver as the authority wants it: digits only, 14 (a tax number) or 9 (a national id) of them. Another kind of
// document (a passport, a residence card) is kept as written, up to 20 characters.
export function identityOf(
  taxId: string | null,
  documentType: string | null | undefined
): { type: string; number: string } | null {
  if (taxId === null || taxId.trim() === '') return null
  const kind = documentType ?? null
  const digits = digitsOf(taxId)
  if (
    kind === null ||
    kind === SvIdentityDocuments.TAX_ID ||
    kind === SvIdentityDocuments.NATIONAL_ID
  ) {
    if (
      kind === SvIdentityDocuments.NATIONAL_ID
        ? digits.length !== 9
        : !SvCodePatterns.TAX_ID.test(digits)
    )
      return null
    // No kind said: nine digits are a national id, fourteen a tax number
    return {
      type:
        kind ??
        (digits.length === 9 ? SvIdentityDocuments.NATIONAL_ID : SvIdentityDocuments.TAX_ID),
      number: digits
    }
  }
  const raw = taxId.trim()
  return raw.length > SvLimits.OTHER_DOCUMENT_MAX ? null : { type: kind, number: raw }
}

export const validEmail = (email: string): boolean =>
  email.length >= SvLimits.EMAIL_MIN &&
  email.length <= SvLimits.EMAIL_MAX &&
  /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)
export const validPhone = (phone: string): boolean =>
  phone.length >= SvLimits.PHONE_MIN && phone.length <= SvLimits.PHONE_MAX

// What is wrong in the data a person typed about a receiver: only what is present is checked (what a document type needs is `missing`)
export function receiverProblems(receiver: FiscalReceiver): FiscalReceiverProblem[] {
  const problems: FiscalReceiverProblem[] = []
  const add = (field: FiscalReceiverField, code: string): void => {
    problems.push({ field, code })
  }
  const kind = receiver.documentType ?? null
  if (kind !== null && !isIdentityDocument(kind))
    add('documentType', SvProblemCodes.DOCUMENT_TYPE_UNKNOWN)
  if (receiver.taxId !== null && receiver.taxId.trim() !== '') {
    const identity = identityOf(receiver.taxId, kind)
    // The check digit of a national id is held when a person writes one (FIN-212); `identityOf`, which builds a document from data
    // already saved, does not hold it, so a receiver saved before the rule can still be issued to
    if (
      identity === null ||
      (isDigitsDocument(identity.type) &&
        identity.number.length === SvTaxIdShapes.NATIONAL_ID_DIGITS &&
        !isValidSvNationalId(identity.number))
    ) {
      add('taxId', SvProblemCodes.TAX_ID_INVALID)
    }
  }
  if (receiver.registrationId !== null && receiver.registrationId.trim() !== '') {
    if (!SvCodePatterns.REGISTRATION.test(digitsOf(receiver.registrationId)))
      add('registrationId', SvProblemCodes.REGISTRATION_INVALID)
  }
  if (
    receiver.economicActivity !== null &&
    receiver.economicActivity !== undefined &&
    receiver.economicActivity.trim() !== ''
  ) {
    if (activityName(receiver.economicActivity.trim()) === null)
      add('economicActivity', SvProblemCodes.ACTIVITY_UNKNOWN)
  }
  if (
    receiver.address !== null &&
    Object.keys(receiver.address).length > 0 &&
    addressOf(receiver.address) === null
  ) {
    add('address', SvProblemCodes.ADDRESS_INVALID)
  }
  if (receiver.email !== null && receiver.email.trim() !== '' && !validEmail(receiver.email.trim()))
    add('email', SvProblemCodes.EMAIL_INVALID)
  if (receiver.phone !== null && receiver.phone.trim() !== '' && !validPhone(receiver.phone.trim()))
    add('phone', SvProblemCodes.PHONE_INVALID)
  if (receiver.name !== null && receiver.name.trim().length > SvLimits.NAME_MAX)
    add('name', SvProblemCodes.NAME_INVALID)
  return problems
}

// The fields a tax credit document (and the credit note of one) cannot be made without, that this receiver lacks or has wrong
export function missingForBusiness(receiver: FiscalReceiver): FiscalReceiverField[] {
  const missing: FiscalReceiverField[] = []
  const wrong = new Set(receiverProblems(receiver).map(problem => problem.field))
  if (lacks(receiver.name) || wrong.has('name')) missing.push('name')
  // A taxpayer is identified by a tax number (or a national id): the slot of a tax credit document takes digits, not a passport
  const identity = identityOf(receiver.taxId, receiver.documentType)
  if (
    identity === null ||
    (identity.type !== SvIdentityDocuments.TAX_ID &&
      identity.type !== SvIdentityDocuments.NATIONAL_ID)
  ) {
    missing.push('taxId')
  }
  if (!SvCodePatterns.REGISTRATION.test(digitsOf(receiver.registrationId)))
    missing.push('registrationId')
  if (lacks(receiver.economicActivity) || wrong.has('economicActivity'))
    missing.push('economicActivity')
  if (receiver.address === null || addressOf(receiver.address) === null) missing.push('address')
  return missing
}

// The kind of document of a seller as the DTE carries it (CAT-022). The purchase keeps the code of the annex 5 of the F-07 (1 NIT, 2 DUI, 3 other
// document), which is translated; a code of CAT-022 itself (what the generic editor of the receiver of a queued document offers when a person
// repairs it) is taken as it is, since the two lists never share a code (the annex has no zero in front, the catalog has two characters). Any
// other code is null: it is never guessed, because a seller read as the wrong kind is a wrong document
export function sellerIdentityKindOf(code: string | null | undefined): string | null {
  if (code === null || code === undefined) return null
  if (Object.hasOwn(SvSellerIdentityKinds, code)) return SvSellerIdentityKinds[code] ?? null
  return isIdentityDocument(code) ? code : null
}

// The identity document of the seller of an invoice of an excluded subject: the code of the purchase is translated here, at the border of the
// provider, and the number is read by the rules of the kind (14 or 9 digits, or what a person wrote for another document)
export function sellerIdentityOf(
  receiver: FiscalReceiver
): { type: string; number: string } | null {
  const kind = sellerIdentityKindOf(receiver.documentType)
  return kind === null ? null : identityOf(receiver.taxId, kind)
}

// The fields the invoice of an excluded subject cannot be made without, that this seller lacks or has wrong. The seller is no taxpayer:
// no registration number and no activity are asked, and the identity document is one of the annex 5 (NIT, DUI, other) or any the catalog of the
// authority knows (a passport, a residence card), so a person without a tax number can be bought from.
export function missingForExcludedSubject(receiver: FiscalReceiver): FiscalReceiverField[] {
  const missing: FiscalReceiverField[] = []
  const wrong = new Set(receiverProblems(receiver).map(problem => problem.field))
  if (lacks(receiver.name) || wrong.has('name')) missing.push('name')
  // The kind first, so the person is told to fix the field that is wrong: a kind the annex and the catalog lack, or none, is `documentType`
  if (sellerIdentityKindOf(receiver.documentType) === null) missing.push('documentType')
  else if (sellerIdentityOf(receiver) === null) missing.push('taxId')
  if (receiver.address === null || addressOf(receiver.address) === null) missing.push('address')
  return missing
}

// Whether the issuer holds everything a document is made from; the codes are the fields of the issuer
export function issuerProblems(issuer: FiscalIssuerInput): string[] {
  const problems: string[] = []
  if (issuer.legalName.trim() === '' || issuer.legalName.length > SvLimits.NAME_MAX)
    problems.push('legalName')
  if (!SvCodePatterns.TAX_ID.test(digitsOf(issuer.taxId))) problems.push('taxId')
  if (!SvCodePatterns.REGISTRATION.test(digitsOf(issuer.registrationId)))
    problems.push('registrationId')
  if (issuer.activityCode === null || activityName(issuer.activityCode.trim()) === null)
    problems.push('activityCode')
  if (addressOf(issuer.address) === null) problems.push('address')
  if (
    issuer.establishmentCode === null ||
    !SvCodePatterns.ESTABLISHMENT.test(issuer.establishmentCode.trim())
  ) {
    problems.push('establishmentCode')
  }
  if (
    issuer.pointOfSaleCode === null ||
    !SvCodePatterns.POINT_OF_SALE.test(issuer.pointOfSaleCode.trim())
  ) {
    problems.push('pointOfSaleCode')
  }
  if (issuer.phone === null || !validPhone(issuer.phone.trim())) problems.push('phone')
  if (issuer.email === null || !validEmail(issuer.email.trim())) problems.push('email')
  return problems
}

// The fields a remission note cannot be made without, that this receiver lacks or has wrong: the person the goods are sent to, with the
// identity document of any kind (a taxpayer's tax number, a national id, a passport, a residence card) and the address the schema asks for;
// no registration number (the schema takes it as null) and no economic activity (a final consumer has none: the note says "other" for them,
// and an activity that is written but is not in the catalog is still refused). Unlike the one of a tax credit document it needs no taxpayer.
export function missingForRemission(receiver: FiscalReceiver): FiscalReceiverField[] {
  const missing: FiscalReceiverField[] = []
  const wrong = new Set(receiverProblems(receiver).map(problem => problem.field))
  if (lacks(receiver.name) || wrong.has('name')) missing.push('name')
  if (identityOf(receiver.taxId, receiver.documentType) === null || wrong.has('taxId'))
    missing.push('taxId')
  if (wrong.has('economicActivity')) missing.push('economicActivity')
  if (receiver.address === null || addressOf(receiver.address) === null) missing.push('address')
  return missing
}
