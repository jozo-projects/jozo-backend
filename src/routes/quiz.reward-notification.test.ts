import express from 'express'
import request from 'supertest'
import { MongoMemoryServer } from 'mongodb-memory-server'
import { MongoClient, ObjectId } from 'mongodb'
import { createQuizRouter } from './quiz.routes'

jest.setTimeout(30000)
test('notifies once after persisted reward finalization, including lazy expiry, but not for no reward', async () => {
  const server = await MongoMemoryServer.create()
  const client = await MongoClient.connect(server.getUri())
  try {
    const db = client.db('quiz_notification'), room = new ObjectId()
    const won = new ObjectId(), lost = new ObjectId()
    const campaign = { title: 'Quiz', questionCount: 2, questions: [{ text: 'Q', options: ['A','B'], correctIndex: 1 }, { text: 'Q2', options: ['A','B'], correctIndex: 1 }], rewardTiers: [{ minScore: 1, items: [{ name: 'Tea', quantity: 1 }] }] }
    await db.collection('quiz_attempts').insertMany([won, lost].map((_id, i) => ({ _id, roomId: room, campaign, startedAt: new Date(), deadline: new Date(0), status: 'playing', answers: [{ optionIndex: i ? 0 : 1 }], version: 0 })))
    const notify = jest.fn(async (event) => { expect((await db.collection('quiz_attempts').findOne({ _id: new ObjectId(event.scheduleId) }))?.status).toBe('finished') })
    const pass: any = (_req: any, _res: any, next: any) => next()
    const app = express().use('/quiz', (createQuizRouter as any)(db, pass, pass, async () => true, notify))
    await Promise.all(Array.from({ length: 4 }, () => request(app).get(`/quiz/results/${won}`)))
    await request(app).get(`/quiz/results/${lost}`)
    await request(app).get(`/quiz/results/${won}`)
    expect(notify).toHaveBeenCalledTimes(1)
    expect(notify).toHaveBeenCalledWith({ scheduleId: won.toString(), roomId: room.toString() })
    const normal = new ObjectId()
    await db.collection('rooms').insertOne({ _id: room, roomId: 1 })
    await db.collection('room_schedules').insertOne({ _id: normal, roomId: room, status: 'in use', startTime: new Date(Date.now() - 1000), endTime: new Date(Date.now() + 60000) })
    await db.collection('quiz_attempts').insertOne({ _id: normal, roomId: room, campaign, startedAt: new Date(), deadline: new Date(Date.now() + 60000), status: 'playing', answers: [{ optionIndex: 1 }], version: 0 })
    const answerApp = express().use(express.json()).use('/quiz', (createQuizRouter as any)(db, pass, pass, async () => true, notify))
    const answer = await request(answerApp).post('/quiz/rooms/1/answer').send({ questionIndex: 1, optionIndex: 1 })
    expect(answer.status).toBe(200)
    expect(answer.body.attempt.status).toBe('finished')
    expect(notify).toHaveBeenCalledTimes(2)
    expect(notify).toHaveBeenLastCalledWith({ scheduleId: normal.toString(), roomId: room.toString() })
  } finally { await client.close(); await server.stop() }
})
