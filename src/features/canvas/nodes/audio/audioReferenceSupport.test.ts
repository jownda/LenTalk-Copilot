import { describe, expect, it } from "vitest";

import { CANVAS_NODE_TYPES } from "@/features/canvas/domain/canvasNodes";
import { graphImageResolver } from "@/features/canvas/application/canvasServices";
import type { CanvasNode } from "@/stores/canvasStore";
import {
  planJimengAudioReferences,
  resolveJimengAudioReferenceLimits,
} from "./audioReferenceSupport";

const seedAudio15Profile = {
  scenarios: [
    { value: "omni-dubbing", maxReferenceImages: 1, maxReferenceAudio: 6, maxReferenceVideo: 1 },
    { value: "text-reading" },
  ],
};

const seedAudio10Profile = {
  scenarios: [
    { value: "omni-dubbing", maxReferenceImages: 1, maxReferenceAudio: 3 },
    { value: "text-reading", maxReferenceAudio: 1 },
  ],
};

describe("audioReferenceSupport", () => {
  it("Seed Audio 1.5 全能配音同时接受图片/音频/视频上限", () => {
    expect(resolveJimengAudioReferenceLimits(seedAudio15Profile, "omni-dubbing")).toEqual({
      image: 1,
      audio: 6,
      video: 1,
    });
  });

  it("Seed Audio 1.5 文本朗读不接受任何参考素材", () => {
    expect(resolveJimengAudioReferenceLimits(seedAudio15Profile, "text-reading")).toEqual({
      image: 0,
      audio: 0,
      video: 0,
    });
  });

  it("Seed Audio 1.0 没有视频参考上限，文本朗读仅音频 1", () => {
    expect(resolveJimengAudioReferenceLimits(seedAudio10Profile, "omni-dubbing")).toEqual({
      image: 1,
      audio: 3,
      video: 0,
    });
    expect(resolveJimengAudioReferenceLimits(seedAudio10Profile, "text-reading")).toEqual({
      image: 0,
      audio: 1,
      video: 0,
    });
  });

  it("Seed Audio 1.5 全能配音可同时带 1 段视频和最多 6 段音频", () => {
    const result = planJimengAudioReferences({
      modelName: "Seed Audio 1.5",
      scenario: "omni-dubbing",
      limits: { image: 1, audio: 6, video: 1 },
      images: [],
      videos: ["video-1.mp4"],
      audios: ["a1.mp3", "a2.mp3"],
      voiceSelected: false,
    });
    expect(result.error).toBeUndefined();
    expect(result.videos).toEqual(["video-1.mp4"]);
    expect(result.audios).toEqual(["a1.mp3", "a2.mp3"]);
  });

  it("上游接视频也能进入参考列表（本次修复的核心场景）", () => {
    const result = planJimengAudioReferences({
      modelName: "Seed Audio 1.5",
      scenario: "omni-dubbing",
      limits: { image: 1, audio: 6, video: 1 },
      images: [],
      videos: ["asset://localhost/C:/videos/cut.mp4"],
      audios: [],
      voiceSelected: false,
    });
    expect(result.error).toBeUndefined();
    expect(result.videos).toEqual(["asset://localhost/C:/videos/cut.mp4"]);
  });

  it("当前场景不支持视频时忽略上游视频，不阻断提交", () => {
    const result = planJimengAudioReferences({
      modelName: "Seed Audio 1.0",
      scenario: "omni-dubbing",
      limits: { image: 1, audio: 3, video: 0 },
      images: [],
      videos: ["video-1.mp4"],
      audios: ["a1.mp3"],
      voiceSelected: false,
    });
    expect(result.error).toBeUndefined();
    expect(result.videos).toEqual([]);
    expect(result.audios).toEqual(["a1.mp3"]);
  });

  it("参考数量超限时报错且不静默截断", () => {
    const result = planJimengAudioReferences({
      modelName: "Seed Audio 1.5",
      scenario: "omni-dubbing",
      limits: { image: 1, audio: 6, video: 1 },
      images: [],
      videos: ["v1.mp4", "v2.mp4"],
      audios: [],
      voiceSelected: false,
    });
    expect(result.error).toContain("最多接受 1 段参考视频");
  });

  it("图片与音频/视频/音色互斥", () => {
    const withVideo = planJimengAudioReferences({
      modelName: "Seed Audio 1.5",
      scenario: "omni-dubbing",
      limits: { image: 1, audio: 6, video: 1 },
      images: ["img.png"],
      videos: ["v1.mp4"],
      audios: [],
      voiceSelected: false,
    });
    expect(withVideo.error).toContain("不能与参考音频/视频/音色同时使用");

    const withVoice = planJimengAudioReferences({
      modelName: "Seed Audio 1.5",
      scenario: "omni-dubbing",
      limits: { image: 1, audio: 6, video: 1 },
      images: ["img.png"],
      videos: [],
      audios: [],
      voiceSelected: true,
    });
    expect(withVoice.error).toContain("不能与参考音频/视频/音色同时使用");
  });

  it("全能配音中音色占用一条音频参考额度", () => {
    const result = planJimengAudioReferences({
      modelName: "Seed Audio 1.5",
      scenario: "omni-dubbing",
      limits: { image: 1, audio: 6, video: 1 },
      images: [],
      videos: [],
      audios: ["a1", "a2", "a3", "a4", "a5", "a6"],
      voiceSelected: true,
    });
    expect(result.error).toContain("参考音频与音色合计最多 6 个");
  });

  it("AI 音频节点能收集上游视频并进入 Seed Audio 1.5 的视频参考计划", () => {
    const videoSource = "C:\\Users\\Administrator\\AppData\\Roaming\\com.storyboard.copilot\\cut.mp4";
    const nodes = [
      {
        id: "video-1",
        type: CANVAS_NODE_TYPES.audio,
        position: { x: 0, y: 0 },
        data: { mediaType: "video", displayName: "音画分离 - 纯画面", sourcePath: videoSource },
      },
      {
        id: "audio-gen-1",
        type: CANVAS_NODE_TYPES.audioGen,
        position: { x: 0, y: 0 },
        data: { model: "jimeng-canvas/seed_audio_v1_5", prompt: "给参考视频重新配音" },
      },
    ] as unknown as CanvasNode[];
    const edges = [{ id: "e1", source: "video-1", target: "audio-gen-1" }] as never;

    const videos = graphImageResolver.collectInputVideos("audio-gen-1", nodes, edges);
    const audios = graphImageResolver.collectInputAudio("audio-gen-1", nodes, edges);
    expect(videos).toEqual([videoSource]);
    expect(audios).toEqual([]);

    const plan = planJimengAudioReferences({
      modelName: "Seed Audio 1.5",
      scenario: "omni-dubbing",
      limits: resolveJimengAudioReferenceLimits(seedAudio15Profile, "omni-dubbing"),
      images: [],
      videos,
      audios,
      voiceSelected: false,
    });
    expect(plan.error).toBeUndefined();
    expect(plan.videos).toEqual([videoSource]);
  });
});