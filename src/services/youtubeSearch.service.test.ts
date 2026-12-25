jest.mock('youtubei.js', () => ({
  Innertube: {
    create: jest.fn()
  }
}))
jest.mock('./ytSearchWorker.service', () => ({ runYtSearch: jest.fn() }))

let create: jest.Mock
let fallback: jest.Mock
let search: jest.Mock
let searchYoutube: typeof import('./youtubeSearch.service').searchYoutube

beforeEach(() => {
  jest.resetModules()
  create = require('youtubei.js').Innertube.create
  fallback = require('./ytSearchWorker.service').runYtSearch
  search = jest.fn()
  create.mockResolvedValue({ search })
  searchYoutube = require('./youtubeSearch.service').searchYoutube
})

it('uses Innertube first and keeps a numbered music title', async () => {
  search.mockResolvedValue({
    videos: [
      {
        video_id: 'fRAr0pj0gGE',
        title: 'Rhymastic - Yêu 5',
        duration: { seconds: 250 },
        author: { name: 'Rhymastic' },
        best_thumbnail: { url: 'https://example.com/thumb.jpg' }
      }
    ]
  })
  const result = await searchYoutube('yeu 5 music')
  expect(search).toHaveBeenCalledWith('yêu 5 music', { type: 'video' })
  expect(result.videos[0]).toMatchObject({ videoId: 'fRAr0pj0gGE', title: 'Rhymastic - Yêu 5', seconds: 250 })
  expect(fallback).not.toHaveBeenCalled()
})

it('parses localized abbreviated Innertube view counts before ranking', async () => {
  search.mockResolvedValue({
    videos: [
      { video_id: 'millions', title: 'Định Mệnh', duration: { seconds: 200 }, view_count: { text: '1,2 Tr lượt xem' } },
      { video_id: 'thousands', title: 'Định Mệnh', duration: { seconds: 200 }, view_count: { text: '45 N lượt xem' } },
      { video_id: 'full', title: 'Định Mệnh', duration: { seconds: 200 }, view_count: { text: '12.345.678 lượt xem' } }
    ]
  })
  expect((await searchYoutube('dinh menh music')).videos.map((v) => v.views)).toEqual([1200000, 45000, 12345678])
})

it('falls back to yt-search if Innertube rejects', async () => {
  search.mockRejectedValue(new Error('Innertube unavailable'))
  fallback.mockResolvedValue({
    videos: [{ type: 'video', videoId: 'fRAr0pj0gGE', title: 'Yêu 5', seconds: 250, views: 42 }]
  })
  const result = await searchYoutube('yeu 5')
  expect(result.videos[0].videoId).toBe('fRAr0pj0gGE')
  expect(fallback).toHaveBeenCalled()
})

afterEach(() => {
  jest.useRealTimers()
  jest.restoreAllMocks()
})

it('waits for a healthy primary instead of hedging after 900ms', async () => {
  jest.useFakeTimers()
  search.mockImplementation(() => new Promise(resolve => setTimeout(() => resolve({
    videos: [{ video_id: 'late', title: 'test', duration: 200 }]
  }), 1100)))
  fallback.mockResolvedValue({ videos: [] })
  const result = searchYoutube('test')
  await jest.advanceTimersByTimeAsync(1100)
  expect(fallback).not.toHaveBeenCalled()
  expect((await result).videos[0].videoId).toBe('late')
})

it('starts backup only after the primary hard deadline', async () => {
  jest.useFakeTimers()
  search.mockReturnValue(new Promise(() => {}))
  fallback.mockResolvedValue({ videos: [{ type: 'video', videoId: 'fRAr0pj0gGE', title: 'Yêu 5', seconds: 250 }] })
  const result = searchYoutube('yeu 5')
  await jest.advanceTimersByTimeAsync(3499)
  expect(fallback).not.toHaveBeenCalled()
  await jest.advanceTimersByTimeAsync(1)
  expect(fallback).toHaveBeenCalledTimes(1)
  expect((await result).videos[0].videoId).toBe('fRAr0pj0gGE')
})

it('skips repeated 403s for five minutes, then allows only one recovery probe', async () => {
  jest.useFakeTimers()
  search.mockRejectedValue(new Error('failed with status code 403'))
  fallback.mockResolvedValue({ videos: [] })
  for (let i = 0; i < 4; i++) await searchYoutube('test ' + i)
  expect(search).toHaveBeenCalledTimes(3)
  expect(fallback).toHaveBeenCalledTimes(4)
  await jest.advanceTimersByTimeAsync(300000)
  search.mockResolvedValue({ videos: [{ video_id: 'success', title: 'test', duration: 200 }] })
  await Promise.all([searchYoutube('probe'), searchYoutube('other')])
  expect(search).toHaveBeenCalledTimes(4)
  await searchYoutube('healthy')
  expect(search).toHaveBeenCalledTimes(5)
})

const primaryVideo = { videos: [{ video_id: 'primary', title: 'Test song', duration: 180 }] }
const backupVideo = { videos: [{ type: 'video', videoId: 'backup', title: 'Test song', seconds: 180 }] }

it('starts fallback immediately when primary returns empty', async () => {
  search.mockResolvedValue({ videos: [] })
  fallback.mockResolvedValue(backupVideo)
  const result = await searchYoutube('test')
  expect(result.videos[0].videoId).toBe('backup')
  expect(fallback).toHaveBeenCalledWith('test', expect.any(Number), expect.any(AbortSignal))
})

it('treats two successful empty results as a genuine empty answer', async () => {
  search.mockResolvedValue({ videos: [] })
  fallback.mockResolvedValue({ videos: [] })
  expect(await searchYoutube('test')).toEqual({ videos: [] })
})

it('retries initialization after the old promise times out and ignores its late failure', async () => {
  jest.useFakeTimers()
  let rejectOld!: (error: Error) => void
  create.mockImplementationOnce(() => new Promise((_, reject) => { rejectOld = reject }))
  fallback.mockResolvedValue(backupVideo)
  const first = searchYoutube('stuck init')
  await jest.advanceTimersByTimeAsync(3000)
  expect((await first).videos[0].videoId).toBe('backup')
  search.mockResolvedValue(primaryVideo)
  expect((await searchYoutube('recovered')).videos[0].videoId).toBe('primary')
  expect(create).toHaveBeenCalledTimes(2)
  rejectOld(new Error('late failure'))
  await jest.advanceTimersByTimeAsync(0)
  expect((await searchYoutube('next')).videos[0].videoId).toBe('primary')
  expect(create).toHaveBeenCalledTimes(2)
})

it('abort signal reaches actual Innertube custom fetch at deadline and releases capacity', async () => {
  jest.useFakeTimers()
  const signals: AbortSignal[] = []
  jest.spyOn(global, 'fetch').mockImplementation((_input, init) => new Promise((_, reject) => {
    const signal = init!.signal!
    signals.push(signal)
    signal.addEventListener('abort', () => reject(signal.reason), { once: true })
  }))
  create.mockImplementation(({ fetch }: { fetch: typeof global.fetch }) => Promise.resolve({
    search: () => fetch('https://example.invalid/mock').then(() => primaryVideo)
  }))
  fallback.mockResolvedValue(backupVideo)
  const first = searchYoutube('stalled fetch')
  await jest.advanceTimersByTimeAsync(3499)
  expect(fallback).not.toHaveBeenCalled()
  expect(signals[0].aborted).toBe(false)
  await jest.advanceTimersByTimeAsync(1)
  expect((await first).videos[0].videoId).toBe('backup')
  expect(signals[0].aborted).toBe(true)
  // The settled I/O releases its slot; a new request can use the healthy mock.
  const next = searchYoutube('next')
  await jest.advanceTimersByTimeAsync(3500)
  expect((await next).videos[0].videoId).toBe('backup')
  expect(signals).toHaveLength(2)
  expect(signals[1].aborted).toBe(true)
})

it('bounds in-flight primary requests even when a provider ignores abort', async () => {
  jest.useFakeTimers()
  search.mockImplementation(() => new Promise(() => {}))
  fallback.mockResolvedValue(backupVideo)
  for (let i = 0; i < 6; i++) {
    const request = searchYoutube('query ' + i)
    await jest.advanceTimersByTimeAsync(3500)
    expect((await request).videos[0].videoId).toBe('backup')
  }
  expect(search).toHaveBeenCalledTimes(3)
  expect(fallback).toHaveBeenCalledTimes(6)
})

it('opens timeout cooldown and allows only one healthy probe after expiry', async () => {
  jest.useFakeTimers()
  const underlying: ((value: typeof primaryVideo) => void)[] = []
  search.mockImplementation(() => new Promise(resolve => { underlying.push(resolve) }))
  fallback.mockResolvedValue(backupVideo)
  for (let i = 0; i < 3; i++) {
    const request = searchYoutube('stall ' + i)
    await jest.advanceTimersByTimeAsync(3500)
    await request
    // A late completion releases network capacity, but cannot reset circuit state.
    underlying[i](primaryVideo)
    await jest.advanceTimersByTimeAsync(0)
  }
  expect((await searchYoutube('in cooldown')).videos[0].videoId).toBe('backup')
  expect(search).toHaveBeenCalledTimes(3)
  await jest.advanceTimersByTimeAsync(30000)
  search.mockResolvedValue(primaryVideo)
  const result = await Promise.all([searchYoutube('probe'), searchYoutube('parallel')])
  expect(result.map(r => r.videos[0].videoId)).toEqual(['primary', 'backup'])
  expect(search).toHaveBeenCalledTimes(4)
  expect((await searchYoutube('healthy')).videos[0].videoId).toBe('primary')
  expect(search).toHaveBeenCalledTimes(5)
})

it('returns unavailable when both fail and recovers after worker errors', async () => {
  jest.useFakeTimers()
  search.mockRejectedValue(new Error('primary failure'))
  fallback.mockRejectedValueOnce(new Error('YouTube search timeout'))
    .mockRejectedValueOnce(new Error('http status: 302'))
    .mockResolvedValue(backupVideo)
  expect(await searchYoutube('backup timeout')).toEqual({ videos: [], unavailable: true })
  expect(await searchYoutube('backup error')).toEqual({ videos: [], unavailable: true })
  expect(await searchYoutube('both in cooldown')).toEqual({ videos: [], unavailable: true })
  expect(fallback).toHaveBeenCalledTimes(2)
  await jest.advanceTimersByTimeAsync(30_000)
  expect((await searchYoutube('probe')).videos[0].videoId).toBe('backup')
})

it('coalesces seven identical normalized searches into one upstream call', async () => {
  jest.useFakeTimers()
  search.mockImplementation(() => new Promise(resolve => setTimeout(() => resolve(primaryVideo), 100)))
  const calls = Array.from({ length: 7 }, (_, i) => searchYoutube(i % 2 ? '  TEST   song ' : 'test song'))
  await jest.advanceTimersByTimeAsync(100)
  expect((await Promise.all(calls)).every(r => r.videos[0].videoId === 'primary')).toBe(true)
  expect(search).toHaveBeenCalledTimes(1)
  expect(fallback).not.toHaveBeenCalled()
})

it('serves seven distinct healthy room searches with a maximum of three active providers', async () => {
  jest.useFakeTimers()
  let active = 0
  let peak = 0
  search.mockImplementation(() => {
    active++
    peak = Math.max(peak, active)
    return new Promise(resolve => setTimeout(() => { active--; resolve(primaryVideo) }, 400))
  })
  const calls = Array.from({ length: 7 }, (_, i) => searchYoutube('room ' + i))
  await jest.advanceTimersByTimeAsync(1200)
  expect((await Promise.all(calls)).every(r => r.videos.length === 1)).toBe(true)
  expect(peak).toBe(3)
  expect(search).toHaveBeenCalledTimes(7)
  expect(fallback).not.toHaveBeenCalled()
})

it('keeps every distinct room within a single 6500ms budget under simultaneous outages', async () => {
  jest.useFakeTimers()
  search.mockReturnValue(new Promise(() => {}))
  fallback.mockImplementation((_query, timeoutMs) => new Promise((_, reject) => {
    setTimeout(() => reject(new Error('YouTube search timeout')), timeoutMs)
  }))
  const calls = Array.from({ length: 7 }, (_, i) => searchYoutube('outage ' + i))
  await jest.advanceTimersByTimeAsync(3500)
  expect(fallback).toHaveBeenCalledTimes(3)
  await jest.advanceTimersByTimeAsync(3000)
  const results = await Promise.all(calls)
  expect(results.every(r => r.unavailable && r.videos.length === 0)).toBe(true)
  expect(search).toHaveBeenCalledTimes(3)
  expect(fallback).toHaveBeenCalledTimes(3)
})


it('cancellation by one subscriber does not kill another room’s shared search', async () => {
  jest.useFakeTimers()
  search.mockImplementation(() => new Promise(resolve => setTimeout(() => resolve(primaryVideo), 300)))
  const a = new AbortController()
  const b = new AbortController()
  const one = searchYoutube('fixture shared', { signal: a.signal })
  const two = searchYoutube('fixture shared', { signal: b.signal })
  await jest.advanceTimersByTimeAsync(100)
  a.abort()
  expect(await one).toEqual({ videos: [], unavailable: true })
  await jest.advanceTimersByTimeAsync(200)
  expect((await two).videos[0].videoId).toBe('primary')
  expect(search).toHaveBeenCalledTimes(1)
  expect(fallback).not.toHaveBeenCalled()
})

it('cancels actual primary fetch when the last subscriber leaves, never calls backup, and recovers immediately', async () => {
  jest.useFakeTimers()
  const signals: AbortSignal[] = []
  jest.spyOn(global, 'fetch').mockImplementation((_input, init) => new Promise((_, reject) => {
    const signal = init!.signal!
    signals.push(signal)
    signal.addEventListener('abort', () => reject(signal.reason), { once: true })
  }))
  create.mockImplementation(({ fetch }: { fetch: typeof global.fetch }) => Promise.resolve({
    search: (query: string) => query.includes('obsolete')
      ? fetch('https://example.invalid/mock').then(() => primaryVideo)
      : Promise.resolve(primaryVideo)
  }))
  const a = new AbortController()
  const b = new AbortController()
  const first = searchYoutube('obsolete query', { signal: a.signal })
  const second = searchYoutube('obsolete query', { signal: b.signal })
  await jest.advanceTimersByTimeAsync(50)
  a.abort()
  expect(signals[0].aborted).toBe(false)
  b.abort()
  await jest.advanceTimersByTimeAsync(0)
  expect(signals[0].aborted).toBe(true)
  expect(await first).toEqual({ videos: [], unavailable: true })
  expect(await second).toEqual({ videos: [], unavailable: true })
  expect(fallback).not.toHaveBeenCalled()
  expect((await searchYoutube('fresh query')).videos[0].videoId).toBe('primary')
})

it('removes obsolete queued work without using a provider slot', async () => {
  jest.useFakeTimers()
  search.mockImplementation(() => new Promise(resolve => setTimeout(() => resolve(primaryVideo), 300)))
  const active = Array.from({ length: 3 }, (_, i) => searchYoutube('active ' + i))
  const obsolete = new AbortController()
  const queued = searchYoutube('obsolete queued', { signal: obsolete.signal })
  const fresh = searchYoutube('fresh queued')
  await jest.advanceTimersByTimeAsync(20)
  obsolete.abort()
  expect(await queued).toEqual({ videos: [], unavailable: true })
  await jest.advanceTimersByTimeAsync(600)
  await Promise.all(active)
  expect((await fresh).videos[0].videoId).toBe('primary')
  expect(search).toHaveBeenCalledTimes(4)
  expect(search.mock.calls.some(([q]) => q === 'obsolete queued')).toBe(false)
})

it('aborts the backup worker only when all subscribers leave, and does not count cancellation as outage', async () => {
  jest.useFakeTimers()
  search.mockRejectedValue(new Error('primary transient'))
  let workerSignal: AbortSignal | undefined
  fallback.mockImplementationOnce((_q, _ms, signal: AbortSignal) => new Promise((_, reject) => {
    workerSignal = signal
    signal.addEventListener('abort', () => reject(Error('Search cancelled')), { once: true })
  })).mockResolvedValue(backupVideo)
  const a = new AbortController()
  const b = new AbortController()
  const first = searchYoutube('fixture old', { signal: a.signal })
  const second = searchYoutube('fixture old', { signal: b.signal })
  await jest.advanceTimersByTimeAsync(10)
  a.abort()
  expect(workerSignal?.aborted).toBe(false)
  b.abort()
  await jest.advanceTimersByTimeAsync(0)
  expect(workerSignal?.aborted).toBe(true)
  expect(await first).toEqual({ videos: [], unavailable: true })
  expect(await second).toEqual({ videos: [], unavailable: true })
  expect((await searchYoutube('fixture retry')).videos[0].videoId).toBe('backup')
})

it('repeated user cancellations never open the primary circuit', async () => {
  jest.useFakeTimers()
  jest.spyOn(global, 'fetch').mockImplementation((_input, init) => new Promise((_, reject) => {
    const signal = init!.signal!
    signal.addEventListener('abort', () => reject(signal.reason), { once: true })
  }))
  create.mockImplementation(({ fetch }: { fetch: typeof global.fetch }) => Promise.resolve({
    search: (query: string) => query.startsWith('abandoned')
      ? fetch('https://example.invalid/mock').then(() => primaryVideo)
      : Promise.resolve(primaryVideo)
  }))
  for (let i = 0; i < 6; i++) {
    const controller = new AbortController()
    const pending = searchYoutube('abandoned fixture ' + i, { signal: controller.signal })
    await jest.advanceTimersByTimeAsync(20)
    controller.abort()
    await jest.advanceTimersByTimeAsync(0)
    expect(await pending).toEqual({ videos: [], unavailable: true })
  }
  expect((await searchYoutube('fixture healthy')).videos[0].videoId).toBe('primary')
  expect(fallback).not.toHaveBeenCalled()
})

it('does not open the provider circuit for deadlines shortened by queue waiting', async () => {
  jest.useFakeTimers()
  jest.spyOn(global, 'fetch').mockImplementation((_input, init) => new Promise((_, reject) => {
    const signal = init!.signal!
    signal.addEventListener('abort', () => reject(signal.reason), { once: true })
  }))
  const timedSearch = jest.fn((query: string, fetchFromClient: typeof fetch) => {
    if (query.startsWith('occupy')) return new Promise(resolve => setTimeout(() => resolve(primaryVideo), 3200))
    if (query.startsWith('queued')) return fetchFromClient('https://example.invalid/queued').then(() => primaryVideo)
    return Promise.resolve(primaryVideo)
  })
  create.mockImplementation(({ fetch }: { fetch: typeof global.fetch }) => Promise.resolve({
    search: (query: string) => timedSearch(query, fetch)
  }))
  const occupying = Array.from({ length: 3 }, (_, i) => searchYoutube('occupy ' + i))
  const queued = Array.from({ length: 3 }, (_, i) => searchYoutube('queued ' + i))
  await jest.advanceTimersByTimeAsync(6500)
  expect((await Promise.all(occupying)).every(r => r.videos.length === 1)).toBe(true)
  expect((await Promise.all(queued)).every(r => r.unavailable)).toBe(true)
  expect((await searchYoutube('fresh healthy')).videos[0].videoId).toBe('primary')
  expect(timedSearch).toHaveBeenCalledTimes(7)
  expect(fallback).not.toHaveBeenCalled()
})

it('does not disable the backup for timeouts caused only by remaining request budget', async () => {
  jest.useFakeTimers()
  search.mockImplementationOnce(() => new Promise(() => {}))
    .mockImplementationOnce(() => new Promise(() => {}))
    .mockRejectedValue(new Error('primary transient'))
  fallback.mockImplementationOnce((_query, ms) => new Promise((_, reject) => setTimeout(() => reject(new Error('YouTube search timeout')), ms)))
    .mockImplementationOnce((_query, ms) => new Promise((_, reject) => setTimeout(() => reject(new Error('YouTube search timeout')), ms)))
    .mockResolvedValue(backupVideo)
  for (let i = 0; i < 2; i++) {
    const result = searchYoutube('fixture limited budget ' + i)
    await jest.advanceTimersByTimeAsync(6500)
    expect((await result).unavailable).toBe(true)
  }
  expect((await searchYoutube('fixture recovered fallback')).videos[0].videoId).toBe('backup')
  expect(fallback).toHaveBeenCalledTimes(3)
})
