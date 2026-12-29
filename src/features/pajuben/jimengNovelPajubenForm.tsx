// ---------------------------------------------------------------------------
// 即梦扒剧本的共用表单：工作台「即梦扒剧本」选项卡与画布「扒视频」弹窗共用。
//
// 这里只负责选择「怎么看视频 + 怎么让 DreamScript 写剧本」，视频选择和
// 运行/结果展示由各自容器处理。
// ---------------------------------------------------------------------------

import { useCallback, useMemo, useState } from "react";
import { AudioLines, Film, ScanSearch, Sparkles } from "lucide-react";

import type {
  JimengNovelScriptLocalization,
  JimengNovelVideoAnalysisMode,
} from "@/commands/jimengNovelPajuben";
import { getJimengNovelCatalog, useJimengNovelCatalogRevision } from "@/features/canvas/models/jimengNovelCatalog";
import { useJimengNovelPajubenStore, type JimengNovelPajubenOptions } from "@/stores/jimengNovelPajubenStore";

export const JIMENG_FIELD_CLASS =
  "w-full rounded-lg border border-border-dark bg-bg-dark px-3 text-sm text-text-dark outline-none transition-colors placeholder:text-text-muted focus:border-accent";

export const JIMENG_LABEL_CLASS = "text-xs font-medium text-text-muted";

export interface JimengNovelFormState extends JimengNovelPajubenOptions {
  idea: string;
  refContent: string;
  characters: string;
  storyEngine: string;
  currentEpisodeSummary: string;
  plotPositioning: string;
  worldSetting: string;
  historySummary: string;
  previousScript: string;
  futureSummary: string;
  requirement: string;
  stageContent: string;
  stageEpisodeRange: string;
  stageSequence: string;
}

const TEXT_DEFAULTS = {
  idea: "",
  refContent: "",
  characters: "",
  storyEngine: "",
  currentEpisodeSummary: "",
  plotPositioning: "",
  worldSetting: "",
  historySummary: "",
  previousScript: "",
  futureSummary: "",
  requirement: "",
  stageContent: "",
  stageEpisodeRange: "",
  stageSequence: "",
};

const PERSISTED_KEYS = new Set<keyof JimengNovelPajubenOptions>([
  "videoAnalysis",
  "extractDialogue",
  "outputType",
  "episodeCount",
  "episodeNumber",
  "modelKey",
  "scriptLocalization",
]);

export function useJimengNovelPajubenFormState() {
  const videoAnalysis = useJimengNovelPajubenStore((state) => state.videoAnalysis);
  const extractDialogue = useJimengNovelPajubenStore((state) => state.extractDialogue);
  const outputType = useJimengNovelPajubenStore((state) => state.outputType);
  const episodeCount = useJimengNovelPajubenStore((state) => state.episodeCount);
  const episodeNumber = useJimengNovelPajubenStore((state) => state.episodeNumber);
  const modelKey = useJimengNovelPajubenStore((state) => state.modelKey);
  const scriptLocalization = useJimengNovelPajubenStore((state) => state.scriptLocalization);
  const setOptions = useJimengNovelPajubenStore((state) => state.setOptions);
  const [textState, setTextState] = useState(TEXT_DEFAULTS);

  const form = useMemo<JimengNovelFormState>(
    () => ({
      ...textState,
      videoAnalysis,
      extractDialogue,
      outputType,
      episodeCount,
      episodeNumber,
      modelKey,
      scriptLocalization,
    }),
    [
      episodeCount,
      episodeNumber,
      extractDialogue,
      modelKey,
      outputType,
      scriptLocalization,
      textState,
      videoAnalysis,
    ],
  );

  const update = useCallback(
    (patch: Partial<JimengNovelFormState>) => {
      const optionPatch: Partial<JimengNovelPajubenOptions> = {};
      const textPatch: Partial<typeof TEXT_DEFAULTS> = {};
      for (const [key, value] of Object.entries(patch)) {
        if (PERSISTED_KEYS.has(key as keyof JimengNovelPajubenOptions)) {
          (optionPatch as Record<string, unknown>)[key] = value;
        } else {
          (textPatch as Record<string, unknown>)[key] = value;
        }
      }
      if (Object.keys(optionPatch).length > 0) setOptions(optionPatch);
      if (Object.keys(textPatch).length > 0) setTextState((previous) => ({ ...previous, ...textPatch }));
    },
    [setOptions],
  );

  return { form, update };
}

interface JimengNovelPajubenFieldsProps {
  form: JimengNovelFormState;
  update: (patch: Partial<JimengNovelFormState>) => void;
  variant?: "studio" | "quick";
  disabled?: boolean;
}

export function JimengNovelPajubenFields({
  form,
  update,
  variant = "studio",
  disabled = false,
}: JimengNovelPajubenFieldsProps) {
  useJimengNovelCatalogRevision();
  const catalog = getJimengNovelCatalog();
  const textModels = catalog?.text ?? [];
  const compact = variant === "quick";
  const inputClass = `${JIMENG_FIELD_CLASS} ${compact ? "h-8 text-xs" : "h-9"}`;

  const modelOptions = useMemo(() => {
    const options = textModels.map((model) => ({
      value: model.modelId,
      label: model.name && model.name !== model.modelId ? `${model.name}（${model.modelId}）` : model.modelId,
    }));
    if (form.modelKey && !options.some((option) => option.value === form.modelKey)) {
      options.unshift({ value: form.modelKey, label: form.modelKey });
    }
    return options;
  }, [form.modelKey, textModels]);

  const analysisModes: Array<{
    value: JimengNovelVideoAnalysisMode;
    title: string;
    desc: string;
    icon: typeof Film;
  }> = [
    {
      value: "analyze",
      title: "画面解析",
      desc: "解析画面、镜头与内容，输出完整分析文本",
      icon: ScanSearch,
    },
    {
      value: "breakdown",
      title: "全片拆解",
      desc: "拆成概览、片段、参考图与音频，最长 900 秒",
      icon: Film,
    },
  ];

  return (
    <div className={compact ? "space-y-3" : "space-y-4"}>
      <section>
        <div className="mb-2 flex items-center gap-1.5 text-xs font-medium text-text-muted">
          <Film className="h-3.5 w-3.5" />
          看视频
        </div>
        <div className="grid grid-cols-2 gap-2">
          {analysisModes.map((mode) => {
            const Icon = mode.icon;
            const active = form.videoAnalysis === mode.value;
            return (
              <button
                key={mode.value}
                type="button"
                disabled={disabled}
                onClick={() => update({ videoAnalysis: mode.value })}
                className={`rounded-lg border px-3 py-2 text-left transition-colors disabled:cursor-not-allowed disabled:opacity-60 ${
                  active
                    ? "border-accent bg-accent/10 text-text-dark"
                    : "border-border-dark bg-bg-dark text-text-muted hover:border-accent/50 hover:text-text-dark"
                }`}
              >
                <span className="flex items-center gap-1.5 text-xs font-medium">
                  <Icon className={`h-3.5 w-3.5 ${active ? "text-accent" : ""}`} />
                  {mode.title}
                </span>
                <span className="mt-1 block text-[11px] leading-relaxed text-text-muted">{mode.desc}</span>
              </button>
            );
          })}
        </div>

        <label
          className={`mt-2 flex items-start gap-2 rounded-lg border px-3 py-2 text-xs transition-colors ${
            form.extractDialogue
              ? "border-accent/40 bg-accent/5 text-text-dark"
              : "border-border-dark bg-bg-dark text-text-muted"
          } ${disabled ? "cursor-not-allowed opacity-60" : "cursor-pointer"}`}
        >
          <input
            type="checkbox"
            className="mt-0.5 h-3.5 w-3.5 accent-accent"
            checked={form.extractDialogue}
            disabled={disabled}
            onChange={(event) => update({ extractDialogue: event.target.checked })}
          />
          <span className="min-w-0 flex-1">
            <span className="flex items-center gap-1.5 font-medium">
              <AudioLines className="h-3.5 w-3.5" />
              提取台词
              <span className="font-normal text-text-muted">transcribe</span>
            </span>
            <span className="mt-0.5 block text-[11px] leading-relaxed text-text-muted">
              识别视频原台词，剧本对白才能与原视频一致；关闭后 DreamScript 只会按画面分析自编对白，可能与原视频台词不同。
            </span>
          </span>
        </label>
      </section>

      <section className="border-t border-border-dark pt-3">
        <div className="mb-2 flex items-center gap-1.5 text-xs font-medium text-text-muted">
          <Sparkles className="h-3.5 w-3.5" />
          DreamScript 剧本
        </div>

        <div className="grid grid-cols-1 gap-2 sm:grid-cols-[minmax(0,1fr)_150px]">
          <div className="min-w-0">
            <span className={JIMENG_LABEL_CLASS}>剧本模型</span>
            <select
              className={`${inputClass} mt-1`}
              value={form.modelKey}
              disabled={disabled}
              onChange={(event) => update({ modelKey: event.target.value })}
            >
              <option value="">默认剧本模型（script_bird）</option>
              {modelOptions.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </select>
          </div>
          <div>
            <span className={JIMENG_LABEL_CLASS}>语言版本</span>
            <select
              className={`${inputClass} mt-1`}
              value={form.scriptLocalization}
              disabled={disabled}
              onChange={(event) =>
                update({ scriptLocalization: event.target.value as JimengNovelScriptLocalization })
              }
            >
              <option value="cn">中文</option>
              <option value="i18n">海外 / i18n</option>
            </select>
          </div>
        </div>
        <p className="mt-1 text-[11px] leading-relaxed text-text-muted">
          {textModels.length > 0
            ? "模型目录来自即梦短剧 CLI，可在「设置 → 密钥 → 即梦短剧 CLI」刷新。"
            : "尚未同步到 DreamScript 模型目录：保持默认将使用 script_bird，登录后可在设置页刷新模型列表。"}
        </p>

        </section>
    </div>
  );
}