import express from 'express'
import request from 'supertest'
import { MongoMemoryServer } from 'mongodb-memory-server'
import { MongoClient, ObjectId } from 'mongodb'
import { DatabaseService } from '~/services/database.service'
import { createQuizRouter } from './quiz.routes'

jest.setTimeout(60000)
test('real claim and admin recovery resume after partial writes on standalone Mongo', async () => {
  const mongo = await MongoMemoryServer.create()
  const client = await MongoClient.connect(mongo.getUri())
  const db = client.db('quiz_route_recovery')
  try {
    const id = new ObjectId(), room = new ObjectId(), a = new ObjectId(), b = new ObjectId(), actor = new ObjectId().toString()
    await db.collection('room_schedules').insertOne({ _id: id, roomId: room, status: 'in use' })
    await db.collection('fnb_menu_item').insertMany([{ _id: a, inventory: { quantity: 4 } }, { _id: b, inventory: { quantity: 3 } }])
    const items = [{ menuItemId: a.toString(), name: 'A', quantity: 2 }, { menuItemId: b.toString(), name: 'B', quantity: 1 }]
    await db.collection('quiz_attempts').insertOne({ _id: id, roomId: room, status: 'finished', campaign: { questions: [], rewardTiers: [] }, answers: [], reward: { items } })
    const store = new DatabaseService(client, db).quizStore
    let fail = true
    const injected = { collection(name: string) {
      const collection = store.collection<any>(name)
      if (name !== 'fnb_sales_movements') return collection
      return new Proxy(collection, { get(target, prop) {
        if (prop === 'updateOne') return (...args: any[]) => {
          if (fail) { fail = false; throw new Error('injected write failure') }
          return (target.updateOne as any)(...args)
        }
        const value = Reflect.get(target, prop); return typeof value === 'function' ? value.bind(target) : value
      } })
    } } as typeof store
    const auth: any = (req: any, _res: any, next: any) => { req.decoded_authorization = { user_id: actor }; next() }
    const app = express().use(express.json()).use('/quiz', createQuizRouter(injected, auth, auth, async () => true, undefined, true))
    const claim = `/quiz/results/${id}/claim`, recovery = `/quiz/results/${id}/stock-recovery`
    expect((await request(app).post(claim)).status).toBe(503)
    expect((await request(app).get(`/quiz/results/${id}`)).body.attempt.delivered).toBe(false)
    expect((await db.collection('fnb_menu_item').findOne({ _id: a }))!.inventory.quantity).toBe(2)
    const token = (await request(app).get(recovery)).body.claim.token
    const denied: any = (_req: any, res: any) => res.sendStatus(403)
    const disabled = express().use(express.json()).use('/quiz', createQuizRouter(injected, denied, auth, async () => true))
    expect((await request(disabled).get(recovery)).status).toBe(403)
    expect((await request(disabled).post(recovery).send({ token })).status).toBe(403)
    const recoveryOnly = express().use(express.json()).use('/quiz', createQuizRouter(injected, auth, auth, async () => true))
    expect((await request(recoveryOnly).post(claim)).status).toBe(503)
    fail = true
    const failed = await request(recoveryOnly).post(recovery).send({ token })
    expect(failed.status).toBe(503)
    expect(failed.body.message).toMatch(/khôi phục/)
    expect((await request(recoveryOnly).post(recovery).send({ token })).body.recovered).toBe(true)
    expect((await request(recoveryOnly).post(recovery).send({ token })).body.recovered).toBe(true)
    expect((await db.collection('fnb_menu_item').findOne({ _id: a }))!.inventory.quantity).toBe(4)
    expect((await db.collection('fnb_menu_item').findOne({ _id: b }))!.inventory.quantity).toBe(3)
    expect((await db.collection('fnb_sales_movements').find({ sourceId: id }).toArray()).map(x => x.delta).sort()).toEqual([-2, 2])
    const results = await Promise.all(Array.from({ length: 5 }, () => request(app).post(claim)))
    expect(results.map(r => r.status)).toEqual([200, 200, 200, 200, 200])
    expect((await request(app).post(recovery).send({ token })).status).toBe(409)
    expect((await db.collection('fnb_menu_item').findOne({ _id: a }))!.inventory.quantity).toBe(2)
    expect((await db.collection('fnb_menu_item').findOne({ _id: b }))!.inventory.quantity).toBe(2)
    expect((await request(app).get(`/quiz/results/${id}`)).body.attempt.delivered).toBe(true)
  } finally { await client.close(); await mongo.stop() }
})
