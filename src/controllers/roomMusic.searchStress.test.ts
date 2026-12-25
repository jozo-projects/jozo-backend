import express from 'express'
import { createServer, Server } from 'node:http'
import { performance } from 'node:perf_hooks'

jest.mock('youtubei.js', () => ({ Innertube: { create: jest.fn() } }))
jest.mock('~/services/ytSearchWorker.service', () => ({
  ...jest.requireActual('~/services/ytSearchWorker.service'),
  runYtSearch: jest.fn()
}))
jest.mock('~/services/redis.service', () => ({
  __esModule: true, default: { get: jest.fn(), setex: jest.fn(), exists: jest.fn(), del: jest.fn() }
}))
jest.mock('~/services/roomMusic.service', () => ({ roomMusicServices: {} }))
jest.mock('~/services/roomSchedule.service', () => ({ roomScheduleService: {} }))
jest.mock('~/services/song.service', () => ({
  songService: { searchSongs: jest.fn(), getSavedSongsByVideoIds: jest.fn().mockResolvedValue({}),
    computeMatchScore: jest.fn().mockReturnValue({ recall: 1, match_score: 100 }) }
}))
jest.mock('~/services/songPruneJob.service', () => ({ songPruneJobService: {} }))
jest.mock('~/services/server.service', () => ({ __esModule: true, default: {} }))
jest.mock('~/utils/common', () => ({ fetchVideoInfo: jest.fn() }))

type Mode = 'healthy' | 'mixed' | 'outage'
type Sample = { status: number; ms: number; cached: boolean; count: number }
const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))
const servers: Server[] = []
let mode: Mode
let providerCalls: Record<string, number>, peak: number, aborted: number
let activeSockets: Set<object>
let httpBase: string
let cache: Map<string, string>

async function listen(server: Server): Promise<string> {
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  servers.push(server)
  return 'http://127.0.0.1:' + (server.address() as { port: number }).port
}
function report(label: string, results: Sample[], extra: Record<string, unknown> = {}) {
  const sorted = results.map(r => r.ms).sort((a, b) => a - b)
  const percentile = (p: number) => Math.round(sorted[Math.max(0, Math.ceil(sorted.length * p) - 1)])
  console.info('[stress]', JSON.stringify({ label, total: results.length,
    ok: results.filter(r => r.status === 200 && r.count > 0).length,
    unavailable: results.filter(r => r.status === 503).length,
    cached: results.filter(r => r.cached).length, p50: percentile(.5), p95: percentile(.95),
    max: percentile(1), ...extra }))
}
async function call(lane: 'local' | 'remote', q: string, signal?: AbortSignal): Promise<Sample> {
  const started = performance.now()
  const response = await fetch(httpBase + '/room-music/search-songs/' + lane + '?' + new URLSearchParams({ q, limit: '30' }), {
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(9500)]) : AbortSignal.timeout(9500)
  })
  const body = await response.json() as { result?: { cached?: boolean; songs?: unknown[] } }
  return { status: response.status, ms: performance.now() - started, cached: !!body.result?.cached, count: body.result?.songs?.length ?? 0 }
}
beforeEach(async () => {
  jest.resetModules()
  mode = 'healthy'
  activeSockets = new Set()
  peak = aborted = 0
  providerCalls = { primary: 0, backup: 0 }
  cache = new Map()
  jest.spyOn(console, 'warn').mockImplementation(() => {})
  jest.spyOn(console, 'error').mockImplementation(() => {})
  // Keep the socket set and counters scoped to this fixture instance. An old
  // server's asynchronous close event must never decrement the next test.
  const fixtureSockets = activeSockets
  const fixtureCalls = providerCalls
  const upstream = await listen(createServer((req, res) => {
    const path = new URL(req.url!, 'http://127.0.0.1')
    const provider = path.pathname.slice(1)
    fixtureCalls[provider]++
    const index = fixtureCalls[provider]
    fixtureSockets.add(res)
    if (activeSockets === fixtureSockets) peak = Math.max(peak, fixtureSockets.size)
    const delay = mode === 'outage' ? (provider === 'primary' ? 12000 : index % 2 === 0 ? 12000 : 250)
      : mode === 'mixed' ? (provider === 'primary' && index % 5 === 0 ? 4600 :
        provider === 'backup' ? 900 + ((index * 137) % 700) : 350 + ((index * 137) % 400))
      : 350 + ((index * 137) % 400)
    const timer = setTimeout(() => {
      if (mode === 'mixed' && provider === 'primary' && index % 4 === 0) {
        res.writeHead(503).end()
        return
      }
      if (mode === 'outage' && provider === 'backup') {
        res.writeHead(302, { location: '/test-redirect' }).end()
        return
      }
      const id = 'fixture' + index.toString().padStart(4, '0')
      const output = provider === 'primary'
        ? { videos: [{ video_id: id, title: 'Fixture video ' + index, duration: 180 }] }
        : { videos: [{ type: 'video', videoId: id, title: 'Fixture video ' + index, seconds: 180 }] }
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify(output))
    }, delay)
    res.once('close', () => {
      clearTimeout(timer)
      fixtureSockets.delete(res)
      if (activeSockets === fixtureSockets && !res.writableEnded) aborted++
    })
  }))
  const create = require('youtubei.js').Innertube.create as jest.Mock
  create.mockImplementation(async ({ fetch: fetchFromService }: { fetch: typeof fetch }) => ({
    search: async (query: string) => {
      const result = await fetchFromService(upstream + '/primary?q=' + encodeURIComponent(query))
      return result.json()
    }
  }))
  const { runYtSearch, runBoundedWorker } = require('~/services/ytSearchWorker.service')
  // Run the same production worker boundary against a local HTTP fixture,
  // with the same failure/deadline behavior, without reaching YouTube.
  runYtSearch.mockImplementation((query: string, timeout: number, signal?: AbortSignal) => runBoundedWorker(`
    const { parentPort, workerData } = require('node:worker_threads')
    fetch(workerData.url, { redirect: 'manual' }).then(async res => {
      if (!res.ok) throw Error('http status: ' + res.status)
      parentPort.postMessage({ ok: true, value: await res.json() })
    }).catch(e => parentPort.postMessage({ ok: false, error: e.message }))
  `, { url: upstream + '/backup?q=' + encodeURIComponent(query) }, timeout, signal))
  const redis = require('~/services/redis.service').default
  redis.get.mockImplementation(async (key: string) => cache.get(key) ?? null)
  redis.setex.mockImplementation(async (key: string, _ttl: number, value: string) => { cache.set(key, value); return 'OK' })
  require('~/services/song.service').songService.searchSongs.mockImplementation(async (query: string) => {
    await sleep(40)
    return [{ video_id: 'local000001', title: 'Fixture local: ' + query, duration: 180, author: 'Fixture' }]
  })
  const { searchLocalSongs, searchRemoteSongs } = require('./roomMusic.controller')
  const app = express().get('/room-music/search-songs/local', searchLocalSongs)
    .get('/room-music/search-songs/remote', searchRemoteSongs)
    .use((error: any, _req: any, res: any, _next: any) => res.status(error.status ?? 500).json({ message: error.message }))
  httpBase = await listen(createServer(app))
})
afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
  jest.restoreAllMocks()
})
jest.setTimeout(60_000)

test('20 rooms submit different searches at the same instant, local lookup stays responsive', async () => {
  const queries = Array.from({ length: 20 }, (_, i) => 'fixture room ' + i)
  const [remote, local] = await Promise.all([
    Promise.all(queries.map(q => call('remote', q))),
    Promise.all(queries.map(q => call('local', q)))
  ])
  report('20 distinct simultaneous remote', remote, { providerCalls, peak })
  report('20 simultaneous local', local)
  expect(remote.every(r => r.status === 200 && r.count > 0)).toBe(true)
  expect(local.every(r => r.status === 200 && r.ms < 1500)).toBe(true)
  expect(peak).toBeLessThanOrEqual(3)
  expect(providerCalls.backup).toBe(0)
  expect(Math.max(...remote.map(r => r.ms))).toBeLessThan(8000)
})

test('20 active rooms, 3 typing bursts each, repeated queries and cache hit traffic', async () => {
  const jobs = Array.from({ length: 20 }, (_, room) => Array.from({ length: 3 }, (_, wave) => {
    // A new query after a 1.2s remote gate, including common terms and distinct terms.
    const query = wave === 0 ? 'fixture common ' + (room % 4) :
      wave === 1 ? 'fixture unique ' + (room % 10) : 'fixture common ' + (room % 4)
    return { at: wave * 1450 + (room % 5) * 75, query }
  })).flat()
  const remote: Sample[] = [], local: Sample[] = []
  await Promise.all(jobs.map(async job => {
    await sleep(job.at)
    await Promise.all([call('remote', job.query).then(r => remote.push(r)), call('local', job.query).then(r => local.push(r))])
  }))
  report('60 remote typing submissions', remote, { providerCalls, peak })
  report('60 local typing submissions', local)
  expect(remote).toHaveLength(60)
  expect(remote.every(r => r.status === 200 && r.count > 0)).toBe(true)
  expect(local.every(r => r.status === 200 && r.ms < 1500)).toBe(true)
  expect(peak).toBeLessThanOrEqual(3)
  expect(providerCalls.primary).toBeLessThanOrEqual(14)
  expect(providerCalls.backup).toBe(0)
  expect(remote.filter(r => r.cached).length).toBeGreaterThan(0)
})

test('20 rooms during real HTTP hangs and redirects, local stays usable and search recovers', async () => {
  mode = 'outage'
  const qs = Array.from({ length: 20 }, (_, i) => 'fixture outage ' + i)
  const [remote, local] = await Promise.all([
    Promise.all(qs.map(q => call('remote', q))),
    Promise.all(qs.map(q => call('local', q)))
  ])
  report('20 remote outage submissions', remote, { providerCalls, peak, aborted })
  report('20 local outage submissions', local)
  expect(remote.every(r => r.status === 503 && r.ms < 8000)).toBe(true)
  expect(local.every(r => r.status === 200 && r.count > 0 && r.ms < 1500)).toBe(true)
  expect(peak).toBeLessThanOrEqual(3)
  expect(aborted).toBeGreaterThanOrEqual(3)
  expect(cache.size).toBe(0)
  // Accelerate only the provider cooldown clock; real HTTP timers remain real.
  const realNow = Date.now.bind(Date)
  jest.spyOn(Date, 'now').mockImplementation(() => realNow() + 31_000)
  mode = 'healthy'
  const recovered = await Promise.all(Array.from({ length: 20 }, () => call('remote', 'fixture recovered')))
  report('20 rooms retry after cooldown', recovered, { providerCalls, peak, aborted })
  expect(recovered.every(r => r.status === 200 && r.count > 0)).toBe(true)
})


test('sustained peak: 20 rooms submit 100 queries during intermittent upstream degradation', async () => {
  mode = 'mixed'
  const jobs = Array.from({ length: 20 }, (_, room) => Array.from({ length: 5 }, (_, wave) => ({
    at: wave * 1600 + (room % 5) * 80,
    query: wave % 2 === 0 ? 'fixture mixed common ' + (room % 4) : 'fixture mixed wave ' + wave + ' room ' + (room % 8)
  }))).flat()
  const remote: Sample[] = [], local: Sample[] = []
  await Promise.all(jobs.map(async job => {
    await sleep(job.at)
    await Promise.all([call('remote', job.query).then(r => remote.push(r)), call('local', job.query).then(r => local.push(r))])
  }))
  report('100 remote sustained mixed submissions', remote, { providerCalls, peak, aborted })
  report('100 local sustained mixed submissions', local)
  expect(remote).toHaveLength(100)
  expect(remote.filter(r => r.status === 200 && r.count > 0).length).toBeGreaterThanOrEqual(80)
  expect(remote.every(r => [200, 503].includes(r.status) && r.ms < 8000)).toBe(true)
  expect(local.every(r => r.status === 200 && r.count > 0 && r.ms < 1500)).toBe(true)
  expect(providerCalls.backup).toBeGreaterThan(0)
  expect(peak).toBeLessThanOrEqual(3)
})


test('20 rooms cancel obsolete remote queries mid-flight, replace them, and keep shared work if one room remains', async () => {
  const old = Array.from({ length: 20 }, () => new AbortController())
  const obsolete = old.map((controller, room) =>
    call('remote', 'fixture obsolete ' + room, controller.signal).catch(() => null))
  await sleep(150)
  old.forEach(controller => controller.abort())
  await Promise.all(obsolete)
  // A normal HTTP disconnect must cancel queued work without calling providers.
  await sleep(100)
  const callsAfterCancellation = providerCalls.primary
  const recovered = await Promise.all(Array.from({ length: 20 }, (_, room) => call('remote', 'fixture new ' + room)))
  report('20 rooms replace obsolete queries', recovered, { providerCalls, callsAfterCancellation, peak, aborted })
  expect(callsAfterCancellation).toBeLessThanOrEqual(3)
  expect(aborted).toBeGreaterThanOrEqual(1)
  expect(recovered.every(result => result.status === 200 && result.count > 0)).toBe(true)
  expect(providerCalls.backup).toBe(0)

  const a = new AbortController()
  const abandoned = call('remote', 'fixture shared survivor', a.signal).catch(() => null)
  const survivor = call('remote', 'fixture shared survivor')
  await sleep(100)
  a.abort()
  await abandoned
  const live = await survivor
  report('one room cancels while another waits', [live], { providerCalls })
  expect(live.status).toBe(200)
  expect(live.count).toBeGreaterThan(0)
  expect(providerCalls.primary).toBe(callsAfterCancellation + 20 + 1)
})

test('50 rooms at the same instant: bounded load shedding protects local search', async () => {
  const qs = Array.from({ length: 50 }, (_, room) => 'fixture spike ' + room)
  const resourcesStart = process.cpuUsage()
  const timeStart = performance.now()
  let peakRss = process.memoryUsage().rss
  const sampler = setInterval(() => { peakRss = Math.max(peakRss, process.memoryUsage().rss) }, 100)
  try {
    const [remote, local] = await Promise.all([
      Promise.all(qs.map(q => call('remote', q))),
      Promise.all(qs.map(q => call('local', q)))
    ])
    const cpu = process.cpuUsage(resourcesStart)
    report('50 unique overload remote', remote, { providerCalls, peak,
      peakRssMiB: Math.round(peakRss / 1048576),
      meanCpuCores: Number(((cpu.user + cpu.system) / 1000 / (performance.now() - timeStart)).toFixed(2)) })
    report('50 unique overload local', local)
    expect(remote.filter(r => r.status === 200 && r.count > 0)).toHaveLength(27)
    expect(remote.filter(r => r.status === 503)).toHaveLength(23)
    expect(remote.every(r => r.ms < 8000)).toBe(true)
    expect(providerCalls.primary).toBe(27)
    expect(peak).toBeLessThanOrEqual(3)
    expect(local.every(r => r.status === 200 && r.count > 0 && r.ms < 1500)).toBe(true)
  } finally { clearInterval(sampler) }
})

test('50 rooms submit 150 searches in waves with intermittent upstream faults', async () => {
  mode = 'mixed'
  const jobs = Array.from({ length: 50 }, (_, room) => Array.from({ length: 3 }, (_, wave) => ({
    at: wave * 1900 + (room % 10) * 90,
    query: wave === 1 ? 'fixture heavy distinct ' + (room % 10) : 'fixture heavy popular ' + (room % 10)
  }))).flat()
  const remote: Sample[] = [], local: Sample[] = []
  const resourcesStart = process.cpuUsage()
  const timeStart = performance.now()
  let peakRss = process.memoryUsage().rss
  const sampler = setInterval(() => { peakRss = Math.max(peakRss, process.memoryUsage().rss) }, 100)
  try {
    await Promise.all(jobs.map(async job => {
      await sleep(job.at)
      await Promise.all([call('remote', job.query).then(r => remote.push(r)), call('local', job.query).then(r => local.push(r))])
    }))
    const cpu = process.cpuUsage(resourcesStart)
    report('150 remote submissions across 50 rooms mixed', remote, { providerCalls, peak, aborted,
      peakRssMiB: Math.round(peakRss / 1048576),
      meanCpuCores: Number(((cpu.user + cpu.system) / 1000 / (performance.now() - timeStart)).toFixed(2)) })
    report('150 local submissions across 50 rooms mixed', local)
    expect(remote).toHaveLength(150)
    expect(remote.filter(r => r.status === 200 && r.count > 0).length).toBeGreaterThanOrEqual(120)
    expect(remote.every(r => [200,503].includes(r.status) && r.ms < 8000)).toBe(true)
    expect(local.every(r => r.status === 200 && r.count > 0 && r.ms < 1500)).toBe(true)
    expect(peak).toBeLessThanOrEqual(3)
    expect(providerCalls.backup).toBeGreaterThan(0)
  } finally { clearInterval(sampler) }
})

test('endurance: 20 rooms submit 500 remote and 500 local searches without client cancellation', async () => {
  mode = 'mixed'
  // Intentionally do not cancel older requests: this is harsher than Control,
  // which replaces obsolete searches. 12 rooms reuse popular queries while
  // 8 rooms introduce a new term each wave.
  const jobs = Array.from({ length: 20 }, (_, room) => Array.from({ length: 25 }, (_, wave) => ({
    at: wave * 1700 + (room % 5) * 100,
    query: room < 12 ? 'fixture endurance popular ' + (room % 4) : 'fixture endurance new ' + wave + ' ' + room
  }))).flat()
  const remote: Sample[] = [], local: Sample[] = []
  let peakRss = process.memoryUsage().rss
  const cpuStart = process.cpuUsage()
  const timeStart = performance.now()
  const sampler = setInterval(() => { peakRss = Math.max(peakRss,process.memoryUsage().rss) }, 100)
  try {
    await Promise.all(jobs.map(async job => {
      await sleep(job.at)
      await Promise.all([
        call('remote', job.query).then(r => remote.push(r)),
        call('local', job.query).then(r => local.push(r))
      ])
    }))
    const cpu = process.cpuUsage(cpuStart)
    report('500 remote endurance mixed 20 rooms', remote, { providerCalls, peak, aborted,
      peakRssMiB: Math.round(peakRss / 1048576),
      lastRssMiB: Math.round(process.memoryUsage().rss / 1048576),
      meanCpuCores: Number(((cpu.user + cpu.system) / 1000 / (performance.now() - timeStart)).toFixed(2)) })
    report('500 local endurance mixed 20 rooms', local)
    expect(remote).toHaveLength(500)
    expect(local).toHaveLength(500)
    expect(remote.filter(r => r.status === 200 && r.count > 0).length).toBeGreaterThanOrEqual(375)
    expect(remote.every(r => [200,503].includes(r.status) && r.ms < 8000)).toBe(true)
    expect(local.every(r => r.status === 200 && r.count > 0 && r.ms < 1500)).toBe(true)
    // In an abort race a cancelled TCP connection can remain visible to the
    // remote fixture briefly while the next logical admitted operation starts.
    expect(peak).toBeLessThanOrEqual(4)
    expect(providerCalls.backup).toBeGreaterThan(0)
    const activeAtFinish = activeSockets.size
    // The remote HTTP server observes socket closure asynchronously after the
    // client has already aborted. Verify bounded cleanup, not an instant event.
    await sleep(300)
    console.info('[stress cleanup]', JSON.stringify({ activeAtFinish, activeAfter300ms: activeSockets.size }))
    expect(activeSockets.size).toBe(0)
  } finally { clearInterval(sampler) }
}, 90_000)
