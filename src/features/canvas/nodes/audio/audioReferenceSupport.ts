/**
 * 即梦 Seed Audio 参考素材规划。
 *
 * 画布上的「AI 音频」节点与「AI 图片 / AI 视频」一样，允许把上游连进来的素材用 `@`
 * 引用。但即梦音频各场景对素材类型和数量有硬约束（来自 CLI `model ls --type=audio`）：
 * - Seed Audio 1.5 全能配音：图 1 / 音频 6 / 视频 1，图片与音频、图片与视频互斥；
 * - Seed Audio 1.0 全能配音：图 1 / 音频 3，图片与音频互斥；
 * - 朗读场景：只允许有限的参考音频，不收图片 / 视频。
 *
 * 这里把「哪些能显示、哪些能提交、超限如何提示」收敛成纯函数，节点组件只负责渲染，
 * 避免 UI 显示得能 @、提交时却悄悄把素材丢掉。
 */

export interface JimengAudioScenarioLike {
  value: string;
  maxReferenceImages?: number;
  maxReferenceAudio?: number;
  maxReferenceVideo?: number;
}

export interface JimengAudioProfileLike {
  scenarios?: JimengAudioScenarioLike[];
}

export interface AudioReferenceLimits {
  image: number;
  audio: number;
  video: number;
}

export interface AudioReferencePlan {
  images: string[];
  videos: string[];
  audios: string[];
}

export interface AudioReferencePlanResult extends AudioReferencePlan {
  error?: string;
}

function positiveLimit(value: number | undefined): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

/** 取当前场景的参考素材上限；没有档案 / 没有场景时一律 0（不发参考素材）。 */
export function resolveJimengAudioReferenceLimits(
  profile: JimengAudioProfileLike | undefined,
  scenarioValue: string,
): AudioReferenceLimits {
  const scenarios = profile?.scenarios ?? [];
  const scenario =
    scenarios.find((item) => item.value === scenarioValue) ??
    (profile ? scenarios[0] : undefined);
  return {
    image: positiveLimit(scenario?.maxReferenceImages),
    audio: positiveLimit(scenario?.maxReferenceAudio),
    video: positiveLimit(scenario?.maxReferenceVideo),
  };
}

const EMPTY_LIMITS: AudioReferenceLimits = { image: 0, audio: 0, video: 0 };

export function emptyAudioReferenceLimits(): AudioReferenceLimits {
  return EMPTY_LIMITS;
}

/**
 * 把上游素材整理成当前场景真正会提交的参考列表，并在超限 / 互斥时给出明确错误。
 *
 * - 上限为 0 的类型直接忽略（不提交、@ 面板也不显示），不误报错误；
 * - 上限 > 0 但上游数量超过上限时返回错误（与 AI 图片节点一致，不静默截断）；
 * - 图片与音频 / 视频 / 音色互斥（种子音频的参考规格）。
 */
export function planJimengAudioReferences(input: {
  modelName: string;
  scenario: string;
  limits: AudioReferenceLimits;
  images: string[];
  videos: string[];
  audios: string[];
  voiceSelected: boolean;
}): AudioReferencePlanResult {
  const { modelName, scenario, limits, voiceSelected } = input;
  const images = limits.image > 0 ? input.images : [];
  const videos = limits.video > 0 ? input.videos : [];
  const audios = limits.audio > 0 ? input.audios : [];

  if (limits.image > 0 && images.length > limits.image) {
    return {
      images,
      videos,
      audios,
      error: `${modelName} 最多接受 ${limits.image} 张参考图片，当前 ${images.length} 张，请先断开多余的连线`,
    };
  }
  if (limits.video > 0 && videos.length > limits.video) {
    return {
      images,
      videos,
      audios,
      error: `${modelName} 最多接受 ${limits.video} 段参考视频，当前 ${videos.length} 段，请先断开多余的连线`,
    };
  }
  // 音色在全能配音里等同于一条音频参考，与普通参考音频共用额度。
  const voiceCountsAsAudio = voiceSelected && scenario === "omni-dubbing";
  const audioSlots = audios.length + (voiceCountsAsAudio ? 1 : 0);
  if (limits.audio > 0 && audioSlots > limits.audio) {
    return {
      images,
      videos,
      audios,
      error: voiceCountsAsAudio
        ? `${modelName} 的参考音频与音色合计最多 ${limits.audio} 个，当前 ${audioSlots} 个，请先减少参考素材或切回默认音色`
        : `${modelName} 最多接受 ${limits.audio} 段参考音频，当前 ${audios.length} 段，请先断开多余的连线`,
    };
  }

  const hasImage = images.length > 0;
  const hasAudio = audios.length > 0 || voiceSelected;
  if (hasImage && (hasAudio || videos.length > 0)) {
    return {
      images,
      videos,
      audios,
      error: `${modelName} 的参考图片不能与参考音频/视频/音色同时使用，请只保留其中一类参考`,
    };
  }

  return { images, videos, audios };
}