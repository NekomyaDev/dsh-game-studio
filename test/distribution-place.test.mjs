import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, symlink, truncate, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { hasPlaceKey, readPlace, savePlace } from '../src/distribution-place.ts'

const xml = Buffer.from('\ufeff<?xml version="1.0"?>\n<roblox version="4"></roblox>\n')
const binary = Buffer.concat([Buffer.from('<roblox!\x89\xff\r\n\x1a\n', 'latin1'), Buffer.alloc(32)])
const path = 'operations/Op_7-A'
const response = { path: 'assets/123', revisionId: '43', isPublished: false }
const done = { path, done: true, response, secret: 'private' }

function useTestKey(t) {
  const old = process.env.GAME_STUDIO_ROBLOX_API_KEY
  t.after(() => {
    if (old === undefined) delete process.env.GAME_STUDIO_ROBLOX_API_KEY
    else process.env.GAME_STUDIO_ROBLOX_API_KEY = old
  })
  process.env.GAME_STUDIO_ROBLOX_API_KEY = 'private'
}

test('Place preparation accepts only ordinary, bounded Studio files at project root and preserves their bytes', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'dgs-place-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  await writeFile(join(dir, '宇宙 Game.RBXLX'), xml)
  await writeFile(join(dir, 'world.rbxl'), binary)
  assert.deepEqual(await readPlace(dir, '宇宙 Game.RBXLX'), { name: 'Place.rbxlx', data: xml })
  assert.deepEqual(await readPlace(dir, 'world.rbxl'), { name: 'Place.rbxl', data: binary })
  await mkdir(join(dir, 'folder.rbxl'))
  await writeFile(join(dir, 'folder.rbxl', 'world.rbxl'), binary)
  await writeFile(join(dir, 'huge.rbxl'), binary)
  await truncate(join(dir, 'huge.rbxl'), 64 * 1024 * 1024 + 1)
  const bad = ['../world.rbxl', 'folder.rbxl/world.rbxl', 'folder.rbxl\\world.rbxl', join(dir, 'world.rbxl'),
    'folder.rbxl', 'huge.rbxl', 'missing.rbxl', 'game.html']
  if (process.platform !== 'win32') {
    await symlink(join(dir, 'world.rbxl'), join(dir, 'link.rbxl'))
    bad.push('link.rbxl')
  }
  for (const name of bad) await assert.rejects(readPlace(dir, name), { code: 'BAD_PLACE' })
  for (const data of [xml, Buffer.alloc(50), binary.subarray(0, 32)]) {
    await writeFile(join(dir, 'broken.rbxl'), data)
    await assert.rejects(readPlace(dir, 'broken.rbxl'), { code: 'BAD_PLACE' })
  }
  for (const data of [binary, '<roblox>', '<robloxy></roblox>', '<!DOCTYPE xml><roblox></roblox>', '<roblox>\0</roblox>']) {
    await writeFile(join(dir, 'broken.rbxlx'), data)
    await assert.rejects(readPlace(dir, 'broken.rbxlx'), { code: 'BAD_PLACE' })
  }
})

test('Place save uses the exact file and ID, sends published=false once and waits for a verified private revision', async t => {
  useTestKey(t)
  for (const [name, data, type] of [['Place.rbxlx', xml, 'application/xml'], ['Place.rbxl', binary, 'application/octet-stream']]) {
    const calls = []
    const fetch = async (url, options) => {
      calls.push({ url, ...options })
      if (calls.length === 1) return Response.json({ path })
      if (calls.length === 2 && data === xml) return Response.json({ path, done: false })
      return Response.json(done)
    }
    const receipt = await savePlace('123', name, data, undefined, fetch)
    assert.deepEqual(receipt, { placeId: '123', operationId: 'Op_7-A', revisionId: '43', isPublished: false })
    assert.equal(calls.length, data === xml ? 3 : 2)
    for (const [i, call] of calls.entries()) {
      assert.equal(call.url, 'https://apis.roblox.com/assets/v1/' + (i ? path : 'assets/123'))
      assert.equal(call.method, i ? 'GET' : 'PATCH')
      assert.equal(call.redirect, 'error')
      assert.equal(call.headers['x-api-key'], 'private')
      if (i) assert.equal(call.body, undefined)
    }
    const form = calls[0].body
    assert.deepEqual([...form.keys()], ['request', 'fileContent'])
    assert.deepEqual(JSON.parse(form.get('request')), { assetId: 123, assetType: 'Place', published: false })
    const file = form.get('fileContent')
    assert.equal(file.name, name)
    assert.equal(file.type, type)
    assert.deepEqual(Buffer.from(await file.arrayBuffer()), data)
  }
})

test('Place save rejects invalid requests, missing keys and user cancellation before dispatch', async t => {
  useTestKey(t)
  let count = 0
  const fetch = async () => { count++; throw new Error('unexpected request') }
  for (const id of ['0', '0123', '1.2', '1/2', '9223372036854775808']) {
    await assert.rejects(savePlace(id, 'Place.rbxlx', xml, undefined, fetch), { code: 'BAD_PLACE_ID' })
  }
  await assert.rejects(savePlace('123', '../Place.rbxlx', xml, undefined, fetch), { code: 'BAD_PLACE' })
  await assert.rejects(savePlace('123', 'Place.rbxl', xml, undefined, fetch), { code: 'BAD_PLACE' })
  assert.ok(hasPlaceKey())
  await assert.rejects(savePlace('123', 'Place.rbxlx', xml, AbortSignal.abort('private'), fetch), { code: 'CANCELLED' })
  for (const value of ['', 'bad\nkey', 'x'.repeat(8192)]) {
    process.env.GAME_STUDIO_ROBLOX_API_KEY = value
    assert.equal(hasPlaceKey(), false)
    await assert.rejects(savePlace('123', 'Place.rbxlx', xml, undefined, fetch), { code: 'NO_PLACE_KEY' })
  }
  assert.equal(count, 0)
})

test('Place save fails closed on malformed, failed, redirected, mismatched or published receipts without echoing secrets', async t => {
  useTestKey(t)
  const failure = error => error.code === 'PLACE_UNCONFIRMED' && !String(error).includes('private')
  for (const submission of [{ path: 'operations/../evil' }, { path: 'https://example.org' }, { path, errors: ['private'] }]) {
    let calls = 0
    await assert.rejects(savePlace('123', 'Place.rbxlx', xml, undefined, async () => {
      calls++
      return Response.json(submission)
    }), failure)
    assert.equal(calls, 1)
  }
  for (const result of [
    { ...done, path: 'operations/other' }, { ...done, error: 'private' }, { ...done, done: 'true' }, { ...done, success: false },
    ...[{ path: 'assets/124' }, { revisionId: '0' }, { revisionId: 'NaN' }, { isPublished: true }, { isPublished: null },
      { published: true }, { error: 'private' }]
      .map(change => ({ ...done, response: { ...response, ...change } })),
  ]) {
    await assert.rejects(savePlace('123', 'Place.rbxlx', xml, undefined,
      async (_, opts) => Response.json(opts.method === 'PATCH' ? { path } : result)), failure)
  }
  for (const fetch of [
    async () => { throw new Error('private') }, async () => Response.redirect('https://example.org'),
    async () => new Response('private', { status: 400 }), async () => new Response('private'),
    async () => Response.json({ path, padding: 'a'.repeat(1024 * 1024) }),
  ]) await assert.rejects(savePlace('123', 'Place.rbxlx', xml, undefined, fetch), failure)
})
