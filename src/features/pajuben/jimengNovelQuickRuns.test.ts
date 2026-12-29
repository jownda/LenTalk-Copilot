import { beforeEach, describe, expect, it, vi } from "vitest";

const addNode = vi.fn(() => "jimeng-script-node-1");
const addEdge = vi.fn();
const updateNodeData = vi.fn();
const findNodePosition = vi.fn(() => ({ x: 0, y: 0 }));

vi.mock("@/stores/canvasStore", () => ({
  useCanvasStore: {
    getState: () => ({ addNode, addEdge, updateNodeData, findNodePosition }),
  },
}));

const runJimengNovelExtract = vi.fn();
const cancelJimengNovelExtract = vi.fn(async () => true);
const onJimengNovelExtractProgress = vi.fn(async () => () => {});

vi.mock("@/commands/jimengNovelPajuben", () => ({
  runJimengNovelExtract: (...args: unknown[]) => runJimengNovelExtract(...(args as [])),
  cancelJimengNovelExtract: (...args: unknown[]) => cancelJimengNovelExtract(...(args as [])),
  onJimengNovelExtractProgress: (...args: unknown[]) =>
    onJimengNovelExtractProgress(...(args as [])),
  makeJimengNovelRunId: () => "jimeng-run-test",
}));

vi.mock("@/i18n", () => ({
  default: { t: (_key: string, fallback?: string, options?: { n?: number }) =>
    (fallback ?? "").replace("{{n}}", String(options?.n ?? "")) },
}));

import {
  cancelJimengNovelQuickRun,
  isJimengNovelQuickRunActive,
  startJimengNovelQuickRun,
  useJimengNovelQuickRuns,
} from "./jimengNovelQuickRuns";

const baseResult = {
  content: "# 即梦分集大纲\n\n第1集 ...",
  outputPath: "D:/剧集/剧本/第01集-即梦分集大纲.md",
  analysisMode: "analyze" as const,
  analysisText: "画面分析",
  transcriptText: "台词",
  transcriptPath: null,
  warnings: [],
  canvasUrl: null,
  logs: [],
  elapsedMs: 1000,
};

describe("jimengNovelQuickRuns", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useJimengNovelQuickRuns.setState({ runs: {} });
  });

  it("成功后落文本节点、连线并写回来源视频节点", async () => {
    runJimengNovelExtract.mockResolvedValue(baseResult);
    await startJimengNovelQuickRun({
      nodeId: "video-1",
      videoPath: "D:/剧集/第07集.mp4",
      episode: 7,
      request: {
        executable: "jimeng-novel",
        sourceVideo: "D:/剧集/第07集.mp4",
        videoAnalysis: "analyze",
        extractDialogue: true,
        outputType: "outline",
        episodeCount: 3,
      } as never,
    });

    expect(addNode).toHaveBeenCalledWith(
      "textAnnotationNode",
      { x: 0, y: 0 },
      { displayName: "即梦分集大纲", content: baseResult.content },
      expect.objectContaining({ width: expect.any(Number), height: expect.any(Number) }),
    );
    expect(addEdge).toHaveBeenCalledWith("video-1", "jimeng-script-node-1");
    expect(updateNodeData).toHaveBeenCalledWith("video-1", {
      pajubenExtractedAt: expect.any(Number),
      pajubenScriptEpisode: 7,
      pajubenEngine: "jimeng-novel",
    });
    const stored = useJimengNovelQuickRuns.getState().runs["video-1"];
    expect(stored.status).toBe("succeeded");
    expect(stored.result?.content).toBe(baseResult.content);
  });

  it("失败时只记原因, 不落节点", async () => {
    runJimengNovelExtract.mockRejectedValue(new Error("即梦短剧 CLI 尚未登录"));
    await startJimengNovelQuickRun({
      nodeId: "video-2",
      videoPath: "D:/剧集/第08集.mp4",
      episode: 8,
      request: {
        executable: "jimeng-novel",
        sourceVideo: "D:/剧集/第08集.mp4",
        videoAnalysis: "breakdown",
        extractDialogue: false,
        outputType: "episode",
        episodeNumber: 8,
      } as never,
    });

    expect(addNode).not.toHaveBeenCalled();
    expect(updateNodeData).not.toHaveBeenCalled();
    const stored = useJimengNovelQuickRuns.getState().runs["video-2"];
    expect(stored.status).toBe("failed");
    expect(stored.notice).toContain("尚未登录");
    expect(stored.logs.some((line) => line.includes("尚未登录"))).toBe(true);
  });

  it("活动状态判断与取消调用", async () => {
    runJimengNovelExtract.mockImplementation(() => new Promise(() => {}));
    void startJimengNovelQuickRun({
      nodeId: "video-3",
      videoPath: "D:/剧集/第09集.mp4",
      episode: 9,
      request: {
        executable: "jimeng-novel",
        sourceVideo: "D:/剧集/第09集.mp4",
        videoAnalysis: "analyze",
        extractDialogue: true,
        outputType: "outline",
        episodeCount: 2,
      } as never,
    });
    expect(isJimengNovelQuickRunActive(useJimengNovelQuickRuns.getState().runs["video-3"])).toBe(true);
    await cancelJimengNovelQuickRun("video-3");
    expect(cancelJimengNovelExtract).toHaveBeenCalledWith("jimeng-run-test");
  });
});