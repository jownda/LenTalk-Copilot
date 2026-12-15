import { memo, useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent } from "react";
import { Handle, Position, type NodeProps, useUpdateNodeInternals } from "@xyflow/react";
import {
  ArrowLeft,
  Check,
  FileText,
  Image as ImageIcon,
  LayoutGrid,
  LoaderCircle,
  Music2,
  Play,
  Plus,
  Search,
  Star,
  Trash2,
  Upload,
  User,
  Video,
  X,
} from "lucide-react";
import { isTauri } from "@tauri-apps/api/core";
import { openUrl } from "@tauri-apps/plugin-opener";
import { open as openNativeFile } from "@tauri-apps/plugin-dialog";
import { useTranslation } from "react-i18next";

import { CANVAS_NODE_TYPES, type RunningHubWorkflowNodeData } from "@/features/canvas/domain/canvasNodes";
import { resolveNodeDisplayName } from "@/features/canvas/domain/nodeDisplay";
import { createRunningHubAppResult } from "@/features/canvas/domain/runningHubAppResult";
import { canvasAiGateway } from "@/features/canvas/application/canvasServices";
import { persistNodeMediaFile } from "@/features/canvas/application/nodeMediaUpload";
import { prepareNodeImage } from "@/features/canvas/application/imageData";
import { resolveRunningHubAppProvider } from "@/features/canvas/application/runningHubAppProvider";
import { persistLibraryAssetFile } from "@/commands/assetLibrary";
import { NodeHeader, NODE_HEADER_FLOATING_POSITION_CLASS } from "@/features/canvas/ui/NodeHeader";
import { NodeResizeHandle } from "@/features/canvas/ui/NodeResizeHandle";
import { CanvasRefThumb } from "@/features/canvas/ui/CanvasRefThumb";
import { showErrorDialog } from "@/features/canvas/application/errorDialog";
import { useCanvasStore } from "@/stores/canvasStore";
import { useSettingsStore } from "@/stores/settingsStore";
import { isRunningHubBaseUrl } from "@/commands/runningHubProtocol";
import { mergePromptTemplates } from "@/features/canvas/apps/promptTemplates";
import { openSettingsDialog } from "@/features/settings/settingsEvents";
import { RUNNINGHUB_INVITE_CN, RUNNINGHUB_INVITE_GLOBAL } from "@/features/settings/runningHubInviteLinks";
import { UiButton, UiModal } from "@/components/ui";
import {
  RUNNINGHUB_APPS,
  type RunningHubApp,
  type RunningHubAppInput,
  type RunningHubAppInputKind,
} from "@/features/canvas/apps/runningHubApps";
import { RunningHubAppImportPanel } from "@/features/canvas/apps/RunningHubAppImportPanel";

type RunningHubWorkflowNodeProps = NodeProps & {
  id: string;
  data: RunningHubWorkflowNodeData;
  selected?: boolean;
  width?: number;
  height?: number;
};

/**
 * 卡片宽度滑杆的范围（px）。和项目管理页那个「卡片大小」同款交互：
 * 拉大 → 卡片变宽、一行变少；拉小 → 一行能塞更多。
 */
const CARD_SIZE_MIN = 100;
const CARD_SIZE_MAX = 260;
const CARD_SIZE_DEFAULT = 140;
const CARD_GAP = 8;
/** 节点左右内边距（p-3）—— 算可用宽度时要扣掉。 */
const NODE_PADDING_X = 24;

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
  const customRhApps = useSettingsStore((state) => state.customRhApps);
  const removeCustomRhApp = useSettingsStore((state) => state.removeCustomRhApp);

  const fileInputRef = useRef<HTMLInputElement>(null);
  /** 浏览器模式下，点上传后先记住「这次要填哪个输入」，等 input 的 change 回来。 */
  const pendingInputRef = useRef<RunningHubAppInput | null>(null);

  const [isGenerating, setIsGenerating] = useState(Boolean(data.isGenerating));
  const [error, setError] = useState<string | null>(data.generationError ?? null);
  const [search, setSearch] = useState("");
  /** 缺少 API Key 时的配置引导；实际扣费资格由应用提交接口判断。 */
  const [accountPrompt, setAccountPrompt] = useState<
    { detail?: string } | null
  >(null);
  /** 收藏（置顶）的应用 id —— 存在设置里，跨节点、跨工程、重启都保留。 */
  const favoriteRhAppIds = useSettingsStore((state) => state.favoriteRhAppIds);
  const toggleFavoriteRhApp = useSettingsStore((state) => state.toggleFavoriteRhApp);
  const favoriteRhAppSet = useMemo(() => new Set(favoriteRhAppIds ?? []), [favoriteRhAppIds]);
  const [category, setCategory] = useState<(typeof APP_CATEGORIES)[number]>("全部");
  const [uploadingKey, setUploadingKey] = useState<string | null>(null);
  const [importOpen, setImportOpen] = useState(false);
  /**
   * 卡片宽度滑杆的本地值。
   *
   * 拖动时只改它（网格实时重排），松手才写回节点 —— 每移动一像素就
   * `updateNodeData` 会让画布整棵树重渲染，拖动会一顿一顿的。
   */
  const [cardSizeDraft, setCardSizeDraft] = useState<number>(
    typeof data.rhCardSize === "number" ? data.rhCardSize : CARD_SIZE_DEFAULT,
  );
  /** 浏览器模式下 input 的 accept：跟着「这次要填哪个槽」走，别把图片塞进视频槽。 */
  const [pendingAccept, setPendingAccept] = useState<string>("");

  const runningHubProviders = useMemo(
    () => customApis.filter((api) => isRunningHubBaseUrl(api.baseUrl)),
    [customApis],
  );
  const storedProviderId = typeof data.providerId === "string" ? data.providerId : "";
  const provider = resolveRunningHubAppProvider(runningHubProviders, apiKeys, storedProviderId);
  const providerId = provider?.id ?? "";
  const providerBaseUrl = provider?.baseUrl ?? "";

  const appId = typeof data.rhAppId === "string" ? data.rhAppId : "";
  /**
   * 图库 = 自定义 + 内置。
   *
   * 自定义排前面：刚粘 curl 导入的那个，打开就该在第一屏看到。内置目录随代码走，
   * 自定义存在本机设置里，两者可以同名不同 id（平台可能换部署）。
   */
  const apps = useMemo<RunningHubApp[]>(() => {
    // 按 id 去重、自定义优先：用户把平台上的同一个应用重新导入一遍（换了参数）时，
    // 应该**替换**内置那张，而不是在图库里并排放两张一模一样的卡。
    const seen = new Set<string>();
    const merged: RunningHubApp[] = [];
    for (const item of [...customRhApps, ...RUNNINGHUB_APPS]) {
      if (seen.has(item.id)) continue;
      seen.add(item.id);
      merged.push(item);
    }
    return merged;
  }, [customRhApps]);
  const builtinAppIds = useMemo(() => new Set(RUNNINGHUB_APPS.map((item) => item.id)), []);
  const app = useMemo(() => apps.find((item) => item.id === appId), [appId, apps]);
  /**
   * 哪个长文本吃剩余高度。
   *
   * 取**最后一个 textarea**，不是「最后一项」—— 声音克隆这类应用把语言选择排在
   * 台词下面，按最后一项算就轮不到台词，节点下半截会空出一大片。
   * 没有长文本的应用靠目录里的 `tall` 把素材槽加高，不走这条。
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
  /** 打开邀请链接：桌面走系统浏览器，浏览器预览里退化成新标签页。 */
  const openInviteLink = useCallback(async (url: string) => {
    try {
      await openUrl(url);
    } catch {
      window.open(url, "_blank", "noopener,noreferrer");
    }
  }, []);

  const handleRun = useCallback(async () => {
    setError(null);
    if (!app) return;
    if (!providerId) {
      // 连渠道都没配，等于还没接入 RunningHub —— 和「没填 Key」一起走注册引导，
      // 否则新手只会看到一行「还没有配置 RunningHub 渠道」，不知道下一步去哪。
      setError(t("node.aiApps.noProvider"));
      setAccountPrompt({ detail: t("node.aiApps.noProvider") });
      return;
    }
    const providerKey = apiKeys[`custom:${providerId}`] ?? "";
    if (!providerKey.trim()) {
      setError(t("node.aiApps.needApiKey"));
      // 除了行内红字，还要给「注册 / 充值」的出口 —— 第一次用的人就是从这里开始的。
      setAccountPrompt({});
      return;
    }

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

    // accountStatus 只展示部分账本，0 积分不能证明 AI 应用不可运行。
    // 使用与提交相同的渠道，由平台返回实际的认证/余额错误。
    const modelId = `custom:${providerId}/runninghub-app`;
    const result = createRunningHubAppResult(app.output);
    const outputId = addNode(
      result.type,
      findNodePosition(id, 420, 320),
      {
        displayName: app.title,
        ...result.data,
        aspectRatio: "16:9",
        isGenerating: true,
        generationStartedAt: Date.now(),
        generationProviderId: `custom:${providerId}`,
        generationModel: modelId,
        providerBaseUrl: providerBaseUrl || null,
      },
    );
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
      const resultData = app.output === "image"
        ? await prepareNodeImage(outputUrl)
        : { sourcePath: outputUrl };
      updateNodeData(outputId, {
        ...resultData,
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

  useEffect(() => {
    if (typeof data.rhCardSize === "number") setCardSizeDraft(data.rhCardSize);
  }, [data.rhCardSize]);

  /** 图库过滤：分类 + 关键词（标题/副标题/徽标都参与，中文直接 substring 就够）。 */
  const visibleApps = useMemo(() => {
    const keyword = search.trim().toLowerCase();
    const filtered = apps.filter((item) => {
      if (category !== "全部" && item.category !== category) return false;
      if (!keyword) return true;
      const haystack = [item.title, item.subtitle, ...(item.badges ?? [])].join(" ").toLowerCase();
      return haystack.includes(keyword);
    });
    // 收藏置顶。`sort` 是稳定的，所以两个分组内部仍然保持目录原顺序 ——
    // 收藏不该打乱「同类应用挨在一起」的直觉。
    return filtered.sort(
      (a, b) => Number(favoriteRhAppSet.has(b.id)) - Number(favoriteRhAppSet.has(a.id)),
    );
  }, [apps, category, favoriteRhAppSet, search]);

  const resolvedWidth = Math.max(480, Math.round(width ?? 780));
  const cardSize = Math.min(CARD_SIZE_MAX, Math.max(CARD_SIZE_MIN, Math.round(cardSizeDraft)));

  /**
   * 一行能放几个：由节点可用宽度和卡片目标宽度算出来。
   *
   * 滚动条按 10px 扣（它不属于内容区，不扣会算多一列、最后一列被挤出去）。
   */
  const galleryColumns = Math.max(
    1,
    Math.floor((resolvedWidth - NODE_PADDING_X - 10 + CARD_GAP) / (cardSize + CARD_GAP)),
  );

  /**
   * 空槽位数。
   *
   * 应用是一个个往目录里加的，所以先把整行补齐（最少两行）——
   * 空缺显示成虚线「待添加」，一眼能看出后面还有位置，而不是以为图库就这几个。
   * 一旦用户在搜索或按分类筛，就不补了：那时空位只是噪音。
   */
  const isFiltering = category !== "全部" || search.trim().length > 0;
  const paddedSlotCount =
    isFiltering || visibleApps.length === 0
      ? visibleApps.length
      : Math.max(Math.ceil(visibleApps.length / galleryColumns), 2) * galleryColumns - visibleApps.length;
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
        className="!h-7 !w-7 !border-[8px] !border-surface-dark !bg-accent"
      />
      <Handle
        type="source"
        position={Position.Right}
        id="source"
        className="!h-7 !w-7 !border-[8px] !border-surface-dark !bg-accent"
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

          {runningHubProviders.length > 0 ? (
            <label className="flex shrink-0 items-center gap-2 text-[10px] text-text-muted">
              {t("node.aiApps.providerLabel")}
              <select
                className="nodrag min-w-0 flex-1 rounded border border-border-dark bg-surface-dark px-2 py-1 text-text-dark"
                value={providerId}
                disabled={isGlobalGenerating}
                onChange={(event) => updateNodeData(id, { providerId: event.target.value })}
              >
                {runningHubProviders.map((api) => (
                  <option key={api.id} value={api.id}>{api.name} · {api.baseUrl}</option>
                ))}
              </select>
            </label>
          ) : null}

          <div className="ui-scrollbar flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto pr-1">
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
              {t("node.aiApps.appCount", { count: apps.length })}
            </span>
            <button
              type="button"
              className="nodrag flex h-8 w-8 shrink-0 items-center justify-center rounded-md border border-border-dark text-text-muted transition-colors hover:border-accent/60 hover:text-text-dark"
              title={t("node.aiApps.importEntry")}
              aria-label={t("node.aiApps.importEntry")}
              onClick={(event) => {
                event.stopPropagation();
                setImportOpen(true);
              }}
              onMouseDown={(event) => event.stopPropagation()}
            >
              <Plus className="h-3.5 w-3.5" />
            </button>
          </div>

          <div className="flex shrink-0 flex-wrap items-center gap-x-2 gap-y-1">
            <div className="flex flex-wrap gap-1">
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

            {/* 卡片大小滑杆：和项目管理页那个同款 —— 拉大卡片变宽、一行变少。 */}
            <div className="ml-auto flex shrink-0 items-center gap-1.5 border-l border-border-dark pl-2">
              <LayoutGrid className="h-3 w-3 shrink-0 text-text-muted" />
              <input
                type="range"
                min={CARD_SIZE_MIN}
                max={CARD_SIZE_MAX}
                step={4}
                value={cardSizeDraft}
                aria-label={t("node.aiApps.cardSize")}
                title={t("node.aiApps.cardSize")}
                className="nodrag h-1.5 w-16 cursor-pointer appearance-none rounded-full bg-border-dark accent-accent"
                onChange={(event) => setCardSizeDraft(Number(event.target.value))}
                onPointerUp={() => updateNodeData(id, { rhCardSize: cardSize })}
                onKeyUp={() => updateNodeData(id, { rhCardSize: cardSize })}
                onPointerDown={(event) => event.stopPropagation()}
                onMouseDown={(event) => event.stopPropagation()}
              />
              <span className="w-6 shrink-0 text-[9px] tabular-nums text-text-muted">{cardSize}</span>
            </div>
          </div>

          <div className="ui-scrollbar min-h-0 flex-1 overflow-y-auto pr-1">
            {visibleApps.length === 0 ? (
              <div className="flex h-full items-center justify-center rounded-md border border-dashed border-border-dark text-[11px] text-text-muted">
                {t("node.aiApps.empty")}
              </div>
            ) : (
              <div
                className="grid"
                style={{
                  gap: `${CARD_GAP}px`,
                  gridTemplateColumns: `repeat(${galleryColumns}, minmax(0, 1fr))`,
                }}
              >
                {visibleApps.map((item) => (
                  <AppCard
                    key={item.id}
                    app={item}
                    favorite={favoriteRhAppSet.has(item.id)}
                    onToggleFavorite={() => toggleFavoriteRhApp(item.id)}
                    onOpen={() => openApp(item)}
                    onRemove={
                      builtinAppIds.has(item.id)
                        ? undefined
                        : () => {
                            removeCustomRhApp(item.id);
                            // 删掉的正是当前打开的那个 → 退回图库，免得停在一条不存在的记录上。
                            if (item.id === appId) updateNodeData(id, { rhAppId: "" });
                          }
                    }
                  />
                ))}
                {Array.from({ length: paddedSlotCount }).map((_, index) => (
                  <EmptyAppSlot key={`slot-${index}`} cardSize={cardSize} />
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

      <RunningHubAppImportPanel
        open={importOpen}
        onClose={() => setImportOpen(false)}
        onImported={(nextAppId) => {
          setImportOpen(false);
          setError(null);
          updateNodeData(id, { rhAppId: nextAppId });
        }}
      />

      {/* RunningHub 没有 OAuth，「未登录」= 没填 API Key。 */}
      <UiModal
        isOpen={accountPrompt !== null}
        title={t("node.aiApps.accountMissingTitle")}
        onClose={() => setAccountPrompt(null)}
        widthClassName="w-[440px]"
      >
        <div className="space-y-3 text-sm text-text-dark">
          <p className="text-xs leading-relaxed text-text-muted">
            {t("node.aiApps.accountMissingDesc")}
          </p>
          {accountPrompt?.detail ? (
            <p className="rounded bg-amber-500/10 px-2 py-1 text-[11px] leading-4 text-amber-300">
              {accountPrompt.detail}
            </p>
          ) : null}
          <div className="grid grid-cols-2 gap-2">
            <UiButton type="button" size="sm" onClick={() => void openInviteLink(RUNNINGHUB_INVITE_CN)}>
              {t("node.aiApps.registerCn")}
            </UiButton>
            <UiButton type="button" size="sm" onClick={() => void openInviteLink(RUNNINGHUB_INVITE_GLOBAL)}>
              {t("node.aiApps.registerGlobal")}
            </UiButton>
          </div>
          <p className="text-[11px] leading-relaxed text-text-muted/80">
            {t("node.aiApps.accountRegionHint")}
          </p>
          <div className="flex justify-end gap-2">
            <UiButton type="button" variant="ghost" size="sm" onClick={() => setAccountPrompt(null)}>
              {t("common.cancel")}
            </UiButton>
            <UiButton
              type="button"
              variant="primary"
              size="sm"
              onClick={() => {
                setAccountPrompt(null);
                openSettingsDialog({ category: "providers" });
              }}
            >
              {t("node.aiApps.goFillApiKey")}
            </UiButton>
          </div>
        </div>
      </UiModal>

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
function AppCard({
  app,
  favorite,
  onToggleFavorite,
  onOpen,
  onRemove,
}: {
  app: RunningHubApp;
  /** 已收藏 —— 黄色实心五角星，且卡片被排到图库最前面。 */
  favorite: boolean;
  onToggleFavorite: () => void;
  onOpen: () => void;
  /** 只有自定义应用才有 —— 内置目录随代码走，不该在界面上删。 */
  onRemove?: () => void;
}) {
  const { t } = useTranslation();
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
      title={`${app.title}\n${app.subtitle}`}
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
        <span className="absolute left-1 top-1 rounded bg-black/45 px-1 py-0.5 text-[9px] text-white/85">
          {app.category}
        </span>
        {/* 收藏星标常驻右上角：点亮 = 收藏并把这张卡置顶。 */}
        <button
          type="button"
          className="nodrag absolute right-1 top-1 flex h-5 w-5 items-center justify-center rounded bg-black/55 transition-colors hover:bg-black/80"
          title={favorite ? t("node.aiApps.unfavorite") : t("node.aiApps.favorite")}
          aria-label={favorite ? t("node.aiApps.unfavorite") : t("node.aiApps.favorite")}
          aria-pressed={favorite}
          onClick={(event) => {
            event.stopPropagation();
            onToggleFavorite();
          }}
          onMouseDown={(event) => event.stopPropagation()}
        >
          <Star
            className={`h-3 w-3 transition-colors ${
              favorite ? "fill-amber-300 text-amber-300" : "text-white/75"
            }`}
          />
        </button>
        {onRemove ? (
          <button
            type="button"
            // 让位给星标：删除只在悬停时出现，且明显是红色的。
            className="nodrag absolute right-7 top-1 hidden h-5 w-5 items-center justify-center rounded bg-black/55 text-white/75 transition-colors hover:bg-red-500/85 hover:text-white group-hover:flex"
            title={t("node.aiApps.removeCustom")}
            aria-label={t("node.aiApps.removeCustom")}
            onClick={(event) => {
              event.stopPropagation();
              onRemove();
            }}
            onMouseDown={(event) => event.stopPropagation()}
          >
            <X className="h-3 w-3" />
          </button>
        ) : null}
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
function EmptyAppSlot({ cardSize }: { cardSize: number }) {
  const { t } = useTranslation();
  return (
    <div
      aria-hidden="true"
      // 高度跟着卡片尺寸走：封面 3:4 + 文字区（≈52）。写成固定值的话，
      // 卡片拉大后空位会比真卡矮一大截，两行底边对不齐。
      style={{ minHeight: Math.round((cardSize * 4) / 3) + 52 }}
      className="flex h-full select-none flex-col items-center justify-center gap-1 rounded-lg border border-dashed border-white/12 bg-white/[0.025] text-text-muted/50"
    >
      <Plus className="h-4 w-4" />
      <span className="text-[9px]">{t("node.aiApps.emptySlot")}</span>
    </div>
  );
}

/**
 * 带上下限的数值 → 滑块。
 *
 * 关键在**拖动时不写节点数据**：`onChange` 只更新本地 draft，松手（pointerup / 键盘
 * 松开）才 `onChange(draft)` 落库。否则每移动一像素就触发一次 `updateNodeData`，
 * 画布整棵子树跟着重渲染，拖动会一顿一顿的 —— 这正是「丝滑」和「卡顿」的分界。
 * 本地 draft 在提交前不会被父级覆盖（依赖的 `value` 没变），所以拖动中点不会被拉回。
 */
function NumberSlider({
  input,
  value,
  disabled,
  onChange,
}: {
  input: RunningHubAppInput;
  value: string;
  disabled: boolean;
  onChange: (next: string) => void;
}) {
  const min = input.min ?? 0;
  const max = input.max ?? 100;
  const step = input.step ?? 1;
  const [draft, setDraft] = useState(value);

  // 外部改了值（切应用 / 重置）时同步，拖动中不受影响。
  useEffect(() => {
    setDraft(value);
  }, [value]);

  const shown = draft === "" ? String(min) : draft;
  const commit = () => {
    if (draft !== value) onChange(draft === "" ? String(min) : draft);
  };

  return (
    <div className="flex flex-col gap-1 pr-1">
      <div className="flex items-baseline gap-1">
        <span className="text-[11px] text-text-dark">{input.label}</span>
        {input.required ? <span className="text-red-400">*</span> : null}
        <span className="ml-auto shrink-0 text-[11px] tabular-nums text-accent">
          {shown}
          {input.unit ? <span className="ml-0.5 text-[9px] text-text-muted/70">{input.unit}</span> : null}
        </span>
      </div>
      <input
        type="range"
        className="nodrag h-4 w-full cursor-pointer appearance-none bg-transparent outline-none
          [&::-webkit-slider-runnable-track]:h-1 [&::-webkit-slider-runnable-track]:rounded-full
          [&::-webkit-slider-runnable-track]:bg-white/12
          [&::-webkit-slider-thumb]:mt-[-4px] [&::-webkit-slider-thumb]:h-3 [&::-webkit-slider-thumb]:w-3
          [&::-webkit-slider-thumb]:appearance-none [&::-webkit-slider-thumb]:rounded-full
          [&::-webkit-slider-thumb]:bg-accent [&::-webkit-slider-thumb]:shadow-[0_0_0_2px_rgba(0,0,0,0.45)]
          [&::-webkit-slider-thumb]:transition-transform [&::-webkit-slider-thumb]:duration-150
          hover:[&::-webkit-slider-thumb]:scale-125 active:[&::-webkit-slider-thumb]:scale-110"
        min={min}
        max={max}
        step={step}
        value={shown}
        disabled={disabled}
        aria-label={input.label}
        onChange={(event) => setDraft(event.target.value)}
        onPointerUp={commit}
        onKeyUp={commit}
        onPointerDown={(event) => event.stopPropagation()}
        onMouseDown={(event) => event.stopPropagation()}
      />
      {input.hint ? <p className="text-[9px] leading-3.5 text-text-muted/75">{input.hint}</p> : null}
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

  /**
   * 「提示词模版」菜单。
   *
   * hook 必须放在下面 `isMediaKind` 的早返回**之前**：素材字段会直接 return，
   * 把 hook 放在后面会让同一个组件在不同 kind 下 hook 数量不一致。
   */
  const savedPromptTemplates = useSettingsStore((state) => state.promptTemplates);
  const savePromptTemplate = useSettingsStore((state) => state.savePromptTemplate);
  const deletePromptTemplate = useSettingsStore((state) => state.deletePromptTemplate);
  const templateMenuRef = useRef<HTMLDivElement | null>(null);
  const [isTemplateMenuOpen, setIsTemplateMenuOpen] = useState(false);
  const [isTemplateNaming, setIsTemplateNaming] = useState(false);
  const [templateDraftName, setTemplateDraftName] = useState("");
  const promptTemplates = useMemo(
    () => mergePromptTemplates(savedPromptTemplates),
    [savedPromptTemplates],
  );

  // 点面板外面 / 按 Esc 收起：用捕获阶段的 pointerdown，先于画布的拖拽与选中。
  useEffect(() => {
    if (!isTemplateMenuOpen) return;
    const closeMenu = () => {
      setIsTemplateMenuOpen(false);
      setIsTemplateNaming(false);
    };
    const handlePointerDown = (event: PointerEvent) => {
      if (templateMenuRef.current?.contains(event.target as Node)) return;
      closeMenu();
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") closeMenu();
    };
    document.addEventListener("pointerdown", handlePointerDown, true);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("pointerdown", handlePointerDown, true);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [isTemplateMenuOpen]);

  if (isMediaKind(input.kind)) {
    const Icon = MEDIA_ICON[input.kind];
    const fileName = value.split(/[\\/]/).pop() ?? value;
    /**
     * `tall`（目录里标的）只把**空态**的虚线框加高到 160px：比常规 56px 明显更像
     * 「放文件的地方」，又不参与 flex 拉伸 —— 拉满会把后面的字段推到节点底部，
     * 中间空出一条更难看。选好文件后回到正常行高，一行文件名也不会漂在大框中间。
     */
    const tall = Boolean(input.tall);
    return (
      <div className="shrink-0">
        <div className="mb-1 flex shrink-0 items-center gap-1">
          <span className="text-[11px] text-text-dark">{input.label}</span>
          {requiredMark}
          <span className="ml-auto text-[9px] text-text-muted/60">
            {t(`node.aiApps.mediaKind.${input.kind}`)}
          </span>
        </div>
        {value ? (
          <div
            className={`flex items-center gap-2 rounded-md border border-border-dark bg-bg-dark/60 p-1.5 ${
              tall ? "min-h-14" : ""
            }`}
          >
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
            className={`nodrag flex w-full flex-col items-center justify-center gap-0.5 rounded-md border border-dashed border-border-dark text-text-muted transition-colors hover:border-accent/60 hover:text-text-dark disabled:opacity-50 ${
              tall ? "h-40" : "h-14"
            }`}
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

  // 有上下限的数字用滑块：这些值（时长 / 像素 / 步数）本来就是「拖一拖」更自然的量，
  // 让用户手敲一个 0.5 反而别扭。没有上下限的（宽高等）仍留输入框。
  if (isNumber && typeof input.min === "number" && typeof input.max === "number") {
    return (
      <NumberSlider input={input} value={value} disabled={disabled} onChange={onChange} />
    );
  }
  return (
    <div className={grow ? "flex min-h-0 flex-1 flex-col" : "flex shrink-0 flex-col"}>
      <div className="relative mb-1 flex shrink-0 items-center gap-1">
        <span className="text-[11px] text-text-dark">{input.label}</span>
        {requiredMark}
        {input.unit ? <span className="text-[9px] text-text-muted/60">（{input.unit}）</span> : null}
        {isLongText ? (
          <button
            type="button"
            className={`nodrag ml-auto flex shrink-0 items-center gap-1 rounded border px-1.5 py-0.5 text-[10px] transition-colors ${
              isTemplateMenuOpen
                ? "border-accent/60 bg-accent/10 text-accent"
                : "border-border-dark text-text-muted hover:border-accent/60 hover:text-text"
            }`}
            title={t("node.aiApps.promptTemplateHint")}
            onClick={(event) => {
              event.stopPropagation();
              setIsTemplateMenuOpen((current) => !current);
            }}
            onMouseDown={(event) => event.stopPropagation()}
          >
            <FileText className="h-3 w-3" />
            {t("node.aiApps.promptTemplateButton")}
          </button>
        ) : null}
        {isLongText && isTemplateMenuOpen ? (
          <div
            ref={templateMenuRef}
            // `nowheel` 让滚轮滚面板而不是缩放画布（见节点里其它弹层的说明）。
            className="nowheel absolute right-0 top-full z-50 mt-1 w-64 rounded-lg border border-[rgba(255,255,255,0.16)] bg-[#171b25] p-1.5 shadow-2xl"
            onPointerDown={(event) => event.stopPropagation()}
            onMouseDown={(event) => event.stopPropagation()}
            onWheelCapture={(event) => event.stopPropagation()}
          >
            <div className="ui-scrollbar max-h-52 overflow-y-auto overscroll-contain">
              {promptTemplates.map((template) => (
                <div key={template.id} className="flex items-center gap-1 rounded-md hover:bg-white/5">
                  <button
                    type="button"
                    className="min-w-0 flex-1 px-1.5 py-1 text-left"
                    title={template.content.slice(0, 200)}
                    onClick={(event) => {
                      event.stopPropagation();
                      onChange(template.content);
                      setIsTemplateMenuOpen(false);
                      setIsTemplateNaming(false);
                    }}
                    onMouseDown={(event) => event.stopPropagation()}
                  >
                    <span className="flex items-center gap-1">
                      <span className="min-w-0 flex-1 truncate text-[11px] text-text">{template.name}</span>
                      {template.builtin ? (
                        <span className="shrink-0 rounded bg-accent/20 px-1 text-[9px] text-accent">
                          {t("node.aiApps.promptTemplateBuiltin")}
                        </span>
                      ) : null}
                    </span>
                    <span className="mt-0.5 block truncate text-[9px] text-text-muted/70">
                      {template.content.replace(/\s+/g, " ").slice(0, 64)}
                    </span>
                  </button>
                  {template.builtin ? null : (
                    <button
                      type="button"
                      className="mr-1 flex h-5 w-5 shrink-0 items-center justify-center rounded text-text-muted transition-colors hover:bg-red-500/15 hover:text-red-300"
                      title={t("node.aiApps.promptTemplateDelete")}
                      onClick={(event) => {
                        event.stopPropagation();
                        deletePromptTemplate(template.id);
                      }}
                      onMouseDown={(event) => event.stopPropagation()}
                    >
                      <Trash2 className="h-3 w-3" />
                    </button>
                  )}
                </div>
              ))}
            </div>
            <div className="mt-1 border-t border-white/10 pt-1">
              {isTemplateNaming ? (
                <div className="flex items-center gap-1">
                  <input
                    autoFocus
                    className="nodrag h-6 min-w-0 flex-1 rounded border border-border-dark bg-bg-dark/60 px-1.5 text-[11px] text-text-dark outline-none placeholder:text-text-muted/70 focus:border-accent/60"
                    value={templateDraftName}
                    placeholder={t("node.aiApps.promptTemplateNamePlaceholder")}
                    onChange={(event) => setTemplateDraftName(event.target.value)}
                    onKeyDown={(event) => {
                      event.stopPropagation();
                      if (event.key === "Escape") {
                        setIsTemplateNaming(false);
                        setTemplateDraftName("");
                        return;
                      }
                      if (event.key !== "Enter") return;
                      if (!value.trim()) return;
                      savePromptTemplate(templateDraftName, value);
                      setTemplateDraftName("");
                      setIsTemplateNaming(false);
                    }}
                    onMouseDown={(event) => event.stopPropagation()}
                  />
                  <button
                    type="button"
                    className="flex h-6 w-6 shrink-0 items-center justify-center rounded bg-accent/20 text-accent transition-colors hover:bg-accent/30 disabled:opacity-40"
                    disabled={!value.trim()}
                    title={t("node.aiApps.promptTemplateSaveConfirm")}
                    onClick={(event) => {
                      event.stopPropagation();
                      if (!value.trim()) return;
                      savePromptTemplate(templateDraftName, value);
                      setTemplateDraftName("");
                      setIsTemplateNaming(false);
                    }}
                    onMouseDown={(event) => event.stopPropagation()}
                  >
                    <Check className="h-3 w-3" />
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  className="flex w-full items-center gap-1 rounded px-1.5 py-1 text-[10px] text-text-muted transition-colors hover:bg-white/5 hover:text-text disabled:opacity-40"
                  disabled={!value.trim()}
                  title={value.trim() ? undefined : t("node.aiApps.promptTemplateNeedContent")}
                  onClick={(event) => {
                    event.stopPropagation();
                    setIsTemplateNaming(true);
                  }}
                  onMouseDown={(event) => event.stopPropagation()}
                >
                  <Plus className="h-3 w-3" />
                  {t("node.aiApps.promptTemplateSaveCurrent")}
                </button>
              )}
            </div>
          </div>
        ) : null}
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
