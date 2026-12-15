use super::hypit::{command, project_file, project_root};
use std::{collections::HashMap, sync::OnceLock, time::Duration};
use tokio::{io::{AsyncBufReadExt, BufReader}, process::Child, sync::Mutex};

struct Studio { child: Child, url: String }
static STUDIOS: OnceLock<Mutex<HashMap<String, Studio>>> = OnceLock::new();
fn studios() -> &'static Mutex<HashMap<String, Studio>> { STUDIOS.get_or_init(Default::default) }

fn local_url(line: &str) -> Option<String> {
    line.split_whitespace().find_map(|part| {
        let url = part.trim();
        if url.starts_with("http://localhost:") || url.starts_with("http://127.0.0.1:") {
            let port = url.split(':').nth(2)?.trim_end_matches('/').parse::<u16>().ok()?;
            if port > 0 { return Some(url.to_owned()); }
        }
        None
    })
}

#[tauri::command]
pub async fn hypit_studio(app: tauri::AppHandle, project: String, stop: bool) -> Result<String, String> {
    let root = project_root(&project)?;
    let key = root.to_string_lossy().to_string();
    let mut entries = studios().lock().await;
    if let Some(mut studio) = entries.remove(&key) {
        if stop { let _ = studio.child.kill().await; return Ok(String::new()); }
        if studio.child.try_wait().map_err(|e| e.to_string())?.is_none() {
            let url = studio.url.clone(); entries.insert(key, studio); return Ok(url);
        }
    }
    if stop { return Ok(String::new()); }
    let mut cmd = command(&app, &root)?;
    cmd.args(["studio", "--run"]).arg(project_file(&root, "main.svrun")?).arg("--project").arg(&root);
    if root.join("hypit.runtime.json").exists() { cmd.arg("--runtime").arg(project_file(&root, "hypit.runtime.json")?); }
    cmd.stdout(std::process::Stdio::piped()).stderr(std::process::Stdio::piped());
    let mut child = cmd.spawn().map_err(|e| e.to_string())?;
    let stdout = child.stdout.take().ok_or("Missing Studio stdout")?;
    let stderr = child.stderr.take().ok_or("Missing Studio stderr")?;
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
    let err_tx = tx.clone();
    tokio::spawn(async move {
        let mut lines = BufReader::new(stdout).lines();
        while let Ok(Some(line)) = lines.next_line().await { let _ = tx.send(line); }
    });
    tokio::spawn(async move {
        let mut lines = BufReader::new(stderr).lines();
        while let Ok(Some(line)) = lines.next_line().await { let _ = err_tx.send(line); }
    });
    let mut log = String::new();
    let result = tokio::time::timeout(Duration::from_secs(90), async {
        while let Some(line) = rx.recv().await {
            if let Some(url) = local_url(&line) { return Ok(url); }
            if log.len() < 8000 { log.push_str(&line); log.push('\n'); }
        }
        Err(format!("Studio exited before startup: {log}"))
    }).await;
    let url = match result {
        Ok(Ok(url)) => url,
        other => {
            let _ = child.kill().await;
            return Err(match other { Ok(Err(e)) => e, _ => format!("Studio startup timed out: {log}") });
        }
    };
    // Continue draining pipes without retaining unbounded logs.
    tokio::spawn(async move { while rx.recv().await.is_some() {} });
    entries.insert(key, Studio { child, url: url.clone() });
    Ok(url)
}

pub fn shutdown() {
    if let Ok(mut entries) = studios().try_lock() {
        for (_, mut studio) in entries.drain() { let _ = studio.child.start_kill(); }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_actual_local_studio_urls() {
        assert_eq!(local_url("  ➜ Local: http://localhost:5180/"), Some("http://localhost:5180/".into()));
        assert!(local_url("http://example.com:5180/").is_none());
        assert!(local_url("http://localhost:5180/#comments").is_none());
    }
}
