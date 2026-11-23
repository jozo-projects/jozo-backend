import { MongoMemoryReplSet } from 'mongodb-memory-server'
import { MongoClient, ObjectId } from 'mongodb'
import { PaymentMethod, RoomType } from '~/constants/enum'
import billService from '~/services/bill.service'
import databaseService, { DatabaseService } from '~/services/database.service'

jest.mock('escpos-usb', () => ({ findPrinter: () => [] }))
jest.mock('~/services/fnbPendingOrder.service', () => ({ hasPendingFnbOrderForSchedule: jest.fn(async () => false) }))
jest.mock('~/services/fnbOrder.service', () => ({ __esModule: true, default: { getFnbOrdersByRoomSchedule: jest.fn(async () => null), getOrderHistoryByRoomSchedule: jest.fn(async () => []), saveOrderHistory: jest.fn() } }))
jest.mock('~/services/holiday.service', () => ({ holidayService: { isHoliday: jest.fn(async () => false) } }))
jest.mock('~/services/membership.service', () => ({ __esModule: true, default: { getConfig: jest.fn(async () => ({ currencyUnit: 10000 })), computePointsForAmount: jest.fn(async () => 0) } }))

jest.setTimeout(60000)
test('canonical persisted checkout includes an existing confirmed quiz gift', async () => {
  const mongo = await MongoMemoryReplSet.create({ replSet: { count: 1 } })
  const client = await MongoClient.connect(mongo.getUri())
  const db = client.db('quiz_checkout_integration')
  const realDb = new DatabaseService(client, db)
  for (const key of ['roomSchedule', 'bills', 'rewardHistories', 'rooms', 'price', 'fnbMenu', 'users', 'promotions'] as const) {
    jest.spyOn(databaseService, key, 'get').mockImplementation(() => realDb[key] as never)
  }
  try {
    const room = new ObjectId(), schedule = new ObjectId(), item = new ObjectId()
    const start = new Date('2026-09-07T03:00:00Z'), end = new Date('2026-09-07T04:00:00Z')
    const quizGift = { attemptId: schedule.toString(), confirmedBy: new ObjectId().toString(), confirmedAt: start, items: [{ menuItemId: item.toString(), name: 'Tea', quantity: 2 }] }
    await db.collection('rooms').insertOne({ _id: room, roomType: RoomType.Medium })
    await db.collection('room_schedules').insertOne({ _id: schedule, roomId: room, roomType: RoomType.Medium, status: 'in use', startTime: start, createdBy: 'test', quizGift })
    await realDb.price.insertOne({ day_type: 'weekday', time_slots: [{ start: '00:00', end: '23:59', prices: [{ room_type: RoomType.Medium, price: 0 }] }] } as never)
    const result = await billService.saveBillWithMembership({ scheduleId: schedule, roomId: room, startTime: start, endTime: end, createdAt: end, paymentMethod: PaymentMethod.Cash, invoiceCode: '#quiz-mongo', items: [], totalAmount: 0 } as any)
    const saved = await realDb.bills.findOne({ _id: result.bill._id })
    expect(saved?.quizGift).toEqual(quizGift)
    expect(saved?.items).toEqual(expect.arrayContaining([expect.objectContaining({ description: 'Quà quiz - Tea', quantity: 2, price: 0, productId: item.toString() })]))
    expect(await realDb.bills.countDocuments({ scheduleId: schedule })).toBe(1)
  } finally { jest.restoreAllMocks(); await client.close(); await mongo.stop() }
})
