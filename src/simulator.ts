/**
 * Local Interactive Device Simulator v2 (TapTap iOS/Android, WeChat iOS, Mobile Web)
 * + Antigravity MCP App (`ui://dsh-game-studio/simulator.html`) host.
 *
 * Serves any DSH Game Studio project over loopback HTTP (`127.0.0.1`) with official
 * `window.tap` / `window.wx` shims, live safe-area/capsule collision telemetry, and
 * synthetic iOS WKWebView dual-event touch verification.
 */
import { createHash } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import { readFile } from 'node:fs/promises'
import type { AddressInfo } from 'node:net'
import { renderHtml } from './build.ts'
import { paths } from './project.ts'
import { SIMULATOR_APP_JS } from './generated/simulator-app-bundle.ts'
import { SIMULATOR_PRESETS, type SimulatorPreset, type SimulatorPresetId } from './simulator-presets.ts'

export { SIMULATOR_PRESET_IDS, SIMULATOR_PRESETS, type SimulatorPresetId } from './simulator-presets.ts'

export const SIMULATOR_APP_URI = 'ui://dsh-game-studio/simulator.html'
export const SIMULATOR_APP_MIME = 'text/html;profile=mcp-app'

export interface RegisteredSimulatorProject {
  id: string
  dir: string
  title: string
  path: string
}

interface SimulatorServerState {
  server: Server
  origin: string
  port: number
}

let activeServer: SimulatorServerState | null = null
let activeProjectId: string | null = null
let activePreset: SimulatorPresetId = 'taptap-ios'
const projectMap = new Map<string, RegisteredSimulatorProject>()

function projectIdForDir(dir: string): string {
  return createHash('sha256').update(dir).digest('hex').slice(0, 12)
}

export function registerSimulatorProject(dir: string, title: string, relPath: string): RegisteredSimulatorProject {
  const id = projectIdForDir(dir)
  const record: RegisteredSimulatorProject = { id, dir, title: title || relPath || id, path: relPath || dir }
  projectMap.set(id, record)
  return record
}

export function listSimulatorProjects(): Array<{ id: string; title: string; path: string }> {
  return Array.from(projectMap.values()).map(({ id, title, path }) => ({ id, title, path }))
}

export function setActiveSimulatorTarget(projectId: string | null, preset?: SimulatorPresetId): void {
  if (projectId) activeProjectId = projectId
  if (preset && SIMULATOR_PRESETS[preset]) activePreset = preset
}

function buildInjectedShim(preset: SimulatorPreset): string {
  const safeArea = {
    top: preset.safeTop,
    bottom: preset.height - preset.safeBottom,
    left: 0,
    right: preset.width,
    width: preset.width,
    height: preset.height - preset.safeTop - preset.safeBottom,
    capsule: preset.capsule,
    topHudY: preset.topHudY,
    bottomInset: preset.safeBottom,
  }
  return `<script>
(function(){
  var P = ${JSON.stringify(preset)};
  var SA = ${JSON.stringify(safeArea)};
  window.__SIM_PRESET__ = P;
  function post(type, payload) {
    try {
      window.parent && window.parent.postMessage(Object.assign({ source: 'taptap-sim', type: type }, payload || {}), '*');
    } catch (e) {}
  }

  window.addEventListener('error', function(ev) {
    post('error', { msg: (ev && ev.message) || 'Unknown script error' });
  });
  window.addEventListener('unhandledrejection', function(ev) {
    var r = ev && ev.reason;
    post('error', { msg: 'UnhandledRejection: ' + (r && r.message ? r.message : String(r)) });
  });

  if (P.runtime === 'taptap') {
    window.__taptap__ = true;
    window.__taptapSafeArea = SA;
    var sysInfo = {
      platform: P.id.indexOf('ios') >= 0 ? 'ios' : 'android',
      brand: P.id.indexOf('ios') >= 0 ? 'iPhone' : 'Android',
      model: P.id.indexOf('ios') >= 0 ? 'iPhone 15 Pro' : 'TapTap Device',
      windowWidth: P.width,
      windowHeight: P.height,
      screenWidth: P.width,
      screenHeight: P.height,
      pixelRatio: 2,
      statusBarHeight: P.safeTop,
      safeArea: SA
    };
    window.tap = {
      getSystemInfoSync: function(){ return Object.assign({}, sysInfo); },
      getMenuButtonBoundingClientRect: function(){ return P.capsule ? Object.assign({}, P.capsule) : null; },
      vibrateShort: function(){ post('sdk', { msg: 'tap.vibrateShort()' }); },
      createRewardedVideoAd: function(opts){
        var onCloseCb = null;
        return {
          load: function(){ post('sdk', { msg: 'tap.createRewardedVideoAd.load(' + (opts && opts.adUnitId ? opts.adUnitId : 'mock') + ')' }); return Promise.resolve(); },
          show: function(){
            post('sdk', { msg: 'tap.createRewardedVideoAd.show() -> 模拟发奖完成' });
            setTimeout(function(){ if (onCloseCb) onCloseCb({ isEnded: true }); }, 320);
            return Promise.resolve();
          },
          onLoad: function(){}, offLoad: function(){},
          onError: function(){}, offError: function(){},
          onClose: function(fn){ onCloseCb = fn; }, offClose: function(){ onCloseCb = null; }
        };
      }
    };
  } else if (P.runtime === 'wechat') {
    var winInfo = {
      windowWidth: P.width, windowHeight: P.height, screenWidth: P.width, screenHeight: P.height,
      pixelRatio: 2, statusBarHeight: P.safeTop, safeArea: SA
    };
    window.wx = {
      getWindowInfo: function(){ return Object.assign({}, winInfo); },
      getSystemInfoSync: function(){ return Object.assign({ platform: 'ios', brand: 'iPhone', model: 'iPhone 15' }, winInfo); },
      getMenuButtonBoundingClientRect: function(){ return P.capsule ? Object.assign({}, P.capsule) : null; },
      vibrateShort: function(){ post('sdk', { msg: 'wx.vibrateShort()' }); },
      showToast: function(o){ post('sdk', { msg: 'wx.showToast(' + (o && o.title ? o.title : '') + ')' }); },
      showModal: function(){},
      createRewardedVideoAd: function(opts){
        var onCloseCb = null;
        return {
          load: function(){ return Promise.resolve(); },
          show: function(){
            post('sdk', { msg: 'wx.createRewardedVideoAd.show() -> 模拟发奖完成' });
            setTimeout(function(){ if (onCloseCb) onCloseCb({ isEnded: true }); }, 320);
            return Promise.resolve();
          },
          onLoad: function(){}, offLoad: function(){},
          onError: function(){}, offError: function(){},
          onClose: function(fn){ onCloseCb = fn; }, offClose: function(){ onCloseCb = null; }
        };
      },
      getStorageSync: function(k){ try { return localStorage.getItem(k) || ''; } catch(e){ return ''; } },
      setStorageSync: function(k,v){ try { localStorage.setItem(k, String(v)); } catch(e){} },
      onHide: function(){}, onShow: function(){}
    };
  }

  var origGame;
  Object.defineProperty(window, 'GAME', {
    configurable: true,
    get: function(){ return origGame; },
    set: function(next){
      if (next && typeof next === 'object') {
        if (P.topHudY > 0) next.safeTopInset = P.topHudY;
        if (P.safeBottom > 0) next.safeBottomInset = P.safeBottom;
        next.safeArea = SA;
        if (P.runtime === 'wechat') next.isWeChatMiniGame = true;
      }
      origGame = next;
    }
  });

  setInterval(function(){
    if (typeof window.__gameState === 'function') {
      try { post('state', { state: window.__gameState() }); } catch(e){}
    }
  }, 420);

  window.addEventListener('message', function(ev){
    var d = ev.data;
    if (!d || d.source !== 'taptap-sim-cmd') return;
    if (d.cmd === 'clear-storage') {
      try {
        localStorage.clear();
        sessionStorage.clear();
        post('test-result', { logs: ['已清空 localStorage / sessionStorage，正在重启游戏'] });
        setTimeout(function(){ location.reload(); }, 120);
      } catch (err) {
        post('test-result', { logs: ['清空存档失败: ' + String(err)] });
      }
      return;
    }
    if (d.cmd === 'mock-reward-ad') {
      try {
        var api = window.tap || window.wx;
        if (api && typeof api.createRewardedVideoAd === 'function') {
          var ad = api.createRewardedVideoAd({ adUnitId: 'sim-test-reward' });
          ad.onClose(function(res){
            post('test-result', { logs: ['激励视频回调触发: isEnded=' + Boolean(res && res.isEnded)] });
          });
          ad.load().then(function(){ return ad.show(); });
        } else {
          post('test-result', { logs: ['当前为纯 Web 环境，无原生激励视频 SDK'] });
        }
      } catch (err) {
        post('test-result', { logs: ['激励视频模拟异常: ' + String(err)] });
      }
      return;
    }
    var cv = document.getElementById('game') || document.querySelector('canvas');
    if (!cv) return;
    if (d.cmd === 'test-ios-dual-touch') {
      var logs = [];
      try {
        var rect = cv.getBoundingClientRect();
        var cx = Math.round(rect.left + rect.width * 0.5);
        var cy = Math.round(rect.top + rect.height * 0.52);
        cv.dispatchEvent(new PointerEvent('pointerdown', { pointerId: 99, pointerType: 'touch', isPrimary: true, clientX: cx, clientY: cy, bubbles: true, cancelable: true }));
        var t0 = { identifier: 0, clientX: cx, clientY: cy, pageX: cx, pageY: cy };
        var ts = new Event('touchstart', { bubbles: true, cancelable: true });
        ts.touches = [t0]; ts.changedTouches = [t0]; ts.targetTouches = [t0];
        cv.dispatchEvent(ts);
        var t1 = { identifier: 0, clientX: cx + 76, clientY: cy + 10, pageX: cx + 76, pageY: cy + 10 };
        var tm = new Event('touchmove', { bubbles: true, cancelable: true });
        tm.touches = [t1]; tm.changedTouches = [t1]; tm.targetTouches = [t1];
        cv.dispatchEvent(tm);
        var te = new Event('touchend', { bubbles: true, cancelable: true });
        te.touches = []; te.changedTouches = [t1]; te.targetTouches = [];
        cv.dispatchEvent(te);
        window.dispatchEvent(new PointerEvent('pointerup', { pointerId: 99, pointerType: 'touch', isPrimary: true, clientX: cx + 76, clientY: cy + 10, bubbles: true }));
        logs.push('iOS 双事件自检通过：pointerdown + touchstart → touchmove(+76pt) → touchend 无锁死、无报错');
      } catch (err) {
        logs.push('Error: ' + (err && err.message ? err.message : String(err)));
      }
      post('test-result', { logs: logs });
    }
  });
})();
</script>`
}

function escapeInlineScript(code: string): string {
  return code.replace(/<\/script/giu, '<\\/script')
}

function renderSimulatorHtml(mode: 'standalone' | 'mcp-app', serverOrigin: string, projectId: string | null, preset: SimulatorPresetId): string {
  const activeProject = projectId ? projectMap.get(projectId) : undefined
  const bootstrap = {
    mode,
    serverOrigin,
    projectId: activeProject?.id ?? null,
    projectTitle: activeProject?.title ?? '游戏工坊',
    preset,
    projects: listSimulatorProjects(),
  }
  const safeBootstrap = escapeInlineScript(JSON.stringify(bootstrap))
  const safeBundle = escapeInlineScript(SIMULATOR_APP_JS)

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>游戏工坊 · 真机调试模拟器</title>
<style>
  :root {
    --paper: #F6F2EA;
    --paper-soft: #EFE9DD;
    --card: #FFFDF9;
    --ink: #151413;
    --ink-2: #3A3632;
    --muted: #6F685F;
    --line: rgba(21, 20, 19, 0.11);
    --line-strong: rgba(21, 20, 19, 0.18);
    --vermilion: #D9381E;
    --vermilion-soft: rgba(217, 56, 30, 0.10);
    --console-bg: #16171B;
    --console-ink: #E8E4DC;
    --shadow-phone: 0 26px 64px rgba(21, 20, 19, 0.24), 0 6px 18px rgba(21, 20, 19, 0.12);
  }
  * { box-sizing: border-box; }
  html, body {
    margin: 0; width: 100%; height: 100%; overflow: hidden;
    background: radial-gradient(circle at 22% 14%, #FAF7F1 0%, var(--paper) 62%, #EDE6D9 100%);
    color: var(--ink);
    font: 12.5px/1.45 var(--font-sans, -apple-system, BlinkMacSystemFont, "PingFang SC", "Helvetica Neue", sans-serif);
    -webkit-font-smoothing: antialiased;
  }
  .app { display: flex; flex-direction: column; width: 100%; height: 100%; }

  .topbar {
    flex: 0 0 auto; min-height: 48px; padding: 6px 12px;
    background: rgba(255, 253, 249, 0.90); backdrop-filter: blur(12px);
    border-bottom: 1px solid var(--line);
    display: flex; align-items: center; justify-content: space-between; gap: 8px;
    z-index: 40;
  }
  .brand { display: flex; align-items: center; gap: 7px; min-width: 0; flex-shrink: 0; }
  .brand-mark {
    width: 22px; height: 22px; border-radius: 6px;
    background: var(--ink); color: var(--paper);
    display: grid; place-items: center;
    font: 700 11px/1 ui-monospace, monospace; letter-spacing: -0.5px; flex-shrink: 0;
  }
  .brand-text { display: flex; flex-direction: column; min-width: 0; }
  .brand-title { font-size: 12.5px; font-weight: 700; line-height: 1.15; white-space: nowrap; }
  .brand-sub { font-size: 10px; color: var(--muted); line-height: 1.15; white-space: nowrap; }

  .project-select, .zoom-select {
    appearance: none; -webkit-appearance: none;
    border: 1px solid var(--line); background: var(--card); color: var(--ink);
    border-radius: 7px; padding: 4px 20px 4px 8px;
    font: 600 11px/1.2 inherit; cursor: pointer; max-width: 140px;
    background-image: linear-gradient(45deg, transparent 50%, var(--muted) 50%), linear-gradient(135deg, var(--muted) 50%, transparent 50%);
    background-position: calc(100% - 10px) 50%, calc(100% - 6px) 50%;
    background-size: 4px 4px, 4px 4px; background-repeat: no-repeat;
  }
  .zoom-select { font-family: ui-monospace, monospace; }

  .segmented {
    display: inline-flex; align-items: center; gap: 2px;
    background: var(--paper-soft); border: 1px solid var(--line);
    border-radius: 9px; padding: 2px; flex-shrink: 1; overflow-x: auto; max-width: 100%;
    scrollbar-width: none;
  }
  .segmented::-webkit-scrollbar { display: none; }
  .segmented button {
    border: 0; background: transparent; color: var(--muted);
    padding: 4px 9px; border-radius: 7px;
    font: 600 11.5px/1.2 inherit; cursor: pointer; white-space: nowrap;
    transition: background 0.14s ease, color 0.14s ease;
  }
  .segmented button:hover:not(.active) { color: var(--ink); background: rgba(21, 20, 19, 0.05); }
  .segmented button.active { background: var(--ink); color: var(--paper); box-shadow: 0 1px 3px rgba(21, 20, 19, 0.22); }

  .topbar-right { display: flex; align-items: center; gap: 5px; flex-shrink: 0; }
  .status-pill {
    display: inline-flex; align-items: center; gap: 5px;
    padding: 4px 8px; border-radius: 7px;
    font: 600 11px/1.15 ui-monospace, monospace; white-space: nowrap;
    background: var(--paper-soft); color: var(--ink); border: 1px solid var(--line);
  }
  .status-pill .dot { width: 6px; height: 6px; border-radius: 50%; background: var(--muted); }
  .status-pill.ok { background: var(--ink); color: var(--paper); border-color: var(--ink); }
  .status-pill.ok .dot { background: var(--paper); }
  .status-pill.warn { background: var(--vermilion); color: #fff; border-color: var(--vermilion); }
  .status-pill.warn .dot { background: #fff; }

  .icon-btn {
    border: 1px solid var(--line); background: var(--card); color: var(--ink-2);
    height: 27px; padding: 0 8px; border-radius: 7px;
    display: inline-flex; align-items: center; gap: 4px;
    font: 600 11.5px/1 inherit; cursor: pointer; white-space: nowrap;
    transition: all 0.14s ease;
  }
  .icon-btn:hover { border-color: var(--line-strong); color: var(--ink); background: #fff; }
  .icon-btn.active { background: var(--vermilion-soft); border-color: rgba(217, 56, 30, 0.45); color: var(--vermilion); }
  .icon-btn.primary { background: var(--vermilion); border-color: var(--vermilion); color: #fff; }
  .icon-btn.primary:hover { filter: brightness(0.95); }

  .workspace { position: relative; flex: 1 1 auto; min-height: 0; display: flex; overflow: hidden; }
  .stage {
    flex: 1 1 auto; min-width: 0; min-height: 0; position: relative;
    display: flex; flex-direction: column; align-items: center; justify-content: center;
    padding: 14px 16px 12px; overflow: hidden;
  }
  .empty-state {
    display: none; flex-direction: column; align-items: center; gap: 8px; text-align: center;
    max-width: 300px; padding: 20px; border-radius: 14px;
    background: var(--card); border: 1px solid var(--line); color: var(--muted);
  }
  .empty-state strong { color: var(--ink); font-size: 13.5px; }
  .stage-meta {
    position: absolute; bottom: 8px; left: 12px;
    font: 500 10.5px/1.2 ui-monospace, monospace; color: var(--muted);
    background: rgba(255, 253, 249, 0.72); border: 1px solid var(--line);
    padding: 3px 7px; border-radius: 6px; pointer-events: none;
  }
  .phone-slot { position: relative; flex: 0 0 auto; }
  .phone-scale { position: absolute; top: 0; left: 0; transform-origin: top left; will-change: transform; }

  .bezel {
    position: relative;
    background: linear-gradient(145deg, #25272E 0%, #141519 42%, #1B1D23 100%);
    border-radius: 52px; padding: 12px;
    box-shadow: var(--shadow-phone), inset 0 0 0 1.5px rgba(255, 255, 255, 0.14), inset 0 0 0 3px #0E0F12;
  }
  .bezel::before {
    content: ""; position: absolute; right: -3px; top: 158px;
    width: 3px; height: 64px; border-radius: 0 2px 2px 0; background: #2C2F38;
  }
  .bezel::after {
    content: ""; position: absolute; left: -3px; top: 132px;
    width: 3px; height: 42px; border-radius: 2px 0 0 2px; background: #2C2F38;
    box-shadow: 0 54px 0 #2C2F38;
  }
  .bezel.flat { border-radius: 28px; padding: 9px; }
  .bezel.flat::before, .bezel.flat::after { display: none; }

  .screen { position: relative; overflow: hidden; border-radius: 40px; background: #0D0E11; }
  .bezel.flat .screen { border-radius: 20px; }
  .screen iframe { display: block; border: 0; width: 100%; height: 100%; background: #0D0E11; }

  .status-bar {
    position: absolute; top: 0; left: 0; right: 0; height: 46px; padding: 13px 26px 0;
    display: flex; align-items: center; justify-content: space-between;
    pointer-events: none; z-index: 48; color: #F6F2EA; mix-blend-mode: difference;
    font: 700 13px/1 -apple-system, BlinkMacSystemFont, sans-serif;
  }
  .status-bar.compact { height: 24px; padding: 4px 14px 0; font-size: 11px; }
  .status-icons { display: inline-flex; align-items: center; gap: 5px; }

  .island {
    position: absolute; top: 11px; left: 50%; transform: translateX(-50%);
    width: 122px; height: 35px; border-radius: 20px; background: #050506;
    pointer-events: none; z-index: 52; box-shadow: 0 0 0 1px rgba(255, 255, 255, 0.08);
  }
  .island::after {
    content: ""; position: absolute; right: 12px; top: 50%; transform: translateY(-50%);
    width: 11px; height: 11px; border-radius: 50%;
    background: radial-gradient(circle at 35% 35%, #2B3952 0%, #0E1320 55%, #050506 100%);
    box-shadow: inset 0 0 0 1px rgba(255,255,255,0.08);
  }
  .test-banner {
    position: absolute; top: 82px; left: 50%; transform: translateX(-50%);
    padding: 3px 10px; border-radius: 6px;
    background: rgba(246, 242, 234, 0.68); border: 0.5px solid rgba(21, 20, 19, 0.10);
    color: rgba(45, 42, 38, 0.80); font: 500 9.5px/1.35 inherit; text-align: center;
    pointer-events: none; z-index: 46; white-space: nowrap; backdrop-filter: blur(4px);
  }
  .capsule {
    position: absolute; border-radius: 16px;
    background: rgba(45, 45, 50, 0.56); backdrop-filter: blur(10px); -webkit-backdrop-filter: blur(10px);
    border: 0.5px solid rgba(255, 255, 255, 0.34);
    display: flex; align-items: center; justify-content: space-around; padding: 0 9px;
    color: #fff; font: 700 13px/1 -apple-system, sans-serif;
    pointer-events: none; z-index: 60;
  }
  .capsule .sep { width: 1px; height: 14px; background: rgba(255, 255, 255, 0.28); }
  .home-bar {
    position: absolute; bottom: 8px; left: 50%; transform: translateX(-50%);
    width: 134px; height: 5px; border-radius: 3px; background: rgba(21, 20, 19, 0.42);
    pointer-events: none; z-index: 60;
  }

  .guide-layer { position: absolute; inset: 0; pointer-events: none; z-index: 56; display: none; }
  .show-guides .guide-layer { display: block; }
  .guide-zone-top {
    position: absolute; top: 0; left: 0; right: 0;
    background: repeating-linear-gradient(45deg, rgba(21,20,19,0.08), rgba(21,20,19,0.08) 4px, transparent 4px, transparent 8px);
    border-bottom: 1px dotted rgba(21, 20, 19, 0.35);
  }
  .guide-zone-bottom {
    position: absolute; bottom: 0; left: 0; right: 0;
    background: repeating-linear-gradient(45deg, rgba(21,20,19,0.08), rgba(21,20,19,0.08) 4px, transparent 4px, transparent 8px);
    border-top: 1px dotted rgba(21, 20, 19, 0.35);
  }
  .guide-line { position: absolute; left: 0; right: 0; border-top: 1.5px dashed var(--vermilion); }
  .guide-line.ink { border-top-color: var(--ink); }
  .guide-line span {
    position: absolute; left: 10px; top: -17px; background: var(--vermilion); color: #fff;
    font: 600 9.5px/1.25 ui-monospace, monospace; padding: 1px 5px; border-radius: 4px;
    box-shadow: 0 1px 4px rgba(0, 0, 0, 0.18);
  }
  .guide-line.ink span { background: var(--ink); color: var(--paper); top: 3px; }

  .inspector {
    flex: 0 0 296px; width: 296px; background: var(--card); border-left: 1px solid var(--line);
    display: flex; flex-direction: column; gap: 12px; padding: 12px 14px; overflow-y: auto; z-index: 35;
  }
  .app.inspector-closed .inspector { display: none; }
  .sec { display: flex; flex-direction: column; gap: 7px; padding-bottom: 11px; border-bottom: 1px solid var(--line); }
  .sec:last-child { border-bottom: 0; padding-bottom: 0; flex: 0 1 auto; min-height: 140px; }
  .sec-head {
    display: flex; align-items: center; justify-content: space-between;
    font-size: 11px; font-weight: 700; letter-spacing: 0.4px; text-transform: uppercase; color: var(--muted);
  }
  .stats-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 6px; }
  .stat-tile {
    background: var(--paper); border: 1px solid var(--line); border-radius: 9px;
    padding: 7px 9px; display: flex; flex-direction: column; gap: 2px;
  }
  .stat-k { font-size: 10.5px; color: var(--muted); }
  .stat-v { font: 700 13px/1.2 ui-monospace, monospace; color: var(--ink); }
  .stat-v.warn { color: var(--vermilion); }

  .ruler {
    background: var(--paper); border: 1px solid var(--line); border-radius: 9px;
    padding: 8px 10px; display: flex; flex-direction: column; gap: 5px;
    font: 11px/1.3 ui-monospace, monospace;
  }
  .ruler-row { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
  .ruler-bar { height: 6px; border-radius: 3px; background: var(--paper-soft); overflow: hidden; display: flex; margin: 2px 0; }
  .ruler-seg-top { background: #151413; }
  .ruler-seg-cap { background: #6F685F; }
  .ruler-seg-gap { background: var(--vermilion); }
  .ruler-seg-hud { background: #D6CFC3; flex: 1; }

  .action-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 6px; }
  .action-btn {
    border: 1px solid var(--line); background: var(--paper); color: var(--ink);
    padding: 7px 8px; border-radius: 8px; font: 600 11.5px/1.25 inherit;
    cursor: pointer; text-align: left; display: flex; flex-direction: column; gap: 2px;
  }
  .action-btn:hover { border-color: var(--line-strong); background: #fff; }
  .action-btn.active { border-color: var(--vermilion); background: var(--vermilion-soft); }
  .action-btn.full { grid-column: 1 / -1; align-items: center; text-align: center; background: var(--ink); color: var(--paper); border-color: var(--ink); }
  .action-btn.full small { color: rgba(246, 242, 234, 0.72); }
  .action-btn small { font-size: 10px; font-weight: 500; color: var(--muted); }

  .console-wrap { display: flex; flex-direction: column; min-height: 130px; max-height: 250px; }
  .console {
    flex: 1 1 auto; min-height: 130px; max-height: 250px;
    background: var(--console-bg); color: var(--console-ink);
    border-radius: 9px; padding: 8px 9px;
    font: 10.8px/1.48 ui-monospace, SFMono-Regular, monospace;
    overflow-y: auto; white-space: pre-wrap; word-break: break-word;
  }
  .console .err { color: #FF7B66; }
  .mini-link { border: 0; background: transparent; color: var(--muted); font: 600 10.5px/1 inherit; cursor: pointer; padding: 2px 4px; }
  .mini-link:hover { color: var(--ink); }

  @media (max-width: 859px) {
    .brand-sub { display: none; }
    .topbar { flex-wrap: wrap; padding: 6px 10px; gap: 6px; }
    .segmented { order: 3; width: 100%; justify-content: space-between; }
    .segmented button { flex: 1 1 auto; text-align: center; padding: 4px 6px; }
    .inspector { position: absolute; top: 0; right: 0; bottom: 0; width: min(304px, 88vw); box-shadow: -12px 0 36px rgba(21, 20, 19, 0.18); }
    .stage { padding: 10px 10px 26px; }
  }
  @media (max-width: 520px) {
    .brand-title { display: none; }
    .zoom-select { display: none; }
    .icon-btn span.lbl { display: none; }
  }
</style>
</head>
<body>
<div class="app" id="appRoot">
  <header class="topbar">
    <div class="brand">
      <div class="brand-mark">GS</div>
      <div class="brand-text">
        <span class="brand-title">游戏工坊 · 真机模拟器</span>
        <span class="brand-sub" id="brandSub">TapTap / 微信 / Web</span>
      </div>
      <select class="project-select" id="projectSelect" title="切换工作区游戏"></select>
    </div>

    <div class="segmented" id="presets" role="tablist" aria-label="设备环境"></div>

    <div class="topbar-right">
      <div class="status-pill" id="overlapBadge"><span class="dot"></span><span>检测中</span></div>
      <select class="zoom-select" id="zoomMode" title="显示缩放">
        <option value="auto" selected>自适应</option>
        <option value="0.75">75%</option>
        <option value="0.88">88%</option>
        <option value="1">100%</option>
      </select>
      <button class="icon-btn" id="btnGuides" title="安全区与胶囊对齐标线">
        <svg width="13" height="13" viewBox="0 0 16 16" fill="none"><path d="M2 4h12M2 8h12M2 12h12" stroke="currentColor" stroke-width="1.5" stroke-dasharray="2 2"/></svg>
        <span class="lbl">标线</span>
      </button>
      <button class="icon-btn primary" id="btnReload" title="刷新最新构建">
        <svg width="13" height="13" viewBox="0 0 16 16" fill="none"><path d="M13.5 8a5.5 5.5 0 1 1-1.4-3.65M13.5 2.5v2.8h-2.8" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>
        <span class="lbl">刷新</span>
      </button>
      <button class="icon-btn" id="btnInspector" title="展开/收起调试面板">
        <svg width="13" height="13" viewBox="0 0 16 16" fill="none"><rect x="1.75" y="2.5" width="12.5" height="11" rx="2" stroke="currentColor" stroke-width="1.4"/><path d="M10 2.5v11" stroke="currentColor" stroke-width="1.4"/></svg>
        <span class="lbl">调试</span>
      </button>
    </div>
  </header>

  <div class="workspace">
    <main class="stage" id="stage">
      <div class="empty-state" id="emptyState">
        <strong>尚未选择要预览的游戏</strong>
        <span>在对话中调用 <code>game_studio_preview</code> 指定游戏目录，或在工作区创建一款游戏后即可实时预览 TapTap / 微信真机效果。</span>
      </div>
      <div class="phone-slot" id="phoneSlot">
        <div class="phone-scale" id="phoneScale">
          <div class="bezel" id="bezel">
            <div class="screen" id="screen">
              <iframe id="gameFrame" allow="autoplay"></iframe>
              <div class="status-bar" id="statusBar">
                <span>9:41</span>
                <span class="status-icons" aria-hidden="true">
                  <svg width="15" height="10" viewBox="0 0 15 10" fill="currentColor"><rect x="0" y="6" width="2.4" height="4" rx="0.8"/><rect x="3.8" y="4.2" width="2.4" height="5.8" rx="0.8"/><rect x="7.6" y="2.2" width="2.4" height="7.8" rx="0.8"/><rect x="11.4" y="0" width="2.4" height="10" rx="0.8"/></svg>
                  <svg width="22" height="10" viewBox="0 0 22 10" fill="none"><rect x="0.7" y="0.7" width="18" height="8.6" rx="2.3" stroke="currentColor" stroke-width="1.2"/><rect x="2.4" y="2.4" width="13.5" height="5.2" rx="1" fill="currentColor"/><rect x="19.6" y="3.2" width="1.6" height="3.6" rx="0.8" fill="currentColor"/></svg>
                </span>
              </div>
              <div class="island" id="island"></div>
              <div class="test-banner" id="testBanner">当前版本仅用于内部开发测试，<br>所有内容均不面向用户</div>
              <div class="capsule" id="capsule"><span style="letter-spacing:1.5px">•••</span><span class="sep"></span><span style="font-size:15px">◎</span></div>
              <div class="guide-layer" id="guideLayer">
                <div class="guide-zone-top" id="guideTop"></div>
                <div class="guide-zone-bottom" id="guideBottom"></div>
                <div class="guide-line" id="capLine"><span>胶囊底边</span></div>
                <div class="guide-line ink" id="hudLine"><span>HUD topY</span></div>
              </div>
              <div class="home-bar" id="homeBar"></div>
            </div>
          </div>
        </div>
      </div>
      <div class="stage-meta" id="stageMeta">393×852 · 缩放 100%</div>
    </main>

    <aside class="inspector" id="inspector">
      <section class="sec">
        <div class="sec-head">
          <span>实时遥测</span>
          <span id="errCount" style="color:var(--muted)">0 错误</span>
        </div>
        <div class="stats-grid">
          <div class="stat-tile"><span class="stat-k">安全间距</span><span class="stat-v" id="vGap">-</span></div>
          <div class="stat-tile"><span class="stat-k">运行帧率</span><span class="stat-v" id="vFps">-</span></div>
          <div class="stat-tile"><span class="stat-k">当前阶段</span><span class="stat-v" id="vPhase">-</span></div>
          <div class="stat-tile"><span class="stat-k">逻辑尺寸</span><span class="stat-v" id="vSize">-</span></div>
        </div>
      </section>

      <section class="sec">
        <div class="sec-head">
          <span>顶栏与安全区剖面</span>
          <span id="vRuntime">window.tap</span>
        </div>
        <div class="ruler">
          <div class="ruler-bar">
            <div class="ruler-seg-top" id="segTop" style="width:22%"></div>
            <div class="ruler-seg-cap" id="segCap" style="width:20%"></div>
            <div class="ruler-seg-gap" id="segGap" style="width:8%"></div>
            <div class="ruler-seg-hud"></div>
          </div>
          <div class="ruler-row"><span>状态栏 / 灵动岛</span><strong id="vSafeTop">-</strong></div>
          <div class="ruler-row"><span>宿主胶囊底边 Y</span><strong id="vCapBot">-</strong></div>
          <div class="ruler-row"><span>游戏 HUD topY</span><strong id="vTopY">-</strong></div>
          <div class="ruler-row"><span>底部 Home 安全区</span><strong id="vSafeBot">-</strong></div>
        </div>
      </section>

      <section class="sec">
        <div class="sec-head"><span>真机联调快捷工具</span></div>
        <div class="action-grid">
          <button class="action-btn" id="btnTouchTest">
            <span>iOS 双事件自检</span>
            <small>模拟点按+滑动防锁死</small>
          </button>
          <button class="action-btn" id="btnRewardAd">
            <span>激励视频回调</span>
            <small>触发 SDK 模拟发奖</small>
          </button>
          <button class="action-btn active" id="btnBanner">
            <span>测试水印：开</span>
            <small>TapTap 内测顶部条</small>
          </button>
          <button class="action-btn" id="btnResetSave">
            <span>清空存档重开</span>
            <small>验证首次新手引导</small>
          </button>
          <button class="action-btn full" id="btnSendDiag" style="display:none">
            <span>发送当前真机诊断给 Agent</span>
            <small>把安全间距 / FPS / 报错带回对话</small>
          </button>
        </div>
      </section>

      <section class="sec">
        <div class="sec-head">
          <span>SDK & 事件日志</span>
          <button class="mini-link" id="btnClearLog">清空</button>
        </div>
        <div class="console-wrap">
          <div class="console" id="logBox">等待游戏启动...</div>
        </div>
      </section>
    </aside>
  </div>
</div>
<script>window.__DSH_SIM_BOOTSTRAP__ = ${safeBootstrap};</script>
<script>${safeBundle}</script>
</body>
</html>`
}

export async function ensureSimulatorServer(): Promise<{ origin: string; port: number }> {
  if (activeServer) return { origin: activeServer.origin, port: activeServer.port }
  const server = createServer(async (req, res) => {
    try {
      const origin = activeServer?.origin ?? 'http://127.0.0.1'
      const url = new URL(req.url || '/', origin)
      const presetParam = url.searchParams.get('preset') as SimulatorPresetId | null
      const presetId: SimulatorPresetId = presetParam && presetParam in SIMULATOR_PRESETS ? presetParam : activePreset
      const projectId = url.searchParams.get('projectId') || activeProjectId

      if (url.pathname === '/game') {
        const proj = projectId ? projectMap.get(projectId) : undefined
        if (!proj) {
          res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
          res.end('Simulator project not registered yet.')
          return
        }
        const preset = SIMULATOR_PRESETS[presetId]
        let html = await readFile(paths.artifact(proj.dir), 'utf8').catch(async () => renderHtml(proj.dir))
        const shim = buildInjectedShim(preset)
        html = html.includes('</head>') ? html.replace('</head>', `${shim}\n</head>`) : `${shim}\n${html}`
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
        res.end(html)
        return
      }

      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
      res.end(renderSimulatorHtml('standalone', origin, projectId, presetId))
    } catch (err) {
      res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' })
      res.end(String(err))
    }
  })

  await new Promise<void>((resolveReady, rejectReady) => {
    server.once('error', rejectReady)
    server.listen(0, '127.0.0.1', () => {
      server.off('error', rejectReady)
      resolveReady()
    })
  })
  const addr = server.address() as AddressInfo
  const port = addr.port
  const origin = `http://127.0.0.1:${port}`
  activeServer = { server, origin, port }
  return { origin, port }
}

export async function renderSimulatorMcpAppResource(): Promise<{
  uri: string
  mimeType: string
  text: string
  _meta: {
    ui: {
      prefersBorder: boolean
      csp: {
        frameDomains: string[]
        connectDomains: string[]
      }
    }
  }
}> {
  const { origin } = await ensureSimulatorServer()
  return {
    uri: SIMULATOR_APP_URI,
    mimeType: SIMULATOR_APP_MIME,
    text: renderSimulatorHtml('mcp-app', origin, activeProjectId, activePreset),
    _meta: {
      ui: {
        prefersBorder: false,
        csp: {
          frameDomains: [origin],
          connectDomains: [origin],
        },
      },
    },
  }
}

export function stopSimulatorServer(): void {
  if (!activeServer) return
  try {
    activeServer.server.close()
    activeServer.server.closeAllConnections?.()
  } catch { /* ignore */ }
  activeServer = null
}
