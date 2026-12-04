import { FiscalEnvironment } from '@platform/core/domain'
import type { FiscalIssuerInput, FiscalReceiver, FiscalVoidParty } from '@platform/fiscal/sdk'

import { SvAddressKeys, SvCredentialKeys } from '../sv-constants'
import { missingForBusiness, receiverProblems } from '../sv-parties'

import type { SvConformanceTaxpayer } from './sv-conformance-plan'

// What the run against the real sandbox reads from the environment of the person who runs it, on their own machine. The names are listed here
// and nowhere else; a value is never printed, logged or put in a report (the run keeps the secret ones to check that none got out). The
// sandbox is the only environment this can build: production is not an option of this code.

export const SvSandboxEnvNames = {
  // The words of the owner's own switch: without it nothing is sent, whatever else is set
  CONFIRM: 'DTE_SANDBOX_CONFIRM',
  SIGNER_URL: 'FISCAL_SIGNER_URL',
  TAX_ID: 'DTE_SANDBOX_NIT',
  API_PASSWORD: 'DTE_SANDBOX_API_PASSWORD',
  KEY_PASSWORD: 'DTE_SANDBOX_KEY_PASSWORD',
  LEGAL_NAME: 'DTE_SANDBOX_LEGAL_NAME',
  REGISTRATION: 'DTE_SANDBOX_NRC',
  ACTIVITY: 'DTE_SANDBOX_ACTIVITY_CODE',
  ESTABLISHMENT_CODE: 'DTE_SANDBOX_ESTABLISHMENT_CODE',
  ESTABLISHMENT_TYPE: 'DTE_SANDBOX_ESTABLISHMENT_TYPE',
  POINT_OF_SALE_CODE: 'DTE_SANDBOX_POINT_OF_SALE_CODE',
  DEPARTMENT: 'DTE_SANDBOX_DEPARTMENT',
  MUNICIPALITY: 'DTE_SANDBOX_MUNICIPALITY',
  DISTRICT: 'DTE_SANDBOX_DISTRICT',
  COMPLEMENT: 'DTE_SANDBOX_ADDRESS',
  PHONE: 'DTE_SANDBOX_PHONE',
  EMAIL: 'DTE_SANDBOX_EMAIL',
  RESPONSIBLE_NAME: 'DTE_SANDBOX_RESPONSIBLE_NAME',
  RESPONSIBLE_ID_TYPE: 'DTE_SANDBOX_RESPONSIBLE_ID_TYPE',
  RESPONSIBLE_ID_NUMBER: 'DTE_SANDBOX_RESPONSIBLE_ID_NUMBER',
  // A real taxpayer that receives the tax credit documents and the remission notes: the authority looks the tax number up, so an invented
  // one is refused. Needed only by a real run that holds those documents; all four or none
  RECEIVER_TAX_ID: 'DTE_SANDBOX_RECEIVER_NIT',
  RECEIVER_REGISTRATION: 'DTE_SANDBOX_RECEIVER_NRC',
  RECEIVER_NAME: 'DTE_SANDBOX_RECEIVER_NAME',
  RECEIVER_ACTIVITY: 'DTE_SANDBOX_RECEIVER_ACTIVITY_CODE'
} as const

// The value the owner types in the confirmation variable
export const SvSandboxConfirmation = 'send-to-sandbox'

const REQUIRED = [
  SvSandboxEnvNames.SIGNER_URL,
  SvSandboxEnvNames.TAX_ID,
  SvSandboxEnvNames.API_PASSWORD,
  SvSandboxEnvNames.KEY_PASSWORD,
  SvSandboxEnvNames.LEGAL_NAME,
  SvSandboxEnvNames.REGISTRATION,
  SvSandboxEnvNames.ACTIVITY,
  SvSandboxEnvNames.ESTABLISHMENT_CODE,
  SvSandboxEnvNames.ESTABLISHMENT_TYPE,
  SvSandboxEnvNames.POINT_OF_SALE_CODE,
  SvSandboxEnvNames.DEPARTMENT,
  SvSandboxEnvNames.MUNICIPALITY,
  SvSandboxEnvNames.DISTRICT,
  SvSandboxEnvNames.COMPLEMENT,
  SvSandboxEnvNames.PHONE,
  SvSandboxEnvNames.EMAIL,
  SvSandboxEnvNames.RESPONSIBLE_NAME,
  SvSandboxEnvNames.RESPONSIBLE_ID_TYPE,
  SvSandboxEnvNames.RESPONSIBLE_ID_NUMBER
] as const

export interface SvSandboxSetup {
  readonly signerUrl: string
  readonly issuer: FiscalIssuerInput
  readonly credentials: Readonly<Record<string, unknown>>
  readonly responsible: FiscalVoidParty
  // The taxpayer that receives documents, or null when it is not set whole and right; the names that are missing or wrong, and of those the
  // ones to blame when something of it was written (empty when nothing was)
  readonly receiver: SvConformanceTaxpayer | null
  readonly receiverMissing: readonly string[]
  readonly receiverWrong: readonly string[]
  // Every value that must never leave the process: the report is checked against them
  readonly secrets: readonly string[]
}

export type SvSandboxReading =
  // Nothing is set (or the owner did not confirm): the run is simulated or a dry run, and says which names would be needed
  | { readonly ready: false; readonly missing: readonly string[]; readonly confirmed: boolean }
  | { readonly ready: true; readonly setup: SvSandboxSetup }

const present = (
  env: Readonly<Record<string, string | undefined>>,
  name: string
): string | null => {
  const value = env[name]
  return value === undefined || value.trim() === '' ? null : value.trim()
}

// A name shorter than this is not searched for in the report: it would be "found" by chance and withhold every report
const NAME_SECRET_MIN = 8

// The variable each field of the taxpayer comes from
const RECEIVER_NAMES = {
  taxId: SvSandboxEnvNames.RECEIVER_TAX_ID,
  registrationId: SvSandboxEnvNames.RECEIVER_REGISTRATION,
  name: SvSandboxEnvNames.RECEIVER_NAME,
  economicActivity: SvSandboxEnvNames.RECEIVER_ACTIVITY
} as const

// The taxpayer that receives documents, held to the rules the builder holds a tax credit document to (its address is the plan's own)
function readReceiver(
  env: Readonly<Record<string, string | undefined>>,
  address: Readonly<Record<string, string>>
): Pick<SvSandboxSetup, 'receiver' | 'receiverMissing' | 'receiverWrong'> {
  const fields = Object.keys(RECEIVER_NAMES) as (keyof typeof RECEIVER_NAMES)[]
  const written = (field: keyof typeof RECEIVER_NAMES): string =>
    present(env, RECEIVER_NAMES[field]) ?? ''
  const taxpayer: SvConformanceTaxpayer = {
    taxId: written('taxId'),
    registrationId: written('registrationId'),
    name: written('name'),
    economicActivity: written('economicActivity')
  }
  const candidate: FiscalReceiver = { ...taxpayer, address, email: null, phone: null }
  const refused = new Set<string>([
    ...missingForBusiness(candidate),
    ...receiverProblems(candidate).map(problem => problem.field)
  ])
  const missing = fields.filter(field => refused.has(field)).map(field => RECEIVER_NAMES[field])
  const started = fields.some(field => written(field) !== '')
  return {
    receiver: missing.length === 0 ? taxpayer : null,
    receiverMissing: missing,
    receiverWrong: started ? missing : []
  }
}

// Reads the environment. Returns the NAMES that are missing, never a value. Ready only when every name is set and the owner confirmed.
export function readSvSandboxEnv(
  env: Readonly<Record<string, string | undefined>>
): SvSandboxReading {
  // A password of less than four characters would not be searched for in the report (nothing shorter is), so it is refused as if it were
  // missing: a credential that short is a mistake, not a password
  const SHORT = 4
  const shortPassword = (name: string): boolean => (env[name] ?? '').length < SHORT
  const missing = REQUIRED.filter(
    name =>
      present(env, name) === null ||
      ((name === SvSandboxEnvNames.API_PASSWORD || name === SvSandboxEnvNames.KEY_PASSWORD) &&
        shortPassword(name))
  )
  const confirmed = present(env, SvSandboxEnvNames.CONFIRM) === SvSandboxConfirmation
  if (missing.length > 0 || !confirmed) return { ready: false, missing, confirmed }
  const value = (name: string): string => present(env, name) ?? ''
  // A password goes as it was typed: a space or a line at its end is part of it, and a wrong one counts toward the lock of the account
  const exact = (name: string): string => env[name] ?? ''
  const taxId = value(SvSandboxEnvNames.TAX_ID)
  const apiPassword = exact(SvSandboxEnvNames.API_PASSWORD)
  const keyPassword = exact(SvSandboxEnvNames.KEY_PASSWORD)
  const responsibleNumber = value(SvSandboxEnvNames.RESPONSIBLE_ID_NUMBER)
  const address = {
    [SvAddressKeys.DEPARTMENT]: value(SvSandboxEnvNames.DEPARTMENT),
    [SvAddressKeys.MUNICIPALITY]: value(SvSandboxEnvNames.MUNICIPALITY),
    [SvAddressKeys.DISTRICT]: value(SvSandboxEnvNames.DISTRICT),
    [SvAddressKeys.COMPLEMENT]: value(SvSandboxEnvNames.COMPLEMENT)
  }
  const taxpayer = readReceiver(env, address)
  const written = (name: string): string => present(env, name) ?? ''
  const receiverTaxId = written(SvSandboxEnvNames.RECEIVER_TAX_ID)
  const receiverRegistration = written(SvSandboxEnvNames.RECEIVER_REGISTRATION)
  const receiverName = written(SvSandboxEnvNames.RECEIVER_NAME)
  return {
    ready: true,
    setup: {
      signerUrl: value(SvSandboxEnvNames.SIGNER_URL),
      issuer: {
        legalName: value(SvSandboxEnvNames.LEGAL_NAME),
        taxId,
        registrationId: value(SvSandboxEnvNames.REGISTRATION),
        address,
        activityCode: value(SvSandboxEnvNames.ACTIVITY),
        establishmentCode: value(SvSandboxEnvNames.ESTABLISHMENT_CODE),
        establishmentType: value(SvSandboxEnvNames.ESTABLISHMENT_TYPE),
        pointOfSaleCode: value(SvSandboxEnvNames.POINT_OF_SALE_CODE),
        phone: value(SvSandboxEnvNames.PHONE),
        email: value(SvSandboxEnvNames.EMAIL),
        // The only environment this code can make
        environment: FiscalEnvironment.SANDBOX
      },
      credentials: {
        [SvCredentialKeys.API_PASSWORD]: apiPassword,
        [SvCredentialKeys.CERTIFICATE_PASSWORD]: keyPassword
      },
      responsible: {
        name: value(SvSandboxEnvNames.RESPONSIBLE_NAME),
        idType: value(SvSandboxEnvNames.RESPONSIBLE_ID_TYPE),
        idNumber: responsibleNumber
      },
      ...taxpayer,
      // What must never be printed: the passwords and the tax numbers, as typed and as digits (the documents carry them without dashes), and
      // the name of the taxpayer that receives documents when it is long enough. The other names and the contact are not here: a short or
      // common one would be "found" in any id of the plan
      secrets: [
        taxId,
        taxId.replace(/\D/g, ''),
        apiPassword,
        keyPassword,
        responsibleNumber,
        responsibleNumber.replace(/\D/g, ''),
        receiverTaxId,
        receiverTaxId.replace(/\D/g, ''),
        receiverRegistration,
        receiverRegistration.replace(/\D/g, ''),
        receiverName.length >= NAME_SECRET_MIN ? receiverName : ''
      ].filter(secret => secret.length > 0)
    }
  }
}
