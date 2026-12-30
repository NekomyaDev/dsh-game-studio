import assert from 'node:assert/strict'
import { mkdir } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { test } from 'node:test'
import { build } from 'esbuild'
import { chromium } from 'playwright-core'
import { compareBuilds, releaseDate, releaseSize, reviewLabel, sizeDifference, stateLabel } from '../src/client/release-format.ts'
import { en, zh } from '../src/client/locales.ts'
import { DISTRIBUTION_TARGETS } from '../src/distribution-targets.ts'

test('release desk selects two different packages and recovers from a changed history', () => {
  const list = ['three', 'two', 'one'].map(build => ({ build }))
  const chosen = compareBuilds(list, 'two', 'one')
  assert.equal(chosen.current.build, 'two')
  assert.equal(chosen.base.build, 'one')
  assert.deepEqual(chosen.alternatives.map(row => row.build), ['three', 'one'])
  assert.equal(compareBuilds(list, 'two', 'two').base.build, 'three')
  assert.equal(compareBuilds(list, 'removed', '').current.build, 'three')
  assert.equal(compareBuilds(list.slice(0, 1), '', '').base, undefined)
  assert.equal(compareBuilds([], '', '').current, undefined)
})

test('release labels distinguish delivery from review and fall back safely on unknowns', () => {
  for (const key of Object.keys(zh).filter(key => key.startsWith('desk.'))) assert.ok(en[key], key)
  for (const key of ['local', 'prepared', 'attempted', 'uploaded', 'saved', 'preview']) assert.equal(stateLabel(key), 'desk.' + key)
  assert.equal(reviewLabel('approved'), 'desk.approved')
  assert.equal(reviewLabel('https://example.invalid/?key=secret'), 'desk.unknown')
  assert.equal(reviewLabel('__proto__'), 'desk.unknown')
  assert.equal(stateLabel('toString'), 'desk.unknown')
  assert.equal(releaseDate('not a date', 'en'), '—')
  assert.equal(releaseSize(2 ** 20), '1.00 MiB')
  assert.equal(sizeDifference(10, 20), '−10 B')
  assert.equal(sizeDifference(10, 10), '0 B')
  assert.equal(sizeDifference(4096, 2048), '+2.0 KiB')
})

// React is supplied by the DSH host. To run without DSH, point GAME_STUDIO_TEST_REACT_DIR
// at a local node_modules containing React 18 and react-dom. No installation is performed.
test('real sidebar in offline Chrome · local history, explicit status query, packages and copy', async t => {
  const deps = process.env.GAME_STUDIO_TEST_REACT_DIR
  const require = createRequire(import.meta.url)
  if (!deps) {
    try { require.resolve('react-dom/client') }
    catch { return t.skip('React is host-provided. Set GAME_STUDIO_TEST_REACT_DIR to run the sidebar test.') }
  }
  const bundle = await build({
    stdin: { contents: `import {apply,studioAddress} from './src/client/index.tsx'
      import {createElement} from 'react'
      import {createRoot} from 'react-dom/client'
      window.studio = {apply,studioAddress,createElement,createRoot}`, resolveDir: process.cwd() },
    nodePaths: deps ? [deps] : [], write: false, bundle: true, platform: 'browser', jsx: 'automatic',
  })
  let browser
  try { browser = await chromium.launch({ channel: 'chrome', headless: true }) }
  catch { return t.skip('no local Chrome') }
  t.after(() => browser.close())
  const screenshots = process.env.GAME_STUDIO_RELEASE_SHOTS
  if (screenshots) await mkdir(screenshots, { recursive: true })
  for (const lang of ['zh', 'en']) {
    const page = await browser.newPage({ viewport: { width: 320, height: 1000 }, offline: true })
    const errors = []
    const requests = []
    page.on('pageerror', error => errors.push(error.message))
    page.on('request', req => { if (req.url().startsWith('http')) requests.push(req.url()) })
    page.setDefaultTimeout(4000)
    await page.setContent('<body style="margin:0;font-family:system-ui;color:#24342c;background:#fff"><div id="app" style="height:100vh"></div></body>')
    await page.addScriptTag({ content: bundle.outputFiles[0].text })
    await page.evaluate(language => {
      const { apply, studioAddress, createElement, createRoot } = window.studio
      const project = '/games/ink-rain'
      const contentId = studioAddress('demo', project)
      const encode = text => ({ ok: true, value: { data: new TextEncoder().encode(text) } })
      const success = data => ({ ok: true, value: { kind: 'success', text: JSON.stringify(data) } })
      const failed = { ok: false, error: { message: 'https://example.invalid/?key=PRIVATE_MARKER' } }
      const rows = ['1.2.2', '1.2.1', '1.2.0'].map((version, i) => {
        const build = 'wxgame-n1oevxa' + i + '-aa555' + i
        return {
          build, version, target: 'wxgame', createdAt: '2026-12-2' + (8 - i) + 'T08:33:00.000Z',
          bytes: [2189623, 2453245, 2453245][i], sha256: (i ? 'cafeb934' : '984bcd3f').repeat(8),
          state: ['prepared', 'uploaded', 'attempted'][i], integrity: i === 2 ? 'changed' : 'verified',
          file: project + '/export/' + build + '/wxgame.zip', wechatCheck: { status: 'pass', checkedImages: 7 },
        }
      })
      window.calls = []
      Object.defineProperty(navigator, 'clipboard', { value: { writeText: async text => { window.clipboardText = text } } })
      let dictionaries, tab
      const t = (key, params = {}) => dictionaries[language][key].replace(/[{](\w+)[}]/gu, (_, name) => params[name])
      apply({
        effect(setup) { setup() },
        locale: { register(_, dict) { dictionaries = dict }, bind() { return t } },
        sidebarRightTabs: { register() {} },
        slots: { inject(_, cb) { cb() }, register(meta, component) { if (meta.key === '@zseven-w/dsh-game-studio') tab = { meta, component } } },
        remote: {
          workspaceFiles: { async readBytes(_, path) {
            if (path.endsWith('/.studio/state.json')) return encode(JSON.stringify({ title: language === 'zh' ? '墨雨' : 'Ink Rain', build: null, slots: {} }))
            if (path.endsWith('/Creator/Prompt.txt')) return encode('创意测试 · Ink Rain')
            return failed
          } },
          commands: { async execute(_, command) {
            const [, action, ...rest] = command.split(' ')
            const payload = JSON.parse(rest.join(' '))
            const { target } = payload
            window.calls.push({ action, ...payload })
            if (action === 'release-check') {
              const mode = window.checkMode
              if (mode === 'failed') return failed
              if (mode === 'changed') return { ok: true, value: { kind: 'error', text: 'The ZIP has changed or is missing. Prepare again.' } }
              if (mode === 'slow') await new Promise(resolve => { window.resolveCheck = resolve })
              const original = rows.find(r => r.build === payload.build)
              const issues = mode === 'blocked' ? [
                { code: 'WRONG_CODE', path: 'js/core-game.js', message: 'PRIVATE_MARKER' },
                { code: 'MISSING_FILE', path: 'https://example.invalid/?key=PRIVATE_MARKER', message: 'PRIVATE_MARKER' },
              ] : []
              return success({
                build: mode === 'build' ? 'wrong' : original.build, sha256: mode === 'hash' ? '0'.repeat(64) : original.sha256,
                status: issues.length ? 'blocked' : 'pass', checkedImages: 6, issues,
              })
            }
            if (action === 'distribute' && window.failPrepare) {
              return { ok: true, value: { kind: 'error', text: 'WeChat package check failed. PRIVATE_MARKER' } }
            }
            if (action === 'distribute' && target === 'wxgame' && payload.appid && payload.version) {
              const build = 'wxgame-preview-bb4312'
              // Different build ID, identical ZIP. Its checks must be independent.
              const row = { ...rows[0], build, version: payload.version, file: project + '/export/' + build + '/wxgame.zip' }
              rows.unshift(row)
              return success({ ...row, installed: true, configured: true, upload: 'developer-cli' })
            }
            if (action === 'distribute') return success({
              ...rows[0], target, build: target + '-next-123456', file: project + '/export/' + target + '.zip',
              configured: false, upload: target === 'youtube' ? 'manual' : 'developer-cli',
              ...(target === 'youtube' ? { creatorDir: project + '/export/next/Creator' } : {}),
            })
            if (action === 'release-romdeck-refresh' && window.failCheck) return failed
            if (window.noRecords) return success({ builds: [], truncated: false })
            if (target === 'romdeck' || action === 'release-romdeck-refresh') return success({
              builds: [], truncated: false, romdeck: { id: 332, slug: 'ink-rain', bundleBytes: 2189623,
                contentHash: '984bcd3f'.repeat(8), submittedAt: '2026-12-28T08:33:00Z', lookupKey: 'PRIVATE_MARKER',
                statusUrl: 'https://example.invalid/?key=PRIVATE_MARKER', status: action === 'release-romdeck-refresh' ? 'approved' : 'pending' },
            })
            if (window.local && target === 'wxgame') {
              return success({ builds: [{ ...rows[0], state: 'local', wechatCheck: undefined }], truncated: false })
            }
            if (window.otherHash && target === 'wxgame') {
              return success({ builds: [{ ...rows[0], sha256: 'b'.repeat(64) }, ...rows.slice(1)], truncated: false })
            }
            return success({ builds: target === 'wxgame' ? rows : [], truncated: false })
          } },
        },
      })
      createRoot(document.querySelector('#app')).render(createElement(tab.component, {
        ...tab.meta.inject(), t, useTabInfo: () => ({ tab: { contentId } }),
      }))
    }, lang)

    const copy = lang === 'zh' ? zh : en
    const button = key => page.getByRole('button', { name: copy[key], exact: true })
    const select = key => page.getByRole('combobox', { name: copy[key], exact: true })
    const see = key => page.getByText(copy[key], { exact: true }).first().waitFor()
    const current = page.getByRole('region', { name: copy['desk.current'] })
    const checkWidths = async name => {
      for (const width of [320, 520]) {
        await page.setViewportSize({ width, height: 1000 })
        assert.deepEqual(await page.evaluate(() => [...document.querySelectorAll('.dsh-release, .dsh-release *')]
          .filter(d => d.clientWidth && d.scrollWidth > d.clientWidth + 1).map(d => d.tagName + '.' + d.className)), [])
        if (screenshots) {
          // Wait for resized scroll layers to finish painting in headless Chrome.
          await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
          await page.screenshot({ path: join(screenshots, name + '-' + lang + '-' + width + '.png') })
        }
      }
    }
    assert.deepEqual(await page.evaluate(() => window.calls), [])
    await button('dist.title').click()
    await see('desk.uploaded')
    await see('desk.device')
    await checkWidths('history')
    await current.getByText(copy['desk.details']).click()
    await current.getByRole('button', { name: copy['dist.copyZip'] }).click()
    const selectedBuild = await select('desk.current').inputValue()
    assert.equal(await page.evaluate(() => window.clipboardText), '/games/ink-rain/export/' + selectedBuild + '/wxgame.zip')
    await current.getByText(copy['desk.details']).click()
    assert.equal(await page.evaluate(() => window.calls.some(c => c.action === 'release-check')), false)
    const recheck = async mode => {
      await page.evaluate(key => { window.checkMode = key }, mode)
      await button('desk.recheck').click()
    }
    await recheck('pass')
    assert.deepEqual(await page.evaluate(() => window.calls.at(-1)), { action: 'release-check', project: '/games/ink-rain', build: selectedBuild })
    const passed = current.getByText(copy['desk.rechecked'].replace('{n}', '6'))
    await passed.waitFor()
    await recheck('blocked')
    await current.getByText(copy['desk.recheckBlocked'].replace('{n}', '6')).waitFor()
    await current.getByText(copy['desk.wxPass'].replace('{n}', '7')).waitFor()
    await current.getByText('js/core-game.js').waitFor()
    assert.equal((await page.locator('.dsh-release').innerHTML()).includes('PRIVATE_MARKER'), false)
    await checkWidths('recheck')
    for (const mode of ['build', 'hash', 'failed']) {
      await recheck(mode)
      await see(mode === 'failed' ? 'desk.checkError' : 'desk.checkMismatch')
      assert.equal(await current.getByRole('status').count(), 0)
      assert.equal((await page.locator('.dsh-release').innerHTML()).includes('PRIVATE_MARKER'), false)
    }
    await recheck('slow')
    await button('desk.rechecking').waitFor()
    await select('desk.current').selectOption({ index: 1 })
    await page.evaluate(() => window.resolveCheck())
    await button('desk.recheck').waitFor()
    assert.equal(await passed.count(), 0)
    await select('desk.current').selectOption({ index: 0 })
    await recheck('pass')
    await passed.waitFor()
    await page.evaluate(() => { window.local = true })
    await button('desk.refresh').click()
    await see('desk.local')
    await see('desk.wxNone')
    assert.equal(await passed.count(), 0)
    assert.equal(await button('desk.recheck').count(), 0)
    await page.evaluate(() => { window.local = false })
    await button('desk.refresh').click()
    await see('desk.uploaded')
    assert.deepEqual(await select('dist.target').locator('option').evaluateAll(nodes => nodes.map(n => n.value)), DISTRIBUTION_TARGETS.map(row => row.id))
    await select('desk.base').selectOption({ index: 1 })
    await see('desk.changed')
    await see('desk.attempted')
    await select('desk.current').selectOption({ index: 2 })
    assert.notEqual(await select('desk.current').inputValue(), await select('desk.base').inputValue())
    assert.equal(await button('desk.recheck').count(), 0)
    await button('dist.prepare').click()
    await see('dist.missingProfile')
    await page.getByRole('status').getByText('wxgame-next-123456').waitFor()
    await checkWidths('prepared')
    await button('dist.copyZip').click()
    assert.equal(await page.evaluate(() => window.clipboardText), '/games/ink-rain/export/wxgame.zip')
    // With an AppID and CLI the new package starts reviewable. A subsequent
    // recheck must override that advice, even after switching the compared ZIP.
    await page.locator('input[name="appid"]').fill('wx0123456789abcdef')
    await page.locator('input[name="version"]').fill('1.3.0')
    await button('dist.prepare').click()
    const newest = page.getByRole('status').filter({ hasText: copy['desk.newBuild'] })
    const review = newest.getByText(copy['dist.review'])
    const base = page.getByRole('region', { name: copy['desk.base'] })
    const blocked = copy['desk.recheckBlocked'].replace('{n}', '6')
    await review.waitFor()
    assert.equal(await select('desk.current').inputValue(), 'wxgame-preview-bb4312')
    await recheck('blocked')
    await newest.getByText(blocked).waitFor()
    await current.getByText(blocked).waitFor()
    await newest.getByText(copy['desk.wxPass'].replace('{n}', '7')).waitFor()
    assert.equal(await review.count(), 0)
    await select('desk.current').selectOption(selectedBuild)
    await base.getByText(blocked).waitFor()
    assert.equal(await current.getByText(blocked).count(), 0)
    await recheck('pass')
    await passed.waitFor()
    assert.equal(await review.count(), 0)
    await select('desk.base').selectOption({ index: 1 })
    await select('desk.current').selectOption('wxgame-preview-bb4312')
    await current.getByText(blocked).waitFor()
    await button('desk.refresh').click()
    await button('desk.recheck').waitFor()
    await current.getByText(blocked).waitFor()
    assert.equal(await review.count(), 0)
    await recheck('pass')
    await review.waitFor()
    await recheck('slow')
    await button('desk.rechecking').waitFor()
    assert.equal(await review.count(), 0)
    await page.evaluate(() => window.resolveCheck())
    await review.waitFor()
    for (const mode of ['changed', 'hash', 'failed']) {
      await recheck(mode)
      await newest.getByText(copy[mode === 'failed' ? 'desk.checkError' : 'desk.checkMismatch']).waitFor()
      await current.getByText(copy['desk.zipUnknown']).waitFor()
      assert.equal(await current.getByText(copy['desk.verified'], { exact: true }).count(), 0)
      assert.equal(await review.count(), 0)
    }
    await page.evaluate(() => { window.otherHash = true })
    await button('desk.refresh').click()
    await newest.getByText(copy['desk.invalid']).waitFor()
    await current.getByText(copy['desk.verified'], { exact: true }).waitFor()
    assert.equal(await current.getByText(copy['desk.checkError']).count(), 0)
    assert.equal(await review.count(), 0)
    await page.evaluate(() => { window.otherHash = false })
    await button('desk.refresh').click()
    await current.getByText(copy['desk.checkError']).waitFor()
    await recheck('pass')
    await review.waitFor()
    await select('dist.target').selectOption('youtube')
    await see('desk.noBuilds')
    await button('dist.prepare').click()
    await button('dist.copyPrompt').click()
    assert.equal(await page.evaluate(() => window.clipboardText), '创意测试 · Ink Rain')
    await button('desk.romdeck').click()
    await see('desk.pending')
    await checkWidths('romdeck')
    assert.equal(await page.evaluate(() => window.calls.some(c => c.action === 'release-romdeck-refresh')), false)
    await button('desk.liveQuery').click()
    await see('desk.approved')
    await page.evaluate(() => { window.failCheck = true })
    await button('desk.liveQuery').click()
    await see('desk.liveError')
    await see('desk.approved')
    assert.equal((await page.locator('.dsh-release').innerHTML()).includes('PRIVATE_MARKER'), false)
    await page.evaluate(() => { window.noRecords = true })
    await button('desk.refresh').click()
    await see('desk.rdEmpty')
    assert.equal(await button('desk.liveQuery').count(), 0)
    await checkWidths('empty')
    await button('desk.packages').click()
    await select('dist.target').selectOption('wxgame')
    await see('desk.noBuilds')
    await page.evaluate(() => { window.failPrepare = true })
    await button('dist.prepare').click()
    await see('desk.wxFailed')
    assert.equal((await page.locator('.dsh-release').innerHTML()).includes('PRIVATE_MARKER'), false)
    await page.getByRole('button', { name: '← ' + copy['desk.back'] }).click()
    await button('dist.title').waitFor()
    const calls = await page.evaluate(() => window.calls)
    assert.ok(calls.every(c => c.action === 'release-history' || c.action === 'release-check' || c.action === 'release-romdeck-refresh' || (c.action === 'distribute' && c.op === 'prepare')))
    assert.equal(calls.filter(c => c.action === 'release-romdeck-refresh').length, 2)
    assert.deepEqual(requests, [])
    assert.deepEqual(errors, [])
    await page.close()
  }
})
