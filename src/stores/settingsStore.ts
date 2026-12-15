import { create } from 'zustand';
import { createJSONStorage, persist } from 'zustand/middleware';
import { isTauri } from '@tauri-apps/api/core';
import { loadAppSetting, saveAppSetting, deleteAppSetting } from '@/commands/appDatabase';
import {
  DEFAULT_GRSAI_CREDIT_TIER_ID,
  PRICE_DISPLAY_CURRENCY_MODES,
  type GrsaiCreditTierId,
  type PriceDisplayCurrencyMode,
} from '@/features/canvas/pricing/types';
// `recommendedApis` 是零依赖的纯数据模块, 引它不会与 store 成环。
import {
  findRecommendedApiByBaseUrl,
  resolveNewRecommendedVideoModels,
} from '@/features/settings/recommendedApis';
// 同上: 纯数据 + 纯函数, 无 store 依赖。
import { isLingkeBaseUrl, LINGKE_IMAGE_NAME_OVERRIDES } from '@/features/settings/lingkeModels';
// 同上: 应用目录是纯数据 + 类型, 不依赖 store。
import type { RunningHubApp } from '@/features/canvas/apps/runningHubApps';
// 同上: 提示词模版的数据层是纯数据 + 纯函数（内置清单 + 合并/命名规则）。
import type { PromptTemplate } from '@/features/canvas/apps/promptTemplates';
import { mergePromptTemplates, resolvePromptTemplateName } from '@/features/canvas/apps/promptTemplates';
import {
  DEFAULT_PAJUBEN_QUALITY_TIER,
  isPajubenQualityTier,
  type PajubenQualityTier,
} from '@/features/pajuben/pajubenQuality';

export type UiRadiusPreset = 'compact' | 'default' | 'large';
export type ThemeTonePreset = 'neutral' | 'warm' | 'cool';
export type CanvasEdgeRoutingMode = 'spline' | 'orthogonal' | 'smartOrthogonal';
export type ProviderApiKeys = Record<string, string>;
/** 提示词工作室 AI 请求的推理强度；'' 表示不发送 reasoning_effort 参数（兼容非推理模型） */
export type CinematicReasoningEffort = '' | 'low' | 'medium' | 'high' | 'xhigh';
const CINEMATIC_REASONING_EFFORTS: CinematicReasoningEffort[] = ['', 'low', 'medium', 'high', 'xhigh'];
export function normalizeCinematicReasoningEffort(value?: string): CinematicReasoningEffort {
  return (CINEMATIC_REASONING_EFFORTS as string[]).includes(value ?? '')
    ? (value as CinematicReasoningEffort)
    : '';
}
export interface CinematicAiSelection {
  provider: string;
  model: string;
  reasoningEffort?: CinematicReasoningEffort;
}
export const DEFAULT_GRSAI_NANO_BANANA_PRO_MODEL = 'nano-banana-pro';
export const DEFAULT_JIMENG_CLI_EXECUTABLE = 'dreamina';

export interface CustomApiCapabilities {
  detectedAt: number;
  detectionSource: 'probe' | 'manual';
  confidence: 'low' | 'high';
  imageProtocol: 'images' | 'responses' | 'chat' | 'unknown';
  /** 参考图字段: image / input_image 为常见 OpenAI 兼容写法, images 为纯数组写法(知鸟 AI)。 */
  imageReferenceField: 'image' | 'input_image' | 'image_urls' | 'images' | 'unknown';
  imageReferenceEncoding: 'data_url' | 'raw_base64' | 'url' | 'multipart' | 'unknown';
  imageTransport: 'generations_json' | 'edits_multipart' | 'apimart_json' | 'unknown';
  videoSubmitPath: string;
  videoQueryPath: string;
  videoReferenceEncoding: 'data_url' | 'raw_base64' | 'url' | 'multipart' | 'unknown';
  taskProtocol: 'generic' | 'unknown';
  videoTransport?: 'sub2api-video' | 'dramaya-video' | 'likeai-video' | 'zzdh-v8-video' | 'binghuo-video' | 'wgspai-video' | 'zhiniao-video' | 'zhenjian-task-api' | 'runninghub-model' | 'media-generate' | 'ark-anmiao';
  /**
   * 按模型覆盖 `videoTransport`。
   *
   * 同一个平台下可能混挂多条链路 —— api666888 的「暗苗」链路里, 7 个模型走本站
   * media 信封(`/v1/media/generate`), 2 个满血版走火山方舟格式
   * (`/api/v3/anmiao/...`)。一个平台只能存一个 `videoTransport`, 只按平台配会把
   * 其中一半发到错的端点上; 所以这里给一个「模型 → 协议」的覆盖表。
   *
   * 键是**模型名**(不是 custom:id/model), 查不到时回落到 `videoTransport`。
   */
  videoTransports?: Record<string, NonNullable<CustomApiCapabilities['videoTransport']>>;
}

/**
 * 归一化白名单。
 *
 * 写成 `Record<联合类型, true>` 而不是 `||` 链, 是为了让编译器**强制穷举**:
 * 往 `videoTransport` 联合里加一个协议却忘了加进这里, 会直接编译不过。
 * 漏掉的后果不轻 —— 持久化往返时该值被静默丢弃, 平台下次启动就退回通用
 * OpenAI 视频协议, 表现为「设置里明明配了专属链路, 重启后就不生效了」
 * (此前 `wgspai-video` 就是这么漏掉的)。
 */
const VIDEO_TRANSPORT_SET: Record<NonNullable<CustomApiCapabilities['videoTransport']>, true> = {
  'sub2api-video': true,
  // Dramaya(video.dramaya.us): 与 Sub2API 同族但字段口径不同。
  'dramaya-video': true,
  // likeai520(api.likeai520.cc): OpenAI Videos 外形 + Seedance 素材语义。
  'likeai-video': true,
  'zzdh-v8-video': true,
  'binghuo-video': true,
  'wgspai-video': true,
  'zhiniao-video': true,
  'zhenjian-task-api': true,
  'runninghub-model': true,
  // api666888(灵柯同源网关): 本站 media 信封 / 火山方舟格式。
  'media-generate': true,
  'ark-anmiao': true,
};

/** 即梦 CLI 是本地命令行工具，不使用 OpenAI 兼容平台的 API Key 配置。 */
export interface JimengCliSettings {
  executable: string;
}

export type JimengCliAutoInstallState = 'idle' | 'detecting' | 'installing' | 'ready' | 'failed';

/** 即梦 CLI 自动检测/安装的运行时状态（不持久化，每次启动重新检测）。 */
export interface JimengCliAutoInstallStatus {
  state: JimengCliAutoInstallState;
  message: string;
  resolvedPath: string | null;
  detectedAt: number;
}

export const DEFAULT_JIMENG_CLI_AUTO_INSTALL_STATUS: JimengCliAutoInstallStatus = {
  state: 'idle',
  message: '',
  resolvedPath: null,
  detectedAt: 0,
};

/**
 * 名字里带明确「图片」标记的模型 —— 即使前缀是 kling / veo / wan / grok 这类
 * 视频厂商，它也是图片模型（kling-image-o3、wan2.7-image、grok-imagine-image）。
 * 少了这条，「拉取模型」会把这些图片模型塞进视频清单，用户在图片列表里根本选不到。
 */
const IMAGE_MODEL_MARKER =
  /(?:^|[-_.])(?:image|images|imagine|img|seedream|flux|z-image|zimage|nano-banana|banana|sdxl|midjourney|mj_imagine)(?:[-_.]|\d|$)|gpt-image|qwen-image|tongyi-image|image[-_](?:gen|edit|generation)|dall-?e/i;

/**
 * 出现这些词时一定是视频，图片标记不能翻案
 * （image-to-video、happyhorse-1.0-video-edit、wan2.7-video…）。
 *
 * 知鸟 AI 的 Grok Imagine 是**同名双模态**：`grok-imagine-image` 出图，而
 * `grok-imagine-1.5` / `grok-imagine-1-5-7tu-special` / `grok-imagine-video` /
 * `grok-imagine-video-special` 出视频。它们都带图片标记 `imagine`，只有名字里
 * 带 `image` 的那个才是图片 —— 所以用否定前瞻把「grok-imagine- 后面不是 image」
 * 的一律钉死为视频。少了这条，这些视频模型会被 `imagine` 抢先判成图片/对话模型，
 * 视频节点下拉里根本选不到（`grok-imagine-1-5-7tu-special` 就是这么漏的）。
 */
const HARD_VIDEO_MARKER =
  /video|[-_]to[-_]video|grok-imagine-(?!image)|(?:^|[-_.])(?:t2v|i2v|r2v|kf2v|flf2v|videoedit)(?:[-_.]|\d|$)/i;

/** 视频模型必须与图片模型分开注册，避免通用模型拉取结果污染图片节点。 */
export function isVideoGenerationModelName(model: string): boolean {
  const value = model.trim().toLowerCase();
  if (!value) {
    return false;
  }

  // 先看图片标记：kling-image-o3 / wan2.7-image / doubao-seedance-2-image 都是图片。
  // 但不能放过 video / t2v 这类硬标记，否则真正的视频模型会被图片前缀救回来。
  if (IMAGE_MODEL_MARKER.test(value) && !HARD_VIDEO_MARKER.test(value)) {
    return false;
  }

  // Keep the markers explicit and boundary-aware. Several video providers use
  // short IDs such as `sd2.5` and `bh2.0`; matching a bare `sd` or `2` would
  // incorrectly move image models like `sdxl` into the video list.
  return [
    /(?:^|[-_.])seedance(?:[-_.]|\d|$)/,
    /(?:^|[-_.])bh2(?:\.0)?(?:[-_.]|\d|$)/,
    /(?:^|[-_.])sd2(?:\.0|\.5)?(?:[-_.]|\d|$)/,
    /(?:^|[-_.])sdvip(?:[-_.]|\d|$)/,
    /(?:^|[-_.])sdquan(?:[-_.]|\d|$)/,
    /(?:^|[-_.])gz-sd(?:[-_.]|\d|$)/,
    /(?:^|[-_.])rd2(?:\.0|\.5)?(?:[-_.]|\d|$)/,
    /(?:^|[-_.])wan3(?:\.0)?(?:[-_.]|\d|$)/,
    // wan 家族除 wan2.7-video 外还有 wan-2-6 / wan-3-0 这种「纯型号」写法，
    // 名字里没有 video/t2v 可依据，只能按型号本身兜住（带 image 的已被上面否决）。
    /(?:^|[-_.])wan[-_.]?\d+(?:\.\d+)?(?:[-_.]|\d|$)/,
    /(?:^|[-_.])wanneng(?:[-_.]|\d|$)/,
    /(?:^|[-_.])doubaofast(?:[-_.]|\d|$)/,
    /(?:^|[-_.])minimax-h3(?:[-_.]|\d|$)/,
    /(?:^|[-_.])sp2(?:\.5)?(?:[-_.]|\d|$)/,
    /(?:^|[-_.])tj-(?:wan3|sp2)(?:[-_.]|\d|$)/,
    /(?:^|[-_.])quanneng(?:[-_.]|\d|$)/,
    /(?:^|[-_.])video(?:[-_.]|\d|$)/,
    // 视频任务后缀是通用写法(t2v 文生 / i2v 图生 / r2v 参考生 / kf2v 首尾帧 / videoedit 改视频)。
    // 字子动画的 wan2.x、happyhorse 系列只靠这些后缀区分于同名的图片/文本模型。
    /(?:^|[-_.])(?:t2v|i2v|r2v|kf2v|flf2v|videoedit)(?:[-_.]|\d|$)/,
    /(?:^|[-_.])hailuo(?:[-_.]|\d|$)/,
    /(?:^|[-_.])kling(?:[-_.]|\d|$)/,
    /(?:^|[-_.])runway(?:[-_.]|\d|$)/,
    /(?:^|[-_.])veo(?:[-_.]|\d|$)/,
    /(?:^|[-_.])sora(?:[-_.]|\d|$)/,
    /(?:^|[-_.])pixverse(?:[-_.]|\d|$)/,
    /(?:^|[-_.])viduq?(?:[-_.]|\d|$)/,
    /(?:^|[-_.])luma(?:[-_.]|\d|$)/,
    // happyhorse / omni-flash 在知鸟 AI 的清单里是视频模型，名字里既没有 video
    // 也没有 t2v（happyhorse-1-0、omni-flash-1-1），只能显式列出。
    /(?:^|[-_.])happyhorse(?:[-_.]|\d|$)/,
    // 知鸟 AI 上架的 MAGI-2（`magi-2` / `magi-2-special`）。
    // 平台的 `/v1/models` 把它标成 `category: chat` / `capabilities: ["text"]`，
    // 名字里也没有 video/t2v 这类标记 —— 只按元数据或旧标记，它会被分进对话桶，
    // 「拉取模型 → 视频」永远拉不到（用户实报）。估价接口按「次」报 ¥3.57、平台网页
    // 把它当视频卖，所以这里显式列进视频族；若之后平台补了 `magi-image`，上面的
    // 图片标记会先把它挡在视频之外。
    /(?:^|[-_.])magi(?:[-_.]|\d|$)/,
    // omni 家族（omni-flash-1-1 / omni_flash-10s / omni-1.1）用的是下划线或纯型号，
    // 早先只写了 `omni-flash` 这一种拼法，`omni_flash-10s` 因此漏到图片桶里。
    // ⚠️ 不能写成裸 `omni`：字子动画的 `Omni-Nano*` 是 nano-banana 出图，
    // 会被一起拖进视频清单（图片节点就选不到了）。只认 flash 与纯数字型号两种。
    /(?:^|[-_.])omni[-_]?flash(?:[-_.]|\d|$)/,
    /(?:^|[-_.])omni[-_]?\d/,
    // 灵柯AI 的代号视频模型：kwvideo-v2*（可灵改写）、vo3.1（Veo 代号）。
    // 名字里没有 video / t2v，也没有厂商名，不显式列出就会被当成图片/对话。
    /(?:^|[-_.])kwvideo(?:[-_.]|\d|$)/,
    /(?:^|[-_.])vo\d(?:[-_.]|\d|$)/,
    // Grok Imagine 视频系(grok-imagine-1.5 / -1-5-7tu-special / -video / -video-special);
    // 带 image 的是图片, 已在 IMAGE_MODEL_MARKER 那边拦下, 这里用否定前瞻排除。
    /grok-imagine-(?!image)/,
    /xb-sora/,
    /me-kuaile/,
  ].some((marker) => marker.test(value));
}

/** 音频模型(语音合成 / 音色克隆 / 音乐生成)也必须单独归类，避免拉取结果污染图片模型。 */
export function isAudioModelName(model: string): boolean {
  const value = model.trim().toLowerCase();
  if (!value || isVideoGenerationModelName(value)) {
    return false;
  }
  return [
    // 语音合成 / 克隆 / 音频与音乐生成：tts-1-hd、speech-2.8、voice-clone、music、suno...
    // eleven_* 是 ElevenLabs 全家桶(TTS/music/sound-effects), indextts 是国内 TTS,
    // 名字里没有 tts/speech 边界, 必须显式列出, 否则保存平台时会被启发式丢掉。
    /(?:^|[-_./])(?:tts|speech|voice|voiceclone|audio|music|suno|mureka|whisper|asr|elevenlabs|eleven|vocoder|cosyvoice|indextts|sound)(?:[-_./]|\d|$)/,
    /(?:^|[-_./])ace[-_]?step(?:[-_./]|\d|$)/,
    /(?:^|[-_./])fish[-_]?audio(?:[-_./]|\d|$)/,
    // gpt-4o-audio-preview / qwen-audio 这类「模型名+audio」写法
    /(?:gpt-\d+o?|qwen\d?|doubao|step)[-_]?audio/,
  ].some((marker) => marker.test(value));
}

/** 自定义 AI 平台(OpenAI 兼容),参考 Infinite Canvas 的 API 设置写法 */
/** Classify a model id as a chat-completion LLM (excludes image/video/audio generators). */
export function isChatCompletionModelName(model: string): boolean {
  const value = model.trim().toLowerCase();
  if (!value || isVideoGenerationModelName(value) || isAudioModelName(value)) {
    return false;
  }
  const imageMarker =
    /gpt-image|dall-?e|imagen|midjourney|stable[- ]?diffusion|sdxl|\bflux\b|nano[- ]?banana|\bbanana\b|seedream|z-image|qwen-image|tongyi[- ]image|image[- ]?(gen|edit|generation)|\bimage\b/i;
  if (imageMarker.test(value)) {
    return false;
  }
  // 末尾这批是**转售平台的代号前缀**, 名字里根本不出现厂商名:
  //   灵柯AI(api.lk888.ai) 把 GPT 写成 `tt-`、Gemini 写成 `gk-` / `gem-`、
  //   Sonnet 写成 `sn-`、Opus 写成 `op-`, 另有 `hk-` / `fb-` 两条自营线;
  //   `mimo`(小米) / `step`(阶跃) 是正常厂商名, 此前也漏了。
  // 少了它们, 「拉取模型 → 对话」筛不出这些模型, 而图片那条兜底分支
  // (`!视频 && !音频 && !chat`) 又会把它们当图片收进去 —— 表现就是
  // 「对话模型跑到图片里、对话那边一个都拉不到」。
  // 带 image / video / audio 字样的仍由上面的前置判断拦下(tt-image-2 / gk-video-3 /
  // gem-2.5-tts 都不会被这里抢走)。
  const llmMarker =
    /(?:^|[-_/])(gpt|o[1-4]|claude|codex|gemini|deepseek|glm|chatglm|llama|mistral|mixtral|qwen[23]?|kimi|moonshot|doubao|hunyuan|ernie|spark|baichuan|abab|phi|falcon|vicuna|wizard|openchat|hermes|nemotron|granite|olmo|jamba|command|nova|titan|minimax|groq|grok|mimo|step|stepfun|tt|gk|gem|sn|op|hk|fb)(?=[-_.0-9]|$)|gpt-|claude-|codex-|gemini-|deepseek-|glm-|llama-|kimi|moonshot|doubao/i;
  return llmMarker.test(value);
}

export interface CustomApiProvider {
  id: string;
  name: string;
  baseUrl: string;
  apiKey: string;
  models: string[];
  /** 视频生成模型：与图像模型分开，避免在图片节点中误选。 */
  videoModels: string[];
  /** 音频模型（语音合成 / 音色克隆 / 音乐生成）：与图片模型分开，避免下拉里混入 TTS。 */
  audioModels: string[];
  /** Chat LLM models for text tasks. */
  chatModels: string[];
  createdAt: number;
  /** 请求模式: sync=同步等待平台返回图片; async=提交后轮询任务状态 */
  requestMode: 'sync' | 'async';
  /** 接口协议: images=/v1/images/generations; responses=/v1/responses; chat=/v1/chat/completions(gpt-image 中转平台常用) */
  protocol: 'images' | 'responses' | 'chat';
  /** Images 协议的参考图字段: 大多数中转平台用 image, 原生 GPT Image 用 input_image, 知鸟 AI 用 images(纯数组), 字子动画用 reference_images(对象数组)。 */
  referenceImageField: 'image' | 'input_image' | 'images' | 'reference_images';
  /** 参考图编码: auto 按字段选择, 也可显式指定纯 Base64 / data URL / URL。 */
  referenceImageEncoding: 'auto' | 'data_url' | 'raw_base64' | 'url';
  /** Images 协议的图生图传输方式。auto 使用平台/模型专用适配，默认保持 generations JSON。 */
  imageTransport: 'auto' | 'generations_json' | 'edits_multipart' | 'apimart_json';
  /** 需要公网参考素材的视频模型可使用的上传接口完整 URL。 */
  referenceAssetUploadUrl?: string;
  /** 参考素材上传接口的 Bearer 令牌，仅保存在本机设置。 */
  referenceAssetUploadToken?: string;
  /** 平台同步的官方模型价格，单位为 CNY 元；用户手动价格保存在 customModelPrices 中并优先显示。 */
  modelPrices?: Record<string, number>;
  capabilities?: CustomApiCapabilities;
  /**
   * 上一次从推荐预设同步视频模型时, 预设的 `videoModelsRevision`。
   *
   * 平台添加后 `videoModels` 就与预设脱钩了(用户可能手改过), 预设后来新增的端点
   * 在老配置里根本看不到。启动时按这个号判断要不要补(见 `syncRecommendedVideoModels`):
   * 小于预设当前值 = 有新增端点待追加; 大于等于 = 已对齐, 此后用户的增删不再被覆盖。
   */
  presetVideoModelsRevision?: number;
  /** 上一次从推荐预设同步音频模型时的版本号。 */
  presetAudioModelsRevision?: number;
  /** 上一次从推荐预设同步对话模型时的版本号。 */
  presetChatModelsRevision?: number;
}

/**
 * 音色是怎么来的 —— 决定「重新克隆 / 重新设计」这类操作能不能做, 以及要不要显示价钱。
 *
 * - `clone`:  从参考样音复刻(voice-clone), 一次性音色费
 * - `design`: 由文字描述生成(voice-design), 一次性音色费
 * - `preset`: 服务商预置音色(如 MMX 的 `female-tianmei`), 不花钱
 * - `builtin`: 客户端内置音色名(如 `alloy`), 不花钱
 */
export type VoiceProfileSource = 'clone' | 'design' | 'preset' | 'builtin';

/**
 * 音色的就绪状态 —— 照抄平台声纹库的状态机:
 * `activating`(激活中, 稍后可用) → `ready`; `expired`(已失效, 需重新上传样本克隆)。
 */
export type VoiceProfileStatus = 'activating' | 'ready' | 'expired';

/** 本地保存的音色档案。样音保存在应用素材目录，设置里仅保存其路径。 */
export interface SavedVoiceProfile {
  id: string;
  name: string;
  /** 创建该音色时使用的渠道；空值表示可跨渠道尝试。 */
  providerId?: string;
  /**
   * 音色 ID。
   *
   * 2026-09-20 起语义收紧: 对 MiniMax 海螺链路, 这必须是**真实的 `voice_id`** ——
   * 由客户端在发请求前生成(见 `generateMmxVoiceId`)、或平台回填, 直接喂给
   * `speech-2.8` 的 `voice` 参数。以前这里存的是本地下拉的音色名(默认 `alloy`),
   * 那是「假克隆」: 服务端从未见过这个音色。
   */
  voiceId: string;
  /** 音色来源。老数据没有这个字段时按「有样音算克隆, 否则算内置」推断。 */
  source?: VoiceProfileSource;
  /**
   * 所属语音家族(如 `speech-2.8`)。
   *
   * 平台按家族隔离音色 —— 别的家族的语音模型用不了这个声纹(文档 `familyMismatchHint`:
   * 「你的克隆音色属于其它语音家族，当前模型无法使用」)。留着它才能在界面上提前拦住。
   */
  family?: string;
  /** 声音克隆的参考样音，本地路径或公网 URL。 */
  referenceAudio?: string;
  /** 音色设计的描述词, 留痕以便「重新设计」。 */
  designPrompt?: string;
  /** 试听音频(设计接口直接返回; 克隆则来自首次合成)。 */
  previewAudio?: string;
  status?: VoiceProfileStatus;
  emotion?: string;
  createdAt: number;
}

/**
 * 本地保存的「歌手音色」—— 知鸟 Suno 的 `persona_id`。
 *
 * 与 `SavedVoiceProfile`（语音合成用的 sound profile）是**两套资产**:
 * 那个给 TTS 念文本, 这个给 Suno 唱歌。混在一个列表里会让音乐台的歌手音色下拉
 * 出现一堆念不出歌的 voice_id。所以单开一份, 随本机设置持久化。
 */
export interface SavedSunoPersona {
  /** 平台返回的 persona_id。同时也是本列表的唯一键。 */
  id: string;
  name: string;
  /** 产出它的渠道(便于换平台后提示不兼容)。 */
  providerId?: string;
  /** 来源曲子的 clip —— 留痕, 方便「这是从哪首存的」。 */
  sourceClipId?: string;
  createdAt: number;
}

export type CustomApiRequestMode = CustomApiProvider['requestMode'];
export type CustomApiProtocol = CustomApiProvider['protocol'];
export type CustomApiReferenceImageField = CustomApiProvider['referenceImageField'];
export type CustomApiReferenceImageEncoding = CustomApiProvider['referenceImageEncoding'];
export type CustomApiImageTransport = CustomApiProvider['imageTransport'];

/** 自定义平台在模型/密钥体系里的 provider id 前缀 */
export const CUSTOM_API_PROVIDER_PREFIX = 'custom:';
export function buildCustomProviderId(customApiId: string): string {
  return `${CUSTOM_API_PROVIDER_PREFIX}${customApiId}`;
}
export function buildCustomModelId(customApiId: string, model: string): string {
  return `${buildCustomProviderId(customApiId)}/${model}`;
}

interface SettingsState {
  isHydrated: boolean;
  apiKeys: ProviderApiKeys;
  customApis: CustomApiProvider[];
  /** 用户保存的音色库，随本机设置持久化。 */
  voiceProfiles: SavedVoiceProfile[];
  /** 用户保存的歌手音色库（Suno persona），随本机设置持久化。 */
  sunoPersonas: SavedSunoPersona[];
  /**
   * 用户自己导入的 RunningHub「AI 应用」（在节点里粘一份 curl 生成）。
   *
   * 和内置目录分开存：内置目录随代码走、跟着版本更新；这一份是本机的，
   * 换版本不会覆盖，也不会因为平台下架而消失。
   */
  customRhApps: RunningHubApp[];
  /**
   * 用户自定义的提示词模版（「提示词模版」按钮里除内置项之外的那部分）。
   *
   * 只存用户自己保存的条目；内置模版随代码走（见 `apps/promptTemplates.ts`），
   * 两者在 UI 里由 `mergePromptTemplates` 合并。随本机设置持久化。
   */
  promptTemplates: PromptTemplate[];
  /**
   * 收藏（置顶）的 AI 应用 id。
   *
   * 只存 id：应用本身可能在 `customRhApps` 里被删掉、也可能随版本改标题，
   * 存整份快照只会留下一条点不开的幽灵卡片。找不到 id 时就当没收藏。
   */
  favoriteRhAppIds: string[];
  /**
   * 官方系统音色的本地试听缓存（voice_id → 音频路径）。
   *
   * 官方音色库里 44 条 legacy 音色没有官方试听 MP3 —— 但只要用它合成过一次，生成结果
   * 本来就落了盘，直接把那份音频记下来当试听。这样 legacy 音色在用过一次之后，下拉里
   * 也有可点的试听键，不用每次都靠「先生成一段」来听效果。随本机设置持久化。
   */
  systemVoicePreviews: Record<string, string>;
  /**
   * 「各模型最后一次选用的音色」（模型 id → 音色 id）。
   *
   * 节点自己的 `voiceByModel` 只记一个节点内的切换；这里是**全局**的那份 —— 新建音频
   * 节点时默认带出上次用过的音色，而不是每次都从空开始重挑。随本机设置持久化。
   */
  lastVoiceByModel: Record<string, string>;
  cinematicAiSelection: CinematicAiSelection;
  /** 文本节点「AI修改」最后一次使用的 Chat 模型；独立于提示词工作室记忆。 */
  textNodeAiSelection: CinematicAiSelection;
  jimengCli: JimengCliSettings;
  /** 即梦 CLI 自动检测/安装状态（运行时内存态，不随设置持久化）。 */
  jimengCliAutoInstallStatus: JimengCliAutoInstallStatus;
  grsaiNanoBananaProModel: string;
  hideProviderGuidePopover: boolean;
  downloadPresetPaths: string[];
  useUploadFilenameAsNodeTitle: boolean;
  storyboardGenKeepStyleConsistent: boolean;
  storyboardGenDisableTextInImage: boolean;
  storyboardGenAutoInferEmptyFrame: boolean;
  ignoreAtTagWhenCopyingAndGenerating: boolean;
  enableStoryboardGenGridPreviewShortcut: boolean;
  showStoryboardGenAdvancedRatioControls: boolean;
  showNodePrice: boolean;
  priceDisplayCurrencyMode: PriceDisplayCurrencyMode;
  usdToCnyRate: number;
  preferDiscountedPrice: boolean;
  grsaiCreditTierId: GrsaiCreditTierId;
  uiRadiusPreset: UiRadiusPreset;
  themeTonePreset: ThemeTonePreset;
  accentColor: string;
  canvasEdgeRoutingMode: CanvasEdgeRoutingMode;
  /** 节点拖拽磁吸网格开关 */
  snapToGrid: boolean;
  autoCheckAppUpdateOnLaunch: boolean;
  enableUpdateDialog: boolean;
  /** 最近一次使用的图片生成模型 id(新建 AI 图片节点默认选中) */
  lastImageModelId: string | null;
  /** 最近一次使用的图片分辨率(新建 AI 图片节点默认选中); 当前模型不支持时回退默认值。 */
  lastImageSize: string | null;
  /** 最近一次使用的图片宽高比(新建 AI 图片节点默认选中); `auto` 表示交给模型决定。 */
  lastImageAspectRatio: string | null;
  /** 最近一次选择的视频生成时长；AI 视频和即梦 CLI 新节点共用。 */
  lastVideoDuration: number;
  /** 最近一次使用的视频模型 id(新建 AI 视频节点默认选中); 模型已不存在时回退默认模型。 */
  lastVideoModelId: string | null;
  /** 最近一次使用的视频宽高比(新建节点默认选中); 当前模型不支持时回退模型默认值。 */
  lastVideoAspectRatio: string | null;
  /** 最近一次使用的视频分辨率(新建节点默认选中); 当前模型不支持时回退模型默认值。 */
  lastVideoResolution: string | null;
  /** 用户为 AI 图片/视频模型设置的价格覆盖，key 为模型唯一 ID。 */
  customModelPrices: Record<string, string>;
  /** 已实际成功生成过的模型，供拉取模型列表标记为可用。 */
  usableModelIds: string[];
  /**
   * 扒剧本上一次选用的模型（`custom:<apiId>/<model>` 或 `recommended:<id>/<model>`）。
   * 记住它是为了「关掉页面再打开不用重新选模型」。
   *
   * 「扒视频」拆成视觉 + 音频两段之后，这里退化为**视觉模型**的兼容位：
   * 新写入一律走 `pajubenVisionModelKey`，读取时两者任一为空都回落到另一个，
   * 老用户的既有选择不会因为这次拆分而凭空消失。
   */
  pajubenModelKey: string | null;
  /** 「扒视频」第 1 步（画面识别）用的视觉模型 key；为空时回落到 `pajubenModelKey`。 */
  pajubenVisionModelKey: string | null;
  /** 「扒视频」第 2 步（听写台词与音效）用的音频模型 key；必须与视觉模型分开选。 */
  pajubenAudioModelKey: string | null;
  /**
   * 「扒视频」画质档位(fast / standard / fine)。
   * 决定 fps、画面清晰度与每集帧数上限；快速模式与工作台共用，默认 standard。
   */
  pajubenQualityTier: PajubenQualityTier;
  setPajubenModelKey: (key: string | null) => void;
  setPajubenVisionModelKey: (key: string | null) => void;
  setPajubenAudioModelKey: (key: string | null) => void;
  setPajubenQualityTier: (tier: PajubenQualityTier) => void;
  setProviderApiKey: (providerId: string, key: string) => void;
  setJimengCliExecutable: (executable: string) => void;
  setJimengCliAutoInstallStatus: (status: JimengCliAutoInstallStatus) => void;
  addCustomApi: (input: Omit<CustomApiProvider, 'id' | 'createdAt'>) => CustomApiProvider;
  updateCustomApi: (id: string, patch: Partial<Omit<CustomApiProvider, 'id'>>) => void;
  removeCustomApi: (id: string) => void;
  /**
   * 把推荐预设里**新增**的视频端点补进已添加的平台(只追加, 不删除、不重排)。
   *
   * 平台一旦被添加, 它的模型列表就与预设脱钩了, 预设后来的更新老用户拿不到。
   * 启动时调一次即可 —— 已对齐的平台是 no-op, 不会反复写盘。
   */
  syncRecommendedVideoModels: () => void;
  /** 把推荐预设新增的音频模型追加到已添加的平台，保留用户已有模型。 */
  syncRecommendedAudioModels: () => void;
  /** 把推荐预设新增的对话模型追加到已添加的平台，保留用户已有模型。 */
  syncRecommendedChatModels: () => void;
  saveVoiceProfile: (profile: Omit<SavedVoiceProfile, 'id' | 'createdAt'> & Partial<Pick<SavedVoiceProfile, 'id' | 'createdAt'>>) => SavedVoiceProfile;
  /** 记下某个官方系统音色的本地试听音频（首次用该音色合成成功后调用）。 */
  saveSystemVoicePreview: (voiceId: string, audio: string) => void;
  /** 记下某模型最后一次选用的音色（选了非空音色时调用；空值不覆盖旧记忆）。 */
  rememberLastVoice: (modelId: string, voice: string) => void;
  removeVoiceProfile: (id: string) => void;
  /** 记住一个歌手音色（同一个 persona_id 覆盖更新，不重复入列）。 */
  saveSunoPersona: (persona: Omit<SavedSunoPersona, 'id' | 'createdAt'> & Partial<Pick<SavedSunoPersona, 'id' | 'createdAt'>>) => SavedSunoPersona;
  removeSunoPersona: (id: string) => void;
  /** 保存/覆盖一个自定义 AI 应用（同一 webappId 覆盖更新）。 */
  upsertCustomRhApp: (app: RunningHubApp) => void;
  removeCustomRhApp: (appId: string) => void;
  /** 把一段提示词存成用户模版，返回落地后的模版（名字为空时自动编号）。 */
  savePromptTemplate: (name: string, content: string) => PromptTemplate | null;
  deletePromptTemplate: (id: string) => void;
  /** 点亮/取消收藏。收藏的应用在图库里置顶。 */
  toggleFavoriteRhApp: (appId: string) => void;
  setCinematicAiSelection: (selection: CinematicAiSelection) => void;
  setTextNodeAiSelection: (selection: CinematicAiSelection) => void;
  setGrsaiNanoBananaProModel: (model: string) => void;
  setHideProviderGuidePopover: (hide: boolean) => void;
  setDownloadPresetPaths: (paths: string[]) => void;
  setUseUploadFilenameAsNodeTitle: (enabled: boolean) => void;
  setStoryboardGenKeepStyleConsistent: (enabled: boolean) => void;
  setStoryboardGenDisableTextInImage: (enabled: boolean) => void;
  setStoryboardGenAutoInferEmptyFrame: (enabled: boolean) => void;
  setIgnoreAtTagWhenCopyingAndGenerating: (enabled: boolean) => void;
  setEnableStoryboardGenGridPreviewShortcut: (enabled: boolean) => void;
  setShowStoryboardGenAdvancedRatioControls: (enabled: boolean) => void;
  setShowNodePrice: (enabled: boolean) => void;
  setPriceDisplayCurrencyMode: (mode: PriceDisplayCurrencyMode) => void;
  setUsdToCnyRate: (rate: number) => void;
  setPreferDiscountedPrice: (enabled: boolean) => void;
  setGrsaiCreditTierId: (tierId: GrsaiCreditTierId) => void;
  setUiRadiusPreset: (preset: UiRadiusPreset) => void;
  setThemeTonePreset: (preset: ThemeTonePreset) => void;
  setAccentColor: (color: string) => void;
  setCanvasEdgeRoutingMode: (mode: CanvasEdgeRoutingMode) => void;
  setSnapToGrid: (enabled: boolean) => void;
  setAutoCheckAppUpdateOnLaunch: (enabled: boolean) => void;
  setEnableUpdateDialog: (enabled: boolean) => void;
  setLastImageModelId: (modelId: string | null) => void;
  setLastImageSize: (size: string | null) => void;
  setLastImageAspectRatio: (aspectRatio: string | null) => void;
  setLastVideoDuration: (duration: number) => void;
  setLastVideoModelId: (modelId: string | null) => void;
  setLastVideoAspectRatio: (aspectRatio: string | null) => void;
  setLastVideoResolution: (resolution: string | null) => void;
  setCustomModelPrice: (modelId: string, price: string | null) => void;
  markModelAvailable: (modelId: string) => void;
}

const SETTINGS_STORAGE_KEY = 'settings-storage';

// Zustand's persist middleware supports async storage. Desktop builds use the
// unified SQLite database; browser previews retain localStorage as a fallback.
const settingsStorage = {
  getItem: async (name: string): Promise<string | null> => {
    if (isTauri()) {
      const stored = await loadAppSetting(name).catch(() => null);
      if (stored !== null) {
        if (typeof localStorage !== 'undefined') localStorage.removeItem(name);
        return stored;
      }

      const legacy = typeof localStorage !== 'undefined' ? localStorage.getItem(name) : null;
      if (legacy !== null) {
        try {
          await saveAppSetting(name, legacy);
          localStorage.removeItem(name);
        } catch {
          // Keep the legacy copy if SQLite is temporarily unavailable.
        }
      }
      return legacy;
    }
    return typeof localStorage !== 'undefined' ? localStorage.getItem(name) : null;
  },
  setItem: async (name: string, value: string): Promise<void> => {
    if (isTauri()) {
      try {
        await saveAppSetting(name, value);
        return;
      } catch {
        // Development/webview fallback; never lose a settings update.
      }
    }
    if (typeof localStorage !== 'undefined') localStorage.setItem(name, value);
  },
  removeItem: async (name: string): Promise<void> => {
    if (isTauri()) {
      await deleteAppSetting(name).catch(() => undefined);
    }
    if (typeof localStorage !== 'undefined') localStorage.removeItem(name);
  },
};

const HEX_COLOR_PATTERN = /^#?[0-9a-fA-F]{6}$/;

function normalizeHexColor(input: string): string {
  const trimmed = input.trim();
  if (!HEX_COLOR_PATTERN.test(trimmed)) {
    return '#3B82F6';
  }
  return trimmed.startsWith('#') ? trimmed.toUpperCase() : `#${trimmed.toUpperCase()}`;
}

function normalizeApiKey(input: string): string {
  return input.trim();
}

function normalizePriceDisplayCurrencyMode(
  input: PriceDisplayCurrencyMode | string | null | undefined
): PriceDisplayCurrencyMode {
  return PRICE_DISPLAY_CURRENCY_MODES.includes(input as PriceDisplayCurrencyMode)
    ? (input as PriceDisplayCurrencyMode)
    : 'auto';
}

function normalizeUsdToCnyRate(input: number | string | null | undefined): number {
  const numeric = typeof input === 'number' ? input : Number(input);
  if (!Number.isFinite(numeric) || numeric <= 0) {
    return 7.2;
  }

  return Math.min(100, Math.max(0.01, Math.round(numeric * 100) / 100));
}

function normalizeGrsaiCreditTierId(
  input: GrsaiCreditTierId | string | null | undefined
): GrsaiCreditTierId {
  switch (input) {
    case 'tier-10':
    case 'tier-20':
    case 'tier-49':
    case 'tier-99':
    case 'tier-499':
    case 'tier-999':
      return input;
    default:
      return DEFAULT_GRSAI_CREDIT_TIER_ID;
  }
}

function normalizeGrsaiNanoBananaProModel(input: string | null | undefined): string {
  const trimmed = (input ?? '').trim().toLowerCase();
  if (trimmed === DEFAULT_GRSAI_NANO_BANANA_PRO_MODEL || trimmed.startsWith('nano-banana-pro-')) {
    return trimmed;
  }
  return DEFAULT_GRSAI_NANO_BANANA_PRO_MODEL;
}

function normalizeCanvasEdgeRoutingMode(
  input: CanvasEdgeRoutingMode | string | null | undefined
): CanvasEdgeRoutingMode {
  if (input === 'orthogonal' || input === 'smartOrthogonal' || input === 'spline') {
    return input;
  }
  return 'spline';
}

function normalizeVideoDuration(value: number | string | null | undefined): number {
  const duration = Math.round(Number(value));
  return Number.isFinite(duration) ? Math.min(30, Math.max(1, duration)) : 5;
}

/** 可空的"上次使用"记忆值(模型 id / 宽高比 / 分辨率): 去空白, 空串归一为 null。 */
function normalizeOptionalSettingString(value: string | null | undefined): string | null {
  const trimmed = (value ?? '').trim();
  return trimmed ? trimmed : null;
}

function normalizeApiKeys(input: ProviderApiKeys | null | undefined): ProviderApiKeys {
  if (!input) {
    return {};
  }

  return Object.entries(input).reduce<ProviderApiKeys>((acc, [providerId, key]) => {
    const normalizedProviderId = providerId.trim();
    if (!normalizedProviderId) {
      return acc;
    }

    acc[normalizedProviderId] = normalizeApiKey(key);
    return acc;
  }, {});
}

function normalizeUsableModelIds(input: unknown): string[] {
  if (!Array.isArray(input)) {
    return [];
  }
  return Array.from(new Set(
    input
      .filter((modelId): modelId is string => typeof modelId === 'string')
      .map((modelId) => modelId.trim())
      .filter(Boolean)
  )).slice(-500);
}

function normalizeCustomModelPrices(input: unknown): Record<string, string> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return {};
  }

  return Object.entries(input as Record<string, unknown>).reduce<Record<string, string>>(
    (result, [modelId, price]) => {
      const normalizedModelId = modelId.trim();
      const normalizedPrice = typeof price === 'string' ? price.trim() : '';
      if (normalizedModelId && normalizedPrice) {
        result[normalizedModelId] = normalizedPrice;
      }
      return result;
    },
    {},
  );
}

function normalizeOfficialModelPrices(input: unknown): Record<string, number> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return {};
  return Object.entries(input as Record<string, unknown>).reduce<Record<string, number>>(
    (result, [modelId, price]) => {
      const normalizedModelId = modelId.trim();
      const numericPrice = typeof price === 'number' ? price : Number(price);
      if (normalizedModelId && Number.isFinite(numericPrice) && numericPrice >= 0) {
        result[normalizedModelId] = numericPrice;
      }
      return result;
    },
    {},
  );
}

function normalizeJimengCliSettings(input: unknown): JimengCliSettings {
  const executable =
    input && typeof input === 'object' && 'executable' in input
      ? String((input as { executable?: unknown }).executable ?? '').trim()
      : '';

  return {
    executable: executable.slice(0, 512) || DEFAULT_JIMENG_CLI_EXECUTABLE,
  };
}

function normalizeCustomApiCapabilities(input: unknown): CustomApiCapabilities | undefined {
  if (!input || typeof input !== 'object') return undefined;
  const value = input as Record<string, unknown>;
  const protocol = value.imageProtocol;
  const field = value.imageReferenceField;
  const imageEncoding = value.imageReferenceEncoding;
  const imageTransport = value.imageTransport;
  const videoEncoding = value.videoReferenceEncoding;
  const taskProtocol = value.taskProtocol;
  const videoTransport = value.videoTransport;
  // 逐模型覆盖表: 只保留白名单里的协议, 其余静默丢弃(与 videoTransport 同一条判据)。
  const rawTransports = value.videoTransports;
  const videoTransports =
    rawTransports && typeof rawTransports === 'object' && !Array.isArray(rawTransports)
      ? Object.fromEntries(
          Object.entries(rawTransports as Record<string, unknown>).filter(
            (entry): entry is [string, NonNullable<CustomApiCapabilities['videoTransport']>] =>
              typeof entry[1] === 'string' &&
              Object.prototype.hasOwnProperty.call(VIDEO_TRANSPORT_SET, entry[1])
          )
        )
      : undefined;
  return {
    detectedAt: typeof value.detectedAt === 'number' ? value.detectedAt : Date.now(),
    detectionSource: value.detectionSource === 'manual' ? 'manual' : 'probe',
    confidence: value.confidence === 'high' ? 'high' : 'low',
    imageProtocol: protocol === 'responses' || protocol === 'images' || protocol === 'chat' ? protocol : 'unknown',
    imageReferenceField: field === 'input_image' || field === 'image' || field === 'image_urls' || field === 'images' ? field : 'unknown',
    imageReferenceEncoding: imageEncoding === 'data_url' || imageEncoding === 'raw_base64' || imageEncoding === 'url' || imageEncoding === 'multipart'
      ? imageEncoding
      : 'unknown',
    imageTransport: imageTransport === 'generations_json' || imageTransport === 'edits_multipart' || imageTransport === 'apimart_json'
      ? imageTransport
      : 'unknown',
    videoSubmitPath: typeof value.videoSubmitPath === 'string' ? value.videoSubmitPath : '/v1/videos/generations',
    videoQueryPath: typeof value.videoQueryPath === 'string' ? value.videoQueryPath : '/v1/videos/generations/{taskId}',
    videoReferenceEncoding: videoEncoding === 'data_url' || videoEncoding === 'raw_base64' || videoEncoding === 'url' || videoEncoding === 'multipart'
      ? videoEncoding
      : 'unknown',
    taskProtocol: taskProtocol === 'unknown' ? 'unknown' : 'generic',
    ...(typeof videoTransport === 'string' && Object.prototype.hasOwnProperty.call(VIDEO_TRANSPORT_SET, videoTransport)
      ? { videoTransport: videoTransport as NonNullable<CustomApiCapabilities['videoTransport']> }
      : {}),
    ...(videoTransports && Object.keys(videoTransports).length > 0
      ? { videoTransports: videoTransports as Record<string, NonNullable<CustomApiCapabilities['videoTransport']>> }
      : {}),
  };
}

/**
 * 归一化平台配置(加载 / 保存 / 同步时都走这里)。
 *
 * 除了补默认值, 它还负责**把放错桶的模型归位**: `models` 里混进来的视频 / 音频 /
 * 对话模型会被移到各自的清单里。这一步对老配置尤其重要 —— 旧版分类器认不出转售
 * 平台的代号, 错位的数据已经落盘了, 光修分类器不迁移, 用户那边仍旧是错的。
 */
export function normalizeCustomApis(input: unknown): CustomApiProvider[] {
  if (!Array.isArray(input)) {
    return [];
  }

  return input
    .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object')
    .map((item) => {
      const explicitVideoModels = Array.isArray(item.videoModels)
        ? item.videoModels.map((model) => String(model).trim()).filter(Boolean)
        : [];
      const configuredModels = Array.isArray(item.models)
        ? item.models.map((model) => String(model).trim()).filter(Boolean)
        : [];
      // 灵柯的 `kling-v3` / `kling-v3-omni` 平台登记的是**图片**模型, 名字却会被
      // 通用的 kling 视频规则抓走 —— 结果进视频清单后在 media 提交时被当视频
      // 任务处理, 图片下拉里根本选不到。按平台(而非全局)做例外, 避免误伤别家
      // 真名叫 kling-v3 的视频模型。
      const lingkeProvider = isLingkeBaseUrl(String(item.baseUrl ?? ''));
      const isLingkeImageOnly = (model: string) =>
        lingkeProvider && LINGKE_IMAGE_NAME_OVERRIDES.includes(model.trim().toLowerCase());
      const videoModels = Array.from(new Set([
        ...explicitVideoModels.filter((model) => !isLingkeImageOnly(model)),
        ...configuredModels.filter((model) => !isLingkeImageOnly(model) && isVideoGenerationModelName(model)),
      ]));
      const chatModels = Array.from(new Set([
        ...(Array.isArray(item.chatModels)
          ? item.chatModels.map((model) => String(model).trim()).filter(Boolean)
          : []),
        // 存量修复: 旧版分类器认不出转售平台的代号(tt-* / gk-* / gem-* / mimo-* …),
        // 「拉取模型」时把它们塞进了 models(图片) 里。这里在加载时把明确是对话的
        // 挪回 chatModels —— 否则代码修好了, 用户库里的错位数据还是老样子,
        // 对话下拉里依旧只有一两个模型。图片模型带 image / banana / seedream 字样,
        // 已被 isChatCompletionModelName 的 imageMarker 排除, 不会被误挪。
        ...configuredModels.filter(isChatCompletionModelName),
      ]));
      const audioModels = Array.from(new Set([
        ...(Array.isArray(item.audioModels)
          ? item.audioModels.map((model) => String(model).trim()).filter(Boolean)
          : []),
        ...configuredModels.filter(isAudioModelName),
      ]));
      const videoModelIds = new Set(videoModels.map((model) => model.toLowerCase()));
      const audioModelIds = new Set(audioModels.map((model) => model.toLowerCase()));
      const chatModelIds = new Set(chatModels.map((model) => model.toLowerCase()));
      const models = configuredModels.filter(
        (model) =>
          // 平台登记成图片、名字却像视频的那两个, 直接留在图片清单里
          isLingkeImageOnly(model)
          || (!videoModelIds.has(model.toLowerCase())
            && !audioModelIds.has(model.toLowerCase())
            && !chatModelIds.has(model.toLowerCase())
            && !isVideoGenerationModelName(model)
            && !isAudioModelName(model)
            && !isChatCompletionModelName(model))
      );

      return {
        id: String(item.id ?? '').trim(),
        name: String(item.name ?? '').trim(),
        baseUrl: String(item.baseUrl ?? '').trim().replace(/\/+$/, ''),
        apiKey: normalizeApiKey(String(item.apiKey ?? '')),
        models,
        videoModels,
        audioModels,
        chatModels,
        createdAt: typeof item.createdAt === 'number' ? item.createdAt : Date.now(),
        // Older builds silently assigned async to every custom platform even
        // though the UI had no async selector. Migrate that legacy value to
        // sync; async must be explicitly reintroduced with a known query URL.
        requestMode: 'sync' as const,
        protocol:
          item.protocol === 'responses'
            ? ('responses' as const)
            : item.protocol === 'chat' || item.protocol === 'chat/completions' || item.protocol === 'chat_completions'
              ? ('chat' as const)
              : ('images' as const),
        referenceImageField:
          item.referenceImageField === 'input_image'
            ? ('input_image' as const)
            : item.referenceImageField === 'images'
              ? ('images' as const)
              : item.referenceImageField === 'reference_images'
                ? ('reference_images' as const)
                : ('image' as const),
        referenceImageEncoding:
          item.referenceImageEncoding === 'raw_base64' || item.referenceImageEncoding === 'url' || item.referenceImageEncoding === 'data_url'
            ? (item.referenceImageEncoding as 'raw_base64' | 'url' | 'data_url')
            : ('auto' as const),
        imageTransport:
          item.imageTransport === 'generations_json'
          || item.imageTransport === 'edits_multipart'
          || item.imageTransport === 'apimart_json'
            ? (item.imageTransport as 'generations_json' | 'edits_multipart' | 'apimart_json')
            : ('auto' as const),
        referenceAssetUploadUrl: String(item.referenceAssetUploadUrl ?? '').trim().replace(/\/+$/, '') || undefined,
        referenceAssetUploadToken: String(item.referenceAssetUploadToken ?? '').trim() || undefined,
        modelPrices: normalizeOfficialModelPrices(item.modelPrices),
        capabilities: normalizeCustomApiCapabilities(item.capabilities),
        // 这个号决定「预设新增的端点要不要补进本平台」。它是唯一一个**必须**透传的
        // 同步游标 —— 丢一次就会让用户已删掉的预设端点被反复加回来。
        presetVideoModelsRevision:
          typeof item.presetVideoModelsRevision === 'number' &&
          Number.isFinite(item.presetVideoModelsRevision)
            ? item.presetVideoModelsRevision
            : undefined,
        presetAudioModelsRevision:
          typeof item.presetAudioModelsRevision === 'number' && Number.isFinite(item.presetAudioModelsRevision)
            ? item.presetAudioModelsRevision
            : undefined,
        presetChatModelsRevision:
          typeof item.presetChatModelsRevision === 'number' && Number.isFinite(item.presetChatModelsRevision)
            ? item.presetChatModelsRevision
            : undefined,
      };
    })
    .filter((item) => item.id && item.name && item.baseUrl);
}

const VOICE_PROFILE_SOURCES: VoiceProfileSource[] = ['clone', 'design', 'preset', 'builtin'];
const VOICE_PROFILE_STATUSES: VoiceProfileStatus[] = ['activating', 'ready', 'expired'];

function normalizeVoiceProfileSource(value: unknown, hasReferenceAudio: boolean): VoiceProfileSource {
  const normalized = String(value ?? '').trim().toLowerCase();
  const hit = VOICE_PROFILE_SOURCES.find((candidate) => candidate === normalized);
  if (hit) return hit;
  // 老数据没有 source: 有样音说明是克隆来的, 否则只可能是内置/预置音色名。
  return hasReferenceAudio ? 'clone' : 'builtin';
}

function normalizeVoiceProfileStatus(value: unknown): VoiceProfileStatus {
  const normalized = String(value ?? '').trim().toLowerCase();
  return VOICE_PROFILE_STATUSES.find((candidate) => candidate === normalized) ?? 'ready';
}

function normalizeVoiceProfiles(input: unknown): SavedVoiceProfile[] {
  if (!Array.isArray(input)) return [];
  const seen = new Set<string>();
  return input.flatMap((item) => {
    if (!item || typeof item !== 'object') return [];
    const value = item as Record<string, unknown>;
    const id = String(value.id ?? '').trim();
    const name = String(value.name ?? '').trim();
    const voiceId = String(value.voiceId ?? '').trim();
    if (!id || !name || !voiceId || seen.has(id)) return [];
    seen.add(id);
    const referenceAudio = String(value.referenceAudio ?? '').trim() || undefined;
    return [{
      id,
      name,
      voiceId,
      providerId: String(value.providerId ?? '').trim() || undefined,
      source: normalizeVoiceProfileSource(value.source, Boolean(referenceAudio)),
      family: String(value.family ?? '').trim() || undefined,
      referenceAudio,
      designPrompt: String(value.designPrompt ?? '').trim() || undefined,
      previewAudio: String(value.previewAudio ?? '').trim() || undefined,
      status: normalizeVoiceProfileStatus(value.status),
      emotion: String(value.emotion ?? '').trim() || undefined,
      createdAt: typeof value.createdAt === 'number' ? value.createdAt : Date.now(),
    }];
  }).slice(0, 200);
}

/** 官方系统音色本地试听缓存的归一化：只留「非空 voice_id → 非空路径」的键值对。 */
function normalizeSystemVoicePreviews(input: unknown): Record<string, string> {
  if (!input || typeof input !== 'object') return {};
  const output: Record<string, string> = {};
  for (const [key, value] of Object.entries(input as Record<string, unknown>)) {
    const voiceId = key.trim();
    const audio = String(value ?? '').trim();
    if (voiceId && audio) output[voiceId] = audio;
  }
  return output;
}

/** 「各模型最后音色」记忆的归一化：只留「非空模型 id → 非空音色」的键值对。 */
function normalizeLastVoiceByModel(input: unknown): Record<string, string> {
  if (!input || typeof input !== 'object') return {};
  const output: Record<string, string> = {};
  for (const [key, value] of Object.entries(input as Record<string, unknown>)) {
    const modelId = key.trim();
    const voice = String(value ?? '').trim();
    if (modelId && voice) output[modelId] = voice;
  }
  return output;
}

/** 基于名称生成稳定的自定义平台 id(附加短随机避免重名覆盖) */
function deriveCustomApiId(name: string, existingIds: Set<string>): string {
  const base = name
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fa5]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 24) || 'custom-api';
  let candidate = base;
  const suffix = Math.random().toString(36).slice(2, 6);
  if (existingIds.has(candidate)) {
    candidate = `${base}-${suffix}`;
  }
  return candidate;
}

export function hasConfiguredApiKey(apiKeys: ProviderApiKeys): boolean {
  return getConfiguredApiKeyCount(apiKeys) > 0;
}

export function getConfiguredApiKeyCount(
  apiKeys: ProviderApiKeys,
  providerIds?: readonly string[]
): number {
  const keysToCount = providerIds
    ? providerIds.map((providerId) => apiKeys[providerId] ?? '')
    : Object.values(apiKeys);

  return keysToCount.reduce((count, key) => {
    return normalizeApiKey(key).length > 0 ? count + 1 : count;
  }, 0);
}

export const useSettingsStore = create<SettingsState>()(
  persist(
    (set, get) => ({
      isHydrated: false,
      apiKeys: {},
      customApis: [],
      voiceProfiles: [],
      sunoPersonas: [],
      customRhApps: [],
      promptTemplates: [],
      favoriteRhAppIds: [],
      systemVoicePreviews: {},
      lastVoiceByModel: {},
      cinematicAiSelection: { provider: '', model: '', reasoningEffort: '' },
      textNodeAiSelection: { provider: '', model: '', reasoningEffort: '' },
      jimengCli: { executable: DEFAULT_JIMENG_CLI_EXECUTABLE },
      jimengCliAutoInstallStatus: DEFAULT_JIMENG_CLI_AUTO_INSTALL_STATUS,
      grsaiNanoBananaProModel: DEFAULT_GRSAI_NANO_BANANA_PRO_MODEL,
      hideProviderGuidePopover: false,
      downloadPresetPaths: [],
      useUploadFilenameAsNodeTitle: true,
      storyboardGenKeepStyleConsistent: true,
      storyboardGenDisableTextInImage: true,
      storyboardGenAutoInferEmptyFrame: true,
      ignoreAtTagWhenCopyingAndGenerating: true,
      enableStoryboardGenGridPreviewShortcut: false,
      showStoryboardGenAdvancedRatioControls: false,
      showNodePrice: true,
      priceDisplayCurrencyMode: 'auto',
      usdToCnyRate: 7.2,
      preferDiscountedPrice: false,
      grsaiCreditTierId: DEFAULT_GRSAI_CREDIT_TIER_ID,
      uiRadiusPreset: 'default',
      themeTonePreset: 'neutral',
      accentColor: '#3B82F6',
      canvasEdgeRoutingMode: 'spline',
      snapToGrid: false,
      autoCheckAppUpdateOnLaunch: true,
      enableUpdateDialog: true,
      lastImageModelId: null,
      lastImageSize: null,
      lastImageAspectRatio: null,
      lastVideoDuration: 5,
      lastVideoModelId: null,
      lastVideoAspectRatio: null,
      lastVideoResolution: null,
      customModelPrices: {},
      usableModelIds: [],
      pajubenModelKey: null,
      pajubenVisionModelKey: null,
      pajubenAudioModelKey: null,
      pajubenQualityTier: DEFAULT_PAJUBEN_QUALITY_TIER,
      setPajubenModelKey: (key) =>
        set({ pajubenModelKey: normalizeOptionalSettingString(key) }),
      // 视觉模型同时写老字段：工作台仍按 `pajubenModelKey` 读写，两处选择保持一致。
      setPajubenVisionModelKey: (key) =>
        set({
          pajubenVisionModelKey: normalizeOptionalSettingString(key),
          pajubenModelKey: normalizeOptionalSettingString(key),
        }),
      setPajubenAudioModelKey: (key) =>
        set({ pajubenAudioModelKey: normalizeOptionalSettingString(key) }),
      // 持久化里可能残留脏字符串，非法值一律回落默认档。
      setPajubenQualityTier: (tier) =>
        set({ pajubenQualityTier: isPajubenQualityTier(tier) ? tier : DEFAULT_PAJUBEN_QUALITY_TIER }),
      setProviderApiKey: (providerId, key) =>
        set((state) => ({
          apiKeys: {
            ...state.apiKeys,
            [providerId]: normalizeApiKey(key),
          },
        })),
      setJimengCliExecutable: (executable) =>
        set({ jimengCli: normalizeJimengCliSettings({ executable }) }),
      setJimengCliAutoInstallStatus: (status) => set({ jimengCliAutoInstallStatus: status }),
      addCustomApi: (input) => {
        const existingIds = new Set(get().customApis.map((item) => item.id));
        const id = deriveCustomApiId(input.name, existingIds);
        const entry: CustomApiProvider = {
          ...input,
          id,
          createdAt: Date.now(),
        };
        const customApis = normalizeCustomApis([...get().customApis, entry]);
        set((state) => ({
          customApis,
          apiKeys: {
            ...state.apiKeys,
            [buildCustomProviderId(id)]: normalizeApiKey(input.apiKey),
          },
        }));
        return entry;
      },
      updateCustomApi: (id, patch) => {
        const customApis = get().customApis.map((item) =>
          item.id === id ? { ...item, ...patch } : item
        );
        set((state) => ({
          customApis: normalizeCustomApis(customApis),
          apiKeys:
            patch.apiKey !== undefined
              ? {
                  ...state.apiKeys,
                  [buildCustomProviderId(id)]: normalizeApiKey(patch.apiKey),
                }
              : state.apiKeys,
        }));
      },
      removeCustomApi: (id) => {
        const customApis = get().customApis.filter((item) => item.id !== id);
        set((state) => {
          const nextKeys = { ...state.apiKeys };
          delete nextKeys[buildCustomProviderId(id)];
          return { customApis, apiKeys: nextKeys };
        });
      },
      syncRecommendedVideoModels: () => {
        let changed = false;
        const customApis = get().customApis.map((api) => {
          const resolved = resolveNewRecommendedVideoModels(
            api.baseUrl,
            api.videoModels,
            api.presetVideoModelsRevision
          );
          if (!resolved) return api;
          changed = true;
          return {
            ...api,
            // 只追加, 保留用户手加的端点与原顺序。
            videoModels: resolved.models.length
              ? [...api.videoModels, ...resolved.models]
              : api.videoModels,
            presetVideoModelsRevision: resolved.revision,
          };
        });
        if (!changed) return;
        // 统一过一遍 normalize, 免得增量出来的端点绕开既有的去重与归类。
        set({ customApis: normalizeCustomApis(customApis) });
      },
      syncRecommendedAudioModels: () => {
        let changed = false;
        const customApis = get().customApis.map((api) => {
          const preset = findRecommendedApiByBaseUrl(api.baseUrl);
          const audioModels = preset?.audioModels;
          const revision = preset?.audioModelsRevision;
          if (!audioModels?.length || revision === undefined) return api;
          if (api.presetAudioModelsRevision !== undefined && api.presetAudioModelsRevision >= revision) {
            return api;
          }
          const known = new Set(api.audioModels.map((model) => model.trim().toLowerCase()));
          const added = audioModels.filter((model) => !known.has(model.trim().toLowerCase()));
          changed = true;
          return {
            ...api,
            audioModels: added.length ? [...api.audioModels, ...added] : api.audioModels,
            presetAudioModelsRevision: revision,
          };
        });
        if (!changed) return;
        set({ customApis: normalizeCustomApis(customApis) });
      },
      syncRecommendedChatModels: () => {
        let changed = false;
        const customApis = get().customApis.map((api) => {
          const preset = findRecommendedApiByBaseUrl(api.baseUrl);
          const chatModels = preset?.chatModels;
          const revision = preset?.chatModelsRevision;
          if (!chatModels?.length || revision === undefined) return api;
          if (api.presetChatModelsRevision !== undefined && api.presetChatModelsRevision >= revision) {
            return api;
          }
          const known = new Set(api.chatModels.map((model) => model.trim().toLowerCase()));
          const added = chatModels.filter((model) => !known.has(model.trim().toLowerCase()));
          changed = true;
          return {
            ...api,
            chatModels: added.length ? [...api.chatModels, ...added] : api.chatModels,
            presetChatModelsRevision: revision,
          };
        });
        if (!changed) return;
        set({ customApis: normalizeCustomApis(customApis) });
      },
      saveVoiceProfile: (profile) => {
        const name = profile.name.trim();
        const voiceId = profile.voiceId.trim();
        if (!name || !voiceId) {
          throw new Error('音色名称和音色 ID 不能为空');
        }
        // 同一个 voice_id 视为同一个音色资产。
        //
        // 平台对 voice-clone 是按 voice_id 幂等的(同一 ID 重复克隆不二次收费), 所以
        // 「克隆重试」「重新激活」都会带着同一个 voice_id 回来 —— 这里必须**更新**而不是
        // 再插一条, 否则音色库里会堆出一串同名同 ID 的重复项, 用户根本分不清哪个能用。
        const existing = get().voiceProfiles.find((item) => item.voiceId === voiceId);
        const entry: SavedVoiceProfile = {
          id: profile.id?.trim() || existing?.id || `voice-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
          name,
          voiceId,
          providerId: profile.providerId?.trim() || undefined,
          source: profile.source ?? existing?.source ?? 'clone',
          family: profile.family?.trim() || existing?.family,
          referenceAudio: profile.referenceAudio?.trim() || undefined,
          designPrompt: profile.designPrompt?.trim() || existing?.designPrompt,
          previewAudio: profile.previewAudio?.trim() || existing?.previewAudio,
          status: profile.status ?? existing?.status ?? 'ready',
          emotion: profile.emotion?.trim() || undefined,
          createdAt: profile.createdAt ?? existing?.createdAt ?? Date.now(),
        };
        set((state) => ({
          voiceProfiles: [...state.voiceProfiles.filter((item) => item.id !== entry.id), entry].slice(-200),
        }));
        return entry;
      },
      removeVoiceProfile: (id) => set((state) => ({
        voiceProfiles: state.voiceProfiles.filter((item) => item.id !== id),
      })),
      saveSunoPersona: (persona) => {
        const id = persona.id?.trim();
        if (!id) {
          throw new Error('歌手音色 ID 不能为空');
        }
        const name = persona.name.trim() || id;
        const existing = get().sunoPersonas.find((item) => item.id === id);
        const entry: SavedSunoPersona = {
          id,
          name,
          providerId: persona.providerId?.trim() || existing?.providerId,
          sourceClipId: persona.sourceClipId?.trim() || existing?.sourceClipId,
          createdAt: persona.createdAt ?? existing?.createdAt ?? Date.now(),
        };
        set((state) => ({
          sunoPersonas: [...state.sunoPersonas.filter((item) => item.id !== id), entry].slice(-100),
        }));
        return entry;
      },
      removeSunoPersona: (id) => set((state) => ({
        sunoPersonas: state.sunoPersonas.filter((item) => item.id !== id),
      })),
      upsertCustomRhApp: (app) => set((state) => ({
        // 新的排前面：刚导入的那个应该一眼看到。上限 60 个，防止误粘把 storage 撑爆。
        customRhApps: [app, ...state.customRhApps.filter((item) => item.id !== app.id)].slice(0, 60),
      })),
      removeCustomRhApp: (appId) => set((state) => ({
        customRhApps: state.customRhApps.filter((item) => item.id !== appId),
        // 应用都没了，收藏里的那条也跟着清 —— 否则重新导入同名应用会被「幽灵收藏」顶上来。
        favoriteRhAppIds: state.favoriteRhAppIds.filter((item) => item !== appId),
      })),
      savePromptTemplate: (name, content) => {
        const trimmed = content.trim();
        if (!trimmed) return null;
        const entry: PromptTemplate = {
          id: `prompt-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
          name: resolvePromptTemplateName(name, mergePromptTemplates(get().promptTemplates)),
          content: trimmed,
          createdAt: Date.now(),
        };
        // 新的排前面：刚保存的那条应该一眼看到。上限 50 条，防止长提示词把 storage 撑爆。
        set((state) => ({ promptTemplates: [entry, ...state.promptTemplates].slice(0, 50) }));
        return entry;
      },
      deletePromptTemplate: (id) => set((state) => ({
        promptTemplates: state.promptTemplates.filter((item) => item.id !== id),
      })),
      toggleFavoriteRhApp: (appId) => set((state) => {
        const id = appId.trim();
        if (!id) return state;
        const exists = state.favoriteRhAppIds.includes(id);
        return {
          favoriteRhAppIds: exists
            ? state.favoriteRhAppIds.filter((item) => item !== id)
            : // 新的排前面：刚收藏的紧跟着置顶区顶部，符合「我就是在找它」的预期。
              [id, ...state.favoriteRhAppIds],
        };
      }),
      saveSystemVoicePreview: (voiceId, audio) => {
        const key = voiceId.trim();
        const source = audio.trim();
        if (!key || !source) return;
        set((state) => {
          // 已经有缓存就不覆盖 —— 首次合成的那份就是试听, 重复生成不该把它顶掉。
          if (state.systemVoicePreviews[key]) return state;
          return { systemVoicePreviews: { ...state.systemVoicePreviews, [key]: source } };
        });
      },
      rememberLastVoice: (modelId, voice) => {
        const key = modelId.trim();
        const next = voice.trim();
        if (!key || !next) return;
        set((state) => {
          // 同值不写, 免得每次渲染都触发一次持久化。
          if (state.lastVoiceByModel[key] === next) return state;
          return { lastVoiceByModel: { ...state.lastVoiceByModel, [key]: next } };
        });
      },
      setCinematicAiSelection: (selection) =>
        set({
          cinematicAiSelection: {
            provider: selection.provider.trim(),
            model: selection.model.trim(),
            reasoningEffort: normalizeCinematicReasoningEffort(selection.reasoningEffort),
          },
        }),
      setTextNodeAiSelection: (selection) =>
        set({
          textNodeAiSelection: {
            provider: selection.provider.trim(),
            model: selection.model.trim(),
            reasoningEffort: normalizeCinematicReasoningEffort(selection.reasoningEffort),
          },
        }),
      setGrsaiNanoBananaProModel: (model) =>
        set({
          grsaiNanoBananaProModel: normalizeGrsaiNanoBananaProModel(model),
        }),
      setHideProviderGuidePopover: (hide) => set({ hideProviderGuidePopover: hide }),
      setDownloadPresetPaths: (paths) => {
        const uniquePaths = Array.from(
          new Set(paths.map((path) => path.trim()).filter((path) => path.length > 0))
        ).slice(0, 8);
        set({ downloadPresetPaths: uniquePaths });
      },
      setUseUploadFilenameAsNodeTitle: (enabled) => set({ useUploadFilenameAsNodeTitle: enabled }),
      setStoryboardGenKeepStyleConsistent: (enabled) =>
        set({ storyboardGenKeepStyleConsistent: enabled }),
      setStoryboardGenDisableTextInImage: (enabled) =>
        set({ storyboardGenDisableTextInImage: enabled }),
      setStoryboardGenAutoInferEmptyFrame: (enabled) =>
        set({ storyboardGenAutoInferEmptyFrame: enabled }),
      setIgnoreAtTagWhenCopyingAndGenerating: (enabled) =>
        set({ ignoreAtTagWhenCopyingAndGenerating: enabled }),
      setEnableStoryboardGenGridPreviewShortcut: (enabled) =>
        set({ enableStoryboardGenGridPreviewShortcut: enabled }),
      setShowStoryboardGenAdvancedRatioControls: (enabled) =>
        set({ showStoryboardGenAdvancedRatioControls: enabled }),
      setShowNodePrice: (enabled) => set({ showNodePrice: enabled }),
      setPriceDisplayCurrencyMode: (priceDisplayCurrencyMode) =>
        set({
          priceDisplayCurrencyMode:
            normalizePriceDisplayCurrencyMode(priceDisplayCurrencyMode),
        }),
      setUsdToCnyRate: (usdToCnyRate) =>
        set({ usdToCnyRate: normalizeUsdToCnyRate(usdToCnyRate) }),
      setPreferDiscountedPrice: (enabled) => set({ preferDiscountedPrice: enabled }),
      setGrsaiCreditTierId: (grsaiCreditTierId) =>
        set({ grsaiCreditTierId: normalizeGrsaiCreditTierId(grsaiCreditTierId) }),
      setUiRadiusPreset: (uiRadiusPreset) => set({ uiRadiusPreset }),
      setThemeTonePreset: (themeTonePreset) => set({ themeTonePreset }),
      setAccentColor: (color) => set({ accentColor: normalizeHexColor(color) }),
      setCanvasEdgeRoutingMode: (canvasEdgeRoutingMode) =>
        set({ canvasEdgeRoutingMode: normalizeCanvasEdgeRoutingMode(canvasEdgeRoutingMode) }),
      setSnapToGrid: (enabled) => set({ snapToGrid: Boolean(enabled) }),
      setAutoCheckAppUpdateOnLaunch: (enabled) => set({ autoCheckAppUpdateOnLaunch: enabled }),
      setEnableUpdateDialog: (enabled) => set({ enableUpdateDialog: enabled }),
      setLastImageModelId: (modelId) =>
        set({ lastImageModelId: normalizeOptionalSettingString(modelId) }),
      setLastImageSize: (size) => set({ lastImageSize: normalizeOptionalSettingString(size) }),
      setLastImageAspectRatio: (aspectRatio) =>
        set({ lastImageAspectRatio: normalizeOptionalSettingString(aspectRatio) }),
      setLastVideoDuration: (duration) => set({ lastVideoDuration: normalizeVideoDuration(duration) }),
      setLastVideoModelId: (modelId) =>
        set({ lastVideoModelId: normalizeOptionalSettingString(modelId) }),
      setLastVideoAspectRatio: (aspectRatio) =>
        set({ lastVideoAspectRatio: normalizeOptionalSettingString(aspectRatio) }),
      setLastVideoResolution: (resolution) =>
        set({ lastVideoResolution: normalizeOptionalSettingString(resolution) }),
      setCustomModelPrice: (modelId, price) => {
        const normalizedModelId = modelId.trim();
        if (!normalizedModelId) return;
        const normalizedPrice = typeof price === 'string' ? price.trim() : '';
        set((state) => {
          const customModelPrices = { ...state.customModelPrices };
          if (normalizedPrice) {
            customModelPrices[normalizedModelId] = normalizedPrice;
          } else {
            delete customModelPrices[normalizedModelId];
          }
          return { customModelPrices };
        });
      },
      markModelAvailable: (modelId) => {
        const normalizedModelId = modelId.trim();
        if (!normalizedModelId) return;
        set((state) => state.usableModelIds.includes(normalizedModelId)
          ? state
          : { usableModelIds: [...state.usableModelIds, normalizedModelId].slice(-500) });
      },
    }),
    {
      name: SETTINGS_STORAGE_KEY,
      storage: createJSONStorage(() => settingsStorage),
      version: 21,
      onRehydrateStorage: () => {
        return (_state, error) => {
          if (error) {
            console.error('failed to hydrate settings storage', error);
          }
          // 延迟到下一个 tick: persist 的同步 rehydrate 发生在 create() 返回前,
          // 此时直接访问 useSettingsStore 会触发 TDZ(Cannot access before initialization)
          setTimeout(() => {
            useSettingsStore.setState({ isHydrated: true });
            // 预设的视频模型清单可能已经扩充(如 RunningHub 后期补进 Seedance 2.5),
            // 而平台一旦被添加, 它的模型列表就与预设脱钩了 —— 这里按差集把新增端点
            // 追加进去。已对齐的平台是 no-op, 不会反复写盘。
            useSettingsStore.getState().syncRecommendedVideoModels();
            useSettingsStore.getState().syncRecommendedAudioModels();
            // 对话清单同理: 灵柯AI 一次补了 55 个, 老配置里往往只有一两个。
            useSettingsStore.getState().syncRecommendedChatModels();
          }, 0);
        };
      },
      migrate: (persistedState: unknown) => {
        const state = (persistedState ?? {}) as {
          apiKey?: string;
          apiKeys?: ProviderApiKeys;
          ignoreAtTagWhenCopyingAndGenerating?: boolean;
          grsaiNanoBananaProModel?: string;
          hideProviderGuidePopover?: boolean;
          canvasEdgeRoutingMode?: CanvasEdgeRoutingMode | string;
          autoCheckAppUpdateOnLaunch?: boolean;
          enableUpdateDialog?: boolean;
          lastImageModelId?: string | null;
          lastImageSize?: string | null;
          lastImageAspectRatio?: string | null;
          lastVideoDuration?: number | string | null;
          lastVideoModelId?: string | null;
          lastVideoAspectRatio?: string | null;
          lastVideoResolution?: string | null;
          customModelPrices?: unknown;
          usableModelIds?: unknown;
          enableStoryboardGenGridPreviewShortcut?: boolean;
          showStoryboardGenAdvancedRatioControls?: boolean;
          storyboardGenAutoInferEmptyFrame?: boolean;
          showNodePrice?: boolean;
          priceDisplayCurrencyMode?: PriceDisplayCurrencyMode | string;
          usdToCnyRate?: number | string;
          preferDiscountedPrice?: boolean;
          grsaiCreditTierId?: GrsaiCreditTierId | string;
          jimengCli?: unknown;
          voiceProfiles?: unknown;
          systemVoicePreviews?: unknown;
          lastVoiceByModel?: unknown;
          favoriteRhAppIds?: unknown;
        };

        const migratedApiKeys = normalizeApiKeys(state.apiKeys);
        const ignoreAtTagWhenCopyingAndGenerating =
          state.ignoreAtTagWhenCopyingAndGenerating ?? true;
        const customApis = normalizeCustomApis(
          (persistedState as { customApis?: unknown }).customApis
        );
        if (Object.keys(migratedApiKeys).length > 0) {
          return {
            ...(persistedState as object),
            isHydrated: true,
            apiKeys: migratedApiKeys,
            customApis,
            voiceProfiles: normalizeVoiceProfiles(state.voiceProfiles),
            systemVoicePreviews: normalizeSystemVoicePreviews(state.systemVoicePreviews),
            lastVoiceByModel: normalizeLastVoiceByModel(state.lastVoiceByModel),
            jimengCli: normalizeJimengCliSettings(state.jimengCli),
            ignoreAtTagWhenCopyingAndGenerating,
            grsaiNanoBananaProModel: normalizeGrsaiNanoBananaProModel(
              state.grsaiNanoBananaProModel
            ),
            hideProviderGuidePopover: state.hideProviderGuidePopover ?? false,
            canvasEdgeRoutingMode: normalizeCanvasEdgeRoutingMode(state.canvasEdgeRoutingMode),
            autoCheckAppUpdateOnLaunch: state.autoCheckAppUpdateOnLaunch ?? true,
            enableUpdateDialog: state.enableUpdateDialog ?? true,
            lastImageModelId: normalizeOptionalSettingString(state.lastImageModelId),
            lastImageSize: normalizeOptionalSettingString(state.lastImageSize),
            lastImageAspectRatio: normalizeOptionalSettingString(state.lastImageAspectRatio),
            lastVideoDuration: normalizeVideoDuration(state.lastVideoDuration),
            lastVideoModelId: normalizeOptionalSettingString(state.lastVideoModelId),
            lastVideoAspectRatio: normalizeOptionalSettingString(state.lastVideoAspectRatio),
            lastVideoResolution: normalizeOptionalSettingString(state.lastVideoResolution),
            customModelPrices: normalizeCustomModelPrices(state.customModelPrices),
            usableModelIds: normalizeUsableModelIds(state.usableModelIds),
            enableStoryboardGenGridPreviewShortcut:
              state.enableStoryboardGenGridPreviewShortcut ?? false,
            showStoryboardGenAdvancedRatioControls:
              state.showStoryboardGenAdvancedRatioControls ?? false,
            storyboardGenAutoInferEmptyFrame: state.storyboardGenAutoInferEmptyFrame ?? true,
            showNodePrice: state.showNodePrice ?? true,
            priceDisplayCurrencyMode: normalizePriceDisplayCurrencyMode(
              state.priceDisplayCurrencyMode
            ),
            usdToCnyRate: normalizeUsdToCnyRate(state.usdToCnyRate),
            favoriteRhAppIds: Array.isArray(state.favoriteRhAppIds)
            ? state.favoriteRhAppIds.filter((id): id is string => typeof id === "string" && id.trim().length > 0)
            : [],
          preferDiscountedPrice: state.preferDiscountedPrice ?? false,
            grsaiCreditTierId: normalizeGrsaiCreditTierId(state.grsaiCreditTierId),
          };
        }

        return {
          ...(persistedState as object),
          isHydrated: true,
          apiKeys: state.apiKey ? { ppio: normalizeApiKey(state.apiKey) } : {},
          customApis,
          voiceProfiles: normalizeVoiceProfiles(state.voiceProfiles),
          systemVoicePreviews: normalizeSystemVoicePreviews(state.systemVoicePreviews),
          lastVoiceByModel: normalizeLastVoiceByModel(state.lastVoiceByModel),
          jimengCli: normalizeJimengCliSettings(state.jimengCli),
          ignoreAtTagWhenCopyingAndGenerating,
          grsaiNanoBananaProModel: normalizeGrsaiNanoBananaProModel(
            state.grsaiNanoBananaProModel
          ),
          hideProviderGuidePopover: state.hideProviderGuidePopover ?? false,
          canvasEdgeRoutingMode: normalizeCanvasEdgeRoutingMode(state.canvasEdgeRoutingMode),
          autoCheckAppUpdateOnLaunch: state.autoCheckAppUpdateOnLaunch ?? true,
          enableUpdateDialog: state.enableUpdateDialog ?? true,
          lastImageModelId: normalizeOptionalSettingString(state.lastImageModelId),
          lastImageSize: normalizeOptionalSettingString(state.lastImageSize),
          lastImageAspectRatio: normalizeOptionalSettingString(state.lastImageAspectRatio),
          lastVideoDuration: normalizeVideoDuration(state.lastVideoDuration),
          lastVideoModelId: normalizeOptionalSettingString(state.lastVideoModelId),
          lastVideoAspectRatio: normalizeOptionalSettingString(state.lastVideoAspectRatio),
          lastVideoResolution: normalizeOptionalSettingString(state.lastVideoResolution),
          customModelPrices: normalizeCustomModelPrices(state.customModelPrices),
          usableModelIds: normalizeUsableModelIds(state.usableModelIds),
          enableStoryboardGenGridPreviewShortcut:
            state.enableStoryboardGenGridPreviewShortcut ?? false,
          showStoryboardGenAdvancedRatioControls:
            state.showStoryboardGenAdvancedRatioControls ?? false,
          storyboardGenAutoInferEmptyFrame: state.storyboardGenAutoInferEmptyFrame ?? true,
          showNodePrice: state.showNodePrice ?? true,
          priceDisplayCurrencyMode: normalizePriceDisplayCurrencyMode(
            state.priceDisplayCurrencyMode
          ),
          usdToCnyRate: normalizeUsdToCnyRate(state.usdToCnyRate),
          preferDiscountedPrice: state.preferDiscountedPrice ?? false,
          grsaiCreditTierId: normalizeGrsaiCreditTierId(state.grsaiCreditTierId),
        };
      },
    }
  )
);
