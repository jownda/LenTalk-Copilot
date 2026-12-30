import { describe, expect, it, vi } from "vitest";

vi.mock("@/commands/ai", () => ({ chatCompletion: vi.fn() }));
vi.mock("@/i18n", () => ({ default: { t: (key: string) => key } }));

import { chatCompletion } from "@/commands/ai";
import {
  buildAiEditHistory,
  parseAiEditResult,
  runTextAiEdit,
} from "./textAiEdit";

describe("text AI edit results", () => {
  it("builds compact multi-turn history with prior instructions and summaries only", () => {
    const history = buildAiEditHistory([
      { role: "user", content: "第一轮：更紧凑" },
      {
        role: "assistant",
        status: "done",
        summary: { assessment: "整体通顺", issues: ["一处朝向存疑"], changes: ["缩短第二段"] },
      },
      { role: "user", content: "第二轮失败的尝试" },
      { role: "assistant", status: "error", summary: null },
      { role: "user", content: "继续追问：再简洁一点" },
      { role: "assistant", status: "pending", summary: null },
    ]);

    expect(history).toEqual([
      { role: "user", content: "第一轮：更紧凑" },
      {
        role: "assistant",
        content: "审校：整体通顺\n修改摘要：缩短第二段\n仍需留意：一处朝向存疑",
      },
      { role: "user", content: "第二轮失败的尝试" },
      { role: "user", content: "继续追问：再简洁一点" },
    ]);
  });

  it("sends previous turns and the latest text to the model for continuous edits", async () => {
    vi.mocked(chatCompletion).mockReset();
    vi.mocked(chatCompletion).mockResolvedValueOnce(
      JSON.stringify({ text: "第二版", assessment: "通顺", issues: [], changes: ["再次精简"] }),
    );

    const result = await runTextAiEdit({
      baseUrl: "https://example.test",
      apiKey: "test",
      model: "text",
      text: "第一版",
      instruction: "再简洁一点",
      preserveMarkdown: true,
      emptyResultMessage: "empty",
      history: [
        { role: "user", content: "第一轮：更紧凑" },
        { role: "assistant", content: "修改摘要：缩短第二段" },
      ],
    });

    expect(result.text).toBe("第二版");
    const [, , , messages] = vi.mocked(chatCompletion).mock.calls[0];
    expect(messages.map((message) => message.role)).toEqual([
      "system",
      "user",
      "assistant",
      "user",
    ]);
    expect(messages[1].content).toBe("第一轮：更紧凑");
    expect(messages[2].content).toBe("修改摘要：缩短第二段");
    expect(messages[3].content).toContain("用户修改要求：再简洁一点");
    expect(messages[3].content).toContain("第一版");
    // 多轮后续轮次必须明确告诉模型：底稿是上一版修改稿，不能退回原稿。
    expect(messages[3].content).toContain("上一版修改稿");
    expect(messages[3].content).toContain("不要退回原稿");
  });

  it("labels the first turn as the original text when there is no history", async () => {
    vi.mocked(chatCompletion).mockReset();
    vi.mocked(chatCompletion).mockResolvedValueOnce(
      JSON.stringify({ text: "修改稿", assessment: "通顺", issues: [], changes: ["修改"] }),
    );
    await runTextAiEdit({
      baseUrl: "https://example.test",
      apiKey: "test",
      model: "text",
      text: "原始文本",
      instruction: "改一下",
      preserveMarkdown: true,
      emptyResultMessage: "empty",
    });
    const [, , , messages] = vi.mocked(chatCompletion).mock.calls[0];
    const lastPrompt = messages[messages.length - 1]?.content;
    expect(lastPrompt).toContain("原始文本");
    expect(lastPrompt).toContain("原始文本，请在此基础上修改");
    expect(lastPrompt).not.toContain("上一版修改稿");
  });
  it("parses a complete edited document and tolerates complete plain text", () => {
    expect(parseAiEditResult('```json\n{"text":"完整修改", "changes":["顺序", 42]}\n```'))
      .toEqual({ text: "完整修改", changes: ["顺序"], issues: [], assessment: "" });
    expect(parseAiEditResult("完整普通正文").text).toBe("完整普通正文");
  });

  it("rejects incomplete or missing structured text instead of offering raw JSON", () => {
    for (const raw of ['{"text":"半截', '{"assessment":"通顺"}', '{"text":""}', 'null', '[]']) {
      expect(() => parseAiEditResult(raw)).toThrow("textNodeEdit.aiInvalidResult");
    }
  });

  it("propagates transport interruption and does not request another generation", async () => {
    vi.mocked(chatCompletion).mockReset();
    vi.mocked(chatCompletion).mockRejectedValueOnce(new Error("request_id=req-interrupted"));
    await expect(runTextAiEdit({ baseUrl: "https://example.test", apiKey: "test", model: "text",
      text: "原文", instruction: "修改", preserveMarkdown: true, emptyResultMessage: "empty" }))
      .rejects.toThrow("request_id=req-interrupted");
    expect(chatCompletion).toHaveBeenCalledTimes(1);
  });
});
