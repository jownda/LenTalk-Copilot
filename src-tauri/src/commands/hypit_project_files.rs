use super::hypit::{project_file, project_root, HypitProject};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use tauri::Manager;

fn runtime_with_video_provider(current: &Value, config: Value) -> Result<Value, String> {
    let mut profile=current.clone();
    let document=profile.as_object_mut().ok_or("Hypit Profile must be an object")?;
    let endpoints=document.entry("endpoints").or_insert_with(||json!({})).as_object_mut().ok_or("Hypit Profile endpoints must be an object")?;
    let pool = config.get("providerId").and_then(Value::as_str).unwrap_or("configured-model");
    endpoints.insert("lentalk.video".into(),json!({"use":"@hypit/len-talk-provider","pool":pool,"config":config}));
    let bindings=document.entry("bindings").or_insert_with(||json!({})).as_object_mut().ok_or("Hypit Profile bindings must be an object")?;
    bindings.insert("@hypit/seedance@1#seedance-2.5".into(),"lentalk.video".into());
    bindings.insert("@hypit/happywan@1#happywan".into(),"lentalk.video".into());
    bindings.insert("@hypit/happywan@1#happywan-prime".into(),"lentalk.video".into());
    Ok(profile)
}

pub fn ensure_video_provider(app: &tauri::AppHandle, root: &Path) -> Result<(), String> {
    let runtime = super::hypit::runtime(app)?;
    let distribution = std::fs::read_to_string(runtime.join("package.json")).map_err(|e| e.to_string())?;
    let manifest: Value = serde_json::from_str(&distribution).map_err(|e| format!("Runtime package manifest: {e}"))?;
    let deps = manifest.get("dependencies").and_then(Value::as_object).ok_or("Hypit Runtime has no dependency manifest")?;
    for (name, version) in [("@hypit/hypit","^0.3.8"),("@hypit/generation","^0.1.0"),("@hypit/seedance","^0.2.0"),("@hypit/happywan","^0.1.0")] {
        if deps.get(name).and_then(Value::as_str) != Some(version) { return Err(format!("Bundled Hypit package {name} is unavailable or incompatible")); }
    }
    let settings: Value = std::fs::read_to_string(root.join("replication.json"))
        .ok().and_then(|raw| serde_json::from_str(&raw).ok()).ok_or("Hypit replication settings are missing")?;
    let model = settings.get("model").and_then(Value::as_str).filter(|s| !s.trim().is_empty()).ok_or("Select a video model before preparing Hypit Build")?;
    let provider_id = settings.get("providerId").and_then(Value::as_str).filter(|s| !s.trim().is_empty())
        .or_else(|| model.split_once('/').map(|(provider, _)| provider)).ok_or("Selected video model has no provider")?;
    let transport = settings.get("transport").and_then(Value::as_str).filter(|s| !s.trim().is_empty()).unwrap_or("openai-video");
    let executable = settings.get("executable").and_then(Value::as_str).unwrap_or("");
    let project_id = settings.get("providerProjectId").and_then(Value::as_str).unwrap_or("");
    let bridge_port = crate::commands::media_bridge::active_port();
    if bridge_port == 0 { return Err("LenTalk local provider bridge is unavailable".into()); }
    let profile_path = root.join("hypit.runtime.json");
    let mut profile: Value = serde_json::from_slice(&std::fs::read(&profile_path).map_err(|e| e.to_string())?)
        .map_err(|e| e.to_string())?;
    let existing_token = profile.pointer("/endpoints/lentalk.video/config/bridgeToken").and_then(Value::as_str);
    let token = existing_token.map(str::to_owned).unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
    crate::commands::media_bridge::register_hypit_token(&token)?;
    let config = json!({
        "bridgeUrl": format!("http://127.0.0.1:{bridge_port}"),
        "bridgeToken": token,
        "providerId": provider_id,
        "model": model,
        "transport": transport,
        "executable": executable,
        "projectId": project_id,
    });
    profile = runtime_with_video_provider(&profile, config)?;
    let package_dir = root.join("node_modules/@hypit/len-talk-provider");
    std::fs::create_dir_all(&package_dir).map_err(|e| e.to_string())?;
    std::fs::write(package_dir.join("index.js"), std::include_str!("../../resources/hypit-runtime/lentalk-provider/index.js")).map_err(|e| e.to_string())?;
    let provider_manifest = std::include_str!("../../resources/hypit-runtime/lentalk-provider/package.json");
    std::fs::write(package_dir.join("package.json"), provider_manifest).map_err(|e| e.to_string())?;
    let dependencies = root.join("package.json");
    let mut project_package: Value = serde_json::from_slice(&std::fs::read(&dependencies).map_err(|e| e.to_string())?)
        .map_err(|e| format!("Invalid Hypit project package.json: {e}"))?;
    let dependencies = project_package.as_object_mut().ok_or("Hypit project package.json must be an object")?
        .entry("dependencies").or_insert_with(|| json!({})).as_object_mut().ok_or("Hypit project dependencies must be an object")?;
    dependencies.insert("@hypit/len-talk-provider".into(), Value::String("1.0.0".into()));
    std::fs::write(root.join("package.json"), serde_json::to_vec_pretty(&project_package).map_err(|e| e.to_string())?)
        .map_err(|e| e.to_string())?;
    let _ = app;
    std::fs::write(profile_path, serde_json::to_vec_pretty(&profile).map_err(|e| e.to_string())?)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn hypit_import_asset(app: tauri::AppHandle, project: String, source: String) -> Result<String, String> {
    let root = project_root(&project)?;
    let local = super::image::persist_media_source_auto(app, source).await?;
    let local = PathBuf::from(local);
    let ext = local.extension().and_then(|s| s.to_str()).unwrap_or("").to_lowercase();
    if !["png","jpg","jpeg","webp","gif","avif","bmp","mp4","webm","mov","mkv","mp3","wav","m4a","ogg","flac"].contains(&ext.as_str()) {
        return Err("Unsupported reference media format".into());
    }
    std::fs::create_dir_all(root.join("assets")).map_err(|e| e.to_string())?;
    let folder = project_file(&root, "assets")?;
    let name = format!("reference-{}.{}", uuid::Uuid::new_v4(), ext);
    std::fs::copy(local, folder.join(&name)).map_err(|e| e.to_string())?;
    Ok(format!("./assets/{name}"))
}

pub(super) fn read(root: &Path) -> Result<HypitProject, String> {
    let read = |name| std::fs::read_to_string(project_file(root, name)?).map_err(|e| e.to_string());
    Ok(HypitProject { project: root.to_string_lossy().to_string(), source: read("main.svml")?,
        style: read("style.svs")?, run: read("main.svrun")? })
}

pub(super) fn local_profile(app: &tauri::AppHandle) -> Value {
    let mut media = json!({"defaultConcurrency":2});
    let mut html = json!({"workers":1,"defaultConcurrency":1});
    // Explicit paths, no credentials. Managed preparation remains available when tools are absent.
    let resource = app.path().resource_dir().unwrap_or_default();
    let mut roots = vec![resource.join("hypit-runtime/tools")];
    if cfg!(debug_assertions) {
        roots.push(PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("resources/hypit-runtime/tools"));
    }
    for (name, key) in [("ffmpeg.exe", "ffmpegPath"), ("ffprobe.exe", "ffprobePath")] {
        if let Some(path) = roots.iter().map(|root| root.join(name)).find(|p| p.is_file()) {
            media[key] = json!(path); html[key] = json!(path);
        }
    }
    let chrome = ["C:/Program Files/Google/Chrome/Application/chrome.exe", "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe"]
        .into_iter().map(PathBuf::from).find(|p| p.is_file());
    if let Some(path) = chrome { html["chromePath"] = json!(path); }
    json!({"format":"hypit.runtime-local@1","dataRoot":".hypit/runtimes/local","credentials":{"local":{"use":"@hypit/credential-store-local"}},"endpoints":{
        "media.local":{"use":"@hypit/media-local","config":media},
        "html.local":{"use":"@hypit/provider-html-local","config":html}
    },"bindings":{}})
}

#[tauri::command]
pub async fn hypit_save(project: String, name: String, contents: String, previous: String) -> Result<(), String> {
    if !["main.svml", "main.svrun", "style.svs", "hypit.runtime.json", "replication.json"].contains(&name.as_str()) {
        return Err("Unsupported project file".into());
    }
    if contents.len() > 2_000_000 { return Err("Source is too large".into()); }
    let root = project_root(&project)?;
    if name == "replication.json" && !root.join(&name).exists() {
        if !previous.is_empty() { return Err("Missing previous replication plan".into()); }
        use std::io::Write;
        let mut file = std::fs::OpenOptions::new().write(true).create_new(true).open(root.join(&name)).map_err(|e| e.to_string())?;
        file.write_all(contents.as_bytes()).map_err(|e| e.to_string())?;
        return file.sync_all().map_err(|e| e.to_string());
    }
    let path = project_file(&root, &name)?;
    let current = std::fs::read_to_string(&path).map_err(|e| e.to_string())?;
    if current != previous { return Err("File changed in Studio or another editor. Reload before saving.".into()); }
    // Backup before replacement; never silently overwrite external edits.
    let backups = root.join(".lentalk-backups");
    std::fs::create_dir_all(&backups).map_err(|e| e.to_string())?;
    let backups = project_file(&root, ".lentalk-backups")?;
    std::fs::write(backups.join(format!("{}-{}", uuid::Uuid::new_v4(), name)), &current).map_err(|e| e.to_string())?;
    std::fs::write(path, contents).map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn scoped_paths_refuse_parent_files() {
        let parent = std::env::temp_dir().join(format!("hypit-path-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(parent.join("project with spaces")).unwrap();
        std::fs::write(parent.join("outside.txt"), "preserve").unwrap();
        let root = std::fs::canonicalize(parent.join("project with spaces")).unwrap();
        assert!(project_file(&root, "../outside.txt").is_err());
        std::fs::remove_dir_all(parent).unwrap();
    }
    #[tokio::test]
    async fn save_preserves_concurrent_edits() {
        let root = std::env::temp_dir().join(format!("hypit-save-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&root).unwrap();
        std::fs::write(root.join("main.svml"), "edited externally").unwrap();
        assert!(hypit_save(root.to_string_lossy().into(), "main.svml".into(), "replacement".into(), "old".into()).await.is_err());
        assert_eq!(std::fs::read_to_string(root.join("main.svml")).unwrap(), "edited externally");
        std::fs::remove_dir_all(root).unwrap();
    }
}
