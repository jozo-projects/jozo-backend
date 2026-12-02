import databaseService from '~/services/database.service'
import { uploadTvRelease } from '~/services/tvReleaseUpload.service'
import { createTvReleaseRouter } from './tvRelease.routes'

export const createControlReleaseRouter = (db: Parameters<typeof createTvReleaseRouter>[0], auth?: Parameters<typeof createTvReleaseRouter>[1], publish: (bytes: Buffer) => ReturnType<typeof uploadTvRelease> = bytes => uploadTvRelease(bytes, 'control')) =>
  createTvReleaseRouter(db, auth, publish, 'control_release_config')

export default createControlReleaseRouter(databaseService.roomDeviceAuthorizationStore)
