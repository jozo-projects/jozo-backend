import express from 'express'
import request from 'supertest'
import { MongoMemoryServer } from 'mongodb-memory-server'
import { MongoClient, Db } from 'mongodb'
import { randomUUID } from 'crypto'
import { createControlReleaseRouter } from './controlRelease.routes'
import { DatabaseService } from '../services/database.service'

const release = {
  versionCode: 7,
  versionName: '1',
  apkUrl: 'https://tv-updates.jozo.com.vn/control/a.apk',
  sha256: 'a'.repeat(64),
  sizeBytes: 3
}
const auth: express.RequestHandler = (req, res, next) =>
  req.get('Authorization') === 'Bearer admin' ? next() : res.sendStatus(401)
let server: MongoMemoryServer, client: MongoClient, db: Db
const appFor = (publish: any) =>
  express()
    .use(express.json())
    .use(createControlReleaseRouter(new DatabaseService(client, db).roomDeviceAuthorizationStore, auth, publish))
const post = (app: any, path: string) => request(app).post(path).set('Authorization', 'Bearer admin')
const get = (app: any, path: string) => request(app).get(path).set('Authorization', 'Bearer admin')
async function terminal(app: any, id: string) {
  for (let i = 0; i < 100; i++) {
    const { body } = await get(app, '/admin/upload-jobs/' + id).expect(200)
    if (['succeeded', 'failed', 'interrupted', 'unknown'].includes(body.status)) return body
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  throw Error('job did not finish')
}
beforeAll(async () => {
  server = await MongoMemoryServer.create()
  client = await new MongoClient(server.getUri()).connect()
  db = client.db('jobs')
})
afterAll(async () => {
  await client.close()
  await server.stop()
})
beforeEach(async () => {
  await db.dropDatabase()
})

test('admin-only durable idempotent jobs return promptly, progress and atomic success survive router restart', async () => {
  let finish!: () => void
  const gate = new Promise<void>((resolve) => {
    finish = resolve
  })
  let markProgress!: () => void
  const progressed = new Promise<void>((resolve) => {
    markProgress = resolve
  })
  const publish = jest.fn(async (_bytes, progress) => {
    await progress({ stage: 'uploading', progress: 50, uploadedBytes: 1, totalBytes: 2, message: 'sent' })
    markProgress()
    await gate
    await progress({ stage: 'verifying', progress: 100, uploadedBytes: 3, totalBytes: 3, message: 'verified' })
    return release
  })
  const app = appFor(publish),
    id = randomUUID()
  await request(app).post('/admin/upload-jobs').send({ uploadId: id }).expect(401)
  await request(app).get('/admin/upload-jobs/current').expect(401)
  await request(app)
    .get('/admin/upload-jobs/' + id)
    .expect(401)
  await request(app)
    .post('/admin/upload-jobs/' + id + '/file')
    .expect(401)
  expect((await get(app, '/admin/upload-jobs/current').expect(200)).body).toBeNull()
  const created = await post(app, '/admin/upload-jobs').send({ uploadId: id }).expect(201)
  expect(created.body).toMatchObject({ uploadId: id, status: 'awaiting_file', stage: 'receiving', progress: null })
  await post(app, '/admin/upload-jobs').send({ uploadId: id }).expect(200)
  await post(app, '/admin/upload-jobs').send({ uploadId: randomUUID() }).expect(409)
  await post(app, '/admin/upload-jobs/' + id + '/file')
    .attach('apk', Buffer.from('apk'), 'a.apk')
    .expect(202)
  await post(app, '/admin/upload-jobs/' + id + '/file')
    .attach('apk', Buffer.from('apk'), 'a.apk')
    .expect(202)
  await post(app, '/admin/upload').attach('apk', Buffer.from('apk'), 'a.apk').expect(409)
  await progressed
  expect((await get(app, '/admin/upload-jobs/' + id)).body).toMatchObject({
    stage: 'uploading',
    progress: 50,
    uploadedBytes: 1
  })
  expect(publish).toHaveBeenCalledTimes(1)
  finish()
  expect(await terminal(app, id)).toMatchObject({ status: 'succeeded', stage: 'completed', progress: null, release })
  const restarted = appFor(publish)
  expect((await get(restarted, '/admin/upload-jobs/' + id)).body.status).toBe('succeeded')
  await post(restarted, '/admin/upload-jobs').send({ uploadId: randomUUID() }).expect(201)
  expect((await get(restarted, '/admin/upload-jobs/' + id)).body.status).toBe('succeeded')
  expect((await db.collection('control_release_config').findOne({ _id: 'global' as any }))?.history).toHaveLength(1)
})

test('concurrent creation/attach runs only once; expiry fences a late worker and admits a new job', async () => {
  let finish!: () => void
  const publish = jest.fn(async () => {
    await new Promise<void>((r) => {
      finish = r
    })
    return release
  })
  const app = appFor(publish),
    id = randomUUID()
  const responses = await Promise.all([
    post(app, '/admin/upload-jobs').send({ uploadId: id }),
    post(app, '/admin/upload-jobs').send({ uploadId: id })
  ])
  expect(responses.map((r) => r.status).sort()).toEqual([200, 201])
  await Promise.all([
    post(app, `/admin/upload-jobs/${id}/file`).attach('apk', Buffer.from('apk'), 'a.apk'),
    post(app, `/admin/upload-jobs/${id}/file`).attach('apk', Buffer.from('apk'), 'a.apk')
  ])
  expect(publish).toHaveBeenCalledTimes(1)
  await db
    .collection('control_release_config')
    .updateOne({ _id: 'global' as any }, { $set: { 'uploadJob.leaseUntil': new Date(0) } })
  expect((await get(appFor(publish), '/admin/upload-jobs/current')).body).toMatchObject({
    status: 'interrupted',
    code: 'UPLOAD_INTERRUPTED'
  })
  await post(app, '/admin/upload-jobs').send({ uploadId: randomUUID() }).expect(201)
  finish()
  await new Promise((r) => setTimeout(r, 30))
  expect((await db.collection('control_release_config').findOne({ _id: 'global' as any }))?.release).toBeNull()
  expect((await get(app, '/admin/upload-jobs/' + id)).body.status).toBe('interrupted')
})

test('invalid request and publisher failure have a durable specific error without publication', async () => {
  const { TvReleaseUploadError } = await import('../services/tvReleaseUpload.service')
  const app = appFor(async () => {
      throw new TvReleaseUploadError(503, 'Cấu hình thiếu', 'RELEASE_CONFIG_INVALID')
    }),
    id = randomUUID()
  await post(app, '/admin/upload-jobs').send({ uploadId: 'bad' }).expect(400)
  await post(app, '/admin/upload-jobs').send({ uploadId: id }).expect(201)
  await post(app, `/admin/upload-jobs/${id}/file`).attach('apk', Buffer.from('apk'), 'a.apk').expect(202)
  expect(await terminal(app, id)).toMatchObject({
    status: 'failed',
    code: 'RELEASE_CONFIG_INVALID',
    error: { code: 'RELEASE_CONFIG_INVALID', message: 'Cấu hình thiếu' }
  })
  expect((await db.collection('control_release_config').findOne({ _id: 'global' as any }))?.release).toBeNull()
})

test.each([true, false])(
  'ambiguous publish acknowledgement reconciles authoritative marker (write applied: %s)',
  async (applied) => {
    const store = new DatabaseService(client, db).roomDeviceAuthorizationStore
    const wrapped: any = {
      collection: (name: string) => {
        const collection = store.collection(name)
        return new Proxy(collection, {
          get(target, key) {
            if (key === 'updateOne')
              return async (filter: any, update: any, options: any) => {
                if (update.$set?.['uploadJob.status'] === 'succeeded') {
                  if (applied) await target.updateOne(filter, update, options)
                  throw Error('simulated acknowledgement loss')
                }
                return target.updateOne(filter, update, options)
              }
            const value = (target as any)[key]
            return typeof value === 'function' ? value.bind(target) : value
          }
        })
      }
    }
    const app = express()
        .use(express.json())
        .use(createControlReleaseRouter(wrapped, auth, async () => release)),
      id = randomUUID()
    await post(app, '/admin/upload-jobs').send({ uploadId: id }).expect(201)
    await post(app, `/admin/upload-jobs/${id}/file`).attach('apk', Buffer.from('apk'), 'a.apk').expect(202)
    expect(await terminal(app, id)).toMatchObject({ status: applied ? 'succeeded' : 'unknown' })
    const doc = await db.collection('control_release_config').findOne({ _id: 'global' as any })
    expect(doc?.history?.length || 0).toBe(applied ? 1 : 0)
    expect(doc?.release).toEqual(applied ? release : null)
    await post(app, `/admin/upload-jobs/${id}/file`).attach('apk', Buffer.from('apk'), 'a.apk').expect(202)
    expect(
      (
        await get(
          appFor(async () => release),
          `/admin/upload-jobs/${id}`
        )
      ).body.status
    ).toBe(applied ? 'succeeded' : 'unknown')
  }
)

test('abandoned receiving session becomes interrupted and never blocks the next upload forever', async () => {
  const app = appFor(async () => release),
    id = randomUUID()
  await post(app, '/admin/upload-jobs').send({ uploadId: id }).expect(201)
  await db
    .collection('control_release_config')
    .updateOne({ _id: 'global' as any }, { $set: { 'uploadJob.leaseUntil': new Date(0) } })
  expect((await get(app, `/admin/upload-jobs/${id}`)).body).toMatchObject({
    status: 'interrupted',
    stage: 'failed',
    progress: null
  })
  await post(app, '/admin/upload-jobs').send({ uploadId: randomUUID() }).expect(201)
})

test('lost 202 HTTP response does not cancel processing; reconnect reads persisted success', async () => {
  const publish = jest.fn(async () => release)
  const app = appFor(publish),
    id = randomUUID()
  await post(app, '/admin/upload-jobs').send({ uploadId: id }).expect(201)
  const disconnected = express()
    .use(express.json())
    .use((_req, res, next) => {
      const json = res.json.bind(res)
      res.json = (body: any) => {
        if (res.statusCode === 202) {
          res.socket?.destroy()
          return res
        }
        return json(body)
      }
      next()
    })
    .use(createControlReleaseRouter(new DatabaseService(client, db).roomDeviceAuthorizationStore, auth, publish))
  await expect(
    post(disconnected, `/admin/upload-jobs/${id}/file`).attach('apk', Buffer.from('apk'), 'a.apk')
  ).rejects.toThrow()
  expect(await terminal(appFor(publish), id)).toMatchObject({ status: 'succeeded', release })
  expect(publish).toHaveBeenCalledTimes(1)
})

test('production Control publisher stores actionable missing-config failure without R2/metadata writes', async () => {
  const previous = process.env.JOZO_CONTROL_SIGNING_CERT_SHA256
  delete process.env.JOZO_CONTROL_SIGNING_CERT_SHA256
  try {
    const app = express()
      .use(express.json())
      .use(createControlReleaseRouter(new DatabaseService(client, db).roomDeviceAuthorizationStore, auth))
    const id = randomUUID()
    await post(app, '/admin/upload-jobs').send({ uploadId: id }).expect(201)
    await post(app, `/admin/upload-jobs/${id}/file`).attach('apk', Buffer.from('not-an-apk'), 'a.apk').expect(202)
    const result = await terminal(app, id)
    expect(result).toMatchObject({ status: 'failed', stage: 'failed', progress: null, code: 'RELEASE_CONFIG_INVALID' })
    expect(result.message).not.toContain('Không xác nhận được kết quả')
    expect((await db.collection('control_release_config').findOne({ _id: 'global' as any }))?.release).toBeNull()
  } finally {
    if (previous === undefined) delete process.env.JOZO_CONTROL_SIGNING_CERT_SHA256
    else process.env.JOZO_CONTROL_SIGNING_CERT_SHA256 = previous
  }
})
