import { invoke, isTauri } from "@tauri-apps/api/core";
import type { JimengVoice } from "@/commands/jimengCanvasCli";

function requireDesktop() {
  if (!isTauri()) {
    throw new Error("即梦短剧 CLI 只能在桌面端使用，请打开 LenTalk 桌面应用后再操作。");
  }
}

export interface JimengNovelCliStatus {
  found: boolean;
  version: string | null;
  loggedIn: boolean;
  account: string | null;
  message: string;
}

export interface JimengNovelLoginStart {
  needAuth: boolean;
  verificationUri: string | null;
  /** 完整授权链接（优先用它打开，省去用户手填 user code） */
  verificationUriComplete: string | null;
  userCode: string | null;
  deviceCode: string | null;
  expiresAt: string | null;
  message: string;
}

export interface JimengNovelLoginCheck {
  success: boolean;
  message: string;
}

export type JimengNovelMediaType = "image" | "video" | "audio" | "text";

export interface JimengNovelModelEntry {
  modelId: string;
  name: string;
  /** 服务商原始 kind（image/video/audio/text） */
  kind: string;
  /** 归一后的媒体类型（用于分流到图片/视频/音频模型） */
  mediaType: JimengNovelMediaType;
  scene: string;
  isDefault: boolean;
  supportsVideoEdit: boolean | null;
  resolutions: string[];
  aspectRatios: string[];
  durations: number[];
  maxReferences?: number;
  maxImageReferences?: number;
  maxVideoReferences?: number;
  maxAudioReferences?: number;
  maxPromptLength?: number;
  /** 固定单次产出张数（如 MJ 8.2 一档 4 张） */
  fixedCount?: number | null;
  /** 音频模型是否属于音乐类（否则按语音/TTS 处理） */
  audioKind?: "speech" | "music";
  /** 配音可选的目标语言（来自 `model describe` 的 `targetLanguages`） */
  targetLanguages?: Array<{ value: string; label: string }>;
  supportsFirstFrame?: boolean;
  vipRequired?: boolean;
  modes?: string[];
  /** 原始 `model describe` 数据，排查问题用 */
  detail?: unknown;
}

export interface JimengNovelModelCatalog {
  cliVersion: string;
  fetchedAt: number;
  image: JimengNovelModelEntry[];
  video: JimengNovelModelEntry[];
  audio: JimengNovelModelEntry[];
  text: JimengNovelModelEntry[];
}

export interface RawJimengNovelModelEntry {
  modelId: string;
  name: string;
  kind: string;
  scene: string;
  isDefault: boolean;
  supportsVideoEdit?: boolean | null;
  detail?: unknown;
}

export interface RawJimengNovelModelCatalog {
  cliVersion: string;
  fetchedAt: number;
  image: RawJimengNovelModelEntry[];
  video: RawJimengNovelModelEntry[];
  audio: RawJimengNovelModelEntry[];
  text: RawJimengNovelModelEntry[];
}

export async function queryJimengNovelCliStatus(executable: string): Promise<JimengNovelCliStatus> {
  requireDesktop();
  return await invoke<JimengNovelCliStatus>("jimeng_novel_cli_status", { executable });
}

export async function startJimengNovelCliLogin(
  executable: string,
  options?: { force?: boolean },
): Promise<JimengNovelLoginStart> {
  requireDesktop();
  return await invoke<JimengNovelLoginStart>("jimeng_novel_cli_login_start", {
    executable,
    force: options?.force ?? false,
  });
}

export async function checkJimengNovelCliLogin(
  executable: string,
  deviceCode: string,
  timeoutSeconds = 300,
): Promise<JimengNovelLoginCheck> {
  requireDesktop();
  return await invoke<JimengNovelLoginCheck>("jimeng_novel_cli_login_check", {
    executable,
    deviceCode,
    timeoutSeconds,
  });
}

export async function logoutJimengNovelCli(executable: string): Promise<JimengNovelLoginCheck> {
  requireDesktop();
  return await invoke<JimengNovelLoginCheck>("jimeng_novel_cli_logout", { executable });
}

export async function listJimengNovelVoices(executable: string): Promise<JimengVoice[]> {
  requireDesktop();
  const raw = await invoke<
    Array<{ voiceId: string; voiceName: string; trialUrl?: string | null; shortTrialUrl?: string | null }>
  >("jimeng_novel_voice_list", { executable });
  return raw.map((item) => ({
    voiceId: item.voiceId,
    voiceName: item.voiceName,
    platform: "即梦短剧 CLI",
    previewAvailable: Boolean(item.trialUrl || item.shortTrialUrl),
  }));
}

/* ── 模型目录归一 ─────────────────────────────────────────────────────────── */

function walkKeyValues(value: unknown, aliases: Set<string>, out: unknown[]): void {
  if (!value || typeof value !== "object") return;
  if (Array.isArray(value)) {
    for (const item of value) walkKeyValues(item, aliases, out);
    return;
  }
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    if (aliases.has(key.toLowerCase())) out.push(child);
    walkKeyValues(child, aliases, out);
  }
}

function findKeyValues(value: unknown, keys: string[]): unknown[] {
  const out: unknown[] = [];
  walkKeyValues(value, new Set(keys.map((key) => key.toLowerCase())), out);
  return out;
}

function flattenStrings(value: unknown): string[] {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed ? [trimmed] : [];
  }
  if (typeof value === "number" && Number.isFinite(value)) return [String(value)];
  if (Array.isArray(value)) return value.flatMap(flattenStrings);
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    for (const key of ["value", "id", "name", "label", "model", "key"]) {
      if (key in record) {
        const found = flattenStrings(record[key]);
        if (found.length > 0) return found;
      }
    }
  }
  return [];
}

function uniqueStrings(values: string[]): string[] {
  return Array.from(new Set(values.map((value) => value.trim()).filter(Boolean)));
}

function extractResolutions(detail: unknown): string[] {
  const raw = findKeyValues(detail, [
    "resolutions",
    "resolution",
    "resolutionOptions",
    "resolution_options",
    "supportedResolutions",
    "videoResolutions",
    "imageResolutions",
    "resolutionList",
  ]);
  const values = raw
    .flatMap((item) => {
      if (typeof item === "string") return item.split(/[,\s/|]+/);
      return flattenStrings(item);
    })
    .map((value) => value.trim())
    .filter((value) => /^(\d+(?:\.\d+)?[kKpP]|\d+[xX]\d+|auto)$/.test(value));
  return uniqueStrings(values);
}

function extractAspectRatios(detail: unknown): string[] {
  const raw = findKeyValues(detail, [
    "ratios",
    "aspectRatios",
    "aspect_ratios",
    "ratio",
    "ratioOptions",
    "supportedRatios",
    "aspectRatio",
  ]);
  const values = raw
    .flatMap((item) => flattenStrings(item))
    .map((value) => value.trim())
    .filter((value) => /^\d+:\d+$/.test(value));
  return uniqueStrings(values);
}

function expandDurationRange(value: unknown): number[] {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return [Math.round(value)];
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    const single = Number(trimmed);
    if (Number.isFinite(single) && single > 0) return [Math.round(single)];
    const range = trimmed.match(/^(\d+)\s*[-~–]\s*(\d+)$/);
    if (range) return expandDurationRange({ min: Number(range[1]), max: Number(range[2]), step: 1 });
    return [];
  }
  if (Array.isArray(value)) return uniqueNumbers(value.flatMap(expandDurationRange));
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const min = Number(record.min ?? record.minDuration ?? record.minimum);
    const max = Number(record.max ?? record.maxDuration ?? record.maximum);
    const step = Math.max(1, Math.round(Number(record.step ?? 1) || 1));
    if (Number.isFinite(min) && Number.isFinite(max) && min > 0 && max >= min) {
      const list: number[] = [];
      for (let current = Math.round(min); current <= Math.round(max) && list.length < 121; current += step) {
        list.push(current);
      }
      return list;
    }
    return [];
  }
  return [];
}

function uniqueNumbers(values: number[]): number[] {
  return Array.from(new Set(values.filter((value) => Number.isFinite(value) && value > 0))).sort(
    (a, b) => a - b,
  );
}

function extractDurations(detail: unknown): number[] {
  const raw = findKeyValues(detail, [
    "durations",
    "duration",
    "durationOptions",
    "durationRange",
    "duration_range",
    "supportedDurations",
    "durationsSeconds",
    "durationSeconds",
  ]);
  return uniqueNumbers(raw.flatMap(expandDurationRange));
}

function numberFromValue(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return Math.round(value);
  if (typeof value === "string") {
    const parsed = Number(value.trim());
    return Number.isFinite(parsed) ? Math.round(parsed) : null;
  }
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    for (const key of ["max", "maximum", "value", "default", "limit", "count"]) {
      const found = numberFromValue(record[key]);
      if (found !== null) return found;
    }
  }
  return null;
}

function extractReferenceLimits(detail: unknown): {
  maxReferences?: number;
  maxImageReferences?: number;
  maxVideoReferences?: number;
  maxAudioReferences?: number;
} {
  const result: {
    maxReferences?: number;
    maxImageReferences?: number;
    maxVideoReferences?: number;
    maxAudioReferences?: number;
  } = {};
  const direct = (keys: string[], setter: (value: number) => void) => {
    for (const value of findKeyValues(detail, keys)) {
      const number = numberFromValue(value);
      if (number !== null && number > 0) {
        setter(number);
        return;
      }
    }
  };
  direct(["maxReferences", "max_references", "referencesMax", "referenceLimit"], (value) => {
    result.maxReferences = value;
  });
  direct(["maxImageReferences", "max_image_references", "maxReferenceImages"], (value) => {
    result.maxImageReferences = value;
  });
  direct(["maxVideoReferences", "max_video_references", "maxReferenceVideos"], (value) => {
    result.maxVideoReferences = value;
  });
  direct(["maxAudioReferences", "max_audio_references", "maxReferenceAudios", "maxReferenceAudio"], (value) => {
    result.maxAudioReferences = value;
  });

  // 兼容 references: { max, types: [{ mediaType: "image", max: 16 }] } 或 { image: 16, video: 2 }
  const referenceObjects = findKeyValues(detail, ["references", "reference", "referenceLimits"]);
  const visitReferenceObject = (object: unknown): void => {
    if (!object || typeof object !== "object") return;
    if (Array.isArray(object)) {
      for (const item of object) visitReferenceObject(item);
      return;
    }
    const record = object as Record<string, unknown>;
    if (result.maxReferences === undefined) {
      const total = numberFromValue(record.max);
      if (total !== null && total > 0) result.maxReferences = total;
    }
    if (Array.isArray(record.types)) {
      for (const item of record.types) {
        if (!item || typeof item !== "object") continue;
        const typeRecord = item as Record<string, unknown>;
        const media = String(
          typeRecord.mediaType ?? typeRecord.type ?? typeRecord.kind ?? "",
        ).toLowerCase();
        const max = numberFromValue(typeRecord.max ?? typeRecord.maxCount ?? typeRecord.limit);
        if (max === null || max <= 0) continue;
        if (media.includes("image") && result.maxImageReferences === undefined) {
          result.maxImageReferences = max;
        }
        if (media.includes("video") && result.maxVideoReferences === undefined) {
          result.maxVideoReferences = max;
        }
        if (media.includes("audio") && result.maxAudioReferences === undefined) {
          result.maxAudioReferences = max;
        }
      }
    }
    for (const [key, value] of Object.entries(record)) {
      const lower = key.toLowerCase();
      const max = numberFromValue(value);
      if (max === null || max <= 0) continue;
      if (lower.includes("image") && result.maxImageReferences === undefined) {
        result.maxImageReferences = max;
      }
      if (lower.includes("video") && result.maxVideoReferences === undefined) {
        result.maxVideoReferences = max;
      }
      if (lower.includes("audio") && result.maxAudioReferences === undefined) {
        result.maxAudioReferences = max;
      }
    }
  };
  for (const object of referenceObjects) visitReferenceObject(object);
  return result;
}

function extractFixedCount(detail: unknown): number | null {
  for (const value of findKeyValues(detail, [
    "generateImageCount",
    "generate_image_count",
    "imageCount",
    "image_count",
    "fixedCount",
    "fixed_count",
    "outputCount",
    "output_count",
    "count",
  ])) {
    if (value && typeof value === "object") {
      const record = value as Record<string, unknown>;
      const min = numberFromValue(record.min ?? record.minimum);
      const max = numberFromValue(record.max ?? record.maximum);
      if (min !== null && max !== null && min === max && min > 1) return min;
      const fixed = numberFromValue(record.fixed ?? record.default);
      if (fixed !== null && fixed > 1) return fixed;
      continue;
    }
    const number = numberFromValue(value);
    if (number !== null && number > 1) return number;
  }
  return null;
}

function extractPromptLimit(detail: unknown): number | undefined {
  for (const value of findKeyValues(detail, [
    "maxPromptLength",
    "max_prompt_length",
    "promptMaxLength",
    "maxPrompt",
    "promptLimit",
  ])) {
    const number = numberFromValue(value);
    if (number !== null && number > 0) return number;
  }
  return undefined;
}

function extractTargetLanguages(detail: unknown): Array<{ value: string; label: string }> {
  const out: Array<{ value: string; label: string }> = [];
  const seen = new Set<string>();
  for (const item of findKeyValues(detail, ["targetLanguages", "target_languages"])) {
    if (!Array.isArray(item)) continue;
    for (const candidate of item) {
      if (!candidate || typeof candidate !== "object") continue;
      const record = candidate as Record<string, unknown>;
      const value = typeof record.value === "string" ? record.value.trim() : "";
      if (!value || seen.has(value)) continue;
      const label =
        typeof record.label === "string" && record.label.trim() ? record.label.trim() : value;
      seen.add(value);
      out.push({ value, label });
    }
  }
  return out;
}

function extractBoolean(detail: unknown, keys: string[]): boolean | undefined {
  for (const value of findKeyValues(detail, keys)) {
    if (typeof value === "boolean") return value;
    if (typeof value === "string") {
      if (value === "true") return true;
      if (value === "false") return false;
    }
    if (value && typeof value === "object") {
      const record = value as Record<string, unknown>;
      if (typeof record.supported === "boolean") return record.supported;
      if (typeof record.enabled === "boolean") return record.enabled;
    }
  }
  return undefined;
}

function normalizeNovelMediaType(rawKind: string, fallback: JimengNovelMediaType): JimengNovelMediaType {
  const lower = rawKind.trim().toLowerCase();
  if (lower.includes("image") || lower.includes("图片")) return "image";
  if (lower.includes("video") || lower.includes("视频")) return "video";
  if (lower.includes("audio") || lower.includes("音频") || lower.includes("music") || lower.includes("音乐")) {
    return "audio";
  }
  if (lower.includes("text") || lower.includes("script") || lower.includes("剧本")) return "text";
  return fallback;
}

export function normalizeJimengNovelEntry(
  raw: RawJimengNovelModelEntry,
  fallback: JimengNovelMediaType,
): JimengNovelModelEntry {
  const detail = raw.detail ?? null;
  const mediaType = normalizeNovelMediaType(raw.kind || "", fallback);
  const refs = extractReferenceLimits(detail);
  const idAndName = `${raw.modelId} ${raw.name}`;
  const audioKind =
    mediaType === "audio"
      ? /music|song|音乐|歌曲|配乐/i.test(idAndName)
        ? ("music" as const)
        : ("speech" as const)
      : undefined;
  return {
    modelId: raw.modelId.trim(),
    name: raw.name?.trim() || raw.modelId.trim(),
    kind: raw.kind || fallback,
    mediaType,
    scene: raw.scene || "",
    isDefault: Boolean(raw.isDefault),
    supportsVideoEdit: raw.supportsVideoEdit ?? null,
    resolutions: extractResolutions(detail),
    aspectRatios: extractAspectRatios(detail),
    durations: extractDurations(detail),
    ...refs,
    maxPromptLength: extractPromptLimit(detail),
    fixedCount: extractFixedCount(detail),
    audioKind,
    ...(mediaType === "audio"
      ? { targetLanguages: extractTargetLanguages(detail) }
      : {}),
    supportsFirstFrame: extractBoolean(detail, [
      "supportsFirstFrame",
      "supportsFirstLast",
      "firstFrame",
      "firstLastFrame",
      "supportsImageToVideoFirstLast",
    ]),
    vipRequired: extractBoolean(detail, ["vipRequired", "vipOnly", "vip"]),
    modes: uniqueStrings(
      findKeyValues(detail, ["modes", "supportedModes", "mode", "taskTypes", "tasks"]).flatMap(
        flattenStrings,
      ),
    ),
    detail,
  };
}

export function normalizeJimengNovelCatalog(
  raw: RawJimengNovelModelCatalog,
): JimengNovelModelCatalog {
  return {
    cliVersion: raw.cliVersion ?? "",
    fetchedAt: raw.fetchedAt ?? 0,
    image: (raw.image ?? []).map((item) => normalizeJimengNovelEntry(item, "image")),
    video: (raw.video ?? []).map((item) => normalizeJimengNovelEntry(item, "video")),
    audio: (raw.audio ?? []).map((item) => normalizeJimengNovelEntry(item, "audio")),
    text: (raw.text ?? []).map((item) => normalizeJimengNovelEntry(item, "text")),
  };
}

export async function fetchJimengNovelModelCatalog(
  executable: string,
  forceRefresh = false,
): Promise<JimengNovelModelCatalog> {
  requireDesktop();
  const raw = await invoke<RawJimengNovelModelCatalog>("jimeng_novel_model_catalog", {
    executable,
    forceRefresh,
  });
  return normalizeJimengNovelCatalog(raw);
}

/* ── 生成 ─────────────────────────────────────────────────────────────────── */

export interface JimengNovelImageRequest {
  executable: string;
  prompt: string;
  model: string;
  aspectRatio?: string;
  resolution?: string;
  count?: number;
  generateImageCount?: number;
  referenceImages?: string[];
}

/** 返回 JSON 路径数组字符串（单图也会是数组）。 */
export async function generateJimengNovelImage(request: JimengNovelImageRequest): Promise<string> {
  requireDesktop();
  return await invoke<string>("generate_jimeng_novel_image", { request });
}

export interface JimengNovelVideoRequest {
  executable: string;
  prompt: string;
  model: string;
  duration?: number;
  aspectRatio?: string;
  resolution?: string;
  referenceImages?: string[];
  referenceVideos?: string[];
  referenceAudio?: string[];
}

export async function generateJimengNovelVideo(request: JimengNovelVideoRequest): Promise<string> {
  requireDesktop();
  return await invoke<string>("generate_jimeng_novel_video", { request });
}

export interface JimengNovelAudioRequest {
  executable: string;
  prompt: string;
  model: string;
  referenceImages?: string[];
  referenceVideos?: string[];
  referenceAudio?: string[];
  speaker?: string;
  parameters?: Record<string, unknown>;
  /** 结果节点上的生成标识，用于闪退重启后按任务号续查。 */
  generationToken?: string;
}

export async function generateJimengNovelAudio(request: JimengNovelAudioRequest): Promise<string> {
  requireDesktop();
  return await invoke<string>("generate_jimeng_novel_audio", { request });
}

export interface JimengNovelAudioRecovery {
  status: "running" | "succeeded" | "failed";
  path: string | null;
  message: string | null;
}

/** 重启后按生成标识续查原即梦短剧任务（只查不重新提交）。 */
export async function recoverJimengNovelAudio(
  generationToken: string,
): Promise<JimengNovelAudioRecovery> {
  requireDesktop();
  return await invoke<JimengNovelAudioRecovery>("recover_jimeng_novel_audio", {
    token: generationToken,
  });
}