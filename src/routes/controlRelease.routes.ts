import databaseService from '~/services/database.service'
import { uploadTvRelease } from '~/services/tvReleaseUpload.service'
import { createTvReleaseRouter } from './tvRelease.routes'
import { ReleasePublisher } from '~/services/releaseUploadJobs.service'

export const createControlReleaseRouter = (
  db: Parameters<typeof createTvReleaseRouter>[0],
  auth?: Parameters<typeof createTvReleaseRouter>[1],
  publish: ReleasePublisher = (bytes, progress) => uploadTvRelease(bytes, 'control', progress)
) => createTvReleaseRouter(db, auth, publish, 'control_release_config')

export default createControlReleaseRouter(databaseService.roomDeviceAuthorizationStore)
