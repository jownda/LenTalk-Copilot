/**
 * 应用封面。
 *
 * 走 Vite 的资源导入（而不是写死一个 `/covers/x.jpg`）：桌面端打包后是 `file://`
 * 加载，绝对路径会指到磁盘根目录。导入进来 Vite 会带 hash 一起打包，路径永远对。
 *
 * 平台本身**没有**公开的封面接口（`/openapi/v2/ai-app/*` 一律 PARAMS_INVALID），
 * 所以封面由用户提供原图、这里裁成 16:9 存进仓库 —— 离线可用，也不依赖外链存活。
 */
import perfectVideoWatermarkCover from "@/assets/app-covers/perfect-video-watermark-removal.jpg";
import voiceCloneIndexTtsCover from "@/assets/app-covers/voice-clone-indextts25.jpg";
import digitalHumanOralCover from "@/assets/app-covers/digital-human-oral-broadcast.jpg";

/**
 * RunningHub「AI 应用」目录。
 *
 * 每个应用在平台上只有一个 `webappId`，输入是**节点粒度**的
 * （`{nodeId, fieldName, fieldValue}`）—— 平台没有公开的应用清单接口，
 * 所以这份目录只能手维：加一个应用 = 加一条记录（id + 封面 + 输入映射）。
 *
 * 已经过实测的映射（节点号来自应用详情页）优先复用代码里已有的常量，
 * 见 `@/commands/ai.ts` 与 `runningHubProtocol.ts`。
 */
export type RunningHubAppInputKind =
  | "image"
  | "video"
  | "audio"
  | "text"
  | "textarea"
  | "number"
  | "select";

export interface RunningHubAppInput {
  /** 节点数据里的键（`appInputs[key]`）。 */
  key: string;
  /** 中文标签 —— 直接展示，不走 i18n（应用名本身就是平台侧的中文）。 */
  label: string;
  kind: RunningHubAppInputKind;
  /** ComfyUI 节点号。 */
  nodeId: string;
  /** 字段名；素材类默认按 kind 取（image/video/audio）。 */
  fieldName?: string;
  required?: boolean;
  /**
   * 与下一个 `half` 项并排占一行（形如「开始 / 结束」「像素 / 步数」）。
   *
   * 应用字段一多（数字人口播是 8 个），单列排下来会把最后一个长文本挤出可视区 ——
   * 用户点进来只看到「提示词」的标签、看不到框，会以为坏了。
   */
  half?: boolean;
  placeholder?: string;
  hint?: string;
  min?: number;
  max?: number;
  step?: number;
  unit?: string;
  options?: Array<{ value: string; label: string }>;
  /** 数字/文本的默认值。 */
  defaultValue?: string;
}

export interface RunningHubApp {
  /** 平台 webappId（`/ai-detail/<id>` 里那串数字）。 */
  id: string;
  title: string;
  /** 副标题：一句话说清它能做什么。 */
  subtitle: string;
  category: "视频" | "图像" | "音频" | "数字人";
  /** 产物类型，决定结果落到哪个节点、用哪个播放器。 */
  output: "image" | "video" | "audio";
  /** 顶部小标签，如「Topaz Video」「MimimaxH3」。 */
  badges?: string[];
  /** 封面图（平台 CDN 直链）。缺省时按 `accent` 画渐变色封面。 */
  cover?: string;
  /**
   * 封面渐变（CSS 颜色）。平台没有公开的封面接口，所以默认用「渐变色 + 分类图标」
   * 生成封面：不依赖网络、不会白框，视觉上也比灰色占位更像一张卡。
   */
  accent?: { from: string; to: string };
  inputs: RunningHubAppInput[];
  /** 详情页链接，方便核对。 */
  detailUrl?: string;
}

const LANGUAGE_OPTIONS = [
  { value: "ZH", label: "中文" },
  { value: "EN", label: "英文" },
  { value: "JA", label: "日文" },
  { value: "ES", label: "西班牙文" },
  { value: "AR", label: "阿拉伯文" },
];

/** 视频去水印的默认描述词 —— 平台作者给的通用关键词，覆盖台标/字幕/角标/弹窗。 */
const VIDEO_WATERMARK_REMOVE_PROMPT =
  "专业视频修复，完美去除画面中所有的台标、水印、字幕、弹窗、角标、logo标识，去除所有叠加在画面上的文字和图形元素；" +
  "用周围匹配的背景、人物服饰、场景纹理自然填补修复区域，修补痕迹完全不可见；" +
  "保持原始画面的人物、动作、光影、场景、画质完全不变，画面清晰稳定，和原视频质感完全一致";

/**
 * 目前登记的应用。
 *
 * 只放**平台详情页给过节点映射**的应用 —— 没有映射就没法提交，摆一张点了必失败的
 * 卡片没有意义。用户会逐个提供，新增时按上面的字段加一条即可。
 */
/**
 * 数字人口播的默认提示词 —— 平台作者写的表演指导（口型 / 手势 / 情绪 / 镜头四段）。
 *
 * 原文照抄，不做精简：这段是应用作者调好的「怎么演」，删掉任何一段表演都会变僵，
 * 而用户自己很难写到这个程度。要换风格，在他的基础上改。
 */
const DIGITAL_HUMAN_ORAL_PROMPT = `以参考图人物为唯一视觉依据，生成一段自然、松弛、富有说服力的产品口播表演。严格保持人物五官、发型、服装及整体人物形象一致，手上的产品外观、比例与包装文字与参考图 100% 一致。
**音频驱动与表演：**
人物正在自信地讲解并推荐手中的产品。根据输入音频的台词、语气、重音、停顿及情绪变化，自主生成连贯且富有变化的表情与口型。
嘴唇、下颌与面部肌肉精准匹配台词发音，说关键卖点时具有真实的咬字力度、面部张力和情绪起伏，不只是机械地张嘴，而是像真正的带货主播一样投入讲解。
**肢体动作与手势：**
人物不再固定于参考图的初始姿势，而是随着讲解自然展开表演。
一只手始终自然持握产品，稳定保持在胸前至侧脸之间的高度，产品正面标签持续朝向镜头；另一只手配合内容做指向产品、掌心向外摊开、轻点卖点、单手比划、双手框住产品等自然手势。手臂可以自然抬起、放下、收回和伸出，动作之间具有流畅的衔接。
随着语气推进，人物自然地前后微晃上身，肩膀放松，身体重心轻微转移。遇到关键卖点时，可以把手里的产品向镜头递近一点、同时身体微微前倾增强说服力，强调完再自然收回。
动作不需要每句话都发生变化，而是随语义强弱自然交替，既有松弛的日常感，也有强调时的爆发力。
**情绪与面部表演：**
人物带有真诚、可信、略带自来熟的亲和气质。
随着台词内容自然切换表情：时而皱眉抛出问题，时而挑眉给出答案，说到效果时眼神发亮、嘴角上扬，时而压低声音靠近镜头说出关键信息。语气激昂时表情和手势同步增强；讲到铺垫时动作重新变得松弛。
人物始终处于真实的讲解状态，而不是重复单一表情。
**镜头与视觉风格：**
固定近景镜头，保留轻微自然的手持呼吸感。人物主要面向镜头，但允许头部自然转动、侧倾、低头和抬头。
保持人物面部与产品标签同时清晰可读，允许持物的手臂与另一只手在胸前及画面内自然活动。产品与手指的接触真实受力，随手部移动而不悬浮；金色饰品与衣袖随身体动作产生符合物理规律的自然摆动。
保留原始影视画面的柔和光影、自然肤色、低局部对比度、轻微胶片质感和背景景深，不改变人物身份、服装及场景。
**核心表演要求：**
动作必须具有丰富的变化和自然的连续性。避免长时间保持同一持物姿势，避免反复循环相同的点头和摆手动作。动作由台词重点自然触发，手势、表情、头部与身体形成协调的整体表演。
禁止机械式重复动作、手指畸形、手臂穿模、五官漂移、人物变脸、产品变形、包装文字变化、产品被手部遮挡或脱离手掌，以及过度夸张的身体扭动和镜头突然推拉。
最终呈现一位真实可信的产品口播：松弛、自信、有说服力，像真人在镜头前自然讲解，而不是对着镜头机械念词。`;

export const RUNNINGHUB_APPS: RunningHubApp[] = [
  {
    // 完美视频去水印 —— 节点号来自平台「API 调用」面板（71=视频上传，70=描述词）。
    id: "2127231189953110017",
    title: "完美视频去水印",
    subtitle: "去台标 / 字幕 / 角标 / 弹窗，背景自动补全，原画质不变",
    category: "视频",
    output: "video",
    badges: ["视频修复"],
    accent: { from: "#1e3a8a", to: "#0f766e" },
    cover: perfectVideoWatermarkCover,
    detailUrl: "https://www.runninghub.cn/ai-detail/2127231189953110017",
    inputs: [
      {
        key: "video",
        label: "视频上传",
        kind: "video",
        nodeId: "71",
        fieldName: "video",
        required: true,
        hint: "自动匹配时长与帧率；本地文件会先传到平台再执行",
      },
      {
        key: "text",
        label: "描述词",
        kind: "textarea",
        nodeId: "70",
        fieldName: "text",
        required: true,
        defaultValue: VIDEO_WATERMARK_REMOVE_PROMPT,
        hint: "常规水印、字幕用默认关键词即可；有特殊元素再加一句",
      },
    ],
  },
  {
    /*
     * 声音克隆（TTS）—— 2026-12 换成平台新部署的应用 2126515216996458498。
     *
     * 与旧版（2088185966304518146）的差别：**只要一段参考音色**，不再要第二段
     * 「情感样音」；节点号整体变了（77=audio / 123=prompt / 111=language），
     * 所以不能只换 id，映射得跟着换 —— 否则会把台词写到 audio 节点上。
     */
    id: "2126515216996458498",
    title: "声音克隆 indexTTS2.5",
    subtitle: "上传一段参考音色，念出任意台词，支持中英日西阿",
    category: "音频",
    output: "audio",
    badges: ["TTS", "多语言"],
    accent: { from: "#7c2d12", to: "#a16207" },
    cover: voiceCloneIndexTtsCover,
    detailUrl: "https://www.runninghub.cn/ai-detail/2126515216996458498",
    inputs: [
      {
        key: "voice",
        label: "声线样音",
        kind: "audio",
        nodeId: "77",
        fieldName: "audio",
        required: true,
        hint: "10 秒以上的干净人声效果最好，别带背景音乐",
      },
      {
        key: "text",
        label: "台词文本",
        kind: "textarea",
        nodeId: "123",
        fieldName: "prompt",
        required: true,
        placeholder: "输入要让这个声音念出来的台词",
      },
      {
        key: "language",
        label: "语言",
        kind: "select",
        nodeId: "111",
        fieldName: "language",
        defaultValue: "ZH",
        options: LANGUAGE_OPTIONS,
      },
    ],
  },
  {
    /*
     * 数字人口播演绎 —— 图 + 音频 → 口播视频。
     *
     * 节点号来自平台「API 调用」的 curl：171=audio · 137=image ·
     * 177=start_time/end_time（同一节点的两个字段）· 115=aspect_ratio/megapixels
     * （也是同一节点两个字段）· 138=value（提示词）· 124=steps。
     */
    id: "2127265799999152130",
    title: "数字人口播演绎",
    subtitle: "上传人物图和一段音频，生成自然口播视频，口型跟着音频走",
    category: "数字人",
    output: "video",
    badges: ["图生视频", "音频驱动"],
    accent: { from: "#7f1d1d", to: "#b45309" },
    cover: digitalHumanOralCover,
    detailUrl: "https://www.runninghub.cn/ai-detail/2127265799999152130",
    inputs: [
      {
        key: "audio",
        label: "驱动音频",
        kind: "audio",
        nodeId: "171",
        fieldName: "audio",
        required: true,
        hint: "人声干净、没有背景音乐的干声效果最好",
      },
      {
        key: "image",
        label: "角色场面图片",
        kind: "image",
        nodeId: "137",
        fieldName: "image",
        required: true,
        hint: "人物长相、服装、手里的产品都以这张图为准",
      },
      {
        key: "startTime",
        label: "音频开始时间",
        kind: "text",
        half: true,
        nodeId: "177",
        fieldName: "start_time",
        defaultValue: "0:00",
        placeholder: "0:00",
        hint: "分:秒，只取音频的这一段",
      },
      {
        key: "endTime",
        label: "音频结束时间",
        kind: "text",
        half: true,
        nodeId: "177",
        fieldName: "end_time",
        defaultValue: "0:08",
        placeholder: "0:08",
        hint: "分:秒；越长越慢，也越容易崩，建议 5–15 秒",
      },
      {
        key: "aspect",
        label: "画幅比例",
        kind: "select",
        nodeId: "115",
        fieldName: "aspect_ratio",
        defaultValue: "9:16 (Portrait Widescreen)",
        options: [
          { value: "9:16 (Portrait Widescreen)", label: "9:16 竖屏" },
          { value: "16:9 (Widescreen)", label: "16:9 横屏" },
          { value: "1:1 (Square)", label: "1:1 方形" },
          { value: "3:4 (Portrait Standard)", label: "3:4 竖版" },
          { value: "4:3 (Standard)", label: "4:3" },
          { value: "2:3 (Portrait Photo)", label: "2:3" },
          { value: "3:2 (Photo)", label: "3:2" },
          { value: "21:9 (Ultrawide)", label: "21:9 宽银幕" },
        ],
      },
      {
        key: "megapixels",
        label: "像素",
        kind: "number",
        half: true,
        nodeId: "115",
        fieldName: "megapixels",
        defaultValue: "1",
        min: 0.4,
        max: 2,
        step: 0.1,
        hint: "1080p 填 2；0.6 不是 1080p，只是接近 720p",
      },
      {
        key: "steps",
        label: "步数",
        kind: "number",
        half: true,
        nodeId: "124",
        fieldName: "steps",
        defaultValue: "8",
        min: 1,
        max: 50,
        step: 1,
        hint: "作者调好的档是 8，调高更精细但更慢",
      },
      {
        key: "prompt",
        label: "提示词",
        kind: "textarea",
        nodeId: "138",
        fieldName: "value",
        required: true,
        defaultValue: DIGITAL_HUMAN_ORAL_PROMPT,
        hint: "作者写好的表演指导，按需改；写清「怎么演」比写「演什么」有用",
      },
    ],
  },
];

export function findRunningHubApp(appId: string | undefined): RunningHubApp | undefined {
  if (!appId) return undefined;
  return RUNNINGHUB_APPS.find((app) => app.id === appId);
}
