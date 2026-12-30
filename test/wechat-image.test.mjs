import assert from 'node:assert/strict'
import test from 'node:test'
import vm from 'node:vm'
import { renderWeappAdapterSource } from '../src/wechat.ts'

function adapter(createImage, GameGlobal = {}) {
  const wx = { createCanvas: () => ({}), createImage, getDeviceInfo: () => ({ platform: 'windows' }) }
  vm.runInNewContext(renderWeappAdapterSource(), { wx, GameGlobal, setTimeout, clearTimeout })
  return GameGlobal
}

test('WeChat image proxies keep their identity and native listeners without any writes', () => {
  const writes = []
  const native = { onload: null, onerror: null, addEventListener() {}, removeEventListener() {}, decode() {} }
  const img = new Proxy(native, {
    set(_, key) { writes.push(key); return false },
    defineProperty(_, key) { writes.push(key); return false },
  })
  const root = adapter(() => img)
  assert.equal(new root.Image(), img)
  assert.equal(root.document.createElement('img'), img)
  assert.equal(root.document.createElementNS('', 'image'), img)
  assert.deepEqual(writes, [])
})

test('a callback-only image still loads when the host rejects optional properties', () => {
  for (const sealed of [false, true]) {
    let loaded = 0
    const raw = { onload: null, onerror: null, set src(url) { this.onload(url) } }
    if (sealed) Object.preventExtensions(raw)
    const img = new Proxy(raw, {
      set(target, key, value) { return Object.hasOwn(target, key) && Reflect.set(target, key, value) },
      defineProperty() { return false },
    })
    const root = adapter(() => img)
    const image = new root.Image()
    assert.equal(image, img)
    image.onload = url => { assert.equal(url, 'hero.png'); loaded++ }
    image.src = 'hero.png'
    assert.equal(loaded, 1)
  }
})

test('image shims support Three.js style listeners, direct callbacks, removal and decode', async () => {
  for (const accessor of [false, true]) {
    const slots = {}
    const raw = { width: 64, height: 32 }
    if (accessor) {
      for (const key of ['onload', 'onerror']) Object.defineProperty(raw, key, {
        configurable: true, set(fn) { slots[key] = fn }, get() { return slots[key] },
      })
    }
    const img = new Proxy(raw, {
      set(target, key, value) {
        if (['addEventListener', 'removeEventListener', 'decode'].includes(key)) return false
        return Reflect.set(target, key, value)
      },
    })
    const root = adapter(() => img)
    const image = root.document.createElementNS('', 'img')
    assert.equal(image, img)
    const calls = []
    const removed = () => calls.push('removed')
    function loaded() { assert.equal(this, img); calls.push('listener') }
    image.addEventListener('load', removed)
    image.removeEventListener('load', removed)
    image.addEventListener('load', loaded)
    image.addEventListener('load', loaded)
    image.onload = () => calls.push('callback')
    const decoded = image.decode()
    ;(accessor ? slots : img).onload({})
    await decoded
    assert.deepEqual(calls.sort(), ['callback', 'listener'])
    image.removeEventListener('load', loaded)
    ;(accessor ? slots : img).onload({})
    assert.equal(calls.length, 3)
    assert.equal(image.naturalWidth, 64)
  }
})

test('decode rejects on error and does not replace an existing error handler', async () => {
  const root = adapter(() => ({}))
  const image = new root.Image()
  let failed = 0
  image.onerror = () => failed++
  const decoded = image.decode()
  image.onerror(new Error('bad png'))
  await assert.rejects(decoded, /bad png/u)
  assert.equal(failed, 1)
})

test('wx.createImage using the browser constructor does not recurse or replace native events', () => {
  class NativeImage { addEventListener() {} removeEventListener() {} }
  const root = adapter(() => new root.Image(), { Image: NativeImage })
  const image = new root.Image()
  assert.ok(image instanceof NativeImage)
  assert.equal(image.addEventListener, NativeImage.prototype.addEventListener)
})

test('voxel custom ground and hero textures work with callback-only WeChat images', async () => {
  const { readFile } = await import('node:fs/promises')
  const vendor = await readFile(new URL('../plugins/game-studio/vendor/three.js', import.meta.url), 'utf8')
  const source = await readFile(new URL('../template/voxel/game.js', import.meta.url), 'utf8')
  const loaded = []
  const createImage = () => Object.preventExtensions({
    width: 32, height: 32, onload: null, onerror: null,
    set src(url) { loaded.push(url); this.onload() },
  })
  const context = { createRadialGradient: () => ({ addColorStop() {} }), fillRect() {} }
  const wx = { createImage, createCanvas: () => ({ getContext: () => context }) }
  const root = {}
  vm.runInNewContext(renderWeappAdapterSource(), { wx, GameGlobal: root, setTimeout, clearTimeout })
  vm.runInNewContext(vendor, { window: root, document: root.document, console })
  const THREE = root.THREE
  const textures = []
  class Texture extends THREE.Texture {
    constructor(...args) { super(...args); textures.push(this) }
  }
  class WebGLRenderer {
    shadowMap = {}
    setPixelRatio() {}
    setClearColor() {}
    setSize() {}
  }
  root.THREE = { ...THREE, WebGLRenderer, Texture }
  root.GAME = {
    isWeChatMiniGame: true,
    slots: { hero: { custom: true }, background: { custom: true } },
    assets: { hero: 'hero.png', background: 'ground.png' },
  }
  vm.runInNewContext(source, {
    wx, window: root, document: root.document, requestAnimationFrame() {}, setTimeout() {}, performance,
  })
  assert.deepEqual(loaded.sort(), ['ground.png', 'hero.png'])
  assert.equal(textures.length, 2)
  assert.ok(textures.every(t => t.version > 0 && t.image.width === 32))
})
