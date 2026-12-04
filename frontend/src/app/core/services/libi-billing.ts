import { HttpClient } from '@angular/common/http'
import { inject, Injectable } from '@angular/core'
import { environment } from '@env/environment.prod'
import { firstValueFrom } from 'rxjs'

export interface LibiPeriod {
  year: number
  month: number
  monthName: string
  shortMonth: string
  label: string
  billingPeriodText: string
}

export type LibiDisplayKind = 'minutes' | 'decimalHours30' | 'hmsMinute' | 'hms'

export interface LibiInputCell {
  address: string
  value: string
  rawValue: number | string | null
  numberFormat: string
  amountRow: number
  amountAddress: string
  semantic?: 'dayFraction' | 'minutes'
  displayKind?: LibiDisplayKind
}

export interface LibiRow {
  row: number
  name: string
  position: string
  payrollPeriod: string
  inputs: Record<string, LibiInputCell>
}

export interface LibiSheet {
  name: string
  role: 'office' | 'driver'
  address: string
  headerRow: number
  billingPeriod: string
  soa: string
  rows: LibiRow[]
  fieldColumns: Record<string, string>
}

export interface LibiTablesResponse {
  fileId: string
  period: LibiPeriod
  sheets: Partial<Record<'office' | 'driver', LibiSheet>>
}

export interface LibiCreateResponse {
  documentId: string
  editUrl: string
  fileName: string
  period: LibiPeriod
  sheets: { office?: string; driver?: string }
}

export interface LibiSavePayload {
  year: number
  month: number
  sheets: Partial<Record<'office' | 'driver', {
    soa: string
    billingPeriod: string
    rows: Array<{
      row: number
      inputs: Record<string, { address: string; value: string; semantic?: 'dayFraction' | 'minutes' }>
    }>
  }>>
}

export interface LibiLetterResponse {
  documentId: string
  editUrl: string
  fileName: string
}

@Injectable({ providedIn: 'root' })
export class LibiBilling {
  private http = inject(HttpClient)
  private apiUrl = environment.apiUrl

  async createBilling(code: string, payload: { year: number; month: number }): Promise<LibiCreateResponse> {
    return firstValueFrom(this.http.post<LibiCreateResponse>(`${this.apiUrl}/editor/create/${code}/libi`, payload))
  }

  async getTables(fileId: string, year: number, month: number): Promise<LibiTablesResponse> {
    return firstValueFrom(this.http.get<LibiTablesResponse>(`${this.apiUrl}/editor/libi/${fileId}/tables`, {
      params: { year, month }
    }))
  }

  async saveTables(fileId: string, payload: LibiSavePayload): Promise<any> {
    return firstValueFrom(this.http.patch<any>(`${this.apiUrl}/editor/libi/${fileId}/save`, payload))
  }

  async generateLetter(fileId: string, year: number, month: number): Promise<LibiLetterResponse> {
    return firstValueFrom(this.http.post<LibiLetterResponse>(`${this.apiUrl}/editor/libi/${fileId}/letter`, { year, month }))
  }
}
