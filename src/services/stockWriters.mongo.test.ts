import { MongoMemoryServer } from 'mongodb-memory-server'
import { MongoClient, ObjectId } from 'mongodb'
import databaseService, { DatabaseService } from './database.service'
import inventoryService from './inventory.service'
import giftService from './gift.service'

jest.mock('./room.service', () => ({ roomEventEmitter: { emit: jest.fn() } }))

jest.setTimeout(60000)

let mongo: MongoMemoryServer
let client: MongoClient
let real: DatabaseService

beforeAll(async () => {
  mongo = await MongoMemoryServer.create()
  client = await MongoClient.connect(mongo.getUri())
  real = new DatabaseService(client, client.db('isolated_stock_writers'))
  jest.spyOn(databaseService, 'fnbMenu', 'get').mockImplementation(() => real.fnbMenu)
  jest.spyOn(databaseService, 'getCollection').mockImplementation(((name: string) => client.db('isolated_stock_writers').collection(name)) as typeof databaseService.getCollection)
})

afterAll(async () => {
  jest.restoreAllMocks()
  await client?.close()
  await mongo?.stop()
})

test('concurrent stock additions do not overwrite each other and deductions cannot oversell', async () => {
  const id = new ObjectId()
  await real.fnbMenu.insertOne({ _id: id, inventory: { quantity: 0, unit: 'box' } } as never)
  await Promise.all(Array.from({ length: 20 }, () => inventoryService.updateStock(id.toString(), 1, 'add')))
  const outcomes = await Promise.allSettled(Array.from({ length: 30 }, () => inventoryService.updateStock(id.toString(), 1, 'subtract')))
  expect(outcomes.filter((o) => o.status === 'fulfilled')).toHaveLength(20)
  expect(outcomes.filter((o) => o.status === 'rejected')).toHaveLength(10)
  expect((await real.fnbMenu.findOne({ _id: id }))?.inventory).toMatchObject({ quantity: 0, unit: 'box' })
})

test.each(['fnb_menu', 'fnb_menu_item'] as const)('gift deduction shares an atomic guard for %s', async (source) => {
  const id = new ObjectId()
  const collection = source === 'fnb_menu' ? real.fnbMenu : client.db('isolated_stock_writers').collection('fnb_menu_item')
  await collection.insertOne({ _id: id, inventory: { quantity: 5, unit: 'box' } } as never)
  const item = { itemId: id, source, name: 'A', quantity: 1 }
  const adjust = (delta: number) => (giftService as any).ensureAndAdjustInventory([item], delta) as Promise<void>
  const outcomes = await Promise.allSettled(Array.from({ length: 20 }, () => adjust(-1)))
  expect(outcomes.filter((o) => o.status === 'fulfilled')).toHaveLength(5)
  expect(outcomes.filter((o) => o.status === 'rejected')).toHaveLength(15)
  await Promise.all(Array.from({ length: 4 }, () => adjust(1)))
  expect((await collection.findOne({ _id: id }))?.inventory).toMatchObject({ quantity: 4, unit: 'box' })
})

test('inventory and gift deductions contend safely for the same stock', async () => {
  const id = new ObjectId()
  await real.fnbMenu.insertOne({ _id: id, inventory: { quantity: 1 } } as never)
  const item = { itemId: id, source: 'fnb_menu', name: 'A', quantity: 1 }
  const results = await Promise.allSettled([
    inventoryService.updateStock(id.toString(), 1, 'subtract'),
    (giftService as any).ensureAndAdjustInventory([item], -1)
  ])
  expect(results.filter((o) => o.status === 'fulfilled')).toHaveLength(1)
  expect(results.filter((o) => o.status === 'rejected')).toHaveLength(1)
  expect((await real.fnbMenu.findOne({ _id: id }))?.inventory?.quantity).toBe(0)
})

test('missing item and missing inventory retain their error behavior', async () => {
  expect(await inventoryService.updateStock(new ObjectId().toString(), 1, 'add')).toBeNull()
  const id = new ObjectId()
  await real.fnbMenu.insertOne({ _id: id } as never)
  await expect(inventoryService.updateStock(id.toString(), 1, 'add')).rejects.toMatchObject({ message: 'Item has no inventory' })
})
