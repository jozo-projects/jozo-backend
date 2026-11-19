import dayjs from 'dayjs'
import { EmployeeScheduleStatus } from '~/constants/enum'

const COUNTED_STATUSES: ReadonlySet<string> = new Set([
  EmployeeScheduleStatus.Pending,
  EmployeeScheduleStatus.Approved,
  EmployeeScheduleStatus.InProgress,
  EmployeeScheduleStatus.Completed,
  EmployeeScheduleStatus.Absent
])

/** Count registrations, not worked shifts. Input must already be restricted to the target week. */
export function countRegisteredDays(schedules: Array<{ date: Date; status: string }>): number {
  const days = new Set<string>()
  for (const { date, status } of schedules) {
    if (!COUNTED_STATUSES.has(status) || Number.isNaN(date.getTime())) continue
    // Match the process-local calendar used when creating and listing schedules.
    days.add(dayjs(date).format('YYYY-MM-DD'))
  }
  return days.size
}
