import { useEffect, useRef, useState } from "react";
import {
  AudioLines,
  ChevronDown,
  Disc3,
  Layers,
  PenLine,
  PlusSquare,
  Shuffle,
  Video,
  Wand2,
} from "lucide-react";
import { useTranslation } from "react-i18next";

import { sunoClipNodeField, type SunoOperation } from "@/commands/sunoMusic";
import { CANVAS_NODE_TYPES, type AudioGenNodeData } from "@/features/canvas/domain/canvasNodes";
import { useCanvasStore } from "@/stores/canvasStore";

type SunoTool = {
  operation: SunoOperation;
  labelKey: string;
  icon: typeof AudioLines;
};

/**
 * 曲子上能做的事 —— 顺序照搬平台 `param_schema.operation` 里「加工已有作品」那一族。
 *
 * 每一条都只是「新建一个 AI 音乐节点并把操作和源 clip 填好」，真正的提交仍然走
 * 那个节点的面板（参数校验、计费提示、错误报告全都在那儿，不另开一条旁路）。
 */
const SUNO_TOOLS: SunoTool[] = [
  { operation: "extend", labelKey: "node.audioGen.suno.tools.extend", icon: AudioLines },
  { operation: "cover", labelKey: "node.audioGen.suno.tools.cover", icon: Disc3 },
  { operation: "stems_all", labelKey: "node.audioGen.suno.tools.stemsAll", icon: Layers },
  { operation: "mp4", labelKey: "node.audioGen.suno.tools.mp4", icon: Video },
  { operation: "add_stem", labelKey: "node.audioGen.suno.tools.addStem", icon: PlusSquare },
  { operation: "replace_section", labelKey: "node.audioGen.suno.tools.replaceSection", icon: PenLine },
  { operation: "mashup", labelKey: "node.audioGen.suno.tools.mashup", icon: Shuffle },
];

/**
 * 「Suno 工具」——挂在**生成出来的歌曲节点**上，把这首曲子接进下一步。
 *
 * 只在节点带 `sunoResultClipId` 时出现（本地导入的音频没有平台 clip，链路上做不了
 * 这些操作，摆一个点了必然失败的菜单没有意义）。
 */
export function SunoToolMenu({ nodeId, clipId }: { nodeId: string; clipId: string }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: MouseEvent) => {
      if (rootRef.current?.contains(event.target as globalThis.Node)) return;
      setOpen(false);
    };
    document.addEventListener("mousedown", onPointerDown, true);
    return () => document.removeEventListener("mousedown", onPointerDown, true);
  }, [open]);

  /**
   * 点一条工具 → 在旁边建一个 AI 音乐节点，操作与源 clip 都填好。
   *
   * 「和另一首混搭」顺手把**同批生成的另一首**填成第二首：Suno 一次出两首，
   * 用户想混搭的通常就是那一对。找不到就留空，面板里可以自己填。
   */
  const runTool = (operation: SunoOperation) => {
    setOpen(false);
    const store = useCanvasStore.getState();
    const clipField = (sunoClipNodeField(operation) ?? "sunoClipId") as keyof AudioGenNodeData;
    const patch: Partial<AudioGenNodeData> = {
      sunoOperation: operation,
      [clipField]: clipId,
    } as Partial<AudioGenNodeData>;
    if (operation === "mashup") {
      const sibling = store.nodes.find(
        (node) =>
          node.id !== nodeId &&
          typeof (node.data as { sunoResultClipId?: unknown }).sunoResultClipId === "string" &&
          (node.data as { sunoResultClipId: string }).sunoResultClipId.trim() !== clipId,
      );
      patch.sunoSecondClipId = sibling
        ? (sibling.data as { sunoResultClipId: string }).sunoResultClipId.trim()
        : "";
    }
    const newId = store.addNode(
      CANVAS_NODE_TYPES.musicGen,
      store.findNodePosition(nodeId, 640, 760),
      patch,
    );
    store.addEdge(nodeId, newId);
  };

  return (
    <div ref={rootRef} className="relative">
      <button
        type="button"
        className="nodrag flex h-6 items-center gap-1 rounded-full border border-border-dark bg-bg-dark/80 px-2 text-[10px] leading-none text-text-dark transition-colors hover:border-white/25"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((current) => !current)}
      >
        <Wand2 className="h-3 w-3" />
        {t("node.audioGen.suno.tools.button")}
        <ChevronDown className={`h-2.5 w-2.5 transition-transform ${open ? "rotate-180" : ""}`} />
      </button>
      {open && (
        <div className="nodrag nowheel absolute right-0 top-[calc(100%+4px)] z-40 w-40 rounded-lg border border-[rgba(255,255,255,0.16)] bg-surface-dark p-1 shadow-xl">
          {SUNO_TOOLS.map((tool) => {
            const Icon = tool.icon;
            return (
              <button
                key={tool.operation}
                type="button"
                className="flex h-7 w-full items-center gap-1.5 rounded px-2 text-left text-[11px] text-text-dark transition-colors hover:bg-white/5"
                onClick={() => runTool(tool.operation)}
              >
                <Icon className="h-3 w-3 shrink-0 text-text-muted" />
                <span className="truncate">{t(tool.labelKey)}</span>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
