// Real room socket + real music service/controller + private Redis. No application DB or auth bootstrap.
import { spawn, ChildProcess } from 'child_process'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { createServer, Server as HttpServer } from 'http'
import { EventEmitter } from 'events'
import Redis from 'ioredis'
import { Server } from 'socket.io'
import express from 'express'
import request from 'supertest'
const WebSocket = require('ws')

let redis: Redis, child: ChildProcess, dir: string, http: HttpServer, io: Server, ws: any
let app: express.Express
let events: Array<[string, any]> = []
const song = (video_id: string) => JSON.stringify({ video_id, title: video_id, author: 'artist', duration: 100 })
const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
async function waitFor(event: string) {
  for (let i = 0; i < 150; i++) {
    const found = events.find(e => e[0] === event)
    if (found) return found[1]
    await delay(20)
  }
  throw new Error(`No ${event}; received ${JSON.stringify(events)}`)
}
function end(videoId: string, playbackId: string) {
  ws.send('42' + JSON.stringify(['song_ended', { roomId: '1', videoId, playbackId }]))
}

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'room-playback-integration-'))
  const path = join(dir, 'redis.sock')
  child = spawn('redis-server', ['--port', '0', '--unixsocket', path, '--save', '', '--appendonly', 'no'])
  redis = new Redis({ path, retryStrategy: n => n < 100 ? 20 : null })
  redis.on('error', () => {})
  await new Promise<void>((resolve, reject) => { redis.once('ready', resolve); redis.once('end', () => reject(new Error('private redis unavailable'))) })
  jest.doMock('~/services/redis.service', () => ({ __esModule: true, default: redis }))
  jest.doMock('~/services/database.service', () => ({ __esModule: true, default: {} }))
  jest.doMock('~/services/bill.service', () => ({ __esModule: true, default: {} }))
  jest.doMock('~/services/room.service', () => ({ roomEventEmitter: new EventEmitter() }))
  jest.doMock('~/services/cache.service', () => ({ CacheService: class {} }))
  jest.doMock('~/services/search.service', () => ({ SearchService: class {} }))
  jest.doMock('~/services/songHistory.service', () => ({ historyService: {} }))
  jest.doMock('~/services/song.service', () => ({ songService: { getSavedSongsByVideoIds: jest.fn().mockResolvedValue({}), upsertSong: jest.fn(), recordPlayback: jest.fn() } }))
  jest.doMock('~/services/songPruneJob.service', () => ({ songPruneJobEventEmitter: new EventEmitter(), songPruneJobService: {} }))
  jest.doMock('~/services/roomDevicePresence.service', () => ({ roomDevicePresenceService: { register: () => null, unregister: () => null } }))
  jest.doMock('~/services/roomSchedule.service', () => ({ roomScheduleService: {} }))
  jest.doMock('~/sockets/managementAuth', () => ({ managementAuthEnabled: () => false, canJoinRoom: () => true, managementRole: () => null, managementUserId: () => null }))
  jest.doMock('~/services/youtubeSearch.service', () => ({ searchYoutube: jest.fn() }))
  jest.doMock('~/utils/common', () => ({ fetchVideoInfo: jest.fn() }))
  jest.doMock('youtube-dl-exec', () => jest.fn())
  const serverHolder: any = { io: null }
  jest.doMock('~/services/server.service', () => ({ __esModule: true, default: serverHolder }))
  const { RoomSocket } = require('./room.socket')
  const { playNextSong } = require('../controllers/roomMusic.controller')
  app = express()
  app.use(express.json())
  // Deliberately no production auth middleware: this test targets playback integration.
  app.post('/rooms/:roomId/play', playNextSong)
  http = createServer(app)
  io = new Server(http)
  serverHolder.io = io
  RoomSocket(io)
  await new Promise<void>(resolve => http.listen(0, '127.0.0.1', resolve))
  ws = new WebSocket(`ws://127.0.0.1:${(http.address() as any).port}/socket.io/?EIO=4&transport=websocket&roomId=1`)
  await new Promise<void>((resolve, reject) => {
    ws.on('error', reject)
    ws.on('message', (data: Buffer) => {
      const s = data.toString()
      if (s.startsWith('0')) ws.send('40')
      else if (s.startsWith('40')) resolve()
      else if (s.startsWith('42')) events.push(JSON.parse(s.slice(2)))
    })
  })
}, 15000)
afterAll(async () => {
  ws?.close()
  if (io) await new Promise<void>(resolve => io.close(() => resolve()))
  redis?.disconnect()
  if (child && child.exitCode === null) { child.kill(); await new Promise<void>(resolve => child.once('exit', () => resolve())) }
  if (dir) rmSync(dir, { recursive: true, force: true })
})
beforeEach(async () => { await redis.flushdb(); events = [] })

test('player ended payload advances same-video queue once; fresh playback id survives storage and broadcast', async () => {
  await redis.set('room_1_now_playing', JSON.stringify({ video_id: 'a', playback_id: 'old', timestamp: Date.now() }))
  await redis.rpush('room_1_queue', song('a'), song('b'))
  end('a', 'old'); end('a', 'old')
  const played = await waitFor('play_song')
  expect(played).toMatchObject({ video_id: 'a', title: 'a', isPlaying: true, currentTime: 0 })
  expect(played.playback_id).toEqual(expect.any(String))
  expect(played.playback_id).not.toBe('old')
  await delay(100)
  expect(events.filter(e => e[0] === 'play_song')).toHaveLength(1)
  expect(JSON.parse((await redis.get('room_1_now_playing'))!).playback_id).toBe(played.playback_id)
  expect((await redis.lrange('room_1_queue', 0, -1)).map(x => JSON.parse(x).video_id)).toEqual(['b'])
  end('a', 'old')
  await delay(100)
  expect(await redis.llen('room_1_queue')).toBe(1)
  end('a', played.playback_id)
  for (let i = 0; i < 150 && events.filter(e => e[0] === 'play_song').length < 2; i++) await delay(20)
  expect(events.filter(e => e[0] === 'play_song')).toHaveLength(2)
  expect(JSON.parse((await redis.get('room_1_now_playing'))!).video_id).toBe('b')
})

test('manual HTTP next and player ended compete on the same identity', async () => {
  await redis.set('room_1_now_playing', JSON.stringify({ video_id: 'a', playback_id: 'old', timestamp: Date.now() }))
  await redis.rpush('room_1_queue', song('b'), song('c'))
  const manual = request(app).post('/rooms/1/play').send({ expectedPlaybackId: 'old' }).then(response => response)
  end('a', 'old')
  const response = await manual
  expect([200, 409]).toContain(response.status)
  const played = await waitFor('play_song')
  await delay(100)
  expect(played.video_id).toBe('b')
  expect(events.filter(e => e[0] === 'play_song')).toHaveLength(1)
  expect(JSON.parse((await redis.get('room_1_now_playing'))!).playback_id).toBe(played.playback_id)
  expect(await redis.llen('room_1_queue')).toBe(1)
  const stale = await request(app).post('/rooms/1/play').send({ expectedPlaybackId: 'old' })
  expect(stale.status).toBe(409)
  expect(await redis.llen('room_1_queue')).toBe(1)
})

test('production room socket rejects ended targeting another room even without device auth', async () => {
  const current = JSON.stringify({ video_id: 'victim', playback_id: 'victim-id' })
  await redis.set('room_2_now_playing', current)
  await redis.rpush('room_2_queue', song('next'))
  ws.send('42' + JSON.stringify(['song_ended', { roomId: '2', videoId: 'victim', playbackId: 'victim-id' }]))
  await redis.set('room_1_now_playing', JSON.stringify({ video_id: 'own', playback_id: 'own-id' }))
  end('own', 'own-id')
  await waitFor('now_playing_cleared')
  expect(await redis.get('room_2_now_playing')).toBe(current)
  expect(await redis.llen('room_2_queue')).toBe(1)
})

test('legacy playback hydration converges across readers, preserves timestamp and TTL, and permits next', async () => {
  const { roomMusicServices } = require('../services/roomMusic.service')
  const timestamp = Date.now() - 10000
  await redis.set('room_1_now_playing', JSON.stringify({ video_id: 'legacy', timestamp }), 'EX', 120)
  await redis.rpush('room_1_queue', song('next'))
  const snapshots = await Promise.all(Array.from({ length: 8 }, () => roomMusicServices.getNowPlaying('1')))
  const id = snapshots[0].playback_id
  expect(id).toEqual(expect.any(String))
  expect(snapshots.every((s: any) => s.playback_id === id && s.timestamp === timestamp)).toBe(true)
  expect(JSON.parse((await redis.get('room_1_now_playing'))!)).toMatchObject({ video_id: 'legacy', timestamp, playback_id: id })
  expect(await redis.ttl('room_1_now_playing')).toBeLessThanOrEqual(120)
  expect(await redis.ttl('room_1_now_playing')).toBeGreaterThan(0)
  const response = await request(app).post('/rooms/1/play').send({ expectedPlaybackId: id })
  expect(response.status).toBe(200)
  expect((await waitFor('play_song')).video_id).toBe('next')
})

test('hydration CAS cannot overwrite a competing playback transition', async () => {
  const { roomMusicServices } = require('../services/roomMusic.service')
  await redis.set('room_1_now_playing', JSON.stringify({ video_id: 'legacy', timestamp: 123 }))
  const replacement = JSON.stringify({ video_id: 'new', playback_id: 'new-id', timestamp: 456 })
  const originalEval = redis.eval.bind(redis)
  const spy = jest.spyOn(redis, 'eval').mockImplementationOnce((async (...args: any[]) => {
    await redis.set('room_1_now_playing', replacement)
    return (originalEval as any)(...args)
  }) as any)
  try {
    const snapshot = await roomMusicServices.getNowPlaying('1')
    expect(snapshot).toMatchObject({ video_id: 'new', playback_id: 'new-id', timestamp: 456 })
    expect(await redis.get('room_1_now_playing')).toBe(replacement)
  } finally { spy.mockRestore() }
})

test('ending the final song clears playback and emits empty queue exactly once', async () => {
  await redis.set('room_1_now_playing', JSON.stringify({ video_id: 'last', playback_id: 'last-id' }))
  await redis.set('room_1_current_time', '42')
  end('last', 'last-id'); end('last', 'last-id')
  await waitFor('now_playing_cleared')
  await delay(100)
  expect(await redis.get('room_1_now_playing')).toBeNull()
  expect(await redis.get('room_1_current_time')).toBeNull()
  expect(events.filter(e => e[0] === 'now_playing_cleared')).toHaveLength(1)
  expect(events).toContainEqual(['queue_updated', []])
  expect(events.filter(e => e[0] === 'play_song')).toHaveLength(0)
})
