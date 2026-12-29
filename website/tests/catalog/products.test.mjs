import assert from 'node:assert/strict'
import test from 'node:test'
import { matchTool, products, productFor, shortcuts } from '../../src/shared/data/products.ts'

test('all existing public paths and poses survive a product registry change', () => {
  assert.deepEqual(
    shortcuts.map(({ label, href, pose }) => [label, href, pose]),
    [
      ['下载助手', '/tools/downloader', 0],
      ['口播助手', '/tools/teleprompter', 1],
      ['健身助手', '/tools/fitness', 4],
      ['录包机', '/works/caibo-recorder', 2],
    ],
  )
  assert.equal(new Set(products.map((p) => p.slug)).size, products.length)
  assert.equal(productFor('browser-plugins').pose, 3)
  assert.equal(
    shortcuts.some((p) => p.slug === 'browser-plugins'),
    false,
  )
})

test('routes resolve exactly, including the trailing slash and paths outside tools', () => {
  for (const product of products) {
    assert.equal(productFor(product.slug), product)
    if (!product.appPath) continue
    assert.equal(matchTool(product.appPath), product)
    assert.equal(matchTool(product.appPath + '/'), product)
    assert.equal(matchTool(product.appPath + '/extra'), undefined)
  }
  for (const path of [
    '/',
    '/about',
    '/tools/',
    '/tools/unknown',
    '/works/fitness',
    '/tools/fitness//',
  ])
    assert.equal(matchTool(path), undefined)
})
