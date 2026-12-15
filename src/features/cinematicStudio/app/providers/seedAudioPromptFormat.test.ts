import { afterEach, describe, expect, it, vi } from "vitest";
import apiRules from "../../../../../docs/skills/seedaudio1.5-prompt/references/api-rules.md?raw";
import soundWritingGuide from "../../../../../docs/skills/seedaudio1.5-prompt/references/sound-writing-guide.md?raw";
import troubleshooting from "../../../../../docs/skills/seedaudio1.5-prompt/references/troubleshooting.md?raw";
import { seedaudio15 } from "../../../agent/skills/seedaudio-1-5";
import { generateQuickPrompt, isQuickPromptResultComplete } from "./ai";
import { buildQuickPromptRequest, type QuickPromptInput } from "./quickPromptAgent";
import { DEFAULT_QUICK_PROMPT_FORMAT, findQuickPromptFormat } from "./quickPromptFormats";
import type { AISettings } from "./aiSettings";

const format = findQuickPromptFormat("seedaudio-1.5");
const brief: QuickPromptInput = {
  style: "",
  synopsis: '轻声说：“Wait... 等等！@Audio2，别走。” 然后停顿，无配乐。',
  sceneAssets: [],
  characterAssets: [],
};
const settings: AISettings = { provider: "test", baseUrl: "https://example.invalid/v1", model: "test", apiKey: "test", reasoningEffort: "" };
const response = (content: string) => new Response(JSON.stringify({ choices: [{ message: { content }, finish_reason: "stop" }] }), {
  headers: { "Content-Type": "application/json" },
});

afterEach(() => vi.unstubAllGlobals());

describe("SeedAudio 1.5 format", () => {
  it("registers the audio format while retaining the existing default", () => {
    expect(format.id).toBe("seedaudio-1.5");
    expect(format.outputKind).toBe("audio");
    expect(DEFAULT_QUICK_PROMPT_FORMAT).toBe("seedance-2.5");
    expect(findQuickPromptFormat("missing").id).toBe(DEFAULT_QUICK_PROMPT_FORMAT);
  });

  it("loads all three complete reference files at runtime", () => {
    const system = format.buildSystem({ outputLanguage: "Chinese", locale: "zh" });
    expect(system).toContain(seedaudio15.rules);
    for (const [file, text] of [["api-rules.md", apiRules], ["sound-writing-guide.md", soundWritingGuide], ["troubleshooting.md", troubleshooting]]) {
      const source = text.replace(/^\uFEFF/, "").trim();
      expect(system).toContain(`附录：references/${file}`);
      expect(system).toContain(source);
    }
    expect(system).toContain("台词保真");
    expect(system).toContain("时间编排须有授权");
    expect(system).toContain("待确认");
  });

  it("preserves mixed-language dialogue and does not impose a video template", () => {
    const request = buildQuickPromptRequest(brief, "en", format.id);
    expect(request.user).toContain(brief.synopsis);
    expect(request.user).not.toContain("Use only the applicable final-prompt sections");
    expect(request.user).not.toContain("ACTIVE REFERENCES");
    expect(request.user).not.toContain("VOICE LOCK REFERENCES");
    expect(request.system).toContain("the UI language does not authorize translation");
    expect(request.system).toContain("A total duration alone does not authorize a timestamp timeline");
  });

  it("keeps the manual's timeline authorisation rule when the user did not opt in", () => {
    const request = buildQuickPromptRequest(brief, "zh", format.id);
    expect(request.system).toContain("A total duration alone does not authorize a timestamp timeline");
    expect(request.system).not.toContain("TIME AUTHORIZATION");
    expect(request.user).not.toContain("TIME AUTHORIZATION");
  });

  it("authorises a timestamp timeline only when the node switch is on", () => {
    const request = buildQuickPromptRequest({ ...brief, audioTimelineAuthorized: true }, "zh", format.id);
    // 授权后那条禁令必须被替换掉，否则模型会拿到互相矛盾的两句
    expect(request.system).not.toContain("A total duration alone does not authorize a timestamp timeline");
    expect(request.system).toContain("TIME AUTHORIZATION");
    expect(request.system).toContain("[0.0-1.6s]");
    expect(request.user).toContain("TIME AUTHORIZATION");
  });

  it("uses supplied asset descriptions as persona and demands per-line emotion", () => {
    const request = buildQuickPromptRequest(
      {
        ...brief,
        characterAssets: [{ id: "doctor", name: "藏医", mediaType: "image", referenceIndex: 1, description: "60岁上下男性，声线偏低偏沙哑" }],
        characterProfiles: [{ id: "doctor", name: "藏医", voiceLock: "低音、慢速、轻微西北口音" }],
      },
      "zh",
      format.id,
    );
    // 人设：允许用用户提供的描述/声音锁，但禁止凭台词猜
    expect(request.system).toContain("CHARACTER PERSONA");
    expect(request.system).toContain("user-supplied persona facts");
    // 情绪：逐句写足表演层，不接受只给一个语气词
    expect(request.system).toContain("EMOTION IS THE PRIORITY");
    expect(request.system).toContain("a single vague tag");
    // 素材描述与声音锁确实进了 user 消息
    expect(request.user).toContain("60岁上下男性");
    expect(request.user).toContain("轻微西北口音");
  });

  it("keeps character, scene and prop audio numbers/roles without voice-face binding", () => {    const request = buildQuickPromptRequest({
      ...brief,
      sceneAssets: [{ id: "rain", name: "雨声", mediaType: "audio", referenceIndex: 4 }],
      characterAssets: [{ id: "speaker", name: "甲", mediaType: "audio", referenceIndex: 2 }],
      props: [{ id: "bell", name: "铃声", mediaType: "audio", referenceIndex: 6 }],
      staging: { locations: [{ locationName: "楼下" }, { locationName: "楼上" }] },
    }, "zh", format.id);
    for (const index of [4, 2, 6]) expect(request.user).toContain(`@音频${index}`);
    expect(request.user).not.toContain("@音频1");
    expect(request.user).toContain('"role": "scene"');
    expect(request.user).toContain('"role": "character"');
    expect(request.user).toContain('"role": "prop"');
    expect(request.user).not.toContain("唯一人声参考");
    expect(request.user).not.toContain("跨地点用硬切");
  });

  it("does not invent numbered references for unavailable assets", () => {
    const request = buildQuickPromptRequest({ ...brief, characterAssets: [{ id: "no-source", name: "甲", mediaType: "audio" }] }, "zh", format.id);
    expect(request.user).not.toContain("@音频1");
  });

  it.each(["雨声渐弱。", "我会回来。", "I will return.", "说话者轻声说：‘你好。’", "问题：说话人映射不明。建议先确认。建议提示词（待确认）：【待补：角色对应音频编号】"]) (
    "accepts short finished prompts or explicit pending candidates: %s", (text) => {
      expect(isQuickPromptResultComplete(text, format)).toBe(true);
    },
  );

  it.each(["", " \n ", "我将把需求优化成音频提示词。", "I will create an audio prompt."]) (
    "rejects empty or preface-only results: %s", (text) => {
      expect(isQuickPromptResultComplete(text, format)).toBe(false);
    },
  );

  it("returns a short API result unchanged without a length-padding retry", async () => {
    const output = '轻声说：“Wait... 等等！@Audio2，别走。” 然后停顿，无配乐。';
    const fetchMock = vi.fn().mockResolvedValue(response(output));
    vi.stubGlobal("fetch", fetchMock);
    await expect(generateQuickPrompt(brief, "zh", settings, format.id)).resolves.toBe(output);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("retries a preface without demanding section headings or a minimum length", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(response("我将把需求优化成音频提示词。"))
      .mockResolvedValueOnce(response("雨声渐弱。"));
    vi.stubGlobal("fetch", fetchMock);
    await expect(generateQuickPrompt(brief, "zh", settings, format.id)).resolves.toBe("雨声渐弱。");
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const retryBody = JSON.parse(fetchMock.mock.calls[1][1].body);
    expect(retryBody.messages[1].content).toContain("简短需求允许简短成品");
    expect(retryBody.messages[1].content).not.toContain("从第一个段落标题开始");
  });
});
