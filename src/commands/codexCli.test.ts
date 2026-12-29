import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { useCodexCliStore } from "@/stores/codexCliStore";
import { connectCodex } from "@/features/settings/connectCodex";
import { getChatProviders, hasChatAccess } from "@/features/canvas/application/chatProviders";
import { CODEX_CHAT, CODEX_IMAGE, CODEX_PROVIDER } from "@/features/canvas/models/codex";
import { getImageModel, getModelProvider, isApiKeylessProvider, listImageModels } from "@/features/canvas/models";
import { isRemoteConfigured, resolveLenTalkChatModel } from "@/features/cinematicStudio/app/providers/aiSettings";
import { chatCompletion, generateImage, getGenerateImageJob, submitGenerateImageJob } from "./ai";
import { streamChat } from "@/features/agent/llmClient";
import i18n from "@/i18n";

vi.hoisted(() => {
  vi.stubGlobal("localStorage", { getItem: () => null, setItem: vi.fn(), removeItem: vi.fn() });
});

vi.mock("@tauri-apps/api/core", async (original) => ({
  ...await original<typeof import("@tauri-apps/api/core")>(),
  isTauri: vi.fn(() => false),
  invoke: vi.fn(),
}));

const request = {
  model: CODEX_IMAGE, prompt: "dawn", aspect_ratio: "3:2", size: "auto",
  reference_images: ["data:image/png;base64,abcd"], negative_prompt: "cars",
};

beforeEach(() => {
  vi.mocked(isTauri).mockReturnValue(true);
  vi.mocked(invoke).mockClear();
});

afterEach(() => {
  useCodexCliStore.getState().disconnect();
  vi.mocked(invoke).mockReset();
});

describe("Codex CLI", () => {
  it("only publishes models after connection and restores the image id even offline", async () => {
    expect(listImageModels().some((m) => m.id === CODEX_IMAGE)).toBe(false);
    vi.mocked(invoke).mockResolvedValueOnce(["model-a", "model-b"]);
    await connectCodex(" codex ");
    expect(invoke).toHaveBeenCalledWith("codex_cli_models", { executable: "codex" });
    const provider = getChatProviders().find((p) => p.id === CODEX_PROVIDER.id);
    expect(hasChatAccess(provider)).toBe(true);
    expect(provider?.apiKey).toBe("");
    expect(isRemoteConfigured(resolveLenTalkChatModel(CODEX_PROVIDER.id, "model-b"))).toBe(true);
    expect(getModelProvider(CODEX_PROVIDER.id)).toEqual(CODEX_PROVIDER);
    expect(isApiKeylessProvider(CODEX_PROVIDER.id)).toBe(true);
    expect(listImageModels().filter((m) => m.id === CODEX_IMAGE)).toHaveLength(1);
    useCodexCliStore.getState().disconnect();
    expect(getImageModel(CODEX_IMAGE).id).toBe(CODEX_IMAGE);
    await expect(generateImage(request)).rejects.toThrow(i18n.t("settings.codex.errors.disabled"));
    expect(invoke).toHaveBeenCalledTimes(1);
  });

  it("sends the selected model and ordered image parts without API keys", async () => {
    useCodexCliStore.getState().connect("codex", ["model-b"]);
    vi.mocked(invoke).mockResolvedValueOnce("OK");
    expect(await chatCompletion(CODEX_CHAT, "unused", "model-b", [
      { role: "system", content: "describe" },
      { role: "user", content: [{ type: "image_url", image_url: { url: request.reference_images[0] } }] },
    ])).toBe("OK");
    const payload = vi.mocked(invoke).mock.calls[0];
    expect(payload[0]).toBe("codex_cli_run");
    expect(payload[1]).toMatchObject({ request: {
      model: "model-b", image: false,
      input: [{ text: expect.stringContaining("describe") }, { type: "text" }, { type: "image", url: request.reference_images[0] }],
    } });
    expect(JSON.stringify(payload)).not.toContain("unused");
  });

  it("returns the saved image via the canvas job lifecycle", async () => {
    useCodexCliStore.getState().connect("codex", ["model-b"]);
    vi.mocked(invoke).mockResolvedValueOnce("output.png");
    const id = await submitGenerateImageJob(request);
    await vi.waitFor(async () => expect(await getGenerateImageJob(id)).toMatchObject({ status: "succeeded", result: "output.png" }));
    expect(invoke).toHaveBeenCalledWith("codex_cli_run", { request: expect.objectContaining({
      image: true, input: [{ type: "text", text: expect.stringContaining("Avoid: cars") }, { type: "image", url: request.reference_images[0] }],
    }) });
    expect(invoke).toHaveBeenCalledTimes(1);
  });

  it("ignores late agent replies after cancellation", async () => {
    useCodexCliStore.getState().connect("codex", ["model-b"]);
    const controller = new AbortController();
    const delta = vi.fn();
    let finish!: (value: string) => void;
    vi.mocked(invoke).mockReturnValueOnce(new Promise<string>((resolve) => { finish = resolve; }));
    const result = streamChat({
      settings: resolveLenTalkChatModel(CODEX_PROVIDER.id, "model-b"),
      messages: [{ role: "user", content: "Hello" }],
      signal: controller.signal,
      onDelta: delta,
    });
    controller.abort();
    await expect(result).rejects.toMatchObject({ name: "AbortError" });
    finish("late");
    await Promise.resolve();
    expect(delta).not.toHaveBeenCalled();
  });

  it.each(["quota", "noImage", "login"])("fails without paid fallback for %s", async (code) => {
    useCodexCliStore.getState().connect("codex", ["model-b"]);
    vi.mocked(invoke).mockRejectedValueOnce(code);
    const id = await submitGenerateImageJob(request);
    await vi.waitFor(async () => expect(await getGenerateImageJob(id)).toMatchObject({
      status: "failed", result: null, error: i18n.t(`settings.codex.errors.${code}`),
    }));
    expect(invoke).toHaveBeenCalledTimes(1);
  });
});
