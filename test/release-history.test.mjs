import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdir, mkdtemp, realpath, rm, symlink, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { releaseHistory } from '../src/release-history.ts'
import { sha256, writeJson } from '../src/util.ts'
import { createZipBuffer } from '../src/zip.ts'

const empty = { builds: [], truncated: false }
const links = { skip: process.platform === 'win32' && 'POSIX symlink fixtures' }

async function setup(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'studio-history-')))
  t.after(() => rm(root, { force: true, recursive: true }))
  const dir = join(root, 'project')
  const tickets = join(root, 'private', 'distribution', sha256(dir))
  await mkdir(dir)
  const history = target => releaseHistory(dir, target, tickets)
  async function add(target, n, { trusted = true, payload = Buffer.from('game'), ...extra } = {}) {
    const build = `${target}-abc123-${n.toString(16).padStart(6, '0')}`
    const outDir = join(dir, 'export', build)
    const file = join(outDir, target + '.zip')
    const zip = createZipBuffer([{ name: 'index.html', data: payload }])
    const meta = join(outDir, 'build.json')
    const ticket = join(tickets, build + '.json')
    const marker = join(tickets, build + '.attempt')
    const info = {
      build, target, outDir, file, bytes: zip.length, sha256: sha256(zip), project: dir,
      createdAt: new Date(Date.UTC(2026, 11, 1, 0, 0, n)).toISOString(),
      state: 'prepared', upload: target === 'roblox' ? 'place-save-only' : 'developer-cli',
      ...extra,
    }
    await writeJson(meta, info)
    await writeFile(file, zip)
    if (trusted) await writeJson(ticket, info)
    return { info, ticket, marker, meta, zip }
  }
  return { dir, root, tickets, history, add }
}

test('history checks standalone ZIPs in date order, never accepting a rewritten project hash over a ticket', async t => {
  const { history, add } = await setup(t)
  assert.deepEqual(await history('btoy'), empty)
  await assert.rejects(history('../romdeck'), { code: 'BAD_TARGET' })
  const first = await add('btoy', 10, { payload: randomBytes(200_000) })
  const second = await add('btoy', 4, { createdAt: '2026-12-10T20:00:00.000Z' })
  const third = await add('btoy', 7, { createdAt: '2026-12-09T20:00:00.000Z' })
  await add('wxgame', 8)
  const other = Buffer.from(second.zip)
  other[31] ^= 1
  await writeFile(second.info.file, other)
  await writeJson(second.meta, { ...second.info, sha256: sha256(other), state: 'preview' })
  await rm(third.info.outDir, { recursive: true })
  const result = await history('btoy')
  assert.equal(result.truncated, false)
  assert.deepEqual(result.builds.map(row => [row.build, row.integrity, row.state]), [
    [second.info.build, 'changed', 'prepared'],
    [third.info.build, 'missing', 'prepared'],
    [first.info.build, 'verified', 'prepared'],
  ])
  assert.equal(result.builds[0].sha256, second.info.sha256)
  assert.equal(result.builds[2].bytes, first.zip.length)
  assert.deepEqual(result, JSON.parse(JSON.stringify(result)))
})

test('only private tickets and single-use markers can attest attempts or receipts', async t => {
  const { history, add } = await setup(t)
  const attempt = await add('btoy', 1)
  await writeFile(attempt.marker, new Date().toISOString())
  const preview = await add('btoy', 2, { state: 'preview', receipt: { preview_url: 'https://example.invalid/secret' } })
  await writeFile(preview.marker, new Date().toISOString())
  await add('btoy', 3, { trusted: false, state: 'preview', receipt: { taskId: 'secret' } })
  const foreign = await add('btoy', 4)
  await writeJson(foreign.ticket, { ...foreign.info, project: '/different', state: 'preview' })
  const { builds } = await history('btoy')
  assert.deepEqual(builds.map(b => b.state), ['local', 'local', 'preview', 'attempted'])
  assert.doesNotMatch(JSON.stringify(builds), /secret|https:/u)
  await add('taptap', 1, { state: 'uploaded', receipt: { version_id: 42, appid: 'secret', token: 'secret' } })
  await add('taptap', 2, { state: 'uploaded', receipt: { versionId: 'https://example.invalid/secret' } })
  const tap = await history('taptap')
  assert.deepEqual(tap.builds.map(b => [b.state, b.receiptId]), [['uploaded', undefined], ['uploaded', '42']])
  assert.doesNotMatch(JSON.stringify(tap), /secret|https:/u)
  await add('roblox', 3, { state: 'saved', receipt: { revisionId: '9007199254740993', isPublished: false } })
  const [saved] = (await history('roblox')).builds
  assert.equal(saved.state, 'saved')
  assert.equal(saved.receiptId, '9007199254740993')
})

test('legacy builds fall back to build.json mtime and trusted WeChat checks expose only counters', async t => {
  const { history, add } = await setup(t)
  const old = await add('wxgame', 1, { createdAt: undefined, profile: { version: '1.2.3', appid: 'secret' } })
  const when = new Date('2026-10-01T12:00:00Z')
  await utimes(old.meta, when, when)
  await add('wxgame', 2, { wechatCheck: { status: 'pass', checkedImages: 5, privateDetail: 'secret' } })
  await add('wxgame', 3, { wechatCheck: { status: 'blocked', checkedImages: 2 }, profile: { version: 'secret' } })
  await add('wxgame', 4, { trusted: false, wechatCheck: { status: 'pass', checkedImages: 100 } })
  const { builds } = await history('wxgame')
  assert.deepEqual(builds.map(row => row.wechatCheck), [
    undefined, { status: 'blocked', checkedImages: 2 }, { status: 'pass', checkedImages: 5 }, undefined,
  ])
  assert.equal(builds.at(-1).version, '1.2.3')
  assert.equal(builds.at(-1).createdAt, when.toISOString())
  assert.doesNotMatch(JSON.stringify(builds), /secret/u)
})

test('manual kits stay local, ignore supplied paths, and skip oversized or cross-target records', async t => {
  const { history, add } = await setup(t)
  const kit = await add('unity-spark', 1, { trusted: false })
  await writeJson(kit.meta, { ...kit.info, project: '/secret', outDir: '/secret', file: '/secret', state: 'uploaded' })
  const invalid = await add('unity-spark', 2, { trusted: false })
  await writeJson(invalid.meta, { ...invalid.info, target: 'roblox' })
  const huge = await add('unity-spark', 3, { trusted: false })
  await writeJson(huge.meta, { ...huge.info, notes: 'a'.repeat(65536) })
  const { builds } = await history('unity-spark')
  assert.equal(builds.length, 1)
  assert.equal(builds[0].file, kit.info.file)
  assert.equal(builds[0].state, 'local')
  assert.equal(builds[0].integrity, 'verified')
  assert.doesNotMatch(JSON.stringify(builds), /secret/u)
})

test('history never follows links in the export tree, ticket files, or ticket root', links, async t => {
  const { root, dir, tickets, history, add } = await setup(t)
  const badZip = await add('douyin', 1)
  await writeFile(join(root, 'external'), badZip.zip)
  await rm(badZip.info.file)
  await symlink(join(root, 'external'), badZip.info.file)
  const badTicket = await add('douyin', 2)
  await rm(badTicket.ticket)
  await symlink(badTicket.meta, badTicket.ticket)
  const badMeta = await add('douyin', 3, { trusted: false })
  await rm(badMeta.meta)
  await writeJson(join(root, 'fake'), badMeta.info)
  await symlink(join(root, 'fake'), badMeta.meta)
  const badDir = await add('douyin', 4, { trusted: false })
  await rm(badDir.info.outDir, { recursive: true })
  await writeJson(join(root, 'outside/build.json'), badDir.info)
  await symlink(join(root, 'outside'), badDir.info.outDir)
  const badAttempt = await add('douyin', 5)
  await symlink(join(root, 'external'), badAttempt.marker)
  assert.deepEqual((await history('douyin')).builds.map(b => [b.state, b.integrity]),
    [['local', 'verified'], ['local', 'verified'], ['prepared', 'missing']])
  await rm(tickets, { recursive: true })
  await writeJson(join(root, 'fake-tickets', badZip.info.build + '.json'), { ...badZip.info, state: 'uploaded' })
  await symlink(join(root, 'fake-tickets'), tickets)
  assert.deepEqual((await history('douyin')).builds.map(b => b.state), ['local', 'local', 'local'])
  await rm(join(dir, 'export'), { recursive: true })
  await symlink(join(root, 'outside'), join(dir, 'export'))
  assert.deepEqual(await history('douyin'), empty)
})

test('history reports truncation and retains the newest twenty entries', async t => {
  const { history, add } = await setup(t)
  for (let i = 1; i <= 23; i++) await add('youtube', i, { trusted: false })
  const result = await history('youtube')
  assert.equal(result.truncated, true)
  assert.equal(result.builds.length, 20)
  assert.equal(result.builds[0].build, 'youtube-abc123-000017')
  assert.equal(result.builds.at(-1).build, 'youtube-abc123-000004')
})

test('RomDeck history is local, explicit and allowlisted even for rc.13 receipts', async t => {
  const { dir, history } = await setup(t)
  assert.deepEqual(await history('romdeck'), empty)
  const visible = { id: 17, slug: 'boat', status: 'pending', submittedAt: '2026-12-29T12:00:00.000Z',
    contentHash: 'a'.repeat(64), bundleBytes: 2178 }
  const file = join(dir, '.studio/romdeck.json')
  await writeJson(file, {
    ...visible, lookupKey: '0123456789abcdef01234567', bundleKind: 'zip', endpoint: 'https://romdeck.com',
    statusUrl: 'https://romdeck.com/submit/?id=17&key=0123456789abcdef01234567',
    apiStatusUrl: 'https://romdeck.com/api/submissions?id=17&key=0123456789abcdef01234567',
    previewUrl: 'https://play.finiyang.com/preview/0123456789abcdef01234567/', reviewNote: 'secret', coverUploaded: true,
  })
  assert.deepEqual(await history('romdeck'), { ...empty, romdeck: visible })
  await writeJson(file, { ...visible, status: 'rejected', superseded: true,
    lookupKey: '0123456789abcdef01234567', bundleKind: 'zip', endpoint: 'https://romdeck.com' })
  assert.equal((await history('romdeck')).romdeck.status, 'superseded')
  assert.deepEqual(await history('btoy'), empty)
  await writeJson(file, { ...visible, slug: 'https://example.invalid/secret', lookupKey: 'secret' })
  await assert.rejects(history('romdeck'), error => !error.message.includes('secret'))
})
