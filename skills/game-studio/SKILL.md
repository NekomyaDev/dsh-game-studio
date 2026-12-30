---
name: game-studio
description: Build playable 2D Canvas and 3D Three.js WebGL games with @zseven-w/dsh-game-studio, verify with headless Chrome playtests (Web, WeChat Mini Game, and TapTap H5 capsule/safe-area simulation), open the interactive Game Simulator across DSH, Antigravity, Codex Desktop, and Claude Desktop (`game_studio_preview`), generate transparent AI art, export < 4 MB WeChat Mini Game packages (`wx-minigame/`) with CLI upload, prepare platform ZIPs and creator kits (`game_studio_distribute`), and publish to GitHub Pages.
---

# DSH Game Studio (`@zseven-w/dsh-game-studio`)

Use this skill whenever creating, iterating on, playtesting, skinning, exporting, or publishing a 2D or 3D browser game or **WeChat Mini Game (微信小游戏)**.

> **Workspace Path Rule (Codex / Claude Plugin Hosts)**: Always pass `workspaceDir` (set to your active project working directory) on every `game_studio_*` tool call so relative `path` resolves inside the user's workspace rather than the plugin cache.

## Core Workflow

1. **Create from a clean template (`game_studio_create`)**:
   - `"collector"` (default): 2D Canvas game (`720×1280` portrait or `1280×720` landscape).
   - `"voxel"`: 3D Three.js WebGL game with instanced blocks, procedural models (`MODELS`), shadows, and synthesized WebAudio.
   - Rename or define `slots` in `game.json` after the game's actual characters/props. If targeting **WeChat Mini Game**, give the game a pure simplified Chinese `title`.

2. **Edit single-source `game.js` & `game.json`, then build (`game_studio_build`)**:
   - Read `game.json` and `game.js` before editing.
   - Keep `window.__gameState()` (and `window.__autoplay(state)` for puzzle/card/match/management games not steered by arrow keys) so headless playtests exercise the real gameplay loop.
   - Check syntax (`node --check game.js`) and call `game_studio_build` with a concise version `note`.

3. **Verify visually in headless Chrome (`game_studio_playtest`) & Interactive Device Simulator (`game_studio_preview`)**:
   - Call `game_studio_playtest` (`rules: '{"duration": 4}'` for quick end-screen verification) instead of writing custom Playwright scripts.
   - Inspect the returned screenshots (`title`, `mid`, `end`, `characters`), FPS, and zero-error / zero-network-request checks.
   - When targeting **WeChat Mini Game**, pass `platform: "wechat"`: this injects `window.wx`, enforces the single-WebGL check, and draws WeChat's top-right `••• | ◎` capsule at `(291, 51)–(378, 83)` on screenshots so any top-right UI collision is immediately visible.
   - When targeting **TapTap H5**, pass `platform: "taptap"`: this simulates iPhone 15 Pro (`393×852`) Dynamic Island + TapTap's capsule at `(294, 88)–(381, 115)`, injects `window.tap.*` and `window.__taptapSafeArea`, measures HUD `topY` gap (`< 4pt` triggers a collision warning), and runs an automated iOS WKWebView dual-event (`pointerdown` + `touchstart` → `touchmove` → `touchend`) touch check.
   - Call `game_studio_preview` (`preset: "taptap-ios" | "taptap-android" | "wechat-ios" | "web"`) to open the interactive **Game Simulator** across every harness: natively in Antigravity's side pane (`ui://dsh-game-studio/simulator.html`), in Codex Desktop via `'openai/ui'` thread entrypoint + built-in browser handoff (`open_in_codex` / `@Browser`), in Claude Desktop via automatic zero-loopback `srcdoc` streaming, and via a local browser URL for Claude Code / Grok CLI — complete with auto-fit scaling, safe-area alignment guides, live FPS/gap/error telemetry, mock rewarded-ad trigger, and storage reset.

4. **Optional AI Art Skinning (`game_studio_generate_asset` → `game_studio_apply_asset`)**:
   - Generate candidate transparent sprites or backgrounds via `openai` (`OPENAI_API_KEY`) or `codex` (local Codex CLI).
   - Every sprite is automatically alpha-checked, cropped, and centered. Apply the chosen `#number` with `game_studio_apply_asset` (revertible via `game_studio_revert_asset`).

5. **WeChat Mini Game Dual-Target Architecture (`game_studio_export_wechat` & `game_studio_upload_wechat`)**:
   - **Single Canvas Only**: Real iOS/Android WeChat (`JSC`/`V8`) has **no HTML DOM renderer** (`<div>`/`<button>` overlays will not appear on phones) and **only 1 active WebGL context**. Draw all HUD/menus/modals either on 2D Canvas or on an offscreen 2D Canvas uploaded to a Three.js `CanvasTexture` ortho plane on the main `#game` WebGL canvas.
   - **Capsule Safe Area**: Read `(window.GAME.safeArea && window.GAME.safeArea.topHudY) || 88` so top-right buttons/timers stay below WeChat's native capsule.
   - **Zero-Interstitial IAA**: Never add forced pop-up or bottom banner ads. Bind voluntary reward buttons (revive, extra shuffle, 2× settlement coins) to `window.GAME.watchRewardedAd(slot, onReward)` — before 100 UV (`adUnitIds.default === ""`), it automatically grants free `"首发限免"` rewards with zero broken-ad errors.
   - **4.00 MB Main-Package Budget**: `game_studio_export_wechat` audits uploadable bytes against `4,194,304 B`, rasterizes `.svg` slots to `.png`, and writes `wx-minigame/WECHAT_SUBMISSION_DRAFT.md` (with the 5 mandatory MP qualification system descriptions and the official CADPA `8+` native splash screenshot rule).
   - **Experience QR Upload**: Once the user provides a real `wx...` AppID, call `game_studio_upload_wechat` (`version: "1.0.0"`, player-facing Chinese `desc`) to push directly to `mp.weixin.qq.com`.

6. **Live Preview, RomDeck One-Click Upload & Permanent Publishing (`game_studio_share` / `game_studio_submit_romdeck` / `game_studio_publish`)**:
   - Call `game_studio_share` to open a local LAN HTTP URL (or `public: true` via `cloudflared`) for immediate phone/browser testing.
   - Call `game_studio_submit_romdeck` (`creatorName`, `contact`, `rightsConfirmed: true`) to upload single-file HTML (`dist/index.html`, <= 8 MB) or multi-file static ZIP bundles (`dist/` containing `.glb`/`.gltf`/audio/textures, <= 25 MB; auto-detected by `bundleMode: "auto"`) plus optional `.studio/cover.jpg` straight to **RomDeck (`https://romdeck.com`)** with zero login. To push an authenticated update for an already-listed game, pass `gameSlug`, `creatorToken` (or `ROMDECK_CREATOR_TOKEN`), and `releaseNotes`. Pass `checkStatus: true` to poll review status.
   - Call `game_studio_publish` (requires signed-in `gh` CLI) when the user asks for a permanent GitHub Pages URL, or `game_studio_export_wall` for an offline multi-game arcade page.

## Platform distribution (`game_studio_distribute`)

- Use `op: "list"` for targets and local CLI detection. Use `op: "prepare"` with `path` and `target` for local files only. Run a fresh playtest first if the creator needs an up-to-date preview. Give the user the ZIP and any separate `creatorDir`.
- The mini game targets are `douyin` (H5 source, converted on upload to a new draft, possible automatic first-screen review), `xiaohongshu` (offline ZIP, Creator Center fallback), `wxgame` (new project, `appid` and `version` for developer upload), `btoy` (link-only preview), and `taptap` (H5 developer build, `appid` and `devId`). Use the original WeChat tools for an existing customized `wx-minigame/` folder.
- Use `youtube`, `playground`, `unity-spark`, `roblox` and `meta-horizon` for manual handoff. Show `Creator/Prompt.txt` and `Creator/Handoff.json`. For YouTube and Quest the deployable ZIP excludes Creator. Spark and Roblox may include self-contained GLB/glTF files explicitly mapped in `game.json` under `creatorModels`. The separate Roblox Place flow requires an existing user-selected `place` filename and `appid`. It can only save an unpublished revision. Never send credentials as arguments.
- Before any upload, show the target, exact action, profile, build ID, SHA-256 and size. Obtain the user's explicit approval for that specific build, including the Place file and ID when applicable. Only then use `op: "upload"` with `path`, `target`, `build` and `confirm: true`. A request to export alone authorizes local preparation. Report the returned state precisely. For missing or ambiguous receipts check the portal with the user before any new attempt.
