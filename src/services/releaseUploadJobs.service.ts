import { Db } from 'mongodb'
import { TvRelease, TvReleaseUploadError, UploadProgress } from './tvReleaseUpload.service'

export type UploadJob = {
  uploadId: string
  status: 'awaiting_file' | 'processing' | 'succeeded' | 'failed' | 'interrupted' | 'unknown'
  stage: 'receiving' | 'validating' | 'uploading' | 'verifying' | 'publishing' | 'completed' | 'failed'
  progress: number | null
  uploadedBytes?: number
  totalBytes?: number
  message: string
  code?: string
  release?: TvRelease
  error?: { code: string; message: string }
  createdAt: Date
  updatedAt: Date
}
type StoredJob = UploadJob & { leaseUntil?: Date; httpStatus?: number }
type Document = {
  _id: string
  enabled?: boolean
  release?: TvRelease | null
  uploadJob?: StoredJob
  job?: StoredJob
  history?: any[]
}
export type ReleasePublisher = (
  bytes: Buffer,
  progress?: (event: UploadProgress) => Promise<void>
) => Promise<TvRelease>
const leaseMs = 15 * 60 * 1000
const active = (job: StoredJob) => job.status === 'awaiting_file' || job.status === 'processing'
const readOptions = { readPreference: 'primary' as const, readConcern: { level: 'majority' as const }, maxTimeMS: 5000 }
const writeOptions = { writeConcern: { w: 'majority' as const, wtimeoutMS: 5000 } }
export const publicJob = (job: StoredJob): UploadJob => {
  const { leaseUntil, httpStatus, ...result } = job
  return result
}
export class ReleaseUploadJobs {
  constructor(
    private db: Pick<Db, 'collection'>,
    private name: string,
    private publish: ReleasePublisher,
    private validate: (raw: string) => TvRelease | null
  ) {}
  private get collection() {
    return this.db.collection<Document>(this.name)
  }
  private async global() {
    return this.collection.findOne({ _id: 'global' }, readOptions)
  }
  async current(): Promise<StoredJob | null> {
    const job = (await this.global())?.uploadJob
    if (!job) return null
    if (active(job) && (!job.leaseUntil || job.leaseUntil <= new Date())) {
      const now = new Date()
      await this.collection.updateOne(
        {
          _id: 'global',
          'uploadJob.uploadId': job.uploadId,
          'uploadJob.status': job.status,
          'uploadJob.leaseUntil': job.leaseUntil ?? { $exists: false }
        },
        {
          $set: {
            'uploadJob.status': 'interrupted',
            'uploadJob.stage': 'failed',
            'uploadJob.progress': null,
            'uploadJob.code': 'UPLOAD_INTERRUPTED',
            'uploadJob.message': 'Phiên tải APK đã hết hạn hoặc máy chủ đã dừng. Tạo phiên mới để tải lại.',
            'uploadJob.updatedAt': now
          },
          $unset: { 'uploadJob.leaseUntil': '' }
        },
        writeOptions
      )
      return (await this.global())?.uploadJob || null
    }
    return job
  }
  async get(id: string): Promise<StoredJob | null> {
    const current = await this.current()
    return current?.uploadId === id
      ? current
      : (await this.collection.findOne({ _id: `upload-job:${id}` }, readOptions))?.job || null
  }
  async create(id: string): Promise<{ job: StoredJob; created: boolean }> {
    // All coordination lives on the existing singleton: no transaction/replica-set prerequisite.
    // Archive an immutable terminal snapshot BEFORE replacing it. A crash cannot lose a job.
    for (let attempt = 0; attempt < 5; attempt++) {
      const previous = await this.current()
      const existing =
        previous?.uploadId === id
          ? previous
          : (await this.collection.findOne({ _id: `upload-job:${id}` }, readOptions))?.job
      if (existing) return { job: existing, created: false }
      if (previous && active(previous))
        throw new TvReleaseUploadError(409, 'Một APK đang được xử lý. Theo dõi phiên hiện tại.', 'UPLOAD_BUSY')
      if (previous)
        await this.collection.updateOne(
          { _id: `upload-job:${previous.uploadId}` },
          { $setOnInsert: { job: previous } },
          { ...writeOptions, upsert: true }
        )
      const now = new Date()
      const job: StoredJob = {
        uploadId: id,
        status: 'awaiting_file',
        stage: 'receiving',
        progress: null,
        message: 'Chờ nhận tệp APK từ trình duyệt.',
        createdAt: now,
        updatedAt: now,
        leaseUntil: new Date(now.getTime() + leaseMs)
      }
      try {
        const result = await this.collection.updateOne(
          { _id: 'global', 'uploadJob.uploadId': previous?.uploadId ?? { $exists: false } },
          { $set: { uploadJob: job }, $setOnInsert: { enabled: false, release: null } },
          { ...writeOptions, upsert: !previous }
        )
        if (result.matchedCount || result.upsertedCount) return { job, created: true }
      } catch (error: any) {
        // A lost write acknowledgement is resolved from the authoritative singleton.
        const recovered = await this.get(id)
        if (recovered) return { job: recovered, created: false }
        if (error?.code !== 11000) throw error
      }
    }
    throw new TvReleaseUploadError(409, 'Phiên phát hành đã thay đổi. Tải lại trạng thái.', 'UPLOAD_CONFLICT')
  }
  private fence(id: string) {
    return {
      _id: 'global',
      'uploadJob.uploadId': id,
      'uploadJob.status': 'processing',
      'uploadJob.leaseUntil': { $gt: new Date() }
    }
  }
  async attach(id: string, bytes: Buffer): Promise<{ job: StoredJob; run?: () => Promise<StoredJob> }> {
    const job = await this.get(id)
    if (!job) throw new TvReleaseUploadError(404, 'Không tìm thấy phiên tải APK.', 'UPLOAD_NOT_FOUND')
    if (job.status !== 'awaiting_file') return { job }
    const now = new Date()
    const result = await this.collection.updateOne(
      {
        _id: 'global',
        'uploadJob.uploadId': id,
        'uploadJob.status': 'awaiting_file',
        'uploadJob.leaseUntil': { $gt: now }
      },
      {
        $set: {
          'uploadJob.status': 'processing',
          'uploadJob.stage': 'validating',
          'uploadJob.message': 'Đang xác minh chữ ký và thông tin APK.',
          'uploadJob.updatedAt': now,
          'uploadJob.leaseUntil': new Date(now.getTime() + leaseMs)
        }
      },
      writeOptions
    )
    const updated = await this.get(id)
    if (!updated) throw Error('UPLOAD_NOT_FOUND')
    return { job: updated, ...(result.matchedCount ? { run: () => this.process(id, bytes) } : {}) }
  }
  private async progress(id: string, event: UploadProgress) {
    const measured =
      (event.stage === 'uploading' || event.stage === 'verifying') &&
      Number.isSafeInteger(event.uploadedBytes) &&
      Number.isSafeInteger(event.totalBytes) &&
      event.totalBytes! > 0
    const progress = measured
      ? Math.min(event.progress === 100 ? 100 : 99, Math.floor((event.uploadedBytes! * 100) / event.totalBytes!))
      : null
    const result = await this.collection.updateOne(
      this.fence(id),
      {
        $set: {
          'uploadJob.stage': event.stage,
          'uploadJob.progress': progress,
          'uploadJob.message': event.message,
          'uploadJob.updatedAt': new Date(),
          'uploadJob.leaseUntil': new Date(Date.now() + leaseMs),
          ...(measured
            ? { 'uploadJob.uploadedBytes': event.uploadedBytes, 'uploadJob.totalBytes': event.totalBytes }
            : {})
        },
        ...(!measured ? { $unset: { 'uploadJob.uploadedBytes': '', 'uploadJob.totalBytes': '' } } : {})
      },
      writeOptions
    )
    if (!result.matchedCount) throw new TvReleaseUploadError(409, 'Phiên phát hành đã hết hạn.', 'UPLOAD_INTERRUPTED')
  }
  private async process(id: string, bytes: Buffer): Promise<StoredJob> {
    let committing = false
    try {
      const release = await this.publish(bytes, (event) => this.progress(id, event))
      if (!this.validate(JSON.stringify(release)))
        throw new TvReleaseUploadError(503, 'Thông tin APK sau xác minh không hợp lệ.', 'INVALID_RELEASE')
      await this.progress(id, { stage: 'publishing', progress: null, message: 'Đang lưu bản phát hành và lịch sử.' })
      committing = true
      const now = new Date()
      const result = await this.collection.updateOne(
        {
          ...this.fence(id),
          $or: [
            { release: null },
            { release: { $exists: false } },
            { 'release.versionCode': { $lt: release.versionCode } }
          ]
        },
        {
          $set: {
            enabled: true,
            release,
            'uploadJob.status': 'succeeded',
            'uploadJob.stage': 'completed',
            'uploadJob.progress': null,
            'uploadJob.message': 'Đã phát hành APK và xác minh tải xuống.',
            'uploadJob.release': release,
            'uploadJob.updatedAt': now
          },
          $unset: { 'uploadJob.leaseUntil': '', 'uploadJob.uploadedBytes': '', 'uploadJob.totalBytes': '' },
          $push: { history: { ...release, publishedAt: now, uploadId: id } }
        },
        writeOptions
      )
      if (!result.matchedCount) {
        committing = false
        throw new TvReleaseUploadError(
          409,
          'Mã phiên bản phải lớn hơn bản hiện tại hoặc phiên đã hết hạn.',
          'VERSION_CONFLICT'
        )
      }
    } catch (error) {
      // The operation marker and release/history are the SAME atomic write. Never report
      // failure for an acknowledged-but-lost commit. Unknown is explicitly NOT a retry hint.
      const known = await this.get(id)
      if (known?.status === 'succeeded' || (known && !active(known))) return known
      const code = committing
        ? 'PUBLISH_OUTCOME_UNKNOWN'
        : error instanceof TvReleaseUploadError
          ? error.code
          : 'APK_PROCESSING_FAILED'
      const message = committing
        ? 'Chưa đọc được kết quả lưu phát hành. Theo dõi phiên này; không tải lại.'
        : error instanceof TvReleaseUploadError
          ? error.message
          : 'Xử lý APK thất bại trước khi phát hành. Liên hệ quản trị hệ thống.'
      await this.collection.updateOne(
        this.fence(id),
        {
          $set: {
            'uploadJob.status': committing ? 'unknown' : 'failed',
            'uploadJob.stage': 'failed',
            'uploadJob.progress': null,
            'uploadJob.code': code,
            'uploadJob.message': message,
            'uploadJob.error': { code, message },
            'uploadJob.httpStatus': error instanceof TvReleaseUploadError ? error.status : 503,
            'uploadJob.updatedAt': new Date()
          },
          $unset: { 'uploadJob.leaseUntil': '', 'uploadJob.uploadedBytes': '', 'uploadJob.totalBytes': '' }
        },
        writeOptions
      )
    }
    const result = await this.get(id)
    if (!result) throw Error('UPLOAD_NOT_FOUND')
    return result
  }
}
