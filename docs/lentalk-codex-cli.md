# 在 LenTalk 中使用 Codex CLI

LenTalk 桌面端可以调用本机的 [Codex App Server](https://learn.chatgpt.com/docs/app-server)，用当前 ChatGPT 登录完成语言模型和图片任务。这个方向与 [MCP 画布服务](./lentalk-mcp.md) 相互独立，使用节点无需开启或配置 MCP。

## 接入

1. 在终端运行 `codex login status`。如果没有使用 ChatGPT 登录，运行 `codex login` 并选择 ChatGPT。
2. 打开 LenTalk 的「设置 → 密钥 → Codex CLI」，点击「检测并接入」。默认查找 `codex`，也可以填写可执行文件的绝对路径。Windows 支持 `codex.exe` 和 `codex.cmd`。
3. 在文本节点的 AI 修改、提示词优化、电影创作、Hypit 或 Agent 的模型列表中选择 Codex CLI 下的模型。选择图片或分镜生成节点的「Codex CLI → Codex Image」可使用文字和参考图生成图片。

「重新检测」会刷新文本模型列表。「断开接入」会清除 LenTalk 本机的已接入模型，不会退出 Codex 账号，也不会中断已提交的任务。

## 使用范围

- 启用后，节点提交的提示词、对话上下文和参考图会交给本机 Codex CLI 处理。LenTalk 只保存 CLI 路径和模型名称。提交前会确认 ChatGPT 登录，API Key 登录不可用。
- 语言模型列表来自 `model/list`。音频输入暂不支持。Agent 面板在本轮完成时一次显示文本。
- 图片使用内置 `image_generation`，每次请求一张。比例和负向提示词作为构图要求传递，像素尺寸由服务决定。生成图片会保存到 LenTalk 的媒体输出目录。
- 账号能否出图、可用模型和额度消耗由 Codex 决定。检测成功代表登录和模型列表可用，不保证图片额度充足。CLI 请求失败不会转交其他 API 重试。
- 请在任务完成前保持 LenTalk 打开。网络不支持 WebSocket 时，CLI 可能需要一段时间才能切换到 HTTP。每次生成最长等待 10 分钟。

## 开发验证

- 前端运行 `npx vitest run src/commands/codexCli.test.ts`。
- 在 `src-tauri` 运行 `cargo test --lib codex_cli::` 可执行离线测试。
- 真实账号测试默认跳过。单独执行 `cargo test --lib codex_cli::tests::live_text -- --ignored` 会提交一条文本请求。单独执行 `cargo test --lib codex_cli::tests::live_image -- --ignored --nocapture` 会消耗一次图片生成额度，并输出临时文件路径。
