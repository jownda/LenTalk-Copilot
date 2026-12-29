import { isTauri } from "@tauri-apps/api/core";

import { sendMcpToolResponse } from "@/commands/mcp";
import type { CanvasAgentNodeSummary, CanvasAgentSnapshot } from "@/features/agent/canvasContext";
import type { CanvasAgentToolName } from "@/features/agent/canvasTools";
import { canvasAgentTools } from "@/features/agent/canvasTools";
import { executeCanvasAgentCommand, type CanvasAgentToolResult } from "@/features/agent/commandExecutor";
import { useProjectStore } from "@/stores/projectStore";

/** 只接收基础命令。Rust 将 list_nodes 和 create_text_node 映射到已有命令。 */
export const MCP_ALLOWED_CANVAS_TOOLS = [
  "canvas.get_snapshot",
  "canvas.get_selected_nodes",
  "canvas.focus_node",
  "canvas.create_node",
  "canvas.create_nodes",
  "canvas.update_node",
  "canvas.move_node",
  "canvas.resize_node",
  "canvas.connect_nodes",
  "canvas.undo",
  "canvas.redo",
  "canvas.auto_layout",
] as const;

export type McpAllowedCanvasTool = (typeof MCP_ALLOWED_CANVAS_TOOLS)[number];

/** Rust 后端通过 Tauri 事件发来的工具调用请求。 */
export const MCP_TOOL_REQUEST_EVENT = "mcp-bridge://tool-call";

export interface McpToolRequest {
  requestId: string;
  name: string;
  arguments?: unknown;
}

export interface McpToolExecutionResult extends CanvasAgentToolResult {
  /** 失败时给 Agent 的稳定错误码，便于区分「没打开项目」和参数错误。 */
  errorCode?: "no_open_project" | "unsupported_tool" | "invalid_arguments" | "internal_error";
}

function isMcpAllowedCanvasTool(name: string): name is McpAllowedCanvasTool {
  return (MCP_ALLOWED_CANVAS_TOOLS as readonly string[]).includes(name);
}

export function isMcpCanvasToolAllowed(name: string): boolean {
  return isMcpAllowedCanvasTool(name);
}

// 在进入 Tauri IPC 之前移除内嵌媒体，保留引用顺序，不能改动 Store 里的原数组。
function withoutInlineMedia(node: CanvasAgentNodeSummary): CanvasAgentNodeSummary {
  const data = { ...node.data };
  const omit = (value: unknown) =>
    typeof value === "string" && value.startsWith("data:") ? null : value;
  for (const key of ["imageUrl", "inputImageUrl", "outputImageUrl", "studioReferenceImages", "studioReferenceAudio"]) {
    const value = data[key];
    if (value !== undefined) data[key] = Array.isArray(value) ? value.map(omit) : omit(value);
  }
  return { ...node, data };
}

/**
 * 执行一次来自 MCP 的工具调用。
 *
 * 与内置 Agent 的 `runCanvasToolCall` 不同：这里没有「用户点确认」的卡片，所以
 * 只允许白名单里的非破坏、非付费工具；删除节点 / 触发生成在入口处直接拒绝。
 */
export function executeMcpCanvasTool(
  name: string,
  args?: unknown,
): McpToolExecutionResult {
  if (!isMcpAllowedCanvasTool(name)) {
    return {
      ok: false,
      errorCode: "unsupported_tool",
      message: `MCP 暂不支持工具「${name}」。可用工具：${MCP_ALLOWED_CANVAS_TOOLS.join("、")}`,
    };
  }

  const { currentProjectId, currentProject } = useProjectStore.getState();
  if (!currentProjectId) {
    return {
      ok: false,
      errorCode: "no_open_project",
      message:
        "当前没有打开的画布项目。请先在 LenTalk 里打开一个项目（或新建项目），再让我操作画布。",
    };
  }

  const definition = Object.values(canvasAgentTools).find((tool) => tool.name === name);
  if (!definition) {
    return { ok: false, errorCode: "unsupported_tool", message: `未知画布工具：${name}` };
  }
  if ("requiresConfirmation" in definition && definition.requiresConfirmation) {
    return {
      ok: false,
      errorCode: "unsupported_tool",
      message: `工具「${name}」需要用户确认，MCP 不开放该操作。`,
    };
  }

  if (args !== undefined && (!args || typeof args !== "object" || Array.isArray(args))) {
    return { ok: false, errorCode: "invalid_arguments", message: "工具参数必须是 JSON 对象。" };
  }

  try {
    const result = executeCanvasAgentCommand({
      tool: name as CanvasAgentToolName,
      arguments: args ?? {},
    });
    if (!result.ok) return { ...result, errorCode: "invalid_arguments" };
    if (name === "canvas.get_snapshot") {
      const snapshot = result.data as CanvasAgentSnapshot;
      return {
        ...result,
        data: {
          ...snapshot,
          currentCanvas: { id: currentProjectId, name: currentProject?.name },
          nodes: snapshot.nodes.map(withoutInlineMedia),
        },
      };
    }
    if (name === "canvas.get_selected_nodes") {
      return { ...result, data: (result.data as CanvasAgentNodeSummary[]).map(withoutInlineMedia) };
    }
    return result;
  } catch (error) {
    return {
      ok: false,
      errorCode: "internal_error",
      message: `执行画布工具「${name}」时出错：${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

/** 处理一条 MCP 工具请求并把结果回传给 Rust 等待方。 */
export async function handleMcpToolRequest(request: McpToolRequest): Promise<void> {
  const result = executeMcpCanvasTool(request.name, request.arguments);
  await sendMcpToolResponse({
    requestId: request.requestId,
    ok: result.ok,
    message: result.message,
    data: result.data ?? (result.errorCode ? { errorCode: result.errorCode } : null),
  });
}

/**
 * 在应用最外层启动 MCP 工具桥监听。
 *
 * 返回取消监听的函数；非 Tauri 环境（浏览器预览、单测）下是空操作。
 */
export async function startMcpToolBridge(): Promise<() => void> {
  if (!isTauri()) return () => {};

  const { listen } = await import("@tauri-apps/api/event");
  return listen<McpToolRequest>(MCP_TOOL_REQUEST_EVENT, (event) => {
    const payload = event.payload;
    if (!payload || typeof payload.requestId !== "string") return;
    void handleMcpToolRequest(payload).catch((error) => {
      console.warn("[mcp] 回传工具结果失败", error);
    });
  });
}
