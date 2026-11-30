import { MongoMemoryServer } from 'mongodb-memory-server'
import { MongoClient, ObjectId } from 'mongodb'
import databaseService, { DatabaseService } from './database.service'
import { applyFnbOrderInventoryDelta } from './fnbOrderInventory.service'

jest.setTimeout(60000)
test.each([false, true])('atomic sales and returns preserve stock for variant=%s', async (variant) => {
  const mongo = await MongoMemoryServer.create()
  const client = await MongoClient.connect(mongo.getUri())
  const db = client.db('isolated_stock_delta')
  const real = new DatabaseService(client, db)
  jest.spyOn(databaseService, 'fnbMenu', 'get').mockImplementation(() => real.fnbMenu)
  jest.spyOn(databaseService, 'getCollection').mockImplementation(((name: string) => db.collection(name)) as typeof databaseService.getCollection)
  try {
    const collection = variant ? db.collection('fnb_menu_item') : real.fnbMenu
    const id = new ObjectId()
    await collection.insertOne({ _id: id, name: 'A', inventory: { quantity: 5, unit: 'box' } } as never)
    const outcomes = await Promise.allSettled(Array.from({ length: 20 }, () => applyFnbOrderInventoryDelta(id.toString(), 1, variant, 'A')))
    expect(outcomes.filter(o => o.status === 'fulfilled')).toHaveLength(5)
    expect(outcomes.filter(o => o.status === 'rejected')).toHaveLength(15)
    await Promise.all(Array.from({ length: 4 }, () => applyFnbOrderInventoryDelta(id.toString(), -1, variant, 'A')))
    expect((await collection.findOne({ _id: id }))?.inventory).toMatchObject({ quantity: 4, unit: 'box' })
  } finally { jest.restoreAllMocks(); await client.close(); await mongo.stop() }
})

