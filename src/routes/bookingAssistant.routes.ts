import { Router } from 'express'
import { createHash, randomBytes } from 'crypto'
import { MongoServerError, ObjectId } from 'mongodb'
import dayjs from 'dayjs'
import databaseService from '~/services/database.service'
import { onlineBookingService } from '~/services/onlineBooking.service'
import { verifyBookingOwnerProof } from '~/services/bookingOwnerProof'
import { emitScheduleChanged } from '~/services/room.service'
import { RoomScheduleStatus, RoomType } from '~/constants/enum'
import { Booking, Draft, Reply, Stage, ZONE, LIMIT_COPY, SCOPE_COPY, STAFF_COPY, isConfirmation, normalizePhone, normalizeName, normalizeDraft, nextQuestion, summary, extractContact, extractSimpleBooking, toLegacyBookingTime } from '~/services/bookingAssistant/dialogue'
import { requireAdminAccessToken } from './roomDeviceAuthorization.routes'
import { AssistantConfig, defaultAssistantConfig, findFaqAnswer, parseAssistantConfig } from '~/services/bookingAssistant/adminConfig'
import { extractIntent, MONTHLY_MICRO_USD, promptFor, reserveCost } from '~/services/bookingAssistant/model'

type Session = { _id: string; expiresAt: Date; busy: boolean; day: string; count: number; stage: Stage; draft: Draft; replies: Array<{ messageId: string; reply: Reply }>; booking?: Booking; bookingId?: string; ownerProof?: string; uncertain?: boolean }
type Usage = { _id: string; count: number; expiresAt?: Date }
type Metric = 'messages' | 'bookings' | 'aiCalls'
type DailyStats = { _id: string } & Partial<Record<Metric, number>>
type ConfigRow = { _id: string; config: AssistantConfig }
const DAILY_LIMIT = 30
const environmentEnabled = () => process.env.BOOKING_ASSISTANT_ENABLED === 'true'

const router = Router()
const sessions = () => databaseService.bookingAssistantStore.collection<Session>('booking_assistant_sessions')
const usage = () => databaseService.bookingAssistantStore.collection<Usage>('booking_assistant_usage')
const dailyStats = () => databaseService.bookingAssistantStore.collection<DailyStats>('booking_assistant_stats')
const configStore = () => databaseService.bookingAssistantStore.collection<ConfigRow>('booking_assistant_config')

async function getConfig() {
  const doc = await configStore().findOne({ _id: 'default' })
  if (!doc) return defaultAssistantConfig
  const config = parseAssistantConfig(doc.config)
  if (!config) throw new Error('BOOKING_ASSISTANT_CONFIG_INVALID')
  return config
}

async function recordMetric(day: string, field: Metric) {
  try { await dailyStats().updateOne({ _id: day }, { $inc: { [field]: 1 } }, { upsert: true }) }
  catch { /* Telemetry must not change the booking result. */ }
}

router.get('/admin', requireAdminAccessToken, async (_req, res) => {
  res.set('Cache-Control', 'no-store')
  const now = dayjs().tz(ZONE), day = now.format('YYYY-MM-DD'), month = now.format('YYYY-MM')
  try {
    const [config, rows, reserve] = await Promise.all([
      getConfig(),
      dailyStats().find({ _id: { $gte: month + '-01', $lte: day } }, {
        projection: { _id: 1, messages: 1, bookings: 1, aiCalls: 1 }
      }).toArray(),
      usage().findOne({ _id: 'budget:' + month }, { projection: { count: 1 } })
    ])
    const today = rows.find(row => row._id === day)
    const sum = (field: Metric) => rows.reduce((total, row) => total + (row[field] ?? 0), 0)
    return res.json({ environmentEnabled: environmentEnabled(), config, stats: {
      todayMessages: today?.messages ?? 0, monthMessages: sum('messages'), todayBookings: today?.bookings ?? 0,
      monthBookings: sum('bookings'), monthAiCalls: sum('aiCalls'), spentMicroUsd: Math.max(0, reserve?.count ?? 0),
      budgetMicroUsd: MONTHLY_MICRO_USD, limitPerDay: DAILY_LIMIT
    } })
  } catch { return res.status(503).json({ error: 'BOOKING_ASSISTANT_UNAVAILABLE' }) }
})

router.put('/admin/config', requireAdminAccessToken, async (req, res) => {
  res.set('Cache-Control', 'no-store')
  const config = parseAssistantConfig(req.body)
  if (!config) return res.status(400).json({ error: 'INVALID_BOOKING_ASSISTANT_CONFIG' })
  try {
    await configStore().updateOne({ _id: 'default' }, { $set: { config } }, { upsert: true })
    return res.json({ config })
  } catch { return res.status(503).json({ error: 'BOOKING_ASSISTANT_UNAVAILABLE' }) }
})
let indexes: Promise<unknown> | undefined
const ensureIndexes = () => indexes ??= Promise.all([sessions().createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }), usage().createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 })]).catch(err => { indexes = undefined; throw err })
const duplicate = (error: unknown) => error instanceof MongoServerError && error.code === 11000
async function addUsage(id: string, delta: number, limit: number, expiresAt?: Date) {
  try {
    const result = await usage().findOneAndUpdate({ _id: id, count: { $lte: limit - delta } }, {
      $inc: { count: delta }, ...(expiresAt ? { $setOnInsert: { expiresAt } } : {})
    }, { upsert: true, returnDocument: 'after', writeConcern: { w: 'majority', j: true } })
    return Boolean(result)
  } catch (error) { if (duplicate(error)) return false; throw error }
}

function buildReply(session: Session, stage: Stage, message: string, booking?: Booking): Reply {
  return { sessionId: session._id, stage, message, remainingToday: Math.max(0, DAILY_LIMIT - session.count), draft: session.draft, ...(booking ? { booking } : {}) }
}
function persistDays() { return new Date(Date.now() + 2 * 86400_000) }

router.post('/messages', async (req, res) => {
  res.set('Cache-Control', 'no-store')
  const { sessionId: askedId, messageId, text: raw } = req.body ?? {}
  const sessionId = typeof askedId === 'string' && /^[A-Za-z0-9_-]{43}$/.test(askedId) ? askedId : randomBytes(32).toString('base64url')
  const fallback = (stage: Stage, message: string) => res.json({ sessionId, stage, message, remainingToday: 0 })
  if (!environmentEnabled()) return fallback('unavailable', STAFF_COPY)
  if (typeof messageId !== 'string' || !/^[\w-]{1,100}$/.test(messageId) || typeof raw !== 'string' || !raw.trim() || raw.length > 600)
    return res.status(400).json({ sessionId, stage: 'error', message: 'Dạ, tin nhắn không hợp lệ ạ.', remainingToday: 0 })
  const text = raw.trim()
  const now = dayjs().tz(ZONE)
  const day = now.format('YYYY-MM-DD')
  const month = now.format('YYYY-MM')
  let session: Session | null = null
  let lockAcquired = false
  try {
    const config = await getConfig()
    if (!config.enabled) return fallback('unavailable', STAFF_COPY)
    await ensureIndexes()
    const existing = await sessions().findOne({ _id: sessionId, expiresAt: { $gt: new Date() } })
    if (!existing) {
      if (askedId) return res.json({ sessionId, stage: 'unavailable', message: STAFF_COPY, remainingToday: 0, sessionExpired: true })
      await sessions().insertOne({ _id: sessionId, expiresAt: persistDays(), busy: false, day, count: 0, stage: 'asking', draft: {}, replies: [] })
    }
    const oldReply = existing?.replies.find(record => record.messageId === messageId)?.reply
    if (oldReply) return res.json(oldReply)
    session = await sessions().findOneAndUpdate({ _id: sessionId, busy: false, expiresAt: { $gt: new Date() } }, { $set: { busy: true } }, { returnDocument: 'after', writeConcern: { w: 'majority', j: true } })
    if (!session) return fallback('unavailable', 'Dạ, em đang xử lý hoặc phiên hỗ trợ không còn khả dụng. Vui lòng chờ hoặc dùng form đặt phòng nha.')
    lockAcquired = true
    const replay = session.replies.find(record => record.messageId === messageId)?.reply
    if (replay) { await sessions().updateOne({ _id: sessionId, busy: true }, { $set: { busy: false } }); lockAcquired = false; return res.json(replay) }
    if (session.day !== day) { session.day = day; session.count = 0; session.replies = [] }
    const ip = createHash('sha256').update(req.ip || req.socket.remoteAddress || 'unknown').digest('hex')
    if (session.count >= DAILY_LIMIT || !await addUsage('ip:' + day + ':' + ip, 1, 180, new Date(Date.now() + 3 * 86400_000))) {
      await sessions().updateOne({ _id: sessionId }, { $set: { busy: false } }); lockAcquired = false
      return res.json({ ...buildReply(session, 'limited', LIMIT_COPY), remainingToday: 0 })
    }
    // Count before processing so a timeout/error cannot bypass the daily quota.
    session.count++
    await sessions().updateOne({ _id: sessionId }, { $set: { day, count: session.count, expiresAt: persistDays() } }, { writeConcern: { w: 'majority', j: true } })
    await recordMetric(day, 'messages')
    let reply: Reply
    const { peopleCount, startTime, durationMinutes, customerName, customerPhone } = session.draft
    const hasBookingDraft = Boolean(peopleCount || startTime || durationMinutes || customerName || customerPhone)
    const faq = !session.uncertain && !session.booking && session.stage !== 'confirm' && !hasBookingDraft
      ? findFaqAnswer(config.faqs, text) : undefined
    if (faq) {
      reply = buildReply(session, 'asking', faq)
    } else if (session.uncertain) {
      reply = buildReply(session, 'unavailable', 'Dạ, em chưa xác minh được kết quả lần đặt vừa rồi. Khách iu liên hệ nhân viên để kiểm tra trước khi đặt lại nha.')
    } else if (session.booking) {
      if (!/^(?:ghi chú|lưu ý|setup|set up|mở máy lạnh|bật máy lạnh|chuẩn bị|thêm mic|thêm micro|cho anh|cho em)(?:\s|:|$)/iu.test(text) || !session.ownerProof || !session.bookingId)
        reply = buildReply(session, 'booked', 'Dạ, booking đã được xác nhận. Nếu cần thêm ghi chú, mình nhắn “ghi chú: ...” hoặc liên hệ nhân viên để được hỗ trợ nha.', session.booking)
      else {
        const id = new ObjectId(session.bookingId)
        const proof = await databaseService.bookingOwnerCredentials.findOne({ _id: id })
        const schedule = await databaseService.roomSchedule.findOne({ _id: id, status: RoomScheduleStatus.Booked, startTime: { $gt: new Date() } })
        if (!verifyBookingOwnerProof(session.bookingId, session.ownerProof, proof?.digest) || !schedule || text.length > 250)
          reply = buildReply(session, 'booked', 'Dạ, vui lòng nhờ nhân viên hỗ trợ ghi chú trực tiếp nhé.', session.booking)
        else {
          const note = (schedule.note ?? '') + ' | Yêu cầu khách: ' + text
          if (note.length > 1800) throw new Error('NOTE_LIMIT')
          const result = await databaseService.roomSchedule.updateOne({ _id: id, status: RoomScheduleStatus.Booked, startTime: { $gt: new Date() }, note: schedule.note ?? { $exists: false } }, { $set: { note, updatedAt: new Date() } })
          if (result.modifiedCount) {
            try { emitScheduleChanged('updated', { ...schedule, note }) } catch { /* persisted note still available */ }
            reply = buildReply(session, 'booked', 'Dạ, em đã ghi nhận yêu cầu của mình nha! Nhân viên sẽ hỗ trợ khi khách tới.', session.booking)
          } else reply = buildReply(session, 'booked', 'Dạ, em chưa cập nhật được ghi chú. Mình vui lòng báo nhân viên hỗ trợ nhé.', session.booking)
        }
      }
    } else if (session.stage === 'confirm' && isConfirmation(text)) {
      const draft = normalizeDraft(session.draft)
      if (nextQuestion(draft)) { session.draft = draft; session.stage = 'asking'; reply = buildReply(session, 'asking', nextQuestion(draft)!) }
      else {
        // Persist ambiguous state BEFORE an external booking write. Never retry this session's
        // create on unknown outcome (including process failure between write and response).
        session.uncertain = true
        await sessions().updateOne({ _id: sessionId, busy: true }, { $set: { uncertain: true } }, { writeConcern: { w: 'majority', j: true } })
        try {
          const result = await onlineBookingService.createOnlineBooking({
            customerName: draft.customerName!, customerPhone: draft.customerPhone!, peopleCount: draft.peopleCount,
            roomType: draft.roomType as RoomType, activityType: 'music-box', startTime: toLegacyBookingTime(draft.startTime!), endTime: toLegacyBookingTime(draft.endTime!)
          })
          if (result?.success !== true || !result.booking?._id || !/^[0-9]{4}$/.test(String(result.booking.bookingCode))) throw new Error('BOOKING_UNCERTAIN')
          session.bookingId = String(result.booking._id)
          session.ownerProof = result.bookingOwnerProof
          session.booking = { code: String(result.booking.bookingCode), startTime: result.booking.startTime, endTime: result.booking.endTime }
          session.uncertain = false
          await recordMetric(day, 'bookings')
          reply = buildReply(session, 'booked', 'Dạ, đặt box thành công! Mã đặt phòng của mình là ' + session.booking.code + '. Khách iu có yêu cầu setup máy lạnh, micro hay gì khác không ạ?', session.booking)
        } catch (error) {
          if ((error as any)?.status === 409) {
            session.uncertain = false; delete session.draft.startTime; delete session.draft.endTime
            reply = buildReply(session, 'asking', 'Dạ, hết phòng vào khung giờ này rồi ạ. Mình muốn đổi sang khung giờ nào, hoặc dùng form để xem phòng trống nha?')
          } else reply = buildReply(session, 'unavailable', 'Dạ, em chưa xác minh được kết quả đặt phòng. Mình liên hệ nhân viên kiểm tra giúp em trước khi đặt lại nha.')
        }
      }
    } else {
      let draft = normalizeDraft(session.draft)
      const missing = nextQuestion(draft)
      const contact = extractContact(text)
      draft = { ...draft, ...contact.fields }
      const simple = extractSimpleBooking(contact.rest)
      // While awaiting a start time, '8 giờ' is ambiguous (duration vs clock time).
      // Ask for the date and period instead of silently filling duration or startTime.
      const ambiguousHour = missing?.includes('ngày nào') && /^\d{1,2}\s*(?:giờ|h)\s*$/iu.test(contact.rest)
      if (ambiguousHour) {
        session.draft = draft
        reply = buildReply(session, 'asking', 'Dạ, mình muốn đặt ' + contact.rest + ' sáng hay tối, ngày nào ạ?')
        await sessions().updateOne({ _id: sessionId }, { $set: { busy: false, draft, stage: reply.stage, replies: [...session.replies.slice(-29), { messageId, reply }] } }); lockAcquired = false
        return res.json(reply)
      }
      if (simple) draft = { ...draft, ...simple }
      else if (missing?.includes('xin tên') && !contact.fields.customerName && normalizeName(contact.rest)) draft.customerName = normalizeName(contact.rest)
      else if (missing?.includes('số điện thoại') && normalizePhone(contact.rest)) draft.customerPhone = normalizePhone(contact.rest)
      else if (isConfirmation(contact.rest)) { /* Never treat yes as a booking unless pending confirmation. */ }
      else {
        const prompt = promptFor(contact.rest, draft)
        const reserve = reserveCost(prompt)
        if (!await addUsage('budget:' + month, reserve, MONTHLY_MICRO_USD)) {
          reply = buildReply(session, 'limited', LIMIT_COPY)
          await sessions().updateOne({ _id: sessionId }, { $set: { busy: false, stage: 'limited', replies: [...session.replies.slice(-29), { messageId, reply }] } }); lockAcquired = false
          return res.json(reply)
        }
        try {
          if (process.env.OPENAI_API_KEY) await recordMetric(day, 'aiCalls')
          const extracted = await extractIntent(prompt)
          if (extracted.cost !== undefined && extracted.cost <= reserve) await usage().updateOne({ _id: 'budget:' + month }, { $inc: { count: extracted.cost - reserve } }, { writeConcern: { w: 'majority', j: true } })
          else if (extracted.cost !== undefined) { await usage().updateOne({ _id: 'budget:' + month }, { $max: { count: MONTHLY_MICRO_USD } }, { writeConcern: { w: 'majority', j: true } }); throw new Error('BUDGET_ACCOUNTING_UNCERTAIN') }
          const intent = extracted.intent
          if (intent.intent !== 'booking' || (intent.peopleCount !== null && intent.peopleCount > 10)) {
            reply = buildReply(session, intent.intent === 'off_topic' ? 'out_of_scope' : 'unavailable', intent.intent === 'off_topic' ? SCOPE_COPY : STAFF_COPY)
            await sessions().updateOne({ _id: sessionId }, { $set: { busy: false, stage: reply.stage, replies: [...session.replies.slice(-29), { messageId, reply }] } }); lockAcquired = false
            return res.json(reply)
          }
          if (Number.isSafeInteger(intent.peopleCount)) draft.peopleCount = intent.peopleCount!
          if (typeof intent.startTime === 'string') draft.startTime = intent.startTime
          if (Number.isSafeInteger(intent.durationMinutes)) draft.durationMinutes = intent.durationMinutes!
        } catch {
          // Keep worst-case reservation on ambiguous request. Do not log utterances/keys/PII.
          reply = buildReply(session, 'unavailable', STAFF_COPY)
          await sessions().updateOne({ _id: sessionId }, { $set: { busy: false, stage: reply.stage, replies: [...session.replies.slice(-29), { messageId, reply }] } }); lockAcquired = false
          return res.json(reply)
        }
      }
      session.draft = normalizeDraft(draft)
      const question = nextQuestion(session.draft)
      if (question) reply = buildReply(session, 'asking', question)
      else {
        const d = session.draft
        const availability = await onlineBookingService.checkAvailability(d.roomType!, toLegacyBookingTime(d.startTime!), toLegacyBookingTime(d.endTime!))
        if (availability.available) reply = buildReply(session, 'confirm', summary(d))
        else { delete d.startTime; delete d.endTime; reply = buildReply(session, 'asking', 'Dạ, khung giờ này hết phòng rồi ạ. Mình muốn đặt khung giờ nào khác không?') }
      }
    }
    // Save definitive result before publishing; retries with same message ID replay it.
    session.stage = reply.stage
    await sessions().updateOne({ _id: sessionId, busy: true }, { $set: {
      busy: false, stage: session.stage, draft: session.draft, replies: [...session.replies.slice(-29), { messageId, reply }],
      uncertain: Boolean(session.uncertain), ...(session.booking ? { booking: session.booking, bookingId: session.bookingId, ...(session.ownerProof ? { ownerProof: session.ownerProof } : {}) } : {})
    } }, { writeConcern: { w: 'majority', j: true } })
    lockAcquired = false
    return res.json(reply)
  } catch {
    // Keep lock when state is uncertain, never reopen a potentially committed booking.
    if (lockAcquired && session && !session.uncertain && !session.booking) {
      try { await sessions().updateOne({ _id: sessionId, busy: true }, { $set: { busy: false, stage: 'unavailable' } }) } catch { /* fail closed */ }
    }
    return fallback('unavailable', STAFF_COPY)
  }
})

export default router
