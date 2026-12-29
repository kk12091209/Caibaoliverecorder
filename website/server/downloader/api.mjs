import { createHash } from 'node:crypto'
import { stat } from 'node:fs/promises'
import { createReadStream } from 'node:fs'
import { pipeline } from 'node:stream/promises'
import { Readable } from 'node:stream'
import path from 'node:path'
import { PlatformResolver, newId } from './platforms/resolver.mjs'
import {
  browserResolve,
  browserResolveXiaohongshu,
  closeBrowser,
} from './infrastructure/browser.mjs'
import { completedFileEtag, DownloadJobs } from './jobs/manager.mjs'
import { approvedUrl } from './infrastructure/network.mjs'
import { DownloadAccess } from './http/access.mjs'
import { MediaImages } from './media/images.mjs'
import { growingFile } from './media/streaming.mjs'

function json(res, status, data) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  })
  res.end(JSON.stringify(data))
}
async function body(req) {
  let text = ''
  for await (const chunk of req) {
    text += chunk
    if (Buffer.byteLength(text) > 20000) throw new Error('分享内容过长。')
  }
  try {
    return JSON.parse(text)
  } catch {
    throw new Error('请求内容无效。')
  }
}
function disposition(name, download) {
  const extension =
    /\.(zip|mp4|mov|jpg|jpeg|png|gif|webp|avif|heic|heif|bmp)$/i.exec(name)?.[0] || '.jpg'
  return `${download ? 'attachment' : 'inline'}; filename="download${extension}"; filename*=UTF-8''${encodeURIComponent(name).replace(/['()]/g, escape)}`
}
function beginAttachment(res, { name, type }, version, offset, remaining) {
  res.writeHead(200, {
    'Content-Type': type,
    'Content-Disposition': disposition(name, true),
    'Cache-Control': 'private, no-store, no-transform',
    'X-Content-Type-Options': 'nosniff',
    'X-Accel-Buffering': 'no',
    'X-Caibao-Stream-Version': version,
    'X-Caibao-Stream-Offset': offset,
    ...(remaining === undefined ? {} : { 'Content-Length': remaining }),
    Incremental: '?1',
  })
  res.flushHeaders()
}
function directImage(source) {
  if (!source) return ''
  try {
    const url = approvedUrl(source)
    url.protocol = 'https:'
    return url.href
  } catch {
    return ''
  }
}
export function createDownloaderApi({
  resolver: providedResolver,
  publicOrigins = [],
  trustProxy = false,
  cookieName,
  apiBase = '/api/downloader',
  galleryMode = 'complete',
  jobOptions = {},
  accessOptions = {},
} = {}) {
  if (!/^\/api\/[a-z0-9-]+$/.test(apiBase)) throw new Error('下载接口路径无效。')
  const access = new DownloadAccess({
    ...accessOptions,
    publicOrigins,
    trustProxy,
    cookieName,
    retained: (owner) => jobs.retainsOwner(owner),
  })
  const images = new MediaImages(),
    resolver =
      providedResolver ||
      new PlatformResolver({
        browserResolve,
        browserResolveXhs: browserResolveXiaohongshu,
        galleryMode,
      }),
    jobs = new DownloadJobs(resolver, {
      images,
      publicMode: access.publicMode,
      ...jobOptions,
      apiBase,
    }),
    sessions = new Map(),
    starts = new Map(),
    closing = new AbortController(),
    clock = jobOptions.now || Date.now
  const expired = () => Object.assign(new Error('下载请求已过期。'), { status: 404 })
  const expiredStart = (entry) =>
    !entry.pending &&
    (entry.jobId
      ? !jobs.has(entry.jobId)
      : clock() - entry.created > 2 * 3600000 ||
        (entry.sessionId && !sessions.has(entry.sessionId)))
  let resolving = 0
  const cleanup = setInterval(() => {
    const now = clock()
    for (const [id, s] of sessions) if (now - s.created > 2 * 3600000) sessions.delete(id)
    for (const [id, entry] of starts) if (expiredStart(entry)) starts.delete(id)
    access.prune()
    void jobs.prune().catch(() => console.error('download cache cleanup failed'))
  }, 60000)
  cleanup.unref()
  const publicResult = (session) => {
    const { result, id } = session
    const { assets, avatar, cover, douyinMusicUrls, ...rest } = result
    return {
      ...rest,
      ...(douyinMusicUrls?.length ? { hasDouyinMusic: true } : {}),
      sessionId: id,
      cover: cover ? `${apiBase}/media/${id}/cover` : '',
      directCover: directImage(cover),
      avatar: avatar ? `${apiBase}/media/${id}/avatar` : '',
      directAvatar: directImage(avatar),
      assets: assets.map(
        ({
          urls: _urls,
          audioUrls: _audio,
          photoUrls: _photos,
          thumbnail,
          cid: _cid,
          ...asset
        }) => ({
          ...asset,
          thumbnail: thumbnail ? `${apiBase}/media/${id}/${asset.index}` : '',
          preview: thumbnail ? `${apiBase}/media/${id}/${asset.index}?size=full` : '',
          directThumbnail: directImage(thumbnail),
          directPreview: directImage(
            asset.type === 'image' ? _urls?.[0] || thumbnail : _photos?.[0] || thumbnail,
          ),
        }),
      ),
    }
  }
  function admitResolve() {
    if (jobs.draining)
      throw Object.assign(new Error('下载服务正在维护，请稍后重试。'), { status: 503 })
    if (resolving >= 2)
      throw Object.assign(new Error('正在解析其他作品，请稍后重试。'), { status: 429 })
  }
  async function resolveSession(text, owner, signal, onTiming, deferGallery) {
    admitResolve()
    resolving++
    try {
      const result = await resolver.resolve(text, { signal, onTiming, deferGallery })
      signal.throwIfAborted()
      const id = newId()
      const session = { id, result, owner, created: clock() }
      sessions.set(id, session)
      if (sessions.size > 80) sessions.delete(sessions.keys().next().value)
      resolver.prefetch?.(result)
      return session
    } finally {
      resolving--
    }
  }
  function serverTiming(res, timing) {
    if (timing)
      res.setHeader(
        'Server-Timing',
        [
          `resolve;dur=${timing.elapsedMs}`,
          ...Object.entries(timing.stages)
            .filter(([name]) => /^[a-z]+$/.test(name))
            .map(([name, ms]) => `${name};dur=${ms}`),
        ].join(', '),
      )
  }
  // Only keep small lookup records. The existing job/session caches remain the
  // source of truth and their normal expiry also invalidates the recovery link.
  function startResult(entry) {
    if (expiredStart(entry)) throw expired()
    if (entry.pending) return { state: 'pending', job: null }
    if (entry.failure) return { state: 'failed', error: entry.failure.message, job: null }
    const job = entry.jobId && jobs.forOwner(entry.jobId, entry.owner)
    const session = sessions.get(entry.sessionId) || job?.session
    if (!session) throw expired()
    return {
      state: job ? 'ready' : 'selection',
      media: publicResult(session),
      job: job ? jobs.public(job) : null,
    }
  }
  function acceptStart(visitor, key, digest, text, deferGallery) {
    admitResolve()
    access.consume(visitor, 'resolve', 20, 600000)
    for (const [id, entry] of starts) if (expiredStart(entry)) starts.delete(id)
    // Fair bounds for receipts, independent of the parser and producer limits.
    // Never displace a receipt for an active preparation/download.
    const evictable = ([, e]) => !e.pending && !jobs.isActive(e.jobId)
    const owned = [...starts].filter(([, e]) => e.owner === visitor.id)
    if (owned.length >= 32 || starts.size >= 1024) {
      const victim = (owned.length >= 32 ? owned : [...starts]).find(evictable)
      if (!victim) throw Object.assign(new Error('下载请求较多，请稍后重试。'), { status: 429 })
      starts.delete(victim[0])
    }
    const release = access.retain(visitor)
    const entry = { owner: visitor.id, digest, created: clock(), pending: true }
    starts.set(key, entry)
    // A complete, authenticated body constitutes admission. Losing that HTTP
    // response does not cancel this work; shutdown and resolver deadlines do.
    entry.promise = (async () => {
      const signal = closing.signal
      const session = await resolveSession(
        text,
        visitor.id,
        signal,
        (value) => (entry.timing = value),
        deferGallery,
      )
      const { kind, assets, linkedPart } = session.result
      const index =
        kind === 'video'
          ? assets.length === 1
            ? assets[0].index
            : assets.find((asset) => asset.index === linkedPart)?.index
          : undefined
      if (index !== undefined) {
        access.consume(visitor, 'jobs', 12, 600000)
        await jobs.ensureCapacity()
        signal.throwIfAborted()
        entry.jobId = jobs.create(session, [index], 'stream').id
      }
      entry.sessionId = session.id
    })()
      .catch((error) => {
        entry.failure = { message: error.message || '创建下载失败。', status: error.status || 400 }
      })
      .finally(() => {
        entry.pending = false
        release(!entry.failure)
      })
    return entry
  }
  async function downloadFile(url, visitor, signal) {
    const parts = url.pathname.split('/').filter(Boolean)
    if (
      !/^\/api\/downloader\/jobs\/[0-9a-f]{36}\/(download|files\/[0-9a-f]{36})$/.test(url.pathname)
    )
      throw Object.assign(new Error('文件不存在。'), { status: 404 })
    const job = jobs.forOwner(parts[3], visitor.id)
    if (!job) throw Object.assign(new Error('下载已过期，请重新解析。'), { status: 404 })
    if (parts[4] === 'download' && job.album && job.outputs.length > 1)
      throw Object.assign(new Error('请分组保存相册文件。'), { status: 400 })
    if (parts[4] === 'download' && job.parts)
      throw Object.assign(new Error('请选择单个分 P 下载。'), { status: 400 })
    if (parts[4] === 'download') await jobs.wait(job, signal)
    if (
      job.status !== 'done' &&
      !(
        parts[4] === 'files' &&
        (job.album || job.parts || (job.status === 'failed' && job.failedIndices?.length)) &&
        ['running', 'failed'].includes(job.status)
      )
    )
      throw Object.assign(new Error(job.error || '文件尚未准备完成或已取消。'), {
        status: 409,
      })
    const file =
      parts[4] === 'download'
        ? job.archive || job.files[0]
        : [...job.files, job.archive].filter(Boolean).find((f) => f.id === parts[5])
    if (!file) throw Object.assign(new Error('文件不存在。'), { status: 404 })
    return {
      file,
      download: parts[4] === 'download' || url.searchParams.get('download') === '1',
    }
  }
  const handler = async (req, res, next) => {
    if (req.url !== apiBase && !req.url?.startsWith(apiBase + '/')) return next()
    const url = new URL('/api/downloader' + req.url.slice(apiBase.length), 'http://localhost'),
      parts = url.pathname.split('/').filter(Boolean)
    const controller = new AbortController()
    let releaseRead,
      releaseVisitor,
      activeRequest = false
    req.on('aborted', () => controller.abort())
    res.on('close', () => {
      if (!res.writableEnded) controller.abort()
    })
    try {
      const visitor = access.authorize(req, res, {
        config: req.method === 'GET' && parts.length === 3 && parts[2] === 'config',
        health: parts.length === 3 && parts[2] === 'health',
      })
      const renewVisitor = () => {
        access.touch(visitor, res)
        activeRequest = true
      }
      if (req.method === 'GET' && parts.length === 3 && parts[2] === 'health')
        return json(res, jobs.draining ? 503 : 200, {
          status: jobs.draining ? 'draining' : 'ok',
          build: process.env.DOWNLOADER_BUILD || 'local',
        })
      if (req.method === 'GET' && parts.length === 3 && parts[2] === 'config')
        return json(res, 200, {
          token: visitor.csrf,
          mode: access.publicMode ? 'public' : 'local',
        })
      if (req.method === 'GET' && parts.length === 3 && parts[2] === 'authorize-file') {
        if (!jobs.fileServer) return json(res, 404, { error: '接口不存在。' })
        const original = req.headers['x-forwarded-uri']
        if (
          !['GET', 'HEAD'].includes(req.headers['x-forwarded-method']) ||
          typeof original !== 'string' ||
          !original.startsWith(apiBase + '/jobs/')
        )
          return json(res, 404, { error: '文件不存在。' })
        releaseVisitor = access.retain(visitor)
        const { file, download } = await downloadFile(
          new URL('/api/downloader' + original.slice(apiBase.length), 'http://localhost'),
          visitor,
          controller.signal,
        )
        const relative = path.relative(jobs.tempDir, file.path)
        if (
          relative.startsWith('..') ||
          path.isAbsolute(relative) ||
          !relative.startsWith(path.basename(await jobs.root) + '/')
        )
          throw new Error('文件路径无效。')
        await stat(file.path)
        renewVisitor()
        res.writeHead(204, {
          'X-Caibao-File': '/' + relative,
          'X-Caibao-Type': file.type,
          'X-Caibao-Disposition': disposition(file.name, download),
          'Cache-Control': 'no-store',
        })
        return res.end()
      }
      if (req.method === 'POST' && parts.length === 3 && parts[2] === 'resolve') {
        admitResolve()
        access.consume(visitor, 'resolve', 20, 600000)
        const input = await body(req)
        controller.signal.throwIfAborted()
        releaseVisitor = access.retain(visitor)
        let timing
        const session = await resolveSession(
          input.text,
          visitor.id,
          controller.signal,
          (value) => (timing = value),
          input.deferGallery === true,
        )
        serverTiming(res, timing)
        renewVisitor()
        return json(res, 200, publicResult(session))
      }
      if (req.method === 'POST' && parts.length === 3 && parts[2] === 'start') {
        const data = await body(req)
        controller.signal.throwIfAborted()
        if (!data || typeof data.requestId !== 'string' || !/^[a-f0-9]{36}$/.test(data.requestId))
          return json(res, 400, { error: '下载请求编号无效。' })
        if (typeof data.text !== 'string' || !data.text.trim())
          return json(res, 400, { error: '请提供分享链接。' })
        const key = visitor.id + '/' + data.requestId
        const text = data.text.trim()
        const deferGallery = data.deferGallery === true
        const digest = createHash('sha256')
          .update(JSON.stringify([text, deferGallery]))
          .digest('hex')
        let entry = starts.get(key)
        if (entry && expiredStart(entry)) throw expired()
        if (entry && entry.digest !== digest)
          return json(res, 409, { error: '下载请求编号已用于其他链接。' })
        entry ||= acceptStart(visitor, key, digest, text, deferGallery)
        await entry.promise
        if (controller.signal.aborted) return
        const result = startResult(entry)
        if (!entry.failure) renewVisitor()
        serverTiming(res, entry.timing)
        return json(res, entry.failure?.status || 200, result)
      }
      if (req.method === 'GET' && parts.length === 4 && parts[2] === 'starts') {
        const entry = starts.get(visitor.id + '/' + parts[3])
        if (!entry) throw expired()
        const result = startResult(entry)
        if (!entry.pending && !entry.failure) renewVisitor()
        return json(res, entry.pending ? 202 : 200, result)
      }
      if (req.method === 'GET' && parts.length === 4 && parts[2] === 'sessions') {
        const session = sessions.get(parts[3])
        if (!session || session.owner !== visitor.id || clock() - session.created > 2 * 3600000)
          throw expired()
        renewVisitor()
        return json(res, 200, publicResult(session))
      }
      if (req.method === 'POST' && parts.length === 3 && parts[2] === 'jobs') {
        if (jobs.draining) return json(res, 503, { error: '下载服务正在维护，请稍后重试。' })
        const data = await body(req),
          session = sessions.get(data.sessionId)
        if (!session || session.owner !== visitor.id)
          throw new Error('作品信息已过期，请重新解析。')
        access.consume(visitor, 'jobs', 12, 600000)
        releaseVisitor = access.retain(visitor)
        await jobs.ensureCapacity()
        controller.signal.throwIfAborted()
        // The running job protects its owner independently of this request.
        const created = jobs.create(session, data.indices, data.delivery, {
          liveMode: data.liveMode,
          imageFormat: data.imageFormat,
          acceptStill: data.acceptStill,
        })
        renewVisitor()
        return json(res, 201, created)
      }
      if (parts[2] === 'jobs' && parts[3]) {
        const job = jobs.forOwner(parts[3], visitor.id)
        if (!job) return json(res, 404, { error: '下载任务已过期。' })
        if (req.method === 'GET' && parts.length === 4) {
          renewVisitor()
          jobs.touch(job)
          return json(res, 200, jobs.public(job))
        }
        if (req.method === 'POST' && parts.length === 5 && parts[4] === 'retry') {
          if (job.status !== 'failed' || !job.failedItems?.length)
            return json(res, 409, { error: '当前没有需要补下的项目。' })
          if (jobs.draining) return json(res, 503, { error: '下载服务正在维护，请稍后重试。' })
          const { rebuild = false, keepAnimations = false } = await body(req)
          if (typeof rebuild !== 'boolean' || typeof keepAnimations !== 'boolean')
            return json(res, 400, { error: '打包选项无效。' })
          access.consume(visitor, 'jobs', 12, 600000)
          releaseVisitor = access.retain(visitor)
          releaseRead = jobs.retain(job)
          await jobs.ensureCapacity()
          controller.signal.throwIfAborted()
          const created = jobs.retryFailed(job, { rebuild, keepAnimations })
          renewVisitor()
          return json(res, 201, created)
        }
        if (req.method === 'POST' && parts.length === 5 && parts[4] === 'cancel') {
          jobs.cancel(job.id)
          renewVisitor()
          return json(res, 200, jobs.public(job))
        }
        if (['GET', 'HEAD'].includes(req.method) && parts.length === 5 && parts[4] === 'stream') {
          releaseVisitor = access.retain(visitor)
          releaseRead = jobs.retain(job)
          const part = job.parts?.find(
            ({ index }) => index === Number(url.searchParams.get('part')),
          )
          if (job.parts && !part) return json(res, 404, { error: '分 P 不存在。' })
          const attachment = part ? { name: part.name, type: 'video/mp4' } : job.attachment
          if (!attachment) return json(res, 404, { error: '文件不存在。' })
          const readyFile = () =>
            part
              ? job.files.find((file) => file.index === part.index)
              : job.status === 'done'
                ? job.archive || job.files[0]
                : undefined
          const invalidJob = () => ['failed', 'cancelled'].includes(job.status)
          const version = part ? `${job.id}-p${part.index}` : job.id
          const startHeader = req.headers['x-caibao-stream-offset']
          const continuing = startHeader !== undefined
          const start = continuing ? Number(startHeader) : 0
          const rangeRequest = req.method === 'HEAD' || req.headers.range
          if (continuing) {
            if (rangeRequest || !/^\d+$/.test(startHeader) || !Number.isSafeInteger(start))
              return json(res, 400, { error: '续传位置无效。' })
            if (req.headers['x-caibao-stream-version'] !== version)
              return json(res, 412, { error: '续传文件版本不一致。' })
            const available = readyFile()?.bytes ?? (part ? part.stream : job.stream)?.bytes ?? 0
            if (start > available) return json(res, 416, { error: '续传位置超出文件。' })
          }
          // Native HEAD/Range still use the complete, immutable file.
          if (rangeRequest) {
            if (part) await jobs.waitPart(job, part.index, controller.signal)
            else await jobs.wait(job, controller.signal)
          }
          const ready = readyFile()
          if (!ready && invalidJob()) return json(res, 409, { error: job.error || '下载已取消。' })
          if (ready && !continuing) {
            renewVisitor()
            res.writeHead(307, {
              Location: part
                ? `${apiBase}/jobs/${job.id}/files/${ready.id}?download=1`
                : `${apiBase}/jobs/${job.id}/download`,
              'Cache-Control': 'no-store',
            })
            return res.end()
          }
          // A worker can reattach to the same append-only output. An unfinished
          // file has no fixed length and does not advertise byte ranges.
          renewVisitor()
          beginAttachment(res, attachment, version, start, ready ? ready.bytes - start : undefined)
          if (!ready) {
            if (part) await jobs.waitPartStream(job, part.index, controller.signal)
            else await jobs.waitStream(job, controller.signal)
          }
          const file = ready || readyFile()
          const stream = part ? part.stream : job.stream
          if (!file && (invalidJob() || !stream?.bytes))
            throw new Error(job.error || '下载已取消。')
          if (file && start === file.bytes) return res.end()
          const source = file
            ? createReadStream(file.path, { start })
            : Readable.from(growingFile(job, controller.signal, { stream, start }))
          await pipeline(source, res, { signal: controller.signal })
          return
        }
        if (
          ['GET', 'HEAD'].includes(req.method) &&
          ((parts.length === 5 && parts[4] === 'download') ||
            (parts.length === 6 && parts[4] === 'files' && /^[0-9a-f]{36}$/.test(parts[5])))
        ) {
          releaseVisitor = access.retain(visitor)
          releaseRead = jobs.retain(job)
          const { file, download } = await downloadFile(url, visitor, controller.signal)
          const { size } = await stat(file.path)
          const etag = completedFileEtag(file)
          const range =
            !req.headers['if-range'] || req.headers['if-range'] === etag
              ? req.headers.range
              : undefined
          let start = 0,
            end = size - 1,
            status = 200
          if (range) {
            const m = /^bytes=(\d*)-(\d*)$/.exec(range)
            if (!m || (!m[1] && !m[2])) {
              res.writeHead(416, { 'Content-Range': `bytes */${size}` })
              return res.end()
            }
            if (m[1]) {
              start = Number(m[1])
              end = m[2] ? Math.min(Number(m[2]), end) : end
            } else start = Math.max(0, size - Number(m[2]))
            if (
              !Number.isSafeInteger(start) ||
              !Number.isSafeInteger(end) ||
              start > end ||
              start >= size
            ) {
              res.writeHead(416, { 'Content-Range': `bytes */${size}` })
              return res.end()
            }
            status = 206
          }
          renewVisitor()
          res.writeHead(status, {
            'Content-Type': file.type,
            'Content-Length': end - start + 1,
            'Accept-Ranges': 'bytes',
            ETag: etag,
            'Cache-Control': 'private, no-store',
            'Content-Disposition': disposition(file.name, download),
            'X-Content-Type-Options': 'nosniff',
            ...(status === 206 ? { 'Content-Range': `bytes ${start}-${end}/${size}` } : {}),
          })
          if (req.method === 'HEAD') return res.end()
          await pipeline(createReadStream(file.path, { start, end }), res, {
            signal: controller.signal,
          })
          return
        }
      }
      if (req.method === 'GET' && parts[2] === 'media' && parts.length === 5) {
        const session = sessions.get(parts[3])
        if (!session || session.owner !== visitor.id)
          return json(res, 404, { error: '预览已过期，请重新解析。' })
        const key = parts[4],
          asset = session.result.assets.find((a) => String(a.index) === key)
        const source =
          key === 'cover'
            ? session.result.cover
            : key === 'avatar'
              ? session.result.avatar
              : asset?.thumbnail
        if (!source) return json(res, 404, { error: '没有可用的预览图片。' })
        releaseVisitor = access.retain(visitor)
        const full = url.searchParams.get('size') === 'full'
        const value = await images.preview(
          full && asset?.type === 'image'
            ? asset.urls[0]
            : full && asset?.type === 'livePhoto'
              ? asset.photoUrls?.[0] || source
              : source,
          {
            referer: session.result.url,
            signal: controller.signal,
            owner: visitor.id,
            size: full ? 'full' : key === 'cover' ? 'cover' : key === 'avatar' ? 'avatar' : 'thumb',
          },
        )
        renewVisitor()
        res.writeHead(200, {
          'Content-Type': value.type,
          'Content-Length': value.data.length,
          'Cache-Control': 'private, max-age=600',
          'X-Content-Type-Options': 'nosniff',
        })
        res.end(value.data)
        return
      }
      json(res, 404, { error: '接口不存在。' })
    } catch (error) {
      if (controller.signal.aborted) return
      if (res.headersSent) {
        res.destroy(error)
        return
      }
      json(res, error.status || 400, {
        error: error.message || '操作失败，请重试。',
        ...(error.code === 'SESSION_TOKEN_MISMATCH' ? { code: error.code } : {}),
      })
    } finally {
      releaseRead?.()
      releaseVisitor?.(activeRequest)
    }
  }
  const waitForStarts = () =>
    Promise.allSettled(
      [...starts.values()].filter((entry) => entry.pending).map((entry) => entry.promise),
    )
  return {
    handler,
    beginDrain: () => jobs.beginDrain(),
    idle: async () => {
      await waitForStarts()
      await jobs.idle()
    },
    close: async () => {
      clearInterval(cleanup)
      closing.abort()
      await waitForStarts()
      if (!providedResolver) await resolver.close()
      await closeBrowser()
      await jobs.close()
      await images.close()
    },
  }
}
