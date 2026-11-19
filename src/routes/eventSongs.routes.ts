import { Router } from 'express'

// Catalog URLs are data, not client-provided event URLs. Reject credentials and
// malformed/control-character URLs before returning them to a playback client.
export function safeEventHlsUrl(value: unknown): string | undefined {
  if (typeof value !== 'string' || !value || value !== value.trim() || /[\u0000-\u0020\u007f]/.test(value)) return undefined
  try {
    const url = new URL(value)
    return url.protocol === 'https:' && url.hostname && !url.username && !url.password ? value : undefined
  } catch { return undefined }
}

export function createEventSongsRouter(songs: () => any) {
  const router = Router()
  router.get('/event-songs', async (req, res) => {
    const q = req.query.q
    if (typeof q !== 'string' || !q.trim() || q.length > 100) return res.status(400).json({ error: 'INVALID_QUERY' })
    const escaped = q.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const normalized = q.trim().toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/đ/g, 'd')
    const escapedNormalized = normalized.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    try {
      const cursor = songs().find({
        media_status: 'ready', hls_url: { $type: 'string', $regex: '^https://' },
        $or: [{ title: { $regex: escaped, $options: 'i' } }, { author: { $regex: escaped, $options: 'i' } },
          { title_normalized: { $regex: escapedNormalized, $options: 'i' } }, { author_normalized: { $regex: escapedNormalized, $options: 'i' } }]
      }, { projection: { _id: 0, video_id: 1, title: 1, author: 1, hls_url: 1 } }).limit(100)
      const result = []
      for await (const song of cursor) {
        const hls_url = safeEventHlsUrl(song.hls_url)
        if (hls_url && typeof song.video_id === 'string' && song.video_id && typeof song.title === 'string' && typeof song.author === 'string') {
          result.push({ video_id: song.video_id, title: song.title, author: song.author, hls_url })
          if (result.length === 20) break
        }
      }
      return res.json({ songs: result })
    } catch { return res.status(503).json({ error: 'EVENT_SONGS_UNAVAILABLE' }) }
  })
  return router
}
