import dayjs from 'dayjs'
import { EmployeeScheduleStatus as Status } from '~/constants/enum'
import { countRegisteredDays } from './shiftReminderProgress'

describe('shift reminder progress', () => {
  it('counts distinct local calendar days with at least one non-cancelled, non-rejected registration', () => {
    expect(countRegisteredDays([
      { date: dayjs('2026-11-16').toDate(), status: Status.Pending },
      { date: dayjs('2026-11-16').toDate(), status: Status.Cancelled },
      { date: dayjs('2026-11-17').toDate(), status: Status.Rejected },
      { date: dayjs('2026-11-18').toDate(), status: Status.Absent },
      { date: dayjs('2026-11-18').add(1, 'hour').toDate(), status: Status.Approved }
    ])).toBe(2)
  })

  it('ignores unknown statuses instead of silently counting them', () => {
    expect(countRegisteredDays([{ date: new Date('2026-11-16T00:00:00Z'), status: 'unknown' }])).toBe(0)
  })
})
