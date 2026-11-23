import express from 'express'
import request from 'supertest'
import { MongoMemoryReplSet } from 'mongodb-memory-server'
import { MongoClient, ObjectId } from 'mongodb'
import { createQuizRouter } from './quiz.routes'
import { DatabaseService } from '~/services/database.service'

jest.setTimeout(60000)

test('new claims persist a single confirmed snapshot', async () => {
  const mongo = await MongoMemoryReplSet.create({ replSet: { count: 1 } })
  const client = await MongoClient.connect(mongo.getUri())
  try {
    const db = client.db('quiz_claim_closed'), room = new ObjectId(), schedule = new ObjectId(), item = new ObjectId()
    await db.collection('room_schedules').insertOne({ _id: schedule, roomId: room, status: 'in use' })
    await db.collection('quiz_attempts').insertOne({ _id: schedule, roomId: room, status: 'finished', delivered: false, reward: { items: [{ menuItemId: item.toHexString(), name: 'Tea', quantity: 1 }] }, campaign: { title: 'Quiz', questions: [], questionCount: 1 }, answers: [] })
    const pass: any = (req: any, _res: any, next: any) => { req.decoded_authorization = { user_id: '507f1f77bcf86cd799439012' }; next() }
    const app = express().use(express.json()).use('/quiz', createQuizRouter(new DatabaseService(client, db).quizStore, pass, pass, async () => true))
    const results = await Promise.all(Array.from({ length: 5 }, () => request(app).post(`/quiz/results/${schedule}/claim`)))
    expect(results.every(r => r.status === 200)).toBe(true)
    expect((await db.collection('room_schedules').findOne({ _id: schedule }))?.quizGift).toMatchObject({ attemptId: schedule.toHexString(), confirmedBy: '507f1f77bcf86cd799439012', confirmedAt: expect.any(Date) })
    expect((await db.collection('quiz_attempts').findOne({ _id: schedule }))?.delivered).toBe(true)
  } finally { await client.close(); await mongo.stop() }
})

test('concurrent claims persist one gift snapshot and a delivered attempt', async () => {
  const mongo = await MongoMemoryReplSet.create({ replSet: { count: 1 } })
  const client = await MongoClient.connect(mongo.getUri())
  try {
    const db = client.db('quiz_claim_success'), room = new ObjectId(), schedule = new ObjectId(), item = new ObjectId()
    await db.collection('room_schedules').insertOne({ _id: schedule, roomId: room, status: 'in use' })
    await db.collection('quiz_attempts').insertOne({ _id: schedule, roomId: room, status: 'finished', delivered: false, score: 1, reward: { minScore: 1, items: [{ menuItemId: item.toHexString(), name: 'Tea', quantity: 2 }] }, campaign: { title: 'Quiz', questions: [], questionCount: 1 }, answers: [] })
    const pass: any = (req: any, _res: any, next: any) => { req.decoded_authorization = { user_id: '507f1f77bcf86cd799439012' }; next() }
    const app = express().use(express.json()).use('/quiz', createQuizRouter(db, pass, pass, async () => true))
    const results = await Promise.all(Array.from({ length: 5 }, () => request(app).post(`/quiz/results/${schedule}/claim`)))
    expect(results.every(r => r.status === 200)).toBe(true)
    expect((await db.collection('room_schedules').findOne({ _id: schedule }))?.quizGift).toEqual({ attemptId: schedule.toHexString(), items: [{ menuItemId: item.toHexString(), name: 'Tea', quantity: 2 }], confirmedBy: '507f1f77bcf86cd799439012', confirmedAt: expect.any(Date) })
    expect((await db.collection('quiz_attempts').findOne({ _id: schedule }))?.delivered).toBe(true)
  } finally { await client.close(); await mongo.stop() }
})

test('campaign resolves selected catalog item and rejects missing items', async () => {
  const mongo = await MongoMemoryReplSet.create({ replSet: { count: 1 } })
  const client = await MongoClient.connect(mongo.getUri())
  try {
    const db = client.db('quiz_catalog'), item = new ObjectId()
    await db.collection('fnb_menu_item').insertOne({ _id: item, name: 'Tea', isActive: true })
    const pass: any = (_req: any, _res: any, next: any) => next()
    const app = express().use(express.json()).use('/quiz', createQuizRouter(db, pass, pass, async () => true))
    const campaign = { title: 'Quiz', description: '', iconUrl: 'https://example.com/icon', enabled: true, startsAt: new Date(Date.now()-1000).toISOString(), endsAt: new Date(Date.now()+60000).toISOString(), questionCount: 1, durationSeconds: 30, revealSeconds: 0, questions: [{ text: 'Q', options: ['A', 'B'], correctIndex: 0 }], rewardTiers: [{ minScore: 1, items: [{ menuItemId: item.toHexString(), quantity: 2 }] }] }
    const saved = await request(app).put('/quiz/campaign').send(campaign)
    expect(saved.status).toBe(200)
    expect(saved.body.campaign.rewardTiers[0].items).toEqual([{ menuItemId: item.toHexString(), name: 'Tea', quantity: 2 }])
    const stale = await request(app).put('/quiz/campaign').send({ ...campaign, rewardTiers: [{ minScore: 1, items: [{ menuItemId: new ObjectId().toHexString(), quantity: 1 }] }] })
    expect(stale.status).toBe(409)
    expect(stale.body.error).toBe('REWARD_ITEM_UNAVAILABLE')
  } finally { await client.close(); await mongo.stop() }
})

test('claim without an active room session bill cannot mark a reward delivered', async () => {
  const mongo = await MongoMemoryReplSet.create({ replSet: { count: 1 } })
  const client = await MongoClient.connect(mongo.getUri())
  try {
    const db = client.db('quiz_claim_missing_bill'), room = new ObjectId(), schedule = new ObjectId()
    await db.collection('rooms').insertOne({ _id: room, roomId: 1 })
    await db.collection('room_schedules').insertOne({ _id: schedule, roomId: room, status: 'in use' })
    await db.collection('quiz_attempts').insertOne({ _id: schedule, roomId: room, status: 'finished', delivered: false, score: 1, reward: { minScore: 1, items: [{ name: 'Tea', quantity: 1 }] }, campaign: { title: 'Quiz', questions: [], questionCount: 1 }, answers: [] })
    const pass: any = (req: any, _res: any, next: any) => { req.decoded_authorization = { user_id: '507f1f77bcf86cd799439012' }; next() }
    const app = express().use(express.json()).use('/quiz', createQuizRouter(db, pass, pass, async () => true))
    const result = await request(app).post(`/quiz/results/${schedule}/claim`)
    expect(result.status).toBe(409)
    expect((await db.collection('quiz_attempts').findOne({ _id: schedule }))?.delivered).toBe(false)
    expect(await db.collection('bills').countDocuments()).toBe(0)
  } finally { await client.close(); await mongo.stop() }
})
