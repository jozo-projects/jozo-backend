import express from 'express'
import request from 'supertest'
import { MongoMemoryReplSet } from 'mongodb-memory-server'
import { MongoClient, ObjectId } from 'mongodb'
import { createQuizRouter } from './quiz.routes'

jest.setTimeout(60000)

test('saved bill cannot cause a new claim to be marked delivered', async () => {
  const mongo = await MongoMemoryReplSet.create({ replSet: { count: 1 } })
  const client = await MongoClient.connect(mongo.getUri())
  try {
    const db = client.db('quiz_saved_bill_boundary'), id = new ObjectId(), room = new ObjectId(), item = new ObjectId()
    await db.collection('room_schedules').insertOne({ _id: id, roomId: room, status: 'in use' })
    await db.collection('bills').insertOne({ scheduleId: id, items: [] })
    await db.collection('quiz_attempts').insertOne({ _id: id, roomId: room, status: 'finished', delivered: false, reward: { items: [{ menuItemId: item.toHexString(), name: 'Tea', quantity: 1 }] }, campaign: { questions: [], questionCount: 1 }, answers: [] })
    const pass: any = (req: any, _res: any, next: any) => { req.decoded_authorization = { user_id: '507f1f77bcf86cd799439012' }; next() }
    const app = express().use('/quiz', createQuizRouter(db, pass, pass, async () => true))
    const result = await request(app).post(`/quiz/results/${id}/claim`)
    expect(result.status).toBe(409)
    expect(result.body.error).toBe('BILL_ALREADY_SAVED')
    expect((await db.collection('room_schedules').findOne({ _id: id }))?.quizGift).toBeUndefined()
    expect((await db.collection('quiz_attempts').findOne({ _id: id }))?.delivered).toBe(false)
  } finally { await client.close(); await mongo.stop() }
})

test('existing durable snapshot allows repeated claim recovery without duplicating the gift', async () => {
  const mongo = await MongoMemoryReplSet.create({ replSet: { count: 1 } })
  const client = await MongoClient.connect(mongo.getUri())
  try {
    const db = client.db('quiz_claim_retry_boundary'), id = new ObjectId(), room = new ObjectId(), item = new ObjectId()
    const gift = { attemptId: id.toHexString(), items: [{ menuItemId: item.toHexString(), name: 'Tea', quantity: 1 }] }
    await db.collection('room_schedules').insertOne({ _id: id, roomId: room, status: 'in use', quizGift: gift })
    await db.collection('quiz_attempts').insertOne({ _id: id, roomId: room, status: 'finished', delivered: false, reward: { items: gift.items }, campaign: { questions: [], questionCount: 1 }, answers: [] })
    const pass: any = (req: any, _res: any, next: any) => { req.decoded_authorization = { user_id: '507f1f77bcf86cd799439012' }; next() }
    const app = express().use('/quiz', createQuizRouter(db, pass, pass, async () => true))
    for (let i = 0; i < 2; i++) {
      const result = await request(app).post(`/quiz/results/${id}/claim`)
      expect(result.status).toBe(200)
      expect(result.body.attempt.delivered).toBe(true)
    }
    expect((await db.collection('room_schedules').findOne({ _id: id }))?.quizGift).toEqual(gift)
    expect((await db.collection('quiz_attempts').findOne({ _id: id }))?.delivered).toBe(true)
  } finally { await client.close(); await mongo.stop() }
})

test('claim handles null gifts and reports distinct unavailable states', async () => {
  const mongo = await MongoMemoryReplSet.create({ replSet: { count: 1 } })
  const client = await MongoClient.connect(mongo.getUri())
  try {
    const db = client.db('quiz_claim_states'), room = new ObjectId(), item = new ObjectId()
    const pass: any = (req: any, _res: any, next: any) => { req.decoded_authorization = { user_id: '507f1f77bcf86cd799439012' }; next() }
    const app = express().use('/quiz', createQuizRouter(db, pass, pass, async () => true))
    for (const state of ['null', 'bill', 'ended', 'missing', 'conflict']) {
      const id = new ObjectId()
      await db.collection('quiz_attempts').insertOne({ _id: id, roomId: room, status: 'finished', delivered: false, reward: { items: [{ menuItemId: item.toHexString(), name: 'Tea', quantity: 1 }] }, campaign: { questions: [], questionCount: 1 }, answers: [] })
      if (state !== 'missing') await db.collection('room_schedules').insertOne({ _id: id, roomId: room, status: state === 'ended' ? 'finished' : 'in use', quizGift: state === 'conflict' ? { attemptId: new ObjectId().toString() } : null })
      if (state === 'bill') await db.collection('bills').insertOne({ scheduleId: id.toString() })
      const result = await request(app).post(`/quiz/results/${id}/claim`)
      if (state === 'null') {
        expect(result.status).toBe(200)
        expect((await db.collection('room_schedules').findOne({ _id: id }))?.quizGift.attemptId).toBe(id.toString())
      } else {
        expect(result.status).toBe(409)
        expect(result.body.error).toBe(({ bill: 'BILL_ALREADY_SAVED', ended: 'ROOM_ENDED', missing: 'SCHEDULE_NOT_FOUND', conflict: 'GIFT_CONFLICT' } as Record<string, string>)[state])
        expect(result.body.message).toEqual(expect.any(String))
        expect((await db.collection('quiz_attempts').findOne({ _id: id }))?.delivered).toBe(false)
      }
    }
  } finally { await client.close(); await mongo.stop() }
})
