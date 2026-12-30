/** Read-only history. Project files cannot authorize uploads or supply receipts. */
import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, mkdir, open, opendir, realpath, type FileHandle } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, sep } from 'node:path'
import { DISTRIBUTION_TARGETS, type TargetId } from './distribution-targets.ts'
import { paths } from './project.ts'
import { readRomDeckReceipt } from './romdeck.ts'
import { StudioError } from './util.ts'

export type ReleaseBuild = {
  target: TargetId
  build: string
  file: string
  bytes: number
  sha256: string
  createdAt: string
  version?: string
  state: 'prepared' | 'uploaded' | 'preview' | 'saved' | 'attempted' | 'local'
  integrity: 'verified' | 'changed' | 'missing'
  wechatCheck?: { status: 'pass' | 'blocked'; checkedImages: number }
  receiptId?: string
}

export type ReleaseHistory = {
  builds: ReleaseBuild[]
  romdeck?: { id: number; slug: string; status: string; submittedAt: string; contentHash: string; bundleBytes: number }
  truncated: boolean
}

const MAX_SCAN = 2048 // entries per directory, including unrelated files
const MAX_CANDIDATES = 128
const MAX_JSON = 64 * 1024
const MAX_ZIP = 128 * 1024 * 1024
const MAX_ROWS = 20
const HASH_BUDGET = 256 * 1024 * 1024

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

function timestamp(value: unknown): string | undefined {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/u.test(value)) return
  const time = new Date(value)
  const iso = value.includes('.') ? value : value.slice(0, -1) + '.000Z'
  if (Number.isFinite(time.getTime()) && time.toISOString() === iso) return iso
}

async function directory(path: string) {
  return (await lstat(path).catch(() => undefined))?.isDirectory() === true
}

// A private ticket directory must not be redirected into a project by a link.
// Check the three components created by distribution.ts beneath the user's home.
export async function privateDirectory(dir: string, root: string, create = false) {
  if (create) {
    const home = dirname(dirname(dirname(root)))
    const delta = relative(await realpath(dir), join(await realpath(home), relative(home, root)))
    if (delta !== '..' && !delta.startsWith('..' + sep) && !isAbsolute(delta)) return false
  }
  for (const path of [dirname(dirname(root)), dirname(root), root]) {
    // Check each parent before creating the child. Recursive mkdir follows links.
    if (create) await mkdir(path, { mode: 0o700 }).catch(error => {
      if (error.code !== 'EEXIST') throw error
    })
    if (!await directory(path)) return false
  }
  const delta = relative(await realpath(dir), await realpath(root))
  return delta === '..' || delta.startsWith('..' + sep) || isAbsolute(delta)
}

// Never open a FIFO or a link. Pin the checked inode for the duration of a
// bounded read, including when a concurrent prepare replaces its ticket.
export async function regular<T>(file: string, read: (handle: FileHandle, size: number, mtime: Date) => Promise<T>) {
  const before = await lstat(file).catch(() => undefined)
  if (!before?.isFile() || before.nlink !== 1) return
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => undefined)
  if (!handle) return
  try {
    const stat = await handle.stat()
    if (!stat.isFile() || stat.ino !== before.ino || stat.dev !== before.dev || stat.nlink !== 1) return
    const value = await read(handle, stat.size, stat.mtime)
    const after = await handle.stat()
    if (after.size === stat.size && after.mtimeMs === stat.mtimeMs && after.nlink === 1) return value
  } catch { /* Skip incomplete or unreadable records without returning filesystem errors. */ }
  finally { await handle.close() }
}

function metadata(file: string, target: TargetId, build: string) {
  return regular(file, async (handle, size, mtime) => {
    if (!size || size > MAX_JSON) return
    const data = Buffer.alloc(size)
    let offset = 0
    while (offset < size) {
      const { bytesRead } = await handle.read(data, offset, size - offset, offset)
      if (!bytesRead) return
      offset += bytesRead
    }
    const info = record(JSON.parse(data.toString('utf8')))
    const { bytes, sha256 } = info
    if (info.target !== target || info.build !== build || typeof bytes !== 'number'
      || !Number.isSafeInteger(bytes) || bytes <= 0 || bytes > MAX_ZIP
      || typeof sha256 !== 'string' || !/^[0-9a-f]{64}$/u.test(sha256)) return
    return { info, bytes, sha256, mtime: mtime.toISOString() }
  })
}

const RECEIPT_IDS: Partial<Record<TargetId, string[]>> = {
  douyin: ['task_id', 'taskId'], xiaohongshu: ['fileId'],
  taptap: ['versionId', 'version_id', 'packageId', 'package_id'], roblox: ['revisionId'],
}

function receiptId(target: TargetId, value: unknown) {
  const receipt = record(value)
  for (const key of RECEIPT_IDS[target] ?? []) {
    const id = receipt[key]
    if (typeof id === 'number' && Number.isSafeInteger(id) && id > 0) return String(id)
    if (typeof id === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,255}$/u.test(id) && !/^0+$/u.test(id)) return id
  }
}

export async function trustedTicket(dir: string, target: TargetId, build: string, tickets: string) {
  const folder = join(paths.exportDir(dir), build)
  const ticket = await metadata(join(tickets, build + '.json'), target, build)
  if (ticket && ticket.info.project === dir
    && ticket.info.upload === (target === 'roblox' ? 'place-save-only' : 'developer-cli')
    && ticket.info.outDir === folder && ticket.info.file === join(folder, target + '.zip')) return ticket
}

async function describe(dir: string, target: TargetId, build: string, hasExports: boolean, tickets?: string) {
  const folder = join(paths.exportDir(dir), build)
  const file = join(folder, target + '.zip')
  const exists = hasExports && await directory(folder)
  const trusted = tickets ? await trustedTicket(dir, target, build, tickets) : undefined
  // Do not follow any path in a record, even if the project was copied from
  // another machine. Recompute paths from the validated directory name.
  const local = exists && await metadata(join(folder, 'build.json'), target, build)
  const data = trusted ?? local
  if (!data) return
  const { info, bytes, sha256 } = data
  // rc.13 has no createdAt. Upload rewrites the ticket but leaves build.json in place.
  const createdAt = timestamp(info.createdAt) ?? (local && local.sha256 === sha256 ? local.mtime : data.mtime)
  const row: ReleaseBuild = { target, build, file, bytes, sha256, createdAt,
    integrity: 'missing', state: 'local' }
  const version = record(info.profile).version
  if (target === 'wxgame' && typeof version === 'string' && /^\d{1,6}\.\d{1,6}\.\d{1,6}$/u.test(version)) row.version = version
  if (trusted) {
    const success = target === 'roblox' ? 'saved' : target === 'btoy' ? 'preview' : 'uploaded'
    if (info.state === success) {
      row.state = success
      const id = receiptId(target, info.receipt)
      if (id) row.receiptId = id
    } else if (info.state === 'prepared') {
      const marker = await lstat(join(tickets!, build + '.attempt')).catch(error => {
        if (error.code !== 'ENOENT') throw new StudioError('Cannot check the upload attempt.', 'BAD_BUILD')
      })
      if (!marker) row.state = 'prepared'
      else if (marker.isFile() && marker.nlink === 1) row.state = 'attempted'
    }
    const { status, checkedImages } = record(info.wechatCheck)
    if (target === 'wxgame' && (status === 'pass' || status === 'blocked') && typeof checkedImages === 'number'
      && Number.isSafeInteger(checkedImages) && checkedImages >= 0) row.wechatCheck = { status, checkedImages: checkedImages || 0 }
  }
  return { row, exists }
}

async function integrity(row: ReleaseBuild): Promise<ReleaseBuild['integrity']> {
  // Metadata is sorted before hashing. Recheck both directories after that gap.
  if (!await directory(dirname(dirname(row.file))) || !await directory(dirname(row.file))) return 'missing'
  return await regular<ReleaseBuild['integrity']>(row.file, async (handle, size) => {
    if (size !== row.bytes) return 'changed'
    const hash = createHash('sha256')
    const stream = handle.createReadStream({ autoClose: false, end: size - 1 })
    for await (const chunk of stream) hash.update(chunk)
    return hash.digest('hex') === row.sha256 ? 'verified' : 'changed'
  }) ?? 'missing'
}

export async function releaseHistory(dir: string, target: string, ticketDir: string): Promise<ReleaseHistory> {
  const result: ReleaseHistory = { builds: [], truncated: false }
  if (target === 'romdeck') {
    const receipt = await readRomDeckReceipt(dir)
    if (receipt) {
      const { id, slug, contentHash, bundleBytes } = receipt
      const status = receipt.status === 'rejected' && receipt.superseded === true ? 'superseded' : receipt.status
      // Do not echo human-readable timestamps, which may include comments.
      const submittedAt = new Date(receipt.submittedAt).toISOString()
      result.romdeck = { id, slug, status, submittedAt, contentHash, bundleBytes }
    }
    return result
  }
  const platform = DISTRIBUTION_TARGETS.find(item => item.id === target)
  if (!platform) throw new StudioError('Unknown distribution target.', 'BAD_TARGET')
  const exports = paths.exportDir(dir)
  const hasExports = await directory(exports)
  const tickets = (platform.upload !== 'manual' || target === 'roblox') && await privateDirectory(dir, ticketDir) ? ticketDir : undefined
  const names = new Set<string>()
  async function scan(folder: string, privateFiles: boolean) {
    let scanned = 0
    const entries = await opendir(folder).catch(() => undefined)
    if (!entries) return
    for await (const item of entries) {
      if (++scanned > MAX_SCAN) { result.truncated = true; break }
      if (privateFiles ? !(item.isFile() && item.name.endsWith('.json')) : !item.isDirectory()) continue
      const name = privateFiles ? item.name.slice(0, -5) : item.name
      if (name.startsWith(target + '-') && /^[a-z0-9]{1,16}-[a-f0-9]{6}$/u.test(name.slice(target.length + 1))) names.add(name)
    }
  }
  if (hasExports) await scan(exports, false)
  if (tickets) await scan(tickets, true)
  if (names.size > MAX_CANDIDATES) result.truncated = true
  const candidates = []
  for (const build of [...names].sort().reverse().slice(0, MAX_CANDIDATES)) {
    const entry = await describe(dir, platform.id, build, hasExports, tickets)
    if (entry) candidates.push(entry)
  }
  candidates.sort((a, b) => b.row.createdAt.localeCompare(a.row.createdAt))
  let remaining = HASH_BUDGET
  for (const { row, exists } of candidates) {
    if (result.builds.length === MAX_ROWS || (exists && row.bytes > remaining)) { result.truncated = true; break }
    if (exists) {
      remaining -= row.bytes
      row.integrity = await integrity(row)
    }
    result.builds.push(row)
  }
  return result
}
