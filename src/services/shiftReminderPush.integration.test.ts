import { getPushConfig, sendShiftReminderPush, PUSH_COLLECTION } from './shiftReminderPush'
import { createECDH, randomBytes } from 'crypto'
import { MongoMemoryServer } from 'mongodb-memory-server'
import { MongoClient } from 'mongodb'
import { DatabaseService } from './database.service'

test('even configured delivery leaves multiple legacy devices untouched and sends nothing', async () => {
  const server = await MongoMemoryServer.create()
  const client = await MongoClient.connect(server.getUri())
  try {
    const db = new DatabaseService(client, client.db('push_delivery')).shiftReminderSchedulerStore
    const ec = createECDH('prime256v1'); ec.generateKeys()
    const config = { subject: 'mailto:test@example.com', publicKey: ec.getPublicKey().toString('base64url'), privateKey: ec.getPrivateKey().toString('base64url') }
    expect(getPushConfig({ WEB_PUSH_VAPID_SUBJECT: config.subject, WEB_PUSH_VAPID_PUBLIC_KEY: config.publicKey, WEB_PUSH_VAPID_PRIVATE_KEY: config.privateKey })).toEqual(config)
    for (const id of ['gone', 'refreshed', 'transient', 'ok']) {
      const subscription = { endpoint: `https://fcm.googleapis.com/fcm/send/${id}`, keys: { p256dh: config.publicKey, auth: randomBytes(16).toString('base64url') } }
      await db.collection(PUSH_COLLECTION).insertOne({ _id: subscription.endpoint as any, userId: 'user', proofHash: 'legacy', revision: id, subscription })
    }
    const sender = { sendNotification: jest.fn().mockResolvedValue(undefined) }
    await sendShiftReminderPush(db, 'user', 'title', 'body', {}, sender, config)
    expect(sender.sendNotification).not.toHaveBeenCalled()
    expect(await db.collection(PUSH_COLLECTION).countDocuments()).toBe(4)
  } finally { await client.close(); await server.stop() }
}, 30000)
