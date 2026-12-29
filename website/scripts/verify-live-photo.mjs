// Offline acceptance through the same producer and ZIP consumed by the website.
// No requests to a media platform or access to a personal photo library.
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import assert from 'node:assert/strict'
import { unzipSync } from 'fflate'
import { DownloadJobs } from '../server/downloader/jobs/manager.mjs'
import { mediaTool } from '../server/downloader/media/tools.mjs'

const run = promisify(execFile)
const directory = await mkdtemp(join(tmpdir(), 'caibao-photo-check-'))

async function fixture() {
  const video = join(directory, 'input.mp4')
  const photo = join(directory, 'cover.jpg')
  const ffmpeg = await mediaTool('ffmpeg')
  await run(ffmpeg, [
    '-v',
    'error',
    '-f',
    'lavfi',
    '-i',
    'testsrc2=size=720x960:rate=30:duration=2.4',
    '-f',
    'lavfi',
    '-i',
    'sine=frequency=440:duration=2.4',
    '-c:v',
    'libx264',
    '-threads',
    '2',
    '-pix_fmt',
    'yuv420p',
    '-c:a',
    'aac',
    '-movflags',
    '+faststart',
    video,
  ])
  await run(ffmpeg, [
    '-v',
    'error',
    '-ss',
    '1.2',
    '-i',
    video,
    '-frames:v',
    '1',
    '-vf',
    'scale=1080:1440',
    photo,
  ])
  const movie = await readFile(video)
  const data = await readFile(photo)
  const jobs = new DownloadJobs(
    {},
    {
      tempDir: directory,
      images: {
        async download(_urls, { onProgress }) {
          onProgress(data.length, data.length)
          return { data, type: 'image/jpeg', extension: 'jpg', width: 1080, height: 1440 }
        },
      },
      async saveMedia(_urls, path, { onProgress, signal }) {
        await writeFile(path, movie, { signal })
        onProgress(movie.length, movie.length)
      },
    },
  )
  try {
    const session = {
      owner: 'local-test',
      result: {
        kind: 'images',
        platform: 'douyin',
        title: '配对测试',
        assets: [1, 2].map((index) => ({
          index,
          type: 'livePhoto',
          urls: ['video'],
          photoUrls: ['cover'],
        })),
      },
    }
    const job = jobs.jobs.get(jobs.create(session, [1, 2], 'stream', { liveMode: 'pair' }).id)
    await job.finished
    assert.equal(job.status, 'done', job.error)
    const zip = unzipSync(await readFile(job.archive.path))
    assert.equal(Object.keys(zip).length, 4)
    for (const index of [1, 2]) {
      const stem = '配对测试_00' + index + '_实况'
      for (const ext of ['jpg', 'mov']) {
        const content = zip[stem + '.' + ext]
        assert.ok(content?.length)
        await writeFile(join(directory, index + '.' + ext), content)
      }
    }
    // Exercise the single-item download path. Keep the exact original archive
    // for Files, and use its two resources as the simulator probe's input.
    const single = jobs.jobs.get(jobs.create(session, [1], 'stream', { liveMode: 'pvt' }).id)
    await single.finished
    assert.equal(single.status, 'done', single.error)
    const stem = '配对测试_001_实况'
    const folder = stem + '.pvt/'
    assert.equal(single.archive.name, stem + '.zip')
    assert.equal(single.attachment.name, single.archive.name)
    const archive = await readFile(single.archive.path)
    const entries = unzipSync(archive)
    assert.deepEqual(
      Object.keys(entries).sort(),
      [
        folder + stem + '.jpg',
        folder + stem + '.mov',
        folder + 'metadata.plist',
        '保存说明.jpg',
      ].sort(),
    )
    assert.deepEqual(
      Buffer.from(entries['保存说明.jpg']),
      await readFile(new URL('../server/downloader/media/live-photo-guide.jpg', import.meta.url)),
    )
    const plist = Buffer.from(entries[folder + 'metadata.plist']).toString('utf8')
    assert.match(plist, /^<\?xml version="1\.0" encoding="UTF-8"\?>/)
    assert.match(
      plist.replace(/>\s+</g, '><').trim(),
      /<plist version="1\.0"><dict><key>PFVideoComplementMetadataVersionKey<\/key><string>1<\/string><\/dict><\/plist>$/,
    )
    assert.equal(single.files.length, 2)
    for (const ext of ['jpg', 'mov']) {
      const name = stem + '.' + ext
      const file = single.files.find((item) => item.name === name)
      assert.ok(file?.pvt && file.paired)
      const content = Buffer.from(entries[folder + name])
      assert.ok(content.length)
      assert.deepEqual(content, await readFile(file.path))
      await writeFile(join(directory, 'Live.' + ext), content)
    }
    await writeFile(join(directory, 'Live.zip'), archive)
    console.log('PVT ZIP verified', single.archive.name)
  } finally {
    await jobs.close()
  }
}

try {
  await fixture()
  if (process.platform === 'darwin') {
    const binary = join(directory, 'verify')
    await run(
      'xcrun',
      [
        'swiftc',
        '-module-cache-path',
        join(directory, 'swift-cache'),
        '-parse-as-library',
        fileURLToPath(new URL('./verify-live-photo.swift', import.meta.url)),
        '-o',
        binary,
      ],
      { timeout: 120000 },
    )
    const verify = (i, j) =>
      run(binary, [join(directory, i + '.jpg'), join(directory, j + '.mov')], { timeout: 30000 })
    for (const i of [1, 2, 'Live']) console.log((await verify(i, i)).stdout.trim())
    await assert.rejects(
      verify(1, 2),
      (error) => error.code === 1 && error.stdout.includes('identifiers do not match'),
    )
    console.log('Mismatched identifiers rejected')
  } else console.log('ZIP verified. PhotoKit checks require macOS.')
  if (process.argv[2]) {
    // Never overwrite an existing folder. The probe and Files use the same pair.
    await mkdir(process.argv[2])
    for (const name of ['Live.jpg', 'Live.mov', 'Live.zip'])
      await writeFile(join(process.argv[2], name), await readFile(join(directory, name)), {
        flag: 'wx',
      })
  }
} finally {
  await rm(directory, { recursive: true, force: true })
}
