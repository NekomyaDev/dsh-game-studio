// Shared with the browser sidebar. Keep this catalog free of Node imports.
export const DISTRIBUTION_TARGETS = [
  {
    id: 'douyin', name: 'Douyin', zh: '抖音小站', kind: 'game', upload: 'developer-cli',
    url: 'https://creator.douyin.com/doubridge', cli: 'douyin-interact-bridge-cli',
    next: 'Preview the H5 source. The CLI converts and checks it before creating a new draft and may request first-screen review.',
    nextZh: '先试玩 H5 源包。上传时由官方工具转换、检查并创建新草稿，可能自动送检首屏。',
  },
  {
    id: 'xiaohongshu', name: 'RedNote MiniTool', zh: '小红书小工具', kind: 'game', upload: 'developer-cli',
    url: 'https://creator.xiaohongshu.com/', cli: 'redminitool',
    next: 'Preflight and upload the offline ZIP to obtain a file ID. If CLI upload is unavailable, use Creator Center.',
    nextZh: '预检并上传离线包，获取文件 ID。如 CLI 未开放上传权限，请在创作服务平台手动上传。',
  },
  {
    id: 'wxgame', name: 'WeChat Mini Game', zh: '微信小游戏', kind: 'game', upload: 'developer-cli',
    url: 'https://mp.weixin.qq.com/', cli: 'wechat-devtools-cli',
    next: 'Import the game folder in WeChat DevTools. Uploading a development build requires a real AppID and version.',
    nextZh: '将 game 目录导入微信开发者工具。上传开发版需要真实 AppID 和版本号。',
  },
  {
    id: 'btoy', name: 'Bilibili Toy', zh: 'B 站 Toy', kind: 'game', upload: 'developer-cli',
    url: 'https://www.bilibili.com/toy/publish', cli: 'toy',
    next: 'Create a link-only GAME preview. Submit for review separately in Toy.',
    nextZh: '创建仅凭链接访问的游戏预览。送审需另行在 Toy 平台操作。',
  },
  {
    id: 'taptap', name: 'TapTap H5', zh: 'TapTap 小游戏', kind: 'game', upload: 'developer-cli',
    url: 'https://developer.taptap.cn/', cli: 'taptap-cli',
    next: 'Check touch input and safe areas. A development upload requires the H5 App ID and Dev ID.',
    nextZh: '先检查触控和安全区。预检并上传 H5 开发版需要数字 App ID 和 Dev ID。',
  },
  {
    id: 'youtube', name: 'YouTube Playables Builder', zh: 'YouTube Playables Builder', kind: 'creator', upload: 'manual',
    url: 'https://www.youtube.com/playablesbuilder/',
    next: 'Use the prompt in Builder. Test the separate SDK ZIP in the Playables developer portal.',
    nextZh: '在 Builder 中粘贴创意。独立 SDK 网页包可在 Playables 开发者后台测试。',
  },
  {
    id: 'playground', name: 'Google Playground', zh: 'Google Playground', kind: 'creator', upload: 'manual',
    url: 'https://playground.google/create',
    next: 'Paste the prompt into Playground and add selected images or a playtest screenshot.',
    nextZh: '在 Playground 中粘贴创意，可添加选定图片或试玩截图。',
  },
  {
    id: 'unity-spark', name: 'Unity Spark', zh: 'Unity Spark', kind: 'creator', upload: 'manual',
    url: 'https://spark.unity.com/',
    next: 'Import the selected images and models from Creator/Assets in Spark and paste the prompt.',
    nextZh: '在 Spark 导入 Creator/Assets 中的图片和模型，粘贴创意后继续编辑。',
  },
  {
    id: 'roblox', name: 'Roblox Build', zh: 'Roblox Build', kind: 'creator', upload: 'manual',
    url: 'https://www.roblox.com/',
    next: 'Use the prompt in Build and the assets in Studio. Saving an existing Place requires a separate Place build.',
    nextZh: '在 Build 中粘贴创意，在 Studio 导入素材。保存已有 Place 需单独指定工程文件打包。',
  },
  {
    id: 'meta-horizon', name: 'Meta Horizon', zh: 'Meta Horizon', kind: 'creator', upload: 'manual',
    url: 'https://developers.meta.com/horizon/',
    next: 'Use the prompt in Horizon. Deploy the windowed Quest PWA to its own HTTPS directory.',
    nextZh: '在 Horizon 中使用创意，将 Quest 窗口版 PWA 部署到独立的 HTTPS 目录。',
  },
] as const

export type DistributionTarget = typeof DISTRIBUTION_TARGETS[number]
export type TargetId = DistributionTarget['id']
