import { currentReminderTick } from './shiftReminderScheduler'

const config = { _id: 'global', enabled: true, requiredDays: 2, deadlineDay: 0, deadlineTime: '20:30', frequencyMinutes: 60 }

test('uses the same cadence before, at and after the Vietnam deadline without replaying missed ticks', () => {
  expect(currentReminderTick(config, new Date('2026-11-15T12:30:20Z'))).toEqual({ week: '2026-11-16', tick: '2026-11-15T12:30:00.000Z' })
  expect(currentReminderTick(config, new Date('2026-11-15T13:30:00Z'))).toEqual({ week: '2026-11-16', tick: '2026-11-15T13:30:00.000Z' })
  expect(currentReminderTick(config, new Date('2026-11-15T14:30:20Z'))).toEqual({ week: '2026-11-16', tick: '2026-11-15T14:30:00.000Z' })
  expect(currentReminderTick(config, new Date('2026-11-15T14:31:00Z'))).toBeNull()
})

test('ends the target week window at Vietnam Monday and switches to the following week', () => {
  const hourly = { ...config, deadlineTime: '23:00' }
  expect(currentReminderTick(hourly, new Date('2026-11-15T16:00:00Z'))).toEqual({ week: '2026-11-16', tick: '2026-11-15T16:00:00.000Z' })
  expect(currentReminderTick(hourly, new Date('2026-11-15T17:00:00Z'))).toEqual({ week: '2026-11-23', tick: '2026-11-15T17:00:00.000Z' })
})

test('monthly cadence targets the next calendar month across leap day and the Vietnam boundary', () => {
  const monthly = { ...config, period: 'month' as const, monthlyDeadlineDay: 28, deadlineTime: '00:00', frequencyMinutes: 1440 }
  expect(currentReminderTick(monthly, new Date('2024-02-28T17:00:00Z'))).toEqual({ week: '2024-03-01', tick: '2024-02-28T17:00:00.000Z' })
  expect(currentReminderTick(monthly, new Date('2024-02-29T17:00:00Z'))).toEqual({ week: '2024-04-01', tick: '2024-02-29T17:00:00.000Z' })
})
