import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { GameStudioMcpServer } from '../lib/mcp-server.js'
import { sha256 } from '../src/util.ts'

async function bundleInfo(req, chunks) {
  const body = new Response(Buffer.concat(chunks), { headers: { 'content-type': req.headers['content-type'] } })
  const form = await body.formData()
  const bytes = Buffer.from(await (form.get('zip') ?? form.get('html')).arrayBuffer())
  return { bundle_bytes: bytes.length, content_hash: sha256(bytes) }
}

test('game_studio_submit_romdeck uploads multipart bundle + cover, saves .studio/romdeck.json, and checks status', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'dgs-romdeck-'))
  let receivedClientHeader = ''
  let receivedRaw = ''
  let statusChecks = 0

  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1')
    if (req.method === 'POST' && url.pathname === '/api/submissions/upload') {
      receivedClientHeader = String(req.headers['x-romdeck-client'] || '')
      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      receivedRaw = Buffer.concat(chunks).toString('latin1')
      res.writeHead(201, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({
        ok: true,
        id: 42,
        slug: 'pocket-fox',
        lookup_key: '0123456789abcdef01234567',
        status: 'pending',
        ...await bundleInfo(req, chunks),
        cover_uploaded: true,
        preview_url: 'https://play.finiyang.com/preview/0123456789abcdef01234567/',
        status_url: 'https://romdeck.com/submit/?id=42&key=0123456789abcdef01234567',
        api_status_url: 'https://romdeck.com/api/submissions?id=42&key=0123456789abcdef01234567',
      }))
      return
    }
    if (req.method === 'GET' && url.pathname === '/api/submissions') {
      statusChecks++
      assert.equal(url.searchParams.get('id'), '42')
      assert.equal(url.searchParams.get('key'), '0123456789abcdef01234567')
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({
        ok: true,
        submission: {
          id: 42,
          game_slug: 'pocket-fox',
          title: '口袋小狐狸',
          creator_name: 'Fini',
          status: 'approved',
          review_note: 'Listed at https://romdeck.com/g/pocket-fox/',
          preview_url: 'https://play.finiyang.com/preview/0123456789abcdef01234567/',
          created_at: '2026-12-11T12:00:00Z',
        },
      }))
      return
    }
    res.writeHead(404)
    res.end('not found')
  })

  await new Promise(resolveListen => server.listen(0, '127.0.0.1', resolveListen))
  const port = server.address().port
  const endpoint = `http://127.0.0.1:${port}`

  try {
    const mcp = new GameStudioMcpServer({ defaultCwd: workspace })
    let rpcId = 0
    const call = async (name, args) => {
      const resp = await mcp.dispatch({
        jsonrpc: '2.0',
        id: ++rpcId,
        method: 'tools/call',
        params: { name, arguments: args },
      })
      return resp.result
    }

    const created = await call('game_studio_create', {
      workspaceDir: workspace,
      path: 'pocket-fox',
      title: '口袋小狐狸',
      template: 'voxel',
    })
    assert.ok(!created.isError, JSON.stringify(created))
    // Put a minimal valid JPEG header as .studio/cover.jpg
    await writeFile(
      join(workspace, 'pocket-fox', '.studio', 'cover.jpg'),
      Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff, 0xd9]),
    )

    // Must refuse when rightsConfirmed is not true
    const refused = await call('game_studio_submit_romdeck', {
      workspaceDir: workspace,
      path: 'pocket-fox',
      creatorName: 'Fini',
      contact: '@FiniYang',
      rightsConfirmed: false,
      endpoint,
    })
    assert.equal(refused.isError, true)
    assert.equal(refused.structuredContent.code, 'RIGHTS_REQUIRED')

    // Real upload to mock server
    const uploaded = await call('game_studio_submit_romdeck', {
      workspaceDir: workspace,
      path: 'pocket-fox',
      creatorName: 'Fini',
      contact: '@FiniYang',
      tagline: '3D 体素小狐狸收集冒险',
      controls: '方向键移动',
      rightsConfirmed: true,
      endpoint,
    })

    assert.ok(!uploaded.isError, JSON.stringify(uploaded))
    assert.equal(uploaded.structuredContent.id, 42)
    assert.equal(uploaded.structuredContent.status, 'pending')
    assert.equal(uploaded.structuredContent.coverUploaded, true)
    assert.equal(uploaded.structuredContent.previewUrl, 'https://play.finiyang.com/preview/0123456789abcdef01234567/')
    assert.match(receivedClientHeader, /^dsh-game-studio\//u)
    assert.match(receivedRaw, /name="meta"/u)
    assert.match(receivedRaw, /name="html"; filename="index\.html"/u)
    assert.match(receivedRaw, /name="cover"; filename="cover\.jpg"/u)
    assert.match(receivedRaw, /"dims":"3d"/u)

    const saved = JSON.parse(await readFile(join(workspace, 'pocket-fox', '.studio', 'romdeck.json'), 'utf8'))
    assert.equal(saved.id, 42)
    assert.equal(saved.lookupKey, '0123456789abcdef01234567')

    // Poll review status from saved receipt
    const polled = await call('game_studio_submit_romdeck', {
      workspaceDir: workspace,
      path: 'pocket-fox',
      checkStatus: true,
      endpoint,
    })
    assert.ok(!polled.isError, JSON.stringify(polled))
    assert.equal(statusChecks, 1)
    assert.equal(polled.structuredContent.status, 'approved')
    assert.match(polled.structuredContent.reviewNote, /romdeck\.com\/g\/pocket-fox/u)
  } finally {
    server.close()
    await rm(workspace, { recursive: true, force: true })
  }
})

test('game_studio_submit_romdeck auto-packs multi-file dist (.glb) as ZIP and supports Creator Token release updates', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'dgs-romdeck-zip-'))
  let uploadPayload = ''
  let releaseAuth = ''
  let releasePayload = ''

  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1')
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const raw = Buffer.concat(chunks).toString('latin1')

    if (req.method === 'POST' && url.pathname === '/api/submissions/upload') {
      uploadPayload = raw
      res.writeHead(201, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({
        ok: true,
        id: 77,
        slug: 'glb-arena',
        lookup_key: 'abcdef0123456789abcdef01',
        status: 'pending',
        bundle_kind: 'zip',
        ...await bundleInfo(req, chunks),
        preview_url: null,
        status_url: 'https://romdeck.com/submit/?id=77&key=abcdef0123456789abcdef01',
        api_status_url: 'https://romdeck.com/api/submissions?id=77&key=abcdef0123456789abcdef01',
      }))
      return
    }
    if (req.method === 'POST' && url.pathname === '/api/creator/release') {
      releaseAuth = String(req.headers.authorization || '')
      releasePayload = raw
      res.writeHead(201, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({
        ok: true,
        id: 78,
        game_slug: 'glb-arena',
        lookup_key: 'fedcba9876543210fedcba98',
        status: 'pending',
        bundle_kind: 'zip',
        ...await bundleInfo(req, chunks),
        preview_url: null,
        status_url: 'https://romdeck.com/submit/?id=78&key=fedcba9876543210fedcba98',
        api_status_url: 'https://romdeck.com/api/submissions?id=78&key=fedcba9876543210fedcba98',
      }))
      return
    }
    res.writeHead(404)
    res.end('not found')
  })

  await new Promise(r => server.listen(0, '127.0.0.1', r))
  const endpoint = `http://127.0.0.1:${server.address().port}`

  try {
    const mcp = new GameStudioMcpServer({ defaultCwd: workspace })
    let rpcId = 0
    const call = async (name, args) => {
      const resp = await mcp.dispatch({
        jsonrpc: '2.0',
        id: ++rpcId,
        method: 'tools/call',
        params: { name, arguments: args },
      })
      return resp.result
    }

    const created = await call('game_studio_create', {
      workspaceDir: workspace,
      path: 'glb-arena',
      title: 'GLB Arena',
      template: 'voxel',
    })
    assert.ok(!created.isError, JSON.stringify(created))

    const built = await call('game_studio_build', {
      workspaceDir: workspace,
      path: 'glb-arena',
    })
    assert.ok(!built.isError, JSON.stringify(built))

    // Add a real binary .glb file inside dist/models/ to trigger auto-ZIP mode
    await mkdir(join(workspace, 'glb-arena', 'dist', 'models'), { recursive: true })
    await writeFile(
      join(workspace, 'glb-arena', 'dist', 'models', 'hero.glb'),
      Buffer.from([0x67, 0x6c, 0x54, 0x46, 0x02, 0x00, 0x00, 0x00, 0x0c, 0x00, 0x00, 0x00]),
    )

    // 1) Auto-ZIP submission
    const uploaded = await call('game_studio_submit_romdeck', {
      workspaceDir: workspace,
      path: 'glb-arena',
      creatorName: 'Fini',
      contact: '@FiniYang',
      rightsConfirmed: true,
      endpoint,
    })
    assert.ok(!uploaded.isError, JSON.stringify(uploaded))
    assert.equal(uploaded.structuredContent.bundleKind, 'zip')
    assert.equal(uploaded.structuredContent.fileCount, 2)
    assert.match(uploadPayload, /name="zip"; filename="bundle\.zip"/u)
    assert.ok(uploadPayload.includes('PK\x03\x04'), 'ZIP local header signature must be present')
    assert.ok(uploadPayload.includes('models/hero.glb'), 'ZIP must contain models/hero.glb entry')

    // 2) Authenticated Creator Token release update (no creatorName/contact/rightsConfirmed needed)
    const updated = await call('game_studio_submit_romdeck', {
      workspaceDir: workspace,
      path: 'glb-arena',
      gameSlug: 'glb-arena',
      creatorToken: 'rdt_test_secret_token_1234567890',
      releaseNotes: 'V2 balanced boss HP',
      endpoint,
    })
    assert.ok(!updated.isError, JSON.stringify(updated))
    assert.equal(updated.structuredContent.isUpdate, true)
    assert.equal(updated.structuredContent.id, 78)
    assert.equal(releaseAuth, 'Bearer rdt_test_secret_token_1234567890')
    assert.match(releasePayload, /"game_slug":"glb-arena"/u)
    assert.match(releasePayload, /"release_notes":"V2 balanced boss HP"/u)
  } finally {
    server.close()
    await rm(workspace, { recursive: true, force: true })
  }
})
