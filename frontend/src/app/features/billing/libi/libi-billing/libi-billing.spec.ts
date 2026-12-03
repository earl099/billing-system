import { libiDisplayKindFor, libiParseDisplayValue } from './libi-billing'

describe('LIBI billing time conversion', () => {
  it('converts undertime to total minutes for both roles', () => {
    expect(libiParseDisplayValue('4:00:00', 'office', 'undertime')).toBe('240')
    expect(libiParseDisplayValue('1:00:00', 'driver', 'undertime')).toBe('60')
    expect(libiParseDisplayValue('0:30:00', 'office', 'undertime')).toBe('30')
  })

  it('floors office overtime to 30-minute intervals as decimal hours', () => {
    expect(libiParseDisplayValue('1:30:00', 'office', 'regOt')).toBe('1.5')
    expect(libiParseDisplayValue('1:45:00', 'office', 'restdOt')).toBe('1.5')
    expect(libiParseDisplayValue('1:29:00', 'office', 'rotNd')).toBe('1')
    expect(libiParseDisplayValue('0:29:00', 'office', 'regOt')).toBe('0')
  })

  it('keeps driver overtime as per-minute [hh]:mm:ss', () => {
    expect(libiParseDisplayValue('1:30:00', 'driver', 'regOt')).toBe('1:30:00')
    expect(libiParseDisplayValue('1:30:45', 'driver', 'restdOt')).toBe('1:30:00')
    expect(libiParseDisplayValue('0:45:00', 'driver', 'rotNd')).toBe('0:45:00')
  })

  it('maps display kinds by role and field', () => {
    expect(libiDisplayKindFor('office', 'undertime')).toBe('minutes')
    expect(libiDisplayKindFor('driver', 'undertime')).toBe('minutes')
    expect(libiDisplayKindFor('office', 'regOt')).toBe('decimalHours30')
    expect(libiDisplayKindFor('driver', 'regOt')).toBe('hmsMinute')
  })
})
