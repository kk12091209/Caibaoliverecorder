// Run after npm run build with: node scripts/smoke-studio.mjs
// Only loopback assets and the local build are used. No external accounts or media.
import { chromium } from 'playwright-core'
import { preview } from 'vite'
import { checkAlbumBack } from './lib/album-navigation.mjs'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import path from 'node:path'

const supplied = process.env.STUDIO_LOCAL_URL
if (supplied && !['127.0.0.1', 'localhost'].includes(new URL(supplied).hostname))
  throw new Error('Use loopback for this test')
const host = supplied
  ? null
  : await preview({ preview: { host: '127.0.0.1', port: 0, open: false } })
const base = supplied
  ? new URL(supplied).origin
  : 'http://127.0.0.1:' + host.httpServer.address().port
const binary =
  process.env.DOWNLOADER_CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
const issues = [],
  outgoing = [],
  gallery = []
let browser
const evidence = process.env.STUDIO_SHOTS
const homeLinks = [
  '/tools/downloader',
  '/tools/teleprompter',
  '/tools/fitness',
  '/works/caibo-recorder',
]
const quickWorks = [
  '/works/media-downloader',
  '/works/teleprompter',
  '/works/fitness',
  '/works/caibo-recorder',
]
function linkPaths(links) {
  return links.evaluateAll((nodes) => nodes.map((node) => node.getAttribute('href')))
}
async function page(options = {}) {
  const p = await browser.newPage({ viewport: { width: 1280, height: 800 }, ...options })
  p.setDefaultTimeout(8500)
  let initialized = false
  await p.route('**/*', (route) => {
    const url = new URL(route.request().url())
    if (url.origin === base) {
      // The downloader bootstraps once per document, including viewport reloads.
      if (route.request().isNavigationRequest()) initialized = false
      if (
        url.pathname === '/api/downloader/config' &&
        route.request().method() === 'GET' &&
        !initialized
      ) {
        initialized = true
        return route.fulfill({ json: { token: 'local-studio-test' } })
      }
      if (url.pathname.startsWith('/api/')) {
        outgoing.push(url.pathname)
        return route.abort()
      }
      return route.continue()
    }
    if (['fonts.googleapis.com', 'fonts.gstatic.com'].includes(url.hostname))
      return route.fulfill({ contentType: 'text/css', body: '' })
    outgoing.push(url.origin)
    return route.abort()
  })
  await p.addInitScript(() => {
    window.studioChecks = []
    for (const [target, method] of [
      [navigator.mediaDevices, 'getUserMedia'],
      [navigator.mediaDevices, 'getDisplayMedia'],
      [navigator.clipboard, 'readText'],
      [navigator.clipboard, 'writeText'],
    ]) {
      if (!target) continue
      Object.defineProperty(target, method, {
        value: () => {
          window.studioChecks.push(method)
          return Promise.reject(new Error('not permitted in hover test'))
        },
      })
    }
  })
  p.on('pageerror', (ex) => issues.push(ex.message))
  p.on('console', (msg) => {
    if (msg.type() === 'error') issues.push(msg.text().slice(0, 120))
  })
  p.on('download', (d) => gallery.push(d.suggestedFilename()))
  p.on('popup', () => issues.push('Unexpected new tab'))
  return p
}
async function shot(p, name) {
  if (evidence) await p.screenshot({ path: path.join(evidence, name + '.png') })
}
async function visit(p, part) {
  await p.goto(base + part, { waitUntil: 'domcontentloaded' })
  await p.locator('.studio-buddy.ready,.mascot.ready').first().waitFor()
  await p.evaluate(() => document.fonts.ready)
  await checkSiteLinks(p)
}
async function checkSiteLinks(p) {
  const footer = p.locator('footer.footer')
  assert.equal(await footer.count(), 1)
  const links = await footer
    .locator('a')
    .evaluateAll((nodes) =>
      nodes.map((n) => [n.textContent.trim(), n.getAttribute('href'), n.target]),
    )
  assert.deepEqual(links, [
    ['© 菜包宇宙', '/', ''],
    ['糊涂小菜包', '/about', ''],
    ['藤椒麦旋风', 'https://space.bilibili.com/3546729402076115', '_blank'],
    ['GitHub', 'https://github.com/kk12091209', '_blank'],
  ])
  assert.equal(
    await p
      .locator(
        'header a[href*="github.com"], header a[href="/works/browser-plugins"], #mobile-nav a[href="/works/browser-plugins"], .finder a[href="/works/browser-plugins"]',
      )
      .count(),
    0,
  )
  assert.ok(
    await footer.locator('a').evaluateAll((nodes) =>
      nodes.every((n) => {
        const r = n.getBoundingClientRect()
        return r.left >= 0 && r.right <= innerWidth + 1 && r.height >= 43
      }),
    ),
    'Footer links should fit the viewport and have comfortable tap targets',
  )
}
async function clean(p) {
  assert.deepEqual(await p.evaluate(() => window.studioChecks), [])
  assert.deepEqual(outgoing, [])
  assert.deepEqual(issues, [])
  assert.deepEqual(gallery, [])
}
async function light(p, selector) {
  const area = p.locator(selector).first()
  await area.hover({ position: { x: 15, y: 13 } })
  await p
    .locator(selector + '[data-lit]')
    .first()
    .waitFor()
  const first = await area.evaluate((n) => n.style.getPropertyValue('--light-x'))
  await area.hover({ position: { x: 76, y: 13 } })
  await p.waitForFunction(
    ([selector, value]) =>
      document.querySelector(selector).style.getPropertyValue('--light-x') !== value,
    [selector, first],
  )
}
async function aboutStory() {
  const p = await page()
  await visit(p, '/')
  await p.locator('.home-wide a[href="/about"]').click()
  await p.locator('.diary .studio-buddy.ready').waitFor()
  assert.equal(new URL(p.url()).pathname, '/about')
  assert.equal(await p.locator('h1').innerText(), '瞌睡小菜包')
  assert.equal(await p.locator('.work-index-row,.diary a[href^="http"]').count(), 0)
  await checkSiteLinks(p)
  const mood = (name) => p.locator('.diary-cover[data-mood="' + name + '"]').waitFor()
  for (const key of ['tuft', 'stars', 'lens', 'age']) {
    await p.locator(key === 'age' ? '.diary-age' : '.hit-' + key).hover()
    await mood(key)
  }
  await p.locator('.diary-nap').hover()
  await mood('yawn')
  await mood('sleep')
  await shot(p, 'about-sleep')
  await p.mouse.move(64, 165)
  await mood('stir')
  await p.mouse.move(868, 495, { steps: 9 })
  await mood('wake')
  await p.locator('.diary-read').press('Enter')
  await p.waitForURL('**/about#story')
  await p.waitForFunction(() => document.querySelector('#story').getBoundingClientRect().top < 85)
  const card = p.locator('.diary-board')
  await card.hover()
  assert.equal(await card.getAttribute('aria-pressed'), 'false')
  await card.press('Space')
  assert.equal(await card.getAttribute('aria-pressed'), 'true')
  assert.deepEqual(
    await p.locator('.diary-copy a').evaluateAll((links) => links.map((link) => link.pathname)),
    ['/works/media-downloader', '/works/teleprompter', '/works/caibo-recorder'],
  )
  const last = p.locator('.diary-photo')
  const letter = p.locator('#diary-letter')
  await last.hover()
  assert.equal(await letter.isVisible(), false)
  await last.press('Enter')
  await letter.waitFor()
  await last.press('Space')
  await letter.waitFor({ state: 'hidden' })
  await p.locator('.nav-links a[href="/works"]').click()
  await p.locator('.work-index-row').first().waitFor()
  assert.equal(await p.locator('.shelf h1').innerText(), '全部产品')
  assert.equal(await p.locator('.diary').count(), 0)
  await clean(p)
  await p.close()

  const m = await page({
    hasTouch: true,
    isMobile: true,
    viewport: { width: 390, height: 844 },
    reducedMotion: 'reduce',
  })
  await visit(m, '/')
  await m.locator('.home-smallnav').tap()
  await m.locator('#shortnav a[href="/about"]').tap()
  await m.locator('.diary .studio-buddy.ready').waitFor()
  await shot(m, 'about-mobile')
  await m.locator('.hit-stars').tap()
  await m.locator('[data-mood=stars]').waitFor()
  await m.locator('.diary-nap').tap()
  await m.locator('.hit-wake').tap()
  await m.locator('[data-mood=wake]').waitFor()
  await m.locator('.diary-board').tap()
  await m.locator('.diary-board[aria-pressed="true"]').waitFor()
  await m.locator('.diary-photo').tap()
  await m.locator('#diary-letter').waitFor()
  assert.equal(
    await m
      .locator('.diary')
      .evaluate(
        (n) => n.getAnimations({ subtree: true }).filter((a) => a.playState === 'running').length,
      ),
    0,
  )
  await m.locator('.diary-photo').tap()
  await m.locator('#diary-letter').waitFor({ state: 'hidden' })
  await m.locator('.menu-button').tap()
  await checkSiteLinks(m)
  assert.deepEqual(await linkPaths(m.locator('#mobile-nav a[href^="/works/"]')), quickWorks)
  await m.locator('#mobile-nav a[href="/works"]').tap()
  await m.locator('.shelf-list').waitFor()
  const products = m.locator('.work-index-row')
  assert.deepEqual(await linkPaths(products), [...quickWorks, '/works/browser-plugins'])
  await products.last().tap()
  await m.locator('.plugin-page').waitFor()
  await m.locator('.footer a[href="/about"]').tap()
  await m.locator('.diary').waitFor()
  await clean(m)
  await m.close()
  console.log(
    'PASS separate story, portrait gestures, sleep/wake, keyboard and touch flips, quiet motion, product navigation',
  )
}
async function checkWideCover(p) {
  const original = p.viewportSize()
  for (const [width, height] of [
    [1440, 900],
    [1814, 906],
    [1920, 1080],
    [2560, 1080],
  ]) {
    await p.setViewportSize({ width, height })
    await p.mouse.move(30, 25)
    await p.waitForFunction(() => document.querySelector('.studio')?.dataset.expression === 'watch')
    const frame = await p.locator('.mascot.ready canvas').evaluate((canvas) => {
      const rect = canvas.getBoundingClientRect()
      const stage = canvas.closest('.studio').getBoundingClientRect()
      // Check both the canvas scaling and the actual camera pose, since the
      // artwork can be distorted independently of the canvas element.
      const { width: w, height: h } = canvas
      const data = canvas.getContext('2d').getImageData(0, 0, w, h).data
      let left = w,
        right = 0,
        top = h,
        bottom = 0
      for (let y = 0; y < h; y += 3) {
        for (let x = 0; x < w; x += 3) {
          if (data[(y * w + x) * 4 + 3] < 160) continue
          left = Math.min(left, x)
          right = Math.max(right, x)
          top = Math.min(top, y)
          bottom = Math.max(bottom, y)
        }
      }
      return {
        scale: ((rect.width / rect.height) * 940) / 936,
        paper: stage.width / stage.height,
        pose: ((right - left) * rect.width) / w / (((bottom - top) * rect.height) / h),
        center: stage.x + stage.width / 2,
        width: document.documentElement.clientWidth,
        overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      }
    })
    assert.ok(
      Math.abs(frame.scale - 1) < 0.003 && Math.abs(frame.pose - 1.03) < 0.05,
      'Cover proportions at ' + width,
    )
    assert.ok(
      frame.paper <= 1.601 && Math.abs(frame.center - frame.width / 2) < 1,
      'Centered paper at ' + width,
    )
    assert.equal(frame.overflow, 0)
  }
  await p.setViewportSize(original)
  console.log('PASS wide cover and character aspect ratios after resizing')
}
async function previewOnTouch(p, index) {
  const pose = [0, 1, 4, 2][index]
  const link = p.locator('.home-tool').nth(index)
  const historyBefore = await p.evaluate(() => history.state.idx)
  await link.tap()
  await p.evaluate(
    () =>
      new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))),
  )
  assert.equal(p.url(), base + '/', 'First tap should preview ' + homeLinks[index])
  assert.equal(await p.evaluate(() => history.state.idx), historyBefore)
  await p.locator(`.studio[data-active="${pose}"][data-pose="${pose}"]`).waitFor()
}

async function checkTouchEntries(p) {
  await visit(p, '/')
  const links = p.locator('.home-tool')
  // The recorder starts highlighted. Neither this nor a restored pose is a tap.
  assert.equal(await p.locator('.studio').getAttribute('data-active'), '2')
  for (const [index, ready] of [
    [3, '.work-page'],
    [0, '.md-main'],
    [1, '.tp-start'],
    [2, '.fitness-app iframe'],
  ]) {
    await previewOnTouch(p, index)
    if (index === 3) await p.waitForTimeout(700)
    await links.nth(index).tap()
    await p.waitForURL(base + homeLinks[index])
    await p.locator(ready).waitFor()
    await p.goBack()
    await p.locator('.mascot.ready').waitFor()
    assert.equal(p.url(), base + '/')
    await previewOnTouch(p, index)
  }
  await previewOnTouch(p, 3)
  await previewOnTouch(p, 2)
  await previewOnTouch(p, 3)
  await clean(p)
  console.log('PASS first tap previews, second opens each tool, back and switching reset intent')
}

// Exercise physical swipes separately from browser history navigation. In
// particular the gesture on the fitness page starts inside the same-origin frame.
async function checkSwipeReturn(p) {
  const session = await p.context().newCDPSession(p)
  const touch = (type, x) =>
    session.send('Input.dispatchTouchEvent', {
      type,
      touchPoints: x == null ? [] : [{ x, y: 536 }],
    })
  try {
    await visit(p, '/')
    const home = p.locator('#root .studio')
    const before = await home.boundingBox()
    const ready = ['.md-form', '.tp-start', '.fitness-app iframe', '.work-page']
    for (const [index, path] of homeLinks.entries()) {
      await previewOnTouch(p, index)
      // Dispatch at the visible control. A locator tap may scroll to the
      // animated target before navigation, changing the position we are testing.
      const rect = await p.locator('.home-tool').nth(index).boundingBox()
      const xTap = rect.x + rect.width / 2
      const yTap = rect.y + rect.height / 2
      assert.ok(xTap > 0 && xTap < 390 && yTap > 0 && yTap < 844)
      assert.deepEqual(await home.boundingBox(), before, path + ' scrolled before navigation')
      await p.touchscreen.tap(xTap, yTap)
      await p.waitForURL(base + path)
      await p.locator(ready[index]).waitFor()
      if (index === 2)
        await p
          .frameLocator('iframe')
          .locator('#muscleLabels button')
          .first()
          .waitFor({ state: 'attached' })
      await p.waitForFunction(() => !document.querySelector('a:active,button:active'))
      const x = index === 2 ? 38 : 65
      await touch('touchStart', x)
      for (let step = 1; step <= 12; step++) await touch('touchMove', x + step * 15)
      await p.waitForSelector('.cb-back-indicator.cb-armed', { state: 'attached' })
      await touch('touchEnd')
      await p.waitForURL(base + '/')
      await p.locator('#root .mascot.ready').waitFor()
      // The scroll restoration loop continues after the slide has ended.
      await p.waitForFunction(
        () => !document.querySelector('.cb-restoring,.cb-behind,.cb-sliding,.cb-back-indicator'),
      )
      assert.deepEqual(await home.boundingBox(), before, path + ' changed the home bounds')
      assert.equal(await p.locator('#root').evaluate((root) => root.style.translate), '')
    }
    await clean(p)
    console.log('PASS swipe back from all four home entries restores the home layout')
  } finally {
    await session.detach()
  }
}

async function main() {
  const p = await page()
  await visit(p, '/')
  await checkWideCover(p)
  const tool = p.locator('.home-tool')
  assert.deepEqual(await linkPaths(tool), homeLinks)
  for (const [i, pose, state] of [
    [0, '0', 'catch'],
    [1, '1', 'cue'],
    [2, '4', 'lift'],
    [3, '2', 'wink'],
  ]) {
    assert.equal(await tool.nth(i).getAttribute('data-index'), pose)
    await tool.nth(i).hover()
    await p.locator(`.studio[data-active="${pose}"][data-expression="${state}"]`).waitFor()
    assert.equal(p.url(), base + '/')
  }
  for (const nav of ['.home-wide', '#shortnav']) {
    assert.deepEqual(
      await p.locator(nav + ' a').evaluateAll((nodes) => nodes.map((n) => n.pathname)),
      ['/works', '/about'],
    )
  }
  await p.keyboard.press('Control+k')
  await p.locator('.finder input').fill('录直播')
  assert.equal(await p.locator('.finder a').count(), 1)
  await p.locator('.finder button').filter({ hasText: '在线工具' }).click()
  await p.locator('.finder .noresult').waitFor()
  await p.getByRole('button', { name: '查看全部' }).click()
  assert.deepEqual(await linkPaths(p.locator('.finder a')), homeLinks)
  await p.locator('.finder input').fill('啞鈴')
  assert.deepEqual(await linkPaths(p.locator('.finder a')), ['/tools/fitness'])
  await p.locator('.finder input').fill('浏览器插件')
  await p.locator('.finder .noresult').waitFor()
  await p.getByRole('button', { name: '查看全部' }).click()
  await p.keyboard.press('Escape')
  await p.locator('.finder[open]').waitFor({ state: 'hidden' })
  await p.locator('.mascot').click()
  await p.locator('.souvenir[open]').waitFor()
  await p.waitForTimeout(820)
  await shot(p, 'print')
  await p.keyboard.press('Escape')
  await clean(p)
  const saved = p.waitForEvent('download')
  await p.locator('.mascot').click()
  await p.locator('.souvenir a').click()
  const dl = await saved
  assert.match(dl.suggestedFilename(), /抓到你啦/)
  assert.equal(await dl.failure(), null)
  gallery.length = 0
  await p.keyboard.press('Escape')
  await tool.nth(3).press('Enter')
  await p.waitForURL(base + homeLinks[3])
  await p.goBack()
  await p.locator('.mascot.ready').waitFor()
  await tool.nth(0).click()
  await p.locator('.md-main').waitFor()
  assert.equal(new URL(p.url()).pathname, '/tools/downloader')
  await clean(p)
  console.log('PASS homepage hover, actor, keyboard search, category, portrait, SPA navigation')

  const d = await page()
  const requests = []
  d.on('request', (r) => requests.push(r.url()))
  await visit(d, '/tools/downloader')
  await d.waitForTimeout(350)
  assert.ok(
    !requests.some((url) =>
      /CatalogApp|Teleprompter|catalog\.json|\/cue-|\/puzzle-|\/awake-/.test(url),
    ),
    'download tool fetched another product',
  )
  await d.locator('#media-link').fill('https://example.com/hover-test')
  await light(d, '.md-form')
  for (const [selector, word] of [
    ['#media-link', '自动识别'],
    ['[data-explain=paste]', '剪贴板'],
    ['[data-explain=preview]', '先查看'],
    ['.md-parse', '提交链接'],
  ]) {
    await d.locator(selector).hover()
    await d.waitForFunction(
      (word) =>
        [...document.querySelectorAll('.md-intent span')].some(
          (n) => n.textContent.includes(word) && getComputedStyle(n).visibility === 'visible',
        ),
      word,
    )
    const visible = await d.locator('.md-intent span:visible').count()
    assert.equal(visible, 1)
  }
  await shot(d, 'down-hover')
  assert.equal(await d.locator('#media-link').inputValue(), 'https://example.com/hover-test')
  await d.locator('.md-examples summary').hover()
  assert.equal(await d.locator('.md-examples').getAttribute('open'), null)
  await clean(d)
  console.log(
    'PASS downloader isolated resources, paste / preview / download hints, no task requests',
  )
  await d.close()

  await visit(p, '/tools/teleprompter')
  await p.locator('.tp-start textarea').hover()
  await p.getByRole('button', { name: '填入示例' }).hover()
  assert.equal(await p.locator('.tp-start textarea').inputValue(), '')
  await p.getByRole('button', { name: '无台本录制' }).hover()
  assert.equal(await p.locator('.tp-start').count(), 1)
  await clean(p)
  await p.getByRole('button', { name: '填入示例' }).click()
  await p.getByRole('button', { name: '开始提词' }).hover()
  await p.locator('.tp-intent span:nth-child(2):visible').waitFor()
  await shot(p, 'prompt-hover')
  await p.getByRole('button', { name: '开始提词' }).click()
  await p.locator('.tp-timeline button').first().waitFor()
  await p.waitForTimeout(4250)
  const pause = p.locator('.tp-play')
  if (
    ((await pause.getAttribute('aria-label')) || '').includes('暂停') ||
    (await p.locator('.tp-segment.is-playing').count())
  )
    await pause.click()
  await p.waitForTimeout(180)
  const seek = p.locator('.tp-seek input')
  const value = await seek.inputValue()
  const end = p.locator('.tp-timeline button').last()
  await end.hover()
  await p.locator('.tp-segment-hint').waitFor({ state: 'attached' })
  assert.equal(await seek.inputValue(), value)
  await shot(p, 'timeline')
  await p.getByRole('button', { name: '开启摄像头' }).first().hover()
  await p.getByRole('button', { name: '录制', exact: true }).hover()
  assert.equal(
    await p.getByRole('button', { name: '录制', exact: true }).getAttribute('aria-pressed'),
    'false',
  )
  await clean(p)
  console.log('PASS prompter hover, sample, timeline preview without seeking, no capture')
  await p.close()

  const w = await page()
  await visit(w, '/works/caibo-recorder')
  await w.locator('.switcher-button').hover()
  await w.locator('.switcher-panel').waitFor()
  assert.deepEqual(await linkPaths(w.locator('.switcher-panel .switcher-item')), quickWorks)
  await checkSiteLinks(w)
  await w.keyboard.press('Escape')
  await w.locator('.switcher-panel').waitFor({ state: 'hidden' })
  const slider = w.locator('.clip-track input')
  const begin = await slider.inputValue()
  const label = await w.locator('.clip-demo output').textContent()
  await slider.hover({ position: { x: 20, y: 19 } })
  assert.notEqual(await w.locator('.clip-demo output').textContent(), label)
  assert.equal(await slider.inputValue(), begin)
  await shot(w, 'clip')
  await w.locator('.detail-feature').first().hover()
  assert.equal(await w.locator('.clip-demo output').textContent(), label)
  await light(w, '.detail-feature')
  await w.locator('.detail-platforms .tab').last().hover()
  await w.locator('.platform-hint').filter({ hasText: 'Mac' }).waitFor()
  assert.equal(await w.locator('.detail-platforms [aria-pressed=true]').count(), 0)
  assert.equal(await w.locator('.detail-download .panel').count(), 0)
  await w.locator('.detail-platforms .tab').first().click()
  await w.locator('.file-side button').hover()
  await w.locator('.detail-platforms .tab').last().hover()
  assert.match(await w.locator('.file-main h3').textContent(), /Windows/)
  await clean(w)
  console.log('PASS work menu, clip hover/restore, package preview distinct from download')
  await visit(w, '/works/browser-plugins')
  await light(w, '.plugin-card')
  const src = w.locator('[data-script]').first()
  await src.hover()
  await w.waitForTimeout(380)
  assert.equal(await src.evaluate((n) => getComputedStyle(n, '::after').visibility), 'visible')
  assert.equal(await w.locator('dialog[open]').count(), 0)
  await shot(w, 'plugin-hover')
  await clean(w)
  await src.click()
  await w.locator('.plugin-source-code').waitFor()
  assert.match(await w.locator('.plugin-source-code').inputValue(), /==UserScript==/)
  await w.locator('.plugin-source-toolbar button').hover()
  await clean(w)
  await w.keyboard.press('Escape')
  await w.locator('.plugin-source-dialog').waitFor({ state: 'hidden' })
  await visit(w, '/works')
  for (const [index, pose] of [
    [0, 'catch'],
    [1, 'cue'],
    [2, 'lift'],
    [4, 'puzzle'],
  ]) {
    await w.locator('.work-index-row').nth(index).hover()
    await w.locator('.studio-buddy.ready[data-expression=' + pose + ']').waitFor()
  }
  await clean(w)
  console.log('PASS plugin filename, no auto-install/source/copy, catalog character')
  await w.emulateMedia({ reducedMotion: 'reduce' })
  await visit(w, '/')
  await w.locator('.home-tool').nth(1).hover()
  await w.locator('.studio[data-expression=cue]').waitFor()
  await w.waitForTimeout(180)
  const poseStill = () => w.locator('canvas').evaluate((c) => c.toDataURL('image/webp', 0.3))
  const snapshot = await poseStill()
  await w.waitForTimeout(490)
  assert.ok(snapshot === (await poseStill()), 'reduced motion')
  await clean(w)
  await w.close()
  const m = await page({
    hasTouch: true,
    isMobile: true,
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 1,
  })
  const phone = await page({
    viewport: { width: 390, height: 844 },
    hasTouch: true,
    isMobile: true,
    userAgent:
      'Mozilla/5.0 (iPhone; CPU iPhone OS 18_3 like Mac OS X) AppleWebKit/605.1.15 Version/18.3 Mobile/15E148 Safari/604.1',
    serviceWorkers: 'block',
  })
  await checkAlbumBack(phone, base)
  await clean(phone)
  await phone.close()
  await checkTouchEntries(m)
  await checkSwipeReturn(m)
  await visit(m, '/')
  await m.locator('.touch-poses button').last().tap()
  await m.locator('.studio[data-expression=catch]').waitFor()
  await m.waitForTimeout(965)
  assert.equal(await m.locator('.studio').getAttribute('data-pose'), '0')
  assert.equal(m.url(), base + '/')
  await shot(m, 'handset-download')
  await m.locator('.touch-poses button').last().tap()
  await m.locator('.studio[data-expression=cue]').waitFor()
  await shot(m, 'handset-prompt')
  await m.locator('.touch-poses button').last().tap()
  await m.locator('.studio[data-active="4"][data-expression=lift]').waitFor()
  await shot(m, 'handset-fitness')
  await m.locator('.touch-poses button').last().tap()
  await m.locator('.studio[data-active="2"][data-expression=wink]').waitFor()
  await shot(m, 'handset-camera')
  // Synthetic drags model a browser that sends a compatibility click after touch.
  // Taps above and the navigation below go through the native touch input path.
  const firstLink = m.locator('.home-tool').first()
  const finger = { pointerType: 'touch', isPrimary: true, pointerId: 1, clientX: 192, clientY: 521 }
  await firstLink.dispatchEvent('pointerdown', finger)
  await m.locator('.studio[data-active="0"]').waitFor()
  await firstLink.dispatchEvent('pointercancel', finger)
  await m.locator('.studio[data-active="2"]').waitFor()
  await firstLink.dispatchEvent('pointerdown', finger)
  await firstLink.dispatchEvent('pointermove', { ...finger, clientX: 144 })
  await firstLink.dispatchEvent('pointerup', { ...finger, clientX: 98 })
  await firstLink.dispatchEvent('click', { detail: 1 })
  assert.equal(m.url(), base + '/')
  await previewOnTouch(m, 0)
  await m.locator('.touch-poses button').first().tap()
  await m.locator('.studio[data-pose="2"]').waitFor()
  await m.mouse.move(30, 2)
  await m.locator('.mascot').dispatchEvent('pointerdown', { ...finger, clientY: 285 })
  await m.locator('.mascot').dispatchEvent('pointerup', { ...finger, clientX: 100, clientY: 285 })
  await m.locator('.mascot').dispatchEvent('click', { detail: 1 })
  await m.locator('.studio[data-expression=catch]').waitFor()
  assert.equal(await m.locator('dialog[open]').count(), 0)
  assert.equal(m.url(), base + '/')
  console.log(
    'PASS touch press feedback, drag and scroll cancellation, swipe preview and no duplicate click',
  )
  await m.locator('.home-smallnav').tap()
  await m.locator('#shortnav a').first().waitFor()
  await m.locator('.home-smallnav').tap()
  await m.locator('.mascot').tap()
  await m.locator('.souvenir[open]').waitFor()
  await m.locator('.souvenir button').tap()
  // The keepsake closes before its history POP completes.
  await m.waitForFunction(
    () => !document.querySelector('dialog[open]') && !history.state?.usr?.__cbBack,
  )
  await previewOnTouch(m, 1)
  await m.locator('.home-tool').nth(1).tap()
  await m.locator('.tp-start').waitFor()
  await clean(m)
  console.log('PASS reduced motion, touch navigation, touch keepsake, tool deep link')
  if (process.env.STUDIO_WIDTHS) {
    for (const width of [320, 360, 430, 768, 1024]) {
      await m.setViewportSize({ width, height: width > 500 ? 1000 : 770 })
      for (const url of [
        '/',
        '/tools/teleprompter',
        '/tools/downloader',
        '/tools/fitness',
        '/works/fitness',
        '/works/caibo-recorder',
        '/works/browser-plugins',
        '/works/browser-plugins/bili-comment-blindbox',
        '/works',
        '/about',
      ]) {
        await visit(m, url)
        const overflow = await m.evaluate(
          () => document.documentElement.scrollWidth - window.innerWidth,
        )
        assert.ok(overflow < 2, width + ' ' + url + ' overflow ' + overflow)
      }
      console.log('PASS width', width)
    }
  }
  await clean(m)
}
try {
  browser = await chromium.launch({
    headless: true,
    ...(existsSync(binary) ? { executablePath: binary } : { channel: 'chrome' }),
    args: ['--mute-audio'],
  })
  await main()
  await aboutStory()
} finally {
  await browser?.close()
  await host?.close()
}
