/**
 * One-click RomDeck (https://romdeck.com) submission, multi-file ZIP upload,
 * Creator Token release updates, and status-check integration.
 *
 * - Single-file HTML (`dist/index.html` <= 8 MB) -> `POST /api/submissions/upload` (`html`)
 * - Multi-file static bundle (e.g. `.glb`/`.gltf`/audio in `dist/`, <= 25 MB) -> pure-Node ZIP (`zip`)
 * - Authenticated creator update (`gameSlug` + `creatorToken` / `ROMDECK_CREATOR_TOKEN`) -> `POST /api/creator/release`
 */
import { readdir, readFile, stat } from 'node:fs/promises'
import { dirname, join, relative } from 'node:path'
import { deflateRawSync } from 'node:zlib'
import { buildProject } from './build.ts'
import { writeState } from './assets.ts'
import { loadManifest, paths, type GameManifest } from './project.ts'
import { readJson, sha256, StudioError, writeJson } from './util.ts'

export const DEFAULT_ROMDECK_ENDPOINT = 'https://romdeck.com'
export const ROMDECK_MAX_HTML_BYTES = 8 * 1024 * 1024
export const ROMDECK_MAX_ZIP_BYTES = 25 * 1024 * 1024
export const ROMDECK_MAX_COVER_BYTES = 1536 * 1024
export const ROMDECK_STUDIO_VERSION = '0.1.0-rc.11'

export interface RomDeckSubmissionReceipt {
  id: number
  slug: string
  lookupKey: string
  status: string
  endpoint: string
  bundleKind: 'html' | 'zip'
  previewUrl: string
  statusUrl: string
  apiStatusUrl: string
  contentHash: string
  bundleBytes: number
  coverUploaded: boolean
  submittedAt: string
  reviewNote?: string | null
}

export interface SubmitRomDeckOptions {
  dir: string
  creatorName?: string
  contact?: string
  title?: string
  tagline?: string
  controls?: string
  orientation?: 'portrait' | 'landscape' | 'flex'
  dims?: '2d' | '3d'
  sourceUrl?: string
  note?: string
  bundleMode?: 'auto' | 'html' | 'zip'
  gameSlug?: string
  releaseNotes?: string
  creatorToken?: string
  rightsConfirmed?: boolean
  endpoint?: string
  studioVersion?: string
  onApprove?: (notice: { en: string; zh: string }) => Promise<void>
  signal?: AbortSignal
}

// ---------- Zero-dependency pure-Node ZIP writer (RFC 1951 deflate / store) ----------
const CRC32_TABLE = (() => {
  const t = new Uint32Array(256)
  for (let i = 0; i < 256; i++) {
    let c = i
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1)
    t[i] = c >>> 0
  }
  return t
})()

function crc32(buf: Buffer): number {
  let crc = 0xffffffff
  for (let i = 0; i < buf.length; i++) {
    crc = CRC32_TABLE[(crc ^ buf[i]!) & 0xff]! ^ (crc >>> 8)
  }
  return (crc ^ 0xffffffff) >>> 0
}

export function createZipBuffer(entries: Array<{ name: string; data: Buffer }>): Buffer {
  const localParts: Buffer[] = []
  const centralParts: Buffer[] = []
  let offset = 0

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name.replace(/\\/gu, '/'), 'utf8')
    const crc = crc32(entry.data)
    const deflated = deflateRawSync(entry.data, { level: 6 })
    const useDeflate = deflated.length < entry.data.length
    const method = useDeflate ? 8 : 0
    const compData = useDeflate ? deflated : entry.data

    const localHeader = Buffer.alloc(30)
    localHeader.writeUInt32LE(0x04034b50, 0)
    localHeader.writeUInt16LE(20, 4) // version needed
    localHeader.writeUInt16LE(0x0800, 6) // UTF-8 filename flag
    localHeader.writeUInt16LE(method, 8)
    localHeader.writeUInt16LE(0, 10)
    localHeader.writeUInt16LE(0, 12)
    localHeader.writeUInt32LE(crc, 14)
    localHeader.writeUInt32LE(compData.length, 18)
    localHeader.writeUInt32LE(entry.data.length, 22)
    localHeader.writeUInt16LE(nameBuf.length, 26)
    localHeader.writeUInt16LE(0, 28)

    localParts.push(localHeader, nameBuf, compData)

    const centralHeader = Buffer.alloc(46)
    centralHeader.writeUInt32LE(0x02014b50, 0)
    centralHeader.writeUInt16LE(20, 4)
    centralHeader.writeUInt16LE(20, 6)
    centralHeader.writeUInt16LE(0x0800, 8)
    centralHeader.writeUInt16LE(method, 10)
    centralHeader.writeUInt16LE(0, 12)
    centralHeader.writeUInt16LE(0, 14)
    centralHeader.writeUInt32LE(crc, 16)
    centralHeader.writeUInt32LE(compData.length, 20)
    centralHeader.writeUInt32LE(entry.data.length, 24)
    centralHeader.writeUInt16LE(nameBuf.length, 28)
    centralHeader.writeUInt16LE(0, 30)
    centralHeader.writeUInt16LE(0, 32)
    centralHeader.writeUInt16LE(0, 34)
    centralHeader.writeUInt16LE(0, 36)
    centralHeader.writeUInt32LE(0, 38)
    centralHeader.writeUInt32LE(offset, 42)

    centralParts.push(centralHeader, nameBuf)
    offset += localHeader.length + nameBuf.length + compData.length
  }

  const centralBuf = Buffer.concat(centralParts)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(0, 4)
  eocd.writeUInt16LE(0, 6)
  eocd.writeUInt16LE(entries.length, 8)
  eocd.writeUInt16LE(entries.length, 10)
  eocd.writeUInt32LE(centralBuf.length, 12)
  eocd.writeUInt32LE(offset, 16)
  eocd.writeUInt16LE(0, 20)

  return Buffer.concat([...localParts, centralBuf, eocd])
}

async function collectDistFiles(distDir: string): Promise<Array<{ name: string; full: string }>> {
  const out: Array<{ name: string; full: string }> = []
  async function walk(cur: string) {
    const items = await readdir(cur, { withFileTypes: true })
    for (const item of items) {
      if (item.name === '.DS_Store' || item.name === '__MACOSX') continue
      const full = join(cur, item.name)
      if (item.isDirectory()) {
        await walk(full)
      } else if (item.isFile()) {
        const rel = relative(distDir, full).replace(/\\/gu, '/')
        out.push({ name: rel, full })
      }
    }
  }
  await walk(distDir)
  out.sort((a, b) => a.name.localeCompare(b.name))
  return out
}

function normalizeEndpoint(endpoint?: string): string {
  const raw = (endpoint || process.env.ROMDECK_API_BASE || DEFAULT_ROMDECK_ENDPOINT).trim()
  if (!/^https?:\/\/\S+$/u.test(raw)) {
    throw new StudioError(`Invalid RomDeck endpoint URL: ${raw}`, 'BAD_ENDPOINT')
  }
  return raw.replace(/\/+$/u, '')
}

function inferDims(manifest: GameManifest): '2d' | '3d' {
  if (manifest.template === 'voxel') return '3d'
  if (Array.isArray(manifest.runtime) && manifest.runtime.includes('three')) return '3d'
  return '2d'
}

function inferOrientation(manifest: GameManifest): 'portrait' | 'landscape' | 'flex' {
  if (manifest.orientation === 'landscape') return 'landscape'
  if (manifest.orientation === 'portrait') return 'portrait'
  return 'portrait'
}

async function readOptionalPublishedUrl(dir: string): Promise<string | undefined> {
  try {
    const pub = await readJson<{ url?: string }>(paths.published(dir))
    if (typeof pub?.url === 'string' && /^https:\/\/\S+$/u.test(pub.url.trim())) {
      return pub.url.trim()
    }
  } catch {
    // not published to GitHub Pages
  }
  return undefined
}

async function readOptionalCover(dir: string): Promise<{ bytes: Buffer; filename: string; contentType: string } | null> {
  const coverPath = paths.cover(dir)
  try {
    const info = await stat(coverPath)
    if (!info.isFile() || info.size === 0 || info.size > ROMDECK_MAX_COVER_BYTES) return null
    const bytes = await readFile(coverPath)
    return { bytes, filename: 'cover.jpg', contentType: 'image/jpeg' }
  } catch {
    return null
  }
}

async function ensureBuiltHtmlPath(dir: string): Promise<string> {
  const artifact = paths.artifact(dir)
  try {
    await stat(artifact)
    return artifact
  } catch {
    const build = await buildProject(dir, 'Built for RomDeck submission')
    await writeState(dir, build)
    return build.artifact
  }
}

export async function submitProjectToRomDeck(opts: SubmitRomDeckOptions) {
  const {
    dir,
    creatorName,
    contact,
    title,
    tagline,
    controls,
    orientation,
    dims,
    sourceUrl,
    note,
    bundleMode = 'auto',
    gameSlug,
    releaseNotes,
    creatorToken,
    rightsConfirmed,
    endpoint,
    studioVersion = ROMDECK_STUDIO_VERSION,
    onApprove,
    signal,
  } = opts

  const cleanGameSlug = String(gameSlug || '').trim().toLowerCase()
  const resolvedToken = (creatorToken || process.env.ROMDECK_CREATOR_TOKEN || '').trim()
  const isCreatorUpdate = Boolean(cleanGameSlug && resolvedToken)

  const cleanCreator = String(creatorName || '').trim()
  const cleanContact = String(contact || '').trim()

  if (!isCreatorUpdate) {
    if (!cleanCreator || !cleanContact) {
      throw new StudioError(
        'Both `creatorName` (your name or @handle) and `contact` (@handle or email) are required to submit to RomDeck.',
        'MISSING_CREATOR',
      )
    }
    if (rightsConfirmed !== true) {
      throw new StudioError(
        'Ask the user to confirm rights ownership and non-exclusive RomDeck showcase hosting, then pass `rightsConfirmed: true`.',
        'RIGHTS_REQUIRED',
      )
    }
  }

  const manifest = await loadManifest(dir)
  const finalTitle = (title || manifest.title || cleanGameSlug || '').trim().slice(0, 80)
  if (!finalTitle) {
    throw new StudioError('Game title is missing in game.json and options.', 'MISSING_TITLE')
  }

  const finalOrientation = orientation && ['portrait', 'landscape', 'flex'].includes(orientation)
    ? orientation
    : inferOrientation(manifest)
  const finalDims = dims === '2d' || dims === '3d' ? dims : inferDims(manifest)
  const resolvedSourceUrl = (sourceUrl || (await readOptionalPublishedUrl(dir)) || '').trim()
  if (resolvedSourceUrl && !/^https:\/\/\S+$/u.test(resolvedSourceUrl)) {
    throw new StudioError('`sourceUrl` must be a valid https:// URL when provided.', 'BAD_SOURCE_URL')
  }

  const htmlPath = await ensureBuiltHtmlPath(dir)
  const distDir = dirname(htmlPath)
  const distFiles = await collectDistFiles(distDir)
  const htmlBytes = await readFile(htmlPath)
  if (htmlBytes.byteLength === 0) {
    throw new StudioError('Built dist/index.html is empty.', 'EMPTY_BUILD')
  }

  const shouldZip = bundleMode === 'zip'
    || (bundleMode === 'auto' && (distFiles.length > 1 || htmlBytes.byteLength > ROMDECK_MAX_HTML_BYTES))

  let uploadBytes: Buffer
  let bundleKind: 'html' | 'zip'
  let fileCount = 1

  if (shouldZip) {
    const entries = await Promise.all(
      distFiles.map(async f => ({ name: f.name, data: await readFile(f.full) })),
    )
    uploadBytes = createZipBuffer(entries)
    bundleKind = 'zip'
    fileCount = entries.length
    if (uploadBytes.byteLength > ROMDECK_MAX_ZIP_BYTES) {
      const mb = (uploadBytes.byteLength / (1024 * 1024)).toFixed(2)
      throw new StudioError(
        `Packed ZIP bundle is ${mb} MB, which exceeds RomDeck's 25.00 MB limit.`,
        'BUNDLE_TOO_LARGE',
      )
    }
  } else {
    if (htmlBytes.byteLength > ROMDECK_MAX_HTML_BYTES) {
      const mb = (htmlBytes.byteLength / (1024 * 1024)).toFixed(2)
      throw new StudioError(
        `Built dist/index.html is ${mb} MB, which exceeds RomDeck's 8.00 MB single-HTML limit (pass bundleMode: "zip" for up to 25 MB).`,
        'BUNDLE_TOO_LARGE',
      )
    }
    uploadBytes = htmlBytes
    bundleKind = 'html'
  }

  const cover = await readOptionalCover(dir)
  const baseUrl = normalizeEndpoint(endpoint)
  const sizeMb = (uploadBytes.byteLength / (1024 * 1024)).toFixed(2)
  const kindDescEn = bundleKind === 'zip' ? `${sizeMb} MB ZIP (${fileCount} files)` : `${sizeMb} MB HTML`
  const kindDescZh = bundleKind === 'zip' ? `${sizeMb} MB ZIP（${fileCount} 个文件）` : `${sizeMb} MB 自包含 HTML`

  if (onApprove) {
    await onApprove({
      en: isCreatorUpdate
        ? `Upload candidate update for "${cleanGameSlug}" (${kindDescEn}${cover ? ' + cover' : ''}) to RomDeck (${baseUrl}) using your Creator Token.`
        : `Upload "${finalTitle}" (${kindDescEn}${cover ? ' + cover' : ''}) to RomDeck (${baseUrl}) for playtest review. Creators keep 100% copyright.`,
      zh: isCreatorUpdate
        ? `使用 Creator Token 为已上架游戏 ${cleanGameSlug} 提交更新包（${kindDescZh}${cover ? ' + 封面' : ''}）到 RomDeck 游盒（${baseUrl}）。`
        : `将《${finalTitle}》（${kindDescZh}${cover ? ' + 封面' : ''}）上传至 RomDeck 游盒（${baseUrl}）沙箱预览并进入试玩审核队列，创作者保留 100% 版权。`,
    })
  }

  const form = new FormData()
  if (bundleKind === 'zip') {
    form.set('zip', new Blob([new Uint8Array(uploadBytes)], { type: 'application/zip' }), `${cleanGameSlug || 'bundle'}.zip`)
  } else {
    form.set('html', new Blob([new Uint8Array(uploadBytes)], { type: 'text/html; charset=utf-8' }), 'index.html')
  }
  if (cover) {
    form.set('cover', new Blob([new Uint8Array(cover.bytes)], { type: cover.contentType }), cover.filename)
  }

  const headers: Record<string, string> = {
    'X-RomDeck-Client': `dsh-game-studio/${studioVersion}`,
  }
  let targetUrl: string

  if (isCreatorUpdate) {
    headers.Authorization = `Bearer ${resolvedToken}`
    targetUrl = `${baseUrl}/api/creator/release`
    form.set('meta', JSON.stringify({
      game_slug: cleanGameSlug,
      title: finalTitle,
      release_notes: (releaseNotes || note || '').trim().slice(0, 280),
      orientation: finalOrientation,
      dims: finalDims,
      ...(tagline ? { tagline: tagline.trim().slice(0, 140) } : {}),
      ...(controls ? { controls: controls.trim().slice(0, 200) } : {}),
      studio_version: studioVersion,
    }))
  } else {
    targetUrl = `${baseUrl}/api/submissions/upload`
    form.set('meta', JSON.stringify({
      title: finalTitle,
      creator_name: cleanCreator.slice(0, 60),
      contact: cleanContact.slice(0, 120),
      orientation: finalOrientation,
      dims: finalDims,
      tagline: (tagline || manifest.style || '').trim().slice(0, 140),
      controls: (controls || '').trim().slice(0, 200),
      note: (note || releaseNotes || '').trim().slice(0, 300),
      ...(resolvedSourceUrl ? { source_url: resolvedSourceUrl.slice(0, 500) } : {}),
      rights_confirmed: true,
      studio_version: studioVersion,
    }))
  }

  let res: Response
  try {
    res = await fetch(targetUrl, {
      method: 'POST',
      headers,
      body: form,
      signal,
    })
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    throw new StudioError(`Failed to reach RomDeck upload API (${baseUrl}): ${msg}`, 'ROMDECK_NETWORK')
  }

  const payload = (await res.json().catch(() => null)) as Record<string, unknown> | null
  if (!res.ok || !payload || payload.ok !== true) {
    const code = typeof payload?.error === 'string' ? payload.error : `http_${res.status}`
    throw new StudioError(`RomDeck rejected submission (${res.status}): ${code}`, 'ROMDECK_REJECTED')
  }

  const receipt: RomDeckSubmissionReceipt = {
    id: Number(payload.id || 0),
    slug: String(payload.game_slug || payload.slug || cleanGameSlug || ''),
    lookupKey: String(payload.lookup_key || ''),
    status: String(payload.status || 'pending'),
    endpoint: baseUrl,
    bundleKind: payload.bundle_kind === 'zip' ? 'zip' : bundleKind,
    previewUrl: String(payload.preview_url || ''),
    statusUrl: String(payload.status_url || ''),
    apiStatusUrl: String(payload.api_status_url || ''),
    contentHash: String(payload.content_hash || sha256(uploadBytes)),
    bundleBytes: Number(payload.bundle_bytes || uploadBytes.byteLength),
    coverUploaded: Boolean(payload.cover_uploaded ?? Boolean(cover)),
    submittedAt: new Date().toISOString(),
  }

  await writeJson(paths.romdeck(dir), receipt)

  return {
    project: dir,
    duplicate: Boolean(payload.duplicate),
    isUpdate: isCreatorUpdate,
    fileCount,
    ...receipt,
  }
}

export async function checkRomDeckSubmission(dir: string, options: { endpoint?: string; signal?: AbortSignal } = {}) {
  let saved: RomDeckSubmissionReceipt
  try {
    saved = await readJson<RomDeckSubmissionReceipt>(paths.romdeck(dir))
  } catch {
    throw new StudioError(
      'This game has not been submitted to RomDeck yet (.studio/romdeck.json not found).',
      'NO_SUBMISSION',
    )
  }
  const baseUrl = normalizeEndpoint(options.endpoint || saved.endpoint)
  const url = `${baseUrl}/api/submissions?id=${encodeURIComponent(String(saved.id))}&key=${encodeURIComponent(saved.lookupKey)}`
  let res: Response
  try {
    res = await fetch(url, { method: 'GET', signal: options.signal })
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    throw new StudioError(`Failed to check RomDeck status (${baseUrl}): ${msg}`, 'ROMDECK_NETWORK')
  }
  const payload = (await res.json().catch(() => null)) as { ok?: boolean; error?: string; submission?: Record<string, unknown> } | null
  if (!res.ok || !payload?.ok || !payload.submission) {
    const code = payload?.error || `http_${res.status}`
    throw new StudioError(`RomDeck status check failed (${res.status}): ${code}`, 'ROMDECK_STATUS_FAILED')
  }
  const sub = payload.submission
  const updated: RomDeckSubmissionReceipt = {
    ...saved,
    status: String(sub.status || saved.status),
    reviewNote: typeof sub.review_note === 'string' ? sub.review_note : null,
    previewUrl: typeof sub.preview_url === 'string' ? sub.preview_url : saved.previewUrl,
  }
  await writeJson(paths.romdeck(dir), updated)
  return {
    project: dir,
    ...updated,
    createdAt: sub.created_at ?? null,
  }
}
