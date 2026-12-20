import express from 'express'
import request from 'supertest'
import { randomBytes } from 'crypto'
import { MongoMemoryServer } from 'mongodb-memory-server'
import { Db, MongoClient } from 'mongodb'
import Redis from 'ioredis'
import { spawn, ChildProcess } from 'child_process'
import net from 'net'
import { createRoomDeviceAuthorizationRouter } from './roomDeviceAuthorization.routes'
import { setRoomSelectionPin } from '~/services/roomSelectionPin'

let isolatedRedis: Redis
jest.mock('~/services/users.services', () => ({ usersServices: {} }))
jest.mock('~/services/database.service', () => ({ __esModule: true, default: { roomDeviceAuthorizationStore: { collection: () => ({}) } } }))
jest.mock('~/services/redis.service', () => ({ __esModule: true, default: {
  get status() { return isolatedRedis?.status },
  eval: (...args: any[]) => (isolatedRedis.eval as any)(...args)
} }))

jest.setTimeout(90000)
let mongo: MongoMemoryServer, client: MongoClient, redisProcess: ChildProcess, db: Db, app: express.Express
const oldEnv = { ...process.env }
const path = '/room-device-authorization'
const proof = () => randomBytes(32).toString('base64url')
const body = () => ({ roomId: 1, clientType: 'control', proof: proof(), pin: '1234' })
const location = () => ({ latitude: 10.77, longitude: 106.69, accuracy: 25, capturedAt: new Date().toISOString() })
const enroll = (value: object) => request(app).post(`${path}/requests`).send(value)
const inventory = async () => (await request(app).get(`${path}/admin`).expect(200)).body
const noInsert = async () => {
  expect(await db.collection('room_device_authorization_foundation_requests').countDocuments()).toBe(0)
  expect(await db.collection('room_device_authorization_foundation').countDocuments()).toBe(0)
}
beforeAll(async () => {
  const socket = net.createServer()
  await new Promise<void>(resolve => socket.listen(0, '127.0.0.1', resolve))
  const port = (socket.address() as net.AddressInfo).port
  await new Promise<void>((resolve, reject) => socket.close(err => err ? reject(err) : resolve()))
  redisProcess = spawn('redis-server', ['--bind', '127.0.0.1', '--port', String(port), '--save', '', '--appendonly', 'no'])
  isolatedRedis = new Redis(port, '127.0.0.1', { retryStrategy: times => times < 30 ? 50 : null })
  isolatedRedis.on('error', () => {})
  await new Promise<void>((resolve, reject) => { isolatedRedis.once('ready', resolve); isolatedRedis.once('end', () => reject(new Error('isolated Redis unavailable'))) })
  mongo = await MongoMemoryServer.create({ binary: { systemBinary: process.env.MONGOMS_SYSTEM_BINARY || '/opt/homebrew/bin/mongod' } })
  client = await MongoClient.connect(mongo.getUri())
  db = client.db('control_enrollment_fixture')
})
beforeEach(async () => {
  jest.restoreAllMocks()
  process.env.NODE_ENV = 'test'
  delete process.env.ROOM_SELECTION_LOCAL_HTTP
  delete process.env.ROOM_SELECTION_HTTPS_PROXY
  delete process.env.ROOM_SELECTION_PROXY_SECRET
  await db.dropDatabase()
  await isolatedRedis.flushdb()
  await db.collection('rooms').insertOne({ roomId: 1, roomName: 'One' })
  await setRoomSelectionPin(db, '1234')
  app = express().use(express.json()).use(path, createRoomDeviceAuthorizationRouter(db, (_req, _res, next) => next()))
})
afterAll(async () => {
  for (const key of ['NODE_ENV', 'ROOM_SELECTION_LOCAL_HTTP', 'ROOM_SELECTION_HTTPS_PROXY', 'ROOM_SELECTION_PROXY_SECRET']) {
    if (oldEnv[key] === undefined) delete process.env[key]; else process.env[key] = oldEnv[key]
  }
  await client?.close(); await mongo?.stop(); isolatedRedis?.disconnect(); redisProcess?.kill()
})

it('accepts legacy Android 0.7 only as pending, without spending the web PIN quota', async () => {
  const input = { roomId: 1, clientType: 'control', proof: proof() }
  const legacy = () => enroll(input).set('User-Agent', 'okhttp/4.12.0')
  const created = await legacy().expect(200)
  expect((await legacy().expect(200)).body).toEqual(created.body)
  expect(await isolatedRedis.get('room_control_enrollment_pin:v1:global')).toBeNull()
  const status = () => request(app).post(`${path}/status`).send({ ...input, id: created.body.id })
  expect((await status().expect(200)).body.status).toBe('pending')
  expect((await inventory()).active).toHaveLength(0)
  await request(app).post(`${path}/admin/approve`).send({ roomId: 1, clientType: 'control', id: created.body.id, expectedActiveId: null }).expect(200)
  expect((await status().expect(200)).body.status).toBe('approved')
})
it('keeps browser and non-legacy requests PIN protected', async () => {
  const input = { roomId: 1, clientType: 'control', proof: proof() }
  const native = (extra = {}) => enroll({ ...input, ...extra }).set('User-Agent', 'okhttp/4.12.0')
  await native().set('Origin', 'https://control.example').expect(400)
  await native().set('Sec-Fetch-Mode', 'cors').expect(400)
  await native({ deviceName: 'Browser' }).expect(400)
  await native({ pin: '' }).expect(400)
  await native({ pin: '6543' }).expect(401)
  await noInsert()
})
it.each([
  [undefined, 400, 'PIN_REQUIRED'], ['6543', 401, 'INVALID_PIN'], ['123', 400, 'INVALID_INPUT'], [1234, 400, 'INVALID_INPUT']
])('denies PIN %p before any enrollment insert', async (pin, status, code) => {
  const response = await enroll({ ...body(), pin }).expect(status as number)
  expect(response.body).toMatchObject({ code, error: code, message: expect.any(String) })
  expect(response.headers['cache-control']).toBe('no-store')
  await noInsert()
})
it('requires the configured hash, not an environment fallback, and fails closed on malformed configuration', async () => {
  await db.collection('room_device_authorization_config').deleteMany({})
  expect((await enroll(body()).expect(503)).body.code).toBe('PIN_UNAVAILABLE')
  await noInsert()
  await db.collection('room_device_authorization_config').insertOne({ _id: 'global', roomSelectionPinHash: 'bad' } as never)
  expect((await enroll(body()).expect(503)).body.code).toBe('PIN_UNAVAILABLE')
  await noInsert()
})
it('fails closed when Redis is unavailable or returns an invalid result', async () => {
  const evalSpy = jest.spyOn(isolatedRedis, 'eval').mockRejectedValueOnce(new Error('offline') as never)
  expect((await enroll(body()).expect(503)).body.code).toBe('LIMITER_UNAVAILABLE')
  evalSpy.mockResolvedValueOnce([1, -1, 1, 900] as never)
  expect((await enroll(body()).expect(503)).body.code).toBe('LIMITER_UNAVAILABLE')
  await noInsert()
})
it('atomically caps concurrent per-IP attempts, including missing PIN and successes, across router instances', async () => {
  const second = express().use(express.json()).use(path, createRoomDeviceAuthorizationRouter(db))
  const attempts = await Promise.all(Array.from({ length: 8 }, (_, i) => request(i % 2 ? app : second).post(`${path}/requests`).send({ ...body(), pin: i ? '6543' : undefined })))
  expect(attempts.filter(r => r.status === 429)).toHaveLength(3)
  expect(attempts.filter(r => [400, 401].includes(r.status))).toHaveLength(5)
  const denied = await enroll(body()).expect(429)
  expect(denied.body).toMatchObject({ error: 'RATE_LIMITED', code: 'RATE_LIMITED', retryAfterSeconds: expect.any(Number) })
  expect(Number(denied.headers['retry-after'])).toBe(denied.body.retryAfterSeconds)
  expect(await isolatedRedis.get('room_selection_pin_attempts:v1')).toBeNull()
  await noInsert()
  await isolatedRedis.flushdb()
  for (let i = 0; i < 5; i++) await enroll(body()).expect(200)
  await enroll(body()).expect(429)
})
it('enforces the separate global ceiling even when the IP quota has capacity', async () => {
  await isolatedRedis.set('room_control_enrollment_pin:v1:global', '20', 'EX', 900)
  expect((await enroll(body()).expect(429)).body.code).toBe('RATE_LIMITED')
  await noInsert()
})
it('allows loopback and emulator enrollment without env opt-in but never weakens discovery/admin transport', async () => {
  await request(app).post(`${path}/requests`).set('Host', '10.0.2.2:4000').send(body()).expect(200)
  await request(app).post(`${path}/permitted-rooms`).send({ pin: '1234' }).expect(403)
  await request(app).post(`${path}/requests`).set('X-Forwarded-Proto', 'https').send(body()).expect(403)
  await request(app).post(`${path}/requests`).set('Host', 'untrusted.example').send(body()).expect(403)
  process.env.NODE_ENV = 'production'
  await enroll(body()).expect(403)
  process.env.ROOM_SELECTION_HTTPS_PROXY = '::ffff:127.0.0.1'
  await request(app).post(`${path}/requests`).set('X-Forwarded-Proto', 'https').send(body()).expect(200)
})
it('keeps initial metadata immutable through retries, approval, and PIN-free status/reconnect', async () => {
  const input = { ...body(), deviceName: 'Tablet', location: location() }
  const created = await enroll(input).expect(200)
  expect(Object.keys(created.body).sort()).toEqual(['createdAt', 'expiresAt', 'id'])
  expect(new Date(created.body.expiresAt).getTime() - new Date(created.body.createdAt).getTime()).toBe(300000)
  expect((await inventory()).pending[0]).toMatchObject({ deviceName: input.deviceName, location: input.location })
  const retry = await enroll({ ...input, deviceName: 'Changed', location: { ...input.location, latitude: 20 } }).expect(200)
  expect(retry.body).toEqual(created.body)
  expect((await inventory()).pending[0].location).toEqual(input.location)
  await request(app).post(`${path}/admin/approve`).send({ roomId: 1, clientType: 'control', id: created.body.id, expectedActiveId: null }).expect(200)
  expect((await inventory()).active[0]).toMatchObject({ deviceName: 'Tablet', location: input.location })
  const stored = await db.collection('room_device_authorization_foundation_requests').findOne({ _id: created.body.id } as never)
  expect(stored!.location).toEqual(input.location)
  expect(stored).not.toHaveProperty('pin')
  expect(stored).not.toHaveProperty('roomSelectionPinHash')
  await enroll({ ...input, pin: undefined }).expect(400)
  await db.collection('room_device_authorization_config').deleteMany({})
  const status = await request(app).post(`${path}/status`).send({ roomId: 1, clientType: 'control', id: created.body.id, proof: input.proof }).expect(200)
  expect(status.body).toEqual({ status: 'approved' })
})
it('keeps first-enrollment absence immutable and accepts video enrollment without PIN or configuration', async () => {
  await db.collection('room_device_authorization_config').deleteMany({})
  const input = { roomId: 1, clientType: 'video', proof: proof() }
  const created = await enroll(input).expect(200)
  await enroll({ ...input, location: location() }).expect(200)
  expect((await inventory()).pending[0]).not.toHaveProperty('location')
  await request(app).post(`${path}/admin/approve`).send({ ...input, id: created.body.id, expectedActiveId: null }).expect(200)
  expect((await inventory()).active[0]).not.toHaveProperty('location')
})
it('exposes location on recently rejected video inventory but not public status', async () => {
  const input = { roomId: 1, clientType: 'video', proof: proof(), location: location() }
  const created = await enroll(input).expect(200)
  await request(app).post(`${path}/admin/reject`).send({ ...input, id: created.body.id }).expect(200)
  expect((await inventory()).rejected[0].location).toEqual(input.location)
  expect((await request(app).post(`${path}/status`).send({ ...input, id: created.body.id }).expect(200)).body).toEqual({ status: 'rejected' })
})
it('preserves the first writer location under concurrent same-proof enrollment and expiry under retry', async () => {
  const input = { roomId: 1, clientType: 'video', proof: proof() }
  const candidates = [location(), { ...location(), latitude: 20 }, { ...location(), latitude: -90, longitude: 180, accuracy: 100000 }]
  const responses = await Promise.all(candidates.map(value => enroll({ ...input, location: value }).expect(200)))
  expect(new Set(responses.map(r => r.body.id)).size).toBe(1)
  const stored = await db.collection('room_device_authorization_foundation_requests').findOne({ _id: responses[0].body.id } as never)
  expect(candidates).toContainEqual(stored!.location)
  await enroll({ ...input, location: { ...location(), latitude: -40 } }).expect(200)
  expect((await inventory()).pending[0].location).toEqual(stored!.location)
  expect(responses.every(r => r.body.expiresAt === responses[0].body.expiresAt)).toBe(true)
})
it('accepts location numeric boundaries and ISO timestamps with timezone offsets', async () => {
  const value = { ...location(), latitude: -90, longitude: 180, accuracy: 0 }
  value.capturedAt = value.capturedAt.replace('Z', '+00:00')
  await enroll({ ...body(), location: value }).expect(200)
  expect((await inventory()).pending[0].location).toEqual(value)
})
it('accepts ISO capture precision emitted by native Instant serializers', async () => {
  const value = location()
  value.capturedAt = value.capturedAt.replace(/(\.\d{3})Z$/, '$1123456Z')
  await enroll({ ...body(), location: value }).expect(200)
  expect((await inventory()).pending[0].location).toEqual(value)
})
it('uses the newly configured PIN immediately and allows leading zeros', async () => {
  await setRoomSelectionPin(db, '0123')
  await enroll(body()).expect(401)
  await noInsert()
  await enroll({ ...body(), pin: '0123' }).expect(200)
})
it('does not extend Redis windows on rejected retries and recovers after expiry', async () => {
  const input = { ...body(), pin: '6543' }
  await enroll(input).expect(401)
  const keys = await isolatedRedis.keys('room_control_enrollment_pin:v1:*')
  expect(keys).toHaveLength(2)
  for (const key of keys) await isolatedRedis.expire(key, 100)
  await enroll(input).expect(401)
  for (const key of keys) expect(await isolatedRedis.ttl(key)).toBeLessThanOrEqual(100)
  // Expire the isolated keys without waiting a real 15-minute window.
  for (const key of keys) await isolatedRedis.expire(key, 0)
  await enroll(body()).expect(200)
})
it.each([
  null, {}, { latitude: '10' }, { latitude: 91 }, { longitude: -181 }, { accuracy: -1 }, { accuracy: 100001 },
  { capturedAt: 'yesterday' }, { capturedAt: '2026-02-31T00:00:00Z' },
  { capturedAt: new Date(Date.now() - 601000).toISOString() }, { capturedAt: new Date(Date.now() + 120000).toISOString() },
  { accuracy: null }, { extra: 'not accepted' }
])('rejects invalid supplied location %p without inserting', async (patch) => {
  const supplied = patch === null ? null : Object.keys(patch).length ? { ...location(), ...patch } : {}
  expect((await enroll({ ...body(), location: supplied }).expect(400)).body.error).toBe('INVALID_LOCATION')
  await noInsert()
})
