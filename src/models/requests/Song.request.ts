export interface AddSongRequestBody {
  video_id: string
  title: string
  thumbnail: string
  author: string
  url?: string
  position?: 'top' | 'end'
  duration?: number
  // Thêm các trường mới cho HLS support
  format_type?: 'hls' | 'progressive'
  headers?: Record<string, string>
  required_headers?: Record<string, string>
  media_id?: string
  hls_url?: string
  media_status?: 'pending' | 'downloading' | 'encoding' | 'uploading' | 'ready' | 'failed'
  timestamp?: number
  playback_id?: string
  currentTime?: number
  // Sampling clock for currentTime; timestamp remains the queue-entry identity.
  position_timestamp?: number
  isPlaying?: boolean
}

export interface MoveQueueRequestBody {
  targetRoomId: string
}
