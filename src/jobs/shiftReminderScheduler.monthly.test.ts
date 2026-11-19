import { MongoMemoryServer } from 'mongodb-memory-server'
import { MongoClient, ObjectId } from 'mongodb'
import dayjs from 'dayjs'
import { currentReminderTick, runShiftReminderTick } from './shiftReminderScheduler'
import { DatabaseService } from '~/services/database.service'

const config = { _id: 'global', enabled: true, period: 'month' as const, monthlyDeadlineDay: 31, requiredDays: 3, deadlineDay: 0, deadlineTime: '20:30', frequencyMinutes: 10080 }
let server: MongoMemoryServer
let client: MongoClient
beforeAll(async () => { server = await MongoMemoryServer.create(); client = await MongoClient.connect(server.getUri()) }, 30000)
afterAll(async () => { await client?.close(); await server?.stop() })

test('clamps monthly deadline to leap February and switches target at Vietnam month boundary', () => {
  expect(currentReminderTick(config, new Date('2024-02-29T13:30:00Z'))).toEqual({ week: '2024-03-01', tick: '2024-02-29T13:30:00.000Z' })
  expect(currentReminderTick(config, new Date('2024-02-22T13:30:00Z'))).toEqual({ week: '2024-03-01', tick: '2024-02-22T13:30:00.000Z' })
  expect(currentReminderTick(config, new Date('2024-03-07T13:30:00Z'))).toBeNull()
})

test('monthly cadence continues after deadline until the Vietnam month switches', () => {
  const hourly = { ...config, monthlyDeadlineDay: 15, frequencyMinutes: 60 }
  expect(currentReminderTick(hourly, new Date('2025-04-15T12:30:00Z'))?.week).toBe('2025-05-01')
  expect(currentReminderTick(hourly, new Date('2025-04-15T13:30:00Z'))?.week).toBe('2025-05-01')
  expect(currentReminderTick(hourly, new Date('2025-04-15T14:30:00Z'))?.week).toBe('2025-05-01')
  expect(currentReminderTick(hourly, new Date('2025-04-30T16:30:00Z'))?.week).toBe('2025-05-01')
  expect(currentReminderTick(hourly, new Date('2025-04-30T17:30:00Z'))?.week).toBe('2025-06-01')
})

test('monthly scheduler counts unique valid days, uses monthly overrides and claims once across instances', async () => {
  const db = client.db('monthly_scheduler')
  const store = new DatabaseService(client, db).shiftReminderSchedulerStore
  const staff = new ObjectId(), exempt = new ObjectId(), done = new ObjectId()
  await db.collection('users').insertMany([staff, exempt, done].map(_id => ({ _id, role: 'staff' })))
  await db.collection('shift_reminder_config').insertOne(config as any)
  await db.collection('shift_reminder_overrides').insertMany([{ _id: `${exempt}:month:2024-03-01` as any, requiredDays: 0 }, { _id: `${staff}:2024-03-01` as any, requiredDays: 0 }])
  await db.collection('employee_schedules').insertMany([
    ...['2024-03-01', '2024-03-01', '2024-03-02'].map(date => ({ userId: staff, date: dayjs(date).toDate(), status: 'pending' })),
    ...['2024-03-01', '2024-03-02', '2024-03-31'].map(date => ({ userId: done, date: dayjs(date).toDate(), status: 'approved' }))
  ])
  const notify = jest.fn().mockResolvedValue(undefined)
  const push = jest.fn().mockResolvedValue(undefined)
  const now = new Date('2024-02-29T13:30:20Z')
  await Promise.all([runShiftReminderTick(store, notify, now, push), runShiftReminderTick(store, notify, now, push)])
  expect(notify).toHaveBeenCalledTimes(1)
  expect(notify.mock.calls[0][0]).toBe(staff.toHexString())
  expect(notify.mock.calls[0][2]).toContain('2/3')
  expect(notify.mock.calls[0][4]).toMatchObject({ month: '2024-03-01' })
  expect(await db.collection('shift_reminder_claims').countDocuments()).toBe(1)
})
