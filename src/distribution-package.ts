import { lstat, mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { MAX_ARTIFACT_BYTES, renderHtml } from './build.ts'
import { creatorFiles } from './distribution-creator.ts'
import { douyinFiles } from './distribution-douyin.ts'
import { readPlace } from './distribution-place.ts'
import type { DistributionTarget } from './distribution-targets.ts'
import { platformWebFiles } from './distribution-web.ts'
import { loadLedger, loadManifest, paths, type GameManifest } from './project.ts'
import { StudioError } from './util.ts'
import { writeWechatPackage } from './wechat.ts'
import { assertWechatPackage } from './wechat-check.ts'
import { checkEntryName, createZipBuffer } from './zip.ts'

type Files = Record<string, Buffer>
const MiB = 1024 * 1024

export async function writePackageFiles(root: string, files: Files) {
  for (const [name, data] of Object.entries(files)) {
    checkEntryName(name)
    const path = join(root, name)
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, data, { flag: 'wx' })
  }
}

export async function rejectSymlink(path: string) {
  const info = await lstat(path).catch(error => {
    if (error.code !== 'ENOENT') throw error
  })
  if (info?.isSymbolicLink()) throw new StudioError('Symbolic links are not allowed in a distribution build.', 'BAD_PATH')
  return info
}

async function checkSources(dir: string, manifest: GameManifest, wx: boolean) {
  for (const file of ['game.js', 'assets', 'assets/ASSETS.json', '.studio', '.studio/cover.jpg']) {
    await rejectSymlink(join(dir, file))
  }
  for (const [slot, spec] of Object.entries(manifest.slots)) {
    if (!/^[A-Za-z][A-Za-z0-9_]{0,31}$/u.test(slot) || !spec.file.startsWith('assets/')) {
      throw new StudioError('Distribution requires named slots with files under assets/.', 'BAD_ASSET')
    }
    checkEntryName(spec.file)
    let path = dir
    for (const part of spec.file.split('/')) {
      path = join(path, part)
      await rejectSymlink(path)
    }
  }
  if (wx) {
    // Music tracks are read from the top level of assets/ by basename.
    for (const entry of await readdir(join(dir, 'assets'))) await rejectSymlink(join(dir, 'assets', entry))
  }
}

// The input is renderHtml's own escaped, classic-script output. Split in order:
// RedNote disallows inline scripts and Bilibili caps the size of the entry page.
function h5Files(html: string): Files {
  const files: Files = {}
  let index = 0
  const title = html.match(/<title>([^<]*)<\/title>/u)?.[1] || 'Game'
  const entry = html.replace("script-src 'unsafe-inline'", "script-src 'self'")
    .replace('<body>', () => `<body><div id="studio-loader" style="position:fixed;inset:0;display:grid;place-items:center;color:white;font:18px system-ui;background:#111827">${title}…</div>`)
    // Match ASCII delimiters in code units. V8 can overflow on large two-byte strings with /u.
    .replace(/<script>([\s\S]*?)<\/script>/g, (_, code: string) => {
      const name = `scripts/game-${++index}.js`
      files[name] = Buffer.from(code)
      return `<script src="./${name}"></script>`
    })
    .replace('</body>', '<script src="./scripts/ready.js"></script></body>')
  files['scripts/ready.js'] = Buffer.from('requestAnimationFrame(function(){document.getElementById("studio-loader").remove()})')
  files['index.html'] = Buffer.from(entry)
  return files
}

async function wechatFiles(root: string, prefix = '') {
  const files: Files = {}
  for (const entry of await readdir(join(root, prefix), { withFileTypes: true })) {
    if (entry.name.startsWith('.') || entry.name.endsWith('.md')) continue
    const name = prefix + entry.name
    if (prefix === 'audio/' && !/\.(mp3|ogg|wav|aac|m4a|flac)$/iu.test(name)) {
      throw new StudioError('WeChat background tracks must be audio files.', 'BAD_ASSET')
    }
    if (entry.isDirectory()) Object.assign(files, await wechatFiles(root, name + '/'))
    else if (entry.isFile()) files[name] = await readFile(join(root, name))
  }
  return files
}

export function packageZip(target: string, files: Files) {
  const entries = Object.entries(files).map(([name, data]) => ({ name, data }))
  if (!entries.length || entries.length > 65535) throw new StudioError('Invalid file count.', 'BAD_PACKAGE')
  const names = new Set<string>()
  for (const { name } of entries) {
    checkEntryName(name)
    const key = name.normalize('NFC').toLowerCase()
    if (names.has(key)) throw new StudioError('Duplicate package entry.', 'BAD_PACKAGE')
    names.add(key)
  }
  const expanded = entries.reduce((n, item) => n + item.data.length, 0)
  if (target === 'unity-spark' && (expanded > 250_000_000 || entries.length > 50)) {
    throw new StudioError('Unity Spark packages must fit 250 MB and 50 files.', 'TOO_LARGE')
  }
  if (target === 'xiaohongshu' && (expanded > 30 * MiB || entries.length > 2000)) {
    throw new StudioError('RedNote allows up to 30 MiB unpacked and 2,000 entries.', 'TOO_LARGE')
  }
  if (target === 'btoy' && files['index.html']!.length > 1_000_000) {
    throw new StudioError('Bilibili Toy index.html exceeds 1 MB.', 'TOO_LARGE')
  }
  const zip = createZipBuffer(entries)
  const limit = target === 'xiaohongshu' ? 10 * MiB : target === 'btoy' ? 50_000_000 : target === 'douyin' ? 50 * MiB - 1 : 128 * MiB
  if (zip.length > limit) throw new StudioError(`${target} ZIP exceeds ${limit} bytes.`, 'TOO_LARGE')
  return { zip, expanded, fileCount: entries.length }
}

async function webPackage(dir: string, outDir: string, target: DistributionTarget, manifest: GameManifest) {
  const html = await renderHtml(dir, manifest, { standalone: true })
  if (Buffer.byteLength(html) > MAX_ARTIFACT_BYTES) throw new StudioError('Game exceeds 24 MiB. Reduce the assets.', 'TOO_LARGE')
  const game = join(outDir, 'game')
  if (target.kind === 'creator') {
    const info = await rejectSymlink(paths.cover(dir))
    const cover = info?.isFile() && info.size <= 8 * MiB ? await readFile(paths.cover(dir)) : undefined
    const kit = await creatorFiles(dir, target.id, manifest, cover)
    const creatorDir = join(outDir, 'Creator')
    if (target.id === 'youtube' || target.id === 'meta-horizon') {
      const files = await platformWebFiles(target.id, html, manifest, cover)
      await writePackageFiles(outDir, kit)
      await writePackageFiles(game, files)
      return { files, creatorDir, entry: join(game, 'index.html') }
    }
    const files = { 'index.html': Buffer.from(html), ...kit }
    await writePackageFiles(outDir, files)
    return { files, creatorDir, entry: join(outDir, 'index.html') }
  }

  const files = target.id === 'douyin' ? douyinFiles(html) :
    target.id === 'taptap' ? { 'game/index.html': Buffer.from(html) } : h5Files(html)
  await writePackageFiles(target.id === 'taptap' ? outDir : game, files)
  return { files, entry: join(game, 'index.html') }
}

export async function makePackage(dir: string, outDir: string, target: DistributionTarget,
  options: { appid?: string; place?: string; signal?: AbortSignal }) {
  await rejectSymlink(paths.manifest(dir))
  const manifest = await loadManifest(dir)
  const common = { title: manifest.title, orientation: manifest.orientation ?? 'portrait' }
  if (options.place) {
    const { name, data } = await readPlace(dir, options.place)
    return { ...common, ...packageZip(target.id, { [name]: data }), place: options.place }
  }
  await checkSources(dir, manifest, target.id === 'wxgame')
  if (target.id === 'wxgame') {
    // Never mix an existing, editable wx-minigame/ with a new upload.
    const game = join(outDir, 'game')
    const wx = await writeWechatPackage(dir, manifest, await loadLedger(dir), {
      outDir: game, appid: options.appid, signal: options.signal,
    })
    const files = await wechatFiles(game)
    const wechatCheck = await assertWechatPackage(dir, game)
    return { ...common, ...packageZip(target.id, files), entry: game, warnings: wx.warnings, wechatCheck }
  }
  const { files, ...details } = await webPackage(dir, outDir, target, manifest)
  return { ...common, ...packageZip(target.id, files), ...details }
}
