import { MongoMemoryServer } from 'mongodb-memory-server'
import { MongoClient } from 'mongodb'
import { createECDH } from 'crypto'
import { initializePushIdentity, readPushIdentity } from './vapidIdentity'

test('startup survives identity failure, disables push reads, and never logs the underlying error', async () => {
  const secret = 'SYNTHETIC_SECRET_DO_NOT_LOG'
  const db = { collection: () => ({ findOne: async () => { throw new Error(secret) } }) } as any
  const warn = jest.spyOn(console, 'error').mockImplementation(() => {})
  try {
    await jest.isolateModulesAsync(async () => {
      const identity = require('./vapidIdentity')
      let continued = false
      await identity.initializePushIdentityForStartup(db)
      continued = true
      expect(continued).toBe(true)
      const healthyRead = jest.fn(async () => ({ publicKey: 'unexpected', privateKey: secret }))
      expect(await identity.readPushIdentity({ collection: () => ({ findOne: healthyRead }) } as any, {})).toBeNull()
      expect(healthyRead).not.toHaveBeenCalled()
    })
    expect(JSON.stringify(warn.mock.calls)).not.toContain(secret)
  } finally { warn.mockRestore() }
})

test('concurrent initialization persists one stable identity and status reads do not create it', async () => {
  const server = await MongoMemoryServer.create()
  const client = await MongoClient.connect(server.getUri())
  try {
    const db = client.db('vapid_identity_test')
    expect(await readPushIdentity(db, {})).toBeNull()
    const identities = await Promise.all(Array.from({ length: 8 }, () => initializePushIdentity(db, {})))
    expect(identities[0]).not.toBeNull()
    expect(new Set(identities.map(i => i?.publicKey)).size).toBe(1)
    expect(await readPushIdentity(db, {})).toEqual(identities[0])
  } finally { await client.close(); await server.stop() }
}, 30000)

test('migrates legacy keys, refuses mismatches and never replaces corrupt records', async () => {
  const server = await MongoMemoryServer.create()
  const client = await MongoClient.connect(server.getUri())
  try {
    const db = client.db('vapid_migration_test')
    const ec = createECDH('prime256v1'); ec.generateKeys()
    const env = { WEB_PUSH_VAPID_PUBLIC_KEY: ec.getPublicKey().toString('base64url'), WEB_PUSH_VAPID_PRIVATE_KEY: ec.getPrivateKey().toString('base64url') }
    const migrated = await initializePushIdentity(db, env)
    expect(migrated.publicKey).toBe(env.WEB_PUSH_VAPID_PUBLIC_KEY)
    expect(await readPushIdentity(db, {})).toEqual(migrated)
    const other = createECDH('prime256v1'); other.generateKeys()
    const conflicting = { WEB_PUSH_VAPID_PUBLIC_KEY: other.getPublicKey().toString('base64url'), WEB_PUSH_VAPID_PRIVATE_KEY: other.getPrivateKey().toString('base64url') }
    await expect(initializePushIdentity(db, conflicting)).rejects.toThrow('PUSH_IDENTITY_CONFLICT')
    await expect(readPushIdentity(db, { WEB_PUSH_VAPID_PUBLIC_KEY: env.WEB_PUSH_VAPID_PUBLIC_KEY })).rejects.toThrow('PUSH_IDENTITY_INVALID')
    await db.collection('web_push_identity').updateOne({ _id: 'global' as any }, { $set: { privateKey: 'invalid' } })
    await expect(initializePushIdentity(db, {})).rejects.toThrow('PUSH_IDENTITY_CONFLICT')
    expect(await db.collection('web_push_identity').countDocuments()).toBe(1)
  } finally { await client.close(); await server.stop() }
}, 30000)

test('database errors never fall back to an environment identity', async () => {
  const db = { collection: () => ({ findOne: async () => { throw new Error('database unavailable') } }) } as any
  await expect(readPushIdentity(db, {})).rejects.toThrow('PUSH_IDENTITY_UNAVAILABLE')
  await expect(initializePushIdentity(db, {})).rejects.toThrow('PUSH_IDENTITY_UNAVAILABLE')
})

test('missing identity with subscriptions fails closed instead of rotating', async () => {
  const server = await MongoMemoryServer.create()
  const client = await MongoClient.connect(server.getUri())
  try {
    const db = client.db('vapid_missing_test')
    await db.collection('shift_reminder_push_subscriptions').insertOne({ _id: 'synthetic' as any })
    await expect(initializePushIdentity(db, {})).rejects.toThrow('PUSH_IDENTITY_MISSING_WITH_SUBSCRIPTIONS')
    expect(await db.collection('web_push_identity').countDocuments()).toBe(0)
  } finally { await client.close(); await server.stop() }
}, 30000)
