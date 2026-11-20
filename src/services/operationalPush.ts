import { Db } from 'mongodb'
import { EventEmitter } from 'events'
import { EmployeeScheduleStatus, UserRole } from '~/constants/enum'
import { getShiftInfo } from '~/constants/shiftDefaults'
import { getPushConfig, sendVerifiedShiftPush, transport } from './shiftReminderPush'
import { readPushIdentity } from './vapidIdentity'

const DAY = 86400000
const VIETNAM = 7 * 3600000

export function isOperationalShiftActive(shift: any, now: Date): boolean {
  if (shift.status !== EmployeeScheduleStatus.Approved && !(shift.status === EmployeeScheduleStatus.InProgress && shift.approvedAt)) return false
  const date = new Date(shift.date).getTime()
  if (!Number.isFinite(date)) return false
  let info: { startTime: string; endTime: string }
  try {
    info = getShiftInfo(shift.shiftType, shift.customStartTime, shift.customEndTime)
    if (!shift.customStartTime && !shift.customEndTime && shift.salarySnapshot?.hourlyShiftMap) {
      const hours = Object.entries(shift.salarySnapshot.hourlyShiftMap).filter(([h, s]) => /^\d+$/.test(h) && Number(h) < 24 && s === shift.shiftType).map(([h]) => Number(h))
      if (hours.length) {
        const set = new Set(hours)
        let bestStart = Math.min(...hours), bestLength = 0
        for (const start of [...set].sort((a, b) => a - b)) {
          if (set.size < 24 && set.has((start + 23) % 24)) continue
          let length = 0
          while (length < 24 && set.has((start + length) % 24)) length++
          if (length > bestLength) { bestStart = start; bestLength = length }
        }
        info = { startTime: `${String(bestStart).padStart(2, '0')}:00`, endTime: `${String((bestStart + bestLength) % 24).padStart(2, '0')}:00` }
      }
    }
  } catch { return false }
  const parse = (value: string) => { const m = /^(\d{2}):(\d{2})$/.exec(value); return m && +m[1] < 24 && +m[2] < 60 ? +m[1] * 60 + +m[2] : NaN }
  const start = parse(info.startTime), end = parse(info.endTime)
  if (!Number.isFinite(start) || !Number.isFinite(end)) return false
  const midnight = Math.floor((date + VIETNAM) / DAY) * DAY - VIETNAM
  const begin = midnight + start * 60000
  const finish = midnight + (end <= start ? end + 1440 : end) * 60000
  return now.getTime() >= begin && now.getTime() < finish
}

export async function dispatchOperationalPush(db: Pick<Db, 'collection'>, event: { id: string; at: Date }, send = sendVerifiedShiftPush, sender = transport(), suppliedConfig?: ReturnType<typeof getPushConfig>): Promise<void> {
  const config = suppliedConfig === undefined ? await readPushIdentity(db) : suppliedConfig
  if (!sender || !config || !event.id || !Number.isFinite(event.at.getTime())) return
  // Insertion under Mongo's built-in unique _id is an atomic, cross-process claim.
  try { await db.collection<any>('operational_push_claims').insertOne({ _id: event.id, createdAt: new Date() }, { writeConcern: { w: 'majority' }, maxTimeMS: 2000 }) }
  catch (error: any) { if (error?.code === 11000) return; throw error }
  const at = event.at.getTime()
  const [admins, schedules] = await Promise.all([
    db.collection('users').find({ role: UserRole.Admin }, { maxTimeMS: 2000 }).limit(1000).toArray(),
    db.collection('employee_schedules').find({ date: { $gte: new Date(at - 2 * DAY), $lte: new Date(at + DAY) }, status: { $in: [EmployeeScheduleStatus.Approved, EmployeeScheduleStatus.InProgress] } }, { maxTimeMS: 2000 }).limit(5000).toArray().catch(error => { console.error('Operational push schedule lookup failed; notifying admins', error); return [] })
  ])
  if (admins.length === 1000) console.warn('Operational push admin lookup reached its 1000 account cap')
  if (schedules.length === 5000) console.warn('Operational push schedule lookup reached its 5000 schedule cap')
  const ids = new Set<string>(admins.map(a => String(a._id)))
  const candidates = schedules.filter(schedule => isOperationalShiftActive(schedule, event.at)).map(schedule => schedule.userId).filter(Boolean)
  if (candidates.length) {
    try {
      // The schedule scan bounds this query to at most 5000 IDs. Keep BSON IDs intact for Mongo matching.
      const eligible = await db.collection('users').find({ _id: { $in: candidates }, role: { $in: [UserRole.Staff, UserRole.Admin] } }, { maxTimeMS: 2000 }).limit(candidates.length).toArray()
      for (const user of eligible) ids.add(String(user._id))
    } catch (error) { console.error('Operational push staff role lookup failed; notifying admins', error) }
  }
  for (const id of ids) {
    try { await send(db, id, sender, config, 'operation-notification-v1') } catch (error) { console.error('Operational push recipient failed', error) }
  }
}

const registered = new WeakSet<EventEmitter>()
export function registerOperationalPush(emitter: EventEmitter, db: Pick<Db, 'collection'>): void {
  if (registered.has(emitter)) return
  registered.add(emitter)
  emitter.on('admin_notification', (event: any) => {
    let id: string | undefined
    let at: Date
    if (event?.type === 'support_request_created' && typeof event.requestId === 'string') { id = `support:${event.requestId}`; at = new Date(event.createdAt) }
    else if (event?.type === 'new_order' && typeof event.operationalEventId === 'string') { id = `order:${event.operationalEventId}`; at = new Date(event.timestamp) }
    else return
    void dispatchOperationalPush(db, { id, at }).catch(error => console.error('Operational push failed', error))
  })
}
