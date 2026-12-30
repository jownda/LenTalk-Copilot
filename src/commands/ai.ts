import { invoke, isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { CODEX_CHAT, CODEX_IMAGE } from "@/features/canvas/models/codex";
import { codexChat, codexImage } from "./codexCli";
import { browserTextChat } from "@/commands/browserTextChat";
import { remove } from "@tauri-apps/plugin-fs";
import { CUSTOM_API_PROVIDER_PREFIX, useSettingsStore } from "@/stores/settingsStore";
import { useJimengCanvasCliStore } from "@/stores/jimengCanvasCliStore";
import { useJimengNovelCliStore } from "@/stores/jimengNovelCliStore";
import { generateJimengCanvasImage, parseJimengCanvasImageResult } from "@/commands/jimengCanvasCli";
import { generateJimengNovelImage } from "@/commands/jimengNovelCli";
import { getJimengNovelCatalog } from "@/features/canvas/models/jimengNovelCatalog";
import { ensureJimengCanvasProject } from "@/features/canvas/application/jimengCanvasProject";
import type { CustomApiCapabilities } from "@/stores/settingsStore";
import { isWindowsDesktopRuntime } from "@/platform/runtime";
import { isKnownOpenAiImagesBaseUrl } from "@/features/settings/recommendedApis";
import { persistImageBinary, persistImageSource } from "@/commands/image";
import { localPathFromReferenceSource, resolveReferenceAssetSource } from "@/commands/referenceAssetSource";
import {
  MMX_AUDIO_SPEECH_PATH,
  MMX_SPEECH_MAX_TEXT_CHARS,
  MMX_VOICE_CLONE_MODEL,
  MMX_VOICE_DESIGN_MODEL,
  buildMmxSpeechBody,
  buildMmxVoiceCloneBody,
  buildMmxVoiceDesignBody,
  extractMmxAudioSource,
  extractMmxErrorMessage,
  extractMmxVoiceId,
  isValidMmxVoiceId,
  resolveMmxVoiceOperation,
} from "@/commands/minimaxVoice";
import {
  buildSunoInvokeBody,
  describeSunoResponse,
  describeSunoValidation,
  extractSunoErrorMessage,
  extractSunoFileUrls,
  extractSunoClipId,
  extractSunoLyricsText,
  extractSunoPersonaId,
  extractSunoTextRef,
  extractSunoTaskId,
  extractSunoTrackPairs,
  isSunoFailureState,
  normalizeSunoOperation,
  readSunoTaskStatus,
  resolveSunoMusicOperation,
  resolveSunoTaskPath,
  SUNO_INVOKE_PATH,
  SUNO_DRY_RUN_PATH,
  SUNO_OPERATION_SPECS,
  SUNO_POLL_INTERVAL_MS,
  sunoDryRunSourceVerdict,
  validateSunoMusicInput,
  type SunoInvokeBody,
  type SunoMusicBodyInput,
} from "@/commands/sunoMusic";
import { createVideoIdempotencyKey, getVideoTaskFailureReason, resolveRjmVideoApiBaseUrl } from "@/commands/videoApi";
import type { RunningHubWorkflowNodeValue } from "@/commands/runningHubWorkflow";
import { extractRunningHubWorkflowJson } from "@/commands/runningHubWorkflow";
import {
  buildRunningHubCharacterSwapNodeInfoList,
  collectRunningHubOutputFiles,
  explainRunningHubFailure,
  isRunningHubBaseUrl,
  isRunningHubSuccessStatus,
  pickRunningHubOutputFile,
  RUNNINGHUB_CHARACTER_SWAP_APP_ID,
  RUNNINGHUB_VIDEO_TRANSPORT,
} from "@/commands/runningHubProtocol";
import {
  isZzdhBaseUrl,
  resolveZzdhAspectRatio,
  resolveZzdhAspectRatioFromSize,
  resolveZzdhAudioKind,
  resolveZzdhAudioPath,
  resolveZzdhGenerationMode,
  resolveZzdhReferenceRole,
  resolveZzdhResolutionTier,
  resolveZzdhVideoDurationRange,
  resolveZzdhVideoFamily,
  ZZDH_BASE_DEFAULT_VOICE,
  ZZDH_DEFAULT_AUDIO_FORMAT,
  type ZzdhReferenceRole,
} from "@/commands/zzdhApi";
import {
  generateZhenjianImage,
  generateZhenjianVideo,
  extractZhenjianModels,
  isZhenjianProvider,
} from "@/commands/zhenjianApi";
import {
  buildWgspaiRequestBody,
  describeWgspaiBusinessError,
  resolveWgspaiModelSpec,
  wgspaiQueryPath,
  wgspaiSubmitPath,
  WGSPAI_IMAGE_BED_PATH,
  type WgspaiResolvedReferences,
} from "@/commands/wgspaiProtocol";

export interface GenerateRequest {
  prompt: string;
  /** 负向提示词(上游 AI 服务支持的模型可生效) */
  negative_prompt?: string;
  model: string;
  size: string;
  aspect_ratio: string;
  image_count?: number;
  reference_images?: string[];
  extra_params?: Record<string, unknown>;
}

export interface GenerateVideoRequest {
  prompt: string;
  model: string;
  duration: number;
  aspect_ratio: string;
  video_resolution?: string;
  image_mode?: "reference" | "first-last";
  reference_images?: string[];
  reference_audio?: string[];
  extra_params?: Record<string, unknown>;
}

/** Native video task state; the shape intentionally matches image jobs. */
export interface VideoGenerationJobStatus {
  job_id: string;
  status: "running" | "succeeded" | "failed" | "not_found" | string;
  result: string | null;
  error: string | null;
  /**
   * 后端声明: 本次 `error` 只是诊断文本(查询时的网络抖动 / 5xx), 平台任务仍在跑。
   * `true` 时调用方必须继续轮询, 不得拿 `error` 的文本判终态 —— 诊断文本里会出现
   * 「查询失败(网络)」这类带「失败」二字的措辞。
   */
  transient?: boolean;
  /**
   * 后端声明: 这次提交的请求**还没送达平台**, 此刻 `cancel_generate_video_job` 能拦下来。
   *
   * 平台一受理(拿到 task_id 开始出片)就变 `false` —— 之后取消只会丢掉已经计费的结果,
   * 前端必须把「取消生成」入口收掉。旧版后端不带这个字段, 按 `false` 处理。
   */
  cancelable?: boolean;
}

interface GenerateJimengCliVideoRequest {
  client_job_id?: string;
  executable: string;
  prompt: string;
  model_version: string;
  duration: number;
  aspect_ratio: string;
  video_resolution?: string;
  image_mode?: "reference" | "first-last";
  reference_images?: string[];
  /** 参考视频：只有 `multimodal2video`（全能参考）认这个字段。 */
  reference_videos?: string[];
  reference_audio?: string[];
}

interface GenerateRunningHubCliModelRequest {
  executable: string;
  endpoint: string;
  prompt?: string;
  images?: string[];
  video?: string;
  audio?: string;
  params?: string[];
  output_kind: "video" | "audio";
}

export async function generateRunningHubCliModel(request: GenerateRunningHubCliModelRequest): Promise<string> {
  if (!isTauri()) {
    throw new Error("RunningHub CLI 只能在桌面端使用，请打开 LenTalk 桌面应用后再生成。");
  }
  return await invoke<string>("generate_runninghub_cli_model", { request });
}

/**
 * 即梦 CLI 图片生成: 参考图为空时走 `text2image`, 非空时走 `image2image`,
 * 由 Rust 侧按参考图数量决定, 前端不需要区分。
 */
interface GenerateJimengCliImageRequest {
  client_job_id?: string;
  executable: string;
  prompt: string;
  model_version: string;
  /** LenTalk 侧是大写档位(1K/2K/4K/1.5K), 下发时归一化为小写。 */
  resolution_type: string;
  aspect_ratio?: string;
  generate_num?: number;
  reference_images?: string[];
}

interface GenerateJimengCliImageUpscaleRequest {
  client_job_id?: string;
  executable: string;
  image: string;
  resolution_type: string;
}

/** 即梦画布 CLI 视频超清（后编辑 node upscale video）请求。 */
export interface UpscaleJimengCanvasVideoRequest {
  client_job_id?: string;
  executable: string;
  video_source: string;
  resolution: string;
  /** 服务端 model_name 枚举；省略则用平台默认模型。 */
  model?: string;
  credit_ceiling?: number;
}

/**
 * 即梦画布视频超清可选模型（2026-12-09 `model upscale --kind post_edit --type video` 下发）。
 * id 直接作为 CLI `--model` 的 model_name；`null` 表示省略（平台默认/基础超清）。
 */
export const JIMENG_VIDEO_UPSCALE_MODELS = [
  { id: "video_upscale_mediakit_professional", label: "火山专业超清", desc: "还原细节、色彩与纹理" },
  { id: "video_upscale_mediakit_fast", label: "火山快速超清", desc: "快速提升画质，方便预览" },
  { id: "video_upscale_mediakit_standard", label: "火山标准超清", desc: "减少模糊与压缩痕迹" },
  { id: "video_upscale_mediakit_generative", label: "火山大模型超清", desc: "画质出色，性价比更高" },
  { id: "video_upscale_paz", label: "Paz 超分模型", desc: "强化细节与纹理，画质更自然" },
] as const;

/**
 * 即梦 CLI 图片模型 id 前缀(model 形如 `jimeng-cli/image-5.0`)。
 * 与 `canvas/models/registry.ts` 的 JIMENG_CLI_PROVIDER_ID 保持一致;
 * 这里不直接 import 是为了避免 commands 层反向依赖 features 层。
 */
const JIMENG_CLI_IMAGE_MODEL_PREFIX = "jimeng-cli/image-";

/** 即梦画布 CLI 的图片模型前缀(`jimeng-canvas/seedream_4.5` 这种)。 */
const JIMENG_CANVAS_CLI_MODEL_PREFIX = "jimeng-canvas/";
/** 即梦短剧 CLI 的图片模型前缀(`jimeng-novel/gpt_image_2_5_sunburst` 这种)。 */
const JIMENG_NOVEL_CLI_MODEL_PREFIX = "jimeng-novel/";

/**
 * 即梦 CLI 图片超清(image_upscale)的内部模型 id —— 注意它**不以**上面的
 * `image-` 前缀开头, 否则会被误判成普通图片模型。
 *
 * 与 `canvas/models/registry.ts` 的 JIMENG_CLI_IMAGE_UPSCALE_MODEL_ID 必须一致,
 * registry.test.ts 里有断言锁住两者相等。
 */
export const JIMENG_CLI_IMAGE_UPSCALE_MODEL = "jimeng-cli/upscale";

export type GenerationJobState = "queued" | "running" | "succeeded" | "failed" | "not_found";

export interface GenerationJobStatus {
  job_id: string;
  status: GenerationJobState;
  result?: string | null;
  error?: string | null;
}

const BASE64_PREVIEW_HEAD = 96;
const BASE64_PREVIEW_TAIL = 24;

function truncateText(value: string, max = 200): string {
  if (value.length <= max) {
    return value;
  }
  return `${value.slice(0, max)}...(${value.length} chars)`;
}

function truncateBase64Like(value: string): string {
  if (!value) {
    return value;
  }

  if (value.startsWith("data:")) {
    const [meta, payload = ""] = value.split(",", 2);
    if (payload.length <= BASE64_PREVIEW_HEAD + BASE64_PREVIEW_TAIL) {
      return value;
    }
    return `${meta},${payload.slice(0, BASE64_PREVIEW_HEAD)}...${payload.slice(-BASE64_PREVIEW_TAIL)}(${payload.length} chars)`;
  }

  const base64Like = /^[A-Za-z0-9+/=]+$/.test(value) && value.length > 256;
  if (!base64Like) {
    return truncateText(value, 280);
  }

  return `${value.slice(0, BASE64_PREVIEW_HEAD)}...${value.slice(-BASE64_PREVIEW_TAIL)}(${value.length} chars)`;
}

function sanitizeGenerateRequestForLog(request: GenerateRequest): Record<string, unknown> {
  return {
    prompt: truncateText(request.prompt, 240),
    negative_prompt: truncateText(request.negative_prompt ?? "", 240),
    model: request.model,
    size: request.size,
    aspect_ratio: request.aspect_ratio,
    image_count: request.image_count ?? 1,
    reference_images_count: request.reference_images?.length ?? 0,
    reference_images_preview: (request.reference_images ?? []).map((item) => truncateBase64Like(item)),
    extra_params: request.extra_params ?? {},
  };
}

interface ErrorWithDetails extends Error {
  details?: string;
}

function normalizeInvokeError(error: unknown): { message: string; details?: string } {
  if (error instanceof Error) {
    const detailsText =
      "details" in error
        ? typeof (error as { details?: unknown }).details === "string"
          ? (error as { details?: string }).details
          : undefined
        : undefined;
    return { message: error.message || "Generation failed", details: detailsText };
  }

  if (typeof error === "string") {
    return { message: error || "Generation failed", details: error || undefined };
  }

  if (error && typeof error === "object") {
    const record = error as Record<string, unknown>;
    const message =
      (typeof record.message === "string" && record.message) ||
      (typeof record.error === "string" && record.error) ||
      (typeof record.msg === "string" && record.msg) ||
      "Generation failed";
    let details: string | undefined;
    try {
      details = truncateText(JSON.stringify(record, null, 2), 2000);
    } catch {
      details = truncateText(String(record), 2000);
    }
    return { message, details };
  }

  return { message: "Generation failed" };
}

function createErrorWithDetails(message: string, details?: string): ErrorWithDetails {
  const error: ErrorWithDetails = new Error(message);
  if (details) {
    error.details = details;
  }
  return error;
}

/**
 * 网络层错误前置翻译: reqwest 抛的 "error sending request for url" 在 tauri
 * 上即指向 Rust send() 失败(DNS / TCP / TLS)。炳火 api.7tai.cc 在境外服务器,
 * 国内直连出现间歇性丢包是已知情况, 对用户直接展示 URL 没有任何可操作的信息。
 * 命中 transport-level 文案时, 给一句分级提示帮助定位(中文优先, 仅当检测到
 * 经典的 reqwest / 浏览器 fetch transport 关键词才翻译, 避免污染业务错误)。
 */
function translateTransportError(message: string, urlLabel: string): string {
  const lower = message.toLowerCase();
  const isTransport =
    /(error sending request|fetch failed|failed to fetch|request failed|networkerror|connection (refused|reset|timed out)|tls handshake|ssl handshake|dns|getaddrinfo|name resolution)/i.test(
      lower,
    );
  if (!isTransport) return message;
  return `网络连接到 ${urlLabel} 失败(${message})。该平台服务器在境外, 国内访问可能出现间歇性丢包,稍候重试或检查代理/防火墙设置。`;
}

export async function setApiKey(provider: string, apiKey: string): Promise<void> {
  console.info("[AI] set_api_key", {
    provider,
    apiKeyMasked: apiKey ? `${apiKey.slice(0, 4)}***${apiKey.slice(-2)}` : "",
    tauri: isTauri(),
  });
  if (!isTauri()) {
    // 浏览器降级:key 已存于 settingsStore,无需传给 Rust
    return;
  }
  return await invoke("set_api_key", { provider, apiKey });
}

function mapGptImageSize(aspectRatio: string): string {
  if (["9:16", "3:4", "2:3", "4:5", "1:2", "1:3"].includes(aspectRatio)) {
    return "1024x1536";
  }
  if (["16:9", "3:2", "4:3", "5:4", "2:1", "3:1", "21:9"].includes(aspectRatio)) {
    return "1536x1024";
  }
  return "1024x1024";
}

function usesNativeImageParameters(apiModel: string): boolean {
  const normalized = apiModel.trim().toLowerCase();
  return (
    normalized.endsWith("-native") ||
    normalized.endsWith("-n") ||
    normalized.includes("gpt-image-1") ||
    normalized.includes("dall-e")
  );
}

/**
 * OpenAI 图像族的像素预算:单边 ≤3840、长短比 ≤3:1、总像素 ≤8,294,400(= 3840x2160)。
 * 覆盖 gpt-image 全系(含 `-2k` / `-4k` / `-auto` 等变体)、dall-e 与 `-native` 协议变体。
 *
 * ⚠️ 刻意与 `usesNativeImageParameters` 解耦:后者管**参数协议**(是否发 aspect_ratio),
 * 本函数管**像素预算**。两者曾合一,导致 `gpt-image-2` 既不匹配 `gpt-image-1` 也不以
 * `-native` 结尾 → 4K + 4:3 拼出 3840x2880(11.06M 像素)被上游 400 拒绝。
 */
function enforcesOpenAiImagePixelBudget(apiModel: string): boolean {
  const normalized = apiModel.trim().toLowerCase();
  return (
    normalized.includes("gpt-image") ||
    normalized.includes("dall-e") ||
    normalized.includes("dalle") ||
    normalized.endsWith("-native") ||
    normalized.endsWith("-n")
  );
}

export function mapRequestedImageSize(apiModel: string, resolution: string, aspectRatio: string): string {
  const normalizedResolution = resolution.trim();
  if (/^\d+x\d+$/i.test(normalizedResolution)) {
    return normalizedResolution;
  }
  if (normalizedResolution.toUpperCase() === "1K") {
    return mapGptImageSize(aspectRatio);
  }
  const targetLongEdge =
    normalizedResolution.toUpperCase() === "4K" ? 3840 : normalizedResolution.toUpperCase() === "2K" ? 2048 : 0;
  const match = aspectRatio.trim().match(/^(\d+)\s*:\s*(\d+)$/);
  if (!targetLongEdge || !match) {
    return mapGptImageSize(aspectRatio);
  }
  const ratioWidth = Number(match[1]);
  const ratioHeight = Number(match[2]);
  if (!ratioWidth || !ratioHeight) {
    return mapGptImageSize(aspectRatio);
  }
  const roundTo16 = (value: number) => Math.max(16, Math.round(value / 16) * 16);
  let width: number;
  let height: number;
  if (ratioWidth >= ratioHeight) {
    width = targetLongEdge;
    height = roundTo16((targetLongEdge * ratioHeight) / ratioWidth);
  } else {
    width = roundTo16((targetLongEdge * ratioWidth) / ratioHeight);
    height = targetLongEdge;
  }
  if (enforcesOpenAiImagePixelBudget(apiModel)) {
    const maxOpenAiImagePixels = 8_294_400;
    const pixels = width * height;
    if (pixels > maxOpenAiImagePixels) {
      const scale = Math.sqrt(maxOpenAiImagePixels / pixels);
      width = Math.max(16, Math.floor((width * scale) / 16) * 16);
      height = Math.max(16, Math.floor((height * scale) / 16) * 16);
    }
  }
  return `${width}x${height}`;
}

/** 浏览器降级任务存储:jobId → 状态(与 Rust 异步任务语义一致) */
const browserGenerationJobs = new Map<string, GenerationJobStatus>();

function getVideoResultUrl(payload: unknown): string | null {
  const urls = new Set<string>();
  const visit = (value: unknown): void => {
    if (typeof value === "string") {
      const url = value.trim();
      if (/^(https?:|data:video\/)/i.test(url)) urls.add(url);
      const embeddedUrl = url.match(/https?:\/\/[^\s\])}",]+/i)?.[0];
      if (embeddedUrl) urls.add(embeddedUrl);
      return;
    }
    if (!value || typeof value !== "object") return;
    if (Array.isArray(value)) {
      value.forEach(visit);
      return;
    }
    const record = value as Record<string, unknown>;
    [
      "video_url",
      "videoUrl",
      "result_url",
      "resultUrl",
      "url",
      "uri",
      "value",
      "output_url",
      "download_url",
      "downloadUrl",
      "data",
      "videos",
      "video_urls",
      "videoUrls",
      "output_videos",
      "outputs",
      "output",
      "results",
      "task_result",
      "files",
      "task",
      "content",
    ].forEach((key) => visit(record[key]));
  };
  visit(payload);
  return urls.values().next().value ?? null;
}

function getVideoTaskId(payload: unknown): string | null {
  if (typeof payload === "number" && Number.isFinite(payload)) {
    return String(payload);
  }
  if (!payload || typeof payload !== "object") return null;
  if (Array.isArray(payload)) {
    for (const item of payload) {
      const taskId = getVideoTaskId(item);
      if (taskId) return taskId;
    }
    return null;
  }
  const record = payload as Record<string, unknown>;
  for (const key of [
    "id",
    "task_id",
    "taskId",
    "video_id",
    "videoId",
    "job_id",
    "jobId",
    "request_id",
    "requestId",
    "generation_id",
    "generationId",
  ]) {
    const value = record[key];
    if (typeof value === "string" && value.trim()) return value.trim();
    if (typeof value === "number" && Number.isFinite(value)) return String(value);
  }
  for (const key of ["data", "detail", "result", "task", "job", "video", "generation", "response"]) {
    const taskId = getVideoTaskId(record[key]);
    if (taskId) return taskId;
  }
  return null;
}

function describeVideoResponse(payload: unknown): string {
  try {
    return truncateText(JSON.stringify(payload), 600);
  } catch {
    return truncateText(String(payload), 600);
  }
}

/**
 * 提交被平台拒绝时的错误描述：已知业务错误（如 RunningHub 821 付费积分不足）
 * 翻成人话，认不出才退回原始 JSON —— 原始信封对用户毫无指导意义。
 */
function describeRunningHubSubmitFailure(payload: unknown): string {
  return explainRunningHubFailure(payload) ?? describeVideoResponse(payload);
}

function normalizeVideoProviderBaseUrl(baseUrl: string): string {
  const normalized = baseUrl.trim().replace(/\/+$/, "");
  // 设置页的 Base URL 约定为站点根路径。兼容用户粘贴 OpenAI 常见的
  // `.../v1` 地址，避免最终请求被拼成 `/v1/v1/video/generations`。
  return normalized.replace(/\/v(?:1|8)$/i, "");
}

function getVideoTaskStatus(payload: unknown): string {
  if (!payload || typeof payload !== "object") return "";
  const record = payload as Record<string, unknown>;
  for (const key of ["status", "task_status", "state"]) {
    if (typeof record[key] === "string") return record[key].toUpperCase();
  }
  for (const key of ["data", "detail", "result", "task"]) {
    const status = getVideoTaskStatus(record[key]);
    if (status) return status;
  }
  return "";
}

/** 从平台 HTTP 错误响应中提取可读的错误摘要(解析 JSON body 的 message / error.message)。 */
function buildHttpErrorSummary(status: number, rawResponse: string, url: string): string {
  let platformMessage = "";
  try {
    const parsed = JSON.parse(rawResponse) as Record<string, unknown>;
    const errorNode = parsed?.error;
    if (typeof errorNode === "object" && errorNode !== null) {
      const errorMessage = (errorNode as Record<string, unknown>).message;
      if (typeof errorMessage === "string" && errorMessage.trim()) {
        platformMessage = errorMessage.trim();
      }
    }
    if (!platformMessage && typeof parsed?.message === "string" && parsed.message.trim()) {
      platformMessage = parsed.message.trim();
    }
  } catch {
    platformMessage = "";
  }

  if (status === 429) {
    const hint = platformMessage || "请求过于频繁或平台限流";
    return `HTTP 429 平台限流: ${hint} (${url})`;
  }
  if (status === 401 || status === 403) {
    const hint = platformMessage || (status === 401 ? "API Key 无效或未配置" : "无权限访问");
    return `HTTP ${status} 鉴权失败: ${hint} (${url})`;
  }
  if (status === 404) {
    return `HTTP 404 端点不存在: ${platformMessage || "接口路径可能已变更"} (${url})`;
  }

  const bodySummary = platformMessage
    ? `: ${platformMessage}`
    : rawResponse
      ? `: ${truncateText(rawResponse, 240)}`
      : "";
  return `HTTP ${status}${bodySummary} (${url})`;
}

/**
 * RunningHub 的 `/openapi/v2/query` 前面挂着 nginx，平台忙的时候会偶发
 * 504 Gateway Time-out（以及 500/502/503/408/429）。这些都**不代表任务失败**：
 * 平台上的任务还在跑，积分也已经扣过。旧逻辑一次 504 就 throw，用户既拿不到
 * 已生成的视频，又容易去平台重提导致二次扣费。这里把瞬态状态码单独分出来，
 * 交给轮询循环继续等下一轮；401/403/404 这类确定性错误仍然立即失败。
 */
export function isRunningHubQueryTransientStatus(status: number): boolean {
  return status === 408 || status === 425 || status === 429 || (status >= 500 && status <= 599);
}

export interface RunningHubTaskQueryAttempt {
  ok: boolean;
  status: number;
  raw: string;
  transient: boolean;
}

/**
 * 发一次 RunningHub 任务查询，并把「网络层抖动」与「HTTP 瞬态错误」统一成
 * `transient: true`。调用方收到这个标记就 `continue`，不要终止整条轮询。
 */
export async function queryRunningHubTask(
  queryUrl: string,
  headers: Record<string, string>,
  taskId: string,
): Promise<RunningHubTaskQueryAttempt> {
  try {
    const result = await requestProviderJson(queryUrl, {
      method: "POST",
      headers,
      body: JSON.stringify({ taskId }),
    });
    const raw = await result.text();
    if (result.ok) {
      return { ok: true, status: result.status, raw, transient: false };
    }
    return {
      ok: false,
      status: result.status,
      raw,
      transient: isRunningHubQueryTransientStatus(result.status),
    };
  } catch (error) {
    // invoke/fetch 抛错都是网络或本机传输层问题，和 5xx 一样等下一轮即可。
    return {
      ok: false,
      status: 0,
      raw: error instanceof Error ? error.message : String(error),
      transient: true,
    };
  }
}

/**
 * 非 H3 视频模型的 `resolution`(文档「推荐传精确尺寸」如 `1280x720`)。
 *
 * 两个硬约束:
 *   - 文档明确 `resolution` 优先于 `aspect_ratio`, 两者冲突时以 resolution 为准,
 *     所以这里必须用**最终画幅**推导 —— 否则会出现 resolution=1280x720 与
 *     aspect_ratio=9:16 互相矛盾、平台按横屏执行的静默错误。
 *   - 档位写在模型名里时(`zzdh-Minimax-h3-480p` / `doubao-seedance-2-4k` /
 *     `kling-3.0-omni-720p-*`)文档写明「请求体里的 resolution 不会改档」,
 *     传了无意义还可能冲突 → 一律不传。
 */
function resolveZzdhVideoResolution(value: string | undefined, aspectRatio: string, model: string): string | undefined {
  if (resolveZzdhResolutionTier(model)) return undefined;
  const requested = value?.trim().toLowerCase() ?? "";
  if (/^\d+x\d+$/.test(requested)) return requested;
  const dimensions: Record<string, Record<string, string>> = {
    "16:9": { "480p": "854x480", "720p": "1280x720", "1080p": "1920x1080", "2k": "2560x1440" },
    "9:16": { "480p": "480x854", "720p": "720x1280", "1080p": "1080x1920", "2k": "1440x2560" },
    "1:1": { "480p": "480x480", "720p": "720x720", "1080p": "1080x1080", "2k": "2048x2048" },
  };
  return dimensions[aspectRatio.trim()]?.[requested] ?? dimensions[aspectRatio.trim()]?.["720p"] ?? "1280x720";
}

function resolveProviderEndpoint(
  baseUrl: string,
  configuredPath: unknown,
  fallbackPath: string,
  taskId?: string,
): string {
  const configured = typeof configuredPath === "string" && configuredPath.trim() ? configuredPath.trim() : fallbackPath;
  const resolvedPath = taskId ? configured.replace("{taskId}", encodeURIComponent(taskId)) : configured;
  if (/^https?:\/\//i.test(resolvedPath)) return resolvedPath;
  return `${baseUrl}${resolvedPath.startsWith("/") ? resolvedPath : `/${resolvedPath}`}`;
}

/** 读取图片实际宽高(供首尾帧画幅跟随首帧), 失败返回 null */
function loadImageDimensions(source: string): Promise<{ width: number; height: number } | null> {
  return new Promise((resolve) => {
    try {
      const image = new Image();
      image.onload = () => {
        const width = image.naturalWidth;
        const height = image.naturalHeight;
        resolve(width > 0 && height > 0 ? { width, height } : null);
      };
      image.onerror = () => resolve(null);
      image.src = source;
    } catch {
      resolve(null);
    }
  });
}

interface ProviderJsonResponse {
  ok: boolean;
  status: number;
  text(): Promise<string>;
}

interface ProviderBinaryResponse {
  ok: boolean;
  status: number;
  bytes: Uint8Array;
  text(): Promise<string>;
}

/** Generic JSON provider requests use Rust's native desktop HTTP client. */
export async function requestProviderJson(
  url: string,
  init: { method?: string; headers?: Record<string, string>; body?: string },
): Promise<ProviderJsonResponse> {
  if (!isTauri()) {
    return await fetch(url, init);
  }

  let body: unknown;
  if (init.body) {
    try {
      body = JSON.parse(init.body);
    } catch {
      throw new Error(`Provider request body is not valid JSON (${url})`);
    }
  }
  const result = await invoke<{ status: number; body: string }>("request_provider_json", {
    url,
    method: init.method ?? "GET",
    headers: init.headers ?? {},
    body,
  });
  return {
    ok: result.status >= 200 && result.status < 300,
    status: result.status,
    text: async () => result.body,
  };
}

function decodeBase64Bytes(value: string): Uint8Array {
  const binary = atob(value);
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

/** Upload a reference asset through the WebView fetch transport. */
async function requestProviderMultipartViaWebView(
  url: string,
  init: {
    headers?: Record<string, string>;
    fieldName: string;
    filename: string;
    contentType: string;
    bodyBase64: string;
  },
): Promise<ProviderJsonResponse> {
  const bytes = decodeBase64Bytes(init.bodyBase64);
  const form = new FormData();
  form.append(init.fieldName, new Blob([bytes], { type: init.contentType }), init.filename);
  const response = await fetch(url, { method: "POST", headers: init.headers, body: form });
  return {
    ok: response.ok,
    status: response.status,
    text: () => response.text(),
  };
}

/** Upload a reference asset through the native client or browser fetch. */
export async function requestProviderMultipart(
  url: string,
  init: {
    headers?: Record<string, string>;
    fieldName: string;
    filename: string;
    contentType: string;
    bodyBase64: string;
  },
): Promise<ProviderJsonResponse> {
  if (!isTauri()) {
    return await requestProviderMultipartViaWebView(url, init);
  }

  // Windows' native TLS/DNS path can fail before the provider returns an HTTP
  // response (for example, with "error sending request"). The WebView uses
  // the same network path as the working browser/macOS flow, so try it first
  // on Windows. Only a rejected fetch is eligible for fallback; an HTTP error
  // must be returned as-is so the caller does not submit the upload twice.
  let webViewError: unknown;
  if (isWindowsDesktopRuntime()) {
    try {
      return await requestProviderMultipartViaWebView(url, init);
    } catch (error) {
      webViewError = error;
    }
  }

  try {
    const result = await invoke<{ status: number; body: string }>("request_provider_multipart", {
      url,
      headers: init.headers ?? {},
      fieldName: init.fieldName,
      filename: init.filename,
      contentType: init.contentType,
      bodyBase64: init.bodyBase64,
    });
    return {
      ok: result.status >= 200 && result.status < 300,
      status: result.status,
      text: async () => result.body,
    };
  } catch (nativeError) {
    if (webViewError) {
      const describe = (error: unknown): string => (error instanceof Error ? error.message : String(error));
      throw new Error(
        `Provider multipart request failed via WebView (${describe(webViewError)}); ` +
          `native fallback failed (${describe(nativeError)})`,
      );
    }
    throw nativeError;
  }
}

/**
 * 取二进制响应(视频内容 / 音频文件)。
 * `body` 用于 POST 类接口(如 OpenAI 兼容 TTS `/v1/audio/speech`, 请求是 JSON、
 * 返回是音频字节), 不传时退化为 GET 下载。
 */
async function requestProviderBinary(
  url: string,
  init: { method?: string; headers?: Record<string, string>; body?: string },
): Promise<ProviderBinaryResponse> {
  if (!isTauri()) {
    const response = await fetch(url, init);
    return {
      ok: response.ok,
      status: response.status,
      bytes: new Uint8Array(await response.arrayBuffer()),
      text: () => response.text(),
    };
  }

  let parsedBody: unknown;
  if (init.body) {
    try {
      parsedBody = JSON.parse(init.body);
    } catch {
      throw new Error(`Provider request body is not valid JSON (${url})`);
    }
  }
  const result = await invoke<{ status: number; body: string; body_base64?: string | null }>("request_provider_json", {
    url,
    method: init.method ?? "GET",
    headers: init.headers ?? {},
    body: parsedBody,
    responseEncoding: "base64",
  });
  const encoded = result.body_base64 ?? "";
  const binary = encoded ? atob(encoded) : "";
  const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
  return {
    ok: result.status >= 200 && result.status < 300,
    status: result.status,
    bytes,
    text: async () => new TextDecoder().decode(bytes),
  };
}

async function persistSub2ApiVideo(bytes: Uint8Array): Promise<string> {
  if (isTauri()) {
    return await persistImageBinary(bytes, "mp4");
  }
  return URL.createObjectURL(new Blob([bytes], { type: "video/mp4" }));
}

/**
 * 首尾帧/图生画幅: zzdh 网关默认 16:9 且不自动跟随图片,
 * 必须显式传 aspect_ratio(官方枚举只有 16:9 / 9:16 / 1:1)才能得到正确画幅。
 * 从首帧读取宽高映射到官方画幅, 读不到时回退 UI 选择的画幅。
 */
async function resolveZzdhFirstLastAspectRatio(
  firstFrameSource: string | undefined,
  fallbackAspectRatio: string,
): Promise<string> {
  const dimensions = await loadImageDimensions(firstFrameSource ?? "");
  if (!dimensions) return resolveZzdhAspectRatio(fallbackAspectRatio);
  return resolveZzdhAspectRatioFromSize(dimensions.width, dimensions.height);
}

/**
 * 提交 H3 视频任务, 失败时可重试一次。
 *
 * 平台网关在转换参考素材时偶发同步返回 HTTP 400 `请求转换失败`。官方文档明确
 * 提交被拒绝的请求不扣费，因此只对这一种错误做一次有界重试。
 */
async function submitZzdhVideoTask(
  submitUrl: string,
  headers: Record<string, string>,
  body: string,
): Promise<{ ok: boolean; status: number; rawResponse: string }> {
  let last = { ok: false, status: 0, rawResponse: "" };
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const response = await requestProviderJson(submitUrl, { method: "POST", headers, body });
    const rawResponse = await response.text();
    last = { ok: response.ok, status: response.status, rawResponse };
    const retriable = !response.ok && attempt === 0 && rawResponse.includes("请求转换失败");
    if (!retriable) break;
    await new Promise((resolve) => setTimeout(resolve, 1500));
  }
  return last;
}

/**
 * H3 的 mode 解析已收敛到 `@/commands/zzdhApi`(与画幅/role/时长同源), 这里只做转发,
 * 保持既有调用点与单测的导入路径不变。
 */
export { resolveZzdhGenerationMode };

/** 字子动画参考图：H3 只接受公网地址；其它兼容模型可接收内嵌 base64。 */
export type ZzdhReferenceImage = { url: string; role: ZzdhReferenceRole } | { base64: string; role: ZzdhReferenceRole };

/** 字子动画参考视频沿用 reference_videos: [{ url }] 结构。H3 只接受公网 URL。 */
export type ZzdhReferenceVideo = { url: string } | { base64: string };

interface ReferenceAssetUploadConfig {
  url: string;
  token: string;
}

function resolveReferenceAssetUploadConfig(
  extraParams: GenerateVideoRequest["extra_params"],
): ReferenceAssetUploadConfig | null {
  const url =
    typeof extraParams?.reference_asset_upload_url === "string"
      ? extraParams.reference_asset_upload_url.trim().replace(/\/+$/, "")
      : "";
  const token =
    typeof extraParams?.reference_asset_upload_token === "string"
      ? extraParams.reference_asset_upload_token.trim()
      : "";
  return url && token ? { url, token } : null;
}

async function uploadPublicReferenceAsset(
  asset: Exclude<Awaited<ReturnType<typeof resolveReferenceAssetSource>>, { kind: "url" }>,
  upload: ReferenceAssetUploadConfig,
  index: number,
): Promise<string> {
  const response = await requestProviderJson(upload.url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${upload.token}`,
    },
    body: JSON.stringify({
      filename: `reference-${index + 1}.${asset.extension}`,
      content_type: asset.mimeType,
      data_base64: asset.base64,
    }),
  });
  const rawResponse = await response.text();
  let payload: unknown;
  try {
    payload = rawResponse ? JSON.parse(rawResponse) : {};
  } catch {
    throw new Error(`参考素材上传失败: 上传服务返回了非 JSON 响应 (${upload.url})`);
  }
  if (!response.ok) {
    throw new Error(`参考素材上传失败: ${buildHttpErrorSummary(response.status, rawResponse, upload.url)}`);
  }
  const url = extractBinghuoAssetUrl(payload);
  if (!url || !/^https?:\/\//i.test(url)) {
    throw new Error(`参考素材上传失败: 上传服务未返回公网 HTTP(S) URL (${upload.url})`);
  }
  return url;
}

/**
 * H3 单模型文档限定 `reference_images` 为 `{ url, role }`，且实际网关会将非公网
 * 地址直接拒绝。通用文档中的 `base64` 兼容项不适用于 H3，因此在本地提交前明确阻止，
 * 避免向平台发送必然失败的请求；其它模型仍保留通用 `base64` 兼容行为。
 */
export async function resolveZzdhReferenceImages(
  sources: string[],
  family: ReturnType<typeof resolveZzdhVideoFamily>,
  imageMode: GenerateVideoRequest["image_mode"],
  upload?: ReferenceAssetUploadConfig | null,
): Promise<ZzdhReferenceImage[]> {
  return await Promise.all(
    sources.map(async (source, index) => {
      const asset = await resolveReferenceAssetSource(source, `字子动画参考图片 ${index + 1}`);
      const role = resolveZzdhReferenceRole(family, imageMode, index);
      if (asset.kind === "url") return { url: asset.url, role };
      if (family === "minimax-h3") {
        if (upload) {
          return { url: await uploadPublicReferenceAsset(asset, upload, index), role };
        }
        throw new Error(
          `字子动画 MiniMax H3 参考图仅支持公网 HTTP(S) URL：第 ${index + 1} 张是本地或内嵌素材。请先在字子动画的平台设置中配置“参考素材上传地址”和“上传令牌”，或上传到可公开访问的图床/CDN 后再生成。`,
        );
      }
      return { base64: asset.base64, role };
    }),
  );
}

export async function resolveZzdhReferenceVideos(
  sources: string[],
  family: ReturnType<typeof resolveZzdhVideoFamily>,
  upload?: ReferenceAssetUploadConfig | null,
): Promise<ZzdhReferenceVideo[]> {
  return await Promise.all(
    sources.map(async (source, index) => {
      const asset = await resolveReferenceAssetSource(source, `字子动画参考视频 ${index + 1}`);
      if (asset.kind === "url") return { url: asset.url };
      if (family === "minimax-h3") {
        if (upload) {
          return { url: await uploadPublicReferenceAsset(asset, upload, index) };
        }
        throw new Error(
          "字子动画 MiniMax H3 对口型参考视频仅支持公网 HTTP(S) URL：当前素材是本地或内嵌视频。请先在字子动画的平台设置中配置“参考素材上传地址”和“上传令牌”，或上传到可公开访问的图床/CDN 后再生成。",
        );
      }
      return { base64: asset.base64 };
    }),
  );
}

async function generateZzdhVideo(
  request: GenerateVideoRequest,
  baseUrl: string,
  apiModel: string,
  headers: Record<string, string>,
): Promise<string> {
  const isFirstLast = request.image_mode === "first-last";
  // 产品线决定 role 语义 / mode 支持 / 时长范围(见 zzdhApi 文档注释)。
  const family = resolveZzdhVideoFamily(apiModel);
  const isMinimaxH3 = family === "minimax-h3";
  const images = request.reference_images?.slice(0, isFirstLast ? 2 : undefined) ?? [];
  // H3 的 `url` 只接受公网 HTTP(S) 地址。本地素材会在此处提前给出可操作提示，避免
  // 被平台错误当成公网 URL 而触发「reference image must be public」。
  const referenceImages = await resolveZzdhReferenceImages(
    images,
    family,
    request.image_mode,
    resolveReferenceAssetUploadConfig(request.extra_params),
  );
  const rawReferenceVideos = (() => {
    const value = request.extra_params?.reference_videos;
    if (!Array.isArray(value)) return [];
    return value
      .filter((video): video is string => typeof video === "string" && video.trim().length > 0)
      .map((video) => video.trim())
      .slice(0, 3);
  })();
  const referenceVideos = await resolveZzdhReferenceVideos(
    rawReferenceVideos,
    family,
    resolveReferenceAssetUploadConfig(request.extra_params),
  );
  // 模式: H3 官方文档要求显式声明(不传会被静默当成参考生)。
  // H3 专有字段, 其它系列(Kling/seedance/wan)不传。
  // 视频+音频对口型没有 reference_images，但仍属于参考生；不能因为图片数为 0
  // 就把请求误标成纯文生 t2v。
  const generationMode = resolveZzdhGenerationMode(
    request.image_mode,
    images.length + referenceVideos.length,
    apiModel,
  );
  // 画幅: 官方枚举只有 16:9 / 9:16 / 1:1。网关默认 16:9 且不跟随图片 ——
  // 首尾帧从首帧推导, 其它模式用 UI 选择值(超出枚举的旧值在此收敛)。
  const aspectRatio = isFirstLast
    ? await resolveZzdhFirstLastAspectRatio(images[0], request.aspect_ratio)
    : resolveZzdhAspectRatio(request.aspect_ratio);
  // 分辨率: 必须用**最终画幅**推导(文档: resolution 优先于 aspect_ratio);
  // 模型名锁定档位时不传(文档: 请求体里的 resolution 不会改档)。
  const resolution = resolveZzdhVideoResolution(request.video_resolution, aspectRatio, apiModel);
  // 时长: H3 按档位收窄(480P 5~10s, 其余 5~15s); 其它系列文档未给范围, 沿用原样。
  const durationRange = resolveZzdhVideoDurationRange(apiModel);
  const duration = durationRange
    ? Math.max(durationRange.min, Math.min(durationRange.max, Math.round(request.duration)))
    : Math.max(1, Math.round(request.duration));
  // 参考音频: 文档在模型家族字段表里列出 reference_audios(仅在有音频时发送)。
  const referenceAudios = (request.reference_audio ?? [])
    .map((audioUrl) => audioUrl.trim())
    .filter(Boolean)
    .map((url) => ({ url }));
  const body = {
    model: apiModel,
    prompt: request.prompt,
    duration,
    aspect_ratio: aspectRatio,
    ...(isMinimaxH3 ? { mode: generationMode } : {}),
    ...(resolution ? { resolution } : {}),
    ...(referenceImages.length ? { reference_images: referenceImages } : {}),
    ...(referenceVideos.length ? { reference_videos: referenceVideos } : {}),
    ...(referenceAudios.length ? { reference_audios: referenceAudios } : {}),
  };
  const submitUrl = `${baseUrl}/v8/videos/generations`;
  const {
    ok: submitOk,
    status: submitStatus,
    rawResponse,
  } = await submitZzdhVideoTask(submitUrl, headers, JSON.stringify(body));
  let payload: unknown;
  try {
    payload = rawResponse ? JSON.parse(rawResponse) : {};
  } catch {
    throw new Error(`字子动画视频请求失败: 平台返回了非 JSON 响应 (${submitUrl})`);
  }
  if (!submitOk) {
    throw new Error(`字子动画视频请求失败: ${buildHttpErrorSummary(submitStatus, rawResponse, submitUrl)}`);
  }
  const immediateResult = getVideoResultUrl(payload);
  if (immediateResult) return immediateResult;
  const taskId = getVideoTaskId(payload);
  if (!taskId) {
    throw new Error(`字子动画视频响应中未找到任务 ID 或视频地址: ${describeVideoResponse(payload)}`);
  }

  const taskUrl = `${submitUrl}/${encodeURIComponent(taskId)}`;
  while (true) {
    await new Promise((resolve) => setTimeout(resolve, 3000));
    const taskResponse = await requestProviderJson(taskUrl, { headers });
    const taskRawResponse = await taskResponse.text();
    try {
      payload = taskRawResponse ? JSON.parse(taskRawResponse) : {};
    } catch {
      throw new Error(`字子动画视频查询失败: 平台返回了非 JSON 响应 (${taskUrl})`);
    }
    if (!taskResponse.ok) {
      throw new Error(`字子动画视频查询失败: ${buildHttpErrorSummary(taskResponse.status, taskRawResponse, taskUrl)}`);
    }
    const videoUrl = getVideoResultUrl(payload);
    if (videoUrl) return videoUrl;
    const status = getVideoTaskStatus(payload);
    if (["FAILED", "FAILURE", "ERROR", "CANCELED", "CANCELLED", "REJECTED"].includes(status)) {
      throw new Error(`字子动画视频生成失败: ${status}`);
    }
  }
}

function extractSub2ApiUploadImageId(payload: unknown): string | null {
  if (!payload || typeof payload !== "object") return null;
  if (Array.isArray(payload)) {
    for (const item of payload) {
      const imageId = extractSub2ApiUploadImageId(item);
      if (imageId) return imageId;
    }
    return null;
  }
  const record = payload as Record<string, unknown>;
  const imageId = record.image_id ?? record.imageId;
  if (typeof imageId === "string" && imageId.trim()) return imageId.trim();
  for (const key of ["data", "file", "result"]) {
    const nestedId = extractSub2ApiUploadImageId(record[key]);
    if (nestedId) return nestedId;
  }
  return null;
}

function getDataUrlBase64(source: string): string | null {
  const match = source.trim().match(/^data:[^;,]+(?:;[^,]*)?;base64,([a-z0-9+/=]+)$/i);
  return match?.[1] ?? null;
}

function resolveRjmSeedanceResolution(model: string, requested: string | undefined): string {
  const allowed = model.trim().toLowerCase() === "seedance2.5" ? ["480p", "720p"] : ["480p", "720p", "1080p", "4k"];
  const normalizedRequested = requested?.trim().toLowerCase();
  return normalizedRequested && allowed.includes(normalizedRequested) ? normalizedRequested : "720p";
}

function extractBinghuoAssetUrl(payload: unknown): string | null {
  if (typeof payload === "string" && /^https?:\/\//i.test(payload.trim())) return payload.trim();
  if (!payload || typeof payload !== "object") return null;
  if (Array.isArray(payload)) {
    for (const item of payload) {
      const url = extractBinghuoAssetUrl(item);
      if (url) return url;
    }
    return null;
  }
  const record = payload as Record<string, unknown>;
  for (const key of [
    "url",
    "asset_url",
    "assetUrl",
    "public_url",
    "publicUrl",
    "cdn_url",
    "cdnUrl",
    "file_url",
    "fileUrl",
    "web_url",
    "webUrl",
    "signed_url",
    "signedUrl",
    "href",
    "download_url",
    "downloadUrl",
    "data",
    "result",
    "asset",
  ]) {
    const url = extractBinghuoAssetUrl(record[key]);
    if (url) return url;
  }
  return null;
}

/**
 * base64 载荷的近似字节数 → 「6.2 MB」。用于把素材大小写进上传失败信息 ——
 * 少了它, 超时类报错只剩一个 URL, 无法判断是「大素材传不完」还是「对端不响应」。
 */
function describeBase64AssetSize(base64: string): string {
  const bytes = Math.floor((base64.length * 3) / 4);
  const MB = 1024 * 1024;
  if (bytes >= MB) return `${(bytes / MB).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} B`;
}

/**
 * 把参考素材上传到平台换取公网 URL(multipart, 字段名固定 file)。
 * 炳火 /v1/assets/uploads 与知鸟 /v1/files 是同构流程, 只有端点与文案不同 ——
 * 合并成同一条链路, 避免两份逻辑各自漂移。
 */
async function uploadPlatformReferenceAsset(
  source: string,
  baseUrl: string,
  headers: Record<string, string>,
  index: number,
  platformLabel: string,
  uploadPath: string,
): Promise<string> {
  const asset = await resolveReferenceAssetSource(source, platformLabel);
  if (asset.kind === "url") return asset.url;
  const uploadUrl = `${baseUrl}${uploadPath}`;
  // multipart 需自行生成 boundary, 转发 JSON 的 Content-Type 会让上传体失效。
  const uploadHeaders = Object.fromEntries(
    Object.entries(headers).filter(([name]) => name.toLowerCase() !== "content-type"),
  );
  const uploadAttempt = (): Promise<ProviderJsonResponse> =>
    requestProviderMultipart(uploadUrl, {
      headers: uploadHeaders,
      fieldName: "file",
      filename: `reference-${index + 1}.${asset.extension}`,
      contentType: asset.mimeType,
      bodyBase64: asset.base64,
    });
  // 上传重试次数与退避(毫秒)。与后端 `assets.rs` 的 `UPLOAD_ATTEMPTS` 保持一致 ——
  // 上传幂等、不产生计费单, 所以网络层被拒也值得重试; 而「视频提交」拿到网络错误时
  // 是不重试的(请求可能已送达并被计费, 重提就是二次扣费)。
  const UPLOAD_ATTEMPTS = 3;
  // 退避从 400 / 1200ms 加大到 800 / 2400ms: 超时类失败里有一类是「网关先收完整个
  // body 才回响应」, 失败后立刻重发只会让对端更挤 —— 与后端同值。
  const UPLOAD_RETRY_BACKOFF_MS = [800, 2400];
  let lastPayload: unknown = null;
  // 记录「平台根本没回话」的那种失败: 网关偶发返回不带公网 URL 的 file 对象(瞬时限流
  // /风控), 以及 Windows 原生 DNS/TLS 路径偶发在建连阶段就失败(报错形如
  // `error sending request for url`)。两者都属瞬时故障, 上传本身幂等, 退避后重试。
  let lastNetworkError: unknown = null;
  for (let attempt = 1; attempt <= UPLOAD_ATTEMPTS; attempt += 1) {
    if (attempt > 1) {
      await new Promise((resolve) => setTimeout(resolve, UPLOAD_RETRY_BACKOFF_MS[attempt - 2] ?? 1200));
    }
    let response: ProviderJsonResponse;
    try {
      response = await uploadAttempt();
    } catch (error) {
      lastNetworkError = error;
      continue;
    }
    const rawResponse = await response.text();
    let payload: unknown;
    try {
      payload = rawResponse ? JSON.parse(rawResponse) : {};
    } catch {
      throw new Error(`${platformLabel} 参考素材上传失败: 平台返回了非 JSON 响应 (${uploadUrl})`);
    }
    if (!response.ok) {
      // 平台已经回过话 —— 确定性失败, 重发只会浪费(还可能多留一份素材)。
      throw new Error(
        `${platformLabel} 参考素材上传失败: ${buildHttpErrorSummary(response.status, rawResponse, uploadUrl)}`,
      );
    }
    const url = extractBinghuoAssetUrl(payload);
    if (url) return url;
    lastPayload = payload;
    lastNetworkError = null;
  }
  if (lastNetworkError !== null) {
    const detail = lastNetworkError instanceof Error ? lastNetworkError.message : String(lastNetworkError);
    throw new Error(
      `${platformLabel} 参考素材上传失败(网络): 已重试 ${UPLOAD_ATTEMPTS - 1} 次仍未成功 — 第 ${index + 1} 个素材 / ${describeBase64AssetSize(asset.base64)} (${uploadUrl}) — ${detail}`,
    );
  }
  throw new Error(`${platformLabel} 参考素材上传响应中未找到公网 URL: ${describeVideoResponse(lastPayload)}`);
}

async function uploadBinghuoReferenceAsset(
  source: string,
  baseUrl: string,
  headers: Record<string, string>,
  index: number,
): Promise<string> {
  return await uploadPlatformReferenceAsset(source, baseUrl, headers, index, "炳火 API", "/v1/assets/uploads");
}

async function generateBinghuoVideo(
  request: GenerateVideoRequest,
  baseUrl: string,
  apiModel: string,
  headers: Record<string, string>,
): Promise<string> {
  const rawImages = request.reference_images ?? [];
  const isMinimaxH3 = apiModel.trim().toLowerCase().startsWith("minimax-h3-pro-");
  const imageLimit = request.image_mode === "first-last" ? 2 : isMinimaxH3 ? 9 : 30;
  // 参考视频: 来自 extra_params.reference_videos(URL 列表), 上传换 OSS 后填 reference_videos。
  // 字段名必须叫 reference_videos(手册 3.3 红字强调: 'videos'/'video_urls' 部分模型被忽略)。
  const rawReferenceVideos = (() => {
    const value = request.extra_params?.reference_videos;
    if (!Array.isArray(value)) return [];
    return value
      .filter((v): v is string => typeof v === "string" && v.trim().length > 0)
      .map((v) => v.trim())
      .slice(0, 3);
  })();
  // 跳过真人审核: 责任声明(手册 3.8), 仅 bh 系模型生效, 显式 true 时下游跳过审核。
  // 炳火限定为以 'bh2.0-' 开头或等于 'bh2.04K' 的模型 id, 其余模型传了也由平台忽略。
  const skipReview = request.extra_params?.skip_review === true;
  let imageSources: string[];
  let audioSources: string[];
  let referenceVideoSources: string[];
  try {
    imageSources = await Promise.all(
      rawImages
        .slice(0, imageLimit)
        .map((source, index) => uploadBinghuoReferenceAsset(source, baseUrl, headers, index)),
    );
    audioSources = await Promise.all(
      (request.reference_audio ?? [])
        .slice(0, 3)
        .map((source, index) => uploadBinghuoReferenceAsset(source, baseUrl, headers, imageSources.length + index)),
    );
    referenceVideoSources = await Promise.all(
      rawReferenceVideos.map((source, index) =>
        uploadBinghuoReferenceAsset(source, baseUrl, headers, imageSources.length + audioSources.length + index),
      ),
    );
  } catch (error) {
    if (error instanceof Error) {
      error.message = translateTransportError(error.message, "炳火 API 上传端点");
    }
    throw error;
  }
  const body: Record<string, unknown> = {
    model: apiModel,
    prompt: request.prompt,
    duration: Math.max(1, Math.round(request.duration)),
    ratio: request.aspect_ratio,
    generate_audio: true,
    n: 1,
  };
  if (request.image_mode === "first-last" && imageSources.length > 0) {
    body.start_frame = [imageSources[0]];
    if (imageSources[1]) body.end_frame = [imageSources[1]];
  } else if (imageSources.length > 0) {
    body.images = imageSources;
  }
  if (audioSources.length > 0) body.reference_audios = audioSources;
  if (referenceVideoSources.length > 0) body.reference_videos = referenceVideoSources;
  if (skipReview) body.skip_review = true;
  if (request.video_resolution?.trim()) body.resolution = request.video_resolution.trim();

  const submitUrl = `${baseUrl}/v1/video/generations`;
  let submitResponse: ProviderJsonResponse;
  let submitRaw: string;
  try {
    submitResponse = await requestProviderJson(submitUrl, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
    });
    submitRaw = await submitResponse.text();
  } catch (error) {
    if (error instanceof Error) {
      error.message = translateTransportError(error.message, "炳火 API 提交端点");
    }
    throw error;
  }
  let payload: unknown;
  try {
    payload = submitRaw ? JSON.parse(submitRaw) : {};
  } catch {
    throw new Error(`炳火 API 视频请求失败: 平台返回了非 JSON 响应 (${submitUrl})`);
  }
  if (!submitResponse.ok) {
    throw new Error(`炳火 API 视频请求失败: ${buildHttpErrorSummary(submitResponse.status, submitRaw, submitUrl)}`);
  }
  const immediateResult = getVideoResultUrl(payload);
  if (immediateResult) return immediateResult;
  const taskId = getVideoTaskId(payload);
  if (!taskId) {
    throw new Error(`炳火 API 视频响应中未找到任务 ID: ${describeVideoResponse(payload)}`);
  }
  const taskUrl = `${baseUrl}/v1/video/generations/${encodeURIComponent(taskId)}`;
  while (true) {
    await new Promise((resolve) => setTimeout(resolve, 5000));
    let taskResponse: ProviderJsonResponse;
    let taskRawResponse: string;
    try {
      taskResponse = await requestProviderJson(taskUrl, { headers });
      taskRawResponse = await taskResponse.text();
    } catch (error) {
      if (error instanceof Error) {
        error.message = translateTransportError(error.message, "炳火 API 轮询端点");
      }
      throw error;
    }
    try {
      payload = taskRawResponse ? JSON.parse(taskRawResponse) : {};
    } catch {
      throw new Error(`炳火 API 视频查询失败: 平台返回了非 JSON 响应 (${taskUrl})`);
    }
    if (!taskResponse.ok) {
      throw new Error(`炳火 API 视频查询失败: ${buildHttpErrorSummary(taskResponse.status, taskRawResponse, taskUrl)}`);
    }
    const videoUrl = getVideoResultUrl(payload);
    if (videoUrl) return videoUrl;
    const status = getVideoTaskStatus(payload);
    if (["FAILED", "FAILURE", "ERROR", "CANCELED", "CANCELLED", "REJECTED"].includes(status)) {
      const reason = getVideoTaskFailureReason(payload);
      throw new Error(`炳火 API 视频生成失败: ${reason ?? describeVideoResponse(payload)}`);
    }
  }
}

/**
 * WGSPAI 图床与 API **不同 host**: API 是 `api.wgspai.cn`, 图床在同站的
 * `wgspai.cn`(见 seedance2.5 文档第 1/4 节、seedance-v2-720p 文档第 2.1 节),
 * 因此不能拿 Base URL 直接拼上传地址, 需要先把 `api.` 前缀摘掉。
 */
function resolveWgspaiImageBedBaseUrl(baseUrl: string): string {
  return baseUrl.trim().replace(/\/+$/, "").replace("://api.", "://");
}

/**
 * WGSPAI 各模型的参考素材上限、时长规则、画幅白名单与提示词引用方言, 以及提交
 * 请求体与端点的构造, 全部收敛在 `./wgspaiProtocol`。**必须与后端
 * `src-tauri/src/ai/providers/video_protocols/wgspai.rs` 保持一致** —— 同一个平台
 * 有两条活路径(节点走 submitGenerateVideoJob → 后端; Canvas / 动作控制 / 模板重跑
 * 走 canvasAiGateway.generateVideo → 本文件), 两边规则不同会出现「同样素材换个
 * 入口就报错」的怪象。规则集中在那一个模块里, 后端那份是 Rust 无法共享代码,
 * 只能靠同构的测试守住。
 */

/**
 * wgspai 平台链路(api.wgspai.cn)。
 *
 * 按站点四份对接文档对齐:
 *   - **两族接口**(见 `./wgspaiProtocol`): 族 1 `POST /v1/videos` →
 *     `GET /v1/videos/{id}`; 族 2 `POST /v1/task/create` → `GET /v1/task/{id}`,
 *     模型参数包在 `params` 里。族别由模型名决定(`resolveWgspaiModelSpec`)。
 *   - 本地素材先上传**官方背景机图床** `https://wgspai.cn/image-bed/api/upload`
 *     (字段 `file`, 匿名可传), 不内联 data URL —— 文档明确「请求里的图片须为公网
 *     可访问 URL, 本地文件先上传本站图床」, 并对 data URL 标注「易触达请求上限」
 *   - 请求体(含时长吸附、画幅吸附、提示词引用方言本地化)全部由
 *     `buildWgspaiRequestBody` 产出, 本函数只负责「素材上传 → 提交 → 轮询」。
 *
 * 后端同源实现见 `src-tauri/src/ai/providers/video_protocols/wgspai.rs`。
 */
async function generateWgspaiVideo(
  request: GenerateVideoRequest,
  baseUrl: string,
  apiModel: string,
  headers: Record<string, string>,
): Promise<string> {
  const spec = resolveWgspaiModelSpec(apiModel);
  const isFirstLast = request.image_mode === "first-last";
  const rawImages = (request.reference_images ?? [])
    .filter((source) => source.trim().length > 0)
    .slice(0, isFirstLast ? 2 : spec.maxReferenceImages);
  const rawAudios = spec.supportsReferenceAudio
    ? (request.reference_audio ?? [])
        .filter((source) => source.trim().length > 0)
        .slice(0, spec.maxReferenceAudio)
    : [];
  // 参考视频来自 extra_params.reference_videos(URL 列表); 该通道由上游节点写入。
  const rawVideos = spec.supportsReferenceVideo
    ? (() => {
        const value = request.extra_params?.reference_videos;
        if (!Array.isArray(value)) return [];
        return value
          .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
          .map((item) => item.trim())
          .slice(0, spec.maxReferenceVideos);
      })()
    : [];

  const imageBedBaseUrl = resolveWgspaiImageBedBaseUrl(baseUrl);
  // 图床按文档是匿名可上传的(官方 curl 不带鉴权头), 这里传空 headers, 不转发
  // Authorization —— 带一个空 Bearer 会让部分网关直接 401。
  const upload = (source: string, index: number, label: string): Promise<string> =>
    uploadPlatformReferenceAsset(source, imageBedBaseUrl, {}, index, label, WGSPAI_IMAGE_BED_PATH);

  let references: WgspaiResolvedReferences;
  try {
    const images = await Promise.all(
      rawImages.map((source, index) => upload(source, index, "WGSPAI 参考图")),
    );
    const audios = await Promise.all(
      rawAudios.map((source, index) => upload(source, images.length + index, "WGSPAI 参考音频")),
    );
    const videos = await Promise.all(
      rawVideos.map((source, index) =>
        upload(source, images.length + audios.length + index, "WGSPAI 参考视频"),
      ),
    );
    references = { images, audios, videos };
  } catch (error) {
    if (error instanceof Error) {
      error.message = translateTransportError(error.message, "WGSPAI 图床");
    }
    throw error;
  }

  const body = buildWgspaiRequestBody({
    apiModel,
    prompt: request.prompt,
    duration: request.duration,
    aspectRatio: request.aspect_ratio,
    videoResolution: request.video_resolution,
    imageMode: request.image_mode,
    references,
  });

  const submitUrl = `${baseUrl}${wgspaiSubmitPath(spec)}`;
  const response = await requestProviderJson(submitUrl, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
  const rawResponse = await response.text();
  let payload: unknown;
  try {
    payload = rawResponse ? JSON.parse(rawResponse) : {};
  } catch {
    throw new Error(`wgspai API 视频请求失败: 平台返回了非 JSON 响应 (${submitUrl})`);
  }
  if (!response.ok) {
    throw new Error(`wgspai API 视频请求失败: ${buildHttpErrorSummary(response.status, rawResponse, submitUrl)}`);
  }
  const immediateResult = getVideoResultUrl(payload);
  if (immediateResult) return immediateResult;
  const submitBusinessError = describeWgspaiBusinessError(payload, getVideoTaskStatus(payload));
  if (submitBusinessError) {
    throw new Error(`wgspai API 视频请求失败: ${submitBusinessError}`);
  }
  const taskId = getVideoTaskId(payload);
  if (!taskId) {
    throw new Error(`wgspai API 视频响应中未找到任务 ID: ${describeVideoResponse(payload)}`);
  }
  const taskUrl = `${baseUrl}${wgspaiQueryPath(spec).replace("{taskId}", encodeURIComponent(taskId))}`;
  while (true) {
    await new Promise((resolve) => setTimeout(resolve, 5000));
    const taskResponse = await requestProviderJson(taskUrl, { headers });
    const taskRawResponse = await taskResponse.text();
    try {
      payload = taskRawResponse ? JSON.parse(taskRawResponse) : {};
    } catch {
      throw new Error(`wgspai API 视频查询失败: 平台返回了非 JSON 响应 (${taskUrl})`);
    }
    if (!taskResponse.ok) {
      throw new Error(
        `wgspai API 视频查询失败: ${buildHttpErrorSummary(taskResponse.status, taskRawResponse, taskUrl)}`,
      );
    }
    const videoUrl = getVideoResultUrl(payload);
    if (videoUrl) return videoUrl;
    const status = getVideoTaskStatus(payload);
    if (["FAILED", "FAILURE", "ERROR", "CANCELED", "CANCELLED", "REJECTED"].includes(status)) {
      const reason = getVideoTaskFailureReason(payload) ?? describeVideoResponse(payload);
      throw new Error(`wgspai API 视频生成失败: ${reason}`);
    }
    // 族 2 的业务错误包(`{"code": -1, "message": ...}`)不一定带 status 字段,
    // 漏掉这一层会一直轮询到超时。
    const businessError = describeWgspaiBusinessError(payload, status);
    if (businessError) {
      throw new Error(`wgspai API 视频生成失败: ${businessError}`);
    }
  }
}

/**
 * 知鸟 AI(TokenGo 网关)参考素材上传:
 * 平台生成类参考字段(images / videos / audios)只收公网 URL, 不收原始字节。
 * 本地素材先 POST /v1/files(multipart, 字段名 file) 换取公网 URL —— 注意该 URL
 * 24 小时后失效, 因此只在提交前随传随用, 不做长期缓存。
 */
export async function uploadZhiniaoReferenceAsset(
  source: string,
  baseUrl: string,
  headers: Record<string, string>,
  index: number,
): Promise<string> {
  return await uploadPlatformReferenceAsset(source, baseUrl, headers, index, "知鸟 AI", "/v1/files");
}

/**
 * 知鸟 AI 扁平入口的 mode 取值。
 *
 * 平台硬约束（网关实际返回的 400 文案，原文）：
 *   `首帧 / 首尾帧模式不能带参考视频或参考音频 (mode=first-frame; …),
 *     参考视频 / 参考音频请改用参考生模式 (mode=reference)`
 * 即 **只有参考生(reference)允许携带参考音频 / 参考视频**。因此只要请求里出现这两类素材,
 * 就必须发 reference —— 这条优先级高于下面"按图片数量推断"的默认规则。
 *
 * ⚠️ 曾经的写法是"只看图片数量": 单图一律 first-frame, 于是
 *   「1 张参考图 + 1 段参考音频」(角色一致性最常见的用法: 图定外貌、音频定音色)
 *   被静默降级成首帧, 随后被网关以 first-frame 拒收参考音频而整单失败。
 *
 * ⚠️ **单图也不再走 first-frame**：平台在首帧/首尾帧模式下会**忽略 aspect_ratio、
 *   直接沿用首帧图片的比例** —— 用户选 9:16 却拿到参考图的 3:4，且没有任何提示。
 *   参考生(reference)才认我们传的 `aspect_ratio`。所以除非用户显式选了首尾帧
 *   并且确实给了两张图(能表达"首帧+尾帧"的语义), 一律走 reference。
 *
 * 其余情况: 无参考=文生视频, 显式首尾帧+双图=first-last, 其余(含单图)=参考生视频。
 *
 * 🔴 **这里有第二份实现**：`src-tauri/src/ai/providers/openai_compat/mod.rs` 的
 *   `let mode = if image_count == 0 …`（走 Rust 网关时用它）。两份必须逐条一致 ——
 *   只改 TS 会出现「有时正常、有时又是旧行为」，取决于请求走了哪条链路。
 */
export function resolveZhiniaoVideoMode(
  imageMode: string | undefined,
  imageCount: number,
  hasReferenceMedia = false,
): string {
  // 参考音频 / 参考视频只有参考生模式收, 优先于图片数量推断。
  if (hasReferenceMedia) return "reference";
  if (imageCount === 0) return "text-to-video";
  if (imageMode === "first-last" && imageCount >= 2) return "first-last";
  // 单图、以及"选了首尾帧却只有一张图"都落到参考生: 比例由 aspect_ratio 决定。
  return "reference";
}

/**
 * 知鸟链路「参考图张数」的逐模型上限；未登记 = 30（沿用既有行为）。
 *
 * 🔴 这与 `features/canvas/models/registry.ts` 的 `ZHINIAO_VIDEO_OPTION_TABLE`
 * 里同名 `maxReferenceImages` 是**同一条事实的两处落地**：那边管节点上的「N / 上限」
 * 与提示，这边管真正发给平台的张数。加模型必须两处同改 —— 只改一边会出现
 * 「界面写着 4 张、实际发出去 5 张」，平台回 400，用户看不出是谁的错。
 */
const ZHINIAO_MAX_REFERENCE_IMAGES: Record<string, number> = {
  // Meta Muse Video: 官方 1~4 张，第 5 张直接 400（不是静默忽略）。
  "muse-video": 4,
};

/**
 * 知鸟 AI(TokenGo)视频链路:
 * - 提交 POST /v1/videos/generations, 全部参数放**顶层**(扁平形状, 不接受 params 信封)
 * - 轮询 GET /v1/tasks/{task_id}, 终态看 state(success/failed) 或 status(completed/failed)
 * - 成片 URL 在 result_url / output_url / result.videos[].url, getVideoResultUrl 已覆盖
 */
async function generateZhiniaoVideo(
  request: GenerateVideoRequest,
  baseUrl: string,
  apiModel: string,
  headers: Record<string, string>,
): Promise<string> {
  // 首尾帧恒为 2 张(首帧 + 尾帧); 参考生按模型上限截断 —— 超量有的平台报 400、
  // 有的静默丢弃, 两种都会让用户以为「传了但没生效」。
  const modelReferenceLimit = ZHINIAO_MAX_REFERENCE_IMAGES[apiModel.trim().toLowerCase()] ?? 30;
  const maxImages = request.image_mode === "first-last" ? 2 : modelReferenceLimit;
  const rawImages = (request.reference_images ?? []).slice(0, maxImages);
  const imageSources = await Promise.all(
    rawImages.map((source, index) => uploadZhiniaoReferenceAsset(source, baseUrl, headers, index)),
  );
  const rawAudios = (request.reference_audio ?? []).slice(0, 10);
  const audioSources = await Promise.all(
    rawAudios.map((source, index) =>
      uploadZhiniaoReferenceAsset(source, baseUrl, headers, imageSources.length + index),
    ),
  );

  const body: Record<string, unknown> = {
    model: apiModel,
    prompt: request.prompt,
    mode: resolveZhiniaoVideoMode(request.image_mode, imageSources.length, audioSources.length > 0),
    duration: Math.max(1, Math.round(request.duration)),
    aspect_ratio: request.aspect_ratio,
    count: 1,
  };
  if (imageSources.length > 0) body.images = imageSources;
  if (audioSources.length > 0) body.audios = audioSources;
  // 不传则沿用该模型的服务端默认档位(如 seedance-2-5 默认 480p)。
  if (request.video_resolution?.trim()) body.resolution = request.video_resolution.trim();

  const submitUrl = `${baseUrl}/v1/videos/generations`;
  const response = await requestProviderJson(submitUrl, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
  const rawResponse = await response.text();
  let payload: unknown;
  try {
    payload = rawResponse ? JSON.parse(rawResponse) : {};
  } catch {
    throw new Error(`知鸟 AI 视频请求失败: 平台返回了非 JSON 响应 (${submitUrl})`);
  }
  if (!response.ok) {
    throw new Error(`知鸟 AI 视频请求失败: ${buildHttpErrorSummary(response.status, rawResponse, submitUrl)}`);
  }
  const immediateResult = getVideoResultUrl(payload);
  if (immediateResult && !getVideoTaskId(payload)) return immediateResult;
  const taskId = getVideoTaskId(payload);
  if (!taskId) {
    throw new Error(`知鸟 AI 视频响应中未找到任务 ID: ${describeVideoResponse(payload)}`);
  }
  // 网关统一的任务查询端点, 与提交路径不同。
  const taskUrl = `${baseUrl}/v1/tasks/${encodeURIComponent(taskId)}`;
  while (true) {
    // 官方说明: 视频中位 4~40 分钟、p90 55~75 分钟, 轮询间隔 5s 足够且不浪费配额。
    await new Promise((resolve) => setTimeout(resolve, 5000));
    const taskResponse = await requestProviderJson(taskUrl, { headers });
    const taskRawResponse = await taskResponse.text();
    try {
      payload = taskRawResponse ? JSON.parse(taskRawResponse) : {};
    } catch {
      throw new Error(`知鸟 AI 视频查询失败: 平台返回了非 JSON 响应 (${taskUrl})`);
    }
    if (!taskResponse.ok) {
      throw new Error(`知鸟 AI 视频查询失败: ${buildHttpErrorSummary(taskResponse.status, taskRawResponse, taskUrl)}`);
    }
    const videoUrl = getVideoResultUrl(payload);
    if (videoUrl) return videoUrl;
    const status = getVideoTaskStatus(payload);
    if (["FAILED", "FAILURE", "ERROR", "CANCELED", "CANCELLED", "REJECTED"].includes(status)) {
      throw new Error(`知鸟 AI 视频生成失败: ${describeVideoResponse(payload)}`);
    }
  }
}

// ================= 知鸟 AI 视频超分（aliyun-video-superres） =================

/**
 * VERIFY 结果（已用真实知鸟密钥实测通过）：
 * - VERIFY-1：video_url 字段名正确（网关 source_field=video_url）
 * - VERIFY-2：resolution 字段名正确，档位取值 720p | 1080p | 4K（非 2K/4K），默认 720p
 * - VERIFY-3：bit_rate 网关会透传（generation_params 回显）
 * 计费为按时长×档位倍率（非固定按次），4K 档约为 720p 档的 6 倍。
 */
const ZHINIAO_UPSCALE_VERIFY = {
  // 源视频公网 URL 字段名（已实测确认）
  videoUrlField: "video_url",
  // 档位字段名（已实测确认），取值：720p | 1080p | 4K
  tierField: "resolution",
  // BitRate 字段名（已实测确认，网关透传）
  bitRateField: "bit_rate",
} as const;

export interface UpscaleZhiniaoVideoRequest {
  /** 源视频公网 URL（本地视频必须已通过 uploadZhiniaoReferenceAsset 换取 URL） */
  videoUrl: string;
  /** 平台模型名，如 aliyun-video-superres */
  model: string;
  /** 目标档位：720p | 1080p | 4K（已实测，默认 720p） */
  tier?: string;
  /** 可选 BitRate（VERIFY-2） */
  bitRate?: number | string;
}

/** 知鸟 AI 视频超分提交 + 轮询取片。 */
export async function upscaleZhiniaoVideo(
  request: UpscaleZhiniaoVideoRequest,
  baseUrl: string,
  apiModel: string,
  headers: Record<string, string>,
): Promise<string> {
  const body: Record<string, unknown> = {
    model: apiModel,
    [ZHINIAO_UPSCALE_VERIFY.videoUrlField]: request.videoUrl,
  };
  if (request.tier?.trim()) body[ZHINIAO_UPSCALE_VERIFY.tierField] = request.tier.trim();
  if (request.bitRate !== undefined) body[ZHINIAO_UPSCALE_VERIFY.bitRateField] = request.bitRate;

  const submitUrl = `${baseUrl}/v1/videos/generations`;
  const response = await requestProviderJson(submitUrl, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
  const rawResponse = await response.text();
  let payload: unknown;
  try {
    payload = rawResponse ? JSON.parse(rawResponse) : {};
  } catch {
    throw new Error(`知鸟 AI 视频超分请求失败: 平台返回了非 JSON 响应 (${submitUrl})`);
  }
  if (!response.ok) {
    throw new Error(`知鸟 AI 视频超分请求失败: ${buildHttpErrorSummary(response.status, rawResponse, submitUrl)}`);
  }
  const immediateResult = getVideoResultUrl(payload);
  if (immediateResult && !getVideoTaskId(payload)) return immediateResult;

  const taskId = getVideoTaskId(payload);
  if (!taskId) {
    throw new Error(`知鸟 AI 视频超分响应中未找到任务 ID: ${describeVideoResponse(payload)}`);
  }
  const taskUrl = `${baseUrl}/v1/tasks/${encodeURIComponent(taskId)}`;
  while (true) {
    await new Promise((resolve) => setTimeout(resolve, 5000));
    const taskResponse = await requestProviderJson(taskUrl, { headers });
    const taskRawResponse = await taskResponse.text();
    try {
      payload = taskRawResponse ? JSON.parse(taskRawResponse) : {};
    } catch {
      throw new Error(`知鸟 AI 视频超分查询失败: 平台返回了非 JSON 响应 (${taskUrl})`);
    }
    if (!taskResponse.ok) {
      throw new Error(
        `知鸟 AI 视频超分查询失败: ${buildHttpErrorSummary(taskResponse.status, taskRawResponse, taskUrl)}`,
      );
    }
    const videoUrl = getVideoResultUrl(payload);
    if (videoUrl) return videoUrl;
    const status = getVideoTaskStatus(payload);
    if (["FAILED", "FAILURE", "ERROR", "CANCELED", "CANCELLED", "REJECTED"].includes(status)) {
      throw new Error(`知鸟 AI 视频超分失败: ${describeVideoResponse(payload)}`);
    }
  }
}

export interface UpscaleVideoRequest {
  /** 超分源：公网 URL 或本地路径/asset 协议地址 */
  videoSource: string;
  /** 完整模型 id（含 provider 前缀），如 custom:zhiniao/aliyun-video-superres */
  model: string;
  /** 目标档位：720p | 1080p | 4K（已实测，默认 720p） */
  tier?: string;
  /** 可选 BitRate（已实测，网关透传） */
  bitRate?: number | string;
  extra_params?: Record<string, unknown>;
}

/** Rust `normalize_video_cfr` 返回：converted=true 时 outputPath 为 CFR 归一化后的临时文件。 */
interface VideoCfrResult {
  outputPath: string;
  converted: boolean;
  reason?: string | null;
}

/**
 * 解析知鸟 AI 视频超分凭证。
 * 优先使用 providerId 对应的 Key；若未配置，自动回退到任意 baseUrl 命中知鸟网关
 * （cuai.token6688.com / api.tokengo.love）且已填 Key 的自定义平台，避免"设置里已填却提示未填"。
 */
export function resolveZhiniaoUpscaleCredentials(
  providerId: string,
  configuredBaseUrl: string,
): { baseUrl: string; apiKey: string } | null {
  const store = useSettingsStore.getState();
  const directKey = (store.apiKeys[providerId] ?? "").trim();
  const directBaseUrl = normalizeVideoProviderBaseUrl(configuredBaseUrl);
  if (directBaseUrl && directKey) {
    return { baseUrl: directBaseUrl, apiKey: directKey };
  }
  for (const api of store.customApis) {
    const candidateBaseUrl = (api.baseUrl ?? "").trim();
    if (!/(?:cuai\.token6688\.com|api\.tokengo\.love)/i.test(candidateBaseUrl)) continue;
    const candidateKey = (store.apiKeys[`custom:${api.id}`] ?? "").trim();
    if (!candidateKey) continue;
    return {
      baseUrl: normalizeVideoProviderBaseUrl(directBaseUrl || candidateBaseUrl),
      apiKey: candidateKey,
    };
  }
  return null;
}

/**
 * RunningHub 域名判定统一走协议模块(`@/commands/runningHubProtocol`)。
 *
 * 这里原来是一份子串匹配 `/runninghub\.(?:ai|cn)/i`, 会被 `runninghub.cn.evil.com`
 * 这类伪装域名命中, 从而去取用户的 API Key。协议模块的实现按 **主机名** 精确比对,
 * RunningHub 视频与 Topaz 超分两条链路现在共用同一个判据。
 */

/**
 * 解析 RunningHub 视频超分凭证。
 *
 * Topaz 工作流沿用用户已配置的 RunningHub 自定义平台；provider id 只是默认值，
 * 因此即使设置里平台被改名，也会按 RunningHub 域名回退查找已填写 API Key 的配置。
 */
export function resolveRunningHubUpscaleCredentials(
  providerId: string,
  configuredBaseUrl: string,
): { baseUrl: string; apiKey: string } | null {
  const store = useSettingsStore.getState();
  const directBaseUrl = normalizeVideoProviderBaseUrl(configuredBaseUrl);
  const directKey = (store.apiKeys[providerId] ?? "").trim();
  if (isRunningHubBaseUrl(directBaseUrl) && directKey) {
    return { baseUrl: directBaseUrl, apiKey: directKey };
  }
  for (const api of store.customApis) {
    const candidateBaseUrl = normalizeVideoProviderBaseUrl(api.baseUrl ?? "");
    if (!isRunningHubBaseUrl(candidateBaseUrl)) continue;
    const candidateKey = (store.apiKeys[`custom:${api.id}`] ?? "").trim();
    if (candidateKey) return { baseUrl: candidateBaseUrl, apiKey: candidateKey };
  }
  return null;
}

export async function upscaleVideo(request: UpscaleVideoRequest): Promise<string> {
  const configuredBaseUrl =
    typeof request.extra_params?.provider_base_url === "string" ? request.extra_params.provider_base_url : "";
  // 即梦画布 CLI 的后编辑超清：走本地 CLI，不走 HTTP provider。
  // 注意：这一支必须排在 `custom:*` 校验**之前** —— 它的 model 是 `jimeng-cli/video-upscale`，
  // 先校验会让即梦超清一进来就被判成「仅支持自定义平台」而失败。
  if (request.extra_params?.video_upscale_provider === "jimeng-canvas") {
    // 执行和重试都读画布 CLI 当前设置，避免旧任务里保存的 dreamina 路径覆盖它。
    const executable = useJimengCanvasCliStore.getState().executable.trim();
    if (!executable) {
      throw new Error("请先到「设置 - 密钥 - 即梦画布 CLI」配置可执行命令，再用即梦超清");
    }
    const resolution =
      typeof request.extra_params?.jimeng_resolution === "string"
        ? request.extra_params.jimeng_resolution.trim()
        : "4K";
    const model =
      typeof request.extra_params?.jimeng_model === "string"
        ? request.extra_params.jimeng_model.trim()
        : "";
    const ceiling = Number(request.extra_params?.jimeng_credit_ceiling);
    return await upscaleJimengCanvasVideo({
      executable,
      video_source: request.videoSource,
      resolution,
      model: model || undefined,
      credit_ceiling: Number.isFinite(ceiling) && ceiling > 0 ? ceiling : undefined,
    });
  }
  if (!isCustomModel(request.model)) {
    // 带上真实 model：排查「明明是别的渠道却落到这里」时，光看这句话没法定位。
    throw new Error(`视频超分仅支持自定义平台(custom:*)模型（实际收到的 model="${request.model}"）`);
  }
  const providerId = request.model.split("/")[0] ?? "";
  const apiModel = request.model.split("/").slice(1).join("/").trim();
  if (request.extra_params?.video_upscale_provider === "runninghub-topaz") {
    const credentials = resolveRunningHubUpscaleCredentials(providerId, configuredBaseUrl);
    if (!credentials) {
      throw new Error("请在设置中配置 RunningHub 视频超分对应的 Base URL 与 API Key");
    }
    return await generateRunningHubTopazVideoUpscale(request, credentials.baseUrl, {
      Authorization: `Bearer ${credentials.apiKey}`,
      "Content-Type": "application/json",
    });
  }
  const credentials = resolveZhiniaoUpscaleCredentials(providerId, configuredBaseUrl);
  const baseUrl = credentials?.baseUrl ?? "";
  const apiKey = credentials?.apiKey ?? "";
  if (!baseUrl || !apiKey || !apiModel) {
    throw new Error("请在设置中配置视频超分模型对应的 Base URL、API Key 和模型名称");
  }
  const headers = { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` };

  // VFR(可变帧率)源视频直接上传，会被超分服务端按错误时间轴整体拉伸成慢动作
  //（实测 14.02s/337 帧被拉到 25.02s/600 帧、音画不同步）。本地素材先做 CFR 归一化：
  // Rust 侧解析视频轨 stts，仅在确认为 VFR 时用 ffmpeg 转 30fps CFR 临时文件；
  // 公网 URL / CFR / 非 MP4 / 缺 ffmpeg 等场景一律原样透传，不阻塞超分主流程。
  let uploadSource = request.videoSource;
  const localVideoPath = localPathFromReferenceSource(request.videoSource);
  if (localVideoPath && isTauri()) {
    try {
      const cfr = await invoke<VideoCfrResult>("normalize_video_cfr", {
        sourcePath: localVideoPath,
      });
      if (cfr.converted && cfr.outputPath) {
        uploadSource = cfr.outputPath;
      }
    } catch (error) {
      console.warn("[upscaleVideo] CFR 归一化不可用，按原始视频上传:", error);
    }
  }
  const videoUrl = await uploadZhiniaoReferenceAsset(uploadSource, baseUrl, headers, 0);
  if (uploadSource !== request.videoSource) {
    // 上传完成，清理 CFR 归一化产生的临时文件（仅删除本次创建的 lentalk-cfr-* 文件）。
    remove(uploadSource).catch(() => undefined);
  }

  return await upscaleZhiniaoVideo(
    { videoUrl, model: apiModel, tier: request.tier, bitRate: request.bitRate },
    baseUrl,
    apiModel,
    headers,
  );
}

async function uploadSub2ApiReferenceImage(
  source: string,
  baseUrl: string,
  headers: Record<string, string>,
): Promise<string> {
  const imageB64 = getDataUrlBase64(source);
  if (!imageB64) {
    throw new Error("Sub2API 本地参考图必须转换为 Base64 图片数据后上传");
  }
  const uploadUrl = `${baseUrl}/v1/files`;
  const response = await requestProviderJson(uploadUrl, {
    method: "POST",
    headers,
    body: JSON.stringify({ image_b64: imageB64 }),
  });
  const rawResponse = await response.text();
  let payload: unknown;
  try {
    payload = rawResponse ? JSON.parse(rawResponse) : {};
  } catch {
    throw new Error(`Sub2API 参考图上传失败: 平台返回了非 JSON 响应 (${uploadUrl})`);
  }
  if (!response.ok) {
    throw new Error(`Sub2API 参考图上传失败: ${buildHttpErrorSummary(response.status, rawResponse, uploadUrl)}`);
  }
  const imageId = extractSub2ApiUploadImageId(payload);
  if (!imageId) {
    throw new Error(`Sub2API 参考图上传响应中未找到 image_id: ${describeVideoResponse(payload)}`);
  }
  return imageId;
}

async function generateSub2ApiVideo(
  request: GenerateVideoRequest,
  baseUrl: string,
  apiModel: string,
  headers: Record<string, string>,
  useRjmProtocol = false,
): Promise<string> {
  if (request.reference_audio?.length) {
    throw new Error("Sub2API 当前推荐的 Seedance 视频链路只支持图片参考，暂不提交音频参考。");
  }
  const videoImages =
    request.image_mode === "first-last" ? request.reference_images?.slice(0, 2) : request.reference_images;
  const imageIds: string[] = [];
  const imageUrls: string[] = [];
  for (const source of videoImages ?? []) {
    if (/^https:\/\//i.test(source.trim())) {
      imageUrls.push(source.trim());
    } else {
      imageIds.push(await uploadSub2ApiReferenceImage(source, baseUrl, headers));
    }
  }

  const submitUrl = useRjmProtocol
    ? `${baseUrl}/v1/videos`
    : resolveProviderEndpoint(baseUrl, request.extra_params?.video_submit_path, "/v1/videos");
  const normalizedApiModel = apiModel.trim().toLowerCase();
  const fixedSeedanceDuration =
    normalizedApiModel === "seedance2.5" ? 30 : normalizedApiModel === "seedance2.0" ? 15 : undefined;
  const isFixedSeedanceModel = fixedSeedanceDuration !== undefined;
  const ratio =
    request.image_mode === "first-last" && imageIds.length > 0 && useRjmProtocol
      ? "auto"
      : isFixedSeedanceModel && (request.aspect_ratio === "16:9" || request.aspect_ratio === "9:16")
        ? request.aspect_ratio
        : isFixedSeedanceModel
          ? "16:9"
          : request.aspect_ratio;
  const idempotencyKey = request.extra_params?.client_job_id;
  const response = await requestProviderJson(submitUrl, {
    method: "POST",
    headers: {
      ...headers,
      "Idempotency-Key":
        typeof idempotencyKey === "string" && idempotencyKey.trim()
          ? idempotencyKey.trim()
          : createVideoIdempotencyKey(),
    },
    body: JSON.stringify({
      model: apiModel,
      prompt: request.prompt,
      duration: fixedSeedanceDuration ?? Math.max(1, Math.round(request.duration)),
      ratio,
      ...(isFixedSeedanceModel
        ? {
            resolution: useRjmProtocol ? resolveRjmSeedanceResolution(apiModel, request.video_resolution) : "720p",
          }
        : request.video_resolution?.trim()
          ? { resolution: request.video_resolution.trim() }
          : {}),
      camera_movement: "auto",
      ...(imageIds.length ? { image_ids: imageIds } : {}),
      ...(imageUrls.length ? { images: imageUrls } : {}),
    }),
  });
  const rawResponse = await response.text();
  let payload: unknown;
  try {
    payload = rawResponse ? JSON.parse(rawResponse) : {};
  } catch {
    throw new Error(`Sub2API 视频请求失败: 平台返回了非 JSON 响应 (${submitUrl})`);
  }
  if (!response.ok) {
    throw new Error(`Sub2API 视频请求失败: ${buildHttpErrorSummary(response.status, rawResponse, submitUrl)}`);
  }
  const immediateResult = getVideoResultUrl(payload);
  if (immediateResult) return immediateResult;
  const taskId = getVideoTaskId(payload);
  if (!taskId) {
    throw new Error(`Sub2API 视频响应中未找到任务 ID 或视频地址: ${describeVideoResponse(payload)}`);
  }

  const taskUrl = useRjmProtocol
    ? `${baseUrl}/v1/videos/${encodeURIComponent(taskId)}`
    : resolveProviderEndpoint(baseUrl, request.extra_params?.video_query_path, "/v1/videos/{taskId}", taskId);
  while (true) {
    await new Promise((resolve) => setTimeout(resolve, 4000));
    const taskResponse = await requestProviderJson(taskUrl, { headers });
    const taskRawResponse = await taskResponse.text();
    try {
      payload = taskRawResponse ? JSON.parse(taskRawResponse) : {};
    } catch {
      throw new Error(`Sub2API 视频查询失败: 平台返回了非 JSON 响应 (${taskUrl})`);
    }
    if (!taskResponse.ok) {
      throw new Error(`Sub2API 视频查询失败: ${buildHttpErrorSummary(taskResponse.status, taskRawResponse, taskUrl)}`);
    }
    const videoUrl = getVideoResultUrl(payload);
    if (videoUrl) return videoUrl;
    const status = getVideoTaskStatus(payload);
    if (["FAILED", "FAILURE", "ERROR", "CANCELED", "CANCELLED", "REJECTED"].includes(status)) {
      const reason = getVideoTaskFailureReason(payload);
      throw new Error(`Sub2API 视频生成失败: ${reason ?? status}`);
    }
    if (["COMPLETED", "COMPLETE", "SUCCESS", "SUCCEEDED", "DONE"].includes(status)) {
      const contentUrl = `${taskUrl}/content`;
      const contentResponse = await requestProviderBinary(contentUrl, { headers });
      if (!contentResponse.ok) {
        const contentText = await contentResponse.text();
        throw new Error(
          `Sub2API 视频下载失败: ${buildHttpErrorSummary(contentResponse.status, contentText, contentUrl)}`,
        );
      }
      if (!contentResponse.bytes.length) {
        throw new Error(`Sub2API 视频下载失败: 内容为空 (${contentUrl})`);
      }
      return await persistSub2ApiVideo(contentResponse.bytes);
    }
  }
}

type KlingControlMode = "motion-control" | "lip-sync";

function readKlingString(extraParams: GenerateVideoRequest["extra_params"], key: string): string {
  const value = extraParams?.[key];
  return typeof value === "string" ? value.trim() : "";
}

async function resolveKlingControlAsset(
  source: string,
  label: string,
  upload: ReferenceAssetUploadConfig | null,
  index: number,
  zhiniaoUpload?: { baseUrl: string; headers: Record<string, string> },
): Promise<string> {
  const asset = await resolveReferenceAssetSource(source, label);
  if (asset.kind === "url") return asset.url;
  if (upload) return await uploadPublicReferenceAsset(asset, upload, index);
  if (zhiniaoUpload) {
    return await uploadZhiniaoReferenceAsset(source, zhiniaoUpload.baseUrl, zhiniaoUpload.headers, index);
  }
  // Kling's gateway accepts data URLs for small inline assets. Keeping this
  // fallback makes the node usable without a CDN, while the upload setting is
  // still recommended for large motion videos.
  return `data:${asset.mimeType};base64,${asset.base64}`;
}

/**
 * Kling Motion Control 2.6/3.0 and Advanced Lip Sync are separate APIs from
 * ordinary text-to-video. The canvas node marks this transport explicitly so
 * a generic video endpoint can never silently ignore the control inputs.
 */
async function generateKlingControlVideo(
  request: GenerateVideoRequest,
  baseUrl: string,
  apiModel: string,
  headers: Record<string, string>,
): Promise<string> {
  const extraParams = request.extra_params ?? {};
  const mode: KlingControlMode = extraParams.control_mode === "lip-sync" ? "lip-sync" : "motion-control";
  const upload = resolveReferenceAssetUploadConfig(extraParams);
  const zhiniaoUpload = /(?:cuai\.token6688\.com|api\.tokengo\.love)/i.test(baseUrl) ? { baseUrl, headers } : undefined;
  const imageSource = request.reference_images?.[0] ?? "";
  const motionVideoSource = readKlingString(extraParams, "motion_reference_video");
  const sourceVideo = readKlingString(extraParams, "source_video");
  const audioSource = readKlingString(extraParams, "lip_sync_audio") || request.reference_audio?.[0] || "";

  if (mode === "motion-control" && (!imageSource || !motionVideoSource)) {
    throw new Error("Kling Motion Control 需要角色图片和动作参考视频");
  }
  if (mode === "lip-sync" && (!sourceVideo || !audioSource)) {
    throw new Error("Kling 对口型需要待处理视频和音频");
  }

  const image =
    mode === "motion-control"
      ? await resolveKlingControlAsset(imageSource, "Kling 角色图片", upload, 0, zhiniaoUpload)
      : undefined;
  const motionVideo =
    mode === "motion-control"
      ? await resolveKlingControlAsset(motionVideoSource, "Kling 动作参考视频", upload, 1, zhiniaoUpload)
      : undefined;
  const sourceVideoUrl =
    mode === "lip-sync"
      ? await resolveKlingControlAsset(sourceVideo, "Kling 待处理视频", upload, 0, zhiniaoUpload)
      : undefined;
  const audio =
    mode === "lip-sync"
      ? await resolveKlingControlAsset(audioSource, "Kling 对口型音频", upload, 1, zhiniaoUpload)
      : undefined;

  const klingVersion = /2[._-]?6/i.test(apiModel) ? "kling-2.6" : "kling-3.0";
  // Do not reuse generic video_submit_path/video_query_path injected by a
  // provider profile (for example Zhiniao's /v1/tasks); Kling control has
  // its own official endpoints. Custom overrides use Kling-specific keys.
  const submitPath =
    readKlingString(extraParams, "kling_submit_path") ||
    (mode === "motion-control" ? `/motion-control/${klingVersion}` : "/v1/videos/advanced-lip-sync");
  const queryPath =
    readKlingString(extraParams, "kling_query_path") ||
    (mode === "motion-control" ? "/tasks?task_ids={taskId}" : "/v1/videos/advanced-lip-sync/{taskId}");
  const resolution = readKlingString(extraParams, "resolution") || request.video_resolution || "720p";
  const orientation = readKlingString(extraParams, "character_orientation") || "image";
  const prompt = request.prompt.trim();

  let faceSessionId = readKlingString(extraParams, "face_session_id");
  let faceId = readKlingString(extraParams, "face_id");
  if (mode === "lip-sync" && sourceVideoUrl && (!faceSessionId || !faceId)) {
    const faceResponse = await requestProviderJson(`${baseUrl}/v1/videos/identify-face`, {
      method: "POST",
      headers,
      body: JSON.stringify({ video_url: sourceVideoUrl }),
    });
    const faceRawResponse = await faceResponse.text();
    let facePayload: unknown;
    try {
      facePayload = faceRawResponse ? JSON.parse(faceRawResponse) : {};
    } catch {
      throw new Error(`Kling 人脸识别失败：平台返回了非 JSON 响应 (${baseUrl}/v1/videos/identify-face)`);
    }
    if (!faceResponse.ok) {
      throw new Error(
        `Kling 人脸识别失败: ${buildHttpErrorSummary(faceResponse.status, faceRawResponse, `${baseUrl}/v1/videos/identify-face`)}`,
      );
    }
    const faceData =
      facePayload && typeof facePayload === "object" ? (facePayload as Record<string, unknown>).data : undefined;
    const faceRecord = faceData && typeof faceData === "object" ? (faceData as Record<string, unknown>) : {};
    const detectedFaces = Array.isArray(faceRecord.face_data) ? faceRecord.face_data : [];
    const firstFace = detectedFaces.find((item) => item && typeof item === "object") as
      Record<string, unknown> | undefined;
    faceSessionId = typeof faceRecord.session_id === "string" ? faceRecord.session_id.trim() : faceSessionId;
    faceId = typeof firstFace?.face_id === "string" ? firstFace.face_id.trim() : faceId;
  }

  const body: Record<string, unknown> =
    mode === "motion-control"
      ? {
          contents: [
            ...(prompt ? [{ type: "prompt", text: prompt }] : []),
            { type: "image", url: image },
            { type: "video", url: motionVideo },
          ],
          settings: {
            character_orientation: orientation === "video" ? "video" : "image",
            audio: extraParams.keep_original_audio === false ? "off" : "original",
            resolution: resolution === "1080p" ? "1080p" : "720p",
          },
        }
      : {
          session_id: faceSessionId,
          face_choose: [
            {
              face_id: faceId,
              sound_file: audio,
              sound_start_time: Number(extraParams.sound_start_time) || 0,
              sound_end_time: Number(extraParams.sound_end_time) || 60000,
              sound_insert_time: Number(extraParams.sound_insert_time) || 0,
              sound_volume: Number.isFinite(Number(extraParams.sound_volume)) ? Number(extraParams.sound_volume) : 1,
              original_audio_volume: Number.isFinite(Number(extraParams.original_audio_volume))
                ? Number(extraParams.original_audio_volume)
                : 1,
            },
          ],
        };

  if (mode === "lip-sync" && (!body.session_id || !faceId)) {
    throw new Error("Kling 对口型需要先做人脸识别，并提供 session_id 和 face_id");
  }

  const submitUrl = resolveProviderEndpoint(baseUrl, submitPath, submitPath);
  const response = await requestProviderJson(submitUrl, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
  const rawResponse = await response.text();
  let payload: unknown;
  try {
    payload = rawResponse ? JSON.parse(rawResponse) : {};
  } catch {
    throw new Error(
      `Kling ${mode === "motion-control" ? "Motion Control" : "对口型"}请求失败：平台返回了非 JSON 响应 (${submitUrl})`,
    );
  }
  if (!response.ok) {
    throw new Error(
      `Kling ${mode === "motion-control" ? "Motion Control" : "对口型"}请求失败: ${buildHttpErrorSummary(response.status, rawResponse, submitUrl)}`,
    );
  }
  const immediateResult = getVideoResultUrl(payload);
  if (immediateResult && !getVideoTaskId(payload)) return immediateResult;
  const taskId = getVideoTaskId(payload);
  if (!taskId) {
    throw new Error(`Kling 响应中未找到任务 ID: ${describeVideoResponse(payload)}`);
  }

  const taskUrl = resolveProviderEndpoint(baseUrl, queryPath, "/v1/videos/{taskId}", taskId);
  while (true) {
    await new Promise((resolve) => setTimeout(resolve, 4000));
    const taskResponse = await requestProviderJson(taskUrl, { headers });
    const taskRawResponse = await taskResponse.text();
    try {
      payload = taskRawResponse ? JSON.parse(taskRawResponse) : {};
    } catch {
      throw new Error(`Kling 任务查询失败：平台返回了非 JSON 响应 (${taskUrl})`);
    }
    if (!taskResponse.ok) {
      throw new Error(`Kling 任务查询失败: ${buildHttpErrorSummary(taskResponse.status, taskRawResponse, taskUrl)}`);
    }
    const resultUrl = getVideoResultUrl(payload);
    if (resultUrl) return resultUrl;
    const status = getVideoTaskStatus(payload);
    if (["FAILED", "FAILURE", "ERROR", "CANCELED", "CANCELLED", "REJECTED"].includes(status)) {
      throw new Error(
        `Kling ${mode === "motion-control" ? "Motion Control" : "对口型"}生成失败: ${getVideoTaskFailureReason(payload) ?? describeVideoResponse(payload)}`,
      );
    }
  }
}

/**
 * 前端直发路径上等待 RunningHub 后端任务的观察窗。
 *
 * 官方口径 p90 在 55~75 分钟(与知鸟同量级), 给足一小时 —— 窗口太短会把仍在平台
 * 生成、且已经计费的任务判成"没结果"。超窗只提示去画布看, 不当作失败。
 */
const RUNNINGHUB_VIDEO_JOB_WAIT_MS = 60 * 60 * 1000;
const RUNNINGHUB_VIDEO_JOB_POLL_MS = 3_000;

/**
 * 把一次 RunningHub 视频请求交给后端任务执行器, 并轮询到出片。
 *
 * 判终态的口径与画布 `Canvas.tsx` 的视频恢复逻辑**必须一致**: 只有 `failed`
 * 才是终态; `running` 一律继续等 —— 后端会把「查询时的网络抖动 / 5xx」显式标成
 * `transient`, 那时 `error` 里只是诊断文本(`...查询失败(网络): ...`), 拿它的
 * 文本判终态会把仍在平台跑到一半的付费任务判死。
 */
async function runRunningHubVideoViaBackendJob(
  request: GenerateVideoRequest,
  platformLabel = "RunningHub",
): Promise<string> {
  const jobId = await submitGenerateVideoJob(request);
  const deadline = Date.now() + RUNNINGHUB_VIDEO_JOB_WAIT_MS;
  // 提交接口返回时任务才刚排上, 立刻查必然是 running —— 先让出一轮再查。
  await new Promise((resolve) => setTimeout(resolve, 2_000));
  while (Date.now() < deadline) {
    const status = await getGenerateVideoJob(jobId);
    if (status.status === "succeeded") {
      if (status.result) return status.result;
      throw new Error(`${platformLabel} 视频任务已完成, 但后端没有返回成片地址`);
    }
    if (status.status === "failed") {
      throw new Error(status.error ?? `${platformLabel} 视频生成失败`);
    }
    if (status.status === "not_found") {
      // 本地任务记录丢了(例如应用被重装), 平台侧任务还在跑也无从续查。
      throw new Error(`${platformLabel} 视频任务 ${jobId} 的本地记录已丢失, 无法续查结果`);
    }
    await new Promise((resolve) => setTimeout(resolve, RUNNINGHUB_VIDEO_JOB_POLL_MS));
  }
  throw new Error(
    `${platformLabel} 视频任务仍在生成中(已等待 60 分钟), 请稍后在画布上查看结果, 不要重复提交`,
  );
}

/** Dramaya 视频站判定。只认正典域名, 图片站(img.dramaya.us)是另一套协议。 */
function isDramayaVideoHost(baseUrl: string): boolean {
  try {
    return new URL(baseUrl.trim()).hostname.toLowerCase() === "video.dramaya.us";
  } catch {
    return false;
  }
}

/**
 * likeai520 视频站判定(api.likeai520.cc)。
 *
 * 文档站(www.likeai520.cc)也一并认出来 —— 用户误把文档站填成 Base URL 时,
 * 走到后端协议层能给出「接口地址应为 api.」这类可读错误, 而不是一个 404 重定向。
 */
function isLikeaiVideoHost(baseUrl: string): boolean {
  try {
    const host = new URL(baseUrl.trim()).hostname.toLowerCase();
    return host === "api.likeai520.cc" || host === "likeai520.cc" || host === "www.likeai520.cc";
  } catch {
    return false;
  }
}

export async function generateVideo(request: GenerateVideoRequest): Promise<string> {
  if (!isCustomModel(request.model)) {
    // 带上真实 model：排查「明明是本地 CLI 模型却落到这里」时，光看这句话没法定位。
    throw new Error(
      `视频生成仅支持自定义平台(custom:*)模型（实际收到的 model="${request.model}"）`
    );
  }
  const providerId = request.model.split("/")[0] ?? "";
  const apiModel = request.model.split("/").slice(1).join("/").trim();
  const configuredBaseUrl =
    typeof request.extra_params?.provider_base_url === "string" ? request.extra_params.provider_base_url : "";
  const baseUrl = normalizeVideoProviderBaseUrl(configuredBaseUrl);
  const apiKey = (useSettingsStore.getState().apiKeys[providerId] ?? "").trim();
  if (!baseUrl || !apiKey || !apiModel) {
    throw new Error("请在设置中配置视频模型对应的 Base URL、API Key 和模型名称");
  }
  const headers = { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` };
  if (request.extra_params?.video_transport === "kling-control") {
    return await generateKlingControlVideo(request, baseUrl, apiModel, headers);
  }
  if (request.extra_params?.video_transport === "zhenjian-task-api" || isZhenjianProvider(providerId, baseUrl)) {
    return await generateZhenjianVideo(request);
  }
  const rjmVideoBaseUrl = resolveRjmVideoApiBaseUrl(baseUrl);
  if (rjmVideoBaseUrl) {
    return await generateSub2ApiVideo(request, rjmVideoBaseUrl, apiModel, headers, true);
  }
  // 字子动画: transport 标记或 Base URL 命中都走专有链路(用户自建平台时 id 常是中文,
  // 只靠 transport 标记在极端情况下会漏, 加域名兜底不改变其它平台的分支顺序)。
  if (request.extra_params?.video_transport === "zzdh-v8-video" || isZzdhBaseUrl(baseUrl)) {
    return await generateZzdhVideo(request, baseUrl, apiModel, headers);
  }
  // Dramaya(video.dramaya.us): 幂等键、素材上传、签名成片下载都在 Rust 侧实现,
  // 前端直发路径(重试生成 / 模板重跑)直接交给后端任务执行器, 不在这里抄第二份。
  // Base URL 兜底: 用户手动添加平台时 capabilities.videoTransport 可能为空。
  if (request.extra_params?.video_transport === "dramaya-video" || isDramayaVideoHost(baseUrl)) {
    return await runRunningHubVideoViaBackendJob(request, "Dramaya");
  }
  // likeai520(Seedance 独立分组): 同样是「提交 /v1/videos → 轮询 → 受保护地址下载」,
  // 但正文/素材字段是 content 数组, 且素材必须公网 HTTPS —— 实现只在 Rust 侧,
  // 前端直发路径同样交给后端任务执行器, 不再抄第二份。
  if (request.extra_params?.video_transport === "likeai-video" || isLikeaiVideoHost(baseUrl)) {
    return await runRunningHubVideoViaBackendJob(request, "likeai520");
  }
  if (request.extra_params?.video_transport === "sub2api-video") {
    return await generateSub2ApiVideo(request, baseUrl, apiModel, headers);
  }
  if (request.extra_params?.video_transport === "binghuo-video") {
    return await generateBinghuoVideo(request, baseUrl, apiModel, headers);
  }
  if (request.extra_params?.video_transport === "wgspai-video") {
    return await generateWgspaiVideo(request, baseUrl, apiModel, headers);
  }
  if (request.extra_params?.video_transport === "zhiniao-video") {
    return await generateZhiniaoVideo(request, baseUrl, apiModel, headers);
  }
  // RunningHub 的协议实现**只在后端**: 端点 ID 即模型、参数 schema 逐端点不同、
  // 素材还要先上传换公网 URL。这条前端直发路径(画布「重试生成」、模板重跑)如果再
  // 抄一份 TS 实现, 同一份协议就有两处各自漂移 —— 所以直接把请求交给后端任务
  // 执行器并等它出片, 与画布正常提交走同一条链路、同一份实现。
  // 这里**必须早于**下面的通用 OpenAI 视频分支: RunningHub 没有
  // `/v1/videos/generations`, 落到那里只会拿一个 404/401 回来。
  if (request.extra_params?.video_transport === RUNNINGHUB_VIDEO_TRANSPORT) {
    return await runRunningHubVideoViaBackendJob(request);
  }
  const videoImages =
    request.image_mode === "first-last" ? request.reference_images?.slice(0, 2) : request.reference_images;
  const body = {
    model: apiModel,
    prompt: request.prompt,
    duration: Math.max(1, Math.round(request.duration)),
    aspect_ratio: request.aspect_ratio,
    ...(videoImages?.length
      ? {
          images: videoImages,
          ...(request.image_mode === "first-last" ? { generation_type: "frame" } : {}),
        }
      : {}),
    ...(request.reference_audio?.length
      ? {
          audio_url: request.reference_audio[0],
          ...(request.reference_audio.length > 1 ? { audio_urls: request.reference_audio } : {}),
        }
      : {}),
  };
  // 自定义平台的 Base URL 统一按站点根路径保存，因此这里固定使用
  // OpenAI 兼容视频入口。不要为同一请求探测多个端点，以免重复扣费。
  const submitUrl = resolveProviderEndpoint(baseUrl, request.extra_params?.video_submit_path, "/v1/videos/generations");
  const response = await requestProviderJson(submitUrl, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
  const rawResponse = await response.text();
  let payload: unknown = null;
  try {
    payload = rawResponse ? JSON.parse(rawResponse) : {};
  } catch {
    throw new Error(`视频生成请求失败: 平台返回了非 JSON 响应 (${submitUrl})`);
  }
  if (!response.ok) {
    throw new Error(`视频生成请求失败: ${buildHttpErrorSummary(response.status, rawResponse, submitUrl)}`);
  }
  const immediateResult = getVideoResultUrl(payload);
  if (immediateResult) return immediateResult;
  const taskId = getVideoTaskId(payload);
  if (!taskId) {
    throw new Error(`视频平台响应中未找到任务 ID 或视频地址: ${describeVideoResponse(payload)}`);
  }
  const taskUrl = resolveProviderEndpoint(
    baseUrl,
    request.extra_params?.video_query_path,
    `${request.extra_params?.video_submit_path ?? "/v1/videos/generations"}/{taskId}`,
    taskId,
  );
  // 视频生成耗时受排队、模型和时长影响，持续轮询直到平台给出终态。
  while (true) {
    await new Promise((resolve) => setTimeout(resolve, 3000));
    const taskResponse = await requestProviderJson(taskUrl, { headers });
    const taskRawResponse = await taskResponse.text();
    try {
      payload = taskRawResponse ? JSON.parse(taskRawResponse) : {};
    } catch {
      throw new Error(`视频生成查询失败: 平台返回了非 JSON 响应 (${taskUrl})`);
    }
    if (!taskResponse.ok) {
      throw new Error(`视频生成查询失败: ${buildHttpErrorSummary(taskResponse.status, taskRawResponse, taskUrl)}`);
    }
    const videoUrl = getVideoResultUrl(payload);
    if (videoUrl) return videoUrl;
    const status = getVideoTaskStatus(payload);
    if (["FAILED", "FAILURE", "ERROR", "CANCELED", "CANCELLED", "REJECTED"].includes(status)) {
      throw new Error(`视频生成失败: ${status}`);
    }
  }
}

/**
 * Submit a video generation to the Tauri worker. This returns as soon as the
 * native task is persisted; callers must poll getGenerateVideoJob for output.
 */
export async function submitGenerateVideoJob(request: GenerateVideoRequest): Promise<string> {
  if (!isTauri()) {
    throw new Error("视频后台任务仅在桌面应用中可用");
  }
  const jobId = await invoke<string>("submit_generate_video_job", { request });
  if (typeof jobId !== "string" || !jobId.trim()) {
    throw new Error("submit_generate_video_job returned invalid job id");
  }
  return jobId.trim();
}

export async function getGenerateVideoJob(jobId: string): Promise<VideoGenerationJobStatus> {
  const result = await invoke<VideoGenerationJobStatus>("get_generate_video_job", { jobId });
  if (!result || typeof result !== "object" || typeof result.status !== "string") {
    throw new Error("get_generate_video_job returned invalid payload");
  }
  return result;
}

/**
 * 中止一次**还没送达平台**的视频任务。
 *
 * 窗口很窄: 请求一旦被平台受理(拿到 task_id 开始出片), 再中止只会把已计费的结果
 * 丢掉 —— 后端这时会回 `too_late`, 调用方必须把「取消生成」入口收掉, 不能谎报成功。
 */
export async function cancelGenerateVideoJob(jobId: string): Promise<"canceled" | "too_late"> {
  if (!isTauri()) return "too_late";
  const outcome = await invoke<string>("cancel_generate_video_job", { jobId });
  return outcome === "canceled" ? "canceled" : "too_late";
}

// ---------------------------------------------------------------------------
// 音频生成(语音合成 / 音效 / 音乐)
// ---------------------------------------------------------------------------

export type GenerateAudioKind = "speech" | "sound-effects" | "music";

export interface GenerateAudioRequest {
  /** 文本内容: 语音合成的台词 / 音效描述 / 音乐描述 */
  prompt: string;
  model: string;
  /** 音频类型; 缺省按模型名推断(见 resolveZzdhAudioKind) */
  audio_kind?: GenerateAudioKind;
  /** 音色(语音合成, 可选项) */
  voice?: string;
  /** 声音克隆的参考样音，本地路径、data URL 或公网 URL。 */
  reference_audio?: string;
  /** 情绪控制（由支持的 TTS 模型消费）。 */
  emotion?: string;
  /** 情绪强度，范围 0-100。 */
  emotion_intensity?: number;
  /**
   * 自然语言风格指令(GM 系列 / GT-4o Mini TTS 独有)。
   *
   * 与 `emotion` 是两条通路: emotion 是从固定枚举里挑一个, instructions 是让模型
   * 理解任意描述(「以温柔耳语朗读」「快速兴奋」「低沉缓慢」)。平台的 param_schema
   * 里它就是 free-form string, 不要往枚举里塞。
   */
  instructions?: string;
  /** 语速(平台声明 0.25-4.0, 字符串透传)。 */
  speed?: string;
  /** 输出格式(语音合成, 默认 mp3) */
  format?: string;
  /** 音效时长(秒) */
  duration_seconds?: number;
  /** 音乐时长(毫秒) */
  music_length_ms?: number;
  /** 歌词(音乐生成) */
  lyrics?: string;
  /**
   * 音乐生成的操作(知鸟 Suno `music` 模型专有)。
   * `generate` / `extend` / `cover` / `upload_cover` / `lyrics` / `stems` / `stems_all` / `mp4` / `concat`。
   * 见 `@/commands/sunoMusic` 的 `SUNO_OPERATION_SPECS`。
   */
  suno_operation?: string;
  /** Suno 模型版本: chirp-v6(默认) / chirp-v6-mini / chirp-v5 / chirp-v4-5。 */
  suno_version?: string;
  /** Suno 模式: song(含人声) / instrumental(纯器乐)。 */
  suno_mode?: string;
  /** Suno 风格标签(映射 Suno `tags`, 逗号分隔)。 */
  suno_style?: string;
  /** Suno 歌曲标题。 */
  suno_title?: string;
  /** Suno 演唱声线: auto / m / f。**仅 song 模式有效**。 */
  suno_vocal_gender?: string;
  /** Suno 排除风格(映射 Suno `negative_tags`, 逗号分隔)。 */
  suno_negative_tags?: string;
  /** Suno 源 clip(stems / stems_all / mp4 / concat 必填)。可取上次结果的 `source_id`。 */
  suno_clip_id?: string;
  /** Suno 续写源 clip(extend 必填)。 */
  suno_continue_clip_id?: string;
  /** Suno 续写起点秒(extend 可选, 不传从结尾续)。 */
  suno_continue_at?: string;
  /** Suno 翻唱源 clip(cover 必填)。 */
  suno_cover_clip_id?: string;
  /**
   * Suno 上传翻唱的源音频(upload_cover 必填)。
   *
   * 平台只要「公网可直接下载的地址」, 而这里的值通常来自画布上的本地音频
   * (绝对路径 / `asset://` / data URL) —— 由 `generateSunoMusic` 在提交前调
   * `uploadZhiniaoReferenceAsset` 换成公网直链。不要在这一层要求调用方先转好。
   */
  suno_cover_audio_url?: string;
  /** Suno 输出采样率(44100 / 48000)。部分渠道忽略。 */
  suno_sample_rate?: string;
  /** Suno 输出码率(128000 / 192000 / 256000)。部分渠道忽略。 */
  suno_bitrate?: string;
  /** Suno 目标时长(秒, 10–360)。仅 generate 有效; 缺省 = 自动。 */
  suno_duration?: number;
  /** Suno 歌手音色 persona_id(仅 song 模式 + 有歌词)。 */
  suno_persona_id?: string;
  /** `operation=persona`(存为歌手音色)必填: 音色名, 1–50 字符。 */
  suno_persona_name?: string;
  /** `operation=sample` / `replace_section` 的起止秒数。 */
  suno_start_s?: string;
  suno_end_s?: string;
  /** `operation=replace_section` 替换段的新歌词。 */
  suno_infill_lyrics?: string;
  /** `operation=mashup` 的第二首 clip。 */
  suno_second_clip_id?: string;
  /**
   * MiniMax 音色 ID。
   *
   * 创建链路(voice-clone / voice-design)必须自带 —— 平台要求调用方提供,
   * 且按它幂等(同一 ID 重复克隆不二次收费)。
   * 合成链路(speech-2.8)用它引用音色库里的音色。
   */
  voice_id?: string;
  /** MiniMax 音色克隆的参考样音(本地路径 / data URL / 公网 URL)。 */
  sample_audio?: string;
  /** MiniMax 音色设计的试听文本(voice-design 必填, 返回的音频即此文本念出)。 */
  preview_text?: string;
  /**
   * MiniMax speech-2.8 专有参数。
   *
   * 不能复用上面那套 `emotion` / `format` —— 两边枚举对不上:
   * 节点上的通用 emotion 是 `natural/calm/happy/...`, 而平台 speech-2.8 只认
   * `auto/happy/sad/angry/fearful/surprised/calm`。混用会发出平台不认的值。
   */
  mmx_params?: {
    version?: string;
    tier?: string;
    speed?: string;
    pitch?: string;
    emotion?: string;
    soundEffects?: string;
  };
  extra_params?: Record<string, unknown>;
}

/** 创建音色资产的结果。 */
export interface GenerateAudioAssetResult {
  /** 创建出来的音色 ID。平台没回填时退回调用方自带的那一个。 */
  voiceId: string;
  /** 试听音频。音色设计直接返回; 音色克隆不产出(需另发一次 speech-2.8 才能听到)。 */
  previewAudio?: string;
}

/** 创建音色资产的请求(voice-clone / voice-design)。 */
export interface GenerateAudioAssetRequest {
  model: string;
  /** 音色描述词(voice-design 必填)。 */
  prompt: string;
  /** 调用方自带的音色 ID。 */
  voiceId: string;
  /** 音色克隆的参考样音(voice-clone 必填)。 */
  sampleAudio?: string;
  /** 音色设计的试听文本(voice-design 必填)。 */
  previewText?: string;
  format?: string;
  extra_params?: Record<string, unknown>;
}

/** 音频响应若是 JSON(部分中转返回 URL 或 data URL), 从中取出可播放地址。 */
function extractAudioSourceFromJson(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return null;
  let payload: unknown;
  try {
    payload = JSON.parse(trimmed);
  } catch {
    return null;
  }
  const direct = getVideoResultUrl(payload);
  if (direct) return direct;
  // data:audio/... 不在 getVideoResultUrl 的匹配范围内, 单独扫一遍。
  let dataAudio: string | null = null;
  const visit = (value: unknown): void => {
    if (dataAudio) return;
    if (typeof value === "string") {
      const hit = value.trim().match(/data:audio\/[a-z0-9.+-]+;base64,[^\s"']+/i)?.[0];
      if (hit) dataAudio = hit;
      return;
    }
    if (!value || typeof value !== "object") return;
    if (Array.isArray(value)) {
      value.forEach(visit);
      return;
    }
    Object.values(value as Record<string, unknown>).forEach(visit);
  };
  visit(payload);
  return dataAudio;
}

/** 音频字节落盘: 桌面端写成文件(节点用 convertFileSrc 播放), Web 端退化为 Blob URL。 */
async function persistAudioBytes(bytes: Uint8Array, format: string): Promise<string> {
  const extension =
    format
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]/g, "") || ZZDH_DEFAULT_AUDIO_FORMAT;
  if (isTauri()) {
    return await persistImageBinary(bytes, extension);
  }
  const mime = extension === "mp3" ? "audio/mpeg" : `audio/${extension}`;
  return URL.createObjectURL(new Blob([bytes], { type: mime }));
}

/** base64 -> 字节。桌面端与 Web 端都有全局 atob。 */
function decodeBase64ToBytes(base64: string): Uint8Array {
  const binary = globalThis.atob(base64.replace(/\s+/g, ""));
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}

/**
 * 把「音频地址」统一落成节点可直接播放的形式。
 *
 * 平台对 data URL 与 http URL 都可能返回, 所以先判形状:
 *   - `data:audio/...;base64,` → 解码后按二进制落盘(和同步二进制响应同一条路);
 *   - http(s) URL → 原样返回(节点播放时会自己处理)。
 */
async function persistAudioSource(source: string, format: string): Promise<string> {
  const trimmed = source.trim();
  const dataUrl = trimmed.match(/^data:audio\/[a-z0-9.+-]+;base64,(.*)$/i);
  if (!dataUrl) return trimmed;
  return await persistAudioBytes(decodeBase64ToBytes(dataUrl[1]), format);
}

function isRunningHubStandardAudioModel(baseUrl: string, apiModel: string): boolean {
  if (!isRunningHubBaseUrl(baseUrl)) return false;
  return /(?:^|\/)(?:speech-2\.8-(?:turbo|hd)|doubao-seed-tts-2\.0|music-2\.6\/text-to-(?:music|instrumental))$/i.test(
    apiModel.trim(),
  );
}

async function generateRunningHubStandardAudio(
  request: GenerateAudioRequest,
  baseUrl: string,
  apiModel: string,
  headers: Record<string, string>,
): Promise<string> {
  const normalized = apiModel.trim().toLowerCase();
  const isMusic = normalized.includes('music-2.6');
  const isDoubao = normalized.includes('doubao-seed-tts');
  const format = request.format?.trim().toLowerCase() || 'mp3';
  const body: Record<string, unknown> = isMusic
    ? {
        ...(request.prompt.trim() ? { prompt: request.prompt.trim() } : {}),
        ...(request.lyrics?.trim() ? { lyrics: request.lyrics.trim() } : {}),
        format,
        isInstrumental: normalized.endsWith('text-to-instrumental'),
      }
    : isDoubao
      ? {
          text: request.prompt.trim(),
          speaker: request.voice?.trim() || 'zh_male_shaonianzixin_uranus_bigtts',
          format,
        }
      : {
          text: request.prompt.trim(),
          voice_id: request.voice?.trim() || 'Wise_Woman',
          enable_base64_output: true,
          english_normalization: true,
          format,
          ...(request.emotion ? { emotion: request.emotion } : {}),
        };
  if (!String(body.text ?? body.prompt ?? '').trim() && !isMusic) {
    throw new Error('请输入要生成的音频文本');
  }
  const submitUrl = `${baseUrl}/openapi/v2/${apiModel.replace(/^\/+/, '')}`;
  const response = await requestProviderJson(submitUrl, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  });
  const raw = await response.text();
  if (!response.ok) {
    throw new Error(`RunningHub 音频请求失败: ${buildHttpErrorSummary(response.status, raw, submitUrl)}`);
  }
  let payload: unknown;
  try {
    payload = raw ? JSON.parse(raw) : {};
  } catch {
    throw new Error('RunningHub 音频响应不是 JSON');
  }
  const immediate = findRunningHubAudioUrl(payload);
  if (immediate) return await persistAudioSource(immediate, format);
  const taskId = findRunningHubTaskId(payload);
  if (!taskId) throw new Error(`RunningHub 音频响应中未找到任务 ID: ${describeVideoResponse(payload)}`);
  const queryUrl = `${baseUrl}/openapi/v2/query`;
  let lastQueryError = "";
  for (let attempt = 0; attempt < 240; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 2500));
    const query = await queryRunningHubTask(queryUrl, headers, taskId);
    if (!query.ok) {
      if (query.transient) {
        lastQueryError = query.status > 0
          ? buildHttpErrorSummary(query.status, query.raw, queryUrl)
          : query.raw;
        continue;
      }
      throw new Error(`RunningHub 音频查询失败: ${buildHttpErrorSummary(query.status, query.raw, queryUrl)}`);
    }
    let resultPayload: unknown;
    try {
      resultPayload = query.raw ? JSON.parse(query.raw) : {};
    } catch {
      continue;
    }
    const audio = findRunningHubAudioUrl(resultPayload);
    if (audio) return await persistAudioSource(audio, format);
    const status = getVideoTaskStatus(resultPayload);
    if (['FAILED', 'FAILURE', 'ERROR', 'CANCELED', 'CANCELLED', 'REJECTED'].includes(status)) {
      throw new Error(`RunningHub 音频生成失败: ${getRunningHubTaskFailureReason(resultPayload) ?? status}`);
    }
  }
  throw new Error(
    `RunningHub 音频任务超时，请稍后重试${lastQueryError ? `（最后一次查询异常：${truncateText(lastQueryError, 160)}）` : ""}`,
  );
}

/**
 * RunningHub AI App「声音克隆 IndexTTS2.5 情感参考」。
 *
 * 旧的 IndexTTS2 App（2067594933602705409）在 2026-09 已无法稳定运行，
 * 情感参考 App 的公开输入节点为：2=声线样音、3=情感样音、5=语言、9=提示词。
 */
const RH_INDEXTTS25_APP_ID = "2088185966304518146";
/** RunningHub AI App「IndexTTS 2.5多音字语音克隆(中文版)」。
 * 公开输入节点为：6=文本、13=手工读音表、2=声线样音、16=语言。 */
const RH_INDEXTTS25_POLYPHONE_APP_ID = "2089785773884268545";
/**
 * RunningHub AI App「Topaz Video AI 高清放大」。
 *
 * 节点映射（来自平台「API 调用」面板）：
 *   2=file（源视频）· 4=value（宽）· 5=value（高）·
 *   6=增强强度 / 6=模型 / 6=输入质量 —— **同一个节点 6 挂三个不同字段名**，
 *   组装 nodeInfoList 时不能按 nodeId 去重（去重会只剩最后一个参数）。
 */
const RH_TOPAZ_VIDEO_UPSCALE_APP_ID = "2126174623397138433";
/** 平台默认档：`Iris [iris-3]`（ffmpeg 直调 tvai_up，比引擎档快一个量级）。 */
const RH_TOPAZ_DEFAULT_MODEL = "Iris [iris-3]";
const RH_TOPAZ_DEFAULT_STRENGTH = "1";
const RH_TOPAZ_DEFAULT_QUALITY = "14";
// 角色替换(RunningHub AI App「更换视频人物MinimaxH3」)的应用编号、节点号与画幅枚举
// 全部放在 `@/commands/runningHubProtocol` —— 那里是 RunningHub 应用知识的唯一来源。

function isRunningHubIndexTts2(baseUrl: string, apiModel: string): boolean {
  return isRunningHubBaseUrl(baseUrl) && /^(?:indextts2[_-]clone|index[-_ ]?tts2)$/i.test(apiModel.trim());
}

function findRunningHubAudioUrl(value: unknown): string | null {
  if (typeof value === "string") {
    const hit = value.trim();
    return /^(?:https?:|data:audio\/)/i.test(hit) ? hit : null;
  }
  if (!value || typeof value !== "object") return null;
  if (Array.isArray(value)) {
    for (const item of value) {
      const hit = findRunningHubAudioUrl(item);
      if (hit) return hit;
    }
    return null;
  }
  const record = value as Record<string, unknown>;
  for (const key of ["url", "audio_url", "audioUrl", "fileUrl", "download_url", "downloadUrl", "result", "results", "data", "output"]) {
    const hit = findRunningHubAudioUrl(record[key]);
    if (hit) return hit;
  }
  return null;
}

/**
 * 只从 RunningHub 的结果字段中取视频。输出 URL 通常是 mp4，也兼容工作流返回
 * 没有扩展名的 download_url / output_url，避免把提交时的本地素材地址当成成片。
 */
function findRunningHubVideoUrl(value: unknown, allowGenericUrl = false): string | null {
  if (typeof value === "string") {
    const hit = value.trim();
    if (/^data:video\//i.test(hit)) return hit;
    if (!/^https?:/i.test(hit)) return null;
    return allowGenericUrl || /\.(?:mp4|mov|m4v|webm|mkv)(?:[?#]|$)/i.test(hit) ? hit : null;
  }
  if (!value || typeof value !== "object") return null;
  if (Array.isArray(value)) {
    for (const item of value) {
      const hit = findRunningHubVideoUrl(item, allowGenericUrl);
      if (hit) return hit;
    }
    return null;
  }
  const record = value as Record<string, unknown>;
  for (const key of [
    "video_url",
    "videoUrl",
    "output_url",
    "outputUrl",
    "result_url",
    "resultUrl",
    "download_url",
    "downloadUrl",
    "fileUrl",
    "file_url",
  ]) {
    const hit = findRunningHubVideoUrl(record[key], true);
    if (hit) return hit;
  }
  for (const key of ["result", "results", "output", "data", "url", "file"]) {
    const hit = findRunningHubVideoUrl(record[key], key === "url");
    if (hit) return hit;
  }
  return null;
}

function findRunningHubFileValue(value: unknown): string | null {
  if (typeof value === "string" && value.trim()) return value.trim();
  if (!value || typeof value !== "object") return null;
  if (Array.isArray(value)) {
    for (const item of value) { const hit = findRunningHubFileValue(item); if (hit) return hit; }
    return null;
  }
  const record = value as Record<string, unknown>;
  // `POST /openapi/v2/media/upload/binary` 的成功响应是
  // `{ code: 0, data: { download_url, fileName, ... } }`。必须优先取 download_url：
  // fileName 只是展示名，传给工作流的 LoadAudio 节点不能下载它。
  for (const key of [
    "download_url",
    "downloadUrl",
    "url",
    "fileUrl",
    "file_url",
    "fileName",
    "file_name",
    "filename",
    "path",
    "data",
    "result",
    "file",
  ]) {
    const hit = findRunningHubFileValue(record[key]);
    if (hit) return hit;
  }
  return null;
}

function findRunningHubTaskId(value: unknown): string | null {
  if (!value || typeof value !== "object") return null;
  if (Array.isArray(value)) {
    for (const item of value) { const hit = findRunningHubTaskId(item); if (hit) return hit; }
    return null;
  }
  const record = value as Record<string, unknown>;
  for (const key of ["taskId", "task_id", "id"]) {
    if (typeof record[key] === "string" && record[key].trim()) return record[key].trim();
  }
  for (const key of ["data", "result", "task"]) { const hit = findRunningHubTaskId(record[key]); if (hit) return hit; }
  return null;
}

/** RunningHub 查询接口的失败原因分散在多种字段中，不能只显示 FAILED。 */
function getRunningHubTaskFailureReason(value: unknown, depth = 0): string | null {
  if (depth > 6 || value == null) return null;
  if (typeof value === "string") {
    const message = value.trim();
    // `工作流运行失败` 只是平台的总状态；继续向下找节点真实异常，才能给出可操作的提示。
    if (!message || /^(?:工作流运行失败|unknown error|未知错误|failed)$/i.test(message)) return null;
    return message;
  }
  if (typeof value !== "object") return null;
  if (Array.isArray(value)) {
    for (const item of value) {
      const reason = getRunningHubTaskFailureReason(item, depth + 1);
      if (reason) return reason;
    }
    return null;
  }
  const record = value as Record<string, unknown>;
  // ComfyUI 节点异常藏在 `failedReason.exception_message`。优先取它，不能被顶层的
  // `errorMessage: 工作流运行失败` 覆盖。
  for (const key of ["exception_message", "exceptionMessage", "errorMessage", "error_message", "promptTips"]) {
    const reason = getRunningHubTaskFailureReason(record[key], depth + 1);
    if (reason) return reason.slice(0, 800);
  }
  for (const key of [
    "failedReason",
    "failed_reason",
    "failureReason",
    "failure_reason",
    "message",
    "msg",
    "error",
    "detail",
    "reason",
  ]) {
    const reason = getRunningHubTaskFailureReason(record[key], depth + 1);
    if (reason) return reason.slice(0, 800);
  }
  for (const key of ["data", "result", "results", "task", "taskResult", "task_result"]) {
    const reason = getRunningHubTaskFailureReason(record[key], depth + 1);
    if (reason) return reason.slice(0, 800);
  }
  return null;
}

/**
 * 把本地素材换成 RunningHub 的公网地址。
 *
 * 工作流节点也要用它 —— 工作流里的 LoadImage / VHS_LoadVideo 只接受公网可下载地址，
 * 本地 `asset://` 与 base64 一律读不到。导出而非在协议模块里重写一份。
 */
export async function uploadRunningHubMedia(
  source: string,
  baseUrl: string,
  headers: Record<string, string>,
  label: string,
): Promise<string> {
  const asset = await resolveReferenceAssetSource(source, `RunningHub ${label}`);
  if (asset.kind === "url") return asset.url;
  const uploadHeaders = Object.fromEntries(Object.entries(headers).filter(([key]) => key.toLowerCase() !== "content-type"));
  // `/openapi/v2/upload` 是 RunningHub 的旧上传路径，国内版会返回 code=1000 的
  // “Unknown error”。媒体上传 API 才是工作流的 LoadAudio 节点所需的公网下载地址。
  const uploadUrl = `${baseUrl}/openapi/v2/media/upload/binary`;
  const response = await requestProviderMultipart(uploadUrl, {
    headers: uploadHeaders,
    fieldName: "file",
    filename: `runninghub-upload.${asset.extension}`,
    contentType: asset.mimeType,
    bodyBase64: asset.base64,
  });
  const raw = await response.text();
  if (!response.ok) throw new Error(`RunningHub ${label}上传失败: ${buildHttpErrorSummary(response.status, raw, uploadUrl)}`);
  let payload: unknown; try { payload = raw ? JSON.parse(raw) : {}; } catch { throw new Error(`RunningHub ${label}上传返回了非 JSON`); }
  const responseRecord = payload && typeof payload === "object" && !Array.isArray(payload)
    ? payload as Record<string, unknown>
    : null;
  const responseCode = Number(responseRecord?.code);
  if (Number.isFinite(responseCode) && responseCode !== 0) {
    const reason = typeof responseRecord?.message === "string"
      ? responseRecord.message
      : typeof responseRecord?.msg === "string"
        ? responseRecord.msg
        : typeof responseRecord?.errorMessage === "string"
          ? responseRecord.errorMessage
          : describeVideoResponse(payload);
    throw new Error(`RunningHub ${label}上传失败（code ${responseCode}）: ${reason}`);
  }
  const url = findRunningHubFileValue(payload);
  if (!url) throw new Error(`RunningHub ${label}上传成功但未返回 download_url: ${describeVideoResponse(payload)}`);
  return url;
}

async function uploadRunningHubAudio(source: string, baseUrl: string, headers: Record<string, string>): Promise<string> {
  return await uploadRunningHubMedia(source, baseUrl, headers, "样音");
}

function resolveRunningHubTargetDimension(value: unknown, fallback: number): number {
  const parsed = typeof value === "number" ? value : Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

/**
 * Topaz 的数值档（增强强度 / 输入质量）—— 平台按**字符串**收。
 *
 * 不做范围校验：这两档是模型相关的（不同模型的有效区间不一样），本地拦一道
 * 反而会挡住原本能跑的组合，交给服务端判更准。
 */
function resolveRunningHubTopazScalar(value: unknown, fallback: string): string {
  if (typeof value === "string" && value.trim()) return value.trim();
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return fallback;
}

async function generateRunningHubTopazVideoUpscale(
  request: UpscaleVideoRequest,
  baseUrl: string,
  headers: Record<string, string>,
): Promise<string> {
  const width = resolveRunningHubTargetDimension(request.extra_params?.topaz_width, 1920);
  const height = resolveRunningHubTargetDimension(request.extra_params?.topaz_height, 1080);
  const strength = resolveRunningHubTopazScalar(request.extra_params?.topaz_strength, RH_TOPAZ_DEFAULT_STRENGTH);
  const quality = resolveRunningHubTopazScalar(request.extra_params?.topaz_quality, RH_TOPAZ_DEFAULT_QUALITY);
  const model =
    typeof request.extra_params?.topaz_model === "string" && request.extra_params.topaz_model.trim()
      ? request.extra_params.topaz_model.trim()
      : RH_TOPAZ_DEFAULT_MODEL;
  const sourceUrl = await uploadRunningHubMedia(request.videoSource, baseUrl, headers, "视频");
  const workflowName = "Topaz Video AI 高清放大";
  const submitUrl = `${baseUrl}/openapi/v2/run/ai-app/${RH_TOPAZ_VIDEO_UPSCALE_APP_ID}`;
  const response = await requestProviderJson(submitUrl, {
    method: "POST",
    headers,
    body: JSON.stringify({
      nodeInfoList: [
        { nodeId: "2", fieldName: "file", fieldValue: sourceUrl },
        { nodeId: "4", fieldName: "value", fieldValue: String(width) },
        { nodeId: "5", fieldName: "value", fieldValue: String(height) },
        // 6 号节点挂三个字段：增强强度 / 模型 / 输入质量。
        // 模型是枚举，平台靠 fieldValue 认档；`fieldData` 只是给界面看的候选表，不用回传。
        { nodeId: "6", fieldName: "增强强度", fieldValue: strength },
        { nodeId: "6", fieldName: "模型", fieldValue: model },
        { nodeId: "6", fieldName: "输入质量", fieldValue: quality },
      ],
    }),
  });
  const raw = await response.text();
  if (!response.ok) throw new Error(`RunningHub ${workflowName} 提交失败: ${buildHttpErrorSummary(response.status, raw, submitUrl)}`);
  let payload: unknown;
  try {
    payload = raw ? JSON.parse(raw) : {};
  } catch {
    throw new Error("RunningHub 视频超分提交返回了非 JSON");
  }
  const immediate = findRunningHubVideoUrl(payload);
  if (immediate) return immediate;
  const taskId = findRunningHubTaskId(payload);
  if (!taskId) throw new Error(`RunningHub ${workflowName} 未返回任务 ID: ${describeRunningHubSubmitFailure(payload)}`);

  const queryUrl = `${baseUrl}/openapi/v2/query`;
  let lastQueryError = "";
  for (let attempt = 0; attempt < 240; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 2500));
    const query = await queryRunningHubTask(queryUrl, headers, taskId);
    if (!query.ok) {
      if (query.transient) {
        // 504 / 5xx / 网络抖动都不动任务本身，继续轮询；别 throw，
        // 否则平台已生成的视频拿不回来，用户还以为要重新提交（二次扣费）。
        lastQueryError = query.status > 0
          ? buildHttpErrorSummary(query.status, query.raw, queryUrl)
          : query.raw;
        continue;
      }
      throw new Error(`RunningHub ${workflowName} 查询失败: ${buildHttpErrorSummary(query.status, query.raw, queryUrl)}`);
    }
    let resultPayload: unknown;
    try {
      resultPayload = query.raw ? JSON.parse(query.raw) : {};
    } catch {
      continue;
    }
    const video = findRunningHubVideoUrl(resultPayload);
    if (video) return video;
    const status = getVideoTaskStatus(resultPayload);
    if (["FAILED", "FAILURE", "ERROR", "CANCELED", "CANCELLED", "REJECTED"].includes(status)) {
      const reason = getRunningHubTaskFailureReason(resultPayload);
      throw new Error(
        `RunningHub ${workflowName} 生成失败（任务 ${taskId}，状态 ${status}）: ${reason ?? describeVideoResponse(resultPayload)}`,
      );
    }
  }
  throw new Error(
    `RunningHub ${workflowName} 任务超时，请稍后重试${lastQueryError ? `（最后一次查询异常：${truncateText(lastQueryError, 160)}）` : ""}`,
  );
}

/**
 * 角色替换（换人 / 动作迁移）的请求。
 *
 * 与普通视频生成的区别在于**它不是一个可选的模型**，而是一个具体的
 * RunningHub AI 应用：两个必填素材（角色图 + 原视频）加上三个出片参数。
 */
export interface CharacterSwapVideoRequest {
  /** 角色参考图：本地路径 / asset:// / 公网 URL。 */
  characterImage: string;
  /** 待替换的原视频（动作、镜头、场景都以它为准）。 */
  videoSource: string;
  /** 完整模型 id（含 provider 前缀），如 custom:runninghub/runninghub-character-swap */
  model: string;
  /**
   * 提示词。**留空会用应用自带的那份人像模板** —— 它是围着一位具体角色写的，
   * 通常不是你想要的。画布侧已由 `resolveCharacterSwapPrompt` 兜底成通用模板，
   * 留空只发生在别的调用方直接调这个命令时。
   */
  prompt?: string;
  /** 输出时长（秒）。应用里那个通用 Float 节点（node 386 / 字段 value）控制成片长度。 */
  duration?: number;
  /** 画幅标签，取值见 RUNNINGHUB_CHARACTER_SWAP_ASPECT_RATIOS。 */
  aspectRatio?: string;
  /** 输出总像素（MP），0.1~16。 */
  megapixels?: number;
  /** 采样步数，1~10000。 */
  steps?: number;
  extra_params?: Record<string, unknown>;
}

/**
 * RunningHub「AI 应用」的通用执行通道。
 *
 * 和 `runRunningHubWorkflow` 是两条不同的网关：
 *   - 工作流 → `/task/openapi/create`（老网关，得先有整份工作流 JSON）；
 *   - AI 应用 → `/openapi/v2/run/ai-app/{webappId}`（只认 webappId + 节点粒度参数）。
 *
 * 图库里每张卡片都是这条通道 —— 用户在应用详情页填几个框就能跑，不需要理解工作流。
 * 产物地址只有 24 小时有效期，调用方拿到后必须立刻落到本地（网关层负责）。
 */
export interface RunRunningHubAiAppRequest {
  /** 完整模型 id（含 provider 前缀），如 `custom:<providerId>/runninghub-app`。 */
  model: string;
  /** 平台 webappId（`/ai-detail/<id>` 里那串数字）。 */
  appId: string;
  /** 由应用目录的 input 映射组装；带 `mediaKind` 的项会先换成公网 URL。 */
  nodeInfoList: Array<{
    nodeId: string;
    fieldName: string;
    fieldValue: string;
    mediaKind?: "image" | "video" | "audio";
  }>;
  outputKind?: "image" | "video" | "audio";
  extra_params?: Record<string, unknown>;
}

export async function runRunningHubAiApp(request: RunRunningHubAiAppRequest): Promise<string> {
  if (!isCustomModel(request.model)) {
    throw new Error("RunningHub AI 应用仅支持自定义平台(custom:*)模型");
  }
  const workflowName = "AI 应用";
  const appId = request.appId.trim();
  // webappId 是 19 位数字；截错了会提交到不存在的应用，平台只会回一个看不懂的错误。
  if (!/^\d{6,}$/.test(appId)) {
    throw new Error("还没有选择 AI 应用（或应用 ID 不合法）");
  }
  const providerId = request.model.split("/")[0] ?? "";
  const configuredBaseUrl =
    typeof request.extra_params?.provider_base_url === "string" ? request.extra_params.provider_base_url : "";
  const credentials = resolveRunningHubUpscaleCredentials(providerId, configuredBaseUrl);
  if (!credentials) {
    throw new Error("请在设置中配置 RunningHub 的 Base URL 与 API Key（AI 应用由 RunningHub 执行）");
  }
  const { baseUrl, apiKey } = credentials;
  const headers = { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` };

  // 素材必须是公网可访问地址：应用侧的 LoadImage / LoadVideo 读不到本地路径与 base64，
  // 失败发生在平台内部，报错信息对用户没有意义。
  const mediaItems = request.nodeInfoList.filter((item) => item.mediaKind && item.fieldValue?.trim());
  const resolvedMedia = new Map<string, string>();
  await Promise.all(
    mediaItems.map(async (item) => {
      const source = item.fieldValue.trim();
      if (/^https?:\/\//i.test(source)) {
        resolvedMedia.set(item.nodeId + item.fieldName, source);
        return;
      }
      const url = await uploadRunningHubMedia(source, baseUrl, headers, `素材 ${item.fieldName}`);
      resolvedMedia.set(item.nodeId + item.fieldName, url);
    }),
  );

  const nodeInfoList = request.nodeInfoList
    .filter((item) => item.fieldValue !== "")
    .map((item) => ({
      nodeId: item.nodeId,
      fieldName: item.fieldName,
      fieldValue: resolvedMedia.get(item.nodeId + item.fieldName) ?? item.fieldValue,
    }));
  if (nodeInfoList.length === 0) {
    throw new Error(`${workflowName}还没有填写任何参数`);
  }

  const submitUrl = `${baseUrl}/openapi/v2/run/ai-app/${appId}`;
  const response = await requestProviderJson(submitUrl, {
    method: "POST",
    headers,
    // `usePersonalQueue` 官方示例给的是字符串 "false"，不是布尔值 —— 照抄。
    body: JSON.stringify({ nodeInfoList, instanceType: "default", usePersonalQueue: "false" }),
  });
  const raw = await response.text();
  if (!response.ok) {
    throw new Error(`RunningHub ${workflowName}提交失败: ${buildHttpErrorSummary(response.status, raw, submitUrl)}`);
  }
  let payload: unknown;
  try {
    payload = raw ? JSON.parse(raw) : {};
  } catch {
    throw new Error(`RunningHub ${workflowName}提交返回了非 JSON`);
  }
  // 有同步产物就别等轮询（少数应用会直接回结果）。
  const immediate = pickRunningHubOutputFile(collectRunningHubOutputFiles(payload), request.outputKind);
  if (immediate) return immediate;
  const taskId = findRunningHubTaskId(payload);
  if (!taskId) {
    throw new Error(`RunningHub ${workflowName}未返回任务 ID: ${describeRunningHubSubmitFailure(payload)}`);
  }

  // 20 分钟窗口：视频类应用（去水印 / 超分 / 换人）都在这个量级。
  // 超时只提示去画布看结果，不重新提交 —— 任务已经建了、积分也已预扣。
  const queryUrl = `${baseUrl}/openapi/v2/query`;
  // 记下最后一次看到的状态：超时报错时要说「最后一次状态是 RUNNING」，
  // 而不是笼统地说「仍在运行」（之前即使在跑完边缘也会这么写，容易误导）。
  let lastStatus = "";
  let lastQueryError = "";
  for (let attempt = 0; attempt < 400; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 3000));
    const query = await queryRunningHubTask(queryUrl, headers, taskId);
    if (!query.ok) {
      if (query.transient) {
        lastQueryError = query.status > 0
          ? buildHttpErrorSummary(query.status, query.raw, queryUrl)
          : query.raw;
        continue;
      }
      throw new Error(`RunningHub ${workflowName}查询失败: ${buildHttpErrorSummary(query.status, query.raw, queryUrl)}`);
    }
    let resultPayload: unknown;
    try {
      resultPayload = query.raw ? JSON.parse(query.raw) : {};
    } catch {
      continue;
    }
    const output = pickRunningHubOutputFile(collectRunningHubOutputFiles(resultPayload), request.outputKind);
    if (output) return output;
    const status = getVideoTaskStatus(resultPayload);
    if (["FAILED", "FAILURE", "ERROR", "CANCELED", "CANCELLED", "REJECTED"].includes(status)) {
      const reason = getRunningHubTaskFailureReason(resultPayload);
      throw new Error(
        `RunningHub ${workflowName}生成失败（任务 ${taskId}，状态 ${status}）: ${reason ?? describeVideoResponse(resultPayload)}`,
      );
    }
    // 已经成功、但产物没被识别出来：绝不能继续空转到超时（那会让用户以为没出结果）。
    lastStatus = status;
    if (isRunningHubSuccessStatus(status)) {
      throw new Error(
        `RunningHub ${workflowName}任务已完成（任务 ${taskId}），但本地没能识别出产物文件。` +
          `请在平台用任务号 ${taskId} 查看结果；若产物是少见格式，把格式告诉我，我补进识别表。`,
      );
    }
  }
  throw new Error(
    `RunningHub ${workflowName}任务已等待 20 分钟仍未出结果（任务 ${taskId}，最后一次状态 ${lastStatus || "未知"}）。` +
      `请先用任务号到平台确认是否已生成：已生成就在平台取回，不要再重复提交（会重复扣积分）` +
      (lastQueryError ? ` 最后一次查询异常：${truncateText(lastQueryError, 160)}` : ""),
  );
}

/**
 * RunningHub AI App「更换视频人物MinimaxH3」：把原视频里的人物替换成参考图里的角色。
 *
 * 链路: 上传两张素材换公网 URL → `POST /openapi/v2/run/ai-app/{appId}`(nodeInfoList)
 *      → `POST /openapi/v2/query` 轮询 → 成片地址。
 *
 * 节点号与画幅枚举由 `@/commands/runningHubProtocol` 负责, 这里只做「上传 + 提交 + 轮询」。
 */
export async function characterSwapVideo(request: CharacterSwapVideoRequest): Promise<string> {
  if (!isCustomModel(request.model)) {
    throw new Error("角色替换仅支持自定义平台(custom:*)模型");
  }
  const workflowName = "角色替换";
  const providerId = request.model.split("/")[0] ?? "";
  const configuredBaseUrl =
    typeof request.extra_params?.provider_base_url === "string" ? request.extra_params.provider_base_url : "";
  // 与 Topaz 超分共用同一套凭证解析：provider id 只是默认值，平台改名 / Key 只配在
  // 另一个 RunningHub 条目上时也能找到可用的 Base URL + Key。
  const credentials = resolveRunningHubUpscaleCredentials(providerId, configuredBaseUrl);
  if (!credentials) {
    throw new Error("请在设置中配置 RunningHub 的 Base URL 与 API Key（角色替换由 RunningHub 应用执行）");
  }
  const characterImage = request.characterImage?.trim();
  const videoSource = request.videoSource?.trim();
  if (!characterImage) throw new Error(`${workflowName}需要角色参考图`);
  if (!videoSource) throw new Error(`${workflowName}需要待替换的原视频`);

  const { baseUrl, apiKey } = credentials;
  const headers = { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` };

  // 平台只接受公网可访问地址；本地素材必须先换 URL，否则应用侧下载不到。
  const imageUrl = await uploadRunningHubMedia(characterImage, baseUrl, headers, "角色参考图");
  const videoUrl = await uploadRunningHubMedia(videoSource, baseUrl, headers, "待替换视频");

  const nodeInfoList = buildRunningHubCharacterSwapNodeInfoList({
    imageUrl,
    videoUrl,
    prompt: request.prompt,
    duration: request.duration,
    aspectRatio: request.aspectRatio,
    megapixels: request.megapixels,
    steps: request.steps,
  });

  const submitUrl = `${baseUrl}/openapi/v2/run/ai-app/${RUNNINGHUB_CHARACTER_SWAP_APP_ID}`;
  const response = await requestProviderJson(submitUrl, {
    method: "POST",
    headers,
    body: JSON.stringify({ nodeInfoList }),
  });
  const raw = await response.text();
  if (!response.ok) {
    throw new Error(`RunningHub ${workflowName} 提交失败: ${buildHttpErrorSummary(response.status, raw, submitUrl)}`);
  }
  let payload: unknown;
  try {
    payload = raw ? JSON.parse(raw) : {};
  } catch {
    throw new Error(`RunningHub ${workflowName} 提交返回了非 JSON`);
  }
  const immediate = findRunningHubVideoUrl(payload);
  if (immediate) return immediate;
  const taskId = findRunningHubTaskId(payload);
  if (!taskId) throw new Error(`RunningHub ${workflowName} 未返回任务 ID: ${describeRunningHubSubmitFailure(payload)}`);

  // 换人比超分慢（要先跑 VAE 校正再逐帧重绘），轮询窗口放到 20 分钟；超时只提示
  // 用户去画布查结果，不重新提交 —— 任务已经建了、积分也已经预扣。
  const queryUrl = `${baseUrl}/openapi/v2/query`;
  let lastQueryError = "";
  for (let attempt = 0; attempt < 400; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 3000));
    const query = await queryRunningHubTask(queryUrl, headers, taskId);
    if (!query.ok) {
      if (query.transient) {
        lastQueryError = query.status > 0
          ? buildHttpErrorSummary(query.status, query.raw, queryUrl)
          : query.raw;
        continue;
      }
      throw new Error(`RunningHub ${workflowName} 查询失败: ${buildHttpErrorSummary(query.status, query.raw, queryUrl)}`);
    }
    let resultPayload: unknown;
    try {
      resultPayload = query.raw ? JSON.parse(query.raw) : {};
    } catch {
      continue;
    }
    const video = findRunningHubVideoUrl(resultPayload);
    if (video) return video;
    const status = getVideoTaskStatus(resultPayload);
    if (["FAILED", "FAILURE", "ERROR", "CANCELED", "CANCELLED", "REJECTED"].includes(status)) {
      const reason = getRunningHubTaskFailureReason(resultPayload);
      throw new Error(
        `RunningHub ${workflowName} 生成失败（任务 ${taskId}，状态 ${status}）: ${reason ?? describeVideoResponse(resultPayload)}`,
      );
    }
  }
  throw new Error(
    `RunningHub ${workflowName} 任务仍在生成中（任务 ${taskId}，已等待 20 分钟），请稍后在画布查看结果，不要重复提交` +
      (lastQueryError ? `。最后一次查询异常：${truncateText(lastQueryError, 160)}` : ""),
  );
}

/** 拉取工作流 JSON 的请求。 */
export interface InspectRunningHubWorkflowRequest {
  /** 完整模型 id（含 provider 前缀），只用于定位渠道与 Key。 */
  model: string;
  workflowId: string;
  extra_params?: Record<string, unknown>;
}

/**
 * 拉取一个 RunningHub 工作流的 **API 格式 JSON**。
 *
 * 用的是 `POST /api/openapi/getJsonApiFormat`（`{apiKey, workflowId}`）—— 这个接口
 * **没写进公开文档**，但它存在且正是「填个工作流 ID 就能生成参数表单」的前提：
 * 没有它，用户只能自己导出 JSON 再粘进来。
 *
 * 官方文档站里查不到任何 workflow 相关的 openapi 路径，`/openapi/v2/workflow/*`
 * 也不存在 —— 所以这里的路径与请求体照实测形状写死，别按文档推断。
 */
export async function inspectRunningHubWorkflow(
  request: InspectRunningHubWorkflowRequest,
): Promise<{ workflowJson: string }> {
  if (!isCustomModel(request.model)) {
    throw new Error("工作流解析仅支持自定义平台(custom:*)模型");
  }
  const workflowId = request.workflowId.trim();
  if (!/^\d{6,}$/.test(workflowId)) {
    throw new Error("请填写有效的工作流 ID（/workflow/<数字>）");
  }
  const providerId = request.model.split("/")[0] ?? "";
  const configuredBaseUrl =
    typeof request.extra_params?.provider_base_url === "string" ? request.extra_params.provider_base_url : "";
  const credentials = resolveRunningHubUpscaleCredentials(providerId, configuredBaseUrl);
  if (!credentials) {
    throw new Error("请在设置中配置 RunningHub 的 Base URL 与 API Key");
  }
  const { baseUrl, apiKey } = credentials;
  const headers = { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` };
  const url = `${baseUrl}/api/openapi/getJsonApiFormat`;
  const response = await requestProviderJson(url, {
    method: "POST",
    headers,
    body: JSON.stringify({ apiKey, workflowId }),
  });
  const raw = await response.text();
  if (!response.ok) {
    throw new Error(`拉取工作流失败: ${buildHttpErrorSummary(response.status, raw, url)}`);
  }
  let payload: unknown;
  try {
    payload = raw ? JSON.parse(raw) : {};
  } catch {
    throw new Error("拉取工作流失败：平台返回了非 JSON");
  }
  const record = payload && typeof payload === "object" ? (payload as Record<string, unknown>) : null;
  const code = Number(record?.code);
  if (Number.isFinite(code) && code !== 0) {
    const reason =
      typeof record?.msg === "string" ? record.msg : typeof record?.message === "string" ? record.message : describeVideoResponse(payload);
    throw new Error(`拉取工作流失败（code ${code}）: ${reason}`);
  }
  return { workflowJson: extractRunningHubWorkflowJson(payload) };
}

/**
 * RunningHub 工作流任务的提交请求。
 *
 * 与两条既有 RunningHub 通道的区别：
 *   - 标准端点 → `POST /openapi/v2/{endpoint}`，后端 `runninghub.rs` 认识；
 *   - AI 应用   → `POST /openapi/v2/run/ai-app/{webappId}`，参数按节点粒度；
 *   - **工作流** → `POST /task/openapi/create`，参数同样是节点粒度，但走的是**老网关**
 *     (`/task/openapi/*`，apiKey 放在 body 里)，查询要两步：先 status 再 outputs。
 */
export interface RunRunningHubWorkflowRequest {
  /** 完整模型 id（含 provider 前缀），如 custom:<providerId>/runninghub-workflow */
  model: string;
  /** 工作流模板 ID（就是 `/workflow/<id>` 里那串数字）。 */
  workflowId: string;
  /** 由 `buildRunningHubWorkflowNodeInfoList` 组装；带 `mediaKind` 的项会先换成公网 URL。 */
  nodeInfoList: RunningHubWorkflowNodeValue[];
  /** 期望的产物类型：一次返回多个文件时按它优先挑。 */
  outputKind?: "image" | "video" | "audio";
  extra_params?: Record<string, unknown>;
}

/** 产物扩展名判据（`fileType` 有时是 `png` 有时是 `.png`，两边都归一化成带点再比）。 */
/**
 * 读任务状态。
 *
 * 老网关的 status 接口把状态放在 **`data` 字符串**里（`{code:0, data:"SUCCESS"}`），
 * 而共用的 `getVideoTaskStatus` 只梳理对象字段，够不着这种形态 —— 所以单独实现。
 */
function readRunningHubWorkflowStatus(payload: unknown, depth = 0): string {
  if (depth > 6 || payload == null) return "";
  if (typeof payload === "string") {
    const text = payload.trim().toUpperCase();
    return /^[A-Z][A-Z_]{2,}$/.test(text) ? text : "";
  }
  if (typeof payload !== "object") return "";
  if (Array.isArray(payload)) {
    for (const item of payload) {
      const status = readRunningHubWorkflowStatus(item, depth + 1);
      if (status) return status;
    }
    return "";
  }
  const record = payload as Record<string, unknown>;
  for (const key of ["status", "state", "taskStatus", "task_status", "data", "result", "task"]) {
    const status = readRunningHubWorkflowStatus(record[key], depth + 1);
    if (status) return status;
  }
  return "";
}

/**
 * 运行一个 RunningHub 工作流，返回**第一个产物**的地址。
 *
 * 链路: 素材换公网 URL → `POST /task/openapi/create` → `POST /task/openapi/status` 轮询
 *      → `POST /task/openapi/outputs` 取文件。
 *
 * 注意老网关把 `apiKey` 放在 **body** 里（不是 Bearer），这里两者都带：文档要求 body，
 * 而统一的请求头带上 Authorization 不会让老网关拒绝。
 */
export async function runRunningHubWorkflow(request: RunRunningHubWorkflowRequest): Promise<string> {
  if (!isCustomModel(request.model)) {
    throw new Error("RunningHub 工作流仅支持自定义平台(custom:*)模型");
  }
  const workflowName = "RunningHub 工作流";
  const workflowId = request.workflowId.trim();
  if (!/^\d{6,}$/.test(workflowId)) {
    throw new Error("请填写有效的工作流 ID（就是 /workflow/<数字> 里那串数字）");
  }
  const providerId = request.model.split("/")[0] ?? "";
  const configuredBaseUrl =
    typeof request.extra_params?.provider_base_url === "string" ? request.extra_params.provider_base_url : "";
  const credentials = resolveRunningHubUpscaleCredentials(providerId, configuredBaseUrl);
  if (!credentials) {
    throw new Error("请在设置中配置 RunningHub 的 Base URL 与 API Key（工作流由 RunningHub 执行）");
  }
  const { baseUrl, apiKey } = credentials;
  const headers = { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` };

  // 素材必须换成公网地址：工作流里的 LoadImage / VHS_LoadVideo 只接受可下载的 URL，
  // 本地 asset:// 与 base64 一律读不到，而且失败发生在平台侧，报错很难看懂。
  const mediaItems = request.nodeInfoList.filter((item) => item.mediaKind);
  const resolvedMedia = new Map<string, string>();
  await Promise.all(
    mediaItems.map(async (item) => {
      const source = item.fieldValue?.trim();
      if (!source) return;
      // 已经是公网地址就别再上传一遍（同一张图重复传会多花上传时间和流量）。
      if (/^https?:\/\//i.test(source)) {
        resolvedMedia.set(item.nodeId + item.fieldName, source);
        return;
      }
      const url = await uploadRunningHubMedia(source, baseUrl, headers, `素材 ${item.fieldName}`);
      resolvedMedia.set(item.nodeId + item.fieldName, url);
    }),
  );

  const nodeInfoList = request.nodeInfoList
    .filter((item) => item.fieldValue !== "")
    .map((item) => ({
      nodeId: item.nodeId,
      fieldName: item.fieldName,
      fieldValue: resolvedMedia.get(item.nodeId + item.fieldName) ?? item.fieldValue,
    }));

  const createUrl = `${baseUrl}/task/openapi/create`;
  const response = await requestProviderJson(createUrl, {
    method: "POST",
    headers,
    body: JSON.stringify({ apiKey, workflowId, nodeInfoList }),
  });
  const raw = await response.text();
  if (!response.ok) {
    throw new Error(`${workflowName} 提交失败: ${buildHttpErrorSummary(response.status, raw, createUrl)}`);
  }
  let created: unknown;
  try {
    created = raw ? JSON.parse(raw) : {};
  } catch {
    throw new Error(`${workflowName} 提交返回了非 JSON`);
  }
  const createdRecord = created && typeof created === "object" ? (created as Record<string, unknown>) : null;
  const createdCode = Number(createdRecord?.code);
  if (Number.isFinite(createdCode) && createdCode !== 0) {
    const reason = getRunningHubTaskFailureReason(created) ?? describeRunningHubSubmitFailure(created);
    throw new Error(`${workflowName} 提交失败（code ${createdCode}）: ${reason}`);
  }
  const taskId = findRunningHubTaskId(created);
  if (!taskId) throw new Error(`${workflowName} 未返回任务 ID: ${describeRunningHubSubmitFailure(created)}`);

  const statusUrl = `${baseUrl}/task/openapi/status`;
  for (let attempt = 0; attempt < 400; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 3000));
    const statusResponse = await requestProviderJson(statusUrl, {
      method: "POST",
      headers,
      body: JSON.stringify({ apiKey, taskId }),
    });
    const statusRaw = await statusResponse.text();
    if (!statusResponse.ok) {
      throw new Error(`${workflowName} 查询失败: ${buildHttpErrorSummary(statusResponse.status, statusRaw, statusUrl)}`);
    }
    let statusPayload: unknown;
    try {
      statusPayload = statusRaw ? JSON.parse(statusRaw) : {};
    } catch {
      continue;
    }
    const status = readRunningHubWorkflowStatus(statusPayload);
    if (["FAILED", "FAILURE", "ERROR", "CANCELED", "CANCELLED", "REJECTED"].includes(status)) {
      const reason = getRunningHubTaskFailureReason(statusPayload);
      throw new Error(
        `${workflowName} 生成失败（任务 ${taskId}，状态 ${status}）: ${reason ?? describeVideoResponse(statusPayload)}`,
      );
    }
    if (status !== "SUCCESS" && status !== "SUCCEEDED" && status !== "COMPLETED") continue;

    const outputsUrl = `${baseUrl}/task/openapi/outputs`;
    const outputsResponse = await requestProviderJson(outputsUrl, {
      method: "POST",
      headers,
      body: JSON.stringify({ apiKey, taskId }),
    });
    const outputsRaw = await outputsResponse.text();
    if (!outputsResponse.ok) {
      throw new Error(
        `${workflowName} 取回产物失败: ${buildHttpErrorSummary(outputsResponse.status, outputsRaw, outputsUrl)}`,
      );
    }
    let outputsPayload: unknown;
    try {
      outputsPayload = outputsRaw ? JSON.parse(outputsRaw) : {};
    } catch {
      throw new Error(`${workflowName} 产物返回了非 JSON`);
    }
    const files = collectRunningHubOutputFiles(outputsPayload);
    const output = pickRunningHubOutputFile(files, request.outputKind);
    if (output) return output;
    throw new Error(`${workflowName} 任务成功但没有拿到文件地址: ${describeVideoResponse(outputsPayload)}`);
  }
  throw new Error(
    `${workflowName} 任务仍在生成中（任务 ${taskId}，已等待 20 分钟），请稍后在画布查看结果，不要重复提交`,
  );
}

async function generateRunningHubIndexTts25(request: GenerateAudioRequest, baseUrl: string, headers: Record<string, string>): Promise<string> {
  const reference = request.reference_audio?.trim();
  const indexTtsMode = request.extra_params?.index_tts_mode === "polyphone" ? "polyphone" : "emotion-reference";
  const isPolyphone = indexTtsMode === "polyphone";
  const workflowName = isPolyphone ? "IndexTTS2.5 多音字语音克隆" : "IndexTTS2.5 情感参考克隆";
  const secondSource = typeof request.extra_params?.index_tts_second_audio === "string" ? request.extra_params.index_tts_second_audio : "";
  const pronunciation = typeof request.extra_params?.index_tts_pronunciation === "string"
    ? request.extra_params.index_tts_pronunciation.trim()
    : "";
  if (!reference) throw new Error(`${workflowName} 需要声线参考样音`);
  if (!isPolyphone && !secondSource) throw new Error("IndexTTS2.5 的情感参考模式需要第二段情感样音");
  if (!request.prompt.trim()) throw new Error(`${workflowName} 请输入要合成的文本`);
  const refUrl = await uploadRunningHubAudio(reference, baseUrl, headers);
  const secondUrl = !isPolyphone ? await uploadRunningHubAudio(secondSource, baseUrl, headers) : "";
  const suppliedLanguage = typeof request.extra_params?.index_tts_language === "string"
    ? request.extra_params.index_tts_language.trim().toUpperCase()
    : "";
  const language = ["ZH", "EN", "JA", "ES", "AR"].includes(suppliedLanguage) ? suppliedLanguage : "ZH";
  const nodeInfoList = isPolyphone
    ? [
        { nodeId: "6", fieldName: "prompt", fieldValue: request.prompt.trim() },
        ...(pronunciation ? [{ nodeId: "13", fieldName: "prompt", fieldValue: pronunciation }] : []),
        { nodeId: "2", fieldName: "audio", fieldValue: refUrl },
        { nodeId: "16", fieldName: "language", fieldValue: language },
      ]
    : [
        { nodeId: "2", fieldName: "audio", fieldValue: refUrl },
        { nodeId: "3", fieldName: "audio", fieldValue: secondUrl },
        { nodeId: "5", fieldName: "language", fieldValue: language },
        { nodeId: "9", fieldName: "prompt", fieldValue: request.prompt.trim() },
      ];
  const appId = isPolyphone ? RH_INDEXTTS25_POLYPHONE_APP_ID : RH_INDEXTTS25_APP_ID;
  const submitUrl = `${baseUrl}/openapi/v2/run/ai-app/${appId}`;
  const response = await requestProviderJson(submitUrl, { method: "POST", headers, body: JSON.stringify({ nodeInfoList }) });
  const raw = await response.text();
  if (!response.ok) throw new Error(`RunningHub ${workflowName} 提交失败: ${buildHttpErrorSummary(response.status, raw, submitUrl)}`);
  let payload: unknown; try { payload = raw ? JSON.parse(raw) : {}; } catch { throw new Error("RunningHub 任务提交返回了非 JSON"); }
  const immediate = findRunningHubAudioUrl(payload); if (immediate) return await persistAudioSource(immediate, "mp3");
  const taskId = findRunningHubTaskId(payload); if (!taskId) throw new Error(`RunningHub 未返回任务 ID: ${describeRunningHubSubmitFailure(payload)}`);
  const queryUrl = `${baseUrl}/openapi/v2/query`;
  let lastQueryError = "";
  for (let attempt = 0; attempt < 240; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 2500));
    const query = await queryRunningHubTask(queryUrl, headers, taskId);
    if (!query.ok) {
      if (query.transient) {
        lastQueryError = query.status > 0
          ? buildHttpErrorSummary(query.status, query.raw, queryUrl)
          : query.raw;
        continue;
      }
      throw new Error(`RunningHub ${workflowName} 查询失败: ${buildHttpErrorSummary(query.status, query.raw, queryUrl)}`);
    }
    let resultPayload: unknown; try { resultPayload = query.raw ? JSON.parse(query.raw) : {}; } catch { continue; }
    const audio = findRunningHubAudioUrl(resultPayload); if (audio) return await persistAudioSource(audio, "mp3");
    const status = getVideoTaskStatus(resultPayload);
    if (["FAILED", "FAILURE", "ERROR", "CANCELED", "CANCELLED", "REJECTED"].includes(status)) {
      const reason = getRunningHubTaskFailureReason(resultPayload);
      throw new Error(
        `RunningHub ${workflowName} 生成失败（任务 ${taskId}，状态 ${status}）: ${reason ?? describeVideoResponse(resultPayload)}`,
      );
    }
  }
  throw new Error(
    `RunningHub ${workflowName} 任务超时，请稍后重试${lastQueryError ? `（最后一次查询异常：${truncateText(lastQueryError, 160)}）` : ""}`,
  );
}

/** 按音频类型组装请求体(字段名照抄官方模型页示例)。 */
async function buildAudioBody(
  request: GenerateAudioRequest,
  apiModel: string,
  kind: GenerateAudioKind,
): Promise<string> {
  const format = request.format?.trim().toLowerCase() || ZZDH_DEFAULT_AUDIO_FORMAT;
  const body: Record<string, unknown> = { model: apiModel, input: request.prompt };
  if (kind === "speech") {
    body.voice = request.voice?.trim() || ZZDH_BASE_DEFAULT_VOICE;
    body.format = format;
    const referenceAudio = request.reference_audio?.trim();
    if (referenceAudio) {
      const asset = await resolveReferenceAssetSource(referenceAudio, "声音克隆参考样音");
      const source = asset.kind === "url" ? asset.url : `data:${asset.mimeType};base64,${asset.base64}`;
      // 不同 OpenAI 兼容网关的字段名称尚未统一，因此同时发送两种常见写法。
      // 不支持克隆的模型会忽略它们；支持的模型可直接消费 data URL 或公网 URL。
      body.reference_audio = source;
      body.reference_audio_url = source;
    }
    const emotion = request.emotion?.trim();
    if (emotion) body.emotion = emotion;
    if (Number.isFinite(request.emotion_intensity)) {
      body.emotion_intensity = Math.max(0, Math.min(100, Math.round(request.emotion_intensity!)));
    }
    // 自然语言风格指令(GM 系列 / GT-4o Mini TTS 独有): 「以温柔耳语朗读」「快速兴奋」
    // 这类描述走 `instructions`, 与 emotion 枚举是两条不同的通路 ——
    // 平台的 param_schema 里 instructions 是 free-form string, 不是枚举。
    const instructions = request.instructions?.trim();
    if (instructions) body.instructions = instructions;
    // 语速: 平台声明 0.25-4.0 小数, vendor 实际接受 float、由 gateway 字符串透传,
    // 所以这里不做 Number() 转换, 原样发。
    const speed = request.speed?.trim();
    if (speed) body.speed = speed;
  } else if (kind === "sound-effects") {
    body.metadata = {
      ...(request.duration_seconds ? { duration_seconds: Math.max(1, Math.round(request.duration_seconds)) } : {}),
      loop: false,
    };
  } else {
    body.metadata = {
      ...(request.lyrics?.trim() ? { lyrics_text: request.lyrics.trim() } : {}),
      ...(request.music_length_ms ? { music_length_ms: Math.max(1000, Math.round(request.music_length_ms)) } : {}),
    };
  }
  return JSON.stringify(body);
}

/**
 * 字子动画音频链路(官方文档「服务类 API」+ 各模型页):
 *   - 语音合成 POST /v1/audio/speech         字段 model / input / voice / format
 *   - 音效     POST /v1/audio/sound-effects  字段 model / input / metadata{duration_seconds, loop}
 *   - 音乐     POST /v1/audio/music          字段 model / input / metadata{lyrics_text, music_length_ms}
 * 三个端点都返回音频文件字节, 落盘后交给画布节点播放。
 */
async function generateZzdhAudio(
  request: GenerateAudioRequest,
  baseUrl: string,
  apiModel: string,
  headers: Record<string, string>,
): Promise<string> {
  const kind = request.audio_kind ?? resolveZzdhAudioKind(apiModel) ?? "speech";
  const submitUrl = `${baseUrl}${resolveZzdhAudioPath(kind)}`;
  const response = await requestProviderBinary(submitUrl, {
    method: "POST",
    headers,
    body: await buildAudioBody(request, apiModel, kind),
  });
  const raw = await response.text();
  if (!response.ok) {
    throw new Error(`字子动画音频请求失败: ${buildHttpErrorSummary(response.status, raw, submitUrl)}`);
  }
  const jsonSource = extractAudioSourceFromJson(raw);
  if (jsonSource) return jsonSource;
  if (!response.bytes.length) {
    throw new Error(`字子动画音频响应为空 (${submitUrl})`);
  }
  const format = request.format?.trim().toLowerCase() || ZZDH_DEFAULT_AUDIO_FORMAT;
  return await persistAudioBytes(response.bytes, format);
}

/** 其它平台的兜底链路: OpenAI 兼容 /v1/audio/speech。 */
async function generateOpenAiCompatAudio(
  request: GenerateAudioRequest,
  baseUrl: string,
  apiModel: string,
  headers: Record<string, string>,
): Promise<string> {
  const submitUrl = resolveProviderEndpoint(baseUrl, request.extra_params?.audio_submit_path, "/v1/audio/speech");
  const body = JSON.parse(await buildAudioBody(request, apiModel, request.audio_kind ?? "speech")) as Record<
    string,
    unknown
  >;
  const response = await requestProviderBinary(submitUrl, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
  const raw = await response.text();
  if (!response.ok) {
    throw new Error(`音频生成请求失败: ${buildHttpErrorSummary(response.status, raw, submitUrl)}`);
  }
  const jsonSource = extractAudioSourceFromJson(raw);
  if (jsonSource) return jsonSource;
  if (!response.bytes.length) {
    throw new Error(`音频生成响应为空 (${submitUrl})`);
  }
  return await persistAudioBytes(response.bytes, request.format?.trim() || ZZDH_DEFAULT_AUDIO_FORMAT);
}

/** 音频链路共用的凭证与地址解析(合成与建音色都要用)。 */
function resolveAudioCallContext(request: { model: string; extra_params?: Record<string, unknown> }): {
  baseUrl: string;
  apiModel: string;
  headers: Record<string, string>;
} {
  if (!isCustomModel(request.model)) {
    throw new Error("音频生成仅支持自定义平台(custom:*)模型");
  }
  const providerId = request.model.split("/")[0] ?? "";
  const apiModel = request.model.split("/").slice(1).join("/").trim();
  const configuredBaseUrl =
    typeof request.extra_params?.provider_base_url === "string" ? request.extra_params.provider_base_url : "";
  const baseUrl = normalizeVideoProviderBaseUrl(configuredBaseUrl);
  const apiKey = (useSettingsStore.getState().apiKeys[providerId] ?? "").trim();
  if (!baseUrl || !apiKey || !apiModel) {
    throw new Error("请在设置中配置音频模型对应的 Base URL、API Key 和模型名称");
  }
  return {
    baseUrl,
    apiModel,
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
  };
}

/**
 * MiniMax 海螺 speech-2.8 配音合成。
 *
 * 事实(见 docs/api_docs/ZhiniaoAI_MiniMax_Voice_Chain.md):
 *   - 端点就是 `/v1/audio/speech`, 与 TTS 同一个; 同步返回**音频二进制**。
 *   - 必填 `voice` —— 只吃 voice_id(预设 id 或音色库里克隆/设计出来的 ID)。
 *   - 🚨 **没有任何参考样音字段**。所以这条链路**绝不**带 `reference_audio`:
 *     带了平台也会静默忽略, 用户看到的是「克隆了但声音没变」。
 *     要换声音必须先在「音色克隆 / 音色设计」页把音色建出来。
 */
async function generateMmxSpeech(
  request: GenerateAudioRequest,
  baseUrl: string,
  headers: Record<string, string>,
): Promise<string> {
  const text = request.prompt ?? "";
  if (!text.trim()) {
    throw new Error("请输入要朗读的文本");
  }
  if (text.length > MMX_SPEECH_MAX_TEXT_CHARS) {
    throw new Error(`文本超出上限: 该模型最多 ${MMX_SPEECH_MAX_TEXT_CHARS} 个字符, 当前 ${text.length}`);
  }
  const voice = request.voice?.trim() ?? "";
  if (!voice) {
    throw new Error("请先选择音色 —— 海螺 speech-2.8 只接受音色 ID, 可先在「音色克隆 / 音色设计」页创建");
  }
  const format = request.format?.trim().toLowerCase() || "mp3";
  const body = buildMmxSpeechBody({
    text,
    voice,
    version: request.mmx_params?.version,
    tier: request.mmx_params?.tier,
    speed: request.mmx_params?.speed,
    pitch: request.mmx_params?.pitch,
    emotion: request.mmx_params?.emotion,
    soundEffects: request.mmx_params?.soundEffects,
    format,
  });
  const submitUrl = `${baseUrl}${MMX_AUDIO_SPEECH_PATH}`;
  const response = await requestProviderBinary(submitUrl, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
  const raw = await response.text();
  if (!response.ok) {
    const platformMessage = extractMmxErrorMessage(raw);
    throw new Error(
      `海螺 speech-2.8 配音失败: ${platformMessage ?? buildHttpErrorSummary(response.status, raw, submitUrl)}`,
    );
  }
  // 正常是二进制音频; 但网关也可能回 JSON(URL / data URL), 两种都要接住。
  const jsonSource = extractAudioSourceFromJson(raw);
  if (jsonSource) return await persistAudioSource(jsonSource, format);
  if (!response.bytes.length) {
    throw new Error(`海螺 speech-2.8 响应为空 (${submitUrl})`);
  }
  return await persistAudioBytes(response.bytes, format);
}

/**
 * MiniMax 音色资产创建 —— 「音色克隆」与「音色设计」共用入口。
 *
 * 两条链路都是**按次一次性计费**(voice-clone ⚡2.20 / voice-design ⚡2.1944), 都打
 * 同一个 `/v1/audio/speech`, 靠 `model` 分流。差别:
 *   - `voice-clone`:  样音 → 音色。**不返回试听**(官方原文「当前克隆动作不产出试听」),
 *                     要听到声音得再发一次 speech-2.8。
 *   - `voice-design`: 描述词 + 试听文本 → 音色 + **试听音频**。
 *
 * `voice_id` 由调用方自带, 且平台按它幂等 —— 所以调用方必须**先落库再发请求**,
 * 这样重试沿用同一个 id, 不会被二次收费。
 */
export async function generateAudioAsset(request: GenerateAudioAssetRequest): Promise<GenerateAudioAssetResult> {
  const { baseUrl, apiModel, headers } = resolveAudioCallContext(request);
  const operation = resolveMmxVoiceOperation(apiModel);
  const voiceId = request.voiceId.trim();
  if (!isValidMmxVoiceId(voiceId)) {
    // 字母开头、≥8 字符、只含字母数字 —— 取 voice-clone 与 voice-design 要求的交集。
    throw new Error(`音色 ID 不合法: 需以字母开头、至少 8 位、只含字母和数字 (当前 "${voiceId}")`);
  }

  let body: Record<string, unknown>;
  let label: string;
  if (operation === "voice-clone") {
    label = "海螺音色克隆";
    const sample = request.sampleAudio?.trim();
    if (!sample) {
      throw new Error("请先选择一段人声样本 —— 音色克隆需要 10-300 秒的 MP3 / M4A / WAV");
    }
    // 平台允许 `sample_url` 传「我方存储 URL 或 data:」, 所以本地样音直接转 data URL 提交,
    // 不需要额外的上传端点。委托给统一的参考素材解析器, 它已覆盖 file: / asset: / 绝对路径。
    const asset = await resolveReferenceAssetSource(sample, "音色克隆参考样音");
    const sampleUrl = asset.kind === "url" ? asset.url : `data:${asset.mimeType};base64,${asset.base64}`;
    body = buildMmxVoiceCloneBody({ voiceId, sampleUrl });
  } else if (operation === "voice-design") {
    label = "海螺音色设计";
    const description = request.prompt?.trim();
    if (!description) {
      throw new Error("请输入音色描述词 —— 例如「低沉富有磁性的悬疑播音员」");
    }
    const previewText = request.previewText?.trim();
    if (!previewText) {
      throw new Error("请输入试听文本 —— 返回的试听音频就是这句话用新音色念出来");
    }
    body = buildMmxVoiceDesignBody({ voiceId, prompt: description, previewText });
  } else {
    throw new Error(`模型 ${apiModel} 不是音色创建模型: 需要 ${MMX_VOICE_CLONE_MODEL} 或 ${MMX_VOICE_DESIGN_MODEL}`);
  }

  const submitUrl = `${baseUrl}${MMX_AUDIO_SPEECH_PATH}`;
  const response = await requestProviderBinary(submitUrl, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
  const raw = await response.text();
  if (!response.ok) {
    const platformMessage = extractMmxErrorMessage(raw);
    throw new Error(`${label}失败: ${platformMessage ?? buildHttpErrorSummary(response.status, raw, submitUrl)}`);
  }

  const format = request.format?.trim().toLowerCase() || "mp3";
  let payload: unknown = null;
  const trimmed = raw.trim();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      payload = JSON.parse(trimmed);
    } catch {
      payload = null;
    }
  }

  // 平台回填的 voice_id 优先; 取不到就沿用调用方自带的那一个(它本来就是正主)。
  const confirmedVoiceId = (payload ? extractMmxVoiceId(payload) : null) ?? voiceId;

  let previewAudio: string | undefined;
  const jsonAudio = payload ? extractMmxAudioSource(payload) : null;
  if (jsonAudio) {
    previewAudio = await persistAudioSource(jsonAudio, format);
  } else if (!payload && response.bytes.length) {
    // 极少数情况下建音色接口也可能直接吐音频字节。
    previewAudio = await persistAudioBytes(response.bytes, format);
  }

  return { voiceId: confirmedVoiceId, previewAudio };
}

// ---------------------------------------------------------------------------
// 知鸟AI · Suno 音乐链路（`music` 模型）
// ---------------------------------------------------------------------------

/** 出歌中位 60–120 秒，p90 更长；20 分钟是「明显卡死」的兜底，不是预期耗时。 */
const SUNO_TASK_TIMEOUT_MS = 20 * 60 * 1000;

/**
 * 生成结果路径 → 该结果在平台上的 clip 标识。
 *
 * 为什么需要这层映射：后处理操作（续写/翻唱/分离/拼接）的 `clip_id` 就来自上次结果的
 * `source_id`，但 `generateAudio` 的契约是「返回媒体路径」，带不出第二个值。
 * 不改契约的前提下，用这个内存表把两者关联起来，节点在拿到路径后回查一次，
 * 把 clip 写到**输出媒体节点**上，下游音乐节点就能从上游连线里选到它。
 *
 * 已知取舍：只存在内存里，应用重启后历史结果查不到 clip（与即梦 CLI 的 job map 同）。
 */
const sunoClipIdByResultPath = new Map<string, string>();

/** 查询某个生成结果对应的 Suno clip 标识（没有就返回 null）。 */
export function resolveSunoClipIdForSource(sourcePath: string): string | null {
  return sunoClipIdByResultPath.get(sourcePath.trim()) ?? null;
}

/** 把节点数据里的零散字段收拢成协议模块要的形状。 */
function collectSunoInput(request: GenerateAudioRequest): SunoMusicBodyInput {
  return {
    operation: normalizeSunoOperation(request.suno_operation),
    prompt: request.prompt,
    version: request.suno_version,
    mode: request.suno_mode,
    style: request.suno_style,
    lyrics: request.lyrics,
    title: request.suno_title,
    vocalGender: request.suno_vocal_gender,
    negativeTags: request.suno_negative_tags,
    clipId: request.suno_clip_id,
    continueClipId: request.suno_continue_clip_id,
    continueAt: request.suno_continue_at,
    coverClipId: request.suno_cover_clip_id,
    coverAudioUrl: request.suno_cover_audio_url,
    sampleRate: request.suno_sample_rate,
    bitrate: request.suno_bitrate,
    durationSeconds: request.suno_duration ?? null,
    personaId: request.suno_persona_id,
    personaName: request.suno_persona_name,
    // 三种「源音频」字段在节点上共用 `suno_cover_audio_url` 一个槽位：
    // 具体落成平台哪个键，由 `SUNO_OPERATION_SPECS.audioUrlSource` 决定。
    sourceAudioUrl: request.suno_cover_audio_url,
    audioUrls: request.suno_cover_audio_url,
    startS: request.suno_start_s,
    endS: request.suno_end_s,
    infillLyrics: request.suno_infill_lyrics,
    secondClipId: request.suno_second_clip_id,
  };
}

/**
 * 提交任务 → 轮询到终态 → 用 `extract` 从负载里取出想要的东西。
 *
 * 抽成泛型是因为音乐链路有两个产出类型：媒体文件（音频/视频）与歌词**文本**，
 * 但提交与轮询两部分完全一样。
 *
 * 轮询状态判定按文档：`state` 取 `success|failed`，`status` 取 `completed|failed`，
 * **不能只判 `is_final`** —— 成功和失败都满足它。
 */
async function submitAndPollSunoTask<T>(
  baseUrl: string,
  headers: Record<string, string>,
  body: SunoInvokeBody,
  label: string,
  extract: (payload: unknown) => T | null,
): Promise<T> {
  // 统一入口（音频模态固定异步）：立刻返回 task_id，随后自己轮询。
  const submitUrl = `${baseUrl}${SUNO_INVOKE_PATH}`;
  const response = await requestProviderJson(submitUrl, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
  const rawResponse = await response.text();
  let payload: unknown;
  try {
    payload = rawResponse ? JSON.parse(rawResponse) : {};
  } catch {
    throw new Error(`${label}失败: 平台返回了非 JSON 响应 (${submitUrl})`);
  }
  if (!response.ok) {
    throw new Error(`${label}失败: ${buildHttpErrorSummary(response.status, rawResponse, submitUrl)}`);
  }

  // 少数渠道会同步直接给结果；有结果且没有任务 ID 时无需再轮询。
  const immediate = extract(payload);
  const taskId = extractSunoTaskId(payload);
  if (immediate !== null && !taskId) return immediate;
  if (!taskId) {
    throw new Error(`${label}响应中未找到任务 ID: ${describeSunoResponse(payload)}`);
  }

  const taskUrl = `${baseUrl}${resolveSunoTaskPath(taskId)}`;
  const deadline = Date.now() + SUNO_TASK_TIMEOUT_MS;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, SUNO_POLL_INTERVAL_MS));
    const taskResponse = await requestProviderJson(taskUrl, { headers });
    const taskRawResponse = await taskResponse.text();
    let taskPayload: unknown;
    try {
      taskPayload = taskRawResponse ? JSON.parse(taskRawResponse) : {};
    } catch {
      throw new Error(`${label}查询失败: 平台返回了非 JSON 响应 (${taskUrl})`);
    }
    if (!taskResponse.ok) {
      throw new Error(`${label}查询失败: ${buildHttpErrorSummary(taskResponse.status, taskRawResponse, taskUrl)}`);
    }
    const result = extract(taskPayload);
    if (result !== null) return result;
    const status = readSunoTaskStatus(taskPayload);
    if (isSunoFailureState(status)) {
      const reason = extractSunoErrorMessage(taskPayload);
      throw new Error(`${label}失败${reason ? `: ${reason}` : ` (${status})`} — ${describeSunoResponse(taskPayload)}`);
    }
  }
  throw new Error(`${label}超时: 已等待 ${Math.round(SUNO_TASK_TIMEOUT_MS / 60000)} 分钟仍未完成`);
}

/**
 * 把平台返回的 CDN 直链落成可长期播放的本地文件。
 *
 * 知鸟的结果是 CDN URL（文档原文「完成后通过 GET /v1/tasks/{task_id} 获取
 * ZN 知鸟AI CDN URL」），这类链接会过期。下载用**裸请求**（不带平台 Authorization）——
 * CDN 是公开直链，带上平台密钥反而可能被拒。
 *
 * 下载失败不视为任务失败：退回原 URL，节点仍能播放（只是不持久）。
 */
async function downloadSunoMedia(url: string, wantsVideo: boolean): Promise<string> {
  if (/^data:/i.test(url) || !/^https?:/i.test(url)) return url;
  try {
    const response = await requestProviderBinary(url, {});
    if (response.ok && response.bytes.length > 0) {
      return wantsVideo
        ? await persistImageBinary(response.bytes, "mp4")
        : await persistAudioBytes(response.bytes, "mp3");
    }
  } catch {
    // 落盘失败就退回直链。
  }
  return url;
}

/**
 * 提交前确认「源确实会被发出去」—— 走平台的免费 dry-run（¥0，不打厂商、不计费）。
 *
 * 为什么非做不可：平台把 `params` 映射成各渠道的 wire body 时，**未实现的字段会被
 * 静默丢弃**，不是报错。2026-11-18 实测 `upload_cover` 在 `music@APM:default` 与
 * `music@MXH:default` 上发出去的 body 里完全没有 `cover_audio_url`（前者退化成
 * `{custom:true, instrumental:…}`，后者退化成 `{make_instrumental:…}`）——
 * 也就是扣一次费、出一首全新的歌，用户会以为「翻唱失败」。
 *
 * 拿不到 dry-run 结果时**也拦**：这是付费操作，没有证据就不替平台担保。
 */
async function assertSunoSourceReachesUpstream(
  baseUrl: string,
  headers: Record<string, string>,
  body: SunoInvokeBody,
  sourceUrl: string,
): Promise<void> {
  const dryRunUrl = `${baseUrl}${SUNO_DRY_RUN_PATH}`;
  let payload: unknown;
  try {
    const response = await requestProviderJson(dryRunUrl, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
    });
    const raw = await response.text();
    if (!response.ok) {
      throw new Error(buildHttpErrorSummary(response.status, raw, dryRunUrl));
    }
    payload = raw ? JSON.parse(raw) : {};
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(
      `Suno 上传翻唱未提交: 提交前的免费校验(dry-run)失败, 无法确认平台会不会丢源音频 — ${reason} (${dryRunUrl})`,
    );
  }
  const verdict = sunoDryRunSourceVerdict(payload, sourceUrl);
  if (verdict === "carried") return;
  if (verdict === "unknown") {
    // 平台从 2026-12 起把 dry-run 的请求体打码（upstream_field_N / 占位 URL），
    // 预览里再也看不到源音频，还附了一句「不要用 dry-run 判断参考素材是否生效」。
    // 这种情况没有证据说明平台会丢源，不能拦 —— 拦了等于把上传翻唱整个禁掉。
    console.warn("[suno] dry-run 预览已打码, 无法校验源音频是否透传, 继续提交");
    return;
  }
  throw new Error(
    "Suno 上传翻唱暂不可用: 平台当前的音乐渠道没有把上传的音频透传给上游 " +
      "(免费 dry-run 显示发出去的请求里不含源音频), 提交只会扣费并生成一首全新的歌。本次未提交、未扣费。" +
      " 可在平台「模型详情 → 反馈」提出, 或先用「生成」/「翻唱(源 clip)」。",
  );
}

/**
 * Suno 媒体产出（`generate` / `extend` / `cover` / `upload_cover` / `stems` /
 * `stems_all` / `mp4` / `concat`）。
 *
 * `operation=lyrics` **不走这里** —— 它产出歌词文本，见 `generateSunoLyrics`。
 *
 * 分离类操作（`stems` / `stems_all`）平台会返回多条音轨，当前只落**第一条**
 * （`extractSunoFileUrls` 会给字段路径含 `vocal` 的加分，所以拿到的通常是人声轨）。
 */
async function generateSunoMusic(
  request: GenerateAudioRequest,
  baseUrl: string,
  apiModel: string,
  headers: Record<string, string>,
): Promise<string[]> {
  const input = collectSunoInput(request);
  if (input.operation === "lyrics") {
    throw new Error("Suno 的 lyrics 操作产出歌词文本而非音频, 请调用 generateSunoLyrics");
  }
  const spec = SUNO_OPERATION_SPECS[input.operation];

  /**
   * 源音频必须先换成「公网可直接下载」的地址（画布上它多半是本地 mp3：
   * 绝对路径 / `asset://` / data URL）。上传不计费且幂等，放在校验之前做没有副作用；
   * 本地文件读不出来时给的是可定位的报错，而不是一次「钱扣了、返回 400」。
   */
  const rawSourceAudio = (input.sourceAudioUrl ?? input.coverAudioUrl ?? "").trim();
  const wantsSourceAudio = spec.audioUrlSource !== null;
  /** 平台只认 clip、而用户只给了上传音频时的兜底（见下面的 import）。 */
  const wantsClipFromAudio = spec.clipSource === "clip_id" && !input.clipId?.trim() && Boolean(rawSourceAudio);
  if (rawSourceAudio && (wantsSourceAudio || wantsClipFromAudio)) {
    let publicUrl: string;
    try {
      publicUrl = await uploadZhiniaoReferenceAsset(rawSourceAudio, baseUrl, headers, 0);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error(`Suno 上传源音频失败: ${reason}`);
    }
    // 三个字段共用同一个槽位，一起指过去，后续按操作取用。
    input.coverAudioUrl = publicUrl;
    input.sourceAudioUrl = publicUrl;
    input.audioUrls = publicUrl;
  }

  /**
   * 有些操作（加人声 / 加伴奏 / 截一段扩写）平台只认 `clip_id`，而用户手里可能只有
   * 一段自己上传的音频。这时先用 `operation=import` 把它换成平台内的 clip 引用，
   * 再拿这个 clip 去跑真正的操作 —— 否则只能报「缺源 clip」，用户无从下手。
   */
  if (spec.clipSource === "clip_id" && !input.clipId?.trim() && input.sourceAudioUrl?.trim()) {
    input.clipId = await importSunoSourceAudio(input.sourceAudioUrl.trim(), baseUrl, apiModel, headers);
  }

  const invalid = validateSunoMusicInput(input);
  if (invalid) {
    // 平台的鉴权在参数校验之前（无 key 一律 401），客户端不挡就会白扣一次费。
    throw new Error(`Suno 参数不完整: ${describeSunoValidation(invalid)}`);
  }

  const body = buildSunoInvokeBody(apiModel, input);

  // 源音频现在一定是公网直链，但**平台未必会把它发给上游** —— 渠道映射可能整段丢弃
  // 这个字段（2026-11-18 实测 APM / MXH 两条渠道都会）。那种情况提交就是白扣一次费
  // 换回一首全新的歌，所以提交前用免费 dry-run 验一次「发出去的请求里到底有没有它」。
  if (spec.audioUrlSource === "cover_audio_url" && input.coverAudioUrl?.trim()) {
    await assertSunoSourceReachesUpstream(baseUrl, headers, body, input.coverAudioUrl.trim());
  }

  const wantsVideo = spec.output === "video";
  /**
   * 顺手记下结果自带的 clip —— 供后续续写/翻唱/分离/出片/混搭当源。
   *
   * `generate` 一次出**两首**，两首的 `source_id` 不同，所以这里按 URL 逐条配对
   * （`extractSunoTrackPairs`），不能再只捞第一个。
   */
  let trackPairs: Array<{ url: string; clipId: string }> = [];
  let fallbackClipId: string | null = null;
  const files = await submitAndPollSunoTask(baseUrl, headers, body, "Suno 音乐生成", (payload) => {
    const urls = extractSunoFileUrls(payload, { wantsVideo });
    if (urls.length === 0) return null;
    if (trackPairs.length === 0) trackPairs = extractSunoTrackPairs(payload);
    fallbackClipId = fallbackClipId ?? extractSunoClipId(payload);
    return urls;
  });

  if (files.length === 0) throw new Error("Suno 音乐生成失败: 任务已完成但没有产出文件");
  const clipIdFor = (url: string): string | null => {
    const hit = trackPairs.find((pair) => pair.url === url);
    if (hit) return hit.clipId;
    // 配对不上（回执形状变了）时退回「整条任务一个 clip」—— 至少第一首是对的。
    return fallbackClipId;
  };
  const persistedPaths: string[] = [];
  for (const file of files) {
    const persisted = await downloadSunoMedia(file, wantsVideo);
    const clip = clipIdFor(file);
    if (clip) sunoClipIdByResultPath.set(persisted.trim(), clip);
    persistedPaths.push(persisted);
  }
  return persistedPaths;
}

/**
 * `operation=lyrics` —— 按主题生成歌词**文本**（产出不是音频）。
 *
 * UI 侧把它挂在歌词框旁边的「AI 写词」按钮上，拿到文本后直接填进歌词框，
 * 而不是走节点的生成流程（那是给媒体产出用的）。
 */
export async function generateSunoLyrics(request: GenerateAudioRequest): Promise<string> {
  const { baseUrl, apiModel, headers } = resolveAudioCallContext(request);
  const input = collectSunoInput(request);
  input.operation = "lyrics";
  const invalid = validateSunoMusicInput(input);
  if (invalid) throw new Error(`Suno 参数不完整: ${describeSunoValidation(invalid)}`);
  const body = buildSunoInvokeBody(apiModel, input);
  return await submitAndPollSunoTask(baseUrl, headers, body, "Suno AI 写词", (payload) =>
    extractSunoLyricsText(payload),
  );
}

/**
 * `operation=import` —— 把一段音频换成平台内的 clip 引用。
 *
 * 平台对「加人声 / 加伴奏 / 截一段扩写」只认 `clip_id`，不认直接传音频；
 * 用户上传的素材必须先走这一跳。产出是**文本**（clip 引用在 `texts[0]`），
 * 所以和写词一样走文本产出那条路。
 *
 * 这一步同样要计费（按提交次数），所以调用方只在真的缺 clip 时才进来。
 */
async function importSunoSourceAudio(
  sourceAudio: string,
  baseUrl: string,
  apiModel: string,
  headers: Record<string, string>,
): Promise<string> {
  // 传进来的已经是公网直链（外层刚上传过），不再重复换。
  const body = buildSunoInvokeBody(apiModel, {
    operation: "import",
    prompt: "",
    sourceAudioUrl: sourceAudio,
  });
  const ref = await submitAndPollSunoTask(baseUrl, headers, body, "Suno 导入音频", (payload) =>
    extractSunoTextRef(payload),
  );
  if (!ref) {
    throw new Error("Suno 导入音频失败: 任务已完成但没有返回 clip 引用");
  }
  return ref;
}

/**
 * `operation=persona` —— 把一条已生成的曲子的**人声**存成可复用的歌手音色。
 *
 * 产出是 **persona_id 文本**（平台放在 `texts[0]`），所以和 `generateSunoLyrics`
 * 一样走「文本产出」这条路，而不是 `generateSunoMusic` 的媒体落地流程。
 *
 * 这一步同样按提交次数计费，因此名字长度、clips 是否齐全都先由
 * `validateSunoMusicInput` 在客户端挡住。
 */
export async function generateSunoPersona(request: GenerateAudioRequest): Promise<string> {
  const { baseUrl, apiModel, headers } = resolveAudioCallContext(request);
  const input = collectSunoInput(request);
  input.operation = "persona";
  const invalid = validateSunoMusicInput(input);
  if (invalid) throw new Error(`Suno 参数不完整: ${describeSunoValidation(invalid)}`);
  const body = buildSunoInvokeBody(apiModel, input);
  const personaId = await submitAndPollSunoTask(baseUrl, headers, body, "Suno 存为歌手音色", (payload) =>
    extractSunoPersonaId(payload),
  );
  if (!personaId) {
    throw new Error("Suno 存为歌手音色失败: 任务已完成但没有返回 persona_id");
  }
  return personaId;
}

/**
 * 音频生成入口。
 *
 * 分流顺序要紧: **MiniMax 三件套必须最先判** —— 它们的 audioKind 也是 `speech`,
 * 落到后面的分支就会被当普通 TTS 处理(这正是 `voice-design` 历史上被送成
 * `input=文本` 的原因)。建音色的两个能力不走这里, 由 `generateAudioAsset` 承担。
 *
 * 字子动画排在 Suno 之前: 它的 `music-2.6` 走 `/v1/audio/music` +
 * `metadata{lyrics_text, music_length_ms}`, 与 Suno 的扁平字段**是两套协议**,
 * 靠 `audio_transport` 标记区分（`isSunoMusicModel` 只认裸 `music`, 不会误判）。
 */
/**
 * 音频生成入口 —— 统一返回**一组**文件路径。
 *
 * 只有 Suno 的 `generate` 会一次出两首（平台行为），其余链路都只有一条；
 * 用数组是为了让「一次生成 → 多个结果节点」这条链路不用再靠旁路表传递。
 */
export async function generateAudio(request: GenerateAudioRequest): Promise<string[]> {
  const { baseUrl, apiModel, headers } = resolveAudioCallContext(request);
  if (isRunningHubIndexTts2(baseUrl, apiModel)) {
    return [await generateRunningHubIndexTts25(request, baseUrl, headers)];
  }
  if (isRunningHubStandardAudioModel(baseUrl, apiModel)) {
    return [await generateRunningHubStandardAudio(request, baseUrl, apiModel, headers)];
  }
  const mmxOperation = resolveMmxVoiceOperation(apiModel);
  if (mmxOperation === "voice-clone" || mmxOperation === "voice-design") {
    throw new Error("音色克隆 / 音色设计不产出音频, 请调用 generateAudioAsset");
  }
  if (mmxOperation === "speech") {
    return [await generateMmxSpeech(request, baseUrl, headers)];
  }
  const zzdhTransport = request.extra_params?.audio_transport === "zzdh-openai-audio" || isZzdhBaseUrl(baseUrl);
  if (!zzdhTransport && resolveSunoMusicOperation(apiModel)) {
    return await generateSunoMusic(request, baseUrl, apiModel, headers);
  }
  if (zzdhTransport) {
    return [await generateZzdhAudio(request, baseUrl, apiModel, headers)];
  }
  return [await generateOpenAiCompatAudio(request, baseUrl, apiModel, headers)];
}

export async function generateJimengCliVideo(request: GenerateJimengCliVideoRequest): Promise<string> {
  if (!isTauri()) {
    throw new Error("即梦 CLI 只能在桌面端使用，请打开 LenTalk 桌面应用后再生成。");
  }

  return await invoke<string>("generate_jimeng_cli_video", { request });
}

/**
 * 取消一次**还没提交到平台**的本地 CLI 视频任务（即梦 CLI / 即梦画布 CLI 共用）。
 *
 * 本地 CLI 是阻塞式 invoke，前端没法直接打断调用，只能置位后端提交链路上的取消标志；
 * 后端在「上传素材 / 建节点 / node run」之间逐步检查。返回 `false` 说明这条任务已经
 * 不在取消表里（已完成，或已经交到平台并开始计费）—— 调用方不能谎报取消成功。
 */
export async function cancelLocalCliVideo(clientJobId: string): Promise<boolean> {
  if (!isTauri()) return false;
  return await invoke<boolean>("cancel_local_cli_video", { clientJobId });
}

/** 即梦 CLI 图片生成(文生图 / 图生图), 返回落盘后的本地图片路径或远端 URL。 */
export async function generateJimengCliImage(request: GenerateJimengCliImageRequest): Promise<string> {
  if (!isTauri()) {
    throw new Error("即梦 CLI 只能在桌面端使用，请打开 LenTalk 桌面应用后再生成。");
  }

  return await invoke<string>("generate_jimeng_cli_image", { request });
}

/** 即梦 CLI 图片超清(2K/4K/8K), 产出新文件而不覆盖原图。 */
export async function generateJimengCliImageUpscale(request: GenerateJimengCliImageUpscaleRequest): Promise<string> {
  if (!isTauri()) {
    throw new Error("即梦 CLI 只能在桌面端使用，请打开 LenTalk 桌面应用后再生成。");
  }

  return await invoke<string>("generate_jimeng_cli_image_upscale", { request });
}

/** 即梦画布 CLI 视频超清（后编辑），产出新文件而不覆盖原片。 */
export async function upscaleJimengCanvasVideo(request: UpscaleJimengCanvasVideoRequest): Promise<string> {
  if (!isTauri()) {
    throw new Error("即梦 CLI 只能在桌面端使用，请打开 LenTalk 桌面应用后再生成。");
  }
  // Rust 请求使用 serde camelCase；Tauri 不会转换嵌套对象中的字段名。
  return await invoke<string>("upscale_jimeng_canvas_video", {
    request: {
      executable: request.executable,
      videoSource: request.video_source,
      resolution: request.resolution,
      ...(request.client_job_id !== undefined ? { clientJobId: request.client_job_id } : {}),
      ...(request.model !== undefined ? { model: request.model } : {}),
      ...(request.credit_ceiling !== undefined ? { creditCeiling: request.credit_ceiling } : {}),
    },
  });
}

/**
 * 即梦 CLI 图片生成的 job 封装。
 *
 * CLI 是本地长任务: Rust 侧用 `--poll=0` 提交后自行轮询(最长 30 分钟), 没有可以
 * 查询的远端任务 id。这里沿用字子动画(zhenjian)的既有做法, 把结果写进内存 job map,
 * 让 Canvas 那条统一的 job 轮询链路直接消费 —— 图片节点因此不需要为即梦加任何分支。
 *
 * 已知取舍: job 状态只存在内存里, 应用重启后无法再查询(CLI 任务本身仍会跑完并落盘)。
 */
async function submitJimengCliImageJob(request: GenerateRequest): Promise<string> {
  const jobId = crypto.randomUUID();
  browserGenerationJobs.set(jobId, { job_id: jobId, status: "running", result: null, error: null });

  const modelVersion = request.model.slice(JIMENG_CLI_IMAGE_MODEL_PREFIX.length).trim();
  const executable = useSettingsStore.getState().jimengCli.executable;

  void (async () => {
    try {
      // 参考图可能是远端 CDN 地址: 交给 Rust 统一取字节转 data URL,
      // 既绕开 webview 的 CORS 限制, 也让 CLI 拿到本地可读的文件。
      const referenceImages = request.reference_images?.length
        ? await Promise.all(request.reference_images.map((source) => invoke<string>("load_media_data_url", { source })))
        : undefined;

      const result = await generateJimengCliImage({
        executable,
        prompt: request.prompt,
        model_version: modelVersion,
        // LenTalk 的 size 就是档位(1K/1.5K/2K/4K), Rust 侧会归一化成 CLI 要的小写。
        resolution_type: request.size,
        aspect_ratio: request.aspect_ratio,
        generate_num:
          typeof request.extra_params?.image_count === "number"
            ? Math.max(1, Math.min(10, Math.round(request.extra_params.image_count)))
            : undefined,
        reference_images: referenceImages,
      });
      browserGenerationJobs.set(jobId, { job_id: jobId, status: "succeeded", result, error: null });
    } catch (error) {
      browserGenerationJobs.set(jobId, {
        job_id: jobId,
        status: "failed",
        result: null,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  })();

  return jobId;
}

/**
 * 即梦画布 CLI（`dreamina-canvas`）图片生成的 job 封装。
 *
 * 与即梦 CLI 走同一套「内存 job map」做法：CLI 是本地长任务，没有远端可查的任务 id，
 * 所以提交后由前端把结果写回 job map，Canvas 那条统一轮询链路照常消费。
 */
async function submitJimengCanvasImageJob(request: GenerateRequest): Promise<string> {
  const jobId = crypto.randomUUID();
  browserGenerationJobs.set(jobId, { job_id: jobId, status: "running", result: null, error: null });

  const model = request.model.slice(JIMENG_CANVAS_CLI_MODEL_PREFIX.length).trim();
  const executable = useJimengCanvasCliStore.getState().executable;

  void (async () => {
    try {
      const referenceImages = request.reference_images?.length
        ? await Promise.all(
            request.reference_images.map((source) => invoke<string>("load_media_data_url", { source }))
          )
        : undefined;

      const generated = await generateJimengCanvasImage({
        executable,
        // 一个 LenTalk 工程一张即梦画布（解析失败返回 undefined，后端退回共享画布兜底）。
        projectId: await ensureJimengCanvasProject(executable),
        prompt: request.prompt,
        model,
        // 有参考图就是图生图，否则是文生图（服务端是两套 mode，必须显式给）。
        mode: referenceImages && referenceImages.length > 0 ? "i2i" : "t2i",
        aspectRatio: request.aspect_ratio,
        // size 就是档位（1K/1.5K/2K/4K），保留大小写 —— 各模型档位严格校验。
        resolution: request.size || "2K",
        // 张数必须传：固定张数模型（MJ 8.2 恒 4 张）漏传会被服务端直接拒。
        // 这里给的是节点档位（1~4）；一档多张（MJ 系）的换算在后端按模型目录做 ——
        // 后端有 `fixed_count` / `min_count` / `max_count`，是唯一权威。
        count: request.image_count ?? 1,
        referenceImages,
      });
      // 画布 CLI 把图下到 `%APPDATA%\...\jimeng-cli\videos\<run_id>\`（它只有这一个
      // 下载目录），要搬进「默认落盘位置」才算真落盘。搬失败就用原路径 ——
      // 图已经生成好了，不能因为搬家失败把结果丢掉。
      // 后端统一返回 JSON 路径数组（单图也是数组）；多图模型（MJ 8.2 一档 4 张）
      // 每张都要落盘并把数组传给 Canvas，才会拆成 4 个下游结果节点。
      const sources = parseJimengCanvasImageResult(generated);
      if (sources.length === 0) sources.push(generated);
      const persisted: string[] = [];
      for (const source of sources) {
        try {
          persisted.push((await persistImageSource(source)).trim() || source);
        } catch (error) {
          console.warn("[jimeng-canvas] 图片落盘失败，保留 CLI 下载路径", { source, error });
          persisted.push(source);
        }
      }
      const result = persisted.length > 1 ? JSON.stringify(persisted) : persisted[0];
      browserGenerationJobs.set(jobId, { job_id: jobId, status: "succeeded", result, error: null });
    } catch (error) {
      browserGenerationJobs.set(jobId, {
        job_id: jobId,
        status: "failed",
        result: null,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  })();

  return jobId;
}

/**
 * 即梦短剧 CLI（`jimeng-novel`）图片生成的 job 封装。
 *
 * `generate-image --no-canvas` 直接下载到临时目录；这里再把每张图搬到统一落盘位置，
 * 多图结果返回 JSON 数组字符串，由 Canvas 拆成多个下游结果节点。
 */
async function submitJimengNovelImageJob(request: GenerateRequest): Promise<string> {
  const jobId = crypto.randomUUID();
  browserGenerationJobs.set(jobId, { job_id: jobId, status: "running", result: null, error: null });

  const model = request.model.slice(JIMENG_NOVEL_CLI_MODEL_PREFIX.length).trim();
  const executable = useJimengNovelCliStore.getState().executable;

  void (async () => {
    try {
      const referenceImages = request.reference_images?.length
        ? await Promise.all(
            request.reference_images.map((source) =>
              invoke<string>("load_media_data_url", { source }),
            ),
          )
        : undefined;
      const entry = getJimengNovelCatalog()?.image.find((item) => item.modelId === model);
      const generated = await generateJimengNovelImage({
        executable,
        prompt: request.prompt,
        model,
        aspectRatio: request.aspect_ratio,
        resolution: request.size,
        count: request.image_count ?? 1,
        generateImageCount: entry?.fixedCount ?? undefined,
        referenceImages,
      });
      const sources = parseJimengCanvasImageResult(generated);
      if (sources.length === 0) sources.push(generated);
      const persisted: string[] = [];
      for (const source of sources) {
        try {
          persisted.push((await persistImageSource(source)).trim() || source);
        } catch (error) {
          console.warn("[jimeng-novel] 图片落盘失败，保留 CLI 下载路径", { source, error });
          persisted.push(source);
        }
      }
      const result = persisted.length > 1 ? JSON.stringify(persisted) : persisted[0];
      browserGenerationJobs.set(jobId, {
        job_id: jobId,
        status: "succeeded",
        result,
        error: null,
      });
    } catch (error) {
      browserGenerationJobs.set(jobId, {
        job_id: jobId,
        status: "failed",
        result: null,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  })();

  return jobId;
}

/**
 * 即梦 CLI 图片超清(image_upscale)的 job 封装。
 *
 * 与图生图共用同一条内存 job 通道 —— 结果节点依旧由 Canvas 统一轮询消费, 所以
 * 「超清」对画布是透明的: 它只是又一个 `kind: 'image'` 的生成任务。
 *
 * 源图取 `reference_images` 的第一张(由调用方把节点自己那张图塞进去)。CLI 需要
 * 本地可读的文件, 因此这里统一经 Rust 转成 data URL, 顺带绕开 webview 的 CORS。
 */
async function submitJimengCliImageUpscaleJob(request: GenerateRequest): Promise<string> {
  const jobId = crypto.randomUUID();
  const source = request.reference_images?.[0];
  if (!source) {
    // 没有源图就没有超清可言: 直接落一条 failed, 让结果节点显示原因而不是空转。
    browserGenerationJobs.set(jobId, {
      job_id: jobId,
      status: "failed",
      result: null,
      error: "图片超清需要一张源图：请选中带图的结果节点，或先在本节点生成一张图。",
    });
    return jobId;
  }

  browserGenerationJobs.set(jobId, { job_id: jobId, status: "running", result: null, error: null });
  const executable = useSettingsStore.getState().jimengCli.executable;

  void (async () => {
    try {
      const image = await invoke<string>("load_media_data_url", { source });
      const result = await generateJimengCliImageUpscale({
        executable,
        image,
        // LenTalk 的 size 就是档位(2K/4K/8K), Rust 侧归一化成 CLI 要的小写。
        resolution_type: request.size,
      });
      browserGenerationJobs.set(jobId, { job_id: jobId, status: "succeeded", result, error: null });
    } catch (error) {
      browserGenerationJobs.set(jobId, {
        job_id: jobId,
        status: "failed",
        result: null,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  })();

  return jobId;
}

export interface JimengCliLoginStartResult {
  needAuth: boolean;
  verificationUri: string | null;
  userCode: string | null;
  deviceCode: string | null;
  message: string;
}

export interface JimengCliLoginCheckResult {
  success: boolean;
  message: string;
}

/** 开始即梦 CLI 登录: 返回设备码登录材料(验证地址/用户码/设备码), 由调用方打开浏览器并轮询检查 */
export async function jimengCliLoginStart(
  executable: string,
  options?: { force?: boolean }
): Promise<JimengCliLoginStartResult> {
  if (!isTauri()) {
    throw new Error("即梦 CLI 只能在桌面端使用，请打开 LenTalk 桌面应用后再操作。");
  }
  return await invoke<JimengCliLoginStartResult>("jimeng_cli_login_start", {
    executable,
    force: options?.force ?? false,
  });
}

export interface JimengCliOpenAuthResult {
  /** 后端是否已用无痕窗口打开; false 时调用方回退到系统默认浏览器 */
  opened: boolean;
  privateMode: boolean;
  browser: string | null;
}

export interface JimengCliLoginWindowResult {
  opened: boolean;
  label: string | null;
  message: string;
}

/**
 * 在应用内用独立的 WebView 窗口打开即梦授权页（首选方式）。
 * 该窗口有自己的一份会话数据，换号时 `resetSession=true` 直接把它清掉，
 * 既不受系统浏览器里旧账号影响，也不会打扰用户自己的浏览器。
 */
export async function jimengCliOpenLoginWindow(
  url: string,
  options?: { resetSession?: boolean; title?: string }
): Promise<JimengCliLoginWindowResult> {
  if (!isTauri()) {
    throw new Error("即梦 CLI 只能在桌面端使用，请打开 LenTalk 桌面应用后再操作。");
  }
  return await invoke<JimengCliLoginWindowResult>("jimeng_cli_open_login_window", {
    url,
    resetSession: options?.resetSession ?? false,
    title: options?.title ?? null,
  });
}

/** 登录流程结束（成功/取消）后关闭内置登录窗口。 */
export async function jimengCliCloseLoginWindow(): Promise<void> {
  if (!isTauri()) {
    return;
  }
  await invoke("jimeng_cli_close_login_window");
}

/**
 * 打开即梦授权页。
 * `privateMode=true` 时优先后端用 Edge/Chrome 无痕窗口打开 —— 无痕会话没有旧 cookie,
 * 才能真正切到另一个即梦账号; 返回 `opened=false` 时调用方用系统默认浏览器兜底。
 */
export async function jimengCliOpenLoginUrl(
  url: string,
  options?: { privateMode?: boolean }
): Promise<JimengCliOpenAuthResult> {
  if (!isTauri()) {
    throw new Error("即梦 CLI 只能在桌面端使用，请打开 LenTalk 桌面应用后再操作。");
  }
  return await invoke<JimengCliOpenAuthResult>("jimeng_cli_open_login_url", {
    url,
    privateMode: options?.privateMode ?? false,
  });
}

/** 查询即梦 CLI 设备码登录是否完成 */
export async function jimengCliLoginCheck(executable: string, deviceCode: string): Promise<JimengCliLoginCheckResult> {
  if (!isTauri()) {
    throw new Error("即梦 CLI 只能在桌面端使用，请打开 LenTalk 桌面应用后再操作。");
  }
  return await invoke<JimengCliLoginCheckResult>("jimeng_cli_login_check", { executable, deviceCode });
}

/** Clear the local Dreamina CLI OAuth login state. */
export async function jimengCliLogout(executable: string): Promise<JimengCliLoginCheckResult> {
  if (!isTauri()) {
    throw new Error("Dreamina CLI is desktop-only.");
  }
  return await invoke<JimengCliLoginCheckResult>("jimeng_cli_logout", { executable });
}

export interface JimengCliDetectResult {
  found: boolean;
  resolvedPath: string | null;
  source: string;
  candidatePaths: string[];
}

export interface JimengCliInstallResult {
  success: boolean;
  installed: boolean;
  resolvedPath: string | null;
  message: string;
}

/** 检测本机是否安装即梦 CLI（只读探测，不触发安装） */
export async function jimengCliDetect(executable?: string): Promise<JimengCliDetectResult> {
  if (!isTauri()) {
    throw new Error("即梦 CLI 只能在桌面端使用，请打开 LenTalk 桌面应用后再操作。");
  }
  return await invoke<JimengCliDetectResult>("jimeng_cli_detect", { executable: executable ?? "" });
}

/** 自动安装即梦 CLI（仅 Windows；失败不致命，只写用户目录） */
export async function jimengCliInstall(): Promise<JimengCliInstallResult> {
  if (!isTauri()) {
    throw new Error("即梦 CLI 只能在桌面端使用，请打开 LenTalk 桌面应用后再操作。");
  }
  return await invoke<JimengCliInstallResult>("jimeng_cli_install");
}

export interface JimengCliUpgradeStatus {
  supported: boolean;
  currentVersion: string;
  latestVersion: string;
  releaseDate: string;
  releaseNotes: string;
  targetPath: string | null;
  upToDate: boolean;
  message: string;
}

export interface JimengCliUpgradeResult {
  success: boolean;
  updated: boolean;
  previousVersion: string;
  currentVersion: string;
  latestVersion: string;
  resolvedPath: string | null;
  backupPath: string | null;
  message: string;
}

/** 检查官方是否有新版即梦 CLI（只读；会起一次 CLI 读它自报的版本）。 */
export async function jimengCliUpgradeCheck(executable?: string): Promise<JimengCliUpgradeStatus> {
  if (!isTauri()) {
    throw new Error("即梦 CLI 只能在桌面端使用，请打开 LenTalk 桌面应用后再操作。");
  }
  return await invoke<JimengCliUpgradeStatus>("jimeng_cli_upgrade_check", {
    executable: executable ?? "",
  });
}

/** 下载官方最新版并替换当前二进制；旧文件备份在 `dreamina.exe.bak`。 */
export async function jimengCliUpgrade(executable?: string): Promise<JimengCliUpgradeResult> {
  if (!isTauri()) {
    throw new Error("即梦 CLI 只能在桌面端使用，请打开 LenTalk 桌面应用后再操作。");
  }
  return await invoke<JimengCliUpgradeResult>("jimeng_cli_upgrade", {
    executable: executable ?? "",
  });
}

function isCustomModel(model: string): boolean {
  return model.startsWith(CUSTOM_API_PROVIDER_PREFIX);
}

function shouldUseWebviewGeneration(_request: GenerateRequest): boolean {
  // Desktop builds use the native Rust HTTP client. Windows must not fall
  // back to WebView fetch because custom providers commonly reject CORS.
  return !isTauri();
}

function shouldUseWebviewProviderRequests(): boolean {
  return !isTauri();
}

function assertWindowsModelSupported(request: GenerateRequest): void {
  if (isWindowsDesktopRuntime() && !isCustomModel(request.model)) {
    throw new Error("Windows 桌面端仅支持通过自定义平台(custom:*)生成图片，请在设置中配置 OpenAI 兼容 API。");
  }
}

function uses65535GeminiEdits(providerId: string, apiModel: string, referenceImageCount: number): boolean {
  if (providerId !== "custom:65535" || referenceImageCount === 0) {
    return false;
  }
  const normalizedModel = apiModel.trim().toLowerCase();
  return normalizedModel.includes("gemini") && normalizedModel.includes("image");
}

async function buildBrowserGeminiEditsForm(
  request: GenerateRequest,
  apiModel: string,
  referenceImages: string[],
): Promise<FormData> {
  const form = new FormData();
  form.append("model", apiModel);
  form.append("prompt", request.prompt);
  const normalizedSize = request.size.trim().toUpperCase();
  const size = ["1K", "2K", "4K"].includes(normalizedSize)
    ? normalizedSize
    : mapRequestedImageSize(apiModel, request.size, request.aspect_ratio);
  form.append("size", size);
  form.append("n", "1");
  form.append("aspect_ratio", request.aspect_ratio);

  for (const [index, source] of referenceImages.entries()) {
    const response = await fetch(source);
    if (!response.ok) {
      throw new Error(`读取第 ${index + 1} 张参考图失败 (HTTP ${response.status})`);
    }
    const blob = await response.blob();
    const extension = blob.type.split("/")[1]?.split(";")[0] || "png";
    form.append("image", blob, `reference-${index + 1}.${extension}`);
  }
  return form;
}

/**
 * 浏览器降级生成:直接调 OpenAI 兼容文生图接口 POST {base}/v1/images/generations。
 * 与 Rust openai_compat provider 行为一致:key 从 settingsStore.apiKeys[providerId] 读,
 * base_url 从 extra_params.provider_base_url 读,支持 Images 与 Responses 协议。
 */
async function browserGenerateImage(request: GenerateRequest): Promise<string> {
  const model = request.model;
  const providerId = model.split("/")[0] ?? "";
  if (!providerId.startsWith(CUSTOM_API_PROVIDER_PREFIX)) {
    throw new Error("浏览器模式仅支持自定义平台(custom:*)模型,其他平台请使用桌面版 LenTalk 生成");
  }
  // 发送给平台的 model 需去掉 custom:<id>/ 前缀(与 Rust 端拆分逻辑一致)
  const apiModel = model.split("/").slice(1).join("/") || model;

  const rawBaseUrl = request.extra_params?.provider_base_url;
  const baseUrl =
    typeof rawBaseUrl === "string"
      ? rawBaseUrl.trim().replace(/\/+$/, "").replace(/\/v1$/i, "").replace(/\/+$/, "")
      : "";
  if (!baseUrl) {
    throw new Error("缺少 provider_base_url,请检查自定义平台配置");
  }

  const apiKey = useSettingsStore.getState().apiKeys[providerId] ?? "";
  if (!apiKey) {
    throw new Error("未配置 API Key,请在「设置-密钥」中填写该平台的密钥");
  }

  const usesResponsesProtocol =
    typeof request.extra_params?.protocol === "string" && request.extra_params.protocol.toLowerCase() === "responses";
  const usesChatProtocol =
    typeof request.extra_params?.protocol === "string" && request.extra_params.protocol.toLowerCase() === "chat";
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 180000);
  try {
    // 参考图:全部保留(data URL / http(s) 原样,blob 转 data URL)。
    const referenceImages: string[] = [];
    const referenceSources = request.reference_images ?? [];
    for (const rawSource of referenceSources) {
      const source = rawSource.trim();
      if (source.startsWith("data:") || source.startsWith("http://") || source.startsWith("https://")) {
        referenceImages.push(source);
      } else if (source.startsWith("blob:")) {
        try {
          const blob = await (await fetch(source)).blob();
          const dataUrl = await new Promise<string>((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => resolve(String(reader.result ?? ""));
            reader.onerror = () => reject(new Error("参考图读取失败"));
            reader.readAsDataURL(blob);
          });
          referenceImages.push(dataUrl);
        } catch (error) {
          console.warn("[AI] browser fallback: failed to read blob reference image", { error });
        }
      }
    }

    const useGeminiEdits = uses65535GeminiEdits(providerId, apiModel, referenceImages.length);
    const endpoint = `${baseUrl}/v1/${
      usesResponsesProtocol
        ? "responses"
        : usesChatProtocol
          ? "chat/completions"
          : useGeminiEdits
            ? "images/edits"
            : "images/generations"
    }`;
    const body: Record<string, unknown> = usesResponsesProtocol
      ? {
          model: apiModel,
          input: [
            {
              role: "user",
              content: [
                { type: "input_text", text: request.prompt },
                ...referenceImages.map((image) => ({
                  type: "input_image",
                  image_url: image.startsWith("data:") ? (image.split(",", 2)[1] ?? image) : image,
                })),
              ],
            },
          ],
          tools: [
            {
              type: "image_generation",
              action: referenceImages.length > 0 ? "edit" : "generate",
              size: mapRequestedImageSize(apiModel, request.size, request.aspect_ratio),
            },
          ],
          tool_choice: { type: "image_generation" },
          n: request.image_count ?? 1,
        }
      : usesChatProtocol
        ? {
            model: apiModel,
            messages: [
              {
                role: "user",
                content: [
                  { type: "text", text: request.prompt },
                  ...referenceImages.map((image) => ({
                    type: "image_url",
                    image_url: { url: image },
                  })),
                ],
              },
            ],
            n: request.image_count ?? 1,
            response_format: { type: "image" },
          }
        : buildBrowserImagesRequestBody(request, apiModel, referenceImages);

    const response = useGeminiEdits
      ? await fetch(endpoint, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${apiKey}`,
          },
          body: await buildBrowserGeminiEditsForm(request, apiModel, referenceImages),
          signal: controller.signal,
        })
      : await fetch(endpoint, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${apiKey}`,
          },
          body: JSON.stringify(body),
          signal: controller.signal,
        });

    let payload: unknown = null;
    try {
      payload = (await response.json()) as unknown;
    } catch {
      payload = null;
    }

    if (!response.ok) {
      const errorMessage =
        payload && typeof payload === "object"
          ? (((payload as { error?: { message?: unknown } }).error?.message as string | undefined) ??
            ((payload as { message?: unknown }).message as string | undefined))
          : undefined;
      throw new Error(`自定义平台请求失败 (HTTP ${response.status}): ${errorMessage ?? response.statusText}`);
    }

    if (usesResponsesProtocol) {
      const images = extractBrowserImageResults(payload, "responses");
      if (images.length > 0) {
        return serializeBrowserImageResults(images);
      }
      throw new Error("Responses 响应中未找到图片，请确认该平台模型支持图像生成");
    }

    if (usesChatProtocol) {
      const images = extractBrowserImageResults(payload, "chat");
      if (images.length > 0) {
        return serializeBrowserImageResults(images);
      }
      throw new Error("Chat Completions 响应中未找到图片，请确认该平台模型支持图像生成");
    }

    const data =
      payload && typeof payload === "object" && Array.isArray((payload as { data?: unknown }).data)
        ? (payload as { data: unknown[] }).data
        : [];
    const images = data.flatMap((item) => {
      if (!item || typeof item !== "object") return [];
      const b64 = (item as { b64_json?: unknown }).b64_json;
      if (typeof b64 === "string" && b64) return [`data:image/png;base64,${b64}`];
      const url = (item as { url?: unknown }).url;
      return typeof url === "string" && url ? [url] : [];
    });
    if (images.length > 0) {
      return serializeBrowserImageResults(images);
    }
    const errorMessage =
      payload && typeof payload === "object"
        ? ((payload as { error?: { message?: unknown } }).error?.message as string | undefined)
        : undefined;
    throw new Error(errorMessage ?? "响应中未找到图片数据");
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") {
      throw new Error("生成超时(180s),请检查平台服务状态或网络");
    }
    // 浏览器跨域(CORS)或网络错误:fetch 会抛 TypeError
    if (error instanceof TypeError) {
      throw new Error(`浏览器跨域(CORS)或网络错误:${error.message}。若平台未开放跨域访问,请使用桌面版 LenTalk 生成`);
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

function buildBrowserImagesRequestBody(
  request: GenerateRequest,
  apiModel: string,
  referenceImages: string[],
): Record<string, unknown> {
  const isGptImage = apiModel.toLowerCase().includes("gpt-image");
  const rawReferenceImageField = request.extra_params?.reference_image_field;
  const referenceImageField =
    rawReferenceImageField === "input_image"
      ? "input_image"
      : rawReferenceImageField === "images"
        ? "images"
        : rawReferenceImageField === "reference_images"
          ? "reference_images"
          : "image";
  const configuredEncoding =
    typeof request.extra_params?.reference_image_encoding === "string"
      ? request.extra_params.reference_image_encoding.toLowerCase()
      : "auto";
  const referenceImageEncoding =
    configuredEncoding === "raw_base64" || configuredEncoding === "data_url" || configuredEncoding === "url"
      ? configuredEncoding
      : referenceImageField === "input_image"
        ? "raw_base64"
        : "data_url";
  const normalizeReferenceImage = (image: string): string => {
    if (referenceImageEncoding !== "raw_base64" || !image.startsWith("data:")) return image;
    return image.split(",", 2)[1] ?? image;
  };
  const body: Record<string, unknown> = {
    model: apiModel,
    prompt: request.prompt,
    size: mapRequestedImageSize(apiModel, request.size, request.aspect_ratio),
    n: request.image_count ?? 1,
  };
  if (isGptImage) {
    body.output_format = "png";
    if (apiModel.toLowerCase().includes("gpt-image-2") && !usesNativeImageParameters(apiModel)) {
      body.aspect_ratio = request.aspect_ratio;
    }
  } else {
    // 非 GPT 的 OpenAI 兼容模型通常以 aspect_ratio 控制画幅；此前只传了
    // 固定的 1024x1024，导致节点选择的横竖比例被服务端默认值覆盖。
    body.aspect_ratio = request.aspect_ratio;
    body.response_format = "b64_json";
  }
  if (referenceImages.length > 0) {
    if (referenceImageField === "input_image") {
      const normalized = referenceImages.map(normalizeReferenceImage);
      body.input_image = normalized.length === 1 ? normalized[0] : normalized;
    } else if (referenceImageField === "images") {
      // 知鸟 AI 等平台的参考图字段是 images 纯数组(单图也是数组)。
      body.images = referenceImages.map(normalizeReferenceImage);
    } else if (referenceImageField === "reference_images") {
      // 字子动画等平台: 参考图是对象数组 [{"url": "..."}](官方模型页字段表)。
      body.reference_images = referenceImages.map(normalizeReferenceImage).map((url) => ({ url }));
    } else {
      body.image = normalizeReferenceImage(referenceImages[0]);
      if (referenceImages.length > 1) {
        body.images = referenceImages.map(normalizeReferenceImage);
      }
    }
  }
  // 知鸟 AI 等平台把「参考图用途」放在 mode 上: 默认 text-to-image 会忽略参考图,
  // 有参考图时必须显式声明 image-edit(单图编辑) / multi-reference(多图融合)。
  const imageGenerationMode =
    typeof request.extra_params?.image_generation_mode === "string"
      ? request.extra_params.image_generation_mode.trim()
      : "";
  if (imageGenerationMode) {
    body.mode = imageGenerationMode;
  }
  return body;
}

function serializeBrowserImageResults(images: string[]): string {
  const unique = images.filter((image, index) => image.trim() && images.indexOf(image) === index);
  return unique.length > 1 ? JSON.stringify(unique) : (unique[0] ?? "");
}

function extractBrowserImageResults(payload: unknown, protocol: "responses" | "chat"): string[] {
  const results: string[] = [];
  const push = (value: unknown, key: string) => {
    if (typeof value !== "string" || !value.trim()) return;
    const normalized =
      key === "b64_json"
        ? `data:image/png;base64,${value}`
        : key === "result" && !/^(https?:|data:)/i.test(value)
          ? `data:image/png;base64,${value}`
          : value;
    if (!results.includes(normalized)) results.push(normalized);
  };
  if (!payload || typeof payload !== "object") return results;
  if (protocol === "responses") {
    const output = (payload as { output?: unknown }).output;
    if (Array.isArray(output)) {
      for (const item of output) {
        if (!item || typeof item !== "object") continue;
        const record = item as Record<string, unknown>;
        push(record.result, "result");
        push(record.image_url, "image_url");
        if (Array.isArray(record.content)) {
          for (const part of record.content) {
            if (part && typeof part === "object") {
              push((part as Record<string, unknown>).result, "result");
              push((part as Record<string, unknown>).image_url, "image_url");
            }
          }
        }
      }
    }
  } else {
    const choices = (payload as { choices?: unknown }).choices;
    if (Array.isArray(choices)) {
      for (const choice of choices) {
        const message = choice && typeof choice === "object" ? (choice as Record<string, unknown>).message : undefined;
        if (!message || typeof message !== "object") continue;
        const record = message as Record<string, unknown>;
        push(record.image_url, "image_url");
        if (Array.isArray(record.content)) {
          for (const part of record.content) {
            if (part && typeof part === "object") {
              const partRecord = part as Record<string, unknown>;
              const imageUrl = partRecord.image_url;
              if (imageUrl && typeof imageUrl === "object") {
                push((imageUrl as Record<string, unknown>).url, "url");
              } else {
                push(imageUrl, "image_url");
              }
              if (typeof partRecord.text === "string") {
                const markdownUrl = partRecord.text.match(/https?:\/\/[^\s)\]}"',]+/i)?.[0];
                if (markdownUrl) push(markdownUrl, "url");
              }
            }
          }
        }
      }
    }
  }
  return results;
}

export async function generateImage(request: GenerateRequest): Promise<string> {
  if (request.model === CODEX_IMAGE) return codexImage(request);
  const startedAt = performance.now();
  console.info("[AI] generate_image request", {
    ...sanitizeGenerateRequestForLog(request),
    tauri: isTauri(),
  });

  assertWindowsModelSupported(request);
  const imageProviderId = request.model.split("/")[0] ?? "";
  const imageBaseUrl =
    typeof request.extra_params?.provider_base_url === "string" ? request.extra_params.provider_base_url : "";
  if (
    request.extra_params?.image_transport === "zhenjian-task-api" ||
    isZhenjianProvider(imageProviderId, imageBaseUrl)
  ) {
    return await generateZhenjianImage(request);
  }
  if (shouldUseWebviewGeneration(request)) {
    // 浏览器降级:直接请求 OpenAI 兼容文生图接口
    return await browserGenerateImage(request);
  }

  try {
    const rawResult = await invoke<unknown>("generate_image", { request });
    if (typeof rawResult !== "string") {
      throw createErrorWithDetails(
        "Generation returned non-string payload",
        truncateText(
          (() => {
            try {
              return JSON.stringify(rawResult, null, 2);
            } catch {
              return String(rawResult);
            }
          })(),
          2000,
        ),
      );
    }
    const result = rawResult.trim();
    if (!result) {
      throw createErrorWithDetails("Generation returned empty image source");
    }
    const elapsedMs = Math.round(performance.now() - startedAt);
    console.info("[AI] generate_image success", {
      elapsedMs,
      resultPreview: truncateText(result, 220),
    });
    return result;
  } catch (error) {
    const elapsedMs = Math.round(performance.now() - startedAt);
    const normalizedError = normalizeInvokeError(error);
    console.error("[AI] generate_image failed", {
      elapsedMs,
      request: sanitizeGenerateRequestForLog(request),
      error,
      normalizedError,
    });
    const commandError: ErrorWithDetails = new Error(normalizedError.message);
    commandError.details = normalizedError.details;
    throw commandError;
  }
}

export async function submitGenerateImageJob(request: GenerateRequest): Promise<string> {
  if (request.model === CODEX_IMAGE) {
    const job_id = crypto.randomUUID();
    browserGenerationJobs.set(job_id, { job_id, status: "running", result: null, error: null });
    void codexImage(request).then(
      (result) => browserGenerationJobs.set(job_id, { job_id, status: "succeeded", result, error: null }),
      (error) => browserGenerationJobs.set(job_id, {
        job_id, status: "failed", result: null, error: error instanceof Error ? error.message : String(error),
      }),
    );
    return job_id;
  }
  console.info("[AI] submit_generate_image_job request", {
    ...sanitizeGenerateRequestForLog(request),
    tauri: isTauri(),
  });

  // 即梦 CLI 图片超清: 源图是本节点已有的图, 不写提示词。必须在普通图片分支之前
  // 判断, 因为超清 id 也以 `jimeng-cli/` 开头。
  if (request.model === JIMENG_CLI_IMAGE_UPSCALE_MODEL) {
    return await submitJimengCliImageUpscaleJob(request);
  }

  // 即梦 CLI 图片走本机 CLI: Rust 侧自行提交并轮询, 结果经内存 job map 回传。
  if (request.model.startsWith(JIMENG_CLI_IMAGE_MODEL_PREFIX)) {
    return await submitJimengCliImageJob(request);
  }
  if (request.model.startsWith(JIMENG_CANVAS_CLI_MODEL_PREFIX)) {
    return await submitJimengCanvasImageJob(request);
  }
  if (request.model.startsWith(JIMENG_NOVEL_CLI_MODEL_PREFIX)) {
    return await submitJimengNovelImageJob(request);
  }

  assertWindowsModelSupported(request);
  const imageProviderId = request.model.split("/")[0] ?? "";
  const imageBaseUrl =
    typeof request.extra_params?.provider_base_url === "string" ? request.extra_params.provider_base_url : "";
  if (
    request.extra_params?.image_transport === "zhenjian-task-api" ||
    isZhenjianProvider(imageProviderId, imageBaseUrl)
  ) {
    const jobId = crypto.randomUUID();
    browserGenerationJobs.set(jobId, {
      job_id: jobId,
      status: "running",
      result: null,
      error: null,
    });
    void generateZhenjianImage(request).then(
      (result) => browserGenerationJobs.set(jobId, { job_id: jobId, status: "succeeded", result, error: null }),
      (error) =>
        browserGenerationJobs.set(jobId, {
          job_id: jobId,
          status: "failed",
          result: null,
          error: error instanceof Error ? error.message : String(error),
        }),
    );
    return jobId;
  }
  if (shouldUseWebviewGeneration(request)) {
    // 浏览器降级:同步发起生成,结果存内存 job map(与 Rust 异步任务语义一致)
    const jobId = crypto.randomUUID();
    browserGenerationJobs.set(jobId, {
      job_id: jobId,
      status: "running",
      result: null,
      error: null,
    });
    void browserGenerateImage(request).then(
      (result) => {
        browserGenerationJobs.set(jobId, { job_id: jobId, status: "succeeded", result, error: null });
      },
      (error) => {
        browserGenerationJobs.set(jobId, {
          job_id: jobId,
          status: "failed",
          result: null,
          error: error instanceof Error ? error.message : String(error),
        });
      },
    );
    return jobId;
  }

  const jobId = await invoke<string>("submit_generate_image_job", { request });
  if (typeof jobId !== "string" || !jobId.trim()) {
    throw new Error("submit_generate_image_job returned invalid job id");
  }
  return jobId.trim();
}

export async function getGenerateImageJob(jobId: string): Promise<GenerationJobStatus> {
  if (!isTauri() || browserGenerationJobs.has(jobId)) {
    // 浏览器降级:从内存 job map 读取
    const record = browserGenerationJobs.get(jobId);
    if (!record) {
      return { job_id: jobId, status: "not_found", result: null, error: "job not found" };
    }
    return record;
  }

  const result = await invoke<GenerationJobStatus>("get_generate_image_job", { jobId });
  if (!result || typeof result !== "object" || typeof result.status !== "string") {
    throw new Error("get_generate_image_job returned invalid payload");
  }
  return result;
}

export async function listModels(): Promise<string[]> {
  return await invoke("list_models");
}

export interface ProviderConnectionResult {
  ok: boolean;
  protocol?: string;
  models?: string[];
  count?: number;
  status?: number;
  capabilities?: CustomApiCapabilities;
  modelPrices?: Record<string, number>;
}

function normalizeBaseUrl(baseUrl: string): string {
  return baseUrl.trim().replace(/\/+$/, "");
}

/** 浏览器降级 fetch:带超时与跨域友好错误 */
async function httpFetchWithTimeout(url: string, init: RequestInit, timeoutMs = 10000): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") {
      throw new Error("请求超时(10s),请检查网络或平台服务状态");
    }
    // 浏览器跨域(CORS)被拦截或网络错误时 fetch 会抛 TypeError
    throw new Error(error instanceof Error ? error.message : String(error));
  } finally {
    clearTimeout(timer);
  }
}

/** 从 OpenAI 兼容 /v1/models 响应中提取模型 id 列表 */
function parseProviderPayload(raw: string): unknown {
  try {
    return raw ? JSON.parse(raw) : {};
  } catch {
    return {};
  }
}

function extractModelsFromPayload(payload: unknown): string[] {
  if (!payload || typeof payload !== "object") {
    return [];
  }
  const output = new Set<string>();
  const visit = (value: unknown, allowDirect = false): void => {
    if (!value || typeof value !== "object") return;
    if (Array.isArray(value)) {
      value.forEach((item) => visit(item, true));
      return;
    }
    const record = value as Record<string, unknown>;
    for (const key of ["id", "model", "model_id", "modelId", "name"]) {
      const candidate = record[key];
      if (typeof candidate === "string" && candidate.trim() && (allowDirect || key !== "name")) {
        output.add(candidate.trim());
        break;
      }
    }
    for (const key of ["data", "models", "items", "results"]) visit(record[key], true);
  };
  visit(payload);
  return [...output];
}

/** 仅验证自定义平台 Base URL 是否可达(不需要 Key) */
export async function verifyProviderUrl(baseUrl: string): Promise<{ ok: boolean; status: number }> {
  if (shouldUseWebviewProviderRequests()) {
    // 浏览器降级:先尝试普通请求拿真实状态码;被 CORS 拦截时退化为 no-cors 探测可达性
    const url = normalizeBaseUrl(baseUrl);
    try {
      const response = await httpFetchWithTimeout(url, { method: "GET", cache: "no-store" });
      return { ok: response.status < 500, status: response.status };
    } catch {
      try {
        await httpFetchWithTimeout(url, { method: "GET", mode: "no-cors", cache: "no-store" });
        // no-cors 响应为 opaque,无法读取状态码,可达即视为成功
        return { ok: true, status: 0 };
      } catch {
        return { ok: false, status: 0 };
      }
    }
  }
  return await invoke<{ ok: boolean; status: number }>("verify_provider_url", { baseUrl });
}

/** 验证自定义平台协议(带 Key 调 /v1/models,检测 OpenAI 兼容) */
export async function testProviderConnection(baseUrl: string, apiKey: string): Promise<ProviderConnectionResult> {
  if (isZhenjianProvider("", baseUrl)) {
    const normalized = normalizeBaseUrl(baseUrl);
    const response = await requestProviderJson(`${normalized}/v1/models`, {
      method: "GET",
      headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {},
    });
    const raw = await response.text();
    if (!response.ok) throw new Error(`帧间 API /v1/models 返回 HTTP ${response.status}`);
    const parsed = extractZhenjianModels(parseProviderPayload(raw));
    return {
      ok: true,
      protocol: "zhenjian-task-api",
      models: parsed.models,
      count: parsed.models.length,
      status: response.status,
      modelPrices: parsed.prices,
    };
  }
  if (shouldUseWebviewProviderRequests()) {
    // 浏览器降级:直接请求 /v1/models(受 CORS 限制,失败时给出友好提示)
    const url = `${normalizeBaseUrl(baseUrl)}/v1/models`;
    const headers: Record<string, string> = {};
    if (apiKey) {
      headers["Authorization"] = `Bearer ${apiKey}`;
    }
    let response: Response;
    try {
      response = await httpFetchWithTimeout(url, { method: "GET", headers });
    } catch (error) {
      const hint = error instanceof Error ? error.message : String(error);
      throw new Error(`浏览器跨域(CORS)或网络错误:${hint}。若平台未开放跨域访问,请使用桌面版 LenTalk 验证`);
    }
    if (!response.ok) {
      throw new Error(`HTTP ${response.status} ${response.statusText}`);
    }
    let models: string[] = [];
    try {
      const payload = (await response.json()) as unknown;
      models = extractModelsFromPayload(payload);
    } catch {
      models = [];
    }
    return {
      ok: true,
      protocol: "openai",
      models,
      count: models.length,
      status: response.status,
    };
  }
  return await invoke<ProviderConnectionResult>("test_provider_connection", { baseUrl, apiKey });
}

/** Probe metadata and OPTIONS endpoints only; never submits a billable task. */
export async function detectProviderCapabilities(
  baseUrl: string,
  apiKey: string,
): Promise<{
  capabilities: CustomApiCapabilities;
  models: string[];
  endpoints: Record<string, unknown>;
  modelPrices?: Record<string, number>;
}> {
  if (isZhenjianProvider("", baseUrl)) {
    const normalized = normalizeBaseUrl(baseUrl);
    const response = await requestProviderJson(`${normalized}/v1/models`, {
      method: "GET",
      headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {},
    });
    const raw = await response.text();
    if (!response.ok) throw new Error(`/v1/models 返回 HTTP ${response.status}`);
    const parsed = extractZhenjianModels(parseProviderPayload(raw));
    return {
      capabilities: {
        detectedAt: Date.now(),
        detectionSource: "probe",
        confidence: "high",
        imageProtocol: "images",
        imageReferenceField: "images",
        imageReferenceEncoding: "multipart",
        imageTransport: "generations_json",
        videoSubmitPath: "/v1/videos",
        videoQueryPath: "/v1/tasks/{taskId}",
        videoReferenceEncoding: "multipart",
        taskProtocol: "generic",
        videoTransport: "zhenjian-task-api",
      },
      models: parsed.models,
      modelPrices: parsed.prices,
      endpoints: {
        models: { path: "/v1/models", status: response.status },
        images: { path: "/v1/images/generations" },
        edits: { path: "/v1/images/edits" },
        videos: { path: "/v1/videos" },
        tasks: { path: "/v1/tasks/{taskId}" },
        assets: { path: "/v1/assets" },
      },
    };
  }
  if (!shouldUseWebviewProviderRequests()) {
    return await invoke<{ capabilities: CustomApiCapabilities; models: string[]; endpoints: Record<string, unknown> }>(
      "detect_provider_capabilities",
      { baseUrl, apiKey },
    );
  }

  const normalized = normalizeBaseUrl(baseUrl);
  const isKnownOpenAiImages = isKnownOpenAiImagesBaseUrl(normalized);
  // 知鸟 AI(TokenGo)的参考图字段是 images 纯数组, 与 image / input_image 都不同,
  // 探测时直接按已知平台判定, 避免把「已知」平台的字段猜错。
  const isZhiniaoHost = /(?:cuai\.token6688\.com|api\.tokengo\.love)/i.test(normalized);
  const headers: Record<string, string> = apiKey ? { Authorization: `Bearer ${apiKey}` } : {};
  const modelsResponse = await httpFetchWithTimeout(`${normalized}/v1/models`, { method: "GET", headers });
  if (!modelsResponse.ok) {
    throw new Error(`/v1/models 返回 HTTP ${modelsResponse.status} ${modelsResponse.statusText}`);
  }
  const modelsPayload = (await modelsResponse.json().catch(() => ({}))) as unknown;
  const models = extractModelsFromPayload(modelsPayload);
  const probe = async (path: string) => {
    try {
      const response = await httpFetchWithTimeout(`${normalized}${path}`, { method: "OPTIONS", headers });
      return response.status;
    } catch {
      return 0;
    }
  };
  const [imagesStatus, responsesStatus, chatStatus, videosStatus] = isKnownOpenAiImages
    ? [0, 0, 0, 0]
    : await Promise.all([
        probe("/v1/images/generations"),
        probe("/v1/responses"),
        probe("/v1/chat/completions"),
        probe("/v1/videos/generations"),
      ]);
  const hasGptImage = models.some((model) => /gpt-image/i.test(model));
  const probeAvailable = (status: number) => status !== 0 && status !== 404;
  const imageProtocol = isKnownOpenAiImages
    ? "images"
    : probeAvailable(chatStatus) && !probeAvailable(imagesStatus)
      ? "chat"
      : probeAvailable(responsesStatus) && !probeAvailable(imagesStatus)
        ? "responses"
        : "images";
  const imageReferenceField = isZhiniaoHost
    ? "images"
    : isKnownOpenAiImages
      ? "image"
      : hasGptImage
        ? "input_image"
        : "image";
  const capabilities: CustomApiCapabilities = {
    detectedAt: Date.now(),
    detectionSource: "probe",
    confidence: isKnownOpenAiImages ? "high" : "low",
    imageProtocol: imageProtocol as CustomApiCapabilities["imageProtocol"],
    imageReferenceField,
    imageReferenceEncoding:
      imageReferenceField === "input_image" ? "raw_base64" : imageReferenceField === "images" ? "url" : "data_url",
    imageTransport: isKnownOpenAiImages ? "generations_json" : "unknown",
    videoSubmitPath: "/v1/videos/generations",
    videoQueryPath: isZhiniaoHost ? "/v1/tasks/{taskId}" : "/v1/videos/generations/{taskId}",
    videoReferenceEncoding: isZhiniaoHost ? "url" : "data_url",
    taskProtocol: "generic",
    ...(isZhiniaoHost ? { videoTransport: "zhiniao-video" as const } : {}),
  };
  return {
    capabilities,
    models,
    endpoints: {
      images: { path: "/v1/images/generations", optionsStatus: imagesStatus },
      responses: { path: "/v1/responses", optionsStatus: responsesStatus },
      chat: { path: "/v1/chat/completions", optionsStatus: chatStatus },
      videos: { path: "/v1/videos/generations", optionsStatus: videosStatus },
    },
  };
}

/** 从自定义平台拉取模型列表(OpenAI 兼容 /v1/models) */
export async function fetchProviderModels(
  baseUrl: string,
  apiKey: string,
): Promise<{ models: string[]; count: number; prices?: Record<string, number> }> {
  if (isRunningHubBaseUrl(baseUrl)) {
    // RunningHub **没有** OpenAI 兼容的模型列表接口: `GET /v1/models` 即使带有效 Key
    // 也返回 401 空体(那条 401 的含义是「路径不存在」, 不是「Key 无效」),
    // `POST /openapi/v2/models` 则回 `code:1001 Invalid URL`。
    // 它的模型目录只存在于官方 CLI 内置的端点清单里, 客户端已把主流端点内置成
    // 该平台的 videoModels —— 所以这里不必也不能去探测, 直接给出可执行的指引。
    throw new Error(
      "RunningHub 不提供 /v1/models 接口(带有效 Key 也会返回 401)。视频模型已按官方端点目录内置, 直接在「视频模型」下拉里选择即可",
    );
  }
  if (isZhenjianProvider("", baseUrl)) {
    const normalized = normalizeBaseUrl(baseUrl);
    const response = await requestProviderJson(`${normalized}/v1/models`, {
      method: "GET",
      headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {},
    });
    const raw = await response.text();
    if (!response.ok) throw new Error(`帧间 API /v1/models 返回 HTTP ${response.status}`);
    const parsed = extractZhenjianModels(parseProviderPayload(raw));
    return { models: parsed.models, count: parsed.models.length, prices: parsed.prices };
  }
  if (shouldUseWebviewProviderRequests()) {
    // 浏览器降级:直接请求 /v1/models(受 CORS 限制,失败时给出友好提示)
    const url = `${normalizeBaseUrl(baseUrl)}/v1/models`;
    const headers: Record<string, string> = {};
    if (apiKey) {
      headers["Authorization"] = `Bearer ${apiKey}`;
    }
    let response: Response;
    try {
      response = await httpFetchWithTimeout(url, { method: "GET", headers });
    } catch (error) {
      const hint = error instanceof Error ? error.message : String(error);
      throw new Error(`浏览器跨域(CORS)或网络错误:${hint}。若平台未开放跨域访问,请使用桌面版 LenTalk 验证`);
    }
    if (!response.ok) {
      throw new Error(`HTTP ${response.status} ${response.statusText}`);
    }
    const payload = (await response.json()) as unknown;
    const models = extractModelsFromPayload(payload);
    return { models, count: models.length };
  }
  return await invoke<{ models: string[]; count: number }>("fetch_provider_models", {
    baseUrl,
    apiKey,
  });
}

/**
 * 多模态消息片段。`input_audio` 只在「能听音频」的模型上有效（gemini / *-omni /
 * gpt-4o-audio 之类），音频必须以 base64 内联——OpenAI 规范里没有音频直链字段。
 * 部分中转会静默丢弃这一段，调用方需要自己判定模型是否真的收到了音频。
 */
export type ChatCompletionContentPart =
  | { type: "text"; text: string }
  | { type: "image_url"; image_url: { url: string } }
  | {
      type: "input_audio";
      input_audio: { data: string; format: "wav" | "mp3" | "m4a" | "ogg" | "flac" };
    };

export interface ChatCompletionMessage {
  role: "system" | "user" | "assistant";
  content: string | ChatCompletionContentPart[];
}

export interface ChatCompletionProgress {
  chars: number;
  elapsedMs: number;
}

export interface ChatCompletionOptions {
  onProgress?: (progress: ChatCompletionProgress) => void;
  /** 取消生成：中止等待并通知 Rust 侧丢弃流式连接。 */
  signal?: AbortSignal;
}

function chatAbortError(): Error {
  const error = new Error("Aborted");
  error.name = "AbortError";
  return error;
}

/** 调用自定义平台(OpenAI 兼容)的纯文本 Chat Completion，用于提示词增强。 */
export async function chatCompletion(
  baseUrl: string,
  apiKey: string,
  model: string,
  messages: ChatCompletionMessage[],
  options?: ChatCompletionOptions,
): Promise<string> {
  if (baseUrl === CODEX_CHAT) return codexChat(model, messages);
  if (options?.signal?.aborted) throw chatAbortError();
  if (shouldUseWebviewProviderRequests()) {
    const base = normalizeBaseUrl(baseUrl).replace(/\/v1$/, "");
    return browserTextChat(`${base}/v1/chat/completions`, apiKey, { model, messages, temperature: 0.4 }, options?.signal);
  }
  if (options?.onProgress || options?.signal) {
    const requestId = `chat-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
    let unlisten: (() => void) | undefined;
    let cancelled = false;
    const handleAbort = () => {
      cancelled = true;
      void invoke("cancel_chat_completion", { requestId }).catch(() => {});
    };
    try {
      if (options.onProgress) {
        unlisten = await listen<{ requestId?: string; chars?: number; elapsedMs?: number }>("text-chat-progress", (event) => {
          const payload = event.payload;
          if (payload?.requestId !== requestId || typeof payload.chars !== "number") return;
          options.onProgress?.({
            chars: payload.chars,
            elapsedMs: typeof payload.elapsedMs === "number" ? payload.elapsedMs : 0,
          });
        });
      }
      if (options.signal?.aborted) {
        handleAbort();
        throw chatAbortError();
      }
      options.signal?.addEventListener("abort", handleAbort, { once: true });
      return await invoke<string>("chat_completion_with_progress", { requestId, baseUrl, apiKey, model, messages });
    } catch (error) {
      if (cancelled || options.signal?.aborted) throw chatAbortError();
      throw error;
    } finally {
      options.signal?.removeEventListener("abort", handleAbort);
      unlisten?.();
    }
  }
  return await invoke<string>("chat_completion", { baseUrl, apiKey, model, messages });
}
