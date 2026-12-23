jest.mock('youtubei.js', () => ({
  Innertube: {
    create: jest.fn()
  }
}))
jest.mock('yt-search', () => ({ __esModule: true, default: { search: jest.fn() } }))

let create: jest.Mock
let fallback: jest.Mock
let search: jest.Mock
let searchYoutube: typeof import('./youtubeSearch.service').searchYoutube

beforeEach(() => {
  jest.resetModules()
  create = require('youtubei.js').Innertube.create
  fallback = require('yt-search').default.search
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

it('does not let an empty backup replace a late primary result', async () => {
  jest.useFakeTimers()
  search.mockImplementation(() => new Promise(resolve => setTimeout(() => resolve({
    videos: [{ video_id: 'late', title: 'test', duration: 200 }]
  }), 1100)))
  fallback.mockResolvedValue({ videos: [] })
  const result = searchYoutube('test')
  await jest.advanceTimersByTimeAsync(1100)
  expect(fallback).toHaveBeenCalledTimes(1)
  expect((await result).videos[0].videoId).toBe('late')
})

it('starts backup after 900ms of silence without waiting for a stuck primary', async () => {
  jest.useFakeTimers()
  search.mockReturnValue(new Promise(() => {}))
  fallback.mockResolvedValue({ videos: [{ type: 'video', videoId: 'fRAr0pj0gGE', title: 'Yêu 5', seconds: 250 }] })
  const result = searchYoutube('yeu 5')
  await jest.advanceTimersByTimeAsync(899)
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
  expect(fallback).toHaveBeenCalledWith(expect.objectContaining({ query: 'test', MAX_RETRY_ATTEMPTS: 1 }))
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
  await jest.advanceTimersByTimeAsync(900)
  expect((await first).videos[0].videoId).toBe('backup')
  await jest.advanceTimersByTimeAsync(2100)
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
  await jest.advanceTimersByTimeAsync(900)
  expect((await first).videos[0].videoId).toBe('backup')
  expect(signals[0].aborted).toBe(false)
  await jest.advanceTimersByTimeAsync(3100)
  expect(signals[0].aborted).toBe(true)
  // The settled I/O releases its slot; a new request can use the healthy mock.
  const next = searchYoutube('next')
  await jest.advanceTimersByTimeAsync(4000)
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
    await jest.advanceTimersByTimeAsync(4000)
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
    await jest.advanceTimersByTimeAsync(4000)
    await request
    // A late completion releases network capacity, but cannot reset circuit state.
    underlying[i](primaryVideo)
    await jest.advanceTimersByTimeAsync(0)
  }
  expect((await searchYoutube('in cooldown')).videos[0].videoId).toBe('backup')
  expect(search).toHaveBeenCalledTimes(3)
  await jest.advanceTimersByTimeAsync(300000)
  search.mockResolvedValue(primaryVideo)
  const result = await Promise.all([searchYoutube('probe'), searchYoutube('parallel')])
  expect(result.map(r => r.videos[0].videoId)).toEqual(['primary', 'backup'])
  expect(search).toHaveBeenCalledTimes(4)
  expect((await searchYoutube('healthy')).videos[0].videoId).toBe('primary')
  expect(search).toHaveBeenCalledTimes(5)
})

it('returns unavailable instead of throwing when backup times out or rejects', async () => {
  jest.useFakeTimers()
  search.mockRejectedValue(new Error('primary failure'))
  fallback.mockReturnValueOnce(new Promise(() => {})).mockRejectedValueOnce(new Error('backup failure'))
  const request = searchYoutube('backup timeout')
  await jest.advanceTimersByTimeAsync(6000)
  expect(await request).toEqual({ videos: [], unavailable: true })
  expect(await searchYoutube('backup error')).toEqual({ videos: [], unavailable: true })
})

it('caps non-cancellable backup I/O and does not start more on wrapper timeout', async () => {
  jest.useFakeTimers()
  search.mockRejectedValue(new Error('primary failure'))
  fallback.mockReturnValue(new Promise(() => {}))
  for (let i = 0; i < 6; i++) {
    const request = searchYoutube('slow backup ' + i)
    await jest.advanceTimersByTimeAsync(6000)
    expect(await request).toEqual({ videos: [], unavailable: true })
  }
  expect(fallback).toHaveBeenCalledTimes(3)
})
