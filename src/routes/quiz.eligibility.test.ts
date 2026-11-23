import express from 'express'
import request from 'supertest'
import { MongoMemoryServer } from 'mongodb-memory-server'
import { MongoClient, ObjectId } from 'mongodb'
import { createQuizRouter } from './quiz.routes'

jest.setTimeout(30000)
test('requires gift permission for a new attempt but preserves one already started', async () => {
  const server = await MongoMemoryServer.create()
  const client = await MongoClient.connect(server.getUri())
  try {
    const db = client.db('eligibility'), room = new ObjectId(), id = new ObjectId(), now = Date.now()
    await db.collection('rooms').insertOne({ _id: room, roomId: 1 })
    const campaign = { title: 'Quiz', description: '', iconUrl: 'https://example.com/a.gif', enabled: true, startsAt: new Date(now - 10000).toISOString(), endsAt: new Date(now + 600000).toISOString(), questionCount: 1, durationSeconds: 60, revealSeconds: 0, questions: [{ text: 'Q', options: ['A', 'B'], correctIndex: 0 }], rewardTiers: [{ minScore: 1, items: [{ name: 'Tea', quantity: 1 }] }] }
    await db.collection('quiz_campaigns').insertOne({ _id: 'global' as any, campaign })
    const pass: any = (_req: any, _res: any, next: any) => next()
    const app = express().use(express.json()).use('/quiz', createQuizRouter(db, pass, pass, async () => true))
    expect((await request(app).get('/quiz/rooms/1/current')).body.available).toBe(false)
    await db.collection('room_schedules').insertOne({ _id: id, roomId: room, status: 'in use', giftEnabled: false, startTime: new Date(now - 10000), endTime: new Date(now + 60000) })
    expect((await request(app).get('/quiz/rooms/1/current')).body.available).toBe(false)
    expect((await request(app).post('/quiz/rooms/1/start')).status).toBe(409)
    await db.collection('room_schedules').updateOne({ _id: id }, { $set: { giftEnabled: true } })
    expect((await request(app).get('/quiz/rooms/1/current')).body.available).toBe(true)
    expect((await request(app).post('/quiz/rooms/1/start')).status).toBe(200)
    await db.collection('room_schedules').updateOne({ _id: id }, { $set: { giftEnabled: false } })
    expect((await request(app).get('/quiz/rooms/1/current')).body.attempt.status).toBe('playing')
    expect((await request(app).post('/quiz/rooms/1/start')).status).toBe(200)
    expect((await request(app).post('/quiz/rooms/1/answer').send({ questionIndex: 0, optionIndex: 0 })).status).toBe(200)
  } finally { await client.close(); await server.stop() }
})
