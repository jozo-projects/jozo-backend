import { MongoMemoryServer } from 'mongodb-memory-server'
import { MongoClient, ObjectId } from 'mongodb'
import { compensateQuizStock, fulfillQuizStock } from './quizStock'
import databaseService, { DatabaseService } from './database.service'
import movements from './fnbSalesMovement.service'

jest.setTimeout(60000)
test('compensation fences paused worker, reverses systemSold and permits fresh claim', async () => {
  const mongo = await MongoMemoryServer.create()
  const client = await MongoClient.connect(mongo.getUri())
  const db = client.db('quiz_compensation_isolated')
  const real = new DatabaseService(client, db)
  jest.spyOn(databaseService, 'fnbSalesMovements', 'get').mockImplementation(() => real.fnbSalesMovements as never)
  try {
    const id = new ObjectId(), a = new ObjectId(), b = new ObjectId(), actor = new ObjectId().toString()
    await db.collection('room_schedules').insertOne({ _id: id, status: 'in use' })
    await db.collection('fnb_menu_item').insertMany([{ _id: a, inventory: { quantity: 5 } }, { _id: b, inventory: { quantity: 3 } }])
    const items = [{ menuItemId: a.toString(), name: 'A', quantity: 2 }, { menuItemId: b.toString(), name: 'B', quantity: 1 }]
    let resume!: () => void, started!: () => void
    const paused = new Promise<void>(resolve => { resume = resolve })
    const reached = new Promise<void>(resolve => { started = resolve })
    const running = fulfillQuizStock(db, id, items, actor, async () => { started(); await paused })
    await reached
    const claim = (await db.collection('room_schedules').findOne({ _id: id }))!.quizStockClaim
    await compensateQuizStock(db, id, claim.token)
    await compensateQuizStock(db, id, claim.token)
    resume()
    await expect(running).rejects.toThrow('CLAIM_CONFLICT')
    expect((await db.collection('fnb_menu_item').findOne({ _id: a }))!.inventory.quantity).toBe(5)
    expect((await db.collection('fnb_menu_item').findOne({ _id: b }))!.inventory.quantity).toBe(3)
    expect(await db.collection('fnb_sales_movements').countDocuments({ source: 'quiz' })).toBe(2)
    const date = new Date(claim.createdAt.getTime() + 4 * 3600000).toISOString().slice(0, 10)
    expect((await movements.aggregateSystemSoldByDate(date))[a.toString()]).toBe(0)
    expect((await movements.aggregateSystemSoldByStaffAndDate(actor, date))[a.toString()]).toBe(0)
    await fulfillQuizStock(db, id, items, actor)
    await expect(compensateQuizStock(db, id, claim.token)).rejects.toThrow('CLAIM_CONFLICT')
    expect((await db.collection('fnb_menu_item').findOne({ _id: a }))!.inventory.quantity).toBe(3)
    expect((await movements.aggregateSystemSoldByDate(date))[a.toString()]).toBe(2)
  } finally { jest.restoreAllMocks(); await client.close(); await mongo.stop() }
})

test('compensation resumes after a movement write failure without double refund', async () => {
  const mongo = await MongoMemoryServer.create()
  const client = await MongoClient.connect(mongo.getUri())
  const db = client.db('quiz_compensation_failure')
  try {
    const id = new ObjectId(), item = new ObjectId(), actor = new ObjectId().toString()
    await db.collection('room_schedules').insertOne({ _id: id, status: 'in use' })
    await db.collection('fnb_menu_item').insertOne({ _id: item, inventory: { quantity: 2 } })
    const items = [{ menuItemId: item.toString(), name: 'A', quantity: 1 }]
    await expect(fulfillQuizStock(db, id, items, actor, async () => { throw new Error('interrupted') })).rejects.toThrow('interrupted')
    const token = (await db.collection('room_schedules').findOne({ _id: id }))!.quizStockClaim.token
    const broken = { collection(name: string) {
      const collection = db.collection<any>(name)
      if (name !== 'fnb_sales_movements') return collection
      return new Proxy(collection, { get(target, prop) {
        if (prop === 'updateOne') return async () => { throw new Error('write unavailable') }
        const value = Reflect.get(target, prop); return typeof value === 'function' ? value.bind(target) : value
      } })
    } } as Pick<typeof db, 'collection'>
    await expect(compensateQuizStock(broken, id, token)).rejects.toThrow('write unavailable')
    expect((await db.collection('fnb_menu_item').findOne({ _id: item }))!.inventory.quantity).toBe(2)
    await compensateQuizStock(db, id, token)
    await compensateQuizStock(db, id, token)
    expect((await db.collection('fnb_menu_item').findOne({ _id: item }))!.inventory.quantity).toBe(2)
    const docs = await db.collection('fnb_sales_movements').find({ sourceId: id }).toArray()
    expect(docs.map(d => d.delta).sort()).toEqual([-1, 1])
  } finally { await client.close(); await mongo.stop() }
})
