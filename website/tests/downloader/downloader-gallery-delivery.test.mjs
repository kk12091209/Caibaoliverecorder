import assert from 'node:assert/strict'
import test from 'node:test'
import {
  galleryActionLabel,
  galleryDelivery,
  gallerySummary,
  jobDelivery,
  livePhotoHint,
  motionAudioSummary,
  usesLivePhotoGuide,
} from '../../src/features/downloader/lib/media-downloader.ts'

const gallery = [
  { index: 1, type: 'livePhoto' },
  { index: 2, type: 'image' },
  { index: 3, type: 'livePhoto' },
]

test('Bilibili live images use the guided formats and describe only their original audio', () => {
  assert.equal(usesLivePhotoGuide('bilibili'), true)
  assert.equal(usesLivePhotoGuide('douyin'), true)
  assert.equal(usesLivePhotoGuide('xiaohongshu'), false)
  assert.match(livePhotoHint('bilibili', 'photo'), /B 站图文中的原图/)
  for (const mode of ['video', 'both']) {
    for (const music of [true, false]) {
      const hint = livePhotoHint('bilibili', mode, music)
      assert.match(hint, /原声/)
      assert.doesNotMatch(hint, /抖音|配乐/)
      assert.equal(hint.includes('分开保存'), mode === 'both')
    }
  }
  assert.match(livePhotoHint('douyin', 'video', true), /尝试加入这条作品的配乐/)
  assert.match(livePhotoHint('douyin', 'video', false), /未取得作品配乐/)
  assert.equal(
    motionAudioSummary([{ index: 4, role: 'motion', hasAudio: false }]),
    '动态片段无音轨',
  )
})

test('Bilibili mixed post and single previews use the selected format without requesting video parts', () => {
  const media = { platform: 'bilibili', kind: 'images' }
  const assets = [1, 2, 3, 4].map((index) => ({
    index,
    type: index === 4 ? 'livePhoto' : 'image',
  }))
  assert.equal(gallerySummary(assets), '共 4 项 · 1 张实况 · 3 张图片')
  for (const [mode, label] of [
    ['pvt', '保存文件（ZIP）'],
    ['pair', '下载配对 ZIP'],
    ['both', '打包下载'],
    ['video', '下载 MP4'],
    ['photo', '下载照片'],
  ]) {
    const settings = { liveMode: mode }
    const single = galleryDelivery(settings, [assets[3]], new Set([4]), 'file')
    assert.equal(galleryActionLabel(single, 1, true), label)
    const mixed = galleryDelivery(settings, assets, new Set([1, 4]), 'album')
    const zip = mode === 'pvt' || mode === 'pair'
    assert.equal(mixed.liveMode, mode)
    assert.equal(galleryActionLabel(mixed, 2), zip ? label : '保存到相册')
    const intent = mixed.mode === 'album' ? 'album' : 'download'
    assert.equal(jobDelivery(media, 2, intent), zip ? 'stream' : 'album')
    const still = galleryDelivery(settings, assets, new Set([1, 3]), 'album')
    assert.equal(galleryActionLabel(still, 2), '保存到相册')
    assert.equal(still.liveMode, 'video')
  }
  assert.equal(jobDelivery(media, 1, 'motion'), 'preview')
  assert.equal(jobDelivery({ ...media, kind: 'video' }, 2, 'download'), 'parts')
})

test('iPhone Live Photo export uses a file just for the selection containing motion', () => {
  const settings = Object.freeze({ liveMode: 'pvt', imageFormat: 'original', acceptStill: false })
  for (const selected of [[1], [1, 2], [1, 3]]) {
    assert.deepEqual(galleryDelivery(settings, gallery, new Set(selected), 'album'), {
      mode: 'file',
      liveMode: 'pvt',
    })
  }
  for (const selected of [[], [2]]) {
    assert.deepEqual(galleryDelivery(settings, gallery, new Set(selected), 'album'), {
      mode: 'album',
      liveMode: 'video',
    })
  }
})

test('the open image alone decides the preview download and regular modes keep their destination', () => {
  for (const mode of ['album', 'file']) {
    for (const liveMode of ['both', 'photo', 'video']) {
      assert.deepEqual(galleryDelivery({ liveMode }, gallery, new Set([1]), mode), {
        mode,
        liveMode,
      })
    }
    assert.deepEqual(galleryDelivery({ liveMode: 'pvt' }, [gallery[1]], new Set([2]), mode), {
      mode,
      liveMode: 'video',
    })
    assert.deepEqual(galleryDelivery({ liveMode: 'pvt' }, [gallery[2]], new Set([3]), mode), {
      mode: 'file',
      liveMode: 'pvt',
    })
  }
})

test('labels describe the actual selection and never promise album delivery for a Live Photo ZIP', () => {
  for (const target of ['album', 'file']) {
    const settings = { liveMode: 'pvt' }
    for (const chosen of [[1], [1, 2], [1, 3]]) {
      const delivery = galleryDelivery(settings, gallery, new Set(chosen), target)
      assert.equal(galleryActionLabel(delivery, chosen.length), '保存文件（ZIP）')
      assert.equal(galleryActionLabel(delivery, 1, true), '保存文件（ZIP）')
    }
    const still = galleryDelivery(settings, gallery, new Set([2]), target)
    assert.equal(galleryActionLabel(still, 1), target === 'album' ? '保存到相册' : '下载所选')
  }
})

test('classification summary distinguishes unresolved items from ordinary photos', () => {
  assert.equal(gallerySummary(gallery), '共 3 项 · 2 张实况 · 1 张图片')
  assert.equal(gallerySummary([gallery[1]]), '1 张图片')
  assert.equal(
    gallerySummary([
      ...gallery,
      { type: 'image', motionStatus: 'missing' },
      { type: 'image', motionStatus: 'unknown' },
      { type: 'image', motionStatus: 'missing', unavailable: true },
    ]),
    '共 6 项 · 2 张实况 · 1 张图片 · 2 项动态待确认 · 1 项暂不可用',
  )
})

test('audio notices distinguish music, original sound, silent AAC and music failures', () => {
  const clips = ['music', 'original', 'silent', 'unavailable'].map((douyinAudio, i) => ({
    douyinAudio,
    index: i + 1,
    role: 'motion',
    hasAudio: true,
  }))
  assert.equal(motionAudioSummary([clips[0]]), '已加入作品配乐')
  assert.match(motionAudioSummary([clips[2]]), /无声/)
  const mixed = motionAudioSummary([{ index: 1, role: 'photo' }, ...clips])
  assert.match(mixed, /第 2 项已保留片段原声/)
  assert.match(mixed, /第 3 项片段无声/)
  assert.match(mixed, /第 4 项配乐处理失败/)
  assert.doesNotMatch(mixed, /含音轨/)
})
