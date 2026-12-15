//! Durable request guard. A lost run receipt never authorizes another paid run.
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

#[derive(Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Receipt {
    project_id: String,
    node_id: Option<String>,
    submit_id: Option<String>,
    result_path: Option<String>,
}

pub(super) enum VideoRequest {
    New(VideoReceipt),
    Completed(String),
}

pub(super) struct VideoReceipt {
    path: PathBuf,
    receipt: Receipt,
    run_attempted: bool,
}

impl VideoReceipt {
    pub(super) fn begin(root: &Path, request_id: &str, project_id: &str) -> Result<VideoRequest, String> {
        fs::create_dir_all(root).map_err(|error| format!("无法建立即梦提交记录目录：{error}"))?;
        let key = format!("{:x}", Sha256::digest(request_id.as_bytes()));
        let path = root.join(format!("{key}.json"));
        let receipt = Receipt { project_id: project_id.to_string(), ..Receipt::default() };
        match OpenOptions::new().write(true).create_new(true).open(&path) {
            Ok(mut file) => {
                let bytes = serde_json::to_vec(&receipt).map_err(|error| error.to_string())?;
                file.write_all(&bytes).and_then(|_| file.sync_all())
                    .map_err(|error| format!("无法保存即梦提交记录，本次未运行：{error}"))?;
                Ok(VideoRequest::New(Self { path, receipt, run_attempted: false }))
            }
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
                let existing: Receipt = fs::read(&path).ok().and_then(|bytes| serde_json::from_slice(&bytes).ok())
                    .ok_or_else(|| "该即梦请求已有提交记录，但记录暂不可读。为避免重复生成，未重新提交，请核对即梦平台。".to_string())?;
                if let Some(result) = existing.result_path.as_deref().filter(|path| Path::new(path).is_file()) {
                    return Ok(VideoRequest::Completed(result.to_string()));
                }
                Err(format!(
                    "该即梦请求已开始处理，未重复创建或提交。请等待原任务或在平台核对。\nprojectId={}\nnodeId={}\nsubmitId={}{}",
                    existing.project_id,
                    existing.node_id.as_deref().unwrap_or("尚未记录"),
                    existing.submit_id.as_deref().unwrap_or("尚未记录"),
                    existing.submit_id.as_deref().map(|id| format!("\n只读查询：dreamina-canvas operation status {id} --project-id={}", existing.project_id)).unwrap_or_default()
                ))
            }
            Err(error) => Err(format!("无法建立即梦提交记录，本次未运行：{error}")),
        }
    }

    /// Persist before launching the billable command. On write failure, abort.
    pub(super) fn record_run(&mut self, node_id: &str, submit_id: &str) -> Result<(), String> {
        self.receipt.node_id = Some(node_id.to_string());
        self.receipt.submit_id = Some(submit_id.to_string());
        self.run_attempted = true;
        self.save()
    }

    pub(super) fn complete(&mut self, result: &str) -> Result<(), String> {
        self.receipt.result_path = Some(result.to_string());
        self.save()
    }

    fn save(&self) -> Result<(), String> {
        let mut file = OpenOptions::new().write(true).truncate(true).open(&self.path)
            .map_err(|error| format!("无法更新即梦提交记录：{error}"))?;
        let bytes = serde_json::to_vec(&self.receipt).map_err(|error| error.to_string())?;
        file.write_all(&bytes).and_then(|_| file.sync_all())
            .map_err(|error| format!("无法保存即梦提交记录：{error}"))
    }
}

impl Drop for VideoReceipt {
    fn drop(&mut self) {
        // Validation/upload/quote errors happened before run. A normal retry is safe.
        // Once run might have happened, preserve the identity even across restarts.
        if !self.run_attempted { let _ = fs::remove_file(&self.path); }
    }
}

/// Exactly one run call. Its error is retained while read-only observation
/// continues; an empty node or a 5xx response never grants replay permission.
pub(super) fn submit_once(mut run: impl FnMut() -> Result<String, String>) -> Option<String> {
    run().err()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn root() -> PathBuf { std::env::temp_dir().join(format!("lentalk-submit-test-{}", uuid::Uuid::new_v4())) }

    #[test]
    fn duplicate_entry_and_restart_cannot_start_another_paid_request() {
        let root = root();
        let VideoRequest::New(mut first) = VideoReceipt::begin(&root, "request-1", "project").unwrap() else { panic!() };
        assert!(VideoReceipt::begin(&root, "request-1", "project").is_err());
        first.record_run("node", "submit").unwrap();
        drop(first);
        let error = VideoReceipt::begin(&root, "request-1", "project").err().unwrap();
        assert!(error.contains("nodeId=node") && error.contains("submitId=submit"));
        assert!(matches!(VideoReceipt::begin(&root, "request-2", "project").unwrap(), VideoRequest::New(_)));
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn failures_before_run_allow_retry_and_completed_requests_reuse_the_file() {
        let root = root();
        drop(VideoReceipt::begin(&root, "request", "project").unwrap());
        let VideoRequest::New(mut next) = VideoReceipt::begin(&root, "request", "project").unwrap() else { panic!() };
        next.record_run("node", "submit").unwrap();
        let result = root.join("result.mp4");
        fs::write(&result, b"test fixture").unwrap();
        next.complete(result.to_str().unwrap()).unwrap();
        drop(next);
        let VideoRequest::Completed(path) = VideoReceipt::begin(&root, "request", "project").unwrap() else { panic!() };
        assert_eq!(Path::new(&path), result);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn timeout_generic_error_or_empty_state_never_replays_run() {
        for error in ["timeout", "service.503", "The request could not be completed.", "empty"] {
            let mut calls = 0;
            assert_eq!(submit_once(|| { calls += 1; Err(error.to_string()) }).as_deref(), Some(error));
            assert_eq!(calls, 1);
        }
    }

    #[test]
    fn corrupt_receipt_fails_closed_instead_of_starting_again() {
        let root = root();
        let VideoRequest::New(mut first) = VideoReceipt::begin(&root, "request", "project").unwrap() else { panic!() };
        first.record_run("node", "submit").unwrap();
        fs::write(&first.path, b"{\"submitId\":").unwrap();
        drop(first);
        assert!(VideoReceipt::begin(&root, "request", "project").err().unwrap().contains("记录暂不可读"));
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn concurrent_entries_have_only_one_owner() {
        let root = root();
        let barrier = std::sync::Arc::new(std::sync::Barrier::new(4));
        let handles: Vec<_> = (0..4).map(|_| {
            let root = root.clone();
            let barrier = barrier.clone();
            std::thread::spawn(move || {
                barrier.wait();
                let result = VideoReceipt::begin(&root, "same-request", "project");
                barrier.wait();
                matches!(result, Ok(VideoRequest::New(_)))
            })
        }).collect();
        let owners = handles.into_iter().map(|handle| usize::from(handle.join().unwrap())).sum::<usize>();
        assert_eq!(owners, 1);
        fs::remove_dir_all(root).unwrap();
    }
}
