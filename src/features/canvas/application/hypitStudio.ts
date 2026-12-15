import { open } from "@tauri-apps/plugin-dialog";
import { openUrl, revealItemInDir } from "@tauri-apps/plugin-opener";
import { hypitGateway, type HypitBuild, type HypitAction, type HypitProject } from "@/commands/hypit";
import { CANVAS_NODE_TYPES, type HypitStudioNodeData } from "../domain/canvasNodes";
import { useCanvasStore } from "@/stores/canvasStore";
import { persistVideoLocally } from "./mediaPersistence";

export { hypitGateway };
export type { HypitBuild, HypitAction, HypitProject };
const pending = new Set<string>();
export function hypitState(build?: HypitBuild | null): string {
  if (!build) return "unknown";
  // Rendering can finish while result storage is still open. Import only stored results.
  if (build.result?.state === "complete" || build.outcome === "complete") return "complete";
  if (build.result?.state === "failed" || build.work?.outcome === "failed" || build.outcome === "failed")
    return "failed";
  if (build.result?.state === "cancelled" || build.work?.outcome === "cancelled" || build.outcome === "cancelled")
    return "cancelled";
  return build.work?.state === "unknown" ? "unknown" : "working";
}
export function canStartHypit(data: HypitStudioNodeData): boolean {
  return (!data.requestId && !data.buildId) || ["complete", "failed", "cancelled"].includes(data.buildState ?? "");
}
function nodeData(id: string): HypitStudioNodeData {
  const node = useCanvasStore.getState().nodes.find((n) => n.id === id);
  if (node?.type !== CANVAS_NODE_TYPES.hypitStudio) throw new Error("Hypit node no longer exists");
  return node.data as HypitStudioNodeData;
}
export async function chooseHypitProject(create: boolean): Promise<HypitProject | null> {
  const path = await open({ directory: true, multiple: false });
  return typeof path === "string" ? hypitGateway.project(path, create) : null;
}
export async function openHypitStudio(project: string): Promise<void> {
  await openUrl(await hypitGateway.studio(project));
}
export async function revealHypitProject(project: string): Promise<void> {
  await revealItemInDir(`${project}/main.svrun`);
}

export async function executeHypitNode(id: string, action: HypitAction) {
  if (pending.has(id)) throw new Error("A Hypit operation is already in progress");
  pending.add(id);
  const update = (patch: Partial<HypitStudioNodeData>) => useCanvasStore.getState().updateNodeData(id, patch);
  try {
    const data = nodeData(id);
    let requestId = data.requestId;
    if (action === "build") {
      if (!canStartHypit(data))
        throw new Error("Submission already attempted. Refresh the existing task or recover it from history.");
      // Check authoring before creating a submission intent; neither command executes generation.
      await hypitGateway.execute(data.projectPath, "check");
      requestId = crypto.randomUUID();
      update({ requestId, buildId: "", buildState: "submitting", error: "" });
    }
    const result = await hypitGateway.execute(data.projectPath, action, {
      buildId: data.buildId,
      requestId,
      output: data.outputName || "final.video",
      // The replication pipeline pre-generates every segment through LenTalk's own API and
      // writes a pure composition main.svml (composeHypitReplication). That graph has no
      // generation nodes, so Hypit must not require a local video provider bridge here.
      includeVideoProvider: false,
    });
    if (result.build && typeof result.build === "object") {
      update({ buildId: result.build.id, buildState: hypitState(result.build), error: "" });
    }
    if (action === "status" && !result.build) update({ buildState: "unknown" });
    if (action === "get" && result.path) {
      const current = nodeData(id);
      if (current.importedBuildId !== current.buildId) {
        const sourcePath = await persistVideoLocally(result.path);
        const store = useCanvasStore.getState();
        const outputId = store.addNode(CANVAS_NODE_TYPES.audio, store.findNodePosition(id, 320, 250), {
          displayName: `Hypit · ${current.outputName || "final.video"}`,
          mediaType: "video",
          sourcePath,
          previewImageUrl: null,
        });
        store.addEdge(id, outputId);
        update({ importedBuildId: current.buildId });
      }
    }
    return result;
  } catch (error) {
    const current = nodeData(id);
    update({ error: String(error), ...(current.buildState === "submitting" ? { buildState: "unknown" } : {}) });
    throw error;
  } finally {
    pending.delete(id);
  }
}
