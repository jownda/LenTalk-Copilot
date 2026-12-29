export interface JimengNovelAudioParameters {
  task_type: "reference" | "dubbing" | "separate";
  [key: string]: unknown;
}

/**
 * 把节点上的 `jimeng_scenario` 转成 `generate-audio --parameters`。
 *
 * 重要：SeedAudio 1.5 的「全能配音 / 文本朗读」都是**多参考普通生成**（`reference`）。
 * `dubbing` 在短剧 CLI 里专指「视频配音翻译」：它要求原片视频 + 原声音频，并走翻译
 * 回写链路，不是拿参考音色按脚本文案重新配音；误传 dubbing 会被平台以“生成请求
 * 未能处理”拒绝，所以这里不能把 `omni-dubbing` 映射成 `dubbing`。
 */
export function buildJimengNovelAudioParameters(
  scenarioRaw: unknown,
  supportsTaskType = true,
): JimengNovelAudioParameters | undefined {
  if (!supportsTaskType) return undefined;
  const scenario =
    typeof scenarioRaw === "string" && scenarioRaw.trim() ? scenarioRaw.trim() : undefined;
  if (scenario === "omni-dubbing" || scenario === "text-reading") {
    return { task_type: "reference" };
  }
  return undefined;
}