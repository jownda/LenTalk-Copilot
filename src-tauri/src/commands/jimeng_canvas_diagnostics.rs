//! Presentation of CLI v2 failures. Diagnostics describe facts; they never authorize retries.
use serde_json::Value;

fn safe_text(text: &str) -> String {
    let mut hide_next = false;
    text.split_whitespace()
        .map(|word| {
            let lower = word.to_ascii_lowercase();
            let hidden = hide_next;
            hide_next = lower == "bearer" || lower == "--credit-token" || lower == "--token";
            if hidden || lower.contains("https://") || lower.contains("http://")
                || lower.contains("data:") || lower.contains("token=")
            {
                "[已省略访问材料]".to_string()
            } else {
                word.chars().take(2048).collect()
            }
        })
        .collect::<Vec<_>>()
        .join(" ")
        .chars()
        .take(4096)
        .collect()
}

/// Numeric codes are the published v2 contract. Keep legacy string-code handling separate.
pub(super) fn describe_v2_failure(value: &Value) -> Option<String> {
    let code = value.pointer("/error/code")?.as_i64()?;
    let message = value.pointer("/error/message").and_then(Value::as_str)
        .unwrap_or("即梦画布 CLI 返回失败");
    let mut lines = vec![if message == "The request parameters are invalid." {
        format!("即梦画布拒绝了请求参数（CLI 错误码 {code}）。{message}")
    } else {
        format!("{}（CLI 错误码 {code}）", safe_text(message))
    }];
    let diagnostics = value.pointer("/error/diagnostics").and_then(Value::as_array);
    let mut has_detail = false;
    for diagnostic in diagnostics.into_iter().flatten().take(8) {
        if let Some(detail) = diagnostic.get("detail").and_then(Value::as_str)
            .filter(|text| !text.trim().is_empty())
        {
            has_detail = true;
            lines.push(format!("诊断明细：{}", safe_text(detail)));
        }
        if let Some(field) = diagnostic.get("fieldPath").and_then(Value::as_str) {
            lines.push(format!("字段：{}", safe_text(field)));
        }
        if let Some(suggestion) = diagnostic.get("suggestion").and_then(Value::as_str) {
            lines.push(format!("CLI 建议：{}", safe_text(suggestion)));
        }
    }
    if !has_detail && message == "The request parameters are invalid." {
        lines.push("CLI 未提供具体失败字段，现有信息无法判断是哪项参数。请保留完整错误报告和请求 ID 供核查。".into());
    }
    if let Some(id) = ["/meta/requestId", "/error/requestId", "/error/traceId"]
        .iter().find_map(|path| value.pointer(path).and_then(Value::as_str)
            .filter(|id| !id.trim().is_empty()))
    {
        lines.push(format!("请求 ID（向即梦核查时提供）：{}", safe_text(id)));
    }
    // 1.6.0 起每条命令（成功或失败）都带排查编号 `meta.invocationId`，
    // 反馈问题时它和版本号、脱敏命令、报错信息并列必填，比 requestId 更通用。
    if let Some(id) = ["/meta/invocationId", "/error/invocationId"]
        .iter().find_map(|path| value.pointer(path).and_then(Value::as_str)
            .filter(|id| !id.trim().is_empty()))
    {
        lines.push(format!("排查编号（向即梦反馈时提供）：{}", safe_text(id)));
    }
    Some(lines.join("\n"))
}

/// Identify the CLI phase without recording arguments (which can contain credentials/media).
pub(super) fn stage_error(args: &[String], error: String) -> String {
    let stage = match (args.first().map(String::as_str), args.get(1).map(String::as_str)) {
        (Some("resource"), Some("upload")) => "上传参考素材",
        (Some("node"), Some("create")) => "保存生成节点",
        (Some("node"), Some("quote")) => "获取积分报价",
        (Some("node"), Some("confirm")) => "确认积分上限",
        (Some("node"), Some("run")) => "提交生成任务",
        (Some("node"), Some("show")) => "查询生成节点",
        (Some("resource"), Some("download")) => "下载生成结果",
        _ => return error,
    };
    format!("{error}\n失败阶段：{stage}")
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn numeric_failure_preserves_diagnostics_and_correlation() {
        let value = json!({"schemaVersion":"2","ok":false,
            "error":{"code":20001,"message":"The request parameters are invalid.",
                "diagnostics":[{"detail":"Image width is below 300 pixels.",
                    "fieldPath":"materials[0].width","suggestion":"Use a larger image."},
                    {"detail":"Second diagnostic without suggestion."}]},
            "meta":{"requestId":"remote-pc-request-123","invocationId":"b3001140-06d1-45da-b616-399753caee00"}});
        let text = describe_v2_failure(&value).unwrap();
        for expected in ["20001", "below 300", "materials[0].width", "Use a larger", "Second diagnostic", "remote-pc-request-123"] {
            assert!(text.contains(expected), "{text}");
        }
        assert!(text.contains("排查编号（向即梦反馈时提供）：b3001140-06d1-45da-b616-399753caee00"), "{text}");
    }

    #[test]
    fn v2_failure_without_invocation_id_does_not_add_empty_line() {
        let value = json!({"schemaVersion":"2","ok":false,
            "error":{"code":2,"message":"The request parameters are invalid."},
            "meta":{}});
        let text = describe_v2_failure(&value).unwrap();
        assert!(!text.contains("排查编号"), "{text}");
    }

    #[test]
    fn bare_failure_does_not_invent_a_cause() {
        let text = describe_v2_failure(&json!({"error":{"code":12345,
            "message":"The request parameters are invalid."}})).unwrap();
        assert!(text.contains("未提供具体失败字段"));
        assert!(!text.contains("积分不足"));
        assert!(!text.contains("换一"));
        assert!(describe_v2_failure(&json!({"error":{"code":"service.2"}})).is_none());
    }

    #[test]
    fn excludes_access_materials_and_command_arguments() {
        let text = describe_v2_failure(&json!({"error":{"code":999,
            "diagnostics":[{"detail":"Upload https://example.com/a?token=SECRET failed; Bearer SECRET2"}]}})).unwrap();
        assert!(!text.contains("SECRET"));
        assert!(stage_error(&["node".into(), "run".into(), "--credit-token=SECRET".into()], text)
            .ends_with("失败阶段：提交生成任务"));
    }
}
