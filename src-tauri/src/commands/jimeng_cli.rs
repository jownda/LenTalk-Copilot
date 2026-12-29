use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::thread;
use std::time::{Duration, Instant};
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};

#[cfg(target_os = "windows")]
use std::os::windows::process::CommandExt;

use base64::Engine;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tauri::{AppHandle, Emitter, Manager};
use uuid::Uuid;

use crate::commands::video_cfr::resolve_ffmpeg_path;
use crate::commands::video_edit::probe_media;

// The Dreamina CLI refreshes and persists the OAuth record during normal
// commands. Running two CLI processes at once can make its keyring backend
// return "store unavailable" (especially on Windows Credential Manager).
static JIMENG_CLI_PROCESS_LOCK: OnceLock<Mutex<()>> = OnceLock::new();
const CLI_COMMAND_TIMEOUT: Duration = Duration::from_secs(30);
// 提交带多张参考图的任务时, CLI 需要读取并上传本地文件, 速度受磁盘、网络和
// 即梦服务端排队影响。提交命令本身不是生成任务, 但 30 秒对 7-9 张图过于激进。
const CLI_SUBMIT_COMMAND_TIMEOUT: Duration = Duration::from_secs(5 * 60);
const CLI_TASK_TIMEOUT: Duration = Duration::from_secs(30 * 60);
const JIMENG_CLI_MAX_REFERENCE_IMAGES: usize = 9;

/// 本地 CLI 视频任务的取消表 —— 键是前端传进来的 `client_job_id`。
///
/// 本地 CLI 是**阻塞式 invoke**：前端没法直接中断已经交出去的调用，所以取消只能由后端
/// 在提交链路的检查点上自行发现。语义与远端任务一致：平台受理前取消 = 零成本；
/// 受理之后（`submit_id` 已拿到 / 画布 `node run` 已发出）检查点早已走过，表里也不再有
/// 这条记录，取消会返回 `false`，前端不能谎报成功。
static LOCAL_CLI_VIDEO_CANCELS: OnceLock<Mutex<HashMap<String, Arc<AtomicBool>>>> = OnceLock::new();

/// 用户主动取消时的统一错误文案 —— 前端据此把节点落成「已取消生成」而不是红色失败。
pub const LOCAL_CLI_CANCELED_MESSAGE: &str = "已取消生成";

fn cancel_registry() -> &'static Mutex<HashMap<String, Arc<AtomicBool>>> {
    LOCAL_CLI_VIDEO_CANCELS.get_or_init(|| Mutex::new(HashMap::new()))
}

/// 一次提交的取消标志；随 blocking 任务结束（含出错/取消）自动摘表，不会堆积。
struct LocalCliCancelGuard {
    key: Option<String>,
    flag: Arc<AtomicBool>,
}

impl LocalCliCancelGuard {
    fn new(client_job_id: Option<&str>) -> Self {
        let key = client_job_id
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(str::to_string);
        let flag = Arc::new(AtomicBool::new(false));
        if let Some(key) = &key {
            if let Ok(mut table) = cancel_registry().lock() {
                table.insert(key.clone(), flag.clone());
            }
        }
        Self { key, flag }
    }

    fn flag(&self) -> &Arc<AtomicBool> {
        &self.flag
    }
}

impl Drop for LocalCliCancelGuard {
    fn drop(&mut self) {
        if let Some(key) = &self.key {
            if let Ok(mut table) = cancel_registry().lock() {
                table.remove(key);
            }
        }
    }
}

/// 检查点：用户已点取消就中止本次提交。放在「还没送到平台」的每一段之间。
fn ensure_local_cli_not_canceled(flag: &Arc<AtomicBool>) -> Result<(), String> {
    if flag.load(Ordering::SeqCst) {
        return Err(LOCAL_CLI_CANCELED_MESSAGE.to_string());
    }
    Ok(())
}

/// 取消一次还没提交到平台的本地 CLI 视频任务。
///
/// - `true`：已置位，阻塞中的提交会在下一个检查点中止并把节点落成「已取消生成」；
/// - `false`：这条任务已经不在表里（已完成 / 已交到平台），前端应立刻收掉取消入口。
#[tauri::command]
pub fn cancel_local_cli_video(client_job_id: String) -> bool {
    let key = client_job_id.trim();
    if key.is_empty() {
        return false;
    }
    let Ok(table) = cancel_registry().lock() else {
        return false;
    };
    match table.get(key) {
        Some(flag) => {
            flag.store(true, Ordering::SeqCst);
            true
        }
        None => false,
    }
}

/// 画布素材上传(`resource upload`)的单次超时: 4K 图和音频单个可能几十 MB,
/// 30 秒的通用命令超时在慢网下必然不够。
const CANVAS_UPLOAD_TIMEOUT: Duration = Duration::from_secs(180);

/// 视频素材的上传超时。
///
/// 一段 720p / 30 秒的参考视频常有三四十 MB，弱网下 180 秒会被判成超时；重试三次
/// 仍然全部超时，用户看到的就是「参考视频上传失败」而素材其实没问题。
const CANVAS_VIDEO_UPLOAD_TIMEOUT: Duration = Duration::from_secs(600);

/// 画布本身的读/建操作(`canvas ls` / `canvas create`)超时。
///
/// 这两个动作在服务端是轻量的, 但 CLI 每次启动都要先做一遍联网自检(实测 18~48 秒),
/// 30 秒的通用超时会把一半的调用打成失败 —— 表现就是「画布列表时有时无」。
const CANVAS_ADMIN_TIMEOUT: Duration = Duration::from_secs(90);

/// 画布素材上传的最大尝试次数与退避。///
/// 与生成提交的保守策略(见 `JIMENG_SUBMIT_MAX_ATTEMPTS` 上方注释)不是一回事: 上传素材
/// **不消耗积分**, 而且下面用内容哈希派生 `--resource-id` 幂等键, 重试不会在服务端留下
/// 重复对象。最坏情况也只是多一个孤儿素材, 代价远小于把 `human_intervention` 原样甩给用户。
const CANVAS_UPLOAD_MAX_ATTEMPTS: u32 = 3;
const CANVAS_UPLOAD_RETRY_BACKOFF_MS: [u64; 2] = [1_500, 4_000];
/// 上传成功后再等资源「可用」的轮数（每轮 2s，合计 30s）。
///
/// 🔴 上传接口回 `resourceId` **不等于**服务端已经处理完这份素材：大图要转码/校验。
/// 拿还在 `running` 的资源去 `node create`，服务端会用 `service.2`
/// （"The service rejected the request as invalid"）把建节点拒掉 —— 这句报错一个字都
/// 没提素材，实测排查了很久才定位到「素材还没 ready」。所以在返回 `res:<id>` 之前
/// 先问一句状态，比事后猜便宜得多。
const CANVAS_UPLOAD_READY_WAITS: u32 = 15;

/// 画布视频「参考音频」的最短时长（秒）。
///
/// 服务端会对 `materials.types.audio.duration_seconds` 做校验，实测 1.463 秒的音频被
/// `service.2 / FIELD_VALUE_INVALID` 拒掉，原文是「An audio content is 1.463 seconds long;
/// the selected model currently requires at least 1.8 seconds」。这条下限 **CLI 的
/// `model list` 里没有**（那里只写 audio 数量 0~10），只能到提交时才炸，所以本地先拦一道，
/// 免得白跑一遍上传 + 建节点 + 报价。
const CANVAS_AUDIO_MIN_SECONDS: f64 = 1.8;

/// 参考音频太短时提前报错。
///
/// 探测失败（没有 ffmpeg / 文件读不了）一律放行：拦不住的错误交给服务端，不该在这里
/// 变成一个假的「音频不合格」。
fn ensure_canvas_audio_long_enough(app: &AppHandle, files: &[PathBuf]) -> Result<(), String> {
    if files.is_empty() {
        return Ok(());
    }
    let Some(ffmpeg) = resolve_ffmpeg_path(app) else {
        return Ok(());
    };
    for path in files {
        let probe = probe_media(&ffmpeg, &path.to_string_lossy());
        if let Some(duration) = probe.duration_sec {
            let name = path
                .file_name()
                .and_then(|value| value.to_str())
                .unwrap_or("参考音频");
            // 0.0x 秒几乎只能说明「拿到的是一帧画面，不是音轨」——典型是被误存成图片的
            // 文件，或者用户把一张图挂到了音色参考上。说「只有 0.04 秒」只会让人发懵。
            if duration < 0.1 {
                return Err(format!(
                    "参考音频「{name}」里没有任何音轨（探测时长 {duration:.2} 秒），这个文件不是音频。\
                     请重新选择音频节点，或换一条真正的音频文件"
                ));
            }
            if duration < CANVAS_AUDIO_MIN_SECONDS {
                return Err(format!(
                    "参考音频「{name}」只有 {duration:.2} 秒，即梦画布要求每段音频至少 \
                     {CANVAS_AUDIO_MIN_SECONDS:.1} 秒才能当音色参考（服务端会直接拒掉这次提交）。\
                     请换一条更长的音频，或先把它补长到 {CANVAS_AUDIO_MIN_SECONDS:.1} 秒以上"
                ));
            }
        }
    }
    Ok(())
}

/// 各视频模型的 `--prompt` 字数上限，来源 `dreamina-canvas model list --type=video`（CLI 1.1.1）。
///
/// 服务端对所有模式（t2v / m2v / first_last_frame）用的是同一个上限，返回 `None`
/// 表示这个型号没登记过 —— 那种情况**不拦**，交给服务端判，别拿猜的数字误杀。
fn canvas_prompt_max_length(model: &str) -> Option<usize> {
    match model.trim() {
        "happyhorse_1.1" => Some(2500),
        "seedance_pro_fast" => Some(2000),
        "seedance_2.5" | "seedance_2.5_draft" => Some(15000),
        "wan_3.0" => Some(20000),
        "seedance_2.0_vip" | "seedance_2.0_fast_vip" | "seedance_2.0_mini" => Some(4000),
        _ => None,
    }
}

/// 提示词超长时本地先拦一道。
///
/// 真机抓到的拒绝体（`seedance_2.0_vip`，6604 字）：
/// ```json
/// {"ok":false,"error":{"code":"service.2","class":"invalid_input",
///   "message":"The service rejected the request as invalid. Check the command input and retry.",
///   "validation":{"reasonCode":"FIELD_VALUE_INVALID","fieldPath":"params.prompt",
///                 "detail":"Use no more than 4000 characters (currently 6604)."}}}
/// ```
/// CLI 的**本地校验放行**（`node create --dry-run` 也不拦），所以不提前算字数的话，
/// 用户只会拿到一句不含主语的 `service.2`，而字数这个唯一线索被埋在 validation 里。
fn ensure_canvas_prompt_fits(model: &str, prompt: &str) -> Result<(), String> {
    let Some(limit) = canvas_prompt_max_length(model) else {
        return Ok(());
    };
    // 服务端按字符计数（一个汉字算 1），不是字节 —— 用 chars() 才和它一致。
    let characters = prompt.trim().chars().count();
    if characters <= limit {
        return Ok(());
    }
    let alternative = if limit < 15000 {
        "；提示词不便压缩时可换 Seedance 2.5（上限 15000 字）或 Wan 3.0（上限 20000 字）"
    } else {
        ""
    };
    Err(format!(
        "提示词 {characters} 字，超过 {model} 的上限 {limit} 字（服务端只会回一句 \
         service.2，看不出是字数问题）。请删到 {limit} 字以内再生成{alternative}"
    ))
}


// 提交阶段的重试策略 —— 一切以即梦官方规则为准, 首要保证**不重复扣费**。
//
// 官方 CLI 说明(`dreamina -h`):
//   * "All generation operations consume credits." —— 扣费发生在**生成任务被创建**时;
//     `list_task` 返回的 commerce_info.credit_count 就是账单, 任务失败也会留下
//     CreditPreDeductNotEnough 这类预扣记录。
//   * "local files are uploaded automatically before submit" —— 本地素材在 submit
//     **之前**上传, 所以上传阶段失败时任务根本还没创建, 重试不产生任何新扣费。
//
// 因此重试的前提是**能证明服务端还没有这一次的任务**, 只有两条路:
//   ① 向服务端核对(首选): `list_task` 查得到这次的任务就绝不重试 —— 已扣费,
//      再提交就是重复下单; 查得到且任务还活着, 就直接接管它(既不重复扣费也不丢任务);
//   ② 报错本身证明卡在 submit 之前的上传阶段(见 PRESUBMIT_FAILURE_PATTERNS)。
// 两条都走不通(核对不了 + 报错阶段不明)时**一律不重试** —— 宁可让用户看到错误,
// 也不能冒重复扣费的风险。
const JIMENG_SUBMIT_MAX_ATTEMPTS: u32 = 3;
const JIMENG_SUBMIT_RETRY_BACKOFF_MS: [u64; 2] = [2_000, 5_000];

/// 轮询阶段(`query_result`)连续网络失败的最大重试次数(每次间隔 3 秒)。
///
/// 与提交阶段**完全不同的安全前提**: `query_result` 是只读、免费、幂等的, 而且走到这一步
/// 说明任务**已经在服务端创建并预缴了积分** —— 一次网络抖动就整段失败, 等于把已经扣过费的
/// 任务丢掉(用户实报的报文正是这样: 轮询 `get_history_by_ids` 时
/// `context deadline exceeded (Client.Timeout exceeded while awaiting headers)` 直接终止了
/// 整个 4K 生成)。所以这里可以放心地连续重试, 只有失败到上限才放弃。
const JIMENG_POLL_MAX_CONSECUTIVE_FAILURES: u32 = 10;
/// 上传参考图用的字节图床服务; 仅在提交失败后用于连通性诊断。
const JIMENG_UPLOAD_HOST: &str = "imagex.bytedanceapi.com";

/// 能证明「失败发生在服务端创建任务之前」的特征(大小写不敏感)。
///
/// 官方 CLI 会先把本地素材上传到字节图床再 submit —— 命中这些特征说明卡在上传阶段,
/// 此时服务端没有任务、没有预缴积分, 重试是安全的。两个真实命中的例子:
/// `ApplyImageUpload: do request ... context deadline exceeded`、
/// `upload resource "...image-1.png": upload image: apply phase`。
const PRESUBMIT_FAILURE_PATTERNS: &[&str] = &[
    "applyimageupload",
    "commit image upload",
    "upload resource",
    "upload image",
    "apply phase",
    "commit phase",
    // 真实报文: `upload resource "...image-1.png": upload image: upload phase,
    // no file upload, please check log for more details` —— 同样卡在 submit 之前。
    "upload phase",
    "no file upload",
];

/// 瞬时网络失败的特征(大小写不敏感)。命中只代表「值得再试一次」, 真正能不能重试还要由
/// `probe_server_task` 确认服务端没有这一次的任务(见 `decide_submit_retry`)。
///
/// 刻意**不**包含「即梦 CLI 命令超过 N 秒未返回」——那是我们自己的提交超时,
/// 重试一次就要再等 5 分钟, 不如让用户尽快看到错误。
const TRANSIENT_SUBMIT_FAILURE_PATTERNS: &[&str] = &[
    "context deadline exceeded",
    "deadline exceeded",
    "i/o timeout",
    "timed out",
    "connection reset",
    "connection refused",
    "connection aborted",
    "connection closed",
    "broken pipe",
    "unexpected eof",
    "network is unreachable",
    "no such host",
    "temporary failure in name resolution",
    "tls handshake",
    "service unavailable",
    "bad gateway",
    "gateway timeout",
];

/// 即梦 CLI 官方二进制下载前缀（与官方安装脚本 `https://jimeng.jianying.com/cli` 同源，
/// Windows / macOS / Linux 各平台产物都在同一目录下）。
/// 仅在用户明确触发「自动安装」时使用；域名为白名单内固定地址，不做任何动态拼接。
const JIMENG_CLI_DOWNLOAD_BASE: &str =
    "https://lf3-static.bytednsdoc.com/obj/eden-cn/psj_hupthlyk/ljhwZthlaukjlkulzlp/dreamina_cli_beta";
const JIMENG_CLI_VERSION_URL: &str =
    "https://lf3-static.bytednsdoc.com/obj/eden-cn/psj_hupthlyk/ljhwZthlaukjlkulzlp/version.json";
/// 下载后文件必须大于该阈值才认为有效，避免把错误页/极小残片当安装包。
/// 各平台官方产物都在 26MB 以上，1MB 只是兜底下限。
const JIMENG_CLI_MIN_BINARY_BYTES: u64 = 1024 * 1024;

/// Windows: 阻止控制台子进程弹出终端窗口。
/// 即梦 CLI 一次任务会反复调用（提交 + 每 3 秒 query_result + queue_count），
/// 不设置该标志时每个子进程都会闪出一个黑窗口，关闭窗口等于杀掉子进程导致命令失败。
/// macOS 无此机制，保持原有行为。
#[cfg(target_os = "windows")]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

#[derive(Debug, Deserialize)]
pub struct GenerateJimengCliVideoRequest {
    pub client_job_id: Option<String>,
    pub executable: String,
    pub prompt: String,
    pub model_version: String,
    pub duration: u32,
    pub aspect_ratio: String,
    pub video_resolution: Option<String>,
    pub image_mode: Option<String>,
    pub reference_images: Option<Vec<String>>,
    /// 参考视频（`multimodal2video` 全能参考）。额度按型号：
    /// `seedance2.5` 收 10 段、2.0 家族收 3 段；`text2video` 通道一段都不收。
    pub reference_videos: Option<Vec<String>>,
    pub reference_audio: Option<Vec<String>>,
}

#[tauri::command]
pub async fn generate_jimeng_cli_video(
    app: AppHandle,
    request: GenerateJimengCliVideoRequest,
) -> Result<String, String> {
    tokio::task::spawn_blocking(move || generate_video_blocking(&app, request))
        .await
        .map_err(|error| format!("即梦 CLI 任务执行中断: {error}"))?
}

fn generate_video_blocking(
    app: &AppHandle,
    request: GenerateJimengCliVideoRequest,
) -> Result<String, String> {
    let executable = request.executable.trim();
    if executable.is_empty() {
        return Err("请先在「设置 - 密钥 - 即梦 CLI」中填写 CLI 可执行命令".to_string());
    }
    if request.prompt.trim().is_empty() {
        return Err("即梦 CLI 视频生成需要提示词".to_string());
    }
    let video_resolution = resolve_video_resolution(&request);
    // 目录里有这个型号就以目录为准（见 validate_model_and_duration 的说明）。
    let catalog = crate::commands::jimeng_catalog::load_cached_catalog(app);
    validate_model_and_duration(
        &request.model_version,
        request.duration,
        &video_resolution,
        catalog.as_ref(),
    )?;

    let run_id = Uuid::new_v4().to_string();
    // 从这一刻起这次提交进入「可取消」状态：前端节点上的「取消生成」会按
    // client_job_id 置位，下面的检查点在还没送到平台之前中止本次提交。
    let cancel = LocalCliCancelGuard::new(request.client_job_id.as_deref());
    let input_dir = std::env::temp_dir().join(format!("lentalk-jimeng-cli-{run_id}"));
    fs::create_dir_all(&input_dir)
        .map_err(|error| format!("无法创建即梦 CLI 临时目录: {error}"))?;

    let result = (|| {
        ensure_local_cli_not_canceled(cancel.flag())?;
        let reference_images = materialize_data_urls(
            request.reference_images.as_deref().unwrap_or_default(),
            &input_dir,
            "image",
        )?;
        if reference_images.len() > JIMENG_CLI_MAX_REFERENCE_IMAGES {
            return Err(format!(
                "即梦 CLI 最多支持 {} 张参考图片，当前有 {} 张，请删除多余参考图后重试",
                JIMENG_CLI_MAX_REFERENCE_IMAGES,
                reference_images.len()
            ));
        }
        let reference_audio = materialize_audio_files(
            request.reference_audio.as_deref().unwrap_or_default(),
            &input_dir,
        )?;
        // 参考视频：`multimodal2video` 才认 `--video`，`text2video` 一段都不收，
        // 所以有没有视频直接决定走哪个子命令（见 resolve_video_command）。
        let reference_videos = materialize_video_files(
            request.reference_videos.as_deref().unwrap_or_default(),
            &input_dir,
        )?;
        let command = resolve_video_command(
            request.image_mode.as_deref(),
            &reference_images,
            &reference_videos,
            &reference_audio,
        )?;
        if command == "multimodal2video"
            && reference_images.is_empty()
            && reference_videos.is_empty()
            && request.model_version != "seedance2.5"
        {
            return Err("即梦 CLI 的纯音频参考需要选择 Seedance 2.5".to_string());
        }
        let download_dir = resolve_download_dir(app, &run_id)?;
        // 素材已经规整成临时文件，但一个字节都还没传给平台 —— 最后一个零成本检查点。
        ensure_local_cli_not_canceled(cancel.flag())?;
        run_jimeng_video_task(
            app,
            executable,
            &command,
            &request,
            &video_resolution,
            &reference_images,
            &reference_videos,
            &reference_audio,
            &download_dir,
            cancel.flag(),
        )
    })();

    let _ = fs::remove_dir_all(&input_dir);
    result
}

fn resolve_video_resolution(request: &GenerateJimengCliVideoRequest) -> String {
    request
        .video_resolution
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or("720p")
        .to_ascii_lowercase()
}

/// 视频模型的本地前置校验。
///
/// 🔴 **目录优先**：下面这份白名单是手写的，CLI 每加一个型号就得跟着改一次，漏改的表现
/// 是「平台已经支持、软件自己先报不支持」。所以先查自动同步下来的模型目录：只要目录里
/// 有这个型号，就按目录声明的时长区间与分辨率档位校验，白名单只作为「还没同步过任何
/// 目录」时的兜底。
fn validate_model_and_duration(
    model_version: &str,
    duration: u32,
    video_resolution: &str,
    catalog: Option<&crate::commands::jimeng_catalog::ModelCatalog>,
) -> Result<(), String> {
    if let Some(entry) = catalog.and_then(|catalog| catalog.find(model_version)) {
        if !entry.durations.is_empty() && !entry.durations.contains(&duration) {
            let (min, max) = (
                entry.durations.first().copied().unwrap_or(duration),
                entry.durations.last().copied().unwrap_or(duration),
            );
            return Err(format!(
                "{model_version} 支持 {min}–{max} 秒视频，请在节点中调整时长"
            ));
        }
        if !entry.resolutions.is_empty()
            && !entry
                .resolutions
                .iter()
                .any(|value| value.eq_ignore_ascii_case(video_resolution))
        {
            return Err(format!(
                "{model_version} 不支持 {video_resolution}，可选：{}",
                entry.resolutions.join("、")
            ));
        }
        return Ok(());
    }

    const SUPPORTED: [&str; 7] = [
        "seedance2.0",
        "seedance2.0fast",
        "seedance2.0_vip",
        "seedance2.0fast_vip",
        "seedance2.0mini",
        "seedance2.5",
        // 服务端有、`text2video -h` 1.4.21 还没写的型号（实测 720p/1080p/4k、4–30 秒）。
        "seedance2.5_flash",
    ];

    // 与图片同理：`seedance2.5_flash` 这类新型号在 `text2video -h` 里还没有,
    // 但服务端已经在白名单里 —— 用同步过来的型号快照放行。
    if let Some(entry) = crate::commands::jimeng_catalog::legacy_snapshot_model(model_version) {
        let (min, max) = (
            entry.min_duration.unwrap_or(4),
            entry.max_duration.unwrap_or(15),
        );
        if !(min..=max).contains(&duration) {
            return Err(format!(
                "{model_version} 支持 {min}–{max} 秒视频，请在节点中调整时长"
            ));
        }
        if !entry.resolutions.is_empty()
            && !entry
                .resolutions
                .iter()
                .any(|value| value.eq_ignore_ascii_case(video_resolution))
        {
            return Err(format!(
                "{model_version} 不支持 {video_resolution}，可选：{}",
                entry.resolutions.join("、")
            ));
        }
        return Ok(());
    }

    if !SUPPORTED.contains(&model_version) {
        return Err(format!("即梦 CLI 不支持视频模型: {model_version}"));
    }
    let maximum = if model_version == "seedance2.5" || model_version == "seedance2.5_flash" {
        30
    } else {
        15
    };
    if !(4..=maximum).contains(&duration) {
        return Err(format!(
            "{model_version} 支持 4–{maximum} 秒视频，请在节点中调整时长"
        ));
    }
    let supported_resolutions: &[&str] = match model_version {
        "seedance2.5" => &["480p", "720p", "1080p"],
        // flash 这一档**没有 480p**：服务端会直接回
        // `video_resolution 480p requires model_version seedance2.5`，加进列表只会让用户必失败。
        "seedance2.5_flash" => &["720p", "1080p", "4k"],
        "seedance2.0_vip" => &["720p", "1080p", "4k"],
        _ => &["720p"],
    };
    if !supported_resolutions.contains(&video_resolution) {
        return Err(format!(
            "{model_version} 不支持 {video_resolution}，可选：{}",
            supported_resolutions.join("、")
        ));
    }
    Ok(())
}

fn materialize_data_urls(
    sources: &[String],
    directory: &Path,
    prefix: &str,
) -> Result<Vec<PathBuf>, String> {
    sources
        .iter()
        .filter(|source| !source.trim().is_empty())
        .enumerate()
        .map(|(index, source)| {
            let (mime, encoded) = source
                .split_once(',')
                .ok_or_else(|| "即梦 CLI 参考图片格式无效".to_string())?;
            if !mime.starts_with("data:image/") {
                return Err("即梦 CLI 参考图片必须是图片文件".to_string());
            }
            let bytes = base64::engine::general_purpose::STANDARD
                .decode(encoded)
                .map_err(|error| format!("无法读取即梦 CLI 参考图片: {error}"))?;
            let extension = mime
                .split(';')
                .next()
                .and_then(|value| value.rsplit('/').next())
                .filter(|value| matches!(*value, "png" | "jpeg" | "jpg" | "webp"))
                .unwrap_or("png");
            let path = directory.join(format!("{prefix}-{}.{}", index + 1, extension));
            fs::write(&path, bytes)
                .map_err(|error| format!("无法写入即梦 CLI 参考图片: {error}"))?;
            Ok(path)
        })
        .collect()
}

/// 把参考音频物化成**本地文件**（`resource upload --file` / `--ref` 只认本地路径）。
///
/// 画布里的音频节点来源并不总是本地文件：
/// - 远端生成或从外部导入的音频是 `https://…`；
/// - 素材库里的小片段可能是 `data:audio/…;base64,…`；
/// - 前端展示用的 `asset://localhost/…` 也是常见形态。
///
/// 以前这里只认本地路径，其余一律报「必须来自已连接的本地音频节点」——
/// 用户明明连了节点，看到这句无从下手。现在统一落到临时目录再交给 CLI。
/// 把参考图片物化成**本地文件**（`resource upload --type=image` 只认本地路径）。
///
/// 上游图片节点可能是本地路径、`asset://` 展示地址、素材库的 `data:image/...`，
/// 或者远端生成后的 https 地址 —— 和音频 / 视频参考一样统一落盘再上传。
pub(crate) fn materialize_image_files(sources: &[String], directory: &Path) -> Result<Vec<PathBuf>, String> {
    sources
        .iter()
        .filter(|source| !source.trim().is_empty())
        .enumerate()
        .map(|(index, source)| materialize_image_source(source, directory, index))
        .collect()
}

fn materialize_image_source(
    source: &str,
    directory: &Path,
    index: usize,
) -> Result<PathBuf, String> {
    let trimmed = source.trim();

    // ① data URL：解码落盘
    if trimmed.starts_with("data:") {
        let (meta, encoded) = trimmed
            .split_once(',')
            .ok_or_else(|| "参考图片的 data URL 格式无效".to_string())?;
        let mime = meta.trim_start_matches("data:").split(';').next().unwrap_or("");
        if !mime.starts_with("image/") {
            return Err(format!("参考图片不是图片数据（{mime}）"));
        }
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(encoded)
            .map_err(|error| format!("无法解码参考图片: {error}"))?;
        let extension = image_extension(mime, "");
        let path = directory.join(format!("image-{}.{extension}", index + 1));
        fs::write(&path, bytes).map_err(|error| format!("无法写入参考图片: {error}"))?;
        return Ok(path);
    }

    // ② asset:// / http://asset.localhost：前端展示地址，真实文件就在本机
    if let Some(local) = local_path_from_asset_url(trimmed) {
        if local.is_file() {
            return normalize_image_extension(local, directory, index);
        }
    }

    // ③ http(s)：下载到临时目录
    if trimmed.starts_with("http://") || trimmed.starts_with("https://") {
        return download_image_to_file(trimmed, directory, index);
    }

    // ④ 本地路径
    let path = source_path(trimmed);
    if path.is_file() {
        return normalize_image_extension(path, directory, index);
    }
    Err(format!(
        "参考图片文件不存在：{}。请重新连接图片节点，或把它导入素材库后再试",
        if trimmed.is_empty() { "(空)".to_string() } else { trimmed.to_string() }
    ))
}

fn normalize_image_extension(
    path: PathBuf,
    directory: &Path,
    index: usize,
) -> Result<PathBuf, String> {
    if let Some(actual) = crate::commands::image::sniff_media_extension(&read_file_head(&path, 12))
    {
        if !matches!(actual, "png" | "jpg" | "jpeg" | "webp" | "gif" | "bmp" | "avif") {
            return Err(format!(
                "参考图片实际不是图片文件（{}）：{}。请把真正的图片节点连到「引用素材」里",
                actual,
                path.display()
            ));
        }
        let current = path
            .extension()
            .and_then(|value| value.to_str())
            .unwrap_or("")
            .to_ascii_lowercase();
        if current == actual || (current == "jpeg" && actual == "jpg") {
            return Ok(path);
        }
        let target = directory.join(format!("image-{}.{actual}", index + 1));
        fs::copy(&path, &target)
            .map_err(|error| format!("无法准备参考图片（扩展名与内容不一致）: {error}"))?;
        return Ok(target);
    }
    Ok(path)
}

fn image_extension(content_type: &str, url: &str) -> String {
    let mime = content_type
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    let from_mime = match mime.as_str() {
        "image/jpeg" | "image/jpg" => Some("jpg"),
        "image/webp" => Some("webp"),
        "image/gif" => Some("gif"),
        "image/bmp" => Some("bmp"),
        "image/avif" => Some("avif"),
        "image/png" => Some("png"),
        _ => None,
    };
    if let Some(value) = from_mime {
        return value.to_string();
    }
    url.split('?')
        .next()
        .and_then(|path| path.rsplit('.').next())
        .map(|value| value.to_ascii_lowercase())
        .filter(|value| matches!(value.as_str(), "png" | "jpg" | "jpeg" | "webp" | "gif" | "bmp" | "avif"))
        .unwrap_or_else(|| "png".to_string())
}

fn download_image_to_file(
    url: &str,
    directory: &Path,
    index: usize,
) -> Result<PathBuf, String> {
    let client = reqwest::blocking::Client::builder()
        .timeout(Duration::from_secs(180))
        .build()
        .map_err(|error| format!("无法创建下载客户端: {error}"))?;
    let response = client
        .get(url)
        .header("Accept-Encoding", "identity")
        .send()
        .map_err(|error| format!("参考图片下载失败（网络）: {error}"))?;
    let status = response.status();
    if !status.is_success() {
        return Err(format!("参考图片下载失败（HTTP {}）: {url}", status.as_u16()));
    }
    let content_type = response
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .unwrap_or("")
        .to_string();
    let bytes = response
        .bytes()
        .map_err(|error| format!("读取参考图片响应失败: {error}"))?;
    let extension = image_extension(&content_type, url);
    let path = directory.join(format!("image-{}.{extension}", index + 1));
    fs::write(&path, bytes).map_err(|error| format!("无法写入参考图片: {error}"))?;
    Ok(path)
}

pub(crate) fn materialize_audio_files(
    sources: &[String],
    directory: &Path,
) -> Result<Vec<PathBuf>, String> {
    sources
        .iter()
        .filter(|source| !source.trim().is_empty())
        .enumerate()
        .map(|(index, source)| materialize_audio_source(source, directory, index))
        .collect()
}

/// 把参考视频物化成**本地文件**（`resource upload --file` / `--ref` 只认本地路径）。
///
/// 与音频那条并行而不是合并：「参考音频」的历史包袱是它可能**装在视频文件里**
/// （从 mp4 抽音轨时落盘的 mime 就是 video/*），合并成一条会把 mp4 当音频扩名。
pub(crate) fn materialize_video_files(
    sources: &[String],
    directory: &Path,
) -> Result<Vec<PathBuf>, String> {
    sources
        .iter()
        .filter(|source| !source.trim().is_empty())
        .enumerate()
        .map(|(index, source)| materialize_video_source(source, directory, index))
        .collect()
}

/// 单个视频来源 → 本地文件路径。
fn materialize_video_source(
    source: &str,
    directory: &Path,
    index: usize,
) -> Result<PathBuf, String> {
    let trimmed = source.trim();

    // ① data URL：解码落盘
    if trimmed.starts_with("data:") {
        let (meta, encoded) = trimmed
            .split_once(',')
            .ok_or_else(|| "参考视频的 data URL 格式无效".to_string())?;
        let mime = meta.trim_start_matches("data:").split(';').next().unwrap_or("");
        if !mime.starts_with("video/") && !mime.contains("octet-stream") {
            return Err(format!("参考视频不是视频数据（{mime}）"));
        }
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(encoded)
            .map_err(|error| format!("无法解码参考视频: {error}"))?;
        let extension = video_extension(mime, "");
        let path = directory.join(format!("video-{}.{extension}", index + 1));
        fs::write(&path, bytes).map_err(|error| format!("无法写入参考视频: {error}"))?;
        return Ok(path);
    }

    // ② asset:// / http://asset.localhost：前端展示地址，真实文件就在本机
    if let Some(local) = local_path_from_asset_url(trimmed) {
        if local.is_file() {
            return normalize_video_extension(local, directory, index);
        }
    }

    // ③ http(s)：下载到临时目录
    if trimmed.starts_with("http://") || trimmed.starts_with("https://") {
        return download_video_to_file(trimmed, directory, index);
    }

    // ④ 本地路径
    let path = source_path(trimmed);
    if path.is_file() {
        return normalize_video_extension(path, directory, index);
    }
    Err(format!(
        "参考视频文件不存在：{}。请重新连接视频节点，或把它导入素材库后再试",
        if trimmed.is_empty() { "(空)".to_string() } else { trimmed.to_string() }
    ))
}

/// 扩展名和内容对不上时纠正；内容其实是音频就直接报错。
///
/// 把音频当视频上传，服务端只会回一句 `service.2 / invalid_input`，
/// 用户完全看不出「这条引用根本不是视频」。
fn normalize_video_extension(
    path: PathBuf,
    directory: &Path,
    index: usize,
) -> Result<PathBuf, String> {
    let Some(actual) = crate::commands::image::sniff_media_extension(&read_file_head(&path, 12))
    else {
        return Ok(path);
    };
    if matches!(
        actual,
        "mp3" | "wav" | "m4a" | "aac" | "ogg" | "flac" | "opus" | "amr"
    ) {
        return Err(format!(
            "参考视频实际是音频文件（{}）：{}。请把真正的视频节点连到「引用素材」里",
            actual,
            path.display()
        ));
    }
    // 只纠正能确定的两种容器；webm/mkv 的 EBML 魔数会互相误判，原样交给 CLI。
    if !matches!(actual, "mp4" | "mov") {
        return Ok(path);
    }
    let current = path
        .extension()
        .and_then(|value| value.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    if current == actual {
        return Ok(path);
    }
    if let Some(sibling) = sibling_media_file(&path, actual) {
        return Ok(sibling);
    }
    let target = directory.join(format!("video-{}.{actual}", index + 1));
    fs::copy(&path, &target)
        .map_err(|error| format!("无法准备参考视频（扩展名与内容不一致）: {error}"))?;
    Ok(target)
}

/// 视频扩展名：先看 URL 后缀，再看 Content-Type。
fn video_extension(content_type: &str, url: &str) -> String {
    let from_url = url
        .split('?')
        .next()
        .and_then(|path| path.rsplit('.').next())
        .map(|value| value.to_ascii_lowercase())
        .filter(|value| matches!(value.as_str(), "mp4" | "mov" | "webm" | "mkv" | "avi"));
    if let Some(value) = from_url {
        return value;
    }
    let mime = content_type.split(';').next().unwrap_or("").trim().to_ascii_lowercase();
    match mime.as_str() {
        "video/quicktime" => "mov",
        "video/webm" => "webm",
        "video/x-matroska" => "mkv",
        "video/x-msvideo" => "avi",
        _ => "mp4",
    }
    .to_string()
}

/// 远端视频下载到临时文件。视频比音频大得多，超时单独放宽。
fn download_video_to_file(
    url: &str,
    directory: &Path,
    index: usize,
) -> Result<PathBuf, String> {
    let client = reqwest::blocking::Client::builder()
        .timeout(Duration::from_secs(600))
        .build()
        .map_err(|error| format!("无法创建下载客户端: {error}"))?;
    let response = client
        .get(url)
        .header("Accept-Encoding", "identity")
        .send()
        .map_err(|error| format!("参考视频下载失败（网络）: {error}"))?;
    let status = response.status();
    if !status.is_success() {
        let hint = if status == reqwest::StatusCode::FORBIDDEN
            || status == reqwest::StatusCode::NOT_FOUND
        {
            "这条视频存的是远端临时链接且已失效，请在视频节点里重新导入或重新生成后再试"
        } else {
            "请检查网络或该链接是否可用"
        };
        return Err(format!("参考视频下载失败：HTTP {status}。{hint}（{url}）"));
    }
    let content_type = response
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .unwrap_or("")
        .to_string();
    let bytes = response
        .bytes()
        .map_err(|error| format!("参考视频下载失败（响应体中断）: {error}"))?;
    if bytes.is_empty() {
        return Err(format!("参考视频下载失败：内容为空（{url}）"));
    }
    let extension = video_extension(&content_type, url);
    let path = directory.join(format!("video-{}.{extension}", index + 1));
    fs::write(&path, &bytes).map_err(|error| format!("无法写入参考视频: {error}"))?;
    Ok(path)
}

/// 单个音频来源 → 本地文件路径。
fn materialize_audio_source(
    source: &str,
    directory: &Path,
    index: usize,
) -> Result<PathBuf, String> {
    let trimmed = source.trim();

    // ① data URL：直接解码落盘
    if trimmed.starts_with("data:") {
        let (meta, encoded) = trimmed
            .split_once(',')
            .ok_or_else(|| "参考音频的 data URL 格式无效".to_string())?;
        let mime = meta.trim_start_matches("data:").split(';').next().unwrap_or("");
        if !mime.starts_with("audio/") && !mime.starts_with("video/") {
            return Err(format!("参考音频不是音频数据（{mime}）"));
        }
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(encoded)
            .map_err(|error| format!("无法解码参考音频: {error}"))?;
        let extension = audio_extension(mime, "");
        let path = directory.join(format!("audio-{}.{extension}", index + 1));
        fs::write(&path, bytes).map_err(|error| format!("无法写入参考音频: {error}"))?;
        return Ok(path);
    }

    // ② asset:// / http://asset.localhost：前端展示地址，真实文件就在本机
    if let Some(local) = local_path_from_asset_url(trimmed) {
        if local.is_file() {
            return normalize_audio_extension(local, directory, index);
        }
    }

    // ③ http(s)：下载到临时目录
    if trimmed.starts_with("http://") || trimmed.starts_with("https://") {
        return download_audio_to_file(trimmed, directory, index);
    }

    // ④ 本地路径
    let path = source_path(trimmed);
    if path.is_file() {
        return normalize_audio_extension(path, directory, index);
    }
    Err(format!(
        "参考音频文件不存在：{}。请重新连接音频节点，或把它导入素材库后再试",
        if trimmed.is_empty() { "(空)".to_string() } else { trimmed.to_string() }
    ))
}

/// 扩展名和实际内容对不上时，给一份扩展名正确的临时副本。
///
/// 真机踩到过：`images/<md5>.png` 里装的其实是 mp3（落盘时 MIME 认不出来、兜底成了 png）。
/// 直接把 `.png` 交给 CLI，ffmpeg 会按图片解析、只算出 0.04 秒 —— 一个十几秒的音频
/// 就这样被当成「太短」拒掉，报错还指着 `.png` 说事，用户完全看不懂问题在哪。
fn normalize_audio_extension(
    path: PathBuf,
    directory: &Path,
    index: usize,
) -> Result<PathBuf, String> {
    let Some(actual) = crate::commands::image::sniff_media_extension(&read_file_head(&path, 12))
    else {
        return Ok(path);
    };
    // 只有「确认是音频」才动手：未知格式原样交给 CLI，别自作聪明。
    if !matches!(
        actual,
        "mp3" | "wav" | "m4a" | "aac" | "ogg" | "flac" | "opus" | "amr"
    ) {
        return Ok(path);
    }
    let current = path
        .extension()
        .and_then(|value| value.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    if current == actual {
        return Ok(path);
    }
    // ① 同一落盘根下的兄弟目录里已经有正确扩展名的同内容文件 —— 直接用那份，
    //    一个字节都不复制。真机的形态就是 `audio/<md5>.mp3` 与 `images/<md5>.png` 并存。
    if let Some(sibling) = sibling_media_file(&path, actual) {
        return Ok(sibling);
    }
    // ② 实在找不到才复制一份扩展名正确的临时副本（原始文件保持不动）。
    let target = directory.join(format!("audio-{}.{actual}", index + 1));
    fs::copy(&path, &target)
        .map_err(|error| format!("无法准备参考音频（扩展名与内容不一致）: {error}"))?;
    Ok(target)
}

/// 在落盘根的兄弟子目录里找 `<stem>.<extension>`（目录布局：`<根>/{images,audio,videos}/`）。
///
/// 只认一层：`<根>/images/x.png` → 试 `<根>/audio/x.mp3`。找不到就返回 None，
/// 由调用方决定要不要复制 —— 别去全盘找，那会把简单问题拖成卡顿。
fn sibling_media_file(path: &Path, extension: &str) -> Option<PathBuf> {
    let media_root = path.parent()?.parent()?;
    let stem = path.file_stem()?.to_str()?;
    for sub in ["audio", "images", "videos"] {
        let candidate = media_root.join(sub).join(format!("{stem}.{extension}"));
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    None
}

fn read_file_head(path: &Path, length: usize) -> Vec<u8> {
    use std::io::Read;
    let Ok(mut file) = fs::File::open(path) else {
        return Vec::new();
    };
    let mut buffer = vec![0_u8; length];
    let read = file.read(&mut buffer).unwrap_or(0);
    buffer.truncate(read);
    buffer
}

/// `asset://localhost/<path>` / `http://asset.localhost/<path>` → 本机路径。
fn local_path_from_asset_url(source: &str) -> Option<PathBuf> {
    let rest = source
        .strip_prefix("asset://localhost/")
        .or_else(|| source.strip_prefix("http://asset.localhost/"))
        .or_else(|| source.strip_prefix("https://asset.localhost/"))?;
    let decoded = urlencoding::decode(rest).ok()?;
    let decoded_str: &str = decoded.as_ref();
    // Windows 下 `asset://localhost/C:/…` 会多一个前导斜杠。
    #[cfg(target_os = "windows")]
    let decoded_str = decoded_str.strip_prefix('/').unwrap_or(decoded_str);
    Some(PathBuf::from(decoded_str))
}

/// 远端音频下载到临时文件。
///
/// `Accept-Encoding: identity` 是必须的：开了压缩后大文件常常「HTTP 200 但响应体中断」，
/// 报错只显示 transport 错误，看起来像网络问题。
fn download_audio_to_file(url: &str, directory: &Path, index: usize) -> Result<PathBuf, String> {
    let client = reqwest::blocking::Client::builder()
        .timeout(Duration::from_secs(180))
        .build()
        .map_err(|error| format!("无法创建下载客户端: {error}"))?;
    let response = client
        .get(url)
        .header("Accept-Encoding", "identity")
        .send()
        .map_err(|error| format!("参考音频下载失败（网络）: {error}"))?;
    let status = response.status();
    if !status.is_success() {
        // 远端链接过期是最常见的 403/404：音频节点存的是当年的临时地址。
        // 这种情况只能重新导入/重新生成，必须把话说清楚。
        let hint = if status == reqwest::StatusCode::FORBIDDEN
            || status == reqwest::StatusCode::NOT_FOUND
        {
            "这条音频存的是远端临时链接且已失效，请在音频节点里重新导入或重新生成后再试"
        } else {
            "请检查网络或该链接是否可用"
        };
        return Err(format!("参考音频下载失败：HTTP {status}。{hint}（{url}）"));
    }
    let content_type = response
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .unwrap_or("")
        .to_string();
    let bytes = response
        .bytes()
        .map_err(|error| format!("参考音频下载失败（响应体中断）: {error}"))?;
    if bytes.is_empty() {
        return Err(format!("参考音频下载失败：内容为空（{url}）"));
    }
    let extension = audio_extension(&content_type, url);
    let path = directory.join(format!("audio-{}.{extension}", index + 1));
    fs::write(&path, &bytes).map_err(|error| format!("无法写入参考音频: {error}"))?;
    Ok(path)
}

/// 音频扩展名：先看 URL 后缀，再看 Content-Type。CLI 靠后缀判断类型，给错会被服务端拒。
fn audio_extension(content_type: &str, url: &str) -> String {
    let from_url = url
        .split('?')
        .next()
        .and_then(|path| path.rsplit('.').next())
        .map(|value| value.to_ascii_lowercase())
        .filter(|value| matches!(value.as_str(), "mp3" | "wav" | "m4a" | "aac" | "ogg" | "flac"));
    if let Some(value) = from_url {
        return value;
    }
    let mime = content_type.split(';').next().unwrap_or("").trim().to_ascii_lowercase();
    match mime.as_str() {
        "audio/mpeg" | "audio/mp3" => "mp3",
        "audio/wav" | "audio/x-wav" | "audio/wave" => "wav",
        "audio/mp4" | "audio/x-m4a" | "video/mp4" => "m4a",
        "audio/aac" => "aac",
        "audio/ogg" => "ogg",
        "audio/flac" => "flac",
        _ => "mp3",
    }
    .to_string()
}

fn source_path(source: &str) -> PathBuf {
    let trimmed = source.trim();
    if let Some(path) = trimmed.strip_prefix("file://") {
        let decoded = urlencoding::decode(path).unwrap_or_else(|_| path.into());
        let decoded_str: &str = decoded.as_ref();
        // Windows 下 file:// 路径形如 /C:/xxx, 去掉前导斜杠
        #[cfg(target_os = "windows")]
        let decoded_str = decoded_str.strip_prefix('/').unwrap_or(decoded_str);
        return PathBuf::from(decoded_str);
    }
    PathBuf::from(trimmed)
}

fn resolve_video_command(
    image_mode: Option<&str>,
    images: &[PathBuf],
    videos: &[PathBuf],
    audio: &[PathBuf],
) -> Result<&'static str, String> {
    if image_mode == Some("first-last") {
        if images.len() != 2 {
            return Err("即梦 CLI 首尾帧模式需要两张图片".to_string());
        }
        if !audio.is_empty() {
            return Err("即梦 CLI 首尾帧模式暂不支持同时引用音频".to_string());
        }
        // `frames2video` 只有 `--first` / `--last`，塞不进视频；而首尾帧本身
        // 就把「参考」这件事占满了，混着提交语义也不清，所以直接拦掉。
        if !videos.is_empty() {
            return Err(
                "即梦 CLI 首尾帧模式不支持视频参考，请切回「参考图」模式，或移除视频引用".to_string(),
            );
        }
        return Ok("frames2video");
    }

    // `multimodal2video`（全能参考）才认 `--video`：只要有视频就必须走它，
    // 否则 `text2video` 会把视频静默丢掉 —— 用户以为传了，实际没传。
    if !videos.is_empty() {
        return Ok("multimodal2video");
    }

    if images.is_empty() && audio.is_empty() {
        return Ok("text2video");
    }

    // LenTalk 的「参考模式」必须保持为参考生视频。即梦的 image2video
    // 语义是图生视频，会把唯一一张图片当作首帧，并按图片原比例推断画幅，
    // 从而让节点里选择的 9:16 被 4:3 等图片比例覆盖。只有显式传入
    // 非参考模式的旧调用才保留 image2video 兼容行为。
    if image_mode != Some("reference") && images.len() == 1 && audio.is_empty() {
        return Ok("image2video");
    }
    Ok("multimodal2video")
}

pub(crate) fn resolve_download_dir(app: &AppHandle, run_id: &str) -> Result<PathBuf, String> {
    let app_data_dir = app
        .path()
        .app_data_dir()
        .map_err(|error| format!("无法定位应用数据目录: {error}"))?;
    let output_dir = app_data_dir.join("jimeng-cli/videos").join(run_id);
    fs::create_dir_all(&output_dir)
        .map_err(|error| format!("无法创建即梦 CLI 下载目录: {error}"))?;
    Ok(output_dir)
}

fn run_jimeng_video_task(
    app: &AppHandle,
    executable: &str,
    command: &str,
    request: &GenerateJimengCliVideoRequest,
    video_resolution: &str,
    images: &[PathBuf],
    videos: &[PathBuf],
    audio: &[PathBuf],
    download_dir: &Path,
    cancel: &Arc<AtomicBool>,
) -> Result<String, String> {
    let mut arguments = vec![command.to_string()];
    append_generation_args(
        &mut arguments,
        command,
        request,
        video_resolution,
        images,
        videos,
        audio,
    );
    // 先提交并立即返回 submit_id，后续由本函数自行查询并向前端上报状态。
    arguments.push("--poll=0".to_string());

    submit_and_poll_jimeng_task(
        app,
        executable,
        arguments,
        request.client_job_id.as_deref(),
        download_dir,
        JimengArtifactKind::Video,
        Some(cancel),
    )
}

/// 产物类型: 视频与图片走同一条提交-轮询链路, 只有落盘文件的扩展名与文案不同。
#[derive(Clone, Copy, PartialEq, Eq)]
enum JimengArtifactKind {
    Video,
    Image,
}

/// 提交即梦 CLI 任务并轮询到终态。
///
/// 两者共用同一链路: `--poll=0` 先拿到 submit_id, 再用 `query_result`
/// 每 3 秒查询一次, 产物被 `--download_dir` 落到本地文件。
fn submit_and_poll_jimeng_task(
    app: &AppHandle,
    executable: &str,
    arguments: Vec<String>,
    client_job_id: Option<&str>,
    download_dir: &Path,
    artifact: JimengArtifactKind,
    cancel: Option<&Arc<AtomicBool>>,
) -> Result<String, String> {
    let label = match artifact {
        JimengArtifactKind::Video => "视频",
        JimengArtifactKind::Image => "图片",
    };

    // 最后一个零成本检查点：submit 之前用户还能反悔，submit 之后就是真金白银的任务了。
    if let Some(flag) = cancel {
        ensure_local_cli_not_canceled(flag)?;
    }
    let submission = submit_jimeng_command(app, client_job_id, executable, &arguments, label)?;
    // --poll=0 通常只提交任务；保留即时结果分支，兼容 CLI 后端直接返回成品的情况。
    if is_succeeded(&submission) {
        if let Some(result) = find_downloaded_artifact(download_dir, artifact) {
            return Ok(result);
        }
        if let Some(url) = extract_http_url(&submission) {
            return Ok(url);
        }
    }
    let submit_id = extract_field(&submission, &["submit_id", "submitId"])
        .ok_or_else(|| format!("即梦 CLI 未返回 submit_id: {}", output_summary(&submission)))?;

    emit_cli_task_status(app, client_job_id, &submit_id, "queued", queue_count(executable), None);

    let task_deadline = Instant::now() + CLI_TASK_TIMEOUT;
    // 任务此刻已在服务端创建并预缴积分: 一次查询抖动就整段失败, 等于丢掉一个已经扣过费的
    // 任务。所以对瞬时网络失败做有限重试(只读 + 幂等, 重试不产生任何新费用)。
    let mut consecutive_poll_failures = 0u32;
    loop {
        if Instant::now() >= task_deadline {
            emit_cli_task_status(
                app,
                client_job_id,
                &submit_id,
                "failed",
                queue_count(executable),
                Some("即梦 CLI 任务超过 30 分钟仍未完成，已停止轮询".to_string()),
            );
            return Err("即梦 CLI 任务超时（超过 30 分钟）".to_string());
        }
        let query = match run_cli(
            executable,
            &[
                "query_result".to_string(),
                format!("--submit_id={submit_id}"),
                format!("--download_dir={}", download_dir.display()),
            ],
        ) {
            Ok(output) => {
                consecutive_poll_failures = 0;
                output
            }
            Err(message) => {
                if should_retry_poll_failure(&message, consecutive_poll_failures) {
                    consecutive_poll_failures += 1;
                    // 刻意不取 queue_count: 网络正不通时 `list_task` 会再卡满 30 秒超时,
                    // 把重试间隔拖成半分钟。
                    emit_cli_task_status(
                        app,
                        client_job_id,
                        &submit_id,
                        "retrying",
                        None,
                        Some(format!(
                            "查询结果网络失败, 正在自动重试(第 {}/{} 次; 任务已在服务端创建, 重试不会重复扣费)",
                            consecutive_poll_failures, JIMENG_POLL_MAX_CONSECUTIVE_FAILURES
                        )),
                    );
                    thread::sleep(Duration::from_secs(3));
                    continue;
                }
                let reason = describe_poll_failure(&submit_id, &message);
                emit_cli_task_status(
                    app,
                    client_job_id,
                    &submit_id,
                    "failed",
                    queue_count(executable),
                    Some(reason.clone()),
                );
                return Err(reason);
            }
        };

        if is_failed(&query) {
            emit_cli_task_status(app, client_job_id, &submit_id, "failed", queue_count(executable), Some(output_summary(&query)));
            return Err(format!("即梦 CLI {label}生成失败: {}", output_summary(&query)));
        }
        if is_succeeded(&query) {
            if let Some(result) = find_downloaded_artifact(download_dir, artifact) {
                emit_cli_task_status(app, client_job_id, &submit_id, "succeeded", Some(0), None);
                return Ok(result);
            }
            if let Some(url) = extract_http_url(&query) {
                emit_cli_task_status(app, client_job_id, &submit_id, "succeeded", Some(0), None);
                return Ok(url);
            }
            emit_cli_task_status(app, client_job_id, &submit_id, "failed", Some(0), Some(format!("任务已完成但未找到{label}文件")));
            return Err(format!("即梦 CLI 已完成任务，但未找到下载的{label}文件"));
        }

        let status = extract_field(&query, &["gen_status"]).unwrap_or_else(|| "querying".to_string());
        let normalized_status = match status.to_ascii_lowercase().as_str() {
            "querying" | "queued" | "pending" => "queued",
            "success" | "succeeded" | "fail" | "failed" => status.as_str(),
            _ => "running",
        };
        emit_cli_task_status(app, client_job_id, &submit_id, normalized_status, queue_count(executable), None);

        thread::sleep(Duration::from_secs(3));
    }
}

/// 任务记录探针结果 —— 决定「这次失败能否重试」的唯一依据。
///
/// 数据来源是 `dreamina list_task`。实测它读的是 **CLI 本地任务库**
/// (`~/.dreamina_cli/tasks.db`: 本地 37 行与 `list_task` 返回 37 条逐条一致,
/// 最老的一条 `querying` 从 09-15 起就没再更新), 不是实时服务端状态 ——
/// 但对计费判定已经够用, 因为**即梦自己的计费字段 `commerce_info` 就落在记录里**:
/// 27 条 success 全带 `credit_count`; 4 条 `generation failed`(生成阶段失败)的 fail
/// 也带 —— 说明扣费发生在**任务创建成功**时; 而「上传阶段失败」与
/// `CreditPreDeductNotEnough`(积分预扣不足)这 2 条为空 ⇒ **空就一定没扣钱**。
#[derive(Debug, Clone, PartialEq, Eq)]
enum ServerTaskProbe {
    /// 本地任务库里已经有这一次的记录。
    /// `charged` 取自 `commerce_info`: true = 已产生计费, 再提交就是重复扣费。
    Exists {
        submit_id: String,
        failed: bool,
        charged: bool,
    },
    /// 确认没有这一次的任务: 重试不会重复扣费。
    Absent,
    /// 查不动(未登录 / CLI 不可用 / `list_task` 报错 / 冒出来的是别的节点的任务):
    /// 只能退回报错阶段来判断。
    Unknown,
}

/// `list_task` 里的一条任务。
#[derive(Debug, Clone, PartialEq, Eq)]
struct TaskEntry {
    submit_id: String,
    failed: bool,
    /// 是否已经产生计费(`commerce_info` 非空)。空的失败记录 = 没扣过钱。
    charged: bool,
    prompt: String,
}

/// `list_task` 输出的解析结果。
#[derive(Debug, Clone, PartialEq, Eq)]
enum ParsedTaskList {
    /// 解析成功; `None` 表示列表为空(服务端一个任务都没有)。
    Parsed(Option<TaskEntry>),
    /// 不是任务列表(CLI 报错 / 未登录 / 输出被日志污染)。
    Unparsable,
}

/// 服务端任务快照: 比对「提交前」与「提交后」有没有冒出新任务。
#[derive(Debug, Clone, PartialEq, Eq)]
enum TaskListSnapshot {
    Read(Option<TaskEntry>),
    Unavailable,
}

/// 失败是否可证明发生在服务端创建任务之前(即上传本地素材的阶段)。
fn is_presubmit_failure(reason: &str) -> bool {
    let lowered = reason.to_ascii_lowercase();
    PRESUBMIT_FAILURE_PATTERNS
        .iter()
        .any(|pattern| lowered.contains(*pattern))
}

fn is_transient_submit_failure(reason: &str) -> bool {
    let lowered = reason.to_ascii_lowercase();
    TRANSIENT_SUBMIT_FAILURE_PATTERNS
        .iter()
        .any(|pattern| lowered.contains(*pattern))
}

/// 轮询失败是否值得重试。
///
/// 复用提交阶段那份瞬时网络失败特征表 —— 那些特征描述的是网络层, 与阶段无关。
/// 与提交阶段的关键差异是**不需要**再核对计费: 提交阶段的顾虑是「重试会不会重复下单」,
/// 而 `query_result` 只读不写, 重试永远是安全的。
fn should_retry_poll_failure(reason: &str, consecutive_failures: u32) -> bool {
    consecutive_failures < JIMENG_POLL_MAX_CONSECUTIVE_FAILURES
        && is_transient_submit_failure(reason)
}

/// 纯函数: 依据「本地任务库里有没有这一次的记录、有没有产生计费」+ 报错性质,
/// 决定这次失败能否重试。
///
/// 四种不重试的情况, 优先级从高到低:
///   ① 记录里已有计费信息 —— 已经扣过钱, 再提交就是重复扣费;
///   ② 有失败记录但报错不指向 submit 之前 —— 无法证明任务没被创建;
///   ③ 情况不明且报错不指向 submit 之前 —— 同上, 宁可不重试;
///   ④ 报错不是网络抖动(参数错、审核拦截等), 重试没有意义。
///
/// 唯一允许「已经有失败记录仍然重试」的情形: 记录里**没有计费信息**
/// (上传阶段失败留下的空壳, 实测不会产生任何费用) **且** 报错能证明卡在
/// submit 之前的上传阶段 —— 两条同时成立, 重试就不会产生新费用。
/// 反例(必须继续拦住): `CreditPreDeductNotEnough` 虽然也没有计费信息,
/// 但它不满足「卡在上传阶段」, 重试只会再被拒一次。
fn decide_submit_retry(probe: &ServerTaskProbe, reason: &str) -> bool {
    match probe {
        ServerTaskProbe::Exists { charged: true, .. } => false,
        ServerTaskProbe::Exists { charged: false, .. } => is_presubmit_failure(reason),
        ServerTaskProbe::Absent => {
            is_transient_submit_failure(reason) || is_presubmit_failure(reason)
        }
        ServerTaskProbe::Unknown => is_presubmit_failure(reason),
    }
}

/// 取 CLI 输出里第一个 `[` 到最后一个 `]` 之间的片段 —— `list_task` 返回数组,
/// 而 CLI 常在 JSON 前后夹带日志行(`user_credit` 那套取的是 `{`, 用法不同)。
fn extract_json_array(output: &str) -> Option<&str> {
    let start = output.find('[')?;
    let end = output.rfind(']')?;
    (end > start).then(|| &output[start..=end])
}

/// 解析 `list_task` 的 JSON 数组, 取第一条(CLI 按最新在前返回)。
fn parse_task_list(output: &str) -> ParsedTaskList {
    let Some(raw) = extract_json_array(output) else {
        return ParsedTaskList::Unparsable;
    };
    let Ok(value) = serde_json::from_str::<serde_json::Value>(raw) else {
        return ParsedTaskList::Unparsable;
    };
    let Some(tasks) = value.as_array() else {
        return ParsedTaskList::Unparsable;
    };
    let Some(first) = tasks.first() else {
        return ParsedTaskList::Parsed(None);
    };
    let submit_id = first
        .get("submit_id")
        .and_then(serde_json::Value::as_str)
        .unwrap_or_default()
        .to_string();
    if submit_id.is_empty() {
        return ParsedTaskList::Unparsable;
    }
    let status = first
        .get("gen_status")
        .and_then(serde_json::Value::as_str)
        .unwrap_or_default();
    // 计费字段: 成功任务形如 `{"credit_count":132,...}`; 上传阶段失败与积分预扣
    // 不足的记录里它是空串 / null —— 「空」就等于「没扣钱」, 是重试安全性的依据。
    let charged = first
        .get("commerce_info")
        .and_then(serde_json::Value::as_object)
        .is_some_and(|info| !info.is_empty());
    ParsedTaskList::Parsed(Some(TaskEntry {
        submit_id,
        failed: matches!(status.to_ascii_lowercase().as_str(), "fail" | "failed"),
        charged,
        prompt: first
            .get("prompt")
            .and_then(serde_json::Value::as_str)
            .unwrap_or_default()
            .to_string(),
    }))
}

/// 读取服务端任务快照(最新一条)。`Unavailable` 表示查不动, 调用方必须按「不冒险」处理。
fn read_task_snapshot(executable: &str, extra_env: &[(String, String)]) -> TaskListSnapshot {
    let arguments = vec!["list_task".to_string(), "--limit=1".to_string()];
    match run_cli_with_timeout_env(executable, &arguments, CLI_COMMAND_TIMEOUT, extra_env) {
        Ok(output) => match parse_task_list(&output) {
            ParsedTaskList::Parsed(entry) => TaskListSnapshot::Read(entry),
            ParsedTaskList::Unparsable => TaskListSnapshot::Unavailable,
        },
        Err(_) => TaskListSnapshot::Unavailable,
    }
}

/// 提交参数里的提示词, 用于核对「新出现的任务是不是我们这次提交的」。
fn prompt_from_arguments(arguments: &[String]) -> String {
    arguments
        .iter()
        .find_map(|argument| argument.strip_prefix("--prompt="))
        .unwrap_or_default()
        .to_string()
}

fn normalize_prompt(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// 新冒出来的任务是否属于本次提交。
///
/// 画布上可能有多个节点并发提交, 只看「最新任务变了」会把别人的任务错认成我们的,
/// 所以还要比对提示词前缀。
fn is_our_task(entry: &TaskEntry, prompt: &str) -> bool {
    const SAMPLE: usize = 120;
    let expected = normalize_prompt(prompt);
    let actual = normalize_prompt(&entry.prompt);
    if expected.len() < 40 || actual.len() < 40 {
        return false;
    }
    expected.chars().take(SAMPLE).eq(actual.chars().take(SAMPLE))
}

/// 纯函数: 比对提交前后的快照, 判断服务端有没有新产生「我们这次」的任务。
fn diff_task_snapshots(
    before: &TaskListSnapshot,
    after: &TaskListSnapshot,
    prompt: &str,
) -> ServerTaskProbe {
    let (TaskListSnapshot::Read(before), TaskListSnapshot::Read(after)) = (before, after) else {
        return ServerTaskProbe::Unknown;
    };
    let entry = match (before, after) {
        // 列表反而空了: 情况不明, 不冒险。
        (_, None) => return ServerTaskProbe::Unknown,
        // 最新任务没变 ⇒ 没有新任务。
        (Some(previous), Some(latest)) if previous.submit_id == latest.submit_id => {
            return ServerTaskProbe::Absent;
        }
        (_, Some(latest)) => latest,
    };
    if is_our_task(entry, prompt) {
        ServerTaskProbe::Exists {
            submit_id: entry.submit_id.clone(),
            failed: entry.failed,
            charged: entry.charged,
        }
    } else {
        // 冒出来的是别的节点/别的会话的任务: 无法证明我们的任务没被创建。
        ServerTaskProbe::Unknown
    }
}

/// 用 CLI 自己打印的 submit_id 去本地任务库里精确核对。
///
/// 关键事实一: 即梦 CLI **失败时也会打印** `submit_id="<uuid>"`, 但那可能只是本地 id ——
/// 实测拿它去查 `list_task --submit_id=<该值>` 会返回 `[]`。所以「输出里有 submit_id」
/// 并不等于「任务已创建」。
///
/// 关键事实二: 这里查到的记录**不是实时服务端状态**, 而是 CLI 本地任务库。
/// 真正决定能否重试的是记录里的 `commerce_info`(计费字段) —— 见 `ServerTaskProbe`。
fn probe_reported_submit_id(
    executable: &str,
    submit_id: &str,
    extra_env: &[(String, String)],
) -> ServerTaskProbe {
    let arguments = vec!["list_task".to_string(), format!("--submit_id={submit_id}")];
    match run_cli_with_timeout_env(executable, &arguments, CLI_COMMAND_TIMEOUT, extra_env) {
        Ok(output) => match parse_task_list(&output) {
            ParsedTaskList::Parsed(Some(entry)) => ServerTaskProbe::Exists {
                submit_id: entry.submit_id,
                failed: entry.failed,
                charged: entry.charged,
            },
            // 该 id 查不到 ⇒ 它只是本地 id, 服务端没有对应任务。
            ParsedTaskList::Parsed(None) => ServerTaskProbe::Absent,
            ParsedTaskList::Unparsable => ServerTaskProbe::Unknown,
        },
        Err(_) => ServerTaskProbe::Unknown,
    }
}

/// 提交失败后的计费安全核对: 服务端到底有没有这一次的任务?
fn probe_server_task(
    executable: &str,
    reported_submit_id: Option<&str>,
    baseline: &TaskListSnapshot,
    prompt: &str,
    extra_env: &[(String, String)],
) -> ServerTaskProbe {
    if let Some(submit_id) = reported_submit_id {
        let probed = probe_reported_submit_id(executable, submit_id, extra_env);
        // 精确命中说明这个 id 确实是服务端任务, 直接采信。
        if matches!(probed, ServerTaskProbe::Exists { .. }) {
            return probed;
        }
    }
    diff_task_snapshots(baseline, &read_task_snapshot(executable, extra_env), prompt)
}

/// 把即梦 CLI 的原始英文报错翻成用户能照着做的中文说明; 未命中已知模式返回 None。
fn humanize_jimeng_failure(reason: &str) -> Option<&'static str> {
    let lowered = reason.to_ascii_lowercase();
    // DNS 解析失败最容易被误判成「素材 / 提示词有问题」, 而且它的处理办法与
    // 单纯的超时完全不同, 所以要抢在下面那条上传分支之前单独识别。
    if lowered.contains("no such host") || lowered.contains("server misbehaving") {
        return Some(
            "说明: 上传参考图时域名解析失败(DNS 查不到字节的上传服务器), 与提示词、素材内容都无关,\
             也不代表账户或登录有问题。\n\
             建议: ① 先直接重试一次(这类多半是当时的偶发失败); \
             ② 把系统 DNS 换成 223.5.5.5 / 119.29.29.29, 或先执行 `ipconfig /flushdns` \
             清掉失败的解析缓存; ③ 换个网络(如手机热点)做对照。",
        );
    }
    if lowered.contains("applyimageupload")
        || lowered.contains("upload resource")
        || lowered.contains("upload image")
        || lowered.contains("apply phase")
        || lowered.contains("upload phase")
    {
        return Some(
            "说明: 卡在「参考图上传到字节图床」这一步, 还没进入生成阶段, 与提示词、素材内容无关;\
             这一步失败**不会产生任何费用**。\n\
             建议: ① 先直接重试(上传阶段失败是免费可重试的); ② 换个网络(如手机热点)做对照; \
             ③ 参考图先减到 1~2 张再试; ④ 若长期失败, 到「设置 - 密钥 - 即梦 CLI」重新登录一次。",
        );
    }
    // 生成前的安全合规检查（即梦内部叫 pre-TNS = Trust & Safety）。
    //
    // 它发生在**真正开始生成之前**，所以既不是网络问题也不是积分问题，而且同一份
    // 素材+台词重试多少次都会同样被拒 —— 必须让用户知道「换内容」才是出路，
    // 否则只会反复点生成。
    if lowered.contains("pre-tns") || lowered.contains("tns check") {
        return Some(
            "说明: 平台的内容安全合规检查（pre-TNS）未通过 —— 这次生成在「开始之前」就被拦下了，\
             与网络、积分、模型版本都无关；同一份台词/素材原样重试仍会被拦。\n\
             常见触发: ① 把产品与具体病症、疗效挂钩（胸闷、咳嗽、消炎、止痛、治愈之类）；\
             ② 产品包装上的「治疗 / 消痛」等字样被识别；③ 承诺性、绝对化用语。\n\
             建议: 把台词改成主观体感与使用场景（“贴上去很服帖”“久坐之后松快些”），\
             不承诺任何症状改善；先删掉含功效的那一句测一版，能过再加回非功效部分；\
             若包装文字是触发点，可在参考图上先把那行字弱化或裁掉。",
        );
    }
    if lowered.contains("fail_to_fetch_task")
        && (reason.contains("审核")
            || lowered.contains("moderation")
            || lowered.contains("sensitive")
            || lowered.contains("review"))
    {
        return Some(
            "说明: 本次请求被上游内容审核拦截。\n\
             建议: 调整参考素材或提示词描述(如虚化商标与文字、减少真人面部特写描述)后重试。",
        );
    }
    if lowered.contains("creditpredeductnotenough") || reason.contains("积分不足") {
        return Some(
            "说明: 即梦账户积分不足, 任务在「预扣积分」这一步就被拒了 —— 任务没有创建成功, 也没有扣费。\n             建议: 在终端运行 `dreamina-canvas auth account` 查看余额, 到即梦账户补充积分或开通会员后重试。",
        );
    }
    if lowered.contains("aigccomplianceconfirmationrequired") {
        return Some(
            "需要先在即梦 Web 端用这个模型完成一次首次生成（即梦官方的 AIGC 合规确认，ret=4010）。\n\
             影响: 请求在提交接口就被拒，任务从未创建 —— 所以即梦后台查不到记录、也没有扣积分，不是丢了任务。\n\
             做法: 到「设置 - 密钥 - 即梦 CLI」点「打开即梦网页」，用**当前 CLI 登录的同一个账号**\
             选「全能参考 / Seedance 2.5」生成一次并同意页面上的合规提示，再回来重试即可。\
             合规确认按「账号 + 模型」记，换了账号要重新做一次。",
        );
    }
    if lowered.contains("not login")
        || lowered.contains("unauthorized")
        || lowered.contains("invalid token")
        || reason.contains("未登录")
    {
        return Some(
            "说明: 即梦 CLI 的登录态已失效。\n建议: 到「设置 - 密钥 - 即梦 CLI」重新登录后再试。",
        );
    }
    // 放在最后: 超时是最泛化的一条, 必须让上面那些更具体的原因(上传阶段 / 审核 / 未登录)
    // 先命中 —— `ApplyImageUpload: ... context deadline exceeded` 就同时含「上传」与「超时」。
    if lowered.contains("context deadline exceeded")
        || lowered.contains("client.timeout exceeded")
        || lowered.contains("deadline exceeded")
        || lowered.contains("i/o timeout")
    {
        return Some(
            "说明: 请求即梦服务器时网络超时(时限内没拿到响应), 与提示词、素材内容无关;\
             即梦是国内服务, 若系统或应用带了代理, 走代理反而容易超时。\n\
             建议: ① 先直接重试一次(这类多半是当时的偶发失败); \
             ② 关掉系统代理 / VPN 再试一次做对照; ③ 换个网络(如手机热点)做对照。",
        );
    }
    None
}

/// 把报错里的临时目录折叠掉: `C:\...\Temp\lentalk-jimeng-cli-<uuid>\image-1.png`
/// 这种路径会淹没真正的原因, 换成「参考图 image-1.png」即可。
fn condense_upload_paths(reason: &str) -> String {
    const MARKER: &str = "lentalk-jimeng-cli-";
    let mut out = String::with_capacity(reason.len());
    let mut rest = reason;
    while let Some(index) = rest.find(MARKER) {
        // 左边界: 向前吃掉路径与盘符, 停在引号/空白/括号处(路径里的 `:` 不算边界,
        // 否则会停在 `C:` 上把剩下的盘符路径留在消息里)。
        let head_cut = rest[..index]
            .char_indices()
            .rev()
            .find(|&(_, character)| matches!(character, '"' | '\'' | ' ' | '(' | '[' | '=' | '\n'))
            .map(|(position, character)| position + character.len_utf8())
            .unwrap_or(0);
        out.push_str(&rest[..head_cut]);
        let tail = &rest[index..];
        let end = tail
            .char_indices()
            .find(|&(_, character)| matches!(character, '"' | '\'' | ' ' | '\n' | '\r'))
            .map(|(position, _)| position)
            .unwrap_or(tail.len());
        // 报错里的路径是 JSON 转义过的, 结尾的 `\"` 会在文件名后留下一个反斜杠,
        // 直接按分隔符切会切出空文件名 —— 先去掉尾部分隔符再取最后一段。
        let segment = tail[..end].trim_end_matches(|character| character == '/' || character == '\\');
        let file_name = segment
            .rsplit(|character| character == '/' || character == '\\')
            .next()
            .unwrap_or(segment);
        out.push_str(&format!("参考图 {file_name}"));
        rest = &tail[end..];
    }
    out.push_str(rest);
    out
}

/// DNS + TCP 探测上传服务的 80 / 443 端口, 区分三种情况:
/// 完全不通(本机网络/代理)、只有 443 通(明文 http 被漏掉)、都通(上游偶发抖动)。
fn probe_upload_host(timeout: Duration) -> String {
    let http_reachable = tcp_reachable(JIMENG_UPLOAD_HOST, 80, timeout);
    let https_reachable = tcp_reachable(JIMENG_UPLOAD_HOST, 443, timeout);
    match (http_reachable, https_reachable) {
        (false, false) => format!(
            "诊断: 本机到 {JIMENG_UPLOAD_HOST} 的 80 与 443 都不通, 问题出在本机网络或代理, 请按下面的建议处理。"
        ),
        (false, true) => format!(
            "诊断: {JIMENG_UPLOAD_HOST} 的 443 可通、80 不通 —— 即梦 CLI 的申请上传位接口走的正是明文 http, 这多半就是失败原因。请放行 80 端口(或让该域名直连)后重试。"
        ),
        (true, false) => format!(
            "诊断: {JIMENG_UPLOAD_HOST} 的 80 可通、443 不通, 本机网络策略可能限制了 https, 建议换网络重试。"
        ),
        (true, true) => format!(
            "诊断: 本机到 {JIMENG_UPLOAD_HOST} 的 80 / 443 都可达 —— 本机网络本身是通的, {JIMENG_UPLOAD_HOST} 这一个域名不是失败点。分片上传另有对象存储域名(见 CLI 日志里的 `Fail to upload`)。"
        ),
    }
}

/// DNS 解析 + TCP 连接。`to_socket_addrs` / `connect_timeout` 都是阻塞调用,
/// 只在这条失败诊断路径上使用(在 spawn_blocking 线程里, 不会卡住异步运行时)。
fn tcp_reachable(host: &str, port: u16, timeout: Duration) -> bool {
    use std::net::{TcpStream, ToSocketAddrs};
    let Ok(addresses) = (host, port).to_socket_addrs() else {
        return false;
    };
    addresses
        .filter_map(|address| TcpStream::connect_timeout(&address, timeout).ok())
        .next()
        .is_some()
}

/// 失败时的诊断文本: 说明这次走的是哪条网络 + 失败到底卡在哪个域名。
///
/// 诊断来源有优先级: **CLI 自己的日志**永远比我们猜一个域名去探测准 ——
/// 真实失败域名是分片上传随机分配的(`tos-d-lf` / `tos-d-lq` …), 猜不到。
/// 只有日志读不到时才退化为探测 `JIMENG_UPLOAD_HOST`。
fn describe_submit_failure_context(
    proxy_env: &[(String, String)],
    log_failure: Option<&CliLogFailure>,
) -> Vec<String> {
    let mut lines = Vec::new();
    match proxy_env.iter().find(|(key, _)| key == "HTTP_PROXY") {
        Some((_, value)) => lines.push(format!(
            "诊断: 检测到系统代理 {value}, 已注入给即梦 CLI(它默认不读 Windows 系统代理); 图床上传由 CLI 自行处理, 未必经过该代理。"
        )),
        None => lines.push("诊断: 未检测到可用的系统代理, 本次按直连进行。".to_string()),
    }
    match log_failure {
        Some(failure) => lines.extend(describe_cli_log_failure(failure)),
        None => lines.push(probe_upload_host(Duration::from_millis(2_500))),
    }
    lines
}

/// 是否需要人工先去网页端完成一次「模型首次生成」的合规确认。
///
/// 这类失败是**硬前置**: 重试多少次都没用, 所以提示必须放在报错的最前面,
/// 不能混在一堆技术细节后面。
fn is_compliance_blocker(reason: &str) -> bool {
    reason
        .to_ascii_lowercase()
        .contains("aigccomplianceconfirmationrequired")
}

/// 生成前的内容安全拦截（`pre-TNS check did not pass`）。
///
/// 与 `is_compliance_blocker` 不同：那种要用户去网页点一次合规确认，这种只能改内容。
/// 但两者都该把中文说明**顶到第一行** —— 原始英文（`gen_status="fail"`）对用户没有信息量，
/// 而错误报告只会取第一行当标题。
fn is_content_check_rejection(reason: &str) -> bool {
    let lowered = reason.to_ascii_lowercase();
    lowered.contains("pre-tns") || lowered.contains("tns check")
}

/// 轮询阶段失败的完整说明。
///
/// 必须讲清的第一件事是「这不是生成失败」: 任务已经在服务端创建并预缴了积分, 结果通常仍会
/// 产出, 只是本地没能查回来。所以一定把 `submit_id` 交给用户, 让他能用官方 CLI 手动取回 ——
/// 否则用户会以为白花了积分, 再去重新生成一次(那才是真的重复扣费)。
fn describe_poll_failure(submit_id: &str, message: &str) -> String {
    let mut out = format!(
        "即梦 CLI 查询结果失败(注意: 这不等于生成失败 —— 任务已在服务端创建并预缴积分): {}\n\
         说明: 卡在「查询任务结果」这一步, 与提示词、素材内容无关; 服务端通常会继续把任务跑完, \
         结果一般不会丢。\n\
         建议: ① 等一两分钟后用官方 CLI 直接取回这一次的结果(不必重新生成, 也就不用再扣一次费):\
         `dreamina query_result --submit_id={submit_id} --download_dir=.`;\
         ② 换个网络(如手机热点)做对照; ③ 若开了系统代理 / VPN, 先关掉再试。",
        condense_upload_paths(message),
    );
    if let Some(hint) = humanize_jimeng_failure(message) {
        out.push('\n');
        out.push_str(hint);
    }
    out.push('\n');
    out.push_str(&describe_cli_proxy_state());
    out.push('\n');
    out.push_str(&cli_log_hint());
    out
}

/// 取证: 即梦 CLI 会不会把请求走进代理。
///
/// CLI 是 Go 程序, 它的 http 客户端**自动读取** `HTTP_PROXY` / `HTTPS_PROXY` / `ALL_PROXY`
/// (与 Windows 系统代理无关), 而 GUI 进程的子进程会原样继承这些变量。即梦是国内服务,
/// 一旦被代理接管, 典型症状就是 `Client.Timeout exceeded while awaiting headers`。
/// 这里只做取证、不改行为 —— 用真实数据帮用户判断该不该关代理。
fn describe_cli_proxy_state() -> String {
    let mut values: Vec<String> = Vec::new();
    for key in [
        "HTTP_PROXY",
        "http_proxy",
        "HTTPS_PROXY",
        "https_proxy",
        "ALL_PROXY",
        "all_proxy",
    ] {
        if let Ok(raw) = std::env::var(key) {
            let value = raw.trim().to_string();
            // Windows 的环境变量名大小写不敏感, 同一个变量会被查出来两次 —— 按值去重。
            if !value.is_empty() && !values.contains(&value) {
                values.push(value);
            }
        }
    }
    if values.is_empty() {
        "诊断: 未检测到代理环境变量, 即梦 CLI 按直连访问即梦服务器。".to_string()
    } else {
        format!(
            "诊断: 检测到代理环境变量(HTTP_PROXY / HTTPS_PROXY / ALL_PROXY, 值: {}), \
             即梦 CLI 会自动继承 —— 即梦是国内服务, 被代理接管时容易在查询接口上超时, \
             建议关掉代理 / 清掉这些变量后重试一次做对照。",
            values.join(", ")
        )
    }
}

/// CLI 日志里读到的一次上传失败要点。
#[derive(Debug, Clone, PartialEq, Eq)]
struct CliLogFailure {
    /// 失败的那台主机(分片上传每次随机分配, 所以只能在日志里读到)。
    host: String,
    kind: CliLogFailureKind,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum CliLogFailureKind {
    /// `dial tcp: lookup <host>: no such host` —— DNS 解析失败。
    Dns,
    /// `context deadline exceeded` / `i/o timeout` —— 连接超时。
    Timeout,
    /// 只知道域名, 弄不清类型。
    Other,
}

/// 即梦 CLI 的运行日志目录(官方排障指引指定的位置)。
fn cli_log_directory() -> Option<PathBuf> {
    current_user_home().map(|home| home.join(".dreamina_cli").join("logs"))
}

/// 读最新一份 CLI 日志的尾部若干行。
///
/// CLI 的失败细节(失败域名、每次重试的原始错误)只写在它自己的日志里,
/// 透传给我们的 `fail_reason` 往往只剩一句 `no file upload, please check log` ——
/// 这正是用户说的「哪里错误都不知道」的根源。
fn read_cli_log_tail(max_lines: usize) -> Option<Vec<String>> {
    let directory = cli_log_directory()?;
    let mut newest: Option<(std::time::SystemTime, PathBuf)> = None;
    for entry in std::fs::read_dir(&directory).ok()?.flatten() {
        let path = entry.path();
        let Some(name) = path.file_name().map(|name| name.to_string_lossy().to_string()) else {
            continue;
        };
        if !name.starts_with("dreamina.log") {
            continue;
        }
        let Ok(modified) = entry.metadata().and_then(|meta| meta.modified()) else {
            continue;
        };
        if newest
            .as_ref()
            .is_none_or(|(previous, _)| modified > *previous)
        {
            newest = Some((modified, path));
        }
    }
    let (_, path) = newest?;
    let content = std::fs::read_to_string(path).ok()?;
    Some(
        content
            .lines()
            .rev()
            .take(max_lines)
            .map(str::to_string)
            .collect(),
    )
}

/// 纯函数: 从日志尾部找出上传失败的主机与类型。
///
/// 真实日志形如:
///   Error ... Fail to upload image, file_0 upload by HOST, isDirectUpload:false,
///   err:doamin tos-d-lq.bytedancevod.com, contentType , All attempts fail:
///   #1: http do, Post "https://tos-d-lq.bytedancevod.com/upload/v1/...":
///       dial tcp: lookup tos-d-lq.bytedancevod.com: no such host
/// 注意 `doamin` 是 CLI 自己的拼写, 这里按原文匹配。
fn extract_cli_log_failure(tail: &[String]) -> Option<CliLogFailure> {
    for line in tail {
        let Some(position) = line.find("lookup ") else {
            continue;
        };
        let rest = &line[position + "lookup ".len()..];
        let end = rest
            .find(|character: char| matches!(character, ':' | ' ' | '"'))
            .unwrap_or(rest.len());
        let host = rest[..end].trim();
        if !host.contains('.') {
            continue;
        }
        let lowered = rest.to_ascii_lowercase();
        let kind = if lowered.contains("no such host") {
            CliLogFailureKind::Dns
        } else if lowered.contains("timeout") || lowered.contains("i/o") {
            CliLogFailureKind::Timeout
        } else {
            CliLogFailureKind::Other
        };
        return Some(CliLogFailure {
            host: host.to_string(),
            kind,
        });
    }
    // 兜底: 只拿得到域名(CLI 的 `err:doamin <host>`)时, 按「类型未知」返回。
    for line in tail {
        let (position, marker_len) = if let Some(position) = line.find("err:doamin ") {
            (position, "err:doamin ".len())
        } else if let Some(position) = line.find("err:domain ") {
            (position, "err:domain ".len())
        } else {
            continue;
        };
        let rest = &line[position + marker_len..];
        let end = rest
            .find(|character: char| matches!(character, ',' | ' '))
            .unwrap_or(rest.len());
        let host = rest[..end].trim();
        if host.contains('.') {
            return Some(CliLogFailure {
                host: host.to_string(),
                kind: CliLogFailureKind::Other,
            });
        }
    }
    None
}

/// 失败时取证: 从 CLI 日志里读出真正的失败域名与类型。
fn read_cli_log_failure() -> Option<CliLogFailure> {
    let tail = read_cli_log_tail(200)?;
    extract_cli_log_failure(&tail)
}

/// 把日志取证结果写成用户能照做的诊断: 失败域名 + 类型 + **此刻是否已恢复**。
fn describe_cli_log_failure(failure: &CliLogFailure) -> Vec<String> {
    let what = match failure.kind {
        CliLogFailureKind::Dns => {
            "解析失败(DNS 查不到该主机)。这属于本机 DNS 层面的问题, 与提示词、素材内容无关。"
        }
        CliLogFailureKind::Timeout => "连接超时(请求发出后没等到响应)。",
        CliLogFailureKind::Other => "连接失败。",
    };
    let mut lines = vec![format!(
        "诊断: 即梦 CLI 日志显示, 失败发生在把参考图上传到字节对象存储时 —— 域名 {} {what}",
        failure.host
    )];
    // 用**此刻**的连通性做对照, 把「当时偶发」与「一直不通」区分开 ——
    // 这直接决定用户该「直接重试」还是该「先去修网络」。
    if tcp_reachable(&failure.host, 443, Duration::from_millis(2_500)) {
        lines.push(format!(
            "诊断: 本机此刻已能连通 {} ⇒ 说明是当时那一刻的偶发失败, 直接重试通常即可恢复。",
            failure.host
        ));
    } else {
        lines.push(format!(
            "诊断: 本机此刻仍连不上 {} ⇒ 请先按下面的建议处理本机网络 / DNS, 再重试。",
            failure.host
        ));
    }
    lines
}

/// 官方排障指引: 报错的完整描述在 CLI 日志里, 且很多问题升级 CLI 后即可解决。
///
/// 附在每条失败信息末尾, 用户就不会「哪里错了都不知道」——尤其当报错来自 CLI
/// 内部(比如上传阶段)而不是我们自己的链路时。
fn cli_log_hint() -> String {
    let logs = cli_log_directory()
        .map(|directory| directory.display().to_string())
        .unwrap_or_else(|| "~/.dreamina_cli/logs/".to_string());
    format!(
        "参考: 即梦 CLI 的完整运行日志在 {logs}; 按官方指引, 先保留出错的命令, 再对照该日志, \
         并优先把 CLI 升级到最新版后重试(很多问题在新版本已修复)。"
    )
}

/// 提交即梦 CLI 任务。
///
/// 失败时**先向服务端核对这次的任务有没有被创建**(即梦的生成任务一创建就预缴积分),
/// 只有确认没有才可能重试; 若发现任务其实已经建好(例如提交请求超时但服务端收到了),
/// 就直接接管它继续查询 —— 既不重复下单, 也不丢掉这个已经扣过费的任务。
fn submit_jimeng_command(
    app: &AppHandle,
    client_job_id: Option<&str>,
    executable: &str,
    arguments: &[String],
    label: &str,
) -> Result<String, String> {
    let mut attempt = 0u32;
    let mut proxy_env: Vec<(String, String)> = Vec::new();
    let mut diagnosis: Option<Vec<String>> = None;
    let mut log_failure: Option<CliLogFailure> = None;
    let prompt = prompt_from_arguments(arguments);
    // 提交前的服务端基线: 失败后用它判断有没有新任务冒出来(有 ⇒ 已扣费, 不能重试)。
    let mut baseline = read_task_snapshot(executable, &proxy_env);

    loop {
        attempt += 1;
        let outcome = run_cli_with_timeout_env(
            executable,
            arguments,
            CLI_SUBMIT_COMMAND_TIMEOUT,
            &proxy_env,
        );

        let failure_reason = match &outcome {
            Ok(output) if !is_failed(output) => return Ok(output.clone()),
            Ok(output) => output_summary(output),
            Err(message) => message.clone(),
        };
        let reported_submit_id = match &outcome {
            Ok(output) => extract_field(output, &["submit_id", "submitId"]),
            Err(_) => None,
        };

        // 第一次失败时: 解析系统代理 + 从 CLI 日志取证真实失败原因。
        // 之后的核对与重试复用同一条网络, 诊断也只生成一次。
        if diagnosis.is_none() {
            proxy_env = resolve_cli_proxy_env();
            log_failure = read_cli_log_failure();
            diagnosis = Some(describe_submit_failure_context(
                &proxy_env,
                log_failure.as_ref(),
            ));
        }
        let probe =
            probe_server_task(executable, reported_submit_id.as_deref(), &baseline, &prompt, &proxy_env);

        // 任务已建好、只是提交请求没拿到回执: 直接接管它, 不重复下单也不丢任务。
        if let ServerTaskProbe::Exists { submit_id, failed: false, .. } = &probe {
            return Ok(format!("submit_id={submit_id}"));
        }

        if !decide_submit_retry(&probe, &failure_reason) {
            let condensed = condense_upload_paths(&failure_reason);
            let mut message = match &probe {
                // 本地任务库里已经有这一次的失败记录 —— 把「到底扣没扣钱」说清楚,
                // 用户才知道能不能自己手动重试, 而不是对着一句英文发呆。
                ServerTaskProbe::Exists { submit_id, charged, .. } => {
                    let billing = if *charged {
                        "记录已产生计费, 已跳过自动重试以免重复扣费"
                    } else {
                        "记录未产生计费; 因本次报错无法确认卡在上传阶段, 已跳过自动重试 —— 你可手动重试, 不会重复扣费"
                    };
                    format!(
                        "即梦 CLI {label}失败(submit_id={submit_id} 已在本地任务库中, {billing}): {condensed}"
                    )
                }
                _ if failure_reason.starts_with("即梦 CLI") => condensed,
                _ => format!("即梦 CLI {label}生成失败: {condensed}"),
            };
            // 这一类失败(参数错、审核拦截、无法核实的超时等)原来只回一句原始错误,
            // 补上中文说明、日志取证与官方日志位置, 用户才知道下一步该做什么。
            if let Some(hint) = humanize_jimeng_failure(&failure_reason) {
                if is_compliance_blocker(&failure_reason)
                    || is_content_check_rejection(&failure_reason)
                {
                    // 必须人工去网页做一次, 顶到第一行。
                    message = format!("{hint}\n{message}");
                } else {
                    message.push('\n');
                    message.push_str(hint);
                }
            }
            if let Some(note) = &diagnosis {
                message.push('\n');
                message.push_str(&note.join("\n"));
            }
            message.push('\n');
            message.push_str(&cli_log_hint());
            return Err(message);
        }
        if attempt >= JIMENG_SUBMIT_MAX_ATTEMPTS {
            let mut message = format!(
                "即梦 CLI {label}生成失败(提交阶段失败, 已自动重试 {} 次): {}",
                JIMENG_SUBMIT_MAX_ATTEMPTS - 1,
                condense_upload_paths(&failure_reason),
            );
            if let Some(note) = &diagnosis {
                message.push('\n');
                message.push_str(&note.join("\n"));
            }
            if let Some(hint) = humanize_jimeng_failure(&failure_reason) {
                if is_compliance_blocker(&failure_reason)
                    || is_content_check_rejection(&failure_reason)
                {
                    message = format!("{hint}\n{message}");
                } else {
                    message.push('\n');
                    message.push_str(hint);
                }
            }
            message.push('\n');
            message.push_str(&cli_log_hint());
            return Err(message);
        }

        emit_cli_task_status(
            app,
            client_job_id,
            "",
            "retrying",
            None,
            Some(format!(
                "参考图上传失败, 正在自动重试(第 {}/{} 次)",
                attempt + 1,
                JIMENG_SUBMIT_MAX_ATTEMPTS
            )),
        );
        let index = ((attempt - 1) as usize).min(JIMENG_SUBMIT_RETRY_BACKOFF_MS.len() - 1);
        thread::sleep(Duration::from_millis(JIMENG_SUBMIT_RETRY_BACKOFF_MS[index]));
        // 刷新基线: 下一轮失败时以「这一轮之前」的服务端状态做比对。
        baseline = read_task_snapshot(executable, &proxy_env);
    }
}

#[derive(Clone, serde::Serialize)]
struct JimengCliTaskStatusEvent {
    client_job_id: Option<String>,
    submit_id: String,
    status: String,
    queue_count: Option<usize>,
    message: Option<String>,
}

/// 视频与图片共用同一个事件名, 前端只需监听 `jimeng-cli-status` 一处。
fn emit_cli_task_status(
    app: &AppHandle,
    client_job_id: Option<&str>,
    submit_id: &str,
    status: &str,
    queue_count: Option<usize>,
    message: Option<String>,
) {
    let _ = app.emit(
        "jimeng-cli-status",
        JimengCliTaskStatusEvent {
            client_job_id: client_job_id.map(str::to_string),
            submit_id: submit_id.to_string(),
            status: status.to_string(),
            queue_count,
            message,
        },
    );
}

fn queue_count(executable: &str) -> Option<usize> {
    let output = run_cli(executable, &["list_task".to_string(), "--limit=100".to_string()]).ok()?;
    let value: serde_json::Value = serde_json::from_str(&output).ok()?;
    let tasks = value.as_array()?;
    Some(tasks.iter().filter(|task| {
        task.get("gen_status")
            .and_then(serde_json::Value::as_str)
            .is_some_and(|status| matches!(status.to_ascii_lowercase().as_str(), "querying" | "queued" | "pending"))
    }).count())
}

fn append_generation_args(
    arguments: &mut Vec<String>,
    command: &str,
    request: &GenerateJimengCliVideoRequest,
    video_resolution: &str,
    images: &[PathBuf],
    videos: &[PathBuf],
    audio: &[PathBuf],
) {
    arguments.push(format!("--prompt={}", request.prompt.trim()));
    arguments.push(format!("--model_version={}", request.model_version));
    arguments.push(format!("--duration={}", request.duration));
    arguments.push(format!("--video_resolution={video_resolution}"));

    // 首尾帧模式的画幅由首帧图片决定，传 --ratio 会触发 CLI 的严格校验，
    // 且可能与首帧实际比例不一致。参考模式走 multimodal2video，必须显式
    // 传节点选中的 ratio，避免 CLI 按参考图比例生成。
    if command != "image2video" && command != "frames2video" {
        arguments.push(format!("--ratio={}", request.aspect_ratio));
    }

    match command {
        "image2video" => {
            arguments.push(format!("--image={}", images[0].display()));
        }
        "frames2video" => {
            arguments.push(format!("--first={}", images[0].display()));
            arguments.push(format!("--last={}", images[1].display()));
        }
        "multimodal2video" => {
            for image in images {
                arguments.push(format!("--image={}", image.display()));
            }
            for video in videos {
                arguments.push(format!("--video={}", video.display()));
            }
            for audio_path in audio {
                arguments.push(format!("--audio={}", audio_path.display()));
            }
        }
        _ => {}
    }
}

fn run_cli(executable: &str, arguments: &[String]) -> Result<String, String> {
    run_cli_with_timeout(executable, arguments, CLI_COMMAND_TIMEOUT)
}

fn run_cli_with_timeout(
    executable: &str,
    arguments: &[String],
    timeout: Duration,
) -> Result<String, String> {
    run_cli_with_timeout_env(executable, arguments, timeout, &[])
}

/// 与 `run_cli_with_timeout` 相同, 但可追加环境变量 —— 重试时用它把系统代理显式传给
/// 即梦 CLI(它不读 Windows 系统代理, 只认 `HTTP_PROXY` / `HTTPS_PROXY`)。
/// 执行 CLI 并**保留退出码**: 返回 `(成功, 合并输出)`。
///
/// 设备码轮询(`auth wait`)这类命令会把「本轮没等到」编码成**非零退出码 + JSON 错误体**。
/// 用 `run_cli` 会把它直接变成 Err, 于是永远读不到 `error.code`, 只能看到一个干巴巴的
/// 「命令执行失败」。需要读错误体内部的调用方要用这个版本。
pub(crate) fn spawn_cli_capture(
    executable: &str,
    arguments: &[String],
    timeout: Duration,
    extra_env: &[(String, String)],
) -> Result<(bool, String), String> {
    spawn_cli_capture_with_lock(
        executable,
        arguments,
        timeout,
        extra_env,
        CliProcessLock::Wait,
        None,
    )
}

/// 指定工作目录的版本，供 `jimeng-novel init` 这类依赖当前目录 `.jimeng/config.json` 的命令使用。
pub(crate) fn spawn_cli_capture_in_dir(
    executable: &str,
    arguments: &[String],
    timeout: Duration,
    extra_env: &[(String, String)],
    current_dir: &Path,
) -> Result<(bool, String), String> {
    spawn_cli_capture_with_lock(
        executable,
        arguments,
        timeout,
        extra_env,
        CliProcessLock::Skip,
        Some(current_dir),
    )
}

/// 只读探针专用：**不碰全局进程锁**。
///
/// 型号目录同步一次要并发起多个十几秒的进程；排队等锁会把它拖成几分钟，更糟的是
/// 画布 CLI 走的是同一把全局锁 —— 它一占用，旧 CLI 同步里「抢不到锁就放弃」的探针
/// 全部落空（以前旧 CLI 型号目录长期刷新失败、新模型一直不出现，直接原因就是这个）。
/// 这些探针都停在参数校验阶段（不提交生成），和正在进行的生成没有竞争关系。
pub(crate) fn probe_spawn_cli_capture(
    executable: &str,
    arguments: &[String],
    timeout: Duration,
    extra_env: &[(String, String)],
) -> Result<(bool, String), String> {
    spawn_cli_capture_with_lock(
        executable,
        arguments,
        timeout,
        extra_env,
        CliProcessLock::Skip,
        None,
    )
}

#[derive(Clone, Copy)]
enum CliProcessLock {
    Wait,
    Skip,
}

fn spawn_cli_capture_with_lock(
    executable: &str,
    arguments: &[String],
    timeout: Duration,
    extra_env: &[(String, String)],
    lock_mode: CliProcessLock,
    current_dir: Option<&Path>,
) -> Result<(bool, String), String> {
    let mutex = JIMENG_CLI_PROCESS_LOCK.get_or_init(|| Mutex::new(()));
    let lock = match lock_mode {
        CliProcessLock::Wait => Some(
            mutex
                .lock()
                .map_err(|_| "即梦 CLI 调用锁异常，请重启应用后重试".to_string())?,
        ),
        CliProcessLock::Skip => None,
    };
    let resolved = resolve_executable(executable)?;
    let mut command = build_cli_command(&resolved, extra_env);
    #[cfg(target_os = "windows")]
    if is_windows_script(&resolved) {
        // cmd.exe /S /C requires an extra pair of quotes around the complete
        // command when the executable path itself is quoted. Without it,
        // paths with spaces can be split before the .cmd/.bat file runs.
        let command_line = std::iter::once(quote_windows_arg(&resolved))
            .chain(arguments.iter().map(|argument| quote_windows_arg(argument)))
            .collect::<Vec<_>>()
            .join(" ");
        command.args(["/D", "/V:OFF", "/S", "/C"]).arg(format!("\"{command_line}\""));
    } else {
        command.args(arguments);
    }
    #[cfg(not(target_os = "windows"))]
    command.args(arguments);
    #[cfg(target_os = "windows")]
    {
        // 子进程不再弹出终端窗口；同时确保 stdio 全部被管道接管，
        // 避免 CLI 因无控制台而尝试分配新的控制台窗口。
        command.creation_flags(CREATE_NO_WINDOW);
    }
    if let Some(dir) = current_dir {
        command.current_dir(dir);
    }
    let mut child = command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|error| {
            format!(
                "无法启动即梦 CLI（{resolved}）: {error}。请确认已安装 CLI，并在设置中填写正确命令或完整路径"
            )
        })?;
    let started_at = Instant::now();
    // 必须并发把 stdout / stderr 读空：CLI 1.6.0 的模型目录单个就有 60~70KB，超过 Windows
    // 匿名管道缓冲区。以前只 `try_wait` 不读管道，子进程写满管道就卡死，直到 60 秒超时被杀 ——
    // 表现为视频清单永远拉不到、缓存里 video 为空（前端只展示内置 9 个样片/收藏模型）。
    let mut stdout_pipe = child.stdout.take();
    let mut stderr_pipe = child.stderr.take();
    let stdout_reader = thread::spawn(move || {
        use std::io::Read;
        let mut buffer = Vec::new();
        if let Some(pipe) = stdout_pipe.as_mut() {
            let _ = pipe.read_to_end(&mut buffer);
        }
        buffer
    });
    let stderr_reader = thread::spawn(move || {
        use std::io::Read;
        let mut buffer = Vec::new();
        if let Some(pipe) = stderr_pipe.as_mut() {
            let _ = pipe.read_to_end(&mut buffer);
        }
        buffer
    });
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) if started_at.elapsed() >= timeout => {
                let _ = child.kill();
                let _ = child.wait();
                let _ = stdout_reader.join();
                let _ = stderr_reader.join();
                return Err(format!("即梦 CLI 命令超过 {} 秒未返回", timeout.as_secs()));
            }
            Ok(None) => thread::sleep(Duration::from_millis(20)),
            Err(error) => {
                let _ = child.kill();
                let _ = child.wait();
                let _ = stdout_reader.join();
                let _ = stderr_reader.join();
                return Err(format!("无法检查即梦 CLI 进程状态: {error}"));
            }
        }
    };
    let stdout_bytes = stdout_reader.join().unwrap_or_default();
    let stderr_bytes = stderr_reader.join().unwrap_or_default();
    let stdout = String::from_utf8_lossy(&stdout_bytes);
    let stderr = String::from_utf8_lossy(&stderr_bytes);
    let combined = format!("{stdout}\n{stderr}");
    drop(lock);
    Ok((status.success(), combined))
}

/// 常规调用: 非零退出码一律视为失败。
fn run_cli_with_timeout_env(
    executable: &str,
    arguments: &[String],
    timeout: Duration,
    extra_env: &[(String, String)],
) -> Result<String, String> {
    let (success, combined) = spawn_cli_capture(executable, arguments, timeout, extra_env)?;
    if success {
        Ok(combined)
    } else {
        Err(format!(
            "即梦 CLI 命令执行失败: {}",
            output_summary(&combined)
        ))
    }
}

/// GUI applications inherit a minimal environment. Keep the CLI's user
/// profile and executable search paths explicit so its credential backend and
/// helper commands behave the same as when launched from a terminal.
fn build_cli_command(resolved: &str, extra_env: &[(String, String)]) -> Command {
    #[cfg(target_os = "windows")]
    let mut command = if is_windows_script(resolved) {
        let command = Command::new("cmd.exe");
        // Arguments are assembled in run_cli and passed as one /C command
        // string so paths under `Program Files` and flags remain intact.
        command
    } else {
        Command::new(resolved)
    };
    #[cfg(not(target_os = "windows"))]
    let mut command = Command::new(resolved);
    if let Some(home) = current_user_home() {
        command.env("HOME", &home);
        #[cfg(target_os = "windows")]
        {
            command.env("USERPROFILE", &home);
            // 企业/漫游用户的数据目录可能被重定向，保留系统传入的真实路径。
            if std::env::var_os("APPDATA").is_none() {
                command.env("APPDATA", PathBuf::from(&home).join("AppData/Roaming"));
            }
            if std::env::var_os("LOCALAPPDATA").is_none() {
                command.env("LOCALAPPDATA", PathBuf::from(&home).join("AppData/Local"));
            }
        }
        if let Some(parent) = Path::new(resolved).parent() {
            let mut paths = vec![parent.to_path_buf()];
            if let Some(existing) = std::env::var_os("PATH") {
                paths.extend(std::env::split_paths(&existing));
            }
            if let Ok(joined) = std::env::join_paths(paths) {
                command.env("PATH", joined);
            }
        }
        // Avoid an invalid working directory inherited from a desktop shell.
        command.current_dir(home);
    }
    for (key, value) in extra_env {
        command.env(key, value);
    }
    command
}

/// 把 Windows 系统代理(WinINET 设置)翻译成即梦 CLI 认的环境变量。
///
/// 即梦 CLI 只认 `HTTP_PROXY` / `HTTPS_PROXY`, **不读** Windows 系统代理; 而它上传
/// 参考图用的是明文 `http://` 地址, 很多代理规则只覆盖 https 就漏掉了这一步。这里把
/// 系统代理显式传给子进程, 让 CLI 和浏览器走同一条网络。
///
/// 只在「上一次提交因网络问题失败」后调用, 不进入正常路径。
#[cfg(target_os = "windows")]
fn resolve_cli_proxy_env() -> Vec<(String, String)> {
    // 应用本身就是带着代理变量启动的: 子进程默认继承环境, 不要覆盖用户的选择。
    if std::env::var_os("HTTP_PROXY").is_some() || std::env::var_os("http_proxy").is_some() {
        return Vec::new();
    }
    let Some((http, https)) = read_windows_system_proxy() else {
        return Vec::new();
    };
    vec![
        ("HTTP_PROXY".to_string(), proxy_url(&http)),
        ("HTTPS_PROXY".to_string(), proxy_url(&https)),
        ("NO_PROXY".to_string(), "localhost,127.0.0.1,::1".to_string()),
    ]
}

#[cfg(not(target_os = "windows"))]
fn resolve_cli_proxy_env() -> Vec<(String, String)> {
    // macOS / Linux 的系统代理同样不被即梦 CLI 识别, 但读取方式不同, 本次未覆盖。
    Vec::new()
}

/// 统一成 `http://host:port`: HTTPS 目标也是走 HTTP CONNECT, 这是各代理客户端通用的写法。
#[cfg(target_os = "windows")]
fn proxy_url(value: &str) -> String {
    let trimmed = value.trim();
    if trimmed.contains("://") {
        trimmed.to_string()
    } else {
        format!("http://{trimmed}")
    }
}

/// 解析注册表里的 `ProxyServer`: 既可能是裸的 `host:port`, 也可能是
/// `http=host:port;https=host:port`。同一个代理同时覆盖两种协议时, 缺失的一侧回落到另一侧。
#[cfg(target_os = "windows")]
fn parse_system_proxy_server(raw: &str) -> Option<(String, String)> {
    let raw = raw.trim();
    if raw.is_empty() {
        return None;
    }
    if !raw.contains('=') {
        return Some((raw.to_string(), raw.to_string()));
    }
    let mut http = None;
    let mut https = None;
    for entry in raw.split(';') {
        let mut parts = entry.splitn(2, '=');
        let Some(scheme) = parts.next() else {
            continue;
        };
        let value = parts.next().unwrap_or("").trim();
        if value.is_empty() {
            continue;
        }
        match scheme.trim().to_ascii_lowercase().as_str() {
            "http" => http = Some(value.to_string()),
            "https" => https = Some(value.to_string()),
            _ => {}
        }
    }
    match (http, https) {
        (Some(http), Some(https)) => Some((http, https)),
        (Some(http), None) => Some((http.clone(), http)),
        (None, Some(https)) => Some((https.clone(), https)),
        (None, None) => None,
    }
}

#[cfg(target_os = "windows")]
fn read_windows_system_proxy() -> Option<(String, String)> {
    const INTERNET_SETTINGS: &str =
        r"HKCU\Software\Microsoft\Windows\CurrentVersion\Internet Settings";
    let mut command = Command::new("reg");
    command.creation_flags(CREATE_NO_WINDOW);
    let output = command.args(["query", INTERNET_SETTINGS]).output().ok()?;
    if !output.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&output.stdout);
    let mut enabled = false;
    let mut server = None;
    for line in text.lines() {
        let mut parts = line.split_whitespace();
        let Some(name) = parts.next() else {
            continue;
        };
        let _kind = parts.next();
        let Some(value) = parts.next() else {
            continue;
        };
        if name.eq_ignore_ascii_case("ProxyEnable") {
            let value = value.trim();
            enabled = value != "0x0" && value != "0";
        } else if name.eq_ignore_ascii_case("ProxyServer") {
            server = Some(value.trim().to_string());
        }
    }
    if !enabled {
        return None;
    }
    parse_system_proxy_server(server.as_deref()?)
}

#[cfg(target_os = "windows")]
fn quote_windows_arg(argument: &str) -> String {
    if argument.is_empty()
        || argument.chars().any(char::is_whitespace)
        || argument.contains('"')
        || argument.chars().any(|character| matches!(character, '&' | '|' | '<' | '>' | '^' | '(' | ')'))
    {
        format!("\"{}\"", argument.replace('"', "\\\""))
    } else {
        argument.to_string()
    }
}

#[cfg(target_os = "windows")]
fn is_windows_script(path: &str) -> bool {
    matches!(
        Path::new(path)
            .extension()
            .and_then(|extension| extension.to_str())
            .map(|extension| extension.to_ascii_lowercase())
            .as_deref(),
        Some("cmd" | "bat")
    )
}

fn current_user_home() -> Option<PathBuf> {
    #[cfg(target_os = "windows")]
    {
        return std::env::var_os("USERPROFILE")
            .or_else(|| std::env::var_os("HOME"))
            .map(PathBuf::from)
            .filter(|path| path.is_dir());
    }

    #[cfg(not(target_os = "windows"))]
    std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map(PathBuf::from)
        .filter(|path| path.is_dir())
}

/// 解析即梦 CLI 可执行文件:
/// - 绝对路径/含斜杠 → 直接校验文件存在;
/// - 命令名 → 先查当前进程 PATH, 再查常见安装目录。
/// macOS GUI 应用(从 Finder 启动)不继承 shell 的 PATH(~/.local/bin 不在其中),
/// 因此必须主动探测常见安装位置, 否则会报 "No such file or directory"。
pub(crate) fn resolve_executable(requested: &str) -> Result<String, String> {
    let trimmed = requested.trim().trim_matches(['"', '\'']);
    if trimmed.is_empty() {
        return Err("请先在「设置 - 密钥 - 即梦 CLI」中填写 CLI 可执行命令".to_string());
    }
    let expanded = expand_windows_path(trimmed);
    if Path::new(&expanded).is_absolute() || expanded.contains('/') || expanded.contains('\\') {
        if Path::new(&expanded).is_file() {
            return Ok(expanded);
        }
        return Err(format!(
            "即梦 CLI 路径不存在: {trimmed}，请检查设置中填写的完整路径"
        ));
    }
    if let Some(found) = find_in_path(&expanded) {
        return Ok(found);
    }
    for candidate in common_locations(&expanded) {
        if Path::new(&candidate).is_file() {
            return Ok(candidate);
        }
    }
    Err(format!(
        "未找到即梦 CLI（{trimmed}）。请先在终端运行 `dreamina -h` 验证安装，或在设置中填写完整路径（Windows 示例：%USERPROFILE%\\bin\\dreamina.exe）"
    ))
}

fn expand_windows_path(path: &str) -> String {
    #[cfg(target_os = "windows")]
    {
        let mut expanded = path.to_string();
        if expanded == "~" || expanded.starts_with("~\\") || expanded.starts_with("~/") {
            if let Some(home) = current_user_home() {
                expanded = format!("{}{}", home.display(), &expanded[1..]);
            }
        }
        let mut output = String::with_capacity(expanded.len());
        let mut remainder = expanded.as_str();
        while let Some(start) = remainder.find('%') {
            output.push_str(&remainder[..start]);
            let after_start = &remainder[start + 1..];
            let Some(end) = after_start.find('%') else {
                output.push('%');
                output.push_str(after_start);
                remainder = "";
                break;
            };
            let variable = &after_start[..end];
            if let Some(value) = std::env::var_os(variable) {
                output.push_str(&value.to_string_lossy());
            } else {
                output.push('%');
                output.push_str(variable);
                output.push('%');
            }
            remainder = &after_start[end + 1..];
        }
        output.push_str(remainder);
        return output;
    }

    #[cfg(not(target_os = "windows"))]
    {
        path.to_string()
    }
}

fn find_in_path(command: &str) -> Option<String> {
    let path = std::env::var_os("PATH")?;
    for dir in std::env::split_paths(&path) {
        #[cfg(target_os = "windows")]
        {
            for suffix in windows_command_suffixes(command) {
                let candidate = dir.join(format!("{command}{suffix}"));
                if candidate.is_file() {
                    return Some(candidate.to_string_lossy().into_owned());
                }
            }
        }
        #[cfg(not(target_os = "windows"))]
        {
            let candidate = dir.join(command);
            if candidate.is_file() {
                return Some(candidate.to_string_lossy().into_owned());
            }
        }
    }
    None
}

#[cfg(target_os = "windows")]
fn windows_command_suffixes(command: &str) -> Vec<&'static str> {
    if Path::new(command).extension().is_some() {
        return vec![""];
    }
    // The installer may produce an .exe, while npm/npm.cmd and shell shims
    // commonly expose .cmd or .bat. PATHEXT is preferred when available.
    let mut suffixes = Vec::new();
    if let Some(path_ext) = std::env::var_os("PATHEXT") {
        for extension in path_ext.to_string_lossy().split(';') {
            match extension.to_ascii_lowercase().as_str() {
                ".com" => suffixes.push(".com"),
                ".exe" => suffixes.push(".exe"),
                ".bat" => suffixes.push(".bat"),
                ".cmd" => suffixes.push(".cmd"),
                _ => {}
            }
        }
    }
    for suffix in [".exe", ".cmd", ".bat", ""] {
        if !suffixes.contains(&suffix) {
            suffixes.push(suffix);
        }
    }
    suffixes
}

/// 常见安装目录(覆盖 GUI 启动无 shell PATH 的场景)
fn common_locations(command: &str) -> Vec<String> {
    let home = current_user_home().unwrap_or_default();
    #[allow(unused_mut)]
    let mut directories = vec![
        home.join(".local/bin"),
        home.join(".dreamina_cli/bin"),
        home.join(".dreamina_cli"),
        home.join(".cargo/bin"),
        PathBuf::from("/usr/local/bin"),
        PathBuf::from("/opt/homebrew/bin"),
        PathBuf::from("/opt/local/bin"),
        PathBuf::from("/usr/bin"),
    ];
    #[cfg(target_os = "windows")]
    {
        // The official Windows installer defaults to %USERPROFILE%\\bin.
        directories.push(home.join("bin"));
        if let Some(app_data) = std::env::var_os("APPDATA") {
            directories.push(PathBuf::from(app_data).join("npm"));
        }
        if let Some(local_app_data) = std::env::var_os("LOCALAPPDATA") {
            if command == "dreamina-canvas" || command == "dreamina-canvas.exe" {
                directories.push(PathBuf::from(&local_app_data)
                    .join("com.storyboard.copilot/tools/dreamina-canvas"));
            }
            directories.push(PathBuf::from(local_app_data.clone()).join("Programs"));
            directories.push(PathBuf::from(local_app_data).join("dreamina"));
        }
        directories.push(home.join("AppData/Roaming/npm"));
        directories.push(home.join("AppData/Local/Programs"));
    }
    directories
    .into_iter()
    .flat_map(|dir| {
        let path = dir.join(command);
        #[cfg(target_os = "windows")]
        {
            windows_command_suffixes(command)
                .into_iter()
                .map(|suffix| format!("{}{}", path.display(), suffix))
                .collect::<Vec<_>>()
        }
        #[cfg(not(target_os = "windows"))]
        {
            vec![path.to_string_lossy().into_owned()]
        }
    })
    .collect()
}

fn extract_field(output: &str, names: &[&str]) -> Option<String> {
    for name in names {
        for (index, _) in output.match_indices(name) {
            let remainder = output[index + name.len()..]
                .trim_start_matches(|character: char| character == ' ' || character == ':' || character == '=' || character == '"');
            let value = remainder
                .chars()
                .take_while(|character| character.is_ascii_alphanumeric() || matches!(character, '-' | '_'))
                .collect::<String>();
            if !value.is_empty() {
                return Some(value);
            }
        }
    }
    None
}

fn is_succeeded(output: &str) -> bool {
    extract_field(output, &["gen_status"]).is_some_and(|status| {
        status.eq_ignore_ascii_case("success") || status.eq_ignore_ascii_case("succeeded")
    })
}

fn is_failed(output: &str) -> bool {
    extract_field(output, &["gen_status"])
        .is_some_and(|status| status.eq_ignore_ascii_case("fail") || status.eq_ignore_ascii_case("failed"))
}

fn find_downloaded_video(directory: &Path) -> Option<PathBuf> {
    let entries = fs::read_dir(directory).ok()?;
    entries.flatten().find_map(|entry| {
        let path = entry.path();
        if path.is_dir() {
            return find_downloaded_video(&path);
        }
        let extension = path.extension()?.to_string_lossy().to_ascii_lowercase();
        matches!(extension.as_str(), "mp4" | "mov" | "webm" | "mkv").then_some(path)
    })
}

fn find_downloaded_images(directory: &Path) -> Vec<PathBuf> {
    let mut paths = Vec::new();
    let Ok(entries) = fs::read_dir(directory) else {
        return paths;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            paths.extend(find_downloaded_images(&path));
            continue;
        }
        let Some(extension) = path.extension() else {
            continue;
        };
        let extension = extension.to_string_lossy().to_ascii_lowercase();
        if matches!(extension.as_str(), "png" | "jpg" | "jpeg" | "webp") {
            paths.push(path);
        }
    }
    paths.sort_by(|left, right| left.to_string_lossy().cmp(&right.to_string_lossy()));
    paths
}

fn find_downloaded_artifact(directory: &Path, artifact: JimengArtifactKind) -> Option<String> {
    match artifact {
        JimengArtifactKind::Video => find_downloaded_video(directory)
            .map(|path| path.to_string_lossy().into_owned()),
        JimengArtifactKind::Image => {
            let paths = find_downloaded_images(directory);
            if paths.is_empty() {
                return None;
            }
            if paths.len() == 1 {
                return Some(paths[0].to_string_lossy().into_owned());
            }
            serde_json::to_string(
                &paths
                    .iter()
                    .map(|path| path.to_string_lossy().into_owned())
                    .collect::<Vec<_>>(),
            )
            .ok()
        }
    }
}

fn extract_http_url(output: &str) -> Option<String> {
    for prefix in ["https://", "http://"] {
        if let Some(index) = output.find(prefix) {
            let value = output[index..]
                .chars()
                .take_while(|character| !character.is_whitespace() && !matches!(character, '"' | '\'' | ')' | ']'))
                .collect::<String>();
            if !value.is_empty() {
                return Some(value);
            }
        }
    }
    None
}

fn output_summary(output: &str) -> String {
    let compact = output.split_whitespace().collect::<Vec<_>>().join(" ");

    // Query responses include the prompt before the actual failure reason.
    // Prefer status/error fields so a long prompt cannot hide the actionable
    // message in the generated error report.
    if let Ok(value) = serde_json::from_str::<serde_json::Value>(&compact) {
        if let Some(object) = value.as_object() {
            let fields = [
                "gen_status",
                "fail_reason",
                "error",
                "error_message",
                "message",
                "submit_id",
            ];
            let summary = fields
                .iter()
                .filter_map(|field| object.get(*field).map(|value| format!("{field}={value}")))
                .collect::<Vec<_>>()
                .join(", ");
            if !summary.is_empty() {
                return summary;
            }
        }
    }

    if compact.len() > 500 {
        // `str::len` is measured in bytes, while Rust string slices must end
        // on a UTF-8 character boundary. Find the last valid boundary within
        // the byte limit instead of slicing directly at byte 500.
        let end = compact
            .char_indices()
            .map(|(index, _)| index)
            .take_while(|index| *index <= 500)
            .last()
            .unwrap_or(0);
        format!("{}…", &compact[..end])
    } else {
        compact
    }
}

#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct JimengCliLoginStartResult {
    /// true = 需要用户在浏览器完成授权; false = 已复用本地登录态
    pub need_auth: bool,
    pub verification_uri: Option<String>,
    pub user_code: Option<String>,
    pub device_code: Option<String>,
    pub message: String,
}

#[derive(Debug, serde::Serialize)]
pub struct JimengCliLoginCheckResult {
    pub success: bool,
    pub message: String,
}

/// 开始即梦 CLI 登录: 运行 `dreamina login --headless` 获取设备码登录材料。
/// - 已登录 → need_auth=false
/// - 未登录 → 解析出 verification_uri / user_code / device_code, 由前端打开浏览器并轮询 checklogin
/// - `force=true` → 走 `dreamina relogin --headless`: 先清本地 OAuth 记录再**强制**发新材料,
///   用于「切换账号」。普通 `login` 会复用仍有效的旧登录态, 这正是切号后仍进老账号的原因。
#[tauri::command]
pub async fn jimeng_cli_login_start(
    executable: String,
    force: Option<bool>,
) -> Result<JimengCliLoginStartResult, String> {
    let executable = executable.trim().to_string();
    if executable.is_empty() {
        return Err("请先在「设置 - 密钥 - 即梦 CLI」中填写 CLI 可执行命令".to_string());
    }
    let force = force.unwrap_or(false);
    let value = executable.clone();
    let output = tokio::task::spawn_blocking(move || {
        let subcommand = if force { "relogin" } else { "login" };
        run_cli(&value, &[subcommand.to_string(), "--headless".to_string()])
    })
    .await
    .map_err(|error| format!("即梦 CLI 登录任务中断: {error}"))??;

    // relogin 已经清掉了本地记录, 输出里不可能有「复用」; 这里只在普通模式
    // 下认「已登录」, 否则强制换号会被误判成登录成功而直接返回。
    let lower = output.to_ascii_lowercase();
    let already_logged_in = !force
        && (lower.contains("复用")
            || lower.contains("已登录")
            || lower.contains("already logged")
            || lower.contains("reuse")
            || lower.contains("logged in"));
    if already_logged_in {
        return Ok(JimengCliLoginStartResult {
            need_auth: false,
            verification_uri: None,
            user_code: None,
            device_code: None,
            message: output.trim().to_string(),
        });
    }

    let verification_uri = extract_url_field(&output);
    let user_code = extract_field(&output, &["user_code", "userCode"]);
    let device_code = extract_field(&output, &["device_code", "deviceCode"]);

    let Some(verification_uri) = verification_uri else {
        return Err(format!(
            "无法从即梦 CLI 输出中找到验证地址，请手动在终端执行 `{} login` 完成登录。原始输出: {}",
            executable,
            output_summary(&output)
        ));
    };
    if user_code.is_none() || device_code.is_none() {
        return Err(format!(
            "无法从即梦 CLI 输出中解析用户码/设备码，请手动在终端执行 `{} login` 完成登录。原始输出: {}",
            executable,
            output_summary(&output)
        ));
    }

    Ok(JimengCliLoginStartResult {
        need_auth: true,
        verification_uri: Some(verification_uri),
        user_code,
        device_code,
        message: output.trim().to_string(),
    })
}

/// 查询即梦 CLI 设备码登录是否完成: `dreamina login checklogin --device_code=xxx`。
/// 前端每 2~3 秒轮询一次, 直到 success=true 或出现失败/过期。
#[tauri::command]
pub async fn jimeng_cli_login_check(
    executable: String,
    device_code: String,
) -> Result<JimengCliLoginCheckResult, String> {
    let executable = executable.trim().to_string();
    if executable.is_empty() {
        return Err("请先在「设置 - 密钥 - 即梦 CLI」中填写 CLI 可执行命令".to_string());
    }
    let device_code = device_code.trim().to_string();
    let output = tokio::task::spawn_blocking(move || {
        run_cli(&executable, &[
            "login".to_string(),
            "checklogin".to_string(),
            format!("--device_code={device_code}"),
            "--poll=0".to_string(),
        ])
    })
    .await
    .map_err(|error| format!("即梦 CLI 登录检查中断: {error}"))??;

    let lower = output.to_ascii_lowercase();
    let success = lower.contains("成功") || lower.contains("已登录")
        || lower.contains("success") || lower.contains("logged in");
    Ok(JimengCliLoginCheckResult {
        success,
        message: output.trim().to_string(),
    })
}

/// 用无痕窗口打开授权页的结果。
#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct JimengCliOpenAuthResult {
    /// 后端是否已用无痕窗口打开; false 时由前端回退到系统默认浏览器。
    pub opened: bool,
    pub private_mode: bool,
    /// 实际使用的浏览器名, 便于前端提示用户用的是哪一个。
    pub browser: Option<String>,
}

/// 常见 Chromium 内核浏览器 + 各自的无痕开关。
///
/// 即梦的设备码授权认的是**浏览器里当前登录的即梦账号**, 所以「切换账号」必须
/// 用一个没有旧 cookie 的会话, 否则授权页会直接把旧账号授出去 —— 这正是
/// 「退出登录后重新授权, 还是老账号」的根因。
fn browser_candidates() -> Vec<(&'static str, PathBuf, &'static str)> {
    #[allow(unused_mut)]
    let mut candidates: Vec<(&'static str, PathBuf, &'static str)> = Vec::new();
    #[cfg(target_os = "windows")]
    {
        for key in ["ProgramFiles(x86)", "ProgramFiles", "LOCALAPPDATA"] {
            let Some(base) = std::env::var_os(key).map(PathBuf::from) else {
                continue;
            };
            candidates.push((
                "Edge",
                base.join("Microsoft").join("Edge").join("Application").join("msedge.exe"),
                "--inprivate",
            ));
            candidates.push((
                "Chrome",
                base.join("Google").join("Chrome").join("Application").join("chrome.exe"),
                "--incognito",
            ));
        }
    }
    #[cfg(target_os = "macos")]
    {
        candidates.push((
            "Chrome",
            PathBuf::from("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"),
            "--incognito",
        ));
        candidates.push((
            "Edge",
            PathBuf::from("/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge"),
            "--inprivate",
        ));
    }
    candidates
}

/// 授权链接只允许 http(s) —— 这个值会被直接交给浏览器进程, 不做 scheme 白名单
/// 就等于把 `file://` / 自定义协议也放行了。
fn is_allowed_login_url(url: &str) -> bool {
    let lower = url.trim().to_ascii_lowercase();
    lower.starts_with("https://") || lower.starts_with("http://")
}

/// 内置登录窗口的 label —— 同一个窗口反复复用, 避免点几次堆出几个登录窗。
const JIMENG_LOGIN_WINDOW_LABEL: &str = "jimeng-login";

/// 第三方登录弹窗(抖音等)的 label 序号。
static JIMENG_LOGIN_POPUP_SEQ: std::sync::atomic::AtomicUsize =
    std::sync::atomic::AtomicUsize::new(0);

#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct JimengCliLoginWindowResult {
    pub opened: bool,
    pub label: Option<String>,
    pub message: String,
}

/// 清掉登录窗口专属会话里的账号态。
///
/// 只删 cookie 与本地存储 —— **不删整个 profile 目录**。整份目录 60MB / 800+ 文件,
/// 删完 WebView2 还要重新初始化一份全新的用户数据目录(实测量级 1~3 秒), 而用户真正
/// 要清掉的只是「这个窗口当前登录的是哪个账号」。
fn clear_login_profile_session(profile_dir: &Path) {
    let webview = profile_dir.join("EBWebView");
    let default_dir = webview.join("Default");
    let network = default_dir.join("Network");
    // ⚠️ `EBWebView/Local State` 是环境级配置, 删了会让 WebView2 重新初始化, 不能动。
    let targets = [
        default_dir.join("Cookies"),
        default_dir.join("Cookies-journal"),
        default_dir.join("Local Storage"),
        default_dir.join("Session Storage"),
        network.join("Cookies"),
        network.join("Cookies-journal"),
    ];
    for target in targets {
        if !target.exists() {
            continue;
        }
        let outcome = if target.is_dir() {
            fs::remove_dir_all(&target)
        } else {
            fs::remove_file(&target)
        };
        if let Err(error) = outcome {
            // 删不掉不致命: 窗口会继续用旧会话, 但至少还能打开授权页。
            eprintln!("清理即梦登录会话失败（{}）：{error}", target.display());
        }
    }
}

/// 在应用内用独立 WebView 窗口打开即梦授权页。
///
/// 相比拉起系统浏览器, 这条路有三个好处:
/// 1. **会话可控**: Windows 上给窗口单独指定 WebView2 数据目录, 换号时直接删目录,
///    既不受系统浏览器里旧账号的影响, 也不会把用户的浏览器搞乱;
/// 2. **不切应用**: 授权页就在应用里, 不用找标签页, 关掉就是关掉;
/// 3. **零安装**: WebView2 是 Win10/11 自带的运行时, 不额外打包浏览器内核。
///
/// `reset_session=true` 用于「切换账号」: 连同窗口专属的会话目录一起删掉。
#[tauri::command]
pub async fn jimeng_cli_open_login_window(
    app: AppHandle,
    url: String,
    reset_session: Option<bool>,
    title: Option<String>,
) -> Result<JimengCliLoginWindowResult, String> {
    let url = url.trim().to_string();
    if !is_allowed_login_url(&url) {
        return Err("授权地址无效：只接受 http(s) 链接".to_string());
    }
    let parsed = url
        .parse::<tauri::Url>()
        .map_err(|error| format!("授权地址无法解析: {error}"))?;
    let reset_session = reset_session.unwrap_or(false);
    // 同一个窗口既用于「设备码授权」也用于「打开即梦网页做合规确认」, 标题跟着变。
    let title = title
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| "即梦账号登录".to_string());

    if let Some(existing) = app.get_webview_window(JIMENG_LOGIN_WINDOW_LABEL) {
        let _ = existing.close();
        // 等窗口真正销毁, 否则紧接着删会话目录会因文件占用失败。
        tokio::time::sleep(Duration::from_millis(150)).await;
    }

    #[cfg(target_os = "windows")]
    let profile_dir = app
        .path()
        .app_local_data_dir()
        .map_err(|error| format!("无法定位应用数据目录: {error}"))?
        .join("jimeng-login-profile");

    #[cfg(target_os = "windows")]
    if reset_session && profile_dir.exists() {
        clear_login_profile_session(&profile_dir);
    }

    // 抖音/微信等第三方登录都是 `window.open` 弹窗。WebView 默认把这类新窗口请求
    // 直接丢掉且**不报错**, 表现就是「点了按钮没反应」。
    //
    // 光 `Allow` 不够: 那样 WebView2 会把链接甩给系统默认浏览器, 登录态落在浏览器里,
    // 授权页这一侧仍然看不到。必须用 `window_features(features)` 继承 opener 的
    // WebView2 environment, 再用 `Create` 在应用内开窗 —— 这样弹窗和授权页共用同一份
    // 会话数据, 抖音登录完的 cookie 授权页立刻就能用上。
    let popup_app = app.clone();
    let mut builder = tauri::WebviewWindowBuilder::new(
        &app,
        JIMENG_LOGIN_WINDOW_LABEL,
        tauri::WebviewUrl::External(parsed),
    )
    .title(&title)
    .inner_size(460.0, 800.0)
    .min_inner_size(360.0, 560.0)
    .center()
    .on_new_window(move |url, features| {
        let label = format!(
            "{JIMENG_LOGIN_WINDOW_LABEL}-popup-{}",
            JIMENG_LOGIN_POPUP_SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
        );
        let has_requested_size = features.size().is_some();
        let mut builder = tauri::WebviewWindowBuilder::new(
            &popup_app,
            &label,
            tauri::WebviewUrl::External(url),
        )
        .window_features(features)
        .title("登录");
        if !has_requested_size {
            builder = builder.inner_size(520.0, 720.0);
        }
        // 🔴 这里**不要**按「导航回 jimeng 域名」自动关窗。
        // 抖音登录弹窗自己一打开就会先跳一次 jimeng(OAuth 中转), 之前靠导航判断
        // 会在登录画面还没出来时就把窗口关掉。关窗改由前端在轮询到登录成功后
        // 调 `jimeng_cli_close_login_window` —— 那时主窗口一关, 弹窗自然一起消失。
        match builder.build() {
            Ok(window) => tauri::webview::NewWindowResponse::Create { window },
            // 兜底: 建不出来就交给 WebView2 默认处理, 至少不会「点了没反应」。
            Err(error) => {
                eprintln!("即梦第三方登录弹窗创建失败: {error}");
                tauri::webview::NewWindowResponse::Allow
            }
        }
    });

    #[cfg(target_os = "windows")]
    {
        let _ = fs::create_dir_all(&profile_dir);
        builder = builder.data_directory(profile_dir);
    }

    let window = builder
        .build()
        .map_err(|error| format!("无法打开内置登录窗口: {error}"))?;
    let _ = window.set_focus();

    Ok(JimengCliLoginWindowResult {
        opened: true,
        label: Some(JIMENG_LOGIN_WINDOW_LABEL.to_string()),
        message: "已在内置窗口中打开授权页".to_string(),
    })
}

/// 登录完成 / 用户取消后关掉所有登录相关窗口。
///
/// 注意要按**前缀**匹配: 第三方登录弹窗的 label 是 `jimeng-login-popup-N`,
/// 只关主窗口会把抖音/微信登录窗留在屏幕上。
#[tauri::command]
pub async fn jimeng_cli_close_login_window(app: AppHandle) -> Result<(), String> {
    let mut first_error: Option<String> = None;
    for (label, window) in app.webview_windows() {
        if !label.starts_with(JIMENG_LOGIN_WINDOW_LABEL) {
            continue;
        }
        if let Err(error) = window.close() {
            if first_error.is_none() {
                first_error = Some(format!("关闭登录窗口失败: {error}"));
            }
        }
    }
    match first_error {
        Some(error) => Err(error),
        None => Ok(()),
    }
}

/// 打开即梦授权页。
/// - `private_mode=true`: 优先用系统的 Edge/Chrome 无痕窗口打开, 用来切换账号;
///   都不可用时返回 `opened=false`, 由前端回退到系统默认浏览器。
/// - `private_mode=false`: 直接返回 `opened=false`(前端用系统默认浏览器, 复用现有登录态最快)。
#[tauri::command]
pub async fn jimeng_cli_open_login_url(
    url: String,
    private_mode: Option<bool>,
) -> Result<JimengCliOpenAuthResult, String> {
    let url = url.trim().to_string();
    if !is_allowed_login_url(&url) {
        return Err("授权地址无效：只接受 http(s) 链接".to_string());
    }
    if !private_mode.unwrap_or(false) {
        return Ok(JimengCliOpenAuthResult {
            opened: false,
            private_mode: false,
            browser: None,
        });
    }
    for (name, path, flag) in browser_candidates() {
        if !path.is_file() {
            continue;
        }
        // 参数直接交给 CreateProcess / execve, 不经过 shell, URL 不会被当命令解析。
        let spawned = Command::new(&path)
            .arg(flag)
            .arg(&url)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn();
        match spawned {
            Ok(_) => {
                // 不 wait: 浏览器是常驻 GUI 进程, 等它会把这个命令挂死。
                return Ok(JimengCliOpenAuthResult {
                    opened: true,
                    private_mode: true,
                    browser: Some(name.to_string()),
                });
            }
            Err(error) => {
                eprintln!("即梦授权页无痕打开失败（{name} @ {}）：{error}", path.display());
            }
        }
    }
    Ok(JimengCliOpenAuthResult {
        opened: false,
        private_mode: false,
        browser: None,
    })
}

/// 从 CLI 输出中提取 http(s) 验证地址(优先取 verification_uri/verification_url 字段, 兜底找任意 http 链接)。
fn extract_url_field(output: &str) -> Option<String> {
    for name in [
        "verification_uri",
        "verification_url",
        "verificationUrl",
        "verificationUri",
        "auth_url",
        "authUrl",
        "login_url",
        "loginUrl",
    ] {
        if let Some(index) = output.find(name) {
            let remainder = output[index + name.len()..].trim_start_matches(
                |character: char| character == ' ' || character == ':' || character == '=' || character == '"' || character == '\'',
            );
            let value = remainder
                .chars()
                .take_while(|character| !character.is_whitespace() && !matches!(character, '"' | '\'' | ',' | ')'))
                .collect::<String>();
            if value.starts_with("http") {
                return Some(value);
            }
        }
    }
    // 兜底: 输出里任意 https?:// 开头直到空白
    for prefix in ["https://", "http://"] {
        if let Some(index) = output.find(prefix) {
            let value = output[index..]
                .chars()
                .take_while(|character| !character.is_whitespace() && !matches!(character, '"' | '\'' | ')' | ']' | ','))
                .collect::<String>();
            if !value.is_empty() {
                return Some(value);
            }
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(target_os = "windows")]
    #[test]
    fn canvas_run_failure_invokes_the_cli_once_without_replay() {
        // A real subprocess fixture, never a remote/paid generation.
        let root = std::env::temp_dir().join(format!("lentalk-run-fixture-{}", Uuid::new_v4()));
        fs::create_dir_all(&root).unwrap();
        // Launch a native executable directly: this fixture tests run count,
        // independently of the separate cmd.exe batch-file quoting path.
        let executable = PathBuf::from(std::env::var_os("SystemRoot").unwrap())
            .join("System32/WindowsPowerShell/v1.0/powershell.exe");
        let marker = root.join("calls.txt").to_string_lossy().replace('\'', "''");
        let script = format!(
            "Add-Content -LiteralPath '{marker}' -Value 'run'; [Console]::WriteLine('{{\"schemaVersion\":\"1\",\"ok\":false,\"error\":{{\"code\":\"service.503\",\"message\":\"The request could not be completed.\"}}}}'); exit 1"
        );
        let arguments = vec!["-NoProfile".into(), "-NonInteractive".into(), "-Command".into(), script];
        let error = submit_canvas_node_run(executable.to_str().unwrap(), &arguments, None).unwrap().unwrap();
        assert!(error.contains("service.503"), "{error}");
        assert_eq!(fs::read_to_string(root.join("calls.txt")).unwrap().lines().count(), 1);
        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn video_upscale_accepts_current_and_legacy_request_fields() {
        for fields in [
            serde_json::json!({"videoSource":"C:/clips/source.mp4","creditCeiling":120,"clientJobId":"upscale-1"}),
            serde_json::json!({"video_source":"C:/clips/source.mp4","credit_ceiling":120,"client_job_id":"upscale-1"}),
        ] {
            let mut value = serde_json::json!({"executable":"dreamina-canvas","resolution":"4K"});
            value.as_object_mut().unwrap().extend(fields.as_object().unwrap().clone());
            let request: UpscaleJimengCanvasVideoRequest = serde_json::from_value(value).unwrap();
            assert_eq!(request.video_source, "C:/clips/source.mp4");
            assert_eq!(request.credit_ceiling, Some(120));
            assert_eq!(request.client_job_id.as_deref(), Some("upscale-1"));
        }
        assert!(serde_json::from_value::<UpscaleJimengCanvasVideoRequest>(serde_json::json!({
            "executable":"dreamina-canvas","resolution":"4K"
        })).is_err());
    }

    /// `canvas create` 的实测返回体（2026-11-18 真机）——projectId 嵌在 `project` 里。
    #[test]
    fn parse_created_canvas_project_reads_nested_project() {
        let data: serde_json::Value = serde_json::from_str(
            r#"{"project":{"projectId":"3134deb2-9882-4ab4-b660-0d1a5584e2c5","name":"LenTalk-Diag-1118","createdAt":1794975441317,"updatedAt":1794975441317,"webUrl":"https://x"},"draftVersion":0,"current":false}"#,
        )
        .expect("json");
        let summary = parse_created_canvas_project(&data, "fallback").expect("parse");
        assert_eq!(summary.project_id, "3134deb2-9882-4ab4-b660-0d1a5584e2c5");
        assert_eq!(summary.name, "LenTalk-Diag-1118");
        assert_eq!(summary.created_at, Some(1794975441317));
    }

    /// 旧/未来格式：projectId 直接在顶层。不能因为层级变了就报「未返回 projectId」。
    #[test]
    fn parse_created_canvas_project_tolerates_flat_payload() {
        let data: serde_json::Value =
            serde_json::from_str(r#"{"projectId":"p-flat","name":""}"#).expect("json");
        let summary = parse_created_canvas_project(&data, "LenTalk-兜底").expect("parse");
        assert_eq!(summary.project_id, "p-flat");
        assert_eq!(summary.name, "LenTalk-兜底");
    }

    /// 真机：`canvas ls` 的输出能被解析成画布清单（不创建任何东西）。
    ///
    /// 跑法: `cargo test --lib live_canvas_project_list -- --ignored --nocapture`
    /// 需要本机已安装并登录 `dreamina-canvas`。
    #[test]
    #[ignore]
    fn live_canvas_project_list_parses_real_output() {
        let executable = std::env::var("JIMENG_CANVAS_CLI")
            .unwrap_or_else(|_| "dreamina-canvas".to_string());
        let projects = list_canvas_projects_blocking(&executable).expect("列出画布失败");
        assert!(!projects.is_empty(), "账号下应至少有一张画布");
        for item in &projects {
            println!("{} | {}", item.project_id, item.name);
        }
        assert!(projects.iter().all(|item| !item.project_id.is_empty()));
    }

    /// 传输层失败必须被认出来（用户 App 1.2.44 实际踩到 `cli.transport_failed`：
    /// 平台已经生成完成，只是轮询那一次连不上）。
    #[test]
    fn canvas_transport_reasons_are_recognized() {
        for reason in [
            "The service could not be reached. Check network and proxy access, then retry safely.（cli.transport_failed）",
            "CLI.DOWNLOAD_TRANSPORT_FAILED",
            "failed to connect: connection refused",
            "即梦 CLI 命令超过 30 秒未返回",
            "即梦画布 CLI 未返回 JSON: ",
        ] {
            assert!(
                is_canvas_transport_reason(reason),
                "应判为传输失败: {reason}"
            );
        }
    }

    /// 反向: 服务端明确拒绝/本地逻辑错误**不能**被当成传输失败, 否则会白等 6 轮退避,
    /// 还会把「参数错了」误导成「网络问题」。
    #[test]
    fn canvas_business_failures_are_not_transport() {
        for reason in [
            // 这个最容易误伤: 文案里也有「未返回」, 但它是建节点后的逻辑错误。
            "即梦画布 CLI 建节点后未返回 nodeId",
            "Access was denied for this operation.（service.10000 / oauth_scope_insufficient）",
            "内容审核未通过（errorCode 20110）",
            "即梦画布 CLI 返回的 JSON 无法解析",
            "",
        ] {
            assert!(
                !is_canvas_transport_reason(reason),
                "不该判为传输失败: {reason}"
            );
        }
    }

    /// 放弃等待时的提示必须能让用户把**已经付费生成好的**产物捞回来:
    /// 带 nodeId、带查状态与下载两条命令、并明确劝阻重新生成。
    #[test]
    fn orphan_node_message_tells_user_how_to_recover() {
        let text = canvas_orphan_node_message("proj-1", "node-9", "transport_failed");
        assert!(text.contains("node-9"));
        assert!(text.contains("--project-id=proj-1"));
        assert!(text.contains("node show"));
        assert!(text.contains("resource download"));
        assert!(text.contains("不要重新生成"));
        // 应用里没有「取回已生成产品」这个入口，文案不能把用户指向一个不存在的按钮。
        assert!(!text.contains("取回已生成产品"));
    }

    /// 已扣费成功后读节点视图超时，必须重试同一节点，而不是把结果判死。
    #[test]
    fn canvas_node_read_retries_transport_timeout_then_returns_data() {
        let mut calls = 0;
        let data = show_canvas_node_with_policy(
            || {
                calls += 1;
                if calls == 1 {
                    Err("即梦 CLI 命令超过 30 秒未返回\n失败阶段：查询生成节点".into())
                } else {
                    Ok(serde_json::json!({
                        "status": "success",
                        "resources": [{"resourceId": "res-1", "status": "success"}]
                    }))
                }
            },
            &[0],
            "proj-1",
            "node-1",
        )
        .expect("第二次应读成功");
        assert_eq!(calls, 2);
        assert_eq!(
            find_json_string_field(&data, "resourceId").as_deref(),
            Some("res-1")
        );
    }

    /// 重试耗尽仍联系不上时，给出原节点与只读取回命令，提醒不要重新生成。
    #[test]
    fn canvas_node_read_exhausted_returns_recovery_message() {
        let mut calls = 0;
        let error = show_canvas_node_with_policy(
            || {
                calls += 1;
                Err("即梦 CLI 命令超过 30 秒未返回\n失败阶段：查询生成节点".into())
            },
            &[0, 0],
            "proj-1",
            "node-1",
        )
        .unwrap_err();
        assert_eq!(calls, 3);
        assert!(error.contains("node-1"), "{error}");
        assert!(error.contains("不要重新生成"), "{error}");
        assert!(error.contains("resource download"), "{error}");
    }

    /// 服务端业务拒绝不是传输失败，不能空耗重试，也不能包装成“平台可能已生成”。
    #[test]
    fn canvas_node_read_business_error_is_not_retried() {
        let mut calls = 0;
        let error = show_canvas_node_with_policy(
            || {
                calls += 1;
                Err("内容审核未通过（errorCode 20110）".into())
            },
            &[0, 0],
            "proj-1",
            "node-1",
        )
        .unwrap_err();
        assert_eq!(calls, 1);
        assert_eq!(error, "内容审核未通过（errorCode 20110）");
    }

    /// 「提交前取消」的记账: 置位后检查点必须抛统一的取消文案, 且 guard 一结束
    /// 就摘表 —— 否则同一个 clientJobId 的旧标志会误杀下一次提交。
    #[test]
    fn local_cli_video_cancel_flags_reach_check_points() {
        let key = format!("cancel-test-{}", Uuid::new_v4());
        {
            let cancel = LocalCliCancelGuard::new(Some(&key));
            // 未取消时检查点必须放行。
            assert!(ensure_local_cli_not_canceled(cancel.flag()).is_ok());
            // 外部(前端命令)置位后, 检查点抛的必须是那句统一文案。
            assert!(cancel_local_cli_video(key.clone()));
            let error = ensure_local_cli_not_canceled(cancel.flag())
                .expect_err("取消后检查点必须中止");
            assert_eq!(error, LOCAL_CLI_CANCELED_MESSAGE);
        }
        // guard drop 之后表里不该还留着这条键: 任务已结束, 再取消没有意义。
        assert!(!cancel_local_cli_video(key));
    }

    #[test]
    fn local_cli_video_cancel_ignores_unknown_and_empty_keys() {
        assert!(!cancel_local_cli_video("".to_string()));
        assert!(!cancel_local_cli_video("   ".to_string()));
        assert!(!cancel_local_cli_video(format!("never-registered-{}", Uuid::new_v4())));
    }

    #[test]
    fn local_cli_video_cancel_without_key_is_noop() {
        // 非画布调用(没传 clientJobId)时全部是空操作, 检查点永远放行。
        let cancel = LocalCliCancelGuard::new(None);
        assert!(ensure_local_cli_not_canceled(cancel.flag()).is_ok());
        assert!(cancel.key.is_none());
    }

    #[test]
    fn login_url_scheme_whitelist_rejects_non_http() {
        assert!(is_allowed_login_url("https://jimeng.jianying.com/ai-tool/cli-auth?x=1"));
        assert!(is_allowed_login_url("http://127.0.0.1:1420/cb"));
        // 大小写/前后空白不该被当成非法链接
        assert!(is_allowed_login_url("  HTTPS://example.com/x  "));
        assert!(!is_allowed_login_url("file:///C:/Windows/System32/calc.exe"));
        assert!(!is_allowed_login_url("javascript:alert(1)"));
        assert!(!is_allowed_login_url("ms-settings:privacy"));
        assert!(!is_allowed_login_url(""));
    }

    #[test]
    fn browser_candidates_carry_private_flags() {
        let candidates = browser_candidates();
        #[cfg(target_os = "windows")]
        {
            assert!(candidates
                .iter()
                .any(|(name, _, flag)| *name == "Edge" && *flag == "--inprivate"));
            assert!(candidates
                .iter()
                .any(|(name, _, flag)| *name == "Chrome" && *flag == "--incognito"));
        }
        // 每条候选都必须带无痕开关, 否则切号会复用浏览器里已有的旧账号。
        assert!(candidates.iter().all(|(_, _, flag)| !flag.is_empty()));
    }

    #[test]
    fn login_start_result_serializes_camel_case() {
        let result = JimengCliLoginStartResult {
            need_auth: true,
            verification_uri: Some("https://example.com/auth".to_string()),
            user_code: Some("ABC-123".to_string()),
            device_code: Some("def456".to_string()),
            message: "ok".to_string(),
        };
        let value = serde_json::to_value(&result).expect("result serializes");
        let object = value.as_object().expect("result is an object");
        assert!(object.contains_key("needAuth"));
        assert!(object.contains_key("verificationUri"));
        assert!(object.contains_key("userCode"));
        assert!(object.contains_key("deviceCode"));
        assert!(object.contains_key("message"));
        assert!(!object.contains_key("need_auth"));
    }

    #[test]
    fn parses_current_headless_login_output() {
        let output = "✓ 请使用浏览器完成 OAuth Device Flow 登录。 verification_uri: https://jimeng.jianying.com/ai-tool/cli-auth?verification_uri=https%3A%2F%2Fjimeng.jianying.com%2Fpassport%2Fopen%2Fscan_user_code%2F%3Fuser_code%3De1c08104fb4102e12ffb67d73c8efa0e user_code: e1c08104fb4102e12ffb67d73c8efa0e device_code: fa27cecdb576a27dc37cad8c812928a0 poll_interval: 1s expires_at: 2026-08-24T09:38:56+08:00";
        assert_eq!(
            extract_url_field(output).as_deref(),
            Some("https://jimeng.jianying.com/ai-tool/cli-auth?verification_uri=https%3A%2F%2Fjimeng.jianying.com%2Fpassport%2Fopen%2Fscan_user_code%2F%3Fuser_code%3De1c08104fb4102e12ffb67d73c8efa0e")
        );
        assert_eq!(extract_field(output, &["user_code"]).as_deref(), Some("e1c08104fb4102e12ffb67d73c8efa0e"));
        assert_eq!(extract_field(output, &["device_code"]).as_deref(), Some("fa27cecdb576a27dc37cad8c812928a0"));
    }

    #[test]
    fn extracts_verification_url_and_codes() {
        let output = r#"
verification_uri: https://jimeng.jianying.com/oauth/device/activate
user_code: ABCD-EFGH
device_code: 8f3a2b9c1d4e5f6a7b8c9d0e
"#;
        assert_eq!(
            extract_url_field(output).as_deref(),
            Some("https://jimeng.jianying.com/oauth/device/activate")
        );
        assert_eq!(extract_field(output, &["user_code"]).as_deref(), Some("ABCD-EFGH"));
        assert_eq!(
            extract_field(output, &["device_code"]).as_deref(),
            Some("8f3a2b9c1d4e5f6a7b8c9d0e")
        );
    }

    #[test]
    fn extracts_url_from_json_output() {
        let output = r#"{"verification_uri":"https://jimeng.jianying.com/activate","user_code":"1234-5678","device_code":"abc123"}"#;
        assert_eq!(
            extract_url_field(output).as_deref(),
            Some("https://jimeng.jianying.com/activate")
        );
        assert_eq!(extract_field(output, &["user_code"]).as_deref(), Some("1234-5678"));
        assert_eq!(extract_field(output, &["device_code"]).as_deref(), Some("abc123"));
    }

    #[test]
    fn falls_back_to_any_http_url() {
        let output = "请打开 https://jimeng.jianying.com/oauth/device 完成授权";
        assert_eq!(
            extract_url_field(output).as_deref(),
            Some("https://jimeng.jianying.com/oauth/device")
        );
    }

    #[test]
    fn returns_none_without_url() {
        assert_eq!(extract_url_field("已复用当前本地 OAuth 登录态。"), None);
    }

    #[test]
    fn resolves_absolute_path_when_file_exists() {
        let current = std::env::current_exe().expect("current exe");
        let path = current.to_string_lossy().into_owned();
        assert_eq!(resolve_executable(&path).expect("absolute path"), path);
    }

    #[test]
    fn rejects_missing_absolute_path() {
        let error = resolve_executable("/nonexistent/dreamina").expect_err("should fail");
        assert!(error.contains("路径不存在"), "unexpected error: {error}");
    }

    #[test]
    fn resolves_command_via_common_locations() {
        // 本机已装 ~/.local/bin/dreamina 时应能解析成功(不依赖 GUI 的 PATH)
        if let Ok(resolved) = resolve_executable("dreamina") {
            assert!(std::path::Path::new(&resolved).is_file(), "resolved file exists");
        }
    }

    #[test]
    fn common_locations_include_home_dirs() {
        let locations = common_locations("dreamina").into_iter().map(|p| p.replace('\\', "/")).collect::<Vec<_>>();
        assert!(locations.iter().any(|p| p.ends_with(".local/bin/dreamina") || p.ends_with(".local/bin/dreamina.exe")));
        assert!(locations.iter().any(|p| p.ends_with(".cargo/bin/dreamina") || p.ends_with(".cargo/bin/dreamina.exe")));
    }

    /// 诊断用：把本机对 `dreamina-canvas` 的解析过程打出来。
    ///
    /// 跑法: `cargo test --lib diag_resolve_dreamina_canvas -- --ignored --nocapture`
    #[test]
    #[ignore]
    fn diag_resolve_dreamina_canvas() {
        println!("USERPROFILE={:?}", std::env::var_os("USERPROFILE"));
        println!("HOME={:?}", std::env::var_os("HOME"));
        println!("home resolved={:?}", current_user_home());
        println!("in PATH={:?}", find_in_path("dreamina-canvas"));
        for candidate in common_locations("dreamina-canvas") {
            let exists = Path::new(&candidate).is_file();
            if exists || candidate.contains("bin") {
                println!("  [{}] {}", if exists { "HIT" } else { "-" }, candidate);
            }
        }
        println!("resolve={:?}", resolve_executable("dreamina-canvas"));
    }

    #[test]
    fn official_download_base_matches_install_script() {
        assert!(JIMENG_CLI_DOWNLOAD_BASE.ends_with("/dreamina_cli_beta"));
        assert!(JIMENG_CLI_VERSION_URL.ends_with("/version.json"));
        assert!(!JIMENG_CLI_VERSION_URL.contains("dreamina_cli_beta"));
    }

    // --- 平台自动识别（Windows / macOS / Linux 与官方安装脚本同源） ---

    fn unique_temp_dir(label: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("lentalk-jimeng-test-{label}-{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).expect("create temp dir");
        dir
    }

    #[test]
    fn platform_download_files_match_official_script() {
        // 必须与官方脚本 detect_platform() 中的 DOWNLOAD_FILE 逐字一致
        assert_eq!(
            JimengCliPlatform::WindowsAmd64.download_file(),
            "dreamina_cli_windows_amd64.exe"
        );
        assert_eq!(
            JimengCliPlatform::DarwinAmd64.download_file(),
            "dreamina_cli_darwin_amd64"
        );
        assert_eq!(
            JimengCliPlatform::DarwinArm64.download_file(),
            "dreamina_cli_darwin_arm64"
        );
        assert_eq!(
            JimengCliPlatform::LinuxAmd64.download_file(),
            "dreamina_cli_linux_amd64"
        );
        assert_eq!(
            JimengCliPlatform::LinuxArm64.download_file(),
            "dreamina_cli_linux_arm64"
        );
    }

    #[test]
    fn only_windows_binary_carries_exe_suffix() {
        assert!(JimengCliPlatform::WindowsAmd64.is_windows());
        assert_eq!(JimengCliPlatform::WindowsAmd64.binary_name(), "dreamina.exe");
        assert_eq!(JimengCliPlatform::WindowsAmd64.binary_suffix(), ".exe");
        for platform in [
            JimengCliPlatform::DarwinAmd64,
            JimengCliPlatform::DarwinArm64,
            JimengCliPlatform::LinuxAmd64,
            JimengCliPlatform::LinuxArm64,
        ] {
            assert!(!platform.is_windows(), "{} 不该带 .exe", platform.label());
            assert_eq!(platform.binary_name(), "dreamina");
            assert_eq!(platform.binary_suffix(), "");
        }
    }

    #[test]
    fn install_bin_dir_matches_official_layout() {
        let home = Path::new("/home/tester");
        assert_eq!(
            install_bin_dir(home, JimengCliPlatform::WindowsAmd64),
            home.join("bin")
        );
        for platform in [
            JimengCliPlatform::DarwinAmd64,
            JimengCliPlatform::DarwinArm64,
            JimengCliPlatform::LinuxAmd64,
            JimengCliPlatform::LinuxArm64,
        ] {
            assert_eq!(
                install_bin_dir(home, platform),
                home.join(".local").join("bin")
            );
        }
    }

    #[test]
    fn detected_platform_matches_the_host_os() {
        let platform = JimengCliPlatform::detect().expect("本机应为受支持的平台");
        let expected_prefix = if cfg!(target_os = "windows") {
            "dreamina_cli_windows_"
        } else if cfg!(target_os = "macos") {
            "dreamina_cli_darwin_"
        } else {
            "dreamina_cli_linux_"
        };
        assert!(
            platform.download_file().starts_with(expected_prefix),
            "{} 应下载 {expected_prefix}* 产物，实际为 {}",
            platform.label(),
            platform.download_file()
        );
        assert_eq!(platform.is_windows(), cfg!(target_os = "windows"));
    }

    #[test]
    fn install_bin_dir_is_discoverable_after_install() {
        // 装完必须能被 detect_executable 的候选目录扫到，否则复检必然失败。
        // common_locations 本身是平台相关的（只在 Windows 收 ~/bin），故只校验本机平台。
        let home = current_user_home().unwrap_or_else(|| PathBuf::from("/home/tester"));
        let candidates = common_locations("dreamina")
            .into_iter()
            .map(|path| path.replace('\\', "/"))
            .collect::<Vec<_>>();
        let platform = JimengCliPlatform::detect().expect("本机应为受支持的平台");
        let dir = install_bin_dir(&home, platform)
            .to_string_lossy()
            .replace('\\', "/");
        assert!(
            candidates
                .iter()
                .any(|candidate| candidate.starts_with(&dir)),
            "{} 的安装目录 {dir} 不在探测候选里",
            platform.label()
        );
    }

    // --- Unix PATH 写入（启动文件选择 + 幂等追加） ---

    #[test]
    fn zsh_rc_honours_zdotdir() {
        let home = Path::new("/Users/tester");
        assert_eq!(
            pick_unix_rc_file(Some("/bin/zsh"), home, None),
            home.join(".zshrc")
        );
        assert_eq!(
            pick_unix_rc_file(Some("/usr/local/bin/zsh"), home, None),
            home.join(".zshrc")
        );
        assert_eq!(
            pick_unix_rc_file(Some("/bin/zsh"), home, Some("/Users/tester/.config/zsh")),
            Path::new("/Users/tester/.config/zsh").join(".zshrc")
        );
        // 空串 ZDOTDIR 视为未设置
        assert_eq!(
            pick_unix_rc_file(Some("/bin/zsh"), home, Some("")),
            home.join(".zshrc")
        );
    }

    #[test]
    fn bash_rc_pick_matches_official_rule() {
        let home = unique_temp_dir("bash-home");
        // 没有 .bash_profile → .bashrc
        assert_eq!(
            pick_unix_rc_file(Some("/bin/bash"), &home, None),
            home.join(".bashrc")
        );
        fs::write(home.join(".bash_profile"), "").expect("seed bash_profile");
        assert_eq!(
            pick_unix_rc_file(Some("/bin/bash"), &home, None),
            home.join(".bash_profile")
        );
        fs::write(home.join(".bashrc"), "").expect("seed bashrc");
        assert_eq!(
            pick_unix_rc_file(Some("/bin/bash"), &home, None),
            home.join(".bashrc")
        );
        let _ = fs::remove_dir_all(&home);
    }

    #[test]
    fn unknown_shell_prefers_existing_zshrc_over_profile() {
        let home = unique_temp_dir("unknown-shell-home");
        // 没有 ~/.zshrc 时退到 ~/.profile
        assert_eq!(pick_unix_rc_file(None, &home, None), home.join(".profile"));
        assert_eq!(
            pick_unix_rc_file(Some("/bin/fish"), &home, None),
            home.join(".profile")
        );
        // macOS 默认 zsh：~/.zshrc 存在时必须落它，否则 zsh 不读 .profile
        fs::write(home.join(".zshrc"), "").expect("seed zshrc");
        assert_eq!(pick_unix_rc_file(None, &home, None), home.join(".zshrc"));
        let _ = fs::remove_dir_all(&home);
    }

    #[test]
    fn appends_path_line_only_once() {
        let dir = unique_temp_dir("rc-append");
        let rc = dir.join(".zshrc");
        let line = "export PATH=\"/Users/tester/.local/bin:$PATH\"";

        assert!(append_line_if_missing(&rc, line).expect("first append"));
        assert!(!append_line_if_missing(&rc, line).expect("second append is a no-op"));
        let contents = fs::read_to_string(&rc).expect("read rc");
        assert_eq!(contents.matches(line).count(), 1);
        assert_eq!(contents, format!("{line}\n"));

        // 已有内容且末尾没有换行时也不能把两行粘连
        let other = dir.join(".bashrc");
        fs::write(&other, "# keep me").expect("seed file");
        assert!(append_line_if_missing(&other, line).expect("append to existing"));
        assert_eq!(
            fs::read_to_string(&other).expect("read bashrc"),
            format!("# keep me\n{line}\n")
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn output_summary_truncates_chinese_without_panicking() {
        let output = format!("{}车后续输出", "a".repeat(498));
        let summary = output_summary(&output);

        assert_eq!(summary, format!("{}…", "a".repeat(498)));
    }

    #[test]
    fn output_summary_prioritizes_cli_failure_reason_over_prompt() {
        let output = serde_json::json!({
            "submit_id": "example-task",
            "prompt": "a very long prompt",
            "gen_status": "fail",
            "fail_reason": "image_resource_id_list length is 10, should be <= 9"
        })
        .to_string();

        let summary = output_summary(&output);

        assert!(summary.contains("gen_status=\"fail\""));
        assert!(summary.contains("image_resource_id_list length is 10"));
        assert!(!summary.contains("very long prompt"));
    }

    #[test]
    fn extract_json_object_skips_surrounding_log_lines() {
        // `dreamina user_credit` 的输出是纯 JSON, 但这层容错让 CLI 加日志后也不会坏掉。
        let output = "refreshing token...\n{\n  \"total_credit\": 12608\n}\ndone";
        assert_eq!(
            extract_json_object(output),
            Some("{\n  \"total_credit\": 12608\n}")
        );
    }

    #[test]
    fn extract_json_object_returns_none_without_json() {
        assert_eq!(extract_json_object("尚未登录, 请先执行 dreamina login"), None);
        assert_eq!(extract_json_object(""), None);
    }

    #[test]
    fn upload_deadline_exceeded_retries_only_without_a_server_task() {
        // 真实报文: 上传参考图的 apply 阶段超时。
        let reason = r#"gen_status="fail", fail_reason="upload resource \"C:\\Users\\A\\AppData\\Local\\Temp\\lentalk-jimeng-cli-6ce178c8-5000-4729-a0dc-ddb99119e4b2\\image-1.png\": upload image: apply phase, ApplyImageUpload: do request, Get \"http://imagex.bytedanceapi.com/?Action=ApplyImageUpload&NeedFallback=true&UploadNum=1\": context deadline exceeded""#;

        assert!(is_presubmit_failure(reason));
        assert!(is_transient_submit_failure(reason));
        // 服务端确认没有这次的任务 ⇒ 可以重试。
        assert!(decide_submit_retry(&ServerTaskProbe::Absent, reason));
        // 情况不明, 但报错证明卡在 submit 之前的上传阶段 ⇒ 仍然安全。
        assert!(decide_submit_retry(&ServerTaskProbe::Unknown, reason));
        // 记录里已产生计费 ⇒ 已扣过钱, 绝不重试。
        assert!(!decide_submit_retry(
            &ServerTaskProbe::Exists { submit_id: "t".into(), failed: false, charged: true },
            reason
        ));
        // 记录里没有计费信息(上传阶段失败留下的空壳) + 报错证明卡在上传阶段
        // ⇒ 免费可重试。
        assert!(decide_submit_retry(
            &ServerTaskProbe::Exists { submit_id: "t".into(), failed: true, charged: false },
            reason
        ));
    }

    /// 用户实报（2026-12-01，`seedance2.0_vip`）：`pre-TNS check did not pass`。
    ///
    /// 这是生成前的合规检查，必须给出「改内容、不是改网络」的结论；而且要能被判成
    /// 不可重试 —— 原样重试只会再被拦一次。
    #[test]
    fn pre_tns_failure_explains_content_check_and_never_retries() {
        let reason = r#"gen_status="fail", fail_reason="generation failed: pre-TNS check did not pass", submit_id="7cfd78dc""#;

        assert!(!is_transient_submit_failure(reason));
        assert!(!is_presubmit_failure(reason));
        assert!(!decide_submit_retry(&ServerTaskProbe::Absent, reason));

        let hint = humanize_jimeng_failure(reason).expect("应翻成人话");
        assert!(hint.contains("pre-TNS"), "{hint}");
        assert!(hint.contains("合规"), "{hint}");
        assert!(hint.contains("症状") || hint.contains("疗效"), "{hint}");
    }

    #[test]
    fn content_moderation_is_not_retryable() {
        let reason = "gen_status=\"fail\", fail_reason=\"炳火 API 请求失败: HTTP 500 fail_to_fetch_task 参考素材或提示词触发了上游内容审核\"";

        assert!(!is_transient_submit_failure(reason));
        assert!(!is_presubmit_failure(reason));
        assert!(!decide_submit_retry(&ServerTaskProbe::Absent, reason));
        assert!(!decide_submit_retry(&ServerTaskProbe::Unknown, reason));
        assert!(humanize_jimeng_failure(reason).is_some_and(|hint| hint.contains("内容审核")));
    }

    #[test]
    fn unknown_phase_failure_without_network_signal_never_retries() {
        // 提交超时(我们自己的 5 分钟)既不能证明任务没建好, 也不是网络抖动特征 ——
        // 重试还要再等 5 分钟, 且可能是重复下单, 所以一律不重试。
        let reason = "即梦 CLI 命令超过 300 秒未返回, 已终止";

        assert!(!is_presubmit_failure(reason));
        assert!(!is_transient_submit_failure(reason));
        assert!(!decide_submit_retry(&ServerTaskProbe::Unknown, reason));
        assert!(!decide_submit_retry(&ServerTaskProbe::Absent, reason));
    }

    #[test]
    fn parse_task_list_reads_newest_entry() {
        // 真实 `list_task --limit=1` 输出(节选, 字段保持原样)。
        let output = r#"[
  {
    "submit_id": "5b99bb21-70dc-4bb9-becc-0e314a4c33d2",
    "prompt": "SCENE CONTEXT 藏医诊所，8秒真人实景质感短片。",
    "gen_task_type": "multimodal2video",
    "gen_status": "fail",
    "fail_reason": "api error: ret=1006, message=CreditPreDeductNotEnough, logid=20260923163929192168003026079BF8C"
  }
]"#;

        let ParsedTaskList::Parsed(Some(entry)) = parse_task_list(output) else {
            panic!("应能解析出任务");
        };
        assert_eq!(entry.submit_id, "5b99bb21-70dc-4bb9-becc-0e314a4c33d2");
        assert!(entry.failed);
        assert!(entry.prompt.starts_with("SCENE CONTEXT"));
        // 该记录没有 commerce_info ⇒ 没扣钱(实测 CreditPreDeductNotEnough 正是这种)。
        assert!(!entry.charged);
    }

    #[test]
    fn parse_task_list_reads_billing_from_commerce_info() {
        // 真实 `list_task` 输出: 生成阶段的失败**已经扣了费**, 记录里带 credit_count。
        let charged = r#"[{"submit_id":"s1","gen_status":"fail","prompt":"p",
          "commerce_info":{"credit_count":132,"triplets":[{"resource_type":"aigc"}]}}]"#;
        let ParsedTaskList::Parsed(Some(entry)) = parse_task_list(charged) else {
            panic!("应能解析出任务");
        };
        assert!(entry.charged, "有 credit_count 就必须判定为已计费");

        // 上传阶段失败与积分预扣不足: 计费字段缺失 / 为空 ⇒ 没扣钱。
        let empty_object = r#"[{"submit_id":"s2","gen_status":"fail","commerce_info":{}}]"#;
        let ParsedTaskList::Parsed(Some(entry)) = parse_task_list(empty_object) else {
            panic!("应能解析出任务");
        };
        assert!(!entry.charged);

        let null_billing = r#"[{"submit_id":"s3","gen_status":"fail","commerce_info":null}]"#;
        let ParsedTaskList::Parsed(Some(entry)) = parse_task_list(null_billing) else {
            panic!("应能解析出任务");
        };
        assert!(!entry.charged);
    }

    #[test]
    fn unattributable_failure_record_never_retries() {
        // 关键安全线: 「有失败记录但没计费信息」**不等于**可以重试 ——
        // 还必须让这次的报错本身也能证明卡在 submit 之前, 否则一律不重试。
        // CreditPreDeductNotEnough(积分预扣不足)正是这种: 无计费信息, 但重试只会再被拒。
        let credit = "api error: ret=1006, message=CreditPreDeductNotEnough, logid=2026";
        assert!(!is_presubmit_failure(credit));
        assert!(!decide_submit_retry(
            &ServerTaskProbe::Exists { submit_id: "t".into(), failed: true, charged: false },
            credit
        ));
        // 生成阶段失败(已扣费)就更不必说。
        assert!(!decide_submit_retry(
            &ServerTaskProbe::Exists { submit_id: "t".into(), failed: true, charged: true },
            "generation failed: final generation failed"
        ));
    }

    #[test]
    fn parse_task_list_treats_empty_list_as_no_task() {
        // 关键实证: 用户报错里那个 submit_id 拿去精确查询返回 `[]` —— 它不是服务端任务。
        assert_eq!(
            parse_task_list("[]"),
            ParsedTaskList::Parsed(None)
        );
        // CLI 报错文案(而非 JSON)必须被识别为「查不动」, 不能当成「没有任务」。
        assert_eq!(
            parse_task_list("尚未登录, 请先执行 dreamina login"),
            ParsedTaskList::Unparsable
        );
    }

    #[test]
    fn diff_detects_new_task_of_the_same_submission() {
        let prompt = "SCENE CONTEXT 苗医馆内，一名苗族男子坐在桌后，对镜头口播，全程中景，十秒真人实景。";
        let before = TaskListSnapshot::Read(Some(TaskEntry {
            submit_id: "old-task".into(),
            failed: false,
            charged: true,
            prompt: "上一单的提示词".into(),
        }));
        let after = TaskListSnapshot::Read(Some(TaskEntry {
            submit_id: "new-task".into(),
            failed: false,
            charged: true,
            prompt: prompt.into(),
        }));

        assert_eq!(
            diff_task_snapshots(&before, &after, prompt),
            ServerTaskProbe::Exists { submit_id: "new-task".into(), failed: false, charged: true }
        );
        // 最新任务没变 ⇒ 没有新任务。
        assert_eq!(
            diff_task_snapshots(&before, &before, prompt),
            ServerTaskProbe::Absent
        );
        // 快照读不到 ⇒ 不冒险。
        assert_eq!(
            diff_task_snapshots(&TaskListSnapshot::Unavailable, &after, prompt),
            ServerTaskProbe::Unknown
        );
    }

    #[test]
    fn foreign_task_is_not_treated_as_ours() {
        // 画布上别的节点并发提交时, 最新任务会变, 但提示词对不上 —— 不能认领。
        let prompt = "SCENE CONTEXT 苗医馆内，一名苗族男子坐在桌后，对镜头口播，全程中景，十秒真人实景。";
        let before = TaskListSnapshot::Read(Some(TaskEntry {
            submit_id: "old-task".into(),
            failed: false,
            charged: true,
            prompt: "上一单的提示词".into(),
        }));
        let after = TaskListSnapshot::Read(Some(TaskEntry {
            submit_id: "other-node-task".into(),
            failed: false,
            charged: true,
            prompt: "另一个节点的完全不同的提示词内容，用于验证不会被误认领成我们这一单。".into(),
        }));

        assert_eq!(
            diff_task_snapshots(&before, &after, prompt),
            ServerTaskProbe::Unknown
        );
    }

    #[test]
    fn humanize_covers_credit_and_compliance_failures() {
        // 真实报文: 积分不足导致预扣失败。
        assert!(humanize_jimeng_failure(
            "gen_status=\"fail\", fail_reason=\"api error: ret=1006, message=CreditPreDeductNotEnough, logid=2026\""
        )
        .is_some_and(|hint| hint.contains("积分不足")));
        assert!(humanize_jimeng_failure("api error: AigcComplianceConfirmationRequired")
            .is_some_and(|hint| hint.contains("合规确认")));
    }

    #[test]
    fn compliance_blocker_is_detected_case_insensitively() {
        assert!(is_compliance_blocker(
            "api error: ret=4010, message=AigcComplianceConfirmationRequired"
        ));
        assert!(is_compliance_blocker("aigccomplianceconfirmationrequired"));
        // 别的失败不能被当成「必须去网页确认」, 否则提示会误导。
        assert!(!is_compliance_blocker("context deadline exceeded"));
        assert!(!is_compliance_blocker("CreditPreDeductNotEnough"));
    }

    #[test]
    fn prompt_is_read_from_submit_arguments() {
        let arguments = vec![
            "multimodal2video".to_string(),
            "--prompt=一段测试用的提示词".to_string(),
            "--duration=5".to_string(),
        ];
        assert_eq!(prompt_from_arguments(&arguments), "一段测试用的提示词");
        assert_eq!(prompt_from_arguments(&["text2image".to_string()]), "");
    }

    #[test]
    fn log_hint_points_to_cli_log_directory() {
        // 官方排障指引要求让用户能对照 CLI 自己的日志, 所以失败信息里必须带出该目录。
        let hint = cli_log_hint();
        assert!(hint.contains(".dreamina_cli"), "实际: {hint}");
        assert!(hint.contains("logs"), "实际: {hint}");
    }

    #[test]
    fn condenses_upload_temp_path() {
        // 真实报文里路径是 JSON 转义过的: 文件名后面紧跟着 `\"`, 那个反斜杠不是路径分隔符。
        let reason = r#"fail_reason="upload resource \"C:\\Users\\A\\AppData\\Local\\Temp\\lentalk-jimeng-cli-6ce\\image-1.png\": upload image""#;

        let condensed = condense_upload_paths(reason);

        assert!(condensed.contains("参考图 image-1.png"));
        assert!(!condensed.contains("lentalk-jimeng-cli-"));
        assert!(!condensed.contains("AppData"));
        // 未转义(路径直接写在引号里)的写法同样要折叠对。
        assert_eq!(
            condense_upload_paths(
                r#"upload resource "C:\Users\A\Temp\lentalk-jimeng-cli-9\image-3.png": upload image"#
            ),
            r#"upload resource "参考图 image-3.png": upload image"#
        );
    }

    #[test]
    fn humanize_covers_upload_and_login_failures() {
        assert!(humanize_jimeng_failure("ApplyImageUpload: do request: context deadline exceeded")
            .is_some_and(|hint| hint.contains("参考图上传")));
        assert!(humanize_jimeng_failure("status_code=401, unauthorized, not login")
            .is_some_and(|hint| hint.contains("重新登录")));
        // 已知的参数校验错误不该套上「网络有问题」的说明。
        assert!(humanize_jimeng_failure("image_resource_id_list length is 10, should be <= 9").is_none());
        assert!(!is_transient_submit_failure("image_resource_id_list length is 10, should be <= 9"));
    }

    #[test]
    fn humanize_explains_dns_failure_without_blaming_the_proxy() {
        // 真实报文(2026-09-23 18:13, 上传分片阶段 DNS 查不到主机)。
        let reason = "upload resource \"参考图 image-1.png\": upload image: upload phase, no file upload";
        assert!(is_presubmit_failure(reason));
        assert!(
            humanize_jimeng_failure("dial tcp: lookup tos-d-lq.bytedancevod.com: no such host")
                .is_some_and(|hint| hint.contains("域名解析失败"))
        );
        // 那条曾经写错方向的建议(「把代理切到全局 / TUN 模式」)不该再出现在说明里;
        // 上传阶段失败要明确告诉用户「不产生费用、可以直接重试」。
        let upload_hint =
            humanize_jimeng_failure("apply phase, ApplyImageUpload failed").expect("上传类失败应有人话说明");
        assert!(!upload_hint.contains("TUN"), "实际: {upload_hint}");
        assert!(upload_hint.contains("参考图上传"));
        assert!(upload_hint.contains("不会产生任何费用"));
    }

    /// 用户实报(2026-10-14, app 1.2.29): 4K 图片生成在**查询结果**这一步被一次网络抖动
    /// 直接终止 —— 任务已经扣过费, 结果却没能取回来。
    const REPORTED_POLL_TIMEOUT: &str = r#"即梦 CLI 命令执行失败: do request: Post "https://jimeng.jianying.com/mweb/v1/get_history_by_ids?agent_detect=human&aid=513695&cli_version=673dd28-dirty&from=dreamina_cli": context deadline exceeded (Client.Timeout exceeded while awaiting headers)"#;

    #[test]
    fn retries_transient_poll_failures_until_the_budget_runs_out() {
        assert!(should_retry_poll_failure(REPORTED_POLL_TIMEOUT, 0));
        assert!(should_retry_poll_failure(
            REPORTED_POLL_TIMEOUT,
            JIMENG_POLL_MAX_CONSECUTIVE_FAILURES - 1
        ));
        // 连续失败到上限就放弃, 不能无限等下去。
        assert!(!should_retry_poll_failure(
            REPORTED_POLL_TIMEOUT,
            JIMENG_POLL_MAX_CONSECUTIVE_FAILURES
        ));
        // 非网络类失败(登录失效 / 参数错)重试没有意义。
        assert!(!should_retry_poll_failure("status_code=401, unauthorized, not login", 0));
        assert!(!should_retry_poll_failure(
            "image_resource_id_list length is 10, should be <= 9",
            0
        ));
    }

    #[test]
    fn poll_failure_keeps_submit_id_so_the_result_can_be_recovered() {
        let message = describe_poll_failure("submit-abc-123", REPORTED_POLL_TIMEOUT);
        // 必须说清「这不是生成失败」, 否则用户会以为积分白花而重新生成(那才是重复扣费)。
        assert!(message.contains("不等于生成失败"), "实际: {message}");
        assert!(message.contains("submit-abc-123"));
        assert!(message.contains("dreamina query_result --submit_id=submit-abc-123"));
        // 原始报文里的临时目录 / 长 URL 不该原样糊在用户面前。
        assert!(message.contains("超时") || message.contains("网络"));
    }

    #[test]
    fn humanize_covers_poll_timeout_without_shadowing_upload_hint() {
        let hint = humanize_jimeng_failure(REPORTED_POLL_TIMEOUT).expect("轮询超时应有人话说明");
        assert!(hint.contains("网络超时"), "实际: {hint}");
        // 上传阶段的超时仍要命中更具体的上传分支(它带「不产生费用、可直接重试」的说明)。
        let upload =
            humanize_jimeng_failure("ApplyImageUpload: do request: context deadline exceeded").expect("上传超时");
        assert!(upload.contains("参考图上传"), "实际: {upload}");
        // 明确的参数错误不该被套上网络说明。
        assert!(humanize_jimeng_failure("unknown flag: --foo").is_none());
    }

    #[test]
    fn proxy_state_diagnostic_never_panics_and_reads_real_env() {
        let line = describe_cli_proxy_state();
        assert!(line.starts_with("诊断:"), "实际: {line}");
        assert!(
            line.contains("未检测到代理环境变量") || line.contains("检测到代理环境变量"),
            "实际: {line}"
        );
    }

    #[test]
    fn extracts_upload_failure_from_real_cli_log() {
        // 真实 `dreamina.log` 片段(2026-09-23 18:13): 失败域名只在这里出现 ——
        //   第 2 张图成功走 tos-d-lf, 第 1 张图挂在 tos-d-lq 的 DNS 上。
        let tail: Vec<String> = [
            "Info 2026-09-23 18:12:57 upload completed resource_type=image path=...image-2.png uri=tos-cn-i-tb4s082cfz/9b6aea47",
            "Error 2026-09-23 18:13:15 Fail to upload image, file_0 upload by HOST, isDirectUpload:false, err:doamin tos-d-lq.bytedancevod.com, contentType , All attempts fail:",
            "#1: http do, Post \"https://tos-d-lq.bytedancevod.com/upload/v1/tos-cn-i-tb4s082cfz/3046a174\": dial tcp: lookup tos-d-lq.bytedancevod.com: no such host",
            "#2: http do, Post \"https://tos-d-lq.bytedancevod.com/upload/v1/...\": dial tcp: lookup tos-d-lq.bytedancevod.com: no such host",
        ]
        .iter()
        .map(|line| (*line).to_string())
        .collect();

        let failure = extract_cli_log_failure(&tail).expect("应能从日志里读出失败主机");
        assert_eq!(failure.host, "tos-d-lq.bytedancevod.com");
        assert_eq!(failure.kind, CliLogFailureKind::Dns);
    }

    #[test]
    fn log_forensics_falls_back_to_bare_host_and_stays_silent_on_clean_logs() {
        // 只有 `err:doamin <host>` 时也要能拿到域名(类型未知)。
        let tail: Vec<String> = vec![
            "Error 2026-09-23 18:13:15 Fail to upload image ... err:doamin tos-d-lq.bytedancevod.com, contentType".to_string(),
        ];
        let failure = extract_cli_log_failure(&tail).expect("应能读出域名");
        assert_eq!(failure.host, "tos-d-lq.bytedancevod.com");
        assert_eq!(failure.kind, CliLogFailureKind::Other);

        // 日志干净(没有失败记录)时不该硬编一个域名出来。
        let clean: Vec<String> = vec![
            "Info 2026-09-23 18:12:57 Direct Upload success, domain tos-d-lf.bytedancevod.com".to_string(),
        ];
        assert_eq!(extract_cli_log_failure(&clean), None);
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn parses_system_proxy_server_formats() {
        assert_eq!(
            parse_system_proxy_server("127.0.0.1:7890"),
            Some(("127.0.0.1:7890".to_string(), "127.0.0.1:7890".to_string()))
        );
        assert_eq!(
            parse_system_proxy_server("http=127.0.0.1:7890;https=127.0.0.1:7891"),
            Some(("127.0.0.1:7890".to_string(), "127.0.0.1:7891".to_string()))
        );
        assert_eq!(parse_system_proxy_server(""), None);
        assert_eq!(proxy_url("127.0.0.1:7890"), "http://127.0.0.1:7890");
        assert_eq!(proxy_url("http://127.0.0.1:7890"), "http://127.0.0.1:7890");
    }
}


/// Clear the local Dreamina CLI OAuth login state.
#[tauri::command]
pub async fn jimeng_cli_logout(executable: String) -> Result<JimengCliLoginCheckResult, String> {
    let executable = executable.trim().to_string();
    if executable.is_empty() {
        return Err("请先在「设置 - 密钥 - 即梦 CLI」中填写 CLI 可执行命令".to_string());
    }
    let value = executable.clone();
    let output = tokio::task::spawn_blocking(move || {
        run_cli(&value, &["logout".to_string()])
    })
    .await
    .map_err(|error| format!("即梦 CLI 退出登录失败: {error}"))??;
    Ok(JimengCliLoginCheckResult {
        success: true,
        message: output.trim().to_string(),
    })
}

// ==================== 即梦画布 CLI（dreamina-canvas） ====================
//
// 和 `dreamina` 是两个独立工具: 可执行名 `dreamina-canvas`, 输出是规整 JSON
// (`{"schemaVersion":"1","ok":true,"data":{…}}`), 登录同样是 OAuth Device Flow。
// 使用文档: https://bytedance.larkoffice.com/wiki/QO66wGahSiakEHkJbxIcNBtDnAc

pub(crate) fn canvas_cli_args(args: &[&str]) -> Vec<String> {
    args.iter().map(|value| (*value).to_string()).collect()
}

/// 解析 `dreamina-canvas` 的统一 JSON 信封, 返回 `data` 段。
pub(crate) fn parse_canvas_payload(output: &str) -> Result<serde_json::Value, String> {
    let raw = extract_json_object(output).ok_or_else(|| {
        let preview: String = output.trim().chars().take(300).collect();
        format!("即梦画布 CLI 未返回 JSON: {preview}")
    })?;
    let value: serde_json::Value =
        serde_json::from_str(raw).map_err(|_| "即梦画布 CLI 返回的 JSON 无法解析".to_string())?;
    // 失败时 `ok=false`：正文在 error.message，但**真正能救人的信息在 error.reason /
    // validation.detail** 里（例如 `oauth_scope_insufficient` 会告诉我们「重新登录」）。
    // 只带 message 的话用户看到的永远是 "Access was denied"，完全不知道下一步做什么。
    if value.get("ok").and_then(serde_json::Value::as_bool) == Some(false) {
        return Err(describe_canvas_failure(&value));
    }
    Ok(value
        .get("data")
        .cloned()
        .unwrap_or(serde_json::Value::Null))
}

/// 把画布 CLI 的失败信封翻成一句**能照着做**的中文。
///
/// CLI 的错误结构比 `message` 丰富得多：
/// ```json
/// {"error":{"code":"service.10000","message":"Access was denied for this operation.",
///           "reason":"oauth_scope_insufficient","requiredAction":"login",
///           "validation":{"detail":"... Run auth login --force ..."}}}
/// ```
/// `service.10000` + `Access was denied` 本身没有信息量 —— 真正的原因是
/// **本地登录凭证的授权范围不够**（CLI 升级后要求的 scope 变多了，旧 token 没到期但不含新权限）。
/// 这种情况光看报错会以为是模型/参数/配额问题，实测排查花了很久，所以在这里直接给出解法。
pub(crate) fn describe_canvas_failure(value: &serde_json::Value) -> String {
    if let Some(message) = super::jimeng_canvas_diagnostics::describe_v2_failure(value) {
        return message;
    }
    let message = value
        .pointer("/error/message")
        .and_then(serde_json::Value::as_str)
        .unwrap_or("即梦画布 CLI 返回失败");
    let code = value
        .pointer("/error/code")
        .and_then(serde_json::Value::as_str)
        .unwrap_or("");
    let reason = value
        .pointer("/error/reason")
        .and_then(serde_json::Value::as_str)
        .unwrap_or("");
    // 明细的位置随失败阶段变：建节点/上传时在 `error.validation`，
    // 提交被拒（`cli.node_run_rejected`）时在 `error.submissionError.validation`。
    // 两个都找 —— 否则最有用的一句还是会被丢掉。
    let detail = ["/error/validation/detail", "/error/submissionError/validation/detail"]
        .iter()
        .find_map(|pointer| value.pointer(pointer).and_then(serde_json::Value::as_str))
        .unwrap_or("")
        .trim();
    let field_path = ["/error/validation/fieldPath", "/error/submissionError/validation/fieldPath"]
        .iter()
        .find_map(|pointer| value.pointer(pointer).and_then(serde_json::Value::as_str))
        .unwrap_or("")
        .trim();
    let service_code = value
        .pointer("/error/serviceCode")
        .or_else(|| value.pointer("/error/submissionError/serviceCode"))
        .and_then(serde_json::Value::as_i64);
    // 服务端的 `requestId` / `traceId` 是向平台核查这次拒绝的**唯一凭据**。
    // 以前只留在原始 JSON 里，用户截图给我们时往往已经丢了，只能靠猜。
    let request_id = ["/meta/requestId", "/error/requestId", "/error/traceId", "/error/submissionError/requestId"]
        .iter()
        .find_map(|pointer| value.pointer(pointer).and_then(serde_json::Value::as_str))
        .map(str::trim)
        .filter(|value| !value.is_empty());
    // 1.6.0 起每条命令都会带排查编号 `meta.invocationId`（成功失败都有），
    // 反馈问题时它和版本号、脱敏命令、报错信息一起提供，比 requestId 更通用。
    let invocation_id = ["/meta/invocationId", "/error/invocationId"]
        .iter()
        .find_map(|pointer| value.pointer(pointer).and_then(serde_json::Value::as_str))
        .map(str::trim)
        .filter(|value| !value.is_empty());
    let mut base = if code.is_empty() {
        message.to_string()
    } else {
        format!("{message}（{code}）")
    };
    if let Some(number) = service_code {
        // `service.2` 里的数字已经写了就别重复；`cli.node_run_rejected` 这种壳子把
        // 真实服务码藏在 serviceCode 里，必须带出来 —— CLI 自己那句提示就是
        // 「Use its serviceCode and correct the input」。
        if !code.ends_with(&number.to_string()) {
            base.push_str(&format!(" serviceCode={number}"));
        }
    }
    // CLI 把 5xx / 限流压成一句没有字段明细的英文，用户只看这句等于什么都没说。
    // 这里补上「会重试 + 没扣分 + 仍失败怎么办」，并保留原文供反馈。
    if canvas_failure_is_transient_generic(message) {
        let hint = "即梦服务端临时无法完成这次请求。运行提交不会自动重发；节点状态不能确认是否受理或计费，请核对原任务。";
        return append_request_id(format!("{base}：{hint}"), request_id, invocation_id);
    }
    // 提交被拒（`node run`）单独走一条路：CLI 只给一句英文壳子，真实原因是
    // 服务端对某个字段的校验，用户既看不懂也猜不到怎么改。这里按字段路径翻成人话，
    // 能算数的地方把数字也写进句子；原文仍留在最后一行，方便反馈和搜索。
    if code == "cli.node_run_rejected" {
        // 第一行必须是**用户能直接照做**的那句话：弹窗和错误报告都把第一行当标题，
        // 「The node run was rejected…」放前面等于把有用的信息埋进了折叠区。
        let explanation = describe_rejected_field(field_path, detail);
        let mut text = explanation;
        // 第二行只留「哪个错误码」，CLI 那句英文壳子对用户没有信息量，但对反馈/搜索有用的是
        // `cli.node_run_rejected` 与 `serviceCode`。
        let suffix = service_code
            .map(|number| format!("，serviceCode={number}"))
            .unwrap_or_default();
        text.push_str(&format!("\n（即梦画布拒绝提交：{code}{suffix}）"));
        if !detail.is_empty() && !message.contains(detail) {
            text.push_str(&format!("\n服务端原文：{detail}"));
            if !field_path.is_empty() {
                text.push_str(&format!("（字段 {field_path}）"));
            }
        }
        return append_request_id(text, request_id, invocation_id);
    }

    if !detail.is_empty() && !message.contains(detail) {
        if field_path.is_empty() {
            base.push_str(&format!("\n{detail}"));
        } else {
            base.push_str(&format!("\n{detail}（字段 {field_path}）"));
        }
    }

    // 先按 reason（信息最足），再按 code 兜底，最后才退回原始 reason 文本。
    if let Some(hint) = match reason {
        "oauth_scope_insufficient" => Some(
            "即梦画布 CLI 的登录凭证权限不足（不是模型、参数或积分问题）。请到「设置 → 即梦画布 CLI」点【切换账号】重新授权；或在终端执行 `dreamina-canvas auth login --force`。若重新授权后仍报同一错误，说明 CLI 版本太旧，用官方脚本更新后再授权",
        ),
        "credit_insufficient" => Some("即梦积分不足"),
        _ => None,
    } {
        return append_request_id(format!("{base}：{hint}"), request_id, invocation_id);
    }

    if let Some(hint) = match code {
        // A generic rejection cannot identify the failing parameter or media item.
        "service.2" => Some(
            "服务端判定这次请求非法。请查看报告中的字段、实际时长、分辨率、画幅及参考素材数量；没有具体诊断时无法确定原因。请保留完整报告和请求 ID 供核查，不要连续点击重试",
        ),
        // 我们按报价×1.1 报上限，但服务端有自己的 minCreditCeiling，报价与它不一致时会撞这里。
        "service.7" => Some(
            "本次批准的积分上限低于服务端的下限（报价与最低上限不一致）。程序会按服务端返回的最小上限自动重试一次；若仍失败，请到即梦网页端确认积分余额",
        ),
        // 回执没拿到（`cli.invalid_service_response` 等）：见 describe_run_rejection。
        other => describe_run_rejection(other),
    } {
        return append_request_id(format!("{base}：{hint}"), request_id, invocation_id);
    }

    if reason.is_empty() {
        append_request_id(base, request_id, invocation_id)
    } else {
        append_request_id(format!("{base}（reason: {reason}）"), request_id, invocation_id)
    }
}

/// 把 `requestId` / `invocationId` 挂到错误文案末尾（没有就不加）。
///
/// 单独抽出来是为了让「有 ID 就带上」这件事在几条 return 分支里保持一致 ——
/// 服务端拒绝时用户唯一的追查凭据就是它们。排查编号（`invocationId`）是 CLI 1.6.0 起
/// 每条命令都返回的，反馈问题时比 requestId 更容易被官方定位到具体一次调用。
fn append_request_id(
    mut message: String,
    request_id: Option<&str>,
    invocation_id: Option<&str>,
) -> String {
    if let Some(id) = request_id {
        message.push_str(&format!("\n请求 ID（向即梦核查时提供）：{id}"));
    }
    if let Some(id) = invocation_id {
        message.push_str(&format!("\n排查编号（向即梦反馈时提供）：{id}"));
    }
    message
}

/// 取 `marker` 之前紧跟在它前面的那个数字。
///
/// 服务端原文是固定句式（`An audio content is 1.463 seconds long`），
/// 取「seconds long 前最后一个数字」就够了，不引入正则依赖。
fn number_before(text: &str, marker: &str) -> Option<f64> {
    let head = &text[..text.find(marker)?];
    head.split_whitespace().rev().find_map(|token| {
        let cleaned = token.trim_matches(|character: char| {
            !character.is_ascii_digit() && character != '.'
        });
        cleaned.parse::<f64>().ok()
    })
}

/// 取 `marker` 之后出现的第一个数字（`requires at least 1.8 seconds`）。
fn number_after(text: &str, marker: &str) -> Option<f64> {
    let rest = &text[text.find(marker)? + marker.len()..];
    rest.split_whitespace().find_map(|token| {
        let cleaned = token.trim_matches(|character: char| {
            !character.is_ascii_digit() && character != '.'
        });
        cleaned.parse::<f64>().ok()
    })
}

/// 把服务端的英文字段校验翻成「用户看懂就能改」的一句话。
///
/// 服务端只给 `FIELD_VALUE_INVALID` + 字段路径 + 一句英文原文。默认直接甩给用户等于
/// 什么都没说 —— 那句 `materials.types.audio.duration_seconds` 更是不可能看着它想到
/// 「把参考音频换长一点」。所以按字段路径归类，能算出具体数值的就写进句子里。
fn describe_rejected_field(field_path: &str, detail: &str) -> String {
    let lowered = field_path.to_ascii_lowercase();
    let actual = number_before(detail, "seconds long");
    let minimum = number_after(detail, "at least");

    if lowered.contains("audio") && lowered.contains("duration") {
        return match (actual, minimum) {
            (Some(actual), Some(minimum)) => format!(
                "参考音频只有 {actual:.2} 秒，服务端要求每段参考音频至少 {minimum:.1} 秒。\
                 请换一条更长的音频（或把这条补长到 {minimum:.1} 秒以上）再生成"
            ),
            (Some(actual), None) => format!(
                "参考音频只有 {actual:.2} 秒，太短了。请换一条更长的音频再生成"
            ),
            _ => "参考音频太短。请换一条更长的音频（建议每段 2 秒以上）再生成".to_string(),
        };
    }
    if lowered.contains("audio") {
        return "参考音频不合法（格式或时长不符合要求）。请换一条音频再生成".to_string();
    }
    if lowered.contains("image") && (lowered.contains("count") || lowered.contains("number")) {
        return "参考图片数量超出了这个模型的上限。删掉几张再生成".to_string();
    }
    if lowered.contains("resolution") {
        return "这个模型不支持当前分辨率。在节点里换一个分辨率再生成".to_string();
    }
    if lowered.contains("ratio") || lowered.contains("aspect") {
        return "这个模型不支持当前画幅比例。在节点里换一个画幅再生成".to_string();
    }
    if lowered.contains("duration") {
        return "选择的时长超出了这个模型支持的范围。调整时长后重试".to_string();
    }
    if lowered.contains("prompt") {
        return "提示词没通过服务端校验（可能过长或含被限制的内容）。精简后再试".to_string();
    }
    if lowered.is_empty() {
        return "提交被服务端拒绝了，但没说明具体是哪个字段。换一组参考素材试试，\
                或改用 Seedance 2.5（正式版）重试"
            .to_string();
    }
    format!("提交被服务端拒绝，问题出在这个字段：{field_path}。按字段名调整后重试")
}

/// 从素材内容派生**确定性**的 `--resource-id` 幂等键。
///
/// CLI 的契约(`dreamina-canvas resource upload --help`)写得很清楚:
/// 「--resource-id 资源 UUID 幂等键; 省略时自动生成, **跨进程重试须复用同一值**」。
/// 省略它的后果正是用户实报的那个报错: 上传阶段一旦「请求已发出但没拿到确认」, CLI
/// 既无法证明远端有没有建对象, 也没法安全重传, 只能抛 `cli.upload_state_unknown` +
/// `retryable:false`, 要求人工介入 —— 而调用方手里连那个自动生成的键都没有, 除了全量
/// 重传别无选择。
///
/// 这里改用内容哈希派生: 同一份素材(同项目 / 同类型 / 同字节)在任何一次重试、乃至另一个
/// 节点上都会落到同一个资源, 所以「重试」天然幂等, 也不需要把键持久化到前端。
fn canvas_resource_key(project_id: &str, media_type: &str, bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    // 加一个域前缀, 避免和别处的 sha256 用途撞车。
    hasher.update(b"lentalk-canvas-resource-v1\0");
    hasher.update(project_id.as_bytes());
    hasher.update(b"\0");
    hasher.update(media_type.as_bytes());
    hasher.update(b"\0");
    hasher.update(bytes);
    let digest = hasher.finalize();

    let mut raw = [0u8; 16];
    raw.copy_from_slice(&digest[..16]);
    // 折成 RFC 4122 v4 形状(version=4, variant=10xx): CLI 只要求它是个 UUID。
    raw[6] = (raw[6] & 0x0f) | 0x40;
    raw[8] = (raw[8] & 0x3f) | 0x80;
    Uuid::from_bytes(raw).to_string()
}

/// 画布 CLI 调用。与 `run_cli` 的唯一区别在**失败怎么表达**。
///
/// 画布 CLI 的失败体是 `{"ok":false,"error":{"class":..,"code":..,"message":..}}`,
/// `run_cli` 会把它压成 `error={...}` 一大坨 JSON 直接糊到用户脸上(用户实报的报错正是如此)。
/// 这里改走 `parse_canvas_payload`, 只保留 `message（code）`。
fn run_canvas_cli(executable: &str, arguments: &[String]) -> Result<String, String> {
    run_canvas_cli_with_timeout(executable, arguments, CLI_COMMAND_TIMEOUT)
}

pub(crate) fn run_canvas_cli_with_timeout(
    executable: &str,
    arguments: &[String],
    timeout: Duration,
) -> Result<String, String> {
    let (success, output) = spawn_cli_capture(executable, arguments, timeout, &[])
        .map_err(|error| super::jimeng_canvas_diagnostics::stage_error(arguments, error))?;
    if success {
        Ok(output)
    } else {
        Err(super::jimeng_canvas_diagnostics::stage_error(arguments, canvas_cli_failure_reason(&output)))
    }
}

/// 从失败输出里取最有用的一句话: 优先 `error.message（error.code）`, 没有信封时才退回原始摘要。
fn canvas_cli_failure_reason(output: &str) -> String {
    match parse_canvas_payload(output) {
        Err(message) => with_text_invocation_id(message, output),
        // 退出码非 0 但信封是 ok=true —— 结构和判定不一致, 这时原始摘要信息更多。
        Ok(_) => with_text_invocation_id(output_summary(output), output),
    }
}

/// 从纯文本输出里找排查编号（`invocation_id: xxx`，或散落的 `"invocationId":"xxx"`）。
fn extract_invocation_id_from_text(output: &str) -> Option<String> {
    for line in output.lines() {
        let trimmed = line.trim();
        for prefix in ["invocation_id:", "invocationId:"] {
            if let Some(rest) = trimmed.strip_prefix(prefix) {
                let id = rest.trim().trim_matches(',').trim_matches('"');
                if !id.is_empty() {
                    return Some(id.to_string());
                }
            }
        }
        if let Some(index) = trimmed.find("\"invocationId\"") {
            let rest = &trimmed[index + "\"invocationId\"".len()..];
            if let Some(rest) = rest.trim_start().strip_prefix(':') {
                let id = rest.trim_start().trim_start_matches('"');
                let id: String = id.chars().take_while(|c| *c != '"').collect();
                if !id.is_empty() {
                    return Some(id);
                }
            }
        }
    }
    None
}

/// 消息里还没有排查编号时，从原始输出兜底解析并追加。
fn with_text_invocation_id(mut message: String, output: &str) -> String {
    if message.contains("排查编号") {
        return message;
    }
    if let Some(id) = extract_invocation_id_from_text(output) {
        message.push_str(&format!("\n排查编号（向即梦反馈时提供）：{id}"));
    }
    message
}

/// 产物下载的重试策略。
///
/// 为什么必须重试: 走到这一步**积分已经扣了、视频已经在服务端生成好了**, 下载只是一次
/// 普通的 HTTP 传输。CDN 偶发不可达(用户实际遇到过 `cli.download_transport_failed`)
/// 就把整次生成判为失败、还要用户手打命令取回 —— 代价完全不对等。
/// CLI 自身没有重试开关(`resource download --help` 只有 `-o` / `--project-id`), 只能在这里补。
///
/// 单次上限 10 分钟、三次合计 30 分钟: **总量与原来一次 30 分钟相同**, 但瞬时错误(连接被拒、
/// DNS 抖动、代理掉线)会立刻重试而不是直接判死。
const CLI_DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(10 * 60);
const CLI_DOWNLOAD_ATTEMPTS: usize = 3;
/// 第 1、2 次失败后的等待秒数(长度 = ATTEMPTS - 1)。
const CLI_DOWNLOAD_RETRY_DELAYS: [u64; CLI_DOWNLOAD_ATTEMPTS - 1] = [2, 6];

/// 下载产物资源到本地, 失败自动重试。
pub(crate) fn download_canvas_resource(
    executable: &str,
    project_id: &str,
    resource_id: &str,
    target: &Path,
) -> Result<(), String> {
    let arguments = [
        "resource".to_string(),
        "download".to_string(),
        resource_id.to_string(),
        format!("--project-id={project_id}"),
        "-o".to_string(),
        target.to_string_lossy().to_string(),
        "--format".to_string(),
        "json".to_string(),
    ];

    let mut last_error = String::new();
    // 首次尝试前也清一次: 目标路径若残留同名文件(上次运行留下的), 会让「退出码 0 + 文件存在」
    // 的判定把一个旧文件当成这次刚下载成功的产物。
    let _ = fs::remove_file(target);
    for attempt in 0..CLI_DOWNLOAD_ATTEMPTS {
        if attempt > 0 {
            // 半截文件留着会让下一次写入进入未知状态, 先删干净。
            let _ = fs::remove_file(target);
            std::thread::sleep(Duration::from_secs(CLI_DOWNLOAD_RETRY_DELAYS[attempt - 1]));
        }
        match run_canvas_cli_with_timeout(executable, &arguments, CLI_DOWNLOAD_TIMEOUT) {
            // CLI 说成功还要确认真的落盘了 —— 退出码 0 但文件不存在这种情况必须当失败处理,
            // 否则调用方拿到一个指向空文件的路径。
            Ok(_) if target.is_file() => {
                if attempt > 0 {
                    eprintln!("即梦产物下载第 {} 次尝试成功（{resource_id}）", attempt + 1);
                }
                return Ok(());
            }
            Ok(_) => {
                last_error = format!("CLI 报告成功但本地没有落盘文件（期望 {}）", target.display())
            }
            Err(error) => last_error = error,
        }
        eprintln!(
            "即梦产物下载第 {}/{} 次失败（{resource_id}）: {last_error}",
            attempt + 1,
            CLI_DOWNLOAD_ATTEMPTS
        );
    }
    Err(format!("重试 {CLI_DOWNLOAD_ATTEMPTS} 次仍失败: {last_error}"))
}

/// 查一个素材在服务端的稳定状态(`resource get`), 并把 `running` 等到落定。
///
/// 查不到(资源不存在 / 接口本身拒绝)返回 `None` —— 调用方据此判断「远端确实没建成」,
/// 可以放心用同一个幂等键重传。
fn canvas_resource_status(
    executable: &str,
    project_id: &str,
    resource_id: &str,
    waits: u32,
) -> Option<String> {
    let arguments = [
        "resource".to_string(),
        "get".to_string(),
        resource_id.to_string(),
        format!("--project-id={project_id}"),
        "--format".to_string(),
        "json".to_string(),
    ];

    let mut state = None;
    for round in 0..=waits {
        let (success, output) =
            spawn_cli_capture(executable, &arguments, CLI_COMMAND_TIMEOUT, &[]).ok()?;
        if !success {
            return None;
        }
        let data = parse_canvas_payload(&output).ok()?;
        state = find_json_string_field(&data, "status").map(|value| value.to_lowercase());
        if state.as_deref() != Some("running") || round == waits {
            break;
        }
        thread::sleep(Duration::from_secs(2));
    }
    state
}

/// 这次失败是不是「远端可能已经有对象了」。命中时值得先查状态再决定, 而不是直接当失败。
fn canvas_failure_means_resource_exists(reason: &str) -> bool {
    let lowered = reason.to_ascii_lowercase();
    lowered.contains("upload_state_unknown")
        || lowered.contains("already submitted")
        || lowered.contains("service.5")
}

/// 这次失败是不是**传输层**问题（连不上服务端 / 中途断连 / 本地 CLI 超时被杀），
/// 而不是服务端明确拒绝。
///
/// 两者的处理方式完全相反：
/// - 服务端拒绝（参数错、审核不过、额度不足）→ 当终态，原样报给用户；
/// - 传输层失败 → **绝不能当终态**。要么什么都没发生（重试就好），
///   要么已经发生了但回执没回来（重试会重复扣积分，只能先去问状态）。
///
/// 用户实际踩到 `cli.transport_failed`（App 1.2.44）：平台已经生成完成，只是轮询那一次
/// 连不上，整单被判失败、还要手动取回 —— 代价和一次网络抖动完全不对等。
fn is_canvas_transport_reason(reason: &str) -> bool {
    let lowered = reason.to_ascii_lowercase();
    [
        "transport_failed",
        "service_unreachable",
        "connection refused",
        "connection reset",
        "network error",
        "timed out",
    ]
    .iter()
    .any(|needle| lowered.contains(needle))
        // 本地 CLI 被自己的超时杀掉（`spawn_cli_capture` 的文案）—— 服务端可能只是回得慢。
        || reason.contains("命令超过")
        // 只拿到半截输出，本质还是传输不完整；注意别和「建节点后未返回 nodeId」混淆。
        || reason.contains("未返回 JSON")
}

/// 轮询彻底断了之后给用户的提示。
///
/// 关键是**说清「平台可能已经生成好了、别重新生成」**，并把 nodeId 和手工命令给全 ——
/// 走到这一步积分已经扣了，用户最不需要的就是"生成失败"四个字。
fn canvas_orphan_node_message(project_id: &str, node_id: &str, reason: &str) -> String {
    format!(
        "即梦画布 CLI 多次联系不上服务端，已停止等待节点 {node_id}。最后一次错误：{reason}\n\
         ⚠ 任务很可能**已经在平台生成完成**（积分已扣），请先不要重新生成。\n\
         网络恢复后先查状态：\n\
         dreamina-canvas node show --project-id={project_id} --node-id={node_id}\n\
         状态是 success 时，用返回里的 resourceId 取回产物：\n\
         dreamina-canvas resource download <resourceId> --project-id={project_id} -o <保存路径>"
    )
}

/// 上传拿到 `resourceId` 之后，等它真正可用再交给调用方。
///
/// 查不到状态时（`canvas_resource_status` 返回 `None`，例如 `resource get` 本身失败）
/// **放行** —— 诊断能力不足不该变成硬失败，真正的兜底是 `node create` 那一步会报错。
fn await_canvas_resource_ready(
    label: &str,
    executable: &str,
    project_id: &str,
    resource_id: &str,
) -> Result<String, String> {
    let status = canvas_resource_status(
        executable,
        project_id,
        resource_id,
        CANVAS_UPLOAD_READY_WAITS,
    );
    match status.as_deref() {
        None | Some("success") => Ok(format!("res:{resource_id}")),
        Some("failed") | Some("canceled") => Err(format!(
            "{label}上传后被服务端判为失败（资源 {resource_id}）。请换一份素材重试；\
             这个资源可以在即梦画布网页端删掉"
        )),
        Some(other) => Err(format!(
            "{label}上传成功但服务端还在处理（状态 {other}，资源 {resource_id}）。\
             等十几秒重试本节点即可 —— 素材已经登记进画布，重试不会重复上传、也不会扣积分"
        )),
    }
}

/// 把一份本地素材登记成项目资源, 返回可直接塞进 `--ref` 的 `res:<id>`。
///
/// 🔴 幂等键由 `canvas_resource_key` 生成并**贯穿所有重试**, 这是把
/// `cli.upload_state_unknown`(要求人工介入)变成自动恢复的关键: 失败后先 `resource get`
/// 问一句远端建成了没有 —— 建好了就直接复用, 没建好就用同一个键重传。
pub(crate) fn upload_canvas_resource(
    executable: &str,
    project_id: &str,
    path: &Path,
    media_type: &str,
    label: &str,
) -> Result<String, String> {
    let bytes = fs::read(path)
        .map_err(|error| format!("读取{label}失败({}): {error}", path.display()))?;
    let resource_id = canvas_resource_key(project_id, media_type, &bytes);
    let arguments = [
        "resource".to_string(),
        "upload".to_string(),
        format!("--file={}", path.display()),
        format!("--type={media_type}"),
        format!("--project-id={project_id}"),
        format!("--resource-id={resource_id}"),
        "--format".to_string(),
        "json".to_string(),
    ];

    let mut last_reason = String::new();
    for attempt in 0..CANVAS_UPLOAD_MAX_ATTEMPTS {
        if attempt > 0 {
            // 上一轮已经把请求发出去了。先问服务端「这个键到底建成了没有」——
            // 这正是 CLI 甩给我们 human_intervention 的那一步, 而幂等键在我们手里, 我们能自己回答。
            if canvas_resource_status(executable, project_id, &resource_id, 3).as_deref()
                == Some("success")
            {
                return Ok(format!("res:{resource_id}"));
            }
        }

        let upload_timeout = if media_type == "video" {
            CANVAS_VIDEO_UPLOAD_TIMEOUT
        } else {
            CANVAS_UPLOAD_TIMEOUT
        };
        let (success, output) =
            spawn_cli_capture(executable, &arguments, upload_timeout, &[])
                .map_err(|error| super::jimeng_canvas_diagnostics::stage_error(&arguments, error))?;
        let parsed = parse_canvas_payload(&output);
        if success {
            if let Ok(data) = &parsed {
                if let Some(id) = find_json_string_field(data, "resourceId") {
                    return await_canvas_resource_ready(label, executable, project_id, &id);
                }
            }
        }
        last_reason = match &parsed {
            Err(message) => message.clone(),
            Ok(_) => output_summary(&output),
        };
        // A v2 rejection carries structured facts; explanatory text must not trigger upload retries.
        if last_reason.contains("CLI 错误码") {
            return Err(super::jimeng_canvas_diagnostics::stage_error(&arguments, last_reason));
        }

        // `service.5 already submitted` = 同一个幂等键提交过了, 对象就在服务端。
        // 再查一次就能确认, 不该把它当失败。
        if canvas_failure_means_resource_exists(&last_reason)
            && canvas_resource_status(executable, project_id, &resource_id, 3).as_deref()
                == Some("success")
        {
            return Ok(format!("res:{resource_id}"));
        }

        if attempt + 1 < CANVAS_UPLOAD_MAX_ATTEMPTS {
            let backoff = CANVAS_UPLOAD_RETRY_BACKOFF_MS
                [(attempt as usize).min(CANVAS_UPLOAD_RETRY_BACKOFF_MS.len() - 1)];
            thread::sleep(Duration::from_millis(backoff));
        }
    }

    Err(super::jimeng_canvas_diagnostics::stage_error(&arguments, describe_canvas_upload_failure(
        label,
        &resource_id,
        project_id,
        &last_reason,
    )))
}

/// 上传最终失败时的用户可读说明。
///
/// `cli.upload_state_unknown` 的原始文案是给机器和工程师看的(「Do not automatically retry;
/// inspect the operation or contact support」), 直接抛给用户只会让人以为素材或账号坏了。
fn describe_canvas_upload_failure(
    label: &str,
    resource_id: &str,
    project_id: &str,
    reason: &str,
) -> String {
    let lowered = reason.to_ascii_lowercase();
    let mut text = format!("上传{label}到即梦画布失败（幂等键 {resource_id}）: {reason}");

    if canvas_failure_means_resource_exists(reason) {
        text.push_str(&format!(
            "\n说明: 上传请求已经发出, 但没拿到服务端的确认, 所以 CLI 判断不了远端到底建没建成 —— \
             它要求人工介入, **不代表参考素材或提示词有问题**, 上传阶段也不消耗积分。\
             本次已用同一个幂等键自动核对并重传 {} 次, 仍未确认成功。\
             \n建议: ① 直接再点一次生成: 同一个素材会复用同一个幂等键, 不会重复上传; \
             ② 换个网络(如手机热点)做对照; \
             ③ 想手动确认远端有没有: dreamina-canvas resource get {resource_id} --project-id={project_id}",
            CANVAS_UPLOAD_MAX_ATTEMPTS
        ));
    } else if lowered.contains("not login")
        || lowered.contains("unauthorized")
        || lowered.contains("credential")
        || reason.contains("未登录")
    {
        text.push_str(
            "\n说明: 即梦画布 CLI 的登录态已失效或凭据读取失败。\
             \n建议: 到「设置 - 密钥 - 即梦画布 CLI」重新登录后再试。",
        );
    } else if lowered.contains("deadline exceeded")
        || lowered.contains("timeout")
        || lowered.contains("i/o timeout")
        || reason.contains("超时")
    {
        text.push_str(
            "\n说明: 上传时网络超时, 与素材内容无关; 即梦是国内服务, 走代理反而容易超时。\
             \n建议: ① 先直接重试; ② 关掉系统代理 / VPN 再试一次做对照; ③ 换个网络(如手机热点)做对照。",
        );
    }

    text
}

/// 从 `auth account` 的返回里挑一个能展示的账号名。
/// 字段名在不同版本里可能不一样, 按常见顺序试, 再尝试剥一层嵌套对象。
pub(crate) fn canvas_account_label(data: &serde_json::Value) -> Option<String> {
    const KEYS: [&str; 6] = ["name", "nickname", "userName", "displayName", "email", "uid"];
    for key in KEYS {
        if let Some(text) = data.get(key).and_then(serde_json::Value::as_str) {
            let trimmed = text.trim();
            if !trimmed.is_empty() {
                return Some(trimmed.to_string());
            }
        }
    }
    for wrapper in ["account", "user", "profile"] {
        if let Some(inner) = data.get(wrapper) {
            if inner.is_object() {
                if let Some(label) = canvas_account_label(inner) {
                    return Some(label);
                }
            }
        }
    }
    None
}

/// 在 JSON 里递归找第一个指定键的字符串值。
///
/// 即梦画布 CLI 的返回把 nodeId / resourceId 埋在 `data.node.nodeId`、
/// `data.nodes[0].node.resources[0].resourceId` 这类深浅不一的位置, 而且不同小版本还会挪。
/// 与其挨个写路径(错一个就白等一次生成), 不如按字段名找。
/// 把即梦画布节点的数字错误码翻译成人能读的一句话。
///
/// ⚠️ 即梦**没有公开的错误码表**，下面的对照只来自实测定点，别当成全量字典：
///   - `20110` —— 2026-10-28 一次 4 张参考图（其中两张是真人肖像）的视频生成失败，
///     同一节点在平台网页端显示「审核失败，参考图使用了公众人物形象」，`node show`
///     只返回 `{status:"failed", errorCode:20110}`。据此推断为**内容审核未通过**。
///
/// 未知码原样输出：编一个假原因比不给解释更糟。
fn describe_canvas_error_code(code: i64) -> String {
    match code {
        20110 => "错误码 20110：内容审核未通过。参考图含真人肖像 / 公众人物 / 品牌标识时最常见 —— 换成非写实素材（手绘、素描）或去掉清晰人脸后再试".to_string(),
        _ => format!("错误码 {code}（CLI 未提供文字原因，可在即梦画布网页端查看该节点详情）"),
    }
}

pub(crate) fn find_json_string_field(value: &serde_json::Value, key: &str) -> Option<String> {
    match value {
        serde_json::Value::Object(map) => {
            if let Some(found) = map.get(key).and_then(serde_json::Value::as_str) {
                if !found.trim().is_empty() {
                    return Some(found.trim().to_string());
                }
            }
            map.values()
                .find_map(|child| find_json_string_field(child, key))
        }
        serde_json::Value::Array(items) => items
            .iter()
            .find_map(|child| find_json_string_field(child, key)),
        _ => None,
    }
}

/// 收集 JSON 里所有同名 key 的字符串值（去重、保序）。
///
/// 一次出多张的模型（MJ 8.2 一档恒出 4 张）在 `node show` 里会有多个 `resourceId`，
/// 只取第一个等于把其余三张永远留在服务端 —— 该拿的都得拿回来。
pub(crate) fn collect_json_string_values(value: &serde_json::Value, key: &str) -> Vec<String> {
    fn walk(value: &serde_json::Value, key: &str, out: &mut Vec<String>) {
        match value {
            serde_json::Value::Object(map) => {
                if let Some(found) = map.get(key).and_then(serde_json::Value::as_str) {
                    let trimmed = found.trim();
                    if !trimmed.is_empty() && !out.iter().any(|existing| existing == trimmed) {
                        out.push(trimmed.to_string());
                    }
                }
                for child in map.values() {
                    walk(child, key, out);
                }
            }
            serde_json::Value::Array(items) => {
                for child in items {
                    walk(child, key, out);
                }
            }
            _ => {}
        }
    }
    let mut values = Vec::new();
    walk(value, key, &mut values);
    values
}

/// 保证有一个可用的画布项目: 只复用**名为 LenTalk 的专用画布**, 没有就新建。
///
/// 刻意不「取最近更新的一个」—— 用户自己的画布里全是他的作品节点, 往里塞自动生成的节点
/// 会把他的画布搞乱。宁可新建一张专供 LenTalk 用的。
pub(crate) fn ensure_canvas_project(executable: &str) -> Result<String, String> {
    if let Ok(output) = run_cli(
        executable,
        &canvas_cli_args(&["canvas", "ls", "--format", "json"]),
    ) {
        if let Ok(data) = parse_canvas_payload(&output) {
            if let Some(items) = data.get("items").and_then(|value| value.as_array()) {
                for item in items {
                    let named = item
                        .get("name")
                        .and_then(serde_json::Value::as_str)
                        .map(|name| name.trim() == "LenTalk")
                        .unwrap_or(false);
                    if !named {
                        continue;
                    }
                    if let Some(project_id) = item
                        .get("projectId")
                        .and_then(serde_json::Value::as_str)
                        .map(str::trim)
                        .filter(|value| !value.is_empty())
                    {
                        return Ok(project_id.to_string());
                    }
                }
            }
        }
    }
    let output = run_canvas_cli(
        executable,
        &canvas_cli_args(&["canvas", "create", "LenTalk", "--format", "json"]),
    )?;
    let data = parse_canvas_payload(&output)?;
    find_json_string_field(&data, "projectId")
        .ok_or_else(|| "即梦画布 CLI 新建画布后未返回 projectId".to_string())
}

// ── 画布分配（按 LenTalk 工程建独立画布） ──────────────────────────────────

/// `canvas ls` / `canvas create` 只回定位摘要, 这里一一对应即可。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CanvasProjectSummary {
    pub project_id: String,
    pub name: String,
    pub created_at: Option<i64>,
    pub updated_at: Option<i64>,
}

fn canvas_project_from_value(item: &serde_json::Value) -> Option<CanvasProjectSummary> {
    let project_id = item
        .get("projectId")
        .and_then(serde_json::Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())?;
    Some(CanvasProjectSummary {
        project_id: project_id.to_string(),
        name: item
            .get("name")
            .and_then(serde_json::Value::as_str)
            .unwrap_or("")
            .trim()
            .to_string(),
        created_at: item.get("createdAt").and_then(serde_json::Value::as_i64),
        updated_at: item.get("updatedAt").and_then(serde_json::Value::as_i64),
    })
}

fn list_canvas_projects_blocking(executable: &str) -> Result<Vec<CanvasProjectSummary>, String> {
    let output = run_canvas_cli_with_timeout(
        executable,
        &canvas_cli_args(&["canvas", "ls", "--non-interactive", "--format", "json"]),
        CANVAS_ADMIN_TIMEOUT,
    )?;
    let data = parse_canvas_payload(&output)?;
    Ok(data
        .get("items")
        .and_then(serde_json::Value::as_array)
        .map(|items| items.iter().filter_map(canvas_project_from_value).collect())
        .unwrap_or_default())
}

fn create_canvas_project_blocking(
    executable: &str,
    name: &str,
) -> Result<CanvasProjectSummary, String> {
    let trimmed = name.trim();
    if trimmed.is_empty() {
        return Err("画布名称不能为空".to_string());
    }
    let output = run_canvas_cli_with_timeout(
        executable,
        &canvas_cli_args(&[
            "canvas",
            "create",
            trimmed,
            "--non-interactive",
            "--format",
            "json",
        ]),
        CANVAS_ADMIN_TIMEOUT,
    )?;
    let data = parse_canvas_payload(&output)?;
    parse_created_canvas_project(&data, trimmed)
}

/// 解析 `canvas create` 的返回体。
///
/// 🔴 实测返回是 `{ "project": { projectId, name, createdAt, updatedAt, webUrl },
/// "draftVersion": 0, "current": false }` —— projectId 嵌在 `project` 子对象里，
/// 直接读顶层会拿不到时间字段。`current: false` 也确认了它不会切换当前画布。
fn parse_created_canvas_project(
    data: &serde_json::Value,
    fallback_name: &str,
) -> Result<CanvasProjectSummary, String> {
    let project_node = data.get("project").unwrap_or(data);
    let project_id = project_node
        .get("projectId")
        .and_then(serde_json::Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string)
        // 版本差异兜底：万一哪天又挪到别的层级，递归找一遍也能挖出来。
        .or_else(|| find_json_string_field(data, "projectId"))
        .ok_or_else(|| "即梦画布 CLI 新建画布后未返回 projectId".to_string())?;
    let mut summary =
        canvas_project_from_value(project_node).unwrap_or(CanvasProjectSummary {
            project_id: project_id.clone(),
            name: fallback_name.to_string(),
            created_at: None,
            updated_at: None,
        });
    summary.project_id = project_id;
    if summary.name.is_empty() {
        summary.name = fallback_name.to_string();
    }
    Ok(summary)
}

/// 列出账号下全部协作画布（生成节点选画布用）。
#[tauri::command]
pub async fn jimeng_canvas_project_list(
    executable: String,
) -> Result<Vec<CanvasProjectSummary>, String> {
    let executable = executable.trim().to_string();
    if executable.is_empty() {
        return Err("请先填写即梦画布 CLI 的可执行命令".to_string());
    }
    tokio::task::spawn_blocking(move || list_canvas_projects_blocking(&executable))
        .await
        .map_err(|error| format!("即梦画布列表读取中断: {error}"))?
}

/// 新建一张画布并返回它（创建后**不会**切换 CLI 的当前画布, 后续命令都显式传 projectId）。
#[tauri::command]
pub async fn jimeng_canvas_project_create(
    executable: String,
    name: String,
) -> Result<CanvasProjectSummary, String> {
    let executable = executable.trim().to_string();
    if executable.is_empty() {
        return Err("请先填写即梦画布 CLI 的可执行命令".to_string());
    }
    tokio::task::spawn_blocking(move || create_canvas_project_blocking(&executable, &name))
        .await
        .map_err(|error| format!("即梦画布创建中断: {error}"))?
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GenerateJimengCanvasVideoRequest {
    pub executable: String,
    pub prompt: String,
    /// 服务端模型标识, 如 `seedance_2.5`、`seedance_2.0_vip`
    pub model: String,
    /// `t2v` / `first_last_frame` / `m2v`
    pub mode: String,
    pub duration: u32,
    pub aspect_ratio: String,
    /// `480p` / `720P` / `1080P` / `4K`(大小写按 model list 原样)
    pub resolution: String,
    pub reference_images: Option<Vec<String>>,
    /// 参考视频(`m2v` 模式支持, 额度按模型来自 `model list` 的 `references.types[video].max`)。
    ///
    /// 漏传的表现是「视频素材在节点上标着已引用, 实际一个字节都没发」。
    pub reference_videos: Option<Vec<String>>,
    /// 参考音频(`m2v` 模式支持, 最多 10 个)。漏传会表现为「音频素材没进生成」。
    pub reference_audio: Option<Vec<String>>,
    pub project_id: Option<String>,
    /// 前端节点的 clientJobId，用来把「取消生成」按键映射到这次提交。
    pub client_job_id: Option<String>,
}

/// 即梦画布 CLI 生成视频: 上传参考素材 → 建节点并运行 → 等终态 → 下载到本地。
#[tauri::command]
pub async fn generate_jimeng_canvas_video(
    app: AppHandle,
    request: GenerateJimengCanvasVideoRequest,
) -> Result<String, String> {
    tokio::task::spawn_blocking(move || generate_canvas_video_blocking(&app, request))
        .await
        .map_err(|error| format!("即梦画布 CLI 任务执行中断: {error}"))?
}

fn generate_canvas_video_blocking(
    app: &AppHandle,
    request: GenerateJimengCanvasVideoRequest,
) -> Result<String, String> {
    let executable = request.executable.trim().to_string();
    if executable.is_empty() {
        return Err("请先在「设置 - 密钥 - 即梦画布 CLI」中填写可执行命令".to_string());
    }
    if request.prompt.trim().is_empty() {
        return Err("即梦画布 CLI 视频生成需要提示词".to_string());
    }
    // 提示词长度必须在**上传参考素材之前**拦：超长时服务端只回一句
    // `service.2 / invalid_input`（"The service rejected the request as invalid"），
    // 真正的句子藏在 `validation.detail` 里（`Use no more than 4000 characters (currently 6604).`）。
    // 等 `node create` 才炸，前面那几轮素材上传就白跑了，而且用户完全看不出是字数问题。
    ensure_canvas_prompt_fits(&request.model, &request.prompt)?;
    super::jimeng_canvas_video_validation::validate(&request)
        .map_err(|error| format!("{error}\n失败阶段：本地参数检查"))?;
    let project_id = match request
        .project_id
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        Some(value) => value.to_string(),
        None => ensure_canvas_project(&executable)?,
    };

    let run_id = Uuid::new_v4().to_string();
    let receipt_root = app.path().app_data_dir()
        .map_err(|error| format!("无法定位即梦提交记录目录：{error}"))?
        .join("jimeng-canvas-submissions");
    let request_id = request.client_job_id.as_deref().map(str::trim).filter(|id| !id.is_empty()).unwrap_or(&run_id);
    let mut receipt = match super::jimeng_canvas_submission::VideoReceipt::begin(&receipt_root, request_id, &project_id)? {
        super::jimeng_canvas_submission::VideoRequest::New(receipt) => receipt,
        super::jimeng_canvas_submission::VideoRequest::Completed(path) => return Ok(path),
    };
    // 从这一刻起这次提交进入「可取消」状态。画布 CLI 最贵的一步是 `node run`
    // （真实扣积分），所以检查点铺在素材规整、每张素材上传、以及 run 之前。
    let cancel = LocalCliCancelGuard::new(request.client_job_id.as_deref());
    let input_dir = std::env::temp_dir().join(format!("lentalk-jimeng-canvas-{run_id}"));
    fs::create_dir_all(&input_dir)
        .map_err(|error| format!("无法创建即梦画布 CLI 临时目录: {error}"))?;

    let result = (|| {
        ensure_local_cli_not_canceled(cancel.flag())?;
        let images = materialize_data_urls(
            request.reference_images.as_deref().unwrap_or_default(),
            &input_dir,
            "image",
        )?;

        super::jimeng_canvas_video_validation::validate_images(&request.model, &request.mode, &images)
            .map_err(|error| format!("{error}\n失败阶段：检查参考图片（上传前）"))?;

        // 参考图必须先登记成项目资源, `--ref` 才能用 `res:<id>` 引用。
        let mut references: Vec<String> = Vec::new();
        for path in &images {
            ensure_local_cli_not_canceled(cancel.flag())?;
            references.push(upload_canvas_resource(
                &executable,
                &project_id,
                path,
                "image",
                "参考图",
            )?);
        }

        // 参考视频也要登记成项目资源：`--ref` 只认 `res:<id>`，光给本地路径服务端看不到。
        // 额度（`seedance_2.5_flash` 5 段 / `seedance_2.5` 10 段 / 2.0 系 3 段）由前端按
        // `model list` 的 `references.types[video].max` 截断，这里不再重复判定。
        let video_files = materialize_video_files(
            request.reference_videos.as_deref().unwrap_or_default(),
            &input_dir,
        )?;
        for path in &video_files {
            ensure_local_cli_not_canceled(cancel.flag())?;
            references.push(upload_canvas_resource(
                &executable,
                &project_id,
                path,
                "video",
                "参考视频",
            )?);
        }

        // 参考音频也要登记成项目资源, `--ref` 只认 `res:<id>`;
        // 不登记就等于音频没传进去(模型只看到图片)。
        let audio_files =
            materialize_audio_files(request.reference_audio.as_deref().unwrap_or_default(), &input_dir)?;
        ensure_canvas_audio_long_enough(app, &audio_files)?;
        for path in &audio_files {
            ensure_local_cli_not_canceled(cancel.flag())?;
            references.push(upload_canvas_resource(
                &executable,
                &project_id,
                path,
                "audio",
                "参考音频",
            )?);
        }
        // 素材全部传完、一个积分都还没花：这里和 run 之前是仅有的两个零成本窗口。
        ensure_local_cli_not_canceled(cancel.flag())?;

        // 走「建节点 → 报价 → 按报价批准 → 运行 → 等终态」,
        // 而不是 `--run`: 只有这样才拿得到服务端报的真实积分, ceiling 也不用猜。
        let mut content_args = vec![
            format!("--model={}", request.model),
            format!("--mode={}", request.mode),
            format!("--prompt={}", request.prompt),
            format!("--ratio={}", request.aspect_ratio),
            format!("--resolution={}", request.resolution),
            format!("--duration={}", request.duration),
        ];
        for reference in &references {
            content_args.push(format!("--ref={reference}"));
        }
        let outcome = create_quote_confirm_run(
            &executable,
            &project_id,
            "video",
            &canvas_node_title(&request.prompt),
            &content_args,
            Some(cancel.flag()),
            Some(&mut receipt),
        )?;
        let node_id = outcome.node_id;
        if let Some(credits) = outcome.quoted {
            eprintln!("即梦画布 CLI 报价: {credits} 积分");
        }

        // 轮询到 success 时已经拿到完整的节点视图；只有该视图里暂时没有产物资源时才补查，
        // 且补查带传输重试。成功后不再做一次“裸 node show”——那一枪超时会把已经扣费
        // 并生成好的任务直接判失败（用户 1.2.88 实报：查询生成节点超过 30 秒）。
        let show_data = if find_json_string_field(&outcome.node_data, "resourceId").is_some() {
            outcome.node_data
        } else {
            show_canvas_node_with_retry(&executable, &project_id, &node_id)?
        };
        let resource_id = find_json_string_field(&show_data, "resourceId").ok_or_else(|| {
            format!(
                "即梦画布 CLI 节点 {node_id} 运行完成但没有产物资源, 请到即梦画布网页端确认。\n\
                 请先不要重新生成；只读查询：dreamina-canvas node show --project-id={project_id} --node-id={node_id}"
            )
        })?;

        let download_dir = resolve_download_dir(app, &run_id)?;
        let target = download_dir.join(format!("canvas-{run_id}.mp4"));
        download_canvas_resource(&executable, &project_id, &resource_id, &target).map_err(
            |error| {
                format!(
                    "视频已生成但下载失败（resourceId={resource_id}）: {error}。\
                     可手动取回: dreamina-canvas resource download {resource_id} --project-id={project_id} -o <路径>"
                )
            },
        )?;
        if !target.is_file() {
            return Err(format!(
                "视频已生成但本地没有落盘文件（resourceId={resource_id}, 期望 {})",
                target.display()
            ));
        }
        Ok(target.to_string_lossy().to_string())
    })();

    let _ = fs::remove_dir_all(&input_dir);
    if let Ok(path) = &result {
        if let Err(error) = receipt.complete(path) {
            eprintln!("视频已下载，但完成记录保存失败：{error}");
        }
    }
    result
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GenerateJimengCanvasImageRequest {
    pub executable: String,
    pub prompt: String,
    pub model: String,
    /// `t2i`（无参考图）/ `i2i`（有参考图）
    pub mode: String,
    pub aspect_ratio: String,
    /// `1K` / `1.5K` / `2K` / `4K`（大小写按 model list 原样）
    pub resolution: String,
    /// 生成张数（`--count`）。
    ///
    /// 缺省 1。**固定张数模型必须与模型要求一致**（MJ 8.2 恒为 4），否则服务端报
    /// `service.2 / generation.output_count`；这里会按目录强制覆盖，见
    /// `resolve_canvas_image_count`。
    pub count: Option<u32>,
    pub reference_images: Option<Vec<String>>,
    pub project_id: Option<String>,
}

/// 决定这次图片生成该传多少张（`--count`）。
///
/// 三种情况，优先级从高到低：
///
/// 1. **固定张数模型**（MJ 8.2：`--count` 声明 required 且 min==max==4）。传 1 会被
///    服务端拒掉（实测 `service.2 / generation.output_count`：“requires exactly 4
///    outputs per task”），所以这里直接按目录覆盖，不让调用方决定。
/// 2. 模型声明了区间（大多数是 1~4 / 1~8）：把用户的选择夹进区间。
/// 3. 目录不可用：夹到 1~10（CLI 侧 `--count` 的通用范围）。
fn resolve_canvas_image_count(
    requested: Option<u32>,
    entry: Option<&crate::commands::jimeng_catalog::ModelCatalogEntry>,
) -> u32 {
    if let Some(fixed) = entry.and_then(|entry| entry.fixed_count) {
        return fixed.max(1);
    }
    let Some(entry) = entry else {
        return requested.unwrap_or(1).clamp(1, 10);
    };
    let min = entry.min_count.max(1);
    let max = entry.max_count.max(min);
    requested.unwrap_or(min).clamp(min, max)
}

/// 即梦画布 CLI 生成图片。
#[tauri::command]
pub async fn generate_jimeng_canvas_image(
    app: AppHandle,
    request: GenerateJimengCanvasImageRequest,
) -> Result<String, String> {
    tokio::task::spawn_blocking(move || generate_canvas_image_blocking(&app, request))
        .await
        .map_err(|error| format!("即梦画布 CLI 任务执行中断: {error}"))?
}

fn generate_canvas_image_blocking(
    app: &AppHandle,
    request: GenerateJimengCanvasImageRequest,
) -> Result<String, String> {
    let executable = request.executable.trim().to_string();
    if executable.is_empty() {
        return Err("请先在「设置 - 密钥 - 即梦画布 CLI」中填写可执行命令".to_string());
    }
    if request.prompt.trim().is_empty() {
        return Err("即梦画布 CLI 图片生成需要提示词".to_string());
    }
    // 目录里声明的能力上限必须在**提交前**校验：这几种错服务端都只回
    // `service.2` + 一句英文，用户既看不懂也不知道该怎么改。
    let catalog = crate::commands::jimeng_catalog::load_cached_catalog(app);
    let entry = catalog.as_ref().and_then(|catalog| catalog.find(&request.model));
    if let Some(entry) = entry {
        let prompt_chars = request.prompt.chars().count() as u32;
        if entry.max_prompt_length > 0 && prompt_chars > entry.max_prompt_length {
            return Err(format!(
                "{} 的提示词上限是 {} 个字符，当前 {} 个，请先精简",
                entry.display_name, entry.max_prompt_length, prompt_chars
            ));
        }
    }
    let count = resolve_canvas_image_count(request.count, entry);
    let reference_count = request
        .reference_images
        .as_deref()
        .map(|values| values.len())
        .unwrap_or(0);
    if let Some(entry) = entry {
        if entry.max_references > 0 && reference_count as u32 > entry.max_references {
            return Err(format!(
                "{} 最多接受 {} 张参考图，当前 {} 张，请先删掉多余的",
                entry.display_name, entry.max_references, reference_count
            ));
        }
    }
    let project_id = match request
        .project_id
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        Some(value) => value.to_string(),
        None => ensure_canvas_project(&executable)?,
    };

    let run_id = Uuid::new_v4().to_string();
    let input_dir = std::env::temp_dir().join(format!("lentalk-jimeng-canvas-{run_id}"));
    fs::create_dir_all(&input_dir)
        .map_err(|error| format!("无法创建即梦画布 CLI 临时目录: {error}"))?;

    let result = (|| {
        let images = materialize_data_urls(
            request.reference_images.as_deref().unwrap_or_default(),
            &input_dir,
            "image",
        )?;
        let mut references: Vec<String> = Vec::new();
        for path in &images {
            references.push(upload_canvas_resource(
                &executable,
                &project_id,
                path,
                "image",
                "参考图",
            )?);
        }

        let mut content_args = vec![
            format!("--model={}", request.model),
            format!("--mode={}", request.mode),
            format!("--prompt={}", request.prompt),
            format!("--ratio={}", request.aspect_ratio),
            format!("--resolution={}", request.resolution),
            // 必须显式传：固定张数模型（MJ 8.2）不传会被拒，普通模型不传默认 1。
            format!("--count={count}"),
        ];
        for reference in &references {
            content_args.push(format!("--ref={reference}"));
        }
        let outcome = create_quote_confirm_run(
            &executable,
            &project_id,
            "image",
            &canvas_node_title(&request.prompt),
            &content_args,
            None,
            None,
        )?;
        let node_id = outcome.node_id;
        // 直接复用提交轮询结束时已经拿到的节点视图，避免成功后再次裸查 node show 超时。
        let show_data = if !collect_json_string_values(&outcome.node_data, "resourceId").is_empty() {
            outcome.node_data
        } else {
            show_canvas_node_with_retry(&executable, &project_id, &node_id)?
        };
        // 多图模型（MJ 8.2 一档 4 张）会返回多个 resourceId：全部下载，
        // 否则用户为 4 张付了积分却只拿到 1 张。
        let resource_ids = collect_json_string_values(&show_data, "resourceId");
        let Some(primary) = resource_ids.first().cloned() else {
            return Err(format!(
                "即梦画布 CLI 节点 {node_id} 运行完成但没有产物资源, 请到即梦画布网页端确认。\n\
                 请先不要重新生成；只读查询：dreamina-canvas node show --project-id={project_id} --node-id={node_id}"
            ));
        };

        let download_dir = resolve_download_dir(app, &run_id)?;
        let target = download_dir.join(format!("canvas-{run_id}.png"));
        download_canvas_resource(&executable, &project_id, &primary, &target).map_err(
            |error| {
                format!(
                    "图片已生成但下载失败（resourceId={primary}）: {error}。\
                     可手动取回: dreamina-canvas resource download {primary} --project-id={project_id} -o <路径>"
                )
            },
        )?;
        if !target.is_file() {
            return Err(format!(
                "图片已生成但本地没有落盘文件（resourceId={primary}, 期望 {}）",
                target.display()
            ));
        }
        let mut downloaded = vec![target.to_string_lossy().to_string()];
        // 其余几张：下不下来都不该把整次生成判死（第一张已经拿到了），
        // 成功落盘的要一并返回，前端按多图拆成多个下游结果节点。
        for (index, extra) in resource_ids.iter().enumerate().skip(1) {
            let extra_target = download_dir.join(format!("canvas-{run_id}-{}.png", index + 1));
            match download_canvas_resource(&executable, &project_id, extra, &extra_target) {
                Ok(()) if extra_target.is_file() => {
                    downloaded.push(extra_target.to_string_lossy().to_string());
                }
                Ok(()) => {
                    eprintln!(
                        "即梦画布第 {} 张下载后未落盘（{extra}，期望 {}）",
                        index + 1,
                        extra_target.display()
                    );
                }
                Err(error) => {
                    eprintln!("即梦画布第 {} 张下载失败（{extra}）：{error}", index + 1);
                }
            }
        }
        // 始终返回 JSON 数组字符串：单图也走同一条解析路径，多图（MJ 8.2 一档 4 张）
        // 才能被 Canvas 的 parseImageResultSources 拆成 4 个下游节点。
        serde_json::to_string(&downloaded)
            .map_err(|error| format!("即梦画布图片结果序列化失败: {error}"))
    })();

    let _ = fs::remove_dir_all(&input_dir);
    result
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GenerateJimengCanvasAudioRequest {
    pub executable: String,
    pub prompt: String,
    pub model: String,
    /// `tts`（文本转语音）/ `music`（音乐生成）
    pub mode: String,
    /// music 模式的时长（秒），tts 忽略
    pub duration: Option<u32>,
    /// 全能配音的参考音频（本地文件或 data URL）
    pub reference_audio: Option<Vec<String>>,
    /// 全能配音的参考图片（Seed Audio 1.x 最多 1 张）
    pub reference_images: Option<Vec<String>>,
    /// 全能配音的参考视频（Seed Audio 1.5 最多 1 段）
    pub reference_videos: Option<Vec<String>>,
    /// 模型场景 —— `text-reading`（朗读）/ `omni-dubbing`（全能配音）。
    ///
    /// Seed Audio 系模型**必填**（CLI 的 flag 表里 `--scenario` 是 required），
    /// 漏传时服务端只会回一句泛化的参数错误。老模型的 flag 表里没有它，传了反而报错，
    /// 所以这里必须是 Option，由模型档案决定传不传。
    pub scenario: Option<String>,
    /// 公共目录音色 ID（`voice list` 里的 `voiceId`）。与 `voice_name` 互斥。
    pub voice_id: Option<String>,
    /// 音色名称（`voice list` 里的 `voiceName`）。text-reading 场景必填其一。
    pub voice_name: Option<String>,
    pub project_id: Option<String>,
}

/// 即梦画布 CLI 生成音频(`node create audio --run --wait`)。
#[tauri::command]
pub async fn generate_jimeng_canvas_audio(
    app: AppHandle,
    request: GenerateJimengCanvasAudioRequest,
) -> Result<String, String> {
    tokio::task::spawn_blocking(move || generate_canvas_audio_blocking(&app, request))
        .await
        .map_err(|error| format!("即梦画布 CLI 任务执行中断: {error}"))?
}

/// 把提示词里的 `@图N` / `@视频N` / `@音频N` 绑定成即梦画布 CLI 的正文占位符
/// `{{res:<resourceId>}}`。
///
/// 参考素材同时会通过 `--ref=res:<id>` 挂进生成引用；正文占位符则让素材出现在用户
/// @ 的那个语义位置（例如「给{{res:xxx}}重新配音」）。只有确实上传成功的序号才替换，
/// 超出数量或没有对应素材的 token 原样保留。
fn localize_canvas_reference_tokens(
    prompt: &str,
    image_refs: &[String],
    video_refs: &[String],
    audio_refs: &[String],
) -> String {
    let prefixes: [(&str, &[String]); 3] = [
        ("@图", image_refs),
        ("@视频", video_refs),
        ("@音频", audio_refs),
    ];
    let mut out = String::with_capacity(prompt.len() + 64);
    let mut index = 0;
    while index < prompt.len() {
        let rest = &prompt[index..];
        let mut matched = false;
        if rest.starts_with('@') {
            for (prefix, refs) in prefixes {
                if !rest.starts_with(prefix) {
                    continue;
                }
                let after = &rest[prefix.len()..];
                let digits_len = after
                    .bytes()
                    .take_while(|byte| byte.is_ascii_digit())
                    .count();
                if digits_len == 0 {
                    continue;
                }
                if let Ok(number) = after[..digits_len].parse::<usize>() {
                    if number >= 1 && number <= refs.len() {
                        let reference = refs[number - 1].trim();
                        if !reference.is_empty() {
                            let resource_id = reference.strip_prefix("res:").unwrap_or(reference);
                            out.push_str("{{res:");
                            out.push_str(resource_id);
                            out.push_str("}}");
                            index += prefix.len() + digits_len;
                            matched = true;
                            break;
                        }
                    }
                }
            }
        }
        if matched {
            continue;
        }
        let Some(ch) = rest.chars().next() else {
            break;
        };
        out.push(ch);
        index += ch.len_utf8();
    }
    out
}

/// 即梦音频产物允许落盘的扩展名。
///
/// Seed Audio 1.5 带视频参考时，平台返回的是「原视频画面 + 新配音」的 mp4 成片；
/// 纯音频场景则是 mp3 / wav / m4a 等音轨。扩展名必须跟文件头一致，否则画布会把
/// mp4 当成音频节点渲染（或反过来把音频当视频播放）。
const CANVAS_AUDIO_OUTPUT_EXTENSIONS: &[&str] = &[
    "mp3", "wav", "m4a", "flac", "ogg", "mp4", "mov", "webm", "mkv",
];

/// 下载完成后按文件头把 `.mp3` 临时名修正成真实媒体扩展名，并返回最终路径。
fn normalize_downloaded_audio_output_extension(target: &Path) -> Result<PathBuf, String> {
    let head = read_file_head(target, 16);
    let sniffed = crate::commands::image::sniff_media_extension(&head);
    let extension = sniffed
        .filter(|value| CANVAS_AUDIO_OUTPUT_EXTENSIONS.contains(value))
        .unwrap_or("mp3");
    let current = target
        .extension()
        .and_then(|value| value.to_str())
        .unwrap_or("");
    if current.eq_ignore_ascii_case(extension) {
        return Ok(target.to_path_buf());
    }
    let final_target = target.with_extension(extension);
    if final_target != target {
        if final_target.exists() {
            let _ = fs::remove_file(&final_target);
        }
        fs::rename(target, &final_target).map_err(|error| {
            format!(
                "产物已生成但无法按真实格式 .{extension} 修正文件名（{}）: {error}",
                target.display()
            )
        })?;
    }
    Ok(final_target)
}

fn generate_canvas_audio_blocking(
    app: &AppHandle,
    request: GenerateJimengCanvasAudioRequest,
) -> Result<String, String> {
    let executable = request.executable.trim().to_string();
    if executable.is_empty() {
        return Err("请先在「设置 - 密钥 - 即梦画布 CLI」中填写可执行命令".to_string());
    }
    if request.prompt.trim().is_empty() {
        return Err("即梦画布 CLI 音频生成需要提示词或台词".to_string());
    }
    let project_id = match request
        .project_id
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        Some(value) => value.to_string(),
        None => ensure_canvas_project(&executable)?,
    };

    let run_id = Uuid::new_v4().to_string();
    let input_dir = std::env::temp_dir().join(format!("lentalk-jimeng-canvas-{run_id}"));
    fs::create_dir_all(&input_dir)
        .map_err(|error| format!("无法创建即梦画布 CLI 临时目录: {error}"))?;

    let result = (|| {
        // 参考图片 / 视频 / 音频都要先登记成项目资源；`--ref` 只认 `res:<id>`。
        // 每类内部保持与画布 @ 序号一致的顺序（@图1 / @视频1 / @音频1 对第 1 条）。
        let image_files = materialize_image_files(
            request.reference_images.as_deref().unwrap_or_default(),
            &input_dir,
        )?;
        let video_files = materialize_video_files(
            request.reference_videos.as_deref().unwrap_or_default(),
            &input_dir,
        )?;
        let audio_files = materialize_audio_files(
            request.reference_audio.as_deref().unwrap_or_default(),
            &input_dir,
        )?;
        let mut image_refs: Vec<String> = Vec::new();
        for path in &image_files {
            image_refs.push(upload_canvas_resource(
                &executable,
                &project_id,
                path,
                "image",
                "参考图片",
            )?);
        }
        let mut video_refs: Vec<String> = Vec::new();
        for path in &video_files {
            video_refs.push(upload_canvas_resource(
                &executable,
                &project_id,
                path,
                "video",
                "参考视频",
            )?);
        }
        let mut audio_refs: Vec<String> = Vec::new();
        for path in &audio_files {
            audio_refs.push(upload_canvas_resource(
                &executable,
                &project_id,
                path,
                "audio",
                "参考音频",
            )?);
        }
        let mut references: Vec<String> = Vec::new();
        references.extend(image_refs.iter().cloned());
        references.extend(video_refs.iter().cloned());
        references.extend(audio_refs.iter().cloned());
        let localized_prompt =
            localize_canvas_reference_tokens(&request.prompt, &image_refs, &video_refs, &audio_refs);

        let mut content_args = vec![
            format!("--mode={}", request.mode),
            format!("--model={}", request.model),
            format!("--prompt={localized_prompt}"),
        ];
        if request.mode == "music" {
            if let Some(duration) = request.duration.filter(|value| *value >= 30) {
                content_args.push(format!("--duration={duration}"));
            }
        } else {
            // 场景只有 Seed Audio 系模型声明（`--scenario` 在它们的 flag 表里是 required）；
            // 其余 TTS 模型的 flag 里没有这一项，多传会直接被 CLI 拒掉。
            if let Some(scenario) = request
                .scenario
                .as_deref()
                .map(str::trim)
                .filter(|value| !value.is_empty())
            {
                content_args.push(format!("--scenario={scenario}"));
            }
            // --voice-id 与 --voice-name 互斥，ID 更稳（名册里可能重名）。
            if let Some(voice_id) = request
                .voice_id
                .as_deref()
                .map(str::trim)
                .filter(|value| !value.is_empty())
            {
                content_args.push(format!("--voice-id={voice_id}"));
            } else if let Some(voice_name) = request
                .voice_name
                .as_deref()
                .map(str::trim)
                .filter(|value| !value.is_empty())
            {
                content_args.push(format!("--voice-name={voice_name}"));
            }
        }
        for reference in &references {
            content_args.push(format!("--ref={reference}"));
        }
        let outcome = create_quote_confirm_run(
            &executable,
            &project_id,
            "audio",
            &canvas_node_title(&request.prompt),
            &content_args,
            None,
            None,
        )?;
        let node_id = outcome.node_id;
        let show_data = if find_json_string_field(&outcome.node_data, "resourceId").is_some() {
            outcome.node_data
        } else {
            show_canvas_node_with_retry(&executable, &project_id, &node_id)?
        };
        let resource_id = find_json_string_field(&show_data, "resourceId").ok_or_else(|| {
            format!(
                "即梦画布 CLI 节点 {node_id} 运行完成但没有产物资源, 请到即梦画布网页端确认。\n\
                 请先不要重新生成；只读查询：dreamina-canvas node show --project-id={project_id} --node-id={node_id}"
            )
        })?;

        // 先落成临时 `.mp3` 名再按文件头修正扩展名：纯音频可能是 mp3 / wav / m4a，
        // Seed Audio 1.5 带视频参考时平台直接返回 mp4（原画面 + 新配音）。
        let download_dir = resolve_download_dir(app, &run_id)?;
        let target = download_dir.join(format!("canvas-{run_id}.mp3"));
        download_canvas_resource(&executable, &project_id, &resource_id, &target).map_err(
            |error| {
                format!(
                    "音视频已生成但下载失败（resourceId={resource_id}）: {error}。\
                     可手动取回: dreamina-canvas resource download {resource_id} --project-id={project_id} -o <路径>"
                )
            },
        )?;
        if !target.is_file() {
            return Err(format!(
                "音视频已生成但本地没有落盘文件（resourceId={resource_id}, 期望 {}）",
                target.display()
            ));
        }
        let final_target = normalize_downloaded_audio_output_extension(&target)?;
        Ok(final_target.to_string_lossy().to_string())
    })();

    let _ = fs::remove_dir_all(&input_dir);
    result
}

/// 在 JSON 里递归找第一个数值字段（按候选 key 名依次试）。
///
/// 报价(`node quote`)返回的积分字段名在不同小版本里叫 `credits` / `totalCredits` /
/// `total` 都有可能, 与其猜一个写死, 不如按候选名找。
pub(crate) fn find_json_number_field(value: &serde_json::Value, keys: &[&str]) -> Option<f64> {
    match value {
        serde_json::Value::Object(map) => {
            for key in keys {
                if let Some(number) = map.get(*key).and_then(serde_json::Value::as_f64) {
                    return Some(number);
                }
            }
            map.values()
                .find_map(|child| find_json_number_field(child, keys))
        }
        serde_json::Value::Array(items) => items
            .iter()
            .find_map(|child| find_json_number_field(child, keys)),
        _ => None,
    }
}

pub(crate) const CANVAS_QUOTE_KEYS: [&str; 9] = [
    // 实测 `node quote` 回的是 `{"items":[{"nodeId":…,"maxCredits":45}],"totalMaxCredits":45}`
    "totalMaxCredits",
    "maxCredits",
    "credits",
    "credit",
    "totalCredits",
    "total_credit",
    "creditsAmount",
    "amount",
    "total",
];

/// 批准积分上限，拿短期凭证。
///
/// `service.7`（ceiling too low）说明我们给的上限低于服务端的**下限**：报价是
/// `maxCredits`，而 confirm 校验的是 `minimumCreditCeiling`，两者并不总是相等
/// （活动价 / 按秒计费的四舍五入都会让 ×1.1 之后仍然偏小）。服务端会在
/// `creditConfirmation.minimumCreditCeiling` 里给出真实下限，照着它重试一次即可，
/// 不必让用户看到一句没法自己解决的 "ceiling too low"。
fn confirm_canvas_node(
    executable: &str,
    project_id: &str,
    node_id: &str,
    ceiling: i64,
) -> Result<String, String> {
    let build = |value: i64| {
        canvas_cli_args(&[
            "node",
            "confirm",
            &format!("--node-id={node_id}"),
            &format!("--project-id={project_id}"),
            &format!("--credit-ceiling={value}"),
            "--non-interactive",
            "--yes",
            "--format",
            "json",
        ])
    };

    let (success, output) = spawn_cli_capture(executable, &build(ceiling), CLI_COMMAND_TIMEOUT, &[])?;
    if success {
        return Ok(output);
    }

    // 失败时要原始 JSON 才拿得到 minimumCreditCeiling（信封里 `ok=false` 时
    // `parse_canvas_payload` 会直接把正文换成描述文案，数字就丢了）。
    let minimum = serde_json::from_str::<serde_json::Value>(output.trim())
        .ok()
        .and_then(|value| {
            value
                .pointer("/creditConfirmation/minimumCreditCeiling")
                .and_then(serde_json::Value::as_i64)
        });

    if let Some(minimum) = minimum {
        if minimum > ceiling {
            let (retry_success, retry_output) =
                spawn_cli_capture(executable, &build(minimum), CLI_COMMAND_TIMEOUT, &[])?;
            if retry_success {
                return Ok(retry_output);
            }
            return Err(canvas_cli_failure_reason(&retry_output));
        }
    }

    Err(canvas_cli_failure_reason(&output))
}

/// 提交被拒（`node run`）的英文壳子 → 人话。
///
/// 回执不完整不能判断受理事实，只观察原任务。
fn describe_run_rejection(code: &str) -> Option<&'static str> {
    match code {
        "cli.invalid_service_response" => Some(
            "服务端回应不完整。程序只查询原节点，不自动重新提交；节点为空也不能确认未受理，请核对原提交记录",
        ),
        _ => None,
    }
}

/// 给画布节点起标题。
///
/// 🔴 必须给：`node create image` 的 `--title` 是**纯保存时必填**的（CLI 1.2.1
/// `--help` 原话：「纯保存时必填; 带 --run 时省略则取非空 prompt 摘要」）。
/// 我们这条链路刻意拆成「建节点 → 报价 → 批准 → 运行」，**没有 `--run`**，
/// 所以不传就必炸 `cli.invalid_node_input` / `Provide a non-empty value for this
/// argument.（字段 title）` —— 而且报错发生在建节点这一步，一个积分都没花，
/// 用户只会看到一句跟图片无关的英文。
///
/// 同时「提供时不能为空」：prompt 是空的或全是空白时也得给个兜底，不能传 `--title=`。
/// 上限 512 个 UTF-16 code unit，这里掐到 40 个字符，远低于限制，也够在画布上认出来。
fn canvas_node_title(prompt: &str) -> String {
    const MAX_CHARS: usize = 40;
    // 提示词常带换行（多行场景描述），标题里压成单行，否则画布节点标题栏会被撑开。
    let flattened = prompt.split_whitespace().collect::<Vec<_>>().join(" ");
    let title: String = flattened.chars().take(MAX_CHARS).collect();
    if title.trim().is_empty() {
        "LenTalk 生成".to_string()
    } else {
        title
    }
}

/// 建节点阶段撞上「没有明细的 service.2」时的自动等待（毫秒）。
///
/// `service.2` 有两种：带 `validation.detail` 的是**确定性**错误（提示词超长、音频太短），
/// 等再久也一样；不带明细的几乎都是「参考素材刚上传完，服务端还没把它登记成可引用」——
/// 本地 `resource get` 已经报 success，建节点那一刻仍可能不认。
/// 建节点不扣积分，所以原地等一会儿重试，比把用户打回去手点第二次更合理。
const CANVAS_CREATE_RETRY_WAITS_MS: [u64; 3] = [5_000, 10_000, 20_000];

/// 这次失败是不是「没给字段明细的 service.2」。
///
/// 带明细的（`Use no more than 4000 characters`、`1.463 seconds long`、本地字数拦截）
/// 都算确定性错误，不能靠等解决 —— 重试只会让用户多等半分钟再看到同一句话。
fn canvas_failure_is_bare_service_2(message: &str) -> bool {
    if !message.contains("service.2") {
        return false;
    }
    !message.contains("characters")
        && !message.contains("seconds long")
        && !message.contains("字以内")
        && !message.contains("上限")
}

/// Generic failures are retry candidates only for non-billable node creation.
fn canvas_failure_is_transient_generic(message: &str) -> bool {
    let lowered = message.to_ascii_lowercase();
    lowered.contains("the request could not be completed")
        || lowered.contains("the queue is full")
        || lowered.contains("service.500")
        || lowered.contains("service.503")
}

/// Whether non-billable node creation may retry; never used to replay node run.
fn canvas_failure_is_retryable(message: &str) -> bool {
    // CLI v2 diagnostics are explanatory text, never permission to replay a write.
    if message.contains("CLI 错误码") {
        return false;
    }
    canvas_failure_is_bare_service_2(message) || canvas_failure_is_transient_generic(message)
}

/// 建节点；只有「带参考素材 + 无明细 service.2」才等待重试。
///
/// ⚠️ 理论上重试可能留下一个空的重复节点（首次其实建成了、只是回执丢了）。
/// 相比「让用户手点一次等十几秒」，这个代价可以接受：空节点在画布上无害，也不会扣积分。
fn create_canvas_node_with_retry(
    executable: &str,
    create_args: &[String],
    _has_references: bool,
    cancel: Option<&Arc<AtomicBool>>,
) -> Result<String, String> {
    // 建节点不花钱：即使没有参考素材， transient 5xx/限流也值得重试。
    let attempts = CANVAS_CREATE_RETRY_WAITS_MS.len() + 1;
    let mut last_error = String::new();
    for attempt in 0..attempts {
        if let Some(flag) = cancel {
            ensure_local_cli_not_canceled(flag)?;
        }
        match run_canvas_cli(executable, create_args) {
            Ok(output) => return Ok(output),
            Err(error) => {
                last_error = error;
                let retryable = canvas_failure_is_retryable(&last_error);
                if !retryable || attempt + 1 >= attempts {
                    break;
                }
                let wait = CANVAS_CREATE_RETRY_WAITS_MS[attempt.min(CANVAS_CREATE_RETRY_WAITS_MS.len() - 1)];
                std::thread::sleep(Duration::from_millis(wait));
            }
        }
    }
    Err(last_error)
}

/// Submit exactly once. Preserve any error while observing the original node.
fn submit_canvas_node_run(
    executable: &str,
    run_args: &[String],
    cancel: Option<&Arc<AtomicBool>>,
) -> Result<Option<String>, String> {
    if let Some(flag) = cancel {
        ensure_local_cli_not_canceled(flag)?;
    }
    Ok(super::jimeng_canvas_submission::submit_once(|| {
        run_canvas_cli(executable, run_args).and_then(|output| {
            parse_canvas_payload(&output)?;
            Ok(output)
        })
    }))
}

/// 节点读取的传输重试：成功后补查节点时不能一次超时就把已扣费结果判死。
const CANVAS_NODE_READ_BACKOFF_SECS: [u64; 2] = [2, 5];
const CLI_NODE_READ_TIMEOUT: Duration = Duration::from_secs(60);

struct CanvasRunOutcome {
    node_id: String,
    quoted: Option<f64>,
    /// 轮询到 success 时的完整 `node show` 视图，供调用方直接取 resourceId。
    node_data: serde_json::Value,
}

fn show_canvas_node_with_retry(
    executable: &str,
    project_id: &str,
    node_id: &str,
) -> Result<serde_json::Value, String> {
    show_canvas_node_with_policy(
        || {
            let output = run_canvas_cli_with_timeout(
                executable,
                &canvas_cli_args(&[
                    "node",
                    "show",
                    &format!("--project-id={project_id}"),
                    &format!("--node-id={node_id}"),
                    "--format",
                    "json",
                ]),
                CLI_NODE_READ_TIMEOUT,
            )?;
            parse_canvas_payload(&output)
        },
        &CANVAS_NODE_READ_BACKOFF_SECS,
        project_id,
        node_id,
    )
}

fn show_canvas_node_with_policy<F>(
    mut run: F,
    backoffs: &[u64],
    project_id: &str,
    node_id: &str,
) -> Result<serde_json::Value, String>
where
    F: FnMut() -> Result<serde_json::Value, String>,
{
    let attempts = backoffs.len() + 1;
    for attempt in 0..attempts {
        match run() {
            Ok(data) => return Ok(data),
            Err(reason) if is_canvas_transport_reason(&reason) && attempt + 1 < attempts => {
                let wait = backoffs[attempt];
                eprintln!(
                    "即梦画布读取节点 {node_id} 第 {} 次传输失败，{wait} 秒后重试：{reason}",
                    attempt + 1
                );
                if wait > 0 {
                    thread::sleep(Duration::from_secs(wait));
                }
            }
            Err(reason) if is_canvas_transport_reason(&reason) => {
                return Err(canvas_orphan_node_message(project_id, node_id, &reason));
            }
            Err(error) => return Err(error),
        }
    }
    unreachable!("attempts 至少为 1")
}

fn create_quote_confirm_run(
    executable: &str,
    project_id: &str,
    node_kind: &str,
    title: &str,
    content_args: &[String],
    cancel: Option<&Arc<AtomicBool>>,
    mut receipt: Option<&mut super::jimeng_canvas_submission::VideoReceipt>,
) -> Result<CanvasRunOutcome, String> {
    // 1) 建节点(不触发生成)
    // `--title` 必带：纯保存（不带 --run）时 CLI 要求非空标题，见 `canvas_node_title`。
    let mut create_args = vec![
        "node".to_string(),
        "create".to_string(),
        node_kind.to_string(),
        format!("--project-id={project_id}"),
        format!("--title={title}"),
        "--format".to_string(),
        "json".to_string(),
    ];
    create_args.extend(content_args.iter().cloned());
    // 参考素材刚上传完时，服务端可能还不认这些 `res:<id>`，会回一句没有明细的 service.2。
    // 建节点不扣积分，这里原地等一会儿重试，别让用户手动再点一遍。
    let has_references = content_args.iter().any(|argument| argument.starts_with("--ref="));
    let created = create_canvas_node_with_retry(executable, &create_args, has_references, cancel)?;
    let created_data = parse_canvas_payload(&created)?;
    let node_id = find_json_string_field(&created_data, "nodeId")
        .ok_or_else(|| "即梦画布 CLI 建节点后未返回 nodeId".to_string())?;

    // 2) 报价失败时保留真实原因并停止，不能用猜测的积分上限继续提交。
    let quoted = run_canvas_cli(
        executable,
        &canvas_cli_args(&[
            "node",
            "quote",
            &format!("--node-id={node_id}"),
            &format!("--project-id={project_id}"),
            "--format",
            "json",
        ]),
    )?;
    let quoted_data = parse_canvas_payload(&quoted)
        .map_err(|error| format!("{error}\n失败阶段：获取积分报价"))?;
    let quoted = find_json_number_field(&quoted_data, &CANVAS_QUOTE_KEYS);
    if !quoted.is_some_and(|credits| credits.is_finite() && credits >= 0.0) {
        return Err("即梦画布未返回有效积分报价，本次未继续提交生成。\n失败阶段：获取积分报价".into());
    }

    // 3) 按报价批准(留 10% 余量, 服务端报价可能因分辨率微调), 拿短期凭证
    let ceiling = quoted.map(|value| (value * 1.1).ceil() as i64).unwrap_or(2000);
    let confirmed = confirm_canvas_node(executable, project_id, &node_id, ceiling)
        .map_err(|error| format!("{error}\n失败阶段：确认积分上限"))?;
    let confirmed_data = parse_canvas_payload(&confirmed)?;
    let credit_token = find_json_string_field(&confirmed_data, "creditConfirmationToken")
        .or_else(|| find_json_string_field(&confirmed_data, "token"));

    // 4) 提交运行
    // 建节点和报价都不花钱，`node run` 才是扣积分的那一步 —— 在这里再查一次：
    // 用户在上传素材 / 等报价的几十秒里点了取消，就到此为止，一个积分都不扣。
    if let Some(flag) = cancel {
        ensure_local_cli_not_canceled(flag)?;
    }
    let mut run_args = vec![
        "node".to_string(),
        "run".to_string(),
        format!("--node-id={node_id}"),
        format!("--project-id={project_id}"),
        "--non-interactive".to_string(),
        "--yes".to_string(),
        "--format".to_string(),
        "json".to_string(),
    ];
    // Freeze the identity before the first billable command. Never mint a new
    // submit ID after a timeout, empty node state, or an incomplete receipt.
    let submit_id = Uuid::new_v4().to_string();
    run_args.push(format!("--submit-id={submit_id}"));
    if let Some(receipt) = receipt.as_mut() {
        receipt.record_run(&node_id, &submit_id)?;
    }
    if let Some(token) = &credit_token {
        run_args.push(format!("--credit-token={token}"));
    }
    let run_error = submit_canvas_node_run(executable, &run_args, cancel)?;

    // 5) 等终态: 直接轮询 `node show` 读 status。
    // Keep the existing read-only node polling for resource lookup. The frozen
    // submit ID remains available for operation status recovery on any failure.
    let deadline = std::time::Instant::now() + CLI_TASK_TIMEOUT;
    // 轮询期间的传输失败不能当终态：一次网络抖动就把已经扣过费、很可能已经生成好的任务判死，
    // 代价完全不对等。连续失败到上限才放弃，且放弃时把 nodeId 与手工取回命令一起给出去。
    const MAX_TRANSPORT_STREAK: usize = 6;
    const TRANSPORT_BACKOFF_SECS: [u64; MAX_TRANSPORT_STREAK] = [2, 5, 10, 20, 30, 30];
    let mut transport_streak = 0usize;
    // A long-empty node after a lost receipt remains unknown, never retryable.
    let mut empty_streak_with_run_error = 0usize;
    let final_node_data = loop {
        let show = match run_canvas_cli(
            executable,
            &canvas_cli_args(&[
                "node",
                "show",
                &format!("--project-id={project_id}"),
                &format!("--node-id={node_id}"),
                "--format",
                "json",
            ]),
        ) {
            Ok(output) => {
                transport_streak = 0;
                output
            }
            Err(reason) if is_canvas_transport_reason(&reason) => {
                transport_streak += 1;
                if transport_streak >= MAX_TRANSPORT_STREAK
                    || std::time::Instant::now() >= deadline
                {
                    return Err(canvas_orphan_node_message(project_id, &node_id, &reason));
                }
                let wait = TRANSPORT_BACKOFF_SECS[transport_streak - 1];
                eprintln!(
                    "即梦画布轮询第 {transport_streak} 次传输失败，{wait} 秒后重试：{reason}"
                );
                std::thread::sleep(Duration::from_secs(wait));
                continue;
            }
            Err(error) => return Err(error),
        };
        let data = parse_canvas_payload(&show)?;
        let status = find_json_string_field(&data, "status")
            .unwrap_or_default()
            .to_lowercase();
        match status.as_str() {
            "success" => break data,
            "failed" | "canceled" | "cancelled" => {
                // 失败原因通常在节点的 error 字段里, 原样带回比只说「失败」有用。
                //
                // 但**内容审核失败是个例外**: CLI 的 `node show` 只给 `errorCode`,
                // 一个字的文本都不给（2026-10-28 实测:
                // `resources[0] = {status:"failed", errorCode:20110}`，全 JSON 里没有
                // message / errorMessage / reason / audit 任何一项）。这种情况下再说
                // 「未返回失败原因」等于什么都没说 —— 把码带出来, 用户至少能去平台网页对号。
                let detail = find_json_string_field(&data, "errorMessage")
                    .or_else(|| find_json_string_field(&data, "error"))
                    .or_else(|| find_json_string_field(&data, "message"))
                    .unwrap_or_else(|| match find_json_number_field(&data, &["errorCode"]) {
                        Some(code) => describe_canvas_error_code(code as i64),
                        None => "未返回失败原因".to_string(),
                    });
                return Err(format!(
                    "即梦画布 CLI 节点 {node_id} 生成失败: {detail}\
                     （可在即梦画布网页端查看该节点, 或 dreamina-canvas node show --node-id={node_id}）"
                ));
            }
            _ => {}
        }

        // Stop with the original identity; eventual node state cannot prove non-acceptance.
        if status == "empty" && run_error.is_some() {
            empty_streak_with_run_error += 1;
            if empty_streak_with_run_error >= 12 {
                let reason = run_error.as_deref().unwrap_or("未知原因");
                return Err(format!(
                    "即梦画布节点 {node_id} 提交后尚未观察到生成，当前提交结果未知。\
                     提交报错：{reason}\n未自动重发。请先核对原任务与积分记录，勿直接重新生成。\n\
                     projectId={project_id}\nsubmitId={submit_id}\n\
                     只读查询：dreamina-canvas operation status {submit_id} --project-id={project_id}"
                ));
            }
        } else if status != "empty" {
            empty_streak_with_run_error = 0;
        }

        if std::time::Instant::now() >= deadline {
            return Err(format!(
                "即梦画布 CLI 节点 {node_id} 等待超时（当前状态 {status}）。\
                 任务可能仍在服务端运行，未重新提交。\nsubmitId={submit_id}\n\
                 只读查询：dreamina-canvas operation status {submit_id} --project-id={project_id}"
            ));
        }
        std::thread::sleep(std::time::Duration::from_secs(5));
    };

    Ok(CanvasRunOutcome {
        node_id,
        quoted,
        node_data: final_node_data,
    })
}

/// 即梦 CLI 的账户积分。
///
/// CLI 1.5.x 把 `user_credit` 换成了 `auth account`（响应包在 `data` 里、字段改成 camelCase），
/// 这里先试新命令、失败再回退旧命令，兼容用户机器上没升级的旧 CLI。
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct JimengCliCredit {
    /// 剩余积分总数。
    pub total_credit: f64,
    /// 会员等级(如 maestro), 未登录或字段缺失时为 None。
    pub vip_level: Option<String>,
    /// 当前登录用户的 ID(v1.4.21+ 才返回)。
    /// 切号后靠它才能确认「现在到底是哪个账号」—— CLI 拿不到昵称, ID 是唯一可靠标识。
    pub user_id: Option<String>,
    pub user_name: Option<String>,
}

/// CLI 输出里除 JSON 外还常夹带日志行, 取第一个 `{` 到最后一个 `}` 之间的部分。
pub(crate) fn extract_json_object(output: &str) -> Option<&str> {
    let start = output.find('{')?;
    let end = output.rfind('}')?;
    (end > start).then(|| &output[start..=end])
}

/// 查询即梦 CLI 剩余积分(设置页「即梦 CLI」面板展示)。
#[tauri::command]
pub async fn jimeng_cli_credit(executable: String) -> Result<JimengCliCredit, String> {
    let executable = executable.trim().to_string();
    if executable.is_empty() {
        return Err("请先在「设置 - 密钥 - 即梦 CLI」中填写 CLI 可执行命令".to_string());
    }
    let output = tokio::task::spawn_blocking(move || {
        // 新版优先；失败（旧 CLI 不认识 auth account）回退 user_credit。
        match run_cli(&executable, &["auth".to_string(), "account".to_string()]) {
            Ok(output) => Ok(output),
            Err(_) => run_cli(&executable, &["user_credit".to_string()]),
        }
    })
    .await
    .map_err(|error| format!("即梦 CLI 积分查询中断: {error}"))??;

    let payload: serde_json::Value =
        serde_json::from_str(extract_json_object(&output).ok_or_else(|| {
            // 未登录时 CLI 会直接打印错误文案, 原样带回去比"解析失败"更有用。
            format!("即梦 CLI 未返回积分信息: {}", output.trim())
        })?)
        .map_err(|_| "即梦 CLI 返回的积分信息无法解析".to_string())?;

    // 新版 `auth account` 把所有字段包在 `data` 信封里；旧版 `user_credit` 是平铺的。
    let credit_data = payload.get("data").unwrap_or(&payload);
    let num = |value: Option<&serde_json::Value>| -> Option<f64> {
        match value {
            Some(serde_json::Value::Number(number)) => number.as_f64(),
            Some(serde_json::Value::String(text)) => text.trim().parse::<f64>().ok(),
            _ => None,
        }
    };
    // 新版字段 availableCredits / available；旧版 total_credit。
    let total_credit = num(credit_data.get("availableCredits"))
        .or_else(|| num(credit_data.get("available")))
        .or_else(|| num(credit_data.get("total_credit")))
        .or_else(|| num(payload.get("total_credit")))
        .ok_or_else(|| "即梦 CLI 未返回积分字段".to_string())?;
    let vip_level = credit_data
        .get("vipLevel")
        .or_else(|| credit_data.get("vip_level"))
        .and_then(serde_json::Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string);
    // user_id 可能是数字(超出 i64, 按字符串取), 昵称常常是空串。
    let read_string = |value: Option<&serde_json::Value>| -> Option<String> {
        match value {
            Some(serde_json::Value::Number(number)) => Some(number.to_string()),
            Some(serde_json::Value::String(text)) => {
                let trimmed = text.trim();
                (!trimmed.is_empty()).then(|| trimmed.to_string())
            }
            _ => None,
        }
    };
    let user_id = read_string(credit_data.get("userId"))
        .or_else(|| read_string(credit_data.get("user_id")));
    let user_name = read_string(credit_data.get("displayName"))
        .or_else(|| read_string(credit_data.get("user_name")));
    Ok(JimengCliCredit {
        total_credit,
        vip_level,
        user_id,
        user_name,
    })
}

// ---------------------------------------------------------------------------
// 自动检测与自动安装（仅 Windows；失败不致命，只写用户目录）
// ---------------------------------------------------------------------------

/// 检测结果（内部结构，来源字段供日志/调试使用）。
struct ExecutableDetection {
    found: bool,
    resolved_path: Option<String>,
    source: String,
    candidate_paths: Vec<String>,
}

/// 与 `resolve_executable` 相同的解析顺序（绝对路径 → PATH → 常见安装目录），
/// 但返回结构化结果而不抛错，供启动自动检测与自动安装后的复检使用。
/// 保持 `resolve_executable` 现有行为与错误文案不变。
fn detect_executable(requested: &str) -> ExecutableDetection {
    let trimmed = requested.trim().trim_matches(['"', '\'']);
    if trimmed.is_empty() {
        return ExecutableDetection {
            found: false,
            resolved_path: None,
            source: "none".to_string(),
            candidate_paths: Vec::new(),
        };
    }
    let expanded = expand_windows_path(trimmed);
    if Path::new(&expanded).is_absolute() || expanded.contains('/') || expanded.contains('\\') {
        if Path::new(&expanded).is_file() {
            return ExecutableDetection {
                found: true,
                resolved_path: Some(expanded),
                source: "settings-absolute".to_string(),
                candidate_paths: Vec::new(),
            };
        }
        return ExecutableDetection {
            found: false,
            resolved_path: None,
            source: "none".to_string(),
            candidate_paths: Vec::new(),
        };
    }
    if let Some(found) = find_in_path(&expanded) {
        return ExecutableDetection {
            found: true,
            resolved_path: Some(found),
            source: "settings-command-path".to_string(),
            candidate_paths: Vec::new(),
        };
    }
    let candidates = common_locations(&expanded);
    for candidate in &candidates {
        if Path::new(candidate).is_file() {
            return ExecutableDetection {
                found: true,
                resolved_path: Some(candidate.clone()),
                source: "settings-command-common".to_string(),
                candidate_paths: candidates,
            };
        }
    }
    ExecutableDetection {
        found: false,
        resolved_path: None,
        source: "none".to_string(),
        candidate_paths: candidates,
    }
}

#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct JimengCliDetectResult {
    pub found: bool,
    pub resolved_path: Option<String>,
    pub source: String,
    pub candidate_paths: Vec<String>,
}

/// 检测本机是否安装即梦 CLI。
/// - executable 为空时按默认命令 `dreamina` 检测；
/// - 只读探测，不修改任何文件、不写注册表、不启动安装。
#[tauri::command]
pub async fn jimeng_cli_detect(executable: Option<String>) -> Result<JimengCliDetectResult, String> {
    let requested = executable
        .unwrap_or_default()
        .trim()
        .to_string();
    let requested = if requested.is_empty() {
        "dreamina".to_string()
    } else {
        requested
    };
    let detection = detect_executable(&requested);
    Ok(JimengCliDetectResult {
        found: detection.found,
        resolved_path: detection.resolved_path,
        source: detection.source,
        candidate_paths: detection.candidate_paths,
    })
}

#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct JimengCliInstallResult {
    pub success: bool,
    pub installed: bool,
    pub resolved_path: Option<String>,
    pub message: String,
}

/// 官方安装脚本（https://jimeng.jianying.com/cli）支持的平台。
/// 每个变体对应脚本 `detect_platform()` 里的一组 `PLATFORM` / `DOWNLOAD_FILE`，
/// 从而保证「识别系统」这件事与官方脚本口径完全一致。
///
/// 这张表是全平台描述性的：任一编译目标只会构造其中一个变体，
/// 其余变体仍要保留给 match / 单测，所以整体允许 dead_code。
#[allow(dead_code)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum JimengCliPlatform {
    WindowsAmd64,
    DarwinAmd64,
    DarwinArm64,
    LinuxAmd64,
    LinuxArm64,
}

impl JimengCliPlatform {
    /// 识别当前运行平台；不支持的平台返回 None，由调用方给出可读提示。
    fn detect() -> Option<Self> {
        #[cfg(target_os = "windows")]
        {
            return Some(Self::WindowsAmd64);
        }
        #[cfg(target_os = "macos")]
        {
            return Some(if macos_is_apple_silicon() {
                Self::DarwinArm64
            } else {
                Self::DarwinAmd64
            });
        }
        #[cfg(target_os = "linux")]
        {
            return Some(if cfg!(target_arch = "aarch64") {
                Self::LinuxArm64
            } else {
                Self::LinuxAmd64
            });
        }
        #[allow(unreachable_code)]
        None
    }

    /// 官方二进制文件名（与脚本 `DOWNLOAD_FILE` 逐字一致）。
    fn download_file(self) -> &'static str {
        match self {
            Self::WindowsAmd64 => "dreamina_cli_windows_amd64.exe",
            Self::DarwinAmd64 => "dreamina_cli_darwin_amd64",
            Self::DarwinArm64 => "dreamina_cli_darwin_arm64",
            Self::LinuxAmd64 => "dreamina_cli_linux_amd64",
            Self::LinuxArm64 => "dreamina_cli_linux_arm64",
        }
    }

    /// 落地后的文件名：只有 Windows 需要 `.exe` 后缀才能被直接执行。
    fn binary_name(self) -> &'static str {
        if self.is_windows() {
            "dreamina.exe"
        } else {
            "dreamina"
        }
    }

    /// 临时文件后缀，与落地文件名保持同一约定。
    fn binary_suffix(self) -> &'static str {
        if self.is_windows() {
            ".exe"
        } else {
            ""
        }
    }

    fn is_windows(self) -> bool {
        matches!(self, Self::WindowsAmd64)
    }

    /// 人类可读的平台名，用于安装结果与失败提示。
    fn label(self) -> &'static str {
        match self {
            Self::WindowsAmd64 => "Windows (x64)",
            Self::DarwinArm64 => "macOS (Apple 芯片)",
            Self::DarwinAmd64 => "macOS (Intel)",
            Self::LinuxAmd64 => "Linux (x64)",
            Self::LinuxArm64 => "Linux (arm64)",
        }
    }
}

/// 判定是否为 Apple 芯片。
/// Rosetta 下 `uname -m` 会谎报 `x86_64`，而 `sysctl -n hw.optional.arm64`
/// 在 Apple Silicon 上始终返回 1，所以优先用它；探测失败时退回编译目标架构。
#[cfg(target_os = "macos")]
fn macos_is_apple_silicon() -> bool {
    match Command::new("sysctl")
        .args(["-n", "hw.optional.arm64"])
        .stdin(Stdio::null())
        .output()
    {
        Ok(output) if output.status.success() => {
            String::from_utf8_lossy(&output.stdout).trim() == "1"
        }
        _ => cfg!(target_arch = "aarch64"),
    }
}

/// 安装目录：Windows 沿用官方安装器的 `%USERPROFILE%\bin`，
/// macOS/Linux 与官方脚本一致用 `~/.local/bin`。
/// 两者都已经在 `common_locations` 的首批候选里，所以装完立刻能被探测到。
fn install_bin_dir(home: &Path, platform: JimengCliPlatform) -> PathBuf {
    if platform.is_windows() {
        home.join("bin")
    } else {
        home.join(".local").join("bin")
    }
}

/// 自动安装即梦 CLI（自动识别 Windows / macOS / Linux，与官方安装脚本同源）：
/// 1. 已安装 → 直接返回 installed=false（不重复安装）；
/// 2. 按当前平台下载官方二进制（Windows → `%USERPROFILE%\bin\dreamina.exe`；
///    macOS/Linux → `~/.local/bin/dreamina`），Unix 下补可执行位并清 quarantine；
/// 3. 尽力补齐 `~/.dreamina_cli` 下的 SKILL.md / version.json（失败不阻塞）；
/// 4. 把安装目录写进用户 PATH（Windows 用户级环境变量 / Unix shell 启动文件，失败不阻塞）；
/// 5. 复检；所有失败路径均返回可读 message，不向上抛致命错误。
#[tauri::command]
pub async fn jimeng_cli_install() -> Result<JimengCliInstallResult, String> {
    tokio::task::spawn_blocking(jimeng_cli_install_blocking)
        .await
        .map_err(|error| format!("即梦 CLI 自动安装任务中断: {error}"))?
}

fn jimeng_cli_install_blocking() -> Result<JimengCliInstallResult, String> {
    let Some(platform) = JimengCliPlatform::detect() else {
        return Ok(JimengCliInstallResult {
            success: false,
            installed: false,
            resolved_path: None,
            message: format!(
                "当前系统（{}）暂不支持自动安装即梦 CLI，请参考 docs/jimeng-cli-guide.md 手动安装",
                std::env::consts::OS
            ),
        });
    };

    let detection = detect_executable("dreamina");
    if detection.found {
        return Ok(JimengCliInstallResult {
            success: true,
            installed: false,
            resolved_path: detection.resolved_path,
            message: "已检测到即梦 CLI，无需重复安装".to_string(),
        });
    }

    let home = current_user_home().ok_or_else(|| {
        format!(
            "无法定位用户主目录，请手动安装即梦 CLI（{}）",
            platform.label()
        )
    })?;
    let bin_dir = install_bin_dir(&home, platform);
    let binary_path = bin_dir.join(platform.binary_name());
    fs::create_dir_all(&bin_dir)
        .map_err(|error| format!("无法创建安装目录 {}: {error}", bin_dir.display()))?;

    let curl = find_curl().ok_or_else(|| {
        format!(
            "未找到 curl，无法下载即梦 CLI（{}），请手动安装",
            platform.label()
        )
    })?;

    let binary_url = format!("{JIMENG_CLI_DOWNLOAD_BASE}/{}", platform.download_file());
    let tmp_path = std::env::temp_dir().join(format!(
        "lentalk-jimeng-install-{}{}",
        Uuid::new_v4(),
        platform.binary_suffix()
    ));
    download_with_curl(&curl, &binary_url, &tmp_path).map_err(|error| {
        let _ = fs::remove_file(&tmp_path);
        error
    })?;
    let size = fs::metadata(&tmp_path).map(|meta| meta.len()).unwrap_or(0);
    if size < JIMENG_CLI_MIN_BINARY_BYTES {
        let _ = fs::remove_file(&tmp_path);
        return Ok(JimengCliInstallResult {
            success: false,
            installed: false,
            resolved_path: None,
            message: format!(
                "下载的即梦 CLI 文件异常（{}，仅 {size} 字节），安装中止，请手动安装",
                platform.label()
            ),
        });
    }
    if binary_path.exists() {
        // 只覆盖本次自动安装写入的目标文件；绝不触碰用户手动配置的其它路径。
        let _ = fs::remove_file(&binary_path);
    }
    fs::rename(&tmp_path, &binary_path)
        .or_else(|_| fs::copy(&tmp_path, &binary_path).map(|_| ()))
        .map_err(|error| {
            let _ = fs::remove_file(&tmp_path);
            format!("无法写入安装目录 {}: {error}", binary_path.display())
        })?;
    let _ = fs::remove_file(&tmp_path);

    // Unix 下 curl 落盘的二进制没有可执行位，且 macOS 可能带上隔离属性，
    // 缺失会让后续 `Command::new(dreamina)` 报 "Permission denied"/"已损坏"。
    #[cfg(unix)]
    {
        if let Err(error) = make_unix_executable(&binary_path) {
            return Ok(JimengCliInstallResult {
                success: false,
                installed: false,
                resolved_path: None,
                message: format!(
                    "已下载即梦 CLI 但无法设置可执行权限（{error}），请手动执行 chmod +x {}",
                    binary_path.display()
                ),
            });
        }
        clear_macos_quarantine(&binary_path);
    }

    let mut warnings: Vec<String> = Vec::new();
    let dot_dir = home.join(".dreamina_cli");
    let skill_dir = dot_dir.join("dreamina");
    let _ = fs::create_dir_all(&skill_dir);
    if let Err(error) = download_with_curl(
        &curl,
        &format!("{JIMENG_CLI_DOWNLOAD_BASE}/SKILL.md"),
        &skill_dir.join("SKILL.md"),
    ) {
        warnings.push(format!("SKILL.md 下载失败: {error}"));
    }
    if let Err(error) = download_with_curl(
        &curl,
        JIMENG_CLI_VERSION_URL,
        &dot_dir.join("version.json"),
    ) {
        warnings.push(format!("version.json 下载失败: {error}"));
    }
    if let Err(error) = ensure_user_path(&bin_dir) {
        warnings.push(format!("写入用户 PATH 失败（不影响本软件直接使用）: {error}"));
    }

    let detection = detect_executable("dreamina");
    let suffix = if warnings.is_empty() {
        String::new()
    } else {
        format!("（{}）", warnings.join("；"))
    };
    match detection.resolved_path {
        Some(path) => {
            let message = format!("即梦 CLI 安装完成：{path}{suffix}");
            Ok(JimengCliInstallResult {
                success: true,
                installed: true,
                resolved_path: Some(path),
                message,
            })
        }
        None => Ok(JimengCliInstallResult {
            success: false,
            installed: false,
            resolved_path: None,
            message: format!(
                "安装后仍未检测到即梦 CLI（{}），请参考 docs/jimeng-cli-guide.md 手动安装{suffix}",
                platform.label()
            ),
        }),
    }
}

/// 官方 version.json 的内容（`{"version":"1.4.22","release_date":"...","release_notes":"..."}`）。
#[derive(Debug, Clone, Default)]
struct CliRelease {
    version: String,
    release_date: String,
    release_notes: String,
}

/// 「检查更新」的结果：只读，不动磁盘。
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct JimengCliUpgradeStatus {
    pub supported: bool,
    pub current_version: String,
    pub latest_version: String,
    pub release_date: String,
    pub release_notes: String,
    pub target_path: Option<String>,
    pub up_to_date: bool,
    pub message: String,
}

/// 「升级」的结果：`backup_path` 非空时用户可自行回滚。
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct JimengCliUpgradeResult {
    pub success: bool,
    pub updated: bool,
    pub previous_version: String,
    pub current_version: String,
    pub latest_version: String,
    pub resolved_path: Option<String>,
    pub backup_path: Option<String>,
    pub message: String,
}

/// 读官方 version.json。国内 CDN，直连即可（不走系统代理更快）。
fn fetch_cli_release(curl: &Path) -> Result<CliRelease, String> {
    let output = Command::new(curl)
        .args(["-fsSL", "--max-time", "20", JIMENG_CLI_VERSION_URL])
        .stdin(Stdio::null())
        .output()
        .map_err(|error| format!("无法启动 curl 检查更新: {error}"))?;
    if !output.status.success() {
        return Err(format!(
            "检查更新失败（HTTP 错误），请稍后重试；也可访问 {JIMENG_CLI_VERSION_URL} 手动查看"
        ));
    }
    let raw = String::from_utf8_lossy(&output.stdout);
    let value: serde_json::Value = serde_json::from_str(raw.trim())
        .map_err(|error| format!("版本信息格式异常: {error}"))?;
    let version = value
        .get("version")
        .and_then(serde_json::Value::as_str)
        .unwrap_or_default()
        .trim()
        .to_string();
    if version.is_empty() {
        return Err("版本信息里没有 version 字段，请稍后重试".to_string());
    }
    let text = |key: &str| {
        value
            .get(key)
            .and_then(serde_json::Value::as_str)
            .unwrap_or_default()
            .trim()
            .to_string()
    };
    Ok(CliRelease {
        version,
        release_date: text("release_date"),
        release_notes: text("release_notes"),
    })
}

/// 把 `1.4.22` / `v1.4.22` 拆成数字段，用于比较。
fn version_segments(value: &str) -> Vec<u64> {
    value
        .split(|character: char| !character.is_ascii_digit())
        .filter(|part| !part.is_empty())
        .filter_map(|part| part.parse::<u64>().ok())
        .collect()
}

/// `candidate` 是否比 `current` 新。段数不同按缺少的段为 0 处理。
fn is_newer_version(candidate: &str, current: &str) -> bool {
    let left = version_segments(candidate);
    let right = version_segments(current);
    for index in 0..left.len().max(right.len()) {
        let a = left.get(index).copied().unwrap_or(0);
        let b = right.get(index).copied().unwrap_or(0);
        if a != b {
            return a > b;
        }
    }
    false
}

/// 起一次 CLI 读自己报的版本。读不到返回空串（调用方据此判定「未知」）。
fn read_cli_version(executable: &str) -> String {
    let Ok((_, raw)) = spawn_cli_capture(
        executable,
        &["version".to_string()],
        Duration::from_secs(90),
        &[],
    ) else {
        return String::new();
    };
    serde_json::from_str::<serde_json::Value>(raw.trim())
        .ok()
        .and_then(|value| {
            value
                .get("version")
                .and_then(serde_json::Value::as_str)
                .map(str::to_string)
        })
        .unwrap_or_default()
}

/// 升级要覆盖的文件：优先设置里那个可执行命令能解析出的真实路径（可能是用户自己
/// 用包管理器装的），解析不到才落到官方安装目录。
fn upgrade_target_path(requested: &str, platform: JimengCliPlatform) -> Option<PathBuf> {
    let trimmed = requested.trim().trim_matches(['"', '\'']);
    if !trimmed.is_empty() {
        if let Some(path) = detect_executable(trimmed).resolved_path {
            let candidate = PathBuf::from(path);
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }
    current_user_home().map(|home| {
        install_bin_dir(&home, platform).join(platform.binary_name())
    })
}

fn upgrade_command_name(target: &Path) -> String {
    target.to_string_lossy().to_string()
}

/// 检查更新：拉 version.json + 让 CLI 自报版本。只读，不落盘。
#[tauri::command]
pub async fn jimeng_cli_upgrade_check(
    executable: Option<String>,
) -> Result<JimengCliUpgradeStatus, String> {
    tokio::task::spawn_blocking(move || jimeng_cli_upgrade_check_blocking(executable))
        .await
        .map_err(|error| format!("检查即梦 CLI 更新任务中断: {error}"))?
}

fn jimeng_cli_upgrade_check_blocking(
    executable: Option<String>,
) -> Result<JimengCliUpgradeStatus, String> {
    let Some(platform) = JimengCliPlatform::detect() else {
        return Ok(JimengCliUpgradeStatus {
            supported: false,
            current_version: String::new(),
            latest_version: String::new(),
            release_date: String::new(),
            release_notes: String::new(),
            target_path: None,
            up_to_date: false,
            message: format!(
                "当前系统（{}）暂不支持自动升级即梦 CLI，请参考 docs/jimeng-cli-guide.md 手动更新",
                std::env::consts::OS
            ),
        });
    };
    let curl = find_curl().ok_or_else(|| "未找到 curl，无法检查更新".to_string())?;
    let requested = executable.unwrap_or_default();
    let requested = requested.trim().to_string();
    let requested = if requested.is_empty() {
        "dreamina".to_string()
    } else {
        requested
    };
    let target = upgrade_target_path(&requested, platform);
    let release = fetch_cli_release(&curl)?;

    let current_version = if detect_executable(&requested).found || target.is_some() {
        read_cli_version(&target.as_deref().map(upgrade_command_name).unwrap_or(requested.clone()))
    } else {
        String::new()
    };
    let up_to_date = !current_version.is_empty() && !is_newer_version(&release.version, &current_version);
    let message = if current_version.is_empty() {
        format!("未读到当前版本，最新版为 v{}", release.version)
    } else if up_to_date {
        format!("已是最新版本 v{current_version}")
    } else {
        format!("当前 v{current_version}，可升级到 v{}", release.version)
    };

    Ok(JimengCliUpgradeStatus {
        supported: true,
        current_version,
        latest_version: release.version,
        release_date: release.release_date,
        release_notes: release.release_notes,
        target_path: target.map(|path| path.to_string_lossy().to_string()),
        up_to_date,
        message,
    })
}

/// 升级到官方最新版：下载 → 备份旧文件 → 替换 → 复检版本。
///
/// 只覆盖当前实际在用的那个二进制（设置里指向的路径优先），备份文件与目标同目录
/// （`dreamina.exe.bak`），失败时可原样拷回。已是最新版则什么都不做。
#[tauri::command]
pub async fn jimeng_cli_upgrade(executable: Option<String>) -> Result<JimengCliUpgradeResult, String> {
    tokio::task::spawn_blocking(move || jimeng_cli_upgrade_blocking(executable))
        .await
        .map_err(|error| format!("升级即梦 CLI 任务中断: {error}"))?
}

fn jimeng_cli_upgrade_blocking(
    executable: Option<String>,
) -> Result<JimengCliUpgradeResult, String> {
    let platform = JimengCliPlatform::detect().ok_or_else(|| {
        format!(
            "当前系统（{}）暂不支持自动升级即梦 CLI，请手动更新",
            std::env::consts::OS
        )
    })?;
    let curl = find_curl().ok_or_else(|| "未找到 curl，无法下载即梦 CLI".to_string())?;
    let requested = executable.unwrap_or_default();
    let requested = requested.trim().to_string();
    let requested = if requested.is_empty() {
        "dreamina".to_string()
    } else {
        requested
    };
    let target = upgrade_target_path(&requested, platform).ok_or_else(|| {
        "无法定位即梦 CLI 的安装位置，请先在设置里填入可执行文件路径".to_string()
    })?;

    let previous_version = if target.is_file() {
        read_cli_version(&upgrade_command_name(&target))
    } else {
        String::new()
    };
    let release = fetch_cli_release(&curl)?;

    if !previous_version.is_empty() && !is_newer_version(&release.version, &previous_version) {
        return Ok(JimengCliUpgradeResult {
            success: true,
            updated: false,
            previous_version: previous_version.clone(),
            current_version: previous_version,
            latest_version: release.version,
            resolved_path: Some(target.to_string_lossy().to_string()),
            backup_path: None,
            message: "已经是最新版本，无需升级".to_string(),
        });
    }

    if let Some(parent) = target.parent() {
        fs::create_dir_all(parent)
            .map_err(|error| format!("无法创建安装目录 {}: {error}", parent.display()))?;
    }

    let binary_url = format!("{JIMENG_CLI_DOWNLOAD_BASE}/{}", platform.download_file());
    let tmp_path = std::env::temp_dir().join(format!(
        "lentalk-jimeng-upgrade-{}{}",
        Uuid::new_v4(),
        platform.binary_suffix()
    ));
    if let Err(error) = download_with_curl(&curl, &binary_url, &tmp_path) {
        let _ = fs::remove_file(&tmp_path);
        return Err(error);
    }
    let size = fs::metadata(&tmp_path).map(|meta| meta.len()).unwrap_or(0);
    if size < JIMENG_CLI_MIN_BINARY_BYTES {
        let _ = fs::remove_file(&tmp_path);
        return Err(format!(
            "下载的文件异常（仅 {size} 字节），已保留原版本未做替换"
        ));
    }

    // 替换：同目录 rename 换位 —— 旧文件挪成 `dreamina.exe.bak`，新文件改名为 target。
    // 不再先 `copy` 备份再 `remove_file(target)`：Windows 上只要还有 CLI 进程
    // （后台型号同步、版本探测、正在生成）占着 exe，删除/覆盖都会失败，
    // 而**重命名运行中的 exe 是允许的**，旧进程继续用改名的文件跑完即可。
    let backup = PathBuf::from(format!("{}.bak", target.to_string_lossy()));
    let had_target = target.is_file();
    if let Err(error) = super::jimeng_update::swap_binary_file(&tmp_path, &target, &backup) {
        let _ = fs::remove_file(&tmp_path);
        return Err(format!("无法替换旧版本：{error}"));
    }
    let backup_path = if had_target { Some(backup) } else { None };

    #[cfg(unix)]
    {
        make_unix_executable(&target)?;
        clear_macos_quarantine(&target);
    }

    let current_version = read_cli_version(&upgrade_command_name(&target));
    let verified = !current_version.is_empty() && !is_newer_version(&release.version, &current_version);
    let message = if verified {
        format!("已升级到 v{current_version}")
    } else if current_version.is_empty() {
        format!("已下载并替换为 v{}，但没能读到新版本号，请重启应用后确认", release.version)
    } else {
        format!(
            "替换完成，但 CLI 自报 v{current_version}（目标 v{}），可能仍有旧进程占用，建议重启应用后重试",
            release.version
        )
    };

    Ok(JimengCliUpgradeResult {
        success: verified,
        updated: true,
        previous_version,
        current_version,
        latest_version: release.version,
        resolved_path: Some(target.to_string_lossy().to_string()),
        backup_path: backup_path.map(|path| path.to_string_lossy().to_string()),
        message,
    })
}

/// 定位 curl：优先系统自带的固定路径，其次当前进程 PATH。
/// Windows 用 `C:\Windows\System32\curl.exe`，macOS/Linux 用 `/usr/bin/curl`
/// —— GUI 应用从 Finder/桌面启动时拿不到登录 shell 的 PATH，直查固定路径最稳。
#[cfg(target_os = "windows")]
fn find_curl() -> Option<PathBuf> {
    let system_curl = PathBuf::from(r"C:\Windows\System32\curl.exe");
    if system_curl.is_file() {
        return Some(system_curl);
    }
    find_in_path("curl").map(PathBuf::from)
}

#[cfg(not(target_os = "windows"))]
fn find_curl() -> Option<PathBuf> {
    let system_curl = PathBuf::from("/usr/bin/curl");
    if system_curl.is_file() {
        return Some(system_curl);
    }
    find_in_path("curl").map(PathBuf::from)
}

/// 用 curl 下载文件到目标路径；失败返回可读错误。
fn download_with_curl(curl: &Path, url: &str, target: &Path) -> Result<(), String> {
    if let Some(parent) = target.parent() {
        fs::create_dir_all(parent)
            .map_err(|error| format!("无法创建下载目录 {}: {error}", parent.display()))?;
    }
    let output = Command::new(curl)
        .args(["-fsSL", url, "-o"])
        .arg(target)
        .output()
        .map_err(|error| format!("无法启动 curl: {error}"))?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        let trimmed = stderr.trim();
        return Err(if trimmed.is_empty() {
            "下载失败（HTTP 错误），请稍后重试或手动安装".to_string()
        } else {
            format!("下载失败: {trimmed}")
        });
    }
    if !target.is_file() {
        return Err("下载失败：未生成目标文件".to_string());
    }
    Ok(())
}

/// Unix 下补可执行位（curl 落盘默认是 0644）。
#[cfg(unix)]
fn make_unix_executable(path: &Path) -> Result<(), String> {
    use std::os::unix::fs::PermissionsExt;
    let metadata = fs::metadata(path)
        .map_err(|error| format!("无法读取 {}: {error}", path.display()))?;
    let mut permissions = metadata.permissions();
    permissions.set_mode(0o755);
    fs::set_permissions(path, permissions)
        .map_err(|error| format!("无法设置可执行权限: {error}"))
}

/// macOS 会记录「从网络下载」的隔离属性，带该属性的二进制首次执行会被 Gatekeeper 拦截。
/// 官方安装脚本同样会在安装后清一次。
#[cfg(target_os = "macos")]
fn clear_macos_quarantine(target: &Path) {
    let _ = Command::new("xattr")
        .args(["-d", "com.apple.quarantine"])
        .arg(target)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();
}

#[cfg(all(unix, not(target_os = "macos")))]
fn clear_macos_quarantine(_target: &Path) {}

/// 把安装目录写入用户 PATH。
/// - Windows：改当前用户 PATH 环境变量（PowerShell，User 级，不触碰系统 PATH）；
/// - macOS/Linux：把 `export PATH="…:$PATH"` 追加到当前 shell 的启动文件。
/// 失败不致命：返回 Err 由调用方转成提示，不影响已完成的安装。
fn ensure_user_path(bin_dir: &Path) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        let dir = bin_dir.to_string_lossy().to_string();
        let escaped = dir.replace('\'', "''");
        let script = format!(
            "$p=[Environment]::GetEnvironmentVariable('Path','User'); \
             if ($p -and ($p -split ';' -contains '{escaped}')) {{ exit 0 }}; \
             $new=if ($p) {{ $p.TrimEnd(';') + ';' + '{escaped}' }} else {{ '{escaped}' }}; \
             [Environment]::SetEnvironmentVariable('Path',$new,'User')"
        );
        let output = Command::new("powershell.exe")
            .args(["-NoProfile", "-NonInteractive", "-Command", &script])
            .creation_flags(CREATE_NO_WINDOW)
            .output()
            .map_err(|error| format!("无法启动 powershell.exe: {error}"))?;
        if output.status.success() {
            return Ok(());
        }
        let stderr = String::from_utf8_lossy(&output.stderr);
        let trimmed = stderr.trim();
        return Err(if trimmed.is_empty() {
            "PowerShell 执行失败".to_string()
        } else {
            trimmed.to_string()
        });
    }

    #[cfg(not(target_os = "windows"))]
    {
        ensure_unix_path(bin_dir)
    }
}

#[cfg(not(target_os = "windows"))]
fn ensure_unix_path(bin_dir: &Path) -> Result<(), String> {
    if let Some(path) = std::env::var_os("PATH") {
        if std::env::split_paths(&path).any(|entry| entry.as_path() == bin_dir) {
            return Ok(());
        }
    }
    let home = current_user_home().ok_or_else(|| "无法定位用户主目录".to_string())?;
    let shell = std::env::var("SHELL").ok();
    let zdotdir = std::env::var("ZDOTDIR").ok();
    let rc_file = pick_unix_rc_file(shell.as_deref(), &home, zdotdir.as_deref());
    let line = format!(
        "export PATH=\"{}:$PATH\"",
        bin_dir.to_string_lossy().replace('"', "\\\"")
    );
    append_line_if_missing(&rc_file, &line).map(|_| ())
}

/// 按官方安装脚本 `pick_unix_rc_file` 的规则挑选启动文件：
/// zsh → `${ZDOTDIR:-$HOME}/.zshrc`；bash → 优先 `.bashrc`（存在，或没有 `.bash_profile` 时）；
/// 其它 shell → `~/.profile`。
///
/// 与官方脚本的唯一差别：`$SHELL` 缺失时不盲写 `~/.profile` —— zsh 不读它，
/// 会出现「脚本说装好了但 `dreamina: command not found`」。macOS 默认 zsh，
/// 所以优先落到已存在的 `~/.zshrc`，否则再退 `~/.profile`。
///
/// 保持平台无关（只用 PathBuf / fs），这样在任意开发机上都有单测覆盖。
#[cfg_attr(target_os = "windows", allow(dead_code))]
fn pick_unix_rc_file(shell: Option<&str>, home: &Path, zdotdir: Option<&str>) -> PathBuf {
    let shell_name = shell
        .map(|value| {
            value
                .rsplit(['/', '\\'])
                .next()
                .unwrap_or(value)
                .trim()
                .to_ascii_lowercase()
        })
        .unwrap_or_default();
    match shell_name.as_str() {
        "zsh" => zdotdir
            .map(PathBuf::from)
            .filter(|path| !path.as_os_str().is_empty())
            .unwrap_or_else(|| home.to_path_buf())
            .join(".zshrc"),
        "bash" => {
            let bashrc = home.join(".bashrc");
            if bashrc.is_file() || !home.join(".bash_profile").is_file() {
                bashrc
            } else {
                home.join(".bash_profile")
            }
        }
        _ => {
            let zshrc = home.join(".zshrc");
            if zshrc.is_file() {
                zshrc
            } else {
                home.join(".profile")
            }
        }
    }
}

/// 向文件追加一行（文件不存在则创建）；已存在完全相同的行时不再重复追加。
/// 返回是否发生了写入。同样保持平台无关，便于在任意开发机上覆盖。
#[cfg_attr(target_os = "windows", allow(dead_code))]
fn append_line_if_missing(file: &Path, line: &str) -> Result<bool, String> {
    if let Some(parent) = file.parent() {
        fs::create_dir_all(parent)
            .map_err(|error| format!("无法创建目录 {}: {error}", parent.display()))?;
    }
    let existing = fs::read_to_string(file).unwrap_or_default();
    if existing.lines().any(|current| current.trim() == line) {
        return Ok(false);
    }
    let mut next = existing;
    if !next.is_empty() && !next.ends_with('\n') {
        next.push('\n');
    }
    next.push_str(line);
    next.push('\n');
    fs::write(file, next).map_err(|error| format!("无法写入 {}: {error}", file.display()))?;
    Ok(true)
}

// ---------------------------------------------------------------------------
// 图片: text2image / image2image(生成与编辑) 与 image_upscale(超清)
// ---------------------------------------------------------------------------

/// 即梦图片支持的画幅枚举(取自 CLI `--help`)。
/// 注意它不含自定义平台用的 5:4 / 4:5, 传了会被 CLI 以严格校验拒绝。
const JIMENG_CLI_IMAGE_ASPECT_RATIOS: [&str; 8] =
    ["21:9", "16:9", "3:2", "4:3", "1:1", "3:4", "2:3", "9:16"];

/// `text2image` 支持的模型版本。
///
/// 这里只是**兜底**白名单：`-h` / 服务端同步都没拿到时用它。`4.8` / `5.0lite` 是
/// 服务端白名单里有、而 `dreamina 1.4.21` 的帮助文本还没写的型号（实测可生成），
/// 所以先记在这里，避免型号同步完成前生成被本地校验拦住。
const JIMENG_CLI_TEXT2IMAGE_VERSIONS: [&str; 11] = [
    "3.0", "3.1", "4.0", "4.1", "4.5", "4.6", "4.7", "4.8", "5.0", "5.0Pro", "5.0lite",
];

/// `image2image` 不支持 3.0 / 3.1(CLI 只列 4.0 及以上)。
const JIMENG_CLI_IMAGE2IMAGE_VERSIONS: [&str; 9] =
    ["4.0", "4.1", "4.5", "4.6", "4.7", "4.8", "5.0", "5.0Pro", "5.0lite"];

/// `image_upscale` 的档位枚举。
const JIMENG_CLI_UPSCALE_RESOLUTIONS: [&str; 3] = ["2k", "4k", "8k"];

/// 与视频一致: 即梦一次最多接受 10 张参考图。
const JIMENG_CLI_MAX_EDIT_IMAGES: usize = 10;

#[derive(Debug, Deserialize)]
pub struct GenerateJimengCliImageRequest {
    pub client_job_id: Option<String>,
    pub executable: String,
    pub prompt: String,
    pub model_version: String,
    pub resolution_type: String,
    pub aspect_ratio: Option<String>,
    pub generate_num: Option<u32>,
    pub reference_images: Option<Vec<String>>,
}

#[derive(Debug, Deserialize)]
pub struct GenerateJimengCliImageUpscaleRequest {
    pub client_job_id: Option<String>,
    pub executable: String,
    pub image: String,
    pub resolution_type: String,
}

/// 文生图 / 图生图: 没有参考图走 `text2image`, 有参考图走 `image2image`。
#[tauri::command]
pub async fn generate_jimeng_cli_image(
    app: AppHandle,
    request: GenerateJimengCliImageRequest,
) -> Result<String, String> {
    tokio::task::spawn_blocking(move || generate_image_blocking(&app, request))
        .await
        .map_err(|error| format!("即梦 CLI 图片任务执行中断: {error}"))?
}

/// 图片超清: 对一段已有图片做 2k / 4k / 8k 超分, 产出新文件而不是覆盖原图。
#[tauri::command]
pub async fn generate_jimeng_cli_image_upscale(
    app: AppHandle,
    request: GenerateJimengCliImageUpscaleRequest,
) -> Result<String, String> {
    tokio::task::spawn_blocking(move || upscale_image_blocking(&app, request))
        .await
        .map_err(|error| format!("即梦 CLI 图片超清任务执行中断: {error}"))?
}

/// 即梦画布 CLI 视频超清（后编辑 `node upscale video`）请求。
///
/// 与图片超清走旧 CLI 的 `image_upscale` 不同，视频超清是新画布 CLI 的后编辑能力，
/// 要求源视频先是画布上的**节点**：本地视频上传到项目资源 → 建成导入视频节点 →
/// 对该节点做 upscale。四款火山模型由服务端目录 `model upscale --kind post_edit --type video`
/// 下发的 `model_name` 枚举决定，前端把标识传进来即可。
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpscaleJimengCanvasVideoRequest {
    #[serde(alias = "client_job_id")]
    pub client_job_id: Option<String>,
    pub executable: String,
    /// 源视频：本地路径 / data URL / asset:// / 公网 URL。
    #[serde(alias = "video_source")]
    pub video_source: String,
    /// 目标分辨率：1080P / 2K / 4K / 6K / 8K。
    pub resolution: String,
    /// 超清模型标识（服务端 `model_name` 枚举），如 `video_upscale_mediakit_professional`。
    /// 省略时用平台默认模型。
    pub model: Option<String>,
    /// 已批准的积分上限；服务端报价高于它时 CLI 会在运行前停止，不会扣费。
    #[serde(alias = "credit_ceiling")]
    pub credit_ceiling: Option<i64>,
}

/// 即梦画布 CLI 视频超清：上传本地视频 → 建成画布节点 → `node upscale video` → 下载产物。
#[tauri::command]
pub async fn upscale_jimeng_canvas_video(
    app: AppHandle,
    request: UpscaleJimengCanvasVideoRequest,
) -> Result<String, String> {
    tokio::task::spawn_blocking(move || upscale_canvas_video_blocking(&app, request))
        .await
        .map_err(|error| format!("即梦画布 CLI 视频超清任务执行中断: {error}"))?
}

/// 视频超清可用的分辨率档（服务端 `model upscale` 目录声明）。
const JIMENG_VIDEO_UPSCALE_RESOLUTIONS: [&str; 5] = ["1080P", "2K", "4K", "6K", "8K"];

fn upscale_canvas_video_blocking(
    app: &AppHandle,
    request: UpscaleJimengCanvasVideoRequest,
) -> Result<String, String> {
    let executable = request.executable.trim().to_string();
    if executable.is_empty() {
        return Err("请先在「设置 - 密钥 - 即梦画布 CLI」中填写可执行命令".to_string());
    }
    let resolution = request.resolution.trim().to_ascii_uppercase();
    if !JIMENG_VIDEO_UPSCALE_RESOLUTIONS.contains(&resolution.as_str()) {
        return Err(format!(
            "即梦画布视频超清仅支持 {}，当前是 {}",
            JIMENG_VIDEO_UPSCALE_RESOLUTIONS.join(" / "),
            resolution
        ));
    }

    let project_id = ensure_canvas_project(&executable)?;
    let run_id = Uuid::new_v4().to_string();
    let cancel = LocalCliCancelGuard::new(request.client_job_id.as_deref());
    let input_dir = std::env::temp_dir().join(format!("lentalk-jimeng-video-upscale-{run_id}"));
    fs::create_dir_all(&input_dir)
        .map_err(|error| format!("无法创建即梦视频超清临时目录: {error}"))?;

    let result = (|| {
        ensure_local_cli_not_canceled(cancel.flag())?;

        // 1) 源视频规整成本地文件（公网 URL 直接作为 source-url 上传也可，但统一走本地路径更简单）。
        let videos = materialize_video_files(std::slice::from_ref(&request.video_source), &input_dir)?;
        let source = videos
            .first()
            .ok_or_else(|| "即梦视频超清需要一段源视频".to_string())?;

        // 2) 上传到画布项目资源，拿到 `res:<id>`。
        ensure_local_cli_not_canceled(cancel.flag())?;
        let resource_ref = upload_canvas_resource(
            &executable,
            &project_id,
            source,
            "video",
            "超清源视频",
        )?;
        let resource_id = resource_ref
            .strip_prefix("res:")
            .unwrap_or(&resource_ref)
            .to_string();

        // 3) 把资源登记成一个导入视频节点（不触发生成），拿到 nodeId。
        //    `--title` 必带：纯保存时 CLI 要求非空标题。
        let create_args = vec![
            "node".to_string(),
            "create".to_string(),
            "video".to_string(),
            format!("--project-id={project_id}"),
            "--title=视频超清源".to_string(),
            format!("--resource-id={resource_id}"),
            "--import-kind=local_upload".to_string(),
            "--format".to_string(),
            "json".to_string(),
        ];
        ensure_local_cli_not_canceled(cancel.flag())?;
        let created = create_canvas_node_with_retry(&executable, &create_args, false, Some(cancel.flag()))?;
        let created_data = parse_canvas_payload(&created)?;
        let source_node_id = find_json_string_field(&created_data, "nodeId")
            .ok_or_else(|| "即梦画布 CLI 建视频节点后未返回 nodeId".to_string())?;

        // 4) `node upscale video` 提交超清。`--wait` 会等待终态；积分上限由前端按目录报价给出。
        //    后编辑是「提交即执行」：这里没有 node run 那套 quote/confirm，ceiling 直接传给 CLI。
        //    --yes 允许非交互批准（Skill：后编辑沿用积分批准流程，凭证隔离到具体操作）。
        let ceiling = request.credit_ceiling.unwrap_or(5000);
        let mut upscale_args = vec![
            "node".to_string(),
            "upscale".to_string(),
            "video".to_string(),
            format!("--node-id={source_node_id}"),
            format!("--project-id={project_id}"),
            format!("--resolution={resolution}"),
            format!("--credit-ceiling={ceiling}"),
            "--wait".to_string(),
            "--non-interactive".to_string(),
            "--yes".to_string(),
            "--format".to_string(),
            "json".to_string(),
        ];
        if let Some(model) = request.model.as_deref().map(str::trim).filter(|value| !value.is_empty()) {
            upscale_args.push(format!("--model={model}"));
        }
        ensure_local_cli_not_canceled(cancel.flag())?;
        let upscaled = run_canvas_cli_with_timeout(&executable, &upscale_args, CLI_TASK_TIMEOUT)?;
        let upscaled_data = parse_canvas_payload(&upscaled)?;
        // 产物节点 id 可能出现在多个键里，逐个尝试。
        let output_node_id = ["nodeId", "outputNodeId", "resultNodeId", "targetNodeId"]
            .iter()
            .find_map(|key| find_json_string_field(&upscaled_data, key))
            .unwrap_or_else(|| source_node_id.clone());

        // 5) 读产物节点视图，取 resourceId 后下载。
        // `node upscale --wait` 已经成功（积分已扣），这里读节点视图不能再因一次 30 秒
        // 超时把超清结果判死；失败时带 nodeId 提示只读查询，不重新提交。
        let show_data =
            show_canvas_node_with_retry(&executable, &project_id, &output_node_id)?;
        let resource_id = find_json_string_field(&show_data, "resourceId").ok_or_else(|| {
            format!(
                "即梦视频超清节点 {output_node_id} 完成但没有产物资源，请到即梦画布网页端确认"
            )
        })?;

        let download_dir = resolve_download_dir(app, &run_id)?;
        let target = download_dir.join(format!("jimeng-upscale-{run_id}.mp4"));
        download_canvas_resource(&executable, &project_id, &resource_id, &target)?;
        if !target.is_file() {
            return Err(format!(
                "视频已超清但本地没有落盘文件（resourceId={resource_id}，期望 {}）",
                target.display()
            ));
        }
        Ok(target.to_string_lossy().to_string())
    })();

    let _ = fs::remove_dir_all(&input_dir);
    result
}

/// LenTalk 侧的分辨率档位是大写(1K / 2K / 4K, 5.0Pro 还有 1.5K),
/// 即梦 CLI 只认小写(`2k` / `1.5k`), 这里统一归一化。
fn normalize_image_resolution(value: &str) -> String {
    value.trim().to_ascii_lowercase()
}

fn validate_image_request(
    model_version: &str,
    resolution_type: &str,
    aspect_ratio: Option<&str>,
    reference_count: usize,
    catalog: Option<&crate::commands::jimeng_catalog::ModelCatalog>,
) -> Result<(), String> {
    // 目录优先：CLI 已登记的型号与档位直接放行，避免新模型被本地白名单拦住。
    if let Some(entry) = catalog.and_then(|catalog| catalog.find(model_version)) {
        if !entry.resolutions.is_empty()
            && !entry
                .resolutions
                .iter()
                .any(|value| value.eq_ignore_ascii_case(resolution_type))
        {
            return Err(format!(
                "{model_version} 不支持 {resolution_type} 分辨率，可选：{}",
                entry.resolutions.join("、")
            ));
        }
        if let Some(ratio) = aspect_ratio {
            if !entry.aspect_ratios.is_empty()
                && !entry
                    .aspect_ratios
                    .iter()
                    .any(|value| value.eq_ignore_ascii_case(ratio))
            {
                return Err(format!(
                    "即梦画布 CLI 的 {model_version} 不支持画幅 {ratio}，可选：{}",
                    entry.aspect_ratios.join("、")
                ));
            }
        }
        return Ok(());
    }

    // 旧 CLI 的型号声明已经跟服务端对齐过（`jimeng_catalog::probe_versions` 从
    // `version should be in [...]` 里读权威清单）。4.8 / 5.0lite 这类「CLI 帮助文本
    // 还没写、服务端已经支持」的型号只能从这份快照里认出来，否则会被下面的本地
    // 白名单直接拦掉 —— 那正是「新模型都没有」的另一半原因。
    if let Some(entry) = crate::commands::jimeng_catalog::legacy_snapshot_model(model_version) {
        if reference_count > 0 && matches!(model_version, "3.0" | "3.1") {
            return Err(format!("即梦 CLI 图生图不支持模型版本 {model_version}"));
        }
        if !entry.resolutions.is_empty()
            && !entry
                .resolutions
                .iter()
                .any(|value| value.eq_ignore_ascii_case(resolution_type))
        {
            return Err(format!(
                "{model_version} 不支持 {resolution_type} 分辨率，可选：{}",
                entry.resolutions.join("、")
            ));
        }
        if let Some(ratio) = aspect_ratio {
            if !JIMENG_CLI_IMAGE_ASPECT_RATIOS.contains(&ratio) {
                return Err(format!(
                    "{model_version} 不支持画幅 {ratio}，可选：{}",
                    JIMENG_CLI_IMAGE_ASPECT_RATIOS.join("、")
                ));
            }
        }
        return Ok(());
    }

    let versions: &[&str] = if reference_count > 0 {
        &JIMENG_CLI_IMAGE2IMAGE_VERSIONS
    } else {
        &JIMENG_CLI_TEXT2IMAGE_VERSIONS
    };
    let mode_label = if reference_count > 0 { "图生图" } else { "文生图" };
    if !versions.contains(&model_version) {
        return Err(format!("即梦 CLI {mode_label}不支持模型版本 {model_version}"));
    }

    // 每个版本支持的档位不同: 3.x 只有 1k/2k, 4.x~5.0 是 2k/4k, 5.0Pro 多出 1.5k。
    let supported: &[&str] = match model_version {
        "3.0" | "3.1" => &["1k", "2k"],
        "5.0Pro" => &["1.5k", "2k", "4k"],
        _ => &["2k", "4k"],
    };
    if !supported.contains(&resolution_type) {
        return Err(format!(
            "{model_version} 不支持 {resolution_type} 分辨率，可选：{}",
            supported.join("、")
        ));
    }

    if let Some(ratio) = aspect_ratio {
        if !JIMENG_CLI_IMAGE_ASPECT_RATIOS.contains(&ratio) {
            return Err(format!(
                "即梦 CLI 不支持画幅 {ratio}，可选：{}",
                JIMENG_CLI_IMAGE_ASPECT_RATIOS.join("、")
            ));
        }
    }
    Ok(())
}

/// 图片输入来源: data URL、file:// 或本地绝对路径。
///
/// 视频只接受 data URL, 但图片节点常直接持有本地文件(素材库导入、已落盘的结果),
/// 因此图片链路额外接受本地路径。
pub(crate) fn materialize_images(
    sources: &[String],
    directory: &Path,
    prefix: &str,
) -> Result<Vec<PathBuf>, String> {
    let mut paths = Vec::new();
    for (index, source) in sources
        .iter()
        .map(|source| source.trim())
        .filter(|source| !source.is_empty())
        .enumerate()
    {
        if source.starts_with("data:") {
            // materialize_data_urls 会用 prefix-1 命名, 逐张传入时必须带上序号,
            // 否则第二张会覆盖第一张。
            let mut materialized = materialize_data_urls(
                std::slice::from_ref(&source.to_string()),
                directory,
                &format!("{prefix}-{}", index + 1),
            )?;
            paths.append(&mut materialized);
            continue;
        }
        let path = source_path(source);
        if path.is_file() {
            paths.push(path);
        } else {
            return Err(format!("即梦 CLI 无法读取参考图片: {source}"));
        }
    }
    Ok(paths)
}

fn append_image_generation_args(
    arguments: &mut Vec<String>,
    command: &str,
    request: &GenerateJimengCliImageRequest,
    resolution_type: &str,
    aspect_ratio: Option<&str>,
    images: &[PathBuf],
) {
    arguments.push(format!("--prompt={}", request.prompt.trim()));
    arguments.push(format!("--model_version={}", request.model_version));
    if let Some(ratio) = aspect_ratio {
        arguments.push(format!("--ratio={ratio}"));
    }
    arguments.push(format!("--resolution_type={resolution_type}"));
    arguments.push(format!(
        "--generate_num={}",
        request.generate_num.unwrap_or(1).clamp(1, 10)
    ));

    if command == "image2image" {
        for image in images {
            arguments.push(format!("--images={}", image.display()));
        }
    }
}

fn resolve_image_download_dir(app: &AppHandle, run_id: &str) -> Result<PathBuf, String> {
    let app_data_dir = app
        .path()
        .app_data_dir()
        .map_err(|error| format!("无法定位应用数据目录: {error}"))?;
    let output_dir = app_data_dir.join("jimeng-cli/images").join(run_id);
    fs::create_dir_all(&output_dir)
        .map_err(|error| format!("无法创建即梦 CLI 图片下载目录: {error}"))?;
    Ok(output_dir)
}

fn generate_image_blocking(
    app: &AppHandle,
    request: GenerateJimengCliImageRequest,
) -> Result<String, String> {
    let executable = request.executable.trim();
    if executable.is_empty() {
        return Err("请先在「设置 - 密钥 - 即梦 CLI」中填写 CLI 可执行命令".to_string());
    }
    if request.prompt.trim().is_empty() {
        return Err("即梦 CLI 图片生成需要提示词".to_string());
    }
    let resolution_type = normalize_image_resolution(&request.resolution_type);
    if resolution_type.is_empty() {
        return Err("即梦 CLI 图片生成需要指定分辨率档位".to_string());
    }

    let run_id = Uuid::new_v4().to_string();
    let input_dir = std::env::temp_dir().join(format!("lentalk-jimeng-cli-image-{run_id}"));
    fs::create_dir_all(&input_dir)
        .map_err(|error| format!("无法创建即梦 CLI 临时目录: {error}"))?;

    let result = (|| {
        let images = materialize_images(
            request.reference_images.as_deref().unwrap_or_default(),
            &input_dir,
            "ref",
        )?;
        if images.len() > JIMENG_CLI_MAX_EDIT_IMAGES {
            return Err(format!(
                "即梦 CLI 最多支持 {JIMENG_CLI_MAX_EDIT_IMAGES} 张参考图片，当前有 {} 张，请删除多余参考图后重试",
                images.len()
            ));
        }
        let aspect_ratio = request
            .aspect_ratio
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty());
        validate_image_request(
            &request.model_version,
            &resolution_type,
            aspect_ratio,
            images.len(),
            crate::commands::jimeng_catalog::load_cached_catalog(app).as_ref(),
        )?;

        let command = if images.is_empty() { "text2image" } else { "image2image" };
        let download_dir = resolve_image_download_dir(app, &run_id)?;
        let mut arguments = vec![command.to_string()];
        append_image_generation_args(
            &mut arguments,
            command,
            &request,
            &resolution_type,
            aspect_ratio,
            &images,
        );
        arguments.push("--poll=0".to_string());

        submit_and_poll_jimeng_task(
            app,
            executable,
            arguments,
            request.client_job_id.as_deref(),
            &download_dir,
            JimengArtifactKind::Image,
            // 图片链路暂未接取消窗口（视频节点是当前唯一需要它的入口）。
            None,
        )
    })();

    let _ = fs::remove_dir_all(&input_dir);
    result
}

fn upscale_image_blocking(
    app: &AppHandle,
    request: GenerateJimengCliImageUpscaleRequest,
) -> Result<String, String> {
    let executable = request.executable.trim();
    if executable.is_empty() {
        return Err("请先在「设置 - 密钥 - 即梦 CLI」中填写 CLI 可执行命令".to_string());
    }
    let resolution_type = normalize_image_resolution(&request.resolution_type);
    if !JIMENG_CLI_UPSCALE_RESOLUTIONS.contains(&resolution_type.as_str()) {
        return Err(format!(
            "即梦 CLI 图片超清仅支持 {}，当前是 {resolution_type}",
            JIMENG_CLI_UPSCALE_RESOLUTIONS.join("、")
        ));
    }

    let run_id = Uuid::new_v4().to_string();
    let input_dir = std::env::temp_dir().join(format!("lentalk-jimeng-upscale-{run_id}"));
    fs::create_dir_all(&input_dir)
        .map_err(|error| format!("无法创建即梦 CLI 临时目录: {error}"))?;

    let result = (|| {
        let images = materialize_images(
            std::slice::from_ref(&request.image),
            &input_dir,
            "upscale-source",
        )?;
        let source = images
            .first()
            .ok_or_else(|| "即梦 CLI 图片超清需要一张图片".to_string())?;
        let download_dir = resolve_image_download_dir(app, &run_id)?;
        let arguments = vec![
            "image_upscale".to_string(),
            format!("--image={}", source.display()),
            format!("--resolution_type={resolution_type}"),
            "--poll=0".to_string(),
        ];

        submit_and_poll_jimeng_task(
            app,
            executable,
            arguments,
            request.client_job_id.as_deref(),
            &download_dir,
            JimengArtifactKind::Image,
            // 图片链路暂未接取消窗口（视频节点是当前唯一需要它的入口）。
            None,
        )
    })();

    let _ = fs::remove_dir_all(&input_dir);
    result
}

#[cfg(test)]
mod audio_reference_tests {
    use super::*;

    #[test]
    fn localize_canvas_reference_tokens_binds_image_video_audio_placeholders() {
        let images = vec!["res:img-1".to_string()];
        let videos = vec!["res:vid-1".to_string()];
        let audios = vec!["res:aud-1".to_string(), "res:aud-2".to_string()];
        let prompt = "给@视频1重新配音，参考@图1和@音频2，保留@音频1，忽略越界的@视频9与@图0";
        let localized = localize_canvas_reference_tokens(prompt, &images, &videos, &audios);
        assert_eq!(
            localized,
            "给{{res:vid-1}}重新配音，参考{{res:img-1}}和{{res:aud-2}}，保留{{res:aud-1}}，忽略越界的@视频9与@图0"
        );
    }

    #[test]
    fn localize_canvas_reference_tokens_leaves_non_reference_text_untouched() {
        let localized = localize_canvas_reference_tokens(
            "用户邮箱 a@图1.com 与空提示",
            &[],
            &[],
            &[],
        );
        assert_eq!(localized, "用户邮箱 a@图1.com 与空提示");
    }

    #[test]
    fn audio_request_accepts_reference_images_and_videos() {
        let request: GenerateJimengCanvasAudioRequest = serde_json::from_str(
            r#"{"executable":"dreamina-canvas","prompt":"给@视频1重新配音","model":"seed_audio_v1_5","mode":"tts","scenario":"omni-dubbing","referenceImages":["a.png"],"referenceVideos":["v.mp4"],"referenceAudio":["a.mp3"]}"#,
        )
        .expect("deserialize audio request");
        assert_eq!(request.reference_images.as_deref(), Some(&["a.png".to_string()][..]));
        assert_eq!(request.reference_videos.as_deref(), Some(&["v.mp4".to_string()][..]));
    }

    /// Seed Audio 1.5 参考视频时平台回 mp4：下载临时名是 `.mp3`，必须按文件头改成 `.mp4`。
    #[test]
    fn downloaded_audio_output_detects_mp4_video_from_magic_bytes() {
        let dir = std::env::temp_dir().join(format!("lentalk-audio-ext-{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).expect("create temp dir");
        let target = dir.join("canvas-video.mp3");
        let mut bytes = vec![0u8, 0, 0, 24];
        bytes.extend_from_slice(b"ftypisom");
        bytes.extend_from_slice(&[0u8; 16]);
        fs::write(&target, &bytes).expect("write mp4 magic");

        let final_path = normalize_downloaded_audio_output_extension(&target).expect("normalize");
        assert_eq!(final_path.extension().and_then(|v| v.to_str()), Some("mp4"));
        assert!(final_path.is_file());
        assert!(!target.exists(), "旧的 .mp3 临时文件应被改名移走");
        assert_eq!(fs::read(&final_path).expect("read result"), bytes);

        let _ = fs::remove_dir_all(&dir);
    }

    /// 纯音频输出仍保留 mp3 / wav 扩展名，不能被误判成视频。
    #[test]
    fn downloaded_audio_output_keeps_audio_extensions() {
        let dir = std::env::temp_dir().join(format!("lentalk-audio-ext-{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).expect("create temp dir");

        let mp3 = dir.join("canvas-audio.mp3");
        let mut mp3_bytes = b"ID3".to_vec();
        mp3_bytes.extend_from_slice(&[0u8; 20]);
        fs::write(&mp3, &mp3_bytes).expect("write mp3 magic");
        let mp3_final = normalize_downloaded_audio_output_extension(&mp3).expect("normalize mp3");
        assert_eq!(mp3_final, mp3);
        assert_eq!(mp3_final.extension().and_then(|v| v.to_str()), Some("mp3"));

        let wav = dir.join("canvas-wav.mp3");
        let mut wav_bytes = b"RIFF".to_vec();
        wav_bytes.extend_from_slice(&[0u8; 4]);
        wav_bytes.extend_from_slice(b"WAVE");
        wav_bytes.extend_from_slice(&[0u8; 12]);
        fs::write(&wav, &wav_bytes).expect("write wav magic");
        let wav_final = normalize_downloaded_audio_output_extension(&wav).expect("normalize wav");
        assert_eq!(wav_final.extension().and_then(|v| v.to_str()), Some("wav"));
        assert!(wav_final.is_file());
        assert!(!wav.exists());

        let _ = fs::remove_dir_all(&dir);
    }
}

#[cfg(test)]
mod image_tests {
    use super::*;

    fn video_request(image_mode: Option<&str>) -> GenerateJimengCliVideoRequest {
        GenerateJimengCliVideoRequest {
            client_job_id: None,
            executable: "dreamina".to_string(),
            prompt: "让画面中的主体向前移动".to_string(),
            model_version: "seedance2.5".to_string(),
            duration: 5,
            aspect_ratio: "9:16".to_string(),
            video_resolution: Some("720p".to_string()),
            image_mode: image_mode.map(str::to_string),
            reference_images: None,
            reference_videos: None,
            reference_audio: None,
        }
    }

    #[test]
    fn reference_mode_single_image_is_not_treated_as_first_frame() {
        let images = vec![PathBuf::from("reference.png")];
        assert_eq!(
            resolve_video_command(Some("reference"), &images, &[], &[]).unwrap(),
            "multimodal2video"
        );
    }

    /// 有视频就必须走全能参考（`multimodal2video`），否则 `text2video` 会把视频静默丢掉。
    #[test]
    fn video_reference_forces_multimodal_command() {
        let videos = vec![PathBuf::from("ref.mp4")];
        assert_eq!(
            resolve_video_command(Some("reference"), &[], &videos, &[]).unwrap(),
            "multimodal2video"
        );
        // 只有视频、没有图：2.5 允许这种组合，2.0 家族由服务端按「至少要一张图或视频」校验。
        assert_eq!(
            resolve_video_command(None, &[], &videos, &[]).unwrap(),
            "multimodal2video"
        );
    }

    /// 首尾帧模式的 `--ref` 只有 --first/--last，塞不进视频，必须明确拦下而不是静默忽略。
    #[test]
    fn first_last_mode_rejects_video_reference() {
        let images = vec![PathBuf::from("first.png"), PathBuf::from("last.png")];
        let videos = vec![PathBuf::from("ref.mp4")];
        let error = resolve_video_command(Some("first-last"), &images, &videos, &[]).unwrap_err();
        assert!(error.contains("视频参考"), "{error}");
    }

    #[test]
    fn multimodal_command_carries_video_flag() {
        let request = video_request(Some("reference"));
        let images = vec![PathBuf::from("reference.png")];
        let videos = vec![PathBuf::from("ref.mp4")];
        let mut arguments = Vec::new();
        append_generation_args(
            &mut arguments,
            "multimodal2video",
            &request,
            "720p",
            &images,
            &videos,
            &[],
        );

        assert!(arguments.iter().any(|argument| argument == "--video=ref.mp4"));
        assert!(arguments.iter().any(|argument| argument == "--image=reference.png"));
    }

    #[test]
    fn reference_mode_passes_selected_ratio_to_multimodal_cli() {
        let request = video_request(Some("reference"));
        let images = vec![PathBuf::from("reference.png")];
        let mut arguments = Vec::new();
        append_generation_args(
            &mut arguments,
            "multimodal2video",
            &request,
            "720p",
            &images,
            &[],
            &[],
        );

        assert!(arguments.iter().any(|argument| argument == "--ratio=9:16"));
        assert!(arguments.iter().any(|argument| argument == "--image=reference.png"));
        assert!(!arguments.iter().any(|argument| argument.starts_with("--first=")));
    }

    #[test]
    fn first_last_mode_keeps_frame_semantics_and_does_not_pass_ratio() {
        let request = video_request(Some("first-last"));
        let images = vec![PathBuf::from("first.png"), PathBuf::from("last.png")];
        let mut arguments = Vec::new();
        append_generation_args(
            &mut arguments,
            "frames2video",
            &request,
            "720p",
            &images,
            &[],
            &[],
        );

        assert!(!arguments.iter().any(|argument| argument.starts_with("--ratio=")));
        assert!(arguments.iter().any(|argument| argument == "--first=first.png"));
        assert!(arguments.iter().any(|argument| argument == "--last=last.png"));
    }

    #[test]
    fn text2image_rejects_4k_for_legacy_versions() {
        let error = validate_image_request("3.0", "4k", None, 0, None).unwrap_err();
        assert!(error.contains("不支持 4k"), "实际报错: {error}");
    }

    #[test]
    fn text2image_accepts_1k_for_legacy_versions() {
        assert!(validate_image_request("3.1", "1k", None, 0, None).is_ok());
    }

    #[test]
    fn image2image_rejects_versions_without_edit_support() {
        let error = validate_image_request("3.0", "2k", None, 1, None).unwrap_err();
        assert!(error.contains("图生图"), "实际报错: {error}");
    }

    #[test]
    fn pro_version_accepts_1_5k_resolution() {
        assert!(validate_image_request("5.0Pro", "1.5k", None, 0, None).is_ok());
        assert!(validate_image_request("5.0", "1.5k", None, 0, None).is_err());
    }

    #[test]
    fn unsupported_aspect_ratio_is_rejected() {
        let error = validate_image_request("5.0", "2k", Some("5:4"), 0, None).unwrap_err();
        assert!(error.contains("画幅"), "实际报错: {error}");
    }

    #[test]
    fn supported_aspect_ratio_passes() {
        assert!(validate_image_request("5.0", "2k", Some("21:9"), 0, None).is_ok());
    }

    #[test]
    fn normalize_image_resolution_lowercases_tier() {
        assert_eq!(normalize_image_resolution(" 2K "), "2k");
        assert_eq!(normalize_image_resolution("1.5K"), "1.5k");
    }

    // ---- 画布素材上传的幂等键与恢复 ----

    /// 幂等键必须**确定性**: 同一份素材在重试时必须落回同一个资源, 否则
    /// `--resource-id` 就退化成 CLI 自己生成的随机键, `cli.upload_state_unknown` 也就恢复不了。
    #[test]
    fn canvas_resource_key_is_deterministic_per_content() {
        let first = canvas_resource_key("project-a", "image", b"same-bytes");
        let second = canvas_resource_key("project-a", "image", b"same-bytes");
        assert_eq!(first, second, "同一份素材必须得到同一个幂等键");
    }

    #[test]
    fn canvas_resource_key_separates_content_project_and_media_type() {
        let base = canvas_resource_key("project-a", "image", b"bytes");
        assert_ne!(base, canvas_resource_key("project-b", "image", b"bytes"));
        assert_ne!(base, canvas_resource_key("project-a", "audio", b"bytes"));
        assert_ne!(base, canvas_resource_key("project-a", "image", b"other-bytes"));
    }

    /// CLI 只校验「是个 UUID」, 但形状不对(非 v4)可能被服务端拒, 所以固定断言版本位与变体位。
    #[test]
    fn canvas_resource_key_is_uuid_v4_shaped() {
        let key = canvas_resource_key("project-a", "image", b"bytes");
        let parts: Vec<&str> = key.split('-').collect();
        assert_eq!(parts.len(), 5, "应为 UUID 形状: {key}");
        assert_eq!(
            [parts[0].len(), parts[1].len(), parts[2].len(), parts[3].len(), parts[4].len()],
            [8, 4, 4, 4, 12],
            "分段长度不对: {key}"
        );
        assert!(parts[2].starts_with('4'), "version 位应为 4: {key}");
        assert!(
            matches!(parts[3].chars().next(), Some('8' | '9' | 'a' | 'b')),
            "variant 位应为 8/9/a/b: {key}"
        );
    }

    /// 用户实报的报错原文: 整坨 JSON 被 `output_summary` 糊出来后, 用户只看到
    /// `error={"class":"human_intervention",...}`, 完全不知道该做什么。
    #[test]
    fn canvas_failure_reason_keeps_message_and_code_only() {
        let output = serde_json::json!({
            "schemaVersion": "1",
            "ok": false,
            "error": {
                "class": "human_intervention",
                "code": "cli.upload_state_unknown",
                "message": "The upload may already have created a remote object. Do not automatically retry; inspect the operation or contact support.",
                "retryable": false
            }
        })
        .to_string();

        let reason = canvas_cli_failure_reason(&output);
        assert!(reason.contains("cli.upload_state_unknown"), "应带错误码: {reason}");
        assert!(
            reason.contains("Do not automatically retry"),
            "应保留可读原因: {reason}"
        );
        assert!(
            !reason.contains("\"class\"") && !reason.contains("human_intervention"),
            "不应再把整坨信封 JSON 抛给用户: {reason}"
        );
    }

    #[test]
    fn canvas_failure_marks_unknown_upload_state_as_maybe_existing() {
        assert!(canvas_failure_means_resource_exists(
            "The upload may already have created a remote object.（cli.upload_state_unknown）"
        ));
        assert!(canvas_failure_means_resource_exists(
            "This request was already submitted. Reuse the existing submission identity.（service.5）"
        ));
        assert!(!canvas_failure_means_resource_exists(
            "即梦画布 CLI 的登录态已失效（cli.credential_missing）"
        ));
    }

    /// 人话说明必须点明「不是素材/提示词的问题 + 不花钱 + 怎么手动核对」,
    /// 否则用户只会以为是参考图坏了, 反复换图重试。
    #[test]
    fn canvas_upload_failure_explains_unknown_state() {
        let text = describe_canvas_upload_failure(
            "参考图",
            "f8eafd66-b4a8-4e68-bae4-99f12044a6f0",
            "3fa5626f-f323-4663-858c-7b8a8fa7266f",
            "The upload may already have created a remote object.（cli.upload_state_unknown）",
        );

        assert!(text.contains("参考图"), "应指明是哪类素材: {text}");
        assert!(text.contains("f8eafd66-b4a8-4e68-bae4-99f12044a6f0"), "应带幂等键: {text}");
        assert!(text.contains("不代表参考素材或提示词有问题"), "应排除素材嫌疑: {text}");
        assert!(text.contains("不消耗积分"), "应说明没有花钱: {text}");
        assert!(
            text.contains("dreamina-canvas resource get f8eafd66-b4a8-4e68-bae4-99f12044a6f0"),
            "应给手动核对命令: {text}"
        );
        assert!(text.contains("--project-id=3fa5626f"), "核对命令应带项目: {text}");
    }

    #[test]
    fn canvas_upload_failure_handles_login_and_timeout() {
        let login = describe_canvas_upload_failure("参考音频", "rid", "pid", "not login, unauthorized");
        assert!(login.contains("重新登录"), "未登录应引导重新登录: {login}");

        let timeout = describe_canvas_upload_failure(
            "参考图",
            "rid",
            "pid",
            "context deadline exceeded (Client.Timeout exceeded while awaiting headers)",
        );
        assert!(timeout.contains("代理"), "超时应提示代理问题: {timeout}");
    }
    /// 真机抓到的原始错误（即梦画布 CLI 1.1.1，`service.10000`）。
    const OAUTH_SCOPE_ERROR: &str = r#"{"schemaVersion":"1","ok":false,"error":{"code":"service.10000","serviceCode":10000,"class":"auth_required","message":"Access was denied for this operation.","reason":"oauth_scope_insufficient","retryable":false,"requiredAction":"login","requestId":"202610291410359A6EE970D5FD614C611E","validation":{"reasonCode":"oauth_scope_insufficient","fieldPath":"authorization","detail":"Insufficient permissions."}}}"#;

    #[test]
    fn oauth_scope_failure_explains_how_to_fix_it() {
        let value: serde_json::Value = serde_json::from_str(OAUTH_SCOPE_ERROR).expect("valid json");
        let message = describe_canvas_failure(&value);
        // 原始 code 要保留，方便用户搜索/反馈。
        assert!(message.contains("service.10000"), "{message}");
        // 必须点名真实原因，而不是只说 "Access was denied"。
        assert!(message.contains("权限不足"), "{message}");
        // 必须给出可执行的两条路（界面按钮 / 终端命令）。
        assert!(message.contains("切换账号"), "{message}");
        assert!(message.contains("auth login --force"), "{message}");
    }

    #[test]
    fn unknown_reason_is_still_surfaced() {
        let value: serde_json::Value = serde_json::from_str(
            r#"{"ok":false,"error":{"code":"service.5","message":"already submitted","reason":"idempotent_reuse"}}"#,
        )
        .expect("valid json");
        let message = describe_canvas_failure(&value);
        assert!(message.contains("already submitted"), "{message}");
        assert!(message.contains("idempotent_reuse"), "未知原因也要带出来: {message}");
    }

    #[test]
    fn numeric_v2_diagnostics_reach_the_report_without_authorizing_retry() {
        let value = serde_json::json!({"schemaVersion":"2", "ok":false,
            "error":{"code":20001,"message":"The request parameters are invalid.",
                "diagnostics":[{"detail":"Invalid duration_seconds: 0"}]},
            "meta":{"requestId":"other-pc-123"}});
        let message = describe_canvas_failure(&value);
        assert!(message.contains("20001"));
        assert!(message.contains("Invalid duration_seconds: 0"));
        assert!(message.contains("other-pc-123"));
        assert!(!canvas_failure_is_retryable(&message));
    }

    /// 真机抓到的原始错误（即梦画布 CLI 1.1.1，`service.2`，用户实报）。
    const INVALID_REQUEST_ERROR: &str = r#"{"schemaVersion":"1","ok":false,"error":{"code":"service.2","serviceCode":2,"class":"invalid_request","message":"The service rejected the request as invalid. Check the command input and retry.","retryable":false,"requiredAction":"none"}}"#;

    /// 服务端拒绝时，`requestId` 是向即梦核查的唯一凭据，不能再留在原始 JSON 里。
    #[test]
    fn failure_message_carries_request_id_when_server_gives_one() {
        let value = serde_json::json!({
            "schemaVersion": "1",
            "ok": false,
            "error": {
                "code": "service.2",
                "serviceCode": 2,
                "class": "invalid_request",
                "message": "The service rejected the request as invalid. Check the command input and retry.",
                "requestId": "20261201120000ABCDEF0123456789"
            }
        });

        let message = describe_canvas_failure(&value);
        assert!(message.contains("20261201120000ABCDEF0123456789"), "{message}");
        assert!(message.contains("请求 ID"), "{message}");
        // 没有 requestId 时不该多出一行空壳。
        let bare = serde_json::json!({
            "schemaVersion": "1",
            "ok": false,
            "error": { "code": "service.2", "message": "rejected" }
        });
        assert!(!describe_canvas_failure(&bare).lines().any(|line|
            line.starts_with("请求 ID（向即梦核查时提供）：")));
    }

    #[test]
    fn failure_message_carries_invocation_id_from_meta_or_plain_text() {
        // 1.6.0 信封：`meta.invocationId` 是排查编号
        let value = serde_json::json!({
            "schemaVersion": "1",
            "ok": false,
            "error": { "code": "service.2", "message": "rejected" },
            "meta": { "invocationId": "1768944b-e3fa-449c-b66b-39ae3b5c6e6b" }
        });
        let message = describe_canvas_failure(&value);
        assert!(
            message.contains("排查编号（向即梦反馈时提供）：1768944b-e3fa-449c-b66b-39ae3b5c6e6b"),
            "{message}"
        );

        // 没有 invocationId 时不凭空加一行
        let bare = serde_json::json!({"ok": false, "error": {"code": "service.2", "message": "rejected"}});
        assert!(!describe_canvas_failure(&bare).contains("排查编号"));

        // 非 JSON 输出：从原始文本里的 `invocation_id: xxx` 兜底
        let text_output = "错误: 请求参数非法\ninvocation_id: b3001140-06d1-45da-b616-399753caee00\n";
        assert_eq!(
            extract_invocation_id_from_text(text_output).as_deref(),
            Some("b3001140-06d1-45da-b616-399753caee00")
        );
        let reason = canvas_cli_failure_reason(text_output);
        assert!(reason.contains("排查编号（向即梦反馈时提供）：b3001140-06d1-45da-b616-399753caee00"), "{reason}");
        // 已有排查编号时不重复追加
        assert_eq!(reason.matches("排查编号").count(), 1, "{reason}");
    }

    #[test]
    fn service_2_preserves_code_without_inventing_a_cause() {
        let value: serde_json::Value =
            serde_json::from_str(INVALID_REQUEST_ERROR).expect("valid json");
        let message = describe_canvas_failure(&value);
        // 原始 code 保留，方便搜索。
        assert!(message.contains("service.2"), "{message}");
        // Preserve the request context, but do not guess which reference caused the rejection.
        assert!(message.contains("参考素材"), "{message}");
        assert!(message.contains("完整报告"), "{message}");
        assert!(!message.contains("多半"), "{message}");
    }

    /// 只有「没给明细」的 service.2 才值得等一会儿重试；
    /// 带明细的是确定性错误，等再久也是同一句话。
    #[test]
    fn bare_service_2_is_retryable_but_detailed_one_is_not() {
        // 用户实报：class=invalid_request、没有 validation —— 参考素材未就绪的典型形态
        let bare: serde_json::Value =
            serde_json::from_str(INVALID_REQUEST_ERROR).expect("valid json");
        let bare_message = describe_canvas_failure(&bare);
        assert!(canvas_failure_is_bare_service_2(&bare_message), "{bare_message}");

        // 提示词超长：带 `Use no more than 4000 characters`
        let long_prompt: serde_json::Value =
            serde_json::from_str(PROMPT_TOO_LONG_ERROR).expect("valid json");
        let long_prompt_message = describe_canvas_failure(&long_prompt);
        assert!(
            !canvas_failure_is_bare_service_2(&long_prompt_message),
            "字数超限不该重试: {long_prompt_message}"
        );

        // 音频太短：带 `1.463 seconds long`
        assert!(!canvas_failure_is_bare_service_2(
            "音频只有 1.463 seconds long，至少 1.8 秒（service.2）"
        ));

        // 别的错误码一律不参与重试
        assert!(!canvas_failure_is_bare_service_2(
            "即梦画布 CLI 的登录态已失效（cli.credential_missing）"
        ));
    }

    /// Generic creation errors must not promise a free replay of node run.
    #[test]
    fn generic_request_failure_is_retryable_and_explained() {
        let value: serde_json::Value = serde_json::from_str(
            r#"{"schemaVersion":"2","ok":false,"error":{"code":"service.1","message":"The request could not be completed."}}"#,
        )
        .expect("valid json");
        let message = describe_canvas_failure(&value);
        assert!(canvas_failure_is_retryable(&message), "{message}");
        assert!(message.contains("不会自动重发"), "{message}");
        assert!(!message.contains("没有扣积分"), "{message}");
        assert!(message.contains("The request could not be completed."), "{message}");

        // 同样属于服务端瞬态的限流壳子
        assert!(canvas_failure_is_retryable("The queue is full. Try again later."));

        // 确定性业务失败不能靠等待解决
        assert!(!canvas_failure_is_retryable("即梦积分不足"));
        assert!(!canvas_failure_is_retryable("错误码 20110：内容审核未通过"));
    }

    /// 真机抓到的第二种 `service.2`：**提示词超长**（2026-10-31，`seedance_2.0_vip`，6604 字）。
    ///
    /// 这条的价值在于 `validation.detail` 里写着唯一有用的那句
    /// `Use no more than 4000 characters (currently 6604).` —— 丢了它，
    /// 用户就只能看到「request as invalid」，完全猜不到是字数。
    const PROMPT_TOO_LONG_ERROR: &str = r#"{"schemaVersion":"1","ok":false,"error":{"code":"service.2","serviceCode":2,"class":"invalid_input","message":"The service rejected the request as invalid. Check the command input and retry.","retryable":false,"requiredAction":"none","requestId":"20261031110009C3F0A94A14D47C924FF6","traceId":"20261031110009C3F0A94A14D47C924FF6","validation":{"reasonCode":"FIELD_VALUE_INVALID","fieldPath":"params.prompt","detail":"Use no more than 4000 characters (currently 6604)."}}}"#;

    #[test]
    fn service_2_keeps_prompt_length_detail() {
        let value: serde_json::Value =
            serde_json::from_str(PROMPT_TOO_LONG_ERROR).expect("valid json");
        let message = describe_canvas_failure(&value);
        assert!(message.contains("4000 characters"), "{message}");
        assert!(message.contains("params.prompt"), "{message}");
    }

    /// 超长提示词本地就该拦，别等 `node create` 被服务端回一句 service.2。
    #[test]
    fn rejects_prompt_over_model_limit() {
        let long = "字".repeat(6604);
        let error = ensure_canvas_prompt_fits("seedance_2.0_vip", &long).expect_err("必须拦下");
        assert!(error.contains("6604"), "{error}");
        assert!(error.contains("4000"), "{error}");
        // 给出可执行的替代方案，而不是只说「超了」。
        assert!(error.contains("Seedance 2.5"), "{error}");

        // 刚好到上限要放行（服务端是 `<= maxLength`）。
        let exact = "字".repeat(4000);
        assert!(ensure_canvas_prompt_fits("seedance_2.0_vip", &exact).is_ok());

        // 上限更高的型号不能被 4000 误杀。
        let wide = "字".repeat(6604);
        assert!(ensure_canvas_prompt_fits("seedance_2.5", &wide).is_ok());
        // 没登记过的型号一律放行，交给服务端判。
        assert!(ensure_canvas_prompt_fits("some_future_model", &wide).is_ok());
    }

    /// 用户实报的第三次失败：`cli.invalid_node_input` / 字段 `title`。
    ///
    /// 画布 CLI 1.2.1 起，`node create image` 的 `--title` 在**纯保存**时必填；
    /// 我们拆成「建节点 → 报价 → 批准 → 运行」，没有 `--run`，所以必须自己给。
    #[test]
    fn canvas_node_title_is_never_empty() {
        // 正常提示词：压成单行、截断到 40 字符。
        let title = canvas_node_title("生成场景图，桌子上的肩周模型改为腰椎模型");
        assert_eq!(title, "生成场景图，桌子上的肩周模型改为腰椎模型");
        assert!(title.chars().count() <= 40);

        // 多行提示词：换行不能进标题。
        assert_eq!(canvas_node_title("第一行\n第二行\t 第三行"), "第一行 第二行 第三行");

        // 超长提示词：截断但不为空，且不切出半个字符。
        let long = "字".repeat(200);
        let clamped = canvas_node_title(&long);
        assert_eq!(clamped.chars().count(), 40);

        // 空白提示词：必须给兜底，绝不能传 `--title=`（CLI 明确「提供时不能为空」）。
        assert_eq!(canvas_node_title("   \n\t "), "LenTalk 生成");
        assert_eq!(canvas_node_title(""), "LenTalk 生成");
        // 首尾空白不能变成「看起来像空」的标题。
        assert_eq!(canvas_node_title("  abc  "), "abc");
    }

    /// 用户实报的第二次失败：`node run` 被服务端拒，真实原因藏在
    /// `serviceCode` + `submissionError.validation`（参考音频只有 1.463 秒）。
    #[test]
    fn node_run_rejected_surfaces_service_code_and_detail() {
        let value: serde_json::Value = serde_json::from_str(
            r#"{"schemaVersion":"1","ok":false,"error":{"code":"cli.node_run_rejected","class":"invalid_input","message":"The node run was rejected. Use its serviceCode and correct the input before retrying.","serviceCode":2,"submissionError":{"serviceCode":2,"message":"invalid request","retryable":false,"validation":{"reasonCode":"FIELD_VALUE_INVALID","fieldPath":"materials.types.audio.duration_seconds","detail":"An audio content is 1.463 seconds long; the selected model currently requires at least 1.8 seconds."}}}}"#,
        )
        .expect("valid json");
        let message = describe_canvas_failure(&value);
        // 第一行必须是用户能直接照做的那句中文 —— 弹窗把它当标题。
        let headline = message.lines().next().unwrap_or("");
        assert!(headline.contains("参考音频只有 1.46 秒"), "{message}");
        assert!(headline.contains("至少 1.8 秒"), "{message}");
        // 真实服务码要留在壳子那行，方便搜索与反馈。
        assert!(message.contains("serviceCode=2"), "{message}");
        // 原文保留在最后。
        assert!(message.contains("服务端原文"), "{message}");
        assert!(message.contains("1.8 seconds"), "{message}");
        assert!(
            message.contains("materials.types.audio.duration_seconds"),
            "{message}"
        );
    }

    #[test]
    fn rejected_field_without_detail_still_says_something_useful() {
        let message = describe_rejected_field("", "");
        assert!(message.contains("换一组参考素材"), "{message}");

        // 认不出的字段路径也要点名，别退化成一句「失败」。
        let unknown = describe_rejected_field("materials.types.foo", "something odd");
        assert!(unknown.contains("materials.types.foo"), "{unknown}");
    }

    #[test]
    fn invalid_service_response_explains_receipt_loss() {
        let value: serde_json::Value = serde_json::from_str(
            r#"{"ok":false,"error":{"code":"cli.invalid_service_response","message":"The service returned an invalid response. Contact support with traceId."}}"#,
        )
        .expect("valid json");
        let message = describe_canvas_failure(&value);
        assert!(message.contains("cli.invalid_service_response"), "{message}");
        assert!(message.contains("不自动重新提交"), "{message}");
        assert!(message.contains("节点为空也不能确认未受理"), "{message}");
        assert!(message.contains("Contact support with traceId"), "{message}");
    }

    /// 真机：`studioReferenceAudio` 指向 `images/<md5>.png`，但里面装的是 mp3。
    /// 这种文件直接交给 CLI，ffmpeg 只会探出 0.04 秒，被当成「音频太短」拒掉。
    #[test]
    fn audio_with_wrong_extension_gets_a_fixed_copy() {
        let dir = std::env::temp_dir().join(format!("lentalk-audio-ext-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).expect("create dir");

        // 内容是 mp3（ID3 头），扩展名却是 .png。
        let mut bytes = b"ID3\x03\x00\x00\x00\x00\x00\x00".to_vec();
        bytes.extend_from_slice(&[0_u8; 64]);
        let wrong = dir.join("sample.png");
        std::fs::write(&wrong, &bytes).expect("write sample");

        let fixed = normalize_audio_extension(wrong.clone(), &dir, 0).expect("normalize");
        assert_eq!(fixed.extension().and_then(|value| value.to_str()), Some("mp3"));
        assert_eq!(std::fs::read(&fixed).expect("read fixed"), bytes);
        // 原文件不动，用户的数据结构保持原样。
        assert!(wrong.is_file());

        // 扩展名本来就对：原样返回，不复制。
        let ok = dir.join("good.mp3");
        std::fs::write(&ok, &bytes).expect("write good");
        let same = normalize_audio_extension(ok.clone(), &dir, 1).expect("keep");
        assert_eq!(same, ok);

        std::fs::remove_dir_all(&dir).ok();
    }

    /// 兄弟目录里已经有正确扩展名的同内容文件时，直接引用它，不复制。
    /// 真机形态：`audio/<md5>.mp3` 与 `images/<md5>.png` 并存（同一份字节）。
    #[test]
    fn existing_sibling_audio_is_reused_instead_of_copied() {
        let root = std::env::temp_dir().join(format!("lentalk-sibling-{}", uuid::Uuid::new_v4()));
        let images = root.join("images");
        let audio = root.join("audio");
        std::fs::create_dir_all(&images).expect("images dir");
        std::fs::create_dir_all(&audio).expect("audio dir");

        let bytes = b"ID3\x03\x00\x00\x00\x00\x00\x00padding".to_vec();
        let mislabeled = images.join("abc.png");
        let correct = audio.join("abc.mp3");
        std::fs::write(&mislabeled, &bytes).expect("write mislabeled");
        std::fs::write(&correct, &bytes).expect("write correct");

        let work = root.join("work");
        std::fs::create_dir_all(&work).expect("work dir");
        let resolved =
            normalize_audio_extension(mislabeled.clone(), &work, 0).expect("resolve sibling");

        // 直接命中兄弟目录那份，既没有复制新文件，也没动原文件。
        assert_eq!(resolved, correct);
        assert_eq!(std::fs::read_dir(&work).expect("list work").count(), 0);
        assert!(mislabeled.is_file());

        std::fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn audio_extension_prefers_url_suffix_then_content_type() {
        // URL 后缀最可靠：CLI 靠扩展名判断类型，给错会被服务端拒。
        assert_eq!(audio_extension("audio/mpeg", "https://x/a.wav"), "wav");
        assert_eq!(audio_extension("", "https://x/a.m4a?sign=1"), "m4a");
        assert_eq!(audio_extension("audio/wav", "https://x/download"), "wav");
        assert_eq!(audio_extension("audio/mp4", ""), "m4a");
        // 认不出来时退回 mp3（即梦最宽松的格式）。
        assert_eq!(audio_extension("application/octet-stream", "https://x/audio"), "mp3");
    }

    #[test]
    fn asset_url_maps_back_to_a_local_path() {
        // 前端展示地址 `asset://localhost/C%3A/...` 要能还原成本机路径，
        // 否则本机文件会被当成「远端地址」再去下载一遍。
        let from_asset = local_path_from_asset_url("asset://localhost/C%3A/Users/a.mp3")
            .expect("asset url should decode");
        assert_eq!(from_asset.to_string_lossy(), "C:/Users/a.mp3");

        let from_http = local_path_from_asset_url("http://asset.localhost/C%3A/Users/b.mp3")
            .expect("asset.localhost url should decode");
        assert_eq!(from_http.to_string_lossy(), "C:/Users/b.mp3");

        // 普通远端地址不该被当成 asset 地址。
        assert!(local_path_from_asset_url("https://example.com/a.mp3").is_none());
    }

    #[test]
    fn missing_local_audio_reports_the_path() {
        let dir = std::env::temp_dir().join("lentalk-audio-materialize-test");
        std::fs::create_dir_all(&dir).ok();
        let error = materialize_audio_source("C:////no////such////clip.mp3", &dir, 0)
            .expect_err("不存在的路径必须报错");
        // 报错要点名具体路径，而不是只丢一句「必须来自本地音频节点」。
        assert!(error.contains("clip.mp3"), "{error}");
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn service_7_explains_credit_ceiling() {        let value: serde_json::Value = serde_json::from_str(
            r#"{"ok":false,"error":{"code":"service.7","serviceCode":7,"class":"confirmation_required","message":"The approved credit ceiling is too low."}}"#,
        )
        .expect("valid json");
        let message = describe_canvas_failure(&value);
        assert!(message.contains("积分上限"), "{message}");
    }

    #[test]
    fn validation_detail_is_appended_to_the_message() {
        let value: serde_json::Value = serde_json::from_str(
            r#"{"ok":false,"error":{"code":"cli.invalid_flag","message":"Invalid flag","validation":{"detail":"unknown flag --ref"}}}"#,
        )
        .expect("valid json");
        let message = describe_canvas_failure(&value);
        assert!(message.contains("Invalid flag（cli.invalid_flag）"), "{message}");
        // detail 是唯一带「哪个字段不合法」的地方，丢了就等于没诊断信息。
        assert!(message.contains("unknown flag --ref"), "{message}");
    }

    fn catalog_entry(fixed: Option<u32>, min: u32, max: u32, prompt_limit: u32) -> crate::commands::jimeng_catalog::ModelCatalogEntry {
        crate::commands::jimeng_catalog::ModelCatalogEntry {
            model: "jm_image_model_yc_mj82".to_string(),
            display_name: "图片美学模型 V8.2".to_string(),
            aliases: Vec::new(),
            media_type: "image".to_string(),
            modes: vec!["t2i".to_string()],
            resolutions: vec!["1K".to_string(), "2K".to_string()],
            aspect_ratios: vec!["1:1".to_string()],
            durations: Vec::new(),
            max_count: max,
            min_count: min,
            fixed_count: fixed,
            max_references: 20,
            max_image_references: 0,
            max_video_references: 0,
            max_audio_references: 0,
            min_references: 0,
            max_prompt_length: prompt_limit,
            supports_first_frame: false,
            vip_required: false,
        }
    }

    /// MJ 8.2 的 `--count` 是 required 且恒为 4：调用方传 1 会被服务端拒，
    /// 所以这里必须按目录覆盖，而不是相信传入值。
    #[test]
    fn fixed_count_model_overrides_requested_count() {
        let entry = catalog_entry(Some(4), 4, 4, 1024);
        assert_eq!(resolve_canvas_image_count(Some(1), Some(&entry)), 4);
        assert_eq!(resolve_canvas_image_count(Some(2), Some(&entry)), 4);
        assert_eq!(resolve_canvas_image_count(None, Some(&entry)), 4);
    }

    /// 普通模型：把用户选的张数夹进平台声明的区间。
    #[test]
    fn variable_count_model_clamps_into_declared_range() {
        let entry = catalog_entry(None, 1, 4, 5000);
        assert_eq!(resolve_canvas_image_count(Some(3), Some(&entry)), 3);
        assert_eq!(resolve_canvas_image_count(Some(9), Some(&entry)), 4);
        assert_eq!(resolve_canvas_image_count(Some(0), Some(&entry)), 1);
        assert_eq!(resolve_canvas_image_count(None, Some(&entry)), 1);
    }

    /// 目录不可用（未登录 / 从没同步过）时退回通用范围，不能因此拒绝生成。
    #[test]
    fn missing_catalog_falls_back_to_generic_range() {
        assert_eq!(resolve_canvas_image_count(Some(2), None), 2);
        assert_eq!(resolve_canvas_image_count(Some(99), None), 10);
        assert_eq!(resolve_canvas_image_count(None, None), 1);
    }

    /// 多图模型在 `node show` 里会有多个 resourceId，只取第一个等于把其余几张
    /// 白付的积分丢在服务端。
    #[test]
    fn collects_every_resource_id_in_order() {
        let value: serde_json::Value = serde_json::from_str(
            r#"{"node":{"resources":[{"resourceId":"res-a"},{"resourceId":"res-b"}],"resourceId":"res-a"}}"#,
        )
        .expect("valid json");
        assert_eq!(
            collect_json_string_values(&value, "resourceId"),
            vec!["res-a".to_string(), "res-b".to_string()]
        );
    }

    #[test]
    fn collect_resource_ids_ignores_blank_and_missing() {
        let value: serde_json::Value =
            serde_json::from_str(r#"{"node":{"resourceId":"  "}}"#).expect("valid json");
        assert!(collect_json_string_values(&value, "resourceId").is_empty());
    }

    /// MJ 8.2 实测 `node show`：resources 里有 4 张图，currentResourceId 重复第一个。
    #[test]
    fn mj82_node_show_yields_all_four_resource_ids() {
        let value: serde_json::Value = serde_json::from_str(
            r#"{"nodes":[{"node":{"type":"image","resources":[
                {"resourceId":"0a2d7ba4","status":"success"},
                {"resourceId":"49ea1110","status":"success"},
                {"resourceId":"2f913dcc","status":"success"},
                {"resourceId":"8982830a","status":"success"}
            ],"currentResourceId":"0a2d7ba4"}}]}"#,
        )
        .expect("valid json");
        assert_eq!(
            collect_json_string_values(&value, "resourceId"),
            vec![
                "0a2d7ba4".to_string(),
                "49ea1110".to_string(),
                "2f913dcc".to_string(),
                "8982830a".to_string(),
            ]
        );
    }

    #[test]
    fn failure_without_reason_falls_back_to_message_and_code() {        let value: serde_json::Value = serde_json::from_str(
            r#"{"ok":false,"error":{"code":"cli.invalid_flag","message":"Invalid flag"}}"#,
        )
        .expect("valid json");
        assert_eq!(describe_canvas_failure(&value), "Invalid flag（cli.invalid_flag）");
    }

}

#[cfg(test)]
mod upgrade_tests {
    use super::*;

    #[test]
    fn version_segments_ignores_prefix_and_noise() {
        assert_eq!(version_segments("1.4.22"), vec![1, 4, 22]);
        assert_eq!(version_segments("v1.4.22"), vec![1, 4, 22]);
        assert_eq!(version_segments("dreamina 1.4.22-beta"), vec![1, 4, 22]);
        assert!(version_segments("").is_empty());
    }

    #[test]
    fn newer_version_compares_numerically_not_lexically() {
        assert!(is_newer_version("1.4.22", "1.4.21"));
        assert!(!is_newer_version("1.4.21", "1.4.22"));
        // 字符串比较会把 1.4.9 判成比 1.4.10 新，这里必须按数字段比。
        assert!(is_newer_version("1.4.10", "1.4.9"));
        assert!(is_newer_version("1.5", "1.4.22"));
        assert!(!is_newer_version("1.4.22", "1.4.22"));
        assert!(!is_newer_version("1.4", "1.4.0"));
    }

    #[test]
    fn unknown_current_version_always_offers_upgrade() {
        // 读不到本地版本时不能判成「已是最新」，否则用户永远升不上去。
        assert!(is_newer_version("1.4.22", ""));
        assert!(!is_newer_version("", "1.4.22"));
    }

    /// 真机回归：拿一份**副本**走完整升级流程（下载 → 备份 → 替换 → 复检），
    /// 不动用户正在用的那个二进制。跑法：
    /// `cargo test --lib live_upgrade_replaces_copy_and_keeps_backup -- --ignored`
    #[test]
    #[ignore]
    fn live_upgrade_replaces_copy_and_keeps_backup() {
        let platform = JimengCliPlatform::detect().expect("当前平台支持自动安装");
        let home = current_user_home().expect("用户主目录");
        let source = install_bin_dir(&home, platform).join(platform.binary_name());
        assert!(source.is_file(), "先装好即梦 CLI: {}", source.display());

        let sandbox = std::env::temp_dir().join(format!("lentalk-upgrade-{}", Uuid::new_v4()));
        fs::create_dir_all(&sandbox).expect("创建沙箱");
        let copy = sandbox.join(platform.binary_name());
        fs::copy(&source, &copy).expect("复制二进制");

        let result = jimeng_cli_upgrade_blocking(Some(copy.to_string_lossy().to_string()))
            .expect("升级流程不应报错");
        println!("upgrade => {result:?}");

        assert!(result.updated, "副本应被升级: {result:?}");
        assert_eq!(result.latest_version, result.current_version, "替换后应读到最新版");
        let backup = result.backup_path.as_deref().expect("应留下备份文件");
        assert!(Path::new(backup).is_file(), "备份不在: {backup}");
        assert!(copy.is_file(), "替换后目标文件应存在");

        let _ = fs::remove_dir_all(&sandbox);
    }

    #[test]
    fn upgrade_target_falls_back_to_official_bin_dir() {
        // 传绝对路径但文件不存在 → 落到官方安装目录（`~/bin` 或 `~/.local/bin`），
        // 这样「装完但没探测到」的情况也能被升级修好。
        let platform = JimengCliPlatform::WindowsAmd64;
        let target = upgrade_target_path("/nonexistent/lentalk-probe/dreamina", platform);
        if let Some(home) = current_user_home() {
            let expected = install_bin_dir(&home, platform).join(platform.binary_name());
            assert_eq!(target.as_deref(), Some(expected.as_path()));
        }
    }

    /// 回归：子进程输出超过管道缓冲区（画布 CLI 1.6.0 的视频目录约 67KB）时，
    /// 必须一边等退出一边把 stdout/stderr 读空，否则子进程写满管道就卡死直到超时。
    #[test]
    #[cfg(windows)]
    fn spawn_cli_capture_drains_large_output_without_deadlock() {
        let cmd = r"C:\Windows\System32\cmd.exe";
        if !std::path::Path::new(cmd).is_file() {
            return;
        }
        let started = Instant::now();
        let arguments = vec![
            "/c".to_string(),
            "for /l %i in (1,1,12000) do @echo xxxxxxxxxxxxxxxxxxxx".to_string(),
        ];
        let (success, output) =
            spawn_cli_capture(cmd, &arguments, Duration::from_secs(20), &[]).expect("spawn cmd");
        assert!(success, "output: {}", &output.chars().take(200).collect::<String>());
        assert!(output.len() > 128 * 1024, "len={}", output.len());
        assert!(started.elapsed() < Duration::from_secs(15));
    }
}
