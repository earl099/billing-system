import { HttpClient } from '@angular/common/http'
import { inject, Injectable } from '@angular/core'
import { environment } from '@env/environment.prod'
import { firstValueFrom } from 'rxjs'

export interface LsiPeriod {
  year: number
  month: number
  monthName: string
  shortMonth: string
  label: string
  billingPeriodText: string
}

export type LsiDisplayKind = 'minutes' | 'hmsMinute' | 'hms'
export type LsiEmployeeKind = 'messenger' | 'driver'

export interface LsiInputCell {
  address: string
  value: string
  rawValue: number | string | null
  numberFormat: string
  amountRow: number
  amountAddress: string
  semantic?: 'dayFraction' | 'minutes'
  displayKind?: LsiDisplayKind
}

export interface LsiRow {
  row: number
  name: string
  position: string
  payrollPeriod: string
  employeeKind: LsiEmployeeKind
  inputs: Record<string, LsiInputCell>
}

export interface LsiSheet {
  name: string
  address: string
  headerRow: number
  billingPeriod: string
  soa: string
  rows: LsiRow[]
  fieldColumns: Record<string, string>
}

export interface LsiTablesResponse {
  fileId: string
  period: LsiPeriod
  sheet: LsiSheet
}

export interface LsiCreateResponse {
  documentId: string
  editUrl: string
  fileName: string
  period: LsiPeriod
  sheetName: string
}

export interface LsiSavePayload {
  year: number
  month: number
  sheet: {
    soa: string
    billingPeriod: string
    rows: Array<{
      row: number
      name: string
      position: string
      employeeKind: LsiEmployeeKind
      inputs: Record<string, { address: string; value: string; semantic?: 'dayFraction' | 'minutes' }>
    }>
  }
}

export interface LsiLetterResponse {
  documentId: string
  editUrl: string
  fileName: string
}

@Injectable({ providedIn: 'root' })
export class LsiBilling {
  private http = inject(HttpClient)
  private apiUrl = environment.apiUrl

  async createBilling(code: string, payload: { year: number; month: number }): Promise<LsiCreateResponse> {
    return firstValueFrom(this.http.post<LsiCreateResponse>(`${this.apiUrl}/editor/create/${code}/lsi`, payload))
  }

  async getTables(fileId: string, year: number, month: number): Promise<LsiTablesResponse> {
    return firstValueFrom(this.http.get<LsiTablesResponse>(`${this.apiUrl}/editor/lsi/${fileId}/tables`, {
      params: { year, month }
    }))
  }

  async saveTables(fileId: string, payload: LsiSavePayload): Promise<any> {
    return firstValueFrom(this.http.patch<any>(`${this.apiUrl}/editor/lsi/${fileId}/save`, payload))
  }

  async generateLetter(fileId: string, year: number, month: number): Promise<LsiLetterResponse> {
    return firstValueFrom(this.http.post<LsiLetterResponse>(`${this.apiUrl}/editor/lsi/${fileId}/letter`, { year, month }))
  }
}
