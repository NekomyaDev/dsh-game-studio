import type { ReleaseBuild } from '../release-history.ts'
import type { Key } from './locales.ts'

const buildStates = {
  local: 'desk.local', prepared: 'desk.prepared', uploaded: 'desk.uploaded',
  preview: 'desk.preview', saved: 'desk.saved', attempted: 'desk.attempted',
} as const

const reviewStates = {
  pending: 'desk.pending', approved: 'desk.approved', rejected: 'desk.rejected',
  superseded: 'desk.superseded', published: 'desk.published', withdrawn: 'desk.withdrawn',
} as const

export function stateLabel(state: ReleaseBuild['state']): Key {
  return Object.hasOwn(buildStates, state) ? buildStates[state] : 'desk.unknown'
}

export function reviewLabel(status: string): Key {
  return Object.hasOwn(reviewStates, status) ? reviewStates[status as keyof typeof reviewStates] : 'desk.unknown'
}

export function releaseSize(bytes: number): string {
  if (!Number.isSafeInteger(bytes) || bytes < 0) return '—'
  if (bytes < 1024) return `${bytes} B`
  return bytes < 1048576 ? `${(bytes / 1024).toFixed(1)} KiB` : `${(bytes / 1048576).toFixed(2)} MiB`
}

export function sizeDifference(current: number, base: number): string {
  const delta = current - base
  return `${delta === 0 ? '' : delta > 0 ? '+' : '−'}${releaseSize(Math.abs(delta))}`
}

export function releaseDate(iso: string, lang: 'zh' | 'en'): string {
  const date = new Date(iso)
  return Number.isFinite(date.getTime())
    ? date.toLocaleString(lang === 'zh' ? 'zh-CN' : 'en-GB', { dateStyle: 'short', timeStyle: 'short' })
    : '—'
}

/** Fall back to the latest two distinct packages after a refresh or a change of channel. */
export function compareBuilds(builds: ReleaseBuild[], selected: string, reference: string) {
  const current = builds.find(item => item.build === selected) ?? builds[0]
  const alternatives = builds.filter(item => item.build !== current?.build)
  const base = alternatives.find(item => item.build === reference) ?? alternatives[0]
  return { current, base, alternatives }
}
