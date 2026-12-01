import { memo } from "react";

import { CANVAS_NODE_TYPES } from "@/features/canvas/domain/canvasNodes";

import { AudioGenNode, type AudioGenNodeProps } from "./AudioGenNode";

/**
 * AI 音乐节点 —— Suno 音乐台。
 *
 * 复用 `AudioGenNode` 而不是另写一份: 提交、轮询、错误报告、上游素材收集这些链路
 * 两边必须完全一致, 唯一的差别只是「收哪批模型」。所以这里只做两件事:
 *   1. `familyScope="music"` —— 只接收 `musicProtocol === "suno"` 的模型;
 *   2. `nodeType` —— 默认标题显示「AI 音乐」, 诊断信息里也标成音乐节点。
 *
 * 注意 `AudioGenNode` 本身是 memo 的, 这里再包一层 memo 不影响性能:
 * React Flow 传下来的 props 引用没变时, 外层直接跳过, 连内层都不会进。
 */
export const MusicGenNode = memo(function MusicGenNode(props: AudioGenNodeProps) {
  return <AudioGenNode {...props} familyScope="music" nodeType={CANVAS_NODE_TYPES.musicGen} />;
});

MusicGenNode.displayName = "MusicGenNode";
