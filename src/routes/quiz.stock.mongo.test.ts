import express from 'express'
import request from 'supertest'
import { MongoMemoryServer } from 'mongodb-memory-server'
import { MongoClient, ObjectId } from 'mongodb'
import { createQuizRouter } from './quiz.routes'

jest.setTimeout(60000)
test('experimental claim endpoint hides incomplete claim and resumes after restock', async () => {
  const mongo = await MongoMemoryServer.create()
  const client = await MongoClient.connect(mongo.getUri())
  const db = client.db('quiz_stock_route_isolated')
  try {
    const id = new ObjectId(), room = new ObjectId(), item = new ObjectId(), actor = new ObjectId().toString()
    await db.collection('room_schedules').insertOne({ _id: id, status: 'in use', roomId: room })
    await db.collection('fnb_menu_item').insertOne({ _id: item, inventory: { quantity: 0 } })
    await db.collection('quiz_attempts').insertOne({ _id: id, roomId: room, status: 'finished', campaign: { questions: [], rewardTiers: [] }, answers: [], reward: { items: [{ menuItemId: item.toString(), name: 'Tea', quantity: 1 }] } })
    const auth: any = (req: any, _res: any, next: any) => { req.decoded_authorization = { user_id: actor }; next() }
    const app = express().use(express.json()).use('/quiz', createQuizRouter(db, auth, auth, async () => true, undefined, true))
    const path = `/quiz/results/${id}/claim`
    expect((await request(app).post(path)).status).toBe(409)
    const before = await request(app).get(`/quiz/results/${id}`)
    expect(before.body.attempt.delivered).toBe(false)
    expect((await db.collection('room_schedules').findOne({ _id: id }))?.quizGift).toBeUndefined()
    await db.collection('fnb_menu_item').updateOne({ _id: item }, { $set: { 'inventory.quantity': 2 } })
    const results = await Promise.all(Array.from({ length: 5 }, () => request(app).post(path)))
    expect(results.map(r => r.status)).toEqual([200, 200, 200, 200, 200])
    expect((await request(app).get(`/quiz/results/${id}`)).body.attempt.delivered).toBe(true)
    expect((await db.collection('fnb_menu_item').findOne({ _id: item }))?.inventory.quantity).toBe(1)
    expect(await db.collection('fnb_sales_movements').countDocuments({ source: 'quiz' })).toBe(1)
  } finally { await client.close(); await mongo.stop() }
})
