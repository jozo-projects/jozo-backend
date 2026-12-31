import { startSupportRequestScheduler, stopSupportRequestScheduler } from './supportRequestScheduler'
import { expirePendingSupportRequests } from '~/services/supportRequest.service'

jest.mock('~/services/supportRequest.service', () => ({ expirePendingSupportRequests: jest.fn() }))
jest.mock('~/utils/logger', () => ({ Logger: jest.fn(() => ({ error: jest.fn() })) }))

afterEach(() => {
  stopSupportRequestScheduler()
  jest.useRealTimers()
})

it('sweeps every ten seconds without overlap and recovers after rejection', async () => {
  jest.useFakeTimers()
  let fail!: () => void
  const scan = jest.mocked(expirePendingSupportRequests)
  scan.mockImplementationOnce(() => new Promise((_, reject) => { fail = reject })).mockResolvedValue([])
  startSupportRequestScheduler()
  startSupportRequestScheduler()
  await jest.advanceTimersByTimeAsync(9999)
  expect(scan).not.toHaveBeenCalled()
  await jest.advanceTimersByTimeAsync(1)
  expect(scan).toHaveBeenCalledTimes(1)
  await jest.advanceTimersByTimeAsync(10000)
  expect(scan).toHaveBeenCalledTimes(1)
  fail()
  await jest.advanceTimersByTimeAsync(10000)
  expect(scan).toHaveBeenCalledTimes(2)
  stopSupportRequestScheduler()
  await jest.advanceTimersByTimeAsync(10000)
  expect(scan).toHaveBeenCalledTimes(2)
})
