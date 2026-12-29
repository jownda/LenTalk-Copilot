import { create } from "zustand";
import { persist } from "zustand/middleware";

import type {
  JimengNovelScriptLocalization,
  JimengNovelScriptOutputType,
  JimengNovelVideoAnalysisMode,
} from "@/commands/jimengNovelPajuben";

export interface JimengNovelPajubenOptions {
  /** 看视频方式：画面解析 / 全片拆解 */
  videoAnalysis: JimengNovelVideoAnalysisMode;
  /** 是否调用 transcribe 提取台词 */
  extractDialogue: boolean;
  /** 输出：分集大纲 / 单集剧本 */
  outputType: JimengNovelScriptOutputType;
  /** 分集大纲的总集数（字符串，方便输入框编辑） */
  episodeCount: string;
  /** 单集剧本的集号 */
  episodeNumber: string;
  /** DreamScript 剧本模型 key；留空使用 CLI 默认 script_bird */
  modelKey: string;
  scriptLocalization: JimengNovelScriptLocalization;
}

interface JimengNovelPajubenStore extends JimengNovelPajubenOptions {
  setOptions: (patch: Partial<JimengNovelPajubenOptions>) => void;
}

export const DEFAULT_JIMENG_NOVEL_PAJUBEN_OPTIONS: JimengNovelPajubenOptions = {
  videoAnalysis: "analyze",
  extractDialogue: true,
  outputType: "episode",
  episodeCount: "3",
  episodeNumber: "1",
  modelKey: "",
  scriptLocalization: "cn",
};

export const useJimengNovelPajubenStore = create<JimengNovelPajubenStore>()(
  persist(
    (set) => ({
      ...DEFAULT_JIMENG_NOVEL_PAJUBEN_OPTIONS,
      setOptions: (patch) => set(patch),
    }),
    {
      name: "lentalk-jimeng-novel-pajuben",
      version: 1,
      // 旧版本可能把「提取台词」的关闭状态持久化了下来；升级后强制恢复默认开启。
      migrate: (persisted) => {
        const state: JimengNovelPajubenOptions = {
          ...DEFAULT_JIMENG_NOVEL_PAJUBEN_OPTIONS,
          ...(persisted as Partial<JimengNovelPajubenOptions> | undefined),
          extractDialogue: true,
          // 一个视频默认扒成 1 集剧本，旧版本持久化的其他集号/大纲模式统一纠正。
          outputType: "episode",
          episodeNumber: "1",
        };
        return state;
      },
      partialize: (state) => ({
        videoAnalysis: state.videoAnalysis,
        // 「提取台词」不持久化：每次启动都默认开启，避免关闭状态一直沿用导致剧本自编对白。
        outputType: state.outputType,
        episodeCount: state.episodeCount,
        modelKey: state.modelKey,
        scriptLocalization: state.scriptLocalization,
      }),
    },
  ),
);