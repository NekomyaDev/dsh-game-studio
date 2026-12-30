/** Prepare locally by default. Network operations only act on an approved, single-use build. */
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { withProjectLock } from './assets.ts'
import { distributionCli, uploadWithCli } from './distribution-cli.ts'
import { makePackage, rejectSymlink, writePackageFiles } from './distribution-package.ts'
import { hasPlaceKey, savePlace } from './distribution-place.ts'
import { DISTRIBUTION_TARGETS, type DistributionTarget } from './distribution-targets.ts'
import { paths } from './project.ts'
import { readJson, resolveInside, sha256, shortId, StudioError, writeJson } from './util.ts'
import { readStudioZip } from './zip.ts'

export const distributionDescription = 'List mini-game platforms, prepare a local ZIP or creator kit, or upload a reviewed build. '
  + 'Prepare never uploads. Show the target, profile, build, SHA-256 and action to the user. Only after explicit approval for that build '
  + 'call upload with confirm=true. No automatic retries, public release or conversion from HTML to a native Place.'

export const distributionParameters = {
  op: { type: 'string', enum: ['list', 'prepare', 'upload'], description: 'Default list. Prepare builds locally. Upload requires a specific build and explicit consent.' },
  target: { type: 'string', enum: DISTRIBUTION_TARGETS.map(item => item.id), description: 'Required for prepare and upload.' },
  appid: { type: 'string', description: 'Prepare only. WeChat AppID, TapTap app ID or existing Roblox Place ID.' },
  devId: { type: 'string', description: 'Prepare only. TapTap developer ID.' },
  version: { type: 'string', description: 'Prepare only. WeChat development version like 1.0.0.' },
  place: { type: 'string', description: 'Prepare only. Existing Roblox Studio .rbxl or .rbxlx filename in the project root. Saves unpublished revisions only.' },
  build: { type: 'string', description: 'Upload only. The exact build ID returned by prepare.' },
  confirm: { type: 'boolean', description: 'True only after the user approved this specific upload.' },
} as const

interface Options {
  signal?: AbortSignal
  wechatCliPath?: string
  onApprove?: (notice: { en: string; zh: string }) => Promise<void>
}

type Args = Record<string, unknown>
type Profile = { appid?: string; devId?: string; version?: string }

function text(args: Args, key: string) {
  if (args[key] === undefined) return ''
  if (typeof args[key] !== 'string') throw new StudioError(`${key} must be a string.`, 'BAD_ARGUMENT')
  return args[key].trim()
}

function validId(id: string) {
  return /^[1-9]\d{0,18}$/u.test(id) && BigInt(id) <= 9223372036854775807n
}

function prepareProfile(target: string, args: Args, place: string): Profile {
  const appid = text(args, 'appid')
  const devId = text(args, 'devId')
  const version = text(args, 'version')
  if ((place && target !== 'roblox') || (version && target !== 'wxgame') || (devId && target !== 'taptap')
    || (appid && target !== 'wxgame' && target !== 'taptap' && !place)) {
    throw new StudioError('The selected platform does not use these settings.', 'BAD_PROFILE')
  }
  if (target === 'wxgame') {
    if ((appid && !/^wx[\da-fA-F]{16}$/u.test(appid)) || (version && !/^\d{1,6}\.\d{1,6}\.\d{1,6}$/u.test(version))) {
      throw new StudioError('Use a WeChat AppID and a version such as 1.0.0.', 'BAD_PROFILE')
    }
  } else if ((appid && !validId(appid)) || (devId && !validId(devId))) {
    throw new StudioError('App, developer and Place IDs must be positive integers.', 'BAD_PROFILE')
  }
  return { ...(appid && { appid }), ...(devId && { devId }), ...(version && { version }) }
}

// A game copied from another machine cannot supply its own trusted upload instructions.
function ticketDir(dir: string) {
  return join(homedir(), '.dsh-game-studio', 'distribution', sha256(dir))
}

async function prepare(dir: string, target: DistributionTarget, args: Args, options: Options) {
  const place = text(args, 'place')
  const profile = prepareProfile(target.id, args, place)
  const build = `${target.id}-${shortId()}`
  const outDir = join(paths.exportDir(dir), build)
  const file = join(outDir, `${target.id}.zip`)
  await mkdir(paths.exportDir(dir), { recursive: true })
  await mkdir(outDir)
  try {
    const { zip, ...details } = await withProjectLock(dir, () =>
      makePackage(dir, outDir, target, { appid: profile.appid, place, signal: options.signal }))
    options.signal?.throwIfAborted()
    const configured = target.id === 'wxgame' ? !!(profile.appid && profile.version)
      : target.id === 'taptap' ? !!(profile.appid && profile.devId) : !place || !!profile.appid
    const info = {
      ...details, project: dir, target: target.id, state: 'prepared', build, file, outDir,
      bytes: zip.length, sha256: sha256(zip), profile, configured, url: target.url,
      upload: place ? 'place-save-only' : target.upload,
      next: place ? 'Save an unpublished revision to the specified existing Place.' : target.next,
      nextZh: place ? '仅向指定的已有 Place 保存未发布版本。' : target.nextZh,
      ...('cli' in target && { cli: target.cli, installed: !!distributionCli(target.id, options.wechatCliPath, dir) }),
    }
    await writeFile(file, zip, { flag: 'wx' })
    await writeJson(join(outDir, 'build.json'), info)
    if (info.upload !== 'manual') {
      await mkdir(ticketDir(dir), { recursive: true, mode: 0o700 })
      await writeJson(join(ticketDir(dir), build + '.json'), info)
    }
    return info
  } catch (error) {
    await rm(outDir, { recursive: true, force: true })
    throw error
  }
}

async function upload(dir: string, target: DistributionTarget, args: Args, options: Options) {
  if (args.confirm !== true) throw new StudioError('Get approval for this build and pass confirm=true.', 'CONFIRM_REQUIRED')
  const build = text(args, 'build')
  if (!build.startsWith(target.id + '-') || !/^[a-z0-9]+-[a-f0-9]{6}$/u.test(build.slice(target.id.length + 1))) {
    throw new StudioError('Use the build ID prepared for this target.', 'BAD_BUILD')
  }
  if (['appid', 'devId', 'version', 'place'].some(k => args[k] !== undefined)) {
    throw new StudioError('The upload uses the settings frozen at prepare time. To change them prepare a new build.', 'BAD_PROFILE')
  }
  const place = target.id === 'roblox'
  if (target.upload === 'manual' && !place) throw new StudioError(target.next, 'MANUAL_IMPORT')
  const root = ticketDir(dir)
  const ticket = join(root, build + '.json')
  const info = await readJson<Awaited<ReturnType<typeof prepare>>>(ticket).catch(() => {
    if (place) throw new StudioError('Use the Roblox kit manually or prepare a selected Place locally.', 'MANUAL_IMPORT')
    throw new StudioError('Prepare this platform build locally first.', 'BAD_BUILD')
  })
  if (info.build !== build || info.target !== target.id || info.project !== dir
    || info.upload !== (place ? 'place-save-only' : 'developer-cli')) {
    throw new StudioError('Build does not match this project or target.', 'BAD_BUILD')
  }
  const marker = join(root, build + '.attempt')
  const attempted = () => new StudioError('Upload already attempted. Check the platform before preparing another build.', 'ALREADY_ATTEMPTED')
  if (info.state !== 'prepared' || await rejectSymlink(marker)) throw attempted()
  if (!info.configured) throw new StudioError('Set platform IDs and version as applicable, then prepare a new build.', 'BAD_PROFILE')
  const outDir = join(paths.exportDir(dir), build)
  const file = join(outDir, target.id + '.zip')
  await rejectSymlink(outDir)
  const meta = await rejectSymlink(file)
  const changed = () => new StudioError('The ZIP has changed or is missing. Prepare again.', 'PACKAGE_CHANGED')
  if (!meta?.isFile() || meta.size !== info.bytes) throw changed()
  const zip = await readFile(file)
  if (sha256(zip) !== info.sha256) throw changed()
  const cli = distributionCli(target.id, options.wechatCliPath, dir)
  if (place) {
    if (!hasPlaceKey()) throw new StudioError('Set GAME_STUDIO_ROBLOX_API_KEY first.', 'NO_PLACE_KEY')
  } else if (!cli) {
    throw new StudioError(`Install and sign in to ${target.cli}. ${info.next}`, 'NO_CLI')
  }
  const summary = `${info.title} · ${build} · ${info.bytes} B · SHA-256 ${info.sha256} · ${JSON.stringify(info.profile)}`
    + ('place' in info ? ` · ${info.place}` : '')
  await options.onApprove?.({
    en: `Upload to ${target.name}? ${summary}. ${info.next}`,
    zh: `确认上传到${target.zh}？${summary}。${info.nextZh}`,
  })
  options.signal?.throwIfAborted()
  // Exclusive creation protects both concurrent calls and retries after a lost receipt.
  try { await writeFile(marker, new Date().toISOString(), { flag: 'wx', mode: 0o600 }) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw attempted()
    throw error
  }
  const stage = await mkdtemp(join(root, 'stage-'))
  try {
    let receipt: Record<string, string | number | boolean>
    if (place) {
      const entries = Object.entries(readStudioZip(zip))
      if (entries.length !== 1) throw changed()
      const [name, data] = entries[0]!
      receipt = await savePlace(info.profile.appid!, name, data, options.signal)
    } else {
      if (target.id === 'wxgame' || target.id === 'douyin') await writePackageFiles(join(stage, 'game'), readStudioZip(zip))
      else await writeFile(join(stage, target.id + '.zip'), zip, { flag: 'wx' })
      receipt = await uploadWithCli({ target: target.id, cli: cli!, stage, projectDir: dir, profile: info.profile,
        portrait: info.orientation === 'portrait', signal: options.signal })
    }
    const state = place ? 'saved' : target.id === 'btoy' ? 'preview' : 'uploaded'
    const result = { project: dir, target: target.id, build, state, sha256: info.sha256, receipt, url: target.url }
    await writeJson(ticket, { ...info, ...result })
    return result
  } finally {
    await rm(stage, { recursive: true, force: true })
  }
}

export async function distributeGame(cwd: string, args: Args, options: Options = {}) {
  const op = args.op === undefined ? 'list' : text(args, 'op')
  if (op === 'list') return {
    targets: DISTRIBUTION_TARGETS.map(item => ({
      ...item, ...('cli' in item && { installed: !!distributionCli(item.id, options.wechatCliPath) }),
    })),
  }
  if (op !== 'prepare' && op !== 'upload') throw new StudioError('Use list, prepare or upload.', 'BAD_OPERATION')
  const target = DISTRIBUTION_TARGETS.find(item => item.id === args.target)
  if (!target) throw new StudioError('Choose a distribution target from list.', 'BAD_TARGET')
  const path = text(args, 'path')
  if (!path) throw new StudioError('Specify the project path.', 'BAD_PATH')
  const dir = await realpath(resolveInside(cwd, path))
  resolveInside(await realpath(cwd), dir)
  await rejectSymlink(paths.exportDir(dir))
  return op === 'prepare' ? prepare(dir, target, args, options) : upload(dir, target, args, options)
}
