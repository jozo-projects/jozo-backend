import express from 'express'
import request from 'supertest'
import jwt from 'jsonwebtoken'
import { MongoMemoryServer } from 'mongodb-memory-server'
import { MongoClient, ObjectId } from 'mongodb'
import dayjs from 'dayjs'
import { createShiftReminderRouter } from './shiftReminder.routes'
import { TokenType, UserRole } from '~/constants/enum'
import { usersServices } from '~/services/users.services'
import { defaultErrorHandler } from '~/middlewares/error.middleware'
import { DatabaseService } from '~/services/database.service'
import { proofHash } from '~/services/shiftReminderPush'

const user = '507f1f77bcf86cd799439011'
const config = { enabled: true, requiredDays: 4, deadlineDay: 0, deadlineTime: '20:30', frequencyMinutes: 1440 }
let server: MongoMemoryServer
let client: MongoClient
let app: express.Express
let token: string
let lookup: jest.SpyInstance
let previousSecret: string | undefined
beforeAll(async () => {
  server = await MongoMemoryServer.create()
  client = new MongoClient(server.getUri())
  await client.connect()
  previousSecret = process.env.JWT_SECRET
  process.env.JWT_SECRET = 'shift-reminder-test-secret'
  token = jwt.sign({ user_id: user, token_type: TokenType.AccessToken }, process.env.JWT_SECRET)
  lookup = jest.spyOn(usersServices, 'getUserById').mockResolvedValue({ role: UserRole.Admin } as never)
  app = express().use(express.json()).use(createShiftReminderRouter(client.db('shift_reminder_test'))).use(defaultErrorHandler)
}, 30000)
afterAll(async () => {
  lookup?.mockRestore()
  if (previousSecret === undefined) delete process.env.JWT_SECRET; else process.env.JWT_SECRET = previousSecret
  await client?.close(); await server?.stop()
})
beforeEach(() => lookup.mockResolvedValue({ role: UserRole.Admin }))
const admin = () => `Bearer ${token}`

test('monthly configuration, isolated overrides and personal calendar-month progress', async () => {
  const db = client.db('shift_reminder_monthly_test')
  const api = express().use(express.json()).use(createShiftReminderRouter(db)).use(defaultErrorHandler)
  const monthly = { ...config, period: 'month', requiredDays: 31, monthlyDeadlineDay: 31 }
  await request(api).put('/config').set('Authorization', admin()).send(monthly).expect(200)
  expect((await request(api).get('/config').set('Authorization', admin()).expect(200)).body).toEqual(monthly)
  await request(api).put('/config').set('Authorization', admin()).send({ ...monthly, requiredDays: 32 }).expect(400)
  await request(api).put('/config').set('Authorization', admin()).send({ ...monthly, monthlyDeadlineDay: 0 }).expect(400)
  const weekly = `/overrides/${user}/2026-06-01`
  const month = `${weekly}?period=month`
  await request(api).put(weekly).set('Authorization', admin()).send({ requiredDays: 2 }).expect(200)
  await request(api).put(month).set('Authorization', admin()).send({ requiredDays: 0 }).expect(200)
  expect((await request(api).get(weekly).set('Authorization', admin()).expect(200)).body.requiredDays).toBe(2)
  expect((await request(api).get(month).set('Authorization', admin()).expect(200)).body.requiredDays).toBe(0)
  await request(api).put(`/overrides/${user}/2026-06-02?period=month`).set('Authorization', admin()).send({ requiredDays: 1 }).expect(400)
  await db.collection('employee_schedules').insertMany([
    { userId: new ObjectId(user), date: dayjs('2026-06-01').toDate(), status: 'pending' },
    { userId: new ObjectId(user), date: dayjs('2026-06-01').toDate(), status: 'approved' },
    { userId: new ObjectId(user), date: dayjs('2026-06-30').toDate(), status: 'approved' },
    { userId: new ObjectId(user), date: dayjs('2026-07-01').toDate(), status: 'approved' }
  ])
  const result = (await request(api).get('/me/progress?month=2026-06-01').set('Authorization', admin()).expect(200)).body
  expect(result).toMatchObject({ month: '2026-06-01', requiredDays: 0, registeredDays: 2, deadline: '2026-05-31T13:30:00.000Z' })
  expect((await request(api).get('/me/progress?month=2026-03-01').set('Authorization', admin()).expect(200)).body.deadline).toBe('2026-02-28T13:30:00.000Z')
  await request(api).get('/me/progress?week=2026-06-01').set('Authorization', admin()).expect(400)
  await request(api).get(month).expect(401)
  lookup.mockResolvedValue({ role: UserRole.Staff })
  await request(api).put(month).set('Authorization', admin()).send({ requiredDays: 1 }).expect(403)
  lookup.mockResolvedValue({ role: UserRole.Admin })
  await request(api).delete(month).set('Authorization', admin()).expect(204)
  expect((await request(api).get(weekly).set('Authorization', admin()).expect(200)).body.requiredDays).toBe(2)
  await request(api).put('/config').set('Authorization', admin()).send(config).expect(200)
  expect((await request(api).get('/config').set('Authorization', admin()).expect(200)).body).toEqual(config)
})

test('admin config defaults off, persists across router instances and validates input', async () => {
  expect((await request(app).get('/config').set('Authorization', admin()).expect(200)).body.enabled).toBe(false)
  await request(app).put('/config').set('Authorization', admin()).send(config).expect(200)
  const again = express().use(createShiftReminderRouter(client.db('shift_reminder_test'))).use(defaultErrorHandler)
  expect((await request(again).get('/config').set('Authorization', admin()).expect(200)).body).toEqual(config)
  for (const invalid of [{ ...config, requiredDays: 8 }, { ...config, requiredDays: -1 }, { ...config, requiredDays: 1.5 }, { ...config, deadlineDay: 7 }, { ...config, deadlineTime: '24:00' }, { ...config, frequencyMinutes: 0 }, { ...config, enabled: 'true' }, { ...config, extra: 1 }]) {
    await request(app).put('/config').set('Authorization', admin()).send(invalid).expect(400)
  }
})
test('overrides are isolated by employee and Monday week, removable, and validated', async () => {
  const base = `/overrides/${user}/2026-11-16`
  await request(app).put(base).set('Authorization', admin()).send({ requiredDays: 2 }).expect(200)
  expect((await request(app).get(base).set('Authorization', admin()).expect(200)).body.requiredDays).toBe(2)
  expect((await request(app).get(`/overrides/${user}/2026-11-23`).set('Authorization', admin()).expect(200)).body.override).toBeNull()
  expect((await request(app).get('/overrides/507f1f77bcf86cd799439012/2026-11-16').set('Authorization', admin()).expect(200)).body.override).toBeNull()
  await request(app).put(base).set('Authorization', admin()).send({ requiredDays: 0 }).expect(200)
  await request(app).put(base).set('Authorization', admin()).send({ requiredDays: 8 }).expect(400)
  await request(app).put(`/overrides/${user}/2026-11-17`).set('Authorization', admin()).send({ requiredDays: 1 }).expect(400)
  await request(app).get('/overrides/invalid/2026-11-16').set('Authorization', admin()).expect(400)
  await request(app).delete(base).set('Authorization', admin()).expect(204)
  expect((await request(app).get(base).set('Authorization', admin()).expect(200)).body.override).toBeNull()
})
test('production database store permits reminder collections and rejects unrelated ones', async () => {
  const store = new DatabaseService(client, client.db('shift_reminder_test')).shiftReminderStore
  const actual = express().use(express.json()).use(createShiftReminderRouter(store)).use(defaultErrorHandler)
  await request(actual).put('/config').set('Authorization', admin()).send({ ...config, requiredDays: 7 }).expect(200)
  expect((await request(actual).get('/config').set('Authorization', admin()).expect(200)).body.requiredDays).toBe(7)
  expect(() => store.collection('users')).toThrow('PROTECTED_COLLECTION')
})
test('invalid stored data and storage errors are unavailable instead of defaults', async () => {
  const db = client.db('shift_reminder_corrupt_test')
  await db.collection('shift_reminder_config').insertOne({ _id: 'global' as any, enabled: 'false' })
  const corrupt = express().use(createShiftReminderRouter(db)).use(defaultErrorHandler)
  await request(corrupt).get('/config').set('Authorization', admin()).expect(503)
  const broken: any = { collection: () => { throw new Error('offline') } }
  const unavailable = express().use(createShiftReminderRouter(broken)).use(defaultErrorHandler)
  await request(unavailable).get('/config').set('Authorization', admin()).expect(503)
})
test('personal progress follows the process-local schedule calendar and identity', async () => {
  const db = client.db('shift_reminder_progress_test')
  const personal = express().use(express.json()).use(createShiftReminderRouter(db)).use(defaultErrorHandler)
  const uid = new ObjectId(user)
  await db.collection('shift_reminder_config').insertOne({ _id: 'global' as any, ...config })
  await db.collection('shift_reminder_overrides').insertOne({ _id: `${user}:2026-11-16` as any, requiredDays: 0 })
  await db.collection('employee_schedules').insertMany([
    { userId: uid, date: dayjs('2026-11-16').startOf('day').toDate(), status: 'pending' },
    { userId: uid, date: dayjs('2026-11-16').startOf('day').toDate(), status: 'approved' },
    { userId: uid, date: dayjs('2026-11-22').startOf('day').toDate(), status: 'absent' },
    { userId: uid, date: dayjs('2026-11-23').startOf('day').toDate(), status: 'approved' },
    { userId: uid, date: dayjs('2026-11-17').startOf('day').toDate(), status: 'cancelled' },
    { userId: new ObjectId(), date: dayjs('2026-11-18').startOf('day').toDate(), status: 'approved' }
  ])
  lookup.mockResolvedValue({ role: UserRole.Staff })
  const response = await request(personal).get('/me/progress?week=2026-11-16').set('Authorization', admin()).expect(200)
  expect(response.body).toMatchObject({ week: '2026-11-16', enabled: true, requiredDays: 0, registeredDays: 2, deadline: '2026-11-15T13:30:00.000Z' })
  await request(personal).get('/me/progress?week=2026-11-16&userId=507f1f77bcf86cd799439012').set('Authorization', admin()).expect(400)
  await request(personal).get('/me/progress?week=2026-11-17').set('Authorization', admin()).expect(400)
  await request(personal).get('/me/progress?week=2026-11-16').expect(401)
  const refresh = jwt.sign({ user_id: user, token_type: TokenType.RefreshToken }, process.env.JWT_SECRET!)
  await request(personal).get('/me/progress?week=2026-11-16').set('Authorization', `Bearer ${refresh}`).expect(401)
  lookup.mockResolvedValue({ role: UserRole.Admin })
  expect((await request(personal).get('/me/progress?week=2026-11-16').set('Authorization', admin()).expect(200)).body.registeredDays).toBe(2)
  await request(personal).get('/me/progress?week=2026-11-16&userId=507f1f77bcf86cd799439012').set('Authorization', admin()).expect(400)
  const productionStore = new DatabaseService(client, db).shiftReminderStore
  const productionRouter = express().use(createShiftReminderRouter(productionStore)).use(defaultErrorHandler)
  expect((await request(productionRouter).get('/me/progress?week=2026-11-16').set('Authorization', admin()).expect(200)).body.registeredDays).toBe(2)
  const nextWeek = (await request(personal).get('/me/progress?week=2026-11-23').set('Authorization', admin()).expect(200)).body
  expect(nextWeek).toMatchObject({ requiredDays: 4, registeredDays: 1 })
  lookup.mockResolvedValue({ role: UserRole.Client })
  await request(personal).get('/me/progress?week=2026-11-16').set('Authorization', admin()).expect(403)
})

test('personal progress handles DST-week boundaries, defaults and storage failure', async () => {
  const db = client.db('shift_reminder_dst_test')
  const personal = express().use(createShiftReminderRouter(db)).use(defaultErrorHandler)
  await db.collection('employee_schedules').insertMany([
    { userId: new ObjectId(user), date: dayjs('2026-03-08').startOf('day').toDate(), status: 'completed' },
    { userId: new ObjectId(user), date: dayjs('2026-03-09').startOf('day').toDate(), status: 'approved' }
  ])
  expect((await request(personal).get('/me/progress?week=2026-03-02').set('Authorization', admin()).expect(200)).body)
    .toMatchObject({ enabled: false, requiredDays: 0, registeredDays: 1 })
  const broken: any = { collection: () => { throw new Error('offline') } }
  const unavailable = express().use(createShiftReminderRouter(broken)).use(defaultErrorHandler)
  await request(unavailable).get('/me/progress?week=2026-03-02').set('Authorization', admin()).expect(503)
})

test('every operation requires a current admin access token', async () => {
  const paths = ['/config', `/overrides/${user}/2026-11-16`]
  for (const path of paths) {
    await request(app).get(path).expect(401)
    const refresh = jwt.sign({ user_id: user, token_type: TokenType.RefreshToken }, process.env.JWT_SECRET!)
    await request(app).get(path).set('Authorization', `Bearer ${refresh}`).expect(401)
    for (const role of [UserRole.Staff, UserRole.Client]) {
      lookup.mockResolvedValue({ role })
      await request(app).get(path).set('Authorization', admin()).expect(403)
      await request(app).put(path).set('Authorization', admin()).send(path === '/config' ? config : { requiredDays: 1 }).expect(403)
      if (path !== '/config') await request(app).delete(path).set('Authorization', admin()).expect(403)
    }
  }
})

test('push management rejects registrations and preserves authenticated proof-bound legacy deletion', async () => {
  const { createECDH, randomBytes } = await import('crypto')
  const db = client.db('push_contract')
  const store = new DatabaseService(client, db).shiftReminderStore
  const api = express().use(express.json()).use(createShiftReminderRouter(store)).use(defaultErrorHandler)
  lookup.mockResolvedValue({ role: UserRole.Staff })
  const ec = createECDH('prime256v1'); ec.generateKeys()
  const subscription = { endpoint: 'https://fcm.googleapis.com/fcm/send/one', keys: { p256dh: ec.getPublicKey().toString('base64url'), auth: randomBytes(16).toString('base64url') } }
  const proof = randomBytes(32).toString('base64url')
  const wrong = randomBytes(32).toString('base64url')
  const otherId = '507f1f77bcf86cd799439012'
  const other = `Bearer ${jwt.sign({ user_id: otherId, token_type: TokenType.AccessToken }, process.env.JWT_SECRET!)}`
  for (const method of ['get', 'put', 'delete'] as const) {
    await request(api)[method]('/me/push').expect(401)
    await request(api)[method]('/me/push').set('Authorization', `Bearer ${jwt.sign({ user_id: user, token_type: TokenType.RefreshToken }, process.env.JWT_SECRET!)}`).expect(401)
  }
  expect((await request(api).get('/me/push').set('Authorization', admin()).expect(200)).body).toEqual({ configured: false, publicKey: null })
  await request(api).put('/me/push').set('Authorization', admin()).send({ subscription, proof, userId: otherId }).expect(400)
  const attempts = await Promise.all([proof, wrong].map(p => request(api).put('/me/push').set('Authorization', admin()).send({ subscription, proof: p })))
  expect(attempts.map(r => r.status)).toEqual([503, 503])
  expect(await db.collection('shift_reminder_push_subscriptions').countDocuments()).toBe(0)

  await db.collection('shift_reminder_push_subscriptions').insertOne({ _id: subscription.endpoint as any, userId: otherId, proofHash: proofHash(proof), subscription, revision: 'legacy' })
  await request(api).put('/me/push').set('Authorization', other).send({ subscription, proof }).expect(503)
  await request(api).delete('/me/push').set('Authorization', admin()).send({ endpoint: subscription.endpoint, proof }).expect(204)
  await request(api).delete('/me/push').set('Authorization', other).send({ endpoint: subscription.endpoint, proof: wrong }).expect(204)
  expect(await db.collection('shift_reminder_push_subscriptions').countDocuments()).toBe(1)
  await request(api).delete('/me/push').set('Authorization', other).send({ endpoint: subscription.endpoint, proof }).expect(204)
  expect(await db.collection('shift_reminder_push_subscriptions').countDocuments()).toBe(0)
})
