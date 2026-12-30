/** Material for an author to import manually. Never scan a project, dist or the art ledger. */
import { lstat, readFile } from 'node:fs/promises'
import { extname, join } from 'node:path'
import { DISTRIBUTION_TARGETS } from './distribution-targets.ts'
import type { GameManifest } from './project.ts'
import { StudioError } from './util.ts'

const destinations = {
  youtube: {
    mode: 'playables-sdk',
    guide: 'https://developers.google.com/youtube/gaming/playables/developer_portal',
    console: 'https://www.youtube.com/playables_portal',
  },
  playground: {
    mode: 'prompt-images',
    guide: 'https://playground.google/helpcenter',
    console: 'https://playground.google/create',
  },
  'unity-spark': {
    mode: 'spark-import',
    guide: 'https://docs.unity.com/en-us/unity-spark/create/assets/add-files/supported-file-formats',
    console: 'https://docs.unity.com/en-us/unity-spark/publish/send-to-playground',
  },
  roblox: {
    mode: 'build-studio',
    guide: 'https://about.roblox.com/what-is-roblox-build-ai-prompted-game-development',
    console: 'https://create.roblox.com/dashboard/creations',
  },
  'meta-horizon': {
    mode: 'horizon-pwa',
    guide: 'https://developers.meta.com/vr/documentation/web/pwa-packaging/',
    console: 'https://developers.meta.com/blog/meta-connect-recap-horizon-create-and-horizon-studio/',
  },
}
type CreatorTarget = keyof typeof destinations

// Limit the public brief to display text and known gameplay settings. In
// particular, don't stringify rules, style, generation prompts or source paths.
function display(value: unknown): string {
  if (typeof value !== 'string' || /[\\/]|(?:api[_-]?key|password|token|secret)\s*[:=]/iu.test(value)) return ''
  return value.trim().replace(/\s+/gu, ' ').slice(0, 240)
}

function brief(manifest: GameManifest, platform: string): string {
  const { rules, slots } = manifest
  const title = display(manifest.title) || 'Game'
  const zh = /[\u3400-\u9fff]/u.test(title)
  const landscape = manifest.orientation === 'landscape'
  const orientation = landscape ? (zh ? '横屏' : 'Landscape') : (zh ? '竖屏' : 'Portrait')
  const dimension = manifest.template === 'voxel' || manifest.runtime?.includes('three') ? '3D' : '2D'
  const lines = [`${title} · ${dimension} · ${orientation} · ${platform}`]
  const collect = slots.hero && slots.enemy && slots.pickup && typeof rules.heroSpeed === 'number'
  const goal = display(rules.goal)
  const controls = display(rules.controls)
  if (goal) lines.push(goal)
  else if (collect) {
    const label = (slot: string, en: string, cn: string) => {
      const name = display(slots[slot]?.label)
      return name && name.toLowerCase() !== slot ? name : zh ? cn : en
    }
    const hero = label('hero', 'the hero', '主角')
    const pickup = label('pickup', 'pickups', '奖励')
    const enemy = label('enemy', 'enemies', '敌人')
    lines.push(zh ? `操控${hero}收集${pickup}得分，避开${enemy}，坚持到倒计时结束。`
      : `Guide ${hero} to collect ${pickup} for points, dodge ${enemy} and survive until time runs out.`)
  }
  if (controls) lines.push(controls)
  else if (collect && !goal) lines.push(zh ? '拖动、方向键或 WASD 移动。' : 'Drag or use the arrow keys or WASD to move.')
  const mechanics = display(rules.mechanics)
  if (mechanics) lines.push(mechanics)
  const params: string[] = []
  for (const key of ['duration', 'hearts', 'heroSpeed', 'enemySpeed', 'enemySpeedGrowth', 'enemySpawnEvery',
    'maxEnemies', 'maxPickups', 'heroSize', 'enemySize', 'pickupSize', 'worldSize', 'seed', 'lives', 'rounds', 'targetScore']) {
    if (Number.isFinite(rules[key])) params.push(`${key} = ${rules[key]}`)
  }
  const shield = rules.shield as Record<string, unknown> | undefined
  if (typeof shield?.enabled === 'boolean') {
    params.push(`shield = ${shield.enabled}`)
    if (shield.enabled) {
      for (const key of ['every', 'seconds']) {
        if (Number.isFinite(shield[key])) params.push(`shield.${key} = ${shield[key]}`)
      }
    }
  }
  if (params.length) lines.push(params.join(' · '))
  lines.push(zh
    ? `请在 ${platform} 制作可玩的版本，保留原作的主题和操作，适配触屏，给出即时反馈，结算后可重玩。`
    : `Make a playable version in ${platform}. Keep the theme and controls, support touch, show immediate feedback and let players restart.`)
  return lines.join('\n')
}

// A model may only reference data embedded in its own file. Do not follow
// URIs or copy external buffers, textures or adjacent files automatically.
function selfContained(data: Buffer, binary: boolean): boolean {
  try {
    let json = data, binaryLength = 0
    if (binary) {
      if (data.toString('latin1', 0, 4) !== 'glTF' || data.readUInt32LE(4) !== 2
        || data.readUInt32LE(8) !== data.length || data.toString('latin1', 16, 20) !== 'JSON') return false
      const end = 20 + data.readUInt32LE(12)
      if (end > data.length || end % 4) return false
      if (end < data.length) {
        binaryLength = data.readUInt32LE(end)
        if (end + 8 + binaryLength !== data.length || binaryLength % 4 || data.readUInt32LE(end + 4) !== 0x004e4942) return false
      }
      json = data.subarray(20, end)
    }
    const model = JSON.parse(json.toString('utf8'), (key, value) => {
      if (key === 'uri' && (typeof value !== 'string' || !/^data:(?:image|application)\/[\w.+-]+;base64,[A-Za-z0-9+/]+=*$/u.test(value))) {
        throw new Error('External model reference')
      }
      return value
    })
    return model?.asset?.version === '2.0'
      && (model.buffers ?? []).every((buffer: { uri?: string; byteLength: number }, i: number) =>
        buffer.uri || (i === 0 && buffer.byteLength > 0 && buffer.byteLength <= binaryLength))
  } catch { return false }
}

async function readAsset(dir: string, file: string, available: number): Promise<Buffer> {
  const parts = file.split('/')
  if (parts[0] !== 'assets' || parts.some(part => !part || part.startsWith('.') || /[:\\\0]/u.test(part))) {
    throw new StudioError('Creator files must be inside assets/.', 'BAD_ASSET')
  }
  let path = dir
  for (const [i, part] of parts.entries()) {
    path = join(path, part)
    const info = await lstat(path).catch(() => null)
    const leaf = i === parts.length - 1
    if (!info || !(leaf ? info.isFile() : info.isDirectory())) {
      throw new StudioError('Missing creator asset or unsafe symbolic link.', 'BAD_ASSET')
    }
    if (leaf && info.size > available) throw new StudioError('Creator assets exceed 64 MiB in total.', 'TOO_LARGE')
  }
  return readFile(path)
}

export async function creatorFiles(
  dir: string, target: CreatorTarget, manifest: GameManifest, cover?: Buffer,
): Promise<Record<string, Buffer>> {
  const destination = DISTRIBUTION_TARGETS.find(item => item.id === target)
  if (!destination || !Object.hasOwn(destinations, target)) throw new StudioError('Unknown creator target.', 'BAD_TARGET')
  const hosted = target === 'youtube' || target === 'meta-horizon'
  const files: Record<string, Buffer> = {}
  const assets: string[] = []
  let available = 64 * 1024 * 1024
  async function add(role: string, file: string, model: boolean) {
    if (typeof file !== 'string') throw new StudioError('Invalid creator asset path.', 'BAD_ASSET')
    const ext = extname(file).toLowerCase().replace('.jpeg', '.jpg')
    if (model && !['.glb', '.gltf'].includes(ext)) throw new StudioError('Use GLB or self-contained glTF for creatorModels.', 'BAD_ASSET')
    if (!model && !['.png', '.jpg'].includes(ext)) return
    const data = await readAsset(dir, file, available)
    available -= data.length
    const valid = model ? selfContained(data, ext === '.glb')
      : ext === '.jpg' ? data.toString('hex', 0, 3) === 'ffd8ff' : data.toString('hex', 0, 8) === '89504e470d0a1a0a'
    if (!valid) throw new StudioError('Expected a PNG, JPEG or self-contained glTF 2.0 model.', 'BAD_ASSET')
    const key = /^[a-zA-Z][a-zA-Z0-9_]{0,31}$/u.test(role) ? role : 'asset'
    const name = `${String(assets.length + 1).padStart(2, '0')}-${key}${ext}`
    assets.push(name)
    files[`Creator/Assets/${name}`] = data
  }
  if (!hosted) {
    for (const [role, spec] of Object.entries(manifest.slots)) await add(role, spec.file, false)
    if (target !== 'playground' && manifest.creatorModels !== undefined) {
      const models = manifest.creatorModels
      if (!models || typeof models !== 'object' || Array.isArray(models)) {
        throw new StudioError('creatorModels must map role names to GLB or glTF files.', 'BAD_ASSET')
      }
      for (const [role, file] of Object.entries(models)) await add(role, file, true)
    }
  }
  const preview = cover?.toString('hex', 0, 3) === 'ffd8ff' ? 'Preview.jpg' : null
  if (preview && cover) files[`Creator/${preview}`] = cover
  const platform = target === 'roblox' ? 'Roblox Build (Luau)' : destination.name
  const prompt = [brief(manifest, platform), preview, ...assets].filter(Boolean).join('\n')
  const handoff = {
    target, ...destinations[target], portal: destination.url,
    entry: hosted ? '../game/index.html' : '../index.html',
    prompt: 'Prompt.txt', assets, asset_dir: assets.length ? 'Assets' : null, preview,
  }
  files['Creator/Prompt.txt'] = Buffer.from(`${prompt}\n`)
  files['Creator/Handoff.json'] = Buffer.from(`${JSON.stringify(handoff, null, 2)}\n`)
  return files
}
