import { useCallback, useEffect, useRef, useState, type ChangeEvent, type ReactNode } from "react";
import { isTauri } from "@tauri-apps/api/core";
import { open } from "@tauri-apps/plugin-dialog";
import {
  Check,
  ChevronDown,
  Eraser,
  Info,
  LoaderCircle,
  Maximize2,
  Minimize2,
  Music2,
  ShieldCheck,
  Sparkles,
  Upload,
  Wand2,
  X,
} from "lucide-react";
import { useTranslation } from "react-i18next";

import { persistLibraryAssetBinary, persistLibraryAssetFile } from "@/commands/assetLibrary";
import {
  isSunoDurationInvalid,
  normalizeSunoBitrate,
  normalizeSunoMode,
  normalizeSunoOperation,
  normalizeSunoSampleRate,
  normalizeSunoVersion,
  normalizeSunoVocalGender,
  SUNO_BITRATES,
  SUNO_DURATION_MAX,
  SUNO_DURATION_MIN,
  SUNO_DURATION_PRESETS,
  SUNO_MODES,
  SUNO_MODE_LABEL_KEYS,
  SUNO_MUSIC_UNIT_PRICE,
  SUNO_OPERATION_HINT_KEYS,
  SUNO_OPERATION_LABEL_KEYS,
  SUNO_OPERATION_SPECS,
  SUNO_PERSONA_NAME_MAX,
  SUNO_SAMPLE_RATES,
  SUNO_SAMPLE_RATE_LABEL_KEYS,
  SUNO_STABLE_VERSION,
  SUNO_VERSIONS,
  SUNO_VERSION_LABEL_KEYS,
  SUNO_VOCAL_GENDERS,
  SUNO_VOCAL_GENDER_LABEL_KEYS,
  SUNO_WILD_VERSION,
  SUNO_VALIDATION_MESSAGE_KEYS,
  validateSunoMusicInput,
  type SunoOperation,
} from "@/commands/sunoMusic";
import type { AudioGenNodeData } from "@/features/canvas/domain/canvasNodes";
import type { SavedSunoPersona } from "@/stores/settingsStore";
import type { AudioModelDefinition } from "@/features/canvas/models";

import { SunoTagPicker } from "./SunoTagPicker";
import { joinTagList, parseTagList, SUNO_NEGATIVE_TAG_GROUPS, SUNO_STYLE_TAG_GROUPS } from "./sunoTagLibrary";

/** 上游连线上可用来当「源 clip」的候选。 */
export interface SunoClipCandidate {
  clipId: string;
  /** 展示名(上游节点的显示名)。 */
  label: string;
}

/**
 * 上游连线上的一音频素材 —— 「上传翻唱」用它当源。
 *
 * 与 `SunoClipCandidate` 的区别: 这里**不需要 clip id**, 普通 mp3 也能当源;
 * 提交前由链路层把 `source` 换成公网直链(`uploadZhiniaoReferenceAsset`)。
 */
export interface SunoAudioCandidate {
  /** 画布里的原始地址（本地路径 / `asset://` / 公网 URL）。 */
  source: string;
  label: string;
  /** 是不是 Suno 自己生成的结果（有 clip id）—— 两种源都可用, 只是展示上有区分。 */
  clipId?: string;
}

export type SunoMusicStudioProps = {
  /** 音乐家族里走 Suno 协议的模型。 */
  models: AudioModelDefinition[];
  data: AudioGenNodeData;
  onChange: (patch: Partial<AudioGenNodeData>) => void;
  /** 节点主输入框的文本 —— 即 Suno 的「主题 / 描述」。 */
  description: string;
  /** 风格描述直接在面板里编辑, 这两条把它写回节点(防抖 + 失焦 flush)。 */
  onDescriptionChange: (next: string) => void;
  onDescriptionCommit: () => void;
  isBusy: boolean;
  /** 从上游连线里捞到的源 clip。 */
  clipCandidates: SunoClipCandidate[];
  /** 从上游连线里捞到的全部音频素材（「上传翻唱」的候选，普通 mp3 也能用）。 */
  audioCandidates: SunoAudioCandidate[];
  /** 当前节点正在跑哪种动作(生成 / 写词 / 存音色), 用来只转对应的那个圈。 */
  activeAction: "generate" | "lyrics" | "persona" | null;
  message?: { tone: "error" | "success"; text: string };
  onGenerate: () => void;
  /** AI 写词 —— 产出的是歌词文本, 会回填到歌词框。 */
  onWriteLyrics: () => void;
  /** 本机保存的歌手音色库（跨节点复用）。 */
  personas: SavedSunoPersona[];
  /** 把一首曲子的人声存成歌手音色；成功后节点会把它设为当前音色。 */
  onSavePersona: (input: { name: string; clipId: string }) => void;
  onRemovePersona: (personaId: string) => void;
};

const PILL_CLASS =
  "nodrag flex h-7 shrink-0 items-center gap-1 rounded-full border border-border-dark bg-bg-dark/80 px-2.5 text-[11px] leading-none text-text-dark transition-colors hover:border-white/25 disabled:cursor-not-allowed disabled:opacity-45";
const PILL_ACTIVE_CLASS = "border-accent/70 bg-accent/15 text-accent";
/**
 * 文本域的基础样式 —— **不含边框与底色**。
 *
 * 之前把 `border-none bg-transparent` 塞进基础类、再由调用方追加 `border / bg-*`，
 * 两组工具类的优先级由生成顺序决定，结果歌词框的边框被 `border-none` 吃掉，
 * 看上去就是一个「没有输入框」的裸文本。
 * 现在拆成两个常量：自带边框的给歌词用，透明的给「外层已经画了框」的风格描述用。
 */
const TEXTAREA_BASE =
  "nodrag nowheel ui-scrollbar w-full resize-none p-2 text-[11px] leading-5 text-text-dark outline-none placeholder:text-text-muted/70 [font-family:inherit]";
const TEXTAREA_BOXED = `${TEXTAREA_BASE} rounded-md border border-border-dark bg-bg-dark/60 focus:border-white/25`;
const TEXTAREA_BARE = `${TEXTAREA_BASE} bg-transparent`;

function readString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

type PillOption = { value: string; label: string; hint?: string };

/**
 * 深色胶囊下拉 —— **不用原生 `<select>`**。
 *
 * 原生 select 的弹层由操作系统绘制，暗色界面里会弹出一块白底列表（选项还经常是
 * 浅灰字），既突兀又看不清。这里自己画一层浮层：暗底、选中项高亮 + 勾选。
 *
 * `placement` 决定向上还是向下展开：参数栏在节点底部，向上弹才不会超出节点。
 */
function PillSelect({
  label,
  value,
  options,
  onChange,
  disabled,
  title,
  placement = "up",
  align = "left",
  className,
  panelClassName,
}: {
  label?: string;
  value: string;
  options: PillOption[];
  onChange: (next: string) => void;
  disabled?: boolean;
  title?: string;
  placement?: "up" | "down";
  align?: "left" | "right";
  className?: string;
  /** 浮层附加样式（宽度 / 最大高度）—— 模式菜单条目多，需要更宽的板子。 */
  panelClassName?: string;
}) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const current = options.find((option) => option.value === value) ?? options[0];

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: MouseEvent) => {
      if (rootRef.current?.contains(event.target as globalThis.Node)) return;
      setOpen(false);
    };
    document.addEventListener("mousedown", onPointerDown, true);
    return () => document.removeEventListener("mousedown", onPointerDown, true);
  }, [open]);

  return (
    <div ref={rootRef} className={`relative shrink-0 ${className ?? ""}`}>
      <button
        type="button"
        className={`${PILL_CLASS} pr-2`}
        disabled={disabled}
        title={title}
        aria-haspopup="listbox"
        aria-expanded={open}
        onClick={() => setOpen((previous) => !previous)}
      >
        {label ? <span className="shrink-0 text-text-muted">{label}</span> : null}
        <span className="max-w-[120px] truncate">{current?.label ?? value}</span>
        <ChevronDown className={`h-3 w-3 shrink-0 transition-transform ${open ? "rotate-180" : ""}`} />
      </button>
      {open && (
        <div
          role="listbox"
          className={`nodrag nowheel absolute z-40 max-h-56 min-w-full overflow-y-auto rounded-lg border border-[rgba(255,255,255,0.16)] bg-surface-dark p-1 shadow-xl ui-scrollbar ${
            panelClassName ?? ""
          } ${
            placement === "up" ? "bottom-[calc(100%+6px)]" : "top-[calc(100%+6px)]"
          } ${align === "right" ? "right-0" : "left-0"}`}
          onWheelCapture={(event) => event.stopPropagation()}
        >
          {options.map((option) => {
            const active = option.value === value;
            return (
              <button
                key={option.value}
                type="button"
                role="option"
                aria-selected={active}
                className={`flex w-full items-start gap-1.5 rounded px-2 py-1 text-left text-[11px] leading-4 transition-colors ${
                  active ? "bg-accent/15 text-accent" : "text-text-dark hover:bg-white/5"
                }`}
                onClick={() => {
                  onChange(option.value);
                  setOpen(false);
                }}
              >
                <span className="min-w-0 flex-1">
                  <span className="block truncate">{option.label}</span>
                  {option.hint ? (
                    <span className="block text-[10px] leading-3 text-text-muted">{option.hint}</span>
                  ) : null}
                </span>
                {active ? <Check className="mt-0.5 h-3 w-3 shrink-0" /> : null}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

/**
 * 标签库的「已选 chips」行 —— 与标签库共用一个字段值。
 *
 * 取消勾选直接走 `toggleTag`（同一个解析器），不会出现「点了 ✕ 但值里还在」的错位。
 */
function TagChips({
  value,
  onChange,
  emptyHint,
}: {
  value: string;
  onChange: (next: string) => void;
  emptyHint: string;
}) {
  const tags = parseTagList(value);
  if (tags.length === 0) {
    return <span className="text-[10px] leading-4 text-text-muted/70">{emptyHint}</span>;
  }
  return (
    <div className="flex flex-wrap gap-1">
      {tags.map((tag) => (
        <span
          key={tag}
          className="flex h-5 items-center gap-1 rounded border border-border-dark bg-bg-dark/70 pl-1.5 pr-1 text-[10px] leading-none text-text-dark"
        >
          {tag}
          <button
            type="button"
            className="nodrag flex h-3.5 w-3.5 items-center justify-center rounded text-text-muted hover:bg-white/10 hover:text-text-dark"
            aria-label={`${tag} ✕`}
            onClick={() => onChange(joinTagList(tags.filter((item) => item !== tag)))}
          >
            <X className="h-2.5 w-2.5" />
          </button>
        </span>
      ))}
    </div>
  );
}

/**
 * 知鸟 Suno 音乐台 —— 一块面板做完「写歌 → 定规格 → 出片」。
 *
 * 三条设计约束（都是踩过之后定下的）：
 *   1. **「上传音色」只负责上传，「模式」只负责换模式**：两个按钮各管一件事。
 *      默认模式是「文生歌曲」（不需要素材，此时上传音色是禁用的）；需要音频的模式
 *      （上传翻唱）先把模式切过去，上传按钮才可用 —— 避免「填了源却还在生成模式」
 *      这种白扣费的局面。源 clip（续写/翻唱/分离/出片/拼接）不在面板里选：点节点
 *      顶部素材条右上角的音符角标即可设为源；
 *   2. **风格只有一处输入**：风格标签库与排除风格库都挂在「风格描述」下面，点标签就是
 *      在描述这首歌，不再另设同名的输入框；
 *   3. **下拉一律自绘**：原生 `<select>` 的弹层是系统白底，暗色界面里看不清，所以
 *      参数栏、模式菜单、源 clip 全部走 `PillSelect`。
 *
 * 字段与平台的对应关系以 `@/commands/sunoMusic` 的 `SUNO_OPERATION_SPECS` 为唯一来源：
 * 面板只负责「把用户的选择写进节点字段」，能不能提交由 `validateSunoMusicInput` 判。
 */
export function SunoMusicStudio({
  models,
  data,
  onChange,
  description,
  onDescriptionChange,
  onDescriptionCommit,
  isBusy,
  clipCandidates,
  audioCandidates,
  activeAction,
  message,
  onGenerate,
  onWriteLyrics,
  personas,
  onSavePersona,
  onRemovePersona,
}: SunoMusicStudioProps) {
  const { t } = useTranslation();

  const rawOperation = readString(data.sunoOperation);
  const operation: SunoOperation = normalizeSunoOperation(rawOperation);
  const selectedModel = models.find((model) => model.id === readString(data.model));
  const supportedOperations = selectedModel?.sunoSupportedOperations;
  /** 模型不支持的操作一律不出现（RunningHub 的单曲目应用只注册了 generate）。 */
  const opSupported = useCallback(
    (candidate: SunoOperation) => !supportedOperations || supportedOperations.includes(candidate),
    [supportedOperations],
  );

  /**
   * 面板上的「模式」只有 7 个入口（默认文生歌曲 + 用户列的 6 种动作），
   * 但它们背后可能是**两个平台操作**：同一件事，素材是「已生成的曲子」就走 clip 那条，
   * 是「上传的音频」就走 upload_* 那条。平台对两者分别有专门的 operation。
   */
  const clipSource = {
    cover: readString(data.sunoCoverClipId).trim(),
    extend: readString(data.sunoContinueClipId).trim(),
    clip: readString(data.sunoClipId).trim(),
  };

  type StudioIntent =
    | "generate"
    | "cover"
    | "extend"
    | "reference"
    | "addVocals"
    | "addInstrumental"
    | "sample";

  /** 某个模式在当前素材下该用哪个平台操作。 */
  const opForIntent = useCallback(
    (intent: StudioIntent): SunoOperation => {
      switch (intent) {
        case "cover":
          // 有已生成的曲子 → cover；只有上传音频 → upload_cover（平台免 import 的那条）。
          return clipSource.cover ? "cover" : "upload_cover";
        case "extend":
          return clipSource.extend ? "extend" : "upload_extend";
        case "reference":
          return "inspo";
        case "addVocals":
          return "add_vocals";
        case "addInstrumental":
          return "add_instrumental";
        case "sample":
          return "sample";
        default:
          return "generate";
      }
    },
    [clipSource.cover, clipSource.extend],
  );

  /** 当前操作反推回模式 —— 节点里存的是操作，界面要显示成模式。 */
  const intentOfOperation = (op: SunoOperation): StudioIntent => {
    if (op === "cover" || op === "upload_cover") return "cover";
    if (op === "extend" || op === "upload_extend") return "extend";
    if (op === "inspo") return "reference";
    if (op === "add_vocals") return "addVocals";
    if (op === "add_instrumental") return "addInstrumental";
    if (op === "sample") return "sample";
    return "generate";
  };

  const intentOrder: StudioIntent[] = [
    "generate",
    "cover",
    "extend",
    "reference",
    "addVocals",
    "addInstrumental",
    "sample",
  ];
  /**
   * 旧节点可能存着本次改版前才有的操作（分离 / 出片 / 拼接 / 存储音色…）。
   * 那些不在新模式表里，一律回落成「文生歌曲」，面板永远显示一个能提交的模式。
   */
  const effectiveIntent: StudioIntent = intentOrder.includes(intentOfOperation(operation))
    ? intentOfOperation(operation)
    : "generate";
  /**
   * 「Suno 工具」挖出来的三个操作（加一条音轨 / 重写某一段 / 和另一首混搭）
   * 不在模式下拉里 —— 它们是从某首歌的菜单直接落到节点上的。这类操作**原样沿用**
   * 节点里存的值，不能被 `opForIntent` 回落到「文生歌曲」。
   */
  const TOOL_OPERATIONS: SunoOperation[] = ["add_stem", "replace_section", "mashup"];
  const isToolOperation = TOOL_OPERATIONS.includes(operation);
  const effectiveOperation: SunoOperation = isToolOperation ? operation : opForIntent(effectiveIntent);
  const spec = SUNO_OPERATION_SPECS[effectiveOperation];
  /**
   * 「上传音色」什么时候可用：
   *   - 操作本身吃上传音频（翻唱上传 / 上传续写 / 参考生成）；
   *   - 或者吃 clip、但允许用上传音频先 import 换 clip（加人声 / 加伴奏 / 截一段扩写）。
   * 默认的文生歌曲不吃任何素材，所以按钮是禁用的。
   */
  const canUploadAudio = spec.audioUrlSource !== null || spec.clipSource === "clip_id";
  const needsClipSource = spec.clipSource !== null;

  const mode = normalizeSunoMode(readString(data.sunoMode));
  const version = normalizeSunoVersion(readString(data.sunoVersion));
  const vocalGender = normalizeSunoVocalGender(readString(data.sunoVocalGender));
  const sampleRate = normalizeSunoSampleRate(data.sunoSampleRate);
  const bitrate = normalizeSunoBitrate(data.sunoBitrate);
  const durationValue =
    typeof data.sunoDurationSeconds === "number" && Number.isFinite(data.sunoDurationSeconds)
      ? String(Math.round(data.sunoDurationSeconds))
      : "";
  const durationInvalid = isSunoDurationInvalid(durationValue);
  const personaId = readString(data.sunoPersonaId);
  /** 「稳定优先」= 版本是 v6 标准版; 关掉即 v6 Wild。见 SUNO_STABLE_VERSION 的注释。 */
  const stablePriority = data.sunoStablePriority !== false;

  const lyrics = readString(data.lyrics);
  const style = readString(data.sunoStyle);
  const title = readString(data.sunoTitle);
  const negativeTags = readString(data.sunoNegativeTags);
  const continueAt = readString(data.sunoContinueAt);
  const startS = readString(data.sunoStartS);
  const endS = readString(data.sunoEndS);

  /**
   * 上传音频只有一个槽位（`sunoCoverAudioUrl`）—— 三种平台字段（cover_audio_url /
   * audio_url / audio_urls）都从它取值，加人声/加伴奏/截段这类走 clip 的模式也用它
   * 兜底（链路会先 import 换 clip）。所以这里**不能**按当前操作去取，否则切到 clip
   * 模式后明明传过音频却显示成没传。
   */
  const coverAudioUrl = readString(data.sunoCoverAudioUrl);
  /** 上游音频去重（同一段音频可能被多个节点指向）。 */
  const audioOptions = audioCandidates.filter(
    (candidate, index) =>
      candidate.source?.trim() && audioCandidates.findIndex((item) => item.source === candidate.source) === index,
  );

  // 本地校验与链路层**同一个函数** —— UI 显示「能点」而请求被判非法, 或反过来,
  // 都会白扣一次费(平台按提交次数计费)。
  const invalid = validateSunoMusicInput({
    operation: effectiveOperation,
    prompt: description,
    mode,
    lyrics,
    clipId: readString(data.sunoClipId),
    continueClipId: readString(data.sunoContinueClipId),
    coverClipId: readString(data.sunoCoverClipId),
    coverAudioUrl,
    sourceAudioUrl: coverAudioUrl,
    startS,
    endS,
    infillLyrics: readString(data.sunoInfillLyrics),
    secondClipId: readString(data.sunoSecondClipId),
    durationSeconds: durationValue,
    personaId,
  });
  const canGenerate = !isBusy && models.length > 0 && invalid === null;
  const canWriteLyrics =
    !isBusy &&
    models.length > 0 &&
    description.trim().length > 0 &&
    (!supportedOperations || supportedOperations.includes("lyrics"));

  const [lyricsExpanded, setLyricsExpanded] = useState(false);
  const [personaOpen, setPersonaOpen] = useState(false);
  const [personaDraftName, setPersonaDraftName] = useState("");
  const [personaClipDraft, setPersonaClipDraft] = useState("");
  const [savingAudio, setSavingAudio] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const personaRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!personaOpen) return;
    const onPointerDown = (event: MouseEvent) => {
      if (personaRef.current?.contains(event.target as globalThis.Node)) return;
      setPersonaOpen(false);
    };
    document.addEventListener("mousedown", onPointerDown, true);
    return () => document.removeEventListener("mousedown", onPointerDown, true);
  }, [personaOpen]);

  /**
   * 把「上传音色」的源写到节点。
   *
   * 同时把操作切到 `upload_cover` —— 用户点这个按钮的意图就是「用这段音频翻唱」，
   * 把源填好了却停在 `generate` 上，提交出去是一首全新的歌（钱照扣）。
   */
  const applyCoverAudio = useCallback(
    (source: string) => {
      onChange({ sunoCoverAudioUrl: source, sunoOperation: "upload_cover" });
    },
    [onChange],
  );

  const persistPickedFile = useCallback(async (file: File) => {
    const extension = file.name.split(".").pop()?.trim() || "mp3";
    const nativePath = (file as File & { path?: unknown }).path;
    return isTauri() && typeof nativePath === "string" && nativePath.trim()
      ? await persistLibraryAssetFile(nativePath, extension)
      : await persistLibraryAssetBinary(new Uint8Array(await file.arrayBuffer()), extension);
  }, []);

  const chooseLocalAudio = useCallback(async () => {
    if (!isTauri()) {
      fileInputRef.current?.click();
      return;
    }
    const selected = await open({
      multiple: false,
      filters: [{ name: t("node.audioGen.sampleAudio"), extensions: ["mp3", "wav", "m4a", "aac", "flac", "ogg"] }],
    });
    if (!selected || Array.isArray(selected)) return;
    setSavingAudio(true);
    try {
      const extension = selected.split(".").pop()?.trim() || "mp3";
      applyCoverAudio(await persistLibraryAssetFile(selected, extension));
    } finally {
      setSavingAudio(false);
    }
  }, [applyCoverAudio, t]);

  const onFileInputChange = useCallback(
    async (event: ChangeEvent<HTMLInputElement>) => {
      const file = event.target.files?.[0];
      event.target.value = "";
      if (!file) return;
      setSavingAudio(true);
      try {
        applyCoverAudio(await persistPickedFile(file));
      } finally {
        setSavingAudio(false);
      }
    },
    [applyCoverAudio, persistPickedFile],
  );

  /**
   * 选模式。
   *
   * 选「上传翻唱」时顺手打开文件选择 —— 这是「先选模式再选素材」这条流程的下一步，
   * 不给用户再去找一次按钮。取消选择也不会丢模式：下面那块「源音频」区还在。
   */
  /**
   * 换模式。
   *
   * 不再顺手开文件对话框：「上传音色」是独立的动作按钮，模式只负责换模式。
   * 两者绑在一起时，用户想「先看看别的模式」也会被弹一个文件选择框拦下来。
   */
  const selectIntent = useCallback(
    (next: StudioIntent) => {
      if (next === effectiveIntent) return;
      // 写进节点的是**平台操作**（cover / upload_cover …），界面显示的是模式。
      onChange({ sunoOperation: opForIntent(next) });
    },
    [effectiveIntent, onChange, opForIntent],
  );

  const toggleStablePriority = useCallback(() => {
    const next = !stablePriority;
    onChange({
      sunoStablePriority: next,
      // 开关与版本是同一件事的两种写法：开 = v6 标准版，关 = v6 Wild。
      sunoVersion: next ? SUNO_STABLE_VERSION : SUNO_WILD_VERSION,
    });
  }, [onChange, stablePriority]);

  const personaSourceClipId =
    personaClipDraft || readString(data.sunoClipId).trim() || clipCandidates[0]?.clipId || "";
  const personaEntry = personas.find((item) => item.id === personaId);
  const personaLabel = personaId
    ? t("node.audioGen.suno.personaChosen", {
        id: personaEntry?.name ?? (personaId.length > 10 ? `${personaId.slice(0, 10)}…` : personaId),
      })
    : t("node.audioGen.suno.personaNone");
  const coverAudioLabel = coverAudioUrl
    ? coverAudioUrl.split(/[\\/]/).pop() || coverAudioUrl
    : t("node.audioGen.suno.coverAudioUnset");

  /**
   * 模式菜单：**文生歌曲永远在第一位**，其余按平台 enum 顺序。
   *
   * 用 Set 去重是因为 `SUNO_MEDIA_OPERATIONS` 本身已含 `generate`，直接拼接会出现
   * 两条「文生歌曲」；而某些渠道的自定义操作子集里未必有 generate，所以以它打头再并集。
   */
  const intentLabelKeys: Record<StudioIntent, string> = {
    generate: "node.audioGen.suno.intents.generate",
    cover: "node.audioGen.suno.intents.cover",
    extend: "node.audioGen.suno.intents.extend",
    reference: "node.audioGen.suno.intents.reference",
    addVocals: "node.audioGen.suno.intents.addVocals",
    addInstrumental: "node.audioGen.suno.intents.addInstrumental",
    sample: "node.audioGen.suno.intents.sample",
  };
  /** 每个模式背后可能的平台操作 —— 用来在模型不支持时把它从菜单里摘掉。 */
  const intentOperations: Record<StudioIntent, SunoOperation[]> = {
    generate: ["generate"],
    cover: ["cover", "upload_cover"],
    extend: ["extend", "upload_extend"],
    reference: ["inspo"],
    addVocals: ["add_vocals"],
    addInstrumental: ["add_instrumental"],
    sample: ["sample"],
  };
  const baseModeOptions = intentOrder
    .filter((intent) => intentOperations[intent].some(opSupported))
    .map((intent) => ({
      value: intent as string,
      label: t(intentLabelKeys[intent]),
      hint:
        intent === "generate"
          ? t("node.audioGen.suno.modeHintGenerate")
          : t("node.audioGen.suno.modeHintNeedsSource"),
    }));
  /** 工具操作没有对应的「模式」，临时插一项，让下拉能显示当前状态。 */
  const modeOptions = isToolOperation
    ? [
        {
          value: operation as string,
          label: t(SUNO_OPERATION_LABEL_KEYS[operation]),
          hint: t("node.audioGen.suno.modeHintNeedsSource"),
        },
        ...baseModeOptions,
      ]
    : baseModeOptions;

  /** 参数栏里那些「标签 + 值」的胶囊，统一走自绘下拉。 */
  const renderParam = (
    labelKey: string,
    value: string,
    options: PillOption[],
    onPick: (next: string) => void,
    extra?: { disabled?: boolean; title?: string },
  ): ReactNode => (
    <PillSelect
      label={t(labelKey)}
      value={value}
      options={options}
      onChange={onPick}
      disabled={extra?.disabled}
      title={extra?.title}
    />
  );

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2">
      {/* ---- 顶栏：上传音色 + 模式 + 计费 ----
          两个按钮职责分开：「上传音色」只负责选本地音频（仅上传翻唱模式可用），
          「模式」下拉负责换模式（文生歌曲 / 上传翻唱 / 续写 / 分离 …）。 */}
      <div className="flex shrink-0 flex-wrap items-center gap-1.5">
        <button
          type="button"
          className={`${PILL_CLASS} ${coverAudioUrl ? PILL_ACTIVE_CLASS : ""}`}
          disabled={savingAudio || !canUploadAudio}
          title={
            canUploadAudio
              ? t("node.audioGen.suno.uploadVoiceHint")
              : t("node.audioGen.suno.uploadVoiceNeedsMode")
          }
          onClick={() => void chooseLocalAudio()}
        >
          {savingAudio ? <LoaderCircle className="h-3.5 w-3.5 animate-spin" /> : <Upload className="h-3.5 w-3.5" />}
          {t("node.audioGen.suno.uploadVoice")}
        </button>

        <PillSelect
          label={t("node.audioGen.suno.modeLabel")}
          value={isToolOperation ? effectiveOperation : effectiveIntent}
          options={modeOptions}
          onChange={(next) =>
            isToolOperation && next === effectiveOperation
              ? undefined
              : selectIntent(next as StudioIntent)
          }
          placement="down"
          panelClassName="min-w-[248px] max-h-80"
          disabled={modeOptions.length <= 1}
        />

        <span
          className="ml-auto flex items-center gap-1 whitespace-nowrap text-[10px] text-text-muted"
          title={t("node.audioGen.suno.asyncHint")}
        >
          <span className="tabular-nums">
            {t("node.audioGen.suno.expectedCost", { price: SUNO_MUSIC_UNIT_PRICE.toFixed(3) })}
          </span>
          <Info className="h-3 w-3" aria-hidden="true" />
        </span>
        {models.length > 1 && (
          <PillSelect
            label={t("node.audioGen.model")}
            value={readString(data.model)}
            onChange={(next) => onChange({ model: next, audioKind: "music" })}
            options={models.map((model) => ({ value: model.id, label: model.displayName }))}
            placement="down"
            align="right"
          />
        )}
      </div>
      <p className="shrink-0 text-[10px] leading-4 text-text-muted/90">{t(SUNO_OPERATION_HINT_KEYS[effectiveOperation])}</p>

      {/* ---- 时间参数 ----
          续写要「从第几秒接」，截一段扩写要「起止区间」。两者都只在对应模式下出现，
          不占其它模式的地方。 */}
      {(effectiveOperation === "extend" ||
        effectiveOperation === "upload_extend" ||
        effectiveOperation === "sample" ||
        effectiveOperation === "replace_section") && (
        <div className="flex shrink-0 flex-wrap items-center gap-1.5">
          {effectiveOperation === "sample" || effectiveOperation === "replace_section" ? (
            <>
              <label className="flex items-center gap-1 text-[10px] text-text-muted">
                {t("node.audioGen.suno.sampleStart")}
                <input
                  className="nodrag h-7 w-16 rounded border border-border-dark bg-bg-dark px-1.5 text-[11px] text-text-dark outline-none placeholder:text-text-muted/70"
                  value={startS}
                  inputMode="decimal"
                  placeholder="0"
                  onChange={(event) => onChange({ sunoStartS: event.target.value })}
                />
              </label>
              <label className="flex items-center gap-1 text-[10px] text-text-muted">
                {t("node.audioGen.suno.sampleEnd")}
                <input
                  className="nodrag h-7 w-16 rounded border border-border-dark bg-bg-dark px-1.5 text-[11px] text-text-dark outline-none placeholder:text-text-muted/70"
                  value={endS}
                  inputMode="decimal"
                  placeholder="30"
                  onChange={(event) => onChange({ sunoEndS: event.target.value })}
                />
              </label>
              <span className="text-[10px] text-text-muted/80">{t("node.audioGen.suno.sampleHint")}</span>
            </>
          ) : (
            <label className="flex items-center gap-1 text-[10px] text-text-muted">
              {t("node.audioGen.suno.continueAt")}
              <input
                className="nodrag h-7 w-20 rounded border border-border-dark bg-bg-dark px-1.5 text-[11px] text-text-dark outline-none placeholder:text-text-muted/70"
                value={continueAt}
                inputMode="decimal"
                placeholder={t("node.audioGen.suno.continueAtPlaceholder")}
                onChange={(event) => onChange({ sunoContinueAt: event.target.value })}
              />
            </label>
          )}
        </div>
      )}

      {/* ---- 重写某一段：替换后的新歌词 ---- */}
      {effectiveOperation === "replace_section" && (
        <div className="shrink-0">
          <span className="mb-1 block text-[11px] text-text-muted">{t("node.audioGen.suno.infillLyrics")}</span>
          <textarea
            className={`${TEXTAREA_BOXED} h-16`}
            value={readString(data.sunoInfillLyrics)}
            placeholder={t("node.audioGen.suno.infillLyricsPlaceholder")}
            onChange={(event) => onChange({ sunoInfillLyrics: event.target.value })}
            onMouseDown={(event) => event.stopPropagation()}
          />
        </div>
      )}

      {/* ---- 和另一首混搭：第二首 clip ---- */}
      {effectiveOperation === "mashup" && (
        <div className="shrink-0">
          <span className="mb-1 block text-[11px] text-text-muted">{t("node.audioGen.suno.secondClip")}</span>
          <input
            className="nodrag h-7 w-full rounded border border-border-dark bg-bg-dark/60 px-2 text-[11px] text-text-dark outline-none placeholder:text-text-muted/70 focus:border-white/25"
            value={readString(data.sunoSecondClipId)}
            placeholder={t("node.audioGen.suno.secondClipPlaceholder")}
            onChange={(event) => onChange({ sunoSecondClipId: event.target.value })}
          />
        </div>
      )}

      {/* ---- 已选源音频 ----
          上传动作在顶部的「上传音色」按钮上，这里只显示结果 + 从上游素材里挑一条。 */}
      {canUploadAudio && (
        <div className="flex shrink-0 flex-col gap-1">
          {coverAudioUrl ? (
            <div className="flex items-center gap-1.5 rounded-md border border-border-dark bg-bg-dark/60 px-2 py-1">
              <Music2 className="h-3 w-3 shrink-0 text-accent" />
              <span className="min-w-0 flex-1 truncate text-[10px] text-text-dark" title={coverAudioUrl}>
                {coverAudioLabel}
              </span>
              <button
                type="button"
                className="nodrag flex h-4 w-4 shrink-0 items-center justify-center rounded text-text-muted hover:bg-white/10 hover:text-text-dark"
                title={t("node.audioGen.suno.coverAudioClear")}
                aria-label={t("node.audioGen.suno.coverAudioClear")}
                onClick={() => onChange({ sunoCoverAudioUrl: "" })}
              >
                <X className="h-3 w-3" />
              </button>
            </div>
          ) : audioOptions.length > 0 ? (
            <PillSelect
              label={t("node.audioGen.suno.pickAudioFromUpstream")}
              value=""
              onChange={(next) => applyCoverAudio(next)}
              options={audioOptions.map((candidate) => ({ value: candidate.source, label: candidate.label }))}
              placement="down"
            />
          ) : (
            <p className="text-[10px] leading-4 text-text-muted/85">
              {t("node.audioGen.suno.uploadVoiceHint")}
            </p>
          )}
        </div>
      )}

      {/* 本地文件在这里落地：Tauri 走系统对话框，浏览器模式退回 input。 */}
      <input
        ref={fileInputRef}
        type="file"
        accept="audio/*"
        className="hidden"
        onChange={(event) => void onFileInputChange(event)}
      />

      {/* ---- 主体（可滚动）---- */}
      <div className="ui-scrollbar nodrag nowheel flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto pr-1.5">
        {/* 源 clip 不再在面板里选：上游音频节点连进来后，点素材右上角的音符角标
            即可把它设为当前模式的源（见节点顶部的素材条）。这里只留一句说明。 */}
        {needsClipSource && !coverAudioUrl && clipCandidates.length === 0 && (
          <p className="shrink-0 text-[10px] leading-4 text-text-muted/85">
            {t("node.audioGen.suno.clipSourceHint")}
          </p>
        )}

        {/* 歌词 */}
        <section className="flex min-h-[124px] flex-1 flex-col">
          <div className="mb-1 flex shrink-0 items-center gap-1">
            <span className="text-[11px] text-text-muted">{t("node.audioGen.suno.lyrics")}</span>
            <div className="ml-auto flex items-center gap-0.5">
              <button
                type="button"
                className="nodrag flex h-5 w-5 items-center justify-center rounded text-text-muted hover:bg-white/10 hover:text-text-dark disabled:opacity-35"
                disabled={!lyrics}
                title={t("node.audioGen.suno.lyricsClear")}
                aria-label={t("node.audioGen.suno.lyricsClear")}
                onClick={() => onChange({ lyrics: "" })}
              >
                <Eraser className="h-3 w-3" />
              </button>
              <button
                type="button"
                className="nodrag flex h-5 w-5 items-center justify-center rounded text-text-muted hover:bg-white/10 hover:text-text-dark"
                title={lyricsExpanded ? t("node.audioGen.suno.collapse") : t("node.audioGen.suno.expand")}
                aria-label={lyricsExpanded ? t("node.audioGen.suno.collapse") : t("node.audioGen.suno.expand")}
                onClick={() => setLyricsExpanded((current) => !current)}
              >
                {lyricsExpanded ? <Minimize2 className="h-3 w-3" /> : <Maximize2 className="h-3 w-3" />}
              </button>
            </div>
          </div>
          <textarea
            className={`${TEXTAREA_BOXED} ${lyricsExpanded ? "h-56" : "min-h-[96px] flex-1"}`}
            value={lyrics}
            placeholder={t("node.audioGen.suno.lyricsPlaceholder")}
            onChange={(event) => onChange({ lyrics: event.target.value })}
            onMouseDown={(event) => event.stopPropagation()}
          />
        </section>

        {/* 歌曲标题 */}
        <label className="flex shrink-0 flex-col">
          <span className="mb-1 block text-[11px] text-text-muted">{t("node.audioGen.suno.title")}</span>
          <input
            className="nodrag h-7 w-full rounded border border-border-dark bg-bg-dark/60 px-2 text-[11px] text-text-dark outline-none placeholder:text-text-muted/70 focus:border-white/25"
            value={title}
            placeholder={t("node.audioGen.suno.titlePlaceholder")}
            onChange={(event) => onChange({ sunoTitle: event.target.value })}
          />
        </label>

        {/* 风格描述 —— 风格标签库就挂在这块下面：点标签＝在描述这首歌。
            高度**不能**写死 min-h：标签库一展开（最多 40 行 chip）就会撑破这一块、
            盖到下面的「排除风格」上。让它按内容撑开、由滚动区兜底才对。 */}
        <section className="flex flex-1 flex-col">
          <span className="mb-1 block shrink-0 text-[11px] text-text-muted">
            {t("node.audioGen.suno.promptLabel")}
          </span>
          <div className="flex min-h-[88px] flex-1 flex-col rounded-md border border-border-dark bg-bg-dark/60 focus-within:border-white/25">
            <textarea
              className={`${TEXTAREA_BARE} min-h-[72px] flex-1`}
              value={description}
              placeholder={t("node.audioGen.suno.promptPlaceholder")}
              title={t("node.audioGen.suno.promptHint")}
              onChange={(event) => onDescriptionChange(event.target.value)}
              onBlur={onDescriptionCommit}
              onMouseDown={(event) => event.stopPropagation()}
            />
            <div className="shrink-0 border-t border-border-dark/70 p-1.5">
              <TagChips
                value={style}
                onChange={(next) => onChange({ sunoStyle: next })}
                emptyHint={t("node.audioGen.suno.styleTagsEmpty")}
              />
              <div className="mt-1">
                <SunoTagPicker
                  labelKey="node.audioGen.suno.styleTagsOpen"
                  panelLabelKey="node.audioGen.suno.styleTagsPanel"
                  groups={SUNO_STYLE_TAG_GROUPS}
                  value={style}
                  onChange={(next) => onChange({ sunoStyle: next })}
                />
              </div>
            </div>
          </div>
        </section>

        {/* 排除风格 —— 同一套逻辑：只有标签库与已选 chips, 不再单独开输入框。 */}
        <section className="shrink-0">
          <span className="mb-1 block text-[11px] text-text-muted">{t("node.audioGen.suno.negativeTags")}</span>
          <div className="rounded-md border border-border-dark bg-bg-dark/60 p-1.5">
            <TagChips
              value={negativeTags}
              onChange={(next) => onChange({ sunoNegativeTags: next })}
              emptyHint={t("node.audioGen.suno.negativeTagsEmpty")}
            />
            <div className="mt-1">
              <SunoTagPicker
                labelKey="node.audioGen.suno.negativeTagsOpen"
                panelLabelKey="node.audioGen.suno.negativeTagsPanel"
                groups={SUNO_NEGATIVE_TAG_GROUPS}
                value={negativeTags}
                onChange={(next) => onChange({ sunoNegativeTags: next })}
                tone="negative"
              />
            </div>
          </div>
        </section>
      </div>

      {/* ---- 参数栏 ---- */}
      <div className="flex shrink-0 flex-wrap items-center gap-1.5 border-t border-border-dark/70 pt-2">
        <button
          type="button"
          className={`${PILL_CLASS} ${stablePriority ? PILL_ACTIVE_CLASS : ""}`}
          title={t("node.audioGen.suno.stablePriorityHint")}
          onClick={toggleStablePriority}
        >
          <ShieldCheck className="h-3.5 w-3.5" />
          {t("node.audioGen.suno.stablePriority")}
        </button>

        {/* 歌手音色：persona_id 来自 operation=persona 的结果，只有 song + 有歌词才生效。 */}
        <div ref={personaRef} className="relative">
          <button
            type="button"
            className={`${PILL_CLASS} ${personaId ? PILL_ACTIVE_CLASS : ""}`}
            title={t("node.audioGen.suno.personaHint")}
            onClick={() => setPersonaOpen((current) => !current)}
          >
            <Music2 className="h-3.5 w-3.5" />
            <span className="max-w-[110px] truncate">{personaLabel}</span>
          </button>
          {personaOpen && (
            <div className="nodrag nowheel absolute bottom-[calc(100%+6px)] left-0 z-40 w-72 rounded-lg border border-[rgba(255,255,255,0.16)] bg-surface-dark p-2 shadow-xl">
              <div className="mb-1 flex items-center justify-between">
                <span className="text-[10px] text-text-muted">{t("node.audioGen.suno.persona")}</span>
                {personaId && (
                  <button
                    type="button"
                    className="nodrag flex h-5 items-center gap-1 rounded border border-border-dark px-1 text-[10px] text-text-muted hover:text-text-dark"
                    onClick={() => onChange({ sunoPersonaId: "" })}
                  >
                    <X className="h-2.5 w-2.5" />
                    {t("node.audioGen.suno.personaClear")}
                  </button>
                )}
              </div>

              {personas.length > 0 && (
                <div className="ui-scrollbar nowheel mb-1 max-h-28 overflow-y-auto rounded border border-border-dark/70">
                  {personas.map((persona) => (
                    <div
                      key={persona.id}
                      className={`flex items-center gap-1 px-1.5 py-1 text-[11px] ${
                        persona.id === personaId ? "bg-accent/15 text-accent" : "text-text-dark hover:bg-white/5"
                      }`}
                    >
                      <button
                        type="button"
                        className="nodrag min-w-0 flex-1 truncate text-left"
                        title={persona.id}
                        onClick={() => onChange({ sunoPersonaId: persona.id })}
                      >
                        {persona.name}
                      </button>
                      <button
                        type="button"
                        className="nodrag flex h-4 w-4 shrink-0 items-center justify-center rounded text-text-muted hover:bg-white/10 hover:text-red-300"
                        title={t("node.audioGen.suno.personaDelete")}
                        aria-label={t("node.audioGen.suno.personaDelete")}
                        onClick={() => onRemovePersona(persona.id)}
                      >
                        <X className="h-2.5 w-2.5" />
                      </button>
                    </div>
                  ))}
                </div>
              )}

              <input
                className="nodrag h-7 w-full rounded border border-border-dark bg-bg-dark px-2 text-[11px] text-text-dark outline-none placeholder:text-text-muted/70"
                value={personaId}
                placeholder={t("node.audioGen.suno.personaPlaceholder")}
                onChange={(event) => onChange({ sunoPersonaId: event.target.value })}
                onMouseDown={(event) => event.stopPropagation()}
              />

              <div className="mt-2 border-t border-border-dark pt-2">
                <div className="mb-1 text-[10px] text-text-muted">{t("node.audioGen.suno.personaCreate")}</div>
                <div className="mb-1">
                  <PillSelect
                    value={personaSourceClipId}
                    onChange={(next) => setPersonaClipDraft(next)}
                    options={[
                      { value: "", label: t("node.audioGen.suno.personaSourcePlaceholder") },
                      ...clipCandidates.map((candidate) => ({ value: candidate.clipId, label: candidate.label })),
                      ...(personaSourceClipId && !clipCandidates.some((item) => item.clipId === personaSourceClipId)
                        ? [{ value: personaSourceClipId, label: personaSourceClipId }]
                        : []),
                    ]}
                    placement="up"
                  />
                </div>
                <div className="flex items-center gap-1">
                  <input
                    className="nodrag h-7 min-w-0 flex-1 rounded border border-border-dark bg-bg-dark px-2 text-[11px] text-text-dark outline-none placeholder:text-text-muted/70"
                    value={personaDraftName}
                    maxLength={SUNO_PERSONA_NAME_MAX}
                    placeholder={t("node.audioGen.suno.personaNamePlaceholder")}
                    onChange={(event) => setPersonaDraftName(event.target.value)}
                    onMouseDown={(event) => event.stopPropagation()}
                  />
                  <button
                    type="button"
                    className="nodrag flex h-7 shrink-0 items-center gap-1 rounded bg-accent px-2 text-[10px] font-medium text-white disabled:opacity-45"
                    disabled={activeAction === "persona" || !personaDraftName.trim() || !personaSourceClipId}
                    title={t("node.audioGen.suno.personaSaveHint")}
                    onClick={() => onSavePersona({ name: personaDraftName, clipId: personaSourceClipId })}
                  >
                    {activeAction === "persona" ? (
                      <LoaderCircle className="h-3 w-3 animate-spin" />
                    ) : (
                      <Sparkles className="h-3 w-3" />
                    )}
                    {t("node.audioGen.suno.personaSave")}
                  </button>
                </div>
                <p className="mt-1 text-[10px] leading-4 text-text-muted/90">
                  {t("node.audioGen.suno.personaHint")}
                </p>
              </div>
            </div>
          )}
        </div>

        {renderParam(
          "node.audioGen.suno.version",
          version,
          SUNO_VERSIONS.map((item) => ({ value: item, label: t(SUNO_VERSION_LABEL_KEYS[item]) })),
          (next) => onChange({ sunoVersion: next, sunoStablePriority: next === SUNO_STABLE_VERSION }),
        )}
        {renderParam(
          "node.audioGen.suno.sampleRate",
          sampleRate,
          SUNO_SAMPLE_RATES.map((item) => ({ value: item, label: t(SUNO_SAMPLE_RATE_LABEL_KEYS[item]) })),
          (next) => onChange({ sunoSampleRate: next }),
        )}
        {renderParam(
          "node.audioGen.suno.bitrate",
          bitrate,
          SUNO_BITRATES.map((item) => ({ value: item, label: `${Math.round(Number(item) / 1000)} kbps` })),
          (next) => onChange({ sunoBitrate: next }),
        )}
        {renderParam(
          "node.audioGen.suno.mode",
          mode,
          SUNO_MODES.map((item) => ({ value: item, label: t(SUNO_MODE_LABEL_KEYS[item]) })),
          (next) => onChange({ sunoMode: next }),
        )}
        {renderParam(
          "node.audioGen.suno.duration",
          durationValue,
          [
            { value: "", label: t("node.audioGen.suno.durationAuto") },
            ...SUNO_DURATION_PRESETS.map((seconds) => ({ value: String(seconds), label: `${seconds}s` })),
          ],
          (next) => onChange({ sunoDurationSeconds: next === "" ? null : Number(next) }),
          {
            disabled: effectiveOperation !== "generate",
            title:
              effectiveOperation !== "generate"
                ? t("node.audioGen.suno.durationGenerateOnly")
                : t("node.audioGen.suno.durationHint", { min: SUNO_DURATION_MIN, max: SUNO_DURATION_MAX }),
          },
        )}
        {renderParam(
          "node.audioGen.suno.vocalGender",
          vocalGender,
          SUNO_VOCAL_GENDERS.map((item) => ({ value: item, label: t(SUNO_VOCAL_GENDER_LABEL_KEYS[item]) })),
          (next) => onChange({ sunoVocalGender: next }),
          {
            disabled: mode !== "song",
            title: mode !== "song" ? t("node.audioGen.suno.vocalGenderSongOnly") : undefined,
          },
        )}

        <div className="ml-auto flex items-center gap-1.5">
          <button
            type="button"
            className={`${PILL_CLASS} disabled:opacity-45`}
            disabled={!canWriteLyrics}
            title={t("node.audioGen.suno.writeLyricsHint")}
            onClick={onWriteLyrics}
          >
            {activeAction === "lyrics" ? (
              <LoaderCircle className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <Wand2 className="h-3.5 w-3.5" />
            )}
            {t("node.audioGen.suno.writeLyrics")}
          </button>
          <button
            type="button"
            className="nodrag flex h-7 items-center gap-1.5 rounded-full bg-accent px-3 text-[11px] font-medium text-white transition-opacity disabled:cursor-not-allowed disabled:opacity-45"
            disabled={!canGenerate}
            title={invalid ? t(SUNO_VALIDATION_MESSAGE_KEYS[invalid] ?? invalid) : undefined}
            onClick={onGenerate}
          >
            {activeAction === "generate" ? (
              <LoaderCircle className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <Sparkles className="h-3.5 w-3.5" />
            )}
            {t("node.audioGen.suno.generate")}
          </button>
        </div>
      </div>

      {/* 提示行：参数问题优先于操作说明，避免两行灰字抢位置。 */}
      {durationInvalid && effectiveOperation === "generate" && (
        <p className="shrink-0 text-[10px] leading-4 text-amber-400/90">
          {t("node.audioGen.suno.durationOutOfRange")}
        </p>
      )}
      {invalid && !durationInvalid && (
        <p className="shrink-0 text-[10px] leading-4 text-text-muted">
          {t(SUNO_VALIDATION_MESSAGE_KEYS[invalid] ?? invalid)}
        </p>
      )}
      {spec.output === "video" && (
        <p className="shrink-0 text-[10px] leading-4 text-text-muted">{t("node.audioGen.suno.videoOutputHint")}</p>
      )}

      {message && (
        <div
          className={`flex shrink-0 items-start gap-1 rounded border px-1.5 py-1 text-[10px] leading-4 ${
            message.tone === "error"
              ? "border-red-500/30 bg-red-500/10 text-red-300"
              : "border-emerald-500/30 bg-emerald-500/10 text-emerald-300"
          }`}
        >
          <span className="min-w-0 break-words">{message.text}</span>
        </div>
      )}
    </div>
  );
}
