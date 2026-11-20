import express from 'express'
import request from 'supertest'
import jwt from 'jsonwebtoken'
import { createECDH, randomBytes } from 'crypto'
import { MongoClient, ObjectId } from 'mongodb'
import { MongoMemoryServer } from 'mongodb-memory-server'
import { DatabaseService } from '~/services/database.service'
import databaseService from '~/services/database.service'
import { usersServices } from '~/services/users.services'
import { TokenType, UserRole } from '~/constants/enum'
import { createShiftReminderRouter } from './shiftReminder.routes'
import { runShiftReminderTick } from '~/jobs/shiftReminderScheduler'
import { pushAgent } from '~/services/shiftReminderPush'
import { initializePushIdentity } from '~/services/vapidIdentity'

jest.mock('~/services/redis.service', () => ({ __esModule: true, default: {} }))
jest.mock('web-push', () => ({ sendNotification: jest.fn() }))
const send = require('web-push').sendNotification as jest.Mock
const random = () => randomBytes(32).toString('base64url')

test('production router readiness, possession, scheduler and revoked session', async () => {
  const server = await MongoMemoryServer.create()
  const client = await MongoClient.connect(server.getUri())
  const names = ['JWT_SECRET', 'WEB_PUSH_VAPID_PUBLIC_KEY', 'WEB_PUSH_VAPID_PRIVATE_KEY', 'WEB_PUSH_VAPID_SUBJECT'] as const
  const previous = names.map(name => process.env[name])
  const lookup = jest.spyOn(usersServices, 'getUserById').mockResolvedValue({ role: UserRole.Staff } as any)
  const mongo = client.db('push_production_wiring')
  const authStore = jest.spyOn(databaseService, 'getCollection').mockImplementation((name: string) => mongo.collection(name) as any)
  try {
    const ec = createECDH('prime256v1'); ec.generateKeys()
    process.env.JWT_SECRET = 'synthetic-isolated-test-secret'
    delete process.env.WEB_PUSH_VAPID_PUBLIC_KEY
    delete process.env.WEB_PUSH_VAPID_PRIVATE_KEY
    delete process.env.WEB_PUSH_VAPID_SUBJECT
    const service = new DatabaseService(client, mongo)
    const app = express().use(express.json()).use('/shift-reminders', createShiftReminderRouter(service.shiftReminderStore))
    const user = new ObjectId(), sid = random()
    await mongo.collection('auth_sessions').insertOne({ _id: sid as any, userId: user.toHexString(), revokedAt: null, expiresAt: new Date(Date.now() + 120000) })
    const token = jwt.sign({ user_id: user.toHexString(), token_type: TokenType.AccessToken, session_id: sid }, process.env.JWT_SECRET, { expiresIn: 120 })
    const auth = `Bearer ${token}`
    await request(app).get('/shift-reminders/me/push').set('Authorization', auth).expect(200, { configured: false, publicKey: null })
    const unavailable = { subscription: { endpoint: 'https://fcm.googleapis.com/fcm/send/unavailable', keys: { p256dh: ec.getPublicKey().toString('base64url'), auth: randomBytes(16).toString('base64url') } }, proof: random(), requestId: random() }
    await request(app).post('/shift-reminders/me/push/challenge').set('Authorization', auth).send(unavailable).expect(503)
    expect(send).not.toHaveBeenCalled()
    process.env.WEB_PUSH_VAPID_PUBLIC_KEY = ec.getPublicKey().toString('base64url')
    process.env.WEB_PUSH_VAPID_PRIVATE_KEY = ec.getPrivateKey().toString('base64url')
    process.env.WEB_PUSH_VAPID_SUBJECT = 'mailto:test@example.com'
    await initializePushIdentity(service.shiftReminderStore)
    const status = await request(app).get('/shift-reminders/me/push').set('Authorization', auth).expect(200)
    expect(status.body).toEqual({ configured: true, publicKey: process.env.WEB_PUSH_VAPID_PUBLIC_KEY })
    const subscription = { endpoint: 'https://fcm.googleapis.com/fcm/send/production-test', keys: { p256dh: ec.getPublicKey().toString('base64url'), auth: randomBytes(16).toString('base64url') } }
    const proof = random(), requestId = random()
    send.mockResolvedValue({ statusCode: 201 })
    const challenge = await request(app).post('/shift-reminders/me/push/challenge').set('Authorization', auth).send({ subscription, proof, requestId }).expect(200)
    const payload = JSON.parse(send.mock.calls[0][1])
    expect(payload.type).toBe('shift-push-possession-v1')
    expect(JSON.stringify(challenge.body)).not.toContain(payload.nonce)
    expect(send.mock.calls[0][2].agent).toBe(pushAgent)
    expect(send.mock.calls[0][2].vapidDetails.publicKey).toBe(status.body.publicKey)
    const confirm = { endpoint: subscription.endpoint, proof, requestId, nonce: payload.nonce }
    await request(app).post('/shift-reminders/me/push/confirm').set('Authorization', auth).send(confirm).expect(204)
    await request(app).post('/shift-reminders/me/push/confirm').set('Authorization', auth).send(confirm).expect(409)
    await mongo.collection('users').insertOne({ _id: user, role: UserRole.Staff })
    await mongo.collection('shift_reminder_config').insertOne({ _id: 'global' as any, enabled: true, requiredDays: 1, deadlineDay: 0, deadlineTime: '20:30', frequencyMinutes: 60 })
    const notify = jest.fn().mockResolvedValue(undefined)
    await runShiftReminderTick(service.shiftReminderSchedulerStore, notify, new Date('2026-11-15T12:30:20Z'))
    expect(notify).toHaveBeenCalledTimes(1)
    expect(send).toHaveBeenCalledTimes(2)
    expect(JSON.parse(send.mock.calls[1][1])).toEqual({ type: 'shift-reminder-v1' })
    expect(send.mock.calls[1][2].agent).toBe(pushAgent)
    expect(send.mock.calls[1][2].vapidDetails.publicKey).toBe(status.body.publicKey)
    send.mockRejectedValueOnce(new Error('provider unavailable'))
    await runShiftReminderTick(service.shiftReminderSchedulerStore, notify, new Date('2026-11-15T13:30:20Z'))
    expect(notify).toHaveBeenCalledTimes(2)
    expect(send).toHaveBeenCalledTimes(3)
    await mongo.collection('auth_sessions').updateOne({ _id: sid as any }, { $set: { revokedAt: new Date() } })
    await runShiftReminderTick(service.shiftReminderSchedulerStore, notify, new Date('2026-11-15T14:30:20Z'))
    expect(notify).toHaveBeenCalledTimes(3)
    expect(send).toHaveBeenCalledTimes(3)
  } finally {
    names.forEach((name, i) => { if (previous[i] === undefined) delete process.env[name]; else process.env[name] = previous[i] })
    lookup.mockRestore(); authStore.mockRestore(); await client.close(); await server.stop()
  }
}, 30000)
