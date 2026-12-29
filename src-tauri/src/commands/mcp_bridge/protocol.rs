use super::{schema::mcp_tools, MCP_ALLOWED_TOOLS, SERVER_NAME, SERVER_VERSION};
use serde_json::{json, Value};

pub(super) const DEFAULT_PROTOCOL_VERSION: &str = "2025-06-18";
const SUPPORTED_PROTOCOL_VERSIONS: [&str; 3] = ["2025-06-18", "2025-03-26", "2024-11-05"];

fn rpc_result(id: Option<Value>, result: Value) -> Value {
    json!({ "jsonrpc": "2.0", "id": id.unwrap_or(Value::Null), "result": result })
}

pub(super) fn rpc_error(id: Option<Value>, code: i64, message: impl Into<String>) -> Value {
    json!({
        "jsonrpc": "2.0",
        "id": id.unwrap_or(Value::Null),
        "error": { "code": code, "message": message.into() }
    })
}

pub(super) fn negotiate_protocol_version(requested: Option<&str>) -> &'static str {
    requested
        .and_then(|version| {
            SUPPORTED_PROTOCOL_VERSIONS
                .iter()
                .copied()
                .find(|candidate| *candidate == version)
        })
        .unwrap_or(DEFAULT_PROTOCOL_VERSION)
}

// HTTP 和 stdio 共用协议层。只在 tools/call 时连接桌面端，允许 Codex 先启动。
pub(super) fn process_message(
    request: &Value,
    dispatch: impl Fn(&str, Value) -> Result<Value, String>,
) -> Option<Value> {
    let respond = |item: &Value| {
        if !item["method"].is_string() || item["jsonrpc"] != "2.0" {
            return Some(rpc_error(None, -32600, "无效 JSON-RPC 请求"));
        }
        item.get("id")?;
        Some(handle_rpc(item, &dispatch))
    };
    match request.as_array() {
        Some(batch) if !batch.is_empty() => {
            let responses: Vec<_> = batch.iter().filter_map(respond).collect();
            (!responses.is_empty()).then_some(Value::Array(responses))
        }
        _ => respond(request),
    }
}

fn handle_rpc(request: &Value, dispatch: impl Fn(&str, Value) -> Result<Value, String>) -> Value {
    let id = request.get("id").cloned();
    let method = request.get("method").and_then(Value::as_str).unwrap_or("");
    let params = request.get("params").cloned().unwrap_or_else(|| json!({}));

    match method {
        "initialize" => {
            let requested = params.get("protocolVersion").and_then(Value::as_str);
            let protocol_version = negotiate_protocol_version(requested);
            rpc_result(
                id,
                json!({
                    "protocolVersion": protocol_version,
                    "capabilities": { "tools": { "listChanged": false } },
                    "serverInfo": { "name": SERVER_NAME, "version": SERVER_VERSION },
                    "instructions": "LenTalk 画布控制服务。先调用 canvas.list_nodes 查看画布，按需用 canvas.get_snapshot({nodeId}) 读全文。节点可用显示名称或 id 引用，长标题或同名时优先使用 id，再按需调用 canvas.create_node / update_node / connect_nodes 等工具。只操作当前打开的项目；删除节点与触发生成不在此服务中开放。"
                }),
            )
        }
        "ping" => rpc_result(id, json!({})),
        "tools/list" => rpc_result(id, json!({ "tools": mcp_tools() })),
        "tools/call" => {
            let name = params["name"].as_str().unwrap_or_default();
            let args = params
                .get("arguments")
                .cloned()
                .unwrap_or_else(|| json!({}));
            let reply = call_tool(name, args, dispatch)
                .unwrap_or_else(|message| json!({ "ok": false, "message": message }));
            let ok = reply["ok"].as_bool().unwrap_or(false);
            let mut text = reply["message"].as_str().unwrap_or_default().to_owned();
            if !reply["data"].is_null() {
                text.push('\n');
                text.push_str(&reply["data"].to_string());
            }
            rpc_result(
                id,
                json!({
                    "content": [{ "type": "text", "text": text }],
                    "structuredContent": reply,
                    "isError": !ok
                }),
            )
        }
        _ => rpc_error(id, -32601, format!("不支持的 MCP 方法：{method}")),
    }
}

fn call_tool(
    name: &str,
    mut args: Value,
    dispatch: impl Fn(&str, Value) -> Result<Value, String>,
) -> Result<Value, String> {
    if !MCP_ALLOWED_TOOLS.contains(&name) {
        return Err(format!("MCP 暂不支持工具「{name}」。"));
    }
    if !args.is_object() {
        return Err("工具参数必须是 JSON 对象。".into());
    }
    if name == "canvas.create_text_node" {
        let content = args["content"]
            .as_str()
            .filter(|s| !s.trim().is_empty())
            .ok_or("正文不能为空。")?;
        let mut data = json!({"content": content});
        if let Some(title) = args.get("title") {
            data["displayName"] = json!(title.as_str().ok_or("标题必须是字符串。")?.trim());
        }
        return dispatch(
            "canvas.create_node",
            json!({"type":"textAnnotationNode", "data":data}),
        );
    }
    let compact = name == "canvas.list_nodes";
    let node_id = if name == "canvas.get_snapshot" {
        match args.as_object_mut().unwrap().remove("nodeId") {
            None => None,
            Some(Value::String(id)) if !id.trim().is_empty() => Some(id),
            _ => return Err("nodeId 必须是非空字符串。".into()),
        }
    } else {
        None
    };

    // 在协议层投影，已安装的旧桌面端只需支持 get_snapshot 即可。
    let target = if compact { "canvas.get_snapshot" } else { name };
    let mut reply = dispatch(target, args)?;
    if reply["ok"] != true {
        return Ok(reply);
    }
    if target == "canvas.get_snapshot" {
        if let Some(canvas) = reply["data"].get("currentCanvas").cloned() {
            reply["currentCanvas"] = canvas;
        }
        let data = &mut reply["data"];
        let nodes = data["nodes"].as_array_mut().ok_or("未收到画布节点列表")?;
        if let Some(id) = &node_id {
            nodes.retain(|node| node["id"] == id.as_str());
            if nodes.is_empty() {
                return Err("未找到该节点，请重新调用 canvas.list_nodes 核对当前画布。".into());
            }
        }
        for node in nodes {
            if compact {
                if let Some(fields) = node.as_object_mut() {
                    fields.remove("data");
                }
                if let Some(title) = node["title"].as_str() {
                    if let Some((end, _)) = title.char_indices().nth(64) {
                        node["title"] = json!(format!("{}…", &title[..end]));
                        node["titleTruncated"] = json!(true);
                    }
                }
            } else {
                strip_inline_media(node);
            }
        }
        if let Some(id) = node_id {
            if let Some(edges) = data["edges"].as_array_mut() {
                edges.retain(|e| e["source"] == id || e["target"] == id);
            }
            if let Some(selected) = data["selectedNodeIds"].as_array_mut() {
                selected.retain(|v| v == &id);
            }
        }
    } else if target == "canvas.get_selected_nodes" {
        if let Some(nodes) = reply["data"].as_array_mut() {
            for node in nodes {
                strip_inline_media(node);
            }
        }
    }
    Ok(reply)
}

// 兼容旧桌面端。正文和提示词始终按原文返回。
fn strip_inline_media(node: &mut Value) {
    fn redact(value: &mut Value) {
        match value {
            Value::Array(items) => items.iter_mut().for_each(redact),
            Value::Object(fields) => fields.values_mut().for_each(redact),
            Value::String(s) if s.starts_with("data:") => *value = Value::Null,
            _ => {}
        }
    }
    if let Some(fields) = node.get_mut("data").and_then(Value::as_object_mut) {
        for key in [
            "studioReferenceImages",
            "studioReferenceAudio",
            "imageUrl",
            "outputImageUrl",
            "inputImageUrl",
        ] {
            if let Some(value) = fields.get_mut(key) {
                redact(value);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn offline_handshake_and_notifications_do_not_dispatch() {
        let batch = json!([
            {"jsonrpc":"2.0","id":1,"method":"initialize"},
            {"jsonrpc":"2.0","method":"notifications/initialized"},
            {"jsonrpc":"2.0","id":2,"method":"tools/list"},
            {"jsonrpc":"2.0","id":"ping","method":"ping"}
        ]);
        let reply = process_message(&batch, |_, _| panic!("offline")).unwrap();
        assert_eq!(reply.as_array().unwrap().len(), 3);
        assert_eq!(reply[0]["result"]["serverInfo"]["name"], SERVER_NAME);
        assert_eq!(
            reply[1]["result"]["tools"].as_array().unwrap().len(),
            MCP_ALLOWED_TOOLS.len()
        );
        assert_eq!(reply[2]["id"], "ping");
        assert!(process_message(&batch[1], |_, _| panic!("notification")).is_none());
    }

    #[test]
    fn text_creation_maps_to_existing_command_exactly_once() {
        let content = " 第一行\n第二行🎬\n";
        let reply = call_tool("canvas.create_text_node", json!({"title":"片头", "content":content}), |name, args| {
            assert_eq!(name, "canvas.create_node");
            assert_eq!(args, json!({"type":"textAnnotationNode","data":{"displayName":"片头","content":content}}));
            Ok(json!({"ok":true,"data":{"nodeId":"n"}}))
        }).unwrap();
        assert_eq!(reply["data"]["nodeId"], "n");
        for name in [
            "canvas.create_text_node",
            "canvas.delete_node",
            "canvas.run_node",
        ] {
            assert!(call_tool(name, json!({}), |_, _| panic!("must reject")).is_err());
        }
    }

    #[test]
    fn snapshots_preserve_text_and_filter_by_id() {
        let legacy = |name: &str, _: Value| {
            assert_eq!(name, "canvas.get_snapshot");
            Ok(json!({"ok":true,"data":{
                "nodes":[{"id":"a","title":"字".repeat(100),"data":{"content":"data:原文","studioReferenceImages":["data:image/jpeg;base64,xyz","path"]}},{"id":"b"}],
                "edges":[{"source":"b","target":"a"},{"source":"b","target":"c"}],
                "selectedNodeIds":["b"],"currentCanvas":{"id":"p"}
            }}))
        };
        let list = call_tool("canvas.list_nodes", json!({}), legacy).unwrap();
        assert_eq!(list["currentCanvas"]["id"], "p");
        assert!(list["data"]["nodes"][0].get("data").is_none());
        assert_eq!(list["data"]["nodes"][0]["titleTruncated"], true);
        let full = call_tool("canvas.get_snapshot", json!({"nodeId":"a"}), legacy).unwrap();
        let data = &full["data"];
        assert_eq!(data["nodes"].as_array().unwrap().len(), 1);
        assert_eq!(data["nodes"][0]["data"]["content"], "data:原文");
        assert_eq!(
            data["nodes"][0]["data"]["studioReferenceImages"],
            json!([null, "path"])
        );
        assert_eq!(data["selectedNodeIds"], json!([]));
        assert_eq!(data["edges"].as_array().unwrap().len(), 1);
        assert!(call_tool("canvas.get_snapshot", json!({"nodeId":"missing"}), legacy).is_err());
    }
}
