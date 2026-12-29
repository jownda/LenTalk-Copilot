import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { useCanvasStore } from "@/stores/canvasStore";
import { useProjectStore } from "@/stores/projectStore";

import {
  executeMcpCanvasTool,
  isMcpCanvasToolAllowed,
  MCP_ALLOWED_CANVAS_TOOLS,
} from "./mcpBridgeClient";

function resetStores() {
  useCanvasStore.setState({
    nodes: [],
    edges: [],
    routingRevision: 0,
    processingRevision: 0,
    inputGraphRevision: 0,
    selectedNodeId: null,
    activeToolDialog: null,
    history: { past: [], future: [] },
    dragHistorySnapshot: null,
    hoveredGroupId: null,
    flashGroupId: null,
    chargingGroupId: null,
    focusRequest: null,
  });
  useProjectStore.setState({ currentProjectId: null, currentProject: null });
}

describe("MCP 画布工具桥", () => {
  beforeEach(() => {
    resetStores();
    useProjectStore.setState({ currentProjectId: "project-1" });
  });

  afterEach(resetStores);

  it("只开放非破坏、非付费的画布工具", () => {
    expect(isMcpCanvasToolAllowed("canvas.create_node")).toBe(true);
    expect(isMcpCanvasToolAllowed("canvas.delete_node")).toBe(false);
    expect(isMcpCanvasToolAllowed("canvas.run_node")).toBe(false);
    expect(isMcpCanvasToolAllowed("canvas.run_nodes")).toBe(false);
    expect(MCP_ALLOWED_CANVAS_TOOLS).not.toContain("canvas.delete_node");
  });

  it("没有打开项目时明确拒绝，不偷偷改画布", () => {
    useProjectStore.setState({ currentProjectId: null });
    const result = executeMcpCanvasTool("canvas.create_node", { type: "uploadNode" });
    expect(result.ok).toBe(false);
    expect(result.errorCode).toBe("no_open_project");
    expect(result.message).toContain("没有打开的画布项目");
    expect(useCanvasStore.getState().nodes).toHaveLength(0);
  });

  it("拒绝通过 MCP 删除节点", () => {
    executeMcpCanvasTool("canvas.create_node", {
      type: "uploadNode",
      data: { displayName: "素材" },
    });
    const result = executeMcpCanvasTool("canvas.delete_node", { nodeName: "素材" });
    expect(result.ok).toBe(false);
    expect(result.errorCode).toBe("unsupported_tool");
    expect(useCanvasStore.getState().nodes).toHaveLength(1);
  });

  it("创建节点并回传节点名称，后续可按名称引用", () => {
    const created = executeMcpCanvasTool("canvas.create_node", {
      type: "textAnnotationNode",
      data: { displayName: "开篇文案", content: "第一行" },
    });
    expect(created.ok).toBe(true);
    expect((created.data as { nodeName: string }).nodeName).toBe("开篇文案");
    expect(useCanvasStore.getState().nodes).toHaveLength(1);
    expect(useCanvasStore.getState().nodes[0].data.content).toBe("第一行");

    const snapshot = executeMcpCanvasTool("canvas.get_snapshot");
    expect(snapshot.ok).toBe(true);
    const nodes = (snapshot.data as { nodes: Array<{ title: string }> }).nodes;
    expect(nodes.map((node) => node.title)).toContain("开篇文案");
  });

  it("支持更新节点与撤销", () => {
    executeMcpCanvasTool("canvas.create_node", {
      type: "imageNode",
      data: { displayName: "主视觉", prompt: "旧提示词" },
    });
    const updated = executeMcpCanvasTool("canvas.update_node", {
      nodeName: "主视觉",
      data: { prompt: "新提示词" },
    });
    expect(updated.ok).toBe(true);
    expect(useCanvasStore.getState().nodes[0].data.prompt).toBe("新提示词");

    const undone = executeMcpCanvasTool("canvas.undo");
    expect(undone.ok).toBe(true);
    expect(useCanvasStore.getState().nodes[0].data.prompt).toBe("旧提示词");
  });

  it("回传项目和完整正文，过滤内嵌图片且不修改原始引用", () => {
    const content = "第一场\n第二场 🎬".repeat(600);
    const refs = ["data:image/png;base64,ABC", "asset://local/ref.png"];
    executeMcpCanvasTool("canvas.create_node", {
      type: "cinematicStudioNode",
      data: { displayName: "工作室", prompt: content, studioReferenceImages: refs },
    });
    const snapshot = executeMcpCanvasTool("canvas.get_snapshot");
    expect(snapshot.data).toMatchObject({
      currentCanvas: { id: "project-1" },
      nodes: [{ data: { prompt: content, studioReferenceImages: [null, refs[1]] } }],
    });
    const node = useCanvasStore.getState().nodes[0];
    expect(node.data.studioReferenceImages).toEqual(["data:image/png;base64,ABC", refs[1]]);
    useCanvasStore.setState({ selectedNodeId: node.id });
    expect(executeMcpCanvasTool("canvas.get_selected_nodes").data).toMatchObject([
      { data: { studioReferenceImages: [null, refs[1]] } },
    ]);
  });

  it("按 ID 操作同名节点，拒绝错误的撤销参数", () => {
    const created = executeMcpCanvasTool("canvas.create_nodes", {
      nodes: ["一", "二"].map((content) => ({
        type: "textAnnotationNode", data: { displayName: "场景", content },
      })),
    });
    const { nodeIds } = created.data as { nodeIds: string[] };
    expect(executeMcpCanvasTool("canvas.update_node", {
      nodeName: nodeIds[1], data: { content: "第二场" },
    }).ok).toBe(true);
    expect(executeMcpCanvasTool("canvas.undo", []).ok).toBe(false);
    expect(useCanvasStore.getState().nodes.map((node) => node.data.content)).toEqual(["一", "第二场"]);
    expect(executeMcpCanvasTool("canvas.undo").ok).toBe(true);
    expect(useCanvasStore.getState().nodes[1].data.content).toBe("二");
  });

  it("工具参数不合法时返回可读错误", () => {
    const result = executeMcpCanvasTool("canvas.create_node", { type: "notANodeType" });
    expect(result.ok).toBe(false);
    expect(result.errorCode).toBe("invalid_arguments");
    expect(useCanvasStore.getState().nodes).toHaveLength(0);
  });
});
