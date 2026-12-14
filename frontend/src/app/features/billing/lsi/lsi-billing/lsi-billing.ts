import { Component, computed, inject, signal } from '@angular/core'
import { FormsModule } from '@angular/forms'
import { MatButtonModule } from '@angular/material/button'
import { MatCardModule } from '@angular/material/card'
import { MatFormFieldModule } from '@angular/material/form-field'
import { MatInputModule } from '@angular/material/input'
import { MatProgressSpinnerModule } from '@angular/material/progress-spinner'
import { MatSelectModule } from '@angular/material/select'
import { Router } from '@angular/router'
import { DateTime } from 'luxon'
import { toast } from 'ngx-sonner'
import { LsiBilling, LsiDisplayKind, LsiEmployeeKind, LsiRow, LsiSheet, LsiTablesResponse } from '@services/lsi-billing'

const LSI_FIELDS = [
  { key: 'workedDays', label: 'Worked Days', kinds: ['messenger'] as LsiEmployeeKind[] },
  { key: 'undertime', label: 'Total undertime', kinds: ['messenger', 'driver'] as LsiEmployeeKind[] },
  { key: 'regOt', label: 'Reg OT', kinds: ['messenger', 'driver'] as LsiEmployeeKind[] },
] as const

type LsiFieldKey = typeof LSI_FIELDS[number]['key']

function lsiParseTimeParts(value: string) {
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

function lsiTimePartsToMinutes(parts: { hours: number; minutes: number; seconds: number }) {
  return parts.hours * 60 + parts.minutes + parts.seconds / 60
}

function lsiFormatHms(totalMinutes: number) {
  const totalSeconds = Math.max(0, Math.round(Number(totalMinutes || 0) * 60))
  const hours = Math.floor(totalSeconds / 3600)
  const minutes = Math.floor((totalSeconds % 3600) / 60)
  const seconds = totalSeconds % 60
  return `${hours}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`
}

export function lsiEmployeeKindFor(name: string, position: string): LsiEmployeeKind | null {
  const hay = `${name || ''} ${position || ''}`.toLowerCase()
  if (hay.includes('messenger')) return 'messenger'
  if (hay.includes('driver')) return 'driver'
  return null
}

export function lsiDisplayKindFor(kind: LsiEmployeeKind | null, field: LsiFieldKey): LsiDisplayKind {
  if (field === 'undertime') return 'minutes'
  return 'hmsMinute'
}

export function lsiParseDisplayValue(value: string, kind: LsiEmployeeKind | null, field: LsiFieldKey) {
  const text = String(value ?? '').trim()
  if (!text) return null
  const displayKind = lsiDisplayKindFor(kind, field)
  const parts = lsiParseTimeParts(text)

  if (displayKind === 'minutes') {
    if (parts) return String(Math.round(lsiTimePartsToMinutes(parts)))
    if (/^\d+(\.\d+)?$/.test(text)) return String(Math.round(Number(text)))
    throw new Error('Invalid undertime. Use H:MM:SS or minutes.')
  }

  if (parts) return lsiFormatHms(Math.floor(lsiTimePartsToMinutes(parts)))
  if (/^\d+(\.\d+)?$/.test(text)) return lsiFormatHms(Math.floor(Number(text) * 60))
  throw new Error('Invalid time. Use H:MM or H:MM:SS.')
}

export function lsiFieldsForRow(row: Pick<LsiRow, 'employeeKind' | 'name' | 'position'>) {
  const kind = row.employeeKind || lsiEmployeeKindFor(row.name, row.position)
  return LSI_FIELDS.filter(field => !!kind && field.kinds.includes(kind))
}

@Component({
  selector: 'app-lsi-billing',
  imports: [
    FormsModule,
    MatButtonModule,
    MatCardModule,
    MatFormFieldModule,
    MatInputModule,
    MatProgressSpinnerModule,
    MatSelectModule,
  ],
  templateUrl: './lsi-billing.html',
  styleUrl: './lsi-billing.css',
})
export class LsiBillingComponent {
  private lsiBilling = inject(LsiBilling)
  private router = inject(Router)

  readonly code = 'LSI'
  readonly fields = LSI_FIELDS

  step = signal<'setup' | 'loading' | 'editing' | 'saving' | 'done'>('setup')
  selectedYear = signal(DateTime.now().year)
  selectedMonth = signal(DateTime.now().month)
  fileId = signal<string | null>(null)
  editUrl = signal<string | null>(null)
  fileName = signal('')
  sheet = signal<LsiSheet | null>(null)
  periodLabel = signal('')
  generatingLetter = signal(false)

  yearOptions = Array.from({ length: 5 }, (_, i) => DateTime.now().year - 2 + i)
  monthOptions = Array.from({ length: 12 }, (_, i) => ({
    value: i + 1,
    label: DateTime.fromObject({ month: i + 1 }).toFormat('MMMM'),
  }))

  rows = computed(() => this.sheet()?.rows ?? [])

  async generateBilling() {
    this.step.set('loading')
    try {
      const created = await this.lsiBilling.createBilling(this.code, {
        year: this.selectedYear(),
        month: this.selectedMonth(),
      })
      this.fileId.set(created.documentId)
      this.editUrl.set(created.editUrl)
      this.fileName.set(created.fileName)
      this.periodLabel.set(created.period.billingPeriodText)
      await this.loadTables(created.documentId)
      this.step.set('editing')
      toast.success('LSI billing worksheet ready')
    } catch (err: any) {
      console.error(err)
      toast.error(err?.error?.message || 'Failed to generate LSI billing')
      this.step.set('setup')
    }
  }

  private async loadTables(fileId: string) {
    const tables: LsiTablesResponse = await this.lsiBilling.getTables(fileId, this.selectedYear(), this.selectedMonth())
    this.periodLabel.set(tables.period.billingPeriodText)
    this.sheet.set(tables.sheet)
  }

  updateSoa(value: string) {
    const current = this.sheet()
    if (!current) return
    this.sheet.set({ ...current, soa: value })
  }

  updateBillingPeriod(value: string) {
    const current = this.sheet()
    if (!current) return
    this.sheet.set({ ...current, billingPeriod: value })
  }

  updateInput(rowIndex: number, field: LsiFieldKey, value: string) {
    this.patchInput(rowIndex, field, value)
  }

  commitInput(rowIndex: number, field: LsiFieldKey) {
    const row = this.sheet()?.rows[rowIndex]
    if (!row) return
    const current = row.inputs[field]?.value ?? ''
    if (!current.trim()) {
      this.patchInput(rowIndex, field, '')
      return
    }
    const kind = row.employeeKind || lsiEmployeeKindFor(row.name, row.position)
    try {
      const parsed = lsiParseDisplayValue(current, kind, field)
      this.patchInput(rowIndex, field, parsed ?? '')
    } catch (err: any) {
      toast.error(err?.message || 'Invalid time value')
    }
  }

  private patchInput(rowIndex: number, field: LsiFieldKey, value: string) {
    const sheet = this.sheet()
    if (!sheet) return
    const rows = sheet.rows.map((row, i) => {
      if (i !== rowIndex) return row
      const kind = row.employeeKind || lsiEmployeeKindFor(row.name, row.position)
      return {
        ...row,
        inputs: {
          ...row.inputs,
          [field]: {
            ...(row.inputs[field] ?? { address: '', rawValue: null, numberFormat: '[h]:mm:ss', amountRow: row.row, amountAddress: '' }),
            value,
            displayKind: lsiDisplayKindFor(kind, field),
          },
        },
      }
    })
    this.sheet.set({ ...sheet, rows })
  }

  fieldVisible(row: LsiRow, field: LsiFieldKey) {
    const kind = row.employeeKind || lsiEmployeeKindFor(row.name, row.position)
    return !!kind && LSI_FIELDS.some(f => f.key === field && f.kinds.includes(kind))
  }

  fieldPlaceholder(_kind: LsiEmployeeKind | null, field: LsiFieldKey) {
    if (field === 'workedDays') return '8:00'
    if (field === 'undertime') return '4:00:00'
    return '0:00:00'
  }

  async save() {
    const id = this.fileId()
    const sheet = this.sheet()
    if (!id || !sheet) {
      toast.error('No LSI billing file loaded')
      return
    }
    this.step.set('saving')
    try {
      await this.lsiBilling.saveTables(id, {
        year: this.selectedYear(),
        month: this.selectedMonth(),
        sheet: this.serializeSheet(sheet),
      })
      this.step.set('done')
      toast.success('LSI billing saved')
    } catch (err: any) {
      console.error(err)
      toast.error(err?.error?.message || 'Failed to save LSI billing')
      this.step.set('editing')
    }
  }

  private serializeSheet(sheet: LsiSheet) {
    return {
      soa: sheet.soa,
      billingPeriod: sheet.billingPeriod,
      rows: sheet.rows.map(row => {
        const kind = row.employeeKind || lsiEmployeeKindFor(row.name, row.position)
        const fields = LSI_FIELDS.filter(field => !!kind && field.kinds.includes(kind))
        return {
          row: row.row,
          name: row.name,
          position: row.position,
          employeeKind: (kind || row.employeeKind) as LsiEmployeeKind,
          inputs: Object.fromEntries(fields.map(field => {
            const raw = row.inputs[field.key]?.value || ''
            let value = raw
            if (raw.trim()) {
              try { value = lsiParseDisplayValue(raw, kind, field.key) ?? '' }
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
        }
      }),
    }
  }

  async generateBillingLetter() {
    const id = this.fileId()
    if (!id) {
      toast.error('No LSI billing file loaded')
      return
    }
    this.generatingLetter.set(true)
    try {
      const result = await this.lsiBilling.generateLetter(id, this.selectedYear(), this.selectedMonth())
      window.open(result.editUrl, '_blank')
      toast.success('LSI billing letter generated')
    } catch (err: any) {
      console.error(err)
      toast.error(err?.error?.message || 'Failed to generate LSI billing letter')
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
