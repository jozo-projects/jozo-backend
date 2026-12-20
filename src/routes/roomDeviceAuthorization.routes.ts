import { createHash, timingSafeEqual } from 'crypto'
import { RequestHandler, Router } from 'express'
import { Db, ObjectId } from 'mongodb'
import { TokenType, UserRole } from '~/constants/enum'
import { protect } from '~/middlewares/auth.middleware'
import databaseService from '~/services/database.service'
import { RoomDeviceAuthorizationFoundation } from '~/services/roomDeviceAuthorization.foundation'
import { verifyToken } from '~/utils/jwt'
import { invalidateLegacyDeviceSockets, mutateDeviceSlot } from '~/sockets/deviceAuth'
import { deviceAuthorizationChanged } from '~/services/roomDeviceAuthorization.events'
import { getDeviceAuthorizationEnabled, setDeviceAuthorizationEnabled } from '~/services/roomDeviceAuthorization.config'
import redis from '~/services/redis.service'
import { getRoomSelectionPinHash, setRoomSelectionPin, verifyRoomSelectionPin } from '~/services/roomSelectionPin'
import { ErrorWithStatus } from '~/models/Error'
import { wrapRequestHandler } from '~/utils/handlers'

export const requireManagementAccessToken: RequestHandler = async (req, res, next) => {
  const match = /^Bearer ([^\s]+)$/.exec(req.get('Authorization') || '')
  if (!match) return res.status(401).json({ error: 'UNAUTHORIZED' })
  try {
    const token = await verifyToken(match[1])
    if (token.token_type !== TokenType.AccessToken) return res.status(401).json({ error: 'UNAUTHORIZED' })
    return protect([UserRole.Admin, UserRole.Staff])(req, res, (error?: any) => {
      if (error) return next(error)
      // Derived only after both JWT and current account authorization succeed.
      res.locals.pushSessionHash = createHash('sha256').update(match[1]).digest('hex')
      return next()
    })
  } catch {
    return res.status(401).json({ error: 'UNAUTHORIZED' })
  }
}

export const requireAdminAccessToken: RequestHandler = async (req, res, next) => {
  const match = /^Bearer ([^\s]+)$/.exec(req.get('Authorization') || '')
  if (!match) return res.status(401).json({ error: 'UNAUTHORIZED' })
  try {
    const token = await verifyToken(match[1])
    if (token.token_type !== TokenType.AccessToken) return res.status(401).json({ error: 'UNAUTHORIZED' })
    return protect([UserRole.Admin])(req, res, next)
  } catch { return res.status(401).json({ error: 'UNAUTHORIZED' }) }
}

type DeviceType = 'video' | 'control'
const validId = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9_-]{43}$/.test(value)
const validProof = (value: unknown): value is string =>
  validId(value) && Buffer.from(value, 'base64url').toString('base64url') === value

// Process-local only: production with multiple replicas needs a shared gateway/store limiter.
// Proof quotas are the normal per-device limit. A much wider IP ceiling is a
// last-resort guard against rotating proofs; it can still affect shared NATs.
function limiter(ipLimit: number, proofLimit: number): RequestHandler {
  const counts = new Map<string, { count: number; until: number }>()
  const maxEntries = 10000
  return (req, res, next) => {
    const now = Date.now()
    for (const [key, entry] of counts) if (entry.until <= now) counts.delete(key)
    const p = req.body?.proof
    const ipKey = `ip:${req.ip}`
    const proofKey = validProof(p) ? `proof:${createHash('sha256').update(p).digest('hex')}` : null
    const keys = [ipKey, ...(proofKey ? [proofKey] : [])]
    // Fail closed at capacity rather than evicting live entries and resetting quotas.
    if (counts.size + keys.filter((key) => !counts.has(key)).length > maxEntries) {
      const earliest = Math.min(...Array.from(counts.values(), (entry) => entry.until))
      const retryAfterSeconds = Math.max(1, Math.ceil((earliest - now) / 1000))
      return res.set('Retry-After', String(retryAfterSeconds)).status(429).json({ error: 'RATE_LIMITED', retryAfterSeconds })
    }
    const increment = (key: string) => {
      const entry = counts.get(key) ?? { count: 0, until: now + 60000 }
      entry.count++
      counts.set(key, entry)
      return entry.count
    }
    const proofCount = proofKey ? increment(proofKey) : 0
    // One already-limited device must not consume the shared NAT budget.
    const ipCount = proofCount > proofLimit ? 0 : increment(ipKey)
    if (ipCount > ipLimit || proofCount > proofLimit) {
      const until = Math.max(ipCount > ipLimit ? counts.get(ipKey)!.until : 0, proofCount > proofLimit && proofKey ? counts.get(proofKey)!.until : 0)
      const retryAfterSeconds = Math.max(1, Math.ceil((until - now) / 1000))
      return res.set('Retry-After', String(retryAfterSeconds)).status(429).json({ error: 'RATE_LIMITED', retryAfterSeconds })
    }
    next()
  }
}

export function createRoomDeviceAuthorizationRouter(
  db: Pick<Db, 'collection'>,
  adminAuth: RequestHandler = requireManagementAccessToken
): Router {
  const router = Router()
  const foundation = new RoomDeviceAuthorizationFoundation(db)
  const limitCreate = limiter(3000, 30)
  const limitStatus = limiter(6000, 30)
  router.use((_req, res, next) => {
    res.set('Cache-Control', 'no-store')
    next()
  })
  // Development HTTP is restricted to a direct loopback connection, never a forwarded request.
  const isLocalPinHttp = (req: import('express').Request, emulator = false, requireOptIn = true) =>
    process.env.NODE_ENV !== 'production' && (!requireOptIn || process.env.ROOM_SELECTION_LOCAL_HTTP === '1') &&
    ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress || '') &&
    (emulator ? /^(localhost|127\.0\.0\.1|\[::1\]|10\.0\.2\.2)(?::\d+)?$/i : /^(localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i).test(req.get('host') || '') &&
    !req.get('forwarded') && !req.get('x-forwarded-for') && !req.get('x-forwarded-host') && !req.get('x-forwarded-proto')
  // A proxy-held secret authenticates HTTPS forwarding even when the backend port is public.
  const isAuthenticatedPinProxy = (req: import('express').Request) => {
    const secret = process.env.ROOM_SELECTION_PROXY_SECRET
    const supplied = req.get('X-Jozo-Pin-Proxy')
    if (!secret || secret.length < 32 || !supplied || req.get('X-Forwarded-Proto') !== 'https') return false
    const expectedHash = createHash('sha256').update(secret).digest()
    const suppliedHash = createHash('sha256').update(supplied).digest()
    return timingSafeEqual(expectedHash, suppliedHash)
  }
  // This quota is global across replicas and counts every attempt, including successes.
  // A shared quota prevents attackers bypassing a weak PIN by rotating source IPs.
  router.post('/permitted-rooms', async (req, res) => {
    const proxy = process.env.ROOM_SELECTION_HTTPS_PROXY
    const secure = Boolean((req.socket as import('tls').TLSSocket).encrypted) ||
      Boolean(proxy && req.socket.remoteAddress === proxy && req.get('X-Forwarded-Proto') === 'https') || isAuthenticatedPinProxy(req) || isLocalPinHttp(req, true)
    if (!secure) return res.status(403).json({ error: 'HTTPS_REQUIRED' })
    let configured: string | null
    try { configured = await getRoomSelectionPinHash(db) }
    catch { return res.status(503).json({ error: 'PIN_UNAVAILABLE' }) }
    if (!configured) return res.status(503).json({ error: 'PIN_UNAVAILABLE' })
    try {
      if (redis.status !== 'ready') throw new Error('limiter unavailable')
      const result = await redis.eval(
        "local n = redis.call('INCR', KEYS[1]); if n == 1 then redis.call('EXPIRE', KEYS[1], 900) end; return {n, redis.call('TTL', KEYS[1])}",
        1, 'room_selection_pin_attempts:v1'
      ) as number[]
      if (!Array.isArray(result) || !Number.isInteger(result[0]) || !Number.isInteger(result[1]) || result[1] < 0) throw new Error('limiter unavailable')
      if (result[0] > 5) {
        const retryAfterSeconds = Math.max(1, result[1])
        return res.set('Retry-After', String(retryAfterSeconds)).status(429).json({ error: 'RATE_LIMITED', retryAfterSeconds })
      }
    } catch { return res.status(503).json({ error: 'LIMITER_UNAVAILABLE' }) }
    if (Object.keys(req.query).length || !req.body || typeof req.body !== 'object' || Array.isArray(req.body) ||
      Object.keys(req.body).length !== 1 || typeof req.body.pin !== 'string' || !/^\d{4}$/.test(req.body.pin))
      return res.status(400).json({ error: 'INVALID_INPUT' })
    try {
      if (!(await verifyRoomSelectionPin(req.body.pin, configured))) return res.status(401).json({ error: 'INVALID_PIN' })
      if (await getRoomSelectionPinHash(db) !== configured) return res.status(401).json({ error: 'INVALID_PIN' })
    } catch { return res.status(503).json({ error: 'PIN_UNAVAILABLE' }) }
    try {
      const rooms = await db.collection('rooms').find({ roomType: /^(small|medium|large)$/i }, { projection: { _id: 0, roomId: 1, roomName: 1 } }).sort({ roomId: 1 }).toArray()
      return res.json({ rooms: rooms.map((room) => ({ roomId: room.roomId, roomName: room.roomName })) })
    } catch { return res.status(503).json({ error: 'ROOMS_UNAVAILABLE' }) }
  })
  router.get('/admin/room-selection-pin', requireAdminAccessToken, wrapRequestHandler(async (_req, res) => {
    try { return res.json({ configured: (await getRoomSelectionPinHash(db)) !== null }) }
    catch { throw new ErrorWithStatus({ status: 503, code: 'PIN_UNAVAILABLE', message: 'Không thể tải cấu hình PIN. Vui lòng thử lại sau.' }) }
  }))
  router.put('/admin/room-selection-pin', requireAdminAccessToken, wrapRequestHandler(async (req, res) => {
    const proxy = process.env.ROOM_SELECTION_HTTPS_PROXY
    if (!(req.socket as import('tls').TLSSocket).encrypted &&
      !(proxy && req.socket.remoteAddress === proxy && req.get('X-Forwarded-Proto') === 'https') && !isAuthenticatedPinProxy(req) && !isLocalPinHttp(req))
      throw new ErrorWithStatus({ status: 403, code: 'HTTPS_REQUIRED', message: 'Không thể xác minh kết nối an toàn. Vui lòng kiểm tra cấu hình HTTPS và proxy.' })
    if (Object.keys(req.query).length || !req.body || typeof req.body !== 'object' || Array.isArray(req.body) ||
      Object.keys(req.body).length !== 1 || typeof req.body.pin !== 'string' || !/^\d{4}$/.test(req.body.pin))
      throw new ErrorWithStatus({ status: 400, code: 'INVALID_INPUT', message: 'PIN phải gồm 4 chữ số.' })
    try { await setRoomSelectionPin(db, req.body.pin); return res.json({ configured: true }) }
    catch { throw new ErrorWithStatus({ status: 503, code: 'PIN_UNAVAILABLE', message: 'Không thể lưu PIN. Vui lòng kiểm tra lại trước khi thử lại.' }) }
  }))
  router.get('/config', async (_req, res) => {
    try { return res.json({ enabled: await getDeviceAuthorizationEnabled(db) }) }
    catch { return res.status(503).json({ error: 'CONFIG_UNAVAILABLE' }) }
  })
  router.put('/admin/config', requireAdminAccessToken, async (req, res) => {
    if (!req.body || typeof req.body.enabled !== 'boolean' || Object.keys(req.body).length !== 1 || Object.keys(req.query).length)
      return res.status(400).json({ error: 'INVALID_INPUT' })
    try {
      await setDeviceAuthorizationEnabled(db, req.body.enabled)
      if (req.body.enabled) invalidateLegacyDeviceSockets()
      return res.json({ enabled: req.body.enabled })
    } catch { return res.status(503).json({ error: 'CONFIG_UNAVAILABLE' }) }
  })
  const handle =
    (fn: (body: any) => Promise<{ status?: number; data: unknown }>): RequestHandler =>
    async (req, res) => {
      try {
        if (Object.keys(req.query).length || !req.body || typeof req.body !== 'object' || Array.isArray(req.body))
          return res.status(400).json({ error: 'INVALID_INPUT' })
        const result = await fn(req.body)
        return res.status(result.status ?? 200).json(result.data)
      } catch {
        return res.status(500).json({ error: 'INTERNAL_ERROR' })
      }
    }
  const resolve = async (body: any): Promise<string | null> => {
    if (!Number.isSafeInteger(body.roomId) || body.roomId < 0 || !['video', 'control'].includes(body.clientType))
      return null
    const room = await db.collection('rooms').findOne({ roomId: body.roomId }, { projection: { _id: 1 } })
    return room?._id?.toString() ?? null
  }
  const validate = async (body: any) => {
    if (!Number.isSafeInteger(body.roomId) || body.roomId < 0 || !['video', 'control'].includes(body.clientType))
      return { error: { status: 400, data: { error: 'INVALID_INPUT' } } }
    const room = await resolve(body)
    if (!room) return { error: { status: 404, data: { error: 'ROOM_NOT_FOUND' } } }
    return { room, type: body.clientType as DeviceType }
  }
  const requireControlPin: RequestHandler = async (req, res, next) => {
    if (req.body?.clientType !== 'control') return next()
    const deny = (status: number, code: string, message: string, retryAfterSeconds?: number) =>
      res.status(status).json({ code, error: code, message, ...(retryAfterSeconds === undefined ? {} : { retryAfterSeconds }) })
    const proxy = process.env.ROOM_SELECTION_HTTPS_PROXY
    if (!(req.socket as import('tls').TLSSocket).encrypted &&
      !(proxy && req.socket.remoteAddress === proxy && req.get('X-Forwarded-Proto') === 'https') &&
      !isAuthenticatedPinProxy(req) && !(isLocalPinHttp(req, true, false) && !req.get('X-Jozo-Pin-Proxy')))
      return void deny(403, 'HTTPS_REQUIRED', 'Không thể xác minh kết nối an toàn. Vui lòng kiểm tra cấu hình HTTPS và proxy.')
    // Release 0.7 compatibility only. These hints are spoofable: they never grant
    // control. Keep HTTPS, creation limits, proof validation and admin approval.
    const legacyAndroid = req.get('User-Agent') === 'okhttp/4.12.0' &&
      !Object.keys(req.headers).some(key => key === 'origin' || key === 'referer' || key.startsWith('sec-fetch-')) &&
      Object.keys(req.body).sort().join(',') === 'clientType,proof,roomId' &&
      validProof(req.body.proof) && Number.isSafeInteger(req.body.roomId) && req.body.roomId >= 0
    const quota = legacyAndroid ? 'room_control_enrollment_legacy:v1' : 'room_control_enrollment_pin:v1'
    // Count every attempt, including successes and malformed PINs. Use the TCP peer,
    // never untrusted forwarded IPs; a proxy/NAT consequently shares the IP budget.
    try {
      if (redis.status !== 'ready') throw new Error('limiter unavailable')
      const ip = (req.socket.remoteAddress || 'unknown').replace(/^::ffff:/, '')
      const result = await redis.eval(
        "local function hit(k) local n = redis.call('INCR', k); if n == 1 then redis.call('EXPIRE', k, 900) end; return {n, redis.call('TTL', k)} end; local ip = hit(KEYS[1]); local global = hit(KEYS[2]); return {ip[1], ip[2], global[1], global[2]}",
        2, `${quota}:ip:${createHash('sha256').update(ip).digest('hex')}`, `${quota}:global`
      ) as number[]
      if (!Array.isArray(result) || result.length !== 4 || result.some(n => !Number.isSafeInteger(n)) ||
        result[0] < 1 || result[2] < 1 || result[1] < 0 || result[3] < 0) throw new Error('limiter unavailable')
      if (result[0] > 5 || result[2] > 20) {
        const retry = Math.max(1, result[0] > 5 ? result[1] : 0, result[2] > 20 ? result[3] : 0)
        res.set('Retry-After', String(retry))
        return void deny(429, 'RATE_LIMITED', 'Đã thử PIN quá nhiều lần. Vui lòng thử lại sau.', retry)
      }
    } catch { return void deny(503, 'LIMITER_UNAVAILABLE', 'Không thể kiểm tra giới hạn thử PIN. Vui lòng thử lại sau.') }
    if (legacyAndroid) return next()
    if (req.body.pin === undefined || req.body.pin === '')
      return void deny(400, 'PIN_REQUIRED', 'Vui lòng nhập PIN để gửi yêu cầu điều khiển.')
    if (typeof req.body.pin !== 'string' || !/^\d{4}$/.test(req.body.pin))
      return void deny(400, 'INVALID_INPUT', 'PIN phải gồm 4 chữ số.')
    try {
      const configured = await getRoomSelectionPinHash(db)
      if (!configured) return void deny(503, 'PIN_UNAVAILABLE', 'Chưa có PIN hoặc không thể tải cấu hình PIN. Vui lòng liên hệ quản trị viên.')
      if (!(await verifyRoomSelectionPin(req.body.pin, configured)) || await getRoomSelectionPinHash(db) !== configured)
        return void deny(401, 'INVALID_PIN', 'PIN không đúng. Vui lòng thử lại.')
    } catch { return void deny(503, 'PIN_UNAVAILABLE', 'Không thể tải cấu hình PIN. Vui lòng thử lại sau.') }
    return next()
  }
  const validLocation = (value: any): boolean => {
    if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).sort().join(',') !== 'accuracy,capturedAt,latitude,longitude' ||
      !Number.isFinite(value.latitude) || Math.abs(value.latitude) > 90 ||
      !Number.isFinite(value.longitude) || Math.abs(value.longitude) > 180 ||
      !Number.isFinite(value.accuracy) || value.accuracy < 0 || value.accuracy > 100000 ||
      typeof value.capturedAt !== 'string') return false
    // ISO 8601 timezone/seconds; preserve native nanosecond strings, compare at millisecond precision.
    const match = /^(\d{4})-(\d{2})-(\d{2})T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,9})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.exec(value.capturedAt)
    if (!match || Number(match[2]) < 1 || Number(match[2]) > 12 || Number(match[3]) < 1 ||
      Number(match[3]) > new Date(Date.UTC(Number(match[1]), Number(match[2]), 0)).getUTCDate()) return false
    const captured = Date.parse(value.capturedAt), now = Date.now()
    return Number.isFinite(captured) && captured >= now - 600000 && captured <= now + 60000
  }
  router.post(
    '/requests',
    limitCreate,
    requireControlPin,
    handle(async (body) => {
      if (!validProof(body.proof)) return { status: 400, data: { error: 'INVALID_INPUT' } }
      const v = await validate(body)
      if (v.error) return v.error
      if (body.deviceName !== undefined && (typeof body.deviceName !== 'string' || !body.deviceName.trim() || body.deviceName.length > 120 || /[\u0000-\u001f\u007f]/.test(body.deviceName)))
        return { status: 400, data: { error: 'INVALID_INPUT' } }
      if (body.location !== undefined && !validLocation(body.location))
        return { status: 400, data: { code: 'INVALID_LOCATION', error: 'INVALID_LOCATION', message: 'Vị trí không hợp lệ hoặc đã quá cũ. Vui lòng lấy lại vị trí và thử lại.' } }
      const request = await foundation.request(v.room!, v.type!, body.proof, body.deviceName?.trim(), body.location)
      deviceAuthorizationChanged()
      return { data: request }
    })
  )
  router.post(
    '/status',
    limitStatus,
    handle(async (body) => {
      if (!validProof(body.proof) || !validId(body.id)) return { status: 400, data: { error: 'INVALID_INPUT' } }
      const v = await validate(body)
      if (v.error) return v.error
      const status = await foundation.status(v.room!, v.type!, body.id, body.proof)
      return status ? { data: { status } } : { status: 404, data: { error: 'NOT_FOUND' } }
    })
  )
  router.get('/admin', adminAuth, async (_req, res) => {
    try {
      const pending = await db
        .collection('room_device_authorization_foundation_requests')
        .aggregate([
          { $match: { status: 'pending', $expr: { $gt: ['$expiresAt', '$$NOW'] } } },
          {
            $lookup: {
              from: 'room_device_authorization_foundation',
              localField: 'slot',
              foreignField: '_id',
              as: 'slots'
            }
          },
          { $match: { $expr: { $ne: ['$_id', { $arrayElemAt: ['$slots.active.id', 0] }] } } },
          { $sort: { createdAt: 1, _id: 1 } },
          { $limit: 1001 },
          { $project: { _id: 0, id: '$_id', slot: 1, createdAt: 1, expiresAt: 1, deviceName: 1, location: 1 } }
        ])
        .toArray()
      // A rejected TV polls every 7s. Show it only while seen recently; a
      // closed or offline TV remains rejected but need not leave a stale icon.
      const rejected = await db
        .collection('room_device_authorization_foundation_requests')
        .aggregate([
          { $match: { status: 'rejected', slot: /:video$/, $expr: { $gt: ['$rejectedLastSeenAt', { $subtract: ['$$NOW', 30000] }] } } },
          { $sort: { createdAt: -1, _id: -1 } },
          { $limit: 1001 },
          { $project: { _id: 0, id: '$_id', slot: 1, createdAt: 1, expiresAt: 1, deviceName: 1, location: 1 } }
        ])
        .toArray()
      const active = await db
        .collection('room_device_authorization_foundation')
        .aggregate([
          { $match: { active: { $ne: null } } },
          { $sort: { _id: 1 } },
          { $limit: 1001 },
          { $project: { _id: 0, slot: '$_id', id: '$active.id', deviceName: '$active.deviceName', location: '$active.location' } }
        ])
        .toArray()
      const records = [...pending, ...active, ...rejected]
      const ids = records.map((r) => String(r.slot).split(':')[0]).filter((id) => ObjectId.isValid(id))
      const rooms = await db
        .collection('rooms')
        .find({ _id: { $in: ids.map((id) => new ObjectId(id)) } }, { projection: { roomId: 1, roomName: 1 } })
        .toArray()
      const byId = new Map(rooms.map((room) => [room._id.toString(), room]))
      const display = (record: any) => {
        const [id, clientType] = String(record.slot).split(':')
        const room = byId.get(id)
        if (!room || !['video', 'control'].includes(clientType)) return null
        const { slot, ...rest } = record
        return { ...rest, roomId: room.roomId, roomName: room.roomName, clientType }
      }
      return res.json({
        pending: pending.slice(0, 1000).map(display).filter(Boolean),
        active: active.slice(0, 1000).map(display).filter(Boolean),
        rejected: rejected.slice(0, 1000).map(display).filter(Boolean),
        truncated: pending.length > 1000 || active.length > 1000 || rejected.length > 1000
      })
    } catch {
      return res.status(500).json({ error: 'INTERNAL_ERROR' })
    }
  })
  router.post(
    '/admin/approve',
    adminAuth,
    handle(async (body) => {
      if (!validId(body.id) || !(body.expectedActiveId === null || validId(body.expectedActiveId)))
        return { status: 400, data: { error: 'INVALID_INPUT' } }
      const v = await validate(body)
      if (v.error) return v.error
      const ok = await mutateDeviceSlot(v.room!, v.type!, () => foundation.approve(v.room!, v.type!, body.id, body.expectedActiveId))
      if (ok) deviceAuthorizationChanged([body.id, ...(body.expectedActiveId ? [body.expectedActiveId] : [])])
      return ok ? { data: { approved: true } } : { status: 409, data: { error: 'CONFLICT_OR_EXPIRED' } }
    })
  )
  router.post(
    '/admin/reject',
    adminAuth,
    handle(async (body) => {
      if (!validId(body.id)) return { status: 400, data: { error: 'INVALID_INPUT' } }
      const v = await validate(body)
      if (v.error) return v.error
      const ok = await foundation.reject(v.room!, v.type!, body.id)
      if (ok) deviceAuthorizationChanged([body.id])
      return ok ? { data: { rejected: true } } : { status: 409, data: { error: 'CONFLICT_OR_EXPIRED' } }
    })
  )
  router.post(
    '/admin/reopen',
    adminAuth,
    handle(async (body) => {
      if (!validId(body.id) || body.clientType !== 'video') return { status: 400, data: { error: 'INVALID_INPUT' } }
      const v = await validate(body)
      if (v.error) return v.error
      const ok = await foundation.reopen(v.room!, body.id)
      if (ok) deviceAuthorizationChanged([body.id])
      return ok ? { data: { reopened: true } } : { status: 409, data: { error: 'CONFLICT' } }
    })
  )
  router.post(
    '/admin/revoke',
    adminAuth,
    handle(async (body) => {
      if (!validId(body.expectedActiveId)) return { status: 400, data: { error: 'INVALID_INPUT' } }
      const v = await validate(body)
      if (v.error) return v.error
      const ok = await mutateDeviceSlot(v.room!, v.type!, () => foundation.revoke(v.room!, v.type!, body.expectedActiveId))
      if (ok) deviceAuthorizationChanged([body.expectedActiveId])
      return ok ? { data: { revoked: true } } : { status: 409, data: { error: 'CONFLICT' } }
    })
  )
  return router
}
export default createRoomDeviceAuthorizationRouter(databaseService.roomDeviceAuthorizationStore)
