/**
 * 知鸟AI · Suno 音乐链路（`music` 模型）协议模块。
 *
 * 事实来源（2026-11-18 复核）：
 *   - `GET https://cuai.token6688.com/v1/logical-models` → `models[].param_schema`
 *     是**权威字段表**（`music` 卡已扩到 25 个字段 / 19 个 operation）
 *   - `GET https://cuai.token6688.com/openapi.json` → 端点契约
 *   - `POST /api/v1/model-runtime/dry-run` → **¥0** 校验信封与路由（未打厂商、不计费），
 *     用它确认过 `operation`、`params.prompt`、`mode=instrumental` 的真实映射
 *   - 无 key 探测：`/v1/audio/speech` `401` ✓、`/v1/audio/speech/async` `401` ✓、
 *     `GET /v1/tasks/{id}` `401` ✓；`/v1/audio/music` **`404`** ✗
 *
 * 两代实现各踩过一个坑，都记在这里：
 *   1. 早期走**不存在的** `/v1/audio/music` + 字子动画的 `metadata{...}` 信封 → 404。
 *   2. 之后改到 `/v1/audio/speech/async` + 顶层扁平字段（`model/input/operation`）——
 *      端点确实存在，但它**固定按语音合成处理**，与 `operation` 无关 →
 *      `HTTP 400 params.voice is required for speech`（App 1.2.64 用户实际踩到）。
 *      现在统一走 `/api/v1/model-runtime/invoke` 信封，见 `SUNO_INVOKE_PATH`。
 *
 * 与 MiniMax 链路的三处关键差异：
 *   1. **异步**。Suno 出歌中位 60–120 秒：提交拿 `task_id`（信封音频模态恒异步），
 *      再 `GET /v1/tasks/{task_id}` 轮询到终态取 CDN URL。
 *   2. **没有 `voice` 字段**。声线由 `vocal_gender`(`auto|m|f`) 控制，音色由
 *      `style` 风格标签间接影响。旧 UI 给的「演唱音色」下拉平台根本不认。
 *   3. **没有 `music_length_ms`**。曲长由 `duration`(10–360 秒) 指定，且只在
 *      有歌词或纯器乐时生效（那是另一套字段，别混进来）。
 *
 * 计费：按次 ⚡0.171429（`per_request`，与提交次数挂钩，与时长/字符无关）。
 */

/** 平台侧模型名。**必须精确匹配** —— 见下方 `resolveSunoMusicOperation` 的顺序说明。 */
export const SUNO_MUSIC_MODEL = "music";

/**
 * 音乐生成走平台的**统一调用入口**：`{model_id, modality, operation, params}` 信封。
 *
 * 🔴 **绝不要把音乐请求发到 `/v1/audio/speech` 或 `/v1/audio/speech/async`**。
 * 那条路径固定按「语音合成」处理，与 `operation` 传什么无关 —— 响应就是
 * `HTTP 400 params.voice is required for speech`（App 1.2.64 用户实际踩到）。
 * 语音合成（TTS）才走 `/v1/audio/speech(/async)`；音乐卡用本常量 + `operation`。
 *
 * 同一入口还支持 `extend / cover / upload_cover / lyrics / stems / stems_all / mp4 /
 * concat` 等全部音乐操作，是这条链路唯一的正确入口。
 */
export const SUNO_INVOKE_PATH = "/api/v1/model-runtime/invoke";
/** 音乐卡在统一入口里的模态（`chat / image / video / audio`）。 */
export const SUNO_INVOKE_MODALITY = "audio";

/** 网关统一的任务查询端点（与提交路径不同，别拼成 `/v1/audio/speech/{id}`）。 */
export function resolveSunoTaskPath(taskId: string): string {
  return `/v1/tasks/${encodeURIComponent(taskId)}`;
}

/**
 * 免费前置校验端点（同信封，¥0，不打厂商、不冻结、不计费）。
 *
 * 用它做一件事：确认**源音频真的会被发出去**。平台的路由由渠道决定，而渠道的
 * 字段映射各有各的残缺 —— 2026-11-18 实测 `upload_cover` 在 `music@APM:default`
 * 与 `music@MXH:default` 上都被映射成「纯生成」，`cover_audio_url` 被静默丢弃。
 * 那种情况下提交会扣费、却出一首全新的歌（不是翻唱），用户完全看不出原因。
 */
export const SUNO_DRY_RUN_PATH = "/api/v1/model-runtime/dry-run";

/**
 * dry-run 的 `wire` 里是否出现了源音频 —— 即「这条渠道真的把源发出去了」。
 *
 * 上游可能 re-host / 改写 URL，所以不比对整串，而是逐级放宽：
 * 完整 URL → host → 路径 → 文件名（≥6 字符）。任一命中即认为带上了。
 * `wire` 缺失时返回 `false`：拿不到证据就不该替平台担保。
 */
export function sunoDryRunCarriesSource(payload: unknown, sourceUrl: string): boolean {
  const url = sourceUrl.trim();
  if (!url) return false;
  const wire = (payload as { wire?: unknown } | null | undefined)?.wire;
  if (!wire) return false;
  const text = typeof wire === "string" ? wire : JSON.stringify(wire);
  if (!text) return false;
  const candidates = new Set<string>([url]);
  try {
    const parsed = new URL(url);
    candidates.add(parsed.host);
    const path = parsed.pathname.replace(/^\/+/, "");
    if (path.length >= 4) candidates.add(path);
    const file = path.split("/").pop() ?? "";
    if (file.length >= 6) candidates.add(file);
  } catch {
    // 不是合法 URL（手填的奇怪字符串）就只比原串。
  }
  return Array.from(candidates).some((candidate) => candidate.length > 0 && text.includes(candidate));
}

/**
 * dry-run 的预览是否**已被平台打码**。
 *
 * 2026-12 起平台把信封里的真实字段换成了 `upstream_field_N`、URL 换成
 * `https://<upstream>/<upstream-native-api>` 这类占位符，并在
 * `reference_prep_note` 里明确写着「不要用 dry-run 判断参考素材是否生效」。
 * 一旦打码，`wire` 里就永远搜不到源音频 —— 再拿它当「平台丢了源」的证据会误杀。
 */
export function isSunoDryRunRedacted(payload: unknown): boolean {
  const wire = (payload as { wire?: unknown } | null | undefined)?.wire;
  if (!wire || typeof wire !== "object") return false;
  const record = wire as { body?: unknown; url?: unknown };
  const bodyText = typeof record.body === "string" ? record.body : JSON.stringify(record.body ?? "");
  if (/upstream_field_\d+/.test(bodyText)) return true;
  const url = typeof record.url === "string" ? record.url : "";
  return /<[a-z][a-z0-9-]*>/i.test(url);
}

/**
 * 源音频到底有没有被发出去 —— **三态**，不是布尔。
 *
 *   - `carried`：wire 里能搜到源（老版本平台，预览是真实请求体）；
 *   - `missing`：wire 可读且明确没有源 —— 这时才该拦下来；
 *   - `unknown`：预览被打码，看不出来 —— 不能据此判死，否则会把好好的提交拦掉。
 */
export type SunoSourceVerdict = "carried" | "missing" | "unknown";

export function sunoDryRunSourceVerdict(payload: unknown, sourceUrl: string): SunoSourceVerdict {
  if (!sourceUrl.trim()) return "unknown";
  if (isSunoDryRunRedacted(payload)) return "unknown";
  return sunoDryRunCarriesSource(payload, sourceUrl) ? "carried" : "missing";
}

/** 文档「建议每 3 秒轮询一次」。 */
export const SUNO_POLL_INTERVAL_MS = 3000;
/** 平台的 `max_prompt_chars`。 */
export const SUNO_MAX_PROMPT_CHARS = 5000;
/** 按次计费单价（⚡，即 USD）。 */
export const SUNO_MUSIC_UNIT_PRICE = 0.171429;
/** 平台原始计费单位：1e-6 USD / 次。 */
export const SUNO_MUSIC_UNIT_PRICE_MICRO_USD = 171429;

// ---------------------------------------------------------------------------
// operation（8 种，照抄 param_schema 的 enum 与顺序）
// ---------------------------------------------------------------------------

export type SunoOperation =
  | "generate"
  | "extend"
  | "upload_extend"
  | "cover"
  | "upload_cover"
  | "lyrics"
  | "stems"
  | "stems_all"
  | "mp4"
  | "concat"
  | "persona"
  | "inspo"
  | "add_vocals"
  | "add_instrumental"
  | "sample"
  | "import"
  | "add_stem"
  | "replace_section"
  | "mashup";

/**
 * 顺序照抄 `param_schema.operation.enum`（2026-11-18 复核：19 个操作）。
 *
 * 本应用登记**已落地 UI/链路的 19 个**（平台 enum 的全量）。
 *
 * `persona`（存为歌手音色）产出的是 **persona_id 文本**，不产媒体 —— 它不在生成
 * 下拉里出现（见 `SUNO_MEDIA_OPERATIONS`），由「存为歌手音色」按钮单独驱动。
 */
export const SUNO_OPERATIONS: SunoOperation[] = [
  "generate",
  "extend",
  "upload_extend",
  "cover",
  "upload_cover",
  "lyrics",
  "stems",
  "stems_all",
  "mp4",
  "concat",
  "persona",
  "inspo",
  "add_vocals",
  "add_instrumental",
  "sample",
  "import",
  "add_stem",
  "replace_section",
  "mashup",
];

export const SUNO_DEFAULT_OPERATION: SunoOperation = "generate";

/** 该操作消费哪个「源 clip」字段；`null` = 不吃已生成的曲子（纯生成）。 */
export type SunoClipSource = "clip_id" | "continue_clip_id" | "cover_clip_id" | null;

/**
 * 该操作消费哪个「源音频 URL」字段；`null` = 不需要上传音频。
 *
 * `upload_cover` 是**唯一不依赖 clip 的源**：它吃一段公网可直接下载的音频
 * （`cover_audio_url`，mp3/wav/m4a，建议 ≤8 分钟）。本地文件必须先换成公网直链，
 * 换算在 `generateSunoMusic` 里做（`uploadZhiniaoReferenceAsset`）。
 */
export type SunoAudioUrlSource = "cover_audio_url" | "audio_url" | "audio_urls" | null;

/** 单个操作要不要源音频，用哪个字段 —— 与 `clipSource` 并列，互斥。 */
export interface SunoOperationSpec {
  /** 源 clip 字段名，`null` 表示不需要。 */
  clipSource: SunoClipSource;
  /** 源音频 URL 字段名，`null` 表示不需要。 */
  audioUrlSource: SunoAudioUrlSource;
  /** 是否需要 `input`（主题 / 描述）。 */
  needsPrompt: boolean;
  /** `version` / `mode` / `style` / `lyrics` / `title` / `vocal_gender` / `negative_tags` 是否生效。 */
  usesSongParams: boolean;
  /** 产出物类型。`mp4` 出的是**视频文件**，不是音频。 */
  output: "audio" | "video" | "text";
  /** 是否产出多条音轨（分离类当前只落第一条，见 `extractSunoFileUrls`）。 */
  multiTrack: boolean;
}

/**
 * 每个 operation 吃什么字段 —— 逐条对照 `param_schema.*.description`：
 *   - `clip_id`:        "operation=stems/stems_all/mp4/concat 必填"
 *   - `continue_clip_id`+`continue_at`: "operation=extend 必填 / 可选"
 *   - `cover_clip_id`:  "operation=cover 必填"
 *   - `cover_audio_url`:"operation=upload_cover 必填: 公网可直接下载的音频地址
 *                        (mp3/wav/m4a, 建议不超过 8 分钟); 非纯音乐模式须同时给 lyrics"
 *   - `lyrics`:         "operation=lyrics 需 prompt"（写出歌词**文本**，不产音频）
 */
export const SUNO_OPERATION_SPECS: Record<SunoOperation, SunoOperationSpec> = {
  generate: {
    clipSource: null,
    audioUrlSource: null,
    needsPrompt: true,
    usesSongParams: true,
    output: "audio",
    multiTrack: false,
  },
  extend: {
    clipSource: "continue_clip_id",
    audioUrlSource: null,
    needsPrompt: false,
    usesSongParams: true,
    output: "audio",
    multiTrack: false,
  },
  cover: {
    clipSource: "cover_clip_id",
    audioUrlSource: null,
    needsPrompt: true,
    usesSongParams: true,
    output: "audio",
    multiTrack: false,
  },
  // 平台 2026-11 起放开「上传自己的音频翻唱」：源不再必须是平台内的 clip。
  // `needsPrompt: false` —— 平台只要求 `cover_audio_url`（歌曲模式另需 lyrics）。
  upload_cover: {
    clipSource: null,
    audioUrlSource: "cover_audio_url",
    needsPrompt: false,
    usesSongParams: true,
    output: "audio",
    multiTrack: false,
  },
  lyrics: {
    clipSource: null,
    audioUrlSource: null,
    needsPrompt: true,
    usesSongParams: false,
    output: "text",
    multiTrack: false,
  },
  stems: {
    clipSource: "clip_id",
    audioUrlSource: null,
    needsPrompt: false,
    usesSongParams: false,
    output: "audio",
    multiTrack: true,
  },
  stems_all: {
    clipSource: "clip_id",
    audioUrlSource: null,
    needsPrompt: false,
    usesSongParams: false,
    output: "audio",
    multiTrack: true,
  },
  mp4: {
    clipSource: "clip_id",
    audioUrlSource: null,
    needsPrompt: false,
    usesSongParams: false,
    output: "video",
    multiTrack: false,
  },
  // 存为歌手音色: 吃一条已生成的曲子, 产出 persona_id(在 texts[0])。
  // 它不产生任何媒体, 也不需要主题/风格 —— 所以 usesSongParams=false。
  persona: {
    clipSource: "clip_id",
    audioUrlSource: null,
    needsPrompt: false,
    usesSongParams: false,
    output: "text",
    multiTrack: false,
  },
  concat: {
    clipSource: "clip_id",
    audioUrlSource: null,
    needsPrompt: false,
    usesSongParams: false,
    output: "audio",
    multiTrack: false,
  },
  // 上传续写: 吃一段上传音频 + 从第几秒接（continue_at 必填），不用 clip。
  upload_extend: {
    clipSource: null,
    audioUrlSource: "audio_url",
    needsPrompt: false,
    usesSongParams: true,
    output: "audio",
    multiTrack: false,
  },
  // 参考音频生成新歌: 吃 1–4 段音频，不读 clip。
  inspo: {
    clipSource: null,
    audioUrlSource: "audio_urls",
    needsPrompt: true,
    usesSongParams: true,
    output: "audio",
    multiTrack: false,
  },
  // 给伴奏加人声 / 给人声加伴奏 / 截一段扩写: 都吃 clip。
  add_vocals: {
    clipSource: "clip_id",
    audioUrlSource: null,
    needsPrompt: false,
    usesSongParams: true,
    output: "audio",
    multiTrack: false,
  },
  add_instrumental: {
    clipSource: "clip_id",
    audioUrlSource: null,
    needsPrompt: false,
    usesSongParams: true,
    output: "audio",
    multiTrack: false,
  },
  sample: {
    clipSource: "clip_id",
    audioUrlSource: null,
    needsPrompt: false,
    usesSongParams: true,
    output: "audio",
    multiTrack: false,
  },
  // 加一条音轨: 在已有作品上加一件乐器（风格字段写「加什么」）。
  add_stem: {
    clipSource: "clip_id",
    audioUrlSource: null,
    needsPrompt: false,
    usesSongParams: true,
    output: "audio",
    multiTrack: false,
  },
  // 重写某一段: clip + 起止秒 + 替换段的新歌词。
  replace_section: {
    clipSource: "clip_id",
    audioUrlSource: null,
    needsPrompt: false,
    usesSongParams: false,
    output: "audio",
    multiTrack: false,
  },
  // 两首混搭: clip + 第二首 clip。
  mashup: {
    clipSource: "clip_id",
    audioUrlSource: null,
    needsPrompt: false,
    usesSongParams: false,
    output: "audio",
    multiTrack: false,
  },
  // 导入音频: 把一段音频换成平台内的 clip 引用（结果在 texts[0]），不产媒体。
  import: {
    clipSource: null,
    audioUrlSource: "audio_url",
    needsPrompt: false,
    usesSongParams: false,
    output: "text",
    multiTrack: false,
  },
};

/**
 * 产出**媒体**的操作 —— 这是音乐页下拉里的 7 项。
 *
 * `lyrics` 单独摘出去：它的产出是歌词**文本**而不是音频/视频，做成「AI 写词」按钮
 * 挂在歌词框旁边（结果回填歌词框）才符合它的语义。混进下拉会让「生成」按钮
 * 在一个产出文本的操作上返回「媒体路径」。
 *
 * 必须定义在 `SUNO_OPERATION_SPECS` **之后** —— 它在模块初始化时就要读那张表。
 */
export const SUNO_MEDIA_OPERATIONS: SunoOperation[] = SUNO_OPERATIONS.filter(
  (operation) => SUNO_OPERATION_SPECS[operation].output !== "text",
);

/** operation 在 UI 上的名字（i18n key）。 */
export const SUNO_OPERATION_LABEL_KEYS: Record<SunoOperation, string> = {
  generate: "node.audioGen.suno.operations.generate",
  extend: "node.audioGen.suno.operations.extend",
  cover: "node.audioGen.suno.operations.cover",
  upload_cover: "node.audioGen.suno.operations.uploadCover",
  lyrics: "node.audioGen.suno.operations.lyrics",
  stems: "node.audioGen.suno.operations.stems",
  stems_all: "node.audioGen.suno.operations.stemsAll",
  mp4: "node.audioGen.suno.operations.mp4",
  persona: "node.audioGen.suno.operations.persona",
  upload_extend: "node.audioGen.suno.operations.uploadExtend",
  inspo: "node.audioGen.suno.operations.inspo",
  add_vocals: "node.audioGen.suno.operations.addVocals",
  add_instrumental: "node.audioGen.suno.operations.addInstrumental",
  sample: "node.audioGen.suno.operations.sample",
  import: "node.audioGen.suno.operations.import",
  add_stem: "node.audioGen.suno.operations.addStem",
  replace_section: "node.audioGen.suno.operations.replaceSection",
  mashup: "node.audioGen.suno.operations.mashup",
  concat: "node.audioGen.suno.operations.concat",
};

/** operation 的一句说明（i18n key），对应 param_schema 的 `options[].description`。 */
export const SUNO_OPERATION_HINT_KEYS: Record<SunoOperation, string> = {
  generate: "node.audioGen.suno.operationHints.generate",
  extend: "node.audioGen.suno.operationHints.extend",
  cover: "node.audioGen.suno.operationHints.cover",
  upload_cover: "node.audioGen.suno.operationHints.uploadCover",
  lyrics: "node.audioGen.suno.operationHints.lyrics",
  stems: "node.audioGen.suno.operationHints.stems",
  stems_all: "node.audioGen.suno.operationHints.stemsAll",
  mp4: "node.audioGen.suno.operationHints.mp4",
  concat: "node.audioGen.suno.operationHints.concat",
  persona: "node.audioGen.suno.operationHints.persona",
  upload_extend: "node.audioGen.suno.operationHints.uploadExtend",
  inspo: "node.audioGen.suno.operationHints.inspo",
  add_vocals: "node.audioGen.suno.operationHints.addVocals",
  add_instrumental: "node.audioGen.suno.operationHints.addInstrumental",
  sample: "node.audioGen.suno.operationHints.sample",
  import: "node.audioGen.suno.operationHints.import",
  add_stem: "node.audioGen.suno.operationHints.addStem",
  replace_section: "node.audioGen.suno.operationHints.replaceSection",
  mashup: "node.audioGen.suno.operationHints.mashup",
};

/**
 * 判定某个模型是否走 Suno 协议。
 *
 * **精确匹配**是有意的：`music-2.6` / `suno-v3` 这类名字在字子动画、FHL 上是
 * **另一套协议**（`metadata{lyrics_text, music_length_ms}` / OpenAI 兼容），
 * 靠 `/(?:music|suno)/` 这种宽匹配会把它们误判进 Suno 链路。
 * 知鸟的 Suno 模型 id 就是裸的 `music`，所以只认它。
 */
export function resolveSunoMusicOperation(model: string | undefined): SunoOperation | null {
  const normalized = (model ?? "").trim().toLowerCase();
  if (!normalized) return null;
  if (normalized !== SUNO_MUSIC_MODEL && normalized !== "suno") return null;
  return SUNO_DEFAULT_OPERATION;
}

/** 该模型是不是 Suno 协议的模型。 */
export function isSunoMusicModel(model: string | undefined): boolean {
  return resolveSunoMusicOperation(model) !== null;
}

// ---------------------------------------------------------------------------
// 参数枚举（照抄 param_schema 的 enum / options，不要自己编档位）
// ---------------------------------------------------------------------------

/** `version` —— 官方自 2026-09-09 起只提供 V6 系列，v5/v4.5 是渠道专供旧引擎。 */
export const SUNO_VERSIONS = ["chirp-v6", "chirp-v6-wild", "chirp-v6-mini", "chirp-v5", "chirp-v4-5"] as const;
export const SUNO_DEFAULT_VERSION = "chirp-v6";

/**
 * 「稳定优先」对应的两档 —— 开 = 标准 v6（结构稳、少跑偏），关 = v6 Wild（更奔放）。
 *
 * 面板上那个盾牌按钮只是这两个版本的快捷开关，不另做一个平台不认的字段：
 * `param_schema.version.options` 里 v6 写的是「标准」、v6 Wild 写的是「风格更奔放,
 * 仅个别渠道支持」—— 正好对上「稳定优先」这个语义。
 */
export const SUNO_STABLE_VERSION = "chirp-v6";
export const SUNO_WILD_VERSION = "chirp-v6-wild";

export const SUNO_VERSION_LABEL_KEYS: Record<string, string> = {
  "chirp-v6": "node.audioGen.suno.versions.v6",
  "chirp-v6-wild": "node.audioGen.suno.versions.v6Wild",
  "chirp-v6-mini": "node.audioGen.suno.versions.v6Mini",
  "chirp-v5": "node.audioGen.suno.versions.v5",
  "chirp-v4-5": "node.audioGen.suno.versions.v4_5",
};

/**
 * `sample_rate` —— 输出采样率，两档（照抄 `param_schema.sample_rate.enum`）。
 * 平台注明「仅部分渠道支持，其他渠道忽略此参数、按各自默认输出」，所以是个愿望值，
 * 不支持也不会失败。
 */
export const SUNO_SAMPLE_RATES = ["44100", "48000"] as const;
export type SunoSampleRate = (typeof SUNO_SAMPLE_RATES)[number];
export const SUNO_DEFAULT_SAMPLE_RATE: SunoSampleRate = "48000";

export const SUNO_SAMPLE_RATE_LABEL_KEYS: Record<SunoSampleRate, string> = {
  "44100": "node.audioGen.suno.sampleRates.cd",
  "48000": "node.audioGen.suno.sampleRates.hq",
};

/** `bitrate` —— 输出码率，三档（照抄 `param_schema.bitrate.enum`，平台值是字符串）。 */
export const SUNO_BITRATES = ["128000", "192000", "256000"] as const;
export type SunoBitrate = (typeof SUNO_BITRATES)[number];
export const SUNO_DEFAULT_BITRATE: SunoBitrate = "256000";

/** `persona_name` 的长度上限 —— `param_schema` 原文「1–50 个字符」。 */
export const SUNO_PERSONA_NAME_MAX = 50;

/** `duration` —— 目标时长(秒)，平台区间 10–360，且只在 `generate` 下有效。 */
export const SUNO_DURATION_MIN = 10;
export const SUNO_DURATION_MAX = 360;
/** 下拉里的常用档；也允许手填任意 10–360 的整数。 */
export const SUNO_DURATION_PRESETS = [30, 60, 90, 120, 180, 240] as const;

/** `mode` —— 歌曲(含人声) / 纯音乐(器乐)。 */
export const SUNO_MODES = ["song", "instrumental"] as const;
export type SunoMode = (typeof SUNO_MODES)[number];
export const SUNO_DEFAULT_MODE: SunoMode = "song";

export const SUNO_MODE_LABEL_KEYS: Record<SunoMode, string> = {
  song: "node.audioGen.suno.modes.song",
  instrumental: "node.audioGen.suno.modes.instrumental",
};

/** `vocal_gender` —— **仅 song 模式有效**（param_schema 原文）。 */
export const SUNO_VOCAL_GENDERS = ["auto", "m", "f"] as const;
export type SunoVocalGender = (typeof SUNO_VOCAL_GENDERS)[number];
export const SUNO_DEFAULT_VOCAL_GENDER: SunoVocalGender = "auto";

export const SUNO_VOCAL_GENDER_LABEL_KEYS: Record<SunoVocalGender, string> = {
  auto: "node.audioGen.suno.vocalGenders.auto",
  m: "node.audioGen.suno.vocalGenders.male",
  f: "node.audioGen.suno.vocalGenders.female",
};

/** 把任意字符串收窄成合法枚举，非法值退回默认（节点里存的是自由 string）。 */
export function normalizeSunoVersion(value: string | undefined): string {
  const normalized = (value ?? "").trim();
  return (SUNO_VERSIONS as readonly string[]).includes(normalized) ? normalized : SUNO_DEFAULT_VERSION;
}

export function normalizeSunoMode(value: string | undefined): SunoMode {
  const normalized = (value ?? "").trim().toLowerCase();
  return (SUNO_MODES as readonly string[]).includes(normalized) ? (normalized as SunoMode) : SUNO_DEFAULT_MODE;
}

export function normalizeSunoVocalGender(value: string | undefined): SunoVocalGender {
  const normalized = (value ?? "").trim().toLowerCase();
  return (SUNO_VOCAL_GENDERS as readonly string[]).includes(normalized)
    ? (normalized as SunoVocalGender)
    : SUNO_DEFAULT_VOCAL_GENDER;
}

export function normalizeSunoSampleRate(value: string | number | undefined): SunoSampleRate {
  const normalized = String(value ?? "").trim();
  return (SUNO_SAMPLE_RATES as readonly string[]).includes(normalized)
    ? (normalized as SunoSampleRate)
    : SUNO_DEFAULT_SAMPLE_RATE;
}

export function normalizeSunoBitrate(value: string | number | undefined): SunoBitrate {
  const normalized = String(value ?? "").trim();
  return (SUNO_BITRATES as readonly string[]).includes(normalized)
    ? (normalized as SunoBitrate)
    : SUNO_DEFAULT_BITRATE;
}

/**
 * 目标时长 → 可下发的整数秒；`null` = 「自动」（不下发这个字段）。
 *
 * 越界值**不在这里夹紧**：夹紧会把用户填的 500 悄悄变成 360，界面上却还写着 500。
 * 由 `validateSunoMusicInput` 明确报 `durationOutOfRange`，让用户自己改。
 */
export function normalizeSunoDuration(value: string | number | null | undefined): number | null {
  if (value === null || value === undefined || value === "") return null;
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return null;
  const rounded = Math.round(parsed);
  if (rounded < SUNO_DURATION_MIN || rounded > SUNO_DURATION_MAX) return null;
  return rounded;
}

/** 秒数（`start_s` / `end_s` / `continue_at`）→ 非负数；分析不了返回 null。 */
export function normalizeSunoSecond(value: string | number | null | undefined): number | null {
  if (value === null || value === undefined || value === "") return null;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) return null;
  return Math.round(parsed * 10) / 10;
}

/** 时长是否**填了但不合法** —— UI 与校验共用，避免两边判据不一致。 */
export function isSunoDurationInvalid(value: string | number | null | undefined): boolean {
  if (value === null || value === undefined || value === "") return false;
  return normalizeSunoDuration(value) === null;
}

export function normalizeSunoOperation(value: string | undefined): SunoOperation {
  const normalized = (value ?? "").trim().toLowerCase();
  return (SUNO_OPERATIONS as readonly string[]).includes(normalized)
    ? (normalized as SunoOperation)
    : SUNO_DEFAULT_OPERATION;
}

// ---------------------------------------------------------------------------
// 请求体
// ---------------------------------------------------------------------------

export interface SunoMusicBodyInput {
  operation: SunoOperation;
  /** 主题 / 描述（灵感模式的 `gpt_description_prompt` 来源）。 */
  prompt?: string;
  version?: string;
  mode?: string;
  style?: string;
  lyrics?: string;
  title?: string;
  vocalGender?: string;
  negativeTags?: string;
  clipId?: string;
  continueClipId?: string;
  continueAt?: string;
  coverClipId?: string;
  /** `upload_cover` 的源音频（公网直链；本地文件由链路层先上传换取）。 */
  coverAudioUrl?: string;
  /** 输出采样率 —— 仅部分渠道生效，其余忽略。 */
  sampleRate?: string | number;
  /** 输出码率 —— 同上。 */
  bitrate?: string | number;
  /**
   * 目标时长(秒) —— 只有 `generate` 认这个字段，且**必须有歌词或选纯音乐**，
   * 否则平台会忽略并在回执里注明（不是报错）。
   */
  durationSeconds?: string | number | null;
  /** 歌手音色（`operation=persona` 产出的 persona_id）。仅 song 模式 + 有歌词时有效。 */
  personaId?: string;
  /** `operation=persona` 必填：给这个音色起的名字（1–50 字符）。 */
  personaName?: string;
  /** `operation=inspo` / `import` / `upload_extend` 的源音频（公网直链）。 */
  sourceAudioUrl?: string;
  /** `operation=inspo` 的参考音频（1–4 段，逗号分隔的直链）。 */
  audioUrls?: string;
  /** `operation=sample` 的截取区间（秒）；`replace_section` 也用它。 */
  startS?: string | number;
  endS?: string | number;
  /** `operation=replace_section` 必填：替换这一段时唱的新歌词。 */
  infillLyrics?: string;
  /** `operation=mashup` 必填：第二首的 clip。 */
  secondClipId?: string;
}

/** 按 operation 决定必填的源 clip 字段名（`null` = 不需要）。 */
export function requiredSunoClipField(operation: SunoOperation): SunoClipSource {
  return SUNO_OPERATION_SPECS[operation].clipSource;
}

/** 统一入口的信封：音乐卡的参数全在 `params` 里。 */
export interface SunoInvokeBody {
  model_id: string;
  modality: typeof SUNO_INVOKE_MODALITY;
  operation: SunoOperation;
  params: Record<string, unknown>;
}

/** 协议里的源 clip 字段 → 画布节点上对应的 data 字段。 */
const CLIP_SOURCE_TO_NODE_FIELD: Record<Exclude<SunoClipSource, null>, string> = {
  clip_id: "sunoClipId",
  continue_clip_id: "sunoContinueClipId",
  cover_clip_id: "sunoCoverClipId",
};

/**
 * 这个 operation 把「源 clip」写到节点的哪个字段（`null` = 不需要源）。
 *
 * 由 `SUNO_OPERATION_SPECS` 推导，**不再各写一份**：UI 的下拉、节点上「点素材设为源」
 * 和请求体的 `cover_clip_id` 必须永远指同一个字段，否则会出现「界面上选了、
 * 请求里没带上」这种白扣费的错。
 */
export function sunoClipNodeField(operation: SunoOperation): string | null {
  const source = SUNO_OPERATION_SPECS[operation].clipSource;
  return source ? CLIP_SOURCE_TO_NODE_FIELD[source] : null;
}

/** 协议里的源音频 URL 字段 → 画布节点上对应的 data 字段。 */
const AUDIO_URL_SOURCE_TO_NODE_FIELD: Record<Exclude<SunoAudioUrlSource, null>, string> = {
  // 三种「源音频」共用同一份画布素材：用户只需要上传一次，具体落哪个平台字段
  // 由操作决定（翻唱 → cover_audio_url，导入/续写 → audio_url，参考 → audio_urls）。
  cover_audio_url: "sunoCoverAudioUrl",
  audio_url: "sunoCoverAudioUrl",
  audio_urls: "sunoCoverAudioUrl",
};

/**
 * 这个 operation 把「源音频」写到节点的哪个字段（`null` = 不需要源音频）。
 *
 * 与 `sunoClipNodeField` 一样由规格表推导：UI 的输入框、素材条上的「设为源」角标
 * 和请求体的 `cover_audio_url` 必须永远指同一个字段。
 */
export function sunoAudioUrlNodeField(operation: SunoOperation): string | null {
  const source = SUNO_OPERATION_SPECS[operation].audioUrlSource;
  return source ? AUDIO_URL_SOURCE_TO_NODE_FIELD[source] : null;
}

/**
 * 组装音乐请求体 —— 平台统一入口的信封。
 *
 * 形状照 `POST /api/v1/model-runtime/invoke` 的契约：
 *   `{model_id, modality: "audio", operation, params: {...}}`
 * 音乐卡的参数**全部**放进 `params`（包括 `prompt`），不是顶层扁平；
 * 顶层扁平那个写法属于 `/v1/audio/generations`，而那个端点固定按「生成」处理、
 * 表达不了 `extend / cover / stems`，所以这里统一用信封。
 *
 * `params.prompt` 必须**存在**（空串也算有）：平台对音频模态会先校验这个键，
 * 缺了直接 `400 params.input is required` —— `stems` / `extend` 这类本来不需要
 * 主题的操作也一样，所以不做「有值才发」的判断。
 */
export function buildSunoInvokeBody(apiModel: string, input: SunoMusicBodyInput): SunoInvokeBody {
  const spec = SUNO_OPERATION_SPECS[input.operation];
  const params: Record<string, unknown> = {
    prompt: input.prompt?.trim() ?? "",
  };

  if (spec.usesSongParams) {
    params.version = normalizeSunoVersion(input.version);
    const mode = normalizeSunoMode(input.mode);
    params.mode = mode;

    const style = input.style?.trim();
    if (style) params.style = style;
    const lyrics = input.lyrics?.trim();
    if (lyrics) params.lyrics = lyrics;
    const title = input.title?.trim();
    if (title) params.title = title;
    const negativeTags = input.negativeTags?.trim();
    if (negativeTags) params.negative_tags = negativeTags;

    // param_schema 原文: 「歌曲模式下控制演唱者声线 (纯音乐模式无效)」——
    // 纯器乐时不要发这个字段, 免得平台按「有人声」误判。
    if (mode === "song") {
      params.vocal_gender = normalizeSunoVocalGender(input.vocalGender);
      // 歌手音色同理: 原文「须同时给 lyrics, 不能是纯音乐」。
      const personaId = input.personaId?.trim();
      if (personaId) params.persona_id = personaId;
    }

    // 输出规格 —— 平台注明「仅部分渠道支持, 其他渠道忽略此参数、按各自默认输出」,
    // 所以照发不误: 不支持的渠道会自己忽略, 不会因此失败。
    params.sample_rate = normalizeSunoSampleRate(input.sampleRate);
    params.bitrate = normalizeSunoBitrate(input.bitrate);
  }

  // 目标时长只对 `generate` 有效(平台原文: 「只在提供歌词或选择纯音乐时生效」),
  // 其它操作发过去也是被忽略, 干脆不发。「自动」= 不发这个键。
  if (input.operation === "generate") {
    const duration = normalizeSunoDuration(input.durationSeconds);
    if (duration !== null) params.duration = duration;
  }

  if (spec.clipSource === "clip_id") {
    const clipId = input.clipId?.trim();
    if (clipId) params.clip_id = clipId;
  }
  if (spec.clipSource === "continue_clip_id") {
    const sourceClipId = input.continueClipId?.trim();
    if (sourceClipId) params.continue_clip_id = sourceClipId;
  }
  // `continue_at` 不是 clip 专属：`extend`（吃 clip）与 `upload_extend`（吃音频）都认它，
  // 而且后者平台**必填**。放在这里统一发，免得只挂在 clip 分支上漏掉上传那条路。
  if (input.operation === "extend" || input.operation === "upload_extend") {
    const continueAt = normalizeSunoSecond(input.continueAt);
    // 「不传默认从结尾续」，所以只在实际填了合法数值时才带。
    if (continueAt !== null) params.continue_at = String(continueAt);
  }
  if (input.operation === "persona") {
    // param_schema 原文: "operation=persona 必填: 1–50 个字符"。
    params.persona_name = input.personaName?.trim() ?? "";
  }
  if (spec.clipSource === "cover_clip_id") {
    const coverClipId = input.coverClipId?.trim();
    if (coverClipId) params.cover_clip_id = coverClipId;
  }
  // 源音频 —— 到这一步必须已经是公网直链（本地文件在链路层
  // `generateSunoMusic` 里先换过），这里只做搬运。
  if (spec.audioUrlSource === "cover_audio_url") {
    const coverAudioUrl = input.coverAudioUrl?.trim();
    if (coverAudioUrl) params.cover_audio_url = coverAudioUrl;
  }
  if (spec.audioUrlSource === "audio_url") {
    const sourceAudioUrl = (input.sourceAudioUrl ?? input.coverAudioUrl)?.trim();
    if (sourceAudioUrl) params.audio_url = sourceAudioUrl;
  }
  if (spec.audioUrlSource === "audio_urls") {
    const audioUrls = (input.audioUrls ?? input.sourceAudioUrl ?? input.coverAudioUrl ?? "").trim();
    if (audioUrls) params.audio_urls = audioUrls;
  }
  if (input.operation === "mashup") {
    const secondClipId = input.secondClipId?.trim();
    if (secondClipId) params.second_clip_id = secondClipId;
  }
  if (input.operation === "replace_section") {
    const infillLyrics = input.infillLyrics?.trim();
    if (infillLyrics) params.infill_lyrics = infillLyrics;
  }
  // 截一段扩写 / 重写某一段: 平台要 `start_s` / `end_s` 成对出现且起点小于终点。
  if (input.operation === "sample" || input.operation === "replace_section") {
    const startS = normalizeSunoSecond(input.startS);
    const endS = normalizeSunoSecond(input.endS);
    if (startS !== null) params.start_s = String(startS);
    if (endS !== null) params.end_s = String(endS);
  }

  return {
    model_id: apiModel,
    modality: SUNO_INVOKE_MODALITY,
    operation: input.operation,
    params,
  };
}

/**
 * 提交前的本地校验 —— 缺必填就**别发请求**。
 *
 * 平台的鉴权在参数校验之前（无 key 一律 401），拿不到字段级报错，
 * 所以这些检查只能放在客户端，否则用户只会看到一次扣费 + 一条看不懂的失败。
 */
export function validateSunoMusicInput(input: SunoMusicBodyInput): string | null {
  const spec = SUNO_OPERATION_SPECS[input.operation];
  const clipSource = spec.clipSource;
  if (clipSource === "clip_id" && !input.clipId?.trim()) {
    // 没有 clip 但有上传音频也算数：链路会先走 `operation=import` 把它换成 clip。
    const audioFallback = (input.sourceAudioUrl ?? input.coverAudioUrl ?? "").trim();
    if (!audioFallback) return "needClipId";
  }
  if (clipSource === "continue_clip_id" && !input.continueClipId?.trim()) {
    return "needContinueClipId";
  }
  if (clipSource === "cover_clip_id" && !input.coverClipId?.trim()) {
    return "needCoverClipId";
  }
  if (spec.audioUrlSource === "cover_audio_url") {
    if (!input.coverAudioUrl?.trim()) return "needCoverAudioUrl";
    // 平台原文：「非纯音乐模式须同时给 lyrics」。这一条不在客户端挡，就会先扣费
    // 再返回 400 —— 本文件的其它校验都是这个理由。
    const mode = normalizeSunoMode(input.mode);
    if (mode === "song" && !input.lyrics?.trim()) return "needCoverLyrics";
  }
  // 「上传续写 / 参考生成 / 导入」吃的是上传音频而不是 clip。
  if (spec.audioUrlSource === "audio_url") {
    const sourceAudio = (input.sourceAudioUrl ?? input.coverAudioUrl ?? "").trim();
    if (!sourceAudio) return "needSourceAudio";
    if (input.operation === "upload_extend" && normalizeSunoSecond(input.continueAt) === null) {
      // 平台原文: upload_extend 的 continue_at 必填 —— 不填会被拒，但钱已经扣了。
      return "needContinueAt";
    }
  }
  if (spec.audioUrlSource === "audio_urls") {
    const referenceAudio = (input.audioUrls ?? input.sourceAudioUrl ?? input.coverAudioUrl ?? "").trim();
    if (!referenceAudio) return "needSourceAudio";
  }
  // 截一段扩写: 起点终点成对，且起点必须早于终点。
  if (input.operation === "sample") {
    const startS = normalizeSunoSecond(input.startS);
    const endS = normalizeSunoSecond(input.endS);
    if (startS === null || endS === null) return "needSampleRange";
    if (startS >= endS) return "sampleRangeInvalid";
  }
  if (input.operation === "replace_section") {
    const startS = normalizeSunoSecond(input.startS);
    const endS = normalizeSunoSecond(input.endS);
    if (startS === null || endS === null) return "needSampleRange";
    if (startS >= endS) return "sampleRangeInvalid";
    if (!input.infillLyrics?.trim()) return "needInfillLyrics";
  }
  if (input.operation === "mashup" && !input.secondClipId?.trim()) {
    return "needSecondClipId";
  }
  if (spec.needsPrompt && !input.prompt?.trim()) {
    return "needPrompt";
  }
  // 时长只在 generate 下有意义, 也只在这里校验 —— 别的操作即使节点里留着旧值也不该拦。
  if (input.operation === "generate" && isSunoDurationInvalid(input.durationSeconds)) {
    return "durationOutOfRange";
  }
  if (input.operation === "persona") {
    const personaName = input.personaName?.trim() ?? "";
    if (!personaName) return "needPersonaName";
    if (personaName.length > SUNO_PERSONA_NAME_MAX) return "personaNameTooLong";
  }
  // 歌手音色: 平台要求「非纯音乐 + 必须有歌词」, 少了任何一条都会扣费后才报错。
  if (spec.usesSongParams && input.personaId?.trim()) {
    if (normalizeSunoMode(input.mode) !== "song") return "personaNeedsSong";
    if (!input.lyrics?.trim()) return "personaNeedsLyrics";
  }
  return null;
}

// ---------------------------------------------------------------------------
// 响应解析（形状未实跑确认，故写得尽量宽容）
// ---------------------------------------------------------------------------

const SUNO_IMAGE_EXTENSION = /\.(?:png|jpe?g|webp|gif|bmp|svg|avif)(?:[?#]|$)/i;
const SUNO_VIDEO_EXTENSION = /\.(?:mp4|mov|webm|mkv)(?:[?#]|$)/i;

interface SunoUrlCandidate {
  url: string;
  path: string;
}

/** 深度遍历，收集负载里所有 http(s) / data:audio 串，并记下它们所在的字段路径。 */
function collectSunoUrls(payload: unknown): SunoUrlCandidate[] {
  const found: SunoUrlCandidate[] = [];
  const seen = new Set<string>();
  const visit = (value: unknown, path: string): void => {
    if (typeof value === "string") {
      const trimmed = value.trim();
      const direct = /^data:audio\/[a-z0-9.+-]+;base64,[^\s"']+$/i.test(trimmed) ? trimmed : "";
      const embedded = /https?:\/\/[^\s"'\\)\]},]+/i.exec(trimmed)?.[0] ?? "";
      const hit = direct || embedded;
      if (!hit || seen.has(hit)) return;
      seen.add(hit);
      found.push({ url: hit, path });
      return;
    }
    if (!value || typeof value !== "object") return;
    if (Array.isArray(value)) {
      value.forEach((item, index) => visit(item, `${path}[${index}]`));
      return;
    }
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      visit(child, path ? `${path}.${key}` : key);
    }
  };
  visit(payload, "");
  return found;
}

/**
 * 从任务响应里挑出产出文件 URL，**按可信度排序**。
 *
 * 为什么要排序：Suno 的结果里音频、封面图、甚至 12 条分轨可能同时出现，
 * 通用的「取第一个 http 串」会拿到封面图。这里按
 * 「扩展名 + 字段路径线索」打分，图片直接判负分并剔除。
 *
 * 分离类操作（`stems` / `stems_all`）返回多条 —— 当前上层只消费第一条，
 * 且优先人声轨（字段路径含 `vocal` 的加分）。
 */
export function extractSunoFileUrls(payload: unknown, options?: { wantsVideo?: boolean }): string[] {
  const wantsVideo = options?.wantsVideo ?? false;
  const score = (candidate: SunoUrlCandidate): number => {
    if (SUNO_IMAGE_EXTENSION.test(candidate.url)) return -100;
    const isVideo = SUNO_VIDEO_EXTENSION.test(candidate.url);
    let value = wantsVideo ? (isVideo ? 50 : -20) : isVideo ? -20 : 10;
    if (/vocal/i.test(candidate.path)) value += 6;
    if (/audio|song|music|mp3|track|output/i.test(candidate.path)) value += 5;
    if (/instrumental|karaoke|accompaniment/i.test(candidate.path)) value += 2;
    if (/image|cover|thumb|poster|artwork/i.test(candidate.path)) value -= 30;
    return value;
  };
  return collectSunoUrls(payload)
    .map((candidate) => ({ candidate, value: score(candidate) }))
    .filter((entry) => entry.value > 0)
    .sort((a, b) => b.value - a.value)
    .map((entry) => entry.candidate.url);
}

/** 任务 ID：`task_id` / `id`。网关成功响应是 `{ task_id, status }` 这一族。 */
export function extractSunoTaskId(payload: unknown): string | null {
  if (typeof payload === "number" && Number.isFinite(payload)) return String(payload);
  if (typeof payload === "string" && payload.trim() && !/^https?:/i.test(payload.trim())) return payload.trim();
  if (!payload || typeof payload !== "object") return null;
  if (Array.isArray(payload)) {
    for (const item of payload) {
      const nested = extractSunoTaskId(item);
      if (nested) return nested;
    }
    return null;
  }
  const record = payload as Record<string, unknown>;
  for (const key of ["task_id", "taskId", "id", "job_id", "jobId"]) {
    const value = record[key];
    if (typeof value === "string" && value.trim()) return value.trim();
    if (typeof value === "number" && Number.isFinite(value)) return String(value);
  }
  for (const key of ["data", "detail", "result", "task", "output"]) {
    const nested = extractSunoTaskId(record[key]);
    if (nested) return nested;
  }
  return null;
}

/** 任务终态。文档「轮询响应」一节：`state` 取 `success|failed`，`status` 取 `completed|failed`。 */
const SUNO_FAILURE_STATES = ["FAILED", "FAILURE", "ERROR", "CANCELED", "CANCELLED", "REJECTED", "EXPIRED"];

export function isSunoFailureState(status: string): boolean {
  return SUNO_FAILURE_STATES.includes(status.toUpperCase());
}

export function readSunoTaskStatus(payload: unknown): string {
  if (!payload || typeof payload !== "object") return "";
  const record = payload as Record<string, unknown>;
  for (const key of ["state", "status", "task_status"]) {
    if (typeof record[key] === "string") return record[key].toUpperCase();
  }
  for (const key of ["data", "detail", "result", "task"]) {
    const nested = readSunoTaskStatus(record[key]);
    if (nested) return nested;
  }
  return "";
}

/** 从失败响应里捞出可读原因。 */
export function extractSunoErrorMessage(payload: unknown): string {
  if (typeof payload === "string") return payload.trim().slice(0, 300);
  if (!payload || typeof payload !== "object") return "";
  if (Array.isArray(payload)) {
    for (const item of payload) {
      const message = extractSunoErrorMessage(item);
      if (message) return message;
    }
    return "";
  }
  const record = payload as Record<string, unknown>;
  for (const key of ["error_message", "errorMessage", "message", "msg", "reason", "detail", "error"]) {
    const value = record[key];
    if (typeof value === "string" && value.trim()) return value.trim().slice(0, 300);
    if (value && typeof value === "object") {
      const nested = extractSunoErrorMessage(value);
      if (nested) return nested;
    }
  }
  return "";
}

/**
 * 生成结果里的 **clip 标识**。
 *
 * 后处理操作（`extend` / `cover` / `stems` / `stems_all` / `mp4` / `concat`）都要拿
 * 上一次结果的 clip 当源，但 `generateAudio` 只返回媒体路径 —— 若不在这一层顺手把
 * clip 捞出来，用户就只能自己去平台复制，链路是断的。
 *
 * 字段名按 param_schema 的注释取（`continue_clip_id` 的说明是「原曲 clipId
 * (来自上次生成结果的 source_id)」），所以 `source_id` 优先。
 */
export function extractSunoClipId(payload: unknown): string | null {
  if (!payload || typeof payload !== "object") return null;
  if (Array.isArray(payload)) {
    for (const item of payload) {
      const nested = extractSunoClipId(item);
      if (nested) return nested;
    }
    return null;
  }
  const record = payload as Record<string, unknown>;
  for (const key of ["source_id", "sourceId", "clip_id", "clipId"]) {
    const value = record[key];
    if (typeof value === "string" && value.trim()) return value.trim();
    if (typeof value === "number" && Number.isFinite(value)) return String(value);
  }
  for (const key of ["data", "result", "task", "output", "clips"]) {
    const nested = extractSunoClipId(record[key]);
    if (nested) return nested;
  }
  return null;
}

/**
 * 把回执里的「音频 URL ↔ clip 标识」配成对。
 *
 * Suno 的 `generate` **一次出两首**，两首各有自己的 `source_id` —— 只取第一个
 * （`extractSunoClipId`）会让第二首的后续操作（续写/翻唱/分离/出片/混搭）指向第一首，
 * 用户看到的效果是「点了第二首的工具，处理的却是第一首」。
 *
 * 做法：深度遍历，凡是同时挂着一个音频 URL 和一个 id 的对象就记一对。
 */
export function extractSunoTrackPairs(payload: unknown): Array<{ url: string; clipId: string }> {
  const pairs: Array<{ url: string; clipId: string }> = [];
  const seenUrl = new Set<string>();
  const ID_KEYS = ["source_id", "sourceId", "clip_id", "clipId", "id"];
  const URL_KEYS = ["audio_url", "audioUrl", "source_audio_url", "sourceAudioUrl", "url", "src"];

  const asAudioUrl = (value: unknown): string => {
    if (typeof value !== "string") return "";
    const trimmed = value.trim();
    if (!/^https?:\/\//i.test(trimmed)) return "";
    if (SUNO_IMAGE_EXTENSION.test(trimmed) || SUNO_VIDEO_EXTENSION.test(trimmed)) return "";
    return trimmed;
  };

  const visit = (node: unknown): void => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      node.forEach(visit);
      return;
    }
    const record = node as Record<string, unknown>;
    let url = "";
    for (const key of URL_KEYS) {
      url = asAudioUrl(record[key]);
      if (url) break;
    }
    if (url && !seenUrl.has(url)) {
      let clipId = "";
      for (const key of ID_KEYS) {
        const value = record[key];
        if (typeof value === "string" && value.trim()) {
          clipId = value.trim();
          break;
        }
        if (typeof value === "number" && Number.isFinite(value)) {
          clipId = String(value);
          break;
        }
      }
      if (clipId) {
        seenUrl.add(url);
        pairs.push({ url, clipId });
      }
    }
    for (const value of Object.values(record)) {
      if (value && typeof value === "object") visit(value);
    }
  };

  visit(payload);
  return pairs;
}

/** 响应概况，失败时拼进错误信息便于排查（截断，避免刷屏）。 */
export function describeSunoResponse(payload: unknown): string {
  try {
    const text = JSON.stringify(payload);
    return text.length > 600 ? `${text.slice(0, 600)}…` : text;
  } catch {
    return String(payload).slice(0, 600);
  }
}

/**
 * `operation=lyrics` 的产出是**歌词文本**，不是音频。
 *
 * 平台的 param_schema 把它的产出类型写成了 `enum` 之外的语义（「按主题生成歌词文本」），
 * 所以它不能走 `generateAudio` 那条「返回音频路径」的路 —— 由 UI 侧单独调用，
 * 把结果填回歌词框。
 */
export function extractSunoLyricsText(payload: unknown): string | null {
  if (typeof payload === "string") {
    const trimmed = payload.trim();
    return trimmed && !/^https?:/i.test(trimmed) ? trimmed : null;
  }
  if (!payload || typeof payload !== "object") return null;
  if (Array.isArray(payload)) {
    for (const item of payload) {
      const nested = extractSunoLyricsText(item);
      if (nested) return nested;
    }
    return null;
  }
  const record = payload as Record<string, unknown>;
  for (const key of ["lyrics", "lyric", "lyrics_text", "text", "content", "output_text", "result_text"]) {
    const value = record[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  for (const key of ["data", "result", "output", "task", "detail"]) {
    const nested = extractSunoLyricsText(record[key]);
    if (nested) return nested;
  }
  return null;
}

/**
 * 从 `operation=persona` 的回执里取 **persona_id**。
 *
 * 平台把结果放在 `texts[0]`（`param_schema.persona` 的 description 原文：
 * 「结果 persona_id 在 texts[0]」），所以先按 `texts` 数组取，再退回通用文本字段。
 * 与歌词不同，这里不能把「任意字符串」当成结果 —— 拿到一段说明文字当 ID 存进音色库，
 * 下次生成会被平台拒，而且用户看不出问题出在哪。
 */
export function extractSunoPersonaId(payload: unknown): string | null {
  /**
   * 长得像不像一个 ID。
   *
   * Suno 的 persona_id 是 UUID 一族（字母数字加 `-` / `_`），据此收窄 —— 光判「没有空格」
   * 挡不住中文：「任务已提交，请稍候」这种回执也会被当成 ID 存进音色库，下次生成必被拒。
   */
  const looksLikeId = (value: string): boolean => {
    const trimmed = value.trim();
    if (!trimmed || trimmed.length > 128) return false;
    return /^[A-Za-z0-9][A-Za-z0-9_-]{2,127}$/.test(trimmed);
  };

  const visit = (node: unknown): string | null => {
    if (typeof node === "string") {
      return looksLikeId(node) ? node.trim() : null;
    }
    if (!node || typeof node !== "object") return null;
    if (Array.isArray(node)) {
      for (const item of node) {
        const hit = visit(item);
        if (hit) return hit;
      }
      return null;
    }
    const record = node as Record<string, unknown>;
    for (const key of ["persona_id", "personaId", "persona"]) {
      const value = record[key];
      if (typeof value === "string" && looksLikeId(value)) return value.trim();
    }
    for (const key of ["texts", "data", "result", "output", "task", "detail"]) {
      const hit = visit(record[key]);
      if (hit) return hit;
    }
    return null;
  };

  return visit(payload);
}

/**
 * 从回执的 `texts[0]` 取一个**不透明引用** —— `operation=import` 换回来的 clip 引用就是它。
 *
 * 与 `extractSunoPersonaId` 的区别：这里不做 ASCII 收敛。clip 引用可能带 `:` 之类的
 * 分隔符，按 ID 形态去卡会把它误杀；只保证「非空、无空白、不是 URL」。
 */
export function extractSunoTextRef(payload: unknown): string | null {
  const looksLikeRef = (value: string): boolean => {
    const trimmed = value.trim();
    if (!trimmed || trimmed.length > 200) return false;
    if (/\s/.test(trimmed)) return false;
    return !/^https?:/i.test(trimmed);
  };

  const visit = (node: unknown): string | null => {
    if (typeof node === "string") return looksLikeRef(node) ? node.trim() : null;
    if (!node || typeof node !== "object") return null;
    if (Array.isArray(node)) {
      for (const item of node) {
        const hit = visit(item);
        if (hit) return hit;
      }
      return null;
    }
    const record = node as Record<string, unknown>;
    for (const key of ["clip_id", "clipId", "source_id", "sourceId"]) {
      const value = record[key];
      if (typeof value === "string" && looksLikeRef(value)) return value.trim();
    }
    for (const key of ["texts", "data", "result", "output", "task", "detail"]) {
      const hit = visit(record[key]);
      if (hit) return hit;
    }
    return null;
  };

  return visit(payload);
}

/**
 * `validateSunoMusicInput` 语义 key 的中文兜底文案。
 *
 * UI 必须走 `SUNO_VALIDATION_MESSAGE_KEYS` 里的 i18n key（英文界面才不会混出中文）；
 * 这个函数只服务非 React 层（链路抛错时给出人能看懂的一句）。
 */
export const SUNO_VALIDATION_MESSAGES: Record<string, string> = {
  needClipId: "该操作需要源 clip —— 请先选一条已生成的音乐，或直接填写 clipId",
  needContinueClipId: "续写需要源 clip —— 请先选一条已生成的音乐，或直接填写 clipId",
  needCoverClipId: "翻唱需要源 clip —— 请先选一条已生成的音乐，或直接填写 clipId",
  needCoverAudioUrl: "上传翻唱需要一段源音频 —— 请连一段音频（会自动上传）或填写公网音频地址",
  needCoverLyrics: "上传翻唱在歌曲模式下必须给歌词 —— 想让它自己唱就切到「纯音乐」",
  needPrompt: "请先填写主题或描述",
  durationOutOfRange: `目标时长要填 ${SUNO_DURATION_MIN}–${SUNO_DURATION_MAX} 秒 —— 留空表示自动`,
  needSourceAudio: "这个模式要先上传一段音频 —— 点左上角的「上传音色」",
  needContinueAt: "从某一秒接着写必须填起点秒数（上传音频那条路平台要求必填）",
  needSampleRange: "要填起止秒数",
  needInfillLyrics: "重写某一段要写替换后的新歌词",
  needSecondClipId: "混搭要选第二首曲子",
  sampleRangeInvalid: "起点必须早于终点",
  needPersonaName: "存为歌手音色要给这个音色起个名字（1–50 字）",
  personaNameTooLong: `歌手音色名最多 ${SUNO_PERSONA_NAME_MAX} 个字`,
  personaNeedsSong: "用了歌手音色就不能选纯音乐 —— 音色需要人声才能唱出来",
  personaNeedsLyrics: "用了歌手音色就必须给歌词 —— 平台不会替你作词",
};

/** 校验失败的中文兜底文案。 */
export function describeSunoValidation(failure: string): string {
  return SUNO_VALIDATION_MESSAGES[failure] ?? failure;
}

/**
 * 中文兜底文案；UI 必须走 i18n 模板，英文界面才不会混出中文。
 *
 * 返回值是 `validateSunoMusicInput` 的语义 key，不是最终文案。
 */
export const SUNO_VALIDATION_MESSAGE_KEYS: Record<string, string> = {
  needClipId: "node.audioGen.suno.needClipId",
  needContinueClipId: "node.audioGen.suno.needContinueClipId",
  needCoverClipId: "node.audioGen.suno.needCoverClipId",
  needCoverAudioUrl: "node.audioGen.suno.needCoverAudioUrl",
  needCoverLyrics: "node.audioGen.suno.needCoverLyrics",
  needPrompt: "node.audioGen.suno.needPrompt",
  durationOutOfRange: "node.audioGen.suno.durationOutOfRange",
  needSourceAudio: "node.audioGen.suno.needSourceAudio",
  needContinueAt: "node.audioGen.suno.needContinueAt",
  needSampleRange: "node.audioGen.suno.needSampleRange",
  needInfillLyrics: "node.audioGen.suno.needInfillLyrics",
  needSecondClipId: "node.audioGen.suno.needSecondClipId",
  sampleRangeInvalid: "node.audioGen.suno.sampleRangeInvalid",
  needPersonaName: "node.audioGen.suno.needPersonaName",
  personaNameTooLong: "node.audioGen.suno.personaNameTooLong",
  personaNeedsSong: "node.audioGen.suno.personaNeedsSong",
  personaNeedsLyrics: "node.audioGen.suno.personaNeedsLyrics",
};
