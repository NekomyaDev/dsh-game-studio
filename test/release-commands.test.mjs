import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { registerHooks } from 'node:module'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { test } from 'node:test'
import { createProject } from '../src/project.ts'

// The host injects commands separately from the agent tools.
registerHooks({
  resolve(id, ctx, next) {
    if (id !== '@deepseek-ai/dsh-tools') return next(id, ctx)
    return { url: 'data:text/javascript,export const defineTool = tool => tool', shortCircuit: true }
  },
})

test('the release desk uses the same offline checks and trusted receipts as the agent', async t => {
  const root = await mkdtemp(join(tmpdir(), 'studio-desk-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  for (const key of ['HOME', 'USERPROFILE']) {
    const original = process.env[key]
    process.env[key] = root
    t.after(() => { if (original === undefined) delete process.env[key]; else process.env[key] = original })
  }
  const { apply } = await import('../lib/index.js')
  const tools = new Map()
  let command
  const ctx = {
    effect(setup) { const dispose = setup(); t.after(() => dispose?.()) },
    tools: { register(tool) { tools.set(tool.name, tool) } },
    workingDirectory: { ensure: async () => root },
    get: () => undefined,
    inject(names, fn) {
      if (names.length === 1 && names[0] === 'commands') fn({ commands: { register(c) { command = c } } })
    },
  }
  apply(ctx, {})
  const agent = { id: 'local-studio' }
  const call = (name, payload = {}) => command.handler({
    agent, rawInput: name + ' ' + JSON.stringify({ project: 'game', ...payload }),
  })
  const run = async (...args) => {
    const r = await call(...args)
    assert.equal(r.kind, 'success', r.text)
    return JSON.parse(r.text)
  }
  const dir = join(root, 'game')
  await createProject(dir, { title: '星耳', template: 'voxel' })
  const target = 'wxgame'
  const net = t.mock.method(globalThis, 'fetch', async () => { throw new Error('Unexpected network call') })
  const empty = await run('release-history', { target, op: 'upload', confirm: true })
  assert.deepEqual(empty.builds, [])
  assert.equal((await call('distribute', { op: 'upload', target, confirm: true })).kind, 'error')
  const info = await run('distribute', { op: 'prepare', target, version: '1.1.0' })
  const history = await run('release-history', { target })
  const tool = await tools.get('game_studio_distribute').execute({ op: 'history', path: 'game', target }, { agent })
  assert.deepEqual(history, tool)
  assert.equal(history.builds[0].state, 'prepared')
  assert.equal(history.builds[0].integrity, 'verified')
  const report = await run('release-check', { build: info.build })
  assert.equal(report.status, 'pass')
  assert.equal(report.sha256, info.sha256)
  const file = join(dir, 'game.js')
  await writeFile(file, (await readFile(file, 'utf8')) + '\n// next revision')
  const stale = await run('release-check', { build: info.build })
  assert.equal(stale.status, 'blocked')
  assert.ok(stale.issues.some(issue => issue.code === 'WRONG_CODE'))
  assert.equal((await call('release-check')).kind, 'error')
  assert.equal((await call('release-history', { target, project: '../elsewhere' })).kind, 'error')
  assert.equal((await run('release-history', { target: 'romdeck' })).romdeck, undefined)
  assert.equal((await call('release-romdeck-refresh')).kind, 'error')
  assert.equal(net.mock.callCount(), 0)
})
