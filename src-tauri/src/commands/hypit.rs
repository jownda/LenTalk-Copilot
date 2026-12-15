//! Internal-use Hypit adapter. No shell, no implicit retries of Build.
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{path::{Path, PathBuf}, process::Stdio, time::Duration};
use tauri::Manager;
use tokio::process::Command;
static BUILD_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

pub(super) fn runtime(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let mut roots = vec![app.path().resource_dir().map_err(|e| e.to_string())?.join("hypit-runtime")];
    if cfg!(debug_assertions) {
        roots.push(PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../.build-tmp/hypit-runtime"));
    }
    roots.into_iter().find(|p| p.join("node_modules/@hypit/hypit/bin/hypit.mjs").is_file())
        .ok_or_else(|| "Hypit runtime is unavailable. Install the LenTalk Hypit internal build.".into())
}

pub(super) fn command(app: &tauri::AppHandle, project: &Path) -> Result<Command, String> {
    let root = runtime(app)?;
    let node = root.join(if cfg!(windows) { "node.exe" } else { "node" });
    let mut cmd = Command::new(if node.is_file() { node } else { PathBuf::from("node") });
    cmd.arg(root.join("node_modules/@hypit/hypit/bin/hypit.mjs"))
        .current_dir(project).env_remove("INIT_CWD")
        .env("NO_COLOR", "1").stdin(Stdio::null()).kill_on_drop(true);
    #[cfg(windows)]
    cmd.creation_flags(0x08000000);
    Ok(cmd)
}

pub(super) fn project_root(path: &str) -> Result<PathBuf, String> {
    let root = std::fs::canonicalize(path).map_err(|e| e.to_string())?;
    if !root.is_dir() { return Err("Project directory does not exist".into()); }
    Ok(root)
}

pub(super) fn project_file(root: &Path, name: &str) -> Result<PathBuf, String> {
    let path = std::fs::canonicalize(root.join(name)).map_err(|e| e.to_string())?;
    if !path.starts_with(root) { return Err("Project file escapes project directory".into()); }
    Ok(path)
}

fn parse_output(bytes: &[u8]) -> Result<Value, String> {
    serde_json::from_slice(bytes).map_err(|_| format!("Hypit returned invalid JSON: {}", String::from_utf8_lossy(bytes).chars().take(2000).collect::<String>()))
}

pub(super) async fn run(mut cmd: Command, seconds: u64) -> Result<Value, String> {
    // output drains both pipes concurrently. A timeout never authorizes another build.
    let output = tokio::time::timeout(Duration::from_secs(seconds), cmd.output()).await
        .map_err(|_| "Hypit timed out. Check task history before submitting anything again.".to_string())?
        .map_err(|e| e.to_string())?;
    let value = parse_output(&output.stdout);
    if !output.status.success() || value.as_ref().is_ok_and(|v| v["ok"] == false) {
        return Err(value.ok().and_then(|v| v.pointer("/error/message").and_then(Value::as_str).map(str::to_owned))
            .unwrap_or_else(|| String::from_utf8_lossy(&output.stderr).chars().take(4000).collect()));
    }
    value
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HypitRequest {
    pub project: String,
    pub action: String,
    pub build_id: Option<String>,
    pub request_id: Option<String>,
    pub output: Option<String>,
    pub include_video_provider: Option<bool>,
}

fn safe_id(value: &str) -> Result<&str, String> {
    if value.is_empty() || value.starts_with('-') || value.len() > 160 || !value.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_') {
        return Err("Invalid task identifier".into());
    }
    Ok(value)
}

fn claim_receipt(path: &Path) -> Result<Option<Value>, String> {
    use std::io::Write;
    match std::fs::OpenOptions::new().write(true).create_new(true).open(path) {
        Ok(mut file) => {
            file.write_all(b"{\"pending\":true}").map_err(|e| e.to_string())?;
            file.sync_all().map_err(|e| e.to_string())?;
            Ok(None)
        }
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
            let value: Value = serde_json::from_slice(&std::fs::read(path).map_err(|e| e.to_string())?).map_err(|e| e.to_string())?;
            if value.get("pending").is_some() {
                Err("Submission already attempted; outcome is uncertain. Refresh task history and select the task. Do not resubmit.".into())
            } else { Ok(Some(value)) }
        }
        Err(e) => Err(e.to_string()),
    }
}

#[tauri::command]
pub async fn hypit_execute(app: tauri::AppHandle, request: HypitRequest) -> Result<Value, String> {
    let root = project_root(&request.project)?;
    if request.include_video_provider == Some(true) && matches!(request.action.as_str(), "check"|"plan"|"pricing"|"build"|"prepare") {
        super::hypit_project_files::ensure_video_provider(&app, &root)?;
    }
    let mut cmd = command(&app, &root)?;
    let action = request.action.as_str();
    let _build_lock = if action == "build" { Some(BUILD_LOCK.lock().await) } else { None };
    let mut receipt = None;
    let mut latest_receipt = None;
    match action {
        "check" | "plan" | "pricing" | "build" => {
            cmd.arg(action).arg(project_file(&root, "main.svrun")?);
            if action == "build" {
                let id = safe_id(request.request_id.as_deref().ok_or("Missing submission identifier")?)?;
                // Keep receipts outside user-authored files; project identity is included in the hash.
                use sha2::{Digest, Sha256};
                let key = format!("{:x}", Sha256::digest(format!("{}:{id}", root.display()).as_bytes()));
                let dir = app.path().app_data_dir().map_err(|e| e.to_string())?.join("hypit-receipts");
                std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
                let path = dir.join(format!("{key}.json"));
                let project_key = format!("{:x}", Sha256::digest(root.to_string_lossy().as_bytes()));
                let latest = dir.join(format!("project-{project_key}.json"));
                // Project-wide guard survives node duplication, stale UI snapshots and restart.
                if latest.exists() {
                    let old: Value = serde_json::from_slice(&std::fs::read(&latest).map_err(|e| e.to_string())?).map_err(|e| e.to_string())?;
                    let mut build_id = old.pointer("/build/id").and_then(Value::as_str).map(str::to_owned);
                    if build_id.is_none() {
                        let mut history = command(&app, &root)?;
                        history.args(["builds", "--project"]).arg(&root).arg("--json");
                        let list = run(history, 60).await?;
                        build_id = list["builds"].as_array().and_then(|items| items.iter().find(|item| item["title"] == old["title"]))
                            .and_then(|item| item["id"].as_str()).map(str::to_owned);
                    }
                    let old_id = build_id.ok_or("A previous submission is unresolved. Check Hypit task history before creating another build.")?;
                    let mut status = command(&app, &root)?;
                    status.args(["status", &old_id, "--project"]).arg(&root).arg("--json");
                    if root.join("hypit.runtime.json").exists() { status.arg("--runtime").arg(project_file(&root, "hypit.runtime.json")?); }
                    let state = run(status, 60).await?;
                    if old["requestId"] == id { return Ok(state); }
                    let terminal = state.pointer("/build/result/state").and_then(Value::as_str).is_some_and(|s| matches!(s,"complete"|"failed"|"cancelled"));
                    if !terminal { return Err(format!("Project already has an active or unresolved build: {old_id}. Refresh that task.")); }
                }
                if let Some(value) = claim_receipt(&path)? { return Ok(value); }
                let title = format!("LenTalk {id}");
                let mut file = std::fs::File::create(&latest).map_err(|e| e.to_string())?;
                use std::io::Write;
                file.write_all(serde_json::json!({"pending":true,"requestId":id,"title":title}).to_string().as_bytes()).map_err(|e| e.to_string())?;
                file.sync_all().map_err(|e| e.to_string())?;
                cmd.args(["--title", &title]);
                receipt = Some(path);
                latest_receipt = Some(latest);
            }
        }
        "status" | "inspect" | "cancel" => {
            cmd.arg(action).arg(safe_id(request.build_id.as_deref().ok_or("Missing Build ID")?)?);
        }
        "get" => {
            let id = safe_id(request.build_id.as_deref().ok_or("Missing Build ID")?)?;
            let output = request.output.as_deref().unwrap_or("final.video");
            if output.starts_with('-') || output.len() > 200 { return Err("Invalid output name".into()); }
            // Confirm the actual result type before importing it as a video.
            let mut inspect = command(&app, &root)?;
            inspect.args(["inspect", id, "--project"]).arg(&root).arg("--json");
            let result = run(inspect, 60).await?;
            let selected = result.pointer("/build/outputs").and_then(Value::as_array)
                .and_then(|items| items.iter().find(|item| item["name"] == output)).ok_or("Output not found")?;
            let is_video = selected["mediaType"].as_str().is_some_and(|s| s.starts_with("video/"))
                || selected["type"].as_str().is_some_and(|s| s.ends_with("#Film"));
            if selected["kind"] != "resource" || !is_video { return Err("Selected output is not a video resource".into()); }
            let dir = app.path().app_data_dir().map_err(|e| e.to_string())?.join("hypit-exports");
            std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
            cmd.args(["get", id, "--output", output, "--to"]).arg(dir.join(format!("{}.mp4", uuid::Uuid::new_v4())));
        }
        "builds" | "doctor" | "version" => { cmd.arg(action); }
        "prepare" => { cmd.args(["runtime", "up"]).arg(project_file(&root, "hypit.runtime.json")?); }
        _ => return Err("Unsupported Hypit action".into()),
    }
    if action != "version" { cmd.arg("--project").arg(&root); }
    cmd.arg("--json");
    if matches!(action, "plan" | "pricing" | "build" | "status" | "cancel" | "doctor") && root.join("hypit.runtime.json").exists() {
        cmd.arg("--runtime").arg(project_file(&root, "hypit.runtime.json")?);
    }
    let value = run(cmd, if action == "prepare" { 1200 } else { 180 }).await?;
    if let Some(path) = receipt {
        // A missing ID is also ambiguous. Keep the pending receipt forever in that case.
        if value.pointer("/build/id").and_then(Value::as_str).is_none() {
            return Err("Submission returned no Build ID. Check task history; automatic resubmission is disabled.".into());
        }
        std::fs::write(path, serde_json::to_vec(&value).map_err(|e| e.to_string())?).map_err(|e| e.to_string())?;
        if let Some(latest) = latest_receipt {
            let mut stored = value.clone();
            stored["requestId"] = serde_json::json!(request.request_id);
            std::fs::write(latest, serde_json::to_vec(&stored).map_err(|e| e.to_string())?).map_err(|e| e.to_string())?;
        }
    }
    Ok(value)
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HypitProject {
    pub project: String,
    pub source: String,
    pub style: String,
    pub run: String,
}

#[tauri::command]
pub async fn hypit_project(app: tauri::AppHandle, project: String, create: bool) -> Result<HypitProject, String> {
    let parent = if create && project.trim().is_empty() {
        let dir = app.path().app_data_dir().map_err(|e| e.to_string())?.join("hypit-projects");
        std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        dir
    } else { project_root(&project)? };
    let root = if create {
        let dir = parent.join(format!("LenTalk-Hypit-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&dir).map_err(|e| e.to_string())?;
        std::fs::create_dir(dir.join("assets")).map_err(|e| e.to_string())?;
        std::fs::write(dir.join("main.svml"), include_str!("../../resources/hypit-template/main.svml")).map_err(|e| e.to_string())?;
        std::fs::write(dir.join("main.svrun"), include_str!("../../resources/hypit-template/main.svrun")).map_err(|e| e.to_string())?;
        std::fs::write(dir.join("style.svs"), include_str!("../../resources/hypit-template/style.svs")).map_err(|e| e.to_string())?;
        std::fs::write(dir.join("assets/logo.png"), include_bytes!("../../icons/128x128.png")).map_err(|e| e.to_string())?;
        std::fs::write(dir.join("package.json"), "{\"private\":true,\"hypit\":{\"project\":true}}").map_err(|e| e.to_string())?;
        let profile = super::hypit_project_files::local_profile(&app);
        std::fs::write(dir.join("hypit.runtime.json"), serde_json::to_vec_pretty(&profile).map_err(|e| e.to_string())?).map_err(|e| e.to_string())?;
        dir
    } else { parent };
    super::hypit_project_files::read(&root)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn receipt_prevents_ambiguous_retry_and_recovers_known_build() {
        let path = std::env::temp_dir().join(format!("hypit-{}.json", uuid::Uuid::new_v4()));
        assert!(claim_receipt(&path).unwrap().is_none());
        assert!(claim_receipt(&path).is_err());
        std::fs::write(&path, br#"{"build":{"id":"b-1"}}"#).unwrap();
        assert_eq!(claim_receipt(&path).unwrap().unwrap()["build"]["id"], "b-1");
        std::fs::remove_file(path).unwrap();
    }
    #[test]
    fn rejects_options_and_traversal_as_ids() {
        for id in ["", "../a", "--help", "a/b", "x y"] {
            assert!(safe_id(id).is_err());
        }
        assert!(parse_output(b"not json").is_err());
    }
}
