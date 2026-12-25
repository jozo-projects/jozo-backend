import { createServer } from 'node:http'
import { runBoundedWorker } from './ytSearchWorker.service'

it('terminates a genuinely stuck worker at its deadline, then can run a fresh one', async () => {
  const started = Date.now()
  await expect(runBoundedWorker('setInterval(() => {}, 1000)', {}, 120)).rejects.toThrow('YouTube search timeout')
  expect(Date.now() - started).toBeLessThan(2000)
  await expect(runBoundedWorker<string>(`
    const { parentPort } = require('node:worker_threads')
    parentPort.postMessage({ ok: true, value: 'recovered' })
    setInterval(() => {}, 1000)
  `, {}, 1000)).resolves.toBe('recovered')
})

it('terminates a worker that reports HTTP 302 and propagates the error', async () => {
  await expect(runBoundedWorker(`
    const { parentPort } = require('node:worker_threads')
    parentPort.postMessage({ ok: false, error: 'http status: 302' })
    setInterval(() => {}, 1000)
  `, {}, 1000)).rejects.toThrow('http status: 302')
})


it('closes an actual outstanding HTTP connection on worker termination', async () => {
  let requestReceived = false
  let connectionClosed!: () => void
  const closed = new Promise<void>(resolve => { connectionClosed = resolve })
  const server = createServer((req, res) => {
    requestReceived = true
    res.on('close', connectionClosed)
    // Intentionally do not answer.
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  try {
    const port = (server.address() as { port: number }).port
    await expect(runBoundedWorker(`
      const { workerData } = require('node:worker_threads')
      require('node:http').get('http://127.0.0.1:' + workerData.port, () => {})
    `, { port }, 500)).rejects.toThrow('YouTube search timeout')
    expect(requestReceived).toBe(true)
    await closed
  } finally {
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
})


it('cancellation closes a real pending HTTP socket without waiting for the full timeout', async () => {
  let requested!: () => void
  let closed!: () => void
  const arrived = new Promise<void>(resolve => { requested = resolve })
  const connectionClosed = new Promise<void>(resolve => { closed = resolve })
  const server = createServer((_req, res) => {
    requested()
    res.on('close', closed)
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const controller = new AbortController()
  try {
    const port = (server.address() as { port: number }).port
    const result = runBoundedWorker(`
      const { workerData } = require('node:worker_threads')
      require('node:http').get('http://127.0.0.1:' + workerData.port, () => {})
    `, { port }, 5000, controller.signal)
    const rejected = expect(result).rejects.toThrow('Search cancelled')
    await arrived
    const started = Date.now()
    controller.abort()
    await rejected
    await connectionClosed
    expect(Date.now() - started).toBeLessThan(1000)
  } finally {
    controller.abort()
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
})

it('loads the actual installed yt-search dependency concurrently in three isolated workers, without network calls', async () => {
  const modulePath = require.resolve('yt-search')
  const loads = await Promise.all(Array.from({ length: 3 }, () => runBoundedWorker<{ hasSearch: boolean; loadMs: number }>(`
    const { workerData, parentPort } = require('node:worker_threads')
    const started = Date.now()
    const yts = require(workerData.modulePath)
    parentPort.postMessage({ ok: true, value: { hasSearch: typeof yts.search === 'function', loadMs: Date.now() - started } })
  `, { modulePath }, 3000)))
  expect(loads.every(result => result.hasSearch)).toBe(true)
  console.info('[yt-search worker startup]', JSON.stringify(loads))
})
