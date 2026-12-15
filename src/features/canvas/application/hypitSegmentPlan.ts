import type { ReplicationAnalysis, ReplicationSegment } from "../domain/hypitReplication";
import type { VideoModelDefinition } from "../models/types";
import i18n from "@/i18n";

export function durationChoices(model?: VideoModelDefinition): number[] {
  return [...new Set(model?.durationOptions.filter((d) => Number.isInteger(d) && d >= 4) ?? [])].sort((a, b) => a - b);
}
export function closestDuration(seconds: number, model: VideoModelDefinition): number {
  const choices = durationChoices(model);
  const minimum = Math.max(4, Math.ceil(seconds));
  return choices.find((d) => d >= minimum) ?? minimum;
}
// Scene boundaries are sampled visual evidence. The user reviews these suggestions before submitting.
export function suggestReplicationSegments(
  analysis: ReplicationAnalysis,
  model: VideoModelDefinition,
): ReplicationSegment[] {
  const choices = durationChoices(model),
    maximum = choices[choices.length - 1];
  if (!maximum || !Number.isFinite(analysis.duration) || analysis.duration <= 0) return [];
  // Keep a continuous scene intact; only split when the model ceiling requires it.
  const ranges = [{ start: 0, end: analysis.duration }];
  const result = ranges.flatMap((range) => {
    const count = Math.ceil((range.end - range.start) / maximum);
    if (count > 100) throw new Error(i18n.t("hypit.replication.tooManySegments"));
    return Array.from({ length: count }, (_, index) => {
      const start = range.start + ((range.end - range.start) * index) / count;
      const end = range.start + ((range.end - range.start) * (index + 1)) / count;
      return {
        start,
        end,
        duration: closestDuration(end - start, model),
        dialogueMode: "keep" as const,
        dialogue: "",
        direction: "",
      };
    });
  });
  if (result.length > 100) throw new Error(i18n.t("hypit.replication.tooManySegments"));
  return result;
}
// Optional scene-aligned planning: treat each sampled scene as a candidate excerpt,
// merge excerpts too short for the model's floor, and subdivide excerpts beyond its
// ceiling. Boundaries follow the observed shots instead of a naive equal split.
export function suggestSceneAlignedSegments(
  analysis: ReplicationAnalysis,
  model: VideoModelDefinition,
): ReplicationSegment[] {
  const choices = durationChoices(model);
  const maximum = choices[choices.length - 1];
  const floor = 4;
  if (!maximum || !Number.isFinite(analysis.duration) || analysis.duration <= 0) return [];
  const total = analysis.duration;
  const raw: Array<{ start: number; end: number }> = [];
  let cursor = 0;
  for (const scene of [...analysis.scenes].sort((a, b) => a.start - b.start)) {
    const start = Math.max(0, Math.min(scene.start, total));
    const end = Math.max(0, Math.min(scene.end, total));
    if (end - start < 0.1) continue;
    if (start > cursor + 0.1) raw.push({ start: cursor, end: start });
    raw.push({ start, end });
    cursor = Math.max(cursor, end);
  }
  if (cursor < total - 0.1) raw.push({ start: cursor, end: total });
  if (!raw.length) raw.push({ start: 0, end: total });

  const merged: Array<{ start: number; end: number }> = [];
  for (const block of raw) {
    const last = merged[merged.length - 1];
    if (last && block.end - block.start < floor && block.end - last.start <= maximum) {
      last.end = block.end;
    } else {
      merged.push({ ...block });
    }
  }
  if (merged.length > 1) {
    const tail = merged[merged.length - 1];
    if (tail.end - tail.start < floor) {
      merged[merged.length - 2].end = tail.end;
      merged.pop();
    }
  }

  const result: ReplicationSegment[] = [];
  for (const block of merged) {
    const length = block.end - block.start;
    const count = Math.max(1, Math.ceil(length / maximum));
    for (let i = 0; i < count; i++) {
      const start = block.start + (length * i) / count;
      const end = block.start + (length * (i + 1)) / count;
      result.push({
        start,
        end,
        duration: closestDuration(end - start, model),
        dialogueMode: "keep",
        dialogue: "",
      });
    }
  }
  if (result.length > 100) throw new Error(i18n.t("hypit.replication.tooManySegments"));
  return result;
}

export function segmentPlanError(
  segments: ReplicationSegment[],
  sourceDuration: number,
  model?: VideoModelDefinition,
): string {
  const options = durationChoices(model);
  if (!segments.length || segments.length > 100) return i18n.t("hypit.replication.invalidSegments");
  let previous = 0;
  for (const s of segments) {
    if (
      !Number.isFinite(s.start) ||
      !Number.isFinite(s.end) ||
      s.end - s.start < 0.1 ||
      Math.abs(s.start - previous) > 0.02 ||
      s.end > sourceDuration + 0.02
    )
      return i18n.t("hypit.replication.invalidSegments");
    if (!s.duration || !Number.isInteger(s.duration) || s.duration < 4 || !options.includes(s.duration))
      return i18n.t("hypit.replication.invalidDuration");
    if (s.dialogueMode === "replace" && !s.dialogue?.trim()) return i18n.t("hypit.replication.dialogueRequired");
    previous = s.end;
  }
  return Math.abs(previous - sourceDuration) > 0.02 ? i18n.t("hypit.replication.invalidSegments") : "";
}
export function segmentPrompt(base: string, segment: ReplicationSegment): string {
  const dialogue =
    segment.dialogueMode === "replace"
      ? "Replace the original speech ONLY in this excerpt with the exact dialogue below. Speaker labels identify roles and must not be spoken. Match visible speakers and lip movements. Do not repeat dialogue from other excerpts. Do not add subtitles.\n" +
        segment.dialogue?.trim()
      : segment.dialogueMode === "silent"
        ? "This excerpt must have no speech or sound."
        : "Preserve this excerpt's original spoken words and ambient audio where supported.";
  return (
    base +
    "\nSource excerpt: " +
    segment.start +
    "–" +
    segment.end +
    " seconds. Target output: " +
    segment.duration +
    " seconds. Apply only replacements relevant to this excerpt.\n" +
    dialogue +
    "\nShot direction: " +
    (segment.direction?.trim() || "Follow the source action and camera.")
  );
}
