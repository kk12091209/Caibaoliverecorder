import test from 'node:test'
import assert from 'node:assert/strict'
import {
  douyinResult,
  needsGalleryHydration,
  PlatformResolver,
  routerItem,
} from '../../server/downloader/platforms/resolver.mjs'

const id = '7699096795486082993'
const photo = 'https://p3-sign.douyinpic.com/photo.jpeg'
const clip = 'https://v26-web.douyinvod.com/short.mp4'
const movie = 'https://v26-web.douyinvod.com/movie.mp4'
const track = 'https://sf3-cdn-tos.douyinstatic.com/song.mp3'
const video = { playAddr: [{ src: movie }] }
const still = { urlList: [photo], livePhotoType: 0 }
const live = { urlList: [photo], livePhotoType: 1, video: { playAddr: [{ src: clip }] } }
const music = { play_url: { url_list: [track] } }
const note = (images) => ({ awemeId: id, images, video, music })
const script = (value) => '<script>window._ROUTER_DATA=' + JSON.stringify(value) + ';</script>'

test('mobile thumbnails stay lightweight while still and live downloads prefer a full-sized source', () => {
  const preview = photo + '~tplv-dy-shrink:1440:1920.webp?sig=small'
  const larger = photo + '~tplv-dy-aweme-images:q75.webp?sig=large'
  const candidates = [preview, larger, larger]
  const result = douyinResult(
    note([
      { ...still, urlList: candidates },
      { ...live, urlList: candidates },
      { ...still, urlList: [preview] },
    ]),
  )
  assert.equal(result.cover, preview)
  assert.deepEqual(result.assets[0].urls, [larger, preview])
  assert.equal(result.assets[1].thumbnail, preview)
  assert.deepEqual(result.assets[1].photoUrls, [larger, preview])
  assert.deepEqual(result.assets[2].urls, [preview])
})

test('same-ID slides outrank video stubs both inside one response and across scripts', () => {
  const stub = { awemeId: id, video, music }
  const gallery = { ...stub, imagePostInfo: { images: [still, live] } }
  const other = { ...gallery, awemeId: '999' }
  for (const html of [script([stub, other, gallery]), script([stub, other]) + script(gallery)]) {
    const result = douyinResult(routerItem(html, id))
    assert.equal(result.kind, 'images')
    assert.deepEqual(
      result.assets.map((a) => a.type),
      ['image', 'livePhoto'],
    )
    assert.deepEqual(result.assets[1].urls, [clip])
    assert.deepEqual(result.assets[1].photoUrls, [photo])
    assert.deepEqual(result.douyinMusicUrls, [track])
  }
  const result = douyinResult(routerItem(script([stub, other]), id))
  assert.equal(result.kind, 'video')
  assert.deepEqual(result.assets[0].urls, [movie])
  assert.ok(!('douyinMusicUrls' in result))
})

test('a single live slide uses a valid per-slide rendition, even alongside a numeric bitRate', () => {
  const item = {
    aweme_id: id,
    image_post_info: {
      images: [
        {
          origin_image: { url_list: [photo.replace('https:', '')] },
          clip_type: 5,
          video: {
            bitRate: 6000,
            bitRateList: [
              { width: 4096, height: 2160, playAddr: [track, photo] },
              { width: 720, height: 960, play_addr: { url_list: [clip] } },
            ],
          },
        },
      ],
    },
    music: {
      playUrl: [{ src: track }, { src: track }, movie, photo, 'https://evil.example/song.mp3'],
    },
  }
  const result = douyinResult(item)
  assert.equal(result.assets[0].type, 'livePhoto')
  assert.deepEqual(result.assets[0].urls, [clip])
  assert.deepEqual(result.assets[0].photoUrls, [photo])
  assert.deepEqual(result.douyinMusicUrls, [track])
  const images = douyinResult(item, { galleryMode: 'images' })
  assert.equal(images.assets[0].type, 'image')
  assert.deepEqual(images.assets[0].urls, [photo])
  assert.ok(!('douyinMusicUrls' in images))
})

test('a live flag cannot promote an image, soundtrack or unapproved source to motion', () => {
  const opaquePhoto = 'https://p3-sign.douyinpic.com/photo'
  const opaqueTrack = 'https://sf3-cdn-tos.douyinstatic.com/song'
  const invalid = [
    photo,
    opaquePhoto,
    opaqueTrack,
    track,
    'https://v26-web.douyinvod.com/src?mime_type=audio_mp4',
    'https://v26-web.douyinvod.com/src?mimeType=image%2Fjpeg',
    'https://v26-web.douyinvod.com/already.WEBP?x=1',
    'https://evil.example/movie.mp4',
  ]
  const item = {
    ...note(
      invalid.map((url) => ({
        live_photo_type: 1,
        url_list: [opaquePhoto],
        video: { play_addr: { url_list: [url] } },
      })),
    ),
    music: { playUrl: opaqueTrack },
  }
  assert.ok(needsGalleryHydration(item))
  const result = douyinResult(item)
  assert.ok(!('douyinMusicUrls' in result))
  for (const asset of result.assets) {
    assert.equal(asset.type, 'image')
    assert.equal(asset.motionStatus, 'missing')
    assert.deepEqual(asset.urls, [opaquePhoto])
    assert.match(asset.issue, /动态片段/)
  }
  assert.throws(
    () => douyinResult({ ...item, images: [], video: { playAddr: invalid.slice(2) } }),
    /视频/,
  )
})

test('neither stills nor a gallery-level video create a soundtrack or an invented live slide', () => {
  const images = douyinResult(note([still]))
  assert.ok(!('douyinMusicUrls' in images))
  assert.equal(images.assets[0].type, 'image')
  assert.equal(needsGalleryHydration(note([still])), false)
  const noTrack = douyinResult({ ...note([live]), video: { playAddr: [track] }, music: {} })
  assert.ok(!('douyinMusicUrls' in noTrack))
  assert.deepEqual(noTrack.assets[0].urls, [clip])
})

test('an unrecognized marker is not silently erased by the other still marker', () => {
  const result = douyinResult(
    note([
      { ...still, clipType: 77 },
      { ...still, clipType: 2, livePhotoType: 'invalid' },
      { ...still, clipType: '5' },
    ]),
  )
  assert.deepEqual(
    result.assets.map((asset) => asset.motionStatus),
    ['unknown', 'unknown', 'missing'],
  )
  assert.ok(result.assets.every((asset) => asset.type === 'image' && asset.issue))
})

test('only a matching hydrated live gallery receives its mobile or desktop soundtrack', async (t) => {
  for (const fromMobile of [true, false]) {
    const preview = { ...note([{ url_list: [photo] }]), music: fromMobile ? music : undefined }
    const detail = { ...note([live]), music: fromMobile ? undefined : music }
    const resolver = new PlatformResolver({
      requestText: async (url) =>
        url.includes('live.douyin') ? { headers: {} } : { text: script(preview) },
      browserResolve: async () => detail,
    })
    t.after(() => resolver.close())
    const input = 'https://www.douyin.com/note/' + id
    const early = await resolver.resolve(input, { deferGallery: true })
    assert.ok(!('douyinMusicUrls' in early))
    const result = await resolver.resolve(input)
    assert.equal(result.assets[0].type, 'livePhoto')
    assert.deepEqual(result.douyinMusicUrls, [track])
  }
})
