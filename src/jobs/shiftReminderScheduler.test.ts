import { MongoMemoryServer } from 'mongodb-memory-server'
import { MongoClient, ObjectId } from 'mongodb'
import dayjs from 'dayjs'
import { currentReminderTick, runShiftReminderTick } from './shiftReminderScheduler'
import { DatabaseService } from '~/services/database.service'
import databaseService from '~/services/database.service'
import notificationService, { notificationEventEmitter } from '~/services/notification.service'

let server: MongoMemoryServer
let client: MongoClient
beforeAll(async () => { server = await MongoMemoryServer.create(); client = await MongoClient.connect(server.getUri()) }, 30000)
afterAll(async () => { await client?.close(); await server?.stop() })

const config = { _id: 'global', enabled: true, requiredDays: 2, deadlineDay: 0, deadlineTime: '20:30', frequencyMinutes: 60 }
test('deadline is VN wall time and missed ticks are not replayed', () => {
  expect(currentReminderTick(config, new Date('2026-11-15T12:29:59Z'))).toBeNull()
  expect(currentReminderTick(config, new Date('2026-11-15T12:30:20Z'))).toEqual({ week: '2026-11-16', tick: '2026-11-15T12:30:00.000Z' })
  expect(currentReminderTick(config, new Date('2026-11-15T12:31:00Z'))).toBeNull()
  expect(currentReminderTick(config, new Date('2026-11-15T13:30:00Z'))).toEqual({ week: '2026-11-16', tick: '2026-11-15T13:30:00.000Z' })
})

test('after deadline notifies staff with zero registrations and staff registered below the requirement', async () => {
  const db = client.db('overdue_shift_reminder_cases')
  const store = new DatabaseService(client, db).shiftReminderSchedulerStore
  const none = new ObjectId(), partial = new ObjectId(), complete = new ObjectId()
  await db.collection('users').insertMany([none, partial, complete].map(_id => ({ _id, role: 'staff' })))
  await db.collection('shift_reminder_config').insertOne({ ...config, requiredDays: 5 } as any)
  await db.collection('employee_schedules').insertMany([
    ...['2026-11-16', '2026-11-17', '2026-11-18'].map(date => ({ userId: partial, date: dayjs(date).startOf('day').toDate(), status: 'pending' })),
    ...['2026-11-16', '2026-11-17', '2026-11-18', '2026-11-19', '2026-11-20'].map(date => ({ userId: complete, date: dayjs(date).startOf('day').toDate(), status: 'approved' }))
  ])
  const getter = jest.spyOn(databaseService, 'notifications', 'get').mockReturnValue(db.collection('notifications') as any)
  try {
    await runShiftReminderTick(store, notificationService.createNotification.bind(notificationService), new Date('2026-11-15T14:30:20Z'), async () => {})
    const notifications = await db.collection('notifications').find().toArray()
    expect(notifications).toHaveLength(2)
    expect(notifications.find(n => n.userId.equals(none))?.body).toContain('0/5')
    expect(notifications.find(n => n.userId.equals(partial))?.body).toContain('3/5')
    expect(notifications.some(n => n.userId.equals(complete))).toBe(false)
  } finally { getter.mockRestore() }
})

test('concurrent instances persist one notification for eligible staff only, respecting progress and zero override', async () => {
  const db = client.db('shift_reminder_scheduler_test')
  const store = new DatabaseService(client, db).shiftReminderSchedulerStore
  expect(() => store.collection('payments')).toThrow('PROTECTED_COLLECTION')
  const staff = new ObjectId(), exempt = new ObjectId(), customer = new ObjectId(), done = new ObjectId(), banned = new ObjectId()
  await db.collection('users').insertMany([{ _id: staff, role: 'staff' }, { _id: exempt, role: 'staff' }, { _id: customer, role: 'user' }, { _id: done, role: 'staff' }, { _id: banned, role: 'staff', verify: 2 }])
  await db.collection('shift_reminder_config').insertOne(config as any)
  await db.collection('shift_reminder_overrides').insertOne({ _id: `${exempt}:2026-11-16` as any, requiredDays: 0 })
  await db.collection('employee_schedules').insertMany(['2026-11-16', '2026-11-17'].map(date => ({ userId: done, date: dayjs(date).startOf('day').toDate(), status: 'pending' })))
  const getter = jest.spyOn(databaseService, 'notifications', 'get').mockReturnValue(db.collection('notifications') as any)
  const event = jest.fn()
  notificationEventEmitter.on('notification_created', event)
  try {
    const notify = notificationService.createNotification.bind(notificationService)
    const now = new Date('2026-11-15T11:30:20Z')
    await Promise.all([runShiftReminderTick(store, notify, now), runShiftReminderTick(store, notify, now)])
    await runShiftReminderTick(store, notify, now)
    const notifications = await db.collection('notifications').find().toArray()
    expect(notifications).toHaveLength(1)
    expect(notifications[0]).toMatchObject({ userId: staff, type: 'shift_registration_reminder', data: { week: '2026-11-16' } })
    expect(event).toHaveBeenCalledTimes(1)
    const afterDeadline = new Date('2026-11-15T14:30:20Z')
    await Promise.all([runShiftReminderTick(store, notify, afterDeadline), runShiftReminderTick(store, notify, afterDeadline)])
    await runShiftReminderTick(store, notify, afterDeadline)
    expect(await db.collection('notifications').countDocuments()).toBe(2)
    expect(event).toHaveBeenCalledTimes(2)
    await db.collection('employee_schedules').insertMany(['2026-11-16', '2026-11-17'].map(date => ({ userId: staff, date: dayjs(date).startOf('day').toDate(), status: 'approved' })))
    await runShiftReminderTick(store, notify, new Date('2026-11-15T15:30:20Z'))
    expect(await db.collection('notifications').countDocuments()).toBe(2)
    await db.collection('employee_schedules').deleteMany({ userId: staff })
    await db.collection('shift_reminder_config').updateOne({ _id: 'global' as any }, { $set: { enabled: false } })
    await runShiftReminderTick(store, notify, new Date('2026-11-15T16:30:20Z'))
    expect(await db.collection('notifications').countDocuments()).toBe(2)
  } finally { getter.mockRestore(); notificationEventEmitter.off('notification_created', event) }
})
