import { describe, expect, it } from "vitest";

import {
  isVideoMediaOutputPath,
  resolveAudioVideoOutputAspectRatio,
} from "./mediaOutputKind";

describe("mediaOutputKind", () => {
  it("识别后端修正过扩展名的视频产物", () => {
    expect(isVideoMediaOutputPath("C:\\Users\\a\\node-video.mp4")).toBe(true);
    expect(isVideoMediaOutputPath("/home/user/video/clip.MP4?t=1")).toBe(true);
    expect(isVideoMediaOutputPath("clip.mov")).toBe(true);
    expect(isVideoMediaOutputPath("clip.webm")).toBe(true);
  });

  it("纯音频产物仍按音频处理", () => {
    expect(isVideoMediaOutputPath("C:\\Users\\a\\node-audio.mp3")).toBe(false);
    expect(isVideoMediaOutputPath("/tmp/out.wav")).toBe(false);
    expect(isVideoMediaOutputPath("voice.m4a")).toBe(false);
    expect(isVideoMediaOutputPath("")).toBe(false);
    expect(isVideoMediaOutputPath(undefined)).toBe(false);
  });

  it("输出视频沿用被引用视频节点的画幅", () => {
    const nodes = [
      { data: { mediaType: "video", sourcePath: "D:\\assets\\portrait.mp4", aspectRatio: "9:16" } },
      { data: { mediaType: "video", sourcePath: "D:\\assets\\wide.mp4", aspectRatio: "16:9" } },
    ];
    expect(
      resolveAudioVideoOutputAspectRatio(nodes, ["D:\\assets\\portrait.mp4"]),
    ).toBe("9:16");
    expect(
      resolveAudioVideoOutputAspectRatio(nodes, ["/missing/other.mp4"]),
    ).toBe("9:16");
    expect(resolveAudioVideoOutputAspectRatio([], ["D:\\assets\\a.mp4"])).toBe("16:9");
  });

  it("上游节点没有画幅时回退默认比例", () => {
    const nodes = [{ data: { mediaType: "video", sourcePath: "clip.mp4" } }];
    expect(resolveAudioVideoOutputAspectRatio(nodes, ["clip.mp4"], "3:4")).toBe("3:4");
  });
});