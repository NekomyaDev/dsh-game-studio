import assert from 'node:assert/strict'
import { chmod, mkdtemp, readFile, rename, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { crc32, deflateSync } from 'node:zlib'
import { encodePng } from '../src/png.ts'
import { createProject, loadLedger, paths } from '../src/project.ts'
import { StudioError, writeJson } from '../src/util.ts'
import { assertWechatPackage, checkWechatPackage } from '../src/wechat-check.ts'
import { exportWechatProject, uploadWechatProject, writeWechatPackage, WX_MAIN_PACKAGE_LIMIT_BYTES } from '../src/wechat.ts'

async function fixture(t, template = 'collector') {
  const root = await mkdtemp(join(tmpdir(), 'studio-wx-check-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const dir = join(root, 'game')
  const manifest = await createProject(dir, { title: '入口校验', template })
  const outDir = join(dir, 'wx-minigame')
  const file = name => join(outDir, name)
  const check = () => checkWechatPackage(dir, outDir)
  const blocked = async (...codes) => {
    const result = await check()
    assert.equal(result.status, 'blocked')
    for (const code of codes) assert.ok(result.issues.some(issue => issue.code === code), JSON.stringify(result))
  }
  const edit = async callback => {
    const target = file('js/game-assets.js')
    const script = await readFile(target, 'utf8')
    const start = script.indexOf('{\n  "title"')
    const end = script.lastIndexOf(');\n__wxRoot.GAME')
    const game = JSON.parse(script.slice(start, end))
    callback(game)
    await writeFile(target, script.slice(0, start) + JSON.stringify(game, null, 2) + script.slice(end))
  }
  return { dir, root, outDir, manifest, file, check, blocked, edit }
}

const png = Buffer.from(encodePng({ width: 256, height: 256, data: new Uint8Array(256 * 256 * 4).fill(255) }))

test('ordinary export reports the checked images and allows raw SVG or a valid rasterization without changing files', async t => {
  const { dir, outDir, file, check, edit } = await fixture(t)
  const result = await exportWechatProject(dir, { rasterizeSvg: false })
  const pass = { status: 'pass', checkedImages: 4, issues: [] }
  assert.deepEqual(result.wechatCheck, pass)
  await edit(game => { game.assets.hero = 'images/hero.png' })
  await rm(file('images/hero.svg'))
  await writeFile(file('images/hero.png'), png)
  const ledger = await readFile(paths.ledger(dir))
  const before = await readFile(file('js/game-assets.js'))
  assert.deepEqual(await check(), pass)
  assert.deepEqual(await assertWechatPackage(dir, outDir), pass)
  assert.deepEqual(await readFile(paths.ledger(dir)), ledger)
  assert.deepEqual(await readFile(file('js/game-assets.js')), before)
})

test('procedural 3D slots may be absent, first-export custom art must be mapped even before ledger reconciliation', async t => {
  const { dir, manifest, check, blocked, edit } = await fixture(t, 'voxel')
  const ledger = await loadLedger(dir)
  const write = () => writeWechatPackage(dir, manifest, ledger, { rasterizeSvg: false })
  await write()
  assert.deepEqual(await check(), { status: 'pass', checkedImages: 0, issues: [] })

  manifest.slots.hero.file = 'assets/new.png'
  await writeJson(paths.manifest(dir), manifest)
  await writeFile(join(dir, 'assets/new.png'), png)
  await blocked('CUSTOM_FLAG', 'MISSING_TEXTURE')
  await write()
  assert.deepEqual(await check(), { status: 'pass', checkedImages: 1, issues: [] })
  assert.deepEqual(await loadLedger(dir), ledger)
  await edit(game => { game.slots.hero.custom = false })
  await blocked('CUSTOM_FLAG')
})

test('checks slot flags, mappings, byte equality, exact case and unsafe local references', async t => {
  const { dir, file, blocked, edit } = await fixture(t)
  await exportWechatProject(dir, { rasterizeSvg: false })
  await edit(game => {
    game.slots.hero.custom = true
    game.slots.background.tile = false
    game.assets.hero = 'Images/Hero.svg'
    game.assets.enemy = 'images/pickup.svg'
    game.assets.pickup = '../assets/pickup.svg'
    game.bgmTracks = [{ src: 'audio/missing.mp3' }]
  })
  await blocked('CUSTOM_FLAG', 'TILE_FLAG', 'PATH_CASE', 'WRONG_MAPPING', 'WRONG_IMAGE', 'UNSAFE_PATH', 'MISSING_FILE')
  await exportWechatProject(dir, { rasterizeSvg: false })
  await rename(file('images/hero.svg'), file('images/tmp.svg'))
  await rename(file('images/tmp.svg'), file('images/Hero.svg'))
  await blocked('PATH_CASE')
})

test('a stale same-title build, wrong orientation or missing startup dependency is blocked', async t => {
  const { dir, manifest, file, blocked } = await fixture(t)
  await exportWechatProject(dir, { rasterizeSvg: false })
  await writeFile(paths.code(dir), '\n// current revision\n', { flag: 'a' })
  manifest.orientation = 'landscape'
  manifest.rules.duration = 123
  await writeJson(paths.manifest(dir), manifest)
  await rm(file('weapp-adapter.js'))
  await blocked('WRONG_CODE', 'WRONG_RULES', 'WRONG_ORIENTATION', 'MISSING_FILE')
  manifest.title = '另一个项目'
  await writeJson(paths.manifest(dir), manifest)
  await blocked('WRONG_TITLE')
})

test('the output cannot overwrite the source and the package cannot redirect its root or startup dependencies', async t => {
  const { dir, file, blocked } = await fixture(t)
  const source = await readFile(paths.code(dir))
  await assert.rejects(exportWechatProject(dir, { outDir: dir, rasterizeSvg: false }), { code: 'WX_CHECK_FAILED' })
  assert.deepEqual(await readFile(paths.code(dir)), source)
  await exportWechatProject(dir, { rasterizeSvg: false })
  const config = JSON.parse(await readFile(file('project.config.json'), 'utf8'))
  await writeJson(file('project.config.json'), { ...config, miniprogramRoot: '../other' })
  await writeFile(file('game.js'), "\nrequire('../other.js')\n", { flag: 'a' })
  await blocked('UNSAFE_PATH', 'WRONG_ROOT')
})

test('the static checker never evaluates asset scripts or follows symlinks', async t => {
  const { dir, root, outDir, file, blocked } = await fixture(t)
  await exportWechatProject(dir, { rasterizeSvg: false })
  await writeFile(file('js/game-assets.js'), 'globalThis.__wechatCheckExecuted = true\n', { flag: 'a' })
  await blocked('BAD_PAYLOAD')
  assert.equal(globalThis.__wechatCheckExecuted, undefined)
  if (process.platform === 'win32') return
  await symlink(outDir, join(root, 'linked'), 'dir')
  assert.equal((await checkWechatPackage(dir, join(root, 'linked'))).issues[0].code, 'UNSAFE_PATH')
  await symlink(dir, file('linked'), 'dir')
  await blocked('UNSAFE_PATH')
  await rm(file('linked'))
  await rm(join(dir, 'assets/hero.svg'))
  await symlink(file('images/hero.svg'), join(dir, 'assets/hero.svg'))
  await blocked('UNSAFE_PATH')
  await assert.rejects(exportWechatProject(dir, { rasterizeSvg: false }), { code: 'WX_CHECK_FAILED' })
})

// Valid CRCs and zlib streams make sure the pixel checks go beyond a PNG signature or chunk scan.
function chunk(tag, data) {
  const result = Buffer.alloc(12 + data.length)
  result.writeUInt32BE(data.length)
  result.write(tag, 4)
  data.copy(result, 8)
  result.writeUInt32BE(crc32(result.subarray(4, -4)), result.length - 4)
  return result
}

function indexedPng(row) {
  return Buffer.concat([
    png.subarray(0, 8),
    chunk('IHDR', Buffer.from([0, 0, 0, 1, 0, 0, 0, 1, 8, 3, 0, 0, 0])),
    chunk('PLTE', Buffer.alloc(3)),
    chunk('IDAT', deflateSync(Buffer.from(row))),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

test('PNG checks include CRC, truncation, trailing bytes, exact inflate length, scanline filters and palette indices', async t => {
  const { dir, file, check, blocked } = await fixture(t)
  await exportWechatProject(dir, { rasterizeSvg: false })
  const cover = file('images/share-cover.png')
  await writeFile(cover, indexedPng([0, 0]))
  assert.equal((await check()).status, 'pass')
  const badCrc = Buffer.from(png)
  badCrc[30] ^= 1
  for (const broken of [png.subarray(0, 8), png.subarray(0, -1), badCrc, Buffer.concat([png, Buffer.from('junk')]),
    indexedPng([0]), indexedPng([0, 0, 0]), indexedPng([5, 0]), indexedPng([0, 1])]) {
    await writeFile(cover, broken)
    await blocked('BAD_PNG')
  }
  const unknown = Buffer.concat([png.subarray(0, 33), chunk('XABC', Buffer.alloc(0)), png.subarray(33)])
  await writeFile(cover, unknown)
  const issue = (await check()).issues[0]
  assert.equal(issue.code, 'PNG_UNCHECKED')
  assert.match(issue.message, /XABC/u)
  await writeFile(cover, badCrc)
  await assert.rejects(exportWechatProject(dir, { rasterizeSvg: false }), error =>
    error instanceof StudioError && error.code === 'WX_CHECK_FAILED' && error.message.includes('BAD_PNG'))
})

test('a damaged source PNG cannot pass simply because the package is a byte-for-byte copy', async t => {
  const { dir, manifest, blocked } = await fixture(t)
  manifest.slots.hero.file = 'assets/hero.png'
  await writeJson(paths.manifest(dir), manifest)
  await writeFile(join(dir, 'assets/hero.png'), png.subarray(0, 8))
  await assert.rejects(exportWechatProject(dir, { rasterizeSvg: false }), { code: 'WX_CHECK_FAILED' })
  await blocked('BAD_PNG')
})

test('ordinary rechecks use the same 4 MiB main-package boundary as export', async t => {
  const { dir, check, file, blocked } = await fixture(t)
  const { packageBytes } = await exportWechatProject(dir, { rasterizeSvg: false })
  const space = WX_MAIN_PACKAGE_LIMIT_BYTES - packageBytes
  await writeFile(file('notes.md'), 'local draft')
  await writeFile(file('large.bin'), Buffer.alloc(space))
  assert.equal((await check()).status, 'pass')
  await writeFile(file('large.bin'), Buffer.alloc(space + 1))
  await blocked('WX_PACKAGE_TOO_LARGE')
})

test('ordinary upload stops before CLI discovery and AppID edits, preserving version, AppID and size errors', async t => {
  const { dir, root, file } = await fixture(t)
  const { packageBytes } = await exportWechatProject(dir, { rasterizeSvg: false })
  const cliPath = join(root, 'wechatide-mock')
  const marker = join(root, 'called')
  await writeFile(cliPath, `#!/usr/bin/env node\nrequire('node:fs').writeFileSync(${JSON.stringify(marker)}, 'called')\n`)
  await chmod(cliPath, 0o755)
  const config = await readFile(file('project.config.json'))
  const hero = file('images/hero.svg')
  const heroBytes = (await stat(hero)).size
  await rm(hero)
  const upload = options => uploadWechatProject(dir, { cliPath, version: '1.0.0', ...options })
  await assert.rejects(upload({ version: 'bad' }), { code: 'WX_BAD_VERSION' })
  await assert.rejects(upload({}), { code: 'WX_BAD_APPID' })
  const opts = { appid: 'wx1234567890abcdef' }
  await assert.rejects(upload(opts), error => error.code === 'WX_CHECK_FAILED' && error.message.includes('images/hero.svg'))
  assert.deepEqual(await readFile(file('project.config.json')), config)
  // The original directory fits exactly. The prospective AppID override adds a few bytes.
  await writeFile(file('large.bin'), Buffer.alloc(WX_MAIN_PACKAGE_LIMIT_BYTES - packageBytes + heroBytes))
  await assert.rejects(upload(opts), { code: 'WX_PACKAGE_TOO_LARGE' })
  assert.deepEqual(await readFile(file('project.config.json')), config)
  await assert.rejects(stat(marker), { code: 'ENOENT' })
})
