import { DatabaseService } from './database.service'

test('required transaction never falls back to nontransactional work on standalone Mongo', async () => {
  const work = jest.fn()
  const endSession = jest.fn()
  const service = new DatabaseService({ startSession: () => ({ withTransaction: () => Promise.reject(new Error('Transaction numbers are only allowed on a replica set member or mongos')), endSession }) } as never, {} as never)
  await expect(service.withRequiredTransaction(work)).rejects.toThrow()
  expect(work).not.toHaveBeenCalled()
  expect(endSession).toHaveBeenCalledTimes(1)
})
