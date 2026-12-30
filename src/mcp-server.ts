/**
 * Standalone stdio Model Context Protocol (MCP) server for `@zseven-w/dsh-game-studio`.
 *
 * Powers Codex (`codex plugin add dsh-game-studio@zseven-game-studio`), Claude Code
 * (`claude plugin install dsh-game-studio@dsh-game-studio`), Antigravity, and Grok CLI
 * using the exact same game templates, build pipeline, headless Chrome playtester,
 * AI sprite generator, GitHub Pages publisher, and WeChat Mini Game exporter as the DSH plugin.
 */
import { once } from 'node:events'
import { realpathSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, relative, resolve } from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { fileURLToPath } from 'node:url'
import {
  applyCandidate, generateCandidates, prepareGeneration, revertSlot, writeState,
  type CandidateMeta, type ImageGenerator,
} from './assets.ts'
import { buildProject } from './build.ts'
import { runCodexBatch, type CodexBatch } from './generation.ts'
import { GH_AUTH_AGENT_HINT, NO_GH_AGENT_HINT } from './github.ts'
import {
  exportProjectHtml, publishProjectToPages, restoreProjectVersion, shareProjectGame,
} from './operations.ts'
import { openaiCost } from './pricing.ts'
import {
  describePlaytest, GAME_STATE_CONTRACT, launchBrowser, playtest, PLAYTEST_PLATFORMS,
  RENDERS_CONTRACT, type PlaytestPlatform,
} from './playtest.ts'
import { createProject, loadManifest, ORIENTATIONS, TEMPLATES, unnamedSlots, type SlotRequest, type TemplateId, type Orientation } from './project.ts'
import { CODEX_EFFORTS, resolveCodex, type CodexEffort } from './providers/codex.ts'
import { OPENAI_DEFAULT_MODEL, openaiGenerate } from './providers/openai.ts'
import { loadReference } from './reference.ts'
import { checkRomDeckSubmission, submitProjectToRomDeck } from './romdeck.ts'
import { stopAllShares, stopShare } from './share.ts'
import {
  ensureSimulatorServer, listSimulatorProjects, registerSimulatorProject, renderSimulatorGameHtml,
  renderSimulatorMcpAppResource, setActiveSimulatorTarget, SIMULATOR_APP_MIME, SIMULATOR_APP_URI,
  SIMULATOR_PRESET_IDS, stopSimulatorServer, type SimulatorPresetId,
} from './simulator.ts'
import { findCloudflared, NO_TUNNEL_AGENT_HINT, requireCloudflared } from './tunnel.ts'
import { resolveInside, shortId, StudioError } from './util.ts'
import { listVersions } from './versions.ts'
import { exportWall, listGames, type WallLang } from './wall.ts'
import { exportWechatProject, findWechatCli, NO_WECHAT_CLI_HINT, uploadWechatProject } from './wechat.ts'
import { distributeGame, distributionDescription, distributionParameters } from './distribution.ts'
import { findGh } from './github.ts'

export const MCP_SERVER_NAME = 'dsh-game-studio'
export const MCP_SERVER_VERSION = '0.1.0-rc.12'
const MAX_MESSAGE_BYTES = 32 * 1024 * 1024
const MAX_MCP_IMAGE_BUDGET_BYTES = 12 * 1024 * 1024

const EDIT_SLOT_FILES = 'You may draw a slot\'s picture yourself by overwriting its file in assets/ (e.g. write your own SVG or PNG); '
  + 'the studio notices on the next build and records it as your edit, so leave assets/ASSETS.json alone.'

const SLOTS_EXAMPLE = '{"hero": "小鸡", "enemy": "狐狸", "card": {"label": "卡面", "size": [256, 384]}, "pickup": null}'

function parseSlots(value: unknown): Record<string, SlotRequest> | undefined {
  if (value === undefined || value === null || value === '') return undefined
  let parsed: unknown = value
  if (typeof value === 'string') {
    try { parsed = JSON.parse(value) }
    catch { throw new StudioError(`slots must be a JSON object, e.g. ${SLOTS_EXAMPLE}`, 'BAD_SLOTS') }
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new StudioError(`slots must be a JSON object, e.g. ${SLOTS_EXAMPLE}`, 'BAD_SLOTS')
  }
  return parsed as Record<string, SlotRequest>
}

function namingHint(slots: string[]): string {
  return `Slots ${slots.join(', ')} still use generic template labels; set slots.<slot>.label in game.json `
    + 'to the user\'s characters in their language (e.g. "小鸡").'
}

function candidateSummary(item: CandidateMeta) {
  return { number: item.number, id: item.id, file: item.file, pass: item.checks.pass, problems: item.checks.problems, model: item.model }
}

export interface McpToolSchema {
  name: string
  title?: string
  description: string
  inputSchema: {
    type: 'object'
    properties: Record<string, unknown>
    required?: string[]
    additionalProperties?: boolean
  }
  annotations?: {
    readOnlyHint?: boolean
    destructiveHint?: boolean
    idempotentHint?: boolean
    openWorldHint?: boolean
  }
  _meta?: Record<string, unknown>
}

const workspaceDirProperty = {
  type: 'string',
  description: 'Absolute path to the user\'s active workspace directory (pass your current working directory so relative `path` resolves inside the user\'s workspace).',
}

const projectPathProperty = {
  type: 'string',
  description: 'Game project folder path (relative to `workspaceDir`, or an absolute path inside the user\'s workspace).',
}

const slotProperty = {
  type: 'string',
  description: 'Asset slot name from `game.json` (e.g. `hero`, `enemy`, `pickup`, `background`, or a custom slot).',
}

export const MCP_GAME_STUDIO_TOOLS: McpToolSchema[] = [
  {
    name: 'game_studio_create',
    title: 'Create Game Project',
    description:
      'Create a playable 2D or 3D web game from a built-in template ("collector" 2D Canvas or "voxel" 3D Three.js WebGL) '
      + 'and build its self-contained `dist/index.html`. '
      + RENDERS_CONTRACT + ' ' + GAME_STATE_CONTRACT + ' ' + EDIT_SLOT_FILES,
    inputSchema: {
      type: 'object',
      properties: {
        path: { ...projectPathProperty, description: 'New, empty folder for the game (relative to `workspaceDir` or absolute).' },
        title: { type: 'string', description: 'Game title shown on the title screen (use pure simplified Chinese if targeting WeChat Mini Games).' },
        style: { type: 'string', description: 'Art direction shared across generated assets, e.g. "plump glossy 3D vinyl toy, warm pastel studio lighting".' },
        template: { type: 'string', enum: [...TEMPLATES], description: 'Starter template: "collector" (default, 2D) or "voxel" (3D Three.js).' },
        orientation: { type: 'string', enum: [...ORIENTATIONS], description: '"portrait" (default, phone upright) or "landscape".' },
        slots: {
          type: 'string',
          description: `Optional JSON object string defining or renaming art slots (or null to drop a slot), e.g. '${SLOTS_EXAMPLE}'.`,
        },
        workspaceDir: workspaceDirProperty,
      },
      required: ['path', 'title'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
  {
    name: 'game_studio_build',
    title: 'Build Game HTML',
    description:
      'Rebuild the game into a single self-contained offline `dist/index.html` after editing `game.json`, `game.js`, or `assets/`, '
      + 'and save a restorable version snapshot. Check `node --check game.js` before building when editing `game.js`. '
      + RENDERS_CONTRACT + ' ' + EDIT_SLOT_FILES,
    inputSchema: {
      type: 'object',
      properties: {
        path: projectPathProperty,
        note: { type: 'string', description: 'Short description of what changed for version history.' },
        workspaceDir: workspaceDirProperty,
      },
      required: ['path'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
  {
    name: 'game_studio_playtest',
    title: 'Headless Playtest & Screenshots',
    description:
      'Play the latest game code in headless Chrome/Edge, verify phases (`title -> playing -> won/lost`), FPS, console/page errors, '
      + 'zero external network requests, and return screenshots (`title`, `mid`, `end`, plus code-drawn `characters`). '
      + 'Pass `platform: "wechat"` to simulate a WeChat Mini Game phone (`390×844` portrait or `844×390` landscape, `window.wx` APIs, '
      + 'single-WebGL check, and a visible top-right WeChat capsule overlay on screenshots) or `platform: "taptap"` to simulate TapTap H5 '
      + '(`393×852` iPhone Dynamic Island + TapTap capsule `y=88..115pt`, `window.tap` APIs, HUD collision gap readout, and iOS WKWebView dual-event touch verification). '
      + GAME_STATE_CONTRACT,
    inputSchema: {
      type: 'object',
      properties: {
        path: projectPathProperty,
        characters: { type: 'boolean', description: 'Only render close-ups of code-drawn characters without playing a round. Default false.' },
        seconds: { type: 'integer', description: 'How many seconds the autopilot plays (1–60). Default 15.' },
        rules: { type: 'string', description: 'JSON object string of temporary rule overrides for this run only, e.g. \'{"duration": 3}\'.' },
        portrait: { type: 'boolean', description: 'Override orientation (`true` = phone touch, `false` = landscape). Defaults to `game.json` orientation.' },
        platform: {
          type: 'string',
          enum: [...PLAYTEST_PLATFORMS],
          description: '"web" (default), "wechat" (WeChat Mini Game capsule + `wx.*` + single-WebGL), or "taptap" (TapTap H5 Dynamic Island + capsule + `tap.*` + iOS dual-event touch check).',
        },
        workspaceDir: workspaceDirProperty,
      },
      required: ['path'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
  {
    name: 'game_studio_preview',
    title: 'Interactive Device Simulator (TapTap / WeChat / Web)',
    description:
      'Open the interactive Game Studio Simulator v2 (TapTap iOS Dynamic Island, TapTap Android, WeChat iOS, and Mobile Web presets) '
      + 'with live safe-area/capsule collision readouts, alignment guides, FPS/phase telemetry, iOS WKWebView dual-event touch self-test, '
      + 'mock rewarded-ad callbacks, and runtime error console. Opens natively as an MCP App in Antigravity (`aux_pane`) and Claude Desktop '
      + '(with automatic zero-loopback `srcdoc` fallback), and in Codex Desktop returns the local simulator `url` to display directly inside '
      + 'Codex\'s built-in browser pane via `open_in_codex` (browser target) or `@Browser` (use an external browser only if requested).',
    inputSchema: {
      type: 'object',
      properties: {
        path: {
          ...projectPathProperty,
          description: 'Optional game project folder to load immediately. Omit to auto-select the most recently updated game in `workspaceDir`.',
        },
        preset: {
          type: 'string',
          enum: [...SIMULATOR_PRESET_IDS],
          description: 'Initial device preset: "taptap-ios" (default), "taptap-android", "wechat-ios", or "web".',
        },
        workspaceDir: workspaceDirProperty,
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
    _meta: {
      ui: { resourceUri: SIMULATOR_APP_URI },
      'com.google.antigravity/ui': {
        entrypoints: [
          { type: 'aux_pane', title: 'Game Simulator' },
          { type: 'global', title: 'Game Simulator' },
        ],
      },
      'openai/ui': {
        entrypoints: [{ type: 'thread' }],
      },
    },
  },
  {
    name: 'game_studio_simulator_game_html',
    title: 'Load Simulator Game HTML (App-Only)',
    description: 'App-only helper called by the Game Simulator MCP App UI to load shimmed game HTML into an inline `srcdoc` frame in strict-CSP hosts such as Claude Desktop.',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string', description: 'Registered simulator project ID.' },
        preset: { type: 'string', enum: [...SIMULATOR_PRESET_IDS], description: 'Target device preset.' },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
    _meta: {
      ui: { visibility: ['app'] },
    },
  },
  {
    name: 'game_studio_generate_asset',
    title: 'Generate AI Sprite / Background Candidates',
    description:
      'Generate 1–4 AI art candidates for an asset slot using either `openai` (`OPENAI_API_KEY`, fast transparent PNGs) '
      + 'or `codex` (local Codex CLI sign-in, no API key needed). Automatically checks sprite alpha transparency, crops & centers sprites, '
      + 'and numbers candidates (`#1`, `#2`, …) for `game_studio_apply_asset`.',
    inputSchema: {
      type: 'object',
      properties: {
        path: projectPathProperty,
        slot: slotProperty,
        prompt: { type: 'string', description: 'What the asset depicts; `style` from `game.json` is prepended automatically.' },
        count: { type: 'integer', description: 'Number of candidates (1–4). Default 2.' },
        quality: { type: 'string', enum: ['low', 'medium', 'high'], description: 'Quality for `openai` provider. Default "medium".' },
        provider: { type: 'string', enum: ['openai', 'codex'], description: 'Image provider ("openai" or "codex"). Auto-detected when omitted.' },
        reference: { type: 'string', description: 'Optional path to a reference image inside the workspace.' },
        workspaceDir: workspaceDirProperty,
      },
      required: ['path', 'slot', 'prompt'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  },
  {
    name: 'game_studio_apply_asset',
    title: 'Apply Generated Asset Candidate',
    description: 'Apply a generated candidate (`"1"`, `"#1"`, or candidate id) to its slot, rebuild the game, and keep the previous art revertible.',
    inputSchema: {
      type: 'object',
      properties: {
        path: projectPathProperty,
        slot: slotProperty,
        candidate: { type: 'string', description: 'Candidate number (e.g. "1" or "#1") or candidate id.' },
        workspaceDir: workspaceDirProperty,
      },
      required: ['path', 'slot', 'candidate'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
  {
    name: 'game_studio_revert_asset',
    title: 'Revert Slot Asset',
    description: 'Restore the previous asset version of a slot and rebuild the game.',
    inputSchema: {
      type: 'object',
      properties: {
        path: projectPathProperty,
        slot: slotProperty,
        workspaceDir: workspaceDirProperty,
      },
      required: ['path', 'slot'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
  {
    name: 'game_studio_list',
    title: 'List Workspace Games',
    description: 'List all `dsh-game-studio` projects in `workspaceDir` (up to two levels deep), sorted most-recently-updated first.',
    inputSchema: {
      type: 'object',
      properties: {
        workspaceDir: workspaceDirProperty,
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'game_studio_export_wall',
    title: 'Export Offline Game Wall HTML',
    description: 'Pack all built games in `workspaceDir` (or a chosen list) into a single offline `export/<name>.html` arcade wall.',
    inputSchema: {
      type: 'object',
      properties: {
        games: { type: 'string', description: 'Optional JSON array string of relative project paths in display order.' },
        name: { type: 'string', description: 'Output file name without `.html`. Default "game-wall".' },
        lang: { type: 'string', enum: ['zh', 'en'], description: 'Wall UI language ("zh" or "en").' },
        workspaceDir: workspaceDirProperty,
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
  {
    name: 'game_studio_export',
    title: 'Export Single-File Web HTML',
    description: 'Export the game as a standalone zero-network `.html` file inside `<project>/export/`.',
    inputSchema: {
      type: 'object',
      properties: {
        path: projectPathProperty,
        name: { type: 'string', description: 'Optional file name without `.html` (defaults to slugified game title).' },
        workspaceDir: workspaceDirProperty,
      },
      required: ['path'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
  {
    name: 'game_studio_distribute',
    title: 'Distribute a Mini Game',
    description: distributionDescription,
    inputSchema: {
      type: 'object',
      properties: { path: projectPathProperty, workspaceDir: workspaceDirProperty, ...distributionParameters },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  },
  {
    name: 'game_studio_export_wechat',
    title: 'Export WeChat Mini Game Package',
    description:
      'Export the game as a `< 4.00 MB` WeChat Mini Game directory (`<project>/wx-minigame/`) from the single-source `game.js` and `game.json`. '
      + 'Generates `project.config.json`, `game.json`, universal `weapp-adapter.js` (WebGL2 + Canvas2D + pointer/touch + `localStorage` + WebAudio + `window.GAME.safeArea`), '
      + '`wx-config.js` + `window.GAME.watchRewardedAd()` (zero-interstitial IAA helper with pre-100 UV free fallback), '
      + 'rasterizes `.svg` slots to `.png` for real iOS/Android compatibility, and writes `WECHAT_SUBMISSION_DRAFT.md` (5 qualification system descriptions + CADPA `8+` checklist).',
    inputSchema: {
      type: 'object',
      properties: {
        path: projectPathProperty,
        appid: { type: 'string', description: 'WeChat Mini Game AppID (e.g. "wx1234567890abcdef"). Preserves existing AppID on rebuild; defaults to "touristappid".' },
        shareTitle: { type: 'string', description: 'Optional default title for WeChat friend/Moments share cards.' },
        adUnitId: { type: 'string', description: 'Optional Rewarded Video Ad Unit ID ("adunit-..."). Keep empty before reaching 100 cumulative UV.' },
        workspaceDir: workspaceDirProperty,
      },
      required: ['path'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
  {
    name: 'game_studio_upload_wechat',
    title: 'Upload WeChat Mini Game Experience Build',
    description:
      'Upload an exported `<project>/wx-minigame/` package to WeChat Mini Game backend via the local WeChat DevTools CLI (`wechatide` or WeChat DevTools `cli`). '
      + 'Requires user intent, a real `wx...` AppID, and semver `version` (e.g. `"1.0.0"`).',
    inputSchema: {
      type: 'object',
      properties: {
        path: projectPathProperty,
        version: { type: 'string', description: 'Release version string, e.g. "1.0.0".' },
        desc: { type: 'string', description: 'Player-facing Chinese release summary shown to WeChat reviewers (avoid git commit jargon).' },
        appid: { type: 'string', description: 'Optional WeChat Mini Game AppID override ("wx...").' },
        confirmToken: { type: 'string', description: 'Optional `confirmation_upload_...` token returned by a first-time `wechatide` prompt.' },
        workspaceDir: workspaceDirProperty,
      },
      required: ['path', 'version'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  },
  {
    name: 'game_studio_versions',
    title: 'List Saved Game Versions',
    description: 'List up to 20 saved build versions of the game (newest first) so any earlier state can be restored.',
    inputSchema: {
      type: 'object',
      properties: {
        path: projectPathProperty,
        workspaceDir: workspaceDirProperty,
      },
      required: ['path'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'game_studio_restore_version',
    title: 'Restore Earlier Game Version',
    description: 'Restore `game.js`, `game.json`, and `assets/` from an earlier version number and rebuild.',
    inputSchema: {
      type: 'object',
      properties: {
        path: projectPathProperty,
        version: { type: 'integer', description: 'Version number from `game_studio_versions`.' },
        workspaceDir: workspaceDirProperty,
      },
      required: ['path', 'version'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
  {
    name: 'game_studio_share',
    title: 'Open Local / Tunnel Preview Link',
    description:
      'Start a temporary read-only HTTP server serving the game\'s latest `dist/index.html` on LAN Wi-Fi (or publicly via Cloudflare Quick Tunnel when `public: true` and `cloudflared` is installed). '
      + 'Use this in Codex / Claude Code / Antigravity when the user wants a live browser or phone URL to play right away.',
    inputSchema: {
      type: 'object',
      properties: {
        path: projectPathProperty,
        minutes: { type: 'integer', description: 'How many minutes to keep the link open (1–240). Default 30.' },
        public: { type: 'boolean', description: 'Open a public `trycloudflare.com` tunnel (requires `cloudflared`). Default false (local LAN URL).' },
        stop: { type: 'boolean', description: 'Stop the active share server for this project.' },
        workspaceDir: workspaceDirProperty,
      },
      required: ['path'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  },
  {
    name: 'game_studio_publish',
    title: 'Publish to GitHub Pages',
    description:
      'Publish the built game (or the whole game wall when `wall: true`) to a permanent public GitHub Pages URL (`https://<user>.github.io/dsh-games/<slug>/`) '
      + 'using the signed-in `gh` CLI. Only call when the user explicitly asks to publish or unpublish (`remove: true`).',
    inputSchema: {
      type: 'object',
      properties: {
        path: { ...projectPathProperty, description: 'Game project folder (required unless `wall: true`).' },
        wall: { type: 'boolean', description: 'Publish or remove the entire game wall instead of one game. Default false.' },
        games: { type: 'string', description: 'Optional JSON array string of relative project paths when `wall: true`.' },
        remove: { type: 'boolean', description: 'Remove the published game or wall from GitHub Pages. Default false.' },
        workspaceDir: workspaceDirProperty,
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  },
  {
    name: 'game_studio_submit_romdeck',
    title: 'Upload & Submit Game to RomDeck',
    description:
      'One-click upload of a built game to RomDeck (`https://romdeck.com`, isolated R2 sandbox). '
      + 'Supports single-file HTML (`dist/index.html`, <= 8 MB) AND multi-file static ZIP bundles (`dist/` with `.glb`/`.gltf`/audio/images, <= 25 MB; auto-detected by `bundleMode: "auto"`). '
      + 'For new submissions, zero login is required (confirm `creatorName`, `contact`, and `rightsConfirmed: true`). '
      + 'For updating an existing listed game, pass `gameSlug` + `creatorToken` (or set `ROMDECK_CREATOR_TOKEN`) and optional `releaseNotes`. '
      + 'Pass `checkStatus: true` to poll the review status from `.studio/romdeck.json`.',
    inputSchema: {
      type: 'object',
      properties: {
        path: projectPathProperty,
        creatorName: { type: 'string', description: 'Creator display name or handle (required for new submissions).' },
        contact: { type: 'string', description: 'Creator X handle (`@handle`) or email (required for new submissions).' },
        title: { type: 'string', description: 'Optional game title override (defaults to `game.json` title).' },
        tagline: { type: 'string', description: 'Optional one-line pitch (<= 140 chars).' },
        controls: { type: 'string', description: 'Optional controls hint (<= 200 chars), e.g. "Tap to match / WASD + Space".' },
        orientation: { type: 'string', enum: ['portrait', 'landscape', 'flex'], description: 'Optional orientation override (auto-detected from `game.json`).' },
        dims: { type: 'string', enum: ['2d', '3d'], description: 'Optional dimension override (auto-detected from `game.json`).' },
        bundleMode: { type: 'string', enum: ['auto', 'html', 'zip'], description: 'Bundle packaging mode. Default `"auto"` uploads ZIP when `dist/` contains multiple files (e.g. `.glb`/audio) or exceeds 8 MB.' },
        gameSlug: { type: 'string', description: 'Existing RomDeck game slug when pushing an authenticated creator update (paired with `creatorToken` or `ROMDECK_CREATOR_TOKEN`).' },
        releaseNotes: { type: 'string', description: 'Short changelog for creator release updates (<= 280 chars).' },
        creatorToken: { type: 'string', description: 'Optional Bearer Creator Token for updating an existing listed game (falls back to `ROMDECK_CREATOR_TOKEN` env var).' },
        sourceUrl: { type: 'string', description: 'Optional public HTTPS repo or GitHub Pages URL (auto-detected from `.studio/published.json` if present).' },
        note: { type: 'string', description: 'Optional note for RomDeck reviewers (<= 300 chars).' },
        rightsConfirmed: { type: 'boolean', description: 'Must be `true` for new submissions: confirms ownership and grants RomDeck non-exclusive showcase hosting.' },
        checkStatus: { type: 'boolean', description: 'Set `true` to check the review status of the last submission saved in `.studio/romdeck.json` instead of uploading.' },
        endpoint: { type: 'string', description: 'Optional custom RomDeck API origin (defaults to `https://romdeck.com`).' },
        workspaceDir: workspaceDirProperty,
      },
      required: ['path'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  },
]

export function isPluginCacheDir(dir: string): boolean {
  const normalized = dir.replace(/\\/gu, '/')
  return (
    normalized.includes('/.codex/plugins/')
    || normalized.includes('/.claude/plugins/')
    || normalized.endsWith('/plugins/game-studio')
    || normalized.includes('/plugins/game-studio/')
  )
}

export function resolveEffectiveWorkspaceDir(options: {
  workspaceDir?: unknown
  candidatePath?: unknown
  fallbackCwd?: string
  requireWorkspaceWhenCached?: boolean
}): string {
  const fallback = options.fallbackCwd ?? process.cwd()
  if (typeof options.workspaceDir === 'string' && options.workspaceDir.trim() !== '') {
    return resolve(fallback, options.workspaceDir.trim())
  }
  if (typeof options.candidatePath === 'string' && options.candidatePath.trim() !== '' && isAbsolute(options.candidatePath.trim())) {
    const abs = resolve(options.candidatePath.trim())
    if (isPluginCacheDir(fallback)) {
      return dirname(abs)
    }
  }
  const envWorkspace = process.env.DSH_GAME_STUDIO_WORKSPACE || process.env.CODEX_WORKSPACE_DIR
  if (isPluginCacheDir(fallback) && typeof envWorkspace === 'string' && envWorkspace.trim() !== '') {
    return resolve(envWorkspace.trim())
  }
  if (isPluginCacheDir(fallback) && options.requireWorkspaceWhenCached !== false) {
    throw new StudioError(
      'Pass `workspaceDir` (the user\'s active workspace folder, e.g. "/path/to/workspace") or an absolute `path` so game files are stored in the user\'s workspace instead of the plugin cache directory.',
      'MISSING_WORKSPACE_DIR',
    )
  }
  return fallback
}

export function jsonRpcError(id: string | number | null, code: number, message: string) {
  return { jsonrpc: '2.0' as const, id, error: { code, message } }
}

function formatToolResult(value: unknown, extraContent: Array<Record<string, unknown>> = [], leadingText?: string) {
  const structured = typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : { result: value }
  const textBody = leadingText
    ? `${leadingText}\n\n${JSON.stringify(value, null, 2)}`
    : JSON.stringify(value, null, 2)
  return {
    content: [
      { type: 'text', text: textBody },
      ...extraContent,
    ],
    structuredContent: structured,
  }
}

export interface GameStudioMcpServerOptions {
  defaultCwd?: string
  openaiModel?: string
  openaiBaseUrl?: string
  openaiCredential?: string
  imageProvider?: 'auto' | 'openai' | 'codex'
  codexPath?: string
  codexModel?: string
  codexReasoningEffort?: CodexEffort
  codexTimeoutMinutes?: number
  cloudflaredPath?: string
  ghPath?: string
  githubRepo?: string
  pagesTimeoutMs?: number
  wechatCliPath?: string
}

export class GameStudioMcpServer {
  private readonly defaultCwd: string
  private readonly options: GameStudioMcpServerOptions

  constructor(options: GameStudioMcpServerOptions = {}) {
    this.defaultCwd = options.defaultCwd ?? process.cwd()
    this.options = options
  }

  private apiKey(): string {
    const envName = this.options.openaiCredential ?? 'OPENAI_API_KEY'
    const val = process.env[envName]
    if (val && val.trim()) return val.trim()
    throw new StudioError(
      `No OpenAI key found in environment variable ${envName}. Set ${envName} or use provider: "codex" (local Codex CLI).`,
      'NO_KEY',
    )
  }

  private async chooseProvider(requested?: 'openai' | 'codex'): Promise<'openai' | 'codex'> {
    const wanted = requested ?? this.options.imageProvider ?? 'auto'
    if (wanted !== 'auto') return wanted
    try { this.apiKey(); return 'openai' } catch { /* fall through */ }
    try { await resolveCodex(this.options.codexPath); return 'codex' } catch { /* neither */ }
    throw new StudioError(
      'No image service is configured. Either set OPENAI_API_KEY or install & sign in to the `codex` CLI.',
      'NO_PROVIDER',
    )
  }

  private async codexBatch(count: number): Promise<CodexBatch> {
    const effort = this.options.codexReasoningEffort ?? 'low'
    if (!CODEX_EFFORTS.includes(effort)) {
      throw new StudioError(`codexReasoningEffort must be one of ${CODEX_EFFORTS.join(', ')}`, 'BAD_CONFIG')
    }
    return {
      command: await resolveCodex(this.options.codexPath),
      count,
      effort,
      ...(this.options.codexModel ? { model: this.options.codexModel } : {}),
      timeoutMs: Math.max(1, this.options.codexTimeoutMinutes ?? 15) * 60_000,
    }
  }

  private generator(signal: AbortSignal): ImageGenerator {
    const model = this.options.openaiModel ?? OPENAI_DEFAULT_MODEL
    return async request => {
      const response = await openaiGenerate({
        ...request,
        apiKey: this.apiKey(),
        baseUrl: this.options.openaiBaseUrl,
        model,
        signal,
      })
      return { ...response, provider: 'openai' }
    }
  }

  async doctor(): Promise<Record<string, unknown>> {
    let browserName: string | null = null
    let browserError: string | null = null
    try {
      const { browser, name } = await launchBrowser()
      browserName = name
      await browser.close().catch(() => {})
    } catch (err) {
      browserError = err instanceof Error ? err.message : String(err)
    }

    let codexBin: string | null = null
    try { codexBin = await resolveCodex(this.options.codexPath) } catch { codexBin = null }
    let hasOpenAi = false
    try { this.apiKey(); hasOpenAi = true } catch { hasOpenAi = false }

    const wechatCli = findWechatCli(this.options.wechatCliPath)
    return {
      server: MCP_SERVER_NAME,
      version: MCP_SERVER_VERSION,
      toolCount: MCP_GAME_STUDIO_TOOLS.length,
      browser: browserName ? { ok: true, name: browserName } : { ok: false, error: browserError },
      imageProviders: { openaiKey: hasOpenAi, codexCli: codexBin },
      ghCli: findGh(this.options.ghPath) ?? null,
      cloudflared: findCloudflared(this.options.cloudflaredPath) ?? null,
      wechatCli,
    }
  }

  async executeTool(name: string, args: Record<string, unknown> = {}) {
    const controller = new AbortController()
    const listing = name === 'game_studio_distribute' && (args.op === undefined || args.op === 'list')
    const cwd = resolveEffectiveWorkspaceDir({
      workspaceDir: args.workspaceDir,
      candidatePath: args.path,
      fallbackCwd: this.defaultCwd,
      requireWorkspaceWhenCached: !listing && name !== 'game_studio_preview' && name !== 'game_studio_simulator_game_html',
    })

    switch (name) {
      case 'game_studio_create': {
        const dir = resolveInside(cwd, String(args.path ?? ''))
        const template = (typeof args.template === 'string' ? args.template : 'collector') as TemplateId
        const orientation = typeof args.orientation === 'string' ? (args.orientation as Orientation) : undefined
        const manifest = await createProject(dir, {
          title: String(args.title ?? ''),
          style: typeof args.style === 'string' ? args.style : undefined,
          template,
          slots: parseSlots(args.slots),
          ...(orientation !== undefined ? { orientation } : {}),
        })
        const build = await buildProject(dir, `Created from the ${template} template`)
        await writeState(dir, build)
        const unnamed = await unnamedSlots(manifest)
        return formatToolResult({
          project: dir,
          title: manifest.title,
          orientation: manifest.orientation ?? 'portrait',
          slots: Object.fromEntries(Object.entries(manifest.slots).map(([slot, spec]) => [slot, spec.label])),
          rules: manifest.rules,
          build: { buildId: build.buildId, bytes: build.bytes, artifact: build.artifact },
          note: 'Playable now with bundled art. Read game.json and game.js before editing them, then call game_studio_build and game_studio_playtest.'
            + (unnamed.length > 0 ? ` ${namingHint(unnamed)}` : ''),
        })
      }

      case 'game_studio_build': {
        const dir = resolveInside(cwd, String(args.path ?? ''))
        const note = typeof args.note === 'string' && args.note.trim() ? args.note.trim() : 'Rebuilt'
        const build = await buildProject(dir, note)
        await writeState(dir, build)
        const unnamed = await unnamedSlots(await loadManifest(dir))
        return formatToolResult({
          project: dir,
          buildId: build.buildId,
          bytes: build.bytes,
          artifact: build.artifact,
          ...(unnamed.length > 0 ? { note: namingHint(unnamed) } : {}),
        })
      }

      case 'game_studio_playtest': {
        const dir = resolveInside(cwd, String(args.path ?? ''))
        let rules: Record<string, unknown> | undefined
        if (args.rules !== undefined && String(args.rules).trim() !== '') {
          try { rules = typeof args.rules === 'string' ? JSON.parse(args.rules) : (args.rules as Record<string, unknown>) }
          catch { throw new StudioError('rules must be a JSON object, e.g. {"duration": 3}', 'BAD_RULES') }
          if (rules === null || typeof rules !== 'object' || Array.isArray(rules)) {
            throw new StudioError('rules must be a JSON object, e.g. {"duration": 3}', 'BAD_RULES')
          }
        }
        const report = await playtest(dir, {
          ...(args.seconds !== undefined ? { seconds: Number(args.seconds) } : {}),
          ...(rules ? { rules } : {}),
          ...(typeof args.portrait === 'boolean' ? { portrait: args.portrait } : {}),
          ...(typeof args.platform === 'string' ? { platform: args.platform as PlaytestPlatform } : {}),
          ...(args.characters === true ? { charactersOnly: true } : {}),
          signal: controller.signal,
        })
        const summary = describePlaytest(report).replaceAll(`${dir}/`, '')
        const imageBlocks: Array<Record<string, unknown>> = []
        let budget = MAX_MCP_IMAGE_BUDGET_BYTES
        const order = ['characters', 'title', 'mid', 'end']
        const sortedShots = [...report.shots].sort((a, b) => {
          const ia = order.indexOf(a.name)
          const ib = order.indexOf(b.name)
          return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib)
        })
        for (const shot of sortedShots) {
          const data = await readFile(shot.file).catch(() => null)
          if (!data || data.byteLength > budget) continue
          budget -= data.byteLength
          imageBlocks.push({
            type: 'image',
            data: data.toString('base64'),
            mimeType: shot.mediaType,
          })
        }
        return formatToolResult(
          {
            project: dir,
            platform: report.platform,
            viewport: report.viewport,
            ...(report.capsuleRect ? { capsuleRect: report.capsuleRect } : {}),
            ...(report.topHudY !== undefined ? { topHudY: report.topHudY } : {}),
            ...(report.capsuleGap !== undefined ? { capsuleGap: report.capsuleGap } : {}),
            ...(report.iosDualTouchPassed !== undefined ? { iosDualTouchPassed: report.iosDualTouchPassed } : {}),
            finalPhase: report.finalPhase,
            bestScore: report.bestScore,
            errors: report.errors,
            notes: report.notes,
            runDir: relative(dir, report.runDir),
            shots: report.shots.map(s => ({ name: s.name, file: s.file, mediaType: s.mediaType })),
          },
          imageBlocks,
          summary,
        )
      }

      case 'game_studio_preview': {
        const preset: SimulatorPresetId = typeof args.preset === 'string' && (SIMULATOR_PRESET_IDS as readonly string[]).includes(args.preset)
          ? (args.preset as SimulatorPresetId)
          : 'taptap-ios'
        const scan = await listGames(cwd, controller.signal).catch(() => ({ games: [], partial: false }))
        for (const item of scan.games) {
          const relPath = relative(cwd, item.project) || basename(item.project)
          registerSimulatorProject(item.project, item.title || relPath, relPath)
        }
        let targetId: string | null = null
        let targetTitle = '游戏工坊'
        let targetDir: string | null = null
        if (typeof args.path === 'string' && args.path.trim() !== '') {
          const dir = resolveInside(cwd, args.path.trim())
          const manifest = await loadManifest(dir).catch(() => null)
          const rel = relative(cwd, dir) || basename(dir)
          const reg = registerSimulatorProject(dir, manifest?.title || basename(dir), rel)
          targetId = reg.id
          targetTitle = reg.title
          targetDir = dir
        } else if (scan.games.length > 0) {
          const first = scan.games[0]
          const relPath = relative(cwd, first.project) || basename(first.project)
          const reg = registerSimulatorProject(first.project, first.title || relPath, relPath)
          targetId = reg.id
          targetTitle = reg.title
          targetDir = first.project
        } else {
          const existing = listSimulatorProjects()
          if (existing.length > 0) {
            targetId = existing[0].id
            targetTitle = existing[0].title
          }
        }
        setActiveSimulatorTarget(targetId, preset)
        const { origin, port } = await ensureSimulatorServer()
        const projects = listSimulatorProjects()
        const query = new URLSearchParams({ preset, ...(targetId ? { projectId: targetId } : {}) })
        const url = `${origin}/?${query.toString()}`
        return {
          content: [
            {
              type: 'text',
              text: targetId
                ? `Interactive Game Simulator ready for "${targetTitle}" (${preset}): ${url}`
                : `Interactive Game Simulator ready (${preset}, no game project selected yet): ${url}`,
            },
          ],
          structuredContent: {
            url,
            serverOrigin: origin,
            port,
            projectId: targetId,
            projectTitle: targetTitle,
            ...(targetDir ? { project: targetDir } : {}),
            preset,
            projects,
          },
        }
      }

      case 'game_studio_simulator_game_html': {
        const preset: SimulatorPresetId = typeof args.preset === 'string' && (SIMULATOR_PRESET_IDS as readonly string[]).includes(args.preset)
          ? (args.preset as SimulatorPresetId)
          : 'taptap-ios'
        const projectId = typeof args.projectId === 'string' && args.projectId.trim() ? args.projectId.trim() : null
        const rendered = await renderSimulatorGameHtml(projectId, preset)
        if (!rendered) {
          throw new StudioError('No game project is registered in the simulator yet. Call game_studio_preview first.', 'NO_PROJECT')
        }
        return {
          content: [{ type: 'text', text: `Loaded "${rendered.title}" (${rendered.presetId}) for inline simulator.` }],
          structuredContent: {
            title: rendered.title,
            preset: rendered.presetId,
            html: rendered.html,
          },
        }
      }

      case 'game_studio_generate_asset': {
        const dir = resolveInside(cwd, String(args.path ?? ''))
        const slot = String(args.slot ?? '')
        const prompt = String(args.prompt ?? '')
        const count = Math.min(4, Math.max(1, Math.trunc(Number(args.count ?? 2))))
        const provider = await this.chooseProvider(
          args.provider === 'openai' || args.provider === 'codex' ? args.provider : undefined,
        )
        const quality = provider === 'openai'
          ? (args.quality === 'low' || args.quality === 'medium' || args.quality === 'high' ? args.quality : 'medium')
          : 'auto'
        const generation = await prepareGeneration(dir, slot, prompt, quality)
        const reference = typeof args.reference === 'string' && args.reference.trim()
          ? await loadReference(cwd, args.reference.trim())
          : undefined

        if (provider === 'openai') {
          const { candidates, errors } = await generateCandidates(
            dir,
            slot,
            prompt,
            { count, quality, ...(reference ? { reference } : {}) },
            this.generator(controller.signal),
          )
          const cost = candidates.reduce((sum, item) => sum + (openaiCost(item.model, item.usage) ?? 0), 0)
          return formatToolResult({
            project: dir,
            slot,
            provider,
            count,
            candidates: candidates.map(candidateSummary),
            errors,
            costUsd: Math.round(cost * 10_000) / 10_000,
          })
        }

        const batch = { ...(await this.codexBatch(count)), ...(reference ? { reference } : {}) }
        const result = await runCodexBatch(dir, generation, batch, `codex-${shortId()}`, controller.signal)
        if (result.candidates.length === 0) {
          throw new StudioError(`Codex produced no image: ${result.errors[0] ?? 'unknown error'}`, 'PROVIDER')
        }
        return formatToolResult({
          project: dir,
          slot,
          provider,
          count,
          candidates: result.candidates.map(candidateSummary),
          errors: result.errors,
        })
      }

      case 'game_studio_apply_asset': {
        const dir = resolveInside(cwd, String(args.path ?? ''))
        const slot = String(args.slot ?? '')
        const { record, candidate, build } = await applyCandidate(dir, slot, String(args.candidate ?? ''))
        return formatToolResult({
          project: dir,
          slot,
          number: candidate.number,
          file: record.file,
          buildId: build.buildId,
          license: record.license,
        })
      }

      case 'game_studio_revert_asset': {
        const dir = resolveInside(cwd, String(args.path ?? ''))
        const slot = String(args.slot ?? '')
        const { restored, build } = await revertSlot(dir, slot)
        return formatToolResult({ project: dir, slot, restored, buildId: build.buildId })
      }

      case 'game_studio_list': {
        const scan = await listGames(cwd, controller.signal)
        return formatToolResult({
          cwd,
          games: scan.games.map(game => ({
            path: relative(cwd, game.project) || '.',
            title: game.title,
            dimension: game.dimension ?? 'unknown',
            built: game.built,
            versions: game.versions,
            updatedAt: game.updatedAt,
          })),
          ...(scan.partial ? { note: 'Workspace is large; only part of it was scanned.' } : {}),
        })
      }

      case 'game_studio_export_wall': {
        let projects: string[] | undefined
        if (typeof args.games === 'string' && args.games.trim() !== '') {
          let parsed: unknown
          try { parsed = JSON.parse(args.games) } catch { throw new StudioError('games must be a JSON array of folder paths', 'BAD_GAMES') }
          if (!Array.isArray(parsed) || !parsed.every(item => typeof item === 'string')) {
            throw new StudioError('games must be a JSON array of folder paths', 'BAD_GAMES')
          }
          projects = parsed
        }
        const result = await exportWall({
          root: cwd,
          projects,
          name: typeof args.name === 'string' ? args.name : undefined,
          lang: args.lang === 'zh' || args.lang === 'en' ? (args.lang as WallLang) : undefined,
          signal: controller.signal,
        })
        return formatToolResult({ ...result, file: relative(cwd, result.file), absoluteFile: result.file })
      }

      case 'game_studio_export': {
        const dir = resolveInside(cwd, String(args.path ?? ''))
        const exported = await exportProjectHtml(dir, typeof args.name === 'string' ? args.name : undefined)
        return formatToolResult({ project: dir, ...exported })
      }

      case 'game_studio_distribute':
        return formatToolResult(await distributeGame(cwd, args, {
          wechatCliPath: this.options.wechatCliPath, signal: controller.signal,
        }))

      case 'game_studio_export_wechat': {
        const dir = resolveInside(cwd, String(args.path ?? ''))
        const exported = await exportWechatProject(dir, {
          ...(typeof args.appid === 'string' && args.appid.trim() ? { appid: args.appid } : {}),
          ...(typeof args.shareTitle === 'string' && args.shareTitle.trim() ? { shareTitle: args.shareTitle } : {}),
          ...(typeof args.adUnitId === 'string' ? { adUnitId: args.adUnitId } : {}),
          signal: controller.signal,
        })
        return formatToolResult(exported)
      }

      case 'game_studio_upload_wechat': {
        const dir = resolveInside(cwd, String(args.path ?? ''))
        const uploaded = await uploadWechatProject(dir, {
          version: String(args.version ?? ''),
          ...(typeof args.desc === 'string' ? { desc: args.desc } : {}),
          ...(typeof args.appid === 'string' ? { appid: args.appid } : {}),
          ...(typeof args.confirmToken === 'string' ? { confirmToken: args.confirmToken } : {}),
          cliPath: this.options.wechatCliPath,
          signal: controller.signal,
        })
        return formatToolResult(uploaded)
      }

      case 'game_studio_versions': {
        const dir = resolveInside(cwd, String(args.path ?? ''))
        const versions = await listVersions(dir)
        return formatToolResult({
          project: dir,
          versions: versions.slice(0, 20).map(v => ({
            version: v.number,
            note: v.note,
            createdAt: v.createdAt,
            buildId: v.buildId,
          })),
        })
      }

      case 'game_studio_restore_version': {
        const dir = resolveInside(cwd, String(args.path ?? ''))
        const restored = await restoreProjectVersion(dir, Math.trunc(Number(args.version)))
        return formatToolResult({ project: dir, ...restored })
      }

      case 'game_studio_share': {
        const dir = resolveInside(cwd, String(args.path ?? ''))
        if (args.stop === true) {
          const stopped = stopShare(dir)
          await writeState(dir)
          return formatToolResult({ project: dir, stopped })
        }
        const minutes = Math.min(240, Math.max(1, Math.trunc(Number(args.minutes ?? 30))))
        const isPublic = args.public === true
        try {
          if (isPublic) requireCloudflared(this.options.cloudflaredPath)
          const shared = await shareProjectGame(dir, minutes, isPublic ? 'public' : 'lan', {
            cloudflaredPath: this.options.cloudflaredPath,
            signal: controller.signal,
          })
          return formatToolResult({ project: dir, ...shared })
        } catch (error) {
          if (error instanceof StudioError && error.code === 'NO_TUNNEL') {
            throw new StudioError(`${error.message} ${NO_TUNNEL_AGENT_HINT}`, 'NO_TUNNEL')
          }
          throw error
        }
      }

      case 'game_studio_publish': {
        const isWall = args.wall === true
        const isRemove = args.remove === true
        let projects: string[] | undefined
        if (isWall && typeof args.games === 'string' && args.games.trim() !== '') {
          let parsed: unknown
          try { parsed = JSON.parse(args.games) } catch { throw new StudioError('games must be a JSON array of folder paths', 'BAD_GAMES') }
          if (!Array.isArray(parsed) || !parsed.every(item => typeof item === 'string')) {
            throw new StudioError('games must be a JSON array of folder paths', 'BAD_GAMES')
          }
          projects = parsed
        }
        const dir = isWall
          ? (typeof args.path === 'string' && args.path.trim() !== '' ? resolveInside(cwd, args.path) : undefined)
          : resolveInside(cwd, String(args.path ?? ''))
        try {
          const published = await publishProjectToPages({
            cwd,
            ...(dir ? { dir } : {}),
            wall: isWall,
            ...(projects ? { projects } : {}),
            remove: isRemove,
            ghPath: this.options.ghPath,
            githubRepo: this.options.githubRepo,
            pagesTimeoutMs: this.options.pagesTimeoutMs,
            signal: controller.signal,
          })
          return formatToolResult(published)
        } catch (error) {
          if (error instanceof StudioError && error.code === 'NO_GH') {
            throw new StudioError(`${error.message} ${NO_GH_AGENT_HINT}`, 'NO_GH')
          }
          if (error instanceof StudioError && error.code === 'GH_NOT_LOGGED_IN') {
            throw new StudioError(`${error.message} ${GH_AUTH_AGENT_HINT}`, 'GH_NOT_LOGGED_IN')
          }
          throw error
        }
      }

      case 'game_studio_submit_romdeck': {
        const dir = resolveInside(cwd, String(args.path ?? ''))
        const endpoint = typeof args.endpoint === 'string' && args.endpoint.trim() ? args.endpoint.trim() : undefined
        if (args.checkStatus === true) {
          const status = await checkRomDeckSubmission(dir, {
            ...(endpoint ? { endpoint } : {}),
            signal: controller.signal,
          })
          return formatToolResult(status)
        }
        const submitted = await submitProjectToRomDeck({
          dir,
          creatorName: String(args.creatorName ?? ''),
          contact: String(args.contact ?? ''),
          ...(typeof args.title === 'string' && args.title.trim() ? { title: args.title.trim() } : {}),
          ...(typeof args.tagline === 'string' && args.tagline.trim() ? { tagline: args.tagline.trim() } : {}),
          ...(typeof args.controls === 'string' && args.controls.trim() ? { controls: args.controls.trim() } : {}),
          ...(args.orientation === 'portrait' || args.orientation === 'landscape' || args.orientation === 'flex'
            ? { orientation: args.orientation }
            : {}),
          ...(args.dims === '2d' || args.dims === '3d' ? { dims: args.dims } : {}),
          ...(args.bundleMode === 'auto' || args.bundleMode === 'html' || args.bundleMode === 'zip'
            ? { bundleMode: args.bundleMode }
            : {}),
          ...(typeof args.gameSlug === 'string' && args.gameSlug.trim() ? { gameSlug: args.gameSlug.trim() } : {}),
          ...(typeof args.releaseNotes === 'string' && args.releaseNotes.trim() ? { releaseNotes: args.releaseNotes.trim() } : {}),
          ...(typeof args.creatorToken === 'string' && args.creatorToken.trim() ? { creatorToken: args.creatorToken.trim() } : {}),
          ...(typeof args.sourceUrl === 'string' && args.sourceUrl.trim() ? { sourceUrl: args.sourceUrl.trim() } : {}),
          ...(typeof args.note === 'string' && args.note.trim() ? { note: args.note.trim() } : {}),
          rightsConfirmed: args.rightsConfirmed === true,
          ...(endpoint ? { endpoint } : {}),
          studioVersion: MCP_SERVER_VERSION,
          signal: controller.signal,
        })
        return formatToolResult(
          submitted,
          [],
          `Submitted to RomDeck (#${submitted.id}, ${submitted.status}, ${submitted.bundleKind}):\n`
          + `${submitted.previewUrl ? `- Sandbox preview: ${submitted.previewUrl}\n` : ''}`
          + `- Status page: ${submitted.statusUrl}`,
        )
      }

      default:
        throw new StudioError(`Unknown tool "${name}". Available: ${MCP_GAME_STUDIO_TOOLS.map(t => t.name).join(', ')}`, 'UNKNOWN_TOOL')
    }
  }

  async dispatch(message: unknown): Promise<Record<string, unknown> | null> {
    if (
      !message
      || typeof message !== 'object'
      || Array.isArray(message)
      || (message as Record<string, unknown>).jsonrpc !== '2.0'
      || typeof (message as Record<string, unknown>).method !== 'string'
    ) {
      return jsonRpcError(null, -32600, 'Expected a JSON-RPC 2.0 request or notification.')
    }

    const msg = message as {
      jsonrpc: '2.0'
      id?: string | number | null
      method: string
      params?: Record<string, unknown>
    }
    const hasId = Object.prototype.hasOwnProperty.call(msg, 'id')
    if (hasId && msg.id !== null && typeof msg.id !== 'string' && typeof msg.id !== 'number') {
      return jsonRpcError(null, -32600, 'Invalid JSON-RPC request id.')
    }
    const id = (msg.id ?? null) as string | number | null
    const reply = (result: unknown) => ({ jsonrpc: '2.0' as const, id, result })

    try {
      if (!hasId) return null

      switch (msg.method) {
        case 'initialize': {
          const requestedProtocol = typeof msg.params?.protocolVersion === 'string'
            ? msg.params.protocolVersion
            : '2025-06-18'
          return reply({
            protocolVersion: requestedProtocol,
            capabilities: {
              tools: { listChanged: true },
              resources: {},
            },
            serverInfo: {
              name: MCP_SERVER_NAME,
              version: MCP_SERVER_VERSION,
            },
            instructions:
              'DSH Game Studio MCP server: create 2D Canvas and 3D Three.js WebGL games, run headless Chrome playtests '
              + '(with Web, WeChat Mini Game, and TapTap H5 capsule/safe-area simulation), open the interactive Game Simulator '
              + 'in Antigravity\'s side pane (`game_studio_preview`), generate transparent AI sprites via OpenAI or Codex CLI, '
              + 'export single-file HTML or < 4 MB WeChat Mini Game packages (`wx-minigame/`), upload WeChat experience builds, '
              + 'prepare platform ZIPs and creator kits with game_studio_distribute, and publish permanent links to GitHub Pages. Always pass `workspaceDir` when calling tools from a plugin host.',
          })
        }

        case 'ping':
          return reply({})

        case 'tools/list':
          return reply({ tools: MCP_GAME_STUDIO_TOOLS })

        case 'resources/list':
          return reply({
            resources: [
              {
                uri: SIMULATOR_APP_URI,
                name: 'Game Simulator',
                description: 'Interactive TapTap / WeChat / Web device simulator with live safe-area, capsule collision, and iOS dual-event touch diagnostics.',
                mimeType: SIMULATOR_APP_MIME,
              },
            ],
          })

        case 'resources/read': {
          const uri = typeof msg.params?.uri === 'string' ? msg.params.uri.trim() : ''
          if (uri !== SIMULATOR_APP_URI) {
            return jsonRpcError(id, -32002, `Resource not found: ${uri}`)
          }
          const resource = await renderSimulatorMcpAppResource()
          return reply({ contents: [resource] })
        }

        case 'prompts/list':
          return reply({ prompts: [] })

        case 'tools/call': {
          const toolName = typeof msg.params?.name === 'string' ? msg.params.name.trim() : ''
          if (!toolName) {
            return jsonRpcError(id, -32602, 'Missing `params.name` in `tools/call`.')
          }
          const rawArgs = msg.params?.arguments
          const toolArgs = rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)
            ? (rawArgs as Record<string, unknown>)
            : {}
          const out = await this.executeTool(toolName, toolArgs)
          return reply(out)
        }

        case 'game_studio_submit_romdeck': {
        const dir = resolveInside(cwd, String(args.path ?? ''))
        const endpoint = typeof args.endpoint === 'string' && args.endpoint.trim() ? args.endpoint.trim() : undefined
        if (args.checkStatus === true) {
          const status = await checkRomDeckSubmission(dir, {
            ...(endpoint ? { endpoint } : {}),
            signal: controller.signal,
          })
          return formatToolResult(status)
        }
        const submitted = await submitProjectToRomDeck({
          dir,
          creatorName: String(args.creatorName ?? ''),
          contact: String(args.contact ?? ''),
          ...(typeof args.title === 'string' && args.title.trim() ? { title: args.title.trim() } : {}),
          ...(typeof args.tagline === 'string' && args.tagline.trim() ? { tagline: args.tagline.trim() } : {}),
          ...(typeof args.controls === 'string' && args.controls.trim() ? { controls: args.controls.trim() } : {}),
          ...(args.orientation === 'portrait' || args.orientation === 'landscape' || args.orientation === 'flex'
            ? { orientation: args.orientation }
            : {}),
          ...(args.dims === '2d' || args.dims === '3d' ? { dims: args.dims } : {}),
          ...(args.bundleMode === 'auto' || args.bundleMode === 'html' || args.bundleMode === 'zip'
            ? { bundleMode: args.bundleMode }
            : {}),
          ...(typeof args.gameSlug === 'string' && args.gameSlug.trim() ? { gameSlug: args.gameSlug.trim() } : {}),
          ...(typeof args.releaseNotes === 'string' && args.releaseNotes.trim() ? { releaseNotes: args.releaseNotes.trim() } : {}),
          ...(typeof args.creatorToken === 'string' && args.creatorToken.trim() ? { creatorToken: args.creatorToken.trim() } : {}),
          ...(typeof args.sourceUrl === 'string' && args.sourceUrl.trim() ? { sourceUrl: args.sourceUrl.trim() } : {}),
          ...(typeof args.note === 'string' && args.note.trim() ? { note: args.note.trim() } : {}),
          rightsConfirmed: args.rightsConfirmed === true,
          ...(endpoint ? { endpoint } : {}),
          studioVersion: MCP_SERVER_VERSION,
          signal: controller.signal,
        })
        return formatToolResult(
          submitted,
          [],
          `Submitted to RomDeck (#${submitted.id}, ${submitted.status}, ${submitted.bundleKind}):\n`
          + `${submitted.previewUrl ? `- Sandbox preview: ${submitted.previewUrl}\n` : ''}`
          + `- Status page: ${submitted.statusUrl}`,
        )
      }

      default:
          return jsonRpcError(id, -32601, `Method not found: ${msg.method}`)
      }
    } catch (err) {
      if (!hasId) return null
      const messageText = err instanceof Error ? err.message : String(err)
      const code = (err as { code?: string })?.code
      if (msg.method === 'tools/call') {
        return reply({
          content: [{ type: 'text', text: messageText }],
          isError: true,
          ...(code ? { structuredContent: { error: messageText, code } } : {}),
        })
      }
      return jsonRpcError(id, -32000, messageText)
    }
  }

  async close(): Promise<void> {
    stopAllShares()
    stopSimulatorServer()
  }
}

async function writeLine(payload: Record<string, unknown> | null): Promise<void> {
  if (!payload) return
  if (!process.stdout.write(`${JSON.stringify(payload)}\n`)) {
    await once(process.stdout, 'drain')
  }
}

export async function runStdioMcpServer(options: GameStudioMcpServerOptions = {}): Promise<void> {
  const server = new GameStudioMcpServer(options)
  const shutdown = () => {
    process.stdin.destroy()
  }
  process.once('SIGTERM', shutdown)
  process.once('SIGINT', shutdown)

  const decoder = new StringDecoder('utf8')
  let buffer = ''
  let queue = Promise.resolve()

  try {
    for await (const chunk of process.stdin) {
      buffer += decoder.write(chunk as Buffer)
      let newlineIdx: number
      while ((newlineIdx = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, newlineIdx)
        buffer = buffer.slice(newlineIdx + 1)
        if (Buffer.byteLength(line) > MAX_MESSAGE_BYTES) {
          throw new Error('MCP stdio input line exceeds the 32 MiB size limit.')
        }
        if (!line.trim()) continue
        let parsed: unknown
        try {
          parsed = JSON.parse(line)
        } catch {
          await writeLine(jsonRpcError(null, -32700, 'Invalid JSON on MCP stdio stream.'))
          continue
        }
        queue = queue.then(async () => {
          const response = await server.dispatch(parsed)
          await writeLine(response)
        })
        await queue
      }
      if (Buffer.byteLength(buffer) > MAX_MESSAGE_BYTES) {
        throw new Error('MCP stdio input buffer exceeds the 32 MiB size limit.')
      }
    }
    buffer += decoder.end()
    if (buffer.trim()) {
      await writeLine(jsonRpcError(null, -32700, 'MCP stdio messages must end with a newline.'))
    }
  } finally {
    process.off('SIGTERM', shutdown)
    process.off('SIGINT', shutdown)
    await server.close()
  }
}

function sameFile(a: string, b: string): boolean {
  try { return realpathSync(a) === realpathSync(b) }
  catch { return resolve(a) === resolve(b) }
}

const isMain = Boolean(
  process.argv[1] && sameFile(process.argv[1], fileURLToPath(import.meta.url)),
)

if (isMain) {
  const cliArgs = process.argv.slice(2)
  if (cliArgs.includes('--doctor')) {
    const server = new GameStudioMcpServer()
    server
      .doctor()
      .then(status => {
        process.stdout.write(`${JSON.stringify({ ok: true, status }, null, 2)}\n`)
        return server.close()
      })
      .catch(err => {
        process.stderr.write(`dsh-game-studio doctor failed: ${err instanceof Error ? err.message : String(err)}\n`)
        process.exitCode = 1
        return server.close()
      })
  } else {
    runStdioMcpServer().catch(err => {
      process.stderr.write(`dsh-game-studio mcp-server error: ${err instanceof Error ? err.message : String(err)}\n`)
      process.exitCode = 1
    })
  }
}
