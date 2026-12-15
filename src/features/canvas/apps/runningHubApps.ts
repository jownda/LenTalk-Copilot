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
import voiceCloneOmnivoiceCover from "@/assets/app-covers/voice-clone-omnivoice.jpg";
import videoMotionTransferCover from "@/assets/app-covers/video-motion-transfer.jpg";
import videoUpscaleRelayVsrCover from "@/assets/app-covers/video-upscale-relayvsr.jpg";
import digitalHumanSingingCover from "@/assets/app-covers/digital-human-singing.jpg";
import portraitRetouchCover from "@/assets/app-covers/portrait-retouch.jpg";
import vocalSeparationCover from "@/assets/app-covers/vocal-separation.jpg";
import imageUpscale4xCover from "@/assets/app-covers/image-upscale-4x.jpg";
import voiceCloneLongcatCover from "@/assets/app-covers/voice-clone-longcat.jpg";
import videoCharacterSwapCover from "@/assets/app-covers/video-character-swap.jpg";
import digitalHumanProductOralCover from "@/assets/app-covers/digital-human-product-oral.jpg";

import {
  DIGITAL_HUMAN_ORAL_PROMPT,
  DIGITAL_HUMAN_PRODUCT_PROMPT,
  PORTRAIT_RETOUCH_PROMPT,
  SINGING_DIGITAL_HUMAN_PROMPT,
} from "./appPrompts";
import { CHARACTER_SWAP_PROMPT_TEMPLATE } from "../domain/characterSwapPrompt";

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
  /**
   * 素材槽给个更高的框（160px 而不是 56px）。
   *
   * 给**只有一个输入**的应用用（人声分离：一个音频槽 + 两个时间框）—— 否则整个节点
   * 就剩一只小方块，下面一大片空白。注意它只加高这一项，**不参与 flex 拉伸**：
   * 拉满会把后面的字段推到节点底部，中间空一条更难看。
   */
  tall?: boolean;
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

/**
 * longcat 语音克隆支持的 31 种语言。
 *
 * 平台给的是英文原值（`fieldData` 的 COMBO），提交必须原样回传，所以 value 保持英文、
 * 只翻译 label。别把这个和上面 indexTTS 的 `ZH/EN/JA` 短码混用 —— 两个应用的语言
 * 节点取值格式不同，套错会被平台当作未知语言。
 */
const LONGCAT_LANGUAGE_OPTIONS = [
  { value: "Auto", label: "自动识别" },
  { value: "Chinese", label: "中文" },
  { value: "English", label: "英文" },
  { value: "Cantonese", label: "粤语" },
  { value: "Arabic", label: "阿拉伯语" },
  { value: "German", label: "德语" },
  { value: "French", label: "法语" },
  { value: "Spanish", label: "西班牙语" },
  { value: "Portuguese", label: "葡萄牙语" },
  { value: "Indonesian", label: "印尼语" },
  { value: "Italian", label: "意大利语" },
  { value: "Korean", label: "韩语" },
  { value: "Russian", label: "俄语" },
  { value: "Thai", label: "泰语" },
  { value: "Vietnamese", label: "越南语" },
  { value: "Japanese", label: "日语" },
  { value: "Turkish", label: "土耳其语" },
  { value: "Hindi", label: "印地语" },
  { value: "Malay", label: "马来语" },
  { value: "Dutch", label: "荷兰语" },
  { value: "Swedish", label: "瑞典语" },
  { value: "Danish", label: "丹麦语" },
  { value: "Finnish", label: "芬兰语" },
  { value: "Polish", label: "波兰语" },
  { value: "Czech", label: "捷克语" },
  { value: "Filipino", label: "菲律宾语" },
  { value: "Persian", label: "波斯语" },
  { value: "Greek", label: "希腊语" },
  { value: "Romanian", label: "罗马尼亚语" },
  { value: "Hungarian", label: "匈牙利语" },
  { value: "Macedonian", label: "马其顿语" },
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
     * 人声分离 / 去背景音 —— 一段音频 → 一条干净人声，方便喂给声音克隆。
     *
     * 节点号来自平台 curl：6=audio（上传音频）· 15=start_time/end_time（同一节点两个
     * 字段，就是界面上的「裁剪音频：开始 / 结束」）。
     * 平台侧限制：MP3 / WAV，≤ 20MB —— 说明写在 hint 里，别让用户上传 m4a 才发现跑不了。
     */
    id: "2129152893923192834",
    title: "人声分离·去背景音",
    subtitle: "去掉背景音乐与环境杂音，只留干净人声，方便做声音克隆素材",
    category: "音频",
    output: "audio",
    badges: ["人声分离", "去杂音"],
    accent: { from: "#0c1a4d", to: "#0284c7" },
    cover: vocalSeparationCover,
    detailUrl: "https://www.runninghub.cn/ai-detail/2129152893923192834",
    inputs: [
      {
        key: "audio",
        label: "上传音频",
        kind: "audio",
        nodeId: "6",
        fieldName: "audio",
        required: true,
        tall: true,
        hint: "平台只收 MP3 / WAV，且不超过 20MB；超了就先用「截段」压一段出来",
      },
      {
        key: "startTime",
        label: "开始时间",
        kind: "text",
        half: true,
        nodeId: "15",
        fieldName: "start_time",
        defaultValue: "0:00",
        placeholder: "0:00",
        hint: "分:秒，只跑这一段",
      },
      {
        key: "endTime",
        label: "结束时间",
        kind: "text",
        half: true,
        nodeId: "15",
        fieldName: "end_time",
        defaultValue: "0:30",
        placeholder: "0:30",
        hint: "想整段处理就填音频的实际时长",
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
  {
    /*
     * Omnivoice-tts 声音克隆 —— 只要一段参考音频 + 台词。
     *
     * 节点号来自平台 curl：13=audio（参考音频）· 36=text（台词）。
     * 字段名是 `text` 不是 `prompt`，别照抄上一个声音克隆应用的映射。
     */
    id: "2107042606944448513",
    title: "Omnivoice-tts 声音克隆",
    subtitle: "上传参考音频克隆音色，高相似度，念出任意文本",
    category: "音频",
    output: "audio",
    badges: ["OmniVoice", "高相似度"],
    accent: { from: "#312e81", to: "#7c3aed" },
    cover: voiceCloneOmnivoiceCover,
    detailUrl: "https://www.runninghub.cn/ai-detail/2107042606944448513",
    inputs: [
      {
        key: "audio",
        label: "参考音频",
        kind: "audio",
        nodeId: "13",
        fieldName: "audio",
        required: true,
        hint: "干净人声效果最好；长度不用太长，十几秒够建模",
      },
      {
        key: "text",
        label: "台词文本",
        kind: "textarea",
        nodeId: "36",
        fieldName: "text",
        required: true,
        placeholder: "输入要让这个声音念出来的台词",
      },
    ],
  },
  {
    /*
     * 视频动作迁移（Minimax H3）—— 一张图 + 一段动作视频 → 让图里的人物做出同款动作。
     *
     * 节点号来自平台 curl：200=image · 591=video · 386=value（时长，秒）·
     * 515=aspect_ratio/megapixels（同一节点两个字段）。
     */
    id: "2129878289505415170",
    title: "视频动作迁移",
    subtitle: "给一张图 + 一段动作视频，让图里的人做出同款动作",
    category: "视频",
    output: "video",
    badges: ["Minimax H3", "动作迁移"],
    accent: { from: "#4c1d95", to: "#0ea5e9" },
    cover: videoMotionTransferCover,
    detailUrl: "https://www.runninghub.cn/ai-detail/2129878289505415170",
    inputs: [
      {
        key: "image",
        label: "角色场景图片",
        kind: "image",
        nodeId: "200",
        fieldName: "image",
        required: true,
        hint: "要动起来的那张图 —— 人物、服装、场景都保留",
      },
      {
        key: "video",
        label: "动作视频",
        kind: "video",
        nodeId: "591",
        fieldName: "video",
        required: true,
        hint: "提供动作的那段视频；人物长相不会被它影响",
      },
      {
        key: "duration",
        label: "视频时长",
        kind: "number",
        nodeId: "386",
        fieldName: "value",
        defaultValue: "5",
        min: 1,
        max: 30,
        step: 1,
        half: true,
        unit: "秒",
        hint: "和动作视频的实际时长保持一致",
      },
      {
        key: "megapixels",
        label: "分辨率",
        kind: "number",
        nodeId: "515",
        fieldName: "megapixels",
        defaultValue: "0.5",
        min: 0.3,
        max: 2,
        step: 0.1,
        half: true,
        hint: "1080p 调到 2；越大越慢",
      },
      {
        // 八个画幅选项在半行宽里会折成两行、和右边对不齐，所以整行放。
        key: "aspect",
        label: "画幅比例",
        kind: "select",
        nodeId: "515",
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
    ],
  },
  {
    /*
     * RelayVSR 一键 4K 视频超分 —— 一段视频 + 2/4 倍开关。
     *
     * 节点号来自平台 curl：148=file（上传视频）· 155=value（4 倍开关，"true"/"false"）。
     * 注意上传字段名是 **`file`** 不是 `video` —— 按 kind 推断会写到空字段上。
     */
    id: "2127326143073312769",
    title: "视频超分放大",
    subtitle: "RelayVSR 极速超分，2 倍 / 4 倍，一键到 4K",
    category: "视频",
    output: "video",
    badges: ["RelayVSR", "2× / 4×"],
    accent: { from: "#0f172a", to: "#1d4ed8" },
    cover: videoUpscaleRelayVsrCover,
    detailUrl: "https://www.runninghub.cn/ai-detail/2127326143073312769",
    inputs: [
      {
        key: "video",
        label: "视频上传",
        kind: "video",
        nodeId: "148",
        fieldName: "file",
        required: true,
        hint: "要放大的原视频；越长的片子越慢",
      },
      {
        key: "scale",
        label: "放大倍数",
        kind: "select",
        nodeId: "155",
        fieldName: "value",
        defaultValue: "true",
        options: [
          { value: "false", label: "2 倍" },
          { value: "true", label: "4 倍" },
        ],
      },
    ],
  },
  {
    /*
     * 数字人唱歌 / 说唱（Minimax H3）—— 一张图 + 长音频，让图里的人对着口型唱。
     *
     * 节点号来自平台 curl：1=image（角色）· 2=audio（音频）·
     * 3=aspect_ratio/megapixels（同一节点两个字段）· 9=value（提示词）。
     */
    id: "2126860198320103425",
    title: "数字人唱歌说话",
    subtitle: "一张图 + 一段音频，让图里的人对着口型唱歌或说话",
    category: "数字人",
    output: "video",
    badges: ["Minimax H3", "长音频"],
    accent: { from: "#4c1d95", to: "#1e40af" },
    cover: digitalHumanSingingCover,
    detailUrl: "https://www.runninghub.cn/ai-detail/2126860198320103425",
    inputs: [
      {
        key: "image",
        label: "上传角色",
        kind: "image",
        nodeId: "1",
        fieldName: "image",
        required: true,
        hint: "人物长相、服装、场景都以这张图为准；构图尽量是正面半身",
      },
      {
        key: "audio",
        label: "上传音频",
        kind: "audio",
        nodeId: "2",
        fieldName: "audio",
        required: true,
        hint: "长音频会自动分段生成再拼接；干声效果最好",
      },
      {
        key: "aspect",
        label: "画幅比例",
        kind: "select",
        nodeId: "3",
        fieldName: "aspect_ratio",
        defaultValue: "16:9 (Widescreen)",
        options: [
          { value: "16:9 (Widescreen)", label: "16:9 横屏" },
          { value: "9:16 (Portrait Widescreen)", label: "9:16 竖屏" },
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
        label: "像素比",
        kind: "number",
        nodeId: "3",
        fieldName: "megapixels",
        defaultValue: "0.8",
        min: 0.3,
        max: 2,
        step: 0.1,
        hint: "1080p 调到 2；越大越慢",
      },
      {
        key: "prompt",
        label: "提示词",
        kind: "textarea",
        nodeId: "9",
        fieldName: "value",
        required: true,
        defaultValue: SINGING_DIGITAL_HUMAN_PROMPT,
        hint: "作者按示例素材写的表演指导 —— 换图/换音频时把 <Subject 1>、<Audio 1> 几段改成你的素材",
      },
    ],
  },
  {
    /*
     * 人像精修 + 高清放大（Flux2-Klein）—— 只吃一张图，出精修图。
     *
     * 节点号来自平台 curl：642=image · 641=text（提示词）· 755=value（采样）·
     * 748=value（换纯色背景开关）· 737=value（保持原色调开关）· 745=string（背景描述）。
     * 注意 **三个节点都叫 `value`** —— key 必须带 nodeId 前缀，否则互相覆盖。
     */
    id: "2128670247568896002",
    title: "人像精修放大",
    subtitle: "祛痘磨皮、高清放大不变形，Flux2-Klein 影棚级人像",
    category: "图像",
    output: "image",
    badges: ["Flux2-Klein", "人像精修"],
    accent: { from: "#7e22ce", to: "#db2777" },
    cover: portraitRetouchCover,
    detailUrl: "https://www.runninghub.cn/ai-detail/2128670247568896002",
    inputs: [
      {
        key: "image",
        label: "上传图片",
        kind: "image",
        nodeId: "642",
        fieldName: "image",
        required: true,
        hint: "要精修的人像；正面、光线均匀的效果最好",
      },
      {
        key: "prompt",
        label: "提示词",
        kind: "textarea",
        nodeId: "641",
        fieldName: "text",
        required: true,
        defaultValue: PORTRAIT_RETOUCH_PROMPT,
        hint: "换发型、衣服、背景都在这里追加描述，不用重写整段",
      },
      {
        key: "resolution",
        label: "采样",
        kind: "number",
        nodeId: "755",
        fieldName: "value",
        defaultValue: "2048",
        hint: "默认 2048（4K 档）；调大更清晰，也更慢更耗显存",
      },
      {
        key: "background",
        label: "背景描述",
        kind: "text",
        nodeId: "745",
        fieldName: "string",
        defaultValue: "把背景改成纯色，背景色为：",
        hint: "只在开启「换纯色背景」时生效 —— 在后面补颜色名，如「白色」",
      },
      {
        key: "whiteBg",
        label: "换纯色背景",
        kind: "select",
        nodeId: "748",
        fieldName: "value",
        defaultValue: "false",
        half: true,
        options: [
          { value: "false", label: "关" },
          { value: "true", label: "开" },
        ],
      },
      {
        key: "keepTone",
        label: "保持原色调",
        kind: "select",
        nodeId: "737",
        fieldName: "value",
        defaultValue: "false",
        half: true,
        options: [
          { value: "false", label: "关" },
          { value: "true", label: "开" },
        ],
      },
    ],
  },
  {
    /*
     * longcat 语音克隆 —— 一段参考音色 + 台词 → 克隆音色的配音。
     *
     * 节点号来自平台 curl：10=audio（上传音色）· 9=prompt（文案）·
     * 21=language（COMBO，取值是英文全称如 Chinese，默认 Auto）·
     * 20=start_time/end_time（同一节点两个字段，即「裁剪音色」的开始 / 结束）。
     *
     * 语言节点和后一个应用的 indexTTS 不是同一套取值（那边是 ZH/EN 短码），
     * 所以这里用 LONGCAT_LANGUAGE_OPTIONS，别复用 LANGUAGE_OPTIONS。
     */
    id: "2129220240121884674",
    title: "longcat 语音克隆",
    subtitle: "一段参考音色 + 台词，克隆出这个声音念任意文本，支持 31 种语言",
    category: "音频",
    output: "audio",
    badges: ["longcat", "声音克隆"],
    accent: { from: "#134e4a", to: "#0f766e" },
    cover: voiceCloneLongcatCover,
    detailUrl: "https://www.runninghub.cn/ai-detail/2129220240121884674",
    inputs: [
      {
        key: "voice",
        label: "声线样音",
        kind: "audio",
        nodeId: "10",
        fieldName: "audio",
        required: true,
        tall: true,
        hint: "用来克隆的音色；参考平台默认只取 0:00–0:15 这一段，想换范围改下面两个时间",
      },
      {
        key: "text",
        label: "台词文本",
        kind: "textarea",
        nodeId: "9",
        fieldName: "prompt",
        required: true,
        placeholder: "输入要让这个声音念出来的台词",
      },
      {
        key: "language",
        label: "语言",
        kind: "select",
        nodeId: "21",
        fieldName: "language",
        defaultValue: "Auto",
        options: LONGCAT_LANGUAGE_OPTIONS,
        hint: "自动识别通常够用；台词是纯中文或纯英文时指定一下更稳",
      },
      {
        key: "startTime",
        label: "音色开始",
        kind: "text",
        half: true,
        nodeId: "20",
        fieldName: "start_time",
        defaultValue: "0:00",
        placeholder: "0:00",
        hint: "分:秒，只从这段里取音色",
      },
      {
        key: "endTime",
        label: "音色结束",
        kind: "text",
        half: true,
        nodeId: "20",
        fieldName: "end_time",
        defaultValue: "0:15",
        placeholder: "0:15",
        hint: "分:秒；参考音色建议 5–15 秒，太长不会更准",
      },
    ],
  },
  {
    /*
     * 图片一键放大 4 倍 —— 平台「API 调用」面板只给了一个字段：
     * 4=image（上传图片）。没有提示词、没有倍率开关，4× 是工作流里写死的，
     * 所以这张卡只有一个上传槽：多填任何参数平台都不认。
     */
    id: "2126870372569149442",
    title: "图片一键放大 4 倍",
    subtitle: "上传一张图，AI 补齐细节后放大到 4 倍分辨率",
    category: "图像",
    output: "image",
    badges: ["图片放大", "4×"],
    accent: { from: "#0f766e", to: "#1e3a8a" },
    cover: imageUpscale4xCover,
    detailUrl: "https://www.runninghub.cn/ai-detail/2126870372569149442",
    inputs: [
      {
        key: "image",
        label: "上传图片",
        kind: "image",
        nodeId: "4",
        fieldName: "image",
        required: true,
        hint: "输出是输入尺寸的 4 倍；小图效果最明显，大图会明显变慢",
      },
    ],
  },
  {
    /*
     * 视频角色替换（换人）—— 源视频 + 目标角色图 → 同款动作、同款镜头，只把人物换掉。
     *
     * 节点号来自平台 curl：554=video（源视频）· 200=image（更换人物图）·
     * 557=text（提示词）· 386=value（视频秒数）· 515=aspect_ratio/megapixels
     * （同一节点两个字段）· 338=steps。
     *
     * 注意：这是平台**另一个部署**的换人应用（webappId 与协议模块里的
     * 2112763525239234562 不同），但节点结构一致，所以提示词复用同一份
     * CHARACTER_SWAP_PROMPT_TEMPLATE —— 平台内置模板围着一位具体角色写，
     * 留空会把那套发型/服装硬套到任意角色上。
     */
    id: "2128719462324068354",
    title: "视频角色替换",
    subtitle: "源视频 + 一张角色图，保留动作与运镜，只把片中人物换成目标角色",
    category: "视频",
    output: "video",
    badges: ["Minimax H3", "换人"],
    accent: { from: "#3b0764", to: "#0f766e" },
    cover: videoCharacterSwapCover,
    detailUrl: "https://www.runninghub.cn/ai-detail/2128719462324068354",
    inputs: [
      {
        key: "video",
        label: "源视频",
        kind: "video",
        nodeId: "554",
        fieldName: "video",
        required: true,
        hint: "要换人的原视频；本地文件会先传到平台再执行",
      },
      {
        key: "image",
        label: "更换人物图",
        kind: "image",
        nodeId: "200",
        fieldName: "image",
        required: true,
        hint: "目标角色的唯一外观依据：脸、发型、服装都以这张图为准",
      },
      {
        key: "prompt",
        label: "通用提示词",
        kind: "textarea",
        nodeId: "557",
        fieldName: "text",
        defaultValue: CHARACTER_SWAP_PROMPT_TEMPLATE,
        hint: "单人替换不用改；<Image 1> 与 video 1 是素材引用名，别删",
      },
      {
        key: "duration",
        label: "视频秒数",
        kind: "number",
        nodeId: "386",
        fieldName: "value",
        defaultValue: "7",
        min: 1,
        max: 60,
        step: 1,
        half: true,
        unit: "秒",
        hint: "必须和源视频实际时长一致，否则动作对不齐",
      },
      {
        key: "megapixels",
        label: "分辨率",
        kind: "number",
        nodeId: "515",
        fieldName: "megapixels",
        defaultValue: "0.8",
        min: 0.1,
        max: 2,
        step: 0.1,
        half: true,
        hint: "2 = 1080p；越大越慢",
      },
      {
        key: "aspect",
        label: "视频比例",
        kind: "select",
        nodeId: "515",
        fieldName: "aspect_ratio",
        defaultValue: "16:9 (Widescreen)",
        options: [
          { value: "1:1 (Square)", label: "1:1 方形" },
          { value: "2:3 (Portrait Photo)", label: "2:3" },
          { value: "3:2 (Photo)", label: "3:2" },
          { value: "3:4 (Portrait Standard)", label: "3:4 竖版" },
          { value: "4:3 (Standard)", label: "4:3" },
          { value: "9:16 (Portrait Widescreen)", label: "9:16 竖屏" },
          { value: "16:9 (Widescreen)", label: "16:9 横屏" },
          { value: "21:9 (Ultrawide)", label: "21:9 宽银幕" },
        ],
        hint: "必须和源视频比例一致，否则画面会被裁切",
      },
      {
        key: "steps",
        label: "采样步数",
        kind: "number",
        nodeId: "338",
        fieldName: "steps",
        defaultValue: "8",
        min: 1,
        max: 100,
        step: 1,
        hint: "作者调好的档是 8，调高更精细但更慢",
      },
    ],
  },
  {
    /*
     * 产品口播演绎（双图 + 音频）—— 角色图 + 产品图 + 口播音频 → 手持产品讲解视频。
     *
     * 节点号来自平台 curl：1=image（角色）· 60=image（产品）· 2=audio（口播音频）·
     * 3=aspect_ratio/megapixels（同一节点两个字段）· 9=value（提示词）。
     *
     * 与「数字人口播演绎」的区别：那个只要一张人物图，产品靠提示词描述；这个**多一个
     * 产品图槽**（节点 60），产品外观由 <Picture 2> 锁死 —— 带货讲解要的是包装文字
     * 清晰可读、不逐帧漂移，单图做不到。
     */
    id: "2130879373359280130",
    title: "产品口播演绎",
    subtitle: "角色图 + 产品图 + 口播音频，生成手持产品讲解的口型同步视频",
    category: "数字人",
    output: "video",
    badges: ["双图输入", "音频驱动"],
    accent: { from: "#7f1d1d", to: "#a16207" },
    cover: digitalHumanProductOralCover,
    detailUrl: "https://www.runninghub.cn/ai-detail/2130879373359280130",
    inputs: [
      {
        key: "image",
        label: "角色图片",
        kind: "image",
        nodeId: "1",
        fieldName: "image",
        required: true,
        hint: "出镜讲述者的长相、服装与拍摄环境都以这张图为准",
      },
      {
        key: "product",
        label: "产品图片",
        kind: "image",
        nodeId: "60",
        fieldName: "image",
        required: true,
        hint: "只提供产品外观：轮廓、包装版式、文字、材质；它的背景和光线不会进成片",
      },
      {
        key: "audio",
        label: "口播音频",
        kind: "audio",
        nodeId: "2",
        fieldName: "audio",
        required: true,
        hint: "驱动口型的完整人声；视频时长等于这段音频全长，干声效果最好",
      },
      {
        key: "aspect",
        label: "画幅比例",
        kind: "select",
        nodeId: "3",
        fieldName: "aspect_ratio",
        defaultValue: "9:16 (Portrait Widescreen)",
        options: [
          { value: "1:1 (Square)", label: "1:1 方形" },
          { value: "2:3 (Portrait Photo)", label: "2:3" },
          { value: "3:2 (Photo)", label: "3:2" },
          { value: "3:4 (Portrait Standard)", label: "3:4 竖版" },
          { value: "4:3 (Standard)", label: "4:3" },
          { value: "9:16 (Portrait Widescreen)", label: "9:16 竖屏" },
          { value: "16:9 (Widescreen)", label: "16:9 横屏" },
          { value: "21:9 (Ultrawide)", label: "21:9 宽银幕" },
        ],
      },
      {
        key: "megapixels",
        label: "像素比",
        kind: "number",
        nodeId: "3",
        fieldName: "megapixels",
        defaultValue: "0.8",
        min: 0.3,
        max: 2,
        step: 0.1,
        hint: "1080p 调到 2；越大越慢",
      },
      {
        key: "prompt",
        label: "提示词",
        kind: "textarea",
        nodeId: "9",
        fieldName: "value",
        required: true,
        defaultValue: DIGITAL_HUMAN_PRODUCT_PROMPT,
        hint: "<Picture 1> 人物与构图 / <Picture 2> 产品外观 / <Audio 1> 口播，这三个引用名别改",
      },
    ],
  },
];

export function findRunningHubApp(appId: string | undefined): RunningHubApp | undefined {
  if (!appId) return undefined;
  return RUNNINGHUB_APPS.find((app) => app.id === appId);
}
