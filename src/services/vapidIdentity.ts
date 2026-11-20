import { createECDH } from 'crypto'
import { Db } from 'mongodb'
import { getPushConfig } from './shiftReminderPush'

export const VAPID_COLLECTION = 'web_push_identity'
type Identity = { subject: string; publicKey: string; privateKey: string }
type Stored = Identity & { _id: string }
const subjectDefault = 'https://jozo.com.vn'
const options = { readPreference: 'primary' as const, readConcern: { level: 'majority' as const }, maxTimeMS: 2000 }

function configured(env: NodeJS.ProcessEnv): Identity | null {
  const hasKeys = env.WEB_PUSH_VAPID_PUBLIC_KEY !== undefined || env.WEB_PUSH_VAPID_PRIVATE_KEY !== undefined
  if (!hasKeys) return null
  const identity = getPushConfig({ ...env, WEB_PUSH_VAPID_SUBJECT: env.WEB_PUSH_VAPID_SUBJECT || subjectDefault })
  if (!identity) throw new Error('PUSH_IDENTITY_INVALID')
  return identity
}
function validate(stored: Stored | null, env: NodeJS.ProcessEnv): Identity | null {
  const legacy = configured(env)
  if (!stored) return null
  const identity = getPushConfig({ WEB_PUSH_VAPID_PUBLIC_KEY: stored.publicKey, WEB_PUSH_VAPID_PRIVATE_KEY: stored.privateKey, WEB_PUSH_VAPID_SUBJECT: stored.subject })
  if (!identity || (legacy && (legacy.publicKey !== identity.publicKey || legacy.privateKey !== identity.privateKey))) throw new Error('PUSH_IDENTITY_CONFLICT')
  return identity
}
let startupDisabled = false
export async function readPushIdentity(db: Pick<Db, 'collection'>, env: NodeJS.ProcessEnv = process.env): Promise<Identity | null> {
  if (startupDisabled) return null
  let stored: Stored | null
  try { stored = await db.collection<Stored>(VAPID_COLLECTION).findOne({ _id: 'global' }, options) }
  catch { throw new Error('PUSH_IDENTITY_UNAVAILABLE') }
  return validate(stored, env)
}
export async function initializePushIdentityForStartup(db: Pick<Db, 'collection'>): Promise<void> {
  try { await initializePushIdentity(db) }
  catch {
    startupDisabled = true
    console.error('Push identity initialization failed; Push disabled until restart after operator recovery.')
  }
}
export async function initializePushIdentity(db: Pick<Db, 'collection'>, env: NodeJS.ProcessEnv = process.env): Promise<Identity> {
  const collection = db.collection<Stored>(VAPID_COLLECTION)
  const existing = await readPushIdentity(db, env)
  if (existing) return existing
  let candidate = configured(env)
  if (!candidate) {
    // Existing subscriptions may depend on a lost or legacy identity: never rotate it.
    if (await db.collection('shift_reminder_push_subscriptions').findOne({}, { ...options, projection: { _id: 1 } })) throw new Error('PUSH_IDENTITY_MISSING_WITH_SUBSCRIPTIONS')
    const ec = createECDH('prime256v1'); ec.generateKeys()
    candidate = { subject: env.WEB_PUSH_VAPID_SUBJECT || subjectDefault, publicKey: ec.getPublicKey().toString('base64url'), privateKey: ec.getPrivateKey().toString('base64url') }
    if (!getPushConfig({ WEB_PUSH_VAPID_PUBLIC_KEY: candidate.publicKey, WEB_PUSH_VAPID_PRIVATE_KEY: candidate.privateKey, WEB_PUSH_VAPID_SUBJECT: candidate.subject })) throw new Error('PUSH_IDENTITY_INVALID')
  }
  try { await collection.insertOne({ _id: 'global', ...candidate }, { writeConcern: { w: 'majority' }, maxTimeMS: 2000 }) }
  catch (error: any) { if (error?.code !== 11000) throw new Error('PUSH_IDENTITY_UNAVAILABLE') }
  const identity = await readPushIdentity(db, env)
  if (!identity) throw new Error('PUSH_IDENTITY_UNAVAILABLE')
  return identity
}
