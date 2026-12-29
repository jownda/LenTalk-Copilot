/**
 * 画布媒体产物的类型判定。
 *
 * 即梦 Seed Audio 1.5 在带视频参考时，平台产物不是纯音轨，而是「原视频画面 + 新配音」
 * 的 mp4 成片；纯音频场景仍返回 mp3 / wav 等。后端已经按文件头把扩展名修正成真实格式，
 * 画布侧据此决定输出节点按音频还是视频渲染。
 */

const VIDEO_MEDIA_EXTENSIONS = new Set(["mp4", "m4v", "mov", "webm", "mkv"]);

export interface MediaOutputNodeLike {
  data?: unknown;
}

/** 产物路径 / 地址是否指向视频文件。 */
export function isVideoMediaOutputPath(source: unknown): boolean {
  if (typeof source !== "string") return false;
  const trimmed = source.trim();
  if (!trimmed) return false;
  if (/^data:video\//i.test(trimmed)) return true;
  const clean = trimmed.split("#", 1)[0].split("?", 1)[0];
  const match = /\.([a-z0-9]+)$/i.exec(clean);
  return Boolean(match && VIDEO_MEDIA_EXTENSIONS.has(match[1].toLowerCase()));
}

function readNodeData(node: MediaOutputNodeLike | null | undefined): Record<string, unknown> {
  return node && typeof node.data === "object" && node.data !== null
    ? (node.data as Record<string, unknown>)
    : {};
}

/**
 * 取输出视频应沿用的画幅：原视频参考是什么比例，平台成片就还是什么比例。
 * 优先按 `referenceVideos` 的 sourcePath 精确匹配上游视频节点，其次退到任一视频节点。
 */
export function resolveAudioVideoOutputAspectRatio(
  nodes: readonly MediaOutputNodeLike[],
  referenceVideos: readonly string[],
  fallback = "16:9",
): string {
  const wanted = new Set(
    referenceVideos
      .map((source) => source.trim())
      .filter(Boolean),
  );

  for (const node of nodes) {
    const data = readNodeData(node);
    if (data.mediaType !== "video") continue;
    const source = typeof data.sourcePath === "string" ? data.sourcePath.trim() : "";
    if (!source || !wanted.has(source)) continue;
    const ratio = typeof data.aspectRatio === "string" ? data.aspectRatio.trim() : "";
    if (ratio) return ratio;
  }

  for (const node of nodes) {
    const data = readNodeData(node);
    if (data.mediaType !== "video") continue;
    const ratio = typeof data.aspectRatio === "string" ? data.aspectRatio.trim() : "";
    if (ratio) return ratio;
  }

  return fallback;
}