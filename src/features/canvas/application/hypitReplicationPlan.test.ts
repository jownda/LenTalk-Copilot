import { describe, expect, it } from "vitest";
import { parseAnalysis, sampleTimes } from "./hypitAnalysis";
import { composeHypitReplication, replicationPrompt, replicationSegments } from "./hypitReplicationPlan";
import type { ReplicationAnalysis } from "../domain/hypitReplication";
const analysis: ReplicationAnalysis = {
  source: "source.mp4",
  duration: 12,
  width: 640,
  height: 360,
  sampleTimes: [0.05],
  summary: "two people",
  scenes: [],
  elements: [
    {
      id: "p1",
      kind: "person",
      name: "left",
      description: "red shirt on left",
      time: 0.05,
      box: [0, 0, 0.5, 1],
      thumbnail: "crop.jpg",
      replacementText: "blue suit",
      replacementImage: "replacement.png",
    },
    {
      id: "p2",
      kind: "person",
      name: "right",
      description: "person on right",
      time: 0.05,
      box: [0.5, 0, 0.5, 1],
      thumbnail: "crop2.jpg",
    },
  ],
};
describe("Hypit replication plan", () => {
  it("samples throughout source and refuses silently truncated analysis", () => {
    expect(sampleTimes(5, 2)).toEqual([0.05, 2.05, 4.05]);
    expect(() => sampleTimes(1000, 0.5)).toThrow();
  });
  it("accepts bounded evidence and rejects hallucinated crop times and coordinates", () => {
    const raw = {
      summary: "person",
      elements: [analysis.elements[0]],
      scenes: [{ start: 0, end: 12, description: "scene" }],
    };
    expect(parseAnalysis(JSON.stringify(raw), [0.05], 12).elements[0].name).toBe("left");
    expect(() =>
      parseAnalysis(JSON.stringify({ ...raw, elements: [{ ...raw.elements[0], time: 9 }] }), [0.05], 12),
    ).toThrow();
    expect(() =>
      parseAnalysis(JSON.stringify({ ...raw, elements: [{ ...raw.elements[0], box: [0.9, 0, 0.5, 1] }] }), [0.05], 12),
    ).toThrow();
  });
  it("binds replacement images only to their selected element", () => {
    const result = replicationPrompt(analysis);
    expect(result.images).toEqual(["replacement.png"]);
    expect(result.prompt).toContain("[IMAGE_1]");
    expect(result.prompt).toContain("red shirt on left");
    expect(result.prompt).not.toContain("person on right");
  });
  it("carries the agreed brief and treatment into the generation prompt", () => {
    const result = replicationPrompt(analysis, false, {
      brief: "remake as a calm product film",
      treatment: "slow push-in, warm light, keep both speakers",
    });
    expect(result.prompt).toContain("remake as a calm product film");
    expect(result.prompt).toContain("slow push-in, warm light, keep both speakers");
    expect(result.prompt).toContain("Overall creative direction");
  });
  it("covers the entire video without overlaps", () =>
    expect(replicationSegments(12, 5)).toEqual([
      { start: 0, end: 5 },
      { start: 5, end: 10 },
      { start: 10, end: 12 },
    ]));
  it("authors Hypit composition with media-dependent timing and separate audio", () => {
    const text = composeHypitReplication(["./assets/clip.mp4", "./assets/clip.mp4"], "16:9");
    expect(text).toContain("for={media1.extent}");
    expect(text).toContain("source={sound.audio}");
  });
});
