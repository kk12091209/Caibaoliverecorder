import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Readable } from 'node:stream'
import { setTimeout as pause } from 'node:timers/promises'
import { helpSlowSource } from '../../server/downloader/infrastructure/slow-source.mjs'
import { saveRemote } from '../../server/downloader/infrastructure/network.mjs'
import { mkdtemp, rm, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

const url = 'https://sns-video-bd.xhscdn.com/mock.mp4'
const data = Buffer.alloc(2 * 1024 ** 2 + 201)
for (let i = 0; i < data.length; i++) data[i] = (i * 7) % 251
const tag = '"strong-version"'
const total = data.length
function original(stream, etag = tag) {
  return {
    url,
    status: 200,
    stream,
    headers: {
      etag,
      'content-type': 'video/mp4',
      'accept-ranges': 'bytes',
      'content-length': String(total),
    },
  }
}
function suffix(options) {
  const start = Number(options.headers.Range.match(/=(\d+)-/)[1])
  return {
    url,
    status: 206,
    headers: {
      etag: tag,
      'content-type': 'video/mp4',
      'content-length': String(total - start),
      'content-range': `bytes ${start}-${total - 1}/${total}`,
    },
    stream: Readable.from([data.subarray(start)]),
  }
}
async function read(stream) {
  const chunks = []
  for await (const b of stream) chunks.push(b)
  return Buffer.concat(chunks)
}

test('small XHS video keeps a single GET on a fast link and cannot split unknown or weak versions', async () => {
  for (const etag of [tag, 'W/' + tag, '', 'unquoted']) {
    let attempts = 0
    const input = original(Readable.from([data]), etag)
    const file = helpSlowSource(input, {
      open: () => {
        attempts++
      },
      headers: {},
      total,
      afterMs: 100,
    })
    if (etag !== tag) assert.equal(file, input)
    assert.deepEqual(await read(file.stream), data)
    assert.equal(attempts, 0)
  }
  for (const length of [512, 8 * 1024 ** 2, NaN]) {
    const input = original(Readable.from([]))
    assert.equal(helpSlowSource(input, { total: length }), input)
  }
})

test('a slow original is completed with an exact suffix without changing rendition or progress', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'caibao-xhs-slow-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const dest = path.join(root, 'saved.mp4')
  const counts = []
  const start = Promise.withResolvers()
  const input = original(
    Readable.from(
      (async function* () {
        yield data.subarray(0, 60001)
        await start.promise
        await pause(15)
        yield data.subarray(60001, Math.floor(total * 0.69))
        throw Error('successful tail must end the first GET')
      })(),
    ),
  )
  const timer = setTimeout(() => start.reject(new Error('missing Range')), 5000)
  t.after(() => clearTimeout(timer))
  let calls = 0
  const saved = await saveRemote([url], dest, {
    platform: 'xiaohongshu',
    onProgress: (n) => counts.push(n),
    open: async (target, options) => {
      assert.equal(target, url)
      if (++calls === 1) return input
      assert.equal(options.headers['If-Range'], tag)
      start.resolve()
      return suffix(options)
    },
  })
  assert.equal(saved.parts, 2)
  assert.equal(calls, 2)
  assert.equal(counts.at(-1), total)
  assert.deepEqual(await readFile(dest), data)
  assert.ok(input.stream.destroyed)
})

test('a partial or invalid range can never replace a healthy primary stream', async () => {
  for (const invalid of ['status', 'length', 'range', 'etag', 'url', 'short', 'error']) {
    const called = Promise.withResolvers()
    const input = original(
      Readable.from(
        (async function* () {
          yield data.subarray(0, 65536)
          await called.promise
          await pause(10)
          yield data.subarray(65536, 1600000)
          yield data.subarray(1600000)
        })(),
      ),
    )
    let other
    const timer = setTimeout(() => called.reject(new Error('no request')), 3000)
    const result = helpSlowSource(input, {
      total,
      afterMs: 1,
      headers: {},
      open: async (_, opt) => {
        called.resolve()
        if (invalid === 'error') throw Error('timeout')
        other = suffix(opt)
        if (invalid === 'url') other.url = url + '-changed'
        if (invalid === 'status') other.status = 200
        if (invalid === 'length') other.headers['content-length'] = '123'
        if (invalid === 'range') other.headers['content-range'] = 'bytes 0-4/5'
        if (invalid === 'etag') other.headers.etag = '"new"'
        if (invalid === 'short') other.stream = Readable.from([data.subarray(0, 543)])
        return other
      },
    })
    try {
      assert.deepEqual(await read(result.stream), data)
      assert.equal(result.parts, 1)
      if (other) assert.ok(other.stream.destroyed)
    } finally {
      clearTimeout(timer)
    }
  }
})

test('cancelling the downloader stops the extra request', async () => {
  const ctrl = new AbortController()
  let extra
  const input = original(
    Readable.from(
      (async function* () {
        yield data.subarray(0, 512)
        await pause(50)
        yield data.subarray(512)
      })(),
    ),
  )
  const out = helpSlowSource(input, {
    total,
    afterMs: 1,
    signal: ctrl.signal,
    headers: {},
    open: async (_, options) => {
      extra = options.signal
      ctrl.abort()
      extra.throwIfAborted()
    },
  })
  await assert.rejects(read(out.stream), { name: 'AbortError' })
  assert.ok(extra.aborted)
  assert.ok(input.stream.destroyed)
})
