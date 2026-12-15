//! 即梦画布 CLI 安装后的认证流程，与生成调用共用执行环境与进程锁。
use std::time::Duration;
use serde::Serialize;
use super::jimeng_cli::{
    canvas_cli_args, canvas_account_label, describe_canvas_failure, extract_json_object,
    parse_canvas_payload, resolve_executable, run_canvas_cli_with_timeout, spawn_cli_capture,
    JimengCliLoginCheckResult,
};

fn run_cli(executable: &str, args: &[String]) -> Result<String, String> {
    run_canvas_cli_with_timeout(executable, args, Duration::from_secs(30))
}

fn auth_args(args: &[&str]) -> Vec<String> {
    let mut values = canvas_cli_args(args);
    values.extend(["--profile=default".into(), "--region=cn".into()]);
    values
}

fn parse_auth_status(output: &str) -> Result<bool, String> {
    let data = parse_canvas_payload(output)?;
    data.get("loggedIn").and_then(serde_json::Value::as_bool)
        .ok_or_else(|| "CLI 未返回明确的登录状态，请检查认证配置".into())
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct JimengCanvasCliStatus {
    /// 可执行文件能否跑起来(`dreamina-canvas version` 成功)。
    pub found: bool,
    pub version: Option<String>,
    pub logged_in: bool,
    /// 当前登录账号(`auth account`); 未登录或取不到时为 None。
    pub account: Option<String>,
    pub message: String,
}

/// 检测即梦画布 CLI: 版本 + 登录态 + 当前账号。
#[tauri::command]
pub async fn jimeng_canvas_cli_status(executable: String) -> Result<JimengCanvasCliStatus, String> {
    let executable = executable.trim().to_string();
    if executable.is_empty() {
        return Err("请先填写即梦画布 CLI 的可执行命令".to_string());
    }
    tokio::task::spawn_blocking(move || -> Result<JimengCanvasCliStatus, String> {
        let version_output =
            match run_cli(&executable, &canvas_cli_args(&["version", "--format", "json"])) {
                Ok(output) => output,
                // 跑不起来 = 没装 / 路径不对。这不是异常, 是要展示给用户的状态。
                Err(error) => {
                    return Ok(JimengCanvasCliStatus {
                        found: false,
                        version: None,
                        logged_in: false,
                        account: None,
                        message: error,
                    })
                }
            };
        let version = parse_canvas_payload(&version_output)
            .ok()
            .and_then(|data| {
                data.get("version")
                    .and_then(serde_json::Value::as_str)
                    .map(str::to_string)
            });

        let auth_output = run_cli(&executable, &auth_args(&["auth", "status", "--format", "json"]))?;
        let logged_in = parse_auth_status(&auth_output)?;

        let account = if logged_in {
            run_cli(
                &executable,
                &auth_args(&["auth", "account", "--format", "json"]),
            )
            .ok()
            .and_then(|output| parse_canvas_payload(&output).ok())
            .and_then(|data| canvas_account_label(&data))
        } else {
            None
        };

        Ok(JimengCanvasCliStatus {
            found: true,
            version,
            logged_in,
            account,
            message: if logged_in {
                "已登录".to_string()
            } else {
                "未登录".to_string()
            },
        })
    })
    .await
    .map_err(|error| format!("即梦画布 CLI 检测中断: {error}"))?
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct JimengCanvasCliLoginStart {
    pub need_auth: bool,
    pub verification_uri: Option<String>,
    pub user_code: Option<String>,
    pub device_code: Option<String>,
    pub expires_at: Option<String>,
    pub message: String,
}

/// 申请即梦画布 CLI 的授权材料(OAuth Device Flow)。
/// `force=true` 会带 `--force`: 清掉当前 profile 的登录态再重新授权(切换账号)。
#[tauri::command]
pub async fn jimeng_canvas_cli_login_start(
    executable: String,
    force: Option<bool>,
) -> Result<JimengCanvasCliLoginStart, String> {
    let executable = executable.trim().to_string();
    if executable.is_empty() {
        return Err("请先填写即梦画布 CLI 的可执行命令".to_string());
    }
    let force = force.unwrap_or(false);
    let output = tokio::task::spawn_blocking(move || {
        let executable = resolve_executable(&executable)?;
        let mut args = auth_args(&["auth", "login", "--non-interactive", "--no-browser", "--format", "json"]);
        if force {
            args.push("--force".to_string());
        }
        run_cli(&executable, &args)
    })
    .await
    .map_err(|error| format!("即梦画布 CLI 登录任务中断: {error}"))??;

    parse_login_start(&output)
}

fn parse_login_start(output: &str) -> Result<JimengCanvasCliLoginStart, String> {
    let data = parse_canvas_payload(output)?;
    // 已经登录时不会返回 challenge —— 说明这次点的是「登录」而不是「切换账号」。
    let Some(challenge) = data.get("challenge") else {
        if !matches!(data.get("status").and_then(serde_json::Value::as_str), Some("reused" | "logged_in")) {
            return Err("CLI 未返回有效授权材料，也未确认已登录，请检查 CLI 版本和认证配置".into());
        }
        return Ok(JimengCanvasCliLoginStart {
            need_auth: false,
            verification_uri: None,
            user_code: None,
            device_code: None,
            expires_at: None,
            message: "当前已登录即梦画布账号".to_string(),
        });
    };
    let field = |key: &str| {
        challenge
            .get(key)
            .and_then(serde_json::Value::as_str)
            .map(str::to_string)
    };
    let device_code = field("deviceCode").filter(|value| !value.trim().is_empty())
        .ok_or_else(|| "CLI 未返回设备授权码，请重新发起登录".to_string())?;
    Ok(JimengCanvasCliLoginStart {
        need_auth: true,
        // 优先用 Complete 版: 授权码已拼进链接, 少一步手输。
        verification_uri: field("verificationUriComplete").or_else(|| field("verificationUri")),
        user_code: field("userCode"),
        device_code: Some(device_code),
        expires_at: field("expiresAt"),
        message: "请在浏览器中完成授权".to_string(),
    })
}

/// CLI 在同一进程中持续完成授权交换，不能用极短等待反复重启。
#[tauri::command]
pub async fn jimeng_canvas_cli_login_check(
    executable: String,
    device_code: String,
    timeout_seconds: Option<u64>,
) -> Result<JimengCliLoginCheckResult, String> {
    let executable = resolve_executable(&executable)?;
    if device_code.trim().is_empty() {
        return Err("缺少设备授权码，请重新发起登录".into());
    }
    let timeout = timeout_seconds.unwrap_or(300).clamp(1, 300);
    let (_exit_ok, output) = tokio::task::spawn_blocking(move || {
        let mut args = auth_args(&["auth", "wait", "--format", "json", "--non-interactive"]);
        args.push(format!("--device-code={}", device_code.trim()));
        args.push(format!("--timeout={timeout}s"));
        spawn_cli_capture(&executable, &args, Duration::from_secs(timeout + 15), &[])
    }).await.map_err(|error| format!("即梦画布 CLI 登录检查中断: {error}"))??;
    parse_wait_result(&output)
}

fn parse_wait_result(output: &str) -> Result<JimengCliLoginCheckResult, String> {
    // 不在错误中回显原输出，避免诊断意外包含设备码或凭据。
    let raw = extract_json_object(output).ok_or("即梦画布 CLI 未返回有效认证 JSON")?;
    let value: serde_json::Value = serde_json::from_str(raw)
        .map_err(|_| "即梦画布 CLI 返回的认证 JSON 无法解析")?;
    if value.get("ok").and_then(serde_json::Value::as_bool) == Some(true) {
        let logged_in = value.pointer("/data/status").and_then(serde_json::Value::as_str) == Some("logged_in")
            || value.pointer("/data/loggedIn").and_then(serde_json::Value::as_bool) == Some(true);
        return if logged_in {
            Ok(JimengCliLoginCheckResult { success: true, message: "登录成功".into() })
        } else {
            Err("授权等待已返回，但 CLI 未确认登录完成，请重新检测登录状态".into())
        };
    }
    let code = value.pointer("/error/code").map(|item| match item {
        serde_json::Value::String(text) => text.clone(),
        other => other.to_string(),
    }).unwrap_or_default();
    if matches!(code.as_str(), "cli.login_wait_timeout" | "40011") {
        return Ok(JimengCliLoginCheckResult { success: false, message: "等待授权完成…".into() });
    }
    Err(auth_failure(&value, &code))
}

fn auth_failure(value: &serde_json::Value, code: &str) -> String {
    let reason = value.pointer("/error/reason").and_then(serde_json::Value::as_str).unwrap_or("");
    let hint = match reason {
        "credential_store_permission_denied" => "网页授权已完成也需要 CLI 保存凭据；当前用户无权写入凭据存储。请用同一 Windows 用户运行 LenTalk，并检查安全软件和凭据存储权限，重复扫码无法解决。",
        "credential_store_unavailable" | "credential_store_corrupt" => "本机凭据存储不可用或损坏。请保留现有凭据，检查 Windows 凭据管理器与当前用户环境；不要反复扫码或清空记录。",
        "dns_resolution_failed" => "CLI 无法解析认证服务域名，请检查这台电脑的 DNS、代理与网络。网页可打开不代表 CLI 请求成功。",
        "network_permission_denied" => "CLI 的认证网络请求被拦截，请检查防火墙与安全软件对 dreamina-canvas.exe 的规则。",
        "network_timeout" => "CLI 交换授权凭据时网络超时。请检查代理或换网络后重试，不要连续申请新授权码。",
        "auth_dependency_failed" => "CLI 的认证依赖调用失败，请保留错误码并核对本机用户和网络环境。",
        _ if code == "40014" || code.contains("expired") => "本次授权码已过期，请重新发起一次登录并完成同一页面的授权。",
        _ => return describe_canvas_failure(value),
    };
    format!("{hint}（code: {code}，reason: {reason}）")
}

/// 退出即梦画布 CLI 的登录态(`auth logout`)。
#[tauri::command]
pub async fn jimeng_canvas_cli_logout(
    executable: String,
) -> Result<JimengCliLoginCheckResult, String> {
    let executable = executable.trim().to_string();
    if executable.is_empty() {
        return Err("请先填写即梦画布 CLI 的可执行命令".to_string());
    }
    let output =
        tokio::task::spawn_blocking(move || run_cli(&executable, &auth_args(&["auth", "logout", "--format", "json"])))
            .await
            .map_err(|error| format!("即梦画布 CLI 退出登录中断: {error}"))??;
    Ok(JimengCliLoginCheckResult {
        success: true,
        message: output.trim().to_string(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn wait_requires_explicit_logged_in_result() {
        assert!(parse_wait_result(r#"{"ok":true,"data":{"status":"logged_in"}}"#).unwrap().success);
        assert!(parse_wait_result(r#"{"ok":true,"data":{"loggedIn":true}}"#).unwrap().success);
        assert!(parse_wait_result(r#"{"ok":true,"data":{"status":"authorization_required"}}"#).is_err());
    }

    #[test]
    fn wait_supports_numeric_and_legacy_timeout_codes() {
        for code in [json!(40011), json!("40011"), json!("cli.login_wait_timeout")] {
            let output = json!({"ok":false,"error":{"code":code}}).to_string();
            assert!(!parse_wait_result(&output).unwrap().success);
        }
    }

    #[test]
    fn terminal_errors_keep_the_actual_reason() {
        for reason in ["credential_store_permission_denied", "credential_store_unavailable", "credential_store_corrupt", "dns_resolution_failed", "network_permission_denied", "network_timeout"] {
            let output = json!({"ok":false,"error":{"code":40001,"reason":reason}}).to_string();
            assert!(parse_wait_result(&output).unwrap_err().contains(reason));
        }
        assert!(parse_wait_result(r#"{"ok":false,"error":{"code":40014}}"#).unwrap_err().contains("过期"));
    }

    #[test]
    fn login_does_not_treat_missing_challenge_as_success() {
        assert!(!parse_login_start(r#"{"ok":true,"data":{"status":"reused"}}"#).unwrap().need_auth);
        assert!(parse_login_start(r#"{"ok":true,"data":{"status":"authorization_required"}}"#).is_err());
        assert!(parse_login_start(r#"{"ok":true,"data":{"challenge":{"verificationUri":"https://example.invalid"}}}"#).is_err());
    }

    #[test]
    fn login_uses_complete_link_and_original_device_code() {
        let output = json!({"ok":true,"data":{"status":"authorization_required","challenge":{
            "verificationUriComplete":"https://example.invalid/complete", "verificationUri":"https://example.invalid/base",
            "deviceCode":"device", "userCode":"user", "expiresAt":"later"
        }}}).to_string();
        let start = parse_login_start(&output).unwrap();
        assert!(start.need_auth);
        assert_eq!(start.device_code.as_deref(), Some("device"));
        assert_eq!(start.verification_uri.as_deref(), Some("https://example.invalid/complete"));
    }

    #[test]
    fn auth_status_does_not_hide_storage_errors_as_logged_out() {
        assert!(!parse_auth_status(r#"{"ok":true,"data":{"loggedIn":false}}"#).unwrap());
        assert!(parse_auth_status(r#"{"ok":false,"error":{"code":"cli.auth_failed","reason":"credential_store_unavailable","message":"cannot read"}}"#).unwrap_err().contains("credential_store_unavailable"));
    }

    #[test]
    fn all_auth_commands_keep_the_same_profile_and_region() {
        for command in ["login", "wait", "status", "account", "logout"] {
            let args = auth_args(&["auth", command]);
            assert!(args.contains(&"--profile=default".into()));
            assert!(args.contains(&"--region=cn".into()));
        }
    }
}

