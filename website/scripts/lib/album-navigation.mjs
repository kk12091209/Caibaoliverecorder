import assert from 'node:assert/strict'

// Close a preview, then open a save dialog before the browser finishes moving
// out of the preview's history entry. Hold just that POP, never a native Back.
export async function checkAlbumBack(p, base) {
  const sample = 'https://v.douyin.com/LOCAL-ONLY/'
  const thumbnail =
    'data:image/svg+xml,' +
    encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="50" height="50"/>')
  const id = 'a'.repeat(36)
  const result = {
    platform: 'douyin',
    kind: 'images',
    id: 'local',
    sessionId: id,
    title: '本地图片',
    author: 'local',
    url: sample,
    assets: [1, 2].map((index) => ({
      index,
      type: 'image',
      title: '图' + index,
      width: 50,
      height: 50,
      thumbnail,
      preview: thumbnail,
    })),
  }
  const job = {
    id: 'b'.repeat(36),
    status: 'done',
    phase: 'done',
    count: 1,
    current: 1,
    bytes: 1,
    total: 1,
    files: [
      {
        id: 'c'.repeat(36),
        index: 1,
        type: 'image/png',
        name: 'example.png',
        bytes: 1,
        url: thumbnail,
      },
    ],
  }
  await p.route(base + '/api/downloader/resolve', (route) => route.fulfill({ json: result }))
  let post
  await p.route(base + '/api/downloader/jobs', async (route) => {
    post = route.request().postDataJSON()
    await p.waitForFunction(() => !!window.finishPreviewPop)
    await route.fulfill({ status: 201, json: job })
  })
  const depth = (n) =>
    p.waitForFunction((value) => history.state?.usr?.__cbBack?.depth === value, n)
  await p.goto(base + '/tools/downloader')
  await p.locator('#media-link').fill(sample)
  await p.locator('[data-explain="preview"]').tap()
  await depth(1)
  await p.locator('.md-thumbnail').first().tap()
  await depth(2)
  await p.evaluate(() => {
    const original = history.go.bind(history)
    history.go = (delta) => {
      history.go = original
      window.finishPreviewPop = () => original(delta)
    }
  })
  await p.locator('.md-lightbox-foot .md-primary').tap()
  const dialog = p.locator('.md-album-dialog[open]')
  await dialog.waitFor()
  assert.equal(post.delivery, 'album')
  assert.deepEqual(post.indices, [1])
  await p.evaluate(
    () =>
      new Promise((resolve) => {
        addEventListener('popstate', () => resolve(true), { once: true })
        window.finishPreviewPop()
      }),
  )
  await p.waitForFunction(
    () =>
      !document.querySelector('.md-album-dialog[open]') ||
      history.state?.usr?.__cbBack?.depth === 2,
  )
  assert.equal(
    await dialog.isVisible(),
    true,
    'Preview history must not close the new album dialog',
  )
  await depth(2)
  await p.evaluate(() => history.back())
  await depth(1)
  await dialog.waitFor({ state: 'hidden' })
  assert.equal(await p.locator('.md-result').isVisible(), true)
  console.log('PASS fast album transition keeps the save dialog and Back returns to the gallery')
}
