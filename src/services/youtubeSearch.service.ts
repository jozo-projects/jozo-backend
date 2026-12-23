/**
 * Adapter YouTube search — chỉ dùng yt-search (để test).
 * Hỗ trợ tiếng Việt không dấu.
 */

import yts from 'yt-search'
import { AsyncLocalStorage } from 'node:async_hooks'

export interface YoutubeSearchVideo {
  videoId: string
  title: string
  seconds: number
  url: string
  thumbnail: string
  author: { name: string }
  views: number
}

export interface YoutubeSearchResult {
  videos: YoutubeSearchVideo[]
  unavailable?: true
}

const DEFAULT_LIMIT = 30

/** Từ điển không dấu → có dấu (từ thường gặp khi tìm nhạc / tiêu đề bài hát). */
const VIETNAMESE_WORD_MAP: Record<string, string> = {
  bai: 'bài',
  hat: 'hát',
  nhac: 'nhạc',
  'nhac si': 'nhạc sĩ',
  tre: 'trẻ',
  tinh: 'tình',
  yeu: 'yêu',
  thuong: 'thương',
  mot: 'một',
  buon: 'buồn',
  vui: 'vui',
  long: 'lòng',
  tim: 'tìm',
  kiem: 'kiếm',
  nghe: 'nghe',
  khong: 'không',
  co: 'có',
  la: 'là',
  va: 'và',
  voi: 'với',
  noi: 'nói',
  duong: 'đường',
  dem: 'đêm',
  ngay: 'ngày',
  toi: 'tôi',
  minh: 'mình',
  chung: 'chúng',
  ta: 'ta',
  'hanh phuc': 'hạnh phúc',
  cuoc: 'cuộc',
  doi: 'đời',
  song: 'sống',
  mai: 'mãi',
  'tam su': 'tâm sự',
  tam: 'tâm',
  que: 'quê',
  huong: 'hương',
  'que huong': 'quê hương',
  me: 'mẹ',
  'gia dinh': 'gia đình',
  dinh: 'đình',
  mua: 'mưa',
  xuan: 'xuân',
  'mua xuan': 'mùa xuân',
  dong: 'đông',
  sao: 'sao',
  troi: 'trời',
  bien: 'biển',
  nuoc: 'nước',
  'nuoc mat': 'nước mắt',
  loi: 'lời',
  'ca khuc': 'ca khúc',
  khuc: 'khúc',
  tieng: 'tiếng',
  dau: 'đau',
  den: 'đến',
  du: 'dư',
  am: 'âm',
  'du am': 'dư âm',
  hay: 'hay',
  viet: 'viết',
  'viet nam': 'việt nam',
  han: 'hàn',
  ban: 'bạn',
  con: 'con',
  em: 'em',
  anh: 'anh',
  chi: 'chị',
  khi: 'khi',
  luc: 'lúc',
  ve: 'về',
  cho: 'cho',
  len: 'lên',
  xuong: 'xương',
  phim: 'phim',
  'ca si': 'ca sĩ',
  si: 'sĩ',
  remix: 'remix',
  ballad: 'ballad',
  bolero: 'bolero',
  rap: 'rap',
  acoustic: 'acoustic'
}

/**
 * Chuẩn hóa query tiếng Việt không dấu thành có dấu (theo từ điển) để YouTube search trả về kết quả.
 * Thay cụm từ trước (vd. "mua xuan" → "mùa xuân"), rồi từng từ. Từ không có trong map giữ nguyên.
 */
function restoreVietnameseDiacritics(query: string): string {
  const trimmed = query.trim()
  if (!trimmed) return query
  let text = trimmed.toLowerCase()
  const phraseEntries = Object.entries(VIETNAMESE_WORD_MAP).filter(([k]) => k.includes(' '))
  phraseEntries.sort(([a], [b]) => b.length - a.length)
  for (const [key, value] of phraseEntries) {
    text = text.replace(new RegExp(escapeRegex(key), 'gi'), value)
  }
  const words = text.split(/\s+/)
  const restored = words.map((w) => VIETNAMESE_WORD_MAP[w] ?? w)
  return restored.join(' ')
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function fromYtSearchVideo(v: {
  videoId: string
  title: string
  seconds: number
  url: string
  thumbnail?: string
  image?: string
  author?: { name: string }
  views: number
}): YoutubeSearchVideo | null {
  const seconds = typeof v.seconds === 'number' ? v.seconds : 0
  if (seconds < 30) return null
  return {
    videoId: v.videoId,
    title: v.title ?? '',
    seconds,
    url: v.url ?? `https://www.youtube.com/watch?v=${v.videoId}`,
    thumbnail: v.thumbnail ?? v.image ?? '',
    author: { name: v.author?.name ?? '' },
    views: typeof v.views === 'number' ? v.views : 0
  }
}

/** Lấy tối đa `limit` video, bỏ trùng theo videoId (giữ thứ tự). */
function dedupAndLimit(list: YoutubeSearchVideo[], limit: number): YoutubeSearchVideo[] {
  const seen = new Set<string>()
  const out: YoutubeSearchVideo[] = []
  for (const v of list) {
    if (out.length >= limit) break
    if (seen.has(v.videoId)) continue
    seen.add(v.videoId)
    out.push(v)
  }
  return out
}

type InnertubeSearchClient = {
  // eslint-disable-next-line no-unused-vars -- signature for the external search client
  search: (query: string, options: { type: 'video' }) => Promise<{ videos: unknown[] }>
}
// The installed youtubei.js supports a custom fetch. Scope abort signals to each
// operation so a shared session can serve concurrent searches safely.
const fetchContext = new AsyncLocalStorage<AbortSignal>()
const scopedFetch: typeof fetch = (input, init) => {
  const signal = fetchContext.getStore()
  if (!signal) return fetch(input, init)
  const signals = [signal, init?.signal, input instanceof Request ? input.signal : undefined].filter((x): x is AbortSignal => Boolean(x))
  return fetch(input, { ...init, signal: AbortSignal.any(signals) })
}
const INIT_TIMEOUT_MS = 3000
const MAX_INIT_INFLIGHT = 2
let initInFlight = 0
let innertubePromise: Promise<InnertubeSearchClient> | null = null

function getInnertube(): Promise<InnertubeSearchClient> {
  if (innertubePromise) return innertubePromise
  // If a provider ignores abort, never accumulate unbounded retired initializers.
  if (initInFlight >= MAX_INIT_INFLIGHT) return Promise.reject(new Error('Innertube initialization busy'))
  const controller = new AbortController()
  initInFlight++
  const raw = Promise.resolve().then(() => fetchContext.run(controller.signal, () => {
    const { Innertube } = require('youtubei.js')
    return Innertube.create({
      retrieve_player: false,
      generate_session_locally: true,
      lang: 'vi',
      location: 'VN',
      fetch: scopedFetch
    }) as Promise<InnertubeSearchClient>
  }))
  void raw.then(() => { initInFlight-- }, () => { initInFlight-- })
  const current = bounded(raw, INIT_TIMEOUT_MS, () => controller.abort()).catch(error => {
    // An expired generation must never clear a newer initialized client.
    if (innertubePromise === current) innertubePromise = null
    throw error
  })
  innertubePromise = current
  return current
}

function parseViewCount(text?: string): number {
  if (!text) return 0
  const match = text.trim().match(/^([\d.,\s]+?)\s*(tỷ|triệu|tr|nghìn|ngàn|n|k|m|b)(?=\s|$)/i)
  if (match) {
    const multiplier = /^(tỷ|b)$/i.test(match[2]) ? 1e9 : /^(triệu|tr|m)$/i.test(match[2]) ? 1e6 : 1e3
    return Math.round(Number(match[1].trim().replace(',', '.')) * multiplier) || 0
  }
  return Number(text.replace(/[^0-9]/g, '')) || 0
}

async function searchInnertube(query: string, limit: number): Promise<YoutubeSearchResult> {
  const innertube = await getInnertube()
  fetchContext.getStore()?.throwIfAborted()
  const result = await innertube.search(query, { type: 'video' })
  const videos: YoutubeSearchVideo[] = []
  for (const video of result.videos || []) {
    const node = video as {
      title?: unknown
      video_id?: string
      content_id?: string
      is_live?: boolean
      duration?: { seconds?: number } | number
      best_thumbnail?: { url?: string }
      author?: { name?: string }
      view_count?: { text?: string }
    }
    const videoId = node.video_id || node.content_id
    const title = String(node.title || '').trim()
    if (!videoId || !title || node.is_live) continue
    const duration = node.duration
    const seconds = typeof duration === 'number' ? duration : duration?.seconds || 0
    if (seconds < 30) continue
    videos.push({
      videoId,
      title,
      seconds,
      url: `https://www.youtube.com/watch?v=${videoId}`,
      thumbnail: node.best_thumbnail?.url || `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`,
      author: { name: node.author?.name || '' },
      views: parseViewCount(node.view_count?.text)
    })
  }
  return { videos: dedupAndLimit(videos, limit) }
}

const HEDGE_MS = 900
const PRIMARY_TIMEOUT_MS = 4000
const BACKUP_TIMEOUT_MS = 6000
const COOLDOWN_MS = 5 * 60_000
const MAX_PRIMARY_INFLIGHT = 3
const MAX_BACKUP_INFLIGHT = 3
let blockedUntil = 0
let consecutiveFailures = 0
let generation = 0
let probing = false
let primaryInFlight = 0
let backupInFlight = 0

class SearchTimeout extends Error {
  constructor() { super('YouTube search timeout') }
}

async function bounded<T>(request: Promise<T>, ms: number, onTimeout?: () => void): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([request, new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(new SearchTimeout())
        onTimeout?.()
      }, ms)
    })])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

type ProviderResult = YoutubeSearchResult | null
const unavailable = (): YoutubeSearchResult => ({ videos: [], unavailable: true })

async function primary(query: string, limit: number, probe: boolean): Promise<ProviderResult> {
  const epoch = generation
  const start = Date.now()
  const controller = new AbortController()
  primaryInFlight++
  const raw = Promise.resolve().then(() => fetchContext.run(controller.signal, () => searchInnertube(query, limit)))
  // Release capacity only when the real operation settles, not when its wrapper times out.
  void raw.then(() => { primaryInFlight-- }, () => { primaryInFlight-- })
  try {
    const result = await bounded(raw, PRIMARY_TIMEOUT_MS, () => controller.abort())
    if (generation === epoch) {
      blockedUntil = consecutiveFailures = 0
      if (probe) console.info('[innertube] recovered')
    }
    if (process.env.NODE_ENV === 'development') console.info(`[innertube] ${Date.now() - start}ms`)
    return result
  } catch (error) {
    const e = error as { status?: number; statusCode?: number; message?: string }
    const denied = e?.status === 403 || e?.statusCode === 403 || /status code 403\b/i.test(e?.message || '')
    if (generation === epoch) {
      consecutiveFailures++
      if (probe || consecutiveFailures >= 3) {
        generation++ // Ignore late completions from before the cooldown.
        blockedUntil = Date.now() + COOLDOWN_MS
        innertubePromise = null
        console.warn('[innertube] paused for 5 minutes')
      }
    }
    console.warn(`[innertube] ${denied ? '403' : error instanceof SearchTimeout ? 'timeout' : 'failed'} after ${Date.now() - start}ms`)
    return null
  } finally {
    if (probe) probing = false
  }
}

async function backup(query: string, limit: number): Promise<ProviderResult> {
  // yt-search exposes no AbortSignal or request handle. Keep a slot occupied
  // until its actual promise settles; a hung request cannot spawn endless work.
  if (backupInFlight >= MAX_BACKUP_INFLIGHT) return null
  backupInFlight++
  const raw = Promise.resolve().then(() => searchBackup(query, limit))
  void raw.then(() => { backupInFlight-- }, () => { backupInFlight-- })
  try {
    return await bounded(raw, BACKUP_TIMEOUT_MS)
  } catch (error) {
    console.warn('[yt-search] unavailable:', (error as Error)?.message ?? error)
    return null
  }
}

function combine(first: ProviderResult, second: ProviderResult): YoutubeSearchResult {
  if (first?.videos.length) return first
  if (second?.videos.length) return second
  // A failed source plus an empty source is inconclusive; do not negative-cache.
  return first && second ? { videos: [] } : unavailable()
}

export async function searchYoutube(query: string, options: { limit?: number } = {}): Promise<YoutubeSearchResult> {
  const limit = Math.min(Math.max(options.limit ?? DEFAULT_LIMIT, 1), 30)
  const normalized = restoreVietnameseDiacritics(query)
  if (probing || Date.now() < blockedUntil || primaryInFlight >= MAX_PRIMARY_INFLIGHT) {
    const result = await backup(normalized, limit)
    return result?.videos.length ? result : unavailable()
  }
  probing = blockedUntil !== 0
  const first = primary(normalized, limit, probing)
  const early = await bounded(first, HEDGE_MS).catch(() => undefined)
  if (early?.videos.length) return early
  // Start backup immediately on an empty/failed primary, or hedge after 900ms.
  const second = backup(normalized, limit)
  if (early !== undefined) return combine(early, await second)
  const winner = await Promise.race([first, second])
  if (winner?.videos.length) return winner
  const [main, fallback] = await Promise.all([first, second])
  return combine(main, fallback)
}

async function searchBackup(normalizedQuery: string, limit: number): Promise<YoutubeSearchResult> {
  const start = Date.now()
  // This version of yt-search supports MAX_RETRY_ATTEMPTS but not cancellation.
  // Limit its internal retry fan-out to one retry under sustained failures.
  const options = { query: normalizedQuery, MAX_RETRY_ATTEMPTS: 1 }
  const ytsResult = await yts.search(options)
  const fromYts: YoutubeSearchVideo[] = []
  if (ytsResult?.videos?.length) {
    for (const v of ytsResult.videos) {
      if (v.type !== 'video') continue
      const item = fromYtSearchVideo(v as Parameters<typeof fromYtSearchVideo>[0])
      if (item) fromYts.push(item)
    }
  }
  if (process.env.NODE_ENV === 'development') console.info(`[yt-search] ${Date.now() - start}ms, ${fromYts.length} videos`)
  return { videos: dedupAndLimit(fromYts, limit) }
}
