import { spawn } from 'node:child_process'
import { createWriteStream } from 'node:fs'
import { open } from 'node:fs/promises'
import { Transform, Writable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { setTimeout as delay } from 'node:timers/promises'
import { openRemote } from '../infrastructure/network.mjs'
import { sizeLimitError } from '../infrastructure/limits.mjs'
import { mediaSource } from './source.mjs'

// FFmpeg only sees pipes. All remote redirects and DNS still pass through the
// downloader's allowlist and pinned-address validation, never FFmpeg's network stack.
export async function muxRemoteMp4(
  sources,
  target,
  {
    command,
    signal,
    maxBytes,
    onProgress,
    onOutput,
    openSource = openRemote,
    idleMs = 120000,
    owner,
    onRecovery,
    onSourceTiming,
    sourceOptions = {},
  },
) {
  const abort = new AbortController(),
    combined = AbortSignal.any([signal, abort.signal])
  const responses = [null, null]
  let child,
    output,
    idleTimer,
    killTimer,
    stalled = false
  const touch = () => {
    clearTimeout(idleTimer)
    idleTimer = setTimeout(() => {
      stalled = true
      abort.abort(new Error('视频处理长时间没有进展，请重试。'))
    }, idleMs)
    idleTimer.unref?.()
  }
  const stop = () => {
    if (!child || child.exitCode !== null || child.signalCode !== null) return
    child.kill()
    killTimer ??= setTimeout(() => child.kill('SIGKILL'), 2000)
    killTimer.unref?.()
  }
  combined.addEventListener('abort', stop, { once: true })
  const tasks = []
  try {
    touch()
    const started = performance.now()
    const opening = [sources.video, sources.audio].map(async (urls, index) => {
      responses[index] = await mediaSource(urls, {
        ...sourceOptions,
        signal: combined,
        referer: sources.referer,
        maxBytes,
        onActivity: touch,
        open: openSource,
        owner,
        onRecovery: (state) => onRecovery?.(String(index), state),
      })
    })
    let failed = false
    try {
      await Promise.all(opening)
      combined.throwIfAborted()
    } catch (error) {
      failed = true
      abort.abort(error)
      await Promise.allSettled(opening)
      throw error
    } finally {
      onSourceTiming?.(performance.now() - started, failed)
    }
    child = spawn(
      command,
      [
        '-hide_banner',
        '-loglevel',
        'error',
        '-nostdin',
        '-protocol_whitelist',
        'pipe',
        '-i',
        'pipe:3',
        '-protocol_whitelist',
        'pipe',
        '-i',
        'pipe:4',
        '-map',
        '0:v:0',
        '-map',
        '1:a:0',
        '-c',
        'copy',
        '-movflags',
        '+empty_moov+default_base_moof+frag_keyframe',
        '-frag_duration',
        '2000000',
        '-flush_packets',
        '1',
        '-f',
        'mp4',
        'pipe:1',
      ],
      { stdio: ['ignore', 'pipe', 'pipe', 'pipe', 'pipe'], windowsHide: true },
    )
    let stderr = ''
    child.stderr.on('data', (chunk) => {
      stderr = (stderr + chunk.toString()).slice(-4096)
    })
    tasks.push(
      new Promise((resolve, reject) => {
        let failure
        child.once('error', (error) => {
          failure = error
        })
        child.once('close', (code) =>
          failure
            ? reject(failure)
            : code === 0
              ? resolve()
              : reject(
                  Object.assign(
                    new Error(
                      stalled ? '视频处理长时间没有进展，请重试。' : '视频传输中断，请重试下载。',
                    ),
                    {
                      code: stalled ? 'MUX_IDLE' : 'MUX_FAILED',
                      stage: 'mux',
                      diagnostics: stderr,
                    },
                  ),
                ),
        )
      }),
    )
    touch()
    if (combined.aborted) stop()
    for (const [index, response] of responses.entries()) {
      let bytes = 0
      const meter = new Transform({
        transform(chunk, _encoding, callback) {
          try {
            bytes += chunk.length
            if (bytes > maxBytes || (response.total && bytes > response.total))
              throw sizeLimitError(maxBytes, '视频源')
            onProgress(String(index))(bytes, response.total)
            touch()
            callback(null, chunk)
          } catch (error) {
            callback(error)
          }
        },
        flush(callback) {
          callback(
            response.total && bytes !== response.total ? new Error('视频源未传输完整。') : null,
          )
        },
      })
      tasks.push(pipeline(response.stream, meter, child.stdio[index + 3], { signal: combined }))
    }
    output = createWriteStream(target)
    let written = 0
    // Publish only bytes acknowledged by the file writer, so readers never see holes.
    const sink = new Writable({
      write(chunk, _encoding, callback) {
        if (written + chunk.length > maxBytes) return callback(sizeLimitError(maxBytes, '视频'))
        output.write(chunk, (error) => {
          if (error) return callback(error)
          try {
            written += chunk.length
            touch()
            onOutput(written)
            callback()
          } catch (reason) {
            callback(reason)
          }
        })
      },
      final(callback) {
        output.end(callback)
      },
    })
    output.on('error', (error) => sink.destroy(error))
    tasks.push(pipeline(child.stdout, sink, { signal: combined }))
    try {
      await Promise.all(tasks)
    } catch (error) {
      if (stalled)
        throw Object.assign(new Error('视频处理长时间没有进展，请重试。'), { code: 'MUX_IDLE' })
      throw error
    }
    if (!written) throw new Error('视频源没有返回有效内容。')
  } finally {
    abort.abort()
    for (const response of responses) response?.stream.destroy()
    stop()
    output?.destroy()
    await Promise.allSettled(tasks)
    clearTimeout(idleTimer)
    clearTimeout(killTimer)
    combined.removeEventListener('abort', stop)
  }
}

// A bounded disk tail lets slow browsers apply backpressure without keeping an
// entire movie in Node memory. Failed/cancelled jobs terminate the response.
export async function* growingFile(job, signal, { stream = job.stream, start = 0 } = {}) {
  const file = await open(stream.path, 'r')
  let position = start
  try {
    for (;;) {
      signal.throwIfAborted()
      const complete = stream.status === 'done' || (!stream.status && job.status === 'done')
      if (!complete && ['failed', 'cancelled'].includes(job.status))
        throw new Error(job.error || '下载已取消。')
      const available = stream.bytes - position
      if (available > 0) {
        const buffer = Buffer.allocUnsafe(Math.min(256 * 1024, available))
        const { bytesRead } = await file.read(buffer, 0, buffer.length, position)
        if (!bytesRead) throw new Error('视频临时文件不完整。')
        position += bytesRead
        yield buffer.subarray(0, bytesRead)
      } else if (complete) return
      else await delay(100, undefined, { signal })
    }
  } finally {
    await file.close()
  }
}
