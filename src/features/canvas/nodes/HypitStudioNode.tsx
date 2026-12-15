import { memo } from "react";
import { Handle, Position, type NodeProps } from "@xyflow/react";
import { Clapperboard } from "lucide-react";
import { useTranslation } from "react-i18next";
import { useCanvasStore } from "@/stores/canvasStore";
import type { HypitStudioNodeData } from "../domain/canvasNodes";
import { NodeHeader, NODE_HEADER_FLOATING_POSITION_CLASS } from "../ui/NodeHeader";
import { NodeResizeHandle } from "../ui/NodeResizeHandle";
import { HypitReplicationPanel } from "../ui/HypitReplicationPanel";
import { HypitProjectPanel } from "../ui/HypitProjectPanel";

type Props = NodeProps & { data: HypitStudioNodeData };
export const HypitStudioNode = memo(({ id, data, selected }: Props) => {
  const { t } = useTranslation();
  const updateNodeData = useCanvasStore((s) => s.updateNodeData);
  return (
    <div
      className={
        "relative h-full min-h-[520px] rounded-xl border bg-bg-light p-4 text-text-dark dark:bg-bg-dark " +
        (selected ? "border-accent" : "border-border")
      }
    >
      <NodeHeader
        className={NODE_HEADER_FLOATING_POSITION_CLASS}
        icon={<Clapperboard size={14} />}
        titleText={data.displayName || t("hypit.title")}
        editable
        onTitleChange={(displayName) => updateNodeData(id, { displayName })}
      />
      <Handle id="target" type="target" position={Position.Left} />
      <Handle id="source" type="source" position={Position.Right} />
      <div
        className="nodrag nowheel flex h-full flex-col gap-3 overflow-auto text-xs"
        onWheel={(e) => e.stopPropagation()}
      >
        <HypitReplicationPanel id={id} data={data} />
        <details>
          <summary className="cursor-pointer text-text-muted">{t("hypit.replication.advanced")}</summary>
          <div className="mt-2">
            <HypitProjectPanel id={id} data={data} />
          </div>
        </details>
        {data.error && (
          <p role="alert" className="break-words text-red-500">
            {data.error}
          </p>
        )}
      </div>
      {selected && <NodeResizeHandle minWidth={400} minHeight={520} />}
    </div>
  );
});
