import { execFileSync } from 'child_process'
import { existsSync, readFileSync } from 'fs'
import { join } from 'path'
import { uploadTvRelease } from './tvReleaseUpload.service'

const send = jest.fn()
jest.mock('@aws-sdk/client-s3', () => ({ S3Client: class { send = send; destroy() {} }, PutObjectCommand: class { constructor(public input: unknown) {} } }))
const root = join(process.env.HOME || '', 'jozo-workspace')
const apk = join(root, 'jozo-android-control/app/build/outputs/apk/release/jozo-control-0.3.apk')
const tv = join(root, 'jozo-android-tv/app/build/outputs/apk/debug/app-debug.apk')
const tools = join(process.env.HOME || '', 'Library/Android/sdk/build-tools/36.0.0')
const java = '/Applications/Android Studio.app/Contents/jbr/Contents/Home'
const run = [apk, tv, join(tools, 'apksigner'), join(tools, 'aapt'), java].every(existsSync) ? test : test.skip
run('control verifies independent approved certificate, package and downloaded bytes', async () => {
  const old = { ...process.env }; const originalFetch = global.fetch
  try {
    process.env.JAVA_HOME = java; process.env.PATH = join(java, 'bin') + ':' + process.env.PATH
    const fingerprint = execFileSync(join(tools, 'apksigner'), ['verify', '--print-certs', apk], { encoding: 'utf8', env: process.env }).match(/Signer #1 certificate SHA-256 digest: ([a-f0-9]+)/i)![1]
    Object.assign(process.env, { JOZO_CONTROL_SIGNING_CERT_SHA256: fingerprint, JOZO_TV_SIGNING_CERT_SHA256: '0'.repeat(64), JOZO_TV_R2_ENDPOINT: 'https://123abc.r2.cloudflarestorage.com', JOZO_TV_R2_BUCKET: 'jozo-tv-releases', JOZO_TV_R2_ACCESS_KEY_ID: 'test', JOZO_TV_R2_SECRET_ACCESS_KEY: 'test', JOZO_TV_R2_PUBLIC_BASE_URL: 'https://tv-updates.jozo.com.vn', JOZO_TV_APKSIGNER: join(tools, 'apksigner'), JOZO_TV_AAPT: join(tools, 'aapt') })
    const bytes = readFileSync(apk); send.mockClear(); global.fetch = jest.fn(async () => new Response(bytes)) as any
    const events: any[] = []
    let sendResolved = false
    send.mockImplementation(async (command: any) => {
      expect(command.input.ContentLength).toBe(bytes.length)
      const chunks: Buffer[] = []
      for await (const chunk of command.input.Body) chunks.push(chunk)
      expect(Buffer.concat(chunks)).toEqual(bytes)
      if (!sendResolved) expect(events.filter(e => e.stage === 'uploading').every(e => e.progress !== 100)).toBe(true)
      sendResolved = true
      return {}
    })
    const upload = (uploadTvRelease as any)
    const result = await upload(bytes, 'control', async (event: any) => {
      if (event.stage === 'uploading' && event.progress === 100) expect(sendResolved).toBe(true)
      events.push(event)
    })
    expect(events[0]).toMatchObject({ stage: 'validating', progress: null })
    expect(events).toContainEqual(expect.objectContaining({ stage: 'uploading', progress: 100, uploadedBytes: bytes.length, totalBytes: bytes.length }))
    expect(events).toContainEqual(expect.objectContaining({ stage: 'verifying', progress: 100, uploadedBytes: bytes.length, totalBytes: bytes.length }))
    expect(events.filter(e => e.stage === 'uploading').length).toBeGreaterThan(2)
    expect(result.apkUrl).toMatch(/^https:\/\/tv-updates\.jozo\.com\.vn\/control\//)
    expect(result.sizeBytes).toBe(bytes.length)
    process.env.JOZO_CONTROL_SIGNING_CERT_SHA256 = '0'.repeat(64)
    await expect(upload(bytes, 'control')).rejects.toMatchObject({ status: 422 })
    delete process.env.JOZO_CONTROL_SIGNING_CERT_SHA256
    await expect(upload(bytes, 'control')).rejects.toMatchObject({ status: 503 })
    process.env.JOZO_CONTROL_SIGNING_CERT_SHA256 = execFileSync(join(tools, 'apksigner'), ['verify', '--print-certs', tv], { encoding: 'utf8', env: process.env }).match(/Signer #1 certificate SHA-256 digest: ([a-f0-9]+)/i)![1]
    await expect(upload(readFileSync(tv), 'control')).rejects.toMatchObject({ status: 422 })
    process.env.JOZO_CONTROL_SIGNING_CERT_SHA256 = fingerprint
    global.fetch = jest.fn(async () => new Response('bad')) as any
    await expect(upload(bytes, 'control')).rejects.toMatchObject({ status: 503 })
  } finally { process.env = old; global.fetch = originalFetch }
}, 120000)
