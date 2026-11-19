import express from 'express'
import request from 'supertest'
import { MongoMemoryServer } from 'mongodb-memory-server'
import { MongoClient, ObjectId } from 'mongodb'
import { createEventDisplayRouter } from './eventDisplay.routes'
import { RoomScheduleStatus } from '~/constants/enum'

test('Mongo snapshot and image access follow room, active session, photo membership and revocation', async () => {
  const server = await MongoMemoryServer.create()
  const client = await MongoClient.connect(server.getUri())
  try {
    const db = client.db('eventtest'), room = new ObjectId(), other = new ObjectId(), schedule = new ObjectId()
    await db.collection('rooms').insertMany([{ _id: room, roomId: 1 }, { _id: other, roomId: 2 }])
    await db.collection('room_schedules').insertOne({ _id: schedule, roomId: room, status: RoomScheduleStatus.InUse, startTime: new Date(Date.now()-60000), endTime: new Date(Date.now()+60000), eventMedia: { youtubeVideoId: null, photoIds: ['p1'] } })
    await db.collection('event_media').insertOne({ _id: schedule, photos: [{ id: 'p1', data: Buffer.from('private'), contentType: 'image/png' }] })
    let approved = true
    const app = express().use('/room-music', createEventDisplayRouter(db, async (id, proof) => approved && id === room.toString() && proof === 'good', 'https://api.example/api'))
    expect((await request(app).get('/room-music/2/display-event').set('X-Jozo-Device-Proof', 'good')).status).toBe(401)
    const snapshot = await request(app).get('/room-music/1/display-event').set('X-Jozo-Device-Proof', 'good')
    expect(snapshot.body.event.photos).toHaveLength(1)
    const path = `/room-music/1/display-event/${schedule}/p1`
    expect((await request(app).get(path).set('X-Jozo-Device-Proof', 'good')).body.toString()).toBe('private')
    expect((await request(app).get(`/room-music/1/display-event/${schedule}/other`).set('X-Jozo-Device-Proof', 'good')).status).toBe(404)
    const newer = new ObjectId()
    await db.collection('room_schedules').insertOne({ _id: newer, roomId: room, status: RoomScheduleStatus.InUse, startTime: new Date(Date.now()-1000), endTime: new Date(Date.now()+60000) })
    expect((await request(app).get(path).set('X-Jozo-Device-Proof', 'good')).status).toBe(404)
    await db.collection('room_schedules').deleteOne({ _id: newer })
    approved = false
    expect((await request(app).get(path).set('X-Jozo-Device-Proof', 'good')).status).toBe(401)
    approved = true
    await db.collection('room_schedules').updateOne({ _id: schedule }, { $set: { status: RoomScheduleStatus.Finished } })
    expect((await request(app).get(path).set('X-Jozo-Device-Proof', 'good')).status).toBe(404)
    expect((await request(app).get('/room-music/1/display-event').set('X-Jozo-Device-Proof', 'good')).body).toEqual({ event: null })
  } finally { await client.close(); await server.stop() }
}, 30000)
