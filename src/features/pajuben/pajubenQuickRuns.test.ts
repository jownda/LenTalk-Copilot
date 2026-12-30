import { beforeEach, describe, expect, it, vi } from "vitest";

const watcherHandlers = vi.hoisted(() => ({
  log: null as ((payload: unknown) => void) | null,
  progress: null as ((payload: unknown) => void) | null,
  finish: null as ((payload: unknown) => void) | null,
}));

const addNode = vi.fn(() => "script-node-1");
const addEdge = vi.fn();
const updateNodeData = vi.fn();
const findNodePosition = vi.fn(() => ({ x: 0, y: 0 }));

vi.mock("@/stores/canvasStore", () => ({
  useCanvasStore: {
    getState: () => ({ addNode, addEdge, updateNodeData, findNodePosition }),
  },
}));

const readPajubenScript = vi.fn(async () => "# 第1集\n\n△【00:01】中景｜推门\n\n角色表\n张三");

vi.mock("@/commands/pajuben", () => ({
  readPajubenScript: (...args: unknown[]) => readPajubenScript(...(args as [])),
  onPajubenLog: vi.fn(async (handler: (payload: unknown) => void) => {
    watcherHandlers.log = handler;
    return () => {};
  }),
  onPajubenProgress: vi.fn(async (handler: (payload: unknown) => void) => {
    watcherHandlers.progress = handler;
    return () => {};
  }),
  onPajubenFinish: vi.fn(async (handler: (payload: unknown) => void) => {
    watcherHandlers.finish = handler;
    return () => {};
  }),
}));

vi.mock("@/i18n", () => ({
  default: { t: (key: string, fallback?: string) => fallback ?? key },
}));

import {
  finishRun,
  hasPajubenScript,
  isQuickRunActive,
  makePajubenRunId,
  pajubenScriptEpisodeOf,
  usePajubenQuickRuns,
} from "./pajubenQuickRuns";

describe("hasPajubenScript / pajubenScriptEpisodeOf", () => {
  it("没有标记过就是没扒过", () => {
    expect(hasPajubenScript({})).toBe(false);
    expect(hasPajubenScript(null)).toBe(false);
    expect(hasPajubenScript(undefined)).toBe(false);
    expect(pajubenScriptEpisodeOf({})).toBeNull();
  });

  it("有合法时间戳才算扒过, 脏值一律当没扒过", () => {
    expect(hasPajubenScript({ pajubenExtractedAt: 1_763_000_000_000 })).toBe(true);
    expect(hasPajubenScript({ pajubenExtractedAt: 0 })).toBe(false);
    expect(hasPajubenScript({ pajubenExtractedAt: "1763000000000" })).toBe(false);
    expect(hasPajubenScript({ pajubenExtractedAt: Number.NaN })).toBe(false);
  });

  it("集号只认正整数", () => {
    expect(pajubenScriptEpisodeOf({ pajubenScriptEpisode: 3 })).toBe(3);
    expect(pajubenScriptEpisodeOf({ pajubenScriptEpisode: 0 })).toBeNull();
    expect(pajubenScriptEpisodeOf({ pajubenScriptEpisode: -2 })).toBeNull();
    expect(pajubenScriptEpisodeOf({ pajubenScriptEpisode: "3" })).toBeNull();
  });
});

describe("isQuickRunActive", () => {
  const run = (status: string) => ({ status }) as never;

  it("准备与运行中都算活跃, 完成和失败不算", () => {
    expect(isQuickRunActive(run("preparing"))).toBe(true);
    expect(isQuickRunActive(run("running"))).toBe(true);
    expect(isQuickRunActive(run("succeeded"))).toBe(false);
    expect(isQuickRunActive(run("failed"))).toBe(false);
    expect(isQuickRunActive(undefined)).toBe(false);
  });
});

describe("finishRun", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    usePajubenQuickRuns.setState({ runs: {} });
  });

  it("成功后把「已扒过」写回视频节点, 供按钮切成「重新生成」", async () => {
    usePajubenQuickRuns.getState().start({
      nodeId: "video-1",
      videoPath: "D:/剧集/第07集.mp4",
      episode: 7,
      statusText: "准备中…",
    });

    await finishRun("video-1", true, "");

    expect(addNode).toHaveBeenCalledTimes(1);
    expect(addEdge).toHaveBeenCalledWith("video-1", "script-node-1");
    // 关键：没有这个标记, 工具栏永远显示「扒视频」, 再点还是走缓存命中那条路。
    expect(updateNodeData).toHaveBeenCalledWith("video-1", {
      pajubenExtractedAt: expect.any(Number),
      pajubenScriptEpisode: 7,
    });
    expect(usePajubenQuickRuns.getState().runs["video-1"].status).toBe("succeeded");
  });

  it("失败只记原因, 不落节点也不写「已扒过」", async () => {
    usePajubenQuickRuns.getState().start({
      nodeId: "video-2",
      videoPath: "D:/剧集/第08集.mp4",
      episode: 8,
      statusText: "准备中…",
    });

    await finishRun("video-2", false, "网络中断");

    expect(addNode).not.toHaveBeenCalled();
    expect(updateNodeData).not.toHaveBeenCalled();
    const stored = usePajubenQuickRuns.getState().runs["video-2"];
    expect(stored.status).toBe("failed");
    expect(stored.notice).toBe("网络中断");
  });

  it("多个视频节点可同时运行，完成一个不影响另一个", async () => {
    const store = usePajubenQuickRuns.getState();
    store.start({
      nodeId: "video-a",
      runId: "pajuben-a",
      videoPath: "D:/素材/a.mp4",
      outputDir: "D:/素材/剧本/a",
      episode: 1,
      statusText: "准备中…",
    });
    store.start({
      nodeId: "video-b",
      runId: "pajuben-b",
      videoPath: "D:/素材/b.mp4",
      outputDir: "D:/素材/剧本/b",
      episode: 1,
      statusText: "准备中…",
    });

    expect(isQuickRunActive(usePajubenQuickRuns.getState().runs["video-a"])).toBe(true);
    expect(isQuickRunActive(usePajubenQuickRuns.getState().runs["video-b"])).toBe(true);

    await finishRun("video-a", true, "");

    expect(readPajubenScript).toHaveBeenCalledWith({
      target: "D:/素材/a.mp4",
      outputDir: "D:/素材/剧本/a",
      episode: 1,
    });
    expect(addEdge).toHaveBeenCalledWith("video-a", "script-node-1");
    expect(usePajubenQuickRuns.getState().runs["video-a"].status).toBe("succeeded");
    expect(isQuickRunActive(usePajubenQuickRuns.getState().runs["video-b"])).toBe(true);
  });

  it("预分配 runId 后绑定不会把已完成状态改回运行中", () => {
    const store = usePajubenQuickRuns.getState();
    const runId = makePajubenRunId();
    store.start({
      nodeId: "video-c",
      runId,
      videoPath: "D:/素材/c.mp4",
      episode: 1,
      statusText: "准备中…",
    });
    expect(usePajubenQuickRuns.getState().runs["video-c"].runId).toBe(runId);

    store.bindRunId("video-c", runId);
    expect(usePajubenQuickRuns.getState().runs["video-c"].status).toBe("running");

    usePajubenQuickRuns.setState((state) => ({
      runs: { ...state.runs, "video-c": { ...state.runs["video-c"], status: "succeeded" } },
    }));
    store.bindRunId("video-c", runId);
    expect(usePajubenQuickRuns.getState().runs["video-c"].status).toBe("succeeded");
  });

  it("并发任务按 runId 路由进度与完成事件，不会串到其它节点", async () => {
    const store = usePajubenQuickRuns.getState();
    store.start({
      nodeId: "video-x",
      runId: "pajuben-x",
      videoPath: "D:/素材/x.mp4",
      episode: 1,
      statusText: "准备中…",
    });
    store.start({
      nodeId: "video-y",
      runId: "pajuben-y",
      videoPath: "D:/素材/y.mp4",
      outputDir: "D:/素材/剧本/y",
      episode: 1,
      statusText: "准备中…",
    });
    store.bindRunId("video-y", "pajuben-y");
    store.bindRunId("video-x", "pajuben-x");

    watcherHandlers.progress?.({
      runId: "pajuben-y",
      kind: "episode",
      episode: 1,
      done: null,
      total: null,
      percent: 42,
      text: "识别中",
    });

    expect(usePajubenQuickRuns.getState().runs["video-y"].percent).toBe(42);
    expect(usePajubenQuickRuns.getState().runs["video-y"].status).toBe("running");
    expect(usePajubenQuickRuns.getState().runs["video-x"].percent).toBe(0);

    watcherHandlers.finish?.({
      runId: "pajuben-y",
      success: true,
      cancelled: false,
      code: 0,
      message: "",
    });

    await vi.waitFor(() => {
      expect(usePajubenQuickRuns.getState().runs["video-y"].status).toBe("succeeded");
    });
    expect(addEdge).toHaveBeenCalledWith("video-y", "script-node-1");
    expect(isQuickRunActive(usePajubenQuickRuns.getState().runs["video-x"])).toBe(true);
  });
});
