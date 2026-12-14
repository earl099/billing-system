import { lsiDisplayKindFor, lsiEmployeeKindFor, lsiFieldsForRow, lsiParseDisplayValue } from './lsi-billing'

describe('LSI billing input rules', () => {
  it('detects employee kind from name/position', () => {
    expect(lsiEmployeeKindFor('Juan Dela Cruz', 'Motorized Messenger')).toBe('messenger')
    expect(lsiEmployeeKindFor('Pedro Santos', 'Driver')).toBe('driver')
    expect(lsiEmployeeKindFor('Ana', 'Staff')).toBeNull()
  })

  it('accepts messenger worked days as hh:mm and normalizes to hh:mm:ss', () => {
    expect(lsiParseDisplayValue('8:00', 'messenger', 'workedDays')).toBe('8:00:00')
    expect(lsiParseDisplayValue('08:30', 'messenger', 'workedDays')).toBe('8:30:00')
    expect(lsiParseDisplayValue('8:00:00', 'messenger', 'workedDays')).toBe('8:00:00')
  })

  it('gives messenger undertime and overtime inputs alongside worked days', () => {
    const keys = lsiFieldsForRow({ employeeKind: 'messenger', name: 'Juan', position: 'Motorized Messenger' }).map(f => f.key)
    expect(keys).toContain('workedDays')
    expect(keys).toContain('undertime')
    expect(keys).toContain('regOt')
    expect(lsiParseDisplayValue('4:00:00', 'messenger', 'undertime')).toBe('240')
    expect(lsiParseDisplayValue('1:30:00', 'messenger', 'regOt')).toBe('1:30:00')
    expect(lsiDisplayKindFor('messenger', 'undertime')).toBe('minutes')
    expect(lsiDisplayKindFor('messenger', 'regOt')).toBe('hmsMinute')
  })

  it('keeps driver undertime as minutes and reg OT as hh:mm:ss', () => {
    expect(lsiParseDisplayValue('4:00:00', 'driver', 'undertime')).toBe('240')
    expect(lsiParseDisplayValue('1:30:00', 'driver', 'regOt')).toBe('1:30:00')
  })

  it('maps display kinds by field', () => {
    expect(lsiDisplayKindFor('messenger', 'workedDays')).toBe('hmsMinute')
    expect(lsiDisplayKindFor('driver', 'undertime')).toBe('minutes')
    expect(lsiDisplayKindFor('driver', 'regOt')).toBe('hmsMinute')
  })
})
