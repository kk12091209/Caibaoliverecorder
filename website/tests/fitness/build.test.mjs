import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import {
  buildSite,
  digest,
  publicBase,
  sourceForSite,
  statsModule,
} from '../../scripts/lib/fitness-build.mjs'
import { fitnessStats } from '../../src/shared/data/fitness-stats.generated.ts'

const source = sourceForSite()

test('the website consumes validated sources independently of offline HTML', async () => {
  const { html, files, urls, stats } = await buildSite(source)
  assert.deepEqual(source.stats, fitnessStats)
  assert.equal(stats, statsModule(fitnessStats))
  assert.equal(Object.keys(urls).length, fitnessStats.machines)
  assert.equal(files.size, fitnessStats.machines * 2 + 2)
  assert.ok(!html.includes('<!--SCRIPT-->') && !html.includes('<!--STYLE-->'))
  assert.match(html, /id="training" data-back-surface/)
  assert.match(html, /id="photoZoom" data-back-surface/)
  assert.ok(!html.includes('data:image/'))
  const js = [...files].find(([path]) => path.endsWith('/viewer.js'))[1].toString()
  assert.ok(!js.includes('data:image/'))
  for (const [name, bytes] of files) {
    assert.ok(name.includes(digest(bytes)))
    if (name.endsWith('.webp')) assert.ok(js.includes(publicBase + name))
    else assert.ok(html.includes(publicBase + name))
  }
  for (const [id, images] of Object.entries(urls)) {
    for (const size of ['small', 'full']) {
      const path = images[size].slice(publicBase.length)
      const src = new URL('../../../fitness/src/' + source.pictures[id][size], import.meta.url)
      assert.ok(files.get(path).equals(await readFile(src)), id + '/' + size)
    }
  }
})

test('a viewer code change keeps image URLs and theme bytes stable', async () => {
  const original = await buildSite(source)
  const changed = await buildSite({
    ...source,
    program: source.program + '\nwindow.__testBuild = true',
  })
  assert.deepEqual(changed.urls, original.urls)
  const missing = [...original.files.keys()].filter((name) => !changed.files.has(name))
  assert.equal(missing.length, 1)
  assert.ok(missing[0].endsWith('/viewer.js'))
})

test('reject missing and duplicate template slots', async () => {
  await assert.rejects(buildSite({ ...source, template: '<!--SCRIPT-->' }), /slot STYLE/)
  await assert.rejects(
    buildSite({ ...source, template: source.template + '<!--SCRIPT-->' }),
    /slot SCRIPT/,
  )
})

test('Notion tables cover each action, machine and valid pair exactly once', async () => {
  const catalog = JSON.parse(
    await readFile(new URL('../../../fitness/src/catalog.json', import.meta.url), 'utf8'),
  )
  const links = (name) => {
    const csv = source.linkTables[name + '.csv']
    assert.ok(csv.startsWith('\ufeff'))
    const urls = csv.match(/https:\/\/caibao\.media\/tools\/fitness#[a-zA-Z0-9_=&-]+/g)
    assert.equal(urls.length, csv.trimEnd().split('\r\n').length - 1)
    return urls.map((url) => new URL(url).hash).sort()
  }
  assert.deepEqual(
    links('actions'),
    Object.keys(catalog.primary)
      .map((key) => '#action=' + key)
      .sort(),
  )
  assert.deepEqual(
    links('equipment'),
    Object.keys(catalog.machines)
      .map((id) => '#gear=' + id)
      .sort(),
  )
  assert.deepEqual(
    links('pairs'),
    Object.entries(catalog.machines)
      .flatMap(([id, m]) => m.keys.map((key) => '#action=' + key + '&gear=' + id))
      .sort(),
  )
})
