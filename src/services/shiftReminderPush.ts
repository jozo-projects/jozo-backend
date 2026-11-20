import { createECDH, createHash } from 'crypto'
import { lookup } from 'dns'
import { Agent } from 'https'
import { isIP } from 'net'
import { Db } from 'mongodb'
import { readPushIdentity } from './vapidIdentity'

export const PUSH_COLLECTION = 'shift_reminder_push_subscriptions'
export type Subscription = { endpoint: string; keys: { p256dh: string; auth: string } }
export type PushRecord = { _id: string; userId: string; proofHash: string; subscription: Subscription; revision: string; sessionId?: string }
const bytes = (v: unknown, n: number): v is string => typeof v === 'string' && v.length === Math.ceil(n * 4 / 3) && /^[A-Za-z0-9_-]+$/.test(v) && Buffer.from(v, 'base64url').length === n && Buffer.from(v, 'base64url').toString('base64url') === v
export const validProof = (v: unknown): v is string => bytes(v, 32)
export const exactKeys = (v: any, keys: string) => v && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).sort().join(',') === keys
export function validEndpoint(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 2048 || /[\s\\]/.test(value)) return false
  try {
    const u = new URL(value)
    const allowed = ['fcm.googleapis.com', 'updates.push.services.mozilla.com']
    // WebKit permits any DNS subdomain of push.apple.com, never suffix lookalikes.
    const apple = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+push\.apple\.com$/.test(u.hostname)
    return u.protocol === 'https:' && !u.username && !u.password && !u.port && !u.hash && u.href === value && (allowed.includes(u.hostname) || apple) && u.pathname !== '/'
  } catch { return false }
}
export function validSubscription(v: any): v is Subscription {
  if (!exactKeys(v, 'endpoint,keys') || !validEndpoint(v.endpoint) || !exactKeys(v.keys, 'auth,p256dh') || !bytes(v.keys.auth, 16) || !bytes(v.keys.p256dh, 65)) return false
  try { const e = createECDH('prime256v1'); e.generateKeys(); e.computeSecret(Buffer.from(v.keys.p256dh, 'base64url')); return true } catch { return false }
}
// Use IPv4 only and reject non-public ranges, including metadata and CGNAT.
export function publicAddress(ip: string): boolean {
  if (isIP(ip) !== 4) return false
  const [a, b, c] = ip.split('.').map(Number)
  return !(a === 0 || a === 10 || a === 127 || a >= 224 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && (b === 168 || b === 0 || b === 2 || (b === 88 && c === 99))) || (a === 198 && (b === 18 || b === 19 || b === 51)) || (a === 203 && b === 0))
}
export const pushAgent = new Agent({ keepAlive: false, lookup: ((hostname: string, options: any, callback: any) => {
  let settled = false
  const deadline = setTimeout(() => { settled = true; callback(new Error('PUSH_DNS_TIMEOUT')) }, 3000)
  lookup(hostname, { family: 4, all: true }, (error, addresses) => {
    if (settled) return
    settled = true
    clearTimeout(deadline)
    if (error || !addresses.length || addresses.some(a => !publicAddress(a.address))) return callback(new Error('UNSAFE_PUSH_ADDRESS'))
    const address = addresses[0]
    if (options?.all) callback(null, [address]); else callback(null, address.address, address.family)
  })
}) as any })

type Transport = { sendNotification: (s: Subscription, payload: string, options: any) => Promise<unknown> }
export function transport(): Transport | null {
  try { const provider = require('web-push') as Transport; return typeof provider.sendNotification === 'function' ? provider : null } catch { return null }
}
export function getPushConfig(env: NodeJS.ProcessEnv = process.env) {
  const publicKey = env.WEB_PUSH_VAPID_PUBLIC_KEY
  const privateKey = env.WEB_PUSH_VAPID_PRIVATE_KEY
  const subject = env.WEB_PUSH_VAPID_SUBJECT
  if (!bytes(publicKey, 65) || !bytes(privateKey, 32) || !subject || subject.length > 512) return null
  try {
    const u = new URL(subject)
    if (!['mailto:', 'https:'].includes(u.protocol)) return null
    const ec = createECDH('prime256v1'); ec.setPrivateKey(Buffer.from(privateKey, 'base64url'))
    if (ec.getPublicKey().toString('base64url') !== publicKey) return null
    return { subject, publicKey, privateKey }
  } catch { return null }
}
export function pushStatus() {
  const config = getPushConfig()
  return config && transport() ? { configured: true, publicKey: config.publicKey } : { configured: false, publicKey: null }
}
export const proofHash = (proof: string) => createHash('sha256').update(proof).digest('hex')
export async function bindPush(db: Pick<Db, 'collection'>, userId: string, subscription: Subscription, proof: string) {
  // Client-chosen proof does not prove possession on initial registration.
  throw new Error('PUSH_NOT_READY')
}
// Limit work per recipient and never send stored data in the payload.
export async function sendVerifiedShiftPush(db: Pick<Db, 'collection'>, userId: string, sender: Transport, config: NonNullable<ReturnType<typeof getPushConfig>>, type: 'shift-reminder-v1' | 'manual-notification-v1' | 'operation-notification-v1' = 'shift-reminder-v1'): Promise<'accepted' | 'unavailable' | 'failed'> {
  if (!['shift-reminder-v1', 'manual-notification-v1', 'operation-notification-v1'].includes(type)) return 'unavailable'
  if (!/^[a-f0-9]{24}$/.test(userId)) return 'unavailable'
  let accepted = false, failed = false
  const records = db.collection<PushRecord & { protocol: number; verified: boolean; lastAttemptAt?: Date }>(PUSH_COLLECTION)
  const devices = await records.find({ userId, protocol: 1, verified: true }, { maxTimeMS: 2000 }).sort({ lastAttemptAt: 1, _id: 1 }).limit(20).toArray()
  for (const device of devices) {
    if (device._id !== device.subscription?.endpoint || !validSubscription(device.subscription) || typeof device.revision !== 'string' || !device.revision) continue
    try {
      // CAS prevents two senders from claiming the same observed snapshot;
      // this is not a lease and does not prevent overlapping subsequent scans.
      // Missing timestamps sort before attempted devices.
      const claim = await records.updateOne({ _id: device._id, userId, protocol: 1, verified: true, revision: device.revision, lastAttemptAt: device.lastAttemptAt ?? { $exists: false } }, { $currentDate: { lastAttemptAt: true } }, { writeConcern: { w: 'majority' }, maxTimeMS: 2000 })
      if (claim.modifiedCount !== 1) continue
      if (!validProof(device.sessionId)) continue
      const active = await db.collection('auth_sessions').findOne({
        _id: device.sessionId as any, userId, revokedAt: null,
        'pushBinding.endpoint': device._id, 'pushBinding.revision': device.revision,
        $expr: { $gt: ['$expiresAt', '$$NOW'] }
      }, { readPreference: 'primary', maxTimeMS: 2000 })
      if (!active) continue
      // A provider call already started before revocation cannot be recalled.
      await sender.sendNotification(device.subscription, JSON.stringify({ type }), { vapidDetails: config, TTL: 60, timeout: 5000, contentEncoding: 'aes128gcm', agent: pushAgent })
      accepted = true
    } catch (error: any) {
      failed = true
      if (error?.statusCode === 404 || error?.statusCode === 410) {
        try { await records.deleteOne({ _id: device._id, userId, protocol: 1, verified: true, revision: device.revision }, { writeConcern: { w: 'majority' }, maxTimeMS: 2000 }) } catch { /* Uncertain deletion must not affect in-app reminders. */ }
      }
    }
  }
  return failed ? 'failed' : accepted ? 'accepted' : 'unavailable'
}
export async function sendShiftReminderPush(db: Pick<Db, 'collection'>, userId: string, title: string, body: string, data: unknown, sender = transport(), suppliedConfig?: ReturnType<typeof getPushConfig>): Promise<void> {
  const config = suppliedConfig === undefined ? await readPushIdentity(db) : suppliedConfig
  if (!sender || !config) return
  await sendVerifiedShiftPush(db, userId, sender, config)
}
