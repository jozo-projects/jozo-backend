import { Router, Request } from 'express'
import { ObjectId } from 'mongodb'
import { createHash, randomBytes, randomInt, randomUUID } from 'crypto'
import { RoomScheduleStatus, RoomType, UserRole } from '~/constants/enum'
import { protect } from '~/middlewares/auth.middleware'
import { ErrorWithStatus } from '~/models/Error'
import database from '~/services/database.service'
import redis from '~/services/redis.service'
import { acquireBoardGate } from '~/services/boardGameGate'
import menu from '~/services/fnbMenuItem.service'
import {
  assertSelectionsMatchGroups,
  resolveEffectiveCustomizationGroups
} from '~/services/fnbMenuCustomization.service'
import { cancelBoardOrder, boardPending, boardEvent, reserveBoardOrder, BoardPending } from '~/services/boardPending'
import { roomMusicEventEmitter } from '~/services/roomMusic.service'
import { boardOptionPrice } from '~/utils/boardOptionPrice'
import { normalizeFnbOrder } from '~/utils/fnbOrderLines'
import { wrapRequestHandler as wrap } from '~/utils/handlers'
import { assertValidFnbOrderPayload } from '~/utils/validateFnbOrderPayload'

const router = Router()
const ttl = 8 * 3600
const hash = (value: string) => createHash('sha256').update(value).digest('hex')
function fail(status = 401): never {
  throw new ErrorWithStatus({
    status,
    message: status === 401 ? 'PIN hoặc phiên bàn không hợp lệ.' : 'Không thể đặt món. Vui lòng kiểm tra lại.'
  })
}

async function boardRoom(requestedCode: string) {
  const singleArea = requestedCode === "area"
  if (!singleArea && !/^(0|[1-9]\d{0,9})$/.test(requestedCode)) fail()
  const rooms = await database.rooms
    .find(singleArea ? { roomType: RoomType.BoardGame } : { roomId: Number(requestedCode) })
    .limit(2)
    .toArray()
  const room = rooms[0]
  if (rooms.length !== 1 || room.roomType !== RoomType.BoardGame) fail()
  // A fixed QR is valid only if there is exactly one configured Board Game area.
  // Keep the actual room ID in the session scope and pending order records.
  const code = String(room.roomId)
  if (!/^(0|[1-9]\d{0,9})$/.test(code)) fail()
  return { room, code }
}

function bookingPinKey(roomId: ObjectId, scheduleId: ObjectId, revision = 0) {
  return 'bg:pin4:booking:' + hash([roomId, scheduleId, revision].join(':'))
}

async function active(requestedCode: string) {
  const { room, code } = await boardRoom(requestedCode)
  const rows = await database.roomSchedule
    .find({ roomId: room._id, status: RoomScheduleStatus.InUse })
    .limit(2)
    .toArray()
  const row = rows[0]
  if (
    rows.length !== 1 ||
    row.roomType !== RoomType.BoardGame ||
    !(row.startTime <= new Date()) ||
    (row.endTime && row.endTime <= new Date()) ||
    (await database.bills.findOne({ scheduleId: row._id }))
  )
    fail()
  const scope = hash([code, room._id, row._id, row.startTime.getTime(), row.boardAccessRevision ?? 0].join(':'))
  return { room, row, scope, code }
}

function bearer(req: Request) {
  const token = req.headers.authorization?.match(/^Bearer ([a-f0-9]{64})$/)?.[1]
  if (!token) fail()
  return 'bg:access:' + hash(token)
}
async function authorized(req: Request) {
  const key = bearer(req)
  const scope = await redis.get(key)
  if (!scope) fail()
  const state = await active(req.params.code)
  if (scope !== state.scope) fail()
  return state
}

router.use((_req, res, next) => {
  res.set('Cache-Control', 'private, no-store')
  next()
})
router.post(
  '/:code/pin',
  protect([UserRole.Admin, UserRole.Staff]),
  wrap(async (req, res) => {
    const scheduleId = req.body?.scheduleId
    if (typeof scheduleId !== 'string' || !ObjectId.isValid(scheduleId)) fail(400)
    const { room } = await boardRoom(req.params.code)
    const row = await database.roomSchedule.findOne({ _id: new ObjectId(scheduleId), roomId: room._id,
      status: { $in: [RoomScheduleStatus.Booked, RoomScheduleStatus.InUse] } })
    if (!row || row.roomType !== RoomType.BoardGame || (await database.bills.findOne({ scheduleId: row._id }))) fail(409)
    const key = bookingPinKey(room._id, row._id, row.boardPinRevision)
    const pinTtl = Math.max(35 * 86400, Math.ceil((row.startTime.getTime() - Date.now()) / 1000) + 86400)
    await redis.set(key, randomInt(10000).toString().padStart(4, '0'), 'EX', pinTtl, 'NX')
    await redis.expire(key, pinTtl)
    res.json({ pin: await redis.get(key) })
  })
)
router.post(
  '/:code/unlock',
  wrap(async (req, res) => {
    const { scope, room, row } = await active(req.params.code)
    const pin = req.body?.pin
    if (typeof pin !== 'string' || !/^\d{4}$/.test(pin)) fail()
    // Atomic PIN comparison and failed-guess limits; valid guests do not consume the budget.
    const verdict = await redis.eval(
      `local function count(k) return tonumber(redis.call('GET',k) or '0') end
      local function hit(k,seconds)
        local n=redis.call('INCR',k)
        if n==1 then redis.call('EXPIRE',k,seconds) end
      end
      if count(KEYS[2])>=5 or count(KEYS[3])>=5 or count(KEYS[4])>=20 then return -1 end
      if redis.call('GET',KEYS[1])==ARGV[1] then return 1 end
      hit(KEYS[2],60); hit(KEYS[3],60); hit(KEYS[4],3600)
      return 0`,
      4,
      bookingPinKey(room._id, row._id, row.boardPinRevision),
      'bg:pin4:attempt:' + scope,
      'bg:pin4:caller:' + hash(req.ip ?? req.socket.remoteAddress ?? 'unknown') + ':' + scope,
      'bg:pin4:hour:' + scope,
      pin
    )
    if (Number(verdict) === -1) fail(429)
    if (Number(verdict) !== 1) fail()
    const token = randomBytes(32).toString('hex')
    await redis.setex('bg:access:' + hash(token), ttl, scope)
    if (req.headers.authorization?.match(/^Bearer [a-f0-9]{64}$/)) await redis.del(bearer(req))
    res.json({ token })
  })
)
router.post(
  '/:code/logout',
  wrap(async (req, res) => {
    const key = bearer(req)
    const scope = await redis.get(key)
    if (scope && scope !== req.body?.scope) fail(409)
    await redis.del(key)
    res.json({ success: true })
  })
)

router.get(
  '/:code/me',
  wrap(async (req, res) => {
    const { room, row, scope, code } = await authorized(req)
    const records = await boardPending().find({ scope, scheduleId: row._id }).sort({ createdAt: -1 }).toArray()
    const history = records.map(({ _id, items, totalAmount, createdAt, status }) => ({
      id: _id,
      items,
      totalAmount,
      time: createdAt.getTime(),
      status: status === 'reserving' ? 'check' : status
    }))
    const items = req.query.history
      ? []
      : await Promise.all(
          (await menu.getAllMenuItems())
            .filter(
              (item) =>
                item.isActive !== false &&
                !item.hasVariant &&
                ['drink', 'snack'].includes(item.category) &&
                item.price > 0
            )
            .map(async (item) => ({
              id: String(item._id),
              name: item.name,
              price: item.price,
              categoryId: item.category,
              image: item.image ?? null,
              description: '',
              isAvailable: item.inventory?.quantity > 0 && (await menu.isMenuItemEffectivelyActive(item)),
              options: (await resolveEffectiveCustomizationGroups(item)).map((group) => ({
                id: group.groupKey,
                name: group.label,
                minSelect: group.minSelect,
                maxSelect: group.maxSelect,
                choices: group.options.map((o) => ({
                  id: o.optionKey,
                  label: o.label,
                  priceAdjustment: o.priceDelta ?? 0
                }))
              }))
            }))
        )
    if ((await authorized(req)).scope !== scope) fail()
    res.json({
      roomName: room.roomName || 'Bàn ' + code,
      scope,
      items,
      history
    })
  })
)

router.post(
  '/:code/orders',
  wrap(async (req, res) => {
    const { row, room, scope, code } = await authorized(req)
    const { cart: raw, requestId } = req.body ?? {}
    if (req.body?.scope !== scope) fail()
    if (
      typeof requestId !== 'string' ||
      !/^[a-f0-9-]{36}$/.test(requestId) ||
      !Array.isArray(raw?.lines) ||
      !raw.lines.length ||
      raw.lines.length > 50
    )
      fail(400)
    assertValidFnbOrderPayload(raw, 'cart', { requireNonEmpty: true })
    const cart = normalizeFnbOrder(raw)
    const id = 'bg-' + hash(String(row._id) + ':' + requestId)
    const digest = hash(JSON.stringify(raw.lines))
    const scheduleId = String(row._id)
    const release = await acquireBoardGate(scheduleId, 'reserve')
    try {
      if ((await authorized(req)).scope !== scope) fail()
      const prior = await boardPending().findOne({ _id: id })
      if (prior) {
        if (prior.scope !== scope || prior.digest !== digest || prior.status === 'reserving') fail(409)
      } else {
        if (await boardPending().findOne({ scheduleId: row._id, status: 'reserving' })) fail(409)
        const items = []
        const changes = new Map<string, { itemId: string; delta: number; item: { name: string }; isVariant: boolean }>()
        for (const line of cart.lines) {
          line.lineId = randomUUID()
          const { itemId, quantity, category, selections } = line
          if (!/^[a-f0-9]{24}$/.test(itemId) || quantity > 99 || (selections?.length ?? 0) > 50) fail(400)
          const item = await menu.getMenuItemById(itemId)
          if (
            !item ||
            !(await menu.isMenuItemEffectivelyActive(item)) ||
            item.hasVariant ||
            item.category !== category ||
            !item.inventory ||
            !Number.isFinite(item.price) ||
            item.price <= 0
          )
            fail(400)
          const groups = await resolveEffectiveCustomizationGroups(item)
          assertSelectionsMatchGroups(itemId, item.name, groups, selections)
          const price = item.price + boardOptionPrice(groups, selections)
          const labels = selections?.map(
            (s) =>
              groups.find((g) => g.groupKey === s.groupKey)?.options.find((o) => o.optionKey === s.optionKey)?.label
          )
          items.push({
            itemId,
            name: item.name,
            quantity,
            price,
            note: [...(labels ?? []), line.note].filter(Boolean).join(' · ')
          })
          const delta = (changes.get(itemId)?.delta ?? 0) + quantity
          if (delta > 99 || !Number.isFinite(price) || price < 0) fail(400)
          changes.set(itemId, { itemId, delta, item, isVariant: true })
        }
        const batch = [...changes.values()]
        const totalAmount = items.reduce((sum, i) => sum + i.quantity * i.price, 0)
        if ((await authorized(req)).scope !== scope) fail()
        const notification: BoardPending = {
          _id: id,
          scheduleId: row._id,
          roomId: room._id,
          code,
          scope,
          digest,
          createdAt: new Date(),
          status: 'reserving',
          cart,
          items,
          totalAmount,
          roomName: room.roomName || 'Bàn ' + code,
          itemDeltas: batch.map(({ itemId, delta }) => ({ itemId, delta }))
        }
        await release.write(() =>
          reserveBoardOrder(notification, batch, async () => {
            if ((await authorized(req)).scope !== scope) fail()
          })
        )
        try {
          roomMusicEventEmitter.emit('admin_notification', boardEvent(notification))
        } catch {
          // Staff hydration reads the same committed notification from Mongo.
          console.warn('Board order awaiting notification replay', id)
        }
      }
    } finally {
      await release()
    }
    res.json({ success: true })
  })
)
router.post(
  '/:code/orders/:id/cancel',
  protect([UserRole.Admin, UserRole.Staff]),
  wrap(async (req, res) => {
    const actor = req.decoded_authorization?.user_id
    if (!actor || !/^bg-[a-f0-9]{64}$/.test(req.params.id)) fail(403)
    await cancelBoardOrder(req.params.code, req.params.id, actor)
    res.json({ success: true })
  })
)
export default router
