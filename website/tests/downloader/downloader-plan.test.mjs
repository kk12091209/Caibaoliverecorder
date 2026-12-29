import assert from 'node:assert/strict'
import test from 'node:test'
import { galleryDefaults, planDownload } from '../../src/features/downloader/lib/download-plan.ts'

const gallery = {
  sessionId: 'gallery',
  platform: 'douyin',
  kind: 'images',
  assets: [
    { index: 1, type: 'image' },
    { index: 2, type: 'livePhoto' },
  ],
}
const settings = { liveMode: 'pvt', imageFormat: 'original', acceptStill: false }

test('parts preserve request order but share one cache key regardless of selection order', () => {
  const media = {
    sessionId: 'video',
    platform: 'bilibili',
    kind: 'video',
    assets: [
      { index: 2, type: 'video' },
      { index: 10, type: 'video' },
    ],
  }
  const plan = planDownload(media, Object.freeze([10, 2]), galleryDefaults, 'file')
  assert.equal(plan.key, 'video:2,10:file')
  assert.equal(plan.key, planDownload(media, [2, 10], galleryDefaults, 'file').key)
  assert.deepEqual(plan.request, { sessionId: 'video', indices: [10, 2], delivery: 'parts' })
  const single = planDownload(media, [2], galleryDefaults, 'file')
  assert.equal(single.key, 'video:2:file')
  assert.equal(single.request.delivery, 'stream')
})

test('a live ZIP and a still saved to the album keep separate file and album options', () => {
  const archive = planDownload(gallery, [2, 1], settings, 'album')
  assert.equal(archive.intent, 'download')
  assert.equal(archive.liveZip, true)
  assert.equal(archive.key, 'gallery:1,2:file:pvt:original:false')
  assert.deepEqual(archive.request, {
    sessionId: 'gallery',
    indices: [2, 1],
    ...settings,
    delivery: 'stream',
    allowPartial: true,
  })
  const still = planDownload(gallery, [1], settings, 'album')
  assert.equal(still.intent, 'album')
  assert.equal(still.request.delivery, 'album')
  assert.equal(still.liveZip, false)
  assert.equal(still.key, 'gallery:1:album:video:original:false')
  const xhs = planDownload({ ...gallery, platform: 'xiaohongshu' }, [2], settings, 'file')
  assert.equal(xhs.route, 'xhs')
  assert.equal(xhs.liveZip, false)
})

test('motion preview only accepts one live photo and reuses the video cache entry', () => {
  const preview = planDownload(gallery, [2], settings, 'album', 'motion')
  assert.deepEqual(preview.request, {
    sessionId: 'gallery',
    indices: [2],
    ...galleryDefaults,
    delivery: 'preview',
  })
  assert.equal(preview.motion.index, 2)
  assert.equal(preview.key, 'gallery:2:motion')
  assert.equal(preview.key, planDownload(gallery, [2], galleryDefaults, 'file').key)
  assert.notEqual(preview.key, planDownload(gallery, [2], settings, 'file').key)
  for (const indices of [[], [1], [1, 2], [3]]) {
    assert.equal(planDownload(gallery, indices, settings, 'file', 'motion'), undefined)
  }
})

test('changing the image format or still-photo consent never reuses the original ZIP', () => {
  const keys = [
    settings,
    { ...settings, imageFormat: 'gif' },
    { ...settings, acceptStill: true },
  ].map((options) => planDownload(gallery, [1, 2], options, 'file').key)
  assert.equal(new Set(keys).size, 3)
})
