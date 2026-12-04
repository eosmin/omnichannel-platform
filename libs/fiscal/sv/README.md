# `libs/fiscal/sv`: electronic tax documents of El Salvador

The provider of the Sistema de Transmisión DTE of the Ministerio de Hacienda. It is the only place that knows the country: core, the
API, the worker, the web, the SDK and the runtime read its manifest and nothing else (`pnpm validate:fiscal-agnostic`).

## State (Steps 4B.7c-2 and 4B.7c-3)

- **Done:** the pure construction of the invoice (`01`), the tax credit document (`03`), the credit note (`05`), the debit note (`06`) and the invoice of an excluded subject (`14`, a purchase: the store is the issuer and the seller the receiver); the checks of the issuer and of a receiver; the manifest; **the client of the authority** (Step 4B.7c-3): the token (kept, renewed, with a memory of a refused password), the signer port and the adapter of the official signing service, `submit` and `consult`; **the invalidation** (Step 4B.7c-4): the event of version 3, the deadlines, counted from the reception seal (three months for an invoice, one day for the others while the authority settles which text of its Normativa applies), `void` and `consultVoid`.
- **The event of return** (`18`, `src/sv-return.ts` and `sv-return-transmission.ts`): `buildReturn` and `submitReturn` for goods of an invoice (`01`) or of an invoice of an excluded subject (`14`) that come back, one document per event, in normal transmission. Every figure comes from the document as it was kept. **Not confirmed:** the technical manual names no service for it; the address (`SvEndpoints.returnReception`) and the envelope are those of the reception of documents until one send in the sandbox says otherwise, and it sends in the sandbox only. Nothing in the platform calls it yet.
- **Not yet:** the screens (4B.7c-5), the minimum tests in the sandbox (4B.7c-6), contingency (4B.7c-7: `sv-contingency.ts`, schema `schemas/contingencia-v4.json`).
- **Offered** where the deployment sets `FISCAL_SIGNER_URL` (the address of the official signing service: a private network, never published).
- **Never reaches the real authority in a test:** the specs and the contract suite run against `src/testing/fake-authority.ts`, a server of our own that plays the authority and the signer with a key generated for each run.

## Where the numbers come from

All the formulas and limits are from the public documents of the authority (the technical manual for the integration, version 2.0; the
functional manual, version 2.0; the catalogs, version 1.1). What this package could not verify against the authority itself (nothing
was sent to it) is marked in the code and in the plan: the tolerance of the tax (one hundredth, `SvLimits.TOLERANCE_CENTS`), the
wording of the amount in words, and the rules of the accountant (`[ACCOUNTANT]` in `sv-constants.ts`).

## Provenance of the data files

- `schemas/fe-f-v2.json`, `schemas/fe-ccf-v4.json`, `schemas/fe-nc-v4.json`, `schemas/fe-nd-v4.json`, `schemas/fe-nr-v4.json`, `schemas/fe-fse-v2.json`: the JSON schemas
  of the invoice (version 2), the tax credit document (version 4), the credit note (version 4), the debit note (version 4), the remission note (version 4) and the invoice of an excluded subject (version 2) from `svfe-json-schemas` of
  the Ministerio de Hacienda (public technical documents). Reformatted by Prettier (whitespace only: the content is the authority's).
  **Source of the set:** the archive "JSON Schemas" (`svfe-json-schemas`, 19 files, July 2026; the debit note's file is dated 2026-07-27)
  published at https://factura.gob.sv/informacion-tecnica-y-funcional/ (row "JSON Schemas, anexo al manual técnico para la integración
  tecnológica del sistema de transmisión"), downloaded on 2026-11-25. Checked that day: the five schemas that were already here
  (`fe-f-v2`, `fe-ccf-v4`, `fe-nc-v4`, `invalidacion-v3`, `contingencia-v4`) are, once parsed, identical to those of the archive; only the
  formatting differs. `fe-nd-v4.json`, `fe-nr-v4.json` and `fe-fse-v2.json` (dated 2026-07-27) were added from it. Used only by the specs, to check every generated document against the schema of the authority. A new version of a schema
  replaces its file and the version in `SvSchemaVersions`.
- `schemas/fe-eret-v1.json`: the JSON schema of the event of return (version 1) from the `svfe-json-schemas` archive of the same site (archive of 2026-08-11). Used only by the specs.
- `schemas/invalidacion-v3.json`: the JSON schema of the invalidation event (version 3) from the same `svfe-json-schemas`. Used only by the specs.
- `SvRemissionTitles` (`src/sv-constants.ts`): CAT-025, the title the goods of a remission note are sent under (01 to 05), read from the catalogs
  workbook of the same site (the file named 1.2). The default title is an `[ACCOUNTANT]` setting.
- `src/catalogs/*.ts`: generated from "Catálogos - Facturación Electrónica", version 1.1 (07/2026) of the same ministry: departments
  (CAT-012), municipalities (CAT-013, with their department, derived from the name), districts (CAT-008), economic activities (CAT-019),
  units of measure (CAT-014), forms of payment (CAT-017), identity documents (CAT-022) and types of establishment (CAT-009). Data only; a
  new version of the catalogs replaces the files.

Not copied: the manuals, the signing certificate, any credential, nor the environment file of the sandbox.

## Rules the code follows

- Money is held in cents; the figures of an item go to eight decimals and those of the summary to two, half up, in integers.
- A document is never built from a sale that does not add up: the lines, the discount, the shipping fee and the tax must be the order's own
  total, and the tax must agree with the authority's formula within one hundredth. Anything else is refused with a code.
- The discount of the order is spread over the items (the field of each item); the global discounts of the summary stay empty.
- The shipping fee is a service of its own: taxed when the order taxed it, exempt when it carried no tax.
- An invoice holds the tax inside its prices; a tax credit document and a credit note show net prices and the tax apart.
- A credit note and a debit note of a tax credit document state the tax as the tribute 20 only: their "IVA 13%" fields (item and summary) are for the adjustment of a withholding receipt and go in zero.

## Runbook of the sandbox (the signing service)

- Run the official signing service in a container **without SSL on a private network** (never published): the platform reaches it by `FISCAL_SIGNER_URL`.
- The service reads the certificate of the taxpayer from its own disk as `{NIT}.crt`, with the NIT exactly as the service is asked for it (digits, no dashes). **The file the ministry gives is called `Certificado_<nit>.crt`: mount a renamed copy** (read-only volume), never the original, and never put it in the repository or in the image.
- The platform sends only the NIT and the password of the private key; the password of the API user is a credential of the issuer. Neither is logged.
- `scripts/check-sv-certificate.ts` is run by the owner on their machine (the password in `SV_CERT_PASSWORD`); it prints only booleans.

## The minimum tests of the sandbox (Step 4B.7c-6)

`libs/fiscal/conformance/src/run-conformance.ts` (`pnpm fiscal:conformance`) makes and sends the documents the authority asks before it authorizes an issuer (90 invoices, 75 tax credit documents, 50 credit notes, 25 debit notes, 50 remission notes and 25 invoices of an excluded subject with seal, 5 events of return, 5 invalidations, 5 contingencies) from invented data, through the port of the provider (no database). The plan is `src/conformance/sv-conformance-plan.ts`; the report never carries a document, a number, a seal or a secret. Of a refusal it keeps the code and, from `descripcionMsg` and `observaciones`, only the path of the field named and, when it is one of the notices listed in `sv-refusal-notes.ts`, the notice. A real run that holds tax credit documents or remission notes needs a real taxpayer to receive them (the authority looks the tax number up): `DTE_SANDBOX_RECEIVER_NIT`, `_NRC`, `_NAME` and `_ACTIVITY_CODE`, on the machine of the owner only (they may hold the values of the issuer; whether the authority takes a document to oneself is not known yet); it also takes the place of the invented tax number of a final consumer. Without it such a run is refused before anything is sent; a dry run and the simulator need nothing. Every receiver, recipient and seller of the plan has the department, municipality and district of the issuer, with a made-up street.

- `pnpm fiscal:conformance` runs the plan through the simulator (nothing leaves the machine; the simulator has no contingency mode, so those steps are skipped and said so).
- `pnpm fiscal:conformance --provider sv --dry-run` builds every document with this provider's rules and sends nothing; it needs no environment.
- Against the real sandbox, on the owner's own machine only: export the names listed by `--help-env` (the same as `DTE_SANDBOX_*` in `src/conformance/sv-sandbox-env.ts`) and `DTE_SANDBOX_CONFIRM=send-to-sandbox`, then `--provider sv --batch b1 --offset 0`. A second run uses another `--batch` and an `--offset` after the numbers the first used. Values are never printed, logged or saved; the report is checked against them before it is shown.
- A real send that writes `--counts` names every part (0 for what is not to be sent) or is refused; with no `--counts` it is the whole plan. A command written before the events of return existed must add `returns` (minimum 5). Each event of return goes with an invoice of its own in the same run (those count toward no minimum and take numbers of the series of the invoices; the event takes none). Until the address of the event is confirmed, send one (`returns=1`, every other part 0) before the rest.
