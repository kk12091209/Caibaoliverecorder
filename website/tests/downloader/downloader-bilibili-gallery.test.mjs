import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import test from 'node:test'
import { PlatformResolver } from '../../server/downloader/platforms/resolver.mjs'

const id = '1282040754285314066'
const post = 'https://www.bilibili.com/opus/' + id
const short = 'https://b23.tv/LYYP9Mv'
const cdn = 'https://i0.hdslb.com/bfs/'
const motion = cdn + 'dyn_video/test.mp4?token=a%2Bb&expires=42'
const cover = cdn + 'new_dyn/live_f33d44a417051c2247b860c299d3e535.jpg'
const pics = [
  { url: 'http://i0.hdslb.com/bfs/new_dyn/one.jpg', live_url: '' },
  { url: cdn + 'new_dyn/two.png?signature=abc', live_url: '' },
  { url: '//i0.hdslb.com/bfs/new_dyn/three.jpg', live_url: '' },
  { url: cover, live_url: motion, width: 3481, height: 4641 },
]
const detail = {
  id_str: id,
  modules: [
    { module_top: { display: { album: { pics } } } },
    { module_author: { name: '作者', face: cdn + 'avatar.jpg' } },
    { module_title: { text: '动态标题' } },
  ],
}
const page = (state = { id, detail }) => ({
  text:
    '<script>window.__INITIAL_STATE__=' +
    JSON.stringify(state) +
    ';(function(){globalThis.__biliPostExecuted = true})()</script>',
})
const api = (major) => ({
  code: 0,
  data: { item: { id_str: id, modules: { module_dynamic: { major } } } },
})
const draw = (items) => api({ type: 'MAJOR_TYPE_DRAW', draw: { items } })

function fixture(t, options) {
  const resolver = new PlatformResolver({
    open: async () => ({ stream: Readable.from([]), url: post + '?share_source=copy' }),
    requestText: async () => ({ text: '<html></html>' }),
    requestJson: async () => assert.fail('unexpected API request'),
    ...options,
  })
  t.after(() => resolver.close())
  return resolver
}

test('a b23 post keeps its three stills and fourth Live Photo in order across URL aliases', async (t) => {
  const pages = []
  const resolver = fixture(t, {
    requestText: async (url) => {
      pages.push(url)
      return page()
    },
  })
  const result = await resolver.resolve('看看这条动态 ' + short + '，')
  assert.equal(result.id, id)
  assert.equal(result.url, post)
  assert.equal(result.platform, 'bilibili')
  assert.equal(result.kind, 'images')
  assert.equal(result.author, '作者')
  assert.equal(result.title, '动态标题')
  assert.deepEqual(
    result.assets.map((a) => [a.index, a.type]),
    [
      [1, 'image'],
      [2, 'image'],
      [3, 'image'],
      [4, 'livePhoto'],
    ],
  )
  const [one, two, three, live] = result.assets
  assert.deepEqual(one.urls, [cdn + 'new_dyn/one.jpg'])
  assert.equal(one.thumbnail, one.urls[0] + '@480w.webp')
  assert.equal(two.thumbnail, pics[1].url)
  assert.deepEqual(three.urls, [cdn + 'new_dyn/three.jpg'])
  assert.deepEqual(live.photoUrls, [cover])
  assert.deepEqual(live.urls, [motion])
  assert.deepEqual([live.width, live.height], [3481, 4641])
  assert.equal(globalThis.__biliPostExecuted, undefined)
  const streams = t.mock.method(resolver, 'bilibiliStreams', async () => {})
  resolver.prefetch(result)
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(streams.mock.callCount(), 0)
  for (const alias of [
    post + '/?p=2',
    'https://t.bilibili.com/' + id,
    'https://m.bilibili.com/dynamic/' + id,
  ]) {
    assert.equal(await resolver.resolve(alias), result)
  }
  assert.deepEqual(pages, [post])
})

test('a shell page falls back to the matching draw item and keeps live_src with its own cover', async (t) => {
  const calls = []
  const resolver = fixture(t, {
    requestJson: async (url) => {
      calls.push(new URL(url).searchParams.get('id'))
      return draw([{ src: pics[1].url }, { src: cover, live_src: motion }])
    },
  })
  const { assets } = await resolver.resolve(post)
  assert.deepEqual(calls, [id])
  assert.equal(assets[0].type, 'image')
  assert.equal(assets[1].type, 'livePhoto')
  assert.deepEqual(assets[1].urls, [motion])
  assert.deepEqual(assets[1].photoUrls, [cover])
})

test('missing or invalid motion is disclosed and retryable through both short and canonical links', async (t) => {
  let ready = false
  const resolver = fixture(t, {
    requestText: async () => (ready ? page() : { text: '' }),
    requestJson: async () =>
      draw([
        { src: cover, live_src: '' },
        { src: cover, live_src: 'https://i0.hdslb.com.invalid/dyn_video/test.mp4' },
        { src: cover, live_src: 'https://www.douyin.com/test.mp4' },
        { src: cover, live_src: cover },
      ]),
  })
  const { assets } = await resolver.resolve(short)
  assert.equal(assets.length, 4)
  for (const asset of assets) {
    assert.equal(asset.type, 'image')
    assert.equal(asset.motionStatus, 'missing')
    assert.deepEqual(asset.urls, [cover])
  }
  ready = true
  assert.equal((await resolver.resolve(short)).assets[3].type, 'livePhoto')
})

test('restricted or mismatched page state never triggers a second lookup', async (t) => {
  let apiCalls = 0
  for (const state of [
    { id, detail, isPreview: true },
    { id, detail: { ...detail, basic: { is_only_fans: true } } },
    { id, detail: { ...detail, id_str: '1282040754285314067' } },
    { id: '1282040754285314067', detail },
  ]) {
    const resolver = fixture(t, {
      requestText: async () => page(state),
      requestJson: async () => {
        apiCalls++
        return draw([{ src: cover }])
      },
    })
    await assert.rejects(resolver.resolve(post), /无法公开访问|未取得完整/)
  }
  assert.equal(apiCalls, 0)
})

test('a video post cover is not a downloadable gallery', async (t) => {
  const resolver = fixture(t, {
    requestJson: async () => api({ type: 'MAJOR_TYPE_ARCHIVE', archive: { cover } }),
  })
  await assert.rejects(resolver.resolve(post), /没有可下载的图片/)
})
