import {
  mkdtemp,
  chmod,
  mkdir,
  stat,
  lstat,
  link,
  copyFile,
  statfs,
  rm,
  readdir,
} from 'node:fs/promises'
import { constants } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { newId } from '../platforms/resolver.mjs'
import { saveRemote } from '../infrastructure/network.mjs'
import { MediaImages } from '../media/images.mjs'
import { waitFor, WorkPool, StageTimings } from '../infrastructure/cache.mjs'
import {
  PUBLIC_DOWNLOAD_BYTES,
  PUBLIC_STORAGE_BYTES,
  MIN_FREE_DISK_BYTES,
  sizeLimitError,
  resourceError,
  diskSpaceError,
} from '../infrastructure/limits.mjs'
import { prepareArchive } from './archive.mjs'
import { plannedOutputs, videoName, pvtStem, streamAttachment } from './output-plan.mjs'
import { prepareImage } from './image-output.mjs'
import { createVideoProcessor } from './video-output.mjs'

export { fileStem } from './output-plan.mjs'

const isProcessing = (job) => job?.status === 'queued' || job?.status === 'running'
const outputOrder = (a, b) =>
  a.index - b.index || Number(a.role === 'motion') - Number(b.role === 'motion')

// Only a complete pair is visible, including on failed jobs. Keep any lone
// component private until its counterpart has been prepared by a retry.
function publishFile(job, file) {
  if (file.pairId) {
    const pending = job.pendingPairs.findIndex(
      (other) =>
        other.index === file.index && other.pairId === file.pairId && other.role !== file.role,
    )
    if (pending < 0) job.pendingPairs.push(file)
    else job.files.push(...job.pendingPairs.splice(pending, 1), file)
  } else job.files.push(file)
  job.current++
  job.timings.ready()
}

async function retainCompletedFile(file, dir, signal) {
  // Completed outputs are immutable. The new job gets its own directory entry
  // and ETag, so either job can expire independently of the other.
  const target = path.join(dir, path.basename(file.path))
  try {
    await link(file.path, target)
  } catch (error) {
    if (error.code === 'ENOENT') throw new Error('原任务的文件已过期，请重新下载。')
    if (!['EXDEV', 'EPERM', 'EMLINK', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS'].includes(error.code))
      throw error
    signal.throwIfAborted()
    await copyFile(file.path, target, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE)
  }
  const info = await lstat(target)
  if (!info.isFile() || info.size !== file.bytes)
    throw new Error('原任务的文件已不完整，请重新下载。')
  return { ...file, id: newId(), path: target }
}

// An opted-in archive is a complete, immutable artifact, even though the
// originating job stays failed so its original selection can be retried.
export function preparedDownload(job) {
  if (job.status === 'done') return job.archive || job.files[0]
  if (job.status === 'failed' && job.allowPartial && job.failedIndices.length) return job.archive
}

export const completedFileEtag = (file) => `"${file.id}"`

export class DownloadJobs {
  constructor(
    resolver,
    {
      images,
      saveMedia = saveRemote,
      publicMode = false,
      fileServer = false,
      apiBase = '/api/downloader',
      tempDir = tmpdir(),
      maxFileBytes = publicMode ? PUBLIC_DOWNLOAD_BYTES : 8 * 1024 ** 3,
      maxJobBytes = publicMode ? PUBLIC_DOWNLOAD_BYTES : Infinity,
      maxStorageBytes = publicMode ? PUBLIC_STORAGE_BYTES : Infinity,
      keepMs = publicMode ? 3600000 : 12 * 3600000,
      diskSpace = statfs,
      diskCheckMs = 1000,
      now = Date.now,
      muxOptions = {},
      logFailure = (event) => console.error('downloader task failed', JSON.stringify(event)),
    } = {},
  ) {
    this.resolver = resolver
    this.saveMedia = saveMedia
    this.images = images || new MediaImages()
    this.ownsImages = !images
    this.jobs = new Map()
    this.queue = []
    this.running = 0
    this.pending = new Set()
    this.network = new WorkPool(4)
    this.media = new WorkPool(1)
    // Streaming copy spends most of its lifetime waiting for the CDN. Keep it
    // separate from local remux/probe/ZIP work so a slow stream cannot block
    // already-downloaded files. Neither path transcodes the video.
    this.streams = new WorkPool(2)
    this.metadata = new WorkPool(2)
    this.imageTasks = new WorkPool(4)
    this.closed = false
    this.tempDir = path.resolve(tempDir)
    this.fileServer = fileServer
    this.apiBase = apiBase
    this.root = mkdtemp(path.join(this.tempDir, 'caibao-downloader-')).then(async (root) => {
      if (fileServer) await chmod(root, 0o711)
      return root
    })
    this.publicMode = publicMode
    this.maxFileBytes = maxFileBytes
    this.maxJobBytes = maxJobBytes
    this.maxStorageBytes = maxStorageBytes
    this.keepMs = keepMs
    this.diskSpace = diskSpace
    this.diskCheckMs = diskCheckMs
    this.now = now
    this.muxOptions = muxOptions
    this.logFailure = logFailure
  }
  // Lookups never renew retention. Only the handler that admits a read
  // may touch a job or retain it during streaming.
  forOwner(id, owner) {
    const job = this.jobs.get(id)
    return job?.session.owner === owner ? job : undefined
  }
  has(id) {
    return this.jobs.has(id)
  }
  isActive(id) {
    return isProcessing(this.jobs.get(id))
  }
  retainsOwner(owner) {
    for (const job of this.jobs.values()) {
      if (job.session.owner === owner && (job.readers > 0 || isProcessing(job))) return true
    }
    return false
  }
  touch(job) {
    job.lastAccess = this.now()
  }
  retain(job) {
    job.readers = (job.readers || 0) + 1
    this.touch(job)
    let released = false
    return () => {
      if (released) return
      released = true
      job.readers--
      this.touch(job)
    }
  }
  storageUsage() {
    let bytes = 0
    for (const job of this.jobs.values()) {
      const output = job.outputBytes || 0
      bytes += isProcessing(job)
        ? Math.max(
            job.bytes * 3 + (job.rebuild?.bytes || 0) * 2,
            output * 2,
            output + (job.archive?.bytes || 0),
          )
        : job.files.reduce((n, f) => n + f.bytes, 0) +
          (job.pendingPairs?.reduce((n, f) => n + f.bytes, 0) || 0) +
          (job.archive?.bytes || 0)
    }
    return bytes
  }
  async ensureCapacity() {
    await this.prune()
    if (this.storageUsage() >= this.maxStorageBytes)
      throw new Error('临时下载空间正在使用中，请稍后重试。')
    await this.ensureDiskCapacity()
  }
  async ensureDiskCapacity() {
    if (!this.publicMode) return
    const disk = await this.diskSpace(await this.root)
    if (disk.bavail * disk.bsize < MIN_FREE_DISK_BYTES) throw diskSpaceError()
  }
  async prune() {
    const now = this.now()
    for (const [id, job] of this.jobs)
      if (
        !isProcessing(job) &&
        !job.readers &&
        now - Math.max(job.finishedAt || job.created, job.lastAccess || 0) > this.keepMs
      ) {
        this.jobs.delete(id)
        await rm(path.join(await this.root, id), { recursive: true, force: true })
      }
  }
  create(session, indices, delivery = 'file', options = {}) {
    if (!['file', 'stream', 'album', 'preview', 'parts'].includes(delivery))
      throw new Error('不支持的保存方式。')
    if (
      delivery === 'parts' &&
      (session.result.platform !== 'bilibili' || session.result.kind !== 'video')
    )
      throw new Error('仅 B 站视频支持分别下载分 P。')
    if (
      !Array.isArray(indices) ||
      !indices.length ||
      indices.length > 500 ||
      indices.some((i) => !Number.isInteger(i) || !session.result.assets.some((a) => a.index === i))
    )
      throw new Error('请选择要下载的图片或分 P。')
    const unique = [...new Set(indices)].sort((a, b) => a - b)
    const outputs = plannedOutputs(session.result, unique, delivery, options)
    if (options.allowPartial !== undefined && typeof options.allowPartial !== 'boolean')
      throw new Error('部分打包选项无效。')
    return this.#schedule(session, unique, delivery, outputs, {
      allowPartial: options.allowPartial,
    })
  }
  retryFailed(job, { rebuild = false, keepAnimations = false } = {}) {
    if (!job || this.jobs.get(job.id) !== job)
      throw Object.assign(new Error('下载任务已过期。'), { status: 404 })
    if (job.status !== 'failed' || !job.failedItems.length || job.session.result.kind !== 'images')
      throw Object.assign(new Error('当前任务没有可重试的失败项。'), { status: 409 })
    if (typeof rebuild !== 'boolean') throw new Error('重新打包选项无效。')
    // Retry only the failed half of a pair and retain the original conversion
    // choice. A client cannot supply extra sources or change the job owner.
    if (typeof keepAnimations !== 'boolean') throw new Error('动图保存选项无效。')
    const planned =
      keepAnimations && job.animationLimits.length
        ? job.outputs.map((output) =>
            output.imageFormat && job.animationLimits.includes(output.index)
              ? { ...output, imageFormat: 'original' }
              : output,
          )
        : job.outputs
    const outputs = planned.filter(({ index, role }) =>
      job.failedItems.some((item) => item.index === index && item.role === role),
    )
    const full = rebuild && ['file', 'stream'].includes(job.delivery)
    // Even a retry of just one component must deliver a complete pair.
    const retained = full ? [...job.files, ...job.pendingPairs] : job.pendingPairs
    if (retained.length) {
      const indices = full ? job.indices : job.failedIndices
      const selection = full ? planned : planned.filter((output) => indices.includes(output.index))
      return this.#schedule(job.session, indices, job.delivery, selection, {
        allowPartial: job.allowPartial,
        rebuild: { previous: job, pending: outputs, files: retained },
      })
    }
    return this.#schedule(job.session, job.failedIndices, job.delivery, outputs, {
      allowPartial: job.allowPartial,
    })
  }
  #schedule(session, unique, delivery, outputs, { allowPartial, rebuild }) {
    if (this.closed || this.draining) throw new Error('下载服务正在停止，请稍后重试。')
    const { linkedPart: _linkedPart, ...media } = session.result
    // Only explicit file downloads may include a list of missing items. Keep
    // strict clients, photo albums and previews isolated from that decision.
    const partialZip =
      allowPartial === true &&
      media.kind === 'images' &&
      outputs.length > 1 &&
      (delivery === 'stream' || delivery === 'file')
    const reuseKey = createHash('sha256')
      .update(JSON.stringify([session.owner, media, outputs, partialZip]))
      .digest('hex')
    const ready = [...this.jobs.values()].find(
      (job) =>
        ['queued', 'running', 'done'].includes(job.status) &&
        job.reuseKey === reuseKey &&
        !(job.status === 'done' && job.files.some((file) => file.douyinAudio === 'unavailable')) &&
        (job.delivery === delivery ||
          (delivery === 'preview' && unique.length === 1 && !job.album) ||
          (delivery === 'stream' && job.delivery === 'preview') ||
          (delivery === 'album' &&
            job.delivery === 'preview' &&
            job.status === 'done' &&
            outputs.length === 1 &&
            outputs[0].role === 'motion') ||
          (!job.album && delivery !== 'album' && session.result.platform !== 'bilibili')) &&
        this.now() - job.created < Math.min(this.keepMs, 600000),
    )
    if (ready) {
      // A preview already preparing a standard file can also serve a native
      // download. Attach to the same producer; do not fetch the source twice.
      if (delivery === 'stream' && !ready.attachment)
        ready.attachment = streamAttachment(session.result, outputs)
      return this.public(ready)
    }
    // Allocate identifiers after the lookup so an identical active request
    // can be reused. A retry includes the old identifiers in its reuse key.
    const pairs = new Map()
    outputs = outputs.map((output) => {
      if (!output.paired || output.pairId) return output
      if (!pairs.has(output.index)) pairs.set(output.index, randomUUID().toUpperCase())
      return { ...output, pairId: pairs.get(output.index) }
    })
    if (this.queue.length + this.running >= 10) throw new Error('下载任务较多，请等当前任务完成。')
    if (
      this.publicMode &&
      [...this.jobs.values()].filter((j) => j.session.owner === session.owner && isProcessing(j))
        .length >= 2
    )
      throw new Error('已有两个下载任务正在处理，请稍后再添加。')
    const id = newId()
    const streamMode =
      (delivery === 'parts' || (delivery === 'stream' && unique.length === 1)) &&
      session.result.platform === 'bilibili' &&
      session.result.kind === 'video'
    const job = {
      id,
      created: this.now(),
      reuseKey,
      delivery,
      allowPartial: partialZip,
      timings: new StageTimings(),
      session,
      indices: unique,
      outputs,
      streamMode,
      attachment: delivery === 'stream' ? streamAttachment(session.result, outputs) : null,
      album: delivery === 'album',
      parts:
        delivery === 'parts'
          ? unique.map((index) => {
              let ready, publishStream
              const finished = new Promise((resolve) => {
                ready = resolve
              })
              const streamReady = new Promise((resolve) => {
                publishStream = resolve
              })
              return {
                index,
                name: videoName(
                  session.result,
                  session.result.assets.find((a) => a.index === index),
                ),
                finished,
                ready,
                streamReady,
                publishStream,
              }
            })
          : null,
      status: 'queued',
      phase: '等待下载',
      current: 0,
      bytes: 0,
      total: 0,
      files: [],
      pendingPairs: [],
      failedIndices: [],
      failedItems: [],
      animationLimits: [],
      error: '',
      readers: 0,
      lastAccess: this.now(),
      recovering: new Set(),
      retries: 0,
      controller: new AbortController(),
    }
    job.finished = new Promise((resolve) => {
      job.finish = () => resolve(job)
    })
    job.streamReady = new Promise((resolve) => {
      job.publishStream = () => resolve()
    })
    if (rebuild) {
      const { previous, pending, files } = rebuild
      job.rebuild = {
        pending,
        files,
        bytes: files.reduce((sum, file) => sum + file.bytes, 0),
        release: this.retain(previous),
      }
    }
    this.jobs.set(id, job)
    this.queue.push(job)
    void this.drain()
    return this.public(job)
  }
  public(job) {
    const readyFiles = job.album
      ? job.outputs.map(({ index, role }) =>
          job.files.find((file) => file.index === index && file.role === role),
        )
      : job.files
    // A stable prefix prevents out-of-order image workers from moving a file
    // between album batches while the user has the system share sheet open.
    const missing = readyFiles.indexOf(undefined)
    const files =
      job.album && job.status === 'running' && missing >= 0
        ? readyFiles.slice(0, missing)
        : readyFiles.filter(Boolean)
    return {
      id: job.id,
      // Reused completed jobs must go straight to the immutable file. A fetch
      // followed through /stream's redirect is not a valid navigation response
      // for Chrome's download worker, and also adds an unnecessary round trip.
      downloadUrl:
        job.parts ||
        (job.album && job.outputs.length > 1) ||
        (!isProcessing(job) && !preparedDownload(job))
          ? ''
          : `${this.apiBase}/jobs/${job.id}/${job.attachment && isProcessing(job) ? 'stream' : 'download'}`,
      ...(job.parts
        ? {
            downloads: job.parts.map(({ index, name, stream }) => {
              const file = job.files.find((file) => file.index === index)
              return {
                index,
                name,
                url: file
                  ? `${this.apiBase}/jobs/${job.id}/files/${file.id}?download=1`
                  : `${this.apiBase}/jobs/${job.id}/stream?part=${index}`,
                ready: !!file,
                streaming: !!stream?.bytes,
              }
            }),
          }
        : {}),
      streaming: !!job.stream?.bytes,
      status: job.status,
      phase: job.phase,
      current: job.current,
      count: job.outputs.length,
      bytes: job.bytes,
      total: job.total,
      error: job.error,
      failedIndices: job.failedIndices,
      failedItems: job.failedItems,
      ...(job.animationLimits.length && job.failedItems.length
        ? { animationLimits: job.animationLimits }
        : {}),
      recovering: job.recovering.size > 0,
      retries: job.retries,
      outputBytes: job.outputBytes || 0,
      timings: job.timings.snapshot(),
      files: files.map(({ path: _path, pairId: _pairId, ...file }) => ({
        ...file,
        etag: completedFileEtag(file),
        url: `${this.apiBase}/jobs/${job.id}/files/${file.id}?download=1`,
        previewUrl: `${this.apiBase}/jobs/${job.id}/files/${file.id}`,
      })),
      archive: job.archive
        ? {
            name: job.archive.name,
            bytes: job.archive.bytes,
            etag: completedFileEtag(job.archive),
            url: `${this.apiBase}/jobs/${job.id}/files/${job.archive.id}?download=1`,
          }
        : null,
    }
  }
  wait(job, signal) {
    return waitFor(job.finished, signal)
  }
  waitStream(job, signal) {
    return waitFor(Promise.race([job.streamReady, job.finished]), signal)
  }
  async waitPart(job, index, signal) {
    const part = job.parts?.find((part) => part.index === index)
    if (!part) throw Object.assign(new Error('分 P 不存在。'), { status: 404 })
    await waitFor(Promise.race([part.finished, job.finished]), signal)
    const file = job.files.find((file) => file.index === index)
    if (!file) throw Object.assign(new Error(job.error || '下载已取消。'), { status: 409 })
    return file
  }
  async waitPartStream(job, index, signal) {
    const part = job.parts?.find((part) => part.index === index)
    if (!part) throw Object.assign(new Error('分 P 不存在。'), { status: 404 })
    await waitFor(Promise.race([part.streamReady, part.finished, job.finished]), signal)
    return part
  }
  cancel(id) {
    const job = this.jobs.get(id)
    if (!job) throw new Error('下载任务已过期。')
    if (['done', 'failed', 'cancelled'].includes(job.status)) return
    job.status = 'cancelled'
    job.phase = '已取消'
    job.controller.abort()
    if (this.queue.includes(job)) {
      job.rebuild?.release()
      delete job.rebuild
    }
    job.finish()
  }
  async drain() {
    while (!this.closed && this.running < 10 && this.queue.length) {
      const job = this.queue.shift()
      if (job.status === 'cancelled') continue
      this.running++
      const pending = this.perform(job)
        .catch((error) => {
          job.status = job.controller.signal.aborted ? 'cancelled' : 'failed'
          job.error = job.controller.signal.aborted ? '' : error.message
          job.phase = job.controller.signal.aborted ? '已取消' : '下载失败'
        })
        .finally(() => {
          job.rebuild?.release()
          delete job.rebuild
          job.finishedAt = this.now()
          job.timings.finish()
          job.finish()
          this.pending.delete(pending)
          this.running--
          void this.drain()
        })
      this.pending.add(pending)
    }
  }
  async perform(job) {
    const { result } = job.session,
      operation = new AbortController(),
      signal = AbortSignal.any([job.controller.signal, operation.signal]),
      dir = path.join(await this.root, job.id)
    signal.throwIfAborted()
    await this.ensureCapacity()
    await mkdir(dir, { mode: this.fileServer ? 0o711 : 0o700 })
    let capacityFailure, capacityCheck, capacityTimer
    const stage = (name, pool, work, active = signal) =>
      job.timings.run(name, pool, work, { signal: active, owner: job.session.owner })
    const progress = new Map()
    job.outputBytes = job.rebuild?.bytes || 0
    const checkLimits = () => {
      if (
        job.bytes + (job.rebuild?.bytes || 0) > this.maxJobBytes ||
        job.outputBytes > this.maxJobBytes
      )
        throw sizeLimitError(this.maxJobBytes)
      if (this.storageUsage() > this.maxStorageBytes)
        throw Object.assign(new Error('服务器临时下载空间正在使用中，请稍后重试。'), {
          code: 'DOWNLOAD_STORAGE_FULL',
        })
    }
    const onProgress = (key) => (bytes, total) => {
      if (bytes > this.maxFileBytes) throw sizeLimitError(this.maxFileBytes, '文件')
      progress.set(key, { bytes, total })
      job.bytes = [...progress.values()].reduce((n, p) => n + p.bytes, 0)
      job.total =
        result.kind === 'images' ? 0 : [...progress.values()].reduce((n, p) => n + p.total, 0)
      checkLimits()
    }
    const download = (urls, target, referer, active = signal, maxBytes = this.maxFileBytes) =>
      stage(
        'download',
        this.network,
        () =>
          this.saveMedia(urls, target, {
            referer,
            signal: active,
            platform: result.platform,
            retryWithRange: result.platform === 'bilibili',
            maxBytes,
            onProgress: onProgress(target),
          }),
        active,
      )
    const context = { job, dir, signal, stage, download, onProgress, checkLimits }
    const { prepareVideo, releaseMusic } = createVideoProcessor(this, context)
    const processAsset = async (output) => {
      signal.throwIfAborted()
      const { index, role, imageFormat, pairId, pvt } = output
      const asset = result.assets.find((a) => a.index === index)
      const { target, name, type, quality, metadata } = imageFormat
        ? await prepareImage(this, context, asset, output)
        : await prepareVideo(asset, output)
      signal.throwIfAborted()
      const info = await stat(target)
      signal.throwIfAborted()
      if (info.size > this.maxFileBytes) throw sizeLimitError(this.maxFileBytes, '文件')
      const part = job.parts?.find((part) => part.index === index)
      if (!imageFormat && !part?.stream && !job.stream) job.outputBytes += info.size
      checkLimits()
      publishFile(job, {
        id: newId(),
        index,
        ...(role ? { role } : {}),
        ...(pairId ? { paired: true, pairId } : {}),
        ...(pvt ? { pvt: true } : {}),
        name: pvt ? pvtStem(result, index) + path.extname(name) : name,
        path: target,
        type,
        bytes: info.size,
        quality,
        ...metadata,
      })
      if (part?.stream) part.stream.status = 'done'
      else if (job.stream) job.stream.status = 'done'
      part?.ready()
    }
    try {
      signal.throwIfAborted()
      if (this.publicMode) {
        // The disk can fill after admission. Stop this producer with a clear
        // capacity error, and drain it before removing its incomplete files.
        capacityTimer = setInterval(() => {
          if (capacityCheck || capacityFailure) return
          capacityCheck = this.ensureDiskCapacity()
            .catch((error) => {
              capacityFailure = error
              operation.abort(error)
            })
            .finally(() => {
              capacityCheck = null
            })
        }, this.diskCheckMs)
        capacityTimer.unref?.()
      }
      job.status = 'running'
      job.phase = '正在获取最高可用画质'
      if (job.rebuild) {
        job.phase = '正在合并已准备好的文件'
        checkLimits()
        for (const file of job.rebuild.files) {
          signal.throwIfAborted()
          if (file.bytes > this.maxFileBytes) throw sizeLimitError(this.maxFileBytes, '文件')
          const saved = await retainCompletedFile(file, dir, signal)
          signal.throwIfAborted()
          publishFile(job, saved)
        }
      }
      const pending = job.rebuild?.pending || job.outputs
      let next = 0,
        firstFailure
      const failed = []
      const workers = Array.from(
        { length: result.kind === 'images' ? Math.min(4, pending.length) : 1 },
        async () => {
          while (next < pending.length) {
            signal.throwIfAborted()
            const output = pending[next++]
            try {
              await processAsset(output)
            } catch (error) {
              // A transcoding budget belongs to one animation. Global disk,
              // input and job limits still stop every worker.
              if (
                result.kind !== 'images' ||
                signal.aborted ||
                error.code === 'EPERM' ||
                (resourceError(error) && !error?.animationLimit)
              )
                throw error
              if (error.animationLimit) job.animationLimits.push(output.index)
              firstFailure ??= error
              const { index, role } = output
              failed.push(role ? { index, role } : { index })
            }
          }
        },
      )
      try {
        await Promise.all(workers)
      } catch (error) {
        operation.abort()
        await Promise.allSettled(workers)
        throw error
      }
      signal.throwIfAborted()
      await releaseMusic()
      job.files.sort(outputOrder)
      if (
        job.files.length + job.pendingPairs.length + failed.length !== job.outputs.length ||
        (!failed.length && job.pendingPairs.length)
      )
        throw new Error('所选文件不完整，请重新下载。')
      failed.sort(outputOrder)
      const failedIndices = [...new Set(failed.map(({ index }) => index))]
      const preparedArchive = await prepareArchive(this, context, failedIndices)
      clearInterval(capacityTimer)
      await capacityCheck
      signal.throwIfAborted()
      if (preparedArchive) {
        job.archive = { ...preparedArchive, id: newId() }
        checkLimits()
      }
      // Commit the retry plan only after the ZIP and all capacity checks
      // succeed. A structural, I/O or cancellation failure cannot be partial.
      if (failed.length) {
        job.failedItems = failed
        job.failedIndices = failedIndices
        throw firstFailure
      }
      job.status = 'done'
      job.finishedAt = this.now()
      job.phase = '下载准备完成'
      job.total = job.bytes
    } catch (error) {
      clearInterval(capacityTimer)
      await capacityCheck
      const cancelled = job.controller.signal.aborted
      job.status = cancelled ? 'cancelled' : 'failed'
      job.finishedAt = this.now()
      if (cancelled || capacityFailure) {
        job.failedItems = []
        job.failedIndices = []
      }
      const partial = job.failedIndices.length > 0 && job.files.length > 0
      const unpaired = job.failedIndices.length > 0 && job.pendingPairs.length > 0
      if (!partial || !job.allowPartial) job.archive = null
      job.phase = cancelled ? '已取消' : partial ? '部分文件准备失败' : '下载失败'
      job.error = cancelled
        ? ''
        : partial
          ? `有 ${job.failedIndices.length} 项未能完整下载，已准备的 ${job.files.length} 个文件可单独保存。`
          : (capacityFailure || error).message
      if (job.archive)
        job.error = `已打包 ${job.files.length} 个文件，${job.failedIndices.length} 项未完成，详见 ZIP 内的未完成项目.txt。`
      if (unpaired) job.error += '未配对的实况文件将在补下成功后一起打包。'
      if (partial && job.animationLimits.length) job.error += '部分动图超出转码限制，可保留原件。'
      if (!cancelled)
        this.logFailure({
          job: job.id,
          stage: error.stage || 'source',
          code: error.code || 'DOWNLOAD_FAILED',
          host: error.sourceHost,
          offset: error.sourceOffset,
          bytes: job.bytes,
        })
      if ((partial || unpaired || (job.parts && job.files.length)) && !cancelled) {
        const complete = new Set(
          [...job.files, ...job.pendingPairs].map((file) => path.basename(file.path)),
        )
        if (job.archive) complete.add(path.basename(job.archive.path))
        await Promise.all(
          (await readdir(dir))
            .filter((file) => !complete.has(file))
            .map((file) => rm(path.join(dir, file), { force: true })),
        )
      } else {
        job.files = []
        job.pendingPairs = []
        await rm(dir, { recursive: true, force: true })
      }
    }
  }
  async close() {
    this.closed = true
    for (const job of this.jobs.values()) this.cancel(job.id)
    await Promise.allSettled(this.pending)
    await rm(await this.root, { recursive: true, force: true })
    if (this.ownsImages) await this.images.close()
  }
  beginDrain() {
    this.draining = true
  }
  async idle() {
    await Promise.allSettled([...this.pending])
  }
}
