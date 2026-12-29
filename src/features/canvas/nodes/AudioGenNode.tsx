import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { Handle, Position, useStore, useUpdateNodeInternals } from "@xyflow/react";
import { AudioLines, ChevronDown, Clapperboard, LoaderCircle, Music2, Play, Sparkles, Volume2 } from "lucide-react";
import { useTranslation } from "react-i18next";

import { generateMmxVoiceId } from "@/commands/minimaxVoice";
import { resolveSunoClipIdForSource } from "@/commands/ai";
import {
  describeSunoValidation,
  normalizeSunoOperation,
  SUNO_OPERATION_SPECS,
  sunoAudioUrlNodeField,
  sunoClipNodeField,
  validateSunoMusicInput,
} from "@/commands/sunoMusic";
import {
  AUDIO_NODE_DEFAULT_HEIGHT,
  AUDIO_NODE_DEFAULT_WIDTH,
  CANVAS_NODE_TYPES,
  DEFAULT_ASPECT_RATIO,
  EXPORT_RESULT_NODE_MIN_HEIGHT,
  EXPORT_RESULT_NODE_MIN_WIDTH,
  type AudioGenNodeData,
  type CanvasNodeType,
} from "@/features/canvas/domain/canvasNodes";
import { resolveMinEdgeFittedSize } from "@/features/canvas/application/imageNodeSizing";
import {
  isVideoMediaOutputPath,
  resolveAudioVideoOutputAspectRatio,
} from "@/features/canvas/application/mediaOutputKind";
import { resolveNodeDisplayName } from "@/features/canvas/domain/nodeDisplay";
import { canvasAiGateway } from "@/features/canvas/application/canvasServices";
import { resolveErrorContent, showErrorDialog } from "@/features/canvas/application/errorDialog";
import {
  CURRENT_RUNTIME_SESSION_ID,
  buildGenerationErrorReport,
  getRuntimeDiagnostics,
  type GenerationDebugContext,
} from "@/features/canvas/application/generationErrorReport";
import { recordGenerationOutcome } from "@/features/canvas/application/usageRecording";
import { useDebouncedNodeTextCommit } from "@/features/canvas/application/useDebouncedNodeTextCommit";
import {
  findReferenceTokens,
  insertReferenceToken,
  remapAudioReferenceTokens,
  remapImageReferenceTokens,
  remapVideoReferenceTokens,
  removeTextRange,
  resolveReferenceAwareDeleteRange,
} from "@/features/canvas/application/referenceTokenEditing";
import {
  AUDIO_FAMILY_LABEL_KEYS,
  AUDIO_FAMILY_ORDER,
  type AudioFamilyLayout,
  type AudioModelFamily,
  getAudioModel,
  getDefaultAudioModelId,
  getPreferredAudioModelId,
  isMusicKindModel,
  listAudioModels,
  resolveAudioFamilyLayout,
} from "@/features/canvas/models";
import type { AudioModelDefinition } from "@/features/canvas/models";
import { isApiKeylessProvider, JIMENG_CANVAS_CLI_PROVIDER_ID, JIMENG_NOVEL_CLI_PROVIDER_ID, RUNNINGHUB_CLI_PROVIDER_ID } from "@/features/canvas/models";
import { resolveModelPriceDisplay } from "@/features/canvas/pricing";
import { NodeHeader, NODE_HEADER_FLOATING_POSITION_CLASS } from "@/features/canvas/ui/NodeHeader";
import { NodePriceBadge } from "@/features/canvas/ui/NodePriceBadge";
import { NodeReferencePicker } from "@/features/canvas/ui/NodeReferencePicker";
import {
  PICKER_FALLBACK_ANCHOR,
  resolvePickerAnchor,
  type PickerAnchor,
} from "@/features/canvas/ui/nodeReferencePickerLayout";
import { resolveRecommendedApiPriceBadge } from "./nodePriceBadge";
import { AudioVoiceControls } from "./AudioVoiceControls";
import { JimengAudioPanel } from "./audio/JimengAudioPanel";
import { useJimengVoices } from "./audio/useJimengVoices";
import { MmxVoiceStudio, type MmxActiveCard } from "./audio/MmxVoiceStudio";
import { findMmxSystemVoice, shouldCaptureMmxVoicePreview } from "./audio/mmxVoiceLibrary";
import { SunoMusicStudio, type SunoClipCandidate } from "./audio/SunoMusicStudio";
import { useAudioPreview } from "./audio/useAudioPreview";
import { rememberVoice, resolveVoiceForModel } from "./audio/voiceMemory";
import { NodeResizeHandle } from "@/features/canvas/ui/NodeResizeHandle";
import { AudioViewerModal } from "@/features/canvas/ui/AudioViewerModal";
import { VideoViewerModal } from "@/features/canvas/ui/VideoViewerModal";
import { CanvasNodeImage } from "@/features/canvas/ui/CanvasNodeImage";
import { CanvasRefThumb } from "@/features/canvas/ui/CanvasRefThumb";
import { resolveImageDisplayUrl } from "@/features/canvas/application/imageData";
import { graphImageResolver } from "@/features/canvas/application/canvasServices";
import { readLiveInputText } from "@/features/canvas/application/liveInputText";
import { useCanvasInputGraph } from "@/features/canvas/application/useCanvasInputGraph";
import {
  buildUpstreamAudioTiles,
  audioSourceLabel,
  type UpstreamAudioTile,
} from "@/features/canvas/application/upstreamAudioTiles";
import {
  emptyAudioReferenceLimits,
  planJimengAudioReferences,
  resolveJimengAudioReferenceLimits,
} from "./audio/audioReferenceSupport";
import { useCanvasStore } from "@/stores/canvasStore";
import { useSettingsStore } from "@/stores/settingsStore";
import { registerNodeGenerationHandler } from "@/features/canvas/application/nodeGenerationRegistry";

/** React Flow 交给节点组件的 props —— 两个音频节点(AI 音频 / AI 音乐)共用。 */
export type AudioGenNodeProps = {
  id: string;
  data: AudioGenNodeData;
  selected?: boolean;
  width?: number;
  height?: number;
};

/**
 * 同一个组件被两个节点复用, 靠这两个字段区分身份。
 *
 * - `familyScope` 决定**接收哪批模型**: `voice`(默认)收语音, `music` 只收 Suno 那批。
 *   过滤放在组件内而不是各自复制一份组件, 是因为两边除了模型清单之外的一切
 *   (提交、轮询、错误报告、上游素材)都必须一模一样 —— 复制迟早漂移。
 * - `nodeType` 只用于默认标题与错误报告里的来源标识。
 */
type AudioGenNodeInternalProps = AudioGenNodeProps & {
  familyScope?: "voice" | "music";
  nodeType?: CanvasNodeType;
};

/**
 * 音频节点的画布尺寸 —— **所有音频页共用**。
 *
 * 默认尺寸对齐「AI 图片」节点(520×320)：音频节点原先的 620 高是按海螺三卡片量出来的，
 * 可那套卡片是**唯一**需要那么高的页面 —— 即梦 / Seed Audio 这类只有一排参数条的模型，
 * 620 高的节点下半截就是一大片空白。统一到 520×320 后，画布上「图片节点 / 音频节点」
 * 尺寸一致，扫一眼就知道它们处在同一层；三卡片页要更大时用户自己往下拖即可（内部本来就能滚）。
 *
 * 最小宽度仍钉在 520：提示词框的宽度 = 节点宽度 − 内边距，太窄会跟默认尺寸差得太多。
 * 最小高度跟默认高度一起降到 320（原先是 620）—— `resolvedHeight = max(MIN, height ?? DEFAULT)`
 * 会让最小值把默认值顶回去，两者必须一起改；已有节点保留自己的高度，不受影响。
 */
const AUDIO_GEN_NODE_MIN_WIDTH = 520;
const AUDIO_GEN_NODE_MIN_HEIGHT = 320;
const AUDIO_GEN_NODE_MAX_WIDTH = 900;
const AUDIO_GEN_NODE_MAX_HEIGHT = 1000;
const AUDIO_GEN_NODE_DEFAULT_WIDTH = 520;
const AUDIO_GEN_NODE_DEFAULT_HEIGHT = 320;
/**
 * 提示词框的高度。
 *
 * 它现在是 `flex-1`：吃掉控制条之外的全部剩余高度 —— 与「AI 图片」节点同一套算法。
 * 原先固定 196px 的那套(下面留一大块面板)只在 620 高的节点里成立；节点压到 320 后，
 * 固定高度会把参数区挤成一条缝，反过来让提示词长高才是对的。
 *
 * 下限 64 是「三行字」的高度，节点被拉到最小尺寸时仍能看到自己写了什么；
 * 上限 460 防止节点被拖得很高时提示词把参数区整块吞掉。
 */
const AUDIO_PROMPT_MIN_HEIGHT = 64;
const AUDIO_PROMPT_MAX_HEIGHT = 460;

/** 音乐时长(文档 metadata.music_length_ms, 示例 30000)。 */
const MUSIC_LENGTH_OPTIONS_MS = [15000, 30000, 60000, 120000] as const;

const KIND_ICON = {
  speech: Volume2,
  "sound-effects": AudioLines,
  music: Music2,
} as const;

type FamilyGroup = { family: AudioModelFamily; models: AudioModelDefinition[] };

type AudioReferencePickerItem =
  | { kind: "image"; index: number; label: string; source: string; displayUrl: string | null }
  | { kind: "audio" | "video"; index: number; label: string; source: string };

type AudioInputStripTile =
  | { key: string; kind: "image"; source: string; label: string; displayUrl: string | null; used: boolean }
  | { key: string; kind: "video"; source: string; label: string; used: boolean }
  | {
      key: string;
      kind: "audio";
      source: string;
      label: string;
      used: boolean;
      audioTile: UpstreamAudioTile;
    };

/**
 * 家族布局 → 音频类型。
 *
 * 抽成函数而不是内联三元: 内联写法即便显式标注联合类型, TS 也会用初始化表达式把它
 * 收窄成 `"music" | "speech"`, 于是下游所有 `audioKind === "sound-effects"` 会被判成
 * 恒假报 TS2367。函数返回类型不会被这么收窄。
 * 目前只有 speech / music 两种布局, 但价格计算、时长参数与错误报告都保留了音效分支,
 * 将来加音效家族时不用再改这里。
 */
function resolveNodeAudioKind(layout: AudioFamilyLayout): "speech" | "sound-effects" | "music" {
  return layout === "music" ? "music" : "speech";
}

/**
 * 提示词高亮层里的 `@图N` / `@视频N` / `@音频N`。
 *
 * 与「AI 图片 / AI 视频」节点同一套读法：token 文字保持透明（占位与光标位置都和输入框
 * 逐字对齐），上面盖一枚胶囊/缩略图。
 * - 图片：和 AI 图片节点一样显示行内缩略图，点击放大查看；
 * - 视频：蓝色胶囊（胶片图标 + 视频N），点击播放；
 * - 音频：蓝色胶囊（波形图标 + 素材名），点击试听。
 */
function renderPromptWithReferenceChips(
  prompt: string,
  counts: { image: number; audio: number; video: number },
  sources: { image: string[]; audio: string[]; video: string[] },
  resolveAudioLabel: (source: string, index: number) => string,
  handlers: {
    onImageClick: (source: string, index: number) => void;
    onAudioClick: (source: string, label: string) => void;
    onVideoClick: (source: string, label: string) => void;
  },
  hints: { image: string; audio: string; video: string },
): ReactNode {
  if (!prompt) {
    return " ";
  }

  const segments: ReactNode[] = [];
  let lastIndex = 0;
  for (const token of findReferenceTokens(prompt, counts.image, counts.audio, counts.video)) {
    const matchStart = token.start;
    const matchText = token.token;
    if (matchStart > lastIndex) {
      segments.push(<span key={`plain-${lastIndex}`}>{prompt.slice(lastIndex, matchStart)}</span>);
    }

    const refIndex = token.value - 1;
    if (token.kind === "image") {
      const source = sources.image[refIndex];
      if (source) {
        const label = `图${token.value}`;
        segments.push(
          <span
            key={`ref-${matchStart}`}
            className="pointer-events-auto relative z-0 cursor-zoom-in select-none text-transparent"
            title={`${label} · ${hints.image}`}
            onMouseDown={(event) => {
              event.preventDefault();
              event.stopPropagation();
            }}
            onClick={(event) => {
              event.stopPropagation();
              handlers.onImageClick(source, refIndex);
            }}
          >
            <span className="pointer-events-none relative -mr-5 inline-flex h-5 w-5 shrink-0 translate-x-1/2 align-middle items-center justify-center overflow-hidden rounded-md bg-accent/20 shadow-sm">
              <CanvasRefThumb source={source} alt={matchText} className="h-full w-full shrink-0 object-cover" />
            </span>
            {matchText}
          </span>,
        );
      } else {
        segments.push(
          <span key={`ref-${matchStart}`} className="relative z-0 text-transparent">
            {matchText}
          </span>,
        );
      }
      lastIndex = matchStart + matchText.length;
      continue;
    }

    if (token.kind === "video") {
      const source = sources.video[refIndex];
      if (source) {
        const label = `视频${token.value}`;
        segments.push(
          <span key={`ref-${matchStart}`} className="relative z-0 text-transparent">
            {matchText}
            <span
              title={`${label} · ${hints.video}`}
              className="pointer-events-auto absolute left-0 top-1/2 inline-flex h-[18px] max-w-full -translate-y-1/2 cursor-zoom-in items-center gap-0.5 overflow-hidden rounded-[5px] bg-accent px-1 text-[10px] font-medium leading-none text-white hover:opacity-85"
              onClick={(event) => {
                event.stopPropagation();
                handlers.onVideoClick(source, label);
              }}
              onMouseDown={(event) => event.stopPropagation()}
            >
              <Clapperboard className="h-3 w-3 shrink-0" />
              <span className="truncate">{label}</span>
            </span>
          </span>,
        );
      } else {
        segments.push(
          <span key={`ref-${matchStart}`} className="relative z-0 text-transparent">
            {matchText}
          </span>,
        );
      }
      lastIndex = matchStart + matchText.length;
      continue;
    }

    const source = sources.audio[refIndex];
    if (source) {
      const label = resolveAudioLabel(source, refIndex);
      segments.push(
        <span key={`ref-${matchStart}`} className="relative z-0 text-transparent">
          {matchText}
          <span
            title={`${label} · ${hints.audio}`}
            className="pointer-events-auto absolute left-0 top-1/2 inline-flex h-[18px] max-w-full -translate-y-1/2 cursor-zoom-in items-center gap-0.5 overflow-hidden rounded-[5px] bg-accent px-1 text-[10px] font-medium leading-none text-white hover:opacity-85"
            onClick={(event) => {
              event.stopPropagation();
              handlers.onAudioClick(source, label);
            }}
            onMouseDown={(event) => event.stopPropagation()}
          >
            <AudioLines className="h-3 w-3 shrink-0" />
            <span className="truncate">{label}</span>
          </span>
        </span>,
      );
    } else {
      // 没有对应素材（标记越界）— 保持普通透明文字，退格会整段删掉它。
      segments.push(
        <span key={`ref-${matchStart}`} className="relative z-0 text-transparent">
          {matchText}
        </span>,
      );
    }

    lastIndex = matchStart + matchText.length;
  }

  if (lastIndex < prompt.length) {
    segments.push(<span key={`plain-${lastIndex}`}>{prompt.slice(lastIndex)}</span>);
  }

  return segments;
}

/**
 * 错误报告里的「生成来源」标识 —— 让后台能区分请求是 AI 音频节点还是 AI 音乐节点发出的。
 *
 * 写成模块级纯函数(而不是组件内的常量): 它只依赖 props 里的 nodeType, 做成常量会被
 * `exhaustive-deps` 要求在 handleGenerate 的依赖里再加上一项, 徒增无谓的重建。
 */
function resolveGenerationSourceType(nodeType?: CanvasNodeType): "audioGen" | "musicGen" {
  return nodeType === CANVAS_NODE_TYPES.musicGen ? "musicGen" : "audioGen";
}

/**
 * 右上角的模型家族选择器。
 *
 * 之前模型选择藏在节点主体里, 而且只有「一个模型」，看不出家族归属。现在:
 *   - 位置统一到右上角(与图片/视频节点一致);
 *   - 选的是**家族**(MINIMAX / indexTTS / ChatGPT / Gemini / 豆包 / ElevenLabs / Suno),
 *     选完主体就切换成该家族专属的 UI 排布;
 *   - 家族内还有多个具体模型时, 由各家族面板自己的下拉再选。
 */
function AudioFamilyPicker({
  groups,
  value,
  onChange,
  label,
}: {
  groups: FamilyGroup[];
  value: AudioModelFamily;
  onChange: (family: AudioModelFamily) => void;
  label: string;
}) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const { t } = useTranslation();

  useEffect(() => {
    const handleOutside = (event: MouseEvent) => {
      if (rootRef.current?.contains(event.target as globalThis.Node)) return;
      setOpen(false);
    };
    document.addEventListener("mousedown", handleOutside, true);
    return () => document.removeEventListener("mousedown", handleOutside, true);
  }, []);

  return (
    <div ref={rootRef} className="relative">
      <button
        type="button"
        className="nodrag flex h-6 max-w-[190px] items-center gap-1 rounded border border-border-dark bg-bg-dark px-1.5 text-[11px] text-text-dark"
        onClick={(event) => {
          event.stopPropagation();
          setOpen((current) => !current);
        }}
        onMouseDown={(event) => event.stopPropagation()}
        aria-label={label}
        title={label}
      >
        <span className="min-w-0 truncate">{t(AUDIO_FAMILY_LABEL_KEYS[value])}</span>
        <ChevronDown className={`h-3 w-3 shrink-0 transition-transform ${open ? "rotate-180" : ""}`} />
      </button>
      {open && (
        <div
          className="nodrag nowheel absolute right-0 top-[calc(100%+4px)] z-30 w-[210px] rounded-lg border border-[rgba(255,255,255,0.16)] bg-surface-dark p-1 shadow-xl"
          onMouseDown={(event) => event.stopPropagation()}
          onWheelCapture={(event) => event.stopPropagation()}
        >
          {groups.map((group) => (
            <button
              key={group.family}
              type="button"
              className={`flex h-7 w-full items-center justify-between gap-2 rounded px-2 text-left text-[11px] transition-colors ${
                group.family === value
                  ? "bg-accent/20 text-text-dark"
                  : "text-text-muted hover:bg-white/5 hover:text-text-dark"
              }`}
              onClick={(event) => {
                event.stopPropagation();
                onChange(group.family);
                setOpen(false);
              }}
            >
              <span className="truncate">{t(AUDIO_FAMILY_LABEL_KEYS[group.family])}</span>
              <span className="shrink-0 text-[10px] opacity-70">{group.models.length}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

/**
 * AI 音频生成节点。
 *
 * 结构(2026-09-20 起):
 *   右上角 = 模型家族选择器  →  主体按家族渲染专属排布
 *   - MINIMAX  : 三卡片工作室(音色克隆 / 音色设计 / 语音合成), 见 MmxVoiceStudio
 *   - indexTTS : 声线参考 / 语气参考（RunningHub 双样音工作流）
 *   - ChatGPT / Gemini / 豆包 / ElevenLabs : 音色 + 情绪 + 输出格式
 *   - Suno     : 风格 + 歌词 + 时长
 *
 * 上一版是「按创作模式分页」(声音克隆/文字转语音/音乐创作) 并让所有平台共用一套字段,
 * 结果是给 OpenAI 显示「上传克隆样音」、给 Suno 显示「情绪强度」。按家族分页后,
 * 每个家族只出现自己真正支持的控件。
 *
 * 2026-12 起 Suno 整块搬到「AI 音乐」节点, 这里通过 `familyScope` 只收语音模型;
 * AI 音乐节点是本组件的另一种挂载方式(`MusicGenNode`), 不是第二份实现。
 */
export const AudioGenNode = memo(function AudioGenNode({
  id,
  data,
  selected,
  width,
  height,
  familyScope = "voice",
  nodeType,
}: AudioGenNodeInternalProps) {
  const { t, i18n } = useTranslation();
  const updateNodeInternals = useUpdateNodeInternals();
  const addNode = useCanvasStore((state) => state.addNode);
  const addEdge = useCanvasStore((state) => state.addEdge);
  const updateNodeData = useCanvasStore((state) => state.updateNodeData);
  const updateNodeSize = useCanvasStore((state) => state.updateNodeSize);
  const findNodePosition = useCanvasStore((state) => state.findNodePosition);
  const openImageViewer = useCanvasStore((state) => state.openImageViewer);
  const apiKeys = useSettingsStore((state) => state.apiKeys);
  const customApis = useSettingsStore((state) => state.customApis);
  const saveVoiceProfile = useSettingsStore((state) => state.saveVoiceProfile);
  const saveSystemVoicePreview = useSettingsStore((state) => state.saveSystemVoicePreview);
  const rememberLastVoice = useSettingsStore((state) => state.rememberLastVoice);
  const voiceProfiles = useSettingsStore((state) => state.voiceProfiles);
  const sunoPersonas = useSettingsStore((state) => state.sunoPersonas);
  const saveSunoPersona = useSettingsStore((state) => state.saveSunoPersona);
  const removeSunoPersona = useSettingsStore((state) => state.removeSunoPersona);
  const showNodePrice = useSettingsStore((state) => state.showNodePrice);
  const priceDisplayCurrencyMode = useSettingsStore((state) => state.priceDisplayCurrencyMode);
  const usdToCnyRate = useSettingsStore((state) => state.usdToCnyRate);
  const preferDiscountedPrice = useSettingsStore((state) => state.preferDiscountedPrice);
  const grsaiCreditTierId = useSettingsStore((state) => state.grsaiCreditTierId);

  const [isGenerating, setIsGenerating] = useState(false);
  const [activeCard, setActiveCard] = useState<MmxActiveCard>(null);
  const [cardMessage, setCardMessage] = useState<
    Partial<Record<"clone" | "design" | "speech", { tone: "error" | "success"; text: string }>>
  >({});
  const [error, setError] = useState<string | null>(null);
  /** Suno 音乐页正在跑哪个动作 —— 让「生成」和「AI 写词」各自只转自己的圈。 */
  const [sunoAction, setSunoAction] = useState<"generate" | "lyrics" | "persona" | null>(null);
  const [sunoMessage, setSunoMessage] = useState<{ tone: "error" | "success"; text: string } | undefined>();
  /** 底部控制条当前展开的菜单（模型 / 场景 / 音色），同一时刻只开一个。 */
  const [openControlMenu, setOpenControlMenu] = useState<null | "model" | "scenario" | "voice">(null);
  const [voiceQuery, setVoiceQuery] = useState("");
  const rootRef = useRef<HTMLDivElement>(null);
  const promptRef = useRef<HTMLTextAreaElement>(null);
  const promptHighlightRef = useRef<HTMLDivElement>(null);
  /** 插入 / 删除 `@音频N` 后要在 layout 阶段复位的光标与滚动位置。 */
  const pendingPromptCaretRef = useRef<{ cursor: number; scrollTop: number | null } | null>(null);
  /** `@` 候选面板（上游音频）的锚点与光标位置。 */
  const [showReferencePicker, setShowReferencePicker] = useState(false);
  const [pickerCursor, setPickerCursor] = useState<number | null>(null);
  const [pickerActiveIndex, setPickerActiveIndex] = useState(0);
  const [pickerAnchor, setPickerAnchor] = useState<PickerAnchor>(PICKER_FALLBACK_ANCHOR);
  /**
   * 画布缩放 —— `@` 候选面板的锚点换算要按它折算（与图片/视频节点同一套）。
   * 用 useStore 选择器而不是 useViewport：后者在平移画布时也会触发重渲染。
   */
  const zoom = useStore((state) => state.transform[2]);
  const [promptDraft, setPromptDraft] = useState(() => data.prompt ?? "");
  const promptDraftRef = useRef(promptDraft);
  const { cancelCommit, flushCommit, scheduleCommit } = useDebouncedNodeTextCommit({
    nodeId: id,
    field: "prompt",
    valueRef: promptDraftRef,
    updateNodeData,
  });

  /** 点节点外面关掉控制条菜单（和画布上其他弹层同一套：捕获阶段监听，先于画布拖拽）。 */
  useEffect(() => {
    if (!openControlMenu) return;
    const handlePointerDown = (event: MouseEvent) => {
      if (rootRef.current?.contains(event.target as Node)) return;
      setOpenControlMenu(null);
    };
    document.addEventListener("mousedown", handlePointerDown, true);
    return () => document.removeEventListener("mousedown", handlePointerDown, true);
  }, [openControlMenu]);

  // 模型定义直接从平台配置生成。必须 memo: `listAudioModels()` 每次返回新数组,
  // 裸调用会让下游 useMemo 每次渲染都判定为「变了」。
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const models = useMemo(() => listAudioModels(), [customApis]);

  /**
   * 本节点能用的模型 —— 语音节点与音乐节点的**唯一分歧**。
   *
   * 分界按「是不是音乐模型」(`audioKind === "music"`)而不是按家族名: 家族名把所有
   * 名字里带 `music` 的模型都算成 `suno`, 按家族切会让 AI 音频里留下一个叫
   * 「Suno 音乐」、内容却是字子动画的分组。表单渲染哪一套另由 `showsSunoStudio`
   * 按**协议**决定(见下)。
   */
  const scopedModels = useMemo(
    () => models.filter((model) => isMusicKindModel(model) === (familyScope === "music")),
    [familyScope, models],
  );

  /** 家族分组 —— 只保留真正有模型的家族, 顺序按 AUDIO_FAMILY_ORDER。 */
  const familyGroups = useMemo<FamilyGroup[]>(() => {
    const buckets = new Map<AudioModelFamily, AudioModelDefinition[]>();
    for (const model of scopedModels) {
      const family = model.family ?? "other";
      const bucket = buckets.get(family);
      if (bucket) bucket.push(model);
      else buckets.set(family, [model]);
    }
    return AUDIO_FAMILY_ORDER.filter((family) => buckets.has(family)).map((family) => ({
      family,
      models: buckets.get(family) ?? [],
    }));
  }, [scopedModels]);

  const storedFamily = (typeof data.audioFamily === "string" ? data.audioFamily : "") as AudioModelFamily | "";
  const family = familyGroups.some((group) => group.family === storedFamily)
    ? (storedFamily as AudioModelFamily)
    : (familyGroups[0]?.family ?? "other");
  /**
   * 音乐节点**恒定**按音乐布局渲染: 它收的本来就是音乐模型, 而万一一个都没配置
   * (用户还没接入任何音乐平台), 家族会退化成 `other` —— 那时若跟着家族走就会
   * 渲染出一张 TTS 面板, 与节点名字对不上。语音节点仍按家族走。
   */
  const layout =
    familyScope === "music" ? ("music" as AudioFamilyLayout) : resolveAudioFamilyLayout(family);
  const familyModels = useMemo(
    () => familyGroups.find((group) => group.family === family)?.models ?? [],
    [family, familyGroups],
  );

  const selectedModelFromData = getAudioModel(data.model) ?? getAudioModel(getPreferredAudioModelId() || getDefaultAudioModelId());
  /** 家族内的当前模型: 数据里的那个若属于本家族就用它, 否则退回本家族第一个。 */
  const selectedModel = useMemo(() => {
    const inFamily = familyModels.find((model) => model.id === selectedModelFromData?.id);
    return inFamily ?? familyModels[0];
  }, [familyModels, selectedModelFromData?.id]);

  const audioKind = resolveNodeAudioKind(layout);
  const KindIcon = KIND_ICON[audioKind] ?? Volume2;
  const resolvedNodeType = nodeType ?? CANVAS_NODE_TYPES.audioGen;
  const title = useMemo(() => resolveNodeDisplayName(resolvedNodeType, data), [data, resolvedNodeType]);

  /**
   * 顶部模型下拉的分组。
   *
   * 按**平台**分组而不是按家族：家族是内部概念（`other` / `mmx` / `suno`），
   * 用户认的是「即梦画布 CLI」「RunningHub」「我自己的中转站」。
   */
  const modelOptionGroups = useMemo(() => {
    const buckets = new Map<string, { label: string; models: AudioModelDefinition[] }>();
    for (const model of scopedModels) {
      const label =
        model.providerId === JIMENG_CANVAS_CLI_PROVIDER_ID
          ? "即梦画布 CLI"
          : model.providerId === JIMENG_NOVEL_CLI_PROVIDER_ID
            ? "即梦短剧 CLI"
            : model.providerId === RUNNINGHUB_CLI_PROVIDER_ID
            ? "RunningHub"
            : (customApis.find((api) => api.id === model.providerId.replace(/^custom:/, ""))?.name ?? "自定义平台");
      const bucket = buckets.get(label);
      if (bucket) bucket.models.push(model);
      else buckets.set(label, { label, models: [model] });
    }
    return [...buckets.values()];
  }, [customApis, scopedModels]);

  const isMmxStudio = layout === "mmx-studio";
  /**
   * 即梦模型档案 —— 有它就渲染 CLI 那套参数（场景 / 音色 / 时长），
   * 不走 `AudioVoiceControls`（那套是 HTTP body 平台的形状）。
   */
  const jimengProfile = selectedModel?.jimengAudio;
  /**
   * 提示词框恒为 `flex-1`（见 AUDIO_PROMPT_MIN_HEIGHT 的说明）。
   *
   * 原先这里按 `jimengProfile.duration` 分两种高度：即梦语音页长高、其余页固定 196。
   * 节点默认尺寸压到 320 之后这层分支失去意义 —— 两种页面的提示词都该吃掉剩余高度，
   * 参数区留给自己的内部滚动。
   */
  const jimengScenarioValue =
    typeof data.jimengScenario === "string" && data.jimengScenario
      ? data.jimengScenario
      : (jimengProfile?.scenarios?.[0]?.value ?? "");
  /** 当前场景是否必须挑音色（Seed Audio 的「文本朗读」是，全能配音不是）。 */
  const jimengNeedsVoice = Boolean(
    jimengProfile?.scenarios?.find((item) => item.value === jimengScenarioValue)?.needsVoice,
  );
  /** 音色下拉是否出现：模型自带音色库，或当前场景要求音色。 */
  const jimengVoiceEnabled = Boolean(jimengProfile && (jimengProfile.supportsVoice || jimengNeedsVoice));
  const {
    voices: jimengVoices,
    loading: jimengVoicesLoading,
    error: jimengVoiceError,
  } = useJimengVoices(
    jimengProfile?.model ?? "",
    jimengVoiceEnabled,
    selectedModel?.providerId,
  );
  /**
   * 这个模型提交时**必须**带音色。
   *
   * 1.5.0 起纯 TTS 模型的 `--voice-id` 变成 required（`requiresVoice`），
   * Seed Audio 只有「文本朗读」场景必填。不满足时不该让用户点得下去 ——
   * 平台只会回一句泛化参数错误，而节点已经建好、日志里也看不出漏了什么。
   */
  const jimengRequiresVoice = Boolean(jimengProfile && (jimengProfile.requiresVoice || jimengNeedsVoice));

  /**
   * 名册到手后自动补一个默认音色。
   *
   * 必填字段却留空 = 用户必须先去翻 143 条音色才能生成，而绝大多数人第一句就是想先试一下。
   * 只在**没有值**时补第一个，用户选过的绝不动。
   */
  useEffect(() => {
    if (!jimengRequiresVoice) return;
    if (typeof data.jimengVoiceId === "string" && data.jimengVoiceId) return;
    const first = jimengVoices[0];
    if (!first) return;
    updateNodeData(id, { jimengVoiceId: first.voiceId, voice: first.voiceId });
  }, [data.jimengVoiceId, id, jimengRequiresVoice, jimengVoices, updateNodeData]);
  /** 音乐家族里走 Suno 协议的模型(知鸟的 `music`)。协议标记与链路层同源。 */
  const isSunoMusic = selectedModel?.musicProtocol === "suno";
  /**
   * 是否渲染 Suno 那张表单 —— 按**协议**判, 不是按节点身份。
   *
   * AI 音乐节点同样可能装着通用音乐模型(字子动画 `music-2.6`: 只有歌词 + 时长),
   * 那种情况要走下面的通用音乐面板。唯一例外是模型清单为空(还没接平台的音乐节点):
   * 这时仍渲染 Suno 表单 —— 空表单至少说明「这里该放的是音乐」, 掉回 TTS 面板才叫误导。
   */
  const showsSunoStudio = Boolean(isSunoMusic) || (familyScope === "music" && !selectedModel);
  const sunoOperationOptions = selectedModel?.sunoSupportedOperations;
  const effectiveSunoOperation =
    typeof data.sunoOperation === "string" && (!sunoOperationOptions || sunoOperationOptions.includes(data.sunoOperation))
      ? data.sunoOperation
      : (sunoOperationOptions?.[0] ?? "generate");
  const resolvedWidth = Math.max(
    AUDIO_GEN_NODE_MIN_WIDTH,
    Math.round(width ?? AUDIO_GEN_NODE_DEFAULT_WIDTH),
  );

  /**
   * 上游连进来的音频素材（含节点名 / Suno clip id）。
   *
   * 走 `useCanvasInputGraph` 而不是直接订阅 `nodes`：它只在**输入图真的变了**（连线、增删、
   * 音频节点的 sourcePath 变化）时重算，拖拽节点不会连带整棵子树重渲染。
   *
   * 以前这块完全不存在 —— 上游连了音频，节点上没有任何显示，用户既不知道连上没有，
   * 也没法点开确认是哪一个。
   */
  const { nodes: inputNodes, edges: inputEdges } = useCanvasInputGraph();
  const upstreamAudioTiles = useMemo(() => {
    const sources = graphImageResolver.collectInputAudio(id, inputNodes, inputEdges);
    return buildUpstreamAudioTiles(sources, inputNodes);
  }, [id, inputEdges, inputNodes]);
  /**
   * 上游连进来的图片 / 视频素材。
   *
   * 以前音频节点只收音频：上游连了视频（如 Seed Audio 1.5 全能配音的参考视频）或图片，
   * 提示词里按 `@` 什么候选都没有。现在和 AI 图片 / AI 视频节点一样统一收集，
   * 再由当前模型场景的参考规格决定哪些可以 @、哪些会真正提交。
   */
  const upstreamImages = useMemo(
    () => graphImageResolver.collectInputImages(id, inputNodes, inputEdges),
    [id, inputEdges, inputNodes],
  );
  const upstreamVideos = useMemo(
    () => graphImageResolver.collectInputVideos(id, inputNodes, inputEdges),
    [id, inputEdges, inputNodes],
  );
  const upstreamImageViewerList = useMemo(
    () =>
      upstreamImages
        .map((source) => resolveImageDisplayUrl(source))
        .filter((url): url is string => Boolean(url)),
    [upstreamImages],
  );
  /**
   * 当前模型 / 场景能接收的参考素材上限。
   *
   * 即梦模型按档案里的场景规格（Seed Audio 1.5 全能配音：图 1 / 音频 6 / 视频 1）；
   * 其它家族维持既有行为 —— 只允许 @ 上游音频（HTTP 音频接口没有图片/视频参考字段）。
   */
  const referenceLimits = useMemo(() => {
    if (jimengProfile) {
      return resolveJimengAudioReferenceLimits(jimengProfile, jimengScenarioValue);
    }
    return { ...emptyAudioReferenceLimits(), audio: Number.POSITIVE_INFINITY };
  }, [jimengProfile, jimengScenarioValue]);
  /** 提示词 token 识别 / 胶囊渲染 / 原子退格使用的有效参考数量。 */
  const referenceCounts = useMemo(
    () => ({
      image: referenceLimits.image > 0 ? upstreamImages.length : 0,
      audio: referenceLimits.audio > 0 ? upstreamAudioTiles.length : 0,
      video: referenceLimits.video > 0 ? upstreamVideos.length : 0,
    }),
    [referenceLimits, upstreamAudioTiles.length, upstreamImages.length, upstreamVideos.length],
  );
  /** 输入素材条：图片 / 视频 / 音频都在这里显示，一眼确认上游到底连了什么。 */
  const inputStripTiles = useMemo<AudioInputStripTile[]>(
    () => [
      ...upstreamImages.map((source, index) => ({
        key: `image-${source}`,
        kind: "image" as const,
        source,
        label: `图${index + 1}`,
        displayUrl: resolveImageDisplayUrl(source) || null,
        used: referenceLimits.image > 0,
      })),
      ...upstreamVideos.map((source, index) => ({
        key: `video-${source}`,
        kind: "video" as const,
        source,
        label: `视频${index + 1}`,
        used: referenceLimits.video > 0,
      })),
      ...upstreamAudioTiles.map((tile) => ({
        key: `audio-${tile.source}`,
        kind: "audio" as const,
        source: tile.source,
        label: tile.label,
        used: referenceLimits.audio > 0,
        audioTile: tile,
      })),
    ],
    [referenceLimits, upstreamAudioTiles, upstreamImages, upstreamVideos],
  );
  /**
   * 上游接入的文本 —— 与 AI 视频节点同一套行为：
   * 提示词框底部以灰色只读行回显，生成时拼在提示词后面一起送出去。
   *
   * 以前音频节点只认音频输入，连一条文本过来既不显示也不参与生成，用户会以为
   * 「连上了但没生效」。文本节点的编辑是防抖提交的，所以生成那一刻再用
   * `readLiveInputText` 现取一次，不用这里的渲染期快照。
   */
  const inputText = useMemo(
    () => graphImageResolver.collectInputText(id, inputNodes, inputEdges),
    [id, inputEdges, inputNodes],
  );
  /** 点开输入素材的试听弹窗（自带 portal，见 `AudioViewerModal`）。 */
  const [inputAudioPreview, setInputAudioPreview] = useState<{ url: string; title: string } | null>(null);
  const [inputVideoPreview, setInputVideoPreview] = useState<{ url: string; title: string } | null>(null);

  // ---------------------------------------------------------------------
  // 提示词里的 @图N / @视频N / @音频N 引用 —— 与「AI 图片」节点同一套交互
  // ---------------------------------------------------------------------
  /**
   * 上游音频地址列表。
   *
   * 它是**引用序号的唯一依据**：`@音频1` 对应第 1 条连线进来的音频，与提交时的
   * 参考顺序同源。所以候选面板、胶囊标签、断连后的重映射都必须读这一份。
   */
  const upstreamAudioSources = useMemo(
    () => upstreamAudioTiles.map((tile) => tile.source),
    [upstreamAudioTiles],
  );
  /** 胶囊上的素材名：优先上游节点的标题，其次文件名，最后才退回「音频N」。 */
  const resolveAudioLabel = useCallback(
    (source: string, index: number) => {
      const match = upstreamAudioTiles.find((tile) => tile.source === source);
      return match?.label || audioSourceLabel(source) || `音频${index + 1}`;
    },
    [upstreamAudioTiles],
  );
  /** `@` 候选：按当前场景能力汇总图片 / 音频 / 视频。 */
  const referencePickerItems = useMemo<AudioReferencePickerItem[]>(
    () => [
      ...(referenceLimits.image > 0
        ? upstreamImages.map((source, index) => ({
            kind: "image" as const,
            index,
            label: `图${index + 1}`,
            source,
            displayUrl: resolveImageDisplayUrl(source) || null,
          }))
        : []),
      ...(referenceLimits.audio > 0
        ? upstreamAudioTiles.map((tile, index) => ({
            kind: "audio" as const,
            index,
            label: tile.label,
            source: tile.source,
          }))
        : []),
      ...(referenceLimits.video > 0
        ? upstreamVideos.map((source, index) => ({
            kind: "video" as const,
            index,
            label: `视频${index + 1}`,
            source,
          }))
        : []),
    ],
    [referenceLimits, upstreamAudioTiles, upstreamImages, upstreamVideos],
  );

  /**
   * 插入 `@图N` / `@视频N` / `@音频N`。
   *
   * 与图片节点同样的三件小事：优先用按 `@` 那一刻记下的光标（而不是「文末」）、
   * 先吃掉光标前多余的 `@`（否则会插出 `@@视频1`）、插完把光标停在标记之后。
   */
  const insertReference = useCallback(
    (pickerIndex: number) => {
      const item = referencePickerItems[pickerIndex];
      if (!item) return;
      const marker =
        item.kind === "image"
          ? `@图${item.index + 1}`
          : item.kind === "video"
            ? `@视频${item.index + 1}`
            : `@音频${item.index + 1}`;
      let basePrompt = promptDraftRef.current;
      let baseCursor = pickerCursor ?? promptRef.current?.selectionStart ?? basePrompt.length;
      const trimmedBefore = basePrompt.slice(0, baseCursor).replace(/\s+$/, "");
      if (trimmedBefore.endsWith("@")) {
        const atIndex = trimmedBefore.length - 1;
        basePrompt = basePrompt.slice(0, atIndex) + basePrompt.slice(atIndex + 1);
        baseCursor = atIndex;
      }
      const { nextText, nextCursor } = insertReferenceToken(basePrompt, baseCursor, marker);
      pendingPromptCaretRef.current = { cursor: nextCursor, scrollTop: promptRef.current?.scrollTop ?? 0 };
      promptDraftRef.current = nextText;
      setPromptDraft(nextText);
      cancelCommit();
      updateNodeData(id, { prompt: nextText });
      setShowReferencePicker(false);
      setPickerCursor(null);
      setPickerActiveIndex(0);
    },
    [cancelCommit, id, pickerCursor, referencePickerItems, updateNodeData],
  );

  /** 高亮层要跟着输入框一起滚 —— 两层差一个像素就会看出重影。 */
  const syncPromptHighlightScroll = useCallback(() => {
    if (!promptRef.current || !promptHighlightRef.current) return;
    promptHighlightRef.current.scrollTop = promptRef.current.scrollTop;
    promptHighlightRef.current.scrollLeft = promptRef.current.scrollLeft;
  }, []);

  /**
   * 插入 / 删除引用 token 后，光标与视图必须停在原处。
   *
   * 受控 textarea 的 value 一变，浏览器会把选区丢到文末、把视图滚到最后一行；
   * 这里记下操作前的光标与 scrollTop，在 layout 阶段（浏览器绘制前）写回。
   */
  useLayoutEffect(() => {
    const pending = pendingPromptCaretRef.current;
    const textarea = promptRef.current;
    if (!pending || !textarea) return;
    textarea.focus();
    textarea.setSelectionRange(pending.cursor, pending.cursor);
    if (pending.scrollTop !== null) {
      textarea.scrollTop = pending.scrollTop;
      syncPromptHighlightScroll();
      pending.scrollTop = null;
    }
  });

  /**
   * 提示词键盘交互：`@` 开候选、候选里上下键 + 回车选中、`@音频N` 整段删除。
   *
   * 引用标记是**原子内容** —— 逐字退格会把它拆成「@音频」+「1」，既不再是引用、
   * 也让用户以为删不掉。所以命中 token 时整段删。
   */
  const handlePromptKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
      // 只要用户开始敲键盘，就由浏览器接管光标，不再回钉插入位置。
      pendingPromptCaretRef.current = null;
      const currentPrompt = promptDraftRef.current;

      if (event.key === "Backspace" || event.key === "Delete") {
        const selectionStart = event.currentTarget.selectionStart ?? currentPrompt.length;
        const selectionEnd = event.currentTarget.selectionEnd ?? selectionStart;
        const deleteRange = resolveReferenceAwareDeleteRange(
          currentPrompt,
          selectionStart,
          selectionEnd,
          event.key === "Backspace" ? "backward" : "forward",
          referenceCounts.image,
          referenceCounts.audio,
          referenceCounts.video,
        );
        if (deleteRange) {
          event.preventDefault();
          const { nextText, nextCursor } = removeTextRange(currentPrompt, deleteRange);
          pendingPromptCaretRef.current = { cursor: nextCursor, scrollTop: promptRef.current?.scrollTop ?? 0 };
          promptDraftRef.current = nextText;
          setPromptDraft(nextText);
          cancelCommit();
          updateNodeData(id, { prompt: nextText });
          return;
        }
      }

      if (showReferencePicker && referencePickerItems.length > 0) {
        if (event.key === "ArrowDown") {
          event.preventDefault();
          setPickerActiveIndex((current) => (current + 1) % referencePickerItems.length);
          return;
        }
        if (event.key === "ArrowUp") {
          event.preventDefault();
          setPickerActiveIndex(
            (current) => (current + referencePickerItems.length - 1) % referencePickerItems.length,
          );
          return;
        }
        if (event.key === "Enter") {
          event.preventDefault();
          insertReference(pickerActiveIndex);
          return;
        }
        if (event.key === "Escape") {
          event.preventDefault();
          setShowReferencePicker(false);
          setPickerCursor(null);
          return;
        }
      }

      const isAtKey = event.key === "@" || (event.shiftKey && event.code === "Digit2");
      if (isAtKey && !event.ctrlKey && !event.metaKey && !event.altKey && referencePickerItems.length > 0) {
        event.preventDefault();
        const cursor = event.currentTarget.selectionStart ?? promptDraftRef.current.length;
        setPickerAnchor(resolvePickerAnchor(rootRef.current, event.currentTarget, cursor, zoom));
        setPickerCursor(cursor);
        setPickerActiveIndex(0);
        setShowReferencePicker(true);
      }
    },
    [
      cancelCommit,
      id,
      insertReference,
      pickerActiveIndex,
      referenceCounts,
      referencePickerItems,
      showReferencePicker,
      updateNodeData,
      zoom,
    ],
  );

  /** 点节点外部关闭 `@` 候选面板（与底部控制条菜单同一套捕获阶段监听）。 */
  useEffect(() => {
    if (!showReferencePicker) return;
    const handleOutside = (event: MouseEvent) => {
      if (rootRef.current?.contains(event.target as Node)) return;
      setShowReferencePicker(false);
      setPickerCursor(null);
    };
    document.addEventListener("mousedown", handleOutside, true);
    return () => document.removeEventListener("mousedown", handleOutside, true);
  }, [showReferencePicker]);

  /**
   * 上游音频断连 / 换序时，提示词里的 `@音频N` 要跟着改名或删掉。
   *
   * 判据与图片节点一致：**只处理「来源集合是上一次的子集」**。出现陌生来源说明
   * 某条素材被原地改写成了另一个地址（资源落盘、资产库对齐），那是「同一段音频换了个
   * 身份」，不是断连 —— 此时一个标记都不动，否则用户的提示词会被无声清空。
   */
  const previousAudioSourcesRef = useRef(upstreamAudioSources);
  useEffect(() => {
    const previous = previousAudioSourcesRef.current;
    previousAudioSourcesRef.current = upstreamAudioSources;
    if (previous === upstreamAudioSources || previous.length === 0) return;
    if (!upstreamAudioSources.every((source) => previous.includes(source))) return;
    const next = remapAudioReferenceTokens(promptDraftRef.current, previous, upstreamAudioSources);
    if (next === promptDraftRef.current) return;
    promptDraftRef.current = next;
    setPromptDraft(next);
    cancelCommit();
    updateNodeData(id, { prompt: next });
  }, [cancelCommit, id, upstreamAudioSources, updateNodeData]);

  /** 上游图片 / 视频断连或换序时，同样同步 `@图N` / `@视频N`（判据与音频一致）。 */
  const previousImageSourcesRef = useRef(upstreamImages);
  useEffect(() => {
    const previous = previousImageSourcesRef.current;
    previousImageSourcesRef.current = upstreamImages;
    if (previous === upstreamImages || previous.length === 0) return;
    if (!upstreamImages.every((source) => previous.includes(source))) return;
    const next = remapImageReferenceTokens(promptDraftRef.current, previous, upstreamImages);
    if (next === promptDraftRef.current) return;
    promptDraftRef.current = next;
    setPromptDraft(next);
    cancelCommit();
    updateNodeData(id, { prompt: next });
  }, [cancelCommit, id, upstreamImages, updateNodeData]);

  const previousVideoSourcesRef = useRef(upstreamVideos);
  useEffect(() => {
    const previous = previousVideoSourcesRef.current;
    previousVideoSourcesRef.current = upstreamVideos;
    if (previous === upstreamVideos || previous.length === 0) return;
    if (!upstreamVideos.every((source) => previous.includes(source))) return;
    const next = remapVideoReferenceTokens(promptDraftRef.current, previous, upstreamVideos);
    if (next === promptDraftRef.current) return;
    promptDraftRef.current = next;
    setPromptDraft(next);
    cancelCommit();
    updateNodeData(id, { prompt: next });
  }, [cancelCommit, id, upstreamVideos, updateNodeData]);

  /**
   * Suno 的「源 clip」候选 —— 只有带 clip id 的输入才能当续写/翻唱/分离/出片的源。
   *
   * 直接从上面的素材条目派生，不再单独扫一遍连线：两处各算一次迟早会不一致
   * （界面上能看到、下拉里却没有）。注意**普通音频不在这个列表里** ——
   * 它们走 `upload_cover` 的「源音频」下拉（`audioCandidates` = 全部素材条目）。
   */
  const sunoClipCandidates = useMemo<SunoClipCandidate[]>(() => {
    const seen = new Set<string>();
    const candidates: SunoClipCandidate[] = [];
    for (const tile of upstreamAudioTiles) {
      // 同一段音频可能被两个节点指向（组内复制过），clip id 相同就必须去重 ——
      // 否则下拉里两个 option 同 key，React 会警告、选中态也会错乱。
      if (!tile.clipId || seen.has(tile.clipId)) continue;
      seen.add(tile.clipId);
      candidates.push({ clipId: tile.clipId, label: tile.label });
    }
    return candidates;
  }, [upstreamAudioTiles]);

  const voice = (typeof data.voice === "string" && data.voice.trim()) || "";
  const voiceProfileId =
    typeof data.voiceProfileId === "string" && data.voiceProfileId.trim() ? data.voiceProfileId : undefined;
  const referenceAudio =
    typeof data.referenceAudio === "string" && data.referenceAudio.trim() ? data.referenceAudio : undefined;
  const indexTtsSecondReferenceAudio =
    typeof data.indexTtsSecondReferenceAudio === "string" && data.indexTtsSecondReferenceAudio.trim()
      ? data.indexTtsSecondReferenceAudio
      : undefined;
  const storedIndexTtsLanguage = typeof data.indexTtsLanguage === "string" ? data.indexTtsLanguage.toUpperCase() : "";
  const indexTtsLanguage = ["ZH", "EN", "JA", "ES", "AR"].includes(storedIndexTtsLanguage)
    ? storedIndexTtsLanguage
    : "ZH";
  const indexTtsMode = data.indexTtsMode === "polyphone" ? "polyphone" : "emotion-reference";
  const indexTtsPronunciation = typeof data.indexTtsPronunciation === "string" ? data.indexTtsPronunciation : "";
  const emotion = (typeof data.emotion === "string" && data.emotion.trim()) || "natural";
  const emotionIntensity = Math.max(0, Math.min(100, Math.round(Number(data.emotionIntensity) || 50)));
  /** 自然语言风格指令(GM 系列 / GT-4o Mini TTS) —— 空的就不发。 */
  const instructions = typeof data.instructions === "string" ? data.instructions : "";
  /** 语速(GT 系列) —— 空则用模型默认值。 */
  const speed = typeof data.speed === "string" ? data.speed : "";

  // 「全局记住最后的音色」: 节点内的 voiceByModel 只记一个节点, 这里把每次选定的音色
  // 写进 settingsStore —— 新建的音频节点会默认带出该模型上次用过的音色, 不用每次重挑。
  // 空音色(清除选择)不写入, 旧记忆保留。
  useEffect(() => {
    if (selectedModel && voice) rememberLastVoice(selectedModel.id, voice);
  }, [rememberLastVoice, selectedModel, voice]);
  const storedFormat = (typeof data.format === "string" && data.format.trim()) || "mp3";
  /**
   * 实际使用的输出格式。
   *
   * 旧节点可能存着别的模型的格式 —— 例如在 GT TTS 上用的 `mp3`, 切到 GM 系列后平台
   * 只认 `wav`。这里就地校正(不改节点数据, 只用于渲染与请求), 否则会发出一个格式错误。
   */
  const formatOptions = selectedModel?.formatOptions;
  const format =
    formatOptions && formatOptions.length > 0 && !formatOptions.includes(storedFormat)
      ? (selectedModel?.defaultFormat ?? storedFormat)
      : storedFormat;
  const durationSeconds = Math.max(1, Math.round(Number(data.durationSeconds) || 5));
  const musicLengthMs = Math.max(1000, Math.round(Number(data.musicLengthMs) || 30000));
  const lyrics = typeof data.lyrics === "string" ? data.lyrics : "";

  const isIndexTts = Boolean(
    selectedModel && /index[-_ ]?tts/i.test(`${selectedModel.displayName} ${selectedModel.id}`),
  );
  // IndexTTS2.5 接入的是 RunningHub 的「声线 + 情感参考」应用；它只消费两段样音、
  // 语言和文本，不显示无效的音色、格式、情绪向量、语速或音素参数。
  const resolvedHeight = Math.max(AUDIO_GEN_NODE_MIN_HEIGHT, Math.round(height ?? AUDIO_GEN_NODE_DEFAULT_HEIGHT));

  const price = useMemo(
    () =>
      selectedModel && showNodePrice
        ? resolveModelPriceDisplay(selectedModel, {
            resolution: "",
            extraParams: {
              duration: audioKind === "sound-effects" ? durationSeconds : 0,
              musicLengthMs: audioKind === "music" ? musicLengthMs : undefined,
            },
            language: i18n.language,
            settings: {
              displayCurrencyMode: priceDisplayCurrencyMode,
              usdToCnyRate,
              preferDiscountedPrice,
              grsaiCreditTierId,
            },
          })
        : null,
    [
      audioKind,
      durationSeconds,
      grsaiCreditTierId,
      i18n.language,
      musicLengthMs,
      preferDiscountedPrice,
      priceDisplayCurrencyMode,
      selectedModel,
      showNodePrice,
      usdToCnyRate,
    ],
  );

  const recommendedPriceBadge = useMemo(
    () => (price ? null : resolveRecommendedApiPriceBadge(selectedModel?.providerId, customApis, "audio")),
    [customApis, price, selectedModel?.providerId],
  );
  const nodePrice = price ?? recommendedPriceBadge;

  useEffect(() => {
    updateNodeInternals(id);
  }, [id, resolvedHeight, resolvedWidth, updateNodeInternals]);

  useEffect(() => {
    const externalPrompt = data.prompt ?? "";
    if (externalPrompt !== promptDraftRef.current) {
      promptDraftRef.current = externalPrompt;
      setPromptDraft(externalPrompt);
    }
  }, [data.prompt]);

  const selectFamily = useCallback(
    (next: AudioModelFamily) => {
      // 切家族时同步把模型换成本家族的第一个, 否则会留着上个家族的模型、参数区对不上。
      const first = familyGroups.find((group) => group.family === next)?.models[0];
      if (!first) {
        updateNodeData(id, { audioFamily: next });
        return;
      }
      // 先把「旧模型 → 当前音色」存下来, 再按新模型的记忆/默认值取音色。
      const memory = rememberVoice(data.voiceByModel, selectedModel?.id, voice);
      updateNodeData(id, {
        audioFamily: next,
        model: first.id,
        audioKind: first.audioKind,
        voiceByModel: memory,
        voice: resolveVoiceForModel(memory, first),
        ...(first.defaultFormat ? { format: first.defaultFormat } : {}),
        ...(first.defaultMusicLengthMs ? { musicLengthMs: first.defaultMusicLengthMs } : {}),
        // 音色与档案是绑在一起的, 换了模型这条链就断了。
        voiceProfileId: undefined,
        referenceAudio: undefined,
        indexTtsSecondReferenceAudio: undefined,
        indexTtsLanguage: undefined,
        indexTtsMode: undefined,
        indexTtsPronunciation: undefined,
      });
    },
    [data.voiceByModel, familyGroups, id, selectedModel?.id, updateNodeData, voice],
  );

  /**
   * 页面内的模型切换器。
   *
   * 右上角选的是**家族**, 而一个家族里往往有多个模型: Gemini 家族有 GM-3.1 Flash /
   * GM-2.5 Pro, ChatGPT 家族有 GT TTS / GT TTS HD / GT-4o Mini TTS。没有这一步,
   * 用户切到家族页后就只能停在「家族第一个模型」上, 同族其它模型永远选不到。
   *
   * 切模型必须把音色与输出格式一起换成新模型的 —— GM 的 `Zephyr` 在 GT 系列里不存在,
   * 留着就会发出一个平台不认的音色。但**不能每次都重置**: 优先还原该模型上次选过的
   * 音色(`voiceByModel`), 只有没选过才退回它的默认值。
   */
  const selectModel = useCallback(
    (modelId: string) => {
      const next = familyModels.find((model) => model.id === modelId);
      if (!next) return;
      const memory = rememberVoice(data.voiceByModel, selectedModel?.id, voice);
      updateNodeData(id, {
        model: next.id,
        audioKind: next.audioKind,
        voiceByModel: memory,
        voice: resolveVoiceForModel(memory, next),
        ...(next.defaultFormat ? { format: next.defaultFormat } : {}),
        voiceProfileId: undefined,
        referenceAudio: undefined,
        indexTtsSecondReferenceAudio: undefined,
        indexTtsLanguage: undefined,
        indexTtsMode: undefined,
        indexTtsPronunciation: undefined,
      });
    },
    [data.voiceByModel, familyModels, id, selectedModel?.id, updateNodeData, voice],
  );

  /**
   * 跨家族选模型 —— 统一首页的模型下拉用它。
   *
   * 和 `selectModel` 的差别只有一处：**顺带把家族也写回节点**。下拉里能直接选到别家的
   * 模型，如果不改 `audioFamily`，节点会按旧家族的布局渲染（海螺三卡 vs 通用表单），
   * 出现「选了即梦、界面还是海螺」的错位。
   */
  const selectAnyModel = useCallback(
    (modelId: string) => {
      const next = scopedModels.find((model) => model.id === modelId);
      if (!next) return;
      const memory = rememberVoice(data.voiceByModel, selectedModel?.id, voice);
      updateNodeData(id, {
        model: next.id,
        audioKind: next.audioKind,
        audioFamily: next.family ?? "other",
        voiceByModel: memory,
        voice: resolveVoiceForModel(memory, next),
        ...(next.defaultFormat ? { format: next.defaultFormat } : {}),
        ...(next.defaultMusicLengthMs ? { musicLengthMs: next.defaultMusicLengthMs } : {}),
        // Seed Audio 系必须带场景，选模型时就落到第一个场景上，别留空等提交时报错。
        ...(next.jimengAudio?.scenarios?.length
          ? { jimengScenario: next.jimengAudio.scenarios[0].value }
          : { jimengScenario: undefined }),
        jimengVoiceId: undefined,
        // 音色与档案是绑在一起的, 换了模型这条链就断了。
        voiceProfileId: undefined,
        referenceAudio: undefined,
        indexTtsSecondReferenceAudio: undefined,
        indexTtsLanguage: undefined,
        indexTtsMode: undefined,
        indexTtsPronunciation: undefined,
      });
    },
    [data.voiceByModel, id, scopedModels, selectedModel?.id, updateNodeData, voice],
  );

  /** 解析某个模型所属的自定义平台根地址与密钥。 */
  const resolveProviderContext = useCallback(
    (model: AudioModelDefinition) => {
      const customId = model.providerId.slice("custom:".length);
      const baseUrl = model.providerId === RUNNINGHUB_CLI_PROVIDER_ID ? undefined : customApis.find((api) => api.id === customId)?.baseUrl;
      return { apiKey: apiKeys[model.providerId] ?? "", baseUrl };
    },
    [apiKeys, customApis],
  );

  // ---------------------------------------------------------------------
  // ③ 语音合成(以及其它家族的生成动作)
  // ---------------------------------------------------------------------
  const handleGenerate = useCallback(
    async (isPreview = false) => {
      if (!selectedModel) {
        const message = t("node.audioGen.needModel");
        setError(message);
        void showErrorDialog(message, t("common.error"));
        return;
      }
      flushCommit();
      // 上游文本节点的编辑也是防抖提交的：先补交欠账，再从 store 现取一次，
      // 与 AI 视频节点一致（否则「上游文本刚改完就点生成」会用到上一版内容）。
      const liveInputText = readLiveInputText(id);
      const prompt = isPreview
        ? t("node.audioGen.previewSentence", { voice: voice || "default" })
        : [promptDraftRef.current.trim(), ...liveInputText].filter(Boolean).join("\n\n").trim();
      /**
       * 提示词是否必填。
       *
       * Suno 的后处理操作(续写 / 分离 / 拼接 / 出片 / 上传翻唱)只吃源 clip 或源音频,
       * 平台不要求 `prompt` —— 按通用规则拦在这里, 会让用户在「分离人声」这种操作上
       * 被要求先写一句主题, 白卡一步。是否需要由 `SUNO_OPERATION_SPECS.needsPrompt`
       * 说了算, 与校验函数同源。
       */
      const promptRequired = isSunoMusic
        ? SUNO_OPERATION_SPECS[normalizeSunoOperation(effectiveSunoOperation)].needsPrompt
        : true;
      if (!prompt && promptRequired) {
        const message = t("node.audioGen.needPrompt");
        setError(message);
        void showErrorDialog(message, t("common.error"));
        return;
      }
      /**
       * 即梦 Seed Audio 的参考素材（上游图片 / 视频 / 音频）与场景上限校验。
       * 与 AI 图片节点一致：超限 / 互斥时明确报错，不静默截断，也不把平台必拒的请求发出去。
       */
      const jimengReferencePlan =
        jimengProfile && !isPreview
          ? planJimengAudioReferences({
              modelName: selectedModel.displayName,
              scenario: jimengScenarioValue,
              limits: referenceLimits,
              images: upstreamImages,
              videos: upstreamVideos,
              audios: upstreamAudioSources,
              voiceSelected: Boolean(
                typeof data.jimengVoiceId === "string" ? data.jimengVoiceId.trim() : "",
              ),
            })
          : { images: [], videos: [], audios: [] };
      if (jimengReferencePlan.error) {
        setError(jimengReferencePlan.error);
        void showErrorDialog(jimengReferencePlan.error, t("common.error"));
        return;
      }
      if (isIndexTts && !referenceAudio) {
        const message = "请先选择声线参考样音";
        setError(message);
        void showErrorDialog(message, t("common.error"));
        return;
      }
      if (isIndexTts && indexTtsMode === "emotion-reference" && !indexTtsSecondReferenceAudio) {
        const message = "请先选择情感参考样音";
        setError(message);
        void showErrorDialog(message, t("common.error"));
        return;
      }
      if (isMmxStudio && !voice) {
        // speech-2.8 只吃 voice_id —— 没有音色就没有可发出的请求。
        const message = t("node.audioGen.mmx.needVoice");
        setCardMessage((current) => ({ ...current, speech: { tone: "error", text: message } }));
        return;
      }
      if (isSunoMusic) {
        // 提交前就地校验: 平台按**提交次数**计费(⚡0.17/次), 参数不合法也是在扣费之后
        // 才报错(平台的鉴权/校验在计费之后), 所以这一道必须由客户端挡住。
        const sunoOperation = normalizeSunoOperation(effectiveSunoOperation);
        const failure = validateSunoMusicInput({
          operation: sunoOperation,
          prompt,
          mode: typeof data.sunoMode === "string" ? data.sunoMode : undefined,
          lyrics: typeof data.lyrics === "string" ? data.lyrics : undefined,
          clipId: typeof data.sunoClipId === "string" ? data.sunoClipId : "",
          continueClipId: typeof data.sunoContinueClipId === "string" ? data.sunoContinueClipId : "",
          coverClipId: typeof data.sunoCoverClipId === "string" ? data.sunoCoverClipId : "",
          coverAudioUrl: typeof data.sunoCoverAudioUrl === "string" ? data.sunoCoverAudioUrl : "",
          durationSeconds: typeof data.sunoDurationSeconds === "number" ? data.sunoDurationSeconds : null,
          personaId: typeof data.sunoPersonaId === "string" ? data.sunoPersonaId : "",
        });
        if (failure) {
          setSunoMessage({ tone: "error", text: describeSunoValidation(failure) });
          return;
        }
        if (selectedModel.sunoSupportedOperations && !selectedModel.sunoSupportedOperations.includes(sunoOperation)) {
          setSunoMessage({ tone: "error", text: "当前 RunningHub CLI 音乐端点不支持该操作" });
          return;
        }
        if (SUNO_OPERATION_SPECS[sunoOperation].output === "text") {
          // `lyrics` 产出的是文本, 走「AI 写词」按钮, 不该出现在生成流程里。
          setSunoMessage({ tone: "error", text: t("node.audioGen.suno.lyricsIsText") });
          return;
        }
      }
      const { apiKey, baseUrl } = resolveProviderContext(selectedModel);
      // 本地 CLI(即梦画布 / RunningHub)没有 API Key, 统一走 isApiKeylessProvider 判定。
      if (!apiKey && !isApiKeylessProvider(selectedModel.providerId)) {
        const message = "请在设置中填写 API Key";
        setError(message);
        void showErrorDialog(message, t("common.error"));
        return;
      }

      const generationStartedAt = Date.now();
      const generationToken = crypto.randomUUID();
      /**
       * Seed Audio 1.5 带视频参考时，平台返回「原视频画面 + 新配音」的 mp4 成片，
       * 输出节点要按视频节点创建（沿用参考视频画幅），不能先按音频节点建出来。
       * 最终仍以后端按文件头修正后的产物扩展名为准，在结果回填时再兜底校正。
       */
      const expectsVideoOutput = Boolean(jimengProfile && jimengReferencePlan.videos.length > 0);
      const outputAspectRatio = expectsVideoOutput
        ? resolveAudioVideoOutputAspectRatio(inputNodes, jimengReferencePlan.videos)
        : DEFAULT_ASPECT_RATIO;
      const compactVideoSize = expectsVideoOutput
        ? resolveMinEdgeFittedSize(outputAspectRatio, {
            minWidth: EXPORT_RESULT_NODE_MIN_WIDTH,
            minHeight: EXPORT_RESULT_NODE_MIN_HEIGHT,
          })
        : null;
      const outputId = addNode(CANVAS_NODE_TYPES.audio, findNodePosition(id, 380, 220), {
        displayName: isPreview
          ? `${t("node.audioGen.preview")} · ${voice}`
          : prompt || (indexTtsMode === "polyphone" ? "IndexTTS2.5 多音字语音克隆" : "IndexTTS2.5 情感参考克隆"),
        mediaType: expectsVideoOutput ? "video" : "audio",
        aspectRatio: outputAspectRatio,
        isGenerating: true,
        generationStartedAt,
        generationClientSessionId: CURRENT_RUNTIME_SESSION_ID,
        generationDurationMs: selectedModel.expectedDurationMs ?? 45000,
        generationProviderId: selectedModel.providerId,
        generationModel: selectedModel.id,
        providerBaseUrl: baseUrl,
        generationRequest: {
          kind: "audio",
          clientJobId: id,
          prompt,
          model: selectedModel.id,
          audioKind,
          creativeMode: layout === "music" ? "music" : "speech",
          ...(audioKind === "speech"
            ? {
                voice,
                format,
                voiceProfileId,
                // 参考样音只在「支持内联样音」的家族上传 —— 海螺 speech-2.8 没有这个字段,
                // 带上也会被平台静默忽略(历史上「克隆了但声音没变」的根因)。
                ...(isMmxStudio ? {} : { referenceAudio }),
                ...(isIndexTts ? {} : { emotion, emotionIntensity }),
                ...(!isIndexTts && instructions.trim() ? { instructions: instructions.trim() } : {}),
                ...(!isIndexTts && speed.trim() ? { speed: speed.trim() } : {}),
              }
            : {}),
          ...(audioKind === "music" ? { musicLengthMs, ...(lyrics.trim() ? { lyrics: lyrics.trim() } : {}) } : {}),
          ...(isIndexTts && indexTtsSecondReferenceAudio ? { indexTtsSecondReferenceAudio } : {}),
          ...(isIndexTts ? { indexTtsLanguage, indexTtsMode, indexTtsPronunciation } : {}),
          ...(isIndexTts
            ? {
                extraParams: {
                  index_tts_language: indexTtsLanguage,
                  index_tts_mode: indexTtsMode,
                  ...(indexTtsMode === "emotion-reference" && indexTtsSecondReferenceAudio
                    ? { index_tts_second_audio: indexTtsSecondReferenceAudio }
                    : {}),
                  ...(indexTtsMode === "polyphone" && indexTtsPronunciation.trim()
                    ? { index_tts_pronunciation: indexTtsPronunciation.trim() }
                    : {}),
                },
              }
            : {}),
          ...(jimengProfile
            ? {
                extraParams: {
                  jimeng_generation_token: generationToken,
                  ...(jimengProfile.scenarios?.length ? { jimeng_scenario: jimengScenarioValue } : {}),
                },
              }
            : {}),
        },
      });
      updateNodeSize(
        outputId,
        compactVideoSize ? compactVideoSize.width : AUDIO_NODE_DEFAULT_WIDTH,
        compactVideoSize ? compactVideoSize.height : AUDIO_NODE_DEFAULT_HEIGHT,
      );
      addEdge(id, outputId);
      setIsGenerating(true);
      if (isMmxStudio) setActiveCard("speech");
      if (isSunoMusic) {
        setSunoAction("generate");
        setSunoMessage(undefined);
      }
      setError(null);
      if (isMmxStudio) setCardMessage((current) => ({ ...current, speech: undefined }));
      try {
        if (selectedModel.providerId !== RUNNINGHUB_CLI_PROVIDER_ID) {
          await canvasAiGateway.setApiKey(selectedModel.providerId, apiKey);
        }
        const audioUrls = await canvasAiGateway.generateAudio({
          prompt,
          model: selectedModel.id,
          audioKind,
          voice:
            audioKind === "speech" && !isIndexTts
              ? // 即梦的音色是 CLI 名册里的 ID，优先用它（`voice` 可能是旧值或音色名）。
                ((jimengProfile ? (typeof data.jimengVoiceId === "string" ? data.jimengVoiceId : "") : "") ||
                  voice)
              : undefined,
          voiceId: isMmxStudio ? voice : undefined,
          referenceAudio: audioKind === "speech" && !isMmxStudio ? referenceAudio : undefined,
          emotion: audioKind === "speech" && !isIndexTts ? emotion : undefined,
          emotionIntensity: audioKind === "speech" && !isIndexTts ? emotionIntensity : undefined,
          instructions: audioKind === "speech" && !isIndexTts && instructions.trim() ? instructions.trim() : undefined,
          speed: audioKind === "speech" && !isIndexTts && speed.trim() ? speed.trim() : undefined,
          format: audioKind === "speech" && !isIndexTts ? format : undefined,
          durationSeconds: audioKind === "sound-effects" ? durationSeconds : undefined,
          musicLengthMs: audioKind === "music" && !isSunoMusic ? musicLengthMs : undefined,
          lyrics: audioKind === "music" && lyrics.trim() ? lyrics.trim() : undefined,
          // Suno 的 12 个字段(顶层扁平, 与字子动画的 metadata 信封是两套协议)。
          // 没在 Suno 页时整块不发, 免得给别的链路塞平台不认的字段。
          suno: isSunoMusic
            ? {
                operation: normalizeSunoOperation(effectiveSunoOperation),
                version: typeof data.sunoVersion === "string" ? data.sunoVersion : undefined,
                mode: typeof data.sunoMode === "string" ? data.sunoMode : undefined,
                style: typeof data.sunoStyle === "string" ? data.sunoStyle : undefined,
                title: typeof data.sunoTitle === "string" ? data.sunoTitle : undefined,
                vocalGender: typeof data.sunoVocalGender === "string" ? data.sunoVocalGender : undefined,
                negativeTags: typeof data.sunoNegativeTags === "string" ? data.sunoNegativeTags : undefined,
                clipId: typeof data.sunoClipId === "string" ? data.sunoClipId : undefined,
                continueClipId: typeof data.sunoContinueClipId === "string" ? data.sunoContinueClipId : undefined,
                continueAt: typeof data.sunoContinueAt === "string" ? data.sunoContinueAt : undefined,
                coverClipId: typeof data.sunoCoverClipId === "string" ? data.sunoCoverClipId : undefined,
                coverAudioUrl: typeof data.sunoCoverAudioUrl === "string" ? data.sunoCoverAudioUrl : undefined,
                sampleRate: typeof data.sunoSampleRate === "string" ? data.sunoSampleRate : undefined,
                bitrate: typeof data.sunoBitrate === "string" ? data.sunoBitrate : undefined,
                // 「自动」= 不发这个字段; 协议层还会再按 generate 过滤一次。
                durationSeconds: typeof data.sunoDurationSeconds === "number" ? data.sunoDurationSeconds : null,
                personaId: typeof data.sunoPersonaId === "string" ? data.sunoPersonaId : undefined,
                startS: typeof data.sunoStartS === "string" ? data.sunoStartS : undefined,
                endS: typeof data.sunoEndS === "string" ? data.sunoEndS : undefined,
                infillLyrics: typeof data.sunoInfillLyrics === "string" ? data.sunoInfillLyrics : undefined,
                secondClipId: typeof data.sunoSecondClipId === "string" ? data.sunoSecondClipId : undefined,
              }
            : undefined,
          mmxParams: isMmxStudio
            ? {
                version: typeof data.mmxVersion === "string" ? data.mmxVersion : undefined,
                tier: typeof data.mmxTier === "string" ? data.mmxTier : undefined,
                speed: typeof data.mmxSpeed === "string" ? data.mmxSpeed : undefined,
                pitch: typeof data.mmxPitch === "string" ? data.mmxPitch : undefined,
                emotion: typeof data.mmxEmotion === "string" ? data.mmxEmotion : undefined,
                soundEffects: typeof data.mmxSoundEffect === "string" ? data.mmxSoundEffect : undefined,
              }
            : undefined,
          extraParams: isIndexTts
            ? {
                index_tts_language: indexTtsLanguage,
                index_tts_mode: indexTtsMode,
                ...(indexTtsMode === "emotion-reference" && indexTtsSecondReferenceAudio
                  ? { index_tts_second_audio: indexTtsSecondReferenceAudio }
                  : {}),
                ...(indexTtsMode === "polyphone" && indexTtsPronunciation.trim()
                  ? { index_tts_pronunciation: indexTtsPronunciation.trim() }
                  : {}),
              }
            : jimengProfile
              ? {
                  // 场景不进 GenerateAudioPayload 的类型：它是即梦独有的 CLI flag，
                  // 塞进公共字段会让每个平台都被迫认识一个自己用不上的参数。
                  jimeng_generation_token: generationToken,
                  ...(jimengProfile.scenarios?.length ? { jimeng_scenario: jimengScenarioValue } : {}),
                }
              : undefined,
          // 上游素材（图片 / 视频 / 音频）→ 即梦 Seed Audio 的 --ref 参考；
          // 非即梦模型没有这几类字段，留在通道外，不污染其它平台请求。
          ...(jimengProfile && !isPreview
            ? {
                referenceImages: jimengReferencePlan.images,
                referenceVideos: jimengReferencePlan.videos,
                referenceAudios: jimengReferencePlan.audios,
              }
            : {}),
        });
        const audioUrl = audioUrls[0];
        if (!audioUrl) {
          throw new Error("音频生成失败: 平台没有返回任何结果文件");
        }
        /**
         * 以后端按文件头修正后的真实扩展名为准：带视频参考时平台可能直接返回 mp4，
         * 此时输出节点改成视频节点（保留原画面+新配音），纯音频仍维持音频节点。
         */
        const resultIsVideo = isVideoMediaOutputPath(audioUrl);
        const resultAspectRatio = resultIsVideo ? outputAspectRatio : DEFAULT_ASPECT_RATIO;
        const resultSize = resultIsVideo
          ? resolveMinEdgeFittedSize(resultAspectRatio, {
              minWidth: EXPORT_RESULT_NODE_MIN_WIDTH,
              minHeight: EXPORT_RESULT_NODE_MIN_HEIGHT,
            })
          : { width: AUDIO_NODE_DEFAULT_WIDTH, height: AUDIO_NODE_DEFAULT_HEIGHT };
        updateNodeSize(outputId, resultSize.width, resultSize.height);
        recordGenerationOutcome({
          nodeId: outputId,
          kind: resultIsVideo ? "video" : "audio",
          providerId: selectedModel.providerId,
          modelId: selectedModel.id,
          size: resultIsVideo ? undefined : audioKind,
          duration: resultIsVideo ? 0 : audioKind === "sound-effects" ? durationSeconds : 0,
          status: "succeeded",
          durationMs: Date.now() - generationStartedAt,
        });
        updateNodeData(outputId, {
          mediaType: resultIsVideo ? "video" : "audio",
          aspectRatio: resultAspectRatio,
          sourcePath: audioUrl,
          generationResultProtected: true,
          isGenerating: false,
          generationStartedAt: null,
          generationError: null,
          generationErrorDetails: null,
          generationClientSessionId: null,
          generationRequest: undefined,
          // 把结果自带的 Suno clip 落到输出媒体节点上 —— 下游的续写/翻唱/分离/拼接
          // 靠它当源。生成接口只返回媒体路径, 这个值由链路层的内存表带回来。
          ...(isSunoMusic
            ? {
                sunoResultClipId: resolveSunoClipIdForSource(audioUrl) ?? undefined,
              }
            : {}),
        });
        /**
         * Suno 的「生成」一次出**两首**（平台行为，不是我们拆的）。
         *
         * 第一首落在预建的输出节点上，其余各建一个同级音频节点 —— 每首都有自己的
         * clip 标识（由链路层按 URL 配对写进内存表），所以下游的续写/翻唱/分离/出片
         * 都能各自指向正确的那一首。
         */
        if (audioUrls.length > 1) {
          const anchor = useCanvasStore.getState().nodes.find((node) => node.id === outputId);
          const originX = anchor?.position.x ?? 0;
          const originY = anchor?.position.y ?? 0;
          const stackStep = AUDIO_NODE_DEFAULT_HEIGHT + 28;
          audioUrls.slice(1).forEach((url, index) => {
            const extraIsVideo = isVideoMediaOutputPath(url);
            const extraAspectRatio = extraIsVideo ? resultAspectRatio : DEFAULT_ASPECT_RATIO;
            const extraSize = extraIsVideo
              ? resolveMinEdgeFittedSize(extraAspectRatio, {
                  minWidth: EXPORT_RESULT_NODE_MIN_WIDTH,
                  minHeight: EXPORT_RESULT_NODE_MIN_HEIGHT,
                })
              : { width: AUDIO_NODE_DEFAULT_WIDTH, height: AUDIO_NODE_DEFAULT_HEIGHT };
            const extraId = addNode(
              CANVAS_NODE_TYPES.audio,
              { x: originX, y: originY + stackStep * (index + 1) },
              {
                displayName: isSunoMusic
                  ? `${prompt ? prompt.slice(0, 12) : t("node.audioGen.suno.studioPrefix")} · 第${index + 2}首`
                  : t("node.audioGen.suno.studioPrefix"),
                mediaType: extraIsVideo ? "video" : "audio",
                aspectRatio: extraAspectRatio,
                sourcePath: url,
                generationResultProtected: true,
                ...(isSunoMusic
                  ? { sunoResultClipId: resolveSunoClipIdForSource(url) ?? undefined }
                  : {}),
              },
            );
            updateNodeSize(extraId, extraSize.width, extraSize.height);
            addEdge(id, extraId);
          });
        }
        // 没有官方试听的音色(legacy 44 条)第一次被用来合成成功后, 把这份结果收编为
        // 它的本地试听 —— 下次在下拉里就能直接点着听, 不用再花一次合成的钱。
        // 有官方样本的不收(官方的更好), 非官方系统音色/非 MiniMax 页不归这条管。
        if (audioKind === "speech" && voice && !resultIsVideo) {
          const systemVoice = isMmxStudio ? findMmxSystemVoice(voice) : undefined;
          if (shouldCaptureMmxVoicePreview(systemVoice)) {
            saveSystemVoicePreview(voice, audioUrl);
          }
        }
        if (isSunoMusic) {
          // 上游的 clip 列表跟着输入图一起刷新: 写回 `sourcePath`/`sunoResultClipId` 会让
          // store 的 inputGraphRevision +1, 下游节点的候选自动重算, 不需要再手动打 token。
          setSunoMessage({ tone: "success", text: t("node.audioGen.suno.generateDone") });
        }
      } catch (generationError) {
        const resolved = resolveErrorContent(generationError, "音频生成失败");
        setError(resolved.message);
        recordGenerationOutcome({
          nodeId: outputId,
          kind: expectsVideoOutput ? "video" : "audio",
          providerId: selectedModel.providerId,
          modelId: selectedModel.id,
          size: expectsVideoOutput ? undefined : audioKind,
          duration: expectsVideoOutput ? 0 : audioKind === "sound-effects" ? durationSeconds : 0,
          status: "failed",
          errorMessage: resolved.message,
          durationMs: Date.now() - generationStartedAt,
        });
        const runtimeDiagnostics = await getRuntimeDiagnostics().catch(() => null);
        const generationDebugContext: GenerationDebugContext = {
          sourceType: resolveGenerationSourceType(nodeType),
          providerId: selectedModel.providerId,
          requestModel: selectedModel.id,
          prompt,
          extraParams: {
            provider_base_url: baseUrl,
            audio_kind: audioKind,
            audio_family: family,
            ...(audioKind === "speech"
              ? {
                  ...(isIndexTts ? {} : { voice, format, voice_profile_id: voiceProfileId }),
                  reference_audio: isMmxStudio ? "（海螺 speech-2.8 不带参考样音）" : referenceAudio,
                  ...(isIndexTts && indexTtsMode === "emotion-reference" && indexTtsSecondReferenceAudio
                    ? { index_tts_second_audio: indexTtsSecondReferenceAudio }
                    : {}),
                  ...(isIndexTts
                    ? {
                        index_tts_language: indexTtsLanguage,
                        index_tts_mode: indexTtsMode,
                        ...(indexTtsMode === "polyphone" && indexTtsPronunciation.trim()
                          ? { index_tts_pronunciation: indexTtsPronunciation.trim() }
                          : {}),
                      }
                    : {}),
                  mmx_tier: data.mmxTier,
                  mmx_version: data.mmxVersion,
                  mmx_speed: data.mmxSpeed,
                  mmx_pitch: data.mmxPitch,
                  mmx_emotion: data.mmxEmotion,
                  mmx_sound_effect: data.mmxSoundEffect,
                }
              : {}),
            ...(audioKind === "sound-effects" ? { duration_seconds: durationSeconds } : {}),
            ...(audioKind === "music" ? { music_length_ms: musicLengthMs } : {}),
          },
          appVersion: runtimeDiagnostics?.appVersion,
          osName: runtimeDiagnostics?.osName,
          osVersion: runtimeDiagnostics?.osVersion,
          osBuild: runtimeDiagnostics?.osBuild,
          userAgent: runtimeDiagnostics?.userAgent,
        };
        updateNodeData(outputId, {
          isGenerating: false,
          generationStartedAt: null,
          generationError: resolved.message,
          generationErrorDetails: resolved.details ?? null,
          generationClientSessionId: null,
          generationDebugContext,
        });
        if (isMmxStudio) {
          setCardMessage((current) => ({ ...current, speech: { tone: "error", text: resolved.message } }));
        }
        if (isSunoMusic) {
          setSunoMessage({ tone: "error", text: resolved.message });
        }
        void showErrorDialog(
          resolved.message,
          t("common.error"),
          resolved.details,
          buildGenerationErrorReport({
            errorMessage: resolved.message,
            context: generationDebugContext,
            errorDetails: resolved.details,
          }),
        );
      } finally {
        setIsGenerating(false);
        setActiveCard(null);
        setSunoAction(null);
      }
    },
    [
      addEdge,
      addNode,
      audioKind,
      data,
      effectiveSunoOperation,
      durationSeconds,
      emotion,
      emotionIntensity,
      family,
      findNodePosition,
      flushCommit,
      format,
      id,
      indexTtsSecondReferenceAudio,
      indexTtsLanguage,
      indexTtsMode,
      indexTtsPronunciation,
      instructions,
      isIndexTts,
      // 即梦链路读的是「当前模型档案 + 当前场景」，换模型/换场景必须让回调跟着重建，
      // 否则会用上一次的档案拼参数。
      jimengProfile,
      jimengScenarioValue,
      isMmxStudio,
      isSunoMusic,
      layout,
      lyrics,
      musicLengthMs,
      nodeType,
      referenceAudio,
      referenceLimits,
      resolveProviderContext,
      saveSystemVoicePreview,
      selectedModel,
      speed,
      t,
      updateNodeData,
      updateNodeSize,
      upstreamAudioSources,
      upstreamImages,
      upstreamVideos,
      voice,
      voiceProfileId,
    ],
  );

  // ---------------------------------------------------------------------
  // ④ Suno 的 AI 写词 —— 产出歌词**文本**, 不是音频
  // ---------------------------------------------------------------------
  /**
   * `operation=lyrics`：按主题生成歌词并回填歌词框。
   *
   * 刻意不进 `handleGenerate`：那条路的契约是「产出并落一个媒体节点」，
   * 而这里产出的是文本 —— 混在一起会让「生成」按钮发一个结果语义完全不同的请求。
   */
  const handleWriteLyrics = useCallback(async () => {
    const model = selectedModel;
    if (!model) return;
    if (model.sunoSupportedOperations && !model.sunoSupportedOperations.includes("lyrics")) {
      setSunoMessage({ tone: "error", text: "当前音乐端点不支持 AI 写词" });
      return;
    }
    const description = promptDraftRef.current.trim();
    if (!description) {
      setSunoMessage({ tone: "error", text: t("node.audioGen.suno.needPrompt") });
      return;
    }
    const { apiKey } = resolveProviderContext(model);
    if (!apiKey && model.providerId !== RUNNINGHUB_CLI_PROVIDER_ID) {
      const message = t("node.audioGen.needApiKey");
      setSunoMessage({ tone: "error", text: message });
      return;
    }
    flushCommit();
    setSunoAction("lyrics");
    setSunoMessage(undefined);
    try {
      if (model.providerId !== RUNNINGHUB_CLI_PROVIDER_ID) {
        await canvasAiGateway.setApiKey(model.providerId, apiKey);
      }
      const generated = await canvasAiGateway.generateAudioLyrics({
        prompt: description,
        model: model.id,
      });
      const text = generated.trim();
      if (!text) {
        setSunoMessage({ tone: "error", text: t("node.audioGen.suno.lyricsEmpty") });
        return;
      }
      updateNodeData(id, { lyrics: text });
      setSunoMessage({ tone: "success", text: t("node.audioGen.suno.lyricsReady") });
    } catch (writeError) {
      const resolved = resolveErrorContent(writeError, t("node.audioGen.suno.writeLyricsFailed"));
      setSunoMessage({ tone: "error", text: resolved.message });
    } finally {
      setSunoAction(null);
    }
  }, [flushCommit, id, resolveProviderContext, selectedModel, t, updateNodeData]);

  /**
   * `operation=persona` —— 把一条已生成的曲子的人声存成**歌手音色**。
   *
   * 和写词一样是「产出一段文本」的动作（这里产出 persona_id），不走 `handleGenerate`：
   * 那条路的契约是「落一个媒体节点」，混进去会让「生成」按钮发出语义完全不同的请求。
   *
   * 拿到 ID 后立刻做两件事：写进本机歌手音色库（下次可以直接选）、并设为当前节点
   * 要用的音色 —— 用户点这个按钮的意图就是「用这个声音继续唱」。
   */
  const handleSavePersona = useCallback(
    async (input: { name: string; clipId: string }) => {
      const model = selectedModel;
      if (!model) return;
      const name = input.name.trim();
      const clipId = input.clipId.trim();
      if (!clipId) {
        setSunoMessage({ tone: "error", text: t("node.audioGen.suno.needClipId") });
        return;
      }
      if (!name) {
        setSunoMessage({ tone: "error", text: t("node.audioGen.suno.needPersonaName") });
        return;
      }
      const { apiKey } = resolveProviderContext(model);
      if (!apiKey && model.providerId !== RUNNINGHUB_CLI_PROVIDER_ID) {
        setSunoMessage({ tone: "error", text: t("node.audioGen.needApiKey") });
        return;
      }
      setSunoAction("persona");
      setSunoMessage(undefined);
      try {
        if (model.providerId !== RUNNINGHUB_CLI_PROVIDER_ID) {
          await canvasAiGateway.setApiKey(model.providerId, apiKey);
        }
        const personaId = await canvasAiGateway.generateAudioPersona({
          clipId,
          name,
          model: model.id,
        });
        const resolvedPersonaId = personaId.trim();
        if (!resolvedPersonaId) {
          setSunoMessage({ tone: "error", text: t("node.audioGen.suno.personaEmpty") });
          return;
        }
        // 先入库再写回节点: 入库会去重（同一 persona_id 覆盖），写回只是「当前用哪个」。
        saveSunoPersona({
          id: resolvedPersonaId,
          name,
          providerId: model.providerId,
          sourceClipId: clipId,
        });
        updateNodeData(id, { sunoPersonaId: resolvedPersonaId });
        setSunoMessage({ tone: "success", text: t("node.audioGen.suno.personaSaved", { name }) });
      } catch (personaError) {
        const resolved = resolveErrorContent(personaError, t("node.audioGen.suno.savePersonaFailed"));
        setSunoMessage({ tone: "error", text: resolved.message });
      } finally {
        setSunoAction(null);
      }
    },
    [id, resolveProviderContext, saveSunoPersona, selectedModel, t, updateNodeData],
  );

  // 把「生成」登记给 AI Agent：它按节点名触发时走的就是这个函数 ——
  // 与用户亲手点按钮完全同一条路径，计费/取消/错误处理都不会被绕开。
  useEffect(
    () => registerNodeGenerationHandler(id, () => void handleGenerate()),
    [id, handleGenerate],
  );

  // ---------------------------------------------------------------------
  // ① 音色克隆 / ② 音色设计 —— 建音色资产(按次一次性计费), 产出 voice_id
  // ---------------------------------------------------------------------
  const handleCreateVoice = useCallback(
    async (kind: "clone" | "design") => {
      const isClone = kind === "clone";
      const configuredModelId = isClone ? data.mmxCloneModel : data.mmxDesignModel;
      const target =
        familyModels.find(
          (model) => model.id === configuredModelId && model.operation === (isClone ? "voice-clone" : "voice-design"),
        ) ?? familyModels.find((model) => model.operation === (isClone ? "voice-clone" : "voice-design"));
      const cardKey = isClone ? ("clone" as const) : ("design" as const);
      if (!target) {
        const message = t("node.audioGen.mmx.needModel");
        setCardMessage((current) => ({ ...current, [cardKey]: { tone: "error", text: message } }));
        return;
      }
      const { apiKey, baseUrl } = resolveProviderContext(target);
      if (!apiKey) {
        const message = "请在设置中填写 API Key";
        setCardMessage((current) => ({ ...current, [cardKey]: { tone: "error", text: message } }));
        return;
      }
      if (isClone && !referenceAudio) {
        const message = t("node.audioGen.mmx.needSample");
        setCardMessage((current) => ({ ...current, [cardKey]: { tone: "error", text: message } }));
        return;
      }

      // ⚠️ 必须**先落库再发请求**: 平台按 voice_id 幂等(同一 ID 重复克隆不二次收费),
      // 把 ID 提前写进节点, 失败重试才会沿用同一个, 而不是每点一次生成一个新 ID。
      const existingVoiceId = isClone ? data.mmxCloneVoiceId : data.mmxDesignVoiceId;
      const voiceId =
        typeof existingVoiceId === "string" && existingVoiceId.trim() ? existingVoiceId.trim() : generateMmxVoiceId();
      const rawName = isClone ? data.mmxCloneVoiceName : data.mmxDesignVoiceName;
      // 克隆分支上面已经拦过「没有样音」，这里再兜一次是为了让 TS 收窄类型
      // (TS 不跨 isClone 这个布尔别名收窄 referenceAudio)。
      const sampleSource = referenceAudio ?? "";
      const fallbackName = isClone
        ? sampleSource
            .split(/[\\/]/)
            .pop()
            ?.replace(/\.[^.]+$/, "") || t("node.audioGen.myVoice")
        : (typeof data.voiceDesignPrompt === "string" ? data.voiceDesignPrompt : "").trim().slice(0, 24) ||
          t("node.audioGen.myVoice");
      const name = (typeof rawName === "string" && rawName.trim()) || fallbackName;

      updateNodeData(id, {
        ...(isClone
          ? { mmxCloneVoiceId: voiceId, mmxCloneVoiceName: name }
          : { mmxDesignVoiceId: voiceId, mmxDesignVoiceName: name }),
      });
      const startedAt = Date.now();
      setActiveCard(cardKey);
      setCardMessage((current) => ({ ...current, [cardKey]: undefined }));
      try {
        await canvasAiGateway.setApiKey(target.providerId, apiKey);
        const result = await canvasAiGateway.generateAudioAsset({
          model: target.id,
          prompt: isClone ? name : typeof data.voiceDesignPrompt === "string" ? data.voiceDesignPrompt : "",
          voiceId,
          sampleAudio: isClone ? referenceAudio : undefined,
          previewText: isClone
            ? undefined
            : typeof data.voiceDesignPreviewText === "string"
              ? data.voiceDesignPreviewText
              : "",
          format,
          extraParams: { provider_base_url: baseUrl },
        });
        const profile = saveVoiceProfile({
          name,
          providerId: target.providerId,
          voiceId: result.voiceId,
          source: isClone ? "clone" : "design",
          family: "speech-2.8",
          referenceAudio: isClone ? referenceAudio : undefined,
          designPrompt: isClone ? undefined : typeof data.voiceDesignPrompt === "string" ? data.voiceDesignPrompt : "",
          previewAudio: result.previewAudio,
          status: "ready",
        });
        // 联动: 建好的音色立刻成为「③ 语音合成」的当前音色 —— 三张卡就是这样串起来的。
        updateNodeData(id, {
          voice: result.voiceId,
          voiceProfileId: profile.id,
          ...(isClone
            ? { mmxClonePreviewAudio: result.previewAudio ?? undefined }
            : { mmxDesignPreviewAudio: result.previewAudio ?? undefined }),
        });
        recordGenerationOutcome({
          nodeId: id,
          kind: "audio",
          providerId: target.providerId,
          modelId: target.id,
          size: isClone ? "voice-clone" : "voice-design",
          duration: 0,
          status: "succeeded",
          durationMs: Date.now() - startedAt,
        });
        setCardMessage((current) => ({
          ...current,
          [cardKey]: {
            tone: "success",
            text: t("node.audioGen.mmx.createDone", { name, voiceId: result.voiceId }),
          },
        }));
      } catch (creationError) {
        const resolved = resolveErrorContent(creationError, isClone ? "音色克隆失败" : "音色设计失败");
        setCardMessage((current) => ({ ...current, [cardKey]: { tone: "error", text: resolved.message } }));
        recordGenerationOutcome({
          nodeId: id,
          kind: "audio",
          providerId: target.providerId,
          modelId: target.id,
          size: isClone ? "voice-clone" : "voice-design",
          duration: 0,
          status: "failed",
          errorMessage: resolved.message,
          durationMs: Date.now() - startedAt,
        });
        const runtimeDiagnostics = await getRuntimeDiagnostics().catch(() => null);
        void showErrorDialog(
          resolved.message,
          t("common.error"),
          resolved.details,
          buildGenerationErrorReport({
            errorMessage: resolved.message,
            errorDetails: resolved.details,
            context: {
              sourceType: resolveGenerationSourceType(nodeType),
              providerId: target.providerId,
              requestModel: target.id,
              prompt: isClone ? name : typeof data.voiceDesignPrompt === "string" ? data.voiceDesignPrompt : "",
              extraParams: {
                provider_base_url: baseUrl,
                audio_family: family,
                operation: isClone ? "voice-clone" : "voice-design",
                voice_id: voiceId,
                sample_audio: isClone ? referenceAudio : undefined,
                preview_text: isClone ? undefined : data.voiceDesignPreviewText,
                // 重试会沿用同一个 voice_id, 平台不会重复扣费 —— 这一点写进报告便于排查账单。
                voice_id_idempotent: true,
              },
              appVersion: runtimeDiagnostics?.appVersion,
              osName: runtimeDiagnostics?.osName,
              osVersion: runtimeDiagnostics?.osVersion,
              osBuild: runtimeDiagnostics?.osBuild,
              userAgent: runtimeDiagnostics?.userAgent,
            },
          }),
        );
      } finally {
        setActiveCard(null);
      }
    },
    [
      data,
      family,
      familyModels,
      format,
      id,
      nodeType,
      referenceAudio,
      resolveProviderContext,
      saveVoiceProfile,
      t,
      updateNodeData,
    ],
  );

  /**
   * 音色试听 —— 给**音色库里没有现成试听音频**的音色现场合成一条。
   *
   * 官方原文: 「当前克隆动作不产出试听(试听 = 创建后首次真实合成)」。所以想听到这个音色,
   * 必须再发一次 speech-2.8。这一步是**额外计费**(按字符, 一句 20 字约 $0.0009), 所以做成
   * 用户显式点击, 而不是克隆成功后偷偷发一条。
   *
   * 返回值交给 `useAudioPreview` 去播 —— 本函数只负责「把音频弄到手」, 不碰播放状态,
   * 这样试听动画在全节点是同一套。
   */
  const handlePreviewVoice = useCallback(
    async (voiceIdInput: string): Promise<string | undefined> => {
      const voiceId = voiceIdInput.trim();
      const speechModel = familyModels.find((model) => model.operation === "speech");
      if (!voiceId || !speechModel) return undefined;
      const { apiKey, baseUrl } = resolveProviderContext(speechModel);
      if (!apiKey) {
        setCardMessage((current) => ({ ...current, clone: { tone: "error", text: "请在设置中填写 API Key" } }));
        return undefined;
      }
      setActiveCard("voice-preview");
      try {
        await canvasAiGateway.setApiKey(speechModel.providerId, apiKey);
        const [source] = await canvasAiGateway.generateAudio({
          prompt: t("node.audioGen.previewSentence", { voice: voiceId }),
          model: speechModel.id,
          audioKind: "speech",
          voice: voiceId,
          voiceId,
          format,
          mmxParams: {
            version: typeof data.mmxVersion === "string" ? data.mmxVersion : undefined,
            tier: typeof data.mmxTier === "string" ? data.mmxTier : undefined,
          },
          extraParams: { provider_base_url: baseUrl },
        });
        // 试听结果写回音色档案 —— 这是**这笔钱最值钱的副产品**: 下次再点试听直接播本地
        // 这条, 不再重复发一次按字符计费的合成。以前只落在节点的 mmxClonePreviewAudio 上,
        // 换个节点就又得重新付一次。
        const profile = voiceProfiles.find((item) => item.voiceId === voiceId);
        if (profile) {
          saveVoiceProfile({ ...profile, previewAudio: source });
        }
        // 兼容既有字段: 克隆卡靠它从「生成试听」切换成「试听」。
        if (voiceId === (typeof data.mmxCloneVoiceId === "string" ? data.mmxCloneVoiceId.trim() : "")) {
          updateNodeData(id, { mmxClonePreviewAudio: source });
        }
        if (voiceId === (typeof data.mmxDesignVoiceId === "string" ? data.mmxDesignVoiceId.trim() : "")) {
          updateNodeData(id, { mmxDesignPreviewAudio: source });
        }
        return source;
      } catch (previewError) {
        const resolved = resolveErrorContent(previewError, "试听失败");
        setCardMessage((current) => ({ ...current, clone: { tone: "error", text: resolved.message } }));
        return undefined;
      } finally {
        setActiveCard(null);
      }
    },
    [
      data,
      familyModels,
      format,
      id,
      resolveProviderContext,
      saveVoiceProfile,
      t,
      updateNodeData,
      voiceProfiles,
    ],
  );

  /**
   * 取内置音色的试听音频 —— 「拿到音频」与「放出来」是两件事, 这里只管前者。
   *
   * 播放状态统一由 `useAudioPreview` 持有, 所以调用方是
   * `preview.toggle(key, () => requestBuiltinVoicePreview(id))`:
   * 同一个音色第二次点试听时命中 localStorage 缓存, 不再发第二次请求(它会真计费)。
   */
  const requestBuiltinVoicePreview = useCallback(
    async (previewVoice: string): Promise<string | undefined> => {
      if (!selectedModel) return undefined;
      const cacheKey = `lentalk-audio-voice-preview:${selectedModel.id}:${previewVoice}:${format}`;
      try {
        const cached = window.localStorage.getItem(cacheKey);
        if (cached) return cached;
      } catch {
        // 缓存不可用时照旧现场生成。
      }
      const { apiKey, baseUrl } = resolveProviderContext(selectedModel);
      if (!apiKey) throw new Error(t("node.audioGen.needApiKey"));
      await canvasAiGateway.setApiKey(selectedModel.providerId, apiKey);
      const [generated] = await canvasAiGateway.generateAudio({
        prompt: t("node.audioGen.previewSentence", { voice: previewVoice }),
        model: selectedModel.id,
        audioKind: "speech",
        voice: previewVoice,
        format,
        extraParams: { provider_base_url: baseUrl },
      });
      try {
        window.localStorage.setItem(cacheKey, generated);
      } catch {
        // 缓存不可用时仍然返回本次生成结果。
      }
      return generated;
    },
    [format, resolveProviderContext, selectedModel, t],
  );

  /** 全节点唯一的试听控制器 —— 通用 TTS 面板与海螺三卡片共用, 保证同时只响一条。 */
  const audioPreview = useAudioPreview();

  /**
   * 音乐台里那块「风格描述」输入框的回写。
   *
   * 它绑的仍是节点的 `prompt` 字段(与 AI 音频共用一个数据位), 只是控件搬到面板内部
   * —— 所以提交节奏与顶部提示词框完全一致: 打字时防抖落库, 失焦立即 flush。
   */
  const handleDescriptionChange = useCallback(
    (next: string) => {
      promptDraftRef.current = next;
      setPromptDraft(next);
      scheduleCommit();
    },
    [scheduleCommit],
  );

  // Suno 页的这个框是「歌曲主题/描述」, 不是通用提示词 —— 用专门的例子说清楚。
  const promptPlaceholder = isMmxStudio
    ? t("node.audioGen.mmx.speechPlaceholder")
    : showsSunoStudio
      ? t("node.audioGen.suno.promptPlaceholder")
      : t("node.audioGen.placeholder");

  return (
    <div
      ref={rootRef}
      className={`relative flex h-full flex-col gap-1.5 overflow-visible rounded-[var(--node-radius)] border bg-surface-dark/90 p-2.5 ${selected ? "border-accent shadow-[0_0_0_1px_rgba(59,130,246,0.32)]" : "border-[rgba(255,255,255,0.18)]"}`}
      style={{ width: `${resolvedWidth}px`, height: `${resolvedHeight}px` }}
    >
      <NodeHeader
        className={NODE_HEADER_FLOATING_POSITION_CLASS}
        icon={<KindIcon className="h-4 w-4" />}
        titleText={title}
        editable
        onTitleChange={(displayName) => updateNodeData(id, { displayName })}
        rightSlot={
          <div className="flex items-center gap-1.5">
            {nodePrice ? <NodePriceBadge label={nodePrice.label} title={nodePrice.nativeLabel} /> : null}
            {/* 只有一个家族时不显示选择器 —— AI 音乐节点只有 Suno 一家, 摆一个只有
                单一选项的下拉反而让人以为还有别的可切。 */}
            {/* 家族选择器只留给 AI 音乐节点：AI 音频节点顶部已经有跨平台模型下拉，
                两个「换模型」的入口并排只会让人犹豫该点哪个。 */}
            {familyScope === "music" && familyGroups.length > 1 && (
              <AudioFamilyPicker
                groups={familyGroups}
                value={family}
                onChange={selectFamily}
                label={t("modelParams.model")}
              />
            )}
          </div>
        }
      />

      {/* 顶部提示词框 —— 与「AI 图片」节点同一套：`flex-1` 吃掉控制条之外的剩余高度，
          里面套一层高亮层，把 `@音频N` 画成可点的音频胶囊。
          AI 音乐节点不在这里放 —— 它的「风格描述」是音乐台内部的最后一块大输入区,
          放在节点顶部会把歌词与标题挤到看不见(见 SunoMusicStudio 的布局)。 */}
      {familyScope !== "music" && (
        <div
          className="relative min-h-0 flex-1 rounded-md border border-border-dark bg-bg-dark/60"
          style={{
            minHeight: `${AUDIO_PROMPT_MIN_HEIGHT}px`,
            // 海螺三卡片页要留出大块面板，提示词最多占 45%；其它页面给一个绝对上限，
            // 免得节点被拖得很高时整块变成输入框。
            maxHeight: isMmxStudio ? "45%" : `${AUDIO_PROMPT_MAX_HEIGHT}px`,
          }}
        >
          <div className="relative h-full min-h-0">
            {/* 高亮层在输入框之上(z-20)：输入框自己的文字是透明的，用户看到的
                普通文字与胶囊都来自这一层 —— 两层字体/行高/内边距必须逐字一致。 */}
            <div
              ref={promptHighlightRef}
              aria-hidden="true"
              className="ui-scrollbar pointer-events-none absolute inset-0 z-20 overflow-y-auto overflow-x-hidden text-xs leading-5 text-text-dark"
              style={{ scrollbarGutter: "stable" }}
            >
              <div className="min-h-full whitespace-pre-wrap break-words p-2">
                {renderPromptWithReferenceChips(
                  promptDraft,
                  referenceCounts,
                  {
                    image: upstreamImages,
                    audio: upstreamAudioSources,
                    video: upstreamVideos,
                  },
                  resolveAudioLabel,
                  {
                    onImageClick: (source) => {
                      const displayUrl = resolveImageDisplayUrl(source);
                      if (displayUrl) openImageViewer(displayUrl, upstreamImageViewerList);
                    },
                    onAudioClick: (source, label) => setInputAudioPreview({ url: source, title: label }),
                    onVideoClick: (source, label) => setInputVideoPreview({ url: source, title: label }),
                  },
                  {
                    image: "点击查看大图",
                    audio: t("node.audioGen.previewAsset", "点击试听"),
                    video: "点击播放",
                  },
                )}
              </div>
            </div>
            <textarea
              ref={promptRef}
              value={promptDraft}
              onChange={(event) => {
                const nextValue = event.target.value;
                promptDraftRef.current = nextValue;
                setPromptDraft(nextValue);
                scheduleCommit();
              }}
              onBlur={flushCommit}
              onKeyDown={handlePromptKeyDown}
              onScroll={syncPromptHighlightScroll}
              onMouseDown={(event) => event.stopPropagation()}
              placeholder={promptPlaceholder}
              title={isSunoMusic ? t("node.audioGen.suno.promptHint") : undefined}
              className={`ui-scrollbar nodrag nowheel relative z-10 h-full w-full resize-none overflow-y-auto overflow-x-hidden border-none bg-transparent p-2 text-xs leading-5 text-transparent caret-text-dark outline-none placeholder:text-text-muted/80 [font-family:inherit] ${
                inputText.length > 0 ? "pb-20" : ""
              }`}
              style={{ scrollbarGutter: "stable" }}
            />
            {showReferencePicker && referencePickerItems.length > 0 && (
              <NodeReferencePicker
                anchor={pickerAnchor}
                containerRef={rootRef}
                zoom={zoom}
                entries={referencePickerItems.map((item, index) => ({
                  key: `${item.kind}-${item.source}-${index}`,
                  kind: item.kind,
                  label: item.label,
                  thumbUrl: item.kind === "image" ? item.displayUrl : null,
                  viewerSourceUrl: item.kind === "image" ? item.displayUrl : null,
                  viewerImageList: item.kind === "image" ? upstreamImageViewerList : undefined,
                }))}
                activeIndex={pickerActiveIndex}
                onSelect={(index) => insertReference(index)}
                onHover={setPickerActiveIndex}
                previewAudioTitle={t("node.audioGen.previewAsset", "点击试听")}
                onPreviewAudio={(index) => {
                  const item = referencePickerItems[index];
                  if (item?.kind === "audio") setInputAudioPreview({ url: item.source, title: item.label });
                }}
                previewVideoTitle="点击播放"
                onPreviewVideo={(index) => {
                  const item = referencePickerItems[index];
                  if (item?.kind === "video") setInputVideoPreview({ url: item.source, title: item.label });
                }}
              />
            )}
            {/* 上游接入的文本: 与 AI 视频节点同构 —— 灰色只读行贴在输入框底部,
                一眼确认「连进来的文字确实会进提示词」。生成时会拼在提示词后面。 */}
            {inputText.length > 0 && (
              <div
                aria-hidden="true"
                className="pointer-events-none absolute bottom-0 left-0 right-0 z-30 flex flex-col gap-0 bg-bg-dark/90 p-2 text-xs leading-5 text-text-muted"
              >
                {inputText.slice(0, 3).map((text, index) => (
                  <div
                    key={`input-text-${index}`}
                    className="overflow-hidden text-ellipsis whitespace-nowrap"
                    title={text}
                  >
                    {text}
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}

      {/* 上游输入素材: 与 AI 视频节点同构 —— 连上就有一格缩略图/图标, 点开能看/听, 一眼确认
          「到底收到了什么」。以前这里只有音频, 连了视频/图片完全看不见。 */}
      {inputStripTiles.length > 0 && (
        <div className="flex shrink-0 items-center gap-1.5 overflow-x-auto pb-0.5">
          {inputStripTiles.map((tile) => {
            if (tile.kind === "audio") {
              const audioTile = tile.audioTile;
              // 两条互斥的源：吃 clip 的操作（续写/翻唱/分离/拼接/出片）要 clipId；
              // 「上传翻唱」吃任意音频，用它自己的画布地址（提交前换公网直链）。
              const sunoOperation = isSunoMusic ? normalizeSunoOperation(effectiveSunoOperation) : null;
              const clipField = sunoOperation ? sunoClipNodeField(sunoOperation) : null;
              const audioUrlField = sunoOperation ? sunoAudioUrlNodeField(sunoOperation) : null;
              const sourceField = clipField ?? audioUrlField;
              const sourceValue = clipField ? audioTile.clipId : tile.source;
              const usableAsSource = Boolean(sourceField && sourceValue);
              const activeValue =
                sourceField && typeof data[sourceField as keyof AudioGenNodeData] === "string"
                  ? (data[sourceField as keyof AudioGenNodeData] as string)
                  : "";
              const sourceActive = usableAsSource && activeValue === sourceValue;
              // 只有「这个操作吃 clip、而这条素材没有 clip id」才需要虚线 + 解释。
              const clipMissing = Boolean(isSunoMusic && clipField && !audioTile.clipId);
              const unavailableHint = clipMissing
                ? t(
                    "node.audioGen.suno.sourceUnavailable",
                    "当前操作只接受 Suno 生成的 clip 作源；想用普通音频请把操作切到「上传翻唱」",
                  )
                : "";
              const ignoredHint = tile.used ? "" : " · 当前模型不使用这项参考";
              return (
                <div
                  key={tile.key}
                  role="button"
                  tabIndex={0}
                  className={`nodrag group/ref relative h-9 w-9 shrink-0 cursor-pointer overflow-hidden rounded border transition-colors hover:border-accent ${
                    usableAsSource
                      ? sourceActive
                        ? "border-accent bg-black/40"
                        : "border-border-dark bg-black/40"
                      : clipMissing || !tile.used
                        ? "border-dashed border-border-dark/70 bg-black/25"
                        : "border-border-dark bg-black/40"
                  }`}
                  title={`${tile.label} · ${t(
                    "node.audioGen.previewAsset",
                    "点击试听",
                  )}${clipMissing ? ` · ${unavailableHint}` : ignoredHint}`}
                  onClick={(event) => {
                    event.stopPropagation();
                    setInputAudioPreview({ url: tile.source, title: tile.label });
                  }}
                  onMouseDown={(event) => event.stopPropagation()}
                  onKeyDown={(event) => {
                    if (event.key !== "Enter" && event.key !== " ") return;
                    event.preventDefault();
                    event.stopPropagation();
                    setInputAudioPreview({ url: tile.source, title: tile.label });
                  }}
                >
                  <span className="flex h-full w-full items-center justify-center text-accent">
                    <AudioLines className="h-4 w-4" aria-hidden="true" />
                  </span>
                  {/* hover 盖一枚播放键：36px 的格子里只有一条波形，看不出「点一下能听」。
                      pointer-events-none —— 点击仍然落在格子本身，一处入口。 */}
                  <span className="pointer-events-none absolute inset-0 hidden items-center justify-center bg-black/45 group-hover/ref:flex">
                    <Play className="h-3.5 w-3.5 fill-white text-white" aria-hidden="true" />
                  </span>
                  <span className="pointer-events-none absolute inset-x-0 bottom-0 truncate bg-black/65 px-0.5 text-center text-[9px] leading-[11px] text-white">
                    {tile.label}
                  </span>
                  {/* 能当 Suno 源的那几条给个角标: 点它直接把这个 clip 设为当前操作的源,
                      不用再去下面的下拉里对名字。 */}
                  {usableAsSource && sourceField && (
                    <button
                      type="button"
                      className={`absolute right-0 top-0 flex h-4 w-4 items-center justify-center rounded-bl ${
                        sourceActive ? "bg-accent text-white" : "bg-black/70 text-white/80 hover:bg-accent hover:text-white"
                      }`}
                      title={t("node.audioGen.suno.useAsSource", "把这条设为当前操作的源")}
                      aria-label={t("node.audioGen.suno.useAsSource", "把这条设为当前操作的源")}
                      onClick={(event) => {
                        event.stopPropagation();
                        updateNodeData(id, { [sourceField]: sourceValue } as Partial<AudioGenNodeData>);
                      }}
                      onMouseDown={(event) => event.stopPropagation()}
                    >
                      <Music2 className="h-3 w-3" aria-hidden="true" />
                    </button>
                  )}
                </div>
              );
            }

            const isImage = tile.kind === "image";
            const previewHint = isImage ? "点击查看大图" : "点击播放";
            const ignoredHint = tile.used ? "" : " · 当前模型不使用这项参考";
            const openPreview = () => {
              if (isImage) {
                const viewerUrl = tile.displayUrl ?? resolveImageDisplayUrl(tile.source);
                if (viewerUrl) openImageViewer(viewerUrl, upstreamImageViewerList);
                return;
              }
              setInputVideoPreview({ url: tile.source, title: tile.label });
            };
            return (
              <div
                key={tile.key}
                role="button"
                tabIndex={0}
                className={`nodrag group/ref relative h-9 w-9 shrink-0 cursor-pointer overflow-hidden rounded border transition-colors hover:border-accent ${
                  tile.used
                    ? "border-border-dark bg-black/40"
                    : "border-dashed border-border-dark/70 bg-black/25 opacity-70"
                }`}
                title={`${tile.label} · ${previewHint}${ignoredHint}`}
                data-reference-tile={tile.kind}
                onClick={(event) => {
                  event.stopPropagation();
                  openPreview();
                }}
                onMouseDown={(event) => event.stopPropagation()}
                onKeyDown={(event) => {
                  if (event.key !== "Enter" && event.key !== " ") return;
                  event.preventDefault();
                  event.stopPropagation();
                  openPreview();
                }}
              >
                {isImage && tile.displayUrl ? (
                  <CanvasNodeImage
                    src={tile.displayUrl}
                    alt={tile.label}
                    disableViewer
                    draggable={false}
                    className="pointer-events-none h-full w-full object-cover"
                  />
                ) : (
                  <span className="pointer-events-none relative flex h-full w-full items-center justify-center bg-accent/10 text-accent">
                    <Clapperboard className="h-4 w-4" aria-hidden="true" />
                    <span className="absolute inset-0 hidden items-center justify-center bg-black/45 group-hover/ref:flex">
                      <Play className="h-3.5 w-3.5 fill-white text-white" aria-hidden="true" />
                    </span>
                  </span>
                )}
                <span className="pointer-events-none absolute inset-x-0 bottom-0 truncate bg-black/65 px-0.5 text-center text-[9px] leading-[11px] text-white">
                  {tile.label}
                </span>
              </div>
            );
          })}
        </div>
      )}

      {isMmxStudio ? (
        <div className="flex min-h-0 flex-1 flex-col">
          <MmxVoiceStudio
            models={familyModels}
            data={data}
            onChange={(patch) => updateNodeData(id, patch)}
            speechText={promptDraft}
            isBusy={isGenerating || activeCard !== null}
            activeCard={activeCard}
            cardMessage={cardMessage}
            preview={audioPreview}
            onCreateVoice={(kind) => void handleCreateVoice(kind)}
            onRequestVoicePreview={handlePreviewVoice}
            onGenerateSpeech={() => void handleGenerate()}
          />
        </div>
      ) : showsSunoStudio ? (
        /* Suno 音乐台(AI 音乐节点的主体, 或旧画布里仍停在 Suno 家族的 AI 音频节点):
           一个下拉驱动的表单 —— 12 个 param_schema 字段, 按 operation 显隐。
           通用音乐面板(歌词 + 时长)对它不成立: Suno 没有时长字段, 而它有 8 种操作。 */
        <SunoMusicStudio
          models={familyModels}
          data={data}
          onChange={(patch) => updateNodeData(id, patch)}
          description={promptDraft}
          onDescriptionChange={handleDescriptionChange}
          onDescriptionCommit={flushCommit}
          isBusy={isGenerating}
          clipCandidates={sunoClipCandidates}
          audioCandidates={upstreamAudioTiles}
          activeAction={sunoAction}
          message={sunoMessage}
          onGenerate={() => void handleGenerate()}
          onWriteLyrics={() => void handleWriteLyrics()}
          personas={sunoPersonas}
          onSavePersona={(input) => void handleSavePersona(input)}
          onRemovePersona={(personaId) => {
            removeSunoPersona(personaId);
            // 删掉的正是当前用的那个，就把节点上的引用一起清掉 —— 留着会指向一条不存在的音色。
            if (data.sunoPersonaId === personaId) updateNodeData(id, { sunoPersonaId: "" });
          }}
        />
      ) : (
        <>
          {/* 参数区：高度按内容走，但**不超过节点的 46%** —— 内容多(尤其 indexTTS 的一堆
              参数)就在内部滚，不把提示词挤没；内容少(即梦只有一排工具条)时它只占自己那点高度，
              剩下的全归提示词，节点里不会出现一大片空白。
              `pr-1.5` 给滚动条让位，免得面板里靠右的控件(音色行的试听键等)被压在滚动条下面。 */}
          <div
            className="ui-scrollbar nodrag nowheel flex min-h-0 max-h-[46%] flex-none flex-col gap-2 overflow-y-auto pr-1.5"
          >
            {jimengProfile ? (
              /* 即梦画布 CLI：参数是 CLI flag，不是 HTTP body —— 场景 / 音色 / 时长各按模型档案来。 */
              <JimengAudioPanel
                profile={jimengProfile}
                musicLengthMs={musicLengthMs}
                disabled={isGenerating}
                onChange={(patch) => updateNodeData(id, patch)}
              />
            ) : (
              <AudioVoiceControls
                panel={layout === "music" ? "music" : "speech"}
                model={selectedModel}
                models={familyModels}
                onSelectModel={selectModel}
                voice={voice}
                voiceProfileId={voiceProfileId}
                referenceAudio={referenceAudio}
                indexTtsSecondReferenceAudio={indexTtsSecondReferenceAudio}
                indexTtsLanguage={indexTtsLanguage}
                indexTtsMode={indexTtsMode}
                indexTtsPronunciation={indexTtsPronunciation}
                instructions={instructions}
                speed={speed}
                emotion={emotion}
                emotionIntensity={emotionIntensity}
                format={format}
                isIndexTts={isIndexTts}
                onChange={(patch) => updateNodeData(id, patch)}
                preview={audioPreview}
                onRequestVoicePreview={requestBuiltinVoicePreview}
              />
            )}
            {/* 通用音乐面板(字子动画 `music-2.6` 等): 只有歌词 + 时长, 同步返回音频。
                走 Suno 协议的模型已在上面被 SunoMusicStudio 接管 —— 那边的字段表
                (8 种 operation / version / mode / vocal_gender)对它们不成立。
                即梦音乐模型自带时长滑杆(30~360 秒)，这块就不重复摆了。 */}
            {layout === "music" && !jimengProfile && (
              <>
                <div className="flex items-center gap-2">
                  <span className="shrink-0 text-[11px] text-text-muted">{t("node.audioGen.musicLength")}</span>
                  <select
                    className="nodrag h-8 min-w-0 flex-1 rounded border border-border-dark bg-bg-dark px-1 text-xs text-text-dark"
                    value={musicLengthMs}
                    onChange={(event) => updateNodeData(id, { musicLengthMs: Number(event.target.value) })}
                    aria-label={t("node.audioGen.musicLength")}
                  >
                    {MUSIC_LENGTH_OPTIONS_MS.map((option) => (
                      <option key={option} value={option}>
                        {Math.round(option / 1000)}s
                      </option>
                    ))}
                  </select>
                </div>
                <textarea
                  value={lyrics}
                  onChange={(event) => updateNodeData(id, { lyrics: event.target.value })}
                  onMouseDown={(event) => event.stopPropagation()}
                  placeholder={t("node.audioGen.lyrics")}
                  className="ui-scrollbar nodrag nowheel h-16 w-full shrink-0 resize-none rounded border border-border-dark bg-bg-dark p-2 text-xs leading-5 text-text-dark outline-none placeholder:text-text-muted/80 [font-family:inherit]"
                />
              </>
            )}
          </div>
          {/* 控制条 —— 与 AI 视频节点同一套：底部一行 h-8 圆角控件，模型在左、其他在右，
              菜单往上弹。提示词在上、参数在下，是这个画布所有生成节点的统一读法。 */}
          {familyScope !== "music" && modelOptionGroups.length > 0 ? (
            <div
              className={`relative grid shrink-0 gap-1.5 ${
                jimengProfile?.scenarios?.length
                  ? jimengVoiceEnabled
                    ? "grid-cols-[minmax(0,1fr)_86px_104px]"
                    : "grid-cols-[minmax(0,1fr)_86px]"
                  : jimengVoiceEnabled
                    ? "grid-cols-[minmax(0,1fr)_104px]"
                    : "grid-cols-1"
              }`}
            >
              <button
                type="button"
                className="nodrag flex h-8 w-full min-w-0 items-center justify-between gap-1 rounded border border-border-dark bg-bg-dark px-2 text-left text-xs text-text-dark"
                onClick={(event) => {
                  event.stopPropagation();
                  setOpenControlMenu((current) => (current === "model" ? null : "model"));
                }}
                onMouseDown={(event) => event.stopPropagation()}
                aria-expanded={openControlMenu === "model"}
                aria-label={t("node.audioGen.model")}
              >
                <span className="min-w-0 truncate">
                  {selectedModel
                    ? selectedModel.displayName.replace(/^即梦画布 CLI · /, "")
                    : "请先配置音频模型"}
                </span>
                <ChevronDown
                  className={`h-3.5 w-3.5 shrink-0 transition-transform ${openControlMenu === "model" ? "rotate-180" : ""}`}
                />
              </button>
              {jimengProfile?.scenarios?.length ? (
                <button
                  type="button"
                  className="nodrag flex h-8 items-center justify-between gap-1 rounded border border-border-dark bg-bg-dark px-2 text-[11px] text-text-dark"
                  onClick={(event) => {
                    event.stopPropagation();
                    setOpenControlMenu((current) => (current === "scenario" ? null : "scenario"));
                  }}
                  onMouseDown={(event) => event.stopPropagation()}
                  aria-label="场景"
                >
                  <span className="min-w-0 truncate">
                    {jimengProfile.scenarios.find((item) => item.value === jimengScenarioValue)?.label ?? "场景"}
                  </span>
                  <ChevronDown className="h-3 w-3 shrink-0" />
                </button>
              ) : null}
              {jimengVoiceEnabled ? (
                <button
                  type="button"
                  className="nodrag flex h-8 items-center justify-between gap-1 rounded border border-border-dark bg-bg-dark px-2 text-[11px] text-text-dark disabled:opacity-60"
                  disabled={isGenerating}
                  onClick={(event) => {
                    event.stopPropagation();
                    setOpenControlMenu((current) => (current === "voice" ? null : "voice"));
                  }}
                  onMouseDown={(event) => event.stopPropagation()}
                  aria-label="音色"
                >
                  <span className="min-w-0 truncate">
                    {jimengVoices.find((voice) => voice.voiceId === data.jimengVoiceId)?.voiceName ??
                      (jimengVoicesLoading ? "读取中…" : "音色库")}
                  </span>
                  <ChevronDown className="h-3 w-3 shrink-0" />
                </button>
              ) : null}

              {/* 菜单统一从控制条上方弹出：节点底部就是画布边缘，往下弹会被裁掉。 */}
              {openControlMenu ? (
                <div
                  className="nodrag nowheel absolute bottom-full left-0 right-0 z-30 mb-1 rounded-lg border border-[rgba(255,255,255,0.16)] bg-surface-dark p-2 shadow-xl"
                  onMouseDown={(event) => event.stopPropagation()}
                  onWheelCapture={(event) => event.stopPropagation()}
                >
                  {openControlMenu === "model" ? (
                    <div className="ui-scrollbar max-h-[240px] space-y-2 overflow-y-auto">
                      {modelOptionGroups.map((group) => (
                        <section key={group.label}>
                          <div className="mb-1 px-1 text-[10px] text-text-muted">{group.label}</div>
                          <div className="flex flex-wrap gap-1">
                            {group.models.map((model) => {
                              const active = model.id === selectedModel?.id;
                              return (
                                <button
                                  key={model.id}
                                  type="button"
                                  className={`flex min-h-7 max-w-full items-center gap-1 rounded-md border px-2 py-1 text-[11px] leading-4 transition-colors ${
                                    active
                                      ? "border-accent/50 bg-accent/15 text-text-dark"
                                      : "border-[rgba(255,255,255,0.12)] bg-bg-dark/65 text-text-muted hover:border-[rgba(255,255,255,0.2)] hover:text-text-dark"
                                  }`}
                                  onClick={(event) => {
                                    event.stopPropagation();
                                    selectAnyModel(model.id);
                                    setOpenControlMenu(null);
                                  }}
                                >
                                  <span className="break-words">
                                    {model.displayName.replace(/^即梦画布 CLI · /, "")}
                                  </span>
                                  {model.isNew ? (
                                    <span className="shrink-0 rounded bg-accent/20 px-1 text-[9px] text-accent">
                                      New
                                    </span>
                                  ) : null}
                                </button>
                              );
                            })}
                          </div>
                        </section>
                      ))}
                    </div>
                  ) : null}
                  {openControlMenu === "scenario" && jimengProfile?.scenarios ? (
                    <div className="flex flex-col gap-1">
                      {jimengProfile.scenarios.map((item) => (
                        <button
                          key={item.value}
                          type="button"
                          className={`flex h-7 items-center justify-between rounded px-2 text-[11px] ${
                            item.value === jimengScenarioValue
                              ? "bg-accent/15 text-text-dark"
                              : "text-text-muted hover:bg-white/5 hover:text-text-dark"
                          }`}
                          onClick={(event) => {
                            event.stopPropagation();
                            updateNodeData(id, { jimengScenario: item.value });
                            setOpenControlMenu(null);
                          }}
                        >
                          {item.label}
                          {item.value === jimengScenarioValue ? <span className="text-accent">✓</span> : null}
                        </button>
                      ))}
                    </div>
                  ) : null}
                  {openControlMenu === "voice" ? (
                    <div className="flex flex-col gap-1">
                      <input
                        className="nodrag h-7 w-full rounded border border-border-dark bg-bg-dark px-2 text-[11px] text-text-dark outline-none placeholder:text-text-muted/70"
                        placeholder="搜索音色"
                        value={voiceQuery}
                        onChange={(event) => setVoiceQuery(event.target.value)}
                        onMouseDown={(event) => event.stopPropagation()}
                      />
                      {jimengVoiceError ? (
                        <span className="px-1 text-[9px] leading-3.5 text-red-400">{jimengVoiceError}</span>
                      ) : null}
                      <div className="ui-scrollbar max-h-[200px] overflow-y-auto">
                        <button
                          type="button"
                          className={`flex h-7 w-full items-center justify-between rounded px-2 text-[11px] ${
                            !data.jimengVoiceId ? "bg-accent/15 text-text-dark" : "text-text-muted hover:bg-white/5"
                          }`}
                          onClick={(event) => {
                            event.stopPropagation();
                            updateNodeData(id, { jimengVoiceId: "", voice: "" });
                            setOpenControlMenu(null);
                          }}
                        >
                          默认音色
                          {!data.jimengVoiceId ? <span className="text-accent">✓</span> : null}
                        </button>
                        {jimengVoices
                          .filter((voice) =>
                            voiceQuery.trim() ? voice.voiceName.includes(voiceQuery.trim()) : true,
                          )
                          .map((voice) => (
                            <button
                              key={voice.voiceId}
                              type="button"
                              className={`flex h-7 w-full items-center justify-between rounded px-2 text-[11px] ${
                                voice.voiceId === data.jimengVoiceId
                                  ? "bg-accent/15 text-text-dark"
                                  : "text-text-muted hover:bg-white/5 hover:text-text-dark"
                              }`}
                              onClick={(event) => {
                                event.stopPropagation();
                                // `voice` 是通用字段（下游/历史数据都读它），
                                // `jimengVoiceId` 才是提交用的稳定 ID —— 两个一起写。
                                updateNodeData(id, { jimengVoiceId: voice.voiceId, voice: voice.voiceId });
                                setOpenControlMenu(null);
                              }}
                            >
                              <span className="truncate">{voice.voiceName}</span>
                              {voice.voiceId === data.jimengVoiceId ? (
                                <span className="text-accent">✓</span>
                              ) : null}
                            </button>
                          ))}
                      </div>
                    </div>
                  ) : null}
                </div>
              ) : null}
            </div>
          ) : null}
          {error && <span className="line-clamp-2 text-[11px] text-red-400">{error}</span>}
          <button
            type="button"
            disabled={
              isGenerating ||
              !selectedModel ||
              // 与 AI 视频节点一致：上游接入了文本时，空提示词也能生成（生成时会把上游文本拼进来）。
              (!promptDraft.trim() && inputText.length === 0) ||
              // 海螺必须选音色；其余家族沿用旧规则（语音要音色，音乐不用）。
              (isMmxStudio && !voice) ||
              (!isMmxStudio && !jimengProfile && layout !== "music" && !voice) ||
              // 即梦：「文本朗读」场景 / 纯 TTS 模型的音色是必填的。
              (jimengRequiresVoice && !data.jimengVoiceId)
            }
            onClick={() => void handleGenerate()}
            className="nodrag mt-auto flex h-8 items-center justify-center gap-1.5 rounded-md bg-accent text-xs font-medium text-white disabled:cursor-not-allowed disabled:opacity-45"
          >
            {isGenerating ? (
              <LoaderCircle className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <Sparkles className="h-3.5 w-3.5" />
            )}
            {isGenerating ? t("node.audioGen.generating") : t("node.audioGen.generate")}
          </button>
        </>
      )}

      {/* 试听失败(缺密钥 / 网络 / 音色无效)在这里露一句 —— 试听不属于生成流程,
          既不弹错误框, 也不该塞进某张卡片的消息区(通用 TTS 面板根本没有卡片)。 */}
      {audioPreview.error && <span className="line-clamp-2 text-[11px] text-red-400">{audioPreview.error}</span>}

      <Handle
        id="target"
        type="target"
        position={Position.Left}
        className="!h-6 !w-6 !border-[8px] !border-surface-dark !bg-accent"
      />
      <Handle
        id="source"
        type="source"
        position={Position.Right}
        className="!h-6 !w-6 !border-[8px] !border-surface-dark !bg-accent"
      />
      <NodeResizeHandle
        minWidth={AUDIO_GEN_NODE_MIN_WIDTH}
        minHeight={AUDIO_GEN_NODE_MIN_HEIGHT}
        maxWidth={AUDIO_GEN_NODE_MAX_WIDTH}
        maxHeight={AUDIO_GEN_NODE_MAX_HEIGHT}
      />

      {/* 输入素材试听弹窗 —— 组件自带 portal 到 body（节点在 React Flow 的 transform
          容器里，不 portal 的 fixed 会跟着画布缩放跑偏）。 */}
      <AudioViewerModal
        open={inputAudioPreview !== null}
        audioUrl={inputAudioPreview?.url ?? ""}
        title={inputAudioPreview?.title}
        onClose={() => setInputAudioPreview(null)}
      />
      {/* 视频查看器同 VideoViewerModal：节点在 React Flow transform 容器里，必须 portal 到 body。 */}
      {inputVideoPreview !== null &&
        createPortal(
          <VideoViewerModal
            open
            videoUrl={inputVideoPreview.url}
            title={inputVideoPreview.title}
            onClose={() => setInputVideoPreview(null)}
          />,
          document.body,
        )}
    </div>
  );
});

AudioGenNode.displayName = "AudioGenNode";
