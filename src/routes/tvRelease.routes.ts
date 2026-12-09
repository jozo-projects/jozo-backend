import { RequestHandler, Router } from 'express'
import { Db } from 'mongodb'
import databaseService from '~/services/database.service'
import { requireAdminAccessToken } from './roomDeviceAuthorization.routes'
import multer from 'multer'
import { randomUUID } from 'crypto'
import { ReleaseUploadJobs, ReleasePublisher, publicJob } from '~/services/releaseUploadJobs.service'
import { TvReleaseUploadError, uploadTvRelease } from '~/services/tvReleaseUpload.service'

type Release = { versionCode: number; versionName: string; apkUrl: string; sha256: string; sizeBytes: number }
type Config = {
  _id: string
  enabled: boolean
  release: Release | null
  history?: Array<Release & { publishedAt: Date }>
}

export function parseTvRelease(raw?: string): Release | null {
  try {
    const value = JSON.parse(raw || '')
    if (typeof value.apkUrl !== 'string') return null
    const url = new URL(value.apkUrl)
    if (
      !Number.isSafeInteger(value.versionCode) ||
      value.versionCode < 1 ||
      value.versionCode > 2100000000 ||
      typeof value.versionName !== 'string' ||
      !value.versionName.trim() ||
      value.versionName.length > 100 ||
      url.protocol !== 'https:' ||
      url.username ||
      url.password ||
      url.hash ||
      (url.port && url.port !== '443') ||
      url.search ||
      typeof value.sha256 !== 'string' ||
      !/^[a-f0-9]{64}$/.test(value.sha256) ||
      !Number.isSafeInteger(value.sizeBytes) ||
      value.sizeBytes < 1 ||
      value.sizeBytes > 200 * 1024 * 1024
    )
      return null
    return {
      versionCode: value.versionCode,
      versionName: value.versionName,
      apkUrl: url.href,
      sha256: value.sha256,
      sizeBytes: value.sizeBytes
    }
  } catch {
    return null
  }
}

export function createTvReleaseRouter(
  db: Pick<Db, 'collection'>,
  adminAuth: RequestHandler = requireAdminAccessToken,
  publish: ReleasePublisher = (bytes, progress) => uploadTvRelease(bytes, 'tv', progress),
  collectionName: 'tv_release_config' | 'control_release_config' = 'tv_release_config'
) {
  const router = Router()
  const collection = () => db.collection<Config>(collectionName)
  const read = async (): Promise<{ enabled: boolean; release: Release | null; verified: boolean }> => {
    const doc = await collection().findOne({ _id: 'global' }, { readPreference: 'primary', maxTimeMS: 2000 })
    if (!doc) return { enabled: false, release: null, verified: false }
    const release = doc.release === null ? null : parseTvRelease(JSON.stringify(doc.release))
    if (typeof doc.enabled !== 'boolean' || (doc.release !== null && !release) || (doc.enabled && !release))
      throw new Error('INVALID_CONFIG')
    const verified =
      !!release &&
      Array.isArray(doc.history) &&
      doc.history.some((item) => JSON.stringify(parseTvRelease(JSON.stringify(item))) === JSON.stringify(release))
    return { enabled: doc.enabled, release, verified }
  }
  router.use((_req, res, next) => {
    res.set('Cache-Control', 'no-store')
    next()
  })
  router.get('/latest', async (_req, res) => {
    try {
      const config = await read()
      if (config.enabled && config.release && config.verified) return res.json(config.release)
    } catch {
      /* fail closed */
    }
    return res.status(503).json({ message: 'TV release unavailable' })
  })
  router.get('/admin', adminAuth, async (_req, res) => {
    try {
      return res.json(await read())
    } catch {
      return res
        .status(503)
        .json({ message: 'Không tải được cấu hình TV. Vui lòng thử lại hoặc liên hệ quản trị hệ thống.' })
    }
  })
  router.get('/admin/history', adminAuth, async (_req, res) => {
    try {
      const doc = await collection().findOne({ _id: 'global' }, { readPreference: 'primary', maxTimeMS: 2000 })
      return res.json(doc?.history || [])
    } catch {
      return res.status(503).json({ message: 'Không tải được lịch sử phát hành TV. Vui lòng thử lại.' })
    }
  })
  const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 200 * 1024 * 1024, files: 1, fields: 0, parts: 2 }
  }).single('apk')
  const jobs = new ReleaseUploadJobs(db, collectionName, publish, parseTvRelease)
  const validId = (id: unknown): id is string =>
    typeof id === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id)
  const jobError = (res: import('express').Response, error: unknown) =>
    res
      .status(error instanceof TvReleaseUploadError ? error.status : 503)
      .json({
        code: error instanceof TvReleaseUploadError ? error.code : 'JOB_STORE_UNAVAILABLE',
        message:
          error instanceof TvReleaseUploadError
            ? error.message
            : 'Không đọc được trạng thái lưu trữ. Theo dõi lại phiên hiện tại; không gửi lại APK.'
      })
  router.post('/admin/upload-jobs', adminAuth, async (req, res) => {
    if (
      !req.body ||
      Object.keys(req.body).join(',') !== 'uploadId' ||
      !validId(req.body.uploadId) ||
      Object.keys(req.query).length
    )
      return res.status(400).json({ code: 'INVALID_UPLOAD_ID', message: 'uploadId phải là UUID.' })
    try {
      const result = await jobs.create(req.body.uploadId.toLowerCase())
      return res.status(result.created ? 201 : 200).json(publicJob(result.job))
    } catch (error) {
      return jobError(res, error)
    }
  })
  router.get('/admin/upload-jobs/current', adminAuth, async (_req, res) => {
    try {
      const job = await jobs.current()
      return res.json(job ? publicJob(job) : null)
    } catch (error) {
      return jobError(res, error)
    }
  })
  router.get('/admin/upload-jobs/:uploadId', adminAuth, async (req, res) => {
    if (!validId(req.params.uploadId))
      return res.status(400).json({ code: 'INVALID_UPLOAD_ID', message: 'uploadId phải là UUID.' })
    try {
      const job = await jobs.get(req.params.uploadId.toLowerCase())
      return job
        ? res.json(publicJob(job))
        : res.status(404).json({ code: 'UPLOAD_NOT_FOUND', message: 'Không tìm thấy phiên tải APK.' })
    } catch (error) {
      return jobError(res, error)
    }
  })
  router.post('/admin/upload-jobs/:uploadId/file', adminAuth, (req, res) => {
    if (!validId(req.params.uploadId))
      return res.status(400).json({ code: 'INVALID_UPLOAD_ID', message: 'uploadId phải là UUID.' })
    return upload(req, res, async (err) => {
      if (err || !req.file || Object.keys(req.query).length)
        return res
          .status(err?.code === 'LIMIT_FILE_SIZE' ? 413 : 400)
          .json({ code: 'INVALID_APK_FILE', message: 'Chọn một APK không quá 200 MiB.' })
      try {
        const { job, run } = await jobs.attach(req.params.uploadId.toLowerCase(), req.file.buffer)
        res.status(202).json(publicJob(job))
        // The acknowledged durable claim owns processing independently of the HTTP connection.
        // Catch all background errors: store unavailability leaves a lease that expires fenced.
        if (run) void run().catch(() => undefined)
      } catch (error) {
        return jobError(res, error)
      }
    })
  })
  router.post('/admin/upload', adminAuth, (req, res) =>
    upload(req, res, async (err) => {
      if (err || !req.file || Object.keys(req.query).length)
        return res
          .status(err?.code === 'LIMIT_FILE_SIZE' ? 413 : 400)
          .json({ message: 'Tệp tải lên không hợp lệ. Chọn một APK không quá 200 MiB.' })
      try {
        const { job } = await jobs.create(randomUUID())
        const { run } = await jobs.attach(job.uploadId, req.file.buffer)
        if (!run) throw new TvReleaseUploadError(409, 'Phiên phát hành đã thay đổi.', 'UPLOAD_CONFLICT')
        const result = await run()
        if (result.status === 'succeeded') return res.json({ enabled: true, release: result.release })
        return res.status(result.httpStatus || 503).json({ message: result.message })
      } catch (error) {
        return res
          .status(error instanceof TvReleaseUploadError ? error.status : 503)
          .json({
            message:
              error instanceof TvReleaseUploadError
                ? error.message
                : 'Không xác nhận được kết quả. Kiểm tra trạng thái và lịch sử trước khi thử lại.'
          })
      }
    })
  )
  router.put('/admin', adminAuth, async (req, res) => {
    const body = req.body
    if (
      !body ||
      typeof body !== 'object' ||
      Array.isArray(body) ||
      Object.keys(body).sort().join(',') !== 'enabled,release' ||
      typeof body.enabled !== 'boolean' ||
      Object.keys(req.query).length
    )
      return res.status(400).json({ message: 'Dữ liệu cấu hình không hợp lệ.' })
    const release = body.release === null ? null : parseTvRelease(JSON.stringify(body.release))
    if (body.enabled) return res.status(400).json({ message: 'Hãy tải APK lên để phát hành.' })
    if (
      (body.release !== null && !release) ||
      (body.enabled && !release) ||
      (body.release && Object.keys(body.release).sort().join(',') !== 'apkUrl,sha256,sizeBytes,versionCode,versionName')
    )
      return res.status(400).json({ message: 'Dữ liệu cấu hình không hợp lệ.' })
    try {
      const current = await read()
      if (JSON.stringify(current.release) !== JSON.stringify(release))
        return res.status(409).json({ message: 'Cấu hình đã thay đổi. Tải lại trạng thái trước khi thử lại.' })
      const result = await collection().updateOne(
        { _id: 'global', release: current.release },
        { $set: { enabled: false } }
      )
      if (!result.matchedCount)
        return res.status(409).json({ message: 'Cấu hình đã thay đổi. Tải lại trạng thái trước khi thử lại.' })
      return res.json({ enabled: false, release: current.release })
    } catch {
      return res
        .status(503)
        .json({ message: 'Không xác nhận được kết quả. Kiểm tra trạng thái và lịch sử trước khi thử lại.' })
    }
  })
  return router
}
export default createTvReleaseRouter(databaseService.roomDeviceAuthorizationStore)
