# RunningHub「AI 应用」接入说明

面向**画布上的「AI 应用」节点**（`RunningHubWorkflowNode`，节点类型名沿用旧值
`runningHubWorkflow`，避免旧工程数据读不出来）。

平台文档：<https://www.runninghub.cn/>（「API 接入」页）。

---

## 1. 三个网关的区别

| 场景 | 提交网关 | 需要的输入 |
|---|---|---|
| AI 应用（本节点） | `POST /openapi/v2/run/ai-app/{webappId}` | `webappId` + 节点粒度参数 |
| ComfyUI 工作流（旧版节点已移除 UI） | `POST /task/openapi/create` | 整份工作流 JSON + 节点参数 |
| 标准模型端点 | `POST /openapi/v2/{endpoint}` | 由后端 `runninghub.rs` 处理 |

本节点走第一条：用户不需要理解 ComfyUI，只要填几个框。

鉴权统一是 `Authorization: Bearer <API_KEY>`，API Key 32 位。

## 2. 请求 / 轮询

```http
POST {base}/openapi/v2/run/ai-app/{webappId}
Content-Type: application/json
Authorization: Bearer {key}

{
  "nodeInfoList": [
    { "nodeId": "71", "fieldName": "video", "fieldValue": "<公网URL>" },
    { "nodeId": "70", "fieldName": "text",  "fieldValue": "描述词" }
  ],
  "instanceType": "default",
  "usePersonalQueue": "false"
}
```

> `usePersonalQueue` 官方示例给的是**字符串** `"false"`，不是布尔值 —— 照抄。

响应里 `taskId` 用于轮询；少数应用会同步回 `results`，有就直接取。

```http
POST {base}/openapi/v2/query
{ "taskId": "..." }
```

`status` 走到 `SUCCESS` 时从 `results[]` 取产物；失败态
（`FAILED / ERROR / CANCELED / REJECTED`）取 `errorMessage` 与 `failedReason`。

**产物 URL 只有 24 小时有效期**，所以链路层拿到后立刻落盘（网关里
`persistVideoLocally` / `persistImageLocally`）。

## 3. 素材上传

```http
POST {base}/openapi/v2/media/upload/binary
Content-Type: multipart/form-data
Authorization: Bearer {key}

file=@xxx.mp4
```

返回 `data.download_url`，有效期 1 天。节点上的本地路径（素材库/绝对路径）都会
先过这一步换成公网地址 —— 应用侧的 LoadImage / LoadVideo 读不到本地文件。

## 4. 怎么加一个新应用

只改一个文件：`src/features/canvas/apps/runningHubApps.ts`。

```ts
{
  id: "2127231189953110017",          // /ai-detail/<id> 里那串数字
  title: "完美视频去水印",
  subtitle: "去台标 / 字幕 / 角标 / 弹窗，背景自动补全",
  category: "视频",                    // 视频 | 图像 | 音频 | 数字人
  output: "video",                    // 产物类型：决定结果节点用哪个播放器
  badges: ["视频修复"],                // 预留：卡片暂时不显示（竖版封面下没位置）
  // 封面：平台没有公开的封面接口，所以由用户提供原图、等比缩到 720×960 存进仓库。
  // 走 import 而不是写死 `/covers/x.jpg`：桌面端是 file:// 加载，绝对路径会指到盘根。
  cover: perfectVideoWatermarkCover,
  accent: { from: "#1e3a8a", to: "#0f766e" },  // 没有 cover 时的渐变占位
  inputs: [
    {
      key: "video",                   // 节点数据里的键（存成 `${appId}.${key}`）
      label: "视频上传",
      kind: "video",                  // image | video | audio | text | textarea | number | select
      nodeId: "71",                   // 平台「API 调用」面板里的节点号
      fieldName: "video",             // 素材类可省略，默认取 kind
      required: true,
      hint: "自动匹配时长与帧率",
    },
  ],
}
```

节点号从应用详情页右侧「API 调用 / 在工作流中使用」面板抄。**平台没有公开的
应用清单接口**（`/openapi/v2/ai-app/*` 一律 `PARAMS_INVALID`，`/ai-detail/` 匿名 401），
所以这份目录只能手维。

`runningHubApps.test.ts` 会守住：id 是数字且不重复、每个应用至少一项输入、
非素材类必须写 `fieldName`、同应用内 key 唯一、枚举的默认值必须落在选项里。

## 5. 已登记的应用

| 应用 | webappId | 节点映射 | 产物 |
|---|---|---|---|
| 完美视频去水印 | 2127231189953110017 | 71=video（视频）· 70=text（描述词） | video |
| 声音克隆 indexTTS2.5 | 2126515216996458498 | 77=audio（参考音色）· 123=prompt（台词）· 111=language | audio |
| 数字人口播演绎 | 2127265799999152130 | 171=audio · 137=image · 177=start_time/end_time · 115=aspect_ratio/megapixels · 138=value（提示词）· 124=steps | video |
| Omnivoice-tts 声音克隆 | 2107042606944448513 | 13=audio（参考音频）· 36=text（台词） | audio |
| 人声分离·去背景音 | 2129152893923192834 | 6=audio（上传音频）· 15=start_time/end_time（裁剪区间） | audio |
| 视频动作迁移 | 2129878289505415170 | 200=image · 591=video · 386=value（时长）· 515=aspect_ratio/megapixels | video |
| 视频超分放大（RelayVSR） | 2127326143073312769 | 148=file（上传视频）· 155=value（4 倍开关 "true"/"false"） | video |
| 图片一键放大 4 倍 | 2126870372569149442 | 4=image（上传图片）；4× 写死在工作流里 | image |
| Topaz Video AI 高清放大 | 2126174623397138433 | 2=file（源视频）· 4/5=value（宽/高）· 6=增强强度/模型/输入质量（同节点三字段） | video |
| 图片一键放大 4 倍 | 2126870372569149442 | 4=image（上传图片）；4× 写死在工作流里 | image |
| Topaz Video AI 高清放大 | 2126174623397138433 | 2=file（源视频）· 4/5=value（宽/高）· 6=增强强度/模型/输入质量（同节点三字段） | video |
| 数字人唱歌说话 | 2126860198320103425 | 1=image（角色）· 2=audio（音频）· 3=aspect_ratio/megapixels · 9=value（提示词） | video |
| 人像精修放大 | 2128670247568896002 | 642=image · 641=text · 755/748/737=value（三个不同节点的同名字段）· 745=string | image |

> 2026-12-02：目录里原先还挂着「更换视频人物 / 高清视频放大 / 声音克隆·多音字版」，
> 那三个的节点映射没有平台侧确认（用的是代码里的旧常量），已按要求移除 ——
> **只保留详情页给过明确 `nodeId + fieldName` 的应用**，避免摆出点了必失败的卡。
>
> 素材字段名也不统一（超分应用的视频叫 `file`，不是 `video`；数字人的是 `image`/`video`），
> 一律照抄 curl，别按 kind 推断。
>
> 长提示词（数字人口播 1400 字、数字人唱歌 2500 字）单独放在 `apps/appPrompts.ts`，
> 不要塞回目录文件 —— 那会把真正要维护的节点映射淹没。
>
> 三个声音克隆应用的台词字段名各不相同（indexTTS `prompt` / Omnivoice `text`），
> 表单字段名必须照抄 curl，不能按「另一个应用是这么写的」推断。
>
> 人声分离只收 **MP3 / WAV 且 ≤ 20MB**，超出就上传失败（报错发生在平台内部，
> 对用户没有意义）—— 这条限制写在输入项的 `hint` 里挡住。
>
> 「Topaz Video AI 高清放大」是**视频节点功能条里「超分」的唯一入口**（原来的「知鸟视频超分」
> 已按要求下线）。它的 6 号节点挂三个字段：增强强度 / 模型 / 输入质量 —— 组装 `nodeInfoList`
> 时同样不能按 nodeId 去重。模型是枚举，只回传 `fieldValue`，`fieldData` 是给界面看的候选表。
>
> 「Topaz Video AI 高清放大」是**视频节点功能条里「超分」的唯一入口**（原来的「知鸟视频超分」
> 已按要求下线）。它的 6 号节点挂三个字段：增强强度 / 模型 / 输入质量 —— 组装 `nodeInfoList`
> 时同样不能按 nodeId 去重。模型是枚举，只回传 `fieldValue`，`fieldData` 是给界面看的候选表。
>
> 数字人口播的 curl 里有两处**同一节点挂两个字段**（177 的 `start_time`/`end_time`、
> 115 的 `aspect_ratio`/`megapixels`）—— 组装 `nodeInfoList` 时不能按 nodeId 去重，
> 否则后一个字段会覆盖前一个。
>
> 声音克隆换过一次实例：旧 `2088185966304518146` → 新 `2126515216996458498`。
> 新版只要**一段**参考音色，不再有「情感样音」，节点号整体变了 ——
> 这种「同能力换实例」**不能只改 id**，映射必须跟着换，否则会把台词写到 audio 节点上。
> `runningHubApps.test.ts` 里有一条断言守着它。

> **接入新应用的前置条件**：平台的应用 schema 只在**登录态**下渲染
> （`GET /openapi/v2/ai-app/*` 一律 `PARAMS_INVALID`；页面调的
> `POST /api/webapp/generateApiCallUrl` 未登录回 `USER_DOES_NOT_EXIST`，
> 带 API Key 也不行）。所以必须从「API 调用」弹窗复制那份 curl ——
> 里面才有 `nodeId + fieldName`。

## 6. 节点 UI 的两个视图

- **图库**（默认）：搜索 + 分类筛选 + **一行 4 个**的卡片网格。
  - 封面按平台海报的 **3:4 竖版**完整显示（不裁不拉伸）；没有封面的应用退化成分类渐变色。
  - 网格会**补齐整行**（最少两行），空缺显示成虚线「待添加」——应用是一个个接进来的，
    这样一眼能看出后面还有位置，而不是以为图库就这几个。搜索/筛分类时不补。
  - 节点默认 **780×760**：780 宽每列约 177，封面高 236，760 高刚好完整放下两行。
- **详情**：按应用 `inputs` 渲染表单；素材走系统文件对话框（Tauri）或 input（浏览器），
  长文本吃满剩余高度；底部固定「按运行时长计费」+「立即运行」。

`rhAppId` 是唯一开关：空 = 图库，有值 = 那个应用。输入值按 `${appId}.${key}` 存，
切到别的应用再切回来，值还在。

## 7. 已知边界

- **价格无法预估**：RunningHub 按运行时长扣积分，没有「每次调用多少钱」的口径，
  所以底部只写计费方式，不编一个假价格。
- **没有 dry-run**：不像知鸟有免费预演，参数错只能等平台回报（积分已预扣），
  所以节点在提交前逐项检查必填。
- **instanceType 固定 `default`**（24G 显存）：plus / ultra 需要额外计费口径，
  有具体需求再放出来。


## 运行渠道与账户检查

「立即运行」先校验渠道、API Key 与必填参数。账户是否具备本次调用的扣费资格，
由平台的 AI 应用提交接口判断；不再用余额展示接口拦截运行。

| 情况 | 判定方式 | 表现 |
|---|---|---|
| 没接入 / 没填 Key（等价于「未登录」） | 没有 RunningHub 渠道，或 `custom:<id>` 的 Key 为空 | 弹「先注册 / 登录 RunningHub」，给注册链接 + 「去填写 API Key」 |
| 认证或积分不足 | AI 应用提交/查询接口返回的实际错误 | 展示平台错误及对应任务信息 |
| 展示余额为 0 或查询失败 | `accountStatus` 只供设置页展示 | 不影响 AI 应用提交 |

工程记录的渠道 ID 在本机仍存在时保留该选择；换电脑后原 ID 不存在时，优先使用
本机已填写 API Key 的 RunningHub 渠道。应用详情显示渠道选择器，可核对国内/国际站
并主动切换，避免依赖渠道列表顺序。

图片产物使用 `exportImageNode`，写入 `imageUrl`、预览图与实际比例；音视频使用
媒体节点的 `sourcePath`。读取旧工程时，把带 `mediaType: image` 的 AI 应用媒体结果
迁移为图片结果，保持节点 ID、文件路径与连线。按期望媒体类型严格选择平台产物，
不会再把未匹配的第一个音频文件返回给图片应用。

链接带邀请码，两个站各一份（`src/features/settings/runningHubInviteLinks.ts`，
设置页「推荐平台」卡片复用同一组常量）：

- 国内 `https://www.runninghub.cn?inviteCode=0cthsuca`
- 国际 `https://www.runninghub.ai?inviteCode=gg6f774v`

> 余额展示不能代替调用资格检查：积分、钱包、Key 类型以及应用内部模型的计费条件
> 可能不同；某个字段为 0 不足以证明这次调用会失败，最终以平台提交/查询结果为准。
