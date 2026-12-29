//! 即梦短剧 CLI（`jimeng-novel`）接入。
//!
//! 与即梦画布 CLI（`dreamina-canvas`）是两条独立链路：
//! - 画布 CLI 面向协同画布节点；
//! - 短剧 CLI 的 `generate-image / generate-video / generate-audio` 支持 `--no-canvas` 直出，
//!   不依赖 Node.js、不创建画布节点，产物直接下载到 `--out` 目录。
//!
//! 登录态由 CLI 自己维护（`login --non-interactive -j` 取链接，`login --wait --device-code …` 续等）。
//! 模型目录在未登录时不可查询，所以这里按 24 小时缓存 `model list` + 逐个 `model describe`
//! 的原始结果；前端在缓存为空时使用内置兜底模型。

use std::collections::{BTreeSet, HashMap};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::{AppHandle, Emitter, Manager};

use super::jimeng_cli::{
    materialize_audio_files, materialize_image_files, materialize_video_files,
    probe_spawn_cli_capture, resolve_executable, spawn_cli_capture_in_dir,
};
use crate::database;

const CATALOG_SETTING_KEY: &str = "jimeng_novel_model_catalog";
const CATALOG_TTL_SECS: i64 = 24 * 60 * 60;
const CATALOG_SCHEMA_VERSION: u32 = 1;

const QUERY_TIMEOUT: Duration = Duration::from_secs(60);
const DESCRIBE_TIMEOUT: Duration = Duration::from_secs(20);
/// 生成命令等待上限：CLI 的 `--wait` 传 600，Rust 侧多留 90 秒余量用于下载。
const GENERATE_WAIT_SECONDS: u32 = 600;
const GENERATE_TIMEOUT: Duration = Duration::from_secs(690);
/// 音频「提交」阶段只用极短等待，拿到 runId/threadId 后立即落盘并转入续查。
const AUDIO_SUBMIT_WAIT_SECONDS: u32 = 1;
/// 续查时每次 `query-result --wait` 的等待秒数。
const AUDIO_QUERY_WAIT_SECONDS: u32 = 30;
const AUDIO_OUTPUT_EXTENSIONS: &[&str] = &[
    "mp3", "wav", "m4a", "aac", "ogg", "flac", "opus", "amr", "mp4", "mov", "webm",
];
/// 音频任务提交成功后广播 runId/threadId，前端结果节点据此持久化到节点数据。
pub const JIMENG_AUDIO_SUBMITTED_EVENT: &str = "jimeng-novel-audio://submitted";

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct JimengNovelAudioSubmittedPayload {
    generation_token: String,
    run_id: String,
    thread_id: String,
    team_id: Option<String>,
}

fn now_secs() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|value| value.as_secs() as i64)
        .unwrap_or(0)
}

fn current_home() -> Option<PathBuf> {
    std::env::var_os("USERPROFILE")
        .or_else(|| std::env::var_os("HOME"))
        .map(PathBuf::from)
}

/// 解析可执行路径。
///
/// 官方安装器把 exe 放在 `%USERPROFILE%\.local\share\jimeng-novel\releases\...`，
/// 默认命令名 `jimeng-novel` 不一定在 PATH 里（甚至可能被别的宿主 shim 抢占）。
/// 因此裸命令时优先扫描官方 releases 目录，取版本号最高的一个 exe。
fn resolve_novel_executable(requested: &str) -> Result<String, String> {
    let trimmed = requested.trim();
    let bare = trimmed.is_empty() || trimmed.eq_ignore_ascii_case("jimeng-novel");
    if bare {
        if let Some(home) = current_home() {
            let releases = home.join(".local/share/jimeng-novel/releases");
            if let Ok(entries) = fs::read_dir(&releases) {
                let mut candidates: Vec<(String, String)> = entries
                    .filter_map(|entry| entry.ok())
                    .filter_map(|entry| {
                        let dir = entry.path();
                        let exe = dir.join(if cfg!(windows) {
                            "jimeng-novel.exe"
                        } else {
                            "jimeng-novel"
                        });
                        if exe.is_file() {
                            Some((
                                entry.file_name().to_string_lossy().to_string(),
                                exe.to_string_lossy().to_string(),
                            ))
                        } else {
                            None
                        }
                    })
                    .collect();
                candidates.sort_by(|a, b| b.0.cmp(&a.0));
                if let Some((_, path)) = candidates.into_iter().next() {
                    return Ok(path);
                }
            }
        }
    }
    resolve_executable(if bare { "jimeng-novel" } else { trimmed })
}

fn run_novel_cli(
    executable: &str,
    args: &[String],
    timeout: Duration,
) -> Result<(bool, String), String> {
    let resolved = resolve_novel_executable(executable)?;
    probe_spawn_cli_capture(&resolved, args, timeout, &[])
}

fn parse_json_output(output: &str) -> Result<Value, String> {
    let trimmed = output.trim();
    let Some(start) = trimmed.find('{') else {
        return Err(format!("即梦短剧 CLI 未返回 JSON: {}", summary(output)));
    };
    let Some(end) = trimmed.rfind('}') else {
        return Err(format!("即梦短剧 CLI 未返回完整 JSON: {}", summary(output)));
    };
    serde_json::from_str::<Value>(&trimmed[start..=end])
        .map_err(|error| format!("解析即梦短剧 CLI 输出失败: {error}: {}", summary(output)))
}

fn summary(output: &str) -> String {
    let compact = output.trim().replace(['\r', '\n'], " ");
    let mut result: String = compact.chars().take(400).collect();
    if compact.chars().count() > 400 {
        result.push('…');
    }
    result
}

fn error_message_from_value(value: &Value) -> Option<String> {
    let error = value.get("error").filter(|item| !item.is_null())?;
    if let Some(message) = error.as_str() {
        return Some(message.to_string());
    }
    let message = error
        .get("message")
        .and_then(Value::as_str)
        .unwrap_or("即梦短剧 CLI 返回错误");
    let code = error.get("code").and_then(Value::as_str);
    Some(match code {
        Some(code) if !message.contains(code) => format!("{message}（{code}）"),
        _ => message.to_string(),
    })
}

fn parse_success_envelope(output: &str) -> Result<Value, String> {
    let value = parse_json_output(output)?;
    if let Some(message) = error_message_from_value(&value) {
        return Err(message);
    }
    if value.get("status").and_then(Value::as_str) == Some("error") {
        return Err(format!("即梦短剧 CLI 执行失败: {}", summary(output)));
    }
    Ok(value)
}

fn string_field(value: &Value, keys: &[&str]) -> Option<String> {
    for key in keys {
        if let Some(found) = value.get(*key).and_then(Value::as_str) {
            let trimmed = found.trim();
            if !trimmed.is_empty() {
                return Some(trimmed.to_string());
            }
        }
    }
    None
}

fn bool_field(value: &Value, keys: &[&str]) -> Option<bool> {
    for key in keys {
        if let Some(found) = value.get(*key).and_then(Value::as_bool) {
            return Some(found);
        }
    }
    None
}

// ── 状态 / 登录 ─────────────────────────────────────────────────────────────

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JimengNovelCliStatus {
    pub found: bool,
    pub version: Option<String>,
    pub logged_in: bool,
    pub account: Option<String>,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JimengNovelLoginStart {
    pub need_auth: bool,
    pub verification_uri: Option<String>,
    pub verification_uri_complete: Option<String>,
    pub user_code: Option<String>,
    pub device_code: Option<String>,
    pub expires_at: Option<String>,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JimengNovelLoginCheck {
    pub success: bool,
    pub message: String,
}

fn query_version(executable: &str) -> Option<String> {
    let args = vec!["version".to_string(), "-j".to_string()];
    let (ok, output) = run_novel_cli(executable, &args, Duration::from_secs(20)).ok()?;
    if !ok {
        return None;
    }
    let value = parse_json_output(&output).ok()?;
    value
        .pointer("/data/version")
        .and_then(Value::as_str)
        .or_else(|| value.get("version").and_then(Value::as_str))
        .map(str::to_string)
}

fn query_status_blocking(executable: &str) -> JimengNovelCliStatus {
    let version = query_version(executable);
    if version.is_none() {
        return JimengNovelCliStatus {
            found: false,
            version: None,
            logged_in: false,
            account: None,
            message: "未检测到即梦短剧 CLI，请先安装或在设置中填写可执行文件完整路径".to_string(),
        };
    }

    let args = vec!["status".to_string(), "-j".to_string()];
    let (ok, output) = match run_novel_cli(executable, &args, QUERY_TIMEOUT) {
        Ok(result) => result,
        Err(error) => {
            return JimengNovelCliStatus {
                found: true,
                version,
                logged_in: false,
                account: None,
                message: error,
            };
        }
    };
    let value = match parse_json_output(&output) {
        Ok(value) => value,
        Err(error) => {
            return JimengNovelCliStatus {
                found: true,
                version,
                logged_in: false,
                account: None,
                message: if ok {
                    error
                } else {
                    format!("即梦短剧 CLI 状态查询失败: {}", summary(&output))
                },
            };
        }
    };
    let logged_in = bool_field(&value, &["logged_in", "loggedIn"])
        .or_else(|| value.pointer("/data/loggedIn").and_then(Value::as_bool))
        .or_else(|| value.pointer("/data/state/loggedIn").and_then(Value::as_bool))
        .unwrap_or(false);
    let account = string_field(&value, &["account", "userName", "nickname"])
        .or_else(|| {
            value
                .pointer("/data/account")
                .and_then(Value::as_str)
                .map(str::to_string)
        })
        .or_else(|| {
            value
                .pointer("/data/account/name")
                .and_then(Value::as_str)
                .map(str::to_string)
        });
    let message = if logged_in {
        "已登录".to_string()
    } else if let Some(message) = error_message_from_value(&value) {
        message
    } else {
        "尚未登录即梦短剧 CLI".to_string()
    };
    JimengNovelCliStatus {
        found: true,
        version,
        logged_in,
        account,
        message,
    }
}

#[tauri::command]
pub async fn jimeng_novel_cli_status(executable: String) -> Result<JimengNovelCliStatus, String> {
    tokio::task::spawn_blocking(move || query_status_blocking(executable.trim()))
        .await
        .map_err(|error| format!("即梦短剧 CLI 状态检测中断: {error}"))
}

#[tauri::command]
pub async fn jimeng_novel_cli_login_start(
    executable: String,
    force: Option<bool>,
) -> Result<JimengNovelLoginStart, String> {
    tokio::task::spawn_blocking(move || {
        let executable = executable.trim();
        let mut args = vec![
            "login".to_string(),
            "--non-interactive".to_string(),
            "-j".to_string(),
        ];
        if force.unwrap_or(false) {
            args.push("--restart".to_string());
        }
        let (_ok, output) = run_novel_cli(executable, &args, Duration::from_secs(60))?;
        let value = parse_success_envelope(&output)?;
        let data = value.get("data").unwrap_or(&value);
        let status = data
            .get("status")
            .and_then(Value::as_str)
            .or_else(|| value.get("status").and_then(Value::as_str))
            .unwrap_or("");
        let logged_in = status == "logged_in"
            || status == "reused"
            || data
                .pointer("/state/loggedIn")
                .and_then(Value::as_bool)
                .unwrap_or(false)
            || value
                .get("logged_in")
                .and_then(Value::as_bool)
                .unwrap_or(false);
        if logged_in {
            return Ok(JimengNovelLoginStart {
                need_auth: false,
                verification_uri: None,
                verification_uri_complete: None,
                user_code: None,
                device_code: None,
                expires_at: data
                    .pointer("/state/expiresAt")
                    .and_then(Value::as_str)
                    .map(str::to_string),
                message: "已登录即梦短剧 CLI".to_string(),
            });
        }
        let challenge = data.get("challenge").or_else(|| value.get("challenge"));
        let Some(challenge) = challenge.filter(|item| item.is_object()) else {
            let wait_active = data
                .get("waitActive")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            return Ok(JimengNovelLoginStart {
                need_auth: true,
                verification_uri: None,
                verification_uri_complete: None,
                user_code: None,
                device_code: None,
                expires_at: None,
                message: if wait_active {
                    "已有等待中的登录授权，请重新点击登录或稍后重试".to_string()
                } else {
                    "即梦短剧 CLI 未返回授权链接，请稍后重试".to_string()
                },
            });
        };
        let verification_uri = string_field(challenge, &["verificationUri", "verification_uri"]);
        let verification_uri_complete = string_field(
            challenge,
            &["verificationUriComplete", "verification_uri_complete"],
        );
        let device_code = string_field(challenge, &["deviceCode", "device_code"]);
        Ok(JimengNovelLoginStart {
            need_auth: true,
            verification_uri: verification_uri.clone(),
            verification_uri_complete: verification_uri_complete.or(verification_uri),
            user_code: string_field(challenge, &["userCode", "user_code"]),
            device_code,
            expires_at: string_field(challenge, &["expiresAt", "expires_at"]),
            message: "请在浏览器打开授权链接并确认登录".to_string(),
        })
    })
    .await
    .map_err(|error| format!("即梦短剧 CLI 登录发起中断: {error}"))?
}

#[tauri::command]
pub async fn jimeng_novel_cli_login_check(
    executable: String,
    device_code: String,
    timeout_seconds: Option<u32>,
) -> Result<JimengNovelLoginCheck, String> {
    tokio::task::spawn_blocking(move || {
        let seconds = timeout_seconds.unwrap_or(300).clamp(5, 600);
        let mut args = vec![
            "login".to_string(),
            "--wait".to_string(),
        ];
        let device_code = device_code.trim();
        if !device_code.is_empty() {
            args.push("--device-code".to_string());
            args.push(device_code.to_string());
        }
        args.push("--timeout".to_string());
        args.push(format!("{seconds}s"));
        args.push("-j".to_string());
        let (_ok, output) = run_novel_cli(
            executable.trim(),
            &args,
            Duration::from_secs(seconds as u64 + 30),
        )?;
        let value = match parse_json_output(&output) {
            Ok(value) => value,
            Err(error) => {
                return Ok(JimengNovelLoginCheck {
                    success: false,
                    message: format!("{error}"),
                });
            }
        };
        if let Some(message) = error_message_from_value(&value) {
            return Ok(JimengNovelLoginCheck {
                success: false,
                message,
            });
        }
        let data = value.get("data").unwrap_or(&value);
        let status = data
            .get("status")
            .and_then(Value::as_str)
            .or_else(|| value.get("status").and_then(Value::as_str))
            .unwrap_or("");
        let success = status == "logged_in"
            || status == "reused"
            || data
                .pointer("/state/loggedIn")
                .and_then(Value::as_bool)
                .unwrap_or(false)
            || value
                .get("logged_in")
                .and_then(Value::as_bool)
                .unwrap_or(false);
        Ok(JimengNovelLoginCheck {
            success,
            message: if success {
                "即梦短剧 CLI 登录成功".to_string()
            } else {
                "授权尚未完成，请继续在浏览器确认".to_string()
            },
        })
    })
    .await
    .map_err(|error| format!("即梦短剧 CLI 登录等待中断: {error}"))?
}

#[tauri::command]
pub async fn jimeng_novel_cli_logout(executable: String) -> Result<JimengNovelLoginCheck, String> {
    tokio::task::spawn_blocking(move || {
        let args = vec!["logout".to_string(), "-j".to_string()];
        let (_ok, output) = run_novel_cli(executable.trim(), &args, Duration::from_secs(30))?;
        let value = parse_success_envelope(&output)?;
        let _ = value;
        Ok(JimengNovelLoginCheck {
            success: true,
            message: "已退出即梦短剧 CLI 登录".to_string(),
        })
    })
    .await
    .map_err(|error| format!("即梦短剧 CLI 登出中断: {error}"))?
}

// ── 模型目录 ────────────────────────────────────────────────────────────────

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JimengNovelModelEntry {
    pub model_id: String,
    pub name: String,
    pub kind: String,
    pub scene: String,
    pub is_default: bool,
    #[serde(default)]
    pub supports_video_edit: Option<bool>,
    /// `model describe` 的原始 `data`（字段随 CLI 版本变化，前端做宽松归一）。
    #[serde(default)]
    pub detail: Value,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JimengNovelModelCatalog {
    #[serde(default = "default_schema_version")]
    pub schema_version: u32,
    pub cli_version: String,
    pub fetched_at: i64,
    #[serde(default)]
    pub image: Vec<JimengNovelModelEntry>,
    #[serde(default)]
    pub video: Vec<JimengNovelModelEntry>,
    #[serde(default)]
    pub audio: Vec<JimengNovelModelEntry>,
    #[serde(default)]
    pub text: Vec<JimengNovelModelEntry>,
}

fn default_schema_version() -> u32 {
    CATALOG_SCHEMA_VERSION
}

fn read_cached_catalog(app: &AppHandle) -> Option<JimengNovelModelCatalog> {
    let conn = database::open(app).ok()?;
    let raw = database::get_setting(&conn, CATALOG_SETTING_KEY).ok()??;
    let catalog = serde_json::from_str::<JimengNovelModelCatalog>(&raw).ok()?;
    if catalog.schema_version < CATALOG_SCHEMA_VERSION {
        return None;
    }
    Some(catalog)
}

fn write_cached_catalog(app: &AppHandle, catalog: &JimengNovelModelCatalog) -> Result<(), String> {
    let conn = database::open(app)?;
    let serialized = serde_json::to_string(catalog)
        .map_err(|error| format!("序列化即梦短剧模型目录失败: {error}"))?;
    database::put_setting(&conn, CATALOG_SETTING_KEY, &serialized)
}

fn parse_entry(item: &Value, kind: &str) -> Option<JimengNovelModelEntry> {
    let model_id = string_field(item, &["modelId", "model_id", "model", "key", "id"])?;
    let name = string_field(item, &["name", "displayName", "display_name", "label"])
        .unwrap_or_else(|| model_id.clone());
    Some(JimengNovelModelEntry {
        model_id,
        name,
        kind: string_field(item, &["kind", "type", "mediaType"]).unwrap_or_else(|| kind.to_string()),
        scene: string_field(item, &["scene"]).unwrap_or_default(),
        is_default: bool_field(item, &["isDefault", "is_default", "default"]).unwrap_or(false),
        supports_video_edit: bool_field(item, &["supportsVideoEdit", "supports_video_edit"]),
        detail: Value::Null,
    })
}

fn describe_one(executable: &str, model_id: &str) -> Option<Value> {
    let args = vec![
        "model".to_string(),
        "describe".to_string(),
        "--model-id".to_string(),
        model_id.to_string(),
        "-j".to_string(),
    ];
    let (ok, output) = run_novel_cli(executable, &args, DESCRIBE_TIMEOUT).ok()?;
    if !ok {
        return None;
    }
    let value = parse_success_envelope(&output).ok()?;
    Some(value.get("data").cloned().unwrap_or(Value::Null))
}

fn describe_entries(executable: &str, entries: &mut [JimengNovelModelEntry]) {
    // 6 个一批并发，避免几十个模型串行几十秒；不写入共享状态，用 scope 收拢生命周期。
    for chunk in entries.chunks_mut(6) {
        let ids: Vec<String> = chunk.iter().map(|entry| entry.model_id.clone()).collect();
        let executable = executable.to_string();
        std::thread::scope(|scope| {
            let handles: Vec<_> = ids
                .iter()
                .map(|id| {
                    let executable = executable.clone();
                    let id = id.clone();
                    scope.spawn(move || describe_one(&executable, &id))
                })
                .collect();
            for (entry, handle) in chunk.iter_mut().zip(handles) {
                if let Ok(Some(detail)) = handle.join() {
                    entry.detail = detail;
                }
            }
        });
    }
}

fn fetch_models_of_type(
    executable: &str,
    kind: &str,
) -> Result<Vec<JimengNovelModelEntry>, String> {
    let args = vec![
        "model".to_string(),
        "list".to_string(),
        "--type".to_string(),
        kind.to_string(),
        "-j".to_string(),
    ];
    let (_ok, output) = run_novel_cli(executable, &args, QUERY_TIMEOUT)?;
    let value = parse_success_envelope(&output)?;
    let data = value.get("data").unwrap_or(&value);
    let items = data
        .get("models")
        .or_else(|| data.get("items"))
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let mut entries: Vec<JimengNovelModelEntry> = items
        .iter()
        .filter_map(|item| parse_entry(item, kind))
        .collect();
    describe_entries(executable, &mut entries);
    Ok(entries)
}

fn merge_entries(
    fetched: Result<Vec<JimengNovelModelEntry>, String>,
    cached: Vec<JimengNovelModelEntry>,
) -> (Vec<JimengNovelModelEntry>, Option<String>) {
    match fetched {
        Ok(items) if !items.is_empty() => (items, None),
        Ok(_) => (cached, None),
        Err(error) => (cached, Some(error)),
    }
}

#[tauri::command]
pub async fn jimeng_novel_model_catalog(
    app: AppHandle,
    executable: String,
    force_refresh: Option<bool>,
) -> Result<JimengNovelModelCatalog, String> {
    let force = force_refresh.unwrap_or(false);
    let cached = read_cached_catalog(&app);
    if !force {
        if let Some(catalog) = &cached {
            if now_secs() - catalog.fetched_at < CATALOG_TTL_SECS
                && (!catalog.image.is_empty()
                    || !catalog.video.is_empty()
                    || !catalog.audio.is_empty())
            {
                return Ok(catalog.clone());
            }
        }
    }

    let executable = executable.trim().to_string();
    if executable.is_empty() {
        return cached.ok_or_else(|| "请先填写即梦短剧 CLI 的可执行命令".to_string());
    }
    let cached_for_fetch = cached.clone();
    let fetched = tokio::task::spawn_blocking(move || {
        let cli_version = query_version(&executable).unwrap_or_default();
        let old = cached_for_fetch;
        let (image, image_err) = merge_entries(
            fetch_models_of_type(&executable, "image"),
            old.as_ref().map(|item| item.image.clone()).unwrap_or_default(),
        );
        let (video, video_err) = merge_entries(
            fetch_models_of_type(&executable, "video"),
            old.as_ref().map(|item| item.video.clone()).unwrap_or_default(),
        );
        let (audio, audio_err) = merge_entries(
            fetch_models_of_type(&executable, "audio"),
            old.as_ref().map(|item| item.audio.clone()).unwrap_or_default(),
        );
        let (text, _text_err) = merge_entries(
            fetch_models_of_type(&executable, "text"),
            old.as_ref().map(|item| item.text.clone()).unwrap_or_default(),
        );
        let mut errors: Vec<String> = [image_err, video_err, audio_err]
            .into_iter()
            .flatten()
            .collect();
        errors.dedup();
        JimengNovelModelCatalog {
            schema_version: CATALOG_SCHEMA_VERSION,
            cli_version,
            fetched_at: now_secs(),
            image,
            video,
            audio,
            text,
        }
        .with_errors(errors)
    })
    .await
    .map_err(|error| format!("即梦短剧 CLI 模型目录任务中断: {error}"))?;

    let (catalog, errors) = fetched;
    let has_any = !catalog.image.is_empty()
        || !catalog.video.is_empty()
        || !catalog.audio.is_empty()
        || !catalog.text.is_empty();
    if has_any {
        write_cached_catalog(&app, &catalog)?;
        return Ok(catalog);
    }
    Err(if errors.is_empty() {
        "即梦短剧 CLI 未返回模型目录，请先登录并刷新模型列表".to_string()
    } else {
        errors.join("；")
    })
}

trait CatalogWithErrors {
    fn with_errors(self, errors: Vec<String>) -> (Self, Vec<String>)
    where
        Self: Sized;
}

impl CatalogWithErrors for JimengNovelModelCatalog {
    fn with_errors(self, errors: Vec<String>) -> (Self, Vec<String>) {
        (self, errors)
    }
}

// ── 音色列表 ────────────────────────────────────────────────────────────────

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JimengNovelVoice {
    pub voice_id: String,
    pub voice_name: String,
    pub trial_url: Option<String>,
    pub short_trial_url: Option<String>,
}

#[tauri::command]
pub async fn jimeng_novel_voice_list(
    executable: String,
) -> Result<Vec<JimengNovelVoice>, String> {
    tokio::task::spawn_blocking(move || {
        let args = vec![
            "voice".to_string(),
            "list".to_string(),
            "--limit".to_string(),
            "100".to_string(),
            "-j".to_string(),
        ];
        let (_ok, output) = run_novel_cli(executable.trim(), &args, QUERY_TIMEOUT)?;
        let value = parse_success_envelope(&output)?;
        let speakers = value
            .pointer("/data/speakers")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        let mut seen = BTreeSet::new();
        let mut voices = Vec::new();
        for speaker in speakers {
            let Some(id) = string_field(&speaker, &["id", "voiceId", "voice_id"]) else {
                continue;
            };
            if !seen.insert(id.clone()) {
                continue;
            }
            let name = string_field(&speaker, &["name", "voiceName", "voice_name"])
                .unwrap_or_else(|| id.clone());
            let trial_url = string_field(&speaker, &["trialUrl", "trial_url", "url"]);
            let short_trial_url =
                string_field(&speaker, &["shortTrialUrl", "short_trial_url"]);
            voices.push(JimengNovelVoice {
                voice_id: id,
                voice_name: name,
                trial_url,
                short_trial_url,
            });
        }
        Ok(voices)
    })
    .await
    .map_err(|error| format!("即梦短剧 CLI 音色列表任务中断: {error}"))?
}

// ── 生成 ────────────────────────────────────────────────────────────────────

fn new_run_dir(prefix: &str) -> Result<PathBuf, String> {
    let dir = std::env::temp_dir().join(format!("lentalk-{prefix}-{}", uuid::Uuid::new_v4()));
    fs::create_dir_all(&dir).map_err(|error| format!("无法创建临时目录: {error}"))?;
    Ok(dir)
}

fn output_dir_with_separator(dir: &Path) -> String {
    let mut value = dir.to_string_lossy().to_string();
    if !value.ends_with(std::path::MAIN_SEPARATOR) {
        value.push(std::path::MAIN_SEPARATOR);
    }
    value
}

fn collect_media_files(dir: &Path, extensions: &[&str], out: &mut Vec<PathBuf>) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            collect_media_files(&path, extensions, out);
            continue;
        }
        let ext = path
            .extension()
            .and_then(|value| value.to_str())
            .unwrap_or("")
            .to_ascii_lowercase();
        if extensions.iter().any(|item| *item == ext) {
            out.push(path);
        }
    }
}

fn find_output_files(dir: &Path, extensions: &[&str]) -> Vec<PathBuf> {
    let mut files = Vec::new();
    collect_media_files(dir, extensions, &mut files);
    files.sort();
    files
}

fn ensure_logged_in_message(error: String) -> String {
    if error.contains("AUTH_FAILED")
        || error.contains("not_logged_in")
        || error.contains("not logged in")
        || error.contains("尚未登录")
    {
        return "即梦短剧 CLI 尚未登录：请到「设置 → 密钥 → 即梦短剧 CLI」完成登录授权后再生成".to_string();
    }
    error
}

fn run_generation_command(
    executable: &str,
    args: &[String],
    out_dir: &Path,
    extensions: &[&str],
    label: &str,
) -> Result<Vec<PathBuf>, String> {
    let (_ok, output) = run_novel_cli(executable, args, GENERATE_TIMEOUT)
        .map_err(ensure_logged_in_message)?;
    if let Ok(value) = parse_json_output(&output) {
        if let Some(message) = error_message_from_value(&value) {
            return Err(ensure_logged_in_message(message));
        }
        if value.get("status").and_then(Value::as_str) == Some("error") {
            return Err(format!("{label}失败: {}", summary(&output)));
        }
    }
    let files = find_output_files(out_dir, extensions);
    if files.is_empty() {
        return Err(format!(
            "{label}完成但未在输出目录找到产物: {}。CLI 输出: {}",
            out_dir.display(),
            summary(&output)
        ));
    }
    Ok(files)
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GenerateJimengNovelImageRequest {
    pub executable: String,
    pub prompt: String,
    pub model: String,
    pub aspect_ratio: Option<String>,
    pub resolution: Option<String>,
    /// 独立生成次数（`--count`），默认 1。
    pub count: Option<u32>,
    /// 单次产物张数（`--generate-image-count`），固定多图模型使用。
    pub generate_image_count: Option<u32>,
    pub reference_images: Option<Vec<String>>,
}

#[tauri::command]
pub async fn generate_jimeng_novel_image(
    request: GenerateJimengNovelImageRequest,
) -> Result<String, String> {
    tokio::task::spawn_blocking(move || generate_novel_image_blocking(request))
        .await
        .map_err(|error| format!("即梦短剧 CLI 图片任务中断: {error}"))?
}

fn generate_novel_image_blocking(
    request: GenerateJimengNovelImageRequest,
) -> Result<String, String> {
    let executable = request.executable.trim().to_string();
    if executable.is_empty() {
        return Err("请先在「设置 - 密钥 - 即梦短剧 CLI」中填写可执行命令".to_string());
    }
    if request.prompt.trim().is_empty() {
        return Err("即梦短剧 CLI 图片生成需要提示词".to_string());
    }
    let run_dir = new_run_dir("jimeng-novel-image")?;
    let input_dir = run_dir.join("inputs");
    let out_dir = run_dir.join("out");
    fs::create_dir_all(&input_dir).map_err(|error| format!("无法创建参考素材目录: {error}"))?;
    fs::create_dir_all(&out_dir).map_err(|error| format!("无法创建输出目录: {error}"))?;
    let result = (|| {
        let images = materialize_image_files(
            request.reference_images.as_deref().unwrap_or_default(),
            &input_dir,
        )?;
        let mut args = vec![
            "generate-image".to_string(),
            "--no-canvas".to_string(),
            "--model".to_string(),
            request.model.trim().to_string(),
            "--prompt".to_string(),
            request.prompt.trim().to_string(),
            "--count".to_string(),
            request.count.unwrap_or(1).clamp(1, 10).to_string(),
            "--wait".to_string(),
            GENERATE_WAIT_SECONDS.to_string(),
            "--out".to_string(),
            output_dir_with_separator(&out_dir),
            "-j".to_string(),
        ];
        if let Some(ratio) = request
            .aspect_ratio
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty() && !value.eq_ignore_ascii_case("auto"))
        {
            args.push("--ratio".to_string());
            args.push(ratio.to_string());
        }
        if let Some(resolution) = request
            .resolution
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
        {
            args.push("--resolution".to_string());
            args.push(resolution.to_string());
        }
        if let Some(count) = request.generate_image_count.filter(|value| *value > 0) {
            args.push("--generate-image-count".to_string());
            args.push(count.to_string());
        }
        for path in &images {
            args.push("--image".to_string());
            args.push(path.to_string_lossy().to_string());
        }
        let files = run_generation_command(
            &executable,
            &args,
            &out_dir,
            &["png", "jpg", "jpeg", "webp"],
            "即梦短剧 CLI 图片生成",
        )?;
        let paths: Vec<String> = files
            .iter()
            .map(|path| path.to_string_lossy().to_string())
            .collect();
        serde_json::to_string(&paths).map_err(|error| format!("图片结果序列化失败: {error}"))
    })();
    let _ = fs::remove_dir_all(&input_dir);
    result
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GenerateJimengNovelVideoRequest {
    pub executable: String,
    pub prompt: String,
    pub model: String,
    pub duration: Option<u32>,
    pub aspect_ratio: Option<String>,
    pub resolution: Option<String>,
    pub reference_images: Option<Vec<String>>,
    pub reference_videos: Option<Vec<String>>,
    pub reference_audio: Option<Vec<String>>,
}

#[tauri::command]
pub async fn generate_jimeng_novel_video(
    request: GenerateJimengNovelVideoRequest,
) -> Result<String, String> {
    tokio::task::spawn_blocking(move || generate_novel_video_blocking(request))
        .await
        .map_err(|error| format!("即梦短剧 CLI 视频任务中断: {error}"))?
}

fn generate_novel_video_blocking(
    request: GenerateJimengNovelVideoRequest,
) -> Result<String, String> {
    let executable = request.executable.trim().to_string();
    if executable.is_empty() {
        return Err("请先在「设置 - 密钥 - 即梦短剧 CLI」中填写可执行命令".to_string());
    }
    if request.prompt.trim().is_empty() {
        return Err("即梦短剧 CLI 视频生成需要提示词".to_string());
    }
    let run_dir = new_run_dir("jimeng-novel-video")?;
    let input_dir = run_dir.join("inputs");
    let out_dir = run_dir.join("out");
    fs::create_dir_all(&input_dir).map_err(|error| format!("无法创建参考素材目录: {error}"))?;
    fs::create_dir_all(&out_dir).map_err(|error| format!("无法创建输出目录: {error}"))?;
    let result = (|| {
        let images = materialize_image_files(
            request.reference_images.as_deref().unwrap_or_default(),
            &input_dir,
        )?;
        let videos = materialize_video_files(
            request.reference_videos.as_deref().unwrap_or_default(),
            &input_dir,
        )?;
        let audios = materialize_audio_files(
            request.reference_audio.as_deref().unwrap_or_default(),
            &input_dir,
        )?;
        let mut args = vec![
            "generate-video".to_string(),
            "--no-canvas".to_string(),
            "--model".to_string(),
            request.model.trim().to_string(),
            "--prompt".to_string(),
            request.prompt.trim().to_string(),
            "--wait".to_string(),
            GENERATE_WAIT_SECONDS.to_string(),
            "--out".to_string(),
            output_dir_with_separator(&out_dir),
            "-j".to_string(),
        ];
        if let Some(duration) = request.duration.filter(|value| *value > 0) {
            args.push("--duration".to_string());
            args.push(duration.to_string());
        }
        if let Some(ratio) = request
            .aspect_ratio
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty() && !value.eq_ignore_ascii_case("auto"))
        {
            args.push("--ratio".to_string());
            args.push(ratio.to_string());
        }
        if let Some(resolution) = request
            .resolution
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
        {
            args.push("--resolution".to_string());
            args.push(resolution.to_string());
        }
        for path in &images {
            args.push("--image".to_string());
            args.push(path.to_string_lossy().to_string());
        }
        for path in &videos {
            args.push("--video".to_string());
            args.push(path.to_string_lossy().to_string());
        }
        for path in &audios {
            args.push("--audio".to_string());
            args.push(path.to_string_lossy().to_string());
        }
        let files = run_generation_command(
            &executable,
            &args,
            &out_dir,
            &["mp4", "mov", "webm", "mkv"],
            "即梦短剧 CLI 视频生成",
        )?;
        files
            .first()
            .map(|path| path.to_string_lossy().to_string())
            .ok_or_else(|| "即梦短剧 CLI 视频生成未返回文件".to_string())
    })();
    let _ = fs::remove_dir_all(&input_dir);
    result
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GenerateJimengNovelAudioRequest {
    pub executable: String,
    pub prompt: String,
    pub model: String,
    pub reference_images: Option<Vec<String>>,
    pub reference_videos: Option<Vec<String>>,
    pub reference_audio: Option<Vec<String>>,
    /// SeedAudio 官方音色 ID（`voice list` 的 id）。
    pub speaker: Option<String>,
    /// 直接透传给 `--parameters` 的 JSON 对象（如 `task_type: dubbing`）。
    pub parameters: Option<Value>,
    /// 前端结果节点上的生成标识；用于提交成功后落盘并在重启后续查。
    pub generation_token: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
struct JimengNovelAudioPending {
    token: String,
    run_id: String,
    thread_id: String,
    out_dir: String,
    executable: String,
    team_id: Option<String>,
    model: String,
    created_at: i64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct JimengNovelAudioRecovery {
    /// succeeded / running / failed
    pub status: String,
    pub path: Option<String>,
    pub message: Option<String>,
}

fn validate_generation_token(token: &str) -> Result<String, String> {
    let trimmed = token.trim();
    if trimmed.is_empty()
        || trimmed.len() > 128
        || !trimmed
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || ch == '-' || ch == '_')
    {
        return Err("无效的即梦短剧生成任务标识".to_string());
    }
    Ok(trimmed.to_string())
}

fn pending_root(app: &AppHandle) -> PathBuf {
    app.path()
        .app_data_dir()
        .map(|dir| dir.join("jimeng-novel-pending"))
        .unwrap_or_else(|_| std::env::temp_dir().join("lentalk-jimeng-novel-pending"))
}

fn pending_file_path(root: &Path, token: &str) -> PathBuf {
    root.join(format!("{token}.json"))
}

fn write_audio_pending(root: &Path, pending: &JimengNovelAudioPending) -> Result<(), String> {
    fs::create_dir_all(root).map_err(|error| format!("无法创建即梦短剧任务记录目录: {error}"))?;
    let path = pending_file_path(root, &pending.token);
    let temp = path.with_extension("json.tmp");
    let json = serde_json::to_string_pretty(pending)
        .map_err(|error| format!("即梦短剧任务记录序列化失败: {error}"))?;
    fs::write(&temp, json).map_err(|error| format!("写入即梦短剧任务记录失败: {error}"))?;
    let _ = fs::remove_file(&path);
    fs::rename(&temp, &path).map_err(|error| format!("保存即梦短剧任务记录失败: {error}"))?;
    Ok(())
}

fn read_audio_pending(root: &Path, token: &str) -> Option<JimengNovelAudioPending> {
    let text = fs::read_to_string(pending_file_path(root, token)).ok()?;
    serde_json::from_str(&text).ok()
}

fn remove_audio_pending(root: &Path, token: &str) {
    let _ = fs::remove_file(pending_file_path(root, token));
}

fn find_json_scalar(value: &Value, keys: &[&str]) -> Option<String> {
    if let Some(object) = value.as_object() {
        for key in keys {
            if let Some(found) = object.get(*key) {
                if let Some(text) = found.as_str() {
                    let trimmed = text.trim();
                    if !trimmed.is_empty() {
                        return Some(trimmed.to_string());
                    }
                } else if let Some(number) = found.as_i64() {
                    return Some(number.to_string());
                }
            }
        }
        for child in object.values() {
            if let Some(found) = find_json_scalar(child, keys) {
                return Some(found);
            }
        }
    } else if let Some(items) = value.as_array() {
        for child in items {
            if let Some(found) = find_json_scalar(child, keys) {
                return Some(found);
            }
        }
    }
    None
}

fn extract_audio_task_ids(value: &Value) -> (Option<String>, Option<String>) {
    (
        find_json_scalar(value, &["run_id", "runId"]),
        find_json_scalar(value, &["thread_id", "threadId"]),
    )
}

fn extract_audio_team_id(value: &Value) -> Option<String> {
    find_json_scalar(value, &["team_id", "teamId"])
}

fn novel_audio_out_dir(token: Option<&str>) -> PathBuf {
    let suffix = token
        .map(str::to_string)
        .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
    std::env::temp_dir()
        .join(format!("lentalk-jimeng-novel-audio-{suffix}"))
        .join("out")
}

fn build_audio_query_args(
    thread_id: &str,
    run_id: &str,
    out_dir: &Path,
    wait_seconds: u32,
    team_id: Option<&str>,
) -> Vec<String> {
    let mut args = vec![
        "query-result".to_string(),
        "--thread-id".to_string(),
        thread_id.to_string(),
        "--run-id".to_string(),
        run_id.to_string(),
        "--wait".to_string(),
        wait_seconds.to_string(),
        "--out".to_string(),
        output_dir_with_separator(out_dir),
        "-j".to_string(),
    ];
    if let Some(team_id) = team_id.map(str::trim).filter(|value| !value.is_empty()) {
        args.push("--team-id".to_string());
        args.push(team_id.to_string());
    }
    args
}

enum AudioQueryState {
    Succeeded(String),
    Running,
}

fn audio_query_succeeded(value: &Value) -> bool {
    let data = value.get("data").unwrap_or(value);
    if data.get("completed").and_then(Value::as_bool) == Some(true) {
        return true;
    }
    status_strings(value)
        .iter()
        .any(|status| matches!(status.as_str(), "succeeded" | "completed" | "success"))
}

fn interpret_audio_poll_value(value: &Value, out_dir: &Path) -> Result<AudioQueryState, String> {
    if let Some(reason) = failed_reason_from_value(value) {
        return Err(format!("即梦短剧音频生成失败: {reason}"));
    }
    if let Some(path) = find_output_files(out_dir, AUDIO_OUTPUT_EXTENSIONS)
        .into_iter()
        .next()
    {
        return Ok(AudioQueryState::Succeeded(path.to_string_lossy().to_string()));
    }
    if audio_query_succeeded(value) {
        return Err(format!(
            "即梦短剧音频生成完成但未在输出目录找到产物: {}",
            out_dir.display()
        ));
    }
    Ok(AudioQueryState::Running)
}

fn is_auth_error_message(message: &str) -> bool {
    message.contains("AUTH_FAILED")
        || message.contains("not_logged_in")
        || message.contains("not logged in")
        || message.contains("尚未登录")
}

fn is_terminal_query_error_message(message: &str) -> bool {
    let lower = message.to_ascii_lowercase();
    lower.contains("not found")
        || lower.contains("no such")
        || lower.contains("run_not_found")
        || message.contains("不存在")
}

fn recovery_result(status: &str, path: Option<String>, message: Option<String>) -> JimengNovelAudioRecovery {
    JimengNovelAudioRecovery {
        status: status.to_string(),
        path,
        message,
    }
}

fn poll_audio_task_until_done(
    executable: &str,
    run_id: &str,
    thread_id: &str,
    out_dir: &Path,
    team_id: Option<&str>,
    total_timeout: Duration,
) -> Result<String, String> {
    let deadline = Instant::now() + total_timeout;
    let mut transient_failures = 0u32;
    loop {
        if let Some(path) = find_output_files(out_dir, AUDIO_OUTPUT_EXTENSIONS)
            .into_iter()
            .next()
        {
            return Ok(path.to_string_lossy().to_string());
        }
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return Err(format!(
                "即梦短剧音频任务仍在生成中（runId={run_id}，threadId={thread_id}），任务号已保存，重新打开应用后会自动继续查询"
            ));
        }
        let wait = AUDIO_QUERY_WAIT_SECONDS.min(remaining.as_secs().max(1) as u32);
        let args = build_audio_query_args(thread_id, run_id, out_dir, wait, team_id);
        let (ok, output) =
            match run_novel_cli(executable, &args, Duration::from_secs(wait as u64 + 45)) {
                Ok(result) => result,
                Err(error) => {
                    if is_auth_error_message(&error) {
                        return Err(ensure_logged_in_message(error));
                    }
                    transient_failures += 1;
                    if transient_failures >= 3 {
                        return Err(error);
                    }
                    std::thread::sleep(Duration::from_millis(1500));
                    continue;
                }
            };
        let value = match parse_json_output(&output) {
            Ok(value) => value,
            Err(error) => {
                if !ok {
                    return Err(format!("即梦短剧任务查询失败: {}", summary(&output)));
                }
                transient_failures += 1;
                if transient_failures >= 3 {
                    return Err(error);
                }
                std::thread::sleep(Duration::from_millis(1500));
                continue;
            }
        };
        if let Some(message) = error_message_from_value(&value) {
            return Err(ensure_logged_in_message(message));
        }
        if value.get("status").and_then(Value::as_str) == Some("error") {
            return Err(format!("即梦短剧任务查询失败: {}", summary(&output)));
        }
        match interpret_audio_poll_value(&value, out_dir)? {
            AudioQueryState::Succeeded(path) => return Ok(path),
            AudioQueryState::Running => {
                transient_failures = 0;
            }
        }
    }
}

#[tauri::command]
pub async fn generate_jimeng_novel_audio(
    app: AppHandle,
    request: GenerateJimengNovelAudioRequest,
) -> Result<String, String> {
    tokio::task::spawn_blocking(move || generate_novel_audio_blocking(&app, request))
        .await
        .map_err(|error| format!("即梦短剧 CLI 音频任务中断: {error}"))?
}

#[tauri::command]
pub async fn recover_jimeng_novel_audio(
    app: AppHandle,
    token: String,
) -> Result<JimengNovelAudioRecovery, String> {
    tokio::task::spawn_blocking(move || recover_novel_audio_blocking(&app, &token))
        .await
        .map_err(|error| format!("即梦短剧音频续查任务中断: {error}"))?
}

fn recover_novel_audio_blocking(
    app: &AppHandle,
    token: &str,
) -> Result<JimengNovelAudioRecovery, String> {
    let token = validate_generation_token(token)?;
    let root = pending_root(app);
    let deterministic_out_dir = novel_audio_out_dir(Some(&token));
    if let Some(path) = find_output_files(&deterministic_out_dir, AUDIO_OUTPUT_EXTENSIONS)
        .into_iter()
        .next()
    {
        remove_audio_pending(&root, &token);
        return Ok(recovery_result(
            "succeeded",
            Some(path.to_string_lossy().to_string()),
            None,
        ));
    }
    let Some(pending) = read_audio_pending(&root, &token) else {
        return Ok(recovery_result(
            "failed",
            None,
            Some(
                "未找到上次即梦短剧音频任务的运行记录（可能任务在提交成功前就中断了）。请确认平台没有生成记录后再重新生成。"
                    .to_string(),
            ),
        ));
    };
    let out_dir = Path::new(&pending.out_dir);
    let args = build_audio_query_args(
        &pending.thread_id,
        &pending.run_id,
        out_dir,
        AUDIO_QUERY_WAIT_SECONDS,
        pending.team_id.as_deref(),
    );
    let (_ok, output) = match run_novel_cli(
        &pending.executable,
        &args,
        Duration::from_secs(AUDIO_QUERY_WAIT_SECONDS as u64 + 45),
    ) {
        Ok(result) => result,
        Err(error) => {
            if is_auth_error_message(&error) {
                return Ok(recovery_result(
                    "failed",
                    None,
                    Some(ensure_logged_in_message(error)),
                ));
            }
            return Ok(recovery_result("running", None, Some(error)));
        }
    };
    let value = match parse_json_output(&output) {
        Ok(value) => value,
        Err(error) => return Ok(recovery_result("running", None, Some(error))),
    };
    if let Some(message) = error_message_from_value(&value) {
        if is_auth_error_message(&message) {
            return Ok(recovery_result(
                "failed",
                None,
                Some(ensure_logged_in_message(message)),
            ));
        }
        if is_terminal_query_error_message(&message) {
            remove_audio_pending(&root, &token);
            return Ok(recovery_result(
                "failed",
                None,
                Some(format!("即梦短剧任务查询失败: {message}")),
            ));
        }
        return Ok(recovery_result("running", None, Some(message)));
    }
    if value.get("status").and_then(Value::as_str) == Some("error") {
        return Ok(recovery_result(
            "running",
            None,
            Some(format!("即梦短剧任务查询暂未成功: {}", summary(&output))),
        ));
    }
    match interpret_audio_poll_value(&value, out_dir) {
        Ok(AudioQueryState::Succeeded(path)) => {
            remove_audio_pending(&root, &token);
            Ok(recovery_result("succeeded", Some(path), None))
        }
        Ok(AudioQueryState::Running) => Ok(recovery_result("running", None, None)),
        Err(message) => {
            remove_audio_pending(&root, &token);
            Ok(recovery_result("failed", None, Some(message)))
        }
    }
}

fn generate_novel_audio_blocking(
    app: &AppHandle,
    request: GenerateJimengNovelAudioRequest,
) -> Result<String, String> {
    let executable = request.executable.trim().to_string();
    if executable.is_empty() {
        return Err("请先在「设置 - 密钥 - 即梦短剧 CLI」中填写可执行命令".to_string());
    }
    if request.prompt.trim().is_empty() {
        return Err("即梦短剧 CLI 音频生成需要文本或提示词".to_string());
    }
    let token = request
        .generation_token
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(validate_generation_token)
        .transpose()?;
    let run_dir = match token.as_deref() {
        Some(token) => {
            let dir = std::env::temp_dir().join(format!("lentalk-jimeng-novel-audio-{token}"));
            fs::create_dir_all(&dir).map_err(|error| format!("无法创建临时目录: {error}"))?;
            dir
        }
        None => new_run_dir("jimeng-novel-audio")?,
    };
    let input_dir = run_dir.join("inputs");
    let out_dir = run_dir.join("out");
    fs::create_dir_all(&input_dir).map_err(|error| format!("无法创建参考素材目录: {error}"))?;
    fs::create_dir_all(&out_dir).map_err(|error| format!("无法创建输出目录: {error}"))?;
    let result = (|| {
        let images = materialize_image_files(
            request.reference_images.as_deref().unwrap_or_default(),
            &input_dir,
        )?;
        let videos = materialize_video_files(
            request.reference_videos.as_deref().unwrap_or_default(),
            &input_dir,
        )?;
        let audios = materialize_audio_files(
            request.reference_audio.as_deref().unwrap_or_default(),
            &input_dir,
        )?;
        let mut args = vec![
            "generate-audio".to_string(),
            "--no-canvas".to_string(),
            "--model".to_string(),
            request.model.trim().to_string(),
            "--prompt".to_string(),
            request.prompt.trim().to_string(),
            "--wait".to_string(),
            AUDIO_SUBMIT_WAIT_SECONDS.to_string(),
            "--out".to_string(),
            output_dir_with_separator(&out_dir),
            "-j".to_string(),
        ];
        if let Some(speaker) = request
            .speaker
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
        {
            args.push("--speaker".to_string());
            args.push(speaker.to_string());
        }
        if let Some(parameters) = request.parameters.as_ref().filter(|value| value.is_object()) {
            args.push("--parameters".to_string());
            args.push(parameters.to_string());
        }
        for path in &images {
            args.push("--image".to_string());
            args.push(path.to_string_lossy().to_string());
        }
        for path in &videos {
            args.push("--video".to_string());
            args.push(path.to_string_lossy().to_string());
        }
        for path in &audios {
            args.push("--audio".to_string());
            args.push(path.to_string_lossy().to_string());
        }
        // 先短等待提交，拿任务号后立刻持久化；之后只用 query-result 续查，不重新提交、不重复扣费。
        // 超时只覆盖「上传参考素材 + 平台受理」，不包含后续生成长时间等待。
        let (ok, output) = run_novel_cli(&executable, &args, Duration::from_secs(300))
            .map_err(ensure_logged_in_message)?;
        let value = match parse_json_output(&output) {
            Ok(value) => value,
            Err(error) => {
                if !ok {
                    return Err(format!("即梦短剧 CLI 音频提交失败: {}", summary(&output)));
                }
                return Err(error);
            }
        };
        if let Some(message) = error_message_from_value(&value) {
            return Err(ensure_logged_in_message(message));
        }
        if value.get("status").and_then(Value::as_str) == Some("error") {
            return Err(format!("即梦短剧 CLI 音频提交失败: {}", summary(&output)));
        }
        if let Some(reason) = failed_reason_from_value(&value) {
            return Err(format!("即梦短剧音频生成失败: {reason}"));
        }
        if let Some(path) = find_output_files(&out_dir, AUDIO_OUTPUT_EXTENSIONS)
            .into_iter()
            .next()
        {
            return Ok(path.to_string_lossy().to_string());
        }
        let (run_id, thread_id) = extract_audio_task_ids(&value);
        let (Some(run_id), Some(thread_id)) = (run_id, thread_id) else {
            return Err(format!(
                "即梦短剧 CLI 音频生成未返回任务号或产物: {}",
                summary(&output)
            ));
        };
        let team_id = extract_audio_team_id(&value);
        let pending = JimengNovelAudioPending {
            token: token.clone().unwrap_or_default(),
            run_id: run_id.clone(),
            thread_id: thread_id.clone(),
            out_dir: out_dir.to_string_lossy().to_string(),
            executable: executable.clone(),
            team_id: team_id.clone(),
            model: request.model.trim().to_string(),
            created_at: now_secs(),
        };
        if token.is_some() {
            write_audio_pending(&pending_root(app), &pending)?;
            let _ = app.emit(
                JIMENG_AUDIO_SUBMITTED_EVENT,
                JimengNovelAudioSubmittedPayload {
                    generation_token: pending.token.clone(),
                    run_id: pending.run_id.clone(),
                    thread_id: pending.thread_id.clone(),
                    team_id: pending.team_id.clone(),
                },
            );
        }
        let finished = poll_audio_task_until_done(
            &executable,
            &run_id,
            &thread_id,
            &out_dir,
            team_id.as_deref(),
            GENERATE_TIMEOUT,
        );
        if finished.is_ok() {
            if let Some(token) = token.as_deref() {
                remove_audio_pending(&pending_root(app), token);
            }
        }
        finished
    })();
    let _ = fs::remove_dir_all(&input_dir);
    result
}

// ── 即梦扒剧本：视频分析 / 台词转写 / DreamScript 剧本 ──────────────────────

pub const EXTRACT_PROGRESS_EVENT: &str = "jimeng-novel-pajuben://progress";
const EXTRACT_CANCELED_MESSAGE: &str = "已取消即梦扒剧本";

static EXTRACT_CANCELS: OnceLock<Mutex<HashMap<String, Arc<AtomicBool>>>> = OnceLock::new();

fn extract_cancel_registry() -> &'static Mutex<HashMap<String, Arc<AtomicBool>>> {
    EXTRACT_CANCELS.get_or_init(|| Mutex::new(HashMap::new()))
}

struct ExtractCancelGuard {
    run_id: String,
    flag: Arc<AtomicBool>,
}

impl ExtractCancelGuard {
    fn new(run_id: &str) -> Self {
        let flag = Arc::new(AtomicBool::new(false));
        if let Ok(mut registry) = extract_cancel_registry().lock() {
            registry.insert(run_id.to_string(), Arc::clone(&flag));
        }
        Self {
            run_id: run_id.to_string(),
            flag,
        }
    }

    fn check(&self) -> Result<(), String> {
        if self.flag.load(Ordering::SeqCst) {
            Err(EXTRACT_CANCELED_MESSAGE.to_string())
        } else {
            Ok(())
        }
    }
}

impl Drop for ExtractCancelGuard {
    fn drop(&mut self) {
        if let Ok(mut registry) = extract_cancel_registry().lock() {
            registry.remove(&self.run_id);
        }
    }
}

#[tauri::command]
pub async fn jimeng_novel_extract_cancel(run_id: String) -> Result<bool, String> {
    let registry = extract_cancel_registry()
        .lock()
        .map_err(|_| "即梦扒剧本取消状态异常".to_string())?;
    match registry.get(run_id.trim()) {
        Some(flag) => {
            flag.store(true, Ordering::SeqCst);
            Ok(true)
        }
        None => Ok(false),
    }
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct JimengNovelExtractRequest {
    pub executable: String,
    pub run_id: String,
    pub source_video: String,
    /// analyze = 画面解析；breakdown = 全片拆解。
    pub video_analysis: String,
    pub extract_dialogue: bool,
    /// outline = 分集大纲；episode = 单集剧本。
    pub output_type: String,
    pub episode_count: Option<u32>,
    pub episode_number: Option<u32>,
    pub model_key: Option<String>,
    pub script_localization: Option<String>,
    pub idea: Option<String>,
    pub ref_content: Option<String>,
    pub characters: Option<String>,
    pub story_engine: Option<String>,
    pub current_episode_summary: Option<String>,
    pub plot_positioning: Option<String>,
    pub world_setting: Option<String>,
    pub history_summary: Option<String>,
    pub previous_script: Option<String>,
    pub future_summary: Option<String>,
    pub requirement: Option<String>,
    pub stage_content: Option<String>,
    pub stage_episode_range: Option<String>,
    pub stage_sequence: Option<u32>,
   pub output_dir: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JimengNovelExtractResult {
    pub content: String,
    pub output_path: Option<String>,
    pub analysis_mode: String,
    pub analysis_text: String,
    pub transcript_text: String,
    pub transcript_path: Option<String>,
    pub warnings: Vec<String>,
    pub canvas_url: Option<String>,
    pub logs: Vec<String>,
    pub elapsed_ms: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ExtractProgressPayload {
    run_id: String,
    stage: String,
    percent: u32,
    text: String,
    log: Option<String>,
    is_error: bool,
}

fn emit_extract_progress(
    app: &AppHandle,
    run_id: &str,
    stage: &str,
    percent: u32,
    text: &str,
    log: Option<String>,
    is_error: bool,
) {
    let _ = app.emit(
        EXTRACT_PROGRESS_EVENT,
        ExtractProgressPayload {
            run_id: run_id.to_string(),
            stage: stage.to_string(),
            percent,
            text: text.to_string(),
            log,
            is_error,
        },
    );
}

fn extract_stage(app: &AppHandle, run_id: &str, logs: &mut Vec<String>, percent: u32, text: &str) {
    logs.push(text.to_string());
    emit_extract_progress(app, run_id, "stage", percent, text, None, false);
}

fn extract_log(app: &AppHandle, run_id: &str, logs: &mut Vec<String>, line: &str, is_error: bool) {
    logs.push(line.to_string());
    emit_extract_progress(
        app,
        run_id,
        "log",
        0,
        "",
        Some(line.to_string()),
        is_error,
    );
}

fn run_novel_cli_in_dir(
    executable: &str,
    args: &[String],
    current_dir: &Path,
    timeout: Duration,
) -> Result<(bool, String), String> {
    let resolved = resolve_novel_executable(executable)?;
    spawn_cli_capture_in_dir(&resolved, args, timeout, &[], current_dir)
}

/// 执行一个 CLI 步骤并解析 JSON 信封；把「未登录」统一翻译成可操作的提示。
fn run_novel_step_json(
    executable: &str,
    args: &[String],
    current_dir: Option<&Path>,
    timeout: Duration,
    label: &str,
) -> Result<Value, String> {
    let result = match current_dir {
        Some(dir) => run_novel_cli_in_dir(executable, args, dir, timeout),
        None => run_novel_cli(executable, args, timeout),
    };
    let (ok, output) = match result {
        Ok(value) => value,
        Err(error) => return Err(ensure_logged_in_message(error)),
    };
    let value = match parse_json_output(&output) {
        Ok(value) => value,
        Err(error) => {
            if !ok {
                return Err(ensure_logged_in_message(format!(
                    "{label}失败：{}",
                    summary(&output)
                )));
            }
            return Err(error);
        }
    };
    if let Some(message) = error_message_from_value(&value) {
        return Err(ensure_logged_in_message(format!("{label}失败：{message}")));
    }
    if value.get("status").and_then(Value::as_str) == Some("error") {
        return Err(ensure_logged_in_message(format!(
            "{label}失败：{}",
            summary(&output)
        )));
    }
    if !ok {
        return Err(ensure_logged_in_message(format!(
            "{label}失败：{}",
            summary(&output)
        )));
    }
    Ok(value)
}

fn read_nonempty_text(path: &Path) -> Option<String> {
    fs::read_to_string(path)
        .ok()
        .map(|text| text.trim().to_string())
        .filter(|text| !text.is_empty())
}

fn write_text_input(
    dir: &Path,
    filename: &str,
    content: &str,
) -> Result<PathBuf, String> {
    let path = dir.join(filename);
    fs::write(&path, content).map_err(|error| format!("写入 {} 失败: {error}", path.display()))?;
    Ok(path)
}

fn collect_text_files(dir: &Path, out: &mut Vec<PathBuf>) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            collect_text_files(&path, out);
            continue;
        }
        let ext = path
            .extension()
            .and_then(|value| value.to_str())
            .unwrap_or("")
            .to_ascii_lowercase();
        if matches!(ext.as_str(), "txt" | "md") {
            out.push(path);
        }
    }
}

fn find_largest_text_file(dir: &Path) -> Option<PathBuf> {
    let mut files = Vec::new();
    collect_text_files(dir, &mut files);
    files.sort_by_key(|path| std::cmp::Reverse(fs::metadata(path).map(|m| m.len()).unwrap_or(0)));
    files.into_iter().next()
}

fn is_breakdown_overview_file(path: &Path) -> bool {
    let name = path
        .file_name()
        .and_then(|value| value.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    name.contains("全片")
        || name.contains("概览")
        || name.contains("总览")
        || name.contains("overview")
        || name.contains("summary")
}

/// 全片拆解会把「全片创作拆解」（概览）和每个片段的「镜头拆解」分别写成文本文件。
/// 之前只取最大的一个文件，结果经常拿到片段拆解、丢掉概览里的剧情与台词信息，
/// DreamScript 只能凭空编对白。这里把概览排最前、片段拆解一起带上。
fn collect_breakdown_texts(dir: &Path) -> Option<String> {
    let mut files = Vec::new();
    collect_text_files(dir, &mut files);
    if files.is_empty() {
        return None;
    }
    files.sort_by(|a, b| {
        let overlap = is_breakdown_overview_file(b).cmp(&is_breakdown_overview_file(a));
        overlap.then_with(|| {
            a.file_name()
                .and_then(|value| value.to_str())
                .unwrap_or("")
                .cmp(b.file_name().and_then(|value| value.to_str()).unwrap_or(""))
        })
    });
    let mut sections: Vec<String> = Vec::new();
    let mut total_chars = 0usize;
    const MAX_CHARS: usize = 24_000;
    for path in files {
        let Some(text) = read_nonempty_text(&path) else {
            continue;
        };
        let title = path
            .file_stem()
            .and_then(|value| value.to_str())
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .unwrap_or("拆解内容");
        let section = format!("### {title}\n\n{text}");
        let chars = section.chars().count();
        if total_chars > 0 && total_chars + chars > MAX_CHARS {
            continue;
        }
        total_chars += chars;
        sections.push(section);
    }
    if sections.is_empty() {
        None
    } else {
        Some(sections.join("\n\n---\n\n"))
    }
}

fn status_strings(value: &Value) -> Vec<String> {
    let data = value.get("data").unwrap_or(value);
    let mut found = Vec::new();
    let mut push = |candidate: Option<&str>| {
        if let Some(text) = candidate {
            let normalized = text.trim().to_ascii_lowercase();
            if !normalized.is_empty() {
                found.push(normalized);
            }
        }
    };
    push(data.get("status").and_then(Value::as_str));
    push(data.get("taskStatus").and_then(Value::as_str));
    push(data.pointer("/state/status").and_then(Value::as_str));
    if let Some(state) = data.get("state").and_then(Value::as_str) {
        push(Some(state));
    }
    if let Some(items) = data.get("items").and_then(Value::as_array) {
        for item in items {
            push(item.get("status").and_then(Value::as_str));
        }
    }
    found
}

fn value_indicates_running(value: &Value) -> bool {
    status_strings(value).iter().any(|status| {
        matches!(
            status.as_str(),
            "running" | "pending" | "processing" | "queued" | "submitted" | "in_progress"
        )
    })
}

fn failed_reason_from_value(value: &Value) -> Option<String> {
    let data = value.get("data").unwrap_or(value);
    let is_failed = |status: &str| {
        matches!(
            status,
            "failed" | "error" | "cancelled" | "canceled" | "rejected"
        )
    };
    if status_strings(value).iter().any(|status| is_failed(status)) {
        let message = data
            .get("message")
            .and_then(Value::as_str)
            .or_else(|| data.get("reason").and_then(Value::as_str))
            .or_else(|| data.pointer("/error/message").and_then(Value::as_str));
        if let Some(message) = message.filter(|item| !item.trim().is_empty()) {
            return Some(message.to_string());
        }
        if let Some(items) = data.get("items").and_then(Value::as_array) {
            for item in items {
                if let Some(status) = item.get("status").and_then(Value::as_str) {
                    if is_failed(&status.to_ascii_lowercase()) {
                        if let Some(message) = item
                            .get("reason")
                            .and_then(Value::as_str)
                            .or_else(|| item.get("message").and_then(Value::as_str))
                        {
                            if !message.trim().is_empty() {
                                return Some(message.to_string());
                            }
                        }
                    }
                }
            }
        }
        return Some(summary(&data.to_string()));
    }
    if let Some(error) = data.get("error").filter(|item| !item.is_null()) {
        if let Some(message) = error.as_str() {
            return Some(message.to_string());
        }
        if let Some(message) = error.get("message").and_then(Value::as_str) {
            return Some(message.to_string());
        }
    }
    None
}

fn extract_text_from_value(value: &Value) -> Option<String> {
    fn visit(value: &Value, best: &mut String) {
        match value {
            Value::Object(map) => {
                for (key, item) in map {
                    let lower = key.to_ascii_lowercase();
                    if matches!(
                        lower.as_str(),
                        "text"
                            | "content"
                            | "markdown"
                            | "analysis"
                            | "overview"
                            | "outline"
                            | "script"
                            | "episode"
                            | "resulttext"
                            | "fulltext"
                    ) {
                        if let Some(text) = item.as_str() {
                            let trimmed = text.trim();
                            if trimmed.len() > best.len() {
                                *best = trimmed.to_string();
                            }
                        }
                    }
                    visit(item, best);
                }
            }
            Value::Array(items) => {
                for item in items {
                    visit(item, best);
                }
            }
            _ => {}
        }
    }
    let mut best = String::new();
    visit(value, &mut best);
    if best.trim().is_empty() {
        None
    } else {
        Some(best)
    }
}

fn fetch_node_text(executable: &str, workdir: &Path, key: &str) -> Option<String> {
    let args = vec![
        "node".to_string(),
        "get".to_string(),
        "--key".to_string(),
        key.to_string(),
        "-j".to_string(),
    ];
    let value = run_novel_step_json(
        executable,
        &args,
        Some(workdir),
        Duration::from_secs(90),
        "读取视频分析节点",
    )
    .ok()?;
    extract_text_from_value(&value)
}

fn resolve_analysis_content(
    mode: &str,
    out_file: &Path,
    out_dir: &Path,
    value: &Value,
) -> Option<String> {
    if let Some(text) = read_nonempty_text(out_file) {
        return Some(text);
    }
    if mode == "breakdown" {
        if let Some(text) = collect_breakdown_texts(out_dir) {
            return Some(text);
        }
        if let Some(path) = find_largest_text_file(out_dir) {
            if let Some(text) = read_nonempty_text(&path) {
                return Some(text);
            }
        }
    }
    extract_text_from_value(value)
}

fn run_video_analysis_step(
    executable: &str,
    workdir: &Path,
    mode: &str,
    app: &AppHandle,
    run_id: &str,
    logs: &mut Vec<String>,
    cancel: &ExtractCancelGuard,
) -> Result<(String, String), String> {
    cancel.check()?;
    let request_id = format!("lentalk-analysis-{}", uuid::Uuid::new_v4());
    let target_key = "analysis/overview";
    let out_file = workdir.join("analysis.md");
    let out_dir = workdir.join("breakdown-out");
    let label = if mode == "breakdown" {
        "全片拆解"
    } else {
        "画面解析"
    };

    let mut args = vec![
        "node".to_string(),
        "tool".to_string(),
        "video".to_string(),
        if mode == "breakdown" {
            "breakdown".to_string()
        } else {
            "analyze".to_string()
        },
        "--key".to_string(),
        "source/video".to_string(),
        "--target-key".to_string(),
        target_key.to_string(),
        "--request-id".to_string(),
        request_id.clone(),
        "--wait".to_string(),
        "480".to_string(),
    ];
    if mode == "breakdown" {
        fs::create_dir_all(&out_dir)
            .map_err(|error| format!("无法创建拆解输出目录: {error}"))?;
        args.push("--input".to_string());
        args.push(r#"{"groupKey":"全片拆解"}"#.to_string());
        args.push("--out".to_string());
        args.push(output_dir_with_separator(&out_dir));
    } else {
        args.push("--input".to_string());
        args.push("{}".to_string());
        args.push("--out".to_string());
        args.push(out_file.to_string_lossy().to_string());
    }
    args.push("-j".to_string());

    extract_log(
        app,
        run_id,
        logs,
        &format!("开始{label}（请求号 {request_id}）"),
        false,
    );
    let mut value = run_novel_step_json(
        executable,
        &args,
        Some(workdir),
        Duration::from_secs(600),
        label,
    )?;
    if let Some(reason) = failed_reason_from_value(&value) {
        return Err(format!("视频{label}失败：{reason}"));
    }
    let mut content = resolve_analysis_content(mode, &out_file, &out_dir, &value);

    let mut polls = 0;
    while content.is_none() && value_indicates_running(&value) && polls < 3 {
        cancel.check()?;
        polls += 1;
        extract_stage(
            app,
            run_id,
            logs,
            46,
            &format!("{label}仍在处理，继续等待第 {polls} 次续查…"),
        );
        let mut poll_args = vec![
            "node".to_string(),
            "tool".to_string(),
            "video".to_string(),
            "result".to_string(),
            "--request-id".to_string(),
            request_id.clone(),
            "--wait".to_string(),
            "300".to_string(),
        ];
        if mode == "breakdown" {
            poll_args.push("--out".to_string());
            poll_args.push(output_dir_with_separator(&out_dir));
        } else {
            poll_args.push("--out".to_string());
            poll_args.push(out_file.to_string_lossy().to_string());
        }
        poll_args.push("-j".to_string());
        value = run_novel_step_json(
            executable,
            &poll_args,
            Some(workdir),
            Duration::from_secs(360),
            &format!("{label}续查"),
        )?;
        if let Some(reason) = failed_reason_from_value(&value) {
            return Err(format!("视频{label}失败：{reason}"));
        }
        content = resolve_analysis_content(mode, &out_file, &out_dir, &value);
    }

    if content.is_none() {
        if let Some(text) = fetch_node_text(executable, workdir, target_key) {
            content = Some(text);
        }
    }
    if content.is_none() {
        if let Some(data) = value.get("data").filter(|item| !item.is_null()) {
            let pretty = serde_json::to_string_pretty(data).unwrap_or_default();
            if !pretty.trim().is_empty() {
                content = Some(pretty);
            }
        }
    }
    let text = content.ok_or_else(|| format!("视频{label}完成但未返回分析文本"))?;
    extract_log(
        app,
        run_id,
        logs,
        &format!("{label}完成，得到 {} 字分析文本", text.chars().count()),
        false,
    );
    Ok((text, request_id))
}

fn run_transcribe_step(
    executable: &str,
    workdir: &Path,
    source_video: &Path,
    app: &AppHandle,
    run_id: &str,
    logs: &mut Vec<String>,
    cancel: &ExtractCancelGuard,
) -> Result<String, String> {
    cancel.check()?;
    let srt_path = workdir.join("transcript.srt");
    let args = vec![
        "transcribe".to_string(),
        source_video.to_string_lossy().to_string(),
        "--srt".to_string(),
        srt_path.to_string_lossy().to_string(),
        "--wait".to_string(),
        "180".to_string(),
        "-j".to_string(),
    ];
    let mut value = run_novel_step_json(
        executable,
        &args,
        Some(workdir),
        Duration::from_secs(240),
        "提取台词",
    )?;
    if let Some(reason) = failed_reason_from_value(&value) {
        return Err(format!("提取台词失败：{reason}"));
    }
    let mut polls = 0;
    while value_indicates_running(&value) && polls < 2 {
        cancel.check()?;
        polls += 1;
        extract_stage(
            app,
            run_id,
            logs,
            66,
            &format!("台词识别仍在处理，继续等待第 {polls} 次续查…"),
        );
        value = run_novel_step_json(
            executable,
            &args,
            Some(workdir),
            Duration::from_secs(240),
            "提取台词续查",
        )?;
        if let Some(reason) = failed_reason_from_value(&value) {
            return Err(format!("提取台词失败：{reason}"));
        }
    }
    if value_indicates_running(&value) {
        return Err("台词识别仍在处理中，请稍后重试".to_string());
    }
    let data = value.get("data").unwrap_or(&value);
    let item = data
        .get("items")
        .and_then(Value::as_array)
        .and_then(|items| items.first());
    let status = item
        .and_then(|item| item.get("status"))
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_ascii_lowercase();
    if status == "no_speech" {
        extract_log(app, run_id, logs, "视频中未识别到人声台词", false);
        return Ok(String::new());
    }
    if matches!(status.as_str(), "failed" | "error" | "cancelled" | "canceled" | "rejected") {
        let reason = item
            .and_then(|item| {
                item.get("reason")
                    .or_else(|| item.get("message"))
                    .or_else(|| item.get("error"))
            })
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|text| !text.is_empty())
            .unwrap_or("台词识别失败");
        return Err(reason.to_string());
    }
    let text = item
        .and_then(|item| item.get("text"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|text| !text.is_empty())
        .map(str::to_string)
        .or_else(|| extract_text_from_value(&value))
        .unwrap_or_default();
    extract_log(
        app,
        run_id,
        logs,
        &format!("台词提取完成，得到 {} 字", text.chars().count()),
        false,
    );
    Ok(text)
}

fn add_text_option(
    args: &mut Vec<String>,
    input_dir: &Path,
    flag: &str,
    filename: &str,
    value: Option<&str>,
) -> Result<(), String> {
    if let Some(text) = value.map(str::trim).filter(|text| !text.is_empty()) {
        let path = write_text_input(input_dir, filename, text)?;
        args.push(flag.to_string());
        args.push(path.to_string_lossy().to_string());
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
fn run_script_step(
    executable: &str,
    workdir: &Path,
    mut args: Vec<String>,
    out_file: &Path,
    label: &str,
    app: &AppHandle,
    run_id: &str,
    logs: &mut Vec<String>,
    cancel: &ExtractCancelGuard,
) -> Result<String, String> {
    args.push("-j".to_string());
    for attempt in 0..3 {
        cancel.check()?;
        let value = run_novel_step_json(
            executable,
            &args,
            Some(workdir),
            Duration::from_secs(390),
            label,
        )?;
        if let Some(reason) = failed_reason_from_value(&value) {
            return Err(format!("{label}失败：{reason}"));
        }
        if let Some(content) = read_nonempty_text(out_file) {
            return Ok(content);
        }
        if let Some(content) = extract_text_from_value(&value) {
            if !content.trim().is_empty() && !value_indicates_running(&value) {
                let _ = fs::write(out_file, &content);
                return Ok(content);
            }
        }
        if value_indicates_running(&value) && attempt < 2 {
            extract_stage(
                app,
                run_id,
                logs,
                88,
                &format!("{label}仍在生成，继续等待第 {} 次续查…", attempt + 1),
            );
            continue;
        }
        if !value_indicates_running(&value) {
            break;
        }
    }
    Err(format!("{label}完成但未返回剧本正文"))
}

fn sanitize_file_stem(stem: &str) -> String {
    let cleaned: String = stem
        .chars()
        .map(|ch| {
            if matches!(ch, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*') || ch.is_control()
            {
                '_'
            } else {
                ch
            }
        })
        .collect();
    let trimmed = cleaned.trim().trim_matches('.').to_string();
    if trimmed.is_empty() {
        "视频".to_string()
    } else {
        trimmed.chars().take(60).collect()
    }
}

fn join_nonempty<'a>(items: impl IntoIterator<Item = &'a str>) -> Option<String> {
    let joined = items
        .into_iter()
        .map(str::trim)
        .filter(|text| !text.is_empty())
        .collect::<Vec<_>>()
        .join("\n\n");
    if joined.trim().is_empty() {
        None
    } else {
        Some(joined)
    }
}

#[tauri::command]
pub async fn jimeng_novel_extract_script(
    app: AppHandle,
    request: JimengNovelExtractRequest,
) -> Result<JimengNovelExtractResult, String> {
    tokio::task::spawn_blocking(move || run_extract_script_blocking(&app, request))
        .await
        .map_err(|error| format!("即梦扒剧本任务中断: {error}"))?
}

fn run_extract_script_blocking(
    app: &AppHandle,
    request: JimengNovelExtractRequest,
) -> Result<JimengNovelExtractResult, String> {
    let started_at = Instant::now();
    let executable = request.executable.trim().to_string();
    if executable.is_empty() {
        return Err("请先在「设置 - 密钥 - 即梦短剧 CLI」中填写可执行命令".to_string());
    }
    let source_video = PathBuf::from(request.source_video.trim());
    if request.source_video.trim().is_empty() || !source_video.is_file() {
        return Err("请选择本机视频文件后再开始即梦扒剧本".to_string());
    }
    let mode = match request.video_analysis.trim().to_ascii_lowercase().as_str() {
        "breakdown" => "breakdown".to_string(),
        "analyze" | "" => "analyze".to_string(),
        other => return Err(format!("不支持的视频分析方式：{other}")),
    };
    let output_type = match request.output_type.trim().to_ascii_lowercase().as_str() {
        "episode" => "episode".to_string(),
        "outline" | "" => "outline".to_string(),
        other => return Err(format!("不支持的剧本输出类型：{other}")),
    };
    let run_id = {
        let trimmed = request.run_id.trim();
        if trimmed.is_empty() {
            format!("jimeng-pajuben-{}", uuid::Uuid::new_v4())
        } else {
            trimmed.to_string()
        }
    };
    let cancel = ExtractCancelGuard::new(&run_id);
    let mut logs: Vec<String> = Vec::new();
    let mut warnings: Vec<String> = Vec::new();
    let mut transcript_path: Option<String> = None;

    let status = query_status_blocking(&executable);
    if !status.found {
        return Err(status.message);
    }
    if !status.logged_in {
        return Err("即梦短剧 CLI 尚未登录：请先到「设置 → 密钥 → 即梦短剧 CLI」完成登录授权，再使用即梦扒剧本".to_string());
    }

    let run_dir = new_run_dir("jimeng-pajuben")?;
    let result = (|| -> Result<JimengNovelExtractResult, String> {
        let workdir = run_dir.join("project");
        let input_dir = run_dir.join("inputs");
        let mut canvas_url: Option<String> = None;
        fs::create_dir_all(&workdir).map_err(|error| format!("无法创建工作目录: {error}"))?;
        fs::create_dir_all(&input_dir).map_err(|error| format!("无法创建输入目录: {error}"))?;

        let video_stem = sanitize_file_stem(
            source_video
                .file_stem()
                .and_then(|value| value.to_str())
                .unwrap_or("视频"),
        );
        let output_dir = request
            .output_dir
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| {
                source_video
                    .parent()
                    .map(Path::to_path_buf)
                    .unwrap_or_else(|| PathBuf::from("."))
                    .join("剧本")
            });
        fs::create_dir_all(&output_dir)
            .map_err(|error| format!("无法创建输出目录 {}: {error}", output_dir.display()))?;

        // 1. 创建即梦画布项目
        cancel.check()?;
        extract_stage(app, &run_id, &mut logs, 8, "正在创建即梦短剧画布项目…");
        let init_args = vec![
            "init".to_string(),
            "--title".to_string(),
            format!("LenTalk 即梦扒剧本 - {video_stem}"),
            "-j".to_string(),
        ];
        let init_value = run_novel_step_json(
            &executable,
            &init_args,
            Some(&workdir),
            Duration::from_secs(120),
            "创建即梦画布",
        )?;
        canvas_url = init_value
            .pointer("/data/url")
            .and_then(Value::as_str)
            .or_else(|| init_value.pointer("/data/canvasUrl").and_then(Value::as_str))
            .map(str::to_string);
        extract_log(
            app,
            &run_id,
            &mut logs,
            "画布项目创建完成",
            false,
        );

        // 2. 把源视频挂到画布节点（本地文件自动上传并等待就绪）
        cancel.check()?;
        extract_stage(app, &run_id, &mut logs, 20, "正在上传视频到即梦画布…");
        let upload_args = vec![
            "node".to_string(),
            "create".to_string(),
            "--key".to_string(),
            "source/video".to_string(),
            "--type".to_string(),
            "video".to_string(),
            "--asset".to_string(),
            format!("file:{}", source_video.to_string_lossy()),
            "-j".to_string(),
        ];
        let _upload_value = run_novel_step_json(
            &executable,
            &upload_args,
            Some(&workdir),
            Duration::from_secs(600),
            "上传源视频",
        )?;
        extract_log(app, &run_id, &mut logs, "源视频已就绪", false);

        // 3. 看视频：video analyze / video breakdown
        cancel.check()?;
        extract_stage(
            app,
            &run_id,
            &mut logs,
            34,
            if mode == "breakdown" {
                "正在全片拆解视频画面、镜头与内容…"
            } else {
                "正在解析视频画面、镜头与内容…"
            },
        );
        let (analysis_text, _analysis_request_id) = run_video_analysis_step(
            &executable,
            &workdir,
            &mode,
            app,
            &run_id,
            &mut logs,
            &cancel,
        )?;

        // 4. 提取台词（可选；失败不阻断已拿到的画面分析）
        let mut transcript_text = String::new();
        if request.extract_dialogue {
            cancel.check()?;
            extract_stage(app, &run_id, &mut logs, 58, "正在提取视频台词与时间轴…");
            match run_transcribe_step(
                &executable,
                &workdir,
                &source_video,
                app,
                &run_id,
                &mut logs,
                &cancel,
            ) {
                Ok(text) => transcript_text = text,
                Err(error) => {
                    if error == EXTRACT_CANCELED_MESSAGE {
                        return Err(error);
                    }
                    let warning = format!("台词提取未成功，已仅用画面分析继续：{error}");
                    extract_log(app, &run_id, &mut logs, &warning, true);
                    warnings.push(warning);
                }
            }
        } else {
            let warning =
                "未开启台词提取：剧本对白只依据画面分析生成，可能与原视频台词不一致。".to_string();
            extract_log(app, &run_id, &mut logs, &warning, true);
            warnings.push(warning);
        }
        if request.extract_dialogue && transcript_text.trim().is_empty() {
            let warning = "未识别到台词文本：剧本对白只依据画面分析生成，可能与原视频台词不一致。".to_string();
            extract_log(app, &run_id, &mut logs, &warning, true);
            warnings.push(warning);
        }
        if !transcript_text.trim().is_empty() {
            let transcript_out = output_dir.join(format!("{video_stem}-即梦台词.txt"));
            if fs::write(&transcript_out, &transcript_text).is_ok() {
                transcript_path = Some(transcript_out.to_string_lossy().to_string());
            }
        }

        // 5. 组装给 DreamScript 的参考内容
        let mut ref_sections: Vec<String> = Vec::new();
        ref_sections.push(if transcript_text.trim().is_empty() {
            "## 扒剧本约束\n\n- 这是一条“依据参考视频还原剧本”的任务，不是自由改编：必须保留参考视频中的人物身份、人物关系、核心情节与结尾动作。\n- 本次没有可用的逐字台词稿：请依据画面分析中出现的原话与人物信息写对白，不要新增参考里没有的人物、症状、商品名或剧情，不要自由发挥成另一个故事。".to_string()
        } else {
            "## 扒剧本约束\n\n- 这是一条“依据参考视频还原剧本”的任务，不是自由改编：必须保留参考视频中的人物身份、人物关系、核心情节与结尾动作。\n- 下方提供了视频台词转写：剧本对白必须逐字沿用台词稿，不得改写、替换、增删，也不得新增与台词稿不符的人物或情节；台词之间的动作、场景和镜头描述可以参考视频分析补充。".to_string()
        });
        ref_sections.push(format!(
            "## 视频{}结果\n\n{}",
            if mode == "breakdown" { "全片拆解" } else { "画面解析" },
            analysis_text
        ));
        if !transcript_text.trim().is_empty() {
            ref_sections.push(format!("## 视频台词转写\n\n{transcript_text}"));
        }
        if let Some(extra) = request
            .ref_content
            .as_deref()
            .map(str::trim)
            .filter(|text| !text.is_empty())
        {
            ref_sections.push(format!("## 用户补充参考\n\n{extra}"));
        }
        let reference_text = ref_sections.join("\n\n");

        cancel.check()?;
        let output_path;
        let content;
        if output_type == "outline" {
            extract_stage(app, &run_id, &mut logs, 72, "正在调用 DreamScript 生成分集大纲…");
            let episode_count = request.episode_count.unwrap_or(1).clamp(1, 100);
            let idea = request
                .idea
                .as_deref()
                .map(str::trim)
                .filter(|text| !text.is_empty())
                .unwrap_or("请根据参考视频内容还原并整理为短剧分集大纲，忠实保留原视频的剧情走向、人物关系和关键台词信息，不要自由改编。");
            let idea_path = write_text_input(&input_dir, "idea.md", idea)?;
            let ref_path = write_text_input(&input_dir, "reference.md", &reference_text)?;
            let outline_out = output_dir.join(format!("{video_stem}-即梦分集大纲.md"));
            let request_id = format!("lentalk-outline-{}", uuid::Uuid::new_v4());
            let mut args = vec![
                "script".to_string(),
                "outline".to_string(),
                "--episode-num".to_string(),
                episode_count.to_string(),
                "--idea-file".to_string(),
                idea_path.to_string_lossy().to_string(),
                "--ref-content-file".to_string(),
                ref_path.to_string_lossy().to_string(),
                "--request-id".to_string(),
                request_id,
                "--wait".to_string(),
                "300".to_string(),
                "--out".to_string(),
                outline_out.to_string_lossy().to_string(),
            ];
            if let Some(model_key) = request
                .model_key
                .as_deref()
                .map(str::trim)
                .filter(|text| !text.is_empty())
            {
                args.push("--model-key".to_string());
                args.push(model_key.to_string());
            }
            if let Some(localization) = request
                .script_localization
                .as_deref()
                .map(str::trim)
                .filter(|value| matches!(*value, "cn" | "i18n"))
            {
                args.push("--script-localization".to_string());
                args.push(localization.to_string());
            }
            content = run_script_step(
                &executable,
                &workdir,
                args,
                &outline_out,
                "DreamScript 分集大纲生成",
                app,
                &run_id,
                &mut logs,
                &cancel,
            )?;
            output_path = outline_out;
        } else {
            extract_stage(app, &run_id, &mut logs, 72, "正在调用 DreamScript 生成单集剧本…");
            let current_episode = request.episode_number.unwrap_or(1).max(1);
            let default_characters = "请严格按参考内容识别主要人物，写明身份、关系、性格与本集目标；不要新增参考中没有的人物。";
            let default_story_engine = "请严格按参考内容还原本集主线目标、核心阻碍与结果，不要改变原视频的剧情走向。";
            let default_summary = format!(
                "根据参考视频内容还原第 {current_episode} 集剧本，保留原视频的人物关系、关键情节与原台词语义，不要改编成另一个故事或编造与参考不符的对白。"
            );
            let characters = request
                .characters
                .as_deref()
                .map(str::trim)
                .filter(|text| !text.is_empty())
                .unwrap_or(default_characters);
            let story_engine = request
                .story_engine
                .as_deref()
                .map(str::trim)
                .filter(|text| !text.is_empty())
                .unwrap_or(default_story_engine);
            let current_summary = request
                .current_episode_summary
                .as_deref()
                .map(str::trim)
                .filter(|text| !text.is_empty())
                .unwrap_or(default_summary.as_str());
            let requirement = join_nonempty([
                request.requirement.as_deref().unwrap_or(""),
                "\n\n## 参考视频分析与台词（请据此还原本集剧本，严格遵守上方扒剧本约束）\n\n",
                reference_text.as_str(),
            ])
            .unwrap_or_else(|| reference_text.clone());

            let characters_path = write_text_input(&input_dir, "characters.md", characters)?;
            let story_path = write_text_input(&input_dir, "story_engine.md", story_engine)?;
            let summary_path =
                write_text_input(&input_dir, "current_episode_summary.md", current_summary)?;
            let requirement_path = write_text_input(&input_dir, "requirement.md", &requirement)?;

            let episode_out = output_dir.join(format!("{video_stem}-即梦第{current_episode}集.md"));
            let request_id = format!("lentalk-episode-{}", uuid::Uuid::new_v4());
            let mut args = vec![
                "script".to_string(),
                "episode".to_string(),
                "--current-episode".to_string(),
                current_episode.to_string(),
                "--characters-file".to_string(),
                characters_path.to_string_lossy().to_string(),
                "--story-engine-file".to_string(),
                story_path.to_string_lossy().to_string(),
                "--current-episode-summary-file".to_string(),
                summary_path.to_string_lossy().to_string(),
                "--requirement-file".to_string(),
                requirement_path.to_string_lossy().to_string(),
                "--request-id".to_string(),
                request_id,
                "--wait".to_string(),
                "300".to_string(),
                "--out".to_string(),
                episode_out.to_string_lossy().to_string(),
            ];
            add_text_option(
                &mut args,
                &input_dir,
                "--plot-positioning-file",
                "plot_positioning.md",
                request.plot_positioning.as_deref(),
            )?;
            add_text_option(
                &mut args,
                &input_dir,
                "--world-setting-file",
                "world_setting.md",
                request.world_setting.as_deref(),
            )?;
            add_text_option(
                &mut args,
                &input_dir,
                "--history-summary-file",
                "history_summary.md",
                request.history_summary.as_deref(),
            )?;
            add_text_option(
                &mut args,
                &input_dir,
                "--previous-script-file",
                "previous_script.md",
                request.previous_script.as_deref(),
            )?;
            add_text_option(
                &mut args,
                &input_dir,
                "--future-summary-file",
                "future_summary.md",
                request.future_summary.as_deref(),
            )?;
            add_text_option(
                &mut args,
                &input_dir,
                "--stage-content-file",
                "stage_content.md",
                request.stage_content.as_deref(),
            )?;
            if let Some(range) = request
                .stage_episode_range
                .as_deref()
                .map(str::trim)
                .filter(|text| !text.is_empty())
            {
                args.push("--stage-episode-range".to_string());
                args.push(range.to_string());
            }
            if let Some(sequence) = request.stage_sequence.filter(|value| *value > 0) {
                args.push("--stage-sequence".to_string());
                args.push(sequence.to_string());
            }
            if let Some(model_key) = request
                .model_key
                .as_deref()
                .map(str::trim)
                .filter(|text| !text.is_empty())
            {
                args.push("--model-key".to_string());
                args.push(model_key.to_string());
            }
            if let Some(localization) = request
                .script_localization
                .as_deref()
                .map(str::trim)
                .filter(|value| matches!(*value, "cn" | "i18n"))
            {
                args.push("--script-localization".to_string());
                args.push(localization.to_string());
            }
            content = run_script_step(
                &executable,
                &workdir,
                args,
                &episode_out,
                "DreamScript 单集剧本生成",
                app,
                &run_id,
                &mut logs,
                &cancel,
            )?;
            output_path = episode_out;
        }

        extract_stage(app, &run_id, &mut logs, 100, "即梦扒剧本完成");
        Ok(JimengNovelExtractResult {
            content,
            output_path: Some(output_path.to_string_lossy().to_string()),
            analysis_mode: mode,
            analysis_text,
            transcript_text,
            transcript_path,
            warnings,
            canvas_url,
            logs: logs.clone(),
            elapsed_ms: started_at.elapsed().as_millis() as u64,
        })
    })();
    let _ = fs::remove_dir_all(&run_dir);
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_envelope_and_surfaces_error_message() {
        let ok = parse_success_envelope(
            r#"{"status":"success","data":{"version":"1.0.24"},"error":null}"#,
        )
        .expect("success envelope");
        assert_eq!(
            ok.pointer("/data/version").and_then(Value::as_str),
            Some("1.0.24")
        );

        let err = parse_success_envelope(
            r#"{"status":"error","data":null,"error":{"code":"AUTH_FAILED","message":"尚未登录，请先执行 login"}}"#,
        )
        .expect_err("error envelope");
        assert!(err.contains("尚未登录"));
        assert!(err.contains("AUTH_FAILED"));
    }

    #[test]
    fn resolves_installed_cli_and_reports_version_and_login_state() {
        let Ok(resolved) = resolve_novel_executable("jimeng-novel") else {
            return;
        };
        if !Path::new(&resolved).is_file() {
            return;
        }
        assert!(resolved.to_ascii_lowercase().ends_with("jimeng-novel.exe"));
        let status = query_status_blocking("jimeng-novel");
        assert!(status.found, "status: {:?}", status);
        assert!(status.version.is_some(), "version should be detected");

        if status.logged_in {
            // 已登录时模型目录应能正常返回，不再要求未登录报错。
            let catalog = fetch_models_of_type("jimeng-novel", "image");
            assert!(catalog.is_ok(), "logged-in image catalog failed: {catalog:?}");
        } else {
            // 未登录时模型目录应返回可读的登录提示，而不是空目录或 panic。
            let err =
                fetch_models_of_type("jimeng-novel", "image").expect_err("logged-out catalog");
            assert!(
                err.contains("尚未登录") || err.contains("AUTH_FAILED"),
                "unexpected error: {err}"
            );
        }
    }

    #[test]
    fn detects_running_and_failed_task_states_from_envelopes() {
        let running: Value = serde_json::from_str(
            r#"{"status":"success","data":{"status":"running","threadId":"t1","runId":"r1"}}"#,
        )
        .unwrap();
        assert!(value_indicates_running(&running));
        assert!(failed_reason_from_value(&running).is_none());

        let failed: Value = serde_json::from_str(
            r#"{"status":"success","data":{"status":"failed","message":"视频时长超过 900 秒"}}"#,
        )
        .unwrap();
        assert!(!value_indicates_running(&failed));
        assert_eq!(
            failed_reason_from_value(&failed).as_deref(),
            Some("视频时长超过 900 秒")
        );

        let transcribe_running: Value = serde_json::from_str(
            r#"{"status":"success","data":{"items":[{"status":"running","text":""}]}}"#,
        )
        .unwrap();
        assert!(value_indicates_running(&transcribe_running));
    }

    #[test]
    fn extracts_longest_script_text_and_prefers_output_file() {
        let value: Value = serde_json::from_str(
            r#"{"status":"success","data":{"content":"短文本","items":[{"text":"这是最长的分析文本，用来确认嵌套字段也能被提取出来。"}]}}"#,
        )
        .unwrap();
        let text = extract_text_from_value(&value).expect("nested text");
        assert!(text.contains("最长的分析文本"));

        let dir = new_run_dir("jimeng-novel-test-extract").unwrap();
        let analyze_file = dir.join("analysis.md");
        fs::write(&analyze_file, "来自 --out 文件的完整分析文本").unwrap();
        let from_file = resolve_analysis_content("analyze", &analyze_file, &dir, &value).unwrap();
        assert_eq!(from_file, "来自 --out 文件的完整分析文本");

        let breakdown_dir = dir.join("breakdown-out");
        fs::create_dir_all(breakdown_dir.join("nested")).unwrap();
        fs::write(breakdown_dir.join("nested/overview.md"), "全片拆解概览正文").unwrap();
        let from_breakdown =
            resolve_analysis_content("breakdown", &dir.join("missing.md"), &breakdown_dir, &value)
                .unwrap();
        assert!(from_breakdown.contains("全片拆解概览正文"));

        // 全片拆解同时产出「全片创作拆解」和每个片段的「镜头拆解」：
        // 片段文件通常更大，之前只取最大文件会丢掉概览里的剧情与台词信息。
        let full_dir = dir.join("breakdown-full");
        fs::create_dir_all(&full_dir).unwrap();
        fs::write(full_dir.join("全片创作拆解.md"), "概览：老中医回答让他用藏九公腰椎贴").unwrap();
        fs::write(
            full_dir.join("片段 1 - 镜头拆解.md"),
            "镜头拆解：女士愁容说话，老中医拿出药盒推向镜头。".repeat(12),
        )
        .unwrap();
        let combined =
            resolve_analysis_content("breakdown", &dir.join("missing.md"), &full_dir, &value)
                .unwrap();
        let overview_pos = combined.find("全片创作拆解").expect("overview title");
        let segment_pos = combined.find("片段 1 - 镜头拆解").expect("segment title");
        assert!(overview_pos < segment_pos, "概览应排在片段拆解前面");
        assert!(combined.contains("让他用藏九公腰椎贴"));
        assert!(combined.contains("老中医拿出药盒推向镜头"));
        assert!(!combined.contains("最长的分析文本"));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn sanitizes_output_file_stems() {
        assert_eq!(sanitize_file_stem(r#"第1集: 视频/测试?*"#), "第1集_ 视频_测试__");
        assert_eq!(sanitize_file_stem("   "), "视频");
    }

    #[test]
    fn extracts_audio_task_ids_from_submit_and_query_envelopes() {
        let snake: Value = serde_json::from_str(
            r#"{"status":"success","data":{"status":"running","run_id":"run-1","thread_id":"thread-1","team_id":0}}"#,
        )
        .unwrap();
        assert_eq!(
            extract_audio_task_ids(&snake),
            (Some("run-1".to_string()), Some("thread-1".to_string()))
        );
        assert_eq!(extract_audio_team_id(&snake).as_deref(), Some("0"));

        let camel: Value = serde_json::from_str(
            r#"{"status":"success","data":{"task":{"runId":"run-2","threadId":"thread-2"}}}"#,
        )
        .unwrap();
        assert_eq!(
            extract_audio_task_ids(&camel),
            (Some("run-2".to_string()), Some("thread-2".to_string()))
        );
    }

    #[test]
    fn audio_pending_record_roundtrips_and_rejects_bad_tokens() {
        assert!(validate_generation_token("../escape").is_err());
        assert!(validate_generation_token("").is_err());
        assert_eq!(
            validate_generation_token("abc-123_XYZ").unwrap(),
            "abc-123_XYZ"
        );

        let root = std::env::temp_dir().join(format!(
            "lentalk-jimeng-novel-pending-test-{}",
            uuid::Uuid::new_v4()
        ));
        let pending = JimengNovelAudioPending {
            token: "token-1".to_string(),
            run_id: "run-1".to_string(),
            thread_id: "thread-1".to_string(),
            out_dir: "C:/tmp/out".to_string(),
            executable: "jimeng-novel".to_string(),
            team_id: Some("0".to_string()),
            model: "seedaudio_1.5".to_string(),
            created_at: 123,
        };
        write_audio_pending(&root, &pending).unwrap();
        assert_eq!(read_audio_pending(&root, "token-1"), Some(pending.clone()));
        remove_audio_pending(&root, "token-1");
        assert_eq!(read_audio_pending(&root, "token-1"), None);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn interprets_audio_query_running_succeeded_and_failed() {
        let dir = new_run_dir("jimeng-novel-test-audio-query").unwrap();
        let running: Value = serde_json::from_str(
            r#"{"status":"success","data":{"status":"running","completed":false}}"#,
        )
        .unwrap();
        assert!(matches!(
            interpret_audio_poll_value(&running, &dir),
            Ok(AudioQueryState::Running)
        ));

        let failed: Value = serde_json::from_str(
            r#"{"status":"success","data":{"status":"failed","message":"生成请求未能处理"}}"#,
        )
        .unwrap();
        let error = match interpret_audio_poll_value(&failed, &dir) {
            Err(error) => error,
            _ => panic!("failed run should be an error"),
        };
        assert!(error.contains("生成请求未能处理"));

        fs::write(dir.join("voice.wav"), b"RIFF").unwrap();
        let succeeded: Value = serde_json::from_str(
            r#"{"status":"success","data":{"status":"succeeded","completed":true}}"#,
        )
        .unwrap();
        match interpret_audio_poll_value(&succeeded, &dir) {
            Ok(AudioQueryState::Succeeded(path)) => assert!(path.ends_with("voice.wav")),
            _ => panic!("expected succeeded path"),
        }
        let _ = fs::remove_dir_all(&dir);
    }
}