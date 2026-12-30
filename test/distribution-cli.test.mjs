import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import test from 'node:test'
import { distributionCli, uploadWithCli } from '../src/distribution-cli.ts'

// All commands point at temporary Node scripts. No real vendor tools or accounts are used.
const local = { skip: process.platform === 'win32' && 'POSIX shebang fixture' }
async function setup(t, source) {
  const root = await mkdtemp(join(tmpdir(), 'studio cli-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const cli = join(root, 'toy')
  const stage = join(root, 'stage')
  await mkdir(join(stage, 'game'), { recursive: true })
  await writeFile(cli, `#!${process.execPath}
const fs = require('node:fs')
const args = process.argv.slice(2)
fs.appendFileSync("calls", JSON.stringify(args) + "\\n")
const reply = value => console.log(JSON.stringify({ token: 'sensitive', ...value }))
if (process.env.GAME_STUDIO_ROBLOX_API_KEY || process.env.ROMDECK_CREATOR_TOKEN || process.env.OPENAI_API_KEY) process.exit(9)
${source}`, { mode: 0o700 })
  return {
    cli, stage, portrait: true, profile: {},
    calls: async () => (await readFile(join(stage, 'calls'), 'utf8')).trim().split('\n').map(line => JSON.parse(line)),
  }
}

function override(t, key, value) {
  const old = process.env[key]
  t.after(() => { if (old === undefined) delete process.env[key]; else process.env[key] = old })
  if (value === undefined) delete process.env[key]
  else process.env[key] = value
}

test('CLI discovery ignores relative paths and project executables without running them', local, async t => {
  const { cli, stage, calls } = await setup(t, 'process.exit(1)')
  const fake = join(stage, 'toy')
  await writeFile(fake, '#!/bin/sh\nexit 1\n', { mode: 0o700 })
  override(t, 'PATH', ['.', stage, join(stage, '..')].join(delimiter))
  override(t, 'GAME_STUDIO_BTOY_CLI', undefined)
  assert.equal(distributionCli('btoy', undefined, stage), cli)
  assert.equal(distributionCli('playground'), undefined)
  process.env.GAME_STUDIO_BTOY_CLI = './toy'
  assert.equal(distributionCli('btoy'), undefined)
  process.env.GAME_STUDIO_BTOY_CLI = join(stage, '..', 'linked')
  await symlink(fake, process.env.GAME_STUDIO_BTOY_CLI)
  assert.equal(distributionCli('btoy', undefined, stage), undefined)
  process.env.GAME_STUDIO_BTOY_CLI = cli
  assert.equal(distributionCli('btoy'), cli)
  await assert.rejects(calls(), { code: 'ENOENT' })
})

test('Toy receives only a link-only preview request, and unrelated credentials stay out of the CLI', local, async t => {
  override(t, 'GAME_STUDIO_ROBLOX_API_KEY', 'secret')
  override(t, 'ROMDECK_CREATOR_TOKEN', 'secret')
  override(t, 'OPENAI_API_KEY', 'secret')
  const options = await setup(t, `
    if (process.env.PATH.split(':').includes(process.cwd())) process.exit(11)
    reply({ preview_url: "https://www.bilibili.com/toy/preview" })
  `)
  override(t, 'PATH', [options.stage, process.env.PATH].join(delimiter))
  const request = { ...options, target: 'btoy', projectDir: options.stage }
  assert.deepEqual(await uploadWithCli(request), { preview_url: 'https://www.bilibili.com/toy/preview' })
  assert.deepEqual(await options.calls(), [['create', 'btoy.zip', '--category', 'GAME', '--visibility', 'link-only', '--json']])
})

test('TapTap and RedNote require preflight and return only validated identifiers', local, async t => {
  for (const target of ['taptap', 'xiaohongshu']) {
    const options = await setup(t, `
      if (args.includes("--dry-run")) reply({ ok: true, data: { dryRun: true } })
      else if (args[0] === "upload") reply({ ok: true, data: { fileId: "abc", token: "sensitive" } })
      else reply({ ok: true, data: { versionId: 9001, token: "sensitive" } })
    `)
    const tap = target === 'taptap'
    const result = await uploadWithCli({ ...options, target, portrait: false, profile: { appid: '1', devId: '2' } })
    assert.deepEqual(result, tap ? { versionId: 9001 } : { fileId: 'abc' })
    const base = tap ? ['upload-h5-package', 'taptap.zip', '--dev-id', '2', '--app-id', '1', '--screen-orientation', '0']
      : ['upload', '--file', 'xiaohongshu.zip', '--type', 'pkg']
    assert.deepEqual(await options.calls(), [[...base, '--dry-run', '--json'], [...base, '--yes', '--json']])
  }
})

test('bad, absent or disabled preflight never reaches the live upload command', local, async t => {
  for (const [body, code] of [
    ['reply({ok: true})', 'PREFLIGHT_FAILED'],
    ['reply({ok: true, data: {ok: false, dry_run: true}})', 'CLI_FAILED'],
    ['reply({ok: false, dry_run: true})', 'CLI_FAILED'],
    ['reply({ok: false, error: {code:"CAPABILITY_DISABLED"}}); process.exitCode = 1', 'CAPABILITY_DISABLED'],
    ['console.error(JSON.stringify({ok: false, error: {code:"CAPABILITY_DISABLED"}})); process.exitCode = 1', 'CAPABILITY_DISABLED'],
    ['console.error("sensitive"); process.exit(4)', 'CLI_FAILED'],
  ]) {
    const options = await setup(t, body)
    await assert.rejects(uploadWithCli({ ...options, target: 'xiaohongshu' }), err =>
      err.code === code && !String(err).includes('sensitive'))
    const calls = await options.calls()
    assert.equal(calls.length, 1)
    assert.ok(calls[0].includes('--dry-run'))
  }
})

test('dry runs, false positives, untrusted links and malformed receipts are never labeled successful', local, async t => {
  for (const output of [
    '{"preview_url":"https://bilibili.com.evil.example/"}', '{"status":"failed","preview_url":"https://www.bilibili.com"}',
    '{"dryRun":true,"preview_url":"https://www.bilibili.com"}', '{"token":"sensitive"}', 'sensitive',
  ]) {
    const options = await setup(t, `console.log(${JSON.stringify(output)})`)
    await assert.rejects(uploadWithCli({ ...options, target: 'btoy' }), err =>
      ['NO_RECEIPT', 'CLI_FAILED'].includes(err.code) && !String(err).includes('sensitive'))
  }
})

test('WeChat verifies the staged AppID, uses the file receipt and ignores incidental CLI output', local, async t => {
  const options = await setup(t, `
    fs.writeFileSync(args[args.indexOf('--info-output') + 1], JSON.stringify({size: {total: 321}, key: 'sensitive'}))
    console.log("progress: sensitive")
  `)
  const profile = { appid: 'wx1234567890abcdef', version: '1.2.3' }
  const input = { ...options, target: 'wxgame', profile }
  const config = join(options.stage, 'game/project.config.json')
  await writeFile(config, '{"appid":"touristappid"}')
  await assert.rejects(uploadWithCli(input), { code: 'BAD_PROFILE' })
  await writeFile(config, JSON.stringify({ appid: profile.appid }))
  assert.deepEqual(await uploadWithCli(input), { size: 321 })
  assert.deepEqual(await options.calls(), [
    ['upload', '--project', join(options.stage, 'game'), '--version', '1.2.3', '--desc', 'DSH-Game-Studio', '--info-output', join(options.stage, 'wechat-result.json')],
  ])
})

test('Douyin adapts an official template, checks compatibility, then uploads a new draft only on success', local, async t => {
  for (const fail of [true, false]) {
    const options = await setup(t, `
      if (args[0] === 'template') {
        fs.mkdirSync('template')
        fs.writeFileSync('template/douyin-interact-bridge-sdk.js', '// mocked SDK')
        reply({ok: true})
      } else if (args[0] === 'check' && fs.existsSync('game/openplay.json')) {
        reply({ok: true, api_compatibility: {status: "${fail ? 'failed' : 'passed'}"}})
      } else if (args[0] === 'upload') reply({ok: true, task_id: "draft-1"})
      else process.exit(1)
    `)
    await writeFile(join(options.stage, 'game/index.html'),
      '<!doctype html><html><head><title>Game</title></head><body><canvas id="game"></canvas><script>window.GAME={};</script><script>requestAnimationFrame(()=>{});</script></body></html>')
    const run = uploadWithCli({ ...options, target: 'douyin' })
    if (fail) await assert.rejects(run, { code: 'PREFLIGHT_FAILED' })
    else assert.deepEqual(await run, { task_id: 'draft-1' })
    const expected = [['template', 'template', '--engine', 'canvas', '--detail-entry', 'host', '--json'], ['check', 'game', '--json']]
    if (!fail) expected.push(['upload', 'game', '--new', '--json'])
    assert.deepEqual(await options.calls(), expected)
  }
})

test('pre-cancelled requests never spawn a process, and cancellation interrupts a running CLI', local, async t => {
  const options = await setup(t, 'setInterval(() => {}, 1000)')
  const request = { ...options, target: 'btoy' }
  await assert.rejects(uploadWithCli({ ...request, signal: AbortSignal.abort() }), { code: 'CANCELLED' })
  await assert.rejects(options.calls(), { code: 'ENOENT' })
  await assert.rejects(uploadWithCli({ ...request, signal: AbortSignal.timeout(200) }), { code: 'CANCELLED' })
})
