import { ObjectId } from 'mongodb'
import { runShiftReminderTick } from './shiftReminderScheduler'

test('slow or failed push cannot delay later in-app creation; claims prevent retries', async () => {
  const users = [{ _id: new ObjectId() }, { _id: new ObjectId() }]
  const config = { _id: 'global', enabled: true, requiredDays: 1, deadlineDay: 0, deadlineTime: '20:30', frequencyMinutes: 60 }
  const claims = new Set<string>()
  const db: any = { collection: (name: string) => {
    if (name === 'shift_reminder_config') return { findOne: async () => config }
    if (name === 'users') return { find: () => users, findOne: async () => users[0] }
    if (name === 'shift_reminder_overrides') return { findOne: async () => null }
    if (name === 'employee_schedules') return { find: () => ({ toArray: async () => [] }) }
    if (name === 'shift_reminder_claims') return { insertOne: async (claim: any) => { if (claims.has(claim._id)) throw { code: 11000 }; claims.add(claim._id) } }
    throw new Error(name)
  } }
  let release!: () => void
  const pending = new Promise<void>(resolve => { release = resolve })
  const notify = jest.fn(async () => { if (notify.mock.calls.length === 2) release() })
  const push = jest.fn(async () => { await pending; throw new Error('push failed') })
  const now = new Date('2026-11-15T12:30:20Z')
  await runShiftReminderTick(db, notify, now, push)
  await runShiftReminderTick(db, notify, now, push)
  expect(notify).toHaveBeenCalledTimes(2)
  expect(push).toHaveBeenCalledTimes(2)
  claims.clear(); push.mockClear()
  notify.mockRejectedValueOnce(new Error('in-app failed'))
  await runShiftReminderTick(db, notify, now, push)
  expect(push).toHaveBeenCalledTimes(1) // Only the second user's successful in-app notification.
})
