//! 即梦画布 CLI 的**自动更新**。
//!
//! ## 为什么要有它
//!
//! 这个 CLI 是 LenTalk 与即梦之间的唯一通道，而它**升级会改命令名和必填参数**
//! （1.5.0 就把 `model list` 改成了 `model ls`、把 `--voice-id` 改成必填）。
//! 用户不升级 → 模型列表拉不到、音色选不了，界面上表现为「好好的功能突然坏了」，
//! 而在设置里手动换一个 40MB 的 exe 没人会主动做。
//!
//! ## 怎么判断「有新版本」
//!
//! 官方没有版本清单接口，但安装脚本里写死了下载目录：
//!
//! ```text
//! $DefaultDownloadBase = 'https://jimeng.jianying.com/canvas-cli/install/1_0_0_83'
//! ```
//!
//! 那个 build 号（`1_0_0_83`）才是「发布批次」，和 CLI 的 `version`（`1.5.2`）不是一套编号。
//! 所以本地记一个「上次装的是哪个 build」的标记，和服务端脚本里的做比较 —— 变了就更新。
//!
//! 首次运行时本地没有标记：**只记录、不下载**。否则每个新用户第一次打开就白等一次
//! 40MB 下载，而他的 CLI 其实本来就是新的。

use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::Serialize;
use tauri::AppHandle;

use super::jimeng_cli::{parse_canvas_payload, run_canvas_cli_with_timeout};
use crate::database;

/// 安装脚本地址。它同时是「最新发布批次」的唯一真相来源。
const INSTALL_SCRIPT_URL: &str = "https://jimeng.jianying.com/canvas-cli/install.ps1";
/// 下载目录前缀，脚本里长这样：`.../canvas-cli/install/1_0_0_83`
const INSTALL_BASE_MARKER: &str = "canvas-cli/install/";
/// 「上次装的是哪个 build」记在这里（DB settings，和模型目录缓存同一张表）。
const INSTALL_BUILD_KEY: &str = "jimeng_canvas_install_build";
/// 上一次「检查时间」，用于启动时不必每次都打网络。
const LAST_CHECK_KEY: &str = "jimeng_canvas_update_checked_at";
/// 启动检查的节流窗口：6 小时内不重复问服务端。
const CHECK_INTERVAL_SECS: i64 = 6 * 60 * 60;
/// 下载 exe 的超时。40MB 在慢网下也就一两分钟。
const DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(300);

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct JimengCanvasUpdateStatus {
    /// 当前可执行文件的 `version`（`1.5.2`），跑不起来时为 null
    pub current_version: Option<String>,
    /// 安装脚本里写的最新发布批次（`1_0_0_83`）
    pub remote_build: Option<String>,
    /// 上次装好时记下的批次；首次检查时为空
    pub installed_build: Option<String>,
    /// 有更新可装。首次检查（没有本地标记）时是 false —— 见文件头说明
    pub update_available: bool,
    /// 给界面直接用的一句话结论
    pub message: String,
}

fn now_secs() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|value| value.as_secs() as i64)
        .unwrap_or(0)
}

fn read_setting(app: &AppHandle, key: &str) -> Option<String> {
    let conn = database::open(app).ok()?;
    database::get_setting(&conn, key).ok()?
}

fn write_setting(app: &AppHandle, key: &str, value: &str) -> Result<(), String> {
    let conn = database::open(app)?;
    database::put_setting(&conn, key, value)
}

/// 从安装脚本里抠出 build 号。脚本是文本，不用 regex 依赖，按固定标记往后截。
fn parse_build_from_script(script: &str) -> Option<String> {
    let index = script.find(INSTALL_BASE_MARKER)?;
    let rest = &script[index + INSTALL_BASE_MARKER.len()..];
    let end = rest
        .find(|c: char| !(c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '-')))
        .unwrap_or(rest.len());
    let build = rest[..end].trim().trim_end_matches('/');
    if build.is_empty() {
        None
    } else {
        Some(build.to_string())
    }
}

fn current_version(executable: &str) -> Option<String> {
    let executable = executable.trim();
    if executable.is_empty() {
        return None;
    }
    let output = run_canvas_cli_with_timeout(
        executable,
        &["version".to_string(), "--format".to_string(), "json".to_string()],
        Duration::from_secs(30),
    )
    .ok()?;
    let data = parse_canvas_payload(&output).ok()?;
    data.get("version")
        .and_then(serde_json::Value::as_str)
        .map(str::to_string)
}

/// 拿安装脚本里的最新 build。失败返回 None（离线时不该把界面变成红色报错）。
fn fetch_remote_build() -> Option<String> {
    let client = reqwest::blocking::Client::builder()
        .timeout(Duration::from_secs(20))
        .build()
        .ok()?;
    let script = client
        .get(INSTALL_SCRIPT_URL)
        .send()
        .ok()?
        .error_for_status()
        .ok()?
        .text()
        .ok()?;
    parse_build_from_script(&script)
}

fn build_status(
    app: &AppHandle,
    executable: &str,
    remote_build: Option<String>,
) -> JimengCanvasUpdateStatus {
    let version = current_version(executable);
    let installed = read_setting(app, INSTALL_BUILD_KEY);
    let update_available = match (&installed, &remote_build) {
        (Some(installed), Some(remote)) => installed != remote,
        _ => false,
    };
    let message = if remote_build.is_none() {
        "连不上即梦的安装源，稍后再试".to_string()
    } else if installed.is_none() {
        "已记录当前版本，下次发布后会自动更新".to_string()
    } else if update_available {
        format!(
            "有新版本可更新（{} → {}）",
            installed.clone().unwrap_or_default(),
            remote_build.clone().unwrap_or_default()
        )
    } else {
        "已是最新".to_string()
    };
    JimengCanvasUpdateStatus {
        current_version: version,
        remote_build,
        installed_build: installed,
        update_available,
        message,
    }
}

/// 查一次更新。`manual=false` 时按 6 小时节流，避免每次开 App 都打网络。
#[tauri::command]
pub async fn jimeng_canvas_update_check(
    app: AppHandle,
    executable: String,
    manual: Option<bool>,
) -> Result<JimengCanvasUpdateStatus, String> {
    let manual = manual.unwrap_or(false);
    if !manual {
        if let Some(last) = read_setting(&app, LAST_CHECK_KEY).and_then(|value| value.parse::<i64>().ok()) {
            if now_secs() - last < CHECK_INTERVAL_SECS {
                // 节流窗口内：用本地信息回答，不打网络。
                let status = build_status(&app, &executable, read_setting(&app, INSTALL_BUILD_KEY));
                return Ok(status);
            }
        }
    }
    let checked = tokio::task::spawn_blocking(fetch_remote_build)
        .await
        .map_err(|error| format!("检查即梦 CLI 更新失败: {error}"))?;
    write_setting(&app, LAST_CHECK_KEY, &now_secs().to_string()).ok();
    // 首次检查：只落基线，不下载。
    if read_setting(&app, INSTALL_BUILD_KEY).is_none() {
        if let Some(build) = &checked {
            write_setting(&app, INSTALL_BUILD_KEY, build).ok();
        }
    }
    Ok(build_status(&app, &executable, checked))
}

/// 把可执行文件解析成磁盘上的真实路径。
///
/// 设置里存的是命令名（默认 `dreamina-canvas`），而替换文件需要绝对路径 ——
/// 依次试：已经是绝对路径 → PATH 上的同名命令（`where`）→ `%USERPROFILE%\bin`（官方安装位置）。
fn resolve_executable_path(executable: &str) -> Option<std::path::PathBuf> {
    let executable = executable.trim();
    if executable.is_empty() {
        return None;
    }
    let candidate = std::path::PathBuf::from(executable);
    if candidate.is_absolute() && candidate.is_file() {
        return Some(candidate);
    }
    let name = if cfg!(windows) && !executable.to_lowercase().ends_with(".exe") {
        format!("{executable}.exe")
    } else {
        executable.to_string()
    };
    if cfg!(windows) {
        if let Ok(output) = std::process::Command::new("where").arg(&name).output() {
            if output.status.success() {
                if let Some(line) = String::from_utf8_lossy(&output.stdout).lines().next() {
                    let path = std::path::PathBuf::from(line.trim());
                    if path.is_file() {
                        return Some(path);
                    }
                }
            }
        }
        if let Ok(home) = std::env::var("USERPROFILE") {
            let path = std::path::PathBuf::from(home).join("bin").join(&name);
            if path.is_file() {
                return Some(path);
            }
        }
    }
    None
}

/// 下载并替换可执行文件，成功后记录新的 build。
#[tauri::command]
pub async fn jimeng_canvas_update_apply(
    app: AppHandle,
    executable: String,
) -> Result<JimengCanvasUpdateStatus, String> {
    let target = resolve_executable_path(&executable)
        .ok_or_else(|| "找不到 dreamina-canvas 可执行文件，请先在设置里填写完整路径".to_string())?;
    let remote = tokio::task::spawn_blocking(fetch_remote_build)
        .await
        .map_err(|error| format!("检查即梦 CLI 更新失败: {error}"))?
        .ok_or_else(|| "连不上即梦的安装源，稍后再试".to_string())?;

    if read_setting(&app, INSTALL_BUILD_KEY).as_deref() == Some(remote.as_str()) {
        return Ok(build_status(&app, &executable, Some(remote)));
    }

    let download_url = format!(
        "https://jimeng.jianying.com/canvas-cli/install/{remote}/dreamina-canvas_windows_amd64.exe"
    );
    let target_clone = target.clone();
    let remote_clone = remote.clone();
    let new_version = tokio::task::spawn_blocking(move || -> Result<String, String> {
        let client = reqwest::blocking::Client::builder()
            .timeout(DOWNLOAD_TIMEOUT)
            .build()
            .map_err(|error| format!("初始化下载失败: {error}"))?;
        let bytes = client
            .get(&download_url)
            .send()
            .and_then(|response| response.error_for_status())
            .map_err(|error| format!("下载即梦 CLI 失败: {error}"))?
            .bytes()
            .map_err(|error| format!("读取即梦 CLI 失败: {error}"))?;
        if bytes.len() < 1024 * 1024 {
            return Err("下载到的文件不完整（体积过小），已保留原版本".to_string());
        }
        // 先落到同目录的临时文件：同盘 rename 是原子的，跨盘 copy 中途断电会留下半个 exe。
        let staged = target_clone.with_extension(format!("new-{}", std::process::id()));
        std::fs::write(&staged, &bytes).map_err(|error| format!("写入临时文件失败: {error}"))?;
        // 新文件自己先跑一遍 version —— 跑不起来就绝不替换，免得把用户搞成「没有任何 CLI」。
        let probe = std::process::Command::new(&staged)
            .args(["--format", "json", "version"])
            .output()
            .map_err(|error| format!("新版本无法执行，已保留原版本: {error}"))?;
        if !probe.status.success() {
            let _ = std::fs::remove_file(&staged);
            return Err("新版本无法执行，已保留原版本".to_string());
        }
        let version = serde_json::from_slice::<serde_json::Value>(&probe.stdout)
            .ok()
            .and_then(|value| {
                value
                    .get("data")
                    .and_then(|data| data.get("version"))
                    .and_then(|item| item.as_str())
                    .map(str::to_string)
            })
            .unwrap_or_else(|| remote_clone.clone());

        // Windows 上正在运行的 exe 不能被覆盖，但我们只在调用间隙替换；
        // 真失败时给出可操作的提示，而不是一句裸 os error。
        let backup = target_clone.with_extension(format!(
            "bak-{}",
            now_secs()
        ));
        std::fs::copy(&target_clone, &backup).map_err(|error| format!("备份原版本失败: {error}"))?;
        std::fs::copy(&staged, &target_clone).map_err(|error| {
            format!("替换可执行文件失败（可能正被占用，关掉正在运行的即梦命令后重试）: {error}")
        })?;
        let _ = std::fs::remove_file(&staged);
        Ok(version)
    })
    .await
    .map_err(|error| format!("更新即梦 CLI 中断: {error}"))??;

    write_setting(&app, INSTALL_BUILD_KEY, &remote)?;
    write_setting(&app, LAST_CHECK_KEY, &now_secs().to_string()).ok();
    let mut status = build_status(&app, &executable, Some(remote));
    status.message = format!("已更新到 {new_version}");
    Ok(status)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_build_from_install_script() {
        let script = "$DefaultDownloadBase = 'https://jimeng.jianying.com/canvas-cli/install/1_0_0_83'\n";
        assert_eq!(parse_build_from_script(script), Some("1_0_0_83".to_string()));
    }

    #[test]
    fn parse_build_tolerates_missing_marker() {
        assert_eq!(parse_build_from_script("nothing here"), None);
        assert_eq!(parse_build_from_script("canvas-cli/install/\n"), None);
    }
}
