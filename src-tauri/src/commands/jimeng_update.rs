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
/// 配套 Skill 上次随哪个 build 更新过（CLI 1.6.0 起官方发布包同时带 `skill.tar.gz`）。
const SKILL_BUILD_KEY: &str = "jimeng_canvas_skill_build";
/// 配套 Skill 在 `~/.agents/skills` 下的目录名。
const SKILL_DIR_NAME: &str = "dreamina-canvas-cli";
/// 写进 Skill 目录的批次标记，用于判断已安装的 Skill 是否跟得上当前 build。
const SKILL_MARKER_FILE: &str = ".lentalk-skill-build";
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
    /// 配套 Skill（`~/.agents/skills/dreamina-canvas-cli`）也需要随本次 build 更新
    #[serde(default)]
    pub skill_update_available: bool,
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
    let binary_update = match (&installed, &remote_build) {
        (Some(installed), Some(remote)) => installed != remote,
        _ => false,
    };
    let skill_update = match &remote_build {
        Some(remote) => !skill_is_current_for_build(app, remote),
        None => false,
    };
    let update_available = binary_update || skill_update;
    let message = if remote_build.is_none() {
        "连不上即梦的安装源，稍后再试".to_string()
    } else if installed.is_none() && !binary_update {
        "已记录当前版本，下次发布后会自动更新".to_string()
    } else if binary_update {
        format!(
            "有新版本可更新（{} → {}）",
            installed.clone().unwrap_or_default(),
            remote_build.clone().unwrap_or_default()
        )
    } else if skill_update {
        "有新版配套 Skill 可更新".to_string()
    } else {
        "已是最新".to_string()
    };
    JimengCanvasUpdateStatus {
        current_version: version,
        remote_build,
        installed_build: installed,
        update_available,
        skill_update_available: skill_update,
        message,
    }
}

/// 配套 Skill 目录的根：优先认官方安装器的 `DREAMINA_CANVAS_SKILL_DIR`，否则 `~/.agents/skills`。
fn skill_root_dir() -> Option<std::path::PathBuf> {
    if let Ok(dir) = std::env::var("DREAMINA_CANVAS_SKILL_DIR") {
        if !dir.trim().is_empty() {
            return Some(std::path::PathBuf::from(dir.trim()));
        }
    }
    let home = if cfg!(windows) {
        std::env::var("USERPROFILE")
    } else {
        std::env::var("HOME")
    }
    .ok()?;
    if home.trim().is_empty() {
        return None;
    }
    Some(std::path::PathBuf::from(home).join(".agents").join("skills"))
}

fn skill_dir_path() -> Option<std::path::PathBuf> {
    skill_root_dir().map(|root| root.join(SKILL_DIR_NAME))
}

/// 已安装的配套 Skill 是否对应当前 build：SKILL.md 得在，且批次标记（DB 或目录内标记文件）匹配。
fn skill_is_current_for_build(app: &AppHandle, remote_build: &str) -> bool {
    let Some(dir) = skill_dir_path() else {
        return false;
    };
    if !dir.join("SKILL.md").is_file() {
        return false;
    }
    if read_setting(app, SKILL_BUILD_KEY).as_deref() == Some(remote_build) {
        return true;
    }
    std::fs::read_to_string(dir.join(SKILL_MARKER_FILE))
        .map(|value| value.trim() == remote_build)
        .unwrap_or(false)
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

/// 同目录下的带标签兄弟文件：`dreamina-canvas` + `new-123` → `dreamina-canvas.new-123.exe`。
///
/// 必须保住原扩展名：Windows 只把 `.exe` 后缀的 PE 当程序执行（以前写成无后缀的
/// `dreamina-canvas.new-123`，既容易被安全软件拦，也让「残留文件」看起来更怪）。
fn tagged_sibling(target: &std::path::Path, tag: &str) -> std::path::PathBuf {
    let stem = target
        .file_stem()
        .map(|value| value.to_string_lossy().into_owned())
        .unwrap_or_else(|| "dreamina-canvas".to_string());
    match target.extension() {
        Some(ext) if !ext.is_empty() => {
            target.with_file_name(format!("{stem}.{tag}.{}", ext.to_string_lossy()))
        }
        _ => target.with_file_name(format!("{stem}.{tag}")),
    }
}

/// 把 `staged` 换成 `target`：原文件挪到 `backup`，新文件改名到位；失败则回滚。
///
/// Windows 上**正在运行的 exe 不允许被删除/覆盖**（`CopyFile` 直接报 sharing violation），
/// 但允许被**重命名** —— 旧进程继续跑改名后的文件，直到自己退出。
/// 以前这里先 `copy(target, backup)` 再 `copy(staged, target)`，只要更新时恰好有
/// `dreamina-canvas model ls` / 版本探测等后台进程在跑，覆盖那一步必失败，
/// 于是每次自动更新都停在「暂存写完、替换失败」，留下一个 `.new-*` 文件。
/// 改成同目录 rename 换位后，即使有旧进程没退出也能完成升级，而且全程没有「target 为空」的窗口。
pub(crate) fn swap_binary_file(
    staged: &std::path::Path,
    target: &std::path::Path,
    backup: &std::path::Path,
) -> Result<(), String> {
    let had_target = target.is_file();
    if had_target {
        if backup.exists() {
            std::fs::remove_file(backup).map_err(|error| format!("清理旧备份失败: {error}"))?;
        }
        std::fs::rename(target, backup).map_err(|error| format!("备份原版本失败: {error}"))?;
    }
    let installed = match std::fs::rename(staged, target) {
        Ok(()) => Ok(()),
        // 跨分区时 rename 会失败：此时 target 已经被挪走，可以安全 copy。
        Err(_) if had_target => std::fs::copy(staged, target)
            .map(|_| ())
            .and_then(|_| std::fs::remove_file(staged).or(Ok(()))),
        Err(error) => Err(error),
    };
    if let Err(error) = installed {
        if had_target {
            let _ = std::fs::remove_file(target);
            let _ = std::fs::rename(backup, target);
        }
        let _ = std::fs::remove_file(staged);
        return Err(format!(
            "替换可执行文件失败（可能正被占用，关掉正在运行的即梦命令后重试）: {error}"
        ));
    }
    Ok(())
}

/// 清理更新过程留下的暂存与旧备份：`dreamina-canvas.new-*`（不管有没有 `.exe` 后缀）
/// 一律清掉；`dreamina-canvas.bak-*` 只留最近 3 个。
fn cleanup_update_leftovers(target: &std::path::Path) {
    let (Some(parent), Some(stem)) = (target.parent(), target.file_stem()) else {
        return;
    };
    let stem = stem.to_string_lossy().to_string();
    let new_prefix = format!("{stem}.new-");
    let bak_prefix = format!("{stem}.bak-");
    let Ok(entries) = std::fs::read_dir(parent) else {
        return;
    };
    let mut backups: Vec<(SystemTime, std::path::PathBuf)> = Vec::new();
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        let path = entry.path();
        if path == target || !path.is_file() {
            continue;
        }
        if name.starts_with(&new_prefix) {
            let _ = std::fs::remove_file(&path);
        } else if name.starts_with(&bak_prefix) {
            let modified = entry
                .metadata()
                .and_then(|meta| meta.modified())
                .unwrap_or(UNIX_EPOCH);
            backups.push((modified, path));
        }
    }
    backups.sort_by(|left, right| right.0.cmp(&left.0));
    for (_, stale) in backups.into_iter().skip(3) {
        let _ = std::fs::remove_file(stale);
    }
}

/// 校验 `tar -tzf` 的条目列表：只允许 `dreamina-canvas-cli/` 下的普通路径，且必须带 SKILL.md。
fn validate_skill_entries(listing: &str) -> Result<(), String> {
    let prefix = format!("{SKILL_DIR_NAME}/");
    let mut any = false;
    let mut has_skill_md = false;
    for raw in listing.lines() {
        let entry = raw.trim().trim_end_matches('/');
        if entry.is_empty() {
            continue;
        }
        any = true;
        if entry != SKILL_DIR_NAME && !entry.starts_with(&prefix) {
            return Err(format!("Skill 压缩包含有越界路径：{entry}"));
        }
        if entry.contains('\\') || entry.contains(':') {
            return Err(format!("Skill 压缩包含有非法路径：{entry}"));
        }
        if entry.split('/').any(|segment| segment.is_empty() || segment == "." || segment == "..") {
            return Err(format!("Skill 压缩包含有非法路径：{entry}"));
        }
        if entry == format!("{SKILL_DIR_NAME}/SKILL.md") {
            has_skill_md = true;
        }
    }
    if !any {
        return Err("Skill 压缩包为空".to_string());
    }
    if !has_skill_md {
        return Err("Skill 压缩包缺少 SKILL.md".to_string());
    }
    Ok(())
}

/// 把 Skill 目录换位：旧目录先挪去备份，再把暂存目录改名到位；失败回滚。
fn swap_skill_dir(
    staged: &std::path::Path,
    target: &std::path::Path,
    backup: &std::path::Path,
) -> Result<(), String> {
    let had_target = target.exists();
    if had_target {
        if backup.exists() {
            std::fs::remove_dir_all(backup).map_err(|error| format!("清理旧 Skill 备份失败: {error}"))?;
        }
        std::fs::rename(target, backup).map_err(|error| format!("备份旧 Skill 失败: {error}"))?;
    }
    if let Err(error) = std::fs::rename(staged, target) {
        if had_target {
            let _ = std::fs::remove_dir_all(target);
            let _ = std::fs::rename(backup, target);
        }
        return Err(format!("替换配套 Skill 失败: {error}"));
    }
    Ok(())
}

/// 解压并安装配套 Skill。`archive` 是下载到本地的 `skill.tar.gz`。
fn install_skill_from_archive(
    archive: &std::path::Path,
    skill_root: &std::path::Path,
    remote_build: &str,
) -> Result<(), String> {
    let tar_bin = if cfg!(windows) { "tar.exe" } else { "tar" };
    let listing = std::process::Command::new(tar_bin)
        .arg("-tzf")
        .arg(archive)
        .output()
        .map_err(|error| format!("无法调用 tar 读取 Skill 压缩包: {error}"))?;
    if !listing.status.success() {
        return Err("Skill 压缩包无法读取".to_string());
    }
    validate_skill_entries(&String::from_utf8_lossy(&listing.stdout))?;

    std::fs::create_dir_all(skill_root).map_err(|error| format!("创建 Skill 目录失败: {error}"))?;
    let stage = skill_root.join(format!(".lentalk-skill-stage-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&stage);
    std::fs::create_dir_all(&stage).map_err(|error| format!("创建 Skill 暂存目录失败: {error}"))?;
    let outcome = (|| -> Result<(), String> {
        let extract = std::process::Command::new(tar_bin)
            .arg("-xzf")
            .arg(archive)
            .arg("-C")
            .arg(&stage)
            .output()
            .map_err(|error| format!("解压配套 Skill 失败: {error}"))?;
        if !extract.status.success() {
            return Err("解压配套 Skill 失败".to_string());
        }
        let staged_skill = stage.join(SKILL_DIR_NAME);
        if !staged_skill.join("SKILL.md").is_file() {
            return Err("配套 Skill 解压后缺少 SKILL.md".to_string());
        }
        std::fs::write(staged_skill.join(SKILL_MARKER_FILE), remote_build)
            .map_err(|error| format!("写入 Skill 版本标记失败: {error}"))?;
        let target = skill_root.join(SKILL_DIR_NAME);
        let backup = skill_root.join(format!(
            "{SKILL_DIR_NAME}.bak-{}-{}",
            now_secs(),
            std::process::id()
        ));
        swap_skill_dir(&staged_skill, &target, &backup)
    })();
    let _ = std::fs::remove_dir_all(&stage);
    if outcome.is_ok() {
        cleanup_skill_backups(skill_root);
    }
    outcome
}

/// Skill 目录备份只留最近 3 个，避免每次升级在 `~/.agents/skills` 里越堆越多。
fn cleanup_skill_backups(skill_root: &std::path::Path) {
    let prefix = format!("{SKILL_DIR_NAME}.bak-");
    let Ok(entries) = std::fs::read_dir(skill_root) else {
        return;
    };
    let mut backups: Vec<(SystemTime, std::path::PathBuf)> = entries
        .flatten()
        .filter(|entry| entry.file_name().to_string_lossy().starts_with(&prefix))
        .map(|entry| {
            let modified = entry
                .metadata()
                .and_then(|meta| meta.modified())
                .unwrap_or(UNIX_EPOCH);
            (modified, entry.path())
        })
        .collect();
    backups.sort_by(|left, right| right.0.cmp(&left.0));
    for (_, stale) in backups.into_iter().skip(3) {
        let _ = std::fs::remove_dir_all(stale);
    }
}

/// 下载并替换可执行文件与配套 Skill，成功后记录新的 build。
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

    let binary_needed = read_setting(&app, INSTALL_BUILD_KEY).as_deref() != Some(remote.as_str());
    let skill_needed = !skill_is_current_for_build(&app, &remote);
    if !binary_needed && !skill_needed {
        return Ok(build_status(&app, &executable, Some(remote)));
    }
    let skill_root = skill_root_dir()
        .ok_or_else(|| "找不到配套 Skill 的安装目录（~/.agents/skills）".to_string())?;

    let base_url = format!("https://jimeng.jianying.com/canvas-cli/install/{remote}");
    let target_clone = target.clone();
    let remote_clone = remote.clone();
    let (new_version, skill_outcome) = tokio::task::spawn_blocking(
        move || -> Result<(Option<String>, Result<bool, String>), String> {
            let outcome = (|| -> Result<(Option<String>, Result<bool, String>), String> {
            let client = reqwest::blocking::Client::builder()
                .timeout(DOWNLOAD_TIMEOUT)
                .build()
                .map_err(|error| format!("初始化下载失败: {error}"))?;

            // 1) 先把要装的东西都下载/校验好，再动磁盘 —— 下载失败时原版本原 Skill 原封不动。
            let mut staged_binary: Option<(std::path::PathBuf, String)> = None;
            if binary_needed {
                let bytes = client
                    .get(format!("{base_url}/dreamina-canvas_windows_amd64.exe"))
                    .send()
                    .and_then(|response| response.error_for_status())
                    .map_err(|error| format!("下载即梦 CLI 失败: {error}"))?
                    .bytes()
                    .map_err(|error| format!("读取即梦 CLI 失败: {error}"))?;
                if bytes.len() < 1024 * 1024 {
                    return Err("下载到的文件不完整（体积过小），已保留原版本".to_string());
                }
                // 先落到同目录的临时文件（保留 .exe 后缀）：同盘 rename 是原子的，跨盘 copy 中途断电会留下半个 exe。
                let staged = tagged_sibling(&target_clone, &format!("new-{}", std::process::id()));
                if let Err(error) = std::fs::write(&staged, &bytes) {
                    let _ = std::fs::remove_file(&staged);
                    return Err(format!("写入临时文件失败: {error}"));
                }
                // 新文件自己先跑一遍 version —— 跑不起来就绝不替换，免得把用户搞成「没有任何 CLI」。
                let probe = match std::process::Command::new(&staged)
                    .args(["--format", "json", "version"])
                    .output()
                {
                    Ok(output) => output,
                    Err(error) => {
                        let _ = std::fs::remove_file(&staged);
                        return Err(format!("新版本无法执行，已保留原版本: {error}"));
                    }
                };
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
                staged_binary = Some((staged, version));
            }

            let skill_archive = if skill_needed {
                let bytes = client
                    .get(format!("{base_url}/skill.tar.gz"))
                    .send()
                    .and_then(|response| response.error_for_status())
                    .map_err(|error| format!("下载配套 Skill 失败: {error}"))?
                    .bytes()
                    .map_err(|error| format!("读取配套 Skill 失败: {error}"))?;
                if bytes.is_empty() {
                    return Err("下载到的配套 Skill 压缩包为空，已保留原版本".to_string());
                }
                let archive = std::env::temp_dir().join(format!(
                    "lentalk-jimeng-skill-{}-{}.tar.gz",
                    std::process::id(),
                    now_secs()
                ));
                std::fs::write(&archive, &bytes)
                    .map_err(|error| format!("写入配套 Skill 临时文件失败: {error}"))?;
                Some(archive)
            } else {
                None
            };

            // 2) 替换可执行文件（rename 换位，兼容后台仍跑着旧进程的情况）。
            let mut new_version = None;
            let mut binary_error: Option<String> = None;
            if let Some((staged, version)) = staged_binary {
                let backup = tagged_sibling(&target_clone, &format!("bak-{}", now_secs()));
                match swap_binary_file(&staged, &target_clone, &backup) {
                    Ok(()) => new_version = Some(version),
                    Err(error) => binary_error = Some(error),
                }
            }

            // 3) 替换配套 Skill（CLI 1.6.0 起发布批里带 skill.tar.gz）。
            let skill_result = match skill_archive {
                Some(archive) => {
                    let outcome = install_skill_from_archive(&archive, &skill_root, &remote_clone);
                    let _ = std::fs::remove_file(&archive);
                    outcome.map(|()| true)
                }
                None => Ok(false),
            };

            if let Some(error) = binary_error {
                return Err(error);
            }
            Ok((new_version, skill_result))
            })();
            // 不论成败都收拾一遍：失败时删掉本次的暂存（例如 Skill 下载失败时已落盘的 exe），
            // 顺手清掉历史更新留下的 `.new-*` 与超量的旧备份。
            cleanup_update_leftovers(&target_clone);
            outcome
        },
    )
    .await
    .map_err(|error| format!("更新即梦 CLI 中断: {error}"))??;

    if new_version.is_some() {
        write_setting(&app, INSTALL_BUILD_KEY, &remote)?;
    }
    let skill_updated = matches!(&skill_outcome, Ok(true));
    if skill_updated {
        write_setting(&app, SKILL_BUILD_KEY, &remote)?;
    }
    write_setting(&app, LAST_CHECK_KEY, &now_secs().to_string()).ok();
    let mut status = build_status(&app, &executable, Some(remote));
    let version_label = new_version
        .clone()
        .or_else(|| status.current_version.clone())
        .unwrap_or_default();
    status.message = match (new_version, &skill_outcome) {
        (Some(version), Ok(true)) => format!("已更新到 {version}（含配套 Skill）"),
        (Some(version), Ok(false)) => format!("已更新到 {version}"),
        (Some(version), Err(error)) => format!("已更新到 {version}，但配套 Skill 更新失败：{error}"),
        (None, Ok(true)) => format!("已更新到 {version_label}（含配套 Skill）"),
        (None, Ok(false)) => "已是最新".to_string(),
        (None, Err(error)) => return Err(format!("配套 Skill 更新失败：{error}")),
    };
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

    fn temp_dir(tag: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "lentalk-jimeng-update-test-{tag}-{}-{}",
            std::process::id(),
            now_secs()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn tagged_sibling_keeps_extension() {
        assert_eq!(
            tagged_sibling(std::path::Path::new("/opt/bin/dreamina-canvas.exe"), "new-42"),
            std::path::PathBuf::from("/opt/bin/dreamina-canvas.new-42.exe")
        );
        assert_eq!(
            tagged_sibling(std::path::Path::new("/opt/bin/dreamina-canvas"), "bak-1"),
            std::path::PathBuf::from("/opt/bin/dreamina-canvas.bak-1")
        );
    }

    #[test]
    fn swap_binary_file_moves_old_to_backup_and_installs_new() {
        let dir = temp_dir("swap");
        let target = dir.join("dreamina-canvas.exe");
        let backup = dir.join("dreamina-canvas.bak-1.exe");
        std::fs::write(&target, b"old").unwrap();
        let staged = tagged_sibling(&target, "new-1");
        std::fs::write(&staged, b"new").unwrap();
        swap_binary_file(&staged, &target, &backup).unwrap();
        assert_eq!(std::fs::read(&target).unwrap(), b"new");
        assert_eq!(std::fs::read(&backup).unwrap(), b"old");
        assert!(!staged.exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn swap_binary_file_rolls_back_when_staged_missing() {
        let dir = temp_dir("rollback");
        let target = dir.join("dreamina-canvas.exe");
        let backup = dir.join("dreamina-canvas.bak-1.exe");
        std::fs::write(&target, b"old").unwrap();
        let staged = tagged_sibling(&target, "new-1");
        let error = swap_binary_file(&staged, &target, &backup).unwrap_err();
        assert!(error.contains("替换可执行文件失败"));
        assert_eq!(std::fs::read(&target).unwrap(), b"old");
        assert!(!backup.exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 真机回归：Windows 上运行中的 exe 不能被覆盖，但能被重命名换位。
    /// 用一直在跑的 `ping` 改名成目标文件名，模拟「后台 `model ls` 还没退出时升级」。
    #[test]
    #[cfg(windows)]
    fn swap_binary_file_can_replace_a_running_executable() {
        let dir = temp_dir("locked");
        let target = dir.join("dreamina-canvas.exe");
        std::fs::copy(r"C:\Windows\System32\ping.exe", &target).unwrap();
        let mut child = std::process::Command::new(&target)
            .args(["-n", "60", "127.0.0.1"])
            .stdout(std::process::Stdio::null())
            .spawn()
            .unwrap();
        let staged = tagged_sibling(&target, "new-1");
        std::fs::write(&staged, b"new-binary").unwrap();
        let backup = tagged_sibling(&target, "bak-1");
        // 先确认「覆盖」确实会失败（证明这个测试真的踩到了共享冲突）。
        let overwrite = std::fs::copy(&staged, &target);
        assert!(overwrite.is_err(), "运行中的 exe 应拒绝覆盖");
        let result = swap_binary_file(&staged, &target, &backup);
        let _ = child.kill();
        let _ = child.wait();
        result.unwrap();
        assert_eq!(std::fs::read(&target).unwrap(), b"new-binary");
        assert!(backup.exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn cleanup_removes_stale_staged_files_and_old_backups() {
        let dir = temp_dir("cleanup");
        let target = dir.join("dreamina-canvas.exe");
        std::fs::write(&target, b"current").unwrap();
        for tag in ["new-47456", "new-15272.exe"] {
            std::fs::write(tagged_sibling(&target, tag), b"x").unwrap();
        }
        for tag in ["bak-1", "bak-2", "bak-3", "bak-4", "bak-5"] {
            std::fs::write(tagged_sibling(&target, tag), b"x").unwrap();
        }
        std::fs::write(dir.join("unrelated.txt"), b"keep").unwrap();
        cleanup_update_leftovers(&target);
        assert!(target.exists());
        assert!(dir.join("unrelated.txt").exists());
        let leftovers: Vec<String> = std::fs::read_dir(&dir)
            .unwrap()
            .flatten()
            .map(|entry| entry.file_name().to_string_lossy().into_owned())
            .collect();
        assert!(!leftovers.iter().any(|name| name.contains(".new-")), "{leftovers:?}");
        assert_eq!(
            leftovers.iter().filter(|name| name.contains(".bak-")).count(),
            3,
            "{leftovers:?}"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn validate_skill_entries_rejects_traversal_and_missing_skill_md() {
        assert!(validate_skill_entries(
            "dreamina-canvas-cli/\ndreamina-canvas-cli/SKILL.md\ndreamina-canvas-cli/references/\ndreamina-canvas-cli/references/a.md\n"
        )
        .is_ok());
        assert!(validate_skill_entries("dreamina-canvas-cli/SKILL.md\n../evil.txt\n").is_err());
        assert!(validate_skill_entries("other-dir/SKILL.md\n").is_err());
        assert!(validate_skill_entries("dreamina-canvas-cli/references/a.md\n").is_err());
        assert!(validate_skill_entries("").is_err());
        assert!(validate_skill_entries("dreamina-canvas-cli\\SKILL.md\n").is_err());
    }

    #[test]
    fn swap_skill_dir_moves_old_to_backup_and_installs_new() {
        let dir = temp_dir("skill-swap");
        let target = dir.join("dreamina-canvas-cli");
        let backup = dir.join("dreamina-canvas-cli.bak-1");
        let staged = dir.join("staged");
        std::fs::create_dir_all(target.join("references")).unwrap();
        std::fs::write(target.join("SKILL.md"), "old").unwrap();
        std::fs::create_dir_all(&staged).unwrap();
        std::fs::write(staged.join("SKILL.md"), "new").unwrap();
        swap_skill_dir(&staged, &target, &backup).unwrap();
        assert_eq!(std::fs::read_to_string(target.join("SKILL.md")).unwrap(), "new");
        assert_eq!(std::fs::read_to_string(backup.join("SKILL.md")).unwrap(), "old");
        assert!(!staged.exists());
        // 暂存缺失（失败路径）要回滚到旧目录
        let missing = dir.join("missing-staged");
        let backup2 = dir.join("dreamina-canvas-cli.bak-2");
        assert!(swap_skill_dir(&missing, &target, &backup2).is_err());
        assert_eq!(std::fs::read_to_string(target.join("SKILL.md")).unwrap(), "new");
        assert!(!backup2.exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn cleanup_skill_backups_keeps_latest_three() {
        let dir = temp_dir("skill-cleanup");
        for index in 1..=5 {
            let backup = dir.join(format!("dreamina-canvas-cli.bak-{index}-1"));
            std::fs::create_dir_all(&backup).unwrap();
            std::fs::write(backup.join("SKILL.md"), format!("v{index}")).unwrap();
            std::thread::sleep(std::time::Duration::from_millis(15));
        }
        let target = dir.join("dreamina-canvas-cli");
        std::fs::create_dir_all(&target).unwrap();
        std::fs::write(target.join("SKILL.md"), "current").unwrap();
        cleanup_skill_backups(&dir);
        let mut names: Vec<String> = std::fs::read_dir(&dir)
            .unwrap()
            .flatten()
            .filter(|entry| entry.file_name().to_string_lossy().starts_with("dreamina-canvas-cli.bak-"))
            .map(|entry| entry.file_name().to_string_lossy().into_owned())
            .collect();
        names.sort();
        assert_eq!(names.len(), 3, "{names:?}");
        assert!(target.join("SKILL.md").is_file());
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 真机回归：用系统 tar 做一份和官方同构的 `skill.tar.gz`，安装后 SKILL.md 与批次标记都到位。
    #[test]
    fn install_skill_from_archive_replaces_skill_dir() {
        let dir = temp_dir("skill-install");
        let bundle = dir.join("bundle");
        let skill_src = bundle.join("dreamina-canvas-cli");
        std::fs::create_dir_all(skill_src.join("references")).unwrap();
        std::fs::write(skill_src.join("SKILL.md"), "# new skill").unwrap();
        std::fs::write(skill_src.join("references").join("a.md"), "ref").unwrap();
        let archive = dir.join("skill.tar.gz");
        let tar_bin = if cfg!(windows) { "tar.exe" } else { "tar" };
        let status = std::process::Command::new(tar_bin)
            .arg("-czf")
            .arg(&archive)
            .arg("-C")
            .arg(&bundle)
            .arg("dreamina-canvas-cli")
            .status()
            .unwrap();
        assert!(status.success());

        let skill_root = dir.join("skills");
        let target = skill_root.join("dreamina-canvas-cli");
        std::fs::create_dir_all(&target).unwrap();
        std::fs::write(target.join("SKILL.md"), "# old skill").unwrap();
        std::fs::write(target.join("stale.txt"), "stale").unwrap();

        install_skill_from_archive(&archive, &skill_root, "1_6_0_625649026").unwrap();
        assert_eq!(std::fs::read_to_string(target.join("SKILL.md")).unwrap(), "# new skill");
        assert_eq!(std::fs::read_to_string(target.join("references").join("a.md")).unwrap(), "ref");
        assert!(!target.join("stale.txt").exists());
        assert_eq!(
            std::fs::read_to_string(target.join(SKILL_MARKER_FILE)).unwrap(),
            "1_6_0_625649026"
        );
        // 旧目录留了备份；暂存目录已清理
        let leftovers: Vec<String> = std::fs::read_dir(&skill_root)
            .unwrap()
            .flatten()
            .map(|entry| entry.file_name().to_string_lossy().into_owned())
            .collect();
        assert!(leftovers.iter().any(|name| name.starts_with("dreamina-canvas-cli.bak-")), "{leftovers:?}");
        assert!(!leftovers.iter().any(|name| name.starts_with(".lentalk-skill-stage-")), "{leftovers:?}");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
