import { deflateRawSync, inflateRawSync } from 'node:zlib'
import { StudioError } from './util.ts'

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


/** Reject ambiguous paths on POSIX and Windows before writing either the ZIP or its preview. */
export function checkEntryName(name: string) {
  if (/[\\:\x00-\x1f]/u.test(name) || name.split('/').some(part => !part || /^\./u.test(part) || /[. ]$/u.test(part))
      || Buffer.byteLength(name) > 1024) {
    throw new StudioError('Unsafe package entry name.', 'BAD_PACKAGE')
  }
}

/**
 * Read only our own local headers after verifying the exact archive against
 * a trusted preparation receipt. This is deliberately not a general unzipper.
 */
export function readStudioZip(zip: Buffer): Record<string, Buffer> {
  const files: Record<string, Buffer> = Object.create(null)
  const bad = () => new StudioError('Invalid Game Studio package. Prepare again.', 'BAD_PACKAGE')
  let pos = 0
  let total = 0
  while (pos + 30 <= zip.length && zip.readUInt32LE(pos) === 0x04034b50) {
    const method = zip.readUInt16LE(pos + 8)
    const size = zip.readUInt32LE(pos + 22)
    const start = pos + 30 + zip.readUInt16LE(pos + 26)
    const end = start + zip.readUInt32LE(pos + 18)
    const name = zip.toString('utf8', pos + 30, start)
    checkEntryName(name)
    total += size
    if (end > zip.length || total > 128 * 1024 * 1024 || files[name] || (method !== 0 && method !== 8)) throw bad()
    const packed = zip.subarray(start, end)
    const data = method === 8 ? inflateRawSync(packed, { maxOutputLength: Math.max(size, 1) }) : packed
    if (data.length !== size || crc32(data) !== zip.readUInt32LE(pos + 14)) throw bad()
    files[name] = data
    pos = end
  }
  if (!pos || pos + 4 > zip.length || zip.readUInt32LE(pos) !== 0x02014b50) throw bad()
  return files
}
