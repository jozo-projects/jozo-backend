import express from 'express'
import request from 'supertest'
import { MongoClient, ObjectId } from 'mongodb'
import { MongoMemoryServer } from 'mongodb-memory-server'
import { createHash, randomUUID } from 'crypto'
import { createManualNotificationRouter } from './manualNotification.routes'
import { NotificationType, UserRole } from '~/constants/enum'

jest.mock('~/services/redis.service', () => ({ __esModule: true, default: {} }))

test('management serializes deletion with sending, retains replay and scopes recipient removal', async () => {
  const server = await MongoMemoryServer.create(), client = await MongoClient.connect(server.getUri())
  try {
    const db = client.db('management'), staff = new ObjectId()
    await db.collection('users').insertOne({ _id: staff, role: UserRole.Staff })
    let release!: () => void, entered!: () => void
    const started = new Promise<void>(resolve => { entered = resolve })
    const blocked = new Promise<void>(resolve => { release = resolve })
    const auth: any = (req: any, res: any, next: any) => { if (!req.get('admin')) return res.sendStatus(403); req.decoded_authorization = { user_id: 'owner' }; next() }
    const app = express().use(express.json()).use('/notifications', createManualNotificationRouter(db, auth, undefined, async () => { entered(); await blocked; return 'unavailable' }))
    const payload = { requestId: randomUUID(), userIds: [String(staff)], title: 'Title', body: 'Body' }
    await request(app).get('/notifications/manual').expect(403)
    await request(app).delete('/notifications/manual/' + 'a'.repeat(64)).send({ mode: 'all' }).expect(403)
    await request(app).get('/notifications/manual/' + 'a'.repeat(64)).expect(403)
    await request(app).get('/notifications/manual?page=0').set('admin', 'yes').expect(400)
    await db.collection('manual_notification_receipts').insertOne({ _id: 'b'.repeat(64) as any, requestId: randomUUID(), results: [], createdAt: new Date(0) })
    await request(app).delete('/notifications/manual/' + 'b'.repeat(64)).set('admin', 'yes').send({ mode: 'all' }).expect(409)
    await db.collection('manual_notification_receipts').deleteOne({ _id: 'b'.repeat(64) as any })
    const sending = request(app).post('/notifications/manual').set('admin', 'yes').send(payload).then(r => r)
    await started
    const list = await request(app).get('/notifications/manual').set('admin', 'yes').expect(200)
    expect(list.body.items).toHaveLength(1)
    const id = list.body.items[0].id
    await request(app).delete(`/notifications/manual/${id}`).set('admin', 'yes').send({ mode: 'all' }).expect(409)
    release(); expect((await sending).status).toBe(200)
    await request(app).get(`/notifications/manual/${id}`).set('admin', 'yes').expect(200)
    const auto = new ObjectId()
    await db.collection('notifications').insertOne({ _id: auto, userId: staff, type: 'automatic' } as any)
    await request(app).delete(`/notifications/manual/${id}`).set('admin', 'yes').send({ mode: 'hide' }).expect(200)
    expect((await request(app).get('/notifications/manual').set('admin', 'yes')).body.items).toHaveLength(0)
    expect(await db.collection('notifications').countDocuments()).toBe(2)
    await request(app).post('/notifications/manual').set('admin', 'yes').send(payload).expect(200)
    await request(app).delete(`/notifications/manual/${id}`).set('admin', 'yes').send({ mode: 'all' }).expect(200)
    await request(app).delete(`/notifications/manual/${id}`).set('admin', 'yes').send({ mode: 'all' }).expect(200)
    expect(await db.collection('notifications').countDocuments()).toBe(1)
    expect(await db.collection('notifications').findOne({ _id: auto })).toBeTruthy()
    await request(app).post('/notifications/manual').set('admin', 'yes').send(payload).expect(200)
    expect(await db.collection('notifications').countDocuments()).toBe(1)
  } finally { await client.close(); await server.stop() }
}, 30000)

test('lost acknowledgement after recipient deletion remains discoverable and retryable', async () => {
  const server = await MongoMemoryServer.create(), client = await MongoClient.connect(server.getUri())
  try {
    const real = client.db('lostack'), staff = new ObjectId(), id = 'e'.repeat(64)
    const notificationId = new ObjectId(createHash('sha256').update(JSON.stringify([id, String(staff)])).digest('hex').slice(0, 24))
    await real.collection('manual_notification_receipts').insertOne({ _id: id as any, results: [{ userId: String(staff) }], createdAt: new Date(), completedAt: new Date() })
    await real.collection('notifications').insertOne({ _id: notificationId, userId: staff, type: NotificationType.MANUAL_NOTIFICATION })
    let fail = true
    const db: any = { collection(name: string) { const c = real.collection(name); if (name !== 'notifications') return c; return new Proxy(c, { get(target, key) { if (key === 'deleteMany') return async (...args: any[]) => { const result = await (target.deleteMany as any)(...args); if (fail) { fail = false; throw new Error('lost acknowledgement') } return result }; const value = (target as any)[key]; return typeof value === 'function' ? value.bind(target) : value } }) } }
    const auth: any = (req: any, _res: any, next: any) => { req.decoded_authorization = { user_id: 'owner' }; next() }
    const app = express().use(express.json()).use('/notifications', createManualNotificationRouter(db, auth))
    await request(app).delete(`/notifications/manual/${id}`).send({ mode: 'all' }).expect(503)
    expect(await real.collection('notifications').countDocuments()).toBe(0)
    expect((await request(app).get('/notifications/manual').expect(200)).body.items[0].deletion).toBe('deleting')
    await request(app).delete(`/notifications/manual/${id}`).send({ mode: 'all' }).expect(200)
    expect((await request(app).get('/notifications/manual').expect(200)).body.items).toHaveLength(0)
  } finally { await client.close(); await server.stop() }
}, 30000)

test('interrupted recipient removal remains visible after reload and retry completes it', async () => {
  const server = await MongoMemoryServer.create(), client = await MongoClient.connect(server.getUri())
  try {
    const real = client.db('recovery'), staff = new ObjectId(), id = 'c'.repeat(64)
    await real.collection('manual_notification_receipts').insertOne({ _id: id as any, results: [{ userId: String(staff), status: 'created', push: 'unavailable' }], createdAt: new Date(), completedAt: new Date() })
    let fail = true
    const db: any = { collection(name: string) { const collection = real.collection(name); if (name !== 'notifications') return collection; return new Proxy(collection, { get(target, key) { if (key === 'deleteMany') return async (...args: any[]) => { if (fail) { fail = false; throw new Error('connection lost') } return (target.deleteMany as any)(...args) }; const value = (target as any)[key]; return typeof value === 'function' ? value.bind(target) : value } }) } }
    const auth: any = (req: any, _res: any, next: any) => { req.decoded_authorization = { user_id: 'owner' }; next() }
    const app = express().use(express.json()).use('/notifications', createManualNotificationRouter(db, auth))
    await request(app).delete(`/notifications/manual/${id}`).send({ mode: 'all' }).expect(503)
    const list = await request(app).get('/notifications/manual').expect(200)
    expect(list.body.items).toHaveLength(1)
    expect(list.body.items[0].deletion).toBe('deleting')
    expect(list.body.items[0].hidden).toBe(false)
    await request(app).delete(`/notifications/manual/${id}`).send({ mode: 'hide' }).expect(409)
    await Promise.all([request(app).delete(`/notifications/manual/${id}`).send({ mode: 'all' }).expect(200), request(app).delete(`/notifications/manual/${id}`).send({ mode: 'all' }).expect(200)])
    expect((await request(app).get('/notifications/manual').expect(200)).body.items).toHaveLength(0)
    const legacy = 'd'.repeat(64)
    await real.collection('manual_notification_receipts').insertOne({ _id: legacy as any, results: [], createdAt: new Date(), completedAt: new Date(), hiddenAt: new Date(), deletion: 'deleting' })
    expect((await request(app).get('/notifications/manual').expect(200)).body.items[0].id).toBe(legacy)
    await request(app).delete(`/notifications/manual/${legacy}`).send({ mode: 'all' }).expect(200)
  } finally { await client.close(); await server.stop() }
}, 30000)
