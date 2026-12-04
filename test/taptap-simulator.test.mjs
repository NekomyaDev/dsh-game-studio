import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

function spawnMcpClient(entryPath, { cwd = ROOT, env = process.env } = {}) {
  const child = spawn(process.execPath, [entryPath], {
    cwd,
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  const lines = createInterface({ input: child.stdout })
  let id = 0
  const pending = new Map()
  lines.on('line', line => {
    const msg = JSON.parse(line)
    const waiter = pending.get(msg.id)
    if (waiter) {
      pending.delete(msg.id)
      waiter(msg)
    }
  })
  return {
    request(method, params) {
      const reqId = ++id
      return new Promise((resolveReq, rejectReq) => {
        const timer = setTimeout(() => {
          pending.delete(reqId)
          rejectReq(new Error(`MCP ${method} timed out`))
        }, 60_000)
        pending.set(reqId, msg => {
          clearTimeout(timer)
          resolveReq(msg)
        })
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: reqId, method, params })}\n`)
      })
    },
    async close() {
      lines.close()
      child.stdin.end()
      await new Promise(r => child.once('close', r))
    },
  }
}

test('MCP App simulator resource, game_studio_preview, and platform="taptap" playtest work end-to-end', { timeout: 120_000 }, async (t) => {
  const tmp = await mkdtemp(join(tmpdir(), 'dgs-taptap-sim-'))
  const client = spawnMcpClient(join(ROOT, 'lib', 'mcp-server.js'), { cwd: ROOT })
  try {
    const init = await client.request('initialize', { protocolVersion: '2025-06-18' })
    assert.ok(init.result.capabilities.resources, 'initialize should advertise resources capability')

    const tools = await client.request('tools/list', {})
    const previewTool = tools.result.tools.find(t => t.name === 'game_studio_preview')
    assert.ok(previewTool, 'game_studio_preview tool must be listed')
    assert.equal(previewTool._meta?.ui?.resourceUri, 'ui://dsh-game-studio/simulator.html')
    const entrypoints = previewTool._meta?.['com.google.antigravity/ui']?.entrypoints ?? []
    assert.ok(entrypoints.some(e => e.type === 'aux_pane'), 'aux_pane entrypoint required')
    const codexEntrypoints = previewTool._meta?.['openai/ui']?.entrypoints ?? []
    assert.ok(codexEntrypoints.some(e => e.type === 'thread'), 'Codex openai/ui thread entrypoint required')

    const srcdocTool = tools.result.tools.find(t => t.name === 'game_studio_simulator_game_html')
    assert.ok(srcdocTool, 'app-only game_studio_simulator_game_html tool must be listed')
    assert.deepEqual(srcdocTool._meta?.ui?.visibility, ['app'])

    const playtestTool = tools.result.tools.find(t => t.name === 'game_studio_playtest')
    assert.ok(playtestTool.inputSchema.properties.platform.enum.includes('taptap'))

    const resources = await client.request('resources/list', {})
    assert.equal(resources.result.resources.length, 1)
    assert.equal(resources.result.resources[0].uri, 'ui://dsh-game-studio/simulator.html')
    assert.equal(resources.result.resources[0].mimeType, 'text/html;profile=mcp-app')

    // Entrypoint launch with {} must succeed gracefully even before any game is selected.
    const emptyPreview = await client.request('tools/call', {
      name: 'game_studio_preview',
      arguments: {},
    })
    assert.ok(!emptyPreview.result.isError, JSON.stringify(emptyPreview.result))
    assert.match(emptyPreview.result.structuredContent.serverOrigin, /^http:\/\/127\.0\.0\.1:\d+$/u)

    // Create a real game project and preview it.
    const created = await client.request('tools/call', {
      name: 'game_studio_create',
      arguments: {
        workspaceDir: tmp,
        path: 'taptap-demo',
        title: 'TapTap 测试箱',
        template: 'collector',
      },
    })
    assert.ok(!created.result.isError, JSON.stringify(created.result))

    const preview = await client.request('tools/call', {
      name: 'game_studio_preview',
      arguments: {
        workspaceDir: tmp,
        path: 'taptap-demo',
        preset: 'taptap-ios',
      },
    })
    assert.ok(!preview.result.isError, JSON.stringify(preview.result))
    const sc = preview.result.structuredContent
    assert.equal(sc.preset, 'taptap-ios')
    assert.equal(sc.projectTitle, 'TapTap 测试箱')
    assert.ok(sc.projectId)

    // Read MCP App resource and verify CSP matches the running simulator origin.
    const resRead = await client.request('resources/read', { uri: 'ui://dsh-game-studio/simulator.html' })
    const content = resRead.result.contents[0]
    assert.equal(content.mimeType, 'text/html;profile=mcp-app')
    assert.ok(content.text.includes('游戏工坊 · 真机模拟器'))
    assert.ok(content.text.length < 1_000_000, 'MCP App HTML should stay compact')
    assert.deepEqual(content._meta?.ui?.csp?.frameDomains, [sc.serverOrigin])
    assert.deepEqual(content._meta?.['openai/ui']?.availableDisplayModes, ['inline', 'fullscreen'])
    assert.equal(content._meta?.['openai/ui']?.preferredDisplayMode, 'fullscreen')

    // Verify app-only srcdoc streaming tool (for Claude Desktop / strict-CSP hosts) returns shimmed HTML.
    const srcdocRes = await client.request('tools/call', {
      name: 'game_studio_simulator_game_html',
      arguments: { projectId: sc.projectId, preset: 'taptap-ios' },
    })
    assert.ok(!srcdocRes.result.isError, JSON.stringify(srcdocRes.result))
    assert.ok(srcdocRes.result.structuredContent.html.includes('window.tap ='))
    assert.ok(srcdocRes.result.structuredContent.html.includes('__taptapSafeArea'))

    // Verify both standalone shell and injected TapTap /game endpoint respond 200.
    const shellResp = await fetch(sc.url)
    assert.equal(shellResp.status, 200)
    const shellHtml = await shellResp.text()
    assert.ok(shellHtml.includes('__DSH_SIM_BOOTSTRAP__'))

    const gameResp = await fetch(`${sc.serverOrigin}/game?projectId=${encodeURIComponent(sc.projectId)}&preset=taptap-ios`)
    assert.equal(gameResp.status, 200)
    const gameHtml = await gameResp.text()
    assert.ok(gameHtml.includes('window.tap ='))
    assert.ok(gameHtml.includes('__taptapSafeArea'))

    // Run real headless Chrome playtest with platform: "taptap" (skip only if Chrome/Edge is absent).
    const pt = await client.request('tools/call', {
      name: 'game_studio_playtest',
      arguments: {
        workspaceDir: tmp,
        path: 'taptap-demo',
        platform: 'taptap',
        seconds: 2,
      },
    })
    if (pt.result.isError && pt.result.structuredContent?.code === 'NO_BROWSER') {
      t.diagnostic('skipping headless Chrome playtest assertion: no Chrome/Edge available')
      return
    }
    assert.ok(!pt.result.isError, JSON.stringify(pt.result))
    assert.equal(pt.result.structuredContent.platform, 'taptap')
    assert.deepEqual(pt.result.structuredContent.viewport, { width: 393, height: 852, touch: true })
    assert.equal(pt.result.structuredContent.capsuleRect.bottom, 115)
    assert.equal(pt.result.structuredContent.iosDualTouchPassed, true)
    assert.equal(pt.result.structuredContent.errors.length, 0)
  } finally {
    await client.close()
    await rm(tmp, { recursive: true, force: true })
  }
})
