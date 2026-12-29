import { describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(), isTauri: vi.fn() }));

import { parseJimengCanvasImageResult } from "./jimengCanvasCli";

describe("即梦画布 CLI 多图结果解析", () => {
  it("MJ 8.2 一档 4 张的 JSON 路径数组全部保留", () => {
    const raw = JSON.stringify([
      "D:/cache/canvas-run.png",
      "D:/cache/canvas-run-2.png",
      "D:/cache/canvas-run-3.png",
      "D:/cache/canvas-run-4.png",
    ]);
    expect(parseJimengCanvasImageResult(raw)).toEqual([
      "D:/cache/canvas-run.png",
      "D:/cache/canvas-run-2.png",
      "D:/cache/canvas-run-3.png",
      "D:/cache/canvas-run-4.png",
    ]);
  });

  it("单图数组仍解析为一张，旧版纯路径字符串兼容", () => {
    expect(parseJimengCanvasImageResult(JSON.stringify(["C:/a.png"]))).toEqual(["C:/a.png"]);
    expect(parseJimengCanvasImageResult("C:/a.png")).toEqual(["C:/a.png"]);
    expect(parseJimengCanvasImageResult("  ")).toEqual([]);
  });
});