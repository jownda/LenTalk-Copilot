import { describe, it, expect } from "vitest";
import { sourceAspectRatio, sourceAspectSupported } from "./hypitSourceAspect";
import { dialogueEdit } from "./hypitDialogue";
import { closestDuration, durationChoices, segmentPlanError, suggestReplicationSegments } from "./hypitSegmentPlan";
import { composeHypitReplication } from "./hypitReplicationPlan";
import type { VideoModelDefinition } from "../models/types";
import type { ReplicationAnalysis } from "../domain/hypitReplication";
const model = {
  durationOptions: [5, 10, 15, 30],
  defaultDuration: 5,
  aspectRatios: [{ value: "9:16" }],
} as VideoModelDefinition;
describe("source matching", () => {
  it("matches landscape and portrait source dimensions", () => {
    expect(sourceAspectRatio({ width: 1080, height: 1920 })).toBe("9:16");
    expect(sourceAspectRatio({ width: 960, height: 540 })).toBe("16:9");
    expect(sourceAspectSupported({ width: 1920, height: 1080 }, model)).toBe(false);
  });
  it("preserves original speech unless revised", () => {
    const segment = { start: 0, end: 5, originalDialogue: "original" };
    expect(dialogueEdit(segment, "").dialogueMode).toBe("keep");
    expect(dialogueEdit(segment, "original").dialogueMode).toBe("keep");
    expect(dialogueEdit(segment, "changed").dialogueMode).toBe("replace");
    expect(segment.originalDialogue).toBe("original");
  });
  it("allows rounded totals and keeps a short source intact", () => {
    expect(segmentPlanError([{ start: 0, end: 14, duration: 15 }], 14, model)).toBe("");
    const segments = suggestReplicationSegments(
      { duration: 14.12, scenes: [] } as unknown as ReplicationAnalysis,
      model,
    );
    expect(segments).toHaveLength(1);
    expect(segments[0].duration).toBe(15);
    expect(segmentPlanError(segments, 14.12, model)).toBe("");
  });
  it("rounds upward, respects a four second floor and fixed model options", () => {
    const flexible = { ...model, durationOptions: [2, 3, 4, 5, 6, 7, 8, 9, 10, 15, 30] };
    expect(closestDuration(1.5, flexible)).toBe(4);
    expect(closestDuration(4.5, flexible)).toBe(5);
    expect(durationChoices(flexible)[0]).toBe(4);
    expect(closestDuration(6, model)).toBe(10);
    expect(segmentPlanError([{ start: 0, end: 5, duration: 4.5 }], 5, flexible)).not.toBe("");
    expect(segmentPlanError([{ start: 0, end: 2, duration: 2 }], 2, flexible)).not.toBe("");
  });
  it("composes actual output durations without source-length trimming", () => {
    const text = composeHypitReplication(["./a.mp4", "./b.mp4"], "9:16");
    expect(text).toContain("for={media0.extent}");
    expect(text).toContain("for={media1.extent}");
    expect(text).toContain('width="720" height="1280"');
  });
});
