import { Worker } from 'node:worker_threads'
import type yts from 'yt-search'

// A timed-out yt-search promise cannot be cancelled by its public API. Isolate
// each fallback in a worker and terminate it before releasing upstream capacity.
export function runBoundedWorker<T>(source: string, data: unknown, timeoutMs: number, signal?: AbortSignal): Promise<T> {
  if (signal?.aborted) return Promise.reject(new Error('Search cancelled'))
  return new Promise((resolve, reject) => {
    const worker = new Worker(source, { eval: true, workerData: data })
    let finished = false
    let timer: ReturnType<typeof setTimeout>
    const finish = (error?: Error, value?: T) => {
      if (finished) return
      finished = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      void worker.terminate().then(() => {
        if (error) reject(error)
        else resolve(value as T)
      }, reject)
    }
    const onAbort = () => finish(new Error('Search cancelled'))
    timer = setTimeout(() => finish(new Error('YouTube search timeout')), Math.max(1, timeoutMs))
    signal?.addEventListener('abort', onAbort, { once: true })
    if (signal?.aborted) onAbort()
    worker.once('message', (message: { ok: boolean; value?: T; error?: string }) => {
      if (message.ok) finish(undefined, message.value)
      else finish(new Error(message.error || 'yt-search failed'))
    })
    worker.once('error', error => finish(error))
    worker.once('exit', code => {
      if (!finished) finish(new Error('yt-search worker exited: ' + code))
    })
  })
}

const workerSource = `
const { parentPort, workerData } = require('node:worker_threads')
Promise.resolve().then(async () => {
  const yts = require(workerData.modulePath)
  const result = await yts.search({ query: workerData.query, MAX_RETRY_ATTEMPTS: 1 })
  parentPort.postMessage({ ok: true, value: { videos: result.videos || [] } })
}).catch(error => parentPort.postMessage({
  ok: false, error: String(error && error.message || error).slice(0, 200)
}))
`

export function runYtSearch(query: string, timeoutMs: number, signal?: AbortSignal): Promise<Pick<yts.SearchResult, 'videos'>> {
  return runBoundedWorker(workerSource, { modulePath: require.resolve('yt-search'), query }, timeoutMs, signal)
}
