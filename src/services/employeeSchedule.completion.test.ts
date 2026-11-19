import { ObjectId } from 'mongodb'
import { EmployeeScheduleStatus, ShiftType } from '~/constants/enum'
import databaseService from './database.service'
import employeeScheduleService from './employeeSchedule.service'

jest.mock('./database.service', () => ({ __esModule: true, default: { employeeSchedules: { findOne: jest.fn(), updateOne: jest.fn() }, users: { findOne: jest.fn() } } }))
jest.mock('./notification.service', () => ({ __esModule: true, default: { formatMessage: jest.fn(), createNotification: jest.fn() } }))

const id = new ObjectId().toString()
const admin = new ObjectId().toString()
const schedules = databaseService.employeeSchedules as any
const users = databaseService.users as any
const base = { _id: new ObjectId(id), userId: new ObjectId(), date: new Date('2026-11-18T17:00:00Z'), shiftType: ShiftType.Shift1, status: EmployeeScheduleStatus.Approved }

beforeEach(() => {
  jest.useFakeTimers()
  jest.clearAllMocks()
  schedules.findOne.mockResolvedValue(base)
  schedules.updateOne.mockResolvedValue({ modifiedCount: 1 })
  users.findOne.mockResolvedValue({ name: 'Admin' })
})
afterEach(() => jest.useRealTimers())

const complete = (method: string) => method === 'manual'
  ? employeeScheduleService.markCompleted(id, admin)
  : employeeScheduleService.updateScheduleStatus(id, admin, { status: EmployeeScheduleStatus.Completed })

test('automatic completion does not overwrite a schedule changed after reading it', async () => {
  jest.setSystemTime(new Date('2026-11-19T08:00:00Z'))
  schedules.find = jest.fn().mockReturnValue({ limit: () => ({ toArray: async () => [{ ...base, status: EmployeeScheduleStatus.InProgress }] }) })
  schedules.updateOne.mockResolvedValue({ matchedCount: 0, modifiedCount: 0 })
  schedules.updateMany = jest.fn().mockResolvedValue({ modifiedCount: 1 })
  await expect(employeeScheduleService.autoCompleteShifts()).resolves.toBe(0)
  expect(schedules.updateOne.mock.calls[0][0]).toMatchObject({ date: base.date, status: EmployeeScheduleStatus.InProgress })
})

describe.each(['manual', 'status'])('%s completion', (method) => {
  test('rejects before scheduled Vietnam end even with a prior actual completion timestamp', async () => {
    jest.setSystemTime(new Date('2026-11-19T06:59:59.999Z'))
    schedules.findOne.mockResolvedValue({ ...base, completedAt: new Date('2026-11-19T05:00:00Z') })
    await expect(complete(method)).rejects.toMatchObject({ status: 400, message: expect.stringMatching(/kết thúc/i) })
    expect(schedules.updateOne).not.toHaveBeenCalled()
  })

  test('allows exactly at scheduled end', async () => {
    jest.setSystemTime(new Date('2026-11-19T07:00:00Z'))
    await expect(complete(method)).resolves.toBe(1)
  })

  test('returns a conflict if the schedule changes before the completion write', async () => {
    jest.setSystemTime(new Date('2026-11-19T07:00:00Z'))
    schedules.updateOne.mockResolvedValue({ matchedCount: 0, modifiedCount: 0 })
    await expect(complete(method)).rejects.toMatchObject({ status: 409 })
    expect(schedules.updateOne.mock.calls[0][0]).toMatchObject({ date: base.date, status: base.status, shiftType: base.shiftType })
  })

  test('respects custom overnight end on the following Vietnam day', async () => {
    schedules.findOne.mockResolvedValue({ ...base, customStartTime: '22:00', customEndTime: '02:30' })
    jest.setSystemTime(new Date('2026-11-19T19:29:59Z'))
    await expect(complete(method)).rejects.toMatchObject({ status: 400 })
    jest.setSystemTime(new Date('2026-11-19T19:30:00Z'))
    await expect(complete(method)).resolves.toBe(1)
  })

  test('respects an overnight salary snapshot spanning midnight', async () => {
    const hourlyShiftMap = Object.fromEntries([22, 23, 0, 1, 2].map(h => [String(h), ShiftType.Shift1]))
    schedules.findOne.mockResolvedValue({ ...base, salarySnapshot: { hourlyShiftMap } })
    jest.setSystemTime(new Date('2026-11-19T19:59:59Z'))
    await expect(complete(method)).rejects.toMatchObject({ status: 400 })
    jest.setSystemTime(new Date('2026-11-19T20:00:00Z'))
    await expect(complete(method)).resolves.toBe(1)
  })
})
