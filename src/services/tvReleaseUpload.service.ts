import { S3Client, PutObjectCommand } from '@aws-sdk/client-s3'
import { createHash, randomUUID } from 'crypto'
import { execFile } from 'child_process'
import { mkdtemp, rm, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import { promisify } from 'util'
import { Readable } from 'stream'

const run = promisify(execFile)
const maxSize = 200 * 1024 * 1024
export type TvRelease = { versionCode: number; versionName: string; apkUrl: string; sha256: string; sizeBytes: number }
export type UploadProgress = {
  stage: 'validating' | 'uploading' | 'verifying' | 'publishing'
  progress: number | null
  uploadedBytes?: number
  totalBytes?: number
  message: string
}

export class TvReleaseUploadError extends Error {
  constructor(
    public status: number,
    message: string,
    public code = 'APK_UPLOAD_FAILED'
  ) {
    super(message)
  }
}
const failure = (status: number, message: string, code = 'APK_UPLOAD_FAILED') =>
  new TvReleaseUploadError(status, message, code)

// The certificate fingerprint must be independently approved, never inferred from the uploaded APK.
export async function uploadTvRelease(
  bytes: Buffer,
  target: 'tv' | 'control' = 'tv',
  progress?: (event: UploadProgress) => Promise<void>
): Promise<TvRelease> {
  let callbackError: unknown
  const report = async (event: UploadProgress) => {
    try {
      await progress?.(event)
    } catch (error) {
      callbackError = error
      throw error
    }
  }
  await report({
    stage: 'validating',
    progress: null,
    message: 'Đang xác minh cấu hình, chứng chỉ, package và phiên bản APK.'
  })
  const {
    JOZO_TV_R2_ENDPOINT: endpoint,
    JOZO_TV_R2_BUCKET: bucket,
    JOZO_TV_R2_ACCESS_KEY_ID: accessKeyId,
    JOZO_TV_R2_SECRET_ACCESS_KEY: secretAccessKey,
    JOZO_TV_R2_PUBLIC_BASE_URL: base,
    JOZO_TV_APKSIGNER: apksigner,
    JOZO_TV_AAPT: aapt
  } = process.env
  const cert =
    target === 'control' ? process.env.JOZO_CONTROL_SIGNING_CERT_SHA256 : process.env.JOZO_TV_SIGNING_CERT_SHA256
  if (!bytes.length || bytes.length > maxSize)
    throw failure(400, 'Kích thước APK không hợp lệ (tối đa 200 MiB).', 'APK_SIZE_INVALID')
  if (
    !cert ||
    !/^[a-fA-F0-9]{64}$/.test(cert) ||
    !endpoint ||
    bucket !== 'jozo-tv-releases' ||
    !accessKeyId ||
    !secretAccessKey ||
    !base ||
    !apksigner ||
    !aapt
  )
    throw failure(
      503,
      'Cấu hình phát hành APK chưa đầy đủ hoặc không hợp lệ. Liên hệ quản trị hệ thống.',
      'RELEASE_CONFIG_INVALID'
    )
  let ep: URL
  let publicBase: URL
  try {
    ep = new URL(endpoint)
    publicBase = new URL(base)
  } catch {
    throw failure(503, 'Cấu hình phát hành APK không hợp lệ. Liên hệ quản trị hệ thống.', 'RELEASE_CONFIG_INVALID')
  }
  if (
    ep.protocol !== 'https:' ||
    !/^[a-z0-9]+\.r2\.cloudflarestorage\.com$/.test(ep.hostname) ||
    ep.username ||
    ep.password ||
    ep.port ||
    ep.search ||
    ep.hash ||
    ep.pathname !== '/' ||
    publicBase.protocol !== 'https:' ||
    publicBase.hostname !== 'tv-updates.jozo.com.vn' ||
    publicBase.username ||
    publicBase.password ||
    publicBase.port ||
    publicBase.search ||
    publicBase.hash ||
    publicBase.pathname !== '/'
  )
    throw failure(503, 'Cấu hình phát hành APK không hợp lệ. Liên hệ quản trị hệ thống.', 'RELEASE_CONFIG_INVALID')
  const dir = await mkdtemp(join(tmpdir(), 'jozo-tv-'))
  try {
    const file = join(dir, 'release.apk')
    await writeFile(file, bytes, { mode: 0o600 })
    let signature: Awaited<ReturnType<typeof run>>
    try {
      signature = await run(apksigner, ['verify', '--verbose', '--print-certs', file], {
        timeout: 60000,
        maxBuffer: 1024 * 1024,
        env: process.env
      })
    } catch {
      throw failure(
        503,
        'Không thể xác minh chữ ký APK. Kiểm tra APK đã ký và công cụ xác minh trên máy chủ.',
        'APK_SIGNATURE_VERIFICATION_FAILED'
      )
    }
    const matches = [
      ...signature.stdout.toString().matchAll(/^Signer #\d+ certificate SHA-256 digest: ([a-fA-F0-9]+)\s*$/gm)
    ]
    if (matches.length !== 1 || matches[0][1].toLowerCase() !== cert.toLowerCase())
      throw failure(
        422,
        'Chữ ký APK không khớp chứng chỉ được phê duyệt. Hãy dùng APK đã ký đúng.',
        'APK_CERTIFICATE_MISMATCH'
      )
    let info: Awaited<ReturnType<typeof run>>
    try {
      info = await run(aapt, ['dump', 'badging', file], { timeout: 30000, maxBuffer: 1024 * 1024, env: process.env })
    } catch {
      throw failure(
        503,
        'Không thể đọc thông tin APK. Kiểm tra tệp APK và công cụ Android trên máy chủ.',
        'APK_METADATA_READ_FAILED'
      )
    }
    const match = info.stdout.toString().match(/^package: name='([^']+)' versionCode='(\d+)' versionName='([^']+)'/m)
    const versionCode = Number(match?.[2])
    const versionName = match?.[3]
    const packageName = target === 'control' ? 'vn.jozo.control' : 'com.jozo.tv'
    if (
      !match ||
      match[1] !== packageName ||
      !Number.isSafeInteger(versionCode) ||
      versionCode < 1 ||
      versionCode > 2100000000 ||
      !versionName?.trim() ||
      versionName.length > 100
    )
      throw failure(
        422,
        `APK phải có package ${packageName} và thông tin phiên bản hợp lệ.`,
        'APK_PACKAGE_OR_VERSION_INVALID'
      )
    const sha256 = createHash('sha256').update(bytes).digest('hex')
    const key = `${target === 'control' ? 'control' : 'apk'}/${versionCode}-${sha256}-${randomUUID()}.apk`
    await report({
      stage: 'uploading',
      progress: 0,
      uploadedBytes: 0,
      totalBytes: bytes.length,
      message: 'Đang chuyển APK sang R2 (số byte được transport đọc).'
    })
    const body = Readable.from(
      (async function* () {
        let consumed = 0
        for (let offset = 0; offset < bytes.length; offset += 64 * 1024) {
          const chunk = bytes.subarray(offset, Math.min(offset + 64 * 1024, bytes.length))
          yield chunk
          consumed += chunk.length
          await report({
            stage: 'uploading',
            progress: Math.min(99, Math.floor((consumed * 100) / bytes.length)),
            uploadedBytes: consumed,
            totalBytes: bytes.length,
            message: 'Đang chuyển APK sang R2 (số byte được transport đọc).'
          })
        }
      })(),
      { objectMode: false, highWaterMark: 64 * 1024 }
    )
    const client = new S3Client({
      endpoint,
      region: 'auto',
      credentials: { accessKeyId, secretAccessKey },
      maxAttempts: 1,
      requestChecksumCalculation: 'WHEN_REQUIRED'
    })
    try {
      await client.send(
        new PutObjectCommand({
          Bucket: bucket,
          Key: key,
          Body: body,
          ContentLength: bytes.length,
          ContentType: 'application/vnd.android.package-archive',
          ChecksumSHA256: Buffer.from(sha256, 'hex').toString('base64')
        }),
        { abortSignal: AbortSignal.timeout(5 * 60 * 1000) }
      )
      await report({
        stage: 'uploading',
        progress: 100,
        uploadedBytes: bytes.length,
        totalBytes: bytes.length,
        message: 'R2 đã xác nhận nhận APK.'
      })
    } catch {
      if (callbackError) throw callbackError
      throw failure(
        503,
        'Tải APK lên R2 thất bại; chưa phát hành metadata. Có thể còn tệp mồ côi cần quản trị dọn dẹp.',
        'APK_STORAGE_FAILED'
      )
    } finally {
      body.destroy()
      client.destroy()
    }
    const apkUrl = new URL(key, publicBase).href
    let size = 0
    await report({
      stage: 'verifying',
      progress: 0,
      uploadedBytes: 0,
      totalBytes: bytes.length,
      message: 'Đang tải lại APK công khai để đối chiếu kích thước và SHA-256.'
    })
    try {
      const response = await fetch(apkUrl, { redirect: 'error', signal: AbortSignal.timeout(120000) })
      if (!response.ok || !response.body) throw Error()
      const hash = createHash('sha256')
      for await (const chunk of response.body as any) {
        size += chunk.length
        if (size > bytes.length) throw Error()
        hash.update(chunk)
        await report({
          stage: 'verifying',
          progress: Math.min(99, Math.floor((size * 100) / bytes.length)),
          uploadedBytes: size,
          totalBytes: bytes.length,
          message: 'Đang đối chiếu APK tải lại từ địa chỉ công khai.'
        })
      }
      if (size !== bytes.length || hash.digest('hex') !== sha256) throw Error()
    } catch {
      if (callbackError) throw callbackError
      throw failure(
        503,
        'APK công khai không vượt qua đối chiếu tải xuống/kích thước/SHA-256; chưa phát hành metadata.',
        'APK_VERIFY_FAILED'
      )
    }
    await report({
      stage: 'verifying',
      progress: 100,
      uploadedBytes: size,
      totalBytes: bytes.length,
      message: 'APK tải xuống đã khớp kích thước và SHA-256.'
    })
    return { versionCode, versionName, apkUrl, sha256, sizeBytes: size }
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
}
