import { createPushQuota } from './shiftReminderPushQuota'

test('quotas are database-time, majority-acknowledged user/IP/global rolling windows with TTL', async () => {
  const store = { createIndex: jest.fn().mockResolvedValue('ttl'), findOneAndUpdate: jest.fn().mockResolvedValue({ count: 1 }) }
  const db = { collection: jest.fn(() => store) } as any
  const consume = createPushQuota(db)
  await consume('owner', 'address', 'challenge')
  expect(store.findOneAndUpdate).toHaveBeenCalledTimes(3)
  const calls = store.findOneAndUpdate.mock.calls as any[]
  expect(calls[0][0]).toEqual({ _id: 'challenge:user:owner' })
  expect(calls[1][0]._id).not.toContain('address')
  expect(calls[2][0]).toEqual({ _id: 'challenge:global' })
  expect(JSON.stringify(calls[0][1])).toContain('$$NOW')
  expect(calls[0][2]).toMatchObject({ writeConcern: { w: 'majority' }, returnDocument: 'after', maxTimeMS: 2000 })
  expect(store.createIndex).toHaveBeenCalledWith({ cleanupAt: 1 }, { expireAfterSeconds: 0 })
  await consume('owner', 'address', 'confirm')
  expect(store.createIndex).toHaveBeenCalledTimes(2)
})
test('index failure, uncertain quota write and exhausted budget fail closed', async () => {
  const store = { createIndex: jest.fn().mockRejectedValueOnce(new Error('index unavailable')).mockResolvedValue('ttl'), findOneAndUpdate: jest.fn().mockResolvedValue({ count: 6 }) }
  const consume = createPushQuota({ collection: () => store } as any)
  await expect(consume('owner', 'address', 'challenge')).rejects.toThrow('index unavailable')
  expect(store.findOneAndUpdate).not.toHaveBeenCalled()
  await expect(consume('owner', 'address', 'challenge')).rejects.toThrow('RATE_LIMITED')
  store.findOneAndUpdate.mockRejectedValueOnce(new Error('uncertain'))
  await expect(consume('owner', 'address', 'challenge')).rejects.toThrow('uncertain')
})
