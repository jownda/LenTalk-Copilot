# Windows 随包安装器

`LenTalk_JiMengCLI_1.5.2_setup.exe` 为用户提供的 JiMeng Canvas CLI 1.5.2 NSIS 安装包，2026-12-09 导入。它仅包含 CLI 和卸载器，不包含账号或登录凭据。

- 安装包 SHA-256：`cd2fa3440757d818ee0d4857208230ef8666b6f8d3a25c61d7886c96056ef9c3`
- 内含 `dreamina-canvas.exe` SHA-256：`c442e1e90331fef0b1fda224bb43525645fbdb15dc8ddf65e4258137858b9128`
- CLI 返回版本：`1.5.2`，commit `df220ba1`，distribution `cn`。

Windows 通过 `tauri.windows.conf.json` 映射到应用资源目录 `jimeng-canvas/`。一键登录前调用 `jimeng_canvas_cli_ensure`，优先使用可用的现有 CLI，找不到时校验安装包并执行 `/S /D=用户目录`。安装目标为 LenTalk 的 `app_local_data_dir/tools/dreamina-canvas/`，不会要求管理员权限或修改系统 PATH。

更换安装包时必须同步更新 `jimeng_canvas_install.rs` 中的文件名与 SHA-256，并验证静默安装、版本探测和完整 Windows 打包。
