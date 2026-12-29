import test from 'node:test'
import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import { EventEmitter } from 'node:events'
import {
  PlatformResolver,
  douyinResult,
  routerItem,
} from '../../server/downloader/platforms/resolver.mjs'
import { browserResolve } from '../../server/downloader/infrastructure/browser.mjs'

const id = '7699096795486082993'
const input = 'https://www.douyin.com/note/' + id
const short = 'https://v.douyin.com/fixture/'
const original = (n) => 'https://p11-sign.douyinpic.com/original-' + n + '.jpeg'
const still = (n) => ({ urlList: [original(n)], video: null, clipType: 2 })
const movie = 'https://v26-web.douyinvod.com/fragment.mp4'
const motion = { width: 720, height: 1080, duration: 2250, playAddr: [{ src: movie }] }
const live = (n) => ({ ...still(n), clipType: 5, video: motion })
const html = (item) => '<script>window._ROUTER_DATA=' + JSON.stringify({ item }) + '</script>'
const note = (images) => ({ awemeId: id, images })

function fakeResolver(t, source, lookup, options = {}) {
  const calls = { share: 0, browser: 0, redirect: 0 }
  const resolver = new PlatformResolver({
    requestText: async (url) => {
      if (url.includes('live.douyin')) return { headers: {} }
      calls.share++
      return { text: html(source) }
    },
    open: async () => {
      calls.redirect++
      return { url: input, stream: Readable.from([]) }
    },
    browserResolve: async (...args) => {
      calls.browser++
      return lookup(...args)
    },
    ...options,
  })
  t.after(() => resolver.close())
  return { resolver, calls }
}

test('nested galleries keep positions, explicit stills, ambiguous nulls and usable media without a cover', () => {
  const raw = {
    aweme_id: id,
    image_post_info: {
      images: [
        still(1),
        { url_list: [original(2)], video: null },
        { ...live(3), video: null },
        null,
        { ...live(5), urlList: ['https://invalid.example/cover.jpg'] },
        { originImage: { urlList: [original(6)] }, livePhotoType: 0 },
      ],
    },
  }
  const parsed = routerItem(html(raw), id)
  assert.ok(parsed)
  const result = douyinResult(parsed)
  assert.equal(result.kind, 'images')
  assert.deepEqual(
    result.assets.map((a) => a.index),
    [1, 2, 3, 4, 5, 6],
  )
  const [staticItem, unknown, missing, empty, partial, last] = result.assets
  assert.equal(staticItem.motionStatus, undefined)
  assert.equal(unknown.motionStatus, 'unknown')
  assert.equal(missing.motionStatus, 'missing')
  assert.equal(empty.unavailable, true)
  assert.deepEqual(empty.urls, [])
  assert.equal(partial.type, 'livePhoto')
  assert.equal(partial.photoUnavailable, true)
  assert.deepEqual(partial.photoUrls, [])
  assert.deepEqual(partial.urls, [movie])
  assert.deepEqual(last.urls, [original(6)])
  for (const a of [unknown, missing, empty, partial]) assert.ok(a.issue)
})

test('a quick gallery does not wait for detail and a completed short-link lookup supersedes all previews', async (t) => {
  const started = Promise.withResolvers(),
    gate = Promise.withResolvers()
  const { resolver, calls } = fakeResolver(
    t,
    note([still(1), { ...live(2), video: null }]),
    async (work, type) => {
      started.resolve({ work, type })
      await gate.promise
      return note([live(1), { ...live(2), urlList: [original(2) + '?token=new'] }])
    },
  )
  const preview = await resolver.resolve(short, { deferGallery: true })
  assert.equal(calls.browser, 0)
  assert.equal(preview.canHydrate, true)
  assert.equal(preview.assets[1].motionStatus, 'missing')
  const full = resolver.resolve(short)
  assert.deepEqual(await started.promise, { work: id, type: 'note' })
  const second = resolver.resolve(input)
  assert.equal(await resolver.resolve(input, { deferGallery: true }), preview)
  gate.resolve()
  const result = await full
  assert.equal(await second, result)
  assert.equal(result.canHydrate, undefined)
  assert.equal(result.assets[0].type, 'image')
  assert.equal(result.assets[1].type, 'livePhoto')
  assert.equal(result.assets[1].photoUrls[0], original(2))
  assert.equal(preview.assets[1].type, 'image')
  assert.equal(await resolver.resolve(input, { deferGallery: true }), result)
  assert.equal(await resolver.resolve(short, { deferGallery: true }), result)
  assert.deepEqual(calls, { share: 1, browser: 1, redirect: 1 })
})

test('failed, mismatched or reordered detail cannot overwrite the stills or suppress a later retry', async (t) => {
  const partial = { ...live(1), video: null }
  const source = note([partial, { urlList: [original(2)] }])
  const sequence = [
    null,
    { ...note([live(1), live(2)]), awemeId: '77' },
    note([live(2), live(1)]),
    note([live(1)]),
    note([still(1), still(2)]),
    note([live(1), still(2)]),
  ]
  const { resolver, calls } = fakeResolver(t, source, async () => {
    const item = sequence.shift()
    if (!item) throw Error('no browser')
    return item
  })
  for (let i = 0; i < 5; i++) {
    const result = await resolver.resolve(input)
    assert.equal(result.canHydrate, undefined)
    assert.equal(result.assets[0].motionStatus, 'missing')
    assert.deepEqual(result.assets[0].urls, [original(1)])
    assert.equal(result.assets[1].type, 'image')
    assert.equal(result.assets[1].motionStatus, i === 4 ? undefined : 'unknown')
  }
  assert.equal((await resolver.resolve(input)).assets[0].type, 'livePhoto')
  assert.equal(calls.browser, 6)
  assert.equal(calls.share, 1)
})

test('cancelling one full lookup leaves a second subscriber and the original preview intact', async (t) => {
  const gate = Promise.withResolvers(),
    started = Promise.withResolvers()
  const { resolver, calls } = fakeResolver(
    t,
    note([{ urlList: [original(1)] }]),
    async (_id, _type, signal) => {
      started.resolve()
      await gate.promise
      signal.throwIfAborted()
      return note([live(1)])
    },
  )
  const controller = new AbortController()
  const first = resolver.resolve(input, { signal: controller.signal })
  await started.promise
  const second = resolver.resolve(input)
  await new Promise((resolve) => setImmediate(resolve))
  controller.abort()
  await assert.rejects(first, { name: 'AbortError' })
  gate.resolve()
  assert.equal((await second).assets[0].type, 'livePhoto')
  assert.equal(calls.browser, 1)
})

test('ordinary video, labelled stills and static rollback never request motion detail', async (t) => {
  for (const [source, mode, kind] of [
    [{ awemeId: id, video: motion }, 'complete', 'video'],
    [note([still(1)]), 'complete', 'image'],
    [note([live(1)]), 'images', 'image'],
    [note([{ urlList: [original(1)] }]), 'images', 'image'],
  ]) {
    const { resolver, calls } = fakeResolver(t, source, null, { galleryMode: mode })
    for (const deferGallery of [true, false]) {
      const result = await resolver.resolve(input, { deferGallery })
      assert.equal(result.assets[0].type, kind)
      assert.equal(result.canHydrate, undefined)
      assert.equal(result.assets[0].motionStatus, undefined)
    }
    assert.equal(calls.browser, 0)
    assert.equal(calls.share, 1)
  }
})

test('the browser retains usable clips when neither response can fill the final slot', async () => {
  const page = new EventEmitter()
  let closed = false
  page.route = async () => {}
  page.goto = async () =>
    page.emit('response', {
      url: () => 'https://www.douyin.com/aweme/detail/',
      json: async () => note([live(1), { ...live(2), video: null }]),
    })
  page.locator = () => ({
    allTextContents: async () => [
      JSON.stringify(note([{ urlList: [original(1)] }, { urlList: [original(2)] }])),
    ],
  })
  const context = {
    newPage: async () => page,
    close: async () => {
      closed = true
    },
  }
  const detail = await browserResolve(id, 'note', undefined, {
    getBrowser: async () => ({ newContext: async () => context }),
    timeout: 120,
  })
  assert.equal(closed, true)
  const { assets } = douyinResult(detail)
  assert.equal(assets[0].type, 'livePhoto')
  assert.equal(assets[1].motionStatus, 'missing')
})

test('XHS uses the same signed URL for deferred per-image lookup, independently of Douyin', async (t) => {
  const noteId = '674051740000000007027a15'
  const url = 'https://www.xiaohongshu.com/explore/' + noteId + '?xsec_token=fixture%3D'
  const image = { fileId: 'notes_pre_post/key-1', livePhoto: true }
  const note = { noteId, type: 'normal', imageList: [image] }
  const html =
    '<script>window.__INITIAL_STATE__=' +
    JSON.stringify({ note: { noteDetailMap: { [noteId]: { note } } } }) +
    '</script>'
  const requests = []
  const resolver = new PlatformResolver({
    requestText: async () => ({ url, text: html }),
    browserResolveXhs: async (actual) => {
      requests.push(actual)
      return {
        ...note,
        imageList: [
          {
            ...image,
            stream: { h264: [{ masterUrl: 'https://sns-video-bd.xhscdn.com/ready.mp4' }] },
          },
        ],
      }
    },
  })
  t.after(() => resolver.close())
  const preview = await resolver.resolve(url, { deferGallery: true })
  assert.equal(preview.canHydrate, true)
  assert.equal(preview.assets[0].motionStatus, 'missing')
  assert.equal(requests.length, 0)
  const ready = await resolver.resolve(url)
  assert.equal(ready.assets[0].type, 'livePhoto')
  assert.equal(ready.canHydrate, undefined)
  assert.deepEqual(requests, [url])
})

test('only matched desktop null video confirms a still and prefers its larger photo without erasing a live flag', async (t) => {
  const mobile = { width: 1440, height: 1842, url_list: [original(1)] }
  const high = original(1) + '~format.webp?signed=fixture'
  const desktop = { width: 2160, height: 2764, urlList: [high], video: null }
  const { resolver } = fakeResolver(
    t,
    note([mobile, { ...mobile, live_photo_type: 1 }, { ...mobile, video: null }, mobile]),
    async () => note([desktop, desktop, { ...desktop, urlList: [original(4)] }, mobile]),
  )
  const quick = await resolver.resolve(input, { deferGallery: true })
  assert.deepEqual(
    quick.assets.map((a) => a.motionStatus),
    ['unknown', 'missing', 'unknown', 'unknown'],
  )
  const result = await resolver.resolve(input)
  assert.deepEqual(
    result.assets.map((a) => a.motionStatus),
    [undefined, 'missing', 'unknown', 'unknown'],
  )
  assert.deepEqual(result.assets[0].urls, [high, original(1)])
  assert.equal(result.assets[0].width, 2160)
  assert.equal(result.assets[0].height, 2764)
  assert.deepEqual(result.assets[2].urls, [original(1)])
})

test('public services enable complete galleries by default and use independent valid session cookies', async () => {
  const { readFile } = await import('node:fs/promises')
  const { DownloadAccess } = await import('../../server/downloader/http/access.mjs')
  const compose = await readFile(
    new URL('../../deploy/compose.downloader.yaml', import.meta.url),
    'utf8',
  )
  const entry = await readFile(
    new URL('../../scripts/serve-downloader.mjs', import.meta.url),
    'utf8',
  )
  assert.match(compose, /DOWNLOADER_GALLERY_MODE: \$\{DOWNLOADER_GALLERY_MODE:-complete\}/)
  assert.match(entry, /process\.env\.DOWNLOADER_GALLERY_MODE \|\| 'complete'/)
  const names = [...compose.matchAll(/DOWNLOADER_COOKIE_NAME:\s*([^\s]+)/g)].map(
    (match) => match[1],
  )
  const publicOrigins = ['https://caibao.media']
  const main = new DownloadAccess({ publicOrigins })
  const services = names.map((cookieName) => new DownloadAccess({ cookieName, publicOrigins }))
  assert.equal(services.length, 2)
  assert.equal(new Set([main, ...services].map((s) => s.cookieName)).size, 3)
})
