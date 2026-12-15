import { useCanvasStore } from "@/stores/canvasStore";
import { checkpointCurrentProject, useProjectStore } from "@/stores/projectStore";
import { hypitGateway } from "@/commands/hypit";
import { renderVideoEdit } from "@/commands/videoEdit";
import i18n from "@/i18n";
import type { HypitStudioNodeData } from "../domain/canvasNodes";
import { getVideoModel } from "../models/registry";
import { canvasAiGateway } from "./canvasServices";
import { DefaultGraphImageResolver } from "./graphImageResolver";
import { replicationModelError, replicationPrompt, composeHypitReplication } from "./hypitReplicationPlan";
import { executeHypitNode } from "./hypitStudio";
import { imageUrlToDataUrl } from "./imageData";
import { persistVideoLocally } from "./mediaPersistence";
import { sourceAspectRatio } from "./hypitSourceAspect";
import { suggestReplicationSegments, segmentPlanError, segmentPrompt } from "./hypitSegmentPlan";

const active = new Set<string>();
export async function runHypitReplication(id: string, resume: boolean, progress: (message: string) => void) {
  if (active.has(id)) return;
  active.add(id);
  const projectId = useProjectStore.getState().currentProjectId;
  const current = () => {
    if (useProjectStore.getState().currentProjectId !== projectId)
      throw new Error(i18n.t("hypit.replication.projectChanged"));
    const node = useCanvasStore.getState().nodes.find((n) => n.id === id);
    if (!node) throw new Error(i18n.t("hypit.replication.projectChanged"));
    return node.data as HypitStudioNodeData;
  };
  const update = async (patch: Partial<HypitStudioNodeData>) => {
    current();
    useCanvasStore.getState().updateNodeData(id, patch);
    if (projectId) await checkpointCurrentProject(projectId);
  };
  try {
    let data = current();
    let run = data.replicationRun ? structuredClone(data.replicationRun) : undefined;
    if (!resume) {
      if (run && run.stage !== "complete") throw new Error(i18n.t("hypit.replication.pending"));
      const analysis = data.replicationAnalysis;
      if (!analysis) throw new Error(i18n.t("hypit.replication.analyzeFirst"));
      const graph = useCanvasStore.getState();
      const sources = new DefaultGraphImageResolver().collectInputVideos(id, graph.nodes, graph.edges);
      const selectedSource = sources.includes(data.replicationSource ?? "") ? data.replicationSource : sources[0];
      if (selectedSource !== analysis.source) throw new Error(i18n.t("hypit.replication.stale"));
      const model = getVideoModel(data.replicationVideoModel ?? "");
      const { images, prompt } = replicationPrompt(analysis, true, {
        brief: data.replicationBrief,
        treatment: data.replicationTreatment,
      });
      const error = replicationModelError(model, images.length);
      if (error || !model) throw new Error(error);
      if (data.replicationSegments && data.replicationPlanSource !== analysis.source)
        throw new Error(i18n.t("hypit.replication.stale"));
      const segments = structuredClone(data.replicationSegments ?? suggestReplicationSegments(analysis, model));
      const planError = segmentPlanError(segments, analysis.duration, model);
      if (planError) throw new Error(planError);
      const duration = model.defaultDuration; // Legacy recovery fallback only; new requests use each segment.
      const aspectRatio = sourceAspectRatio(analysis);
      if (!model.aspectRatios.some((a) => a.value === aspectRatio))
        throw new Error(i18n.t("hypit.replication.parameters"));
      const resolution = data.replicationResolution ?? model.defaultResolution;
      if (model.resolutions?.length && !model.resolutions.some((r) => r.value === resolution))
        throw new Error(i18n.t("hypit.replication.parameters"));
      const project = await hypitGateway.project("", true);
      current();
      await hypitGateway.save(
        project.project,
        "replication.json",
        JSON.stringify({ analysis, model: model.id, segments, aspectRatio, prompt, images }, null, 2),
        "",
      );
      run = {
        project: project.project,
        model: model.id,
        duration,
        aspectRatio,
        resolution: data.replicationResolution ?? model.defaultResolution,
        prompt,
        images,
        source: analysis.source,
        segments,
        stage: "generating",
      };
      await update({
        replicationRun: run,
        projectPath: project.project,
        buildId: "",
        requestId: "",
        buildState: "",
        importedBuildId: "",
        outputName: "final.video",
        error: "",
      });
    }
    if (!run) return;
    const save = async () => {
      await update({ replicationRun: structuredClone(run!) });
    };
    if (run.stage === "generating") {
      for (let i = 0; i < run.segments.length; i++) {
        const segment = run.segments[i];
        if (segment.output) continue;
        progress(i18n.t("hypit.replication.generating", { current: i + 1, total: run.segments.length }));
        if (!segment.jobId) {
          if (segment.requestId) throw new Error(i18n.t("hypit.replication.uncertain"));
          segment.source ??= (
            await renderVideoEdit({
              sourcePath: run.source,
              trimStart: segment.start,
              trimEnd: segment.end,
              audioMode: "keep",
            })
          ).outputPath;
          const images: string[] = [];
          for (const image of run.images) images.push(await imageUrlToDataUrl(image));
          current();
          segment.requestId = crypto.randomUUID();
          segment.state = "submitting";
          await save();
          // Persist intent before the one permitted submission. An ambiguous failure cannot replay.
          const job = await canvasAiGateway.submitGenerateVideoJob({
            clientJobId: segment.requestId,
            model: run.model,
            prompt: segmentPrompt(run.prompt, { ...segment, duration: segment.duration ?? run.duration }),
            duration: segment.duration ?? run.duration,
            aspectRatio: run.aspectRatio,
            videoResolution: run.resolution,
            imageMode: "reference",
            referenceImages: images,
            extraParams: { reference_videos: [segment.source] },
          });
          segment.jobId = job.jobId;
          segment.state = "running";
          await save();
        }
        const deadline = Date.now() + 25 * 60_000;
        while (!segment.output && Date.now() < deadline) {
          current();
          const state = await canvasAiGateway.getGenerateVideoJob(segment.jobId);
          if (state.status === "succeeded" && state.result) {
            segment.output = await persistVideoLocally(state.result);
            segment.state = "complete";
            await save();
            break;
          }
          if (["failed", "canceled", "cancelled"].includes(state.status)) {
            segment.state = "failed";
            await save();
            throw new Error(state.error || i18n.t("hypit.replication.failed"));
          }
          if (state.status === "not_found") throw new Error(i18n.t("hypit.replication.uncertain"));
          await new Promise((resolve) => setTimeout(resolve, 5000));
        }
        if (!segment.output) throw new Error(i18n.t("hypit.replication.waitTimeout"));
      }
      for (const segment of run.segments) {
        if (segment.dialogueMode === "silent" && segment.output && !segment.audioPrepared) {
          segment.output = (await renderVideoEdit({ sourcePath: segment.output, audioMode: "mute" })).outputPath;
          segment.audioPrepared = true;
          await save();
        }
      }
      run.stage = "composing";
      await save();
    }
    if (run.stage === "composing") {
      progress(i18n.t("hypit.replication.composing"));
      data = current();
      if (!data.requestId) {
        const paths: string[] = [];
        for (const segment of run.segments) paths.push(await hypitGateway.importAsset(run.project, segment.output!));
        const project = await hypitGateway.project(run.project);
        await hypitGateway.save(
          run.project,
          "main.svml",
          composeHypitReplication(paths, run.aspectRatio),
          project.source,
        );
        await hypitGateway.execute(run.project, "check");
        await hypitGateway.execute(run.project, "prepare");
        current();
        await executeHypitNode(id, "build");
      }
      const deadline = Date.now() + 20 * 60_000;
      while (Date.now() < deadline) {
        data = current();
        if (!data.buildId) throw new Error(i18n.t("hypit.replication.uncertain"));
        await executeHypitNode(id, "status");
        data = current();
        if (data.buildState === "complete") {
          await executeHypitNode(id, "get");
          run.stage = "complete";
          await save();
          progress(i18n.t("hypit.replication.done"));
          return;
        }
        if (["failed", "cancelled"].includes(data.buildState ?? ""))
          throw new Error(i18n.t("hypit.replication.failed"));
        await new Promise((resolve) => setTimeout(resolve, 5000));
      }
      throw new Error(i18n.t("hypit.replication.waitTimeout"));
    }
  } finally {
    active.delete(id);
  }
}
