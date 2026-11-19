import express from 'express'
import request from 'supertest'
import { MongoClient, ObjectId } from 'mongodb'
import { MongoMemoryServer } from 'mongodb-memory-server'
import { createManualNotificationRouter } from './manualNotification.routes'
import { UserRole } from '~/constants/enum'
import { notificationEventEmitter } from '~/services/notification.service'

jest.mock('~/services/redis.service', () => ({ __esModule: true, default: {} }))

test('concurrent replay persists once, rejects conflicting content and recovers by owner', async () => {
  const server = await MongoMemoryServer.create(), client = await MongoClient.connect(server.getUri())
  try {
    const db = client.db('idempotency'), staff = new ObjectId(), key = '3cd7266c-695b-47b7-9c9f-2453683d2999'
    await db.collection('users').insertOne({ _id: staff, role: UserRole.Staff })
    const auth: any = (req: any, _res: any, next: any) => { req.decoded_authorization = { user_id: req.get('x-owner') || 'owner-a' }; next() }
    const push = jest.fn(async () => 'unavailable' as const)
    const app = express().use(express.json()).use('/notifications', createManualNotificationRouter(db, auth, undefined, push))
    const payload = { requestId: key, userIds: [staff.toString()], title: 'Hi', body: 'Message' }
    const send = () => request(app).post('/notifications/manual').send(payload)
    await Promise.all([send(), send()])
    const status = await request(app).get(`/notifications/manual/${key}`).expect(200)
    expect(status.body.results[0].status).toBe('created')
    expect(await db.collection('notifications').countDocuments()).toBe(1)
    expect(push).toHaveBeenCalledTimes(1)
    await request(app).post('/notifications/manual').send({ ...payload, body: 'Different' }).expect(409)
    await request(app).get(`/notifications/manual/${key}`).set('x-owner', 'owner-b').expect(404)
  } finally { await client.close(); await server.stop() }
}, 30000)

test('uncertain insertion retains pending and never duplicates after recovery', async () => {
  const server = await MongoMemoryServer.create(), client = await MongoClient.connect(server.getUri())
  try {
    const db = client.db('partial'), ids = [new ObjectId(), new ObjectId()].sort((a, b) => a.toString().localeCompare(b.toString()))
    await db.collection('users').insertMany(ids.map(_id => ({ _id, role: UserRole.Staff })))
    let writes = 0
    const store: any = { collection(name: string) {
      const collection: any = db.collection(name)
      if (name !== 'notifications') return collection
      const insert = collection.insertOne.bind(collection)
      collection.insertOne = async (...args: any[]) => { const result = await insert(...args); if (++writes === 2) throw new Error('lost acknowledgement'); return result }
      return collection
    } }
    const auth: any = (req: any, _res: any, next: any) => { req.decoded_authorization = { user_id: 'owner' }; next() }
    const push = jest.fn(async () => 'unavailable' as const)
    const app = express().use(express.json()).use('/notifications', createManualNotificationRouter(store, auth, undefined, push))
    const payload = { requestId: '3cd7266c-695b-47b7-9c9f-2453683d2998', userIds: ids.map(String), title: 'Hi', body: 'Message' }
    const listener = () => { throw new Error('socket failed') }
    notificationEventEmitter.on('notification_created', listener)
    try {
      await request(app).post('/notifications/manual').send(payload).expect(503)
      const recovery = await request(app).get(`/notifications/manual/${payload.requestId}`).expect(200)
      expect(recovery.body.results.map((r: any) => r.status)).toEqual(['created', 'pending'])
      await request(app).post('/notifications/manual').send(payload).expect(200)
      expect(await db.collection('notifications').countDocuments()).toBe(2)
      expect(push).toHaveBeenCalledTimes(1)
    } finally { notificationEventEmitter.off('notification_created', listener) }
  } finally { await client.close(); await server.stop() }
}, 30000)
