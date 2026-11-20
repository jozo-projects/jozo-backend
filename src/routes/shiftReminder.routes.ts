import { createShiftPushRouter } from './shiftPush.routes'
import { readPushIdentity } from '~/services/vapidIdentity'
import { bindPush, exactKeys as pushExactKeys, PUSH_COLLECTION, PushRecord, proofHash, transport, validEndpoint, validProof, validSubscription } from '~/services/shiftReminderPush'
import { RequestHandler, Router } from 'express'
import { Db, ObjectId } from 'mongodb'
import dayjs from 'dayjs'
import { countRegisteredDays } from '~/utils/shiftReminderProgress'
import databaseService from '~/services/database.service'
import { requireAdminAccessToken, requireManagementAccessToken } from './roomDeviceAuthorization.routes'

type Config = { _id: string; enabled: boolean; requiredDays: number; deadlineDay: number; deadlineTime: string; frequencyMinutes: number; period?: 'week' | 'month'; monthlyDeadlineDay?: number }
type Override = { _id: string; requiredDays: number }
// Day numbers follow JavaScript: Sunday=0, Monday=1 ... Saturday=6.
// These placeholders are inert while enabled=false; no reminder is sent by this API.
const defaults = { enabled: false, requiredDays: 0, deadlineDay: 0, deadlineTime: '23:59', frequencyMinutes: 1440 }
const days = (value: unknown, max = 7) => Number.isInteger(value) && (value as number) >= 0 && (value as number) <= max
const validApiConfig = (v: any) => v && typeof v === 'object' && !Array.isArray(v) &&
  (v.period === undefined || v.period === 'week' || v.period === 'month') &&
  (v.period === 'month' ? Number.isInteger(v.monthlyDeadlineDay) && v.monthlyDeadlineDay >= 1 && v.monthlyDeadlineDay <= 31 : v.monthlyDeadlineDay === undefined) &&
  typeof v.enabled === 'boolean' && days(v.requiredDays, v.period === 'month' ? 31 : 7) && Number.isInteger(v.deadlineDay) && v.deadlineDay >= 0 && v.deadlineDay <= 6 &&
  typeof v.deadlineTime === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(v.deadlineTime) &&
  Number.isSafeInteger(v.frequencyMinutes) && v.frequencyMinutes >= 1 && v.frequencyMinutes <= 10080
export const validConfig = validApiConfig
const exactKeys = (v: any, keys: string) => v && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).sort().join(',') === keys
const validWeek = (value: string) => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false
  const date = new Date(`${value}T00:00:00.000Z`)
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value && date.getUTCDay() === 1
}

const validMonth = (value: string) => /^\d{4}-\d{2}-01$/.test(value) && !Number.isNaN(Date.parse(`${value}T00:00:00Z`)) && new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) === value
const periodKey = (userId: string, date: string, period: 'week' | 'month') => period === 'week' ? `${userId.toLowerCase()}:${date}` : `${userId.toLowerCase()}:month:${date}`
const requirePushSession: RequestHandler = (req, res, next) => {
  if (!(req as typeof req & { decoded_authorization?: { session_id?: string } }).decoded_authorization?.session_id) return res.status(401).json({ error: 'UNAUTHORIZED' })
  next()
}

export function createShiftReminderRouter(db: Pick<Db, 'collection'>, adminAuth: RequestHandler = requireAdminAccessToken) {
  const router = Router()
  const configs = () => db.collection<Config>('shift_reminder_config')
  const overrides = () => db.collection<Override>('shift_reminder_overrides')
  router.use((_req, res, next) => { res.set('Cache-Control', 'no-store'); next() })
  router.get('/me/progress', requireManagementAccessToken, async (req, res) => {
    const period = typeof req.query.month === 'string' ? 'month' : 'week'
    const week = period === 'month' ? req.query.month : req.query.week
    const userId = (req as typeof req & { decoded_authorization?: { user_id: string } }).decoded_authorization?.user_id
    if (Object.keys(req.query).length !== 1 || typeof week !== 'string' || !(period === 'month' ? validMonth(week) : validWeek(week)) || !userId || !/^[a-fA-F0-9]{24}$/.test(userId)) return res.status(400).json({ error: 'INVALID_INPUT' })
    try {
      // Same process-local calendar as the schedule list/create flow, not a claim about historical TZ.
      const start = dayjs(week).startOf('day')
      const [config, override, schedules] = await Promise.all([
        configs().findOne({ _id: 'global' }, { readPreference: 'primary', maxTimeMS: 2000 }),
        overrides().findOne({ _id: periodKey(userId, week, period) }, { readPreference: 'primary', maxTimeMS: 2000 }),
        db.collection<{ userId: ObjectId; date: Date; status: string }>('employee_schedules').find(
          { userId: new ObjectId(userId), date: { $gte: start.toDate(), $lt: (period === 'month' ? start.add(1, 'month') : start.add(7, 'day')).toDate() } },
          { projection: { date: 1, status: 1 }, readPreference: 'primary', maxTimeMS: 2000 }
        ).toArray()
      ])
      if ((config && !validApiConfig(config)) || (override && !days(override.requiredDays, period === 'month' ? 31 : 7))) throw new Error('INVALID_CONFIG')
      const effective = config ?? defaults
      if ((config?.period ?? 'week') !== period) return res.status(400).json({ error: 'PERIOD_MISMATCH' })
      // The deadline belongs to the Vietnam week immediately preceding the requested week.
      const [hour, minute] = effective.deadlineTime.split(':').map(Number)
      const target = new Date(`${week}T00:00:00Z`)
      const previousMonth = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() - 1, 1))
      const previousMonthDays = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth(), 0)).getUTCDate()
      const deadlineBase = period === 'month' ? previousMonth.getTime() + (Math.min(config?.monthlyDeadlineDay ?? 1, previousMonthDays) - 1) * 86400000 : target.getTime() - 7 * 86400000 + ((effective.deadlineDay + 6) % 7) * 86400000
      const deadline = new Date(deadlineBase + (hour * 60 + minute) * 60000 - 7 * 3600000).toISOString()
      return res.json({ [period]: week, enabled: effective.enabled, requiredDays: override?.requiredDays ?? effective.requiredDays, registeredDays: countRegisteredDays(schedules), deadline })
    } catch { return res.status(503).json({ error: 'PROGRESS_UNAVAILABLE' }) }
  })
  router.use(createShiftPushRouter(db))
  router.get('/me/push', requireManagementAccessToken, requirePushSession, async (_req, res) => {
    try {
      const config = await readPushIdentity(db)
      return res.json(config && transport() ? { configured: true, publicKey: config.publicKey } : { configured: false, publicKey: null })
    } catch { return res.status(503).json({ error: 'PUSH_UNAVAILABLE' }) }
  })
  router.put('/me/push', requireManagementAccessToken, requirePushSession, async (req, res) => {
    const userId = (req as typeof req & { decoded_authorization?: { user_id: string } }).decoded_authorization?.user_id
    if (Object.keys(req.query).length || !pushExactKeys(req.body, 'proof,subscription') || !validProof(req.body.proof) || !validSubscription(req.body.subscription) || !userId || !/^[a-fA-F0-9]{24}$/.test(userId)) return res.status(400).json({ error: 'INVALID_INPUT' })
    try {
      await bindPush(db, userId.toLowerCase(), req.body.subscription, req.body.proof)
      return res.sendStatus(204)
    } catch (error: any) {
      return res.status(error?.code === 11000 ? 403 : 503).json({ error: error?.code === 11000 ? 'INVALID_PROOF' : 'PUSH_UNAVAILABLE' })
    }
  })
  router.delete('/me/push', requireManagementAccessToken, requirePushSession, async (req, res) => {
    const userId = (req as typeof req & { decoded_authorization?: { user_id: string } }).decoded_authorization?.user_id
    if (Object.keys(req.query).length || !pushExactKeys(req.body, 'endpoint,proof') || !validEndpoint(req.body.endpoint) || !validProof(req.body.proof) || !userId || !/^[a-fA-F0-9]{24}$/.test(userId)) return res.status(400).json({ error: 'INVALID_INPUT' })
    try {
      await db.collection<PushRecord>(PUSH_COLLECTION).deleteOne({ _id: req.body.endpoint, userId: userId.toLowerCase(), proofHash: proofHash(req.body.proof) }, { writeConcern: { w: 'majority' }, maxTimeMS: 2000 })
      return res.sendStatus(204)
    } catch { return res.status(503).json({ error: 'PUSH_UNAVAILABLE' }) }
  })
  router.use(adminAuth)
  router.get('/config', async (_req, res) => {
    try {
      const doc = await configs().findOne({ _id: 'global' }, { readPreference: 'primary', maxTimeMS: 2000 })
      if (!doc) return res.json(defaults)
      if (!validApiConfig(doc)) throw new Error('INVALID_CONFIG')
      const { _id, ...response } = doc
      return res.json(response)
    } catch { return res.status(503).json({ error: 'CONFIG_UNAVAILABLE' }) }
  })
  router.put('/config', async (req, res) => {
    const body = req.body
    const keys = body?.period === 'month' ? 'deadlineDay,deadlineTime,enabled,frequencyMinutes,monthlyDeadlineDay,period,requiredDays' : body?.period === 'week' ? 'deadlineDay,deadlineTime,enabled,frequencyMinutes,period,requiredDays' : 'deadlineDay,deadlineTime,enabled,frequencyMinutes,requiredDays'
    if (Object.keys(req.query).length || !exactKeys(body, keys) || !validApiConfig(body)) return res.status(400).json({ error: 'INVALID_INPUT' })
    try {
      await configs().replaceOne({ _id: 'global' }, { _id: 'global', ...body }, { upsert: true })
      return res.json(body)
    } catch { return res.status(503).json({ error: 'CONFIG_UNAVAILABLE' }) }
  })
  const overridePeriod = (query: Record<string, unknown>, userId: string, date: string): 'week' | 'month' | null => {
    const period = query.period === undefined ? 'week' : query.period
    return Object.keys(query).every(k => k === 'period') && (period === 'week' || period === 'month') && /^[a-fA-F0-9]{24}$/.test(userId) && (period === 'month' ? validMonth(date) : validWeek(date)) ? period : null
  }
  router.get('/overrides/:userId/:week', async (req, res) => {
    const { userId, week } = req.params
    const period = overridePeriod(req.query, userId, week)
    if (!period) return res.status(400).json({ error: 'INVALID_INPUT' })
    try {
      const doc = await overrides().findOne({ _id: periodKey(userId, week, period) }, { readPreference: 'primary', maxTimeMS: 2000 })
      if (doc && !days(doc.requiredDays, period === 'month' ? 31 : 7)) throw new Error('INVALID_OVERRIDE')
      return res.json(doc ? { requiredDays: doc.requiredDays } : { override: null })
    } catch { return res.status(503).json({ error: 'CONFIG_UNAVAILABLE' }) }
  })
  router.put('/overrides/:userId/:week', async (req, res) => {
    const { userId, week } = req.params
    const period = overridePeriod(req.query, userId, week)
    if (!period || !exactKeys(req.body, 'requiredDays') || !days(req.body.requiredDays, period === 'month' ? 31 : 7)) return res.status(400).json({ error: 'INVALID_INPUT' })
    try {
      await overrides().updateOne({ _id: periodKey(userId, week, period) }, { $set: { requiredDays: req.body.requiredDays } }, { upsert: true })
      return res.json({ requiredDays: req.body.requiredDays })
    } catch { return res.status(503).json({ error: 'CONFIG_UNAVAILABLE' }) }
  })
  router.delete('/overrides/:userId/:week', async (req, res) => {
    const { userId, week } = req.params
    const period = overridePeriod(req.query, userId, week)
    if (!period) return res.status(400).json({ error: 'INVALID_INPUT' })
    try { await overrides().deleteOne({ _id: periodKey(userId, week, period) }); return res.sendStatus(204) }
    catch { return res.status(503).json({ error: 'CONFIG_UNAVAILABLE' }) }
  })
  return router
}
export default createShiftReminderRouter(databaseService.shiftReminderStore)
