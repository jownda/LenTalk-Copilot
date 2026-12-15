import { describe, expect, it, vi } from "vitest";

vi.mock("@/commands/ai", () => ({ chatCompletion: vi.fn() }));
vi.mock("@/i18n", () => ({ default: { t: (key: string) => key } }));

import { chatCompletion } from "@/commands/ai";
import { parseAiEditResult, runTextAiEdit } from "./textAiEdit";

describe("text AI edit results", () => {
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
    vi.mocked(chatCompletion).mockRejectedValueOnce(new Error("request_id=req-interrupted"));
    await expect(runTextAiEdit({ baseUrl: "https://example.test", apiKey: "test", model: "text",
      text: "原文", instruction: "修改", preserveMarkdown: true, emptyResultMessage: "empty" }))
      .rejects.toThrow("request_id=req-interrupted");
    expect(chatCompletion).toHaveBeenCalledTimes(1);
  });
});
