# Hypit 视频工作室（内部使用）

基于官方 https://github.com/hypit-ai/hypit ，当前验证版本 `@hypit/hypit@0.3.8`。
保留 Hypit 品牌、Studio、命令报告和许可证。当前安装包仅用于自己／团队内部工作。
对外商业分发和托管须按上游 LICENSE 另行取得许可。本集成不改变上游许可。

## 使用

1. 在画布添加「Hypit 视频工作室」，点击「新建示例项目」并选择保存父目录。
2. 初始工程是三秒本地图片动画，输出为 `final.video`，不调用付费生成平台。
3. 「打开 Studio」在系统浏览器打开官方编辑界面；「编辑源码」支持编辑主源码、样式和 Run。
4. 图片、媒体、文本节点连到左侧端口后，点「导入上游素材」。素材复制到项目 assets；文本进入修改说明。
5. 源码编辑器可以使用设置中的文本模型，根据修改说明生成源码草稿。AI 返回后请保存当前文件并检查工程；AI 不会自动提交视频生成。
6. 「查看计划」「查询价格」可检查依赖和执行计划；「准备运行环境」准备本地 Worker，缺少浏览器时可能下载。
7. 「生成新版本」创建任务。「查询当前任务」沿用 Build ID；关闭软件后可通过「任务历史」恢复。
8. 完成后点击「导入成片到画布」，创建普通视频媒体节点，按 LenTalk 默认落盘设置保存。

已有项目目前要求目录中存在 `main.svml`、`main.svrun`、`style.svs`。
自定义供应商在工程 `hypit.runtime.json` 中配置，凭据遵循 Hypit 官方配置方式；不会自动复制 LenTalk 或即梦登录信息。
随包提供 Node、Hypit、FFmpeg 和 FFprobe；新建项目优先选择机器上已安装的 Chrome／Edge。
复制项目到另一台电脑后需核对 runtime 中的本机工具路径。

## 状态与数据保护

- 生成不自动重试。节点保存 request ID / Build ID，后端另外保存提交回执和项目级最近提交记录。
- 超时或缺少回执时显示待核对，可查历史恢复。无法确认旧请求状态时不会重新生成。
- Studio 与 LenTalk 同时编辑时，保存前检查文件原文。冲突需重新载入，旧版本备份在 `.lentalk-backups`。
- Studio 是本地进程，可单独停止；退出 LenTalk 时关闭 Studio。Hypit Worker 独立完成任务，关闭预览不等于取消生成。
- 当前 AI 修改功能是源码草稿编辑，不是自动反推任意参考视频或完整自主编程 Agent。

## 构建内部包

普通发行配置不包含 Hypit 运行时。准备一个安装 `@hypit/hypit@0.3.8` 的 npm 目录（保留 package-lock），然后运行：

```powershell
npm ci --prefix scripts/hypit-runtime --no-audit --no-fund
node scripts/setup-hypit-internal.mjs --runtime-dir <npm目录> --ffmpeg <ffmpeg.exe> --ffprobe <ffprobe.exe>
npm run tauri -- build --bundles nsis --config src-tauri/tauri.hypit-internal.conf.json
```

仓库 `scripts/hypit-runtime/package-lock.json` 保存本次验证的完整依赖版本；使用上述 `npm ci` 后，`<npm目录>` 为 `scripts/hypit-runtime`。

脚本保留 npm 依赖及许可证，记录运行时版本和可执行文件 SHA256；Node 使用构建机当前 Node（要求 >=22.15）。
请使用内部版配置生成的安装包，不将其作为公开商业发行包发布。

## 本次验证

- TypeScript 检查、前端完整构建和 Windows 发布编译通过。
- 10 项前端针对性测试、5 项 Hypit 后端测试通过，覆盖重复点击、提交断流、恢复查询、成片重复导入、路径越界、外部编辑冲突及 Studio URL 识别。
- 含空格项目路径、Windows 长路径经过实际 CLI 检查；随包 Node 能启动 Hypit 0.3.8。
- 实际本地生成一段 640×360、30fps、3 秒视频，经 status/inspect/get 导出 MP4；价格报告显示 3 项本地任务均不收费。
- 测试浏览器中检查 LenTalk 节点与官方 Studio，节点无页面脚本错误；Studio 可显示源码、时间轴与素材轨道。
- 没有调用付费视频生成或文本模型；AI 源码修改尚未做真实供应商端到端测试。桌面自动化工具不可用，未完成安装后的原生窗口全流程手测。
