import { VatLineKind, VatSide } from '@platform/core/domain'

import { marginCsv } from './finance-margin.csv'
import { journalCsvHeader, journalCsvRows, ledgerCsv, trialBalanceCsv } from './finance-reports.csv'
import { agingCsv, statementCsv } from './finance-statements.csv'
import { vatReportCsv } from './finance-vat-report.csv'
import type { VatReportView } from './finance.views'

// The BYTES of every financial file, written out: the accountant reads these files by name or by position, and the version of a format
// (`CsvFormatHistory`) says that they did not change. A change here that is not a new version of the format is a break of the contract.
const BOM = '﻿'
const lines = (...rows: string[]): string => rows.map(row => `${row}\r\n`).join('')

describe('the bytes of the financial CSV files', () => {
  it('writes the statements', () => {
    expect(
      statementCsv([
        {
          section: 'revenue',
          code: '4100',
          name: 'Sales, net',
          amountCents: 12345,
          rollupCents: null
        },
        { section: 'total', code: null, name: '=Total', amountCents: -50, rollupCents: 100 }
      ])
    ).toBe(
      BOM +
        lines(
          'section,code,name,amount_cents,rollup_cents',
          'revenue,4100,"Sales, net",12345,',
          "total,,'=Total,-50,100"
        )
    )
  })

  it('writes the lists with age', () => {
    expect(
      agingCsv('receivable', '2027-02-28', [
        {
          partyType: 'customer',
          partyId: 'c1',
          partyName: 'Ana',
          bucketsCents: [100, 0, 0, 50],
          unappliedCents: -20,
          totalCents: 130
        }
      ])
    ).toBe(
      BOM +
        lines(
          'kind,as_of,party_type,party_id,party_name,days_0_30,days_31_60,days_61_90,days_91_plus,unapplied_cents,total_cents',
          'receivable,2027-02-28,customer,c1,Ana,100,0,0,50,-20,130'
        )
    )
  })

  it('writes the trial balance', () => {
    expect(
      trialBalanceCsv([
        {
          code: '1100',
          name: 'Cash',
          type: 'asset',
          debitCents: 5000,
          creditCents: 0,
          balanceCents: 5000
        }
      ])
    ).toBe(
      BOM +
        lines(
          'code,name,type,debit_cents,credit_cents,balance_cents',
          '1100,Cash,asset,5000,0,5000'
        )
    )
  })

  it('writes the ledger of an account', () => {
    expect(
      ledgerCsv([
        {
          number: 1,
          entryDate: '2027-02-03',
          lineNo: 1,
          type: 'sale',
          sourceType: 'order',
          sourceId: 'o1',
          entryMemo: 'a,b',
          lineMemo: null,
          storeId: null,
          partyType: null,
          partyId: null,
          debitCents: 100,
          creditCents: 0,
          runningCents: 100
        }
      ])
    ).toBe(
      BOM +
        lines(
          'number,entry_date,line_no,type,source_type,source_id,entry_memo,line_memo,store_id,party_type,party_id,debit_cents,credit_cents,running_cents',
          '1,2027-02-03,1,sale,order,o1,"a,b",,,,,100,0,100'
        )
    )
  })

  it('writes the journal', () => {
    const row = {
      number: 1,
      entryId: 'e1',
      entryDate: '2027-02-03',
      periodId: 'p1',
      type: 'sale',
      sourceType: 'order',
      sourceId: 'o1',
      sourceDate: null,
      reversesEntryId: null,
      idempotencyKey: 'k1',
      entryMemo: '@memo',
      currency: 'USD',
      totalCents: 100,
      origin: 'system',
      createdBy: null,
      prevHash: null,
      hash: 'h1',
      lineNo: 1,
      accountId: 'a1',
      accountCode: '1100',
      accountName: 'Cash',
      debitCents: 100,
      creditCents: 0,
      storeId: null,
      partyType: null,
      partyId: null,
      taxRateId: null,
      lineMemo: null
    }

    expect(journalCsvHeader() + journalCsvRows([row])).toBe(
      BOM +
        lines(
          'number,entry_id,entry_date,period_id,type,source_type,source_id,source_date,reverses_entry_id,idempotency_key,entry_memo,currency,total_cents,origin,created_by,prev_hash,hash,line_no,account_id,account_code,account_name,debit_cents,credit_cents,store_id,party_type,party_id,tax_rate_id,line_memo',
          "1,e1,2027-02-03,p1,sale,order,o1,,,k1,'@memo,USD,100,system,,,h1,1,a1,1100,Cash,100,0,,,,,"
        )
    )
  })

  it('writes the VAT report with its balances and warnings', () => {
    const report: VatReportView = {
      from: '2027-02-01',
      to: '2027-02-28',
      currency: 'USD',
      recognizedOn: 'delivered',
      accountingStartDate: '2027-01-01',
      rows: [
        {
          month: '2027-02',
          side: VatSide.OUTPUT,
          kind: VatLineKind.TAXED,
          rateBps: 1300,
          baseCents: 10000,
          taxCents: 1300,
          documents: 2
        },
        {
          month: '2027-02',
          side: VatSide.INPUT,
          kind: VatLineKind.TAXED,
          rateBps: 1300,
          baseCents: null,
          taxCents: 300,
          documents: 1
        }
      ],
      months: [{ month: '2027-02', outputTaxCents: 1300, inputTaxCents: 300, balanceCents: 1000 }],
      ordersWithoutTaxSnapshot: 3,
      ordersNotReadable: 2,
      returnedOrdersIncluded: 1
    }

    expect(vatReportCsv(report)).toBe(
      BOM +
        lines(
          'month,side,kind,rate_bps,base_cents,tax_cents,documents',
          '2027-02,output,taxed,1300,10000,1300,2',
          '2027-02,input,taxed,1300,,300,1',
          '2027-02,balance,,,,1000,',
          ',warning,orders_without_tax_snapshot,,,,3',
          ',warning,orders_not_readable,,,,2',
          ',warning,returned_orders_included,,,,1'
        )
    )
  })

  it('writes the margin', () => {
    expect(
      marginCsv([
        {
          section: 'product',
          storeId: 's1',
          productId: 'p1',
          name: 'Mug "big"',
          unitsSold: 3,
          revenueCents: 3000,
          costCents: 1200,
          marginCents: 1800,
          marginBps: 6000
        },
        {
          section: 'total',
          storeId: null,
          productId: null,
          name: null,
          unitsSold: null,
          revenueCents: 3000,
          costCents: null,
          marginCents: null,
          marginBps: null
        }
      ])
    ).toBe(
      BOM +
        lines(
          'section,store_id,product_id,name,units_sold,revenue_cents,cost_cents,margin_cents,margin_bps',
          'product,s1,p1,"Mug ""big""",3,3000,1200,1800,6000',
          'total,,,,,3000,,,'
        )
    )
  })
})
