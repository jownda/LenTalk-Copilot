import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { NodeToolbar as ReactFlowNodeToolbar } from "@xyflow/react";
import {
  Camera,
  Copy,
  Images,
  Download,
  FileText,
  Library,
  Maximize2,
  PenLine,
  RefreshCw,
  RotateCw,
  ScanSearch,
  Search,
  Scissors,
  SlidersHorizontal,
  Sparkles,
  Trash2,
  Unlink2,
  LayoutTemplate,
  LoaderCircle,
  AudioLines,
} from "lucide-react";
import { useTranslation } from "react-i18next";

import {
  CANVAS_NODE_TYPES,
  DEFAULT_ASPECT_RATIO,
  EXPORT_RESULT_NODE_DEFAULT_WIDTH,
  EXPORT_RESULT_NODE_LAYOUT_HEIGHT,
  NODE_TOOL_TYPES,
  isExportImageNode,
  isGroupNode,
  isImageEditNode,
  isAudioFamilyGenNode,
  isAudioNode,
  isStoryboardGenNode,
  isStoryboardSplitNode,
  isTextAnnotationNode,
  isUploadNode,
  type AudioGenNodeData,
  type CanvasNode,
  type NodeToolType,
} from "@/features/canvas/domain/canvasNodes";
import { pickAudioReverseSection } from "@/features/canvas/domain/audioReversePrompt";
import { canvasAiGateway, canvasEventBus, graphImageResolver } from "@/features/canvas/application/canvasServices";
import { getNodeToolPlugins } from "@/features/canvas/tools";
import { openMosaicEditorForNode } from "@/features/canvas/application/openMosaicEditor";
import type { ToolIconKey } from "@/features/canvas/tools";
import { UiChipButton, UiPanel, UiModal, UiButton } from "@/components/ui";
import { useSettingsStore } from "@/stores/settingsStore";
import { resolveRunningHubUpscaleCredentials, resolveZhiniaoUpscaleCredentials } from "@/commands/ai";
import { useCanvasStore } from "@/stores/canvasStore";
import { sanitizeStoryboardText } from "@/features/canvas/application/storyboardText";
import {
  buildGenerationErrorReport,
  CURRENT_RUNTIME_SESSION_ID,
} from "@/features/canvas/application/generationErrorReport";
import { showErrorDialog } from "@/features/canvas/application/errorDialog";
import { saveMediaSourceWithDialog } from "@/features/canvas/application/mediaDownload";
import {
  reversePromptFromImages,
  VisionImageUnreadableError,
  VisionModelMissingError,
} from "@/features/canvas/application/visionPromptReverse";
import {
  AudioReverseModelMissingError,
  AudioReverseTooLargeError,
  AudioReverseUnreadableError,
  MAX_AUDIO_INLINE_BYTES,
  reversePromptFromAudio,
} from "@/features/canvas/application/audioPromptReverse";
import { importVideoUrlToAsset } from "@/features/library/importAssets";
import {
  buildTemplateFromCanvas,
  createTemplateFromCanvas,
  validateTemplateChain,
} from "@/features/templates/createTemplate";
import { UiInput, UiTextArea } from "@/components/ui/primitives";
import { PajubenQuickExtractDialog } from "@/features/pajuben/PajubenQuickExtractDialog";
import { hasPajubenScript, usePajubenQuickRuns } from "@/features/pajuben/pajubenQuickRuns";
import { VideoEditDialog } from "./VideoEditDialog";
import { useAssetLibraryStore } from "@/features/library/assetStore";
import {
  JIMENG_CLI_IMAGE_UPSCALE_MODEL_ID,
  listImageUpscaleModels,
  resolveImageModelResolutions,
  type ImageModelDefinition,
} from "@/features/canvas/models";
import {
  NODE_TOOLBAR_ALIGN,
  NODE_TOOLBAR_CLASS,
  NODE_TOOLBAR_OFFSET,
  NODE_TOOLBAR_POSITION,
} from "./nodeToolbarConfig";

interface NodeActionToolbarProps {
  node: CanvasNode;
}

const REFERENCE_ENCODINGS = ["data_url", "raw_base64", "url"] as const;
const ZHINIAO_VIDEO_UPSCALE_MODEL_ID = "custom:zhiniao/aliyun-video-superres";
const RUNNINGHUB_TOPAZ_VIDEO_UPSCALE_MODEL_ID = "custom:runninghub-国内版/topaz-video-upscale-v1";

type VideoUpscaleProvider = "zhiniao" | "runninghub-topaz";

function getTopazTargetDimensions(aspectRatio: unknown): { width: string; height: string } {
  switch (typeof aspectRatio === "string" ? aspectRatio.trim() : "") {
    case "9:16":
      return { width: "1080", height: "1920" };
    case "1:1":
      return { width: "1080", height: "1080" };
    case "4:3":
      return { width: "1440", height: "1080" };
    case "3:4":
      return { width: "1080", height: "1440" };
    default:
      return { width: "1920", height: "1080" };
  }
}

/**
 * Topaz 超分输出尺寸预设。
 * 横屏按 16:9、竖屏按 9:16, 三档取标准分辨率, 一键回填上方宽高输入框。
 */
const TOPAZ_SIZE_PRESETS: ReadonlyArray<{
  key: "landscape" | "portrait";
  label: string;
  tiers: ReadonlyArray<{ label: string; width: number; height: number }>;
}> = [
  {
    key: "landscape",
    label: "横屏",
    tiers: [
      { label: "1080p", width: 1920, height: 1080 },
      { label: "2K", width: 2560, height: 1440 },
      { label: "4K", width: 3840, height: 2160 },
    ],
  },
  {
    key: "portrait",
    label: "竖屏",
    tiers: [
      { label: "1080p", width: 1080, height: 1920 },
      { label: "2K", width: 1440, height: 2560 },
      { label: "4K", width: 2160, height: 3840 },
    ],
  },
];

function isReferenceEncodingError(message: string): boolean {
  return /(invalid\s+base64|base64\s+(?:format|decode)|invalid\s+(?:image|media)\s+format|failed\s+to\s+parse\s+request\s+body|unsupported\s+(?:image|reference)\s+(?:field|format)|(?:编码|格式).*(?:不匹配|错误|base64|参考图)|(?:base64|参考图).*(?:编码|格式))/i.test(
    message,
  );
}

function prepareEncodingRetry(node: CanvasNode, errorMessage: string): Record<string, unknown> | undefined {
  if (!isReferenceEncodingError(errorMessage)) return undefined;
  const data = node.data as Record<string, unknown>;
  const request = data.generationRequest;
  if (!request || typeof request !== "object") return undefined;
  const requestRecord = request as Record<string, unknown>;
  const extras =
    requestRecord.extraParams && typeof requestRecord.extraParams === "object"
      ? { ...(requestRecord.extraParams as Record<string, unknown>) }
      : {};
  const isVideo = requestRecord.kind === "video";
  const key = isVideo ? "video_reference_encoding" : "reference_image_encoding";
  const fieldKey = isVideo ? undefined : "reference_image_field";
  const configured = typeof extras[key] === "string" ? String(extras[key]).toLowerCase() : "auto";
  const field = fieldKey && extras[fieldKey] === "input_image" ? "input_image" : "image";
  const current =
    configured === "raw_base64" || configured === "data_url" || configured === "url"
      ? configured
      : field === "input_image"
        ? "raw_base64"
        : "data_url";
  const currentIndex = REFERENCE_ENCODINGS.indexOf(current as (typeof REFERENCE_ENCODINGS)[number]);
  const retryCount = typeof data.generationEncodingRetryCount === "number" ? data.generationEncodingRetryCount : 0;
  if (retryCount >= REFERENCE_ENCODINGS.length - 1 || currentIndex < 0) return undefined;
  extras[key] = REFERENCE_ENCODINGS[currentIndex + 1];
  return {
    generationRequest: { ...requestRecord, extraParams: extras },
    generationEncodingRetryCount: retryCount + 1,
  };
}

/** 旧视频任务未保存诊断上下文时，从持久化请求快照还原一份可读报告。 */
function resolveGenerationErrorContext(node: CanvasNode): unknown {
  const data = node.data as Record<string, unknown>;
  if (data.generationDebugContext && typeof data.generationDebugContext === "object") {
    return data.generationDebugContext;
  }
  const request = data.generationRequest;
  if (!request || typeof request !== "object") return undefined;
  const requestData = request as Record<string, unknown>;
  const kind = requestData.kind;
  if (kind !== "video" && kind !== "image") return undefined;
  const references = Array.isArray(requestData.referenceImages)
    ? requestData.referenceImages.filter(
        (value): value is string => typeof value === "string" && value.trim().length > 0,
      )
    : [];
  const audioReferences = Array.isArray(requestData.referenceAudio)
    ? requestData.referenceAudio.filter(
        (value): value is string => typeof value === "string" && value.trim().length > 0,
      )
    : [];
  const extraParams =
    requestData.extraParams && typeof requestData.extraParams === "object"
      ? (requestData.extraParams as Record<string, unknown>)
      : {};
  return {
    sourceType: kind === "video" ? "videoGen" : "unknown",
    providerId: typeof data.generationProviderId === "string" ? data.generationProviderId : undefined,
    requestModel: typeof requestData.model === "string" ? requestData.model : undefined,
    requestAspectRatio: typeof requestData.aspectRatio === "string" ? requestData.aspectRatio : undefined,
    prompt: typeof requestData.prompt === "string" ? requestData.prompt : undefined,
    extraParams: {
      ...extraParams,
      ...(typeof requestData.videoResolution === "string" ? { video_resolution: requestData.videoResolution } : {}),
      ...(typeof requestData.imageMode === "string" ? { image_mode: requestData.imageMode } : {}),
    },
    referenceImageCount: references.length,
    referenceAudioCount: audioReferences.length,
  };
}

const toolIconMap: Record<ToolIconKey, typeof Images> = {
  // 「裁剪」入口已并进「图片编辑」：点它直接开全屏编辑界面，不再是裁剪对话框。
  crop: Images,
  annotate: PenLine,
  split: Scissors,
  rotate: RotateCw,
  adjust: SlidersHorizontal,
};

const TOOLBAR_BUTTON_RADIUS_CLASS = "rounded-full";
const TOOLBAR_NEUTRAL_BUTTON_CLASS =
  "border-[rgba(255,255,255,0.18)] bg-bg-dark/70 text-text-dark hover:border-[rgba(255,255,255,0.32)] hover:bg-bg-dark";

export const NodeActionToolbar = memo(({ node }: NodeActionToolbarProps) => {
  const { t, i18n } = useTranslation();
  const isImageEdit = isImageEditNode(node);
  // AI 生成视频与本地上传视频最终都落在同一个媒体节点，统一开放视频工具栏。
  const isVideoMediaNode = isAudioNode(node) && node.data.mediaType === "video";
  // 同一个节点类型也承载纯音频（上传的 mp3 / 音频模型生成的结果），
  // 「反推提示词」只对这类开放 —— 视频反推要先抽音轨，不在本次范围。
  const isAudioMediaNode = isAudioNode(node) && node.data.mediaType !== "video";
  const isStoryboardGen = isStoryboardGenNode(node);
  const isStoryboardSplit = isStoryboardSplitNode(node);
  const isTextAnnotation = isTextAnnotationNode(node);
  const canCopyStoryboardText = isStoryboardGen || isStoryboardSplit;
  const tools = useMemo(() => getNodeToolPlugins(node), [node]);
  const deleteNode = useCanvasStore((state) => state.deleteNode);
  const updateNodeData = useCanvasStore((state) => state.updateNodeData);
  const openTextEditDialog = useCanvasStore((state) => state.openTextEditDialog);
  /**
   * 模板链路（保存为模板的可用性校验）只跟**连线关系**有关，跟节点坐标无关。
   * 以前这里订阅整张 nodes/edges，拖一下节点就每帧重算一次链路回溯。
   * 改成只订阅「输入图变化」的 revision，真要用时再 getState() 现取。
   */
  const canvasInputRevision = useCanvasStore((state) => state.inputGraphRevision);
  const ungroupNode = useCanvasStore((state) => state.ungroupNode);
  const addNode = useCanvasStore((state) => state.addNode);
  const addEdge = useCanvasStore((state) => state.addEdge);
  const findNodePosition = useCanvasStore((state) => state.findNodePosition);
  const apiKeys = useSettingsStore((state) => state.apiKeys);
  const canReupload = isUploadNode(node) && Boolean(node.data.imageUrl);
  const canReuploadMedia = isAudioNode(node) && Boolean(node.data.sourcePath);
  const libraries = useAssetLibraryStore((state) => state.libraries);
  const categories = useAssetLibraryStore((state) => state.categories);
  const activeLibraryId = useAssetLibraryStore((state) => state.activeLibraryId);
  const addAssets = useAssetLibraryStore((state) => state.addAssets);
  const ignoreAtTagWhenCopyingAndGenerating = useSettingsStore((state) => state.ignoreAtTagWhenCopyingAndGenerating);
  const [isLibraryDialogOpen, setIsLibraryDialogOpen] = useState(false);
  const [isUpscaleDialogOpen, setIsUpscaleDialogOpen] = useState(false);
  const [isImageUpscaleDialogOpen, setIsImageUpscaleDialogOpen] = useState(false);
  const [videoUpscaleProvider, setVideoUpscaleProvider] = useState<VideoUpscaleProvider>("zhiniao");
  const [videoUpscaleTier, setVideoUpscaleTier] = useState<string>("1080p");
  const [topazWidth, setTopazWidth] = useState("1920");
  const [topazHeight, setTopazHeight] = useState("1080");
  const [isUpscalingVideo, setIsUpscalingVideo] = useState(false);
  const [imageUpscaleModelId, setImageUpscaleModelId] = useState<string>(JIMENG_CLI_IMAGE_UPSCALE_MODEL_ID);
  const [imageUpscaleResolution, setImageUpscaleResolution] = useState<string>("");
  // 「更换模型」列表默认收起: 弹窗只显示当前高清模型, 避免一屏模型铺开。
  const [isUpscaleModelPickerOpen, setIsUpscaleModelPickerOpen] = useState(false);
  const [isUpscalingImage, setIsUpscalingImage] = useState(false);
  const [isSavingToLibrary, setIsSavingToLibrary] = useState(false);
  // 「反推提示词」：拿本节点的图问视觉模型，结果落成右侧文本节点。
  const [isReversingPrompt, setIsReversingPrompt] = useState(false);
  // 音频版：把 mp3 交给能听音频的对话模型，反推风格 / 歌词 / 台词。
  const [isReversingAudioPrompt, setIsReversingAudioPrompt] = useState(false);
  const [isCopyTextSuccess, setIsCopyTextSuccess] = useState(false);
  // 「扒视频」：从视频节点直接跑一次最精简的扒剧本，结果落成右侧文本节点
  const [isScriptDialogOpen, setIsScriptDialogOpen] = useState(false);
  // 扒取跑在模块级登记表里（关卡片不中断），所以按钮本身要能反映「后台正在跑」，
  // 否则用户关了窗口就以为任务没了。只订阅百分比与状态，避免被日志行刷屏。
  const quickRunStatus = usePajubenQuickRuns((state) => state.runs[node.id]?.status ?? null);
  const quickRunPercent = usePajubenQuickRuns((state) => state.runs[node.id]?.percent ?? 0);
  const quickRunActive = quickRunStatus === "preparing" || quickRunStatus === "running";
  // 已经扒过 → 按钮换成「重新生成」：同一个视频再点「扒视频」会命中引擎的
  // 断点续跑中间文件，看起来像「跑了一遍还是上次的稿子」，所以状态必须显式区分。
  const scriptExtracted = hasPajubenScript(node.data);
  // 「视频编辑」：剪辑 + 音轨处理，导出成新的视频节点（保留原片）
  const [isVideoEditDialogOpen, setIsVideoEditDialogOpen] = useState(false);
  const [isCopyErrorSuccess, setIsCopyErrorSuccess] = useState(false);
  const [isTemplateDialogOpen, setIsTemplateDialogOpen] = useState(false);
  const [templateName, setTemplateName] = useState("");
  const [templateDescription, setTemplateDescription] = useState("");
  const [isSavingTemplate, setIsSavingTemplate] = useState(false);
  const [templateNotice, setTemplateNotice] = useState<string | null>(null);
  const copyTextFeedbackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const copyErrorFeedbackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const imageSource = useMemo(() => {
    if (isUploadNode(node) || isImageEditNode(node) || isExportImageNode(node)) {
      return node.data.imageUrl || node.data.previewImageUrl || null;
    }
    return null;
  }, [node]);
  const videoSource = isVideoMediaNode ? ((node.data as { sourcePath?: string | null }).sourcePath ?? null) : null;
  const audioSource = isAudioMediaNode ? ((node.data as { sourcePath?: string | null }).sourcePath ?? null) : null;
  /**
   * AI 音频节点自身是**生成器**，不存音频结果（结果落在新开的媒体节点）。
   * 但用户常在它前面接一段参考曲 —— 上游第一段音频就是最合适的反推对象。
   *
   * 依赖 `canvasInputRevision` 而不是 `nodes/edges`：连线一变 revision 就变，
   * 而拖动节点不会，避免工具栏跟着每帧重算。
   */
  const audioGenUpstreamSources = useMemo(() => {
    if (!isAudioFamilyGenNode(node)) return [] as string[];
    const { nodes, edges } = useCanvasStore.getState();
    try {
      return graphImageResolver.collectInputAudio(node.id, nodes, edges);
    } catch {
      return [] as string[];
    }
    // 只依赖 revision 与 id：`node` 对象在拖动时每帧都换，绑上去会让这条图遍历每帧重跑。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [canvasInputRevision, node.id, node.type]);
  useEffect(() => {
    if (!isUpscaleDialogOpen || videoUpscaleProvider !== "runninghub-topaz") return;
    const dimensions = getTopazTargetDimensions(node.data.aspectRatio);
    setTopazWidth(dimensions.width);
    setTopazHeight(dimensions.height);
  }, [isUpscaleDialogOpen, node.data.aspectRatio, videoUpscaleProvider]);
  const canSaveVideoTemplate =
    isVideoMediaNode &&
    Boolean(videoSource) &&
    Boolean(
      (node.data as { generationModel?: string | null }).generationModel ||
      (node.data as { generationResultProtected?: boolean }).generationResultProtected,
    );
  const templateDraft = useMemo(() => {
    if (!canSaveVideoTemplate || !videoSource) return null;
    try {
      const { nodes, edges } = useCanvasStore.getState();
      // 依赖里只留 node.id 与 revision：拖动该节点会让 node 对象每帧变化，
      // 但链路本身没变，不该跟着重算。
      const currentNode = nodes.find((item) => item.id === node.id) ?? node;
      return validateTemplateChain(buildTemplateFromCanvas(currentNode, nodes, edges));
    } catch {
      return { valid: false, missing: ["生成链路"] };
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [canSaveVideoTemplate, canvasInputRevision, node.id, videoSource]);
  const downloadSource = imageSource || videoSource;
  const canHandleMedia = Boolean(downloadSource);
  // 「图片高清」只对带图的图片类节点开放(AI 图片节点自己那排按钮走的是另一套渲染)。
  const canUpscaleImage = !isImageEdit && Boolean(imageSource) && !videoSource;
  // 「反推提示词」和「图片高清」同一批节点：只要盒子里的是一张静态图就能反推。
  const canReversePromptImage = !isImageEdit && Boolean(imageSource) && !videoSource;
  /**
   * 音频反推的两个入口：
   *   - 音频媒体节点 —— 反推它自己的字节（上传的 mp3 / 生成结果）；
   *   - AI 音频节点 —— 反推它上游接进来的第一段音频（它自己没有音频）。
   */
  const audioReverseSourceForGen = audioGenUpstreamSources[0] ?? null;
  const canReversePromptAudio =
    !isImageEdit && Boolean(audioSource ?? audioReverseSourceForGen);
  const upscaleModelOptions = useMemo<ImageModelDefinition[]>(
    () => (isImageUpscaleDialogOpen ? listImageUpscaleModels() : []),
    [isImageUpscaleDialogOpen],
  );
  const selectedUpscaleModel = useMemo(
    () => upscaleModelOptions.find((model) => model.id === imageUpscaleModelId) ?? upscaleModelOptions[0] ?? null,
    [imageUpscaleModelId, upscaleModelOptions],
  );
  const upscaleResolutionOptions = useMemo(
    () => (selectedUpscaleModel ? resolveImageModelResolutions(selectedUpscaleModel) : []),
    [selectedUpscaleModel],
  );
  // 档位随模型变 —— 换模型后原档位可能不被支持, 这里收敛到该模型的首档。
  const resolvedUpscaleResolution = upscaleResolutionOptions.some((option) => option.value === imageUpscaleResolution)
    ? imageUpscaleResolution
    : (selectedUpscaleModel?.defaultResolution ?? upscaleResolutionOptions[0]?.value ?? "2K");
  const handleUpscaleImage = useCallback(async () => {
    if (!imageSource || !selectedUpscaleModel || isUpscalingImage) {
      return;
    }

    const isJimengUpscale = selectedUpscaleModel.id === JIMENG_CLI_IMAGE_UPSCALE_MODEL_ID;
    if (!isJimengUpscale && !(apiKeys[selectedUpscaleModel.providerId] ?? "").trim()) {
      const message = t("nodeToolbar.imageUpscaleApiKeyMissing");
      void showErrorDialog(message, t("common.error"));
      return;
    }

    setIsUpscalingImage(true);
    // 超分要保住原图比例: 优先沿用节点自身的画幅, 没有就用默认值。
    const aspectRatio =
      typeof node.data.aspectRatio === "string" && node.data.aspectRatio.trim()
        ? node.data.aspectRatio
        : DEFAULT_ASPECT_RATIO;
    const prompt = isJimengUpscale ? "" : t("nodeToolbar.imageUpscalePrompt");
    const requestModel = selectedUpscaleModel.resolveRequest({ referenceImageCount: 1 }).requestModel;
    const newNodeId = addNode(
      CANVAS_NODE_TYPES.exportImage,
      findNodePosition(node.id, EXPORT_RESULT_NODE_DEFAULT_WIDTH, EXPORT_RESULT_NODE_LAYOUT_HEIGHT),
      {
        isGenerating: true,
        generationStartedAt: Date.now(),
        generationDurationMs: selectedUpscaleModel.expectedDurationMs ?? 60000,
        // 先认领本次运行会话, 避免提交拿到 jobId 前被当成重启残留任务重复提交。
        generationClientSessionId: CURRENT_RUNTIME_SESSION_ID,
        generationRequest: {
          kind: "image",
          prompt,
          model: requestModel,
          size: resolvedUpscaleResolution,
          aspectRatio,
          referenceImages: [imageSource],
        },
        resultKind: "generic",
        displayName: `${t("nodeToolbar.imageUpscale")} ${resolvedUpscaleResolution}`,
      },
    );
    addEdge(node.id, newNodeId);

    try {
      const jobId = await canvasAiGateway.submitGenerateImageJob({
        prompt,
        model: requestModel,
        size: resolvedUpscaleResolution,
        aspectRatio,
        referenceImages: [imageSource],
      });
      updateNodeData(newNodeId, {
        generationJobId: jobId,
        generationSourceType: "imageEdit",
        generationProviderId: selectedUpscaleModel.providerId,
        generationClientSessionId: CURRENT_RUNTIME_SESSION_ID,
      });
      setIsUpscaleModelPickerOpen(false);
      setIsImageUpscaleDialogOpen(false);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      updateNodeData(newNodeId, {
        isGenerating: false,
        generationStartedAt: null,
        generationError: message,
      });
      void showErrorDialog(message, t("common.error"));
    } finally {
      setIsUpscalingImage(false);
    }
  }, [
    addEdge,
    addNode,
    apiKeys,
    findNodePosition,
    imageSource,
    isUpscalingImage,
    node.data.aspectRatio,
    node.id,
    resolvedUpscaleResolution,
    selectedUpscaleModel,
    t,
    updateNodeData,
  ]);
  const handleUpscaleVideo = useCallback(async () => {
    if (!videoSource || isUpscalingVideo) return;
    const isRunningHubTopaz = videoUpscaleProvider === "runninghub-topaz";
    const credentials = isRunningHubTopaz
      ? resolveRunningHubUpscaleCredentials("custom:runninghub-国内版", "")
      : resolveZhiniaoUpscaleCredentials("custom:zhiniao", "");
    if (!credentials) {
      void showErrorDialog(t("nodeToolbar.videoUpscaleApiKeyMissing"), t("common.error"));
      return;
    }
    const topazTargetWidth = Number(topazWidth);
    const topazTargetHeight = Number(topazHeight);
    if (
      isRunningHubTopaz &&
      (!Number.isInteger(topazTargetWidth) ||
        topazTargetWidth < 1 ||
        !Number.isInteger(topazTargetHeight) ||
        topazTargetHeight < 1)
    ) {
      void showErrorDialog("请填写有效的目标宽度和高度（正整数）。", t("common.error"));
      return;
    }
    const model = isRunningHubTopaz ? RUNNINGHUB_TOPAZ_VIDEO_UPSCALE_MODEL_ID : ZHINIAO_VIDEO_UPSCALE_MODEL_ID;
    const extraParams = isRunningHubTopaz
      ? {
          video_upscale_provider: "runninghub-topaz",
          topaz_width: topazTargetWidth,
          topaz_height: topazTargetHeight,
        }
      : undefined;
    const displayName = isRunningHubTopaz
      ? `${t("nodeToolbar.upscale")} Topaz Video ${topazTargetWidth}×${topazTargetHeight}`
      : `${t("nodeToolbar.upscale")} ${videoUpscaleTier}`;
    setIsUpscalingVideo(true);
    const newNodeId = addNode(CANVAS_NODE_TYPES.audio, findNodePosition(node.id, 360, 240), {
      displayName,
      mediaType: "video",
      aspectRatio:
        typeof node.data.aspectRatio === "string" && node.data.aspectRatio.trim()
          ? node.data.aspectRatio
          : DEFAULT_ASPECT_RATIO,
      isGenerating: true,
      generationStartedAt: Date.now(),
      generationDurationMs: 120000,
      generationClientSessionId: CURRENT_RUNTIME_SESSION_ID,
      generationRequest: {
        kind: "video-upscale",
        model,
        videoSource,
        ...(isRunningHubTopaz ? { extraParams } : { tier: videoUpscaleTier }),
      },
    });
    addEdge(node.id, newNodeId);
    try {
      const videoUrl = await canvasAiGateway.upscaleVideo({
        videoSource,
        model,
        ...(isRunningHubTopaz ? { extraParams } : { tier: videoUpscaleTier }),
      });
      updateNodeData(newNodeId, {
        sourcePath: videoUrl,
        generationResultProtected: true,
        isGenerating: false,
        generationStartedAt: null,
        generationError: null,
        generationClientSessionId: null,
      });
      setIsUpscaleDialogOpen(false);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      updateNodeData(newNodeId, {
        isGenerating: false,
        generationStartedAt: null,
        generationError: message,
      });
      void showErrorDialog(message, t("common.error"));
    } finally {
      setIsUpscalingVideo(false);
    }
  }, [
    addEdge,
    addNode,
    findNodePosition,
    isUpscalingVideo,
    node.data.aspectRatio,
    node.id,
    t,
    topazHeight,
    topazWidth,
    updateNodeData,
    videoSource,
    videoUpscaleProvider,
    videoUpscaleTier,
  ]);
  const handleDownloadMedia = useCallback(async () => {
    if (!downloadSource) {
      return;
    }

    const mediaType = videoSource ? "video" : "image";
    try {
      await saveMediaSourceWithDialog({
        source: downloadSource,
        nodeId: node.id,
        mediaType,
      });
    } catch (error) {
      console.error("Failed to save media from node toolbar", error);
      void showErrorDialog(
        mediaType === "video" ? "视频下载失败" : "图片下载失败",
        "下载失败",
        error instanceof Error ? error.message : String(error),
      );
    }
  }, [downloadSource, node.id, videoSource]);
  /**
   * 反推提示词：把本节点的图交给视觉模型，反推出一段可直接用的提示词，
   * 落成右侧文本节点（和「扒视频」「提示词优化」保持同一种交付形态：结果是可编辑的文本节点）。
   *
   * 一定要用原图 `imageUrl` 而不是预览缩略图 —— 缩略图的细节被压掉之后，
   * 反推出来的描述会明显失真。
   */
  const handleReversePrompt = useCallback(async () => {
    const source = imageSource;
    if (!source || isReversingPrompt) {
      return;
    }

    setIsReversingPrompt(true);
    try {
      const lang = i18n.language?.startsWith('zh') ? 'zh' : 'en';
      const { prompt } = await reversePromptFromImages({
        imageSources: [source],
        lang,
      });
      if (!prompt.trim()) {
        throw new Error('empty-response');
      }
      const newNodeId = addNode(
        CANVAS_NODE_TYPES.textAnnotation,
        findNodePosition(node.id, 320, 200),
        {
          displayName: t("nodeToolbar.reversePromptNodeName"),
          content: prompt,
        },
      );
      addEdge(node.id, newNodeId);
    } catch (error) {
      if (error instanceof VisionModelMissingError) {
        void showErrorDialog(t("nodeToolbar.reversePromptNoModel"), t("common.error"));
      } else if (error instanceof VisionImageUnreadableError) {
        void showErrorDialog(t("nodeToolbar.reversePromptImageUnreadable"), t("common.error"));
      } else {
        const message = error instanceof Error ? error.message : String(error);
        void showErrorDialog(t("nodeToolbar.reversePromptFailed"), t("common.error"), message);
      }
    } finally {
      setIsReversingPrompt(false);
    }
  }, [
    addEdge,
    addNode,
    findNodePosition,
    i18n.language,
    imageSource,
    isReversingPrompt,
    node.id,
    t,
  ]);
  /**
   * 音频反推提示词：把这段音频交给能「听」的对话模型，反推风格 / 歌词 / 台词。
   *
   * 交付形态与图片反推保持一致 —— 结果落成右侧文本节点并连线，用户可以继续编辑、
   * 也可以整段复制去喂 Suno 或配音节点。不直接写回音频节点的字段：音频媒体节点是
   * 「结果节点」，没有可回填的提示词字段；写进去反而会让人以为那是生成参数。
   */
  const handleReversePromptAudio = useCallback(async () => {
    const source = audioSource ?? audioReverseSourceForGen;
    if (!source || isReversingAudioPrompt) {
      return;
    }

    setIsReversingAudioPrompt(true);
    try {
      const lang = i18n.language?.startsWith('zh') ? 'zh' : 'en';
      const { text } = await reversePromptFromAudio({
        audioSource: source,
        label: typeof node.data.displayName === 'string' ? node.data.displayName.trim() : '',
        lang,
      });
      if (!text.trim()) {
        throw new Error('empty-response');
      }
      const newNodeId = addNode(
        CANVAS_NODE_TYPES.textAnnotation,
        findNodePosition(node.id, 360, 260),
        {
          displayName: t("nodeToolbar.reverseAudioPromptNodeName"),
          content: text,
        },
      );
      addEdge(node.id, newNodeId);

      /**
       * AI 音频节点额外做一次「填回表单」：反推出来的风格标签与歌词，正是 Suno 页
       * 要填的东西。只填空字段 —— 用户已经写过的一律不动，否则点一下按钮就把
       * 自己写的风格覆盖掉了，比不给填更糟。
       */
      if (isAudioFamilyGenNode(node)) {
        // 只有音乐家族（Suno）有「风格 / 歌词」两栏可填；TTS 页填进去也没地方显示。
        const family = typeof node.data.audioFamily === 'string' ? node.data.audioFamily : '';
        const isSunoPage = family === 'suno' || typeof node.data.sunoOperation === 'string';
        const patch: Partial<AudioGenNodeData> = {};
        if (isSunoPage) {
          const existingStyle = typeof node.data.sunoStyle === 'string' ? node.data.sunoStyle.trim() : '';
          const existingLyrics = typeof node.data.lyrics === 'string' ? node.data.lyrics.trim() : '';
          const style = pickAudioReverseSection(text, '风格标签');
          const lyrics = pickAudioReverseSection(text, '歌词');
          if (style && !existingStyle) {
            // 风格是一行逗号分隔的标签串；模型偶尔会按行排，这里压平。
            patch.sunoStyle = style
              .split(/\r?\n/)
              .map((line) => line.replace(/^[-*·]\s*/, '').trim())
              .filter(Boolean)
              .join(', ');
          }
          if (lyrics && !existingLyrics) {
            patch.lyrics = lyrics;
          }
        }
        if (Object.keys(patch).length > 0) {
          updateNodeData(node.id, patch);
        }
      }
    } catch (error) {
      if (error instanceof AudioReverseModelMissingError) {
        void showErrorDialog(t("nodeToolbar.reverseAudioPromptNoModel"), t("common.error"));
      } else if (error instanceof AudioReverseTooLargeError) {
        void showErrorDialog(
          t("nodeToolbar.reverseAudioPromptTooLarge", {
            size: Math.round(MAX_AUDIO_INLINE_BYTES / 1024 / 1024),
          }),
          t("common.error"),
        );
      } else if (error instanceof AudioReverseUnreadableError) {
        void showErrorDialog(t("nodeToolbar.reverseAudioPromptUnreadable"), t("common.error"));
      } else {
        const message = error instanceof Error ? error.message : String(error);
        void showErrorDialog(t("nodeToolbar.reverseAudioPromptFailed"), t("common.error"), message);
      }
    } finally {
      setIsReversingAudioPrompt(false);
    }
  }, [
    addEdge,
    addNode,
    audioReverseSourceForGen,
    audioSource,
    findNodePosition,
    i18n.language,
    isReversingAudioPrompt,
    node,
    t,
    updateNodeData,
  ]);
  const libraryCategories = useMemo(
    () => categories.filter((category) => category.libraryId === (activeLibraryId || libraries[0]?.id)),
    [activeLibraryId, categories, libraries],
  );
  const generationError =
    (isExportImageNode(node) || isVideoMediaNode) &&
    typeof (node.data as { generationError?: unknown }).generationError === "string"
      ? ((node.data as { generationError?: string }).generationError ?? "").trim()
      : "";
  const generationErrorDetails =
    (isExportImageNode(node) || isVideoMediaNode) &&
    typeof (node.data as { generationErrorDetails?: unknown }).generationErrorDetails === "string"
      ? ((node.data as { generationErrorDetails?: string }).generationErrorDetails ?? "").trim()
      : "";
  const canCopyGenerationError = (isExportImageNode(node) || isVideoMediaNode) && generationError.length > 0;
  const canRetryGeneration =
    canCopyGenerationError && Boolean((node.data as { generationRequest?: unknown }).generationRequest);
  const encodingRetryAvailable = Boolean(prepareEncodingRetry(node, `${generationError}\n${generationErrorDetails}`));
  // 节点上仍挂着后端任务 ID, 说明平台那条任务可能还在生成(且已经计费)。
  // 这种情况下「重试」必须是续查而不是重新提交, 否则同一支视频扣两次钱。
  // 后端判终态失败时会清掉 job id, 所以"能续查"本身就等价于"任务未必死"。
  const resumableJobId =
    typeof (node.data as { generationJobId?: unknown }).generationJobId === "string"
      ? (node.data as { generationJobId: string }).generationJobId || ""
      : "";
  const canResumeGeneration = resumableJobId.length > 0;
  const retryActionLabel = encodingRetryAvailable
    ? t("nodeToolbar.retryWithEncoding", "切换编码并重试")
    : canResumeGeneration
      ? t("nodeToolbar.resumeGeneration", "继续等待（不重新提交）")
      : t("nodeToolbar.retryGeneration");
  const generationErrorReport = useMemo(
    () =>
      buildGenerationErrorReport({
        errorMessage: generationError || t("ai.error"),
        errorDetails: generationErrorDetails || undefined,
        context: resolveGenerationErrorContext(node),
      }),
    [generationError, generationErrorDetails, node.data, t],
  );

  const resolveToolLabel = useCallback(
    (toolType: NodeToolType) => {
      if (toolType === NODE_TOOL_TYPES.crop) {
        // 按钮文案改成「图片编辑」：行为也换成了开全屏编辑器（见点击处）。
        return t("tool.imageEdit", "图片编辑");
      }
      if (toolType === NODE_TOOL_TYPES.annotate) {
        return t("tool.annotate");
      }
      if (toolType === NODE_TOOL_TYPES.splitStoryboard) {
        return t("tool.split");
      }
      if (toolType === NODE_TOOL_TYPES.rotate) {
        return t("tool.rotate.title");
      }
      if (toolType === NODE_TOOL_TYPES.adjust) {
        return t("tool.adjust");
      }
      return "";
    },
    [t],
  );

  useEffect(() => {
    return () => {
      if (copyTextFeedbackTimerRef.current) {
        clearTimeout(copyTextFeedbackTimerRef.current);
      }
      if (copyErrorFeedbackTimerRef.current) {
        clearTimeout(copyErrorFeedbackTimerRef.current);
      }
    };
  }, []);

  const storyboardText = useMemo(() => {
    if (isStoryboardGen) {
      return node.data.frames
        .map((frame, index) =>
          t("nodeToolbar.storyboardLine", {
            index: String(index + 1).padStart(2, "0"),
            content: sanitizeStoryboardText(frame.description ?? "", ignoreAtTagWhenCopyingAndGenerating),
          }),
        )
        .join("\n");
    }
    if (isStoryboardSplit) {
      const orderedFrames = [...node.data.frames].sort((a, b) => a.order - b.order);
      return orderedFrames
        .map((frame, index) =>
          t("nodeToolbar.storyboardLine", {
            index: String(index + 1).padStart(2, "0"),
            content: sanitizeStoryboardText(frame.note ?? "", ignoreAtTagWhenCopyingAndGenerating),
          }),
        )
        .join("\n");
    }
    return "";
  }, [ignoreAtTagWhenCopyingAndGenerating, isStoryboardGen, isStoryboardSplit, node, t, i18n.language]);

  const handleCopyStoryboardText = useCallback(async () => {
    if (!storyboardText) {
      return;
    }

    setIsCopyTextSuccess(true);
    if (copyTextFeedbackTimerRef.current) {
      clearTimeout(copyTextFeedbackTimerRef.current);
    }
    copyTextFeedbackTimerRef.current = setTimeout(() => {
      setIsCopyTextSuccess(false);
      copyTextFeedbackTimerRef.current = null;
    }, 1100);

    try {
      await navigator.clipboard.writeText(storyboardText);
    } catch (error) {
      console.error("Failed to copy storyboard text", error);
    }
  }, [storyboardText]);

  const handleCopyGenerationError = useCallback(async () => {
    if (!canCopyGenerationError) {
      return;
    }

    setIsCopyErrorSuccess(true);
    if (copyErrorFeedbackTimerRef.current) {
      clearTimeout(copyErrorFeedbackTimerRef.current);
    }
    copyErrorFeedbackTimerRef.current = setTimeout(() => {
      setIsCopyErrorSuccess(false);
      copyErrorFeedbackTimerRef.current = null;
    }, 1100);

    try {
      await navigator.clipboard.writeText(generationErrorReport);
    } catch (error) {
      console.error("Failed to copy generation error report", error);
    }
  }, [canCopyGenerationError, generationErrorReport]);

  const handleRetryGeneration = useCallback(() => {
    if (!canRetryGeneration) {
      return;
    }
    const encodingRetry = prepareEncodingRetry(node, `${generationError}\n${generationErrorDetails}`);
    if (
      encodingRetry &&
      !window.confirm(
        t("nodeToolbar.confirmEncodingRetry", "将使用另一种参考图编码提交新的生成请求，平台可能计费。继续吗？"),
      )
    ) {
      return;
    }
    // 切换编码是"换一种请求重发", 天然是一次新提交; 其余情况只要节点还握着后端
    // 任务 ID, 就只续查那条任务(零成本), 不重新提交 —— 平台那条可能还在跑并计费,
    // 重新提交会让同一支视频扣两次钱。任务真的死了则 job id 已被失败路径清掉,
    // 这里自然落回重新提交。
    const resumeExistingJob = resumableJobId.length > 0 && !encodingRetry;
    updateNodeData(node.id, {
      ...(encodingRetry ?? {}),
      isGenerating: true,
      generationStartedAt: Date.now(),
      generationError: null,
      generationErrorDetails: null,
      generationJobId: resumeExistingJob ? resumableJobId : null,
      generationClientSessionId: null,
      generationRetryRequested: !resumeExistingJob,
    });
  }, [canRetryGeneration, generationError, generationErrorDetails, node, node.id, resumableJobId, t, updateNodeData]);

  const handleAddVideoToLibrary = useCallback(
    async (categoryId: string | null) => {
      if (!videoSource || isSavingToLibrary) {
        return;
      }
      const libraryId = activeLibraryId || libraries[0]?.id;
      if (!libraryId) {
        return;
      }
      setIsSavingToLibrary(true);
      try {
        const asset = await importVideoUrlToAsset(videoSource, libraryId, categoryId);
        if (asset) {
          addAssets([asset]);
          setIsLibraryDialogOpen(false);
        }
      } catch (error) {
        console.error("Failed to add video to asset library", error);
      } finally {
        setIsSavingToLibrary(false);
      }
    },
    [activeLibraryId, addAssets, isSavingToLibrary, libraries, videoSource],
  );

  const handleSaveTemplate = useCallback(async () => {
    if (!templateDraft?.valid || isSavingTemplate) return;
    setIsSavingTemplate(true);
    setTemplateNotice(null);
    try {
      // 保存那一刻现取画布快照：这里订阅整表没有意义，反而会让工具栏常驻重渲染。
      const { nodes, edges } = useCanvasStore.getState();
      const currentNode = nodes.find((item) => item.id === node.id) ?? node;
      await createTemplateFromCanvas(currentNode, nodes, edges, templateName, templateDescription);
      setTemplateNotice(t("nodeToolbar.templateSaved"));
      setIsTemplateDialogOpen(false);
      setTemplateName("");
      setTemplateDescription("");
    } catch (error) {
      setTemplateNotice(error instanceof Error ? error.message : t("nodeToolbar.templateSaveFailed"));
    } finally {
      setIsSavingTemplate(false);
    }
  }, [isSavingTemplate, node, t, templateDescription, templateDraft?.valid, templateName]);

  return (
    <ReactFlowNodeToolbar
      nodeId={node.id}
      isVisible
      position={NODE_TOOLBAR_POSITION}
      align={NODE_TOOLBAR_ALIGN}
      offset={NODE_TOOLBAR_OFFSET}
      className={NODE_TOOLBAR_CLASS}
    >
      <UiPanel className="flex items-center gap-1 rounded-full p-1">
        {!isImageEdit && isTextAnnotation && (
          <>
            <UiChipButton
              key="text-ai-edit"
              className={`h-8 ${TOOLBAR_BUTTON_RADIUS_CLASS} px-2.5 text-xs ${TOOLBAR_NEUTRAL_BUTTON_CLASS}`}
              onClick={() => openTextEditDialog({ nodeId: node.id, mode: "ai" })}
            >
              <Sparkles className="h-3.5 w-3.5" />
              {t("textNodeEdit.aiButton")}
            </UiChipButton>
            <UiChipButton
              key="text-find"
              className={`h-8 ${TOOLBAR_BUTTON_RADIUS_CLASS} px-2.5 text-xs ${TOOLBAR_NEUTRAL_BUTTON_CLASS}`}
              onClick={() => openTextEditDialog({ nodeId: node.id, mode: "find" })}
            >
              <Search className="h-3.5 w-3.5" />
              {t("textNodeEdit.findButton")}
            </UiChipButton>
          </>
        )}
        {!isImageEdit &&
          tools.map((tool) => {
            const Icon = toolIconMap[tool.icon] ?? Images;

            return (
              <UiChipButton
                key={tool.type}
                className={`h-8 ${TOOLBAR_BUTTON_RADIUS_CLASS} px-2.5 text-xs ${TOOLBAR_NEUTRAL_BUTTON_CLASS}`}
                onClick={() => {
                  if (tool.type === NODE_TOOL_TYPES.crop) {
                    // 图片编辑：直接在右侧新建「图片编辑」节点并打开全屏编辑器
                    // （节点本身就是图片编辑节点时，开的是它自己）。
                    openMosaicEditorForNode(node);
                    return;
                  }
                  canvasEventBus.publish("tool-dialog/open", {
                    nodeId: node.id,
                    toolType: tool.type,
                  });
                }}
              >
                <Icon className="h-3.5 w-3.5" />
                {resolveToolLabel(tool.type)}
              </UiChipButton>
            );
          })}
        {!isImageEdit && canReupload && (
          <UiChipButton
            key="upload-reupload"
            className={`h-8 ${TOOLBAR_BUTTON_RADIUS_CLASS} px-2.5 text-xs ${TOOLBAR_NEUTRAL_BUTTON_CLASS}`}
            onClick={() =>
              canvasEventBus.publish("upload-node/reupload", {
                nodeId: node.id,
              })
            }
          >
            <RefreshCw className="h-3.5 w-3.5" />
            {t("nodeToolbar.reupload")}
          </UiChipButton>
        )}
        {!isImageEdit && canCopyStoryboardText && (
          <UiChipButton
            key="storyboard-text-copy"
            className={`h-8 ${TOOLBAR_BUTTON_RADIUS_CLASS} px-2.5 text-xs ${TOOLBAR_NEUTRAL_BUTTON_CLASS} ${
              isCopyTextSuccess
                ? "!border-emerald-400/70 !bg-emerald-500/20 !text-emerald-200 hover:!bg-emerald-500/30"
                : ""
            }`}
            onClick={() => {
              void handleCopyStoryboardText();
            }}
          >
            <Copy className="h-3.5 w-3.5" />
            {t("nodeToolbar.copyText")}
          </UiChipButton>
        )}
        {!isImageEdit && canCopyGenerationError && (
          <UiChipButton
            key="generation-error-copy"
            className={`h-8 ${TOOLBAR_BUTTON_RADIUS_CLASS} px-2.5 text-xs ${TOOLBAR_NEUTRAL_BUTTON_CLASS} ${
              isCopyErrorSuccess
                ? "!border-emerald-400/70 !bg-emerald-500/20 !text-emerald-200 hover:!bg-emerald-500/30"
                : "!border-red-500/45 !bg-red-500/15 !text-red-200 hover:!bg-red-500/25"
            }`}
            onClick={() => {
              void handleCopyGenerationError();
            }}
          >
            <Copy className="h-3.5 w-3.5" />
            {isCopyErrorSuccess ? t("nodeToolbar.copied") : t("nodeToolbar.copyErrorReport")}
          </UiChipButton>
        )}
        {!isImageEdit && canRetryGeneration && (
          <UiChipButton
            key="generation-retry"
            className={`h-8 ${TOOLBAR_BUTTON_RADIUS_CLASS} border-amber-400/50 bg-amber-500/15 px-2.5 text-xs text-amber-200 hover:bg-amber-500/25`}
            onClick={(event) => {
              event.stopPropagation();
              handleRetryGeneration();
            }}
            title={retryActionLabel}
          >
            <RefreshCw className="h-3.5 w-3.5" />
            {retryActionLabel}
          </UiChipButton>
        )}
        {!isImageEdit && canHandleMedia && (
          <>
            {isVideoMediaNode && videoSource ? (
              // 视频节点不再提供「重新上传」：剪辑 / 换音轨都从同一个入口进，
              // 想换素材直接删掉节点重新拖入更直观。
              <UiChipButton
                key="video-edit"
                className={`h-8 ${TOOLBAR_BUTTON_RADIUS_CLASS} px-2.5 text-xs ${TOOLBAR_NEUTRAL_BUTTON_CLASS}`}
                onClick={(event) => {
                  event.stopPropagation();
                  setIsVideoEditDialogOpen(true);
                }}
                title={t("nodeToolbar.videoEditHint")}
              >
                <Scissors className="h-3.5 w-3.5" />
                {t("nodeToolbar.videoEdit")}
              </UiChipButton>
            ) : (
              canReuploadMedia && (
                <UiChipButton
                  key="media-reupload"
                  className={`h-8 ${TOOLBAR_BUTTON_RADIUS_CLASS} px-2.5 text-xs ${TOOLBAR_NEUTRAL_BUTTON_CLASS}`}
                  onClick={(event) => {
                    event.stopPropagation();
                    canvasEventBus.publish("upload-node/reupload", { nodeId: node.id });
                  }}
                >
                  <RefreshCw className="h-3.5 w-3.5" />
                  {t("nodeToolbar.reupload")}
                </UiChipButton>
              )
            )}
            <UiChipButton
              key="image-download"
              className={`h-8 ${TOOLBAR_BUTTON_RADIUS_CLASS} px-2.5 text-xs ${TOOLBAR_NEUTRAL_BUTTON_CLASS}`}
              onClick={(event) => {
                event.stopPropagation();
                void handleDownloadMedia();
              }}
            >
              <Download className="h-3.5 w-3.5" />
              {t("nodeToolbar.download")}
            </UiChipButton>
            {isVideoMediaNode && videoSource && (
              <UiChipButton
                key="video-capture-frame"
                className={`h-8 ${TOOLBAR_BUTTON_RADIUS_CLASS} px-2.5 text-xs ${TOOLBAR_NEUTRAL_BUTTON_CLASS}`}
                onClick={(event) => {
                  event.stopPropagation();
                  // 截图需要读节点内 <video> 的当前时间点, 由 AudioNode 订阅后执行。
                  canvasEventBus.publish("media-node/capture-frame", { nodeId: node.id });
                }}
              >
                <Camera className="h-3.5 w-3.5" />
                {t("nodeToolbar.captureFrame")}
              </UiChipButton>
            )}
            {isVideoMediaNode && videoSource && (
              <UiChipButton
                key="video-extract-script"
                className={`h-8 ${TOOLBAR_BUTTON_RADIUS_CLASS} px-2.5 text-xs ${TOOLBAR_NEUTRAL_BUTTON_CLASS}`}
                onClick={(event) => {
                  event.stopPropagation();
                  // 一键扒剧本: 弹窗里只选模型, 扒完把剧本落成右侧文本节点。
                  setIsScriptDialogOpen(true);
                }}
                title={
                  quickRunActive
                    ? t("pajuben.quickReopenHint", "扒取在后台继续，点击查看进度")
                    : scriptExtracted
                      ? t("pajuben.quickRegenerateHint", "已扒过，点击可清空中间结果重新扒一次")
                      : t("pajuben.quickTitle", "扒视频")
                }
              >
                {quickRunActive ? (
                  <LoaderCircle className="h-3.5 w-3.5 animate-spin" />
                ) : scriptExtracted ? (
                  <RefreshCw className="h-3.5 w-3.5" />
                ) : (
                  <FileText className="h-3.5 w-3.5" />
                )}
                {quickRunActive
                  ? t("pajuben.quickRunningShort", "扒取中 {{percent}}%", { percent: quickRunPercent })
                  : scriptExtracted
                    ? t("pajuben.quickRegenerate", "重新生成")
                    : t("pajuben.quickTitle", "扒视频")}
              </UiChipButton>
            )}
            {canReversePromptImage && (
              <UiChipButton
                key="image-reverse-prompt"
                className={`h-8 ${TOOLBAR_BUTTON_RADIUS_CLASS} px-2.5 text-xs ${TOOLBAR_NEUTRAL_BUTTON_CLASS}`}
                disabled={isReversingPrompt}
                title={t("nodeToolbar.reversePromptHint")}
                onClick={(event) => {
                  event.stopPropagation();
                  // 用视觉模型读本节点的图，反推出一段提示词落到右侧文本节点。
                  void handleReversePrompt();
                }}
              >
                {isReversingPrompt ? (
                  <LoaderCircle className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <ScanSearch className="h-3.5 w-3.5" />
                )}
                {isReversingPrompt
                  ? t("nodeToolbar.reversePromptRunning")
                  : t("nodeToolbar.reversePrompt")}
              </UiChipButton>
            )}
            {canUpscaleImage && (
              <UiChipButton
                key="image-upscale"
                className={`h-8 ${TOOLBAR_BUTTON_RADIUS_CLASS} px-2.5 text-xs ${TOOLBAR_NEUTRAL_BUTTON_CLASS}`}
                onClick={(event) => {
                  event.stopPropagation();
                  // 把本节点的图交给所选模型放大, 结果作为新的结果图片节点接入画布。
                  setIsUpscaleModelPickerOpen(false);
                  setIsImageUpscaleDialogOpen(true);
                }}
              >
                <Maximize2 className="h-3.5 w-3.5" />
                {t("nodeToolbar.imageUpscale")}
              </UiChipButton>
            )}
            {isVideoMediaNode && videoSource && (
              <UiChipButton
                key="video-upscale"
                className={`h-8 ${TOOLBAR_BUTTON_RADIUS_CLASS} px-2.5 text-xs ${TOOLBAR_NEUTRAL_BUTTON_CLASS}`}
                onClick={(event) => {
                  event.stopPropagation();
                  // 将本节点视频交给超分专用链路，结果作为新的视频节点接入画布。
                  setIsUpscaleDialogOpen(true);
                }}
                title={t("nodeToolbar.upscale")}
              >
                <Sparkles className="h-3.5 w-3.5" />
                {t("nodeToolbar.upscale")}
              </UiChipButton>
            )}
          </>
        )}
        {!isImageEdit && canReversePromptAudio && (
          <UiChipButton
            key="audio-reverse-prompt"
            className={`h-8 ${TOOLBAR_BUTTON_RADIUS_CLASS} px-2.5 text-xs ${TOOLBAR_NEUTRAL_BUTTON_CLASS}`}
            disabled={isReversingAudioPrompt}
            title={t("nodeToolbar.reverseAudioPromptHint")}
            onClick={(event) => {
              event.stopPropagation();
              // 用能听音频的对话模型读本节点的音频，结果落成右侧文本节点。
              void handleReversePromptAudio();
            }}
          >
            {isReversingAudioPrompt ? (
              <LoaderCircle className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <AudioLines className="h-3.5 w-3.5" />
            )}
            {isReversingAudioPrompt
              ? t("nodeToolbar.reverseAudioPromptRunning")
              : t("nodeToolbar.reverseAudioPrompt")}
          </UiChipButton>
        )}
        {!isImageEdit && canSaveVideoTemplate && videoSource && (
          <>
            <UiChipButton
              key="save-video-template"
              disabled={!templateDraft?.valid || isSavingTemplate}
              className={`h-8 ${TOOLBAR_BUTTON_RADIUS_CLASS} px-2.5 text-xs ${TOOLBAR_NEUTRAL_BUTTON_CLASS}`}
              title={
                templateDraft?.valid
                  ? t("nodeToolbar.saveAsTemplate")
                  : `${t("nodeToolbar.incompleteChain")}: ${templateDraft?.missing.join("、") ?? ""}`
              }
              onClick={(event) => {
                event.stopPropagation();
                setTemplateName(node.data.displayName?.trim() || "");
                setIsTemplateDialogOpen(true);
              }}
            >
              <LayoutTemplate className="h-3.5 w-3.5" />
              {t("nodeToolbar.saveAsTemplate")}
            </UiChipButton>
            {templateNotice && <span className="px-2 text-[11px] text-emerald-300">{templateNotice}</span>}
          </>
        )}
        {!isImageEdit && isVideoMediaNode && videoSource && (
          <UiChipButton
            key="video-library"
            className={`h-8 ${TOOLBAR_BUTTON_RADIUS_CLASS} px-2.5 text-xs ${TOOLBAR_NEUTRAL_BUTTON_CLASS}`}
            disabled={isSavingToLibrary}
            onClick={(event) => {
              event.stopPropagation();
              setIsLibraryDialogOpen(true);
            }}
          >
            <Library className="h-3.5 w-3.5" />
            {isSavingToLibrary ? "保存中…" : "添加到素材库"}
          </UiChipButton>
        )}
        {!isImageEdit && isGroupNode(node) && (
          <>
            <UiChipButton
              key="group-rename"
              className={`h-8 ${TOOLBAR_BUTTON_RADIUS_CLASS} px-2.5 text-xs ${TOOLBAR_NEUTRAL_BUTTON_CLASS}`}
              onClick={(event) => {
                event.stopPropagation();
                canvasEventBus.publish("group-node/rename", { nodeId: node.id });
              }}
            >
              <PenLine className="h-3.5 w-3.5" />
              {t("nodeToolbar.rename")}
            </UiChipButton>
            <UiChipButton
              key="group-ungroup"
              className={`h-8 ${TOOLBAR_BUTTON_RADIUS_CLASS} px-2.5 text-xs ${TOOLBAR_NEUTRAL_BUTTON_CLASS} hover:!border-amber-400/60 hover:!bg-amber-500/20 hover:!text-amber-200`}
              onClick={(event) => {
                event.stopPropagation();
                ungroupNode(node.id);
              }}
            >
              <Unlink2 className="h-3.5 w-3.5" />
              {t("nodeToolbar.ungroup")}
            </UiChipButton>
          </>
        )}
        <UiChipButton
          key="node-delete"
          className={`h-8 ${TOOLBAR_BUTTON_RADIUS_CLASS} border-red-500/45 bg-red-500/15 px-2.5 text-xs text-red-300 hover:bg-red-500/25`}
          onClick={(event) => {
            event.stopPropagation();
            deleteNode(node.id);
          }}
        >
          <Trash2 className="h-3.5 w-3.5" />
          {t("common.delete")}
        </UiChipButton>
      </UiPanel>

      {!isImageEdit && isScriptDialogOpen && (
        <PajubenQuickExtractDialog node={node} onClose={() => setIsScriptDialogOpen(false)} />
      )}

      {!isImageEdit && (
        <VideoEditDialog
          open={isVideoEditDialogOpen}
          node={node}
          onClose={() => setIsVideoEditDialogOpen(false)}
        />
      )}

      {!isImageEdit && (
        <UiModal
          isOpen={isTemplateDialogOpen}
          title={t("nodeToolbar.saveAsTemplate")}
          onClose={() => setIsTemplateDialogOpen(false)}
          widthClassName="w-[420px]"
          footer={
            <>
              <UiButton type="button" variant="ghost" size="sm" onClick={() => setIsTemplateDialogOpen(false)}>
                {t("common.cancel")}
              </UiButton>
              <UiButton
                type="button"
                variant="primary"
                size="sm"
                disabled={isSavingTemplate || !templateDraft?.valid}
                onClick={() => void handleSaveTemplate()}
              >
                {isSavingTemplate ? t("nodeToolbar.templateSaving") : t("common.confirm")}
              </UiButton>
            </>
          }
        >
          <div className="space-y-3">
            <label className="block text-xs text-text-muted">
              {t("nodeToolbar.templateName")}
              <UiInput
                value={templateName}
                onChange={(event) => setTemplateName(event.target.value)}
                className="mt-1.5"
              />
            </label>
            <label className="block text-xs text-text-muted">
              {t("nodeToolbar.templateDescription")}
              <UiTextArea
                value={templateDescription}
                onChange={(event) => setTemplateDescription(event.target.value)}
                rows={3}
                className="mt-1.5"
              />
            </label>
            {!templateDraft?.valid && (
              <p className="rounded-md border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-200">
                {t("nodeToolbar.incompleteChain")}: {templateDraft?.missing.join("、")}
              </p>
            )}
          </div>
        </UiModal>
      )}

      {!isImageEdit && (
        <UiModal
          isOpen={isLibraryDialogOpen}
          title="添加到素材库"
          onClose={() => setIsLibraryDialogOpen(false)}
          widthClassName="w-[360px]"
        >
          <div className="space-y-2">
            {!activeLibraryId && libraries.length === 0 ? (
              <p className="py-4 text-center text-xs text-text-muted/70">请先在素材库面板创建一个素材库</p>
            ) : (
              <>
                <button
                  type="button"
                  disabled={isSavingToLibrary}
                  className="flex h-9 w-full items-center gap-2 rounded-lg px-2.5 text-left text-xs text-text-dark transition-colors hover:bg-bg-dark disabled:opacity-50"
                  onClick={() => void handleAddVideoToLibrary(null)}
                >
                  <Library className="h-3.5 w-3.5 text-text-muted" />
                  未分类
                </button>
                <div className="max-h-60 space-y-1 overflow-y-auto border-t border-white/10 pt-2">
                  {libraryCategories.map((category) => (
                    <button
                      key={category.id}
                      type="button"
                      disabled={isSavingToLibrary}
                      className="flex h-9 w-full items-center gap-2 rounded-lg px-2.5 text-left text-xs text-text-dark transition-colors hover:bg-bg-dark disabled:opacity-50"
                      onClick={() => void handleAddVideoToLibrary(category.id)}
                    >
                      <Library className="h-3.5 w-3.5 text-accent" />
                      <span className="truncate">{category.name}</span>
                    </button>
                  ))}
                  {libraryCategories.length === 0 && (
                    <p className="py-3 text-center text-xs text-text-muted/60">暂无分组, 将保存到未分类</p>
                  )}
                </div>
              </>
            )}
          </div>
        </UiModal>
      )}

      {!isImageEdit && (
        <UiModal
          isOpen={isUpscaleDialogOpen}
          title={t("nodeToolbar.upscale")}
          onClose={() => setIsUpscaleDialogOpen(false)}
          widthClassName="w-[430px]"
        >
          <div className="space-y-3">
            <p className="text-xs leading-relaxed text-text-muted">{t("nodeToolbar.upscaleDesc")}</p>
            <div className="space-y-1">
              <label className="text-xs text-text-muted">{t("nodeToolbar.videoUpscaleModel")}</label>
              <div className="grid grid-cols-2 gap-2">
                <UiChipButton
                  type="button"
                  active={videoUpscaleProvider === "zhiniao"}
                  className="h-auto min-h-12 items-start justify-start px-3 py-2 text-left"
                  onClick={() => setVideoUpscaleProvider("zhiniao")}
                >
                  <span>
                    <span className="block text-xs font-medium">知鸟视频超分</span>
                    <span className="mt-0.5 block text-[11px] text-text-muted">2× 放大</span>
                  </span>
                </UiChipButton>
                <UiChipButton
                  type="button"
                  active={videoUpscaleProvider === "runninghub-topaz"}
                  className="h-auto min-h-12 items-start justify-start px-3 py-2 text-left"
                  onClick={() => setVideoUpscaleProvider("runninghub-topaz")}
                >
                  <span>
                    <span className="block text-xs font-medium">Topaz Video 高清放大 V1</span>
                    <span className="mt-0.5 block text-[11px] text-text-muted">RunningHub · 指定尺寸</span>
                  </span>
                </UiChipButton>
              </div>
            </div>
            {videoUpscaleProvider === "runninghub-topaz" ? (
              <>
                <div className="grid grid-cols-2 gap-2">
                  <label className="space-y-1">
                    <span className="text-xs text-text-muted">目标宽度</span>
                    <UiInput
                      type="number"
                      min="1"
                      step="1"
                      value={topazWidth}
                      onChange={(event) => setTopazWidth(event.target.value)}
                    />
                  </label>
                  <label className="space-y-1">
                    <span className="text-xs text-text-muted">目标高度</span>
                    <UiInput
                      type="number"
                      min="1"
                      step="1"
                      value={topazHeight}
                      onChange={(event) => setTopazHeight(event.target.value)}
                    />
                  </label>
                </div>
                <div className="space-y-1.5">
                  <span className="block text-xs text-text-muted">尺寸预设</span>
                  {TOPAZ_SIZE_PRESETS.map((preset) => (
                    <div key={preset.key} className="flex items-center gap-2">
                      <span className="w-8 shrink-0 text-xs text-text-muted">{preset.label}</span>
                      <div className="flex min-w-0 flex-1 gap-2">
                        {preset.tiers.map((tier) => {
                          const isPresetActive =
                            Number(topazWidth) === tier.width && Number(topazHeight) === tier.height;
                          return (
                            <UiChipButton
                              key={`${preset.key}-${tier.label}`}
                              type="button"
                              active={isPresetActive}
                              className="h-7 min-w-0 flex-1 justify-center text-xs"
                              title={`${tier.width} × ${tier.height}`}
                              onClick={() => {
                                setTopazWidth(String(tier.width));
                                setTopazHeight(String(tier.height));
                              }}
                            >
                              {tier.label}
                            </UiChipButton>
                          );
                        })}
                      </div>
                    </div>
                  ))}
                </div>
                <p className="text-[11px] leading-relaxed text-text-muted/80">
                  点上方预设一键填入尺寸（悬停可见具体像素），也可手动微调。输出尺寸会直接提交给 Topaz 工作流；打开时会按当前视频画幅预填。RunningHub 按实际用量结算。
                </p>
              </>
            ) : (
              <div className="space-y-1">
                <label className="text-xs text-text-muted">{t("nodeToolbar.videoUpscaleTier")}</label>
                <div className="flex gap-2">
                  {["720p", "1080p", "4K"].map((tier) => (
                    <UiChipButton
                      key={tier}
                      className={`h-8 px-3 text-xs ${videoUpscaleTier === tier ? "ring-1 ring-primary" : ""}`}
                      onClick={() => setVideoUpscaleTier(tier)}
                    >
                      {tier}
                    </UiChipButton>
                  ))}
                </div>
              </div>
            )}
            <div className="flex justify-end gap-2">
              <UiButton type="button" variant="ghost" size="sm" onClick={() => setIsUpscaleDialogOpen(false)}>
                {t("common.cancel")}
              </UiButton>
              <UiButton
                type="button"
                variant="primary"
                size="sm"
                disabled={isUpscalingVideo || !videoSource}
                onClick={() => void handleUpscaleVideo()}
              >
                {isUpscalingVideo ? t("nodeToolbar.videoUpscaleRunning") : t("canvas.generate")}
              </UiButton>
            </div>
          </div>
        </UiModal>
      )}

      {!isImageEdit && (
        <UiModal
          isOpen={isImageUpscaleDialogOpen}
          title={t("nodeToolbar.imageUpscale")}
          onClose={() => {
            setIsUpscaleModelPickerOpen(false);
            setIsImageUpscaleDialogOpen(false);
          }}
          widthClassName="w-[420px]"
        >
          <div className="space-y-3">
            <div>
              <span className="mb-1.5 block text-xs text-text-muted">{t("nodeToolbar.imageUpscaleModel")}</span>
              <div className="flex items-center gap-2">
                <span className="flex h-9 min-w-0 flex-1 items-center rounded-lg border border-white/10 bg-bg-dark/50 px-2.5 text-xs text-text-dark">
                  <span className="min-w-0 truncate">
                    {selectedUpscaleModel?.displayName ?? t("nodeToolbar.imageUpscaleNoModel")}
                  </span>
                </span>
                <UiButton
                  type="button"
                  variant="muted"
                  size="sm"
                  className="shrink-0"
                  onClick={() => setIsUpscaleModelPickerOpen((open) => !open)}
                >
                  {t("nodeToolbar.imageUpscaleChangeModel")}
                </UiButton>
              </div>
              {isUpscaleModelPickerOpen && (
                <div className="ui-scrollbar mt-2 max-h-52 space-y-1 overflow-y-auto rounded-lg border border-white/10 p-1">
                  {upscaleModelOptions.map((model) => {
                    const isActive = model.id === selectedUpscaleModel?.id;
                    return (
                      <button
                        key={model.id}
                        type="button"
                        onClick={() => {
                          setImageUpscaleModelId(model.id);
                          setIsUpscaleModelPickerOpen(false);
                        }}
                        className={`flex h-8 w-full items-center justify-between gap-2 rounded-md px-2 text-left text-xs transition-colors ${
                          isActive ? "bg-accent/20 text-text-dark" : "text-text-muted hover:bg-bg-dark"
                        }`}
                      >
                        <span className="min-w-0 truncate">{model.displayName}</span>
                        <span className="shrink-0 text-[11px] text-text-muted/70">{model.providerId}</span>
                      </button>
                    );
                  })}
                  {upscaleModelOptions.length === 0 && (
                    <p className="px-2 py-3 text-center text-xs text-text-muted/60">
                      {t("nodeToolbar.imageUpscaleNoModel")}
                    </p>
                  )}
                </div>
              )}
            </div>

            <div>
              <span className="mb-1.5 block text-xs text-text-muted">{t("nodeToolbar.imageUpscaleResolution")}</span>
              <div className="flex flex-wrap gap-1.5">
                {upscaleResolutionOptions.map((option) => {
                  const isActive = option.value === resolvedUpscaleResolution;
                  return (
                    <button
                      key={option.value}
                      type="button"
                      onClick={() => setImageUpscaleResolution(option.value)}
                      className={`h-7 rounded-full border px-3 text-xs transition-colors ${
                        isActive
                          ? "border-accent bg-accent/20 text-text-dark"
                          : "border-white/15 bg-bg-dark/60 text-text-muted hover:border-white/30"
                      }`}
                    >
                      {option.label}
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="flex justify-end gap-2 border-t border-white/10 pt-3">
              <UiButton type="button" variant="ghost" size="sm" onClick={() => setIsImageUpscaleDialogOpen(false)}>
                {t("common.cancel")}
              </UiButton>
              <UiButton
                type="button"
                variant="primary"
                size="sm"
                disabled={isUpscalingImage || !selectedUpscaleModel}
                onClick={() => void handleUpscaleImage()}
              >
                {isUpscalingImage ? t("nodeToolbar.imageUpscaleRunning") : t("canvas.generate")}
              </UiButton>
            </div>
          </div>
        </UiModal>
      )}
    </ReactFlowNodeToolbar>
  );
});

NodeActionToolbar.displayName = "NodeActionToolbar";
