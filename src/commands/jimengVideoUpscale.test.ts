import { beforeEach, describe, expect, it, vi } from "vitest";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { useJimengCanvasCliStore } from "@/stores/jimengCanvasCliStore";
import { JIMENG_VIDEO_UPSCALE_MODELS, upscaleJimengCanvasVideo, upscaleVideo } from "./ai";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(), isTauri: vi.fn() }));

beforeEach(() => {
  vi.mocked(invoke).mockReset();
  vi.mocked(isTauri).mockReset().mockReturnValue(false);
  useJimengCanvasCliStore.setState({ executable: "dreamina-canvas" });
});

describe("即梦视频超清桌面命令参数", () => {
  it("执行和旧任务重试均使用画布 CLI 设置，忽略旧 dreamina 路径", async () => {
    vi.mocked(isTauri).mockReturnValue(true);
    vi.mocked(invoke).mockResolvedValue("C:/cache/upscaled.mp4");
    useJimengCanvasCliStore.setState({ executable: "C:/LenTalk/tools/dreamina-canvas.exe" });

    await upscaleVideo({
      videoSource: "C:/cache/source.mp4",
      model: "jimeng-cli/video-upscale",
      extra_params: {
        video_upscale_provider: "jimeng-canvas",
        jimeng_executable: "C:/old/dreamina.exe",
        jimeng_resolution: "4K",
      },
    });

    expect(invoke).toHaveBeenCalledWith("upscale_jimeng_canvas_video", {
      request: {
        executable: "C:/LenTalk/tools/dreamina-canvas.exe",
        videoSource: "C:/cache/source.mp4",
        resolution: "4K",
      },
    });
  });

  it("从超分入口向 Rust 传递 camelCase 视频源和积分上限", async () => {
    vi.mocked(isTauri).mockReturnValue(true);
    vi.mocked(invoke).mockResolvedValue("C:/cache/upscaled.mp4");

    await expect(upscaleVideo({
      videoSource: "C:/视频素材/source clip.mp4",
      model: "jimeng-cli/video-upscale",
      extra_params: {
        video_upscale_provider: "jimeng-canvas",
        jimeng_executable: "dreamina-canvas",
        jimeng_resolution: "4K",
        jimeng_model: "video_upscale_mediakit_professional",
        jimeng_credit_ceiling: 120,
      },
    })).resolves.toBe("C:/cache/upscaled.mp4");

    expect(invoke).toHaveBeenCalledExactlyOnceWith("upscale_jimeng_canvas_video", {
      request: {
        executable: "dreamina-canvas",
        videoSource: "C:/视频素材/source clip.mp4",
        resolution: "4K",
        model: "video_upscale_mediakit_professional",
        creditCeiling: 120,
      },
    });
  });

  it("保留客户端任务 ID，允许省略可选超清参数", async () => {
    vi.mocked(isTauri).mockReturnValue(true);
    vi.mocked(invoke).mockResolvedValue("C:/cache/upscaled.mp4");

    await upscaleJimengCanvasVideo({
      client_job_id: "upscale-job-1",
      executable: "dreamina-canvas",
      video_source: "https://example.com/source.mp4",
      resolution: "1080P",
    });

    expect(invoke).toHaveBeenCalledExactlyOnceWith("upscale_jimeng_canvas_video", {
      request: {
        clientJobId: "upscale-job-1",
        executable: "dreamina-canvas",
        videoSource: "https://example.com/source.mp4",
        resolution: "1080P",
      },
    });
  });
});

describe("即梦画布视频超清模型清单", () => {
  it("包含四款火山超清模型，id 与 CLI model_name 枚举一致", () => {
    const ids = JIMENG_VIDEO_UPSCALE_MODELS.map((model) => model.id);
    expect(ids).toContain("video_upscale_mediakit_professional");
    expect(ids).toContain("video_upscale_mediakit_fast");
    expect(ids).toContain("video_upscale_mediakit_standard");
    expect(ids).toContain("video_upscale_mediakit_generative");
  });

  it("火山大模型超清 / 专业超清有对应中文名", () => {
    const generative = JIMENG_VIDEO_UPSCALE_MODELS.find(
      (model) => model.id === "video_upscale_mediakit_generative",
    );
    const professional = JIMENG_VIDEO_UPSCALE_MODELS.find(
      (model) => model.id === "video_upscale_mediakit_professional",
    );
    expect(generative?.label).toBe("火山大模型超清");
    expect(professional?.label).toBe("火山专业超清");
  });

  it("额外包含 Paz 超分模型", () => {
    expect(JIMENG_VIDEO_UPSCALE_MODELS.some((model) => model.id === "video_upscale_paz")).toBe(true);
  });

  it("每个模型都有 label 和 desc，供下拉展示", () => {
    for (const model of JIMENG_VIDEO_UPSCALE_MODELS) {
      expect(model.label.trim().length).toBeGreaterThan(0);
      expect(model.desc.trim().length).toBeGreaterThan(0);
    }
  });
});

describe("upscaleVideo 分发顺序", () => {
  /**
   * 回归：即梦渠道的 model 是 `jimeng-cli/video-upscale`，不是 `custom:*`。
   * 以前 `custom:*` 校验排在最前面，用户点「即梦火山超清」会被判成
   * 「视频超分仅支持自定义平台(custom:*)模型」，压根走不到 CLI 分支。
   */
  it("即梦渠道不会被 custom:* 校验挡住", async () => {
    await expect(
      upscaleVideo({
        videoSource: "C:/cache/source.mp4",
        model: "jimeng-cli/video-upscale",
        extra_params: {
          video_upscale_provider: "jimeng-canvas",
          jimeng_executable: "dreamina-canvas",
          jimeng_resolution: "4K",
          jimeng_model: "video_upscale_mediakit_professional",
        },
      }),
    ).rejects.toThrow(/桌面端/);
  });

  it("非 custom:* 且不是即梦渠道时，仍然给出可读的自定义平台提示", async () => {
    await expect(
      upscaleVideo({
        videoSource: "C:/cache/source.mp4",
        model: "unknown/video-upscale",
        extra_params: {},
      }),
    ).rejects.toThrow(/仅支持自定义平台/);
  });
});
