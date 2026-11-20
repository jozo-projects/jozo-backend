jest.mock('~/services/redis.service', () => ({ __esModule: true, default: {} }))
jest.mock('~/services/bill.service', () => ({ __esModule: true, default: {} }))
import { roomMusicServices, roomMusicEventEmitter } from './roomMusic.service'
import { registerOperationalPush } from './operationalPush'
import * as push from './shiftReminderPush'
import * as identity from './vapidIdentity'

test('persisted room order event reaches operational sender with stable saved event id', async () => {
  const admin = 'aaaaaaaaaaaaaaaaaaaaaaaa'
  const rows = (docs: any[]) => ({ find: () => ({ limit: () => ({ toArray: async () => docs }) }) })
  const db: any = { collection: (name: string) => name === 'operational_push_claims' ? { insertOne: jest.fn().mockResolvedValue({}) } : name === 'users' ? rows([{ _id: admin }]) : rows([]) }
  const cache = jest.spyOn((roomMusicServices as any).cacheService, 'setex').mockResolvedValue(undefined)
  jest.spyOn(push, 'transport').mockReturnValue({ sendNotification: jest.fn() } as any)
  jest.spyOn(identity, 'readPushIdentity').mockResolvedValue({} as any)
  const send = jest.spyOn(push, 'sendVerifiedShiftPush').mockResolvedValue('accepted')
  registerOperationalPush(roomMusicEventEmitter, db)
  const result: any = await roomMusicServices.sendNewOrderNotificationToAdmin('101', { orderId: 'x', items: [], totalAmount: 0, customerInfo: { roomName: '101', roomScheduleId: '1' } })
  await new Promise(resolve => setTimeout(resolve, 20))
  expect(JSON.parse(String(cache.mock.calls[0][2])).operationalEventId).toBe(result.operationalEventId)
  expect(send).toHaveBeenCalledWith(db, admin, expect.anything(), expect.anything(), 'operation-notification-v1')
  jest.restoreAllMocks()
})
