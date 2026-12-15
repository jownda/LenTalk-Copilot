import type { ReplicationAnalysis, ReplicationElement, ReplicationRun, ReplicationSegment } from "../domain/hypitReplication";
import type { VideoModelDefinition } from "../models/types";
import { resolveVideoReferenceSupport } from "../models/videoReferenceSupport";
import { resolveVideoModelProfile, type VideoProfileId } from "../models/videoProfiles";
import i18n from "@/i18n";

export function replicationModelError(model: VideoModelDefinition | undefined, images: number): string {
  if (!model) return i18n.t("hypit.replication.noVideoModel");
  const profile = (model.profileId ?? resolveVideoModelProfile(model.id)?.id) as VideoProfileId;
  if (!resolveVideoReferenceSupport(profile, model.id, model.maxReferenceVideos).supported)
    return i18n.t("hypit.replication.unsupportedVideo");
  if (model.profileStatus === "pending-adaptation")
    return model.profileUnavailableReason || i18n.t("hypit.replication.unsupportedVideo");
  if (model.maxReferenceImages != null && images > model.maxReferenceImages)
    return i18n.t("hypit.replication.tooManyImages", { count: model.maxReferenceImages });
  return "";
}
export function replicationPrompt(
  analysis: ReplicationAnalysis,
  allowUnchanged = false,
  direction?: { brief?: string; treatment?: string },
) {
  const images: string[] = [];
  const replacements = analysis.elements
    .filter((e) => e.replacementImage || e.replacementText?.trim())
    .map((e) => {
      let reference = "";
      if (e.replacementImage) {
        images.push(e.replacementImage);
        reference = "[IMAGE_" + images.length + "]";
      }
      return {
        original: { kind: e.kind, name: e.name, description: e.description, atSeconds: e.time },
        replacementImage: reference,
        replacementDescription: e.replacementText?.trim() || "",
      };
    });
  if (!replacements.length && !allowUnchanged) throw new Error(i18n.t("hypit.replication.noReplacements"));
  const brief = direction?.brief?.trim();
  const treatment = direction?.treatment?.trim();
  const creative = brief || treatment
    ? "Overall creative direction agreed with the director (the Brief is the goal, the Treatment is the creative answer). Honor it across every excerpt.\n" +
      JSON.stringify({ brief: brief || "", treatment: treatment || "" }) + "\n"
    : "";
  return {
    images,
    prompt:
      "Recreate the supplied reference video with the element replacements below and the per-excerpt dialogue/direction instructions that follow. Each replacement image belongs only to its named source element. Preserve other people, products, environment, action sequence and camera movement. Maintain replacements consistently across shots. Do not infer spoken words from visual analysis. Do not add captions or overlays. The source video is the temporal reference. Visual observations are sampled evidence, not exact cut detection.\n" +
      creative +
      JSON.stringify({ summary: analysis.summary, scenes: analysis.scenes, replacements }),
  };
}
export function replicationSegments(duration: number, chunk: number) {
  if (!Number.isFinite(duration) || duration <= 0 || !Number.isFinite(chunk) || chunk <= 0)
    throw new Error("Invalid video duration");
  if (Math.ceil(duration / chunk) > 100) throw new Error(i18n.t("hypit.replication.tooManySegments"));
  return Array.from({ length: Math.ceil(duration / chunk) }, (_, i) => ({
    start: i * chunk,
    end: Math.min(duration, (i + 1) * chunk),
  }));
}
const xml = (value: string) =>
  value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
export function composeHypitReplication(paths: string[], aspect: string): string {
  if (!paths.length) throw new Error("No video outputs");
  const [w, h] = aspect.split(":").map(Number);
  if (!w || !h) throw new Error("Invalid aspect ratio");
  const width = Math.round((w >= h ? 1280 : 720) / 2) * 2;
  const height = Math.round((width * h) / w / 2) * 2;
  const lines = [
    '<?svml using="@hypit/markup@1"?>',
    "<svml>",
    '<import as="asset" from="@hypit/media@1"/>',
    '<import as="mediaop" from="@hypit/media-operations@1"/>',
    '<import as="time" from="@hypit/timeline-author@1"/>',
    '<import as="space" from="@hypit/spatial@1"/>',
    '<import as="visual" from="@hypit/visual-track@1"/>',
    '<import as="audio" from="@hypit/audio-track@1"/>',
    '<import as="film" from="@hypit/film@1"/>',
    '<import as="html" from="@hypit/html-video@1"/>',
    '<import as="style" source="./style.svs"/>',
    '<time:Clock id="clock" frame-rate="30"/>',
    '<space:Canvas id="canvas" width="' + width + '" height="' + height + '"/>',
  ];
  paths.forEach((p, i) =>
    lines.push(
      '<asset:Video id="asset' + i + '" src="' + xml(p) + '"/>',
      '<mediaop:Normalize id="media' +
        i +
        '" source={asset' +
        i +
        '} video="primary-moving" audio="default" span-authority="video" clock={clock}/>',
    ),
  );
  lines.push('<time:Timeline id="program" clock={clock} end="clip' + (paths.length - 1) + '.end">');
  paths.forEach((_, i) =>
    lines.push(
      '<time:Window id="clip' +
        i +
        '" from="' +
        (i ? "clip" + (i - 1) + ".end" : "start") +
        ('" for={media' + i + ".extent}/>"),
    ),
  );
  lines.push("</time:Timeline>", '<visual:Track id="picture" timeline={program.timeline}>');
  paths.forEach((_, i) =>
    lines.push(
      '<visual:Clip id="picture' +
        i +
        '" media={media' +
        i +
        ".media} during={program.clip" +
        i +
        '} frame={canvas.bounds} z="10" fit="contain"/>',
    ),
  );
  lines.push("</visual:Track>", '<audio:Track id="sound" timeline={program.timeline}>');
  paths.forEach((_, i) =>
    lines.push('<audio:Clip id="sound' + i + '" source={media' + i + ".media} during={program.clip" + i + "}/>"),
  );
  lines.push(
    "</audio:Track>",
    '<film:Film id="main" canvas={canvas.canvas} timeline={program.timeline} appearance={style.film.main}>',
    "<film:Track source={picture.visual}/>",
    "<film:Track source={sound.audio}/>",
    "</film:Film>",
    '<html:Video id="final" composition={main.composition} timeline={program.timeline}/>',
    "</svml>",
  );
  return lines.join("\n");
}

export interface HypitBuildSegment extends ReplicationSegment {
  sourceAsset: string;
  replacementAssets: Array<{ element: ReplicationElement; asset: string }>;
}

function authorModel(modelId: string) {
  const normalized = modelId.toLowerCase();
  if (normalized.includes("happywan-prime")) return { namespace: "hw", module: "@hypit/happywan@1", tag: "ReferenceVideo", model: "happywan-prime", seedance: false };
  if (normalized.includes("happywan")) return { namespace: "hw", module: "@hypit/happywan@1", tag: "ReferenceVideo", model: "happywan", seedance: false };
  return { namespace: "seedance", module: "@hypit/seedance@1", tag: "ReferenceVideo", model: "2.5", seedance: true };
}

/** Build the actual generation dependency graph; Hypit Runtime owns every paid request and final composition. */
export function composeHypitBuildSource(input: {
  analysis: ReplicationAnalysis;
  segments: HypitBuildSegment[];
  modelId: string;
  aspectRatio: string;
  resolution: string;
}): string {
  if (!input.segments.length) throw new Error("No video segments to build");
  const spec = authorModel(input.modelId);
  const [widthRatio, heightRatio] = input.aspectRatio.split(":").map(Number);
  if (!widthRatio || !heightRatio) throw new Error("Invalid source aspect ratio");
  const width = Math.round((widthRatio >= heightRatio ? 1280 : 720) / 2) * 2;
  const height = Math.round((width * heightRatio) / widthRatio / 2) * 2;
  const lines = [
    '<?svml using="@hypit/markup@1"?>',
    "<svml>",
    '<import as="asset" from="@hypit/media@1"/>',
    '<import as="mediaop" from="@hypit/media-operations@1"/>',
    '<import as="text" from="@hypit/text@1"/>',
    '<import as="time" from="@hypit/timeline-author@1"/>',
    '<import as="space" from="@hypit/spatial@1"/>',
    '<import as="visual" from="@hypit/visual-track@1"/>',
    '<import as="audio" from="@hypit/audio-track@1"/>',
    '<import as="film" from="@hypit/film@1"/>',
    '<import as="html" from="@hypit/html-video@1"/>',
    '<import as="style" source="./style.svs"/>',
    `<import as="${spec.namespace}" from="${spec.module}"/>`,
    '<time:Clock id="clock" frame-rate="30"/>',
    `<space:Canvas id="canvas" width="${width}" height="${height}"/>`,
  ];
  input.segments.forEach((segment, index) => {
    lines.push(`<asset:Video id="source${index + 1}" src="${xml(segment.sourceAsset)}"/>`);
    segment.replacementAssets.forEach(({ asset }, assetIndex) => {
      const id = `replacement${index + 1}_${assetIndex + 1}`;
      lines.push(`<asset:Image id="${id}" src="${xml(asset)}"/>`);
    });
    const replacementEvidence = segment.replacementAssets.map(({ element }, assetIndex) => ({
      reference: `[IMAGE_${assetIndex + 1}]`,
      target: { kind: element.kind, name: element.name, visibleFeatures: element.description },
      requestedAppearance: element.replacementText?.trim() || "Match the attached replacement image",
    }));
    const script = segment.dialogueMode === "replace"
      ? `Replace this segment's original spoken line with exactly: ${segment.dialogue?.trim() || ""}`
      : segment.dialogueMode === "silent"
        ? "Generate this segment without speech or sound."
        : `Preserve the original performance and spoken line where supported: ${segment.originalDialogue?.trim() || "[No transcript available]"}`;
    const prompt = [
      "Recreate this source excerpt as new video. Keep its action sequence, subject placement, scene, camera direction and movement unless the replacement instructions require a change.",
      `Source interval: ${segment.start.toFixed(3)}–${segment.end.toFixed(3)} seconds. Target duration: ${segment.duration} whole seconds.`,
      `Overall visual analysis: ${input.analysis.summary}`,
      `Segment shot direction: ${segment.direction?.trim() || "Follow the source action and camera."}`,
      `Dialogue instruction: ${script}`,
      `Element replacements: ${JSON.stringify(replacementEvidence)}`,
      "Do not add captions, titles, logos or extra people. Apply each replacement only to its named element.",
    ].join("\n");
    lines.push(`<text:Value id="prompt${index + 1}">${xml(prompt)}</text:Value>`);
    const authorModelAttribute = spec.seedance ? `model="${spec.model}"` : `model="${spec.model}"`;
    lines.push(`<${spec.namespace}:${spec.tag} id="generation${index + 1}" ${authorModelAttribute} prompt={prompt${index + 1}} duration="${segment.duration}" resolution="${xml(input.resolution)}" aspect-ratio="${xml(input.aspectRatio)}" generate-audio="${segment.dialogueMode === "silent" ? "false" : "true"}">`);
    if (spec.seedance) {
      const sourceHasPerson = segment.replacementAssets.some(({ element }) => element.kind === "person") || input.analysis.elements.some((element) => element.kind === "person");
      lines.push(`  <${spec.namespace}:Reference video={source${index + 1}.video} person-reference="${sourceHasPerson}"/>`);
      segment.replacementAssets.forEach(({ element }, assetIndex) => {
        const id = `replacement${index + 1}_${assetIndex + 1}`;
        lines.push(`  <${spec.namespace}:Reference image={${id}.image} person-reference="${element.kind === "person"}"/>`);
      });
    } else {
      lines.push(`  <${spec.namespace}:Reference video={source${index + 1}.video} />`);
      segment.replacementAssets.forEach((_replacement, assetIndex) => {
        const id = `replacement${index + 1}_${assetIndex + 1}`;
        lines.push(`  <${spec.namespace}:Reference image={${id}.image} />`);
      });
    }
    lines.push(`</${spec.namespace}:${spec.tag}>`);
    lines.push(`<mediaop:Normalize id="normalized${index + 1}" source={generation${index + 1}.video} video="primary-moving" audio="default" span-authority="video" clock={clock}/>`);
  });
  lines.push(`<time:Timeline id="program" clock={clock} end="clip${input.segments.length}.end">`);
  input.segments.forEach((_segment, index) => {
    lines.push(`<time:Window id="clip${index + 1}" from="${index ? `clip${index}.end` : "start"}" for={normalized${index + 1}.extent}/>`);
  });
  lines.push("</time:Timeline>", '<visual:Track id="picture" timeline={program.timeline}>');
  input.segments.forEach((_segment, index) => lines.push(`<visual:Clip id="picture${index + 1}" media={normalized${index + 1}.media} during={program.clip${index + 1}} frame={canvas.bounds} z="10" fit="cover"/>`));
  lines.push('</visual:Track>', '<audio:Track id="sound" timeline={program.timeline}>');
  input.segments.forEach((_segment, index) => lines.push(`<audio:Clip id="sound${index + 1}" source={normalized${index + 1}.media} during={program.clip${index + 1}}/>`));
  lines.push('</audio:Track>', '<film:Film id="main" canvas={canvas.canvas} timeline={program.timeline} appearance={style.film.main}><film:Track source={picture.visual}/><film:Track source={sound.audio}/></film:Film>', '<html:Video id="final" composition={main.composition} timeline={program.timeline}/>', '</svml>');
  return lines.join("\n");
}
export function hasUnresolvedReplication(run?: ReplicationRun) {
  return !!run && run.stage !== "complete";
}
