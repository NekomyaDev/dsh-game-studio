import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import vm from 'node:vm'
import * as THREE from 'three'
import { renderWeappAdapterSource } from '../src/wechat.ts'

const source = await readFile(new URL('../template/voxel/game.js', import.meta.url), 'utf8')

// Run the real template, input adapter, Three.js meshes, materials and textures.
// Record text and draw passes instead of requiring a browser or a graphics device.
function game(rules = {}, wechat = true) {
  const root = {}, events = {}, dom = [], renders = []
  let now = 0, callback, layer, camera
  let metrics = { windowWidth: 390, windowHeight: 844, pixelRatio: 2, statusBarHeight: 47 }
  let capsule = { left: 291, top: 51, width: 87, bottom: 83 }
  const wx = {
    getWindowInfo: () => metrics,
    getMenuButtonBoundingClientRect: () => capsule,
    onTouchStart: fn => { events.start = fn },
    onTouchMove: fn => { events.move = fn },
    onTouchEnd: fn => { events.end = fn },
    onTouchCancel: fn => { events.cancel = fn },
    onWindowResize: fn => { events.resize = fn },
    onHide: fn => { events.hide = fn },
    onShow: fn => { events.show = fn },
    createCanvas() {
      const labels = []
      const ctx = {
        createRadialGradient: () => ({ addColorStop() {} }),
        clearRect() { labels.length = 0 },
        fillRect() {}, beginPath() {}, fill() {}, stroke() {}, roundRect() {},
        save() {}, restore() {}, scale() {},
        measureText: value => ({ width: value.length * 10 }),
        fillText(value) { labels.push(value) },
      }
      return { labels, getContext(type) { assert.equal(type, '2d'); return ctx } }
    },
  }
  vm.runInNewContext(renderWeappAdapterSource(), { wx, GameGlobal: root, setTimeout, clearTimeout })
  const create = root.document.createElement
  root.document.createElement = tag => {
    const el = create(tag)
    if (tag !== 'canvas') dom.push(el)
    return el
  }
  let renderers = 0
  class WebGLRenderer {
    shadowMap = {}
    autoClear = true
    constructor({ canvas }) {
      renderers++
      assert.equal(canvas, root.__screenCanvas)
    }
    setPixelRatio() {}
    setClearColor() {}
    setSize() {}
    render(scene, view) {
      renders.push([view.type, this.autoClear])
      if (view.isOrthographicCamera) { layer = scene; camera = view }
    }
  }
  root.THREE = { ...THREE, WebGLRenderer }
  root.GAME = { title: '星光方岛', isWeChatMiniGame: wechat, safeArea: root.__wxSafeArea, rules }
  vm.runInNewContext(source, {
    wx, window: root, document: root.document, performance: { now: () => now },
    requestAnimationFrame(fn) { callback = fn }, setTimeout() {},
  })
  function frame(ms = 16) { now += ms; callback(now) }
  function touch(type, x = 195, y = 420) {
    const changedTouches = [{ identifier: 0, clientX: x, clientY: y }]
    events[type]({ changedTouches, touches: type === 'end' || type === 'cancel' ? [] : changedTouches })
  }
  function landscape() {
    metrics = { ...metrics, windowWidth: 844, windowHeight: 390, safeArea: { left: 44, right: 800, top: 0, bottom: 369 } }
    capsule = { left: 745, top: 12, width: 87, bottom: 44 }
    events.resize(metrics)
  }
  const visible = () => layer.children.filter(mesh => mesh.visible)
  const labels = () => visible().flatMap(mesh => mesh.material.map.image.labels)
  const versions = () => layer.children.map(mesh => mesh.material.map.version)
  function inside(left, top, right, bottom) {
    for (const mesh of visible()) {
      const x = mesh.position.x, y = camera.top - mesh.position.y
      assert.ok(x - mesh.scale.x / 2 >= left && x + mesh.scale.x / 2 <= right)
      assert.ok(y - mesh.scale.y / 2 >= top && y + mesh.scale.y / 2 <= bottom)
    }
  }
  return { frame, touch, dom, renders, root, events, landscape, inside, versions, visible, labels,
    state: root.__gameState, renderers: () => renderers }
}

test('WeChat renders a cached orthographic HUD below the capsule, and repositions it after rotation', () => {
  const g = game()
  g.frame()
  assert.equal(g.dom.length, 0)
  assert.deepEqual(g.renders, [['PerspectiveCamera', true], ['OrthographicCamera', false]])
  assert.ok(g.labels().includes('星光方岛') && g.labels().includes('点击开始'))
  assert.ok(g.labels().includes('♥♥♥') && g.labels().includes('0') && g.labels().includes('1:00'))
  g.inside(12, 91, 378, 832)
  for (const mesh of g.visible()) {
    assert.ok(mesh.material.map.isCanvasTexture)
    assert.equal(mesh.material.depthTest, false)
    assert.equal(mesh.material.depthWrite, false)
    assert.equal(mesh.material.toneMapped, false)
    assert.equal(mesh.material.map.generateMipmaps, false)
  }
  const idle = g.versions()
  g.frame(900)
  assert.deepEqual(g.versions(), idle)
  assert.deepEqual(g.renders.slice(-2), [['PerspectiveCamera', true], ['OrthographicCamera', false]])
  g.touch('start')
  g.frame()
  assert.equal(g.state().phase, 'playing')
  assert.ok(!g.labels().includes('点击开始'))
  const active = g.versions()
  for (let i = 0; i < 20; i++) g.frame(50)
  assert.ok(g.labels().includes('0:59'))
  const after = g.versions()
  assert.equal(after.filter((version, i) => version !== active[i]).length, 1)
  g.landscape()
  g.frame()
  g.inside(56, 52, 788, 357)
  assert.deepEqual(g.versions(), after)
  g.touch('start', 768, 72)
  g.frame()
  assert.ok(g.state().paused && g.labels().includes('继续游戏'))
  g.inside(56, 52, 788, 357)
  assert.deepEqual(Object.keys(g.root.__renderSlots()), [])
  assert.equal(g.renderers(), 1)
})

test('drag moves cached joystick meshes, cancel releases them and pause freezes the clock', () => {
  const g = game()
  g.touch('start')
  g.frame()
  const count = g.visible().length
  g.touch('start', 120, 620)
  g.frame()
  assert.equal(g.visible().length, count + 2)
  const stationary = g.versions()
  const before = g.visible().map(mesh => mesh.position.x)
  g.touch('move', 180, 630)
  g.frame()
  assert.ok(g.visible().some((mesh, i) => mesh.position.x > before[i]))
  assert.deepEqual(g.versions(), stationary)
  g.touch('cancel')
  g.frame()
  assert.equal(g.visible().length, count)
  g.touch('start', 358, 111)
  g.frame()
  assert.ok(g.labels().includes('已暂停'))
  const remaining = g.state().time
  g.frame(800)
  assert.equal(g.state().time, remaining)
  g.touch('start')
  g.frame()
  assert.ok(!g.state().paused && g.state().time < remaining)
  g.touch('start', 110, 600)
  g.events.hide()
  g.events.show()
  g.frame()
  assert.ok(g.state().paused)
  g.touch('start')
  g.frame()
  assert.equal(g.visible().length, count)
})

test('shield, win, best score, replay and loss use the actual round state', () => {
  const g = game({ maxPickups: 1, pickupSize: 100, duration: 0.08, shield: { enabled: true, every: 1, seconds: 4 } })
  g.touch('start')
  g.frame(50)
  assert.equal(g.state().score, 1)
  assert.ok(g.labels().includes('1') && g.labels().includes('护盾 4s'))
  g.frame(50)
  assert.equal(g.state().phase, 'won')
  assert.ok(g.labels().includes('平安过夜') && g.labels().includes('灯笼 2    最佳 2'))
  assert.ok(g.labels().includes('再玩一次'))
  g.touch('start')
  assert.equal(g.state().phase, 'won')
  g.frame(700)
  g.touch('start')
  assert.equal(g.state().phase, 'playing')
  assert.equal(g.state().score, 0)
  const lost = game({ enemySize: 100, hearts: 1, maxPickups: 0 })
  lost.touch('start')
  lost.frame()
  assert.equal(lost.state().phase, 'lost')
  assert.ok(lost.labels().includes('被抓住了') && lost.labels().includes('♡'))
})

test('non-WeChat games keep the existing DOM cards and a single perspective pass', () => {
  const g = game({}, false)
  g.frame(800)
  assert.ok(g.dom.some(node => node.textContent === '星光方岛'))
  assert.ok(g.dom.some(node => node.textContent === 'Press any key / tap to start'))
  g.touch('start')
  g.frame()
  assert.equal(g.state().phase, 'playing')
  assert.deepEqual(g.renders, [['PerspectiveCamera', true], ['PerspectiveCamera', true]])
})
