import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'

import { SealedTargetIds } from '@platform/core/domain'

// The closed list of the sealed columns (Step 7.3-S11c). A new column of bytes in the schema is, until somebody says what it is, a value that
// a rotation of CREDENTIALS_ENCRYPTION_KEY would leave unreadable: this spec fails until the column is on the re-seal of the fiscal area
// (FiscalResealService), on the list of CredentialsResealService, or here with the reason it needs neither.
const SEALED_BY_THIS_RESEAL: Record<string, string> = {
  'ChannelConnection.credentials': SealedTargetIds.CONNECTION_CREDENTIALS,
  'CarrierConnection.credentials': SealedTargetIds.CARRIER_CREDENTIALS,
  'CarrierConnection.webhookSecret': SealedTargetIds.CARRIER_WEBHOOK_SECRET,
  'Webhook.secret': SealedTargetIds.WEBHOOK_SECRET,
  'PluginInstallation.webhookSecret': SealedTargetIds.PLUGIN_WEBHOOK_SECRET,
  'PluginInstallation.commandSecret': SealedTargetIds.PLUGIN_COMMAND_SECRET,
  'PluginInstallation.commandSecretPrevious': SealedTargetIds.PLUGIN_COMMAND_SECRET_PREVIOUS,
  'Invitation.emailOutbox': SealedTargetIds.INVITATION_OUTBOX,
  'DataSubjectRequest.notifyToEncrypted': SealedTargetIds.DSR_NOTIFY_ADDRESS,
  'DataSubjectRequest.resultPasswordSealed': SealedTargetIds.DSR_EXPORT_PASSWORD,
  'DataSubjectRequest.sellerIdentityProofSealed': SealedTargetIds.DSR_SELLER_PROOF
}
const SEALED_BY_THE_FISCAL_RESEAL = [
  'CustomerFiscalData.dataEncrypted',
  'FiscalIssuer.credentialsEncrypted',
  'FiscalDocument.receiverEncrypted',
  'FiscalDocument.builtPayloadEncrypted',
  'FiscalDocument.voidEventEncrypted',
  'ExcludedSubjectPurchase.sellerEncrypted',
  'FiscalContingency.responsibleEncrypted'
]
// Bytes columns that hold no value sealed with the platform key (none today)
const NOT_SEALED: string[] = []

function bytesColumns(): string[] {
  const schema = readFileSync(
    join(__dirname, '../../../../libs/core/database/prisma/schema.prisma'),
    'utf8'
  )
  const found: string[] = []
  let model: string | null = null
  for (const line of schema.split('\n')) {
    const open = /^model (\w+) \{/.exec(line)
    if (open !== null) model = open[1] ?? null
    else if (line.startsWith('}')) model = null
    else if (model !== null) {
      const field = /^\s+(\w+)\s+Bytes(\?|\[\])?(\s|$)/.exec(line)
      if (field !== null) found.push(`${model}.${field[1]}`)
    }
  }
  // A scanner that found no model at all would pass on any schema
  if (!schema.includes('model ChannelConnection {')) throw new Error('the schema was not read')
  return found.sort()
}

describe('the sealed columns of the schema', () => {
  it('are all on a re-seal of a rotation of the key, or declared as holding nothing sealed', () => {
    const declared = [
      ...Object.keys(SEALED_BY_THIS_RESEAL),
      ...SEALED_BY_THE_FISCAL_RESEAL,
      ...NOT_SEALED
    ].sort()
    expect(bytesColumns()).toEqual(declared)
  })

  it('has one target for each column this re-seal declares', () => {
    expect(Object.values(SEALED_BY_THIS_RESEAL).sort()).toEqual(
      Object.values(SealedTargetIds).sort()
    )
  })
})

// The columns whose values are bound to their row (Step 7.3-S18): sealed with the associated data of `sealedAad`, and swept by the nightly binding
// (`CredentialsResealService.run` with `bindingOnly`). A column leaves the list of the pending ones only when its writers seal with the data, its
// readers open with it and its target is bound. The pending ones name the PR of the step that closes them (plan: Step 7.3-S18).
const BOUND_COLUMNS = [
  'Webhook.secret',
  'Invitation.emailOutbox',
  'DataSubjectRequest.resultPasswordSealed',
  'DataSubjectRequest.sellerIdentityProofSealed'
]
const PENDING_BINDING: Record<string, string> = {
  'ChannelConnection.credentials': 'S18-PR2',
  'CarrierConnection.credentials': 'S18-PR2',
  'CarrierConnection.webhookSecret': 'S18-PR2',
  'PluginInstallation.webhookSecret': 'S18-PR2',
  'PluginInstallation.commandSecret': 'S18-PR2',
  'PluginInstallation.commandSecretPrevious': 'S18-PR2',
  'DataSubjectRequest.notifyToEncrypted': 'S18-PR2',
  'CustomerFiscalData.dataEncrypted': 'S18-PR3',
  'FiscalIssuer.credentialsEncrypted': 'S18-PR3',
  'FiscalDocument.receiverEncrypted': 'S18-PR3',
  'FiscalDocument.builtPayloadEncrypted': 'S18-PR3',
  'FiscalDocument.voidEventEncrypted': 'S18-PR3',
  'ExcludedSubjectPurchase.sellerEncrypted': 'S18-PR3',
  'FiscalContingency.responsibleEncrypted': 'S18-PR3'
}

describe('the binding of the sealed columns to their rows (Step 7.3-S18)', () => {
  it('has every column of bytes either bound or pending with the PR that closes it, never both and never neither', () => {
    const bound = [...BOUND_COLUMNS, ...Object.keys(PENDING_BINDING)].sort()
    expect(bound).toEqual(bytesColumns())
    expect(BOUND_COLUMNS.filter(column => column in PENDING_BINDING)).toEqual([])
  })
})

// A seal with no associated data is a format 1 value, and stays one in silence: the call sites that still seal without it are frozen here, per
// file, and the count can only go down (a new call must pass its data, or this fails; a call that was bound must lower its line, or this fails).
// Counted: `.seal(` and `.sealText(` called with one argument. The ones in specs and in the cipher itself are not.
const SEAL_WITHOUT_DATA: Record<string, number> = {
  // Closed by S18-PR2 (the credentials and the secrets of the connections and of the plugins)
  'apps/api/src/modules/carriers/carrier-connections.service.ts': 4,
  'apps/api/src/modules/channels/channel-connections.service.ts': 3,
  'apps/api/src/modules/channels/oauth/channel-oauth.service.ts': 1,
  'apps/api/src/modules/channels/plugin-channel-connections.service.ts': 3,
  'apps/api/src/modules/plugins/plugin-setup-exchange.service.ts': 1,
  'libs/channels/remote/src/remote-command-secret.ts': 1,
  // Closed by S18-PR3 (the fiscal values)
  'apps/api/src/modules/purchases/excluded-subject-purchases.service.ts': 1,
  'libs/fiscal/runtime/src/fiscal-contingency.service.ts': 2,
  'libs/fiscal/runtime/src/fiscal-customer-data.service.ts': 1,
  'libs/fiscal/runtime/src/fiscal-documents.service.ts': 6,
  'libs/fiscal/runtime/src/fiscal-issuer.service.ts': 1,
  'libs/fiscal/runtime/src/fiscal-reseal.service.ts': 2
}

function sourceFiles(dir: string, found: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === 'generated' || name === 'dist') continue
    const path = join(dir, name)
    if (statSync(path).isDirectory()) sourceFiles(path, found)
    else if (/\.tsx?$/.test(name) && !/\.(spec|test)\.tsx?$/.test(name)) found.push(path)
  }
  return found
}

// The number of top-level arguments of the call that opens at `from` (the index of its `(`)
function argumentCount(text: string, from: number): number {
  let depth = 0
  let args = 0
  let any = false
  let quote: string | null = null
  // The commas of a generic (`Record<string, unknown>`) are not arguments
  let angle = 0
  for (let i = from; i < text.length; i += 1) {
    const ch = text.charAt(i)
    if (quote !== null) {
      if (ch === '\\') i += 1
      else if (ch === quote) quote = null
      continue
    }
    if (ch === "'" || ch === '"' || ch === '`') quote = ch
    else if (ch === '<' && /\w/.test(text.charAt(i - 1))) angle += 1
    else if (ch === '>' && angle > 0 && text.charAt(i - 1) !== '=') angle -= 1
    else if ('([{'.includes(ch)) depth += 1
    else if (')]}'.includes(ch)) {
      depth -= 1
      if (depth === 0) return any ? args + 1 : 0
    } else if (ch === ',' && depth === 1 && angle === 0) {
      args += 1
      any = text
        .slice(i + 1)
        .trimStart()
        .startsWith(')')
        ? false
        : true
    } else if (depth >= 1 && !/\s/.test(ch)) any = true
  }
  throw new Error('a call that never closes')
}

function sealsWithoutData(): Record<string, number> {
  const root = join(__dirname, '../../../..')
  const found: Record<string, number> = {}
  for (const base of ['apps', 'libs']) {
    for (const file of sourceFiles(join(root, base))) {
      if (file.includes('libs/core/crypto/src/')) continue
      const text = readFileSync(file, 'utf8')
      let count = 0
      for (const match of text.matchAll(/\.(?:seal|sealText)\(/g)) {
        if (argumentCount(text, match.index + match[0].length - 1) < 2) count += 1
      }
      if (count > 0) found[file.slice(root.length + 1)] = count
    }
  }
  return found
}

describe('the seals that carry no associated data', () => {
  it('are the frozen ones, and only fewer', () => {
    expect(sealsWithoutData()).toEqual(SEAL_WITHOUT_DATA)
  })
})
