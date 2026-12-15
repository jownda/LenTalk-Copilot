import { create } from 'zustand';
import { v4 as uuidv4 } from 'uuid';
import type { Viewport } from '@xyflow/react';
import {
  useCanvasStore,
  type CanvasEdge,
  type CanvasHistorySnapshot,
  type CanvasHistoryState,
  type CanvasNode,
  type CanvasNodeData,
} from './canvasStore';
import {
  deleteProjectRecord,
  getProjectRecord,
  listProjectSummaries,
  renameProjectRecord,
  updateProjectViewportRecord,
  upsertProjectRecord,
  type ProjectRecord,
  type ProjectSummaryRecord,
} from '@/commands/projectState';

const DEFAULT_VIEWPORT: Viewport = {
  x: 0,
  y: 0,
  zoom: 1,
};

function createEmptyHistory(): CanvasHistoryState {
  return {
    past: [],
    future: [],
  };
}

const IMAGE_REF_PREFIX = '__img_ref__:';
let openProjectRequestSeq = 0;
const UPSERT_DEBOUNCE_MS = 260;
const VIEWPORT_UPSERT_DEBOUNCE_MS = 280;
const VIEWPORT_EPSILON = 0.001;
const IDLE_PERSIST_TIMEOUT_MS = 1200;
const FALLBACK_IDLE_DELAY_MS = 64;
const MAX_PERSISTED_HISTORY_STEPS = 12;
const MAX_HISTORY_RESTORE_JSON_CHARS = 1_500_000;
/**
 * 落库 historyJson 的目标上限。读取侧(fromProjectRecord)对超过
 * `MAX_HISTORY_RESTORE_JSON_CHARS` 的 history 整段丢弃, 所以写超了等于白写 ——
 * 实测大画布(75 节点)曾写入 49.5MB 的 undo 快照却一步都还原不了。
 * 这里留出余量, 保证"写进去的都能读回来"。
 */
const PERSISTED_HISTORY_BUDGET_CHARS = 1_000_000;
const DELETE_RETRY_DELAY_MS = 80;
const MAX_DELETE_RETRIES = 10;

const queuedProjectUpserts = new Map<string, Project>();
const projectUpsertTimers = new Map<string, ReturnType<typeof setTimeout>>();
const projectUpsertsInFlight = new Set<string>();
const queuedViewportUpserts = new Map<string, string>();
const viewportUpsertTimers = new Map<string, ReturnType<typeof setTimeout>>();
const viewportUpsertsInFlight = new Set<string>();
const deletingProjectIds = new Set<string>();

export interface ProjectSummary {
  id: string;
  name: string;
  createdAt: number;
  updatedAt: number;
  nodeCount: number;
  /** 项目封面缩略图(前 4 张图片,四宫格用) */
  thumbnails?: string[];
}

export interface Project extends ProjectSummary {
  nodes: CanvasNode[];
  edges: CanvasEdge[];
  viewport: Viewport;
  history: CanvasHistoryState;
}

type PersistedProject = Project & {
  imagePool?: string[];
};

function snapshotCurrentCanvasProject(project: Project): Project {
  const canvasState = useCanvasStore.getState();
  return {
    ...project,
    nodes: canvasState.nodes,
    edges: canvasState.edges,
    viewport: canvasState.currentViewport ?? project.viewport ?? DEFAULT_VIEWPORT,
    history: canvasState.history ?? project.history ?? createEmptyHistory(),
    nodeCount: canvasState.nodes.length,
    updatedAt: Date.now(),
  };
}

function encodeImageReference(
  imageUrl: string | null | undefined,
  imagePool: string[],
  imageIndexMap: Map<string, number>
): string | null | undefined {
  if (typeof imageUrl !== 'string' || imageUrl.length === 0) {
    return imageUrl;
  }

  const existingIndex = imageIndexMap.get(imageUrl);
  if (typeof existingIndex === 'number') {
    return `${IMAGE_REF_PREFIX}${existingIndex}`;
  }

  const nextIndex = imagePool.length;
  imagePool.push(imageUrl);
  imageIndexMap.set(imageUrl, nextIndex);
  return `${IMAGE_REF_PREFIX}${nextIndex}`;
}

function decodeImageReference(
  imageUrl: string | null | undefined,
  imagePool: string[] | undefined
): string | null | undefined {
  if (typeof imageUrl !== 'string' || !imagePool || !imageUrl.startsWith(IMAGE_REF_PREFIX)) {
    return imageUrl;
  }

  const index = Number.parseInt(imageUrl.slice(IMAGE_REF_PREFIX.length), 10);
  if (!Number.isFinite(index) || index < 0) {
    return imageUrl;
  }

  return imagePool[index] ?? null;
}

/** 从节点中提取项目封面缩略图(前 4 张图片 URL,解码 imagePool 引用) */
function extractProjectThumbnails(nodes: CanvasNode[], imagePool?: string[]): string[] {
  const thumbnails: string[] = [];
  const seen = new Set<string>();

  const pushImage = (url: unknown) => {
    if (thumbnails.length >= 4) return;
    if (typeof url !== 'string' || !url) return;
    const decoded = decodeImageReference(url, imagePool) ?? url;
    if (decoded.startsWith(IMAGE_REF_PREFIX)) return; // 无法解码的引用跳过
    if (seen.has(decoded)) return;
    seen.add(decoded);
    thumbnails.push(decoded);
  };

  for (const node of nodes) {
    const data = node.data as Record<string, unknown>;
    if (data.imageUrl) pushImage(data.imageUrl);
    else if (data.previewImageUrl) pushImage(data.previewImageUrl);
    if (Array.isArray(data.frames)) {
      for (const frame of data.frames as Array<Record<string, unknown>>) {
        if (frame.imageUrl) pushImage(frame.imageUrl);
      }
    }
    if (thumbnails.length >= 4) break;
  }

  return thumbnails;
}

/**
 * 从【已编码】节点中提取项目封面缩略图引用(前 4 个,去重)。
 * 只返回 `__img_ref__:N` 形式的轻量引用(几十字节),不携带图片本体,
 * 避免项目记录写入 localStorage 时因 4 张原图 data URL 重复导致超限丢失。
 * 读取时(浏览器降级的 listProjectSummaries)再从 historyJson 的 imagePool 解码。
 */
function extractProjectThumbnailRefs(nodes: CanvasNode[]): string[] {
  const refs: string[] = [];
  const seen = new Set<string>();

  const pushRef = (url: unknown) => {
    if (refs.length >= 4) return;
    if (typeof url !== 'string' || !url) return;
    // 只保留可解码的引用(编码节点中的图片一定是 __img_ref__:N 或 data URL,
    // 后者直接跳过,避免把大图写进 thumbnails)
    if (!url.startsWith(IMAGE_REF_PREFIX)) return;
    if (seen.has(url)) return;
    seen.add(url);
    refs.push(url);
  };

  for (const node of nodes) {
    const data = node.data as Record<string, unknown>;
    if (data.imageUrl) pushRef(data.imageUrl);
    else if (data.previewImageUrl) pushRef(data.previewImageUrl);
    if (Array.isArray(data.frames)) {
      for (const frame of data.frames as Array<Record<string, unknown>>) {
        if (frame.imageUrl) pushRef(frame.imageUrl);
      }
    }
    if (refs.length >= 4) break;
  }

  return refs;
}

/**
 * 值本身就是「一组媒体来源」的字段，和标量字段一样进 `imagePool`。
 *
 * 为什么必须收藏数组：同一个参考图数组会同时被三处各存一份 ——
 * 提示词工作室的 `quickReferenceImages`、它的 `studioReferenceImages`，以及下游
 * AI 视频节点的 `studioReferenceImages`。值是几十 KB 的 data URL 时，一个工程能因此
 * 涨到十几 MB（实测某个 220 节点的工程 nodes_json = 17 MB，其中 16 MB 全是这几份数组），
 * 打开工程要多传、多解析、多解码十几次，这正是「画布上的素材加载慢」的主因。
 * 池化之后同一张图只留一份，读盘与解析的开销按「去重后的张数」算，而不是引用次数。
 */
const POOLED_MEDIA_ARRAY_KEYS = [
  'studioReferenceImages',
  'quickReferenceImages',
  'referenceImages',
  'excludedReferenceSources',
  'referencePaths',
] as const;

export function mapNodeImageReferences(
  nodes: CanvasNode[],
  mapImageUrl: (imageUrl: string | null | undefined) => string | null | undefined
): CanvasNode[] {
  return nodes.map((node) => {
    const nodeData = node.data as Record<string, unknown>;
    const nextData: Record<string, unknown> = { ...nodeData };

    if ('imageUrl' in nextData) {
      nextData.imageUrl = mapImageUrl(nextData.imageUrl as string | null | undefined) ?? null;
    }
    if ('previewImageUrl' in nextData) {
      nextData.previewImageUrl =
        mapImageUrl(nextData.previewImageUrl as string | null | undefined) ?? null;
    }
    // 360 全景节点:输入全景图与取景输出图
    if ('inputImageUrl' in nextData) {
      nextData.inputImageUrl = mapImageUrl(nextData.inputImageUrl as string | null | undefined) ?? null;
    }
    if ('previewInputImageUrl' in nextData) {
      nextData.previewInputImageUrl =
        mapImageUrl(nextData.previewInputImageUrl as string | null | undefined) ?? null;
    }
    if ('outputImageUrl' in nextData) {
      nextData.outputImageUrl = mapImageUrl(nextData.outputImageUrl as string | null | undefined) ?? null;
    }
    if ('outputPreviewImageUrl' in nextData) {
      nextData.outputPreviewImageUrl =
        mapImageUrl(nextData.outputPreviewImageUrl as string | null | undefined) ?? null;
    }

    // 视频首尾帧是独立上传的图片，也必须进入 imagePool，避免项目保存时
    // Rust 端将它们误判为未引用文件并清理掉。
    for (const key of [
      'firstFrameImageUrl',
      'firstFramePreviewImageUrl',
      'lastFrameImageUrl',
      'lastFramePreviewImageUrl',
    ]) {
      if (key in nextData) {
        nextData[key] = mapImageUrl(nextData[key] as string | null | undefined) ?? null;
      }
    }

    // Generation recovery requests may contain reference images/audio URLs.
    // Encode those values through the same image pool so a restart does not
    // lose the inputs or make the project record unnecessarily large.
    const generationRequest = nextData.generationRequest;
    if (generationRequest && typeof generationRequest === 'object') {
      const requestRecord = generationRequest as Record<string, unknown>;
      const nextRequest: Record<string, unknown> = { ...requestRecord };
      if (Array.isArray(requestRecord.referenceImages)) {
        nextRequest.referenceImages = requestRecord.referenceImages.map((value) =>
          typeof value === 'string' ? mapImageUrl(value) ?? null : value
        );
      }
      if (Array.isArray(requestRecord.referenceAudio)) {
        // Audio URLs/paths are not image-pool entries; preserve them verbatim.
        nextRequest.referenceAudio = [...requestRecord.referenceAudio];
      }
      nextData.generationRequest = nextRequest;
    }

    // 参考图 / 参考素材数组：编码时进池、解码时出池，同一张图只落一份。
    for (const key of POOLED_MEDIA_ARRAY_KEYS) {
      const value = nextData[key];
      if (!Array.isArray(value)) {
        continue;
      }
      nextData[key] = value.map((item) => {
        if (typeof item !== 'string') {
          return item;
        }
        // 解码失败（imagePool 缺失，例如浏览器降级模式）时保留原值，
        // 宁可留一个解不开的引用，也不要把它变成 null 打乱数组顺序
        // —— 首尾帧这类字段的位置是有语义的。
        return mapImageUrl(item) ?? item;
      });
    }

    if (Array.isArray(nextData.frames)) {
      nextData.frames = nextData.frames.map((frame) => {
        if (!frame || typeof frame !== 'object') {
          return frame;
        }

        const frameRecord = frame as Record<string, unknown>;
        if (!('imageUrl' in frameRecord)) {
          return frame;
        }

        return {
          ...frameRecord,
          imageUrl: mapImageUrl(frameRecord.imageUrl as string | null | undefined) ?? null,
          previewImageUrl:
            mapImageUrl(frameRecord.previewImageUrl as string | null | undefined) ?? null,
        };
      });
    }

    return {
      ...node,
      data: nextData as CanvasNodeData,
    };
  });
}

function mapHistoryImageReferences(
  history: CanvasHistoryState,
  mapImageUrl: (imageUrl: string | null | undefined) => string | null | undefined
): CanvasHistoryState {
  return {
    past: history.past.map((snapshot) => ({
      ...snapshot,
      nodes: mapNodeImageReferences(snapshot.nodes, mapImageUrl),
    })),
    future: history.future.map((snapshot) => ({
      ...snapshot,
      nodes: mapNodeImageReferences(snapshot.nodes, mapImageUrl),
    })),
  };
}

/**
 * 快照序列化长度的缓存。
 *
 * 历史快照是 append-only 的不可变数组，同一个快照对象会在每次保存时被反复拿去
 * 量体积；不打缓存的话，一次保存要把 12 个快照各 `JSON.stringify` 一遍（100 节点
 * 约 120–250 KB/个），纯字符串 churn 就有 1.5–3 MB，而且跑在主线程上。
 * 键用快照数组对象本身（WeakMap，不阻止回收），新快照才需要算一次。
 */
const snapshotCharLengthCache = new WeakMap<CanvasHistorySnapshot, number>();

function snapshotCharLength(snapshot: CanvasHistorySnapshot): number {
  const cached = snapshotCharLengthCache.get(snapshot);
  if (cached !== undefined) {
    return cached;
  }
  const length = JSON.stringify(snapshot).length;
  snapshotCharLengthCache.set(snapshot, length);
  return length;
}

/**
 * 从最新一步往回收集快照, 直到用满 budget。
 * 保证"最近的一步"优先保留; 单步就超预算时返回空(与旧的整段丢弃行为一致)。
 */
function takeNewestWithinBudget(
  snapshots: CanvasHistorySnapshot[],
  budget: number
): { items: CanvasHistorySnapshot[]; used: number } {
  if (budget <= 0) {
    return { items: [], used: 0 };
  }

  const kept: CanvasHistorySnapshot[] = [];
  let used = 0;

  for (let index = snapshots.length - 1; index >= 0; index -= 1) {
    const size = snapshotCharLength(snapshots[index]);
    if (used + size > budget) {
      break;
    }
    used += size;
    kept.unshift(snapshots[index]);
  }

  return { items: kept, used };
}

/**
 * 按步数 + 字节预算裁剪要落库的 undo 历史。
 * 不超预算的项目(小画布)行为与之前完全一致, 仍保留最多 12 步。
 */
function trimHistoryForPersistence(history: CanvasHistoryState): CanvasHistoryState {
  const cappedPast = history.past.slice(-MAX_PERSISTED_HISTORY_STEPS);
  const cappedFuture = history.future.slice(-MAX_PERSISTED_HISTORY_STEPS);

  const past = takeNewestWithinBudget(cappedPast, PERSISTED_HISTORY_BUDGET_CHARS);
  const future = takeNewestWithinBudget(cappedFuture, PERSISTED_HISTORY_BUDGET_CHARS - past.used);

  return { past: past.items, future: future.items };
}

function encodeProject(project: Project): PersistedProject {
  const imagePool: string[] = [];
  const imageIndexMap = new Map<string, number>();
  const encode = (imageUrl: string | null | undefined) =>
    encodeImageReference(imageUrl, imagePool, imageIndexMap);

  // 先按步数/字节预算裁剪, 再编码。顺序很关键: 编码会遍历每个快照的全部节点重写
  // 图片引用, 而内存里保留的步数(canvasStore 的 MAX_HISTORY_STEPS)远多于落库步数,
  // 先编码再丢弃等于给注定丢掉的快照白做几百 MB 的映射。
  const persistedHistory = trimHistoryForPersistence(project.history);

  return {
    ...project,
    nodes: mapNodeImageReferences(project.nodes, encode),
    history: mapHistoryImageReferences(persistedHistory, encode),
    imagePool,
  };
}

function decodeProject(project: PersistedProject): Project {
  const decode = (imageUrl: string | null | undefined) =>
    decodeImageReference(imageUrl, project.imagePool);

  return {
    ...project,
    nodes: mapNodeImageReferences(project.nodes, decode),
    history: mapHistoryImageReferences(project.history, decode),
  };
}

function safeParseJson<T>(value: string, fallback: T): T {
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
}

function extractImagePoolFromHistoryJson(historyJson: string): string[] {
  const imagePoolKey = '"imagePool"';
  const keyIndex = historyJson.indexOf(imagePoolKey);
  if (keyIndex < 0) {
    return [];
  }

  const arrayStart = historyJson.indexOf('[', keyIndex + imagePoolKey.length);
  if (arrayStart < 0) {
    return [];
  }

  let depth = 0;
  let inString = false;
  let escaped = false;
  let arrayEnd = -1;

  for (let index = arrayStart; index < historyJson.length; index += 1) {
    const char = historyJson[index];

    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (char === '\\') {
        escaped = true;
      } else if (char === '"') {
        inString = false;
      }
      continue;
    }

    if (char === '"') {
      inString = true;
      continue;
    }

    if (char === '[') {
      depth += 1;
      continue;
    }

    if (char === ']') {
      depth -= 1;
      if (depth === 0) {
        arrayEnd = index;
        break;
      }
    }
  }

  if (arrayEnd < 0) {
    return [];
  }

  const rawArrayJson = historyJson.slice(arrayStart, arrayEnd + 1);
  const parsed = safeParseJson<unknown>(rawArrayJson, []);
  if (!Array.isArray(parsed)) {
    return [];
  }

  return parsed.filter((item): item is string => typeof item === 'string');
}

function toProjectSummary(record: ProjectSummaryRecord): ProjectSummary {
  return {
    id: record.id,
    name: record.name,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    nodeCount: record.nodeCount,
    ...(record.thumbnails && record.thumbnails.length > 0 ? { thumbnails: record.thumbnails } : {}),
  };
}

function toProjectRecord(project: Project): ProjectRecord {
  const encodedProject = encodeProject(project);
  const persistedNodes = encodedProject.nodes;
  const imagePool = encodedProject.imagePool ?? [];

  let historyJson = JSON.stringify({
    ...encodedProject.history,
    imagePool,
  });

  if (historyJson.length > PERSISTED_HISTORY_BUDGET_CHARS) {
    // 兜底: 只落 imagePool。它是资源回收(project_image_refs)与图片还原的必需数据,
    // 而 undo 快照纯属会话级 UI 状态, 丢了不影响项目内容。
    historyJson = JSON.stringify({ past: [], future: [], imagePool });
    console.warn(
      `Canvas history exceeded the persistence budget; stored image pool only (project ${project.id})`
    );
  }

  return {
    id: encodedProject.id,
    name: encodedProject.name,
    createdAt: encodedProject.createdAt,
    updatedAt: encodedProject.updatedAt,
    nodeCount: encodedProject.nodeCount,
    thumbnails: extractProjectThumbnailRefs(persistedNodes),
    nodesJson: JSON.stringify(persistedNodes),
    edgesJson: JSON.stringify(encodedProject.edges),
    viewportJson: JSON.stringify(encodedProject.viewport),
    historyJson,
  };
}

function fromProjectRecord(record: ProjectRecord): Project {
  const parsedNodes = safeParseJson<CanvasNode[]>(record.nodesJson, []);
  const parsedEdges = safeParseJson<CanvasEdge[]>(record.edgesJson, []);
  const parsedViewport = safeParseJson<Viewport>(record.viewportJson, DEFAULT_VIEWPORT);
  const shouldRestoreHistory = record.historyJson.length <= MAX_HISTORY_RESTORE_JSON_CHARS;
  const extractedImagePool = extractImagePoolFromHistoryJson(record.historyJson);
  const parsedHistoryPayload = shouldRestoreHistory
    ? safeParseJson<{
        past?: CanvasHistoryState['past'];
        future?: CanvasHistoryState['future'];
        imagePool?: string[];
      }>(record.historyJson, {})
    : {};

  if (!shouldRestoreHistory) {
    console.warn(
      `Skip restoring oversized history payload (${record.historyJson.length} chars) for project ${record.id}`
    );
  }

  const parsedHistory = {
    past: parsedHistoryPayload.past ?? [],
    future: parsedHistoryPayload.future ?? [],
  };

  const persistedProject: PersistedProject = {
    id: record.id,
    name: record.name,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    nodeCount: record.nodeCount,
    ...(record.thumbnails && record.thumbnails.length > 0 ? { thumbnails: record.thumbnails } : {}),
    nodes: parsedNodes,
    edges: parsedEdges,
    viewport: parsedViewport ?? DEFAULT_VIEWPORT,
    history: parsedHistory,
    imagePool: parsedHistoryPayload.imagePool ?? extractedImagePool,
  };

  const decodedProject = decodeProject(persistedProject);
  return {
    ...decodedProject,
    nodeCount: parsedNodes.length,
    viewport: decodedProject.viewport ?? DEFAULT_VIEWPORT,
    history: decodedProject.history ?? createEmptyHistory(),
  };
}

interface PersistProjectOptions {
  immediate?: boolean;
  debounceMs?: number;
}

interface PersistViewportOptions {
  immediate?: boolean;
  debounceMs?: number;
}

function scheduleIdlePersist(task: () => void): void {
  const idleHost = globalThis as typeof globalThis & {
    requestIdleCallback?: (callback: () => void, options?: { timeout: number }) => number;
  };

  if (typeof idleHost.requestIdleCallback === 'function') {
    idleHost.requestIdleCallback(task, { timeout: IDLE_PERSIST_TIMEOUT_MS });
    return;
  }

  setTimeout(task, FALLBACK_IDLE_DELAY_MS);
}

function hasViewportMeaningfulDelta(current: Viewport, next: Viewport): boolean {
  return (
    Math.abs(current.x - next.x) > VIEWPORT_EPSILON ||
    Math.abs(current.y - next.y) > VIEWPORT_EPSILON ||
    Math.abs(current.zoom - next.zoom) > VIEWPORT_EPSILON
  );
}

function normalizeViewport(viewport: Viewport): Viewport {
  return {
    x: Number(viewport.x.toFixed(2)),
    y: Number(viewport.y.toFixed(2)),
    zoom: Number(viewport.zoom.toFixed(4)),
  };
}

function clearQueuedProjectUpsert(projectId: string): void {
  const timer = projectUpsertTimers.get(projectId);
  if (timer) {
    clearTimeout(timer);
    projectUpsertTimers.delete(projectId);
  }
  queuedProjectUpserts.delete(projectId);
}

function clearQueuedViewportUpsert(projectId: string): void {
  const timer = viewportUpsertTimers.get(projectId);
  if (timer) {
    clearTimeout(timer);
    viewportUpsertTimers.delete(projectId);
  }
  queuedViewportUpserts.delete(projectId);
}

interface FlushProjectUpsertOptions {
  bypassIdle?: boolean;
}

/** Durable checkpoint before a paid operation. Preserve ordering with queued project writes. */
export async function checkpointCurrentProject(projectId: string): Promise<void> {
  if (useProjectStore.getState().currentProjectId !== projectId) throw new Error('Project changed before checkpoint');
  const canvas = useCanvasStore.getState();
  useProjectStore.getState().saveCurrentProject(canvas.nodes, canvas.edges);
  while (projectUpsertsInFlight.has(projectId)) {
    await new Promise<void>((resolve) => setTimeout(resolve, 20));
  }
  const project = useProjectStore.getState().currentProject;
  if (!project || project.id !== projectId || deletingProjectIds.has(projectId)) throw new Error('Project changed before checkpoint');
  const timer = projectUpsertTimers.get(projectId);
  if (timer) clearTimeout(timer);
  projectUpsertTimers.delete(projectId);
  queuedProjectUpserts.delete(projectId);
  projectUpsertsInFlight.add(projectId);
  try {
    await upsertProjectRecord(toProjectRecord(project));
  } finally {
    projectUpsertsInFlight.delete(projectId);
    if (queuedProjectUpserts.has(projectId)) flushProjectUpsert(projectId);
  }
}

function flushProjectUpsert(projectId: string, options?: FlushProjectUpsertOptions): void {
  if (deletingProjectIds.has(projectId) || projectUpsertsInFlight.has(projectId)) {
    return;
  }

  const project = queuedProjectUpserts.get(projectId);
  if (!project) {
    return;
  }

  queuedProjectUpserts.delete(projectId);
  projectUpsertsInFlight.add(projectId);

  const settle = () => {
    projectUpsertsInFlight.delete(projectId);

    if (deletingProjectIds.has(projectId)) {
      return;
    }

    if (queuedProjectUpserts.has(projectId)) {
      flushProjectUpsert(projectId);
    }
  };

  const executePersist = () => {
    if (deletingProjectIds.has(projectId)) {
      settle();
      return;
    }

    const record = toProjectRecord(project);
    void upsertProjectRecord(record)
      .catch((error) => {
        console.error('Failed to persist project record', error);
      })
      .finally(settle);
  };

  if (options?.bypassIdle) {
    executePersist();
    return;
  }

  scheduleIdlePersist(executePersist);
}

function queueProjectUpsert(project: Project, options?: PersistProjectOptions): void {
  const projectId = project.id;
  deletingProjectIds.delete(projectId);
  queuedProjectUpserts.set(projectId, project);

  const existingTimer = projectUpsertTimers.get(projectId);
  if (existingTimer) {
    clearTimeout(existingTimer);
    projectUpsertTimers.delete(projectId);
  }

  const debounceMs = options?.immediate ? 0 : (options?.debounceMs ?? UPSERT_DEBOUNCE_MS);
  if (debounceMs <= 0) {
    flushProjectUpsert(projectId, { bypassIdle: true });
    return;
  }

  const timer = setTimeout(() => {
    projectUpsertTimers.delete(projectId);
    flushProjectUpsert(projectId);
  }, debounceMs);
  projectUpsertTimers.set(projectId, timer);
}

function persistProject(project: Project, options?: PersistProjectOptions): void {
  clearQueuedViewportUpsert(project.id);
  queueProjectUpsert(project, options);
}

function flushViewportUpsert(projectId: string): void {
  if (deletingProjectIds.has(projectId) || viewportUpsertsInFlight.has(projectId)) {
    return;
  }

  const viewportJson = queuedViewportUpserts.get(projectId);
  if (typeof viewportJson !== 'string') {
    return;
  }

  queuedViewportUpserts.delete(projectId);
  viewportUpsertsInFlight.add(projectId);

  void updateProjectViewportRecord(projectId, viewportJson)
    .catch((error) => {
      console.error('Failed to persist project viewport', error);
    })
    .finally(() => {
      viewportUpsertsInFlight.delete(projectId);

      if (deletingProjectIds.has(projectId)) {
        return;
      }

      if (queuedViewportUpserts.has(projectId)) {
        flushViewportUpsert(projectId);
      }
    });
}

function queueViewportUpsert(
  projectId: string,
  viewport: Viewport,
  options?: PersistViewportOptions
): void {
  deletingProjectIds.delete(projectId);
  queuedViewportUpserts.set(projectId, JSON.stringify(viewport));

  const existingTimer = viewportUpsertTimers.get(projectId);
  if (existingTimer) {
    clearTimeout(existingTimer);
    viewportUpsertTimers.delete(projectId);
  }

  const debounceMs = options?.immediate ? 0 : (options?.debounceMs ?? VIEWPORT_UPSERT_DEBOUNCE_MS);
  if (debounceMs <= 0) {
    flushViewportUpsert(projectId);
    return;
  }

  const timer = setTimeout(() => {
    viewportUpsertTimers.delete(projectId);
    flushViewportUpsert(projectId);
  }, debounceMs);
  viewportUpsertTimers.set(projectId, timer);
}

function persistProjectDelete(projectId: string): void {
  deletingProjectIds.add(projectId);
  clearQueuedProjectUpsert(projectId);
  clearQueuedViewportUpsert(projectId);

  const attemptDelete = (retryCount: number): void => {
    if (projectUpsertsInFlight.has(projectId) || viewportUpsertsInFlight.has(projectId)) {
      if (retryCount >= MAX_DELETE_RETRIES) {
        deletingProjectIds.delete(projectId);
        return;
      }

      setTimeout(() => {
        attemptDelete(retryCount + 1);
      }, DELETE_RETRY_DELAY_MS);
      return;
    }

    void deleteProjectRecord(projectId)
      .catch((error) => {
        console.error('Failed to delete project record', error);
      })
      .finally(() => {
        deletingProjectIds.delete(projectId);
      });
  };

  attemptDelete(0);
}

function updateProjectSummary(
  summaries: ProjectSummary[],
  updated: ProjectSummary
): ProjectSummary[] {
  const next = summaries.map((summary) => (summary.id === updated.id ? updated : summary));
  next.sort((a, b) => b.updatedAt - a.updatedAt);
  return next;
}

interface ProjectState {
  projects: ProjectSummary[];
  currentProjectId: string | null;
  currentProject: Project | null;
  isHydrated: boolean;
  isOpeningProject: boolean;

  hydrate: () => Promise<void>;
  refreshProjects: () => Promise<void>;
  createProject: (name: string) => string;
  importProject: (record: ProjectRecord) => Promise<string>;
  deleteProject: (id: string) => void;
  renameProject: (id: string, name: string) => void;
  openProject: (id: string) => void;
  closeProject: () => void;
  getCurrentProject: () => Project | null;
  saveCurrentProject: (
    nodes: CanvasNode[],
    edges: CanvasEdge[],
    viewport?: Viewport,
    history?: CanvasHistoryState
  ) => void;
  saveCurrentProjectViewport: (viewport: Viewport) => void;
  cancelPendingViewportPersist: () => void;
}

export const useProjectStore = create<ProjectState>((set, get) => ({
  projects: [],
  currentProjectId: null,
  currentProject: null,
  isHydrated: false,
  isOpeningProject: false,

  hydrate: async () => {
    if (get().isHydrated) {
      return;
    }

    try {
      const records = await listProjectSummaries();
      const projects = records.map(toProjectSummary).sort((a, b) => b.updatedAt - a.updatedAt);
      set({
        projects,
        currentProjectId: null,
        currentProject: null,
        isHydrated: true,
      });
    } catch (error) {
      console.error('Failed to hydrate project summaries from SQLite', error);
      set({
        projects: [],
        currentProjectId: null,
        currentProject: null,
        isHydrated: true,
      });
    }
  },

  refreshProjects: async () => {
    try {
      const records = await listProjectSummaries();
      const projects = records.map(toProjectSummary).sort((a, b) => b.updatedAt - a.updatedAt);
      set({ projects });
    } catch (error) {
      console.error("Failed to refresh project summaries", error);
    }
  },

  createProject: (name) => {
    const id = uuidv4();
    const now = Date.now();
    const project: Project = {
      id,
      name,
      createdAt: now,
      updatedAt: now,
      nodeCount: 0,
      nodes: [],
      edges: [],
      viewport: DEFAULT_VIEWPORT,
      history: createEmptyHistory(),
    };

    set((state) => ({
      projects: [{ ...project }, ...state.projects],
      currentProjectId: id,
      currentProject: project,
      isOpeningProject: false,
    }));
    persistProject(project, { immediate: true });
    return id;
  },

  importProject: async (record) => {
    const now = Date.now();
    const importedRecord: ProjectRecord = {
      ...record,
      id: uuidv4(),
      createdAt: now,
      updatedAt: now,
      ...(record.thumbnails ? { thumbnails: [...record.thumbnails] } : {}),
    };

    await upsertProjectRecord(importedRecord);

    const project = fromProjectRecord(importedRecord);
    const thumbnails = extractProjectThumbnails(project.nodes);
    const summary: ProjectSummary = {
      id: importedRecord.id,
      name: importedRecord.name,
      createdAt: importedRecord.createdAt,
      updatedAt: importedRecord.updatedAt,
      nodeCount: project.nodeCount,
      ...(thumbnails.length > 0 ? { thumbnails } : {}),
    };

    set((state) => ({
      projects: [summary, ...state.projects.filter((item) => item.id !== summary.id)],
    }));

    return importedRecord.id;
  },

  deleteProject: (id) => {
    set((state) => ({
      projects: state.projects.filter((project) => project.id !== id),
      currentProjectId: state.currentProjectId === id ? null : state.currentProjectId,
      currentProject: state.currentProject?.id === id ? null : state.currentProject,
      isOpeningProject: false,
    }));

    persistProjectDelete(id);
  },

  renameProject: (id, name) => {
    const now = Date.now();

    set((state) => {
      const projects = state.projects.map((summary) =>
        summary.id === id
          ? {
              ...summary,
              name,
              updatedAt: now,
            }
          : summary
      );

      return {
        projects: projects.sort((a, b) => b.updatedAt - a.updatedAt),
        currentProject:
          state.currentProject?.id === id
            ? {
                ...state.currentProject,
                name,
                updatedAt: now,
              }
            : state.currentProject,
      };
    });

    const nextCurrentProject = get().currentProject?.id === id ? get().currentProject : null;
    if (nextCurrentProject) {
      persistProject(nextCurrentProject, { immediate: true });
      return;
    }

    void renameProjectRecord(id, name, now).catch((error) => {
      console.error('Failed to rename project record', error);
    });
  },

  openProject: (id) => {
    const reqSeq = ++openProjectRequestSeq;
    useCanvasStore.getState().closeImageViewer();
    const { currentProjectId, currentProject } = get();
    const shouldPersistCurrentProject =
      Boolean(currentProjectId && currentProject && currentProject.id === currentProjectId);
    const persistedCurrentProject = shouldPersistCurrentProject && currentProject
      ? snapshotCurrentCanvasProject(currentProject)
      : null;

    if (persistedCurrentProject) {
      persistProject(persistedCurrentProject, { immediate: true });
    }

    set((state) => ({
      isOpeningProject: true,
      ...(persistedCurrentProject
        ? {
            currentProject: persistedCurrentProject,
            projects: updateProjectSummary(state.projects, {
              id: persistedCurrentProject.id,
              name: persistedCurrentProject.name,
              createdAt: persistedCurrentProject.createdAt,
              updatedAt: persistedCurrentProject.updatedAt,
              nodeCount: persistedCurrentProject.nodeCount,
              ...(() => {
                const imagePool = (persistedCurrentProject as PersistedProject).imagePool;
                const thumbs = extractProjectThumbnails(persistedCurrentProject.nodes, imagePool);
                return thumbs.length > 0 ? { thumbnails: thumbs } : {};
              })(),
            }),
          }
        : {}),
    }));

    void (async () => {
      try {
        const record = await getProjectRecord(id);
        if (reqSeq !== openProjectRequestSeq) {
          return;
        }
        if (!record) {
          set({ isOpeningProject: false });
          return;
        }

        const project = fromProjectRecord(record);
        set((state) => ({
          currentProjectId: id,
          currentProject: project,
          isOpeningProject: false,
          projects: updateProjectSummary(state.projects, {
            id: project.id,
            name: project.name,
            createdAt: project.createdAt,
            updatedAt: project.updatedAt,
            nodeCount: project.nodeCount,
            ...(() => {
              const imagePool = (project as PersistedProject).imagePool;
              const thumbs = extractProjectThumbnails(project.nodes, imagePool);
              return thumbs.length > 0 ? { thumbnails: thumbs } : {};
            })(),
          }),
        }));
      } catch (error) {
        if (reqSeq !== openProjectRequestSeq) {
          return;
        }
        console.error('Failed to open project', error);
        set({ isOpeningProject: false });
      }
    })();
  },

  closeProject: () => {
    openProjectRequestSeq += 1;
    useCanvasStore.getState().closeImageViewer();
    const { currentProjectId, currentProject } = get();
    let persistedSummary: ProjectSummary | null = null;

    if (currentProjectId && currentProject && currentProject.id === currentProjectId) {
      const nextProject = snapshotCurrentCanvasProject(currentProject);

      persistedSummary = {
        id: nextProject.id,
        name: nextProject.name,
        createdAt: nextProject.createdAt,
        updatedAt: nextProject.updatedAt,
        nodeCount: nextProject.nodeCount,
        ...(() => {
          const imagePool = (nextProject as PersistedProject).imagePool;
          const thumbs = extractProjectThumbnails(nextProject.nodes, imagePool);
          return thumbs.length > 0 ? { thumbnails: thumbs } : {};
        })(),
      };
      persistProject(nextProject, { immediate: true });
    }

    set((state) => ({
      projects: persistedSummary
        ? updateProjectSummary(state.projects, persistedSummary)
        : state.projects,
      currentProjectId: null,
      currentProject: null,
      isOpeningProject: false,
    }));
  },

  getCurrentProject: () => {
    const { currentProjectId, currentProject } = get();
    if (!currentProjectId || !currentProject) {
      return null;
    }
    if (currentProject.id !== currentProjectId) {
      return null;
    }
    return currentProject;
  },

  saveCurrentProject: (nodes, edges, viewport, history) => {
    const { currentProjectId, currentProject } = get();
    if (!currentProjectId || !currentProject || currentProject.id !== currentProjectId) {
      return;
    }

    const nextViewport = viewport ?? currentProject.viewport ?? DEFAULT_VIEWPORT;
    const nextHistory = history ?? currentProject.history ?? createEmptyHistory();
    const nextNodeCount = nodes.length;

    const hasViewportChanged =
      currentProject.viewport.x !== nextViewport.x ||
      currentProject.viewport.y !== nextViewport.y ||
      currentProject.viewport.zoom !== nextViewport.zoom;
    const hasChanged =
      currentProject.nodes !== nodes ||
      currentProject.edges !== edges ||
      currentProject.history !== nextHistory ||
      currentProject.nodeCount !== nextNodeCount ||
      hasViewportChanged;
    if (!hasChanged) {
      return;
    }

    const nextProject: Project = {
      ...currentProject,
      nodes,
      edges,
      viewport: nextViewport,
      history: nextHistory,
      nodeCount: nextNodeCount,
      updatedAt: Date.now(),
    };

    set((state) => ({
      currentProject: nextProject,
      projects: updateProjectSummary(state.projects, {
        id: nextProject.id,
        name: nextProject.name,
        createdAt: nextProject.createdAt,
        updatedAt: nextProject.updatedAt,
        nodeCount: nextProject.nodeCount,
        ...(() => {
          const thumbs = extractProjectThumbnails(nodes, (currentProject as PersistedProject).imagePool);
          return thumbs.length > 0 ? { thumbnails: thumbs } : {};
        })(),
      }),
    }));
    persistProject(nextProject);
  },

  saveCurrentProjectViewport: (viewport) => {
    const { currentProjectId, currentProject } = get();
    if (!currentProjectId || !currentProject || currentProject.id !== currentProjectId) {
      return;
    }

    const nextViewport = normalizeViewport(viewport);
    const hasChanged = hasViewportMeaningfulDelta(currentProject.viewport, nextViewport);
    if (!hasChanged) {
      return;
    }

    const nextProject: Project = {
      ...currentProject,
      viewport: nextViewport,
    };

    set({ currentProject: nextProject });
    queueViewportUpsert(currentProjectId, nextViewport);
  },

  cancelPendingViewportPersist: () => {
    const currentProjectId = get().currentProjectId;
    if (!currentProjectId) {
      return;
    }
    clearQueuedViewportUpsert(currentProjectId);
  },
}));
