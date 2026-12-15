import { beforeEach, describe, expect, it, vi } from "vitest";
const mock = vi.hoisted(() => ({
  data: {} as Record<string, any>,
  submit: vi.fn(),
  poll: vi.fn(),
  project: vi.fn(),
  execute: vi.fn(),
  checkpoint: vi.fn(async () => {}),
  clip: vi.fn(async () => ({ outputPath: "clip.mp4" })),
  probe: vi.fn(),
}));
vi.mock("@/stores/canvasStore", () => ({
  useCanvasStore: {
    getState: () => ({
      nodes: [
        { id: "n", data: mock.data },
        { id: "video", type: "audioNode", data: { mediaType: "video", sourcePath: "original.mp4" } },
      ],
      edges: [{ source: "video", target: "n" }],
      updateNodeData: (_id: string, patch: unknown) => Object.assign(mock.data, patch),
    }),
  },
}));
vi.mock("@/stores/projectStore", () => ({
  useProjectStore: { getState: () => ({ currentProjectId: "p" }) },
  checkpointCurrentProject: mock.checkpoint,
}));
vi.mock("@/commands/hypit", () => ({
  hypitGateway: {
    project: mock.project,
    execute: mock.execute,
    importAsset: vi.fn(async () => "./assets/clip.mp4"),
    save: vi.fn(),
  },
}));
vi.mock("@/commands/videoEdit", () => ({ renderVideoEdit: mock.clip, probeVideoAudio: mock.probe }));
vi.mock("./canvasServices", () => ({
  canvasAiGateway: { submitGenerateVideoJob: mock.submit, getGenerateVideoJob: mock.poll },
}));
vi.mock("./hypitStudio", () => ({
  executeHypitNode: vi.fn(async (_id: string, action: string) => {
    if (action === "build")
      Object.assign(mock.data, { requestId: "build-request", buildId: "build-1", buildState: "working" });
    if (action === "status") mock.data.buildState = "complete";
  }),
}));
vi.mock("./imageData", () => ({ imageUrlToDataUrl: vi.fn(async (s: string) => s) }));
vi.mock("./mediaPersistence", () => ({ persistVideoLocally: vi.fn(async (s: string) => s) }));
vi.mock("../models/registry", () => ({
  getVideoModel: () => ({
    id: "test/model",
    profileId: "binghuo-video",
    defaultDuration: 5,
    durationOptions: [5, 8, 12, 30],
    defaultAspectRatio: "16:9",
    aspectRatios: [{ value: "16:9" }],
  }),
}));
import { runHypitReplication } from "./hypitReplication";
beforeEach(() => {
  vi.clearAllMocks();
  mock.data = {
    replicationVideoModel: "test/model",
    replicationAnalysis: {
      source: "original.mp4",
      duration: 5,
      width: 640,
      height: 360,
      summary: "a person",
      scenes: [],
      elements: [
        {
          id: "one",
          name: "person",
          kind: "person",
          description: "left person",
          time: 0,
          box: [0, 0, 0.5, 1],
          thumbnail: "thumb",
          replacementText: "blue coat",
        },
      ],
    },
  };
  mock.project.mockResolvedValue({ project: "D:/hypit", source: "old" });
  mock.execute.mockResolvedValue({});
  mock.submit.mockResolvedValue({ jobId: "job-1" });
  mock.poll.mockResolvedValue({ status: "succeeded", result: "result.mp4" });
  mock.probe.mockResolvedValue({ durationSec: 5 });
});
describe("replication submission recovery", () => {
  it("submits separate durations and dialogue for each segment", async () => {
    mock.probe.mockResolvedValueOnce({durationSec:12}).mockResolvedValueOnce({durationSec:12}).mockResolvedValueOnce({durationSec:8}).mockResolvedValueOnce({durationSec:8});
    mock.data.replicationAnalysis.duration = 20;
    mock.data.replicationAnalysis.elements = [];
    mock.data.replicationPlanSource = "original.mp4";
    mock.data.replicationSegments = [
      { start: 0, end: 8, duration: 12, dialogueMode: "replace", dialogue: "HOST: first line" },
      { start: 8, end: 20, duration: 8, dialogueMode: "replace", dialogue: "HOST: second line" },
    ];
    await runHypitReplication("n", false, () => {});
    expect(mock.submit.mock.calls.map(call => call[0].duration)).toEqual([12, 8]);
    expect(mock.submit.mock.calls[0][0].prompt).toContain("first line");
    expect(mock.submit.mock.calls[0][0].prompt).not.toContain("second line");
    expect(mock.submit.mock.calls[1][0].prompt).toContain("second line");
    expect(mock.submit.mock.calls[1][0].prompt).not.toContain("first line");
  });
  it("persists intent before submission and runs through Hypit composition", async () => {
    mock.submit.mockImplementation(async () => {
      expect(mock.data.replicationRun.segments[0].requestId).toBeTruthy();
      expect(mock.checkpoint).toHaveBeenCalled();
      return { jobId: "job-1" };
    });
    await runHypitReplication("n", false, () => {});
    expect(mock.submit).toHaveBeenCalledTimes(1);
    expect(mock.data.replicationRun.stage).toBe("complete");
    expect(mock.submit.mock.calls[0][0].extraParams.reference_videos).toEqual(["clip.mp4"]);
  });
  it("never resubmits after a lost submit response", async () => {
    mock.submit.mockRejectedValueOnce(new Error("transport lost"));
    await expect(runHypitReplication("n", false, () => {})).rejects.toThrow("transport lost");
    await expect(runHypitReplication("n", true, () => {})).rejects.toThrow();
    expect(mock.submit).toHaveBeenCalledTimes(1);
    expect(mock.poll).not.toHaveBeenCalled();
  });
  it("resumes only observation after polling disconnects", async () => {
    mock.poll.mockRejectedValueOnce(new Error("offline"));
    await expect(runHypitReplication("n", false, () => {})).rejects.toThrow("offline");
    await runHypitReplication("n", true, () => {});
    expect(mock.submit).toHaveBeenCalledTimes(1);
    expect(mock.data.replicationRun.stage).toBe("complete");
  });
  it("blocks simultaneous clicks before any asynchronous preparation", async () => {
    let release!: (value: unknown) => void;
    mock.project.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    );
    const first = runHypitReplication("n", false, () => {});
    await runHypitReplication("n", false, () => {});
    release({ project: "D:/hypit", source: "old" });
    await first;
    expect(mock.submit).toHaveBeenCalledTimes(1);
  });
});
