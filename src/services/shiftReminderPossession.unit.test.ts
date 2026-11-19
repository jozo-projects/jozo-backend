import { createECDH, randomBytes } from 'crypto'
import webPush from 'web-push'
import { createPushPossession } from './shiftReminderPossession'
import { proofHash, pushAgent } from './shiftReminderPush'

const secret = () => randomBytes(32).toString('base64url')
const ec = createECDH('prime256v1'); ec.generateKeys()
const subscription = { endpoint: 'https://fcm.googleapis.com/fcm/send/test', keys: { p256dh: ec.getPublicKey().toString('base64url'), auth: randomBytes(16).toString('base64url') } }
const config = { subject: 'mailto:test@example.com', publicKey: ec.getPublicKey().toString('base64url'), privateKey: ec.getPrivateKey().toString('base64url') }
const user = '507f1f77bcf86cd799439011', session = proofHash('authenticated-bearer')
function fixture() {
  const store = { replaceOne: jest.fn().mockResolvedValue({ matchedCount: 0 }), insertOne: jest.fn().mockResolvedValue({}), updateOne: jest.fn().mockResolvedValue({ modifiedCount: 1 }), findOne: jest.fn().mockResolvedValue({ revision: 'revision' }) }
  const sessions = { updateOne: jest.fn().mockResolvedValue({ modifiedCount: 1 }) }
  const collection = jest.fn((name: string) => name === 'auth_sessions' ? sessions : store)
  const sender = { sendNotification: jest.fn().mockResolvedValue({}) }
  const protocol = createPushPossession({ collection } as any, sender, config)
  const proof = secret(), requestId = secret(), sid = secret()
  return { store, sessions, collection, sender, protocol, proof, requestId, sid, begin: () => protocol.begin(user, session, subscription, proof, requestId, sid) }
}
test('actual web-push wire body hides the nonce and decrypts only with the subscription private key', async () => {
  const f = fixture(), result = await f.begin()
  const [sub, payload, options] = f.sender.sendNotification.mock.calls[0] as any[]
  const wire = webPush.generateRequestDetails(sub, payload, options)
  expect(wire.headers['Content-Encoding']).toBe('aes128gcm')
  const nonce = JSON.parse(payload).nonce
  expect(Buffer.from(wire.body!).includes(Buffer.from(nonce))).toBe(false)
  expect(JSON.stringify(result)).not.toContain(nonce)
  expect(options.agent).toBe(pushAgent)
  const ece = require('http_ece')
  expect(ece.decrypt(wire.body, { version: 'aes128gcm', privateKey: ec, authSecret: subscription.keys.auth }).toString()).toBe(payload)
  const wrong = createECDH('prime256v1'); wrong.generateKeys()
  expect(() => ece.decrypt(wire.body, { version: 'aes128gcm', privateKey: wrong, authSecret: subscription.keys.auth })).toThrow()
})
test('invalid provider, proof, identity or request fails before database and transport', async () => {
  const f = fixture()
  for (const endpoint of ['https://127.0.0.1/x', 'https://fcm.googleapis.com.evil.test/x', 'https://user@fcm.googleapis.com/x']) {
    await expect(f.protocol.begin(user, session, { ...subscription, endpoint }, f.proof, f.requestId, f.sid)).rejects.toThrow('INVALID_INPUT')
  }
  await expect(f.protocol.begin(user, session, subscription, '', f.requestId, f.sid)).rejects.toThrow('INVALID_INPUT')
  await expect(f.protocol.begin(user, 'client-session', subscription, f.proof, f.requestId, f.sid)).rejects.toThrow('INVALID_INPUT')
  await expect(f.protocol.begin(user, session, subscription, f.proof, 'bad', f.sid)).rejects.toThrow('INVALID_INPUT')
  expect(f.collection).not.toHaveBeenCalled(); expect(f.sender.sendNotification).not.toHaveBeenCalled()
})
test('confirmation consumes the nonce on the session with majority write and database time', async () => {
  const f = fixture(), nonce = secret()
  await f.protocol.confirm(user, session, subscription.endpoint, f.proof, f.requestId, nonce, f.sid)
  expect(f.sessions.updateOne).toHaveBeenCalledWith(expect.objectContaining({
    _id: f.sid, userId: user, revokedAt: null, 'pushPending.endpoint': subscription.endpoint,
    'pushPending.nonceHash': proofHash(nonce), 'pushPending.revision': 'revision',
    $expr: { $and: [{ $gt: ['$expiresAt', '$$NOW'] }, { $gt: ['$pushPending.expiresAt', '$$NOW'] }] }
  }), expect.objectContaining({ $unset: { pushPending: '' } }), { writeConcern: { w: 'majority' }, maxTimeMS: 2000 })
  f.sessions.updateOne.mockResolvedValueOnce({ modifiedCount: 0 })
  await expect(f.protocol.confirm(user, session, subscription.endpoint, f.proof, f.requestId, nonce, f.sid)).rejects.toThrow('INVALID_CHALLENGE')
  expect(f.store.insertOne).not.toHaveBeenCalled()
})
test('duplicate endpoint and uncertain database write never send a challenge', async () => {
  const f = fixture(); f.store.insertOne.mockRejectedValueOnce({ code: 11000 })
  await expect(f.begin()).rejects.toThrow('ENDPOINT_UNAVAILABLE')
  f.store.replaceOne.mockRejectedValueOnce(new Error('uncertain database write'))
  await expect(f.begin()).rejects.toThrow('PUSH_UNAVAILABLE')
  expect(f.sender.sendNotification).not.toHaveBeenCalled()
})
test('failed send cleanup is revision-bound and cannot undo a completed confirmation', async () => {
  const f = fixture(); f.sender.sendNotification.mockRejectedValueOnce(new Error('timeout'))
  await expect(f.begin()).rejects.toThrow('PUSH_UNAVAILABLE')
  const record = (f.store.insertOne.mock.calls[0] as any[])[0]
  expect(f.store.updateOne).toHaveBeenCalledWith({ _id: subscription.endpoint, revision: record.revision, verified: false }, { $set: { 'pending.failed': true } }, { writeConcern: { w: 'majority' }, maxTimeMS: 2000 })
})
