import express from 'express'
import request from 'supertest'
import { MongoMemoryServer } from 'mongodb-memory-server'
import { MongoClient } from 'mongodb'
import { createEventSongsRouter } from './eventSongs.routes'

test('search filters ready HLS before limiting and validates input', async () => {
  const server = await MongoMemoryServer.create()
  const client = await MongoClient.connect(server.getUri())
  try {
    const songs = client.db('eventsearch').collection('songs')
    await songs.insertMany([
      ...Array.from({ length: 30 }, (_, i) => ({ video_id: `pending${i}`, title: 'Hello', author: 'Singer', media_status: 'pending', hls_url: 'https://media.example/x.m3u8' })),
      { video_id: 'ready', title: 'Hello', author: 'Singer', media_status: 'ready', hls_url: 'https://media.example/x.m3u8' },
      { video_id: 'unsafe', title: 'Hello', author: 'Singer', media_status: 'ready', hls_url: 'http://media.example/x.m3u8' }
    ])
    const app = express().use('/room-music', createEventSongsRouter(() => songs))
    expect((await request(app).get('/room-music/event-songs').query({ q: 'Hello' })).body).toEqual({ songs: [{ video_id: 'ready', title: 'Hello', author: 'Singer', hls_url: 'https://media.example/x.m3u8' }] })
    expect((await request(app).get('/room-music/event-songs')).status).toBe(400)
    expect((await request(app).get('/room-music/event-songs').query({ q: ' '.repeat(3) })).status).toBe(400)
    expect((await request(app).get('/room-music/event-songs').query({ q: 'a'.repeat(101) })).status).toBe(400)
    await songs.insertMany(Array.from({ length: 25 }, (_, i) => ({ video_id: `bounded${i}`, title: 'Bounded', author: 'Singer', media_status: 'ready', hls_url: 'https://media.example/x.m3u8' })))
    expect((await request(app).get('/room-music/event-songs').query({ q: 'Bounded' })).body.songs).toHaveLength(20)
    expect((await request(app).get('/room-music/event-songs').query({ q: '.*' })).body.songs).toEqual([])
  } finally { await client.close(); await server.stop() }
}, 30000)
