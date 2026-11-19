import { MongoMemoryServer } from 'mongodb-memory-server'
import { MongoClient, ObjectId } from 'mongodb'
import { runShiftReminderTick } from './shiftReminderScheduler'

test('a failed notification attempt remains claimed after restart, avoiding duplicates at the cost of delivery', async () => {
  const server = await MongoMemoryServer.create()
  const client = await MongoClient.connect(server.getUri())
  try {
    const db = client.db('failure')
    await db.collection('users').insertMany([{ _id: new ObjectId(), role: 'staff' }, { _id: new ObjectId(), role: 'staff' }])
    await db.collection('shift_reminder_config').insertOne({ _id: 'global' as any, enabled: true, requiredDays: 1, deadlineDay: 0, deadlineTime: '20:30', frequencyMinutes: 60 })
    const notify = jest.fn().mockRejectedValueOnce(new Error('uncertain')).mockResolvedValue(undefined)
    const now = new Date('2026-11-15T12:30:20Z')
    await runShiftReminderTick(db, notify, now)
    await runShiftReminderTick(db, notify, now)
    expect(notify).toHaveBeenCalledTimes(2)
    expect(await db.collection('shift_reminder_claims').countDocuments()).toBe(2)
  } finally { await client.close(); await server.stop() }
}, 30000)

test('push follows successful in-app creation, cannot stop other users, and never retries a claimed tick', async () => {
  const server = await MongoMemoryServer.create()
  const client = await MongoClient.connect(server.getUri())
  try {
    const db = client.db('push_failure')
    await db.collection('users').insertMany([{ _id: new ObjectId(), role: 'staff' }, { _id: new ObjectId(), role: 'staff' }])
    await db.collection('shift_reminder_config').insertOne({ _id: 'global' as any, enabled: true, requiredDays: 1, deadlineDay: 0, deadlineTime: '20:30', frequencyMinutes: 60 })
    const order: string[] = []
    const notify = jest.fn(async () => { order.push('in-app') })
    const push = jest.fn(async () => { order.push('push'); throw new Error('offline') })
    const now = new Date('2026-11-15T12:30:20Z')
    await Promise.all([runShiftReminderTick(db, notify, now, push), runShiftReminderTick(db, notify, now, push)])
    await runShiftReminderTick(db, notify, now, push)
    expect(notify).toHaveBeenCalledTimes(2); expect(push).toHaveBeenCalledTimes(2)
    expect(order[0]).toBe('in-app')
    await db.collection('shift_reminder_claims').deleteMany({})
    push.mockClear(); notify.mockClear(); notify.mockRejectedValueOnce(new Error('in-app failed'))
    await runShiftReminderTick(db, notify, now, push)
    expect(notify).toHaveBeenCalledTimes(2)
    expect(push).toHaveBeenCalledTimes(1)
  } finally { await client.close(); await server.stop() }
}, 30000)
