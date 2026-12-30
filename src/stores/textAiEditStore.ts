import { create } from "zustand";
import i18n from "@/i18n";
import { useCanvasStore } from "@/stores/canvasStore";
import {
  buildAiEditHistory,
  runTextAiEdit,
  type AiEditResult,
  type AiEditSummary,
} from "@/features/canvas/application/textAiEdit";

/**
 * 文本节点「AI 修改」的多轮对话状态。
 *
 * 存在这里而不是弹窗的 useState 里，是为了让任务**脱离弹窗生命周期**：
 * 关掉窗口请求照样跑，重新点「AI 修改」能接着看对话与预览，直到用户点「应用修改」才写回节点。
 *
 * 每个文本节点各自保留一条连续对话（key 用 nodeId）。对话历史只给模型带
 * 「之前的修改要求 + 修改摘要」，完整正文始终以当前最新版本为准，避免多轮重复携带整篇剧本。
 */

export type TextAiEditStatus = "idle" | "running" | "done" | "error";

export interface TextAiEditMessage {
  id: string;
  role: "user" | "assistant";
  /** 用户消息是修改要求；助手消息不重复存整篇文本，只存摘要。 */
  content: string;
  status: "pending" | "done" | "error";
  summary?: AiEditSummary | null;
  error?: string | null;
  modelLabel?: string;
  createdAt: number;
}

interface TextAiEditSnapshot {
  messages: TextAiEditMessage[];
  result: AiEditResult | null;
}

/** 单个文本节点保留的撤销步数上限，避免多轮长剧本把内存越堆越大。 */
export const MAX_TEXT_AI_EDIT_HISTORY = 20;

export interface TextAiEditSession {
  nodeId: string;
  messages: TextAiEditMessage[];
  status: TextAiEditStatus;
  /** 正在生成的那条助手消息 id；用来丢弃过期的异步返回。 */
  pendingMessageId: string | null;
  /** 当前最新一版的完整修改稿（左侧预览用）；应用修改后清空。 */
  result: AiEditResult | null;
  /** 正在生成时的流式进度（已输出字符数 / 已等待毫秒数）。 */
  progress: { chars: number; elapsedMs: number } | null;
  error: string | null;
  modelLabel: string;
  startedAt: number | null;
  finishedAt: number | null;
  /** 对话式撤销/重做栈：保存「每轮开始前」的消息和预览稿。 */
  past: TextAiEditSnapshot[];
  future: TextAiEditSnapshot[];
}

interface TextAiEditStore {
  sessions: Record<string, TextAiEditSession>;
  start: (params: {
    nodeId: string;
    /** 节点当前正文；如果本轮已有预览稿，store 会接着在预览稿上继续改。 */
    text: string;
    instruction: string;
    preserveMarkdown: boolean;
    baseUrl: string;
    apiKey: string;
    model: string;
    modelLabel: string;
  }) => Promise<void>;
  /** 把最新预览写进节点内容，保留对话记忆并清空待应用预览。 */
  apply: (nodeId: string) => boolean;
  /** 撤销上一轮 AI 修改（连对话一起回退，保证上下文一致）。 */
  undo: (nodeId: string) => boolean;
  /** 继续重做刚撤销的一轮修改。 */
  redo: (nodeId: string) => boolean;
  /** 取消正在进行的 AI 修改，恢复到本轮开始前的对话和预览。 */
  cancel: (nodeId: string) => boolean;
  /** 放弃某个节点的对话（不写节点内容）；不传 nodeId 则清空全部。 */
  clear: (nodeId?: string) => void;
}

function makeMessageId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `msg-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

function emptySession(nodeId: string): TextAiEditSession {
  return {
    nodeId,
    messages: [],
    status: "idle",
    pendingMessageId: null,
    result: null,
    progress: null,
    error: null,
    modelLabel: "",
    startedAt: null,
    finishedAt: null,
    past: [],
    future: [],
  };
}

/** 每个节点当前正在跑的生成请求，用来在「取消生成」时中止它。 */
const activeRequests = new Map<string, AbortController>();

export const useTextAiEditStore = create<TextAiEditStore>((set, get) => ({
  sessions: {},

  start: async (params) => {
    const existing = get().sessions[params.nodeId] ?? emptySession(params.nodeId);
    if (existing.status === "running") return;

    const startedAt = Date.now();
    const pendingMessageId = makeMessageId();
    const controller = new AbortController();
    activeRequests.set(params.nodeId, controller);
    const workingText = existing.result?.text ?? params.text;
    const history = buildAiEditHistory(existing.messages);
    // 记下「这一轮开始前」的对话与预览稿，供撤销/重做整轮回退。
    const beforeSnapshot: TextAiEditSnapshot = {
      messages: existing.messages,
      result: existing.result,
    };
    const userMessage: TextAiEditMessage = {
      id: makeMessageId(),
      role: "user",
      content: params.instruction.trim(),
      status: "done",
      createdAt: startedAt,
    };
    const pendingMessage: TextAiEditMessage = {
      id: pendingMessageId,
      role: "assistant",
      content: "",
      status: "pending",
      summary: null,
      error: null,
      modelLabel: params.modelLabel,
      createdAt: startedAt,
    };

    set((state) => ({
      sessions: {
        ...state.sessions,
        [params.nodeId]: {
          ...existing,
          messages: [...existing.messages, userMessage, pendingMessage],
          status: "running",
          pendingMessageId,
          progress: null,
          error: null,
          modelLabel: params.modelLabel,
          startedAt,
          finishedAt: null,
          past: [...existing.past, beforeSnapshot].slice(-MAX_TEXT_AI_EDIT_HISTORY),
          future: [],
        },
      },
    }));

    const patchPending = (
      updater: (current: TextAiEditSession) => TextAiEditSession,
    ) => {
      set((state) => {
        const current = state.sessions[params.nodeId];
        if (!current || current.pendingMessageId !== pendingMessageId) return state;
        return {
          sessions: { ...state.sessions, [params.nodeId]: updater(current) },
        };
      });
    };

    try {
      const result = await runTextAiEdit({
        baseUrl: params.baseUrl,
        apiKey: params.apiKey,
        model: params.model,
        text: workingText,
        instruction: params.instruction,
        preserveMarkdown: params.preserveMarkdown,
        emptyResultMessage: i18n.t("textNodeEdit.aiEmptyResult"),
        history,
        onProgress: (progress) => {
          patchPending((current) => ({ ...current, progress }));
        },
        signal: controller.signal,
      });
      const { text, ...summary } = result;
      patchPending((current) => ({
        ...current,
        status: "done",
        pendingMessageId: null,
        progress: null,
        result,
        error: null,
        finishedAt: Date.now(),
        messages: current.messages.map((message) =>
          message.id === pendingMessageId
            ? { ...message, status: "done", summary, error: null }
            : message,
        ),
      }));
    } catch (caught) {
      const errorMessage = caught instanceof Error ? caught.message : String(caught);
      patchPending((current) => ({
        ...current,
        status: "error",
        pendingMessageId: null,
        progress: null,
        error: errorMessage,
        finishedAt: Date.now(),
        messages: current.messages.map((message) =>
          message.id === pendingMessageId
            ? { ...message, status: "error", error: errorMessage }
            : message,
        ),
      }));
    } finally {
      if (activeRequests.get(params.nodeId) === controller) {
        activeRequests.delete(params.nodeId);
      }
    }
  },

  apply: (nodeId) => {
    const session = get().sessions[nodeId];
    if (!session?.result) return false;
    useCanvasStore.getState().updateNodeData(nodeId, { content: session.result.text });
    set((state) => {
      const current = state.sessions[nodeId];
      if (!current?.result) return state;
      return {
        sessions: {
          ...state.sessions,
          [nodeId]: {
            ...current,
            result: null,
            status: "idle",
            error: null,
            // 应用后以写回节点的文本作为新起点，旧的预览撤销栈不再适用。
            past: [],
            future: [],
          },
        },
      };
    });
    return true;
  },

  undo: (nodeId) => {
    const session = get().sessions[nodeId];
    if (!session || session.status === "running" || session.past.length === 0) {
      return false;
    }
    const currentSnapshot: TextAiEditSnapshot = {
      messages: session.messages,
      result: session.result,
    };
    set((state) => {
      const current = state.sessions[nodeId];
      if (!current || current.status === "running" || current.past.length === 0) {
        return state;
      }
      const snapshot = current.past[current.past.length - 1];
      return {
        sessions: {
          ...state.sessions,
          [nodeId]: {
            ...current,
            messages: snapshot.messages,
            result: snapshot.result,
            status: snapshot.result ? "done" : "idle",
            error: null,
            pendingMessageId: null,
            past: current.past.slice(0, -1),
            future: [currentSnapshot, ...current.future].slice(0, MAX_TEXT_AI_EDIT_HISTORY),
          },
        },
      };
    });
    return true;
  },

  redo: (nodeId) => {
    const session = get().sessions[nodeId];
    if (!session || session.status === "running" || session.future.length === 0) {
      return false;
    }
    const currentSnapshot: TextAiEditSnapshot = {
      messages: session.messages,
      result: session.result,
    };
    set((state) => {
      const current = state.sessions[nodeId];
      if (!current || current.status === "running" || current.future.length === 0) {
        return state;
      }
      const snapshot = current.future[0];
      return {
        sessions: {
          ...state.sessions,
          [nodeId]: {
            ...current,
            messages: snapshot.messages,
            result: snapshot.result,
            status: snapshot.result ? "done" : "idle",
            error: null,
            pendingMessageId: null,
            past: [...current.past, currentSnapshot].slice(-MAX_TEXT_AI_EDIT_HISTORY),
            future: current.future.slice(1),
          },
        },
      };
    });
    return true;
  },

  cancel: (nodeId) => {
    const session = get().sessions[nodeId];
    if (!session || session.status !== "running") return false;
    activeRequests.get(nodeId)?.abort();
    activeRequests.delete(nodeId);
    set((state) => {
      const current = state.sessions[nodeId];
      if (!current || current.status !== "running") return state;
      const before = current.past[current.past.length - 1];
      return {
        sessions: {
          ...state.sessions,
          [nodeId]: {
            ...current,
            messages: before ? before.messages : current.messages,
            result: before ? before.result : current.result,
            status: before?.result ? "done" : "idle",
            pendingMessageId: null,
            progress: null,
            error: null,
            startedAt: null,
            finishedAt: null,
            past: before ? current.past.slice(0, -1) : current.past,
          },
        },
      };
    });
    return true;
  },

  clear: (nodeId) => {
    if (!nodeId) {
      for (const controller of activeRequests.values()) controller.abort();
      activeRequests.clear();
      set({ sessions: {} });
      return;
    }
    activeRequests.get(nodeId)?.abort();
    activeRequests.delete(nodeId);
    set((state) => {
      if (!state.sessions[nodeId]) return state;
      const sessions = { ...state.sessions };
      delete sessions[nodeId];
      return { sessions };
    });
  },
}));