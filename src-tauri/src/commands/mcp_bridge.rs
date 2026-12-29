//! LenTalk 画布 MCP 服务。
//!
//! 外部 Agent（Codex、豆包等）通过标准 MCP 协议控制 LenTalk 当前打开的画布：
//! - Streamable HTTP：`POST http://127.0.0.1:<port>/mcp`（JSON-RPC，单请求单响应）
//! - stdio 桥：`storyboard-copilot.exe --mcp`，把换行分隔的 JSON-RPC 转发到本机 HTTP 端点
//!
//! 设计要点：
//! 1. 真正的画布读写在前端执行（复用现有 `commandExecutor` 与撤销栈），Rust 只做协议与事件往返；
//! 2. 只绑 `127.0.0.1`，并要求随机 token（Header / 查询参数 / 路径 / stdio 桥自动携带）；
//! 3. 拒绝带 `Origin` 的浏览器请求，避免任意网页借本机端口操作画布；
//! 4. 只开放非破坏、非付费工具；删除节点与触发生成不暴露给 MCP。

use std::collections::HashMap;
use std::fs;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{Ipv4Addr, SocketAddrV4, TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU16, Ordering};
use std::sync::mpsc::{sync_channel, SyncSender};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

mod protocol;
mod schema;
mod stdio;
use protocol::process_message;
use serde_json::{json, Value};
pub use stdio::run_stdio_bridge;
use tauri::{AppHandle, Emitter, Manager};
use tracing::warn;
use uuid::Uuid;
#[cfg(test)]
use {
    protocol::{negotiate_protocol_version, DEFAULT_PROTOCOL_VERSION},
    schema::mcp_tools,
};

/// 后端把 MCP 工具调用发给前端时使用的事件名。
pub const MCP_TOOL_REQUEST_EVENT: &str = "mcp-bridge://tool-call";

const APP_IDENTIFIER: &str = "com.storyboard.copilot";
const DISCOVERY_FILE: &str = "mcp.json";
const TOKEN_FILE: &str = "mcp-token.txt";

const SERVER_NAME: &str = "lentalk-canvas";
const SERVER_VERSION: &str = env!("CARGO_PKG_VERSION");

/// 端口扫描区间：默认端口被占用时依次向后试。
const PORT_SCAN_START: u16 = 17900;
const PORT_SCAN_END: u16 = 17909;

/// 只开放这些工具：破坏性（delete）与付费（run_node / run_nodes）刻意不暴露。
pub const MCP_ALLOWED_TOOLS: [&str; 14] = [
    "canvas.list_nodes",
    "canvas.get_snapshot",
    "canvas.get_selected_nodes",
    "canvas.focus_node",
    "canvas.create_text_node",
    "canvas.create_node",
    "canvas.create_nodes",
    "canvas.update_node",
    "canvas.move_node",
    "canvas.resize_node",
    "canvas.connect_nodes",
    "canvas.undo",
    "canvas.redo",
    "canvas.auto_layout",
];

const HEADER_LIMIT_BYTES: usize = 16 * 1024;
const BODY_LIMIT_BYTES: usize = 2 * 1024 * 1024;
const IO_TIMEOUT: Duration = Duration::from_secs(60);
/// 前端执行画布工具的超时：正常是毫秒级；超时通常意味着窗口未加载或正在卡住。
const TOOL_TIMEOUT: Duration = Duration::from_secs(20);
const ACCEPT_RETRY_DELAY: Duration = Duration::from_millis(50);

static ACTIVE_PORT: AtomicU16 = AtomicU16::new(0);
static AUTH_TOKEN: OnceLock<String> = OnceLock::new();
static PENDING_CALLS: OnceLock<Mutex<HashMap<String, SyncSender<Value>>>> = OnceLock::new();

pub fn active_port() -> u16 {
    ACTIVE_PORT.load(Ordering::Relaxed)
}

fn pending_calls() -> &'static Mutex<HashMap<String, SyncSender<Value>>> {
    PENDING_CALLS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn discovery_path_in(dir: &Path) -> PathBuf {
    dir.join(DISCOVERY_FILE)
}

fn now_millis() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis())
        .unwrap_or(0)
}

fn valid_token(token: &str) -> bool {
    token.len() >= 32
        && token.len() <= 128
        && token
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
}

fn load_or_create_token(dir: &Path) -> Result<String, String> {
    let token_path = dir.join(TOKEN_FILE);
    if let Ok(existing) = fs::read_to_string(&token_path) {
        let trimmed = existing.trim();
        if valid_token(trimmed) {
            return Ok(trimmed.to_string());
        }
    }

    fs::create_dir_all(dir).map_err(|error| format!("创建应用数据目录失败：{error}"))?;
    let token = format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple());
    fs::write(&token_path, &token).map_err(|error| format!("写入 MCP token 失败：{error}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&token_path, fs::Permissions::from_mode(0o600));
    }
    Ok(token)
}

fn write_discovery(dir: &Path, port: u16, token: &str) -> Result<(), String> {
    fs::create_dir_all(dir).map_err(|error| format!("创建应用数据目录失败：{error}"))?;
    let payload = json!({
        "app": "LenTalk",
        "version": SERVER_VERSION,
        "port": port,
        "url": format!("http://127.0.0.1:{port}/mcp"),
        "token": token,
        "pid": std::process::id(),
        "updatedAt": now_millis(),
    });
    let bytes = serde_json::to_vec_pretty(&payload)
        .map_err(|error| format!("序列化 MCP 发现文件失败：{error}"))?;
    fs::write(discovery_path_in(dir), bytes)
        .map_err(|error| format!("写入 MCP 发现文件失败：{error}"))
}

/// 启动本机 MCP HTTP 服务，返回实际监听端口。
pub fn start(app: AppHandle) -> Result<u16, String> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|error| format!("解析应用数据目录失败：{error}"))?;
    fs::create_dir_all(&dir).map_err(|error| format!("创建应用数据目录失败：{error}"))?;

    let token = load_or_create_token(&dir)?;
    let _ = AUTH_TOKEN.set(token.clone());

    for port in PORT_SCAN_START..=PORT_SCAN_END {
        let address = SocketAddrV4::new(Ipv4Addr::LOCALHOST, port);
        let Ok(listener) = TcpListener::bind(address) else {
            continue;
        };
        ACTIVE_PORT.store(port, Ordering::Relaxed);
        write_discovery(&dir, port, &token)?;
        std::thread::Builder::new()
            .name("lentalk-mcp".to_string())
            .spawn(move || serve(app, listener, token))
            .map_err(|error| format!("启动 MCP 服务线程失败：{error}"))?;
        return Ok(port);
    }

    Err(format!(
        "本机没有空闲端口可用于 MCP 服务（{PORT_SCAN_START}-{PORT_SCAN_END}）"
    ))
}

fn serve(app: AppHandle, listener: TcpListener, token: String) {
    let mut accept_failures: u32 = 0;
    for incoming in listener.incoming() {
        let stream = match incoming {
            Ok(stream) => {
                accept_failures = 0;
                stream
            }
            Err(error) => {
                accept_failures = accept_failures.saturating_add(1);
                if accept_failures == 1 || accept_failures.is_power_of_two() {
                    warn!("[mcp] accept failed (#{accept_failures}): {error}");
                }
                std::thread::sleep(ACCEPT_RETRY_DELAY);
                continue;
            }
        };
        let app = app.clone();
        let token = token.clone();
        std::thread::spawn(move || {
            if let Err(error) = handle_connection(&app, stream, &token) {
                warn!("[mcp] request failed: {error}");
            }
        });
    }
}

fn handle_connection(app: &AppHandle, stream: TcpStream, token: &str) -> Result<(), String> {
    let _ = stream.set_read_timeout(Some(IO_TIMEOUT));
    let _ = stream.set_write_timeout(Some(IO_TIMEOUT));

    let mut writer = stream
        .try_clone()
        .map_err(|error| format!("克隆连接失败：{error}"))?;
    let mut reader = BufReader::new(stream);

    let request_line = read_line(&mut reader)?;
    let mut parts = request_line.split_whitespace();
    let method = parts.next().unwrap_or_default().to_ascii_uppercase();
    let target = parts.next().unwrap_or_default().to_string();
    if method.is_empty() || target.is_empty() {
        return respond_json(&mut writer, 400, &error_json("请求格式无法识别"));
    }

    let mut header_bytes = request_line.len();
    let mut headers: Vec<String> = Vec::new();
    loop {
        let line = read_line(&mut reader)?;
        header_bytes += line.len();
        if header_bytes > HEADER_LIMIT_BYTES {
            return respond_json(&mut writer, 431, &error_json("请求头过大"));
        }
        if line.is_empty() {
            break;
        }
        headers.push(line);
    }

    // 浏览器跨域请求一定带 Origin。MCP 客户端都是本机进程，不会带这个头；
    // 拒绝它是为了不让任意网页借本机端口操作画布。
    if header_value(&headers, "origin").is_some() {
        return respond_json(&mut writer, 403, &error_json("不接受浏览器来源的 MCP 请求"));
    }

    let (path, query) = split_target(&target);

    if method == "GET" && path == "/health" {
        return respond_json(
            &mut writer,
            200,
            &json!({
                "ok": true,
                "service": "LenTalk MCP",
                "version": SERVER_VERSION,
                "port": active_port(),
            }),
        );
    }

    if path != "/mcp" && !path.starts_with("/mcp/") {
        return respond_json(&mut writer, 404, &error_json("未找到该路由"));
    }

    if method == "GET" {
        return respond_json_with_allow_post(
            &mut writer,
            405,
            &error_json("MCP 端点使用 Streamable HTTP，请用 POST /mcp 发送 JSON-RPC"),
        );
    }

    if method != "POST" {
        return respond_json_with_allow_post(&mut writer, 405, &error_json("只支持 POST /mcp"));
    }

    let provided = extract_token(&path, &query, &headers);
    if provided.as_deref() != Some(token) {
        return respond_json(&mut writer, 401, &error_json("MCP token 缺失或不正确"));
    }

    let Some(content_length) = header_value(&headers, "content-length")
        .and_then(|value| value.trim().parse::<usize>().ok())
    else {
        return respond_json(&mut writer, 411, &error_json("缺少 Content-Length"));
    };
    if content_length == 0 || content_length > BODY_LIMIT_BYTES {
        return respond_json(&mut writer, 413, &error_json("请求体过大或为空"));
    }

    let mut body = vec![0u8; content_length];
    reader
        .read_exact(&mut body)
        .map_err(|error| format!("读取请求体失败：{error}"))?;

    let request: Value = match serde_json::from_slice(&body) {
        Ok(value) => value,
        Err(error) => {
            return respond_json(
                &mut writer,
                200,
                &json!({
                    "jsonrpc": "2.0",
                    "id": Value::Null,
                    "error": { "code": -32700, "message": format!("JSON 解析失败：{error}") }
                }),
            );
        }
    };
    match process_message(&request, |name, args| dispatch_tool_call(app, name, args)) {
        Some(response) => respond_json(&mut writer, 200, &response),
        None => respond_empty(&mut writer, 202),
    }
}

fn read_line(reader: &mut BufReader<TcpStream>) -> Result<String, String> {
    let mut line = String::new();
    let bytes = reader
        .read_line(&mut line)
        .map_err(|error| format!("读取请求行失败：{error}"))?;
    if bytes == 0 {
        return Err("连接提前关闭".to_string());
    }
    Ok(line.trim_end_matches(['\r', '\n']).to_string())
}

fn split_target(target: &str) -> (String, String) {
    match target.split_once('?') {
        Some((path, query)) => (path.to_string(), query.to_string()),
        None => (target.to_string(), String::new()),
    }
}

fn header_value(headers: &[String], name: &str) -> Option<String> {
    let prefix = format!("{}:", name.to_ascii_lowercase());
    headers.iter().find_map(|line| {
        let lower = line.to_ascii_lowercase();
        if lower.starts_with(&prefix) {
            Some(line[prefix.len()..].trim().to_string())
        } else {
            None
        }
    })
}

fn query_value(query: &str, key: &str) -> Option<String> {
    query.split('&').find_map(|pair| {
        let (name, value) = pair.split_once('=')?;
        if name == key {
            Some(percent_decode(value))
        } else {
            None
        }
    })
}

fn percent_decode(value: &str) -> String {
    let bytes = value.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] == b'%' && index + 2 < bytes.len() {
            if let Ok(hex) = std::str::from_utf8(&bytes[index + 1..index + 3]) {
                if let Ok(decoded) = u8::from_str_radix(hex, 16) {
                    out.push(decoded);
                    index += 3;
                    continue;
                }
            }
        }
        out.push(bytes[index]);
        index += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn extract_token(path: &str, query: &str, headers: &[String]) -> Option<String> {
    if let Some(auth) = header_value(headers, "authorization") {
        let trimmed = auth.trim();
        if let Some(rest) = trimmed
            .strip_prefix("Bearer ")
            .or_else(|| trimmed.strip_prefix("bearer "))
        {
            let token = rest.trim();
            if !token.is_empty() {
                return Some(token.to_string());
            }
        }
    }
    if let Some(token) = header_value(headers, "x-lentalk-mcp-token") {
        if !token.is_empty() {
            return Some(token);
        }
    }
    if let Some(token) = query_value(query, "token") {
        if !token.is_empty() {
            return Some(token);
        }
    }
    path.strip_prefix("/mcp/")
        .filter(|rest| !rest.is_empty() && !rest.contains('/'))
        .map(|rest| percent_decode(rest))
}

fn reason_phrase(status: u16) -> &'static str {
    match status {
        200 => "OK",
        202 => "Accepted",
        204 => "No Content",
        400 => "Bad Request",
        401 => "Unauthorized",
        403 => "Forbidden",
        404 => "Not Found",
        405 => "Method Not Allowed",
        411 => "Length Required",
        413 => "Payload Too Large",
        431 => "Request Header Fields Too Large",
        _ => "Error",
    }
}

fn respond_json(writer: &mut TcpStream, status: u16, body: &Value) -> Result<(), String> {
    respond_json_inner(writer, status, body, false)
}

fn respond_json_with_allow_post(
    writer: &mut TcpStream,
    status: u16,
    body: &Value,
) -> Result<(), String> {
    respond_json_inner(writer, status, body, true)
}

fn respond_json_inner(
    writer: &mut TcpStream,
    status: u16,
    body: &Value,
    allow_post: bool,
) -> Result<(), String> {
    let text = body.to_string();
    let allow = if allow_post { "Allow: POST\r\n" } else { "" };
    write!(
        writer,
        "HTTP/1.1 {status} {}\r\nContent-Type: application/json; charset=utf-8\r\nContent-Length: {}\r\n{allow}Cache-Control: no-store\r\nConnection: close\r\n\r\n",
        reason_phrase(status),
        text.len(),
    )
    .map_err(|error| format!("写响应头失败：{error}"))?;
    writer
        .write_all(text.as_bytes())
        .map_err(|error| format!("写响应体失败：{error}"))?;
    writer
        .flush()
        .map_err(|error| format!("刷新响应失败：{error}"))
}

fn respond_empty(writer: &mut TcpStream, status: u16) -> Result<(), String> {
    write!(
        writer,
        "HTTP/1.1 {status} {}\r\nContent-Length: 0\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n",
        reason_phrase(status),
    )
    .map_err(|error| format!("写响应头失败：{error}"))?;
    writer
        .flush()
        .map_err(|error| format!("刷新响应失败：{error}"))
}

fn error_json(message: &str) -> Value {
    json!({ "error": message })
}

fn dispatch_tool_call(app: &AppHandle, name: &str, arguments: Value) -> Result<Value, String> {
    let request_id = Uuid::new_v4().to_string();
    let (sender, receiver) = sync_channel::<Value>(1);
    {
        let mut pending = pending_calls()
            .lock()
            .map_err(|_| "MCP 待处理请求表不可用".to_string())?;
        pending.insert(request_id.clone(), sender);
    }

    let payload = json!({
        "requestId": request_id,
        "name": name,
        "arguments": arguments,
    });
    if let Err(error) = app.emit(MCP_TOOL_REQUEST_EVENT, payload) {
        if let Ok(mut pending) = pending_calls().lock() {
            pending.remove(&request_id);
        }
        return Err(format!("把 MCP 工具调用转发给 LenTalk 前端失败：{error}"));
    }

    match receiver.recv_timeout(TOOL_TIMEOUT) {
        Ok(reply) => Ok(reply),
        Err(_) => {
            if let Ok(mut pending) = pending_calls().lock() {
                pending.remove(&request_id);
            }
            Err(format!(
                "画布工具「{name}」在 {} 秒内没有返回。请确认 LenTalk 窗口已正常加载并打开了项目。",
                TOOL_TIMEOUT.as_secs()
            ))
        }
    }
}

/// 前端执行完 MCP 工具调用后回传结果。
#[tauri::command]
pub fn mcp_tool_response(
    request_id: String,
    ok: bool,
    message: String,
    data: Option<Value>,
) -> Result<(), String> {
    let sender = {
        let mut pending = pending_calls()
            .lock()
            .map_err(|_| "MCP 待处理请求表不可用".to_string())?;
        pending.remove(&request_id)
    };
    let Some(sender) = sender else {
        return Err("该 MCP 请求不存在或已超时".to_string());
    };
    sender
        .send(json!({ "ok": ok, "message": message, "data": data }))
        .map_err(|_| "MCP 请求等待方已关闭".to_string())
}

/// 设置页展示的 MCP 服务信息。
#[tauri::command]
pub fn mcp_server_info(app: AppHandle) -> Result<Value, String> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|error| format!("解析应用数据目录失败：{error}"))?;
    let token = AUTH_TOKEN
        .get()
        .cloned()
        .or_else(|| {
            fs::read_to_string(dir.join(TOKEN_FILE))
                .ok()
                .map(|s| s.trim().to_string())
        })
        .unwrap_or_default();
    let port = active_port();
    let enabled = port != 0;
    let exe_path = std::env::current_exe()
        .map(|path| path.to_string_lossy().to_string())
        .unwrap_or_default();

    let http_url = if enabled {
        format!("http://127.0.0.1:{port}/mcp")
    } else {
        String::new()
    };
    let http_url_with_token = if enabled && !token.is_empty() {
        format!("http://127.0.0.1:{port}/mcp?token={token}")
    } else {
        String::new()
    };
    let stdio_json = serde_json::to_string_pretty(&json!({
        "mcpServers": {
            SERVER_NAME: {
                "command": exe_path,
                "args": ["--mcp"]
            }
        }
    }))
    .unwrap_or_default();
    let escaped_command = exe_path.replace('\\', "\\\\").replace('"', "\\\"");
    let codex_toml = format!(
        "[mcp_servers.{SERVER_NAME}]\ncommand = \"{escaped_command}\"\nargs = [\"--mcp\"]\n"
    );

    Ok(json!({
        "enabled": enabled,
        "port": port,
        "version": SERVER_VERSION,
        "url": http_url,
        "urlWithToken": http_url_with_token,
        "token": token,
        "exePath": exe_path,
        "stdioJson": stdio_json,
        "codexToml": codex_toml,
        "discoveryPath": discovery_path_in(&dir).to_string_lossy(),
        "tools": MCP_ALLOWED_TOOLS,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn negotiates_supported_protocol_versions() {
        assert_eq!(negotiate_protocol_version(Some("2025-06-18")), "2025-06-18");
        assert_eq!(negotiate_protocol_version(Some("2024-11-05")), "2024-11-05");
        assert_eq!(
            negotiate_protocol_version(Some("1999-01-01")),
            DEFAULT_PROTOCOL_VERSION
        );
        assert_eq!(negotiate_protocol_version(None), DEFAULT_PROTOCOL_VERSION);
    }

    #[test]
    fn rejects_unknown_tools_and_paid_or_destructive_tools() {
        assert!(!MCP_ALLOWED_TOOLS.contains(&"canvas.delete_node"));
        assert!(!MCP_ALLOWED_TOOLS.contains(&"canvas.run_node"));
        assert!(!MCP_ALLOWED_TOOLS.contains(&"canvas.run_nodes"));
        assert!(MCP_ALLOWED_TOOLS.contains(&"canvas.create_node"));
    }

    #[test]
    fn tools_list_has_valid_schema_and_no_paid_tools() {
        let tools = mcp_tools();
        assert_eq!(tools.len(), MCP_ALLOWED_TOOLS.len());
        for tool in &tools {
            let name = tool["name"].as_str().unwrap();
            assert!(MCP_ALLOWED_TOOLS.contains(&name), "未登记的工具 {name}");
            assert!(!tool["description"].as_str().unwrap().trim().is_empty());
            assert_eq!(tool["inputSchema"]["type"], "object");
        }
        let names: Vec<&str> = tools
            .iter()
            .map(|tool| tool["name"].as_str().unwrap())
            .collect();
        assert!(!names.contains(&"canvas.delete_node"));
        assert!(!names.contains(&"canvas.run_node"));
        assert!(!names.contains(&"canvas.run_nodes"));
    }

    #[test]
    fn extracts_tokens_from_all_supported_locations() {
        let headers = vec!["Authorization: Bearer abc123".to_string()];
        assert_eq!(
            extract_token("/mcp", "", &headers).as_deref(),
            Some("abc123")
        );
        let headers = vec!["X-LenTalk-MCP-Token: header-token".to_string()];
        assert_eq!(
            extract_token("/mcp", "", &headers).as_deref(),
            Some("header-token")
        );
        assert_eq!(
            extract_token("/mcp", "foo=1&token=query-token", &[]).as_deref(),
            Some("query-token")
        );
        assert_eq!(
            extract_token("/mcp/path-token", "", &[]).as_deref(),
            Some("path-token")
        );
        assert_eq!(extract_token("/mcp", "", &[]), None);
    }

    #[test]
    fn token_validation_requires_long_alphanumeric_secret() {
        assert!(valid_token(&"a".repeat(32)));
        assert!(!valid_token("short"));
        assert!(!valid_token(&"a".repeat(31)));
        assert!(!valid_token(&format!("{}!", "a".repeat(32))));
    }

    #[test]
    fn create_node_schema_offers_common_node_types() {
        let tools = mcp_tools();
        let create = tools
            .iter()
            .find(|tool| tool["name"] == "canvas.create_node")
            .expect("canvas.create_node");
        let options = create["inputSchema"]["properties"]["type"]["enum"]
            .as_array()
            .expect("enum");
        for expected in [
            "uploadNode",
            "imageNode",
            "videoGenNode",
            "textAnnotationNode",
            "audioGenNode",
            "musicGenNode",
            "cinematicStudioNode",
        ] {
            assert!(
                options.iter().any(|value| value == expected),
                "缺少 {expected}"
            );
        }
        // 隐藏的 Hypit 入口不应被 MCP 重新暴露
        assert!(!options.iter().any(|value| value == "hypitStudioNode"));
    }
}
