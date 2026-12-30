/** Static checks for a Game Studio WeChat directory. Never load the exported JS as modules. */
import { lstat, readdir, readFile } from 'node:fs/promises'
import { extname, join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { crc32, inflateSync } from 'node:zlib'
import { decodePng } from './png.ts'
import { loadLedger, loadManifest, paths, readSlotArt, type GameManifest } from './project.ts'
import { sha256, StudioError } from './util.ts'

export interface WechatCheck {
  status: 'pass' | 'blocked'
  /** Image files in the package. Only PNGs are checked at the pixel-stream level. */
  checkedImages: number
  issues: Array<{ code: string; path: string; message: string }>
}

const MiB = 1024 * 1024
const maxBytes = 32 * MiB
export const WX_MAIN_PACKAGE_LIMIT_BYTES = 4 * MiB
export const STUDIO_WX_MANIFEST = '.studio-wx-manifest.json'
export function ignoredWechatEntry(name: string) {
  return name === '.DS_Store' || name === STUDIO_WX_MANIFEST || name.toLowerCase().endsWith('.md')
}
const fold = (name: string) => name.normalize('NFC').toLowerCase()
const object = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

function safe(name: unknown): name is string {
  return typeof name === 'string' && Buffer.byteLength(name) <= 1024 &&
    !/[\\:*?"<>|\x00-\x1f]/u.test(name) &&
    name.split('/').every(part => part && !/[. ]$/u.test(part) && !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/iu.test(part))
}

export function safeWechatFilename(name: unknown): name is string {
  return safe(name) && !name.includes('/')
}

class PathIssue extends StudioError {
  readonly issue: string
  readonly path: string
  readonly reason: string
  constructor(code: string, path: string, message: string) {
    super(`${code} (${path}): ${message}`, 'WX_CHECK_FAILED')
    this.issue = code
    this.path = path
    this.reason = message
  }
}

function reject(code: string, path: string, message: string): never {
  throw new PathIssue(code, path, message)
}

// Validate existing components before a reader or writer can follow a link.
// Missing files are handled by the caller (some are optional or not yet generated).
export async function guardWechatPaths(root: string, names: string[]) {
  const cache = new Map<string, string[]>()
  const info = await lstat(root).catch(error => { if (error.code !== 'ENOENT') throw error })
  if (info && !info.isDirectory()) reject('UNSAFE_PATH', '.', 'Expected an ordinary directory.')
  for (const name of names) {
    if (!safe(name)) reject('UNSAFE_PATH', '.', 'Invalid relative file name.')
    if (!info) continue
    let path = root
    for (const part of name.split('/')) {
      let entries = cache.get(path)
      if (!entries) {
        entries = await readdir(path)
        cache.set(path, entries)
      }
      if (!entries.includes(part)) {
        if (entries.some(actual => fold(actual) === fold(part))) reject('PATH_CASE', name, 'Check file name spelling and case.')
        break
      }
      path = join(path, part)
      const entry = await lstat(path)
      if (!entry.isFile() && !entry.isDirectory()) reject('UNSAFE_PATH', name, 'Links and special files are not supported.')
      if (entry.isFile() && entry.size > maxBytes) reject('TOO_LARGE', name, 'File exceeds the 32 MiB inspection limit.')
    }
  }
}

export async function guardWechatSlots(dir: string, manifest: GameManifest) {
  const slots = Object.entries(manifest.slots)
  if (slots.some(([name]) => !safeWechatFilename(name) || name === '__proto__')) {
    reject('UNSAFE_PATH', 'game.json', 'Expected simple slot names.')
  }
  await guardWechatPaths(dir, slots.map(([, spec]) => spec.file))
}

const adam7 = [[0, 0, 8, 8], [4, 0, 8, 8], [0, 4, 4, 8], [2, 0, 4, 4], [0, 2, 2, 4], [1, 0, 2, 2], [0, 1, 1, 2]] as const

// pngjs alone may stop after enough pixels. Check the complete chunk sequence,
// checksums, exact bounded inflate length and filters before decoding palette indices.
function validatePng(raw: Buffer, budget: { bytes: number; pixels: number }) {
  const invalid = () => { throw new Error('BAD_PNG') }
  const unsupported = (reason: string): never => { throw new StudioError(reason, 'PNG_UNCHECKED') }
  if (!raw.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')) ||
      raw.readUInt32BE(8) !== 13 || raw.toString('latin1', 12, 16) !== 'IHDR') invalid()
  const width = raw.readUInt32BE(16), height = raw.readUInt32BE(20)
  const depth = raw[24]!, kind = raw[25]!, interlace = raw[28]!
  const channels = [1, 0, 3, 1, 2, 0, 4][kind]
  if (!width || !height || !channels || ![1, 2, 4, 8, 16].includes(depth) ||
      (kind === 3 && depth === 16) || (kind !== 0 && kind !== 3 && depth < 8) ||
      raw[26] !== 0 || raw[27] !== 0 || interlace > 1) invalid()
  if (width > 16384 || height > 16384 || width * height > 16 * MiB) unsupported('PNG exceeds the image dimension or pixel limit.')

  const parts: Buffer[] = []
  let palette = 0, chunks = 0, transparency = false, ended = false, done = false
  for (let pos = 8; pos < raw.length;) {
    if (++chunks > 16384) unsupported('PNG contains more than 16384 chunks.')
    const size = raw.readUInt32BE(pos), end = pos + 8 + size
    const tag = raw.toString('latin1', pos + 4, pos + 8)
    if (end + 4 > raw.length || !/^[a-zA-Z]{4}$/u.test(tag) ||
        crc32(raw.subarray(pos + 4, end)) !== raw.readUInt32BE(end)) invalid()
    const data = raw.subarray(pos + 8, end)
    pos = end + 4
    if (chunks === 1) continue
    if (parts.length && tag !== 'IDAT') ended = true
    if (tag === 'IHDR') invalid()
    if (tag === 'PLTE') {
      if (parts.length || palette || transparency || kind === 0 || kind === 4 || !size || size > 768 || size % 3) invalid()
      palette = size / 3
      if (kind === 3 && palette > (1 << depth)) invalid()
    } else if (tag === 'tRNS') {
      if (parts.length || transparency || ![0, 2, 3].includes(kind)) invalid()
      if (kind === 3) {
        if (!palette || size > palette) invalid()
      } else {
        if (size !== (kind === 0 ? 2 : 6)) invalid()
        for (let i = 0; i < size; i += 2) if (data.readUInt16BE(i) >= (1 << depth)) invalid()
      }
      transparency = true
    } else if (tag === 'IDAT') {
      if (ended || (kind === 3 && !palette)) invalid()
      parts.push(data)
    } else if (tag === 'IEND') {
      if (size || pos !== raw.length || !parts.length) invalid()
      done = true
    } else if (['acTL', 'fcTL', 'fdAT'].includes(tag)) {
      unsupported('Animated PNG frames are unsupported. Use a static PNG.')
    } else if (/^[A-Z]/u.test(tag)) unsupported(`Cannot verify unknown critical PNG chunk ${tag}.`)
  }
  if (!done) invalid()

  const passes = interlace ? adam7 : [[0, 0, 1, 1]] as const
  const rows: number[] = []
  let expected = 0
  for (const [x, y, dx, dy] of passes) {
    if (width <= x || height <= y) continue
    const stride = 1 + Math.ceil(Math.ceil((width - x) / dx) * channels! * depth / 8)
    for (let row = y; row < height; row += dy) {
      expected += stride
      rows.push(stride)
    }
  }
  if (expected > 80 * MiB || budget.bytes < expected || budget.pixels < width * height) {
    unsupported('PNG exceeds the decompressed byte or total pixel limit.')
  }
  budget.bytes -= expected
  budget.pixels -= width * height
  const compressed = Buffer.concat(parts)
  const { buffer, engine } = inflateSync(compressed, { maxOutputLength: expected, info: true })
  if (engine.bytesWritten !== compressed.length || buffer.length !== expected) invalid()
  let offset = 0
  for (const stride of rows) {
    if (buffer[offset]! > 4) invalid()
    offset += stride
  }
  if (kind === 3 && palette < (1 << depth)) decodePng(raw)
}

/**
 * Unshadows globals inside WeChat iOS/Android `WASubContext` CommonJS wrappers,
 * where module factory parameters `(window, document, ...)` may shadow `GameGlobal`.
 */
export const WX_SANDBOX_PREAMBLE = [
  '/* Auto-generated WeChat WASubContext sandbox bridge — edit root game.js instead */',
  'var __wxRoot = (typeof GameGlobal !== "undefined") ? GameGlobal : ((typeof globalThis !== "undefined") ? globalThis : this);',
  'var window = __wxRoot.window || __wxRoot;',
  'var self = __wxRoot.self || window;',
  'var document = __wxRoot.document;',
  'var navigator = __wxRoot.navigator;',
  'var performance = __wxRoot.performance;',
  'var localStorage = __wxRoot.__wxStorage;',
  'try { if (!localStorage) localStorage = __wxRoot.localStorage; } catch (_e) {}',
  'var Image = __wxRoot.Image;',
  'var AudioContext = __wxRoot.AudioContext || window.AudioContext;',
  'var webkitAudioContext = __wxRoot.webkitAudioContext || window.webkitAudioContext || AudioContext;',
  'var HTMLCanvasElement = __wxRoot.HTMLCanvasElement;',
  'var FinalizationRegistry = __wxRoot.FinalizationRegistry;',
  'var CustomEvent = __wxRoot.CustomEvent;',
  'var requestAnimationFrame = function (cb) { return (__wxRoot.requestAnimationFrame || window.requestAnimationFrame).call(window, cb); };',
  'var cancelAnimationFrame = function (id) { return (__wxRoot.cancelAnimationFrame || window.cancelAnimationFrame).call(window, id); };',
  '',
].join('\n')

const assetScript = 'js/game-assets.js'
const prefix = WX_SANDBOX_PREAMBLE + '\nwindow.GAME = Object.assign(window.GAME || {}, '
const suffix = ');\n__wxRoot.GAME = window.GAME;\n'

export function wechatAssetSource(payload: unknown) {
  return prefix + JSON.stringify(payload, null, 2) + suffix
}

export function wechatCoreSource(three: boolean, code: string) {
  return WX_SANDBOX_PREAMBLE + (three ? 'var THREE = __wxRoot.THREE || window.THREE;\n' : '') + code + '\n'
}

async function readBundle(root: string) {
  const files = new Map<string, Buffer>()
  const names = new Map<string, string>()
  let total = 0
  let uploadBytes = 0
  async function visit(folder: string, ignored = false) {
    const full = join(root, folder)
    const info = await lstat(full)
    if (!info.isDirectory()) reject('UNSAFE_PATH', folder || '.', 'Expected an ordinary directory.')
    for (const name of await readdir(full)) {
      const rel = folder ? folder + '/' + name : name
      if (!safe(rel)) reject('UNSAFE_PATH', folder || '.', 'Invalid package entry name.')
      if (names.has(fold(rel))) reject('CASE_COLLISION', rel, 'Another entry has the same name when ignoring case.')
      names.set(fold(rel), rel)
      if (names.size > 4096) reject('TOO_LARGE', '.', 'More than 4096 package entries.')
      const file = join(full, name)
      const item = await lstat(file)
      const excluded = ignored || ignoredWechatEntry(name)
      if (item.isDirectory()) {
        await visit(rel, excluded)
      } else {
        if (!item.isFile()) reject('UNSAFE_PATH', rel, 'Links and special files are not supported.')
        total += item.size
        if (!excluded) uploadBytes += item.size
        if (total > maxBytes) reject('TOO_LARGE', '.', 'Package exceeds the 32 MiB inspection limit.')
        files.set(rel, await readFile(file))
      }
    }
  }
  await visit('')
  return { files, names, uploadBytes }
}

export async function checkWechatPackage(dir: string, outDir: string): Promise<WechatCheck> {
  const report: WechatCheck = { status: 'pass', checkedImages: 0, issues: [] }
  const fail = (code: string, path: string, message: string) => {
    report.status = 'blocked'
    if (report.issues.length < 64 && !report.issues.some(issue => issue.code === code && issue.path === path && issue.message === message)) {
      report.issues.push({ code, path, message })
    }
  }
  try {
    const { files, names, uploadBytes } = await readBundle(outDir)
    if (uploadBytes > WX_MAIN_PACKAGE_LIMIT_BYTES) fail('WX_PACKAGE_TOO_LARGE', '.', 'The main package exceeds 4 MiB.')
    const get = (name: unknown, ref: string = assetScript) => {
      if (!safe(name)) {
        fail('UNSAFE_PATH', ref, 'Expected a safe relative package path.')
        return
      }
      const actual = names.get(fold(name))
      const data = actual && files.get(actual)
      if (!data) {
        fail('MISSING_FILE', name, 'File is missing.')
        return
      }
      if (name !== actual) fail('PATH_CASE', name, `File name on disk is ${actual}.`)
      if (!data.length) fail('EMPTY_FILE', name, 'File is empty.')
      return data
    }

    const seenPng = new Set<string>()
    const budget = { bytes: 128 * MiB, pixels: 32 * MiB }
    const png = (name: string, data: Buffer) => {
      const hash = sha256(data)
      if (seenPng.has(hash)) return
      seenPng.add(hash)
      try { validatePng(data, budget) } catch (error) {
        if (error instanceof StudioError && error.code === 'PNG_UNCHECKED') {
          fail('PNG_UNCHECKED', name, error.message)
        } else fail('BAD_PNG', name, 'Invalid PNG structure, checksum or pixel data.')
      }
    }
    for (const [name, data] of files) {
      if (!/\.(png|svg|webp|jpe?g)$/iu.test(name)) continue
      report.checkedImages++
      if (!data.length) fail('EMPTY_FILE', name, 'File is empty.')
      if (/\.png$/iu.test(name)) png(name, data)
    }

    await guardWechatPaths(dir, ['game.json', 'game.js', 'assets/ASSETS.json'])
    const manifest = await loadManifest(dir)
    await guardWechatSlots(dir, manifest)
    const ledger = await loadLedger(dir)
    const three = manifest.runtime?.includes('three') === true
    const required = ['weapp-adapter.js', assetScript, 'js/core-game.js', 'wx-config.js']
    if (three) required.push('js/three.js')
    const main = get('game.js')?.toString() ?? ''
    const refs = new Set<string>()
    for (const match of main.matchAll(/^[ \t]*(?:var\s+wxConfig\s*=\s*)?require\(\s*['"]([^'"\r\n]+)['"]\s*\)/gmu)) {
      const name = match[1]!
      if (name.startsWith('./')) refs.add(name.slice(2))
      else fail('UNSAFE_PATH', 'game.js', 'Startup scripts must use package-relative paths.')
    }
    for (const name of new Set([...required, ...refs])) get(name, 'game.js')
    if (required.some(name => !refs.has(name)) || three !== refs.has('js/three.js')) {
      fail('WRONG_ENTRY', 'game.js', 'Entry point does not load the expected scripts.')
    }
    for (const name of ['game.json', 'project.config.json']) {
      const data = get(name)
      if (!data) continue
      try {
        const cfg = JSON.parse(data.toString())
        if (name === 'game.json' && cfg.deviceOrientation !== (manifest.orientation ?? 'portrait')) {
          fail('WRONG_ORIENTATION', name, 'Orientation differs from the source project.')
        }
        if (name === 'project.config.json') {
          if (cfg.compileType !== 'game') fail('WRONG_TARGET', name, 'Expected a WeChat game project.')
          for (const key of ['miniprogramRoot', 'minigameRoot']) {
            if (cfg[key] !== undefined && !['', '.', './'].includes(cfg[key])) {
              fail('WRONG_ROOT', name, 'The configured game root differs from the inspected directory.')
            }
          }
        }
      } catch { fail('BAD_JSON', name, 'Invalid configuration.') }
    }
    const share = files.get('wx-config.js')?.toString().match(/^\s*shareImageUrl\s*:\s*["']([^"'\r\n]+)["']/mu)?.[1]
    if (share && !/^https?:\/\//iu.test(share) && (share !== 'images/share-cover.png' || names.has(fold(share)))) {
      get(share, 'wx-config.js')
    }
    const code = await readFile(paths.code(dir), 'utf8')
    if (!code || files.get('js/core-game.js')?.toString() !== wechatCoreSource(three, code)) {
      fail('WRONG_CODE', 'js/core-game.js', 'Game code differs from the source project.')
    }

    const script = files.get(assetScript)?.toString() ?? ''
    let payload: unknown
    if (script.startsWith(prefix) && script.endsWith(suffix)) {
      try { payload = JSON.parse(script.slice(prefix.length, -suffix.length)) } catch { /* reported below */ }
    }
    if (!object(payload) || !object(payload.slots) || !object(payload.assets)) {
      fail('BAD_PAYLOAD', assetScript, 'Expected the generated static asset object.')
      return report
    }
    const { slots, assets } = payload
    if (payload.title !== manifest.title) fail('WRONG_TITLE', assetScript, 'Title differs from the source project.')
    if (!isDeepStrictEqual(payload.rules, manifest.rules)) fail('WRONG_RULES', assetScript, 'Rules differ from the source project.')
    if (!isDeepStrictEqual(Object.keys(slots).sort(), Object.keys(manifest.slots).sort())) {
      fail('WRONG_SLOTS', assetScript, 'Slot names differ from the source project.')
    }

    for (const [slot, spec] of Object.entries(manifest.slots)) {
      // The ledger can be stale before the first build. Classify current bytes without reconciling it.
      const { bytes, custom } = await readSlotArt(dir, manifest, slot, ledger.assets[slot])
      const ext = extname(spec.file).toLowerCase()
      if (ext === '.png') png(spec.file, bytes)
      if (!bytes.length) fail('EMPTY_FILE', spec.file, 'Source image is empty.')
      const meta = slots[slot]
      if (!object(meta) || meta.custom !== custom) fail('CUSTOM_FLAG', assetScript, `${slot} must have custom=${custom}.`)
      if (!object(meta) || meta.tile !== (spec.tile === true)) fail('TILE_FLAG', assetScript, `${slot} has the wrong tiling flag.`)
      const name = assets[slot]
      if (!Object.hasOwn(assets, slot)) {
        if (custom || !three) fail('MISSING_TEXTURE', assetScript, `Missing image mapping for ${slot}.`)
        continue
      }
      const image = get(name)
      if (!safe(name)) continue
      const converted = ext === '.svg' && name.toLowerCase().endsWith('.png')
      const expected = 'images/' + slot + (converted ? '.png' : ext)
      if (name !== expected) {
        fail(fold(name) === fold(expected) ? 'PATH_CASE' : 'WRONG_MAPPING', name, `Expected ${expected}.`)
      }
      // SVG rasterization changes the bytes. The PNG stream is verified above, not its visual appearance.
      if (image && !converted && !image.equals(bytes)) fail('WRONG_IMAGE', name, `Image differs from ${spec.file}.`)
    }
    for (const [slot, name] of Object.entries(assets)) {
      if (!Object.hasOwn(manifest.slots, slot)) get(name)
    }
    if (payload.bgmTracks !== undefined) {
      if (!Array.isArray(payload.bgmTracks)) fail('BAD_PAYLOAD', assetScript, 'Invalid track list.')
      else for (const track of payload.bgmTracks) get(track?.src)
    }
  } catch (error) {
    if (error instanceof PathIssue) fail(error.issue, error.path, error.reason)
    else fail('INVALID_INPUT', '.', 'Could not read the source project or WeChat package. Check the files and manifest.')
  }
  return report
}

export async function assertWechatPackage(dir: string, outDir: string): Promise<WechatCheck> {
  const report = await checkWechatPackage(dir, outDir)
  if (report.status === 'blocked') {
    const details = report.issues.slice(0, 4).map(i => `${i.code} (${i.path}): ${i.message}`).join(' ')
    throw new StudioError('WeChat package check failed. ' + details, 'WX_CHECK_FAILED')
  }
  return report
}
