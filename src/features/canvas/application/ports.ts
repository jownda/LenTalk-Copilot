import type { XYPosition } from "@xyflow/react";

import type {
  CanvasEdge,
  CanvasNode,
  CanvasNodeData,
  CanvasNodeType,
  NodeToolType,
  StoryboardFrameItem,
} from "../domain/canvasNodes";
import type { CanvasNodeDefinition } from "../domain/nodeRegistry";

export interface IdGenerator {
  next: () => string;
}

export interface NodeCatalog {
  getDefinition: (type: CanvasNodeType) => CanvasNodeDefinition;
  getMenuDefinitions: () => CanvasNodeDefinition[];
}

export interface NodeFactory {
  createNode: (
    type: CanvasNodeType,
    position: XYPosition,
    data?: Partial<CanvasNodeData>,
    /** 显式初始尺寸；省略则用节点类型注册的 defaultSize。 */
    size?: { width: number; height: number },
  ) => CanvasNode;
}

export interface GraphImageResolver {
  collectInputImages: (nodeId: string, nodes: CanvasNode[], edges: CanvasEdge[]) => string[];
  collectInputAudio: (nodeId: string, nodes: CanvasNode[], edges: CanvasEdge[]) => string[];
  collectInputVideos: (nodeId: string, nodes: CanvasNode[], edges: CanvasEdge[]) => string[];
  collectInputText: (nodeId: string, nodes: CanvasNode[], edges: CanvasEdge[]) => string[];
}

export interface GenerateImagePayload {
  prompt: string;
  /** 负向提示词(透传到上游 extra_params) */
  negativePrompt?: string;
  model: string;
  size: string;
  aspectRatio: string;
  /** 请求的输出图片数量；供应商不支持时由其按自身能力处理。 */
  imageCount?: number;
  referenceImages?: string[];
  extraParams?: Record<string, unknown>;
}

export interface GenerateVideoPayload {
  clientJobId?: string;
  prompt: string;
  model: string;
  duration: number;
  aspectRatio: string;
  videoResolution?: string;
  imageMode?: "reference" | "first-last";
  referenceImages?: string[];
  referenceAudio?: string[];
  extraParams?: Record<string, unknown>;
}

export interface UpscaleVideoPayload {
  /** 超分源：公网 URL 或本地路径 */
  videoSource: string;
  model: string;
  tier?: string;
  bitRate?: number | string;
  extraParams?: Record<string, unknown>;
}

/**
 * 角色替换（换人 / 动作迁移）。
 *
 * 两条素材都是必填：`characterImage` 决定换成谁，`videoSource` 决定动作、镜头与场景。
 * `prompt` 留空时用 RunningHub 应用内置的换人模板，而不是发一个空串过去。
 */
export interface CharacterSwapVideoPayload {
  characterImage: string;
  videoSource: string;
  model: string;
  prompt?: string;
  /** 输出时长（秒）。 */
  duration?: number;
  aspectRatio?: string;
  megapixels?: number;
  steps?: number;
  extraParams?: Record<string, unknown>;
}

/**
 * RunningHub 工作流提交。
 *
 * `nodeInfoList` 由 `@/commands/runningHubWorkflow` 的解析器组装好 —— 网关不关心
 * 工作流里有什么节点，只负责把带 `mediaKind` 的那些换成公网地址再发出去。
 */
export interface RunRunningHubWorkflowPayload {
  model: string;
  /** `/workflow/<id>` 里那串数字。 */
  workflowId: string;
  nodeInfoList: Array<{
    nodeId: string;
    fieldName: string;
    fieldValue: string;
    mediaKind?: 'image' | 'video' | 'audio';
  }>;
  /** 期望产物类型：一次返回多个文件时按它优先挑。 */
  outputKind?: 'image' | 'video' | 'audio';
  extraParams?: Record<string, unknown>;
}

/** 拉取工作流 JSON：只需要渠道 + 工作流 ID。 */
/**
 * 「AI 应用」的执行载荷。
 *
 * 与工作流载荷的区别是只带 `appId`，不带 workflow JSON —— 平台按 webappId 执行，
 * 参数仍然是节点粒度（`nodeId + fieldName + fieldValue`）。
 */
export interface RunRunningHubAppPayload {
  model: string;
  /** 平台 webappId。 */
  appId: string;
  nodeInfoList: Array<{
    nodeId: string;
    fieldName: string;
    fieldValue: string;
    /** 素材项：本地路径会先换成平台公网 URL 再提交。 */
    mediaKind?: 'image' | 'video' | 'audio';
  }>;
  outputKind?: 'image' | 'video' | 'audio';
  extraParams?: Record<string, unknown>;
}

export interface InspectRunningHubWorkflowPayload {
  model: string;
  workflowId: string;
  extraParams?: Record<string, unknown>;
}
export type GenerateAudioKind = "speech" | "sound-effects" | "music";

/**
 * 知鸟 Suno 的音乐参数。
 *
 * 与 `@/commands/sunoMusic` 的 `SunoMusicBodyInput` 同构（prompt 走外层），
 * 值域与默认值一律由那个模块收窄，这里只做搬运。
 */
export interface SunoMusicPayload {
  /** generate / extend / cover / lyrics / stems / stems_all / mp4 / concat */
  operation?: string;
  version?: string;
  mode?: string;
  /** 风格标签（映射 Suno tags）。 */
  style?: string;
  /** 歌曲标题。 */
  title?: string;
  /** 演唱声线 auto / m / f，仅 song 模式有效。 */
  vocalGender?: string;
  /** 排除风格（映射 negative_tags）。 */
  negativeTags?: string;
  /** stems / stems_all / mp4 / concat 的源 clip。 */
  clipId?: string;
  /** extend 的源 clip。 */
  continueClipId?: string;
  /** extend 的续写起点秒。 */
  continueAt?: string;
  /** cover 的源 clip。 */
  coverClipId?: string;
  /**
   * upload_cover 的源音频（画布里的原始地址：本地路径 / `asset://` / 公网 URL）。
   *
   * 允许非公网地址是**有意的**：换公网直链需要平台上传接口的 Key，而那是
   * `commands/ai.ts` 的事；网关只搬运，不该在这里做上传。
   */
  coverAudioUrl?: string;
  /** 输出采样率（44100 / 48000）。部分渠道忽略，不支持的渠道按各自默认输出。 */
  sampleRate?: string;
  /** 输出码率（128000 / 192000 / 256000）。同上。 */
  bitrate?: string;
  /** 目标时长（秒，10–360）。仅 `generate` 有效；`null` = 自动。 */
  durationSeconds?: number | null;
  /** 歌手音色（`operation=persona` 产出的 persona_id）。仅 song 模式 + 有歌词时可用。 */
  personaId?: string;
  /** `operation=sample` / `replace_section` 的起止秒数。 */
  startS?: string;
  endS?: string;
  /** `operation=replace_section` 替换段的新歌词。 */
  infillLyrics?: string;
  /** `operation=mashup` 的第二首 clip。 */
  secondClipId?: string;
}

export interface GenerateAudioPayload {
  prompt: string;
  model: string;
  /** 音频类型; 缺省由适配层按模型名推断 */
  audioKind?: GenerateAudioKind;
  /** 音色(语音合成) */
  voice?: string;
  /** 声音克隆参考样音：本地持久化路径或 URL。 */
  referenceAudio?: string;
  /** 参考图片（即梦 Seed Audio 等支持图片参考的链路；本地路径 / asset URL / http(s)）。 */
  referenceImages?: string[];
  /** 参考视频（即梦 Seed Audio 1.5 全能配音支持 1 段）。 */
  referenceVideos?: string[];
  /** 上游参考音频列表（与 `referenceAudio` 单样音分开：此处是 @ 引用的多段参考素材）。 */
  referenceAudios?: string[];
  /** IndexTTS2/RH 工作流第二段语气参考样音。 */
  indexTtsSecondReferenceAudio?: string;
  /** 情绪控制。 */
  emotion?: string;
  /** 情绪强度，范围 0-100。 */
  emotionIntensity?: number;
  /** 自然语言风格指令(GM 系列 / GT-4o Mini TTS 独有), 与 emotion 是两条通路。 */
  instructions?: string;
  /** 语速(平台声明 0.25-4.0)。 */
  speed?: string;
  /** 输出格式(语音合成), 默认 mp3 */
  format?: string;
  /** 音效时长(秒) */
  durationSeconds?: number;
  /** 音乐时长(毫秒)。字子动画的字段; **知鸟 Suno 没有这个字段**, 曲长由模型决定。 */
  musicLengthMs?: number;
  /** 歌词(音乐生成) */
  lyrics?: string;
  /**
   * 知鸟 Suno(`music` 模型)专有参数。
   *
   * 与上面的 `musicLengthMs` 并存的理由: 那是字子动画的协议
   * (`metadata{lyrics_text, music_length_ms}`), Suno 是**顶层扁平字段** +
   * 8 种 operation 的完全另一套, 由 `@/commands/sunoMusic` 承担。
   * 两套协议靠平台标记分流(见 `generateAudio` 的分发顺序)。
   */
  suno?: SunoMusicPayload;
  /** MiniMax 音色 ID(合成时引用音色库里的音色)。 */
  voiceId?: string;
  /**
   * MiniMax speech-2.8 专有参数。
   *
   * 与上面的 `emotion` 分开: 通用 emotion 的取值域是 `natural/calm/happy/...`,
   * 而平台 speech-2.8 只认 `auto/happy/sad/angry/fearful/surprised/calm`, 混用会发出平台不认的值。
   */
  mmxParams?: {
    version?: string;
    tier?: string;
    speed?: string;
    pitch?: string;
    emotion?: string;
    soundEffects?: string;
  };
  extraParams?: Record<string, unknown>;
}

/**
 * 创建音色资产(voice-clone / voice-design)的载荷。
 *
 * 这两个能力**不产出音频**, 所以不能复用 `generateAudio` 的返回类型 ——
 * 它们返回的是 `voice_id`(可能带一段试听音频)。
 */
export interface GenerateAudioAssetPayload {
  model: string;
  /** 音色描述词(voice-design 必填)。 */
  prompt: string;
  /** 调用方自带的音色 ID。平台按它幂等, 必须先在音色库落库再发请求。 */
  voiceId: string;
  /** 音色克隆的参考样音(voice-clone 必填)。 */
  sampleAudio?: string;
  /** 音色设计的试听文本(voice-design 必填)。 */
  previewText?: string;
  format?: string;
  extraParams?: Record<string, unknown>;
}

export interface GenerateAudioAssetResultPayload {
  voiceId: string;
  previewAudio?: string;
}

/**
 * `operation=lyrics` 的载荷 —— 按主题生成歌词**文本**。
 *
 * 单独一个入口而不是塞进 `generateAudio`: 后者返回的是媒体路径, 而它返回文本。
 * 混在一起会让「生成音频」按钮在写词页上发一个产出完全不同的请求。
 */
/**
 * 「存为歌手音色」的载荷。
 *
 * 只吃一条**已生成的 clip**（平台要求 `clip_id`）+ 一个名字，产出 `persona_id`。
 * 与 `generateAudioLyrics` 一样是文本类产出，不走 `generateAudio`。
 */
export interface GenerateAudioPersonaPayload {
  clipId: string;
  /** 音色名（1–50 字符，平台约束）。 */
  name: string;
  model: string;
  extraParams?: Record<string, unknown>;
}

export interface GenerateAudioLyricsPayload {
  /** 歌曲主题 / 描述（必填）。 */
  prompt: string;
  model: string;
  extraParams?: Record<string, unknown>;
}

export type VideoReferenceSourceKind = "public-url" | "data-url" | "local-file" | "platform-file";

export interface VideoReferenceResource {
  source: string;
  sourceKind: VideoReferenceSourceKind;
}

/**
 * 视频节点提交给适配层的统一任务。供应商专用字段只能由模型 profile 生成，
 * 节点层不再决定 endpoint、images、size 或首尾帧字段名。
 */
export interface VideoGenerationRequest {
  clientJobId?: string;
  modelId: string;
  prompt: string;
  duration: number;
  aspectRatio: string;
  videoResolution?: string;
  referenceImages: VideoReferenceResource[];
  referenceAudio: VideoReferenceResource[];
  firstFrame?: VideoReferenceResource;
  lastFrame?: VideoReferenceResource;
}

/**
 * 视频任务提交结果。
 *
 * `cancelable` 说明这次提交**背后有没有可取消的窗口**: 走后端任务执行器的平台在
 * 请求真正送达前都能被 `cancelGenerateVideoJob` 拦下来(本地 CLI 进程不行 —— 进程
 * 已经跑出去了)。节点据此决定交出去之后还要不要留着「取消生成」按钮。
 */
export interface SubmittedVideoJob {
  jobId: string;
  cancelable: boolean;
}

export interface AiGateway {
  setApiKey: (provider: string, apiKey: string) => Promise<void>;
  generateImage: (payload: GenerateImagePayload) => Promise<string>;
  submitGenerateImageJob: (payload: GenerateImagePayload) => Promise<string>;
  getGenerateImageJob: (jobId: string) => Promise<{
    job_id: string;
    status: "queued" | "running" | "succeeded" | "failed" | "not_found";
    result?: string | null;
    error?: string | null;
  }>;
  /**
   * `cancellationNodeId` 是下游结果节点 id —— 提交流水线在几个耗时检查点(素材规整、
   * 上传换 URL、真正 invoke 之前)用它查「用户是否已点取消」, 是就中止本次提交。
   */
  submitGenerateVideoJob: (
    payload: GenerateVideoPayload,
    options?: { cancellationNodeId?: string },
  ) => Promise<SubmittedVideoJob>;
  /**
   * 中止一次**尚未送达平台**的视频任务。
   *
   * 返回 `"canceled"` 表示确实拦下来了(后端还没把请求发出去); `"too_late"` 表示平台
   * 已经受理 —— 此时调用方必须关掉取消入口, 不能谎报取消成功。
   */
  cancelGenerateVideoJob: (jobId: string) => Promise<"canceled" | "too_late">;
  getGenerateVideoJob: (jobId: string) => Promise<{
    job_id: string;
    status: string;
    result: string | null;
    error: string | null;
    /** 后端声明: 本次 `error` 只是诊断文本(网络抖动 / 5xx), 任务仍在平台侧生成。 */
    transient?: boolean;
    /** 后端声明: 请求还没送达平台, 此刻取消拦得住(拿到 task_id 后即为 false)。 */
    cancelable?: boolean;
  }>;
  generateVideo: (payload: GenerateVideoPayload) => Promise<string>;
  /** 视频超分：本地视频先上传换 URL，提交后轮询取片。 */
  upscaleVideo: (payload: UpscaleVideoPayload) => Promise<string>;
  /** 角色替换：角色图 + 原视频，由 RunningHub AI 应用执行换人。 */
  characterSwapVideo: (payload: CharacterSwapVideoPayload) => Promise<string>;
  /** RunningHub 工作流：按 nodeInfoList 提交后端已发布的 ComfyUI 工作流。 */
  runRunningHubWorkflow: (payload: RunRunningHubWorkflowPayload) => Promise<string>;
  /** 执行一个 RunningHub「AI 应用」（webappId），返回已落到本地的产物路径。 */
  runRunningHubApp: (payload: RunRunningHubAppPayload) => Promise<string>;
  /** 拉取工作流的 API 格式 JSON（填 ID 自动生成参数表单用）。 */
  inspectRunningHubWorkflow: (payload: InspectRunningHubWorkflowPayload) => Promise<string>;
  /**
   * 音频生成。返回**一组**路径：Suno 的「生成」一次出两首，其余链路只有一条。
   * 调用方按数组处理，不要假设只有第一个。
   */
  generateAudio: (payload: GenerateAudioPayload) => Promise<string[]>;
  /**
   * 按结果节点保存的生成标识续查即梦短剧音频任务（只查原任务，不重新提交）。
   * 返回 `succeeded` 时 `path` 已落到本地。
   */
  recoverJimengNovelAudio?: (generationToken: string) => Promise<{
    status: "running" | "succeeded" | "failed";
    path?: string;
    message?: string;
  }>;
  /** 创建音色资产(音色克隆 / 音色设计)。产出 voice_id, 不是音频。 */
  generateAudioAsset: (payload: GenerateAudioAssetPayload) => Promise<GenerateAudioAssetResultPayload>;
  /** 按主题生成歌词文本(知鸟 Suno `operation=lyrics`)。产出文本, 不是音频。 */
  generateAudioLyrics: (payload: GenerateAudioLyricsPayload) => Promise<string>;
  /** 把一首曲子的人声存成歌手音色(知鸟 Suno `operation=persona`)。返回 persona_id。 */
  generateAudioPersona: (payload: GenerateAudioPersonaPayload) => Promise<string>;
}

export interface ImageSplitGateway {
  split: (
    imageSource: string,
    rows: number,
    cols: number,
    lineThickness: number,
    colFractions?: number[],
    rowFractions?: number[],
  ) => Promise<string[]>;
}

export interface ToolProcessorResult {
  outputImageUrl?: string;
  storyboardFrames?: StoryboardFrameItem[];
  rows?: number;
  cols?: number;
  frameAspectRatio?: string;
}

export interface ToolProcessor {
  process: (
    toolType: NodeToolType,
    sourceImageUrl: string,
    options: Record<string, unknown>,
  ) => Promise<ToolProcessorResult>;
}

export interface CanvasEventMap {
  "tool-dialog/open": {
    nodeId: string;
    toolType: NodeToolType;
  };
  /**
   * 打开「图片编辑」节点（`seamlessMosaic`）的全屏编辑器。
   *
   * 编辑器是否展开是节点内部 state，外部拿不到 setter；统一走事件，
   * 由节点自己按 nodeId 接住 —— 其余节点收到同一个事件直接忽略。
   */
  "mosaic-editor/open": {
    nodeId: string;
  };
  "tool-dialog/close": undefined;
  "upload-node/reupload": {
    nodeId: string;
  };
  "media-node/capture-frame": {
    nodeId: string;
  };
  "upload-node/paste-image": {
    nodeId: string;
    file: File;
  };
  "upload-node/convert-media": {
    nodeId: string;
    file: File;
    mediaType: "video" | "audio";
  };
  /**
   * 上传节点一次选了多个文件时, 首个文件仍由节点自身消费,
   * 其余文件通过该事件交给画布落成新节点(按网格对齐排列, 不重叠)。
   * `firstFileMinWidth` 是首个文件写入后节点至少会有多宽 —— 写内容会让节点
   * 自动放大, 只看当前尺寸贴右侧排布会被放大后的节点压住。
   */
  "upload-node/import-files": {
    nodeId: string;
    files: File[];
    firstFileMinWidth?: number;
  };
  "group-node/rename": {
    nodeId: string;
  };
}

export interface CanvasEventBus {
  publish: <TType extends keyof CanvasEventMap>(type: TType, payload: CanvasEventMap[TType]) => void;
  subscribe: <TType extends keyof CanvasEventMap>(
    type: TType,
    handler: (payload: CanvasEventMap[TType]) => void,
  ) => () => void;
}
