import { MongoMemoryServer } from 'mongodb-memory-server'
import { MongoClient, ObjectId } from 'mongodb'
import databaseService, { DatabaseService } from '~/services/database.service'
import orders from '~/services/fnbOrder.service'
import menu from '~/services/fnbMenuItem.service'
import billService from '~/services/bill.service'
import { roomMusicServices } from '~/services/roomMusic.service'
import { submitClientCart } from './roomScheduleFnb.controller'

jest.setTimeout(60000)
test('cart and bill use the same unbilled in-use schedule from today', async () => {
 const server = await MongoMemoryServer.create()
 const client = await MongoClient.connect(server.getUri())
 const db = client.db('cart_bill_session_fixture'); const real = new DatabaseService(client, db)
 jest.spyOn(databaseService, 'getCollection').mockImplementation(((name: string) => db.collection(name)) as typeof databaseService.getCollection)
 for (const key of ['rooms', 'roomSchedule', 'bills', 'fnbMenu'] as const) jest.spyOn(databaseService, key, 'get').mockImplementation(() => real[key] as never)
 jest.spyOn(orders, 'getFnbOrdersByRoomSchedule').mockResolvedValue(null as never)
 jest.spyOn(menu, 'assertActiveMenuItemsForOrderDelta').mockResolvedValue(undefined as never)
 jest.spyOn(roomMusicServices, 'sendNewOrderNotificationToAdmin').mockResolvedValue(undefined as never)
 const preview = jest.spyOn(billService, 'getBill').mockResolvedValue({} as never)
 const room = new ObjectId(), old = new ObjectId(), billed = new ObjectId(), valid = new ObjectId(), item = new ObjectId()
 const now = new Date(), earlier = new Date(now.getTime() - 7 * 86400000)
 const request = () => ({ params: { roomId: '1' }, body: { cart: { drinks: { [item.toHexString()]: 1 }, snacks: {} } } } as never)
 const submit = async () => { const next = jest.fn(); const res: any = { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() }; await submitClientCart(request(), res, next); return { next, res } }
 try {
  await db.collection('rooms').insertOne({ _id: room, roomId: 1, roomName: 'Fixture' })
  await db.collection('fnb_menu_item').insertOne({ _id: item, name: 'Fixture', category: 'drink', isActive: true, inventory: { quantity: 5, unit: 'bottle' } })
  await db.collection('room_schedules').insertMany([{ _id: old, roomId: room, status: 'in use', startTime: earlier }, { _id: billed, roomId: room, status: 'in use', startTime: now }])
  await db.collection('bills').insertOne({ roomId: room, scheduleId: billed })
  expect(await roomMusicServices.getBillByRoom(1)).toBeNull()
  const rejected = await submit()
  expect(rejected.next.mock.calls[0][0]).toMatchObject({ status: 409, code: 'FNB_NO_IN_USE_SESSION' })
  expect((await db.collection('fnb_menu_item').findOne({ _id: item }))?.inventory.quantity).toBe(5)
  await db.collection('room_schedules').insertOne({ _id: valid, roomId: room, status: 'in use', startTime: now })
  await roomMusicServices.getBillByRoom(1)
  expect(preview).toHaveBeenCalledWith(valid.toHexString(), expect.anything(), undefined, undefined, expect.any(String))
  const accepted = await submit()
  expect(accepted.next).not.toHaveBeenCalled()
  expect(accepted.res.json.mock.calls[0][0].result.roomScheduleId).toBe(valid.toHexString())
  expect((await db.collection('fnb_menu_item').findOne({ _id: item }))?.inventory.quantity).toBe(4)
 } finally { jest.restoreAllMocks(); await client.close(); await server.stop() }
})
