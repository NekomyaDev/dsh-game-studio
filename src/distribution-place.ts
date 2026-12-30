/** Only an explicitly selected Studio Place can be saved to Roblox. Never publish it. */
import { constants } from 'node:fs'
import { lstat, open } from 'node:fs/promises'
import { extname, join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { StudioError } from './util.ts'

const API = 'https://apis.roblox.com/assets/v1'
const MAX_PLACE = 64 * 1024 * 1024
const MAX_REPLY = 1024 * 1024
const BINARY_HEADER = Buffer.from('<roblox!\x89\xff\r\n\x1a\n', 'latin1')

function invalidPlace() {
  return new StudioError('Select a Roblox Studio .rbxl or .rbxlx file in the project root (up to 64 MiB).', 'BAD_PLACE')
}

function validPlace(name: string, data: Buffer): boolean {
  if (!Buffer.isBuffer(data) || data.length > MAX_PLACE) return false
  if (name === 'Place.rbxl') return data.length > 32 && data.subarray(0, BINARY_HEADER.length).equals(BINARY_HEADER)
  if (name !== 'Place.rbxlx') return false
  try {
    const xml = new TextDecoder('utf-8', { fatal: true }).decode(data).trim()
    const root = xml.replace(/^<\?xml\s[^?]*\?>\s*/u, '')
    return /^<roblox(?:\s[^>]*)?>/u.test(root) && root.endsWith('</roblox>') && !/\0|<!DOCTYPE|<!ENTITY/u.test(root)
  } catch { return false }
}

export async function readPlace(dir: string, place: string): Promise<{ name: string; data: Buffer }> {
  if (typeof place !== 'string' || /[\\/:\x00-\x1f]/u.test(place)) throw invalidPlace()
  const ext = extname(place).toLowerCase()
  if (ext !== '.rbxl' && ext !== '.rbxlx') throw invalidPlace()
  const name = `Place${ext}`
  const path = join(dir, place)
  try {
    const info = await lstat(path)
    if (!info.isFile() || info.size > MAX_PLACE) throw invalidPlace()
    const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
    try {
      const stat = await file.stat()
      if (!stat.isFile() || stat.dev !== info.dev || stat.ino !== info.ino || stat.size !== info.size) throw invalidPlace()
      const data = await file.readFile()
      if (data.length !== info.size || !validPlace(name, data)) throw invalidPlace()
      return { name, data }
    } finally { await file.close() }
  } catch { throw invalidPlace() }
}

function placeKey() {
  const key = process.env.GAME_STUDIO_ROBLOX_API_KEY
  return key && /^[!-~]{1,8191}$/u.test(key) ? key : undefined
}

export function hasPlaceKey(): boolean {
  return placeKey() !== undefined
}

function unconfirmed() {
  return new StudioError('Unconfirmed Roblox save. Check the Place version history before retrying.', 'PLACE_UNCONFIRMED')
}

/** The caller verifies the selected build, obtains approval and enforces single use. */
export async function savePlace(
  appid: string, name: string, data: Buffer, signal?: AbortSignal, request: typeof fetch = fetch,
): Promise<Record<string, string | number | boolean>> {
  if (typeof appid !== 'string' || !/^[1-9]\d{0,18}$/u.test(appid) || BigInt(appid) > 9223372036854775807n) {
    throw new StudioError('Enter a positive Roblox Place ID.', 'BAD_PLACE_ID')
  }
  if (!validPlace(name, data)) throw invalidPlace()
  const key = placeKey()
  if (!key) throw new StudioError('Set GAME_STUDIO_ROBLOX_API_KEY for this Place first.', 'NO_PLACE_KEY')
  const deadline = AbortSignal.timeout(120_000)
  const stop = signal ? AbortSignal.any([signal, deadline]) : deadline

  async function call(path: string, body?: FormData) {
    stop.throwIfAborted()
    const reply = await request(`${API}/${path}`, {
      method: body ? 'PATCH' : 'GET', body, headers: { 'x-api-key': key! },
      redirect: 'error', signal: AbortSignal.any([stop, AbortSignal.timeout(40_000)]),
    })
    if (!reply.ok || !reply.body) {
      await reply.body?.cancel()
      throw unconfirmed()
    }
    const chunks: Uint8Array[] = []
    let size = 0
    for await (const chunk of reply.body) {
      size += chunk.length
      if (size > MAX_REPLY) throw unconfirmed()
      chunks.push(chunk)
    }
    const value = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    if (!value || typeof value !== 'object' || 'error' in value || 'errors' in value
      || value.ok === false || value.success === false) throw unconfirmed()
    return value
  }

  try {
    const form = new FormData()
    // Keep the validated decimal ID exact even above Number.MAX_SAFE_INTEGER.
    form.set('request', `{"assetId":${appid},"assetType":"Place","published":false}`)
    const type = name === 'Place.rbxl' ? 'application/octet-stream' : 'application/xml'
    form.set('fileContent', new Blob([new Uint8Array(data)], { type }), name)
    const { path } = await call(`assets/${appid}`, form)
    if (typeof path !== 'string' || !/^operations\/[A-Za-z0-9_-]{1,160}$/u.test(path)) throw unconfirmed()
    for (let attempt = 0; attempt < 24; attempt++) {
      if (attempt) await sleep(2000, undefined, { signal: stop })
      const status = await call(path)
      if (status.path !== path) throw unconfirmed()
      if (status.done === false) continue
      const asset = status.response
      if (status.done !== true || asset?.path !== `assets/${appid}` || asset.isPublished !== false
        || 'error' in asset || 'errors' in asset || asset.published === true
        || typeof asset.revisionId !== 'string' || !/^[1-9]\d{0,19}$/u.test(asset.revisionId)
        || BigInt(asset.revisionId) > 18446744073709551615n) throw unconfirmed()
      return { placeId: appid, operationId: path.slice('operations/'.length), revisionId: asset.revisionId, isPublished: false }
    }
  } catch {
    // Network failures, vendor replies and abort reasons can contain private data.
    if (signal?.aborted) throw new StudioError('Save cancelled. Check the Place version history before retrying.', 'CANCELLED')
  }
  throw unconfirmed()
}
