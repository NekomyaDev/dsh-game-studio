/** The reviewable ZIP is the original offline game. Only adapt the isolated
 * upload copy, using the SDK from the official CLI's freshly created template. */
import { lstat, mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { StudioError } from './util.ts'

const SDK = 'douyin-interact-bridge-sdk.js'

export function douyinFiles(html: string): Record<string, Buffer> {
  return { 'index.html': Buffer.from(html) }
}

export async function adaptDouyin(stage: string, portrait: boolean): Promise<void> {
  const dir = join(stage, 'game')
  const template = join(stage, 'template')
  const sdk = join(template, SDK)
  if (!(await lstat(template).catch(() => null))?.isDirectory() || !(await lstat(sdk).catch(() => null))?.isFile()) {
    throw new StudioError('Douyin CLI template is missing its bridge SDK. Update the CLI.', 'DOUYIN_SDK')
  }
  const source = await readFile(sdk)
  if (!source.length) throw new StudioError('Douyin CLI returned an empty bridge SDK.', 'DOUYIN_SDK')

  // renderHtml always emits the optional runtimes, the GAME data, then game.js.
  // Keep the scripts external and classic. Do not carry the wall / score bridge
  // into the platform host or evaluate user code in the plugin process.
  const html = await readFile(join(dir, 'index.html'), 'utf8')
  const scripts = Array.from(html.matchAll(/<script>([\s\S]*?)<\/script>/gu), match => match[1]!)
  const code = scripts.pop()
  const config = scripts.pop()?.match(/window\.GAME=(\{[\s\S]*\});$/u)?.[1]
  if (!config || !code || !html.includes('<canvas id="game"')) {
    throw new StudioError('Douyin requires an unmodified Game Studio HTML build. Rebuild this game.', 'DOUYIN_SOURCE')
  }
  const orientation = portrait ? 'portrait' : 'landscape'
  const title = html.match(/<title>([^<]*)<\/title>/u)?.[1] ?? 'Game Studio'
  const libraries = scripts.map((_, i) => `<script src="library-${i}.js"></script>`).join('\n')
  const entry = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,user-scalable=no,viewport-fit=cover">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src data: blob:; media-src data: blob:; font-src data:; base-uri 'none'; form-action 'none'">
<meta name="openplay-orientation" content="${orientation}">
<title>${title}</title><link rel="stylesheet" href="game.css">
<script src="${SDK}"></script></head><body>
<canvas id="game" tabindex="0"></canvas>
${libraries}
<script src="core.js"></script>
<script type="module" src="main.js"></script></body></html>`
  await mkdir(join(dir, 'scenes'))
  const files: Record<string, string | Buffer> = {
    [SDK]: source,
    'openplay.json': JSON.stringify({
      detailEntry: 'scenes/detail.js', orientation, feedOrientation: 'portrait', customDetailEntryButton: false,
    }),
    'game.css': CSS,
    'core.js': `window.startStudioGame = function(window, requestAnimationFrame, cancelAnimationFrame) {
window.GAME=${config};
${code}
};\n`,
    'runtime.js': RUNTIME,
    'main.js': MAIN,
    'scenes/feed.js': FEED,
    'scenes/detail.js': DETAIL,
  }
  scripts.forEach((script, i) => { files[`library-${i}.js`] = script })
  for (const [file, data] of Object.entries(files)) await writeFile(join(dir, file), data, { flag: 'wx' })
  await writeFile(join(dir, 'index.html'), entry)
}

const CSS = `
html,body{margin:0;width:100%;height:100%;overflow:hidden;background:#000;user-select:none;-webkit-user-select:none}
body{transform-origin:0 0}
#game{display:block;width:100vw;height:100vh;outline:none;-webkit-tap-highlight-color:transparent}
body[data-scene="feed"] #game{touch-action:pan-y!important}
body[data-scene="detail"] #game{touch-action:none!important}
`

// A tap is committed on release. Never capture a feed swipe or prevent scrolling.
const FEED = `
export function feed(send) {
  let start = null, last = -Infinity;
  return (kind, e) => {
    if (kind === 'down') {
      start = e.isPrimary ? e : null;
      return;
    }
    if (!start || start.pointerId !== e.pointerId) return;
    if (kind === 'cancel' || Math.hypot(e.clientX-start.clientX,e.clientY-start.clientY) > 10) {
      start = null;
    } else if (kind === 'up') {
      const tap = e.timeStamp - start.timeStamp < 500 && e.timeStamp - last >= 300;
      start = null;
      if (tap) {
        last = e.timeStamp;
        send('down', e);
        send('up', e);
      }
    }
  };
}
`

const DETAIL = `
export function detail(send) {
  const active = new Map();
  function input(kind, e) {
    if (kind === 'down') {
      try { e.target.setPointerCapture(e.pointerId); } catch {}
    } else if (!active.has(e.pointerId)) return;
    if (kind === 'cancel' || kind === 'up') active.delete(e.pointerId);
    else active.set(e.pointerId, e);
    send(kind, e);
  }
  input.reset = () => {
    for (const e of active.values()) send('cancel', e);
    active.clear();
  };
  return input;
}
`

// Scope the animation clock to game.js. The SDK and its own timers must keep
// running while the game is hidden. Resume the existing loop, never reboot it.
const RUNTIME = `
export function clock(ready) {
  let running = false, pending = 0, sequence = 0, notified = false;
  const callbacks = new Map();
  function schedule() {
    if (running && !pending && callbacks.size) pending = requestAnimationFrame(frame);
  }
  function frame(now) {
    pending = 0;
    for (const id of Array.from(callbacks.keys())) {
      if (!running) break;
      const fn = callbacks.get(id);
      callbacks.delete(id);
      if (fn) fn(now);
    }
    if (running && !notified) { notified = true; ready(); }
  }
  function request(fn) {
    callbacks.set(++sequence, fn);
    schedule();
    return sequence;
  }
  const cancel = id => callbacks.delete(id);
  const gameWindow = new Proxy(window, {
    get(object, key) {
      if (key === 'requestAnimationFrame') return request;
      if (key === 'cancelAnimationFrame') return cancel;
      if (key === 'parent' || key === 'self') return gameWindow;
      const value = object[key];
      return typeof value === 'function' && !value.prototype ? value.bind(object) : value;
    },
  });
  window.startStudioGame(gameWindow, request, cancel);
  if (!sequence) request(() => {}); // Static games can paint synchronously.
  return visible => {
    running = visible;
    if (!running && pending) {
      cancelAnimationFrame(pending);
      pending = 0;
    }
    schedule();
  };
}

// Scale the canvas AND any DOM HUD together, retaining the game's logical
// viewport. Map pointer coordinates back to that same space in main.js.
export function fit(area, scene) {
  const w = innerWidth, h = innerHeight, outer = scene !== 'detail';
  const rect = area?.safeArea;
  let left = Math.max(0, rect?.left ?? w * (outer ? .2 : .12));
  let top = Math.max(0, rect?.top ?? h * .15);
  let right = Math.min(w, rect?.right ?? (rect?.width ? left + rect.width : w - left));
  let bottom = Math.min(h, rect?.bottom ?? (rect?.height ? top + rect.height : h * (outer ? .75 : .9)));
  for (const a of area?.avoidAreas || []) {
    if (a.left >= right || a.right <= left || a.top >= bottom || a.bottom <= top) continue;
    const options = [[a.right,top,right,bottom],[left,top,a.left,bottom],[left,a.bottom,right,bottom],[left,top,right,a.top]];
    const size = ([x,y,r,b]) => Math.min((r-x)/w,(b-y)/h);
    const best = options.sort((a,b) => size(b)-size(a))[0];
    if (size(best) > 0) [left,top,right,bottom] = best;
  }
  const scale = Math.max(.001, Math.min((right-left)/w, (bottom-top)/h));
  const x = (left + right - w*scale)/2, y = (top + bottom - h*scale)/2;
  document.body.style.transform = 'translate(' + x + 'px,' + y + 'px) scale(' + scale + ')';
  return { x, y, scale };
}
`

const MAIN = `
import { feed } from './scenes/feed.js';
import { clock, fit } from './runtime.js';

const notify = dy.deferFeedReady();
const canvas = document.getElementById('game');
let area, scene = 'feed', handler, serial = 0, visible = false;
let view = fit(area, scene);
const bounds = canvas.getBoundingClientRect.bind(canvas);
canvas.getBoundingClientRect = () => {
  const box = bounds();
  return new DOMRect((box.x-view.x)/view.scale, (box.y-view.y)/view.scale, box.width/view.scale, box.height/view.scale);
};
const forwarded = new WeakSet();
function send(kind, e) {
  const event = new PointerEvent('pointer' + kind, {
    bubbles: true, cancelable: true, pointerId: e.pointerId, pointerType: e.pointerType,
    isPrimary: e.isPrimary, buttons: kind === 'down' ? 1 : e.buttons,
    clientX: (e.clientX-view.x)/view.scale, clientY: (e.clientY-view.y)/view.scale,
  });
  forwarded.add(event);
  canvas.dispatchEvent(event);
}
for (const kind of ['down','move','up','cancel']) {
  canvas.addEventListener('pointer' + kind, e => {
    if (forwarded.has(e)) return;
    e.stopImmediatePropagation();
    if (visible && handler) handler(kind, e);
  }, true);
}
const run = clock(notify);
function update() {
  const ticket = ++serial;
  run(false);
  handler?.reset?.();
  handler = null;
  visible = state.visible && !document.hidden;
  scene = state.scene || 'feed';
  view = fit(area, scene);
  document.body.dataset.scene = '';
  if (!visible) return;
  if (scene === 'feed') {
    document.body.dataset.scene = scene;
    handler = feed(send);
    run(true);
  } else if (scene === 'detail') {
    import('./scenes/detail.js').then(({ detail }) => {
      if (ticket !== serial) return;
      document.body.dataset.scene = scene;
      handler = detail(send);
      run(true);
    }).catch(console.error);
  }
}
let state = { visible: false };
dy.watchSafeArea(next => { area = next; view = fit(area, scene); });
dy.onLifecycleChange(next => { state = next; update(); });
window.addEventListener('resize', () => { view = fit(area, scene); });
document.addEventListener('visibilitychange', update);
`
