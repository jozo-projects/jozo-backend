import { MongoMemoryServer } from 'mongodb-memory-server'
import { MongoClient, ObjectId } from 'mongodb'
import databaseService from '~/services/database.service'
import menuItems from '~/services/fnbMenuItem.service'
import { fulfillQuizStock } from '~/services/quizStock'
import { updateVariantInventory } from './fnbMenuItem.controller'

jest.setTimeout(60000)

test('threshold update preserves a quiz deduction committed after its initial read', async () => {
  const mongo = await MongoMemoryServer.create()
  const client = await MongoClient.connect(mongo.getUri())
  const db = client.db('isolated_variant_threshold')
  jest.spyOn(databaseService, 'getCollection').mockImplementation(((name: string) => db.collection(name)) as typeof databaseService.getCollection)
  try {
    const id = new ObjectId(), schedule = new ObjectId()
    await db.collection('fnb_menu_item').insertOne({ _id: id, name: 'A', inventory: { quantity: 5, unit: 'box' } })
    await db.collection('room_schedules').insertOne({ _id: schedule, status: 'in use' })
    const original = menuItems.getMenuItemById.bind(menuItems)
    jest.spyOn(menuItems, 'getMenuItemById').mockImplementationOnce(async (itemId, session) => {
      const snapshot = await original(itemId, session)
      await fulfillQuizStock(db, schedule, [{ menuItemId: itemId, name: 'A', quantity: 1 }], 'tester')
      return snapshot
    })
    const res: any = { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() }
    const next = jest.fn()
    await updateVariantInventory({ params: { id: id.toString() }, body: { minStock: 2, maxStock: 8 } } as any, res, next)
    expect(next).not.toHaveBeenCalled()
    expect(res.status).toHaveBeenCalledWith(200)
    const item = await db.collection('fnb_menu_item').findOne({ _id: id })
    expect(item?.inventory).toMatchObject({ quantity: 4, unit: 'box', minStock: 2, maxStock: 8 })
    const gift = await db.collection('room_schedules').findOne({ _id: schedule })
    expect(item?.quizStockMarkers[gift!.quizGift.claimToken.toHexString()]).toBe(1)
    await menuItems.updateMenuItem(id.toString(), { name: 'B', quizStockMarkers: {}, [`quizStockMarkers.${gift!.quizGift.claimToken.toHexString()}`]: 'refunded' } as never)
    const after = await db.collection('fnb_menu_item').findOne({ _id: id })
    expect(after?.quizStockMarkers[gift!.quizGift.claimToken.toHexString()]).toBe(1)
    expect(after?.name).toBe('B')
    for (const initial of [undefined, null]) {
      const emptyId = new ObjectId()
      await db.collection('fnb_menu_item').insertOne({ _id: emptyId, name: 'Empty', ...(initial === null ? { inventory: null } : {}) })
      const updated = await menuItems.updateInventoryThresholds(emptyId.toString(), 2, 8)
      expect(updated?.inventory).toMatchObject({ quantity: 0, minStock: 2, maxStock: 8 })
    }
  } finally {
    jest.restoreAllMocks()
    await client.close()
    await mongo.stop()
  }
})
