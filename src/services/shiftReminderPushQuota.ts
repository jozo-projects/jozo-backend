import { Db } from 'mongodb'
import { proofHash, PUSH_COLLECTION } from './shiftReminderPush'

// Shared rolling windows, using database time. Fail closed on any uncertain write.
// Sequential charging can overcount on failure but never refunds a delivered push.
export function createPushQuota(db: Pick<Db, 'collection'>) {
  const quotas = db.collection<{ _id: string; count: number; until: Date }>('shift_push_quotas')
  let initialized: Promise<unknown> | undefined
  return async (user: string, address: string, action: 'challenge' | 'confirm') => {
    initialized ??= Promise.all([
      quotas.createIndex({ until: 1 }, { expireAfterSeconds: 3600 }),
      db.collection(PUSH_COLLECTION).createIndex({ cleanupAt: 1 }, { expireAfterSeconds: 0 })
    ]).catch(error => { initialized = undefined; throw error })
    await initialized
    for (const [key, limit] of [[`user:${user}`, action === 'challenge' ? 5 : 30], [`ip:${proofHash(address)}`, action === 'challenge' ? 30 : 120], ['global', action === 'challenge' ? 300 : 3000]] as const) {
      const fresh = { $lte: [{ $ifNull: ['$until', new Date(0)] }, '$$NOW'] }
      const result = await quotas.findOneAndUpdate({ _id: `${action}:${key}` }, [{ $set: {
        count: { $cond: [fresh, 1, { $add: ['$count', 1] }] },
        until: { $cond: [fresh, { $add: ['$$NOW', 60000] }, '$until'] }
      } }], { upsert: true, returnDocument: 'after', writeConcern: { w: 'majority' }, maxTimeMS: 2000 })
      if (!result || !Number.isSafeInteger(result.count) || result.count < 1 || result.count > limit) throw new Error('RATE_LIMITED')
    }
  }
}
