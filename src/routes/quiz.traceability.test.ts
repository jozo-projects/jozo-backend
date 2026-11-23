import express from 'express'
import request from 'supertest'
import { MongoMemoryServer } from 'mongodb-memory-server'
import { MongoClient, ObjectId } from 'mongodb'
import { createQuizRouter } from './quiz.routes'

jest.setTimeout(60000)
test('concurrent staff claims retain the first confirmer and timestamp across retry and results', async () => {
  const mongo = await MongoMemoryServer.create()
  const client = await MongoClient.connect(mongo.getUri())
  try {
    const db = client.db('quiz_trace'), id = new ObjectId(), room = new ObjectId(), product = new ObjectId()
    const actors = [new ObjectId().toString(), new ObjectId().toString()]
    await db.collection('room_schedules').insertOne({ _id: id, roomId: room, status: 'in use' })
    await db.collection('quiz_attempts').insertOne({ _id: id, roomId: room, status: 'finished', answers: [], reward: { items: [{ menuItemId: product.toString(), name: 'Tea', quantity: 1 }] }, campaign: { title: 'Quiz', questions: [], questionCount: 1 } })
    const auth: any = (req: any, _res: any, next: any) => { const actor = req.get('x-test-staff'); if (actor) req.decoded_authorization = { user_id: actor }; next() }
    const app = express().use(express.json()).use('/quiz', createQuizRouter(db, auth, auth, async () => true))
    expect((await request(app).post(`/quiz/results/${id}/claim`)).status).toBe(401)
    const responses = await Promise.all(actors.map(actor => request(app).post(`/quiz/results/${id}/claim`).set('x-test-staff', actor)))
    expect(responses.map(r => r.status)).toEqual([200, 200])
    const gift = (await db.collection('room_schedules').findOne({ _id: id }))!.quizGift
    expect(actors).toContain(gift.confirmedBy)
    expect(gift.confirmedAt).toBeInstanceOf(Date)
    await request(app).post(`/quiz/results/${id}/claim`).set('x-test-staff', actors.find(a => a !== gift.confirmedBy)!).expect(200)
    expect((await db.collection('room_schedules').findOne({ _id: id }))!.quizGift).toEqual(gift)
    const list = await request(app).get('/quiz/results').set('x-test-staff', actors[0]).expect(200)
    expect(list.body.attempts[0]).toMatchObject({ confirmedBy: gift.confirmedBy, confirmedAt: gift.confirmedAt.toISOString() })
  } finally { await client.close(); await mongo.stop() }
})
