import { Component, computed, inject, signal } from '@angular/core'
import { FormsModule } from '@angular/forms'
import { MatButtonModule } from '@angular/material/button'
import { MatCardModule } from '@angular/material/card'
import { MatFormFieldModule } from '@angular/material/form-field'
import { MatInputModule } from '@angular/material/input'
import { MatProgressSpinnerModule } from '@angular/material/progress-spinner'
import { MatSelectModule } from '@angular/material/select'
import { MatTabsModule } from '@angular/material/tabs'
import { Router } from '@angular/router'
import { DateTime } from 'luxon'
import { toast } from 'ngx-sonner'
import { LibiBilling, LibiDisplayKind, LibiSheet, LibiTablesResponse } from '@services/libi-billing'

const LIBI_FIELDS = [
  { key: 'undertime', label: 'Total undertime' },
  { key: 'regOt', label: 'Reg OT' },
  { key: 'restdOt', label: 'Restd OT' },
  { key: 'rotNd', label: 'ROT ND' },
] as const

type LibiFieldKey = typeof LIBI_FIELDS[number]['key']
type LibiRole = 'office' | 'driver'

function libiParseTimeParts(value: string) {
  const text = String(value ?? '').trim()
  if (!text) return null
  const match = text.match(/^(\d{1,3}):([0-5]\d)(?::([0-5]\d))?$/)
  if (!match) return null
  return {
    hours: Number(match[1]),
    minutes: Number(match[2]),
    seconds: Number(match[3] ?? '0'),
  }
}

function libiTimePartsToMinutes(parts: { hours: number; minutes: number; seconds: number }) {
  return parts.hours * 60 + parts.minutes + parts.seconds / 60
}

function libiFormatHms(totalMinutes: number) {
  const totalSeconds = Math.max(0, Math.round(Number(totalMinutes || 0) * 60))
  const hours = Math.floor(totalSeconds / 3600)
  const minutes = Math.floor((totalSeconds % 3600) / 60)
  const seconds = totalSeconds % 60
  return `${hours}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`
}

function libiNormalizeDecimalString(value: number) {
  if (!Number.isFinite(value)) return ''
  return Number.isInteger(value) ? String(value) : String(Number(value.toFixed(4)))
}

export function libiDisplayKindFor(role: LibiRole, field: LibiFieldKey): LibiDisplayKind {
  if (field === 'undertime') return 'minutes'
  if (role === 'office') return 'decimalHours30'
  return 'hmsMinute'
}

export function libiParseDisplayValue(value: string, role: LibiRole, field: LibiFieldKey) {
  const text = String(value ?? '').trim()
  if (!text) return null
  const kind = libiDisplayKindFor(role, field)
  const parts = libiParseTimeParts(text)

  if (kind === 'minutes') {
    if (parts) return String(Math.round(libiTimePartsToMinutes(parts)))
    if (/^\d+(\.\d+)?$/.test(text)) return String(Math.round(Number(text)))
    throw new Error('Invalid undertime. Use H:MM:SS or minutes.')
  }

  if (kind === 'decimalHours30') {
    let hours: number | null = null
    if (parts) hours = libiTimePartsToMinutes(parts) / 60
    else if (/^\d+(\.\d+)?$/.test(text)) hours = Number(text)
    if (hours === null || !Number.isFinite(hours) || hours < 0) throw new Error('Invalid overtime. Use H:MM:SS or decimal hours.')
    const floored = Math.floor((hours * 60) / 30) * 30 / 60
    return libiNormalizeDecimalString(floored)
  }

  if (parts) return libiFormatHms(Math.floor(libiTimePartsToMinutes(parts)))
  if (/^\d+(\.\d+)?$/.test(text)) return libiFormatHms(Math.floor(Number(text) * 60))
  throw new Error('Invalid overtime. Use H:MM:SS.')
}

@Component({
  selector: 'app-libi-billing',
  imports: [
    FormsModule,
    MatButtonModule,
    MatCardModule,
    MatFormFieldModule,
    MatInputModule,
    MatProgressSpinnerModule,
    MatSelectModule,
    MatTabsModule,
  ],
  templateUrl: './libi-billing.html',
  styleUrl: './libi-billing.css',
})
export class LibiBillingComponent {
  private libiBilling = inject(LibiBilling)
  private router = inject(Router)

  readonly code = 'LIBI'
  readonly fields = LIBI_FIELDS

  step = signal<'setup' | 'loading' | 'editing' | 'saving' | 'done'>('setup')
  selectedYear = signal(DateTime.now().year)
  selectedMonth = signal(DateTime.now().month)
  fileId = signal<string | null>(null)
  editUrl = signal<string | null>(null)
  fileName = signal('')
  sheets = signal<Partial<Record<'office' | 'driver', LibiSheet>>>({})
  periodLabel = signal('')
  generatingLetter = signal(false)

  yearOptions = Array.from({ length: 5 }, (_, i) => DateTime.now().year - 2 + i)
  monthOptions = Array.from({ length: 12 }, (_, i) => ({
    value: i + 1,
    label: DateTime.fromObject({ month: i + 1 }).toFormat('MMMM'),
  }))

  officeRows = computed(() => this.sheets().office?.rows ?? [])
  driverRows = computed(() => this.sheets().driver?.rows ?? [])

  async generateBilling() {
    this.step.set('loading')
    try {
      const created = await this.libiBilling.createBilling(this.code, {
        year: this.selectedYear(),
        month: this.selectedMonth(),
      })
      this.fileId.set(created.documentId)
      this.editUrl.set(created.editUrl)
      this.fileName.set(created.fileName)
      this.periodLabel.set(created.period.billingPeriodText)
      await this.loadTables(created.documentId)
      this.step.set('editing')
      toast.success('LIBI billing worksheets ready')
    } catch (err: any) {
      console.error(err)
      toast.error(err?.error?.message || 'Failed to generate LIBI billing')
      this.step.set('setup')
    }
  }

  private async loadTables(fileId: string) {
    const tables: LibiTablesResponse = await this.libiBilling.getTables(fileId, this.selectedYear(), this.selectedMonth())
    this.periodLabel.set(tables.period.billingPeriodText)
    this.sheets.set(tables.sheets)
  }

  getSheet(role: 'office' | 'driver'): LibiSheet | null {
    return this.sheets()[role] ?? null
  }

  updateSoa(role: 'office' | 'driver', value: string) {
    const current = this.getSheet(role)
    if (!current) return
    this.sheets.set({ ...this.sheets(), [role]: { ...current, soa: value } })
  }

  updateBillingPeriod(role: 'office' | 'driver', value: string) {
    const current = this.getSheet(role)
    if (!current) return
    this.sheets.set({ ...this.sheets(), [role]: { ...current, billingPeriod: value } })
  }

  updateInput(role: LibiRole, rowIndex: number, field: LibiFieldKey, value: string) {
    this.patchInput(role, rowIndex, field, value)
  }

  commitInput(role: LibiRole, rowIndex: number, field: LibiFieldKey) {
    const sheet = this.getSheet(role)
    const row = sheet?.rows[rowIndex]
    const current = row?.inputs[field]?.value ?? ''
    if (!current.trim()) {
      this.patchInput(role, rowIndex, field, '')
      return
    }
    try {
      const parsed = libiParseDisplayValue(current, role, field)
      this.patchInput(role, rowIndex, field, parsed ?? '')
    } catch (err: any) {
      toast.error(err?.message || 'Invalid time value')
    }
  }

  private patchInput(role: LibiRole, rowIndex: number, field: LibiFieldKey, value: string) {
    const sheet = this.getSheet(role)
    if (!sheet) return
    const rows = sheet.rows.map((row, i) => {
      if (i !== rowIndex) return row
      return {
        ...row,
        inputs: {
          ...row.inputs,
          [field]: {
            ...(row.inputs[field] ?? { address: '', rawValue: null, numberFormat: '[h]:mm:ss', amountRow: row.row, amountAddress: '' }),
            value,
            displayKind: libiDisplayKindFor(role, field),
          },
        },
      }
    })
    this.sheets.set({ ...this.sheets(), [role]: { ...sheet, rows } })
  }

  fieldHeader(role: LibiRole, field: LibiFieldKey) {
    const base = this.fields.find(f => f.key === field)?.label || field
    const kind = libiDisplayKindFor(role, field)
    if (kind === 'minutes') return `${base} (minutes)`
    if (kind === 'decimalHours30') return `${base} (hrs, 30-min)`
    return `${base} [hh]:mm:ss`
  }

  fieldPlaceholder(role: LibiRole, field: LibiFieldKey) {
    const kind = libiDisplayKindFor(role, field)
    if (kind === 'minutes') return '4:00:00'
    if (kind === 'decimalHours30') return '1:30:00'
    return '0:00:00'
  }

  async save() {
    const id = this.fileId()
    if (!id) {
      toast.error('No LIBI billing file loaded')
      return
    }
    this.step.set('saving')
    try {
      const current = this.sheets()
      await this.libiBilling.saveTables(id, {
        year: this.selectedYear(),
        month: this.selectedMonth(),
        sheets: {
          office: current.office ? this.serializeSheet(current.office, 'office') : undefined,
          driver: current.driver ? this.serializeSheet(current.driver, 'driver') : undefined,
        },
      })
      this.step.set('done')
      toast.success('LIBI billing saved')
    } catch (err: any) {
      console.error(err)
      toast.error(err?.error?.message || 'Failed to save LIBI billing')
      this.step.set('editing')
    }
  }

  private serializeSheet(sheet: LibiSheet, role: LibiRole) {
    return {
      soa: sheet.soa,
      billingPeriod: sheet.billingPeriod,
      rows: sheet.rows.map(row => ({
        row: row.row,
        inputs: Object.fromEntries(this.fields.map(field => {
          const raw = row.inputs[field.key]?.value || ''
          let value = raw
          if (raw.trim()) {
            try { value = libiParseDisplayValue(raw, role, field.key) ?? '' }
            catch { value = raw }
          }
          return [
            field.key,
            {
              address: row.inputs[field.key]?.address || '',
              value,
              semantic: row.inputs[field.key]?.semantic,
            },
          ]
        })),
      })),
    }
  }

  async generateBillingLetter() {
    const id = this.fileId()
    if (!id) {
      toast.error('No LIBI billing file loaded')
      return
    }
    this.generatingLetter.set(true)
    try {
      const result = await this.libiBilling.generateLetter(id, this.selectedYear(), this.selectedMonth())
      window.open(result.editUrl, '_blank')
      toast.success('LIBI billing letter generated')
    } catch (err: any) {
      console.error(err)
      toast.error(err?.error?.message || 'Failed to generate LIBI billing letter')
    } finally {
      this.generatingLetter.set(false)
    }
  }

  openInSharePoint() {
    const url = this.editUrl()
    if (url) window.open(url, '_blank')
  }

  goToDashboard() {
    this.router.navigate(['/dashboard'])
  }

  retry() {
    this.step.set('setup')
  }
}
