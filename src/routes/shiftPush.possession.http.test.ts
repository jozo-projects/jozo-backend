import express from 'express'
import request from 'supertest'
import jwt from 'jsonwebtoken'
import { createECDH, randomBytes } from 'crypto'
import { MongoClient } from 'mongodb'
import { MongoMemoryServer } from 'mongodb-memory-server'
import { createShiftPushRouter } from './shiftPush.routes'
import { createPushPossession } from '~/services/shiftReminderPossession'
import { DatabaseService } from '~/services/database.service'
import { usersServices } from '~/services/users.services'
import { TokenType, UserRole } from '~/constants/enum'
import { PUSH_COLLECTION, sendVerifiedShiftPush } from '~/services/shiftReminderPush'
import databaseService from '~/services/database.service'
import { accessTokenValidator } from '~/middlewares/users.middleware'
import { logoutController } from '~/controllers/users.controller'

jest.mock('~/services/redis.service', () => ({ __esModule: true, default: {} }))

const random = () => randomBytes(32).toString('base64url')
const user = '507f1f77bcf86cd799439011'
test('authenticated HTTP and real Mongo require one-use session-bound encrypted challenge possession', async () => {
  const server = await MongoMemoryServer.create()
  const client = await MongoClient.connect(server.getUri())
  const oldSecret = process.env.JWT_SECRET
  const lookup = jest.spyOn(usersServices, 'getUserById').mockResolvedValue({ role: UserRole.Staff } as any)
  const authStore = jest.spyOn(databaseService, 'getCollection').mockImplementation((name: string) => client.db('push_http_possession').collection(name) as any)
  try {
    process.env.JWT_SECRET = 'isolated-http-test-key'
    const db = new DatabaseService(client, client.db('push_http_possession')).shiftReminderStore
    const ec = createECDH('prime256v1'); ec.generateKeys()
    const subscription = { endpoint: 'https://fcm.googleapis.com/fcm/send/isolated-test', keys: { p256dh: ec.getPublicKey().toString('base64url'), auth: randomBytes(16).toString('base64url') } }
    const config = { subject: 'mailto:test@example.com', publicKey: ec.getPublicKey().toString('base64url'), privateKey: ec.getPrivateKey().toString('base64url') }
    const sender = { sendNotification: jest.fn().mockResolvedValue({ statusCode: 201 }) }
    const app = express().use(express.json())
    app.post('/users/logout', accessTokenValidator, logoutController)
    app.use(createShiftPushRouter(db, createPushPossession(db, sender, config)))
    const sidA = random(), sidB = random()
    await client.db('push_http_possession').collection('auth_sessions').insertMany([sidA, sidB].map(sid => ({ _id: sid as any, userId: user, revokedAt: null, expiresAt: new Date(Date.now() + 60000) })))
    const bearer = (session_id: string) => jwt.sign({ user_id: user, token_type: TokenType.AccessToken, session_id }, process.env.JWT_SECRET!, { expiresIn: 60 })
    const a = bearer(sidA), b = bearer(sidB), proof = random(), requestId = random()
    const response = await request(app).post('/me/push/challenge').set('Authorization', `Bearer ${a}`).send({ subscription, proof, requestId }).expect(200)
    expect(sender.sendNotification).toHaveBeenCalledTimes(1)
    const nonce = JSON.parse(sender.sendNotification.mock.calls[0][1]).nonce
    expect(JSON.stringify(response.body)).not.toContain(nonce)
    const confirm = { endpoint: subscription.endpoint, proof, requestId, nonce }
    await request(app).post('/me/push/confirm').set('Authorization', `Bearer ${b}`).send(confirm).expect(409)
    const results = await Promise.all(Array.from({ length: 8 }, () => request(app).post('/me/push/confirm').set('Authorization', `Bearer ${a}`).send(confirm)))
    expect(results.filter(r => r.status === 204)).toHaveLength(1)
    expect(results.filter(r => r.status === 409)).toHaveLength(7)
    const record = await db.collection(PUSH_COLLECTION).findOne({ _id: subscription.endpoint as any })
    expect(record).toMatchObject({ userId: user, protocol: 1, verified: true })
    expect(record?.pending).toBeUndefined()
    await request(app).post('/me/push/challenge').set('Authorization', `Bearer ${b}`).send({ subscription, proof: random(), requestId: random() }).expect(409)
    expect(sender.sendNotification).toHaveBeenCalledTimes(1)
    await sendVerifiedShiftPush(db, user, sender, config)
    expect(sender.sendNotification).toHaveBeenCalledTimes(2)
    await request(app).post('/users/logout').set('Authorization', `Bearer ${a}`).send({}).expect(200)
    await sendVerifiedShiftPush(db, user, sender, config)
    expect(sender.sendNotification).toHaveBeenCalledTimes(2)
  } finally {
    lookup.mockRestore(); authStore.mockRestore()
    if (oldSecret === undefined) delete process.env.JWT_SECRET; else process.env.JWT_SECRET = oldSecret
    await client.close(); await server.stop()
  }
}, 30000)
