import { MongoMemoryServer } from 'mongodb-memory-server'
import { MongoClient } from 'mongodb'
import { createPushQuota } from './shiftReminderPushQuota'
let mongo: MongoMemoryServer, client: MongoClient
beforeAll(async () => { mongo = await MongoMemoryServer.create(); client = await MongoClient.connect(mongo.getUri()) }, 30000)
afterAll(async () => { await client?.close(); await mongo?.stop() })
test('independent replicas cannot exceed the shared five-challenge user window', async () => {
  const db = client.db('push_quotas'), a = createPushQuota(db), b = createPushQuota(db)
  const results = await Promise.allSettled(Array.from({ length: 20 }, (_, i) => (i % 2 ? a : b)('owner', 'address', 'challenge')))
  expect(results.filter(r => r.status === 'fulfilled').length).toBeLessThanOrEqual(5)
  expect(results.some(r => r.status === 'fulfilled')).toBe(true)
  await expect(a('owner', 'other-address', 'challenge')).rejects.toThrow('RATE_LIMITED')
  await db.collection('shift_push_quotas').updateOne({ _id: 'challenge:user:owner' } as any, { $set: { until: new Date(0) } })
  await expect(b('owner', 'address', 'challenge')).resolves.toBeUndefined()
})
