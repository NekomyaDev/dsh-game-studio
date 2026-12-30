# 小游戏平台分发

在 DSH 侧栏打开游戏，点击 **平台分发**，选平台后点 **本地打包**。其他客户端可调用 `game_studio_distribute`。打包无需平台账号。每次构建从当前源码生成独立的 `export/<build>/`，内含 ZIP、`build.json`，以及展开预览或创作材料。已有的 `dist/` 和 `wx-minigame/` 保持不变。

打包后可复制 ZIP 路径，展开 **SHA-256** 查看校验值。创作平台还可点击 **查看创意** 和 **复制创意**，内容来自本次生成的 `Creator/Prompt.txt`。如需上传，在对话里指定平台和构建编号，核对账号、文件和操作后再确认。

## 对比历史包与复检

在 **小游戏发布台** 选择渠道后，可对比两次打包的版本、体积和 SHA-256。每个渠道最多显示 20 条记录。扫描到达数量或读取预算后会标记截断。刷新记录只读本机文件。有本机凭据时优先用凭据校验 ZIP，缺少凭据时只能按本地清单对照。复制来的工程即使清单写着上传成功，也不会被当作本机上传回执。已尝试但没有回执时，先去平台查记录。

微信会在打包和上传前检查入口、代码、玩法参数、贴图路径与大小写、自定义标记和 PNG 数据。选择可信的微信历史包，点 **按当前工程复检**，可用当前源码核对该 ZIP。改变展开目录不会影响复检。修改源码后，打包时通过的记录仍保留，新的复检结果单独显示。发现错包或损坏时请修复并重新打包。其他格式图片、SVG 转 PNG 的视觉效果、手机和桌面微信的实际显示仍需实测。

**游盒 RomDeck** 默认只显示本地投稿回执。主动刷新审核状态才会访问官方服务。更新已收录游戏时，用 `game_studio_submit_romdeck` 指定原 `gameSlug` 与创作者凭据。已有待审版本时，只有创作者明确同意替换后才传 `replacePending: true`。审核通过后，还需从原公开地址打开游戏、确认内容和缓存。请勿把创作者凭据或含查询密钥的链接放入项目或截图。

## 选平台

| 目标 | 本地文件 | 确认上传后的操作 |
| --- | --- | --- |
| [抖音小站](https://creator.douyin.com/doubridge/portal/guide) · `douyin` | H5 源包，可先在浏览器试玩 | `douyin-interact-bridge-cli` 从官方模板取得 SDK，在临时副本里适配 Feed 单击、详情拖动、切页和安全区，检查通过才创建草稿。平台工具可能自动送检首屏。 |
| [小红书小工具](https://miniapp-sandbox.xiaohongshu.com/minitool/guide/docs/h5-zip) · `xiaohongshu` | 根目录 `index.html` 和本地经典脚本。ZIP 限 10 MiB、展开 30 MiB、最多 2,000 项 | `redminitool` 预检后上传，返回 `fileId`。遇到 `CAPABILITY_DISABLED`，可在[创作服务平台](https://creator.xiaohongshu.com/)手动上传。 |
| [微信小游戏](https://developers.weixin.qq.com/minigame/dev/devtools/download.html) · `wxgame` | 全新小游戏工程，主包预算 4 MiB。可用游客 AppID 预览 | 在微信开发者工具登录并启用服务端口，配置真实 `appid` 和 `version` 后用官方 `cli` 上传开发版。已有 `wx-minigame/` 中手改的配置保留在原目录，需要沿用时请用原有的微信导出和上传工具。 |
| [B 站 Toy](https://github.com/bilibili/toy) · `btoy` | 根目录 `index.html`，入口限 1 MB，ZIP 限 50 MB | `toy` 创建 GAME 类型的链接预览。正式送审在平台完成。 |
| [TapTap H5](https://developer.taptap.cn/v3/cli/command-reference/) · `taptap` | 唯一顶层目录 `game/`，入口 `game/index.html` | `taptap-cli` 使用数字 `appid`、`devId` 和游戏横竖屏设置，预检后创建 H5 开发版本。 |

平台 CLI 从宿主的 PATH 查找。也可在启动宿主前设置 `GAME_STUDIO_<大写目标>_CLI` 为可执行文件绝对路径，例如 `GAME_STUDIO_WXGAME_CLI`。请将工具安装在游戏和工作区以外，使用对应工具管理登录状态。检测到可执行文件不表示账号已获授权。

## 创作平台

`Creator/Handoff.json` 记录官方入口、创意、试玩图和素材相对路径。`Creator/Prompt.txt` 会使用项目标题和已知玩法参数。自定义游戏可在 `game.json` 的 `rules` 中填写面向玩家的 `goal`、`controls`、`mechanics`。若已做过完整试玩，创作包可附上最近一次的 `.studio/cover.jpg`。修改游戏后建议重新试玩，以更新截图。

| 目标 | 用法 |
| --- | --- |
| [YouTube Playables Builder](https://www.youtube.com/playablesbuilder/) · `youtube` | 在 Builder 中使用创意和截图。另有加载[官方 SDK](https://developers.google.com/youtube/gaming/playables/reference/getting_started) 的网页 ZIP，可在开发者后台测试首帧、暂停恢复和声音偏好。 |
| [Google Playground](https://playground.google/create) · `playground` | 解压后粘贴创意，按需导入试玩图或已绑定的 PNG、JPEG。 |
| [Unity Spark](https://spark.unity.com/) · `unity-spark` | 导入 `Creator/Assets/` 内的图片和模型并使用创意。整个交接包限 50 项。 |
| [Roblox Build](https://www.roblox.com/) · `roblox` | 用创意继续生成，在 Studio 导入素材。网页代码不会自动转换为 Luau。 |
| [Meta Horizon](https://developers.meta.com/horizon/) · `meta-horizon` | 在 Horizon 使用创意。把独立 PWA 包解压到专用 HTTPS 子目录，首次成功安装服务工作线程后可离线重开。Quest 以窗口模式运行。 |

YouTube 和 Quest 的 `Creator/` 与部署 ZIP 分开存放。其他三个创作包内含 `Creator/` 和可试玩的网页。Spark 和 Roblox 只收录显式绑定的模型，可在 `game.json` 顶层加入 `"creatorModels": {"ship": "assets/ship.glb"}`，支持 GLB 和自包含 glTF 2.0。创作素材累计限 64 MiB。素材保留原始字节，上传前请检查元数据、授权和项目代码，包括公开运行所需的 `rules`。

## Agent 调用

`game_studio_distribute` 默认列出平台和 CLI 安装状态。插件客户端请同时传入 `workspaceDir`，以下示例省略该字段。先在本地打包。

```json
{"op":"prepare","path":"my-game","target":"taptap","appid":"123","devId":"456"}
```

核对 `target`、`profile`、`file`、`bytes`、`sha256` 和 `build`。要修改内容或账号设置，请重新打包。只有用户明确授权该平台和构建后才能上传，把下面的占位值替换为上一步返回的编号。

```json
{"op":"upload","path":"my-game","target":"taptap","build":"<build>","confirm":true}
```

上传时只读取核验过的 ZIP。编辑展开目录不会改变上传内容。开发版上传回执为 `uploaded`，Toy 为 `preview`。每个构建只允许一次上传尝试。超时或缺少回执时先核对平台记录，避免重复提交。本机核验记录位于 `~/.dsh-game-studio/distribution/`。

查询微信本地记录时使用以下参数。将 `target` 换成其他渠道可查对应记录，`romdeck` 只支持查询本地回执。

```json
{"op":"history","path":"my-game","target":"wxgame"}
```

复检指定 ZIP 时传入打包返回的编号。省略 `build` 时只检查普通微信导出目录 `wx-minigame/`，不会重新导出。

```json
{"op":"check","path":"my-game","target":"wxgame","build":"<build>"}
```

如果要保存**已有 Roblox Place 的未发布版本**，将本人指定的 `.rbxl` 或 `.rbxlx` 放到游戏根目录，单独打包。

```json
{"op":"prepare","path":"my-game","target":"roblox","place":"Level.rbxlx","appid":"123456"}
```

此包只包含选中的 Place。上传前核对 Place ID 和文件名，在宿主环境中设置 `GAME_STUDIO_ROBLOX_API_KEY`，使用仅对目标体验有写权限的密钥。明确授权后，`upload` 通过 [Open Cloud](https://create.roblox.com/docs/cloud/guides/usage-place-publishing) 保存 `published=false` 的版本，核对版本号和未发布状态后返回 `saved`。普通 Roblox 创作包仅支持手动导入。

## 验收边界

先在本地用 `game_studio_playtest` 检查游戏，微信和 TapTap 可分别指定 `platform` 为 `wechat` 和 `taptap`。打包检查覆盖文件结构和大小，SDK 适配以工坊模板的 Pointer Events 和 requestAnimationFrame 为基础。自定义触摸事件、独立计时器、音频、存档及 WebGL 兼容性仍需在平台测试环境和目标设备上验证。上传成功后，平台审核、发布和内容关联由创作者完成。
