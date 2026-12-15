import { describe, expect, it } from "vitest";
import { CANVAS_NODE_TYPES, type CanvasNode } from "./canvasNodes";
import { createRunningHubAppResult, migrateRunningHubImageResult } from "./runningHubAppResult";

describe("AI 应用结果", () => {
  it("图片使用图片结果节点，音视频继续使用媒体节点", () => {
    expect(createRunningHubAppResult("image")).toEqual({
      type: CANVAS_NODE_TYPES.exportImage,
      data: { imageUrl: null, previewImageUrl: null },
    });
    for (const kind of ["audio", "video"] as const) {
      expect(createRunningHubAppResult(kind)).toEqual({
        type: CANVAS_NODE_TYPES.audio,
        data: { mediaType: kind, sourcePath: null },
      });
    }
  });

  const legacy: CanvasNode = {
    id: "existing-result",
    type: CANVAS_NODE_TYPES.audio,
    position: { x: 120, y: 80 },
    data: {
      displayName: "图片精修",
      sourcePath: "D:/assets/generated.png",
      mediaType: "image",
      aspectRatio: "4:3",
      generationModel: "custom:cn/runninghub-app",
      generationResultProtected: true,
    },
  };

  it("旧工程的图片节点恢复文件且保持 ID、位置与结果保护，重复读取不会再次迁移", () => {
    const migrated = migrateRunningHubImageResult(legacy);
    expect(migrated.type).toBe(CANVAS_NODE_TYPES.exportImage);
    expect(migrated.id).toBe(legacy.id);
    expect(migrated.position).toEqual(legacy.position);
    expect(migrated.data.imageUrl).toBe("D:/assets/generated.png");
    expect(migrated.data.aspectRatio).toBe("4:3");
    expect(migrated.data.generationResultProtected).toBe(true);
    expect(migrated.data).not.toHaveProperty("sourcePath");
    expect(migrated.data).not.toHaveProperty("mediaType");
    expect(migrateRunningHubImageResult(migrated)).toBe(migrated);
    expect(legacy.type).toBe(CANVAS_NODE_TYPES.audio);
    expect(legacy.data.sourcePath).toBe("D:/assets/generated.png");
  });

  it("不改动音频、视频以及其他来源的节点", () => {
    for (const mediaType of ["audio", "video"]) {
      const node = { ...legacy, data: { ...legacy.data, mediaType } };
      expect(migrateRunningHubImageResult(node)).toBe(node);
    }
    const node = { ...legacy, data: { ...legacy.data, generationModel: "custom:cn/other-model" } };
    expect(migrateRunningHubImageResult(node)).toBe(node);
  });

  it("失败和中断的旧结果不丢失错误信息", () => {
    const migrated = migrateRunningHubImageResult({
      ...legacy,
      data: { ...legacy.data, sourcePath: null, generationError: "平台错误", isGenerating: false },
    });
    expect(migrated.data.imageUrl).toBeNull();
    expect(migrated.data.generationError).toBe("平台错误");
    expect(migrated.data.isGenerating).toBe(false);
  });
});
