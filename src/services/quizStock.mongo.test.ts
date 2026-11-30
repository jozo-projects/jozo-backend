import { MongoMemoryServer } from 'mongodb-memory-server'
import { MongoClient, ObjectId } from 'mongodb'
import { fulfillQuizStock } from './quizStock'
import databaseService, { DatabaseService } from './database.service'
import movements from './fnbSalesMovement.service'
import menuItems from './fnbMenuItem.service'
import shiftCounts from './fnbShiftCount.service'
import { getFnbBusinessDateRange } from '~/utils/fnbBusinessDate'

jest.setTimeout(60000)
test('standalone: interrupted claim resumes, concurrent duplicates deduct once, partial gift hidden, insufficient stock recoverable and systemSold counts movements', async () => {
  const mongo = await MongoMemoryServer.create()
  const client = await MongoClient.connect(mongo.getUri())
  const db = client.db('quiz_stock_isolated')
  const real = new DatabaseService(client, db)
  for (const key of ['fnbSalesMovements', 'bills', 'fnbOrder', 'coffeeSessionOrders', 'fnbShiftCounts', 'fnbShiftCountDayItems'] as const) jest.spyOn(databaseService, key, 'get').mockImplementation(() => real[key] as never)
  jest.spyOn(databaseService, 'getCollection').mockImplementation(((name: string) => db.collection(name)) as typeof databaseService.getCollection)
  try {
    const id = new ObjectId(), a = new ObjectId(), b = new ObjectId(), actor = new ObjectId().toString()
    await db.collection('room_schedules').insertOne({ _id: id, status: 'in use' })
    await db.collection('fnb_menu_item').insertMany([{ _id: a, inventory: { quantity: 5 } }, { _id: b, inventory: { quantity: 0 } }])
    const items = [{ menuItemId: a.toString(), name: 'A', quantity: 2 }, { menuItemId: b.toString(), name: 'B', quantity: 1 }]
    await expect(fulfillQuizStock(db, id, items, actor)).rejects.toThrow('INSUFFICIENT_STOCK')
    expect((await db.collection('fnb_menu_item').findOne({ _id: a }))?.inventory.quantity).toBe(5)
    expect(await db.collection('fnb_sales_movements').countDocuments({ source: 'quiz' })).toBe(0)
    await db.collection('fnb_menu_item').updateOne({ _id: b }, { $set: { 'inventory.quantity': 3 } })
    await expect(fulfillQuizStock(db, id, items, actor, async () => { throw new Error('crash') })).rejects.toThrow('crash')
    await db.collection('fnb_menu_item').updateOne({ _id: b }, { $set: { 'inventory.quantity': 0 } })
    expect((await db.collection('room_schedules').findOne({ _id: id }))?.quizGift).toBeUndefined()
    await expect(fulfillQuizStock(db, id, items, actor)).rejects.toThrow('INSUFFICIENT_STOCK')
    expect((await db.collection('fnb_menu_item').findOne({ _id: a }))?.inventory.quantity).toBe(3)
    expect((await db.collection('room_schedules').findOne({ _id: id }))?.quizGift).toBeUndefined()
    await db.collection('fnb_menu_item').updateOne({ _id: b }, { $set: { 'inventory.quantity': 3 } })
    await Promise.all(Array.from({ length: 10 }, () => fulfillQuizStock(db, id, items, actor)))
    await fulfillQuizStock(db, id, items, actor)
    expect((await db.collection('fnb_menu_item').findOne({ _id: a }))?.inventory.quantity).toBe(3)
    expect((await db.collection('fnb_menu_item').findOne({ _id: b }))?.inventory.quantity).toBe(2)
    expect(await db.collection('fnb_sales_movements').countDocuments({ source: 'quiz' })).toBe(2)
    expect((await db.collection('room_schedules').findOne({ _id: id }))?.quizGift.attemptId).toBe(id.toString())
    // Determine business date from the actual persisted timestamp, including the 03:00 VN cutoff.
    const createdAt: Date = (await db.collection('fnb_sales_movements').findOne({ source: 'quiz' }))!.createdAt
    const date = new Date(createdAt.getTime() + 4 * 3600000).toISOString().slice(0, 10)
    const range = getFnbBusinessDateRange(date)
    expect(createdAt >= range.from && createdAt < range.to).toBe(true)
    expect(await movements.aggregateSystemSoldByDate(date)).toMatchObject({ [a.toString()]: 2, [b.toString()]: 1 })
    expect(await movements.aggregateSystemSoldByStaffAndDate(actor, date)).toMatchObject({ [a.toString()]: 2, [b.toString()]: 1 })
    const report = await shiftCounts.getByDate(date, true)
    expect(report.items).toEqual(expect.arrayContaining([
      expect.objectContaining({ itemId: a.toString(), systemSold: 2 }),
      expect.objectContaining({ itemId: b.toString(), systemSold: 1 })
    ]))
  } finally { jest.restoreAllMocks(); await client.close(); await mongo.stop() }
})

test('standalone: quiz and competing atomic sale cannot both consume the last unit', async () => {
  const mongo = await MongoMemoryServer.create()
  const client = await MongoClient.connect(mongo.getUri())
  const db = client.db('quiz_stock_sale_race')
  jest.spyOn(databaseService, 'getCollection').mockImplementation(((name: string) => db.collection(name)) as typeof databaseService.getCollection)
  try {
    for (let i = 0; i < 20; i++) {
      const id = new ObjectId(), item = new ObjectId()
      await db.collection('room_schedules').insertOne({ _id: id, status: 'in use' })
      await db.collection('fnb_menu_item').insertOne({ _id: item, name: 'A', isActive: true, inventory: { quantity: 1 } })
      const outcomes = await Promise.allSettled([
        fulfillQuizStock(db, id, [{ menuItemId: item.toString(), name: 'A', quantity: 1 }], new ObjectId().toString()),
        menuItems.deductStock(item.toString(), 1)
      ])
      expect(outcomes.filter(o => o.status === 'fulfilled')).toHaveLength(1)
      expect((await db.collection('fnb_menu_item').findOne({ _id: item }))?.inventory.quantity).toBe(0)
    }
  } finally { jest.restoreAllMocks(); await client.close(); await mongo.stop() }
})
