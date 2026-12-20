import express from 'express'
import cors from 'cors'
import { createServer, Server } from 'http'
import { AddressInfo } from 'net'
import { randomBytes } from 'crypto'
import { spawn, ChildProcess } from 'child_process'
import { resolve } from 'path'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { Db, MongoClient, ObjectId } from 'mongodb'
import { MongoMemoryServer } from 'mongodb-memory-server'
import Redis from 'ioredis'
import { chromium, Browser, BrowserContext } from 'playwright'
import jwt from 'jsonwebtoken'
import { TokenType, UserRole } from '~/constants/enum'
import { defaultErrorHandler } from '~/middlewares/error.middleware'
import { createRoomDeviceAuthorizationRouter } from './roomDeviceAuthorization.routes'
import { setRoomSelectionPin } from '~/services/roomSelectionPin'

// Real isolated Mongo/Redis, production routes and JWT checks. Only unrelated
// services and the database/account adapters are replaced; no production servers.
let testDb: Db
let testRedis: Redis
jest.mock('~/services/database.service', () => ({ __esModule: true, default: { roomDeviceAuthorizationStore: { collection: () => ({}) } } }))
jest.mock('~/services/users.services', () => ({ usersServices: { getUserById: (id: string) => testDb.collection('users').findOne({ _id: new ObjectId(id) }) } }))
jest.mock('~/services/redis.service', () => ({ __esModule: true, default: {
  get status() { return testRedis?.status },
  eval: (...args: any[]) => (testRedis.eval as any)(...args),
  set: (...args: any[]) => (testRedis.set as any)(...args)
} }))
jest.mock('~/services/roomMusic.service', () => ({ roomMusicServices: {}, roomMusicEventEmitter: new (require('events').EventEmitter)() }))
jest.mock('~/services/songPruneJob.service', () => ({ songPruneJobEventEmitter: new (require('events').EventEmitter)() }))
jest.mock('~/services/room.service', () => ({ roomEventEmitter: new (require('events').EventEmitter)() }))
jest.mock('~/services/roomDevicePresence.service', () => ({ roomDevicePresenceService: {} }))
jest.mock('~/services/song.service', () => ({ songService: {} }))

jest.setTimeout(90000)
const enabled = process.env.JOZO_ENROLLMENT_BROWSER === '1'
;(enabled ? describe : describe.skip)('control enrollment browser -> production API -> persisted inventory', () => {
  let mongo: MongoMemoryServer, client: MongoClient, http: Server, browser: Browser
  let base: string, web: string, token: string, temp: string
  let redisProcess: ChildProcess, vite: ChildProcess
  const contexts: BrowserContext[] = []
  const oldJwt = process.env.JWT_SECRET
  let enrollmentCount = 0
  const waitFor = async (condition: () => Promise<boolean>, label: string) => {
    const deadline = Date.now() + 15000
    while (Date.now() < deadline) { if (await condition()) return; await new Promise(r => setTimeout(r, 50)) }
    throw new Error(`Timed out: ${label}`)
  }
  async function port() {
    const server = createServer()
    await new Promise<void>(done => server.listen(0, '127.0.0.1', done))
    const value = (server.address() as AddressInfo).port
    await new Promise<void>(done => server.close(() => done()))
    return value
  }
  async function admin(path = '', body?: object) {
    const response = await fetch(`${base}/room-device-authorization/admin${path}`, { method: body ? 'POST' : 'GET', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) })
    expect(response.status).toBe(200)
    return response.json() as Promise<any>
  }
  beforeAll(async () => {
    temp = mkdtempSync(resolve(tmpdir(), 'jozo-enrollment-browser-'))
    const redisPort = await port()
    redisProcess = spawn('redis-server', ['--bind', '127.0.0.1', '--port', String(redisPort), '--save', '', '--appendonly', 'no', '--dir', temp], { stdio: 'ignore' })
    testRedis = new Redis(redisPort, '127.0.0.1', { retryStrategy: () => 50, maxRetriesPerRequest: 3 })
    testRedis.on('error', () => {})
    await waitFor(async () => testRedis.status === 'ready', 'isolated Redis')
    mongo = await MongoMemoryServer.create({ ...(process.env.MONGOMS_SYSTEM_BINARY ? { binary: { systemBinary: process.env.MONGOMS_SYSTEM_BINARY } } : {}), instance: { ip: '127.0.0.1' } })
    client = await MongoClient.connect(mongo.getUri()); testDb = client.db('enrollment_browser')
    await setRoomSelectionPin(testDb, '4826')
    await testDb.collection('rooms').insertMany([1, 2, 3].map(roomId => ({ roomId, roomName: `Local Box ${roomId}` })))
    const user = new ObjectId(); await testDb.collection('users').insertOne({ _id: user, role: UserRole.Admin })
    process.env.JWT_SECRET = randomBytes(32).toString('hex')
    token = jwt.sign({ user_id: user.toString(), token_type: TokenType.AccessToken }, process.env.JWT_SECRET)
    const app = express().use(cors()).use(express.json())
    app.use((req, _res, next) => { if (req.method === 'POST' && req.path === '/room-device-authorization/requests') enrollmentCount++; next() })
    app.use('/room-device-authorization', createRoomDeviceAuthorizationRouter(testDb)).use(defaultErrorHandler)
    http = createServer(app); await new Promise<void>(done => http.listen(0, '127.0.0.1', done))
    base = `http://127.0.0.1:${(http.address() as AddressInfo).port}`
    const root = resolve(__dirname, '../../../jozo-music-control')
    const plugin = require.resolve('@vitejs/plugin-react', { paths: [root] }).replace(/\.cjs$/, '.mjs')
    const config = resolve(temp, 'vite.mjs')
    writeFileSync(config, `import react from ${JSON.stringify(plugin)};export default {root:${JSON.stringify(root)},envDir:${JSON.stringify(temp)},plugins:[react()],resolve:{alias:{'@':${JSON.stringify(resolve(root, 'src'))}}},server:{hmr:false}}`)
    const webPort = await port(); web = `http://127.0.0.1:${webPort}`
    vite = spawn(process.execPath, [resolve(root, 'node_modules/vite/bin/vite.js'), '--config', config, '--host', '127.0.0.1', '--port', String(webPort), '--strictPort'], { cwd: root, env: { PATH: process.env.PATH, HOME: process.env.HOME, NODE_ENV: 'development', VITE_API_BASE_URL: base, VITE_SOCKET_URL: base, VITE_ROOM_PIN: '1234' }, stdio: 'ignore' })
    await waitFor(async () => { try { return (await fetch(web)).ok } catch { return false } }, 'isolated Vite')
    browser = await chromium.launch({ headless: true })
  })
  // Each browser scenario is independent; the Redis process is owned solely by this suite.
  beforeEach(async () => { await testRedis.flushdb() })
  afterAll(async () => {
    for (const context of contexts) await context.close().catch(() => {})
    await browser?.close()
    if (vite && vite.exitCode === null) { vite.kill('SIGTERM'); await new Promise<void>(done => vite.once('exit', () => done())) }
    if (http) await new Promise<void>(done => http.close(() => done()))
    await client?.close(); await mongo?.stop(); testRedis?.disconnect()
    if (redisProcess && redisProcess.exitCode === null) { redisProcess.kill('SIGTERM'); await new Promise<void>(done => redisProcess.once('exit', () => done())) }
    if (temp) rmSync(temp, { recursive: true, force: true })
    if (oldJwt === undefined) delete process.env.JWT_SECRET; else process.env.JWT_SECRET = oldJwt
  })
  test.each([{ roomId: 1, includeLocation: false, allowed: false }, { roomId: 2, includeLocation: true, allowed: true }, { roomId: 3, includeLocation: true, allowed: false }])('PIN gate and optional location $roomId ($includeLocation/$allowed), approval and reload', async ({ roomId, includeLocation, allowed }) => {
    const context = await browser.newContext({ permissions: allowed ? ['geolocation'] : [], geolocation: { latitude: 10.8231, longitude: 106.6297, accuracy: 25 } }); contexts.push(context)
    await context.route('**/*', route => {
      const origin = new URL(route.request().url()).origin
      return origin === base || origin === web ? route.continue() : route.abort()
    })
    const existingCount = await testDb.collection('room_device_authorization_foundation_requests').countDocuments()
    const page = await context.newPage()
    await page.goto(`${web}/?roomId=${roomId}`)
    const pin = page.locator('input[type=password]').first()
    await pin.waitFor()
    const before = enrollmentCount
    expect(await testDb.collection('room_device_authorization_foundation_requests').countDocuments()).toBe(existingCount)
    expect(enrollmentCount).toBe(before)
    await pin.pressSequentially('0000')
    await page.getByRole('button', { name: 'Gửi yêu cầu phê duyệt', exact: true }).click()
    await page.getByText('PIN không đúng. Vui lòng nhập lại.', { exact: true }).waitFor()
    expect(await pin.inputValue()).toBe('')
    expect(await testDb.collection('room_device_authorization_foundation_requests').countDocuments()).toBe(existingCount)
    if (includeLocation) await page.locator('input[type=checkbox]').check()
    await pin.pressSequentially('4826')
    await page.getByRole('button', { name: 'Gửi yêu cầu phê duyệt', exact: true }).click()
    await page.getByText('Vui lòng chờ quản trị viên phê duyệt thiết bị.', { exact: true }).waitFor()
    const snapshot = await admin()
    const pending = snapshot.pending.find((item: any) => item.roomId === roomId)
    expect(pending.deviceName).toMatch(/Chrome/)
    if (includeLocation && allowed) expect(pending.location).toMatchObject({ latitude: 10.8231, longitude: 106.6297, accuracy: 25 })
    else expect(pending.location).toBeUndefined()
    const persisted = await testDb.collection('room_device_authorization_foundation_requests').findOne({ _id: pending.id } as never)
    expect(persisted?.pin).toBeUndefined()
    expect(JSON.stringify(await page.evaluate(() => ({ ...localStorage, ...sessionStorage })))).not.toContain('4826')
    await admin('/approve', { roomId, clientType: 'control', id: pending.id, expectedActiveId: null })
    const count = enrollmentCount
    // Reload forces an authoritative status read without waiting for the normal poll.
    await page.reload()
    await waitFor(async () => page.evaluate(id => JSON.parse(localStorage.getItem(`jozo.device-authorization.control.${id}`) || '{}').status === 'approved', roomId), 'restored approval')
    expect(enrollmentCount).toBe(count)
    expect((await admin()).active.find((item: any) => item.roomId === roomId)).toMatchObject({ id: pending.id, ...(includeLocation && allowed ? { location: pending.location } : {}) })
    expect(await page.locator('input[type=password]').count()).toBe(0)
  })
  test('real Redis blocks the sixth PIN attempt without creating requests', async () => {
    const count = await testDb.collection('room_device_authorization_foundation_requests').countDocuments()
    const initialActive = (await admin()).active.length
    for (let attempt = 1; attempt <= 6; attempt++) {
      const response = await fetch(`${base}/room-device-authorization/requests`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ roomId: 1, clientType: 'control', proof: randomBytes(32).toString('base64url'), pin: '0000' })
      })
      expect(response.status).toBe(attempt <= 5 ? 401 : 429)
      if (attempt === 6) {
        expect((await response.json() as any).code).toBe('RATE_LIMITED')
        expect(Number(response.headers.get('retry-after'))).toBeGreaterThan(0)
      }
    }
    expect(await testDb.collection('room_device_authorization_foundation_requests').countDocuments()).toBe(count)
    expect((await admin()).active).toHaveLength(initialActive)
  })
})
