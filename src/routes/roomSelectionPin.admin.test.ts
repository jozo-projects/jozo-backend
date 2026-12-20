import bcrypt from 'bcrypt'
import express from 'express'
import request from 'supertest'
import { MongoMemoryServer } from 'mongodb-memory-server'
import { MongoClient, Db } from 'mongodb'
import { execFileSync } from 'child_process'
import { createRoomDeviceAuthorizationRouter } from './roomDeviceAuthorization.routes'
import { TokenType, UserRole } from '~/constants/enum'
import { defaultErrorHandler } from '~/middlewares/error.middleware'

jest.mock('~/utils/jwt', () => ({ verifyToken: jest.fn(async (token: string) => {
  if (token === 'bad') throw new Error('invalid')
  return { user_id: token, token_type: token === 'refresh' ? TokenType.RefreshToken : TokenType.AccessToken }
}) }))
jest.mock('~/services/users.services', () => ({ usersServices: { getUserById: jest.fn(async (id: string) => id === 'missing' ? null : ({ role: id === 'admin' ? UserRole.Admin : UserRole.Staff })) } }))
jest.mock('~/services/redis.service', () => ({ __esModule: true, default: { status: 'ready', eval: jest.fn(async () => [1, 900]) } }))

jest.setTimeout(90000)
let mongo: MongoMemoryServer, client: MongoClient, db: Db, app: express.Express
const path = '/room-device-authorization/admin/room-selection-pin'
const discovery = '/room-device-authorization/permitted-rooms'
const auth = (role: string) => `Bearer ${role}`
beforeAll(async () => {
  let systemBinary: string | undefined
  try { systemBinary = execFileSync('which', ['mongod'], { encoding: 'utf8' }).trim() } catch {}
  mongo = await MongoMemoryServer.create(systemBinary ? { binary: { systemBinary } } : {})
  client = await MongoClient.connect(mongo.getUri()); db = client.db('room_selection_admin_fixture')
  await db.collection('rooms').insertOne({ roomId: 1, roomName: 'One', roomType: 'medium', secret: 'private' })
  process.env.ROOM_SELECTION_HTTPS_PROXY = '::ffff:127.0.0.1'
  process.env.ROOM_SELECTION_PIN = '1111'
  app = express().use(express.json()).use('/room-device-authorization', createRoomDeviceAuthorizationRouter(db))
  app.use(defaultErrorHandler)
})
afterAll(async () => { delete process.env.ROOM_SELECTION_HTTPS_PROXY; delete process.env.ROOM_SELECTION_PIN; await client?.close(); await mongo?.stop() })
it('requires admin access and exposes only configured state', async () => {
  await request(app).get(path).expect(401)
  for (const token of ['staff', 'refresh', 'bad', 'missing']) {
    expect((await request(app).get(path).set('X-Forwarded-Proto', 'https').set('Authorization', auth(token))).status).toBeGreaterThanOrEqual(401)
    expect((await request(app).put(path).set('X-Forwarded-Proto', 'https').set('Authorization', auth(token)).send({ pin: '1234' })).status).toBeGreaterThanOrEqual(401)
  }
  await request(app).get(path).set('X-Forwarded-Proto', 'https').set('Authorization', auth('admin')).expect(200, { configured: false })
})
it('persists a salted hash and immediately switches discovery without environment fallback', async () => {
  const call = (pin: string) => request(app).post(discovery).set('X-Forwarded-Proto', 'https').send({ pin })
  await call('1111').expect(503, { error: 'PIN_UNAVAILABLE' })
  await request(app).put(path).set('X-Forwarded-Proto', 'https').set('Authorization', auth('admin')).send({ pin: '1234' }).expect(200, { configured: true })
  await request(app).get(path).set('X-Forwarded-Proto', 'https').set('Authorization', auth('admin')).expect(200, { configured: true })
  const stored = await db.collection('room_device_authorization_config').findOne({ _id: 'global' } as any)
  expect(JSON.stringify(stored)).not.toContain('1234')
  await call('1234').expect(200, { rooms: [{ roomId: 1, roomName: 'One' }] })
  await request(app).put(path).set('X-Forwarded-Proto', 'https').set('Authorization', auth('admin')).send({ pin: '6543' }).expect(200)
  await call('1234').expect(401)
  await call('1111').expect(401)
  await call('6543').expect(200)
})
it('rejects invalid configuration requests without changing the PIN', async () => {
  for (const body of [{ pin: '123' }, { pin: '12345' }, { pin: '123456' }, { pin: '1234567' }, { pin: 1234 }, { pin: 'a23456' }, { pin: '1234', extra: true }])
    await request(app).put(path).set('X-Forwarded-Proto', 'https').set('Authorization', auth('admin')).send(body).expect(400)
  await request(app).put(`${path}?pin=1234`).set('X-Forwarded-Proto', 'https').set('Authorization', auth('admin')).send({ pin: '1234' }).expect(400)
  await request(app).post(discovery).set('X-Forwarded-Proto', 'https').send({ pin: '6543' }).expect(200)
})
it('accepts only 4 digits including leading zeros, and rejects out-of-range discovery input', async () => {
  for (const pin of ['0123', '0000']) {
    await request(app).put(path).set('X-Forwarded-Proto', 'https').set('Authorization', auth('admin')).send({ pin }).expect(200)
    await request(app).post(discovery).set('X-Forwarded-Proto', 'https').send({ pin }).expect(200)
  }
  for (const pin of ['123', '01234', '012345', '1234567'])
    await request(app).post(discovery).set('X-Forwarded-Proto', 'https').send({ pin }).expect(400)
})
it('allows only explicitly enabled direct localhost HTTP for PIN changes', async () => {
  const originalEnv = process.env.NODE_ENV
  const originalFlag = process.env.ROOM_SELECTION_LOCAL_HTTP
  try {
    process.env.NODE_ENV = 'development'
    process.env.ROOM_SELECTION_LOCAL_HTTP = '1'
    const put = () => request(app).put(path).set('Host', 'localhost:4000').set('Authorization', auth('admin')).send({ pin: '0123' })
    await put().expect(200, { configured: true })
    const lookup = () => request(app).post(discovery).set('Host', '10.0.2.2:4000').send({ pin: '0123' })
    await lookup().expect(200, { rooms: [{ roomId: 1, roomName: 'One' }] })
    await lookup().set('X-Forwarded-For', '203.0.113.1').expect(403)
    await put().set('X-Forwarded-For', '203.0.113.1').expect(403)
    await put().set('Host', 'example.com').expect(403)
    process.env.NODE_ENV = 'production'
    await put().expect(403)
    await lookup().expect(403)
    process.env.NODE_ENV = 'development'
    delete process.env.ROOM_SELECTION_LOCAL_HTTP
    await put().expect(403)
  } finally {
    if (originalEnv === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = originalEnv
    if (originalFlag === undefined) delete process.env.ROOM_SELECTION_LOCAL_HTTP; else process.env.ROOM_SELECTION_LOCAL_HTTP = originalFlag
  }
})
it('accepts authenticated proxy transport for PIN changes and rejects forged transport', async () => {
  const previous = process.env.ROOM_SELECTION_HTTPS_PROXY
  delete process.env.ROOM_SELECTION_HTTPS_PROXY
  process.env.ROOM_SELECTION_PROXY_SECRET = 'test-only-0123456789abcdef0123456789abcdef'
  try {
    const put = (secret: string) => request(app).put(path).set('Authorization', auth('admin'))
      .set('X-Forwarded-Proto', 'https').set('X-Jozo-Pin-Proxy', secret).send({ pin: '1234' })
    await put('incorrect').expect(403)
    await put(process.env.ROOM_SELECTION_PROXY_SECRET).expect(200, { configured: true })
  } finally {
    delete process.env.ROOM_SELECTION_PROXY_SECRET
    process.env.ROOM_SELECTION_HTTPS_PROXY = previous
  }
})
it('requires trusted HTTPS for non-local PIN changes', async () => {
  await request(app).put(path).set('Host', 'admin.example.com').set('Authorization', auth('admin')).send({ pin: '1234' }).expect(403, { code: 'HTTPS_REQUIRED', message: 'Không thể xác minh kết nối an toàn. Vui lòng kiểm tra cấu hình HTTPS và proxy.' })
})
it('concurrent changes leave one complete PIN and repeated values receive fresh salts', async () => {
  const put = (pin: string) => request(app).put(path).set('X-Forwarded-Proto', 'https').set('Authorization', auth('admin')).send({ pin })
  const results = await Promise.all([put('2222'), put('3333')])
  expect(results.map(r => r.status)).toEqual([200, 200])
  const call = (pin: string) => request(app).post(discovery).set('X-Forwarded-Proto', 'https').send({ pin })
  const checks = await Promise.all([call('2222'), call('3333')])
  expect(checks.map(r => r.status).sort()).toEqual([200, 401])
  await put('2222').expect(200)
  const first = await db.collection('room_device_authorization_config').findOne({ _id: 'global' } as any)
  await put('2222').expect(200)
  const second = await db.collection('room_device_authorization_config').findOne({ _id: 'global' } as any)
  expect(first?.roomSelectionPinHash).not.toEqual(second?.roomSelectionPinHash)
})
it.each(['01234', '012345'])('requires an admin reset for a configured legacy PIN (case %#)', async legacyPin => {
  const roomSelectionPinHash = await bcrypt.hash(legacyPin, 12)
  await db.collection<{ _id: string; roomSelectionPinHash: string }>('room_device_authorization_config')
    .updateOne({ _id: 'global' }, { $set: { roomSelectionPinHash } }, { upsert: true })
  const lookup = (pin: string) => request(app).post(discovery).set('X-Forwarded-Proto', 'https').send({ pin })
  await request(app).get(path).set('X-Forwarded-Proto', 'https').set('Authorization', auth('admin')).expect(200, { configured: true })
  await lookup(legacyPin).expect(400, { error: 'INVALID_INPUT' })
  await lookup(legacyPin.slice(0, 4)).expect(401, { error: 'INVALID_PIN' })
  await request(app).put(path).set('X-Forwarded-Proto', 'https').set('Authorization', auth('admin'))
    .send({ pin: '0987' }).expect(200, { configured: true })
  await lookup('0987').expect(200, { rooms: [{ roomId: 1, roomName: 'One' }] })
})
it('fails closed on malformed persisted configuration and recovers by setting a PIN', async () => {
  await db.collection('room_device_authorization_config').updateOne({ _id: 'global' } as any, { $set: { roomSelectionPinHash: 'corrupt' } })
  await request(app).get(path).set('Authorization', auth('admin')).expect(503, { code: 'PIN_UNAVAILABLE', message: 'Không thể tải cấu hình PIN. Vui lòng thử lại sau.' })
  await request(app).post(discovery).set('X-Forwarded-Proto', 'https').send({ pin: '2222' }).expect(503, { error: 'PIN_UNAVAILABLE' })
  await request(app).put(path).set('X-Forwarded-Proto', 'https').set('Authorization', auth('admin')).send({ pin: '2222' }).expect(200)
})
