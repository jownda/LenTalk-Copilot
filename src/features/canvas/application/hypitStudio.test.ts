import { beforeEach, describe, expect, it, vi } from "vitest";
const mock = vi.hoisted(() => ({
  data: { projectPath: "D:/project with spaces", outputName: "final.video" } as Record<string, unknown>,
  execute: vi.fn(),
  addNode: vi.fn(() => "result"),
  addEdge: vi.fn(),
  persist: vi.fn(async (p: string) => p),
}));
vi.mock("@/commands/hypit", () => ({ hypitGateway: { execute: mock.execute } }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn() }));
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: vi.fn(), revealItemInDir: vi.fn() }));
vi.mock("./mediaPersistence", () => ({ persistVideoLocally: mock.persist }));
vi.mock("@/stores/canvasStore", () => ({
  useCanvasStore: {
    getState: () => ({
      nodes: [{ id: "studio", type: "hypitStudioNode", data: mock.data }],
      updateNodeData: (_id: string, patch: unknown) => Object.assign(mock.data, patch),
      addNode: mock.addNode,
      addEdge: mock.addEdge,
      findNodePosition: () => ({ x: 0, y: 0 }),
    }),
  },
}));
import { canStartHypit, executeHypitNode, hypitState } from "./hypitStudio";
import type { HypitStudioNodeData } from "../domain/canvasNodes";

beforeEach(() => {
  vi.clearAllMocks();
  mock.data = { projectPath: "D:/project with spaces", outputName: "final.video" };
});
describe("Hypit task lifecycle", () => {
  it("blocks duplicate clicks while submission is pending", async () => {
    let complete!: (value: unknown) => void;
    mock.execute.mockResolvedValueOnce({ ok: true }).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          complete = resolve;
        }),
    );
    const first = executeHypitNode("studio", "build");
    await vi.waitFor(() => expect(mock.execute).toHaveBeenCalledTimes(2));
    await expect(executeHypitNode("studio", "build")).rejects.toThrow("already in progress");
    complete({ build: { id: "b-1", work: { state: "working" }, result: { state: "open" } } });
    await first;
    expect(mock.data.buildId).toBe("b-1");
    expect(mock.execute.mock.calls.filter((call) => call[1] === "build")).toHaveLength(1);
  });
  it("retains the intent after transport loss and refuses replay after remount", async () => {
    mock.execute.mockResolvedValueOnce({ ok: true }).mockRejectedValueOnce(new Error("timeout"));
    await expect(executeHypitNode("studio", "build")).rejects.toThrow("timeout");
    expect(mock.data.requestId).toBeTruthy();
    expect(mock.data.buildState).toBe("unknown");
    await expect(executeHypitNode("studio", "build")).rejects.toThrow("already attempted");
    expect(mock.execute).toHaveBeenCalledTimes(2);
  });
  it("does not consider finished rendering ready until results are stored", () => {
    expect(hypitState({ id: "b", work: { state: "done", outcome: "complete" }, result: { state: "open" } })).toBe(
      "working",
    );
    expect(canStartHypit({ projectPath: "x", requestId: "r", buildState: "unknown" })).toBe(false);
  });
  it("queries a restored task without submitting and imports a video once", async () => {
    Object.assign(mock.data, { buildId: "b-1", requestId: "r-1", buildState: "working" });
    mock.execute
      .mockResolvedValueOnce({ build: { id: "b-1", result: { state: "complete" } } })
      .mockResolvedValue({ format: "hypit.cli-get@1", build: "b-1", path: "D:/result.mp4" });
    await executeHypitNode("studio", "status");
    expect(canStartHypit(mock.data as unknown as HypitStudioNodeData)).toBe(true);
    await executeHypitNode("studio", "get");
    await executeHypitNode("studio", "get");
    expect(mock.addNode).toHaveBeenCalledTimes(1);
    expect(mock.addNode.mock.calls[0]).toEqual(
      expect.arrayContaining([expect.objectContaining({ mediaType: "video", sourcePath: "D:/result.mp4" })]),
    );
    expect(mock.execute.mock.calls.some((call) => call[1] === "build")).toBe(false);
  });
});
