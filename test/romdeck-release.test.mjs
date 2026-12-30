/** Local HTTP contract tests only. No real RomDeck account, review, or public deployment. */
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { checkRomDeckSubmission, readRomDeckReceipt, submitProjectToRomDeck } from '../src/romdeck.ts'

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'romdeck-mock-'))
  const dir = join(root, 'game')
  const file = join(dir, '.studio', 'romdeck.json')
  const game = revision => writeFile(join(dir, 'dist', 'index.html'), '<!doctype html><title>' + revision + '</title>')
  await mkdir(join(dir, 'dist'), { recursive: true })
  await writeFile(join(dir, 'game.json'), JSON.stringify({ schema: 1, title: 'Mock', slots: {} }))
  await game('v1')

  const calls = []
  let reply
  const server = createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const url = new URL(req.url, 'http://127.0.0.1')
    calls.push({ url, auth: req.headers.authorization, body: Buffer.concat(chunks).toString() })
    if (typeof reply === 'function') reply = await reply()
    if (url.pathname === '/redirected') { res.writeHead(500); res.end(); return }
    if (reply === 'redirect') { res.writeHead(307, { location: '/redirected' }); res.end(); return }
    res.writeHead(reply?.ok ? 200 : 403, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify(reply))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(async () => {
    server.close()
    await rm(root, { recursive: true, force: true })
  })
  const endpoint = 'http://127.0.0.1:' + server.address().port
  const submit = extra => submitProjectToRomDeck({
    dir, endpoint, creatorName: 'Mock', contact: '@mock', rightsConfirmed: true, ...extra,
  })
  const update = extra => submit({ gameSlug: 'mock', creatorToken: 'rdt_mock_token_for_fixture', ...extra })
  const poll = extra => checkRomDeckSubmission(dir, { endpoint, ...extra })
  return {
    dir, file, calls, endpoint, submit, update, poll, game,
    read: () => readFile(file, 'utf8'),
    respond(value) { reply = value },
    accept(id, extra) {
      const key = String(id).padStart(24, '0')
      reply = { ok: true, id, game_slug: 'mock', status: 'pending', lookup_key: key,
        status_url: endpoint + '/submit/?id=' + id + '&key=' + key, ...extra }
    },
    review(id, status, extra) { reply = { ok: true, submission: { id, game_slug: 'mock', status, ...extra } } },
  }
}

test('mock RomDeck keeps the slug through v1 approval, v2 review and v2 approval without claiming a live release', async t => {
  const f = await fixture(t)
  f.accept(1)
  const [v1, concurrent] = await Promise.all([f.submit(), f.submit()])
  assert.notEqual(v1.duplicate, concurrent.duplicate)
  assert.equal(v1.id, concurrent.id)
  assert.equal(f.calls.length, 1)
  assert.equal(f.calls[0].url.pathname, '/api/submissions/upload')
  assert.equal(f.calls[0].auth, undefined)
  f.review(1, 'approved')
  const reviewed = await f.poll()
  assert.equal(reviewed.lastApproved.id, 1)
  assert.equal(f.calls[1].url.searchParams.get('id'), '1')
  assert.equal(f.calls[1].url.searchParams.get('key'), v1.lookupKey)
  assert.equal(f.calls[1].auth, undefined)
  await f.game('v2')
  await assert.rejects(f.submit(), { code: 'ROMDECK_UPDATE_REQUIRED' })
  await assert.rejects(f.update({ gameSlug: 'other' }), { code: 'ROMDECK_SLUG_MISMATCH' })
  await assert.rejects(f.update({ creatorToken: undefined }), { code: 'CREATOR_TOKEN_REQUIRED' })
  assert.equal(f.calls.length, 2)
  f.accept(2)
  const v2 = await f.update({ title: 'Renamed' })
  assert.equal(f.calls[2].auth, 'Bearer rdt_mock_token_for_fixture')
  assert.equal(f.calls[2].url.pathname, '/api/creator/release')
  assert.match(f.calls[2].body, /"game_slug":"mock"/u)
  assert.equal(v2.status, 'pending')
  assert.equal(v2.lastApproved.id, 1)
  assert.notEqual(v2.contentHash, v1.contentHash)
  assert.ok(!(await f.read()).includes(v1.lookupKey))
  assert.ok(!(await f.read()).includes('rdt_mock_token'))
  f.review(2, 'approved')
  const result = await f.poll()
  assert.equal(result.slug, reviewed.slug)
  assert.equal(result.lastApproved.id, 2)
  assert.equal(result.lastApproved.contentHash, v2.contentHash)
  assert.equal(result.publicUrl, undefined)
  assert.equal(result.previewUrl, '')
})

test('mock RomDeck rejects wrong receipts, failed posts, and redirects without losing the existing submission', async t => {
  const f = await fixture(t)
  f.accept(1)
  await f.submit()
  const original = await f.read()
  for (const changes of [
    { game_slug: 'wrong' }, { id: 1 }, { id: 0 }, { id: '2' }, { lookup_key: '' }, { status: 'live' },
    { bundle_bytes: 1 }, { content_hash: 'deadbeef' }, { content_hash: 'f'.repeat(64) },
    { api_status_url: f.endpoint + '/api/submissions?id=99&key=wrong' },
  ]) {
    f.accept(2, changes)
    await assert.rejects(f.update(), { code: 'ROMDECK_BAD_RECEIPT' })
    assert.equal(await f.read(), original)
  }
  for (const changes of [{ id: 9 }, { game_slug: 'wrong' }, { lookup_key: 'other' }, { status: 'live' }]) {
    f.review(1, 'pending', changes)
    await assert.rejects(f.poll(), { code: 'ROMDECK_BAD_RECEIPT' })
    assert.equal(await f.read(), original)
  }
  f.respond({ ok: false, error: 'secret_from_server' })
  await assert.rejects(f.update(), err => err.code === 'ROMDECK_REJECTED' && !err.message.includes('secret_from_server'))
  await assert.rejects(f.poll(), { code: 'ROMDECK_STATUS_FAILED' })
  f.respond('redirect')
  await assert.rejects(f.update(), { code: 'ROMDECK_NETWORK' })
  await assert.rejects(f.poll(), { code: 'ROMDECK_NETWORK' })
  assert.ok(!f.calls.some(call => call.url.pathname === '/redirected'))
  assert.equal(await f.read(), original)
})

test('mock RomDeck requires confirmation before binding a new initial-review slug or replacing a pending candidate', async t => {
  const f = await fixture(t)
  f.accept(1)
  await f.submit()
  f.review(1, 'approved', { game_slug: 'final-name' })
  await assert.rejects(f.poll(), { code: 'ROMDECK_SLUG_CHANGED' })
  assert.equal((await readRomDeckReceipt(f.dir)).slug, 'mock')
  const confirmed = { gameSlug: 'final-name' }
  await f.poll(confirmed)
  f.accept(2, { game_slug: 'final-name' })
  await f.update(confirmed)
  f.review(2, 'approved', { game_slug: 'elsewhere' })
  await assert.rejects(f.poll({ gameSlug: 'elsewhere' }), { code: 'ROMDECK_SLUG_MISMATCH' })
  await assert.rejects(f.poll(), { code: 'ROMDECK_BAD_RECEIPT' })
  await f.game('v3')
  const count = f.calls.length
  await assert.rejects(f.update(confirmed), { code: 'ROMDECK_REPLACE_REQUIRED' })
  assert.equal(f.calls.length, count)
  f.respond({ ok: false, error: 'forbidden_game_owner' })
  await assert.rejects(f.update({ ...confirmed, replacePending: true }), { code: 'ROMDECK_REJECTED' })
  assert.equal((await readRomDeckReceipt(f.dir)).id, 2)
  f.review(2, 'rejected', { game_slug: 'final-name', review_note: 'Superseded by newer creator release candidate' })
  const old = await f.poll()
  assert.equal(old.superseded, true)
  assert.equal(old.lastApproved.id, 1)
  f.accept(3, { game_slug: 'final-name' })
  await f.update(confirmed)
  await f.game('v4')
  f.accept(4, { game_slug: 'final-name' })
  const next = await f.update({ ...confirmed, replacePending: true, onApprove: async notice => assert.match(notice.en, /#3/u) })
  assert.equal(next.previousCandidate.id, 3)
  assert.equal(next.lastApproved.id, 1)
})

test('a checkout cannot select an endpoint or supply the destination for an environment Creator Token', async t => {
  const f = await fixture(t)
  const old = process.env.ROMDECK_CREATOR_TOKEN
  process.env.ROMDECK_CREATOR_TOKEN = 'private_token_never_send'
  t.after(() => {
    if (old === undefined) delete process.env.ROMDECK_CREATOR_TOKEN
    else process.env.ROMDECK_CREATOR_TOKEN = old
  })
  await assert.rejects(f.submit({ gameSlug: 'mock' }), { code: 'CREATOR_TOKEN_REQUIRED' })
  await assert.rejects(f.update({ endpoint: 'http://example.invalid' }), { code: 'BAD_ENDPOINT' })
  await assert.rejects(f.update({ endpoint: 'https://user:token@example.invalid' }), { code: 'BAD_ENDPOINT' })
  assert.equal(f.calls.length, 0)
  f.accept(1)
  await f.submit()
  await assert.rejects(checkRomDeckSubmission(f.dir), { code: 'BAD_ENDPOINT' })
  await assert.rejects(f.poll({ endpoint: 'https://example.invalid' }), { code: 'BAD_ENDPOINT' })
  assert.equal(f.calls.length, 1)
  const saved = JSON.parse(await f.read())
  delete saved.isUpdate
  await writeFile(f.file, JSON.stringify(saved))
  const renamed = f.dir + '-moved'
  await rename(f.dir, renamed)
  f.review(1, 'approved')
  assert.equal((await checkRomDeckSubmission(renamed, { endpoint: f.endpoint })).status, 'approved')
})

test('RomDeck receipt reads are side-effect free and reject oversized files and symlinks', { skip: process.platform === 'win32' }, async t => {
  const f = await fixture(t)
  assert.equal(await readRomDeckReceipt(f.dir), undefined)
  f.accept(1)
  await f.submit()
  await writeFile(f.file, ' '.repeat(65537))
  await assert.rejects(readRomDeckReceipt(f.dir), { code: 'ROMDECK_BAD_RECEIPT' })
  await rename(f.file, f.file + '.bak')
  await symlink(f.file + '.bak', f.file)
  await assert.rejects(readRomDeckReceipt(f.dir), { code: 'ROMDECK_BAD_RECEIPT' })
})

test('a delayed status response cannot overwrite a newer receipt from another client', async t => {
  const f = await fixture(t)
  f.accept(1)
  await f.submit()
  const newer = { ...JSON.parse(await f.read()), id: 2, statusUrl: '', lookupKey: 'new-key' }
  f.respond(async () => {
    await writeFile(f.file, JSON.stringify(newer))
    return { ok: true, submission: { id: 1, game_slug: 'mock', status: 'approved' } }
  })
  await assert.rejects(f.poll(), { code: 'ROMDECK_RECEIPT_CHANGED' })
  assert.deepEqual(JSON.parse(await f.read()), newer)
})
