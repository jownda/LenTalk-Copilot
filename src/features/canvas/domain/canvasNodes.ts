import type { Edge, Node, XYPosition } from "@xyflow/react";
import type { SceneStaging } from "@/features/cinematicStudio/shared-types";
import type { MosaicAdjust } from "./mosaicAdjust";

export const CANVAS_NODE_TYPES = {
  upload: "uploadNode",
  imageEdit: "imageNode",
  videoGen: "videoGenNode",
  exportImage: "exportImageNode",
  textAnnotation: "textAnnotationNode",
  group: "groupNode",
  storyboardSplit: "storyboardNode",
  storyboardGen: "storyboardGenNode",
  panorama: "panoramaNode",
  directorDesk: "directorDeskNode",
  cinematicStudio: "cinematicStudioNode",
  audio: "audioNode",
  audioGen: "audioGenNode",
  musicGen: "musicGenNode",
  motionControl: "motionControlNode",
  promptOptimizer: "promptOptimizerNode",
  seamlessMosaic: "seamlessMosaicNode",
  runningHubWorkflow: "runningHubWorkflowNode",
  hypitStudio: "hypitStudioNode",
} as const;

export type CanvasNodeType = (typeof CANVAS_NODE_TYPES)[keyof typeof CANVAS_NODE_TYPES];

export const DEFAULT_ASPECT_RATIO = "1:1";
export const AUTO_REQUEST_ASPECT_RATIO = "auto";
export const DEFAULT_NODE_WIDTH = 220;
/** 测量值缺失时的兜底高度（与画布历史默认 200 一致）。 */
export const DEFAULT_NODE_HEIGHT = 200;
// AI 结果节点默认采用紧凑尺寸，避免连续生成时快速占满画布。
export const EXPORT_RESULT_NODE_DEFAULT_WIDTH = 192;
export const EXPORT_RESULT_NODE_LAYOUT_HEIGHT = 144;
// 纯音频节点使用横向波形布局，默认尺寸为 200 × 100。
export const AUDIO_NODE_DEFAULT_WIDTH = 200;
export const AUDIO_NODE_DEFAULT_HEIGHT = 100;
export const EXPORT_RESULT_NODE_MIN_WIDTH = 96;
export const EXPORT_RESULT_NODE_MIN_HEIGHT = 96;
/** AI 图片节点允许一次请求的输出数量。 */
export const IMAGE_GENERATION_COUNT_MIN = 1;
export const IMAGE_GENERATION_COUNT_MAX = 4;

export const IMAGE_SIZES = ["0.5K", "1K", "2K", "4K"] as const;
export const IMAGE_ASPECT_RATIOS = ["1:1", "16:9", "9:16", "4:3", "3:4", "21:9"] as const;

export type ImageSize = (typeof IMAGE_SIZES)[number];

export interface NodeDisplayData {
  displayName?: string;
  /** 用户在 AI 图片/视频节点上手动覆盖的价格显示文本。 */
  customPrice?: string | null;
  [key: string]: unknown;
}

export interface NodeImageData extends NodeDisplayData {
  imageUrl: string | null;
  previewImageUrl?: string | null;
  aspectRatio: string;
  isSizeManuallyAdjusted?: boolean;
  /** AI 生成完成后保留结果, 撤销时不会恢复为生成中或删除结果。 */
  generationResultProtected?: boolean;
  [key: string]: unknown;
}

export interface UploadImageNodeData extends NodeImageData {
  sourceFileName?: string | null;
}

export type ExportImageNodeResultKind =
  "generic" | "storyboardGenOutput" | "storyboardSplitExport" | "storyboardFrameEdit";

/** Persisted input needed to recover a generation after an app restart. */
export interface ImageGenerationRequestData {
  kind: "image";
  prompt: string;
  negativePrompt?: string;
  model: string;
  size: string;
  aspectRatio: string;
  /** 一次请求期望的输出图片数量；旧项目缺省为 1。 */
  imageCount?: number;
  referenceImages?: string[];
  extraParams?: Record<string, unknown>;
}

export interface VideoGenerationRequestData {
  kind: "video";
  clientJobId?: string;
  prompt: string;
  model: string;
  duration: number;
  aspectRatio: string;
  videoResolution?: string;
  imageMode?: "reference" | "first-last";
  referenceImages?: string[];
  referenceAudio?: string[];
  extraParams?: Record<string, unknown>;
}

/** 音频生成请求快照(语音合成 / 音效 / 音乐)。 */
export interface AudioGenerationRequestData {
  kind: "audio";
  clientJobId?: string;
  prompt: string;
  model: string;
  audioKind: "speech" | "sound-effects" | "music";
  /** 节点中的创作面板，用于恢复用户当时的工作区。 */
  creativeMode?: "voice-clone" | "speech" | "music";
  voice?: string;
  /** 已保存音色档案 ID（生成时保留快照，便于复盘）。 */
  voiceProfileId?: string;
  /** 声音克隆的参考样音：本地持久化路径或可访问 URL。 */
  referenceAudio?: string;
  /** IndexTTS2.5/RH 工作流第二段情感参考样音。 */
  indexTtsSecondReferenceAudio?: string;
  /** IndexTTS2.5 可合成的语言（ZH / EN / JA / ES / AR）。 */
  indexTtsLanguage?: string;
  /** IndexTTS 工作流：双样音情感参考，或多音字手工标注。 */
  indexTtsMode?: "emotion-reference" | "polyphone";
  /** IndexTTS 多音字工作流的手工读音表，每行一条，如 `银行|YIN2 HANG2|ZH`。 */
  indexTtsPronunciation?: string;
  /** 情绪控制（由支持该字段的模型消费）。 */
  emotion?: string;
  /** 情绪强度，范围 0-100。 */
  emotionIntensity?: number;
  format?: string;
  durationSeconds?: number;
  musicLengthMs?: number;
  lyrics?: string;
  /** 生成时透传给适配层的供应商扩展参数快照。 */
  extraParams?: Record<string, unknown>;
}

export type PersistedGenerationRequest =
  ImageGenerationRequestData | VideoGenerationRequestData | AudioGenerationRequestData;

export interface ExportImageNodeData extends NodeImageData {
  resultKind?: ExportImageNodeResultKind;
  generationRequest?: ImageGenerationRequestData;
}

export interface GroupNodeData extends NodeDisplayData {
  label: string;
  /** 冻结组: 组本身与其内部节点位置锁定, 不可拖动、不可缩放。 */
  frozen?: boolean;
  [key: string]: unknown;
}

export interface TextAnnotationNodeData extends NodeDisplayData {
  content: string;
  [key: string]: unknown;
}

export type PromptOptimizerTaskType = "auto" | "character" | "location" | "prop" | "edit" | "texture" | "viewChange";

export interface PromptOptimizerNodeData extends NodeDisplayData {
  purpose: string;
  taskType?: PromptOptimizerTaskType;
  targetModel?: string;
  referencePalette?: string;
  optimizedPrompt?: string;
  routeSummary?: string;
  notes?: string[];
  /** 最近一次优化的执行模式：local=本地规则, ai=AI 增强, ai-fallback=AI 失败已回退。 */
  enhanceMode?: "local" | "ai" | "ai-fallback";
  /** Chat 模型选择(来自设置中 providers 的 chatModels)。 */
  chatProviderId?: string;
  chatModel?: string;
  /** 输出语言：zh=中文, en=English。 */
  outputLang?: "zh" | "en";
  [key: string]: unknown;
}

export interface ImageEditNodeData extends NodeImageData {
  prompt: string;
  /** 负向提示词(对齐 Infinite Canvas 的 negative prompt) */
  negativePrompt?: string;
  model: string;
  size: ImageSize;
  requestAspectRatio?: string;
  /** 一次生成的图片数量；结果会拆成多个结果图片节点。 */
  imageCount?: number;
  extraParams?: Record<string, unknown>;
  isGenerating?: boolean;
  generationStartedAt?: number | null;
  /** 后端异步任务 ID。视频与图片结果节点共用同一状态语义。 */
  generationJobId?: string | null;
  generationDurationMs?: number;
}

export interface VideoGenNodeData extends NodeDisplayData {
  prompt: string;
  model: string;
  duration: number;
  aspectRatio: string;
  resolution?: string;
  imageMode?: "reference" | "first-last";
  firstFrameImageUrl?: string | null;
  firstFramePreviewImageUrl?: string | null;
  lastFrameImageUrl?: string | null;
  lastFramePreviewImageUrl?: string | null;
  /** 工作室“发送到视频节点”时随节点快照保存，避免宿主状态防抖期间丢失附件。 */
  studioReferenceImages?: string[];
  studioReferenceAudio?: string[];
  /**
   * 用户在本节点手动移除的引用素材来源。
   *
   * 引用有两个入口: 节点自身的 studioReference*，以及上游连进来的提示词工作室/
   * 素材节点的媒体。只清空 studioReference* 时，上游那份仍会通过
   * graphImageResolver 流回来并上传给模型，所以被删掉的来源要单独记账。
   */
  excludedReferenceSources?: string[];
  /** 炳火专用: 视频参考 URLs(公开 http/https), 提交时先调 /v1/assets/uploads 换 OSS 再传 reference_videos。最多 3 个。 */
  binghuoReferenceVideos?: string[];
  /** 炳火专用: 跳过真人审核(责任声明, 手册 3.8)。仅 bh 系(bh2.0-*, bh2.04K)生效。 */
  binghuoSkipReview?: boolean;
  /**
   * 当前视频节点发起的、仍在跑的下游媒体任务 id 列表。
   * 允许连点后同一个源节点可以同时挂多个任务，故用列表；只用于展示「生成中 / 已提交几个」，
   * 不再充当提交互斥锁（提交频率由 2s 冷却控制）。
   */
  activeGenerationNodeIds?: string[];
  /** @deprecated 单任务时代的字段。仅用于读取旧工程，读取优先级见 collectActiveGenerationNodeIds。 */
  activeGenerationNodeId?: string | null;
}

export interface StoryboardFrameItem {
  id: string;
  imageUrl: string | null;
  previewImageUrl?: string | null;
  aspectRatio?: string;
  note: string;
  order: number;
}

export interface StoryboardExportOptions {
  showFrameIndex: boolean;
  showFrameNote: boolean;
  notePlacement: "overlay" | "bottom";
  imageFit: "cover" | "contain";
  frameIndexPrefix: string;
  cellGap: number;
  outerPadding: number;
  fontSize: number;
  backgroundColor: string;
  textColor: string;
}

export interface StoryboardSplitNodeData {
  displayName?: string;
  aspectRatio: string;
  frameAspectRatio?: string;
  gridRows: number;
  gridCols: number;
  frames: StoryboardFrameItem[];
  exportOptions?: StoryboardExportOptions;
  [key: string]: unknown;
}

export interface StoryboardGenFrameItem {
  id: string;
  description: string;
  referenceIndex: number | null;
}

export type StoryboardRatioControlMode = "overall" | "cell";

export interface StoryboardGenNodeData {
  displayName?: string;
  gridRows: number;
  gridCols: number;
  frames: StoryboardGenFrameItem[];
  ratioControlMode?: StoryboardRatioControlMode;
  model: string;
  size: ImageSize;
  requestAspectRatio: string;
  extraParams?: Record<string, unknown>;
  imageUrl: string | null;
  previewImageUrl?: string | null;
  aspectRatio: string;
  isGenerating?: boolean;
  generationStartedAt?: number | null;
  generationDurationMs?: number;
  [key: string]: unknown;
}

export type PanoramaOutputAspect = "16:9" | "1:1" | "9:16" | "21:9" | "4:3";

export interface PanoramaNodeData extends NodeImageData {
  inputImageUrl: string | null;
  previewInputImageUrl?: string | null;
  yaw: number;
  pitch: number;
  fov: number;
  outputAspect: PanoramaOutputAspect;
  outputImageUrl: string | null;
  outputPreviewImageUrl?: string | null;
  isFraming?: boolean;
  [key: string]: unknown;
}

export interface DirectorDeskNodeData extends NodeDisplayData {
  /** 最近一次截图(原图),用于节点缩略图展示 */
  lastCaptureUrl?: string | null;
  lastCapturePreviewUrl?: string | null;
  lastCaptureAspectRatio?: string;
  [key: string]: unknown;
}

/** Prompt Studio 节点：双击进入独立提示词工作台。 */
export interface CinematicStudioNodeData extends NodeDisplayData {
  /** 本节点独占的工作室工程 id（每个节点一份独立工程，新建即空白模板） */
  studioProjectId?: string | null;
  /** 最近一次保存的工程标题(仅用于节点预览) */
  lastProjectTitle?: string | null;
  /** 最近一次保存的工程简介(仅用于节点预览) */
  lastProjectDescription?: string | null;
  /** 最近一次编译的提示词摘要(仅用于节点预览) */
  lastPromptPreview?: string | null;
  /** 工作室当前提示词对应的附件；下游视频节点通过连线接收。 */
  studioReferenceImages?: string[];
  studioReferenceAudio?: string[];
  /** 极简模式：风格与故事仅属于当前节点，不会写入高级工作室工程。 */
  quickStyle?: string;
  quickSynopsis?: string;
  /** 极简模式专用的 Chat 模型选择；不改动全局/高级工作台设置。 */
  quickChatProvider?: string;
  quickChatModel?: string;
  /**
   * 音频格式（SeedAudio 1.5）专用：是否授权「按总时长编排时间轴」。
   *
   * SeedAudio 的规则手册默认认为「只给总时长」不构成分段授权，因此成品里不会出现
   * 时间标签。用户在节点上显式勾选后，才把这条授权写进生成请求 —— 不勾等于维持
   * 原来的自然语言顺序写法。
   */
  quickAudioTimeline?: boolean;
  /** 首次由简化节点编辑或高级编辑回传后启用双向字段同步。 */
  quickSyncInitialized?: boolean;
  /** 高级编辑器中与极简节点双向同步的场景 id。 */
  quickStudioSceneId?: string;
  /**
   * 极简模式与高级编辑器共用的场景站位结构：地点、角色候选/左右顺序、
   * 站位参考图、轴线、间距和空间锚点都以同一套语义保存。
   */
  quickStaging?: SceneStaging;
  /**
   * 旧版极简节点的多选素材字段，仅用于兼容已保存的画布。
   * 新节点一律写入 quickStaging。
   */
  quickSceneAssetIds?: string[];
  quickCharacterAssetIds?: string[];
  /** 极简模式独立链路最后一次生成的完整提示词与图片引用。 */
  quickPrompt?: string | null;
  quickReferenceImages?: string[];
  /**
   * 极简链路生成提示词的输出语言。未设置（undefined）表示「跟随画布语言」，
   * 用户在节点上点过中/英切换后才会固定下来，此后不再随画布语言漂移。
   */
  quickPromptLang?: "zh" | "en";
  /**
   * 「生成提示词」的进行中标记(时间戳 + 运行时会话 id)。
   * 画布开了 onlyRenderVisibleElements, 节点移出视口会被卸载、局部 state 丢失,
   * 按钮就会谎报空闲; 靠这两个字段把「生成中…」恢复回来, 并保证上一次运行的
   * 残留标记不会锁住按钮(会话 id 不匹配即视为已结束)。
   */
  quickGenerationStartedAt?: number | null;
  quickGenerationSessionId?: string | null;
  /**
   * 「生成提示词」按钮所用的提示词格式（见 `quickPromptFormats`）。
   * 未设置时用默认格式（Seedance 2.5）—— 老节点没有这个字段，不能当成错误。
   */
  quickPromptFormat?: string;
  [key: string]: unknown;
}

/** 无缝拼图:画布坐标系内的单个图层(裁剪/位移/缩放后叠加) */
export interface MosaicLayerItem {
  id: string;
  /** 源图(已持久化路径或 URL) */
  imageUrl: string;
  previewImageUrl?: string | null;
  /** 导入时的文件名，仅用于图层面板显示 */
  sourceName?: string;
  aspectRatio?: string;
  /** 画布坐标(x/y 相对画布左上角, 像素) */
  x: number;
  y: number;
  /** 画布上的显示尺寸(像素) */
  width: number;
  height: number;
  /** 源图裁剪矩形(0-1 归一化相对源图, 缺省为整图) */
  crop?: { x: number; y: number; width: number; height: number } | null;
  /** 图层可见性 */
  visible: boolean;
  /** 图层顺序: 越大越靠上(叠加顺序) */
  order: number;
  opacity?: number;
  /** 顺时针旋转角度(度), 以图层中心为轴; 缺省 0 */
  rotation?: number;
  /** 与下层混合方式; 缺省 normal(直接覆盖) */
  blendMode?: MosaicBlendMode;
  /** 锁定后节点内不能拖动/缩放/旋转(仍可在全屏编辑器里改数值) */
  locked?: boolean;
  /** 图像调整（曲线/色阶/色彩平衡等），只在渲染时应用，源图不动 */
  adjust?: MosaicAdjust;
  /**
   * 局部调色蒙版（选区掩码的 data URL，alpha 通道 = 作用范围）。
   * 存在时 `adjust` 只作用于蒙版内（选区外保持原样），实现「框选局部调色」。
   */
  adjustMask?: string | null;
}

/** 图层混合模式(与 canvas globalCompositeOperation 一一对应, 见 `domain/mosaicBlend.ts`)。 */
export type MosaicBlendMode =
  | "normal"
  | "multiply"
  | "screen"
  | "overlay"
  | "darken"
  | "lighten"
  | "soft-light"
  | "difference";

export type MosaicTemplateId = "grid" | "h-strip" | "v-strip" | "free";

export interface SeamlessMosaicNodeData extends NodeImageData {
  /** 图层列表(按 order 升序 = 底层到顶层) */
  layers: MosaicLayerItem[];
  template: MosaicTemplateId;
  /** 输出画布尺寸(像素) */
  canvasWidth: number;
  canvasHeight: number;
  gridCols?: number;
  gridRows?: number;
  gap?: number;
  backgroundColor?: string;
  /** 已自动导入的上游图片 URL 集合(去重, 避免重复导入) */
  importedSourceKeys?: string[];
  /**
   * 画幅已经做过一次「贴合图片」的自愈(单图层场景)。
   * 有标记就不再自动收画幅 —— 用户自己拖边框加出来的空白是刻意为之。
   */
  canvasFitted?: boolean;
  /** 最后一次导出的合并图(可选, 作为节点缩略图) */
  outputImageUrl?: string | null;
  outputPreviewImageUrl?: string | null;
}

/** 媒体节点(音频/视频共用, 素材库拖入或本地上传转换后插入画布) */
export interface AudioNodeData extends NodeDisplayData {
  /** 媒体源文件路径/URL */
  sourcePath: string | null;
  /** 可选封面图 */
  previewImageUrl?: string | null;
  aspectRatio?: string;
  /** 媒体类型: audio | video */
  mediaType?: "audio" | "video";
  /**
   * 「扒视频」最后一次成功的时刻(毫秒)。
   *
   * 扒过之后工具栏按钮从「扒视频」变「重新生成」——引擎的双模型链路按中间文件
   * 存在即复用，不做这个区分的话第二次点还是上一遍的稿子。有值即表示「这一单
   * 已经出过剧本」，界面上要按「重新生成」的语义走。
   */
  pajubenExtractedAt?: number | null;
  /** 上面那次扒出来的集号，用于按钮提示与「重新生成」时的说明。 */
  pajubenScriptEpisode?: number | null;
  /** 上一次扒视频使用的引擎：local = 本地双模型；jimeng-novel = 即梦短剧 CLI。 */
  pajubenEngine?: "local" | "jimeng-novel" | null;
  /** 下游生成中状态(AI 视频节点生成时写入) */
  isGenerating?: boolean;
  generationStartedAt?: number | null;
  generationDurationMs?: number;
  /** 生成失败信息(显示在节点上) */
  generationError?: string | null;
  generationErrorDetails?: string | null;
  generationProviderId?: string | null;
  generationModel?: string | null;
  providerBaseUrl?: string | null;
  /** 后端任务 id。**没有**它表示请求还没交出去(前端准备/上传阶段), 此时可取消。 */
  generationJobId?: string | null;
  /**
   * 用户在「请求送达平台之前」主动取消了这次生成。
   *
   * 与 `generationError` 是两回事: 取消是用户意图, 不是故障, 节点上显示中性提示而不是
   * 红色报错, 也不该弹错误框。
   */
  generationCanceled?: boolean;
  /** AI 生成完成后保留结果, 撤销时不会恢复为生成中或删除结果。 */
  generationResultProtected?: boolean;
  generationRequest?: PersistedGenerationRequest;
  /**
   * 该结果的 **Suno clip 标识**(知鸟音乐链路)。
   *
   * 后处理操作(续写/翻唱/分离/拼接)要拿上次结果的 clip 当源, 但生成接口只返回媒体路径,
   * 所以由 `@/commands/ai` 的内存表带回、写在这里, 下游音乐节点从连线里选它。
   *
   * 注意与 `AudioGenNodeData.sunoClipId` 区分: 那个是「本节点**消费**的源」,
   * 这个是「本结果**对应**的 clip」。同名会串义, 故分开命名。
   */
  sunoResultClipId?: string;
  [key: string]: unknown;
}

/**
 * AI 音频生成节点(语音合成 / 音效 / 音乐)。
 * 与「媒体节点(audio)」是两件事: 这里只负责提交与参数, 生成结果落到下游媒体节点。
 */
export interface AudioGenNodeData extends NodeDisplayData {
  prompt: string;
  model: string;
  /** 音频类型(决定端点与附加参数), 由所选模型决定。 */
  audioKind?: "speech" | "sound-effects" | "music";
  /**
   * 该节点上一次使用的创作形态。
   *
   * 注意: 自 2026-09-20 起 UI 改为**按模型家族分页**(右上角选家族), `creativeMode`
   * 退化为「生成请求里的快照字段」, 不再驱动界面 —— 驱动界面的是 `audioFamily`。
   * 前两个是「建音色」(按次一次性计费), 后两个是「用音色」(合成)。
   * 分工见 docs/api_docs/ZhiniaoAI_MiniMax_Voice_Chain.md
   */
  creativeMode?: "voice-clone" | "voice-design" | "speech" | "music";
  /** 当前模型家族(minimax / indextts / openai / gemini / doubao / elevenlabs / suno / other), 决定节点主体布局。 */
  audioFamily?: string;
  /**
   * 即梦 Seed Audio 系的场景：`text-reading`（文本朗读）/ `omni-dubbing`（全能配音）。
   *
   * 这两个场景的 CLI flag 表不一样（朗读要音色、全能配音收参考素材），所以必须一个
   * 一个存在节点上；不选时由模型档案的第一个场景兜底。
   */
  jimengScenario?: string;
  /** 即梦 TTS 的音色 ID（`voice list` 的 `voiceId`，比名字稳，重名也不怕）。 */
  jimengVoiceId?: string;
  /** 音色(语音合成) */
  voice?: string;
  /**
   * 各模型「最后一次选中的音色」—— 模型 id → 音色。
   *
   * 切模型/切家族时，各家的音色是互不相通的（GM 的 `Zephyr` 在 GT 里不存在，MiniMax
   * 的音色则只来自音色库）。以前的做法是切到哪家就无脑写那家的默认音色，于是回到
   * 原家族时用户自己选的那个已经没了。改成先按模型存一份再恢复：
   * 切走时记录当前音色，切回时优先还原；没有记忆值才退回该模型的默认值。
   */
  voiceByModel?: Record<string, string>;
  /** 已保存的本地音色档案 ID。 */
  voiceProfileId?: string;
  /** 声音克隆参考样音。 */
  referenceAudio?: string;
  /** IndexTTS2.5/RH 工作流第二段情感参考样音。 */
  indexTtsSecondReferenceAudio?: string;
  /** IndexTTS2.5 可合成的语言（ZH / EN / JA / ES / AR）。 */
  indexTtsLanguage?: string;
  /**
   * 待创建的音色 ID(MiniMax 链路)。克隆与设计各存一份。
   *
   * 平台要求**调用方自带** voice_id, 且按它幂等(同一 ID 重复克隆不二次收费)。
   * 所以它必须在点「克隆/设计」的**那一刻**就生成并写进节点, 这样失败重试沿用同一个
   * ID 不会被重复计费 —— 等响应回来再定就晚了。
   */
  mmxCloneVoiceId?: string;
  mmxDesignVoiceId?: string;
  /** 待创建音色的名字(入库用)。 */
  mmxCloneVoiceName?: string;
  mmxDesignVoiceName?: string;
  /** 音色克隆卡片选中的模型(决定供应商)。 */
  mmxCloneModel?: string;
  /** 音色设计卡片选中的模型(决定供应商)。 */
  mmxDesignModel?: string;
  /** 音色克隆成功后生成的试听音频(点「试听」才会生成)。 */
  mmxClonePreviewAudio?: string;
  /** 音色设计接口直接返回的试听音频。 */
  mmxDesignPreviewAudio?: string;
  /** 音色设计: 音色描述词。 */
  voiceDesignPrompt?: string;
  /** 音色设计: 试听文本(返回的试听音频即此文本念出)。 */
  voiceDesignPreviewText?: string;
  /** speech-2.8 档位: hd(高音质) / turbo(速度优先)。 */
  mmxTier?: string;
  /** speech-2.8 版本: 2.8 / 2.6。 */
  mmxVersion?: string;
  /** speech-2.8 语速。 */
  mmxSpeed?: string;
  /** speech-2.8 语调。 */
  mmxPitch?: string;
  /** speech-2.8 情绪(取值域与通用 emotion 不同, 故独立成字段)。 */
  mmxEmotion?: string;
  /** speech-2.8 音效。 */
  mmxSoundEffect?: string;
  /** 情绪控制。 */
  emotion?: string;
  /** 情绪强度，范围 0-100。 */
  emotionIntensity?: number;
  /**
   * 自然语言风格指令(GM 系列 / GT-4o Mini TTS 独有)。
   *
   * 与 `emotion` 是两条通路: emotion 从固定枚举里挑, instructions 让模型理解任意描述
   * (「以温柔耳语朗读」「快速兴奋」)。GM 系列的官方卖点就是这个 ——
   * 藏了它, 「自然语言语气控制」等于没接。
   */
  instructions?: string;
  /** 语速(GT 系列独有, 平台声明 0.25-4.0)。 */
  speed?: string;
  /** 输出格式(语音合成) */
  format?: string;
  /** 音效时长(秒) */
  durationSeconds?: number;
  /**
   * 音乐时长(毫秒) —— **字子动画专有**。
   * 知鸟的 Suno 没有这个字段(曲长由模型决定), 它的音乐页不渲染这一项。
   */
  musicLengthMs?: number;
  /** 歌词(音乐生成)。Suno 的 `operation=generate` 留空即灵感模式自动作词。 */
  lyrics?: string;
  /**
   * Suno 的音乐操作(知鸟 `music` 模型专有)。
   * generate / extend / cover / lyrics / stems / stems_all / mp4 / concat。
   */
  sunoOperation?: string;
  /** Suno 模型版本: chirp-v6(默认) / chirp-v6-mini / chirp-v5 / chirp-v4-5。 */
  sunoVersion?: string;
  /** Suno 模式: song(含人声) / instrumental(纯器乐)。 */
  sunoMode?: string;
  /** Suno 风格标签(映射 Suno tags, 逗号分隔)。 */
  sunoStyle?: string;
  /** Suno 歌曲标题。 */
  sunoTitle?: string;
  /** Suno 演唱声线 auto / m / f。**这才是真正的声线控制**, 仅 song 模式有效。 */
  sunoVocalGender?: string;
  /** Suno 排除风格(映射 negative_tags, 逗号分隔)。 */
  sunoNegativeTags?: string;
  /**
   * 源 clip —— stems / stems_all / mp4 / concat 必填, extend 用 `sunoContinueClipId`。
   *
   * 两种来源: 上游音频节点的生成结果(`source_id`), 或手填。手填优先。
   */
  sunoClipId?: string;
  /** extend 的源 clip。 */
  sunoContinueClipId?: string;
  /** extend 的续写起点秒(留空从结尾续)。 */
  sunoContinueAt?: string;
  /** cover 的翻唱源 clip。 */
  sunoCoverClipId?: string;
  /**
   * upload_cover 的翻唱源音频。
   *
   * 与上面的 `sunoCoverClipId` 是**两条不同的源**：`cover` 只吃平台内的 clip id；
   * `upload_cover` 吃任意音频，平台要求「公网可直接下载的地址」（mp3/wav/m4a）。
   * 这里存的是画布里的原始地址（可能是本地路径 / `asset://`），提交前由链路层
   * 上传换成公网直链 —— 所以**不要**在这一层预先改写。
   */
  sunoCoverAudioUrl?: string;
  /** Suno 输出采样率(44100 / 48000)。部分渠道忽略, 不支持的渠道按各自默认输出。 */
  sunoSampleRate?: string;
  /** Suno 输出码率(128000 / 192000 / 256000)。同上。 */
  sunoBitrate?: string;
  /**
   * Suno 目标时长(秒, 10–360)。`null` / 缺省 = 「自动」，不下发 `duration`。
   *
   * 与 `musicLengthMs` 是两套东西: 后者是字子动画的 `music_length_ms`，
   * 前者是 Suno 的 `duration`，只在 `generate` + 有歌词或纯音乐时生效。
   */
  sunoDurationSeconds?: number | null;
  /** 歌手音色 —— `operation=persona` 产出的 persona_id，仅 song 模式 + 有歌词时可用。 */
  sunoPersonaId?: string;
  /** 「截一段扩写成歌」的截取区间（秒）；`sample` / `replace_section` 用它，其它模式忽略。 */
  sunoStartS?: string;
  sunoEndS?: string;
  /** 「重写某一段」替换后的新歌词。 */
  sunoInfillLyrics?: string;
  /** 「和另一首混搭」的第二首 clip。 */
  sunoSecondClipId?: string;
  /** 「稳定优先」开关: 开 = v6 标准版(稳), 关 = v6 Wild(奔放)。 */
  sunoStablePriority?: boolean;
  [key: string]: unknown;
}

/**
 * AI 音乐节点(原「AI 音频」里的 Suno 页)。
 *
 * 字段与 `AudioGenNodeData` **完全同构** —— 两个节点共用同一套渲染组件, 只是各自
 * 只接收自己那批模型(见 `isMusicNodeModel`)。刻意不另立一份字段表: 复制一份就会
 * 漂移, 而 Suno 的 12 个字段本来就得跟着 `SUNO_OPERATION_SPECS` 走。
 */
export type MusicGenNodeData = AudioGenNodeData;

export type MotionControlMode = "motion-control" | "lip-sync" | "character-swap";
export type MotionControlOrientation = "image" | "video";
export type MotionControlLipSyncInput = "image" | "video";

/**
 * 角色替换的画幅档位。
 *
 * 必须与 RunningHub 应用「更换视频人物MinimaxH3」里 ResolutionSelector 的选项
 * **同集合** —— 平台按枚举校验，多发一个自定义比例会被判非法参数。
 */
export const CHARACTER_SWAP_ASPECT_RATIOS = [
  "16:9",
  "9:16",
  "1:1",
  "4:3",
  "3:4",
  "3:2",
  "2:3",
  "21:9",
] as const;
export type CharacterSwapAspectRatio = (typeof CHARACTER_SWAP_ASPECT_RATIOS)[number];

/**
 * 输出总像素档位（MP）。应用声明区间是 0.1~16，这里只暴露常用档：
 * 0.8 ≈ 1216x672（16:9）、1.0 ≈ 1376x768、2.0 ≈ 1920x1088（16:9）。
 */
export const CHARACTER_SWAP_MEGAPIXEL_OPTIONS = [0.4, 0.6, 0.8, 1, 1.2, 1.5, 2] as const;

/** 采样步数档位。应用作者调好的档是 8，档位表以它为中心。 */
export const CHARACTER_SWAP_STEP_OPTIONS = [4, 6, 8, 10, 12, 16, 20] as const;

/**
 * 输出时长档位（秒）。
 *
 * 应用侧那个节点是 step 0.01 的通用 Float，本身不限制范围；这里只给短视频常用档，
 * 免得用户在小方框里手打出一个 0.5 或 300 秒的时长。
 */
export const CHARACTER_SWAP_DURATION_OPTIONS = [3, 4, 5, 6, 8, 10, 12, 15] as const;

/**
 * 动作控制 / 对口型 / 角色替换节点。
 *
 * 这不是普通视频生成节点的别名：动作控制使用角色图 + 动作参考视频，
 * Kling 对口型使用已有视频 + 音频，字字动画对口型还支持人物图片 + 音频，
 * 角色替换则是 RunningHub 应用：角色图 + 原视频 → 只换人不换动作。
 */
export interface MotionControlNodeData extends NodeDisplayData {
  mode: MotionControlMode;
  /** 字字动画对口型可选择人物图片+音频，或待处理视频+音频。 */
  lipSyncInput?: MotionControlLipSyncInput;
  model: string;
  prompt: string;
  resolution: "720p" | "1080p";
  characterOrientation: MotionControlOrientation;
  keepOriginalAudio: boolean;
  imageSource?: string | null;
  imagePreviewUrl?: string | null;
  motionVideoSource?: string | null;
  motionVideoPreviewUrl?: string | null;
  inputVideoSource?: string | null;
  inputVideoPreviewUrl?: string | null;
  audioSource?: string | null;
  audioPreviewUrl?: string | null;
  faceSessionId?: string;
  faceId?: string;
  /**
   * 角色替换的四个应用参数。与 `resolution` / `characterOrientation` 分开存，
   * 切换模式时不会互相覆盖。`prompt` 与角色图 / 原视频复用上面的公共字段。
   */
  swapAspectRatio?: CharacterSwapAspectRatio;
  swapMegapixels?: number;
  swapSteps?: number;
  /** 输出时长（秒）：应用里的通用 Float 节点控制成片长度。 */
  swapDuration?: number;
  /**
   * 角色替换固定走 RunningHub，不走 `model` 下拉。
   * 单独记 provider id，避免在动作控制 ↔ 对口型 ↔ 角色替换之间来回切换时把
   * 另一个模式选好的模型冲掉。
   */
  swapProviderId?: string;
  isGenerating?: boolean;
  generationError?: string | null;
  outputVideoUrl?: string | null;
  [key: string]: unknown;
}

/**
 * RunningHub 工作流节点：跑用户自己导入的 ComfyUI 工作流。
 *
 * 和「动作控制 → 角色替换」的区别要说清楚：角色替换跑的是**平台上一个固定应用**，
 * 参数写死在代码里；这里跑的是**用户从平台导入的任意工作流**，参数由
 * `parseRunningHubWorkflow` 从导出的 JSON 解析出来。
 *
 * 这里**只存 JSON 原文，不存解析结果**：字段列表、节点数、输出类型都是渲染时
 * `useMemo` 派生的。存一份缓存会带来"JSON 改了但字段没跟着变"的不一致，
 * 而解析几十个节点本来就只有毫秒级。
 */
export interface RunningHubWorkflowNodeData extends NodeDisplayData {
  /**
   * 「AI 应用」视图：选中的应用 webappId，空 = 显示图库。
   *
   * 下面那批 `workflow*` 字段是旧版「自定义工作流」留下的 —— 节点改造成 AI 应用后
   * 界面已经不再读写它们，但字段保留：老工程里存过的工作流配置不该在打开时被抹掉。
   */
  rhAppId?: string;
  /**
   * 「AI 应用」各输入项的值，键是 `${appId}.${inputKey}`。
   *
   * 用 appId 做前缀而不是直接按 key 存：图库里应用之间常有同名字段（都叫 text），
   * 平铺会互相覆盖 —— 从一个应用切到另一个，回来发现描述词被换了。
   */
  rhAppInputs?: Record<string, string>;
  /**
   * 图库卡片的目标宽度（px）。一行放几个由它和节点宽度算出来 ——
   * 和项目管理页那个「卡片大小」滑杆同一套逻辑：拉大 = 卡片变宽、每行变少。
   */
  rhCardSize?: number;
  /** RunningHub 渠道（customApis 的 id）。 */
  providerId: string;
  /** `/workflow/<id>` 里那串数字。 */
  workflowId: string;
  /** 导入的 JSON 原文 —— 解析的唯一事实来源。 */
  workflowJson: string;
  /**
   * 工作流名字（卡片上显示、也用作保存文件的默认名）。
   * 导入文件时取文件名，从平台拉取时留空，用户可在编辑器里改。
   */
  workflowName?: string;
  /** 用户填的值：`${nodeId}.${inputName}` → 值。没填的用字段默认值。 */
  workflowValues?: Record<string, string>;
  /** 用户手选的产物类型；留空则用解析推断值（SaveImage / VHS_VideoCombine / SaveAudio）。 */
  workflowOutputKind?: "image" | "video" | "audio";
  isGenerating?: boolean;
  generationError?: string | null;
  outputUrl?: string | null;
  [key: string]: unknown;
}

export interface HypitStudioNodeData extends NodeDisplayData {
  replicationAnalysis?: import('./hypitReplication').ReplicationAnalysis;
  replicationRun?: import('./hypitReplication').ReplicationRun;
  replicationVideoModel?: string;
  replicationDuration?: number;
  replicationSegments?: import('./hypitReplication').ReplicationSegment[];
  replicationPlanSource?: string;
  replicationAspectRatio?: string;
  replicationResolution?: string;
  replicationSource?: string;
  replicationSampleInterval?: number;
  replicationChat?: import('../application/hypitDiscussion').HypitDiscussionTurn[];
  replicationBrief?: string;
  replicationTreatment?: string;
  replicationAudioTranscript?: string;
  replicationApiProviderId?: string;
  replicationApiModel?: string;
  replicationProviderSnapshot?: string;
  projectPath: string;
  referencePaths?: string[];
  buildId?: string;
  requestId?: string;
  buildState?: string;
  outputName?: string;
  importedBuildId?: string;
  error?: string;
  brief?: string;
  chatProviderId?: string;
  chatModel?: string;
}

export type CanvasNodeData =
  | HypitStudioNodeData
  | UploadImageNodeData
  | ExportImageNodeData
  | TextAnnotationNodeData
  | PromptOptimizerNodeData
  | GroupNodeData
  | ImageEditNodeData
  | VideoGenNodeData
  | AudioGenNodeData
  | StoryboardSplitNodeData
  | StoryboardGenNodeData
  | PanoramaNodeData
  | DirectorDeskNodeData
  | CinematicStudioNodeData
  | AudioNodeData
  | MotionControlNodeData
  | RunningHubWorkflowNodeData
  | SeamlessMosaicNodeData;

export type CanvasNode = Node<CanvasNodeData, CanvasNodeType>;
export type CanvasEdge = Edge;

export interface NodeCreationDto {
  type: CanvasNodeType;
  position: XYPosition;
  data?: Partial<CanvasNodeData>;
}

export interface StoryboardNodeCreationDto {
  position: XYPosition;
  rows: number;
  cols: number;
  frames: StoryboardFrameItem[];
}

export const NODE_TOOL_TYPES = {
  crop: "crop",
  annotate: "annotate",
  splitStoryboard: "split-storyboard",
  rotate: "rotate",
  adjust: "adjust",
} as const;

export type NodeToolType = (typeof NODE_TOOL_TYPES)[keyof typeof NODE_TOOL_TYPES];

export interface ActiveToolDialog {
  nodeId: string;
  toolType: NodeToolType;
}

/**
 * 文本节点的「AI 修改文本 / 查找替换」弹窗状态。
 * 提升到画布级是为了让它不依附于选中节点：其他节点（如自动生成的 AI 视频节点）
 * 生成完成时会把选中切到新节点，工具栏随之改渲染新节点，弹窗就会被动消失。
 */
export interface TextEditDialogState {
  nodeId: string;
  mode: 'ai' | 'find';
}

export function isUploadNode(
  node: CanvasNode | null | undefined,
): node is Node<UploadImageNodeData, typeof CANVAS_NODE_TYPES.upload> {
  return node?.type === CANVAS_NODE_TYPES.upload;
}

export function isImageEditNode(
  node: CanvasNode | null | undefined,
): node is Node<ImageEditNodeData, typeof CANVAS_NODE_TYPES.imageEdit> {
  return node?.type === CANVAS_NODE_TYPES.imageEdit;
}

export function isExportImageNode(
  node: CanvasNode | null | undefined,
): node is Node<ExportImageNodeData, typeof CANVAS_NODE_TYPES.exportImage> {
  return node?.type === CANVAS_NODE_TYPES.exportImage;
}

export function isGroupNode(
  node: CanvasNode | null | undefined,
): node is Node<GroupNodeData, typeof CANVAS_NODE_TYPES.group> {
  return node?.type === CANVAS_NODE_TYPES.group;
}

/** 是否处于冻结状态的组(位置已锁定)。 */
export function isFrozenGroupNode(
  node: CanvasNode | null | undefined,
): node is Node<GroupNodeData, typeof CANVAS_NODE_TYPES.group> {
  return isGroupNode(node) && node.data.frozen === true;
}

/**
 * 冻结组锁定的节点 id 集合: 冻结组自身 + 其全部后代(含嵌套子组与其内部节点)。
 * 这些节点的位置与尺寸都不可再变更。
 */
export function collectFrozenLockedNodeIds(nodes: CanvasNode[]): Set<string> {
  const locked = new Set<string>();
  for (const node of nodes) {
    if (isFrozenGroupNode(node)) {
      locked.add(node.id);
    }
  }
  if (locked.size === 0) {
    return locked;
  }

  let changed = true;
  while (changed) {
    changed = false;
    for (const node of nodes) {
      if (!node.parentId || locked.has(node.id) || !locked.has(node.parentId)) {
        continue;
      }
      locked.add(node.id);
      changed = true;
    }
  }

  return locked;
}

export function isTextAnnotationNode(
  node: CanvasNode | null | undefined,
): node is Node<TextAnnotationNodeData, typeof CANVAS_NODE_TYPES.textAnnotation> {
  return node?.type === CANVAS_NODE_TYPES.textAnnotation;
}

export function isPromptOptimizerNode(
  node: CanvasNode | null | undefined,
): node is Node<PromptOptimizerNodeData, typeof CANVAS_NODE_TYPES.promptOptimizer> {
  return node?.type === CANVAS_NODE_TYPES.promptOptimizer;
}

export function isStoryboardSplitNode(
  node: CanvasNode | null | undefined,
): node is Node<StoryboardSplitNodeData, typeof CANVAS_NODE_TYPES.storyboardSplit> {
  return node?.type === CANVAS_NODE_TYPES.storyboardSplit;
}

export function isStoryboardGenNode(
  node: CanvasNode | null | undefined,
): node is Node<StoryboardGenNodeData, typeof CANVAS_NODE_TYPES.storyboardGen> {
  return node?.type === CANVAS_NODE_TYPES.storyboardGen;
}

export function isPanoramaNode(
  node: CanvasNode | null | undefined,
): node is Node<PanoramaNodeData, typeof CANVAS_NODE_TYPES.panorama> {
  return node?.type === CANVAS_NODE_TYPES.panorama;
}

export function isDirectorDeskNode(
  node: CanvasNode | null | undefined,
): node is Node<DirectorDeskNodeData, typeof CANVAS_NODE_TYPES.directorDesk> {
  return node?.type === CANVAS_NODE_TYPES.directorDesk;
}

export function isCinematicStudioNode(
  node: CanvasNode | null | undefined,
): node is Node<CinematicStudioNodeData, typeof CANVAS_NODE_TYPES.cinematicStudio> {
  return node?.type === CANVAS_NODE_TYPES.cinematicStudio;
}

export function isAudioNode(
  node: CanvasNode | null | undefined,
): node is Node<AudioNodeData, typeof CANVAS_NODE_TYPES.audio> {
  return node?.type === CANVAS_NODE_TYPES.audio;
}

export function isAudioGenNode(
  node: CanvasNode | null | undefined,
): node is Node<AudioGenNodeData, typeof CANVAS_NODE_TYPES.audioGen> {
  return node?.type === CANVAS_NODE_TYPES.audioGen;
}

export function isMusicGenNode(
  node: CanvasNode | null | undefined,
): node is Node<MusicGenNodeData, typeof CANVAS_NODE_TYPES.musicGen> {
  return node?.type === CANVAS_NODE_TYPES.musicGen;
}

/** 两个音频类生成节点(语音 / 音乐)共用同一套数据与交互, 需要一起判断时用它。 */
export function isAudioFamilyGenNode(
  node: CanvasNode | null | undefined,
): node is Node<AudioGenNodeData, typeof CANVAS_NODE_TYPES.audioGen | typeof CANVAS_NODE_TYPES.musicGen> {
  return isAudioGenNode(node) || isMusicGenNode(node);
}

export function isMotionControlNode(
  node: CanvasNode | null | undefined,
): node is Node<MotionControlNodeData, typeof CANVAS_NODE_TYPES.motionControl> {
  return node?.type === CANVAS_NODE_TYPES.motionControl;
}

export function isRunningHubWorkflowNode(
  node: CanvasNode | null | undefined,
): node is Node<RunningHubWorkflowNodeData, typeof CANVAS_NODE_TYPES.runningHubWorkflow> {
  return node?.type === CANVAS_NODE_TYPES.runningHubWorkflow;
}

export function isSeamlessMosaicNode(
  node: CanvasNode | null | undefined,
): node is Node<SeamlessMosaicNodeData, typeof CANVAS_NODE_TYPES.seamlessMosaic> {
  return node?.type === CANVAS_NODE_TYPES.seamlessMosaic;
}

export function nodeHasImage(node: CanvasNode | null | undefined): boolean {
  if (!node) {
    return false;
  }

  if (isUploadNode(node) || isImageEditNode(node) || isExportImageNode(node)) {
    return Boolean(node.data.imageUrl);
  }

  if (isStoryboardSplitNode(node)) {
    return node.data.frames.some((frame) => Boolean(frame.imageUrl));
  }

  if (isStoryboardGenNode(node)) {
    return Boolean(node.data.imageUrl);
  }

  if (isPanoramaNode(node)) {
    return Boolean(node.data.outputImageUrl || node.data.inputImageUrl);
  }

  if (isSeamlessMosaicNode(node)) {
    return Boolean(node.data.outputImageUrl);
  }

  return false;
}
