import { chatCompletion } from "@/commands/ai";
import i18n from "@/i18n";

/**
 * 文本节点「AI 修改」的核心逻辑。
 *
 * 抽出来是因为这段要能在**弹窗关闭后继续跑**：任务状态由 `textAiEditStore` 持有，
 * 弹窗只是它的一个视图。放在这里，store 与弹窗都不必各自维护一份提示词。
 */

export interface AiEditSummary {
  assessment: string;
  issues: string[];
  changes: string[];
}

export interface AiEditResult extends AiEditSummary {
  text: string;
}

export interface AiEditHistoryTurn {
  role: "user" | "assistant";
  content: string;
}

/** 历史对话里真正发给模型的最小信息：用户当时的要求 + AI 当时的修改摘要。 */
export interface AiEditHistoryEntry {
  role: "user" | "assistant";
  content?: string;
  status?: "pending" | "done" | "error";
  summary?: AiEditSummary | null;
}

export const AI_EDIT_SYSTEM_PROMPT = `你是影视编剧和分镜连续性审校助手。你需要根据用户的自然语言要求修改一段文本，并对修改后的整段文本做逻辑审校。

这是一项多轮连续修改任务：
- 对话历史中的 user 是用户之前每一轮提出的修改要求，assistant 是当时返回的修改摘要。
- 当前用户消息里会给出「当前底稿」：第一轮是原始文本，后续轮次是上一版修改稿。请始终以当前底稿为唯一修改基础，后续轮次不要退回原始文本；除非用户明确要求撤回或改回，否则延续之前已确认的修改方向。
- 需要回应「刚才」「上一版」「再简洁一点」这类上下文指代。

审校必须检查：
1. 事件顺序、因果关系、时间线和人物身份是否前后一致。
2. 人物所在空间、相互位置、视线和朝向是否与动作及身体部位一致。例如医生与病人面对面时，病人说膝盖痛通常面向医生；如果说腰椎痛，需要明确病人转身背对医生或医生从背后检查，不能让文字同时表达两种冲突的朝向。
3. 场景转换、道具状态、动作主体和指代对象是否清楚。
4. 修改要求没有覆盖的事实、语气、Markdown 结构尽量保持不变。
发现逻辑、动作或朝向冲突时，必须优先在 text 中主动修复，让整段自洽；issues 只记录已修复的关键冲突或确实无法确认的事项，不能只指出问题而不修正文案。

只返回 JSON，不要使用 Markdown 代码围栏，格式必须是：
{"text":"修改后的完整文本","assessment":"通顺或存在问题","issues":["问题1"],"changes":["修改点1"]}
如果没有问题，issues 返回空数组。text 必须是完整文本，不能只返回改动片段。`;

function stripJsonFence(value: string): string {
  return value
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();
}

export function parseAiEditResult(raw: string): AiEditResult {
  const cleaned = stripJsonFence(raw);
  let parsed: Partial<AiEditResult> | null = null;
  try {
    parsed = JSON.parse(cleaned) as Partial<AiEditResult> | null;
  } catch {
    if (/^[{[]/.test(cleaned)) {
      throw new Error(i18n.t("textNodeEdit.aiInvalidResult"));
    }
    // Some compatible endpoints ignore the JSON instruction. Keep complete plain text usable.
    return { text: cleaned, assessment: "", issues: [], changes: [] };
  }
  if (parsed && typeof parsed.text === "string" && parsed.text.trim()) {
    return {
      text: parsed.text,
      assessment: typeof parsed.assessment === "string" ? parsed.assessment : "",
      issues: Array.isArray(parsed.issues)
        ? parsed.issues.filter((item): item is string => typeof item === "string")
        : [],
      changes: Array.isArray(parsed.changes)
        ? parsed.changes.filter((item): item is string => typeof item === "string")
        : [],
    };
  }
  throw new Error(i18n.t("textNodeEdit.aiInvalidResult"));
}

export function buildAiUserPrompt(
  text: string,
  instruction: string,
  preserveMarkdown: boolean,
  isFollowUp = false
): string {
  return [
    "请修改下面的文本。",
    `用户修改要求：${instruction.trim()}`,
    preserveMarkdown
      ? "请保留原有 Markdown 标记和段落结构。"
      : "可以根据语义调整段落结构，但不要添加无关内容。",
    "",
    isFollowUp
      ? "当前底稿（上一版修改稿，请在此基础上继续修改，不要退回原稿）："
      : "当前底稿（原始文本，请在此基础上修改）：",
    text,
  ].join("\n");
}

export function formatAiEditSummaryForHistory(summary: AiEditSummary): string {
  const parts: string[] = [];
  if (summary.assessment.trim()) parts.push(`审校：${summary.assessment.trim()}`);
  if (summary.changes.length > 0) parts.push(`修改摘要：${summary.changes.join("；")}`);
  if (summary.issues.length > 0) parts.push(`仍需留意：${summary.issues.join("；")}`);
  return parts.join("\n") || "已按该要求修改文本。";
}

/**
 * 把界面上的完整消息列表压成模型需要的上下文：
 * 只带已完成的轮次，且只带修改摘要——完整正文由最新文本承担，避免多轮反复携带整篇剧本。
 */
export function buildAiEditHistory(entries: readonly AiEditHistoryEntry[]): AiEditHistoryTurn[] {
  const history: AiEditHistoryTurn[] = [];
  for (const entry of entries) {
    if (entry.role === "user") {
      const content = (entry.content ?? "").trim();
      if (content) history.push({ role: "user", content });
      continue;
    }
    if (entry.status === "done" && entry.summary) {
      history.push({
        role: "assistant",
        content: formatAiEditSummaryForHistory(entry.summary),
      });
    }
  }
  return history;
}

export interface RunTextAiEditParams {
  baseUrl: string;
  apiKey: string;
  model: string;
  text: string;
  instruction: string;
  preserveMarkdown: boolean;
  emptyResultMessage: string;
  /** 之前的修改轮次，用于多轮连续修改；不含本轮。 */
  history?: AiEditHistoryTurn[];
  /** 模型流式生成时回报已输出字符数与已等待毫秒数，用于界面显示实时进度。 */
  onProgress?: (progress: { chars: number; elapsedMs: number }) => void;
  /** 取消本次生成。 */
  signal?: AbortSignal;
}

/**
 * 跑一次 AI 修改。不碰任何 React 状态 —— 调用方（store）自己决定怎么存结果，
 * 这样弹窗卸载也不会打断请求。
 */
export async function runTextAiEdit(params: RunTextAiEditParams): Promise<AiEditResult> {
  const history = params.history ?? [];
  const raw = await chatCompletion(params.baseUrl, params.apiKey, params.model, [
    { role: "system", content: AI_EDIT_SYSTEM_PROMPT },
    ...history,
    { role: "user", content: buildAiUserPrompt(params.text, params.instruction, params.preserveMarkdown, history.length > 0) },
  ], params.onProgress || params.signal ? { onProgress: params.onProgress, signal: params.signal } : undefined);
  const result = parseAiEditResult(raw);
  if (!result.text.trim()) {
    throw new Error(params.emptyResultMessage);
  }
  return result;
}