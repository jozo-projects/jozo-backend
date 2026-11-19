import { randomBytes, createECDH } from 'crypto'
import { MongoClient } from 'mongodb'
import { MongoMemoryServer } from 'mongodb-memory-server'
import { sendVerifiedShiftPush, PUSH_COLLECTION } from './shiftReminderPush'

const user = '507f1f77bcf86cd799439011'
test('verified documents cannot authorize a different endpoint, expired session or revoked session', async () => {
  const server = await MongoMemoryServer.create(), client = await MongoClient.connect(server.getUri())
  try {
    const db = client.db('sender_authority'), ec = createECDH('prime256v1'); ec.generateKeys()
    const config = { subject: 'mailto:test@example.com', publicKey: ec.getPublicKey().toString('base64url'), privateKey: ec.getPrivateKey().toString('base64url') }
    for (const kind of ['mismatch', 'expired', 'revoked', 'missing']) {
      const sessionId = randomBytes(32).toString('base64url'), endpoint = `https://fcm.googleapis.com/fcm/send/${kind}`
      await db.collection(PUSH_COLLECTION).insertOne({ _id: endpoint as any, userId: user, sessionId, protocol: 1, verified: true, revision: 'r', subscription: { endpoint, keys: { p256dh: config.publicKey, auth: randomBytes(16).toString('base64url') } } })
      if (kind !== 'missing') await db.collection('auth_sessions').insertOne({ _id: sessionId as any, userId: user, revokedAt: kind === 'revoked' ? new Date() : null, expiresAt: new Date(Date.now() + (kind === 'expired' ? -1000 : 60000)), pushBinding: { endpoint: kind === 'mismatch' ? endpoint + '-other' : endpoint, revision: 'r' } })
    }
    const sender = { sendNotification: jest.fn().mockResolvedValue({}) }
    await sendVerifiedShiftPush(db, user, sender, config)
    expect(sender.sendNotification).not.toHaveBeenCalled()
  } finally { await client.close(); await server.stop() }
}, 30000)

test('verified sender sends generic payload only to verified records and removes stale endpoint with revision CAS', async () => {
  const server = await MongoMemoryServer.create(), client = await MongoClient.connect(server.getUri())
  try {
    const db = client.db('verified_push_sender'), col = db.collection(PUSH_COLLECTION)
    const ec = createECDH('prime256v1'); ec.generateKeys()
    const config = { subject: 'mailto:test@example.com', publicKey: ec.getPublicKey().toString('base64url'), privateKey: ec.getPrivateKey().toString('base64url') }
    const sub = (name: string) => ({ endpoint: `https://fcm.googleapis.com/fcm/send/${name}`, keys: { p256dh: config.publicKey, auth: randomBytes(16).toString('base64url') } })
    for (const name of ['gone', 'changed', 'failure', 'ok', 'pending', 'legacy']) {
      const subscription = sub(name)
      const sessionId = randomBytes(32).toString('base64url')
      await db.collection('auth_sessions').insertOne({ _id: sessionId as any, userId: user, revokedAt: null, expiresAt: new Date(Date.now() + 60000), pushBinding: { endpoint: subscription.endpoint, revision: name } })
      await col.insertOne({ _id: subscription.endpoint as any, userId: user, sessionId, subscription, revision: name, ...(name === 'legacy' ? {} : { protocol: 1, verified: name !== 'pending' }) })
    }
    const sendNotification = jest.fn(async (subscription: any) => {
      const name = subscription.endpoint.split('/').pop()
      if (name === 'changed') { await col.updateOne({ _id: subscription.endpoint }, { $set: { revision: 'new' } }); throw { statusCode: 410 } }
      if (name === 'gone') throw { statusCode: 404 }
      if (name === 'failure') throw { statusCode: 500 }
    })
    await sendVerifiedShiftPush(db, user, { sendNotification }, config)
    expect(sendNotification).toHaveBeenCalledTimes(4)
    for (const [, payload, options] of sendNotification.mock.calls as any[]) {
      expect(JSON.parse(payload)).toEqual({ type: 'shift-reminder-v1' })
      expect(options).toMatchObject({ TTL: 60, timeout: 5000, contentEncoding: 'aes128gcm' })
    }
    expect(await col.findOne({ _id: sub('gone').endpoint as any })).toBeNull()
    expect(await col.findOne({ _id: sub('changed').endpoint as any })).toMatchObject({ revision: 'new' })
    expect(await col.countDocuments()).toBe(5)
  } finally { await client.close(); await server.stop() }
}, 30000)

test('successive bounded sends rotate fairly across more than twenty verified devices', async () => {
  const server = await MongoMemoryServer.create(), client = await MongoClient.connect(server.getUri())
  try {
    const db = client.db('verified_push_fairness'), col = db.collection(PUSH_COLLECTION)
    const ec = createECDH('prime256v1'); ec.generateKeys()
    const config = { subject: 'mailto:test@example.com', publicKey: ec.getPublicKey().toString('base64url'), privateKey: ec.getPrivateKey().toString('base64url') }
    for (let i = 0; i < 25; i++) {
      const endpoint = `https://fcm.googleapis.com/fcm/send/${i}`
      const sessionId = randomBytes(32).toString('base64url')
      await db.collection('auth_sessions').insertOne({ _id: sessionId as any, userId: user, revokedAt: null, expiresAt: new Date(Date.now() + 60000), pushBinding: { endpoint, revision: `${i}` } })
      await col.insertOne({ _id: endpoint as any, userId: user, sessionId, protocol: 1, verified: true, revision: `${i}`, subscription: { endpoint, keys: { p256dh: config.publicKey, auth: randomBytes(16).toString('base64url') } } })
    }
    const sendNotification = jest.fn(async () => {})
    await sendVerifiedShiftPush(db, user, { sendNotification }, config)
    expect(sendNotification).toHaveBeenCalledTimes(20)
    await sendVerifiedShiftPush(db, user, { sendNotification }, config)
    expect(sendNotification).toHaveBeenCalledTimes(40)
    expect(new Set((sendNotification.mock.calls as any[]).map(call => call[0].endpoint)).size).toBe(25)
  } finally { await client.close(); await server.stop() }
}, 30000)
