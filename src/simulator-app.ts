/**
 * Client-side controller for the DSH Game Studio Simulator v2.
 * Runs identically in:
 *   1. Antigravity MCP App side pane / global view (`ui://dsh-game-studio/simulator.html`)
 *   2. Direct local browser URL (`http://127.0.0.1:<port>/`)
 */
import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps'
import { SIMULATOR_PRESETS, type SimulatorPresetId } from './simulator-presets.ts'

export interface SimulatorProjectSummary {
  id: string
  title: string
  path: string
}

export interface SimulatorBootstrap {
  mode: 'standalone' | 'mcp-app'
  serverOrigin: string
  projectId: string | null
  projectTitle: string
  preset: SimulatorPresetId
  projects: SimulatorProjectSummary[]
}

declare global {
  interface Window {
    __DSH_SIM_BOOTSTRAP__?: SimulatorBootstrap
  }
}

interface TelemetrySnapshot {
  phase: string
  fps: number | null
  topY: number | null
  gap: number | null
  errors: string[]
}

function initSimulator() {
  const boot: SimulatorBootstrap = window.__DSH_SIM_BOOTSTRAP__ ?? {
    mode: 'standalone',
    serverOrigin: window.location.origin,
    projectId: null,
    projectTitle: '未选择游戏',
    preset: 'taptap-ios',
    projects: [],
  }

  let serverOrigin = boot.serverOrigin
  let currentId: SimulatorPresetId = SIMULATOR_PRESETS[boot.preset] ? boot.preset : 'taptap-ios'
  let currentProjectId: string | null = boot.projectId
  let projects: SimulatorProjectSummary[] = Array.isArray(boot.projects) ? boot.projects : []
  let showBanner = true
  let showGuides = false
  let errorCount = 0
  const latest: TelemetrySnapshot = { phase: '-', fps: null, topY: null, gap: null, errors: [] }

  const appRoot = document.getElementById('appRoot')!
  const stageEl = document.getElementById('stage')!
  const emptyStateEl = document.getElementById('emptyState')!
  const phoneSlot = document.getElementById('phoneSlot')!
  const phoneScale = document.getElementById('phoneScale')!
  const bezelEl = document.getElementById('bezel')!
  const screenEl = document.getElementById('screen')!
  const frameEl = document.getElementById('gameFrame') as HTMLIFrameElement
  const statusBarEl = document.getElementById('statusBar')!
  const islandEl = document.getElementById('island')!
  const bannerEl = document.getElementById('testBanner')!
  const capsuleEl = document.getElementById('capsule')!
  const homeBarEl = document.getElementById('homeBar')!
  const guideTopEl = document.getElementById('guideTop')!
  const guideBottomEl = document.getElementById('guideBottom')!
  const capLineEl = document.getElementById('capLine')!
  const hudLineEl = document.getElementById('hudLine')!
  const presetsEl = document.getElementById('presets')!
  const projectSelect = document.getElementById('projectSelect') as HTMLSelectElement
  const zoomSelect = document.getElementById('zoomMode') as HTMLSelectElement
  const stageMetaEl = document.getElementById('stageMeta')!
  const logBox = document.getElementById('logBox')!
  const btnGuides = document.getElementById('btnGuides')!
  const btnInspector = document.getElementById('btnInspector')!
  const btnBanner = document.getElementById('btnBanner')!
  const btnSendDiag = document.getElementById('btnSendDiag') as HTMLButtonElement | null

  if (window.innerWidth < 860) {
    appRoot.classList.add('inspector-closed')
  } else {
    btnInspector.classList.add('active')
  }

  function appendLog(line: string, isErr = false) {
    const ts = new Date().toTimeString().slice(0, 8)
    const entry = `[${ts}] ${line}`
    if (logBox.textContent === '等待游戏启动...') logBox.textContent = ''
    const div = document.createElement('div')
    if (isErr) div.className = 'err'
    div.textContent = entry
    logBox.prepend(div)
  }

  function syncProjectSelect() {
    projectSelect.innerHTML = ''
    if (projects.length === 0) {
      const opt = document.createElement('option')
      opt.value = ''
      opt.textContent = '暂无游戏项目'
      projectSelect.appendChild(opt)
      projectSelect.style.display = 'none'
      return
    }
    projectSelect.style.display = ''
    for (const item of projects) {
      const opt = document.createElement('option')
      opt.value = item.id
      opt.textContent = item.title || item.path
      if (item.id === currentProjectId) opt.selected = true
      projectSelect.appendChild(opt)
    }
  }

  function updateFitScale() {
    const p = SIMULATOR_PRESETS[currentId]
    if (!p) return
    const pad = p.island ? 24 : 18
    const naturalW = p.width + pad
    const naturalH = p.height + pad
    const rect = stageEl.getBoundingClientRect()
    const availW = Math.max(180, rect.width - 24)
    const availH = Math.max(240, rect.height - 34)
    const scale = zoomSelect.value === 'auto'
      ? Math.min(availW / naturalW, availH / naturalH, 1)
      : (Number(zoomSelect.value) || 1)
    const clamped = Math.max(0.32, Math.round(scale * 1000) / 1000)
    phoneSlot.style.width = `${Math.round(naturalW * clamped)}px`
    phoneSlot.style.height = `${Math.round(naturalH * clamped)}px`
    phoneScale.style.width = `${naturalW}px`
    phoneScale.style.height = `${naturalH}px`
    phoneScale.style.transform = `scale(${clamped})`
    stageMetaEl.textContent = `${p.deviceModel} · 缩放 ${Math.round(clamped * 100)}%`
  }

  function loadCurrentGame() {
    const p = SIMULATOR_PRESETS[currentId]
    const activeProj = projects.find(item => item.id === currentProjectId)
    const title = activeProj?.title || boot.projectTitle || '游戏工坊'
    const subEl = document.getElementById('brandSub')
    if (subEl) subEl.textContent = `${title} · ${p.shortLabel}`

    if (!currentProjectId || !serverOrigin) {
      phoneSlot.style.display = 'none'
      emptyStateEl.style.display = 'flex'
      return
    }
    emptyStateEl.style.display = 'none'
    phoneSlot.style.display = 'block'
    const url = `${serverOrigin}/game?projectId=${encodeURIComponent(currentProjectId)}&preset=${encodeURIComponent(currentId)}&t=${Date.now()}`
    frameEl.src = url
    appendLog(`加载游戏 → ${title} (${p.label})`)
    updateFitScale()
  }

  function selectPreset(id: SimulatorPresetId, reload = true) {
    currentId = SIMULATOR_PRESETS[id] ? id : 'taptap-ios'
    const p = SIMULATOR_PRESETS[currentId]
    Array.from(presetsEl.children).forEach(el => {
      const btn = el as HTMLButtonElement
      btn.classList.toggle('active', btn.dataset.id === currentId)
    })

    bezelEl.classList.toggle('flat', !p.island)
    screenEl.style.width = `${p.width}px`
    screenEl.style.height = `${p.height}px`

    statusBarEl.style.display = p.statusBar ? 'flex' : 'none'
    statusBarEl.classList.toggle('compact', !p.island)
    islandEl.style.display = p.island ? 'block' : 'none'
    homeBarEl.style.display = p.homeBar ? 'block' : 'none'
    bannerEl.style.display = (p.testBanner && showBanner) ? 'block' : 'none'

    guideTopEl.style.height = `${p.safeTop}px`
    guideBottomEl.style.height = `${p.safeBottom}px`

    if (p.capsule) {
      capsuleEl.style.display = 'flex'
      capsuleEl.style.left = `${p.capsule.left}px`
      capsuleEl.style.top = `${p.capsule.top}px`
      capsuleEl.style.width = `${p.capsule.width}px`
      capsuleEl.style.height = `${p.capsule.height}px`
      capLineEl.style.display = 'block'
      capLineEl.style.top = `${p.capsule.bottom}px`
      const capLabel = capLineEl.querySelector('span')
      if (capLabel) capLabel.textContent = `胶囊底边 y=${p.capsule.bottom}pt`
    } else {
      capsuleEl.style.display = 'none'
      capLineEl.style.display = 'none'
    }

    document.getElementById('vSize')!.textContent = `${p.width}×${p.height}`
    document.getElementById('vSafeTop')!.textContent = `${p.safeTop}pt`
    document.getElementById('vSafeBot')!.textContent = `${p.safeBottom}pt`
    document.getElementById('vCapBot')!.textContent = p.capsule ? `${p.capsule.bottom}pt` : '无胶囊'
    document.getElementById('vRuntime')!.textContent =
      p.runtime === 'taptap' ? 'window.tap' : (p.runtime === 'wechat' ? 'window.wx' : 'Pure Web')

    if (reload) loadCurrentGame()
    else updateFitScale()
  }

  for (const p of Object.values(SIMULATOR_PRESETS)) {
    const btn = document.createElement('button')
    btn.textContent = p.shortLabel
    btn.dataset.id = p.id
    btn.onclick = () => selectPreset(p.id, true)
    presetsEl.appendChild(btn)
  }

  projectSelect.onchange = () => {
    currentProjectId = projectSelect.value || null
    loadCurrentGame()
  }
  zoomSelect.onchange = updateFitScale
  new ResizeObserver(updateFitScale).observe(stageEl)

  document.getElementById('btnReload')!.onclick = () => loadCurrentGame()
  btnGuides.onclick = () => {
    showGuides = !showGuides
    screenEl.classList.toggle('show-guides', showGuides)
    btnGuides.classList.toggle('active', showGuides)
  }
  btnInspector.onclick = () => {
    const closed = appRoot.classList.toggle('inspector-closed')
    btnInspector.classList.toggle('active', !closed)
    requestAnimationFrame(updateFitScale)
  }
  btnBanner.onclick = () => {
    showBanner = !showBanner
    const p = SIMULATOR_PRESETS[currentId]
    bannerEl.style.display = (p.testBanner && showBanner) ? 'block' : 'none'
    btnBanner.classList.toggle('active', showBanner)
    const span = btnBanner.querySelector('span')
    if (span) span.textContent = `测试水印：${showBanner ? '开' : '关'}`
  }
  document.getElementById('btnTouchTest')!.onclick = () => {
    frameEl.contentWindow?.postMessage({ source: 'taptap-sim-cmd', cmd: 'test-ios-dual-touch' }, '*')
  }
  document.getElementById('btnRewardAd')!.onclick = () => {
    frameEl.contentWindow?.postMessage({ source: 'taptap-sim-cmd', cmd: 'mock-reward-ad' }, '*')
  }
  document.getElementById('btnResetSave')!.onclick = () => {
    frameEl.contentWindow?.postMessage({ source: 'taptap-sim-cmd', cmd: 'clear-storage' }, '*')
  }
  document.getElementById('btnClearLog')!.onclick = () => {
    logBox.textContent = ''
    errorCount = 0
    latest.errors = []
    const ec = document.getElementById('errCount')!
    ec.textContent = '0 错误'
    ec.style.color = 'var(--muted)'
  }

  window.addEventListener('message', ev => {
    const d = ev.data
    if (!d || d.source !== 'taptap-sim') return
    if (d.type === 'state' && d.state) {
      const p = SIMULATOR_PRESETS[currentId]
      const topY = typeof d.state.topY === 'number' ? Math.round(d.state.topY) : 0
      latest.topY = topY
      latest.phase = String(d.state.phase || '-')
      latest.fps = typeof d.state.fps === 'number' ? Math.round(d.state.fps) : null

      document.getElementById('vTopY')!.textContent = `${topY}pt`
      document.getElementById('vPhase')!.textContent = latest.phase
      document.getElementById('vFps')!.textContent = latest.fps !== null ? `${latest.fps} fps` : '-'
      hudLineEl.style.top = `${topY}px`
      const hudLabel = hudLineEl.querySelector('span')
      if (hudLabel) hudLabel.textContent = `HUD topY=${topY}pt`

      const badge = document.getElementById('overlapBadge')!
      const gapEl = document.getElementById('vGap')!
      if (p.capsule) {
        const gap = topY - p.capsule.bottom
        latest.gap = gap
        gapEl.textContent = `${gap >= 0 ? '+' : ''}${gap}pt`
        gapEl.className = `stat-v${gap < 4 ? ' warn' : ''}`
        const span = Math.max(160, topY + 28)
        document.getElementById('segTop')!.style.width = `${Math.round((p.safeTop / span) * 100)}%`
        document.getElementById('segCap')!.style.width = `${Math.round(((p.capsule.bottom - p.safeTop) / span) * 100)}%`
        document.getElementById('segGap')!.style.width = `${Math.max(2, Math.round((Math.max(0, gap) / span) * 100))}%`
        if (gap >= 4) {
          badge.className = 'status-pill ok'
          badge.innerHTML = `<span class="dot"></span><span>无遮挡 +${gap}pt</span>`
        } else {
          badge.className = 'status-pill warn'
          badge.innerHTML = `<span class="dot"></span><span>碰撞 ${gap}pt</span>`
        }
      } else {
        latest.gap = null
        gapEl.textContent = 'N/A'
        gapEl.className = 'stat-v'
        badge.className = 'status-pill'
        badge.innerHTML = '<span class="dot"></span><span>纯 Web</span>'
      }
    } else if (d.type === 'sdk') {
      appendLog(`SDK · ${d.msg}`)
    } else if (d.type === 'error') {
      errorCount += 1
      latest.errors.push(String(d.msg))
      const ec = document.getElementById('errCount')!
      ec.textContent = `${errorCount} 错误`
      ec.style.color = 'var(--vermilion)'
      appendLog(`ERR · ${d.msg}`, true)
    } else if (d.type === 'test-result') {
      for (const l of (d.logs || [])) appendLog(String(l))
    }
  })

  function applyStructuredPayload(payload: Record<string, unknown> | undefined) {
    if (!payload) return
    if (typeof payload.serverOrigin === 'string' && payload.serverOrigin) {
      serverOrigin = payload.serverOrigin
    }
    if (Array.isArray(payload.projects)) {
      projects = payload.projects as SimulatorProjectSummary[]
    }
    if (typeof payload.projectId === 'string' && payload.projectId) {
      currentProjectId = payload.projectId
    } else if (!currentProjectId && projects.length > 0) {
      currentProjectId = projects[0].id
    }
    syncProjectSelect()
    const nextPreset = typeof payload.preset === 'string' && payload.preset in SIMULATOR_PRESETS
      ? (payload.preset as SimulatorPresetId)
      : currentId
    selectPreset(nextPreset, true)
  }

  syncProjectSelect()
  selectPreset(currentId, Boolean(currentProjectId))

  // Connect to MCP Apps host when rendered inside an Antigravity MCP App frame.
  if (boot.mode === 'mcp-app' && window.parent !== window) {
    const app = new App({ name: 'DSH Game Studio Simulator', version: '0.1.0' }, {})
    app.ontoolinput = ({ arguments: toolArgs }) => {
      const a = toolArgs as Record<string, unknown> | undefined
      if (a && typeof a.preset === 'string' && a.preset in SIMULATOR_PRESETS) {
        selectPreset(a.preset as SimulatorPresetId, false)
      }
    }
    app.ontoolresult = result => {
      applyStructuredPayload(result?.structuredContent as Record<string, unknown> | undefined)
    }
    app.onhostcontextchanged = ctx => {
      if (ctx?.theme) applyDocumentTheme(ctx.theme)
      if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables)
    }
    void app.connect().then(() => {
      const ctx = app.getHostContext()
      if (ctx?.theme) applyDocumentTheme(ctx.theme)
      if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables)
      const caps = app.getHostCapabilities()
      if (btnSendDiag && caps?.message) {
        btnSendDiag.style.display = ''
        btnSendDiag.onclick = async () => {
          const p = SIMULATOR_PRESETS[currentId]
          const activeProj = projects.find(item => item.id === currentProjectId)
          const lines = [
            `[Game Simulator 诊断] 游戏：${activeProj?.title ?? currentProjectId ?? '未选择'} | 环境：${p.label}`,
            `阶段：${latest.phase} | FPS：${latest.fps ?? '-'} | topY：${latest.topY ?? '-'}pt | 胶囊间距：${latest.gap !== null ? `${latest.gap >= 0 ? '+' : ''}${latest.gap}pt` : 'N/A'}`,
            `运行错误数：${errorCount}${latest.errors.length > 0 ? `（最近：${latest.errors.slice(-3).join('; ')}）` : ''}`,
          ]
          try {
            await app.sendMessage({ role: 'user', content: [{ type: 'text', text: lines.join('\n') }] })
            appendLog('已将当前真机诊断发送到对话')
          } catch (err) {
            appendLog(`发送诊断失败: ${String(err)}`, true)
          }
        }
      }
    }).catch(err => {
      appendLog(`MCP App 握手跳过: ${String(err)}`)
    })
  }
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', initSimulator)
} else {
  initSimulator()
}
