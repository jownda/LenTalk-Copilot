import {
  AUDIO_NODE_DEFAULT_HEIGHT,
  AUDIO_NODE_DEFAULT_WIDTH,
  AUTO_REQUEST_ASPECT_RATIO,
  CANVAS_NODE_TYPES,
  DEFAULT_ASPECT_RATIO,
  type AudioNodeData,
  type AudioGenNodeData,
  type MusicGenNodeData,
  type MotionControlNodeData,
  type RunningHubWorkflowNodeData,
  type CinematicStudioNodeData,
  type DirectorDeskNodeData,
  type ImageSize,
  type CanvasNodeData,
  type CanvasNodeType,
  type ExportImageNodeData,
  type GroupNodeData,
  type ImageEditNodeData,
  type VideoGenNodeData,
  type PanoramaNodeData,
  type PromptOptimizerNodeData,
  type StoryboardSplitNodeData,
  type StoryboardGenNodeData,
  type TextAnnotationNodeData,
  type UploadImageNodeData,
  type SeamlessMosaicNodeData,
} from "./canvasNodes";
import { DEFAULT_NODE_DISPLAY_NAME } from "./nodeDisplay";
import {
  getAudioModel,
  getDefaultAudioModelId,
  getDefaultImageModelId,
  getDefaultVideoModelId,
  getImageModel,
  getPreferredAudioModelId,
  getVideoModel,
  isMusicKindModel,
  isMusicNodeModel,
  listAudioModels,
  resolveAudioModelFamily,
} from "../models";
import { resolveVideoNodeDuration, resolveVideoNodeModelId, resolveVideoNodeParams } from "./videoNodeDefaults";
import { resolveImageNodeModelId, resolveImageNodeParams } from "./imageNodeDefaults";
import { useSettingsStore } from "@/stores/settingsStore";
import { createCinematicProjectId } from "@/features/cinematicStudio/app/projectId";

export type MenuIconKey =
  | "upload"
  | "sparkles"
  | "layout"
  | "text"
  | "orbit"
  | "box"
  | "music"
  | "video"
  | "mosaic"
  | "clapperboard"
  | "accessibility"
  | "workflow";

export interface CanvasNodeCapabilities {
  toolbar: boolean;
  promptInput: boolean;
}

export interface CanvasNodeConnectivity {
  sourceHandle: boolean;
  targetHandle: boolean;
  connectMenu: {
    fromSource: boolean;
    fromTarget: boolean;
  };
}

export interface CanvasNodeDefinition<TData extends CanvasNodeData = CanvasNodeData> {
  type: CanvasNodeType;
  menuLabelKey: string;
  menuIcon: MenuIconKey;
  visibleInMenu: boolean;
  capabilities: CanvasNodeCapabilities;
  connectivity: CanvasNodeConnectivity;
  createDefaultData: () => TData;
  /** 创建节点时的初始尺寸(可选, 未设置则由 React Flow 按内容测量) */
  defaultSize?: { width: number; height: number };
}

const uploadNodeDefinition: CanvasNodeDefinition<UploadImageNodeData> = {
  type: CANVAS_NODE_TYPES.upload,
  menuLabelKey: "node.menu.uploadImage",
  menuIcon: "upload",
  visibleInMenu: true,
  capabilities: {
    toolbar: true,
    promptInput: false,
  },
  connectivity: {
    sourceHandle: true,
    targetHandle: false,
    connectMenu: {
      fromSource: false,
      fromTarget: true,
    },
  },
  createDefaultData: () => ({
    displayName: DEFAULT_NODE_DISPLAY_NAME[CANVAS_NODE_TYPES.upload],
    imageUrl: null,
    previewImageUrl: null,
    aspectRatio: "1:1",
    isSizeManuallyAdjusted: false,
    sourceFileName: null,
  }),
};

const imageEditNodeDefinition: CanvasNodeDefinition<ImageEditNodeData> = {
  type: CANVAS_NODE_TYPES.imageEdit,
  menuLabelKey: "node.menu.aiImageGeneration",
  menuIcon: "sparkles",
  visibleInMenu: true,
  capabilities: {
    toolbar: true,
    promptInput: false,
  },
  connectivity: {
    sourceHandle: true,
    targetHandle: true,
    connectMenu: {
      fromSource: true,
      fromTarget: false,
    },
  },
  createDefaultData: () => {
    // 记住上次使用的模型与参数: 新建节点直接沿用, 不用每次重新选择。
    // 记忆值可能对当前模型/平台无效, 由 resolve* 统一回退。
    const settings = useSettingsStore.getState();
    const modelId = resolveImageNodeModelId(
      settings.lastImageModelId,
      (candidateId) => {
        // 除模型存在外, 还要求平台已配置密钥, 否则节点建出来就无法生成。
        const resolved = getImageModel(candidateId);
        return resolved.id === candidateId && Boolean((settings.apiKeys[resolved.providerId] ?? "").trim());
      },
      getDefaultImageModelId(),
    );
    const { size, aspectRatio } = resolveImageNodeParams(getImageModel(modelId), {
      size: settings.lastImageSize,
      aspectRatio: settings.lastImageAspectRatio,
    });
    return {
      displayName: DEFAULT_NODE_DISPLAY_NAME[CANVAS_NODE_TYPES.imageEdit],
      imageUrl: null,
      previewImageUrl: null,
      aspectRatio: DEFAULT_ASPECT_RATIO,
      isSizeManuallyAdjusted: false,
      requestAspectRatio: aspectRatio,
      imageCount: 1,
      prompt: "",
      model: modelId,
      customPrice: settings.customModelPrices[modelId] ?? null,
      size: size as ImageSize,
      extraParams: {},
      isGenerating: false,
      generationStartedAt: null,
      generationDurationMs: 60000,
    };
  },
};

const videoGenNodeDefinition: CanvasNodeDefinition<VideoGenNodeData> = {
  type: CANVAS_NODE_TYPES.videoGen,
  menuLabelKey: "node.menu.aiVideoGeneration",
  menuIcon: "video",
  visibleInMenu: true,
  capabilities: { toolbar: true, promptInput: false },
  connectivity: { sourceHandle: true, targetHandle: true, connectMenu: { fromSource: true, fromTarget: false } },
  createDefaultData: () => {
    // 记住上次使用的模型与参数: 新建节点直接沿用, 不用每次重新选择。
    // 记忆值可能对当前模型无效(换模型/删平台), 由 resolve* 统一回退。
    const settings = useSettingsStore.getState();
    const model = resolveVideoNodeModelId(
      settings.lastVideoModelId,
      (modelId) => Boolean(getVideoModel(modelId)),
      getDefaultVideoModelId(),
    );
    const { aspectRatio, resolution } = resolveVideoNodeParams(getVideoModel(model), {
      aspectRatio: settings.lastVideoAspectRatio,
      resolution: settings.lastVideoResolution,
    });
    return {
      displayName: DEFAULT_NODE_DISPLAY_NAME[CANVAS_NODE_TYPES.videoGen],
      prompt: "",
      model,
      customPrice: settings.customModelPrices[model] ?? null,
      duration:
        resolveVideoNodeDuration(getVideoModel(model), settings.lastVideoDuration) ?? settings.lastVideoDuration,
      aspectRatio,
      resolution,
      imageMode: "reference",
    };
  },
  defaultSize: { width: 420, height: 360 },
};

const exportImageNodeDefinition: CanvasNodeDefinition<ExportImageNodeData> = {
  type: CANVAS_NODE_TYPES.exportImage,
  menuLabelKey: "node.menu.uploadImage",
  menuIcon: "upload",
  visibleInMenu: false,
  capabilities: {
    toolbar: true,
    promptInput: false,
  },
  connectivity: {
    sourceHandle: true,
    targetHandle: true,
    connectMenu: {
      fromSource: false,
      fromTarget: false,
    },
  },
  createDefaultData: () => ({
    displayName: DEFAULT_NODE_DISPLAY_NAME[CANVAS_NODE_TYPES.exportImage],
    imageUrl: null,
    previewImageUrl: null,
    aspectRatio: DEFAULT_ASPECT_RATIO,
    isSizeManuallyAdjusted: false,
    resultKind: "generic",
  }),
};

const groupNodeDefinition: CanvasNodeDefinition<GroupNodeData> = {
  type: CANVAS_NODE_TYPES.group,
  menuLabelKey: "node.menu.storyboard",
  menuIcon: "layout",
  visibleInMenu: false,
  capabilities: {
    toolbar: false,
    promptInput: false,
  },
  connectivity: {
    sourceHandle: true,
    targetHandle: false,
    connectMenu: {
      fromSource: true,
      fromTarget: false,
    },
  },
  createDefaultData: () => ({
    displayName: DEFAULT_NODE_DISPLAY_NAME[CANVAS_NODE_TYPES.group],
    label: "组",
  }),
};

const audioNodeDefinition: CanvasNodeDefinition<AudioNodeData> = {
  type: CANVAS_NODE_TYPES.audio,
  menuLabelKey: "node.menu.audio",
  menuIcon: "music",
  // 本地上传统一入口会根据文件类型创建媒体节点;媒体节点本身仍可由素材库和生成流程创建。
  visibleInMenu: false,
  capabilities: {
    toolbar: true,
    promptInput: false,
  },
  connectivity: {
    sourceHandle: true,
    targetHandle: true,
    connectMenu: {
      fromSource: true,
      fromTarget: true,
    },
  },
  createDefaultData: () => ({
    displayName: DEFAULT_NODE_DISPLAY_NAME[CANVAS_NODE_TYPES.audio],
    sourcePath: null,
    previewImageUrl: null,
    aspectRatio: DEFAULT_ASPECT_RATIO,
    mediaType: "audio",
  }),
  // 媒体节点与图片结果节点保持同一紧凑尺寸, 避免本地视频占满画布。
  defaultSize: { width: AUDIO_NODE_DEFAULT_WIDTH, height: AUDIO_NODE_DEFAULT_HEIGHT },
};

const textAnnotationNodeDefinition: CanvasNodeDefinition<TextAnnotationNodeData> = {
  type: CANVAS_NODE_TYPES.textAnnotation,
  menuLabelKey: "node.menu.textAnnotation",
  menuIcon: "text",
  visibleInMenu: true,
  capabilities: {
    toolbar: true,
    promptInput: false,
  },
  connectivity: {
    sourceHandle: true,
    targetHandle: true,
    connectMenu: {
      fromSource: true,
      fromTarget: true,
    },
  },
  createDefaultData: () => ({
    displayName: DEFAULT_NODE_DISPLAY_NAME[CANVAS_NODE_TYPES.textAnnotation],
    content: "",
  }),
};

const storyboardSplitDefinition: CanvasNodeDefinition<StoryboardSplitNodeData> = {
  type: CANVAS_NODE_TYPES.storyboardSplit,
  menuLabelKey: "node.menu.storyboard",
  menuIcon: "layout",
  visibleInMenu: false,
  capabilities: {
    toolbar: false,
    promptInput: false,
  },
  connectivity: {
    sourceHandle: true,
    targetHandle: true,
    connectMenu: {
      fromSource: false,
      fromTarget: false,
    },
  },
  createDefaultData: () => ({
    displayName: DEFAULT_NODE_DISPLAY_NAME[CANVAS_NODE_TYPES.storyboardSplit],
    aspectRatio: DEFAULT_ASPECT_RATIO,
    frameAspectRatio: DEFAULT_ASPECT_RATIO,
    gridRows: 2,
    gridCols: 2,
    frames: [],
    exportOptions: {
      showFrameIndex: false,
      showFrameNote: false,
      notePlacement: "overlay",
      imageFit: "cover",
      frameIndexPrefix: "S",
      cellGap: 8,
      outerPadding: 0,
      fontSize: 4,
      backgroundColor: "#0f1115",
      textColor: "#f8fafc",
    },
  }),
};

const storyboardGenNodeDefinition: CanvasNodeDefinition<StoryboardGenNodeData> = {
  type: CANVAS_NODE_TYPES.storyboardGen,
  menuLabelKey: "node.menu.storyboardGen",
  menuIcon: "sparkles",
  visibleInMenu: false,
  capabilities: {
    toolbar: true,
    promptInput: false,
  },
  connectivity: {
    sourceHandle: true,
    targetHandle: true,
    connectMenu: {
      fromSource: true,
      fromTarget: false,
    },
  },
  createDefaultData: () => ({
    displayName: DEFAULT_NODE_DISPLAY_NAME[CANVAS_NODE_TYPES.storyboardGen],
    gridRows: 2,
    gridCols: 2,
    frames: [],
    ratioControlMode: "cell",
    model: getDefaultImageModelId(),
    size: "2K" as ImageSize,
    requestAspectRatio: AUTO_REQUEST_ASPECT_RATIO,
    extraParams: {},
    imageUrl: null,
    previewImageUrl: null,
    aspectRatio: DEFAULT_ASPECT_RATIO,
    isGenerating: false,
    generationStartedAt: null,
    generationDurationMs: 60000,
  }),
};

const panoramaNodeDefinition: CanvasNodeDefinition<PanoramaNodeData> = {
  type: CANVAS_NODE_TYPES.panorama,
  menuLabelKey: "node.menu.panorama",
  menuIcon: "orbit",
  visibleInMenu: false,
  capabilities: {
    toolbar: true,
    promptInput: false,
  },
  connectivity: {
    sourceHandle: true,
    targetHandle: true,
    connectMenu: {
      fromSource: true,
      fromTarget: false,
    },
  },
  createDefaultData: () => ({
    displayName: DEFAULT_NODE_DISPLAY_NAME[CANVAS_NODE_TYPES.panorama],
    imageUrl: null,
    previewImageUrl: null,
    aspectRatio: DEFAULT_ASPECT_RATIO,
    inputImageUrl: null,
    previewInputImageUrl: null,
    yaw: 0,
    pitch: 0,
    fov: 75,
    outputAspect: "16:9",
    outputImageUrl: null,
    outputPreviewImageUrl: null,
    isFraming: false,
  }),
};

const directorDeskNodeDefinition: CanvasNodeDefinition<DirectorDeskNodeData> = {
  type: CANVAS_NODE_TYPES.directorDesk,
  menuLabelKey: "node.menu.directorDesk",
  menuIcon: "box",
  visibleInMenu: true,
  capabilities: {
    toolbar: true,
    promptInput: false,
  },
  connectivity: {
    sourceHandle: true,
    targetHandle: true,
    connectMenu: {
      fromSource: true,
      fromTarget: false,
    },
  },
  createDefaultData: () => ({
    displayName: DEFAULT_NODE_DISPLAY_NAME[CANVAS_NODE_TYPES.directorDesk],
    lastCaptureUrl: null,
    lastCapturePreviewUrl: null,
    lastCaptureAspectRatio: DEFAULT_ASPECT_RATIO,
  }),
};

const cinematicStudioNodeDefinition: CanvasNodeDefinition<CinematicStudioNodeData> = {
  type: CANVAS_NODE_TYPES.cinematicStudio,
  menuLabelKey: "node.menu.cinematicStudio",
  menuIcon: "clapperboard",
  visibleInMenu: true,
  capabilities: {
    toolbar: true,
    promptInput: false,
  },
  connectivity: {
    sourceHandle: true,
    targetHandle: true,
    connectMenu: {
      fromSource: true,
      fromTarget: false,
    },
  },
  createDefaultData: () => ({
    displayName: DEFAULT_NODE_DISPLAY_NAME[CANVAS_NODE_TYPES.cinematicStudio],
    // 每个新建的工作室节点领取一份独立工程 id：打开时不会带上别的节点/上一次的内容。
    studioProjectId: createCinematicProjectId(),
    lastProjectTitle: null,
    lastProjectDescription: null,
    lastPromptPreview: null,
    quickStyle: "",
    quickSynopsis: "",
    quickChatProvider: "",
    quickChatModel: "",
    quickSyncInitialized: false,
    quickStudioSceneId: "",
    quickStaging: {},
    quickSceneAssetIds: [],
    quickCharacterAssetIds: [],
    quickPrompt: null,
    quickReferenceImages: [],
    // 空串 = 未设置，读取时回落默认格式；不在这里 import 格式表，避免画布层反向依赖工作室层
    quickPromptFormat: "",
  }),
  // 700 是当年「AI 图片提示词」面板展开时的高度；该面板已删，内容实测只到 ~450，
  // 留着会是一片 242px 的空卡底。取最小高度 520（与 NodeResizeHandle 的下限一致），
  // 只影响新建节点，已有节点保留自己的尺寸，仍可手动往下拉。
  defaultSize: { width: 430, height: 520 },
};

const promptOptimizerNodeDefinition: CanvasNodeDefinition<PromptOptimizerNodeData> = {
  type: CANVAS_NODE_TYPES.promptOptimizer,
  menuLabelKey: "node.menu.promptOptimizer",
  menuIcon: "sparkles",
  // 已合并到「提示词工作室」节点，保留注册仅用于兼容旧画布数据。
  visibleInMenu: false,
  capabilities: {
    toolbar: true,
    promptInput: true,
  },
  connectivity: {
    sourceHandle: true,
    targetHandle: true,
    connectMenu: {
      fromSource: true,
      fromTarget: true,
    },
  },
  createDefaultData: () => ({
    displayName: DEFAULT_NODE_DISPLAY_NAME[CANVAS_NODE_TYPES.promptOptimizer],
    purpose: "",
    taskType: "auto",
    targetModel: "",
    referencePalette: "",
    outputLang: "zh",
    optimizedPrompt: "",
    routeSummary: "",
    notes: [],
  }),
  defaultSize: { width: 400, height: 360 },
};

const seamlessMosaicNodeDefinition: CanvasNodeDefinition<SeamlessMosaicNodeData> = {
  type: CANVAS_NODE_TYPES.seamlessMosaic,
  menuLabelKey: "node.menu.seamlessMosaic",
  menuIcon: "mosaic",
  visibleInMenu: true,
  capabilities: {
    toolbar: true,
    promptInput: false,
  },
  connectivity: {
    sourceHandle: true,
    targetHandle: true,
    connectMenu: {
      fromSource: true,
      fromTarget: true,
    },
  },
  createDefaultData: () => ({
    displayName: DEFAULT_NODE_DISPLAY_NAME[CANVAS_NODE_TYPES.seamlessMosaic],
    imageUrl: null,
    previewImageUrl: null,
    aspectRatio: DEFAULT_ASPECT_RATIO,
    isSizeManuallyAdjusted: false,
    layers: [],
    template: "grid",
    canvasWidth: 1920,
    canvasHeight: 1080,
    gridCols: 3,
    gridRows: 2,
    gap: 8,
    backgroundColor: "#0f1115",
    importedSourceKeys: [],
    outputImageUrl: null,
    outputPreviewImageUrl: null,
  }),
  defaultSize: { width: 260, height: 200 },
};

/**
 * Suno 的默认档位(照抄 param_schema 的 default): operation=generate、version=chirp-v6、
 * mode=song、vocal_gender=auto。
 *
 * 两个节点共用一份: 「AI 音乐」节点建出来就是能直接写主题点生成的状态, 而「AI 音频」
 * 节点保留这几个字段只是为了旧工程回读时不丢数据(它已经不接收 Suno 模型了)。
 */
function createSunoMusicDefaults(): Pick<
  AudioGenNodeData,
  | "sunoOperation"
  | "sunoVersion"
  | "sunoMode"
  | "sunoVocalGender"
  | "sunoStyle"
  | "sunoTitle"
  | "sunoNegativeTags"
  | "sunoClipId"
  | "sunoContinueClipId"
  | "sunoContinueAt"
  | "sunoCoverClipId"
  | "sunoCoverAudioUrl"
  | "sunoSampleRate"
  | "sunoBitrate"
  | "sunoDurationSeconds"
  | "sunoPersonaId"
  | "sunoStablePriority"
  | "sunoStartS"
  | "sunoEndS"
  | "sunoInfillLyrics"
  | "sunoSecondClipId"
> {
  return {
    sunoOperation: "generate",
    sunoVersion: "chirp-v6",
    sunoMode: "song",
    sunoVocalGender: "auto",
    sunoStyle: "",
    sunoTitle: "",
    sunoNegativeTags: "",
    sunoClipId: "",
    sunoContinueClipId: "",
    sunoContinueAt: "",
    sunoCoverClipId: "",
    sunoCoverAudioUrl: "",
    // 输出规格取 param_schema 里的推荐档: 48000 Hz(高品质) + 256 kbps(平台默认)。
    // 平台对这两项的态度是「不支持的渠道忽略」，所以默认即最清晰。
    sunoSampleRate: "48000",
    sunoBitrate: "256000",
    // 自动 = 不指定时长，交给模型。
    sunoDurationSeconds: null,
    sunoPersonaId: "",
    sunoStablePriority: true,
    sunoStartS: "",
    sunoEndS: "",
    sunoInfillLyrics: "",
    sunoSecondClipId: "",
  };
}

const audioGenNodeDefinition: CanvasNodeDefinition<AudioGenNodeData> = {
  type: CANVAS_NODE_TYPES.audioGen,
  menuLabelKey: "node.menu.aiAudioGeneration",
  menuIcon: "music",
  visibleInMenu: true,
  capabilities: { toolbar: true, promptInput: false },
  connectivity: { sourceHandle: true, targetHandle: true, connectMenu: { fromSource: true, fromTarget: false } },
  createDefaultData: () => {
    // 首页默认模型 = 即梦 Seed Audio（1.5 优先，没有就 1.0，都没有才退回第一个非音乐模型）。
    // **必须排掉音乐那一批**: 它们已经整批搬到「AI 音乐」节点, 留在这里会建出一个
    // 只有 TTS 面板、模型却对不上的节点。
    const modelId = getPreferredAudioModelId() || getDefaultAudioModelId();
    const model = modelId ? getAudioModel(modelId) : undefined;
    return {
      displayName: DEFAULT_NODE_DISPLAY_NAME[CANVAS_NODE_TYPES.audioGen],
      prompt: "",
      model: modelId,
      audioKind: model?.audioKind ?? "speech",
      creativeMode: model?.audioKind === "music" ? "music" : "speech",
      // 家族决定节点主体渲染哪套 UI(海螺三卡片 / indexTTS / 通用 TTS / 音乐),
      // 建节点时就定好, 免得第一帧先用错布局再跳一下。
      audioFamily: resolveAudioModelFamily(modelId),
      // 音色优先带出「这个模型上次用过的」(全局记忆), 从没选过才退回模型默认值 ——
      // 新建节点不必每次重挑音色。
      voice: (modelId ? useSettingsStore.getState().lastVoiceByModel[modelId] : undefined) ?? model?.defaultVoice,
      format: model?.defaultFormat ?? "mp3",
      durationSeconds: 5,
      musicLengthMs: model?.defaultMusicLengthMs ?? 30000,
      lyrics: "",
      ...createSunoMusicDefaults(),
    };
  },
  // 默认尺寸对齐「AI 图片」节点(520×320): 音频节点原先的 620 是按海螺三卡片量的,
  // 而三卡片只是其中一页 —— 即梦 / Seed Audio 这类只有一排参数条的模型会空掉半张卡片。
  // 两节点同尺寸后画布上层次一致；需要更高时用户自己往下拖（面板内部本来就能滚）。
  defaultSize: { width: 520, height: 320 },
};

/**
 * AI 音乐节点 —— 从「AI 音频」里拆出来的 Suno 音乐台。
 *
 * 为什么单独立一个节点: Suno 的 8 种 operation 与 12 个 param_schema 字段, 和
 * 「选个音色念一段话」在交互上没有一处相通。此前挤在同一个节点的家族分页里,
 * 换家族等于换了一整个工作区, 用户很难意识到它们其实是两条流水线。
 *
 * 收的是**所有音乐模型**(`audioKind === "music"`, 见 `isMusicKindModel`), 不限于 Suno:
 * 字子动画 `music-2.6` 这类「歌词 + 时长」的通用音乐模型也在这里 —— 它们同样是
 * 「写主题 → 出成曲」, 只是表单比 Suno 少得多, 由 `AudioGenNode` 按协议分派。
 */
const musicGenNodeDefinition: CanvasNodeDefinition<MusicGenNodeData> = {
  type: CANVAS_NODE_TYPES.musicGen,
  menuLabelKey: "node.menu.aiMusicGeneration",
  menuIcon: "music",
  visibleInMenu: true,
  capabilities: { toolbar: true, promptInput: false },
  connectivity: { sourceHandle: true, targetHandle: true, connectMenu: { fromSource: true, fromTarget: false } },
  createDefaultData: () => {
    // 默认优先 Suno(这个节点的主力), 退而求其次选其它音乐模型; 都没有时留空,
    // 面板会提示「未配置音乐模型」。
    const musicModels = listAudioModels().filter((model) => isMusicKindModel(model));
    const modelId = (musicModels.find((model) => isMusicNodeModel(model)) ?? musicModels[0])?.id ?? "";
    const model = modelId ? getAudioModel(modelId) : undefined;
    return {
      displayName: DEFAULT_NODE_DISPLAY_NAME[CANVAS_NODE_TYPES.musicGen],
      prompt: "",
      model: modelId,
      // 音乐节点只有 music 一种产物 —— audioKind 直接定死, 不跟着模型猜。
      audioKind: "music" as const,
      creativeMode: "music" as const,
      audioFamily: modelId ? resolveAudioModelFamily(modelId) : "suno",
      format: model?.defaultFormat ?? "mp3",
      musicLengthMs: model?.defaultMusicLengthMs ?? 30000,
      lyrics: "",
      ...createSunoMusicDefaults(),
    };
  },
  // 比 AI 音频更宽更高: 音乐台是「歌词 + 标题/排除风格 + 风格描述 + 一整条参数栏」,
  // 520 宽会把底部那排胶囊挤成三行。640×760 刚好让参数栏折成两行、歌词框保持可见。
  defaultSize: { width: 640, height: 760 },
};

const motionControlNodeDefinition: CanvasNodeDefinition<MotionControlNodeData> = {
  type: CANVAS_NODE_TYPES.motionControl,
  menuLabelKey: "node.menu.motionControl",
  menuIcon: "accessibility",
  visibleInMenu: false,
  capabilities: { toolbar: true, promptInput: false },
  connectivity: { sourceHandle: true, targetHandle: true, connectMenu: { fromSource: true, fromTarget: false } },
  createDefaultData: () => ({
    displayName: DEFAULT_NODE_DISPLAY_NAME[CANVAS_NODE_TYPES.motionControl],
    mode: "motion-control",
    lipSyncInput: "image",
    model: "",
    prompt: "",
    resolution: "720p",
    characterOrientation: "image",
    keepOriginalAudio: true,
    imageSource: null,
    imagePreviewUrl: null,
    motionVideoSource: null,
    motionVideoPreviewUrl: null,
    inputVideoSource: null,
    inputVideoPreviewUrl: null,
    audioSource: null,
    audioPreviewUrl: null,
    faceSessionId: "",
    faceId: "",
    // 角色替换（RunningHub 应用「更换视频人物MinimaxH3」）的默认档：
    // 画幅取横屏、像素取 0.8（≈1216x672）、步数取作者调好的 8、时长取 5 秒。
    swapAspectRatio: "16:9",
    swapMegapixels: 0.8,
    swapSteps: 8,
    swapDuration: 5,
    swapProviderId: "",
    isGenerating: false,
    generationError: null,
    outputVideoUrl: null,
  }),
  defaultSize: { width: 420, height: 560 },
};

/**
 * RunningHub 工作流节点。
 *
 * 「AI 应用」节点：默认看图库（按分类排的应用卡片），点一张卡进应用详情
 * （按该应用真实输入项渲染的表单 + 底部运行栏）。两个视图共用同一个节点尺寸。
 */
const runningHubWorkflowNodeDefinition: CanvasNodeDefinition<RunningHubWorkflowNodeData> = {
  type: CANVAS_NODE_TYPES.runningHubWorkflow,
  menuLabelKey: "node.menu.aiApps",
  // 用网格图标：这个节点已经不是「一条工作流」，而是一排应用卡片。
  menuIcon: "layout",
  visibleInMenu: true,
  // promptInput 关掉：应用自己有「描述词」输入框，节点顶部的通用提示词框在这里
  // 没有意义（会让人以为能直接写进模型）。
  capabilities: { toolbar: true, promptInput: false },
  connectivity: { sourceHandle: true, targetHandle: true, connectMenu: { fromSource: true, fromTarget: false } },
  createDefaultData: () => ({
    displayName: DEFAULT_NODE_DISPLAY_NAME[CANVAS_NODE_TYPES.runningHubWorkflow],
    providerId: "",
    workflowId: "",
    workflowJson: "",
    workflowValues: {},
    workflowOutputKind: undefined,
    rhAppId: "",
    rhAppInputs: {},
    rhCardSize: 140,
    isGenerating: false,
    generationError: null,
    outputUrl: null,
  }),
  // 图库是 **四列竖版封面**（3:4，和平台应用海报同比例）：780 宽每列约 177，
  // 封面高 236。760 高刚好完整放下两行 —— 一行被裁一半会让人以为图库坏了。
  defaultSize: { width: 780, height: 760 },
};

/**
 * 节点定义表 —— **插入顺序就是双击菜单里的排列顺序**(`getMenuNodeDefinitions`
 * 直接按它过滤)。改顺序时只挪这里的行, 不要另建一份排序表。
 *
 * 当前顺序里有一处是刻意排的: 「提示词工作室 → AI 应用 → AI 音频 → AI 音乐」连成
 * 一排 —— 写提示词、找应用、配音、配乐是画布上最常连着做的四步。
 * (AI 应用 2026-12 从「动作控制」后面挪到这里, 按用户要求放到提示词工作室正下方;
 *  `AI 音频 → AI 音乐` 仍保持相邻, `musicNode.test.ts` 钉着。)
 */
export const canvasNodeDefinitions: Record<CanvasNodeType, CanvasNodeDefinition> = {
  [CANVAS_NODE_TYPES.upload]: uploadNodeDefinition,
  [CANVAS_NODE_TYPES.imageEdit]: imageEditNodeDefinition,
  [CANVAS_NODE_TYPES.videoGen]: videoGenNodeDefinition,
  [CANVAS_NODE_TYPES.exportImage]: exportImageNodeDefinition,
  [CANVAS_NODE_TYPES.textAnnotation]: textAnnotationNodeDefinition,
  [CANVAS_NODE_TYPES.group]: groupNodeDefinition,
  [CANVAS_NODE_TYPES.storyboardSplit]: storyboardSplitDefinition,
  [CANVAS_NODE_TYPES.cinematicStudio]: cinematicStudioNodeDefinition,
  [CANVAS_NODE_TYPES.runningHubWorkflow]: runningHubWorkflowNodeDefinition,
  [CANVAS_NODE_TYPES.audioGen]: audioGenNodeDefinition,
  [CANVAS_NODE_TYPES.musicGen]: musicGenNodeDefinition,
  [CANVAS_NODE_TYPES.storyboardGen]: storyboardGenNodeDefinition,
  [CANVAS_NODE_TYPES.panorama]: panoramaNodeDefinition,
  [CANVAS_NODE_TYPES.directorDesk]: directorDeskNodeDefinition,
  [CANVAS_NODE_TYPES.audio]: audioNodeDefinition,
  [CANVAS_NODE_TYPES.motionControl]: motionControlNodeDefinition,
  [CANVAS_NODE_TYPES.promptOptimizer]: promptOptimizerNodeDefinition,
  [CANVAS_NODE_TYPES.seamlessMosaic]: seamlessMosaicNodeDefinition,
  [CANVAS_NODE_TYPES.hypitStudio]: {
    type: CANVAS_NODE_TYPES.hypitStudio,
    // 按用户要求隐藏入口（功能代码保留，已有工程里的旧节点仍可正常显示）。
    menuLabelKey: 'hypit.title', menuIcon: 'clapperboard', visibleInMenu: false,
    capabilities: { toolbar: true, promptInput: false },
    connectivity: { sourceHandle: true, targetHandle: true, connectMenu: { fromSource: true, fromTarget: false } },
    createDefaultData: () => ({ projectPath: '', outputName: 'final.video' }),
    defaultSize: { width: 640, height: 780 },
  },
};

export function getNodeDefinition(type: CanvasNodeType): CanvasNodeDefinition {
  return canvasNodeDefinitions[type];
}

export function getMenuNodeDefinitions(): CanvasNodeDefinition[] {
  return Object.values(canvasNodeDefinitions).filter((definition) => definition.visibleInMenu);
}

export function nodeHasSourceHandle(type: CanvasNodeType): boolean {
  return canvasNodeDefinitions[type].connectivity.sourceHandle;
}

export function nodeHasTargetHandle(type: CanvasNodeType): boolean {
  return canvasNodeDefinitions[type].connectivity.targetHandle;
}

export function getConnectMenuNodeTypes(handleType: "source" | "target"): CanvasNodeType[] {
  const fromSource = handleType === "source";
  return Object.values(canvasNodeDefinitions)
    .filter((definition) =>
      fromSource ? definition.connectivity.connectMenu.fromSource : definition.connectivity.connectMenu.fromTarget,
    )
    .filter((definition) => (fromSource ? definition.connectivity.targetHandle : definition.connectivity.sourceHandle))
    .map((definition) => definition.type);
}
