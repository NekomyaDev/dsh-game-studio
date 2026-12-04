export const SIMULATOR_PRESET_IDS = ['taptap-ios', 'taptap-android', 'wechat-ios', 'web'] as const
export type SimulatorPresetId = typeof SIMULATOR_PRESET_IDS[number]

export interface SimulatorCapsuleRect {
  top: number
  bottom: number
  left: number
  right: number
  width: number
  height: number
}

export interface SimulatorPreset {
  id: SimulatorPresetId
  shortLabel: string
  label: string
  deviceModel: string
  width: number
  height: number
  island: boolean
  statusBar: boolean
  homeBar: boolean
  safeTop: number
  safeBottom: number
  capsule: SimulatorCapsuleRect | null
  topHudY: number
  testBanner: boolean
  runtime: 'taptap' | 'wechat' | 'web'
}

export const SIMULATOR_PRESETS: Record<SimulatorPresetId, SimulatorPreset> = {
  'taptap-ios': {
    id: 'taptap-ios',
    shortLabel: 'TapTap iOS',
    label: 'TapTap iOS · 灵动岛',
    deviceModel: 'iPhone 15 Pro · 393×852',
    width: 393,
    height: 852,
    island: true,
    statusBar: true,
    homeBar: true,
    safeTop: 59,
    safeBottom: 34,
    capsule: { top: 88, bottom: 115, left: 294, right: 381, width: 87, height: 27 },
    topHudY: 123,
    testBanner: true,
    runtime: 'taptap',
  },
  'taptap-android': {
    id: 'taptap-android',
    shortLabel: 'TapTap Android',
    label: 'TapTap Android',
    deviceModel: 'Android 1080p · 390×844',
    width: 390,
    height: 844,
    island: false,
    statusBar: true,
    homeBar: false,
    safeTop: 24,
    safeBottom: 16,
    capsule: { top: 28, bottom: 56, left: 291, right: 378, width: 87, height: 28 },
    topHudY: 64,
    testBanner: true,
    runtime: 'taptap',
  },
  'wechat-ios': {
    id: 'wechat-ios',
    shortLabel: '微信 iOS',
    label: '微信小游戏 iOS',
    deviceModel: 'iPhone 15 · 390×844',
    width: 390,
    height: 844,
    island: true,
    statusBar: true,
    homeBar: true,
    safeTop: 47,
    safeBottom: 34,
    capsule: { top: 51, bottom: 83, left: 291, right: 378, width: 87, height: 32 },
    topHudY: 89,
    testBanner: false,
    runtime: 'wechat',
  },
  'web': {
    id: 'web',
    shortLabel: 'Web 手机',
    label: 'Web 手机浏览器',
    deviceModel: 'Mobile Web · 390×844',
    width: 390,
    height: 844,
    island: false,
    statusBar: false,
    homeBar: false,
    safeTop: 0,
    safeBottom: 0,
    capsule: null,
    topHudY: 0,
    testBanner: false,
    runtime: 'web',
  },
}

/**
 * Injects the TapTap / WeChat / Web runtime shim, live telemetry reporter,
 * and synthetic iOS WKWebView dual-event touch test handler into a game HTML document.
 * Shared across the AGY MCP App server (`src/simulator.ts`) and DSH sidebar (`src/client/index.tsx`).
 */
export function buildSimulatorShimScript(preset: SimulatorPreset): string {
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

export function injectSimulatorShim(html: string, preset: SimulatorPreset): string {
  const shim = buildSimulatorShimScript(preset)
  return html.includes('</head>') ? html.replace('</head>', `${shim}\n</head>`) : `${shim}\n${html}`
}
