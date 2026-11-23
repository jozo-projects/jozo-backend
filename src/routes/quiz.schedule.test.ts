import express from 'express'
import request from 'supertest'
import { MongoMemoryServer } from 'mongodb-memory-server'
import { MongoClient, ObjectId } from 'mongodb'
import { createQuizRouter } from './quiz.routes'
import { pickCurrentRoomScheduleForClientFnb } from '~/utils/currentRoomSchedule'

jest.setTimeout(30000)

test('room quiz selects the same in-use schedule as F&B, including stale and overtime schedules', async () => {
  const server = await MongoMemoryServer.create()
  const client = await MongoClient.connect(server.getUri())
  try {
    const db = client.db('quiz_schedule_test'), room = new ObjectId()
    await db.collection('rooms').insertOne({ _id: room, roomId: 1 })
    const pass: any = (_req: any, _res: any, next: any) => next()
    const app = express().use(express.json()).use('/quiz', createQuizRouter(db, pass, pass, async () => true))
    const now = Date.now(), day = 86400000
    const make = (start: number, end: number, status = 'in use') => ({ _id: new ObjectId(), roomId: room, status, startTime: new Date(now + start), endTime: new Date(now + end) })
    const scenarios = [
      [make(-day, day), ...Array.from({ length: 18 }, (_, i) => make(-(i + 10) * day, -(i + 9) * day))],
      [make(-2 * day, day), make(-day, day), make(-1000, -500)],
      [make(-20 * day, -19 * day), make(-10 * day, -9 * day), make(day, 2 * day, 'booked')]
    ]
    for (const [index, candidates] of scenarios.entries()) {
      await db.collection('room_schedules').deleteMany({})
      await db.collection('quiz_attempts').deleteMany({})
      await db.collection('room_schedules').insertMany(candidates)
      const expected = pickCurrentRoomScheduleForClientFnb(candidates, new Date(now))!
      expect(expected._id).toEqual(candidates[index === 0 ? 0 : 1]._id)
      await db.collection('quiz_attempts').insertOne({ _id: expected._id, campaign: { title: 'Existing', questions: [], durationSeconds: 30, revealSeconds: 0 }, answers: [], status: 'finished', score: 0 })
      const current = await request(app).get('/quiz/rooms/1/current')
      expect(current.status).toBe(200)
      expect(current.body.attempt.scheduleId).toBe(expected._id.toString())
      const start = await request(app).post('/quiz/rooms/1/start')
      expect(start.status).toBe(200)
      expect(start.body.attempt.scheduleId).toBe(expected._id.toString())
      const answer = await request(app).post('/quiz/rooms/1/answer').send({ questionIndex: 0, optionIndex: 0 })
      expect(answer.status).toBe(409)
      expect(answer.body.attempt.scheduleId).toBe(expected._id.toString())
    }
    await db.collection('room_schedules').deleteMany({})
    await db.collection('room_schedules').insertOne(make(-day, day, 'booked'))
    expect((await request(app).get('/quiz/rooms/1/current')).body).toEqual({ available: false, campaign: null, attempt: null })
    const start = await request(app).post('/quiz/rooms/1/start')
    expect(start.status).toBe(409)
    expect(start.body.error).toBe('NO_ACTIVE_SESSION')
  } finally { await client.close(); await server.stop() }
})
