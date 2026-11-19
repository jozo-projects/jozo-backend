import { Router } from 'express'
import multer from 'multer'
import { ObjectId } from 'mongodb'
import { Jimp } from 'jimp'
import { randomUUID } from 'crypto'
import { RoomScheduleStatus } from '~/constants/enum'
import { verifyBookingOwnerProof } from '~/services/bookingOwnerProof'
import { prepareEvent } from '~/services/eventBooking'
import { safeEventHlsUrl } from './eventSongs.routes'
import { updateLimiter } from '~/middlewares/rateLimiter.middleware'

// Inspect dimensions before handing untrusted compressed input to the decoder.
function safeRasterDimensions(data: Buffer, type: string): boolean {
  let width = 0, height = 0
  if (type === 'image/png' && data.length >= 24 && data.toString('ascii', 12, 16) === 'IHDR') {
    width = data.readUInt32BE(16); height = data.readUInt32BE(20)
  } else if (type === 'image/jpeg') {
    let i = 2
    while (i + 4 < data.length) {
      if (data[i++] !== 0xff) return false
      while (data[i] === 0xff) i++
      const marker = data[i++]
      if (marker === 0xd9 || marker === 0xda) break
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue
      if (i + 2 > data.length) return false
      const length = data.readUInt16BE(i)
      if (length < 2 || i + length > data.length) return false
      if ([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf].includes(marker)) {
        if (length < 7) return false
        height = data.readUInt16BE(i + 3); width = data.readUInt16BE(i + 5); break
      }
      i += length
    }
  }
  return width > 0 && height > 0 && width <= 8192 && height <= 8192 && width * height <= 16000000
}

export function createBookingEventRouter(deps: { owners: () => any; schedules: () => any; songs: () => any; storage: () => { put: (key: string, data: Buffer, type: string) => Promise<void> } }) {
  const router = Router()
  const upload = multer({ storage: multer.memoryStorage(), limits: { files: 10, fileSize: 1024 * 1024, fields: 3, fieldSize: 1024, parts: 13 } }).array('photos', 10)
  router.put('/:bookingId/event', updateLimiter(), async (req, res, next) => {
    res.set('Cache-Control', 'no-store')
    if (!/^[a-fA-F0-9]{24}$/.test(req.params.bookingId)) return res.status(401).json({ error: 'UNAUTHORIZED' })
    try {
      const owner = await deps.owners().findOne({ _id: new ObjectId(req.params.bookingId) })
      if (!verifyBookingOwnerProof(req.params.bookingId.toLowerCase(), req.get('X-Jozo-Booking-Proof'), owner?.digest)) return res.status(401).json({ error: 'UNAUTHORIZED' })
      return next()
    } catch { return res.status(503).json({ error: 'EVENT_UNAVAILABLE' }) }
  }, (req, res, next) => upload(req, res, error => error ? res.status(400).json({ error: 'INVALID_PHOTOS' }) : next()), async (req, res) => {
    try {
      if (Object.keys(req.body).some(k => !['musicVideoId', 'photoConsent'].includes(k))) return res.status(400).json({ error: 'INVALID_INPUT' })
      const songId = req.body.musicVideoId
      if (songId !== undefined && (typeof songId !== 'string' || songId.length > 128 || !songId.trim())) return res.status(400).json({ error: 'INVALID_SONG' })
      if (songId) {
        const song = await deps.songs().findOne({ video_id: songId, media_status: 'ready' }, { projection: { hls_url: 1 } })
        if (!safeEventHlsUrl(song?.hls_url)) return res.status(400).json({ error: 'INVALID_SONG' })
      }
      const files = Array.isArray(req.files) ? req.files : []
      const prepared = prepareEvent(undefined, req.body.photoConsent === 'true', files)
      for (const photo of prepared.photos) {
        // Validate actual decoding, not merely the file signature supplied by a client.
        if (!safeRasterDimensions(photo.data, photo.contentType)) return res.status(400).json({ error: 'INVALID_PHOTOS' })
        const image = await Jimp.read(photo.data).catch(() => null)
        if (!image || image.width * image.height > 16000000) return res.status(400).json({ error: 'INVALID_PHOTOS' })
        // Re-encoding the decoded pixels removes EXIF and other input metadata.
        photo.data = await image.getBuffer(photo.contentType as 'image/png' | 'image/jpeg')
        if (photo.data.length > 1024 * 1024) return res.status(400).json({ error: 'INVALID_PHOTOS' })
      }
      const schedules = deps.schedules(), id = new ObjectId(req.params.bookingId)
      const schedule = await schedules.findOne({ _id: id })
      if (!schedule || schedule.photoDisplayState === 'deleted' || ![RoomScheduleStatus.Booked, RoomScheduleStatus.InUse].includes(schedule.status) || (schedule.endTime && new Date(schedule.endTime) <= new Date())) return res.status(409).json({ error: 'BOOKING_NOT_ACTIVE' })
      const photos: { id: string; key: string; contentType: string }[] = []
      if (prepared.photos.length) {
        const storage = deps.storage()
        for (const photo of prepared.photos) {
          const key = `events/${id}/${randomUUID()}`
          await storage.put(key, photo.data, photo.contentType)
          photos.push({ id: photo.id, key, contentType: photo.contentType })
        }
      }
      const version = schedule.eventMediaVersion
      const result = await schedules.updateOne({ _id: id, status: schedule.status, endTime: schedule.endTime ? { $eq: schedule.endTime, $gt: new Date() } : null, photoDisplayState: schedule.photoDisplayState ?? { $exists: false }, eventMediaVersion: version === undefined ? { $exists: false } : version }, { $set: { eventMedia: { youtubeVideoId: null, ...(songId ? { musicVideoId: songId } : {}), photoIds: photos.map(p => p.id), privatePhotos: photos }, eventMediaVersion: (version ?? 0) + 1, photoDisplayState: schedule.photoDisplayState ?? 'showing' } })
      if (!result.matchedCount) return res.status(409).json({ error: 'EVENT_CONFLICT' })
      return res.json({ success: true, version: (version ?? 0) + 1 })
    } catch (error) {
      if ((error as any)?.status === 400) return res.status(400).json({ error: 'INVALID_PHOTOS' })
      return res.status(503).json({ error: 'EVENT_UNAVAILABLE' })
    }
  })
  return router
}
