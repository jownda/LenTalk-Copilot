// ---------------------------------------------------------------------------
// 画布「扒视频」→「即梦扒剧本」的后台运行登记表。
//
// 与 pajubenQuickRuns 同样的思路：任务跑在模块级 store 里，弹窗关掉也不影响；
// 完成后自动在视频节点右侧新增文本节点，并记回来源视频节点。
// ---------------------------------------------------------------------------

import { create } from "zustand";

import i18n from "@/i18n";
import { useCanvasStore } from "@/stores/canvasStore";
import { CANVAS_NODE_TYPES } from "@/features/canvas/domain/canvasNodes";
import {
  cancelJimengNovelExtract,
  makeJimengNovelRunId,
  onJimengNovelExtractProgress,
  runJimengNovelExtract,
  type JimengNovelExtractRequest,
  type JimengNovelExtractResult,
} from "@/commands/jimengNovelPajuben";

import { SCRIPT_NODE_HEIGHT, SCRIPT_NODE_WIDTH } from "./pajubenQuickRuns";

export type JimengNovelQuickStatus = "preparing" | "running" | "succeeded" | "failed";

export interface JimengNovelQuickRun {
  nodeId: string;
  runId: string;
  status: JimengNovelQuickStatus;
  percent: number;
  statusText: string;
  startedAt: number;
  notice: string | null;
  logs: string[];
  videoPath: string;
  episode: number;
  result: JimengNovelExtractResult | null;
}

interface JimengNovelQuickRunStore {
  runs: Record<string, JimengNovelQuickRun>;
  clear: (nodeId: string) => void;
}

export const useJimengNovelQuickRuns = create<JimengNovelQuickRunStore>((set) => ({
  runs: {},
  clear: (nodeId) =>
    set((state) => {
      const next = { ...state.runs };
      delete next[nodeId];
      return { runs: next };
    }),
}));

export function isJimengNovelQuickRunActive(run: JimengNovelQuickRun | undefined): boolean {
  return run?.status === "preparing" || run?.status === "running";
}

function updateRun(nodeId: string, patch: Partial<JimengNovelQuickRun>): void {
  useJimengNovelQuickRuns.setState((state) => {
    const current = state.runs[nodeId];
    if (!current) return state;
    return { runs: { ...state.runs, [nodeId]: { ...current, ...patch } } };
  });
}

function appendRunLog(nodeId: string, line: string): void {
  useJimengNovelQuickRuns.setState((state) => {
    const current = state.runs[nodeId];
    if (!current) return state;
    const next = [...current.logs, line];
    return {
      runs: {
        ...state.runs,
        [nodeId]: { ...current, logs: next.length > 40 ? next.slice(next.length - 40) : next },
      },
    };
  });
}

/** 启动一次即梦扒剧本的快速流程；返回 Promise 方便弹窗处理需要等待的动作。 */
export async function startJimengNovelQuickRun(params: {
  nodeId: string;
  videoPath: string;
  episode: number;
  request: Omit<JimengNovelExtractRequest, "runId" | "nodeId">;
}): Promise<void> {
  ensureWatchers();
  const runId = makeJimengNovelRunId();
  useJimengNovelQuickRuns.setState((state) => ({
    runs: {
      ...state.runs,
      [params.nodeId]: {
        nodeId: params.nodeId,
        runId,
        status: "preparing",
        percent: 0,
        statusText: i18n.t("pajuben.jimeng.quickPreparing", "正在准备即梦扒剧本…"),
        startedAt: Date.now(),
        notice: null,
        logs: [],
        videoPath: params.videoPath,
        episode: params.episode,
        result: null,
      },
    },
  }));
  try {
    const result = await runJimengNovelExtract({ ...params.request, runId });
    const canvas = useCanvasStore.getState();
    const displayName =
      params.request.outputType === "outline"
        ? i18n.t("pajuben.jimeng.quickOutlineNode", "即梦分集大纲")
        : i18n.t("pajuben.jimeng.quickEpisodeNode", "第 {{n}} 集 即梦剧本", { n: params.episode });
    const scriptNodeId = canvas.addNode(
      CANVAS_NODE_TYPES.textAnnotation,
      canvas.findNodePosition(params.nodeId, SCRIPT_NODE_WIDTH, SCRIPT_NODE_HEIGHT),
      { displayName, content: result.content },
      { width: SCRIPT_NODE_WIDTH, height: SCRIPT_NODE_HEIGHT },
    );
    canvas.addEdge(params.nodeId, scriptNodeId);
    canvas.updateNodeData(params.nodeId, {
      pajubenExtractedAt: Date.now(),
      pajubenScriptEpisode: params.episode,
      pajubenEngine: "jimeng-novel",
    });
    updateRun(params.nodeId, {
      status: "succeeded",
      percent: 100,
      statusText: "",
      notice: null,
      result,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    updateRun(params.nodeId, { status: "failed", notice: message });
    appendRunLog(params.nodeId, `✗ ${message}`);
  }
}

export async function cancelJimengNovelQuickRun(nodeId: string): Promise<boolean> {
  const run = useJimengNovelQuickRuns.getState().runs[nodeId];
  if (!run) return false;
  return await cancelJimengNovelExtract(run.runId);
}

let watchersInstalled = false;

function ensureWatchers(): void {
  if (watchersInstalled) return;
  watchersInstalled = true;
  void onJimengNovelExtractProgress((payload) => {
    const runs = useJimengNovelQuickRuns.getState().runs;
    const hit = Object.values(runs).find((run) => run.runId === payload.runId);
    if (!hit) return;
    if (payload.log) appendRunLog(hit.nodeId, payload.isError ? `✗ ${payload.log}` : payload.log);
    if (payload.stage === "stage" && payload.text) {
      updateRun(hit.nodeId, {
        status: "running",
        statusText: payload.text,
        ...(payload.percent > 0 ? { percent: Math.min(100, payload.percent) } : {}),
      });
      appendRunLog(hit.nodeId, payload.text);
    } else if (payload.percent > 0) {
      updateRun(hit.nodeId, {
        status: "running",
        percent: Math.min(100, payload.percent),
      });
    } else if (payload.log) {
      updateRun(hit.nodeId, { status: "running" });
    }
  });
}