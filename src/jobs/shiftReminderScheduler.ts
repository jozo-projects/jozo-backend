import { sendShiftReminderPush } from '~/services/shiftReminderPush'
import dayjs from 'dayjs'
import { Db, ObjectId } from 'mongodb'
import { NotificationType, UserRole, UserVerifyStatus } from '~/constants/enum'
import { validConfig } from '~/routes/shiftReminder.routes'
import databaseService from '~/services/database.service'
import notificationService from '~/services/notification.service'
import { countRegisteredDays } from '~/utils/shiftReminderProgress'

type Notify = (userId: string, title: string, body: string, type: NotificationType, data: any) => Promise<unknown>
type Config = { _id: string; enabled: boolean; requiredDays: number; deadlineDay: number; deadlineTime: string; frequencyMinutes: number; period?: 'week' | 'month'; monthlyDeadlineDay?: number }

// Remind for the following week throughout the current Vietnam week.
// Use one cadence anchored at the deadline, including the deadline itself; never replay missed minutes.
export function currentReminderTick(config: Config, now: Date): { week: string; tick: string } | null {
  const vn = new Date(now.getTime() + 7 * 3600000)
  if (config.period === 'month') {
    const start = Date.UTC(vn.getUTCFullYear(), vn.getUTCMonth(), 1)
    const next = Date.UTC(vn.getUTCFullYear(), vn.getUTCMonth() + 1, 1)
    const [hour, minute] = config.deadlineTime.split(':').map(Number)
    const daysInMonth = new Date(Date.UTC(vn.getUTCFullYear(), vn.getUTCMonth() + 1, 0)).getUTCDate()
    const deadline = start + (Math.min(config.monthlyDeadlineDay ?? 1, daysInMonth) - 1) * 86400000 + (hour * 60 + minute) * 60000 - 7 * 3600000
    const tick = Math.floor(now.getTime() / 60000) * 60000
    if (tick < start - 7 * 3600000 || tick >= next - 7 * 3600000 || (deadline - tick) % (config.frequencyMinutes * 60000) !== 0) return null
    return { week: new Date(next).toISOString().slice(0, 10), tick: new Date(tick).toISOString() }
  }
  const monday = new Date(Date.UTC(vn.getUTCFullYear(), vn.getUTCMonth(), vn.getUTCDate() - (vn.getUTCDay() + 6) % 7))
  const next = new Date(monday.getTime() + 7 * 86400000)
  const [hour, minute] = config.deadlineTime.split(':').map(Number)
  const deadline = monday.getTime() + ((config.deadlineDay + 6) % 7) * 86400000 + (hour * 60 + minute) * 60000 - 7 * 3600000
  const tick = Math.floor(now.getTime() / 60000) * 60000
  const period = config.frequencyMinutes * 60000
  if (tick < monday.getTime() - 7 * 3600000 || tick >= next.getTime() - 7 * 3600000 || (deadline - tick) % period !== 0) return null
  return { week: next.toISOString().slice(0, 10), tick: new Date(tick).toISOString() }
}

export async function runShiftReminderTick(db: Pick<Db, 'collection'>, notify: Notify, now = new Date(), push = sendShiftReminderPush): Promise<void> {
  const configs = db.collection<Config>('shift_reminder_config')
  const config = await configs.findOne({ _id: 'global' }, { readPreference: 'primary' })
  if (!config) return
  if (!validConfig(config)) throw new Error('INVALID_REMINDER_CONFIG')
  if (!config.enabled) return
  const tick = currentReminderTick(config, now)
  if (!tick) return
  const users = db.collection<{ _id: ObjectId; role: string; verify?: number }>('users')
  const eligible = { role: UserRole.Staff, verify: { $ne: UserVerifyStatus.Banned } }
  const monthly = config.period === 'month'
  const start = dayjs(tick.week).startOf('day') // Match existing schedule creation/list/progress calendar.
  const end = monthly ? start.add(1, 'month') : start.add(7, 'day')
  const periodData = monthly ? { month: tick.week, tick: tick.tick } : { week: tick.week, tick: tick.tick }
  const pushAttempts: Promise<void>[] = []
  for await (const user of users.find(eligible, { projection: { _id: 1 } })) {
    const id = user._id.toHexString()
    const [current, active, override, schedules] = await Promise.all([
      configs.findOne({ _id: 'global' }, { readPreference: 'primary' }),
      users.findOne({ _id: user._id, ...eligible }, { projection: { _id: 1 }, readPreference: 'primary' }),
      db.collection<{ _id: string; requiredDays: number }>('shift_reminder_overrides').findOne({ _id: `${id}:${monthly ? 'month:' : ''}${tick.week}` }, { readPreference: 'primary' }),
      db.collection<{ userId: ObjectId; date: Date; status: string }>('employee_schedules').find({ userId: user._id, date: { $gte: start.toDate(), $lt: end.toDate() } }, { projection: { date: 1, status: 1 }, readPreference: 'primary' }).toArray()
    ])
    if (!current || !validConfig(current) || !active || !current.enabled || ['requiredDays', 'deadlineDay', 'deadlineTime', 'frequencyMinutes', 'period', 'monthlyDeadlineDay'].some(k => current[k as keyof Config] !== config[k as keyof Config])) continue
    if (override && (!Number.isInteger(override.requiredDays) || override.requiredDays < 0 || override.requiredDays > (monthly ? 31 : 7))) throw new Error('INVALID_REMINDER_OVERRIDE')
    const required = override?.requiredDays ?? current.requiredDays
    const registered = countRegisteredDays(schedules)
    if (registered >= required) continue
    // Permanent unique claim before notification: at-most-once attempt, including across crashes.
    // An uncertain/failed insert or crash after claim can lose this reminder; never retry it.
    try {
      await db.collection<{ _id: string; createdAt: Date }>('shift_reminder_claims').insertOne({ _id: `${id}:${monthly ? 'month:' : ''}${tick.week}:${tick.tick}`, createdAt: now }, { writeConcern: { w: 'majority' } })
    } catch (error: any) {
      if (error?.code === 11000) continue
      throw error
    }
    try {
      await notify(id, 'Nhắc đăng ký ca', `Bạn đã đăng ký ${registered}/${required} ngày cho ${monthly ? 'tháng' : 'tuần'} từ ${tick.week}.`, NotificationType.SHIFT_REGISTRATION_REMINDER, periodData)
    } catch (error) {
      // The claim stays permanent: an uncertain write must not be retried.
      console.error('Shift reminder notification attempt failed:', error)
      continue
    }
    // Do not delay another user's in-app notification on a device/network failure.
    pushAttempts.push(Promise.resolve().then(() => push(db, id, 'Nhắc đăng ký ca', `Bạn đã đăng ký ${registered}/${required} ngày cho ${monthly ? 'tháng' : 'tuần'} từ ${tick.week}.`, periodData)).catch(() => undefined))
  }
  await Promise.all(pushAttempts)
}

let timer: ReturnType<typeof setInterval> | undefined
export function startShiftReminderScheduler(): void {
  if (timer) return
  timer = setInterval(() => {
    runShiftReminderTick(databaseService.shiftReminderSchedulerStore, notificationService.createNotification.bind(notificationService)).catch(error => console.error('Shift reminder scheduler failed:', error))
  }, 15000)
}
