/**
 * @fileoverview Configuration for the LIBI monthly billing workbook flow.
 *
 * The LIBI workbook is edited in place in Templates/libi. Monthly generation
 * duplicates the two rightmost worksheets, renames them for the target month,
 * and updates billing period/SOA/input cells. Year rollover archives the prior
 * year workbook and creates a fresh year template from the rightmost pair.
 */

export const LIBI_CLIENT_CODE = 'LIBI'

export const LIBI_TEMPLATES = {
  billing: year => `LIBI-${year}-BILLING-TEMPLATE.xlsm`,
}

export const LIBI_DRAFTS = {
  previousYearArchive: year => `BILLING-LIBI-${year}.xlsm`,
}

export const LIBI_TIME_FORMAT = '[hh]:mm:ss'

export const LIBI_SHEET_ROLES = {
  office: {
    key: 'office',
    label: 'Office Staff',
    nameSuffix: '- Office Staff- Rate',
    headerRow: 7,
    billingPeriodAddress: 'C5',
    soaAddress: 'AC6',
  },
  driver: {
    key: 'driver',
    label: 'Driver',
    nameSuffix: ' - Driver',
    headerRow: 8,
    billingPeriodAddress: 'B5',
    soaAddress: 'Y7',
  },
}

export const LIBI_INPUT_FIELDS = [
  { key: 'undertime', label: 'Total undertime', headerIncludes: ['utime', 'ut/leave'] },
  { key: 'regOt', label: 'Reg OT', headerIncludes: ['reg ot (125%)', 'reg ot'] },
  { key: 'restdOt', label: 'Restd OT', headerIncludes: ['restd ot (130%)', 'restd ot'] },
  { key: 'rotNd', label: 'ROT ND', headerIncludes: ['rot nd @12.5%', 'rot nd'] },
]

export const LIBI_LETTER_TEMPLATE = 'LIBI-BILLING-LETTER-TEMPLATE.docx'
export const LIBI_AMOUNT_COLUMNS = {
  office: 'AD',
  driver: 'Z',
}
