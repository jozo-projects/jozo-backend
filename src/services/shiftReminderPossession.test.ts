import { createECDH, randomBytes } from 'crypto'
import { MongoClient } from 'mongodb'
import { MongoMemoryServer } from 'mongodb-memory-server'
import { createPushPossession, CHALLENGE_TTL_MS } from './shiftReminderPossession'
import { PUSH_COLLECTION, proofHash } from './shiftReminderPush'

const secret = () => randomBytes(32).toString('base64url')
const ec = createECDH('prime256v1'); ec.generateKeys()
const subscription = { endpoint: 'https://fcm.googleapis.com/fcm/send/possession-test', keys: { p256dh: ec.getPublicKey().toString('base64url'), auth: randomBytes(16).toString('base64url') } }
const config = { subject: 'mailto:test@example.com', publicKey: ec.getPublicKey().toString('base64url'), privateKey: ec.getPrivateKey().toString('base64url') }
const owner = '507f1f77bcf86cd799439011'
let mongo: MongoMemoryServer, client: MongoClient
beforeAll(async () => { mongo = await MongoMemoryServer.create(); client = await MongoClient.connect(mongo.getUri()) }, 30000)
afterAll(async () => { await client?.close(); await mongo?.stop() })
function fixture() {
  const db = client.db(`possession_${randomBytes(6).toString('hex')}`)
  const sender = { sendNotification: jest.fn().mockResolvedValue({ statusCode: 201 }) }
  let now = Date.now()
  const protocol = createPushPossession(db, sender, config, () => now)
  const session = proofHash('access-token-A'), proof = secret(), requestId = secret()
  const sid = secret()
  const ready = db.collection('auth_sessions').insertOne({ _id: sid as any, userId: owner, revokedAt: null, expiresAt: new Date(now + 3600000) })
  const begin = async () => { await ready; return protocol.begin(owner, session, subscription, proof, requestId, sid) }
  const confirm = (nonce: string, sessionHash = session) => protocol.confirm(owner, sessionHash, subscription.endpoint, proof, requestId, nonce, sid)
  return { db, sender, protocol, session, sid, proof, requestId, begin, confirm, advance: (ms: number) => { now += ms } }
}
test('only the encrypted push receives the nonce; pending records cannot receive reminders', async () => {
  const f = fixture(), response = await f.begin()
  expect(response).toEqual({ requestId: f.requestId, expiresAt: expect.any(Number) })
  const [target, payload, options] = f.sender.sendNotification.mock.calls[0] as any[]
  expect(target).toEqual(subscription)
  expect(options).toMatchObject({ TTL: 60, contentEncoding: 'aes128gcm', timeout: 5000 })
  const challenge = JSON.parse(payload)
  expect(challenge).toEqual({ type: 'shift-push-possession-v1', requestId: f.requestId, nonce: expect.any(String), expiresAt: response.expiresAt })
  const stored = await f.db.collection(PUSH_COLLECTION).findOne({ _id: subscription.endpoint as any })
  expect(stored?.verified).toBe(false)
  expect(JSON.stringify(stored)).not.toContain(challenge.nonce)
  expect(JSON.stringify(response)).not.toContain(challenge.nonce)
  await f.confirm(challenge.nonce)
  const active = await f.db.collection(PUSH_COLLECTION).findOne({ _id: subscription.endpoint as any })
  expect(active).toMatchObject({ verified: true, protocol: 1, userId: owner, sessionHash: f.session })
  expect(active?.pending).toBeUndefined()
})
test('possession is bound to session, owner, endpoint, proof and request; confirmation is single use under races', async () => {
  const f = fixture(); await f.begin()
  const nonce = JSON.parse((f.sender.sendNotification.mock.calls[0] as any[])[1]).nonce
  await expect(f.confirm(nonce, proofHash('access-token-B'))).rejects.toThrow('INVALID_CHALLENGE')
  await expect(f.protocol.confirm('507f1f77bcf86cd799439012', f.session, subscription.endpoint, f.proof, f.requestId, nonce, f.sid)).rejects.toThrow('INVALID_CHALLENGE')
  await expect(f.protocol.confirm(owner, f.session, subscription.endpoint + 'other', f.proof, f.requestId, nonce, f.sid)).rejects.toThrow('INVALID_CHALLENGE')
  await expect(f.protocol.confirm(owner, f.session, subscription.endpoint, secret(), f.requestId, nonce, f.sid)).rejects.toThrow('INVALID_CHALLENGE')
  await expect(f.protocol.confirm(owner, f.session, subscription.endpoint, f.proof, secret(), nonce, f.sid)).rejects.toThrow('INVALID_CHALLENGE')
  await expect(f.confirm(secret())).rejects.toThrow('INVALID_CHALLENGE')
  const results = await Promise.allSettled(Array.from({ length: 12 }, () => f.confirm(nonce)))
  expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1)
  await expect(f.confirm(nonce)).rejects.toThrow('INVALID_CHALLENGE')
})
test('expiry is enforced in the atomic filter without TTL cleanup; stale nonce cannot confirm replacement', async () => {
  const f = fixture(); await f.begin()
  const nonce = JSON.parse((f.sender.sendNotification.mock.calls[0] as any[])[1]).nonce
  f.advance(CHALLENGE_TTL_MS)
  await expect(f.confirm(nonce)).rejects.toThrow('INVALID_CHALLENGE')
  await f.begin()
  await expect(f.confirm(nonce)).rejects.toThrow('INVALID_CHALLENGE')
  await f.confirm(JSON.parse((f.sender.sendNotification.mock.calls[1] as any[])[1]).nonce)
})
test('one concurrent challenge wins; legacy and verified endpoints cannot be rebound', async () => {
  const f = fixture()
  const results = await Promise.allSettled(Array.from({ length: 8 }, () => f.begin()))
  expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1)
  expect(f.sender.sendNotification).toHaveBeenCalledTimes(1)
  await f.confirm(JSON.parse((f.sender.sendNotification.mock.calls[0] as any[])[1]).nonce)
  await expect(f.begin()).rejects.toThrow('ENDPOINT_UNAVAILABLE')
  const legacy = fixture()
  await legacy.db.collection(PUSH_COLLECTION).insertOne({ _id: subscription.endpoint as any, subscription, userId: owner, proofHash: proofHash(legacy.proof), revision: 'legacy' })
  await expect(legacy.begin()).rejects.toThrow('ENDPOINT_UNAVAILABLE')
  expect(legacy.sender.sendNotification).not.toHaveBeenCalled()
})
test('transport failure invalidates only its pending revision, and deletion cancels confirmation', async () => {
  const f = fixture(); f.sender.sendNotification.mockRejectedValueOnce(new Error('transport'))
  await expect(f.begin()).rejects.toThrow('PUSH_UNAVAILABLE')
  const stale = JSON.parse((f.sender.sendNotification.mock.calls[0] as any[])[1]).nonce
  await expect(f.confirm(stale)).rejects.toThrow('INVALID_CHALLENGE')
  const g = fixture(); await g.begin()
  await g.db.collection(PUSH_COLLECTION).deleteOne({ _id: subscription.endpoint as any, userId: owner, proofHash: proofHash(g.proof) })
  await expect(g.confirm(JSON.parse((g.sender.sendNotification.mock.calls[0] as any[])[1]).nonce)).rejects.toThrow('INVALID_CHALLENGE')
})
test('invalid providers and malformed input fail before database or network work', async () => {
  const collection = jest.fn(), sender = { sendNotification: jest.fn() }
  const p = createPushPossession({ collection } as any, sender, config)
  await expect(p.begin(owner, proofHash('session'), { ...subscription, endpoint: 'https://127.0.0.1/private' }, secret(), secret(), secret())).rejects.toThrow('INVALID_INPUT')
  expect(collection).not.toHaveBeenCalled(); expect(sender.sendNotification).not.toHaveBeenCalled()
})
