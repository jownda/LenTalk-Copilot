import type {
  AudioCreativePanel,
  AudioModelDefinition,
  AudioModelKind,
  AudioModelOperation,
  ImageModelDefinition,
  ImageModelRuntimeContext,
  JimengAudioProfile,
  ModelProviderDefinition,
  ResolutionOption,
  VideoModelDefinition,
} from "./types";
import {
  buildCustomModelId,
  buildCustomProviderId,
  isAudioModelName,
  isChatCompletionModelName,
  isVideoGenerationModelName,
  useSettingsStore,
} from "@/stores/settingsStore";
import { CODEX_IMAGE, CODEX_PROVIDER } from "./codex";
import { codexImageModel } from "./image/codex/image";
import { useCodexCliStore } from "@/stores/codexCliStore";
import { isWindowsDesktopRuntime } from "@/platform/runtime";
import { IMAGE_GENERATION_COUNT_MAX } from "@/features/canvas/domain/canvasNodes";
import { createPointsOnlyPricing } from "@/features/canvas/pricing";
import { resolveVideoModelProfile } from "./videoProfiles";
import { resolveImageModelResolutionOptions } from "./imageModelCapabilities";
import {
  isLingkeBaseUrl,
  LINGKE_IMAGE_NAME_OVERRIDES,
  resolveLingkeImageCapability,
  type LingkeImageCapability,
} from "@/features/settings/lingkeModels";
import { createZhiniaoImagePricing, createZhiniaoVideoPricing, isZhiniaoProvider } from "./zhiniaoPricing";
import {
  getJimengCatalog,
  getLegacyJimengCatalog,
  jimengAutoImageUnitCredits,
  jimengAutoVideoUnitCredits,
  type JimengCatalogEntry,
} from "./jimengCatalog";
import { getJimengNovelCatalog } from "./jimengNovelCatalog";
import { getRhtvCatalog, getRhtvSpec } from "./rhtvCatalog";
import type { RhtvParamSpec } from "@/commands/rhtvCli";
import { createWgspaiImagePricing, createWgspaiVideoPricing, isWgspaiProvider } from "./wgspaiPricing";
import { createDramayaVideoPricing, isDramayaVideoBaseUrl, resolveDramayaVideoOptions } from "./dramayaModels";
import {
  isMidjourneyImageModel,
  MIDJOURNEY_DEFAULT_EXTRA_PARAMS,
  MIDJOURNEY_EXTRA_PARAMS,
  MIDJOURNEY_IMAGES_PER_GROUP,
  MIDJOURNEY_RESOLUTIONS,
} from "./midjourney";
import { isRjmVideoApiBaseUrl } from "@/commands/videoApi";
import { resolveMmxVoiceOperation } from "@/commands/minimaxVoice";
import { isSunoMusicModel } from "@/commands/sunoMusic";
import { isMusicKindModel } from "./audioFamilies";
import { resolveAudioModelFamily } from "./audioFamilies";
import { resolveAudioVoiceCatalog } from "./audioVoices";
import {
  isZzdhProvider,
  resolveZzdhAudioKind,
  resolveZzdhResolutionTier,
  resolveZzdhVideoDurationRange,
  ZZDH_LIP_SYNC_MODEL_NAMES,
  ZZDH_ASPECT_RATIOS,
  ZZDH_VIDEO_DURATION_OPTIONS,
} from "@/commands/zzdhApi";
import { WAN_CLI_PROVIDER_ID, wanCliProvider, wanCliVideoModels } from "./wanCli";
import { resolveWgspaiAspectRatioOptions, resolveWgspaiDurationOptions } from "@/commands/wgspaiProtocol";
import {
  isRunningHubBaseUrl,
  resolveRunningHubAspectRatioOptions,
  resolveRunningHubDurationOptions,
  resolveRunningHubResolutionOptions,
  resolveRunningHubVideoEndpoint,
  resolveRunningHubVideoDisplayName,
  runningHubEndpointSupportsInput,
  collapseRunningHubVideoModels,
  isRunningHubDedicatedVideoEndpoint,
} from "@/commands/runningHubProtocol";
import { resolveApi666888VideoOptions } from "./lingkeVideoOptions";
import { isKuaiziBaseUrl, resolveKuaiziVideoOptions } from "./kuaiziModels";
import { isLikeaiBaseUrl, resolveLikeaiVideoOptions } from "./likeaiModels";

const providerModules = import.meta.glob<{ provider: ModelProviderDefinition }>("./providers/*.ts", { eager: true });
const modelModules = import.meta.glob<{ imageModel: ImageModelDefinition }>("./image/**/*.ts", { eager: true });

const providers: ModelProviderDefinition[] = Object.values(providerModules)
  .map((module) => module.provider)
  .filter((provider): provider is ModelProviderDefinition => Boolean(provider))
  .sort((a, b) => a.id.localeCompare(b.id));

const imageModels: ImageModelDefinition[] = Object.values(modelModules)
  .map((module) => module.imageModel)
  .filter((model): model is ImageModelDefinition => Boolean(model))
  .sort((a, b) => a.id.localeCompare(b.id));

const providerMap = new Map<string, ModelProviderDefinition>(providers.map((provider) => [provider.id, provider]));
const imageModelMap = new Map<string, ImageModelDefinition>(imageModels.map((model) => [model.id, model]));

export const DEFAULT_IMAGE_MODEL_ID = "builtin:default";
export const JIMENG_CLI_PROVIDER_ID = "jimeng-cli";
/** 即梦画布 CLI（`dreamina-canvas`）—— 与 `jimeng-cli` 是两个独立工具，模型与命令都不通用。 */
export const JIMENG_CANVAS_CLI_PROVIDER_ID = "jimeng-canvas";
const JIMENG_CLI_PROVIDER: ModelProviderDefinition = {
  id: JIMENG_CLI_PROVIDER_ID,
  name: "即梦 CLI",
  label: "即梦 CLI",
};
/**
 * 即梦画布 CLI(`dreamina-canvas`)。
 * 🔴 必须登记: 模型选择器的「平台」标签是 `Set(models.providerId) → getModelProvider()`,
 * 没登记就会落到兜底 `{id:"unknown"}`, 于是标签点进去按 providerId 过滤时一个模型都匹配不到
 * —— 表现就是「模型根本选不出来」。
 */
const JIMENG_CANVAS_CLI_PROVIDER: ModelProviderDefinition = {
  id: JIMENG_CANVAS_CLI_PROVIDER_ID,
  name: "即梦画布 CLI",
  label: "即梦画布 CLI",
};

/** 即梦短剧 CLI（`jimeng-novel`）—— 与画布 CLI、旧即梦 CLI 都是独立工具。 */
export const JIMENG_NOVEL_CLI_PROVIDER_ID = "jimeng-novel";
const JIMENG_NOVEL_CLI_PROVIDER: ModelProviderDefinition = {
  id: JIMENG_NOVEL_CLI_PROVIDER_ID,
  name: "即梦短剧 CLI",
  label: "即梦短剧 CLI",
};

/** RunningHub 官方 CLI 使用本机 rh 配置中的 Key，模型仍复用官方端点目录。 */
export const RUNNINGHUB_CLI_PROVIDER_ID = "runninghub-cli";
const RUNNINGHUB_CLI_PROVIDER: ModelProviderDefinition = {
  id: RUNNINGHUB_CLI_PROVIDER_ID,
  name: "RunningHub CLI",
  label: "RunningHub CLI",
};

/**
 * RunningHub **画布**（`rhtvcli`）—— 与上面的标准模型 API（`rh`）是两条不同链路：
 * 标准 API 有 356 个端点、一次请求出片；画布按节点生成，但目录里独有 RH Enhanced 系
 * （`Minimax-H3-RH-Enhanced` 这类自研增强模型）以及画布上新上的模型。
 *
 * 模型清单不写死在这里：由 `rhtvCatalog` 从 CLI 的 `model search` 实时拉取，
 * 画布上新不需要跟着发版。
 */
export const RHTV_CANVAS_PROVIDER_ID = "rhtv-canvas";
const RHTV_CANVAS_PROVIDER: ModelProviderDefinition = {
  id: RHTV_CANVAS_PROVIDER_ID,
  name: "RunningHub 画布",
  label: "RunningHub 画布",
};

/**
 * 不使用 API Key 的平台: 本地 CLI(即梦 / 万相)靠可执行文件与各自的登录态工作,
 * 「密钥」页里没有可填的密钥。
 *
 * 图片模型选择器默认按"是否填过密钥"过滤平台, 必须把这类平台排除在过滤之外,
 * 否则它们的模型永远不会出现在列表里(视频侧不过滤, 所以没暴露这个问题)。
 */
const API_KEYLESS_PROVIDER_IDS: ReadonlySet<string> = new Set([
  CODEX_PROVIDER.id,
  JIMENG_CLI_PROVIDER_ID,
  JIMENG_CANVAS_CLI_PROVIDER_ID,
  JIMENG_NOVEL_CLI_PROVIDER_ID,
  WAN_CLI_PROVIDER_ID,
  RUNNINGHUB_CLI_PROVIDER_ID,
  // 画布 CLI 同样是「登录态而非密钥」：没填 Key 也必须出现在图片/视频模型选择器里。
  RHTV_CANVAS_PROVIDER_ID,
]);

export function isApiKeylessProvider(providerId: string): boolean {
  return API_KEYLESS_PROVIDER_IDS.has(providerId);
}
/**
 * 即梦积分价目（2026-11-12 实测，两个 CLI 共用一套价）。
 *
 * 取数方式：`dreamina-canvas node quote` 是**只报价、不扣分**的预估价接口, 逐型号逐档
 * 取数即可；再与 `dreamina` 本地任务库 `%USERPROFILE%\.dreamina_cli\tasks.db` 的
 * `commerce_info.credit_count`(真实扣费) 交叉核对 —— seedance2.5 480p/720p、
 * seedance2.0fast_vip 720p、5.0Pro 2K/4K 全部逐一吻合, 所以两条链路的价可以合并成一张表。
 *
 * `0` = 当前账号在该档免费(会员权益), 展示层按「无价格」处理
 * ({@link createPointsOnlyPricing} 在 pointsCost<=0 时返回 null)。
 * `jm_image_model_*`(GPT Image 2 / 香蕉系) 报价被服务端拒绝(`serviceCode 10000`), 暂不登记。
 */
const JIMENG_IMAGE_CREDITS: Record<string, Record<string, number>> = {
  "5.5": { "1.5k": 4, "2k": 6 },
  "5.0pro": { "1.5k": 0, "2k": 0, "4k": 12 },
  "5.0lite": { "2k": 3, "4k": 4 },
  "4.7": { "1k": 1, "2k": 1, "4k": 2 },
  "4.6": { "2k": 1, "4k": 2 },
  "4.5": { "2k": 3, "4k": 4 },
  "4.1": { "2k": 1, "4k": 2 },
  "4.0": { "2k": 1, "4k": 0 },
  "5.0flash": { "1.5k": 3, "2k": 3 },
  // `jm_image_model_yc_mj82` 固定一次出 4 张, 报价 1K=20 / 2K=28 → 单张 5 / 7。
  "mj82": { "1k": 5, "2k": 7 },
};

/** 画布 CLI 的 `--model` → 价目键。表里没有的(如 jm_image_model_lib_f)就是无价可查。 */
const JIMENG_CANVAS_IMAGE_MODEL_KEYS: Record<string, string> = {
  "seedream_5.5": "5.5",
  "seedream_5.0_pro": "5.0pro",
  "seedream_5.0_lite": "5.0lite",
  "seedream_4.7": "4.7",
  "seedream_4.6": "4.6",
  "seedream_4.5": "4.5",
  "seedream_4.1": "4.1",
  "seedream_4.0": "4.0",
  "high_aes_general_v50_flash": "5.0flash",
  "jm_image_model_yc_mj82": "mj82",
};

/** 即梦 CLI 的 `--model_version` → 价目键。3.0/3.1/4.8 无实测数据, 故意不登记。 */
const JIMENG_CLI_IMAGE_MODEL_KEYS: Record<string, string> = {
  "5.5": "5.5",
  "5.0Flash": "5.0flash",
  "5.0Pro": "5.0pro",
  // 即梦网页端的「图片 5.0」= 画布 CLI 的 Seedream 5.0 Lite, 同一个型号两个叫法。
  "5.0": "5.0lite",
  // 服务端白名单里 `5.0` 与 `5.0lite` 是并列的两个可提交值（help 只写了前者）,
  // 实测档位一致(2K/4K), 价格按同一个型号记；4.8 没有实测价, 故意不登记。
  "5.0lite": "5.0lite",
  "4.7": "4.7",
  "4.6": "4.6",
  "4.5": "4.5",
  "4.1": "4.1",
  "4.0": "4.0",
};

/**
 * 即梦视频「每秒积分」, 按型号 + 分档两级记 —— 同一型号 480p 与 1080p 差 5 倍以上,
 * 只按型号记一个数必然报错价(旧表把 seedance2.5 记成 26/秒, 实测 720p 是 20/秒)。
 * 键是模型名去掉 `_`/`-` 后的小写形式, 两个 CLI 的命名差异(seedance_2.5 / seedance2.5)自动归一。
 */
const JIMENG_VIDEO_CREDITS_PER_SECOND: Record<string, Record<string, number>> = {
  "seedance2.5draft": { "480p": 9 },
  "seedance2.5": { "480p": 12, "720p": 20, "1080p": 64 },
  "seedance2.0vip": { "720p": 14, "1080p": 33, "4k": 80 },
  "seedance2.0fastvip": { "720p": 6 },
  "seedance2.0mini": { "720p": 6 },
  "seedance2.0fast": { "720p": 2 },
  "seedance2.0": { "720p": 3 },
  "seedanceprofast": { "720p": 2, "1080p": 4 },
  "happyhorse1.1": { "720p": 14, "1080p": 18 },
  "wan3.0": { "720p": 14, "1080p": 33 },
};

function normalizeJimengPriceKey(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9.]/g, "");
}

/** 单张图片的积分。`key` 为 undefined / 表内无该档 → 0(不展示价格)。 */
function jimengImageCredits(key: string | undefined, resolution: string): number {
  if (!key) return 0;
  return JIMENG_IMAGE_CREDITS[key]?.[normalizeJimengPriceKey(resolution)] ?? 0;
}

/** 视频每秒积分。`fallbackResolution` 在节点还没选分辨率时兜底用模型默认档。 */
function jimengVideoCreditsPerSecond(
  model: string,
  resolution: string,
  fallbackResolution: string
): number {
  const table = JIMENG_VIDEO_CREDITS_PER_SECOND[normalizeJimengPriceKey(model)];
  if (!table) return 0;
  return (
    table[normalizeJimengPriceKey(resolution)] ??
    table[normalizeJimengPriceKey(fallbackResolution)] ??
    0
  );
}

const WINDOWS_UNCONFIGURED_IMAGE_MODEL_ID = "custom:unconfigured/configure-api";
const WINDOWS_UNCONFIGURED_IMAGE_MODEL: ImageModelDefinition = {
  id: WINDOWS_UNCONFIGURED_IMAGE_MODEL_ID,
  mediaType: "image",
  displayName: "请先配置自定义 API",
  providerId: "custom:unconfigured",
  description: "Windows 桌面端仅支持自定义 OpenAI 兼容 API",
  eta: "1min",
  expectedDurationMs: 60000,
  defaultAspectRatio: "1:1",
  defaultResolution: "1K",
  aspectRatios: [{ value: "1:1", label: "1:1" }],
  resolutions: [{ value: "1K", label: "1K" }],
  resolveRequest: () => ({
    requestModel: WINDOWS_UNCONFIGURED_IMAGE_MODEL_ID,
    modeLabel: "需要配置",
  }),
};

const imageModelAliasMap = new Map<string, string>([]);

export function listImageModels(): ImageModelDefinition[] {
  const codex = useCodexCliStore.getState().models.length ? [codexImageModel] : [];
  // 即梦 CLI 在 Windows 上同样有原生制品(见 jimeng_cli.rs 的路径探测), 与视频侧一致放开。
  const jimengCliModels = buildJimengCliImageModels();
  const jimengCanvasModels = buildJimengCanvasCliImageModels();
  const jimengNovelModels = buildJimengNovelCliImageModels();
  if (isWindowsDesktopRuntime()) {
    const available = [
      ...buildCustomImageModels(),
      ...jimengCliModels,
      ...jimengCanvasModels,
      ...jimengNovelModels,
      ...buildRhtvCanvasImageModels(),
      ...codex,
    ];
    return available.length > 0 ? available : [WINDOWS_UNCONFIGURED_IMAGE_MODEL];
  }
  return [
    ...imageModels,
    ...jimengCliModels,
    ...jimengCanvasModels,
    ...jimengNovelModels,
    ...buildRhtvCanvasImageModels(),
    ...buildCustomImageModels(),
    ...codex,
  ];
}

export function listModelProviders(): ModelProviderDefinition[] {
  if (isWindowsDesktopRuntime()) {
    return [...buildCustomProviders(), CODEX_PROVIDER];
  }
  return [...providers, RUNNINGHUB_CLI_PROVIDER, RHTV_CANVAS_PROVIDER, CODEX_PROVIDER, ...buildCustomProviders()];
}

export function getImageModel(modelId: string): ImageModelDefinition {
  if (modelId === CODEX_IMAGE) return codexImageModel;
  const resolvedModelId = imageModelAliasMap.get(modelId) ?? modelId;
  const custom = buildCustomImageModels().find((model) => model.id === resolvedModelId);
  if (custom) {
    return custom;
  }

  // 即梦 CLI 图片模型只出现在 listImageModels() 里, 不参与 imageModelMap 的构建 ——
  // 少了这一步, 重新打开工程时节点上的即梦模型会被兜底成内置模型(档位/画幅全错)。
  const jimengCanvas = buildJimengCanvasCliImageModels().find(
    (model) => model.id === resolvedModelId
  );
  if (jimengCanvas) {
    return jimengCanvas;
  }
  const jimengNovel = buildJimengNovelCliImageModels().find(
    (model) => model.id === resolvedModelId
  );
  if (jimengNovel) {
    return jimengNovel;
  }
  const jimengCli = buildJimengCliImageModels().find((model) => model.id === resolvedModelId);
  if (jimengCli) {
    return jimengCli;
  }

  // 画布模型同样不在 imageModelMap 里（目录是运行期拉的），重开工程时必须能查回来。
  const rhtvCanvas = buildRhtvCanvasImageModels().find((model) => model.id === resolvedModelId);
  if (rhtvCanvas) {
    return rhtvCanvas;
  }

  // 超清任务不是下拉里的可选项, 但必须有定义: 否则记账会按内置模型估价。
  if (isJimengCliImageUpscaleModel(resolvedModelId)) {
    return JIMENG_CLI_IMAGE_UPSCALE_MODEL;
  }

  if (isWindowsDesktopRuntime()) {
    return buildCustomImageModels()[0] ?? WINDOWS_UNCONFIGURED_IMAGE_MODEL;
  }

  // 旧节点可能引用已移除平台的模型(如 grsai/kie/ppio/fal): 找不到时兜底到
  // 第一个可用模型(自定义平台优先), 绝不允许返回 undefined 导致界面崩溃。
  return (
    imageModelMap.get(resolvedModelId) ??
    imageModelMap.get(DEFAULT_IMAGE_MODEL_ID) ??
    listImageModels()[0] ??
    WINDOWS_UNCONFIGURED_IMAGE_MODEL
  );
}

export function getDefaultImageModelId(): string {
  return listImageModels()[0]?.id ?? DEFAULT_IMAGE_MODEL_ID;
}

// 超分模型只服务“超分”入口，不进入普通视频生成下拉。
function isVideoUpscaleModelName(model: string): boolean {
  return model.trim().toLowerCase() === "aliyun-video-superres";
}

export function listVideoModels(): VideoModelDefinition[] {
  const customVideoModels: VideoModelDefinition[] = useSettingsStore.getState().customApis.flatMap((api) => {
    const isRunningHubApi =
      isRunningHubBaseUrl(api.baseUrl) || ["runninghub", "runninghub-cn"].includes(api.id.trim().toLowerCase());
    // RunningHub 的文生/图生/多模态是同一个模型家族的不同端点。
    // 普通视频节点只保留一个 canonical id，提交时根据实际素材选择端点。
    const configuredVideoModels = isRunningHubApi
      ? [
          ...collapseRunningHubVideoModels(api.videoModels),
          ...api.videoModels.filter((model) => {
            const endpoint = resolveRunningHubVideoEndpoint(model);
            return endpoint ? isRunningHubDedicatedVideoEndpoint(endpoint.endpoint) : false;
          }),
        ]
      : api.videoModels;
    return Array.from(
      new Set([
        ...(isZzdhProvider(api.id, api.baseUrl)
          ? [...api.videoModels, ...ZZDH_LIP_SYNC_MODEL_NAMES]
          : configuredVideoModels
        ).filter((model) => !isVideoUpscaleModelName(model)),
        ...api.models.filter(isVideoGenerationModelName),
      ]),
    ).map((model) => {
      const modelId = buildCustomModelId(api.id, model);
      const profile = resolveVideoModelProfile(modelId, api.baseUrl);
      const normalizedModel = model.trim().toLowerCase();
      const isZzdh = isZzdhProvider(api.id, api.baseUrl);
      const isSub2Api = api.id.trim().toLowerCase() === "sub2api-video" || isRjmVideoApiBaseUrl(api.baseUrl);
      // WGSPAI 曾经和炳火并在一起共用 `resolveBinghuoVideoOptions`。两家的模型名
      // 并不重合(那份表是炳火自己的 sd2.5 / quanneng2.0 系列), 于是 WGSPAI 的
      // `seedance2.5`(固定 30 秒按次计费)会落到默认的 4~15 秒档位 —— 用户在下拉里
      // 选 12 秒, 平台照 30 秒出片。现在按站点文档单独解析。
      const isWgspai =
        api.id.trim().toLowerCase() === "wgspai" || api.baseUrl.trim().toLowerCase().includes("api.wgspai.cn");
      const isBinghuo =
        api.id.trim().toLowerCase() === "binghuo" || api.baseUrl.trim().toLowerCase().includes("api.7tai.cc");
      const isZhiniao =
        api.id.trim().toLowerCase() === "zhiniao" ||
        api.baseUrl.trim().toLowerCase().includes("cuai.token6688.com") ||
        api.baseUrl.trim().toLowerCase().includes("api.tokengo.love");
      // Dramaya(video.dramaya.us): 时长/分辨率/画幅逐型号不同, 且价格与分辨率相关,
      // 统一放在 models/dramayaModels.ts —— 这里只挂在同一个判定上。
      const isDramaya =
        api.id.trim().toLowerCase() === "dramaya" || isDramayaVideoBaseUrl(api.baseUrl);
      const dramayaOptions = isDramaya ? resolveDramayaVideoOptions(model) : undefined;
      // RunningHub: 「模型」就是官方端点 ID(`kling-v3.0-pro/image-to-video`),
      // 每个端点的时长 / 画幅 / 分辨率枚举都不一样 —— 档位表只能按端点查官方目录。
      // `.cn` 与 `.ai` 是同一套协议, 一并识别。
      const isRunningHub =
        isRunningHubBaseUrl(api.baseUrl) || ["runninghub", "runninghub-cn"].includes(api.id.trim().toLowerCase());
      const binghuoOptions = isBinghuo ? resolveBinghuoVideoOptions(model) : undefined;
      const wgspaiOptions = isWgspai
        ? {
            durationOptions: resolveWgspaiDurationOptions(
              model,
              Array.from({ length: 30 }, (_, index) => index + 1),
            ),
            aspectRatios: resolveWgspaiAspectRatioOptions(model, CUSTOM_ASPECT_RATIOS),
          }
        : undefined;
      const zhiniaoOptions = isZhiniao ? resolveZhiniaoVideoOptions(model) : undefined;
      // api666888「暗苗」链路: 9 个 seedance 模型, 2.5 系 4~30 秒 / 2.0 系 4~15 秒。
      // 官方主域名是 api.lk888.ai(备用 api.lk666.ai), 但同名白标站(api666888.com /
      // lingkeai.ai / lingkeai.vip)与别名 api.lingkeai.ai 在历史配置里都出现过 ——
      // 四种 baseUrl 全认, 不能让任何一边掉档位。
      const isApi666888 =
        api.id.trim().toLowerCase() === "api666888" ||
        ["api666888.com", "lingkeai", "lk888.ai", "lk666.ai"].some((host) =>
          api.baseUrl.trim().toLowerCase().includes(host),
        );
      const api666888Options = isApi666888 ? resolveApi666888VideoOptions(model) : undefined;
      // 筷子AI(aiopenapi.kuaizi.cn): 四个官方模型的时长/分辨率上限**各不相同**
      // (2.5 到 30 秒、pro 独有 4k), 档位表在 models/kuaiziModels.ts 里逐模型登记。
      // 不加这段会落到下面的通用兜底(1~30 秒 / 无分辨率下拉), 用户就看不到 4K。
      const isKuaizi = isKuaiziBaseUrl(api.baseUrl) || api.id.trim().toLowerCase() === "kz-ai";
      const kuaiziOptions = isKuaizi ? resolveKuaiziVideoOptions(model) : undefined;
      // likeai520: 平台按「该型号已开放的值」校验, 而开放值由渠道配置决定 —— 实测 2.5 与
      // mini **只开放 16:9**、fast 只到 720p。照抄官方文档会让用户选到平台直接拒的值,
      // 提交时吃一个 `supported ratio is required`。档位表见 models/likeaiModels.ts。
      const isLikeai = isLikeaiBaseUrl(api.baseUrl) || api.id.trim().toLowerCase() === "likeai520";
      const likeaiOptions = isLikeai ? resolveLikeaiVideoOptions(model) : undefined;
      // RunningHub 的档位表逐端点不同。这里的**空数组是有意义的返回值**: 表示该
      // 端点官方 schema 里没有这个参数(UI 应隐藏该控件), 或它的画幅字段收像素串、
      // 选项已在提交时折成像素。所以下面每处都先判 `.length` 再取用 —— 直接 `??`
      // 兜底是错的, 空数组不是 nullish, 会把通用档位表吃掉。
      const runningHubOptions = isRunningHub
        ? {
            durationOptions: resolveRunningHubDurationOptions(model, []),
            aspectRatios: resolveRunningHubAspectRatioOptions(model, []),
            resolutionValues: resolveRunningHubResolutionOptions(model, []),
          }
        : undefined;
      const sub2ApiDuration =
        normalizedModel === "seedance2.5" ? 30 : normalizedModel === "seedance2.0" ? 15 : undefined;
      const isSub2ApiSeedance = isSub2Api && sub2ApiDuration !== undefined;
      // 字子动画: 档位写在模型名里(zddh-Minimax-h3-480p / doubao-seedance-2-4k),
      // UI 只提供该档位一个选项; 档位不在模型名里时按文档给 720p/1080p 两档。
      const zzdhTier = isZzdh ? resolveZzdhResolutionTier(model) : null;
      const zzdhDurationRange = isZzdh ? resolveZzdhVideoDurationRange(model) : null;
      const zzdhDurationOptions = isZzdh
        ? zzdhDurationRange
          ? Array.from(
              { length: zzdhDurationRange.max - zzdhDurationRange.min + 1 },
              (_, index) => zzdhDurationRange.min + index,
            )
          : ZZDH_VIDEO_DURATION_OPTIONS
        : undefined;
      const resolutionValues = kuaiziOptions?.resolutionValues.length
        ? kuaiziOptions.resolutionValues
        : likeaiOptions?.resolutionValues.length
        ? likeaiOptions.resolutionValues
        : dramayaOptions?.resolutionValues.length
        ? dramayaOptions.resolutionValues
        : isSub2ApiSeedance
        ? normalizedModel === "seedance2.5"
          ? ["480p", "720p"]
          : ["480p", "720p", "1080p", "4k"]
        : isZzdh
          ? zzdhTier
            ? [zzdhTier]
            : ["720p", "1080p"]
          : runningHubOptions?.resolutionValues.length
            ? runningHubOptions.resolutionValues
            : api666888Options?.resolutionValues.length
              ? api666888Options.resolutionValues
              : zhiniaoOptions?.resolutionValues.length
                ? zhiniaoOptions.resolutionValues
                : binghuoOptions?.resolutionValues;
      // 字子动画画幅枚举只有 16:9 / 9:16 / 1:1(官方文档), 不要放 21:9 等超纲值。
      // WGSPAI 的白名单来自 `wgspaiProtocol`(seedance-v2 只认 9:16 / 16:9), 必须排在
      // 炳火前面 —— 两家现在是各自独立解析的, 顺序只影响可读性。
      const aspectRatios = kuaiziOptions
        ? kuaiziOptions.aspectRatios
        : likeaiOptions
        ? likeaiOptions.aspectRatios
        : dramayaOptions
        ? dramayaOptions.aspectRatios
        : isSub2ApiSeedance
        ? ["16:9", "9:16"]
        : isZzdh
          ? [...ZZDH_ASPECT_RATIOS]
          : runningHubOptions?.aspectRatios.length
            ? runningHubOptions.aspectRatios
            : (wgspaiOptions?.aspectRatios ??
              api666888Options?.aspectRatios ??
              zhiniaoOptions?.aspectRatios ??
              binghuoOptions?.aspectRatios ??
              CUSTOM_ASPECT_RATIOS);
      const durationOptions =
        ["happywan", "happywan-prime", "alibaba/happywan", "alibaba/happywan-prime"].includes(normalizedModel)
          ? Array.from({ length: 44 }, (_, index) => index + 2)
          :
        kuaiziOptions?.durationOptions.length
          ? kuaiziOptions.durationOptions
          : likeaiOptions?.durationOptions.length
          ? likeaiOptions.durationOptions
          : dramayaOptions?.durationOptions.length
          ? dramayaOptions.durationOptions
          : sub2ApiDuration !== undefined
          ? [sub2ApiDuration]
          : runningHubOptions?.durationOptions.length
            ? runningHubOptions.durationOptions
            : (wgspaiOptions?.durationOptions ??
              api666888Options?.durationOptions ??
              zhiniaoOptions?.durationOptions ??
              binghuoOptions?.durationOptions ??
              zzdhDurationOptions ??
              Array.from({ length: 30 }, (_, index) => index + 1));
      // RunningHub 的官方端点有中文名(`可灵图生视频3.0-pro`), 直接当展示名 ——
      // 端点 ID 里带斜杠, 原样显示在下拉里可读性太差。
      const runningHubEndpoint = isRunningHub ? resolveRunningHubVideoEndpoint(model) : undefined;
      const displayModelName =
        (kuaiziOptions?.label || undefined) ??
        (likeaiOptions?.label || undefined) ??
        (runningHubEndpoint ? resolveRunningHubVideoDisplayName(model) : undefined) ??
        (normalizedModel === "seedance2.5"
          ? "Seedance 2.5"
          : normalizedModel === "seedance2.0"
            ? "Seedance 2.0"
            : model);
      return {
        id: modelId,
        mediaType: "video" as const,
        displayName: `${api.name} · ${displayModelName}`,
        providerId: buildCustomProviderId(api.id),
        description: `${api.name} · ${displayModelName}`,
        expectedDurationMs: 180000,
        aspectRatios: aspectRatios.map((value) => ({ value, label: value })),
        // 默认值必须落在可选档位里: RunningHub 的端点没有 16:9 时(如纯竖屏端点)
        // 硬写 16:9 会让下拉显示一个不存在的选项。`?? "16:9"` 兜住理论上的空表。
        defaultAspectRatio: aspectRatios.includes("16:9") ? "16:9" : (aspectRatios[0] ?? "16:9"),
        durationOptions,
        // 默认时长取该平台档位表的首项, 保证「默认值一定在可选档位里」——
        // WGSPAI 的 seedance2.5 档位只有 [30], 落到通用的 5 会让下拉显示一个
        // 并不存在的选项。
        defaultDuration:
          kuaiziOptions?.defaultDuration ??
          likeaiOptions?.defaultDuration ??
          dramayaOptions?.defaultDuration ??
          sub2ApiDuration ??
          runningHubOptions?.durationOptions[0] ??
          api666888Options?.defaultDuration ??
          (zhiniaoOptions ? resolveZhiniaoDefaultDuration(zhiniaoOptions) : undefined) ??
          wgspaiOptions?.durationOptions[0] ??
          binghuoOptions?.durationOptions[0] ??
          5,
        ...(resolutionValues
          ? {
              resolutions: resolutionValues.map((value) => ({
                value,
                label: value.toUpperCase(),
              })),
              defaultResolution: resolutionValues.includes("720p") ? "720p" : resolutionValues[0],
            }
          : {}),
        // 只有知鸟链路会逐模型声明参考图上限(目前是 muse-video 的 4 张)。
        ...(zhiniaoOptions?.maxReferenceImages
          ? { maxReferenceImages: zhiniaoOptions.maxReferenceImages }
          : {}),
        pricing: resolveCustomVideoPricing(api.name, api.baseUrl, model, isBinghuo),
        profileId: profile.id,
        profileStatus: profile.status,
        profileLabel: profile.protocolLabel,
        profileUnavailableReason: profile.unavailableReason,
      };
    });
  });

  return [
    ...customVideoModels,
    ...buildRhtvCanvasVideoModels(),
    ...buildRunningHubCliVideoModels(),
    ...buildJimengCliVideoModels(),
    ...buildJimengCanvasCliVideoModels(),
    ...buildJimengNovelCliVideoModels(),
    ...wanCliVideoModels,
  ];
}

export function getVideoModel(modelId: string): VideoModelDefinition | undefined {
  return listVideoModels().find((model) => model.id === modelId);
}

export function getDefaultVideoModelId(): string {
  return listVideoModels()[0]?.id ?? "";
}

/**
 * 声明了「支持参考样音克隆」的模型名标记 —— 音频节点的「音色克隆」页只列命中它的模型
 * (选中后那一整块参考样音才有意义)。
 *
 * 显式列名的原因: 大多数平台的克隆模型名字里有 voice-clone / indextts / cosyvoice /
 * eleven 这类词, 靠它们就能认出来。
 *
 * ⚠️ 2026-09-20 修正: 原来这里还挂着 `speech[-_ ]?\d` 与 `minimax[-_ ]?(?:speech|tts)`,
 * 目的是让知鸟AI 的 `speech-2.8` 出现在克隆页(平台侧 display_name 就写着 "Voice Clone")。
 * 这个判断**方向错了**: `speech-2.8` 是**消费端** —— 它的 param_schema 里
 * **没有任何参考样音字段**, 只吃 `voice`(voice_id)。把它列进克隆页, 用户上传样音后
 * 请求照发, 平台静默忽略, 表现是「克隆了但声音没变」。
 *
 * 正确分工(见 docs/api_docs/ZhiniaoAI_MiniMax_Voice_Chain.md):
 *   voice-clone  → 「音色克隆」页(上传样音建音色, 按次一次性计费)
 *   voice-design → 「音色设计」页(文字描述建音色)
 *   speech-2.8   → 「2.8 配音」页(用 voice_id 合成, 按字符计费)
 * 所以这里**不能**再匹配 speech。
 *
 * `voice-design` 同样不算: 音色设计是「用文字描述生成音色」, 不吃参考样音。
 */
const AUDIO_VOICE_CLONE_MARKER =
  /voice[-_ ]?clone|voiceclone|indextts|cosyvoice|fish[-_ ]?speech|eleven|xtts|chatterbox/;

/**
 * 模型的操作语义 —— 端点(audioKind)不足以决定请求体, 必须再分一层。
 *
 * MiniMax 三件套都打同一个 `/v1/audio/speech`, 靠 `model` 分流; 而 `speech-2.8` 与
 * `voice-clone` 的 audioKind 都是 `speech`, 光看端点分不出「建音色」还是「合成」。
 * 所以先按 MiniMax 规则判, 未命中再退回 audioKind。
 */
function resolveAudioModelOperation(model: string, audioKind: AudioModelKind): AudioModelOperation {
  return resolveMmxVoiceOperation(model) ?? audioKind;
}

/** 从已构建的模型定义里取 operation(兼容老数据: 没有 operation 时退回按 id 重算)。 */
function resolveDefinitionOperation(model: AudioModelDefinition): AudioModelOperation {
  return model.operation ?? resolveAudioModelOperation(model.id, model.audioKind);
}

/**
 * 音频生成模型(语音合成 / 音效 / 音乐)。
 *
 * 之前 `audioModels` 只是个配置分桶(`buildCustomImageModels` 里把它排除掉),
 * 没有任何运行期消费方 —— 这里把它变成真正的模型定义, 供音频节点下拉使用。
 * 三个面板(声音克隆 / 文字转语音 / 音乐创作)的归属全部由模型名推出:
 * kind 走 resolveZzdhAudioKind, 克隆能力走 AUDIO_VOICE_CLONE_MARKER。
 *
 * 定价: 平台对音频按字符用量计费(quota_type=0 / model_ratio), 没有可按次展示的
 * 固定价, 因此不提供 pricing —— 界面上不显示价格, 而不是显示一个错误数字。
 */
function buildCustomAudioModels(): AudioModelDefinition[] {
  return useSettingsStore.getState().customApis.flatMap((api) =>
    Array.from(new Set([...(api.audioModels ?? []), ...api.models.filter(isAudioModelName)])).map((model) => {
      const modelId = buildCustomModelId(api.id, model);
      // 端点/面板归类只取决于模型名(见 ZZDH_AUDIO_KIND_PATTERNS), 与平台无关:
      // 知鸟的 `music`(Suno)、FHL 的 `suno-v3` 名字里就写着 music, 必须进「音乐创作」页。
      // 以前非字子动画平台一律当 speech, 结果是「音乐创作」页对所有其它平台恒空,
      // 而音乐模型全部错列在「文字转语音」页。
      const audioKind: AudioModelKind = resolveZzdhAudioKind(model) ?? "speech";
      const normalizedModel = model.trim().toLowerCase();
      const isRunningHubSunoSingle = normalizedModel === "rhart-audio/suno-v5.5/single";
      const isRunningHubSunoCustom = normalizedModel === "rhart-audio/suno-v5.5/custom";
      const operation =
        isRunningHubSunoSingle || isRunningHubSunoCustom
          ? "music"
          : resolveAudioModelOperation(normalizedModel, audioKind);
      const family = resolveAudioModelFamily(normalizedModel);
      // 音色表按模型解析, 不再所有模型共用一份写死的 6 音色(那是 tts-1 的清单):
      // GM 系列真实有 30 种预置音色且只输出 wav, GT 系列 6 种、支持 6 种输出格式。
      const voiceCatalog = resolveAudioVoiceCatalog(normalizedModel);
      const supportsVoiceClone = AUDIO_VOICE_CLONE_MARKER.test(normalizedModel);
      const supportsEmotion =
        supportsVoiceClone || /tts|speech|voice|gpt-4o-mini-tts|gemini.*tts/.test(normalizedModel);
      return {
        id: modelId,
        mediaType: "audio" as const,
        displayName: `${api.name} · ${model}`,
        providerId: buildCustomProviderId(api.id),
        description: `${api.name} · ${model}`,
        expectedDurationMs: audioKind === "music" ? 180000 : 45000,
        audioKind,
        // 操作语义与端点分开: MiniMax 的 voice-clone / voice-design / speech-2.8 端点相同,
        // 只有 operation 能区分「建音色」还是「合成」。
        operation,
        family,
        // 克隆/情绪是模型自身的属性, 不能只挂在 speech 上: 音效类模型
        // (eleven_text_to_sound_v2) 既不是 speech 也不是 music, 只在克隆页有位置,
        // 少这个字段它就会从三个面板里同时消失。
        supportsVoiceClone,
        supportsEmotion,
        ...(audioKind === "speech" && operation === "speech"
          ? family === "minimax"
            ? {
                /*
                 * MiniMax 海螺**不给预置音色表**。
                 *
                 * 它的音色是**资产**: `voice-clone` / `voice-design` 产出一个真实 `voice_id`,
                 * 再由 `speech-2.8` 消费 —— 没有「内置音色」这一层。以前这里走的是通用兜底
                 * 目录(GT 那套), 于是 `defaultVoice: "alloy"` 被写进节点, 界面上就出现了一个
                 * 服务端从未听说过的默认音色。UI 侧也据此改为「默认不选、只列音色库」。
                 *
                 * 输出格式保留 mp3: 那是 speech-2.8 的常规产物, 与音色来源无关。
                 */
                formatOptions: ["mp3"],
                defaultFormat: "mp3",
              }
            : {
                voiceOptions: voiceCatalog.voices.map((entry) => entry.id),
                defaultVoice: voiceCatalog.defaultVoice,
                formatOptions: voiceCatalog.formatOptions,
                defaultFormat: voiceCatalog.defaultFormat,
                // UI 需要风格说明(「Zephyr · 明亮」)与「是否支持自然语言风格指令」,
                // 这两样在扁平数组里表达不了。
                voiceCatalog,
              }
          : {}),
        ...(audioKind === "music"
          ? isSunoMusicModel(normalizedModel)
            ? {
                // 知鸟 Suno: 没有 music_length_ms(曲长由模型定), 换成 8 种 operation 的协议标记。
                musicProtocol: "suno" as const,
              }
            : isRunningHubSunoSingle || isRunningHubSunoCustom
              ? {
                  musicProtocol: "suno" as const,
                  sunoSupportedOperations: isRunningHubSunoSingle ? ["generate"] : ["custom"],
                }
              : {
                  // 字子动画等: 保持原来的「歌词 + 时长」最小集。
                  musicProtocol: "generic" as const,
                  musicLengthOptionsMs: [15000, 30000, 60000, 120000],
                  defaultMusicLengthMs: 30000,
                }
          : {}),
      };
    }),
  );
}


/**
 * 即梦画布 CLI 的音频模型(`model list --type=audio`)。
 *
 * 这份表按 CLI 的 1.2.1 实测清单抄下来（2026-12-08 核对），和即梦网页端「音频生成」
 * 的模型选择器一一对应：
 *
 * | 平台显示名 | model | 说明 |
 * |---|---|---|
 * | Seed TTS | `legacy_tts` | 上百个预置音色，`--prompt` ≤ 300 字 |
 * | Seed TTS 3.0 | `seedtts3` | 音色更全（实测 143 个），提示词 ≤ 10000 字 |
 * | 音频模型 Labs V3 / V4 | `speech_v_v3` / `speech_v_v4` | 音色 + 提示词，上限 2000 / 10000 字 |
 * | Seed Audio 1.0 | `seed_audio_v1` | **必须带 `--scenario`**：全能配音 / 文本朗读 |
 * | SeedMusic 1.0 Preview | `seed_music_1.0` | 音乐，`--duration` 30~360 秒 |
 * | MiniMax Speech 2.6/2.8 HD/Turbo | `minimax_speech_*` | 纯文本转语音 |
 *
 * 平台之后再下发新的纯 TTS 模型时，走 `buildJimengCanvasCliAudioModels()` 里的
 * 运行时补录：不在 seeds 里、目录里只声明了 `tts` 模式的一律按通用 TTS 档案接上，
 * 不需要再改代码。
 */
interface JimengAudioSeed {
  model: string;
  /** 平台上的显示名（去掉「即梦画布 CLI ·」前缀后的部分） */
  label: string;
  /** 一句话说明，取自平台模型选择器的副标题 */
  blurb: string;
  profile: Omit<JimengAudioProfile, "model">;
  isNew?: boolean;
  kind: "speech" | "music";
}

const JIMENG_AUDIO_SEEDS: JimengAudioSeed[] = [
  {
    model: "legacy_tts",
    label: "Seed TTS",
    blurb: "上百个预置音色，玩转人声配音",
    kind: "speech",
    // 1.5.0 起纯 TTS 模型的 `--voice-id` 是 required —— 不选音色平台直接拒。
    profile: { mode: "tts", supportsVoice: true, requiresVoice: true, maxPromptLength: 300 },
  },
  {
    model: "seedtts3",
    label: "Seed TTS 3.0",
    blurb: "选择音色，输入台词生成语音",
    kind: "speech",
    isNew: true,
    profile: { mode: "tts", supportsVoice: true, requiresVoice: true, maxPromptLength: 10000 },
  },
  {
    // 画布 CLI 1.6.0 的 `model ls --type=audio` 新下发的两个 TTS 模型：
    // 都要 `--voice-id` + `--prompt`，提示词上限 2000 / 10000 字。
    model: "speech_v_v3",
    label: "音频模型 Labs V3",
    blurb: "选择音色，输入台词生成语音（提示词最长 2000 字）",
    kind: "speech",
    isNew: true,
    profile: { mode: "tts", supportsVoice: true, requiresVoice: true, maxPromptLength: 2000 },
  },
  {
    model: "speech_v_v4",
    label: "音频模型 Labs V4",
    blurb: "选择音色，输入台词生成语音（提示词最长 10000 字）",
    kind: "speech",
    isNew: true,
    profile: { mode: "tts", supportsVoice: true, requiresVoice: true, maxPromptLength: 10000 },
  },
  {
    /*
     * Seed Audio 1.5 —— 1.5.2 的 CLI 里 model id 是 `seed_audio_v1_5`（不是 1.0 的
     * `seed_audio_v1`）。比 1.0 强的地方：全能配音能挂 6 段参考音频 + 1 段参考视频，
     * 提示词上限 10000 字（1.0 只有 3000），且**不再要求会员**。
     */
    model: "seed_audio_v1_5",
    label: "Seed Audio 1.5",
    blurb: "全模态参考（文本 / 音频 / 视频）、音频分轨、最长 6 分钟",
    kind: "speech",
    isNew: true,
    profile: {
      mode: "tts",
      maxPromptLength: 10000,
      supportsVoice: true,
      scenarios: [
        {
          value: "omni-dubbing",
          label: "全能配音",
          needsVoice: false,
          maxReferenceAudio: 6,
          maxReferenceImages: 1,
          maxReferenceVideo: 1,
          maxPromptLength: 10000,
        },
        { value: "text-reading", label: "文本朗读", needsVoice: true, maxPromptLength: 300 },
      ],
    },
  },
  {
    model: "seed_audio_v1",
    label: "Seed Audio 1.0",
    blurb: "通过文字描述或参考音频，创作人声、音效与配乐",
    kind: "speech",
    profile: {
      mode: "tts",
      maxPromptLength: 3000,
      vipRequired: true,
      // 音色库对这个模型同样有货（142~143 条）：全能配音里选一个音色当“声音参考”，
      // 朗读场景则是必填。
      supportsVoice: true,
      // 两个场景的 flag 表不一样：全能配音收参考素材（图 1 / 音 3），
      // 朗读则是「选音色 + 念文本」，没有参考素材这一说。
      scenarios: [
        { value: "omni-dubbing", label: "全能配音", needsVoice: false, maxReferenceAudio: 3, maxReferenceImages: 1 },
        { value: "text-reading", label: "文本朗读", needsVoice: true, maxReferenceAudio: 1 },
      ],
    },
  },
  {
    model: "seed_music_1.0",
    label: "SeedMusic 1.0 Preview",
    blurb: "描述想要的音乐，30 秒到 6 分钟",
    kind: "music",
    profile: { mode: "music", duration: { min: 30, max: 360, step: 1, default: 30 }, maxPromptLength: 4000 },
  },
  {
    model: "minimax_speech_2.6_hd",
    label: "MiniMax Speech 2.6 HD",
    blurb: "高质量文本朗读",
    kind: "speech",
    profile: { mode: "tts", supportsVoice: true, requiresVoice: true, maxPromptLength: 10000 },
  },
  {
    model: "minimax_speech_2.6_turbo",
    label: "MiniMax Speech 2.6 Turbo",
    blurb: "快速配音，高性价比",
    kind: "speech",
    profile: { mode: "tts", supportsVoice: true, requiresVoice: true, maxPromptLength: 10000 },
  },
  {
    model: "minimax_speech_2.8_hd",
    label: "MiniMax Speech 2.8 HD",
    blurb: "高质量文本朗读，人声音色更清晰自然",
    kind: "speech",
    isNew: true,
    profile: { mode: "tts", supportsVoice: true, requiresVoice: true, maxPromptLength: 10000 },
  },
  {
    model: "minimax_speech_2.8_turbo",
    label: "MiniMax Speech 2.8 Turbo",
    blurb: "快速配音，高性价比",
    kind: "speech",
    isNew: true,
    profile: { mode: "tts", supportsVoice: true, requiresVoice: true, maxPromptLength: 10000 },
  },
];

function buildJimengAudioDefinition(seed: JimengAudioSeed, model?: string): AudioModelDefinition {
  return {
    id: `${JIMENG_CANVAS_CLI_PROVIDER_ID}/${model ?? seed.model}`,
    mediaType: "audio",
    displayName: `即梦画布 CLI · ${seed.label}`,
    providerId: JIMENG_CANVAS_CLI_PROVIDER_ID,
    description: seed.blurb,
    audioKind: seed.kind,
    family: "other",
    isNew: seed.isNew,
    // 即梦的音频链路不走 HTTP body，参数全是 CLI flag —— 档案在这里。
    jimengAudio: { ...seed.profile, model: model ?? seed.model },
    formatOptions: seed.kind === "speech" ? ["mp3", "wav"] : undefined,
    defaultFormat: seed.kind === "speech" ? "mp3" : undefined,
    ...(seed.kind === "music"
      ? {
          // 通用音乐面板：歌词由提示词顶替（即梦只认一段描述），时长按档案给。
          musicProtocol: "generic" as const,
          musicLengthOptionsMs: [30000, 60000, 120000, 180000, 360000],
          defaultMusicLengthMs: (seed.profile.duration?.default ?? 30) * 1000,
        }
      : {}),
  };
}

function buildJimengCanvasCliAudioModels(): AudioModelDefinition[] {
  const seeds = JIMENG_AUDIO_SEEDS;
  const known = new Set(seeds.map((seed) => seed.model));
  // 运行时补录：画布 CLI 目录里新下发、seeds 还没登记的纯 TTS 模型（只认只声明了 `tts`
  // 模式的条目；音乐类需要时长/歌词协议，不能套通用 TTS 档案）。
  const extras: JimengAudioSeed[] = (getJimengCatalog()?.audio ?? [])
    .filter(
      (entry) =>
        !known.has(entry.model) &&
        entry.modes.length > 0 &&
        entry.modes.every((mode) => mode === "tts")
    )
    .map((entry) => {
      const label = entry.displayName || entry.model;
      const promptLimit = entry.maxPromptLength && entry.maxPromptLength > 0 ? entry.maxPromptLength : 3000;
      return {
        model: entry.model,
        label,
        blurb: `即梦画布 CLI 同步的语音模型${entry.vipRequired ? "（需会员）" : ""}`,
        kind: "speech" as const,
        profile: { mode: "tts" as const, supportsVoice: true, requiresVoice: true, maxPromptLength: promptLimit },
      };
    });
  return [...seeds, ...extras].map((seed) => buildJimengAudioDefinition(seed));
}


export function listAudioModels(): AudioModelDefinition[] {
  return [
    ...buildCustomAudioModels(),
    ...buildRunningHubCliAudioModels(),
    ...buildJimengCanvasCliAudioModels(),
    ...buildJimengNovelCliAudioModels(),
  ];
}

export function getAudioModel(modelId: string): AudioModelDefinition | undefined {
  return listAudioModels().find((model) => model.id === modelId);
}

export function getDefaultAudioModelId(): string {
  return listAudioModels()[0]?.id ?? "";
}

/**
 * 新建「AI 音频」节点时默认选哪个模型。
 *
 * 选即梦的 Seed Audio 系（1.5 优先，没有就 1.0）—— 1.5 是目前唯一
 * 「文本 + 参考音频/视频 + 分轨」都在一条链路里的模型，且不再要求会员，
 * 作为首页默认最不容易空转。
 * 没有即梦（未配置 CLI）时退回第一个非音乐模型，语义与旧行为一致。
 */
export function getPreferredAudioModelId(): string {
  const models = listAudioModels();
  const seedAudio15 = models.find((model) => model.jimengAudio?.model === "seed_audio_v1_5");
  if (seedAudio15) return seedAudio15.id;
  const seedAudio10 = models.find((model) => model.jimengAudio?.model === "seed_audio_v1");
  if (seedAudio10) return seedAudio10.id;
  const speech = models.find((model) => !isMusicKindModel(model));
  return speech?.id ?? models[0]?.id ?? "";
}

/**
 * 创作面板与模型的匹配规则 —— 四个面板各列自己真正能用的模型:
 *
 * - **音色克隆**: 只列「上传样音就能建音色」的模型(`supportsVoiceClone`)。
 *   `speech-2.8` **不在其列** —— 它是消费端, 没有参考样音字段, 列进来只会让用户
 *   传完样音发现声音没变。建音色请走 `voice-clone`。
 * - **音色设计**: 只列「文字描述就能建音色」的模型(operation = voice-design)。
 * - **2.8 配音(文字转语音)**: 列能直接合成的 TTS 模型; 排掉两个创建类
 *   (voice-clone / voice-design) —— 它们不接受要朗读的文本, 混进来会发出一条
 *   语义错误的请求。
 * - **音乐创作**: 只列 audioKind = music。
 *
 * 供应商筛选和面板筛选必须走同一套规则, 否则会出现「切了供应商但列表没变」。
 *
 * 放在这里(而不是节点组件里)是为了能被测试直接覆盖 —— 这几条规则漏一个词,
 * 表现就是「某个平台的模型整个不见了」, 很难从界面上看出来。
 *
 * 注意 `sound-effects` 类模型(字子动画的 eleven_text_to_sound_v2):
 * 节点没有「音效」页, 它靠 `eleven` 命中克隆标记落在「音色克隆」页, 不要为了「语义更准」
 * 把它排除 —— 排掉就是所有面板都看不到它。
 */
export function matchesAudioCreativePanel(model: AudioModelDefinition, mode: AudioCreativePanel): boolean {
  const operation = resolveDefinitionOperation(model);
  if (mode === "voice-clone") {
    return Boolean(model.supportsVoiceClone) && model.audioKind !== "music" && operation !== "voice-design";
  }
  if (mode === "voice-design") return operation === "voice-design";
  if (mode === "music") return model.audioKind === "music";
  return model.audioKind === "speech" && operation !== "voice-clone" && operation !== "voice-design";
}

/**
 * 即梦画布 CLI 的视频模型。
 *
 * 型号 / 分辨率 / 时长档位全部照 `dreamina-canvas model list --type=video` 的返回值抄，
 * **不要凭感觉写**：`happyhorse_1.1` 与 `wan_3.0` 的分辨率是大写 `720P/1080P`，
 * seedance 系是小写 `720p`，服务端是严格校验的。`seedance_pro_fast` 是 5~10 秒，其余 4~15（2.5 到 30）。
 * 价格不在本地估算 —— 以 CLI 运行前报价为准，所以这里不挂 pricing。
 */
/**
 * 画布 CLI 视频模型的策展表（顺序 + 中文名 + 目录不可用时的兜底能力）。
 *
 * 与图片侧同一套合并规则：目录（`model list --type=video`）是能力的权威来源，
 * 这里只保证常用模型的排列顺序，以及「一次都没同步成功过」时下拉里不为空。
 */
const CANVAS_VIDEO_CURATION: ReadonlyArray<{
  model: string;
  label: string;
  minDuration: number;
  maxDuration: number;
  resolutions: string[];
  /** 目录没同步到时兜底的参考视频额度（`m2v` 的 `references.types[video].max`）。 */
  maxVideos?: number;
}> = [
  // 样片模式的专用模型（CLI 1.1.1 起）：只有 480p，便宜快速出小样；满意后用
  // `node promote video-sample` 转成正式分辨率，别直接拿它当成品。
  { model: "seedance_2.5_draft", label: "Seedance 2.5 样片", minDuration: 4, maxDuration: 30, resolutions: ["480p"], maxVideos: 10 },
  { model: "seedance_2.5", label: "Seedance 2.5", minDuration: 4, maxDuration: 30, resolutions: ["480p", "720p", "1080p"], maxVideos: 10 },
  // Flash 的档位旧 CLI 通道和画布通道不一样：画布通道是 480p/720p；旧 CLI 通道实测只有 720p
  //（CLI 1.4.22 本地只放行 720p，传 1080p/4k 都会报
  // `video_resolution 1080p requires model_version seedance2.0_vip or seedance2.5`）。
  { model: "seedance_2.5_flash", label: "Seedance 2.5 Flash", minDuration: 4, maxDuration: 30, resolutions: ["480p", "720p"], maxVideos: 5 },
  { model: "seedance_2.0_vip", label: "Seedance 2.0 VIP", minDuration: 4, maxDuration: 15, resolutions: ["720p", "1080p", "4k"], maxVideos: 3 },
  { model: "seedance_2.0_fast_vip", label: "Seedance 2.0 Fast VIP", minDuration: 4, maxDuration: 15, resolutions: ["720p"], maxVideos: 3 },
  { model: "seedance_2.0_mini", label: "Seedance 2.0 Mini", minDuration: 4, maxDuration: 15, resolutions: ["720p"], maxVideos: 3 },
  // 1.0 没有 m2v：一段参考视频都不收，兜底保持 undefined（=由协议判定为 0）。
  { model: "seedance_pro_fast", label: "Seedance 1.0 Fast", minDuration: 5, maxDuration: 10, resolutions: ["720p", "1080p"] },
  { model: "happyhorse_1.1", label: "HappyHorse 1.1", minDuration: 4, maxDuration: 15, resolutions: ["720P", "1080P"] },
  // Wan 3.0 的 m2v 也收视频（目录：图 10 / 视频 5 / 音频 5）—— 它不是 seedance，
  // 但同属画布通道，兜底值一样要给，否则目录缓存旧了就会误标成不支持。
  { model: "wan_3.0", label: "Wan 3.0", minDuration: 4, maxDuration: 15, resolutions: ["720P", "1080P"], maxVideos: 5 },
];

function buildJimengCanvasCliVideoModels(): VideoModelDefinition[] {
  const catalog = getJimengCatalog();
  const entries = new Map<string, JimengCatalogEntry>(
    (catalog?.video ?? []).map((entry) => [entry.model, entry])
  );

  const known = new Set(CANVAS_VIDEO_CURATION.map((item) => item.model));
  const extras: Array<{
    model: string;
    label: string;
    minDuration: number;
    maxDuration: number;
    resolutions: string[];
    maxVideos?: number;
  }> = (catalog?.video ?? [])
    .filter((entry) => !known.has(entry.model) && entry.resolutions.length > 0)
    .map((entry) => ({
      model: entry.model,
      label: entry.displayName,
      minDuration: entry.durations[0] ?? 4,
      maxDuration: entry.durations[entry.durations.length - 1] ?? 15,
      resolutions: entry.resolutions,
      maxVideos: entry.maxVideoReferences,
    }));

  return [...CANVAS_VIDEO_CURATION, ...extras].map(
    ({ model, label, minDuration, maxDuration, resolutions, maxVideos }) => {
      const entry = entries.get(model);
      const durationOptions = entry?.durations.length
        ? entry.durations
        : Array.from(
            { length: maxDuration - minDuration + 1 },
            (_, index) => index + minDuration
          );
      const tiers = entry?.resolutions.length ? entry.resolutions : resolutions;
      // 画幅取「目录声明」与「节点通用档位」的交集：目录里偶见 9:21 这类反向比例，
      // 节点侧不提供，直接放进下拉会选不出来。
      const aspectRatios = entry?.aspectRatios.length
        ? CUSTOM_ASPECT_RATIOS.filter((value) => entry.aspectRatios.includes(value))
        : [];
      // 目录是权威；但两个坑要兜住：
      // ① 24h 缓存可能是升级前写的，缺 `maxVideoReferences`；
      // ② Rust 的 `serde(default)` 会把缺失字段补成 0，前端看到的就是「额度 0」。
      // 0 与「该模型确实不收视频」无法区分，所以 0 一律退回策展表兜底 ——
      // 表里没有的模型（vidu / happyhorse）兜底仍是 undefined，判定结果不受影响。
      const catalogVideoQuota = entry?.maxVideoReferences;
      const videoQuota = catalogVideoQuota ? catalogVideoQuota : maxVideos;

      return {
        id: `${JIMENG_CANVAS_CLI_PROVIDER_ID}/${model}`,
        mediaType: "video" as const,
        displayName: `即梦画布 CLI · ${label}`,
        providerId: JIMENG_CANVAS_CLI_PROVIDER_ID,
        // 必须显式带上：节点用 `getVideoModelProfile(model.profileId)` 取协议档案，
        // 漏了就会掉到通用 OpenAI Video 档案 —— 参考视频判定、协议标签全跟着错。
        profileId: "jimeng-canvas",
        description: `即梦画布 CLI · ${label}`,
        expectedDurationMs: 600000,
        aspectRatios: (aspectRatios.length ? aspectRatios : CUSTOM_ASPECT_RATIOS).map((value) => ({
          value,
          label: value,
        })),
        defaultAspectRatio: "16:9",
        durationOptions,
        defaultDuration: durationOptions.includes(5) ? 5 : durationOptions[0],
        resolutions: tiers.map((value) => ({ value, label: value.toUpperCase() })),
        defaultResolution: tiers[0],
        // 图片额度优先取 `references.types[image]`：m2v 的总数是「图 + 视频 + 音频」之和
        // （2.5 系 50 = 30 图 + 10 视频 + 10 音频），拿总数当图片上限会放用户塞 50 张。
        maxReferenceImages: entry?.maxImageReferences || entry?.maxReferences || undefined,
        // 参考视频额度只能来自目录的 `references.types`：只看 `references.max` 会把
        // 「m2v 只收图」的模型（vidu Q2/Q3）也当成收视频，节点就会误标「已引用」。
        maxReferenceVideos: videoQuota,
        pricing: createPointsOnlyPricing(({ resolution, extraParams }) => {
          const target = resolution || tiers[0];
          const perSecond =
            jimengAutoVideoUnitCredits(model, target)
            ?? jimengVideoCreditsPerSecond(model, target, tiers[0]);
          return perSecond * Math.max(1, Number(extraParams?.duration) || 5);
        }),
      };
    }
  );
}

/**
 * 旧 CLI（`dreamina`）的视频模型。
 *
 * 型号集合以服务端白名单为准（后端探针同步回来的 `legacy.video`），这里只决定：
 * - 常用型号的排列顺序与中文名（curated）；
 * - 清单里多出来的长尾型号追加在末尾（label 用它的 `model_version` 本身）；
 * - `legacy` 还没同步到（null）时，用 curated 的兜底档位/时长撑住下拉。
 *
 * 档位/时长有清单时以清单为准：旧 CLI 的本地校验比服务端严 —— 除 `seedance2.5`
 * 与 `seedance2.0_vip` 外只放行 720p（`seedance2.5_flash` 也是 720p，以前误写成
 * 720p/1080p/4k，选中 1080p 必然报错）。
 */
function buildJimengCliVideoModels(): VideoModelDefinition[] {
  const legacy = getLegacyJimengCatalog();
  const fromCli = new Map((legacy?.video ?? []).map((entry) => [entry.version, entry]));
  const catalogVersions = legacy ? new Set(fromCli.keys()) : null;

  const curated: Array<{
    version: string;
    label: string;
    minDuration: number;
    maxDuration: number;
    resolutions: string[];
  }> = [
    { version: "seedance2.6", label: "Seedance 2.6", minDuration: 4, maxDuration: 30, resolutions: ["720p"] },
    { version: "seedance2.6_flash", label: "Seedance 2.6 Flash", minDuration: 4, maxDuration: 30, resolutions: ["720p"] },
    { version: "seedance2.5", label: "Seedance 2.5", minDuration: 4, maxDuration: 30, resolutions: ["480p", "720p", "1080p"] },
    { version: "seedance2.5_flash", label: "Seedance 2.5 Flash", minDuration: 4, maxDuration: 30, resolutions: ["720p"] },
    { version: "seedance2.0_vip", label: "Seedance 2.0 VIP", minDuration: 4, maxDuration: 15, resolutions: ["720p", "1080p", "4k"] },
    { version: "seedance2.0fast_vip", label: "Seedance 2.0 Fast VIP", minDuration: 4, maxDuration: 15, resolutions: ["720p"] },
    { version: "seedance2.0fast", label: "Seedance 2.0 Fast", minDuration: 4, maxDuration: 15, resolutions: ["720p"] },
    { version: "seedance2.0", label: "Seedance 2.0", minDuration: 4, maxDuration: 15, resolutions: ["720p"] },
    { version: "seedance2.0mini", label: "Seedance 2.0 Mini", minDuration: 4, maxDuration: 15, resolutions: ["720p"] },
    { version: "seedance1.0fast", label: "Seedance 1.0 Fast", minDuration: 5, maxDuration: 10, resolutions: ["720p"] },
    { version: "wan3.0", label: "Wan 3.0", minDuration: 4, maxDuration: 15, resolutions: ["720p"] },
    { version: "wan_3.0_prime", label: "Wan 3.0 Prime", minDuration: 4, maxDuration: 15, resolutions: ["720p"] },
    { version: "happyhorse1.1", label: "HappyHorse 1.1", minDuration: 4, maxDuration: 15, resolutions: ["720p"] },
    { version: "happyhorse_1.0", label: "HappyHorse 1.0", minDuration: 4, maxDuration: 15, resolutions: ["720p"] },
    { version: "dreamina_happywan", label: "HappyWan", minDuration: 4, maxDuration: 45, resolutions: ["720p"] },
    { version: "dreamina_happywan_prime", label: "HappyWan Prime", minDuration: 4, maxDuration: 45, resolutions: ["720p"] },
    { version: "dreamina_vidu_q2", label: "Vidu Q2", minDuration: 4, maxDuration: 10, resolutions: ["720p"] },
    { version: "dreamina_vidu_q3", label: "Vidu Q3", minDuration: 4, maxDuration: 16, resolutions: ["720p"] },
    { version: "dreamina_yling_video_4", label: "Kling 4.0", minDuration: 4, maxDuration: 30, resolutions: ["720p"] },
    { version: "dreamina_pixverse_7", label: "PixVerse V7", minDuration: 4, maxDuration: 60, resolutions: ["720p"] },
    { version: "dreamina_dreamvideo", label: "DreamVideo", minDuration: 4, maxDuration: 15, resolutions: ["720p"] },
    { version: "3.0_fast", label: "视频 3.0 Fast", minDuration: 5, maxDuration: 10, resolutions: ["720p"] },
    { version: "3.0fast", label: "视频 3.0", minDuration: 5, maxDuration: 10, resolutions: ["720p"] },
  ];
  // 清单在手就按清单过滤：服务端已经下线的型号不再出现在下拉里。
  const visibleCurated = catalogVersions
    ? curated.filter((item) => catalogVersions.has(item.version))
    : curated;
  const known = new Set(visibleCurated.map((item) => item.version));
  const extras = (legacy?.video ?? [])
    .filter((entry) => !known.has(entry.version) && entry.resolutions.length > 0)
    .map((entry) => ({
      version: entry.version,
      label: entry.version,
      minDuration: entry.minDuration ?? 4,
      maxDuration: entry.maxDuration ?? 15,
      resolutions: entry.resolutions,
    }));

  return [...visibleCurated, ...extras].map(
    ({ version, label, minDuration, maxDuration, resolutions }) => {
      const entry = fromCli.get(version);
      // CLI 的 `-h` 声明 / 服务端探针比兜底表可信：它同时给出分辨率与时长区间。
      const tiers = entry?.resolutions.length ? entry.resolutions : resolutions;
      const lower = entry?.minDuration ?? minDuration;
      const upper = entry?.maxDuration ?? maxDuration;
      return {
        id: `${JIMENG_CLI_PROVIDER_ID}/${version}`,
        mediaType: "video" as const,
        displayName: `即梦 CLI · ${label}`,
        providerId: JIMENG_CLI_PROVIDER_ID,
        // 同上：缺 profileId 会掉进通用档案，`multimodal2video` 的参考视频额度就判不出来。
        profileId: "jimeng-cli",
        description: `即梦 CLI · ${label}`,
        expectedDurationMs: 300000,
        aspectRatios: CUSTOM_ASPECT_RATIOS.map((value) => ({ value, label: value })),
        defaultAspectRatio: "16:9",
        durationOptions: Array.from(
          { length: Math.max(1, upper - lower + 1) },
          (_, index) => index + lower
        ),
        defaultDuration: 5,
        resolutions: tiers.map((value) => ({ value, label: value.toUpperCase() })),
        defaultResolution: tiers[0],
        pricing: createPointsOnlyPricing(
          ({ resolution, extraParams }) =>
            jimengVideoCreditsPerSecond(version, resolution, tiers[0]) *
            Math.max(1, Number(extraParams?.duration) || 5)
        ),
      };
    }
  );
}

/**
 * 画布模型的参数档位全部来自该模型的实时 schema。
 *
 * 为什么不能写死：画布每个模型的字段名和取值都不同 —— H3 的比例叫 `aspectRatio`、
 * 只有 480p/768p 两档、时长 4–15 秒；seedream 的比例叫 `whAspectRatio`、分辨率只有
 * 1K/2K。写死一份"通用档位"等于给用户发一批必被服务端拒绝的选项。
 *
 * schema 还没拉到（首次启动、尚未登录）时，退回一组保守的常见档位：只影响下拉里能选
 * 什么，提交时 Rust 侧仍会按实时 schema 过滤，不会把不支持的字段发出去。
 */
const RHTV_CANVAS_FALLBACK_ASPECT_RATIOS = ["16:9", "9:16", "1:1", "4:3", "3:4"];

function rhtvSpec(modelCode: string, semantic: RhtvParamSpec["semantic"]) {
  return getRhtvSpec(modelCode).find((spec) => spec.semantic === semantic);
}

function rhtvSelectOptions(
  modelCode: string,
  semantic: RhtvParamSpec["semantic"],
): Array<{ value: string; label: string }> {
  const spec = rhtvSpec(modelCode, semantic);
  const options = (spec?.options ?? [])
    // 空值代表"自适应"，不能作为可选项提交。
    .filter((option) => option.value.length > 0)
    .map((option) => ({ value: option.value, label: option.label || option.value }));
  return options;
}

function rhtvAspectRatios(modelCode: string): Array<{ value: string; label: string }> {
  const options = rhtvSelectOptions(modelCode, "aspectRatio");
  return options.length > 0
    ? options
    : RHTV_CANVAS_FALLBACK_ASPECT_RATIOS.map((value) => ({ value, label: value }));
}

function rhtvResolutions(modelCode: string): Array<{ value: string; label: string }> {
  return rhtvSelectOptions(modelCode, "resolution").map((option) => ({
    value: option.value,
    label: option.value.toUpperCase(),
  }));
}

/** slider 型时长（H3 是 4–15 秒）展开成离散档位。 */
function rhtvDurations(modelCode: string): number[] {
  const spec = rhtvSpec(modelCode, "duration");
  const min = spec?.min ?? 1;
  const max = spec?.max ?? 0;
  if (max < min) return [];
  const step = Math.max(1, Math.round(spec?.step ?? 1));
  const values: number[] = [];
  for (let value = Math.round(min); value <= Math.round(max) && values.length < 60; value += step) {
    values.push(value);
  }
  return values;
}

function rhtvDefault<T extends string | number>(
  modelCode: string,
  semantic: RhtvParamSpec["semantic"],
  fallback: T,
): T {
  const spec = rhtvSpec(modelCode, semantic);
  const raw = spec?.defaultValue;
  if (raw == null || raw === "") return fallback;
  const parsed = typeof fallback === "number" ? Number(raw) : raw;
  return (Number.isNaN(parsed) ? fallback : parsed) as T;
}

function buildRhtvCanvasVideoModels(): VideoModelDefinition[] {
  return getRhtvCatalog()
    .video.filter((item) => item.available !== false)
    .map((item) => {
      const durations = rhtvDurations(item.modelCode);
      const resolutions = rhtvResolutions(item.modelCode);
      return {
        id: `${RHTV_CANVAS_PROVIDER_ID}/${item.modelCode}`,
        mediaType: "video" as const,
        displayName: `RunningHub 画布 · ${item.name ?? item.modelCode}`,
        providerId: RHTV_CANVAS_PROVIDER_ID,
        description: `RunningHub 画布 · ${item.modelCode}`,
        expectedDurationMs: 300000,
        aspectRatios: rhtvAspectRatios(item.modelCode),
        defaultAspectRatio: rhtvDefault(item.modelCode, "aspectRatio", "16:9"),
        // 拿不到 schema 时给一段常见时长，避免下拉是空的。
        durationOptions: durations.length > 0 ? durations : [5, 10],
        defaultDuration: rhtvDefault(item.modelCode, "duration", durations[0] ?? 5),
        resolutions,
        defaultResolution: rhtvDefault(item.modelCode, "resolution", resolutions[0]?.value ?? ""),
      };
    });
}

function buildRhtvCanvasImageModels(): ImageModelDefinition[] {
  return getRhtvCatalog()
    .image.filter((item) => item.available !== false)
    .map((item) => {
      const resolutions = rhtvResolutions(item.modelCode);
      return {
        id: `${RHTV_CANVAS_PROVIDER_ID}/${item.modelCode}`,
        mediaType: "image" as const,
        displayName: `RunningHub 画布 · ${item.name ?? item.modelCode}`,
        providerId: RHTV_CANVAS_PROVIDER_ID,
        description: `RunningHub 画布 · ${item.modelCode}`,
        eta: "1-3min",
        expectedDurationMs: 180000,
        defaultAspectRatio: rhtvDefault(item.modelCode, "aspectRatio", "1:1"),
        defaultResolution: rhtvDefault(item.modelCode, "resolution", resolutions[0]?.value ?? ""),
        aspectRatios: rhtvAspectRatios(item.modelCode),
        resolutions,
        // 画布的图生图与文生图是同一个模型编码，模式由"有没有参考图"决定，
        // 与标准模型 API 的 endpoint 拆分方式不同。
        resolveRequest: ({ referenceImageCount }: { referenceImageCount: number }) => ({
          requestModel: `${RHTV_CANVAS_PROVIDER_ID}/${item.modelCode}`,
          modeLabel: referenceImageCount > 0 ? "编辑模式" : "生成模式",
        }),
      };
    });
}

/**
 * RunningHub CLI 与 HTTP 版共用官方端点 ID，但走本机 `rh model run`。
 * 只注册 CLI 本地 catalog 中存在的端点，避免用户选中 CLI 后才发现端点不可用。
 */
function buildRunningHubCliVideoModels(): VideoModelDefinition[] {
  // The CLI catalog is not bundled into the frontend. Keep a broad fallback for
  // web preview and use the complete local catalog when the desktop bridge has
  // exposed it through settings.
  const endpoints = [
    "rhart-video-s/text-to-video",
    "rhart-video-s-official/text-to-video",
    "rhart-video-s-official/text-to-video-pro",
    "kling-v3.0-pro/text-to-video",
    "kling-v3.0-std/text-to-video",
    "kling-video-o3-pro/text-to-video",
    "kling-video-o3-std/text-to-video",
    "kling-video-o1/text-to-video",
    "kling-v2.6-pro/text-to-video",
    "kling-v2.5-turbo-pro/text-to-video",
    "kling-v2.5-turbo-std/text-to-video",
    "rhart-video-v3.1-pro/text-to-video",
    "rhart-video-v3.1-fast/text-to-video",
    "rhart-video-v3.1-pro-official/text-to-video",
    "rhart-video-v3.1-fast-official/text-to-video",
    "rhart-video-g/text-to-video",
    "rhart-video-g-official/text-to-video",
    "minimax/hailuo-02/t2v-pro",
    "minimax/hailuo-2.3/t2v-pro",
    "minimax/hailuo-02/t2v-standard",
    "minimax/hailuo-2.3/t2v-standard",
    "vidu/text-to-video-q3-pro",
    "vidu/text-to-video-q3-turbo",
    "vidu/text-to-video",
    "alibaba/wan-2.6/text-to-video",
    "seedance-v1.5-pro/text-to-video",
    "seedance-v1.5-pro/text-to-video-fast",
    "rhart-video/sparkvideo-2.0/text-to-video",
    "rhart-video/sparkvideo-2.0-fast/text-to-video",
    "bytedance/seedance-2.5-token/text-to-video",
    "minimax/hailuo-h3/text-to-video",
    "alibaba/wan-2.7/text-to-video",
    "pixverse-v6/text-to-video",
    "alibaba/wan-2.5-preview/text-to-video",
    "bytedance/seedance-2.0-global/text-to-video",
    "alibaba/happyhorse-1.0/text-to-video",
    "kling-v3-4k/text-to-video",
    "kling-video-o3-4k/text-to-video",
    "skyreels-v4/text-to-video-std",
    "gemini-omni-flash/text-to-video",
    "pixverse-v5.5/text-to-video",
    "vidu/text-to-video-q3-pro-fast",
    "pixverse-v5.6/text-to-video",
    "minimax/nova-video-2.0/text-to-video",
    "minimax/nova-video-2.0-fast/text-to-video",
    "minimax/eva-video-2.0/text-to-video",
    "minimax/eva-video-2.0-fast/text-to-video",
  ];
  const seenFamilies = new Set<string>();
  return endpoints
    .map((endpoint) => resolveRunningHubVideoEndpoint(endpoint))
    .filter((spec): spec is NonNullable<typeof spec> => Boolean(spec))
    .filter((spec) => runningHubEndpointSupportsInput(spec, "text"))
    .filter((spec) => {
      const family = spec.endpoint.replace(/\/text-to-video$/, "");
      if (seenFamilies.has(family)) return false;
      seenFamilies.add(family);
      return true;
    })
    .map((spec) => ({
      id: `${RUNNINGHUB_CLI_PROVIDER_ID}/${spec.endpoint}`,
      mediaType: "video" as const,
      displayName: `RunningHub CLI · ${resolveRunningHubVideoDisplayName(spec.endpoint)}`,
      providerId: RUNNINGHUB_CLI_PROVIDER_ID,
      description: `RunningHub CLI · ${resolveRunningHubVideoDisplayName(spec.endpoint)}`,
      expectedDurationMs: 300000,
      aspectRatios: (spec.ratios.length ? spec.ratios : CUSTOM_ASPECT_RATIOS).map((value) => ({ value, label: value })),
      defaultAspectRatio: spec.ratios[0] ?? "16:9",
      durationOptions: spec.durations.length ? spec.durations : Array.from({ length: 30 }, (_, index) => index + 1),
      defaultDuration: spec.durations[0] ?? 5,
      ...(spec.resolutions.length
        ? {
            resolutions: spec.resolutions.map((value) => ({ value, label: value.toUpperCase() })),
            defaultResolution: spec.resolutions[0],
          }
        : {}),
      profileId: "runninghub-model",
      profileStatus: "verified" as const,
    }));
}

function buildRunningHubCliAudioModels(): AudioModelDefinition[] {
  return [
    ["rhart-audio/text-to-audio/speech-2.8-turbo", "speech"],
    ["rhart-audio/text-to-audio/speech-2.8-hd", "speech"],
    ["rhart-audio/text-to-audio/speech-02-turbo", "speech"],
    ["minimax/music-2.6/text-to-music", "music"],
    ["minimax/music-2.6/text-to-instrumental", "music"],
    ["rhart-audio/suno-v5/single", "music"],
    ["rhart-audio/suno-v5/custom", "music"],
    ["rhart-audio/suno-v5.5/single", "music"],
    ["rhart-audio/suno-v5.5/custom", "music"],
    ["rhart-audio/suno-v4.5/single", "music"],
    ["rhart-audio/suno-v4.5/custom", "music"],
  ].map(([model, kind]) => {
    const audioKind = kind as AudioModelKind;
    const isSuno = model.includes("/suno-");
    return {
      id: `${RUNNINGHUB_CLI_PROVIDER_ID}/${model}`,
      mediaType: "audio" as const,
      displayName: `RunningHub CLI · ${model.split("/").pop()}`,
      providerId: RUNNINGHUB_CLI_PROVIDER_ID,
      description: `RunningHub CLI · ${model}`,
      audioKind,
      family: model.includes("suno") ? "suno" : resolveAudioModelFamily(model),
      operation: audioKind === "music" ? "music" : "speech",
      musicProtocol: isSuno ? "suno" : audioKind === "music" ? "generic" : undefined,
      sunoSupportedOperations: isSuno ? (model.endsWith("/single") ? ["generate"] : ["custom"]) : undefined,
      audioUiProtocol: model.includes("doubao") ? "doubao-tts" : undefined,
      formatOptions: audioKind === "speech" ? ["mp3", "wav"] : undefined,
      defaultFormat: audioKind === "speech" ? "mp3" : undefined,
    };
  });
}

/** 即梦图片的画幅枚举(取自 CLI `--help`), 注意不含自定义平台用的 5:4 / 4:5。 */
const JIMENG_CLI_IMAGE_ASPECT_RATIOS = ["21:9", "16:9", "3:2", "4:3", "1:1", "3:4", "2:3", "9:16"] as const;

/**
 * 即梦图片各版本支持的档位兜底表 —— 只在「没有任何清单」时使用；
 * 有 CLI 声明 / 服务端探针结果时一律以清单为准。
 * 3.x 只有 1K/2K；5.5 / 5.0 Flash 是 1.5K/2K；5.0Pro 多一档 1.5K；
 * Image2.x / Max / N 系是 1K/2K/4K（N-3.0 多一档 8K）。
 */
function resolveJimengCliImageResolutions(version: string): string[] {
  switch (version) {
    case "3.0":
    case "3.1":
    case "aesthetic8.2":
      return ["1k", "2k"];
    case "5.0Pro":
      return ["1.5k", "2k", "4k"];
    case "5.5":
    case "5.0Flash":
      return ["1.5k", "2k"];
    case "N-3.0":
      return ["1k", "2k", "4k", "8k"];
    case "Image2":
    case "Image2.5Flash":
    case "Image2.5Pro":
    case "Image2.6Flash":
    case "Image2.6Pro":
    case "ImageMax1.0":
    case "N-2.1":
    case "N-Pro":
      return ["1k", "2k", "4k"];
    default:
      // 4.x 系、5.0、5.0lite、Anycook
      return ["2k", "4k"];
  }
}

/**
 * 即梦 CLI 的图片模型。它走本机 CLI, 没有 API Key, 所以不出现在「密钥」页的
 * 平台列表里 —— 图片模型选择器要靠 {@link isApiKeylessProvider} 放行。
 *
 * 有没有参考图决定走 `text2image` 还是 `image2image`, 由 Rust 侧按参考图数量决定。
 */
/**
 * 即梦画布 CLI 的图片模型（型号与档位照 `model list --type=image` 原样抄）。
 *
 * 显示名按即梦画布网页端的实际叫法（用户对照截图确认的）：
 * `lib_f` = Image 2.5 Flash、`lib_s` = Image 2.5 Pro、`oa_it` = Image 2、
 * `yc_mj82` = MJ 8.2、`gg_bp` / `gg_bp_21` = 图片 2.0 / 2.1（2.1 中文文字强）。
 * CLI 只回 model/modes/flags，没有描述字段，这些对照关系是唯一能说清「这是什么」的来源。
 */
/**
 * 画布 CLI 图片模型的**策展表**：只决定「顺序」和「中文名」。
 *
 * 档位不在这里写死 —— 那部分由 `dreamina-canvas model list` 自动同步（见 `jimengCatalog.ts`），
 * 平台加档位/改档位不用发版。`fallbackTiers` 只在「从来没同步成功过」时兜底，
 * 保证离线或未登录时下拉里不是空的。
 */
const CANVAS_IMAGE_CURATION: ReadonlyArray<{
  model: string;
  label: string;
  fallbackTiers: string[];
}> = [
  { model: "seedream_5.5", label: "Seedream 5.5", fallbackTiers: ["1.5K", "2K", "3K"] },
  { model: "seedream_5.0_pro", label: "Seedream 5.0 Pro", fallbackTiers: ["1.5K", "2K", "4K"] },
  { model: "high_aes_general_v50_flash", label: "Seedream 5.0 Flash", fallbackTiers: ["1.5K", "2K", "4K"] },
  { model: "seedream_5.0_lite", label: "Seedream 5.0 Lite", fallbackTiers: ["2K", "4K"] },
  { model: "seedream_4.7", label: "Seedream 4.7", fallbackTiers: ["1K", "2K", "4K"] },
  { model: "seedream_4.5", label: "Seedream 4.5", fallbackTiers: ["2K", "4K"] },
  { model: "jm_image_model_lib_26_s", label: "GPT Image 2.6 Pro（精细）", fallbackTiers: ["1K", "2K", "4K"] },
  { model: "jm_image_model_lib_26_f", label: "GPT Image 2.6 Flash（高速）", fallbackTiers: ["1K", "2K", "4K"] },
  { model: "jm_image_model_lib_s", label: "GPT Image 2.5 Pro（精细）", fallbackTiers: ["1K", "2K", "4K"] },
  { model: "jm_image_model_lib_f", label: "GPT Image 2.5 Flash（高速）", fallbackTiers: ["1K", "2K", "4K"] },
  { model: "jm_image_model_oa_it", label: "GPT Image 2（生成与编辑）", fallbackTiers: ["1K", "2K", "4K"] },
  { model: "jm_image_model_gg_bp_3", label: "香蕉 3.0（8K 超清）", fallbackTiers: ["1K", "2K", "4K", "8K"] },
  { model: "jm_image_model_gg_bp_21", label: "香蕉 2.1（中文文字强）", fallbackTiers: ["1K", "2K", "4K"] },
  { model: "jm_image_model_gg_bp", label: "香蕉 Pro", fallbackTiers: ["1K", "2K", "4K"] },
  { model: "jm_image_model_anycook", label: "Anycook 1.0", fallbackTiers: ["2K", "4K"] },
  { model: "jimeng_smart_image_v1", label: "即梦 ImageMax 1.0", fallbackTiers: ["1K", "2K", "4K"] },
  { model: "jm_image_model_yc_mj82", label: "MJ 8.2", fallbackTiers: ["1K", "2K"] },
];

function buildJimengCanvasCliImageModels(): ImageModelDefinition[] {
  const catalog = getJimengCatalog();
  const entries = new Map<string, JimengCatalogEntry>(
    (catalog?.image ?? []).map((entry) => [entry.model, entry])
  );

  // 策展项在前，目录里多出来的（平台上新、我们还没登记）追加到末尾。
  // 目录在手时按目录过滤策展项：平台已下线的型号（如 seedream 4.6/4.1/4.0）不再出现。
  const catalogModels = catalog ? new Set(entries.keys()) : null;
  const visibleCuration = catalogModels
    ? CANVAS_IMAGE_CURATION.filter((item) => catalogModels.has(item.model))
    : CANVAS_IMAGE_CURATION;
  const known = new Set(visibleCuration.map((item) => item.model));
  const extras: Array<{ model: string; label: string; fallbackTiers: string[] }> = (
    catalog?.image ?? []
  )
    .filter((entry) => !known.has(entry.model) && entry.resolutions.length > 0)
    .map((entry) => ({
      model: entry.model,
      label: entry.displayName || entry.model,
      fallbackTiers: entry.resolutions,
    }));

  return [...visibleCuration, ...extras].map(({ model, label, fallbackTiers }) => {
    const entry = entries.get(model);
    const tiers = entry?.resolutions.length ? entry.resolutions : fallbackTiers;
    const aspectRatios = entry?.aspectRatios.length ? entry.aspectRatios : [...JIMENG_CLI_IMAGE_ASPECT_RATIOS];
    // 固定张数模型（MJ 8.2）：`--count` 必填且 min==max，界面上只能选一档，
    // 一档就是平台要求的张数 —— 给 2/3/4 档等于给一个必然失败的选项。
    const fixedCount = entry?.fixedCount ?? null;
    const countUpperBound = fixedCount
      ? 1
      : Math.max(1, Math.min(IMAGE_GENERATION_COUNT_MAX, entry?.maxCount ?? IMAGE_GENERATION_COUNT_MAX));

    return {
      id: `${JIMENG_CANVAS_CLI_PROVIDER_ID}/${model}`,
      mediaType: "image" as const,
      displayName: `即梦画布 CLI · ${label}`,
      providerId: JIMENG_CANVAS_CLI_PROVIDER_ID,
      description: `即梦画布 CLI · ${label}`,
      eta: "1min",
      expectedDurationMs: 180000,
      defaultAspectRatio: "1:1",
      defaultResolution: tiers[1] ?? tiers[0],
      aspectRatios: aspectRatios.map((value) => ({ value, label: value })),
      resolutions: tiers.map((value) => ({ value, label: value })),
      ...(fixedCount ? { imagesPerCountUnit: fixedCount } : {}),
      maxImageCountUnits: countUpperBound,
      ...(entry?.maxPromptLength ? { maxPromptLength: entry.maxPromptLength } : {}),
      ...(entry?.maxImageReferences || entry?.maxReferences
        ? { maxReferenceImages: entry.maxImageReferences || entry.maxReferences }
        : {}),
      // 按张计费：节点上选几张就扣几张的分，报价必须跟着乘。
      countAffectsPricing: true,
      pricing: createPointsOnlyPricing(({ resolution, extraParams }) => {
        const target = resolution || tiers[1] || tiers[0];
        // 自动报价优先（用户点过「刷新积分价格」就有），其次人工实测表，都没有就不显示价格。
        const unitCredits =
          jimengAutoImageUnitCredits(model, target)
          ?? jimengImageCredits(JIMENG_CANVAS_IMAGE_MODEL_KEYS[model], target);
        // 两张表都是**单张**价（实测 MJ 8.2 一档 4 张共 20 → 单张 5）。
        // 上下文里的 `count` 是节点上的**档位**，一档多张的模型要再乘一次。
        const units = Math.max(1, Number(extraParams?.count) || 1);
        const images = fixedCount ? units * fixedCount : units;
        return unitCredits * images;
      }),
      resolveRequest: ({ referenceImageCount }) => ({
        requestModel: `${JIMENG_CANVAS_CLI_PROVIDER_ID}/${model}`,
        modeLabel: referenceImageCount > 0 ? "编辑模式" : "生成模式",
      }),
    };
  });
}

/**
 * 即梦短剧 CLI（`jimeng-novel`）的图片模型。
 *
 * 模型目录未登录时拉不到，先用 skill 文档里确认过的默认模型兜底；登录后由
 * `jimeng_novel_model_catalog` 同步真实目录（含 `model describe` 的档位/参考上限）。
 */
const NOVEL_IMAGE_FALLBACK: ReadonlyArray<{
  modelId: string;
  name: string;
  resolutions: string[];
  maxImageReferences?: number;
}> = [
  {
    modelId: "gpt_image_2_5_sunburst",
    name: "智能图片 V2.5 Pro",
    resolutions: ["1K", "2K", "4K"],
    maxImageReferences: 16,
  },
];

function buildJimengNovelCliImageModels(): ImageModelDefinition[] {
  const catalog = getJimengNovelCatalog();
  const entries = catalog?.image?.length
    ? catalog.image.map((entry) => ({
        modelId: entry.modelId,
        name: entry.name,
        resolutions: entry.resolutions,
        aspectRatios: entry.aspectRatios,
        fixedCount: entry.fixedCount ?? null,
        maxPromptLength: entry.maxPromptLength,
        maxImageReferences: entry.maxImageReferences ?? entry.maxReferences,
      }))
    : NOVEL_IMAGE_FALLBACK.map((entry) => ({
        ...entry,
        aspectRatios: [] as string[],
        fixedCount: null as number | null,
        maxPromptLength: undefined as number | undefined,
      }));

  return entries.map((entry) => {
    const tiers = entry.resolutions.length > 0 ? entry.resolutions : ["2K"];
    const aspectRatios =
      entry.aspectRatios.length > 0
        ? entry.aspectRatios
        : [...CUSTOM_ASPECT_RATIOS];
    const fixedCount = entry.fixedCount ?? null;
    const countUpperBound = fixedCount
      ? 1
      : Math.max(1, Math.min(IMAGE_GENERATION_COUNT_MAX, 4));
    return {
      id: `${JIMENG_NOVEL_CLI_PROVIDER_ID}/${entry.modelId}`,
      mediaType: "image" as const,
      displayName: `即梦短剧 CLI · ${entry.name}`,
      providerId: JIMENG_NOVEL_CLI_PROVIDER_ID,
      description: `即梦短剧 CLI · ${entry.name}`,
      eta: "1min",
      expectedDurationMs: 180000,
      defaultAspectRatio: aspectRatios.includes("1:1") ? "1:1" : aspectRatios[0],
      defaultResolution: tiers.find((tier) => tier.toLowerCase() === "2k") ?? tiers[0],
      aspectRatios: aspectRatios.map((value) => ({ value, label: value })),
      resolutions: tiers.map((value) => ({ value, label: value })),
      ...(fixedCount ? { imagesPerCountUnit: fixedCount } : {}),
      maxImageCountUnits: countUpperBound,
      ...(entry.maxPromptLength ? { maxPromptLength: entry.maxPromptLength } : {}),
      ...(entry.maxImageReferences ? { maxReferenceImages: entry.maxImageReferences } : {}),
      resolveRequest: ({ referenceImageCount }) => ({
        requestModel: `${JIMENG_NOVEL_CLI_PROVIDER_ID}/${entry.modelId}`,
        modeLabel: referenceImageCount > 0 ? "参考生图" : "文生图",
      }),
    };
  });
}

const NOVEL_VIDEO_FALLBACK: ReadonlyArray<{
  modelId: string;
  name: string;
  durations: number[];
  resolutions: string[];
  maxImageReferences?: number;
  maxVideoReferences?: number;
}> = [
  {
    modelId: "Seedance_2.5",
    name: "Seedance 2.5",
    durations: Array.from({ length: 27 }, (_, index) => index + 4),
    resolutions: ["480p", "720p", "1080p", "4k"],
    maxImageReferences: 30,
    maxVideoReferences: 10,
  },
  {
    modelId: "Seedance_2.5_flash",
    name: "Seedance 2.5 Flash",
    durations: Array.from({ length: 27 }, (_, index) => index + 4),
    resolutions: ["480p", "720p"],
    maxImageReferences: 10,
    maxVideoReferences: 5,
  },
  {
    modelId: "Seedance_2.0_mini",
    name: "Seedance 2.0 mini",
    durations: Array.from({ length: 12 }, (_, index) => index + 4),
    resolutions: ["480p", "720p"],
    maxImageReferences: 9,
    maxVideoReferences: 3,
  },
];

function buildJimengNovelCliVideoModels(): VideoModelDefinition[] {
  const catalog = getJimengNovelCatalog();
  const entries = catalog?.video?.length
    ? catalog.video.map((entry) => ({
        modelId: entry.modelId,
        name: entry.name,
        durations: entry.durations,
        resolutions: entry.resolutions,
        aspectRatios: entry.aspectRatios,
        maxImageReferences: entry.maxImageReferences ?? entry.maxReferences,
        maxVideoReferences: entry.maxVideoReferences,
        maxAudioReferences: entry.maxAudioReferences,
      }))
    : NOVEL_VIDEO_FALLBACK.map((entry) => ({
        ...entry,
        aspectRatios: [] as string[],
        maxAudioReferences: undefined as number | undefined,
      }));

  return entries.map((entry) => {
    const durationOptions = entry.durations.length
      ? entry.durations
      : Array.from({ length: 12 }, (_, index) => index + 4);
    const tiers = entry.resolutions.length ? entry.resolutions : ["720p"];
    const aspectRatios = entry.aspectRatios.length
      ? CUSTOM_ASPECT_RATIOS.filter((value) => entry.aspectRatios.includes(value))
      : [...CUSTOM_ASPECT_RATIOS];
    return {
      id: `${JIMENG_NOVEL_CLI_PROVIDER_ID}/${entry.modelId}`,
      mediaType: "video" as const,
      displayName: `即梦短剧 CLI · ${entry.name}`,
      providerId: JIMENG_NOVEL_CLI_PROVIDER_ID,
      profileId: "jimeng-novel",
      description: `即梦短剧 CLI · ${entry.name}`,
      expectedDurationMs: 600000,
      aspectRatios: (aspectRatios.length ? aspectRatios : CUSTOM_ASPECT_RATIOS).map((value) => ({
        value,
        label: value,
      })),
      defaultAspectRatio: "16:9",
      durationOptions,
      defaultDuration: durationOptions.includes(5) ? 5 : durationOptions[0],
      resolutions: tiers.map((value) => ({ value, label: value.toUpperCase() })),
      defaultResolution: tiers.includes("720p") ? "720p" : tiers[0],
      ...(entry.maxImageReferences ? { maxReferenceImages: entry.maxImageReferences } : {}),
      ...(entry.maxVideoReferences ? { maxReferenceVideos: entry.maxVideoReferences } : {}),
    };
  });
}

function buildJimengNovelCliAudioModels(): AudioModelDefinition[] {
  const catalog = getJimengNovelCatalog();
  const entries = catalog?.audio ?? [];
  return entries.map((entry) => {
    const kind = entry.audioKind === "music" ? ("music" as const) : ("speech" as const);
    const isSeedAudio = /seed.?audio|seeda/i.test(`${entry.modelId} ${entry.name}`);
    const scenarios = isSeedAudio
      ? [
          {
            value: "omni-dubbing" as const,
            label: "全能配音",
            needsVoice: false,
            maxReferenceAudio: entry.maxAudioReferences ?? 3,
            maxReferenceImages: entry.maxImageReferences ?? 1,
            maxReferenceVideo: entry.maxVideoReferences ?? 1,
          },
          {
            value: "text-reading" as const,
            label: "文本朗读",
            needsVoice: true,
            maxReferenceAudio: entry.maxAudioReferences ?? 1,
          },
        ]
      : undefined;
    return {
      id: `${JIMENG_NOVEL_CLI_PROVIDER_ID}/${entry.modelId}`,
      mediaType: "audio" as const,
      displayName: `即梦短剧 CLI · ${entry.name}`,
      providerId: JIMENG_NOVEL_CLI_PROVIDER_ID,
      description: `即梦短剧 CLI · ${entry.name}`,
      audioKind: kind,
      family: "other" as const,
      jimengAudio: {
        model: entry.modelId,
        mode: kind === "music" ? "music" : "tts",
        scenarios,
        supportsVoice: kind === "speech",
        requiresVoice: false,
        ...(entry.targetLanguages?.length ? { targetLanguages: entry.targetLanguages } : {}),
        ...(kind === "music"
          ? { duration: { min: 30, max: 360, step: 1, default: 30 } }
          : {}),
        maxPromptLength: entry.maxPromptLength ?? 3000,
        vipRequired: entry.vipRequired,
      },
      formatOptions: kind === "speech" ? ["mp3", "wav"] : undefined,
      defaultFormat: kind === "speech" ? "mp3" : undefined,
      ...(kind === "music"
        ? {
            musicProtocol: "generic" as const,
            musicLengthOptionsMs: [30000, 60000, 120000, 180000, 360000],
            defaultMusicLengthMs: 30000,
          }
        : {}),
    };
  });
}

/**
 * 旧 CLI（`dreamina`）的图片模型。
 *
 * 它没有 `model list`，型号与档位由后端 `jimeng_cli_model_catalog` 解析 `-h` 并用
 * 服务端白名单 + 探针补齐后下发（`legacy.image`）。这里只保留顺序与中文名：
 * - 清单在手时按清单过滤策展项（服务端已下线的 4.6/4.1/4.0 不再出现），
 *   清单里多出来的型号追加在末尾（`图片 ${version}`）；
 * - 还没同步到（`legacy == null`）时用内置策展表兜底，档位走
 *   `resolveJimengCliImageResolutions`。
 */
function buildJimengCliImageModels(): ImageModelDefinition[] {
  const legacy = getLegacyJimengCatalog();
  const fromCli = new Map((legacy?.image ?? []).map((entry) => [entry.version, entry]));
  const catalogVersions = legacy ? new Set(fromCli.keys()) : null;

  const curated = [
    { version: "5.5", label: "图片 5.5" },
    { version: "5.0Pro", label: "图片 5.0 Pro" },
    { version: "5.0", label: "图片 5.0" },
    { version: "5.0Flash", label: "图片 5.0 Flash" },
    { version: "5.0lite", label: "图片 5.0 Lite" },
    { version: "4.8", label: "图片 4.8" },
    { version: "4.7", label: "图片 4.7" },
    { version: "4.5", label: "图片 4.5" },
    { version: "Image2.6Pro", label: "图片 2.6 Pro" },
    { version: "Image2.6Flash", label: "图片 2.6 Flash" },
    { version: "Image2.5Pro", label: "图片 2.5 Pro" },
    { version: "Image2.5Flash", label: "图片 2.5 Flash" },
    { version: "ImageMax1.0", label: "图片 Max 1.0" },
    { version: "Image2", label: "图片 2" },
    { version: "N-3.0", label: "图片 N-3.0" },
    { version: "N-Pro", label: "图片 N-Pro" },
    { version: "N-2.1", label: "图片 N-2.1" },
    { version: "Anycook", label: "图片 Anycook" },
    { version: "aesthetic8.2", label: "图片美学 8.2" },
    { version: "3.1", label: "图片 3.1" },
    { version: "3.0", label: "图片 3.0" },
  ];
  const visibleCurated = catalogVersions
    ? curated.filter((item) => catalogVersions.has(item.version))
    : curated;
  const known = new Set(visibleCurated.map((item) => item.version));
  const extras = (legacy?.image ?? [])
    .filter((entry) => !known.has(entry.version) && entry.resolutions.length > 0)
    .map((entry) => ({ version: entry.version, label: `图片 ${entry.version}` }));

  return [...visibleCurated, ...extras].map(({ version, label }) => {
    const declared = fromCli.get(version)?.resolutions ?? [];
    const tiers = declared.length ? declared : resolveJimengCliImageResolutions(version);
    return {
      id: `${JIMENG_CLI_PROVIDER_ID}/image-${version}`,
      mediaType: "image" as const,
      displayName: `即梦 CLI · ${label}`,
      providerId: JIMENG_CLI_PROVIDER_ID,
      description: `即梦 CLI · ${label}`,
      eta: "1min",
      expectedDurationMs: 120000,
      defaultAspectRatio: "1:1",
      defaultResolution: (tiers[0] ?? "2k").toUpperCase(),
      aspectRatios: JIMENG_CLI_IMAGE_ASPECT_RATIOS.map((value) => ({ value, label: value })),
      resolutions: tiers.map((value) => ({ value: value.toUpperCase(), label: value.toUpperCase() })),
      pricing: createPointsOnlyPricing(({ resolution }) =>
        jimengImageCredits(JIMENG_CLI_IMAGE_MODEL_KEYS[version], resolution || tiers[0])
      ),
      resolveRequest: ({ referenceImageCount }) => ({
        requestModel: `${JIMENG_CLI_PROVIDER_ID}/image-${version}`,
        modeLabel: referenceImageCount > 0 ? "编辑模式" : "生成模式",
      }),
    };
  });
}

/**
 * 即梦 CLI 图片超清(image_upscale)的内部模型 id。
 *
 * 它不是可选项 —— 图片模型下拉里出现的始终是 `jimeng-cli/image-{版本}`, 这个 id
 * 只用来让「超清」这次任务在统一 job 通道和用量记账里能被识别出来。因此它必须
 * 能被 {@link getImageModel} 解析出定义(否则记账会兜底成内置模型、算出假费用),
 * 但**不能**出现在 {@link listImageModels} 里。
 */
export const JIMENG_CLI_IMAGE_UPSCALE_MODEL_ID = "jimeng-cli/upscale";

const JIMENG_CLI_IMAGE_UPSCALE_RESOLUTIONS = ["2k", "4k", "8k"] as const;

const JIMENG_CLI_IMAGE_UPSCALE_MODEL: ImageModelDefinition = {
  id: JIMENG_CLI_IMAGE_UPSCALE_MODEL_ID,
  mediaType: "image",
  displayName: "即梦 CLI · 图片超清",
  providerId: JIMENG_CLI_PROVIDER_ID,
  description: "把已有图片放大到 2K / 4K / 8K",
  eta: "1min",
  expectedDurationMs: 90000,
  defaultAspectRatio: "1:1",
  defaultResolution: JIMENG_CLI_IMAGE_UPSCALE_RESOLUTIONS[0].toUpperCase(),
  aspectRatios: JIMENG_CLI_IMAGE_ASPECT_RATIOS.map((value) => ({ value, label: value })),
  resolutions: JIMENG_CLI_IMAGE_UPSCALE_RESOLUTIONS.map((value) => ({
    value: value.toUpperCase(),
    label: value.toUpperCase(),
  })),
  resolveRequest: () => ({
    requestModel: JIMENG_CLI_IMAGE_UPSCALE_MODEL_ID,
    modeLabel: "超清",
  }),
};

/** 判断一个模型 id 是不是即梦图片超清任务。 */
export function isJimengCliImageUpscaleModel(modelId: string): boolean {
  return modelId === JIMENG_CLI_IMAGE_UPSCALE_MODEL_ID;
}

/**
 * 「图片高清」可选的模型。
 *
 * 目前只有即梦 CLI 超清(本机 CLI, 无需密钥)。**中转站的超分模型暂不并入** ——
 * 用户明确要求先不放进来; 需要放开时在这里追加即可,「更换模型」按钮已经把
 * 入口与列表渲染都留好了。
 */
export function listImageUpscaleModels(): ImageModelDefinition[] {
  return [JIMENG_CLI_IMAGE_UPSCALE_MODEL];
}

export function resolveImageModelResolutions(
  model: ImageModelDefinition,
  context: ImageModelRuntimeContext = {},
): ResolutionOption[] {
  const resolvedOptions = model.resolveResolutions?.(context);
  return resolvedOptions && resolvedOptions.length > 0 ? resolvedOptions : model.resolutions;
}

export function resolveImageModelResolution(
  model: ImageModelDefinition,
  requestedResolution: string | undefined,
  context: ImageModelRuntimeContext = {},
): ResolutionOption {
  const resolutionOptions = resolveImageModelResolutions(model, context);

  return (
    (requestedResolution ? resolutionOptions.find((item) => item.value === requestedResolution) : undefined) ??
    resolutionOptions.find((item) => item.value === model.defaultResolution) ??
    resolutionOptions[0] ??
    model.resolutions[0]
  );
}

export function getModelProvider(providerId: string): ModelProviderDefinition {
  if (providerId === CODEX_PROVIDER.id) return CODEX_PROVIDER;
  if (providerId === WAN_CLI_PROVIDER_ID) return wanCliProvider;
  if (providerId === JIMENG_CLI_PROVIDER_ID) {
    return JIMENG_CLI_PROVIDER;
  }
  if (providerId === JIMENG_CANVAS_CLI_PROVIDER_ID) {
    return JIMENG_CANVAS_CLI_PROVIDER;
  }
  if (providerId === JIMENG_NOVEL_CLI_PROVIDER_ID) {
    return JIMENG_NOVEL_CLI_PROVIDER;
  }
  if (providerId === RUNNINGHUB_CLI_PROVIDER_ID) {
    return RUNNINGHUB_CLI_PROVIDER;
  }
  const builtin = providerMap.get(providerId);
  if (builtin) {
    return builtin;
  }
  const custom = buildCustomProviders().find((provider) => provider.id === providerId);
  return (
    custom ?? {
      id: "unknown",
      name: "Unknown Provider",
      label: "Unknown",
    }
  );
}

// ---------------------------------------------------------------------------
// 自定义平台(OpenAI 兼容):从设置里的 customApis 动态生成 provider 与模型
// ---------------------------------------------------------------------------

const CUSTOM_ASPECT_RATIOS = ["1:1", "16:9", "9:16", "21:9", "5:4", "4:5", "3:2", "2:3", "4:3", "3:4"] as const;

/**
 * 灵柯图片模型自己的画幅枚举, 与 App 通用档位取**交集**。
 *
 * 平台每个模型的 `aspect_ratio` / `aspectRatio` options 都不一样, 传枚举外的值
 * 会被拒。取交集既裁掉 `gk-image-2.0` 没有的 21:9 / 5:4, 也不会把表里那些
 * `1:4` / `9:21` / `7:3` 的极端比例塞进下拉。
 *
 * 交集为空(`tt-image-2` 族根本没有比例参数, 靠像素 `size` 表达)时返回
 * `undefined`, 调用方回退通用档位。
 */
function resolveLingkeAspectRatios(
  capability: LingkeImageCapability | undefined,
): readonly string[] | undefined {
  if (!capability || capability.ratios.length === 0) {
    return undefined;
  }
  const allowed = CUSTOM_ASPECT_RATIOS.filter((ratio) => capability.ratios.includes(ratio));
  return allowed.length > 0 ? allowed : undefined;
}

/**
 * 灵柯图片模型的分辨率档位。空数组返回 `undefined` ——
 * `qwen-image` / `wan2.x-image` 用 `size` 表达画幅、`mj_imagine` 用 `quality`,
 * 这三类都没有档位参数, 回退默认三档即可(后端不会把它发出去)。
 */
function resolveLingkeImageResolutions(
  capability: LingkeImageCapability | undefined,
): ResolutionOption[] | undefined {
  if (!capability || capability.resolutions.length === 0) {
    return undefined;
  }
  return capability.resolutions.map((value) => ({ value, label: value }));
}

/**
 * 知鸟 AI(TokenGo)视频模型的档位清单。
 *
 * 数据源: 官方文档 2026-10-07《模型清单与参数约束》里 **每个模型卡的**
 * duration / resolution / aspect_ratio 枚举。平台逐模型校验这三个字段, 传枚举外的
 * 值会被直接拒; 而且**按秒计费**的模型(文档里绝大多数)实付价 = 单价 × 秒数,
 * 时长枚举本身就是价格档位 —— 所以这里逐模型照抄文档, 不再只按模型族粗分。
 *
 * 文档未逐一列出的变体 SKU / 后续新增端点, 回落到函数末尾的模型族兜底。
 * 文档标注的计费方式(按秒 / 按次)决定时长是否可选: 按次模型把 duration 锁成
 * 文档给的那一档(如 seedance-2-5-special=30s 一口价), 免得用户改秒数却按原价结算。
 */
const ZHINIAO_DEFAULT_ASPECTS = ["16:9", "9:16", "1:1"];
/** 文档未声明 duration 的模型(数字人 / 对口型 / 视频编辑 / 超分, 时长由参考素材决定)。 */
const ZHINIAO_FALLBACK_DURATIONS = [5, 8, 10, 15, 20, 30];

interface ZhiniaoVideoOptionEntry {
  aspectRatios: string[];
  durationOptions: number[];
  resolutionValues: string[];
  /**
   * 该模型进节点时默认选中的秒数（必须落在 `durationOptions` 里）。
   * 不写就按通用规则：有 5 选 5，否则取首个合法档。新上线的长镜头模型在这里写 30。
   */
  defaultDuration?: number;
  /** 单次最多收几张参考图；不写表示平台未声明（沿用链路默认 30）。 */
  maxReferenceImages?: number;
}

const ZHINIAO_VIDEO_OPTION_TABLE: Record<string, ZhiniaoVideoOptionEntry> = {
  // Seedance 2.5 · 官方直连(按秒) / 特价按秒 / 特价按次(30s 一口价)
  "seedance-2-5": {
    aspectRatios: ["16:9", "9:16", "21:9", "3:4", "1:1", "4:3"],
    durationOptions: [4, 5, 6, 8, 10, 12, 15, 20, 25, 29, 30],
    resolutionValues: ["480p", "720p", "1080p"],
  },
  "seedance-2-5-promo": {
    aspectRatios: ["16:9", "9:16", "21:9", "3:4", "1:1", "4:3"],
    durationOptions: [4, 5, 6, 8, 10, 12, 15, 20, 25, 29, 30],
    resolutionValues: ["480p", "720p", "1080p"],
  },
  "seedance-2-5-special": {
    aspectRatios: ["9:16", "16:9", "1:1", "4:3", "3:4", "21:9"],
    durationOptions: [30],
    resolutionValues: ["720p", "1080p"],
  },
  // Seedance 2.0 · 官方直连(按秒, 4~15s) / 特价按秒 / 特价按次(15s 一口价)
  "seedance-2-0-official": {
    aspectRatios: ["16:9", "9:16", "1:1", "4:3", "3:4", "21:9"],
    durationOptions: [4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15],
    resolutionValues: ["480p", "720p", "1080p", "4k"],
  },
  "seedance-2-0-promo": {
    aspectRatios: ["9:16", "16:9", "1:1", "4:3", "3:4", "21:9"],
    durationOptions: [4, 5, 6, 7, 8, 9, 10, 12, 15],
    resolutionValues: ["480p", "720p", "1080p", "4k"],
  },
  "seedance-2-0-special": {
    aspectRatios: ["9:16", "16:9", "21:9", "1:1", "4:3", "3:4"],
    durationOptions: [15],
    resolutionValues: ["480p", "720p"],
  },
  "seedance-2-0-ecom-special": {
    aspectRatios: ["9:16", "16:9", "1:1"],
    durationOptions: [5, 10, 15],
    resolutionValues: [],
  },
  "seedance-2-0-9tu-special": {
    aspectRatios: ["9:16", "16:9"],
    durationOptions: [5, 10, 15],
    resolutionValues: ["480p", "720p"],
  },
  "seedance-video-edit": {
    aspectRatios: [],
    durationOptions: [],
    resolutionValues: [],
  },
  // Veo / Sora
  "veo-3.1": {
    aspectRatios: ["16:9", "9:16"],
    durationOptions: [8],
    resolutionValues: ["720p", "1080p"],
  },
  "veo-3-1-manju-special": {
    aspectRatios: ["16:9", "9:16"],
    durationOptions: [8],
    resolutionValues: [],
  },
  "veo-4-omni": {
    aspectRatios: ["16:9", "9:16"],
    durationOptions: [3, 4, 5, 6, 7, 8, 9, 10],
    resolutionValues: ["720p", "1080p"],
  },
  "veo-4-omni-v2v": {
    aspectRatios: ["16:9", "9:16"],
    durationOptions: [],
    resolutionValues: [],
  },
  "sora-2-official": {
    aspectRatios: ["16:9", "9:16"],
    durationOptions: [4, 8, 12],
    resolutionValues: [],
  },
  // 可灵 Kling(含运动控制 / 数字人 / 对口型)
  "kling-v3": {
    aspectRatios: ["16:9", "9:16", "1:1"],
    durationOptions: [5, 10, 15],
    resolutionValues: ["720p", "1080p"],
  },
  // 可灵 4.0: 文档(ZN 2026-10-19)的 duration 是 3~30 的**逐秒枚举**, 不是 5/10/15/30 四档。
  // 之前只列四档, 16~29 秒这些中间值在 UI 上根本选不到。平台默认 3s, 但按「长镜头优先」
  // 的约定仍默认 30s(合法枚举内)。
  "kling-v4": {
    aspectRatios: ["16:9", "9:16", "1:1", "4:3", "3:4", "21:9"],
    durationOptions: [
      3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30,
    ],
    resolutionValues: ["720p", "1080p"],
    defaultDuration: 30,
  },
  "kling-v3-omni-cankao": {
    aspectRatios: ["16:9", "9:16", "1:1"],
    durationOptions: [5, 6, 10, 15],
    resolutionValues: [],
  },
  "kling-v3-motion-control": {
    aspectRatios: ["16:9", "9:16", "1:1"],
    durationOptions: [],
    resolutionValues: ["720p", "1080p"],
  },
  "kling-3.0-turbo": {
    aspectRatios: ["16:9", "9:16"],
    durationOptions: [3, 5, 8, 10, 15],
    resolutionValues: ["720p"],
  },
  "kling-avatar": {
    aspectRatios: [],
    durationOptions: [],
    resolutionValues: [],
  },
  "kling-lip-sync": {
    aspectRatios: [],
    durationOptions: [],
    resolutionValues: [],
  },
  // MiniMax / Wan / Vidu / PixVerse / HappyHorse
  "minimax-h3": {
    aspectRatios: ["16:9", "9:16", "21:9", "4:3", "1:1", "3:4"],
    durationOptions: [4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15],
    resolutionValues: ["768p", "2k"],
  },
  "minimax-hailuo-2-3": {
    aspectRatios: [],
    durationOptions: [6, 10],
    resolutionValues: ["768p", "1080p"],
  },
  "wan-3-0": {
    aspectRatios: ["16:9", "9:16", "3:4", "4:3", "1:1"],
    durationOptions: [
      4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30,
    ],
    resolutionValues: ["480p", "720p", "1080p"],
  },
  "wan-3-0-special": {
    aspectRatios: ["16:9", "9:16"],
    durationOptions: [5, 10, 15, 20, 25, 30],
    resolutionValues: ["720p", "1080p"],
  },
  "wan2.7-video": {
    aspectRatios: ["16:9", "9:16", "1:1", "4:3", "3:4"],
    durationOptions: [2, 3, 4, 5, 6, 8, 10, 12, 15],
    resolutionValues: ["720p", "1080p"],
  },
  viduq3: {
    aspectRatios: ["16:9", "9:16", "4:3", "3:4", "1:1"],
    durationOptions: [4, 5, 8, 12, 16],
    resolutionValues: ["540p", "720p", "1080p"],
  },
  "pixverse-v6": {
    aspectRatios: ["16:9", "9:16", "1:1"],
    durationOptions: [5, 8],
    resolutionValues: ["720p", "1080p"],
  },
  "pixverse-c1": {
    aspectRatios: ["16:9", "9:16"],
    durationOptions: [5, 8],
    resolutionValues: ["720p", "1080p"],
  },
  "happyhorse-1-1": {
    aspectRatios: ["16:9", "9:16", "1:1", "4:3", "3:4", "4:5", "5:4", "9:21", "21:9"],
    durationOptions: [3, 5, 10, 15],
    resolutionValues: ["720p", "1080p"],
  },
  // Meta Muse Video —— 知鸟链路上唯一能到 **60 秒**的模型, 同时也是参考图卡得最死的。
  //
  // 时长: 实测(2026-11-12 网关直连)传 `duration=999` 被 `param_adjustments` 改写成
  //   `{"applied":"60","reason":"nearest_supported"}` —— 上限确实是 60。档位按官方口径
  //   (精确出片档 5/6/8/10/15/20/25/30, 长版 40/50/60)登记, **不虚构中间值**: 平台会把
  //   非精确秒数向上取整, 用户选了 12 秒实际按 15 秒出片并计费, 属于隐性多扣钱。
  // 参考图: **1~4 张**, 传第 5 张平台直接 400(Meta 官方限制), 与「首帧」二选一;
  //   参考图模式下任何一张都不会被当成首帧。
  // 画幅/分辨率: 只有 16:9(1280x720) 与 9:16(720x1280), 输出恒 720p —— 1080p 请求 400,
  //   所以分辨率只登记一档, 别让用户选到必失败的值。
  "muse-video": {
    aspectRatios: ["16:9", "9:16"],
    durationOptions: [5, 6, 8, 10, 15, 20, 25, 30, 40, 50, 60],
    resolutionValues: ["720p"],
    maxReferenceImages: 4,
    defaultDuration: 5,
  },
  // MAGI-2(知鸟 2026-12 上架)。平台的 `/v1/models` 仍把它标成 `category: chat` /
  // `capabilities: ["text"]`，估价接口也按「次」报 ¥3.57 —— 单看元数据会当成对话模型。
  // 实际是视频模型，档位由用户实测提供：**4~30 秒逐秒可选，分辨率固定 1080p**。
  // 画幅平台没给枚举，先沿用通用三档(16:9 / 9:16 / 1:1)，等平台文档确认后再收窄。
  // 默认取 5 秒：按次计费的口径尚未最终确认，短档试错成本最低，用户可自行改到 30。
  // 参考图上限平台未声明，沿用链路的默认（30）。
  "magi-2": {
    aspectRatios: ZHINIAO_DEFAULT_ASPECTS,
    durationOptions: [
      4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30,
    ],
    resolutionValues: ["1080p"],
    defaultDuration: 5,
  },
  // 同族的 special 渠道版：档位按同一份实测登记（健康度低于主线，第一次先小样试）。
  "magi-2-special": {
    aspectRatios: ZHINIAO_DEFAULT_ASPECTS,
    durationOptions: [
      4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30,
    ],
    resolutionValues: ["1080p"],
    defaultDuration: 5,
  },
  // xAI Grok Imagine 视频族 —— 曾因名字含 imagine 被判成图片, 这里给出各自档位
  "grok-imagine-1.5": {
    aspectRatios: ["16:9", "9:16", "1:1"],
    durationOptions: [4, 6, 8, 10, 12, 15, 20, 30],
    resolutionValues: ["480p", "720p", "1080p"],
  },
  "grok-imagine-1-5-7tu-special": {
    aspectRatios: ["16:9", "9:16", "1:1", "4:3", "3:4", "3:2", "2:3"],
    durationOptions: [3, 5, 6, 8, 10, 12, 15],
    resolutionValues: ["480p", "720p"],
  },
  "grok-imagine-1.5-special": {
    aspectRatios: ["16:9", "9:16"],
    durationOptions: [6, 15],
    resolutionValues: ["720p"],
  },
  "grok-imagine-video": {
    aspectRatios: ["16:9", "9:16", "1:1", "4:3", "3:4"],
    durationOptions: [3, 4, 5, 6, 8, 10, 12, 15, 20, 30],
    resolutionValues: ["480p", "720p"],
  },
  "grok-imagine-video-special": {
    aspectRatios: ["16:9", "9:16"],
    durationOptions: [6, 10],
    resolutionValues: ["720p"],
  },
  // 其它
  "omni-flash-1-1": {
    aspectRatios: ["16:9", "9:16"],
    durationOptions: [10],
    resolutionValues: ["720p", "1080p"],
  },
  "aliyun-video-superres": {
    aspectRatios: [],
    durationOptions: [],
    resolutionValues: [],
  },
};

// ---------------------------------------------------------------------------
// api666888 / 灵柯 AI「暗苗」链路
//
// 早期只有 9 个 seedance 模型, 档位靠「模型名里带 2.0 就 4~15 秒」硬推断; 2026-10-20
// 平台已有 74 个视频模型, 各家族档位完全不同(kling 5/10/15、gk-video 1~15、viduq4 3~16、
// omni-flash 4/6/8/10), 推断法必然给错档。
//
// 现在档位表整份抽到 `lingkeVideoOptions.ts` —— 由平台文档全量抓取生成(74/74),
// registry 只负责按模型名查表, 不再持有任何档位常量。
// ---------------------------------------------------------------------------

interface ZhiniaoVideoOptions {
  aspectRatios: string[];
  durationOptions: number[];
  resolutionValues: string[];
  /**
   * 该模型单次最多收几张参考图。`undefined` = 平台没有声明上限（沿用链路的 30）。
   *
   * 必须逐模型登记: muse-video(Meta Muse)只吃 **1~4 张**参考图, 传第 5 张平台直接
   * 400, 而不是像 seedance 那样静默忽略 —— 节点上照旧摆 30 个槽位会让用户白传。
   */
  maxReferenceImages?: number;
  /**
   * 是否来自逐模型登记表（只有登记表分支会置 true，族兜底一律缺省）。
   *
   * false/undefined = 平台新上、我们还没核过档位的模型。这类模型按「新模型先按
   * 30 秒默认」处理；一旦把它的真实枚举补进 `ZHINIAO_VIDEO_OPTION_TABLE`（或将来
   * 能从平台元数据直接读到时长），`listed` 变 true，默认值就改听登记表/平台声明的。
   */
  listed?: boolean;
  /** 登记表显式指定的默认秒数（见 `ZhiniaoVideoOptionEntry.defaultDuration`）。 */
  defaultDuration?: number;
}

function resolveZhiniaoVideoOptions(model: string): ZhiniaoVideoOptions {
  const normalized = model.trim().toLowerCase();
  const exact = ZHINIAO_VIDEO_OPTION_TABLE[normalized];
  if (exact) {
    return {
      // 文档没给画幅的模型(数字人 / 对口型 / 超分…)回落到通用三档, 不让控件空掉;
      // 时长同理(这类模型时长由参考素材决定)。
      aspectRatios: exact.aspectRatios.length ? exact.aspectRatios : ZHINIAO_DEFAULT_ASPECTS,
      durationOptions: exact.durationOptions.length ? exact.durationOptions : ZHINIAO_FALLBACK_DURATIONS,
      // 分辨率保持空数组: 注册表把「空」当作「该模型没有这个参数」, 直接隐藏控件。
      resolutionValues: exact.resolutionValues,
      maxReferenceImages: exact.maxReferenceImages,
      listed: true,
      defaultDuration: exact.defaultDuration,
    };
  }
  // 未逐一登记的变体 SKU: 按模型族兜底。
  if (normalized.includes("seedance")) {
    return {
      aspectRatios: ["16:9", "9:16", "1:1", "4:3", "3:4", "21:9"],
      durationOptions: [4, 5, 6, 8, 10, 12, 15, 20, 25, 29, 30],
      resolutionValues: ["480p", "720p", "1080p"],
    };
  }
  if (normalized.startsWith("veo")) {
    return {
      aspectRatios: ["16:9", "9:16"],
      durationOptions: [3, 4, 5, 6, 7, 8, 9, 10],
      resolutionValues: ["720p", "1080p"],
    };
  }
  if (normalized.startsWith("sora")) {
    return {
      aspectRatios: ["16:9", "9:16"],
      durationOptions: [4, 8, 12],
      resolutionValues: [],
    };
  }
  if (normalized.startsWith("kling")) {
    return {
      aspectRatios: ["16:9", "9:16", "1:1"],
      // 未登记的可灵 SKU: 按「新模型先给到 30s」处理, 具体档位等平台声明后再收窄。
      durationOptions: [5, 10, 15, 30],
      resolutionValues: ["720p", "1080p"],
    };
  }
  if (normalized.startsWith("minimax")) {
    return {
      aspectRatios: ["16:9", "9:16", "21:9", "4:3", "1:1", "3:4"],
      durationOptions: [4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15],
      resolutionValues: ["768p", "2k"],
    };
  }
  if (normalized.startsWith("wan-3") || normalized.startsWith("wan3")) {
    return {
      aspectRatios: ["16:9", "9:16", "3:4", "4:3", "1:1"],
      durationOptions: Array.from({ length: 27 }, (_, index) => index + 4),
      resolutionValues: ["480p", "720p", "1080p"],
    };
  }
  if (normalized.startsWith("grok-imagine")) {
    return {
      aspectRatios: ["16:9", "9:16", "1:1"],
      durationOptions: [3, 4, 5, 6, 8, 10, 12, 15, 20, 30],
      resolutionValues: ["480p", "720p"],
    };
  }
  if (normalized.startsWith("pixverse") || normalized.startsWith("vidu") || normalized.startsWith("happyhorse")) {
    return {
      aspectRatios: ZHINIAO_DEFAULT_ASPECTS,
      durationOptions: [3, 5, 8, 10, 15],
      resolutionValues: ["720p", "1080p"],
    };
  }
  return {
    aspectRatios: ZHINIAO_DEFAULT_ASPECTS,
    durationOptions: ZHINIAO_FALLBACK_DURATIONS,
    resolutionValues: ["720p", "1080p"],
  };
}

/**
 * 知鸟视频节点的默认秒数（用户规则，2026-10-19）。
 *
 * 1. **已登记的模型**：沿用老习惯「有 5 就用 5」—— 短镜头便宜、试错成本低。
 * 2. **未登记的新模型**：默认 **30 秒**。可灵 v4 这类支持长镜头的模型越来越多，
 *    再默认 5s 等于把能力藏起来；用户想缩短随时能改。
 * 3. 拿不到 30 档（登记表把上限锁在 15 之类）就退到该模型的最大合法档位。
 *
 * 一旦能从平台元数据直接读到时长枚举（填入 `ZHINIAO_VIDEO_OPTION_TABLE` 即可），
 * 这条规则自动改听平台的 —— 判断依据就是 `listed`。
 */
function resolveZhiniaoDefaultDuration(options: ZhiniaoVideoOptions): number | undefined {
  const { durationOptions, defaultDuration } = options;
  if (durationOptions.length === 0) return undefined;
  // 登记表显式声明了默认档(如 kling-v4 = 30s)就以它为准, 但必须是合法枚举之一。
  if (defaultDuration !== undefined && durationOptions.includes(defaultDuration)) return defaultDuration;
  if (!options.listed) {
    return durationOptions.includes(30) ? 30 : durationOptions[durationOptions.length - 1];
  }
  return durationOptions.includes(5) ? 5 : durationOptions[0];
}

function resolveBinghuoVideoOptions(model: string): {
  aspectRatios: string[];
  durationOptions: number[];
  resolutionValues: string[];
} {
  const normalized = model.trim().toLowerCase();
  const aspectRatios =
    normalized === "minimax-h3-pro-768p" ? ["16:9", "9:16"] : ["16:9", "9:16", "1:1", "4:3", "3:4", "21:9"];
  let durationOptions = Array.from({ length: 12 }, (_, index) => index + 4);
  if (normalized === "sd2.0-720p" || normalized === "sd2.0-720p-fast") {
    durationOptions = [5, 10, 15];
  } else if (normalized === "tj-sp2.5" || normalized === "sd2.5-720p-ch1") {
    durationOptions = [30];
  } else if (normalized === "sp2.5-720p-30s") {
    durationOptions = Array.from({ length: 15 }, (_, index) => index + 16);
  } else if (normalized === "sp2.5-720p") {
    durationOptions = Array.from({ length: 27 }, (_, index) => index + 4);
  } else if (normalized === "sp2.5-720p-15s") {
    durationOptions = Array.from({ length: 12 }, (_, index) => index + 4);
  } else if (
    normalized === "sd2-vip720p" ||
    normalized === "quanneng2.0" ||
    normalized === "sdquan-2-miao" ||
    normalized === "quanneng2.0-9tu"
  ) {
    durationOptions = [15];
  } else if (normalized === "wan3.0-480p" || normalized === "wan3.0-720p" || normalized === "wan3.0-1080p") {
    durationOptions = [...Array.from({ length: 11 }, (_, index) => index + 5), 20, 25, 30];
  } else if (["sd2.5-480p", "sd2.5-1080p", "sd2.5-backup", "sd2.5-720p-ch2"].includes(normalized)) {
    durationOptions = Array.from({ length: 26 }, (_, index) => index + 4);
  } else if (normalized.includes("sd2.5") || normalized.includes("rd2.5") || normalized.includes("gz-sd2.5")) {
    durationOptions = Array.from({ length: 27 }, (_, index) => index + 4);
  } else if (normalized.includes("bh2.5")) {
    // bh2.5 全系(bh2.5-1080p / bh2.5-720p …)平台口径是 **4~30 秒逐秒**(用户 2026-10-13 核对文档确认)。
    // 之前这一族没有任何登记, 于是和函数末尾的默认值撞在一起 —— 默认恰好也是 4~15, 而 UI 是用
    // `durationOptions` 的头/尾夹滑杆的, 症状就是「模型只能最高 15 秒」。**不能删这条去蹭默认值**:
    // 默认值将来若调整, bh2.5 会跟着漂。注意判据写 `bh2.5` 而不是 `sd2.5` —— 名字里是 `bh` 不是 `sd`,
    // 下面那条 `includes("sd2.5")` 兜不住它。
    durationOptions = Array.from({ length: 27 }, (_, index) => index + 4);
  } else if (normalized === "minimax-h3-pro-2k" || normalized === "hailuo-h3-2k") {
    durationOptions = normalized === "hailuo-h3-2k" ? [6, 10] : Array.from({ length: 12 }, (_, index) => index + 4);
  } else if (normalized === "grok-imagine-video" || normalized === "grok-imagine-video-1.5-preview") {
    durationOptions = Array.from({ length: 15 }, (_, index) => index + 1);
  }
  const resolution = normalized.includes("4k")
    ? "4K"
    : normalized.includes("2k")
      ? "2K"
      : normalized.includes("1080p")
        ? "1080P"
        : normalized.includes("768p")
          ? "768P"
          : normalized.includes("480p")
            ? "480P"
            : "720P";
  return { aspectRatios, durationOptions, resolutionValues: [resolution] };
}

/**
 * 字子动画视频按秒计价（来源: 平台 `GET /api/pricing`，`price_display_unit=second`、
 * `quota_type=1`、`model_price` 即元/秒，`group_ratio` 为 1 所以无需再乘倍率）。
 *
 * **2026-10-23 全量重同步**（190 个在售模型，视频按秒 91 档）。这次几乎每个家族都动了价：
 * - doubao-seedance-2 主系列大降：480p 0.49→0.35、720p 1.09→0.70、1080p 2.7→2.00；
 * - fast / mini 系列降得更狠：fast-480p 0.40→0.155、mini-480p 0.25→0.075；
 * - `-video-` 变体与「优惠版」也各自重算，优惠版 720p 0.60→0.35、1080p 1.20→0.50；
 * - 新增 wan3.0 / wan3.0-prime 全档、wan2.7 全系、wan2.6 系列、wan2.2 两档、
 *   kling-omni-4.0、seedance-2.5 全系、H3「限时优惠」系列（含对口型，0.04/0.06）、
 *   以及字字自研的 3D / 世界模型；
 * - 已下架并从表里移除：`zzdh-minimax-h3-4k`、`kling-v3-omni`、`kling-3.0-omni-*` 八档。
 *
 * 每个模型的档位都写在名字里，所以键必须与平台模型名完全一致（小写比较）。
 * 平台按 token 计价的模型（`quota_type=0`，如 MiniMax-M2.5）没有元/秒定价，表里不收。
 * 超分服务（「字字动画视频超分-*」）被 `isVideoUpscaleModelName` 过滤掉，也不收。
 */
const ZZDH_VIDEO_PRICE_PER_SECOND: Record<string, number> = {
  // ── MiniMax H3（标准档 + 限时优惠系列）─────────────────────────────────
  "zzdh-minimax-h3-480p": 0.06,
  "zzdh-minimax-h3-720p": 0.09,
  "zzdh-minimax-h3-1080p": 0.12,
  "zzdh-minimax-h3-2k": 0.16,
  "zzdh-minimax-h3-限时优惠-文生-480p": 0.04,
  "zzdh-minimax-h3-限时优惠-文生-768p": 0.06,
  "zzdh-minimax-h3-限时优惠-首尾帧-480p": 0.04,
  "zzdh-minimax-h3-限时优惠-首尾帧-768p": 0.06,
  "zzdh-minimax-h3-限时优惠-对口型-480p": 0.04,
  "zzdh-minimax-h3-限时优惠-对口型-768p": 0.06,
  "zzdh-minimax-h3-限时优惠-多参考图生-480p": 0.04,
  "zzdh-minimax-h3-限时优惠-多参考图生-768p": 0.06,
  "zzdh-minimax-h3-限时优惠-多图多音频-480p": 0.04,
  "zzdh-minimax-h3-限时优惠-多图多音频-768p": 0.06,
  // ── 豆包 Seedance 2 / 2.5（含 -video- 与「优惠版」变体）──────────────────
  "doubao-seedance-2-480p": 0.35,
  "doubao-seedance-2-720p": 0.7,
  "doubao-seedance-2-1080p": 2,
  "doubao-seedance-2-4k": 5.56,
  "doubao-seedance-2-video-480p": 0.35,
  "doubao-seedance-2-video-720p": 0.7,
  "doubao-seedance-2-video-1080p": 2,
  "doubao-seedance-2-video-4k": 3.42,
  "doubao-seedance-2-优惠版-720p": 0.42,
  "doubao-seedance-2-优惠版-1080p": 0.7,
  "doubao-seedance-2-video-优惠版-720p": 0.35,
  "doubao-seedance-2-video-优惠版-1080p": 0.5,
  "doubao-seedance-2-0-fast-480p": 0.155,
  "doubao-seedance-2-0-fast-720p": 0.33,
  "doubao-seedance-2-0-fast-video-480p": 0.155,
  "doubao-seedance-2-0-fast-video-720p": 0.33,
  "doubao-seedance-2-0-mini-480p": 0.075,
  "doubao-seedance-2-0-mini-720p": 0.155,
  "doubao-seedance-2-0-mini-video-480p": 0.075,
  "doubao-seedance-2-0-mini-video-720p": 0.155,
  "doubao-seedance-2-5-480p": 0.58,
  "doubao-seedance-2-5-720p": 1.18,
  "doubao-seedance-2-5-video-480p": 0.58,
  "doubao-seedance-2-5-video-720p": 1.18,
  "doubao-seedance-2-5-优惠版-720p": 0.72,
  "doubao-seedance-2-5-优惠版-1080p": 1.2,
  "doubao-seedance-2-5-video-优惠版-720p": 0.72,
  "doubao-seedance-2-5-video-优惠版-1080p": 1.2,
  "doubao-seedance-2.5-优惠版-720p": 0.72,
  "doubao-seedance-2.5-优惠版-1080p": 1.2,
  "doubao-seedance-2.5-video-优惠版-720p": 0.72,
  "doubao-seedance-2.5-video-优惠版-1080p": 1.2,
  "seedance-2.5-优惠版-720p": 0.72,
  "seedance-2.5-优惠版-1080p": 1.2,
  // ── 万相 wan3.0 / prime / wan2.7 / wan2.6 / wan2.2 ───────────────────
  "wan3.0-t2v-480p": 0.15,
  "wan3.0-t2v-720p": 0.32,
  "wan3.0-t2v-1080p": 0.38,
  "wan3.0-i2v-480p": 0.15,
  "wan3.0-i2v-720p": 0.32,
  "wan3.0-i2v-1080p": 0.38,
  "wan3.0-r2v-480p": 0.15,
  "wan3.0-r2v-720p": 0.32,
  "wan3.0-r2v-1080p": 0.38,
  "wan3.0-prime-t2v-480p": 0.33,
  "wan3.0-prime-t2v-720p": 0.4,
  "wan3.0-prime-t2v-1080p": 0.44,
  "wan3.0-prime-i2v-480p": 0.33,
  "wan3.0-prime-i2v-720p": 0.4,
  "wan3.0-prime-i2v-1080p": 0.44,
  "wan3.0-prime-r2v-480p": 0.33,
  "wan3.0-prime-r2v-720p": 0.4,
  "wan3.0-prime-r2v-1080p": 0.44,
  "wan2.7-t2v": 0.72,
  "wan2.7-i2v": 0.72,
  "wan2.7-r2v": 0.72,
  "wan2.7-videoedit": 0.72,
  "wan2.6-i2v": 0.72,
  "wan2.6-r2v": 0.72,
  "wan2.6-i2v-flash": 0.18,
  "wan2.2-i2v-plus": 0.168,
  "wan2.2-kf2v-flash": 0.12,
  // ── 快乐马 happyhorse 1.0（t2v / i2v / r2v / video-edit，两档同价）────
  "happyhorse-1.0-t2v-720p": 1.08,
  "happyhorse-1.0-t2v-1080p": 1.92,
  "happyhorse-1.0-i2v-720p": 1.08,
  "happyhorse-1.0-i2v-1080p": 1.92,
  "happyhorse-1.0-r2v-720p": 1.08,
  "happyhorse-1.0-r2v-1080p": 1.92,
  "happyhorse-1.0-video-edit-720p": 1.08,
  "happyhorse-1.0-video-edit-1080p": 1.92,
  // ── 可灵 / 字字自研 ────────────────────────────────────────────────
  "kling-omni-4.0": 0.18,
  "字字3d": 10,
  "字字3d-flash": 5,
  "字字世界模型": 20,
  "字字世界模型pro": 35,
};

type BinghuoVideoPrice =
  | { type: "per-second"; amount: number }
  | { type: "per-run"; amount: number; durationThreshold?: number; thresholdAmount?: number };

const BINGHUO_VIDEO_PRICES: Record<string, BinghuoVideoPrice> = {
  // ── 2026-10-13 价格表同步（平台公开表格 gid=0）────────────────────────────
  // 新增渠道前缀：`db-`（56 折直连）/ `hs-`（官方直连）。原表这两族是本次新上架。
  "db-sd2.5-720p": { type: "per-second", amount: 0.85 },
  "db-sd2.5-1080p": { type: "per-second", amount: 2.15 },
  "hs-sd2.0-480p": { type: "per-second", amount: 0.42 },
  "hs-sd2.0-720p": { type: "per-second", amount: 0.58 },
  "hs-sd2.0-1080p": { type: "per-second", amount: 1.43 },
  "hs-sd2.0-4k": { type: "per-second", amount: 4.6 },
  "hs-sd2.5-480p": { type: "per-second", amount: 0.62 },
  "hs-sd2.5-720p": { type: "per-second", amount: 0.84 },
  "hs-sd2.5-1080p": { type: "per-second", amount: 2.19 },
  "hs-sd2.0-mini-480p": { type: "per-second", amount: 0.086 },
  "hs-sd2.0-mini-720p": { type: "per-second", amount: 0.18 },
  "hs-sd2.0-fast-480p": { type: "per-second", amount: 0.26 },
  "hs-sd2.0-fast-720p": { type: "per-second", amount: 0.46 },
  // 官转稳定
  "gz-sd480p": { type: "per-second", amount: 0.28 },
  "gz-sd720p": { type: "per-second", amount: 0.5 },
  "gz-sd1080p": { type: "per-second", amount: 1.15 },
  "gz-sd4k": { type: "per-second", amount: 2.2 },
  "gz-sd2.5-480p": { type: "per-second", amount: 0.46 },
  "gz-sd2.5-720p": { type: "per-second", amount: 0.92 },
  "gz-sd2.5-1080p": { type: "per-second", amount: 2.2 },
  sdvip720p: { type: "per-second", amount: 0.39 },
  sdvip1080p: { type: "per-second", amount: 0.68 },
  sdvip4k: { type: "per-second", amount: 3.85 },
  "sd2.5-720p-ch2": { type: "per-second", amount: 0.89 },
  "sd2.5-720p-ch3": { type: "per-second", amount: 0.75 },
  "sd2.5-480p": { type: "per-second", amount: 0.59 },
  // ⚠️ 计价方式变了：表里 720p 是「3.99 元/条（30 秒）」，480p/1080p 仍是元/秒。
  "sd2.5-720p": { type: "per-run", amount: 3.99 },
  "sd2.5-1080p": { type: "per-second", amount: 1.39 },
  "sd2.5-backup": { type: "per-second", amount: 0.65 },
  "sd2.5-cf-720p": { type: "per-second", amount: 0.46 },
  "sd2.5-cf-1080p": { type: "per-run", amount: 4.9 },
  "sd2.5-480p-ch1": { type: "per-run", amount: 7.5 },
  "sd2.5-720p-ch1": { type: "per-run", amount: 3.5 },
  "sd2.5-福利": { type: "per-run", amount: 11.8 },
  "rd2.5-480p": { type: "per-second", amount: 0.62 },
  "rd2.5-720p": { type: "per-second", amount: 0.73 },
  "rd2.0-480p": { type: "per-second", amount: 0.28 },
  "rd2.0-480pfast": { type: "per-second", amount: 0.3 },
  "rd2.0-720p": { type: "per-run", amount: 5.6 },
  "rd2.0-1080p": { type: "per-run", amount: 8.8 },
  "wan3.0-480p": { type: "per-second", amount: 0.31 },
  "wan3.0-720p": { type: "per-second", amount: 0.4 },
  "wan3.0-1080p": { type: "per-second", amount: 0.7 },
  "tj-wan3.0-1080p": { type: "per-second", amount: 0.41 },
  "tj-wan3.0-720p": { type: "per-second", amount: 0.31 },
  "tj-wan3-720p": { type: "per-second", amount: 0.36 },
  "minimax-h3-pro-768p": { type: "per-run", amount: 2.5 },
  "minimax-h3-pro-2k": { type: "per-run", amount: 0.25 },
  "minimax-h3-4k": { type: "per-second", amount: 0.36 },
  "hailuo-h3-2k": { type: "per-run", amount: 2.8 },
  "sp2.5-720p": { type: "per-run", amount: 8.99 },
  "sp2.5-720p-15s": { type: "per-run", amount: 4.9 },
  "sp2.5-720p-30s": { type: "per-run", amount: 6.1 },
  "tj-sp2.5": { type: "per-run", amount: 3.85 },
  "sd2-vip720p": { type: "per-run", amount: 3.55 },
  "quanneng2.0": { type: "per-run", amount: 5.9 },
  "quanneng2.0-9tu": { type: "per-run", amount: 3.5 },
  "b-quannengship2.0": { type: "per-run", amount: 2.9 },
  "sdquan-2-miao": { type: "per-second", amount: 0.38 },
  "sd2-福利": { type: "per-second", amount: 0.4 },
  "sd2-fast福利": { type: "per-run", amount: 2.85 },
  "sd2.0-720p": { type: "per-run", amount: 1.8 },
  "sd2.0-480p": { type: "per-run", amount: 1.99 },
  "sd2.0-720p-fast": { type: "per-run", amount: 4.65 },
  "kuaile1.1": { type: "per-second", amount: 0.18 },
  "wanneng1.1": { type: "per-second", amount: 0.18 },
  "me-kuaile1.0": { type: "per-run", amount: 1.85 },
  "kuaile1.0": { type: "per-run", amount: 1.85 },
  "grok-imagine-video": { type: "per-run", amount: 1.5 },
  "grok-imagine-video-1.5-preview": { type: "per-run", amount: 1.5 },
  "sora-v4-pro": { type: "per-second", amount: 0.45 },
  "bh2.5-720p": { type: "per-second", amount: 0.78 },
  "bh2.5-1080p": { type: "per-second", amount: 1.06 },
  "bh2.0-720p": { type: "per-second", amount: 0.55 },
  "bh2.0-480p": { type: "per-second", amount: 0.39 },
  "bh2.0-1080p": { type: "per-second", amount: 0.69 },
  "bh2.0-fast-480p": { type: "per-second", amount: 0.29 },
  "bh2.0-fast-720p": { type: "per-second", amount: 0.34 },
  "bh2.0-mini-480p": { type: "per-second", amount: 0.28 },
  "bh2.0-mini-720p": { type: "per-second", amount: 0.38 },
  "bh2.0-4k": { type: "per-second", amount: 3.68 },
  "bh2.04k": { type: "per-second", amount: 3.68 },
};

/** 炳火图片模型按张计价（全分辨率同价，2026-10-13 价格表同步）。 */
const BINGHUO_IMAGE_PRICES: Record<string, number> = {
  image4k: 0.18,
  image2k4k: 0.11,
  "image2-high": 0.2,
  image2: 0.035,
  "image2.5": 0.02,
  "image-2.5-flare": 0.02,
  "image-2.5-sunburst": 0.02,
  "gpt-image-2.5": 0.25,
  "gpt-image-2.5-flare": 0.25,
  "gpt-image-2.5-sunburst": 0.25,
  "nano-banana-pro": 0.2,
  "nano-banana-2": 0.12,
  "grok-imagine-image-2.0": 0.16,
  "grok-imagine-image": 0.12,
  "gemini-3-pro-image-preview": 0.15,
  "gemini-3.1-flash-image-preview": 0.15,
  "gemini-3.1-flash-image": 0.13,
  "by-image1k": 0.03,
  "by-image2k4k": 0.15,
  "cf-image4k": 0.06,
  midjourney: 0.056,
};

/**
 * 字子动画图片按次计价（来源: 平台 `GET /api/pricing`，`price_display_unit=call`，
 * `model_price` 即元/张）。
 *
 * **2026-10-23 重同步**：新增 seedream-5.0 / omni-image-2.5 / Omni-Nano 系列；
 * `qwen-image-edit-max`、`qwen-image-max` 平台已下架，随之下线（宁可不显示价，也不留旧价）。
 * `Omni-Nano-pro-vip-1K/2K` 是 token 计价（`quota_type=0`），没有按次固定价，不收。
 * `wan2.6-image` / `wan2.7-image` 平台标的是 `second`，但图片节点按一次请求计价，
 * 这里仍按单张（0.24）记 —— 与节点右上角显示的口径一致。
 */
const ZZDH_IMAGE_PRICES: Record<string, number> = {
  // ── 通义千问 ────────────────────────────────────────────────────────
  "qwen-image-2.0": 0.24,
  "qwen-image-2.0-pro": 0.6,
  "qwen-image-3.0": 0.21,
  "qwen-image-3.0-pro-1k": 0.3,
  "qwen-image-3.0-pro-2k": 0.6,
  // ── Omni / Nano ────────────────────────────────────────────────────
  "omni-image2": 0.05,
  "omni-image2-pro": 0.2,
  "omni-image-2.5-flare": 0.08,
  "omni-image-2.5-flare-stable": 0.12,
  "omni-image-2.5-sunburst": 0.08,
  "omni-image-2.5-sunburst-stable": 0.12,
  "omni-nano": 0.2,
  "omni-nano-2.1": 0.2,
  "omni-nano-pro": 0.5,
  "omni-nano-pro-1k": 0.5,
  "omni-nano-pro-2k": 0.5,
  // ── 豆包 / 万相 / 其它 ──────────────────────────────────────────────
  "doubao-seedream-5-0-260128": 0.2,
  "z-image-turbo": 0.12,
  zimage: 1,
  "wan2.6-image": 0.24,
  "wan2.6-t2i": 0.24,
  "wan2.7-image": 0.24,
};

function resolveCustomImagePricing(apiId: string, apiBaseUrl: string, model: string) {
  const officialAmount = resolveOfficialModelPrice(
    useSettingsStore.getState().customApis.find((api) => api.id === apiId)?.modelPrices,
    model,
  );
  if (officialAmount != null) {
    return { quote: () => ({ amount: officialAmount, currency: "CNY" as const }) };
  }
  const normalizedApiId = apiId.trim().toLowerCase();
  // 知鸟 AI: 价格全部来自平台自己的估价接口, 且按分辨率/按秒分档(见 models/zhiniaoPricing.ts)。
  // 先于下面的固定价表判断, 因为它的档位维度比其它平台细。
  if (isZhiniaoProvider(apiId, apiBaseUrl)) {
    const zhiniaoPricing = createZhiniaoImagePricing(model);
    if (zhiniaoPricing) return zhiniaoPricing;
  }
  // WGSPAI(api.wgspai.cn): 图片一律 0.1 元/张(见 models/wgspaiPricing.ts)。
  if (isWgspaiProvider(apiId, apiBaseUrl)) {
    const wgspaiPricing = createWgspaiImagePricing(model);
    if (wgspaiPricing) return wgspaiPricing;
  }
  const isBinghuo = normalizedApiId === "binghuo" || apiBaseUrl.trim().toLowerCase().includes("api.7tai.cc");
  if (isBinghuo) {
    const amount = BINGHUO_IMAGE_PRICES[model.trim().toLowerCase()];
    if (amount == null) return undefined;
    return {
      quote: () => ({ amount, currency: "CNY" as const }),
    };
  }
  if (isZzdhProvider("", apiBaseUrl)) {
    const amount = ZZDH_IMAGE_PRICES[model.trim().toLowerCase()];
    if (amount == null) return undefined;
    return {
      quote: () => ({ amount, currency: "CNY" as const }),
    };
  }
  return undefined;
}

function resolveCustomVideoPricing(apiName: string, apiBaseUrl: string, model: string, isBinghuo: boolean) {
  const customApi = useSettingsStore
    .getState()
    .customApis.find(
      (api) =>
        api.name.trim().toLowerCase() === apiName.trim().toLowerCase() ||
        api.baseUrl.trim().toLowerCase() === apiBaseUrl.trim().toLowerCase(),
    );
  const officialAmount = resolveOfficialModelPrice(customApi?.modelPrices, model);
  if (officialAmount != null) {
    return {
      quote: () => ({ amount: officialAmount, currency: "CNY" as const }),
    };
  }
  const normalizedApiName = apiName.trim().toLowerCase();
  const normalized = model.trim().toLowerCase();
  // 知鸟 AI: 同一模型不同分辨率可能一个按秒、一个按次(wan-3-0), 所以 unit 写在表里,
  // 不在这里按平台统一假设(见 models/zhiniaoPricing.ts)。
  if (isZhiniaoProvider(apiName, apiBaseUrl)) {
    const zhiniaoPricing = createZhiniaoVideoPricing(model);
    if (zhiniaoPricing) return zhiniaoPricing;
  }
  // WGSPAI: 同样把 unit 写在表里 —— 视频族多为按次一口价, 但
  // seedance-2.0-720-new 是 0.25 元/秒(见 models/wgspaiPricing.ts)。
  if (isWgspaiProvider(apiName, apiBaseUrl)) {
    const wgspaiPricing = createWgspaiVideoPricing(model);
    if (wgspaiPricing) return wgspaiPricing;
  }
  // Dramaya: 按秒 / 按条两种计价, 且单价随分辨率变 —— 所以报价必须读 context.resolution。
  // 查不到该分辨率的价就返回 null, 让 UI 显示「未知」, 不拿最低档冒充。
  if (isDramayaVideoBaseUrl(apiBaseUrl) || apiName.trim().toLowerCase() === "dramaya") {
    const dramayaPricing = createDramayaVideoPricing(model);
    if (dramayaPricing) return dramayaPricing;
  }
  if (isBinghuo) {
    const price = BINGHUO_VIDEO_PRICES[normalized];
    if (price) {
      return {
        quote: ({ extraParams }: { extraParams?: Record<string, unknown> }) => {
          const duration = Math.max(1, Number(extraParams?.duration) || 5);
          const amount =
            price.type === "per-second"
              ? price.amount * duration
              : price.durationThreshold != null && duration > price.durationThreshold
                ? (price.thresholdAmount ?? price.amount)
                : price.amount;
          return { amount, currency: "CNY" as const };
        },
      };
    }
  }
  if (normalizedApiName === "字子动画" || normalizedApiName === "字字动画" || isZzdhProvider("", apiBaseUrl)) {
    const perSecond = ZZDH_VIDEO_PRICE_PER_SECOND[normalized];
    if (perSecond != null) {
      return {
        quote: ({ extraParams }: { extraParams?: Record<string, unknown> }) => ({
          amount: perSecond * Math.max(1, Number(extraParams?.duration) || 5),
          currency: "CNY" as const,
        }),
      };
    }
    return undefined;
  }
  return undefined;
}

function resolveOfficialModelPrice(prices: Record<string, number> | undefined, model: string): number | undefined {
  if (!prices) return undefined;
  const normalizedModel = model.trim().toLowerCase();
  const entry = Object.entries(prices).find(([modelId]) => modelId.trim().toLowerCase() === normalizedModel);
  if (!entry || !Number.isFinite(entry[1]) || entry[1] < 0) return undefined;
  return entry[1];
}

function buildCustomProviders(): ModelProviderDefinition[] {
  return useSettingsStore.getState().customApis.map((api) => ({
    id: buildCustomProviderId(api.id),
    name: api.name,
    label: api.name,
  }));
}

function buildCustomImageModels(): ImageModelDefinition[] {
  return useSettingsStore.getState().customApis.flatMap((api) =>
    api.models
      .filter((model) => {
        const normalizedModel = model.trim().toLowerCase();
        // 灵柯登记成图片的两个 kling 模型名字会被视频规则抓走, 这里放行
        const isLingkeImageOverride =
          isLingkeBaseUrl(api.baseUrl) && LINGKE_IMAGE_NAME_OVERRIDES.includes(normalizedModel);
        return (
          isLingkeImageOverride
          || (!isVideoGenerationModelName(model)
            && !isAudioModelName(model)
            // 对话模型不进图片下拉: 转售平台把 GPT/Gemini 写成 tt-/gk- 代号, 旧分类器
            // 认不出来就把它们留在 models 里, 图片节点会多出一串根本出不了图的模型。
            && !isChatCompletionModelName(model)
            && !api.videoModels.some((videoModel) => videoModel.trim().toLowerCase() === normalizedModel)
            && !(api.audioModels ?? []).some((audioModel) => audioModel.trim().toLowerCase() === normalizedModel))
        );
      })
      .map((model) => {
        const modelId = buildCustomModelId(api.id, model);
        // 字子动画图片: 官方画幅枚举同为 16:9 / 9:16 / 1:1, 参考图字段 reference_images。
        const isZzdhImageApi = isZzdhProvider(api.id, api.baseUrl);
        // 灵柯的每个图片模型都有自己的比例/档位枚举(gk-image-2.0 没有 4K、
        // doubao-seedream-5-0-260128 只有 2K/3K …), 放开通用档位等于让用户
        // 选出平台必拒的值。表见 features/settings/lingkeModels.ts。
        const lingkeCapability = isLingkeBaseUrl(api.baseUrl)
          ? resolveLingkeImageCapability(model)
          : undefined;
        const imageAspectRatios = isZzdhImageApi
          ? [...ZZDH_ASPECT_RATIOS]
          : (resolveLingkeAspectRatios(lingkeCapability) ?? CUSTOM_ASPECT_RATIOS);
        // 档位常被平台写进模型名(qwen-image-3.0-pro-1k / flux-2k / sd-4k), 这类模型
        // 只能按名字里那一档请求; 读不到档位时才放开 1K/2K/4K 全档位。
        // Midjourney 例外: 它没有分辨率参数, 只有 hd 开关, 所以只有「标准 / 高清」两档。
        const isMidjourney = isMidjourneyImageModel(model);
        const resolutions = isMidjourney
          ? MIDJOURNEY_RESOLUTIONS
          : (resolveLingkeImageResolutions(lingkeCapability)
            ?? resolveImageModelResolutionOptions(model));
        // Midjourney 单独一套语义: 一档 = 一组 4 张, 且有引擎/版本/风格化三个专属参数。
        // 见 models/midjourney.ts —— 没有这段, 面板上选的 count/bot_type 根本发不出去。
        return {
          id: modelId,
          mediaType: "image",
          displayName: `${api.name} · ${model}`,
          providerId: buildCustomProviderId(api.id),
          description: `${api.name} · ${model}`,
          eta: "1min",
          expectedDurationMs: 60000,
          defaultAspectRatio: "1:1",
          defaultResolution: resolutions[0]?.value ?? "1K",
          aspectRatios: imageAspectRatios.map((value) => ({ value, label: value })),
          resolutions,
          ...(isMidjourney
            ? {
                imagesPerCountUnit: MIDJOURNEY_IMAGES_PER_GROUP,
                extraParamsSchema: MIDJOURNEY_EXTRA_PARAMS,
                defaultExtraParams: MIDJOURNEY_DEFAULT_EXTRA_PARAMS,
              }
            : {}),
          ...(resolveCustomImagePricing(api.id, api.baseUrl, model)
            ? { pricing: resolveCustomImagePricing(api.id, api.baseUrl, model) }
            : {}),
          resolveRequest: ({ referenceImageCount }) => ({
            requestModel: modelId,
            modeLabel: referenceImageCount > 0 ? "编辑模式" : "生成模式",
          }),
        };
      }),
  );
}
