//! 一键登录前探测安装；Windows 使用随包的用户级安装器，不依赖网络或新 PATH。
use std::path::Path;
use std::sync::Mutex;
use std::time::Duration;

use serde::Serialize;
use tauri::{AppHandle, Manager};

use super::jimeng_cli::{parse_canvas_payload, resolve_executable, run_canvas_cli_with_timeout};

static INSTALL_LOCK: Mutex<()> = Mutex::new(());
const INSTALLER_NAME: &str = "LenTalk_JiMengCLI_1.5.2_setup.exe";
const INSTALLER_SHA256: &str = "cd2fa3440757d818ee0d4857208230ef8666b6f8d3a25c61d7886c96056ef9c3";

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct JimengCanvasInstallation {
    pub executable: String,
    pub installed: bool,
    pub version: String,
}

pub(crate) fn probe_version(path: &str) -> Result<String, String> {
    let output = run_canvas_cli_with_timeout(
        path,
        &["version".into(), "--format".into(), "json".into()],
        Duration::from_secs(30),
    )?;
    parse_canvas_payload(&output)?
        .get("version")
        .and_then(serde_json::Value::as_str)
        .filter(|value| !value.trim().is_empty())
        .map(str::to_string)
        .ok_or_else(|| "CLI 未返回版本号，请检查配置的程序是否为 dreamina-canvas".to_string())
}

fn verify_installer(bytes: &[u8]) -> Result<(), String> {
    use sha2::{Digest, Sha256};
    let hash = format!("{:x}", Sha256::digest(bytes));
    if hash != INSTALLER_SHA256 {
        return Err("内置即梦画布 CLI 安装包校验失败，请重新安装 LenTalk".into());
    }
    Ok(())
}

#[cfg(target_os = "windows")]
fn install_bundled(installer: &Path, target_dir: &Path) -> Result<(), String> {
    use std::os::windows::process::CommandExt;
    use std::process::{Command, Stdio};
    use std::time::Instant;

    verify_installer(&std::fs::read(installer)
        .map_err(|error| format!("读取内置安装器失败：{error}"))?)?;
    // NSIS 的 /D 必须是最后一个参数，直接传给进程，包含空格/中文也不经过 shell。
    let mut child = Command::new(installer)
        .arg("/S")
        // NSIS 明确要求 /D 后的整段原始路径不加引号（即使包含空格）。
        .raw_arg(format!("/D={}", target_dir.display()))
        .creation_flags(0x08000000)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|error| format!("无法启动内置安装器：{error}"))?;
    let started = Instant::now();
    loop {
        match child.try_wait() {
            Ok(Some(status)) if status.success() => return Ok(()),
            Ok(Some(status)) => return Err(format!("即梦画布 CLI 安装失败（退出码 {:?}）", status.code())),
            Ok(None) if started.elapsed() < Duration::from_secs(120) => {
                std::thread::sleep(Duration::from_millis(100));
            }
            other => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(match other {
                    Err(error) => format!("读取安装状态失败：{error}"),
                    _ => "安装超过两分钟未完成，请检查安全软件是否拦截安装器".into(),
                });
            }
        }
    }
}

#[cfg(not(target_os = "windows"))]
fn install_bundled(_installer: &Path, _target_dir: &Path) -> Result<(), String> {
    Err("当前内置安装包适用于 Windows，请先安装对应系统的 dreamina-canvas CLI".into())
}

fn ensure_cli(app: &AppHandle, requested: &str) -> Result<JimengCanvasInstallation, String> {
    let _lock = INSTALL_LOCK.lock().map_err(|_| "安装锁异常，请重启 LenTalk")?;
    // 换电脑后可能还保存着旧电脑的绝对路径；先探测本机默认命令再安装。
    let found = resolve_executable(requested)
        .or_else(|_| resolve_executable("dreamina-canvas"));
    if let Ok(executable) = found {
        return Ok(JimengCanvasInstallation { version: probe_version(&executable)?, executable, installed: false });
    }
    let target_dir = app.path().app_local_data_dir()
        .map_err(|error| format!("无法定位用户安装目录：{error}"))?
        .join("tools").join("dreamina-canvas");
    let binary = target_dir.join(if cfg!(windows) { "dreamina-canvas.exe" } else { "dreamina-canvas" });
    if binary.is_file() {
        let executable = binary.to_string_lossy().into_owned();
        return Ok(JimengCanvasInstallation { version: probe_version(&executable)?, executable, installed: false });
    }
    let installer = app.path().resource_dir()
        .map_err(|error| format!("无法定位安装资源：{error}"))?
        .join("jimeng-canvas").join(INSTALLER_NAME);
    // 开发模式的 resource_dir 不一定含映射后的目录，源目录仍使用同一份校验包。
    let installer = if cfg!(debug_assertions) && !installer.is_file() {
        Path::new(env!("CARGO_MANIFEST_DIR")).join("resources/jimeng-canvas").join(INSTALLER_NAME)
    } else { installer };
    std::fs::create_dir_all(&target_dir).map_err(|error| format!("创建用户安装目录失败：{error}"))?;
    install_bundled(&installer, &target_dir)?;
    let executable = binary.to_string_lossy().into_owned();
    Ok(JimengCanvasInstallation { version: probe_version(&executable)?, executable, installed: true })
}

#[tauri::command]
pub async fn jimeng_canvas_cli_ensure(app: AppHandle, executable: String) -> Result<JimengCanvasInstallation, String> {
    tokio::task::spawn_blocking(move || ensure_cli(&app, &executable)).await
        .map_err(|error| format!("准备即梦画布 CLI 时中断：{error}"))?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bundled_installer_is_the_exact_user_supplied_package() {
        let bytes = std::fs::read(Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("resources/jimeng-canvas").join(INSTALLER_NAME)).unwrap();
        assert!(bytes.starts_with(b"MZ"));
        verify_installer(&bytes).unwrap();
        assert!(verify_installer(b"incomplete download").is_err());
    }
}
