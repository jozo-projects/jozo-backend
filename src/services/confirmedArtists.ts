import { songService } from '~/services/song.service'
import { searchYoutube } from '~/services/youtubeSearch.service'

// These are search suggestions inferred from title segments, not verified identities.
function normalize(value: string): string {
  return value.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/đ/g, 'd').trim().replace(/\s+/g, ' ')
}

export function extractArtistCandidates(keyword: string, titles: string[]): string[] {
  const query = normalize(keyword)
  if (query.length < 2) return []
  const words = query.split(' ')
  const seen = new Set<string>()
  const result: string[] = []
  for (const title of titles) {
    if (typeof title !== 'string' || title.length > 500) continue
    // A separator alone is ambiguous, so require a video/credit marker as additional evidence.
    if (!/\b(official|video|mv|live|cover|karaoke|lyrics?|audio|feat(?:uring)?|ft)\b/i.test(title)) continue
    const segments = title.split(/\s+[|–—-]\s+/)
    if (segments.length < 2) continue
    for (const segment of segments) {
      const cleaned = segment.replace(/\s*[([{].*$/, '').trim()
      for (const part of cleaned.split(/\s+(?:ft\.?|feat\.?|featuring|x|&|và)\s+/i)) {
        const name = part.trim()
        const key = normalize(name)
        const nameWords = key.split(' ')
        if (nameWords.length < 2 || nameWords.length > 5 || name.length > 60 || !/^[\p{L}\p{N} .']+$/u.test(name)) continue
        if (/\b(karaoke|official|video|music|lyrics?|audio|remix|cover|live|beat|tone|channel|hd|mv)\b/i.test(key)) continue
        if (!words.every((word, i) => nameWords[i]?.startsWith(word))) continue
        if (!seen.has(key)) { seen.add(key); result.push(name) }
        if (result.length >= 7) return result
      }
    }
  }
  return result
}

export async function findArtistCandidates(keyword: string): Promise<string[]> {
  const clean = keyword.trim()
  if (clean.length < 2 || clean.length > 100) return []
  // A slow optional source must not indefinitely hold the other source's suggestions.
  const bounded = async <T>(promise: Promise<T>, fallback: T): Promise<T> => {
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      return await Promise.race([promise.catch(() => fallback), new Promise<T>((resolve) => { timer = setTimeout(() => resolve(fallback), 1800) })])
    } finally { if (timer) clearTimeout(timer) }
  }
  const [local, remote] = await Promise.all([
    bounded(songService.searchSongs(clean, 30), []),
    bounded(searchYoutube(clean, { limit: 30 }), { videos: [] })
  ])
  return extractArtistCandidates(clean, [...local.map((song) => song.title), ...remote.videos.map((video) => video.title)])
}
