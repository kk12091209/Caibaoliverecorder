// Exercise the actual production build. Only read public pages, never start an external video.
import assert from 'node:assert/strict'
import { existsSync, mkdirSync } from 'node:fs'
import { chromium } from 'playwright-core'
import { preview } from 'vite'

const online = process.argv.includes('--live')
const host = online ? null : await preview({ preview: { host: '127.0.0.1', port: 0, open: false } })
const origin = online
  ? 'https://caibao.media'
  : 'http://127.0.0.1:' + host.httpServer.address().port
const dir = process.env.FITNESS_SHOTS
if (dir) mkdirSync(dir, { recursive: true })
const chrome =
  process.env.DOWNLOADER_CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
const errors = []
let browser
async function checkFigure(p, f, touch, snap) {
  const shape = f.locator('#shape'),
    canvas = f.locator('#bodyBox canvas')
  const frame = async () =>
    canvas.evaluate(
      (el) =>
        new Promise((resolve) => {
          const w = el.ownerDocument.defaultView
          w.requestAnimationFrame(() => w.requestAnimationFrame(() => resolve(el.height)))
        }),
    )
  const session = touch && (await p.context().newCDPSession(p))
  async function point(phase, x, y) {
    if (session) {
      await session.send('Input.dispatchTouchEvent', {
        type: 'touch' + phase,
        touchPoints: phase === 'End' ? [] : [{ x, y }],
      })
    } else if (phase === 'End') await p.mouse.up()
    else {
      await p.mouse.move(x, y)
      if (phase === 'Start') await p.mouse.down()
    }
  }
  for (const gender of ['male', 'female']) {
    await f.locator('#' + gender).click()
    const spans = []
    for (const key of ['Home', 'End']) {
      await shape.press(key)
      await frame()
      spans.push(
        await canvas.evaluate((el) => {
          const { width: w, height: h } = el
          const alpha = el.getContext('2d').getImageData(0, 0, w, h).data
          function span(y, half) {
            const row = Math.round(y * h) * w
            let a = w,
              b = 0
            for (let x = Math.round(w * (0.5 - half)); x < w * (0.5 + half); x++)
              if (alpha[4 * (row + x) + 3] > 128) {
                a = Math.min(a, x)
                b = x
              }
            return b - a
          }
          return [span(0.119, 0.4), span(0.256, 0.46), span(0.38, 0.17)]
        }),
      )
    }
    const [slim, strong] = spans
    assert.ok(
      Math.abs(strong[0] - slim[0]) <= 1 && strong[1] / slim[1] > strong[2] / slim[2] + 0.06,
      JSON.stringify(spans),
    )
    const full = await frame()
    const box = await canvas.boundingBox()
    const stage = await f.locator('#stage').boundingBox()
    const distance = Math.min(box.height * 0.48, stage.width * 0.62)
    const x = box.x + box.width / 2 + distance / 2,
      y = box.y + box.height * 0.47
    await point('Start', x, y)
    for (let i = 1; i <= 12; i++) await point('Move', x - (distance * i) / 12, y)
    const motion = await frame()
    assert.ok(motion >= Math.floor(full * 0.67))
    await p.waitForTimeout(180)
    assert.equal(await frame(), full, 'paused with finger down')
    await point('End')
    await frame()
    await snap(gender + '-back')
    await f.locator('#labelToggle').click()
    await f.locator('#muscleLabels button:visible').filter({ hasText: '肱三头肌' }).first().click()
    await f.locator('#training[data-page="muscle"][data-group="6"]').waitFor()
    await f.locator('#closeTraining').click()
    await f.locator('#labelToggle').click()
    await f.locator('#reset').click()
    await p.waitForTimeout(490)
    assert.equal(await shape.inputValue(), '40')
    console.log('PASS', gender, spans, 'rotate', motion, 'held', full, 'triceps')
  }
  if (session) await session.detach()
  await f.locator('#male').click()
}

async function checkSharedLinks(p, f, press) {
  const base = origin + '/tools/fitness'
  await p.goto(base + '#action=pressdown&gear=cablecolumn')
  await f.locator('#lesson [data-photo="cablecolumn"]').waitFor()
  assert.equal(await f.locator('#lesson h2').innerText(), '高位绳索下压')
  assert.equal(await f.locator('.phases button').count(), 3)
  // Test the website's copy path without changing the user's clipboard.
  await f.locator('#training').evaluate((panel) => {
    const win = panel.ownerDocument.defaultView
    Object.defineProperty(win.navigator, 'clipboard', {
      value: {
        writeText: async (url) => {
          win.copied = url
        },
      },
    })
  })
  const copied = () => f.locator('#training').evaluate((el) => el.ownerDocument.defaultView.copied)
  await press(f.locator('#copyTrainingLink'))
  assert.equal(await copied(), base + '#action=pressdown&gear=cablecolumn')
  await press(f.locator('#inspectPhoto'))
  await press(f.locator('#copyPhotoLink'))
  assert.equal(await copied(), base + '#gear=cablecolumn')
  await press(f.locator('#closePhoto'))
  await f.locator('#photoZoom').waitFor({ state: 'hidden' })
  await press(f.locator('#closeTraining'))
  await p.waitForURL(base)
  await p.goto(base + '#action=wide')
  await f.locator('#lesson h2').filter({ hasText: '宽距俯卧撑' }).waitFor()
  assert.equal(await f.locator('#lesson [data-photo]').count(), 0)
  await p.goto(base + '#action=pressdown&gear=stack')
  await f.locator('.unavailable-link').waitFor()
  assert.ok(await f.locator('#lesson').isHidden())
  console.log('PASS shared action, equipment, clipboard, close, bodyweight and invalid pair')
}

async function check(width, height) {
  const touch = width < 1000
  const p = await browser.newPage({
    viewport: { width, height },
    isMobile: touch,
    hasTouch: touch,
    deviceScaleFactor: 1,
  })
  p.setDefaultTimeout(online ? 22000 : 7500)
  const resources = []
  p.on('pageerror', (e) => errors.push(e.message))
  p.on('request', (r) => resources.push(r.url()))
  p.on('response', (r) => {
    if (r.status() >= 400) errors.push([r.status(), r.url()])
  })
  const snap = async (name) => {
    if (!dir) return
    await p.waitForTimeout(250)
    await p.screenshot({ path: dir + '/' + width + '-' + name + '.jpg', quality: 94 })
  }
  const press = async (el) => (touch ? el.tap() : el.click())
  try {
    await p.goto(origin + '/')
    await p.locator('.mascot.ready').waitFor()
    assert.equal(await p.locator('.home-tool').count(), 4)
    const link = p.locator('.home-tool[href="/tools/fitness"]')
    assert.equal(await link.getAttribute('aria-label'), '健身助手')
    if (width < 600) await press(p.locator('.touch-poses button').first())
    else if (!touch) await link.hover()
    else await link.focus()
    await p.locator('.studio[data-expression="lift"]').waitFor()
    if (touch) {
      // Arrow/focus previews do not count as the first tap on the tool itself.
      await link.tap()
      await p.evaluate(
        () =>
          new Promise((resolve) =>
            requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
          ),
      )
      assert.equal(p.url(), origin + '/')
      await p.locator('.studio[data-active="4"][data-expression="lift"]').waitFor()
    }
    await snap('home')
    assert.ok(!resources.some((r) => /\/viewer\.(css|js)|\/thumb\/|\/equipment\//.test(r)))
    await press(link)
    await p.waitForURL(origin + '/tools/fitness')
    const f = p.frameLocator('iframe[title="菜包健身助手"]')
    await f.locator('#muscleLabels button').first().waitFor({ state: 'attached' })
    await p.locator('.studio-buddy.ready[data-expression="lift"]').waitFor()
    assert.ok(!resources.some((r) => /\/thumb\/|\/equipment\//.test(r)))
    assert.equal(await f.locator('#muscleLabels button').count(), 18)
    const bounds = await f.locator('#openFamilies').boundingBox()
    assert.ok(bounds.y + bounds.height <= height + 1, JSON.stringify(bounds))
    for (const el of [p.locator('body'), f.locator('body')])
      assert.ok(
        await el.evaluate(
          (e) =>
            e.ownerDocument.documentElement.scrollWidth <=
            e.ownerDocument.defaultView.innerWidth + 1,
        ),
      )
    await snap('viewer')
    if (width === 390 || width === 1440) await checkFigure(p, f, touch, snap)
    await press(f.locator('#labelToggle'))
    const chest = f.locator('#muscleLabels button:visible').filter({ hasText: '胸' }).first()
    await press(chest)
    await f.locator('#training[data-page="muscle"]').waitFor()
    assert.match(await f.locator('#trainingTitle').innerText(), /胸/)
    await f.locator('#catalog [data-machine]').first().waitFor()
    await press(f.locator('#bodyTab'))
    await f.locator('#catalog [data-exercise]').first().waitFor()
    assert.match(await f.locator('#catalog').innerText(), /俯卧撑/)
    if (width === 390) await snap('chest')
    if (touch) {
      const r = await f.locator('#training').boundingBox()
      const top = (await p.locator('iframe').boundingBox()).y
      assert.ok(r.y > top + 2)
      await p.touchscreen.tap(width / 2, (r.y + top) / 2)
    } else await press(f.locator('#closeTraining'))
    await f.locator('#training').waitFor({ state: 'hidden' })
    await press(f.locator('#openGuide'))
    await f.locator('#guideSearch').waitFor()
    assert.match(await f.locator('#catalog').innerText(), /110/)
    await f.locator('#guideSearch').fill('哑铃')
    await press(f.locator('[data-machine="dumbbell"]').first())
    await f.locator('#catalog img').first().waitFor()
    await f
      .locator('#catalog img')
      .first()
      .evaluate((el) => el.decode())
    if (width === 390) await snap('equipment')
    await press(f.locator('#closeTraining'))
    await press(f.locator('#openFamilies'))
    await press(f.locator('#catalog [data-family="0"]').first())
    await f.locator('#catalog [data-exercise]').first().waitFor()
    assert.equal(await f.locator('#catalog [data-exercise]').count(), 24)
    await press(f.locator('#catalog [data-exercise]').first())
    const video = f.locator('#lesson a.video')
    await video.waitFor()
    assert.match(await video.getAttribute('href'), /^https:\/\/www\.bilibili\.com\/video\/BV/)
    assert.equal(await video.getAttribute('target'), '_blank')
    if (width === 390) await snap('lesson')
    await press(p.locator('.tool-header [href="/works/fitness"]'))
    await p.locator('.showcase .studio-buddy.ready[data-expression="lift"]').waitFor()
    await snap('about')
    await press(p.locator('a[href="/tools/fitness"]:visible').first())
    await f.locator('#openGuide').waitFor()
    if (width === 390) await checkSharedLinks(p, f, press)
    await p.goto(origin + '/tools/fitness#gear=dumbbell')
    await p.reload()
    await f.locator('#catalog img').first().waitFor()
    assert.match(await f.locator('#catalog .machine-heading h2').innerText(), /哑铃/)
    await press(p.locator('.tool-return'))
    await p.locator('.studio .home-tool').first().waitFor()
    console.log(
      'PASS',
      origin,
      width,
      height,
      'home, lift, muscle, free, dismiss, equipment, family, video link, detail, reload, return',
    )
  } catch (e) {
    await snap('problem')
    console.log(
      width,
      p.url(),
      await p
        .frameLocator('iframe')
        .locator('#training')
        .innerText({ timeout: 500 })
        .then((t) => t.slice(0, 96))
        .catch(() => ''),
    )
    throw e
  } finally {
    await p.close()
  }
}
try {
  browser = await chromium.launch({
    headless: true,
    ...(existsSync(chrome) ? { executablePath: chrome } : { channel: 'chrome' }),
    args: ['--mute-audio', '--disable-webgl'],
  })
  for (const size of [
    [390, 844],
    [1440, 900],
    ...(online
      ? []
      : [
          [320, 568],
          [844, 390],
        ]),
  ])
    await check(...size)
  assert.deepEqual(errors, [])
} finally {
  await browser?.close()
  await host?.close()
}
