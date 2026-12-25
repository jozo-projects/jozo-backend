/**
 * YouTube search: bounded, sequential providers with per-query single-flight.
 * Hỗ trợ tiếng Việt không dấu.
 */

import { runYtSearch } from './ytSearchWorker.service'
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

export const SEARCH_BUDGET_MS = 6500
const PRIMARY_TIMEOUT_MS = 3500
const BACKUP_TIMEOUT_MS = 5500
const MIN_PRIMARY_BUDGET_MS = 1000
const MIN_BACKUP_BUDGET_MS = 1200
const TIMEOUT_COOLDOWN_MS = 30_000
const DENIED_COOLDOWN_MS = 5 * 60_000
const MAX_PRIMARY_INFLIGHT = 3
const MAX_BACKUP_INFLIGHT = 3
const MAX_SEARCH_INFLIGHT = 3
// Allow 20 rooms to submit together without rejecting healthy traffic.
const MAX_PENDING_SEARCHES = 24
let activeSearches = 0
let backupFailures = 0
let backupBlockedUntil = 0
let backupProbing = false
let blockedUntil = 0
let consecutiveFailures = 0
let generation = 0
let probing = false
let primaryInFlight = 0
let backupInFlight = 0

class SearchTimeout extends Error {
  constructor() { super('YouTube search timeout') }
}

async function bounded<T>(request: Promise<T>, ms: number, onStop?: () => void, signal?: AbortSignal): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  let onAbort: (() => void) | undefined
  try {
    return await Promise.race([request, new Promise<never>((_, reject) => {
      const stop = (error: Error) => {
        reject(error)
        onStop?.()
      }
      onAbort = () => stop(new Error('Search cancelled'))
      timer = setTimeout(() => stop(new SearchTimeout()), ms)
      signal?.addEventListener('abort', onAbort, { once: true })
      if (signal?.aborted) onAbort()
    })])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
    if (onAbort) signal?.removeEventListener('abort', onAbort)
  }
}

type ProviderResult = YoutubeSearchResult | null
const unavailable = (): YoutubeSearchResult => ({ videos: [], unavailable: true })

async function primary(query: string, limit: number, probe: boolean, timeoutMs: number, signal: AbortSignal): Promise<ProviderResult> {
  const epoch = generation
  const start = Date.now()
  const controller = new AbortController()
  primaryInFlight++
  const raw = Promise.resolve().then(() => fetchContext.run(controller.signal, () => searchInnertube(query, limit)))
  // Release capacity only when the real operation settles, not when its wrapper times out.
  void raw.then(() => { primaryInFlight-- }, () => { primaryInFlight-- })
  try {
    const result = await bounded(raw, timeoutMs, () => controller.abort(), signal)
    if (signal.aborted) return null
    if (generation === epoch) {
      blockedUntil = consecutiveFailures = 0
      if (probe) console.info('[innertube] recovered')
    }
    if (process.env.NODE_ENV === 'development') console.info(`[innertube] ${Date.now() - start}ms`)
    return result
  } catch (error) {
    if (signal.aborted) return null // Obsolete query is not a provider failure.
    const e = error as { status?: number; statusCode?: number; message?: string }
    // A caller that spent most of its budget in the queue cannot establish
    // that a provider is unhealthy merely because its shortened deadline hit.
    if (error instanceof SearchTimeout && timeoutMs < PRIMARY_TIMEOUT_MS) {
      console.warn('[innertube] request budget exhausted', { timeoutMs })
      return null
    }
    const denied = e?.status === 403 || e?.statusCode === 403 || /status code 403\b/i.test(e?.message || '')
    if (generation === epoch) {
      consecutiveFailures++
      if (probe || consecutiveFailures >= 3) {
        generation++ // Ignore late completions from before the cooldown.
        blockedUntil = Date.now() + (denied ? DENIED_COOLDOWN_MS : TIMEOUT_COOLDOWN_MS)
        innertubePromise = null
        console.warn('[innertube] paused', { cooldownMs: denied ? DENIED_COOLDOWN_MS : TIMEOUT_COOLDOWN_MS })
      }
    }
    console.warn(`[innertube] ${denied ? '403' : error instanceof SearchTimeout ? 'timeout' : 'failed'} after ${Date.now() - start}ms`)
    return null
  } finally {
    if (probe) probing = false
  }
}

async function backup(query: string, limit: number, timeoutMs: number, signal: AbortSignal): Promise<ProviderResult> {
  if (signal.aborted || backupInFlight >= MAX_BACKUP_INFLIGHT || Date.now() < backupBlockedUntil || backupProbing || timeoutMs < MIN_BACKUP_BUDGET_MS) {
    return null
  }
  const probe = backupBlockedUntil !== 0
  if (probe) backupProbing = true
  backupInFlight++
  const started = Date.now()
  try {
    const result = await searchBackup(query, limit, timeoutMs, signal)
    if (signal.aborted) return null
    backupFailures = backupBlockedUntil = 0
    return result
  } catch (error) {
    if (signal.aborted) return null
    if ((error as Error)?.message === 'YouTube search timeout' && timeoutMs < BACKUP_TIMEOUT_MS) {
      console.warn('[yt-search] request budget exhausted', { timeoutMs })
      return null
    }
    backupFailures++
    if (probe || backupFailures >= 2) backupBlockedUntil = Date.now() + TIMEOUT_COOLDOWN_MS
    console.warn('[yt-search] unavailable:', (error as Error)?.message ?? error, { durationMs: Date.now() - started, backupInFlight })
    return null
  } finally {
    // runYtSearch settles only after its worker has terminated.
    backupInFlight--
    if (probe) backupProbing = false
  }
}

function combine(first: ProviderResult, second: ProviderResult): YoutubeSearchResult {
  if (first?.videos.length) return first
  if (second?.videos.length) return second
  // A failed source plus an empty source is inconclusive; do not negative-cache.
  return first && second ? { videos: [] } : unavailable()
}

type Pending = { grant: () => void }
type SharedSearch = {
  controller: AbortController
  promise: Promise<YoutubeSearchResult>
  subscribers: number
  settled: boolean
}
const pending: Pending[] = []
const sharedSearches = new Map<string, SharedSearch>()

function releaseSearch() {
  const next = pending.shift()
  if (next) next.grant()
  else activeSearches--
}

function acquireSearch(deadline: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted || deadline <= Date.now()) return Promise.resolve(false)
  if (activeSearches < MAX_SEARCH_INFLIGHT) {
    activeSearches++
    return Promise.resolve(true)
  }
  if (pending.length >= MAX_PENDING_SEARCHES) return Promise.resolve(false)
  return new Promise(resolve => {
    let finished = false
    let timer: ReturnType<typeof setTimeout>
    const finish = (granted: boolean) => {
      if (finished) return
      finished = true
      clearTimeout(timer)
      signal.removeEventListener('abort', onAbort)
      if (!granted) {
        const index = pending.indexOf(entry)
        if (index !== -1) pending.splice(index, 1)
      }
      resolve(granted)
    }
    const entry: Pending = { grant: () => finish(true) }
    const onAbort = () => finish(false)
    timer = setTimeout(onAbort, Math.max(0, deadline - Date.now()))
    pending.push(entry)
    signal.addEventListener('abort', onAbort, { once: true })
    if (signal.aborted) onAbort()
  })
}

async function performSearch(query: string, limit: number, deadline: number, signal: AbortSignal): Promise<YoutubeSearchResult> {
  if (!await acquireSearch(deadline, signal)) {
    if (!signal.aborted) console.warn('[youtube-search] admission expired or busy', { activeSearches, queued: pending.length })
    return unavailable()
  }
  const remaining = (cap: number) => Math.min(cap, Math.max(0, deadline - Date.now()))
  try {
    if (signal.aborted || remaining(PRIMARY_TIMEOUT_MS) < MIN_PRIMARY_BUDGET_MS) return unavailable()
    if (probing || Date.now() < blockedUntil || primaryInFlight >= MAX_PRIMARY_INFLIGHT) {
      const result = await backup(query, limit, remaining(BACKUP_TIMEOUT_MS), signal)
      return !signal.aborted && result?.videos.length ? result : unavailable()
    }

    probing = blockedUntil !== 0
    const first = await primary(query, limit, probing, remaining(PRIMARY_TIMEOUT_MS), signal)
    if (signal.aborted) return unavailable()
    if (first?.videos.length) return first
    // No hedging. Cancellation of an obsolete query must not start fallback.
    const second = await backup(query, limit, remaining(BACKUP_TIMEOUT_MS), signal)
    return signal.aborted ? unavailable() : combine(first, second)
  } finally {
    releaseSearch()
  }
}

export function searchYoutube(query: string, options: { limit?: number; signal?: AbortSignal } = {}): Promise<YoutubeSearchResult> {
  const { signal } = options
  if (signal?.aborted) return Promise.resolve(unavailable())
  const limit = Math.min(Math.max(options.limit ?? DEFAULT_LIMIT, 1), 30)
  const normalized = restoreVietnameseDiacritics(query.trim().replace(/\s+/g, ' '))
  const key = JSON.stringify([normalized.toLowerCase(), limit])
  let shared = sharedSearches.get(key)
  if (!shared) {
    const controller = new AbortController()
    const promise = performSearch(normalized, limit, Date.now() + SEARCH_BUDGET_MS, controller.signal)
    const entry: SharedSearch = { controller, promise, subscribers: 0, settled: false }
    const finish = () => {
      entry.settled = true
      if (sharedSearches.get(key) === entry) sharedSearches.delete(key)
    }
    sharedSearches.set(key, entry)
    void promise.then(finish, finish)
    shared = entry
  }
  const entry = shared
  entry.subscribers++
  return new Promise((resolve, reject) => {
    let finished = false
    const release = () => {
      if (finished) return false
      finished = true
      signal?.removeEventListener('abort', onAbort)
      entry.subscribers--
      if (!entry.settled && entry.subscribers === 0) {
        if (sharedSearches.get(key) === entry) sharedSearches.delete(key)
        entry.controller.abort()
      }
      return true
    }
    const onAbort = () => { if (release()) resolve(unavailable()) }
    signal?.addEventListener('abort', onAbort, { once: true })
    void entry.promise.then(
      value => { if (release()) resolve(value) },
      error => { if (release()) reject(error) }
    )
    if (signal?.aborted) onAbort()
  })
}

async function searchBackup(normalizedQuery: string, limit: number, timeoutMs: number, signal: AbortSignal): Promise<YoutubeSearchResult> {
  const start = Date.now()
  const ytsResult = await runYtSearch(normalizedQuery, timeoutMs, signal)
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
