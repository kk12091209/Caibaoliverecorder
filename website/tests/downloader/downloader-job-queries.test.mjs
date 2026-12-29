import test from 'node:test'
import assert from 'node:assert/strict'
import { DownloadJobs } from '../../server/downloader/jobs/manager.mjs'

test('job queries preserve owner scope, activity and expiry without refreshing reads', async (t) => {
  let now = 1000
  const next = Promise.withResolvers()
  const jobs = new DownloadJobs(
    {},
    {
      keepMs: 100,
      now: () => now,
      images: {
        async download() {
          await next.promise
          return { data: Buffer.from('fixture'), extension: 'jpg', type: 'image/jpeg' }
        },
      },
    },
  )
  t.after(async () => {
    next.resolve()
    await jobs.close()
  })
  const owner = 'fixture-owner'
  const result = {
    platform: 'douyin',
    kind: 'images',
    title: '测试',
    assets: [{ index: 1, type: 'image', urls: [] }],
  }
  const { id } = jobs.create({ owner, result }, [1])
  const job = jobs.forOwner(id, owner)
  assert.equal(jobs.forOwner(id, 'another-owner'), undefined)
  assert.equal(jobs.has(id), true)
  assert.equal(jobs.isActive(id), true)
  assert.equal(jobs.retainsOwner(owner), true)
  assert.equal(jobs.retainsOwner('another-owner'), false)
  next.resolve()
  await jobs.idle()
  assert.equal(job.status, 'done')
  assert.equal(jobs.isActive(id), false)
  assert.equal(jobs.retainsOwner(owner), false)
  const release = jobs.retain(job)
  assert.equal(jobs.retainsOwner(owner), true)
  now += 200
  await jobs.prune()
  assert.equal(jobs.forOwner(id, owner), job)
  release()
  assert.equal(jobs.retainsOwner(owner), false)
  now += 200
  assert.equal(jobs.forOwner(id, owner), job)
  await jobs.prune()
  assert.equal(jobs.has(id), false)
  assert.equal(jobs.forOwner(id, owner), undefined)
  assert.equal(jobs.isActive(id), false)
})
