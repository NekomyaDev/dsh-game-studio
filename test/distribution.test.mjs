import assert from 'node:assert/strict'
import { link, mkdtemp, mkdir, readFile, readdir, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import test from 'node:test'
import { GameStudioMcpServer } from '../lib/mcp-server.js'
import { packageZip } from '../src/distribution-package.ts'
import { launchBrowser } from '../src/playtest.ts'
import { createProject } from '../src/project.ts'
import { sha256 } from '../src/util.ts'
import { readStudioZip } from '../src/zip.ts'

const channels = ['douyin', 'xiaohongshu', 'wxgame', 'btoy', 'taptap']
const creators = ['youtube', 'playground', 'unity-spark', 'roblox', 'meta-horizon']
const posix = { skip: process.platform === 'win32' && 'POSIX shell or symlink fixture' }

async function setup(t, template = 'collector') {
  const root = await mkdtemp(join(tmpdir(), 'studio distribution-'))
  t.after(() => rm(root, { force: true, recursive: true }))
  const server = new GameStudioMcpServer({ defaultCwd: root })
  const dir = join(root, 'game')
  const cli = join(root, 'fake-cli')
  for (const [key, value] of Object.entries({
    HOME: root, USERPROFILE: root,
    ...Object.fromEntries(channels.map(id => [`GAME_STUDIO_${id.toUpperCase()}_CLI`, cli])),
  })) {
    const old = process.env[key]
    process.env[key] = value
    t.after(() => { if (old === undefined) delete process.env[key]; else process.env[key] = old })
  }
  await createProject(dir, { title: 'Demo & <rain> $&', template, orientation: 'landscape' })
  const run = async args => (await server.executeTool('game_studio_distribute', { path: 'game', ...args })).structuredContent
  const prepare = (target, args) => run({ op: 'prepare', target, ...args })
  const upload = (info, args) => run({ op: 'upload', target: info.target, build: info.build, confirm: true, ...args })
  return { root, dir, cli, run, prepare, upload }
}

test('built MCP packages all ten targets with fresh code, isolated profiles and only selected inputs', async t => {
  const { dir, run, prepare, upload } = await setup(t)
  const list = await run({})
  assert.deepEqual(list.targets.map(item => item.id), [...channels, ...creators])
  await mkdir(join(dir, 'dist'))
  await writeFile(join(dir, 'dist/index.html'), 'stale HTML')
  await writeFile(join(dir, 'dist/private.pem'), 'private-data')
  await writeFile(join(dir, 'assets/private.txt'), 'private-data')
  await mkdir(join(dir, 'wx-minigame'))
  await writeFile(join(dir, 'wx-minigame/wx-config.js'), 'private-data')
  for (const { id } of list.targets) {
    const info = await prepare(id)
    assert.equal(info.state, 'prepared')
    assert.equal(info.installed ?? false, false)
    assert.equal(info.orientation, 'landscape')
    const bytes = await readFile(info.file)
    assert.equal(bytes.length, info.bytes)
    assert.equal(sha256(bytes), info.sha256)
    const files = readStudioZip(bytes)
    assert.equal(Object.keys(files).length, info.fileCount)
    assert.equal(Object.values(files).reduce((n, file) => n + file.length, 0), info.expanded)
    for (const file of Object.values(files)) {
      assert.ok(!file.includes('private-data') && !file.includes('stale HTML') && !file.includes('romdeck:score'))
    }
    if (id === 'wxgame') {
      assert.equal(JSON.parse(files['project.config.json']).appid, 'touristappid')
      assert.equal(JSON.parse(files['game.json']).deviceOrientation, 'landscape')
      assert.ok(files['game.js'] && files['weapp-adapter.js'])
      assert.ok(!Object.keys(files).some(file => file.startsWith('.') || file.endsWith('.md')))
    } else {
      const index = files[id === 'taptap' ? 'game/index.html' : 'index.html']
      assert.deepEqual(await readFile(info.entry), index)
      if (id === 'taptap') assert.deepEqual(Object.keys(files), ['game/index.html'])
      if (['btoy', 'xiaohongshu'].includes(id)) {
        assert.ok(!index.includes('<script>'))
        assert.ok(index.includes('Demo &amp; &lt;rain&gt; $&amp;'))
        assert.ok(files['scripts/game-1.js'].includes('window.GAME='))
      }
    }
    if (creators.includes(id)) {
      const handoff = JSON.parse(await readFile(join(info.creatorDir, 'Handoff.json')))
      assert.equal(handoff.target, id)
      assert.equal(join(info.creatorDir, handoff.entry), info.entry)
      assert.equal(!!files['Creator/Prompt.txt'], !['youtube', 'meta-horizon'].includes(id))
      await assert.rejects(upload(info), { code: 'MANUAL_IMPORT' })
    }
  }
  assert.equal(await readFile(join(dir, 'wx-minigame/wx-config.js'), 'utf8'), 'private-data')
  assert.equal(await readFile(join(dir, 'dist/index.html'), 'utf8'), 'stale HTML')
})

test('WeChat includes selected music and rejects unrelated files in the track list', async t => {
  const { dir, prepare } = await setup(t, 'voxel')
  const tracks = join(dir, 'assets/bgm-tracks.json')
  await writeFile(join(dir, 'assets/track.mp3'), 'music')
  await writeFile(tracks, JSON.stringify([{ file: 'track.mp3' }]))
  const info = await prepare('wxgame')
  assert.equal(readStudioZip(await readFile(info.file))['audio/track.mp3'].toString(), 'music')
  await writeFile(join(dir, 'assets/key.pem'), 'private-data')
  await writeFile(tracks, JSON.stringify([{ file: 'key.pem' }]))
  await assert.rejects(prepare('wxgame'), { code: 'BAD_ASSET' })
  assert.deepEqual(await readdir(join(dir, 'export')), [info.build])
})

test('RedNote and Toy preserve large scripts with a Chinese title and astral characters', async t => {
  const { dir, prepare } = await setup(t)
  const manifest = JSON.parse(await readFile(join(dir, 'game.json'), 'utf8'))
  manifest.title = '游戏 🍉𠮷'
  manifest.rules.payload = '开头' + 'a'.repeat(11 * 1024 * 1024) + '𠮷🍉结尾'
  await writeFile(join(dir, 'game.json'), JSON.stringify(manifest))
  const code = '// 第二段 🍉\r\nwindow.play = true\n'
  await writeFile(join(dir, 'game.js'), code)
  for (const target of ['xiaohongshu', 'btoy']) {
    const info = await prepare(target)
    assert.equal(info.state, 'prepared')
    const files = readStudioZip(await readFile(info.file))
    const page = files['index.html'].toString()
    assert.ok(page.includes('<title>' + manifest.title + '</title>'))
    assert.ok(!page.includes('<script>'))
    assert.deepEqual([...page.matchAll(/<script src="\.\/scripts\/([^"]+)"><\/script>/gu)].map(m => m[1]),
      ['game-1.js', 'game-2.js', 'ready.js'])
    const data = JSON.parse(files['scripts/game-1.js'].toString().slice('window.GAME='.length, -1))
    assert.equal(data.rules.payload, manifest.rules.payload)
    assert.equal(files['scripts/game-2.js'].toString(), code)
  }
})

test('RedNote and Toy start a fresh 3D game offline with relative external scripts', { timeout: 30000 }, async t => {
  const { prepare } = await setup(t, 'voxel')
  let browser
  try { ({ browser } = await launchBrowser()) }
  catch (error) {
    if (error.code === 'NO_BROWSER') return t.skip(error.message)
    throw error
  }
  t.after(() => browser.close())
  for (const target of ['xiaohongshu', 'btoy']) {
    const info = await prepare(target)
    const page = await browser.newPage({ viewport: { width: 680, height: 390 } })
    const errors = []
    page.on('pageerror', err => errors.push(err.message))
    await page.route(/^https?:/u, route => { errors.push(route.request().url()); return route.abort() })
    await page.goto(pathToFileURL(info.entry).href)
    if (await page.evaluate(() => window.__gameState?.().renderer === 'none')) return t.skip('WebGL unavailable')
    await page.waitForFunction(() => !document.querySelector('#studio-loader') && window.__gameState?.().phase === 'title', null, { timeout: 5000 })
    // The voxel template ignores restarts during the first 600 ms on the title screen.
    await page.waitForFunction(start => performance.now() - start > 650, await page.evaluate(() => performance.now()))
    await page.keyboard.press('Space')
    await page.waitForFunction(() => window.__gameState?.().phase === 'playing', null, { timeout: 5000 })
    assert.deepEqual(errors, [])
    await page.close()
  }
})

test('only approved, unchanged builds can be uploaded once, even in a race', posix, async t => {
  const { root, cli, prepare, upload } = await setup(t)
  const log = join(root, 'calls')
  await writeFile(cli, `#!${process.execPath}
const fs = require('node:fs')
const zip = fs.readFileSync('btoy.zip')
fs.appendFileSync(${JSON.stringify(log)}, require('node:crypto').createHash('sha256').update(zip).digest('hex') + '\\n')
console.log(JSON.stringify({ preview_url:'https://www.bilibili.com/toy/demo/', token:'private-data' }))`, { mode: 0o700 })
  const info = await prepare('btoy')
  assert.equal(info.installed, true)
  await assert.rejects(upload(info, { confirm: 'true' }), { code: 'CONFIRM_REQUIRED' })
  await assert.rejects(upload(info, { target: 'wxgame' }), { code: 'BAD_BUILD' })
  await assert.rejects(upload(info, { appid: '1' }), { code: 'BAD_PROFILE' })
  await assert.rejects(upload(info, { build: 'btoy-../fake' }), { code: 'BAD_BUILD' })
  const zip = await readFile(info.file)
  const other = Buffer.from(zip)
  other[48] ^= 1
  await writeFile(info.file, other)
  await writeFile(join(info.outDir, 'build.json'), JSON.stringify({ ...info, sha256: sha256(other) }))
  await assert.rejects(upload(info), { code: 'PACKAGE_CHANGED' })
  await writeFile(info.file, zip)
  await writeFile(info.entry, 'modified preview')
  await assert.rejects(readFile(log), { code: 'ENOENT' })
  const results = await Promise.allSettled([upload(info), upload(info)])
  const ok = results.find(r => r.status === 'fulfilled').value
  assert.equal(ok.state, 'preview')
  assert.deepEqual(ok.receipt, { preview_url: 'https://www.bilibili.com/toy/demo/' })
  assert.equal(results.find(r => r.status === 'rejected').reason.code, 'ALREADY_ATTEMPTED')
  await assert.rejects(upload(info), { code: 'ALREADY_ATTEMPTED' })
  assert.equal(await readFile(log, 'utf8'), info.sha256 + '\n')
})

test('verified WeChat ZIP is staged without edits or credentials. Ambiguous attempts fail closed', posix, async t => {
  const { root, cli, prepare, upload, run } = await setup(t, 'voxel')
  const appid = 'wx0123456789abcdef'
  const version = '1.2.3'
  await writeFile(cli, `#!${process.execPath}
const fs = require('node:fs')
const args = process.argv
const dir = args[args.indexOf('--project') + 1]
if (fs.existsSync(dir + '/private.pem') || JSON.parse(fs.readFileSync(dir + '/project.config.json')).appid !== '${appid}') process.exit(1)
fs.writeFileSync(args[args.indexOf('--info-output') + 1], '{"size":321,"secret":"hidden"}')`, { mode: 0o700 })
  const info = await prepare('wxgame', { appid, version })
  await writeFile(join(info.entry, 'private.pem'), 'not for upload')
  await writeFile(join(info.entry, 'project.config.json'), '{}')
  const check = await run({ op: 'check', target: 'wxgame', build: info.build })
  assert.equal(check.status, 'pass')
  assert.equal(check.sha256, info.sha256)
  assert.deepEqual((await upload(info)).receipt, { size: 321 })
  const history = await run({ op: 'history', target: 'wxgame' })
  assert.equal(history.builds[0].state, 'uploaded')
  assert.equal(history.builds[0].version, version)
  assert.equal(history.builds[0].wechatCheck.status, 'pass')
  assert.ok(!JSON.stringify(history).includes(appid))
  const unknown = await prepare('btoy')
  await writeFile(cli, '#!/bin/sh\necho "{}"\n')
  await assert.rejects(upload(unknown), { code: 'NO_RECEIPT' })
  await assert.rejects(upload(unknown), { code: 'ALREADY_ATTEMPTED' })
  assert.equal((await run({ op: 'history', target: 'btoy' })).builds[0].state, 'attempted')
  const records = await readdir(join(root, '.dsh-game-studio/distribution'), { recursive: true })
  assert.ok(!records.some(path => path.includes('stage-') || path.includes('check-')))
})

test('WeChat checks block a stale package before contacting a CLI or consuming approval', posix, async t => {
  const { dir, root, cli, prepare, upload, run } = await setup(t, 'voxel')
  const marker = join(root, 'cli-started')
  await writeFile(cli, `#!${process.execPath}\nrequire('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ran')`, { mode: 0o700 })
  const info = await prepare('wxgame', { appid: 'wx0123456789abcdef', version: '2.3.4' })
  const source = await readFile(join(dir, 'game.js'))
  await writeFile(join(dir, 'game.js'), 'window.differentGame = true')
  const inspect = () => run({ op: 'check', target: 'wxgame', build: info.build })
  const report = await inspect()
  assert.equal(report.status, 'blocked')
  assert.ok(report.issues.some(x => x.code === 'WRONG_CODE'))
  await assert.rejects(upload(info), { code: 'WX_CHECK_FAILED' })
  await assert.rejects(readFile(marker), { code: 'ENOENT' })
  assert.equal((await run({ op: 'history', target: 'wxgame' })).builds[0].state, 'prepared')
  await writeFile(join(dir, 'game.js'), source)
  assert.equal((await inspect()).status, 'pass')
  await writeFile(info.file, 'stale ZIP')
  await assert.rejects(inspect(), { code: 'PACKAGE_CHANGED' })
  assert.equal((await run({ op: 'history', target: 'wxgame' })).builds[0].integrity, 'changed')
  await assert.rejects(run({ op: 'check', target: 'taptap' }), { code: 'BAD_TARGET' })
  await assert.rejects(run({ op: 'prepare', target: 'romdeck' }), { code: 'BAD_TARGET' })
})

test('history, check, prepare and upload use the same private ticket boundary', posix, async t => {
  const { root, dir, run, prepare, upload } = await setup(t, 'voxel')
  const target = 'wxgame'
  const info = await prepare(target)
  const base = join(root, '.dsh-game-studio/distribution')
  const original = join(base, sha256(info.project), info.build + '.json')
  async function untrusted() {
    assert.equal((await run({ op: 'history', target })).builds[0].state, 'local')
    await assert.rejects(run({ op: 'check', target, build: info.build }), { code: 'BAD_BUILD' })
    await assert.rejects(upload(info), { code: 'BAD_BUILD' })
  }
  const linked = join(dir, 'linked.json')
  await link(original, linked)
  await untrusted()
  await rm(linked)
  await writeFile(original, JSON.stringify({ ...info, file: join(dir, 'other.zip') }))
  await untrusted()
  await writeFile(original, JSON.stringify(info))
  await rename(base, join(dir, 'private-copy'))
  await symlink(join(dir, 'private-copy'), base)
  await untrusted()
  await assert.rejects(prepare(target), { code: 'BAD_PATH' })
  assert.deepEqual(await readdir(join(dir, 'private-copy', sha256(info.project))), [info.build + '.json'])
})

test('IDs are target-specific. Creator exports never imply a Place save', async t => {
  const { run, dir, prepare, upload } = await setup(t)
  await assert.rejects(run({ target: 'unknown', op: 'prepare' }), { code: 'BAD_TARGET' })
  await assert.rejects(run({ op: 'release' }), { code: 'BAD_OPERATION' })
  await assert.rejects(prepare('taptap', { devId: '--help' }), { code: 'BAD_PROFILE' })
  await assert.rejects(prepare('wxgame', { appid: '123' }), { code: 'BAD_PROFILE' })
  await assert.rejects(prepare('btoy', { place: 'Level.rbxl' }), { code: 'BAD_PROFILE' })
  await assert.rejects(upload(await prepare('taptap')), { code: 'BAD_PROFILE' })
  await writeFile(join(dir, 'Level.rbxlx'), '<roblox version="4"></roblox>')
  const info = await prepare('roblox', { place: 'Level.rbxlx', appid: '123' })
  assert.equal(info.upload, 'place-save-only')
  assert.deepEqual(Object.keys(readStudioZip(await readFile(info.file))), ['Place.rbxlx'])
})

test('reject unsafe paths, links, duplicate names and over-budget entries', posix, async t => {
  const { dir, root, prepare } = await setup(t)
  await symlink(root, join(dir, 'export'))
  await assert.rejects(prepare('douyin'), { code: 'BAD_PATH' })
  await rm(join(dir, 'export'))
  const slot = join(dir, 'assets/hero.svg')
  await rm(slot)
  await symlink(join(dir, 'game.json'), slot)
  await assert.rejects(prepare('btoy'), { code: 'BAD_PATH' })
  assert.deepEqual(await readdir(join(dir, 'export')), [])
  const tiny = Buffer.from('hello')
  for (const files of [{ '../etc': tiny }, { 'abc\\xyz': tiny }, { A: tiny, a: tiny }]) {
    assert.throws(() => packageZip('wxgame', files), { code: 'BAD_PACKAGE' })
  }
  assert.throws(() => packageZip('btoy', { 'index.html': Buffer.alloc(1_000_001) }), { code: 'TOO_LARGE' })
  assert.throws(() => packageZip('xiaohongshu', { 'index.html': Buffer.alloc(31 * 1024 * 1024) }), { code: 'TOO_LARGE' })
  assert.throws(() => packageZip('unity-spark', Object.fromEntries(Array.from({ length: 51 }, (_, i) => [String(i), tiny]))), { code: 'TOO_LARGE' })
})
