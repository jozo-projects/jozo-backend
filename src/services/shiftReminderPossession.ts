import { randomBytes } from 'crypto'
import { Db } from 'mongodb'
import { getPushConfig, proofHash, PUSH_COLLECTION, pushAgent, Subscription, validEndpoint, validProof, validSubscription } from './shiftReminderPush'

export const CHALLENGE_TTL_MS = 60_000
const random = () => randomBytes(32).toString('base64url')
type Sender = { sendNotification(subscription: Subscription, payload: string, options: any): Promise<unknown> }
type Pending = { requestId: string; nonceHash: string; expiresAt: Date; failed?: boolean }
type Record = {
  _id: string; userId: string; sessionHash: string; proofHash: string; subscription: Subscription
  revision: string; protocol: 1; verified: boolean; pending?: Pending; verifiedAt?: Date; cleanupAt?: Date
}
const identity = (userId: string, sessionHash: string) => /^[a-f0-9]{24}$/.test(userId) && /^[a-f0-9]{64}$/.test(sessionHash)
const write = { writeConcern: { w: 'majority' as const }, maxTimeMS: 2000 }

/**
 * The HTTP route derives sessionHash from the authenticated bearer. Actual provider
 * and device delivery remain separate verification steps.
 * A new browser subscription is required for legacy, verified or lost-proof endpoints.
 */
export function createPushPossession(db: Pick<Db, 'collection'>, sender: Sender, config: NonNullable<ReturnType<typeof getPushConfig>>, testClock?: () => number) {
  const now = testClock ?? Date.now
  // Production expiration is evaluated by Mongo in the same operation that consumes proof.
  const databaseNow = () => testClock ? new Date(testClock()) : '$$NOW'
  const records = () => db.collection<Record>(PUSH_COLLECTION)
  return {
    async begin(userId: string, sessionHash: string, subscription: Subscription, proof: string, requestId: string, sessionId?: string) {
      if (!identity(userId, sessionHash) || !validProof(sessionId) || !validSubscription(subscription) || !validProof(proof) || !validProof(requestId)) throw new Error('INVALID_INPUT')
      const nonce = random(), revision = random(), expiresAt = new Date(now() + CHALLENGE_TTL_MS)
      const record: Record = {
        _id: subscription.endpoint, userId, sessionHash, proofHash: proofHash(proof), subscription,
        revision, protocol: 1, verified: false, cleanupAt: new Date(now() + 86400000), pending: { requestId, nonceHash: proofHash(nonce), expiresAt }
      }
      try {
        // The unique _id also arbitrates simultaneous first registration and replacement.
        // Missing/legacy/verified records never match this replacement condition.
        const replaced = await records().replaceOne({
          _id: subscription.endpoint, protocol: 1, verified: false,
          $expr: { $lte: ['$pending.expiresAt', databaseNow()] }
        }, record, write)
        if (replaced.matchedCount === 0) await records().insertOne(record, write)
      } catch (error: any) {
        if (error?.code === 11000) throw new Error('ENDPOINT_UNAVAILABLE')
        throw new Error('PUSH_UNAVAILABLE')
      }
      const pending = { endpoint: subscription.endpoint, sessionHash, proofHash: proofHash(proof), requestId, nonceHash: proofHash(nonce), expiresAt, revision }
      const sessionWrite = await db.collection('auth_sessions').updateOne(
        { _id: sessionId as any, userId, revokedAt: null, $expr: { $gt: ['$expiresAt', databaseNow()] } },
        { $set: { pushPending: pending } }, write
      )
      if (sessionWrite.modifiedCount !== 1) throw new Error('INVALID_CHALLENGE')
      try {
        // web-push encrypts this payload for the supplied P-256 subscription key.
        // The nonce must never appear in HTTP responses, logs or notification text.
        await sender.sendNotification(subscription, JSON.stringify({
          type: 'shift-push-possession-v1', requestId, nonce, expiresAt: expiresAt.getTime()
        }), { vapidDetails: config, TTL: CHALLENGE_TTL_MS / 1000, timeout: 5000, contentEncoding: 'aes128gcm', agent: pushAgent })
      } catch {
        // Keep the endpoint cooldown after failure. Never revoke a newer or already
        // confirmed record when the transport reports a late/ambiguous error.
        await records().updateOne({ _id: subscription.endpoint, revision, verified: false }, { $set: { 'pending.failed': true } }, write)
        throw new Error('PUSH_UNAVAILABLE')
      }
      return { requestId, expiresAt: expiresAt.getTime() }
    },
    async confirm(userId: string, sessionHash: string, endpoint: string, proof: string, requestId: string, nonce: string, sessionId?: string) {
      if (!identity(userId, sessionHash) || !validProof(sessionId) || !validEndpoint(endpoint) || !validProof(proof) || !validProof(requestId) || !validProof(nonce)) throw new Error('INVALID_INPUT')
      const candidate = await records().findOne({
        _id: endpoint, userId, sessionHash, proofHash: proofHash(proof), protocol: 1, verified: false,
        'pending.requestId': requestId, 'pending.nonceHash': proofHash(nonce), 'pending.failed': { $ne: true },
        $expr: { $gt: ['$pending.expiresAt', databaseNow()] }
      })
      if (!candidate) throw new Error('INVALID_CHALLENGE')
      const claimed = await db.collection('auth_sessions').updateOne({
        _id: sessionId as any, userId, revokedAt: null,
        'pushPending.endpoint': endpoint, 'pushPending.sessionHash': sessionHash,
        'pushPending.proofHash': proofHash(proof), 'pushPending.requestId': requestId,
        'pushPending.nonceHash': proofHash(nonce), 'pushPending.revision': candidate.revision,
        $expr: { $and: [{ $gt: ['$expiresAt', databaseNow()] }, { $gt: ['$pushPending.expiresAt', databaseNow()] }] }
      }, { $set: { pushBinding: { endpoint, revision: candidate.revision } }, $unset: { pushPending: '' } }, write)
      if (claimed.modifiedCount !== 1) throw new Error('INVALID_CHALLENGE')
      const result = await records().updateOne({ _id: endpoint, userId, sessionHash, revision: candidate.revision, verified: false, 'pending.failed': { $ne: true } }, {
        $set: { verified: true, sessionId },
        $currentDate: { verifiedAt: true },
        $unset: { pending: '', cleanupAt: '' }
      }, write)
      if (result.modifiedCount !== 1) throw new Error('INVALID_CHALLENGE')
    }
  }
}
