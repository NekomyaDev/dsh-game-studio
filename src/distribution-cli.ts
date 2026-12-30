/** Vendor CLI adapters. Never read an executable, arguments, or credentials from a game. */
import { spawn } from 'node:child_process'
import { accessSync, constants, realpathSync, statSync } from 'node:fs'
import { lstat, readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, delimiter, isAbsolute, join, parse, relative, sep } from 'node:path'
import { adaptDouyin } from './distribution-douyin.ts'
import { DISTRIBUTION_TARGETS } from './distribution-targets.ts'
import { StudioError } from './util.ts'

function inside(root: string, path: string) {
  const rel = relative(root, path)
  return rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel)
}

// Also filter the subprocess PATH: installed shims may invoke an interpreter via /usr/bin/env.
function outsideWorkspace(path: string, projectDir?: string) {
  if (!isAbsolute(path)) return false
  const cwd = process.cwd()
  const roots = [projectDir, cwd !== homedir() && cwd !== parse(cwd).root ? cwd : undefined]
  try {
    const real = realpathSync(path)
    return !roots.some(root => root && (inside(root, path) || inside(realpathSync(root), real)))
  } catch { return false }
}

/** Lookup must not start CLIs (including --help), load a project .env, or search relative PATH entries. */
export function distributionCli(target: string, wechatCliPath?: string, projectDir?: string): string | undefined {
  const channel = DISTRIBUTION_TARGETS.find(item => item.id === target)
  if (!channel || !('cli' in channel)) return undefined
  const safeExecutable = (path: string) => {
    if (!outsideWorkspace(path, projectDir)) return false
    try {
      accessSync(path, process.platform === 'win32' ? constants.F_OK : constants.X_OK)
      return statSync(path).isFile()
    } catch { return false }
  }
  // wechatide uses a separate confirmation protocol. The existing upload_wechat tool supports it.
  const configured = process.env[`GAME_STUDIO_${target.toUpperCase()}_CLI`]
    ?? (target === 'wxgame' && wechatCliPath && !/^wechatide/iu.test(basename(wechatCliPath)) ? wechatCliPath : undefined)
  if (configured !== undefined) return safeExecutable(configured) ? configured : undefined
  const command = channel.cli
  const windows = process.platform === 'win32'
  const candidates: string[] = []
  for (const dir of (process.env.PATH ?? '').split(delimiter).filter(isAbsolute)) {
    for (const suffix of windows ? ['.exe', '.cmd', '.bat'] : ['']) candidates.push(join(dir, command + suffix))
  }
  if (target === 'wxgame') {
    if (process.platform === 'darwin') candidates.push('/Applications/wechatwebdevtools.app/Contents/MacOS/cli')
    if (windows) for (const base of [process.env.ProgramFiles, process.env['ProgramFiles(x86)']]) {
      if (base) candidates.push(join(base, 'Tencent', '微信web开发者工具', 'cli.bat'))
    }
  }
  if (windows && target === 'douyin' && process.env.LOCALAPPDATA) {
    candidates.push(join(process.env.LOCALAPPDATA, 'Programs', command, command + '.exe'))
  }
  return candidates.find(safeExecutable)
}

interface CliUpload {
  target: string
  cli: string
  stage: string
  projectDir?: string
  profile: { appid?: string; devId?: string; version?: string }
  portrait: boolean
  signal?: AbortSignal
}

const MAX_REPLY = 2 * 1024 * 1024
const UNKNOWN = 'Check the platform history before retrying.'
type Reply = Record<string, any>

function parseReply(raw: string): Reply {
  try {
    const value = JSON.parse(raw)
    if (value && typeof value === 'object' && !Array.isArray(value)) return value
  } catch { /* Never include the raw response, which may contain credentials. */ }
  return {}
}

function failed(value: Reply) {
  return value.ok === false || value.success === false || value.cancelled === true
    || value.canceled === true || Boolean(value.error) || /^(?:error|failed|cancelled|canceled)$/iu.test(value.status)
    || [value.errCode, value.errcode, value.exit_code].some(code => code != null && code !== 0 && code !== '0')
}

function dryRun(reply: Reply) {
  return [reply, reply.data].some(value => value?.dry_run === true || value?.dryRun === true)
}

async function run({ target, cli, stage, signal, projectDir }: CliUpload, args: string[]): Promise<Reply> {
  const cancelled = () => new StudioError(`CLI cancelled. ${UNKNOWN}`, 'CANCELLED')
  if (signal?.aborted) throw cancelled()
  if (!outsideWorkspace(cli, projectDir)) throw new StudioError('Configure an absolute official CLI path outside the game project.', 'BAD_CLI')
  const batch = process.platform === 'win32' && /\.(?:cmd|bat)$/iu.test(cli)
  // Windows npm shims need cmd. Only fixed flags, filenames and validated numeric identifiers reach it.
  if (batch && (/["%\r\n!^&|<>]/u.test(cli) || args.some(arg => !/^[a-z0-9_.-]+$/iu.test(arg)))) {
    throw new StudioError('Unsupported Windows CLI path or argument.', 'BAD_CLI')
  }
  const cmd = batch ? join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'cmd.exe') : cli
  const argv = batch ? ['/d', '/s', '/c', `""${cli}" ${args.join(' ')}"`] : args
  const failedStart = () => new StudioError('Could not start the platform CLI. Check installation and permissions.', 'CLI_START_FAILED')
  const { status, reply, diagnostic } = await new Promise<{ status: number | null; reply: Reply; diagnostic: Reply }>((resolve, reject) => {
    const env: NodeJS.ProcessEnv = { ...process.env }
    for (const key of Object.keys(env)) {
      if (/^(?:PATH|GAME_STUDIO_ROBLOX_API_KEY|ROMDECK_CREATOR_TOKEN|OPENAI_API_KEY)$/iu.test(key)) delete env[key]
    }
    env.PATH = (process.env.PATH ?? '').split(delimiter).filter(dir => outsideWorkspace(dir, projectDir)).join(delimiter)
    const child = (() => {
      try {
        return spawn(cmd, argv, {
          cwd: stage, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, windowsVerbatimArguments: batch, env,
        })
      } catch { throw failedStart() }
    })()
    let failure: StudioError | undefined
    let drain: NodeJS.Timeout | undefined
    const closePipes = () => {
      child.stdout.destroy()
      child.stderr.destroy()
    }
    const stop = (error: StudioError) => {
      failure ??= error
      child.kill('SIGKILL')
      closePipes()
    }
    const abort = () => stop(cancelled())
    const timer = setTimeout(() => stop(new StudioError(`Platform CLI timed out. ${UNKNOWN}`, 'CLI_TIMEOUT')), 720_000)
    signal?.addEventListener('abort', abort, { once: true })
    // Some tools write structured errors on stderr. Read both without emitting vendor logs.
    const capture = (stream: NodeJS.ReadableStream) => {
      const chunks: Buffer[] = []
      let size = 0
      stream.on('data', (chunk: Buffer) => {
        size += chunk.length
        if (size <= MAX_REPLY) chunks.push(chunk)
      })
      stream.once('error', () => stop(new StudioError(`Could not read the CLI receipt. ${UNKNOWN}`, 'CLI_FAILED')))
      return () => size <= MAX_REPLY ? parseReply(Buffer.concat(chunks).toString('utf8')) : {}
    }
    const stdout = capture(child.stdout)
    const stderr = capture(child.stderr)
    child.once('error', () => { failure ??= failedStart() })
    // An IDE launched by the CLI can inherit its pipe and keep it open indefinitely.
    child.once('exit', () => { drain = setTimeout(closePipes, 3000) })
    child.once('close', status => {
      clearTimeout(timer)
      clearTimeout(drain)
      signal?.removeEventListener('abort', abort)
      if (failure) reject(failure)
      else resolve({ status, reply: stdout(), diagnostic: stderr() })
    })
  })
  if (target === 'xiaohongshu' && [reply, diagnostic].some(item => item.error?.code === 'CAPABILITY_DISABLED')) {
    throw new StudioError('redminitool upload is disabled. Upload the ZIP manually in Creator Center.', 'CAPABILITY_DISABLED')
  }
  if (status !== 0 || failed(diagnostic) || failed(reply) || (reply.data && failed(reply.data))) {
    throw new StudioError(`Platform CLI failed (exit ${status ?? 'unknown'}). Check login and permissions. ${UNKNOWN}`, 'CLI_FAILED')
  }
  return reply
}

function noReceipt() {
  return new StudioError(`No valid upload receipt. ${UNKNOWN}`, 'NO_RECEIPT')
}

/** Return only the identifiers needed to find this transaction. Never forward a vendor's raw JSON. */
function receipt(target: string, reply: Reply): Record<string, string | number> {
  const data = reply.data ?? reply
  if (dryRun(reply) || failed(reply) || failed(data)) throw noReceipt()
  if (target === 'wxgame') {
    const size = reply.size?.total ?? reply.size
    const result: Record<string, number> = {}
    if (Number.isSafeInteger(size) && size > 0) result.size = size
    if (Array.isArray(reply.subPackageInfo) && reply.subPackageInfo.length) result.packages = reply.subPackageInfo.length
    if (Object.keys(result).length) return result
  } else if (target === 'btoy') {
    const url = data.preview_url
    if (typeof url === 'string' && url.length < 2048 && /^https:\/\//u.test(url) && URL.canParse(url)) {
      const parsed = new URL(url)
      if (!parsed.username && !parsed.password && /(^|\.)bilibili\.com$/iu.test(parsed.hostname)) return { preview_url: parsed.href }
    }
  } else {
    if (reply.ok !== true) throw noReceipt()
    const keys = target === 'douyin' ? ['task_id', 'taskId'] : target === 'xiaohongshu' ? ['fileId']
      : ['versionId', 'version_id', 'packageId', 'package_id']
    const ids: Record<string, string | number> = {}
    for (const key of keys) {
      const id = data[key]
      if ((Number.isSafeInteger(id) && id > 0)
        || (typeof id === 'string' && /^[a-zA-Z0-9_.:-]{1,256}$/u.test(id) && !/^0+$/u.test(id))) ids[key] = id
    }
    if (Object.keys(ids).length) return ids
  }
  throw noReceipt()
}

export async function uploadWithCli(options: CliUpload): Promise<Record<string, string | number>> {
  const { target, profile, stage, portrait } = options
  let args: string[]
  switch (target) {
    case 'douyin': {
      const template = await run(options, ['template', 'template', '--engine', 'canvas', '--detail-entry', 'host', '--json'])
      if (template.ok !== true) throw new StudioError('Douyin template was not confirmed.', 'PREFLIGHT_FAILED')
      await adaptDouyin(stage, portrait)
      const check = await run(options, ['check', 'game', '--json'])
      if (check.ok !== true || check.api_compatibility?.status === 'failed' || check.data?.api_compatibility?.status === 'failed') {
        throw new StudioError('Douyin compatibility check failed. Upload stopped.', 'PREFLIGHT_FAILED')
      }
      args = ['upload', 'game', '--new', '--json']
      break
    }
    case 'taptap':
      if (!/^[1-9]\d*$/u.test(profile.devId ?? '') || !/^[1-9]\d*$/u.test(profile.appid ?? '')) {
        throw new StudioError('Provide numeric TapTap developer and application IDs.', 'BAD_PROFILE')
      }
      args = ['upload-h5-package', 'taptap.zip', '--dev-id', profile.devId!, '--app-id', profile.appid!,
        '--screen-orientation', portrait ? '1' : '0']
      break
    case 'xiaohongshu':
      args = ['upload', '--file', 'xiaohongshu.zip', '--type', 'pkg']
      break
    case 'btoy':
      // --yes would submit for review, so this adapter only creates a link-only preview.
      args = ['create', 'btoy.zip', '--category', 'GAME', '--visibility', 'link-only', '--json']
      break
    case 'wxgame': {
      if (!/^wx[0-9a-f]{16}$/iu.test(profile.appid ?? '') || !/^\d{1,6}\.\d{1,6}\.\d{1,6}$/u.test(profile.version ?? '')) {
        throw new StudioError('Provide a WeChat Mini Game AppID and a version such as 1.0.0.', 'BAD_PROFILE')
      }
      const config = parseReply(await readFile(join(stage, 'game/project.config.json'), 'utf8'))
      if (config.appid !== profile.appid) throw new StudioError('The package AppID differs from the prepared profile.', 'BAD_PROFILE')
      // The macOS launcher changes directories before invoking the DevTools process.
      const file = 'wechat-result.json'
      const path = join(stage, file)
      const launchPath = (name: string) => process.platform === 'win32' ? name : join(stage, name)
      const result = await run(options, ['upload', '--project', launchPath('game'), '--version', profile.version!,
        '--desc', 'DSH-Game-Studio', '--info-output', launchPath(file)])
      if (dryRun(result)) throw noReceipt()
      try {
        const info = await lstat(path)
        if (info.isFile() && info.size <= MAX_REPLY) return receipt(target, parseReply(await readFile(path, 'utf8')))
      } catch { /* Missing, malformed or unverifiable DevTools report. */ }
      throw noReceipt()
    }
    default: throw new StudioError('This target does not support CLI upload.', 'BAD_TARGET')
  }
  if (target === 'taptap' || target === 'xiaohongshu') {
    const checked = await run(options, [...args, '--dry-run', '--json'])
    if (checked.ok !== true || !dryRun(checked) || checked.data?.archive_preflight?.violations?.length) {
      throw new StudioError('Missing successful dry-run receipt. Upload stopped.', 'PREFLIGHT_FAILED')
    }
    args.push('--yes', '--json')
  }
  return receipt(target, await run(options, args))
}
