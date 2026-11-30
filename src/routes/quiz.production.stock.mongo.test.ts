import express from 'express'
import request from 'supertest'
import jwt from 'jsonwebtoken'
import { MongoMemoryServer } from 'mongodb-memory-server'
import { MongoClient, ObjectId } from 'mongodb'
import { TokenType } from '~/constants/enum'
import { DatabaseService } from '~/services/database.service'
import { spawn } from 'child_process'

let productionStore: any
let deviceStore: any
jest.mock('~/services/database.service', () => ({ __esModule: true, default: { get quizStore() { return productionStore }, get roomDeviceAuthorizationStore() { return deviceStore } }, DatabaseService: jest.requireActual('~/services/database.service').DatabaseService }))
jest.mock('~/services/users.services', () => ({ usersServices: { getUserById: async (id: string) => ({ role: id === 'aaaaaaaaaaaaaaaaaaaaaaaa' ? 'admin' : 'staff' }) } }))
jest.mock('~/services/authSession.service', () => ({ isAuthSessionActive: async () => false }))

jest.setTimeout(60000)
test('production router, allowlisted adapter and admin recovery on isolated Mongo', async () => {
  const mongo = await MongoMemoryServer.create()
  const client = await MongoClient.connect(mongo.getUri())
  const db = client.db('production_quiz_synthetic')
  const oldKey = process.env.JWT_SECRET, oldSession = process.env.AUTH_REQUIRE_SESSION
  process.env.JWT_SECRET = 'synthetic-test-key'; delete process.env.AUTH_REQUIRE_SESSION
  try {
    const database = new DatabaseService(client, db)
    const store = database.quizStore
    deviceStore = database.roomDeviceAuthorizationStore
    expect(() => store.collection('users')).toThrow('PROTECTED_COLLECTION')
    let fail = false
    productionStore = { collection(name: string) {
      const collection = store.collection<any>(name)
      if (name !== 'fnb_sales_movements') return collection
      return new Proxy(collection, { get(target, prop) {
        if (prop === 'updateOne') return (...args: any[]) => {
          if (fail) { fail = false; throw new Error('synthetic failure') }
          return (target.updateOne as any)(...args)
        }
        const value = Reflect.get(target, prop); return typeof value === 'function' ? value.bind(target) : value
      } })
    } }
    const quiz = require('./quiz.production').default
    const app = express().use(express.json()).use('/quiz', quiz).use((err: any, _req: any, res: any, _next: any) => res.status(err.status || 500).json({ error: 'AUTH_ERROR' }))
    const token = (user_id: string) => `Bearer ${jwt.sign({ user_id, token_type: TokenType.AccessToken }, process.env.JWT_SECRET!, { expiresIn: 60 })}`
    const admin = token('aaaaaaaaaaaaaaaaaaaaaaaa'), staff = token('bbbbbbbbbbbbbbbbbbbbbbbb')
    const id = new ObjectId(), room = new ObjectId(), item = new ObjectId()
    await db.collection('room_schedules').insertOne({ _id: id, roomId: room, status: 'in use' })
    await db.collection('fnb_menu_item').insertOne({ _id: item, inventory: { quantity: 0 } })
    await db.collection('quiz_attempts').insertOne({ _id: id, roomId: room, status: 'finished', campaign: { questions: [], rewardTiers: [] }, answers: [], reward: { items: [{ menuItemId: item.toString(), name: 'Tea', quantity: 1 }] } })
    const claim = `/quiz/results/${id}/claim`, recovery = `/quiz/results/${id}/stock-recovery`
    // Exercise the real production router and real Mongo atomic claim failure paths.
    for (const [state, expected] of [['missing', 'SCHEDULE_NOT_FOUND'], ['ended', 'ROOM_ENDED'], ['gift', 'GIFT_CONFLICT']] as const) {
      const other = new ObjectId()
      await db.collection('quiz_attempts').insertOne({ _id: other, roomId: room, status: 'finished', campaign: { questions: [], rewardTiers: [] }, answers: [], reward: { items: [{ menuItemId: item.toString(), name: 'Tea', quantity: 1 }] } })
      if (state !== 'missing') await db.collection('room_schedules').insertOne({ _id: other, roomId: room, status: state === 'ended' ? 'ended' : 'in use', ...(state === 'gift' ? { quizGift: { attemptId: 'another-attempt' } } : {}) })
      const response = await request(app).post(`/quiz/results/${other}/claim`).set('Authorization', staff)
      expect({ status: response.status, error: response.body.error }).toEqual({ status: 409, error: expected })
      expect(await db.collection('fnb_sales_movements').countDocuments({ sourceId: other })).toBe(0)
    }
    expect((await db.collection('fnb_menu_item').findOne({ _id: item }))!.inventory.quantity).toBe(0)
    const shortage = await request(app).post(claim).set('Authorization', staff)
    expect(shortage.status).toBe(409); expect(shortage.body.error).toBe('STOCK_INSUFFICIENT'); expect(shortage.body.message).toMatch(/tồn kho/i)
    await db.collection('fnb_menu_item').updateOne({ _id: item }, { $set: { 'inventory.quantity': 2 } })
    fail = true
    const partial = await request(app).post(claim).set('Authorization', staff)
    expect(partial.status).toBe(503); expect(partial.body.error).toBe('STOCK_CLAIM_INCOMPLETE'); expect(partial.body.message).toMatch(/xác nhận lại/)
    expect((await db.collection('fnb_menu_item').findOne({ _id: item }))!.inventory.quantity).toBe(1)
    expect((await request(app).get(recovery).set('Authorization', staff)).status).toBe(403)
    const observed = await request(app).get(recovery).set('Authorization', admin)
    expect(observed.status).toBe(200); expect(observed.body.claim.token).toMatch(/^[a-f\d]{24}$/)
    const recoveryToken = observed.body.claim.token
    const server = app.listen(0, '127.0.0.1')
    try {
      await new Promise<void>(resolve => server.once('listening', resolve))
      const port = (server.address() as import('net').AddressInfo).port
      const child = spawn(process.execPath, ['scripts/quiz-stock-recovery.cjs', `http://127.0.0.1:${port}/quiz`, id.toString()], { env: { ...process.env, QUIZ_ADMIN_TOKEN: admin.slice(7) }, stdio: 'pipe' })
      let output = ''
      child.stdout.on('data', chunk => { output += chunk.toString() })
      child.stderr.on('data', chunk => { output += chunk.toString() })
      child.stdin.end(`${id}\n`)
      const code = await new Promise<number | null>(resolve => child.once('close', resolve))
      expect({ code, output }).toEqual(expect.objectContaining({ code: 0, output: expect.stringContaining('Đã khôi phục') }))
      expect(output).not.toContain(recoveryToken)
    } finally { await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())) }
    expect((await request(app).post(recovery).set('Authorization', admin).send({ token: recoveryToken })).body.recovered).toBe(true)
    expect((await db.collection('fnb_menu_item').findOne({ _id: item }))!.inventory.quantity).toBe(2)
    const confirmed = await request(app).post(claim).set('Authorization', staff)
    expect(confirmed.status).toBe(200)
    expect((await request(app).post(claim).set('Authorization', staff)).status).toBe(200)
    expect((await db.collection('fnb_menu_item').findOne({ _id: item }))!.inventory.quantity).toBe(1)
    expect((await db.collection('fnb_sales_movements').find({ sourceId: id }).toArray()).map(x => x.delta).sort()).toEqual([-1, 1, 1])
    expect((await db.collection('room_schedules').findOne({ _id: id }))!.quizGift).toBeDefined()

    // Retry a partially deducted claim directly; the marker prevents double deduction.
    const retryId = new ObjectId()
    await db.collection('room_schedules').insertOne({ _id: retryId, roomId: room, status: 'in use' })
    await db.collection('quiz_attempts').insertOne({ _id: retryId, roomId: room, status: 'finished', campaign: { questions: [], rewardTiers: [] }, answers: [], reward: { items: [{ menuItemId: item.toString(), name: 'Tea', quantity: 1 }] } })
    fail = true
    const retryPath = `/quiz/results/${retryId}/claim`
    expect((await request(app).post(retryPath).set('Authorization', staff)).body.error).toBe('STOCK_CLAIM_INCOMPLETE')
    expect((await db.collection('fnb_menu_item').findOne({ _id: item }))!.inventory.quantity).toBe(0)
    expect((await request(app).post(retryPath).set('Authorization', staff)).status).toBe(200)
    expect((await request(app).post(retryPath).set('Authorization', staff)).status).toBe(200)
    expect((await db.collection('fnb_menu_item').findOne({ _id: item }))!.inventory.quantity).toBe(0)
    expect(await db.collection('fnb_sales_movements').countDocuments({ sourceId: retryId })).toBe(1)
  } finally {
    if (oldKey === undefined) delete process.env.JWT_SECRET; else process.env.JWT_SECRET = oldKey
    if (oldSession === undefined) delete process.env.AUTH_REQUIRE_SESSION; else process.env.AUTH_REQUIRE_SESSION = oldSession
    await client.close(); await mongo.stop()
  }
})
