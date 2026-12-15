import { describe, expect, it } from "vitest";
import { attachTranscriptToSegments } from "./hypitTranscript";
import type { ReplicationSegment } from "../domain/hypitReplication";

const segments: ReplicationSegment[] = [
  { start: 0, end: 5, duration: 5 },
  { start: 5, end: 10, duration: 5 },
  { start: 10, end: 12, duration: 4 },
];

describe("attachTranscriptToSegments", () => {
  it("assigns each line to the segment containing its midpoint without duplication", () => {
    const result = attachTranscriptToSegments(segments, [
      { start: 0.2, end: 1.4, speaker: "Host", text: "hello" },
      { start: 5.1, end: 6.0, speaker: "Guest", text: "hi back" },
      { start: 11.0, end: 11.8, speaker: "Host", text: "bye" },
    ]);
    expect(result[0].originalDialogue).toBe("Host: hello");
    expect(result[1].originalDialogue).toBe("Guest: hi back");
    expect(result[2].originalDialogue).toBe("Host: bye");
  });

  it("keeps a line entirely in one segment when it crosses a boundary", () => {
    const result = attachTranscriptToSegments(segments, [
      { start: 4.5, end: 5.5, speaker: "Host", text: "boundary line" },
    ]);
    // Midpoint is exactly 5.0, which belongs to the second segment ([5,10)).
    expect(result[0].originalDialogue).toBe("");
    expect(result[1].originalDialogue).toBe("Host: boundary line");
  });

  it("accumulates multiple lines in one segment and ignores lines outside the range", () => {
    const result = attachTranscriptToSegments(segments, [
      { start: 1, end: 2, speaker: "A", text: "first" },
      { start: 3, end: 4, speaker: "B", text: "second" },
      { start: 20, end: 21, speaker: "A", text: "out of range" },
    ]);
    expect(result[0].originalDialogue).toBe("A: first\nB: second");
    expect(result.every((s) => !(s.originalDialogue ?? "").includes("out of range"))).toBe(true);
  });

  it("does not mutate the input segments", () => {
    attachTranscriptToSegments(segments, [{ start: 1, end: 2, speaker: "A", text: "first" }]);
    expect(segments[0].originalDialogue).toBeUndefined();
  });
});
