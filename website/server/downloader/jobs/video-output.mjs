import { stat, rm, rename, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { resourceError, sizeLimitError } from '../infrastructure/limits.mjs'
import { runMedia } from '../media/process.mjs'
import { mediaTool as tool } from '../media/tools.mjs'
import { muxRemoteMp4 } from '../media/streaming.mjs'
import { reusableMp4 } from '../media/mp4-reuse.mjs'
import { addDouyinMusic, hasSound } from '../media/douyin-music.mjs'
import { pairedMovie } from '../media/live-photo-mov.mjs'
import { videoName } from './output-plan.mjs'

async function probe(file, signal) {
  try {
    const raw = await runMedia(
      await tool('ffprobe'),
      [
        '-v',
        'error',
        '-show_entries',
        'stream=codec_type,width,height:format=duration',
        '-of',
        'json',
        file,
      ],
      signal,
      { idleMs: 15000 },
    )
    const data = JSON.parse(raw),
      v = data.streams?.find((x) => x.codec_type === 'video')
    return {
      width: v?.width || 0,
      height: v?.height || 0,
      duration: Number(data.format?.duration) || 0,
      hasAudio: data.streams?.some((x) => x.codec_type === 'audio') || false,
    }
  } catch (error) {
    if (signal.aborted) throw error
    return {}
  }
}

// One processor per job: all parts share the same queues, abort signal,
// progress budget and (only for a Douyin gallery) optional soundtrack.
export function createVideoProcessor(
  {
    media,
    network,
    streams,
    metadata: metadataPool,
    resolver,
    muxOptions,
    maxFileBytes,
    maxJobBytes,
  },
  { job, dir, signal, stage, download, onProgress, checkLimits },
) {
  const { result } = job.session
  const run = (command, args) =>
    stage('mux', media, () => runMedia(command, args, signal, { progress: true }))
  // Share the soundtrack only within this gallery job. Release the media
  // worker before waiting on the network so other clips can still finish.
  const musicPath = path.join(dir, 'douyin.music')
  const musicLimit = Math.min(maxFileBytes, 16 * 1024 ** 2)
  let musicTask
  const prepareAudio = async (clip, metadata) => {
    const urls = result.douyinMusicUrls
    if (!(metadata.duration > 0 && metadata.duration <= 60) || metadata.hasAudio === undefined)
      return
    try {
      if (metadata.hasAudio && (await stage('checkAudio', media, () => hasSound(clip, signal))))
        return 'original'
      if (!urls?.length) return 'silent'
      musicTask ??= download(
        urls,
        musicPath,
        result.url,
        AbortSignal.any([signal, AbortSignal.timeout(12000)]),
        musicLimit,
      )
      await musicTask
      await stage('music', media, () => addDouyinMusic(clip, musicPath, metadata.duration, signal))
      metadata.hasAudio = true
      return 'music'
    } catch (error) {
      signal.throwIfAborted()
      checkLimits()
      // An oversized optional track can be skipped. A progress error
      // (job budget) or any actual server resource limit remains fatal.
      const musicTooLarge =
        musicLimit < maxFileBytes && error?.code === 'DOWNLOAD_TOO_LARGE' && !error.progressFailure
      if (resourceError(error) && !musicTooLarge) throw error
      return urls?.length ? 'unavailable' : undefined
    }
  }
  async function streamTracks(sources, index, target, name, type) {
    job.phase = `正在边合并边下载 · ${sources.quality}`
    const part = job.parts?.find((part) => part.index === index)
    const stream = { path: target, name, type, bytes: 0, status: 'running' }
    if (part) part.stream = stream
    else job.stream = stream
    await stage('stream', streams, () =>
      stage('download', network, async () =>
        muxRemoteMp4(sources, target, {
          ...muxOptions,
          sourceOptions: { ...muxOptions.sourceOptions, retryWithRange: true },
          command: await tool('ffmpeg'),
          signal,
          owner: job.session.owner,
          maxBytes: Math.min(maxFileBytes, maxJobBytes),
          onProgress: (key) => onProgress(`${index}:${key}`),
          onSourceTiming: (ms, failed) => job.timings.record('sourceOpen', ms, failed),
          onRecovery: (key, state) => {
            const id = `${index}:${key}:${state.start}`
            if (state.retrying) {
              job.recovering.add(id)
              job.retries++
            } else job.recovering.delete(id)
          },
          onOutput: (bytes) => {
            job.outputBytes += bytes - stream.bytes
            stream.bytes = bytes
            checkLimits()
            job.timings.ready()
            if (part) part.publishStream()
            else job.publishStream()
          },
        }),
      ),
    )
  }
  async function mergeTracks(sources, index, target) {
    job.phase = `正在下载音画 · ${sources.quality}`
    const video = path.join(dir, `${index}.video`),
      audio = path.join(dir, `${index}.audio`)
    const pair = new AbortController()
    const pairSignal = AbortSignal.any([signal, pair.signal])
    const downloads = [
      download(sources.video, video, sources.referer, pairSignal),
      download(sources.audio, audio, sources.referer, pairSignal),
    ]
    try {
      await Promise.all(downloads)
    } catch (error) {
      // Stop just this pair. Other items in the gallery can still finish.
      pair.abort(error)
      const results = await Promise.allSettled(downloads)
      const fatal = results.find((r) => r.status === 'rejected' && resourceError(r.reason))
      if (fatal) throw fatal.reason
      throw error
    }
    job.phase = '正在合并音画'
    await run(await tool('ffmpeg'), [
      '-hide_banner',
      '-loglevel',
      'error',
      '-nostdin',
      '-y',
      '-i',
      video,
      '-i',
      audio,
      '-map',
      '0:v:0',
      '-map',
      '1:a:0',
      '-c',
      'copy',
      '-movflags',
      '+faststart',
      target,
    ])
    await Promise.all([rm(video), rm(audio)])
  }
  async function mergeSegments(sources, index, target) {
    const segments = []
    for (const [n, urls] of sources.segments.entries()) {
      job.phase = `正在下载视频 · ${sources.quality}`
      const segment = path.join(dir, `${index}-${n}.segment`)
      await download(urls, segment, sources.referer)
      segments.push(segment)
    }
    if (segments.length === 1) {
      await run(await tool('ffmpeg'), [
        '-hide_banner',
        '-loglevel',
        'error',
        '-nostdin',
        '-y',
        '-i',
        segments[0],
        '-c',
        'copy',
        '-movflags',
        '+faststart',
        target,
      ])
    } else {
      const list = path.join(dir, `${index}.concat`)
      await writeFile(list, segments.map((p) => `file '${p.replace(/'/g, "'\\''")}'`).join('\n'))
      await run(await tool('ffmpeg'), [
        '-hide_banner',
        '-loglevel',
        'error',
        '-nostdin',
        '-y',
        '-f',
        'concat',
        '-safe',
        '0',
        '-i',
        list,
        '-c',
        'copy',
        '-movflags',
        '+faststart',
        target,
      ])
      await rm(list)
    }
    await Promise.all(segments.map((p) => rm(p)))
  }
  const prepareVideo = async (asset, { index, role, pairId }) => {
    let target = path.join(dir, `${index}.mp4`)
    let name = videoName(result, asset)
    let type = 'video/mp4'
    let quality = asset.quality || ''
    let metadata = null
    if (
      (result.platform === 'douyin' ||
        result.platform === 'xiaohongshu' ||
        asset.type === 'livePhoto') &&
      !asset.audioUrls?.length
    ) {
      job.phase = '正在下载无水印视频'
      const raw = path.join(dir, `${index}.source`)
      await download(asset.urls, raw, result.url)
      job.phase = '正在准备 MP4'
      metadata = await stage('validate', media, () => reusableMp4(raw, signal))
      if (metadata) {
        signal.throwIfAborted()
        await rename(raw, target)
      } else {
        await run(await tool('ffmpeg'), [
          '-hide_banner',
          '-loglevel',
          'error',
          '-nostdin',
          '-y',
          '-i',
          raw,
          '-map',
          '0:v:0',
          '-map',
          '0:a:0?',
          '-c',
          'copy',
          '-movflags',
          '+faststart',
          target,
        ])
        await rm(raw)
      }
    } else {
      const sources =
        result.platform === 'xiaohongshu'
          ? {
              video: asset.urls,
              audio: asset.audioUrls,
              quality: asset.quality,
              referer: result.url,
            }
          : await stage('resolve', metadataPool, () =>
              resolver.bilibiliStreams(result, asset, signal),
            )
      quality = sources.quality
      if (sources.video && job.streamMode) {
        await streamTracks(sources, index, target, name, type)
      } else if (sources.video) {
        await mergeTracks(sources, index, target)
      } else {
        await mergeSegments(sources, index, target)
      }
    }
    if (pairId) {
      job.phase = '正在准备实况配对视频'
      const mp4 = target
      if ((await stat(mp4)).size > maxFileBytes) throw sizeLimitError(maxFileBytes, '文件')
      target = path.join(dir, `${index}.mov`)
      name = name.replace(/\.mp4$/, '.mov')
      type = 'video/quicktime'
      const stillTime = await stage('pairMovie', media, () =>
        pairedMovie(mp4, target, pairId, signal),
      )
      await rm(mp4)
      metadata = {
        ...(await stage('probe', media, () => probe(target, signal))),
        stillTime,
      }
    } else {
      const reused = Boolean(metadata)
      metadata ||= await stage('probe', media, () => probe(target, signal))
      if (role === 'motion' && result.platform === 'douyin' && result.kind === 'images') {
        const audio = await prepareAudio(target, metadata)
        if (audio) metadata.douyinAudio = audio
      }
      if (reused && metadata.douyinAudio !== 'music') job.originalMp4 = (job.originalMp4 || 0) + 1
    }
    return { target, name, type, quality, metadata }
  }
  function releaseMusic() {
    return musicTask ? rm(musicPath, { force: true }) : undefined
  }
  return { prepareVideo, releaseMusic }
}
