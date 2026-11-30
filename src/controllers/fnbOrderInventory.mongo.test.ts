import { MongoMemoryServer } from 'mongodb-memory-server'
import { MongoClient, ObjectId } from 'mongodb'
import databaseService, { DatabaseService } from '~/services/database.service'
import menuItems from '~/services/fnbMenuItem.service'
import orders from '~/services/fnbOrder.service'
import movements from '~/services/fnbSalesMovement.service'
import { roomScheduleService } from '~/services/roomSchedule.service'
import { roomMusicServices } from '~/services/roomMusic.service'
import { fulfillQuizStock } from '~/services/quizStock'
import { completeOrder } from './fnbOrder.controller'
import { submitClientCart } from './roomScheduleFnb.controller'

jest.setTimeout(60000)

test.each(['completeOrder', 'submitClientCart'] as const)('%s uses current stock after a concurrent quiz deduction', async (writer) => {
  const mongo = await MongoMemoryServer.create()
  const client = await MongoClient.connect(mongo.getUri())
  const db = client.db('isolated_controller_stock')
  const real = new DatabaseService(client, db)
  jest.spyOn(databaseService, 'getCollection').mockImplementation(((name: string) => db.collection(name)) as typeof databaseService.getCollection)
  jest.spyOn(databaseService, 'fnbMenu', 'get').mockImplementation(() => real.fnbMenu)
  jest.spyOn(databaseService, 'rooms', 'get').mockImplementation(() => real.rooms)
  jest.spyOn(databaseService, 'roomSchedule', 'get').mockImplementation(() => real.roomSchedule)
  jest.spyOn(menuItems, 'assertMenuItemIsOrderable').mockResolvedValue(undefined as never)
  jest.spyOn(menuItems, 'assertActiveMenuItemsForOrderDelta').mockResolvedValue(undefined as never)
  jest.spyOn(orders, 'getFnbOrdersByRoomSchedule').mockResolvedValue(null as never)
  jest.spyOn(orders, 'upsertFnbOrder').mockResolvedValue({} as never)
  jest.spyOn(orders, 'saveOrderHistory').mockResolvedValue({} as never)
  jest.spyOn(movements, 'logDeltas').mockResolvedValue(undefined as never)
  jest.spyOn(roomMusicServices, 'sendNewOrderNotificationToAdmin').mockResolvedValue(undefined as never)
  jest.spyOn(console, 'log').mockImplementation(() => {})
  jest.spyOn(console, 'error').mockImplementation(() => {})
  try {
    const room = new ObjectId()
    await db.collection('rooms').insertOne({ _id: room, roomId: 1 })
    for (const initial of [1, 2]) {
      const id = new ObjectId(), schedule = new ObjectId()
      await db.collection('room_schedules').insertOne({ _id: schedule, status: 'in use' })
      await db.collection('fnb_menu_item').insertOne({ _id: id, name: 'A', category: 'drink', isActive: true, inventory: { quantity: initial, unit: 'bottle' } })
      jest.spyOn(roomScheduleService, 'findCurrentScheduleForClientFnb').mockResolvedValue({ _id: schedule } as never)
      // Force the real controller to hold a stale snapshot while the real quiz writer commits.
      const original = menuItems.getMenuItemById.bind(menuItems)
      let first = true
      const get = jest.spyOn(menuItems, 'getMenuItemById').mockImplementation(async (itemId, session) => {
        const snapshot = await original(itemId, session)
        if (first && itemId === id.toString()) {
          first = false
          await fulfillQuizStock(db, schedule, [{ menuItemId: itemId, name: 'A', quantity: 1 }], new ObjectId().toString())
        }
        return snapshot
      })
      const res: any = { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() }
      const next = jest.fn()
      const req: any = writer === 'completeOrder'
        ? { body: { roomScheduleId: schedule.toString(), items: [{ itemId: id.toString(), quantity: 1 }], createdBy: 'test' } }
        : { params: { roomId: '1' }, body: { cart: { drinks: { [id.toString()]: 1 }, snacks: {} } } }
      await (writer === 'completeOrder' ? completeOrder : submitClientCart)(req, res, next)
      const stock = await db.collection('fnb_menu_item').findOne({ _id: id })
      expect(stock?.inventory).toMatchObject({ quantity: 0, unit: 'bottle' })
      if (initial === 1) {
        expect(next).toHaveBeenCalledTimes(1)
        expect(next.mock.calls[0][0].status).toBe(400)
      } else {
        expect(next).not.toHaveBeenCalled()
        expect(res.status).toHaveBeenCalledWith(writer === 'completeOrder' ? 201 : 200)
      }
      get.mockRestore()
    }
  } finally { jest.restoreAllMocks(); await client.close(); await mongo.stop() }
})

