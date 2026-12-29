use serde_json::{json, Value};

fn object_schema(properties: Value, required: &[&str]) -> Value {
    json!({
        "type": "object",
        "properties": properties,
        "required": required,
        "additionalProperties": false
    })
}

fn node_ref_property(description: &str) -> Value {
    json!({ "type": "string", "minLength": 1, "description": description })
}

/// MCP `tools/list` 返回的工具定义（与前端 `canvasTools.ts` 中同名工具对齐）。
pub fn mcp_tools() -> Vec<Value> {
    // 与 CANVAS_NODE_TYPES 对齐；隐藏的 Hypit 不在这里暴露。
    const NODE_TYPES: [&str; 18] = [
        "uploadNode",
        "imageNode",
        "videoGenNode",
        "exportImageNode",
        "textAnnotationNode",
        "groupNode",
        "storyboardNode",
        "storyboardGenNode",
        "panoramaNode",
        "directorDeskNode",
        "cinematicStudioNode",
        "audioNode",
        "audioGenNode",
        "musicGenNode",
        "motionControlNode",
        "promptOptimizerNode",
        "seamlessMosaicNode",
        "runningHubWorkflowNode",
    ];
    let node_type_enum = Value::Array(NODE_TYPES.iter().map(|value| json!(value)).collect());
    let node_data_schema = json!({
        "type": "object",
        "description": "节点参数，例如 {\"displayName\":\"角色设定\"}、{\"prompt\":\"...\"}、{\"content\":\"...\"}；字段按节点类型而定。",
        "additionalProperties": true
    });

    let mut tools = vec![
        json!({
            "name": "canvas.list_nodes",
            "description": "首选。读取当前画布的精简节点目录、连线、选中状态和视口。长标题仅展示前 64 字，后续可将 id 直接传给 nodeName、nodeNames、sourceName 或 targetName。",
            "inputSchema": object_schema(json!({}), &[])
        }),
        json!({
            "name": "canvas.get_snapshot",
            "description": "读取完整文本与提示词，省略内嵌媒体。建议先调用 canvas.list_nodes，再按 nodeId 读取单个节点和相关连线。省略 nodeId 会读取全部节点。",
            "inputSchema": object_schema(json!({ "nodeId": node_ref_property("可选，节点 id。") }), &[])
        }),
        json!({
            "name": "canvas.get_selected_nodes",
            "description": "读取当前选中的节点摘要。",
            "inputSchema": object_schema(json!({}), &[])
        }),
        json!({
            "name": "canvas.focus_node",
            "description": "把画布镜头移动到指定节点（只移动视野，不改画布数据）。",
            "inputSchema": object_schema(json!({
                "nodeNames": {
                    "type": "array",
                    "items": { "type": "string", "minLength": 1 },
                    "minItems": 1,
                    "maxItems": 40,
                    "description": "要定位的节点显示名称；同名节点用「名称 #2」形式。"
                }
            }), &["nodeNames"])
        }),
        json!({
            "name": "canvas.create_text_node",
            "description": "新增文本节点，正文保留换行。返回 nodeId 和 nodeName，可用 canvas.get_snapshot 按 nodeId 核对全文。重复调用会创建多个节点。",
            "inputSchema": object_schema(json!({
                "title": { "type": "string", "description": "可选标题" },
                "content": { "type": "string", "minLength": 1, "description": "文本正文" }
            }), &["content"])
        }),
        json!({
            "name": "canvas.create_node",
            "description": "创建一个画布节点。位置自动接在画布最后一个节点右侧，不需要也不能传坐标。常见类型：textAnnotationNode（文本）、uploadNode（本地上传）、imageNode（AI 图片）、videoGenNode（AI 视频）、audioGenNode（AI 音频）、musicGenNode（AI 音乐）、cinematicStudioNode（提示词工作室）、promptOptimizerNode（提示词优化）。",
            "inputSchema": object_schema(json!({
                "type": { "type": "string", "enum": node_type_enum.clone(), "description": "画布节点类型标识。创建文本节点用 textAnnotationNode，创建 AI 图片节点用 imageNode，创建 AI 视频节点用 videoGenNode。" },
                "data": node_data_schema
            }), &["type"])
        }),
        json!({
            "name": "canvas.create_nodes",
            "description": "一次创建多个节点（整批只占一个撤销步）。位置自动排布，不需要传坐标。",
            "inputSchema": object_schema(json!({
                "nodes": {
                    "type": "array",
                    "minItems": 1,
                    "maxItems": 40,
                    "items": {
                        "type": "object",
                        "properties": {
                            "type": { "type": "string", "enum": node_type_enum },
                            "data": node_data_schema
                        },
                        "required": ["type"],
                        "additionalProperties": false
                    }
                }
            }), &["nodes"])
        }),
        json!({
            "name": "canvas.update_node",
            "description": "更新节点参数（如提示词 prompt、文本内容 content、模型、比例、分辨率、displayName 等），只写需要改的字段。",
            "inputSchema": object_schema(json!({
                "nodeName": node_ref_property("节点显示名称；同名节点用「名称 #2」形式。"),
                "data": { "type": "object", "description": "要更新的字段；只传需要修改的键。", "additionalProperties": true }
            }), &["nodeName", "data"])
        }),
        json!({
            "name": "canvas.move_node",
            "description": "移动节点到指定画布坐标。",
            "inputSchema": object_schema(json!({
                "nodeName": node_ref_property("节点显示名称。"),
                "position": {
                    "type": "object",
                    "properties": { "x": { "type": "number" }, "y": { "type": "number" } },
                    "required": ["x", "y"],
                    "additionalProperties": false
                }
            }), &["nodeName", "position"])
        }),
        json!({
            "name": "canvas.resize_node",
            "description": "调整节点在画布上的显示尺寸（像素，只影响画布排版，不影响出图分辨率）。",
            "inputSchema": object_schema(json!({
                "nodeName": node_ref_property("节点显示名称。"),
                "width": { "type": "number", "exclusiveMinimum": 0 },
                "height": { "type": "number", "exclusiveMinimum": 0 }
            }), &["nodeName", "width", "height"])
        }),
        json!({
            "name": "canvas.connect_nodes",
            "description": "连接两个节点（上游 → 下游）；可指定 sourceHandle / targetHandle。",
            "inputSchema": object_schema(json!({
                "sourceName": node_ref_property("上游节点显示名称。"),
                "targetName": node_ref_property("下游节点显示名称。"),
                "sourceHandle": { "type": "string", "description": "可选：上游输出端口 id" },
                "targetHandle": { "type": "string", "description": "可选：下游输入端口 id" }
            }), &["sourceName", "targetName"])
        }),
        json!({
            "name": "canvas.undo",
            "description": "撤销最近一次画布变更。",
            "inputSchema": object_schema(json!({}), &[])
        }),
        json!({
            "name": "canvas.redo",
            "description": "重做最近一次已撤销的画布变更。",
            "inputSchema": object_schema(json!({}), &[])
        }),
        json!({
            "name": "canvas.auto_layout",
            "description": "根据连线拓扑自动排列画布节点。",
            "inputSchema": object_schema(json!({}), &[])
        }),
    ];
    for tool in &mut tools {
        let read_only = matches!(
            tool["name"].as_str(),
            Some("canvas.list_nodes" | "canvas.get_snapshot" | "canvas.get_selected_nodes")
        );
        tool["annotations"] = json!({ "readOnlyHint": read_only, "openWorldHint": false });
    }
    tools
}
