/**
 * One-click RomDeck (https://romdeck.com) submission, multi-file ZIP upload,
 * Creator Token release updates, and status-check integration.
 *
 * - Single-file HTML (`dist/index.html` <= 8 MB) -> `POST /api/submissions/upload` (`html`)
 * - Multi-file static bundle (e.g. `.glb`/`.gltf`/audio in `dist/`, <= 25 MB) -> pure-Node ZIP (`zip`)
 * - Authenticated creator update (`gameSlug` + `creatorToken` / `ROMDECK_CREATOR_TOKEN`) -> `POST /api/creator/release`
 */
import { lstat, readdir, readFile, realpath, stat } from 'node:fs/promises'
import { dirname, join, relative } from 'node:path'
import { createZipBuffer } from './zip.ts'
export { createZipBuffer } from './zip.ts'
import { buildProject } from './build.ts'
import { writeState } from './assets.ts'
import { loadManifest, paths, type GameManifest } from './project.ts'
import { readJson, serialized, sha256, StudioError, writeJson } from './util.ts'

export const DEFAULT_ROMDECK_ENDPOINT = 'https://romdeck.com'
export const ROMDECK_MAX_HTML_BYTES = 8 * 1024 * 1024
export const ROMDECK_MAX_ZIP_BYTES = 25 * 1024 * 1024
export const ROMDECK_MAX_COVER_BYTES = 1536 * 1024
export const ROMDECK_STUDIO_VERSION = '0.1.0-rc.13'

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
  isUpdate?: boolean
  /** Approval does not verify that the public game is reachable or matches this bundle. */
  lastApproved?: { id: number; slug: string; contentHash: string }
  previousCandidate?: { id: number; slug: string; contentHash: string }
  superseded?: boolean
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
  replacePending?: boolean
  creatorToken?: string
  rightsConfirmed?: boolean
  endpoint?: string
  studioVersion?: string
  onApprove?: (notice: { en: string; zh: string }) => Promise<void>
  signal?: AbortSignal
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

// Only the caller may select a private HTTPS origin or a loopback fixture.
// A checked-out game and its saved links must never select the next network destination.
function normalizeEndpoint(endpoint = DEFAULT_ROMDECK_ENDPOINT): string {
  try {
    const url = new URL(endpoint)
    const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
    if ((url.protocol === 'https:' || (url.protocol === 'http:' && loopback))
      && !url.username && !url.password && url.pathname === '/' && !url.search && !url.hash) return url.origin
  } catch { /* Do not include untrusted URLs or credentials in errors. */ }
  throw new StudioError('Use a RomDeck HTTPS origin, or an explicit loopback test endpoint.', 'BAD_ENDPOINT')
}

const SLUG = /^[a-z0-9][a-z0-9-]{0,79}$/u
const HASH = /^[a-f0-9]{8,64}$/iu
const STATUS = ['pending', 'approved', 'rejected']
const invalidReceipt = () => new StudioError(
  'RomDeck did not return a matching receipt. Check the original submission before retrying.', 'ROMDECK_BAD_RECEIPT',
)

function checkId(id: unknown, slug: unknown, key: unknown, status: unknown) {
  if (typeof id !== 'number' || !Number.isSafeInteger(id) || id <= 0
    || typeof slug !== 'string' || !SLUG.test(slug)
    || typeof key !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/u.test(key)
    || typeof status !== 'string' || !STATUS.includes(status)) throw invalidReceipt()
}

async function localInfo(file: string) {
  const info = await lstat(file).catch(error => {
    if (error.code !== 'ENOENT') throw error
  })
  if (info?.isSymbolicLink()) throw invalidReceipt()
  return info
}

function checkLinks(receipt: RomDeckSubmissionReceipt) {
  const { id, lookupKey, endpoint, statusUrl, apiStatusUrl, previewUrl } = receipt
  for (const [name, link] of Object.entries({ statusUrl, apiStatusUrl, previewUrl })) {
    if (link === '' || link === undefined) continue
    if (typeof link !== 'string' || !URL.canParse(link)) throw invalidReceipt()
    const url = new URL(link)
    if (url.username || url.password) throw invalidReceipt()
    if (name === 'previewUrl') {
      if (![endpoint, 'https://play.finiyang.com'].includes(url.origin)
        || url.pathname !== `/preview/${lookupKey}/`) throw invalidReceipt()
    } else if (![endpoint, DEFAULT_ROMDECK_ENDPOINT].includes(url.origin)
      || url.searchParams.get('id') !== String(id) || url.searchParams.get('key') !== lookupKey) throw invalidReceipt()
  }
}

export async function readRomDeckReceipt(dir: string): Promise<RomDeckSubmissionReceipt | undefined> {
  await localInfo(paths.studio(dir))
  const file = paths.romdeck(dir)
  const info = await localInfo(file)
  if (!info) return undefined
  if (!info.isFile() || info.size > 64 * 1024) throw invalidReceipt()
  const saved = await readJson<RomDeckSubmissionReceipt>(file)
  if (!saved || typeof saved !== 'object') throw invalidReceipt()
  checkId(saved.id, saved.slug, saved.lookupKey, saved.status)
  if (typeof saved.endpoint !== 'string' || normalizeEndpoint(saved.endpoint) !== saved.endpoint
      || typeof saved.contentHash !== 'string' || !HASH.test(saved.contentHash)
      || !Number.isSafeInteger(saved.bundleBytes) || saved.bundleBytes <= 0
      || !['html', 'zip'].includes(saved.bundleKind)
      || typeof saved.submittedAt !== 'string' || !Number.isFinite(Date.parse(saved.submittedAt))
      || (saved.isUpdate !== undefined && typeof saved.isUpdate !== 'boolean')) throw invalidReceipt()
  for (const item of [saved.lastApproved, saved.previousCandidate]) {
    if (item === undefined) continue
    if (!item || !Number.isSafeInteger(item.id) || item.id <= 0 || item.slug !== saved.slug
      || typeof item.contentHash !== 'string' || !HASH.test(item.contentHash)) throw invalidReceipt()
  }
  checkLinks(saved)
  return saved
}

function checkOrigin(saved: RomDeckSubmissionReceipt | undefined, origin: string) {
  if (saved && saved.endpoint !== origin) {
    throw new StudioError('The receipt belongs to another origin. Explicitly specify the trusted RomDeck origin.', 'BAD_ENDPOINT')
  }
}

function summary(receipt: Pick<RomDeckSubmissionReceipt, 'id' | 'slug' | 'contentHash'>) {
  return { id: receipt.id, slug: receipt.slug, contentHash: receipt.contentHash }
}

// A second client may have advanced the project while the first awaited a remote response.
async function saveReceipt(dir: string, saved: RomDeckSubmissionReceipt | undefined, next: RomDeckSubmissionReceipt) {
  const current = await readRomDeckReceipt(dir)
  if (JSON.stringify(current) !== JSON.stringify(saved)) {
    throw new StudioError('A newer receipt is present. Check its status before retrying.', 'ROMDECK_RECEIPT_CHANGED')
  }
  await writeJson(paths.romdeck(dir), next)
}

function requestSignal(signal?: AbortSignal) {
  const deadline = AbortSignal.timeout(90_000)
  return signal ? AbortSignal.any([signal, deadline]) : deadline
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
  return serialized(`${await realpath(opts.dir)}\0romdeck`, () => submitNow(opts))
}

async function submitNow(opts: SubmitRomDeckOptions) {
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
  const baseUrl = normalizeEndpoint(endpoint)
  const saved = await readRomDeckReceipt(dir)
  checkOrigin(saved, baseUrl)
  const isCreatorUpdate = Boolean(cleanGameSlug || creatorToken || opts.replacePending)
  // The default environment token belongs only to the official service.
  const resolvedToken = (creatorToken || (baseUrl === DEFAULT_ROMDECK_ENDPOINT ? process.env.ROMDECK_CREATOR_TOKEN : '') || '').trim()
  if (isCreatorUpdate) {
    if (!SLUG.test(cleanGameSlug) || (saved && saved.slug !== cleanGameSlug)) {
      throw new StudioError('Use the confirmed gameSlug for this project. Check its submission first.', 'ROMDECK_SLUG_MISMATCH')
    }
    if (!resolvedToken || /[\s\x00-\x1f]/u.test(resolvedToken)) {
      throw new StudioError('A Creator Token is required for this update. Private origins require an explicit token.', 'CREATOR_TOKEN_REQUIRED')
    }
  } else if (saved?.isUpdate || saved?.status === 'approved' || saved?.lastApproved) {
    throw new StudioError('Use gameSlug and a Creator Token to update the existing game.', 'ROMDECK_UPDATE_REQUIRED')
  }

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

  const hash = sha256(uploadBytes)
  const replacing = isCreatorUpdate && saved?.isUpdate === true && saved.status === 'pending'
  if (!opts.replacePending && saved?.status === 'pending' && Boolean(saved.isUpdate) === isCreatorUpdate && saved.contentHash === hash) {
    return { project: dir, duplicate: true, fileCount, ...saved, isUpdate: isCreatorUpdate }
  }
  if (replacing && opts.replacePending !== true) {
    throw new StudioError(`This would supersede pending candidate #${saved.id}. Confirm before passing replacePending=true.`, 'ROMDECK_REPLACE_REQUIRED')
  }
  const cover = await readOptionalCover(dir)
  const sizeMb = (uploadBytes.byteLength / (1024 * 1024)).toFixed(2)
  const kindDescEn = bundleKind === 'zip' ? `${sizeMb} MB ZIP (${fileCount} files)` : `${sizeMb} MB HTML`
  const kindDescZh = bundleKind === 'zip' ? `${sizeMb} MB ZIP（${fileCount} 个文件）` : `${sizeMb} MB 自包含 HTML`

  if (onApprove) {
    await onApprove({
      en: isCreatorUpdate
        ? `Upload candidate update for "${cleanGameSlug}" (${kindDescEn}${cover ? ' + cover' : ''}) to RomDeck (${baseUrl}) using your Creator Token.${replacing ? ` This replaces pending candidate #${saved.id}.` : ''}`
        : `Upload "${finalTitle}" (${kindDescEn}${cover ? ' + cover' : ''}) to RomDeck (${baseUrl}) for playtest review. Creators keep 100% copyright.`,
      zh: isCreatorUpdate
        ? `使用 Creator Token 为已上架游戏 ${cleanGameSlug} 提交更新包（${kindDescZh}${cover ? ' + 封面' : ''}）到 RomDeck 游盒（${baseUrl}）。${replacing ? `这会取代待审候选 #${saved.id}。` : ''}`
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
      method: 'POST', headers, body: form, redirect: 'error', signal: requestSignal(signal),
    })
  } catch {
    throw new StudioError('RomDeck upload outcome unknown. Check the submission before retrying.', 'ROMDECK_NETWORK')
  }

  const payload = (await res.json().catch(() => null)) as Record<string, unknown> | null
  if (!res.ok || !payload || payload.ok !== true) {
    // Server error text can contain credentials or internal exception details.
    const reason = ['invalid_creator_token', 'unknown_game_slug', 'forbidden_game_owner', 'rate_limited',
      'creator_rate_limited', 'bundle_too_large', 'invalid_zip_bundle', 'invalid_html_bundle']
      .find(code => code === payload?.error)
    throw new StudioError(`RomDeck did not confirm submission (${reason ?? res.status}). Check status before retrying.`, 'ROMDECK_REJECTED')
  }

  const slug = payload.game_slug ?? payload.slug
  checkId(payload.id, slug, payload.lookup_key, payload.status)
  if ((payload.game_slug !== undefined && payload.slug !== undefined && payload.slug !== slug)
    || (isCreatorUpdate && (slug !== cleanGameSlug || payload.id === saved?.id))
    || (payload.bundle_kind !== undefined && payload.bundle_kind !== bundleKind)
    || (payload.content_hash !== undefined && (typeof payload.content_hash !== 'string' || payload.content_hash.toLowerCase() !== hash))
    || (payload.bundle_bytes !== undefined && payload.bundle_bytes !== uploadBytes.byteLength)) throw invalidReceipt()

  const receipt: RomDeckSubmissionReceipt = {
    id: payload.id as number,
    slug: slug as string,
    lookupKey: payload.lookup_key as string,
    status: payload.status as string,
    endpoint: baseUrl, bundleKind, isUpdate: isCreatorUpdate,
    previewUrl: String(payload.preview_url ?? ''),
    statusUrl: String(payload.status_url ?? ''),
    apiStatusUrl: String(payload.api_status_url ?? ''),
    contentHash: hash,
    bundleBytes: uploadBytes.byteLength,
    coverUploaded: Boolean(payload.cover_uploaded ?? cover),
    submittedAt: new Date().toISOString(),
  }
  checkLinks(receipt)
  if (receipt.status === 'approved') receipt.lastApproved = summary(receipt)
  else if (saved?.status === 'approved') receipt.lastApproved = summary(saved)
  else if (saved?.lastApproved) receipt.lastApproved = summary(saved.lastApproved)
  if (replacing) receipt.previousCandidate = summary(saved)
  await saveReceipt(dir, saved, receipt)

  return { project: dir, duplicate: payload.duplicate === true, fileCount, ...receipt }
}

interface CheckOptions { endpoint?: string; signal?: AbortSignal; gameSlug?: string }

export async function checkRomDeckSubmission(dir: string, options: CheckOptions = {}) {
  return serialized(`${await realpath(dir)}\0romdeck`, () => checkNow(dir, options))
}

async function checkNow(dir: string, options: CheckOptions) {
  const saved = await readRomDeckReceipt(dir)
  if (!saved) throw new StudioError('This game has no RomDeck submission receipt.', 'NO_SUBMISSION')
  const baseUrl = normalizeEndpoint(options.endpoint)
  checkOrigin(saved, baseUrl)
  const expected = options.gameSlug?.trim().toLowerCase()
  if (expected && expected !== saved.slug && (saved.isUpdate || saved.status !== 'pending')) {
    throw new StudioError('The requested gameSlug does not match the saved submission.', 'ROMDECK_SLUG_MISMATCH')
  }
  const url = `${baseUrl}/api/submissions?id=${saved.id}&key=${encodeURIComponent(saved.lookupKey)}`
  let res: Response
  try {
    res = await fetch(url, { method: 'GET', redirect: 'error', signal: requestSignal(options.signal) })
  } catch {
    throw new StudioError('Could not check RomDeck status. The saved receipt is unchanged.', 'ROMDECK_NETWORK')
  }
  const payload = (await res.json().catch(() => null)) as { ok?: boolean; submission?: Record<string, unknown> } | null
  if (!res.ok || payload?.ok !== true || !payload.submission) {
    throw new StudioError(`RomDeck status check failed (${res.status}).`, 'ROMDECK_STATUS_FAILED')
  }
  const sub = payload.submission
  const slug = sub.game_slug ?? sub.slug
  checkId(sub.id, slug, saved.lookupKey, sub.status)
  if (sub.id !== saved.id || (sub.slug !== undefined && sub.slug !== slug)
    || (sub.lookup_key !== undefined && sub.lookup_key !== saved.lookupKey)
    || (saved.status !== 'pending' && saved.status !== sub.status)) throw invalidReceipt()

  // Initial review can assign a final slug. Never silently change a creator-update target.
  if (slug !== saved.slug) {
    if (saved.isUpdate || saved.status !== 'pending' || sub.status !== 'approved') throw invalidReceipt()
    if (expected !== slug) throw new StudioError(
      `Review assigned "${slug}" instead of "${saved.slug}". Confirm the final gameSlug and check status again.`, 'ROMDECK_SLUG_CHANGED')
  } else if (expected && expected !== slug) throw invalidReceipt()

  const updated: RomDeckSubmissionReceipt = {
    ...saved, slug: slug as string, status: sub.status as string,
    reviewNote: typeof sub.review_note === 'string' ? sub.review_note.slice(0, 2000) : null,
    previewUrl: sub.preview_url === undefined ? saved.previewUrl : String(sub.preview_url ?? ''),
  }
  checkLinks(updated)
  if (updated.status === 'approved') updated.lastApproved = summary(updated)
  updated.superseded = updated.status === 'rejected' && /^Superseded by newer creator release candidate/iu.test(updated.reviewNote ?? '')
  await saveReceipt(dir, saved, updated)
  return { project: dir, ...updated, createdAt: typeof sub.created_at === 'string' ? sub.created_at : null }
}
