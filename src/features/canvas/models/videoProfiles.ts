import { wanCliVideoProfile } from './wanCli';
import { isKuaiziBaseUrl } from './kuaiziModels';
import { isZzdhProvider, ZZDH_VIDEO_QUERY_PATH, ZZDH_VIDEO_SUBMIT_PATH } from '@/commands/zzdhApi';
import { isZhenjianProvider } from '@/commands/zhenjianApi';
import {
  isRunningHubBaseUrl,
  RUNNINGHUB_API_PREFIX,
  RUNNINGHUB_QUERY_PATH,
} from '@/commands/runningHubProtocol';

export type VideoProfileId = 'openai-video' | 'seedance-v2' | 'sub2api-video' | 'dramaya-video' | 'likeai-video' | 'zzdh-v8-video' | 'binghuo-video' | 'wgspai-video' | 'zhiniao-video' | 'kuaizi-video' | 'zhenjian-task-api' | 'runninghub-model' | 'jimeng-cli' | 'jimeng-canvas' | 'jimeng-novel' | 'wan-cli';
export type VideoProfileStatus = 'verified' | 'pending-adaptation';
export type VideoReferenceTarget = 'data-url' | 'public-url' | 'platform-file';

export interface VideoModelProfile {
  id: VideoProfileId;
  status: VideoProfileStatus;
  protocolLabel: string;
  submitPath?: string;
  queryPath?: string;
  referenceImageTarget: VideoReferenceTarget;
  supportsReferenceImages: boolean;
  supportsFirstLast: boolean;
  supportsReferenceAudio: boolean;
  unavailableReason?: string;
}

const OPENAI_VIDEO_PROFILE: VideoModelProfile = {
  id: 'openai-video',
  status: 'verified',
  protocolLabel: 'OpenAI Video / 已验证',
  submitPath: '/v1/videos/generations',
  queryPath: '/v1/videos/generations/{taskId}',
  referenceImageTarget: 'data-url',
  supportsReferenceImages: true,
  supportsFirstLast: true,
  supportsReferenceAudio: false,
};

/** Seedance 2 平台链路: 直接按通用 OpenAI 视频协议提交, 不再本地拦截(失败由平台返回真实错误) */
const SEEDANCE_V2_PROFILE: VideoModelProfile = {
  id: 'seedance-v2',
  status: 'verified',
  protocolLabel: 'OpenAI Video / 已验证',
  submitPath: '/v1/videos/generations',
  queryPath: '/v1/videos/generations/{taskId}',
  referenceImageTarget: 'platform-file',
  supportsReferenceImages: false,
  supportsFirstLast: false,
  supportsReferenceAudio: false,
};

const SUB2API_VIDEO_PROFILE: VideoModelProfile = {
  id: 'sub2api-video',
  status: 'verified',
  protocolLabel: 'Sub2API Video / 已验证',
  submitPath: '/v1/videos',
  queryPath: '/v1/videos/{taskId}',
  referenceImageTarget: 'platform-file',
  supportsReferenceImages: true,
  supportsFirstLast: false,
  supportsReferenceAudio: false,
};

/** 即梦 CLI(本地命令)专用: 不走 HTTP 平台协议, 由本地 CLI 自校验模型/时长/分辨率 */
const JIMENG_CANVAS_CLI_VIDEO_PROFILE: VideoModelProfile = {
  id: 'jimeng-canvas',
  status: 'verified',
  protocolLabel: '即梦画布 CLI / 本地命令',
  // 参考图先 `resource upload` 登记成项目资源, 再用 `res:<id>` 引用。
  referenceImageTarget: 'platform-file',
  supportsReferenceImages: true,
  supportsFirstLast: true,
  // `m2v` 模式能挂参考音频; 参考视频同理, 但额度按模型走, 见 `maxReferenceVideos`。
  supportsReferenceAudio: true,
};

const JIMENG_CLI_VIDEO_PROFILE: VideoModelProfile = {
  id: 'jimeng-cli',
  status: 'verified',
  protocolLabel: '即梦 CLI / 本地命令',
  referenceImageTarget: 'platform-file',
  supportsReferenceImages: true,
  supportsFirstLast: true,
  supportsReferenceAudio: true,
};

/**
 * 即梦短剧 CLI（`jimeng-novel`）专用。
 *
 * `generate-video --no-canvas` 支持 `--image/--video/--audio` 参考，但当前命令没有
 * 独立的首尾帧参数（参考图统一走 `--image`），所以 `supportsFirstLast` 先标 false。
 */
const JIMENG_NOVEL_CLI_VIDEO_PROFILE: VideoModelProfile = {
  id: 'jimeng-novel',
  status: 'verified',
  protocolLabel: '即梦短剧 CLI / 本地命令',
  referenceImageTarget: 'platform-file',
  supportsReferenceImages: true,
  supportsFirstLast: false,
  supportsReferenceAudio: true,
};

/**
 * 字子动画(zizidonghua.com)专有链路。
 *
 * 视频走官方统一异步入口 `/v8/videos/generations`(提交 + `/{task_id}` 轮询),
 * 另有 `GET /v1/videos/{task_id}/content` 可直接取内容。
 * 参考图: 官方支持公网 URL 或 `data:` base64, 本地图转 data URL 内嵌即可
 * (实测平台会把 data URL 转成公网 URL, 该步骤偶发失败 → 有界重试, 见 generateZzdhVideo)。
 * 参考音频: 文档在模型家族字段表里列出 `reference_audios`, 我们按原样转发。
 */
const ZZDH_V8_VIDEO_PROFILE: VideoModelProfile = {
  id: 'zzdh-v8-video',
  status: 'verified',
  protocolLabel: '字子动画 V8 视频 / 已验证',
  submitPath: ZZDH_VIDEO_SUBMIT_PATH,
  queryPath: ZZDH_VIDEO_QUERY_PATH,
  referenceImageTarget: 'data-url',
  supportsReferenceImages: true,
  supportsFirstLast: true,
  supportsReferenceAudio: true,
};

const BINGHUO_VIDEO_PROFILE: VideoModelProfile = {
  id: 'binghuo-video',
  status: 'verified',
  protocolLabel: '炳火异步视频 / 已验证',
  submitPath: '/v1/video/generations',
  queryPath: '/v1/video/generations/{taskId}',
  referenceImageTarget: 'public-url',
  supportsReferenceImages: true,
  supportsFirstLast: true,
  supportsReferenceAudio: true,
};

/**
 * wgspai 平台链路(api.wgspai.cn)。
 *
 * 端点按站点文档取正典路径 —— 四份对接文档三处写明「推荐统一用 /v1/videos」,
 * `/v1/video/generations` 只是「兼容路径(可选)」, 因此这里的默认提交与轮询都走
 * `/v1/videos`。
 *
 * 注意: 该站点在**同一个 Base 下还有第二族接口** —— 总览文档「异步：任务」一节的
 * `POST /v1/task/create` → `GET /v1/task/{id}`(`sd-2` / `LongXia-*` / `ltx2.3` /
 * `VEO-3.1` / `flashvsr-restore` / `seedance-v2-1080p` 等, 模型参数包在 `params`
 * 里)。族别由**模型名**决定, 协议层会自己改端点并改写查询地址, 所以这份 profile
 * 里写的是族 1 的路径(`src/commands/wgspaiProtocol.ts` 的 `wgspaiSubmitPath` /
 * `wgspaiQueryPath`, 后端同源实现见 `video_protocols/wgspai.rs`)。
 *
 * 参考素材走**官方背景机图床**(`https://wgspai.cn/image-bed/api/upload`, 字段 `file`,
 * 匿名可传), 所以是 `platform-file` 而非 data-url: 文档明确要求参考图是公网可访问
 * URL, 并对内联 data URL 标注「体积大、易触达请求上限」。
 *
 * 参考音视频字段与炳火不同(720p 文档口径): 音频 `audio_urls`、视频 `video_urls`
 * (视频仅 seedance-v2-*-video 支持); Minimax-h3 文档明确不支持参考音视频。
 */
const WGSPAI_VIDEO_PROFILE: VideoModelProfile = {
  id: 'wgspai-video',
  status: 'verified',
  protocolLabel: 'WGSPAI 异步视频 / 已验证',
  submitPath: '/v1/videos',
  queryPath: '/v1/videos/{taskId}',
  referenceImageTarget: 'platform-file',
  supportsReferenceImages: true,
  supportsFirstLast: true,
  supportsReferenceAudio: true,
};

/**
 * 知鸟 AI(TokenGo 网关)视频链路:
 * - 提交用 OpenAI 风格**扁平**入口 /v1/videos/generations(model/prompt/duration/
 *   aspect_ratio/resolution/images 全部放顶层, 不接受 params 信封)
 * - 轮询是网关统一的 /v1/tasks/{task_id}, 不是 提交路径 + /{taskId}
 * - 生成类参考字段只收公网 URL, 本地素材需先 POST /v1/files 换取 URL
 */
const ZHINIAO_VIDEO_PROFILE: VideoModelProfile = {
  id: 'zhiniao-video',
  status: 'verified',
  protocolLabel: '知鸟 AI 异步视频 / 已验证',
  submitPath: '/v1/videos/generations',
  queryPath: '/v1/tasks/{taskId}',
  referenceImageTarget: 'platform-file',
  supportsReferenceImages: true,
  supportsFirstLast: true,
  supportsReferenceAudio: true,
};

/**
 * 筷子AI(aiopenapi.kuaizi.cn)视频链路。
 *
 * 与火山方舟**同形**, 只有路径前缀不同(提交/查询都在
 * `/ai-open-platform-api/api/v3/contents/generations/tasks`), 协议实现在
 * `video_protocols/ark.rs` —— 那段 `content` 数组逻辑与 api666888 的满血版共用,
 * 按 Base URL 换路径与文案。
 *
 * 参考素材是 `public-url`: 文档明确 `image_url.url` / `audio_url.url` 只接受
 * `http(s)://` 或**本平台**注册过的 `asset://<Id>`, **拒绝 base64**, 且前缀大小写
 * 敏感。这一点与方舟原生接口相反, 所以本地素材必须先在节点侧换成公网 URL
 * (见 `infrastructure/kuaiziReferences.ts`: 知鸟 `/v1/files` 上传 → 可选 CreateAsset)。
 *
 * 参考音视频: 2.0 系 ≤3 条音频 / ≤3 条视频, 2.5 系 ≤10 条; 2.5 还支持**纯音频参考**
 * (只有 audio_url + text, 不搭配图片/视频)。
 */
const KZ_VIDEO_PROFILE: VideoModelProfile = {
  id: 'kuaizi-video',
  status: 'verified',
  protocolLabel: '筷子AI 方舟视频 / 已验证',
  submitPath: '/ai-open-platform-api/api/v3/contents/generations/tasks',
  queryPath: '/ai-open-platform-api/api/v3/contents/generations/tasks/{taskId}',
  referenceImageTarget: 'public-url',
  supportsReferenceImages: true,
  supportsFirstLast: true,
  supportsReferenceAudio: true,
};

/**
 * Dramaya(video.dramaya.us)视频链路。
 *
 * 与 Sub2API 同族但字段口径不同(见后端 `video_protocols/dramaya.rs`):
 * 提交 `/v1/videos`、轮询 `/v1/videos/{taskId}`、成片 `/content`;
 * 时长字段 `seconds`、画幅 `aspect_ratio`、参考图 `image_urls`(本地素材先传
 * `/v1/files` 换 id)。参考音频文档也支持(reference_audio_urls), 但每型号上限不同,
 * UI 只保证「可以选」, 实际是否被型号接受由平台判定。
 */
const DRAMAYA_VIDEO_PROFILE: VideoModelProfile = {
  id: 'dramaya-video',
  status: 'verified',
  protocolLabel: 'Dramaya 异步视频 / 已验证',
  submitPath: '/v1/videos',
  queryPath: '/v1/videos/{taskId}',
  referenceImageTarget: 'platform-file',
  supportsReferenceImages: true,
  supportsFirstLast: true,
  supportsReferenceAudio: true,
};

/**
 * likeai520(api.likeai520.cc)Seedance 独立视频分组。
 *
 * 外形与 Sub2API / Dramaya 同族, 但字段与素材语义是 Seedance 的(见后端
 * `video_protocols/likeai.rs`): 提交 `/v1/videos`、轮询 `/v1/videos/{taskId}`、
 * 成片走受保护的 `/content` 固定接口; 时长 `duration`、画幅 `ratio`、
 * 素材走 `content` 数组(角色 first_frame / last_frame / reference_image)。
 *
 * 参考素材是 `public-url`: 站点**没有上传接口**, 文档要求素材必须是上游可读的
 * HTTPS 地址 —— 本机素材要么先在平台设置里配图床换 URL, 要么后端会直接给出
 * 「必须是公网 HTTPS」的可行动报错, 不会把 data URL 硬塞进去换个看不懂的 400。
 */
const LIKEAI_VIDEO_PROFILE: VideoModelProfile = {
  id: 'likeai-video',
  status: 'verified',
  protocolLabel: 'likeai520 Seedance 视频 / 已验证',
  submitPath: '/v1/videos',
  queryPath: '/v1/videos/{taskId}',
  referenceImageTarget: 'public-url',
  supportsReferenceImages: true,
  supportsFirstLast: true,
  supportsReferenceAudio: true,
};

const ZHENJIAN_TASK_PROFILE: VideoModelProfile = {
  id: 'zhenjian-task-api',
  status: 'verified',
  protocolLabel: '帧间 API 异步任务 / 已验证',
  submitPath: '/v1/videos',
  queryPath: '/v1/tasks/{taskId}',
  referenceImageTarget: 'platform-file',
  supportsReferenceImages: true,
  supportsFirstLast: true,
  supportsReferenceAudio: true,
};

/**
 * RunningHub(runninghub.cn / runninghub.ai)专有链路。
 *
 * 端点形状与其它平台都不同: **模型就是端点**, 提交路径是
 * `POST /openapi/v2/{endpoint}`(如 `/openapi/v2/kling-v3.0-pro/image-to-video`),
 * 没有统一的 `/v1/videos`; 查询固定为 `POST /openapi/v2/query` + body `{taskId}`
 * (**不是** GET, 也不是提交路径 + `/{taskId}`)。
 *
 * 参考图: 本地图先走 `POST /openapi/v2/media/upload/binary`(multipart 字段 `file`)
 * 换公网 URL 再提交 —— 与官方文档口径一致, 所以是 `platform-file`。
 * 首尾帧支持按端点而异(图生视频端点才有尾帧), 这里给 `supportsFirstLast: true`
 * 表示「UI 允许选」, 真正的字段名与是否支持由端点 schema 决定。
 *
 * `submitPath` 里的 `{endpoint}` 只是形状说明: 真正的绝对地址由后端
 * `video_protocols/runninghub.rs` 用 `API_PREFIX` + 端点 ID 拼出来。
 */
const RUNNINGHUB_VIDEO_PROFILE: VideoModelProfile = {
  id: 'runninghub-model',
  status: 'verified',
  protocolLabel: 'RunningHub 端点 / 已验证',
  submitPath: `${RUNNINGHUB_API_PREFIX}/{endpoint}`,
  queryPath: RUNNINGHUB_QUERY_PATH,
  referenceImageTarget: 'platform-file',
  supportsReferenceImages: true,
  supportsFirstLast: true,
  supportsReferenceAudio: false,
};

function isZhiniaoVideoProvider(provider: string, providerBaseUrl?: string): boolean {
  const baseUrl = providerBaseUrl?.trim().toLowerCase() ?? '';
  return provider === 'custom:zhiniao'
    || baseUrl.includes('cuai.token6688.com')
    || baseUrl.includes('api.tokengo.love');
}

/**
 * 炳火(api.7tai.cc)的识别。
 *
 * 与知鸟同一个坑: 平台 id 是按**名称**生成的, 推荐卡片连上后是「炳火 API」→
 * `custom:炳火-api`, 只认字面量 `custom:binghuo` 就会掉到通用 OpenAI Video 档案
 * (节点页签显示错误的协议名, 参考音频开关等 UI 判定也跟着错)。**Base URL 才是主判据**。
 *
 * 必须排在下面的通用 seedance 正则之前: 炳火自己也卖 `seedance-2.0-480p`,
 * 那段模型名会命中 Seedance 档案(referenceImageTarget / 参考音频支持全不同)。
 */
function isBinghuoVideoProvider(provider: string, providerBaseUrl?: string): boolean {
  const baseUrl = providerBaseUrl?.trim().toLowerCase() ?? '';
  return provider === 'custom:binghuo' || baseUrl.includes('api.7tai.cc');
}

/**
 * RunningHub 的识别。
 *
 * 平台 id 可能是用户自建的(按名称生成, 如「RH国际」→ `custom:rh国际`), 所以
 * **Base URL 才是主判据**, id 只作为预设条目的快捷命中。`.cn` / `.ai` 两个站点
 * 共用同一套协议, 一并识别。
 */
function isRunningHubVideoProvider(provider: string, providerBaseUrl?: string): boolean {
  const id = provider.trim().toLowerCase().replace(/^custom:/, '');
  return id === 'runninghub' || id === 'runninghub-cn' || isRunningHubBaseUrl(providerBaseUrl);
}

/**
 * Dramaya 的识别。**必须按 Base URL 判, 并且排在 seedance 正则之前** ——
 * 它的模型名全叫 `seedance2.0-A` / `seedance2.5-A`, 一旦落到通用 Seedance 档案,
 * 节点页签会显示错协议、参考图/参考音频开关也跟着错。
 */
function isDramayaVideoProvider(provider: string, providerBaseUrl?: string): boolean {
  if (provider === 'custom:dramaya') return true;
  const baseUrl = providerBaseUrl?.trim().toLowerCase() ?? '';
  if (!baseUrl) return false;
  return /^(?:https?:\/\/)?video\.dramaya\.us(?:[/:]|$)/i.test(baseUrl);
}

/**
 * likeai520 的识别。同样**按 Base URL 判**: 推荐卡片连上后平台 id 由名称生成
 * (`custom:likeai520`), 用户也可能自建「知鸟/中转」之类的中文 id。文档站
 * `www.likeai520.cc` 一并认出来 —— 误填成文档站时能显示正确协议页签。
 */
function isLikeaiVideoProvider(provider: string, providerBaseUrl?: string): boolean {
  if (provider === 'custom:likeai520') return true;
  const baseUrl = providerBaseUrl?.trim().toLowerCase() ?? '';
  if (!baseUrl) return false;
  return /^(?:https?:\/\/)?(?:api\.|www\.)?likeai520\.cc(?:[/:]|$)/i.test(baseUrl);
}

/**
 * 筷子AI 的识别。
 *
 * 平台 id 可能是推荐卡片连上后按名称生成的(`custom:筷子-ai`), 也可能被用户改成
 * 任意值 —— **Base URL 才是主判据**。掉到通用 OpenAI Video 档案会发
 * `/v1/videos/generations`(该站没有这个路径), 节点页签也会显示错协议。
 *
 * 模型名全叫 `doubao-seedance-2-0-260128` 这种内部 ID, 不命中下面的
 * `/^seedance.../` 正则, 但仍要排在它前面 —— 语义上这是方舟形态, 不该被
 * 通用 Seedance 档案吃掉。
 */
function isKuaiziVideoProvider(provider: string, providerBaseUrl?: string): boolean {
  if (provider === 'custom:kz-ai' || provider === 'kz-ai') return true;
  return isKuaiziBaseUrl(providerBaseUrl);
}

export function resolveVideoModelProfile(modelId: string, providerBaseUrl?: string): VideoModelProfile {
  if (modelId.startsWith('wan-cli/')) return wanCliVideoProfile;
  const provider = modelId.split('/')[0]?.trim().toLowerCase();
  const model = modelId.split('/').slice(1).join('/').trim().toLowerCase();
  // 即梦 CLI 是本地命令, seedance 系列由 CLI 自行校验, 不套用平台协议适配状态
  if (provider === 'jimeng-cli') return JIMENG_CLI_VIDEO_PROFILE;
  // 即梦画布 CLI(`dreamina-canvas`)是另一个工具, 与 `dreamina` 的模型/命令都不通用。
  if (provider === 'jimeng-canvas') return JIMENG_CANVAS_CLI_VIDEO_PROFILE;
  if (provider === 'jimeng-novel') return JIMENG_NOVEL_CLI_VIDEO_PROFILE;
  // RunningHub 必须排在下面的 seedance 正则之前: 它的端点 ID 里就带 seedance
  // (`seedance-v1.5-pro/text-to-video`), 认成通用 Seedance 平台会挑错协议页签。
  if (isRunningHubVideoProvider(provider, providerBaseUrl)) return RUNNINGHUB_VIDEO_PROFILE;
  if (isZhiniaoVideoProvider(provider, providerBaseUrl)) return ZHINIAO_VIDEO_PROFILE;
  if (isKuaiziVideoProvider(provider, providerBaseUrl)) return KZ_VIDEO_PROFILE;
  if (isZhenjianProvider(provider, providerBaseUrl)) return ZHENJIAN_TASK_PROFILE;
  if (/^(?:https?:\/\/)?(?:video|sub2api)\.rjm\.us\.ci(?:[/:]|$)/i.test(providerBaseUrl?.trim() ?? '')
    || provider === 'custom:sub2api-video') {
    return SUB2API_VIDEO_PROFILE;
  }
  // 字子动画的识别必须同时看 id 与 Base URL: 用户自建平台时 id 常是中文「字子动画」,
  // 只认 'custom:zizidonghua' 会掉到通用 OpenAI Video 档案(节点页签显示错误的协议)。
  if (isDramayaVideoProvider(provider, providerBaseUrl)) return DRAMAYA_VIDEO_PROFILE;
  if (isLikeaiVideoProvider(provider, providerBaseUrl)) return LIKEAI_VIDEO_PROFILE;
  if (isZzdhProvider(provider, providerBaseUrl)) return ZZDH_V8_VIDEO_PROFILE;
  if (isBinghuoVideoProvider(provider, providerBaseUrl)) return BINGHUO_VIDEO_PROFILE;
  if (provider === 'custom:wgspai') return WGSPAI_VIDEO_PROFILE;
  if (/^seedance(?:[-_.]?v?2|2(?:[._-]|$))/.test(model)) return SEEDANCE_V2_PROFILE;
  return OPENAI_VIDEO_PROFILE;
}

export function getVideoModelProfile(profileId?: string): VideoModelProfile {
  if (!profileId) return OPENAI_VIDEO_PROFILE;
  const profiles: Record<VideoProfileId, VideoModelProfile> = {
    'wan-cli': wanCliVideoProfile,
    'openai-video': OPENAI_VIDEO_PROFILE,
    'seedance-v2': SEEDANCE_V2_PROFILE,
    'sub2api-video': SUB2API_VIDEO_PROFILE,
    'dramaya-video': DRAMAYA_VIDEO_PROFILE,
    'likeai-video': LIKEAI_VIDEO_PROFILE,
    'zzdh-v8-video': ZZDH_V8_VIDEO_PROFILE,
    'binghuo-video': BINGHUO_VIDEO_PROFILE,
    'wgspai-video': WGSPAI_VIDEO_PROFILE,
    'zhiniao-video': ZHINIAO_VIDEO_PROFILE,
    'kuaizi-video': KZ_VIDEO_PROFILE,
    'zhenjian-task-api': ZHENJIAN_TASK_PROFILE,
    'runninghub-model': RUNNINGHUB_VIDEO_PROFILE,
    'jimeng-cli': JIMENG_CLI_VIDEO_PROFILE,
    'jimeng-canvas': JIMENG_CANVAS_CLI_VIDEO_PROFILE,
    'jimeng-novel': JIMENG_NOVEL_CLI_VIDEO_PROFILE,
  };
  return profiles[profileId as VideoProfileId] ?? OPENAI_VIDEO_PROFILE;
}

export function getVideoProfileStatusLabel(profile: VideoModelProfile): string {
  return profile.protocolLabel;
}
