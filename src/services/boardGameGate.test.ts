import { ObjectId } from 'mongodb'
import { ErrorWithStatus } from '~/models/Error'
import { acquireBoardGate } from './boardGameGate'
const inserted = jest.fn()
const removed = jest.fn()
jest.mock('./database.service', () => ({
  __esModule: true,
  default: { getCollection: () => ({ insertOne: inserted, deleteOne: removed }) }
}))
beforeEach(() => {
  jest.clearAllMocks()
  removed.mockResolvedValue({ deletedCount: 1 })
})
it.each(['checkout', 'reserve', 'cancel', 'serve', 'schedule'])(
  'retains the owner for ambiguous %s writes',
  async (operation) => {
    const gate = await acquireBoardGate(String(new ObjectId()), operation)
    const error = Object.assign(new Error('lost acknowledgement'), { errorLabels: ['UnknownTransactionCommitResult'] })
    await expect(
      gate.write(async () => {
        throw error
      })
    ).rejects.toBe(error)
    await gate()
    expect(removed).not.toHaveBeenCalled()
  }
)
it('releases after definite validation rejection with matching owner only', async () => {
  const gate = await acquireBoardGate(String(new ObjectId()), 'reserve')
  await expect(
    gate.write(async () => {
      throw new ErrorWithStatus({ status: 400, message: 'stock' })
    })
  ).rejects.toMatchObject({ status: 400 })
  await gate()
  const { _id, owner } = inserted.mock.calls[0][0]
  expect(removed).toHaveBeenCalledWith({ _id, owner }, expect.anything())
})
it('requires a confirmed owner delete', async () => {
  removed.mockResolvedValueOnce({deletedCount:0})
  const gate = await acquireBoardGate(String(new ObjectId()), 'checkout')
  await expect(gate()).rejects.toThrow('BOARD_GATE_RELEASE_UNCERTAIN')
})
