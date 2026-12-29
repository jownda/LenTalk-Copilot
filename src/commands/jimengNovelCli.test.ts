import { afterEach, describe, expect, it } from "vitest";

import {
  normalizeJimengNovelCatalog,
  type RawJimengNovelModelCatalog,
} from "@/commands/jimengNovelCli";
import {
  __setJimengNovelCatalogForTest,
} from "@/features/canvas/models/jimengNovelCatalog";
import {
  getAudioModel,
  getImageModel,
  getModelProvider,
  getVideoModel,
  JIMENG_NOVEL_CLI_PROVIDER_ID,
  listAudioModels,
  listImageModels,
  listVideoModels,
} from "@/features/canvas/models/registry";
import { resolveVideoReferenceSupport } from "@/features/canvas/models/videoReferenceSupport";

function rawCatalog(): RawJimengNovelModelCatalog {
  return {
    cliVersion: "1.0.24",
    fetchedAt: 1,
    image: [
      {
        modelId: "gpt_image_2_5_sunburst",
        name: "智能图片 V2.5 Pro",
        kind: "image",
        scene: "",
        isDefault: true,
        detail: {
          resolutions: ["1K", "2K", "4K"],
          ratios: ["1:1", "16:9"],
          references: { types: [{ mediaType: "image", max: 16 }] },
          generateImageCount: { min: 4, max: 4 },
          maxPromptLength: 2000,
        },
      },
    ],
    video: [
      {
        modelId: "Seedance_2.5",
        name: "Seedance 2.5",
        kind: "video",
        scene: "",
        isDefault: true,
        detail: {
          resolutions: ["480p", "720p", "1080p"],
          ratios: ["16:9", "9:16"],
          durations: { min: 4, max: 15, step: 1 },
          references: {
            max: 10,
            types: [
              { mediaType: "image", max: 9 },
              { mediaType: "video", max: 3 },
              { mediaType: "audio", max: 3 },
            ],
          },
        },
      },
    ],
    audio: [
      {
        modelId: "seedaudio_1.5",
        name: "Seed Audio 1.5",
        kind: "audio",
        scene: "",
        isDefault: true,
        detail: {
          taskTypes: [
            { label: "多参考生成", value: "reference" },
            { label: "音频轨道拆分", value: "separate" },
            { label: "视频配音翻译", value: "dubbing" },
          ],
          targetLanguages: [
            { label: "中文", value: "zh" },
            { label: "英语", value: "en" },
          ],
        },
      },
    ],
    text: [
      {
        modelId: "DreamScript",
        name: "DreamScript",
        kind: "text",
        scene: "",
        isDefault: true,
        detail: {},
      },
    ],
  };
}

afterEach(() => {
  __setJimengNovelCatalogForTest(null);
});

describe("即梦短剧 CLI 模型目录归一", () => {
  it("从 model describe 提取画幅、档位、时长与参考上限", () => {
    const catalog = normalizeJimengNovelCatalog(rawCatalog());
    const image = catalog.image[0];
    expect(image.mediaType).toBe("image");
    expect(image.resolutions).toEqual(["1K", "2K", "4K"]);
    expect(image.aspectRatios).toEqual(["1:1", "16:9"]);
    expect(image.fixedCount).toBe(4);
    expect(image.maxImageReferences).toBe(16);
    expect(image.maxPromptLength).toBe(2000);

    const video = catalog.video[0];
    expect(video.durations).toEqual(Array.from({ length: 12 }, (_, index) => index + 4));
    expect(video.maxReferences).toBe(10);
    expect(video.maxImageReferences).toBe(9);
    expect(video.maxVideoReferences).toBe(3);
    expect(video.maxAudioReferences).toBe(3);

    const audio = catalog.audio[0];
    expect(audio.mediaType).toBe("audio");
    expect(audio.audioKind).toBe("speech");
    expect(audio.targetLanguages).toEqual([
      { value: "zh", label: "中文" },
      { value: "en", label: "英语" },
    ]);
    expect(catalog.text[0].mediaType).toBe("text");
  });

  it("也能识别音乐类音频模型与未知 kind 的兜底类型", () => {
    const catalog = normalizeJimengNovelCatalog({
      ...rawCatalog(),
      image: [
        { modelId: "x", name: "图片", kind: "weird-kind", scene: "", isDefault: false, detail: null },
      ],
      audio: [
        { modelId: "seed_music_1.0", name: "音乐生成", kind: "audio", scene: "", isDefault: false, detail: null },
      ],
    });
    expect(catalog.image[0].mediaType).toBe("image");
    expect(catalog.audio[0].audioKind).toBe("music");
  });
});

describe("即梦短剧 CLI 模型注册", () => {
  it("未同步目录时提供图片/视频兜底模型，并使用独立平台名", () => {
    __setJimengNovelCatalogForTest(null);
    expect(getModelProvider(JIMENG_NOVEL_CLI_PROVIDER_ID).label).toBe("即梦短剧 CLI");
    const image = listImageModels().find((item) => item.id === "jimeng-novel/gpt_image_2_5_sunburst");
    expect(image?.providerId).toBe(JIMENG_NOVEL_CLI_PROVIDER_ID);
    expect(image?.defaultResolution).toBe("2K");
    const video = listVideoModels().find((item) => item.id === "jimeng-novel/Seedance_2.5");
    expect(video?.profileId).toBe("jimeng-novel");
    expect(video?.defaultDuration).toBe(5);
    expect(listAudioModels().some((item) => item.providerId === JIMENG_NOVEL_CLI_PROVIDER_ID)).toBe(false);
  });

  it("同步目录后图片/视频/音频都来自真实 describe 数据", () => {
    __setJimengNovelCatalogForTest(normalizeJimengNovelCatalog(rawCatalog()));
    const image = getImageModel("jimeng-novel/gpt_image_2_5_sunburst");
    expect(image?.imagesPerCountUnit).toBe(4);
    expect(image?.maxReferenceImages).toBe(16);
    expect(image?.maxImageCountUnits).toBe(1);

    const video = getVideoModel("jimeng-novel/Seedance_2.5");
    expect(video?.durationOptions).toContain(15);
    expect(video?.maxReferenceImages).toBe(9);
    expect(video?.maxReferenceVideos).toBe(3);
    expect(resolveVideoReferenceSupport("jimeng-novel", video?.id, video?.maxReferenceVideos)).toEqual({
      supported: true,
      maxVideos: 3,
    });

    const audio = getAudioModel("jimeng-novel/seedaudio_1.5");
    expect(audio?.jimengAudio?.model).toBe("seedaudio_1.5");
    expect(audio?.jimengAudio?.scenarios?.map((item) => item.value)).toEqual([
      "omni-dubbing",
      "text-reading",
    ]);
    expect(audio?.jimengAudio?.targetLanguages).toEqual([
      { value: "zh", label: "中文" },
      { value: "en", label: "英语" },
    ]);
  });
});