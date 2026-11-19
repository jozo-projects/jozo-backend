import { createECDH, randomBytes } from 'crypto'
import { sendVerifiedShiftPush } from './shiftReminderPush'

function fixture() {
  const ec = createECDH('prime256v1'); ec.generateKeys()
  const userId = '507f1f77bcf86cd799439011'
  const endpoint = 'https://fcm.googleapis.com/fcm/send/test'
  const sessionId = randomBytes(32).toString('base64url')
  const subscription = { endpoint, keys: { p256dh: ec.getPublicKey().toString('base64url'), auth: randomBytes(16).toString('base64url') } }
  const record = { _id: endpoint, userId, sessionId, subscription, revision: 'r' }
  const records = { find: jest.fn(() => ({ sort: () => ({ limit: () => ({ toArray: async () => [record] }) }) })), updateOne: jest.fn(async () => ({ modifiedCount: 1 })) }
  const sessions = { findOne: jest.fn(async () => ({})) }
  const db = { collection: (name: string) => name === 'auth_sessions' ? sessions : records } as any
  const sender = { sendNotification: jest.fn(async (_subscription: unknown, _payload: string, _options: unknown) => ({})) }
  const config = { subject: 'mailto:test@example.com', publicKey: ec.getPublicKey().toString('base64url'), privateKey: ec.getPrivateKey().toString('base64url') }
  return { db, sender, config, userId, records, sessions }
}

test('operation push carries only the generic type through verified session transport', async () => {
  const f = fixture()
  expect(await sendVerifiedShiftPush(f.db, f.userId, f.sender, f.config, 'operation-notification-v1')).toBe('accepted')
  expect(JSON.parse(f.sender.sendNotification.mock.calls[0][1])).toEqual({ type: 'operation-notification-v1' })
  expect(f.sessions.findOne).toHaveBeenCalledTimes(1)
})

test('unknown payload type is rejected before querying subscriptions or sending', async () => {
  const f = fixture()
  expect(await sendVerifiedShiftPush(f.db, f.userId, f.sender, f.config, 'sensitive arbitrary content' as any)).toBe('unavailable')
  expect(f.records.find).not.toHaveBeenCalled()
  expect(f.sender.sendNotification).not.toHaveBeenCalled()
})
