import express from 'express'
import request from 'supertest'
import jwt from 'jsonwebtoken'
import { createECDH, randomBytes } from 'crypto'
import { MongoClient } from 'mongodb'
import { MongoMemoryServer } from 'mongodb-memory-server'
import { createShiftPushRouter } from './shiftPush.routes'
import { createPushPossession } from '~/services/shiftReminderPossession'
import databaseService, { DatabaseService } from '~/services/database.service'
import { usersServices } from '~/services/users.services'
import { TokenType, UserRole } from '~/constants/enum'
import { accessTokenValidator } from '~/middlewares/users.middleware'
import { logoutController } from '~/controllers/users.controller'
import { PUSH_COLLECTION, sendVerifiedShiftPush } from '~/services/shiftReminderPush'

jest.mock('~/services/redis.service', () => ({ __esModule: true, default: {} }))
const random = () => randomBytes(32).toString('base64url')
const user = '507f1f77bcf86cd799439011'

test('an already authorized confirmation must not activate after logout', async () => {
  const server = await MongoMemoryServer.create()
  const client = await MongoClient.connect(server.getUri())
  const oldSecret = process.env.JWT_SECRET
  const lookup = jest.spyOn(usersServices, 'getUserById').mockResolvedValue({ role: UserRole.Staff } as any)
  const authStore = jest.spyOn(databaseService, 'getCollection').mockImplementation((name: string) => client.db('push_logout_replay').collection(name) as any)
  try {
    process.env.JWT_SECRET = 'isolated-http-test-key'
    const raw = client.db('push_logout_replay')
    const db = new DatabaseService(client, raw).shiftReminderStore
    const sid = random()
    await raw.collection('auth_sessions').insertOne({ _id: sid as any, userId: user, revokedAt: null, expiresAt: new Date(Date.now() + 60000) })
    const ec = createECDH('prime256v1'); ec.generateKeys()
    const subscription = { endpoint: 'https://fcm.googleapis.com/fcm/send/logout-replay', keys: { p256dh: ec.getPublicKey().toString('base64url'), auth: randomBytes(16).toString('base64url') } }
    const config = { subject: 'mailto:test@example.com', publicKey: ec.getPublicKey().toString('base64url'), privateKey: ec.getPrivateKey().toString('base64url') }
    const sender = { sendNotification: jest.fn().mockResolvedValue({ statusCode: 201 }) }
    const actual = createPushPossession(db, sender, config)
    let release!: () => void, reached!: () => void
    const paused = new Promise<void>(resolve => { release = resolve })
    const entered = new Promise<void>(resolve => { reached = resolve })
    let arrivals = 0
    const protocol = { ...actual, confirm: async (...args: Parameters<typeof actual.confirm>) => { if (++arrivals === 8) reached(); await paused; return actual.confirm(...args) } }
    const app = express().use(express.json())
    app.post('/users/logout', accessTokenValidator, logoutController)
    app.use(createShiftPushRouter(db, protocol))
    const token = jwt.sign({ user_id: user, token_type: TokenType.AccessToken, session_id: sid }, process.env.JWT_SECRET, { expiresIn: 60 })
    const authorization = `Bearer ${token}`, proof = random(), requestId = random()
    await request(app).post('/me/push/challenge').set('Authorization', authorization).send({ subscription, proof, requestId }).expect(200)
    const nonce = JSON.parse(sender.sendNotification.mock.calls[0][1]).nonce
    const confirmations = Array.from({ length: 8 }, () => request(app).post('/me/push/confirm').set('Authorization', authorization).send({ endpoint: subscription.endpoint, proof, requestId, nonce }).then(result => result))
    await entered
    try { await request(app).post('/users/logout').set('Authorization', authorization).send({}).expect(200) } finally { release() }
    const responses = await Promise.all(confirmations)
    expect(responses.map(response => response.status)).toEqual(Array(8).fill(409))
    const stored = await raw.collection('shift_reminder_push_subscriptions').findOne({ _id: subscription.endpoint as any })
    expect(stored?.verified).not.toBe(true)
  } finally {
    lookup.mockRestore(); authStore.mockRestore()
    if (oldSecret === undefined) delete process.env.JWT_SECRET; else process.env.JWT_SECRET = oldSecret
    await client.close(); await server.stop()
  }
}, 30000)

test('logout after atomic confirmation but before subscription write prevents sender admission', async () => {
  const server = await MongoMemoryServer.create()
  const client = await MongoClient.connect(server.getUri())
  const oldSecret = process.env.JWT_SECRET
  const lookup = jest.spyOn(usersServices, 'getUserById').mockResolvedValue({ role: UserRole.Staff } as any)
  const raw = client.db('push_logout_after_claim')
  const authStore = jest.spyOn(databaseService, 'getCollection').mockImplementation((name: string) => raw.collection(name) as any)
  try {
    process.env.JWT_SECRET = 'isolated-http-test-key'
    const store = new DatabaseService(client, raw).shiftReminderStore
    let release!: () => void, reached!: () => void
    const paused = new Promise<void>(resolve => { release = resolve })
    const entered = new Promise<void>(resolve => { reached = resolve })
    const db = { collection(name: string) {
      const collection = store.collection(name)
      if (name !== PUSH_COLLECTION) return collection
      return new Proxy(collection, { get(target, key) {
        if (key === 'updateOne') return async (...args: any[]) => {
          if (args[1]?.$set?.verified === true) { reached(); await paused }
          return (target.updateOne as any)(...args)
        }
        const value = (target as any)[key]
        return typeof value === 'function' ? value.bind(target) : value
      } })
    } } as any
    const sid = random()
    await raw.collection('auth_sessions').insertOne({ _id: sid as any, userId: user, revokedAt: null, expiresAt: new Date(Date.now() + 60000) })
    const ec = createECDH('prime256v1'); ec.generateKeys()
    const subscription = { endpoint: 'https://fcm.googleapis.com/fcm/send/logout-after-claim', keys: { p256dh: ec.getPublicKey().toString('base64url'), auth: randomBytes(16).toString('base64url') } }
    const config = { subject: 'mailto:test@example.com', publicKey: ec.getPublicKey().toString('base64url'), privateKey: ec.getPrivateKey().toString('base64url') }
    const sender = { sendNotification: jest.fn().mockResolvedValue({ statusCode: 201 }) }
    const app = express().use(express.json())
    app.post('/users/logout', accessTokenValidator, logoutController)
    app.use(createShiftPushRouter(db, createPushPossession(db, sender, config)))
    const token = jwt.sign({ user_id: user, token_type: TokenType.AccessToken, session_id: sid }, process.env.JWT_SECRET, { expiresIn: 60 })
    const authorization = `Bearer ${token}`, proof = random(), requestId = random()
    await request(app).post('/me/push/challenge').set('Authorization', authorization).send({ subscription, proof, requestId }).expect(200)
    const nonce = JSON.parse(sender.sendNotification.mock.calls[0][1]).nonce
    const confirmation = request(app).post('/me/push/confirm').set('Authorization', authorization).send({ endpoint: subscription.endpoint, proof, requestId, nonce }).then(r => r)
    await entered
    try { await request(app).post('/users/logout').set('Authorization', authorization).send({}).expect(200) } finally { release() }
    expect((await confirmation).status).toBe(204)
    expect((await raw.collection(PUSH_COLLECTION).findOne({ _id: subscription.endpoint as any }))?.verified).toBe(true)
    await sendVerifiedShiftPush(store, user, sender, config)
    expect(sender.sendNotification).toHaveBeenCalledTimes(1)
  } finally {
    lookup.mockRestore(); authStore.mockRestore()
    if (oldSecret === undefined) delete process.env.JWT_SECRET; else process.env.JWT_SECRET = oldSecret
    await client.close(); await server.stop()
  }
}, 30000)
