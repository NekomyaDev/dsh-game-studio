import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import test, { after } from 'node:test'
import { renderHtml } from '../src/build.ts'
import { platformWebFiles } from '../src/distribution-web.ts'
import { launchBrowser } from '../src/playtest.ts'
import { decodePng } from '../src/png.ts'
import { loadManifest, templateDir } from '../src/project.ts'

async function game() {
  const dir = templateDir('collector')
  const manifest = { ...await loadManifest(dir), title: '星球 <Arcade> & 🎮', orientation: 'landscape' }
  return { html: await renderHtml(dir, manifest, { standalone: true }), manifest }
}

let launch
after(async () => {
  if (launch) await launch.then(result => result.browser.close(), () => {})
})

async function headless(t) {
  try {
    launch ??= launchBrowser()
    const { browser } = await launch
    const context = await browser.newContext()
    t.after(() => context.close())
    return context
  } catch (error) {
    if (error.code !== 'NO_BROWSER') throw error
    t.skip(error.message)
  }
}

test('Playables loads only the SDK before game code and checks the final entry size', async () => {
  const { html, manifest } = await game()
  const files = await platformWebFiles('youtube', html, manifest)
  assert.deepEqual(Object.keys(files), ['index.html'])
  const page = files['index.html'].toString()
  assert.ok(page.endsWith(html.slice(html.indexOf('<body>'))))
  assert.ok(!page.includes('romdeck:score'))
  assert.ok(page.startsWith('<script src="https://www.youtube.com/game_api/v1">', page.indexOf('<script')))
  assert.ok(page.includes("script-src 'unsafe-inline' https://www.youtube.com/game_api/v1; connect-src 'none'"))
  assert.ok(!html.includes('youtube.com'))
  await assert.rejects(platformWebFiles('youtube', html + 'x'.repeat(30 * 1024 * 1024), manifest), { code: 'TOO_LARGE' })
})

test('Quest packages a standalone manifest, two square PNGs and a content-versioned worker', async () => {
  const { html, manifest } = await game()
  const files = await platformWebFiles('meta-horizon', html, manifest)
  const pwa = JSON.parse(files['manifest.webmanifest'])
  assert.equal(pwa.name, manifest.title)
  assert.equal(pwa.orientation, 'landscape')
  assert.equal(pwa.scope, './')
  assert.equal(pwa.start_url, './index.html')
  assert.equal(pwa.display, 'standalone')
  assert.deepEqual(pwa.icons.map(icon => icon.sizes), ['192x192', '512x512'])
  for (const icon of pwa.icons) {
    const { width, height } = decodePng(files[icon.src])
    assert.equal(icon.sizes, `${width}x${height}`)
  }
  assert.ok(files['index.html'].includes("connect-src 'none'"))
  const next = await platformWebFiles('meta-horizon', html + '\n', manifest)
  assert.ok(!next['sw.js'].equals(files['sw.js']))
})

test('Playables mock verifies readiness after paint, pause, resume and sound on a real game', { timeout: 30000 }, async t => {
  const context = await headless(t)
  if (!context) return
  const { html, manifest } = await game()
  const files = await platformWebFiles('youtube', html, manifest)
  const page = await context.newPage()
  const requests = [], errors = []
  page.on('pageerror', error => errors.push(error.message))
  await page.route('**/*', route => {
    const url = route.request().url()
    if (url === 'https://studio.invalid/index.html') {
      return route.fulfill({ body: files['index.html'], contentType: 'text/html' })
    }
    requests.push(url)
    if (url !== 'https://www.youtube.com/game_api/v1') return route.abort()
    return route.fulfill({ contentType: 'text/javascript', body: `
      window.calls = []; window.actions = {}; window.paints = 0;
      const draw = CanvasRenderingContext2D.prototype.fillText;
      CanvasRenderingContext2D.prototype.fillText = function (...args) {
        if (this.canvas.id === 'game') window.paints++;
        return draw.apply(this, args);
      };
      window.ytgame = {
        IN_PLAYABLES_ENV: true,
        game: {
          firstFrameReady() { calls.push(['first', paints]); },
          gameReady() { calls.push(['ready', paints]); }
        },
        system: {
          isAudioEnabled() { return false; },
          onAudioEnabledChange(fn) { actions.audio = fn; },
          onPause(fn) { actions.pause = fn; },
          onResume(fn) { actions.resume = fn; }
        }
      };` })
  })
  await page.goto('https://studio.invalid/index.html')
  await page.waitForFunction(() => window.calls?.length === 2, null, { timeout: 5000 })
  const calls = await page.evaluate(() => window.calls)
  assert.deepEqual(calls.map(call => call[0]), ['first', 'ready'])
  assert.ok(calls[0][1] > 0)
  const paints = await page.evaluate(() => {
    actions.pause()
    document.dispatchEvent(new Event('visibilitychange'))
    return paints
  })
  await page.keyboard.press('Enter')
  assert.deepEqual(await page.evaluate(() => [window.paints, window.__gameState().phase]), [paints, 'title'])
  const audio = await page.evaluate(async () => {
    const video = document.createElement('video'), quiet = document.createElement('audio')
    quiet.muted = true
    document.body.append(video, quiet)
    actions.audio(false)
    const context = new AudioContext()
    const source = context.createGain()
    let master
    const createGain = context.createGain.bind(context)
    context.createGain = () => (master = createGain())
    source.connect(context.destination)
    const state = () => [video.muted, quiet.muted, master.gain.value]
    const values = [state()]
    actions.audio(true)
    values.push(state())
    actions.resume()
    values.push(state())
    actions.audio(false)
    values.push(state())
    source.disconnect(context.destination)
    await context.close()
    return values
  })
  assert.deepEqual(audio, [[true, true, 0], [true, true, 0], [false, true, 1], [true, true, 0]])
  await page.waitForFunction(last => window.paints > last, paints, { timeout: 5000 })
  await page.keyboard.press('Enter')
  assert.equal(await page.evaluate(() => window.__gameState().phase), 'playing')
  assert.deepEqual(await page.evaluate(() => window.calls), calls)
  assert.deepEqual(requests, ['https://www.youtube.com/game_api/v1'])
  assert.deepEqual(errors, [])
})

test('Quest worker installs under a subpath, preserves other caches and reopens offline', { timeout: 30000 }, async t => {
  const context = await headless(t)
  if (!context) return
  const { html, manifest } = await game()
  const files = await platformWebFiles('meta-horizon', html, manifest)
  const mime = { html: 'text/html', js: 'text/javascript', png: 'image/png', webmanifest: 'application/manifest+json' }
  let hits = 0
  const server = createServer((req, res) => {
    const file = req.url.slice('/quest/'.length)
    if (!req.url.startsWith('/quest/') || !Object.hasOwn(files, file)) return res.writeHead(404).end()
    hits++
    res.writeHead(200, { 'content-type': mime[file.split('.').at(-1)] }).end(files[file])
  }).listen(0, '127.0.0.1')
  t.after(() => server.close())
  await once(server, 'listening')
  const scope = `http://127.0.0.1:${server.address().port}/quest/`
  const page = await context.newPage()
  const errors = []
  page.on('pageerror', err => errors.push(err.message))
  await page.goto(scope + 'icon-192.png')
  await page.evaluate(() => caches.open('another-game').then(() => true))
  await page.goto(scope + 'index.html')
  await page.waitForFunction(() => navigator.serviceWorker.controller !== null, null, { timeout: 10000 })
  assert.equal(await page.evaluate(async () => (await navigator.serviceWorker.ready).scope), scope)
  const keys = await page.evaluate(async () => {
    const names = await caches.keys()
    const game = await caches.open(names.find(name => name !== 'another-game'))
    return { names, urls: (await game.keys()).map(r => r.url) }
  })
  assert.ok(keys.names.includes('another-game'))
  assert.deepEqual(keys.urls.sort(), Object.keys(files).filter(key => key !== 'sw.js').map(key => scope + key).sort())
  const count = hits
  await context.setOffline(true)
  assert.ok((await page.goto(scope)).fromServiceWorker())
  assert.equal(await page.title(), manifest.title)
  await page.keyboard.press('Enter')
  assert.equal(await page.evaluate(() => window.__gameState().phase), 'playing')
  assert.equal(hits, count)
  assert.deepEqual(errors, [])
})
