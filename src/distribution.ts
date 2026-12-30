/** Prepare locally by default. Network operations only act on an approved, single-use build. */
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { withProjectLock } from './assets.ts'
import { distributionCli, uploadWithCli } from './distribution-cli.ts'
import { makePackage, rejectSymlink, writePackageFiles } from './distribution-package.ts'
import { hasPlaceKey, savePlace } from './distribution-place.ts'
import { DISTRIBUTION_TARGETS, type DistributionTarget } from './distribution-targets.ts'
import { paths } from './project.ts'
import { privateDirectory, regular, releaseHistory, trustedTicket } from './release-history.ts'
import { resolveInside, sha256, shortId, StudioError, writeJson } from './util.ts'
import { assertWechatPackage, checkWechatPackage } from './wechat-check.ts'
import { readStudioZip } from './zip.ts'

export const distributionDescription = 'List platforms, prepare a local ZIP or creator kit, inspect local release history, check a WeChat package offline, or upload a reviewed build. '
  + 'History shows local records only. A passing static check does not verify device behavior. '
  + 'Prepare never uploads. Show the target, profile, build, SHA-256 and action to the user. Only after explicit approval for that build '
  + 'call upload with confirm=true. No automatic retries, public release or conversion from HTML to a native Place.'

export const distributionParameters = {
  op: { type: 'string', enum: ['list', 'prepare', 'history', 'check', 'upload'], description: 'Default list. History reads local records. Check inspects a WeChat ZIP by build ID or the current wx-minigame folder. Upload requires explicit consent.' },
  target: { type: 'string', enum: [...DISTRIBUTION_TARGETS.map(item => item.id), 'romdeck'], description: 'Required except for list. Use wxgame for check. RomDeck supports history only.' },
  appid: { type: 'string', description: 'Prepare only. WeChat AppID, TapTap app ID or existing Roblox Place ID.' },
  devId: { type: 'string', description: 'Prepare only. TapTap developer ID.' },
  version: { type: 'string', description: 'Prepare only. WeChat development version like 1.0.0.' },
  place: { type: 'string', description: 'Prepare only. Existing Roblox Studio .rbxl or .rbxlx filename in the project root. Saves unpublished revisions only.' },
  build: { type: 'string', description: 'Required for upload. Optional for check. Use the exact build ID returned by prepare.' },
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
      createdAt: new Date().toISOString(), bytes: zip.length, sha256: sha256(zip), profile, configured, url: target.url,
      upload: place ? 'place-save-only' : target.upload,
      next: place ? 'Save an unpublished revision to the specified existing Place.' : target.next,
      nextZh: place ? '仅向指定的已有 Place 保存未发布版本。' : target.nextZh,
      ...('cli' in target && { cli: target.cli, installed: !!distributionCli(target.id, options.wechatCliPath, dir) }),
    }
    await writeFile(file, zip, { flag: 'wx' })
    await writeJson(join(outDir, 'build.json'), info)
    if (info.upload !== 'manual') {
      if (!await privateDirectory(dir, ticketDir(dir), true)) {
        throw new StudioError('Use a private distribution directory outside the project, without links.', 'BAD_PATH')
      }
      await writeJson(join(ticketDir(dir), build + '.json'), info)
    }
    return info
  } catch (error) {
    await rm(outDir, { recursive: true, force: true })
    throw error
  }
}

async function readBuild(dir: string, target: DistributionTarget, args: Args) {
  const build = text(args, 'build')
  if (!build.startsWith(target.id + '-') || !/^[a-z0-9]{1,16}-[a-f0-9]{6}$/u.test(build.slice(target.id.length + 1))) {
    throw new StudioError('Use the build ID prepared for this target.', 'BAD_BUILD')
  }
  const place = target.id === 'roblox'
  if (target.upload === 'manual' && !place) throw new StudioError(target.next, 'MANUAL_IMPORT')
  const root = ticketDir(dir)
  const ticket = join(root, build + '.json')
  const record = await privateDirectory(dir, root) && await trustedTicket(dir, target.id, build, root)
  if (!record) {
    if (place) throw new StudioError('Use the Roblox kit manually or prepare a selected Place locally.', 'MANUAL_IMPORT')
    throw new StudioError('Prepare this platform build locally first.', 'BAD_BUILD')
  }
  const info = record.info as Awaited<ReturnType<typeof prepare>>
  return { root, build, ticket, info, place }
}

async function verifiedZip(dir: string, info: Awaited<ReturnType<typeof prepare>>) {
  const { build, target } = info
  const outDir = join(paths.exportDir(dir), build)
  const file = join(outDir, target + '.zip')
  await rejectSymlink(outDir)
  await rejectSymlink(file)
  const changed = () => new StudioError('The ZIP has changed or is missing. Prepare again.', 'PACKAGE_CHANGED')
  const zip = await regular(file, async (handle, size) => size === info.bytes ? handle.readFile() : undefined)
  if (!zip || sha256(zip) !== info.sha256) throw changed()
  return zip
}

// Never inspect the editable preview in place of the ZIP the user approved.
async function checkLocalWechat(dir: string, target: DistributionTarget, args: Args) {
  if (target.id !== 'wxgame') throw new StudioError('Check requires target wxgame.', 'BAD_TARGET')
  if (args.build === undefined) return checkWechatPackage(dir, join(dir, 'wx-minigame'))
  const { info, root, build } = await readBuild(dir, target, args)
  const zip = await verifiedZip(dir, info)
  const stage = await mkdtemp(join(root, 'check-'))
  try {
    await writePackageFiles(stage, readStudioZip(zip))
    return { ...await checkWechatPackage(dir, stage), build, sha256: info.sha256 }
  } finally {
    await rm(stage, { recursive: true, force: true })
  }
}

async function upload(dir: string, target: DistributionTarget, args: Args, options: Options) {
  if (args.confirm !== true) throw new StudioError('Get approval for this build and pass confirm=true.', 'CONFIRM_REQUIRED')
  if (['appid', 'devId', 'version', 'place'].some(k => args[k] !== undefined)) {
    throw new StudioError('The upload uses the settings frozen at prepare time. To change them prepare a new build.', 'BAD_PROFILE')
  }
  const { root, build, ticket, info, place } = await readBuild(dir, target, args)
  const marker = join(root, build + '.attempt')
  const attempted = () => new StudioError('Upload already attempted. Check the platform before preparing another build.', 'ALREADY_ATTEMPTED')
  if (info.state !== 'prepared' || await rejectSymlink(marker)) throw attempted()
  if (!info.configured) throw new StudioError('Set platform IDs and version as applicable, then prepare a new build.', 'BAD_PROFILE')
  const zip = await verifiedZip(dir, info)
  const cli = distributionCli(target.id, options.wechatCliPath, dir)
  if (place) {
    if (!hasPlaceKey()) throw new StudioError('Set GAME_STUDIO_ROBLOX_API_KEY first.', 'NO_PLACE_KEY')
  } else if (!cli) {
    throw new StudioError(`Install and sign in to ${target.cli}. ${info.next}`, 'NO_CLI')
  }
  const stage = await mkdtemp(join(root, 'stage-'))
  try {
    // Preflight the exact frozen bytes before approval and the one-shot attempt marker.
    if (target.id === 'wxgame' || target.id === 'douyin') {
      const game = join(stage, 'game')
      await writePackageFiles(game, readStudioZip(zip))
      if (target.id === 'wxgame') await assertWechatPackage(dir, game)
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
    let receipt: Record<string, string | number | boolean>
    if (place) {
      const entries = Object.entries(readStudioZip(zip))
      if (entries.length !== 1) throw new StudioError('Expected one Place file.', 'BAD_PACKAGE')
      const [name, data] = entries[0]!
      receipt = await savePlace(info.profile.appid!, name, data, options.signal)
    } else {
      if (target.id !== 'wxgame' && target.id !== 'douyin') await writeFile(join(stage, target.id + '.zip'), zip, { flag: 'wx' })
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

export async function distributionProject(cwd: string, path: string) {
  if (!path) throw new StudioError('Specify the project path.', 'BAD_PATH')
  const dir = await realpath(resolveInside(cwd, path))
  resolveInside(await realpath(cwd), dir)
  await rejectSymlink(paths.exportDir(dir))
  return dir
}

export async function distributeGame(cwd: string, args: Args, options: Options = {}) {
  const op = args.op === undefined ? 'list' : text(args, 'op')
  if (op === 'list') return {
    targets: DISTRIBUTION_TARGETS.map(item => ({
      ...item, ...('cli' in item && { installed: !!distributionCli(item.id, options.wechatCliPath) }),
    })),
  }
  if (!['prepare', 'upload', 'history', 'check'].includes(op)) {
    throw new StudioError('Use list, prepare, history, check or upload.', 'BAD_OPERATION')
  }
  const target = DISTRIBUTION_TARGETS.find(item => item.id === args.target)
  const historyTarget = target?.id ?? (args.target === 'romdeck' ? 'romdeck' : undefined)
  if (op === 'history' && historyTarget) {
    const dir = await distributionProject(cwd, text(args, 'path'))
    return releaseHistory(dir, historyTarget, ticketDir(dir))
  }
  if (!target) throw new StudioError('Choose a distribution target from list.', 'BAD_TARGET')
  const dir = await distributionProject(cwd, text(args, 'path'))
  if (op === 'check') return checkLocalWechat(dir, target, args)
  return op === 'prepare' ? prepare(dir, target, args, options) : upload(dir, target, args, options)
}
