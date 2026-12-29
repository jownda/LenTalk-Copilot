// ---------------------------------------------------------------------------
// 即梦扒剧本（jimeng-novel）命令封装。
//
// 一次流程：
//   视频画面分析（video analyze / video breakdown）
//   → 台词转写（transcribe）
//   → DreamScript 生成分集大纲 / 单集剧本（script outline / script episode）
//
// 后端在 Rust 里按阶段跑 CLI，并通过事件把进度和日志回传给界面。
// ---------------------------------------------------------------------------

import { invoke, isTauri } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";

export const JIMENG_NOVEL_PAJUBEN_PROGRESS_EVENT = "jimeng-novel-pajuben://progress";

export type JimengNovelVideoAnalysisMode = "analyze" | "breakdown";
export type JimengNovelScriptOutputType = "outline" | "episode";
export type JimengNovelScriptLocalization = "cn" | "i18n";

export interface JimengNovelExtractRequest {
  executable: string;
  runId: string;
  sourceVideo: string;
  videoAnalysis: JimengNovelVideoAnalysisMode;
  extractDialogue: boolean;
  outputType: JimengNovelScriptOutputType;
  episodeCount?: number | null;
  episodeNumber?: number | null;
  modelKey?: string | null;
  scriptLocalization?: JimengNovelScriptLocalization | null;
  idea?: string | null;
  refContent?: string | null;
  characters?: string | null;
  storyEngine?: string | null;
  currentEpisodeSummary?: string | null;
  plotPositioning?: string | null;
  worldSetting?: string | null;
  historySummary?: string | null;
  previousScript?: string | null;
  futureSummary?: string | null;
  requirement?: string | null;
  stageContent?: string | null;
  stageEpisodeRange?: string | null;
  stageSequence?: number | null;
  outputDir?: string | null;
}

export interface JimengNovelExtractResult {
  content: string;
  outputPath: string | null;
  analysisMode: JimengNovelVideoAnalysisMode;
  analysisText: string;
  transcriptText: string;
  transcriptPath: string | null;
  warnings: string[];
  canvasUrl: string | null;
  logs: string[];
  elapsedMs: number;
}

export interface JimengNovelExtractProgress {
  runId: string;
  stage: string;
  percent: number;
  text: string;
  log: string | null;
  isError: boolean;
}

function requireDesktop(): void {
  if (!isTauri()) {
    throw new Error("即梦扒剧本只能在 LenTalk 桌面端运行，请打开桌面应用后再操作。");
  }
}

export function makeJimengNovelRunId(prefix = "jimeng-pajuben"): string {
  try {
    if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
      return `${prefix}-${crypto.randomUUID()}`;
    }
  } catch {
    // ignore and fall back below
  }
  return `${prefix}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

export async function runJimengNovelExtract(
  request: JimengNovelExtractRequest,
): Promise<JimengNovelExtractResult> {
  requireDesktop();
  return await invoke<JimengNovelExtractResult>("jimeng_novel_extract_script", { request });
}

export async function cancelJimengNovelExtract(runId: string): Promise<boolean> {
  requireDesktop();
  return await invoke<boolean>("jimeng_novel_extract_cancel", { runId });
}

export function onJimengNovelExtractProgress(
  handler: (payload: JimengNovelExtractProgress) => void,
): Promise<UnlistenFn> {
  return listen<JimengNovelExtractProgress>(JIMENG_NOVEL_PAJUBEN_PROGRESS_EVENT, (event) =>
    handler(event.payload),
  );
}