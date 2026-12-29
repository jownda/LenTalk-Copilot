use directories::BaseDirs;
use serde_json::{json, Value};
use std::fs;
use std::io::{self, BufRead, Write};
use std::time::Duration;

use super::protocol::{process_message, rpc_error};
use super::{
    discovery_path_in, valid_token, APP_IDENTIFIER, PORT_SCAN_END, PORT_SCAN_START, TOOL_TIMEOUT,
};

#[derive(Debug)]
struct Discovery {
    url: String,
    token: String,
}

fn read_discovery() -> Result<Discovery, String> {
    let dir = BaseDirs::new()
        .map(|base| base.data_dir().join(APP_IDENTIFIER))
        .ok_or_else(|| "无法定位 LenTalk 应用数据目录".to_string())?;
    let path = discovery_path_in(&dir);
    let text = fs::read_to_string(&path).map_err(|error| {
        format!(
            "找不到 LenTalk MCP 服务信息（{}）：{error}。请先启动 LenTalk 桌面端。",
            path.display()
        )
    })?;
    let value: Value = serde_json::from_str(&text)
        .map_err(|error| format!("MCP 服务信息文件解析失败：{error}"))?;
    parse_discovery(&value)
}

fn parse_discovery(value: &Value) -> Result<Discovery, String> {
    let port = value["port"]
        .as_u64()
        .and_then(|n| u16::try_from(n).ok())
        .filter(|port| (PORT_SCAN_START..=PORT_SCAN_END).contains(port))
        .ok_or("LenTalk MCP 端口无效，请重启桌面端。")?;
    let token = value["token"]
        .as_str()
        .filter(|s| valid_token(s))
        .ok_or("LenTalk MCP 令牌无效，请重启桌面端。")?;
    // 不向发现文件里的任意 URL、系统代理或重定向地址发送令牌。
    Ok(Discovery {
        url: format!("http://127.0.0.1:{port}/mcp"),
        token: token.to_owned(),
    })
}

fn forward_tool(
    client: &reqwest::blocking::Client,
    name: &str,
    args: Value,
) -> Result<Value, String> {
    let discovery = read_discovery()?;
    let response = client
        .post(discovery.url)
        .bearer_auth(discovery.token)
        .json(&json!({
            "jsonrpc": "2.0", "id": 1, "method": "tools/call",
            "params": { "name": name, "arguments": args }
        }))
        .send()
        .map_err(|error| {
            if error.is_connect() {
                "无法连接 LenTalk，请启动桌面端并打开项目，然后重试。".to_string()
            } else {
                "LenTalk 连接中断或超时，操作结果未知。请先读取画布核对，避免重复写入。".to_string()
            }
        })?;
    if !response.status().is_success() {
        return Err(format!(
            "LenTalk MCP 请求失败（HTTP {}），请检查桌面端 MCP 状态。",
            response.status()
        ));
    }
    let mut rpc: Value = response
        .json()
        .map_err(|_| "LenTalk MCP 响应不完整，请先核对画布。")?;
    if rpc["result"]["structuredContent"]["ok"].is_boolean() {
        return Ok(rpc["result"]["structuredContent"].take());
    }
    Err(rpc["error"]["message"]
        .as_str()
        .or_else(|| rpc["result"]["content"][0]["text"].as_str())
        .unwrap_or("LenTalk 未返回操作结果，请先核对画布。")
        .to_owned())
}

/// stdout 只写按行分隔的 JSON-RPC 消息，启动和工具发现不依赖桌面端。
pub fn run_stdio_bridge() -> i32 {
    let stdin = io::stdin();
    let mut stdout = io::stdout().lock();
    let client = match reqwest::blocking::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(2))
        .timeout(TOOL_TIMEOUT + Duration::from_secs(10))
        .build()
    {
        Ok(client) => client,
        Err(error) => {
            eprintln!("[lentalk-mcp] 创建 HTTP 客户端失败：{error}");
            return 1;
        }
    };

    for line in stdin.lock().lines() {
        let Ok(line) = line else {
            return 1;
        };
        if line.trim().is_empty() {
            continue;
        }
        let response = match serde_json::from_str(line.trim_start_matches('\u{feff}')) {
            Ok(request) => {
                process_message(&request, |name, args| forward_tool(&client, name, args))
            }
            Err(error) => Some(rpc_error(None, -32700, format!("JSON 解析失败：{error}"))),
        };
        if let Some(response) = response {
            if writeln!(stdout, "{response}").is_err() || stdout.flush().is_err() {
                break;
            }
        }
    }
    0
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn discovery_uses_only_local_ports() {
        let info = json!({"port":17903, "url":"http://example.invalid", "token":"a".repeat(64)});
        assert_eq!(
            parse_discovery(&info).unwrap().url,
            "http://127.0.0.1:17903/mcp"
        );
        for port in [80, 17910, 65536 + 17900] {
            assert!(parse_discovery(&json!({"port":port, "token":"a".repeat(64)})).is_err());
        }
    }
}
