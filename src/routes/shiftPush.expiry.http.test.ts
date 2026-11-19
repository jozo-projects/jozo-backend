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

const random = () => randomBytes(32).toString('base64url')
test('authenticated push challenge rejects access tokens without an expiry', async () => {
  const server = await MongoMemoryServer.create()
  const client = await MongoClient.connect(server.getUri())
  const oldSecret = process.env.JWT_SECRET
  const lookup = jest.spyOn(usersServices, 'getUserById').mockResolvedValue({ role: UserRole.Staff } as any)
  try {
    process.env.JWT_SECRET = 'isolated-http-test-key'
    const db = new DatabaseService(client, client.db('push_http_expiry')).shiftReminderStore
    const ec = createECDH('prime256v1'); ec.generateKeys()
    const subscription = { endpoint: 'https://fcm.googleapis.com/fcm/send/expiry-test', keys: { p256dh: ec.getPublicKey().toString('base64url'), auth: randomBytes(16).toString('base64url') } }
    const config = { subject: 'mailto:test@example.com', publicKey: ec.getPublicKey().toString('base64url'), privateKey: ec.getPrivateKey().toString('base64url') }
    const sender = { sendNotification: jest.fn().mockResolvedValue({ statusCode: 201 }) }
    const app = express().use(express.json()).use(createShiftPushRouter(db, createPushPossession(db, sender, config)))
    const token = jwt.sign({ user_id: '507f1f77bcf86cd799439011', token_type: TokenType.AccessToken }, process.env.JWT_SECRET!)
    await request(app).post('/me/push/challenge').set('Authorization', `Bearer ${token}`).send({ subscription, proof: random(), requestId: random() }).expect(401)
    expect(sender.sendNotification).not.toHaveBeenCalled()
  } finally {
    lookup.mockRestore()
    if (oldSecret === undefined) delete process.env.JWT_SECRET; else process.env.JWT_SECRET = oldSecret
    await client.close(); await server.stop()
  }
}, 30000)
