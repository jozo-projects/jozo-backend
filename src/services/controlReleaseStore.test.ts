import databaseService from './database.service'

test('production release store permits the control metadata collection', () => {
  let error: unknown
  try { databaseService.roomDeviceAuthorizationStore.collection('control_release_config') } catch (e) { error = e }
  expect((error as Error | undefined)?.message).not.toBe('PROTECTED_COLLECTION')
})
