/* eslint-disable @typescript-eslint/no-explicit-any */
import { EventEmitter } from 'events'
import { randomUUID } from 'crypto'
import dayjs from 'dayjs'
import utc from 'dayjs/plugin/utc'
import timezone from 'dayjs/plugin/timezone'
import { ObjectId } from 'mongodb'
import ytdl from 'youtube-dl-exec'
import { RoomScheduleStatus } from '~/constants/enum'
import { HTTP_STATUS_CODE } from '~/constants/httpStatus'
import { SONG_QUEUE_MESSAGES } from '~/constants/messages'
import { ErrorWithStatus } from '~/models/Error'
import { AddSongRequestBody } from '~/models/requests/Song.request'
import { CacheService } from '~/services/cache.service'
import billService from '~/services/bill.service'
import databaseService from '~/services/database.service'
import { roomEventEmitter } from '~/services/room.service'
import redis from '~/services/redis.service'
import { transitionPlayback } from '~/services/playbackTransition'
import { SearchService } from '~/services/search.service'
import { historyService } from '~/services/songHistory.service'
import { songService } from '~/services/song.service'
import { Logger } from '~/utils/logger'

dayjs.extend(utc)
dayjs.extend(timezone)

export const roomMusicEventEmitter = new EventEmitter()

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36'

class RoomMusicServices {
  private readonly cacheService: CacheService
  private readonly searchService: SearchService
  private readonly logger: Logger

  constructor() {
    this.cacheService = new CacheService()
    this.searchService = new SearchService()
    this.logger = new Logger('RoomMusicServices')
  }

  async addSongToQueue(roomId: string, song: AddSongRequestBody, position: 'top' | 'end') {
    try {
      const queueKey = `room_${roomId}_queue`
      const pipeline = redis.pipeline()

      if (position === 'top') {
        pipeline.lpush(queueKey, JSON.stringify(song))
      } else {
        pipeline.rpush(queueKey, JSON.stringify(song))
      }

      const results = await pipeline.exec()
      if (!results)
        throw new ErrorWithStatus({
          message: 'Failed to add song to queue',
          status: HTTP_STATUS_CODE.INTERNAL_SERVER_ERROR
        })

      return (await redis.lrange(queueKey, 0, -1)).map((item: string) => JSON.parse(item))
    } catch (error) {
      this.logger.error('Error adding song to queue:', error)
      throw error
    }
  }

  async removeSongFromQueue(roomId: string, index: number) {
    try {
      const queueKey = `room_${roomId}_queue`
      const len = await redis.llen(queueKey)

      if (index >= 0 && index < len) {
        const pipeline = redis.pipeline()
        const lastElement = await redis.lindex(queueKey, -1)

        if (lastElement) {
          pipeline.lset(queueKey, index, lastElement)
          pipeline.ltrim(queueKey, 0, -2)
          await pipeline.exec()
        }
      }

      return (await redis.lrange(queueKey, 0, -1)).map((item: string) => JSON.parse(item))
    } catch (error) {
      this.logger.error('Error removing song from queue:', error)
      throw error
    }
  }

  async moveSongToHistory(roomId: string) {
    try {
      const queueKey = `room_${roomId}_queue`
      const nowPlaying = await redis.lpop(queueKey)

      if (nowPlaying) {
        const song = JSON.parse(nowPlaying)
        await historyService.saveSongHistory(roomId, song)
        return song
      }

      return null
    } catch (error) {
      this.logger.error('Error moving song to history:', error)
      throw error
    }
  }

  async advancePlayback(roomId: string, expected: null | { videoId: string; playbackId: string } | { playbackId: string } | { raw: string }, index = 0, requireSong = false) {
    const result = await transitionPlayback(redis, roomId, expected, index, requireSong)
    if (!result.changed || !result.nowPlaying) return result
    let song = result.nowPlaying
    let queue = result.queue
    try {
      ;[song] = await this.attachMediaMetadata([song])
      queue = await this.attachMediaMetadata(queue)
    } catch (error) {
      // The Redis transition has already committed; still announce it if the catalog is unavailable.
      this.logger.error('Failed to enrich playback metadata', error)
    }
    // Enrichment must not overwrite a later transition.
    await redis.eval("local v = redis.call('GET', KEYS[1]); if v then local ok, s = pcall(cjson.decode, v); if ok and s.playback_id == ARGV[1] then redis.call('SET', KEYS[1], ARGV[2], 'KEEPTTL') end end", 1,
      `room_${roomId}_now_playing`, result.nowPlaying.playback_id!, JSON.stringify(song))
    try {
      await songService.upsertSong({ video_id: song.video_id, title: song.title, author: song.author,
        duration: song.duration, url: song.url, thumbnail: song.thumbnail })
      await songService.recordPlayback(song.video_id)
    } catch (error) {
      this.logger.error('Failed to save song when playing next', error)
    }
    return { ...result, nowPlaying: song, queue }
  }

  async playNextSong(roomId: string, onlyIfIdle = false) {
    const raw = onlyIfIdle ? null : await redis.get(`room_${roomId}_now_playing`)
    return this.advancePlayback(roomId, raw === null ? null : { raw })
  }

  /**
   * @description Get songs in queue
   * @param roomId
   * @returns
   * @author QuangDoo
   */
  async getSongsInQueue(roomId: string): Promise<AddSongRequestBody[]> {
    const queueKey = `room_${roomId}_queue`
    const queue = (await redis.lrange(queueKey, 0, -1)).map((item: string) => JSON.parse(item) as AddSongRequestBody)
    return this.attachMediaMetadata(queue)
  }

  /**
   * @description Get now playing song
   * @param roomId
   * @returns
   * @author QuangDoo
   */
  async getNowPlaying(roomId: string): Promise<AddSongRequestBody | null> {
    const nowPlayingKey = `room_${roomId}_now_playing`
    let nowPlaying = await redis.get(nowPlayingKey)

    if (!nowPlaying) {
      return null // Không có bài hát đang phát
    }

    let parsedNowPlaying = JSON.parse(nowPlaying)
    // Upgrade pre-rollout entries without replacing a concurrent transition or
    // extending their TTL. All readers converge on the winning identity.
    while (typeof parsedNowPlaying.playback_id !== 'string' || !parsedNowPlaying.playback_id) {
      const upgraded = JSON.stringify({ ...parsedNowPlaying, playback_id: randomUUID() })
      nowPlaying = await redis.eval(
        "local v = redis.call('GET', KEYS[1]); if v == ARGV[1] then redis.call('SET', KEYS[1], ARGV[2], 'KEEPTTL'); return ARGV[2] end; return v",
        1, nowPlayingKey, nowPlaying, upgraded
      ) as string | null
      if (!nowPlaying) return null
      parsedNowPlaying = JSON.parse(nowPlaying)
    }

    // timestamp identifies the queue entry; position_timestamp samples currentTime.
    // Clients must not add elapsed time from the original queue timestamp again.
    const [rawPosition, playback] = await Promise.all([
      redis.get(`room_${roomId}_current_time`),
      redis.get(`room_${roomId}_playback`)
    ])
    const positionTimestamp = Date.now()
    let observed: unknown
    try {
      observed = rawPosition === null ? null : JSON.parse(rawPosition)
    } catch {
      /* Ignore malformed legacy state. */
    }
    let isPlaying = playback !== 'pause'
    let duration = parsedNowPlaying.duration
    let position = Number.isFinite(parsedNowPlaying.timestamp)
      ? Math.max(0, (positionTimestamp - parsedNowPlaying.timestamp) / 1000)
      : 0
    if (typeof observed === 'number' && Number.isFinite(observed) && observed >= 0) {
      // Legacy play/pause endpoints persist a scalar, including explicit zero.
      position = observed
    } else if (observed && typeof observed === 'object') {
      const sample = observed as { videoId?: string; currentTime?: number; duration?: number; timestamp?: number; isPlaying?: boolean }
      if (
        sample.videoId === parsedNowPlaying.video_id &&
        Number.isFinite(sample.currentTime) &&
        sample.currentTime! >= 0 &&
        Number.isFinite(sample.timestamp) &&
        Number.isFinite(parsedNowPlaying.timestamp) &&
        sample.timestamp! > parsedNowPlaying.timestamp &&
        sample.timestamp! <= positionTimestamp
      ) {
        if (Number.isFinite(sample.duration) && sample.duration! > 0) duration = sample.duration
        isPlaying = playback === 'pause' ? false : typeof sample.isPlaying === 'boolean' ? sample.isPlaying : isPlaying
        const age = positionTimestamp - sample.timestamp!
        // Video reports at most every 5s. Missing reports cannot prove playback
        // through a long outage/stall; keep its last position instead of fake EOF.
        position = sample.currentTime! + (isPlaying && age <= 5000 ? age / 1000 : 0)
      }
    }
    const currentTime = Math.max(0, Math.min(position, Number.isFinite(duration) && duration > 0 ? duration : Infinity))

    const enriched = await this.attachMediaMetadata([parsedNowPlaying])
    return {
      ...enriched[0],
      duration,
      currentTime,
      position_timestamp: positionTimestamp,
      isPlaying
    }
  }

  private async attachMediaMetadata(songs: AddSongRequestBody[]): Promise<AddSongRequestBody[]> {
    if (!songs.length) return songs
    const saved = await songService.getSavedSongsByVideoIds(songs.map((song) => song.video_id))
    return songs.map((song) => {
      const media = saved[song.video_id]
      return {
        ...song,
        ...(media?.media_id ? { media_id: media.media_id } : {}),
        ...(media?.hls_url ? { hls_url: media.hls_url } : {}),
        ...(media?.media_status ? { media_status: media.media_status } : {})
      }
    })
  }

  /**
   * @description Remove all songs in queue
   * @param roomId
   * @author QuangDoo
   */
  async removeAllSongsInQueue(roomId: string) {
    const queueKey = `room_${roomId}_queue`
    await redis.del(queueKey)
  }

  /**
   * @description Lấy thông tin video từ YouTube và map thành AddSongRequestBody
   * @param videoId - ID của video YouTube
   * @returns AddSongRequestBody
   * @author QuangDoo
   */
  async getVideoInfo(videoId: string): Promise<AddSongRequestBody> {
    const videoUrl = `https://youtu.be/${videoId}`
    /** Gọi yt‑dlp qua youtube‑dl‑exec – mất ~400 ms */
    // Client web thường không còn progressive MP4; android/mweb vẫn có itag 18 (360p mp4).
    // Không truyền --format khi dump JSON để tránh fail sớm khi selector không khớp.
    // extractorArgs chưa có trong Flags type của youtube-dl-exec nhưng yt-dlp hỗ trợ
    const info = (await ytdl(videoUrl, {
      dumpSingleJson: true,
      noWarnings: true,
      noCheckCertificates: true,
      forceIpv4: true,
      geoBypassCountry: 'VN',
      // yt-dlp does not enable Node automatically, even when Node is installed.
      // Explicitly enable it to solve YouTube signature/n challenges in the container.
      jsRuntimes: 'node',
      extractorArgs: 'youtube:player_client=android,mweb',
      addHeader: [`User-Agent: ${UA}`, 'Referer: https://www.youtube.com/']
    } as any)) as any

    const formats: any[] = info.formats ?? []

    // Chỉ lấy progressive MP4 (1 file video+audio) — không dùng HLS
    const progressive =
      formats.find(
        (f) =>
          f.ext === 'mp4' &&
          f.vcodec !== 'none' &&
          f.acodec !== 'none' &&
          f.protocol === 'https' &&
          typeof f.url === 'string'
      ) ||
      formats.find(
        (f) => f.vcodec !== 'none' && f.acodec !== 'none' && f.protocol === 'https' && typeof f.url === 'string'
      )

    if (!progressive) {
      throw new Error('Không tìm thấy format MP4 progressive phù hợp')
    }

    return {
      video_id: videoId,
      title: info.title ?? '',
      duration: info.duration,
      url: progressive.url,
      thumbnail: info.thumbnail ?? info.thumbnails?.[0]?.url,
      author: info.uploader ?? 'Jozo music - recording',
      format_type: 'progressive',
      headers: progressive.http_headers || {},
      required_headers: {}
    }
  }

  async updateQueue(roomId: string, queue: AddSongRequestBody[]) {
    const queueKey = `room_${roomId}_queue`
    await redis.del(queueKey)
    await redis.rpush(queueKey, ...queue.map((song) => JSON.stringify(song)))

    return queue
  }

  /**
   * @description Play song at specific index in queue
   * @param roomId - Room ID
   * @param index - Index of song in queue to play
   * @returns The now playing song and updated queue
   * @author QuangDoo
   */
  async playChosenSong(roomId: string, index: number) {
    const raw = await redis.get(`room_${roomId}_now_playing`)
    return this.advancePlayback(roomId, raw === null ? null : { raw }, index, true)
  }

  async getLocalSongNames(keyword: string, isKaraoke: boolean = false): Promise<string[]> {
    const clean = keyword.trim()
    if (clean.length < 2) return []

    // searchSongs returns candidates ordered by play_count; stable partition keeps popularity within each group.
    const songs = await songService.searchSongs(clean, 20)
    if (isKaraoke) {
      songs.sort((a, b) => Number(/karaoke/i.test(b.title)) - Number(/karaoke/i.test(a.title)))
    }
    const unique = new Set<string>()
    const titles: string[] = []
    for (const song of songs) {
      const title = song.title.trim()
      const key = title
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/đ/gi, 'd')
        .toLowerCase()
      if (!key || unique.has(key)) continue
      unique.add(key)
      titles.push(title)
      if (titles.length === 12) break
    }
    return titles
  }

  async getSongName(keyword: string, isKaraoke: boolean = false): Promise<string[]> {
    try {
      const cacheKey = `search_results_v2_${this.searchService.normalizeKeyword(keyword)}_${isKaraoke ? 'karaoke' : 'normal'}`

      // Try to get from cache first
      const cachedResults = await this.cacheService.get(cacheKey)
      if (cachedResults) {
        try {
          const cached = JSON.parse(cachedResults)
          if (Array.isArray(cached) && cached.length) return cached
        } catch { /* Retry stale/malformed or empty cache entries. */ }
      }

      // If keyword is too short, return trending searches
      if (keyword.length < 2) {
        return await this.getTrendingSearches(isKaraoke)
      }

      // Perform search
      const searchResults = await this.searchService.search(keyword, isKaraoke)

      // Cache results
      if (searchResults.length) await this.cacheService.setex(cacheKey, 3600, JSON.stringify(searchResults))

      // Update trending searches
      await this.updateSearchTrends(searchResults[0], isKaraoke ? 'karaoke' : 'song')

      return searchResults
    } catch (error) {
      this.logger.error('Error getting song name:', error)
      return []
    }
  }

  private parseSearchTrends(raw: string | null): { keyword: string; count: number }[] {
    if (!raw) return []
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch {
      return []
    }
    if (!Array.isArray(parsed)) return []
    return parsed.flatMap((item) => {
      const keyword = typeof item === 'string' ? item.trim() : typeof item?.keyword === 'string' ? item.keyword.trim() : ''
      if (!keyword) return []
      const count = Number.isSafeInteger(item?.count) && item.count > 0 ? item.count : 1
      return [{ keyword, count }]
    })
  }

  private async getTrendingSearches(isKaraoke: boolean): Promise<string[]> {
    const trendingKey = isKaraoke ? 'trending_karaoke_searches' : 'trending_music_searches'
    const cachedTrending = await this.cacheService.get(trendingKey)

    const trending = this.parseSearchTrends(cachedTrending)
    if (trending.length) {
      return trending.slice(0, 15).map((item) => item.keyword)
    }

    return isKaraoke
      ? ['Karaoke Việt Nam', 'Karaoke Nhạc Trẻ', 'Karaoke Bolero', 'Karaoke English', 'Karaoke Trữ Tình']
      : ['BLACKPINK', 'BTS', 'Sơn Tùng MTP', 'Bích Phương', 'Đen Vâu']
  }

  private async updateSearchTrends(keyword: string | undefined, type: 'karaoke' | 'song'): Promise<void> {
    if (typeof keyword !== 'string' || !keyword.trim()) return
    keyword = keyword.trim()
    try {
      const trendingKey = type === 'karaoke' ? 'trending_karaoke_searches' : 'trending_music_searches'
      const trending = await this.cacheService.get(trendingKey)
      let trendingList = this.parseSearchTrends(trending)
      const normalizedKeyword = keyword.toLowerCase()
      const existingIndex = trendingList.findIndex((item) => item.keyword.toLowerCase() === normalizedKeyword)

      if (existingIndex >= 0) {
        trendingList[existingIndex].count += 1
      } else {
        trendingList.push({ keyword, count: 1 })
      }
      trendingList.sort((a, b) => b.count - a.count)
      trendingList = trendingList.slice(0, 15)

      await this.cacheService.setex(trendingKey, 24 * 3600, JSON.stringify(trendingList))
    } catch (error) {
      this.logger.error('Error updating search trends:', error)
    }
  }

  /**
   * @description Send notification from client to admin with roomId and message
   * @param roomId - Room ID
   * @param message - Notification message
   * @returns Promise<void>
   * @author QuangDoo
   */
  async sendNotificationToAdmin(roomId: string, message: string): Promise<{ message: string; timestamp: number }> {
    try {
      const notification = {
        message,
        timestamp: Date.now()
      }

      const redisKey = `room_${roomId}_notification`
      await this.cacheService.setex(redisKey, 24 * 60 * 60, JSON.stringify(notification))
      roomMusicEventEmitter.emit('admin_notification', { roomId, ...notification })

      return notification
    } catch (error) {
      this.logger.error(`Error sending notification to room ${roomId}:`, error)
      throw new Error('Failed to send notification')
    }
  }

  /**
   * @description Solve request from client to admin with roomId and request
   * @param roomId - Room ID
   * @param request - Request message
   * @returns Promise<void>
   * @author QuangDoo
   */
  async solveRequest(roomId: string) {
    try {
      const notificationKey = `room_${roomId}_notification`
      const notification = await this.cacheService.get(notificationKey)

      if (!notification) {
        throw new Error('Notification not found')
      }

      await this.cacheService.del(notificationKey)
    } catch (error) {
      this.logger.error('Error solving request:', error)
      throw error
    }
  }

  /**
   * @description Send new order notification to admin with order details
   * @param roomId - Room ID
   * @param orderData - Order information
   * @returns Promise<{ message: string; timestamp: number; orderData: any }>
   * @author QuangDoo
   */
  async sendNewOrderNotificationToAdmin(
    roomId: string,
    orderData: {
      orderId: string
      items: Array<{ itemId: string; name: string; quantity: number; price: number; note?: string }>
      totalAmount: number
      customerInfo: { roomName: string; roomScheduleId: string }
      itemDeltas?: Array<{ itemId: string; delta: number }>
      cart?: any
      roomScheduleId?: string
    }
  ): Promise<{ message: string; timestamp: number; notificationId: string; orderData: any }> {
    try {
      const notificationId = Date.now().toString()
      const roomScheduleId = orderData.roomScheduleId || orderData.customerInfo?.roomScheduleId
      const itemDeltas =
        orderData.itemDeltas ?? orderData.items.map((item) => ({ itemId: item.itemId, delta: item.quantity }))

      const notification = {
        operationalEventId: randomUUID(),
        message: `Đơn hàng mới từ phòng ${roomId}`,
        timestamp: Number(notificationId),
        notificationId,
        orderData: {
          roomId,
          notificationId,
          orderId: notificationId,
          roomScheduleId,
          itemDeltas,
          cart: orderData.cart,
          items: orderData.items,
          totalAmount: orderData.totalAmount,
          customerInfo: orderData.customerInfo,
          createdAt: new Date().toISOString(),
          servedAt: undefined as string | undefined,
          servedBy: undefined as string | undefined
        }
      }

      const redisKey = `room_${roomId}_new_order_${notificationId}`
      await this.cacheService.setex(redisKey, 24 * 60 * 60, JSON.stringify(notification))
      roomMusicEventEmitter.emit('admin_notification', {
        type: 'new_order',
        roomId,
        ...notification
      })

      return notification
    } catch (error) {
      this.logger.error(`Error sending new order notification to room ${roomId}:`, error)
      throw new ErrorWithStatus({
        message: 'Failed to send new order notification',
        status: HTTP_STATUS_CODE.INTERNAL_SERVER_ERROR
      })
    }
  }
  async addSongsToQueue(roomId: string, songs: AddSongRequestBody[]) {
    try {
      const queueKey = `room_${roomId}_queue`
      await redis.del(queueKey)
      await redis.rpush(queueKey, ...songs.map((song) => JSON.stringify(song)))

      return songs
    } catch (error) {
      this.logger.error(`Error adding songs to queue for room ${roomId}:`, error)
      throw new ErrorWithStatus({
        message: 'Failed to add songs to queue',
        status: HTTP_STATUS_CODE.INTERNAL_SERVER_ERROR
      })
    }
  }

  async findActiveBillSchedule(room: { _id: ObjectId }) {
    const now = dayjs().tz('Asia/Ho_Chi_Minh')
    const startOfDay = now.startOf('day').toDate()
    const endOfDay = now.endOf('day').toDate()

    // Lấy danh sách schedule đã có bill (coi như đã success) để loại bỏ khỏi kết quả
    const billedScheduleIds = (
      await databaseService.bills.find({ roomId: room._id }).project({ scheduleId: 1 }).toArray()
    )
      .map((bill) => {
        const idStr = bill.scheduleId?.toString()
        return idStr && ObjectId.isValid(idStr) ? new ObjectId(idStr) : null
      })
      .filter((id): id is ObjectId => id !== null)

    // Helper: tìm lịch gần nhất theo thời gian dựa trên danh sách status
    const findNearestSchedule = async (statuses: RoomScheduleStatus[]) => {
      const match: Record<string, any> = {
        roomId: room._id,
        status: { $in: statuses },
        startTime: { $gte: startOfDay, $lte: endOfDay }
      }
      if (billedScheduleIds.length) {
        match._id = { $nin: billedScheduleIds }
      }

      return (
        await databaseService.roomSchedule
          .aggregate([
            { $match: match },
            { $addFields: { timeDistance: { $abs: { $subtract: ['$startTime', now.toDate()] } } } },
            { $sort: { timeDistance: 1, startTime: -1 } }, // gần nhất hiện tại, ưu tiên startTime mới hơn khi bằng nhau
            { $limit: 1 }
          ])
          .toArray()
      )[0]
    }

    // Chỉ lấy lịch InUse trong hôm nay; bỏ Booked
    return await findNearestSchedule([RoomScheduleStatus.InUse])
  }

  async getBillByRoom(roomIndex: number, actualEndTime?: string) {
    const room = await databaseService.rooms.findOne({ roomId: roomIndex })
    if (!room?._id) {
      throw new ErrorWithStatus({
        message: 'Room not found',
        status: HTTP_STATUS_CODE.NOT_FOUND
      })
    }

    const activeSchedule = await this.findActiveBillSchedule(room)

    if (!activeSchedule) {
      // Không còn lịch hợp lệ (đã tính bill hoặc không có lịch), trả về null
      return null
    }

    // Phiên đang InUse: bill xem trên phòng phải tính tới **giờ hiện tại**, không dùng schedule.endTime (slot đặt trước — hay bị +1 phút / +X so với thực tế).
    const effectiveEndTime = actualEndTime ?? dayjs().tz('Asia/Ho_Chi_Minh').toISOString()
    const startIso =
      activeSchedule.startTime instanceof Date
        ? activeSchedule.startTime.toISOString()
        : new Date(activeSchedule.startTime as string | number | Date).toISOString()
    return billService.getBill(activeSchedule._id?.toString(), effectiveEndTime, undefined, undefined, startIso)
  }

  /**
   * Khách bấm kết thúc: lấy bill phiên InUse hiện tại (cùng logic GET bill) và in ngay; báo quản lý qua socket.
   * Giới hạn 30 giây một lần / phòng (FE nên disable nút tương ứng); nếu không có phiên hoặc in lỗi thì bỏ lock để gọi lại được.
   */
  async requestEndSessionPrintBill(roomIndex: number) {
    const REQUEST_END_COOLDOWN_SEC = 30
    const cooldownKey = `room_${roomIndex}_request_end_cooldown`

    const acquired = await redis.set(cooldownKey, '1', 'EX', REQUEST_END_COOLDOWN_SEC, 'NX')
    if (acquired !== 'OK') {
      const ttl = await redis.ttl(cooldownKey)
      const waitSec = ttl > 0 ? ttl : REQUEST_END_COOLDOWN_SEC
      throw new ErrorWithStatus({
        message: `Chỉ có thể yêu cầu kết thúc mỗi ${REQUEST_END_COOLDOWN_SEC} giây một lần. Thử lại sau ${waitSec} giây.`,
        status: HTTP_STATUS_CODE.TOO_MANY_REQUEST
      })
    }

    try {
      const billPreview = await this.getBillByRoom(roomIndex)
      if (!billPreview) {
        throw new ErrorWithStatus({
          message: 'Không có phiên sử dụng phòng đang hoạt động hoặc đã tính bill',
          status: HTTP_STATUS_CODE.UNPROCESSABLE_ENTITY
        })
      }

      const printed = await billService.printBill(billPreview)
      roomMusicEventEmitter.emit('admin_notification', {
        type: 'request_end',
        roomId: String(roomIndex),
        message: 'Khách yêu cầu kết thúc — đã gửi lệnh in bill',
        timestamp: Date.now()
      })

      return printed
    } catch (error) {
      await redis.del(cooldownKey)
      throw error
    }
  }

  async getSongsInCollection(options?: { page?: number; limit?: number; keyword?: string }) {
    const page = options?.page ?? 1
    const limit = options?.limit ?? 50
    const keyword = options?.keyword?.trim()

    // Validate pagination
    const pageNum = Math.max(1, page)
    const limitNum = options?.limit === undefined ? 50 : Math.max(1, limit)
    const skip = (pageNum - 1) * limitNum

    // Nếu có keyword, sử dụng search logic
    if (keyword) {
      // Lấy đủ kết quả để paginate (theo số trang × limit; trần rộng để thư viện lớn vẫn search được)
      const maxSearchLimit = Math.min(200_000, pageNum * limitNum)
      const searchResults = await songService.searchSongs(keyword, maxSearchLimit)

      // Tính toán pagination
      const total = searchResults.length
      const paginatedResults = searchResults.slice(skip, skip + limitNum)
      const enrichedResults = await this.attachMediaMetadata(paginatedResults as AddSongRequestBody[])
      const hasMoreResults = total >= maxSearchLimit // Nếu đạt max limit, có thể còn nhiều kết quả hơn

      return {
        songs: enrichedResults,
        pagination: {
          page: pageNum,
          limit: limitNum,
          total: hasMoreResults ? maxSearchLimit : total, // Nếu có nhiều hơn, chỉ hiển thị số đã tìm được
          totalPages: hasMoreResults ? Math.ceil(maxSearchLimit / limitNum) : Math.ceil(total / limitNum),
          hasNextPage: hasMoreResults || skip + limitNum < total,
          hasPrevPage: pageNum > 1
        }
      }
    }

    // Nếu không có keyword, chỉ paginate tất cả songs
    const [songs, total] = await Promise.all([
      databaseService.songs.find({}).sort({ updated_at: -1, created_at: -1 }).skip(skip).limit(limitNum).toArray(),
      databaseService.songs.countDocuments({})
    ])

    const songsWithMedia = await this.attachMediaMetadata(songs as AddSongRequestBody[])

    return {
      songs: songsWithMedia,
      pagination: {
        page: pageNum,
        limit: limitNum,
        total: total,
        totalPages: Math.ceil(total / limitNum),
        hasNextPage: skip + limitNum < total,
        hasPrevPage: pageNum > 1
      }
    }
  }


  async moveQueueBetweenRooms(
    sourceRoomId: string,
    targetRoomId: string
  ): Promise<{
    movedCount: number
    sourceRoomId: string
    targetRoomId: string
    targetQueue: AddSongRequestBody[]
  }> {
    if (sourceRoomId === targetRoomId) {
      throw new ErrorWithStatus({
        message: SONG_QUEUE_MESSAGES.MOVE_QUEUE_SAME_ROOM,
        status: HTTP_STATUS_CODE.BAD_REQUEST
      })
    }

    const sourceRoomIndex = Number(sourceRoomId)
    const targetRoomIndex = Number(targetRoomId)
    if (Number.isNaN(sourceRoomIndex) || Number.isNaN(targetRoomIndex)) {
      throw new ErrorWithStatus({
        message: SONG_QUEUE_MESSAGES.MOVE_QUEUE_ROOM_NOT_FOUND,
        status: HTTP_STATUS_CODE.NOT_FOUND
      })
    }

    const [sourceRoom, targetRoom] = await Promise.all([
      databaseService.rooms.findOne({ roomId: sourceRoomIndex }),
      databaseService.rooms.findOne({ roomId: targetRoomIndex })
    ])

    if (!sourceRoom || !targetRoom) {
      throw new ErrorWithStatus({
        message: SONG_QUEUE_MESSAGES.MOVE_QUEUE_ROOM_NOT_FOUND,
        status: HTTP_STATUS_CODE.NOT_FOUND
      })
    }

    const sourceQueueKey = `room_${sourceRoomId}_queue`
    const targetQueueKey = `room_${targetRoomId}_queue`

    // One Redis operation prevents a newly added source song being deleted between read and delete.
    // Decode everything and check target type before any write; Redis scripts do not roll back errors.
    const [movedCount, targetRaw] = (await redis.eval(`
      local source = redis.call('LRANGE', KEYS[1], 0, -1)
      local target = redis.call('LRANGE', KEYS[2], 0, -1)
      local songs = {}
      for i, raw in ipairs(source) do
        local song = cjson.decode(raw)
        song.timestamp = nil; song.position_timestamp = nil; song.currentTime = nil
        song.isPlaying = nil; song.position = nil
        songs[i] = cjson.encode(song)
      end
      for _, song in ipairs(songs) do redis.call('RPUSH', KEYS[2], song) end
      if #songs > 0 then redis.call('DEL', KEYS[1]) end
      return {#songs, redis.call('LRANGE', KEYS[2], 0, -1)}
    `, 2, sourceQueueKey, targetQueueKey)) as [number, string[]]
    const targetQueue = targetRaw.map((item) => JSON.parse(item))

    if (movedCount === 0) return { movedCount, sourceRoomId, targetRoomId, targetQueue }

    roomEventEmitter.emit('queue_updated', { roomId: sourceRoomId, queue: [] })
    roomEventEmitter.emit('queue_updated', { roomId: targetRoomId, queue: targetQueue })

    return {
      movedCount,
      sourceRoomId,
      targetRoomId,
      targetQueue
    }
  }
}

export const roomMusicServices = new RoomMusicServices()
