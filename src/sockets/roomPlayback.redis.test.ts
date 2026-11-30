import { spawn, ChildProcess } from 'child_process'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { createServer, Server as HttpServer } from 'http'
import { EventEmitter } from 'events'
import Redis from 'ioredis'
import { Server } from 'socket.io'
const WebSocket = require('ws')
import { transitionPlayback } from '../services/playbackTransition'

let redis: Redis, processRedis: ChildProcess, dir: string, http: HttpServer, io: Server, ws: any
beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'jozo-socket-redis-'))
  const path = join(dir, 'redis.sock')
  processRedis = spawn('redis-server', ['--port', '0', '--unixsocket', path, '--save', '', '--appendonly', 'no'])
  redis = new Redis({ path, retryStrategy: n => n < 100 ? 20 : null })
  redis.on('error', () => {})
  await new Promise<void>((resolve, reject) => { redis.once('ready', resolve); redis.once('end', () => reject(new Error('redis unavailable'))) })
  jest.doMock('~/services/redis.service', () => ({ __esModule: true, default: redis }))
  jest.doMock('~/services/roomMusic.service', () => ({ roomMusicEventEmitter: new EventEmitter(), roomMusicServices: { advancePlayback: (room: string, id: any) => transitionPlayback(redis, room, id) } }))
  jest.doMock('~/services/room.service', () => ({ roomEventEmitter: new EventEmitter() }))
  jest.doMock('~/services/songPruneJob.service', () => ({ songPruneJobEventEmitter: new EventEmitter() }))
  jest.doMock('~/services/roomDevicePresence.service', () => ({ roomDevicePresenceService: { register: () => null, unregister: () => null } }))
  jest.doMock('~/services/song.service', () => ({ songService: {} }))
  const { RoomSocket } = require('./room.socket')
  http = createServer()
  io = new Server(http)
  RoomSocket(io)
  await new Promise<void>(resolve => http.listen(0, '127.0.0.1', resolve))
  const port = (http.address() as any).port
  ws = new WebSocket(`ws://127.0.0.1:${port}/socket.io/?EIO=4&transport=websocket&roomId=1`)
  await new Promise<void>((resolve, reject) => {
    ws.on('error', reject)
    ws.on('message', (data: Buffer) => { const s = data.toString(); if (s.startsWith('0')) ws.send('40'); else if (s.startsWith('40')) resolve() })
  })
})
afterAll(async () => { ws?.close(); if (io) await new Promise<void>(resolve => io.close(() => resolve())); redis?.disconnect(); processRedis?.kill(); if (dir) rmSync(dir, { recursive: true, force: true }) })

test('socket ended advances once and broadcasts the exact stored playback identity', async () => {
  await redis.set('room_1_now_playing', JSON.stringify({ video_id: 'a', playback_id: 'old' }))
  await redis.rpush('room_1_queue', JSON.stringify({ video_id: 'a', title: 'a', author: 'x' }), JSON.stringify({ video_id: 'b', title: 'b', author: 'x' }))
  const received = new Promise<any>((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('no play_song broadcast')), 3000)
    ws.on('message', (data: Buffer) => { const s = data.toString(); if (s.startsWith('42')) { const [event, payload] = JSON.parse(s.slice(2)); if (event === 'play_song') { clearTimeout(timeout); resolve(payload) } } })
  })
  const ended = JSON.stringify(['song_ended', { roomId: '1', videoId: 'a', playbackId: 'old' }])
  ws.send('42' + ended); ws.send('42' + ended)
  const payload = await received
  expect(payload.video_id).toBe('a')
  expect(payload.playback_id).not.toBe('old')
  expect(JSON.parse((await redis.get('room_1_now_playing'))!).playback_id).toBe(payload.playback_id)
  expect(await redis.llen('room_1_queue')).toBe(1)
})

test('late legacy remove and manual request cannot delete or skip socket replacement', async () => {
  await redis.flushdb()
  await redis.set('room_1_now_playing', JSON.stringify({ video_id: 'a', playback_id: 'old' }))
  await redis.rpush('room_1_queue', JSON.stringify({ video_id: 'b' }), JSON.stringify({ video_id: 'c' }))
  const received = new Promise<any>((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('no play_song broadcast')), 3000)
    const handler = (data: Buffer) => {
      const s = data.toString()
      if (s.startsWith('42')) { const [event, payload] = JSON.parse(s.slice(2)); if (event === 'play_song') { clearTimeout(timeout); ws.off('message', handler); resolve(payload) } }
    }
    ws.on('message', handler)
  })
  ws.send('42' + JSON.stringify(['song_ended', { roomId: '1', videoId: 'a', playbackId: 'old' }]))
  const next = await received
  ws.send('42' + JSON.stringify(['remove_current_song', { roomId: '1' }]))
  expect((await transitionPlayback(redis, '1', { playbackId: 'old' })).changed).toBe(false)
  await new Promise(resolve => setTimeout(resolve, 100))
  expect(JSON.parse((await redis.get('room_1_now_playing'))!).playback_id).toBe(next.playback_id)
  expect(await redis.llen('room_1_queue')).toBe(1)
})
