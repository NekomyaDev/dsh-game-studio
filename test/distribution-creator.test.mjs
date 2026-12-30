import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, symlink, truncate, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { creatorFiles } from '../src/distribution-creator.ts'
import { createProject } from '../src/project.ts'

const jpeg = Buffer.from('ffd8ffe000104a4649460001ffd9', 'hex')
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64')
const model = JSON.stringify({ asset: { version: '2.0' }, scenes: [{}], scene: 0 })
function glb(text) {
  const json = Buffer.from(text.padEnd(Math.ceil(text.length / 4) * 4))
  const header = Buffer.alloc(20)
  header.write('glTF')
  header.writeUInt32LE(2, 4)
  header.writeUInt32LE(20 + json.length, 8)
  header.writeUInt32LE(json.length, 12)
  header.write('JSON', 16)
  return Buffer.concat([header, json])
}

async function project(t) {
  const dir = await mkdtemp(join(tmpdir(), 'dgs-creator-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const manifest = await createProject(dir, { title: '星港', template: 'voxel', orientation: 'landscape', style: 'private-brief' })
  manifest.rules.hearts = 9
  manifest.rules.token = 'private-token'
  manifest.rules.mechanics = 'private-file at /Users/test/secret'
  manifest.slots.hero.label = '飞船'
  return { dir, manifest }
}

test('creator kits use project gameplay and only explicitly selected artwork, with names relative to Handoff.json', async t => {
  const { dir, manifest } = await project(t)
  await mkdir(join(dir, 'assets', 'models'))
  await writeFile(join(dir, 'assets', 'unbound.png'), png)
  await writeFile(join(dir, 'assets', 'private-source.png'), png)
  await writeFile(join(dir, 'assets', 'sky.JPEG'), jpeg)
  await writeFile(join(dir, 'assets', 'models', 'spaceship.glb'), glb(model))
  await writeFile(join(dir, 'assets', 'rock.gltf'), model)
  manifest.slots.hero.file = 'assets/private-source.png'
  manifest.slots.background.file = 'assets/sky.JPEG'
  manifest.creatorModels = { ship: 'assets/models/spaceship.glb', meteor: 'assets/rock.gltf' }
  for (const target of ['youtube', 'meta-horizon', 'playground', 'unity-spark', 'roblox']) {
    const files = await creatorFiles(dir, target, manifest, jpeg)
    const handoff = JSON.parse(files['Creator/Handoff.json'])
    const prompt = files[`Creator/${handoff.prompt}`].toString()
    const hosted = ['youtube', 'meta-horizon'].includes(target)
    assert.equal(handoff.target, target)
    assert.equal(handoff.entry, hosted ? '../game/index.html' : '../index.html')
    assert.equal(handoff.asset_dir, hosted ? null : 'Assets')
    for (const key of ['portal', 'console', 'guide']) assert.match(handoff[key], /^https:\/\//u)
    assert.match(prompt, /星港 · 3D · 横屏/u)
    assert.match(prompt, /飞船/u)
    assert.match(prompt, /hearts = 9/u)
    assert.match(prompt, /shield.seconds = 4/u)
    assert.match(prompt, /WASD/u)
    assert.doesNotMatch(prompt + JSON.stringify(handoff), /private|Users|unbound|spaceship|sky\.JPEG/u)
    assert.deepEqual(files[`Creator/${handoff.preview}`], jpeg)
    const names = hosted ? [] : ['01-hero.png', '02-background.jpg']
    if (['unity-spark', 'roblox'].includes(target)) names.push('03-ship.glb', '04-meteor.gltf')
    assert.deepEqual(handoff.assets, names)
    assert.equal(Object.keys(files).length, names.length + 3)
    for (const name of names) assert.ok(files[`Creator/${handoff.asset_dir}/${name}`].length)
  }
})

test('creator bundle skips unavailable screenshots and unsupported image formats, respects custom game rules', async t => {
  const { dir, manifest } = await project(t)
  manifest.rules = { goal: 'Connect the dots.', controls: 'Tap a tile.', mechanics: 'Match three.', targetScore: 32 }
  const files = await creatorFiles(dir, 'roblox', manifest)
  const handoff = JSON.parse(files['Creator/Handoff.json'])
  assert.equal(handoff.preview, null)
  assert.deepEqual(handoff.assets, [])
  assert.equal(handoff.asset_dir, null)
  assert.deepEqual(Object.keys(files).sort(), ['Creator/Handoff.json', 'Creator/Prompt.txt'])
  assert.match(files['Creator/Prompt.txt'].toString(), /Connect the dots.\nTap a tile.\nMatch three.\ntargetScore = 32/u)
  assert.doesNotMatch(files['Creator/Prompt.txt'].toString(), /WASD/u)
})

test('creator assets reject traversal, linked files and directories, invalid images and oversized models', async t => {
  const { dir, manifest } = await project(t)
  await writeFile(join(dir, 'hidden.png'), png)
  await writeFile(join(dir, 'assets', 'fake.png'), 'secret')
  const paths = ['assets/../hidden.png', '../hidden.png', 'assets/..\\hidden.png', 'assets/fake.png', join(dir, 'hidden.png')]
  if (process.platform !== 'win32') {
    await symlink(join(dir, 'hidden.png'), join(dir, 'assets', 'link.png'))
    await symlink(dir, join(dir, 'assets', 'outside'))
    paths.push('assets/link.png', 'assets/outside/hidden.png')
  }
  for (const file of paths) {
    manifest.slots.hero.file = file
    await assert.rejects(creatorFiles(dir, 'playground', manifest), { code: 'BAD_ASSET' })
  }
  manifest.slots.hero.file = 'assets/hero.svg'
  const file = join(dir, 'assets', 'huge.glb')
  await writeFile(file, '')
  await truncate(file, 64 * 1024 * 1024 + 1)
  manifest.creatorModels = { ship: 'assets/huge.glb' }
  await assert.rejects(creatorFiles(dir, 'unity-spark', manifest), { code: 'TOO_LARGE' })
})

test('Spark and Roblox check JSON and binary glTF for external dependencies, including nested image references', async t => {
  const { dir, manifest } = await project(t)
  for (const ext of ['gltf', 'glb']) {
    const file = `assets/ship.${ext}`
    manifest.creatorModels = { ship: file }
    for (const uri of ['../private.bin', 'https://example.org/image.png', 'file:///Users/test/private']) {
      const text = JSON.stringify({ asset: { version: '2.0' }, images: [{ uri }] })
      await writeFile(join(dir, file), ext === 'glb' ? glb(text) : text)
      for (const target of ['unity-spark', 'roblox']) {
        await assert.rejects(creatorFiles(dir, target, manifest), { code: 'BAD_ASSET' })
      }
    }
    const embedded = JSON.stringify({ asset: { version: '2.0' }, images: [{ uri: 'data:image/png;base64,' + png.toString('base64') }] })
    await writeFile(join(dir, file), ext === 'glb' ? glb(embedded) : embedded)
    const files = await creatorFiles(dir, 'unity-spark', manifest)
    assert.ok(files[`Creator/Assets/01-ship.${ext}`])
  }
})
