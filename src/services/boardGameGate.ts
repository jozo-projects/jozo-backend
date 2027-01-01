import { randomUUID } from 'crypto'
import { MongoServerError, ObjectId } from 'mongodb'
import database from './database.service'
import { ErrorWithStatus } from '~/models/Error'

const durable = { writeConcern: { w: 'majority' as const, j: true } }
export type BoardGate = Awaited<ReturnType<typeof acquireBoardGate>>

// One owner per schedule, no expiry or stealing. Reconcile a retained lock before operator release.
export async function acquireBoardGate(id: string, operation = 'schedule') {
  const locks = database.getCollection<{ _id: ObjectId; owner: string; since: Date; operation: string }>(
    'board_order_locks'
  )
  const key = { _id: new ObjectId(id), owner: randomUUID() }
  try {
    await locks.insertOne({ ...key, operation, since: new Date() }, durable)
  } catch (error) {
    if (error instanceof MongoServerError && error.code === 11000)
      throw new ErrorWithStatus({ status: 409, message: 'Bàn đang xử lý yêu cầu khác. Vui lòng thử lại.' })
    throw error
  }
  let uncertain = false
  async function release() {
    if (uncertain) return
    const result = await locks.deleteOne(key, durable)
    if (result.deletedCount !== 1) throw new Error('BOARD_GATE_RELEASE_UNCERTAIN')
  }
  // Wrap only the mutation, not preflight reads or post-commit notification work.
  release.write = async <T>(work: () => Promise<T>): Promise<T> => {
    try {
      return await work()
    } catch (error) {
      const labels = (error as { errorLabels?: string[] } | null)?.errorLabels
      const rejected = error instanceof ErrorWithStatus && error.status >= 400 && error.status < 500
      if (!rejected || labels?.includes('UnknownTransactionCommitResult')) {
        uncertain = true
        console.error('BOARD_GATE_RECONCILIATION_REQUIRED', id, operation)
      }
      throw error
    }
  }
  return release
}
