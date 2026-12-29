# 用 Codex 控制 LenTalk 画布

## 接入

在 LenTalk 设置中复制 Codex 配置，加入用户目录下的 `.codex/config.toml`。如果已有 `[mcp_servers.lentalk-canvas]`，更新这段配置即可。也可以在终端里注册支持新版 MCP 的程序，下面的路径需换成本机实际路径。

```powershell
codex mcp add lentalk-canvas -- "C:\安装目录\storyboard-copilot.exe" --mcp
codex mcp get lentalk-canvas
```

重新加载 Codex 后，打开 LenTalk 中要操作的项目。可以先说“列出当前画布的所有文本节点”，核对后再说“新建一个标题为开场的文本节点，正文是第一场，创建后定位到它”。

stdio 模式下，工具发现和握手可以先于桌面端启动。每次操作都会重新读取应用数据目录中的 `mcp.json`，自动适配本机端口和令牌。桌面端重启后，重新打开目标项目即可继续。旧版桌面端已有 `canvas.get_snapshot` 和 `canvas.create_node` 时，可使用新版程序作为独立的 `--mcp` 桥接进程。旧版桌面端可能不返回项目名称和 ID。

## 操作约定

| 工具 | 用途 |
| --- | --- |
| `canvas.list_nodes` | 优先读取节点目录、连线、选中状态和视口。长标题截取前 64 个字符并标记 `titleTruncated`。 |
| `canvas.get_snapshot` | 传入 `nodeId` 返回单个节点的正文、提示词和关联连线，省略时返回全画布。内嵌媒体被替换为 `null`。 |
| `canvas.get_selected_nodes` | 读取选中节点的参数摘要。 |
| `canvas.create_text_node` | 传入必填的 `content` 和可选的 `title`，保留正文换行，返回 `nodeId` 和 `nodeName`。 |
| `canvas.create_node`、`canvas.create_nodes` | 创建单个节点或批量创建至多 40 个节点，批量创建只占一步撤销。 |
| `canvas.update_node`、`canvas.move_node`、`canvas.resize_node` | 更改节点参数、位置或画布显示尺寸。 |
| `canvas.connect_nodes`、`canvas.focus_node`、`canvas.auto_layout` | 建立连线、定位节点或重新排列画布。 |
| `canvas.undo`、`canvas.redo` | 操作当前项目共享的撤销栈，可能影响手动编辑。 |

节点引用参数 `nodeName`、`nodeNames`、`sourceName` 和 `targetName` 可以传入节点 ID。同名或标题截断时优先使用 ID。操作期间请保持目标项目打开。新版桌面端在目录和快照的 `structuredContent.currentCanvas` 中提供项目 ID 和名称。

创建文本的 `tools/call` 参数示例

```json
{
  "name": "canvas.create_text_node",
  "arguments": {
    "title": "开场",
    "content": "第一场\n清晨，街道上响起脚步声。"
  }
}
```

成功后用返回的 `structuredContent.data.nodeId` 调用 `canvas.get_snapshot` 核对。创建操作不会自动去重。遇到超时或断连时，先核对画布，避免重复写入。

## 权限与排查

- 只操作当前打开的画布，写入复用画布命令、撤销栈和自动保存。未开放直接删除节点和触发模型生成。
- 桌面端仅监听 `127.0.0.1`。stdio 配置无需令牌。设置中复制的 HTTP 地址含访问令牌，请勿分享或提交到仓库。
- 若工具列表未出现，检查 `codex mcp get lentalk-canvas` 的路径和 `--mcp` 参数，重新加载 Codex。若能列出工具但调用失败，检查桌面端是否运行且已打开项目。
- 移除接入可执行 `codex mcp remove lentalk-canvas`。
