import { describe, expect, it } from "vitest";

import { buildJimengNovelAudioParameters } from "@/features/canvas/infrastructure/jimengNovelAudioParameters";

describe("即梦短剧 SeedAudio 1.5 参数", () => {
  it("全能配音走多参考普通生成 reference，不能误传 dubbing", () => {
    expect(buildJimengNovelAudioParameters("omni-dubbing")).toEqual({
      task_type: "reference",
    });
  });

  it("文本朗读同样走 reference", () => {
    expect(buildJimengNovelAudioParameters("text-reading")).toEqual({
      task_type: "reference",
    });
  });

  it("目录未声明 task_type 能力的模型不传 parameters", () => {
    expect(buildJimengNovelAudioParameters("omni-dubbing", false)).toBeUndefined();
  });

  it("未知场景不传 parameters", () => {
    expect(buildJimengNovelAudioParameters(undefined)).toBeUndefined();
  });
});