import express from 'express'
import request from 'supertest'
import { MongoClient, ObjectId } from 'mongodb'
import { MongoMemoryServer } from 'mongodb-memory-server'
import { createManualNotificationRouter } from './manualNotification.routes'
import { UserRole } from '~/constants/enum'
import { TokenType } from '~/constants/enum'
import jwt from 'jsonwebtoken'
import { createECDH, randomBytes, randomUUID } from 'crypto'
import databaseService, { DatabaseService } from '~/services/database.service'
import { usersServices } from '~/services/users.services'
import { pushAgent } from '~/services/shiftReminderPush'
import { initializePushIdentity } from '~/services/vapidIdentity'

jest.mock('~/services/redis.service', () => ({ __esModule: true, default: {} }))
jest.mock('web-push', () => ({ sendNotification: jest.fn() }))

test('manual API validates, deduplicates, persists per staff and isolates push failure', async () => {
  const server = await MongoMemoryServer.create()
  const client = await MongoClient.connect(server.getUri())
  try {
    const db = client.db('manual_notification_test')
    const staff = new ObjectId(), other = new ObjectId()
    await db.collection('users').insertMany([{ _id: staff, role: UserRole.Staff }, { _id: other, role: UserRole.Admin }])
    const create = jest.fn(async (id, title, body, type, data) => { await db.collection('notifications').insertOne({ userId: new ObjectId(id), title, body, type, data }); return {} as any })
    const push = jest.fn().mockRejectedValue(new Error('provider'))
    const auth: any = (req: any, res: any, next: any) => { if (req.get('x-admin') !== 'yes') return res.sendStatus(403); req.decoded_authorization = { user_id: 'admin' }; next() }
    const app = express().use(express.json()).use('/notifications', createManualNotificationRouter(db, auth, create, push))
    const payload = { requestId: randomUUID(), userIds: [staff.toHexString(), staff.toHexString(), other.toHexString()], title: ' Hi ', body: ' Message ' }
    await request(app).post('/notifications/manual').send(payload).expect(403)
    await request(app).post('/notifications/manual').set('x-admin', 'yes').send({ ...payload, title: ' ' }).expect(400)
    const response = await request(app).post('/notifications/manual').set('x-admin', 'yes').send(payload).expect(200)
    expect(response.body.results).toEqual(expect.arrayContaining([{ userId: staff.toHexString(), status: 'created', push: 'failed' }, { userId: other.toHexString(), status: 'failed', push: 'not_attempted' }]))
    const saved = await db.collection('notifications').find().toArray()
    expect(saved).toHaveLength(1)
    expect(saved[0]).toMatchObject({ title: 'Hi', body: 'Message', data: { actionUrl: '/notifications' } })
    expect(push).toHaveBeenCalledTimes(1)
    for (let i = 0; i < 9; i++) await request(app).post('/notifications/manual').set('x-admin', 'yes').send({ ...payload, requestId: randomUUID() }).expect(200)
    await request(app).post('/notifications/manual').set('x-admin', 'yes').send({ ...payload, requestId: randomUUID() }).expect(429)
    expect(await db.collection('notifications').countDocuments()).toBe(10)
  } finally { await client.close(); await server.stop() }
}, 30000)

test('real auth, production store, persistence and verified push with generic payload', async () => {
  const server = await MongoMemoryServer.create(), client = await MongoClient.connect(server.getUri())
  const db = client.db('manual_production')
  const names = ['JWT_SECRET', 'WEB_PUSH_VAPID_PUBLIC_KEY', 'WEB_PUSH_VAPID_PRIVATE_KEY', 'WEB_PUSH_VAPID_SUBJECT'] as const
  const previous = names.map(key => process.env[key])
  const admin = new ObjectId(), staff = new ObjectId(), sid = randomBytes(32).toString('base64url')
  const lookup = jest.spyOn(usersServices, 'getUserById').mockImplementation(async id => ({ role: id === admin.toString() ? UserRole.Admin : UserRole.Staff } as any))
  const authStore = jest.spyOn(databaseService, 'getCollection').mockImplementation((name: string) => db.collection(name) as any)
  const notifications = jest.spyOn(databaseService, 'notifications', 'get').mockReturnValue(db.collection('notifications') as any)
  const send = require('web-push').sendNotification as jest.Mock
  try {
    const ec = createECDH('prime256v1'); ec.generateKeys()
    process.env.JWT_SECRET = 'synthetic-test-secret'
    process.env.WEB_PUSH_VAPID_PUBLIC_KEY = ec.getPublicKey().toString('base64url')
    process.env.WEB_PUSH_VAPID_PRIVATE_KEY = ec.getPrivateKey().toString('base64url')
    process.env.WEB_PUSH_VAPID_SUBJECT = 'mailto:test@example.com'
    await initializePushIdentity(db)
    const endpoint = 'https://fcm.googleapis.com/fcm/send/manual-test', revision = 'revision'
    await db.collection('users').insertOne({ _id: staff, role: UserRole.Staff })
    await db.collection('auth_sessions').insertOne({ _id: sid as any, userId: staff.toString(), revokedAt: null, expiresAt: new Date(Date.now() + 60000), pushBinding: { endpoint, revision } })
    await db.collection('shift_reminder_push_subscriptions').insertOne({ _id: endpoint as any, userId: staff.toString(), protocol: 1, verified: true, revision, sessionId: sid, subscription: { endpoint, keys: { p256dh: ec.getPublicKey().toString('base64url'), auth: randomBytes(16).toString('base64url') } } })
    const token = (id: ObjectId, token_type = TokenType.AccessToken) => `Bearer ${jwt.sign({ user_id: id.toString(), token_type }, process.env.JWT_SECRET!, { expiresIn: 60 })}`
    const app = express().use(express.json()).use('/notifications', createManualNotificationRouter(new DatabaseService(client, db).shiftReminderSchedulerStore))
    app.use((err: any, _req: any, res: any, _next: any) => res.status(err.status || 500).end())
    const payload = { requestId: randomUUID(), userIds: [staff.toString()], title: 'Private title', body: 'Private text' }
    await request(app).post('/notifications/manual').send(payload).expect(401)
    await request(app).post('/notifications/manual').set('Authorization', token(staff)).send(payload).expect(403)
    await request(app).post('/notifications/manual').set('Authorization', token(admin, TokenType.RefreshToken)).send(payload).expect(401)
    send.mockResolvedValue({ statusCode: 201 })
    const response = await request(app).post('/notifications/manual').set('Authorization', token(admin)).send(payload).expect(200)
    await request(app).get('/notifications/manual').expect(401)
    await request(app).get('/notifications/manual').set('Authorization', token(staff)).expect(403)
    await request(app).get('/notifications/manual').set('Authorization', token(admin, TokenType.RefreshToken)).expect(401)
    const listed = await request(app).get('/notifications/manual').set('Authorization', token(admin)).expect(200)
    const managementId = listed.body.items[0].id
    await request(app).get(`/notifications/manual/${managementId}`).set('Authorization', token(staff)).expect(403)
    await request(app).delete(`/notifications/manual/${managementId}`).set('Authorization', token(staff)).send({ mode: 'hide' }).expect(403)
    expect(response.body.results).toEqual([{ userId: staff.toString(), status: 'created', push: 'accepted' }])
    expect(await db.collection('notifications').countDocuments()).toBe(1)
    expect(JSON.parse(send.mock.calls[0][1])).toEqual({ type: 'manual-notification-v1' })
    expect(send.mock.calls[0][2].agent).toBe(pushAgent)
    expect(send.mock.calls[0][2].vapidDetails.publicKey).toBe(process.env.WEB_PUSH_VAPID_PUBLIC_KEY)
    await db.collection('auth_sessions').updateOne({ _id: sid as any }, { $set: { revokedAt: new Date() } })
    const revoked = await request(app).post('/notifications/manual').set('Authorization', token(admin)).send({ ...payload, requestId: randomUUID() }).expect(200)
    expect(revoked.body.results[0].push).toBe('unavailable')
    expect(send).toHaveBeenCalledTimes(1)
  } finally {
    names.forEach((key, i) => { if (previous[i] === undefined) delete process.env[key]; else process.env[key] = previous[i] })
    lookup.mockRestore(); authStore.mockRestore(); notifications.mockRestore(); send.mockReset(); await client.close(); await server.stop()
  }
}, 30000)
