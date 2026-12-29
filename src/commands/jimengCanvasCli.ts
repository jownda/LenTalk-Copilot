import { invoke, isTauri } from "@tauri-apps/api/core";

/**
 * 即梦画布 CLI（`dreamina-canvas`）—— 和设置里的「即梦 CLI」（`dreamina`）是两个独立工具。
 * 它面向 Agent / 自动化流程，操作即梦协同画布（建画布、上传素材、生成、查任务、下载）。
 * 使用文档：https://bytedance.larkoffice.com/wiki/QO66wGahSiakEHkJbxIcNBtDnAc
 */
function requireDesktop() {
  if (!isTauri()) {
    throw new Error("即梦画布 CLI 只能在桌面端使用，请打开 LenTalk 桌面应用后再操作。");
  }
}

export interface JimengCanvasCliStatus {
  /** 可执行文件能跑起来（`dreamina-canvas version` 成功） */
  found: boolean;
  version: string | null;
  loggedIn: boolean;
  /** 当前登录账号（`auth account`）；未登录时为 null */
  account: string | null;
  message: string;
}

export interface JimengCanvasCliLoginStart {
  needAuth: boolean;
  verificationUri: string | null;
  userCode: string | null;
  deviceCode: string | null;
  expiresAt: string | null;
  message: string;
}

export interface JimengCanvasCliLoginCheck {
  success: boolean;
  message: string;
}

export interface JimengCanvasInstallation {
  executable: string;
  installed: boolean;
  version: string;
}

/** 登录前确保本机可用；缺失时使用随包的用户级安装器。 */
export async function ensureJimengCanvasCli(executable: string): Promise<JimengCanvasInstallation> {
  requireDesktop();
  return invoke<JimengCanvasInstallation>("jimeng_canvas_cli_ensure", { executable });
}

export async function queryJimengCanvasCliStatus(
  executable: string
): Promise<JimengCanvasCliStatus> {
  requireDesktop();
  return await invoke<JimengCanvasCliStatus>("jimeng_canvas_cli_status", { executable });
}

/** 申请授权材料。`force=true` 走切换账号（`auth login --force`，先清当前 profile 再授权）。 */
export async function startJimengCanvasCliLogin(
  executable: string,
  options?: { force?: boolean }
): Promise<JimengCanvasCliLoginStart> {
  requireDesktop();
  return await invoke<JimengCanvasCliLoginStart>("jimeng_canvas_cli_login_start", {
    executable,
    force: options?.force ?? false,
  });
}

/**
 * 等待并完成登录（`auth wait --device-code`）。
 * 同一次设备授权持续等待（最多 5 分钟），由 CLI 完成凭据交换与保存。
 * 🔴 不能用 `auth status` 代替 —— 它只读本地状态，不会拿 device code 去换 token。
 */
export async function checkJimengCanvasCliLogin(
  executable: string,
  deviceCode: string,
  timeoutSeconds = 300,
): Promise<JimengCanvasCliLoginCheck> {
  requireDesktop();
  return await invoke<JimengCanvasCliLoginCheck>("jimeng_canvas_cli_login_check", {
    executable,
    deviceCode,
    timeoutSeconds,
  });
}

export async function logoutJimengCanvasCli(
  executable: string
): Promise<JimengCanvasCliLoginCheck> {
  requireDesktop();
  return await invoke<JimengCanvasCliLoginCheck>("jimeng_canvas_cli_logout", { executable });
}

export interface JimengCanvasVideoRequest {
  executable: string;
  prompt: string;
  /** 服务端模型标识，如 `seedance_2.5`（不是节点上显示的 `jimeng-canvas/...` id） */
  model: string;
  mode: "t2v" | "first_last_frame" | "m2v";
  duration: number;
  aspectRatio: string;
  resolution: string;
  referenceImages?: string[];
  /**
   * 参考视频（`m2v`）。额度按模型来自目录的 `references.types[video].max`
   * （`seedance_2.5_flash` 5 段、`seedance_2.5` 10 段、2.0 系 3 段）。
   *
   * 传本地路径 / `asset://` / http(s) 都行 —— 后端会先物化成临时文件再
   * `resource upload --type=video` 登记，最后用 `res:<id>` 挂到 `--ref`。
   */
  referenceVideos?: string[];
  /** 参考音频（m2v 最多 10 个）；不传 = 音频没进生成 */
  referenceAudio?: string[];
  /**
   * 目标画布（`canvas ls` 的 projectId）。
   *
   * 不传时后端会在账号里找一张名为 `LenTalk` 的画布，没有就新建 —— 也就是说所有工程、
   * 所有节点都会堆在同一张画布上。按工程分画布走
   * `application/jimengCanvasProject.ts` 的 `ensureJimengCanvasProject`。
   */
  projectId?: string;
  /**
   * 前端节点的 clientJobId，用于「提交前取消」：后端按它记账，在素材上传 /
   * 建节点 / `node run` 之间逐段检查取消标志。不传就只能等它跑完。
   */
  clientJobId?: string;
}

/**
 * 用即梦画布 CLI 生成视频：上传参考素材 → 建节点并运行 → 等终态 → 下载到本地。
 * 返回本地文件路径。全过程由 CLI 的 `node create video --run --wait` 完成，
 * 单次可能跑几分钟（`--wait` 最长 10 分钟）。
 */
export async function generateJimengCanvasVideo(
  request: JimengCanvasVideoRequest
): Promise<string> {
  requireDesktop();
  return await invoke<string>("generate_jimeng_canvas_video", { request });
}

export interface JimengCanvasImageRequest {
  executable: string;
  prompt: string;
  /** 服务端模型标识，如 `seedream_4.5` */
  model: string;
  mode: "t2i" | "i2i";
  aspectRatio: string;
  resolution: string;
  /**
   * 生成张数（`--count`）。
   *
   * 固定张数模型必须与目录声明一致（MJ 8.2 恒为 4），后端会按模型目录强制覆盖 ——
   * 漏传或传错都会被服务端以 `service.2 / generation.output_count` 拒掉。
   */
  count?: number;
  referenceImages?: string[];
  projectId?: string;
}

/** 用即梦画布 CLI 生成图片，返回 JSON 字符串：本地文件路径数组（多图模型一档多张）。 */
export async function generateJimengCanvasImage(
  request: JimengCanvasImageRequest
): Promise<string> {
  requireDesktop();
  return await invoke<string>("generate_jimeng_canvas_image", { request });
}

/**
 * 解析画布 CLI 图片结果。
 *
 * 后端统一返回 JSON 路径数组；兼容历史/异常情况下的单个路径字符串。
 * MJ 8.2 一档 4 张必须原样保留 4 个路径，后续 Canvas 才能拆成 4 个结果节点。
 */
export function parseJimengCanvasImageResult(raw: string): string[] {
  const trimmed = raw.trim();
  if (trimmed.startsWith("[")) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (Array.isArray(parsed)) {
        const sources = parsed.filter(
          (value): value is string => typeof value === "string" && value.trim().length > 0
        );
        if (sources.length > 0) return sources;
      }
    } catch {
      // 非法 JSON 按旧版单个路径兜底。
    }
  }
  return trimmed ? [trimmed] : [];
}

/** 账号下一张协作画布的定位摘要（`canvas ls` 的 items 一一对应）。 */
export interface JimengCanvasProject {
  projectId: string;
  name: string;
  /** 毫秒时间戳；CLI 没给时为 null */
  createdAt: number | null;
  updatedAt: number | null;
}

/** 列出账号下全部画布（含用户在官网自己建的，只读，不会改动任何东西）。 */
export async function listJimengCanvasProjects(
  executable: string
): Promise<JimengCanvasProject[]> {
  requireDesktop();
  return await invoke<JimengCanvasProject[]>("jimeng_canvas_project_list", { executable });
}

/**
 * 新建一张画布。
 *
 * 不传 `--use`：创建后**不会**改 CLI 的「当前画布」，后续所有命令都显式带 projectId，
 * 免得把用户官网正在用的画布悄悄切走。
 */
export async function createJimengCanvasProject(
  executable: string,
  name: string
): Promise<JimengCanvasProject> {
  requireDesktop();
  return await invoke<JimengCanvasProject>("jimeng_canvas_project_create", {
    executable,
    name,
  });
}

export interface JimengCanvasAudioRequest {
  executable: string;
  prompt: string;
  /** 服务端模型标识：`legacy_tts` / `seedtts3` / `seed_audio_v1` / `seed_music_1.0` / `minimax_speech_*` */
  model: string;
  mode: "tts" | "music";
  /** music 模式的时长（秒，最小 30） */
  duration?: number;
  referenceAudio?: string[];
  /** 参考图片（Seed Audio 全能配音支持 1 张，随上游图片节点传入）。 */
  referenceImages?: string[];
  /** 参考视频（Seed Audio 1.5 全能配音支持 1 段，随上游视频节点传入）。 */
  referenceVideos?: string[];
  /**
   * 模型场景：`text-reading`（朗读）或 `omni-dubbing`（全能配音）。
   * Seed Audio 系模型的 flag 表里 `--scenario` 是 **required**；其余模型没有这一项，
   * 传了会被 CLI 拒掉 —— 所以按模型档案传，别一律带上。
   */
  scenario?: "text-reading" | "omni-dubbing";
  /** 音色 ID（`voice list` 的 `voiceId`），与 `voiceName` 互斥，ID 优先。 */
  voiceId?: string;
  /** 音色名称（`voice list` 的 `voiceName`）。朗读场景必填其一。 */
  voiceName?: string;
  projectId?: string;
}

/** 用即梦画布 CLI 生成音频，返回本地文件路径（走 `node create audio --run --wait`）。 */
export async function generateJimengCanvasAudio(
  request: JimengCanvasAudioRequest
): Promise<string> {
  requireDesktop();
  return await invoke<string>("generate_jimeng_canvas_audio", { request });
}

/** `voice list` 里的一条音色。 */
export interface JimengVoice {
  voiceId: string;
  voiceName: string;
  platform: string | null;
  previewAvailable: boolean;
}

export interface JimengVoiceCatalog {
  items: JimengVoice[];
  /** 服务端还有下一页（我们只拉前 3 页 = 300 个） */
  hasMore: boolean;
  totalCount: number;
}

/**
 * 拉某个 TTS 模型的音色名册（`voice list --model=<model>`）。
 *
 * 只读、免费、无副作用；前端按模型缓存，不落库 —— 名册服务端会调，
 * 存下来容易变成「一条点不动的音色」。
 */
export async function listJimengCanvasVoices(
  executable: string,
  model: string
): Promise<JimengVoiceCatalog> {
  requireDesktop();
  return await invoke<JimengVoiceCatalog>("jimeng_canvas_voice_list", { executable, model });
}

/* ── 自动更新 ─────────────────────────────────────────────────────────────── */

export interface JimengCanvasUpdateStatus {
  /** 当前可执行文件的版本（如 `1.5.2`），跑不起来时为 null */
  currentVersion: string | null;
  /** 安装脚本里写的最新发布批次（如 `1_0_0_83`） */
  remoteBuild: string | null;
  /** 上次装好时记下的批次；首次检查时为空 */
  installedBuild: string | null;
  /** 有更新可装（首次检查恒为 false —— 只落基线不下载） */
  updateAvailable: boolean;
  /** 配套 Skill（~/.agents/skills/dreamina-canvas-cli）也需要更新 */
  skillUpdateAvailable?: boolean;
  /** 直接展示给人的一句话结论 */
  message: string;
}

/**
 * 查一次更新。
 *
 * `manual=false` 时后端按 6 小时节流（每次开 App 都打一次网络没有意义）；
 * 手动点「检查更新」传 `true` 强制问服务端。
 */
export async function checkJimengCanvasCliUpdate(
  executable: string,
  manual = true
): Promise<JimengCanvasUpdateStatus> {
  requireDesktop();
  return await invoke<JimengCanvasUpdateStatus>("jimeng_canvas_update_check", { executable, manual });
}

/**
 * 下载并替换可执行文件。
 *
 * 后端会先把新文件跑一遍 `version` 验活、备份旧版，再替换 —— 失败时保留原版本。
 */
export async function applyJimengCanvasCliUpdate(executable: string): Promise<JimengCanvasUpdateStatus> {
  requireDesktop();
  return await invoke<JimengCanvasUpdateStatus>("jimeng_canvas_update_apply", { executable });
}
