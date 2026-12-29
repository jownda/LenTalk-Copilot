//! One stdio server per request. Protocol data only travels on stdin/stdout.
use serde_json::{json, Value};
use std::{path::PathBuf, process::Stdio};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader, Lines},
    process::{Child, ChildStdin, ChildStdout, Command},
};

fn executable(path: &str) -> Result<PathBuf, String> {
    let path = path.trim().trim_matches('"');
    let names: &[&str] = if cfg!(windows) {
        &["codex.exe", "codex.cmd"]
    } else {
        &["codex"]
    };
    if !path.is_empty() && path != "codex" {
        let file = PathBuf::from(path);
        if file.is_absolute()
            && file.is_file()
            && names.iter().any(|name| {
                file.file_name()
                    .is_some_and(|n| n.eq_ignore_ascii_case(name))
            })
        {
            return Ok(file);
        }
        return Err("missing".into());
    }
    let mut dirs = std::env::split_paths(&std::env::var_os("PATH").unwrap_or_default())
        .filter(|p| p.is_absolute())
        .collect::<Vec<_>>();
    if let Some(home) = directories::BaseDirs::new() {
        dirs.push(home.home_dir().join(".local/bin"));
        #[cfg(windows)]
        dirs.push(home.data_dir().join("npm"));
    }
    #[cfg(not(windows))]
    dirs.extend([
        PathBuf::from("/opt/homebrew/bin"),
        PathBuf::from("/usr/local/bin"),
    ]);
    for dir in dirs {
        for name in names {
            let file = dir.join(name);
            if file.is_file() {
                return Ok(file);
            }
        }
    }
    #[cfg(windows)]
    if let Some(file) = desktop_cli() {
        return Ok(file);
    }
    Err("missing".into())
}

// A GUI-launched LenTalk does not inherit the PATH injected by Codex Desktop.
// The bridge keeps signed runtime builds in versioned subdirectories.
#[cfg(windows)]
fn desktop_cli() -> Option<PathBuf> {
    let root = directories::BaseDirs::new()?
        .data_local_dir()
        .join("Marvis-Bridge/codex-bridge/runtime-bin");
    std::fs::read_dir(root)
        .ok()?
        .flatten()
        .filter(|entry| entry.file_type().is_ok_and(|t| t.is_dir()))
        .filter(|entry| {
            let name = entry.file_name();
            let hash = name.to_string_lossy();
            hash.len() == 16 && hash.bytes().all(|c| c.is_ascii_hexdigit())
        })
        .map(|entry| entry.path().join("codex.exe"))
        .filter(|path| path.is_file())
        .max_by_key(|path| path.metadata().and_then(|m| m.modified()).ok())
}

pub(super) struct Server {
    _child: Child,
    input: ChildStdin,
    lines: Lines<BufReader<ChildStdout>>,
    next_id: u64,
}

impl Server {
    pub async fn connect(path: &str, image: bool) -> Result<Self, String> {
        // Routing discovery sometimes times out before account/read. Retrying
        // the handshake here is safe. Never replay a submitted turn.
        match Self::open(path, image).await {
            Err(error) if error.contains("workspace routing discovery timed out") => {
                Self::open(path, image).await
            }
            result => result,
        }
    }

    async fn open(path: &str, image: bool) -> Result<Self, String> {
        let mut cmd = Command::new(executable(path)?);
        #[cfg(windows)]
        cmd.creation_flags(0x08000000);
        // No API credential fallback. Require ChatGPT again via account/read below.
        cmd.args([
            "app-server",
            "--listen",
            "stdio://",
            "-c",
            "web_search=\"disabled\"",
        ])
        .args([
            if image { "--enable" } else { "--disable" },
            "image_generation",
        ])
        .env_remove("OPENAI_API_KEY")
        .env_remove("CODEX_API_KEY")
        .env_remove("OPENAI_BASE_URL")
        .current_dir(std::env::temp_dir())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true);
        for feature in ["apps", "hooks", "shell_tool", "multi_agent", "plugins"] {
            cmd.args(["--disable", feature]);
        }
        let mut child = cmd.spawn().map_err(|_| "missing")?;
        let mut server = Self {
            input: child.stdin.take().ok_or("protocol")?,
            lines: BufReader::new(child.stdout.take().ok_or("protocol")?).lines(),
            _child: child,
            next_id: 0,
        };
        server
            .call(
                "initialize",
                json!({
                    "clientInfo":{"name":"lentalk","version":env!("CARGO_PKG_VERSION")}
                }),
            )
            .await?;
        server.send(json!({"method":"initialized"})).await?;
        let account = server
            .call("account/read", json!({"refreshToken":false}))
            .await?;
        if account.pointer("/account/type").and_then(Value::as_str) != Some("chatgpt") {
            return Err("login".into());
        }
        Ok(server)
    }

    async fn send(&mut self, value: Value) -> Result<(), String> {
        let mut bytes = serde_json::to_vec(&value).map_err(|_| "protocol")?;
        bytes.push(b'\n');
        self.input
            .write_all(&bytes)
            .await
            .map_err(|_| "protocol".into())
    }

    pub async fn next(&mut self) -> Result<Value, String> {
        let line = self
            .lines
            .next_line()
            .await
            .map_err(|_| "protocol")?
            .ok_or("protocol")?;
        let msg: Value = serde_json::from_str(&line).map_err(|_| "protocol")?;
        // Do not grant tool, filesystem, or interactive access to a node prompt.
        if msg.get("id").is_some() && msg.get("method").is_some() {
            return Err("permission".into());
        }
        Ok(msg)
    }

    pub async fn call(&mut self, method: &str, params: Value) -> Result<Value, String> {
        self.next_id += 1;
        self.send(json!({"id":self.next_id,"method":method,"params":params}))
            .await?;
        loop {
            let msg = self.next().await?;
            if msg["id"].as_u64() != Some(self.next_id) {
                continue;
            }
            if let Some(error) = msg.pointer("/error/message").and_then(Value::as_str) {
                return Err(error.chars().take(500).collect());
            }
            return msg.get("result").cloned().ok_or_else(|| "protocol".into());
        }
    }
}
