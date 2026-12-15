# 即梦画布 CLI · 音频生成链路

`dreamina-canvas node create audio --run --wait`。和即梦网页端「创作 → 音频生成」是同一批模型，
但参数是 **CLI flag**，不是 HTTP body —— 所以注册表里每个模型都带一份 `jimengAudio` 档案，
网关照档案拼参数，节点表单也照档案显隐字段（三者同源，避免「界面显示 A、请求发 B」）。

> **CLI 1.5.0 起命令改名**：`model list` → `model ls`、`voice list` → `voice ls`
> （旧名直接回 `parameters are invalid`）。后端两个发起点都做了「先新后旧」的自动回退，
> 老版本 CLI 的用户不受影响；`--help` 也会告诉你当前版本支持哪个。

## 1. 模型（2026-12-08 实测 `model ls --type=audio`，CLI 1.5.2）

| 平台显示名 | model | mode | 关键 flag | 备注 |
|---|---|---|---|---|
| Seed TTS | `legacy_tts` | tts | `--prompt`(≤300) · `--voice-id` | 音色 142 个 |
| Seed TTS 3.0 | `seedtts3` | tts | `--prompt`(≤10000) · `--voice-id` | 音色 143 个 |
| Seed Audio 1.5 | `seed_audio_v1_5` | tts | `--scenario` · `--voice-id` · `--ref` | **默认模型**；全模态参考，不收会员 |
| Seed Audio 1.0 | `seed_audio_v1` | tts | `--scenario` · `--voice-id` · `--ref` | **VIP**；两个场景，见下 |
| SeedMusic 1.0 Preview | `seed_music_1.0` | music | `--prompt` · `--duration`(30~360) | |
| MiniMax Speech 2.6 HD/Turbo | `minimax_speech_2.6_hd` / `_turbo` | tts | `--prompt`(≤10000) | 网页端不列，CLI 有 |
| MiniMax Speech 2.8 HD/Turbo | `minimax_speech_2.8_hd` / `_turbo` | tts | `--prompt`(≤10000) | |

> 1.5.0 起 **所有纯 TTS 模型（Seed TTS / Seed TTS 3.0 / MiniMax 系）的 `--voice-id` 都是必填**，
> 不选音色提交会被平台拒。节点在名册到手后会自动补第一个音色，避免「必填却留空」。

### Seed Audio 的两个场景

`--scenario` 在它的 flag 表里是 **required**，两个值的行为不同：

| scenario | 含义 | 音色 | 参考素材（1.0） | 参考素材（1.5） |
|---|---|---|---|---|
| `omni-dubbing` | 全能配音：按描述生成人声/音效/配乐 | 可选（作声音参考） | 图 1 · 音频 3（互斥） | 图 1 · 音频 6 · 视频 1（图与音/视频互斥） |
| `text-reading` | 文本朗读 | **必填** | 音频 1 | 无 |

两个场景的**提示词上限也不同**：1.5 的全能配音 10000 字、朗读只有 300 字；1.0 都是 3000 字。
所以上限写在场景上（`scenarios[].maxPromptLength`），不是档案级一个数。

漏传 `--scenario` 时平台只回一句泛化错误，所以节点在「选模型」的那一刻就把场景写到
`data.jimengScenario`（默认第一个场景），提交时必定带上。

## 2. Seed Audio 1.5 已可用（CLI ≥ 1.5.1）

`seed_audio_v1_5`，1.5.1（2026-12-01）起随 CLI 发布，1.5.2 实测可查：

```bash
dreamina-canvas model ls --type=audio    # 里含 {"model":"seed_audio_v1_5","displayName":"Seed Audio 1.5"}
```

比 1.0 的三点差异（也决定了 UI 的默认值）：

1. 全能配音可挂 **6 段参考音频 + 1 段参考视频**，提示词 10000 字；
2. **不再要求会员**（1.0 的 `vipRequired` 是 true）；
3. id 是 `seed_audio_v1_5` —— **不是** `seed_audio_1.5`，写错会直接 `parameters are invalid`。

它现在是新建「AI 音频」节点的默认模型（`getPreferredAudioModelId()`：1.5 → 1.0 → 第一个非音乐模型）。

## 3. 音色（`voice ls`）

```bash
dreamina-canvas voice ls --model=seedtts3 --count=100 --offset=0 --format=json
# → data.models.<model>.{items[{voiceId,voiceName,platform,previewAvailable}],hasMore,nextOffset,totalCount}
```

- 免费、只读、无副作用；后端命令 `jimeng_canvas_voice_list` 一次最多翻 3 页（300 个）。
- 前端按模型缓存在**内存**里（`useJimengVoices`），不落库 —— 名册服务端会调，
  存下来容易变成「一条点了没反应的音色」。
- 1.5.2 的 `voice ls` 多了 `--refresh`（强制走服务端），我们没带：缓存只在进程内，重开即刷新。
- 提交用 `voiceId`（`--voice-id`），比名字稳：名册里存在重名。

## 4. 参数怎么从节点流到 CLI

```
节点（JimengAudioPanel / 顶部工具条）
  data.jimengScenario ─┐
  data.jimengVoiceId ──┤→ generateAudio({ voice, extraParams.jimeng_scenario })
  data.musicLengthMs ──┘        ↓
tauriAiGateway：读 getAudioModel(id).jimengAudio 档案
  → mode / duration(按 min·max 夹取) / scenario / voiceId
        ↓
Rust `generate_jimeng_canvas_audio`
  → node create audio --mode --model --prompt [--duration] [--scenario] [--voice-id] [--ref]
```

注意两点：

1. `--scenario`、`--voice-id` 只对**声明了它们的模型**传。别的 TTS 模型 flag 表里没有，
   多传会被 CLI 直接拒掉 —— 所以 Rust 侧把它们做成 `Option`，由档案决定给不给。
2. `--voice-id` 与 `--voice-name` 互斥，我们统一走 ID（1.5.2 的 `node create audio` 里
   已经没有 `--voice-name` 了，旧参数只对 1.2.x 的 CLI 有效）。

## 5. 坑位

- `node create audio --dry-run` **不校验模型 flag**（`validationScope: local`，
  `model_specification` 在 `unverified` 里），只能证明命令拼得通，不能证明平台认这个参数。
- 产物扩展名可能是 mp3 也可能是 wav，后端先按 `.mp3` 落盘再按实际类型修正。
- 参考音频必须挂成画布资源（`--ref=res:<id>`），本地路径直接传不认。

## 6. CLI 自动更新

CLI 的小版本会**改命令名和必填参数**（1.5.0：`model list` → `model ls`、`--voice-id` 必填），
不跟版的症状是「模型列表空了 / 音色选不了」，用户不会想到是本地 CLI 太旧 —— 所以 LenTalk 启动时
自动检查并静默安装更新（`src-tauri/src/commands/jimeng_update.rs`）。

**怎么判断有新版本**：官方没有版本清单接口，但 `install.ps1` 里写死了发布批次

```text
$DefaultDownloadBase = 'https://jimeng.jianying.com/canvas-cli/install/1_0_0_83'
```

那个 `1_0_0_83` 才是发布批次（和 CLI 的 `version` = `1.5.2` 不是一套编号）。本地把
「上次装好的批次」记在 DB settings `jimeng_canvas_install_build`，和服务端的比较。

| 场景 | 行为 |
|---|---|
| 首次运行（无本地标记） | **只记录、不下载** —— 否则每个新用户第一次开 App 都白等 40MB |
| 批次变了 | 下载 → 跑 `version` 验活 → 备份旧版 → 替换 → 记录新批次 |
| 新文件跑不起来 | 不替换，保留原版本（绝不把用户搞成「没有任何 CLI」） |
| 启动检查 | 后端 6 小时节流（`jimeng_canvas_update_checked_at`），不是每次开 App 都打网络 |
| 手动检查 | 设置 → 即梦画布 CLI → 「检查更新」，跳过节流并把结果显示出来 |

设置里有「自动更新」开关（默认开），存 `jimengCanvasCliStore.autoUpdate`。

> 只替换可执行文件，**不动 Skill**（`~/.agents/skills/dreamina-canvas-cli`）——
> Skill 是给 Agent 读的文档，LenTalk 本身不依赖它；需要更新时按官方脚本重装即可。
