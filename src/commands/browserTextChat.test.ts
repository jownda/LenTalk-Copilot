import { afterEach, describe, expect, it, vi } from "vitest";
vi.mock("@/i18n", () => ({ default: { t: (key: string) => key } }));
import { browserTextChat } from "./browserTextChat";

afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

describe("browser text chat", () => {
  it("returns complete text parts", async () => {
    const fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({ choices: [{
      message: { content: [{ text: "修改" }, { text: "完成" }] }, finish_reason: "stop",
    }] })));
    vi.stubGlobal("fetch", fetch);
    expect(await browserTextChat("https://example.test", "test", {})).toBe("修改完成");
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("rejects output limits and retains the request ID", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({ choices: [{
      message: { content: "partial" }, finish_reason: "length",
    }] }), { headers: { "x-request-id": "req-text" } })));
    await expect(browserTextChat("https://example.test", "test", {})).rejects.toThrow("finish_reason=length)；request_id=req-text");
  });

  it("keeps its deadline active after headers arrive without retrying", async () => {
    vi.useFakeTimers();
    const fetch = vi.fn().mockImplementation((_url, init: RequestInit) => Promise.resolve({
      headers: new Headers({ "x-request-id": "req-slow-body" }),
      text: () => new Promise((_resolve, reject) => init.signal?.addEventListener("abort", () => reject(new Error("aborted")))),
    }));
    vi.stubGlobal("fetch", fetch);
    const result = browserTextChat("https://example.test", "test", {});
    const assertion = expect(result).rejects.toThrow("textNodeEdit.aiRequestTimeout；request_id=req-slow-body");
    await vi.advanceTimersByTimeAsync(15 * 60 * 1000);
    await assertion;
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});
