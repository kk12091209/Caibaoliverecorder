import { strict as assert } from 'node:assert'
import { Readable } from 'node:stream'
import test from 'node:test'
import { setTimeout as wait } from 'node:timers/promises'
import sharp from 'sharp'
import { MediaImages } from '../../server/downloader/media/images.mjs'
import { xiaohongshuImages } from '../../server/downloader/platforms/xiaohongshu.mjs'

const key = 'notes_pre_post/sample-1'
const imageSource = { width: 128, height: 160 }
const cdn = 'https://sns-webpic-qc.xhscdn.com/20261229/abc123/' + key
const original = cdn + '?sign=signed-original'
const photo = {
  fileId: key,
  ...imageSource,
  url: cdn + '!h5_1080jpg',
  infoList: [
    { imageScene: 'H5_PRV', url: cdn + '!style_thumbnail' },
    { imageScene: 'H5_DTL', url: cdn + '!h5_1080jpg' },
  ],
}
const stock = [
  'https://sns-img-bd.xhscdn.com/' + key,
  'https://sns-img-qc.xhscdn.com/' + key,
  'https://ci.xiaohongshu.com/' + key + '?imageView2/format/jpg',
]
function picture(width = 128, height = 160) {
  return sharp({ create: { width, height, channels: 3, background: '#228866' } })
    .jpeg()
    .toBuffer()
}
function response(bytes, status = 200) {
  return {
    status,
    headers: { 'content-type': 'image/jpeg', 'content-length': String(bytes.length) },
    stream: Readable.from([bytes]),
  }
}
function setup(t, open) {
  const images = new MediaImages({ open })
  t.after(() => images.close())
  return images
}

test('XHS uses at most two matching, untransformed original links before JPEG fallback', () => {
  const secondary = cdn + '?sign=second'
  const choices = xiaohongshuImages({
    ...photo,
    infoList: [
      ...photo.infoList,
      { imageScene: 'ORIGINAL', url: original },
      { imageScene: 'ORIGINAL', url: secondary },
      { imageScene: 'ORIGINAL', url: cdn + '?sign=third' },
    ],
  })
  assert.equal(choices.thumbnail, photo.url)
  assert.deepEqual(choices.urls, [stock[0], stock[1], original, secondary, stock[2]])
  assert.deepEqual(xiaohongshuImages({ ...photo, fileId: '' }).urls, stock)
  for (const bad of [
    'https://sns-img-bd.xhscdn.com.example.org/' + key,
    'https://user@ci.xiaohongshu.com/' + key,
    cdn + '!h5_1080jpg',
    cdn + '!style_preview',
    cdn + '?imageView2/2/w/480',
    cdn + '?resize=large',
    cdn + '?wm=1',
    cdn + '?x-oss-process=image/resize,w_500',
    cdn + '/different',
  ])
    assert.deepEqual(xiaohongshuImages({ ...photo, urlOriginal: bad }).urls, stock)
  assert.deepEqual(xiaohongshuImages({ ...photo, width: 0, urlOriginal: original }).urls, stock)
  assert.deepEqual(xiaohongshuImages({ ...photo, urlPre: original }).urls, stock)
})

test('XHS skips failed, corrupt and shrunken responses, retains the full file and does not cache failures', async (t) => {
  const small = await picture(64, 80)
  const full = await picture()
  const { urls } = xiaohongshuImages({ ...photo, urlOriginal: original })
  const requests = []
  const images = setup(t, async (url, { timeout }) => {
    requests.push(url)
    assert.equal(timeout, 6000)
    if (url === stock[0]) return response(Buffer.from('invalid image bytes'))
    if (url === stock[1]) return response(Buffer.alloc(0), 403)
    if (url === original) return response(small)
    return response(full)
  })
  const got = await images.download(urls, { imageSource })
  assert.deepEqual(got.data, full)
  assert.deepEqual(requests, urls)
  assert.equal((await images.download(urls, { imageSource })).width, imageSource.width)
  assert.deepEqual(requests, urls)
  await assert.rejects(images.download([original], { imageSource }), /缩略图/)
  const alternate = await images.download([original], { imageSource: { width: 64, height: 80 } })
  assert.deepEqual(alternate.data, small)
  await assert.rejects(images.download([original], { imageSource }), /缩略图/)
  assert.equal(requests.length, urls.length + 3)
})

test('XHS keeps original animated WebP bytes instead of requesting the JPEG fallback', async (t) => {
  const { width, height } = imageSource
  const input = await sharp(
    Buffer.alloc(width * height * 2 * 3, 78).fill(132, 0, width * height * 3),
    {
      raw: { width, height: height * 2, channels: 3, pageHeight: height },
    },
  )
    .webp({ delay: [120, 250], loop: 0 })
    .toBuffer()
  const requests = []
  const images = setup(t, async (url) => {
    requests.push(url)
    if (url === stock[0]) throw Object.assign(new Error('idle'), { code: 'UPSTREAM_BODY_TIMEOUT' })
    return url === stock[1] ? response(Buffer.alloc(0), 404) : response(input)
  })
  const result = await images.download(
    xiaohongshuImages({ ...photo, originalUrl: original }).urls,
    { imageSource },
  )
  assert.deepEqual(requests, [stock[0], stock[1], original])
  assert.equal(result.animated, true)
  assert.equal(result.extension, 'webp')
  assert.deepEqual(result.data, input)
})

test('XHS limits in-flight fetches during fallback, aborts the last reader and preserves unshared limits', async (t) => {
  const full = await picture()
  let active = 0,
    peak = 0
  const images = setup(t, async (url, { signal, timeout }) => {
    peak = Math.max(peak, ++active)
    try {
      if (url === 'other') {
        assert.equal(timeout, undefined)
        return response(full)
      }
      if (url === 'abort') {
        await wait(10000, null, { signal })
        assert.fail('Abort must stop active fetch')
      }
      await wait(2, null, { signal })
      return response(full, url.includes('sns-img-bd') ? 503 : 200)
    } finally {
      active--
    }
  })
  const pending = Array.from({ length: 10 }, (_, i) =>
    images.download(
      stock.map((s) => s + '-' + i),
      { imageSource },
    ),
  )
  await Promise.all(pending)
  assert.equal(peak, 4)
  await images.download(['other'])
  const controller = new AbortController()
  const load = images.download(['abort', original], { imageSource, signal: controller.signal })
  await wait(5)
  controller.abort()
  await assert.rejects(load, { name: 'AbortError' })
  await images.close()
  assert.equal(active, 0)
  assert.equal(images.fetches.running, 0)
})

test('XHS stops on a resource limit without downloading more candidates', async (t) => {
  let attempts = 0
  const images = setup(t, async () => {
    attempts++
    const value = response(Buffer.alloc(0))
    value.headers['content-length'] = String(42 * 1024 ** 2)
    return value
  })
  await assert.rejects(images.download(stock, { imageSource }), { code: 'DOWNLOAD_TOO_LARGE' })
  assert.equal(attempts, 1)
})

test('known animated sources never silently degrade to the JPEG derivative', () => {
  const { urls } = xiaohongshuImages({ ...photo, animated: true })
  assert.deepEqual(urls, stock.slice(0, 2))
})

test('a redirect of a raw address to a small card cannot replace the original', async (t) => {
  const small = await picture(40, 50),
    full = await picture()
  const images = setup(t, async (url) =>
    url === stock[0] ? { ...response(small), url: photo.url } : response(full),
  )
  assert.deepEqual((await images.download(stock, { imageSource })).data, full)
})

function binaryResponse(bytes, status = 200) {
  const result = response(bytes, status)
  result.headers['content-type'] = 'Application/Octet-Stream; charset=binary'
  return result
}

test('XHS binary originals are inspected before caching and retain their actual media type', async (t) => {
  const input = await sharp(await picture())
    .png()
    .toBuffer()
  let calls = 0
  const images = setup(t, async () => {
    calls++
    return binaryResponse(input)
  })
  const raw = await images.original([stock[0]], { imageSource })
  assert.equal(raw.type, 'image/png')
  const output = await images.download([stock[0]], { imageSource })
  assert.equal(output.type, 'image/png')
  assert.deepEqual(output.data, input)
  assert.equal(calls, 1)
  await assert.rejects(images.download([stock[0]]), /没有返回可处理的图片/)
  await assert.rejects(images.download([stock[2]], { imageSource }), /没有返回可处理的图片/)
  await assert.rejects(
    images.download([stock[0] + '?size=small'], { imageSource }),
    /没有返回可处理的图片/,
  )
})

test('XHS binary responses skip HTML, SVG, partial and undersized files before accepting an original', async (t) => {
  const input = await picture()
  const invalid = [
    binaryResponse(Buffer.from('<html>error</html>')),
    binaryResponse(
      Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="128" height="160"/>'),
    ),
    binaryResponse(input, 206),
    binaryResponse(input.subarray(0, input.length - 20)),
    binaryResponse(await picture(32, 40)),
    { ...binaryResponse(input), url: 'https://sns-img-bd.xhscdn.com.example.org/' + key },
  ]
  for (const bad of invalid) {
    const visited = []
    const images = setup(t, async (url) => {
      visited.push(url)
      return url === stock[0] ? bad : binaryResponse(input)
    })
    const output = await images.download(stock, { imageSource })
    assert.deepEqual(visited, stock.slice(0, 2))
    assert.deepEqual(output.data, input)
  }
})
