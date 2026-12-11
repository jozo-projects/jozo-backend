// Isolated resolver tests: no database, Redis, live rooms or YouTube requests.
jest.mock('~/services/redis.service', () => ({ __esModule: true, default: {} }))
jest.mock('~/services/database.service', () => ({ __esModule: true, default: {} }))
jest.mock('~/services/bill.service', () => ({ __esModule: true, default: {} }))
jest.mock('~/services/room.service', () => ({ roomEventEmitter: new (require('events').EventEmitter)() }))
jest.mock('~/services/cache.service', () => ({ CacheService: class {} }))
jest.mock('~/services/search.service', () => ({ SearchService: class {} }))
jest.mock('~/services/songHistory.service', () => ({ historyService: {} }))
jest.mock('~/services/song.service', () => ({ songService: {} }))
jest.mock('~/utils/logger', () => ({ Logger: class {} }))
jest.mock('youtube-dl-exec', () => jest.fn())

import ytdl from 'youtube-dl-exec'
import { roomMusicServices } from './roomMusic.service'

const progressive = {
  format_id: '18', ext: 'mp4', protocol: 'https',
  vcodec: 'avc1.42001E', acodec: 'mp4a.40.2', url: 'https://cdn.example.test/video.mp4'
}

describe('MP4 fallback resolver', () => {
  beforeEach(() => jest.clearAllMocks())

  it('explicitly enables Node challenge solving and returns progressive video with audio', async () => {
    jest.mocked(ytdl).mockResolvedValue({ title: 'Fixture', duration: 30, formats: [progressive] } as any)
    const result = await roomMusicServices.getVideoInfo('kaBRnhxPLdE')
    expect(ytdl).toHaveBeenCalledWith('https://youtu.be/kaBRnhxPLdE', expect.objectContaining({
      jsRuntimes: 'node', extractorArgs: 'youtube:player_client=android,mweb', dumpSingleJson: true
    }))
    expect(result).toMatchObject({ video_id: 'kaBRnhxPLdE', url: progressive.url, format_type: 'progressive' })
  })

  it('does not return storyboard images as playable media', async () => {
    jest.mocked(ytdl).mockResolvedValue({ formats: [
      { ext: 'mhtml', protocol: 'mhtml', vcodec: 'none', acodec: 'none', url: 'https://cdn.example.test/storyboard' }
    ] } as any)
    await expect(roomMusicServices.getVideoInfo('kaBRnhxPLdE')).rejects.toThrow('Không tìm thấy format MP4 progressive phù hợp')
  })
})
