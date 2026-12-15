import type { RunningHubApp, RunningHubAppInput, RunningHubAppInputKind } from "./runningHubApps";

/**
 * 从平台「API 调用」面板复制的 curl 里，把应用**还原成一条目录记录**。
 *
 * 平台没有公开的 schema 接口（`/openapi/v2/ai-app/*` 全是 `PARAMS_INVALID`，
 * 页面自己调的 `generateApiCallUrl` 又只在登录态可用），但那份 curl 本身信息很全：
 *
 *   - `nodeId` + `fieldName` → 提交必需的两项；
 *   - `description` → 中文标签（平台作者写的，比字段名可读得多）；
 *   - `fieldValue` 的**示例值** → 能推断控件类型（.mp4 = 视频、true/false = 开关、纯数字 = 数值）；
 *   - `fieldData` 里的 `["COMBO", {options, default}]` → 直接还原下拉的全部选项和默认值。
 *
 * 所以「用户粘一份 curl 就能加一个应用」是可行的，而且不需要用户理解节点号。
 */
export interface ParsedAppInput extends RunningHubAppInput {
  /** 平台给的原始说明 —— 自动导入时用来生成提示文案。 */
  sourceDescription?: string;
}

export interface ParsedRunningHubApp {
  appId: string;
  inputs: ParsedAppInput[];
  /** 推断产物类型：有视频素材 → 视频；只有音频 → 音频；否则按图片。 */
  output: "image" | "video" | "audio";
  category: RunningHubApp["category"];
  /** 解析过程中的提示（例如「没识别到上传素材」）。 */
  warnings: string[];
}

/** 平台 curl 里的单项。 */
interface RawNodeInfo {
  nodeId?: string | number;
  fieldName?: string;
  fieldValue?: unknown;
  fieldData?: string;
  description?: string;
}

const MEDIA_EXTENSIONS: Record<string, RunningHubAppInputKind> = {
  mp4: "video",
  mov: "video",
  webm: "video",
  mkv: "video",
  avi: "video",
  mp3: "audio",
  wav: "audio",
  m4a: "audio",
  aac: "audio",
  flac: "audio",
  ogg: "audio",
  png: "image",
  jpg: "image",
  jpeg: "image",
  webp: "image",
  bmp: "image",
};

/** 纯数字（含小数、负号），且不像年份/ID 那种串。 */
function isNumericString(value: string): boolean {
  if (!/^-?\d+(\.\d+)?$/.test(value)) return false;
  return value.replace(/[^\d]/g, "").length <= 6;
}

/** 从 curl 文本里抠出 `--data-raw` 后面的那段 JSON；没有就退回「整段里的第一个 JSON 对象」。 */
export function extractCurlJsonBody(text: string): string | null {
  const dataIndex = text.indexOf("--data-raw");
  const searchFrom = dataIndex >= 0 ? text.slice(dataIndex) : text;
  const first = searchFrom.indexOf("{");
  const last = searchFrom.lastIndexOf("}");
  if (first < 0 || last <= first) return null;
  return searchFrom.slice(first, last + 1);
}

/** 从 curl / 详情页链接里取 webappId。 */
export function extractAppId(text: string): string | null {
  const hit =
    text.match(/run\/ai-app\/(\d{6,})/) ??
    text.match(/ai-detail\/(\d{6,})/) ??
    text.match(/["']webappId["']\s*:\s*["']?(\d{6,})/);
  return hit ? hit[1] : null;
}

/**
 * `4倍放大开关（开启放大4倍关闭放大两倍）` → 标签 `4倍放大开关` + 提示 `开启放大4倍关闭放大两倍`。
 *
 * 平台两种括号都用：圆括号（`（…）`/`(…)`）和方头括号（`【…】`）。漏了后者会把
 * 「视频上传【自动匹配时长、帧率信息】」整串当成标签，卡片上就变成一个长句子。
 */
function splitLabelAndHint(description: string | undefined, fallback: string): { label: string; hint?: string } {
  const text = (description ?? "").trim();
  if (!text) return { label: fallback };
  const bracket = text.match(/^(.+?)[（(【](.+?)[）)】]$/);
  if (bracket) {
    return { label: bracket[1].trim() || fallback, hint: bracket[2].trim() || undefined };
  }
  return { label: text };
}

/** 解析 `["COMBO", {options, default, multiselect}]`。 */
function parseCombo(fieldData: string | undefined): { options: string[]; defaultValue?: string } | null {
  if (!fieldData) return null;
  try {
    const parsed: unknown = JSON.parse(fieldData);
    if (!Array.isArray(parsed) || parsed[0] !== "COMBO") return null;
    const spec = parsed[1] as { options?: unknown; default?: unknown } | undefined;
    const options = Array.isArray(spec?.options)
      ? spec!.options.filter((item): item is string => typeof item === "string")
      : [];
    if (options.length === 0) return null;
    return {
      options,
      defaultValue: typeof spec?.default === "string" ? spec.default : undefined,
    };
  } catch {
    return null;
  }
}

/**
 * 把平台的一项 nodeInfo 推断成表单控件。
 *
 * 顺序是有讲究的：**先看枚举**（有 options 就是下拉，示例值再像数字也不能当数值），
 * 再看素材扩展名，最后才按「true/false → 开关」「纯数字 → 数值」「长文本 → 多行」。
 */
export function inferInput(item: RawNodeInfo): ParsedAppInput | null {
  const nodeId = String(item.nodeId ?? "").trim();
  const fieldName = (item.fieldName ?? "").trim();
  if (!nodeId || !fieldName) return null;

  const rawValue = typeof item.fieldValue === "string" ? item.fieldValue : String(item.fieldValue ?? "");
  const value = rawValue.trim();
  const { label, hint } = splitLabelAndHint(item.description, fieldName);
  // key 用 `节点号_字段名`：同一个应用里 fieldName 可能重名（如两个节点的 value），
  // nodeId 前缀保证唯一；纯数字开头不能做 key 之外的东西，这里只当字符串用。
  const key = `${nodeId}_${fieldName}`;
  const base = { key, label, nodeId, fieldName, required: true, hint, sourceDescription: item.description };

  const combo = parseCombo(item.fieldData);
  if (combo) {
    return {
      ...base,
      kind: "select",
      defaultValue: combo.defaultValue ?? value ?? combo.options[0],
      options: combo.options.map((option) => ({ value: option, label: option })),
    };
  }

  const extension = value.split(".").pop()?.toLowerCase() ?? "";
  const mediaKind = MEDIA_EXTENSIONS[extension];
  if (mediaKind) {
    return {
      ...base,
      kind: mediaKind,
      hint: hint ?? "本地文件会先传到平台再执行",
    };
  }

  if (value === "true" || value === "false") {
    return {
      ...base,
      kind: "select",
      defaultValue: value,
      options: [
        { value: "true", label: "开" },
        { value: "false", label: "关" },
      ],
      hint: hint ?? `原始字段 ${fieldName}，取值 true / false`,
    };
  }

  if (isNumericString(value)) {
    // curl 里没有上下限，所以不给滑块（滑块没有范围就没法拖），留输入框。
    return {
      ...base,
      kind: "number",
      defaultValue: value,
      hint: hint ?? "原始示例值：" + value,
    };
  }

  if (value.length > 80 || value.includes("\n")) {
    return { ...base, kind: "textarea", defaultValue: value };
  }

  if (!value) {
    // 空示例值无从推断，退成单行文本 —— 用户自己在详情页里还能改。
    return { ...base, kind: "text", defaultValue: "" };
  }

  return {
    ...base,
    kind: value.length > 30 ? "textarea" : "text",
    defaultValue: value,
    hint: hint ?? `示例值：${value}`,
  };
}

/**
 * 解析一份 curl（或裸 JSON），产出可以直接入库的应用草稿。
 *
 * 失败时抛错并带上原因 —— 用户粘错东西是最常见的失败，报错要能指出「差在哪」。
 */
export function parseRunningHubAppCurl(text: string): ParsedRunningHubApp {
  const raw = text.trim();
  if (!raw) throw new Error("请先粘贴应用详情页「API 调用」里的 curl");

  const appId = extractAppId(raw);
  if (!appId) throw new Error("没找到应用 ID —— 请确认粘贴的是 /openapi/v2/run/ai-app/<数字> 那段");

  const jsonText = extractCurlJsonBody(raw);
  if (!jsonText) throw new Error("没找到请求体 JSON —— 请从 curl 的 --data-raw 开始整段复制");

  let payload: unknown;
  try {
    payload = JSON.parse(jsonText);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`请求体不是合法 JSON（${reason}）—— 常见原因是复制时漏了结尾的 }`);
  }

  const list = (payload as { nodeInfoList?: unknown }).nodeInfoList;
  if (!Array.isArray(list) || list.length === 0) {
    throw new Error(
      "这份请求体里没有 nodeInfoList —— 平台没给这个应用配 API 参数，或者复制时只选了前半段",
    );
  }

  const inputs: ParsedAppInput[] = [];
  const seenKeys = new Set<string>();
  for (const item of list) {
    const parsed = inferInput(item as RawNodeInfo);
    if (!parsed) continue;
    let key = parsed.key;
    let suffix = 2;
    while (seenKeys.has(key)) key = `${parsed.key}_${suffix++}`;
    seenKeys.add(key);
    inputs.push({ ...parsed, key });
  }
  if (inputs.length === 0) {
    throw new Error("nodeInfoList 里没有可用的 nodeId + fieldName —— 检查是不是复制到了其他应用的内容");
  }

  const kinds = inputs.map((input) => input.kind);
  const output: ParsedRunningHubApp["output"] = kinds.includes("video")
    ? "video"
    : kinds.includes("audio")
      ? "audio"
      : "image";
  const category: RunningHubApp["category"] =
    output === "video" ? "视频" : output === "audio" ? "音频" : "图像";

  const warnings: string[] = [];
  if (!kinds.some((kind) => kind === "video" || kind === "audio" || kind === "image")) {
    warnings.push("没识别到上传素材 —— 这个应用可能不需要你传文件，运行时留意一下");
  }

  return { appId, inputs, output, category, warnings };
}

/** 把解析结果补成一条完整的目录记录（标题/封面由调用方从详情页取，取不到就用占位）。 */
export function buildAppFromCurl(
  parsed: ParsedRunningHubApp,
  meta: { title?: string; subtitle?: string; cover?: string } = {},
): RunningHubApp {
  const title = meta.title?.trim() || `应用 ${parsed.appId.slice(-6)}`;
  return {
    id: parsed.appId,
    title,
    subtitle: meta.subtitle?.trim() || "从 curl 导入的自定义应用",
    category: parsed.category,
    output: parsed.output,
    badges: ["自定义"],
    cover: meta.cover,
    accent: { from: "#1f2937", to: "#374151" },
    detailUrl: `https://www.runninghub.cn/ai-detail/${parsed.appId}`,
    inputs: parsed.inputs,
  };
}
