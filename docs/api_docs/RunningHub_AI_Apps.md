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

> 2026-12-02：目录里原先还挂着「更换视频人物 / 高清视频放大 / 声音克隆·多音字版」，
> 那三个的节点映射没有平台侧确认（用的是代码里的旧常量），已按要求移除 ——
> **只保留详情页给过明确 `nodeId + fieldName` 的应用**，避免摆出点了必失败的卡。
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
