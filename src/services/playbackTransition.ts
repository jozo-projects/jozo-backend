import { randomUUID } from 'crypto'
import Redis from 'ioredis'
import { AddSongRequestBody } from '~/models/requests/Song.request'

type Expected = null | { videoId: string; playbackId: string } | { playbackId: string } | { raw: string }

// The compare, queue selection and replacement are one Redis operation, across replicas.
// Decode before any write: Lua errors do not roll Redis writes back.
const script = `
local current = redis.call('GET', KEYS[1])
if ARGV[1] == 'empty' then
  if current then return {0} end
elseif ARGV[1] == 'raw' then
  if current ~= ARGV[2] then return {0} end
elseif ARGV[1] == 'playback' then
  if not current or ARGV[3] == '' then return {0} end
  local ok, value = pcall(cjson.decode, current)
  if not ok or type(value) ~= 'table' or value.playback_id ~= ARGV[3] then return {0} end
else
  if not current or ARGV[2] == '' or ARGV[3] == '' then return {0} end
  local ok, value = pcall(cjson.decode, current)
  if not ok or type(value) ~= 'table' or value.video_id ~= ARGV[2] or value.playback_id ~= ARGV[3] then return {0} end
end
local index = tonumber(ARGV[6])
local entry = redis.call('LINDEX', KEYS[2], index)
if not entry and (index ~= 0 or ARGV[7] == 'required') then return {0} end
local encoded = ''
if entry then
  local song = cjson.decode(entry)
  song.playback_id = ARGV[4]
  song.timestamp = tonumber(ARGV[5])
  song.currentTime = 0
  song.isPlaying = true
  encoded = cjson.encode(song)
  if index == 0 then redis.call('LPOP', KEYS[2])
  else
    local entries = redis.call('LRANGE', KEYS[2], 0, -1)
    table.remove(entries, index + 1)
    redis.call('DEL', KEYS[2])
    if #entries > 0 then redis.call('RPUSH', KEYS[2], unpack(entries)) end
  end
  redis.call('SET', KEYS[1], encoded, 'EX', 3600)
  redis.call('SET', KEYS[3], '0')
  redis.call('SET', KEYS[4], 'play')
else
  redis.call('DEL', KEYS[1], KEYS[3], KEYS[4])
end
return {1, encoded, redis.call('LRANGE', KEYS[2], 0, -1)}
`

export async function transitionPlayback(redis: Redis, roomId: string, expected: Expected, index = 0, requireSong = false): Promise<{ changed: boolean; nowPlaying: AddSongRequestBody | null; queue: AddSongRequestBody[] }> {
  if (!Number.isInteger(index) || index < 0) return { changed: false, nowPlaying: null, queue: [] }
  const mode = expected === null ? 'empty' : 'raw' in expected ? 'raw' : 'videoId' in expected ? 'identity' : 'playback'
  const first = expected === null ? '' : 'raw' in expected ? expected.raw : 'videoId' in expected ? expected.videoId : ''
  const second = expected && 'playbackId' in expected ? expected.playbackId : ''
  const result = await redis.eval(script, 4, `room_${roomId}_now_playing`, `room_${roomId}_queue`, `room_${roomId}_current_time`, `room_${roomId}_playback`, mode, first, second, randomUUID(), Date.now(), index, requireSong ? 'required' : '') as [number, string?, string[]?]
  return { changed: result[0] === 1, nowPlaying: result[1] ? JSON.parse(result[1]) : null, queue: (result[2] || []).map(item => JSON.parse(item)) }
}
