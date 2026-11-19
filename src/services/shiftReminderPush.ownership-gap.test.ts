import { createECDH, randomBytes } from 'crypto'
import { MongoMemoryServer } from 'mongodb-memory-server'
import { MongoClient } from 'mongodb'
import { bindPush, PUSH_COLLECTION, pushStatus, sendShiftReminderPush } from './shiftReminderPush'

test('unproven first registration is rejected and legacy records cannot receive pushes', async () => {
  const server = await MongoMemoryServer.create()
  const client = await MongoClient.connect(server.getUri())
  try {
    const db = client.db('ownership_gap_reproduction')
    const ec = createECDH('prime256v1'); ec.generateKeys()
    const subscription = { endpoint: 'https://fcm.googleapis.com/fcm/send/stolen-endpoint', keys: { p256dh: ec.getPublicKey().toString('base64url'), auth: randomBytes(16).toString('base64url') } }
    const proof = randomBytes(32).toString('base64url')
    await expect(bindPush(db, 'attacker', subscription, proof)).rejects.toThrow('PUSH_NOT_READY')
    expect(await db.collection(PUSH_COLLECTION).countDocuments()).toBe(0)
    await db.collection(PUSH_COLLECTION).insertOne({ _id: subscription.endpoint as any, userId: 'attacker', proofHash: 'legacy', revision: 'legacy', subscription })
    const sender = { sendNotification: jest.fn().mockResolvedValue(undefined) }
    const config = { subject: 'mailto:test@example.com', publicKey: ec.getPublicKey().toString('base64url'), privateKey: ec.getPrivateKey().toString('base64url') }
    await sendShiftReminderPush(db, 'attacker', '', '', {}, sender, config)
    expect(sender.sendNotification).not.toHaveBeenCalled()
    expect(pushStatus()).toEqual({ configured: false, publicKey: null })
  } finally { await client.close(); await server.stop() }
}, 30000)
