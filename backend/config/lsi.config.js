/**
 * @fileoverview Configuration for the LSI monthly billing workbook flow.
 *
 * Single worksheet per month, copied from the year template's rightmost sheet.
 * Worksheet name: {fullMonth} {year}. Billing period: 26-25 monthly (B5).
 * SOA: Z7, format LSI-DMS-{year}-{month}-25.
 */

export const LSI_CLIENT_CODE = 'LSI'

export const LSI_TEMPLATES = {
  billing: year => `LSI-${year}-BILLING-TEMPLATE.xlsm`,
}

export const LSI_DRAFTS = {
  previousYearArchive: year => `BILLING-LSI-${year}.xlsm`,
}

export const LSI_TIME_FORMAT = '[hh]:mm:ss'

export const LSI_SHEET = {
  headerRow: 7,
  billingPeriodAddress: 'B5',
  soaAddress: 'Z7',
}

export const LSI_FIELDS = [
  { key: 'workedDays', label: 'Worked Days', headerIncludes: ['worked days', 'no. of days', 'days worked'], kinds: ['messenger'] },
  { key: 'undertime', label: 'Total undertime', headerIncludes: ['utime', 'ut/leave'], kinds: ['messenger', 'driver'] },
  { key: 'regOt', label: 'Reg OT', headerIncludes: ['reg ot (125%)', 'reg ot'], kinds: ['messenger', 'driver'] },
]

// shortcut: confirm amount column against live LSI template total column; total-row scan is the fallback.
export const LSI_AMOUNT_COLUMN = 'AD'

export const LSI_LETTER_TEMPLATE = 'LSI-BILLING-LETTER-TEMPLATE.docx'
