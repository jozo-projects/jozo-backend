import { Router } from 'express'
import { Binary, Db } from 'mongodb'
import { RoomScheduleStatus } from '~/constants/enum'
import { safeEventHlsUrl } from './eventSongs.routes'
import { privateEventStorage } from '~/services/privateEventStorage'

export function createEventDisplayRouter(db: Pick<Db, 'collection'>, verify: (id: string, proof: string) => Promise<boolean>, base?: string, mediaCollection?: () => any, songsCollection?: () => any) {
  const router = Router()
  router.get('/:roomId/display-event/:scheduleId?/:photoId?', async (req, res) => {
    res.set('Cache-Control', 'no-store')
    res.set('X-Content-Type-Options', 'nosniff')
    try {
      const { roomId, scheduleId, photoId } = req.params
      const proof = req.get('X-Jozo-Device-Proof')
      if (!proof || !/^[1-9]\d*$/.test(roomId) || !Number.isSafeInteger(Number(roomId))) return res.status(401).json({ error: 'UNAUTHORIZED' })
      const room = await db.collection('rooms').findOne({ roomId: Number(roomId) }, { projection: { _id: 1 } })
      if (!room || !await verify(room._id.toString(), proof)) return res.status(401).json({ error: 'UNAUTHORIZED' })
      const now = new Date()
      const schedule = await db.collection('room_schedules').findOne({ roomId: room._id, status: RoomScheduleStatus.InUse, startTime: { $lte: now }, $or: [{ endTime: null }, { endTime: { $gt: now } }] }, { sort: { startTime: -1 }, projection: { eventMedia: 1, photoDisplayState: 1 } })
      if (!schedule?.eventMedia) return scheduleId ? res.sendStatus(404) : res.json({ event: null })
      const event = schedule.eventMedia
      if (!event || !Array.isArray(event.photoIds) || !event.photoIds.every((id: unknown) => typeof id === 'string') || !(event.youtubeVideoId === null || (typeof event.youtubeVideoId === 'string' && /^[A-Za-z0-9_-]{11}$/.test(event.youtubeVideoId)))) return res.sendStatus(503)
      const photoIds = schedule.photoDisplayState === 'hidden' || schedule.photoDisplayState === 'deleted' ? [] : event.photoIds
      if (scheduleId || photoId) {
        if (!scheduleId || !photoId || scheduleId !== schedule._id.toString() || !photoIds.includes(photoId)) return res.sendStatus(404)
        const privatePhoto = Array.isArray(event.privatePhotos) ? event.privatePhotos.find((p: any) => p.id === photoId) : undefined
        if (privatePhoto) {
          if (!['image/png', 'image/jpeg', 'image/webp'].includes(privatePhoto.contentType) || typeof privatePhoto.key !== 'string' || !privatePhoto.key.startsWith(`events/${schedule._id}/`)) return res.sendStatus(503)
          const data = await privateEventStorage().get(privatePhoto.key)
          return res.type(privatePhoto.contentType).send(data)
        }
        const media = await (mediaCollection ? mediaCollection() : db.collection('event_media')).findOne({ _id: schedule._id })
        const photo = media?.photos?.find((p: any) => p.id === photoId)
        if (!photo || !['image/png', 'image/jpeg', 'image/webp'].includes(photo.contentType)) return res.sendStatus(404)
        const data = Buffer.isBuffer(photo.data) ? photo.data : photo.data instanceof Binary ? photo.data.value(true) : null
        if (!data) return res.sendStatus(503)
        return res.type(photo.contentType).send(data)
      }
      // Never derive an authenticated URL from an attacker-controlled Host header.
      let url: URL
      try { url = new URL(base ?? process.env.EVENT_MEDIA_BASE_URL ?? '') } catch { return res.sendStatus(503) }
      if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) return res.sendStatus(503)
      const prefix = url.toString().replace(/\/$/, '')
      let hlsUrl: string | undefined
      if (typeof event.musicVideoId === 'string' && event.musicVideoId.length > 0 && event.musicVideoId.length <= 128) {
        const song = await (songsCollection ? songsCollection() : db.collection('songs')).findOne(
          { video_id: event.musicVideoId, media_status: 'ready' }, { projection: { hls_url: 1 } }
        )
        hlsUrl = safeEventHlsUrl(song?.hls_url)
      }
      return res.json({ event: { youtubeVideoId: event.youtubeVideoId, ...(hlsUrl ? { hlsUrl } : {}), photos: photoIds.map((id: string) => ({ url: `${prefix}/room-music/${roomId}/display-event/${schedule._id.toString()}/${encodeURIComponent(id)}` })) } })
    } catch { return res.status(503).json({ error: 'EVENT_UNAVAILABLE' }) }
  })
  return router
}
