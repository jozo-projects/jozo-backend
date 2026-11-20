import { RequestHandler, Router } from 'express'
import { Db, ObjectId } from 'mongodb'
import { createHash } from 'crypto'
import { NotificationType, UserRole } from '~/constants/enum'
import { requireAdminAccessToken } from './roomDeviceAuthorization.routes'
import databaseService from '~/services/database.service'
import notificationService, { notificationEventEmitter } from '~/services/notification.service'
import { sendVerifiedShiftPush, transport } from '~/services/shiftReminderPush'
import { readPushIdentity } from '~/services/vapidIdentity'

type PushResult = 'accepted' | 'unavailable' | 'failed'
type Create = typeof notificationService.createNotification
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const hash = (s: string) => createHash('sha256').update(s).digest('hex')

// A receipt is a permanent, majority-acknowledged single-owner claim. Never steal or
// resume it: an interrupted insert/provider call may have succeeded. Pending means
// manual reconciliation is required, not that the message was not delivered.
export function createManualNotificationRouter(
  db: Pick<Db, 'collection'> = databaseService.shiftReminderSchedulerStore,
  auth: RequestHandler = requireAdminAccessToken,
  _create: Create = notificationService.createNotification.bind(notificationService),
  push: (id: string) => Promise<PushResult> = async id => {
    const sender = transport(), config = await readPushIdentity(db)
    return sender && config ? sendVerifiedShiftPush(db, id, sender, config, 'manual-notification-v1') : 'unavailable'
  }
) {
  const router = Router()
  const receipts = db.collection<any>('manual_notification_receipts')
  const owner = (req: any) => req.decoded_authorization?.user_id as string | undefined
  const keyFor = (user: string, id: string) => hash(JSON.stringify([user, id.toLowerCase()]))
  const managementView = (r: any) => ({ id: r._id, requestId: r.requestId, title: r.title ?? null, body: r.body ?? null, createdAt: r.createdAt, results: r.results, processing: r.completedAt ? 'completed' : 'pending', deletion: r.deletion ?? null, hidden: !!r.hiddenAt })
  router.get('/manual', auth, async (req, res) => {
    const page = Number(req.query.page ?? 1), limit = Number(req.query.limit ?? 20)
    if (!Number.isSafeInteger(page) || page < 1 || page > 10000 || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) return res.status(400).json({ error: 'INVALID_INPUT' })
    try {
      // Include interrupted deletions from older versions which hid the receipt first.
      const filter = { $or: [{ hiddenAt: { $exists: false } }, { deletion: 'deleting' }] }
      const [items, total] = await Promise.all([receipts.find(filter, { readConcern: { level: 'majority' }, maxTimeMS: 2000 }).sort({ createdAt: -1, _id: -1 }).skip((page - 1) * limit).limit(limit).toArray(), receipts.countDocuments(filter, { maxTimeMS: 2000 })])
      return res.set('Cache-Control', 'no-store').json({ items: items.map(managementView), page, limit, total })
    } catch { return res.status(503).json({ error: 'UNAVAILABLE' }) }
  })
  router.delete('/manual/:id', auth, async (req, res) => {
    const { id } = req.params, mode = req.body?.mode
    if (!/^[a-f0-9]{64}$/.test(id) || !req.body || Object.keys(req.body).join(',') !== 'mode' || !['hide', 'all'].includes(mode)) return res.status(400).json({ error: 'INVALID_INPUT' })
    try {
      // Completion is written only after the sole sender has finished every recipient.
      // Old/crashed receipts without it remain blocked indefinitely, not guessed complete.
      const receipt = await receipts.findOneAndUpdate(
        { _id: id, completedAt: { $exists: true }, deletion: { $ne: mode === 'hide' ? 'deleting' : 'deleted' } },
        mode === 'hide' ? { $set: { hiddenAt: new Date() } } : { $set: { deletion: 'deleting' }, $unset: { hiddenAt: '' } },
        { returnDocument: 'after', writeConcern: { w: 'majority' }, maxTimeMS: 2000 }
      )
      if (!receipt) {
        const existing = await receipts.findOne({ _id: id }, { readConcern: { level: 'majority' }, maxTimeMS: 2000 })
        if (mode === 'all' && existing?.deletion === 'deleted') return res.set('Cache-Control', 'no-store').json({ id, mode, pushRecall: 'not_possible' })
        return existing ? res.status(409).json({ error: 'PROCESSING_OR_DELETING' }) : res.status(404).json({ error: 'NOT_FOUND' })
      }
      if (mode === 'all') {
        const recipients = receipt.results.map((r: any) => ({ _id: new ObjectId(hash(JSON.stringify([id, r.userId])).slice(0, 24)), userId: new ObjectId(r.userId), type: NotificationType.MANUAL_NOTIFICATION }))
        if (recipients.length) await db.collection('notifications').deleteMany({ $or: recipients }, { writeConcern: { w: 'majority' }, maxTimeMS: 2000 })
        await receipts.updateOne({ _id: id, deletion: 'deleting' }, { $set: { deletion: 'deleted', hiddenAt: new Date() } }, { writeConcern: { w: 'majority' }, maxTimeMS: 2000 })
      }
      return res.set('Cache-Control', 'no-store').json({ id, mode, pushRecall: 'not_possible' })
    } catch { return res.status(503).json({ error: 'OUTCOME_UNKNOWN', retrySafe: true }) }
  })
  router.get('/manual/:requestId', auth, async (req, res) => {
    const user = owner(req)
    const managementId = /^[a-f0-9]{64}$/.test(req.params.requestId)
    if (!user || (!managementId && !uuid.test(req.params.requestId))) return res.status(400).json({ error: 'INVALID_INPUT' })
    try {
      const receipt = await receipts.findOne({ _id: managementId ? req.params.requestId : keyFor(user, req.params.requestId) }, { readConcern: { level: 'majority' }, maxTimeMS: 2000 })
      if (!receipt) return res.status(404).json({ error: 'NOT_FOUND' })
      return res.set('Cache-Control', 'no-store').json(managementId ? managementView(receipt) : { requestId: receipt.requestId, results: receipt.results })
    } catch { return res.status(503).json({ error: 'UNAVAILABLE' }) }
  })
  router.post('/manual', auth, async (req, res) => {
    const v = req.body, user = owner(req)
    if (!user || Object.keys(req.query).length || !v || typeof v !== 'object' || Array.isArray(v) || Object.keys(v).sort().join(',') !== 'body,requestId,title,userIds' ||
      typeof v.requestId !== 'string' || !uuid.test(v.requestId) || !Array.isArray(v.userIds) || !v.userIds.length || v.userIds.length > 50 || v.userIds.some((id: unknown) => typeof id !== 'string' || !/^[a-fA-F0-9]{24}$/.test(id)) ||
      typeof v.title !== 'string' || !v.title.trim() || v.title.trim().length > 120 || typeof v.body !== 'string' || !v.body.trim() || v.body.trim().length > 2000) return res.status(400).json({ error: 'INVALID_INPUT' })
    const ids = [...new Set<string>(v.userIds.map((id: string) => id.toLowerCase()))].sort()
    const requestId = v.requestId.toLowerCase(), receiptId = keyFor(user, requestId)
    const fingerprint = hash(JSON.stringify([ids, v.title.trim(), v.body.trim()]))
    try {
      // Existing requests bypass quota and never start a second processor.
      const existing = await receipts.findOne({ _id: receiptId }, { readConcern: { level: 'majority' } })
      if (existing) return existing.fingerprint === fingerprint ? res.json({ requestId, results: existing.results }) : res.status(409).json({ error: 'KEY_CONFLICT' })
      const quotas = db.collection<{ _id: string; count: number; until: Date }>('shift_push_quotas')
      const fresh = { $lte: [{ $ifNull: ['$until', new Date(0)] }, '$$NOW'] }
      const quota = await quotas.findOneAndUpdate({ _id: 'manual:global' }, [{ $set: { count: { $cond: [fresh, 1, { $add: ['$count', 1] }] }, until: { $cond: [fresh, { $add: ['$$NOW', 60000] }, '$until'] } } }], { upsert: true, returnDocument: 'after', writeConcern: { w: 'majority' }, maxTimeMS: 2000 })
      if (!quota || quota.count > 10) return res.status(429).set('Retry-After', '60').json({ error: 'RATE_LIMITED' })
      const results = ids.map(userId => ({ userId, status: 'pending', push: 'not_attempted' }))
      try { await receipts.insertOne({ _id: receiptId, requestId, fingerprint, title: v.title.trim(), body: v.body.trim(), results, createdAt: new Date() }, { writeConcern: { w: 'majority' } }) }
      catch (err: any) {
        if (err.code !== 11000) throw err
        const receipt = await receipts.findOne({ _id: receiptId }, { readConcern: { level: 'majority' } })
        if (!receipt) throw err
        return receipt.fingerprint === fingerprint ? res.json({ requestId, results: receipt.results }) : res.status(409).json({ error: 'KEY_CONFLICT' })
      }
      const staff = await db.collection('users').find({ _id: { $in: ids.map(id => new ObjectId(id)) }, role: UserRole.Staff }, { projection: { _id: 1 }, maxTimeMS: 2000 }).toArray()
      const valid = new Set(staff.map(item => item._id.toString()))
      for (const userId of ids) {
        if (!valid.has(userId)) {
          await receipts.updateOne({ _id: receiptId, 'results.userId': userId }, { $set: { 'results.$.status': 'failed' } }, { writeConcern: { w: 'majority' } })
          continue
        }
        const notification = { _id: new ObjectId(hash(JSON.stringify([receiptId, userId])).slice(0, 24)), userId: new ObjectId(userId), title: v.title.trim(), body: v.body.trim(), type: NotificationType.MANUAL_NOTIFICATION, data: { actionUrl: '/notifications' }, isRead: false, createdAt: new Date() }
        // Never proceed after an ambiguous write. Pending is deliberately retained.
        await db.collection('notifications').insertOne(notification, { writeConcern: { w: 'majority' } })
        try { notificationEventEmitter.emit('notification_created', { userId, notification }) } catch { console.error('Notification realtime emission failed after persistence') }
        await receipts.updateOne({ _id: receiptId, 'results.userId': userId }, { $set: { 'results.$.status': 'created', 'results.$.push': 'pending' } }, { writeConcern: { w: 'majority' } })
        let pushResult: PushResult | 'unknown' = 'unknown'
        let timer: ReturnType<typeof setTimeout> | undefined
        try { pushResult = await Promise.race([push(userId), new Promise<'unknown'>(resolve => { timer = setTimeout(() => resolve('unknown'), 5000) })]) } catch { pushResult = 'failed' }
        finally { if (timer) clearTimeout(timer) }
        await receipts.updateOne({ _id: receiptId, 'results.userId': userId }, { $set: { 'results.$.push': pushResult } }, { writeConcern: { w: 'majority' } })
      }
      await receipts.updateOne({ _id: receiptId }, { $set: { completedAt: new Date() } }, { writeConcern: { w: 'majority' }, maxTimeMS: 2000 })
      const receipt = await receipts.findOne({ _id: receiptId }, { readConcern: { level: 'majority' } })
      return res.json({ requestId, results: receipt?.results })
    } catch { return res.status(503).json({ error: 'UNAVAILABLE' }) }
  })
  return router
}
