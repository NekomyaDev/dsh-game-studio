import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { after } from 'node:test'
import { renderHtml } from '../src/build.ts'
import { adaptDouyin, douyinFiles } from '../src/distribution-douyin.ts'
import { launchBrowser } from '../src/playtest.ts'
import { createProject } from '../src/project.ts'

const sdk = `
window.dy = {
  ready: 0,
  deferFeedReady() { return () => { this.ready++; this.readyAt = performance.now(); }; },
  watchSafeArea(fn) {
    this.area = fn;
    fn({ safeArea:{left:0,top:40,right:390,bottom:800},avoidAreas:[{left:340,right:390,top:80,bottom:720}] });
  },
  onLifecycleChange(fn) { this.lifecycle = fn; fn({ scene: 'feed', visible: true }); },
};`

async function fixture(t, template = 'collector') {
  const stage = await mkdtemp(join(tmpdir(), 'dgs-douyin-'))
  t.after(() => rm(stage, { recursive: true, force: true }))
  const project = join(stage, 'project')
  const manifest = await createProject(project, { title: '测试 <script> & </script>', template })
  const html = await renderHtml(project, manifest, { standalone: true })
  const files = douyinFiles(html)
  assert.deepEqual(Object.keys(files), ['index.html'])
  assert.equal(files['index.html'].toString(), html)
  const dir = join(stage, 'game')
  await mkdir(dir)
  await mkdir(join(stage, 'template'))
  await writeFile(join(dir, 'index.html'), files['index.html'])
  return { stage, dir, sdkFile: join(stage, 'template', 'douyin-interact-bridge-sdk.js') }
}

test('Douyin conversion fails closed without the CLI SDK or Game Studio source', async t => {
  const { stage, dir, sdkFile } = await fixture(t)
  await assert.rejects(() => adaptDouyin(stage, true), { code: 'DOUYIN_SDK' })
  await writeFile(sdkFile, sdk)
  await writeFile(join(dir, 'index.html'), '<script src="remote"></script>')
  await assert.rejects(() => adaptDouyin(stage, true), { code: 'DOUYIN_SOURCE' })
})

test('Douyin stages the official SDK, orientation, classic scripts and lazy detail entry', async t => {
  const { stage, dir, sdkFile } = await fixture(t, 'voxel')
  await writeFile(sdkFile, sdk)
  await adaptDouyin(stage, false)
  const read = file => readFile(join(dir, file), 'utf8')
  assert.deepEqual(JSON.parse(await read('openplay.json')), {
    detailEntry: 'scenes/detail.js', orientation: 'landscape', feedOrientation: 'portrait', customDetailEntryButton: false,
  })
  assert.equal(await read('douyin-interact-bridge-sdk.js'), sdk)
  assert.match(await read('index.html'), /<title>测试 &lt;script&gt; &amp; &lt;\/script&gt;<\/title>/u)
  assert.match(await read('index.html'), /<script src="library-0.js"><\/script>/u)
  assert.match(await read('library-0.js'), /three\.js/u)
  assert.doesNotMatch(await read('core.js'), /romdeck:score/u)
})

let launch
after(async () => {
  if (launch) await launch.then(result => result.browser.close(), () => {})
})

async function simulate(t, template) {
  const { stage, dir, sdkFile } = await fixture(t, template)
  await writeFile(sdkFile, sdk)
  await adaptDouyin(stage, true)
  launch ??= launchBrowser()
  const { browser } = await launch.catch(error => {
    if (error.code !== 'NO_BROWSER') throw error
    return {}
  })
  if (!browser) return t.skip('No Chrome or Edge installed')
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } })
  t.after(() => page.close())
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  await page.route('**/*', async route => {
    const url = new URL(route.request().url())
    if (url.origin !== 'https://fixture.test' || !/^\/(scenes\/)?[\w.-]+$/u.test(url.pathname)) return route.abort()
    return route.fulfill({ path: join(dir, url.pathname) })
  })
  await page.goto('https://fixture.test/index.html')
  assert.deepEqual(errors, [])
  return { page, errors }
}

test('Douyin source runs in a simulated SDK with tap, drag, lifecycle and safe area changes', async t => {
  const result = await simulate(t, 'collector')
  if (!result) return
  const { page, errors } = result
  await page.waitForFunction(() => dy.ready === 1, null, { timeout: 5000 })
  const game = () => page.evaluate(() => window.__gameState())
  const frame = await page.locator('body').boundingBox()
  assert.ok(frame.y >= 39 && frame.y + frame.height <= 801 && frame.x + frame.width <= 341)
  assert.equal((await game()).phase, 'title')
  await page.mouse.move(150, 350)
  await page.mouse.down()
  await page.mouse.move(150, 460)
  await page.mouse.up()
  assert.equal((await game()).phase, 'title', 'Feed swipe must not start the game')
  await page.mouse.click(155, 350)
  assert.equal((await game()).phase, 'playing')
  await page.evaluate(() => dy.lifecycle({ scene: 'detail', visible: true }))
  await page.waitForFunction(() => document.body.dataset.scene === 'detail', null, { timeout: 5000 })
  const initial = (await game()).hero.x
  await page.mouse.move(140, 460)
  await page.mouse.down()
  await page.mouse.move(215, 460)
  await page.waitForFunction(x => window.__gameState().hero.x > x + 10, initial, { timeout: 3000 })
  await page.evaluate(() => dy.lifecycle({ scene: 'detail', visible: false }))
  const paused = await game()
  await page.evaluate(() => new Promise(ok => requestAnimationFrame(() => requestAnimationFrame(ok))))
  assert.deepEqual(await game(), paused)
  await page.mouse.up()
  await page.evaluate(() => {
    dy.area({ safeArea: { left: 0, top: 0, width: 390, height: 844 } })
    dy.lifecycle({ scene: 'feed', visible: true })
  })
  await page.waitForFunction(t => window.__gameState().time < t, paused.time, { timeout: 3000 })
  assert.equal((await page.locator('body').boundingBox()).width, 390)
  assert.equal(await page.evaluate(() => dy.ready), 1)
  assert.deepEqual(errors, [])
})


test('Douyin runs the voxel runtime and DOM HUD together in the safe area', async t => {
  const result = await simulate(t, 'voxel')
  if (!result) return
  const { page, errors } = result
  const initial = await page.evaluate(() => window.__gameState())
  if (initial.renderer === 'none') return t.skip('WebGL unavailable')
  assert.equal(initial.renderer, 'webgl')
  // The voxel starter guards the first 600 ms after entering its title scene.
  await page.waitForFunction(() => dy.ready === 1 && performance.now() - dy.readyAt > 650, null, { timeout: 10000 })
  const hud = await page.locator('body > div').first().boundingBox()
  assert.ok(hud.y >= 39 && hud.y + hud.height <= 801 && hud.x + hud.width <= 341)
  await page.mouse.click(155, 350)
  assert.equal(await page.evaluate(() => window.__gameState().phase), 'playing')
  assert.deepEqual(errors, [])
})
