import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import vm from 'node:vm'
import { chromium } from 'playwright-core'
import { distributeGame } from '../src/distribution.ts'
import { createProject, paths } from '../src/project.ts'
import { sha256, writeJson } from '../src/util.ts'
import { exportWechatProject } from '../src/wechat.ts'
import { readStudioZip } from '../src/zip.ts'

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64')
const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"><circle cx="16" cy="16" r="8"/></svg>')

async function fixture(t, template, edit) {
  const root = await mkdtemp(join(tmpdir(), 'studio-art-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  for (const key of ['HOME', 'USERPROFILE']) {
    const previous = process.env[key]
    process.env[key] = root
    t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous })
  }
  // Exercise the offline SVG fallback so we can compare the exact bytes even on hosts with Chrome.
  t.mock.method(chromium, 'launch', async () => { throw new Error('No browser in this fixture') })
  const dir = join(root, 'game')
  const manifest = await createProject(dir, { title: 'New art', template })
  if (edit === 'relinked') {
    manifest.slots.hero.file = 'assets/new-hero.png'
    await writeJson(paths.manifest(dir), manifest)
    await writeFile(join(dir, manifest.slots.hero.file), png)
  } else if (edit === 'overwritten') {
    await writeFile(join(dir, manifest.slots.hero.file), svg)
  }
  const prepare = async target => {
    const info = await distributeGame(root, { op: 'prepare', path: 'game', target })
    return readStudioZip(await readFile(info.file))
  }
  return { dir, prepare }
}

// Include new files as well as changes to game code, previews, ledger, history and snapshots.
async function projectState(dir, prefix = '') {
  const files = {}
  for (const item of await readdir(join(dir, prefix), { withFileTypes: true })) {
    if (!prefix && item.name === 'export') continue
    const path = join(prefix, item.name)
    if (item.isDirectory()) Object.assign(files, await projectState(dir, path))
    else files[path] = sha256(await readFile(join(dir, path)))
  }
  return files
}

function wxGame(script) {
  const GameGlobal = {}
  vm.runInNewContext(script.toString(), { GameGlobal })
  return GameGlobal.GAME
}

function webGame(html) {
  return JSON.parse(html.toString().match(/window\.GAME=(\{.*?\});<\/script>/u)[1])
}

for (const template of ['voxel', 'collector']) {
  for (const edit of ['relinked', 'overwritten']) {
    test(`${template} distribution picks up ${edit} hero art before the first build without touching the project`, async t => {
      const { dir, prepare } = await fixture(t, template, edit)
      await mkdir(join(dir, 'dist'))
      await writeFile(paths.artifact(dir), 'existing preview')
      await writeFile(paths.state(dir), '{}')
      const before = await projectState(dir)
      const wx = await prepare('wxgame')
      assert.deepEqual(await projectState(dir), before)
      const web = await prepare('taptap')
      assert.deepEqual(await projectState(dir), before)

      const expected = edit === 'relinked' ? png : svg
      const game = wxGame(wx['js/game-assets.js'])
      const html = webGame(web['game/index.html'])
      assert.deepEqual({ wechat: game.slots.hero.custom, web: html.slots.hero.custom }, { wechat: true, web: true })
      assert.equal(game.slots.enemy.custom, false)
      assert.deepEqual(wx[game.assets.hero], expected)
      assert.equal(Object.keys(game.assets).length, template === 'voxel' ? 1 : 4)
      assert.equal(html.slots.enemy.custom, false)
      assert.equal(html.assets.hero.split(',')[1], expected.toString('base64'))
    })
  }
}

test('unmodified voxel art remains procedural in the WeChat ZIP and Web game', async t => {
  const { prepare } = await fixture(t, 'voxel')
  const wx = await prepare('wxgame')
  const game = wxGame(wx['js/game-assets.js'])
  assert.equal(game.slots.hero.custom, false)
  assert.deepEqual(Object.keys(game.assets), [])
  assert.ok(!Object.keys(wx).some(name => name.startsWith('images/')))
  const web = await prepare('taptap')
  assert.equal(webGame(web['game/index.html']).slots.hero.custom, false)
})

test('regular WeChat export uses the new voxel hero in both outputs on its first call', async t => {
  const { dir } = await fixture(t, 'voxel', 'relinked')
  const { outDir } = await exportWechatProject(dir, { rasterizeSvg: false })
  const game = wxGame(await readFile(join(outDir, 'js/game-assets.js')))
  const html = webGame(await readFile(paths.artifact(dir)))
  assert.deepEqual({ wechat: game.slots.hero.custom, web: html.slots.hero.custom }, { wechat: true, web: true })
  assert.deepEqual(await readFile(join(outDir, game.assets.hero)), png)
  assert.equal(html.assets.hero, 'data:image/png;base64,' + png.toString('base64'))
})
