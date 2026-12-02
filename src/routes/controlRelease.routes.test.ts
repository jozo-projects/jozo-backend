import express from 'express'
import request from 'supertest'
import { MongoMemoryServer } from 'mongodb-memory-server'
import { MongoClient } from 'mongodb'
import { createTvReleaseRouter } from './tvRelease.routes'
import { createControlReleaseRouter } from './controlRelease.routes'

const release = { versionCode: 7, versionName: '1.0', apkUrl: 'https://tv-updates.jozo.com.vn/control/test.apk', sha256: 'a'.repeat(64), sizeBytes: 3 }
const auth: express.RequestHandler = (req, res, next) => req.get('Authorization') === 'Bearer admin' ? next() : res.sendStatus(401)

test('control publication persists independently of TV and rejects non-increasing versions', async () => {
  const server = await MongoMemoryServer.create()
  const client = new MongoClient(server.getUri())
  try {
    await client.connect()
    const db = client.db('control_test')
    const control = express().use(createControlReleaseRouter(db, auth, async () => release))
    const tv = express().use(createTvReleaseRouter(db, auth, async () => release))
    const tvRelease = { ...release, apkUrl: 'https://tv-updates.jozo.com.vn/apk/tv.apk' }
    await db.collection('tv_release_config').insertOne({ _id: 'global' as any, enabled: true, release: tvRelease, history: [{ ...tvRelease, publishedAt: new Date() }] })
    await request(control).post('/admin/upload').attach('apk', Buffer.from('apk'), 'a.apk').expect(401)
    await request(control).get('/admin').expect(401)
    await request(control).post('/admin/upload').set('Authorization', 'Bearer admin').attach('apk', Buffer.from('apk'), 'a.apk').expect(200)
    expect((await request(control).get('/latest').expect(200)).body).toEqual(release)
    expect((await request(tv).get('/latest').expect(200)).body).toEqual(tvRelease)
    const restarted = express().use(createControlReleaseRouter(db, auth, async () => release))
    expect((await request(restarted).get('/admin').set('Authorization', 'Bearer admin').expect(200)).body).toEqual({ enabled: true, release, verified: true })
    await request(control).post('/admin/upload').set('Authorization', 'Bearer admin').attach('apk', Buffer.from('apk'), 'a.apk').expect(409)
    expect((await request(control).get('/admin/history').set('Authorization', 'Bearer admin').expect(200)).body).toHaveLength(1)
  } finally { await client.close(); await server.stop() }
}, 30000)
