export const SIMULATOR_PRESET_IDS = ['taptap-ios', 'taptap-android', 'wechat-ios', 'web'] as const
export type SimulatorPresetId = typeof SIMULATOR_PRESET_IDS[number]

export interface SimulatorCapsuleRect {
  top: number
  bottom: number
  left: number
  right: number
  width: number
  height: number
}

export interface SimulatorPreset {
  id: SimulatorPresetId
  shortLabel: string
  label: string
  deviceModel: string
  width: number
  height: number
  island: boolean
  statusBar: boolean
  homeBar: boolean
  safeTop: number
  safeBottom: number
  capsule: SimulatorCapsuleRect | null
  topHudY: number
  testBanner: boolean
  runtime: 'taptap' | 'wechat' | 'web'
}

export const SIMULATOR_PRESETS: Record<SimulatorPresetId, SimulatorPreset> = {
  'taptap-ios': {
    id: 'taptap-ios',
    shortLabel: 'TapTap iOS',
    label: 'TapTap iOS · 灵动岛',
    deviceModel: 'iPhone 15 Pro · 393×852',
    width: 393,
    height: 852,
    island: true,
    statusBar: true,
    homeBar: true,
    safeTop: 59,
    safeBottom: 34,
    capsule: { top: 88, bottom: 115, left: 294, right: 381, width: 87, height: 27 },
    topHudY: 123,
    testBanner: true,
    runtime: 'taptap',
  },
  'taptap-android': {
    id: 'taptap-android',
    shortLabel: 'TapTap Android',
    label: 'TapTap Android',
    deviceModel: 'Android 1080p · 390×844',
    width: 390,
    height: 844,
    island: false,
    statusBar: true,
    homeBar: false,
    safeTop: 24,
    safeBottom: 16,
    capsule: { top: 28, bottom: 56, left: 291, right: 378, width: 87, height: 28 },
    topHudY: 64,
    testBanner: true,
    runtime: 'taptap',
  },
  'wechat-ios': {
    id: 'wechat-ios',
    shortLabel: '微信 iOS',
    label: '微信小游戏 iOS',
    deviceModel: 'iPhone 15 · 390×844',
    width: 390,
    height: 844,
    island: true,
    statusBar: true,
    homeBar: true,
    safeTop: 47,
    safeBottom: 34,
    capsule: { top: 51, bottom: 83, left: 291, right: 378, width: 87, height: 32 },
    topHudY: 89,
    testBanner: false,
    runtime: 'wechat',
  },
  'web': {
    id: 'web',
    shortLabel: 'Web 手机',
    label: 'Web 手机浏览器',
    deviceModel: 'Mobile Web · 390×844',
    width: 390,
    height: 844,
    island: false,
    statusBar: false,
    homeBar: false,
    safeTop: 0,
    safeBottom: 0,
    capsule: null,
    topHudY: 0,
    testBanner: false,
    runtime: 'web',
  },
}
