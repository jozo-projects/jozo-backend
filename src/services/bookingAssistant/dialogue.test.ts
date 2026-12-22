import dayjs from 'dayjs'
import { normalizeDraft, normalizeName, normalizePhone, isConfirmation, nextQuestion, extractContact, extractSimpleBooking, toLegacyBookingTime, ZONE } from './dialogue'
import { reserveCost, promptFor, MONTHLY_MICRO_USD } from './model'

describe('booking assistant deterministic guardrails', () => {
  const now = new Date('2026-12-20T01:00:00.000Z')
  test('uses room mapping and local times, requires complete fields', () => {
    const d = normalizeDraft({ peopleCount: 2, startTime: '2026-12-20 19:30:00', durationMinutes: 120 }, now)
    expect(d.roomType).toBe('Medium')
    expect(d.endTime).toBe('2026-12-20 21:30:00')
    expect(nextQuestion(d)).toContain('tên')
    expect(normalizeDraft({ peopleCount: 6 }, now).roomType).toBe('Large')
    expect(normalizeDraft({ peopleCount: 11 }, now).roomType).toBeUndefined()
  })
  test('rejects past, near, invalid date/time and durations', () => {
    for (const startTime of ['2026-12-19 19:30:00', '2026-12-20 08:10:00', '2026-99-99 10:00:00', '2026-12-20T19:30:00Z']) {
      expect(normalizeDraft({ peopleCount: 2, startTime, durationMinutes: 120 }, now).startTime).toBeUndefined()
    }
    expect(normalizeDraft({ peopleCount: 2, startTime: '2026-12-20 19:30:00', durationMinutes: 29 }, now).endTime).toBeUndefined()
  })
  test('only whole confirmation and valid Vietnamese phone/name', () => {
    expect(isConfirmation('OK')).toBe(true)
    expect(isConfirmation('Xác nhận đặt phòng')).toBe(true)
    expect(isConfirmation('ok nhưng đổi giờ')).toBe(false)
    expect(normalizePhone('sđt 090 123 4567')).toBe('0901234567')
    expect(normalizePhone('123')).toBeUndefined()
    expect(normalizeName('Nguyễn Văn An')).toBe('Nguyễn Văn An')
    expect(normalizeName('ok')).toBeUndefined()
  })
  test('wire dates match the historical private-box parser, including midnight rollover', () => {
    expect(dayjs.tz(toLegacyBookingTime('2026-12-20 19:30:00'), ZONE).format('YYYY-MM-DD HH:mm:ss')).toBe('2026-12-20 19:30:00')
    expect(dayjs.tz(toLegacyBookingTime('2026-12-21 00:30:00'), ZONE).format('YYYY-MM-DD HH:mm:ss')).toBe('2026-12-21 00:30:00')
  })
  test('extracts name/phone from a combined reply without sending PII to provider', () => {
    const c = extractContact('2 tiếng, tên Quang, số điện thoại 0900000000, hát')
    expect(c.fields).toEqual({ customerName: 'Quang', customerPhone: '0900000000' })
    expect(c.rest).not.toMatch(/Quang|0900000000/)
    expect(extractSimpleBooking(c.rest.replace(/,+/g, ','))).toBeDefined()
    expect(normalizeName('thời tiết hôm nay')).toBeUndefined()
  })
  test('does not put stored private name/phone into model prompt and reserves bounded budget', () => {
    const prompt = promptFor('Đặt 2 người', { customerName: 'Nguyễn An', customerPhone: '0901234567' })
    expect(prompt).not.toContain('Nguyễn An')
    expect(prompt).not.toContain('0901234567')
    expect(reserveCost(prompt)).toBeGreaterThan(0)
    expect(reserveCost(prompt)).toBeLessThan(MONTHLY_MICRO_USD)
  })
})
