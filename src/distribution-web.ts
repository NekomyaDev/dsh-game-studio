/** Platform-specific variants of the studio's self-contained HTML build. */
import { encodePng } from './png.ts'
import type { GameManifest } from './project.ts'
import { sha256, StudioError } from './util.ts'

const SDK = 'https://www.youtube.com/game_api/v1'

// Install before the game's classic scripts. Static games get a load fallback,
// while our templates report readiness only after their first frame callback.
// https://developers.google.com/youtube/gaming/playables/reference/getting_started
const PLAYABLES = `(function (sdk) {
  if (!sdk?.game || !sdk.system || sdk.IN_PLAYABLES_ENV === false) return;
  const system = sdk.system;
  let enabled = system.isAudioEnabled();
  let paused = false, stoppedAt = 0, elapsedPause = 0;
  const muted = new Map(), outputs = new Map();
  function silence(media) {
    if (!muted.has(media)) muted.set(media, media.muted);
    media.muted = true;
  }
  function syncSound() {
    const audible = enabled && !paused;
    for (const gain of outputs.values()) gain.gain.value = audible ? 1 : 0;
    if (!audible) document.querySelectorAll('audio, video').forEach(silence);
    else {
      for (const [media, previous] of muted) media.muted = previous;
      muted.clear();
    }
  }
  const play = HTMLMediaElement.prototype.play;
  HTMLMediaElement.prototype.play = function (...args) {
    if (!enabled || paused) silence(this);
    return play.apply(this, args);
  };
  document.addEventListener('play', event => {
    if ((!enabled || paused) && event.target instanceof HTMLMediaElement) silence(event.target);
  }, true);
  // A master gain, independent of in-game mute and AudioContext.resume().
  // Unlike suspending the context, this never queues effects for later playback.
  if (window.AudioNode) {
    const { connect, disconnect } = AudioNode.prototype;
    AudioNode.prototype.connect = function (to, ...ports) {
      if (to !== this.context.destination || !to) return connect.call(this, to, ...ports);
      if (!outputs.has(to)) {
        const gain = this.context.createGain();
        gain.gain.value = enabled && !paused ? 1 : 0;
        connect.call(gain, to);
        outputs.set(to, gain);
        this.context.addEventListener('statechange', () => {
          if (this.context.state === 'closed') outputs.delete(to);
        });
      }
      connect.call(this, outputs.get(to), ...ports);
      return to;
    };
    AudioNode.prototype.disconnect = function (...args) {
      if (outputs.has(args[0])) args[0] = outputs.get(args[0]);
      return disconnect.apply(this, args);
    };
  }
  system.onAudioEnabledChange(value => { enabled = value; syncSound(); });
  syncSound();

  const request = window.requestAnimationFrame.bind(window);
  const cancel = window.cancelAnimationFrame.bind(window);
  let next = 0, ready = false;
  const frames = new Map();
  function schedule(id, frame) {
    frame.handle = request(time => {
      if (paused || !frames.delete(id)) return;
      frame.run.call(window, time - elapsedPause);
      if (!ready) {
        ready = true;
        sdk.game.firstFrameReady();
        sdk.game.gameReady();
      }
    });
  }
  window.requestAnimationFrame = run => {
    const id = ++next, frame = { run };
    frames.set(id, frame);
    if (!paused) schedule(id, frame);
    return id;
  };
  window.cancelAnimationFrame = id => {
    const frame = frames.get(id);
    if (frame && frames.delete(id) && !paused) cancel(frame.handle);
  };
  system.onPause(() => {
    if (paused) return;
    paused = true;
    stoppedAt = performance.now();
    for (const frame of frames.values()) cancel(frame.handle);
    syncSound();
  });
  system.onResume(() => {
    if (!paused) return;
    paused = false;
    elapsedPause += performance.now() - stoppedAt;
    for (const [id, frame] of frames) schedule(id, frame);
    syncSound();
  });
  for (const type of ['keydown', 'pointerdown', 'mousedown', 'touchstart', 'click']) {
    window.addEventListener(type, event => { if (paused) event.stopImmediatePropagation(); }, true);
  }
  window.addEventListener('load', () => {
    if (!next) requestAnimationFrame(() => {});
  });
})(window.ytgame);`

function youtube(html: string): Record<string, Buffer> {
  const page = html
    .replace("script-src 'unsafe-inline'", `script-src 'unsafe-inline' ${SDK}`)
    .replace('</head>', () => `<script src="${SDK}"></script>\n<script>${PLAYABLES}</script></head>`)
  if (Buffer.byteLength(page) >= 30 * 1024 * 1024) {
    throw new StudioError('The YouTube Playables initial bundle must be smaller than 30 MiB.', 'TOO_LARGE')
  }
  return { 'index.html': Buffer.from(page) }
}

// Rasterize the studio gamepad mark at each install size. No external assets,
// native image libraries or browser are needed to create the PWA.
function gamepadIcon(size: number): Buffer {
  const data = Buffer.alloc(size * size * 4)
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const u = (x + 0.5) * 64 / size, v = (y + 0.5) * 64 / size
      const circle = (cx: number, cy: number, r: number) => (u - cx) ** 2 + (v - cy) ** 2 <= r * r
      const pad = circle(Math.max(23, Math.min(41, u)), 32, 13)
      const dx = Math.abs(u - 23), dy = Math.abs(v - 32)
      const cross = Math.max(dx, dy) <= 6 && Math.min(dx, dy) <= 2
      const rgb = !pad || cross ? 0x1f2a44 : circle(40, 29, 3) ? 0xe2574c : circle(46, 35, 3) ? 0x3fa7d6 : 0xf4b740
      data.writeUInt32BE(rgb * 256 + 255, (y * size + x) * 4)
    }
  }
  return Buffer.from(encodePng({ width: size, height: size, data }))
}

function offlineWorker(files: Record<string, Buffer>): Buffer {
  const names = Object.keys(files).sort()
  const version = sha256(JSON.stringify(names.map(name => [name, sha256(files[name]!)])))
  // The Cache API spans the whole origin. Never delete another game's cache
  // or store arbitrary requests made by pages under this worker's scope.
  return Buffer.from(`const scope = self.registration.scope;
const prefix = 'dsh-game-studio|' + encodeURIComponent(scope) + '|';
const current = prefix + '${version}';
const files = ${JSON.stringify(names)}.map(name => new URL(name, scope).href);
self.addEventListener('install', event => {
  event.waitUntil(caches.open(current).then(cache =>
    cache.addAll(files.map(url => new Request(url, { cache: 'reload', redirect: 'error' })))
  ));
});
self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    const old = (await caches.keys()).filter(key => key.startsWith(prefix) && key !== current);
    await Promise.all(old.map(key => caches.delete(key)));
    await self.clients.claim();
  })());
});
self.addEventListener('fetch', event => {
  const request = event.request;
  if (request.method !== 'GET') return;
  const url = request.url === scope ? new URL('index.html', scope).href : request.url;
  if (!files.includes(url)) return;
  event.respondWith(caches.open(current).then(async cache => (await cache.match(url)) || fetch(request)));
});\n`)
}

function quest(html: string, game: GameManifest): Record<string, Buffer> {
  const page = html
    .replace("default-src 'none';", "default-src 'none'; manifest-src 'self'; worker-src 'self';")
    .replace('img-src data: blob:', "img-src 'self' data: blob:")
    .replace('</head>', `<link rel="manifest" href="./manifest.webmanifest">
<link rel="icon" href="./icon-192.png">
<meta name="theme-color" content="#1f2a44">
<script>
if (location.protocol !== 'file:' && window.isSecureContext && 'serviceWorker' in navigator) {
  navigator.serviceWorker.register('./sw.js', { scope: './' })
    .catch(error => console.warn('Offline game cache unavailable', error));
}
</script></head>`)
  const files: Record<string, Buffer> = { 'index.html': Buffer.from(page) }
  const icons = [192, 512].map(size => {
    const src = `icon-${size}.png`
    files[src] = gamepadIcon(size)
    return { src, sizes: `${size}x${size}`, type: 'image/png' }
  })
  files['manifest.webmanifest'] = Buffer.from(JSON.stringify({
    id: './', name: game.title, short_name: Array.from(game.title).slice(0, 12).join(''),
    start_url: './index.html', scope: './', display: 'standalone', orientation: game.orientation ?? 'portrait',
    theme_color: '#1f2a44', background_color: '#1f2a44', icons,
  }, null, 2))
  files['sw.js'] = offlineWorker(files)
  return files
}

export async function platformWebFiles(
  target: 'youtube' | 'meta-horizon', html: string, manifest: GameManifest, _cover?: Buffer,
): Promise<Record<string, Buffer>> {
  return target === 'youtube' ? youtube(html) : quest(html, manifest)
}
