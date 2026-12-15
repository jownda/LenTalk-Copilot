# 提示词工作室的 SeedAudio 1.5 格式

在提示词工作室节点的「提示词格式」中选择 **SeedAudio 1.5**，在故事梗概中填写台词、声音需求或需要转换的画面脚本，风格/质量为可选补充。点击「生成提示词」后，结果保存到当前工作室，并在右侧创建已连线的文本节点，可编辑、复制或接入后续节点。

此格式只优化提示词文字。台词、标点、语言、说话人顺序与素材编号由规则约束保留；原文中的中英文不会因界面语言切换而自动翻译。模型遇到核心冲突时，应按规则给出问题、建议及一个标明待确认的候选稿。

音频结果不经过视频格式的声音与人物图片绑定、图片引用段补齐或图像标签修复，不自动创建视频节点。短声音提示词不受视频格式的字数门槛限制。其他格式继续沿用已有视频生成流程。

## 规则来源与维护

来源为用户提供的 `seedaudio1.5-prompt.zip`。四个原文件保存在 `docs/skills/seedaudio1.5-prompt/`，包括 `SKILL.md` 及 `api-rules.md`、`sound-writing-guide.md`、`troubleshooting.md`。规则中的能力限制是该包的文本规范，不代表本次验证了上游音频接口。

更新原文件后，在仓库根目录执行：

```powershell
node scripts/import-agent-skill.mjs docs/skills/seedaudio1.5-prompt --id seedaudio-1-5
```

生成文件为 `src/features/agent/skills/seedaudio-1-5.ts`。运行时将完整正文和三份附录一并传入所选 Chat 模型，无需模型访问本地文件。格式注册与音频上下文组装位于 `src/features/cinematicStudio/app/providers/seedAudioPromptFormat.ts` 和 `seedAudioPromptRequest.ts`。

## 验证

聚焦测试覆盖完整附录加载、格式注册、原文保留、音频编号与职责、短结果接受、开场白重试及文本节点交付，并回归已有视频格式：

```powershell
npx vitest run src/features/cinematicStudio/app/providers/seedAudioPromptFormat.test.ts src/features/cinematicStudio/app/providers/quickPromptFormats.test.ts src/features/cinematicStudio/app/providers/quickPromptAgent.test.ts src/features/cinematicStudio/app/providers/ai.test.ts src/features/canvas/application/deliverAudioPrompt.test.ts
npm run build
```

生成链路测试使用模拟 Chat 响应，不提交付费音频任务。
