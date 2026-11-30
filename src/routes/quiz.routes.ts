import { Router, RequestHandler, Request } from 'express'
import { Db, ObjectId } from 'mongodb'
import { QuizCampaign, publicQuizQuestion, selectQuizReward, validateQuizCampaign } from '~/services/quizEvent'
import { RoomScheduleStatus } from '~/constants/enum'
import { pickCurrentRoomScheduleForClientFnb } from '~/utils/currentRoomSchedule'
import { compensateQuizStock, fulfillQuizStock } from '~/services/quizStock'

const quizErrorMessages: Record<string, string> = {
  QUIZ_UNAVAILABLE: 'Không thể xử lý quiz lúc này. Vui lòng thử lại sau.',
  INVALID_CAMPAIGN: 'Cấu hình quiz không hợp lệ. Vui lòng kiểm tra lại.',
  REWARD_ITEM_UNAVAILABLE: 'Món quà không còn khả dụng. Vui lòng chọn món khác.',
  UNAUTHORIZED: 'Không có quyền thực hiện thao tác quiz.',
  NO_ACTIVE_SESSION: 'Phòng chưa có lượt đang sử dụng.',
  QUIZ_NOT_ENABLED: 'Lượt phòng này chưa được cho phép nhận quà.',
  CAMPAIGN_INACTIVE: 'Chương trình quiz hiện chưa hoạt động.',
  INVALID_ANSWER: 'Đáp án không hợp lệ. Vui lòng thử lại.',
  NO_ATTEMPT: 'Chưa có lượt chơi quiz cho phòng này.',
  ANSWER_CONFLICT: 'Câu hỏi đã được trả lời. Vui lòng tải lại trạng thái.',
  ATTEMPT_FINISHED: 'Lượt chơi đã kết thúc.',
  RETRY: 'Không thể cập nhật lượt chơi. Vui lòng thử lại.',
  INVALID_LIMIT: 'Số lượng kết quả yêu cầu không hợp lệ.',
  INVALID_ID: 'Mã lượt chơi không hợp lệ.',
  NO_REWARD: 'Lượt chơi chưa kết thúc hoặc không có quà.',
  BILL_ALREADY_SAVED: 'Bill đã chốt, không thể thêm quà.',
  ROOM_NOT_AVAILABLE: 'Không thể ghi quà vào lượt phòng này. Vui lòng thử lại.',
  ROOM_ENDED: 'Lượt phòng đã kết thúc, không thể thêm quà.',
  SCHEDULE_NOT_FOUND: 'Không tìm thấy lượt phòng. Vui lòng kiểm tra lại.',
  GIFT_CONFLICT: 'Lượt phòng đã có quà khác. Vui lòng liên hệ quản lý.',
  STOCK_RECOVERY_CONFLICT: 'Trạng thái khôi phục đã thay đổi. Vui lòng tải lại và kiểm tra.',
  STOCK_RECOVERY_FAILED: 'Chưa thể khôi phục tồn kho. Vui lòng thử lại với cùng mã khôi phục hoặc liên hệ quản lý.',
  STOCK_CLAIM_INCOMPLETE: 'Chưa hoàn tất ghi quà hoặc tồn kho. Thử xác nhận lại; nếu không thành công, liên hệ quản lý kiểm tra và khôi phục.',
  STOCK_INSUFFICIENT: 'Tồn kho không đủ hoặc món quà không khả dụng. Bổ sung tồn kho rồi xác nhận lại; nếu cần hủy, liên hệ quản lý khôi phục.'
}

// Every attempt uses the schedule ObjectId as its Mongo _id: no auxiliary index is required.
export function createQuizRouter(db: Pick<Db, 'collection'>, admin: RequestHandler, staff: RequestHandler, authorize: (req: Request, room: string) => Promise<boolean>, notifyReward?: (event: { scheduleId: string; roomId: string }) => void | Promise<void>, experimentalStock = false) {
  const router = Router()
  const campaigns = db.collection<any>('quiz_campaigns'), attempts = db.collection<any>('quiz_attempts')
  const schedules = db.collection<any>('room_schedules')
  async function delivery(a: any) {
    const schedule = await schedules.findOne({ _id: a._id })
    return { ...a, delivered: schedule?.quizGift?.attemptId === a._id.toString() }
  }
  router.use((_req, res, next) => {
    res.set('Cache-Control', 'no-store')
    const sendJson = res.json.bind(res)
    res.json = (body: any) => {
      if (body && typeof body.error === 'string' && !body.message) {
        return sendJson({ ...body, message: quizErrorMessages[body.error] ?? 'Không thể xử lý yêu cầu quiz.' })
      }
      return sendJson(body)
    }
    next()
  })
  router.get('/campaign', admin, async (_req, res) => {
    try { const doc = await campaigns.findOne({ _id: 'global' }); return res.json({ campaign: doc?.campaign ?? null }) } catch { return res.status(503).json({ error: 'QUIZ_UNAVAILABLE' }) }
  })
  router.put('/campaign', admin, async (req, res) => {
    try {
      const input = req.body
      if (!input || !Array.isArray(input.rewardTiers) || input.rewardTiers.length > 101) return res.status(400).json({ error: 'INVALID_CAMPAIGN' })
      const tiers = []
      for (const tier of input.rewardTiers) {
        if (!tier || !Array.isArray(tier.items) || !tier.items.length || tier.items.length > 50) return res.status(400).json({ error: 'INVALID_CAMPAIGN' })
        const items = []
        for (const item of tier.items) {
          if (!item || typeof item.menuItemId !== 'string' || !/^[a-f\d]{24}$/i.test(item.menuItemId)) return res.status(400).json({ error: 'INVALID_CAMPAIGN' })
          const product = await db.collection<any>('fnb_menu_item').findOne({ _id: new ObjectId(item.menuItemId), isActive: { $ne: false }, hasVariant: { $ne: true } })
          if (!product || typeof product.name !== 'string' || !product.name.trim()) return res.status(409).json({ error: 'REWARD_ITEM_UNAVAILABLE', menuItemId: item.menuItemId })
          items.push({ menuItemId: product._id.toString(), name: product.name, quantity: item.quantity })
        }
        tiers.push({ minScore: tier.minScore, items })
      }
      const c: QuizCampaign = { ...input, rewardTiers: tiers }
      if (!validateQuizCampaign(c)) return res.status(400).json({ error: 'INVALID_CAMPAIGN' })
      const campaign = { title: c.title, description: c.description, iconUrl: c.iconUrl, enabled: c.enabled, startsAt: c.startsAt, endsAt: c.endsAt, questionCount: c.questionCount, durationSeconds: c.durationSeconds, revealSeconds: c.revealSeconds, questions: c.questions.map(q => ({ text: q.text, options: q.options, correctIndex: q.correctIndex })), rewardTiers: c.rewardTiers }
      await campaigns.updateOne({ _id: 'global' }, { $set: { campaign } }, { upsert: true }); return res.json({ campaign })
    } catch { return res.status(503).json({ error: 'QUIZ_UNAVAILABLE' }) }
  })
  async function resolve(req: Request) {
    if (!/^[1-9]\d*$/.test(req.params.roomId) || !Number.isSafeInteger(Number(req.params.roomId))) return null
    const room = await db.collection('rooms').findOne({ roomId: Number(req.params.roomId) })
    if (!room || !await authorize(req, room._id.toString())) return null
    const candidates = await schedules.find({ roomId: room._id, status: RoomScheduleStatus.InUse }).toArray()
    return { room, schedule: pickCurrentRoomScheduleForClientFnb(candidates) }
  }
  async function view(a: any) {
    const c = a.campaign
    const items = [...(c.rewardTiers ?? []).flatMap((tier: any) => tier.items), ...(a.reward?.items ?? [])]
    const ids = [...new Set<string>(items.map((item: any) => item.menuItemId).filter((id: unknown): id is string => typeof id === 'string' && /^[a-f\d]{24}$/i.test(id)))]
    const images = new Map<string, string>()
    try {
      const products = await db.collection<any>('fnb_menu_item').find({ _id: { $in: ids.map(id => new ObjectId(id)) } }, { projection: { image: 1 } }).toArray()
      for (const product of products) {
        if (typeof product.image !== 'string') continue
        try {
          const url = new URL(product.image)
          if (url.protocol === 'https:' && url.hostname === 'res.cloudinary.com' && !url.username && !url.password && !url.port && /^\/[^/]+\/image\/upload\//.test(url.pathname) && !url.search && !url.hash) images.set(product._id.toString(), url.href)
        } catch { /* Invalid image is optional. */ }
      }
    } catch { /* Catalog unavailability must not interrupt gameplay. */ }
    const image = (item: any) => images.get(typeof item.menuItemId === 'string' ? item.menuItemId.toLowerCase() : '')
    const rewardItem = (item: any) => {
      const { imageUrl: _imageUrl, ...snapshot } = item
      return { ...snapshot, ...(image(item) ? { imageUrl: image(item) } : {}) }
    }
    return { scheduleId: a._id.toString(), title: c.title, description: c.description, iconUrl: c.iconUrl, durationSeconds: c.durationSeconds, revealSeconds: c.revealSeconds, rewardTiers: (c.rewardTiers ?? []).map((tier: any) => ({ minScore: tier.minScore, items: tier.items.map((item: any) => ({ name: item.name, quantity: item.quantity, ...(image(item) ? { imageUrl: image(item) } : {}) })) })), startedAt: a.startedAt, deadline: a.deadline, serverNow: new Date(), status: a.status, questions: c.questions.map((q: any, index: number) => ({ ...publicQuizQuestion(q), ...(a.answers[index] ? { answer: a.answers[index], correctIndex: q.correctIndex } : {}) })), ...(a.status === 'finished' ? { score: a.score, reward: a.reward ? { ...a.reward, items: a.reward.items.map(rewardItem) } : a.reward, delivered: !!a.delivered } : {}) }
  }
  async function finalize(id: ObjectId) {
    for (;;) {
      const a = await attempts.findOne({ _id: id })
      if (!a || a.status === 'finished' || (a.answers.length < a.campaign.questionCount && new Date(a.deadline) > new Date())) return a
      const score = a.answers.reduce((sum: number, answer: any, i: number) => sum + (answer.optionIndex === a.campaign.questions[i].correctIndex ? 1 : 0), 0)
      const reward = selectQuizReward(a.campaign.rewardTiers, score)
      const result = await attempts.updateOne({ _id: id, status: 'playing', version: a.version }, { $set: { status: 'finished', score, reward, finishedAt: new Date(), delivered: false }, $inc: { version: 1 } })
      if (result.modifiedCount && reward && notifyReward) {
        try { await notifyReward({ scheduleId: id.toString(), roomId: a.roomId.toString() }) } catch { /* Notifications never block quiz. */ }
      }
    }
  }
  router.get('/rooms/:roomId/current', async (req, res) => {
    try {
      const target = await resolve(req)
      if (!target) return res.status(401).json({ error: 'UNAUTHORIZED' })
      if (!target.schedule) return res.json({ available: false, campaign: null, attempt: null })
      const a = await finalize(target.schedule._id)
      const c = (await campaigns.findOne({ _id: 'global' }))?.campaign
      const now = new Date()
      const available = target.schedule.giftEnabled === true && validateQuizCampaign(c) && c.enabled && now >= new Date(c.startsAt) && now < new Date(c.endsAt)
      const campaign = available ? { title: c.title, description: c.description, iconUrl: c.iconUrl, questionCount: c.questionCount, durationSeconds: c.durationSeconds, revealSeconds: c.revealSeconds } : null
      return res.json({ available, campaign, attempt: a ? await view(await delivery(a)) : null })
    } catch { return res.status(503).json({ error: 'QUIZ_UNAVAILABLE' }) }
  })
  router.post('/rooms/:roomId/start', async (req, res) => {
    try {
      const target = await resolve(req); if (!target) return res.status(401).json({ error: 'UNAUTHORIZED' }); if (!target.schedule) return res.status(409).json({ error: 'NO_ACTIVE_SESSION' })
      let a = await finalize(target.schedule._id)
      if (!a) {
        if (target.schedule.giftEnabled !== true) return res.status(409).json({ error: 'QUIZ_NOT_ENABLED' })
        const c = (await campaigns.findOne({ _id: 'global' }))?.campaign
        const now = new Date()
        if (!validateQuizCampaign(c) || !c.enabled || now < new Date(c.startsAt) || now >= new Date(c.endsAt)) return res.status(409).json({ error: 'CAMPAIGN_INACTIVE' })
        const campaign = { ...c, questions: c.questions.slice(0, c.questionCount) }
        try { await attempts.insertOne({ _id: target.schedule._id, roomId: target.room._id, campaign, startedAt: now, deadline: new Date(now.getTime() + c.durationSeconds * 1000), status: 'playing', answers: [], version: 0 }) } catch (e: any) { if (e.code !== 11000) throw e }
        a = await finalize(target.schedule._id)
      }
      return res.json({ attempt: await view(await delivery(a)) })
    } catch { return res.status(503).json({ error: 'QUIZ_UNAVAILABLE' }) }
  })
  router.post('/rooms/:roomId/answer', async (req, res) => {
    const { questionIndex, optionIndex } = req.body || {}
    if (!Number.isSafeInteger(questionIndex) || !Number.isSafeInteger(optionIndex) || questionIndex < 0 || optionIndex < 0) return res.status(400).json({ error: 'INVALID_ANSWER' })
    try {
      const target = await resolve(req); if (!target) return res.status(401).json({ error: 'UNAUTHORIZED' }); if (!target.schedule) return res.status(409).json({ error: 'NO_ACTIVE_SESSION' })
      for (let tries = 0; tries < 20; tries++) {
        const a = await finalize(target.schedule._id)
        if (!a) return res.status(404).json({ error: 'NO_ATTEMPT' })
        if (questionIndex < a.answers.length) return a.answers[questionIndex].optionIndex === optionIndex ? res.json({ attempt: await view(await delivery(a)) }) : res.status(409).json({ error: 'ANSWER_CONFLICT' })
        if (a.status !== 'playing') return res.status(409).json({ error: 'ATTEMPT_FINISHED', attempt: await view(await delivery(a)) })
        if (questionIndex !== a.answers.length || !a.campaign.questions[questionIndex] || optionIndex >= a.campaign.questions[questionIndex].options.length) return res.status(400).json({ error: 'INVALID_ANSWER' })
        const result = await attempts.updateOne({ _id: a._id, status: 'playing', version: a.version, $expr: { $gt: ['$deadline', '$$NOW'] } }, { $set: { answers: [...a.answers, { optionIndex, answeredAt: new Date() }] }, $inc: { version: 1 } })
        if (result.modifiedCount) { const updated = await finalize(a._id); return res.json({ attempt: await view(updated) }) }
      }
      return res.status(409).json({ error: 'RETRY' })
    } catch { return res.status(503).json({ error: 'QUIZ_UNAVAILABLE' }) }
  })
  router.get('/results', staff, async (req, res) => {
    const rawLimit = req.query.limit ?? '50'
    if (typeof rawLimit !== 'string' || !/^[1-9]\d*$/.test(rawLimit) || Number(rawLimit) > 100) return res.status(400).json({ error: 'INVALID_LIMIT' })
    try {
      // Bound work per request; repeated staff reads drain older expired attempts first.
      const expired = await attempts.find({ status: 'playing', deadline: { $lte: new Date() } }, { projection: { _id: 1 } }).sort({ deadline: 1, _id: 1 }).limit(101).toArray()
      for (const attempt of expired.slice(0, 100)) await finalize(attempt._id)
      const docs = await attempts.find({ status: 'finished' }, { projection: { roomId: 1, 'campaign.title': 1, 'campaign.questionCount': 1, startedAt: 1, finishedAt: 1, score: 1, reward: 1, delivered: 1, deliveredAt: 1, status: 1 } }).sort({ finishedAt: -1, _id: -1 }).limit(Number(rawLimit)).toArray()
      const gifts = await schedules.find({ _id: { $in: docs.map(a => a._id) } }, { projection: { quizGift: 1 } }).toArray()
      const giftMap = new Map(gifts.map(s => [s._id.toString(), s.quizGift]))
      const rooms = await db.collection('rooms').find({ _id: { $in: docs.map(a => a.roomId) } }, { projection: { roomId: 1, roomName: 1 } }).toArray()
      const roomMap = new Map(rooms.map(room => [room._id.toString(), room]))
      return res.json({ attempts: docs.map(a => {
        const room = roomMap.get(a.roomId?.toString())
        const gift = giftMap.get(a._id.toString())
        const delivered = gift?.attemptId === a._id.toString()
        return { scheduleId: a._id.toString(), roomObjectId: a.roomId?.toString() ?? null, roomId: room?.roomId ?? null, roomName: room?.roomName ?? null, title: a.campaign?.title ?? null, questionCount: a.campaign?.questionCount ?? null, status: a.status, startedAt: a.startedAt, finishedAt: a.finishedAt, score: a.score, reward: a.reward ?? null, delivered, deliveredAt: delivered ? gift.confirmedAt ?? a.deliveredAt ?? null : null, confirmedBy: delivered ? gift.confirmedBy ?? null : null, confirmedAt: delivered ? gift.confirmedAt ?? null : null }
      }), finalizationPending: expired.length > 100 })
    } catch { return res.status(503).json({ error: 'QUIZ_UNAVAILABLE' }) }
  })
  router.get('/results/:scheduleId', staff, async (req, res) => {
    if (!ObjectId.isValid(req.params.scheduleId) || !/^[a-f\d]{24}$/i.test(req.params.scheduleId)) return res.status(400).json({ error: 'INVALID_ID' })
    try { const a = await finalize(new ObjectId(req.params.scheduleId)); return a ? res.json({ attempt: await view(await delivery(a)) }) : res.status(404).json({ error: 'NO_ATTEMPT' }) } catch { return res.status(503).json({ error: 'QUIZ_UNAVAILABLE' }) }
  })
  router.post('/results/:scheduleId/claim', staff, async (req, res) => {
    if (!/^[a-f\d]{24}$/i.test(req.params.scheduleId)) return res.status(400).json({ error: 'INVALID_ID' })
    const actor = (req as typeof req & { decoded_authorization?: { user_id?: string } }).decoded_authorization?.user_id
    if (typeof actor !== 'string' || !/^[a-f\d]{24}$/i.test(actor)) return res.status(401).json({ error: 'UNAUTHORIZED' })
    try {
      const id = new ObjectId(req.params.scheduleId), a = await finalize(id)
      if (!a) return res.status(404).json({ error: 'NO_ATTEMPT' })
      if (a.status !== 'finished' || !a.reward) return res.status(409).json({ error: 'NO_REWARD' })
      const items = a.reward.items
      if (!Array.isArray(items) || !items.length || items.some((i: any) => !/^[a-f\d]{24}$/i.test(i.menuItemId || '') || typeof i.name !== 'string' || !i.name.trim() || !Number.isSafeInteger(i.quantity) || i.quantity < 1)) return res.status(409).json({ error: 'REWARD_ITEM_UNAVAILABLE', message: 'Quà không hợp lệ; vui lòng liên hệ quản lý.' })
      let schedule = await schedules.findOne({ _id: id })
      // Never publish a previously interrupted experimental claim via the legacy path.
      if (!experimentalStock && schedule?.quizStockClaim && !schedule?.quizGift) return res.status(503).json({ error: 'QUIZ_UNAVAILABLE' })
      if (experimentalStock && schedule?.quizGift?.attemptId !== id.toString()) {
        if (await db.collection('bills').findOne({ scheduleId: { $in: [id, id.toString()] } })) return res.status(409).json({ error: 'BILL_ALREADY_SAVED' })
        try { await fulfillQuizStock(db, id, items, actor) } catch (error) {
          if ((error as Error).message === 'INSUFFICIENT_STOCK') return res.status(409).json({ error: 'STOCK_INSUFFICIENT' })
          if ((error as Error).message === 'CLAIM_CONFLICT') {
            // Re-read after the failed atomic claim: the earlier snapshot can be stale.
            schedule = await schedules.findOne({ _id: id })
            if (schedule?.quizGift?.attemptId === id.toString() && JSON.stringify(schedule.quizGift.items) === JSON.stringify(items)) {
              // A concurrent retry completed the same claim.
            } else {
              if (await db.collection('bills').findOne({ scheduleId: { $in: [id, id.toString()] } })) return res.status(409).json({ error: 'BILL_ALREADY_SAVED' })
              if (!schedule) return res.status(409).json({ error: 'SCHEDULE_NOT_FOUND' })
              // An outstanding claim may already have deducted stock; leave it recoverable.
              if (!schedule.quizStockClaim) {
                if (schedule.status !== 'in use') return res.status(409).json({ error: 'ROOM_ENDED' })
                if (schedule.quizGift != null) return res.status(409).json({ error: 'GIFT_CONFLICT' })
              }
              return res.status(503).json({ error: 'STOCK_CLAIM_INCOMPLETE' })
            }
          } else return res.status(503).json({ error: 'STOCK_CLAIM_INCOMPLETE' })
        }
        schedule = await schedules.findOne({ _id: id })
      }
      if (schedule?.quizGift?.attemptId !== id.toString()) {
        const hasBill = async () => !!(await db.collection('bills').findOne({ scheduleId: { $in: [id, id.toString()] } }))
        if (await hasBill()) return res.status(409).json({ error: 'BILL_ALREADY_SAVED' })
        await schedules.updateOne({ _id: id, status: 'in use', quizGift: null, quizStockClaim: null }, { $set: { quizGift: { attemptId: id.toString(), items, confirmedBy: actor, confirmedAt: new Date() } } })
        schedule = await schedules.findOne({ _id: id })
        if (schedule?.quizGift?.attemptId !== id.toString()) {
          if (await hasBill()) return res.status(409).json({ error: 'BILL_ALREADY_SAVED' })
          if (!schedule) return res.status(409).json({ error: 'SCHEDULE_NOT_FOUND' })
          if (schedule.status !== 'in use') return res.status(409).json({ error: 'ROOM_ENDED' })
          if (schedule.quizGift != null) return res.status(409).json({ error: 'GIFT_CONFLICT' })
          return res.status(409).json({ error: 'ROOM_NOT_AVAILABLE' })
        }
      }
      await attempts.updateOne({ _id: id }, { $set: { delivered: true, ...(schedule.quizGift.confirmedAt ? { deliveredAt: schedule.quizGift.confirmedAt } : {}) } })
      return res.json({ attempt: { ...await view({ ...a, delivered: true }), confirmedBy: schedule.quizGift.confirmedBy ?? null, confirmedAt: schedule.quizGift.confirmedAt ?? null } })
    } catch { return res.status(503).json({ error: 'QUIZ_UNAVAILABLE' }) }
  })
  // Recovery stays available even when new stock claims are disabled. Require the
  // observed token so a stale operator cannot abort a later claim.
  router.get('/results/:scheduleId/stock-recovery', admin, async (req, res) => {
    if (!/^[a-f\d]{24}$/i.test(req.params.scheduleId)) return res.status(400).json({ error: 'INVALID_ID' })
    try {
      const schedule = await schedules.findOne({ _id: new ObjectId(req.params.scheduleId) })
      if (!schedule) return res.status(404).json({ error: 'SCHEDULE_NOT_FOUND' })
      const claim = schedule.quizStockClaim
      return res.json({ claim: claim?.token ? { token: claim.token.toString(), state: claim.state, items: claim.items, createdAt: claim.createdAt } : null, delivered: !!schedule.quizGift })
    } catch { return res.status(503).json({ error: 'QUIZ_UNAVAILABLE' }) }
  })
  router.post('/results/:scheduleId/stock-recovery', admin, async (req, res) => {
    if (!/^[a-f\d]{24}$/i.test(req.params.scheduleId) || typeof req.body?.token !== 'string' || !/^[a-f\d]{24}$/i.test(req.body.token)) return res.status(400).json({ error: 'INVALID_ID' })
    try {
      await compensateQuizStock(db, new ObjectId(req.params.scheduleId), new ObjectId(req.body.token))
      return res.json({ recovered: true })
    } catch (error) {
      if ((error as Error).message === 'CLAIM_CONFLICT') return res.status(409).json({ error: 'STOCK_RECOVERY_CONFLICT' })
      return res.status(503).json({ error: 'STOCK_RECOVERY_FAILED' })
    }
  })
  return router
}
