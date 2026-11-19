import { GetObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3'

// Dedicated private bucket and bucket-scoped credentials; never reuse the public HLS configuration.
export function privateEventStorage() {
  const { EVENT_R2_ENDPOINT: endpoint, EVENT_R2_BUCKET: bucket, EVENT_R2_ACCESS_KEY_ID: accessKeyId, EVENT_R2_SECRET_ACCESS_KEY: secretAccessKey } = process.env
  if (!endpoint || !bucket || !accessKeyId || !secretAccessKey) throw new Error('PRIVATE_EVENT_STORAGE_NOT_CONFIGURED')
  const url = new URL(endpoint)
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash || url.pathname !== '/') throw new Error('INVALID_PRIVATE_EVENT_ENDPOINT')
  const client = new S3Client({ region: 'auto', endpoint, credentials: { accessKeyId, secretAccessKey } })
  return {
    async put(key: string, data: Buffer, contentType: string) {
      await client.send(new PutObjectCommand({ Bucket: bucket, Key: key, Body: data, ContentType: contentType }))
    },
    async get(key: string): Promise<Buffer> {
      const result = await client.send(new GetObjectCommand({ Bucket: bucket, Key: key }))
      if (!result.Body) throw new Error('MISSING_OBJECT')
      const bytes = await result.Body.transformToByteArray()
      if (bytes.length > 1024 * 1024) throw new Error('OBJECT_TOO_LARGE')
      return Buffer.from(bytes)
    }
  }
}
