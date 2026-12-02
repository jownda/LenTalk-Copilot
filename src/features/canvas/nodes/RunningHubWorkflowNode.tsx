import { memo, useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent } from "react";
import { Handle, Position, type NodeProps, useUpdateNodeInternals } from "@xyflow/react";
import {
  ArrowLeft,
  Image as ImageIcon,
  LoaderCircle,
  Music2,
  Play,
  Plus,
  Search,
  Upload,
  User,
  Video,
  X,
} from "lucide-react";
import { isTauri } from "@tauri-apps/api/core";
import { open as openNativeFile } from "@tauri-apps/plugin-dialog";
import { useTranslation } from "react-i18next";

import { CANVAS_NODE_TYPES, type RunningHubWorkflowNodeData } from "@/features/canvas/domain/canvasNodes";
import { resolveNodeDisplayName } from "@/features/canvas/domain/nodeDisplay";
import { canvasAiGateway } from "@/features/canvas/application/canvasServices";
import { persistNodeMediaFile } from "@/features/canvas/application/nodeMediaUpload";
import { persistLibraryAssetFile } from "@/commands/assetLibrary";
import { NodeHeader, NODE_HEADER_FLOATING_POSITION_CLASS } from "@/features/canvas/ui/NodeHeader";
import { NodeResizeHandle } from "@/features/canvas/ui/NodeResizeHandle";
import { CanvasRefThumb } from "@/features/canvas/ui/CanvasRefThumb";
import { showErrorDialog } from "@/features/canvas/application/errorDialog";
import { useCanvasStore } from "@/stores/canvasStore";
import { useSettingsStore } from "@/stores/settingsStore";
import { isRunningHubBaseUrl } from "@/commands/runningHubProtocol";
import {
  findRunningHubApp,
  RUNNINGHUB_APPS,
  type RunningHubApp,
  type RunningHubAppInput,
  type RunningHubAppInputKind,
} from "@/features/canvas/apps/runningHubApps";

type RunningHubWorkflowNodeProps = NodeProps & {
  id: string;
  data: RunningHubWorkflowNodeData;
  selected?: boolean;
  width?: number;
  height?: number;
};

/** 分类筛选项 —— 顺序固定，和截图里的标签条一致。 */
const APP_CATEGORIES: Array<RunningHubApp["category"] | "全部"> = ["全部", "视频", "图像", "音频", "数字人"];

/** 素材类输入的文件选择器扩展名。 */
const MEDIA_EXTENSIONS: Record<"image" | "video" | "audio", string[]> = {
  image: ["png", "jpg", "jpeg", "webp", "bmp"],
  video: ["mp4", "mov", "webm", "mkv", "avi"],
  audio: ["mp3", "wav", "m4a", "aac", "flac", "ogg"],
};

const CATEGORY_ICON: Record<RunningHubApp["category"], typeof Video> = {
  视频: Video,
  图像: ImageIcon,
  音频: Music2,
  数字人: User,
};

/** 素材输入对应的图标（表单里的空槽用它提示「这里放什么」）。 */
const MEDIA_ICON: Record<"image" | "video" | "audio", typeof Video> = {
  image: ImageIcon,
  video: Video,
  audio: Music2,
};

const isMediaKind = (kind: RunningHubAppInputKind): kind is "image" | "video" | "audio" =>
  kind === "image" || kind === "video" || kind === "audio";

/**
 * RunningHub「AI 应用」节点。
 *
 * 两个视图共用同一个节点：**图库**（默认，按分类排的应用卡片）与**应用详情**
 * （按该应用真实的输入节点渲染表单 + 底部运行栏）。`rhAppId` 是唯一的开关 ——
 * 空 = 图库，有值 = 那个应用的详情。
 *
 * 为什么不做成「选应用」的下拉：应用有几十个，且每个都值得看一眼封面和一句话说明。
 * 网格比下拉更能让人「逛」，这也是平台自己详情页的组织方式。
 *
 * 提交走 `run/ai-app/{webappId}`，不是工作流网关 —— 用户不需要理解 ComfyUI。
 */
export const RunningHubWorkflowNode = memo(({ id, data, selected, width, height }: RunningHubWorkflowNodeProps) => {
  const { t } = useTranslation();
  const updateNodeInternals = useUpdateNodeInternals();
  const updateNodeData = useCanvasStore((state) => state.updateNodeData);
  const addNode = useCanvasStore((state) => state.addNode);
  const addEdge = useCanvasStore((state) => state.addEdge);
  const findNodePosition = useCanvasStore((state) => state.findNodePosition);
  const apiKeys = useSettingsStore((state) => state.apiKeys);
  const customApis = useSettingsStore((state) => state.customApis);

  const fileInputRef = useRef<HTMLInputElement>(null);
  /** 浏览器模式下，点上传后先记住「这次要填哪个输入」，等 input 的 change 回来。 */
  const pendingInputRef = useRef<RunningHubAppInput | null>(null);

  const [isGenerating, setIsGenerating] = useState(Boolean(data.isGenerating));
  const [error, setError] = useState<string | null>(data.generationError ?? null);
  const [search, setSearch] = useState("");
  const [category, setCategory] = useState<(typeof APP_CATEGORIES)[number]>("全部");
  const [uploadingKey, setUploadingKey] = useState<string | null>(null);
  /** 浏览器模式下 input 的 accept：跟着「这次要填哪个槽」走，别把图片塞进视频槽。 */
  const [pendingAccept, setPendingAccept] = useState<string>("");

  const runningHubProviders = useMemo(
    () => customApis.filter((api) => isRunningHubBaseUrl(api.baseUrl)),
    [customApis],
  );
  const storedProviderId = typeof data.providerId === "string" ? data.providerId : "";
  const providerId = runningHubProviders.some((api) => api.id === storedProviderId)
    ? storedProviderId
    : (runningHubProviders[0]?.id ?? "");
  const providerBaseUrl = runningHubProviders.find((api) => api.id === providerId)?.baseUrl ?? "";

  const appId = typeof data.rhAppId === "string" ? data.rhAppId : "";
  const app = useMemo(() => findRunningHubApp(appId), [appId]);
  /**
   * 哪个长文本吃剩余高度。
   *
   * 取**最后一个 textarea**，不是「最后一项」—— 声音克隆这类应用把语言选择排在
   * 台词下面，按最后一项算就轮不到台词，节点下半截会空出一大片。
   */
  const growFieldKey = useMemo(() => {
    if (!app) return "";
    for (let index = app.inputs.length - 1; index >= 0; index -= 1) {
      if (app.inputs[index].kind === "textarea") return app.inputs[index].key;
    }
    return "";
  }, [app]);

  /** 把相邻的 `half` 字段两两并成一行（开始/结束、像素/步数）。 */
  const inputRows = useMemo(() => {
    if (!app) return [] as RunningHubAppInput[][];
    const rows: RunningHubAppInput[][] = [];
    for (const input of app.inputs) {
      const last = rows[rows.length - 1];
      if (input.half && last?.length === 1 && last[0].half) last.push(input);
      else rows.push([input]);
    }
    return rows;
  }, [app]);
  const values = useMemo(() => data.rhAppInputs ?? {}, [data.rhAppInputs]);

  /** 输入值按 `${appId}.${key}` 存 —— 不同应用常有同名字段，平铺会互相覆盖。 */
  const valueOf = useCallback(
    (input: RunningHubAppInput): string => {
      const key = app ? `${app.id}.${input.key}` : input.key;
      const stored = values[key];
      if (typeof stored === "string") return stored;
      return input.defaultValue ?? "";
    },
    [app, values],
  );

  const setValue = useCallback(
    (input: RunningHubAppInput, next: string) => {
      if (!app) return;
      updateNodeData(id, {
        rhAppInputs: { ...values, [`${app.id}.${input.key}`]: next },
      });
    },
    [app, id, updateNodeData, values],
  );

  const openApp = useCallback(
    (next: RunningHubApp) => {
      setError(null);
      updateNodeData(id, { rhAppId: next.id });
    },
    [id, updateNodeData],
  );

  const backToGallery = useCallback(() => {
    setError(null);
    updateNodeData(id, { rhAppId: "" });
  }, [id, updateNodeData]);

  /**
   * 选素材。
   *
   * Tauri 下走系统对话框并把文件收进素材库（`persistLibraryAssetFile` 返回的路径
   * 才读得到）；浏览器模式退回 input —— 两条路最后都落到同一个「节点数据里的路径」。
   */
  const pickMedia = useCallback(
    async (input: RunningHubAppInput) => {
      const mediaKind = isMediaKind(input.kind) ? input.kind : "image";
      if (!isTauri()) {
        pendingInputRef.current = input;
        setPendingAccept(MEDIA_EXTENSIONS[mediaKind].map((ext) => `.${ext}`).join(","));
        fileInputRef.current?.click();
        return;
      }
      const selected = await openNativeFile({
        multiple: false,
        filters: [{ name: t(`node.aiApps.mediaKind.${mediaKind}`), extensions: MEDIA_EXTENSIONS[mediaKind] }],
      });
      if (!selected || Array.isArray(selected)) return;
      setUploadingKey(input.key);
      try {
        const extension = selected.split(".").pop()?.trim() || MEDIA_EXTENSIONS[mediaKind][0];
        setValue(input, await persistLibraryAssetFile(selected, extension));
        setError(null);
      } catch (uploadError) {
        const message = uploadError instanceof Error ? uploadError.message : String(uploadError);
        setError(message);
        void showErrorDialog(message, t("common.error"));
      } finally {
        setUploadingKey(null);
      }
    },
    [setValue, t],
  );

  const handleFileChange = useCallback(
    async (event: ChangeEvent<HTMLInputElement>) => {
      const file = event.target.files?.[0];
      const input = pendingInputRef.current;
      event.target.value = "";
      pendingInputRef.current = null;
      if (!file || !input) return;
      setUploadingKey(input.key);
      try {
        setValue(input, await persistNodeMediaFile(file));
        setError(null);
      } catch (uploadError) {
        const message = uploadError instanceof Error ? uploadError.message : String(uploadError);
        setError(message);
        void showErrorDialog(message, t("common.error"));
      } finally {
        setUploadingKey(null);
      }
    },
    [setValue, t],
  );

  /**
   * 运行当前应用。
   *
   * 步骤：校验必填 → 组装 nodeInfoList（素材带 mediaKind，由链路换成公网 URL）→
   * 建一个结果节点 → 等网关返回本地路径写进去。失败时结果节点上也留错误，
   * 这样即使关了节点详情，画布上也能看到哪个产物失败了。
   */
  const handleRun = useCallback(async () => {
    setError(null);
    if (!app) return;
    if (!providerId) return setError(t("node.aiApps.noProvider"));
    const providerKey = apiKeys[`custom:${providerId}`] ?? "";
    if (!providerKey.trim()) return setError(t("node.aiApps.needApiKey"));

    const nodeInfoList: Array<{
      nodeId: string;
      fieldName: string;
      fieldValue: string;
      mediaKind?: "image" | "video" | "audio";
    }> = [];
    for (const input of app.inputs) {
      const value = valueOf(input).trim();
      if (!value) {
        // 平台对缺参数的回复是一句通用错误，扣费却照扣 —— 在本地挡住更划算。
        return setError(t("node.aiApps.needParam", { label: input.label }));
      }
      nodeInfoList.push({
        nodeId: input.nodeId,
        fieldName: input.fieldName ?? (isMediaKind(input.kind) ? input.kind : "text"),
        fieldValue: value,
        ...(isMediaKind(input.kind) ? { mediaKind: input.kind } : {}),
      });
    }

    const modelId = `custom:${providerId}/runninghub-app`;
    const outputId = addNode(CANVAS_NODE_TYPES.audio, findNodePosition(id, 420, 320), {
      displayName: app.title,
      mediaType: app.output,
      sourcePath: null,
      aspectRatio: "16:9",
      isGenerating: true,
      generationStartedAt: Date.now(),
      generationProviderId: `custom:${providerId}`,
      generationModel: modelId,
      providerBaseUrl: providerBaseUrl || null,
    });
    addEdge(id, outputId);
    setIsGenerating(true);
    updateNodeData(id, { isGenerating: true, generationError: null });

    try {
      const outputUrl = await canvasAiGateway.runRunningHubApp({
        model: modelId,
        appId: app.id,
        nodeInfoList,
        outputKind: app.output,
        extraParams: { provider_base_url: providerBaseUrl },
      });
      updateNodeData(outputId, {
        sourcePath: outputUrl,
        isGenerating: false,
        generationResultProtected: true,
      });
      updateNodeData(id, { isGenerating: false, outputUrl });
    } catch (generationError) {
      const message = generationError instanceof Error ? generationError.message : String(generationError);
      setError(message);
      updateNodeData(outputId, { isGenerating: false, generationError: message, generationErrorDetails: message });
      updateNodeData(id, { isGenerating: false, generationError: message });
      void showErrorDialog(message, t("node.aiApps.runFailed"));
    } finally {
      setIsGenerating(false);
    }
  }, [
    addEdge,
    addNode,
    apiKeys,
    app,
    findNodePosition,
    id,
    providerBaseUrl,
    providerId,
    t,
    updateNodeData,
    valueOf,
  ]);

  useEffect(() => {
    updateNodeInternals(id);
  }, [app, id, updateNodeInternals]);

  /** 图库过滤：分类 + 关键词（标题/副标题/徽标都参与，中文直接 substring 就够）。 */
  const visibleApps = useMemo(() => {
    const keyword = search.trim().toLowerCase();
    return RUNNINGHUB_APPS.filter((item) => {
      if (category !== "全部" && item.category !== category) return false;
      if (!keyword) return true;
      const haystack = [item.title, item.subtitle, ...(item.badges ?? [])].join(" ").toLowerCase();
      return haystack.includes(keyword);
    });
  }, [category, search]);

  /**
   * 空槽位数。
   *
   * 应用是一个个往目录里加的，所以网格按**四列**排、先把整行补齐（最少两行）——
   * 空缺显示成虚线「待添加」，一眼能看出后面还有位置，而不是以为图库就这几个。
   * 一旦用户在搜索或按分类筛，就不补了：那时空位只是噪音。
   */
  const isFiltering = category !== "全部" || search.trim().length > 0;
  const paddedSlotCount = isFiltering || visibleApps.length === 0
    ? visibleApps.length
    : Math.max(Math.ceil(visibleApps.length / 4), 2) * 4 - visibleApps.length;

  const resolvedWidth = Math.max(480, Math.round(width ?? 780));
  const resolvedHeight = Math.max(420, Math.round(height ?? 760));
  const isGlobalGenerating = isGenerating || Boolean(data.isGenerating);

  return (
    <div
      className={`relative flex h-full flex-col gap-2 rounded-xl border bg-surface-dark p-3 text-text-dark shadow-lg ${
        selected ? "border-accent/70 ring-1 ring-accent/30" : "border-border-dark"
      }`}
      style={{ width: resolvedWidth, height: resolvedHeight }}
    >
      <NodeHeader
        className={NODE_HEADER_FLOATING_POSITION_CLASS}
        icon={<GridIcon />}
        titleText={resolveNodeDisplayName(CANVAS_NODE_TYPES.runningHubWorkflow, data)}
        editable
        onTitleChange={(displayName) => updateNodeData(id, { displayName })}
      />
      <Handle
        type="target"
        position={Position.Left}
        id="target"
        className="!h-3 !w-3 !border-2 !border-surface-dark !bg-accent"
      />
      <Handle
        type="source"
        position={Position.Right}
        id="source"
        className="!h-3 !w-3 !border-2 !border-surface-dark !bg-accent"
      />

      {app ? (
        /* ───────────────── 应用详情 ───────────────── */
        <>
          <div className="mt-7 flex shrink-0 items-start gap-2">
            <button
              type="button"
              className="nodrag mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded border border-border-dark text-text-muted transition-colors hover:border-accent/60 hover:text-text-dark"
              title={t("node.aiApps.back")}
              aria-label={t("node.aiApps.back")}
              onClick={(event) => {
                event.stopPropagation();
                backToGallery();
              }}
              onMouseDown={(event) => event.stopPropagation()}
            >
              <ArrowLeft className="h-3.5 w-3.5" />
            </button>
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-1.5">
                <span className="truncate text-sm font-medium text-text-dark">{app.title}</span>
                <span className="shrink-0 rounded bg-white/8 px-1.5 py-0.5 text-[9px] text-text-muted">
                  {app.category}
                </span>
              </div>
              <p className="mt-0.5 line-clamp-2 text-[10px] leading-4 text-text-muted/90">{app.subtitle}</p>
            </div>
          </div>

          <div className="ui-scrollbar flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto pr-1">
            {inputRows.map((row) => {
              const grows = row.length === 1 && row[0].key === growFieldKey;
              return (
                <div
                  key={row.map((input) => input.key).join("+")}
                  className={grows ? "flex min-h-0 flex-1 gap-2" : "flex shrink-0 gap-2"}
                >
                  {row.map((input) => (
                    <div key={input.key} className="flex min-w-0 flex-1 flex-col">
                      <AppInputField
                        input={input}
                        // 长文本吃满剩余高度：应用字段少的时候，下面留一大片空白既难看也没用，
                        // 把这块给「台词 / 描述词」写东西正合适。
                        grow={grows}
                        value={valueOf(input)}
                        disabled={isGlobalGenerating}
                        uploading={uploadingKey === input.key}
                        onChange={(next) => setValue(input, next)}
                        onPickMedia={() => void pickMedia(input)}
                        onClear={() => setValue(input, "")}
                      />
                    </div>
                  ))}
                </div>
              );
            })}
          </div>

          {error ? (
            <div className="max-h-16 shrink-0 overflow-auto rounded bg-red-500/10 px-2 py-1 text-[10px] leading-4 text-red-300">
              {error}
            </div>
          ) : null}

          <div className="flex shrink-0 items-center gap-2 border-t border-border-dark pt-2">
            <span className="min-w-0 flex-1 text-[10px] leading-4 text-text-muted/80">
              {t("node.aiApps.billingHint")}
            </span>
            <button
              type="button"
              className="nodrag flex h-8 shrink-0 items-center gap-1.5 rounded-md bg-accent px-4 text-xs font-medium text-white disabled:cursor-not-allowed disabled:opacity-50"
              disabled={isGlobalGenerating}
              onClick={(event) => {
                event.stopPropagation();
                void handleRun();
              }}
              onMouseDown={(event) => event.stopPropagation()}
            >
              {isGlobalGenerating ? (
                <LoaderCircle className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Play className="h-3.5 w-3.5" />
              )}
              {isGlobalGenerating ? t("node.aiApps.running") : t("node.aiApps.run")}
            </button>
          </div>
        </>
      ) : (
        /* ───────────────── 图库 ───────────────── */
        <>
          <div className="mt-7 flex shrink-0 items-center gap-1.5">
            <div className="relative min-w-0 flex-1">
              <Search className="pointer-events-none absolute left-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-text-muted" />
              <input
                className="nodrag h-8 w-full rounded-md border border-border-dark bg-bg-dark/60 pl-7 pr-2 text-[11px] text-text-dark outline-none placeholder:text-text-muted/70 focus:border-accent/60"
                value={search}
                placeholder={t("node.aiApps.searchPlaceholder")}
                onChange={(event) => setSearch(event.target.value)}
                onMouseDown={(event) => event.stopPropagation()}
              />
            </div>
            <span className="shrink-0 text-[10px] tabular-nums text-text-muted/70">
              {t("node.aiApps.appCount", { count: RUNNINGHUB_APPS.length })}
            </span>
          </div>

          <div className="flex shrink-0 flex-wrap gap-1">
            {APP_CATEGORIES.map((item) => (
              <button
                key={item}
                type="button"
                className={`nodrag h-6 rounded-full border px-2.5 text-[10px] transition-colors ${
                  category === item
                    ? "border-accent/70 bg-accent/15 text-accent"
                    : "border-border-dark text-text-muted hover:border-white/25 hover:text-text-dark"
                }`}
                onClick={(event) => {
                  event.stopPropagation();
                  setCategory(item);
                }}
                onMouseDown={(event) => event.stopPropagation()}
              >
                {item === "全部" ? t("node.aiApps.categoryAll") : item}
              </button>
            ))}
          </div>

          <div className="ui-scrollbar min-h-0 flex-1 overflow-y-auto pr-1">
            {visibleApps.length === 0 ? (
              <div className="flex h-full items-center justify-center rounded-md border border-dashed border-border-dark text-[11px] text-text-muted">
                {t("node.aiApps.empty")}
              </div>
            ) : (
              <div className="grid grid-cols-4 gap-2">
                {visibleApps.map((item) => (
                  <AppCard key={item.id} app={item} onOpen={() => openApp(item)} />
                ))}
                {Array.from({ length: paddedSlotCount }).map((_, index) => (
                  <EmptyAppSlot key={`slot-${index}`} />
                ))}
              </div>
            )}
          </div>

          {!providerId ? (
            <div className="shrink-0 rounded bg-amber-500/10 px-2 py-1 text-[10px] leading-4 text-amber-300">
              {t("node.aiApps.noProvider")}
            </div>
          ) : null}
          {error ? (
            <div className="max-h-16 shrink-0 overflow-auto rounded bg-red-500/10 px-2 py-1 text-[10px] leading-4 text-red-300">
              {error}
            </div>
          ) : null}
        </>
      )}

      <input
        ref={fileInputRef}
        type="file"
        accept={pendingAccept || undefined}
        className="hidden"
        onChange={handleFileChange}
      />

      <NodeResizeHandle minWidth={480} minHeight={420} maxWidth={1200} maxHeight={1200} />
    </div>
  );
});

/** 节点头的图标：用网格而不是工作流 —— 这个节点现在是一排应用卡片。 */
function GridIcon() {
  return (
    <span className="grid h-4 w-4 grid-cols-2 gap-[2px]">
      <span className="rounded-[1px] bg-current opacity-80" />
      <span className="rounded-[1px] bg-current opacity-50" />
      <span className="rounded-[1px] bg-current opacity-50" />
      <span className="rounded-[1px] bg-current opacity-80" />
    </span>
  );
}

/**
 * 图库卡片。
 *
 * 封面用「分类渐变色 + 图标」而不是网络图片：平台没有公开的封面接口，
 * 硬引用一张可能 404 的图，比一张稳当的色块更难看。
 */
function AppCard({ app, onOpen }: { app: RunningHubApp; onOpen: () => void }) {
  const Icon = CATEGORY_ICON[app.category] ?? Video;
  const from = app.accent?.from ?? "#1f2937";
  const to = app.accent?.to ?? "#374151";
  return (
    <button
      type="button"
      className="nodrag group flex h-full flex-col overflow-hidden rounded-lg border border-border-dark bg-bg-dark/40 text-left transition-colors hover:border-accent/60"
      onClick={(event) => {
        event.stopPropagation();
        onOpen();
      }}
      onMouseDown={(event) => event.stopPropagation()}
      title={app.subtitle}
    >
      <div
        // 封面按 **3:4 竖版** 排（平台的应用海报就是这个比例）：
        // 用 16:9 会把海报上下切掉、把标题和对比画面裁没；拉伸又会让字变形。
        // 纯渐变占位也用同一比例，同一行卡片高度才齐。
        className="relative flex aspect-[3/4] w-full items-center justify-center"
        style={
          app.cover
            ? { backgroundImage: `url(${app.cover})`, backgroundSize: "cover", backgroundPosition: "center" }
            : { backgroundImage: `linear-gradient(135deg, ${from}, ${to})` }
        }
      >
        {app.cover ? null : <Icon className="h-7 w-7 text-white/85" />}
        <span className="absolute right-1 top-1 rounded bg-black/45 px-1 py-0.5 text-[9px] text-white/85">
          {app.category}
        </span>
      </div>
      <div className="flex flex-col gap-0.5 p-1.5">
        <span className="truncate text-[11px] font-medium text-text-dark group-hover:text-accent">{app.title}</span>
        <span className="line-clamp-2 text-[9px] leading-3.5 text-text-muted/85">{app.subtitle}</span>
      </div>
    </button>
  );
}

/**
 * 还没接入的应用留下的空位。
 *
 * 用和应用卡同样的 3:4 外框，所以整行高度是齐的；虚线 + 一行小字，低调到不会
 * 抢真卡的注意力，但足够说明「这里以后会有东西」。
 */
function EmptyAppSlot() {
  const { t } = useTranslation();
  return (
    <div
      aria-hidden="true"
      className="flex h-full min-h-[180px] select-none flex-col items-center justify-center gap-1 rounded-lg border border-dashed border-white/12 bg-white/[0.025] text-text-muted/50"
    >
      <Plus className="h-4 w-4" />
      <span className="text-[9px]">{t("node.aiApps.emptySlot")}</span>
    </div>
  );
}

/**
 * 一个应用输入项。
 *
 * 控件按 `kind` 分派，而不是让应用自己描述 UI —— 平台的应用参数本来就那几种
 * （素材 / 长文本 / 短文本 / 数字 / 枚举），映射表写一次，后续加应用不用再写组件。
 */
function AppInputField({
  input,
  value,
  disabled,
  uploading,
  grow = false,
  onChange,
  onPickMedia,
  onClear,
}: {
  input: RunningHubAppInput;
  value: string;
  disabled: boolean;
  uploading: boolean;
  /** 长文本是否吃掉剩余高度（见调用处的说明）。 */
  grow?: boolean;
  onChange: (next: string) => void;
  onPickMedia: () => void;
  onClear: () => void;
}) {
  const { t } = useTranslation();
  const requiredMark = input.required ? <span className="text-red-400">*</span> : null;

  if (isMediaKind(input.kind)) {
    const Icon = MEDIA_ICON[input.kind];
    const fileName = value.split(/[\\/]/).pop() ?? value;
    return (
      <div className="shrink-0">
        <div className="mb-1 flex items-center gap-1">
          <span className="text-[11px] text-text-dark">{input.label}</span>
          {requiredMark}
          <span className="ml-auto text-[9px] text-text-muted/60">
            {t(`node.aiApps.mediaKind.${input.kind}`)}
          </span>
        </div>
        {value ? (
          <div className="flex items-center gap-2 rounded-md border border-border-dark bg-bg-dark/60 p-1.5">
            {input.kind === "image" ? (
              <CanvasRefThumb source={value} className="h-10 w-16 shrink-0 rounded object-cover" />
            ) : (
              <span className="flex h-10 w-16 shrink-0 items-center justify-center rounded bg-white/5">
                <Icon className="h-4 w-4 text-accent" />
              </span>
            )}
            <span className="min-w-0 flex-1 truncate text-[10px] text-text-dark" title={value}>
              {fileName}
            </span>
            <button
              type="button"
              className="nodrag flex h-6 shrink-0 items-center gap-1 rounded border border-border-dark px-1.5 text-[10px] text-text-muted transition-colors hover:border-accent/60 hover:text-text-dark"
              onClick={(event) => {
                event.stopPropagation();
                onPickMedia();
              }}
              onMouseDown={(event) => event.stopPropagation()}
            >
              {uploading ? <LoaderCircle className="h-3 w-3 animate-spin" /> : <Upload className="h-3 w-3" />}
              {t("node.aiApps.replace")}
            </button>
            <button
              type="button"
              className="nodrag flex h-6 w-6 shrink-0 items-center justify-center rounded border border-border-dark text-text-muted transition-colors hover:border-red-400/60 hover:text-red-300"
              title={t("node.aiApps.clear")}
              aria-label={t("node.aiApps.clear")}
              onClick={(event) => {
                event.stopPropagation();
                onClear();
              }}
              onMouseDown={(event) => event.stopPropagation()}
            >
              <X className="h-3 w-3" />
            </button>
          </div>
        ) : (
          <button
            type="button"
            className="nodrag flex h-14 w-full flex-col items-center justify-center gap-0.5 rounded-md border border-dashed border-border-dark text-text-muted transition-colors hover:border-accent/60 hover:text-text-dark disabled:opacity-50"
            disabled={disabled || uploading}
            onClick={(event) => {
              event.stopPropagation();
              onPickMedia();
            }}
            onMouseDown={(event) => event.stopPropagation()}
          >
            {uploading ? <LoaderCircle className="h-4 w-4 animate-spin" /> : <Icon className="h-4 w-4" />}
            <span className="text-[10px]">{t("node.aiApps.uploadHint", { kind: t(`node.aiApps.mediaKind.${input.kind}`) })}</span>
          </button>
        )}
        {input.hint ? <p className="mt-1 text-[9px] leading-3.5 text-text-muted/75">{input.hint}</p> : null}
      </div>
    );
  }

  if (input.kind === "select") {
    // 原生 select 的弹层在暗色主题下是白底（系统绘制），所以枚举用胶囊按钮组：
    // 应用里的枚举都很短（画幅 / 语言），一行放得下，也省掉一次「点开-滚动-选中」。
    return (
      <div className="shrink-0">
        <div className="mb-1 flex items-center gap-1">
          <span className="text-[11px] text-text-dark">{input.label}</span>
          {requiredMark}
        </div>
        <div className="flex flex-wrap gap-1">
          {(input.options ?? []).map((option) => (
            <button
              key={option.value}
              type="button"
              className={`nodrag h-6 rounded-full border px-2.5 text-[10px] transition-colors ${
                value === option.value
                  ? "border-accent/70 bg-accent/15 text-accent"
                  : "border-border-dark text-text-muted hover:border-white/25 hover:text-text-dark"
              }`}
              disabled={disabled}
              onClick={(event) => {
                event.stopPropagation();
                onChange(option.value);
              }}
              onMouseDown={(event) => event.stopPropagation()}
            >
              {option.label}
            </button>
          ))}
        </div>
        {input.hint ? <p className="mt-1 text-[9px] leading-3.5 text-text-muted/75">{input.hint}</p> : null}
      </div>
    );
  }

  const isLongText = input.kind === "textarea";
  const isNumber = input.kind === "number";
  return (
    <div className={grow ? "flex min-h-0 flex-1 flex-col" : "flex shrink-0 flex-col"}>
      <div className="mb-1 flex shrink-0 items-center gap-1">
        <span className="text-[11px] text-text-dark">{input.label}</span>
        {requiredMark}
        {input.unit ? <span className="text-[9px] text-text-muted/60">（{input.unit}）</span> : null}
      </div>
      {isLongText ? (
        <textarea
          className={`nodrag nowheel ui-scrollbar w-full resize-none rounded-md border border-border-dark bg-bg-dark/60 p-2 text-[11px] leading-5 text-text-dark outline-none placeholder:text-text-muted/70 focus:border-accent/60 ${
            grow ? "min-h-[88px] flex-1" : "h-20"
          }`}
          value={value}
          placeholder={input.placeholder}
          disabled={disabled}
          onChange={(event) => onChange(event.target.value)}
          onMouseDown={(event) => event.stopPropagation()}
        />
      ) : (
        <input
          className="nodrag h-8 w-full rounded-md border border-border-dark bg-bg-dark/60 px-2 text-[11px] text-text-dark outline-none placeholder:text-text-muted/70 focus:border-accent/60"
          value={value}
          placeholder={input.placeholder}
          disabled={disabled}
          inputMode={isNumber ? "decimal" : undefined}
          onChange={(event) => onChange(event.target.value)}
          onMouseDown={(event) => event.stopPropagation()}
        />
      )}
      {input.hint ? <p className="mt-1 text-[9px] leading-3.5 text-text-muted/75">{input.hint}</p> : null}
    </div>
  );
}

RunningHubWorkflowNode.displayName = "RunningHubWorkflowNode";
