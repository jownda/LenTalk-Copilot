// ---------------------------------------------------------------------------
// 推荐平台(参考 Infinite Canvas 的 API 设置推荐列表,集中维护预填的多媒体协议)
// 点「添加」→ 预填名称 / Base URL / 模型,保存后即可使用
// ---------------------------------------------------------------------------

import { RUNNINGHUB_INVITE_CN, RUNNINGHUB_INVITE_GLOBAL } from "./runningHubInviteLinks";

export interface RecommendedApi {
  id: string;
  name: string;
  baseUrl: string;
  registerUrl: string;
  pricingUrl?: string;
  summary: string;
  advantages: string[];
  models: string[];
  videoModels?: string[];
  /**
   * `videoModels` 的修订号 —— **每次增删 `videoModels` 都必须 +1**。
   *
   * 平台一旦被添加, 它的模型列表就与预设**脱钩**了(`SettingsDialog` 的
   * `applyRecommendedApi` 优先用 `existing.videoModels`, 刻意不覆盖用户手改过的
   * 列表)。代价是: 之后往预设里新增的端点, **老用户永远看不到**, 只能删掉平台
   * 重新添加 —— 这正是「RunningHub 补了 Seedance 2.5 却仍不显示」的原因。
   *
   * 有了这个号, 启动时会按差集把新增端点**追加**进已添加的平台(见
   * `resolveNewRecommendedVideoModels` 与 `settingsStore.syncRecommendedVideoModels`)。
   *
   * 未声明此字段的平台不参与同步(说明它的清单不由代码维护)。
   */
  videoModelsRevision?: number;
  /** 音频模型（语音合成 / 音色克隆 / 音乐生成），与图片模型分开。 */
  audioModels?: string[];
  /** `audioModels` 的增量同步版本。 */
  audioModelsRevision?: number;
  chatModels?: string[];
  /**
   * `chatModels` 的增量同步版本 —— **每次增删 `chatModels` 都必须 +1**。
   *
   * 与 `videoModelsRevision` / `audioModelsRevision` 同一套语义: 平台添加后
   * `chatModels` 就与预设脱钩了, 之后预设补进来的对话模型老用户看不到, 只能删平台
   * 重加。灵柯AI 的对话清单一次补了 55 个, 老配置里往往只有 1 个, 靠这个号在启动时
   * 按差集追加上去(见 `settingsStore.syncRecommendedChatModels`)。
   */
  chatModelsRevision?: number;
  /**
   * 价格区间展示（公开平台表范围，参考即可，非实付价）。
   * - 各分项可选；未填的类别不显示对应 pill。
   * - 字符串已含单位（如 "⚡0.01 ~ 0.17 / 张"），UI 直接渲染。
   * - 区间按 min~max 给出：< 0.01 归 1 档；其它类别用价格表 min~max。
   */
  pricingRange?: {
    image?: string;
    video?: string;
    audio?: string;
  };
  /** 图片协议的明确配置；未声明的平台继续使用通用默认值。 */
  imageConfig?: RecommendedImageConfig;
  /** 视频协议的明确配置；用于异步提交、轮询和参考素材适配。 */
  videoConfig?: RecommendedVideoConfig;
  /**
   * 余额查询方式，决定「已连接」卡片上能不能显示余额：
   * - `openai-billing`：One-API / New-API 系中转站，`/v1/dashboard/billing/subscription`；
   * - `runninghub`：RunningHub 的 `/uc/openapi/accountStatus`（RH 币）。
   *
   * **未声明的平台不显示余额** —— 例如 ModelScope 没有额度接口（实测 404），
   * 宁可不显示，也不要猜一个数字出来。
   */
  balanceKind?: 'runninghub' | 'openai-billing';
}

export interface RecommendedImageConfig {
  protocol: 'images' | 'responses' | 'chat';
  /** 参考图字段名: image / input_image 为单图+多图兼容写法; images 为纯数组写法(知鸟 AI 等); reference_images 为对象数组写法(字子动画等)。 */
  referenceImageField: 'image' | 'input_image' | 'images' | 'reference_images';
  referenceImageEncoding: 'auto' | 'data_url' | 'raw_base64' | 'url';
  imageTransport: 'auto' | 'generations_json' | 'edits_multipart' | 'apimart_json';
}

export interface RecommendedVideoConfig {
  submitPath: string;
  queryPath: string;
  referenceEncoding: 'data_url' | 'raw_base64' | 'url';
  transport:
    | 'sub2api-video'
    /** Dramaya(video.dramaya.us): 提交 /v1/videos, 成片签名地址不带 Bearer 下载。 */
    | 'dramaya-video'
    /** likeai520(api.likeai520.cc): 提交 /v1/videos, 素材走 content 数组且只能公网 HTTPS。 */
    | 'likeai-video'
    | 'binghuo-video'
    | 'wgspai-video'
    | 'zhiniao-video'
    | 'zhenjian-task-api'
    /** api666888: 本站 media 信封(`/v1/media/generate` + `/v1/skills/task-status`)。 */
    | 'media-generate'
    /** api666888: 火山方舟格式(`/api/v3/anmiao/contents/generations/tasks`)。 */
    | 'ark-anmiao'
    /** RunningHub: 端点本身即模型(`/openapi/v2/{endpoint}`), 参数表随请求注入。 */
    | 'runninghub-model';
  /**
   * 按模型覆盖 `transport`。
   *
   * api666888 的「暗苗」链路把两种完全不同的协议挂在同一个 Base URL 下: 7 个模型走本站
   * media 信封, 2 个满血版走火山方舟格式。只配平台级 `transport` 会把其中一半发到错的
   * 端点(表现为 404 / 参数非法), 所以这里按模型名逐个指定。
   */
  transportByModel?: Record<string, RecommendedVideoConfig['transport']>;
}

/** 已确认的 OpenAI Images 平台不通过 OPTIONS 猜测协议。 */
export function isKnownOpenAiImagesBaseUrl(value: string): boolean {
  const normalized = value.trim().replace(/\/+$/, '').replace(/\/v1$/i, '').replace(/\/+$/, '').toLowerCase();
  return (
    normalized === 'https://www.fhl.mom' ||
    normalized === 'https://fhl.mom' ||
    normalized === 'https://sub-proxy-us.65535.space' ||
    // 知鸟 AI(TokenGo 网关): /v1/images/generations 为同步 OpenAI Images 协议,
    // 参考图字段是 images 数组, 直接判定为已知 Images 平台可省掉 OPTIONS 探测。
    normalized === 'https://cuai.token6688.com' ||
    normalized === 'https://api.tokengo.love'
  );
}

/**
 * RunningHub 精选视频端点(国际站 / 国内站共用同一份官方目录)。
 *
 * **必须是真实端点 ID** —— RunningHub 里「模型」就是端点, 提交时整串拼在
 * `/openapi/v2/` 之后(`custom:runninghub/kling-v3.0-pro/image-to-video`)。
 * 端点全清单见官方 CLI 的 `catalog/data/capabilities.json`(356 个, 其中视频 198 个),
 * 这里只收主流家族。
 *
 * ⚠️ **目录是静态快照, 会滞后**。CLI 包里那份的 `version` 是 `2026-06-02`, 且
 * `rh model list` 只读本地文件、**没有在线刷新**(源码里不存在目录下载 URL)。
 * 官网 2026-09 的口径是视频 322 / 图像 189 / 音频 47 / 3D 16 个模型, 远多于快照。
 * 因此**目录里查不到某模型 ≠ LenTalk 链路不通** —— 要核最新清单请查官网 API
 * 文档站(runninghub.cn/runninghub-api-doc-cn), Seedance 2.5 就是这样补进来的。
 *
 * **中文名里的「全能视频X」是 RunningHub 的转售代号, 真身在 `name_en` 字段**:
 *   `全能视频S`   → `sora-2`                (OpenAI Sora 2)
 *   `全能视频V3.1` → `google/veo3.1-*`      (Google Veo 3.1)
 *   `全能视频X`   → `xai/grok-imagine`      (xAI Grok Imagine)
 *   `全能视频R`   → `runwayml/gen4-turbo`   (Runway Gen-4 Turbo)
 * 转售用代号是为了规避直接使用厂商商标。LenTalk 的 `label` 一律写**真身名**,
 * 便于与其它平台的同名模型对账、也避免用户看不懂「全能视频S」是什么。
 *
 * 字段名 / 枚举 / 必填默认值由 `@/commands/runningHubProtocol.ts` 随请求注入,
 * 后端 `video_protocols/runninghub.rs` 只按说明装填, 不认识任何具体模型。
 */
const RUNNINGHUB_VIDEO_MODELS: readonly string[] = [
  // Sora 2(转售代号「全能视频S」; 低价渠道版)
  'rhart-video-s/text-to-video',
  'rhart-video-s/image-to-video',
  // Sora 2(官方稳定版)
  'rhart-video-s-official/text-to-video',
  'rhart-video-s-official/image-to-video',
  // Sora 2 Pro(官方稳定版, 画幅走像素串 size)
  'rhart-video-s-official/text-to-video-pro',
  'rhart-video-s-official/image-to-video-pro',
  // Veo 3.1 Pro(转售代号「全能视频V3.1-pro」)
  'rhart-video-v3.1-pro/text-to-video',
  'rhart-video-v3.1-pro/image-to-video',
  // Seedance 2.5(2026-06 后上线, 不在 CLI 目录快照里; 走 Token 计费故端点带 -token)
  'bytedance/seedance-2.5-token/text-to-video',
  'bytedance/seedance-2.5-token/image-to-video',
  'bytedance/seedance-2.5-token/multimodal-video',
  // Seedance 2.0(低价渠道版, 端点路径里带一组 sparkvideo-2.0)
  'rhart-video/sparkvideo-2.0/text-to-video',
  'rhart-video/sparkvideo-2.0/image-to-video',
  'rhart-video/sparkvideo-2.0-mini/text-to-video',
  'rhart-video/sparkvideo-2.0-mini/image-to-video',
  // 可灵 3.0-pro / 3.0-std / 2.6-pro / o3-pro
  'kling-v3.0-pro/text-to-video',
  'kling-v3.0-pro/image-to-video',
  'kling-v3.0-std/text-to-video',
  'kling-v3.0-std/image-to-video',
  'kling-v2.6-pro/text-to-video',
  'kling-v2.6-pro/image-to-video',
  'kling-video-o3-pro/text-to-video',
  'kling-video-o3-pro/image-to-video',
  // Seedance 1.5-pro
  'seedance-v1.5-pro/text-to-video',
  'seedance-v1.5-pro/image-to-video',
  // 海螺 02 / 2.3-fast(注意 02 文生的端点名不带 text-to-video)
  'minimax/hailuo-02/t2v-pro',
  'minimax/hailuo-2.3-fast/image-to-video',
  'minimax/hailuo-h3/text-to-video',
  'minimax/hailuo-h3/image-to-video',
  'minimax/hailuo-h3/multimodal-to-video',
  // Vidu q3-pro
  'vidu/text-to-video-q3-pro',
  'vidu/image-to-video-q3-pro',
  'vidu/reference-to-video-q3',
  'vidu/reference-to-video-q3-drama',
  // 万相 2.7
  'alibaba/wan-2.7/text-to-video',
  'alibaba/wan-2.7/image-to-video',
  'alibaba/wan-3.0/image-to-video',
  'alibaba/wan-3.0-prime/image-to-video',
  'alibaba/wan-3.0/reference-to-video',
  'alibaba/wan-3.0-prime/reference-to-video',
  // 多图参考与数字人口播
  'kling-video-o3-pro/reference-to-video',
  'rhart-video-v3.1-pro-official/reference-to-video',
  'rhart-video-g-official/reference-to-video-v1.5',
  'kling-v2-ai-avatar-pro/image-audio-to-video',
  'kling-v2-ai-avatar-standard/image-audio-to-video',
];

/** RunningHub 标准音频端点, 由 AI 音频节点通过同一套 OpenAPI v2 任务协议提交。 */
const RUNNINGHUB_AUDIO_MODELS: readonly string[] = [
  'indextts2_clone',
  'rhart-audio/text-to-audio/speech-2.8-turbo',
  'rhart-audio/text-to-audio/speech-2.8-hd',
  'bytedance/doubao-seed-tts-2.0',
  'minimax/music-2.6/text-to-music',
  'minimax/music-2.6/text-to-instrumental',
  'rhart-audio/suno-v5.5/single',
  'rhart-audio/suno-v5.5/custom',
];

export const recommendedApis: RecommendedApi[] = [
  {
    id: 'zhiniao',
    name: '知鸟AI',
    baseUrl: 'https://cuai.token6688.com',
    registerUrl: 'https://cuai.token6688.com/signup?ref=C53QQRYBP563YEPD',
    // 官方定价页(2026-10 实测 /pricing → /zh-CN/pricing 200), 卡片上给「价格」直达入口。
    pricingUrl: 'https://cuai.token6688.com/pricing',
    summary: 'TokenGo 网关: 语言/图片/视频/音频统一 OpenAI 兼容入口, 密钥 sk- 开头',
    // TokenGo 是 One-API 系网关, 支持标准额度查询接口(实测未授权时返回 401 而非 404)。
    balanceKind: 'openai-billing',
    advantages: [
      '语言模型统一走 /v1/chat/completions, 换 model 即可切换厂商',
      '视频走 /v1/videos/generations 扁平入参, 轮询 /v1/tasks/{task_id}',
      '图片走 /v1/images/generations, 参考图字段为 images(URL 数组)',
      '本地参考素材自动上传 /v1/files 换取公网 URL 后提交',
      '支持 Seedance 2.5 / Veo / Sora / 可灵 / MiniMax / Wan 等视频模型',
    ],
    models: [
      'gpt-image-2.5-sunburst',
      'gpt-image-2.5-flare',
      'gpt-image-2',
      'gpt-image-2-official',
      'gpt-image-2-c',
      'gpt-image-1.5-all',
      'gemini-3-pro-image',
      'gemini-3.1-flash-image',
      'gemini-3.1-flash-lite-image',
      'doubao-seedream-5-0-pro',
      'doubao-seedream-5-0',
      'doubao-seedream-4-5',
      'qwen-image-3.0',
      'qwen-image-2.0',
      'wan2.7-image',
      'flux-2',
      'flux-kontext',
      'grok-imagine-image-2.0',
      'grok-imagine-image',
      'kling-image-o3',
      'mj_imagine',
      'aliyun-image-superres',
      'face-repaint',
    ],
    videoModels: [
      // Seedance 系列: 官方直连 / 特价按次·按秒 / 电商特价 / 九图特价 / 视频编辑
      'seedance-2-5',
      'seedance-2-5-promo',
      'seedance-2-5-special',
      'seedance-2-0-official',
      'seedance-2-0-promo',
      'seedance-2-0-special',
      'seedance-2-0-ecom-special',
      'seedance-2-0-9tu-special',
      'seedance-video-edit',
      // Google Veo / Omni
      'veo-3.1',
      'veo-3-1-manju-special',
      'veo-4-omni',
      'veo-4-omni-v2v',
      // OpenAI Sora
      'sora-2-official',
      // 可灵 Kling(含数字人 / 对口型)
      'kling-v3',
      'kling-v3-omni-cankao',
      'kling-v3-motion-control',
      'kling-3.0-turbo',
      'kling-avatar',
      'kling-lip-sync',
      // MiniMax / Wan / Vidu / PixVerse / HappyHorse
      'minimax-h3',
      'minimax-hailuo-2-3',
      'wan-3-0',
      'wan-3-0-special',
      'wan2.7-video',
      'viduq3',
      'pixverse-v6',
      'pixverse-c1',
      'happyhorse-1-1',
      // xAI Grok Imagine(视频): 只有带 image 的那个是图片, 其余都是视频
      'grok-imagine-1.5',
      'grok-imagine-1-5-7tu-special',
      'grok-imagine-1.5-special',
      'grok-imagine-video',
      'grok-imagine-video-special',
      // Meta Muse —— 知鸟链路上唯一能出 60 秒的模型(其余最长 30 秒),
      // 代价是参考图最多 4 张、只出 720p。档位登记见 registry.ts 的 muse-video 条目。
      'muse-video',
      // 其它
      'omni-flash-1-1',
      'aliyun-video-superres',
    ],
    // 2026-10-07 按官方文档(119 模型)重排: 补齐 Grok Imagine 视频系 / Veo 4 Omni v2v /
    // Seedance 2.0 特价按次 / PixVerse C1 / Kling 数字人·对口型, 并移除文档中已不存在的
    // wan-2-6 / doubao-seedance-1-5-pro。revision=1 让已添加过知鸟的老配置也能把新视频
    // 模型**增量补进来**(只追加, 不覆盖用户手改)。
    // 2026-11-12 revision=2: 补 Meta `muse-video`(60 秒长镜头)。老配置同样靠 revision
    // 提升自动补上, 不必让用户删了重加知鸟。
    videoModelsRevision: 2,
    chatModels: [
      // OpenAI(GT)
      'gpt-6-astra',
      'gpt-6-sol',
      'gpt-5.6-terra',
      'gpt-5.6-luna',
      'gpt-5.6-sol',
      'gpt-5.5',
      'gpt-5.4',
      'gpt-5.4-mini',
      'gpt-5.4-nano',
      'gpt-5.3-codex',
      'codex-auto-review',
      // Anthropic(CL)
      'claude-opus-5-5',
      'claude-opus-5',
      'claude-opus-4-8',
      'claude-opus-4-7',
      'claude-opus-4-6',
      'claude-sonnet-5',
      'claude-sonnet-4-6',
      'claude-haiku-4-5',
      'claude-fable-5-1',
      'claude-fable-5',
      // Google(GM)
      'gemini-3.8-flash',
      'gemini-3.7-flash',
      'gemini-3.6-flash',
      'gemini-3.5-flash',
      'gemini-3.5-flash-lite',
      'gemini-3.1-pro',
      'gemini-3.1-flash-lite',
      'gemini-3-pro',
      'gemini-3-flash',
      // 国产 / 其它
      'deepseek-v4-pro',
      'deepseek-v4-pro-0813',
      'deepseek-v4-flash',
      'deepseek-v4.1-flash',
      'kimi-k3',
      'glm-5.3',
      'glm-5.3-flash',
      'glm-5.2',
      'qwen3.8-max',
      'qwen3.8-flash',
      'qwen3.7-max',
      'qwen3.7-plus',
      'qwen3.7-flash',
      'qwen3.6-plus',
      'qwen3-max',
      'minimax-m3',
      'doubao-seed-2-0-pro',
      // xAI(GK)
      'grok-4.7',
      'grok-4.6',
      'grok-4.5',
      'grok-4-20-non-reasoning',
    ],
    audioModels: [
      // MiniMax 海螺: 语音合成 / 音色克隆 / 音色设计
      'speech-2.8',
      'voice-clone',
      'voice-design',
      // OpenAI / Google / 豆包 TTS
      'gpt-4o-mini-tts',
      'tts-1-hd',
      'tts-1',
      'doubao-tts-2.0',
      'gemini-3.1-flash-tts',
      'gemini-2.5-pro-tts',
      // Suno 音乐
      'music',
    ],
    // 2026-10-07 按官方文档补 doubao-tts-2.0。whisper-1 虽被文档归为 audio, 但它是
    // **语音转写**(ASR)不是生成 —— 混进音频节点的「文字转语音」下拉只会让用户选中后报错,
    // 故不放进这份「音频生成」预设(isAudioModelName 仍认得它, 拉取时照常归到音频)。
    audioModelsRevision: 1,
    imageConfig: {
      protocol: 'images',
      referenceImageField: 'images',
      referenceImageEncoding: 'url',
      imageTransport: 'generations_json',
    },
    videoConfig: {
      submitPath: '/v1/videos/generations',
      queryPath: '/v1/tasks/{taskId}',
      referenceEncoding: 'url',
      transport: 'zhiniao-video',
    },
    // 价格区间是**积分标价快照**(2026-09-13 抓取)，仅作参考、不是实付价。注意 2026-10-07
    // 起 https://cuai.token6688.com/api/v1/models 只返回 chat 目录, 媒体单价必须带密钥走
    // GET /v1/skills/models/{model}/pricing —— 所以这里是区间兜底, 与模型清单不互相同步。
    // 文档口径的计费方式(2026-10-07)：图片按次 · 音频按次(tts 按字符) · 视频按秒为主
    // (seedance-2-5-special / wan-3-0-special / veo-3.1 / omni-flash-1-1 等为按次一口价),
    // 故视频实付随「单价 × 秒数」浮动，节点下拉里的时长档位即价格档位。
    //   图片 min ⚡0.0056 (aliyun-image-superres) ~ max ⚡0.1687 (gpt-image-2-official)
    //   视频 min ⚡0.0009 (aliyun-video-superres) ~ max ⚡1.36   (kling-3.0-turbo)
    //   音频 min ⚡0      ~ max ⚡2.2 (voice-clone)
    // < 0.01 全部归一为 0.01（min 与 max 都按此规则）。
    pricingRange: {
      image: '⚡0.01 ~ 0.17 / 张',
      video: '⚡0.01 ~ 1.36 / 次',
      audio: '⚡0.01 ~ 2.2 / 次',
    },
  },
  {
    id: 'binghuo',
    name: '炳火 API',
    baseUrl: 'https://api.7tai.cc/v1',
    // 注册走带 aff 参数的推荐链接(2026-10-13) —— 原来填的是 `/console/log`(登录页),
    // 新用户点进去只会看到登录框, 还是要自己找注册入口。aff 换成推荐码, 落地页直接
    // 是注册表单。
    registerUrl: 'https://api.7tai.cc/register?aff=T1TT',
    summary: '统一提供图片、异步视频、LLM 与音频接口的 OpenAI 兼容平台',
    advantages: [
      '图片使用 /v1/images/generations，兼容文生图与参考图生图',
      '视频使用 /v1/video/generations 异步提交与轮询',
      '支持 Seedance、即梦、Wan、MiniMax 等视频模型',
      '支持 Chat Completions 流式输出与长上下文模型',
    ],
    models: [
      'gemini-3-pro-image-preview',
      'gemini-3.1-flash-image-preview',
      'image2k4k',
      'image4k',
      'image2-high',
      'gpt-image-2',
      'by-image1k',
      'by-image2k4k',
      'cf-image4k',
    ],
    videoModels: [
      'bh2.0-fast-480p',
      'bh2.0-fast-720p',
      'bh2.0-480p',
      'bh2.0-720p',
      'bh2.0-1080p',
      'bh2.04K',
      'bh2.0-mini-480p',
      'bh2.0-mini-720p',
      'SD2.0-720P-fast',
      'SD2.0-1080P',
      'sdvip4k',
      'sdvip720p',
      'sdvip1080p',
      'gz-sd480p',
      'gz-sd720p',
      'gz-sd1080p',
      'gz-sd4k',
      'SD2.5-480p',
      'SD2.5-720p',
      'SD2.5-1080p',
      'wan3.0-480p',
      'wan3.0-720p',
      'wan3.0-1080p',
      'tj-wan3-720p',
      'sd2.5-backup',
      'sd2.5-480p-ch1',
      'sd2.5-720p-ch2',
      'gz-sd2.5-480p',
      'gz-sd2.5-720p',
      'gz-sd2.5-1080p',
      'rd2.5-480p',
      'rd2.5-720p',
      'rd2.0-480p',
      'rd2.0-480pfast',
      'rd2.0-720p',
      'rd2.0-1080p',
      'wanneng1.1',
      'doubaofast',
      'minimax-h3-pro-768p',
      'sd2-fast福利',
      'seedance-2.0-480p',
      'SD2.0-720P',
      'sp2.5-720p',
      'sp2.5-720p-15s',
      'sp2.5-720p-30s',
      'tj-sp2.5',
      'sd2.5-720p-ch1',
      'minimax-h3-pro-2k',
      'sd2-福利',
      'B-quannengship2.0',
      'quanneng2.0',
      'sdquan-2-miao',
      'hailuo-h3-2k',
      'quanneng2.0-9tu',
      'video2.0',
      'sd2-vip720p',
      'sd2-vip720p-fast',
      'keling-3',
      'xb-sora2',
      'me-kuaile1.0',
      'sora-2-z',
      'veo-omni-flash',
      'grok-imagine-video-1.5-preview',
      'grok-imagine-video',
    ],
    chatModels: [
      'o3',
      'o4-mini',
      'claude-opus-4-8',
      'claude-sonnet-4-5',
      'claude-haiku-4-5',
      'gemini-2.5-pro',
      'gemini-2.5-flash',
      'deepseek-chat',
      'deepseek-reasoner',
      'minimax-m2',
    ],
    imageConfig: {
      protocol: 'images',
      referenceImageField: 'image',
      referenceImageEncoding: 'url',
      imageTransport: 'generations_json',
    },
    videoConfig: {
      submitPath: '/v1/video/generations',
      queryPath: '/v1/video/generations/{taskId}',
      referenceEncoding: 'url',
      transport: 'binghuo-video',
    },
  },
  {
    id: 'wgspai',
    name: 'WGSPAI',
    baseUrl: 'https://api.wgspai.cn',
    registerUrl: 'https://api.wgspai.cn',
    pricingUrl: 'https://api.wgspai.cn/pricing',
    summary: '同一 Base 下三种协议：对话/图片同步接口 + Videos 族 + Task 族异步任务',
    advantages: [
      '对话走 /v1/chat/completions（GPT / Claude / Gemini / DeepSeek / Qwen / GLM）',
      '图片走 /v1/images/generations，n 即张数；单价 0.1 元/张',
      'Videos 族 POST /v1/videos 提交、GET /v1/videos/{id} 轮询（Seedance 2.5、Seedance v2 720p、MiniMax H3）',
      'Task 族 POST /v1/task/create 提交、GET /v1/task/{id} 轮询（sd-2 / sora2-pro / veo31 / ltx2.3 等）',
      '参考素材上限按模型区分：Seedance 2.5 图 30 张、Seedance v2 系 9 图 / 3 音频 / 3 视频、MiniMax H3 仅图 9 张',
      '本地素材自动上传官方背景机图床换取公网 URL，无需手动转存',
      '提示词里的 @图N / @音频N 引用会自动翻成该模型认的写法（@图片N 或 [imageN] / [audio_1]）',
    ],
    models: [
      // 2026-10-18 按 GET /v1/models 与 GET /api/pricing 实测：图片只有这三款，均为 0.1 元/张。
      'gpt-image-2-2k',
      'gpt-image-2.5',
      'nano-banana-2',
    ],
    videoModels: [
      // ── Videos 族（seedance2.5 / seedance-v2-720p / minimax-h3 三份专档）──
      'seedance2.5',
      'seedance-v2-720p',
      'seedance-v2-720p-video',
      'Minimax-h3',
      // ── Task 族（总览文档「异步 · 视频类任务」一节）──
      'seedance-v2-1080p',
      'sd-2',
      'sd-2-vip',
      'LongXia-O-sora2-pro-8s-9x16',
      'LongXia-O-sora2-pro-12s-16x9',
      'LongXia-A-veo31-8s-16x9-1080p',
      'ltx2.3',
      'VEO-3.1',
      'flashvsr-restore',
      'voice-clone',
      // ── 站点实际提供但四份文档未列出的型号，保持可用 ──
      'seedance-v2.5-1080p',
      'hf-seedance-2.5-1080p',
      'grok-imagine-video-6s',
    ],
    videoConfig: {
      submitPath: '/v1/videos',
      queryPath: '/v1/videos/{taskId}',
      referenceEncoding: 'url',
      transport: 'wgspai-video',
    },
    /**
     * 2026-10-18 新增：GPT / DeepSeek / Qwen / GLM 几家语言模型（GET /v1/models 实测）。
     * 与视频清单一样，这是**快照**；平台加模型后要把新名字补到这里。
     */
    chatModels: ['gpt-5.6-sol', 'gpt-6-luna', 'gpt-6.1-sol', 'deepseek-v4.1-flash', 'GLM-5.3', 'Qwen3.8-27B', 'wan3'],
    // 视频清单修订号（`videoModelsRevision`）这里**刻意不设** —— 预设里的
    // `sd-2` / `ltx2.3` / `VEO-3.1` 等是文档口径，未必每个 Key 都有权限
    // （`GET /v1/task/models` 只回当前 Key 可见的 6 个）。强行追加差集会把一堆
    // 403 的模型塞进老用户的下拉里，不划算。
    /**
     * 价格口径（`GET /api/pricing` 实付快照，2026-10-18）：
     *   图片 0.1 元/张（三款同价）
     *   视频 0.42 ~ 8.5 元/次，全部按次一口价；唯一例外 `seedance-2.0-720-new` 按秒 0.25 元
     * 这里只用于卡片展示，节点上的真实报价走 `models/wgspaiPricing.ts`。
     */
    pricingRange: {
      image: '¥0.1 / 张',
      video: '¥0.42 ~ 8.5 / 次',
    },
  },
  {
    id: 'zizidonghua',
    name: '字子动画',
    baseUrl: 'https://www.zizidonghua.com',
    registerUrl: 'https://www.zizidonghua.com/login',
    pricingUrl: 'https://www.zizidonghua.com/pricing',
    summary: '图片 / 视频 / 音频 / 对话全链路专有接入, 视频走异步任务 + 轮询',
    advantages: [
      '视频统一 POST /v8/videos/generations, 轮询 GET /v8/videos/generations/{taskId}',
      '顶层 resolution / aspect_ratio 画幅参数, 画幅枚举 16:9 / 9:16 / 1:1',
      '参考图用 reference_images 对象数组, 可标记首帧 / 尾帧 / 参考图',
      'Minimax H3 分辨率锁在模型名里(480p/720p/1080p/2k/4k), 其余模型用 resolution',
      '图片走 OpenAI 兼容 /v1/images/generations',
      '音频按模型名分流 speech / sound-effects / music 三个端点, 直接返回音频字节',
      '提交被拒绝的请求不扣费, 失败任务会退款',
    ],
    models: [
      'z-image-turbo',
      'zimage',
      'Omni-Nano',
      'Omni-Nano-pro',
      'Omni-Nano-pro-1K',
      'Omni-Nano-pro-2K',
      'Omni-Nano-pro-vip-1K',
      'Omni-Nano-pro-vip-2K',
      'Omni-Image2',
      'Omni-Image2-pro',
      'qwen-image-2.0',
      'qwen-image-2.0-pro',
      'qwen-image-3.0',
      'qwen-image-3.0-pro-1k',
      'qwen-image-3.0-pro-2k',
      'qwen-image-max',
      'qwen-image-edit-max',
      'doubao-seedream-5-0-260128',
      'gpt-image-2.5-flare',
      'gpt-image-2.5-sunburst',
    ],
    videoModels: [
      'zzdh-Minimax-h3-480p',
      'zzdh-Minimax-h3-720p',
      'zzdh-Minimax-h3-1080p',
      'zzdh-Minimax-h3-2k',
      'zzdh-Minimax-h3-4k',
      'zzdh-minimax-h3-限时优惠-文生-480p',
      'zzdh-minimax-h3-限时优惠-文生-768p',
      'zzdh-minimax-h3-限时优惠-首尾帧-480p',
      'zzdh-minimax-h3-限时优惠-首尾帧-768p',
      'zzdh-minimax-h3-限时优惠-多参考图生-480p',
      'zzdh-minimax-h3-限时优惠-多参考图生-768p',
      'zzdh-minimax-h3-限时优惠-多图多音频-480p',
      'zzdh-minimax-h3-限时优惠-多图多音频-768p',
      'zzdh-minimax-h3-限时优惠-对口型-480p',
      'zzdh-minimax-h3-限时优惠-对口型-768p',
      'doubao-seedance-2-480p',
      'doubao-seedance-2-720p',
      'doubao-seedance-2-1080p',
      'doubao-seedance-2-4k',
      'doubao-seedance-2-video-480p',
      'doubao-seedance-2-video-720p',
      'doubao-seedance-2-video-1080p',
      'doubao-seedance-2-video-4k',
      'doubao-seedance-2-优惠版-720p',
      'doubao-seedance-2-优惠版-1080p',
      'doubao-seedance-2-video-优惠版-720p',
      'doubao-seedance-2-video-优惠版-1080p',
      'doubao-seedance-2-0-fast-480p',
      'doubao-seedance-2-0-fast-720p',
      'doubao-seedance-2-0-fast-video-480p',
      'doubao-seedance-2-0-fast-video-720p',
      'doubao-seedance-2-0-mini-480p',
      'doubao-seedance-2-0-mini-720p',
      'doubao-seedance-2-0-mini-video-480p',
      'doubao-seedance-2-0-mini-video-720p',
      'doubao-seedance-2-5-480p',
      'doubao-seedance-2-5-720p',
      'doubao-seedance-2-5-video-480p',
      'doubao-seedance-2-5-video-720p',
      'wan3.0-t2v-480p',
      'wan3.0-t2v-720p',
      'wan3.0-t2v-1080p',
      'wan3.0-i2v-480p',
      'wan3.0-i2v-720p',
      'wan3.0-i2v-1080p',
      'wan3.0-r2v-480p',
      'wan3.0-r2v-720p',
      'wan3.0-r2v-1080p',
      'wan3.0-prime-t2v-480p',
      'wan3.0-prime-t2v-720p',
      'wan3.0-prime-t2v-1080p',
      'wan3.0-prime-i2v-480p',
      'wan3.0-prime-i2v-720p',
      'wan3.0-prime-i2v-1080p',
      'wan3.0-prime-r2v-480p',
      'wan3.0-prime-r2v-720p',
      'wan3.0-prime-r2v-1080p',
      'wan2.7-t2v',
      'wan2.7-i2v',
      'wan2.7-r2v',
      'wan2.7-videoedit',
      'wan2.6-i2v',
      'wan2.6-i2v-flash',
      'wan2.6-r2v',
      'wan2.2-i2v-plus',
      'wan2.2-kf2v-flash',
      'happyhorse-1.0-t2v-720p',
      'happyhorse-1.0-t2v-1080p',
      'happyhorse-1.0-i2v-720p',
      'happyhorse-1.0-i2v-1080p',
      'happyhorse-1.0-r2v-720p',
      'happyhorse-1.0-r2v-1080p',
      'happyhorse-1.0-video-edit-720p',
      'happyhorse-1.0-video-edit-1080p',
      'kling-v3-omni',
    ],
    audioModels: [
      'eleven_multilingual_v2',
      'eleven_multilingual_v1',
      'eleven_flash_v2',
      'eleven_flash_v2_5',
      'eleven_turbo_v2',
      'eleven_turbo_v2_5',
      'eleven_monolingual_v1',
      'eleven_v3',
      'indextts2-v1',
      'eleven_text_to_sound_v2',
      'eleven_music_v1',
      'eleven_music_v2',
      'music-2.6',
      'music-2.6-free',
      'music-cover',
      'music-cover-free',
    ],
    chatModels: [
      'deepseek-v4-pro',
      'deepseek-v4-flash',
      'deepseek-v4-flash-vision-exp',
      'glm-5',
      'glm-5.1',
      'kimi-k3',
      'kimi-k2.5',
      'Moonshot-Kimi-K2-Instruct',
      'kimi-k2.7-code',
      'qwen3.8-max',
      'qwen3.7-max',
      'qwen3.7-plus',
      'qwen3.6-plus',
      'qwen3.5-plus',
      'qwq-plus',
      'qwen-vl-max',
      'qwen-vl-ocr',
      'qwen3-vl-plus',
      'qwen-flash-character',
      'gpt-6-astra',
      '字字语言模型-O',
      'xiaomi/mimo-v2.5-pro',
    ],
    imageConfig: {
      protocol: 'images',
      // 官方模型页的参考图字段是对象数组 [{url, role}], 与视频链路同一套素材写法。
      referenceImageField: 'reference_images',
      // 平台没有文件上传接口, 本地素材只能以 data URL 内联提交。
      referenceImageEncoding: 'auto',
      imageTransport: 'auto',
    },
  },
  {
    id: 'comfly',
    name: 'COMFly',
    baseUrl: 'https://ai.comfly.org',
    registerUrl: 'https://ai.comfly.org/register',
    pricingUrl: 'https://ai.comfly.org/pricing',
    summary: 'OpenAI 兼容中转平台，50+ 模型覆盖图像/视频/LLM',
    advantages: [
      '50+ 领先模型，图像/视频/LLM 全覆盖',
      '100% OpenAI 兼容，接入即用',
      '7×24 稳定在线',
      '按量付费，价格透明',
    ],
    models: ['gpt-image-2-2k', 'nano-banana'],
    videoModels: ['seedance-v2-720p-fast', 'seedance-v2-720p', 'grok-imagine-video-6s', 'Minimax-h3'],
  },
  {
    id: 'exellome',
    name: 'EXELLOME',
    baseUrl: 'https://new.exellome.online',
    registerUrl: 'https://new.exellome.online/register?aff=r2dZ',
    summary: '稳定输出 GPT-Image2 和 Nano Banana 的 2K/4K',
    advantages: ['异步协议长任务稳定', '2K/4K 高清', '预填全系图像模型'],
    models: [
      'gpt-image2-2k',
      'gpt-image2-4k',
      'Nano-Banana-2-2k',
      'Nano-Banana-2-4k',
      'Nano-Banana-Pro-2k',
      'Nano-Banana-Pro-4k',
    ],
  },
  {
    id: 'fhl',
    name: 'FHL',
    baseUrl: 'https://www.fhl.mom/v1',
    registerUrl: 'https://www.fhl.mom/register?aff=86L574B4T2N9',
    summary: '稳定便宜接入 codex / Claude / GPT Image 2 出图',
    advantages: ['OpenAI Images 生图直连', '预填 gpt-image-2 全系', '1K/2K ¥0.04/张', '4K ¥0.06/张'],
    models: ['gpt-image-2', 'gpt-image-2-2k', 'gpt-image-2-4k', 'nano-banana'],
    imageConfig: {
      protocol: 'images',
      referenceImageField: 'image',
      referenceImageEncoding: 'data_url',
      imageTransport: 'generations_json',
    },
  },
  {
    id: '65535',
    name: '65535',
    baseUrl: 'https://sub-proxy-us.65535.space/v1',
    registerUrl: 'https://sub-proxy-us.65535.space',
    summary: 'OpenAI Images 兼容生图平台，支持 GPT Image 2 图片模型',
    advantages: [
      'GPT Image 2 使用 /v1/images/generations JSON',
      '返回 data[0].b64_json',
      '预填 gpt-image-2、eco、auto',
      'Gemini 图片编辑使用 /v1/images/edits multipart',
    ],
    models: ['gpt-image-2', 'gpt-image-2-eco', 'gpt-image-2-auto'],
    imageConfig: {
      protocol: 'images',
      referenceImageField: 'image',
      referenceImageEncoding: 'data_url',
      imageTransport: 'auto',
    },
  },
  {
    id: 'dramaya',
    name: 'Dramaya',
    baseUrl: 'https://video.dramaya.us',
    registerUrl: 'https://sub2api.dramaya.us/keys',
    summary: '异步视频任务网关：Seedance 2.0 / 2.5 分渠道(A~F)、MiniMax H3、SD1.1 四个独立型号',
    advantages: [
      '提交 POST /v1/videos 后轮询 GET /v1/videos/{taskId}',
      '时长按型号 4~15 秒 / 4~30 秒，分辨率与画幅逐型号不同',
      '本地参考图自动上传 /v1/files 换 image_id(公网 URL 直接透传)',
      '1 credit = 1 元，按秒(渠道 A / F / minimax-h3)或按条(B / C / E)计费',
    ],
    models: [],
    // 文档 5.3 / 5.4 已发布的精确型号 ID。大小写与连字符都不能改
    // (`seedance2.5-A` ≠ `Seedance2.5-A`), 平台按精确串路由。
    videoModels: [
      'seedance2.0-A',
      'seedance2.5-A',
      'seedance2.0-B',
      'seedance2.0-fast-B',
      'seedance2.5-720p-B',
      'seedance2.0-720p-C',
      'seedance2.5-720p-C',
      'seedance2.0-720p-E',
      'seedance2.0-F',
      'seedance2.5-F',
      'seedance2.0-F-720p',
      'seedance2.0-fast-F-720p',
      'minimax-h3',
      'sd11-seedance-2.0',
      'sd11-seedance-2.0-fast',
      'sd11-seedance-2.0-mini',
      'sd11-seedance-2.5',
    ],
    videoModelsRevision: 1,
    videoConfig: {
      submitPath: '/v1/videos',
      queryPath: '/v1/videos/{taskId}',
      // 公网 URL 直接进 image_urls; 本地素材由后端上传 /v1/files 换 image_id。
      referenceEncoding: 'url',
      transport: 'dramaya-video',
    },
    pricingRange: {
      video: '¥0.16 ~ 45 / 次',
    },
  },
  // likeai520 的「Seedance 独立视频分组」: 0.2.18.1 起单独计费, 与文本/图片分组
  // 不互通(视频 Key 不能调聊天与图片)。协议是 OpenAI Videos 外形, 但**字段与素材
  // 语义是 Seedance 的**: 时长 `duration`、画幅 `ratio`、素材走 `content` 数组,
  // 且站点没有上传接口 —— 素材只能是上游可读的 HTTPS 地址。
  //
  // 型号清单以「该 Key 的 GET /v1/models」为准(`data[].id`), 这里只放官方文档示例
  // 型号作为占位; 用户连上后可在模型列表里补自己分组的型号。
  {
    id: 'likeai520',
    name: 'likeai520',
    baseUrl: 'https://api.likeai520.cc',
    registerUrl: 'https://www.likeai520.cc/register?aff=8AHYKY8NW3K8',
    summary: 'Seedance 独立视频分组：异步任务 + 按次/按秒/按 Token 结算，型号以 Key 的 /v1/models 为准',
    advantages: [
      '提交 POST /v1/videos 后轮询 GET /v1/videos/{id}，成片走受保护的 /content 接口下载',
      '时长用整数秒 duration、画幅用 ratio、分辨率用 resolution（720p / 1080p）显式填写',
      '首帧 / 尾帧 / 普通参考图分别用 first_frame / last_frame / reference_image 角色提交',
      '参考素材需为上游可读的 HTTPS 地址（本站无上传接口），本地素材会自动经「知鸟 AI」图床转直链',
    ],
    models: [],
    videoModels: ['doubao-seedance-2.0-mini'],
    videoModelsRevision: 1,
    videoConfig: {
      submitPath: '/v1/videos',
      queryPath: '/v1/videos/{taskId}',
      // 站点不收 data URL, 参考素材只能是公网地址。
      referenceEncoding: 'url',
      transport: 'likeai-video',
    },
  },
  {
    id: 'sub2api-video',
    name: 'Sub2API 视频',
    baseUrl: 'https://video.rjm.us.ci',
    registerUrl: 'https://video.rjm.us.ci',
    summary: '异步视频任务平台，支持 Seedance 2.0 / 2.5 图片生视频',
    advantages: [
      '提交 /v1/videos 后自动轮询任务状态',
      '本地参考图自动上传为 image_id',
      '使用 ratio 画幅字段与幂等请求键',
      'Seedance 2.0 固定 15 秒，2.5 固定 30 秒，均为 720p',
    ],
    models: [],
    videoModels: ['seedance2.5', 'seedance2.0'],
    videoConfig: {
      submitPath: '/v1/videos',
      queryPath: '/v1/videos/{taskId}',
      referenceEncoding: 'data_url',
      transport: 'sub2api-video',
    },
  },
  // RunningHub 分国际站 / 国内站两条独立预设 —— 两者是**不同的站点与账号体系**,
  // Base URL 不同、注册链接不同, 用户按网络情况各取所需。
  //
  // 它跟别家的链路根本不同: RunningHub **没有 OpenAI 兼容的模型列表接口**
  // (`GET /v1/models` 实测带有效 Key 仍是 401 空体), 也**不是「固定端点 + 一堆字段」**
  // —— 每个模型就是一个端点, `POST /openapi/v2/{endpoint}` 里的 `{endpoint}` 本身即
  // 模型 ID, 而且**每个端点的参数 schema 都不一样**: 参考图字段有的是 `imageUrl`,
  // 有的是 `firstImageUrl` + `lastImageUrl`, Seedance 2.0 是 `firstFrameUrl` +
  // `lastFrameUrl`; 画幅字段有的是 `aspectRatio`, 有的是 `ratio`, 万能视频S 官方版
  // 直接收像素串 `size`(`720x1280`)。还有一批必填但不由用户驱动的固定参数
  // (可灵的 `sound` / `shotType`, 海螺的 `enablePromptExpansion`, Vidu 的 `style`)。
  // 平台对 schema 外的字段回 `PARAMS_INVALID` 而**不是忽略**, 所以拿一份通用字段表
  // 硬套必然失败 —— 参数表只能逐端点对齐, 这就是 `runningHubProtocol.ts` 存在的理由。
  //
  // 图像端点仍未接入标准图像节点，暂不填无效图像模型；音频端点已接入标准
  // RunningHub v2 任务协议，IndexTTS2.5 继续走既有 AI App 工作流。
  {
    id: 'runninghub',
    name: 'RunningHub 国际版',
    baseUrl: 'https://www.runninghub.ai',
    registerUrl: RUNNINGHUB_INVITE_GLOBAL,
    summary: 'RunningHub 国际站(runninghub.ai): 每个模型即一个 OpenAPI 端点, 覆盖可灵 / Seedance / Vidu / 万相 / 海螺',
    // RH 币余额走 /uc/openapi/accountStatus(.ai 与 .cn 接口一致)。
    balanceKind: 'runninghub',
    advantages: [
      '国际站 runninghub.ai',
      '视频主流端点: Sora 2、Veo 3.1 Pro、Seedance 2.5 / 2.0 Mini / 1.5-pro、可灵 3.0-pro / 3.0-std / 2.6-pro / o3-pro、海螺 02 / H3、Vidu Q3、万相 2.7 / 3.0',
      '模型名用真身: RunningHub 官网的「全能视频S」即 Sora 2,「全能视频V3.1」即 Veo 3.1',
      '文生视频与图生视频各自独立成端点, 参数按官方 schema 逐个对齐, 不混发陌生字段',
      '本地参考图自动上传 (media/upload/binary) 换取公网 URL 后提交',
      '提交即落库, 关掉窗口 / 切页 / 重启后仍能续查, 不会白扣费',
      '新用户注册赠 500 RH 币',
    ],
    models: [],
    audioModels: [...RUNNINGHUB_AUDIO_MODELS],
    audioModelsRevision: 2,
    videoModels: [...RUNNINGHUB_VIDEO_MODELS],
    // 修订号: 3 = 补进 Seedance 2.5 图生/多模态、H3、万相 3.0、Vidu/Kling 多模态端点，
    // 并移除官方文档目录中已下架的 Seedance 2.0 Global 别名。
    videoModelsRevision: 3,
    videoConfig: {
      submitPath: '/openapi/v2/{endpoint}',
      queryPath: '/openapi/v2/query',
      referenceEncoding: 'url',
      transport: 'runninghub-model',
    },
  },
  {
    id: 'runninghub-cn',
    name: 'RunningHub 国内版',
    baseUrl: 'https://www.runninghub.cn',
    registerUrl: RUNNINGHUB_INVITE_CN,
    summary: 'RunningHub 国内站(runninghub.cn): 每个模型即一个 OpenAPI 端点, 覆盖可灵 / Seedance / Vidu / 万相 / 海螺',
    // RH 币余额走 /uc/openapi/accountStatus(.ai 与 .cn 接口一致)。
    balanceKind: 'runninghub',
    advantages: [
      '国内站 runninghub.cn, 直连无需代理',
      '视频主流端点: Sora 2、Veo 3.1 Pro、Seedance 2.5 / 2.0 Mini / 1.5-pro、可灵 3.0-pro / 3.0-std / 2.6-pro / o3-pro、海螺 02 / H3、Vidu Q3、万相 2.7 / 3.0',
      '模型名用真身: RunningHub 官网的「全能视频S」即 Sora 2,「全能视频V3.1」即 Veo 3.1',
      '文生视频与图生视频各自独立成端点, 参数按官方 schema 逐个对齐, 不混发陌生字段',
      '本地参考图自动上传 (media/upload/binary) 换取公网 URL 后提交',
      '提交即落库, 关掉窗口 / 切页 / 重启后仍能续查, 不会白扣费',
      '新用户注册赠 500 RH 币',
    ],
    models: [],
    audioModels: [...RUNNINGHUB_AUDIO_MODELS],
    audioModelsRevision: 2,
    videoModels: [...RUNNINGHUB_VIDEO_MODELS],
    // 修订号: 3 = 补进 Seedance 2.5 图生/多模态、H3、万相 3.0、Vidu/Kling 多模态端点，
    // 并移除官方文档目录中已下架的 Seedance 2.0 Global 别名。
    videoModelsRevision: 3,
    videoConfig: {
      submitPath: '/openapi/v2/{endpoint}',
      queryPath: '/openapi/v2/query',
      referenceEncoding: 'url',
      transport: 'runninghub-model',
    },
  },
  {
    id: 'modelscope',
    name: 'ModelScope',
    baseUrl: 'https://api-inference.modelscope.cn/v1',
    registerUrl: 'https://www.modelscope.cn/my/access/token',
    summary: 'ModelScope 提供免费额度和模型广场接入，适合基础图像与 LLM 测试',
    advantages: ['免费额度可用', '需要绑定阿里云账号', '适合基础图像与 LLM 测试'],
    models: [
      'Tongyi-MAI/Z-Image-Turbo',
      'Qwen/Qwen-Image-2512',
      'Qwen/Qwen-Image-Edit-2511',
      'black-forest-labs/FLUX.2-klein-9B',
    ],
  },
  {
    id: 'zhenjian',
    name: '帧间 API',
    baseUrl: 'https://www.zhenjian.work',
    registerUrl: 'https://www.zhenjian.work/',
    pricingUrl: 'https://www.zhenjian.work/api-docs',
    summary: '图片 / 视频统一异步任务 API，按官方模型列表动态选择模型',
    advantages: [
      '图片生成与编辑分别走 /v1/images/generations、/v1/images/edits',
      '视频走 /v1/videos，统一轮询 /v1/tasks/{task_id}',
      '参考图片、视频、音频先上传 /v1/assets，再提交 asset id',
      '结果下载自动携带 API Key 并落地到桌面端文件',
    ],
    // 平台模型经常动态变化，不在客户端硬编码模型名称；添加后点击“拉取模型”即可选择。
    models: [],
    videoModels: [],
    imageConfig: {
      protocol: 'images',
      referenceImageField: 'image',
      referenceImageEncoding: 'auto',
      imageTransport: 'generations_json',
    },
    videoConfig: {
      submitPath: '/v1/videos',
      queryPath: '/v1/tasks/{taskId}',
      referenceEncoding: 'data_url',
      transport: 'zhenjian-task-api',
    },
  },
  {
    // 灵柯 AI 的「暗苗」链路: 9 个 seedance 视频模型, 同一网关下混挂两条协议 ——
    // 7 个走 media 信封, 2 个满血版走火山方舟格式。
    //
    // ⚠️ `id` 必须保持 `api666888`, 不要跟着显示名一起改 —— `registry.ts` 的
    // `isApi666888` 是按 id 判定视频参数表(时长档位 / 画幅 / 分辨率)的, 改了 id
    // 这些模型会退回默认档位。显示名才是给用户看的。
    //
    // ⚠️ Base URL 用官方主域名 api.lk888.ai(代码会拼 `/v1/...`, 所以这里不带 /v1)。
    //
    // 域名关系(2026-10-20 实测): api666888.com / lingkeai.ai / lingkeai.vip /
    // huifengai.com 都是同一套前端的白标站(首页 16278 字节、md5 全等, 任何路径都回
    // index.html, POST 直接 405), 真实网关只有 api.lk888.ai(主) 与 api.lk666.ai(备),
    // 平台自己的报错文案就写着这两个。api.lingkeai.ai 是它的别名, 能用但不是官方
    // 推荐地址; 老配置里留下的 api666888.com / lingkeai.ai 由 registry.ts 与
    // media.rs 的 baseUrl 兜底继续认, 不会掉档位。
    //
    // 主域名实测: POST /v1/media/generate、POST /api/v3/anmiao/contents/generations/tasks、
    // POST /v1/chat/completions、GET /v1/skills/task-status 全部 401(路径存在, 仅缺 key)。
    // 注册 / 充值走推广链接 lingkeai.ai?yonghu=…(展示站), 调用仍走 api.lk888.ai。
    //
    // 模型清单与参数(2026-10-19 抓自文档数据接口 /gongkai/apidoc/moxing-liebiao,
    // 该接口挂在 api.lingkeai.ai 上, 与调用网关无关)。
    id: 'api666888',
    name: '灵柯AI',
    baseUrl: 'https://api.lk888.ai',
    registerUrl: 'https://lingkeai.ai?yonghu=R7T9O1W16A64FT7W',
    summary: '灵柯AI 全量 181 个模型: 74 视频 / 21 图片 / 78 对话 / 8 音频, 一个 Base URL 全覆盖',
    advantages: [
      '视频走网关的 media 信封 POST /v1/media/generate, 轮询 /v1/skills/task-status',
      '满血版走火山方舟格式 POST /api/v3/anmiao/contents/generations/tasks',
      '74 个视频模型逐个登记真实档位(可灵 5/10/15、万相 2~30、Vidu 3~16 …), 不再按代次猜',
      '参考图 / 参考视频 / 参考音频统一随请求上传, 无需人像认证',
    ],
    // 图片 21 个(2026-10-20 全量抓取自 moxing-liebiao?domain=lingkeai.vip)。
    //
    // 这 21 个在平台里的 `api_xieyi` 全部是 `media` —— 打 /v1/images/generations
    // 一律 400「请改用 POST /v1/media/generate」, 后端已按模型名直连 media 信封
    // (见 openai_compat 的 MEDIA_ONLY_IMAGE_MODELS)。
    //
    // `kling-v3` / `kling-v3-omni` 平台登记为**可灵出图**, 名字却命中
    // `isVideoGenerationModelName` 的 kling 规则: 归一化时会被挪进视频清单,
    // 图片下拉里反而选不到。现在 settingsStore 按平台做例外
    // (LINGKE_IMAGE_NAME_OVERRIDES), 这两个才真正能出图。
    models: [
      'tt-image-2.5',
      'tt-image-2.5-token',
      'tt-image-2',
      'banana-2.1',
      'banana-2.1-token',
      'tt-image-2-token',
      'banana-pro',
      'banana-2',
      'doubao-seedream-5-0-pro-260628',
      'banana-pro-token',
      'gk-image-2.0',
      'banana-2-token',
      'mj_imagine',
      'vidu-image-2',
      'doubao-seedream-5-0-260128',
      'wan2.7-image',
      'doubao-seedream-4-5-251128',
      'qwen-image',
      'wan2.6-image',
      'kling-v3',
      'kling-v3-omni',
    ],
    // 视频 74 个(全量)。42 个可直接跑; 其余 32 个平台把 version / mode / size 等标成
    // 必填, 档位表里 `needsParams` 已逐个记下, 待协议层支持模型专属参数后再放开。
    videoModels: [
      'seedance-2.5-guanfang-anmiao',
      'gk-video-3.5',
      'seedance-2.5-guanfang',
      'viduq4-preview',
      'kwvideo-v2-ref',
      'minimax-h3',
      'seedance-2.0-guanfang',
      'seedance-2.0-guanfang-anmiao',
      'hailuo-h3-cankaosheng',
      'omni_flash-10s',
      'omni-flash',
      'kling-v3-omni-cankao',
      'wan3.0-video-quannengcankao',
      'seedance-2.5-anmiao-quannengcankao',
      'doubao-seedance-2-5-cankaosheng',
      'gk-video-3',
      'wan3.0',
      'hailuo-h3-shouweizhen',
      'hailuo-h3-quannengcankao',
      'kwvideo-v2-quannengcankao',
      'kling-avatar-image2video',
      'hailuo-h3',
      'seedance-2.0-anmiao-quannengcankao',
      'seedance-2.5-anmiao',
      'seedance-2.0-anmiao-cankaosheng',
      'happyhorse-r2v',
      'video-enhance',
      'doubao-seedance-2-5-260628',
      'omni-1.1',
      'doubao-seedance-2-5-quannengcankao',
      'kling-v3-video',
      'kwvideo-v2',
      'viduq3',
      'viduq3-turbo-cankaosheng',
      'wan3.0-video',
      'seedance-2.0-anmiao',
      'viduq3-drama',
      'wan3.0-video-cankaosheng',
      'kling-v3-omni-videoref',
      'happyhorse-video-edit',
      'hailuo-h3-max-shouweizhen',
      'hailuo-h3-max',
      'kling-motion-control-v3',
      'seedance-2.5-anmiao-shouweizhen',
      'pixverse-v6-shouweizhen',
      'minimax-h3-max',
      'vidu-mv',
      'vo3.1',
      'kling-motion-control',
      'doubao-seedance-2-5-shouweizhen',
      'kling-v3-omni-shouweizhen',
      'happyhorse-1.1-r2v',
      'happyhorse-1.1-t2v',
      'omni_flash-10s-fl',
      'wan2.2-animate-mix',
      'wan3.0-video-shouweizhen',
      'wan2.6-cankaosheng',
      'seedance-2.5-anmiao-wensheng',
      'viduq3-turbo',
      'happyhorse-t2v',
      'happyhorse-i2v',
      'wan2.7-shouweizhen',
      'pixverse-c1-cankaosheng',
      'pixverse-c1-shouweizhen',
      'viduq3-cankaosheng',
      'wan2.6-shouzheng',
      'wan2.7-cankaosheng',
      'vidu-jieshuoman',
      'happyhorse-1.1-i2v',
      'pixverse-v5.6-shouweizhen',
      'pixverse-v5.6-r2v',
      'viduq2-cankaosheng',
      'wan2.7-xuxie',
      'hailuo-h3-zaishengcheng',
    ],
    // 音频 8 个(TTS / 音乐)
    audioModels: [
      'suno-v6',
      'speech-2.8',
      'suno-v4.5',
      'music-2.5+',
      'doubao-tts-2.0',
      'gem-3.1-tts',
      'music-2.5',
      'gem-2.5-tts',
    ],
    // 对话 55 个(平台把厂商名换成了代号: tt=GPT / sn=Sonnet / gem=Gemini / op=Opus)。
    // 另有 23 个(sn-* / op-* / hk-* / fb-* / gem-* 的一部分)平台文档只列了 anthropic 的
    // /v1/messages 与 gemini 的 /v1beta 原生端点, 预设**不主动登记**(它由用户按需
    // 「拉取模型」自行勾选)。2026-10-20 实测: 这批模型（sn-5 / op-5 / fb-5 / hk-5-5 /
    // gem-3.1-pro）打 /v1/chat/completions **同样回 200**, 网关已经把 anthropic 的
    // `msg_` 响应包成了 chat.completion(只是个别渠道偶发超时), 所以拉取到就能直接用。
    chatModels: [
      'tt-6-luna',
      'tt-6-astra',
      'tt-6.1-sol',
      'tt-5.6-sol',
      'kimi-k3',
      'tt-5.5',
      'tt-5.6-luna',
      'tt-5.4',
      'deepseek-v4-pro',
      'tt-6-sol',
      'doubao-seed-2-1-pro-260628',
      'deepseek-v4.1-flash',
      'qwen3.8-max',
      'tt-5.6-terra',
      'glm-5.3',
      'doubao-seed-2-0-pro-260215',
      'deepseek-v4-flash',
      'glm-5.3-flash',
      'gk-4.6',
      'deepseek-v4-flash-vision-exp',
      'qwen3.8-max-0902',
      'deepseek-v4-pro-0813',
      'gk-4.7',
      'tt-5.4-mini',
      'doubao-seed-2-1-turbo-260628',
      'qwen3.8-flash',
      'kimi-k2.6',
      'glm-5.3-flashx',
      'tt-4o',
      'glm-5.2',
      'tt-5.2',
      'MiniMax-M3',
      'gk-4.5',
      'qwen3.7-max',
      'kimi/kimi-k2.7-code-highspeed',
      'deepseek-v4-flash-0731',
      'kimi/kimi-k2.7-code',
      'deepseek-v3.2',
      'doubao-seed-evolving',
      'gk-4-20',
      'stepfun/step-3.7-flash',
      'mimo-v2.5-pro',
      'mimo-v2.6-pro',
      'qwen3.5-plus',
      'qwen3.5-flash',
      'qwen3.6-plus',
      'tt-5.4-nano',
      'qwen3.8-flash-next',
      'qwen3.7-plus',
      'MiniMax-M2.7',
      'doubao-seed-character-260628',
      'gk-4.3',
      'doubao-seed-1-8-251228',
      'qwen3.6-flash',
      'gk-build-0.1',
    ],
    // 9 → 74, 老配置靠这个号自动补端点(见 resolveNewRecommendedVideoModels)。
    videoModelsRevision: 2,
    audioModelsRevision: 1,
    chatModelsRevision: 1,
    videoConfig: {
      submitPath: '/v1/media/generate',
      queryPath: '/v1/skills/task-status?task_id={taskId}',
      // 两条链路都吃 data URL: 方舟官方支持 base64; media 的 image_url 也接受同一写法。
      referenceEncoding: 'data_url',
      transport: 'media-generate',
      transportByModel: {
        'seedance-2.5-guanfang-anmiao': 'ark-anmiao',
        'seedance-2.0-guanfang-anmiao': 'ark-anmiao',
      },
    },
  },
  // 筷子AI(aiopenapi.kuaizi.cn): 火山方舟形态, 只有路径前缀不同
  // (`/ai-open-platform-api/api/v3/...`)。协议层 ark.rs 按 Base URL 里的 `kuaizi.cn` 切路径。
  {
    id: 'kz-ai',
    name: '筷子AI',
    baseUrl: 'https://aiopenapi.kuaizi.cn',
    registerUrl: 'https://www.kuaizi.ai',
    summary: '火山方舟形态: Seedance 2.0 全系 + 2.5(30 秒 / 1080p), pro 支持 4K',
    advantages: [
      '提交 POST /ai-open-platform-api/api/v3/contents/generations/tasks, 查询同路径 /{id}',
      '鉴权 Authorization: Bearer <平台 ApiKey>, 与方舟一致',
      '模型: doubao-seedance-2-0-260128(pro, 支持 4K) / -fast-260128 / -mini-260615 / -2-5-260628(4~30 秒)',
      '⚠ 参考素材只收 http(s):// 或 asset://, 不支持 base64 —— 本地图要先换成公网 URL',
    ],
    // 暂无图片 / 对话模型, 只有视频
    models: [],
    videoModelsRevision: 1,
    videoModels: [
      'doubao-seedance-2-0-260128',
      'doubao-seedance-2-0-fast-260128',
      'doubao-seedance-2-0-mini-260615',
      'doubao-seedance-2-5-260628',
    ],
    // 与 api666888 的「满血版」共用同一套方舟协议实现(ark.rs 按 Base URL 切路径前缀)。
    // transport 不写的话, 新加的平台会落到通用 OpenAI Video 分支发
    // `/v1/videos/generations` —— 该站没有这个路径, 直接 404。
    videoConfig: {
      submitPath: '/ai-open-platform-api/api/v3/contents/generations/tasks',
      queryPath: '/ai-open-platform-api/api/v3/contents/generations/tasks/{taskId}',
      // 参考素材只收 http(s):// 或本平台 asset://, **拒绝 base64**;
      // 本地素材的前置上传在 infrastructure/kuaiziReferences.ts 里完成。
      referenceEncoding: 'url',
      transport: 'ark-anmiao',
    },
  },
];

/**
 * 「密钥 → 推荐平台」界面允许展示的推荐平台 id。
 *
 * 只影响**是否渲染卡片**，不影响链路：
 * - 未列出的条目仍完整保留在 `recommendedApis` 中，`nodePriceBadge` 的价格区间兜底、
 *   以及 `recommendedApis.find(api => api.baseUrl === custom.baseUrl)` 之类的按
 *   Base URL 匹配继续可用；
 * - 平台链路本身由 Base URL 判定（`registry.ts` 的 isZhiniao / isZzdh / isSub2Api、
 *   `videoProfiles.ts`、`tauriAiGateway.ts`、`commands/ai.ts`），与推荐列表无关，
 *   因此在「自定义平台」里手工新增同名/同 Base URL 的平台依旧会命中对应链路。
 */
export const visibleRecommendedApiIds: readonly string[] = [
  'zhiniao',
  // 炳火(api.7tai.cc) 2026-10-13 从「隐藏」转为**展示** —— 它的链路(binghuo-video /
  // /v1/assets/uploads / bh 系跳过审核)早已完整接通, 只是卡片一直被白名单挡住。
  // 放进白名单即可, **不要改 id / name**: 名称会经 `deriveCustomApiId` 生成自定义平台
  // id(「炳火 API」→ `custom:炳火-api`), 而 videoProfiles 的炳火档案是按 Base URL 判定的,
  // 改名不影响链路但会让已连接用户的记录与新预设对不上。
  'binghuo',
  'runninghub',
  'runninghub-cn',
  'modelscope',
  // api666888: 「暗苗」链路(9 个 seedance 模型, media + 方舟两种协议)。
  'api666888',
  // likeai520: Seedance 独立视频分组(/v1/videos 异步任务 + content 数组素材)。
  // 加进白名单才能从「推荐平台」一键添加; 不想展示时从这里移出即可, 链路不受影响
  // (协议由 Base URL / video_transport 判定)。
  'likeai520',
  // 筷子AI: 加进白名单才会出现在「推荐平台」里。
  'kz-ai',
];

/** 按白名单过滤出需要在设置界面展示的推荐平台（隐藏 ≠ 删除配置）。 */
export function listVisibleRecommendedApis(all: readonly RecommendedApi[] = recommendedApis): RecommendedApi[] {
  const allow = new Set(visibleRecommendedApiIds);
  return all.filter((api) => allow.has(api.id));
}

/**
 * 归一化 Base URL 用于「这个推荐平台连上了没」的比较。
 *
 * 各家文档给的 baseUrl 带不带 `/v1` 不一致（ModelScope 带、RunningHub 不带），
 * 用户手填时也常省掉后缀，所以比较前一律：去空白 → 去尾斜杠 → 剥掉 `/v1` → 转小写。
 * 不这么做的话，同一个平台会因为一个后缀被判成"未连接"，卡片永远不够绿。
 */
export function normalizeRecommendedBaseUrl(value: string): string {
  return value.trim().replace(/\/+$/, '').replace(/\/v1$/i, '').replace(/\/+$/, '').toLowerCase();
}

/**
 * 按 Base URL 反查它属于哪个推荐平台。
 *
 * 用途：把用户已经配好的自定义平台 / 内置平台映射回推荐卡片，据此渲染
 * 「已连接」徽章与「移除」按钮，不必再让用户去下面的自定义平台列表里对。
 * 匹配不到（自己手填的第三方平台）返回 undefined。
 */
export function findRecommendedApiByBaseUrl(
  baseUrl: string,
  all: readonly RecommendedApi[] = recommendedApis,
): RecommendedApi | undefined {
  const target = normalizeRecommendedBaseUrl(baseUrl);
  if (!target) {
    return undefined;
  }
  return all.find((api) => normalizeRecommendedBaseUrl(api.baseUrl) === target);
}

/**
 * 找出「预设里新增、而平台配置里还没有」的视频端点。
 *
 * 平台添加后模型列表就与预设脱钩了(用户可能手改过), 所以预设的更新**只能增量
 * 追加**, 不能整体覆盖。语义:
 *
 * - **只追加**, 不删除、不重排 —— 用户手加的端点与调整过的顺序全部保留;
 * - `syncedRevision >= 预设当前 revision` 时返回 `null` —— 所以补完之后用户手动
 *   删掉某个预设端点, **不会被反复加回来**;
 * - `syncedRevision` 为 `undefined`(从未同步, 即老用户)时补「预设 − 已有」的差集,
 *   这是一次性动作: 补完即写入 revision, 之后按上面的规则静止;
 * - 预设没有 `videoModelsRevision` / `videoModels` 时返回 `null` —— 清单不由代码
 *   维护的平台不参与同步。
 *
 * 返回值里 `models` 可能为空数组, 此时调用方仍应把 `revision` 落库(表示「已对齐」)。
 */
export function resolveNewRecommendedVideoModels(
  baseUrl: string,
  existingVideoModels: readonly string[],
  syncedRevision: number | undefined,
): { models: string[]; revision: number } | null {
  const preset = findRecommendedApiByBaseUrl(baseUrl);
  const revision = preset?.videoModelsRevision;
  const presetModels = preset?.videoModels;
  if (revision === undefined || !presetModels || presetModels.length === 0) {
    return null;
  }
  if (syncedRevision !== undefined && syncedRevision >= revision) {
    return null;
  }
  const known = new Set(existingVideoModels.map((model) => model.trim().toLowerCase()));
  const models = presetModels.filter((model) => !known.has(model.trim().toLowerCase()));
  return { models, revision };
}
