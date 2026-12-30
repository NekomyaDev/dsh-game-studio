import { useCallback, useEffect, useRef, useState } from 'react'
import { DISTRIBUTION_TARGETS, type TargetId } from '../distribution-targets.ts'
import type { ReleaseBuild, ReleaseHistory } from '../release-history.ts'
import type { Key } from './locales.ts'
import { compareBuilds, releaseDate, releaseSize, reviewLabel, sizeDifference, stateLabel } from './release-format.ts'

type T = (key: Key, params?: Record<string, string>) => string
type Lang = 'zh' | 'en'
type Check = { status: 'pass' | 'blocked'; checkedImages: number }
type CheckBuild = (item: ReleaseBuild) => void
type CheckReport = Check & { build: string; sha256: string; issues: Array<{ code: string; path: string }> }

type Recheck = CheckReport | { status: 'running' | 'mismatch' | 'error' }
type Rechecks = Record<string, Recheck | undefined>

export interface PreparedPackage {
  target: string
  build: string
  file: string
  bytes: number
  sha256: string
  configured: boolean
  installed?: boolean
  creatorDir?: string
  prompt?: string
  upload: string
  wechatCheck?: Check
}

interface DeskProps {
  open: boolean
  busy: boolean
  title: string
  t: T
  lang: Lang
  project: string
  sessionId: string
  runCommand: (sessionId: string, input: string) => Promise<{ ok: boolean; text: string }>
  run: (action: string, payload: Record<string, unknown>) => Promise<PreparedPackage | undefined>
  onClose: () => void
}

// Scoped to the sidebar. Host colors also work when the user switches to dark mode.
const style = `
.dsh-release {
  --edge: var(--dsw-alias-border-l2, #818b873b);
  --wash: var(--dsw-alias-bg-layer-1, #7787800a);
  --muted: var(--dsw-alias-label-secondary, color-mix(in srgb,currentColor 72%,transparent));
  --accent: #177054;
  --leaf: color-mix(in srgb, #2a9c74 13%, transparent);
  min-height: 0; height: 100%; display: flex; flex-direction: column;
  font-size: 12px; line-height: 1.5; overflow-wrap: anywhere;
}
.dsh-release * {box-sizing:border-box; min-width:0}
.dsh-release :is(button,select,input) {font:inherit;color:inherit;background:transparent;border:1px solid var(--edge);border-radius:7px;padding:6px 9px;min-height:30px;max-width:100%}
.dsh-release :is(button,select,summary) {cursor:pointer}
.dsh-release :is(button,select):hover:not(:disabled) {background-color:var(--leaf)}
.dsh-release button:disabled {opacity:.55;cursor:default}
.dsh-release :focus-visible {outline:2px solid #309872;outline-offset:1px}
.dsh-release :is(h2,h3,p,ol) {margin:0}
.dsh-release h2 {font-size:16px;letter-spacing:.01em}
.dsh-release h3 {font-size:13px}
.dsh-release :is(code,strong) {font-variant-numeric:tabular-nums;user-select:text}
.dsh-release :is(.quiet,small) {color:var(--muted);font-size:11.5px}
.dsh-release a {color:inherit;text-underline-offset:2px}
.dsh-release .line {display:flex;align-items:center;gap:7px;flex-wrap:wrap}
.dsh-release .between {justify-content:space-between}
.dsh-release .flow {display:grid;gap:9px;grid-template-columns:minmax(0,1fr);align-content:start}
.dsh-release .mast {padding:12px 13px;border-bottom:1px solid var(--edge);background:linear-gradient(115deg,var(--leaf),transparent)}
.dsh-release .project {display:block;overflow:hidden;white-space:nowrap;text-overflow:ellipsis}
.dsh-release .tabs {display:flex;gap:3px;background:var(--wash);padding:3px;border:1px solid var(--edge);border-radius:9px}
.dsh-release .tabs button {flex:1;border:0;font-weight:550}
.dsh-release button[aria-pressed=true] {background:var(--leaf);box-shadow:inset 0 0 0 1px #2a9c7440}
.dsh-release .scroll {min-height:0;padding:13px;overflow:auto;gap:14px}
.dsh-release .box {border-radius:10px;padding:11px;border:1px solid var(--edge)}
.dsh-release .primary {background:var(--accent);color:#fff;border-color:transparent;font-weight:600}
.dsh-release .primary:hover:not(:disabled) {background:#115940}
.dsh-release .note {padding:8px 10px;background:var(--wash);border-radius:7px}
.dsh-release .tag {display:inline-flex;align-items:center;gap:5px;border-radius:5px;font-size:11px;padding:3px 6px;background:var(--wash);border:1px solid var(--edge)}
.dsh-release .tag:before {content:'';width:6px;height:6px;border-radius:50%;background:currentColor;opacity:.65}
.dsh-release .ok {background:var(--leaf);border-color:transparent}
.dsh-release .ok:before {background:#159064;opacity:1}
.dsh-release .warn {background:#df8b1521;border-color:transparent}
.dsh-release .warn:before {background:#c8720b;opacity:1}
.dsh-release .compare {display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,200px),1fr));gap:9px}
.dsh-release .measure {font:600 19px/1.2 ui-monospace,monospace;letter-spacing:-.04em}
.dsh-release .picked {border-color:#24946d75;background:linear-gradient(160deg,var(--leaf),transparent 74%)}
.dsh-release .trail {border-top:1px solid var(--edge);padding-top:7px}
.dsh-release .trail[open] > summary {margin-bottom:6px}
.dsh-release .trail code {font-size:11px;display:block;white-space:normal}
.dsh-release .copy {font-size:11px;padding:3px 7px;min-height:25px}
.dsh-release ol {padding-left:18px}
.dsh-release li + li {margin-top:6px}
`

function Copy({ value, label, t }: { value: string; label: Key; t: T }) {
  const [copy, setCopy] = useState<Key>(label)
  async function copyValue() {
    try {
      await navigator.clipboard.writeText(value)
      setCopy('dist.copied')
    } catch { setCopy('dist.copyFailed') }
  }
  return <button className="copy" type="button" onClick={() => { void copyValue() }} onBlur={() => setCopy(label)}>{t(copy)}</button>
}

function WechatCheck({ check, t }: { check?: Check; t: T }) {
  return <div className="line">
    <span className={check?.status === 'pass' ? 'tag ok' : 'tag warn'}>
      {check ? t(check.status === 'pass' ? 'desk.wxPass' : 'desk.wxBlocked', { n: String(check.checkedImages) }) : t('desk.wxNone')}
    </span>
    <small>{t('desk.device')}</small>
  </div>
}

function issueLabel(code: string): Key {
  switch (code) {
    case 'BAD_PNG': case 'PNG_UNCHECKED': return 'desk.issuePng'
    case 'WRONG_IMAGE': case 'MISSING_TEXTURE': case 'WRONG_MAPPING': return 'desk.issueImage'
    case 'WRONG_CODE': case 'WRONG_RULES': case 'WRONG_TITLE': case 'WRONG_SLOTS': return 'desk.issueSource'
    case 'MISSING_FILE': case 'EMPTY_FILE': case 'PATH_CASE': case 'CASE_COLLISION': case 'UNSAFE_PATH': return 'desk.issuePath'
    default: return 'desk.issuePackage'
  }
}

// Keep rechecks separate from the packaging snapshot. The desk is scoped to one
// project, and neither a reused ID nor two identical ZIPs share a result.
function checkKey(item: Pick<ReleaseBuild, 'build' | 'sha256'>) {
  return item.build + ':' + item.sha256
}

async function inspectPackage(item: ReleaseBuild, run: () => ReturnType<DeskProps['runCommand']>): Promise<Recheck> {
  try {
    const response = await run()
    if (!response.ok) {
      return { status: /PACKAGE_CHANGED|ZIP has changed|Build does not match|Use the build ID/u.test(response.text) ? 'mismatch' : 'error' }
    }
    const data: CheckReport = JSON.parse(response.text)
    if (data.build !== item.build || data.sha256 !== item.sha256) return { status: 'mismatch' }
    if ((data.status !== 'pass' && data.status !== 'blocked') || !Number.isSafeInteger(data.checkedImages)
      || data.checkedImages < 0 || !Array.isArray(data.issues) || (data.status === 'pass' && data.issues.length)) {
      return { status: 'error' }
    }
    return data
  } catch { return { status: 'error' } }
}

function recheckSummary(result: Recheck, t: T) {
  switch (result.status) {
    case 'running': return t('desk.rechecking')
    case 'mismatch': return t('desk.checkMismatch')
    case 'error': return t('desk.checkError')
    default: return t(result.status === 'pass' ? 'desk.rechecked' : 'desk.recheckBlocked', { n: String(result.checkedImages) })
  }
}

function WechatRecheck({ result, check, t }: { result?: Recheck; check?: () => void; t: T }) {
  const running = result?.status === 'running'
  const report = result?.status === 'pass' || result?.status === 'blocked' ? result : undefined
  return <div className="flow">
    {check && <button type="button" disabled={running} onClick={check}>{t(running ? 'desk.rechecking' : 'desk.recheck')}</button>}
    {result && !report && (!running || !check) && <p className="note warn" role="alert">{recheckSummary(result, t)}</p>}
    {report && <div className={report.status === 'pass' ? 'note ok' : 'note warn'} role="status">
      <strong>{recheckSummary(report, t)}</strong>
      {report.status === 'blocked' && <>
        {report.issues.slice(0, 3).map((issue, i) => <p key={i}>
          {t(issueLabel(issue?.code))}
          {typeof issue?.path === 'string' && /^[\p{L}\p{N}_. -]+(?:\/[\p{L}\p{N}_. -]+)*$/u.test(issue.path)
            && issue.path !== '.' && issue.path.length <= 128 && <> <code>{issue.path}</code></>}
        </p>)}
        <p>{t('desk.rebuild')}</p>
      </>}
    </div>}
  </div>
}

function PackageDetails({ item, t }: { item: ReleaseBuild; t: T }) {
  return <details className="trail">
    <summary>{t('desk.details')}</summary>
    <div className="flow">
      <code>{item.file}</code>
      <div className="line"><Copy value={item.file} label="dist.copyZip" t={t} /></div>
      <code>{item.sha256}</code>
    </div>
  </details>
}

function BuildCard({ item, choices, current, pick, t, lang, check, rechecks }: {
  item: ReleaseBuild; choices: ReleaseBuild[]; current?: boolean; pick: (build: string) => void; t: T; lang: Lang; check?: CheckBuild; rechecks: Rechecks
}) {
  const label = t(current ? 'desk.current' : 'desk.base')
  const trusted = item.target === 'wxgame' && item.integrity === 'verified' && item.state !== 'local'
    && stateLabel(item.state) !== 'desk.unknown'
  const result = trusted ? rechecks[checkKey(item)] : undefined
  const uncertain = result?.status === 'mismatch' || result?.status === 'error' || result?.status === 'running'
  const verified = item.integrity === 'verified' && !uncertain
  return <section className={current ? 'box picked flow' : 'box flow'} aria-label={label}>
    <div className="line between"><strong>{label}</strong><span className={item.state === 'attempted' ? 'tag warn' : 'tag'}>{t(stateLabel(item.state))}</span></div>
    <select aria-label={label} value={item.build} onChange={e => pick(e.target.value)}>
      {choices.map(build => <option key={build.build} value={build.build}>
        {build.version || t('desk.noVersion')} · #{build.build.slice(-6)}
      </option>)}
    </select>
    {!verified && <small>{t('desk.recorded')}</small>}
    <div className="line between">
      <strong className="measure" title={`${item.bytes} B`}>{releaseSize(item.bytes)}</strong>
      <span className={verified ? 'tag ok' : 'tag warn'}>
        {t(uncertain ? 'desk.zipUnknown' : verified ? 'desk.verified' : item.integrity === 'changed' ? 'desk.changed' : 'desk.missing')}
      </span>
    </div>
    <div><code>{item.build}</code><br /><small>{t('desk.when')} · {releaseDate(item.createdAt, lang)}</small></div>
    <small>SHA-256 · {item.sha256.slice(0, 12)}…</small>
    {item.receiptId && <div>{t('desk.receipt')} <code>{item.receiptId}</code></div>}
    {item.integrity !== 'verified' ? <p className="note warn">{t('desk.invalid')}</p>
      : item.target === 'wxgame' && <WechatCheck check={item.wechatCheck} t={t} />}
    {trusted && (result || (current && check)) && <WechatRecheck result={result}
      check={current && check ? () => check(item) : undefined} t={t} />}
    {item.state === 'attempted' && <p className="note warn">{t('desk.tryAgain')}</p>}
    <PackageDetails key={item.build} item={item} t={t} />
  </section>
}

function PackageHistory({ builds, t, lang, check, rechecks }: {
  builds: ReleaseBuild[]; t: T; lang: Lang; check?: CheckBuild; rechecks: Rechecks
}) {
  const [selected, select] = useState('')
  const [reference, compare] = useState('')
  const { current, base, alternatives } = compareBuilds(builds, selected, reference)
  if (!current) return <p className="note">{t('desk.noBuilds')}</p>
  return <>
    {base && <div className="line between note">
      <span>{t('desk.diff')} <strong>{sizeDifference(current.bytes, base.bytes)}</strong></span>
      <small>{t(current.sha256 === base.sha256 ? 'desk.identical' : 'desk.different')}</small>
    </div>}
    <div className="compare">
      <BuildCard item={current} choices={builds} current check={check} rechecks={rechecks} pick={value => {
        if (value === base?.build) compare(current.build)
        select(value)
      }} t={t} lang={lang} />
      {base && <BuildCard item={base} choices={alternatives} rechecks={rechecks} pick={compare} t={t} lang={lang} />}
    </div>
    {!base && <small>{t('desk.older')}</small>}
    {(current.state === 'uploaded' || base?.state === 'uploaded') && <small>{t('desk.notLive')}</small>}
  </>
}

function RomDeck({ record, onlineAt, onCheck, loading, t, lang }: {
  record: ReleaseHistory['romdeck']; onlineAt: string; onCheck: () => void; loading: boolean; t: T; lang: Lang
}) {
  return <>
    {record ? <section className="box flow">
      <div className="line between">
        <strong>{t('desk.receipt')} #{record.id}</strong>
        <span className="tag">{t(reviewLabel(record.status))}</span>
      </div>
      <div className="line between">
        <span>{t('desk.rdSlug')}</span>
        <code>{/^[a-z0-9][a-z0-9-]{0,79}$/u.test(record.slug) ? record.slug : t('desk.unknown')}</code>
      </div>
      <div className="line between">
        <strong className="measure">{releaseSize(record.bundleBytes)}</strong>
        <small>{t('desk.rdSubmitted')} · {releaseDate(record.submittedAt, lang)}</small>
      </div>
      {/^[a-f0-9]{64}$/iu.test(record.contentHash) && <details className="trail">
        <summary>SHA-256 · {record.contentHash.slice(0, 12)}…</summary><code>{record.contentHash}</code>
      </details>}
      <div className="line between">
        <span className="quiet">{onlineAt ? t('desk.liveResult', { time: releaseDate(onlineAt, lang) }) : t('desk.localRead')}</span>
        <button type="button" disabled={loading} onClick={onCheck}>{t('desk.liveQuery')}</button>
      </div>
      <small>{t('desk.rdNotice')}</small>
    </section> : <p className="note">{t('desk.rdEmpty')}</p>}
    <section className="box flow">
      <h3>{t('desk.rdBound')}</h3>
      <ol><li>{t('desk.rdVerify')}</li><li>{t('desk.rdPending')}</li><li>{t('desk.rdCheck')}</li></ol>
    </section>
  </>
}

export function ReleaseDesk({ t, lang, title, project, sessionId, open, busy, runCommand, run, onClose }: DeskProps) {
  const [platform, setPlatform] = useState<TargetId>('wxgame')
  const [romdeck, setRomdeck] = useState(false)
  const [receipt, setReceipt] = useState<PreparedPackage>()
  const [packing, setPacking] = useState(false)
  const [packageError, setPackageError] = useState<Key>()
  const [history, setHistory] = useState<ReleaseHistory>()
  const [rechecks, setRechecks] = useState<Rechecks>({})
  const [loading, setLoading] = useState<'local' | 'online'>()
  const [failure, setFailure] = useState<Key>()
  const [onlineAt, setOnlineAt] = useState('')
  const pending = useRef(0)
  const target = DISTRIBUTION_TARGETS.find(item => item.id === platform)!
  const channel = romdeck ? 'romdeck' : platform
  const isTap = platform === 'taptap'
  const archived = history?.builds.find(row => row.build === receipt?.build)
  const latest = receipt && rechecks[checkKey(receipt)]
  const invalid = archived && (archived.integrity !== 'verified' || archived.sha256 !== receipt?.sha256)
  const caution = invalid ? t('desk.invalid') : latest && latest.status !== 'pass' ? recheckSummary(latest, t) : undefined
  const canReview = !loading && !failure && !invalid && (!latest || latest.status === 'pass')
    && archived?.state === 'prepared' && archived.wechatCheck?.status !== 'blocked'

  async function check(item: ReleaseBuild) {
    const key = checkKey(item)
    const save = (value: Recheck) => setRechecks(previous => ({ ...previous, [key]: value }))
    save({ status: 'running' })
    const result = await inspectPackage(item, () => runCommand(sessionId,
      `release-check ${JSON.stringify({ project, build: item.build })}`))
    save(result)
  }

  const refresh = useCallback(async (online = false) => {
    const request = ++pending.current
    setLoading(online ? 'online' : 'local')
    setFailure(undefined)
    // All navigation reads local evidence. Only the RomDeck button requests a network lookup.
    const command = online ? `release-romdeck-refresh ${JSON.stringify({ project })}`
      : `release-history ${JSON.stringify({ project, target: channel })}`
    try {
      const result = await runCommand(sessionId, command)
      if (request !== pending.current) return
      const data: ReleaseHistory | undefined = result.ok ? JSON.parse(result.text) : undefined
      if (!data || !Array.isArray(data.builds) || (online && !data.romdeck)) throw new Error('No history')
      setHistory({ ...data, builds: data.builds.filter(item => item.target === channel) })
      setOnlineAt(online ? new Date().toISOString() : '')
    } catch {
      // Never render raw host errors, status URLs or lookup credentials.
      if (request === pending.current) setFailure(online ? 'desk.liveError' : 'desk.readError')
    } finally {
      if (request === pending.current) setLoading(undefined)
    }
  }, [channel, project, sessionId, runCommand])

  useEffect(() => {
    if (open) void refresh()
    return () => { pending.current++ }
  }, [open, refresh])

  function resetHistory() {
    setHistory(undefined)
    setOnlineAt('')
    setFailure(undefined)
  }

  const field = (name: string, label: string, numeric = false) => (
    <input name={name} type="text" inputMode={numeric ? 'numeric' : 'text'} pattern={numeric ? '[0-9]+' : undefined}
      style={{ flex: '1 1 110px' }} disabled={busy} autoComplete="off"
      placeholder={t('dist.optional', { name: label })} aria-label={t('dist.optional', { name: label })} />
  )
  async function prepare(form: HTMLFormElement) {
    const values = new FormData(form)
    const params: Record<string, string> = {}
    for (const name of ['appid', 'version', 'devId']) {
      const value = values.get(name)
      if (typeof value === 'string' && value.trim()) params[name] = value.trim()
    }
    setPackageError(undefined)
    setPacking(true)
    setReceipt(undefined)
    try {
      const result = await run('distribute', { ...params, op: 'prepare', target: platform })
      if (result) {
        setReceipt(result)
        void refresh()
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : ''
      setPackageError(message.startsWith('WeChat package check failed.') ? 'desk.wxFailed'
        : message.startsWith('Use a WeChat AppID') ? 'desk.wxProfile'
          : message.startsWith('App, developer and Place IDs') ? 'desk.tapProfile' : 'dist.invalid')
    } finally { setPacking(false) }
  }
  return <div className="dsh-release" style={open ? undefined : { display: 'none' }}>
    <style>{style}</style>
    <div className="mast flow">
      <div className="line between">
        <div style={{ flex: '1 1 125px' }}><h2>{t('desk.title')}</h2><span className="project" title={title}>{title}</span></div>
        <button type="button" disabled={busy} onClick={onClose}>← {t('desk.back')}</button>
      </div>
      <div className="tabs">
        {([false, true] as const).map(rd => <button key={String(rd)} type="button" aria-pressed={rd === romdeck}
          disabled={busy} onClick={() => { if (rd !== romdeck) { resetHistory(); setRomdeck(rd) } }}>
          {t(rd ? 'desk.romdeck' : 'desk.packages')}
        </button>)}
      </div>
    </div>
    <div className="scroll flow">
      <section hidden={romdeck}>
        <div className="box flow">
          <form className="flow" onSubmit={event => { event.preventDefault(); void prepare(event.currentTarget) }}
            onChange={() => { setReceipt(undefined); setPackageError(undefined) }}>
            <div className="line between"><h3>{t('desk.choose')}</h3><small>{t('dist.localOnly')}</small></div>
            <select aria-label={t('dist.target')} value={platform} onChange={event => {
              resetHistory()
              setPlatform(event.target.value as TargetId)
            }} disabled={busy}>
              {(['game', 'creator'] as const).map(kind => (
                <optgroup key={kind} label={t(kind === 'game' ? 'dist.game' : 'dist.creator')}>
                  {DISTRIBUTION_TARGETS.filter(item => item.kind === kind).map(item => (
                    <option key={item.id} value={item.id}>{lang === 'zh' ? item.zh : item.name}</option>
                  ))}
                </optgroup>
              ))}
            </select>
            {(isTap || platform === 'wxgame') && <div key={platform} className="line">
              {field('appid', 'AppID', isTap)}
              {isTap ? field('devId', 'Dev ID', true) : field('version', t('dist.version'))}
            </div>}
            {platform === 'wxgame' && <small>{t('desk.wxInfo')}</small>}
            <button type="submit" className="primary" disabled={busy}>{t(packing ? 'dist.preparing' : 'dist.prepare')}</button>
          </form>
          {packageError && <p role="alert" className="note warn">{t(packageError)}</p>}
          {receipt && <div className={caution ? 'note warn flow' : 'note ok flow'} role="status">
            <div className="line between"><strong>{t('desk.newBuild')} · {releaseSize(receipt.bytes)}</strong>
              <Copy value={receipt.file} label="dist.copyZip" t={t} /></div>
            <code>{receipt.build}</code>
            {receipt.target === 'wxgame' && <WechatCheck check={receipt.wechatCheck} t={t} />}
            <details className="trail">
              <summary>{t('desk.details')}</summary>
              <code>{receipt.file}</code><code>{receipt.sha256}</code>
            </details>
            {receipt.creatorDir && <>
              <div className="line"><Copy value={receipt.creatorDir} label="dist.copyAssets" t={t} />
                {receipt.prompt && <Copy value={receipt.prompt} label="dist.copyPrompt" t={t} />}</div>
              <code>{receipt.creatorDir}</code>
            </>}
            {receipt.prompt && <details className="trail"><summary>{t('dist.prompt')}</summary>
              <div style={{ whiteSpace: 'pre-wrap', userSelect: 'text' }}>{receipt.prompt}</div>
            </details>}
            {caution ? <strong>{caution}</strong> : receipt.upload === 'developer-cli' && 'cli' in target && receipt.wechatCheck?.status !== 'blocked' && <div>
              {receipt.configured === false ? t('dist.missingProfile')
                : receipt.installed === false ? t('dist.missingCli', { name: target.cli }) : canReview ? t('dist.review') : null}
            </div>}
          </div>}
          <small><a href={target.url} target="_blank" rel="noopener noreferrer">{lang === 'zh' ? target.zh : target.name} ↗</a>
            {' · '}{lang === 'zh' ? target.nextZh : target.next}</small>
        </div>
      </section>
      <div className="flow">
        <div className="line between">
          <h3>{t(romdeck ? 'desk.rdReceipt' : 'desk.history')}{!romdeck && history ? ` · ${history.builds.length}` : ''}</h3>
          <button type="button" disabled={busy || !!loading} onClick={() => { void refresh() }}>
            {t(loading === 'online' ? 'desk.checkingLive' : loading ? 'desk.checking' : 'desk.refresh')}
          </button>
        </div>
        {failure && <p role="alert" className="note warn">{t(failure)}</p>}
        {history && (romdeck
          ? <RomDeck record={history.romdeck} onlineAt={onlineAt} loading={!!loading} onCheck={() => { void refresh(true) }} t={t} lang={lang} />
          : <PackageHistory key={receipt?.build ?? channel} builds={history.builds} t={t} lang={lang}
            rechecks={rechecks} check={open && !busy && !loading && !failure ? check : undefined} />)}
        {history?.truncated && <small>{t('desk.truncated')}</small>}
      </div>
    </div>
  </div>
}
