import { MongoMemoryServer } from 'mongodb-memory-server'
import { MongoClient, ObjectId } from 'mongodb'
import databaseService, { DatabaseService } from '~/services/database.service'
import menuItems from '~/services/fnbMenuItem.service'
import orders from '~/services/fnbOrder.service'
import movements from '~/services/fnbSalesMovement.service'
import { fulfillQuizStock } from '~/services/quizStock'
import { completeOrder } from './fnbOrder.controller'

jest.setTimeout(60000)

test.each(['before', 'after'] as const)('documents retry risk when order write fails %s commit, with two SKUs and a quiz', async (failure) => {
  const mongo = await MongoMemoryServer.create()
  const client = await MongoClient.connect(mongo.getUri())
  const db = client.db('order_persistence_risk')
  const real = new DatabaseService(client, db)
  jest.spyOn(databaseService, 'getCollection').mockImplementation(((name: string) => db.collection(name)) as typeof databaseService.getCollection)
  jest.spyOn(databaseService, 'fnbMenu', 'get').mockImplementation(() => real.fnbMenu)
  jest.spyOn(databaseService, 'fnbOrder', 'get').mockImplementation(() => real.fnbOrder)
  jest.spyOn(menuItems, 'assertMenuItemIsOrderable').mockResolvedValue(undefined as never)
  jest.spyOn(orders, 'initialize').mockResolvedValue(undefined)
  jest.spyOn(orders, 'saveOrderHistory').mockResolvedValue({} as never)
  jest.spyOn(movements, 'logDeltas').mockResolvedValue(undefined as never)
  jest.spyOn(console, 'log').mockImplementation(() => {})
  jest.spyOn(console, 'error').mockImplementation(() => {})
  const actualSave = orders.upsertFnbOrder.bind(orders)
  let first = true
  jest.spyOn(orders, 'upsertFnbOrder').mockImplementation(async (...args) => {
    if (first) {
      first = false
      if (failure === 'after') await actualSave(...args)
      throw new Error('injected uncertain save')
    }
    return actualSave(...args)
  })
  try {
    const ids = [new ObjectId(), new ObjectId()], schedule = new ObjectId()
    await db.collection('room_schedules').insertOne({ _id: schedule, status: 'in use' })
    await db.collection('fnb_menu_item').insertMany(ids.map((_id) => ({ _id, name: 'A', category: 'drink', isActive: true, inventory: { quantity: 10 } })))
    const req: any = { body: { roomScheduleId: schedule.toString(), items: ids.map(id => ({ itemId: id.toString(), quantity: 1 })) } }
    const res: any = { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() }, next = jest.fn()
    await completeOrder(req, res, next)
    expect(next).toHaveBeenCalledWith(expect.objectContaining({ message: 'injected uncertain save' }))
    await fulfillQuizStock(db, schedule, [{ menuItemId: ids[0].toString(), name: 'A', quantity: 1 }], new ObjectId().toString())
    await completeOrder(req, res, next)
    const stocks = await Promise.all(ids.map(id => db.collection('fnb_menu_item').findOne({ _id: id })))
    expect(stocks.map(item => item?.inventory.quantity)).toEqual([7, 8])
    const order = await real.fnbOrder.findOne({ roomScheduleId: schedule })
    expect(order?.order.lines).toHaveLength(2)
    expect(order?.order.lines.map(line => line.quantity)).toEqual([failure === 'before' ? 1 : 2, failure === 'before' ? 1 : 2])
  } finally { jest.restoreAllMocks(); await client.close(); await mongo.stop() }
})
