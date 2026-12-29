import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import { createDownloaderApi } from '../../server/downloader/api.mjs'
import {
  getDownloadJob,
  getDownloadStart,
  mediaPost,
} from '../../src/features/downloader/lib/media-downloader.ts'

// Check the real JSON round trips with the browser's declared types. The input
// exists only in the TypeScript compiler host; no generated file is checked in.
// Serialising here also catches undefined fields dropped by JSON.stringify.
function checkContract(exchanges, jobs, receipts) {
  const source = `
    import type { DownloadPosts, DownloadJob, StartLookup }
      from '../../src/features/downloader/lib/downloader-contract'
    const exchanges: { [key in 'resolve'|'start'|'jobs']: DownloadPosts[key][] }
      = ${JSON.stringify(exchanges, null, 2)}
    const jobs: DownloadJob[] = ${JSON.stringify(jobs, null, 2)}
    const receipts: StartLookup[] = ${JSON.stringify(receipts, null, 2)}
  `
  const input = fileURLToPath(new URL('./samples.ts', import.meta.url))
  const options = {
    noEmit: true,
    strict: true,
    skipLibCheck: true,
    types: [],
    lib: ['lib.es2022.d.ts'],
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
  }
  const host = ts.createCompilerHost(options)
  const load = host.getSourceFile.bind(host)
  host.getSourceFile = (name, ...args) =>
    name === input ? ts.createSourceFile(input, source, options.target, true) : load(name, ...args)
  const program = ts.createProgram([input], options, host)
  const errors = ts.getPreEmitDiagnostics(program)
  assert.equal(errors.length, 0, ts.formatDiagnosticsWithColorAndContext(errors, host))
}

test('browser resolve, start, receipts and jobs agree with the local HTTP service', async (t) => {
  const api = createDownloaderApi({
    resolver: {
      async resolve(text) {
        if (text === 'unavailable') throw new Error('fixture unavailable')
        const single = text === 'single'
        const type = single ? 'video' : 'image'
        return {
          platform: 'douyin',
          kind: single ? 'video' : 'images',
          title: '测试作品',
          id: text,
          author: '测试作者',
          url: 'https://www.douyin.com/note/1',
          cover: '',
          avatar: '',
          notice: '',
          assets: (single ? [1] : [1, 2]).map((index) => ({
            index,
            type,
            title: '测试素材',
            width: 120,
            height: 160,
            thumbnail: '',
            urls: ['fixture-' + index],
            audioUrls: [],
            photoUrls: [],
          })),
        }
      },
    },
    jobOptions: {
      // No external media, no encoder. Deliberately fail the video source
      // after admission so both the ready receipt and the failed job are covered.
      saveMedia: async () => {
        throw new Error('fixture failed')
      },
      logFailure: () => {},
      images: {
        async download([source], { onProgress }) {
          const data = Buffer.from(source)
          onProgress(data.length, data.length)
          return { data, width: 120, height: 160, extension: 'jpg', type: 'image/jpeg' }
        },
      },
    },
  })
  const server = createServer((req, res) => api.handler(req, res, () => res.writeHead(404).end()))
  t.after(async () => {
    server.closeAllConnections()
    await new Promise((done) => server.close(done))
    await api.close()
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const origin = 'http://127.0.0.1:' + server.address().port
  const fetchLocal = globalThis.fetch
  // Supply an origin only. Headers, payloads, admission and replies still
  // pass through both production modules, including token acquisition.
  t.mock.method(globalThis, 'fetch', (route, opts) => {
    assert.match(route, /^\/api\/downloader\//)
    return fetchLocal(origin + route, {
      ...opts,
      signal: opts?.signal ?? AbortSignal.timeout(5000),
    })
  })
  const exchanges = { resolve: [], start: [], jobs: [] }
  const post = async (path, request) => {
    const response = await mediaPost(path, request)
    exchanges[path].push({ request, response })
    return response
  }
  const media = await post('resolve', { text: 'gallery', deferGallery: true })
  assert.equal(media.assets.length, 2)
  for (const item of media.assets)
    for (const key of ['urls', 'photoUrls', 'audioUrls']) assert.ok(!(key in item))

  const gallery = await post('start', { text: 'gallery', requestId: 'a'.repeat(36) })
  assert.equal(gallery.state, 'selection')
  assert.equal(gallery.job, null)
  const created = await post('jobs', {
    sessionId: media.sessionId,
    indices: [1, 2],
    delivery: 'stream',
  })
  await api.idle()
  const completed = await getDownloadJob(created.id)
  assert.equal(completed.status, 'done')
  assert.equal(completed.files.length, 2)
  for (const file of [...completed.files, completed.archive]) {
    assert.ok(!('path' in file))
    assert.ok(file.etag)
    assert.match(file.url, /^\/api\/downloader\/jobs\//)
  }

  const start = { text: 'single', requestId: 'b'.repeat(36) }
  const video = await post('start', start)
  assert.equal(video.state, 'ready')
  await api.idle()
  const failed = await getDownloadJob(video.job.id)
  assert.equal(failed.status, 'failed')
  const receipt = await getDownloadStart(start.requestId)
  assert.equal(receipt.job.id, video.job.id)
  const requestId = 'c'.repeat(36)
  await assert.rejects(
    mediaPost('start', { text: 'unavailable', requestId }),
    /fixture unavailable/,
  )
  const unavailable = await getDownloadStart(requestId)
  assert.equal(unavailable.state, 'failed')
  checkContract(exchanges, [completed, failed], [receipt, unavailable])
})
