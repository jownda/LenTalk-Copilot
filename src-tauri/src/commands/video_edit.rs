//! 视频编辑：简单剪辑（起止点裁剪）与音轨处理（保留 / 静音 / 替换 / 混合 + 音量 + 淡入淡出）。
//!
//! 全部交给随包 ffmpeg 完成。先用一次 `ffmpeg -i`（不带输出）读头部信息，
//! 顺带拿到**时长**与**源视频是否自带音轨**两件事 —— 后者决定「混合」要不要降级：
//! `[0:a]` 出现在 filter_complex 里时，源视频没有音轨会让 ffmpeg 直接报错退出，
//! 所以探测结果必须参与参数生成，而不是运行时兜底。
//!
//! 输出写入应用数据目录的 `library-assets`，与素材库共用同一个受 asset 协议覆盖的
//! 目录，前端拿到路径即可直接播放，不需要额外注册作用域。

use std::path::{Path, PathBuf};
use std::process::Command;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager};
use uuid::Uuid;

use super::video_cfr::{hide_child_console, local_or_remote_video_source, resolve_ffmpeg_path};

/// 最短可导出片段。0 长度片段会让 ffmpeg 产出空文件，提前挡掉。
pub(crate) const MIN_TRIM_DURATION_SEC: f64 = 0.1;
/// 判定最小时长时的浮点容差：`5.1 - 5` 在二进制浮点下是 `0.09999999999999964`，
/// 不留容差会出现「前端显示 0.1s 合法、后端判成过短」的错杀。
pub(crate) const TRIM_EPSILON_SEC: f64 = 1e-6;
/// 音量上限（1.0 = 原声）。留出增强空间，但不至于随便就削波失真。
pub(crate) const MAX_AUDIO_VOLUME: f64 = 4.0;
/// 单侧淡入/淡出时长上限。
pub(crate) const MAX_FADE_SEC: f64 = 30.0;
pub(crate) const AUDIO_BITRATE: &str = "192k";
pub(crate) const VIDEO_PRESET: &str = "veryfast";
pub(crate) const VIDEO_CRF: &str = "20";

/// 音轨处理方式。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum AudioMode {
    /// 保留原声（可调音量 / 淡入淡出）。
    Keep,
    /// 整条音轨静音。
    Mute,
    /// 用选中的音轨替换原声。
    Replace,
    /// 原声与新音轨混合。
    Mix,
}

impl AudioMode {
    fn parse(value: Option<&str>) -> Self {
        match value.map(str::trim).map(str::to_ascii_lowercase).as_deref() {
            Some("mute") => Self::Mute,
            Some("replace") => Self::Replace,
            Some("mix") => Self::Mix,
            _ => Self::Keep,
        }
    }

    fn as_str(self) -> &'static str {
        match self {
            Self::Keep => "keep",
            Self::Mute => "mute",
            Self::Replace => "replace",
            Self::Mix => "mix",
        }
    }

    fn uses_external_track(self) -> bool {
        matches!(self, Self::Replace | Self::Mix)
    }
}

/// 一段保留下来的源区间（秒）。
#[derive(Debug, Clone, Deserialize)]
pub struct VideoEditSegmentRequest {
    pub start: f64,
    pub end: f64,
}

/// 前端提交的编辑参数。字段全部可选：缺省即「不裁剪 + 保留原声」。
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VideoEditRequest {
    pub source_path: String,
    /// 保留的片段列表（升序、互不重叠）。传了就走多段拼接，忽略 `trim_start/trim_end`。
    #[serde(default)]
    pub segments: Option<Vec<VideoEditSegmentRequest>>,
    #[serde(default)]
    pub trim_start: Option<f64>,
    #[serde(default)]
    pub trim_end: Option<f64>,
    #[serde(default)]
    pub audio_mode: Option<String>,
    #[serde(default)]
    pub audio_volume: Option<f64>,
    #[serde(default)]
    pub track_path: Option<String>,
    #[serde(default)]
    pub track_volume: Option<f64>,
    #[serde(default)]
    pub fade_in: Option<f64>,
    #[serde(default)]
    pub fade_out: Option<f64>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VideoEditResult {
    pub output_path: String,
    pub duration_sec: Option<f64>,
    /// 实际生效的音轨模式（源视频无音轨时 `mix` 会降级成 `replace`）。
    pub audio_mode: String,
}

/// `ffmpeg -i` 头部探测结果。
#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub(crate) struct MediaProbe {
    pub(crate) duration_sec: Option<f64>,
    pub(crate) has_audio: bool,
    /// 帧率。ffmpeg 只给小数（如 `23.98 fps`），标准档位的还原交给前端。
    pub(crate) fps: Option<f64>,
    /// 视频像素尺寸。多源拼接时要统一到同一个画布尺寸。
    pub(crate) width: Option<u32>,
    pub(crate) height: Option<u32>,
}

/// 一段规范化后的保留区间。
#[derive(Debug, Clone, Copy, PartialEq)]
struct TrimSegment {
    start: f64,
    end: f64,
}

impl TrimSegment {
    fn duration(self) -> f64 {
        (self.end - self.start).max(0.0)
    }
}

/// 校验并收敛后的编辑参数，`build_ffmpeg_args` 只认这个结构。
#[derive(Debug, Clone, PartialEq)]
struct NormalizedEdit {
    /// 至少一段。单段走 `-ss/-t` 快路径，多段走 concat 滤镜。
    segments: Vec<TrimSegment>,
    /// 成片总长（各段之和）。
    total_duration: f64,
    mode: AudioMode,
    volume: f64,
    track_path: Option<String>,
    track_volume: f64,
    fade_in: f64,
    fade_out: f64,
    /// 源视频是否有音轨。多段拼接时要靠它决定 concat 音频还是直接 `-an`。
    has_audio: bool,
}

fn parse_hms(stamp: &str) -> Option<f64> {
    let mut parts = stamp.split(':');
    let hours: f64 = parts.next()?.trim().parse().ok()?;
    let minutes: f64 = parts.next()?.trim().parse().ok()?;
    let seconds: f64 = parts.next()?.trim().parse().ok()?;
    if parts.next().is_some() {
        return None;
    }
    let total = hours * 3600.0 + minutes * 60.0 + seconds;
    if total.is_finite() && total >= 0.0 {
        Some(total)
    } else {
        None
    }
}

/// 从 `ffmpeg -i <file>` 的 stderr 里读时长与是否存在音频流。
///
/// ffmpeg 在没有指定输出文件时以非零码退出，但**头部信息已经打完**，
/// 因此这里只看文本不看退出码。
fn parse_media_probe(text: &str) -> MediaProbe {
    let duration_sec = text.find("Duration:").and_then(|index| {
        let rest = text[index + "Duration:".len()..].trim_start();
        parse_hms(rest.split(',').next()?.trim())
            // `N/A` 等占位值解析失败，视为未知。
            .filter(|value| *value > 0.0)
    });
    let has_audio = text
        .lines()
        .any(|line| line.contains("Stream #") && line.contains("Audio:"));
    let (width, height) = match parse_video_size(text) {
        Some((width, height)) => (Some(width), Some(height)),
        None => (None, None),
    };
    MediaProbe {
        duration_sec,
        has_audio,
        fps: parse_video_fps(text),
        width,
        height,
    }
}

/// 从 `ffmpeg -i` 头部里取视频像素尺寸（形如 `1920x1080`）。
///
/// 多源拼接必须统一画布尺寸：concat 滤镜对不同分辨率的输入直接报错。
fn parse_video_size(text: &str) -> Option<(u32, u32)> {
    for line in text.lines() {
        if !line.contains("Video:") {
            continue;
        }
        for token in line.split([',', ' ']) {
            let Some((raw_width, raw_height)) = token.trim().split_once('x') else {
                continue;
            };
            // `avc1 / 0x31637661` 这种编码标签也含 x，靠「宽度必须大于 0」排掉。
            let (Ok(width), Ok(height)) = (raw_width.parse::<u32>(), raw_height.parse::<u32>())
            else {
                continue;
            };
            if width > 0 && height > 0 && width < 20_000 && height < 20_000 {
                return Some((width, height));
            }
        }
    }
    None
}

/// 从 `ffmpeg -i` 头部里取视频帧率。
///
/// 形如 `..., 1920x1080, 23.98 fps, 23.98 tbr, 90k tbn` —— ffmpeg 只给小数，
/// `23.98` 其实是 24000/1001。还原成标准有理数由前端 `parseProbeFrameRate` 负责，
/// 这里不做猜测：猜错了会让每帧 tick 数偏几个，几十秒后音画就对不上。
fn parse_video_fps(text: &str) -> Option<f64> {
    for line in text.lines() {
        if !line.contains("Video:") {
            continue;
        }
        let Some(index) = line.find(" fps") else {
            continue;
        };
        let token = line[..index]
            .rsplit(|character| character == ' ' || character == ',')
            .next()?
            .trim();
        if let Ok(value) = token.parse::<f64>() {
            if value.is_finite() && value > 0.0 && value < 1_000.0 {
                return Some(value);
            }
        }
    }
    None
}

/// 读一次头部信息。失败（文件不可读 / 远程不可达）时返回默认值，由后续步骤报错。
pub(crate) fn probe_media(ffmpeg: &Path, input: &str) -> MediaProbe {
    let mut command = Command::new(ffmpeg);
    hide_child_console(&mut command);
    let Ok(result) = command
        .args(["-hide_banner", "-i", input])
        .output()
    else {
        return MediaProbe::default();
    };
    parse_media_probe(&String::from_utf8_lossy(&result.stderr))
}

pub(crate) fn sanitize_seconds(value: Option<f64>) -> Option<f64> {
    value.filter(|value| value.is_finite() && *value >= 0.0)
}

/// 区间是否短到不能导出。带容差，避免浮点误差把刚好 0.1s 的片段判死。
pub(crate) fn is_clip_too_short(start: f64, end: f64) -> bool {
    end - start < MIN_TRIM_DURATION_SEC - TRIM_EPSILON_SEC
}

pub(crate) fn clamp_volume(value: Option<f64>) -> f64 {
    match value {
        Some(value) if value.is_finite() => value.clamp(0.0, MAX_AUDIO_VOLUME),
        _ => 1.0,
    }
}

/// 淡入淡出互相挤占时按**用户填写的比例**缩到片段长度内，而不是先把各自夹到片长
/// 再缩放 —— 后者会把「淡入 4s / 淡出 6s」压成等长，丢掉用户想要的轻重关系。
fn resolve_fades(request_in: Option<f64>, request_out: Option<f64>, duration: Option<f64>) -> (f64, f64) {
    let raw_in = sanitize_seconds(request_in).unwrap_or(0.0).min(MAX_FADE_SEC);
    let raw_out = sanitize_seconds(request_out).unwrap_or(0.0).min(MAX_FADE_SEC);
    let Some(total) = duration.filter(|value| *value > 0.0) else {
        return (raw_in, raw_out);
    };
    let sum = raw_in + raw_out;
    if sum <= total {
        return (raw_in.min(total), raw_out.min(total));
    }
    let scale = total / sum;
    (raw_in * scale, raw_out * scale)
}

/// 校验 + 收敛。`probe` 只用于兜底与「混合」降级判断，裁剪区间以用户提交值为准。
fn normalize_edit(request: &VideoEditRequest, probe: MediaProbe) -> Result<NormalizedEdit, String> {
    let source = request.source_path.trim();
    if source.is_empty() {
        return Err("视频来源为空".to_string());
    }

    let requested_mode = AudioMode::parse(request.audio_mode.as_deref());
    let track_path = request
        .track_path
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string);
    if requested_mode.uses_external_track() && track_path.is_none() {
        return Err("请先选择要加入的音轨".to_string());
    }
    let mode = if requested_mode == AudioMode::Mix && !probe.has_audio {
        // 源视频没有音轨，没有可混合的对象 —— 等价于直接换成新音轨。
        AudioMode::Replace
    } else {
        requested_mode
    };

    let probed = probe.duration_sec;

    // ① 取出原始区间：新协议是列表，老协议是单区间（缺 end 表示到片尾）。
    let raw: Vec<(f64, f64)> = match request.segments.as_ref().filter(|list| !list.is_empty()) {
        Some(list) => list.iter().map(|segment| (segment.start, segment.end)).collect(),
        None => {
            let start = sanitize_seconds(request.trim_start).unwrap_or(0.0);
            let end = match sanitize_seconds(request.trim_end).or(probed) {
                Some(value) => value,
                // 探测不到时长、用户也没给终点 —— 不能瞎猜一个长度，明确报错更省事。
                None => return Err("无法读取视频时长，请指定裁剪终点".to_string()),
            };
            vec![(start, end)]
        }
    };

    // ② 逐段校验，并按探测到的真实时长收口（前端拿到的是解码器估算值，常偏大）。
    let mut segments: Vec<TrimSegment> = Vec::with_capacity(raw.len());
    for (index, (start, end)) in raw.into_iter().enumerate() {
        if !start.is_finite() || !end.is_finite() {
            return Err(format!("第 {} 段的起止时间无效", index + 1));
        }
        let start = start.max(0.0);
        let end = match probed {
            Some(total) if total > 0.0 => end.min(total),
            _ => end,
        };
        if is_clip_too_short(start, end) {
            return Err("裁剪区间太短，请至少保留 0.1 秒".to_string());
        }
        segments.push(TrimSegment { start, end });
    }
    if segments.is_empty() {
        return Err("没有可导出的片段".to_string());
    }

    // ③ 排序并合并重叠段。
    // 重叠必须合并掉：同一段画面被导出两遍，在时间轴上完全看不出来，但成片里一定穿帮。
    segments.sort_by(|left, right| {
        left.start
            .partial_cmp(&right.start)
            .unwrap_or(std::cmp::Ordering::Equal)
    });
    let mut merged: Vec<TrimSegment> = Vec::with_capacity(segments.len());
    for segment in segments {
        match merged.last_mut() {
            Some(last) if segment.start < last.end => {
                last.end = last.end.max(segment.end);
            }
            _ => merged.push(segment),
        }
    }

    let total_duration: f64 = merged.iter().map(|segment| segment.duration()).sum();
    if total_duration < MIN_TRIM_DURATION_SEC - TRIM_EPSILON_SEC {
        return Err("裁剪区间太短，请至少保留 0.1 秒".to_string());
    }
    let (fade_in, fade_out) = resolve_fades(request.fade_in, request.fade_out, Some(total_duration));

    Ok(NormalizedEdit {
        segments: merged,
        total_duration,
        mode,
        volume: clamp_volume(request.audio_volume),
        track_path,
        track_volume: clamp_volume(request.track_volume),
        fade_in,
        fade_out,
        has_audio: probe.has_audio,
    })
}

pub(crate) fn fmt_seconds(value: f64) -> String {
    format!("{value:.3}")
}

/// 只生成淡入淡出片段，供「保留 / 替换」直接接在 volume 之后，
/// 供「混合」接在 amix 之后。
pub(crate) fn fade_filter(fade_in: f64, fade_out: f64, duration: Option<f64>) -> Option<String> {
    let mut parts: Vec<String> = Vec::new();
    if fade_in > 0.0 {
        parts.push(format!("afade=t=in:st=0:d={:.3}", fade_in));
    }
    if fade_out > 0.0 {
        // 淡出必须贴着片段结尾，所以起点要用时长反推；时长未知时宁可不做，
        // 也不要写一个越界的时间点让 ffmpeg 报错。
        if let Some(total) = duration.filter(|value| *value > 0.0) {
            let start = (total - fade_out).max(0.0);
            parts.push(format!("afade=t=out:st={:.3}:d={:.3}", start, fade_out));
        }
    }
    if parts.is_empty() {
        None
    } else {
        Some(parts.join(","))
    }
}

fn audio_filter_chain(volume: f64, fade_in: f64, fade_out: f64, duration: Option<f64>) -> Option<String> {
    let mut parts: Vec<String> = Vec::new();
    if (volume - 1.0).abs() > 0.001 {
        parts.push(format!("volume={volume:.3}"));
    }
    if let Some(fades) = fade_filter(fade_in, fade_out, duration) {
        parts.push(fades);
    }
    if parts.is_empty() {
        None
    } else {
        Some(parts.join(","))
    }
}

/// 拼 ffmpeg 参数。纯函数，好断言。
///
/// 两条路径：
/// - **单段** → `-ss` 定位 + `-t` 截长，不经过滤镜图，最快；
/// - **多段** → 每段单独开一个输入再 concat，见 `build_multi_segment_args`。
fn build_ffmpeg_args(input: &str, edit: &NormalizedEdit, output: &Path) -> Vec<String> {
    if edit.segments.len() > 1 {
        build_multi_segment_args(input, edit, output)
    } else {
        build_single_segment_args(input, edit, output)
    }
}

fn base_ffmpeg_args() -> Vec<String> {
    ["-y", "-hide_banner", "-loglevel", "error"]
        .iter()
        .map(|value| value.to_string())
        .collect()
}

/// 视频编码参数。
///
/// `scale_in_graph` 为真时**不加 `-vf`**：多段路径的缩放已经写进 filter_complex，
/// 同时给 `-vf` 会让 ffmpeg 报「simple filtergraph 与 complex filtergraph 冲突」。
fn push_video_encode_args(args: &mut Vec<String>, scale_in_graph: bool, output: &Path) {
    args.push("-c:v".to_string());
    args.push("libx264".to_string());
    args.push("-preset".to_string());
    args.push(VIDEO_PRESET.to_string());
    args.push("-crf".to_string());
    args.push(VIDEO_CRF.to_string());
    args.push("-pix_fmt".to_string());
    args.push("yuv420p".to_string());
    if !scale_in_graph {
        // H.264 要求宽高为偶数，奇数尺寸的源（手机竖屏常见 1081）会让编码直接失败。
        args.push("-vf".to_string());
        args.push("scale=trunc(iw/2)*2:trunc(ih/2)*2".to_string());
    }
    args.push("-movflags".to_string());
    args.push("+faststart".to_string());
    args.push(output.to_string_lossy().to_string());
}

fn push_audio_encode_args(args: &mut Vec<String>) {
    args.push("-c:a".to_string());
    args.push("aac".to_string());
    args.push("-b:a".to_string());
    args.push(AUDIO_BITRATE.to_string());
}

/// 单段：原实现，走 `-ss/-t` 快路径。
fn build_single_segment_args(input: &str, edit: &NormalizedEdit, output: &Path) -> Vec<String> {
    let mut args = base_ffmpeg_args();
    let segment = edit.segments[0];

    // `-ss` 放在 `-i` 之前：先按关键帧跳转再解码丢弃，配合重新编码可做到帧级准确，
    // 比放在后面（先全解码再丢弃）快得多。
    if segment.start > 0.0 {
        args.push("-ss".to_string());
        args.push(fmt_seconds(segment.start));
    }
    args.push("-i".to_string());
    args.push(input.to_string());

    if edit.mode.uses_external_track() {
        if let Some(track) = edit.track_path.as_deref() {
            // 新音轨与画面用同一个起点裁，保证「裁剪后音画仍然对得上」。
            if segment.start > 0.0 {
                args.push("-ss".to_string());
                args.push(fmt_seconds(segment.start));
            }
            args.push("-i".to_string());
            args.push(track.to_string());
        }
    }

    let duration = Some(segment.duration()).filter(|value| *value > 0.0);
    if let Some(duration) = duration {
        args.push("-t".to_string());
        args.push(fmt_seconds(duration));
    }

    // 显式 map 之后 ffmpeg 不再做自动流选择，只映射视频轨即可。
    args.push("-map".to_string());
    args.push("0:v:0".to_string());

    match edit.mode {
        AudioMode::Keep => {
            // `?` = 源视频没有音轨时不报错，直接输出纯画面。
            args.push("-map".to_string());
            args.push("0:a:0?".to_string());
            if let Some(chain) = audio_filter_chain(edit.volume, edit.fade_in, edit.fade_out, duration) {
                args.push("-af".to_string());
                args.push(chain);
            }
            push_audio_encode_args(&mut args);
        }
        AudioMode::Mute => {
            args.push("-an".to_string());
        }
        AudioMode::Replace => {
            args.push("-map".to_string());
            args.push("1:a:0".to_string());
            if let Some(chain) = audio_filter_chain(edit.track_volume, edit.fade_in, edit.fade_out, duration) {
                args.push("-af".to_string());
                args.push(chain);
            }
            push_audio_encode_args(&mut args);
        }
        AudioMode::Mix => {
            // duration=first 让混音长度跟着画面走；normalize=0 保留各自音量，
            // 否则 ffmpeg 会按输入数量自动衰减，调完音量听起来反而更小。
            let mut graph = format!(
                "[0:a]volume={:.3}[a0];[1:a]volume={:.3}[a1];[a0][a1]amix=inputs=2:duration=first:dropout_transition=0:normalize=0[am]",
                edit.volume, edit.track_volume
            );
            match fade_filter(edit.fade_in, edit.fade_out, duration) {
                Some(fades) => graph.push_str(&format!(";[am]{fades}[aout]")),
                None => graph.push_str(";[am]anull[aout]"),
            }
            args.push("-filter_complex".to_string());
            args.push(graph);
            args.push("-map".to_string());
            args.push("[aout]".to_string());
            push_audio_encode_args(&mut args);
        }
    }

    push_video_encode_args(&mut args, false, output);
    args
}

/// 多段：每段一个输入，再 `concat`。
///
/// 🔴 **每段单独 `-ss/-t` 开输入**，而不是「一个输入 + 多个 trim 滤镜」：
/// 后者会让 ffmpeg 把整片解码一遍再丢弃，长视频直接卡到不可用；前者每段只 seek 并解一小截。
///
/// 代价是同一文件被打开多次，但 ffmpeg 对本地文件 duplicate input 不会重复解码未用到的部分。
fn build_multi_segment_args(input: &str, edit: &NormalizedEdit, output: &Path) -> Vec<String> {
    let mut args = base_ffmpeg_args();
    let count = edit.segments.len();

    for segment in &edit.segments {
        if segment.start > 0.0 {
            args.push("-ss".to_string());
            args.push(fmt_seconds(segment.start));
        }
        // 作为**输入**选项的 `-t` 只限制这一路的读取长度，不影响成片总长。
        args.push("-t".to_string());
        args.push(fmt_seconds(segment.duration()));
        args.push("-i".to_string());
        args.push(input.to_string());
    }

    let track_index = count;
    let has_track_input = if edit.mode.uses_external_track() {
        if let Some(track) = edit.track_path.as_deref() {
            // 配乐对齐的是**成片**时间轴：从 0 开始，不是源视频的某个位置。
            // 🔴 必须同时限长：配乐通常比成片长，不限的话容器时长会被拖到配乐长度，
            // 末尾多出一段「黑场 + 声音还在响」。
            args.push("-t".to_string());
            args.push(fmt_seconds(edit.total_duration));
            args.push("-i".to_string());
            args.push(track.to_string());
            true
        } else {
            false
        }
    } else {
        false
    };

    let (graph, audio_label) = build_multi_segment_graph(edit, track_index, has_track_input);
    args.push("-filter_complex".to_string());
    args.push(graph);
    args.push("-map".to_string());
    args.push("[vout]".to_string());

    match audio_label {
        Some(label) => {
            args.push("-map".to_string());
            args.push(label);
            push_audio_encode_args(&mut args);
        }
        None => args.push("-an".to_string()),
    }

    push_video_encode_args(&mut args, true, output);
    args
}

/// 多段的滤镜图。返回 `(graph, 音频输出标签)`；音频标签为 `None` 表示成片没有音轨。
fn build_multi_segment_graph(
    edit: &NormalizedEdit,
    track_index: usize,
    has_track_input: bool,
) -> (String, Option<String>) {
    let count = edit.segments.len();
    let mut parts: Vec<String> = Vec::with_capacity(count * 2 + 4);

    for index in 0..count {
        // setpts 把每段的起点归零，否则 concat 会按原始时间戳拼接、段与段之间出现黑场。
        parts.push(format!("[{index}:v]setpts=PTS-STARTPTS,setsar=1[v{index}]"));
    }
    let video_inputs: String = (0..count).map(|index| format!("[v{index}]")).collect();
    parts.push(format!("{video_inputs}concat=n={count}:v=1:a=0[vcat]"));
    parts.push("[vcat]scale=trunc(iw/2)*2:trunc(ih/2)*2[vout]".to_string());

    // 只有真正要用原声时才拼源音频（Keep / Mix）。
    // Mute 拼了没人接、Replace 拼了也没人接 —— 两种情况 ffmpeg 都会报
    // "has an unconnected output" 直接失败，而不是忽略。
    let uses_source_audio =
        edit.has_audio && matches!(edit.mode, AudioMode::Keep | AudioMode::Mix);
    let mut source_audio_label: Option<String> = None;
    if uses_source_audio {
        for index in 0..count {
            parts.push(format!("[{index}:a]asetpts=PTS-STARTPTS[a{index}]"));
        }
        let audio_inputs: String = (0..count).map(|index| format!("[a{index}]")).collect();
        parts.push(format!("{audio_inputs}concat=n={count}:v=0:a=1[acat]"));
        source_audio_label = Some("[acat]".to_string());
    }

    let total = Some(edit.total_duration);
    let audio_label = match edit.mode {
        AudioMode::Mute => None,
        AudioMode::Keep => source_audio_label.map(|label| {
            let chain = audio_filter_chain(edit.volume, edit.fade_in, edit.fade_out, total)
                .unwrap_or_else(|| "anull".to_string());
            parts.push(format!("{label}{chain}[aout]"));
            "[aout]".to_string()
        }),
        AudioMode::Replace => {
            let chain = audio_filter_chain(edit.track_volume, edit.fade_in, edit.fade_out, total)
                .unwrap_or_else(|| "anull".to_string());
            parts.push(format!("[{track_index}:a]{chain}[aout]"));
            Some("[aout]".to_string())
        }
        AudioMode::Mix => {
            let Some(source_label) = source_audio_label else {
                // 没有原声就谈不上混合；调用方已把这种情形降级，这里只做兜底。
                if has_track_input {
                    let chain = audio_filter_chain(edit.track_volume, edit.fade_in, edit.fade_out, total)
                        .unwrap_or_else(|| "anull".to_string());
                    parts.push(format!("[{track_index}:a]{chain}[aout]"));
                    return (parts.join(";"), Some("[aout]".to_string()));
                }
                return (parts.join(";"), None);
            };
            parts.push(format!("{source_label}volume={:.3}[av]", edit.volume));
            parts.push(format!("[{track_index}:a]volume={:.3}[at]", edit.track_volume));
            parts.push(
                "[av][at]amix=inputs=2:duration=first:dropout_transition=0:normalize=0[am]".to_string(),
            );
            match fade_filter(edit.fade_in, edit.fade_out, total) {
                Some(fades) => parts.push(format!("[am]{fades}[aout]")),
                None => parts.push("[am]anull[aout]".to_string()),
            }
            Some("[aout]".to_string())
        }
    };

    (parts.join(";"), audio_label)
}

/// 执行一次视频编辑，返回新文件路径。
#[tauri::command]
pub async fn render_video_edit(
    app: AppHandle,
    request: VideoEditRequest,
) -> Result<VideoEditResult, String> {
    // 剪辑导出是一次完整重编码（分钟级）。非 async 命令跑在主线程，会把整个界面
    // 冻在「导出中」；挪到阻塞线程池。
    tauri::async_runtime::spawn_blocking(move || render_video_edit_blocking(app, request))
        .await
        .map_err(|error| format!("导出视频失败: {error}"))?
}

/// 视频探测结果：画布「扒视频」用 `hasAudio` 决定要不要拉上音频模型那一路。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VideoAudioProbe {
    pub has_audio: bool,
    pub duration_sec: Option<f64>,
    /// 视频帧率（ffmpeg 报的小数，如 23.98）。前端负责还原成 24000/1001 这类有理数。
    pub fps: Option<f64>,
}

/// 探测视频有没有音频流。
///
/// 没有音轨的片子（AI 生成素材、渲染动画、纯画面录屏）在双模型链路里必然卡在
/// 「音频听写」那一步，报出来的还是「无法识别台词与音效」——用户看到的是失败，
/// 其实只靠画面就能写拉片剧本。这里提前问一次，前端直接改走视觉单模型。
#[tauri::command]
pub async fn probe_video_audio(
    app: AppHandle,
    source_path: String,
) -> Result<VideoAudioProbe, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let input = local_or_remote_video_source(&source_path)
            .ok_or_else(|| "不支持的视频来源，无法探测音轨".to_string())?;
        let ffmpeg = resolve_ffmpeg_path(&app)
            .ok_or_else(|| "未找到 ffmpeg，无法探测音轨".to_string())?;
        let probe = probe_media(&ffmpeg, &input);
        Ok(VideoAudioProbe {
            has_audio: probe.has_audio,
            duration_sec: probe.duration_sec,
            fps: probe.fps,
        })
    })
    .await
    .map_err(|error| format!("探测音轨失败: {error}"))?
}

/// 音画分离结果：画面文件（无音轨）与音轨文件。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AvSplitResult {
    pub video_path: String,
    pub audio_path: String,
    pub duration_sec: Option<f64>,
    /// 源视频是否真的带音轨；false 时 `audio_path` 是与画面等长的静音轨。
    pub has_audio: bool,
}

/// 把一段视频拆成「纯画面」和「独立音轨」两个文件。
///
/// 一次 ffmpeg 调用同时写两个输出：画面用 libx264 重编码保证 WebView 能播，
/// 音轨用 AAC 装进 m4a。源没有音轨时，用 lavfi 造一条等长静音，仍然交付两个文件——
/// 用户点一次按钮就该拿到两个下游节点，而不是先报一个「没有音轨」再让人猜。
#[tauri::command]
pub async fn split_audio_video(app: AppHandle, source_path: String) -> Result<AvSplitResult, String> {
    tauri::async_runtime::spawn_blocking(move || split_audio_video_blocking(app, source_path))
        .await
        .map_err(|error| format!("音画分离失败: {error}"))?
}

/// 纯函数，便于单测：拼出一次 ffmpeg 双输出的参数。
fn build_av_split_args(
    input: &str,
    video_output: &str,
    audio_output: &str,
    has_audio: bool,
    duration_sec: Option<f64>,
) -> Result<Vec<String>, String> {
    let mut args = vec![
        "-y".to_string(),
        "-hide_banner".to_string(),
        "-loglevel".to_string(),
        "error".to_string(),
        "-i".to_string(),
        input.to_string(),
    ];

    // 没有音轨时先声明一条有限长度的 lavfi 静音输入，再在第二个输出里 map 它。
    // 两个输入必须在任何输出文件之前声明，否则 ffmpeg 会把后面的 -i 当成输出选项。
    let audio_input_index = if has_audio { 0 } else { 1 };
    if !has_audio {
        let duration = duration_sec
            .filter(|value| value.is_finite() && *value > 0.0)
            .ok_or_else(|| "无法探测源视频时长，不能生成音轨".to_string())?;
        args.extend([
            "-f".to_string(),
            "lavfi".to_string(),
            "-t".to_string(),
            format!("{duration:.3}"),
            "-i".to_string(),
            "anullsrc=r=44100:cl=stereo".to_string(),
        ]);
    }

    args.extend([
        "-map".to_string(),
        "0:v:0".to_string(),
        "-an".to_string(),
        "-c:v".to_string(),
        "libx264".to_string(),
        "-preset".to_string(),
        VIDEO_PRESET.to_string(),
        "-crf".to_string(),
        VIDEO_CRF.to_string(),
        "-pix_fmt".to_string(),
        "yuv420p".to_string(),
        "-vf".to_string(),
        "scale=trunc(iw/2)*2:trunc(ih/2)*2".to_string(),
        "-movflags".to_string(),
        "+faststart".to_string(),
        video_output.to_string(),
    ]);
    args.extend([
        "-map".to_string(),
        format!("{audio_input_index}:a:0"),
        "-vn".to_string(),
        "-c:a".to_string(),
        "aac".to_string(),
        "-b:a".to_string(),
        AUDIO_BITRATE.to_string(),
        audio_output.to_string(),
    ]);
    Ok(args)
}

fn split_audio_video_blocking(app: AppHandle, source_path: String) -> Result<AvSplitResult, String> {
    let input = local_or_remote_video_source(&source_path)
        .ok_or_else(|| "不支持的视频来源，无法分离音画".to_string())?;
    let is_remote = input.starts_with("http://") || input.starts_with("https://");
    if !is_remote && !Path::new(&input).is_file() {
        return Err(format!("视频文件不存在: {input}"));
    }

    let mut ffmpeg = resolve_ffmpeg_path(&app);
    if ffmpeg.is_none() {
        super::pajuben::ensure_ffmpeg(&app)
            .map_err(|error| format!("未找到 ffmpeg，无法分离音画：{error}"))?;
        ffmpeg = resolve_ffmpeg_path(&app);
    }
    let ffmpeg = ffmpeg.ok_or_else(|| "未找到 ffmpeg，无法分离音画".to_string())?;
    let probe = probe_media(&ffmpeg, &input);

    let directory = app
        .path()
        .app_data_dir()
        .map_err(|error| format!("无法定位应用数据目录: {error}"))?
        .join("library-assets");
    std::fs::create_dir_all(&directory)
        .map_err(|error| format!("无法创建素材目录: {error}"))?;
    let id = Uuid::new_v4();
    let video_output = directory.join(format!("{id}-video.mp4"));
    let audio_output = directory.join(format!("{id}-audio.m4a"));
    let video_output_str = video_output.to_string_lossy().to_string();
    let audio_output_str = audio_output.to_string_lossy().to_string();

    let args = build_av_split_args(
        &input,
        &video_output_str,
        &audio_output_str,
        probe.has_audio,
        probe.duration_sec,
    )?;
    let mut command = Command::new(&ffmpeg);
    hide_child_console(&mut command);
    let result = command
        .args(&args)
        .output()
        .map_err(|error| format!("无法启动 ffmpeg: {error}"))?;
    if !result.status.success() {
        let _ = std::fs::remove_file(&video_output);
        let _ = std::fs::remove_file(&audio_output);
        let detail = String::from_utf8_lossy(&result.stderr).trim().to_string();
        return Err(if detail.is_empty() {
            format!("音画分离失败 (exit: {:?})", result.status)
        } else {
            format!("音画分离失败: {detail}")
        });
    }

    for (path, label) in [(&video_output, "画面"), (&audio_output, "音轨")] {
        let empty_or_missing = path
            .metadata()
            .map(|metadata| metadata.len() == 0)
            .unwrap_or(true);
        if empty_or_missing {
            let _ = std::fs::remove_file(&video_output);
            let _ = std::fs::remove_file(&audio_output);
            return Err(format!("ffmpeg 未生成有效的{label}文件"));
        }
    }

    Ok(AvSplitResult {
        video_path: video_output_str,
        audio_path: audio_output_str,
        duration_sec: probe.duration_sec,
        has_audio: probe.has_audio,
    })
}

fn render_video_edit_blocking(
    app: AppHandle,
    request: VideoEditRequest,
) -> Result<VideoEditResult, String> {
    let input = local_or_remote_video_source(&request.source_path)
        .ok_or_else(|| "不支持的视频来源，无法编辑".to_string())?;
    let is_remote = input.starts_with("http://") || input.starts_with("https://");
    if !is_remote && !Path::new(&input).is_file() {
        return Err(format!("视频文件不存在: {input}"));
    }

    // 随包 / 系统 PATH / 已下载都找不到时，再走一次「按需准备」：Windows 从国内镜像
    // 下载，macOS 用 Homebrew 安装。直接报「未找到 ffmpeg」会把用户堵死在死路上。
    let mut ffmpeg = resolve_ffmpeg_path(&app);
    if ffmpeg.is_none() {
        super::pajuben::ensure_ffmpeg(&app)
            .map_err(|error| format!("未找到 ffmpeg，无法编辑视频：{error}"))?;
        // `ensure_ffmpeg` 命中已有时返回的是目录，落地后统一按可执行文件路径重新解析。
        ffmpeg = resolve_ffmpeg_path(&app);
    }
    let ffmpeg = ffmpeg.ok_or_else(|| "未找到 ffmpeg，无法编辑视频".to_string())?;
    let probe = probe_media(&ffmpeg, &input);
    let edit = normalize_edit(&request, probe)?;

    if let Some(track) = edit.track_path.as_deref() {
        let track_remote = track.starts_with("http://") || track.starts_with("https://");
        if !track_remote && !Path::new(track).is_file() {
            return Err(format!("音轨文件不存在: {track}"));
        }
    }

    let directory = app
        .path()
        .app_data_dir()
        .map_err(|error| format!("无法定位应用数据目录: {error}"))?
        .join("library-assets");
    std::fs::create_dir_all(&directory)
        .map_err(|error| format!("无法创建素材目录: {error}"))?;
    let output: PathBuf = directory.join(format!("{}.mp4", Uuid::new_v4()));

    let args = build_ffmpeg_args(&input, &edit, &output);
    let mut command = Command::new(&ffmpeg);
    hide_child_console(&mut command);
    let result = command
        .args(&args)
        .output()
        .map_err(|error| format!("无法启动 ffmpeg: {error}"))?;
    if !result.status.success() {
        let _ = std::fs::remove_file(&output);
        let detail = String::from_utf8_lossy(&result.stderr).trim().to_string();
        return Err(if detail.is_empty() {
            format!("视频编辑失败 (exit: {:?})", result.status)
        } else {
            format!("视频编辑失败: {detail}")
        });
    }
    let empty_or_missing = output
        .metadata()
        .map(|metadata| metadata.len() == 0)
        .unwrap_or(true);
    if empty_or_missing {
        let _ = std::fs::remove_file(&output);
        return Err("ffmpeg 未生成有效的视频文件".to_string());
    }

    let output_path = output.to_string_lossy().to_string();
    // 成片时长 = 各保留段之和（多段就是求和），拿不到再回头探测一次输出文件。
    let duration_sec = Some(edit.total_duration)
        .filter(|value| *value > 0.0)
        .or_else(|| probe_media(&ffmpeg, &output_path).duration_sec);

    Ok(VideoEditResult {
        output_path,
        duration_sec,
        audio_mode: edit.mode.as_str().to_string(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn base_request() -> VideoEditRequest {
        VideoEditRequest {
            source_path: "/tmp/clip.mp4".to_string(),
            segments: None,
            trim_start: None,
            trim_end: None,
            audio_mode: None,
            audio_volume: None,
            track_path: None,
            track_volume: None,
            fade_in: None,
            fade_out: None,
        }
    }

    fn probe_with_audio(duration: f64) -> MediaProbe {
        MediaProbe {
            duration_sec: Some(duration),
            has_audio: true,
            fps: Some(30.0),
            width: Some(640),
            height: Some(360),
        }
    }

    #[test]
    fn parses_hms_stamps() {
        assert_eq!(parse_hms("00:00:06.00"), Some(6.0));
        assert_eq!(parse_hms("01:02:03.500"), Some(3723.5));
        assert_eq!(parse_hms("00:00:00.00"), Some(0.0));
        assert_eq!(parse_hms("N/A"), None);
        assert_eq!(parse_hms("00:06"), None);
    }

    #[test]
    fn parses_ffmpeg_header_output() {
        let stderr = "ffmpeg version 7.0\n\
Input #0, mov,mp4,m4a,3gp,3g2,mj2, from 'clip.mp4':\n\
  Metadata:\n\
    major_brand     : isom\n\
  Duration: 00:00:06.00, start: 0.000000, bitrate: 118 kb/s\n\
  Stream #0:0[0x1](und): Video: h264 (High) (avc1), yuv420p, 320x240, 30 fps\n\
  Stream #0:1[0x2](und): Audio: aac (LC) (mp4a), 44100 Hz, mono\n\
At least one output file must be specified\n";
        let probe = parse_media_probe(stderr);
        assert_eq!(probe.duration_sec, Some(6.0));
        assert!(probe.has_audio);
        assert_eq!(probe.fps, Some(30.0));
    }

    #[test]
    fn detects_missing_audio_track() {
        let stderr = "  Duration: 00:00:04.50, start: 0.000000, bitrate: 60 kb/s\n\
  Stream #0:0: Video: h264, yuv420p, 320x240\n";
        let probe = parse_media_probe(stderr);
        assert_eq!(probe.duration_sec, Some(4.5));
        assert!(!probe.has_audio);
    }

    #[test]
    fn unknown_duration_is_none() {
        assert_eq!(parse_media_probe("no header here").duration_sec, None);
        assert_eq!(
            parse_media_probe("  Duration: N/A, start: 0.000000\n").duration_sec,
            None
        );
    }

    #[test]
    fn clamps_volume_to_supported_range() {
        assert_eq!(clamp_volume(None), 1.0);
        assert_eq!(clamp_volume(Some(f64::NAN)), 1.0);
        assert_eq!(clamp_volume(Some(-3.0)), 0.0);
        assert_eq!(clamp_volume(Some(1.5)), 1.5);
        assert_eq!(clamp_volume(Some(99.0)), MAX_AUDIO_VOLUME);
    }

    #[test]
    fn scales_fades_that_do_not_fit_the_clip() {
        let (fade_in, fade_out) = resolve_fades(Some(4.0), Some(6.0), Some(5.0));
        assert!((fade_in - 2.0).abs() < 1e-6, "fade_in={fade_in}");
        assert!((fade_out - 3.0).abs() < 1e-6, "fade_out={fade_out}");
        assert!(fade_in + fade_out <= 5.0 + 1e-6);
    }

    #[test]
    fn keeps_fades_when_duration_unknown() {
        let (fade_in, fade_out) = resolve_fades(Some(1.0), Some(2.0), None);
        assert_eq!((fade_in, fade_out), (1.0, 2.0));
        // 上限始终生效，避免用户拖出一个荒唐的数值。
        let (capped, _) = resolve_fades(Some(999.0), None, None);
        assert_eq!(capped, MAX_FADE_SEC);
    }

    #[test]
    fn resolves_trim_to_probed_duration() {
        let mut request = base_request();
        request.trim_start = Some(1.0);
        request.trim_end = Some(99.0);
        let edit = normalize_edit(&request, probe_with_audio(6.0)).expect("normalizes");
        assert_eq!(edit.segments, vec![TrimSegment { start: 1.0, end: 6.0 }]);
        assert_eq!(edit.total_duration, 5.0);
    }

    #[test]
    fn trim_without_end_runs_to_the_clip_end() {
        let mut request = base_request();
        request.trim_start = Some(2.0);
        let edit = normalize_edit(&request, probe_with_audio(6.0)).expect("normalizes");
        // 没给终点 = 一直到片尾；探测到的 6.0 就是终点。
        assert_eq!(edit.segments, vec![TrimSegment { start: 2.0, end: 6.0 }]);
        assert_eq!(edit.total_duration, 4.0);
    }

    #[test]
    fn rejects_too_short_and_out_of_range_trims() {
        let mut too_short = base_request();
        too_short.trim_start = Some(1.0);
        too_short.trim_end = Some(1.05);
        assert!(normalize_edit(&too_short, probe_with_audio(6.0)).is_err());

        let mut past_end = base_request();
        past_end.trim_start = Some(7.0);
        assert!(normalize_edit(&past_end, probe_with_audio(6.0)).is_err());
    }

    #[test]
    fn accepts_a_clip_exactly_at_the_minimum_length() {
        // 5.1 - 5 在二进制浮点下是 0.09999999999999964，容差不生效就会被错杀。
        let mut request = base_request();
        request.trim_start = Some(5.0);
        request.trim_end = Some(5.1);
        let edit = normalize_edit(&request, probe_with_audio(10.0)).expect("0.1s clip is allowed");
        assert!((edit.total_duration - 0.1).abs() < 1e-6);
    }

    #[test]
    fn degrades_mix_to_replace_without_source_audio() {
        let mut request = base_request();
        request.audio_mode = Some("mix".to_string());
        request.track_path = Some("/tmp/music.m4a".to_string());
        let no_audio = MediaProbe {
            duration_sec: Some(6.0),
            has_audio: false,
            fps: Some(30.0),
            width: Some(640),
            height: Some(360),
        };
        assert_eq!(normalize_edit(&request, no_audio).expect("normalizes").mode, AudioMode::Replace);
        assert_eq!(
            normalize_edit(&request, probe_with_audio(6.0)).expect("normalizes").mode,
            AudioMode::Mix
        );
    }

    #[test]
    fn requires_a_track_for_replace_and_mix() {
        let mut request = base_request();
        request.audio_mode = Some("replace".to_string());
        assert!(normalize_edit(&request, probe_with_audio(6.0)).is_err());
        request.audio_mode = Some("mute".to_string());
        assert!(normalize_edit(&request, probe_with_audio(6.0)).is_ok());
    }

    #[test]
    fn unknown_audio_mode_defaults_to_keep() {
        assert_eq!(AudioMode::parse(None), AudioMode::Keep);
        assert_eq!(AudioMode::parse(Some(" KEEP ")), AudioMode::Keep);
        assert_eq!(AudioMode::parse(Some("weird")), AudioMode::Keep);
        assert_eq!(AudioMode::parse(Some("MUTE")), AudioMode::Mute);
    }

    fn args_of(edit: &NormalizedEdit) -> Vec<String> {
        build_ffmpeg_args("/tmp/in.mp4", edit, Path::new("/tmp/out.mp4"))
    }

    fn arg_value(args: &[String], flag: &str) -> Option<String> {
        args.iter().position(|arg| arg == flag).and_then(|index| args.get(index + 1).cloned()
        )
    }

    #[test]
    fn keep_mode_maps_audio_optionally() {
        let request = base_request();
        let edit = normalize_edit(&request, probe_with_audio(6.0)).expect("normalizes");
        let args = args_of(&edit);
        assert_eq!(arg_value(&args, "-map"), Some("0:v:0".to_string()));
        assert!(args.contains(&"0:a:0?".to_string()));
        // 音量/淡入淡出都没改，不生成多余的滤镜。
        assert!(!args.contains(&"-af".to_string()));
        assert_eq!(args.last().map(String::as_str), Some("/tmp/out.mp4"));
    }

    #[test]
    fn keep_mode_writes_volume_and_fade_filters() {
        let mut request = base_request();
        request.audio_volume = Some(1.5);
        request.fade_in = Some(0.5);
        request.fade_out = Some(1.0);
        let edit = normalize_edit(&request, probe_with_audio(10.0)).expect("normalizes");
        let chain = arg_value(&args_of(&edit), "-af").expect("has audio filter");
        assert!(chain.contains("volume=1.500"), "chain={chain}");
        assert!(chain.contains("afade=t=in:st=0:d=0.500"), "chain={chain}");
        assert!(chain.contains("afade=t=out:st=9.000:d=1.000"), "chain={chain}");
    }

    #[test]
    fn mute_mode_drops_the_audio_track() {
        let mut request = base_request();
        request.audio_mode = Some("mute".to_string());
        let edit = normalize_edit(&request, probe_with_audio(6.0)).expect("normalizes");
        let args = args_of(&edit);
        assert!(args.contains(&"-an".to_string()));
        assert!(!args.contains(&"-af".to_string()));
    }

    #[test]
    fn replace_mode_maps_the_new_track() {
        let mut request = base_request();
        request.audio_mode = Some("replace".to_string());
        request.track_path = Some("/tmp/music.m4a".to_string());
        request.track_volume = Some(0.8);
        request.trim_start = Some(2.0);
        let edit = normalize_edit(&request, probe_with_audio(10.0)).expect("normalizes");
        let args = args_of(&edit);
        assert_eq!(
            args.iter().filter(|arg| arg.as_str() == "-i").count(),
            2,
            "args={args:?}"
        );
        assert!(args.contains(&"1:a:0".to_string()));
        // 两个输入都要带同一个 -ss，音画才不会错位。
        assert_eq!(args.iter().filter(|arg| arg.as_str() == "-ss").count(), 2);
        assert_eq!(
            arg_value(&args, "-af"),
            Some("volume=0.800".to_string()),
            "args={args:?}"
        );
    }

    #[test]
    fn mix_mode_builds_an_amix_filtergraph() {
        let mut request = base_request();
        request.audio_mode = Some("mix".to_string());
        request.track_path = Some("/tmp/music.m4a".to_string());
        request.audio_volume = Some(1.2);
        request.track_volume = Some(0.4);
        request.fade_out = Some(0.5);
        let edit = normalize_edit(&request, probe_with_audio(10.0)).expect("normalizes");
        let args = args_of(&edit);
        let graph = arg_value(&args, "-filter_complex").expect("has filtergraph");
        assert!(graph.contains("[0:a]volume=1.200[a0]"), "graph={graph}");
        assert!(graph.contains("[1:a]volume=0.400[a1]"), "graph={graph}");
        assert!(graph.contains("amix=inputs=2:duration=first"), "graph={graph}");
        assert!(graph.ends_with("[am]afade=t=out:st=9.500:d=0.500[aout]"), "graph={graph}");
        assert!(args.contains(&"[aout]".to_string()));
    }

    #[test]
    fn trim_window_is_forwarded_to_ffmpeg() {
        let mut request = base_request();
        request.trim_start = Some(1.5);
        request.trim_end = Some(4.0);
        let edit = normalize_edit(&request, probe_with_audio(10.0)).expect("normalizes");
        let args = args_of(&edit);
        assert_eq!(arg_value(&args, "-ss"), Some("1.500".to_string()));
        assert_eq!(arg_value(&args, "-t"), Some("2.500".to_string()));
    }

    fn segment_request(ranges: &[(f64, f64)]) -> VideoEditRequest {
        let mut request = base_request();
        request.segments = Some(
            ranges
                .iter()
                .map(|(start, end)| VideoEditSegmentRequest { start: *start, end: *end })
                .collect(),
        );
        request
    }

    #[test]
    fn multi_segment_opens_one_input_per_segment() {
        let request = segment_request(&[(0.0, 2.0), (6.0, 10.0)]);
        let edit = normalize_edit(&request, probe_with_audio(10.0)).expect("normalizes");
        let args = args_of(&edit);

        // 两个输入都是同一个源文件 —— 每段各自 seek，不整片解码。
        assert_eq!(args.iter().filter(|arg| arg.as_str() == "-i").count(), 2);
        assert_eq!(arg_value(&args, "-t"), Some("2.000".to_string()));
        let graph = arg_value(&args, "-filter_complex").expect("has filtergraph");
        assert!(graph.contains("[0:v]setpts=PTS-STARTPTS"), "graph={graph}");
        assert!(graph.contains("concat=n=2:v=1:a=0[vcat]"), "graph={graph}");
        assert!(graph.contains("[vcat]scale=trunc"), "graph={graph}");
        // 音频也要一段段拼起来，否则接缝处会断。
        assert!(graph.contains("concat=n=2:v=0:a=1[acat]"), "graph={graph}");
        assert!(graph.ends_with("[acat]anull[aout]"), "graph={graph}");
        assert!(args.contains(&"[vout]".to_string()));
        assert!(args.contains(&"[aout]".to_string()));
    }

    #[test]
    fn multi_segment_does_not_emit_vf_alongside_filtergraph() {
        let request = segment_request(&[(0.0, 2.0), (4.0, 5.0)]);
        let edit = normalize_edit(&request, probe_with_audio(10.0)).expect("normalizes");
        let args = args_of(&edit);
        // 同时给 -vf 和 -filter_complex 会被 ffmpeg 直接拒绝，缩放必须只在图里做。
        assert!(!args.contains(&"-vf".to_string()), "args={args:?}");
    }

    #[test]
    fn multi_segment_mute_drops_audio_entirely() {
        let mut request = segment_request(&[(0.0, 2.0), (4.0, 5.0)]);
        request.audio_mode = Some("mute".to_string());
        let edit = normalize_edit(&request, probe_with_audio(10.0)).expect("normalizes");
        let args = args_of(&edit);
        assert!(args.contains(&"-an".to_string()));
        let graph = arg_value(&args, "-filter_complex").expect("has filtergraph");
        assert!(!graph.contains("[acat]"), "graph={graph}");
    }

    #[test]
    fn multi_segment_track_starts_at_zero_of_the_output() {
        let mut request = segment_request(&[(2.0, 4.0), (6.0, 8.0)]);
        request.audio_mode = Some("replace".to_string());
        request.track_path = Some("/tmp/music.m4a".to_string());
        let edit = normalize_edit(&request, probe_with_audio(10.0)).expect("normalizes");
        let args = args_of(&edit);

        assert_eq!(args.iter().filter(|arg| arg.as_str() == "-i").count(), 3);
        // 三段输入里只有前两段（正片）带 -ss，配乐从成片 0 点开始。
        assert_eq!(args.iter().filter(|arg| arg.as_str() == "-ss").count(), 2);
        // 配乐必须限长到成片长度，否则容器时长会被拖到配乐长度。
        assert_eq!(args.iter().filter(|arg| arg.as_str() == "-t").count(), 3);
        let graph = arg_value(&args, "-filter_complex").expect("has filtergraph");
        assert!(graph.contains("[2:a]"), "graph={graph}");
        // 替换模式不需要原声，拼出来的 [acat] 没人接会让 ffmpeg 直接报错。
        assert!(!graph.contains("[acat]"), "graph={graph}");
    }

    #[test]
    fn multi_segment_sorts_and_merges_overlaps() {
        // 乱序 + 重叠：合并后应该只剩两段，且不重复同一段画面。
        let request = segment_request(&[(6.0, 9.0), (0.0, 3.0), (2.0, 5.0)]);
        let edit = normalize_edit(&request, probe_with_audio(10.0)).expect("normalizes");
        assert_eq!(
            edit.segments,
            vec![
                TrimSegment { start: 0.0, end: 5.0 },
                TrimSegment { start: 6.0, end: 9.0 },
            ]
        );
        assert_eq!(edit.total_duration, 8.0);
    }

    #[test]
    fn multi_segment_total_duration_is_the_sum() {
        let request = segment_request(&[(0.0, 1.5), (3.0, 4.0)]);
        let edit = normalize_edit(&request, probe_with_audio(10.0)).expect("normalizes");
        assert!((edit.total_duration - 2.5).abs() < 1e-9);
    }

    #[test]
    fn multi_segment_clamps_to_probed_duration() {
        let request = segment_request(&[(0.0, 2.0), (8.0, 99.0)]);
        let edit = normalize_edit(&request, probe_with_audio(10.0)).expect("normalizes");
        assert_eq!(edit.segments[1], TrimSegment { start: 8.0, end: 10.0 });
    }

    #[test]
    fn single_segment_still_uses_the_fast_path() {
        let request = segment_request(&[(1.0, 4.0)]);
        let edit = normalize_edit(&request, probe_with_audio(10.0)).expect("normalizes");
        let args = args_of(&edit);
        // 单段不进滤镜图：保持原来的 -ss/-t 快路径与 -vf 缩放。
        assert!(!args.contains(&"-filter_complex".to_string()));
        assert_eq!(arg_value(&args, "-ss"), Some("1.000".to_string()));
        assert_eq!(arg_value(&args, "-t"), Some("3.000".to_string()));
        assert!(args.contains(&"-vf".to_string()));
    }

    #[test]
    fn output_keeps_even_dimensions_and_faststart() {
        let request = base_request();
        let edit = normalize_edit(&request, probe_with_audio(6.0)).expect("normalizes");
        let args = args_of(&edit);
        assert_eq!(
            arg_value(&args, "-vf"),
            Some("scale=trunc(iw/2)*2:trunc(ih/2)*2".to_string())
        );
        assert!(args.contains(&"+faststart".to_string()));
        assert_eq!(arg_value(&args, "-c:v"), Some("libx264".to_string()));
    }

    #[test]
    fn av_split_maps_video_and_audio_to_two_outputs() {
        let args = build_av_split_args("in.mp4", "video.mp4", "audio.m4a", true, Some(9.0))
            .expect("builds");
        assert_eq!(args[0], "-y");
        assert_eq!(arg_value(&args, "-i"), Some("in.mp4".to_string()));
        assert_eq!(arg_count(&args, "-i"), 1);
        assert!(args.windows(2).any(|w| w == ["-map", "0:v:0"]));
        assert!(args.windows(2).any(|w| w == ["-map", "0:a:0"]));
        assert!(args.contains(&"-an".to_string()));
        assert!(args.contains(&"-vn".to_string()));
        assert!(args.contains(&"video.mp4".to_string()));
        assert!(args.contains(&"audio.m4a".to_string()));
    }

    #[test]
    fn av_split_without_audio_uses_lavfi_silence_of_same_duration() {
        let args = build_av_split_args("in.mp4", "video.mp4", "audio.m4a", false, Some(12.5))
            .expect("builds");
        assert_eq!(arg_count(&args, "-i"), 2);
        assert_eq!(arg_value(&args, "-t"), Some("12.500".to_string()));
        assert!(args.contains(&"anullsrc=r=44100:cl=stereo".to_string()));
        assert!(args.windows(2).any(|w| w == ["-map", "1:a:0"]));
        assert!(!args.windows(2).any(|w| w == ["-map", "0:a:0"]));
    }

    #[test]
    fn av_split_without_duration_is_rejected() {
        assert!(build_av_split_args("in.mp4", "v.mp4", "a.m4a", false, None).is_err());
        assert!(build_av_split_args("in.mp4", "v.mp4", "a.m4a", true, None).is_ok());
    }

    fn arg_count(args: &[String], flag: &str) -> usize {
        args.iter().filter(|value| value.as_str() == flag).count()
    }
}
