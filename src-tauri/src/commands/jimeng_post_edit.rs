//! 单素材后编辑：导入、稳定提交身份、批准与只读恢复。
use std::{fs, time::Duration};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::AppHandle;
use uuid::Uuid;
use super::jimeng_cli::{download_canvas_resource, ensure_canvas_project, extract_json_object,
    find_json_string_field, materialize_images, materialize_video_files, parse_canvas_payload,
    resolve_download_dir, resolve_executable, run_canvas_cli_with_timeout, spawn_cli_capture,
    upload_canvas_resource};

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PostEditPlan {
    pub operation: String,
    pub resolution: Option<String>,
    pub fps: Option<u32>,
    pub prompt: Option<String>,
    pub model: Option<String>,
}

fn operation_args(plan: &PostEditPlan) -> Result<Vec<String>, String> {
    let words: &[&str] = match plan.operation.as_str() {
        "upscale-image" => &["node", "upscale", "image"],
        "upscale-video" => &["node", "upscale", "video"],
        "cutout-image" => &["node", "cutout", "image"],
        "interpolate-video" => &["node", "interpolate", "video"],
        "video-edit" => &["node", "video-edit"],
        "depth-capture-video" => &["node", "depth-capture", "video"],
        _ => return Err("不支持的即梦后编辑操作".into()),
    };
    let mut args: Vec<String> = words.iter().map(|s| s.to_string()).collect();
    if matches!(plan.operation.as_str(), "upscale-image" | "upscale-video" | "depth-capture-video") {
        let resolution = plan.resolution.as_deref().unwrap_or("");
        let valid = match plan.operation.as_str() {
            "upscale-image" => ["2K", "4K", "8K"].contains(&resolution),
            "upscale-video" => ["1080P", "2K", "4K", "6K", "8K"].contains(&resolution),
            _ => ["480p", "720p"].contains(&resolution),
        };
        if !valid { return Err("该操作的目标分辨率无效".into()); }
        args.push(format!("--resolution={resolution}"));
    }
    if plan.operation == "upscale-image" { args.push("--mode=pro".into()); }
    if plan.operation.starts_with("upscale-") {
        if let Some(model) = plan.model.as_deref().filter(|s| !s.trim().is_empty()) {
            args.push(format!("--model={model}"));
        }
    }
    if plan.operation == "interpolate-video" {
        let fps = plan.fps.filter(|v| [30, 60].contains(v)).ok_or("补帧目标仅支持 30 或 60 FPS")?;
        args.push(format!("--fps={fps}"));
    }
    if plan.operation == "video-edit" {
        let prompt = plan.prompt.as_deref().map(str::trim).filter(|s| !s.is_empty()).ok_or("请输入视频编辑提示词")?;
        args.push(format!("--prompt={prompt}"));
    }
    Ok(args)
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PostEditHandle {
    pub executable: String,
    pub project_id: String,
    pub source_node_id: String,
    pub submit_id: String,
    pub plan: PostEditPlan,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PreparePostEdit {
    executable: String,
    project_id: Option<String>,
    source: String,
    plan: PostEditPlan,
}

#[tauri::command]
pub async fn jimeng_post_edit_prepare(app: AppHandle, request: PreparePostEdit) -> Result<PostEditHandle, String> {
    tokio::task::spawn_blocking(move || {
        operation_args(&request.plan)?;
        let executable = resolve_executable(&request.executable)?;
        run_canvas_cli_with_timeout(&executable, &["canvas".into(), "--help".into()], Duration::from_secs(30))?;
        let project_id = match request.project_id { Some(id) => id, None => ensure_canvas_project(&executable)? };
        let temp = std::env::temp_dir().join(format!("lentalk-post-edit-{}", Uuid::new_v4()));
        fs::create_dir_all(&temp).map_err(|e| e.to_string())?;
        let result = (|| {
            let image = request.plan.operation.ends_with("image");
            let paths = if image { materialize_images(&[request.source], &temp, "source")? }
                else { materialize_video_files(&[request.source], &temp)? };
            let path = paths.first().ok_or("缺少源素材")?;
            if request.plan.operation == "depth-capture-video" {
                if let Some(ffmpeg) = super::video_cfr::resolve_ffmpeg_path(&app) {
                    if super::video_edit::probe_media(&ffmpeg, &path.to_string_lossy()).duration_sec.is_some_and(|s| s > 30.0) {
                        return Err("深度动捕源视频最长 30 秒，请先剪辑所需片段".into());
                    }
                }
            }
            let kind = if image { "image" } else { "video" };
            let resource = upload_canvas_resource(&executable, &project_id, path, kind, "后编辑源素材")?;
            let args = vec!["node".into(), "create".into(), kind.into(), format!("--project-id={project_id}"),
                "--title=LenTalk 后编辑源素材".into(), format!("--resource-id={}", resource.trim_start_matches("res:")),
                "--import-kind=local_upload".into(), "--format=json".into(), "--non-interactive".into()];
            let data = parse_canvas_payload(&run_canvas_cli_with_timeout(&executable, &args, Duration::from_secs(120))?)?;
            let source_node_id = find_json_string_field(&data, "nodeId").ok_or("导入未返回节点 ID")?;
            Ok(PostEditHandle { executable, project_id, source_node_id, submit_id: Uuid::new_v4().to_string(), plan: request.plan })
        })();
        let _ = fs::remove_dir_all(&temp);
        result
    }).await.map_err(|e| e.to_string())?
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PostEditResult {
    state: String,
    minimum_credits: Option<i64>,
    resource_id: Option<String>,
    path: Option<String>,
    message: Option<String>,
}

fn decode_result(value: &Value) -> Result<PostEditResult, String> {
    let minimum = value.pointer("/creditConfirmation/minimumCreditCeiling").and_then(Value::as_i64)
        .or_else(|| value.pointer("/data/awaitingConfirmation/totalMaxCredits").and_then(Value::as_i64));
    if value.get("ok").and_then(Value::as_bool) == Some(false) {
        if minimum.is_some() && value.pointer("/error/code").is_some_and(|c| c.as_i64() == Some(40018) || c.as_str() == Some("40018")) {
            return Ok(PostEditResult { state: "approval".into(), minimum_credits: minimum, resource_id: None, path: None, message: None });
        }
        if !is_uncertain_error(&value["error"]) {
            return Err(super::jimeng_cli::describe_canvas_failure(value));
        }
    }
    // Wait exhaustion is an observation failure, not a terminal generation failure.
    // Retain partial terminal facts when present; never infer success from acceptance.
    let data = value.get("data").or_else(|| value.get("partialData"));
    if data.is_none() && is_uncertain_error(&value["error"]) {
        return Ok(PostEditResult { state: "pending".into(), minimum_credits: None, resource_id: None, path: None, message: Some("unknown".into()) });
    }
    let data = data.ok_or("CLI 未返回任务状态")?;
    let item = data.pointer("/items/0").unwrap_or(data);
    if let Some(error) = item.get("error").or_else(|| data.get("submissionError")) {
        if error.get("code").is_some_and(|c| c.as_i64() != Some(40018) && c.as_str() != Some("40018")) && !is_uncertain_error(error) {
            return Err(find_json_string_field(error, "message").unwrap_or_else(|| error.to_string()));
        }
    }
    let state = item.get("generationState").or_else(|| item.get("state")).and_then(Value::as_str).unwrap_or("unknown").to_ascii_lowercase();
    let resources = item.get("resources").and_then(Value::as_array);
    if let Some(failed) = resources.and_then(|r| r.iter().find(|r| matches!(r.get("state").and_then(Value::as_str), Some("failed" | "fail")))) {
        return Err(failed.get("message").and_then(Value::as_str).unwrap_or("后编辑产物生成失败").into());
    }
    if matches!(state.as_str(), "failed" | "fail" | "rejected") {
        return Err(find_json_string_field(item, "message").unwrap_or("即梦后编辑失败".into()));
    }
    let resource_id = resources.and_then(|r| r.iter().find(|r| matches!(r.get("state").and_then(Value::as_str), Some("succeeded" | "success"))))
        .and_then(|r| r.get("resourceId")).and_then(Value::as_str).map(str::to_string);
    let may_approve = minimum.is_some() && state == "awaiting_confirmation"
        && data.pointer("/submission/resubmittable").and_then(Value::as_bool) == Some(true);
    Ok(PostEditResult { state: if resource_id.is_some() { "succeeded" } else if may_approve { "approval" } else { "pending" }.into(),
        minimum_credits: minimum, resource_id, path: None, message: Some(state) })
}

fn is_uncertain_error(error: &Value) -> bool {
    matches!(error.get("code").and_then(|v| v.as_i64().or_else(|| v.as_str()?.parse().ok())), Some(40012 | 20089))
}

#[tauri::command]
pub async fn jimeng_post_edit_execute(handle: PostEditHandle, credit_ceiling: Option<i64>) -> Result<PostEditResult, String> {
    tokio::task::spawn_blocking(move || {
        let mut args = operation_args(&handle.plan)?;
        args.extend([format!("--project-id={}", handle.project_id), format!("--node-id={}", handle.source_node_id),
            format!("--submit-id={}", handle.submit_id), "--non-interactive".into(), "--format=json".into()]);
        if let Some(ceiling) = credit_ceiling.filter(|n| *n >= 0) { args.push(format!("--credit-ceiling={ceiling}")); }
        let (_, output) = spawn_cli_capture(&handle.executable, &args, Duration::from_secs(120), &[])?;
        let value: Value = serde_json::from_str(extract_json_object(&output).ok_or("CLI 未返回有效 JSON；保留原任务编号后查询")?).map_err(|e| e.to_string())?;
        decode_result(&value)
    }).await.map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn jimeng_post_edit_status(app: AppHandle, handle: PostEditHandle) -> Result<PostEditResult, String> {
    tokio::task::spawn_blocking(move || {
        let args = vec!["operation".into(), "status".into(), handle.submit_id.clone(), format!("--project-id={}", handle.project_id), "--format=json".into()];
        let (_, output) = spawn_cli_capture(&handle.executable, &args, Duration::from_secs(45), &[])?;
        let value: Value = serde_json::from_str(extract_json_object(&output).ok_or("CLI 未返回任务 JSON")?).map_err(|e| e.to_string())?;
        let mut result = decode_result(&value)?;
        if let Some(resource) = &result.resource_id {
            let image = handle.plan.operation.ends_with("image");
            let format = find_json_string_field(&value, "format").unwrap_or_default().to_ascii_lowercase();
            let extension = if image { match format.as_str() { "jpeg" | "jpg" => "jpg", "webp" => "webp", _ => "png" } } else { "mp4" };
            let directory = resolve_download_dir(&app, &handle.submit_id)?;
            let target = directory.join(format!("result.{extension}"));
            if !fs::metadata(&target).is_ok_and(|m| m.len() > 0) {
                let partial = directory.join(format!("download.{extension}"));
                if let Err(error) = download_canvas_resource(&handle.executable, &handle.project_id, resource, &partial) {
                    let _ = fs::remove_file(&partial);
                    return Err(error);
                }
                if !fs::metadata(&partial).is_ok_and(|m| m.len() > 0) { return Err("产物下载为空；请继续查询原任务".into()); }
                let _ = fs::remove_file(&target);
                fs::rename(&partial, &target).map_err(|e| format!("保存产物失败: {e}"))?;
            }
            result.path = Some(target.to_string_lossy().to_string());
        }
        Ok(result)
    }).await.map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    fn plan(op: &str) -> PostEditPlan { PostEditPlan { operation: op.into(), resolution: None, fps: None, prompt: None, model: None } }
    #[test]
    fn validates_all_operations_and_never_uses_legacy_cli_flags() {
        for op in ["upscale-image", "upscale-video", "cutout-image", "interpolate-video", "video-edit", "depth-capture-video"] {
            let mut p = plan(op); p.resolution = Some(if op == "depth-capture-video" { "480p" } else { "4K" }.into()); p.fps = Some(60); p.prompt = Some("夕阳".into());
            let args = operation_args(&p).unwrap(); assert_eq!(args[0], "node"); assert!(!args.contains(&"--run".into())); assert!(!args.contains(&"--yes".into()));
        }
        assert!(operation_args(&plan("video-edit")).is_err());
        assert!(operation_args(&plan("interpolate-video")).is_err());
        assert!(operation_args(&plan("unknown")).is_err());
        assert!(operation_args(&plan("upscale-video")).is_err()); // resolution is required
    }
    #[test]
    fn accepted_and_empty_resources_are_not_success() {
        for data in [json!({"items":[{"state":"accepted","resourceIds":["new"]}]}), json!({"state":"succeeded","resources":[]})] {
            assert_eq!(decode_result(&json!({"ok":true,"data":data})).unwrap().state, "pending");
        }
    }
    #[test]
    fn checks_resource_terminal_state_and_approval() {
        assert_eq!(decode_result(&json!({"ok":true,"data":{"state":"succeeded","resources":[{"resourceId":"new","state":"succeeded"}]}})).unwrap().resource_id.as_deref(), Some("new"));
        assert!(decode_result(&json!({"ok":true,"data":{"state":"succeeded","resources":[{"resourceId":"new","state":"failed"}]}})).is_err());
        assert_eq!(decode_result(&json!({"ok":false,"error":{"code":40018},"creditConfirmation":{"minimumCreditCeiling":12}})).unwrap().minimum_credits, Some(12));
    }
    #[test]
    fn only_explicit_resubmittable_confirmation_allows_approval_after_restart() {
        for state in ["accepted", "running", "absent", "unknown"] {
            assert_eq!(decode_result(&json!({"ok":true,"data":{"state":state,"awaitingConfirmation":{"totalMaxCredits":12},"submission":{"resubmittable":true}}})).unwrap().state, "pending");
        }
        for allowed in [true, false] {
            let result = decode_result(&json!({"ok":true,"data":{"state":"awaiting_confirmation","awaitingConfirmation":{"totalMaxCredits":12},"submission":{"resubmittable":allowed}}})).unwrap();
            assert_eq!(result.state, if allowed { "approval" } else { "pending" });
        }
    }
    #[test]
    fn wait_exhaustion_preserves_partial_terminal_facts() {
        let timeout = json!({"ok":false,"error":{"code":40012,"message":"No final result was observed within this wait period."}});
        assert_eq!(decode_result(&timeout).unwrap().state, "pending");
        for state in ["accepted", "running", "unknown"] {
            let mut value = timeout.clone();
            value["partialData"] = json!({"items":[{"state":state,"submitId":"same-id"}]});
            assert_eq!(decode_result(&value).unwrap().state, "pending");
        }
        let mut value = timeout;
        value["partialData"] = json!({"resources":[{"resourceId":"result", "state":"succeeded"}]});
        assert_eq!(decode_result(&value).unwrap().resource_id.as_deref(), Some("result"));
        value["partialData"]["resources"][0]["state"] = json!("failed");
        assert!(decode_result(&value).is_err());
    }
    #[test]
    fn auth_and_permission_errors_remain_errors() {
        for code in [40003, 40016, 20001] {
            assert!(decode_result(&json!({"ok":false,"error":{"code":code,"message":"Denied"}})).is_err());
        }
    }
    #[test]
    fn video_upscale_uses_existing_operation_without_blocking_wait_or_blanket_approval() {
        let mut p = plan("upscale-video");
        p.resolution = Some("4K".into());
        p.model = Some("video_upscale_mediakit_professional".into());
        let args = operation_args(&p).unwrap();
        assert_eq!(&args[..3], &["node", "upscale", "video"]);
        assert!(args.contains(&"--resolution=4K".into()));
        assert!(args.contains(&"--model=video_upscale_mediakit_professional".into()));
        assert!(!args.iter().any(|a| a == "--wait" || a == "--yes"));
    }
}
