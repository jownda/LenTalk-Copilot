import { beforeEach, describe, expect, it, vi } from "vitest";

const updateNodeData = vi.fn();

vi.mock("@/stores/canvasStore", () => ({
  useCanvasStore: { getState: () => ({ updateNodeData }) },
}));
vi.mock("@/i18n", () => ({ default: { t: (key: string) => key } }));
vi.mock("@/features/canvas/application/textAiEdit", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/features/canvas/application/textAiEdit")>();
  return { ...actual, runTextAiEdit: vi.fn() };
});

import { runTextAiEdit } from "@/features/canvas/application/textAiEdit";
import { useTextAiEditStore } from "./textAiEditStore";

function startParams(nodeId: string, text: string, instruction: string) {
  return {
    nodeId,
    text,
    instruction,
    preserveMarkdown: true,
    baseUrl: "https://example.test",
    apiKey: "test",
    model: "text-model",
    modelLabel: "Test / text-model",
  };
}

describe("textAiEditStore multi-turn conversation", () => {
  beforeEach(() => {
    useTextAiEditStore.getState().clear();
    updateNodeData.mockReset();
    vi.mocked(runTextAiEdit).mockReset();
  });

  it("continues from the previous preview and sends prior instructions plus summaries", async () => {
    vi.mocked(runTextAiEdit)
      .mockResolvedValueOnce({ text: "第一版修改稿", assessment: "通顺", issues: [], changes: ["缩短第二段"] })
      .mockResolvedValueOnce({ text: "第二版修改稿", assessment: "更紧凑", issues: ["一处存疑"], changes: ["继续精简"] })
      .mockResolvedValueOnce({ text: "第三版修改稿", assessment: "更紧凑", issues: [], changes: ["收尾"] });

    const store = useTextAiEditStore.getState();
    await store.start(startParams("node-1", "原文", "第一轮：更紧凑"));

    const firstCall = vi.mocked(runTextAiEdit).mock.calls[0][0];
    expect(firstCall.text).toBe("原文");
    expect(firstCall.history).toEqual([]);

    await store.start(startParams("node-1", "原文", "第二轮：再简洁一点"));

    const secondCall = vi.mocked(runTextAiEdit).mock.calls[1][0];
    // 第二轮应基于第一版的修改稿继续改，而不是退回节点里还没应用的旧原文。
    expect(secondCall.text).toBe("第一版修改稿");
    expect(secondCall.history).toEqual([
      { role: "user", content: "第一轮：更紧凑" },
      { role: "assistant", content: "审校：通顺\n修改摘要：缩短第二段" },
    ]);

    await store.start(startParams("node-1", "原文", "第三轮：收尾"));
    const thirdCall = vi.mocked(runTextAiEdit).mock.calls[2][0];
    // 第三轮继续基于第二版修改稿，不会回到原稿或第一版。
    expect(thirdCall.text).toBe("第二版修改稿");

    const session = useTextAiEditStore.getState().sessions["node-1"];
    expect(session.status).toBe("done");
    expect(session.result?.text).toBe("第三版修改稿");
    expect(session.messages).toHaveLength(6);
    // 历史消息只存摘要，不在每轮里反复保存整篇正文，避免多轮记忆把内存撑大。
    expect(JSON.stringify(session.messages)).not.toContain("第一版修改稿");
    expect(JSON.stringify(session.messages)).not.toContain("第二版修改稿");
  });

  it("applies the latest preview and keeps the conversation memory for further edits", async () => {
    vi.mocked(runTextAiEdit)
      .mockResolvedValueOnce({ text: "应用到节点的文本", assessment: "通顺", issues: [], changes: ["改好了"] })
      .mockResolvedValueOnce({ text: "应用后的再次修改", assessment: "通顺", issues: [], changes: ["再改一次"] });

    const store = useTextAiEditStore.getState();
    await store.start(startParams("node-1", "旧文本", "改一下"));

    expect(store.apply("node-1")).toBe(true);
    expect(updateNodeData).toHaveBeenCalledWith("node-1", { content: "应用到节点的文本" });
    let session = useTextAiEditStore.getState().sessions["node-1"];
    expect(session.result).toBeNull();
    expect(session.messages).toHaveLength(2);

    await store.start(startParams("node-1", "应用到节点的文本", "继续改"));

    const secondCall = vi.mocked(runTextAiEdit).mock.calls[1][0];
    expect(secondCall.text).toBe("应用到节点的文本");
    expect(secondCall.history).toEqual([
      { role: "user", content: "改一下" },
      { role: "assistant", content: "审校：通顺\n修改摘要：改好了" },
    ]);
    session = useTextAiEditStore.getState().sessions["node-1"];
    expect(session.result?.text).toBe("应用后的再次修改");
  });

  it("undoes and redoes whole revision turns while keeping conversation context in sync", async () => {
    vi.mocked(runTextAiEdit)
      .mockResolvedValueOnce({ text: "第一版", assessment: "通顺", issues: [], changes: ["改一"] })
      .mockResolvedValueOnce({ text: "第二版", assessment: "通顺", issues: [], changes: ["改二"] })
      .mockResolvedValueOnce({ text: "分支版", assessment: "通顺", issues: [], changes: ["改三"] });

    const store = useTextAiEditStore.getState();
    await store.start(startParams("node-1", "原文", "第一轮"));
    await store.start(startParams("node-1", "原文", "第二轮"));

    expect(store.undo("node-1")).toBe(true);
    let session = useTextAiEditStore.getState().sessions["node-1"];
    expect(session.result?.text).toBe("第一版");
    expect(session.messages).toHaveLength(2);
    expect(session.future).toHaveLength(1);

    expect(store.undo("node-1")).toBe(true);
    session = useTextAiEditStore.getState().sessions["node-1"];
    expect(session.result).toBeNull();
    expect(session.messages).toHaveLength(0);
    expect(session.status).toBe("idle");
    expect(store.undo("node-1")).toBe(false);

    expect(store.redo("node-1")).toBe(true);
    session = useTextAiEditStore.getState().sessions["node-1"];
    expect(session.result?.text).toBe("第一版");
    expect(session.messages).toHaveLength(2);

    expect(store.redo("node-1")).toBe(true);
    session = useTextAiEditStore.getState().sessions["node-1"];
    expect(session.result?.text).toBe("第二版");
    expect(session.messages).toHaveLength(4);
    expect(store.redo("node-1")).toBe(false);

    // 撤销到第一版后继续提新要求：只带第一轮的上下文，并从第一版继续改，重做栈清空。
    expect(store.undo("node-1")).toBe(true);
    await store.start(startParams("node-1", "原文", "换个方向"));
    const branchCall = vi.mocked(runTextAiEdit).mock.calls[2][0];
    expect(branchCall.text).toBe("第一版");
    expect(branchCall.history).toEqual([
      { role: "user", content: "第一轮" },
      { role: "assistant", content: "审校：通顺\n修改摘要：改一" },
    ]);
    session = useTextAiEditStore.getState().sessions["node-1"];
    expect(session.result?.text).toBe("分支版");
    expect(session.future).toHaveLength(0);
  });

  it("keeps nodes independent and ignores a stale response after reset", async () => {
    let resolveFirst: (value: { text: string; assessment: string; issues: string[]; changes: string[] }) => void = () => {};
    vi.mocked(runTextAiEdit).mockImplementationOnce(
      () => new Promise((resolve) => { resolveFirst = resolve; }),
    );

    const first = useTextAiEditStore.getState().start(startParams("node-a", "A 原文", "改 A"));
    expect(useTextAiEditStore.getState().sessions["node-a"].status).toBe("running");

    useTextAiEditStore.getState().clear("node-a");
    expect(useTextAiEditStore.getState().sessions["node-a"]).toBeUndefined();

    resolveFirst?.({ text: "A 迟到结果", assessment: "", issues: [], changes: [] });
    await first;
    expect(useTextAiEditStore.getState().sessions["node-a"]).toBeUndefined();
  });

  it("tracks streamed progress while running and clears it when finished", async () => {
    let resolveEdit: (value: { text: string; assessment: string; issues: string[]; changes: string[] }) => void = () => {};
    vi.mocked(runTextAiEdit).mockImplementationOnce((params) => new Promise((resolve) => {
      params.onProgress?.({ chars: 128, elapsedMs: 1500 });
      resolveEdit = resolve;
    }));

    const pending = useTextAiEditStore.getState().start(startParams("node-progress", "原文", "改一下"));
    expect(useTextAiEditStore.getState().sessions["node-progress"].progress).toEqual({ chars: 128, elapsedMs: 1500 });

    resolveEdit({ text: "新稿", assessment: "通顺", issues: [], changes: ["改一下"] });
    await pending;
    expect(useTextAiEditStore.getState().sessions["node-progress"].progress).toBeNull();
  });

  it("cancels a running edit, aborts the request and restores the previous conversation", async () => {
    let resolveEdit: (value: { text: string; assessment: string; issues: string[]; changes: string[] }) => void = () => {};
    let signal: AbortSignal | undefined;
    vi.mocked(runTextAiEdit).mockImplementationOnce((params) => new Promise((resolve) => {
      signal = params.signal;
      resolveEdit = resolve;
    }));
    const params = startParams("node-cancel", "原文", "改一下");

    const pending = useTextAiEditStore.getState().start(params);
    expect(useTextAiEditStore.getState().sessions["node-cancel"].status).toBe("running");
    expect(useTextAiEditStore.getState().cancel("node-cancel")).toBe(true);
    expect(signal?.aborted).toBe(true);
    expect(useTextAiEditStore.getState().sessions["node-cancel"].status).toBe("idle");
    expect(useTextAiEditStore.getState().sessions["node-cancel"].messages).toEqual([]);
    expect(useTextAiEditStore.getState().sessions["node-cancel"].progress).toBeNull();

    resolveEdit({ text: "迟到结果", assessment: "", issues: [], changes: [] });
    await pending;
    expect(useTextAiEditStore.getState().sessions["node-cancel"].result).toBeNull();
    expect(useTextAiEditStore.getState().sessions["node-cancel"].messages).toEqual([]);
  });
});