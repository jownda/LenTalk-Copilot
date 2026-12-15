import { CANVAS_NODE_TYPES, type CanvasNode } from "./canvasNodes";

export function createRunningHubAppResult(kind: "image" | "video" | "audio") {
  return kind === "image"
    ? {
        type: CANVAS_NODE_TYPES.exportImage,
        data: { imageUrl: null, previewImageUrl: null },
      }
    : {
        type: CANVAS_NODE_TYPES.audio,
        data: { mediaType: kind, sourcePath: null },
      };
}

/** 旧版 AI 应用把图片写进 audioNode.sourcePath；读取工程时保留文件、ID 和连线。 */
export function migrateRunningHubImageResult(node: CanvasNode): CanvasNode {
  if (
    node.type !== CANVAS_NODE_TYPES.audio
    || node.data.mediaType !== "image"
    || typeof node.data.generationModel !== "string"
    || !/^custom:[^/]+\/runninghub-app$/.test(node.data.generationModel)
  ) return node;

  const { mediaType: _mediaType, sourcePath, ...data } = node.data;
  return {
    ...node,
    type: CANVAS_NODE_TYPES.exportImage,
    data: {
      ...data,
      imageUrl: typeof data.imageUrl === "string" ? data.imageUrl
        : typeof sourcePath === "string" ? sourcePath : null,
      aspectRatio: typeof data.aspectRatio === "string" ? data.aspectRatio : "1:1",
    },
  };
}
