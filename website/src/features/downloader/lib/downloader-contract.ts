export type GallerySettings = {
  liveMode: 'video' | 'photo' | 'both' | 'pair' | 'pvt'
  imageFormat: 'auto' | 'original' | 'gif' | 'mp4'
  acceptStill: boolean
}
export type MediaAsset = {
  index: number
  type: 'image' | 'video' | 'livePhoto'
  title: string
  duration?: number
  width: number
  height: number
  motionWidth?: number
  motionHeight?: number
  unavailable?: boolean
  photoUnavailable?: boolean
  motionStatus?: 'missing' | 'unknown'
  issue?: string
  thumbnail: string
  preview?: string
  directThumbnail?: string
  directPreview?: string
  quality?: string
}
export type MediaResult = {
  platform: 'douyin' | 'bilibili' | 'xiaohongshu'
  kind: 'images' | 'video'
  id: string
  sessionId: string
  title: string
  author: string
  url: string
  avatar: string
  directAvatar?: string
  cover: string
  directCover?: string
  notice: string
  current?: number
  linkedPart?: number
  canHydrate?: boolean
  hasDouyinMusic?: boolean
  assets: MediaAsset[]
}
export type DownloadFile = {
  id: string
  index: number
  name: string
  bytes: number
  type: string
  url: string
  previewUrl: string
  etag?: string
  width?: number
  height?: number
  quality?: string
  animated?: boolean
  paired?: boolean
  pvt?: boolean
  stillTime?: number
  role?: 'photo' | 'motion'
  hasAudio?: boolean
  douyinAudio?: 'music' | 'original' | 'silent' | 'unavailable'
  duration?: number
}
export type DownloadJob = {
  id: string
  downloadUrl: string
  streaming?: boolean
  status: 'queued' | 'running' | 'done' | 'failed' | 'cancelled'
  phase: string
  current: number
  count: number
  bytes: number
  total: number
  error: string
  recovering?: boolean
  retries?: number
  outputBytes?: number
  monitoringError?: string
  downloads?: { index: number; name: string; url: string; ready: boolean; streaming?: boolean }[]
  timings?: {
    firstReadyMs: number | null
    elapsedMs: number
    stages: Record<string, { count: number; waitMs: number; workMs: number; failures: number }>
  }
  animationLimits?: number[]
  failedIndices?: number[]
  failedItems?: { index: number; role?: 'photo' | 'motion' }[]
  files: DownloadFile[]
  archive: { name: string; bytes: number; url: string; etag?: string } | null
}
export type StartResult =
  | { state: 'ready'; media: MediaResult; job: DownloadJob }
  | { state: 'selection'; media: MediaResult; job: null }
export type StartLookup =
  StartResult | { state: 'pending'; job: null } | { state: 'failed'; job: null; error: string }

// Responses here describe the JSON sent by the downloader service. Keep this
// file free of runtime/browser imports so both app and contract tests can use it.
export type DownloadPosts = {
  resolve: {
    request: { text: string; deferGallery?: boolean }
    response: MediaResult
  }
  start: {
    request: { text: string; requestId: string; deferGallery?: boolean }
    response: StartResult
  }
  jobs: {
    request: {
      sessionId: string
      indices: number[]
      delivery?: 'album' | 'preview' | 'parts' | 'stream'
      allowPartial?: boolean
    } & Partial<GallerySettings>
    response: DownloadJob
  }
  [retryPath: `jobs/${string}/retry`]: {
    request: { rebuild?: boolean; keepAnimations?: boolean }
    response: DownloadJob
  }
}
