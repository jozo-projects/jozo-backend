import { spawn, ChildProcess } from 'child_process'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import Redis from 'ioredis'
import { transitionPlayback } from './playbackTransition'

let server: ChildProcess
let redis: Redis
let dir: string
beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'jozo-redis-'))
  const socket = join(dir, 'redis.sock')
  server = spawn('redis-server', ['--port', '0', '--unixsocket', socket, '--save', '', '--appendonly', 'no'])
  redis = new Redis({ path: socket, retryStrategy: (n) => n < 100 ? 20 : null })
  redis.on('error', () => {})
  await new Promise<void>((resolve, reject) => { redis.once('ready', resolve); redis.once('end', () => reject(new Error('redis unavailable'))) })
})
afterAll(async () => { if (redis) redis.disconnect(); if (server) server.kill(); if (dir) rmSync(dir, { recursive: true, force: true }) })
beforeEach(async () => { await redis.flushdb() })
const song = (video_id: string) => JSON.stringify({ video_id, title: video_id, author: 'x' })

test('concurrent ended events advance exactly once, including repeated video ids', async () => {
  await redis.set('room_1_now_playing', JSON.stringify({ video_id: 'a', playback_id: 'old' }))
  await redis.rpush('room_1_queue', song('a'), song('b'))
  const results = await Promise.all(Array.from({ length: 20 }, () => transitionPlayback(redis, '1', { videoId: 'a', playbackId: 'old' })))
  expect(results.filter(x => x.changed)).toHaveLength(1)
  const current = JSON.parse((await redis.get('room_1_now_playing'))!)
  expect(current.video_id).toBe('a')
  expect(current.playback_id).toBeTruthy()
  expect(current.playback_id).not.toBe('old')
  expect(await redis.llen('room_1_queue')).toBe(1)
  expect((await transitionPlayback(redis, '1', { videoId: 'a', playbackId: 'old' })).changed).toBe(false)
  expect((await transitionPlayback(redis, '1', { videoId: 'a', playbackId: current.playback_id })).nowPlaying?.video_id).toBe('b')
})

test('rejects missing, mismatched and legacy identifiers; matching empty queue clears atomically', async () => {
  await redis.set('room_1_now_playing', JSON.stringify({ video_id: 'a', playback_id: 'id' }))
  await redis.set('room_1_current_time', '42')
  for (const identity of [{ videoId: 'a', playbackId: '' }, { videoId: 'b', playbackId: 'id' }, { videoId: 'a', playbackId: 'other' }]) {
    expect((await transitionPlayback(redis, '1', identity)).changed).toBe(false)
  }
  expect((await transitionPlayback(redis, '1', { videoId: 'a', playbackId: 'id' })).changed).toBe(true)
  expect(await redis.get('room_1_now_playing')).toBeNull()
  expect(await redis.get('room_1_current_time')).toBeNull()
  expect((await transitionPlayback(redis, '1', { videoId: 'a', playbackId: 'id' })).changed).toBe(false)
})

test('an auto-start conditioned on empty current cannot consume twice', async () => {
  await redis.rpush('room_1_queue', song('a'), song('b'))
  const results = await Promise.all([transitionPlayback(redis, '1', null), transitionPlayback(redis, '1', null)])
  expect(results.filter(x => x.changed)).toHaveLength(1)
  expect(await redis.llen('room_1_queue')).toBe(1)
})

test('manual next and ended competing for the same playback cannot consume two entries', async () => {
  const raw = JSON.stringify({ video_id: 'a', playback_id: 'old' })
  await redis.set('room_1_now_playing', raw)
  await redis.rpush('room_1_queue', song('b'), song('c'))
  const results = await Promise.all([
    transitionPlayback(redis, '1', { playbackId: 'old' }),
    transitionPlayback(redis, '1', { videoId: 'a', playbackId: 'old' })
  ])
  expect(results.filter(x => x.changed)).toHaveLength(1)
  expect(await redis.llen('room_1_queue')).toBe(1)
})

test('choosing from an empty queue and a legacy ended event leave current intact', async () => {
  const raw = JSON.stringify({ video_id: 'a' })
  await redis.set('room_1_now_playing', raw)
  expect((await transitionPlayback(redis, '1', { raw }, 0, true)).changed).toBe(false)
  expect((await transitionPlayback(redis, '1', { videoId: 'a', playbackId: 'unknown' })).changed).toBe(false)
  expect(await redis.get('room_1_now_playing')).toBe(raw)
})

test('late manual next and chosen requests cannot advance replacement playback', async () => {
  await redis.set('room_1_now_playing', JSON.stringify({ video_id: 'a', playback_id: 'old' }))
  await redis.rpush('room_1_queue', song('b'), song('c'))
  expect((await transitionPlayback(redis, '1', { videoId: 'a', playbackId: 'old' })).changed).toBe(true)
  expect((await transitionPlayback(redis, '1', { playbackId: 'old' })).changed).toBe(false)
  expect((await transitionPlayback(redis, '1', { playbackId: 'old' }, 0, true)).changed).toBe(false)
  expect(await redis.llen('room_1_queue')).toBe(1)
})
