import {
  cancelGenerateVideoJob,
  cancelLocalCliVideo,
  characterSwapVideo as characterSwapVideoCommand,
  generateAudio,
  generateAudioAsset,
  generateSunoLyrics as generateAudioLyrics,
  generateSunoPersona as generateAudioPersona,
  generateImage,
  generateJimengCliVideo,
  generateRunningHubCliModel,
  generateVideo,
  getGenerateVideoJob,
  inspectRunningHubWorkflow as inspectRunningHubWorkflowCommand,
  runRunningHubAiApp as runRunningHubAiAppCommand,
  runRunningHubWorkflow as runRunningHubWorkflowCommand,
  upscaleVideo as upscaleVideoCommand,
  getGenerateImageJob,
  setApiKey,
  submitGenerateImageJob,
  submitGenerateVideoJob,
  uploadZhiniaoReferenceAsset,
} from "@/commands/ai";
import { createCompactImageDataUrl, imageUrlToDataUrl, persistImageLocally } from "@/features/canvas/application/imageData";
import { throwIfVideoSubmissionCanceled, isVideoGenerationCanceledMessage } from "@/features/canvas/application/videoGenerationCancel";
import { useSettingsStore } from "@/stores/settingsStore";
import { CODEX_IMAGE } from "@/features/canvas/models/codex";
import { useJimengCanvasCliStore } from "@/stores/jimengCanvasCliStore";
import { generateJimengCanvasAudio, generateJimengCanvasVideo } from "@/commands/jimengCanvasCli";
import {
  generateJimengNovelAudio,
  generateJimengNovelVideo,
  recoverJimengNovelAudio,
} from "@/commands/jimengNovelCli";
import { useJimengNovelCliStore } from "@/stores/jimengNovelCliStore";
import { buildJimengNovelAudioParameters } from "@/features/canvas/infrastructure/jimengNovelAudioParameters";
import { ensureJimengCanvasProject } from "@/features/canvas/application/jimengCanvasProject";
import {
  isApiKeylessProvider,
  JIMENG_CANVAS_CLI_PROVIDER_ID,
  JIMENG_CLI_PROVIDER_ID,
  JIMENG_NOVEL_CLI_PROVIDER_ID,
  resolveVideoModelProfile,
} from "@/features/canvas/models";
import { getVideoModel } from "@/features/canvas/models";
import { getAudioModel } from "@/features/canvas/models";
import { RHTV_CANVAS_PROVIDER_ID, RUNNINGHUB_CLI_PROVIDER_ID } from "@/features/canvas/models";
import { useRunningHubCliStore } from "@/stores/runningHubCliStore";
import { useRhtvCanvasStore } from "@/stores/rhtvCanvasStore";
import { generateRhtvCanvasModel } from "@/commands/rhtvCli";

/** 画布 CLI 的可执行文件；留空交给 Rust 侧自动探测，不能复用标准 CLI 的 `rh`。 */
function rhtvExecutable(): string | undefined {
  const value = useRhtvCanvasStore.getState().executable?.trim();
  return value && value.length > 0 ? value : undefined;
}

/**
 * 把调用方给的自定义参数折成 `key=value`。
 *
 * 画布每个模型都有自己的字段（H3 的 `audioMode`、部分模型的 `fps`），节点面板不可能
 * 为每个模型写一套控件。这里只做透传，**不过滤**：Rust 侧会用该模型的实时 schema
 * 兜底，不认识的字段直接丢弃，所以多传是安全的。
 */
function rhtvCustomParams(extraParams?: Record<string, unknown>): string[] {
  if (!extraParams) return [];
  return Object.entries(extraParams)
    .filter(([, value]) => ['string', 'number', 'boolean'].includes(typeof value))
    .map(([key, value]) => `${key}=${String(value)}`);
}
import { toVideoGenerationRequest } from "@/features/canvas/application/videoGeneration";
import { persistAudioLocally, persistVideoLocally } from "@/features/canvas/application/mediaPersistence";
import { isVideoMediaOutputPath } from "@/features/canvas/application/mediaOutputKind";
import { isRjmVideoApiBaseUrl } from "@/commands/videoApi";
import { isZhenjianProvider } from "@/commands/zhenjianApi";
import { isZzdhProvider } from "@/commands/zzdhApi";
import {
  isRunningHubBaseUrl,
  RUNNINGHUB_VIDEO_TRANSPORT,
  buildRunningHubRequestBody,
  resolveRunningHubVideoEndpointForInput,
  resolveRunningHubVideoEndpoint,
  runningHubVideoExtraParams,
} from "@/commands/runningHubProtocol";
import { invoke } from "@tauri-apps/api/core";
import { isKuaiziBaseUrl, resolveKuaiziVideoLimits } from "@/features/canvas/models/kuaiziModels";
import { resolveKuaiziVideoReferences } from "./kuaiziReferences";
import { uploadReferencesViaImageHost } from "./imageHostReferences";

type LocalVideoJob = {
  job_id: string;
  status: string;
  result: string | null;
  error: string | null;
  /** 提交时用的 clientJobId —— 后端取消表按它记账（本地 CLI 只有这一条通道能取消）。 */
  client_job_id: string;
};
// 本地 CLI 类视频链路(即梦 / Wan)只能在本机跑可执行文件, 仍由前端适配器承载;
// 其余视频协议全部由 Rust 后端任务执行器承载 —— 它们与后端任务共用同一套 job
// 状态接口, 画布无需区分轮询方式。
const compatibilityVideoJobs = new Map<string, LocalVideoJob>();

/** CLI 需要本地文件或 data URL；把画布的 asset/blob 来源先规整成可读的 data URL。 */
async function normalizeUrlsForCli(
  sources: string[] | undefined,
  kind: "image" | "video" | "audio",
): Promise<string[] | undefined> {
  if (!sources?.length) return undefined;
  return await Promise.all(
    sources.map(async (source) => {
      const value = source.trim();
      if (!value || /^https?:\/\//i.test(value) || /^data:/i.test(value)) return value;
      return kind === "image"
        ? await imageUrlToDataUrl(value)
        : await invoke<string>("load_media_data_url", { source: value });
    }),
  );
}

/**
 * 仍需前端兼容 worker 承载的视频协议 —— 本地 CLI 模型。
 *
 * 所有远端视频协议(kling-control / zhenjian-task-api / zzdh-v8-video /
 * sub2api-video / dramaya-video / likeai-video / binghuo-video / wgspai-video /
 * zhiniao-video / openai-video)
 * 已迁到 Rust 后端任务执行器。协议判定统一以 `video_transport` 为准, 因为
 * `injectCustomApiRequestMode` 会按平台 id 与 Base URL 把它注入好; 这里不再做
 * Base URL 兜底 —— 兜底会让本该交给后端的任务退回 WebView 内存 Map(刷新即丢,
 * 仍在平台生成且已计费的付费任务会被判成「中断」, 用户只能重新提交)。
 *
 * **必须与 Rust 的 `video_protocols::BACKEND_VIDEO_TRANSPORTS` 严格互补**:
 * 已迁后端的协议若仍留在这里, 任务会继续存在 WebView 内存 Map 里(刷新即丢);
 * 反过来, 未迁后端的协议若被交给后端, Rust 会直接拒绝(连请求都不发)。
 */
export function needsCompatibilityVideoWorker(payload: GenerateVideoPayload): boolean {
  return (
    payload.model.startsWith("wan-cli/") ||
    payload.model.startsWith(`${JIMENG_CLI_PROVIDER_ID}/`) ||
    // 即梦画布 CLI 也是本地命令: 不进这个判定就会被打包成 OpenAI 兼容异步任务投给 Rust,
    // 直接得到「视频生成仅支持自定义平台(custom:*)模型」—— 本地 CLI 分支根本没机会执行。
    payload.model.startsWith("jimeng-canvas/") ||
    payload.model.startsWith(`${JIMENG_NOVEL_CLI_PROVIDER_ID}/`) ||
    (payload.model.startsWith(`${RUNNINGHUB_CLI_PROVIDER_ID}/`) && !usesRunningHubCliDirectApi(payload.model))
  );
}

/**
 * 哪些本地 CLI 支持「提交前取消」。
 *
 * 只有接了后端取消表的两条即梦链路：视频命令都带 `client_job_id`，后端在素材规整 /
 * 上传素材 / 建节点 / `node run` 之间逐段检查取消标志，平台受理前取消 = 不扣积分。
 * Wan / RunningHub CLI 没有这条通道，继续保持「点下去就收掉入口」的旧行为。
 */
export function supportsLocalCliCancellation(modelId: string): boolean {
  const model = modelId.trim();
  return model.startsWith(`${JIMENG_CLI_PROVIDER_ID}/`) || model.startsWith(`${JIMENG_CANVAS_CLI_PROVIDER_ID}/`);
}

import type {
  AiGateway,
  GenerateAudioAssetPayload,
  GenerateAudioLyricsPayload,
  GenerateAudioPersonaPayload,
  GenerateAudioPayload,
  GenerateImagePayload,
  GenerateVideoPayload,
  CharacterSwapVideoPayload,
  InspectRunningHubWorkflowPayload,
  RunRunningHubAppPayload,
  RunRunningHubWorkflowPayload,
  UpscaleVideoPayload,
} from "../application/ports";
import { isMidjourneyImageModel } from "@/features/canvas/models/midjourney";
import { generateWanCliVideo } from "@/commands/wanCli";
import { useWanCliStore } from "@/stores/wanCliStore";

function mergeNegativePrompt(payload: GenerateImagePayload): Record<string, unknown> | undefined {
  const extras = { ...(payload.extraParams ?? {}) };
  if (payload.negativePrompt && payload.negativePrompt.trim()) {
    // 兼容:同时写入 negative_prompt 与 extra_params.negative_prompt,
    // 让 Tauri 命令和上游 AI 后端都能读到。
    extras.negative_prompt = payload.negativePrompt.trim();
  }
  return Object.keys(extras).length > 0 ? extras : payload.extraParams;
}

function mergeImageCount(
  extraParams: Record<string, unknown> | undefined,
  imageCount: number | undefined,
): Record<string, unknown> | undefined {
  const numeric =
    typeof imageCount === "number" && Number.isFinite(imageCount)
      ? Math.max(1, Math.min(4, Math.round(imageCount)))
      : undefined;
  if (numeric == null) return extraParams;
  return { ...(extraParams ?? {}), image_count: numeric };
}

/**
 * 把节点上的「生成张数」翻译成该模型真正认的字段。
 *
 * 绝大多数平台走 OpenAI Images 的 `n`（`image_count`，后端会写成 `body.n`）。
 * **Midjourney 是例外**：实测（2026-10-18，知鸟 `mj_imagine`）`n: 1` 依旧回 4 张、
 * 且响应里没有 `param_adjustments`——说明上游根本没看 `n`；而 `count: 2` 回了 8 张。
 * 也就是说 `count` 是**组数**，一组恒为 4 张。
 *
 * 所以这里对 MJ 换字段：删掉 `image_count`（别让 n 混进请求体），改发 `count`。
 * 节点上的 `imageCount` 仍是 1~4 的档位；档位 → 组数是一比一，张数由按钮文案换算。
 */
function mergeImageCountForModel(
  extraParams: Record<string, unknown> | undefined,
  imageCount: number | undefined,
  model: string,
): Record<string, unknown> | undefined {
  if (!isMidjourneyImageModel(model)) {
    return mergeImageCount(extraParams, imageCount);
  }
  const groups =
    typeof imageCount === "number" && Number.isFinite(imageCount)
      ? Math.max(1, Math.min(4, Math.round(imageCount)))
      : undefined;
  const next: Record<string, unknown> = { ...(extraParams ?? {}) };
  delete next.image_count;
  if (groups != null) {
    next.count = groups;
  }
  return next;
}

function withAspectRatioRequirement(prompt: string, aspectRatio: string): string {
  const match = aspectRatio.trim().match(/^(\d+)\s*:\s*(\d+)$/);
  if (!match || Number(match[1]) <= 0 || Number(match[2]) <= 0) {
    return prompt;
  }
  return `${prompt.trim()}\n\n[Required image aspect ratio: ${match[1]}:${match[2]}. Compose for this exact frame without borders or empty padding.]`;
}

/** 站点根地址: 去掉结尾斜杠与 /v1 后缀, 避免拼出 /v1/v1/... */
function toSiteRootBaseUrl(baseUrl: string): string {
  return baseUrl.trim().replace(/\/+$/, "").replace(/\/v1$/i, "").replace(/\/+$/, "");
}

function isZhiniaoProviderId(providerId: string): boolean {
  return (
    providerId
      .trim()
      .replace(/^custom:/i, "")
      .toLowerCase() === "zhiniao"
  );
}

/** RunningHub 两条内置预设与 CLI 兼容 provider 的 id。 */
function isRunningHubProviderId(providerId: string): boolean {
  const id = providerId.trim().replace(/^custom:/i, "").toLowerCase();
  return id === "runninghub" || id === "runninghub-cn" || id === RUNNINGHUB_CLI_PROVIDER_ID;
}

const RUNNINGHUB_CLI_BASE_URL = "https://www.runninghub.cn";

/**
 * 官网已上线、但 rh-cli 内置 capabilities.json 尚未收录的模型家族。
 * 这些模型不能交给 `rh model run`，改走项目已有的 RunningHub 标准模型后端协议。
 */
export function usesRunningHubCliDirectApi(model: string): boolean {
  if (!model.startsWith(`${RUNNINGHUB_CLI_PROVIDER_ID}/`)) return false;
  const endpoint = model.slice(`${RUNNINGHUB_CLI_PROVIDER_ID}/`.length).trim().toLowerCase();
  return endpoint.startsWith("bytedance/seedance-2.5-token/") || endpoint.startsWith("minimax/hailuo-h3/");
}

function routeRunningHubCliDirectModel<T extends { model: string }>(payload: T): T {
  const endpoint = payload.model.slice(`${RUNNINGHUB_CLI_PROVIDER_ID}/`.length);
  return {
    ...payload,
    model: `custom:${RUNNINGHUB_CLI_PROVIDER_ID}/${endpoint}`,
  };
}

async function prepareRunningHubCliDirectVideo<T extends { model: string }>(payload: T): Promise<T> {
  const apiKey = (useSettingsStore.getState().apiKeys[RUNNINGHUB_CLI_PROVIDER_ID] ?? "").trim();
  if (!apiKey) {
    throw new Error("请先在 RunningHub CLI 设置中完成授权");
  }
  await setApiKey(`custom:${RUNNINGHUB_CLI_PROVIDER_ID}`, apiKey);
  return routeRunningHubCliDirectModel(payload);
}

function isZhiniaoBaseUrl(baseUrl: string): boolean {
  return /(?:cuai\.token6688\.com|api\.tokengo\.love)/i.test(baseUrl);
}

/**
 * 知鸟 AI(TokenGo)的生成类参考字段只收公网 URL, 不收 data URL / 原始字节。
 * 本地素材先走 POST /v1/files 换取公网 URL 再提交; 已是 http(s) 的原样透传。
 * 上传失败**必须显式报错**: 原样回退 data URL 会被上游直接关闭连接(只表现为
 * "Network error: error sending request"), 完全看不出是参考图不合规导致的。
 */
async function resolveZhiniaoImageReferences(
  referenceImages: string[] | undefined,
  providerId: string,
): Promise<string[] | undefined> {
  if (!referenceImages?.length) return referenceImages;
  const store = useSettingsStore.getState();
  const customApi = store.customApis.find((api) => `custom:${api.id}` === providerId);
  const baseUrl = toSiteRootBaseUrl(customApi?.baseUrl ?? "");
  if (!customApi || (!isZhiniaoProviderId(providerId) && !isZhiniaoBaseUrl(baseUrl))) {
    return referenceImages;
  }
  const apiKey = (store.apiKeys[providerId] ?? "").trim();
  if (!baseUrl || !apiKey) return referenceImages;
  const headers = { Authorization: `Bearer ${apiKey}` };
  return await Promise.all(
    referenceImages.map(async (source, index) => {
      if (/^https?:\/\//i.test(source.trim())) return source;
      try {
        return await uploadZhiniaoReferenceAsset(source, baseUrl, headers, index);
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        throw new Error(`知鸟 AI 参考图上传失败(第 ${index + 1} 张): ${reason}`);
      }
    }),
  );
}

/**
 * 知鸟 AI 把「参考图的用途」放在 model 参数 mode 上, 默认 text-to-image 会**忽略**
 * 随请求送来的参考图。有参考图时必须显式声明, 否则会静默退化成纯文生图:
 * 单图 = image-edit(基于已有图片编辑), 多图 = multi-reference(多图融合生成)。
 */
export function withZhiniaoImageMode<
  T extends { model: string; extraParams?: Record<string, unknown>; referenceImages?: string[] },
>(payload: T): T {
  const usableReferences = (payload.referenceImages ?? []).filter((item) => item?.trim());
  if (usableReferences.length === 0) return payload;
  const extraParams: Record<string, unknown> = { ...(payload.extraParams ?? {}) };
  if (extraParams.image_generation_mode != null) return payload;
  const providerId = payload.model.split("/")[0]?.replace(/^custom:/i, "") ?? "";
  const baseUrl = typeof extraParams.provider_base_url === "string" ? extraParams.provider_base_url : "";
  if (!isZhiniaoProviderId(providerId) && !isZhiniaoBaseUrl(baseUrl)) return payload;
  // Midjourney 的 mode 只有 text-to-image / multi-reference 两档（模型卡 param_schema）：
  // - text-to-image 下 `images` 是「垫图」, 官方允许 1-4 张, 只影响风格/氛围/构图;
  // - multi-reference 是 Blend, 官方要求 **2-4 张**, 只给 1 张会被上游直接 400
  //   「多图融合需要至少 2 张不同的图片」。
  // 所以单张垫图必须留在 text-to-image, 不能因为"有参考图"就一律走融合。
  extraParams.image_generation_mode =
    usableReferences.length > 1
      ? "multi-reference"
      : isMidjourneyImageModel(payload.model)
        ? "text-to-image"
        : "image-edit";
  return { ...payload, extraParams };
}

/**
 * 自定义平台按设置里的请求模式注入 request_mode:
 * sync → 后端同步等待; async → 后端提交任务后轮询。
 */
/**
 * 自定义平台按请求模式注入 request_mode(显式双通道, Infinite-Canvas 风格):
 * sync → 后端同步等待(generate_image 直出); async → 后端提交任务后轮询。
 * 未指定时回退到设置里的 requestMode, 默认 sync。异步必须由平台配置显式开启。
 */
function injectCustomApiRequestMode<T extends { model: string; extraParams?: Record<string, unknown> }>(
  payload: T,
  forceMode?: "sync" | "async",
): T {
  if (!payload.model.startsWith("custom:")) {
    return payload;
  }
  const providerId = payload.model.split("/")[0].replace("custom:", "");
  const customApi = useSettingsStore.getState().customApis.find((api) => api.id === providerId);
  const requestMode = forceMode ?? customApi?.requestMode ?? "sync";
  const extraParams: Record<string, unknown> = {
    ...(payload.extraParams ?? {}),
  };
  // 平台设置是协议的唯一来源。节点可能保存了旧的 protocol 值，不能让
  // 旧值覆盖用户刚在设置中选择的 /v1/chat/completions 或 /v1/responses。
  const protocol =
    customApi?.protocol ??
    (extraParams.protocol === "responses" || extraParams.protocol === "chat" ? extraParams.protocol : "images");
  const referenceImageField =
    extraParams.reference_image_field === "input_image"
      ? "input_image"
      : extraParams.reference_image_field === "images"
        ? "images"
        : extraParams.reference_image_field === "reference_images"
          ? "reference_images"
          : (customApi?.referenceImageField ?? "image");
  const referenceImageEncoding =
    typeof extraParams.reference_image_encoding === "string"
      ? extraParams.reference_image_encoding
      : (customApi?.referenceImageEncoding ?? "auto");
  const imageTransport =
    typeof extraParams.image_transport === "string"
      ? extraParams.image_transport
      : (customApi?.imageTransport ?? "auto");
  if (requestMode === "async") {
    extraParams.request_mode = "async";
  } else {
    // 同步通道: 显式清掉 request_mode, 确保后端走 generate_image 直出而非异步任务
    delete extraParams.request_mode;
  }
  extraParams.protocol = protocol;
  if (customApi?.baseUrl) {
    extraParams.provider_base_url = customApi.baseUrl;
  }
  if (customApi?.referenceAssetUploadUrl) {
    extraParams.reference_asset_upload_url = customApi.referenceAssetUploadUrl;
  }
  if (customApi?.referenceAssetUploadToken) {
    extraParams.reference_asset_upload_token = customApi.referenceAssetUploadToken;
  }
  if (customApi?.capabilities?.confidence === "high" && customApi.capabilities.videoSubmitPath) {
    extraParams.video_submit_path = customApi.capabilities.videoSubmitPath;
  }
  if (customApi?.capabilities?.confidence === "high" && customApi.capabilities.videoQueryPath) {
    extraParams.video_query_path = customApi.capabilities.videoQueryPath;
  }
  if (customApi?.capabilities?.confidence === "high" && customApi.capabilities.videoTransport) {
    // 同一平台下可能混挂多条链路(api666888: media 信封 + 火山方舟)。按模型覆盖优先,
    // 查不到时回落到平台级 transport —— 模型名取 `custom:<id>/<model>` 的斜杠之后部分。
    const modelName = payload.model.split("/").slice(1).join("/");
    const perModel = customApi.capabilities.videoTransports?.[modelName];
    extraParams.video_transport = perModel ?? customApi.capabilities.videoTransport;
  }
  if (
    extraParams.video_reference_encoding == null &&
    customApi?.capabilities?.confidence === "high" &&
    customApi.capabilities.videoReferenceEncoding &&
    customApi.capabilities.videoReferenceEncoding !== "unknown"
  ) {
    extraParams.video_reference_encoding = customApi.capabilities.videoReferenceEncoding;
  }
  const providerBaseUrl = customApi?.baseUrl?.trim().toLowerCase() ?? "";
  // 帧间 API 是异步任务协议，图片和视频都必须由前端专有链路提交、轮询并
  // 携带 Bearer 下载结果。按 Base URL 兜底，用户手动新增或改平台名称也能命中。
  if (isZhenjianProvider(providerId, providerBaseUrl)) {
    extraParams.request_mode = "async";
    extraParams.image_transport = "zhenjian-task-api";
    extraParams.video_transport = "zhenjian-task-api";
  }
  // 字子动画: 图片/视频/音频三条链路都走专有协议(见 @/commands/zzdhApi)。
  // 判据同时看平台 id(可能是中文「字子动画」)与 Base URL。
  if (isZzdhProvider(providerId, providerBaseUrl)) {
    extraParams.video_transport = "zzdh-v8-video";
    extraParams.audio_transport = "zzdh-openai-audio";
    // 参考图字段: 官方模型页是 reference_images 对象数组。通用 'image' 写法平台虽会
    // 自动对齐, 这里仍统一升级成文档原生字段; 用户显式选过 images / input_image 则保留。
    if (referenceImageField === "image") {
      extraParams.reference_image_field = "reference_images";
    }
  }
  if (providerId === "sub2api-video" || isRjmVideoApiBaseUrl(providerBaseUrl)) {
    extraParams.video_transport = "sub2api-video";
  }
  if (providerId === "binghuo" || providerBaseUrl.includes("api.7tai.cc")) {
    extraParams.video_transport = "binghuo-video";
  }
  if (providerId === "wgspai" || providerBaseUrl.includes("api.wgspai.cn")) {
    extraParams.video_transport = "wgspai-video";
  }
  if (
    providerId === "zhiniao" ||
    providerBaseUrl.includes("cuai.token6688.com") ||
    providerBaseUrl.includes("api.tokengo.love")
  ) {
    extraParams.video_transport = "zhiniao-video";
  }
  // 筷子AI(aiopenapi.kuaizi.cn): 与火山方舟同形, 只有路径前缀不同
  // (`/ai-open-platform-api/api/v3/contents/generations/tasks`)。不加这条会落到
  // 通用 OpenAI Video 分支发 `/v1/videos/generations` —— 该站没有这个路径, 直接 404;
  // 协议层(ark.rs)按 Base URL 自己切前缀, 所以这里只负责挑对 transport。
  if (providerId === "kz-ai" || isKuaiziBaseUrl(providerBaseUrl)) {
    extraParams.video_transport = "ark-anmiao";
  }
  // likeai520(Seedance 独立分组): 用户手动添加平台时 capabilities.videoTransport 可能
  // 为空, 按 Base URL 兜底 —— 否则会掉到通用 OpenAI Video 分支, 发出
  // `/v1/videos/generations`(该站只有 `/v1/videos`)拿 404。
  if (
    providerId === "likeai520" ||
    providerBaseUrl.includes("api.likeai520.cc") ||
    providerBaseUrl.includes("likeai520.cc")
  ) {
    extraParams.video_transport = "likeai-video";
  }
  // RunningHub: 「模型」就是官方端点 ID(`kling-v3.0-pro/image-to-video`), 而且
  // **每个端点的参数 schema 都不一样**(参考图字段有 imageUrl / firstImageUrl +
  // lastImageUrl / firstFrameUrl + lastFrameUrl 三种写法, 画幅有 aspectRatio /
  // ratio / size 三种), 还有一批必填但不由用户驱动的固定参数。平台对 schema 外的
  // 键回 PARAMS_INVALID 而**不是忽略**, 所以字段表必须随请求交给后端 ——
  // `video_protocols/runninghub.rs` 刻意不认识任何具体模型, 只按这份说明装填。
  // 端点 ID 是模型名里**第一段斜杠之后的全部**(端点自己还带斜杠, 不能按斜杠切段)。
  if (isRunningHubProviderId(providerId) || isRunningHubBaseUrl(customApi?.baseUrl)) {
    const videoPayload = payload as T & {
      referenceImages?: string[];
      referenceAudio?: string[];
      imageMode?: "reference" | "first-last";
    };
    extraParams.video_transport = RUNNINGHUB_VIDEO_TRANSPORT;
    if (providerId === RUNNINGHUB_CLI_PROVIDER_ID && extraParams.provider_base_url == null) {
      extraParams.provider_base_url = RUNNINGHUB_CLI_BASE_URL;
    }
    const endpointId = payload.model.split("/").slice(1).join("/").trim();
    const hasImages = (videoPayload.referenceImages?.length ?? 0) > 0;
    const hasVideos = Array.isArray(extraParams.reference_videos) && extraParams.reference_videos.length > 0;
    const hasAudios = (videoPayload.referenceAudio?.length ?? 0) > 0;
    const inputMode =
      videoPayload.imageMode === "first-last"
        ? "first-last"
        : hasVideos || hasAudios
          ? "multimodal"
          : hasImages
            ? "image"
            : "text";
    const resolvedEndpointId = resolveRunningHubVideoEndpointForInput(endpointId, inputMode);
    const requestEndpointId = resolvedEndpointId ?? endpointId;
    if (resolvedEndpointId && resolvedEndpointId !== endpointId) {
      // endpoint 是模型家族的 canonical id；真正请求端点按输入类型选。
      extraParams.runninghub_endpoint = requestEndpointId;
    }
    const spec = runningHubVideoExtraParams(requestEndpointId);
    if (spec) {
      extraParams.runninghub_video = spec;
    }
    // 查不到说明端点 ID 不在官方目录快照里(用户手填了别的端点), 此时不发说明,
    // 由后端回落到保守字段映射 —— 能提交就提交, 被平台拒也会带回可读的
    // errorCode / errorMessage, 比在这里硬拦更利于排查。
  }
  if (extraParams.reference_image_field == null) {
    extraParams.reference_image_field = referenceImageField;
  }
  if (extraParams.reference_image_encoding == null) {
    extraParams.reference_image_encoding = referenceImageEncoding;
  }
  if (extraParams.image_transport == null) {
    extraParams.image_transport = imageTransport;
  }
  return {
    ...payload,
    extraParams,
  };
}

/**
 * 参考图引用标记本地化:
 * 画布提示词里用 `@图N` 引用参考图(提交前被去掉 @ 变为 `图N`),
 * 参考图按数组顺序传给后端(image_urls / urls / image_base64s)。
 * 英文模型(fal / ppio gemini)的引用协议是 `Image N`, 中文 `图N` 会被当作普通文字,
 * 导致模型无法把引用与参考图对应 —— 这里按模型把标记转换成协议语言。
 * 仅当 token 前是行首/空白/标点时视为引用, 避免误伤正文里的"如图1所示"等普通文字。
 */
export function localizeReferenceTokens(prompt: string, model: string): string {
  if (!prompt) return prompt;
  const usesEnglishProtocol = model.startsWith("fal/") || model.startsWith("ppio/");
  if (!usesEnglishProtocol) return prompt;

  return prompt.replace(
    /(^|[\s，。；：、,.;:！？!?（）()【】[\]"'“”‘’])(@?\s*图)(\d+)/g,
    (_match, prefix: string, _marker: string, index: string) => `${prefix}Image ${index}`,
  );
}

const CUSTOM_IMAGE_REFERENCE_TOTAL_BUDGET = 8_000_000;
const CUSTOM_IMAGE_REFERENCE_MAX_DIMENSION = 2048;
const CUSTOM_IMAGE_REFERENCE_QUALITY = 0.9;
const imageReferenceDataUrlCache = new Map<string, string>();

/**
 * 参考图片直传: http(s) URL 直接透传(平台可下载); 本地路径/dataURL 转 base64 内嵌。
 * 部分图片中转会在接收多张 4K data URL 时直接关闭连接而不返回 HTTP 状态。
 * 自定义图片模型因此为本地大图预留总共约 8MB 的请求预算；小图不会重编码。
 */
async function normalizeReferenceUrls(
  urls: string[] | undefined,
  options?: { compactCustomImages?: boolean },
): Promise<string[] | undefined> {
  if (!urls?.length) return undefined;
  const compactCustomImages = options?.compactCustomImages === true;
  const nonEmptyUrls = urls.map((url) => url.trim()).filter(Boolean);
  const perImageBudget = Math.max(
    1_500_000,
    Math.floor(CUSTOM_IMAGE_REFERENCE_TOTAL_BUDGET / Math.max(1, nonEmptyUrls.length)),
  );

  return await Promise.all(
    nonEmptyUrls.map(async (url) => {
      if (/^https?:\/\//i.test(url)) return url;

      const rawDataUrl = imageReferenceDataUrlCache.get(url) ?? (await imageUrlToDataUrl(url));
      imageReferenceDataUrlCache.set(url, rawDataUrl);
      if (!compactCustomImages || rawDataUrl.length <= perImageBudget) return rawDataUrl;

      return await createCompactImageDataUrl(
        url,
        CUSTOM_IMAGE_REFERENCE_MAX_DIMENSION,
        CUSTOM_IMAGE_REFERENCE_QUALITY,
        perImageBudget,
      );
    }),
  );
}

/**
 * 平台侧是**远端**去下载参考图的: 本机/内网地址(loopback、私网段、.local 等)
 * 远端一定取不到, 实测提交后异步失败 `invalid reference image: upstream returned HTTP 502`。
 * 这类地址必须先在本地读成 data URL 再交出, 不能当公网 URL 直传。
 */
export function isPubliclyReachableHttpUrl(source: string): boolean {
  let host: string;
  try {
    host = new URL(source).hostname.toLowerCase();
  } catch {
    return false;
  }
  if (!host) return false;
  if (host === "localhost" || host.endsWith(".localhost")) return false;
  if (host.endsWith(".local") || host.endsWith(".internal") || host.endsWith(".lan")) return false;
  if (host.startsWith("[") || host.includes(":")) {
    // IPv6: 环回 / 唯一本地地址(fc00::/7) / 链路本地(fe80::/10)
    const bare = host.replace(/^\[|\]$/g, "");
    if (bare === "::1" || bare === "::") return false;
    if (/^f[cd]/i.test(bare) || /^fe[89ab]/i.test(bare)) return false;
  }
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) {
    const [a, b] = host.split(".").map(Number);
    if (a === 0 || a === 127 || a === 10) return false;
    if (a === 172 && b >= 16 && b <= 31) return false;
    if (a === 192 && b === 168) return false;
    if (a === 169 && b === 254) return false;
  }
  return true;
}

/**
 * 参考视频来源（`extra_params.reference_videos`）。
 *
 * 节点在「上游接了视频 + 当前协议吃参考视频」时写这个字段；这里只负责把本地文件
 * 换成平台能读的地址，是否该带这个字段由节点按协议能力决定
 * （见 `models/videoReferenceSupport.ts`）。
 */
function readReferenceVideoSources(extraParams: Record<string, unknown> | undefined): string[] {
  const value = extraParams?.reference_videos;
  if (!Array.isArray(value)) return [];
  return value
    .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
    .map((item) => item.trim());
}

/**
 * 「只收公网 URL 的平台」参考素材解析 —— 筷子AI 与 likeai520 共用。
 *
 * 它们**都没有素材上传接口**, 本地素材必须先换公网地址, 否则 4~14MB 的 data URL 会被
 * 上游一句 `content[1].image_url.url is too long (…chars, max 4000)` 直接打回。
 *
 * 🔴 **视频生成有两条入口**, 两处都要调这个函数, 漏一处就会出现「有时能跑、有时报
 * url too long」—— 取决于这一次走的是异步 job 还是同步直调:
 *   1. `submitVideoGenerationJob`(画布默认走这条, 提交完轮询)
 *   2. `generateVideo`(本地 CLI / 兼容 worker / 同步回退)
 *
 * 返回 `null` 表示该平台不吃这一套, 调用方继续用各自的既有逻辑(知鸟 / 通用 data URL)。
 */
async function resolveHostedVideoReferences(params: {
  /** `custom:<平台 id>/<模型>` */
  modelId: string;
  extraParams?: Record<string, unknown>;
  imageSources: string[];
  audioSources: string[];
  /** 参考视频（上游连进来的视频输入）。 */
  videoSources?: string[];
}): Promise<{ images: string[]; audios: string[]; videos: string[] } | null> {
  const baseUrl =
    typeof params.extraParams?.provider_base_url === "string"
      ? params.extraParams.provider_base_url
      : undefined;
  const profile = resolveVideoModelProfile(params.modelId, baseUrl);
  const providerKey = params.modelId.split("/")[0] ?? "";
  if (profile.id === "kuaizi-video") {
    return await resolveKuaiziVideoReferences({
      images: params.imageSources,
      audios: params.audioSources,
      videos: params.videoSources,
      kuaiziBaseUrl: baseUrl,
      kuaiziApiKey: useSettingsStore.getState().apiKeys[providerKey] ?? "",
      ...resolveKuaiziVideoLimits(params.modelId.split("/").slice(1).join("/")),
    });
  }
  if (profile.id === "likeai-video") {
    // 用户在平台上显式配了自己的「素材上传地址」→ 保持原样交后端, 显式配置优先。
    const ownUploadHostRaw = params.extraParams?.reference_asset_upload_url;
    const ownUploadHost =
      typeof ownUploadHostRaw === "string" && ownUploadHostRaw.trim().length > 0;
    if (ownUploadHost) return null;
    return await uploadReferencesViaImageHost({
      images: params.imageSources,
      audios: params.audioSources,
      videos: params.videoSources,
    });
  }
  return null;
}

/** 视频参考图默认使用 OpenAI Video API 可接受的 URL / Data URL。 */
async function normalizeVideoReferenceImages(
  imageUrls: string[] | undefined,
  extraParams: Record<string, unknown> | undefined,
): Promise<string[] | undefined> {
  if (!imageUrls?.length) return undefined;
  const useZzdhCompactImage = extraParams?.video_transport === "zzdh-v8-video";
  const videoEncoding =
    extraParams?.video_reference_encoding === "raw_base64"
      ? "raw_base64"
      : extraParams?.video_reference_encoding === "url"
        ? "url"
        : "data_url";
  // zzdh 官方文档: 素材支持 data: base64, 单图上限 20MB。
  // 但整包 task payload 有限制(实测传大图会 HTTP 400 task payload too large)。
  // 本地图策略: 小图(≤预算)无损直传, 大图压缩到 2048px/0.9(接近视觉无损);
  // 总 data URL 预算控制在 ~3MB, 多图按图数分摊, 单图下限 400KB。
  const zzdhImageBudget = Math.max(400_000, Math.floor(3_000_000 / Math.max(1, imageUrls.length)));
  const zzdhMaxDimension = 2048;
  const zzdhQuality = 0.9;

  return await Promise.all(
    imageUrls.map(async (imageUrl) => {
      const source = imageUrl.trim();
      if (!source) return source;
      if (/^https?:\/\//i.test(source)) {
        if (!useZzdhCompactImage) return source;
        // 官方文档: 素材支持公网 HTTP(S) URL 或 data: Base64。
        // 公网 URL 且路径带图片扩展名 → 直接无损透传(官方最清晰方式);
        // 无扩展名的签名 URL 可能被上游拒绝(Kling 文档), 才压缩成 data URL 兜底。
        if (isPubliclyReachableHttpUrl(source) && /\.(jpe?g|png|webp|gif|bmp|heic)(\?|#|$)/i.test(source)) {
          return source;
        }
        try {
          return await createCompactImageDataUrl(source, zzdhMaxDimension, zzdhQuality, zzdhImageBudget);
        } catch {
          // If a remote host blocks browser-side image reads, its public URL is
          // still usable by the provider and is much smaller than a data URL.
          return source;
        }
      }
      const dataUrl = useZzdhCompactImage
        ? await resolveZzdhReferenceDataUrl(source, zzdhMaxDimension, zzdhQuality, zzdhImageBudget)
        : await imageUrlToDataUrl(source);
      if (videoEncoding === "raw_base64" && dataUrl.startsWith("data:")) {
        return dataUrl.split(",", 2)[1] ?? dataUrl;
      }
      return dataUrl;
    }),
  );
}

/**
 * 本地图最清晰策略: 先转无损原始 data URL, 未超预算直接使用(完全不损失画质);
 * 超预算(大图/多图)才压缩到 maxDimension / quality, 保证请求体不超限。
 */
async function resolveZzdhReferenceDataUrl(
  source: string,
  maxDimension: number,
  quality: number,
  budget: number,
): Promise<string> {
  const cacheKey = source.trim();
  const cached = referenceDataUrlCache.get(cacheKey);
  const rawDataUrl = cached ?? (await imageUrlToDataUrl(source));
  if (!cached) {
    referenceDataUrlCache.set(cacheKey, rawDataUrl);
  }
  if (rawDataUrl.length <= budget) {
    return rawDataUrl;
  }
  return await createCompactImageDataUrl(source, maxDimension, quality, budget);
}

const referenceDataUrlCache = new Map<string, string>();

/**
 * 即梦画布 CLI 的模型前缀。
 * 刻意写成**字面量**而不复用 registry 的常量: 这是协议的一部分, 一旦 barrel 导出出问题
 * 会变成 `${undefined}/` 从而静默落到通用 OpenAI 视频通道, 报「仅支持自定义平台」。
 */
const JIMENG_CANVAS_MODEL_PREFIX = "jimeng-canvas/";

export const tauriAiGateway: AiGateway = {
  setApiKey: async (provider, apiKey) => {
    if (provider === RUNNINGHUB_CLI_PROVIDER_ID) {
      await setApiKey(`custom:${RUNNINGHUB_CLI_PROVIDER_ID}`, apiKey);
      return;
    }
    // 🔴 本地 CLI 平台没有 API Key, 推给 Rust 只会变成 `Unknown provider: xxx`
    // 并让整个生成任务失败。调用点散落在 Canvas 多处(提交前 / 轮询前), 逐个加条件必漏 ——
    // 统一在这个唯一入口拦掉。注意必须放在 RunningHub 分支之后(它要转成 custom: 再推)。
    if (isApiKeylessProvider(provider)) {
      return;
    }
    await setApiKey(provider, apiKey);
  },
  generateImage: async (payload: GenerateImagePayload) => {
    // RunningHub **画布**（rhtvcli）：与视频同一套节点语义，见下方 generateVideo 的说明。
    if (payload.model.startsWith(`${RHTV_CANVAS_PROVIDER_ID}/`)) {
      const model = payload.model.slice(`${RHTV_CANVAS_PROVIDER_ID}/`.length);
      const sources = await normalizeUrlsForCli(payload.referenceImages, "image");
      return await persistImageLocally(
        await generateRhtvCanvasModel({
          executable: rhtvExecutable(),
          model,
          prompt: payload.prompt,
          // 图片节点的 `size` 就是分辨率档位（1K/2K）；画布把它叫 `whResolution`。
          params: [
            payload.aspectRatio ? `aspectRatio=${payload.aspectRatio}` : "",
            payload.size ? `resolution=${payload.size}` : "",
            ...rhtvCustomParams(payload.extraParams),
          ].filter(Boolean),
          images: sources,
          kind: "image",
        }),
      );
    }

    // 显式同步通道(等价 Infinite-Canvas /api/generate): 强制 request_mode=sync,
    // 后端走 generate_image 直出, 不创建异步任务, 避免 poll 不收敛导致的永久转圈。
    const providerId = payload.model.split("/")[0]?.replace(/^custom:/i, "") ?? "";
    const providerBaseUrl =
      typeof payload.extraParams?.provider_base_url === "string"
        ? payload.extraParams.provider_base_url
        : (useSettingsStore.getState().customApis.find((api) => api.id === providerId)?.baseUrl ?? "");
    const injected = withZhiniaoImageMode(
      injectCustomApiRequestMode(payload, isZhenjianProvider(providerId, providerBaseUrl) ? "async" : "sync"),
    );
    // 图片直传: http URL 透传。本地多张大图为自定义中转压缩到安全请求体大小。
    const normalizedReferenceImages = await normalizeReferenceUrls(injected.referenceImages, {
      compactCustomImages: injected.model.startsWith("custom:"),
    });
    // 知鸟 AI 只收公网 URL, 本地参考图先上传 /v1/files 换 URL。
    const referenceImages = await resolveZhiniaoImageReferences(
      normalizedReferenceImages,
      injected.model.split("/")[0] ?? "",
    );
    const mergedExtraParams = mergeImageCountForModel(
      mergeNegativePrompt(injected),
      payload.imageCount,
      payload.model,
    );
    const isMidjourney = isMidjourneyImageModel(payload.model);

    return await generateImage({
      prompt: localizeReferenceTokens(payload.model === CODEX_IMAGE ? payload.prompt : withAspectRatioRequirement(payload.prompt, payload.aspectRatio), payload.model),
      negative_prompt: payload.negativePrompt,
      model: payload.model,
      size: payload.size,
      aspect_ratio: payload.aspectRatio,
      // MJ 的张数走 extra_params.count（组数），不要再带 image_count —— 后端会把它写成 n。
      image_count: isMidjourney ? undefined : payload.imageCount,
      reference_images: referenceImages,
      extra_params: mergedExtraParams,
    });
  },
  submitGenerateImageJob: async (payload: GenerateImagePayload) => {
    // 只有平台明确配置 requestMode=async 时才进入任务轮询；普通 OpenAI
    // 兼容接口走同步提交，避免猜测不存在的查询端点导致永久 pending。
    const injected = withZhiniaoImageMode(injectCustomApiRequestMode(payload));
    // 图片直传: http URL 透传。本地多张大图为自定义中转压缩到安全请求体大小。
    const normalizedReferenceImages = await normalizeReferenceUrls(injected.referenceImages, {
      compactCustomImages: injected.model.startsWith("custom:"),
    });
    const referenceImages = await resolveZhiniaoImageReferences(
      normalizedReferenceImages,
      injected.model.split("/")[0] ?? "",
    );
    const mergedExtraParams = mergeImageCountForModel(
      mergeNegativePrompt(injected),
      payload.imageCount,
      payload.model,
    );
    const isMidjourney = isMidjourneyImageModel(payload.model);
    // 即梦 CLI 的画幅由 `--ratio` 直接决定, 不需要(也不该)往提示词里追加画幅约束;
    // 其余平台依赖这句英文兜底上游忽略 aspect_ratio 参数的情况。
    // 这里按整个 provider 前缀判断: 普通图片(`image-*`)与超清(`upscale`)都算。
    const isJimengCliImage =
      payload.model.startsWith(`${JIMENG_CLI_PROVIDER_ID}/`) ||
      payload.model.startsWith(`${JIMENG_CANVAS_CLI_PROVIDER_ID}/`) ||
      payload.model.startsWith(`${JIMENG_NOVEL_CLI_PROVIDER_ID}/`);
    const prompt = localizeReferenceTokens(
      isJimengCliImage || payload.model === CODEX_IMAGE ? payload.prompt : withAspectRatioRequirement(payload.prompt, payload.aspectRatio),
      payload.model,
    );
    return await submitGenerateImageJob({
      prompt,
      negative_prompt: payload.negativePrompt,
      model: payload.model,
      size: payload.size,
      aspect_ratio: payload.aspectRatio,
      image_count: isMidjourney ? undefined : payload.imageCount,
      reference_images: referenceImages,
      extra_params: mergedExtraParams,
    });
  },
  getGenerateImageJob,
  getGenerateVideoJob: async (jobId: string) => {
    const localJob = compatibilityVideoJobs.get(jobId);
    // 本地 CLI 任务只要还在跑就仍可能停在「提交前」阶段: 即梦两条链路的后端都按
    // clientJobId 记账, 在素材上传 / 建节点 / node run 之间逐段检查取消标志。
    // 这里如实报 cancelable: true; 真正来不及取消时 cancelGenerateVideoJob 会回
    // too_late, 节点上的取消入口随之收掉 —— 不能在前端假装一个已经晚了的状态。
    return localJob ? { ...localJob, cancelable: localJob.status === "running" } : await getGenerateVideoJob(jobId);
  },
  cancelGenerateVideoJob: async (jobId: string) => {
    const localJob = compatibilityVideoJobs.get(jobId);
    if (!localJob) return await cancelGenerateVideoJob(jobId);
    // 本地 CLI: 先让后端置位取消标志。返回 false 说明这条任务已经不在取消表里
    // (已提交到平台 / 已结束), 对前端就是 too_late。Wan / RunningHub CLI 没有
    // 接这条通道, 后端同样回 false, 行为与旧版一致。
    const accepted = await cancelLocalCliVideo(localJob.client_job_id).catch(() => false);
    return accepted ? ("canceled" as const) : ("too_late" as const);
  },
  submitGenerateVideoJob: async (payload: GenerateVideoPayload, options?: { cancellationNodeId?: string }) => {
    // 提交流水线里的取消检查点。窗口由下游节点持有, 这里只读; 已经取消就抛哨兵,
    // 由调用方走「已取消」分支(不发请求、不报错弹窗)。
    const cancellationNodeId = options?.cancellationNodeId;
    const checkCanceled = () => throwIfVideoSubmissionCanceled(cancellationNodeId);
    checkCanceled();
    const routedPayload = usesRunningHubCliDirectApi(payload.model)
      ? await prepareRunningHubCliDirectVideo(payload)
      : payload;
    checkCanceled();
    // 先按平台设置补全协议参数, 再判定由谁承载这次视频任务。
    // 节点上保存的 extraParams 通常只含模型自身字段, video_transport 与
    // provider_base_url 都是由 injectCustomApiRequestMode 从平台配置(Base URL /
    // capabilities)推导出来的。若只用裸 payload 判定, 炳火 / WGSPAI 这类靠 Base URL
    // 推导 transport 的平台会被误判成通用 OpenAI 视频协议而投给后端任务执行器;
    // 后者对白名单之外的协议直接返回 InvalidRequest, 连一个网络请求都不会发出
    // —— 表现为「点了生成但平台收不到请求」。
    const normalized = injectCustomApiRequestMode(routedPayload, "async");
    checkCanceled();
    if (needsCompatibilityVideoWorker(routedPayload) || needsCompatibilityVideoWorker(normalized)) {
      const jobId = crypto.randomUUID();
      // 后端取消表按 clientJobId 记账。即梦两条链路都会带上它（VideoGenNode 传的
      // payload.clientJobId）；缺省时退回本次 jobId，至少保证取消表不会互相串键。
      const localClientJobId = routedPayload.clientJobId?.trim() || jobId;
      compatibilityVideoJobs.set(jobId, {
        job_id: jobId,
        status: "running",
        result: null,
        error: null,
        client_job_id: localClientJobId,
      });
      // 这里仍传原始 payload: 注入交给 generateVideo 内部统一处理 —— 它还会顺带
      // 保留「节点显式选择的 transport 优先」的补偿分支(见下 :619), 提前注入会把
      // 用户的选择覆盖掉。注意本分支现在只承载本地 CLI 模型；RunningHub 官网
      // 新增但 rh-cli 目录尚未同步的模型会在上面改走可恢复的后端协议：
      // 8 条远程协议已全部由后端任务执行器承载, 不再走这里。
      void tauriAiGateway.generateVideo({ ...routedPayload, clientJobId: localClientJobId }).then(
        (result: string) =>
          compatibilityVideoJobs.set(jobId, {
            job_id: jobId,
            status: "succeeded",
            result,
            error: null,
            client_job_id: localClientJobId,
          }),
        (error: unknown) => {
          // 用户主动取消不是失败: 后端在检查点抛「已取消生成」, 这里把任务记成
          // canceled, 画布轮询会把节点落成中性的「已取消生成」, 不弹红色错误框。
          const canceled = isVideoGenerationCanceledMessage(error);
          compatibilityVideoJobs.set(jobId, {
            job_id: jobId,
            status: canceled ? "canceled" : "failed",
            result: null,
            error: canceled ? null : error instanceof Error ? error.message : String(error),
            client_job_id: localClientJobId,
          });
        },
      );
      // 即梦 CLI / 画布 CLI 在「还没交到平台」这一段可以取消（后端逐段检查）;
      // Wan / RunningHub CLI 没有接这条通道, 仍然立刻收掉入口。
      return { jobId, cancelable: supportsLocalCliCancellation(routedPayload.model) };
    }
    // 复用上面已注入的结果, 不再二次注入。能走到这里说明该平台确实由后端
    // OpenAI 兼容视频任务执行器承载(transport 为空或 openai-video)。
    const injected = normalized;
    const unifiedRequest = toVideoGenerationRequest(routedPayload);
    const imageResources =
      routedPayload.imageMode === "first-last"
        ? [unifiedRequest.firstFrame, unifiedRequest.lastFrame].filter(
            (resource): resource is NonNullable<typeof resource> => Boolean(resource),
          )
        : unifiedRequest.referenceImages;
    const imageSources = imageResources.map((resource) => resource.source);
    const referenceVideoSources = readReferenceVideoSources(injected.extraParams);
    // 知鸟只收公网 URL(videoReferenceEncoding: url): 本地素材先经 /v1/files 换成 URL
    // 再交给后端任务执行器; 筷子AI / likeai520 同一类需求(走共用图床), 其余平台仍走通用规整。
    //
    // 这几步是本链路最长的「还没送到平台」阶段(读本地文件 / 压图 / 上传换 URL),
    // 也是「取消生成」最该起作用的窗口 —— 前后各查一次。
    const hostedReferences = await resolveHostedVideoReferences({
      modelId: routedPayload.model,
      extraParams: injected.extraParams,
      imageSources,
      audioSources: unifiedRequest.referenceAudio
        .map((resource) => resource.source.trim())
        .filter(Boolean),
      videoSources: referenceVideoSources,
    });
    const referenceImages = hostedReferences
      ? (hostedReferences.images.length ? hostedReferences.images : undefined)
      : injected.extraParams?.video_transport === "zhiniao-video"
        ? await resolveZhiniaoImageReferences(imageSources, payload.model.split("/")[0] ?? "")
        : await normalizeVideoReferenceImages(imageSources, injected.extraParams);
    checkCanceled();
    // 参考视频：筷子 / likeai 这类只收公网地址的平台，本地视频必须先换直链，
    // 否则提交时会在异步任务里报 `DownloadFailed`，界面上什么原因都看不到。
    const referenceVideos = hostedReferences ? hostedReferences.videos : referenceVideoSources;
    const extraParamsWithVideos =
      referenceVideos.length > 0
        ? { ...(injected.extraParams ?? {}), reference_videos: referenceVideos }
        : injected.extraParams;
    const jobId = await submitGenerateVideoJob({
      prompt: unifiedRequest.prompt,
      model: unifiedRequest.modelId,
      duration: unifiedRequest.duration,
      aspect_ratio: unifiedRequest.aspectRatio,
      video_resolution: unifiedRequest.videoResolution,
      image_mode: routedPayload.imageMode,
      reference_images: referenceImages,
      reference_audio: hostedReferences
        ? hostedReferences.audios
        : unifiedRequest.referenceAudio.map((resource) => resource.source.trim()).filter(Boolean),
      extra_params: extraParamsWithVideos,
    });
    // 后端已落任务、请求还在飞 —— 取消窗口继续开着, 等 `get_generate_video_job`
    // 报 cancelable: false(平台受理)时由画布关窗。
    return { jobId, cancelable: true };
  },
  generateVideo: async (payload: GenerateVideoPayload) => {
    // RunningHub **画布**（rhtvcli）：节点语义，一次调用里完成建节点→运行→取产物。
    // 参数只传通用字段，Rust 侧会按该模型的实时 schema 过滤（画布对未知字段直接整单拒绝）。
    if (payload.model.startsWith(`${RHTV_CANVAS_PROVIDER_ID}/`)) {
      const model = payload.model.slice(`${RHTV_CANVAS_PROVIDER_ID}/`.length);
      const sources = await normalizeUrlsForCli(payload.referenceImages, "image");
      return await persistVideoLocally(
        await generateRhtvCanvasModel({
          executable: rhtvExecutable(),
          model,
          prompt: payload.prompt,
          // 只传通用名，字段名由 Rust 侧按该模型 schema 映射（`aspectRatio` 还是
          // `whAspectRatio`、`duration` 还是 `videoDuration`，各模型不一样）。
          params: [
            payload.aspectRatio ? `aspectRatio=${payload.aspectRatio}` : "",
            Number.isFinite(payload.duration) ? `duration=${Math.round(payload.duration)}` : "",
            payload.videoResolution ? `resolution=${payload.videoResolution}` : "",
            ...rhtvCustomParams(payload.extraParams),
          ].filter(Boolean),
          // 画布只认上传后的媒体节点：本地路径 / data URL / 外链都由 Rust 侧落成文件再上传。
          images: sources,
          kind: "video",
        }),
      );
    }

    // 🔴 四个本地 CLI 分支（wan / 即梦 CLI / 即梦画布 CLI / RunningHub）返回的都是
    // **它们自己的下载目录**，不是「默认落盘位置」：即梦两条会把产物下到
    // `%APPDATA%\...\jimeng-cli\videos\<run_id>\`，节点从此寄居在 AppData 里，
    // 清缓存 / 重装 / 换机就整批丢。所以每个分支都必须过一遍 `persistVideoLocally`。
    //
    // 漏写的症状不是报错，而是「视频看着好好的，一个月后重装全没了」——
    // `tauriAiGateway.cliPersistence.test.ts` 会扫这份源码守住这条约束。
    //
    // 注意不能只在函数末尾统一包一层：这四个分支都是提前 `return`，末尾那行走不到。
    if (usesRunningHubCliDirectApi(payload.model)) {
      return await tauriAiGateway.generateVideo(await prepareRunningHubCliDirectVideo(payload));
    }
    if (payload.model.startsWith("wan-cli/")) {
      return await persistVideoLocally(
        await generateWanCliVideo({
          client_job_id: payload.clientJobId,
          executable: useWanCliStore.getState().executable,
          prompt: payload.prompt,
          model_version: payload.model.slice("wan-cli/".length),
          duration: payload.duration,
          aspect_ratio: payload.aspectRatio,
          video_resolution: payload.videoResolution,
          image_mode: payload.imageMode,
          reference_images: await normalizeReferenceUrls(payload.referenceImages),
          reference_audio: payload.referenceAudio,
        }),
      );
    }
    if (payload.model.startsWith(`${JIMENG_CLI_PROVIDER_ID}/`)) {
      const referenceImages = await normalizeReferenceUrls(payload.referenceImages);
      const referenceAudio = payload.referenceAudio?.map((audioUrl) => audioUrl.trim()).filter(Boolean);
      // 参考视频只走本地路径（后端物化成临时文件再传 `--video`）：这条链路是本地
      // CLI，转 data URL 只会让几十 MB 素材白过一遍 IPC。
      // 首尾帧模式的子命令只有 `--first` / `--last`，塞不进视频 —— 节点上已经标了
      // 「不会提交」，这里必须真的丢掉，否则后端会直接报错退单。
      const referenceVideos =
        payload.imageMode === "first-last"
          ? undefined
          : (payload.extraParams?.reference_videos as string[] | undefined)
              ?.map((item) => item.trim())
              .filter(Boolean);
      const modelVersion = payload.model.slice(`${JIMENG_CLI_PROVIDER_ID}/`.length);

      return await persistVideoLocally(
        await generateJimengCliVideo({
          client_job_id: payload.clientJobId,
          executable: useSettingsStore.getState().jimengCli.executable,
          prompt: payload.prompt,
          model_version: modelVersion,
          duration: payload.duration,
          aspect_ratio: payload.aspectRatio,
          video_resolution: payload.videoResolution,
          image_mode: payload.imageMode,
          reference_images: referenceImages,
          reference_videos: referenceVideos,
          reference_audio: referenceAudio,
        }),
      );
    }
    if (payload.model.trim().startsWith(JIMENG_CANVAS_MODEL_PREFIX)) {
      const referenceImages = (await normalizeReferenceUrls(payload.referenceImages)) ?? [];
      const model = payload.model.trim().slice(JIMENG_CANVAS_MODEL_PREFIX.length);
      // 参考视频**不转 data URL**：这条链路是本地 CLI，Rust 侧直接读本地文件再
      // `resource upload`；转成 base64 只是白白让几十 MB 素材过一遍 IPC。
      // 首尾帧模式的 `--ref` 只收 1~2 张图，多挂视频会被 CLI 拒，所以此时不带。
      const referenceVideos =
        payload.imageMode === "first-last"
          ? []
          : ((payload.extraParams?.reference_videos as string[] | undefined) ?? [])
              .map((item) => item.trim())
              .filter(Boolean);
      // 画布 CLI 的模式是显式的: 有首尾帧 → first_last_frame, 有参考图/视频/音频 → m2v,
      // 都没有 → t2v。音频也算 m2v —— 只有音频时判成 t2v 等于把音频白传一遍。
      const hasReferenceAudio = (payload.referenceAudio ?? []).some((item) => item.trim());
      const mode =
        payload.imageMode === "first-last"
          ? "first_last_frame"
          : referenceImages.length > 0 || referenceVideos.length > 0 || hasReferenceAudio
            ? "m2v"
            : "t2v";
      // 分辨率必须用该模型自己的写法（happyhorse/wan 是大写 720P, seedance 是小写 720p）。
      // 顺手校验一遍：换过模型的节点会留下旧分辨率（例如样片模型只有 480p，
      // 节点上却还写着 720p），服务端只会甩一句含糊的 `service.2`（"request as invalid"），
      // 完全看不出是分辨率不合法。
      const definition = getVideoModel(payload.model.trim());
      const requestedResolution = (payload.videoResolution ?? "").trim();
      const supportedResolutions = definition?.resolutions?.map((item) => item.value) ?? [];
      if (
        requestedResolution &&
        supportedResolutions.length > 0 &&
        !supportedResolutions.some(
          (value) => value.toLowerCase() === requestedResolution.toLowerCase(),
        )
      ) {
        throw new Error(
          `${definition?.displayName ?? model} 只支持 ${supportedResolutions.join(" / ")}，` +
            `当前节点选的是 ${requestedResolution}。请先把分辨率改成 ${supportedResolutions[0]} 再生成`
        );
      }
      // 一个 LenTalk 工程一张即梦画布；解析失败返回 undefined，后端退回共享画布兜底。
      // 不能因此中断生成 —— 画布只是归档位置，产物才是用户等的东西。
      const canvasExecutable = useJimengCanvasCliStore.getState().executable;
      const canvasProjectId = await ensureJimengCanvasProject(canvasExecutable);
      return await persistVideoLocally(
        await generateJimengCanvasVideo({
          executable: canvasExecutable,
          projectId: canvasProjectId,
          clientJobId: payload.clientJobId,
          prompt: payload.prompt,
          model,
          mode,
          duration: payload.duration,
          aspectRatio: payload.aspectRatio,
          resolution: supportedResolutions.find(
            (value) => value.toLowerCase() === requestedResolution.toLowerCase(),
          ) || requestedResolution || definition?.defaultResolution || "720p",
          referenceImages,
          referenceVideos,
          // 音频参考同样要带上: m2v 支持最多 10 个, 少了这一步模型只看到图片。
          referenceAudio: payload.referenceAudio?.map((item) => item.trim()).filter(Boolean),
        }),
      );
    }
    if (payload.model.startsWith(`${JIMENG_NOVEL_CLI_PROVIDER_ID}/`)) {
      const model = payload.model.slice(`${JIMENG_NOVEL_CLI_PROVIDER_ID}/`.length);
      const referenceImages = (payload.referenceImages ?? [])
        .map((item) => item.trim())
        .filter(Boolean);
      const referenceVideos =
        payload.imageMode === "first-last"
          ? []
          : ((payload.extraParams?.reference_videos as string[] | undefined) ?? [])
              .map((item) => item.trim())
              .filter(Boolean);
      const referenceAudio = (payload.referenceAudio ?? [])
        .map((item) => item.trim())
        .filter(Boolean);
      return await persistVideoLocally(
        await generateJimengNovelVideo({
          executable: useJimengNovelCliStore.getState().executable,
          prompt: payload.prompt,
          model,
          duration: payload.duration,
          aspectRatio: payload.aspectRatio,
          resolution: payload.videoResolution,
          referenceImages: referenceImages.length ? referenceImages : undefined,
          referenceVideos: referenceVideos.length ? referenceVideos : undefined,
          referenceAudio: referenceAudio.length ? referenceAudio : undefined,
        }),
      );
    }
    if (payload.model.startsWith(`${RUNNINGHUB_CLI_PROVIDER_ID}/`)) {
      const canonicalEndpoint = payload.model.slice(`${RUNNINGHUB_CLI_PROVIDER_ID}/`.length);
      const sources = await normalizeUrlsForCli(payload.referenceImages, "image");
      const videos = await normalizeUrlsForCli(
        payload.extraParams?.reference_videos as string[] | undefined,
        "video",
      );
      const audios = await normalizeUrlsForCli(payload.referenceAudio, "audio");
      const inputMode = payload.imageMode === "first-last"
        ? "first-last"
        : videos?.length || audios?.length
          ? "multimodal"
          : sources?.length
            ? "image"
            : "text";
      const endpoint = resolveRunningHubVideoEndpointForInput(canonicalEndpoint, inputMode) ?? canonicalEndpoint;
      const spec = resolveRunningHubVideoEndpoint(endpoint);
      const body = spec
        ? buildRunningHubRequestBody(spec, {
            prompt: payload.prompt,
            images: sources ?? [],
            videos,
            audios,
            duration: payload.duration,
            aspectRatio: payload.aspectRatio,
            resolution: payload.videoResolution,
          })
        : {};
      return await persistVideoLocally(
        await generateRunningHubCliModel({
          executable: useRunningHubCliStore.getState().executable,
          endpoint,
          prompt: payload.prompt,
          images: sources,
          video: videos?.[0],
          audio: audios?.[0],
          params: Object.entries(body)
            .filter(([key]) => key !== (spec?.fields.prompt ?? "prompt") && ![spec?.fields.image, spec?.fields.imageList, spec?.fields.video, spec?.fields.videoList, spec?.fields.audio, spec?.fields.audioList].includes(key))
            .map(([key, value]) => `${key}=${typeof value === "boolean" ? String(value) : String(value)}`),
          output_kind: "video",
        }),
      );
    }

    // 视频语义固定为异步任务(提交+轮询), 不受图片默认 sync 影响
    const requestedTransport = payload.extraParams?.video_transport;
    const injected = injectCustomApiRequestMode(payload, "async");
    // 动作控制 / 对口型是 Kling 专用 endpoint, 字子动画是 /v8 专用 endpoint: 两者
    // 都不能被平台级探测出来的通用视频 transport 覆盖。这里必须**回填节点自己选中的
    // 那个值** —— 早先写死成 "kling-control" 会把字子动画节点错路由到 Kling 接口。
    if (requestedTransport === "kling-control" || requestedTransport === "zzdh-v8-video") {
      injected.extraParams = {
        ...(injected.extraParams ?? {}),
        video_transport: requestedTransport,
      };
    }
    const profile = resolveVideoModelProfile(
      payload.model,
      typeof injected.extraParams?.provider_base_url === "string" ? injected.extraParams.provider_base_url : undefined,
    );
    if (profile.status === "pending-adaptation") {
      throw new Error(profile.unavailableReason ?? "该视频模型尚未完成独立适配");
    }
    const unifiedRequest = toVideoGenerationRequest(payload);
    const imageResources =
      payload.imageMode === "first-last"
        ? [unifiedRequest.firstFrame, unifiedRequest.lastFrame].filter(
            (resource): resource is NonNullable<typeof resource> => Boolean(resource),
          )
        : unifiedRequest.referenceImages;
    // 筷子AI / likeai520 都**没有素材上传接口**, 参考素材只能给公网 URL —— 与异步 job
    // 入口共用同一份解析(见 resolveHostedVideoReferences), 两处必须同源。
    const hostedReferences = await resolveHostedVideoReferences({
      modelId: payload.model,
      extraParams: injected.extraParams,
      imageSources: imageResources.map((resource) => resource.source),
      audioSources: unifiedRequest.referenceAudio
        .map((resource) => resource.source.trim())
        .filter(Boolean),
      videoSources: readReferenceVideoSources(injected.extraParams),
    });
    const referenceImages = hostedReferences
      ? (hostedReferences.images.length ? hostedReferences.images : undefined)
      : await normalizeVideoReferenceImages(
          imageResources.map((resource) => resource.source),
          injected.extraParams,
        );
    // 音频直传: 直接把上游音频 URL 数组透传给后端(不做 /v1/files 上传),
    // 由后端按 audio_url / audio_urls 字段提交给平台。
    const referenceAudio = hostedReferences
      ? hostedReferences.audios
      : unifiedRequest.referenceAudio
          .map((resource) => resource.source)
          .map((audioUrl) => audioUrl.trim())
          .filter(Boolean);
    const rawReferenceVideos = readReferenceVideoSources(injected.extraParams);
    const referenceVideos = hostedReferences ? hostedReferences.videos : rawReferenceVideos;
    const extraParamsWithVideos =
      referenceVideos.length > 0
        ? { ...(injected.extraParams ?? {}), reference_videos: referenceVideos }
        : injected.extraParams;
    const generatedUrl = await generateVideo({
      prompt: unifiedRequest.prompt,
      model: unifiedRequest.modelId,
      duration: unifiedRequest.duration,
      aspect_ratio: unifiedRequest.aspectRatio,
      video_resolution: unifiedRequest.videoResolution,
      image_mode: payload.imageMode,
      reference_images: referenceImages,
      reference_audio: referenceAudio,
      extra_params: extraParamsWithVideos,
    });
    // 平台回的是自家 CDN 的**临时**链接，这里统一抓成本地文件再交给上层。
    // 本地 CLI 分支走不到这里（它们各自提前 return，已在上面各分支里落盘）；
    // 落盘失败也会回退远端 URL，不会丢结果。
    return await persistVideoLocally(generatedUrl);
  },
  upscaleVideo: async (payload: UpscaleVideoPayload) => {
    const api = useSettingsStore
      .getState()
      .customApis.find((item) => item.id === payload.model.split("/")[0]?.replace("custom:", ""));
    const providerBaseUrl =
      typeof payload.extraParams?.provider_base_url === "string"
        ? payload.extraParams.provider_base_url
        : (api?.baseUrl ?? "");
    const upscaledUrl = await upscaleVideoCommand({
      videoSource: payload.videoSource,
      model: payload.model,
      tier: payload.tier,
      bitRate: payload.bitRate,
      extra_params: { ...payload.extraParams, provider_base_url: providerBaseUrl },
    });
    // 超分成片同样是平台 CDN 上的临时链接，落盘规则与普通生成一致。
    return await persistVideoLocally(upscaledUrl);
  },
  /**
   * 角色替换(换人 / 动作迁移)。
   *
   * 与超分一样是「本地素材先换公网 URL, 平台侧跑完再抓回本地」, 但素材从 1 份变成 2 份
   * (角色图 + 原视频), 且参数走 RunningHub AI App 的 nodeInfoList 而不是端点 schema。
   * 协议实现只在 `@/commands/ai` 一处, 这里只负责把 provider 的 Base URL 补进 extra_params。
   */
  characterSwapVideo: async (payload: CharacterSwapVideoPayload) => {
    const api = useSettingsStore
      .getState()
      .customApis.find((item) => item.id === payload.model.split("/")[0]?.replace("custom:", ""));
    const providerBaseUrl =
      typeof payload.extraParams?.provider_base_url === "string"
        ? payload.extraParams.provider_base_url
        : (api?.baseUrl ?? "");
    const swappedUrl = await characterSwapVideoCommand({
      characterImage: payload.characterImage,
      videoSource: payload.videoSource,
      model: payload.model,
      prompt: payload.prompt,
      duration: payload.duration,
      aspectRatio: payload.aspectRatio,
      megapixels: payload.megapixels,
      steps: payload.steps,
      extra_params: { ...payload.extraParams, provider_base_url: providerBaseUrl },
    });
    return await persistVideoLocally(swappedUrl);
  },
  /**
   * RunningHub 工作流（用户自己导入的 ComfyUI 图）。
   *
   * 产物类型来自解析阶段的推断（SaveImage / VHS_VideoCombine / SaveAudio），这里按它落盘：
   * 图片与视频抓成本地文件；音频保持远端 URL —— 与 `generateAudio` 的 http 分支一致，
   * 音频节点自己会处理远端地址。
   */
  runRunningHubWorkflow: async (payload: RunRunningHubWorkflowPayload) => {
    const api = useSettingsStore
      .getState()
      .customApis.find((item) => item.id === payload.model.split("/")[0]?.replace("custom:", ""));
    const providerBaseUrl =
      typeof payload.extraParams?.provider_base_url === "string"
        ? payload.extraParams.provider_base_url
        : (api?.baseUrl ?? "");
    const outputUrl = await runRunningHubWorkflowCommand({
      model: payload.model,
      workflowId: payload.workflowId,
      nodeInfoList: payload.nodeInfoList,
      outputKind: payload.outputKind,
      extra_params: { ...payload.extraParams, provider_base_url: providerBaseUrl },
    });
    if (payload.outputKind === "image") return await persistImageLocally(outputUrl);
    if (payload.outputKind === "audio") return outputUrl;
    return await persistVideoLocally(outputUrl);
  },
  /**
   * 执行一个 RunningHub「AI 应用」。
   *
   * 平台返回的产物地址只有 24 小时有效期，所以这里立刻转成本地文件（图像/视频），
   * 与工作流通道保持同一处理 —— 否则用户隔天再打开工程，画面就是空的。
   */
  runRunningHubApp: async (payload: RunRunningHubAppPayload) => {
    const api = useSettingsStore
      .getState()
      .customApis.find((item) => item.id === payload.model.split("/")[0]?.replace("custom:", ""));
    const providerBaseUrl =
      typeof payload.extraParams?.provider_base_url === "string"
        ? payload.extraParams.provider_base_url
        : (api?.baseUrl ?? "");
    const outputUrl = await runRunningHubAiAppCommand({
      model: payload.model,
      appId: payload.appId,
      nodeInfoList: payload.nodeInfoList,
      outputKind: payload.outputKind,
      extra_params: { ...payload.extraParams, provider_base_url: providerBaseUrl },
    });
    if (payload.outputKind === "image") return await persistImageLocally(outputUrl);
    if (payload.outputKind === "audio") return outputUrl;
    return await persistVideoLocally(outputUrl);
  },
  /** 拉取工作流 JSON：拿到的是原文，解析交给 `parseRunningHubWorkflow`。 */
  inspectRunningHubWorkflow: async (payload: InspectRunningHubWorkflowPayload) => {
    const api = useSettingsStore
      .getState()
      .customApis.find((item) => item.id === payload.model.split("/")[0]?.replace("custom:", ""));
    const providerBaseUrl =
      typeof payload.extraParams?.provider_base_url === "string"
        ? payload.extraParams.provider_base_url
        : (api?.baseUrl ?? "");
    const result = await inspectRunningHubWorkflowCommand({
      model: payload.model,
      workflowId: payload.workflowId,
      extra_params: { ...payload.extraParams, provider_base_url: providerBaseUrl },
    });
    return result.workflowJson;
  },
  /**
   * 音频生成(语音合成 / 音效 / 音乐)。
   *
   * 三条互不相同的链路, 由适配层按模型名与平台分流:
   *   - MiniMax 三件套 → speech-2.8 (同步二进制)
   *   - 字子动画        → /v1/audio/speech | /sound-effects | /music (同步二进制)
   *   - 知鸟 Suno       → /api/v1/model-runtime/invoke + /v1/tasks/{id} (**异步轮询**)
   *   - 其余平台        → OpenAI 兼容 /v1/audio/speech
   */
  generateAudio: async (payload: GenerateAudioPayload) => {
    if (payload.model.startsWith(`${JIMENG_NOVEL_CLI_PROVIDER_ID}/`)) {
      const model = payload.model.slice(`${JIMENG_NOVEL_CLI_PROVIDER_ID}/`.length);
      const profile = getAudioModel(payload.model)?.jimengAudio;
      const referenceAudio = payload.referenceAudio?.trim();
      const referenceAudioList = Array.from(
        new Set([
          ...(payload.referenceAudios ?? []).map((item) => item.trim()).filter(Boolean),
          ...(referenceAudio ? [referenceAudio] : []),
        ]),
      );
      const referenceImages = Array.from(
        new Set((payload.referenceImages ?? []).map((item) => item.trim()).filter(Boolean)),
      );
      const referenceVideos = Array.from(
        new Set((payload.referenceVideos ?? []).map((item) => item.trim()).filter(Boolean)),
      );
      const scenarioRaw = payload.extraParams?.jimeng_scenario;
      // `--parameters` 只在 SeedAudio 1.5 这类声明了 task_type 能力的档案上使用；
      // 「全能配音」是多参考普通生成，必须走 reference，不能误映射成 dubbing
      // （dubbing 是原片翻译配音链路，会直接拒掉参考音色+文案的请求）。
      const parameters = buildJimengNovelAudioParameters(
        scenarioRaw,
        Boolean(profile?.targetLanguages?.length),
      );
      const voiceId =
        profile?.supportsVoice && payload.voice?.trim() ? payload.voice.trim() : undefined;
      const generationToken =
        typeof payload.extraParams?.jimeng_generation_token === "string"
          ? payload.extraParams.jimeng_generation_token
          : undefined;
      const generatedAudioPath = await generateJimengNovelAudio({
        executable: useJimengNovelCliStore.getState().executable,
        prompt: payload.prompt,
        model,
        referenceAudio: referenceAudioList.length ? referenceAudioList : undefined,
        referenceImages: referenceImages.length ? referenceImages : undefined,
        referenceVideos: referenceVideos.length ? referenceVideos : undefined,
        speaker: voiceId,
        parameters,
        generationToken,
      });
      return [
        isVideoMediaOutputPath(generatedAudioPath)
          ? await persistVideoLocally(generatedAudioPath)
          : await persistAudioLocally(generatedAudioPath),
      ];
    }
    if (payload.model.startsWith(`${JIMENG_CANVAS_CLI_PROVIDER_ID}/`)) {
      const model = payload.model.slice(`${JIMENG_CANVAS_CLI_PROVIDER_ID}/`.length);
      /**
       * 参数全部由模型档案决定，不再按模型名写死。
       *
       * 以前这里只有「是不是 seed_music_1.0」这一条判断：音乐固定 30 秒、其余统统按
       * `--mode=tts` 提交。接入 Seed Audio 之后不够用了 —— 它的 flag 表要求
       * `--scenario`，文档里还有 `--voice-id/--voice-name`，胡传一个都会被 CLI 拒掉。
       * 档案来自 `registry.ts` 的 `jimengAudio`（与节点表单同源）。
       */
      const profile = getAudioModel(payload.model)?.jimengAudio;
      const isMusic = profile ? profile.mode === "music" : model === "seed_music_1.0";
      const referenceAudio = payload.referenceAudio?.trim();
      const upstreamAudios = (payload.referenceAudios ?? []).map((item) => item.trim()).filter(Boolean);
      // 上游 @ 引用的参考音频 + 声音克隆样音合并去重（即梦 `--ref` 按资源去重）。
      const referenceAudioList = Array.from(
        new Set([...upstreamAudios, ...(referenceAudio ? [referenceAudio] : [])]),
      );
      const referenceImages = Array.from(
        new Set((payload.referenceImages ?? []).map((item) => item.trim()).filter(Boolean)),
      );
      const referenceVideos = Array.from(
        new Set((payload.referenceVideos ?? []).map((item) => item.trim()).filter(Boolean)),
      );
      // 场景：节点把它放在 extraParams 里（不进 GenerateAudioPayload 的类型，
      // 免得所有平台都被迫认识一个只有即梦用的字段）。
      const scenarioRaw = payload.extraParams?.jimeng_scenario;
      const scenario =
        typeof scenarioRaw === "string" && scenarioRaw.trim() === "omni-dubbing"
          ? ("omni-dubbing" as const)
          : typeof scenarioRaw === "string" && scenarioRaw.trim() === "text-reading"
            ? ("text-reading" as const)
            : undefined;
      // 音色：档案声明可选音色的模型，`voice` 字段装的是 `voice list` 的 voiceId。
      const voiceId = profile?.supportsVoice && payload.voice?.trim() ? payload.voice.trim() : undefined;
      const durationRange = profile?.duration;
      const requestedDuration = Math.round((payload.musicLengthMs ?? 0) / 1000);
      const duration = isMusic
        ? Math.min(
            durationRange?.max ?? 360,
            Math.max(durationRange?.min ?? 30, requestedDuration || (durationRange?.default ?? 30)),
          )
        : undefined;
      const canvasExecutable = useJimengCanvasCliStore.getState().executable;
      const canvasProjectId = await ensureJimengCanvasProject(canvasExecutable);
      const generatedAudioPath = await generateJimengCanvasAudio({
        executable: canvasExecutable,
        projectId: canvasProjectId,
        prompt: payload.prompt,
        model,
        mode: isMusic ? "music" : "tts",
        duration,
        referenceAudio: referenceAudioList.length ? referenceAudioList : undefined,
        referenceImages: referenceImages.length ? referenceImages : undefined,
        referenceVideos: referenceVideos.length ? referenceVideos : undefined,
        scenario,
        voiceId,
      });
      // Seed Audio 1.5 带视频参考时，平台返回的是「原画面 + 新配音」的 mp4 成片，
      // 不能按音频落盘到 audio 目录；按实际扩展名分流到视频/音频目录。
      return [
        isVideoMediaOutputPath(generatedAudioPath)
          ? await persistVideoLocally(generatedAudioPath)
          : await persistAudioLocally(generatedAudioPath),
      ];
    }
    if (payload.model.startsWith(`${RUNNINGHUB_CLI_PROVIDER_ID}/`)) {
      const endpoint = payload.model.slice(`${RUNNINGHUB_CLI_PROVIDER_ID}/`.length);
      const params = [
        payload.voice && endpoint.includes("speech") ? `voice_id=${payload.voice}` : "",
        payload.voice && endpoint.includes("doubao") ? `speaker=${payload.voice}` : "",
        payload.format ? `format=${payload.format}` : "",
        payload.suno?.title ? `title=${payload.suno.title}` : "",
        payload.suno?.operation === "generate" ? `description=${payload.prompt}` : "",
        payload.suno?.operation === "custom" ? `tags=${payload.suno.style ?? ""}` : "",
        payload.suno?.operation === "custom" ? `title=${payload.suno.title ?? ""}` : "",
        payload.suno?.operation === "custom" ? `prompt=${payload.lyrics ?? payload.prompt}` : "",
        endpoint.includes("suno") && endpoint.endsWith("/single")
          ? `make_instrumental=${payload.suno?.mode === "instrumental"}`
          : "",
        endpoint.includes("music-2.6") ? `lyrics=${payload.lyrics ?? payload.prompt}` : "",
      ].filter(Boolean);
      return [await persistAudioLocally(
        await generateRunningHubCliModel({
          executable: useRunningHubCliStore.getState().executable,
          endpoint,
          prompt: endpoint.includes("speech") || endpoint.includes("doubao") ? payload.prompt : undefined,
          params,
          output_kind: "audio",
        }),
      )];
    }
    const injected = injectCustomApiRequestMode(payload);
    return await generateAudio({
      prompt: payload.prompt,
      model: injected.model,
      audio_kind: payload.audioKind,
      voice: payload.voice,
      reference_audio: payload.referenceAudio,
      emotion: payload.emotion,
      emotion_intensity: payload.emotionIntensity,
      instructions: payload.instructions,
      speed: payload.speed,
      format: payload.format,
      duration_seconds: payload.durationSeconds,
      music_length_ms: payload.musicLengthMs,
      lyrics: payload.lyrics,
      voice_id: payload.voiceId,
      mmx_params: payload.mmxParams,
      suno_operation: payload.suno?.operation,
      suno_version: payload.suno?.version,
      suno_mode: payload.suno?.mode,
      suno_style: payload.suno?.style,
      suno_title: payload.suno?.title,
      suno_vocal_gender: payload.suno?.vocalGender,
      suno_negative_tags: payload.suno?.negativeTags,
      suno_clip_id: payload.suno?.clipId,
      suno_continue_clip_id: payload.suno?.continueClipId,
      suno_continue_at: payload.suno?.continueAt,
      suno_cover_clip_id: payload.suno?.coverClipId,
      suno_cover_audio_url: payload.suno?.coverAudioUrl,
      suno_sample_rate: payload.suno?.sampleRate,
      suno_bitrate: payload.suno?.bitrate,
      suno_duration: payload.suno?.durationSeconds ?? undefined,
      suno_persona_id: payload.suno?.personaId,
      suno_start_s: payload.suno?.startS,
      suno_end_s: payload.suno?.endS,
      suno_infill_lyrics: payload.suno?.infillLyrics,
      suno_second_clip_id: payload.suno?.secondClipId,
      extra_params: injected.extraParams,
    });
  },
  recoverJimengNovelAudio: async (generationToken: string) => {
    const result = await recoverJimengNovelAudio(generationToken);
    if (result.status === "succeeded" && result.path) {
      return {
        status: "succeeded" as const,
        path: isVideoMediaOutputPath(result.path)
          ? await persistVideoLocally(result.path)
          : await persistAudioLocally(result.path),
      };
    }
    return {
      status: result.status,
      message: result.message ?? undefined,
    };
  },
  /**
   * 创建音色资产(音色克隆 / 音色设计)。
   *
   * 与 `generateAudio` 分开是刻意的: 这两个能力**产出 voice_id 而不是音频**, 且都是
   * 按次一次性计费(⚡2.2 上下)。混进同一个入口会让「生成音频」按钮在克隆页上
   * 发出一个语义完全不同的请求。
   */
  generateAudioAsset: async (payload: GenerateAudioAssetPayload) => {
    const injected = injectCustomApiRequestMode(payload);
    return await generateAudioAsset({
      model: injected.model,
      prompt: payload.prompt,
      voiceId: payload.voiceId,
      sampleAudio: payload.sampleAudio,
      previewText: payload.previewText,
      format: payload.format,
      extra_params: injected.extraParams,
    });
  },
  /**
   * 按主题生成歌词文本。
   *
   * 同样与 `generateAudio` 分开: 它的产出是**文本**, 返回的是 `string` 而不是媒体路径。
   * 挂在音乐页歌词框旁的「AI 写词」按钮上, 结果直接回填歌词框。
   */
  generateAudioLyrics: async (payload: GenerateAudioLyricsPayload) => {
    const injected = injectCustomApiRequestMode(payload);
    return await generateAudioLyrics({
      prompt: payload.prompt,
      model: injected.model,
      extra_params: injected.extraParams,
    });
  },
  /**
   * 把一首曲子的人声存成**歌手音色**。
   *
   * 与写词一样返回字符串(这里是 persona_id), 但请求体里带的是 `clip_id` +
   * `persona_name` —— 所以不能复用 `generateAudio`(那条路会去下载媒体)。
   */
  generateAudioPersona: async (payload: GenerateAudioPersonaPayload) => {
    const injected = injectCustomApiRequestMode(payload);
    return await generateAudioPersona({
      prompt: "",
      model: injected.model,
      suno_clip_id: payload.clipId,
      suno_persona_name: payload.name,
      extra_params: injected.extraParams,
    });
  },
};
